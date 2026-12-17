const axios = require('axios');
const env = require('../config/env');

// Resend (https://resend.com): the provider for Alarm Monitoring email, and
// only that. mailer.sendEmail({ module: 'monitoring' }) shapes the message and
// sends it here; Genius Appointments email never comes this way (SMTP only),
// and nothing here falls back to SMTP. This module only knows how to talk to
// the Resend REST API:
//   POST /emails   one message; attachments travel as base64 `content`
//   GET  /domains  the health check behind "Test Resend" in Alarm Monitoring
//                  settings (mailer.verifyFor('monitoring'))
//
// Invariants: the API key is read from env at call time and appears ONLY in
// the Authorization header — never in a log line, an error message or a
// returned object. Errors are turned into short, actionable messages
// (401/403 → "check RESEND_API_KEY", unverified domain → say which domain).
// 30 s timeout. HTTP goes through _deps.request so tests inject a fake
// transport (no network).
//
// The sender is RESEND_FROM and nothing else (senderAddress / isConfigured,
// which mailer.js routes on): config/env.js reads env.resend.from from
// RESEND_FROM only (before the modules were split it filled a blank
// RESEND_FROM with SMTP_FROM, the Genius Appointments mailbox). A blank
// RESEND_FROM means Resend is not configured, whatever SMTP_FROM holds, and
// Alarm Monitoring never sends as (or shows) the appointments mailbox; as a
// second line of defence, isSmtpFallback also ignores an env.resend.from that
// equals SMTP_FROM while RESEND_FROM itself is blank (an env object built the
// old way).
//
// Owner: S3 (tests: contractResend.test.js).

const API_BASE = 'https://api.resend.com';
const TIMEOUT_MS = 30 * 1000;
const MAX_RECIPIENTS = 50;

const deps = {
  // (opts) → Promise<{status, data}> for ANY HTTP status; throws only for
  // network-level failures (DNS, refused, timeout).
  request: (opts) => axios({ ...opts, timeout: TIMEOUT_MS, validateStatus: () => true }).then((r) => ({ status: r.status, data: r.data })),
};

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** "a@x.com, b@x.com" | ['a@x.com'] → ['a@x.com', 'b@x.com'] (trimmed, deduped, ≤ 50). */
function toAddressList(v) {
  const list = (Array.isArray(v) ? v : [v]).flatMap((a) => String(a == null ? '' : a).split(',')).map((a) => a.trim()).filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const a of list) {
    const key = a.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(a);
  }
  return out.slice(0, MAX_RECIPIENTS);
}

// RFC 5322 display names with specials must be quoted ("Doe, Jane" <j@x>).
const NEEDS_QUOTES = /[",;:<>@\\()[\]]/;

/** nodemailer-style from ({name, address} or string) → 'Name <address>' for the API. */
function formatAddress(from) {
  if (!from) return '';
  if (typeof from === 'string') return from.trim();
  const address = String(from.address || '').trim();
  const name = String(from.name || '').replace(/[\r\n]+/g, ' ').trim();
  if (!address) return '';
  if (!name) return address;
  const display = NEEDS_QUOTES.test(name) ? `"${name.replace(/(["\\])/g, '\\$1')}"` : name;
  return `${display} <${address}>`;
}

/** The domain part of 'Name <a@b.com>' / 'a@b.com' (lower-case), '' when none. */
function domainOf(address) {
  const s = String(address || '');
  const m = /<([^>]+)>/.exec(s);
  const addr = (m ? m[1] : s).trim();
  const at = addr.lastIndexOf('@');
  return at < 0 ? '' : addr.slice(at + 1).trim().toLowerCase();
}

/** nodemailer attachments → Resend attachments (base64 content). */
function toAttachments(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const a of list) {
    if (!a) continue;
    let content = a.content;
    if (content == null && a.path) {
      // Only remote URLs are meaningful to Resend; we never attach local files.
      if (/^https?:\/\//i.test(String(a.path))) {
        out.push({ filename: a.filename || 'attachment', path: String(a.path) });
      }
      continue;
    }
    if (content == null) continue;
    if (!Buffer.isBuffer(content)) content = Buffer.from(String(content), a.encoding === 'base64' ? 'base64' : 'utf8');
    const item = { filename: a.filename || 'attachment', content: content.toString('base64') };
    if (a.contentType) item.content_type = a.contentType;
    out.push(item);
  }
  return out;
}

/**
 * The POST /emails body for one message (pure). `from` is what mailer built
 * (buildFrom → {name, address} or a bare string).
 */
function buildPayload({ from, to, cc, bcc, replyTo, subject, html, text, attachments, headers, tags }) {
  const payload = {
    from: formatAddress(from),
    to: toAddressList(to),
    subject: String(subject == null ? '' : subject),
  };
  const ccList = toAddressList(cc);
  const bccList = toAddressList(bcc);
  const replyList = toAddressList(replyTo);
  if (ccList.length) payload.cc = ccList;
  if (bccList.length) payload.bcc = bccList;
  if (replyList.length) payload.reply_to = replyList;
  if (html) payload.html = String(html);
  if (text) payload.text = String(text);
  if (headers && typeof headers === 'object') {
    const h = {};
    for (const [k, v] of Object.entries(headers)) if (v != null && String(v).trim()) h[String(k)] = String(v);
    if (Object.keys(h).length) payload.headers = h;
  }
  const att = toAttachments(attachments);
  if (att.length) payload.attachments = att;
  if (Array.isArray(tags) && tags.length) payload.tags = tags;
  return payload;
}

/**
 * HTTP status + Resend error body → a short message for staff (pure). Never
 * echoes the key; the body's own message is kept (truncated) because it names
 * the actual problem ("The example.com domain is not verified").
 */
function mapResendError(status, data) {
  const body = data && typeof data === 'object' ? data : {};
  const detail = String(body.message || body.error || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  const name = body.name ? String(body.name) : '';
  const about = (re) => re.test(detail) || re.test(name);
  if (status === 401 || status === 403) {
    if (about(/domain|from address|from_address|not verified|sender/i)) {
      return `Resend refused the sender${detail ? `: ${detail}` : ''}. Verify the RESEND_FROM domain in the Resend dashboard.`;
    }
    return `Resend rejected the API key (HTTP ${status}${name ? `, ${name}` : ''}). Check RESEND_API_KEY in .env.`;
  }
  if (status === 429) return 'Resend rate limit reached; try again in a moment.';
  if (status === 400 || status === 422) return `Resend rejected the message${detail ? `: ${detail}` : ` (HTTP ${status})`}.`;
  if (status === 404) return `Resend endpoint not found (HTTP 404)${detail ? `: ${detail}` : ''}.`;
  if (status >= 500) return `Resend is unavailable right now (HTTP ${status}); try again later.`;
  return `Resend error (HTTP ${status})${detail ? `: ${detail}` : ''}.`;
}

/**
 * What the domains list says about our sender (pure).
 * @param {Array<{name: string, status: string}>} domains  GET /domains → data.data
 * @param {string} from  RESEND_FROM (senderAddress())
 * @returns {{ok: boolean, message: string}}
 */
function summarizeDomains(domains, from) {
  const list = Array.isArray(domains) ? domains : [];
  const domain = domainOf(from);
  if (!domain) return { ok: false, message: 'RESEND_FROM is not a valid sender address' };
  if (domain === 'resend.dev') return { ok: true, message: 'Resend connection OK (resend.dev test sender: only your own inbox can receive)' };
  const row = list.find((d) => String(d && d.name || '').toLowerCase() === domain);
  if (!row) {
    return { ok: false, message: `Resend connection OK, but ${domain} is not added to your Resend account (${list.length} domain${list.length === 1 ? '' : 's'} found)` };
  }
  const status = String(row.status || '').toLowerCase();
  if (status === 'verified') return { ok: true, message: `Resend connection OK — ${domain} verified` };
  return { ok: false, message: `Resend connection OK, but ${domain} is ${status || 'not verified'} in Resend; emails will be refused until it is verified` };
}

// ---------------------------------------------------------------------------
// Configuration: RESEND_API_KEY + RESEND_FROM (read at call time)
// ---------------------------------------------------------------------------

// Is env.resend.from SMTP_FROM standing in for a blank RESEND_FROM, the way
// config/env.js used to build it? config/env.js no longer does, so this only
// guards an env object built the old way (see the header). An explicit
// RESEND_FROM always counts, even when it names the same mailbox as SMTP_FROM.
function isSmtpFallback() {
  if (String(process.env.RESEND_FROM || '').trim()) return false;
  const smtpFrom = String(process.env.SMTP_FROM || '').trim();
  return Boolean(smtpFrom) && String(env.resend.from || '').trim() === smtpFrom;
}

/** Alarm Monitoring's sender: RESEND_FROM as configured, '' when it is not set. */
function senderAddress() {
  return isSmtpFallback() ? '' : String(env.resend.from || '');
}

/** Can we send through Resend? RESEND_API_KEY and RESEND_FROM set; SMTP_FROM never counts. */
function isConfigured() {
  return Boolean(env.resend.configured) && !isSmtpFallback();
}

// ---------------------------------------------------------------------------
// API calls
// ---------------------------------------------------------------------------

function notConfigured() {
  const err = new Error('Resend is not configured (set RESEND_API_KEY and RESEND_FROM in .env)');
  err.code = 'not_configured';
  return err;
}

function authHeaders() {
  return { Authorization: `Bearer ${env.resend.apiKey}`, 'Content-Type': 'application/json' };
}

// Network-level failure → a plain Error with no request details attached (an
// axios error object carries the request config, headers included).
function transportError(err) {
  const code = err && err.code ? ` (${err.code})` : '';
  const e = new Error(`Resend request failed${code}: ${(err && err.message) || 'network error'}`.slice(0, 300));
  e.code = 'email_failed';
  return e;
}

/**
 * Send one message through Resend.
 * @param {{from: string|{name: string, address: string}, to: string|string[], cc?: string|string[], bcc?: string|string[],
 *   replyTo?: string|string[], subject: string, html?: string, text?: string,
 *   attachments?: Array<{filename: string, content: Buffer|string, contentType?: string}>, headers?: object}} message
 * @returns {Promise<{messageId: string}>}
 * @throws Error with a clear message (code 'not_configured' | 'email_failed')
 */
async function sendViaResend(message) {
  if (!isConfigured()) throw notConfigured();
  const payload = buildPayload(message);
  if (!payload.from) throw new Error('Resend: no sender address (RESEND_FROM)');
  if (!payload.to.length) throw new Error('Resend: no recipient');
  let r;
  try {
    r = await deps.request({ method: 'POST', url: `${API_BASE}/emails`, headers: authHeaders(), data: payload, timeout: TIMEOUT_MS });
  } catch (err) {
    throw transportError(err);
  }
  if (r.status < 200 || r.status >= 300) {
    const e = new Error(mapResendError(r.status, r.data));
    e.code = 'email_failed';
    e.httpStatus = r.status;
    throw e;
  }
  return { messageId: (r.data && r.data.id) || '' };
}

/**
 * True when Resend refused GET /domains only because the key is a "Sending
 * access" key: Resend answers 401 with name `restricted_api_key` (pure). Such
 * a key can still send (POST /emails), which is all Alarm Monitoring needs,
 * so it must not fail the Settings check the way a wrong key does.
 * @param {number} status
 * @param {object} data  Resend error body ({name, message, statusCode})
 * @returns {boolean}
 */
function isRestrictedKey(status, data) {
  if (status !== 401 || !data || typeof data !== 'object') return false;
  return String(data.name || data.code || '').trim().toLowerCase() === 'restricted_api_key';
}

/**
 * Health check for Settings: can we authenticate, and is the sender domain
 * verified? Never throws. A sending-only key cannot list domains, so it gets
 * `{ok: true, restricted: true}` and a message saying the domain check was
 * skipped (the test email still goes; Resend itself refuses an unverified
 * domain at send time with a clear error).
 * @returns {Promise<{ok: boolean, message: string, restricted?: boolean}>}
 */
async function verifyResend() {
  if (!isConfigured()) return { ok: false, message: 'Resend is not configured (RESEND_API_KEY and RESEND_FROM)' };
  let r;
  try {
    r = await deps.request({ method: 'GET', url: `${API_BASE}/domains`, headers: authHeaders(), timeout: TIMEOUT_MS });
  } catch (err) {
    return { ok: false, message: transportError(err).message };
  }
  if (isRestrictedKey(r.status, r.data)) {
    const domain = domainOf(senderAddress());
    if (!domain) return { ok: false, message: 'RESEND_FROM is not a valid sender address' };
    return {
      ok: true,
      restricted: true,
      message: `Resend key accepted (sending access only), so the domain check was skipped. Make sure ${domain} is verified in the Resend dashboard.`,
    };
  }
  if (r.status < 200 || r.status >= 300) return { ok: false, message: mapResendError(r.status, r.data) };
  const domains = r.data && Array.isArray(r.data.data) ? r.data.data : [];
  return summarizeDomains(domains, senderAddress());
}

module.exports = {
  API_BASE,
  TIMEOUT_MS,
  MAX_RECIPIENTS,
  sendViaResend,
  verifyResend,
  senderAddress,
  isConfigured,
  // pure helpers (tests, mailer)
  toAddressList,
  formatAddress,
  domainOf,
  toAttachments,
  buildPayload,
  mapResendError,
  summarizeDomains,
  isRestrictedKey,
  _deps: deps,
};
