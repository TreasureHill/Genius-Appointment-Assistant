const mongoose = require('mongoose');
const env = require('../config/env');
const { DEFAULT_FROM_NAME } = require('../services/emailFormat');

// Per-day-of-week sending hours, one shape for two settings: the Genius
// Appointments send windows (schedule.sendWindows) and the Alarm Monitoring
// email hours (alarm.sendWindows). Monday..sunday, each { enabled, start, end }
// with start / end as 24-hour 'HH:MM' wall-clock times in the schedule
// timezone. Defaults: Mon–Fri 09:00–21:00, Sat 10:00–18:00, Sun off.
const SEND_WINDOW_DAYS = Object.freeze(['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']);
const weekday = Object.freeze({ enabled: true, start: '09:00', end: '21:00' });
const SEND_WINDOW_DEFAULTS = Object.freeze({
  monday: weekday,
  tuesday: weekday,
  wednesday: weekday,
  thursday: weekday,
  friday: weekday,
  saturday: Object.freeze({ enabled: true, start: '10:00', end: '18:00' }),
  sunday: Object.freeze({ enabled: false, start: '10:00', end: '18:00' }),
});

// The schema for one sendWindows group (a fresh object per use).
function sendWindowsDefinition() {
  return Object.fromEntries(
    SEND_WINDOW_DAYS.map((day) => {
      const d = SEND_WINDOW_DEFAULTS[day];
      return [
        day,
        {
          enabled: { type: Boolean, default: d.enabled },
          start: { type: String, default: d.start },
          end: { type: String, default: d.end },
        },
      ];
    })
  );
}

/**
 * A stored sendWindows value as the full plain shape (pure): all seven days,
 * each { enabled, start, end }; a missing day or field (or one of the wrong
 * type) takes its default. Accepts a Mongoose nested value, a plain object or
 * nothing (= the defaults).
 * @returns {Object<string, {enabled: boolean, start: string, end: string}>}
 */
function fullSendWindows(stored) {
  const sw = stored && typeof stored.toObject === 'function' ? stored.toObject() : stored;
  const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const src = isObject(sw) ? sw : {};
  const out = {};
  for (const day of SEND_WINDOW_DAYS) {
    const d = isObject(src[day]) ? src[day] : {};
    const def = SEND_WINDOW_DEFAULTS[day];
    out[day] = {
      enabled: typeof d.enabled === 'boolean' ? d.enabled : def.enabled,
      start: typeof d.start === 'string' ? d.start : def.start,
      end: typeof d.end === 'string' ? d.end : def.end,
    };
  }
  return out;
}

// One configurable monitoring package (Setting.alarm.packages). Prices are
// snapshotted onto each contract when its package is chosen, so editing
// these never changes what an existing homeowner pays.
const AlarmPackageSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, trim: true, lowercase: true }, // 'basic' | 'smart' | custom slug
    label: { type: String, default: '' },
    desc: { type: String, default: '' },
    unitCents: { type: Number, default: 0, min: 0 },
    // Stripe Price lookup_key; stripeBootstrap / Sync to Stripe keep it pointed
    // at a price with the configured amount.
    lookupKey: { type: String, default: '' },
    stripePriceId: { type: String, default: '' },
    enabled: { type: Boolean, default: true },
    features: { type: [String], default: [] },
  },
  { _id: false }
);

const SettingSchema = new mongoose.Schema(
  {
    key: { type: String, default: 'singleton', unique: true },
    owner: {
      name: { type: String, default: '' },
      email: { type: String, default: '' },
      phone: { type: String, default: '' },
      calendlyUri: { type: String, default: '' },
      calendlyUrl: { type: String, default: '' },
    },
    // Global sending schedule (single-owner system, applies across all projects)
    schedule: {
      // IANA zone the send windows below are written in ("09:00" means 9 AM
      // here, never on the server's clock). Blank = fall back to Aria's zone,
      // then America/New_York; the boot migration fills it in once.
      timezone: { type: String, default: '' },
      // One email per lot, addressed to every buyer on it (the greeting reads
      // "Hi Jane and John,"). Off = a separate personalised email per buyer.
      // Texts always go one per phone; either way they count as ONE send for
      // the lot and share one pacing slot.
      emailPerLot: { type: Boolean, default: true },
      reminderIntervalDays: { type: Number, default: env.defaults.reminderDays, min: 0 },
      maxReminders: { type: Number, default: env.defaults.maxReminders, min: 0 },
      pacing: {
        minSec: { type: Number, default: env.defaults.pacingMin, min: 0 },
        maxSec: { type: Number, default: env.defaults.pacingMax, min: 0 },
      },
      // Legacy "quiet hours" — replaced by sendWindows below. Kept on the
      // schema so older documents don't lose data on read, but the sender
      // worker no longer consults it.
      quietHours: {
        enabled: { type: Boolean, default: false },
        start: { type: String, default: '21:00' },
        end: { type: String, default: '08:00' },
      },
      // Per-day-of-week send windows. Reminders + queued sends only fire when
      // the current weekday's window is enabled and the time falls inside it.
      // Outside the window, sends defer to the next open window.
      sendWindows: sendWindowsDefinition(),
      defaultEmailTemplate: { type: mongoose.Schema.Types.ObjectId, ref: 'Template', default: null },
      defaultSmsTemplate: { type: mongoose.Schema.Types.ObjectId, ref: 'Template', default: null },
    },
    smtpHealth: {
      ok: { type: Boolean, default: false },
      checkedAt: { type: Date, default: null },
      message: { type: String, default: '' },
    },
    twilioHealth: {
      ok: { type: Boolean, default: false },
      checkedAt: { type: Date, default: null },
      message: { type: String, default: '' },
    },
    calendlyHealth: {
      ok: { type: Boolean, default: false },
      checkedAt: { type: Date, default: null },
      message: { type: String, default: '' },
    },
    stripeHealth: {
      ok: { type: Boolean, default: false },
      checkedAt: { type: Date, default: null },
      message: { type: String, default: '' },
      // The plan catalog's own answer from the last Test connection, so
      // "Prices match" stays green when only the webhook endpoint failed.
      // null on records saved before this field: routes/settings.js
      // lastCatalogOk then reads ok and the message.
      catalogOk: { type: Boolean, default: null },
    },
    docusignHealth: {
      ok: { type: Boolean, default: false },
      checkedAt: { type: Date, default: null },
      message: { type: String, default: '' },
    },
    // Alarm monitoring contracts. The plan catalog is alarm.packages
    // (validated by services/contracts/pricing.js); a contract can also be
    // offered its own plans and prices (AlarmContract.offer), and each
    // contract keeps the price it was signed at. Secrets (Stripe / DocuSign
    // keys) live in .env only.
    alarm: {
      // Global switch for the "upcoming payment" and "card expiring" emails.
      // A contract's own reminders.enabled must also be on.
      paymentRemindersEnabled: { type: Boolean, default: true },
      // How many days before each charge the upcoming-payment email goes out.
      reminderDaysBefore: { type: Number, default: 3, min: 1, max: 14 },
      // Receipt email for every paid invoice (contract invoiceEmails must also be on).
      autoSendInvoices: { type: Boolean, default: true },
      sendFailedPaymentEmails: { type: Boolean, default: true },
      // Internal copy: DocuSign carbon copy, BCC on every contract email, and
      // the inbox for internal alerts. Blank = alerts go to the Genius
      // Appointments owner.email (emails.adminAlertRecipient); the alarm
      // settings view shows which one applies (alertEmail).
      contractsCcEmail: { type: String, default: '', trim: true, lowercase: true },
      defaultSigningMode: { type: String, enum: ['remote', 'in_person', 'paper'], default: 'remote' },
      // Printed on the agreement and stored on each contract. Bump when legal
      // changes the TERMS text in services/contracts/agreementPdf.js.
      termsVersion: { type: String, default: '2026-11' },
      // Contract number counter (GA-2026-00042). Only ever $inc'd, see
      // AlarmContract.allocateNumber().
      contractSeq: { type: Number, default: 0 },
      lastDocusignPollAt: { type: Date, default: null },
      lastStripeReconcileAt: { type: Date, default: null },

      // ---- v2 (docs/alarm-monitoring-v2-design.md) ------------------------
      // Lots must be marked closed before a contract can be prepared. Off =
      // any lot with buyers (e.g. one with a booked appointment) qualifies.
      requireClosedLot: { type: Boolean, default: false },
      // Branding for the monitoring product: every PDF, contract email and
      // the homeowner portal. Defaults are the Apex Surveillance documents the
      // business already hands out. logoAsset = BrandAsset key ('' = bundled
      // server/src/assets/apex-logo.png).
      brand: {
        companyName: { type: String, default: 'Apex Surveillance' },
        legalName: { type: String, default: 'Apex Surveillance' },
        tagline: { type: String, default: 'Professional alarm monitoring' },
        monitoringCentreName: { type: String, default: 'Apex Monitoring' },
        phone: { type: String, default: '1-844-420-APEX (2739)' },
        phoneDigits: { type: String, default: '18444202739' },
        email: { type: String, default: 'Info@apexsurveillance.com' },
        website: { type: String, default: 'apexsurveillance.com' },
        address: { type: String, default: '' },
        emergencyNumber: { type: String, default: '911' },
        primaryColor: { type: String, default: '#F5A800' },
        darkColor: { type: String, default: '#0B0B0B' },
        // Sender name for contract emails (Resend); blank = the name in
        // RESEND_FROM, else companyName (services/mailer.js nameFor). Never
        // the Genius Appointments emailFromName below.
        emailFromName: { type: String, default: '' },
        logoAsset: { type: String, default: '' },
        portalTitle: { type: String, default: 'Homeowner portal' },
        // The monitoring centre's 24/7 line and the office hours, printed on
        // the agreement, the portal emergency card and the welcome packet
        // (docs/clients-portal-design.md §5.3, §8.1). Blank until the owner
        // fills them in: publishing the new agreement requires the phone.
        monitoringCentrePhone: { type: String, default: '' },
        monitoringCentrePhoneDigits: { type: String, default: '' },
        officeHours: { type: String, default: '' },
        // The centre's listing, completing "The monitoring centre is …" on
        // the agreement (e.g. "listed by ULC for residential intrusion alarm
        // monitoring under CAN/ULC-S301"). Blank = the agreement says nothing
        // about certification (docs/legal/ontario-monitoring-clauses.md §4:
        // only a true statement may be printed).
        monitoringCentreCertification: { type: String, default: '' },
      },
      // Monitoring account numbers ("AK84501"): prefix + zero-padded counter.
      // Only ever $inc'd (services/contracts/alarmAccount.js).
      accountPrefix: { type: String, default: 'AK' },
      accountDigits: { type: Number, default: 5, min: 3, max: 8 },
      accountSeq: { type: Number, default: 84500 },
      // Packages and tax, editable in Monitoring → Settings. Empty = the code
      // defaults in services/contracts/pricing.js (which also validates and
      // caches the configured list: pricing.configure()).
      packages: { type: [AlarmPackageSchema], default: [] },
      taxBps: { type: Number, default: 1300, min: 0, max: 5000 },
      taxLabel: { type: String, default: 'HST' },
      currency: { type: String, default: 'cad' },
      pricingUpdatedAt: { type: Date, default: null },
      pricingUpdatedBy: { type: String, default: '' },
      lastStripeCatalogSyncAt: { type: Date, default: null },
      // Alarm Monitoring email hours: when the payment reminder worker may send
      // its scheduled emails (upcoming payment, card expiring, payment-setup
      // nudges, failed-payment reminders), in the schedule timezone (the
      // shared one). Same shape and defaults as schedule.sendWindows, but its
      // own setting: Genius Appointments never reads it and the appointment
      // send windows never gate these emails. Emails a person or an event
      // triggers (portal invites, pay links, receipts, welcome packets,
      // admin alerts) are never held. Editable by a monitoring manager
      // (PATCH /api/settings/alarm, which refuses all days off); a stored
      // value with every day off still sends 9:00–18:00 every day
      // (schedule.isWithinReminderHours). Existing installs start from a copy
      // of their appointment send windows (seedBoot.migrateAlarmSendWindows),
      // the hours these emails had before the modules were split (a week with
      // every day off is stored as that 09:00–18:00 fallback, every day on).
      sendWindows: sendWindowsDefinition(),
      // Reminder cadence (payment reminder worker).
      failedPaymentReminderDays: { type: [Number], default: [1, 3, 7] },
      maxFailedPaymentReminders: { type: Number, default: 3, min: 0, max: 20 },
      paymentSetupNudgeDays: { type: Number, default: 3, min: 1, max: 60 },
      paymentSetupNudgeRepeatDays: { type: Number, default: 4, min: 1, max: 60 },
      maxPaymentSetupNudges: { type: Number, default: 3, min: 0, max: 20 },
      // Magic "set up your payment" link in the welcome email, and after.
      payLinkOnSign: { type: Boolean, default: true },
      payLinkTtlDays: { type: Number, default: 14, min: 1, max: 90 },
      // Generate + email the welcome packet when the first payment lands.
      sendWelcomePacketOnActivation: { type: Boolean, default: true },
      // Let homeowners download their code sheet from the portal.
      codeSheetInPortal: { type: Boolean, default: false },
      // Defaults for a new contract's alarm.system / installer.
      install: {
        installerName: { type: String, default: '' },
        panelModel: { type: String, default: 'Qolsys IQ Panel 4' },
        keypads: { type: String, default: '1 IQ Remote' },
        sensors: { type: String, default: '' },
        connection: { type: String, default: 'Wi-Fi and cellular' },
        appName: { type: String, default: 'Alarm.com app' },
      },

      // ---- Clients, plans and portal (docs/clients-portal-design.md) --------
      // Monitoring setup (§4): who sets the codes of a contract sent from now
      // on (snapshotted into contract.alarm.codesMode at send).
      codesSource: { type: String, enum: ['homeowner', 'generated'], default: 'homeowner' },
      setupRemindersEnabled: { type: Boolean, default: true },
      // Custom clients are monitoring only: keypad PINs are collected for
      // them only when this is on.
      programCustomPanels: { type: Boolean, default: false },
      // Set once by seedBoot.ensureSetupFeatureStart. Setup reminders only go
      // to contracts signed on or after it; older ones are 'legacy'.
      setupFeatureStartedAt: { type: Date, default: null },
      // Who emails the signing links (§7.1); 'app' falls back to DocuSign
      // while the monitoring mailer is not configured.
      signingEmail: { type: String, enum: ['app', 'docusign'], default: 'app' },
      signRemindersEnabled: { type: Boolean, default: true },
      // DocuSign delivery email text; blank = the built-in wording.
      // Placeholders {{company}} and {{property}}.
      docusignSubject: { type: String, default: '' },
      docusignBlurb: { type: String, default: '' },
      // Catalog plan keys pre-ticked in the send dialog (§2.2); empty = every
      // enabled plan.
      offerDefaults: { type: [String], default: [] },
      // How an immediate cancel is settled by default (frozen on each
      // contract at send as contract.cancelPolicy, §3).
      cancelRefundPolicy: { type: String, enum: ['end_of_month', 'unused_days'], default: 'end_of_month' },
      // Printed in the agreement's fees clause (§8.3).
      falseAlarmFeeText: {
        type: String,
        default:
          'If police or fire services charge a false-alarm fee for your alarm, we pass it on at cost after sending you an invoice. GTA police services currently charge about $130 to $240 plus HST per false alarm.',
      },
      // Who answers privacy questions (named in the agreement's privacy clause).
      privacyContact: { type: String, default: '' },
      // Contract number prefix ("GA-2026-00042"); new numbers only, see
      // AlarmContract.formatNumber (letter first, up to 8 letters / digits).
      numberPrefix: { type: String, default: 'GA', trim: true },
      // The published agreement (§8.1). Contracts sent after publishing carry
      // its termsVersion and legalRules = 2.
      agreementApproval: {
        termsVersion: { type: String, default: '' },
        publishedAt: { type: Date, default: null },
        publishedBy: { type: String, default: '' },
        lawyerReviewed: { type: Boolean, default: false },
        reviewedOn: { type: Date, default: null },
        note: { type: String, default: '' },
      },
      // "These details are correct" for the company details the agreement
      // prints (required before publishing).
      legalDetailsConfirmedAt: { type: Date, default: null },
      legalDetailsConfirmedBy: { type: String, default: '' },
      // Health of the DocuSign status poller (§9), shown in Settings.
      docusignPoll: {
        lastRunAt: { type: Date, default: null },
        lastOkAt: { type: Date, default: null },
        lastError: { type: String, default: '' },
        lastErrorAt: { type: Date, default: null },
        checked: { type: Number, default: 0 },
        changed: { type: Number, default: 0 },
      },
      // The shared Stripe product for custom plans and custom prices (§2.3),
      // one per Stripe mode (env.stripe.mode). Product ids only, no secrets.
      stripe: {
        customProduct: {
          test: { type: String, default: '' },
          live: { type: String, default: '' },
        },
      },
    },
    // DEPRECATED and ignored (docs/users-modules-design.md §1): email routing
    // is fixed per module in services/mailer.js — Genius Appointments email
    // goes through SMTP only, Alarm Monitoring email through Resend only — and
    // PATCH /api/settings/email-provider is gone. Kept on the schema so older
    // documents read cleanly; nothing writes or reads it any more.
    email: {
      provider: { type: String, enum: ['auto', 'smtp', 'resend'], default: 'auto' },
    },
    resendHealth: {
      ok: { type: Boolean, default: false },
      checkedAt: { type: Date, default: null },
      message: { type: String, default: '' },
    },
    // Aria — the ElevenLabs voice agent that calls homeowners. Agent id /
    // phone-number id / API key live in .env (secrets); everything editable
    // in the UI lives here.
    aria: {
      // Calendly Event Type URI Aria offers over the phone
      // (https://api.calendly.com/event_types/XXXX). Falls back to
      // CALENDLY_EVENT_TYPE_URI when blank.
      calendlyEventTypeUri: { type: String, default: '' },
      // IANA timezone used to speak/label slot times to the homeowner.
      timezone: { type: String, default: 'America/New_York' },
      // Optional Calendly location kind for bookings, only needed when the
      // event type requires a location choice (e.g. 'physical',
      // 'outbound_call', 'zoom_conference', 'ask_invitee'). Blank = use the
      // event type's own default.
      calendlyLocationKind: { type: String, default: '' },
      // Location detail sent with the booking when the kind requires it (the
      // in-person address, custom location text, etc.). Auto-filled from the
      // event type when Calendly exposes it; set here otherwise.
      calendlyLocationDetail: { type: String, default: '' },
      // Optional per-call overrides pushed to ElevenLabs. Support {first_name},
      // {project_name}, {available_slots}, etc. (substituted server-side).
      firstMessage: { type: String, default: '' },
      systemPrompt: { type: String, default: '' },
    },
    // Google reviews (Reviews tab): SerpApi source, the listing to track, the
    // words that mark a review as Genius-related, and the sync bookkeeping.
    reviews: {
      // Pasted in the UI; falls back to SERPAPI_KEY in .env when blank. Never
      // echoed back in full by the API (only a "…b4f9" hint).
      serpapiKey: { type: String, default: '' },
      // Google Maps place_id. Blank = GOOGLE_PLACE_ID from .env, else the
      // Treasure Hill - Corporate listing.
      placeId: { type: String, default: '' },
      geniusTerms: { type: [String], default: ['genius', 'genious', 'genuis', 'genus'] },
      // Words that suggest a Genius job in a review that names nobody and
      // never says Genius. They never tag a review; they only surface it
      // under "Possibly Genius" so it can be mapped by hand.
      hintTerms: {
        type: [String],
        default: [
          'google home',
          'smart home',
          'smart tech',
          'security camera',
          'security cameras',
          'cameras',
          'nvr',
          'alarm panel',
          'doorbell',
          'thermostat',
          'sonos',
          'speakers',
          'wifi',
          'wi-fi',
          'router',
          'network',
          'smart lock',
          'garage opener',
          'remote garage',
          'devices',
        ],
      },
      // Incremental sync cadence in hours (0 = only when you click Sync now).
      autoSyncHours: { type: Number, default: 12, min: 0 },
      // Every N days also re-read the whole listing (~40–50 searches) so edits
      // to old reviews, which a newest-first incremental read can't see, are
      // picked up. 0 = only when you click "Full resync".
      fullSyncDays: { type: Number, default: 30, min: 0 },
      companyName: { type: String, default: 'TREASURE HILL' },
      reportTitle: { type: String, default: 'Genius Google Reviews' },
      lastSyncAt: { type: Date, default: null },
      // Last COMPLETE full read (drives "last full read" on the page).
      lastFullSyncAt: { type: Date, default: null },
      // Last full read attempted at all, complete or partial or failed — the
      // cadence and the backfill retry are measured from this so an
      // incomplete listing never turns into a full read every 15 minutes.
      lastFullAttemptAt: { type: Date, default: null },
      lastSync: {
        ok: { type: Boolean, default: false },
        full: { type: Boolean, default: false },
        message: { type: String, default: '' },
        // Set when a full read came back with far fewer reviews than the
        // listing reports (Google only served part of it).
        warning: { type: String, default: '' },
        added: { type: Number, default: 0 },
        updated: { type: Number, default: 0 },
        searches: { type: Number, default: 0 },
        at: { type: Date, default: null },
        trigger: { type: String, default: '' },
      },
      // What the listing itself reports (total review count + average).
      listing: {
        title: { type: String, default: '' },
        address: { type: String, default: '' },
        rating: { type: Number, default: null },
        total: { type: Number, default: null },
        updatedAt: { type: Date, default: null },
      },
    },
    lastCalendlySync: { type: Date, default: null },
    senderPaused: { type: Boolean, default: false },
    remindersPaused: { type: Boolean, default: false },
    emailHighImportance: { type: Boolean, default: false },
    // Genius Appointments sender name homeowners see in their inbox
    // ("Mariyam Amir - Treasure Hill" rather than the bare "mariyama"
    // mailbox) on SMTP email only. Blank = the name in SMTP_FROM, if it has one.
    emailFromName: { type: String, default: DEFAULT_FROM_NAME },
  },
  { timestamps: true }
);

SettingSchema.statics.getSingleton = async function () {
  let doc = await this.findOne({ key: 'singleton' });
  if (!doc) doc = await this.create({ key: 'singleton' });
  return doc;
};

const Setting = mongoose.model('Setting', SettingSchema);
// The send-window shape for the boot migration, routes/settings.js and tests.
Setting.SEND_WINDOW_DAYS = SEND_WINDOW_DAYS;
Setting.SEND_WINDOW_DEFAULTS = SEND_WINDOW_DEFAULTS;
Setting.fullSendWindows = fullSendWindows;

module.exports = Setting;
