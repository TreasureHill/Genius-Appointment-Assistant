// Settings API, behind requireAuth, split by module
// (docs/users-modules-design.md §2, §4.4):
//   Genius Appointments  owner, sending schedule + controls, email importance
//                        and sender name, SMTP / Twilio / Calendly tests, Aria
//   Alarm Monitoring     the alarm group — reminders and their email hours,
//                        branding (+ logo upload), configurable packages / tax
//                        (+ Stripe sync) — and the Resend / Stripe / DocuSign
//                        tests
// Every validation failure answers { error, message, field?, problems? } with
// a 4xx; service errors go through sendError (services/contracts/errors).
// Secrets from .env are reported as booleans only, never echoed. Pure
// validators (validateAlarmInput) are exported for tests, like
// routes/contracts.js exports cleanPurchasers.
//
// Access (invariants, tested in contractSettingsModules.test.js):
//  - GET / is open to every signed-in user and filtered by module access
//    (staff or manager): appointments sections only with Genius Appointments
//    access, monitoring sections (alarm, stripe, docusign, resend) only with
//    Alarm Monitoring access. The schedule timezone is always there (the
//    client formats every date with it). `email` carries one entry per
//    visible module: { provider, configured, from, fromName, health }.
//  - every other endpoint is a module manager's (MANAGER_PATHS, mounted with
//    router.use before the routes so an unauthorised upload is refused before
//    it is read), through middleware/auth.requireModule.
//  - access comes from services/access.accessFor(req.user). Only while that
//    module is not installed is every caller treated as an admin (the whole
//    API was admin-only before modules existed); a module that is there but
//    fails to load is an error, never "everyone is an admin".
//  - email routing is fixed per module (services/mailer.js): the SMTP test
//    sends through SMTP only, the Resend test through Resend only. The old
//    provider switch (PATCH /email-provider) is gone. The monitoring sections
//    never carry Genius Appointments data: the Resend sender is RESEND_FROM
//    only (never SMTP_FROM, see services/resend.js), and alarm.alertEmail
//    names the owner-email fallback for alerts but shows that address masked.
//
// Guards worth knowing: the account numbering (prefix / digits / counter) is
// locked once a number has been assigned; a package list is refused when the
// agreement's signing form could not offer it (signableKeys(): any plan since
// signers.ANCHORS.packageFor(n) places the radio of the n-th printed row).
const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const Setting = require('../models/Setting');
const BrandAsset = require('../models/BrandAsset');
const mailer = require('../services/mailer');
const { verifyTwilio, sendSms } = require('../services/sms');
const { verifyCalendly, syncAll, listEventTypes } = require('../services/calendly');
const ariaCall = require('../services/ariaCall');
const elevenlabs = require('../services/elevenlabs');
const Lot = require('../models/Lot');
const env = require('../config/env');
const { isValidTimezone, resolveScheduleTimezone, parseHM } = require('../services/sendWindow');
const { replanPendingOutbox, scheduleStatus } = require('../services/outboxPlanner');
const { buildFrom, formatFrom } = require('../services/emailFormat');
const stripeClient = require('../services/contracts/stripeClient');
const { verifyDocusign, connectWebhookUrl } = require('../services/contracts/docusign');
const pricing = require('../services/contracts/pricing');
const branding = require('../services/contracts/branding');
const billing = require('../services/contracts/billing');
const { MAX_OFFER_ROWS, isCustomKey } = require('../services/contracts/offer');
const { sendError } = require('../services/contracts/errors');
const { adminAlertRecipient } = require('../services/contracts/emails');
const { maskEmail } = require('../services/contracts/portalTokens');

const router = express.Router();

const who = (req) => (req.user && req.user.username) || '';
const plain = (v) => (v && typeof v.toObject === 'function' ? v.toObject() : v);
const str = (v, max = 200) => String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim().slice(0, max);
const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

// Wrap a handler so every throw becomes a mapped JSON error.
const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (!res.headersSent) sendError(res, err);
    else res.destroy();
  }
};

// 400 with the first problem as field/message (what the forms highlight) and
// the full list.
function validationResponse(res, problems) {
  const first = problems[0] || { field: '', message: 'Invalid input' };
  return res.status(400).json({ error: 'validation_failed', field: first.field, message: first.message, problems });
}

// Resend / SMTP error text shown in Settings: never a key.
const scrubSecrets = (m) => String(m || '').replace(/\b(re|sk|rk|whsec)_[A-Za-z0-9_*-]+/g, '[redacted]');

// ---- Who may see / change what ---------------------------------------------------

// Everything, on both modules: what a caller gets while services/access is
// not installed yet (see the header).
const FULL_ACCESS = Object.freeze({ admin: true, modules: Object.freeze({ appointments: 'manager', monitoring: 'manager' }) });
const SEES = ['staff', 'manager'];

// True only for "this very module is not there" — not for a module that is
// there and fails on one of its own requires.
function isMissingModule(err, request) {
  if (!err || err.code !== 'MODULE_NOT_FOUND') return false;
  return String(err.message || '').split('\n')[0].includes(`'${request}'`);
}

const passThrough = (req, res, next) => next();
let warnedNoGuard = false;

/**
 * The caller's module access: services/access.accessFor(user) (§4.1), or
 * FULL_ACCESS while that module is not installed.
 * @returns {{admin: boolean, modules: {appointments: string, monitoring: string}}}
 */
function accessFor(user) {
  let access;
  try {
    access = require('../services/access');
  } catch (err) {
    if (isMissingModule(err, '../services/access')) return FULL_ACCESS;
    throw err;
  }
  return access.accessFor(user);
}

/**
 * middleware/auth.requireModule(module, level) (§4.2), looked up when a
 * request comes in so this router loads whatever order the modules land in.
 * A build without it lets the request through (one warning): the router is
 * behind requireAuth either way.
 */
function requireModule(module, level) {
  const auth = require('../middleware/auth');
  if (typeof auth.requireModule === 'function') return auth.requireModule(module, level);
  if (!warnedNoGuard) {
    warnedNoGuard = true;
    console.warn('[settings] middleware/auth.requireModule is missing: settings changes are guarded by requireAuth only');
  }
  return passThrough;
}

/** Can this access see a module (staff or manager)? */
const canSee = (access, module) => SEES.includes(access && access.modules && access.modules[module]);

// Collaborators replaceable in tests.
// templates: the document templates module (publishNewAgreement), lazily.
const deps = { signableKeys, accessFor, requireModule, templates: () => require('../services/contracts/templates') };

// A module manager's guard (deps.requireModule resolved per request).
const managerOf = (module) => (req, res, next) => deps.requireModule(module, 'manager')(req, res, next);

// §2: write / test endpoints per module, as path prefixes ('/alarm' covers
// /alarm/brand, /alarm/packages/sync-stripe …; '/aria' every Aria endpoint,
// reads included). Mounted before any route.
const MANAGER_PATHS = Object.freeze({
  appointments: Object.freeze([
    '/email-importance',
    '/email-from',
    '/owner',
    '/schedule',
    '/pause',
    '/reminders/pause',
    '/test/smtp',
    '/test/twilio',
    '/test/calendly',
    '/calendly/sync',
    '/aria',
  ]),
  monitoring: Object.freeze(['/alarm', '/test/resend', '/test/stripe', '/test/docusign']),
});
for (const [module, paths] of Object.entries(MANAGER_PATHS)) router.use([...paths], managerOf(module));

// ---- GET / --------------------------------------------------------------------------

// The email block (§4.4): one entry per module the caller can see.
const EMAIL_FIELDS = ['provider', 'configured', 'from', 'fromName', 'health'];
function emailView(s, { appointments = false, monitoring = false } = {}) {
  const pick = (status) => Object.fromEntries(EMAIL_FIELDS.map((k) => [k, status[k]]));
  const out = {};
  if (appointments) out.appointments = pick(mailer.statusFor('appointments', s));
  if (monitoring) out.monitoring = pick(mailer.statusFor('monitoring', s));
  return out;
}

// Alarm Monitoring's Resend card: configured, sender and the last check.
function resendInfo(s) {
  const status = mailer.statusFor('monitoring', s);
  const fromDisplay = formatFrom(mailer.fromFor('monitoring', s));
  return { configured: status.configured, from: status.from, fromName: status.fromName, fromDisplay, health: status.health };
}

async function appointmentsSections(s, sched, timezone, timezoneSource) {
  return {
    owner: s.owner || {},
    schedule: {
      // The zone send windows are written in. `timezoneSource` says whether it
      // was set explicitly or is still inherited (Aria's zone / Eastern).
      timezone,
      timezoneSource,
      window: await scheduleStatus(s),
      emailPerLot: sched.emailPerLot !== false,
      reminderIntervalDays: sched.reminderIntervalDays ?? env.defaults.reminderDays,
      maxReminders: sched.maxReminders ?? env.defaults.maxReminders,
      pacing: sched.pacing || { minSec: env.defaults.pacingMin, maxSec: env.defaults.pacingMax },
      sendWindows: sched.sendWindows || null,
      defaultEmailTemplate: sched.defaultEmailTemplate || null,
      defaultSmsTemplate: sched.defaultSmsTemplate || null,
    },
    // Every Genius Appointments email goes out through this SMTP mailbox.
    smtp: {
      configured: env.smtp.configured,
      from: env.smtp.from,
      host: env.smtp.host,
      health: s.smtpHealth,
      // The sender name from Settings and the From line it produces.
      fromName: s.emailFromName || '',
      fromDisplay: formatFrom(buildFrom(env.smtp.from, s.emailFromName)),
    },
    twilio: { configured: env.twilio.configured, from: env.twilio.from, health: s.twilioHealth },
    calendly: { configured: env.calendly.configured, health: s.calendlyHealth, lastSync: s.lastCalendlySync },
    aria: {
      // .env-provided (secrets) — reported as booleans only, never echoed back
      apiKeySet: env.elevenlabs.configured,
      agentIdSet: Boolean(env.elevenlabs.agentId),
      agentPhoneSet: Boolean(env.elevenlabs.agentPhoneNumberId),
      dispatchable: env.elevenlabs.dispatchable,
      webhookSecretSet: Boolean(env.elevenlabs.webhookSecret),
      toolSecretSet: Boolean(env.aria.toolSecret),
      // editable in the UI
      calendlyEventTypeUri: s.aria?.calendlyEventTypeUri || env.calendly.eventTypeUri || '',
      timezone: s.aria?.timezone || 'America/New_York',
      calendlyLocationKind: s.aria?.calendlyLocationKind || '',
      calendlyLocationDetail: s.aria?.calendlyLocationDetail || '',
      firstMessage: s.aria?.firstMessage || '',
      systemPrompt: s.aria?.systemPrompt || '',
      // Names the first message / prompt can use as {{placeholder}}.
      placeholders: elevenlabs.placeholderNames(),
    },
    senderPaused: s.senderPaused,
    remindersPaused: !!s.remindersPaused,
    emailHighImportance: !!s.emailHighImportance,
    defaults: env.defaults,
  };
}

async function monitoringSections(s) {
  return {
    // Every Alarm Monitoring email goes out through Resend. Keys / secrets
    // are .env-only and reported as booleans; ids that aren't secret
    // (account id, mode) are shown.
    resend: resendInfo(s),
    stripe: {
      configured: env.stripe.configured,
      billable: env.stripe.billable,
      mode: env.stripe.mode,
      apiVersion: env.stripe.apiVersion,
      webhookSecretSet: Boolean(env.stripe.webhookSecret),
      taxRateSet: Boolean(env.stripe.taxRateId),
      priceOverridesSet: Boolean(env.stripe.priceBasic || env.stripe.priceSmart),
      // The Test button runs the full catalog check, then the webhook
      // endpoint check; "Prices match" is the catalog part alone
      // (lastCatalogOk).
      catalogOk: Boolean(env.stripe.configured && lastCatalogOk(s.stripeHealth)),
      webhookUrl: stripeWebhookUrl(),
      // The events to tick on the Stripe webhook endpoint (refunds and
      // payment_action_required included, §3.1).
      webhookEvents: [...billing.HANDLED_EVENTS],
      health: s.stripeHealth,
    },
    docusign: {
      configured: env.docusign.configured,
      dispatchable: env.docusign.dispatchable,
      env: env.docusign.env,
      accountId: env.docusign.accountId,
      integrationKeySet: Boolean(env.docusign.integrationKey),
      userIdSet: Boolean(env.docusign.userId),
      privateKeySet: Boolean(env.docusign.privateKey),
      connectKeySet: env.docusign.connectHmacKeys.length > 0,
      connectEnabled: env.docusign.connectEnabled,
      consentUrl: env.docusign.consentUrl,
      redirectUri: env.docusign.redirectUri,
      webhookUrl: connectWebhookUrl(),
      lastPollAt: s.alarm?.lastDocusignPollAt || null,
      // The status checker (§9): every 5 minutes, each agreement at most
      // every 15 minutes (DocuSign's limit).
      poll: pollView(s.alarm && s.alarm.docusignPoll),
      health: s.docusignHealth,
    },
    alarm: await alarmViewWithLogo(s),
  };
}

/**
 * GET /api/settings for one caller (see the header). Sections the caller
 * cannot see are not computed at all.
 * @param {object} s Setting doc
 * @param {{modules: {appointments?: string, monitoring?: string}}} access accessFor(req.user)
 */
async function settingsView(s, access) {
  const appointments = canSee(access, 'appointments');
  const monitoring = canSee(access, 'monitoring');
  const sched = plain(s.schedule) || {};
  const timezone = resolveScheduleTimezone(s);
  const timezoneSource = isValidTimezone(sched.timezone) ? 'schedule' : isValidTimezone(s.aria?.timezone) ? 'aria' : 'default';
  return {
    timezone,
    // Without Genius Appointments access only the zone (timezone.jsx reads schedule.timezone).
    schedule: { timezone, timezoneSource },
    ...(appointments ? await appointmentsSections(s, sched, timezone, timezoneSource) : {}),
    ...(monitoring ? await monitoringSections(s) : {}),
    email: emailView(s, { appointments, monitoring }),
  };
}

router.get('/', async (req, res) => {
  const access = deps.accessFor(req.user);
  const s = await Setting.getSingleton();
  res.json(await settingsView(s, access));
});

// ---- Genius Appointments ------------------------------------------------------------

router.post('/email-importance', async (req, res) => {
  const { enabled } = req.body || {};
  const s = await Setting.getSingleton();
  s.emailHighImportance = Boolean(enabled);
  await s.save();
  res.json({ emailHighImportance: s.emailHighImportance });
});

router.patch('/email-from', async (req, res) => {
  const { name } = req.body || {};
  if (name == null) return res.status(400).json({ error: 'name_required' });
  const s = await Setting.getSingleton();
  s.emailFromName = String(name).replace(/[\r\n]+/g, ' ').trim().slice(0, 120);
  await s.save();
  res.json({ fromName: s.emailFromName, fromDisplay: formatFrom(buildFrom(env.smtp.from, s.emailFromName)) });
});

router.patch('/owner', async (req, res) => {
  const { name, email, phone, calendlyUri, calendlyUrl } = req.body || {};
  const s = await Setting.getSingleton();
  s.owner = s.owner || {};
  if (name != null) s.owner.name = name;
  if (email != null) s.owner.email = email;
  if (phone != null) s.owner.phone = phone;
  if (calendlyUri != null) s.owner.calendlyUri = calendlyUri;
  if (calendlyUrl != null) s.owner.calendlyUrl = calendlyUrl;
  await s.save();
  res.json(s.owner);
});

const DAY_KEYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

router.patch('/schedule', async (req, res) => {
  const {
    reminderIntervalDays,
    maxReminders,
    pacing,
    sendWindows,
    defaultEmailTemplate,
    defaultSmsTemplate,
    timezone,
    emailPerLot,
  } = req.body || {};
  if (timezone != null && !isValidTimezone(String(timezone).trim())) {
    return res.status(400).json({ error: 'invalid_timezone', message: `"${timezone}" is not a valid IANA timezone (e.g. America/Toronto).` });
  }
  const s = await Setting.getSingleton();
  s.schedule = s.schedule || {};
  if (timezone != null) s.schedule.timezone = String(timezone).trim();
  if (emailPerLot != null) s.schedule.emailPerLot = Boolean(emailPerLot);
  if (reminderIntervalDays != null) s.schedule.reminderIntervalDays = Number(reminderIntervalDays);
  if (maxReminders != null) s.schedule.maxReminders = Number(maxReminders);
  if (pacing) {
    s.schedule.pacing = s.schedule.pacing || {};
    if (pacing.minSec != null) s.schedule.pacing.minSec = Number(pacing.minSec);
    if (pacing.maxSec != null) s.schedule.pacing.maxSec = Number(pacing.maxSec);
  }
  if (sendWindows && typeof sendWindows === 'object') {
    s.schedule.sendWindows = s.schedule.sendWindows || {};
    for (const day of DAY_KEYS) {
      const incoming = sendWindows[day];
      if (!incoming) continue;
      s.schedule.sendWindows[day] = s.schedule.sendWindows[day] || {};
      if (incoming.enabled != null) s.schedule.sendWindows[day].enabled = Boolean(incoming.enabled);
      if (incoming.start != null) s.schedule.sendWindows[day].start = String(incoming.start);
      if (incoming.end != null) s.schedule.sendWindows[day].end = String(incoming.end);
    }
  }
  if (defaultEmailTemplate !== undefined) s.schedule.defaultEmailTemplate = defaultEmailTemplate || null;
  if (defaultSmsTemplate !== undefined) s.schedule.defaultSmsTemplate = defaultSmsTemplate || null;
  await s.save();
  // The windows / pacing / timezone just changed: move everything still
  // queued so the Queue page reflects the new schedule immediately.
  const replan = await replanPendingOutbox();
  const out = s.schedule && s.schedule.toObject ? s.schedule.toObject() : s.schedule;
  res.json({ ...out, timezone: resolveScheduleTimezone(s), replan, window: await scheduleStatus(s) });
});

router.post('/pause', async (req, res) => {
  const { paused } = req.body || {};
  const s = await Setting.getSingleton();
  s.senderPaused = Boolean(paused);
  await s.save();
  res.json({ senderPaused: s.senderPaused });
});

router.post('/reminders/pause', async (req, res) => {
  const { paused } = req.body || {};
  const s = await Setting.getSingleton();
  s.remindersPaused = Boolean(paused);
  await s.save();
  res.json({ remindersPaused: s.remindersPaused });
});

// ---- Alarm Monitoring email (Resend only) ----------------------------------------

const RESEND_TEST_TEXT = 'This is a test from Alarm Monitoring (Genius Appointment Assistant), sent through Resend.';

// Resend's own check, plus an optional test email through Resend itself
// (never SMTP). The result is kept on Setting.resendHealth.
router.post('/test/resend', handle(async (req, res) => {
  const to = str((req.body || {}).to, 254).toLowerCase();
  if (to && !EMAIL_RE.test(to)) return validationResponse(res, [{ field: 'to', message: `"${to}" is not a valid email.` }]);
  const verify = await mailer.verifyFor('monitoring'); // never throws
  const message = scrubSecrets(verify.message);
  const s = await Setting.getSingleton();
  s.resendHealth = { ok: verify.ok, checkedAt: new Date(), message };
  await s.save();
  // not_configured is a 503 everywhere (errors.js, sync-stripe); a failed check of a configured provider is a 400.
  if (!verify.ok) {
    const configured = mailer.isConfiguredFor('monitoring');
    return res.status(configured ? 400 : 503).json({ ok: false, message, provider: 'resend', error: configured ? 'provider_check_failed' : 'not_configured' });
  }
  if (to) {
    try {
      const r = await mailer.sendEmail({
        module: 'monitoring',
        to,
        subject: 'Test email (Alarm Monitoring, Resend)',
        html: `<p>${RESEND_TEST_TEXT}</p>`,
        text: RESEND_TEST_TEXT,
      });
      return res.json({ ok: true, restricted: Boolean(verify.restricted), message, provider: 'resend', via: 'resend', messageId: (r && r.messageId) || '' });
    } catch (err) {
      return res.status(400).json({ ok: false, provider: 'resend', error: 'email_failed', message: scrubSecrets(err.message) });
    }
  }
  res.json({ ok: true, restricted: Boolean(verify.restricted), message, provider: 'resend' });
}));

// ---- Alarm Monitoring (everything under /alarm is a monitoring manager's) ---------

const SIGNING_MODES = ['remote', 'in_person', 'paper'];
// Mirrors the Setting.alarm.install schema defaults.
const INSTALL_DEFAULTS = Object.freeze({
  installerName: '',
  panelModel: 'Qolsys IQ Panel 4',
  keypads: '1 IQ Remote',
  sensors: '',
  connection: 'Wi-Fi and cellular',
  appName: 'Alarm.com app',
});
const INSTALL_FIELDS = Object.keys(INSTALL_DEFAULTS);
const ALARM_BOOLEANS = [
  'paymentRemindersEnabled',
  'autoSendInvoices',
  'sendFailedPaymentEmails',
  'requireClosedLot',
  'payLinkOnSign',
  'sendWelcomePacketOnActivation',
  'codeSheetInPortal',
  // v3 (docs/clients-portal-design.md §4.5, §7.2, §1.4)
  'setupRemindersEnabled',
  'signRemindersEnabled',
  'programCustomPanels',
];
// v3 choices: field → [allowed values, message].
const ALARM_ENUMS = Object.freeze({
  codesSource: [['homeowner', 'generated'], 'Codes are set by the homeowner (homeowner) or generated (generated).'],
  signingEmail: [['app', 'docusign'], 'Signing emails are sent by the app (app) or by DocuSign (docusign).'],
  cancelRefundPolicy: [['end_of_month', 'unused_days'], 'The refund policy is end_of_month or unused_days.'],
});
// v3 texts: field → { label, max, multiline, required, placeholders }.
// The DocuSign subject / message may use {{company}} and {{property}} (§7.3);
// DocuSign caps an email subject at 100 characters.
const DOCUSIGN_PLACEHOLDERS = Object.freeze(['company', 'property']);
const ALARM_TEXTS = Object.freeze({
  docusignSubject: { label: 'DocuSign email subject', max: 100, placeholders: true },
  docusignBlurb: { label: 'DocuSign email message', max: 2000, multiline: true, placeholders: true },
  falseAlarmFeeText: { label: 'False-alarm fee text', max: 600, required: true },
  privacyContact: { label: 'Privacy contact', max: 200 },
});
// field → [min, max, label]
const ALARM_INTS = {
  reminderDaysBefore: [1, 14, 'Reminder days before a charge'],
  maxFailedPaymentReminders: [0, 20, 'Failed-payment reminder cap'],
  paymentSetupNudgeDays: [1, 60, 'Days before the first payment-setup nudge'],
  paymentSetupNudgeRepeatDays: [1, 60, 'Days between payment-setup nudges'],
  maxPaymentSetupNudges: [0, 20, 'Payment-setup nudge cap'],
  payLinkTtlDays: [1, 90, 'Pay link validity (days)'],
  accountDigits: [3, 8, 'Account number digits'],
};
// Day 0 is the event-driven failure email itself; the worker
// (schedule.normalizeReminderDays) drops anything below 1, so refuse it here.
const REMINDER_DAYS_MIN = 1;
const REMINDER_DAYS_MAX = 60;
const REMINDER_DAYS_ENTRIES = 10;
const ACCOUNT_SEQ_MAX = 99999999;
// Numbering fields frozen once the first account number exists (field → label for messages).
const ACCOUNT_LOCK_LABELS = { accountSeq: 'account counter', accountDigits: 'number of digits', accountPrefix: 'account prefix' };

// "AK" + 84501 → "AK84501" (preview of the next number; alarmAccount.js assigns).
const accountNumberPreview = (prefix, seq, digits) => `${prefix}${String(seq).padStart(digits, '0')}`;
// padStart never truncates: the NEXT number (seq + 1) must fit in `digits`.
const fitsDigits = (seq, digits) => Number(seq) + 1 < 10 ** Number(digits);

// The reminder offsets the worker will actually run (same rule as
// schedule.normalizeReminderDays): whole days ≥ 1, unique, ascending. Lists
// saved before the minimum existed may still hold a 0.
const reminderDaysView = (days) =>
  Array.isArray(days) ? [...new Set(days.map(Number).filter((n) => Number.isInteger(n) && n >= REMINDER_DAYS_MIN))].sort((a, b) => a - b) : [1, 3, 7];

/**
 * Which package keys the agreement's signing form can offer today, or null
 * for "any configured key". The plan radios and the PDF anchors come from
 * signers.ANCHORS: ANCHORS.packageFor(n) (n = the 1-based row of the frozen
 * price table, anchor \\gpk<n>\\) places any plan, so this answers null
 * and Settings may add plans (§2.1). Never throws: a build whose signers
 * module cannot place rows (or cannot be read) offers the two original keys.
 * @returns {string[]|null}
 */
function signableKeys() {
  try {
    const { ANCHORS } = require('../services/contracts/signers');
    if (ANCHORS && typeof ANCHORS.packageFor === 'function') return null;
    return ['basic', 'smart'];
  } catch (err) {
    console.warn('[settings] could not read the signing anchors, assuming basic / smart:', err.message);
    return ['basic', 'smart'];
  }
}

/**
 * Signing capability + what is wrong with `packages` (default: the live list)
 * for it: { customPackages, signableKeys, problems } (pricing.packageSigningProblems).
 */
function signingInfo(packages = pricing.getPackages()) {
  const keys = deps.signableKeys();
  return { customPackages: keys == null, signableKeys: keys || [], problems: pricing.packageSigningProblems(packages, keys) };
}

// Alarm Monitoring email hours (alarm.sendWindows, see models/Setting.js): a
// PATCH may send any days and any of their fields; they are merged over the
// stored hours and the whole week is checked. 24-hour 'HH:MM', 00:00–23:59.
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const dayLabel = (day) => day.charAt(0).toUpperCase() + day.slice(1);
const timeProblem = (day, field) => ({ field: `sendWindows.${day}.${field}`, message: `${dayLabel(day)} ${field} must be a 24-hour time from 00:00 to 23:59 (HH:MM)` });

/**
 * Clean + validate the email hours of a PATCH /settings/alarm body and merge
 * them over `stored` (pure). Problems in the validateAlarmInput format: an
 * unknown day → 'sendWindows'; a day that is not an object →
 * 'sendWindows.<day>'; `enabled` not a boolean → 'sendWindows.<day>.enabled';
 * a start / end that is not 'HH:MM' → 'sendWindows.<day>.start' / '.end'.
 * Only a well-formed input is merged and then checked as a week, sent and
 * stored days alike: an enabled day whose start / end is not 'HH:MM' (stored
 * before this check, e.g. a blank time copied from the appointment send
 * windows) → 'sendWindows.<day>.start' / '.end' with the same message as a
 * time sent; an enabled day whose start is not before its end →
 * 'sendWindows.<day>.end' ('End must be after start'); no day enabled →
 * 'sendWindows'.
 * @param {*} input body.sendWindows
 * @param {*} stored the stored alarm.sendWindows (missing days / fields = the defaults)
 * @returns {{ value: object|null, problems: Array<{field: string, message: string}> }}
 *   value = all seven days after the merge, null when there are problems
 */
function sendWindowsInput(input, stored) {
  const problems = [];
  const sw = plain(input);
  if (!sw || typeof sw !== 'object' || Array.isArray(sw)) {
    return { value: null, problems: [{ field: 'sendWindows', message: 'Send the email hours as an object of days (monday to sunday)' }] };
  }
  const merged = Setting.fullSendWindows(stored);
  for (const [day, raw] of Object.entries(sw)) {
    if (!Setting.SEND_WINDOW_DAYS.includes(day)) {
      problems.push({ field: 'sendWindows', message: `"${day}" is not a day of the week (monday to sunday)` });
      continue;
    }
    if (raw === undefined) continue;
    const w = plain(raw);
    if (!w || typeof w !== 'object' || Array.isArray(w)) {
      problems.push({ field: `sendWindows.${day}`, message: `${dayLabel(day)} must be an object with enabled, start and end` });
      continue;
    }
    if (w.enabled !== undefined) {
      if (typeof w.enabled !== 'boolean') problems.push({ field: `sendWindows.${day}.enabled`, message: `${dayLabel(day)} on / off must be true or false` });
      else merged[day].enabled = w.enabled;
    }
    for (const field of ['start', 'end']) {
      if (w[field] === undefined) continue;
      if (typeof w[field] !== 'string' || !HHMM_RE.test(w[field])) {
        problems.push(timeProblem(day, field));
      } else {
        merged[day][field] = w[field];
      }
    }
  }
  if (problems.length) return { value: null, problems };
  // The week as it would be stored. An enabled day needs two valid times,
  // whether they were sent or stored: the worker would treat an enabled day
  // whose time does not parse as open all day (sendWindow.isWithinSendWindow).
  // A day that stays off may keep any times; they are checked when it is
  // switched on.
  for (const day of Setting.SEND_WINDOW_DAYS) {
    const w = merged[day]; // fullSendWindows: start / end are strings
    if (!w.enabled) continue;
    const bad = ['start', 'end'].filter((field) => !HHMM_RE.test(w[field]));
    for (const field of bad) problems.push(timeProblem(day, field));
    if (!bad.length && parseHM(w.start) >= parseHM(w.end)) problems.push({ field: `sendWindows.${day}.end`, message: 'End must be after start' });
  }
  if (!Setting.SEND_WINDOW_DAYS.some((day) => merged[day].enabled)) {
    problems.push({ field: 'sendWindows', message: 'Turn on at least one day for Alarm Monitoring emails' });
  }
  return problems.length ? { value: null, problems } : { value: merged, problems };
}

/**
 * Clean + validate a PATCH /settings/alarm body (pure). Unknown fields are
 * ignored; `patch` holds only the fields present and valid. The email hours
 * (`sendWindows`, sendWindowsInput) are merged over `opts.sendWindows`, the
 * stored hours (the defaults when absent): `patch.sendWindows` is the whole
 * week to store.
 * @param {object} body
 * @param {{sendWindows?: object}} [opts]
 * @returns {{ patch: object, problems: Array<{field: string, message: string}> }}
 */
function validateAlarmInput(body, { sendWindows: storedSendWindows } = {}) {
  const problems = [];
  const patch = {};
  const b = plain(body);
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { patch, problems: [{ field: 'body', message: 'Send the settings as an object' }] };

  for (const [field, [min, max, label]] of Object.entries(ALARM_INTS)) {
    if (b[field] == null || b[field] === '') continue;
    const n = Number(b[field]);
    if (!Number.isInteger(n) || n < min || n > max) problems.push({ field, message: `${label} must be a whole number from ${min} to ${max}.` });
    else patch[field] = n;
  }
  for (const field of ALARM_BOOLEANS) {
    if (b[field] == null) continue;
    const v = b[field];
    if (typeof v === 'boolean') patch[field] = v;
    else if (v === 'true' || v === 1 || v === '1') patch[field] = true;
    else if (v === 'false' || v === 0 || v === '0') patch[field] = false;
    else problems.push({ field, message: `${field} must be true or false.` });
  }
  if (b.contractsCcEmail != null) {
    const email = str(b.contractsCcEmail, 254).toLowerCase();
    if (email && !EMAIL_RE.test(email)) problems.push({ field: 'contractsCcEmail', message: `"${email}" is not a valid email.` });
    else patch.contractsCcEmail = email;
  }
  if (b.defaultSigningMode != null) {
    if (!SIGNING_MODES.includes(b.defaultSigningMode)) problems.push({ field: 'defaultSigningMode', message: 'Signing mode must be remote, in_person or paper.' });
    else patch.defaultSigningMode = b.defaultSigningMode;
  }
  if (b.termsVersion != null) {
    const v = str(b.termsVersion, 40);
    if (!v) problems.push({ field: 'termsVersion', message: 'Terms version is required (e.g. 2026-11).' });
    else patch.termsVersion = v;
  }
  if (b.failedPaymentReminderDays != null) {
    const raw = Array.isArray(b.failedPaymentReminderDays)
      ? b.failedPaymentReminderDays
      : typeof b.failedPaymentReminderDays === 'string'
        ? b.failedPaymentReminderDays.split(/[,\s]+/).filter(Boolean)
        : null;
    if (!raw) problems.push({ field: 'failedPaymentReminderDays', message: 'Failed-payment reminder days must be a list of whole numbers.' });
    else {
      const nums = raw.map((x) => Number(x));
      if (nums.some((n) => !Number.isInteger(n) || n < REMINDER_DAYS_MIN || n > REMINDER_DAYS_MAX)) {
        problems.push({
          field: 'failedPaymentReminderDays',
          message: `Each failed-payment reminder day must be a whole number from ${REMINDER_DAYS_MIN} to ${REMINDER_DAYS_MAX} (the failure email itself goes out on day 0).`,
        });
      } else {
        const days = [...new Set(nums)].sort((x, y) => x - y);
        if (days.length > REMINDER_DAYS_ENTRIES) problems.push({ field: 'failedPaymentReminderDays', message: `At most ${REMINDER_DAYS_ENTRIES} failed-payment reminder days.` });
        else patch.failedPaymentReminderDays = days;
      }
    }
  }
  if (b.accountPrefix != null) {
    const v = str(b.accountPrefix, 12).toUpperCase();
    if (!/^[A-Z0-9]{1,6}$/.test(v)) problems.push({ field: 'accountPrefix', message: 'Account prefix must be 1–6 letters or digits (e.g. AK).' });
    else patch.accountPrefix = v;
  }
  if (b.accountSeq != null && b.accountSeq !== '') {
    const n = Number(b.accountSeq);
    if (!Number.isInteger(n) || n < 0 || n > ACCOUNT_SEQ_MAX) problems.push({ field: 'accountSeq', message: `Account counter must be a whole number from 0 to ${ACCOUNT_SEQ_MAX}.` });
    else patch.accountSeq = n;
  }
  if (b.install != null) {
    const inst = plain(b.install);
    if (!inst || typeof inst !== 'object' || Array.isArray(inst)) problems.push({ field: 'install', message: 'install must be an object.' });
    else {
      const out = {};
      for (const k of INSTALL_FIELDS) {
        if (inst[k] === undefined) continue;
        if (inst[k] !== null && typeof inst[k] !== 'string' && typeof inst[k] !== 'number') {
          problems.push({ field: `install.${k}`, message: `${k} must be text.` });
          continue;
        }
        const v = inst[k] == null ? '' : String(inst[k]);
        if (v.trim().length > 120) problems.push({ field: `install.${k}`, message: `${k} must be at most 120 characters.` });
        else out[k] = str(v, 120);
      }
      if (Object.keys(out).length) patch.install = out;
    }
  }
  for (const [field, [allowed, message]] of Object.entries(ALARM_ENUMS)) {
    if (b[field] == null || b[field] === '') continue;
    if (!allowed.includes(b[field])) problems.push({ field, message });
    else patch[field] = b[field];
  }
  for (const [field, spec] of Object.entries(ALARM_TEXTS)) {
    if (b[field] === undefined) continue;
    const r = alarmText(b[field], spec);
    if (r.problem) problems.push({ field, message: r.problem });
    else patch[field] = r.value;
  }
  if (b.offerDefaults != null) {
    const r = offerDefaultsInput(b.offerDefaults);
    if (r.problem) problems.push({ field: 'offerDefaults', message: r.problem });
    else patch.offerDefaults = r.value;
  }
  if (b.numberPrefix != null) {
    const v = str(b.numberPrefix, 20).toUpperCase();
    if (!NUMBER_PREFIX_RE.test(v)) {
      problems.push({ field: 'numberPrefix', message: 'Contract number prefix: a letter, then up to 7 letters or digits (e.g. GA).' });
    } else patch.numberPrefix = v;
  }
  if (b.sendWindows != null) {
    const hours = sendWindowsInput(b.sendWindows, storedSendWindows);
    if (hours.problems.length) problems.push(...hours.problems);
    else patch.sendWindows = hours.value;
  }
  if (patch.accountSeq != null && patch.accountDigits != null && !fitsDigits(patch.accountSeq, patch.accountDigits)) {
    problems.push({ field: 'accountDigits', message: `The next account number (${patch.accountSeq + 1}) does not fit in ${patch.accountDigits} digits.` });
    delete patch.accountDigits;
    delete patch.accountSeq;
  }
  return { patch, problems };
}

// Same rule as AlarmContract.NUMBER_PREFIX_RE (models/AlarmContract.js):
// new contract numbers only, a stored number is never rewritten.
const NUMBER_PREFIX_RE = /^[A-Z][A-Z0-9]{0,7}$/;

/**
 * One v3 text setting (pure): must be text; one line unless `multiline`
 * (line breaks kept, \r\n → \n); at most `max` characters; not blank when
 * `required`; only the DocuSign placeholders when `placeholders`.
 * @returns {{value?: string, problem?: string}}
 */
function alarmText(raw, { label, max, multiline = false, required = false, placeholders = false }) {
  if (raw !== null && typeof raw !== 'string') return { problem: `${label} must be text.` };
  const v = multiline ? String(raw || '').replace(/\r\n?/g, '\n').trim() : String(raw || '').replace(/[\r\n\t]+/g, ' ').trim();
  if (required && !v) return { problem: `${label} is required.` };
  if (v.length > max) return { problem: `${label} must be at most ${max} characters.` };
  if (placeholders) {
    const unknown = [...v.matchAll(/\{\{\s*([^{}]*?)\s*\}\}/g)].map((m) => m[1]).filter((n) => !DOCUSIGN_PLACEHOLDERS.includes(n));
    if (unknown.length) return { problem: `${label}: unknown placeholder {{${unknown[0]}}}. Use {{company}} or {{property}}.` };
  }
  return { value: v };
}

/**
 * Settings → offerDefaults (§2.2, pure): the catalog plans pre-ticked in the
 * send dialog. Enabled catalog keys only, at most MAX_OFFER_ROWS, duplicates
 * dropped; [] = every enabled plan.
 * @returns {{value?: string[], problem?: string}}
 */
function offerDefaultsInput(raw) {
  if (!Array.isArray(raw) || raw.some((k) => typeof k !== 'string')) return { problem: 'Default plans must be a list of plan keys.' };
  const keys = [...new Set(raw.map((k) => k.trim()).filter(Boolean))];
  const enabled = new Set(pricing.getPackages({ includeDisabled: false }).map((p) => p.key));
  const unknown = keys.filter((k) => !enabled.has(k));
  if (unknown.length) return { problem: `Not an enabled plan: ${unknown.join(', ')}.` };
  if (keys.length > MAX_OFFER_ROWS) return { problem: `Pre-tick at most ${MAX_OFFER_ROWS} plans.` };
  return { value: keys };
}

// ---- Agreement & legal (docs/clients-portal-design.md §8.1) ------------------------

// The terms version of the new agreement: contracts sent after it is
// published carry it with legalRules = 2 (the send snapshots both).
const AGREEMENT_TERMS_VERSION = '2026-12';
// What the agreement prints about the company (brand values as printed,
// defaults included) → label. alarm.privacyContact is checked with them.
const LEGAL_BRAND_FIELDS = Object.freeze({
  legalName: 'Legal name',
  address: 'Business address',
  phone: 'Phone',
  email: 'Email',
  monitoringCentreName: 'Monitoring centre name',
  monitoringCentrePhone: 'Monitoring centre phone',
});
const LEGAL_LABELS = Object.freeze({ ...LEGAL_BRAND_FIELDS, privacyContact: 'Privacy contact', legalDetailsConfirmed: 'These details are correct' });

// The monitoring centre's listing (R6-08): optional, one line, printed by the
// agreement only when set ("The monitoring centre is …"). branding.js does
// not carry it, so it is read, checked and shown here.
const CERTIFICATION_FIELD = 'monitoringCentreCertification';
const CERTIFICATION_MAX = 200;
const { cleanCertification } = require('../services/contracts/templateDefaults');
const certificationOf = (s) => cleanCertification(((plain(s && s.alarm) || {}).brand || {})[CERTIFICATION_FIELD]);

// PATCH body → { value } (cleaned), { problem }, or {} when not sent.
function certificationInput(body) {
  if (!body || typeof body !== 'object' || !Object.prototype.hasOwnProperty.call(body, CERTIFICATION_FIELD)) return {};
  const v = body[CERTIFICATION_FIELD];
  if (v == null) return { value: '' };
  if (typeof v !== 'string') return { problem: { field: CERTIFICATION_FIELD, message: `${CERTIFICATION_FIELD} must be text` } };
  if (v.replace(/[\r\n\t]+/g, ' ').trim().length > CERTIFICATION_MAX) {
    return { problem: { field: CERTIFICATION_FIELD, message: `${CERTIFICATION_FIELD} must be at most ${CERTIFICATION_MAX} characters` } };
  }
  return { value: cleanCertification(v) };
}

/**
 * The legal details the new agreement needs (pure; exported for tests).
 * `missing` lists the blank fields (brand values as printed and
 * alarm.privacyContact); `confirmed` = "These details are correct" was
 * ticked (cleared whenever one of them changes); `canPublish` = both.
 * @param {object} s Setting (document or plain)
 * @returns {{missing: string[], labels: string[], confirmed: boolean, confirmedAt: Date|null, confirmedBy: string, canPublish: boolean}}
 */
function legalDetailsStatus(s) {
  const brand = branding.brandFor(s);
  const a = plain(s && s.alarm) || {};
  const missing = Object.keys(LEGAL_BRAND_FIELDS).filter((k) => !str(brand[k], 300));
  if (!str(a.privacyContact, 300)) missing.push('privacyContact');
  const confirmed = Boolean(a.legalDetailsConfirmedAt);
  return {
    missing,
    labels: missing.map((k) => LEGAL_LABELS[k]),
    confirmed,
    confirmedAt: a.legalDetailsConfirmedAt || null,
    confirmedBy: a.legalDetailsConfirmedBy || '',
    canPublish: missing.length === 0 && confirmed,
  };
}

// The 409 publish / confirm answer: every field still needed, the
// confirmation included.
function brandIncomplete(res, legal, { needConfirmation = true } = {}) {
  const fields = [...legal.missing, ...(needConfirmation && !legal.confirmed ? ['legalDetailsConfirmed'] : [])];
  return res.status(409).json({
    error: 'brand_incomplete',
    message: `Complete the company's legal details first: ${fields.map((k) => LEGAL_LABELS[k]).join(', ')}.`,
    fields,
  });
}

// Who emails the signing links (§7.1): 'app' only while Alarm Monitoring
// email (Resend) is configured, otherwise DocuSign does.
function signingEmailView(a) {
  const chosen = a && a.signingEmail === 'docusign' ? 'docusign' : 'app';
  const emailReady = mailer.isConfiguredFor('monitoring');
  const effective = chosen === 'app' && emailReady ? 'app' : 'docusign';
  return {
    signingEmail: chosen,
    signingEmailEffective: effective,
    signingEmailNote: chosen === 'app' && !emailReady ? 'Alarm Monitoring email (Resend) is not configured, so DocuSign emails the signing links.' : '',
  };
}

// The contract number prefix and the next number, as the next contract gets it.
function contractNumbering(a) {
  const AlarmContract = require('../models/AlarmContract');
  const prefix = AlarmContract.normalizeNumberPrefix(a.numberPrefix);
  return { numberPrefix: prefix, nextContractNumber: AlarmContract.formatNumber((Number(a.contractSeq) || 0) + 1, new Date(), prefix) };
}

const approvalView = (v) => {
  const x = plain(v) || {};
  return {
    published: Boolean(x.publishedAt),
    termsVersion: x.termsVersion || '',
    publishedAt: x.publishedAt || null,
    publishedBy: x.publishedBy || '',
    lawyerReviewed: Boolean(x.lawyerReviewed),
    reviewedOn: x.reviewedOn || null,
    note: x.note || '',
  };
};

const pollView = (v) => {
  const x = plain(v) || {};
  return {
    lastRunAt: x.lastRunAt || null,
    lastOkAt: x.lastOkAt || null,
    lastError: x.lastError || '',
    lastErrorAt: x.lastErrorAt || null,
    checked: Number(x.checked) || 0,
    changed: Number(x.changed) || 0,
  };
};

// Configured packages with today's quote and the Stripe linkage, in display
// order. Includes disabled ones (flagged) so Settings can re-enable them; the
// send dialog / portal should offer only `enabled` rows.
function packageRows() {
  return pricing.getPackages().map((p) => {
    const q = pricing.quote(p.key);
    return {
      package: p.key,
      key: p.key,
      label: p.label,
      desc: p.desc,
      unitCents: p.unitCents,
      taxCents: q.taxCents,
      totalCents: q.totalCents,
      taxBps: q.taxBps,
      taxLabel: q.taxLabel,
      currency: q.currency,
      lookupKey: p.lookupKey,
      stripePriceId: p.stripePriceId,
      enabled: p.enabled,
      features: p.features,
    };
  });
}

/**
 * Where Alarm Monitoring's internal alerts go (emails.adminAlertRecipient):
 * the contracts inbox, else the business owner's email from the Genius
 * Appointments settings. That fallback belongs to the other module, which
 * monitoring users cannot open: it is named and shown masked ("g***@x.com"),
 * enough to recognise the mailbox and to know that setting contractsCcEmail
 * takes the alerts back into this module, without handing the address over.
 * @returns {{source: 'contracts_inbox'|'owner'|'none', address: string}}
 */
function alertEmailView(s) {
  const r = adminAlertRecipient(s);
  return { source: r.source, address: r.source === 'owner' ? maskEmail(r.address) : r.address };
}

// The editable alarm settings + branding + the configured price table.
// `logoVersion` (sha prefix of the uploaded logo) busts the browser cache.
function alarmView(s, { logoVersion = '' } = {}) {
  const a = plain(s && s.alarm) || {};
  const brand = branding.brandFor(s);
  const tax = pricing.getTax();
  const cfg = pricing.getConfig();
  const prefix = a.accountPrefix || 'AK';
  const digits = a.accountDigits ?? 5;
  const seq = a.accountSeq ?? 84500;
  const L = pricing.LIMITS;
  const signing = signingInfo();
  return {
    paymentRemindersEnabled: a.paymentRemindersEnabled !== false,
    reminderDaysBefore: a.reminderDaysBefore ?? 3,
    autoSendInvoices: a.autoSendInvoices !== false,
    sendFailedPaymentEmails: a.sendFailedPaymentEmails !== false,
    contractsCcEmail: a.contractsCcEmail || '',
    // Read-only: where internal alerts go right now (alertEmailView).
    alertEmail: alertEmailView(s),
    defaultSigningMode: a.defaultSigningMode || 'remote',
    termsVersion: a.termsVersion || '',
    lastDocusignPollAt: a.lastDocusignPollAt || null,
    lastStripeReconcileAt: a.lastStripeReconcileAt || null,
    hstRegistrationNumber: env.hst.registrationNumber || '',
    // v2
    requireClosedLot: a.requireClosedLot === true,
    failedPaymentReminderDays: reminderDaysView(a.failedPaymentReminderDays),
    maxFailedPaymentReminders: a.maxFailedPaymentReminders ?? 3,
    paymentSetupNudgeDays: a.paymentSetupNudgeDays ?? 3,
    paymentSetupNudgeRepeatDays: a.paymentSetupNudgeRepeatDays ?? 4,
    maxPaymentSetupNudges: a.maxPaymentSetupNudges ?? 3,
    // The email hours of the scheduled payment emails (payment reminder
    // worker): seven days, a missing day or field shown with its default.
    sendWindows: Setting.fullSendWindows(a.sendWindows),
    payLinkOnSign: a.payLinkOnSign !== false,
    payLinkTtlDays: a.payLinkTtlDays ?? 14,
    sendWelcomePacketOnActivation: a.sendWelcomePacketOnActivation !== false,
    codeSheetInPortal: a.codeSheetInPortal === true,
    accountPrefix: prefix,
    accountDigits: digits,
    accountSeq: seq,
    // Read-only preview: the number the next contract will get.
    nextAccountNumber: accountNumberPreview(prefix, seq + 1, digits),
    install: { ...INSTALL_DEFAULTS, ...(plain(a.install) || {}) },
    brand: { ...brand, [CERTIFICATION_FIELD]: certificationOf(s) },
    brandDefaults: { ...branding.DEFAULT_BRAND, [CERTIFICATION_FIELD]: '' },
    logoUrl: branding.logoUrl({ version: logoVersion }),
    logoCustom: Boolean(brand.logoAsset),
    packages: packageRows(),
    tax: { taxBps: tax.taxBps, taxLabel: tax.taxLabel, rate: pricing.formatTaxRate(tax.taxBps) },
    currency: pricing.getCurrency(),
    pricingSource: cfg.source,
    pricingLimits: { maxPackages: L.maxPackages, unitMin: L.unitMin, unitMax: L.unitMax, labelMax: L.labelMax, descMax: L.descMax, featuresMax: L.featuresMax, taxBpsMax: L.taxBpsMax },
    pricingUpdatedAt: a.pricingUpdatedAt || null,
    pricingUpdatedBy: a.pricingUpdatedBy || '',
    lastStripeCatalogSyncAt: a.lastStripeCatalogSyncAt || null,
    stripeTaxRateSet: Boolean(env.stripe.taxRateId),
    // What the agreement's signing form can offer (the Packages form hides
    // "add" / "disable" for the fixed keys while customPackages is false).
    signing: { customPackages: signing.customPackages, signableKeys: signing.signableKeys },
    // Live configuration problems the admin should see (e.g. a stored package
    // list the signing form cannot offer).
    warnings: signing.problems.map((p) => p.message),
    // v3 (docs/clients-portal-design.md): monitoring setup (§4), signing
    // emails (§7.1–7.3; the effective mode is what a send uses now),
    // plans pre-ticked (§2.2, only plans still enabled), cancel policy (§3.3),
    // agreement & legal (§8.1), DocuSign checks (§9).
    codesSource: a.codesSource === 'generated' ? 'generated' : 'homeowner',
    setupRemindersEnabled: a.setupRemindersEnabled !== false,
    programCustomPanels: a.programCustomPanels === true,
    ...signingEmailView(a),
    signRemindersEnabled: a.signRemindersEnabled !== false,
    docusignSubject: a.docusignSubject || '',
    docusignBlurb: a.docusignBlurb || '',
    offerDefaults: (Array.isArray(a.offerDefaults) ? a.offerDefaults : []).filter((k) => pricing.getPackages({ includeDisabled: false }).some((p) => p.key === k)),
    cancelRefundPolicy: a.cancelRefundPolicy === 'unused_days' ? 'unused_days' : 'end_of_month',
    falseAlarmFeeText: a.falseAlarmFeeText || '',
    privacyContact: a.privacyContact || '',
    ...contractNumbering(a),
    agreementApproval: approvalView(a.agreementApproval),
    agreementTermsVersion: AGREEMENT_TERMS_VERSION,
    legal: legalDetailsStatus(s),
    docusignPoll: pollView(a.docusignPoll),
  };
}

async function logoVersion() {
  try {
    const row = await BrandAsset.findOne({ key: branding.LOGO_ASSET_KEY }).select('sha256').lean();
    return row && row.sha256 ? row.sha256.slice(0, 12) : '';
  } catch {
    return '';
  }
}

async function alarmViewWithLogo(s) {
  return alarmView(s, { logoVersion: await logoVersion() });
}

// Catalog package keys that contracts still use and that are missing from
// `keepKeys`: the plan a contract is on (any status: its document validates
// against the catalog), and the catalog plans an open draft or a sent
// agreement still offers (the client may yet pick one, and checkout needs the
// plan configured). Removing one of those would break that contract; switching
// it off breaks nothing. A custom plan (c_ key, offer.CUSTOM_KEY_RE) lives in
// its contract's own offer and price table and never has a Settings entry, so
// it is never "in use" here: counting it would block every later save of the
// catalog (and of the tax rate) for good.
async function packagesInUse(keepKeys) {
  try {
    const AlarmContract = require('../models/AlarmContract');
    const keep = new Set(keepKeys.map(String));
    const open = { status: { $in: ['draft', 'sent'] } };
    const lists = await Promise.all([
      AlarmContract.distinct('package', { package: { $nin: [...keepKeys, null, ''] } }),
      AlarmContract.distinct('offer.key', { ...open, offer: { $elemMatch: { source: 'catalog', key: { $nin: [...keepKeys, null, ''] } } } }),
      // A draft's table is re-frozen at send, so only a sent agreement's counts.
      AlarmContract.distinct('priceTable.package', { status: 'sent' }),
    ]);
    const used = new Set();
    for (const list of lists) {
      for (const k of list || []) {
        const key = k == null ? '' : String(k);
        if (key && !keep.has(key) && !isCustomKey(key)) used.add(key);
      }
    }
    return [...used].sort();
  } catch (err) {
    console.warn('[settings] could not check which packages are in use:', err.message);
    return [];
  }
}

// The agreements a new tax rate `toBps` would break, by number: a sent
// agreement prints each plan with the tax at the rate of its send and its
// client signs that price, and a signed one waiting for payment is charged
// exactly the price it shows (the checkout refuses any other rate,
// billing.checkoutPriceMode, and alerts the admin). Live subscriptions keep
// the Stripe tax rate they started with, and a draft is priced again when it
// is sent, so neither blocks the change. Legacy rows without a price
// (unitCents null) are charged at today's rate and never count. Fails open
// (logged), like packagesInUse.
// → { sent: string[], awaitingPayment: string[] }
async function agreementsShowingOtherTax(toBps) {
  try {
    const AlarmContract = require('../models/AlarmContract');
    const other = { $ne: toBps };
    const [sent, awaitingPayment] = await Promise.all([
      AlarmContract.distinct('number', { status: 'sent', priceTable: { $elemMatch: { unitCents: { $gt: 0 }, taxBps: other } } }),
      AlarmContract.distinct('number', {
        status: 'awaiting_payment',
        'pricing.unitCents': { $gt: 0 },
        'pricing.taxBps': other,
        'billing.subscriptionId': { $in: [null, ''] },
      }),
    ]);
    const clean = (list) => [...new Set((list || []).map((n) => String(n == null ? '' : n)).filter(Boolean))].sort();
    return { sent: clean(sent), awaitingPayment: clean(awaitingPayment) };
  } catch (err) {
    console.warn('[settings] could not check which agreements show the tax rate:', err.message);
    return { sent: [], awaitingPayment: [] };
  }
}

// "NW-2026-00011, NW-2026-00013 and 4 more" (at most five numbers).
function agreementList(numbers) {
  const shown = numbers.slice(0, 5);
  const more = numbers.length - shown.length;
  if (more > 0) return `${shown.join(', ')} and ${more} more`;
  return shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}` : shown[0] || '';
}

// The refusal when a tax change would break open agreements (pure).
function taxChangeRefusal(fromBps, toBps, held) {
  const from = pricing.formatTaxRate(fromBps);
  const to = pricing.formatTaxRate(toBps);
  const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const parts = [];
  if (held.sent.length) parts.push(count(held.sent.length, 'sent agreement waiting for signature', 'sent agreements waiting for signature'));
  if (held.awaitingPayment.length) parts.push(count(held.awaitingPayment.length, 'signed agreement waiting for payment', 'signed agreements waiting for payment'));
  const numbers = [...held.sent, ...held.awaitingPayment];
  const one = numbers.length === 1;
  return {
    error: 'invalid_state',
    field: 'taxBps',
    message:
      `The tax rate cannot change from ${from} to ${to} yet: ${parts.join(' and ')} ${one ? 'shows' : 'show'} ${from} (${agreementList(numbers)}), ` +
      `and ${one ? 'that client' : 'their clients'} could not pay at ${to}. Change the rate after ${one ? 'it is' : 'they are'} paid, or cancel ${one ? 'it' : 'them'} first.`,
    agreements: numbers,
    taxBps: { from: fromBps, to: toBps },
  };
}

// Has any contract got a monitoring account number yet? Fails closed (true)
// when the check itself fails, so numbering is never changed blindly.
async function accountNumbersAssigned() {
  try {
    const AlarmContract = require('../models/AlarmContract');
    return Boolean(await AlarmContract.exists({ 'alarm.accountNumber': { $nin: ['', null] } }));
  } catch (err) {
    console.warn('[settings] could not check assigned account numbers:', err.message);
    return true;
  }
}

router.patch('/alarm', handle(async (req, res) => {
  const s = await Setting.getSingleton();
  // Email hours sent for some days / fields are merged over the stored ones.
  const { patch, problems } = validateAlarmInput(req.body || {}, { sendWindows: s.alarm && s.alarm.sendWindows });
  if (problems.length) return validationResponse(res, problems);
  s.alarm = s.alarm || {};
  // Prefix, digits and counter are frozen once the first number exists:
  // AK84501 followed by AP0084502 would break the sequence the monitoring
  // centre keys on. Re-sending the current values is not a change.
  const current = { accountSeq: s.alarm.accountSeq ?? 84500, accountDigits: s.alarm.accountDigits ?? 5, accountPrefix: s.alarm.accountPrefix || 'AK' };
  const numbering = Object.keys(ACCOUNT_LOCK_LABELS).filter((k) => patch[k] != null && patch[k] !== current[k]);
  if (numbering.length) {
    const seq = patch.accountSeq ?? current.accountSeq;
    const digits = patch.accountDigits ?? current.accountDigits;
    if (!fitsDigits(seq, digits)) {
      const field = patch.accountDigits != null ? 'accountDigits' : 'accountSeq';
      return validationResponse(res, [{ field, message: `The next account number (${seq + 1}) does not fit in ${digits} digits.` }]);
    }
    if (await accountNumbersAssigned()) {
      const field = numbering[0];
      return res.status(409).json({
        error: 'invalid_state',
        field,
        message: `Account numbers have already been assigned; the ${ACCOUNT_LOCK_LABELS[field]} can no longer be changed.`,
      });
    }
  }
  // The agreement prints the privacy contact: a change needs a new
  // "These details are correct" before publishing (§8.1).
  if (patch.privacyContact !== undefined && patch.privacyContact !== (s.alarm.privacyContact || '')) clearLegalConfirmation(s);
  for (const [k, v] of Object.entries(patch)) {
    if (k === 'install') {
      s.alarm.install = s.alarm.install || {};
      for (const [f, fv] of Object.entries(v)) s.alarm.install[f] = fv;
    } else {
      s.alarm[k] = v;
    }
  }
  await s.save();
  console.log(`[settings] alarm settings changed by ${who(req) || 'admin'}: ${Object.keys(patch).join(', ') || 'nothing'}`);
  res.json(await alarmViewWithLogo(s));
}));

// One-click switches (also on the Contracts page header).
const ALARM_TOGGLES = {
  reminders: 'paymentRemindersEnabled',
  'auto-invoices': 'autoSendInvoices',
  'failed-payment-emails': 'sendFailedPaymentEmails',
};
for (const [path, field] of Object.entries(ALARM_TOGGLES)) {
  router.post(`/alarm/${path}`, async (req, res) => {
    const { enabled } = req.body || {};
    const s = await Setting.getSingleton();
    s.alarm = s.alarm || {};
    s.alarm[field] = Boolean(enabled);
    await s.save();
    res.json(await alarmViewWithLogo(s));
  });
}

// ---- Agreement & legal (§8.1) ------------------------------------------------

function clearLegalConfirmation(s) {
  if (!s.alarm.legalDetailsConfirmedAt) return;
  s.alarm.legalDetailsConfirmedAt = null;
  s.alarm.legalDetailsConfirmedBy = '';
}

// "These details are correct": {confirmed: true} records who confirmed the
// company's legal details (all of them filled in, else 409 brand_incomplete
// {fields}); {confirmed: false} withdraws it. → the alarm view.
router.post('/alarm/legal/confirm', handle(async (req, res) => {
  const b = req.body || {};
  if (typeof b.confirmed !== 'boolean') return validationResponse(res, [{ field: 'confirmed', message: 'confirmed must be true or false.' }]);
  const s = await Setting.getSingleton();
  s.alarm = s.alarm || {};
  if (b.confirmed) {
    const legal = legalDetailsStatus(s);
    if (legal.missing.length) return brandIncomplete(res, legal, { needConfirmation: false });
    s.alarm.legalDetailsConfirmedAt = new Date();
    s.alarm.legalDetailsConfirmedBy = who(req);
  } else {
    clearLegalConfirmation(s);
  }
  await s.save();
  console.log(`[settings] legal details ${b.confirmed ? 'confirmed' : 'unconfirmed'} by ${who(req) || 'admin'}`);
  res.json(await alarmViewWithLogo(s));
}));

/**
 * The lawyer review record of a publish body (pure; exported for tests):
 * {lawyerReviewed: boolean, reviewedOn: 'YYYY-MM-DD' | null (not in the
 * future), note: ≤ 1000}.
 * @returns {{value: {lawyerReviewed: boolean, reviewedOn: Date|null, note: string}, problems: Array<{field: string, message: string}>}}
 */
function approvalInput(body, now = new Date()) {
  const b = plain(body) || {};
  const problems = [];
  const value = { lawyerReviewed: false, reviewedOn: null, note: '' };
  if (b.lawyerReviewed != null && typeof b.lawyerReviewed !== 'boolean') problems.push({ field: 'lawyerReviewed', message: 'lawyerReviewed must be true or false.' });
  else value.lawyerReviewed = b.lawyerReviewed === true;
  if (b.reviewedOn != null && b.reviewedOn !== '') {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(b.reviewedOn));
    const d = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12)) : null;
    if (!d || d.getUTCMonth() !== Number(m[2]) - 1) problems.push({ field: 'reviewedOn', message: 'The review date must be a date (YYYY-MM-DD).' });
    else if (d.getTime() > now.getTime() + 24 * 60 * 60 * 1000) problems.push({ field: 'reviewedOn', message: 'The review date cannot be in the future.' });
    else value.reviewedOn = d;
  }
  if (b.note != null) {
    if (typeof b.note !== 'string') problems.push({ field: 'note', message: 'The note must be text.' });
    else if (b.note.trim().length > 1000) problems.push({ field: 'note', message: 'The note must be at most 1000 characters.' });
    else value.note = b.note.trim();
  }
  return { value, problems };
}

// Publish the new agreement (§8.1): needs every legal detail and the
// confirmation (409 brand_incomplete {fields}), then the document templates
// switch to the new agreement (templates.publishNewAgreement; 501 not_ready
// while that module does not provide it) and agreementApproval {termsVersion,
// publishedAt, publishedBy, lawyerReviewed, reviewedOn, note} is stored.
// Contracts sent from then on carry termsVersion 2026-12 and legalRules 2.
// Once published, the same call only updates the review record (never
// re-installs the agreement over later edits). → the alarm view.
router.post('/alarm/agreement/publish', handle(async (req, res) => {
  const { value: review, problems } = approvalInput(req.body || {});
  if (problems.length) return validationResponse(res, problems);
  const s = await Setting.getSingleton();
  s.alarm = s.alarm || {};
  const current = approvalView(s.alarm.agreementApproval);
  if (current.published) {
    s.alarm.agreementApproval = { termsVersion: current.termsVersion, publishedAt: current.publishedAt, publishedBy: current.publishedBy, ...review };
    await s.save();
    console.log(`[settings] agreement review record updated by ${who(req) || 'admin'}`);
    return res.json(await alarmViewWithLogo(s));
  }
  const legal = legalDetailsStatus(s);
  if (!legal.canPublish) return brandIncomplete(res, legal);
  const templates = deps.templates();
  if (!templates || typeof templates.publishNewAgreement !== 'function') {
    return res.status(501).json({ error: 'not_ready', message: 'Publishing the new agreement is not available in this version yet.' });
  }
  const result = await templates.publishNewAgreement({ by: who(req) });
  const termsVersion = result && typeof result.termsVersion === 'string' && result.termsVersion ? result.termsVersion : AGREEMENT_TERMS_VERSION;
  s.alarm.agreementApproval = { termsVersion, publishedAt: new Date(), publishedBy: who(req), ...review };
  s.alarm.termsVersion = termsVersion;
  await s.save();
  console.log(`[settings] new agreement ${termsVersion} published by ${who(req) || 'admin'}${review.lawyerReviewed ? ' (lawyer reviewed)' : ''}`);
  res.json(await alarmViewWithLogo(s));
}));

// ---- Branding ---------------------------------------------------------------

router.patch('/alarm/brand', handle(async (req, res) => {
  const { brand, problems } = branding.validateBrandInput(req.body || {});
  const cert = certificationInput(req.body);
  if (cert.problem) problems.push(cert.problem);
  if (problems.length) return validationResponse(res, problems);
  if (cert.value !== undefined) brand[CERTIFICATION_FIELD] = cert.value;
  if (!Object.keys(brand).length) return validationResponse(res, [{ field: 'brand', message: 'No brand fields to update.' }]);
  // A new phone without explicit digits: store the dialable digits too, so
  // tel: links and the PDFs never fall back to the default number.
  if (brand.phone !== undefined && brand.phoneDigits === undefined) brand.phoneDigits = branding.phoneDigitsFrom(brand.phone);
  const s = await Setting.getSingleton();
  s.alarm = s.alarm || {};
  s.alarm.brand = s.alarm.brand || {};
  // A legal detail the agreement prints changed: confirm them again (§8.1).
  const printedBefore = { ...branding.brandFor(s), [CERTIFICATION_FIELD]: certificationOf(s) };
  for (const [k, v] of Object.entries(brand)) s.alarm.brand[k] = v;
  const printedAfter = { ...branding.brandFor(s), [CERTIFICATION_FIELD]: certificationOf(s) };
  if ([...Object.keys(LEGAL_BRAND_FIELDS), CERTIFICATION_FIELD].some((k) => printedBefore[k] !== printedAfter[k])) clearLegalConfirmation(s);
  await s.save();
  console.log(`[settings] brand changed by ${who(req) || 'admin'}: ${Object.keys(brand).join(', ')}`);
  res.json(await alarmViewWithLogo(s));
}));

const LOGO_MAX_BYTES = BrandAsset.MAX_BYTES; // 2 MB
const logoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: LOGO_MAX_BYTES, files: 1 } });
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const LOGO_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/svg+xml': 'svg' };

// multer errors → our JSON shape (413 for the size cap).
function uploadLogo(req, res, next) {
  logoUpload.single('file')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'document_too_large', field: 'file', message: 'The logo must be 2 MB or smaller.' });
    return res.status(400).json({ error: 'invalid_document', field: 'file', message: err.message || 'Upload failed.' });
  });
}

/** Content type from the bytes, never from the client: png / jpeg by magic, svg by its root element. */
function sniffImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf.subarray(0, 8).equals(PNG_MAGIC)) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  const head = buf.subarray(0, 4096).toString('utf8').replace(/^﻿/, '').trim();
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE[^>]*>\s*)?<svg[\s>]/i.test(head)) return 'image/svg+xml';
  return null;
}

/** An SVG served from our origin must be inert: no scripts, handlers or external references. */
function svgProblems(buf) {
  const text = buf.toString('utf8');
  if (/<script[\s>]/i.test(text) || /\bon[a-z]+\s*=/i.test(text) || /javascript:/i.test(text)) return 'SVG logos must not contain scripts or event handlers.';
  if (/<foreignObject/i.test(text) || /<iframe/i.test(text) || /<embed/i.test(text)) return 'SVG logos must not embed foreign content.';
  if (/(xlink:href|href)\s*=\s*["']\s*(?!#|data:image\/)/i.test(text)) return 'SVG logos must not reference external files.';
  return '';
}

router.post('/alarm/brand/logo', uploadLogo, handle(async (req, res) => {
  const f = req.file;
  if (!f || !f.buffer || !f.buffer.length) return res.status(400).json({ error: 'invalid_document', field: 'file', message: 'Choose a PNG, JPEG or SVG file.' });
  const contentType = sniffImage(f.buffer);
  if (!contentType) return res.status(400).json({ error: 'invalid_document', field: 'file', message: 'The file is not a PNG, JPEG or SVG image.' });
  if (contentType === 'image/svg+xml') {
    const problem = svgProblems(f.buffer);
    if (problem) return res.status(400).json({ error: 'invalid_document', field: 'file', message: problem });
  }
  if (f.buffer.length > LOGO_MAX_BYTES) return res.status(413).json({ error: 'document_too_large', field: 'file', message: 'The logo must be 2 MB or smaller.' });
  const sha256 = crypto.createHash('sha256').update(f.buffer).digest('hex');
  await BrandAsset.findOneAndUpdate(
    { key: branding.LOGO_ASSET_KEY },
    { $set: { contentType, data: f.buffer, size: f.buffer.length, sha256, uploadedBy: who(req) } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  const s = await Setting.getSingleton();
  s.alarm = s.alarm || {};
  s.alarm.brand = s.alarm.brand || {};
  const hadCustom = s.alarm.brand.logoAsset === branding.LOGO_ASSET_KEY;
  s.alarm.brand.logoAsset = branding.LOGO_ASSET_KEY;
  try {
    await s.save();
  } catch (err) {
    // Keep the flag and the asset consistent: a first upload whose flag could
    // not be saved goes back to the bundled logo (a replaced logo keeps its flag).
    s.alarm.brand.logoAsset = hadCustom ? branding.LOGO_ASSET_KEY : '';
    if (!hadCustom) await BrandAsset.deleteOne({ key: branding.LOGO_ASSET_KEY }).catch(() => {});
    branding.invalidateLogoCache();
    throw err;
  }
  branding.invalidateLogoCache();
  console.log(`[settings] logo uploaded by ${who(req) || 'admin'} (${contentType}, ${f.buffer.length} bytes)`);
  const version = sha256.slice(0, 12);
  res.json({ logoUrl: branding.logoUrl({ version }), contentType, size: f.buffer.length, sha256, alarm: alarmView(s, { logoVersion: version }) });
}));

router.delete('/alarm/brand/logo', handle(async (req, res) => {
  await BrandAsset.deleteOne({ key: branding.LOGO_ASSET_KEY });
  const s = await Setting.getSingleton();
  s.alarm = s.alarm || {};
  s.alarm.brand = s.alarm.brand || {};
  s.alarm.brand.logoAsset = '';
  await s.save();
  branding.invalidateLogoCache();
  console.log(`[settings] logo reset to the bundled default by ${who(req) || 'admin'}`);
  res.json({ logoUrl: branding.logoUrl(), alarm: alarmView(s) });
}));

// ---- Packages & pricing ---------------------------------------------------------

router.patch('/alarm/packages', handle(async (req, res) => {
  const b = req.body || {};
  const v = pricing.validatePricingInput({ packages: b.packages, taxBps: b.taxBps, taxLabel: b.taxLabel });
  if (v.problems.length) return validationResponse(res, v.problems);
  // The agreement's signing form must be able to offer every enabled package
  // (and must not lose one it always offers): see signableKeys().
  const signing = signingInfo(v.packages);
  if (signing.problems.length) return validationResponse(res, signing.problems);
  // A package an existing contract points at must stay (its document would stop
  // validating): disable it instead of removing it.
  const keys = v.packages.map((p) => p.key);
  const inUse = await packagesInUse(keys);
  if (inUse.length) {
    // Name the plans the way the owner knows them (the saved list still has them).
    const labels = new Map(pricing.getPackages({ includeDisabled: true }).map((p) => [p.key, p.label]));
    const names = inUse.map((k) => `“${labels.get(k) || k}”`);
    const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
    const many = inUse.length > 1;
    return res.status(409).json({
      error: 'invalid_state',
      field: 'packages',
      message: `${list} ${many ? 'are' : 'is'} still used by existing contracts, so ${many ? 'they' : 'it'} cannot be removed. Switch ${many ? 'them' : 'it'} off instead: ${many ? 'they are' : 'it is'} no longer offered and those contracts keep ${many ? 'them' : 'it'}.`,
      inUse,
      inUseLabels: inUse.map((k) => labels.get(k) || k),
    });
  }
  // A new tax rate must not strand agreements that show the current one
  // (agreementsShowingOtherTax). Only a real change of the rate is checked:
  // the form always sends it, and the label may change at any time.
  const taxGiven = b.taxBps != null && b.taxBps !== '';
  const fromBps = pricing.getTax().taxBps;
  if (taxGiven && v.taxBps !== fromBps) {
    const held = await agreementsShowingOtherTax(v.taxBps);
    if (held.sent.length || held.awaitingPayment.length) return res.status(409).json(taxChangeRefusal(fromBps, v.taxBps, held));
  }
  const s = await Setting.getSingleton();
  s.alarm = s.alarm || {};
  s.alarm.packages = v.packages;
  if (taxGiven) s.alarm.taxBps = v.taxBps;
  if (b.taxLabel != null) s.alarm.taxLabel = v.taxLabel;
  s.alarm.pricingUpdatedAt = new Date();
  s.alarm.pricingUpdatedBy = who(req);
  await s.save();
  // Live list now, then re-read from the DB (the boot hook) so both agree.
  pricing.configureFromSetting(s);
  await pricing.loadConfiguredPricing();
  stripeClient.invalidateCatalogCache();
  console.log(`[settings] packages changed by ${who(req) || 'admin'}: ${keys.join(', ')} (tax ${s.alarm.taxBps} bps ${s.alarm.taxLabel})`);
  res.json(await alarmViewWithLogo(s));
}));

router.post('/alarm/packages/sync-stripe', handle(async (req, res) => {
  if (!env.stripe.configured) {
    return res.status(503).json({ error: 'not_configured', message: 'Stripe is not configured: set STRIPE_SECRET_KEY in .env and restart.' });
  }
  const log = [];
  let result;
  try {
    const { syncCatalog } = require('../scripts/stripeBootstrap');
    result = await syncCatalog({ log: (l) => log.push(String(l)) });
  } catch (err) {
    if (err && err.code && err.status) throw err; // contractError → mapped by sendError
    console.error('[settings] Stripe sync failed:', stripeClient.safeStripeMessage(err));
    return res.status(502).json({ error: 'upstream_error', message: stripeClient.safeStripeMessage(err), log });
  }
  const s = await Setting.getSingleton();
  s.alarm = s.alarm || {};
  s.alarm.lastStripeCatalogSyncAt = new Date();
  // Fresh gate check so the page can say whether checkout works now.
  let catalog;
  try {
    catalog = await stripeClient.verifyCatalog({ force: true });
  } catch (err) {
    catalog = { ok: false, problems: [stripeClient.safeStripeMessage(err)], notes: [] };
  }
  s.stripeHealth = {
    ok: catalog.ok,
    checkedAt: new Date(),
    message: catalog.ok ? `Connected (${env.stripe.mode || 'unknown'} mode); catalog matches` : `Catalog does not match: ${catalog.problems.join('; ')}`,
  };
  await s.save();
  console.log(`[settings] Stripe catalog synced by ${who(req) || 'admin'}: ${Object.keys(result.prices).length} price(s), tax rate ${result.taxRateId}`);
  res.json({
    ok: true,
    products: result.products,
    prices: result.prices,
    taxRateId: result.taxRateId,
    mode: result.mode,
    created: result.created,
    updated: result.updated,
    skipped: result.skipped,
    notes: result.notes,
    catalog,
    log,
    alarm: await alarmViewWithLogo(s),
  });
}));

// ---- Provider health checks (Stripe, DocuSign: Alarm Monitoring; SMTP, Twilio,
// Calendly: Genius Appointments; guarded by MANAGER_PATHS above) -------------------

// The address Stripe must send events to (routes/webhooks.js, mounted at /api/webhooks).
const stripeWebhookUrl = () => `${env.appUrl}/api/webhooks/stripe`;

// "Prices match": the catalog part of the last check. A test can fail for the
// webhook endpoint alone, so `ok` is not enough. Test connection stores the
// catalog's answer as stripeHealth.catalogOk, which the Setting schema keeps
// only once it has that field (Mongoose drops unknown fields). Without it, the
// message tells: both writers (Test connection, Sync prices) say "catalog
// matches" exactly when the catalog matched (stripeClient.verifyStripe).
const CATALOG_MATCHED = /\bcatalog matches\b/;
function lastCatalogOk(h) {
  if (!h) return false;
  if (typeof h.catalogOk === 'boolean') return h.catalogOk;
  return Boolean(h.ok) || CATALOG_MATCHED.test(String(h.message || ''));
}

/**
 * Pure: one Test connection answer from the key and catalog check
 * (stripeClient.verifyStripe) and the webhook endpoint check
 * (stripeClient.checkWebhookEndpoint, null when it did not run). The
 * endpoint's problems (no endpoint, turned off, events missing) fail the
 * test and join `problems`; its warnings (could not list, not https,
 * duplicates) never do. `catalogOk` stays the catalog's own answer.
 * @param {{ok: boolean, message: string, catalogOk?: boolean, problems?: string[]}} verify
 * @param {{checked: boolean, problems: string[], warnings: string[], summary: string, missing: string[]}|null} webhook
 * @returns {object} verify's fields plus ok, message, problems, warnings, webhook
 */
function stripeTestResult(verify, webhook) {
  const v = verify || {};
  const problems = [...(Array.isArray(v.problems) ? v.problems : [])];
  if (!webhook) return { ...v, problems, warnings: [], webhook: null };
  problems.push(...webhook.problems);
  const ok = Boolean(v.ok) && webhook.problems.length === 0;
  let message = String(v.message || '');
  if (webhook.problems.length) message = `${message}; ${webhook.summary || 'the webhook endpoint needs attention'}`;
  else if (webhook.checked) message = `${message}; the webhook endpoint sends every event the app needs`;
  return { ...v, ok, message, problems, warnings: [...webhook.warnings], webhook };
}

// Settings → Stripe → Test connection: the key and the catalog, then the
// webhook endpoint for stripeWebhookUrl() against billing.HANDLED_EVENTS
// (docs/vps-deploy-runbook.md, "After you deploy this update"). The endpoint
// is checked only when Stripe answered: not for a missing or refused key.
// stripeHealth keeps the whole answer (Last check, the Dashboard); "Prices
// match" reads the catalog part back with lastCatalogOk.
router.post('/test/stripe', async (req, res) => {
  const verify = await stripeClient.verifyStripe(); // never throws, never echoes the key
  const reached = env.stripe.configured && (verify.ok || (Array.isArray(verify.problems) && verify.problems.length > 0));
  const webhook = reached ? await stripeClient.checkWebhookEndpoint({ url: stripeWebhookUrl(), events: [...billing.HANDLED_EVENTS] }) : null;
  const result = stripeTestResult(verify, webhook);
  const s = await Setting.getSingleton();
  s.stripeHealth = { ok: result.ok, checkedAt: new Date(), message: result.message, catalogOk: Boolean(verify.catalogOk) };
  await s.save();
  res.json(result);
});

router.post('/test/docusign', async (req, res) => {
  const verify = await verifyDocusign(); // never throws; consentUrl when consent is missing
  const s = await Setting.getSingleton();
  s.docusignHealth = { ok: verify.ok, checkedAt: new Date(), message: verify.message };
  await s.save();
  res.json(verify);
});

// Genius Appointments' SMTP check, plus an optional test email through SMTP
// itself (never Resend). The result is kept on Setting.smtpHealth.
router.post('/test/smtp', async (req, res) => {
  const { to } = req.body || {};
  const verify = await mailer.verifyFor('appointments'); // never throws
  const s = await Setting.getSingleton();
  s.smtpHealth = { ok: verify.ok, checkedAt: new Date(), message: verify.message };
  await s.save();
  if (!verify.ok) return res.status(400).json({ ...verify });
  if (to) {
    try {
      const { messageId } = await mailer.sendEmail({
        module: 'appointments',
        to,
        subject: 'Genius test email',
        html: '<p>This is a test from the Genius Appointment Assistant.</p>',
        text: 'This is a test from the Genius Appointment Assistant.',
        highImportance: !!s.emailHighImportance,
      });
      return res.json({ ok: true, message: verify.message, messageId });
    } catch (err) {
      return res.status(400).json({ ok: false, message: err.message });
    }
  }
  res.json(verify);
});

router.post('/test/twilio', async (req, res) => {
  const { to } = req.body || {};
  const verify = await verifyTwilio();
  const s = await Setting.getSingleton();
  s.twilioHealth = { ok: verify.ok, checkedAt: new Date(), message: verify.message };
  await s.save();
  if (!verify.ok) return res.status(400).json({ ...verify });
  if (to) {
    try {
      const { messageId } = await sendSms({
        to,
        body: 'Test SMS from Genius Appointment Assistant.',
      });
      return res.json({ ok: true, message: verify.message, messageId });
    } catch (err) {
      return res.status(400).json({ ok: false, message: err.message });
    }
  }
  res.json(verify);
});

router.post('/test/calendly', async (req, res) => {
  const verify = await verifyCalendly();
  const s = await Setting.getSingleton();
  s.calendlyHealth = { ok: verify.ok, checkedAt: new Date(), message: verify.message };
  await s.save();
  res.json(verify);
});

router.post('/calendly/sync', async (req, res) => {
  try {
    const result = await syncAll();
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message });
  }
});

// Aria (voice agent) — event type, timezone, and optional prompt overrides.
router.patch('/aria', async (req, res) => {
  const { calendlyEventTypeUri, timezone, calendlyLocationKind, calendlyLocationDetail, firstMessage, systemPrompt } = req.body || {};
  const s = await Setting.getSingleton();
  s.aria = s.aria || {};
  if (calendlyEventTypeUri != null) s.aria.calendlyEventTypeUri = String(calendlyEventTypeUri).trim();
  if (timezone != null) s.aria.timezone = String(timezone).trim() || 'America/New_York';
  if (calendlyLocationKind != null) s.aria.calendlyLocationKind = String(calendlyLocationKind).trim();
  if (calendlyLocationDetail != null) s.aria.calendlyLocationDetail = String(calendlyLocationDetail).trim();
  if (firstMessage != null) s.aria.firstMessage = String(firstMessage);
  if (systemPrompt != null) s.aria.systemPrompt = String(systemPrompt);
  await s.save();
  res.json(s.aria);
});

// List the owner's Calendly event types so the Aria card can offer a picker.
router.get('/aria/event-types', async (req, res) => {
  try {
    const result = await listEventTypes();
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message, eventTypes: [] });
  }
});

// Which overrides the ElevenLabs agent accepts (its Security tab). When
// "First message" / "System prompt" are off, the overrides set above are
// refused or ignored and Aria opens with the dashboard default.
router.get('/aria/overrides', async (req, res) => {
  try {
    res.json(await elevenlabs.getOverridePermissions());
  } catch (err) {
    res.status(502).json({ ok: false, reason: 'lookup_failed', message: elevenlabs.describeError(err) });
  }
});

router.post('/aria/overrides/enable', async (req, res) => {
  try {
    res.json(await elevenlabs.enableOverrides({ firstMessage: true, prompt: true }));
  } catch (err) {
    res.status(502).json({ ok: false, message: elevenlabs.describeError(err) });
  }
});

// Render the first message + prompt exactly as a call would send them, for
// a real lot (the given one, or the most recently updated lot with a phone),
// and list placeholders that would be spoken literally. No call is placed.
router.post('/aria/preview', async (req, res) => {
  const { lotId, firstMessage, systemPrompt } = req.body || {};
  const s = await Setting.getSingleton();
  const aria = (s.aria && s.aria.toObject?.()) || s.aria || {};
  // Unsaved edits from the form win over what's stored.
  if (firstMessage != null) aria.firstMessage = String(firstMessage);
  if (systemPrompt != null) aria.systemPrompt = String(systemPrompt);
  const owner = (s.owner && s.owner.toObject?.()) || s.owner || {};

  let lot = null;
  if (lotId) lot = await Lot.findById(lotId).populate('project', 'name marketingName').lean();
  if (!lot) {
    lot = await Lot.findOne({ 'buyers.phone': { $nin: ['', null] } })
      .sort({ updatedAt: -1 })
      .populate('project', 'name marketingName')
      .lean();
  }
  let buyer = null;
  let sample = false;
  if (lot) {
    buyer = (lot.buyers || []).find((b) => b.phone && !b.optedOut) || (lot.buyers || [])[0] || null;
  } else {
    sample = true;
    lot = { _id: '000000000000000000000000', lotNumber: '12', address: '18 Larkspur Way', project: { name: 'Sample Project', marketingName: 'Union Village' } };
    buyer = { role: 'buyer', name: 'Jane Doe', email: 'jane@example.com', phone: '+14165550100' };
  }
  const preview = elevenlabs.previewOverrides({
    lot,
    buyer,
    owner,
    slotsText: 'Tuesday 2:00 PM, Wednesday 10:00 AM (sample — real slots come from Calendly at call time)',
    aria,
  });
  res.json({
    ...preview,
    sample,
    lot: { _id: lot._id, lotNumber: lot.lotNumber, address: lot.address || '', project: lot.project?.marketingName || lot.project?.name || '' },
    buyer: buyer ? { name: buyer.name || '', phone: buyer.phone || '', email: buyer.email || '' } : null,
  });
});

// Preview the slots Aria would offer — sanity-checks the Calendly event type
// URI + token without placing a call.
router.post('/aria/availability-preview', async (req, res) => {
  try {
    const result = await ariaCall.getAvailability({ limit: Number(req.body?.limit) || 6 });
    res.json(result);
  } catch (err) {
    res.status(500).json({ available: false, slots: [], message: err.message });
  }
});

module.exports = router;
// Pure helpers for tests (contractBranding.test.js), like routes/contracts.js.
module.exports.validateAlarmInput = validateAlarmInput;
module.exports.sendWindowsInput = sendWindowsInput;
module.exports.alarmView = alarmView;
module.exports.emailView = emailView;
module.exports.settingsView = settingsView;
module.exports.MANAGER_PATHS = MANAGER_PATHS;
module.exports.FULL_ACCESS = FULL_ACCESS;
module.exports.isMissingModule = isMissingModule;
module.exports.sniffImage = sniffImage;
module.exports.svgProblems = svgProblems;
module.exports.packageRows = packageRows;
module.exports.signableKeys = signableKeys;
module.exports.signingInfo = signingInfo;
// v3 (clients-portal-design §8.1, §7.1): legal details, publish review record, text settings
module.exports.legalDetailsStatus = legalDetailsStatus;
module.exports.approvalInput = approvalInput;
module.exports.signingEmailView = signingEmailView;
module.exports.alarmText = alarmText;
module.exports.offerDefaultsInput = offerDefaultsInput;
module.exports.AGREEMENT_TERMS_VERSION = AGREEMENT_TERMS_VERSION;
module.exports.LEGAL_BRAND_FIELDS = LEGAL_BRAND_FIELDS;
// Stripe Test connection: the answer and the "Prices match" flag (pure).
module.exports.stripeTestResult = stripeTestResult;
module.exports.lastCatalogOk = lastCatalogOk;
module.exports._deps = deps;
