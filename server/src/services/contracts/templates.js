// Document + email templates for the alarm monitoring product: the
// placeholder context every template sees (design §4.2, §6.2, §8.3), the
// Handlebars renderers and email helpers (§6.1), the template checks (§6.2,
// §8.2), the DocumentTemplate store (get / list / save / reset with a version
// history, boot seed and default upgrades §6.4), document and email
// rendering, and the placeholder catalog for the editor (§6.5).
//
// Owner: S3 (templates / emails / PDFs). Tests: contractTemplates.test.js,
// contractTemplateUpgrade.test.js (no DB: the model, the connection check
// and the settings read are injected through _deps).
//
// Invariants:
//  - buildContext is pure and every value is a string (or an array of
//    strings / string objects), never undefined: a placeholder for a missing
//    value renders '' and a PDF never prints "undefined"
//  - the email context (forEmail) has no call list, codes or setup values,
//    and validateTemplate refuses an email template that names them
//    (not_allowed_in_email): third-party and secret data never goes by email
//  - minimal admin alerts (data.minimal) see no names, addresses or phones
//  - the agreement's locked blocks (templateDefaults.AGREEMENT_PARTIALS) are
//    Handlebars partials rendered from code; an agreement template must use
//    each exactly once, outside any {{#if}} / {{#each}}
//    (missing_required_block)
//  - a template that does not compile, or fails to render against the sample
//    context (unknown helper …), throws contractError('template_invalid');
//    saveTemplate refuses it, renderEmail propagates it (emails.js then falls
//    back to the default and warns once per kind), renderDocument falls back
//    to the built-in default document and warns once per version
//  - saveTemplate / resetTemplate take the version the editor loaded and
//    answer invalid_state when the stored version moved on (lost-update guard),
//    on top of the compare-and-set write
//  - unknown placeholders render '' (non-strict Handlebars); email bodies are
//    HTML-escaped, PDF bodies are plain text (noEscape); every email helper
//    escapes its arguments and returns a SafeString
//  - upgradeDefaults never replaces the agreement: a newer default agreement
//    only raises upgradeAvailable (published through publishNewAgreement)
//  - the sample contract / codes used by previews, test sends and the
//    placeholder catalog are visibly fictional (example.com, 555 numbers,
//    the Example household) — never a real customer's data
//  - dormant-safe: with no database connection reads answer the code
//    defaults, renderEmail answers null, seeding and upgrades are skipped

const fs = require('fs');
const path = require('path');
const Handlebars = require('handlebars');
const mongoose = require('mongoose');
const env = require('../../config/env');
const { formatInTimezone, resolveScheduleTimezone, DEFAULT_TIMEZONE } = require('../sendWindow');
const { PACKAGES, quote, isValidPackage, fmtCad, allQuotes, describeQuote, getTax } = require('./pricing');
const { CONTRACT_STATUS_META } = require('./status');
const { contractError } = require('./errors');
const defaults = require('./templateDefaults');
const documentPdf = require('./documentPdf');
const clientLabel = require('./clientLabel');
const setupRules = require('./setupRules');
const statutory = require('./statutory');

const {
  DEFAULTS,
  TEMPLATE_KEYS,
  EDITABLE_FIELDS,
  AGREEMENT_PARTIALS,
  REQUIRED_AGREEMENT_BLOCKS,
  EMAIL_FORBIDDEN_PATHS,
  LEGACY_FINGERPRINTS,
  FALSE_ALARM_FEE_TEXT,
  templateFingerprint,
  resolveBrand,
  defaultTemplate,
  isTemplateKey,
} = defaults;

const HISTORY_LIMIT = 10; // mirrors DocumentTemplate.HISTORY_LIMIT (kept local: no model at load time)
const MAX_BODY_CHARS = 60000;
const MAX_LINE_CHARS = 500;
const BUNDLED_LOGO = path.join(__dirname, '..', '..', 'assets', 'apex-logo.png');
const UPGRADE_AUTHOR = 'system-upgrade';

const S = (v) => (v == null ? '' : String(v));
const plain = (doc) => (doc && typeof doc.toObject === 'function' ? doc.toObject() : doc);

const warned = new Set();
function warnOnce(key, ...args) {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn('[templates]', ...args);
}

// ---------------------------------------------------------------------------
// Numbers the agreement and the emails print (§8.2: from constants, never
// typed into a template). Contacts, PIN users and retention are the setup
// rules' (setupRules.js); the statutory windows are the cancel rules'
// (statutory.js); the rest are promises this agreement makes.
// ---------------------------------------------------------------------------

const AGREEMENT_LIMITS = Object.freeze({
  refundDays: 15, // refunds within 15 days after a cancellation (CPA ss. 24, 40, 43)
  disclosureCancelDays: 7, // internet agreement without the required disclosure (CPA s. 40(1))
  noticeMinDays: 30, // notice of a change to the price or terms: at least 30 days ...
  noticeMaxDays: 90, // ... and at most 90 days before it takes effect
  invoiceNoticeDays: 10, // an invoice before the saved card is charged anything else
  pauseNoticeDays: 7, // written notice before pausing or ending for non-payment
  keyholderMinutes: 30, // keyholders able to come within about 30 minutes
});

/** limits.* of the context (pure): every number as a string. */
function limitsContext() {
  const st = statutory.LIMITS || {};
  const num = (v, fallback) => S(Number.isFinite(Number(v)) && v != null && v !== '' ? Number(v) : fallback);
  const out = {
    maxContacts: num(setupRules.MAX_CONTACTS, 8),
    minContacts: num(setupRules.MIN_CONTACTS, 1),
    maxPinUsers: num(setupRules.MAX_PIN_USERS, 6),
    retentionDays: num(setupRules.SECRET_RETENTION_DAYS, 30),
    coolingOffDays: num(st.coolingOffDays, 10),
    copyDays: num(st.internetCopyDays, 15),
    internetCancelDays: num(st.internetCancelDays, 30),
    lateStartDays: num(st.lateStartDays, 30),
  };
  for (const [k, v] of Object.entries(AGREEMENT_LIMITS)) out[k] = S(v);
  return out;
}

// ---------------------------------------------------------------------------
// Formatting helpers (pure)
// ---------------------------------------------------------------------------

// "October 31, 2026" in the schedule timezone (same as emails.fmtDate).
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

// "December 14, 2026 at 10:05 a.m." in the schedule timezone (security
// notices: when it happened). House style, as the staff pages and the portal
// print times (client fmt.js clockText): a.m. / p.m. after a no-break space,
// no zone name. Only this helper: sendWindow.formatInTimezone ("9:00 AM
// EDT", logs and the appointment module) is left as it is.
function fmtDateTime(d, tz) {
  if (!d) return '';
  const date = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(date.getTime())) return '';
  const opts = { hourCycle: 'h23', month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' };
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-US', { ...opts, timeZone: tz || DEFAULT_TIMEZONE }).formatToParts(date);
  } catch {
    parts = new Intl.DateTimeFormat('en-US', { ...opts, timeZone: DEFAULT_TIMEZONE }).formatToParts(date);
  }
  const p = {};
  for (const x of parts) if (x.type !== 'literal') p[x.type] = x.value;
  const h = Number(p.hour) % 24;
  return `${p.month} ${p.day}, ${p.year} at ${h % 12 === 0 ? 12 : h % 12}:${p.minute}\u00a0${h < 12 ? 'a.m.' : 'p.m.'}`;
}

// Date-only values (closing date, installed on) are stored at 12:00 UTC:
// print them in UTC so the day never shifts.
function fmtDateOnly(d) {
  if (!d) return '';
  const date = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-CA', { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' });
}

// "Jane Doe", "Jane Doe and John Smith", "A, B and C".
function joinNames(names) {
  const list = (names || []).map((n) => S(n).trim()).filter(Boolean);
  if (list.length <= 1) return list[0] || '';
  return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
}

// "A or B", "A, B or C" (package choices).
function joinOr(items) {
  const list = (items || []).map((n) => S(n).trim()).filter(Boolean);
  if (list.length <= 1) return list[0] || '';
  return `${list.slice(0, -1).join(', ')} or ${list[list.length - 1]}`;
}

// Like joinNames, but a shared surname is written once:
// ['Jordan Example', 'Casey Example'] → "Jordan and Casey Example". The
// surname is collapsed only when everything after the first name is the same
// for every person (case-insensitive), so multi-word surnames stay whole
// ("Alex De La Cruz and Chris De La Cruz" → "Alex and Chris De La Cruz" is
// right, "Alex De La and Chris De La Cruz" is not); the same name repeated in
// any casing is listed once. Mirrored by clientLabel.householdName.
function familyNames(names) {
  const seen = new Set();
  const list = [];
  for (const n of names || []) {
    const s = S(n).trim().replace(/\s+/g, ' ');
    if (!s || seen.has(s.toLowerCase())) continue;
    seen.add(s.toLowerCase());
    list.push(s);
  }
  if (list.length <= 1) return list[0] || '';
  const parts = list.map((n) => n.split(' '));
  const rest = parts.map((p) => p.slice(1).join(' ').toLowerCase());
  if (parts.every((p) => p.length > 1) && rest.every((r) => r === rest[0])) {
    return `${joinNames(parts.map((p) => p[0]))} ${parts[0].slice(1).join(' ')}`;
  }
  return joinNames(list);
}

// The configured tax (pricing state), Ontario HST when unavailable.
function safeTax() {
  try {
    const t = getTax();
    const bps = Number(t && t.taxBps);
    return { taxBps: Number.isFinite(bps) ? bps : 1300, taxLabel: S(t && t.taxLabel).trim() || 'HST' };
  } catch {
    return { taxBps: 1300, taxLabel: 'HST' };
  }
}

// Every enabled package at the configured price (pure, never throws): kept
// for templates written before plan.rows existed (packages, pricing.packagesLine).
function packageList() {
  let quotes = [];
  try {
    quotes = allQuotes();
  } catch (err) {
    warnOnce('packages', 'package list unavailable for templates:', err.message);
    return [];
  }
  return quotes.map((q) => {
    let line = '';
    try {
      line = describeQuote(q.package);
    } catch {
      line = `${S(q.label)} – ${fmtCad(q.unitCents)}/month`;
    }
    return {
      key: S(q.package),
      label: S(q.label),
      desc: S(q.desc),
      unit: fmtCad(q.unitCents),
      tax: fmtCad(q.taxCents),
      total: fmtCad(q.totalCents),
      unitCents: S(q.unitCents),
      taxCents: S(q.taxCents),
      totalCents: S(q.totalCents),
      line,
    };
  });
}

const firstNameOf = (name) => S(name).trim().split(/\s+/)[0] || '';

const ROLE_LABEL = { buyer: 'Purchaser', coBuyer: 'Co-purchaser', thirdBuyer: 'Third purchaser' };
const INSTALL_LABEL = { pending: 'Pending', scheduled: 'Scheduled', installed: 'Installed' };
// A custom client keeps its own system: it is connected and tested, not
// installed (the same words as the Clients and contract pages).
const CONNECT_LABEL = { pending: 'Not connected', scheduled: 'Test scheduled', installed: 'Connected' };
const PIN_TYPE_LABEL = { main: 'Main user', user: 'User' };
const SETUP_STATUS_LABEL = {
  '': 'Not started',
  not_started: 'Not started',
  in_progress: 'In progress',
  submitted: 'Submitted',
  needs_confirmation: 'Needs confirmation',
  legacy: 'Set up before the portal',
};

// 1300 → "13%", 1350 → "13.5%".
function fmtRate(bps) {
  const n = Number(bps);
  if (!Number.isFinite(n)) return '';
  return `${Number((n / 100).toFixed(2))}%`;
}

const cap = (s) => (S(s) ? S(s)[0].toUpperCase() + S(s).slice(1) : '');
const yes = (v) => (v ? 'yes' : '');
const line = (v) => S(v).replace(/\s+/g, ' ').trim();

// "Toronto, ON M5H 1A1" from the parts that are filled in.
function cityLine(pr) {
  const city = line(pr.city);
  const tail = [line(pr.province), line(pr.postalCode)].filter(Boolean).join(' ');
  if (city && tail) return `${city}, ${tail}`;
  return city || tail;
}

// A draft has not been sent: its plans are priced today (same rule as
// offer.js / agreementPdf.js).
function isDraftContract(c) {
  if (!c) return true;
  if (c.status) return c.status === 'draft';
  return !(c.envelope && c.envelope.status);
}

// ---------------------------------------------------------------------------
// Plan rows (§2.2, §8.3): what the agreement offers this client
// ---------------------------------------------------------------------------

// Rows priced for this contract: the table the caller is printing (the
// agreement passes it), else the price table frozen at send, else the offer
// priced today (offer.offerQuotes: an empty offer = every enabled catalog
// plan). Never throws: a plan that can no longer be priced gives no rows.
function planQuotes(c, extra = {}) {
  if (Array.isArray(extra.priceTable)) return extra.priceTable.map(plain).filter(Boolean);
  if (!isDraftContract(c) && Array.isArray(c.priceTable) && c.priceTable.length) return c.priceTable.map(plain).filter(Boolean);
  try {
    return require('./offer').offerQuotes(c);
  } catch (err) {
    warnOnce(`plan-rows:${S(c._id)}`, 'plans for the template context unavailable:', err.message);
    return [];
  }
}

/** One plan row of the context (pure): money as "$32.99", counts as strings. */
function planRow(q, i, fallbackTaxLabel) {
  const key = S(q.package || q.key);
  const label = line(q.label) || cap(key);
  const taxLabel = line(q.taxLabel) || fallbackTaxLabel;
  const unit = fmtCad(q.unitCents);
  const tax = fmtCad(q.taxCents);
  const total = fmtCad(q.totalCents);
  return {
    n: String(i + 1),
    key,
    label,
    desc: line(q.desc),
    unit,
    tax,
    total,
    taxLabel,
    taxRate: fmtRate(q.taxBps),
    line: total ? `${label}: ${unit} + ${taxLabel} ${tax} = ${total} a month` : label,
    unitCents: S(q.unitCents),
    taxCents: S(q.taxCents),
    totalCents: S(q.totalCents),
  };
}

// ---------------------------------------------------------------------------
// Cancellation (§3.3, §3.4)
// ---------------------------------------------------------------------------

/**
 * The refund rule this contract carries (pure): the policy frozen at send,
 * a draft's the Settings policy, a legacy contract's 'unused_days'.
 */
function cancelPolicyOf(c, alarmS = {}) {
  if (c && (c.cancelPolicy === 'end_of_month' || c.cancelPolicy === 'unused_days')) return c.cancelPolicy;
  if (isDraftContract(c)) return alarmS.cancelRefundPolicy === 'unused_days' ? 'unused_days' : 'end_of_month';
  return statutory.effectivePolicy(c || {});
}

/** The refund rule as the agreement prints it (pure). */
function policyText(policy) {
  if (policy === 'end_of_month') {
    return 'If you cancel part-way through a month you have paid for, monitoring continues until the end of that month and you are not charged again. If you ask us to stop monitoring sooner, we stop on the date you choose, but the rest of that month is not refunded.';
  }
  return `Your cancellation takes effect on the date you choose, which can be the same day. We do not charge you after that date. If you cancel part-way through a month you have paid for, we refund the unused days within ${AGREEMENT_LIMITS.refundDays} days.`;
}

// The refund promise in one line (cancel_requested and the portal cancel
// page, so both say the same): from a code (billing.customerCancelTerms) or
// the caller's own sentence. cents = the amount, when known.
//   statutory     an enforced statutory window was open at the notice
//   review        a window the app does not enforce, or a late start nobody
//                 has confirmed: staff decide, nothing is promised either way
//   nothing_paid  cancelled before any payment
//   period_end    service runs to the end of the period paid for
//   unused_days / end_of_month / none   the agreement's refund rule
function refundRuleText(rule, policy, { cents = 0 } = {}) {
  const r = S(rule).trim();
  const amount = Number(cents) > 0 ? ` (${fmtCad(cents)})` : '';
  if (r === 'statutory') return `Everything you paid${amount} is refunded within ${AGREEMENT_LIMITS.refundDays} days`;
  if (r === 'review') return 'Our team checks your payments and confirms any refund by email';
  if (r === 'nothing_paid') return 'You have not paid anything, so there is nothing to refund';
  if (r === 'period_end') return 'Nothing is refunded: your service continues until the end of the period you paid for';
  if (r === 'unused_days') return `Unused days you paid for${amount} are refunded within ${AGREEMENT_LIMITS.refundDays} days`;
  if (r === 'end_of_month') return 'The rest of the month you already paid for is not refunded';
  if (r === 'none') return 'Nothing is refunded';
  if (r) return r;
  return policy ? refundRuleText(policy) : '';
}

/**
 * The sentence about further charges after a cancellation (pure; cancel
 * emails and the portal cancel page): an overdue payment stays due (a
 * cancellation never writes it off), otherwise nothing more is charged.
 * @param {{openCents?: number, paid?: boolean, restart?: boolean}} [o]
 *   paid false = nothing was ever paid; restart = a new agreement follows
 * @returns {string}
 */
function chargeTextFor({ openCents = 0, paid = true, restart = false } = {}) {
  const open = Math.round(Number(openCents) || 0);
  if (open > 0) return `Your overdue payment of ${fmtCad(open)} is still due. Apart from it, you are not charged again.`;
  if (restart) return '';
  if (paid === false) return 'You have not paid anything, so nothing is charged or refunded.';
  return 'You are not charged again.';
}

/**
 * The refund sentence of the cancellation email (pure; '' without a refund).
 * @param {{refundKind?: string, refundCents?: number, refundStatus?: string, cardBrand?: string, cardLast4?: string}} cd
 */
function refundTextFor(cd = {}) {
  // Any amount going back counts, whatever the kind: a charge taken after
  // the client's notice is refunded even with "no refund".
  const cents = Math.round(Number(cd.refundCents) || 0);
  if (cents <= 0) return '';
  const amount = fmtCad(cents);
  const last4 = S(cd.cardLast4).trim();
  const brand = cap(S(cd.cardBrand).trim().toLowerCase());
  const card = last4 ? `your ${brand ? `${brand} ` : ''}card ending in ${last4}` : 'your card';
  const timing = 'Depending on your bank, it can take 5 to 10 business days to appear on your statement.';
  if (cd.refundStatus === 'failed') return `We could not refund ${amount} to ${card} automatically. Our team will contact you to arrange it.`;
  if (cd.refundStatus === 'succeeded') return `We refunded ${amount} to ${card}. ${timing}`;
  return `We are refunding ${amount} to ${card}. ${timing}`;
}

// ---------------------------------------------------------------------------
// Security notices and portal requests
// ---------------------------------------------------------------------------

const SECURITY_TEXT = Object.freeze({
  codes: 'Your disarm phrase, duress word or keypad PINs were changed',
  contacts: 'Your emergency contacts were changed',
  password: 'The password of your homeowner account was changed',
  sign_out_all: 'Every device was signed out of your homeowner account',
  profile: 'Your name or phone number was changed',
});
const SECURITY_DEFAULT = 'A security setting of your homeowner account was changed';

// 'agreement_correction' → "Agreement correction".
const humanize = (v) => cap(S(v).replace(/[_-]+/g, ' ').trim().toLowerCase());

// ---------------------------------------------------------------------------
// Context (§4.2, §6.2, §8.3)
// ---------------------------------------------------------------------------

// Whether we hold the client's keypad PINs: always for a lot client; for a
// custom client only when we program their panel (Settings
// alarm.programCustomPanels). The one rule lives in clientLabel.
const pinsRequiredFor = clientLabel.pinsRequiredFor;

/**
 * The object every template is rendered with (pure).
 * @param {{contract?: object, setting?: object, data?: object, codes?: object|null,
 *   payment?: object|null, extra?: {now?: Date, priceTable?: object[]}, forEmail?: boolean}} args
 *   data = the per-kind email payload (actionUrl, payLinkUrl, recipientName,
 *   hasPassword, payment, failureMessage, nextAttemptAt, expMonth, expYear,
 *   chargeDate, cancel, title, lines, alertKind, minimal, purpose, signUrl,
 *   signerName, expiresAt, reminderNumber, submittedAt, requestType, what, at …,
 *   see emails.js).
 *   codes = { passcode, duressPhrase, duressPin, pins: [{ name, type, pin }] }
 *   (PDF documents only — never pass codes for an email).
 *   extra.priceTable = the plan rows the caller prints (the agreement).
 *   forEmail = leave out the call list, codes and setup values (§6.2).
 */
function buildContext({ contract, setting, data = {}, codes = null, payment = null, extra = {}, forEmail = false } = {}) {
  const c = plain(contract) || {};
  const s = plain(setting) || {};
  const d = data && typeof data === 'object' ? data : {};
  const x = extra && typeof extra === 'object' ? extra : {};
  const alarmS = s.alarm || {};
  const tz = resolveScheduleTimezone(s);
  const now = x.now ? new Date(x.now) : new Date();
  const brand = resolveBrand(s);
  const id = c._id ? String(c._id) : '';
  const minimal = Boolean(d.minimal);

  // People
  const purchasers = (c.purchasers || []).filter((p) => p && (S(p.name).trim() || S(p.email).trim()));
  const names = purchasers.map((p) => S(p.name).trim()).filter(Boolean);
  const primary = purchasers.find((p) => S(p.email).trim()) || purchasers[0] || {};
  const homeownerName = familyNames(names);
  // The greeting names the people the email goes to: purchasers with an
  // email (the signers when there are any), as resolveRecipients sends it.
  const withEmail = purchasers.filter((p) => S(p.email).trim());
  const signersWithEmail = withEmail.filter((p) => p.signs !== false);
  const addressed = (signersWithEmail.length ? signersWithEmail : withEmail).map((p) => S(p.name).trim()).filter(Boolean);
  const named = S(d.recipientName).trim() || S(d.signerName).trim();
  const recipientName = named || (addressed.length ? familyNames(addressed) : homeownerName);
  // One named person: their first name; the household: everyone's ("Jane and John").
  const recipientFirst = named ? firstNameOf(named) : joinNames((addressed.length ? addressed : names).map(firstNameOf));

  // Property / client / account / system
  const prop = c.property || {};
  const alarm = c.alarm || {};
  const sys = alarm.system || {};
  const status = S(c.status);
  const isCustom = clientLabel.isCustomClient(c);
  const pinsByRule = pinsRequiredFor(c, s);
  // The Settings install defaults describe the builder package, so they fill
  // blanks only for lot clients (custom clients bring their own system), and
  // name an installer only once the install is done: alarmAccount's rule.
  const install = isCustom ? {} : alarmS.install || {};
  const installed = alarm.installationStatus === 'installed';
  const fullAddress = [line(prop.address), cityLine(prop)].filter(Boolean).join(', ');
  const clientLines = clientLabel.propertyAddressLines(c);

  // Plans (the price table the agreement prints) and the chosen one.
  const configuredTax = safeTax();
  const taxLabel = line(c.pricing && c.pricing.taxLabel) || S(alarmS.taxLabel).trim() || configuredTax.taxLabel;
  const rows = planQuotes(c, x).map((q, i) => planRow(q, i, taxLabel));
  const chosen = c.package ? rows.find((r) => r.key === S(c.package)) || null : null;
  const main = chosen || (rows.length === 1 ? rows[0] : null);

  // Pricing: the stored snapshot wins (what the homeowner agreed to), then
  // the chosen (or only) plan, then the catalog; a reminder may pass its own
  // numbers. Tax: the snapshot, else the Setting, else the pricing state.
  const pkg = isValidPackage(c.package) ? PACKAGES[c.package] : null;
  let unitCents = null;
  let taxCents = null;
  let totalCents = null;
  let taxBps = alarmS.taxBps != null ? Number(alarmS.taxBps) : configuredTax.taxBps;
  const snap = c.pricing || {};
  if (snap.unitCents != null && snap.totalCents != null) {
    unitCents = snap.unitCents;
    taxCents = snap.taxCents;
    totalCents = snap.totalCents;
    if (snap.taxBps != null) taxBps = Number(snap.taxBps);
  } else if (main && main.totalCents) {
    unitCents = Number(main.unitCents);
    taxCents = Number(main.taxCents);
    totalCents = Number(main.totalCents);
    const q = (x.priceTable || []).concat(c.priceTable || []).map(plain).find((r) => r && S(r.package) === main.key);
    if (q && q.taxBps != null) taxBps = Number(q.taxBps);
  } else if (pkg) {
    try {
      const q = quote(c.package);
      unitCents = q.unitCents;
      taxCents = q.taxCents;
      totalCents = q.totalCents;
      taxBps = q.taxBps;
    } catch {
      /* unknown package: leave blank */
    }
  }
  if (d.unitCents != null) unitCents = d.unitCents;
  if (d.taxCents != null) taxCents = d.taxCents;
  if (d.totalCents != null) totalCents = d.totalCents;
  const taxRate = fmtRate(taxBps);
  const packages = packageList();
  // "$24.99/month for Basic Monitoring or $32.99/month for Smart Monitoring"
  const packagesLine = joinOr(packages.map((p) => `${p.unit}/month for ${p.label}`));
  let labels = { packageLabel: '' };
  try {
    labels = require('./offer').labelsFor(c);
  } catch {
    /* an unpriceable plan: the fallbacks below */
  }
  const packageLabel = line(snap.label) || (chosen && chosen.label) || labels.packageLabel || (pkg ? S(pkg.label) : '') || (main && main.label) || 'Alarm monitoring';

  const totals = rows.map((r) => Number(r.totalCents)).filter((n) => Number.isFinite(n) && n > 0);
  const rangeText = totals.length > 1 ? `${fmtCad(Math.min(...totals))} to ${fmtCad(Math.max(...totals))} a month including ${taxLabel}` : '';
  let summary = '';
  if (main && main.total) summary = `${main.label}, ${main.total} a month including ${main.taxLabel || taxLabel}`;
  else if (rows.length > 1) summary = `${rows.length} plans to choose from${rangeText ? `, ${rangeText}` : ''}`;

  // Billing + payment
  const b = c.billing || {};
  const pay = plain(payment) || plain(d.payment) || {};
  const last4 = S(d.last4 || b.pmLast4);
  const expMonth = d.expMonth || b.pmExpMonth;
  const expYear = d.expYear || b.pmExpYear;
  const cardExpiry = expMonth && expYear ? `${String(expMonth).padStart(2, '0')}/${expYear}` : '';
  const cardBrand = cap(b.pmBrand);
  const chargeDate = d.chargeDate || b.currentPeriodEnd;
  const amountPaidCents = pay.amountPaidCents || pay.totalCents;
  const amountDueCents = pay.amountRemainingCents || pay.amountDueCents || pay.totalCents || totalCents;
  const failureReason = S(d.failureMessage || pay.failureMessage);
  const nextAttempt = d.nextAttemptAt || pay.nextPaymentAttempt || null;
  const periodStart = fmtDate(pay.periodStart, tz);
  const periodEnd = fmtDate(pay.periodEnd, tz);

  // Cancellation (§3.4): data.cancel from billing.cancelEmailData; the
  // legacy { atPeriodEnd, endsAt } still reads. The reason is never here.
  const cd = d.cancel && typeof d.cancel === 'object' ? d.cancel : {};
  const cc = c.cancel || {};
  const scheduled =
    cd.scheduled != null ? Boolean(cd.scheduled) : d.atPeriodEnd != null ? Boolean(d.atPeriodEnd) : (cd.when || cc.when) === 'period_end';
  let effective = cd.effectiveAt || d.endsAt || null;
  if (!effective) effective = scheduled ? b.currentPeriodEnd || null : b.endedAt || b.canceledAt || cc.at || null;
  const effectiveAt = fmtDate(effective, tz);
  const policy = cancelPolicyOf(c, alarmS);
  const endsAt = d.endsAt || b.endedAt || b.canceledAt || null;
  // billing.cancelEmailData says whether anything was paid and whether
  // monitoring ever ran; older callers fall back to the contract. When in
  // doubt, assume it was (never claim "nothing paid" or skip the "your home
  // will not be monitored" reminder on a guess).
  const paidOnRecord =
    Number(b.paidCount) > 0 || Boolean(b.firstPaidAt) || ['active', 'past_due', 'unpaid'].includes(S(b.status)) || ['active', 'past_due'].includes(S(c.status));
  const cancelPaid = cd.paid != null ? Boolean(cd.paid) : paidOnRecord || Number(cd.refundCents) > 0;
  const cancelMonitored = cd.monitored != null ? Boolean(cd.monitored) : Boolean(c.monitoringStartedAt) || cancelPaid;

  // Monitoring start (§8.6)
  const startedRaw = c.monitoringStartedAt || d.startedAt || null;
  const startedAt = fmtDate(startedRaw, tz);
  // A cancellation already on the books (§3.4): Stripe ends the subscription
  // at the period end, or a portal request waits for staff with its date.
  // The proof-of-monitoring letter must not leave that date out.
  const crq = c.cancelRequest || {};
  const openRequest = Boolean(crq.requestedAt && !crq.handledAt);
  const requestEnd = openRequest ? crq.effectiveAt || null : null;
  const endingRaw = b.cancelAtPeriodEnd ? b.currentPeriodEnd || requestEnd : requestEnd;
  const ending = Boolean(b.cancelAtPeriodEnd || requestEnd || (openRequest && S(crq.effective) === 'today'));
  const endsAtText = fmtDate(endingRaw, tz);

  // Signing (§7.4)
  const sd = c.signingDetails || {};
  const cs = c.companySigner || {};
  const mode = S(c.signingMode);
  const direct = statutory.isDirect(c);
  const withTitle = (name, title) => [line(name), line(title)].filter(Boolean).join(', ');
  // Blank when unknown: a direct agreement prints a line to fill in instead
  // (agreementPdf.printedSigning), and other templates print nothing.
  const negotiatedByText = withTitle(sd.negotiatedBy, sd.representativeTitle);
  const concludedByText = line(sd.concludedBy) || withTitle(cs.name, cs.title) || negotiatedByText;

  // Links. Emails never carry a Stripe Checkout URL (they expire): the portal
  // pay page opens a fresh session; payNow is the signed magic link (§4.5).
  const emails = require('./emails');
  const actionUrl = S(d.actionUrl);
  const purpose = S(d.purpose);
  const links = {
    portal: emails.portalUrl('/'),
    // The Billing page of this contract: Update card, Payment reminders.
    portalBilling: emails.portalUrl(id ? `/billing?contract=${encodeURIComponent(id)}` : '/billing'),
    pay: S(d.payUrl) || (id ? emails.payUrl(id) : ''),
    payNow: S(d.payLinkUrl),
    action: actionUrl,
    setPassword: purpose === 'reset' ? '' : actionUrl,
    reset: purpose === 'reset' ? actionUrl : '',
    sign: S(d.signUrl) || (d.signToken ? emails.signUrl(d.signToken) : ''),
    setup: S(d.setupUrl) || (id ? emails.setupUrl(id) : emails.portalUrl('/setup')),
    invoice: S(d.invoiceUrl) || S(pay.hostedInvoiceUrl),
    contractAdmin: id ? `${env.appUrl}/contracts/${encodeURIComponent(id)}` : '',
  };

  const setupStatus = S(alarm.setup && alarm.setup.status);
  const cr = c.cancelRequest || {};
  // The agreement staff withdrew (agreement_withdrawn): when it went out.
  const envl = c.envelope || {};
  const firstRequest = purchasers
    .map((p) => p.signRequestSentAt)
    .filter(Boolean)
    .sort((a, z) => new Date(a) - new Date(z))[0];
  const what = S(d.what);
  // The portal cancel request (cancel_requested): data from the portal route.
  const requestToday = S(d.effective || cr.effective) === 'today';
  const requestMonitored = d.monitored != null ? Boolean(d.monitored) : Boolean(c.monitoringStartedAt) || paidOnRecord;
  const requestEffective = fmtDate(d.effectiveAt || cr.effectiveAt, tz);

  const ctx = {
    brand: { ...brand, logoUrl: `${env.appUrl}/api/brand/logo` },
    homeowner: {
      name: homeownerName,
      allNames: joinNames(names),
      firstName: joinNames(names.map(firstNameOf)),
      primary: { name: S(primary.name).trim(), email: S(primary.email).trim(), phone: S(primary.phone).trim() },
      names,
    },
    recipient: { name: recipientName, firstName: recipientFirst },
    purchasers: purchasers.map((p) => ({
      name: S(p.name).trim(),
      email: S(p.email).trim(),
      phone: S(p.phone).trim(),
      roleLabel: ROLE_LABEL[p.role] || 'Purchaser',
    })),
    property: {
      address: fullAddress,
      street: line(prop.address),
      city: line(prop.city),
      province: line(prop.province),
      postalCode: line(prop.postalCode),
      label: clientLabel.propertyLabel(c),
      lotNumber: S(prop.lotNumber).trim(),
      projectName: S(prop.projectName).trim(),
      model: S(prop.model).trim(),
      closingDate: fmtDateOnly(prop.closingDate),
    },
    client: {
      type: isCustom ? 'custom' : 'lot',
      isLot: yes(!isCustom),
      isCustom: yes(isCustom),
      // Keypad PINs are ours to hold: lot clients, and custom clients only
      // when Settings has us program their panels (setupRules / §1.4).
      pinsRequired: yes(pinsByRule),
      propertyLabel: clientLabel.propertyLabel(c),
      address: clientLines.join(', '),
      addressLines: clientLines,
    },
    account: {
      number: S(alarm.accountNumber).trim(),
      installedOn: fmtDateOnly(alarm.installedOn),
      installedBy: S(alarm.installedBy).trim() || (installed ? S(install.installerName).trim() : ''),
      installationStatus: S(alarm.installationStatus) || 'pending',
      installationStatusLabel: (isCustom ? CONNECT_LABEL : INSTALL_LABEL)[alarm.installationStatus] || (isCustom ? CONNECT_LABEL : INSTALL_LABEL).pending,
      monitoredBy: brand.monitoringCentreName,
    },
    system: {
      panelModel: S(sys.panelModel).trim() || S(install.panelModel).trim(),
      keypads: S(sys.keypads).trim() || S(install.keypads).trim(),
      sensors: S(sys.sensors).trim() || S(install.sensors).trim(),
      connection: S(sys.connection).trim() || S(install.connection).trim(),
      appName: S(sys.appName).trim() || S(install.appName).trim() || 'Alarm.com app',
      notes: S(sys.notes).trim(),
    },
    package: {
      key: S(c.package),
      label: packageLabel,
      desc: (chosen && chosen.desc) || (pkg ? S(pkg.desc) : ''),
    },
    plan: {
      count: String(rows.length),
      isFixed: yes(rows.length === 1),
      isChoice: yes(rows.length > 1),
      isChosen: yes(chosen),
      key: main ? main.key : '',
      label: main ? main.label : '',
      unit: main ? main.unit : '',
      tax: main ? main.tax : '',
      total: main ? main.total : '',
      taxLabel: main ? main.taxLabel : taxLabel,
      taxRate: main ? main.taxRate : taxRate,
      summary,
      rangeText,
      rows,
    },
    pricing: {
      unit: fmtCad(unitCents),
      tax: fmtCad(taxCents),
      total: fmtCad(totalCents),
      taxLabel,
      taxRate,
      taxHeading: taxRate ? `${taxLabel} (${taxRate})` : taxLabel,
      taxNumber: S(d.hstRegistrationNumber != null ? d.hstRegistrationNumber : env.hst && env.hst.registrationNumber),
      unitCents: S(unitCents),
      taxCents: S(taxCents),
      totalCents: S(totalCents),
      packagesLine,
    },
    packages,
    contract: {
      id,
      number: S(c.number),
      status,
      statusLabel: (CONTRACT_STATUS_META[status] && CONTRACT_STATUS_META[status].label) || cap(status),
      signedAt: fmtDate(c.signedAt, tz),
      termsVersion: S(c.termsVersion),
      signingMode: mode,
    },
    signing: {
      mode,
      isInPerson: yes(mode === 'in_person'),
      isPaper: yes(mode === 'paper'),
      isDirect: yes(direct),
      isInternet: yes(!direct),
      place: line(sd.place),
      placeText: line(sd.place),
      solicitedBy: line(sd.solicitedBy),
      solicitedByText: line(sd.solicitedBy) || 'No one (you contacted us first)',
      negotiatedBy: line(sd.negotiatedBy),
      negotiatedByText,
      concludedBy: line(sd.concludedBy),
      concludedByText,
      representativeTitle: line(sd.representativeTitle),
      dateText: fmtDate(c.signedAt, tz),
    },
    monitoring: {
      started: yes(startedAt),
      startedAt,
      startText: startedAt || 'When we confirm by email that your system is communicating with the monitoring centre',
      // A cancellation is scheduled (endsAt: its date, when known).
      ending: yes(ending),
      endsAt: endsAtText,
    },
    limits: limitsContext(),
    fees: { falseAlarmText: S(alarmS.falseAlarmFeeText).trim() || FALSE_ALARM_FEE_TEXT },
    cancel: {
      policy,
      policyText: policyText(policy),
      when: S(cd.when || cc.when),
      scheduled: yes(scheduled),
      isRestart: yes(cd.variant === 'restart' || d.variant === 'restart'),
      effectiveAt,
      whenText: effectiveAt ? `${scheduled ? 'Monitoring ends on' : 'Monitoring ended on'} ${effectiveAt}` : '',
      refundAmount: Number(cd.refundCents) > 0 ? fmtCad(cd.refundCents) : '',
      refundText: refundTextFor({ ...cd, cardBrand: cd.cardBrand || b.pmBrand, cardLast4: cd.cardLast4 || b.pmLast4 }),
      initiatedBy: S(cd.initiatedBy || cc.initiatedBy),
      // We end it (§3.1 initiatedBy 'company'): never "as requested".
      byCompany: yes(S(cd.initiatedBy || cc.initiatedBy) === 'company'),
      // Monitoring ever ran (else no "your home will not be monitored").
      monitored: yes(cancelMonitored),
      paid: yes(cancelPaid),
      openAmount: Number(cd.openCents) > 0 ? fmtCad(cd.openCents) : '',
      chargeText: chargeTextFor({ openCents: cd.openCents, paid: cancelPaid, restart: cd.variant === 'restart' || d.variant === 'restart' }),
    },
    privacy: { contact: S(alarmS.privacyContact).trim() || brand.email },
    billing: {
      nextChargeDate: fmtDate(chargeDate, tz),
      cardBrand,
      cardLast4: last4,
      cardText: last4 ? `${cardBrand || 'Card'} ending in ${last4}` : '',
      cardExpiry,
      status: S(b.status),
      startedAt: fmtDate(b.startedAt, tz),
      endsAt: fmtDate(endsAt, tz),
    },
    payment: {
      number: S(pay.number),
      paidOn: fmtDate(pay.paidAt, tz),
      periodStart,
      periodEnd,
      period: periodStart && periodEnd ? `${periodStart} to ${periodEnd}` : periodStart || periodEnd,
      subtotal: fmtCad(pay.subtotalCents),
      tax: fmtCad(pay.taxCents),
      total: fmtCad(pay.totalCents),
      amountPaid: fmtCad(amountPaidCents),
      amountDue: fmtCad(amountDueCents),
      actionAmount: fmtCad(d.amountCents != null ? d.amountCents : pay.amountRemainingCents || pay.amountDueCents),
      dueOn: fmtDate(d.dueAt || pay.dueDate, tz),
      invoiceUrl: S(pay.hostedInvoiceUrl),
      pdfUrl: S(pay.invoicePdfUrl),
      failureReason,
      nextAttempt: fmtDate(nextAttempt, tz),
    },
    links,
    sign: {
      signerName: S(d.signerName).trim(),
      expiresAt: fmtDate(d.expiresAt, tz),
      reminderNumber: S(d.reminderNumber || ''),
    },
    reminder: { number: S(d.reminderNumber || '') },
    withdrawn: {
      sentAt: fmtDate(d.sentAt || envl.sentAt || firstRequest || null, tz),
      at: fmtDate(d.withdrawnAt || envl.voidedAt || null, tz),
      // A new agreement replaces it ("Withdraw and start again").
      replaced: yes(d.replaced),
    },
    submission: {
      at: fmtDate(d.submittedAt || (alarm.setup && alarm.setup.submittedAt), tz),
      confirmed: yes(d.confirmed),
      enteredByStaff: yes(d.variant === 'staff' || d.enteredByStaff),
      variant: S(d.variant),
    },
    request: {
      type: S(d.requestType),
      label: S(d.requestLabel).trim() || humanize(d.requestType),
      requestedAt: fmtDate(d.requestedAt || cr.requestedAt, tz),
      effectiveAt: requestEffective,
      refundRule: refundRuleText(d.refundRule, d.effectiveAt || cr.effectiveAt ? policy : '', { cents: d.refundCents }),
      // Cancel today: monitoring has already stopped (no "before that date").
      isToday: yes(requestToday),
      endsText: requestToday ? 'Today' : requestEffective,
      monitored: yes(requestMonitored),
      openAmount: Number(d.openCents) > 0 ? fmtCad(d.openCents) : '',
      chargeText: d.refundRule ? chargeTextFor({ openCents: d.openCents, paid: S(d.refundRule) !== 'nothing_paid' }) : '',
    },
    security: {
      what,
      whatText: what ? SECURITY_TEXT[what] || SECURITY_DEFAULT : '',
      at: fmtDateTime(d.at, tz),
    },
    callList: (alarm.callList || [])
      .filter((r) => r && (S(r.name).trim() || S(r.phone).trim()))
      .map((r, i) => ({
        n: String(i + 1),
        name: S(r.name).trim(),
        relationship: S(r.relationship).trim(),
        phone: S(r.phone).trim(),
        email: S(r.email).trim(),
        hasKeys: yes(r.hasKeys),
        keys: r.hasKeys ? 'Yes' : '',
      })),
    setup: {
      status: setupStatus,
      statusLabel: SETUP_STATUS_LABEL[setupStatus] || cap(setupStatus),
      submittedAt: fmtDate(alarm.setup && alarm.setup.submittedAt, tz),
      notes: S(alarm.setup && alarm.setup.notes).trim(),
    },
    dates: { today: fmtDate(now, tz), year: String(now.getFullYear()), timezone: tz },
    owner: { name: S(s.owner && s.owner.name), email: S(s.owner && s.owner.email), phone: S(s.owner && s.owner.phone) },
    settings: {
      payLinkTtlDays: S(d.ttlDays != null ? d.ttlDays : alarmS.payLinkTtlDays != null ? alarmS.payLinkTtlDays : 14),
      reminderDaysBefore: S(alarmS.reminderDaysBefore != null ? alarmS.reminderDaysBefore : 3),
      paymentSetupNudgeDays: S(alarmS.paymentSetupNudgeDays != null ? alarmS.paymentSetupNudgeDays : 3),
    },
    flags: {
      hasPassword: yes(d.hasPassword),
      awaitingPayment: yes(!status || status === 'awaiting_payment'),
      active: yes(status === 'active'),
      atPeriodEnd: yes(scheduled),
      isInvite: yes(purpose === 'invite'),
      hasPayLink: yes(links.payNow),
      hasCard: yes(last4),
      partialPayment: yes(pay.totalCents != null && amountPaidCents != null && Number(amountPaidCents) !== Number(pay.totalCents)),
      installed: yes(alarm.installationStatus === 'installed'),
      setupDone: yes(setupStatus === 'submitted' || setupStatus === 'legacy'),
      setupPending: yes(['not_started', 'in_progress', 'needs_confirmation'].includes(setupStatus)),
      monitoringStarted: yes(startedAt),
      isNudge: yes(d.nudge),
    },
    alert: {
      title: S(d.title),
      kind: S(d.alertKind),
      minimal: yes(minimal),
      lines: Array.isArray(d.lines) ? d.lines.filter(Boolean).map(S) : [],
    },
  };

  // A minimal alert (§6.2: setup, request and security alerts) carries the
  // title, the account number and the link: no names, addresses or phones,
  // whatever an edited template asks for.
  if (minimal) {
    ctx.homeowner = { name: '', allNames: '', firstName: '', primary: { name: '', email: '', phone: '' }, names: [] };
    ctx.recipient = { name: '', firstName: '' };
    ctx.purchasers = [];
    for (const k of Object.keys(ctx.property)) ctx.property[k] = '';
    ctx.client = { ...ctx.client, propertyLabel: '', address: '', addressLines: [] };
    ctx.alert.lines = [];
  }

  // §6.2: an email never sees the call list, the codes or the setup values.
  if (forEmail) {
    delete ctx.callList;
    delete ctx.setup;
  } else if (codes && typeof codes === 'object') {
    const pins = (codes.pins || [])
      .filter(Boolean)
      .map((p) => ({ name: S(p.name), pin: S(p.pin), type: S(p.type) || 'user', typeLabel: PIN_TYPE_LABEL[p.type] || PIN_TYPE_LABEL.user }));
    ctx.codes = {
      passcode: S(codes.passcode),
      duressPhrase: S(codes.duressPhrase),
      duressPin: S(codes.duressPin),
      pins,
      // The keypad section: where we hold PINs, or when some are on file
      // anyway (entered before the client type or the setting changed).
      pinsRequired: yes(pinsByRule || S(codes.duressPin).trim() || pins.some((p) => S(p.pin).trim())),
    };
  }
  return ctx;
}

// ---------------------------------------------------------------------------
// Handlebars (two dedicated instances: HTML-escaped for emails, plain text
// for PDF bodies and subjects)
// ---------------------------------------------------------------------------

const rootOf = (options) => (options && options.data && options.data.root) || {};
const isTextPart = (options) => Boolean(options && options.data && options.data.textPart);
const isOptions = (v) => Boolean(v && typeof v === 'object' && v.hash && v.data !== undefined);

function moneyHelper(v) {
  const s = S(v).trim();
  if (!s) return '';
  if (/^[^\d-]/.test(s) && !/^\d/.test(s)) return s; // already "$32.99"
  return fmtCad(s);
}

// A value that ends a sentence (R4-07): "9 a.m. to 5 p.m." stays as it is,
// "apexsurveillance.com" gets its period. A final . ! or ? (a closing quote
// or bracket after it counts) is kept; blank stays blank.
function sentenceHelper(v) {
  const s = isOptions(v) ? '' : S(v).replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return /[.!?]["'\u201D\u2019)\]]*$/.test(s) ? s : `${s}.`;
}

function dateHelper(v, options) {
  const s = S(v).trim();
  if (!s) return '';
  if (/^[A-Z][a-z]+ \d{1,2}, \d{4}$/.test(s)) return s; // already formatted
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return s;
  const root = rootOf(options);
  return fmtDate(d, (root.dates && root.dates.timezone) || DEFAULT_TIMEZONE);
}

// The email helpers (§6.1). `button(url, label)` keeps its argument order;
// every helper escapes what it prints and returns a SafeString, so {{…}}
// and {{{…}}} give the same result. In the text engine (subjects, PDF
// bodies) they print plain text. options.data.textPart (renderEmailTemplate)
// asks for the simple HTML the text part is made from.
function registerEmailHelpers(hbs, html) {
  const emails = () => require('./emails');
  hbs.registerHelper('button', function button(url, label, options) {
    if (typeof label !== 'string') {
      options = label;
      label = 'Open';
    }
    const u = S(url);
    if (!u) return '';
    if (!html) return `${label}: ${u}`;
    return new hbs.SafeString(emails().buttonHtml(u, label, rootOf(options).brand, { text: isTextPart(options) }));
  });
  // {{#callout title="…"}}…{{/callout}} or {{#callout "Title"}}…{{/callout}}
  hbs.registerHelper('callout', function callout(...args) {
    const options = args[args.length - 1];
    const title = typeof args[0] === 'string' && args.length > 1 ? args[0] : S(options && options.hash && options.hash.title);
    const inner = options && typeof options.fn === 'function' ? options.fn(this) : '';
    if (!html) return [title, S(inner).trim()].filter(Boolean).join(': ');
    return new hbs.SafeString(emails().calloutHtml(title, inner, rootOf(options).brand, { text: isTextPart(options) }));
  });
  // {{#facts}}{{{fact "Label" value}}}…{{/facts}}
  hbs.registerHelper('facts', function facts(options) {
    const inner = options && typeof options.fn === 'function' ? options.fn(this) : '';
    if (!html) return S(inner);
    return new hbs.SafeString(emails().factsHtml(inner, { text: isTextPart(options) }));
  });
  // {{{fact "Label" value}}} / {{{fact "Label" value bold=true}}}; '' without a value
  hbs.registerHelper('fact', function fact(label, value, options) {
    if (isOptions(value)) {
      options = value;
      value = '';
    }
    const hash = (options && options.hash) || {};
    if (!html) return S(value).trim() ? `${S(label)}: ${S(value)}\n` : '';
    const bold = hash.bold === true || hash.bold === 'true';
    return new hbs.SafeString(emails().factHtml(label, value, { bold, text: isTextPart(options) }));
  });
  // {{{divider}}}
  hbs.registerHelper('divider', function divider(options) {
    if (!html) return '';
    return new hbs.SafeString(emails().dividerHtml({ text: isTextPart(options) }));
  });
}

function createEngine({ html }) {
  const hbs = Handlebars.create();
  hbs.registerHelper('money', moneyHelper);
  hbs.registerHelper('date', dateHelper);
  hbs.registerHelper('upper', (v) => S(v).toUpperCase());
  hbs.registerHelper('lower', (v) => S(v).toLowerCase());
  hbs.registerHelper('eq', (a, b) => S(a) === S(b));
  hbs.registerHelper('default', (v, fallback) => (S(v).trim() !== '' ? v : typeof fallback === 'string' ? fallback : ''));
  hbs.registerHelper('sentence', sentenceHelper);
  registerEmailHelpers(hbs, html);
  return hbs;
}

const COMPILE_OPTS = { strict: false, assumeObjects: false, preventIndent: true };
const engines = { html: createEngine({ html: true }), text: createEngine({ html: false }) };

// The agreement's locked blocks are partials of the text engine, compiled
// here (noEscape like every PDF body). The trailing newline keeps the line
// after a standalone {{> block}} on its own line.
for (const [name, src] of Object.entries(AGREEMENT_PARTIALS)) {
  engines.text.registerPartial(name, engines.text.compile(`${src}\n`, { ...COMPILE_OPTS, noEscape: true }));
}

const compiled = new Map(); // `${mode}:${body}` → template fn (bounded)
const CACHE_MAX = 300;

function templateInvalid(err) {
  const msg = S(err && err.message).split('\n')[0].slice(0, 300) || 'Template error';
  return contractError('template_invalid', `Template error: ${msg}`);
}

function compileBody(mode, body) {
  const key = `${mode}:${body}`;
  let fn = compiled.get(key);
  if (fn) return fn;
  try {
    const hbs = engines[mode];
    // precompile parses + compiles now (compile() is lazy and would only
    // fail at render time); the resulting function is what we keep.
    hbs.precompile(body, { noEscape: mode === 'text' });
    fn = hbs.compile(body, { ...COMPILE_OPTS, noEscape: mode === 'text' });
  } catch (err) {
    throw templateInvalid(err);
  }
  if (compiled.size >= CACHE_MAX) compiled.delete(compiled.keys().next().value);
  compiled.set(key, fn);
  return fn;
}

function render(mode, body, ctx, { data } = {}) {
  const src = S(body);
  if (!src.trim()) return '';
  const fn = compileBody(mode, src);
  try {
    return fn(ctx || {}, data ? { data } : undefined);
  } catch (err) {
    throw templateInvalid(err);
  }
}

/** Handlebars, noEscape (PDF bodies, subjects, titles; the agreement partials). Throws template_invalid. */
function renderText(body, ctx) {
  return render('text', body, ctx);
}

/** Handlebars, HTML-escaped, helpers money / date / upper / button / callout / facts / fact / divider (email bodies). */
function renderHtml(body, ctx, { textPart = false } = {}) {
  return render('html', body, ctx, textPart ? { data: { textPart: true } } : {});
}

// ---------------------------------------------------------------------------
// Template checks (§6.2, §8.2)
// ---------------------------------------------------------------------------

// Every partial (with whether it sits inside a block helper) and every
// context path a template body names (pure; the AST of Handlebars.parse).
function scanTemplate(ast) {
  const partials = [];
  const paths = [];
  const visit = (node, depth) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const n of node) visit(n, depth);
      return;
    }
    if (node.type === 'PartialStatement' || node.type === 'PartialBlockStatement') {
      partials.push({ name: S(node.name && (node.name.original != null ? node.name.original : node.name.value)), nested: depth > 0 });
    }
    if (node.type === 'PathExpression') {
      const parts = Array.isArray(node.parts) ? node.parts.map(S) : [];
      if (!node.data) paths.push(parts.join('.'));
      else if (parts[0] === 'root') paths.push(parts.slice(1).join('.'));
    }
    const inner = node.type === 'BlockStatement' ? depth + 1 : depth;
    for (const [k, v] of Object.entries(node)) {
      if (k === 'loc' || !v || typeof v !== 'object') continue;
      visit(v, k === 'program' || k === 'inverse' ? inner : depth);
    }
  };
  visit(ast, 0);
  return { partials, paths };
}

function parseOrThrow(text, label, field) {
  try {
    return Handlebars.parse(S(text));
  } catch (err) {
    throw contractError('template_invalid', `${label}: ${S(err.message).split('\n')[0].slice(0, 300)}`, { field });
  }
}

/** The first context path an email may not use (§6.2), '' when none. */
function forbiddenEmailPath(paths) {
  for (const p of paths) {
    for (const f of EMAIL_FORBIDDEN_PATHS) if (p === f || p.startsWith(`${f}.`)) return p;
  }
  return '';
}

const FIELD_LABELS = [
  ['body', 'Body'],
  ['subject', 'Subject'],
  ['title', 'Title'],
  ['subtitle', 'Subtitle'],
  ['headerNote', 'Header note'],
];

/**
 * Throws when a template cannot be saved (pure):
 *  - template_invalid: a field does not compile, or fails to render against
 *    the sample context (a runtime error such as an unknown helper only
 *    shows when rendering); a locked block outside the agreement
 *  - not_allowed_in_email (400): an email names the call list, codes,
 *    setup values or panel users (§6.2)
 *  - missing_required_block (400): the agreement lacks, repeats or nests a
 *    locked block (§8.2)
 * @param {'email'|'pdf'} kind
 * @param {object} fields subject, title, subtitle, headerNote, body (and key)
 * @param {{key?: string}} [opts] the template key (agreement rules)
 */
function validateTemplate(kind, fields, { key } = {}) {
  const f = fields || {};
  const k = S(key || f.key);
  const asts = {};
  for (const [field, label] of FIELD_LABELS) asts[field] = parseOrThrow(f[field], label, field);

  const scans = Object.fromEntries(Object.entries(asts).map(([field, ast]) => [field, scanTemplate(ast)]));
  const bodyPartials = scans.body.partials;
  const isAgreement = k === 'agreement' || (!k && kind === 'pdf' && bodyPartials.length > 0);

  for (const [field, label] of FIELD_LABELS) {
    if (field === 'body' && isAgreement) continue;
    if (scans[field].partials.length) {
      throw contractError('template_invalid', `${label}: the locked agreement blocks ({{> …}}) can only be used in the agreement body`, { field });
    }
  }

  if (kind === 'email') {
    for (const field of ['body', 'subject']) {
      const bad = forbiddenEmailPath(scans[field].paths);
      if (bad) {
        throw contractError(
          'not_allowed_in_email',
          `Emails cannot include emergency contacts, codes or setup details ("${bad}"): they are only shown in the homeowner portal and on the code sheet`,
          { status: 400, field }
        );
      }
    }
  }

  if (isAgreement) {
    const counts = new Map();
    for (const p of bodyPartials) counts.set(p.name, (counts.get(p.name) || 0) + 1);
    const unknown = [...counts.keys()].filter((n) => !REQUIRED_AGREEMENT_BLOCKS.includes(n));
    if (unknown.length) throw contractError('template_invalid', `Body: unknown locked block {{> ${unknown[0]}}}`, { field: 'body' });
    const missing = REQUIRED_AGREEMENT_BLOCKS.filter((n) => !counts.get(n));
    const repeated = REQUIRED_AGREEMENT_BLOCKS.filter((n) => counts.get(n) > 1);
    const nested = [...new Set(bodyPartials.filter((p) => p.nested).map((p) => p.name))];
    if (missing.length || repeated.length || nested.length) {
      const parts = [];
      if (missing.length) parts.push(`missing ${missing.map((n) => `{{> ${n}}}`).join(', ')}`);
      if (repeated.length) parts.push(`used more than once: ${repeated.map((n) => `{{> ${n}}}`).join(', ')}`);
      if (nested.length) parts.push(`inside {{#if}} or {{#each}}: ${nested.map((n) => `{{> ${n}}}`).join(', ')}`);
      throw contractError('missing_required_block', `The agreement must keep each locked block exactly once, on its own line: ${parts.join('; ')}`, {
        status: 400,
        field: 'body',
        missing,
        repeated,
        nested,
      });
    }
  }

  const ctx = kind === 'email' ? sampleContext({ forEmail: true }) : sampleContext({ codes: true });
  const check = (mode, text, label, field) => {
    try {
      render(mode, S(text), ctx);
    } catch (err) {
      throw contractError('template_invalid', `${label}: ${S(err.message).replace(/^Template error: /, '')}`, { field });
    }
  };
  check(kind === 'email' ? 'html' : 'text', f.body, 'Body', 'body');
  check('text', f.subject, 'Subject', 'subject');
  check('text', f.title, 'Title', 'title');
  check('text', f.subtitle, 'Subtitle', 'subtitle');
  check('text', f.headerNote, 'Header note', 'headerNote');
}

const MISSING = Symbol('missing');
const UNKNOWN = Symbol('unknown'); // a scope we cannot see into: nothing in it is checked

// A path's value in a scope: MISSING when a part is not there, UNKNOWN when
// an empty sample list hides the shape. A list is looked into through its
// first sample item; its length is there too.
function resolveIn(scope, parts) {
  let v = scope;
  for (const part of parts) {
    if (v === UNKNOWN) return UNKNOWN;
    if (Array.isArray(v)) {
      if (part === 'length') {
        v = v.length;
        continue;
      }
      if (!/^\d+$/.test(part)) return MISSING;
      if (!v.length) return UNKNOWN;
      v = v[Number(part)] !== undefined ? v[Number(part)] : v[0];
      continue;
    }
    if (!v || typeof v !== 'object' || !Object.prototype.hasOwnProperty.call(v, part)) return MISSING;
    v = v[part];
  }
  return v;
}

// The scope inside {{#each list}} / {{#with x}} / {{#group}}: the first
// sample item of a list, the object itself, else UNKNOWN.
function innerScope(v) {
  if (Array.isArray(v)) return v.length && v[0] && typeof v[0] === 'object' ? v[0] : UNKNOWN;
  return v && typeof v === 'object' ? v : UNKNOWN;
}

/**
 * The placeholders a template names that print nothing (R4-13; pure).
 * Rendering is not strict, so a typo such as {{homeowner.nmae}} prints a
 * blank, and so does {{brand.phone}} inside {{#each}} without "../" or
 * "@root." (Handlebars does not look outside the list item). These are
 * paths the editor's sample context for that kind does not have; the
 * editor shows them as warnings and saving is still allowed. Helpers,
 * @index / @first and the like, "this", block parameters, literals and
 * the agreement's locked blocks are not checked.
 * @param {'email'|'pdf'} kind
 * @param {object} fields subject, title, subtitle, headerNote, body
 * @returns {{path: string, field: string}[]} in order, each path once per field
 */
function unknownPaths(kind, fields) {
  const f = fields || {};
  const root = kind === 'email' ? sampleContext({ forEmail: true }) : sampleContext({ codes: true });
  const helpers = new Set([...Object.keys(engines.text.helpers), ...Object.keys(engines.html.helpers)]);
  const out = [];
  const seen = new Set();
  for (const [field] of FIELD_LABELS) {
    let ast;
    try {
      ast = Handlebars.parse(S(f[field]));
    } catch {
      continue; // validateTemplate reports what does not compile
    }
    const add = (path) => {
      const k = `${field}\u0000${path}`;
      if (seen.has(k)) return;
      seen.add(k);
      out.push({ path, field });
    };
    // scopes: the context stack (root first); params: block parameter names in reach.
    const checkPath = (p, scopes, params) => {
      if (!p || p.type !== 'PathExpression') return;
      const parts = (p.parts || []).map(S);
      if (p.data) {
        if (parts[0] === 'root' && parts.length > 1 && resolveIn(scopes[0], parts.slice(1)) === MISSING) add(S(p.original));
        return;
      }
      if (!parts.length || params.has(parts[0])) return;
      const scope = scopes[Math.max(0, scopes.length - 1 - (Number(p.depth) || 0))];
      if (resolveIn(scope, parts) === MISSING) add(S(p.original));
    };
    const valueOf = (p, scopes) => {
      if (!p || p.type !== 'PathExpression' || p.data) return UNKNOWN;
      const v = resolveIn(scopes[Math.max(0, scopes.length - 1 - (Number(p.depth) || 0))], (p.parts || []).map(S));
      return v === MISSING ? UNKNOWN : v;
    };
    // {{name}} with no arguments is a helper call when a helper has that
    // name; "this.name" and "../name" never are.
    const isHelper = (p) =>
      p && p.type === 'PathExpression' && !p.data && !(Number(p.depth) > 0) && (p.parts || []).length === 1 && !/^(?:this|\.)(?:[./]|$)/.test(S(p.original)) && helpers.has(S(p.parts[0]));
    const checkArgs = (node, scopes, params) => {
      for (const a of node.params || []) {
        if (a.type === 'SubExpression') visit(a, scopes, params);
        else checkPath(a, scopes, params);
      }
      for (const pair of (node.hash && node.hash.pairs) || []) {
        if (pair.value && pair.value.type === 'SubExpression') visit(pair.value, scopes, params);
        else checkPath(pair.value, scopes, params);
      }
    };
    const visit = (node, scopes, params) => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'Program') {
        for (const st of node.body || []) visit(st, scopes, params);
        return;
      }
      if (node.type === 'MustacheStatement' || node.type === 'SubExpression') {
        const hasArgs = (node.params || []).length > 0 || ((node.hash && node.hash.pairs) || []).length > 0;
        if (!hasArgs && !isHelper(node.path)) checkPath(node.path, scopes, params);
        checkArgs(node, scopes, params);
        return;
      }
      if (node.type !== 'BlockStatement') return; // text, comments, partials, decorators
      checkArgs(node, scopes, params);
      const name = node.path && node.path.type === 'PathExpression' ? S(node.path.original) : '';
      let inner = scopes;
      if (isHelper(node.path)) {
        if (name === 'each' || name === 'with') inner = [...scopes, innerScope(valueOf((node.params || [])[0], scopes))];
      } else if (!(node.params || []).length) {
        // A section on a value: {{#group}}…{{/group}}.
        checkPath(node.path, scopes, params);
        const v = valueOf(node.path, scopes);
        if (v && typeof v === 'object') inner = [...scopes, innerScope(v)];
      }
      const blockParams = (node.program && node.program.blockParams) || [];
      visit(node.program, inner, blockParams.length ? new Set([...params, ...blockParams]) : params);
      visit(node.inverse, scopes, params);
    };
    visit(ast, [root], new Set());
  }
  return out;
}

// The email helpers that escape what they print themselves and hand back
// HTML (a SafeString): {{{button …}}} and {{button …}} give the same result.
const ESCAPING_HELPERS = new Set(['button', 'callout', 'facts', 'fact', 'divider']);

// "{{{homeowner.name}}}" → "{{homeowner.name}}"; "{{& x}}" → "{{x}}"; the
// whitespace marks (~) stay.
function escapedForm(text) {
  const t = S(text);
  let m = /^\{\{(~?)\{([\s\S]*)\}(~?)\}\}$/.exec(t);
  if (!m) m = /^\{\{(~?)&([\s\S]*?)(~?)\}\}$/.exec(t);
  return m ? `{{${m[1]}${m[2].trim()}${m[3]}}}` : t;
}

/**
 * The places an email body prints a value without HTML protection (pure):
 * {{{homeowner.name}}} or {{& homeowner.name}} on a data path, or on a
 * helper that returns plain text ({{{upper brand.companyName}}}). A name
 * with "<" in it would then be read as HTML. Only an email body is HTML:
 * subjects and PDF texts never escape, so the braces change nothing there.
 * The email helpers that escape what they print ({{{button …}}},
 * {{{fact …}}}, {{{divider}}}, the ones the defaults use) and literals are
 * left alone. The editor shows these with the unknown placeholders, before
 * saving; saving is still allowed.
 * @param {'email'|'pdf'} kind
 * @param {object} fields subject, title, subtitle, headerNote, body
 * @returns {{path: string, field: string, type: 'raw', text: string, message: string}[]}
 *   in order, each written form once
 */
function unescapedPaths(kind, fields) {
  if (kind !== 'email') return [];
  const src = S((fields || {}).body);
  if (!src.includes('{{')) return [];
  let ast;
  try {
    ast = Handlebars.parse(src);
  } catch {
    return []; // validateTemplate reports what does not compile
  }
  const lineStarts = [0];
  for (let i = 0; i < src.length; i += 1) if (src[i] === '\n') lineStarts.push(i + 1);
  const offset = (pos) => (pos && lineStarts[pos.line - 1] != null ? lineStarts[pos.line - 1] + pos.column : NaN);
  const sourceOf = (loc) => {
    const a = offset(loc && loc.start);
    const b = offset(loc && loc.end);
    return Number.isFinite(a) && Number.isFinite(b) && b > a ? src.slice(a, b) : '';
  };
  const out = [];
  const seen = new Set();
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'Program') {
      for (const st of node.body || []) visit(st);
      return;
    }
    if (node.type === 'BlockStatement') {
      visit(node.program);
      visit(node.inverse);
      return;
    }
    if (node.type !== 'MustacheStatement' || node.escaped !== false) return;
    const p = node.path;
    if (!p || p.type !== 'PathExpression') return; // a literal prints the template's own text
    const name = S(p.original);
    const helperCall = !p.data && !(Number(p.depth) > 0) && (p.parts || []).length === 1 && !/^(?:this|\.)(?:[./]|$)/.test(name);
    if (helperCall && ESCAPING_HELPERS.has(name)) return;
    const text = sourceOf(node.loc) || `{{{${name}}}}`;
    if (seen.has(text)) return;
    seen.add(text);
    out.push({ path: name, field: 'body', type: 'raw', text, message: `${text} prints the text without HTML protection: use ${escapedForm(text)}.` });
  };
  visit(ast);
  return out;
}

// ---------------------------------------------------------------------------
// Store (DocumentTemplate rows over the code defaults)
// ---------------------------------------------------------------------------

// Injectable dependencies (tests replace them; no DB in tests).
const deps = {
  model: () => require('../../models/DocumentTemplate'),
  dbReady: () => Boolean(mongoose.connection && mongoose.connection.readyState === 1),
  getSetting: () => require('../../models/Setting').getSingleton(),
  brandAsset: () => require('../../models/BrandAsset'),
  now: () => new Date(),
};

const notFound = (key) => contractError('not_found', `Unknown template "${S(key)}"`);

function defaultFields(def) {
  const out = {};
  for (const f of EDITABLE_FIELDS) out[f] = def[f];
  return out;
}

function sameAsDefault(row, def) {
  return EDITABLE_FIELDS.every((f) => (f === 'cover' ? Boolean(row[f]) === Boolean(def[f]) : S(row[f]) === S(def[f])));
}

function snapshot(fields, { version, updatedAt, updatedBy }) {
  return {
    version,
    subject: S(fields.subject),
    title: S(fields.title),
    subtitle: S(fields.subtitle),
    headerNote: S(fields.headerNote),
    cover: Boolean(fields.cover),
    body: S(fields.body),
    updatedAt: updatedAt || null,
    updatedBy: S(updatedBy),
  };
}

// A code default in the store's shape (never stored: no banner).
const asDefault = (def) => ({ ...def, upgradeAvailable: false });

function fromRow(row, def) {
  const isDefault = sameAsDefault(row, def);
  return {
    key: def.key,
    kind: def.kind,
    // Names and descriptions belong to the code (they are not editable).
    name: def.name || S(row.name),
    description: def.description || S(row.description),
    subject: S(row.subject),
    title: S(row.title),
    subtitle: S(row.subtitle),
    headerNote: S(row.headerNote),
    cover: Boolean(row.cover),
    body: S(row.body),
    enabled: row.enabled !== false,
    version: Number(row.version) || 1,
    updatedAt: row.updatedAt || null,
    updatedBy: S(row.updatedBy),
    isDefault,
    // §6.4: a newer default exists than the edited text stored here.
    upgradeAvailable: Boolean(row.upgradeAvailable) && !isDefault,
    stored: true,
    history: (row.history || []).slice().sort((a, b) => (b.version || 0) - (a.version || 0)),
  };
}

async function loadRow(key) {
  if (!deps.dbReady()) return null;
  try {
    return await deps.model().findOne({ key }).lean();
  } catch (err) {
    warnOnce('store-read', 'template store unavailable, using defaults:', err.message);
    return null;
  }
}

/** DB row or the code default. Throws not_found for an unknown key. */
async function getTemplate(key) {
  const def = defaultTemplate(key);
  if (!def) throw notFound(key);
  const row = await loadRow(key);
  return row ? fromRow(row, def) : asDefault(def);
}

// The template to render with: the stored one when it is enabled, else the
// default (a document must always render; a disabled email template makes
// renderEmail answer null instead).
async function effectiveTemplate(key) {
  const t = await getTemplate(key);
  return t.enabled ? t : defaultTemplate(key);
}

/** Every template key in display order with its stored state (no bodies). */
async function listTemplates() {
  let rows = [];
  if (deps.dbReady()) {
    try {
      // Bodies are needed for isDefault; the histories are not.
      rows = await deps.model().find({}).select('-history').lean();
    } catch (err) {
      warnOnce('store-read', 'template store unavailable, using defaults:', err.message);
    }
  }
  const byKey = new Map(rows.map((r) => [r.key, r]));
  return TEMPLATE_KEYS.map((key) => {
    const def = defaultTemplate(key);
    const t = byKey.has(key) ? fromRow(byKey.get(key), def) : asDefault(def);
    return {
      key,
      kind: t.kind,
      name: t.name,
      description: t.description,
      enabled: t.enabled,
      version: t.version,
      updatedAt: t.updatedAt,
      updatedBy: t.updatedBy,
      isDefault: t.isDefault,
      upgradeAvailable: t.upgradeAvailable,
      stored: t.stored,
    };
  });
}

// Validate a PUT body → only the fields present (typed, trimmed, bounded).
function cleanPatch(patch) {
  if (!patch || typeof patch !== 'object') throw contractError('validation_failed', 'A template object is required');
  const out = {};
  for (const f of ['subject', 'title', 'subtitle', 'headerNote']) {
    if (!(f in patch)) continue;
    if (patch[f] != null && typeof patch[f] !== 'string') throw contractError('validation_failed', `${f} must be text`, { field: f });
    const v = S(patch[f]).replace(/[\r\n]+/g, ' ').trim();
    if (v.length > MAX_LINE_CHARS) throw contractError('validation_failed', `${f} is too long (max ${MAX_LINE_CHARS} characters)`, { field: f });
    out[f] = v;
  }
  if ('body' in patch) {
    if (patch.body != null && typeof patch.body !== 'string') throw contractError('validation_failed', 'body must be text', { field: 'body' });
    const v = S(patch.body).replace(/\r\n?/g, '\n');
    if (v.length > MAX_BODY_CHARS) throw contractError('validation_failed', `body is too long (max ${MAX_BODY_CHARS} characters)`, { field: 'body' });
    out.body = v;
  }
  if ('cover' in patch) {
    if (typeof patch.cover !== 'boolean') throw contractError('validation_failed', 'cover must be true or false', { field: 'cover' });
    out.cover = patch.cover;
  }
  if ('enabled' in patch) {
    if (typeof patch.enabled !== 'boolean') throw contractError('validation_failed', 'enabled must be true or false', { field: 'enabled' });
    out.enabled = patch.enabled;
  }
  // The version the editor loaded (optional): saveTemplate / resetTemplate
  // refuse the write when the stored version has moved on since.
  if ('version' in patch && patch.version != null && patch.version !== '') {
    out.version = parseVersion(patch.version);
  }
  return out;
}

// A client-supplied template version → positive integer (validation_failed otherwise).
function parseVersion(v) {
  const n = typeof v === 'number' || typeof v === 'string' ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 1e9) throw contractError('validation_failed', 'version must be a positive whole number', { field: 'version' });
  return n;
}

// Lost-update guard: the editor saved from version `expected`, the store is at
// `current`. Both saveTemplate and resetTemplate check this before writing.
function assertVersion(expected, current) {
  if (expected == null || expected === current) return;
  throw contractError(
    'invalid_state',
    `This template was changed by someone else (you loaded version ${expected}, the current version is ${current}). Reload and try again.`
  );
}

function requireStore() {
  if (!deps.dbReady()) throw contractError('not_configured', 'The template store is unavailable (database not connected)');
  return deps.model();
}

/**
 * Save edits: validates (compiles + renders + the §6.2 / §8.2 rules) the
 * result, keeps the previous version in history (newest HISTORY_LIMIT) and
 * bumps the version. Two guards against editors overwriting each other:
 * `patch.version` (the version the editor loaded) must equal the stored
 * version, and the write itself is a compare-and-set on the version read here.
 * @returns the saved template (getTemplate shape)
 */
async function saveTemplate(key, patch, { user = '' } = {}) {
  const def = defaultTemplate(key);
  if (!def) throw notFound(key);
  const { version: expected, ...clean } = cleanPatch(patch);
  const Model = requireStore();
  const row = await Model.findOne({ key }).lean();
  const current = row ? fromRow(row, def) : asDefault(def);
  assertVersion(expected, current.version);
  const merged = { ...defaultFields(current), ...clean };
  validateTemplate(def.kind, merged, { key });
  const contentChanged = EDITABLE_FIELDS.some((f) => (f === 'cover' ? Boolean(merged[f]) !== Boolean(current[f]) : S(merged[f]) !== S(current[f])));
  const now = deps.now();
  const who = S(user).slice(0, 120);
  // Nothing to store: an untouched default stays a default (no row, so the
  // list keeps reporting it as not customised).
  if (!row && !contentChanged && clean.enabled !== false) return asDefault(def);
  const fingerprint = templateFingerprint(def);
  if (!row) {
    const doc = {
      key,
      kind: def.kind,
      name: def.name,
      description: def.description,
      ...merged,
      enabled: clean.enabled !== undefined ? clean.enabled : true,
      version: contentChanged ? 2 : 1,
      updatedBy: who,
      upgradeAvailable: false,
      defaultFingerprint: fingerprint,
      history: contentChanged ? [snapshot(defaultFields(def), { version: 1, updatedAt: now, updatedBy: '' })] : [],
    };
    try {
      await Model.create(doc);
    } catch (err) {
      if (err && err.code === 11000) throw contractError('invalid_state', 'This template was just created by someone else. Reload and try again.');
      throw err;
    }
  } else {
    const set = { ...clean, updatedBy: who };
    // Saving the default text again clears the "new default" banner.
    if (sameAsDefault(merged, def)) Object.assign(set, { upgradeAvailable: false, defaultFingerprint: fingerprint });
    const update = { $set: set };
    if (contentChanged) {
      set.version = current.version + 1;
      update.$push = { history: { $each: [snapshot(current, { version: current.version, updatedAt: row.updatedAt || now, updatedBy: row.updatedBy })], $slice: -HISTORY_LIMIT } };
    }
    const r = await Model.updateOne({ key, version: row.version }, update);
    if (!r || !r.matchedCount) throw contractError('invalid_state', 'This template was changed by someone else. Reload and try again.');
  }
  return getTemplate(key);
}

/**
 * Back to the code default (the edited version goes into history; the
 * "new default" banner is cleared). `version` (optional) = the version the
 * editor loaded; invalid_state when the stored one differs. The agreement:
 * agreement_not_published until it is published (assertAgreementPublished).
 */
async function resetTemplate(key, { user = '', version } = {}) {
  const def = defaultTemplate(key);
  if (!def) throw notFound(key);
  const expected = version == null || version === '' ? null : parseVersion(version);
  const Model = requireStore();
  if (key === 'agreement') await assertAgreementPublished();
  const row = await Model.findOne({ key }).lean();
  if (!row) {
    assertVersion(expected, def.version);
    return asDefault(def);
  }
  const current = fromRow(row, def);
  assertVersion(expected, current.version);
  const update = {
    $set: {
      ...defaultFields(def),
      enabled: true,
      version: current.version + 1,
      updatedBy: S(user).slice(0, 120),
      upgradeAvailable: false,
      defaultFingerprint: templateFingerprint(def),
    },
    $push: { history: { $each: [snapshot(current, { version: current.version, updatedAt: row.updatedAt || deps.now(), updatedBy: row.updatedBy })], $slice: -HISTORY_LIMIT } },
  };
  const r = await Model.updateOne({ key, version: row.version }, update);
  if (!r || !r.matchedCount) throw contractError('invalid_state', 'This template was changed by someone else. Reload and try again.');
  return getTemplate(key);
}

// The agreement's code default is the new agreement (§8.1), and only
// Settings → Agreement & legal → Publish switches to it: Publish checks the
// company details it prints, and contracts sent from then on carry its terms
// version and legal rules (envelopeSync.sendSnapshot). Before that, a reset
// would put the new wording on contracts sent under the old terms version,
// so reset and "Use the new default" answer 409 agreement_not_published.
/**
 * Whether the new agreement is published (Settings alarm.agreementApproval
 * .publishedAt), for the editor: until then it offers no Reset or "Use the
 * new default" on the agreement (H-1; assertAgreementPublished stays the
 * backstop). null when Settings cannot be read: the editor then leaves the
 * buttons and the server decides.
 * @returns {Promise<boolean|null>}
 */
async function agreementPublishedState() {
  try {
    const s = plain(await deps.getSetting()) || {};
    const approval = (s.alarm && s.alarm.agreementApproval) || {};
    return Boolean(approval.publishedAt);
  } catch {
    return null;
  }
}

async function assertAgreementPublished() {
  let s;
  try {
    s = plain(await deps.getSetting()) || {};
  } catch (err) {
    throw contractError('not_configured', 'Settings could not be read, so the agreement was not changed. Try again.');
  }
  const approval = (s.alarm && s.alarm.agreementApproval) || {};
  if (!approval.publishedAt) {
    throw contractError(
      'agreement_not_published',
      'The agreement changes only when you publish the new one: Settings → Agreement & legal → Publish new agreement. Until then lot clients keep the agreement you use today.'
    );
  }
}

/**
 * "Use the new default" (§6.5 upgrade banner): the same as resetTemplate —
 * the current text goes into history and the default becomes the new
 * version. The agreement answers 409 agreement_not_published until it is
 * published (assertAgreementPublished): Publish (publishNewAgreement) is
 * the way to the new agreement.
 */
function useDefault(key, opts = {}) {
  return resetTemplate(key, opts);
}

/**
 * "Keep my version": hides the upgrade banner until the next default ships
 * (the stored text is unchanged; the version is not bumped).
 */
async function dismissUpgrade(key, { version } = {}) {
  const def = defaultTemplate(key);
  if (!def) throw notFound(key);
  const expected = version == null || version === '' ? null : parseVersion(version);
  const Model = requireStore();
  const row = await Model.findOne({ key }).lean();
  if (!row) return asDefault(def);
  assertVersion(expected, Number(row.version) || 1);
  const r = await Model.updateOne({ key, version: row.version }, { $set: { upgradeAvailable: false, defaultFingerprint: templateFingerprint(def) } });
  if (!r || !r.matchedCount) throw contractError('invalid_state', 'This template was changed by someone else. Reload and try again.');
  return getTemplate(key);
}

/**
 * Publish the new default agreement (§8.1; S1 calls it from the Settings
 * publish endpoint): saves the code default agreement as the current
 * version (the previous text goes into history, author `by`) and clears the
 * upgrade banner. Contracts sent from now on print it.
 * @param {{by?: string}} [opts] the user who published
 * @returns the stored agreement template (getTemplate shape, with its version)
 */
async function publishNewAgreement({ by = '' } = {}) {
  const key = 'agreement';
  const def = defaultTemplate(key);
  const Model = requireStore();
  const who = S(by).slice(0, 120);
  const fingerprint = templateFingerprint(def);
  const row = await Model.findOne({ key }).lean();
  if (!row) {
    try {
      await Model.create({
        key,
        kind: def.kind,
        name: def.name,
        description: def.description,
        ...defaultFields(def),
        enabled: true,
        version: 1,
        updatedBy: who,
        upgradeAvailable: false,
        defaultFingerprint: fingerprint,
        history: [],
      });
    } catch (err) {
      if (err && err.code === 11000) throw contractError('invalid_state', 'The agreement template was just created by someone else. Try again.');
      throw err;
    }
    return getTemplate(key);
  }
  const current = fromRow(row, def);
  const set = { upgradeAvailable: false, defaultFingerprint: fingerprint };
  const update = { $set: set };
  if (!current.isDefault || !current.enabled) {
    Object.assign(set, { ...defaultFields(def), enabled: true, version: current.version + 1, updatedBy: who });
    update.$push = { history: { $each: [snapshot(current, { version: current.version, updatedAt: row.updatedAt || deps.now(), updatedBy: row.updatedBy })], $slice: -HISTORY_LIMIT } };
  }
  const r = await Model.updateOne({ key, version: row.version }, update);
  if (!r || !r.matchedCount) throw contractError('invalid_state', 'The agreement template was changed by someone else. Reload and try again.');
  return getTemplate(key);
}

/**
 * Boot step after seedDocumentTemplates (§6.4; seedBoot.upgradeTemplateDefaults):
 *  - a stored template equal to today's default: nothing to do (a stale
 *    banner is cleared)
 *  - equal to a default this code shipped before (LEGACY_FINGERPRINTS), so
 *    nobody edited it: today's default is saved as a new version (author
 *    'system-upgrade', the old text in history) — EXCEPT the agreement,
 *    which is never replaced automatically (§8.1)
 *  - anything else (edited, or the agreement): upgradeAvailable is raised
 *    once per new default (a dismissed banner stays dismissed until the
 *    next default ships)
 * Idempotent; never throws for one template (logged and counted in failed).
 * @returns {Promise<{upgraded: string[], flagged: string[], cleared: string[], unchanged: string[], failed: string[]}|{skipped: true, reason: string}>}
 */
async function upgradeDefaults() {
  if (!deps.dbReady()) return { skipped: true, reason: 'db_not_connected' };
  const Model = deps.model();
  const rows = await Model.find({}).lean();
  const out = { upgraded: [], flagged: [], cleared: [], unchanged: [], failed: [] };
  for (const row of rows || []) {
    const key = S(row && row.key);
    const def = defaultTemplate(key);
    if (!def) continue; // a template this code no longer has: left alone
    const current = templateFingerprint(def);
    const stored = templateFingerprint(row);
    try {
      if (stored === current) {
        if (row.upgradeAvailable || row.defaultFingerprint !== current) {
          await Model.updateOne({ key, version: row.version }, { $set: { upgradeAvailable: false, defaultFingerprint: current } });
          out.cleared.push(key);
        } else {
          out.unchanged.push(key);
        }
        continue;
      }
      if (row.defaultFingerprint === current) {
        out.unchanged.push(key); // already offered (or dismissed) for this default
        continue;
      }
      const unedited = (LEGACY_FINGERPRINTS[key] || []).includes(stored);
      if (unedited && key !== 'agreement') {
        const version = Number(row.version) || 1;
        const r = await Model.updateOne(
          { key, version: row.version },
          {
            $set: { ...defaultFields(def), version: version + 1, updatedBy: UPGRADE_AUTHOR, upgradeAvailable: false, defaultFingerprint: current },
            $push: { history: { $each: [snapshot(row, { version, updatedAt: row.updatedAt || deps.now(), updatedBy: row.updatedBy })], $slice: -HISTORY_LIMIT } },
          }
        );
        (r && r.matchedCount ? out.upgraded : out.unchanged).push(key);
      } else {
        await Model.updateOne({ key, version: row.version }, { $set: { upgradeAvailable: true, defaultFingerprint: current } });
        out.flagged.push(key);
      }
    } catch (err) {
      out.failed.push(key);
      console.warn(`[templates] default upgrade of ${key} failed:`, err.message);
    }
  }
  if (out.upgraded.length) console.log(`[templates] upgraded ${out.upgraded.length} template(s) to the new defaults: ${out.upgraded.join(', ')}`);
  if (out.flagged.length) console.log(`[templates] new defaults available (edited templates kept): ${out.flagged.join(', ')}`);
  return out;
}

/** Insert the defaults that are missing (never overwrites). Called from seedBoot. */
async function seedDocumentTemplates() {
  if (!deps.dbReady()) {
    console.warn('[templates] seed skipped: database not connected');
    return { inserted: 0, skipped: true };
  }
  const Model = deps.model();
  const existing = new Set((await Model.find({}, { key: 1 }).lean()).map((r) => r.key));
  const missing = TEMPLATE_KEYS.filter((k) => !existing.has(k)).map((key) => {
    const def = defaultTemplate(key);
    return {
      key,
      kind: def.kind,
      name: def.name,
      description: def.description,
      ...defaultFields(def),
      enabled: true,
      version: 1,
      updatedBy: '',
      upgradeAvailable: false,
      defaultFingerprint: templateFingerprint(def),
      history: [],
    };
  });
  if (missing.length) {
    try {
      await Model.insertMany(missing, { ordered: false });
    } catch (err) {
      // A concurrent boot inserted some of them: fine.
      if (!(err && (err.code === 11000 || /E11000/.test(S(err.message))))) throw err;
    }
    console.log(`[templates] seeded ${missing.length} document template(s): ${missing.map((m) => m.key).join(', ')}`);
  }
  return { inserted: missing.length };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

async function loadSetting(setting) {
  if (setting) return plain(setting);
  if (!deps.dbReady()) return {};
  try {
    return plain(await deps.getSetting()) || {};
  } catch (err) {
    warnOnce('setting', 'settings unavailable while rendering a template:', err.message);
    return {};
  }
}

let bundledLogo;
function bundledLogoBuffer() {
  if (bundledLogo === undefined) {
    try {
      bundledLogo = fs.readFileSync(BUNDLED_LOGO);
    } catch (err) {
      bundledLogo = null;
      warnOnce('logo', 'bundled logo missing:', err.message);
    }
  }
  return bundledLogo;
}

// The uploaded logo (BrandAsset, PNG/JPEG only — pdfkit can't draw SVG) or
// the bundled one. Never throws.
async function loadLogo(setting) {
  const key = S(setting && setting.alarm && setting.alarm.brand && setting.alarm.brand.logoAsset).trim();
  if (key && deps.dbReady()) {
    try {
      const asset = await deps.brandAsset().findOne({ key }).lean();
      if (asset && asset.data) {
        const type = S(asset.contentType).toLowerCase();
        if (/png|jpe?g/.test(type)) return Buffer.isBuffer(asset.data) ? asset.data : Buffer.from(asset.data.buffer || asset.data);
        warnOnce(`logo-type:${type}`, `uploaded logo is ${type || 'unknown'}; PDFs use the bundled PNG (upload a PNG or JPEG to change it)`);
      }
    } catch (err) {
      warnOnce('logo-read', 'uploaded logo unavailable, using the bundled one:', err.message);
    }
  }
  return bundledLogoBuffer();
}

/**
 * Block data a document can always fall back on, built from the context
 * (pure). contractDocuments.buildBlocks uses it with the completion-time
 * defaults applied; a [[tag]] with no data prints a muted note.
 *   cover        { title, subtitle, rows: [[label, value]] }   welcome packet cover
 *   account      { rows }  code sheet: holder, account, property, centre
 *   codewords    { items: [{ label, value, note }] }   only with codes AND a passcode
 *   usercodes    { columns, rows, empty }  PINs + the duress PIN (codes only)
 *   calllist     { columns, rows, widths }  contacts in call order (+ keys)
 *   confidential { text, note }   the code sheet's band
 *   emergencybar { text }
 *   contactcard  { cards: [{ label, value, note, emphasis }] }   who to call
 *   letterhead   { name, lines }   proof of monitoring
 *   proof        { rows }   proof of monitoring facts
 *   kv / system / whotocall / signoff   (kept for stored templates)
 */
function defaultBlocks(key, ctx) {
  const b = ctx.brand || {};
  const h = ctx.homeowner || { primary: {} };
  const acc = ctx.account || {};
  const cl = ctx.client || {};
  const pr = ctx.property || {};
  const sys = ctx.system || {};
  const mon = ctx.monitoring || {};
  const pkg = ctx.package || {};
  const pricing = ctx.pricing || {};
  const contract = ctx.contract || {};
  const codes = ctx.codes || null;
  const rows = (list) => list.filter(([, v]) => S(v).trim());
  const address = S(cl.address) || S(pr.address);
  const centrePhone = S(b.monitoringCentrePhone);
  const planText = pkg.key || pricing.total ? `${pkg.label}${pricing.total ? `, ${pricing.total} a month including ${pricing.taxLabel}` : ''}` : '';
  // The proof letter goes to insurers: it states the monitoring, never the
  // billing (a past due account is still monitored).
  // A cancellation already scheduled is part of the status: an insurer must
  // not rely on monitoring that ends on a date we already know.
  const monitoredNow = contract.status === 'active' || contract.status === 'past_due';
  let statusToday = S(contract.statusLabel);
  if (monitoredNow && mon.ending) statusToday = mon.endsAt ? `Active until ${mon.endsAt} (cancellation scheduled)` : 'Active (cancellation scheduled)';
  else if (monitoredNow) statusToday = 'Active: monitored 24 hours a day, 7 days a week';
  const blocks = {
    cover: {
      title: `Welcome to ${b.companyName}`,
      subtitle: h.name ? `Prepared for ${h.name}` : '',
      rows: rows([
        ['Household', h.name],
        ['Property', address],
        ['Monitoring account', acc.number],
        ['Plan', planText],
        mon.started ? ['Monitoring since', mon.startedAt] : ['Monitoring starts', 'Once your system is connected and tested'],
      ]),
    },
    // Code sheet header grid (§8.5): two rows, so the sheet stays one page;
    // the company line is on the emergency bar under it. Without a separate
    // monitoring centre number the company line is the one to call.
    account: {
      rows: rows([
        ['Account holder', h.name],
        ['Monitoring account', acc.number],
        ['Property', address],
        ['Monitoring centre phone', centrePhone || S(b.phone)],
      ]),
    },
    kv: {
      rows: rows([
        ['Service address', address],
        ['Monitoring account', acc.number],
        ['Installed on', acc.installedOn],
        ['Installed by', acc.installedBy],
        ['Monitored by', acc.monitoredBy],
      ]),
    },
    system: {
      rows: rows([
        ['Main panel', sys.panelModel],
        ['Secondary keypads', sys.keypads],
        ['Sensors', sys.sensors],
        ['Connection', sys.connection],
      ]),
    },
    calllist: {
      columns: ['#', 'Name', 'Relationship', 'Phone', 'Has a key'],
      widths: [0.06, 0.3, 0.22, 0.27, 0.15],
      rows: (ctx.callList || []).map((r) => [r.n, r.name, r.relationship, r.phone, r.keys || '']),
      empty: 'No emergency contacts yet. Add them in your homeowner portal.',
    },
    confidential: {
      text: 'CONFIDENTIAL — keep in a safe place',
      note: 'Do not email, text or photograph this sheet. Shred old copies when your codes change.',
    },
    emergencybar: {
      text: [
        `Emergency ${b.emergencyNumber}`,
        centrePhone ? `${b.monitoringCentreName} ${centrePhone}` : '',
        `${b.companyName} ${b.phone}`,
      ]
        .filter(Boolean)
        .join('   |   '),
    },
    whotocall: {
      cards: [
        { label: 'Emergency', value: b.emergencyNumber, note: 'Fire, medical or a crime in progress' },
        { label: b.companyName, value: b.phone, note: `Service, questions and changes to your account. ${b.email}`.trim() },
      ],
    },
    // Who to call (§8.5): the emergency number, the monitoring centre and the
    // company. Without a separate centre number the company line is the one
    // for alarms too, so it is one card rather than the same number twice.
    contactcard: {
      cards: [
        { label: 'Emergency', value: b.emergencyNumber, note: 'Police, fire or ambulance. Call first in any emergency.', emphasis: true },
        ...(centrePhone
          ? [{ label: b.monitoringCentreName, value: centrePhone, note: 'Monitoring centre, 24 hours a day: about an alarm, or to put your system on test.' }]
          : []),
        {
          label: b.companyName,
          value: b.phone,
          note: [
            centrePhone ? 'Service, billing and changes to your account.' : 'About an alarm, a system test, service, billing or changes to your account.',
            S(b.email),
            b.officeHours ? `Office hours: ${b.officeHours}` : '',
          ]
            .filter(Boolean)
            .join('\n'),
        },
      ],
    },
    signoff: { lines: ['Welcome aboard,', `The ${b.companyName} team`] },
    letterhead: {
      name: S(b.legalName) || S(b.companyName),
      lines: [
        b.operatingAs ? `Operating as ${b.operatingAs}` : '',
        S(b.address),
        [b.phone, b.email].filter(Boolean).join('  ·  '),
        S(b.website),
      ].filter(Boolean),
    },
    proof: {
      rows: rows([
        ['Account holder', h.name],
        ['Property monitored', address],
        ['Monitoring account', acc.number],
        ['Monitored since', mon.startedAt],
        ['Status today', statusToday],
        ['Monitoring centre', b.monitoringCentreName],
      ]),
    },
  };
  if (codes) {
    // Short notes: the sheet's "How to use" list explains the rest, and the
    // sheet has to stay one page.
    const words = [];
    if (S(codes.passcode).trim()) {
      words.push({ label: 'Disarm phrase', value: codes.passcode, note: 'Give this when the monitoring centre calls you.' });
      if (S(codes.duressPhrase).trim()) {
        words.push({ label: 'Duress word', value: codes.duressPhrase, note: 'Say this instead only if you are being forced.' });
      }
    }
    if (words.length) blocks.codewords = { items: words };
    blocks.usercodes = {
      columns: ['User', 'PIN', 'Type'],
      widths: [0.36, 0.14, 0.5],
      rows: [
        ...(codes.pins || []).map((p) => [p.name, p.pin, p.typeLabel]),
        ...(codes.duressPin ? [['Duress PIN', codes.duressPin, 'Disarms and silently alerts the monitoring centre']] : []),
      ],
      empty: 'No keypad codes are on file with us.',
    };
  }
  return blocks;
}

/**
 * Render a PDF template object (no DB): builds the context, substitutes the
 * placeholders, fills in any block the caller did not supply, draws the PDF.
 */
async function renderDocumentTemplate(template, { contract, setting, codes = null, blocks = {}, logo, data = {}, meta = {}, extra = {} } = {}) {
  const s = plain(setting) || {};
  const ctx = buildContext({ contract, setting: s, data, codes, extra });
  const bodyText = renderText(template.body, ctx);
  const tpl = {
    title: renderText(template.title, ctx),
    subtitle: renderText(template.subtitle, ctx),
    headerNote: renderText(template.headerNote, ctx),
    cover: Boolean(template.cover),
    // The code sheet is meant to be one page that lives by the panel.
    compact: template.key === 'code_sheet',
  };
  const merged = { ...defaultBlocks(template.key, ctx), ...(blocks || {}) };
  const c = plain(contract) || {};
  return documentPdf.renderDocumentPdf({
    template: tpl,
    bodyText,
    brand: ctx.brand,
    logo: logo != null ? logo : await loadLogo(s), // null/undefined = the brand (or bundled) logo
    blocks: merged,
    meta: { number: c.number || '', accountNumber: ctx.account.number, generatedAt: deps.now(), ...meta },
  });
}

/**
 * Render a stored document ('code_sheet' / 'welcome_packet' /
 * 'proof_of_monitoring'; 'agreement' delegates to agreementPdf). Loads the
 * template and, when not given, the settings and the logo.
 * @returns {Promise<Buffer>}
 */
async function renderDocument(key, { contract, setting, codes = null, blocks = {}, logo, data = {}, meta = {}, extra = {} } = {}) {
  if (!isTemplateKey(key) || DEFAULTS[key].kind !== 'pdf') throw notFound(key);
  if (key === 'agreement') return require('./agreementPdf').renderAgreementForContract(plain(contract) || {});
  const template = await effectiveTemplate(key);
  const s = await loadSetting(setting);
  const args = { contract, setting: s, codes, blocks, logo, data, meta, extra };
  try {
    return await renderDocumentTemplate(template, args);
  } catch (err) {
    // A stored template that breaks at render time (a save made before the
    // render check, a helper that only fails on real data …) must never stop
    // a code sheet or welcome packet: print the built-in document and warn
    // once per stored version.
    if (!template.stored || !(err && err.code === 'template_invalid')) throw err;
    warnOnce(`doc-fallback:${key}:${template.version}`, `stored ${key} template v${template.version} is unusable (${err.message}); rendering the built-in default`);
    return renderDocumentTemplate(defaultTemplate(key), args);
  }
}

/**
 * Render an email template object (no DB) in the brand shell (§6.1).
 * @param {object} template { key, subject, body, version }
 * @param {{contract?: object, setting?: object, data?: object, payment?: object|null,
 *   logo?: {url: string, width: number, height: number}|null}} args
 *   logo = emails.emailLogoFrom(...) (https + PNG/JPEG), else the name is printed
 * @returns {{subject: string, html: string, text: string, template: {key: string, version: number}}}
 */
function renderEmailTemplate(template, { contract, setting, data = {}, payment = null, logo = null } = {}) {
  const s = plain(setting) || {};
  const ctx = buildContext({ contract, setting: s, data, payment, forEmail: true });
  const subject = renderText(template.subject, ctx).replace(/\s+/g, ' ').trim();
  const body = renderHtml(template.body, ctx);
  const bodyForText = renderHtml(template.body, ctx, { textPart: true });
  const kind = defaults.emailKindOf(template.key) || '';
  const emails = require('./emails');
  const shell = { brand: ctx.brand, contract: plain(contract), setting: s, minimal: kind === 'admin_alert' };
  return {
    subject,
    html: emails.brandLayout(body, { ...shell, logo }),
    text: emails.textLayout(bodyForText, shell),
    template: { key: template.key, version: template.version },
  };
}

/**
 * Template-first email rendering: null when there is no enabled stored
 * template for the kind (the caller then uses its default builder); throws
 * template_invalid when the stored template is broken.
 * @returns {Promise<{subject: string, html: string, text: string} | null>}
 */
async function renderEmail(kind, { contract, setting, data = {}, payment = null, logo = null } = {}) {
  const key = `email_${S(kind)}`;
  if (!isTemplateKey(key)) return null;
  const row = await loadRow(key);
  if (!row || row.enabled === false) return null;
  const template = fromRow(row, defaultTemplate(key));
  const s = await loadSetting(setting);
  return renderEmailTemplate(template, { contract, setting: s, data, payment, logo });
}

// ---------------------------------------------------------------------------
// Samples (previews, placeholder catalog, test sends, tests). Deliberately
// and visibly fictional: the Example household at 1 Example Lane, example.com
// addresses, 555 phone numbers, a made-up account number and made-up codes.
// Never copy a real customer's sheet here — these values are served by
// GET /placeholders, printed on every preview PDF and mailed by test sends.
// (contractTemplates.test.js checks the markers.)
// ---------------------------------------------------------------------------

const SAMPLE_ID = '6560a0000000000000000abc';
const SAMPLE_LOT = '6560a0000000000000000def';
const SAMPLE_ACCOUNT = 'AK00042';
const SAMPLE_NUMBER = 'GA-2026-00042';
// The sample's place in both sequences, and the day it was signed.
const SAMPLE_SEQ = 42;
const SAMPLE_SIGNED_AT = new Date('2026-12-01T15:00:00Z');

/**
 * The sample's agreement and account numbers in the owner's own formats
 * (V-13): Settings alarm.numberPrefix ("NW-2026-00042") and
 * alarm.accountPrefix / accountDigits ("NM00042"). Without a setting, or
 * with values the formatters refuse: GA-2026-00042 and AK00042.
 * @param {object|null} setting
 * @returns {{number: string, account: string}}
 */
function sampleNumbers(setting) {
  const a = (setting && setting.alarm) || {};
  let number = SAMPLE_NUMBER;
  let account = SAMPLE_ACCOUNT;
  if (setting) {
    try {
      number = require('../../models/AlarmContract').formatNumber(SAMPLE_SEQ, SAMPLE_SIGNED_AT, a.numberPrefix == null ? undefined : a.numberPrefix);
    } catch {
      number = SAMPLE_NUMBER;
    }
    try {
      account = require('./alarmAccount').formatAccountNumber(a.accountPrefix == null ? undefined : a.accountPrefix, SAMPLE_SEQ, a.accountDigits);
    } catch {
      account = SAMPLE_ACCOUNT;
    }
  }
  return { number, account };
}

/**
 * The sample household (a lot client, signed online, monitored).
 * @param {{signingMode?: string, clientType?: 'lot'|'custom', setting?: object|null}} [opts]
 *   signingMode 'in_person' / 'paper' = a direct agreement (statutory
 *   statement, agreement details, company signature); clientType 'custom' =
 *   a client without a builder lot; setting = the Settings whose number
 *   formats the sample uses (sampleNumbers)
 */
function sampleContract({ signingMode = 'remote', clientType = 'lot', setting = null } = {}) {
  const custom = clientType === 'custom';
  const direct = signingMode === 'in_person' || signingMode === 'paper';
  const ids = sampleNumbers(setting);
  return {
    _id: SAMPLE_ID,
    number: ids.number,
    status: 'active',
    clientType: custom ? 'custom' : 'lot',
    clientKey: custom ? `client:${SAMPLE_ID}` : `lot:${SAMPLE_LOT}`,
    lot: custom ? null : SAMPLE_LOT,
    signingMode: ['in_person', 'paper', 'remote'].includes(signingMode) ? signingMode : 'remote',
    signingDetails: direct
      ? {
          place: 'Anytown, Ontario',
          solicitedBy: '',
          negotiatedBy: 'Sam Example',
          concludedBy: 'Sam Example',
          representativeTitle: 'Sales representative',
          negotiatedInPerson: true,
        }
      : { place: '', solicitedBy: '', negotiatedBy: '', concludedBy: '', representativeTitle: '', negotiatedInPerson: false },
    companySigner: direct ? { name: 'Sam Example', title: 'Sales representative', email: 'sam@example.com' } : {},
    package: 'smart',
    pricing: { unitCents: 3299, taxBps: 1300, taxCents: 429, totalCents: 3728, currency: 'cad' },
    property: custom
      ? { address: '1 Example Lane', city: 'Anytown', province: 'ON', postalCode: 'A1A 1A1', lotNumber: '', projectName: '', model: '', closingDate: null }
      : {
          projectName: 'Example Heights',
          model: 'The Maple',
          lotNumber: '0042',
          address: '1 Example Lane',
          city: 'Anytown',
          province: 'ON',
          postalCode: 'A1A 1A1',
          closingDate: new Date('2026-11-14T12:00:00Z'),
        },
    purchasers: [
      { role: 'buyer', name: 'Jordan Example', email: 'jordan@example.com', phone: '647-555-0101', signs: true },
      { role: 'coBuyer', name: 'Casey Example', email: 'casey@example.com', phone: '416-555-0102', signs: true },
    ],
    signedAt: new Date(SAMPLE_SIGNED_AT),
    termsVersion: '2026-12',
    legalRules: 2,
    cancelPolicy: 'end_of_month',
    monitoringStartedAt: new Date('2026-12-13T15:00:00Z'),
    billing: {
      status: 'active',
      startedAt: new Date('2026-12-13T15:00:00Z'),
      currentPeriodEnd: new Date('2027-01-13T15:00:00Z'),
      pmBrand: 'visa',
      pmLast4: '4242',
      pmExpMonth: 11,
      pmExpYear: 2028,
    },
    reminders: { enabled: true },
    invoiceEmails: { enabled: true },
    alarm: {
      accountNumber: ids.account,
      installationStatus: 'installed',
      installedOn: new Date('2026-12-13T12:00:00Z'),
      installedBy: 'Apex installation team',
      codesVersion: 1,
      users: [
        { name: 'Jordan Example', type: 'main', purchaserIndex: 0 },
        { name: 'Casey Example', type: 'user', purchaserIndex: 1 },
      ],
      system: { panelModel: 'Qolsys IQ Panel 4', keypads: '1 IQ Remote', sensors: '12 sensors', connection: 'Wi-Fi and cellular', appName: 'Alarm.com app', notes: '' },
      callList: [
        { name: 'Jordan Example', relationship: 'Account holder', phone: '647-555-0101', email: 'jordan@example.com', hasKeys: true },
        { name: 'Casey Example', relationship: 'Spouse', phone: '416-555-0102', email: 'casey@example.com', hasKeys: true },
        { name: 'Robin Example', relationship: 'Neighbour', phone: '905-555-0103', email: '', hasKeys: false },
      ],
      setup: { status: 'submitted', submittedAt: new Date('2026-12-12T15:00:00Z'), notes: '' },
    },
  };
}

// Made-up codes (they pass codes.isWeakPin, so a sample sheet looks real).
// Fictional codes for previews. pins:false = a client whose keypad PINs we
// do not hold (pinsRequiredFor): the spoken words only, like their real codes.
function sampleCodes({ pins = true } = {}) {
  return {
    passcode: 'Blue Kettle',
    duressPhrase: 'Paper Lantern',
    duressPin: pins ? '7391' : '',
    pins: pins
      ? [
          { name: 'Jordan Example', type: 'main', pin: '2580' },
          { name: 'Casey Example', type: 'user', pin: '1593' },
        ]
      : [],
  };
}

// A sample invoice number in the brand's name: "APEX-0001" for Apex
// Surveillance, "NORTHWIND-0001" for Northwind Alarms (V-13).
function sampleInvoiceNumber(setting) {
  const name = setting ? resolveBrand(setting).companyName : '';
  const word = String(name || '').trim().split(/\s+/)[0] || '';
  const prefix = word.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10) || 'APEX';
  return `${prefix}-0001`;
}

/**
 * The sample paid invoice. setting = the Settings whose brand names the
 * invoice number (sampleInvoiceNumber); without one, APEX-0001.
 */
function samplePayment({ setting = null } = {}) {
  return {
    number: setting ? sampleInvoiceNumber(setting) : 'APEX-0001',
    status: 'paid',
    paidAt: new Date('2026-12-13T15:01:00Z'),
    periodStart: new Date('2026-12-13T15:00:00Z'),
    periodEnd: new Date('2027-01-13T15:00:00Z'),
    subtotalCents: 3299,
    taxCents: 429,
    totalCents: 3728,
    amountDueCents: 3728,
    amountPaidCents: 3728,
    amountRemainingCents: 0,
    hostedInvoiceUrl: 'https://invoice.stripe.com/i/sample',
    invoicePdfUrl: 'https://pay.stripe.com/invoice/sample/pdf',
    failureMessage: '',
    nextPaymentAttempt: null,
  };
}

function sampleSetting() {
  return {
    owner: { name: 'Example Office', email: 'office@example.com', phone: '416-555-0100' },
    alarm: {
      taxBps: 1300,
      taxLabel: 'HST',
      payLinkTtlDays: 14,
      reminderDaysBefore: 3,
      paymentSetupNudgeDays: 3,
      cancelRefundPolicy: 'end_of_month',
      falseAlarmFeeText: FALSE_ALARM_FEE_TEXT,
      privacyContact: '',
    },
    schedule: { timezone: 'America/Toronto' },
  };
}

// Per-kind email payload for previews and test sends (see emails.js for the
// shape each kind's caller passes).
function sampleData(kind, { contract, setting = null } = {}) {
  const emails = require('./emails');
  const id = (contract && contract._id && String(contract._id)) || SAMPLE_ID;
  const payment = samplePayment({ setting });
  // The person whose turn it is: the contract's first signer (a real contract
  // in the editor preview), else the sample household's.
  const signers = ((contract && contract.purchasers) || []).filter((p) => p && p.signs !== false && S(p.name).trim());
  const signer = signers.length ? S(signers[0].name).trim() : 'Jordan Example';
  switch (kind) {
    case 'welcome':
      return { actionUrl: emails.setPasswordUrl('sample-token', 'invite'), hasPassword: false, recipientName: '', payLinkUrl: `${emails.payUrl(id)}#t=sample-token` };
    case 'pay_link':
      return { payLinkUrl: `${emails.payUrl(id)}#t=sample-token`, ttlDays: 14 };
    case 'welcome_packet':
      return {};
    case 'payment_nudge':
      return { payUrl: emails.payUrl(id) };
    case 'upcoming_payment':
      return { chargeDate: new Date('2027-01-13T15:00:00Z') };
    case 'receipt':
      return { payment };
    case 'payment_failed':
      return {
        payment: { ...payment, status: 'open', amountPaidCents: 0, amountRemainingCents: 3728, nextPaymentAttempt: new Date('2026-12-16T15:00:00Z') },
        failureMessage: 'Your card was declined.',
        nextAttemptAt: new Date('2026-12-16T15:00:00Z'),
      };
    case 'card_expiring':
      return { expMonth: 12, expYear: 2026, chargeDate: new Date('2027-01-13T15:00:00Z') };
    case 'password_reset':
      return { actionUrl: emails.setPasswordUrl('sample-token', 'reset'), purpose: 'reset' };
    case 'canceled':
      return {
        cancel: {
          when: 'period_end',
          scheduled: true,
          effectiveAt: new Date('2027-01-13T15:00:00Z'),
          refundKind: 'none',
          refundCents: 0,
          refundStatus: '',
          cardBrand: 'visa',
          cardLast4: '4242',
          initiatedBy: 'customer',
          variant: '',
          openCents: 0,
          paid: true,
          monitored: true,
        },
      };
    case 'admin_alert':
      return { title: 'Sample alert', alertKind: 'sample', lines: ['This is what an internal alert looks like.', 'Nothing has happened.'] };
    case 'sign_request':
      return { signUrl: emails.signUrl('sample-token'), signerName: signer, recipientName: signer, expiresAt: new Date('2027-01-15T15:00:00Z') };
    case 'sign_reminder':
      return { signUrl: emails.signUrl('sample-token'), signerName: signer, recipientName: signer, expiresAt: new Date('2027-01-15T15:00:00Z'), reminderNumber: 1 };
    case 'agreement_copy':
      return { recipientName: signer };
    case 'setup_reminder':
      return { reminderNumber: 1, hasPassword: false, recipientName: signer, actionUrl: emails.setPasswordUrl('sample-token', 'invite', { next: `/setup?contract=${id}` }) };
    case 'setup_received':
      return { submittedAt: new Date('2026-12-12T15:00:00Z'), confirmed: false, variant: '' };
    case 'request_received':
      return { requestType: 'question', requestLabel: 'A question about my account', requestedAt: new Date('2026-12-14T15:00:00Z') };
    case 'cancel_requested':
      return {
        requestedAt: new Date('2026-12-14T15:00:00Z'),
        effectiveAt: new Date('2027-01-13T15:00:00Z'),
        effective: 'period_end',
        refundRule: 'period_end',
        refundCents: 0,
        openCents: 0,
        monitored: true,
      };
    case 'monitoring_started':
      return { startedAt: new Date('2026-12-13T15:00:00Z') };
    case 'payment_action':
      return { amountCents: 3728, dueAt: new Date('2026-12-20T15:00:00Z'), invoiceUrl: 'https://invoice.stripe.com/i/sample' };
    case 'security_notice':
      return { what: 'contacts', at: new Date('2026-12-14T15:05:00Z'), recipientName: signer };
    case 'agreement_withdrawn':
      // A real contract in the preview shows the date it was sent.
      return contract && contract.envelope && contract.envelope.sentAt ? {} : { sentAt: new Date('2026-12-01T15:00:00Z') };
    default:
      return {};
  }
}

/**
 * The full sample context used by the catalog, previews and checks: the PDF
 * flavour (with codes) by default, the email flavour with forEmail.
 */
function sampleContext({ codes = true, forEmail = false } = {}) {
  return buildContext({
    contract: sampleContract(),
    setting: sampleSetting(),
    data: { ...sampleData('welcome'), payment: samplePayment() },
    codes: codes && !forEmail ? sampleCodes() : null,
    payment: samplePayment(),
    extra: { now: new Date('2026-12-14T15:00:00Z') },
    forEmail,
  });
}

// ---------------------------------------------------------------------------
// Placeholder catalog (editor palette, §6.5)
// ---------------------------------------------------------------------------

const GROUP_NAMES = {
  brand: 'Brand',
  homeowner: 'Homeowner',
  recipient: 'Recipient (this email)',
  purchasers: 'Purchasers (list)',
  property: 'Property',
  client: 'Client',
  account: 'Monitoring account',
  system: 'System',
  package: 'Package',
  plan: 'Plan (this agreement)',
  pricing: 'Pricing',
  packages: 'Packages on offer (list, configured prices)',
  contract: 'Agreement',
  signing: 'Signing',
  monitoring: 'Monitoring start and end',
  limits: 'Limits and notice periods',
  fees: 'Fees',
  cancel: 'Cancellation',
  privacy: 'Privacy',
  billing: 'Billing',
  payment: 'Payment / invoice',
  links: 'Links',
  sign: 'Signing request',
  reminder: 'Reminder',
  withdrawn: 'Withdrawn agreement',
  submission: 'Setup submission',
  request: 'Portal request',
  security: 'Security notice',
  codes: 'Codes (code sheet only, never in emails)',
  callList: 'Emergency contacts (list, never in emails)',
  setup: 'Setup (documents only, never in emails)',
  dates: 'Dates',
  owner: 'Owner (Settings)',
  settings: 'Settings',
  flags: 'Conditions (use with {{#if}})',
  alert: 'Internal alert',
};

// Groups an email may not use (§6.2): hidden from the email palette.
const EMAIL_HIDDEN_GROUPS = new Set(['callList', 'codes', 'setup']);

const DESCRIPTIONS = {
  'brand.companyName': 'Company name shown on documents and emails',
  'brand.legalName': 'Legal name used on the agreement',
  'brand.operatingAs': 'Trade name when it differs from the legal name',
  'brand.address': 'Company address (agreement, email footer)',
  'brand.monitoringCentreName': 'Monitoring centre name',
  'brand.monitoringCentrePhone': 'Monitoring centre phone number',
  'brand.centrePhone': 'Monitoring centre phone, or the company phone when none is set',
  'brand.officeHours': 'Office hours',
  'brand.monitoringCentreCertification':
    'The monitoring centre\'s listing, completing "The monitoring centre is …" (Settings → Branding; blank unless the centre holds it)',
  'brand.phone': 'Customer phone number',
  'brand.phoneDigits': 'Phone number digits only (tel: links)',
  'brand.emergencyNumber': 'Emergency number (911)',
  'brand.logoUrl': 'URL of the logo image (emails)',
  'homeowner.name': 'All purchasers, shared surname written once ("Jordan and Casey Example")',
  'homeowner.allNames': 'Every purchaser in full ("Jordan Example and Casey Example")',
  'homeowner.firstName': 'First names ("Jordan and Casey")',
  'homeowner.primary.name': 'Primary purchaser',
  'recipient.name': 'The person this email is addressed to (falls back to the homeowner names)',
  'property.address': 'Service address on one line',
  'property.label': 'Short property name ("Lot 12, Maple Grove" or the street)',
  'property.closingDate': 'Closing date',
  'client.isLot': 'A builder lot client (use with {{#if}})',
  'client.isCustom': 'A client without a builder lot (use with {{#if}})',
  'client.pinsRequired': 'We hold the keypad PINs: lot clients, and custom clients when we program their panel (use with {{#if}})',
  'client.address': 'Service address on one line (the property label when no address is on file)',
  'account.number': 'Monitoring account number (prefix + counter from Settings, e.g. AK00042)',
  'account.installedOn': 'Installation date',
  'account.installedBy': 'Installer',
  'account.installationStatusLabel': 'Pending / Scheduled / Installed (custom clients: Not connected / Test scheduled / Connected)',
  'account.monitoredBy': 'Monitoring centre name',
  'system.appName': 'Name of the homeowner app',
  'package.label': 'Chosen package',
  'plan.count': 'Number of plans this agreement offers',
  'plan.isFixed': 'Exactly one plan is offered (use with {{#if}})',
  'plan.summary': 'One line: the plan and its monthly total, or the number of plans to choose from',
  'plan.total': 'Monthly total of the chosen (or only) plan',
  'pricing.unit': 'Monthly price before tax',
  'pricing.tax': 'Tax per month',
  'pricing.total': 'Monthly total including tax',
  'pricing.taxLabel': 'Tax name (HST)',
  'pricing.taxRate': 'Tax rate ("13%")',
  'pricing.taxHeading': 'Tax name and rate ("HST (13%)")',
  'pricing.taxNumber': 'Tax registration number (receipts)',
  'pricing.packagesLine': 'Every package on offer with its configured price ("$24.99/month for Basic Monitoring or …")',
  'contract.number': 'Agreement number',
  'contract.statusLabel': 'Agreement status',
  'contract.signedAt': 'Date signed',
  'signing.isDirect': 'Signed in person, on paper or negotiated in person (use with {{#if}})',
  'signing.placeText': 'Where the agreement was signed (direct agreements)',
  'monitoring.startedAt': 'Date monitoring started',
  'monitoring.startText': 'The start date, or when monitoring will start',
  'monitoring.ending': 'A cancellation is scheduled (use with {{#if}})',
  'monitoring.endsAt': 'Date the scheduled cancellation ends monitoring',
  'limits.maxContacts': 'Most emergency contacts allowed',
  'limits.retentionDays': 'Days after the agreement ends before contacts and codes are deleted',
  'fees.falseAlarmText': 'False-alarm fee text (Settings → Agreement & legal)',
  'cancel.policyText': 'The refund rule of this agreement',
  'cancel.effectiveAt': 'Date the cancellation takes effect (cancellation email)',
  'cancel.refundText': 'The refund sentence (cancellation email)',
  'cancel.chargeText': 'What is still charged after the cancellation (cancellation email)',
  'cancel.byCompany': 'We ended the agreement, not the client (use with {{#if}})',
  'cancel.monitored': 'Monitoring ever ran for this agreement (use with {{#if}})',
  'privacy.contact': 'Privacy contact (Settings → Agreement & legal)',
  'billing.nextChargeDate': 'Next charge date',
  'billing.cardLast4': 'Last 4 digits of the card on file',
  'billing.cardText': 'Card on file ("Visa ending in 4242")',
  'billing.cardExpiry': 'Card expiry (MM/YYYY)',
  'billing.endsAt': 'Cancellation / end date',
  'payment.number': 'Invoice number',
  'payment.period': 'Service period ("December 13, 2026 to January 13, 2027")',
  'payment.amountPaid': 'Amount paid',
  'payment.amountDue': 'Amount owing (failed payment)',
  'payment.actionAmount': 'Amount the bank wants confirmed',
  'payment.failureReason': 'Reason given by the card issuer',
  'payment.nextAttempt': 'Next automatic retry date',
  'payment.invoiceUrl': 'Stripe hosted invoice link',
  'links.portal': 'Homeowner portal',
  'links.portalBilling': 'Billing page of the homeowner portal (Update card, Payment reminders)',
  'links.pay': 'Portal pay page (password protected)',
  'links.payNow': 'Magic pay link (no password; welcome and pay-link emails)',
  'links.action': 'The personal link of this email (create password / log in / reset)',
  'links.sign': 'Personal signing link (signing emails)',
  'links.setup': 'Portal page for contacts and codes',
  'links.invoice': 'Hosted invoice link (payment confirmation)',
  'links.contractAdmin': 'Admin page of the agreement (staff emails)',
  'withdrawn.sentAt': 'Date the withdrawn agreement was sent for signing',
  'withdrawn.at': 'Date it was withdrawn',
  'withdrawn.replaced': 'A new agreement replaces it (use with {{#if}})',
  'sign.expiresAt': 'Date the signing link stops working',
  'security.whatText': 'What changed ("Your emergency contacts were changed")',
  'security.at': 'When it changed',
  'codes.passcode': 'The disarm phrase for the monitoring centre (operators may call it the passcode)',
  'codes.duressPhrase': 'Duress word',
  'codes.duressPin': 'Duress PIN',
  'codes.pinsRequired': 'The sheet has a keypad PIN section (use with {{#if}})',
  'dates.today': "Today's date",
  'dates.year': 'Current year',
  'settings.payLinkTtlDays': 'Days a pay link stays valid',
  'flags.hasPassword': 'The recipient already has a portal password',
  'flags.awaitingPayment': 'The agreement is signed but payment is not set up',
  'flags.atPeriodEnd': 'Cancellation takes effect at the end of the period',
  'flags.isInvite': 'Password email is a 7-day set-password link',
  'flags.partialPayment': 'Amount paid differs from the invoice total',
  'flags.setupDone': 'Contacts and codes are submitted',
  'alert.title': 'Alert title',
  'alert.minimal': 'A minimal alert (no names, addresses or phones)',
  'alert.lines': 'Alert detail lines (list)',
};

const LIST_DESCRIPTIONS = {
  purchasers: 'Each purchaser: name, email, phone, roleLabel',
  packages: 'Each package on offer (Settings → Packages): key, label, desc, unit, tax, total, line',
  'plan.rows': 'Each plan this agreement offers: n, key, label, desc, unit, tax, total, taxLabel, taxRate, line',
  'homeowner.names': 'Purchaser names',
  'client.addressLines': 'The service address as lines',
  callList: 'Each contact: n, name, relationship, phone, email, hasKeys, keys',
  'codes.pins': 'Each panel user: name, pin, type, typeLabel',
  'alert.lines': 'Alert detail lines',
};

const BLOCKS = [
  { tag: 'cover', description: 'Dark cover band with the logo, title and subtitle, then the household summary card', documents: ['welcome_packet'] },
  { tag: 'contactcard', description: 'Who to call: emergency number, monitoring centre and company cards', documents: ['welcome_packet'] },
  { tag: 'signoff', description: '"Welcome aboard, / The company team"', documents: ['welcome_packet'] },
  { tag: 'confidential', description: 'Dark "CONFIDENTIAL — keep in a safe place" band', documents: ['code_sheet'] },
  { tag: 'account', description: 'Account grid: holder, account number, property, monitoring centre and phones', documents: ['code_sheet'] },
  { tag: 'codewords', description: 'Disarm phrase and duress word cards (left out when the sheet is printed without spoken words)', documents: ['code_sheet'] },
  { tag: 'usercodes', description: 'Table of keypad users and PINs, including the duress PIN', documents: ['code_sheet'] },
  { tag: 'calllist', description: 'Emergency contacts in call order, with who has a key', documents: ['code_sheet'] },
  { tag: 'emergencybar', description: 'Tinted bar: emergency number, monitoring centre and company phone', documents: ['code_sheet'] },
  { tag: 'letterhead', description: 'Company letterhead: legal name, address, phone, email, website', documents: ['proof_of_monitoring'] },
  { tag: 'proof', description: 'Proof card: holder, property, account, monitored since, status today, monitoring centre', documents: ['proof_of_monitoring'] },
  { tag: 'kv', description: 'Account summary grid: address, account number, installed on / by, monitored by', documents: ['welcome_packet'] },
  { tag: 'system', description: 'System grid: panel, keypads, sensors, connection', documents: ['welcome_packet'] },
  { tag: 'whotocall', description: 'Emergency and company contact cards (older layout)', documents: ['welcome_packet'] },
  { tag: 'property', description: 'Property box (fixed position)', documents: ['agreement'] },
  { tag: 'purchasers', description: 'Purchaser list (fixed position)', documents: ['agreement'] },
  { tag: 'packages', description: 'The plan, or the plan choice with the signing anchors (fixed position)', documents: ['agreement'] },
  { tag: 'signatures', description: 'Signature blocks with the signing anchors (fixed position)', documents: ['agreement'] },
];

// The agreement's locked blocks (§8.2), shown as chips in the editor.
const LOCKED_BLOCK_INFO = {
  planAtAGlance: ['Plan at a glance', 'Page 1 summary box: plan, monthly total, start, length, how to cancel, extra charges; for direct agreements the pointer to page 2.'],
  statutoryStatement: ['Your rights under the Consumer Protection Act, 2002', 'The statutory statement for direct agreements, boxed on its own on page 2.'],
  internetRights: ['Signing online: your review, your copy and your rights', 'Online agreements only: the review, the copy and the cancellation rights.'],
  cancellationRights: ['You can cancel at any time', 'How to cancel and the refund rule frozen on this agreement.'],
  refundsUnderLaw: ['Refunds when you cancel under the law', 'Refunds under the Consumer Protection Act, 2002, including the late-start rule.'],
  priceChanges: ['Changes to your price or this agreement', 'Notice, consent and the right to cancel when the price or terms change.'],
  feesDisclosure: ['Price, HST and every charge', 'The monthly fee, tax, total and every charge that may apply (false-alarm fees).'],
  agreementDetails: ['Agreement details', 'Direct agreements: date, place and who solicited, explained and completed it.'],
};

/** The locked agreement blocks for the editor chips (pure). */
function lockedBlocks() {
  return REQUIRED_AGREEMENT_BLOCKS.map((name) => ({
    name,
    chip: `{{> ${name}}}`,
    label: (LOCKED_BLOCK_INFO[name] || [name])[0],
    description: (LOCKED_BLOCK_INFO[name] || ['', ''])[1],
  }));
}

const HELPERS = [
  { name: 'button', usage: '{{{button links.payNow "Set up your payment"}}}', description: 'Branded button with the link printed underneath (emails). Arguments: link, then label' },
  { name: 'callout', usage: '{{#callout title="Good to know"}}Text{{/callout}}', description: 'Tinted box with a brand-colour edge (emails)' },
  { name: 'facts / fact', usage: '{{#facts}}{{{fact "Plan" package.label}}}{{{fact "Total" pricing.total bold=true}}}{{/facts}}', description: 'Label / value table; a row without a value is left out (emails)' },
  { name: 'divider', usage: '{{{divider}}}', description: 'Thin rule (emails)' },
  { name: 'money', usage: '{{money pricing.unitCents}}', description: 'Formats cents as dollars ($32.99)' },
  { name: 'date', usage: '{{date billing.nextChargeDate}}', description: 'Formats a date (December 3, 2026) in the schedule timezone' },
  { name: 'upper', usage: '{{upper account.number}}', description: 'Upper case' },
  { name: 'lower', usage: '{{lower homeowner.primary.email}}', description: 'Lower case' },
  { name: 'default', usage: '{{default system.sensors "not recorded"}}', description: 'Fallback text when the value is blank' },
  { name: 'sentence', usage: 'Office hours: {{sentence brand.officeHours}}', description: 'Ends a sentence with the value: adds the final period only when it does not already end in . ! or ?' },
  { name: 'if / each', usage: '{{#if flags.hasPassword}}…{{else}}…{{/if}}  {{#each plan.rows}}{{label}}{{/each}}', description: 'Conditions and lists' },
  { name: 'each with separators', usage: '{{#each packages}}{{label}} ({{unit}}/month){{#unless @last}} or {{/unless}}{{/each}}', description: 'List items joined by a word' },
];

const MARKUP = [
  { syntax: '# Heading', description: 'Section heading (agreement: the title; documents: a heading with a short brand-colour rule)' },
  { syntax: '## Heading', description: 'Agreement: a numbered section heading. Documents: a smaller heading' },
  { syntax: '### Heading', description: 'Agreement: a 12 pt bold heading (inside boxes)' },
  { syntax: '# [icon:bell] Heading', description: 'Documents: heading with an icon (check, bell, alert, shield, calendar, flame, house, key, user, people, cancel, lock, phone, info)' },
  { syntax: 'Plain text', description: 'Paragraph (blank line = new paragraph); **text** = bold paragraph' },
  { syntax: '- item', description: 'Bullet; "- Title :: text" makes the title bold' },
  { syntax: '1. step', description: 'Numbered step; "1. Title :: text"' },
  { syntax: '> text', description: 'Agreement: a muted note. Documents: a callout box ("> Title :: text")' },
  { syntax: 'Term :: description', description: 'Definition row (consecutive rows form a table)' },
  { syntax: '[[box]] … [[/box]]', description: 'Agreement: a bordered box' },
  { syntax: '---', description: 'Page break' },
  { syntax: '[[block]]', description: 'Generated block (see the block list)' },
  { syntax: '{{> block}}', description: 'Agreement: a locked block (see the locked block list); each exactly once' },
];

/**
 * Context keys with sample values, grouped, plus block tags, locked agreement
 * blocks, helpers and markup (pure).
 * @param {{kind?: 'email'|'pdf'}} [opts] kind 'email' leaves out the groups
 *   an email may not use (§6.2); every group says whether emails may use it
 */
function placeholderCatalog({ kind } = {}) {
  const ctx = sampleContext();
  const groups = [];
  for (const [group, value] of Object.entries(ctx)) {
    const hidden = EMAIL_HIDDEN_GROUPS.has(group);
    if (kind === 'email' && hidden) continue;
    const items = [];
    const walk = (obj, prefix) => {
      for (const [k, v] of Object.entries(obj)) {
        const p = `${prefix}.${k}`;
        if (Array.isArray(v)) {
          items.push({ path: p, sample: `list (${v.length})`, description: LIST_DESCRIPTIONS[p] || 'List', list: true });
        } else if (v && typeof v === 'object') {
          walk(v, p);
        } else {
          items.push({ path: p, sample: S(v), description: DESCRIPTIONS[p] || '' });
        }
      }
    };
    if (Array.isArray(value)) {
      const first = value[0] && typeof value[0] === 'object' ? Object.keys(value[0]).join(', ') : '';
      items.push({ path: group, sample: `list (${value.length})`, description: LIST_DESCRIPTIONS[group] || `List${first ? ` of { ${first} }` : ''}`, list: true });
    } else if (value && typeof value === 'object') {
      walk(value, group);
    }
    groups.push({ name: GROUP_NAMES[group] || group, key: group, emailAllowed: !hidden, items });
  }
  return {
    groups,
    blocks: BLOCKS,
    lockedBlocks: lockedBlocks(),
    emailHiddenGroups: [...EMAIL_HIDDEN_GROUPS],
    helpers: HELPERS,
    markup: MARKUP,
  };
}

module.exports = {
  HISTORY_LIMIT,
  MAX_BODY_CHARS,
  AGREEMENT_LIMITS,
  UPGRADE_AUTHOR,
  buildContext,
  renderText,
  renderHtml,
  validateTemplate,
  unknownPaths,
  unescapedPaths,
  getTemplate,
  listTemplates,
  saveTemplate,
  resetTemplate,
  useDefault,
  dismissUpgrade,
  publishNewAgreement,
  upgradeDefaults,
  seedDocumentTemplates,
  renderDocument,
  renderDocumentTemplate,
  renderEmail,
  renderEmailTemplate,
  placeholderCatalog,
  lockedBlocks,
  defaultBlocks,
  loadLogo,
  // pure helpers + samples
  fmtDate,
  fmtDateTime,
  fmtDateOnly,
  familyNames,
  joinNames,
  joinOr,
  packageList,
  limitsContext,
  cancelPolicyOf,
  policyText,
  refundTextFor,
  refundRuleText,
  chargeTextFor,
  scanTemplate,
  cleanPatch,
  parseVersion,
  SAMPLE_ACCOUNT,
  SAMPLE_NUMBER,
  sampleNumbers,
  sampleContract,
  sampleCodes,
  pinsRequiredFor,
  samplePayment,
  sampleSetting,
  sampleData,
  sampleContext,
  agreementPublishedState,
  _deps: deps,
};
