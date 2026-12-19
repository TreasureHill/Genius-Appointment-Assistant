const crypto = require('crypto');
const AlarmContract = require('../../models/AlarmContract');
const ContractDocument = require('../../models/ContractDocument');
const Setting = require('../../models/Setting');
const env = require('../../config/env');
const docusign = require('./docusign');
const signersLib = require('./signers');
const agreementPdf = require('./agreementPdf');
const pricing = require('./pricing');
const eventLogger = require('./eventLogger');
const portalTokens = require('./portalTokens');
const emails = require('./emails');
const offerLib = require('./offer');
const statutory = require('./statutory');
const clientLabel = require('./clientLabel');
const { contractError } = require('./errors');
const { ENVELOPE_STATUSES, canAdvanceEnvelope, envelopeStatusesBelow, assertCan } = require('./status');

// Envelope lifecycle — the ONE code path for DocuSign status, used by the
// Connect webhook, the poller and the admin Refresh button, plus the send /
// void / resend actions and the paper-upload tail.
//
// Owner: DocuSign track (tests: contractDocusign.test.js).
//
// Conventions:
//  - always re-fetch the envelope + recipients from DocuSign; the Connect
//    payload is only a hint
//  - envelope.status writes are compare-and-set with
//    status.envelopeStatusesBelow(to); then AlarmContract.refreshStatus(id)
//  - ContractEvents only for real transitions (eventLogger.logContractEvent)
//  - completion is guarded by the envelope.completionClaimedAt claim (stale
//    after 10 min) and finished by setting envelope.completionDoneAt
//
// Collaborators are used through their module objects (docusign.x,
// portalTokens.x, AlarmContract.x …) rather than destructured, so the tests
// can stub them with no database or network.
//
// Signing (docs/clients-portal-design.md §7):
//  - delivery (§7.1): at send, envelope.delivery = 'app' when
//    Setting.alarm.signingEmail is 'app' AND Resend is configured
//    (mailer.isConfiguredFor('monitoring')), else 'docusign' (the send event
//    says why); '' for in-person envelopes and envelopes sent before the
//    field existed (today's behaviour)
//  - app delivery (§7.2): remote signers are embedded recipients; the app
//    emails `sign_request` to the signer(s) whose turn it is (lowest unsigned
//    routing order), each once (purchasers[i].signRequestSentAt). Every sync
//    (Connect, the poller, the signing return page, Refresh) calls
//    sendSignRequests, so the next signer gets theirs as soon as the previous
//    one is seen to finish. A failed or skipped send records
//    envelope.signEmailProblem and is retried by workers/signReminderWorker
//  - direct agreements (§7.4): the company signs last (companySigner,
//    signers.companySignerSpec)
//  - copies (§7.5): documents.copies only for sends that carried the signed
//    PDF (recordCopies)
//  - snapshot at send: envelope.delivery, cancelPolicy, alarm.codesMode,
//    termsVersion / legalRules (the published agreement, §8.1)

const CLAIM_STALE_MS = 10 * 60 * 1000;
// A failed completion tail is not retried by the workers before this (§9).
const COMPLETION_RETRY_MS = 20 * 60 * 1000;
// The terms version of the published agreement (§8.1) when Settings do not name one.
const PUBLISHED_TERMS_VERSION = '2026-12';
// Fixed DocuSign void wording (§3.1 / §7.2): DocuSign shows it to the signers.
const VOID_REASONS = Object.freeze({
  declinedByClient: 'Declined by the client',
  sendFailed: 'Sending failed, a new agreement will follow',
});

// v2 completion-tail hook (monitoring account number, alarm defaults, panel
// codes — services/contracts/contractDocuments.onContractCompleted). Required
// lazily because that module reaches into other tracks' code, and injectable
// (envelopeSync._deps) so tests with stubbed models can observe or silence it.
// The other seams: whether Alarm Monitoring email can go out (Resend), the
// staff user behind a send (the company's countersigner), the clock.
const deps = {
  onContractCompleted: (contractId, opts) => require('./contractDocuments').onContractCompleted(contractId, opts),
  monitoringEmailConfigured: () => require('../mailer').isConfiguredFor('monitoring'),
  findStaffUser: async (username) => {
    if (!username) return null;
    const User = require('../../models/User');
    return User.findOne({ username: String(username).trim().toLowerCase() }).select('_id username name email').lean();
  },
  // A staff user by id, with what access.can needs (changeCompanySigner).
  findUserById: async (id) => {
    const mongoose = require('mongoose');
    if (!id || !mongoose.isValidObjectId(String(id))) return null;
    const User = require('../../models/User');
    return User.findById(String(id)).select('_id username name email role modules active').lean();
  },
  now: () => new Date(),
};

// Signer statuses that mean "has signed".
const SIGNED = new Set(['signed', 'completed']);

// Signer (recipient) statuses only move forward too. Declined is final.
const SIGNER_RANK = Object.freeze({
  '': 0,
  created: 1,
  sent: 2,
  autoresponded: 2,
  delivered: 3,
  signed: 4,
  completed: 5,
  declined: 5,
});

function toDate(v) {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

function sameId(a, b) {
  return String(a) === String(b);
}

function claimFilter(field, now) {
  return { $or: [{ [field]: null }, { [field]: { $lt: new Date(now.getTime() - CLAIM_STALE_MS) } }] };
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Pure: what a fresh DocuSign read means for our mirror.
 * @param {object} contract           lean AlarmContract
 * @param {object} envelope           raw GET /envelopes/{id}
 * @param {{signers?: object[]}} recipients raw GET /recipients
 * @returns {{to: string|null, advance: boolean, envelopeSet: object,
 *   purchaserSet: object, signerEvents: Array<{type: string, index: number, name: string, at: Date|null}>,
 *   declinedReason: string, companySet: object, companySigned: {name: string, at: Date|null}|null,
 *   companyTurnStarted: boolean}}
 *   companySet / companySigned / companyTurnStarted: the company's countersigner
 *   (direct agreements, §7.4) — its status, and whether it just signed or just
 *   became the one to sign
 */
function planEnvelopeSync(contract, envelope, recipients) {
  const c = contract || {};
  const e = envelope || {};
  const cur = (c.envelope && c.envelope.status) || null;
  const raw = String(e.status || '').toLowerCase();
  const to = ENVELOPE_STATUSES.includes(raw) ? raw : null;
  const advance = Boolean(to && canAdvanceEnvelope(cur, to));
  const signers = (recipients && recipients.signers) || [];

  // ---- per purchaser ------------------------------------------------------
  const purchaserSet = {};
  const signerEvents = [];
  let declinedReason = '';
  (c.purchasers || []).forEach((p, i) => {
    let r = null;
    if (p.recipientId) r = signers.find((s) => String(s.recipientId) === String(p.recipientId));
    if (!r && p.email) r = signers.find((s) => signersLib.signerKey(s) === signersLib.signerKey(p));
    if (!r) return;
    const st = String(r.status || '').toLowerCase();
    if (r.declinedReason && !declinedReason) declinedReason = String(r.declinedReason);
    const from = p.signStatus || '';
    if (Object.prototype.hasOwnProperty.call(SIGNER_RANK, st) && SIGNER_RANK[st] > (SIGNER_RANK[from] || 0)) {
      purchaserSet[`purchasers.${i}.signStatus`] = st;
      if ((st === 'signed' || st === 'completed') && !(from === 'signed' || from === 'completed')) {
        signerEvents.push({ type: 'recipient_signed', index: i, name: p.name || p.email, at: toDate(r.signedDateTime) });
      }
    }
    const delivered = toDate(r.deliveredDateTime);
    if (delivered && !p.deliveredAt) purchaserSet[`purchasers.${i}.deliveredAt`] = delivered;
    const signed = toDate(r.signedDateTime);
    if (signed && !p.signedAt) purchaserSet[`purchasers.${i}.signedAt`] = signed;
    if (st === 'declined' && r.declinedReason && !p.declinedReason) {
      purchaserSet[`purchasers.${i}.declinedReason`] = String(r.declinedReason).slice(0, 500);
    }
  });

  // ---- the company's countersigner (direct agreements, §7.4) ----------------
  const companySet = {};
  let companySigned = null;
  let companyTurnStarted = false;
  const cs = c.companySigner || {};
  if (cs.recipientId) {
    const r = signers.find((s) => String(s.recipientId) === String(cs.recipientId));
    if (r) {
      const st = String(r.status || '').toLowerCase();
      const from = cs.signStatus || '';
      if (Object.prototype.hasOwnProperty.call(SIGNER_RANK, st) && SIGNER_RANK[st] > (SIGNER_RANK[from] || 0)) {
        companySet['companySigner.signStatus'] = st;
        if (SIGNED.has(st) && !SIGNED.has(from)) companySigned = { name: cs.name || String(r.name || ''), at: toDate(r.signedDateTime) };
        // DocuSign moves a recipient from 'created' to 'sent' when the
        // routing reaches it: every homeowner has signed.
        if ((st === 'sent' || st === 'delivered') && (from === '' || from === 'created')) companyTurnStarted = true;
      }
      const signed = toDate(r.signedDateTime);
      if (signed && !cs.signedAt) companySet['companySigner.signedAt'] = signed;
    }
  }

  // ---- envelope ------------------------------------------------------------
  const envelopeSet = {};
  if (advance) {
    envelopeSet['envelope.status'] = to;
    const old = c.envelope || {};
    const sent = toDate(e.sentDateTime);
    if (sent && !old.sentAt) envelopeSet['envelope.sentAt'] = sent;
    const delivered = toDate(e.deliveredDateTime);
    if (delivered && !old.deliveredAt) envelopeSet['envelope.deliveredAt'] = delivered;
    if (to === 'completed') {
      const done = toDate(e.completedDateTime) || toDate(e.statusChangedDateTime) || new Date();
      envelopeSet['envelope.completedAt'] = done;
      if (!c.signedAt) envelopeSet.signedAt = done;
    }
    if (to === 'declined') {
      envelopeSet['envelope.declinedAt'] = toDate(e.declinedDateTime) || toDate(e.statusChangedDateTime) || new Date();
      envelopeSet['envelope.declinedReason'] = declinedReason.slice(0, 500);
    }
    if (to === 'voided') {
      envelopeSet['envelope.voidedAt'] = toDate(e.voidedDateTime) || toDate(e.statusChangedDateTime) || new Date();
      envelopeSet['envelope.voidedReason'] = String(e.voidedReason || '').slice(0, 500);
    }
  }
  return { to, advance, envelopeSet, purchaserSet, signerEvents, declinedReason, companySet, companySigned, companyTurnStarted };
}

const TRANSITION_EVENT = Object.freeze({
  sent: 'sent',
  delivered: 'delivered',
  completed: 'completed',
  declined: 'declined',
  voided: 'voided',
});

function transitionMessage(to, plan, contract) {
  switch (to) {
    case 'delivered':
      return 'Agreement opened by a purchaser';
    case 'declined':
      return `Agreement declined${plan.declinedReason ? `: ${plan.declinedReason}` : ''}`;
    case 'voided':
      return `Envelope voided${plan.envelopeSet['envelope.voidedReason'] ? `: ${plan.envelopeSet['envelope.voidedReason']}` : ''}`;
    case 'sent':
      return `Agreement sent for signature (${(contract.purchasers || []).filter((p) => p.recipientId).length} signer(s))`;
    default:
      return to;
  }
}

/**
 * Sync one envelope from DocuSign and apply it. Never trusts a payload.
 * Unknown envelope → { ignored: 'unknown_envelope' } (still a 200 for Connect).
 * @param {string} envelopeId
 * @param {{actor?: 'docusign'|'docusign_poller'|'user'|'system', actorName?: string}} [opts]
 * @returns {Promise<{ok: boolean, contractId?: string, envelopeStatus?: string, status?: string,
 *   changed?: boolean, signersChanged?: boolean, completed?: boolean, ignored?: string}>}
 */
async function applyEnvelopeStatus(envelopeId, { actor = 'system', actorName = '' } = {}) {
  if (!envelopeId) return { ok: true, ignored: 'unknown_envelope' };
  const c = await AlarmContract.findOne({ 'envelope.id': String(envelopeId) }).lean();
  if (!c) return { ok: true, ignored: 'unknown_envelope' };

  const [envelope, recipients] = await Promise.all([
    docusign.getEnvelope(envelopeId),
    docusign.getRecipientsWithTabs(envelopeId),
  ]);
  const plan = planEnvelopeSync(c, envelope, recipients);
  const now = new Date();

  let changed = false;
  if (plan.advance) {
    const r = await AlarmContract.updateOne(
      { _id: c._id, 'envelope.id': String(envelopeId), 'envelope.status': { $in: envelopeStatusesBelow(plan.to) } },
      { $set: plan.envelopeSet }
    );
    changed = r.modifiedCount > 0;
  }
  // Signer progress + sync stamp. Not compare-and-set: the values come from
  // the fresh read and only ever move forward (planEnvelopeSync). The
  // company's "now it is our turn" step is written on its own below, as a
  // compare-and-set, so only one sync sends the countersign alert.
  const companySet = { ...(plan.companySet || {}) };
  if (plan.companyTurnStarted) delete companySet['companySigner.signStatus'];
  await AlarmContract.updateOne({ _id: c._id }, { $set: { ...plan.purchaserSet, ...companySet, 'envelope.lastSyncedAt': now } });
  let countersignDue = false;
  if (plan.companyTurnStarted) {
    const r = await AlarmContract.updateOne(
      { _id: c._id, 'companySigner.signStatus': { $in: ['', 'created'] } },
      { $set: { 'companySigner.signStatus': plan.companySet['companySigner.signStatus'] } }
    );
    countersignDue = Boolean(r && r.modifiedCount);
  }
  const rs = await AlarmContract.refreshStatus(c._id);

  for (const ev of plan.signerEvents) {
    await eventLogger.logContractEvent({
      contract: c,
      type: 'recipient_signed',
      actor,
      actorName,
      message: `${ev.name} signed`,
      meta: { purchaserIndex: ev.index },
    });
  }
  if (plan.companySigned) {
    await eventLogger.logContractEvent({
      contract: c,
      type: 'countersigned',
      actor,
      actorName,
      message: `Countersigned for the company by ${plan.companySigned.name || 'the representative'}`,
      meta: { recipientId: String((c.companySigner && c.companySigner.recipientId) || '') },
    });
  }
  // Remote direct agreement: staff countersign from the contract page once
  // every homeowner has signed (in person they sign on the same device).
  if (countersignDue && c.signingMode !== 'in_person') {
    await emails.sendAdminAlert({
      contract: c,
      alertKind: 'countersign_ready',
      title: `${c.number}: ready for the company's countersignature`,
      lines: ['Every client has signed. Open the contract and click Countersign to finish the agreement.'],
      minimal: true,
    });
  }
  // 'completed' is logged by completeEnvelope once the tail has run, with
  // the chosen package in the message (one milestone, not two).
  if (changed && plan.to !== 'completed') {
    await eventLogger.logContractEvent({
      contract: c,
      type: TRANSITION_EVENT[plan.to] || 'note',
      actor,
      actorName,
      message: transitionMessage(plan.to, plan, c),
      fromStatus: rs.from || c.status || '',
      toStatus: rs.to || '',
      meta: { envelopeId: String(envelopeId), envelopeStatus: plan.to },
    });
    if (plan.to === 'declined' || plan.to === 'voided') {
      const reason = plan.to === 'declined' ? plan.declinedReason : plan.envelopeSet['envelope.voidedReason'];
      await emails.sendAdminAlert({
        contract: c,
        alertKind: plan.to,
        title: `${c.number}: agreement ${plan.to}`,
        lines: [
          clientLabel.propertyLabel(c),
          reason ? `Reason: ${reason}` : 'No reason given.',
          'Start again from the contract page to send a new agreement.',
        ].filter(Boolean),
      });
    }
  }

  const envelopeStatus = changed ? plan.to : (c.envelope && c.envelope.status) || null;
  // App delivery: whoever's turn it is now gets their signing email (once;
  // a no-op when nothing changed). Never fails the sync.
  if ((envelopeStatus === 'sent' || envelopeStatus === 'delivered') && isAppDelivery(c)) {
    try {
      await sendSignRequests(c._id, { actor, actorName });
    } catch (err) {
      console.warn('[contracts] signing email after a sync failed', String(c._id), err && err.message);
    }
  }
  let completed = false;
  if (envelopeStatus === 'completed' && !(c.envelope && c.envelope.completionDoneAt)) {
    const done = await completeEnvelope(c._id, { actor, actorName });
    completed = Boolean(done.done);
  }
  return {
    ok: true,
    contractId: String(c._id),
    envelopeStatus,
    status: rs.to || c.status,
    changed,
    // A signer (or the company's countersigner) moved on while the envelope
    // status stayed the same: an app envelope's turn passing to the next.
    signersChanged: Object.keys(plan.purchaserSet).length > 0 || Object.keys(plan.companySet || {}).length > 0,
    completed,
  };
}

// Upsert one DocuSign-sourced document (signed PDF / certificate). The
// partial unique index {contract, envelopeId, kind} makes a second run
// replace rather than duplicate. findOneAndUpdate skips the model's
// pre-validate hook, so `singleton` is set here explicitly.
async function storeEnvelopeDocument({ contract, envelopeId, kind, filename, data }) {
  if (!Buffer.isBuffer(data) || !data.length) throw contractError('envelope_failed', `DocuSign returned an empty ${kind}`);
  if (data.length > ContractDocument.MAX_BYTES) throw contractError('document_too_large', `${kind} is larger than 15 MB`);
  return ContractDocument.findOneAndUpdate(
    { contract: contract._id, envelopeId, kind, singleton: true },
    {
      $set: {
        source: 'docusign',
        filename,
        contentType: 'application/pdf',
        data,
        size: data.length,
        sha256: sha256(data),
      },
      $setOnInsert: { contract: contract._id, envelopeId, kind, singleton: true },
    },
    { upsert: true, new: true, projection: { data: 0 } }
  ).lean();
}

/**
 * Completion tail for a completed envelope (claim-guarded, idempotent):
 * the plan — kept when it is one this agreement offered
 * (offer.isOfferedKey), the only row of a one-plan agreement (a fixed plan,
 * no radio), else the radio the primary purchaser chose
 * (docusign.extractPackageChoice limited to offer.offeredKeys); none →
 * needsAttention 'package_missing' + admin_alert email. The pricing snapshot
 * comes from the contract's frozen priceTable row (pricing.snapshotFor).
 * Then the signed PDF + certificate (ContractDocument upserts with sha256),
 * the v2 alarm tail (account number, defaults, codes, setup status —
 * contractDocuments.onContractCompleted, never fatal), portal users, the
 * welcome email with the signed copy (inviteWithCopy) — or, while the plan
 * needs attention, the signed copy alone (agreement_copy, §7.5) — the
 * 'completed' milestone (mirrored to the lot timeline), completionDoneAt.
 * Paper contracts (signingMode 'paper') skip the DocuSign steps.
 *
 * A failure releases the claim, sets envelope.completionRetryAt (now + 20
 * min: the workers wait that long, §9) and rethrows: completionDoneAt stays
 * null so a later run does the tail again; every step is safe to repeat.
 * @param {string} contractId
 * @param {{actor?: string, actorName?: string}} [opts]
 * @returns {Promise<{done: boolean, skipped?: 'claimed'|'already_done', package?: string|null, needsAttention?: string}>}
 */
async function completeEnvelope(contractId, { actor = 'system', actorName = '' } = {}) {
  const now = new Date();
  const c = await AlarmContract.findOneAndUpdate(
    {
      _id: contractId,
      'envelope.status': 'completed',
      'envelope.completionDoneAt': null,
      ...claimFilter('envelope.completionClaimedAt', now),
    },
    { $set: { 'envelope.completionClaimedAt': now } },
    { new: true }
  ).lean();
  if (!c) {
    const cur = await AlarmContract.findById(contractId).select('envelope.completionDoneAt envelope.status').lean();
    if (!cur) throw contractError('not_found', 'Contract not found');
    return { done: false, skipped: cur.envelope && cur.envelope.completionDoneAt ? 'already_done' : 'claimed' };
  }

  const paper = c.signingMode === 'paper' || !(c.envelope && c.envelope.id);
  const envelopeId = (c.envelope && c.envelope.id) || '';
  try {
    // ---- 1. Package ---------------------------------------------------------
    // A plan already on the contract stands when this agreement offered it
    // (custom c_… keys included); anything else is read again.
    let pkg = c.package && offerLib.isOfferedKey(c, c.package) ? c.package : null;
    let needsAttention = c.needsAttention || '';
    if (!pkg && !paper) {
      const table = Array.isArray(c.priceTable) ? c.priceTable : [];
      const only = table.length === 1 && table[0] && pricing.priceTableRow(table, table[0].package) ? table[0].package : null;
      let choice;
      let primary = null;
      if (only) {
        // One plan offered: printed as "Your plan" with no radio, so signing
        // the agreement is choosing it (§2.2).
        choice = { package: only, source: 'fixed', raw: only };
      } else {
        const allowed = offerLib.offeredKeys(c);
        const recipients = await docusign.getRecipientsWithTabs(envelopeId);
        primary = (recipients.signers || []).find((s) => String(s.recipientId) === '1') || null;
        choice = docusign.extractPackageChoice({ recipients, allowed });
        if (!choice.package) {
          const formData = await docusign.getFormData(envelopeId);
          choice = docusign.extractPackageChoice({ recipients, formData, allowed });
        }
      }
      if (choice.package) {
        pkg = choice.package;
        // The snapshot is the row PRINTED on the agreement (priceTable, frozen
        // when it was sent), not today's catalog: a Settings price edit between
        // send and signature must not change what the homeowner agreed to.
        // Legacy contracts without a table get today's configured price.
        await AlarmContract.updateOne(
          { _id: c._id },
          {
            $set: {
              package: pkg,
              pricing: pricing.snapshotFor(pkg, { priceTable: c.priceTable }),
              packageChosenAt: toDate(primary && primary.signedDateTime) || (c.envelope && c.envelope.completedAt) || now,
              packageSource: 'docusign',
              needsAttention: '',
            },
          }
        );
        needsAttention = '';
      } else if (needsAttention !== 'package_missing') {
        needsAttention = 'package_missing';
        await AlarmContract.updateOne({ _id: c._id }, { $set: { needsAttention } });
        await eventLogger.logContractEvent({
          contract: c,
          type: 'package_missing',
          actor,
          actorName,
          message: choice.raw
            ? `Signed with a plan value that was not offered ("${String(choice.raw).slice(0, 40)}")`
            : 'Signed without a monitoring plan selection',
          meta: { raw: choice.raw ? String(choice.raw).slice(0, 40) : null },
        });
        await emails.sendAdminAlert({
          contract: c,
          alertKind: 'package_missing',
          title: `${c.number}: signed, but no monitoring plan was chosen`,
          lines: [
            clientLabel.propertyLabel(c),
            'Set the plan on the contract page (an audit note is required). The welcome email and payment setup wait until then; the client gets their signed copy now.',
          ].filter(Boolean),
        });
      }
    }

    // ---- 1b. Alarm account: number, defaults, panel codes (v2, §4.6) --------
    // Right after the package step, before the DocuSign downloads: the account
    // number and codes exist even while DocuSign is slow or down, and before
    // the welcome email so it can quote the account number. Never blocks
    // completion: onContractCompleted swallows its own failures (and steps
    // aside without a DB connection); every step is idempotent, so a retry of
    // the tail repeats it harmlessly, and staff can run each step by hand from
    // the contract page.
    try {
      await deps.onContractCompleted(c._id, { actor, actorName });
    } catch (err) {
      console.warn('[contracts] alarm account tail failed', err && err.message);
    }

    // ---- 2. Signed PDF + certificate -----------------------------------------
    if (!paper && !(c.documents && c.documents.signed && c.documents.certificate)) {
      const [signedPdf, certPdf] = await Promise.all([
        docusign.downloadCombined(envelopeId),
        docusign.downloadCertificate(envelopeId),
      ]);
      const base = c.number || String(c._id);
      const signedDoc = await storeEnvelopeDocument({
        contract: c,
        envelopeId,
        kind: 'agreement_signed',
        filename: `${base}-signed.pdf`,
        data: signedPdf,
      });
      const certDoc = await storeEnvelopeDocument({
        contract: c,
        envelopeId,
        kind: 'certificate',
        filename: `${base}-certificate.pdf`,
        data: certPdf,
      });
      await AlarmContract.updateOne(
        { _id: c._id },
        { $set: { 'documents.signed': signedDoc._id, 'documents.certificate': certDoc._id } }
      );
      await eventLogger.logContractEvent({
        contract: c,
        type: 'documents_stored',
        actor,
        actorName,
        message: 'Signed agreement and certificate of completion stored',
        meta: {
          envelopeId,
          signed: { sha256: signedDoc.sha256, size: signedDoc.size },
          certificate: { sha256: certDoc.sha256, size: certDoc.size },
        },
      });
    }

    // ---- 3. Portal accounts, welcome email, the signed copy (§7.5) ---------
    const fresh = await AlarmContract.findById(c._id).lean();
    await portalTokens.upsertPortalUsersForContract(fresh);
    const hasSignedPdf = Boolean(fresh && fresh.documents && fresh.documents.signed);
    if (!hasSignedPdf) {
      // The welcome never goes without the copy: workers/contractTailWorker
      // sends it once the signed PDF is stored.
      console.warn('[contracts] welcome email held: the signed agreement is not stored yet', String(c._id));
    } else if (pkg && !needsAttention) {
      // Claims portal.invitedAt itself, so a retry never sends twice; email
      // failures are reported per user, never thrown. A send that failed
      // leaves invitedAt null and is retried by workers/contractTailWorker,
      // so completion can be marked done regardless.
      await inviteWithCopy(fresh, { actor, user: actorName });
    } else {
      // needsAttention never blocks the copy: the signed agreement goes out
      // now, the full welcome once staff set the plan.
      await sendAgreementCopies(fresh, { actor, actorName });
    }

    // ---- 4. Done (CAS so only one run logs the milestone) -------------------
    const fin = await AlarmContract.updateOne(
      { _id: c._id, 'envelope.completionDoneAt': null },
      { $set: { 'envelope.completionDoneAt': new Date(), 'envelope.completionRetryAt': null } }
    );
    const rs = await AlarmContract.refreshStatus(c._id);
    if (fin.modifiedCount > 0 && !paper) {
      const label = pkg ? offerLib.labelsFor({ ...(fresh || c), package: pkg }).packageLabel : '';
      await eventLogger.logContractEvent({
        contract: c,
        type: 'completed',
        actor,
        actorName,
        message: pkg ? `Monitoring agreement signed – ${label}` : 'Monitoring agreement signed – plan not selected',
        toStatus: rs.to || '',
        meta: { envelopeId, package: pkg },
      });
    }
    return { done: true, package: pkg, needsAttention };
  } catch (err) {
    // Release our claim, and keep the workers off this envelope for a while
    // (a DocuSign outage must not be hammered every 5 minutes).
    await AlarmContract.updateOne(
      { _id: c._id, 'envelope.completionClaimedAt': now },
      { $set: { 'envelope.completionClaimedAt': null, 'envelope.completionRetryAt': new Date(Date.now() + COMPLETION_RETRY_MS) } }
    ).catch(() => {});
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Copies of the signed agreement (§7.5)
// ---------------------------------------------------------------------------

/**
 * Record the sends that carried the signed PDF (documents.copies) and set
 * documents.copySentAt to the earliest. Only successful sends count; a result
 * that says the PDF was not attached (attached:false) is left out.
 * @param {object} contract lean contract (or {_id})
 * @param {Array<{email: string, ok: boolean, messageId?: string, attached?: boolean}>} results
 * @param {'welcome'|'agreement_copy'} kind
 * @returns {Promise<number>} rows recorded
 */
async function recordCopies(contract, results, kind) {
  const at = deps.now();
  const rows = (results || [])
    .filter((r) => r && r.ok && r.email && r.attached !== false)
    .map((r) => ({ email: String(r.email).trim().toLowerCase(), sentAt: at, messageId: String(r.messageId || ''), kind }));
  if (!rows.length || !contract || !contract._id) return 0;
  try {
    await AlarmContract.updateOne({ _id: contract._id }, { $push: { 'documents.copies': { $each: rows } } });
    await AlarmContract.updateOne({ _id: contract._id, 'documents.copySentAt': null }, { $set: { 'documents.copySentAt': at } });
  } catch (err) {
    console.warn('[contracts] could not record the signed copy', String(contract._id), err.message);
    return 0;
  }
  return rows.length;
}

/**
 * The welcome email(s) (portalTokens.inviteContractUsers, which attaches the
 * signed PDF), then documents.copies for every one that went out. Use this
 * instead of calling inviteContractUsers directly after a signing.
 * @param {object} contract lean contract
 * @param {{actor?: string, user?: string, force?: boolean}} [opts]
 * @returns {Promise<object>} inviteContractUsers' result
 */
async function inviteWithCopy(contract, { actor = 'system', user = '', force = false } = {}) {
  const r = await portalTokens.inviteContractUsers(contract, { actor, user, force });
  if (r && Array.isArray(r.results) && r.results.some((x) => x && x.ok)) {
    const c = contract && contract.documents ? contract : await AlarmContract.findById(contract._id || contract).select('_id documents.signed').lean();
    if (c && c.documents && c.documents.signed) await recordCopies(c, r.results, 'welcome');
  }
  return r;
}

// The signed agreement as an email attachment (null when not stored).
async function signedPdfAttachment(c) {
  const id = c && c.documents && c.documents.signed;
  if (!id) return null;
  const doc = await ContractDocument.findById(id).lean();
  if (!doc || !doc.data) return null;
  const content = Buffer.isBuffer(doc.data) ? doc.data : Buffer.from(doc.data.buffer || doc.data);
  if (!content.length) return null;
  return { filename: `${c.number || 'agreement'}-signed.pdf`, content, contentType: doc.contentType || 'application/pdf' };
}

/**
 * The signed copy on its own (`agreement_copy`, personal, PDF attached) to
 * each signer who has no copy yet — for when the welcome email cannot go
 * (the plan needs attention, §7.5). Never throws for a failed send.
 * @param {object} contract lean contract
 * @param {{actor?: string, actorName?: string}} [opts]
 * @returns {Promise<{sent: number, skipped?: string, results?: Array<object>}>}
 */
async function sendAgreementCopies(contract, { actor = 'system', actorName = '' } = {}) {
  const c = contract || {};
  if (!(c.documents && c.documents.signed)) return { sent: 0, skipped: 'no_signed_pdf' };
  const have = new Set(((c.documents && c.documents.copies) || []).map((x) => String((x && x.email) || '').toLowerCase()));
  const targets = portalTokens.portalAccountsFor(c).filter((a) => !have.has(a.email));
  if (!targets.length) return { sent: 0, skipped: 'already_sent' };
  let attachment = null;
  try {
    attachment = await signedPdfAttachment(c);
  } catch (err) {
    console.warn('[contracts] signed copy could not be loaded', String(c._id), err.message);
  }
  if (!attachment) return { sent: 0, skipped: 'no_signed_pdf' };
  const results = [];
  for (const t of targets) {
    const r = await emails.sendContractEmail({
      contract: c,
      kind: 'agreement_copy',
      to: t.email,
      data: { recipientName: t.name },
      attachments: [attachment],
      actor,
      actorName,
    });
    results.push({ email: t.email, ok: Boolean(r && r.ok), messageId: (r && r.messageId) || '', error: (r && (r.error || r.skipped)) || '' });
  }
  await recordCopies(c, results, 'agreement_copy');
  return { sent: results.filter((r) => r.ok).length, results };
}

async function loadLean(contractId) {
  const c = await AlarmContract.findById(contractId).lean();
  if (!c) throw contractError('not_found', 'Contract not found');
  return c;
}

/**
 * The effective delivery of the signing links (§7.1; pure apart from asking
 * whether Alarm Monitoring email can go out): 'app' when Settings ask for it
 * (Setting.alarm.signingEmail 'app', the default) AND Resend is configured,
 * else 'docusign' with the reason the send event records. In person: '' —
 * nobody is emailed a link, the signers sign on the device (today's flow).
 * @param {object} contract
 * @param {object} [alarm] Setting.alarm
 * @returns {{delivery: ''|'app'|'docusign', reason: string}}
 */
function effectiveDelivery(contract, alarm = {}) {
  if (contract && contract.signingMode === 'in_person') return { delivery: '', reason: '' };
  if (alarm && alarm.signingEmail === 'docusign') return { delivery: 'docusign', reason: 'Settings: DocuSign emails the signing links' };
  let resend = false;
  try {
    resend = Boolean(deps.monitoringEmailConfigured());
  } catch {
    resend = false;
  }
  if (!resend) return { delivery: 'docusign', reason: 'Alarm Monitoring email (Resend) is not configured, so DocuSign emails the signing links' };
  return { delivery: 'app', reason: '' };
}

/**
 * What a send freezes on the contract (pure): the terms version and legal
 * rules of the agreement it was sent with (the published agreement, §8.1:
 * termsVersion '2026-12' and legalRules 2), the refund policy
 * (Setting.alarm.cancelRefundPolicy → cancelPolicy) and who sets the panel
 * codes (Setting.alarm.codesSource → alarm.codesMode).
 * @param {object} contract
 * @param {object} [alarm] Setting.alarm
 * @returns {{termsVersion: string, legalRules: number, cancelPolicy: 'end_of_month'|'unused_days',
 *   codesMode: 'homeowner'|'generated', published: boolean}}
 */
function sendSnapshot(contract, alarm = {}) {
  const a = alarm || {};
  const approval = a.agreementApproval || {};
  const published = Boolean(approval.publishedAt);
  const c = contract || {};
  return {
    termsVersion: published ? String(approval.termsVersion || '').trim() || PUBLISHED_TERMS_VERSION : String(c.termsVersion || a.termsVersion || ''),
    legalRules: published ? 2 : Number(c.legalRules) || 0,
    cancelPolicy: a.cancelRefundPolicy === 'unused_days' ? 'unused_days' : 'end_of_month',
    codesMode: a.codesSource === 'generated' ? 'generated' : 'homeowner',
    published,
  };
}

// The representative who countersigns a direct agreement (§7.4): the staff
// user sending it (name and email from their user account), else the
// agreement's "concluded by" name; an account without an email signs with
// the brand's email (DocuSign needs one; an embedded signer is never emailed).
async function companyRepresentative(c, { user = '', staff = null, alarm = {} } = {}) {
  let who = staff && typeof staff === 'object' ? staff : null;
  if (!who || !(who.email || who.name)) {
    try {
      who = (await deps.findStaffUser(user)) || who;
    } catch (err) {
      console.warn('[contracts] staff user lookup for the countersignature failed', err.message);
    }
  }
  const sd = c.signingDetails || {};
  const brand = alarm.brand || {};
  return {
    name: String((who && who.name) || sd.concludedBy || user || '').trim(),
    email: String((who && who.email) || brand.email || alarm.contractsCcEmail || '').trim().toLowerCase(),
    userId: who && (who.userId || who._id || who.id) ? String(who.userId || who._id || who.id) : '',
    title: String(sd.representativeTitle || '').trim(),
  };
}

// What a direct agreement must state before it is sent or recorded (§7.4;
// CPA s. 42, O. Reg. 17/05 s. 35(1); docs/legal/ontario-monitoring-clauses.md
// §2): the place, who first contacted the client (or that nobody did), who
// explained it, who completed it for the company and that person's job
// title. "Completed by" and the title may come from the company's
// representative (the staff user who countersigns, or the person recorded as
// signing a paper copy for us).
const DIRECT_DETAIL_RULES = Object.freeze([
  { key: 'place', message: 'Enter where the agreement is signed, for example the client’s home in Toronto.' },
  { key: 'solicitedBy', message: 'Enter who first contacted the client about this service, or tick “The client contacted us first”.' },
  { key: 'negotiatedBy', message: 'Enter who explained the agreement to the client.' },
  { key: 'concludedBy', message: 'Enter who completes the agreement for the company.' },
  { key: 'representativeTitle', message: 'Enter the job title of the person who completes the agreement for the company.' },
]);

/**
 * The agreement details a direct agreement still lacks (pure): [] for an
 * internet agreement or a complete one, else [{field: 'signingDetails.<key>',
 * message}] in form order.
 * @param {object} contract
 * @param {{representative?: {name?: string, title?: string}|null}} [opts]
 * @returns {Array<{field: string, message: string}>}
 */
function directDetailsProblems(contract, { representative = null } = {}) {
  const c = contract || {};
  if (!statutory.isDirect(c)) return [];
  const sd = c.signingDetails || {};
  const rep = representative || {};
  const text = (v) => String(v == null ? '' : v).trim();
  const have = {
    place: text(sd.place),
    solicitedBy: text(sd.solicitedBy),
    negotiatedBy: text(sd.negotiatedBy),
    concludedBy: text(sd.concludedBy) || text(rep.name),
    representativeTitle: text(sd.representativeTitle) || text(rep.title),
  };
  return DIRECT_DETAIL_RULES.filter((r) => !have[r.key]).map((r) => ({ field: `signingDetails.${r.key}`, message: r.message }));
}

// validation_failed naming the first missing detail (400), or nothing.
function assertDirectDetails(contract, opts) {
  const problems = directDetailsProblems(contract, opts);
  if (problems.length) {
    throw contractError('validation_failed', problems[0].message, { field: problems[0].field, problems });
  }
}

/**
 * Send a draft for signature: claim (status draft + envelope.sendClaimedAt
 * null/stale) → buildSigners (embedded for app delivery, §7.2) → the
 * company's countersigner last on a direct agreement (§7.4) →
 * renderAgreementForContract (which FREEZES the printed price table on the
 * draft; the send aborts, claim released and no envelope, when it could not:
 * the plan radios and the completion snapshot must quote exactly what was
 * printed, §2.2) → docusign.createEnvelope with the radios built from those
 * rows → envelope {id, status:'sent', sentAt, delivery}, purchasers'
 * recipientId / routingOrder / clientUserId, companySigner, the send snapshot
 * (termsVersion, legalRules, cancelPolicy, alarm.codesMode) → ContractDocument
 * agreement_unsigned → portal users linked (restart) → app delivery: the
 * first signer's sign_request. Any failure before DocuSign accepts the
 * envelope rolls the claim back and rethrows.
 *
 * A custom client needs the published agreement (§8.1): 409
 * agreement_not_published until Settings → Agreement & legal publishes it.
 * @param {string} contractId
 * @param {{user?: string, staff?: {name?: string, email?: string, userId?: string}}} [opts]
 *   user = staff username for the event log; staff = the signed-in user
 *   (countersigner of a direct agreement; looked up by username when absent)
 * @returns {Promise<object>} the updated contract (lean)
 * @throws invalid_state | no_signer_email | not_configured | docusign_consent_required | anchor_missing |
 *   envelope_failed | agreement_not_published | validation_failed (no email for the countersignature)
 */
async function sendContract(contractId, { user = '', staff = null } = {}) {
  const current = await loadLean(contractId);
  assertCan('send', current);
  if (!env.docusign.dispatchable) throw contractError('not_configured', 'DocuSign is not configured (DOCUSIGN_* in .env)');

  // Settings and the refusals that need no envelope come first: nothing to
  // roll back when they say no.
  const setting = await Setting.getSingleton();
  const alarm = (setting && setting.alarm) || {};
  const snap = sendSnapshot(current, alarm);
  if (clientLabel.isCustomClient(current) && !snap.published) {
    throw contractError(
      'agreement_not_published',
      'Publish the new agreement first (Settings → Agreement & legal): agreements for custom clients use it',
      { status: 409 }
    );
  }
  const route = effectiveDelivery(current, alarm);
  const representative = statutory.isDirect(current) ? await companyRepresentative(current, { user, staff, alarm }) : null;
  // A direct agreement goes out only with the details it must print.
  assertDirectDetails(current, { representative });

  const now = new Date();
  const c = await AlarmContract.findOneAndUpdate(
    {
      _id: current._id,
      status: 'draft',
      signingMode: { $ne: 'paper' },
      'envelope.status': null,
      ...claimFilter('envelope.sendClaimedAt', now),
    },
    { $set: { 'envelope.sendClaimedAt': now } },
    { new: true }
  ).lean();
  if (!c) throw contractError('invalid_state', 'This agreement is already being sent');

  const rollback = () =>
    AlarmContract.updateOne(
      { _id: c._id, 'envelope.sendClaimedAt': now },
      { $set: { 'envelope.sendClaimedAt': null } }
    ).catch(() => {});

  let created;
  let signers;
  let company = null;
  let pdf;
  let rows = null;
  const termsVersion = snap.termsVersion;
  const ccEmail = alarm.contractsCcEmail || '';
  try {
    signers = signersLib.buildSigners(c.purchasers, {
      mode: c.signingMode === 'in_person' ? 'in_person' : 'remote',
      contractId: String(c._id),
      embedded: route.delivery === 'app',
    });
    if (representative) company = signersLib.companySignerSpec(representative, { after: signers.length, contractId: String(c._id) });
    let table = null;
    // The PDF is rendered with the snapshot this send freezes, so the refund
    // rule and terms it prints are the ones the contract will carry.
    // A direct agreement prints its countersigner (who completes it for us,
    // with their title) although companySigner is only recorded once
    // DocuSign has the envelope.
    const forPdf = {
      ...c,
      termsVersion,
      legalRules: snap.legalRules,
      cancelPolicy: snap.cancelPolicy,
      alarm: { ...(c.alarm || {}), codesMode: snap.codesMode },
      ...(representative ? { companySigner: { ...(c.companySigner || {}), name: representative.name, title: representative.title } } : {}),
    };
    pdf = await agreementPdf.renderAgreementForContract(forPdf, {
      signers,
      termsVersion,
      onPriceTable: (r, info) => {
        rows = Array.isArray(r) ? r : null;
        table = info || null;
      },
    });
    if (!rows || !rows.length || (table && table.fresh && !table.frozen)) {
      throw contractError(
        'invalid_state',
        'The plan prices could not be saved on the agreement, so nothing was sent. Reload the page and try again.'
      );
    }
    created = await docusign.createEnvelope({
      contract: c,
      pdf,
      signers: company ? [...signers, company] : signers,
      ccEmail,
      priceTable: rows,
      setting,
    });
  } catch (err) {
    // A create that timed out (or got a 5xx) may still have gone through,
    // with DocuSign already emailing the signer. Rolling back to a plain
    // draft would let staff send a second envelope while the homeowner signs
    // the first, whose Connect messages then match no contract. So look for
    // it by our contractId custom field and adopt it if it is out.
    if (err && err.ambiguous) {
      try {
        const found = await docusign.findSentEnvelopesForContract({
          contractId: String(c._id),
          fromDate: new Date(now.getTime() - 10 * 60 * 1000),
        });
        if (found.length) created = found[found.length - 1];
      } catch (lookupErr) {
        console.warn('[docusign] lookup after a failed send failed', lookupErr.message);
        await rollback();
        throw contractError(
          'envelope_failed',
          'DocuSign did not confirm the envelope and it could not be checked. Look in DocuSign before sending again, so the purchaser does not get two agreements.'
        );
      }
    }
    if (!created) {
      await rollback();
      throw err;
    }
    console.warn('[docusign] envelope create timed out but DocuSign has it; adopting', created.envelopeId);
  }

  // DocuSign has the envelope and is emailing signers: from here on, never
  // roll back to a plain draft. If we can't record it, void it so no orphan
  // envelope stays out for signature.
  const set = {
    'envelope.id': created.envelopeId,
    'envelope.status': 'sent',
    'envelope.sentAt': toDate(created.statusDateTime) || new Date(),
    'envelope.sendClaimedAt': null,
    'envelope.completionClaimedAt': null,
    'envelope.completionDoneAt': null,
    'envelope.completionRetryAt': null,
    'envelope.delivery': route.delivery,
    'envelope.reviews': [],
    'envelope.signEmailProblem': { at: null, message: '' },
    termsVersion,
    legalRules: snap.legalRules,
    cancelPolicy: snap.cancelPolicy,
    'alarm.codesMode': snap.codesMode,
  };
  const signerIdx = new Set();
  for (const s of signers) {
    signerIdx.add(s.purchaserIndex);
    // Store the name exactly as the envelope has it (R3-02): every recipient
    // view later reuses it (signers.signerName gives the same value either way).
    const stored = (c.purchasers || [])[s.purchaserIndex] || {};
    if (String(stored.name || '').trim() && stored.name !== s.name) set[`purchasers.${s.purchaserIndex}.name`] = s.name;
    set[`purchasers.${s.purchaserIndex}.recipientId`] = s.recipientId;
    set[`purchasers.${s.purchaserIndex}.routingOrder`] = s.routingOrder;
    set[`purchasers.${s.purchaserIndex}.clientUserId`] = s.clientUserId || '';
    set[`purchasers.${s.purchaserIndex}.signStatus`] = s.routingOrder === 1 ? 'sent' : 'created';
    set[`purchasers.${s.purchaserIndex}.signRequestSentAt`] = null;
    set[`purchasers.${s.purchaserIndex}.signReminderCount`] = 0;
    set[`purchasers.${s.purchaserIndex}.lastSignReminderAt`] = null;
  }
  (c.purchasers || []).forEach((_p, i) => {
    if (signerIdx.has(i)) return;
    set[`purchasers.${i}.recipientId`] = '';
    set[`purchasers.${i}.routingOrder`] = null;
    set[`purchasers.${i}.clientUserId`] = '';
    set[`purchasers.${i}.signStatus`] = '';
  });
  if (company) {
    set.companySigner = {
      name: company.name,
      title: representative.title || '',
      email: company.email,
      userId: representative.userId || '',
      recipientId: company.recipientId,
      clientUserId: company.clientUserId,
      signStatus: 'created',
      signedAt: null,
    };
  }
  try {
    const r = await AlarmContract.updateOne(
      { _id: c._id, 'envelope.sendClaimedAt': now, 'envelope.status': { $in: envelopeStatusesBelow('sent') } },
      { $set: set }
    );
    if (!r.modifiedCount) throw new Error('send claim lost');
  } catch (err) {
    console.error('[docusign] could not record envelope; voiding it', created.envelopeId, err.message);
    await docusign.voidEnvelope(created.envelopeId, VOID_REASONS.sendFailed).catch(() => {});
    await rollback();
    throw contractError('envelope_failed', 'The envelope was created but could not be saved; it has been voided. Try again.');
  }
  const rs = await AlarmContract.refreshStatus(c._id);

  // The unsigned agreement exactly as sent (audit, and the PDF an app
  // signer downloads on the review step). Best effort: the envelope is
  // already out.
  try {
    const doc = await ContractDocument.findOneAndUpdate(
      { contract: c._id, envelopeId: created.envelopeId, kind: 'agreement_unsigned', singleton: true },
      {
        $set: {
          source: 'generated',
          filename: `${c.number || c._id}-agreement.pdf`,
          contentType: 'application/pdf',
          data: pdf,
          size: pdf.length,
          sha256: sha256(pdf),
          uploadedBy: user,
        },
        $setOnInsert: { contract: c._id, envelopeId: created.envelopeId, kind: 'agreement_unsigned', singleton: true },
      },
      { upsert: true, new: true, projection: { data: 0 } }
    ).lean();
    await AlarmContract.updateOne({ _id: c._id }, { $set: { 'documents.unsigned': doc._id } });
  } catch (err) {
    console.warn('[docusign] could not store the unsigned agreement', err.message);
  }

  const names = signers.map((s) => s.name).join(', ');
  const how =
    c.signingMode === 'in_person'
      ? ''
      : route.delivery === 'app'
        ? ' (the app emails each signer their link when it is their turn)'
        : ` (${route.reason || 'DocuSign emails the signing links'})`;
  await eventLogger.logContractEvent({
    contract: c,
    type: 'sent',
    actor: 'user',
    actorName: user,
    message:
      (c.signingMode === 'in_person'
        ? `Agreement prepared for in-person signing (${names})`
        : `Agreement sent for signature to ${names}${how}`) + (company ? `; ${company.name} countersigns for the company` : ''),
    fromStatus: rs.from || 'draft',
    toStatus: rs.to || 'sent',
    meta: {
      envelopeId: created.envelopeId,
      signingMode: c.signingMode,
      signers: signers.length,
      cc: Boolean(ccEmail),
      delivery: route.delivery,
      ...(route.reason ? { deliveryReason: route.reason } : {}),
      countersign: Boolean(company),
      termsVersion,
      legalRules: snap.legalRules,
      plans: rows.length,
    },
  });

  // Start again (§3.6): portal users whose email matches a signer see the
  // new agreement. Optional: the portal track ships the helper.
  if (typeof portalTokens.linkExistingUsers === 'function') {
    try {
      await portalTokens.linkExistingUsers(await loadLean(c._id));
    } catch (err) {
      console.warn('[contracts] portal users not linked to the new agreement', String(c._id), err.message);
    }
  }
  // App delivery: the first signer's link (a failure is recorded on the
  // contract and retried by workers/signReminderWorker; the send stands).
  if (route.delivery === 'app') {
    try {
      await sendSignRequests(c._id, { actor: 'user', actorName: user });
    } catch (err) {
      console.warn('[contracts] signing email after send failed', String(c._id), err.message);
    }
  }
  return loadLean(c._id);
}

/**
 * Void a sent envelope (DocuSign + mirror). @throws invalid_state | validation_failed
 * @param {string} contractId
 * @param {{reason: string, user?: string}} opts
 * @returns {Promise<object>} updated contract (lean)
 */
async function voidContract(contractId, { reason, user = '' } = {}) {
  const c = await loadLean(contractId);
  assertCan('void', c);
  const why = String(reason || '').trim();
  if (!why) throw contractError('validation_failed', 'A reason is required to void an agreement', { field: 'reason' });
  try {
    await docusign.voidEnvelope(c.envelope.id, why);
  } catch (err) {
    // Most likely it completed or was declined meanwhile: pull the truth in
    // so the page shows it, then report the original failure.
    await applyEnvelopeStatus(c.envelope.id, { actor: 'user', actorName: user }).catch(() => {});
    throw err;
  }
  const now = new Date();
  const r = await AlarmContract.updateOne(
    { _id: c._id, 'envelope.status': { $in: envelopeStatusesBelow('voided') } },
    { $set: { 'envelope.status': 'voided', 'envelope.voidedAt': now, 'envelope.voidedReason': why.slice(0, 500) } }
  );
  const rs = await AlarmContract.refreshStatus(c._id);
  if (r.modifiedCount) {
    await eventLogger.logContractEvent({
      contract: c,
      type: 'voided',
      actor: 'user',
      actorName: user,
      message: `Envelope voided: ${why}`,
      fromStatus: rs.from || c.status,
      toStatus: rs.to || 'voided',
      meta: { envelopeId: c.envelope.id },
    });
  }
  return loadLean(c._id);
}

/**
 * Hand the company's countersignature of a direct agreement out for signature
 * to another staff user (R3-04; §7.4), for when the representative recorded
 * at send has left or is away: only they can open the embedded signing
 * (routes/contracts assertCompanySigner), and DocuSign never emails an
 * embedded signer. The route lets administrators only.
 *
 * DocuSign's recipient is corrected first (same recipientId and clientUserId,
 * new name and email); the contract mirrors it only once DocuSign accepted,
 * in a compare-and-set that still needs the company's signature open. The
 * sent agreement printed the first representative as the person who
 * completes it for the company; when that came from them (no "completed by"
 * or title typed), it is written into signingDetails so the record keeps
 * saying what the agreement says. One admin_action event names both people.
 * @param {string} contractId
 * @param {{userId: string, title?: string, by?: string}} o by = staff username for the event
 * @returns {Promise<{from: {name: string, userId: string}, to: {name: string, email: string, userId: string, title: string}}>}
 * @throws not_found | invalid_state | validation_failed | not_configured | envelope_failed
 */
async function changeCompanySigner(contractId, { userId = '', title = '', by = '' } = {}) {
  const c = await loadLean(contractId);
  const cs = c.companySigner || {};
  const e = c.envelope || {};
  if (c.status !== 'sent' || !e.id || !['sent', 'delivered'].includes(e.status)) {
    throw contractError('invalid_state', 'Only an agreement out for signature can change who countersigns it');
  }
  if (!cs.recipientId || !cs.clientUserId) throw contractError('invalid_state', 'This agreement has no company countersignature');
  if (['signed', 'completed', 'declined'].includes(cs.signStatus)) throw contractError('invalid_state', 'The agreement is already countersigned');
  if (!env.docusign.dispatchable) throw contractError('not_configured', 'DocuSign is not configured (DOCUSIGN_* in .env)');
  const user = await deps.findUserById(userId);
  if (!user || user.active === false || !require('../access').can(user, 'monitoring')) {
    throw contractError('validation_failed', 'Choose an active staff user who works in Alarm Monitoring', { field: 'userId' });
  }
  if (cs.userId && String(cs.userId) === String(user._id)) {
    throw contractError('validation_failed', `${cs.name || 'This user'} already countersigns this agreement`, { field: 'userId' });
  }
  // As at send (companyRepresentative): an account without an email signs
  // with the brand's address; DocuSign needs one but never writes to it.
  const setting = await Setting.getSingleton();
  const alarm = (setting && setting.alarm) || {};
  const spec = signersLib.companySignerSpec(
    {
      name: String(user.name || user.username || '').trim(),
      email: String(user.email || (alarm.brand && alarm.brand.email) || alarm.contractsCcEmail || '').trim(),
    },
    { after: Math.max(0, Number(cs.recipientId) - 1), contractId: String(c._id) }
  );
  const to = { name: spec.name, email: spec.email, userId: String(user._id), title: String(title || '').trim().slice(0, 120) };
  await docusign.updateSigner(e.id, { recipientId: String(cs.recipientId), name: to.name, email: to.email, clientUserId: cs.clientUserId });

  const sd = c.signingDetails || {};
  const set = {
    'companySigner.name': to.name,
    'companySigner.email': to.email,
    'companySigner.userId': to.userId,
    'companySigner.title': to.title,
  };
  if (!String(sd.concludedBy || '').trim() && cs.name) set['signingDetails.concludedBy'] = cs.name;
  if (!String(sd.representativeTitle || '').trim() && cs.title) set['signingDetails.representativeTitle'] = cs.title;
  const r = await AlarmContract.updateOne(
    {
      _id: c._id,
      status: 'sent',
      'envelope.id': e.id,
      'companySigner.recipientId': cs.recipientId,
      'companySigner.signStatus': { $nin: ['signed', 'completed', 'declined'] },
    },
    { $set: set }
  );
  if (!r || !r.modifiedCount) throw contractError('invalid_state', 'This agreement changed meanwhile; reload the page and try again');
  const from = { name: String(cs.name || ''), userId: String(cs.userId || '') };
  await eventLogger.logContractEvent({
    contract: c,
    type: 'admin_action',
    actor: 'user',
    actorName: by,
    message: `${to.name} now countersigns for the company instead of ${from.name || 'the representative named at sending'}`,
    meta: { kind: 'countersigner_changed', recipientId: String(cs.recipientId), from, to: { name: to.name, userId: to.userId } },
  });
  return { from, to };
}

/**
 * Re-send the signing email(s) (remote mode). App delivery (§7.2): every
 * signer who has not signed gets a new link version (purchasers[i].
 * signLinkVersion + 1, so the links already out answer link_replaced) and
 * the signer(s) whose turn it is get a fresh sign_request now; a send that
 * cannot go out answers email_failed / not_configured (the problem is also
 * recorded on the contract and retried). DocuSign delivery: DocuSign
 * re-sends its own emails. @throws invalid_state | email_failed | not_configured
 * @returns {Promise<object>} updated contract (lean)
 */
async function resendContract(contractId, { user = '' } = {}) {
  const c = await loadLean(contractId);
  assertCan('resend', c);
  if (!isAppDelivery(c)) {
    await docusign.resendEnvelope(c.envelope.id);
    await eventLogger.logContractEvent({
      contract: c,
      type: 'resent',
      actor: 'user',
      actorName: user,
      message: 'Signing email re-sent to purchasers who have not signed yet',
      meta: { envelopeId: c.envelope.id, delivery: 'docusign' },
    });
    return loadLean(c._id);
  }

  const inc = {};
  const set = {};
  const turn = currentTurn(c);
  (c.purchasers || []).forEach((p, i) => {
    if (!p || !p.recipientId || p.signs === false || SIGNED.has(p.signStatus) || p.signStatus === 'declined') return;
    inc[`purchasers.${i}.signLinkVersion`] = 1;
    if (turn.indexes.includes(i)) set[`purchasers.${i}.signRequestSentAt`] = null;
  });
  if (!Object.keys(inc).length) throw contractError('invalid_state', 'Every signer has already signed');
  await AlarmContract.updateOne(
    { _id: c._id, 'envelope.id': c.envelope.id },
    { $inc: inc, ...(Object.keys(set).length ? { $set: set } : {}) }
  );
  await eventLogger.logContractEvent({
    contract: c,
    type: 'resent',
    actor: 'user',
    actorName: user,
    message: 'New signing links issued (earlier links no longer work)',
    meta: { envelopeId: c.envelope.id, delivery: 'app', signers: Object.keys(inc).length },
  });
  const out = await sendSignRequests(c._id, { actor: 'user', actorName: user });
  if (out.failed && !out.sent) {
    const reason = out.reasons && out.reasons[0];
    if (reason === 'resend_not_configured') {
      throw contractError('not_configured', 'Alarm Monitoring email (Resend) is not configured, so the signing email could not be sent');
    }
    throw contractError('email_failed', `The signing email could not be sent${reason ? ` (${reason})` : ''}; it will be retried`);
  }
  return loadLean(c._id);
}

function looksLikePdf(buf) {
  return Buffer.isBuffer(buf) && buf.length > 4 && buf.subarray(0, 5).toString('latin1') === '%PDF-';
}

/**
 * Paper contract: store the uploaded signed PDF (ContractDocument kind
 * agreement_signed, source 'upload'), set signingMode 'paper',
 * envelope.status 'completed' + completedAt = signedAt, package/pricing/
 * packageSource 'paper', then the same tail as completeEnvelope (portal users,
 * welcome email with the signed copy, completionDoneAt). Draft contracts
 * only. The plan must be one this draft offers (offer.isOfferedKey: catalog
 * or custom); companySigner and documents.copyReceivedAt (recorded by the
 * route before this runs, §7.4) are left as they are. The send snapshot
 * (sendSnapshot: termsVersion, legalRules, cancelPolicy, alarm.codesMode) is
 * frozen as a send would, and a custom client needs the published agreement
 * (409 agreement_not_published, §8.1).
 *
 * The tail runs after the contract is recorded; if it fails (e.g. SMTP down)
 * the upload still stands and the poller retries the tail.
 * @param {string} contractId
 * @param {{pdf: Buffer, filename?: string, package: string, signedAt: Date, note?: string, user?: string}} a
 * @returns {Promise<object>} updated contract (lean)
 * @throws invalid_state | invalid_package | document_too_large | invalid_document | validation_failed |
 *   agreement_not_published
 */
async function completePaperSigning(contractId, { pdf, filename, package: pkg, signedAt, note, user = '' } = {}) {
  if (typeof pkg !== 'string' || !pkg) throw contractError('invalid_package', 'Choose one of the offered plans');
  if (!Buffer.isBuffer(pdf) || !pdf.length) throw contractError('invalid_document', 'Upload the signed agreement as a PDF');
  if (pdf.length > ContractDocument.MAX_BYTES) throw contractError('document_too_large', 'The PDF is larger than 15 MB');
  if (!looksLikePdf(pdf)) throw contractError('invalid_document', 'The uploaded file is not a PDF');
  const when = signedAt ? toDate(signedAt) : new Date();
  if (!when) throw contractError('validation_failed', 'Signed date is invalid', { field: 'signedAt' });
  if (when.getTime() > Date.now() + 24 * 60 * 60 * 1000) {
    throw contractError('validation_failed', 'Signed date cannot be in the future', { field: 'signedAt' });
  }

  const current = await loadLean(contractId);
  assertCan('manual_signed', current);
  if (!offerLib.isOfferedKey(current, pkg)) throw contractError('invalid_package', 'Choose one of the offered plans');
  // The paper was printed from this draft with today's Settings (the
  // agreement preview): it carries the same snapshot a send freezes (§8.1:
  // the published agreement's terms version and legal rules, which turn the
  // statutory windows on; the refund policy; who sets the codes), and a
  // custom client needs the published agreement here too.
  const setting = await Setting.getSingleton();
  const snap = sendSnapshot(current, (setting && setting.alarm) || {});
  if (clientLabel.isCustomClient(current) && !snap.published) {
    throw contractError(
      'agreement_not_published',
      'Publish the new agreement first (Settings → Agreement & legal): agreements for custom clients use it',
      { status: 409 }
    );
  }
  // A paper agreement is a direct agreement: it is recorded only with the
  // details it states (the person who signed it for us, recorded by the
  // route as companySigner, completes it).
  const paperRep = current.companySigner || {};
  assertDirectDetails({ ...current, signingMode: 'paper' }, { representative: { name: paperRep.name, title: paperRep.title } });

  // Same claim as sending, so a paper upload and a DocuSign send can't race.
  const now = new Date();
  const c = await AlarmContract.findOneAndUpdate(
    { _id: current._id, status: 'draft', 'envelope.status': null, ...claimFilter('envelope.sendClaimedAt', now) },
    { $set: { 'envelope.sendClaimedAt': now } },
    { new: true }
  ).lean();
  if (!c) throw contractError('invalid_state', 'This agreement is being sent; void it before uploading a paper copy');

  const cleanNote = String(note || '').trim().slice(0, 2000);
  let doc;
  let snapshot = null;
  let tableUsed = c.priceTable;
  try {
    doc = await ContractDocument.findOneAndUpdate(
      { contract: c._id, envelopeId: '', kind: 'agreement_signed', singleton: true },
      {
        $set: {
          source: 'upload',
          filename: String(filename || `${c.number || c._id}-signed.pdf`).slice(0, 200),
          contentType: 'application/pdf',
          data: pdf,
          size: pdf.length,
          sha256: sha256(pdf),
          note: cleanNote,
          uploadedBy: user,
        },
        $setOnInsert: { contract: c._id, envelopeId: '', kind: 'agreement_signed', singleton: true },
      },
      { upsert: true, new: true, projection: { data: 0 } }
    ).lean();

    // From the table frozen by the agreement preview staff printed for the
    // homeowner to sign (routes GET /:id/agreement-preview.pdf); when no
    // preview was ever rendered, the offer priced today (a custom plan has no
    // catalog price to fall back on), which is then kept as the table.
    const frozen = pricing.priceTableRow(c.priceTable, pkg) ? c.priceTable : null;
    const table = frozen || agreementPdf.priceTableFor(c).rows;
    snapshot = pricing.snapshotFor(pkg, { priceTable: table });
    tableUsed = table;
    const set = {
      signingMode: 'paper',
      signedAt: when,
      package: pkg,
      pricing: snapshot,
      ...(frozen ? {} : { priceTable: table, priceTableAt: new Date() }),
      packageChosenAt: when,
      packageSource: 'paper',
      needsAttention: '',
      termsVersion: snap.termsVersion,
      legalRules: snap.legalRules,
      cancelPolicy: snap.cancelPolicy,
      'alarm.codesMode': snap.codesMode,
      'documents.signed': doc._id,
      'envelope.status': 'completed',
      'envelope.completedAt': when,
      'envelope.sendClaimedAt': null,
      'envelope.completionClaimedAt': null,
      'envelope.completionDoneAt': null,
    };
    (c.purchasers || []).forEach((p, i) => {
      if (p.signs === false) return;
      set[`purchasers.${i}.signStatus`] = 'completed';
      set[`purchasers.${i}.signedAt`] = when;
    });
    const r = await AlarmContract.updateOne(
      { _id: c._id, 'envelope.sendClaimedAt': now, 'envelope.status': { $in: envelopeStatusesBelow('completed') } },
      { $set: set }
    );
    if (!r.modifiedCount) throw contractError('invalid_state', 'The contract changed while uploading; reload and try again');
  } catch (err) {
    await AlarmContract.updateOne(
      { _id: c._id, 'envelope.sendClaimedAt': now },
      { $set: { 'envelope.sendClaimedAt': null } }
    ).catch(() => {});
    throw err;
  }
  const rs = await AlarmContract.refreshStatus(c._id);
  const label = offerLib.labelsFor({ ...c, package: pkg, pricing: snapshot, priceTable: tableUsed }).packageLabel;
  await eventLogger.logContractEvent({
    contract: c,
    type: 'paper_signed',
    actor: 'user',
    actorName: user,
    message: `Signed paper agreement uploaded – ${label}${cleanNote ? ` (${cleanNote.slice(0, 200)})` : ''}`,
    fromStatus: rs.from || 'draft',
    toStatus: rs.to || 'awaiting_payment',
    meta: { documentId: String(doc._id), sha256: doc.sha256, size: doc.size, signedAt: when, package: pkg },
  });

  try {
    await completeEnvelope(c._id, { actor: 'user', actorName: user });
  } catch (err) {
    console.warn('[contracts] paper signing tail failed; the contract tail worker will retry', err.message);
  }
  return loadLean(c._id);
}

/**
 * Alias with the argument names used by the admin route plan:
 * completeManualSigned(contract, {pdfBuffer, package, signedAt, note, actor, filename}).
 * `contract` may be a document, a lean object or an id; `actor` is the staff
 * username.
 */
async function completeManualSigned(contract, { pdfBuffer, pdf, package: pkg, signedAt, note, actor = '', user, filename } = {}) {
  const id = contract && contract._id ? contract._id : contract;
  return completePaperSigning(id, { pdf: pdfBuffer || pdf, filename, package: pkg, signedAt, note, user: user || actor });
}

/**
 * Staff set the plan on a package_missing contract (audit note required):
 * one of the plans the agreement offered (offer.isOfferedKey: the frozen
 * table, else the offer, else the catalog), package/pricing/packageSource
 * 'admin', clear needsAttention, ContractEvent package_set, then the welcome
 * email with the signed copy (inviteWithCopy).
 * @param {string} contractId
 * @param {{package: string, note: string, user?: string}} a
 * @returns {Promise<object>} updated contract (lean)
 * @throws invalid_state | invalid_package | validation_failed (missing note)
 */
async function setPackageManually(contractId, { package: pkg, note, user = '' } = {}) {
  if (typeof pkg !== 'string' || !pkg) throw contractError('invalid_package', 'Choose one of the offered plans');
  const why = String(note || '').trim();
  if (!why) throw contractError('validation_failed', 'A note is required when setting the package by hand', { field: 'note' });
  const current = await loadLean(contractId);
  assertCan('set_package', current);
  if (!offerLib.isOfferedKey(current, pkg)) throw contractError('invalid_package', 'Choose one of the offered plans');
  const c = await AlarmContract.findOneAndUpdate(
    { _id: current._id, needsAttention: 'package_missing' },
    {
      $set: {
        package: pkg,
        // The row printed on the agreement they signed (frozen table), else today's price.
        pricing: pricing.snapshotFor(pkg, { priceTable: current.priceTable }),
        packageChosenAt: new Date(),
        packageSource: 'admin',
        needsAttention: '',
      },
    },
    { new: true }
  ).lean();
  if (!c) throw contractError('invalid_state', 'The package has already been set');
  await eventLogger.logContractEvent({
    contract: c,
    type: 'package_set',
    actor: 'user',
    actorName: user,
    message: `Plan set to ${offerLib.labelsFor(c).packageLabel}: ${why.slice(0, 300)}`,
    meta: { package: pkg },
  });
  try {
    await inviteWithCopy(c, { actor: 'user', user });
  } catch (err) {
    console.warn('[contracts] welcome email after setting the package failed', err.message);
  }
  return loadLean(c._id);
}

// ---------------------------------------------------------------------------
// App delivery (§7.2): turns, signing emails, the signing page's actions
// ---------------------------------------------------------------------------

/** True when the app (not DocuSign) emails this envelope's signing links (pure). */
function isAppDelivery(c) {
  return Boolean(c && c.signingMode === 'remote' && c.envelope && c.envelope.delivery === 'app');
}

/**
 * Whose turn it is to sign (pure). Sequential routing: the homeowner
 * signer(s) with the lowest routing order who have not signed; once every
 * homeowner has signed, the company's countersigner (direct agreements).
 * Nobody while the envelope is not out for signature or someone declined.
 * @param {object} c contract
 * @returns {{indexes: number[], company: boolean}} indexes into c.purchasers
 */
function currentTurn(c) {
  const e = (c && c.envelope) || {};
  if (e.status !== 'sent' && e.status !== 'delivered') return { indexes: [], company: false };
  const list = ((c && c.purchasers) || []).map((p, i) => ({ p, i })).filter(({ p }) => p && p.recipientId && p.signs !== false);
  if (list.some(({ p }) => p.signStatus === 'declined')) return { indexes: [], company: false };
  const open = list.filter(({ p }) => !SIGNED.has(p.signStatus));
  if (!open.length) {
    const cs = (c && c.companySigner) || {};
    return { indexes: [], company: Boolean(cs.recipientId) && !SIGNED.has(cs.signStatus) && cs.signStatus !== 'declined' };
  }
  const first = Math.min(...open.map(({ p }) => Number(p.routingOrder) || 0));
  return { indexes: open.filter(({ p }) => (Number(p.routingOrder) || 0) === first).map(({ i }) => i), company: false };
}

// "Jane" from "Jane Example" (the signing page never shows another
// signer's full name or email).
function firstName(v) {
  const s = String(v || '').trim();
  if (s.includes('@')) return s.split('@')[0];
  return s.split(/\s+/)[0] || '';
}

/**
 * Who a waiting signer waits for (pure): the first name of the signer whose
 * turn it is, '' when it is this signer's turn (or nobody's).
 * @param {object} c contract
 * @param {number} index the waiting purchaser
 * @returns {string}
 */
function waitingFor(c, index) {
  const turn = currentTurn(c);
  if (!turn.indexes.length || turn.indexes.includes(index)) return '';
  const p = c.purchasers[turn.indexes[0]];
  return firstName((p && (p.name || p.email)) || '');
}

/**
 * What a signing link may do now (pure), from the token claims
 * (signers.verifySignToken). In order: agreement_changed (another envelope,
 * or this agreement was replaced by a new one), link_replaced (staff sent a
 * newer link), already_signed, not_available (voided, declined, finished
 * otherwise, or not an app-delivered agreement), else ok.
 * @param {object|null} c contract (lean)
 * @param {{cid: string, rid: string, eid: string, v: number}} claims
 * @returns {{ok: boolean, error?: 'agreement_changed'|'link_replaced'|'already_signed'|'not_available',
 *   index?: number, purchaser?: object}}
 */
function signLinkState(c, claims) {
  if (!c || !claims) return { ok: false, error: 'not_available' };
  const e = c.envelope || {};
  const dead = ['declined', 'voided'].includes(e.status);
  if (!e.id || String(e.id) !== String(claims.eid)) return { ok: false, error: 'agreement_changed' };
  if (dead && (c.replacedBy || c.isCurrent === false)) return { ok: false, error: 'agreement_changed' };
  const index = (c.purchasers || []).findIndex((p) => p && p.recipientId && String(p.recipientId) === String(claims.rid));
  if (index < 0) return { ok: false, error: 'agreement_changed' };
  const p = c.purchasers[index];
  if ((Number(p.signLinkVersion) || 0) !== (Number(claims.v) || 0)) return { ok: false, error: 'link_replaced', index, purchaser: p };
  if (SIGNED.has(p.signStatus) || e.status === 'completed') return { ok: false, error: 'already_signed', index, purchaser: p };
  if (dead || !['sent', 'delivered'].includes(e.status) || p.signStatus === 'declined') return { ok: false, error: 'not_available', index, purchaser: p };
  if (!isAppDelivery(c)) return { ok: false, error: 'not_available', index, purchaser: p };
  return { ok: true, index, purchaser: p };
}

// The signing page's return address (no token in it): DocuSign appends
// &event=… when the signer leaves the ceremony.
function signReturnUrl(contractId, recipientId) {
  return `${env.appUrl}/portal/sign/done?c=${encodeURIComponent(String(contractId))}&r=${encodeURIComponent(String(recipientId))}`;
}

// Email one signer their personal link (sign_request / sign_reminder). The
// token rides in the URL fragment (emails.signUrl) and is never logged: the
// MessageLog copy is redacted by emails.redactTokens. A skipped send logs
// nothing in emails.sendContractEmail, so the history line is written here.
async function deliverSignLink(c, index, { kind = 'sign_request', reminderNumber, actor = 'system', actorName = '', now = deps.now() } = {}) {
  const p = c.purchasers[index];
  const { token, expiresAt } = signersLib.issueSignToken(
    { contractId: c._id, recipientId: p.recipientId, envelopeId: c.envelope.id, version: p.signLinkVersion || 0 },
    { now }
  );
  const data = { signToken: token, signerName: p.name || '', recipientName: p.name || '', expiresAt };
  if (kind === 'sign_reminder') data.reminderNumber = reminderNumber;
  const r = (await emails.sendContractEmail({ contract: c, kind, to: p.email, data, actor, actorName })) || { ok: false, error: 'send_failed' };
  if (!r.ok && r.skipped) {
    await eventLogger.logContractEvent({
      contract: c,
      type: 'email_failed',
      actor,
      actorName,
      message: `${kind === 'sign_reminder' ? 'Signing reminder' : 'Signing email'} to ${p.email} not sent (${r.skipped.replace(/_/g, ' ')})`,
      meta: { kind, to: p.email, skipped: r.skipped },
    });
  }
  return r;
}

// "Signing email not delivered" on the contract (§7.2). The first failure's
// time is kept: the 1-hour staff alert counts from it.
async function recordSignEmailProblem(c, message, at) {
  try {
    await AlarmContract.updateOne({ _id: c._id, 'envelope.signEmailProblem.at': null }, { $set: { 'envelope.signEmailProblem.at': at } });
    await AlarmContract.updateOne({ _id: c._id }, { $set: { 'envelope.signEmailProblem.message': String(message || '').slice(0, 300) } });
  } catch (err) {
    console.warn('[contracts] could not record the signing email problem', String(c._id), err.message);
  }
}

/**
 * App delivery: email `sign_request` to the signer(s) whose turn it is who
 * have not had theirs (purchasers[i].signRequestSentAt, claimed before the
 * send so two syncs racing send once). A failed or skipped send gives the
 * claim back, records envelope.signEmailProblem and is retried by
 * workers/signReminderWorker; a run where everything due went out clears it.
 * A no-op for other deliveries and when nobody is due. Never throws for a
 * failed send.
 * @param {string} contractId
 * @param {{actor?: string, actorName?: string}} [opts]
 * @returns {Promise<{sent: number, failed: number, reasons: string[], skipped?: string}>}
 */
async function sendSignRequests(contractId, { actor = 'system', actorName = '' } = {}) {
  const c = await AlarmContract.findById(contractId).lean();
  if (!c) return { sent: 0, failed: 0, reasons: [], skipped: 'not_found' };
  if (!isAppDelivery(c)) return { sent: 0, failed: 0, reasons: [], skipped: 'not_app_delivery' };
  const due = currentTurn(c).indexes.filter((i) => !c.purchasers[i].signRequestSentAt);
  if (!due.length) return { sent: 0, failed: 0, reasons: [], skipped: 'nothing_due' };
  const out = { sent: 0, failed: 0, reasons: [] };
  const problems = [];
  for (const i of due) {
    const p = c.purchasers[i];
    const at = deps.now();
    const claim = await AlarmContract.updateOne(
      {
        _id: c._id,
        'envelope.id': c.envelope.id,
        [`purchasers.${i}.recipientId`]: p.recipientId,
        [`purchasers.${i}.signRequestSentAt`]: null,
      },
      { $set: { [`purchasers.${i}.signRequestSentAt`]: at } }
    );
    if (!claim || !claim.modifiedCount) continue;
    let r;
    try {
      r = await deliverSignLink(c, i, { kind: 'sign_request', actor, actorName, now: at });
    } catch (err) {
      r = { ok: false, error: (err && err.message) || 'send_failed' };
    }
    if (r.ok) {
      out.sent += 1;
      continue;
    }
    const reason = r.skipped || r.error || 'send_failed';
    out.failed += 1;
    out.reasons.push(reason);
    problems.push(`${p.name || p.email}: ${String(reason).replace(/_/g, ' ')}`);
    await AlarmContract.updateOne(
      { _id: c._id, [`purchasers.${i}.signRequestSentAt`]: at },
      { $set: { [`purchasers.${i}.signRequestSentAt`]: null } }
    ).catch(() => {});
  }
  if (problems.length) {
    await recordSignEmailProblem(c, `Signing email not delivered (${problems.join('; ')})`, deps.now());
  } else if (out.sent && c.envelope.signEmailProblem && c.envelope.signEmailProblem.at) {
    await AlarmContract.updateOne({ _id: c._id }, { $set: { 'envelope.signEmailProblem': { at: null, message: '' } } }).catch(() => {});
  }
  return out;
}

/**
 * One signing reminder (`sign_reminder`, the n-th) to the signer at
 * `index`, whose turn it is. Claimed on purchasers[i].signReminderCount (so
 * a reminder goes once) and given back when the send fails.
 * @param {object} c contract (lean)
 * @param {number} index purchaser index
 * @param {{reminderNumber: number, actor?: string}} opts
 * @returns {Promise<{ok: boolean, skipped?: string, error?: string}>}
 */
async function sendSignReminder(c, index, { reminderNumber, actor = 'reminder_worker' } = {}) {
  const p = c && c.purchasers && c.purchasers[index];
  if (!p || !isAppDelivery(c)) return { ok: false, skipped: 'not_app_delivery' };
  const at = deps.now();
  const prevAt = p.lastSignReminderAt || null;
  const claim = await AlarmContract.updateOne(
    {
      _id: c._id,
      'envelope.id': c.envelope.id,
      [`purchasers.${index}.recipientId`]: p.recipientId,
      [`purchasers.${index}.signReminderCount`]: reminderNumber - 1,
    },
    { $set: { [`purchasers.${index}.lastSignReminderAt`]: at }, $inc: { [`purchasers.${index}.signReminderCount`]: 1 } }
  );
  if (!claim || !claim.modifiedCount) return { ok: false, skipped: 'claimed' };
  let r;
  try {
    r = await deliverSignLink(c, index, { kind: 'sign_reminder', reminderNumber, actor, now: at });
  } catch (err) {
    r = { ok: false, error: (err && err.message) || 'send_failed' };
  }
  if (!r.ok) {
    await AlarmContract.updateOne(
      { _id: c._id, [`purchasers.${index}.signReminderCount`]: reminderNumber },
      { $set: { [`purchasers.${index}.lastSignReminderAt`]: prevAt }, $inc: { [`purchasers.${index}.signReminderCount`]: -1 } }
    ).catch(() => {});
  }
  return r;
}

/**
 * The review step (§7.2): record that this signer saw the review page and
 * which exact PDF (sha256 of the stored unsigned agreement) before signing.
 * Once per recipient and PDF.
 * @param {object} c contract (lean)
 * @param {number} index purchaser index
 * @param {{pdfSha256?: string}} [opts]
 * @returns {Promise<boolean>} true when a review was recorded now
 */
async function recordReview(c, index, { pdfSha256 = '' } = {}) {
  const p = c.purchasers[index];
  const rid = String(p.recipientId);
  const sha = String(pdfSha256 || '');
  if (((c.envelope && c.envelope.reviews) || []).some((r) => r && String(r.recipientId) === rid && String(r.pdfSha256 || '') === sha)) return false;
  const r = await AlarmContract.updateOne(
    { _id: c._id, 'envelope.id': c.envelope.id, 'envelope.reviews': { $not: { $elemMatch: { recipientId: rid, pdfSha256: sha } } } },
    { $push: { 'envelope.reviews': { recipientId: rid, reviewedAt: deps.now(), pdfSha256: sha } } }
  );
  if (!r || !r.modifiedCount) return false;
  await eventLogger.logContractEvent({
    contract: c,
    type: 'sign_reviewed',
    actor: 'homeowner',
    actorName: p.email || '',
    message: `${p.name || p.email} reviewed the agreement before signing`,
    meta: { recipientId: rid, ...(sha ? { pdfSha256: sha } : {}) },
  });
  return true;
}

/**
 * "Something is wrong" on the review step (§7.2): a portal request of type
 * agreement_correction (ContractEvent portal_request with the client's text,
 * portal.openRequests + 1), a minimal staff alert (never the text) and the
 * request_received confirmation to the signer.
 * @param {object} c contract (lean)
 * @param {number} index purchaser index
 * @param {{message: string}} a
 * @returns {Promise<{ok: true}>}
 * @throws validation_failed (empty) | not_available (could not be saved)
 */
async function requestCorrection(c, index, { message } = {}) {
  const p = c.purchasers[index];
  const text = String(message || '').replace(/\r\n/g, '\n').trim().slice(0, 1000);
  if (!text) throw contractError('validation_failed', 'Tell us what is wrong', { field: 'message' });
  const at = deps.now();
  const ev = await eventLogger.logContractEvent({
    contract: c,
    type: 'portal_request',
    actor: 'homeowner',
    actorName: p.email || '',
    message: text,
    meta: { requestType: 'agreement_correction', recipientId: String(p.recipientId), via: 'sign' },
  });
  if (!ev) throw contractError('not_available', 'Your message could not be saved. Please try again.');
  await AlarmContract.updateOne({ _id: c._id }, { $inc: { 'portal.openRequests': 1 }, $set: { 'portal.lastRequestAt': at } }).catch((err) =>
    console.warn('[contracts] open request count not updated', String(c._id), err.message)
  );
  await emails.sendAdminAlert({
    contract: c,
    alertKind: 'portal_request',
    title: `${c.number}: the client asked for a correction before signing`,
    lines: ['Open the contract to read the message.'],
    minimal: true,
  });
  await emails.sendContractEmail({
    contract: c,
    kind: 'request_received',
    to: p.email,
    data: { requestType: 'agreement_correction', requestLabel: 'Agreement correction', requestedAt: at },
    actor: 'homeowner',
    actorName: p.email || '',
  });
  return { ok: true };
}

/**
 * "Decline" on the review step (§7.2): the envelope is voided in DocuSign
 * with the fixed reason "Declined by the client"; the contract becomes
 * declined (envelope.status 'declined', the signer's reason kept), event
 * 'declined' and the staff alert, as for a decline inside DocuSign.
 * @param {string} contractId
 * @param {{recipientId: string, reason?: string}} a
 * @returns {Promise<object>} updated contract (lean)
 * @throws invalid_state when the agreement is no longer out for signature
 */
async function declineBySigner(contractId, { recipientId, reason = '' } = {}) {
  const c = await loadLean(contractId);
  const e = c.envelope || {};
  if (!['sent', 'delivered'].includes(e.status)) throw contractError('invalid_state', 'This agreement is no longer out for signature');
  const index = (c.purchasers || []).findIndex((p) => p && String(p.recipientId) === String(recipientId));
  if (index < 0) throw contractError('not_found', 'Signer not found');
  const p = c.purchasers[index];
  const why = String(reason || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 500);
  try {
    await docusign.voidEnvelope(e.id, VOID_REASONS.declinedByClient);
  } catch (err) {
    // Completed or voided meanwhile: pull the truth in, report the failure.
    await applyEnvelopeStatus(e.id, { actor: 'homeowner', actorName: p.email || '' }).catch(() => {});
    throw err;
  }
  const at = deps.now();
  const r = await AlarmContract.updateOne(
    { _id: c._id, 'envelope.id': e.id, 'envelope.status': { $in: envelopeStatusesBelow('declined') } },
    {
      $set: {
        'envelope.status': 'declined',
        'envelope.declinedAt': at,
        'envelope.declinedReason': (why || VOID_REASONS.declinedByClient).slice(0, 500),
        [`purchasers.${index}.signStatus`]: 'declined',
        [`purchasers.${index}.declinedReason`]: why,
      },
    }
  );
  const rs = await AlarmContract.refreshStatus(c._id);
  if (r && r.modifiedCount) {
    await eventLogger.logContractEvent({
      contract: c,
      type: 'declined',
      actor: 'homeowner',
      actorName: p.email || '',
      message: `Agreement declined by ${p.name || p.email} on the signing page${why ? `: ${why}` : ''}`,
      fromStatus: rs.from || c.status || '',
      toStatus: rs.to || 'declined',
      meta: { envelopeId: e.id, recipientId: String(p.recipientId), via: 'sign' },
    });
    await emails.sendAdminAlert({
      contract: c,
      alertKind: 'declined',
      title: `${c.number}: agreement declined by the client`,
      lines: [
        clientLabel.propertyLabel(c),
        why ? `Reason: ${why}` : 'No reason given.',
        'Start again from the contract page to send a new agreement.',
      ].filter(Boolean),
    });
  }
  return loadLean(c._id);
}

module.exports = {
  setPackageManually,
  applyEnvelopeStatus,
  completeEnvelope,
  sendContract,
  voidContract,
  resendContract,
  changeCompanySigner,
  completePaperSigning,
  completeManualSigned,
  // signing (§7)
  sendSignRequests,
  sendSignReminder,
  recordReview,
  requestCorrection,
  declineBySigner,
  // signed copies (§7.5)
  inviteWithCopy,
  recordCopies,
  sendAgreementCopies,
  // pure, exported for tests and the routes
  planEnvelopeSync,
  effectiveDelivery,
  sendSnapshot,
  directDetailsProblems,
  DIRECT_DETAIL_RULES,
  isAppDelivery,
  currentTurn,
  waitingFor,
  signLinkState,
  signReturnUrl,
  CLAIM_STALE_MS,
  COMPLETION_RETRY_MS,
  PUBLISHED_TERMS_VERSION,
  VOID_REASONS,
  // test seams (completion-tail hook, Resend check, staff lookup, clock)
  _deps: deps,
};
