const crypto = require('crypto');
const nodemailer = require('nodemailer');
const env = require('../config/env');
const Setting = require('../models/Setting');
const { DEFAULT_FROM_NAME, buildFrom, prepareHtml, htmlToText } = require('./emailFormat');

// Outgoing email for the whole app. Two providers, one entry point:
//   smtp   nodemailer over SMTP_HOST / SMTP_FROM (the original path)
//   resend Resend's REST API (services/resend.js) over RESEND_API_KEY / RESEND_FROM
// Settings → Email provider picks 'smtp', 'resend' or 'auto' (= Resend when
// its key is set, else SMTP). Everything a message carries is shaped here the
// same way for both providers (From line, link colours, hidden tail token,
// plain-text part, high-importance headers), so switching provider changes
// nothing a homeowner sees.
//
// Dormant-safe: with neither provider configured sendEmail throws a clear
// Error('No email provider configured …') and the callers' existing
// error handling reports it; nothing crashes at require time.

const PROVIDERS = Object.freeze(['auto', 'smtp', 'resend']);

let transporter = null;

// Injectable for tests (no DB, no network).
const deps = {
  getSetting: () => Setting.getSingleton(),
  resend: () => require('./resend'),
};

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

async function verifySmtp() {
  const t = getTransporter();
  if (!t) return { ok: false, message: 'SMTP not configured' };
  try {
    await t.verify();
    return { ok: true, message: 'SMTP connection OK' };
  } catch (err) {
    return { ok: false, message: err.message || String(err) };
  }
}

// ---------------------------------------------------------------------------
// Provider choice (pure)
// ---------------------------------------------------------------------------

/**
 * Which provider a Setting.email.provider value resolves to (pure).
 * @param {string} settingValue 'auto' | 'smtp' | 'resend' (anything else = auto)
 * @param {{smtp: {configured: boolean}, resend: {configured: boolean}}} [e] env (tests inject)
 * @returns {'smtp'|'resend'}
 */
function chooseProvider(settingValue, e = env) {
  const v = PROVIDERS.includes(settingValue) ? settingValue : 'auto';
  if (v === 'auto') return e && e.resend && e.resend.configured ? 'resend' : 'smtp';
  return v;
}

/** Can anything send email at all? (pure given env) */
function isEmailConfigured(e = env) {
  return Boolean((e.smtp && e.smtp.configured) || (e.resend && e.resend.configured));
}

/**
 * The effective provider for a Setting document (or none → 'auto').
 * @param {object} [setting] Setting doc / lean
 * @returns {{provider: 'smtp'|'resend', mode: 'auto'|'smtp'|'resend', configured: boolean, from: string, anyConfigured: boolean}}
 */
function providerInfo(setting) {
  const raw = setting && setting.email && setting.email.provider;
  const mode = PROVIDERS.includes(raw) ? raw : 'auto';
  const provider = chooseProvider(mode);
  const configured = provider === 'resend' ? Boolean(env.resend.configured) : Boolean(env.smtp.configured);
  return {
    provider,
    mode,
    configured,
    from: (provider === 'resend' ? env.resend.from : env.smtp.from) || '',
    anyConfigured: isEmailConfigured(),
  };
}

async function loadSetting() {
  try {
    return await deps.getSetting();
  } catch {
    return null;
  }
}

// The sender name from Settings → Email. Blank there means "use the name in
// the FROM address, if any"; a database hiccup falls back to the default.
// Pass the Setting you already loaded to save a read.
async function senderName(setting) {
  const s = setting === undefined ? await loadSetting() : setting;
  if (!s) return DEFAULT_FROM_NAME;
  return s.emailFromName ?? DEFAULT_FROM_NAME;
}

/**
 * "Test" button in Settings: verify whichever provider is in effect.
 * @returns {Promise<{ok: boolean, message: string, provider: 'smtp'|'resend'}>}
 */
async function verifyEmailProvider() {
  const info = providerInfo(await loadSetting());
  if (info.provider === 'resend') {
    const r = await deps.resend().verifyResend();
    return { ...r, provider: 'resend' };
  }
  const r = await verifySmtp();
  return { ...r, provider: 'smtp' };
}

// `cc` takes the other buyers on a lot: one email, the first buyer on To and
// the rest CC'd. Every link is forced blue (so a clicked link doesn't turn
// purple), each send carries a hidden token so Gmail never folds the
// signature away as "repeated content", and the plain-text part is built from
// the HTML unless the template has its own.
//
// `bcc` (string or list) and `attachments` (nodemailer attachment objects,
// e.g. { filename, content: Buffer, contentType }) pass straight through —
// the alarm monitoring emails BCC the internal contracts inbox and attach the
// signed agreement. `fromName` overrides the Settings sender name for one
// message (the monitoring brand name on contract emails).
async function sendEmail({ to, cc, bcc, replyTo, subject, html, text, highImportance, attachments, fromName }) {
  if (!isEmailConfigured()) {
    throw new Error('No email provider configured (set SMTP_HOST + SMTP_FROM, or RESEND_API_KEY + RESEND_FROM)');
  }
  const setting = await loadSetting();
  const info = providerInfo(setting);
  if (!info.configured) {
    throw new Error(
      info.provider === 'resend'
        ? 'Resend is not configured (set RESEND_API_KEY and RESEND_FROM), or switch the email provider to SMTP in Settings'
        : 'SMTP is not configured (set SMTP_HOST and SMTP_FROM), or switch the email provider to Resend in Settings'
    );
  }
  const name = String(fromName || '').trim() || (await senderName(setting));
  const message = {
    from: buildFrom(info.from, name),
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
  if (info.provider === 'resend') {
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
  const t = getTransporter();
  if (!t) throw new Error('SMTP not configured');
  const r = await t.sendMail(message);
  return { messageId: r.messageId };
}

module.exports = {
  PROVIDERS,
  getTransporter,
  verifySmtp,
  verifyEmailProvider,
  sendEmail,
  senderName,
  chooseProvider,
  isEmailConfigured,
  providerInfo,
  _deps: deps,
};
