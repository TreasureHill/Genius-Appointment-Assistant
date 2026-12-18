const env = require('../../config/env');
const { splitRecipients, htmlToText, decodeEntities } = require('../emailFormat');
const { formatInTimezone, resolveScheduleTimezone, DEFAULT_TIMEZONE } = require('../sendWindow');
const {
  resolveBrand,
  textOn,
  linkColorFor,
  contrastRatio,
  mix,
  normalizeColor,
  BRAND_DEFAULTS,
  logoInk,
  logoNeedsPlate,
  PLATE_COLOR,
} = require('./templateDefaults');
const Handlebars = require('handlebars');

// Alarm monitoring contract emails — our own emails (Stripe's receipts /
// renewal reminders are switched off) so the toggles work.
//
// Owner: S3 (templates / emails / PDFs). Tests: contractEmails.test.js.
// Design: docs/clients-portal-design.md §6.
//
// Every email is the branded shell (brandLayout, §6.1: table-based 600 px,
// hidden preheader, logo or company-name header, white card, contact line,
// "Regards", footer with the legal name, address, phone, email, website and
// the locked "You are receiving this email about …" line) around a body
// rendered from a template: the stored DocumentTemplate `email_<kind>` when
// one is enabled (templates.renderEmail), else the code default of the same
// kind. The builders below render templateDefaults.DEFAULTS through
// templates.renderEmailTemplate, so the stored defaults, the previews and
// the fallback all print the same wording. A disabled, missing or broken
// stored template (template_invalid) falls back to the default, with one
// console.warn per kind. Each email has an HTML part and a text part (the
// body rendered again in text mode, plus a plain footer). The sender name
// is brand.emailFromName when set (mailer `fromName`; blank = the name in
// RESEND_FROM, else the company name, never the Genius Appointments sender).
// emailFormat.js is not changed: links are coloured here (brand.linkColor,
// underlined), so mailer.prepareHtml leaves them alone.
//
// sendContractEmail is the ONLY way contract code sends mail:
//  - calls mailer.sendEmail directly with module 'monitoring' — NEVER the
//    Outbox (the sender worker cancels outbox rows for lots in STOP_STATUSES,
//    e.g. 'completed'). Alarm Monitoring email goes through Resend only: the
//    default deps.sendEmail forces the module, so a contract email can never
//    leave through the Genius Appointments SMTP mailbox
//  - default recipients: emailFormat.splitRecipients(signer emails) → To the
//    primary purchaser, CC the co-buyers; BCC Setting.alarm.contractsCcEmail.
//    PERSONAL_LINK_KINDS (a personal link, a signing link, the signed copy or
//    a security notice) go to ONE address — `to`, else the first signer —
//    with no CC and no BCC: a copy in a shared inbox would let its readers
//    claim the account or sign for someone else. admin_alert goes to
//    adminAlertRecipient (contractsCcEmail || the Genius Appointments
//    Setting.owner.email, shown in the alarm settings)
//  - checks the gates below unless force:true
//  - agreement_copy needs the signed PDF in `attachments` (else skipped
//    'no_attachment'): the email exists to deliver that copy (§7.5)
//  - answers { ok:false, skipped:'resend_not_configured' } when Resend is not
//    configured (mailer.isConfiguredFor('monitoring'): RESEND_API_KEY and
//    RESEND_FROM), whatever SMTP_* holds: there is no SMTP fallback, and a
//    blank RESEND_FROM never borrows SMTP_FROM. Nothing is logged then;
//    callers map it to 503 not_configured with mailer.NOT_CONFIGURED.monitoring
//  - writes a MessageLog row (type 'email', lot, project, sendGroup
//    `contract:<id>:<kind>`, isReminder for REMINDER_KINDS; the stored body
//    has every one-time token redacted) and a ContractEvent
//    (EVENT_TYPE_FOR_KIND, others → email_sent; failures → email_failed)
//  - test:true (template editor "Send test"): the subject is prefixed
//    "[Test]", no internal BCC, MessageLog sendGroup `…:<kind>:test` and not a
//    reminder, a plain 'email_sent' event flagged meta.test (never the
//    kind-specific event, so a test never looks like a real invite / receipt).
//    With `draft` ({subject, body}) the unsaved editor text is sent instead
//    of the stored template
//  - NEVER throws: returns { ok:false, error } instead
//  - emails never contain a Stripe Checkout URL (they expire) — link to the
//    portal (portalUrl('/pay?contract=<id>')), which opens a fresh session
//  - emails never contain codes, the call list or setup values (§6.2): the
//    email context has no such groups and validateTemplate refuses them
//
// Gates (force:true skips them — admin manual sends):
//   upcoming_payment, card_expiring : alarm.paymentRemindersEnabled && contract.reminders.enabled
//   receipt                         : alarm.autoSendInvoices && contract.invoiceEmails.enabled
//   payment_failed, payment_action  : alarm.sendFailedPaymentEmails
//   sign_reminder                   : alarm.signRemindersEnabled
//   setup_reminder                  : alarm.setupRemindersEnabled
//   everything else                 : always

const EMAIL_KINDS = Object.freeze([
  'welcome',
  'pay_link',
  'welcome_packet',
  'payment_nudge',
  'upcoming_payment',
  'receipt',
  'payment_failed',
  'card_expiring',
  'password_reset',
  'canceled',
  'admin_alert',
  'sign_request',
  'sign_reminder',
  'agreement_withdrawn',
  'agreement_copy',
  'setup_reminder',
  'setup_received',
  'request_received',
  'cancel_requested',
  'monitoring_started',
  'payment_action',
  'security_notice',
]);

const S = (v) => (v == null ? '' : String(v));

// ---------------------------------------------------------------------------
// Links (pure). One-time tokens always go in the URL fragment (#t=…): the
// fragment never reaches a server log, a proxy or a Referer header.
// ---------------------------------------------------------------------------

/** `${appUrl}/portal${path}` (pure). */
function portalUrl(path = '') {
  const p = String(path || '');
  return `${env.appUrl}/portal${p && !p.startsWith('/') ? '/' : ''}${p}`;
}

// A portal-relative path to continue to after the password is set
// ("/setup?contract=…"). Anything else (another host, "//x", a scheme) is
// dropped, so a link can never send the homeowner off the portal.
function safeNext(next) {
  const n = S(next).trim();
  return /^\/(?!\/)[A-Za-z0-9/_\-.~?=&%]*$/.test(n) ? n : '';
}

/**
 * Personal one-time link (pure). Token goes in the fragment.
 * invite → /portal/set-password#t=…, reset → /portal/reset#t=…
 * @param {string} rawToken
 * @param {'invite'|'reset'} [purpose]
 * @param {{next?: string}} [opts] next = portal path to open once the
 *   password is set (e.g. '/setup?contract=<id>' for the setup reminder);
 *   it is not secret, so it rides in the query
 */
function setPasswordUrl(rawToken, purpose = 'invite', { next } = {}) {
  const page = purpose === 'reset' ? 'reset' : 'set-password';
  const n = safeNext(next);
  return `${portalUrl(`/${page}`)}${n ? `?next=${encodeURIComponent(n)}` : ''}#t=${encodeURIComponent(rawToken)}`;
}

/** Portal pay page for a contract (pure). Safe to put in any email. */
function payUrl(contractId) {
  return portalUrl(`/pay?contract=${encodeURIComponent(String(contractId))}`);
}

/** The signer's personal signing page (pure, §7.2): /portal/sign#t=<token>. */
function signUrl(rawToken) {
  return `${portalUrl('/sign')}#t=${encodeURIComponent(S(rawToken))}`;
}

/** The portal's contacts-and-codes page for a contract (pure, §4.3). */
function setupUrl(contractId) {
  return portalUrl(`/setup?contract=${encodeURIComponent(String(contractId))}`);
}

// ---------------------------------------------------------------------------
// Shared formatting
// ---------------------------------------------------------------------------

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// "October 31, 2026" in the schedule timezone, so a charge at 00:30 UTC isn't
// announced for the previous evening's date in Toronto (or vice versa).
function fmtDate(d, tz) {
  if (!d) return '';
  const date = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(date.getTime())) return '';
  return formatInTimezone(date, tz || DEFAULT_TIMEZONE, {
    weekday: undefined,
    hour: undefined,
    minute: undefined,
    timeZoneName: undefined,
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
}

// Tax name + rate for the amount tables: the contract's own snapshot (what
// the homeowner agreed to), else Settings, else the configured pricing state
// (pricing.getTax, the same source the package quotes use), else Ontario HST.
function taxInfo(contract, setting) {
  const alarm = (setting && setting.alarm) || {};
  const snap = (contract && contract.pricing) || {};
  let configured = { taxBps: 1300, taxLabel: 'HST' };
  try {
    const t = require('./pricing').getTax();
    if (t && Number.isFinite(Number(t.taxBps))) configured = { taxBps: Number(t.taxBps), taxLabel: String(t.taxLabel || '').trim() || 'HST' };
  } catch {
    /* defaults */
  }
  const bps = snap.taxBps != null ? Number(snap.taxBps) : alarm.taxBps != null ? Number(alarm.taxBps) : configured.taxBps;
  const rate = Number.isFinite(bps) ? `${Number((bps / 100).toFixed(2))}%` : '13%';
  return { label: String(alarm.taxLabel || '').trim() || configured.taxLabel, rate };
}

// ---------------------------------------------------------------------------
// The shell (§6.1). Inline styles only (mail clients drop <style>), tables
// for layout (Outlook), Arial/Helvetica set on every text element.
// ---------------------------------------------------------------------------

const FONT_FAMILY = 'font-family:Arial,Helvetica,sans-serif;';
const PAGE_BG = '#F3F4F6';
const INK = '#1F2937';
const MUTED = '#6B7280'; // 4.8:1 on white
const FOOT = '#4B5563'; // 6.9:1 on the page grey (the footer is 12 px)
const RULE = '#E5E7EB';
const LOGO_HEIGHT = 48;
const LOGO_MAX_WIDTH = 220;
const PREHEADER_MAX = 140;

const brandOf = (brand, setting) => (brand && brand.companyName ? brand : resolveBrand(setting));
const colorOf = (b, field) => normalizeColor(b && b[field], BRAND_DEFAULTS[field]);
const linkColorOf = (b) => normalizeColor(b && b.linkColor, '') || linkColorFor(b || {});

// Only these schemes are ever linked; anything else is printed as text.
function isSafeHref(url) {
  return /^(https?:\/\/|mailto:|tel:)/i.test(S(url).trim());
}

// The company name on the header band: the primary colour when it reads
// there (≥ 3:1, large bold text), else black or white.
function headerNameColor(b) {
  const dark = colorOf(b, 'darkColor');
  const primary = colorOf(b, 'primaryColor');
  return contrastRatio(primary, dark) >= 3 ? primary : textOn(dark);
}

/**
 * A link styled as a button in the brand colour (text black or white by
 * contrast), bulletproof (table cell + padded link), the URL repeated
 * underneath for clients that strip the button. Also the
 * {{{button url "Label"}}} helper of the templates — argument order url,
 * label. Pure; escapes both arguments; only https / http / mailto / tel
 * URLs become links.
 * @param {string} url
 * @param {string} label
 * @param {object} [brand] resolved brand (resolveBrand)
 * @param {{text?: boolean}} [opts] text: the simple form used for the text part
 * @returns {string} HTML ('' without a URL)
 */
function buttonHtml(url, label, brand, { text = false } = {}) {
  const u = S(url).trim();
  if (!u) return '';
  const name = S(label).trim() || 'Open';
  const safe = isSafeHref(u);
  if (text) return safe ? `<p><a href="${esc(u)}">${esc(name)}</a></p>` : `<p>${esc(name)}: ${esc(u)}</p>`;
  if (!safe) return `<p style="margin:0 0 16px;">${esc(name)}: ${esc(u)}</p>`;
  const b = brand && brand.primaryColor ? brand : resolveBrand(null);
  const bg = esc(normalizeColor(b.primaryColor, BRAND_DEFAULTS.primaryColor));
  const fg = textOn(bg);
  const button =
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 12px;border-collapse:separate;"><tr>` +
    `<td align="center" bgcolor="${bg}" style="border-radius:6px;background:${bg};">` +
    `<a href="${esc(u)}" target="_blank" style="display:inline-block;background:${bg};color:${fg};${FONT_FAMILY}font-size:16px;font-weight:bold;line-height:20px;` +
    `text-decoration:none;padding:13px 28px;border-radius:6px;">${esc(name)}</a></td></tr></table>`;
  const copy = /^https?:/i.test(u)
    ? `<p style="margin:0 0 20px;${FONT_FAMILY}font-size:12px;line-height:1.5;color:${MUTED};word-break:break-all;">Or copy this link: ` +
      `<a href="${esc(u)}" target="_blank" style="color:${linkColorOf(b)};text-decoration:underline;">${esc(u)}</a></p>`
    : '';
  return button + copy;
}

/**
 * {{#callout title="…"}}…{{/callout}}: a tinted box with a brand-colour
 * left border (pure). `inner` is already-rendered template HTML; the title
 * is escaped.
 */
function calloutHtml(title, inner, brand, { text = false } = {}) {
  const t = S(title).trim();
  const body = S(inner).trim();
  if (!t && !body) return '';
  if (text) return `<p>${t ? `${esc(t)}<br>` : ''}${body}</p>`;
  const b = brand && brand.primaryColor ? brand : resolveBrand(null);
  const primary = normalizeColor(b.primaryColor, BRAND_DEFAULTS.primaryColor);
  const tint = mix(primary, '#FFFFFF', 0.9);
  return (
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 20px;border-collapse:separate;"><tr>` +
    `<td bgcolor="${tint}" style="background:${tint};border-left:4px solid ${primary};border-radius:4px;padding:14px 18px;${FONT_FAMILY}font-size:15px;line-height:1.6;color:${INK};">` +
    (t ? `<p style="margin:0 0 4px;${FONT_FAMILY}font-weight:bold;color:#111827;">${esc(t)}</p>` : '') +
    `${body}</td></tr></table>`
  );
}

/** {{{fact "Label" value}}}: one label / value row of a facts table (pure; '' without a value). */
function factHtml(label, value, { bold = false, text = false } = {}) {
  const v = S(value).trim();
  if (!v) return '';
  const l = S(label).trim();
  if (text) return `${l ? `${esc(l)}: ` : ''}${esc(v)}<br>`;
  const weight = bold ? 'font-weight:bold;color:#111827;' : `color:${INK};`;
  // The label never wraps; a value long enough to wrap reads left-aligned
  // (a ragged right-aligned sentence is hard to read).
  const align = v.length > 48 ? 'left' : 'right';
  return (
    `<tr><td style="padding:9px 16px 9px 0;border-bottom:1px solid ${RULE};${FONT_FAMILY}font-size:14px;line-height:1.4;color:${MUTED};vertical-align:top;white-space:nowrap;">${esc(l)}</td>` +
    `<td align="${align}" style="padding:9px 0;border-bottom:1px solid ${RULE};${FONT_FAMILY}font-size:14px;line-height:1.4;${weight}text-align:${align};vertical-align:top;">${esc(v)}</td></tr>`
  );
}

/** {{#facts}}…{{/facts}}: the table around fact rows (pure; '' when every row was empty). */
function factsHtml(rows, { text = false } = {}) {
  const inner = S(rows).trim();
  if (!inner) return '';
  if (text) return `<p>${inner}</p>`;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 20px;border-collapse:collapse;border-top:1px solid ${RULE};">${inner}</table>`;
}

/** {{{divider}}}: a thin rule (pure). */
function dividerHtml({ text = false } = {}) {
  if (text) return '<hr>';
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 20px;"><tr><td style="border-top:1px solid ${RULE};font-size:1px;line-height:1px;">&nbsp;</td></tr></table>`;
}

// The hidden inbox preview: the first real sentence of the body (not the
// greeting, never a paragraph holding a one-time link), at most 140 chars.
function preheaderFrom(bodyHtml) {
  const re = /<p\b[^>]*>([\s\S]*?)<\/p>/gi;
  let m;
  while ((m = re.exec(S(bodyHtml)))) {
    if (m[1].includes('#t=')) continue;
    const t = decodeEntities(m[1].replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (!t || /^(dear\b[^.]*,|hello,?|hi\b[^.]*,)$/i.test(t)) continue;
    if (t.length <= PREHEADER_MAX) return t;
    const cut = t.slice(0, PREHEADER_MAX - 1);
    return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 60)).replace(/[\s,;:.]+$/, '')}…`;
  }
  return '';
}

// Every <a> without its own colour gets the brand link colour, underlined
// (emailFormat.styleLinks would otherwise paint it #0000EE).
function colorLinks(html, color) {
  return S(html).replace(/<a\b([^>]*)>/gi, (tag, attrs) => {
    const style = attrs.match(/\bstyle\s*=\s*(["'])([\s\S]*?)\1/i);
    if (style && /(^|;)\s*color\s*:/i.test(style[2])) return tag;
    if (style) return tag.replace(style[0], `style=${style[1]}color:${color};text-decoration:underline;${style[2]}${style[1]}`);
    return `<a${attrs} style="color:${color};text-decoration:underline;">`;
  });
}

// Outlook does not inherit the font into paragraphs, list items and nested
// table cells: set it on each one that has none.
function addFonts(html) {
  return S(html).replace(/<(p|li|td|th|h[1-3])\b([^>]*)>/gi, (tag, name, attrs) => {
    const style = attrs.match(/\bstyle\s*=\s*(["'])([\s\S]*?)\1/i);
    if (style && /font-family\s*:/i.test(style[2])) return tag;
    if (style) return tag.replace(style[0], `style=${style[1]}${FONT_FAMILY}${style[2]}${style[1]}`);
    return `<${name}${attrs} style="${FONT_FAMILY}">`;
  });
}

// Phone numbers never break at their hyphens ("1-" / "844-…" on two lines).
const NOWRAP = 'white-space:nowrap;';
const keepWhole = (html, nowrap) => (nowrap ? `<span style="${NOWRAP}">${html}</span>` : html);

function footLink(href, label, { nowrap = false } = {}) {
  return isSafeHref(href)
    ? `<a href="${esc(href)}" target="_blank" style="color:${FOOT};text-decoration:underline;${nowrap ? NOWRAP : ''}">${esc(label)}</a>`
    : keepWhole(esc(label), nowrap);
}

const phoneHrefOf = (b) => S(b.phoneHref) || (S(b.phoneDigits) ? `tel:+${S(b.phoneDigits).replace(/\D/g, '')}` : '');
const websiteHrefOf = (b) => S(b.websiteUrl) || (S(b.website) ? (/^https?:\/\//i.test(b.website) ? b.website : `https://${b.website}`) : '');
// The §6.1 locked line; a legal name ending in a period ("Acme Alarms Inc.")
// does not get a second one.
const lockedLine = (b) => `You are receiving this email about your alarm monitoring agreement with ${(S(b.legalName) || S(b.companyName)).replace(/\.+$/, '')}.`;

function contactHtml(b) {
  const parts = [];
  if (b.phone) parts.push(footLinkInk(phoneHrefOf(b), b.phone, b, { nowrap: true }));
  if (b.email) parts.push(footLinkInk(`mailto:${b.email}`, b.email, b));
  return parts.length ? `Questions? Reply to this email or contact us at ${parts.join(' or ')}.` : 'Questions? Simply reply to this email.';
}
function footLinkInk(href, label, b, { nowrap = false } = {}) {
  return isSafeHref(href)
    ? `<a href="${esc(href)}" target="_blank" style="color:${linkColorOf(b)};text-decoration:underline;${nowrap ? NOWRAP : ''}">${esc(label)}</a>`
    : keepWhole(esc(label), nowrap);
}
function contactText(b) {
  const parts = [b.phone, b.email].map(S).filter(Boolean);
  return parts.length ? `Questions? Reply to this email or contact us at ${parts.join(' or ')}.` : 'Questions? Simply reply to this email.';
}

/**
 * The brand shell around an email body (pure, §6.1). Homeowner emails get
 * the contact line, "Regards, <company>" and the full footer (legal name,
 * address, phone · email · website, the locked line, the agreement number);
 * minimal:true (internal alerts) keeps the header and a staff footer only.
 * @param {string} bodyHtml the rendered template body
 * @param {{brand?: object, contract?: object, setting?: object, minimal?: boolean,
 *   logo?: {url: string, width: number, height: number}|null, preheader?: string}} [a]
 *   logo: from emailLogoFrom (PNG/JPEG on an https APP_URL), else the
 *   company name is printed; a dark see-through logo sits on a light plate
 * @returns {string} HTML starting with '<div'
 */
function brandLayout(bodyHtml, { brand, contract, setting, minimal = false, logo = null, preheader } = {}) {
  const b = brandOf(brand, setting);
  const company = S(b.companyName);
  const legal = S(b.legalName) || company;
  const dark = colorOf(b, 'darkColor');
  const primary = colorOf(b, 'primaryColor');
  const nameColor = headerNameColor(b);
  const number = contract && contract.number ? S(contract.number) : '';
  const pre = preheader != null ? S(preheader) : preheaderFrom(bodyHtml);

  // https only: mail clients block http images (emailLogoFrom checks too).
  const hasLogo = Boolean(logo && logo.url && /^https:\/\//i.test(S(logo.url)) && isSafeHref(logo.url));
  // A dark logo on the dark header sits on a light plate (R6-10), as in the PDFs.
  const plate = hasLogo && logoNeedsPlate(logo.ink || null, dark);
  const logoImg = hasLogo
    ? `<img src="${esc(logo.url)}" width="${Number(logo.width) || ''}" height="${Number(logo.height) || ''}" alt="${esc(company)}" ` +
      `style="display:block;border:0;outline:none;text-decoration:none;width:${Number(logo.width)}px;height:${Number(logo.height)}px;max-width:100%;${FONT_FAMILY}font-size:20px;font-weight:bold;color:${plate ? INK : nameColor};">`
    : '';
  const brandMark = !hasLogo
    ? `<span style="${FONT_FAMILY}font-size:20px;line-height:28px;font-weight:bold;color:${nameColor};">${esc(company)}</span>`
    : plate
      ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;"><tr>` +
        `<td bgcolor="${PLATE_COLOR}" style="background:${PLATE_COLOR};padding:8px 12px;border-radius:6px;">${logoImg}</td></tr></table>`
      : logoImg;

  const closing = minimal
    ? ''
    : `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:12px 0 0;"><tr><td style="border-top:1px solid ${RULE};padding:20px 0 0;${FONT_FAMILY}font-size:14px;line-height:1.6;color:${FOOT};">` +
      `<p style="margin:0 0 16px;">${contactHtml(b)}</p>` +
      `<p style="margin:0;color:${INK};">Regards,<br><strong>${esc(company)}</strong></p></td></tr></table>`;

  const footer = [];
  if (minimal) {
    footer.push(`<p style="margin:0 0 4px;">Internal alert from the ${esc(company)} alarm monitoring system.</p>`);
  } else {
    footer.push(`<p style="margin:0 0 4px;font-weight:bold;">${esc(legal)}</p>`);
    if (b.address) footer.push(`<p style="margin:0 0 4px;">${esc(b.address)}</p>`);
    const contacts = [];
    if (b.phone) contacts.push(footLink(phoneHrefOf(b), b.phone, { nowrap: true }));
    if (b.email) contacts.push(footLink(`mailto:${b.email}`, b.email));
    if (b.website) contacts.push(footLink(websiteHrefOf(b), b.website));
    if (contacts.length) footer.push(`<p style="margin:0 0 4px;">${contacts.join(' · ')}</p>`);
    footer.push(`<p style="margin:12px 0 4px;">${esc(lockedLine(b))}</p>`);
  }
  if (number) footer.push(`<p style="margin:0;">Agreement ${esc(number)}</p>`);

  const card = addFonts(colorLinks(S(bodyHtml), linkColorOf(b)));
  return (
    `<div style="margin:0;padding:0;background:${PAGE_BG};">` +
    (pre
      ? `<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;color:${PAGE_BG};">${esc(pre)}</div>`
      : '') +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${PAGE_BG}" style="background:${PAGE_BG};"><tr><td align="center" style="padding:24px 12px;">` +
    `<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;border-collapse:separate;">` +
    `<tr><td bgcolor="${dark}" style="background:${dark};padding:${plate ? '12px' : '20px'} 32px;border-radius:8px 8px 0 0;">${brandMark}</td></tr>` +
    `<tr><td bgcolor="${primary}" style="background:${primary};height:4px;font-size:4px;line-height:4px;">&nbsp;</td></tr>` +
    `<tr><td bgcolor="#FFFFFF" style="background:#FFFFFF;padding:32px 32px 28px;${FONT_FAMILY}font-size:15px;line-height:1.6;color:${INK};border-radius:0 0 8px 8px;">\n` +
    `${card}\n${closing}</td></tr>` +
    `<tr><td align="center" style="padding:20px 32px 8px;${FONT_FAMILY}font-size:12px;line-height:1.6;color:${FOOT};text-align:center;">${footer.join('')}</td></tr>` +
    `</table></td></tr></table></div>`
  );
}

/**
 * The text/plain part (pure): the body rendered in text mode (helpers emit
 * simple HTML, see buttonHtml) through emailFormat.htmlToText, then the
 * contact line, "Regards" and the plain footer.
 * @param {string} bodyHtml the body rendered with {textPart: true}
 * @param {{brand?: object, contract?: object, setting?: object, minimal?: boolean}} [a]
 * @returns {string}
 */
function textLayout(bodyHtml, { brand, contract, setting, minimal = false } = {}) {
  const b = brandOf(brand, setting);
  const number = contract && contract.number ? S(contract.number) : '';
  const parts = [htmlToText(S(bodyHtml))];
  if (!minimal) parts.push(contactText(b), `Regards,\n${S(b.companyName)}`);
  const foot = ['--'];
  if (minimal) {
    foot.push(`Internal alert from the ${S(b.companyName)} alarm monitoring system.`);
  } else {
    foot.push(S(b.legalName) || S(b.companyName));
    if (b.address) foot.push(S(b.address));
    const contacts = [b.phone, b.email, b.website].map(S).filter(Boolean);
    if (contacts.length) foot.push(contacts.join(' · '));
    foot.push(lockedLine(b));
  }
  if (number) foot.push(`Agreement ${number}`);
  parts.push(foot.join('\n'));
  return `${parts.filter((p) => S(p).trim()).join('\n\n')}\n`;
}

// ---------------------------------------------------------------------------
// The logo in the header (§6.1): only a PNG or JPEG served over https —
// mail clients block http images and many cannot show SVG or WebP.
// ---------------------------------------------------------------------------

/**
 * Pixel size of a PNG or JPEG buffer (pure), null for anything else.
 * @param {Buffer} buf
 * @returns {{type: 'png'|'jpeg', width: number, height: number}|null}
 */
function imageSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  if (buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) {
    return { type: 'png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) return null;
      const marker = buf[i + 1];
      if (marker === 0xff) {
        i += 1; // fill byte
        continue;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        i += 2; // markers without a length
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) return null; // end / scan data before any frame header
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { type: 'jpeg', height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      i += 2 + len;
    }
  }
  return null;
}

/**
 * The header logo for emails (pure): { url, width, height, ink } with the
 * height fixed at 48 px (width proportional, at most 220 px; ink: the
 * logoInk profile behind the light-plate choice), or null when APP_URL
 * is not https or the image is not a PNG / JPEG. The URL carries the
 * content hash so a new upload is never served from a stale cache.
 * @param {{buffer: Buffer, sha256?: string}|null} logo branding.getLogo()
 * @param {{appUrl?: string}} [opts]
 */
function emailLogoFrom(logo, { appUrl = env.appUrl } = {}) {
  const base = S(appUrl).replace(/\/+$/, '');
  if (!logo || !/^https:\/\//i.test(base)) return null;
  const size = imageSize(logo.buffer);
  if (!size || !size.width || !size.height) return null;
  let height = LOGO_HEIGHT;
  let width = Math.round((size.width * height) / size.height);
  if (width > LOGO_MAX_WIDTH) {
    width = LOGO_MAX_WIDTH;
    height = Math.max(1, Math.round((size.height * width) / size.width));
  }
  const { logoUrl } = require('./branding');
  // ink: what brandLayout needs to decide on the light plate (logoNeedsPlate).
  return { url: `${base}${logoUrl({ version: S(logo.sha256).slice(0, 12) })}`, width, height, ink: logoInk(logo.buffer) };
}

// ---------------------------------------------------------------------------
// Builders (pure): every builder renders the code default of its kind
// (templateDefaults.DEFAULTS.email_<kind>) through the same renderer as a
// stored template, so the fallback, the previews and the stored defaults
// print the same email.
//
// ctx = { contract, setting, data, logo? } (tz is accepted and ignored: the
// templates use the schedule timezone of `setting`); `data` per kind:
//   welcome          { actionUrl, hasPassword, recipientName, payLinkUrl? } + the signed PDF attached
//   pay_link         { payLinkUrl, recipientName?, ttlDays?, nudge?, nudgeNumber? }
//   welcome_packet   { recipientName?, accountNumber? } + the packet PDF attached
//   payment_nudge    { payUrl?, payLinkUrl? }   (default payUrl(contract._id))
//   upcoming_payment { chargeDate?, unitCents?, taxCents?, totalCents?, last4? } (defaults from the contract)
//   receipt          { payment, hstRegistrationNumber? }
//   payment_failed   { payment, failureMessage?, nextAttemptAt? }
//   card_expiring    { expMonth, expYear, chargeDate }
//   password_reset   { actionUrl, recipientName?, purpose? }  // purpose 'invite' = 7-day link
//   canceled         { cancel }  (billing.cancelEmailData; legacy { atPeriodEnd, endsAt } still read; the reason is never printed)
//   admin_alert      { title, lines: string[], alertKind, minimal? }  // to staff; minimal = title + account + link only
//   sign_request     { signUrl | signToken, signerName?, expiresAt? }
//   sign_reminder    { signUrl | signToken, signerName?, expiresAt?, reminderNumber }
//   agreement_withdrawn { sentAt?, withdrawnAt?, replaced? }  // all optional: the dates
//                    default to envelope.sentAt (else the first signing email) and envelope.voidedAt;
//                    replaced = a new agreement follows in its own email ("Withdraw and start again")
//   agreement_copy   { recipientName? } + the signed PDF attached (required)
//   setup_reminder   { reminderNumber, hasPassword, actionUrl? }  // actionUrl = setPasswordUrl(raw, 'invite', {next}) without a password
//   setup_received   { submittedAt, confirmed?, variant?: ''|'staff' }
//   request_received { requestType, requestLabel, requestedAt? }
//   cancel_requested { requestedAt, effectiveAt, refundRule }
//   monitoring_started { startedAt }
//   payment_action   { payment?, amountCents, dueAt?, invoiceUrl? }
//   security_notice  { what: 'codes'|'contacts'|'password'|'sign_out_all', at, recipientName? }
// ---------------------------------------------------------------------------

function renderDefault(kind, { contract, setting, data = {}, logo = null } = {}) {
  const templates = require('./templates');
  const { defaultTemplate } = require('./templateDefaults');
  const r = templates.renderEmailTemplate(defaultTemplate(`email_${kind}`), {
    contract: contract || {},
    setting: setting || {},
    data: data || {},
    payment: (data && data.payment) || null,
    logo,
  });
  return { subject: r.subject, html: r.html, text: r.text };
}
const builder = (kind) => (ctx = {}) => renderDefault(kind, ctx);

/** Signed: set up payment + create your password (or log in). Signed PDF attached by the caller. */
const welcomeSignedEmail = builder('welcome');
/** The magic "set up your payment" link (no password needed). */
const payLinkEmail = builder('pay_link');
/** Monitoring activated: the welcome packet PDF is attached by the caller. */
const welcomePacketEmail = builder('welcome_packet');
/** Signed but payment not set up yet. */
const paymentSetupNudgeEmail = builder('payment_nudge');
/** A few days before each monthly charge. */
const upcomingPaymentEmail = builder('upcoming_payment');
/** Receipt for a paid invoice. */
const invoiceReceiptEmail = builder('receipt');
/** A monthly charge failed. */
const paymentFailedEmail = builder('payment_failed');
/** The card expires before the next charge. */
const cardExpiringEmail = builder('card_expiring');
/** Forgot password / re-sent set-password link. */
const passwordResetEmail = builder('password_reset');
/** THE cancellation email (§3.4): cancelled, ending, or ended for a restart. */
const canceledEmail = builder('canceled');
/** Internal alert to staff. */
const adminAlertEmail = builder('admin_alert');
/** App signing: the signer's turn (§7.2). */
const signRequestEmail = builder('sign_request');
/** App signing reminder, 2 and 5 days after the turn began. */
const signReminderEmail = builder('sign_reminder');
/** Staff voided an agreement out for signing: the old link no longer works. */
const agreementWithdrawnEmail = builder('agreement_withdrawn');
/** The signed agreement on its own (§7.5). */
const agreementCopyEmail = builder('agreement_copy');
/** Enter contacts and codes in the portal (§4.5). */
const setupReminderEmail = builder('setup_reminder');
/** Contacts and codes received / entered by staff. */
const setupReceivedEmail = builder('setup_received');
/** A portal message was received. */
const requestReceivedEmail = builder('request_received');
/** "Cancel my service" was received (§3.5). */
const cancelRequestedEmail = builder('cancel_requested');
/** Staff marked monitoring live (§8.6). */
const monitoringStartedEmail = builder('monitoring_started');
/** The bank wants the payment confirmed (3-D Secure). */
const paymentActionEmail = builder('payment_action');
/** Codes, contacts or the password changed; signed out everywhere. */
const securityNoticeEmail = builder('security_notice');

const BUILDERS = Object.freeze({
  welcome: welcomeSignedEmail,
  pay_link: payLinkEmail,
  welcome_packet: welcomePacketEmail,
  payment_nudge: paymentSetupNudgeEmail,
  upcoming_payment: upcomingPaymentEmail,
  receipt: invoiceReceiptEmail,
  payment_failed: paymentFailedEmail,
  card_expiring: cardExpiringEmail,
  password_reset: passwordResetEmail,
  canceled: canceledEmail,
  admin_alert: adminAlertEmail,
  sign_request: signRequestEmail,
  sign_reminder: signReminderEmail,
  agreement_withdrawn: agreementWithdrawnEmail,
  agreement_copy: agreementCopyEmail,
  setup_reminder: setupReminderEmail,
  setup_received: setupReceivedEmail,
  request_received: requestReceivedEmail,
  cancel_requested: cancelRequestedEmail,
  monitoring_started: monitoringStartedEmail,
  payment_action: paymentActionEmail,
  security_notice: securityNoticeEmail,
});

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

// Kinds that go to exactly one person with no CC and no internal BCC: they
// carry a personal one-time link (set-password / reset / pay / sign), the
// signed agreement, or a security notice about one person's account.
const PERSONAL_LINK_KINDS = new Set([
  'welcome',
  'password_reset',
  'pay_link',
  'sign_request',
  'sign_reminder',
  'agreement_copy',
  'setup_reminder',
  'security_notice',
]);

// Reminder-style kinds (MessageLog.isReminder).
const REMINDER_KINDS = new Set(['upcoming_payment', 'card_expiring', 'payment_nudge', 'sign_reminder', 'setup_reminder']);

// The milestone event a successful send logs. monitoring_started is absent on
// purpose: the monitoring-live route logs that milestone itself, the email is
// a plain email_sent.
const EVENT_TYPE_FOR_KIND = {
  welcome: 'invite_sent',
  pay_link: 'paylink_sent',
  welcome_packet: 'welcome_packet_sent',
  upcoming_payment: 'reminder_sent',
  receipt: 'invoice_emailed',
  card_expiring: 'card_expiry_notice',
  payment_nudge: 'nudge_sent',
  sign_request: 'sign_request_sent',
  sign_reminder: 'sign_request_sent',
  agreement_copy: 'copy_sent',
  security_notice: 'security_notice_sent',
};

const KIND_LABEL = {
  welcome: 'Welcome email',
  pay_link: 'Payment link email',
  welcome_packet: 'Welcome packet email',
  payment_nudge: 'Payment setup reminder',
  upcoming_payment: 'Upcoming payment reminder',
  receipt: 'Receipt',
  payment_failed: 'Payment failed email',
  card_expiring: 'Card expiring notice',
  password_reset: 'Password reset email',
  canceled: 'Cancellation email',
  admin_alert: 'Internal alert',
  sign_request: 'Signing request',
  sign_reminder: 'Signing reminder',
  agreement_withdrawn: 'Agreement withdrawn email',
  agreement_copy: 'Signed agreement copy',
  setup_reminder: 'Setup reminder',
  setup_received: 'Setup received confirmation',
  request_received: 'Request received confirmation',
  cancel_requested: 'Cancellation request confirmation',
  monitoring_started: 'Monitoring started email',
  payment_action: 'Payment confirmation request',
  security_notice: 'Security notice',
};

/**
 * Is this kind allowed to send right now? (pure) force skips it in
 * sendContractEmail. A missing toggle counts as on (the schema defaults).
 */
function isKindEnabled(kind, setting, contract) {
  const alarm = (setting && setting.alarm) || {};
  const on = (v) => v !== false;
  switch (kind) {
    case 'upcoming_payment':
    case 'card_expiring':
      return on(alarm.paymentRemindersEnabled) && on(contract && contract.reminders && contract.reminders.enabled);
    case 'receipt':
      return on(alarm.autoSendInvoices) && on(contract && contract.invoiceEmails && contract.invoiceEmails.enabled);
    case 'payment_failed':
    case 'payment_action':
      return on(alarm.sendFailedPaymentEmails);
    case 'sign_reminder':
      return on(alarm.signRemindersEnabled);
    case 'setup_reminder':
      return on(alarm.setupRemindersEnabled);
    default:
      return true;
  }
}

/**
 * Where internal alerts go (pure): Setting.alarm.contractsCcEmail, Alarm
 * Monitoring's own inbox, else Setting.owner.email — the business owner's
 * address from the Genius Appointments settings, kept as the fallback so an
 * install that never set the inbox still gets its alerts. Alarm Monitoring
 * users cannot see that section, so the alarm settings view shows which one
 * applies (routes/settings.js alarmView → alertEmail).
 * @returns {{address: string, source: 'contracts_inbox'|'owner'|'none'}}
 */
function adminAlertRecipient(setting) {
  const inbox = String((setting && setting.alarm && setting.alarm.contractsCcEmail) || '').trim().toLowerCase();
  if (inbox) return { address: inbox, source: 'contracts_inbox' };
  const owner = String((setting && setting.owner && setting.owner.email) || '').trim();
  return owner ? { address: owner, source: 'owner' } : { address: '', source: 'none' };
}

/**
 * Who gets this email (pure). Default: signers with an email in purchaser
 * order — the primary on To, the co-buyers on CC (emailFormat.splitRecipients
 * drops repeats, so a shared inbox gets one copy). `to` overrides that list.
 * PERSONAL_LINK_KINDS go to the first address only (no CC, no BCC).
 * admin_alert goes to adminAlertRecipient (contractsCcEmail, else the owner's email).
 * BCC = contractsCcEmail, except personal kinds and admin alerts, and never
 * when it is already a To/CC address.
 * @returns {{to: string, cc: string, bcc: string, recipients: Array<{role, name, address}>}}
 */
function resolveRecipients({ contract, kind, to, setting }) {
  const alarm = (setting && setting.alarm) || {};
  const internal = String(alarm.contractsCcEmail || '').trim().toLowerCase();
  if (kind === 'admin_alert') {
    const addr = to || adminAlertRecipient(setting).address;
    const r = splitRecipients(addr);
    return { to: r.to, cc: r.cc, bcc: '', recipients: r.to ? [{ role: 'staff', name: '', address: r.to }] : [] };
  }
  const purchasers = ((contract && contract.purchasers) || []).filter((p) => p && String(p.email || '').trim());
  let list;
  if (to) {
    list = splitRecipients(to);
  } else {
    const signers = purchasers.filter((p) => p.signs !== false);
    list = splitRecipients((signers.length ? signers : purchasers).map((p) => p.email));
  }
  const personal = PERSONAL_LINK_KINDS.has(kind);
  if (personal) list = { to: list.to, cc: '' };
  const all = [list.to, ...String(list.cc || '').split(',')].map((a) => a.trim()).filter(Boolean);
  const recipients = all.map((address) => {
    const p = purchasers.find((x) => String(x.email).toLowerCase() === address.toLowerCase());
    return { role: (p && p.role) || '', name: (p && p.name) || '', address };
  });
  const bcc = !personal && internal && !all.some((a) => a.toLowerCase() === internal) ? internal : '';
  return { to: list.to, cc: list.cc, bcc, recipients };
}

// "=" as it can sit in a stored body: plain, HTML-escaped (Handlebars writes
// {{links.sign}} as "…#t&#x3D;…"; also &#61; and &equals;) or URL-encoded.
const EQ_FORMS = '(?:=|&#[xX]0*3[dD];|&#0*61;|&equals;|%3[dD])';
// A token's place in a link: the "#t" fragment (also "%23t" inside an
// encoded URL) or a t= / token= query ("?", "&", "&amp;", "%3F", "%26").
const TOKEN_PLACE_RE = new RegExp(`((?:#|%23)t${EQ_FORMS}|(?:[?&]|&amp;|%3[fF]|%26)(?:t|token)${EQ_FORMS})[^"'<>\\s&#]+`, 'gi');
// Backstop for a signed token (sign and pay links are JWTs) wherever it sits.
const JWT_RE = /eyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{10,}/g;

/**
 * The one-time tokens an email's data carries (pure): data.signToken /
 * token, and the #t= / t= / token= value of every link in it (signUrl,
 * payLinkUrl, actionUrl …), decoded. Values shorter than 12 characters are
 * left to the patterns.
 * @param {object} data
 * @returns {string[]}
 */
function linkSecrets(data) {
  const out = new Set();
  const d = data && typeof data === 'object' ? data : {};
  for (const k of ['signToken', 'token']) if (typeof d[k] === 'string' && d[k].trim()) out.add(d[k].trim());
  const re = /(?:#t=|[?&](?:t|token)=)([^&#"'<>\s]+)/gi;
  for (const v of Object.values(d)) {
    if (typeof v !== 'string') continue;
    for (const m of v.matchAll(re)) {
      try {
        out.add(decodeURIComponent(m[1]));
      } catch {
        out.add(m[1]);
      }
    }
  }
  return [...out].filter((v) => v.length >= 12);
}

/**
 * The stored copy (MessageLog body and subject, shown in Activity) never
 * keeps a live one-time token, in any form it can take: "#t=<token>"
 * (set-password, reset, pay and sign links) becomes "#t=redacted" with "="
 * plain, HTML-escaped (&#x3D;, &#61;, &equals;) or URL-encoded (%3D, %23t%3D),
 * so does a t= / token= query, every exact token value the email was given
 * (raw, URL-encoded or HTML-escaped, wherever it sits) and anything shaped
 * like a signed token.
 * @param {string} html
 * @param {string[]} [secrets] exact token values (linkSecrets(data))
 * @returns {string}
 */
function redactTokens(html, secrets = []) {
  let out = String(html || '');
  for (const raw of Array.isArray(secrets) ? secrets : []) {
    const v = String(raw || '');
    if (v.length < 12) continue;
    const enc = encodeURIComponent(v);
    for (const form of new Set([v, enc, esc(v), esc(enc), Handlebars.Utils.escapeExpression(v), Handlebars.Utils.escapeExpression(enc)])) {
      out = out.split(form).join('redacted');
    }
  }
  return out.replace(TOKEN_PLACE_RE, '$1redacted').replace(JWT_RE, 'redacted');
}

function dbReady() {
  const mongoose = require('mongoose');
  return Boolean(mongoose.connection && mongoose.connection.readyState === 1);
}

// Injectable dependencies (tests replace them; no DB / mail provider in tests).
const deps = {
  // Can Alarm Monitoring send email right now? Resend only
  // (mailer.isConfiguredFor('monitoring')); SMTP never counts. Should the
  // mailer fail to load, the same rule straight from env (never throws).
  emailConfigured: () => {
    try {
      return Boolean(require('../mailer').isConfiguredFor('monitoring'));
    } catch (err) {
      console.warn('[contracts] mailer unavailable', err.message);
      return Boolean(env.resend && env.resend.configured);
    }
  },
  // Always the monitoring route, whatever the caller passed.
  sendEmail: (msg) => require('../mailer').sendEmail({ ...msg, module: 'monitoring' }),
  // No database → no settings (instead of mongoose buffering for 10 s and
  // then throwing); the send then runs on the schema defaults.
  getSetting: async () => (dbReady() ? require('../../models/Setting').getSingleton() : null),
  logMessage: (row) => require('../../models/MessageLog').create(row),
  logContractEvent: (ev) => require('./eventLogger').logContractEvent(ev),
  // Template-first rendering (templates.renderEmail): null = use the builder.
  renderEmail: (kind, args) => require('./templates').renderEmail(kind, args),
  // The header logo (emailLogoFrom); null = print the company name. Skips
  // the read entirely when APP_URL is not https.
  emailLogo: async () => (/^https:\/\//i.test(S(env.appUrl)) ? emailLogoFrom(await require('./branding').getLogo()) : null),
};

// One warning per kind when a stored template cannot be used (broken
// Handlebars, store down …); the built-in default takes over silently after.
const templateWarned = new Set();
function warnTemplateOnce(kind, err) {
  if (templateWarned.has(kind)) return;
  templateWarned.add(kind);
  console.warn(`[contracts] email template email_${kind} unusable (${(err && err.message) || err}); using the built-in email`);
}

const plainObj = (doc) => (doc && typeof doc.toObject === 'function' ? doc.toObject() : doc);

/**
 * Send one contract email. See the header for recipients, gates and logging.
 * @param {{contract: object, kind: string, data?: object, to?: string|string[],
 *   attachments?: Array<{filename: string, content: Buffer, contentType?: string}>,
 *   force?: boolean, actor?: string, actorName?: string, test?: boolean,
 *   draft?: {subject?: string, body?: string}}} a
 *   contract: AlarmContract doc/lean (needs _id, lot, project, number, purchasers…).
 *   Pass contract:null only for password_reset of a user with no contract.
 *   test: a staff test send (template editor) — "[Test]" subject, no internal
 *   BCC, logged as a test (see the header). draft (test only): the unsaved
 *   editor subject / body to send instead of the stored template.
 * @returns {Promise<{ok: boolean, skipped?: 'disabled'|'no_recipient'|'no_attachment'|'resend_not_configured',
 *   messageId?: string, error?: string}>}  skipped 'resend_not_configured' = Resend (the only route for
 *   Alarm Monitoring email) is not configured
 */
async function sendContractEmail({ contract, kind, data = {}, to, attachments, force = false, actor = 'system', actorName = '', test = false, draft = null }) {
  const build = BUILDERS[kind];
  if (!build) return { ok: false, error: `unknown_email_kind:${kind}` };
  const c = plainObj(contract) || null;
  let setting = null;
  try {
    setting = plainObj(await deps.getSetting());
  } catch (err) {
    console.warn('[contracts] email settings unavailable', err.message);
  }
  if (!force && !isKindEnabled(kind, setting, c)) return { ok: false, skipped: 'disabled' };
  // The copy email without the copy would tell the client a PDF is attached.
  if (kind === 'agreement_copy' && !test && !(Array.isArray(attachments) && attachments.length)) return { ok: false, skipped: 'no_attachment' };
  const rcpt = resolveRecipients({ contract: c, kind, to, setting });
  if (!rcpt.to) return { ok: false, skipped: 'no_recipient' };
  if (!deps.emailConfigured(setting)) return { ok: false, skipped: 'resend_not_configured' };
  if (test) rcpt.bcc = ''; // a test never lands in the shared contracts inbox

  let logo = null;
  try {
    logo = (await deps.emailLogo(setting)) || null;
  } catch (err) {
    console.warn('[contracts] email logo unavailable', err.message);
  }
  const args = { contract: c || {}, setting: setting || {}, data: data || {}, payment: (data && data.payment) || null, logo };

  // The editor's unsaved draft (test sends only), else template first (an
  // enabled DocumentTemplate email_<kind>), else the code default.
  let built = null;
  let fromTemplate = false;
  if (test && draft && typeof draft === 'object') {
    try {
      const { defaultTemplate } = require('./templateDefaults');
      const base = defaultTemplate(`email_${kind}`);
      built = require('./templates').renderEmailTemplate({ ...base, subject: S(draft.subject), body: S(draft.body), version: 0 }, args);
      fromTemplate = true;
    } catch (err) {
      return { ok: false, error: `template_invalid: ${err.message}` };
    }
  }
  if (!built) {
    try {
      const r = await deps.renderEmail(kind, args);
      if (r && r.subject && r.html) {
        built = { subject: r.subject, html: r.html, text: r.text };
        fromTemplate = true;
      }
    } catch (err) {
      warnTemplateOnce(kind, err);
    }
  }
  if (!built) {
    try {
      built = build({ ...args, tz: resolveScheduleTimezone(setting) });
    } catch (err) {
      console.warn('[contracts] email build failed', kind, err.message);
      return { ok: false, error: `build_failed: ${err.message}` };
    }
  }
  if (test) built = { ...built, subject: `[Test] ${built.subject}` };

  const brand = resolveBrand(setting);
  let messageId = '';
  let error = '';
  try {
    const r = await deps.sendEmail({
      module: 'monitoring',
      to: rcpt.to,
      cc: rcpt.cc || undefined,
      bcc: rcpt.bcc || undefined,
      subject: built.subject,
      html: built.html,
      text: built.text || undefined,
      attachments,
      // Brand sender name; blank = mailer's monitoring default (the name in
      // RESEND_FROM, else the brand company name).
      fromName: brand.emailFromName || undefined,
    });
    messageId = (r && r.messageId) || '';
  } catch (err) {
    error = (err && err.message) || 'send_failed';
  }

  const id = c && c._id ? String(c._id) : 'none';
  const secrets = linkSecrets(data);
  try {
    await deps.logMessage({
      project: (c && c.project && (c.project._id || c.project)) || undefined,
      lot: (c && c.lot && (c.lot._id || c.lot)) || undefined,
      type: 'email',
      direction: 'out',
      to: rcpt.to,
      cc: rcpt.cc || '',
      subject: redactTokens(built.subject, secrets),
      body: redactTokens(built.html, secrets),
      status: error ? 'failed' : 'sent',
      providerId: messageId,
      error: error.slice(0, 500),
      sentAt: error ? null : new Date(),
      isReminder: !test && REMINDER_KINDS.has(kind),
      sendGroup: `contract:${id}:${kind}${test ? ':test' : ''}`,
      recipients: rcpt.recipients,
    });
  } catch (err) {
    console.warn('[contracts] failed to log contract email', kind, err.message);
  }

  if (c && c._id) {
    const label = `${test ? 'Test: ' : ''}${KIND_LABEL[kind] || kind}`;
    const who = [rcpt.to, rcpt.cc].filter(Boolean).join(', ');
    await deps.logContractEvent({
      contract: c,
      // A test is a plain email_sent, never the kind's milestone event.
      type: error ? 'email_failed' : test ? 'email_sent' : EVENT_TYPE_FOR_KIND[kind] || 'email_sent',
      actor,
      actorName,
      message: error ? `${label} to ${who} failed: ${error}` : `${label} sent to ${who}`,
      meta: {
        kind,
        to: rcpt.to,
        cc: rcpt.cc || '',
        ...(messageId ? { messageId } : {}),
        ...(force ? { forced: true } : {}),
        ...(fromTemplate ? { template: true } : {}),
        ...(test ? { test: true } : {}),
        ...(test && draft ? { draft: true } : {}),
      },
    });
  }

  if (error) {
    console.warn('[contracts] contract email failed', kind, id, error);
    return { ok: false, error };
  }
  return { ok: true, messageId };
}

/**
 * Internal alert to contractsCcEmail (fallback Setting.owner.email). Thin
 * wrapper over sendContractEmail kind 'admin_alert'. Never throws.
 * minimal:true (setup, portal requests, security events, §6.2) prints only
 * the title, the account number and the link: no names, address or phones.
 * @param {{contract?: object, alertKind: 'declined'|'voided'|'package_missing'|'payment_failed'|'double_subscription'|'catalog_mismatch'|string,
 *   title: string, lines?: string[], minimal?: boolean}} a
 * @returns {Promise<{ok: boolean, skipped?: string, error?: string}>}
 */
async function sendAdminAlert({ contract = null, alertKind, title, lines = [], minimal = false }) {
  return sendContractEmail({ contract, kind: 'admin_alert', data: { alertKind, title, lines, minimal: Boolean(minimal) }, force: true });
}

module.exports = {
  EMAIL_KINDS,
  BUILDERS,
  portalUrl,
  setPasswordUrl,
  payUrl,
  signUrl,
  setupUrl,
  welcomeSignedEmail,
  payLinkEmail,
  welcomePacketEmail,
  paymentSetupNudgeEmail,
  upcomingPaymentEmail,
  invoiceReceiptEmail,
  paymentFailedEmail,
  cardExpiringEmail,
  passwordResetEmail,
  canceledEmail,
  adminAlertEmail,
  signRequestEmail,
  signReminderEmail,
  agreementWithdrawnEmail,
  agreementCopyEmail,
  setupReminderEmail,
  setupReceivedEmail,
  requestReceivedEmail,
  cancelRequestedEmail,
  monitoringStartedEmail,
  paymentActionEmail,
  securityNoticeEmail,
  sendContractEmail,
  sendAdminAlert,
  // helpers (pure) + test seam
  isKindEnabled,
  resolveRecipients,
  adminAlertRecipient,
  redactTokens,
  linkSecrets,
  fmtDate,
  brandLayout,
  textLayout,
  buttonHtml,
  calloutHtml,
  factHtml,
  factsHtml,
  dividerHtml,
  preheaderFrom,
  isSafeHref,
  imageSize,
  emailLogoFrom,
  taxInfo,
  resolveBrand,
  KIND_LABEL,
  EVENT_TYPE_FOR_KIND,
  PERSONAL_LINK_KINDS,
  REMINDER_KINDS,
  _deps: deps,
};
