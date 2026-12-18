const crypto = require('crypto');
const nodemailer = require('nodemailer');
const env = require('../config/env');
const Setting = require('../models/Setting');
const { DEFAULT_FROM_NAME, buildFrom, prepareHtml, htmlToText } = require('./emailFormat');
const { resolveBrand } = require('./contracts/templateDefaults');
// Resend's configuration (RESEND_API_KEY + RESEND_FROM, never SMTP_FROM). The
// sends themselves go through deps.resend() so tests can watch them.
const resendConfig = require('./resend');

// Outgoing email, routed by MODULE (docs/users-modules-design.md §4.5). The
// route is fixed per module: no setting picks it and nothing falls back.
//   appointments  Genius Appointments: the outbox sender, template test sends,
//                 Aria call emails, the SMTP test. SMTP only: nodemailer over
//                 SMTP_HOST / SMTP_FROM (the Office 365 mailbox), exactly as
//                 before Resend existed. The default, so a caller that names
//                 no module keeps today's behaviour.
//   monitoring    Alarm Monitoring: every contract email (services/contracts/
//                 emails.js), portal invites and resets, pay links, receipts,
//                 reminders, admin alerts, the Resend test. Resend only
//                 (services/resend.js over RESEND_API_KEY / RESEND_FROM).
//
// Invariants (contractResend.test.js):
//  - a module whose provider is not configured throws Error code
//    'not_configured' (message NOT_CONFIGURED[module]); the mail is never
//    re-routed through the other module's provider, whatever is configured.
//    An unknown module throws code 'invalid_module' (never a silent SMTP send).
//  - Setting.email.provider (the old auto / smtp / resend switch) is ignored.
//  - the SMTP message is built byte for byte as before the split: From =
//    SMTP_FROM with the Settings sender name (Setting.emailFromName, blank =
//    the name in SMTP_FROM), links forced blue, hidden tail token, plain-text
//    part from the HTML unless given, CC / BCC / Reply-To, attachments and
//    the high-importance headers.
//  - Resend messages are shaped the same way, but the sender name is Alarm
//    Monitoring's own: fromName → Setting.alarm.brand.emailFromName → the name
//    in RESEND_FROM → the brand company name. The Genius Appointments sender
//    name is never used for monitoring email.
//  - monitoring's address is RESEND_FROM only (resend.senderAddress /
//    resend.isConfigured; config/env.js no longer fills a blank RESEND_FROM
//    with SMTP_FROM), so with RESEND_FROM unset monitoring is "not
//    configured" — it never sends as, checks or shows the appointments
//    mailbox, whatever SMTP_FROM and RESEND_API_KEY hold.
//  - health lives on the Setting document: smtpHealth (appointments) and
//    resendHealth (monitoring); statusFor only reads it, the Settings test
//    buttons write it.
//
// Dormant-safe: nothing connects at require time; an unconfigured module
// throws a clear error at send time and the callers' error handling reports it.

const MODULES = Object.freeze(['appointments', 'monitoring']);
const PROVIDER_FOR = Object.freeze({ appointments: 'smtp', monitoring: 'resend' });
const NOT_CONFIGURED = Object.freeze({
  appointments: 'SMTP is not configured: Genius Appointments emails are sent through SMTP only (SMTP_HOST, SMTP_FROM)',
  monitoring: 'Resend is not configured: Alarm Monitoring emails are sent through Resend only (RESEND_API_KEY, RESEND_FROM)',
});
// The same fact for staff screens and API answers: no .env names (those stay
// in the Settings email card and the server log).
const NOT_SET_UP = Object.freeze({
  monitoring: 'Email sending is not set up yet. An administrator can set it up in Alarm Monitoring settings, under Email (Resend)',
});

// One stable reason code for an Alarm Monitoring email that did not go out,
// read from a send result ({ ok, skipped, error } of
// contracts/emails.sendContractEmail or billing.sendCancelEmail). Staff
// screens turn it into a sentence (client emailProblemText); '' when the
// email went out (or nothing was tried).
//   resend_not_configured  Resend is not set up
//   no_recipient           nobody on the agreement has an email address
//   disabled               this email is turned off in Settings
//   in_progress / already_sent  (cancellation email) another send holds it
//   template_error         the template could not be built
//   not_available          this kind of email does not exist (yet)
//   provider_error         the email service refused or failed
const PASSED_REASONS = new Set(['resend_not_configured', 'no_recipient', 'disabled', 'in_progress', 'already_sent']);
function emailFailureReason(result) {
  if (!result || result.ok) return '';
  // Per-recipient results (pay links, setup reminders) carry the skip code
  // in `error`.
  for (const code of [result.skipped, result.error]) {
    const s = String(code || '');
    if (PASSED_REASONS.has(s)) return s;
    if (s === 'no_attachment' || s === 'not_implemented') return 'not_available';
  }
  const error = String(result.error || '');
  if (/^unknown_email_kind:/.test(error)) return 'not_available';
  if (/^(template_invalid|build_failed)\b/.test(error)) return 'template_error';
  return 'provider_error';
}

let transporter = null;

function getTransporter() {
  if (!env.smtp.configured) return null;
  if (transporter) return transporter;
  transporter = nodemailer.createTransport({
    host: env.smtp.host,
    port: env.smtp.port,
    secure: env.smtp.secure,
    auth: env.smtp.user ? { user: env.smtp.user, pass: env.smtp.pass } : undefined,
  });
  return transporter;
}

// Injectable for tests (no DB, no network): the Setting read, the Resend
// client and the SMTP transport ({ sendMail, verify } or null).
const deps = {
  getSetting: () => Setting.getSingleton(),
  resend: () => require('./resend'),
  smtpTransport: () => getTransporter(),
};

async function verifySmtp() {
  const t = deps.smtpTransport();
  if (!t) return { ok: false, message: 'SMTP not configured' };
  try {
    await t.verify();
    return { ok: true, message: 'SMTP connection OK' };
  } catch (err) {
    return { ok: false, message: err.message || String(err) };
  }
}

// ---------------------------------------------------------------------------
// Module routing (pure given env)
// ---------------------------------------------------------------------------

/** 'appointments' | 'monitoring', or throw code 'invalid_module'. */
function moduleName(module) {
  if (MODULES.includes(module)) return module;
  const err = new Error(`Unknown email module "${String(module)}" (expected appointments or monitoring)`);
  err.code = 'invalid_module';
  throw err;
}

function notConfiguredError(module) {
  const err = new Error(NOT_CONFIGURED[module]);
  err.code = 'not_configured';
  err.module = module;
  return err;
}

/**
 * Can this module send email right now? appointments → SMTP configured,
 * monitoring → Resend configured (RESEND_API_KEY + RESEND_FROM). Never looks
 * at the other provider.
 * @param {'appointments'|'monitoring'} module
 * @returns {boolean} false for an unknown module
 */
function isConfiguredFor(module) {
  if (module === 'appointments') return Boolean(env.smtp.configured);
  if (module === 'monitoring') return resendConfig.isConfigured();
  return false;
}

// The address each module sends from: SMTP_FROM / RESEND_FROM ('' when unset).
const addressFor = (module) => String((module === 'monitoring' ? resendConfig.senderAddress() : env.smtp.from) || '');

async function loadSetting() {
  try {
    return await deps.getSetting();
  } catch {
    return null;
  }
}

// The Genius Appointments sender name from Settings → Email. Blank there
// means "use the name in SMTP_FROM, if any"; no Setting (a database hiccup)
// falls back to the default.
function appointmentsSenderName(setting) {
  if (!setting) return DEFAULT_FROM_NAME;
  return setting.emailFromName ?? DEFAULT_FROM_NAME;
}

// Kept for callers that only want the appointments sender name. Pass the
// Setting you already loaded to save a read.
async function senderName(setting) {
  return appointmentsSenderName(setting === undefined ? await loadSetting() : setting);
}

// The display name inside an address ('Genius <g@x>' → 'Genius'), '' when none.
function addressName(raw) {
  const from = buildFrom(raw, '');
  return from && typeof from === 'object' ? from.name : '';
}

/**
 * The sender name a module's email carries (pure given env), also while its
 * address is not configured yet:
 *   appointments: fromName || Setting.emailFromName || the name in SMTP_FROM
 *   monitoring:   fromName || brand.emailFromName || the name in RESEND_FROM || brand.companyName
 */
function nameFor(module, setting, fromName) {
  const explicit = String(fromName || '').trim();
  if (module === 'monitoring') {
    const brand = resolveBrand(setting);
    return explicit || brand.emailFromName || addressName(addressFor('monitoring')) || brand.companyName || '';
  }
  return explicit || String(appointmentsSenderName(setting) || '').trim() || addressName(env.smtp.from);
}

/**
 * The From a module's email carries (pure given env): nodemailer's
 * { name, address }, a bare address, or undefined without an address.
 * SMTP_FROM for appointments, RESEND_FROM for monitoring, named by nameFor.
 */
function fromFor(module, setting, fromName) {
  return buildFrom(addressFor(module), nameFor(module, setting, fromName));
}

// A health subdocument as plain data ({ ok, checkedAt, message }), null when absent.
function healthOf(h) {
  if (!h) return null;
  return { ok: Boolean(h.ok), checkedAt: h.checkedAt || null, message: String(h.message || '') };
}

/**
 * What Settings shows for one module's email route (pure given env).
 * @param {'appointments'|'monitoring'} module
 * @param {object} [setting] Setting doc / lean; without it fromName uses the
 *   defaults and health is null
 * @returns {{module: string, provider: 'smtp'|'resend', configured: boolean, from: string, fromName: string,
 *   health: {ok: boolean, checkedAt: Date|null, message: string}|null}}
 * @throws code 'invalid_module'
 */
function statusFor(module, setting) {
  const m = moduleName(module);
  const s = setting || null;
  return {
    module: m,
    provider: PROVIDER_FOR[m],
    configured: isConfiguredFor(m),
    from: addressFor(m),
    fromName: nameFor(m, s),
    health: healthOf(s && (m === 'monitoring' ? s.resendHealth : s.smtpHealth)),
  };
}

/**
 * "Test" buttons in Settings: verify the module's own provider. Never throws.
 * `restricted` is true for a send-only Resend key (works; domains not checked).
 * @param {'appointments'|'monitoring'} module
 * @returns {Promise<{ok: boolean, message: string, provider: 'smtp'|'resend'|'', restricted?: boolean}>}
 */
async function verifyFor(module) {
  let m;
  try {
    m = moduleName(module);
  } catch (err) {
    return { ok: false, message: err.message, provider: '' };
  }
  const provider = PROVIDER_FOR[m];
  if (!isConfiguredFor(m)) return { ok: false, message: NOT_CONFIGURED[m], provider };
  try {
    const r = m === 'monitoring' ? await deps.resend().verifyResend() : await verifySmtp();
    const out = { ok: Boolean(r && r.ok), message: String((r && r.message) || ''), provider };
    // A send-only Resend key works but cannot list domains: say so, so the
    // Settings test shows it as working with the domain check skipped.
    if (r && r.restricted) out.restricted = true;
    return out;
  } catch (err) {
    return { ok: false, message: (err && err.message) || String(err), provider };
  }
}

// `module` picks the route (see the header). `cc` takes the other buyers on a
// lot: one email, the first buyer on To and the rest CC'd. Every link is
// forced blue (so a clicked link doesn't turn purple), each send carries a
// hidden token so Gmail never folds the signature away as "repeated
// content", and the plain-text part is built from the HTML unless the
// template has its own.
//
// `bcc` (string or list) and `attachments` (nodemailer attachment objects,
// e.g. { filename, content: Buffer, contentType }) pass straight through —
// the alarm monitoring emails BCC the internal contracts inbox and attach the
// signed agreement. `fromName` overrides the module's sender name for one
// message (the monitoring brand name on contract emails).
async function sendEmail({ module = 'appointments', to, cc, bcc, replyTo, subject, html, text, highImportance, attachments, fromName } = {}) {
  const m = moduleName(module);
  if (!isConfiguredFor(m)) throw notConfiguredError(m);
  const setting = await loadSetting();
  const message = {
    from: fromFor(m, setting, fromName),
    to,
    subject,
    html: prepareHtml(html, { tailToken: crypto.randomBytes(6).toString('hex') }) || undefined,
    text: text || htmlToText(html || ''),
  };
  if (cc) message.cc = cc;
  if (bcc && (!Array.isArray(bcc) || bcc.length)) message.bcc = bcc;
  if (replyTo) message.replyTo = replyTo;
  if (Array.isArray(attachments) && attachments.length) message.attachments = attachments;
  if (highImportance) {
    message.priority = 'high';
    message.headers = {
      ...(message.headers || {}),
      'X-Priority': '1 (Highest)',
      'X-MSMail-Priority': 'High',
      Importance: 'High',
    };
  }
  if (m === 'monitoring') {
    return deps.resend().sendViaResend({
      from: message.from,
      to: message.to,
      cc: message.cc,
      bcc: message.bcc,
      replyTo: message.replyTo,
      subject: message.subject,
      html: message.html,
      text: message.text,
      attachments: message.attachments,
      headers: message.headers,
    });
  }
  const t = deps.smtpTransport();
  if (!t) throw notConfiguredError('appointments');
  const r = await t.sendMail(message);
  return { messageId: r.messageId };
}

module.exports = {
  MODULES,
  PROVIDER_FOR,
  NOT_CONFIGURED,
  NOT_SET_UP,
  emailFailureReason,
  getTransporter,
  verifySmtp,
  sendEmail,
  senderName,
  isConfiguredFor,
  statusFor,
  verifyFor,
  nameFor,
  fromFor,
  _deps: deps,
};
