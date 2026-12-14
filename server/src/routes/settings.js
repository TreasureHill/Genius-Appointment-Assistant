// Settings API (admin, behind requireAuth): owner, sending schedule, provider
// health checks, Aria, and the alarm monitoring group — reminders, branding
// (+ logo upload), configurable packages / tax (+ Stripe sync) and the email
// provider switch. Every validation failure answers
// { error, message, field?, problems? } with a 4xx; service errors go through
// sendError (services/contracts/errors). Secrets from .env are reported as
// booleans only, never echoed. Pure validators (validateAlarmInput) are
// exported for tests, like routes/contracts.js exports cleanPurchasers.
//
// Guards worth knowing: the account numbering (prefix / digits / counter) is
// locked once a number has been assigned; a package list is refused when the
// agreement's signing form could not offer it (signers.ANCHORS is static
// basic / smart until it exports packageFor(key) — see signableKeys()).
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
const { isValidTimezone, resolveScheduleTimezone } = require('../services/sendWindow');
const { replanPendingOutbox, scheduleStatus } = require('../services/outboxPlanner');
const { buildFrom, formatFrom } = require('../services/emailFormat');
const stripeClient = require('../services/contracts/stripeClient');
const { verifyDocusign, connectWebhookUrl } = require('../services/contracts/docusign');
const pricing = require('../services/contracts/pricing');
const branding = require('../services/contracts/branding');
const { sendError } = require('../services/contracts/errors');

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

router.get('/', async (req, res) => {
  const s = await Setting.getSingleton();
  const sched = (s.schedule && s.schedule.toObject ? s.schedule.toObject() : s.schedule) || {};
  const timezone = resolveScheduleTimezone(s);
  res.json({
    owner: s.owner || {},
    schedule: {
      // The zone send windows are written in. `timezoneSource` says whether it
      // was set explicitly or is still inherited (Aria's zone / Eastern).
      timezone,
      timezoneSource: isValidTimezone(sched.timezone) ? 'schedule' : isValidTimezone(s.aria?.timezone) ? 'aria' : 'default',
      window: await scheduleStatus(s),
      emailPerLot: sched.emailPerLot !== false,
      reminderIntervalDays: sched.reminderIntervalDays ?? env.defaults.reminderDays,
      maxReminders: sched.maxReminders ?? env.defaults.maxReminders,
      pacing: sched.pacing || { minSec: env.defaults.pacingMin, maxSec: env.defaults.pacingMax },
      sendWindows: sched.sendWindows || null,
      defaultEmailTemplate: sched.defaultEmailTemplate || null,
      defaultSmsTemplate: sched.defaultSmsTemplate || null,
    },
    smtp: {
      configured: env.smtp.configured,
      from: env.smtp.from,
      host: env.smtp.host,
      health: s.smtpHealth,
      // The sender name from Settings and the From line it produces.
      fromName: s.emailFromName || '',
      fromDisplay: formatFrom(buildFrom(env.smtp.from, s.emailFromName)),
    },
    // Which provider carries outgoing email (Settings → Email provider) and
    // Resend's own status. Keys are .env-only; only booleans are reported.
    email: emailInfo(s),
    resend: resendInfo(s),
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
    // Alarm monitoring billing + signing. Keys / secrets are .env-only and
    // reported as booleans; ids that aren't secret (account id, mode) are shown.
    stripe: {
      configured: env.stripe.configured,
      billable: env.stripe.billable,
      mode: env.stripe.mode,
      apiVersion: env.stripe.apiVersion,
      webhookSecretSet: Boolean(env.stripe.webhookSecret),
      taxRateSet: Boolean(env.stripe.taxRateId),
      priceOverridesSet: Boolean(env.stripe.priceBasic || env.stripe.priceSmart),
      // The Test button runs the full catalog check; a healthy last check
      // means the catalog matched then.
      catalogOk: Boolean(env.stripe.configured && s.stripeHealth?.ok),
      webhookUrl: `${env.appUrl}/api/webhooks/stripe`,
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
      health: s.docusignHealth,
    },
    alarm: await alarmViewWithLogo(s),
    senderPaused: s.senderPaused,
    remindersPaused: !!s.remindersPaused,
    emailHighImportance: !!s.emailHighImportance,
    defaults: env.defaults,
  });
});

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

// ---- Email provider (SMTP / Resend) -----------------------------------------

const EMAIL_PROVIDERS = ['auto', 'smtp', 'resend'];

// Which provider is selected, which one actually carries mail, and whether it
// is configured. mailer.providerInfo() decides when present (S3); until then
// the same rule is applied here: 'auto' = Resend when its key is set, else SMTP.
function emailInfo(s) {
  const setting = plain(s && s.email) || {};
  const provider = EMAIL_PROVIDERS.includes(setting.provider) ? setting.provider : 'auto';
  let info = null;
  if (typeof mailer.providerInfo === 'function') {
    try {
      info = mailer.providerInfo(s);
    } catch (err) {
      console.warn('[settings] mailer.providerInfo failed:', err.message);
    }
  }
  if (!info || !info.provider) {
    const effective = provider === 'resend' || (provider === 'auto' && env.resend.configured) ? 'resend' : 'smtp';
    info = {
      provider: effective,
      configured: effective === 'resend' ? env.resend.configured : env.smtp.configured,
      from: effective === 'resend' ? env.resend.from : env.smtp.from,
    };
  }
  return {
    provider,
    effectiveProvider: info.provider,
    configured: Boolean(info.configured),
    from: info.from || '',
    options: EMAIL_PROVIDERS,
    smtpConfigured: env.smtp.configured,
    resendConfigured: env.resend.configured,
  };
}

function resendInfo(s) {
  return { configured: env.resend.configured, from: env.resend.from, health: (s && s.resendHealth) || null };
}

router.patch('/email-provider', handle(async (req, res) => {
  const provider = str((req.body || {}).provider, 20).toLowerCase();
  if (!EMAIL_PROVIDERS.includes(provider)) {
    return validationResponse(res, [{ field: 'provider', message: 'Provider must be auto, smtp or resend.' }]);
  }
  if (provider === 'resend' && !env.resend.configured) {
    return validationResponse(res, [{ field: 'provider', message: 'Resend is not configured: set RESEND_API_KEY and RESEND_FROM in .env and restart, or choose Auto.' }]);
  }
  if (provider === 'smtp' && !env.smtp.configured) {
    return validationResponse(res, [{ field: 'provider', message: 'SMTP is not configured: set SMTP_HOST and SMTP_FROM in .env and restart, or choose Auto.' }]);
  }
  const s = await Setting.getSingleton();
  s.email = s.email || {};
  s.email.provider = provider;
  await s.save();
  console.log(`[settings] email provider set to ${provider} by ${who(req) || 'admin'}`);
  res.json({ email: emailInfo(s), resend: resendInfo(s) });
}));

// Resend's own check (services/resend.verifyResend, S3). Falls back to
// mailer.verifyEmailProvider() when that module is missing — but only trusts
// it when Resend is the provider it verified.
async function verifyResendProvider() {
  try {
    const resend = require('../services/resend');
    if (typeof resend.verifyResend === 'function') {
      const r = await resend.verifyResend();
      return { ok: Boolean(r && r.ok), message: scrubSecrets((r && r.message) || (r && r.ok ? 'Resend OK' : 'Resend check failed')) };
    }
  } catch (err) {
    if (!/Cannot find module '.*services\/resend'/.test(err.message || '')) return { ok: false, message: scrubSecrets(err.message) };
  }
  if (typeof mailer.verifyEmailProvider === 'function') {
    try {
      const r = await mailer.verifyEmailProvider();
      if (r && r.provider && r.provider !== 'resend') {
        return { ok: false, message: `Resend is not the active email provider (currently ${r.provider}); choose Resend or Auto first.` };
      }
      return { ok: Boolean(r && r.ok), message: scrubSecrets((r && r.message) || '') };
    } catch (err) {
      return { ok: false, message: scrubSecrets(err.message) };
    }
  }
  return { ok: false, message: 'Resend support is not installed on this server yet.' };
}

// Send the test email through Resend itself when the module is there, else
// through the mailer (which routes by the selected provider).
async function sendResendTest(to, s) {
  const subject = 'Test email (Resend)';
  const html = '<p>This is a test from the Genius Appointment Assistant, sent through Resend.</p>';
  const text = 'This is a test from the Genius Appointment Assistant, sent through Resend.';
  try {
    const resend = require('../services/resend');
    if (typeof resend.sendViaResend === 'function') {
      const r = await resend.sendViaResend({ from: formatFrom(buildFrom(env.resend.from, s.emailFromName)), to, subject, html, text });
      return { messageId: (r && r.messageId) || '', via: 'resend' };
    }
  } catch (err) {
    if (!/Cannot find module '.*services\/resend'/.test(err.message || '')) throw err;
  }
  const r = await mailer.sendEmail({ to, subject, html, text });
  return { messageId: (r && r.messageId) || '', via: emailInfo(s).effectiveProvider };
}

router.post('/test/resend', handle(async (req, res) => {
  const to = str((req.body || {}).to, 254).toLowerCase();
  if (to && !EMAIL_RE.test(to)) return validationResponse(res, [{ field: 'to', message: `"${to}" is not a valid email.` }]);
  const s = await Setting.getSingleton();
  const verify = env.resend.configured
    ? await verifyResendProvider()
    : { ok: false, message: 'Resend is not configured: set RESEND_API_KEY and RESEND_FROM in .env and restart.' };
  s.resendHealth = { ok: verify.ok, checkedAt: new Date(), message: verify.message };
  await s.save();
  // not_configured is a 503 everywhere (errors.js, sync-stripe); a failed check of a configured provider is a 400.
  if (!verify.ok) {
    return res.status(env.resend.configured ? 400 : 503).json({ ...verify, error: env.resend.configured ? 'provider_check_failed' : 'not_configured' });
  }
  if (to) {
    try {
      const { messageId, via } = await sendResendTest(to, s);
      return res.json({ ok: true, message: verify.message, messageId, via });
    } catch (err) {
      return res.status(400).json({ ok: false, error: 'email_failed', message: scrubSecrets(err.message) });
    }
  }
  res.json(verify);
}));

// ---- Alarm monitoring -------------------------------------------------------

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
];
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

// Collaborators replaceable in tests.
const deps = { signableKeys };

/**
 * Which package keys the agreement's signing form can offer today, or null
 * for "any configured key". The DocuSign radio group and the PDF anchors come
 * from signers.ANCHORS: static packageBasic / packageSmart until signers.js
 * exports ANCHORS.packageFor(key) (then docusign.js / agreementPdf.js build
 * them from pricing.getPackages()). Never throws: without the module the two
 * original keys are assumed.
 * @returns {string[]|null}
 */
function signableKeys() {
  try {
    const { ANCHORS } = require('../services/contracts/signers');
    if (ANCHORS && typeof ANCHORS.packageFor === 'function') return null;
    const keys = Object.keys(ANCHORS || {})
      .filter((k) => /^package[A-Z]/.test(k) && typeof ANCHORS[k] === 'string')
      .map((k) => k.slice('package'.length).toLowerCase());
    return keys.length ? keys : ['basic', 'smart'];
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

/**
 * Clean + validate a PATCH /settings/alarm body (pure). Unknown fields are
 * ignored; `patch` holds only the fields present and valid.
 * @returns {{ patch: object, problems: Array<{field: string, message: string}> }}
 */
function validateAlarmInput(body) {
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
  if (patch.accountSeq != null && patch.accountDigits != null && !fitsDigits(patch.accountSeq, patch.accountDigits)) {
    problems.push({ field: 'accountDigits', message: `The next account number (${patch.accountSeq + 1}) does not fit in ${patch.accountDigits} digits.` });
    delete patch.accountDigits;
    delete patch.accountSeq;
  }
  return { patch, problems };
}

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
    brand,
    brandDefaults: branding.DEFAULT_BRAND,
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

// Package keys existing contracts still point at that are missing from `keepKeys`.
async function packagesInUse(keepKeys) {
  try {
    const AlarmContract = require('../models/AlarmContract');
    const used = await AlarmContract.distinct('package', { package: { $nin: [...keepKeys, null, ''] } });
    return used.filter(Boolean).map(String).sort();
  } catch (err) {
    console.warn('[settings] could not check which packages are in use:', err.message);
    return [];
  }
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
  const { patch, problems } = validateAlarmInput(req.body || {});
  if (problems.length) return validationResponse(res, problems);
  const s = await Setting.getSingleton();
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

// ---- Branding ---------------------------------------------------------------

router.patch('/alarm/brand', handle(async (req, res) => {
  const { brand, problems } = branding.validateBrandInput(req.body || {});
  if (problems.length) return validationResponse(res, problems);
  if (!Object.keys(brand).length) return validationResponse(res, [{ field: 'brand', message: 'No brand fields to update.' }]);
  // A new phone without explicit digits: store the dialable digits too, so
  // tel: links and the PDFs never fall back to the default number.
  if (brand.phone !== undefined && brand.phoneDigits === undefined) brand.phoneDigits = branding.phoneDigitsFrom(brand.phone);
  const s = await Setting.getSingleton();
  s.alarm = s.alarm || {};
  s.alarm.brand = s.alarm.brand || {};
  for (const [k, v] of Object.entries(brand)) s.alarm.brand[k] = v;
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
    return res.status(409).json({
      error: 'invalid_state',
      field: 'packages',
      message: `Package${inUse.length > 1 ? 's' : ''} ${inUse.map((k) => `"${k}"`).join(', ')} ${inUse.length > 1 ? 'are' : 'is'} still used by existing contracts — disable instead of removing.`,
      inUse,
    });
  }
  const s = await Setting.getSingleton();
  s.alarm = s.alarm || {};
  s.alarm.packages = v.packages;
  if (b.taxBps != null && b.taxBps !== '') s.alarm.taxBps = v.taxBps;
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

// ---- Provider health checks -------------------------------------------------------

router.post('/test/stripe', async (req, res) => {
  const verify = await stripeClient.verifyStripe(); // never throws, never echoes the key
  const s = await Setting.getSingleton();
  s.stripeHealth = { ok: verify.ok, checkedAt: new Date(), message: verify.message };
  await s.save();
  res.json(verify);
});

router.post('/test/docusign', async (req, res) => {
  const verify = await verifyDocusign(); // never throws; consentUrl when consent is missing
  const s = await Setting.getSingleton();
  s.docusignHealth = { ok: verify.ok, checkedAt: new Date(), message: verify.message };
  await s.save();
  res.json(verify);
});

router.post('/test/smtp', async (req, res) => {
  const { to } = req.body || {};
  const verify = await mailer.verifySmtp();
  const s = await Setting.getSingleton();
  s.smtpHealth = { ok: verify.ok, checkedAt: new Date(), message: verify.message };
  await s.save();
  if (!verify.ok) return res.status(400).json({ ...verify });
  if (to) {
    try {
      const { messageId } = await mailer.sendEmail({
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
module.exports.alarmView = alarmView;
module.exports.emailInfo = emailInfo;
module.exports.sniffImage = sniffImage;
module.exports.svgProblems = svgProblems;
module.exports.packageRows = packageRows;
module.exports.signableKeys = signableKeys;
module.exports.signingInfo = signingInfo;
module.exports._deps = deps;
