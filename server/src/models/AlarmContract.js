const mongoose = require('mongoose');
const {
  CONTRACT_STATUSES,
  ENVELOPE_STATUSES,
  BILLING_STATUSES,
  deriveContractStatus,
} = require('../services/contracts/status');


const { ObjectId } = mongoose.Schema.Types;

// Alarm monitoring contract: one current contract per household at a time
// (isCurrent + clientKey), signed through DocuSign (or uploaded on paper) and
// billed monthly through Stripe. A household is a builder lot (clientType
// 'lot', clientKey 'lot:<lotId>') or a custom client with no lot (clientType
// 'custom', clientKey 'client:<24-hex>'), docs/clients-portal-design.md §1.
//
// `status` is derived from envelope.status + billing.status by
// services/contracts/status.deriveContractStatus and recomputed on every
// save(). Code that writes with updateOne / findOneAndUpdate (compare-and-set
// claims) must call AlarmContract.refreshStatus(id) afterwards.
//
// Most reads are lean(), so schema defaults do NOT apply to them: a contract
// stored before a field existed simply lacks it. Read new fields defensively
// (a missing clientType is a lot client, a missing envelope.delivery is
// DocuSign delivery, a missing alarm.setup.status is "unknown") and filter lot
// clients with {clientType: {$ne: 'custom'}}, never {clientType: 'lot'}.

const SIGNER_STATUSES = ['', 'created', 'sent', 'delivered', 'signed', 'completed', 'declined', 'autoresponded'];
const CLIENT_TYPES = ['lot', 'custom'];
const OFFER_SOURCES = ['catalog', 'custom'];
const SETUP_STATUSES = ['', 'legacy', 'not_started', 'in_progress', 'submitted', 'needs_confirmation'];
const ENVELOPE_DELIVERIES = ['', 'app', 'docusign'];
const CANCEL_WHEN = ['', 'now', 'period_end'];
const CANCEL_INITIATORS = ['', 'customer', 'company'];
const REFUND_KINDS = ['', 'none', 'last_payment', 'unused_days', 'all_payments'];
const REFUND_STATUSES = ['', 'succeeded', 'pending', 'failed'];
const CANCEL_POLICIES = ['', 'end_of_month', 'unused_days'];
const CODES_SOURCES = ['', 'generated', 'homeowner', 'staff'];
const CODES_MODES = ['', 'homeowner', 'generated'];
const SETUP_NOTES_MAX = 500;

const PurchaserSchema = new mongoose.Schema(
  {
    role: { type: String, enum: ['buyer', 'coBuyer', 'thirdBuyer'], default: 'buyer' },
    name: { type: String, default: '', trim: true },
    email: { type: String, default: '', trim: true, lowercase: true },
    phone: { type: String, default: '', trim: true },
    // Unticked in the send dialog = listed on the agreement but not a signer.
    signs: { type: Boolean, default: true },
    // DocuSign recipient bookkeeping, filled when the envelope is created.
    recipientId: { type: String, default: '' },
    routingOrder: { type: Number, default: null },
    // Embedded signing: in-person, or app delivery (the app emails the
    // signing link instead of DocuSign, §7.2). It does NOT mean in-person:
    // that is decided by contract.signingMode alone.
    clientUserId: { type: String, default: '' },
    signStatus: { type: String, enum: SIGNER_STATUSES, default: '' },
    deliveredAt: { type: Date, default: null },
    signedAt: { type: Date, default: null },
    declinedReason: { type: String, default: '' },
    // App delivery (§7.2): when this signer's sign_request went out (once,
    // when it became their turn), the version their link carries (staff
    // Resend bumps it so older links answer link_replaced) and the reminder
    // bookkeeping of workers/signReminderWorker.
    signRequestSentAt: { type: Date, default: null },
    signLinkVersion: { type: Number, default: 0 },
    signReminderCount: { type: Number, default: 0 },
    lastSignReminderAt: { type: Date, default: null },
  },
  { _id: false }
);

// One plan offered to this client (§2.2; interpreted only by
// services/contracts/offer.js). catalog: a Settings plan (empty label / desc =
// the catalog text, unitCents null = the catalog price, a number = this
// client's own price). custom: a one-off plan with a server key c_<6 base36>.
const OfferRowSchema = new mongoose.Schema(
  {
    key: { type: String, default: '', trim: true },
    source: { type: String, enum: OFFER_SOURCES, default: 'catalog' },
    label: { type: String, default: '', trim: true },
    desc: { type: String, default: '', trim: true },
    unitCents: { type: Number, default: null },
  },
  { _id: false }
);

// `package` is a catalog key (Setting.alarm.packages, pricing.isValidPackage)
// or a key this contract offered or printed (a custom c_ plan, or a catalog
// plan since removed from Settings). As a document validator `this` is the
// contract; an update validator (runValidators) cannot see the document, so
// there a custom-plan key is accepted on its shape alone.
function isKnownPackage(v) {
  if (v == null) return true;
  // Lazy require: pricing is pure, but keeping it out of the module's top
  // level avoids a cycle when pricing grows settings-aware helpers.
  if (require('../services/contracts/pricing').isValidPackage(v)) return true;
  if (typeof v !== 'string' || !v) return false;
  const doc = this && !(this instanceof mongoose.Query) && typeof this.get === 'function' ? this : null;
  if (!doc) return require('../services/contracts/offer').CUSTOM_KEY_RE.test(v);
  const has = (list, field) => Array.isArray(list) && list.some((row) => row && row[field] === v);
  return has(doc.priceTable, 'package') || has(doc.offer, 'key');
}

const PreviousEnvelopeSchema = new mongoose.Schema(
  {
    id: { type: String, default: '' },
    status: { type: String, default: '' },
    reason: { type: String, default: '' },
    at: { type: Date, default: null },
  },
  { _id: false }
);

const AlarmContractSchema = new mongoose.Schema(
  {
    // ---- Identity -------------------------------------------------------
    number: { type: String, required: true, unique: true }, // GA-2026-00042 (prefix: Setting.alarm.numberPrefix)
    // Builder project and lot: set for lot clients, null for custom clients
    // (§1.1). Shared screens must tolerate both being null.
    project: { type: ObjectId, ref: 'Project', default: null, index: true },
    lot: { type: ObjectId, ref: 'Lot', default: null, index: true },
    clientType: { type: String, enum: CLIENT_TYPES, default: 'lot' },
    // Household identity across restarts: 'lot:<lotId>' or 'client:<24-hex>'.
    // Filled by the pre('validate') hook below for a NEW contract that has
    // none; regenerate / start again copies it explicitly. Exactly one current
    // contract per household (one_current_per_client, below).
    clientKey: { type: String },
    // Idempotency key of the custom-client wizard (§1.3): a replayed create
    // with the same key answers the existing contract. Never copied by a
    // restart. Unique where set (unique_create_key, below).
    createKey: { type: String, default: undefined },
    // Regenerate / start again flips the old one to false and points it at
    // the new one (replacedBy); the new one points back (regeneratedFrom).
    isCurrent: { type: Boolean, default: true },
    regeneratedFrom: { type: ObjectId, ref: 'AlarmContract', default: null },
    replacedBy: { type: ObjectId, ref: 'AlarmContract', default: null },

    // ---- Property snapshot (printed on the PDF; frozen once sent) ---------
    // Custom clients need address (street) and city; lot clients get the
    // project / model / lot fields from the lot.
    property: {
      projectName: { type: String, default: '' },
      model: { type: String, default: '' },
      lotNumber: { type: String, default: '' },
      address: { type: String, default: '' },
      city: { type: String, default: '', trim: true },
      province: { type: String, default: '', trim: true },
      postalCode: { type: String, default: '', trim: true },
      closingDate: { type: Date, default: null },
    },

    // ---- Signing ----------------------------------------------------------
    purchasers: { type: [PurchaserSchema], default: [] },
    signingMode: { type: String, enum: ['remote', 'in_person', 'paper'], default: 'remote' },
    // When the agreement was fully signed (envelope completedAt, or the date
    // entered for a paper upload). Contract start for awaiting_payment rows.
    signedAt: { type: Date, default: null },
    // Direct agreements (in person, paper, or negotiated in person, §7.4):
    // printed in "Agreement details" and on the statutory statement.
    signingDetails: {
      place: { type: String, default: '', trim: true },
      solicitedBy: { type: String, default: '', trim: true },
      negotiatedBy: { type: String, default: '', trim: true },
      concludedBy: { type: String, default: '', trim: true },
      representativeTitle: { type: String, default: '', trim: true },
      negotiatedInPerson: { type: Boolean, default: false },
    },
    // The company's countersignature on a direct agreement (§7.4): the last
    // DocuSign signer, embedded, signed by a staff user.
    companySigner: {
      name: { type: String, default: '', trim: true },
      title: { type: String, default: '', trim: true },
      email: { type: String, default: '', trim: true, lowercase: true },
      userId: { type: String, default: '' },
      recipientId: { type: String, default: '' },
      clientUserId: { type: String, default: '' },
      signStatus: { type: String, enum: SIGNER_STATUSES, default: '' },
      signedAt: { type: Date, default: null },
    },

    // ---- Package + price ----------------------------------------------------
    // The plans this client is offered (§2.2, max 6; services/contracts/offer).
    // Empty = legacy: every enabled catalog plan.
    offer: { type: [OfferRowSchema], default: [] },
    // Chosen by the primary purchaser inside DocuSign (radio group), the only
    // row of a one-plan offer, or set by staff for paper / package_missing
    // contracts. Not an enum: packages are configurable, and custom plans
    // live on the contract (see isKnownPackage above).
    package: {
      type: String,
      default: null,
      validate: {
        validator: isKnownPackage,
        message: (props) => `Unknown monitoring package "${props.value}"`,
      },
    },
    packageChosenAt: { type: Date, default: null },
    packageSource: { type: String, enum: ['', 'docusign', 'admin', 'paper'], default: '' },
    // The SNAPSHOT the homeowner agreed to (pricing.pricingFor, or the matching
    // priceTable row once the agreement was rendered): every receipt, portal
    // page and the Stripe checkout charge read it, never the live catalog.
    // label / taxLabel were added with the price table; blank on older rows
    // (readers fall back to the configured package / tax labels).
    pricing: {
      unitCents: { type: Number, default: null },
      taxBps: { type: Number, default: 1300 },
      taxCents: { type: Number, default: null },
      totalCents: { type: Number, default: null },
      currency: { type: String, default: 'cad' },
      label: { type: String, default: '' },
      taxLabel: { type: String, default: '' },
    },
    // The package price table exactly as printed on the agreement PDF, frozen
    // when the agreement is rendered for a DRAFT (DocuSign / in-person send,
    // the paper preview); the latest draft render wins and a non-draft never
    // changes it. Completion takes `pricing` from the row of the chosen
    // package, so the signed document, the snapshot and the charge agree even
    // when Settings prices moved between send and signature. Empty on legacy
    // contracts (completion then falls back to pricing.pricingFor).
    priceTable: {
      type: [
        new mongoose.Schema(
          {
            package: { type: String, default: '' },
            label: { type: String, default: '' },
            desc: { type: String, default: '' },
            unitCents: { type: Number, default: null },
            taxBps: { type: Number, default: 1300 },
            taxCents: { type: Number, default: null },
            totalCents: { type: Number, default: null },
            taxLabel: { type: String, default: '' },
            currency: { type: String, default: 'cad' },
          },
          { _id: false }
        ),
      ],
      default: [],
    },
    priceTableAt: { type: Date, default: null },
    // A signed contract that needs a human before it can move on. Blocks
    // checkout and shows a red alert.
    needsAttention: { type: String, enum: ['', 'package_missing'], default: '' },

    // ---- DocuSign mirror --------------------------------------------------
    envelope: {
      id: { type: String, default: undefined }, // unique sparse index below
      status: { type: String, enum: [...ENVELOPE_STATUSES, null], default: null },
      // Send claim: draft → (sendClaimedAt set) → sent. A double click can't
      // create two envelopes; cleared on rollback.
      sendClaimedAt: { type: Date, default: null },
      sentAt: { type: Date, default: null },
      deliveredAt: { type: Date, default: null },
      completedAt: { type: Date, default: null },
      declinedAt: { type: Date, default: null },
      declinedReason: { type: String, default: '' },
      voidedAt: { type: Date, default: null },
      voidedReason: { type: String, default: '' },
      lastConnectAt: { type: Date, default: null },
      lastSyncedAt: { type: Date, default: null },
      // Completion tail claim (envelopeSync.completeEnvelope). Stale after 10
      // min so the poller can retry a crashed run; DoneAt = all steps finished.
      completionClaimedAt: { type: Date, default: null },
      completionDoneAt: { type: Date, default: null },
      // A failed completion is not retried before this (≥ 20 min back-off, §9).
      completionRetryAt: { type: Date, default: null },
      // Who emails the signing links (§7.1), stored at send: 'app' (the app's
      // sign_request, embedded recipients) or 'docusign'. '' = an envelope
      // sent before this field existed, i.e. DocuSign delivery.
      delivery: { type: String, enum: ENVELOPE_DELIVERIES, default: '' },
      // Internet agreements: each remote signer's review step before signing
      // (§7.2) and the sha256 of the exact unsigned PDF they were shown.
      reviews: {
        type: [
          new mongoose.Schema(
            {
              recipientId: { type: String, default: '' },
              reviewedAt: { type: Date, default: null },
              pdfSha256: { type: String, default: '' },
            },
            { _id: false }
          ),
        ],
        default: [],
      },
      // A sign_request that could not be delivered (§7.2): shown on the
      // contract as "Signing email not delivered" until a send succeeds.
      signEmailProblem: {
        at: { type: Date, default: null },
        message: { type: String, default: '' },
      },
    },
    previousEnvelopes: { type: [PreviousEnvelopeSchema], default: [] },

    // ---- Stored PDFs (ContractDocument refs) --------------------------------
    documents: {
      unsigned: { type: ObjectId, ref: 'ContractDocument', default: null },
      signed: { type: ObjectId, ref: 'ContractDocument', default: null },
      certificate: { type: ObjectId, ref: 'ContractDocument', default: null },
      // Copies of the SIGNED agreement that really went out (§7.5): a row is
      // written only when a send with the signed PDF attached succeeded.
      // copySentAt = the earliest of them; copyReceivedAt = the client got a
      // copy by hand (paper / in person); copyAlertAt = the last
      // copy_not_delivered admin alert.
      copies: {
        type: [
          new mongoose.Schema(
            {
              email: { type: String, default: '', trim: true, lowercase: true },
              sentAt: { type: Date, default: null },
              messageId: { type: String, default: '' },
              kind: { type: String, default: '' },
            },
            { _id: false }
          ),
        ],
        default: [],
      },
      copySentAt: { type: Date, default: null },
      copyReceivedAt: { type: Date, default: null },
      copyAlertAt: { type: Date, default: null },
    },

    // ---- Stripe mirror ------------------------------------------------------
    // Aggregates (paidCount … consecutiveMissed) are RECOMPUTED from
    // ContractPayment by billing.recomputeBillingAggregates — never $inc'd, so
    // webhook replays can't double count.
    billing: {
      status: { type: String, enum: BILLING_STATUSES, default: 'none' },
      customerId: { type: String, default: '', index: true },
      subscriptionId: { type: String, default: undefined }, // unique sparse index below
      priceId: { type: String, default: '' },
      checkoutSessionId: { type: String, default: '' },
      checkoutExpiresAt: { type: Date, default: null },
      startedAt: { type: Date, default: null },
      currentPeriodStart: { type: Date, default: null },
      currentPeriodEnd: { type: Date, default: null }, // = next charge date
      cancelAtPeriodEnd: { type: Boolean, default: false },
      canceledAt: { type: Date, default: null },
      endedAt: { type: Date, default: null },
      pmBrand: { type: String, default: '' },
      pmLast4: { type: String, default: '' },
      pmExpMonth: { type: Number, default: null },
      pmExpYear: { type: Number, default: null },
      firstPaidAt: { type: Date, default: null },
      lastPaidAt: { type: Date, default: null },
      paidCount: { type: Number, default: 0 },
      totalPaidCents: { type: Number, default: 0 }, // net of refunds, incl. tax
      totalTaxCents: { type: Number, default: 0 },
      failedCount: { type: Number, default: 0 }, // invoices with ≥1 failed attempt
      missedCount: { type: Number, default: 0 }, // billing periods currently missed
      missedOpenCents: { type: Number, default: 0 },
      consecutiveMissed: { type: Number, default: 0 }, // newest-first run of missed periods
      lastFailureAt: { type: Date, default: null },
      lastFailureMessage: { type: String, default: '' },
      lastReconciledAt: { type: Date, default: null },
      // When the subscription last written here was read from Stripe; an
      // older read never overwrites a newer one (billing.js READ_AT).
      subscriptionReadAt: { type: Date, default: null },
    },

    // ---- Derived status (see header) ----------------------------------------
    status: { type: String, enum: CONTRACT_STATUSES, default: 'draft', index: true },

    // ---- Toggles + reminder bookkeeping -------------------------------------
    reminders: {
      enabled: { type: Boolean, default: true }, // admin or homeowner can turn off
      // Claim for the upcoming-payment email: the period end we last reminded
      // about (one reminder per billing period).
      lastRemindedPeriodEnd: { type: Date, default: null },
      lastRemindedAt: { type: Date, default: null },
      // "MM/YYYY" of the card we last sent an expiry notice for.
      lastCardExpiryNoticeFor: { type: String, default: '' },
      // v2: repeated failed-payment reminders (Setting.alarm.failedPaymentReminderDays).
      // failedNoticeForFailureAt = the billing.lastFailureAt the count belongs
      // to; a new failure (or a successful payment) resets the count.
      failedNoticeCount: { type: Number, default: 0 },
      lastFailedNoticeAt: { type: Date, default: null },
      failedNoticeForFailureAt: { type: Date, default: null },
    },
    invoiceEmails: {
      enabled: { type: Boolean, default: true },
    },
    portal: {
      invitedAt: { type: Date, default: null }, // welcome-email claim
      inviteCount: { type: Number, default: 0 },
      // Automatic welcome attempts where nothing went out (SMTP down …); the
      // contract tail worker backs off on these. Reset by a successful send.
      inviteFailures: { type: Number, default: 0 },
      lastInviteFailureAt: { type: Date, default: null },
      firstLoginAt: { type: Date, default: null },
      // Portal "Send us a message" requests not yet marked handled by staff
      // (§5.2); the requests themselves are portal_request ContractEvents.
      openRequests: { type: Number, default: 0 },
      lastRequestAt: { type: Date, default: null },
    },
    paymentSetupNudgeSentAt: { type: Date, default: null },
    // v2: repeated nudges (Setting.alarm.paymentSetupNudgeRepeatDays / maxPaymentSetupNudges).
    paymentSetupNudgeCount: { type: Number, default: 0 },
    // v2: the magic "set up your payment" link (services/contracts/paylink.js).
    payLink: {
      lastSentAt: { type: Date, default: null },
      sentCount: { type: Number, default: 0 },
    },

    // ---- v2: the alarm account itself (docs/alarm-monitoring-v2-design.md) --
    // Codes (PINs, passcode phrases) are NOT here: they live encrypted in
    // AlarmSecret; only bookkeeping about them is stored on the contract.
    alarm: {
      accountNumber: { type: String, default: '' }, // "AK84501"; unique when set (index below)
      accountAssignedAt: { type: Date, default: null },
      // Start again with keepAccountNumber (§3.6): the number moved to the new
      // contract; kept here so deleting the restart draft can give it back.
      previousAccountNumber: { type: String, default: '' },
      codesVersion: { type: Number, default: 0 },
      codesGeneratedAt: { type: Date, default: null },
      codesViewedAt: { type: Date, default: null },
      codesViewedBy: { type: String, default: '' },
      // Who set the current codes (§4.1). '' = not recorded (older codes).
      codesSource: { type: String, enum: CODES_SOURCES, default: '' },
      // Setting.alarm.codesSource snapshotted at send: 'homeowner' = the
      // completion tail does not generate codes. '' = sent before this field
      // existed, which means generated.
      codesMode: { type: String, enum: CODES_MODES, default: '' },
      // PIN holders (the first is the main user). PIN values are in AlarmSecret.
      users: {
        type: [
          new mongoose.Schema(
            {
              name: { type: String, default: '', trim: true },
              type: { type: String, enum: ['main', 'user'], default: 'user' },
              purchaserIndex: { type: Number, default: null },
            },
            { _id: false }
          ),
        ],
        default: [],
      },
      system: {
        panelModel: { type: String, default: '' },
        keypads: { type: String, default: '' },
        sensors: { type: String, default: '' },
        connection: { type: String, default: '' },
        appName: { type: String, default: '' },
        notes: { type: String, default: '' },
      },
      installationStatus: { type: String, enum: ['pending', 'scheduled', 'installed'], default: 'pending' },
      installedOn: { type: Date, default: null }, // date-only (12:00 UTC)
      installedBy: { type: String, default: '' },
      installNotes: { type: String, default: '' },
      // Emergency contacts in call order (§4.1; rules in
      // services/contracts/setupRules). Third-party personal information:
      // never in emails, masked in the portal after submit, emptied by the
      // retention worker once the agreement has ended.
      callList: {
        type: [
          new mongoose.Schema(
            {
              name: { type: String, default: '', trim: true },
              relationship: { type: String, default: '', trim: true },
              phone: { type: String, default: '', trim: true },
              email: { type: String, default: '', trim: true, lowercase: true },
              hasKeys: { type: Boolean, default: false },
            },
            { _id: false }
          ),
        ],
        default: [],
      },
      // Monitoring setup: contacts and codes entered by the homeowner in the
      // portal (or by staff), §4. status '' = unknown: a contract stored
      // before this existed, until seedBoot.migrateLegacySetup marks it
      // 'legacy' or 'submitted'. Reminders only ever go to an explicit status.
      setup: {
        status: { type: String, enum: SETUP_STATUSES, default: '' },
        contactsUpdatedAt: { type: Date, default: null },
        codesUpdatedAt: { type: Date, default: null },
        submittedAt: { type: Date, default: null },
        submittedBy: { type: String, default: '' },
        // Changed since staff last copied it to the monitoring centre.
        pendingSync: { type: Boolean, default: false },
        syncedAt: { type: Date, default: null },
        syncedBy: { type: String, default: '' },
        // The homeowner confirmed every contact agreed to be listed (§4.3).
        contactsConsentAt: { type: Date, default: null },
        contactsConsentBy: { type: String, default: '' },
        // Pets, gate code, notes for responders.
        notes: { type: String, default: '', maxlength: SETUP_NOTES_MAX },
        reminderCount: { type: Number, default: 0 },
        lastReminderAt: { type: Date, default: null },
        // Codes and contacts deleted after the agreement ended (§4.7).
        purgedAt: { type: Date, default: null },
      },
      // Generated PDFs (ContractDocument kinds code_sheet / welcome_packet).
      documents: {
        codeSheet: { type: ObjectId, ref: 'ContractDocument', default: null },
        welcomePacket: { type: ObjectId, ref: 'ContractDocument', default: null },
        codeSheetGeneratedAt: { type: Date, default: null },
        welcomePacketGeneratedAt: { type: Date, default: null },
        // Welcome packet email: claim-then-confirm (contractDocuments.
        // sendWelcomePacket). ClaimedAt is taken before the render + send and
        // is stale after 10 min (same rule as envelope.completionClaimedAt);
        // SentAt is written only once the email really went out, so a crash
        // mid-send leaves it null and workers/contractTailWorker retries
        // (Attempts is bounded, LastError says why the last try failed).
        welcomePacketClaimedAt: { type: Date, default: null },
        welcomePacketSentAt: { type: Date, default: null },
        welcomePacketAttempts: { type: Number, default: 0 },
        welcomePacketLastError: { type: String, default: '' },
      },
    },

    // ---- Monitoring live (§8.6) -----------------------------------------------
    // Staff "Mark monitoring live". Drives the plan box start date, the
    // statutory late_start rule and the proof-of-monitoring letter.
    monitoringStartedAt: { type: Date, default: null },
    monitoringStartedBy: { type: String, default: '' },

    // ---- Cancel, refunds and the customer's own cancel request (§3) ---------
    // Written by the cancel route BEFORE Stripe is called (emailPending keeps
    // billing from sending a second 'canceled' email, §3.4).
    cancel: {
      when: { type: String, enum: CANCEL_WHEN, default: '' },
      initiatedBy: { type: String, enum: CANCEL_INITIATORS, default: '' },
      refundKind: { type: String, enum: REFUND_KINDS, default: '' },
      refundCents: { type: Number, default: 0 },
      refundIds: { type: [String], default: [] },
      refundStatus: { type: String, enum: REFUND_STATUSES, default: '' },
      refundError: { type: String, default: '' },
      emailPending: { type: Boolean, default: false },
      notified: { type: Boolean, default: false },
      // The statutory window that was open (statutory.js rule key), if any.
      statutoryRule: { type: String, default: '' },
      // A refund below the agreement / legal minimum, recorded (§3.3).
      override: {
        kind: { type: String, default: '' },
        note: { type: String, default: '' },
        by: { type: String, default: '' },
        at: { type: Date, default: null },
      },
      at: { type: Date, default: null },
      by: { type: String, default: '' },
    },
    // "Cancel my service" from the portal (§3.5). requestedAt is the notice
    // date; staff finish it in the Cancel dialog (handledAt / handledBy).
    cancelRequest: {
      requestedAt: { type: Date, default: null },
      effectiveAt: { type: Date, default: null },
      effective: { type: String, enum: ['', 'today', 'period_end'], default: '' },
      by: { type: String, default: '' },
      handledAt: { type: Date, default: null },
      handledBy: { type: String, default: '' },
    },
    // Setting.alarm.cancelRefundPolicy frozen at send. '' = sent before the
    // policy existed, which the cancel rules read as 'unused_days'.
    cancelPolicy: { type: String, enum: CANCEL_POLICIES, default: '' },
    // 2 = sent with the published agreement ('2026-12'): the statutory
    // windows apply. 0 = legacy (warnings only).
    legalRules: { type: Number, default: 0 },

    // ---- Audit ----------------------------------------------------------------
    termsVersion: { type: String, default: '' },
    notes: { type: String, default: '' },
    createdBy: { type: String, default: '' },
    canceledBy: { type: String, default: '' },
    cancelReason: { type: String, default: '' },
  },
  { timestamps: true }
);

// One current contract per household. clientKey is a string on every
// contract once seedBoot.migrateContractClients has run; the $type filter
// keeps a contract stored before that (no key yet) out of the index. This
// replaced one_current_per_lot, which the same migration drops: a lot-less
// contract would index as lot null and collide with every other one.
AlarmContractSchema.index(
  { clientKey: 1 },
  { unique: true, partialFilterExpression: { isCurrent: true, clientKey: { $type: 'string' } }, name: 'one_current_per_client' }
);
AlarmContractSchema.index({ clientKey: 1, createdAt: -1 });
// Unique where set. A partial index rather than a sparse one so that a
// createKey stored as null by mistake can never collide with another.
AlarmContractSchema.index(
  { createKey: 1 },
  { unique: true, partialFilterExpression: { createKey: { $type: 'string' } }, name: 'unique_create_key' }
);
AlarmContractSchema.index({ 'envelope.id': 1 }, { unique: true, sparse: true });
AlarmContractSchema.index({ 'billing.subscriptionId': 1 }, { unique: true, sparse: true });
AlarmContractSchema.index({ lot: 1, createdAt: -1 });
AlarmContractSchema.index({ status: 1, 'billing.currentPeriodEnd': 1 });
AlarmContractSchema.index({ project: 1, status: 1 });
// Monitoring account numbers are unique once assigned ('' = not yet).
AlarmContractSchema.index(
  { 'alarm.accountNumber': 1 },
  { unique: true, partialFilterExpression: { 'alarm.accountNumber': { $type: 'string', $gt: '' } }, name: 'unique_account_number' }
);

// Household identity for a NEW contract that was not given one (§1.1). Only
// when isNew && !clientKey: regenerate / start again copies the old key
// explicitly, and an existing contract's key must never move (it is what ties
// a restart chain together). A lot client is 'lot:<lotId>'; a custom client
// gets 'client:<its own _id>', the same shape migrateContractClients gives a
// stored lot-less contract. A new contract with no lot is a custom client
// whatever clientType says, so the key and the type cannot disagree.
// validateSync() does not run this hook; validate() and save() do.
AlarmContractSchema.pre('validate', function fillClientKey(next) {
  if (this.isNew) {
    if (!this.lot && this.clientType !== 'custom') this.clientType = 'custom';
    if (!this.clientKey) {
      // `lot` may hold a populated Lot document when assigned one.
      const lotId = this.lot && this.lot._id ? this.lot._id : this.lot;
      this.clientKey = lotId ? `lot:${String(lotId)}` : `client:${String(this._id)}`;
    }
  }
  next();
});

// Keep the stored status in step with the mirrors on every save().
AlarmContractSchema.pre('save', function deriveStatus(next) {
  this.status = deriveContractStatus(this);
  next();
});

// Recompute + persist after an atomic update (updateOne / findOneAndUpdate
// bypass the save hook). Returns { from, to, changed }. Compare-and-set on the
// old status so two concurrent refreshes can't fight.
AlarmContractSchema.statics.refreshStatus = async function refreshStatus(id) {
  const c = await this.findById(id).select('status envelope.status billing.status').lean();
  if (!c) return { from: null, to: null, changed: false };
  const to = deriveContractStatus(c);
  if (to === c.status) return { from: c.status, to, changed: false };
  const r = await this.updateOne({ _id: id, status: c.status }, { $set: { status: to } });
  return { from: c.status, to, changed: r.modifiedCount > 0 };
};

// Contract number prefix (Setting.alarm.numberPrefix): a letter, then up to 7
// letters or digits. Anything else falls back to 'GA' so a bad setting can
// never stop a contract from being created.
const DEFAULT_NUMBER_PREFIX = 'GA';
const NUMBER_PREFIX_RE = /^[A-Z][A-Z0-9]{0,7}$/;

/**
 * Normalise a stored number prefix: trimmed, upper case, or 'GA' when it is
 * missing or not a valid prefix.
 * @param {*} prefix
 * @returns {string}
 */
function normalizeNumberPrefix(prefix) {
  const p = String(prefix == null ? '' : prefix).trim().toUpperCase();
  return NUMBER_PREFIX_RE.test(p) ? p : DEFAULT_NUMBER_PREFIX;
}

// Pure: "GA-2026-00042". The prefix applies to new numbers only: a stored
// number is never rewritten when the setting changes.
AlarmContractSchema.statics.formatNumber = function formatNumber(seq, date = new Date(), prefix = DEFAULT_NUMBER_PREFIX) {
  return `${normalizeNumberPrefix(prefix)}-${date.getUTCFullYear()}-${String(seq).padStart(5, '0')}`;
};

// Allocate the next contract number from the Setting counter ($inc is atomic,
// so concurrent creates never share a number). The prefix is read in the same
// round trip.
AlarmContractSchema.statics.allocateNumber = async function allocateNumber(date = new Date()) {
  const Setting = mongoose.model('Setting');
  await Setting.getSingleton(); // make sure the singleton exists
  const s = await Setting.findOneAndUpdate(
    { key: 'singleton' },
    { $inc: { 'alarm.contractSeq': 1 } },
    { new: true, projection: { 'alarm.contractSeq': 1, 'alarm.numberPrefix': 1 } }
  ).lean();
  return this.formatNumber(s.alarm.contractSeq, date, s.alarm.numberPrefix);
};

AlarmContractSchema.statics.SIGNER_STATUSES = SIGNER_STATUSES;
AlarmContractSchema.statics.CLIENT_TYPES = CLIENT_TYPES;
AlarmContractSchema.statics.OFFER_SOURCES = OFFER_SOURCES;
AlarmContractSchema.statics.SETUP_STATUSES = SETUP_STATUSES;
AlarmContractSchema.statics.ENVELOPE_DELIVERIES = ENVELOPE_DELIVERIES;
AlarmContractSchema.statics.CANCEL_WHEN = CANCEL_WHEN;
AlarmContractSchema.statics.CANCEL_INITIATORS = CANCEL_INITIATORS;
AlarmContractSchema.statics.REFUND_KINDS = REFUND_KINDS;
AlarmContractSchema.statics.REFUND_STATUSES = REFUND_STATUSES;
AlarmContractSchema.statics.CANCEL_POLICIES = CANCEL_POLICIES;
AlarmContractSchema.statics.CODES_SOURCES = CODES_SOURCES;
AlarmContractSchema.statics.CODES_MODES = CODES_MODES;
AlarmContractSchema.statics.SETUP_NOTES_MAX = SETUP_NOTES_MAX;
AlarmContractSchema.statics.NUMBER_PREFIX_RE = NUMBER_PREFIX_RE;
AlarmContractSchema.statics.normalizeNumberPrefix = normalizeNumberPrefix;

module.exports = mongoose.model('AlarmContract', AlarmContractSchema);
