// Document + email templates for the alarm monitoring product: the
// placeholder context every template sees (design §4.2), the Handlebars
// renderers, the DocumentTemplate store (get / list / save / reset with a
// version history), document and email rendering, the placeholder catalog
// for the editor, and the boot seed.
//
// Owner: S2a. Tests: contractTemplates.test.js (no DB: the model, the
// connection check and the settings read are injected through _deps).
//
// Invariants:
//  - buildContext is pure and every value is a string (or an array of
//    strings / string objects), never undefined: a placeholder for a missing
//    value renders '' and a PDF never prints "undefined"
//  - a template that does not compile, or fails to render against the sample
//    context (unknown helper …), throws contractError('template_invalid');
//    saveTemplate refuses it, renderEmail propagates it (emails.js then falls
//    back to the built-in builder and warns once per kind), renderDocument
//    falls back to the built-in default document and warns once per version
//  - saveTemplate / resetTemplate take the version the editor loaded and
//    answer invalid_state when the stored version moved on (lost-update guard),
//    on top of the compare-and-set write
//  - unknown placeholders render '' (non-strict Handlebars); email bodies are
//    HTML-escaped, PDF bodies are plain text (noEscape)
//  - codes (PINs, passcode) only ever enter the PDF context; renderEmail never
//    receives them
//  - the sample contract / codes used by previews, test sends and the
//    placeholder catalog are visibly fictional (example.com, 555 numbers,
//    the Example household) — never a real customer's data
//  - dormant-safe: with no database connection reads answer the code
//    defaults, renderEmail answers null and seeding is skipped with a warning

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

const { DEFAULTS, TEMPLATE_KEYS, EDITABLE_FIELDS, resolveBrand, defaultTemplate, isTemplateKey } = defaults;

const HISTORY_LIMIT = 10; // mirrors DocumentTemplate.HISTORY_LIMIT (kept local: no model at load time)
const MAX_BODY_CHARS = 60000;
const MAX_LINE_CHARS = 500;
const BUNDLED_LOGO = path.join(__dirname, '..', '..', 'assets', 'apex-logo.png');

const S = (v) => (v == null ? '' : String(v));
const plain = (doc) => (doc && typeof doc.toObject === 'function' ? doc.toObject() : doc);

const warned = new Set();
function warnOnce(key, ...args) {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn('[templates]', ...args);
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
// any casing is listed once. Mirrored by contractDocuments.homeownerName.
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

// Every enabled package at the configured price (pure, never throws): the
// agreement text and package comparisons read these; the contract's own
// package is `package` / `pricing`.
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
const PIN_TYPE_LABEL = { main: 'Main user', user: 'User' };

// 1300 → "13%", 1350 → "13.5%".
function fmtRate(bps) {
  const n = Number(bps);
  if (!Number.isFinite(n)) return '';
  return `${Number((n / 100).toFixed(2))}%`;
}

const cap = (s) => (S(s) ? S(s)[0].toUpperCase() + S(s).slice(1) : '');
const yes = (v) => (v ? 'yes' : '');

// ---------------------------------------------------------------------------
// Context (§4.2)
// ---------------------------------------------------------------------------

/**
 * The object every template is rendered with (pure).
 * @param {{contract?: object, setting?: object, data?: object, codes?: object|null,
 *   payment?: object|null, extra?: {now?: Date}}} args
 *   data = the per-kind email payload (actionUrl, payLinkUrl, recipientName,
 *   hasPassword, payment, failureMessage, nextAttemptAt, expMonth, expYear,
 *   chargeDate, atPeriodEnd, endsAt, title, lines, alertKind, purpose …).
 *   codes = { passcode, duressPhrase, duressPin, pins: [{ name, type, pin }] }
 *   (PDF documents only — never pass codes for an email).
 */
function buildContext({ contract, setting, data = {}, codes = null, payment = null, extra = {} } = {}) {
  const c = plain(contract) || {};
  const s = plain(setting) || {};
  const d = data && typeof data === 'object' ? data : {};
  const alarmS = s.alarm || {};
  const tz = resolveScheduleTimezone(s);
  const now = extra.now ? new Date(extra.now) : new Date();
  const brand = resolveBrand(s);
  const id = c._id ? String(c._id) : '';

  // People
  const purchasers = (c.purchasers || []).filter((p) => p && (S(p.name).trim() || S(p.email).trim()));
  const names = purchasers.map((p) => S(p.name).trim()).filter(Boolean);
  const primary = purchasers.find((p) => S(p.email).trim()) || purchasers[0] || {};
  const homeownerName = familyNames(names);
  const recipientName = S(d.recipientName).trim() || homeownerName;

  // Property / account / system
  const prop = c.property || {};
  const alarm = c.alarm || {};
  const sys = alarm.system || {};
  const install = alarmS.install || {};
  const status = S(c.status);

  // Pricing: the stored snapshot wins (what the homeowner agreed to), the
  // package price list is the fallback; the reminder may pass its own numbers.
  // Tax: the Setting, else the configured pricing state (the same source the
  // package list quotes with), else Ontario HST.
  const pkg = isValidPackage(c.package) ? PACKAGES[c.package] : null;
  const configuredTax = safeTax();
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
  const taxLabel = S(alarmS.taxLabel).trim() || configuredTax.taxLabel;
  const packages = packageList();
  // "$24.99/month for Basic Monitoring or $32.99/month for Smart Monitoring"
  const packagesLine = joinOr(packages.map((p) => `${p.unit}/month for ${p.label}`));

  // Billing + payment
  const b = c.billing || {};
  const pay = plain(payment) || plain(d.payment) || {};
  const last4 = S(d.last4 || b.pmLast4);
  const expMonth = d.expMonth || b.pmExpMonth;
  const expYear = d.expYear || b.pmExpYear;
  const cardExpiry = expMonth && expYear ? `${String(expMonth).padStart(2, '0')}/${expYear}` : '';
  const chargeDate = d.chargeDate || b.currentPeriodEnd;
  const amountPaidCents = pay.amountPaidCents || pay.totalCents;
  const amountDueCents = pay.amountRemainingCents || pay.amountDueCents || pay.totalCents || totalCents;
  const failureReason = S(d.failureMessage || pay.failureMessage);
  const nextAttempt = d.nextAttemptAt || pay.nextPaymentAttempt || null;
  const endsAt = d.endsAt || b.endedAt || b.canceledAt || null;

  // Links. Emails never carry a Stripe Checkout URL (they expire): the portal
  // pay page opens a fresh session; payNow is the signed magic link (§4.5).
  const emails = require('./emails');
  const actionUrl = S(d.actionUrl);
  const purpose = S(d.purpose);
  const links = {
    portal: emails.portalUrl('/'),
    pay: S(d.payUrl) || (id ? emails.payUrl(id) : ''),
    payNow: S(d.payLinkUrl),
    action: actionUrl,
    setPassword: purpose === 'reset' ? '' : actionUrl,
    reset: purpose === 'reset' ? actionUrl : '',
    contractAdmin: id ? `${env.appUrl}/contracts/${encodeURIComponent(id)}` : '',
  };

  const ctx = {
    brand: { ...brand, logoUrl: `${env.appUrl}/api/brand/logo` },
    homeowner: {
      name: homeownerName,
      firstName: joinNames(names.map(firstNameOf)),
      primary: { name: S(primary.name).trim(), email: S(primary.email).trim(), phone: S(primary.phone).trim() },
      names,
    },
    recipient: { name: recipientName, firstName: firstNameOf(recipientName) },
    purchasers: purchasers.map((p) => ({
      name: S(p.name).trim(),
      email: S(p.email).trim(),
      phone: S(p.phone).trim(),
      roleLabel: ROLE_LABEL[p.role] || 'Purchaser',
    })),
    property: {
      address: S(prop.address).trim(),
      lotNumber: S(prop.lotNumber).trim(),
      projectName: S(prop.projectName).trim(),
      model: S(prop.model).trim(),
      closingDate: fmtDateOnly(prop.closingDate),
    },
    account: {
      number: S(alarm.accountNumber).trim(),
      installedOn: fmtDateOnly(alarm.installedOn),
      installedBy: S(alarm.installedBy).trim() || S(install.installerName).trim(),
      installationStatus: S(alarm.installationStatus) || 'pending',
      installationStatusLabel: INSTALL_LABEL[alarm.installationStatus] || INSTALL_LABEL.pending,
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
      label: pkg ? S(pkg.label) : c.package ? cap(c.package) : 'Alarm monitoring',
      desc: pkg ? S(pkg.desc) : '',
    },
    pricing: {
      unit: fmtCad(unitCents),
      tax: fmtCad(taxCents),
      total: fmtCad(totalCents),
      taxLabel,
      taxRate: fmtRate(taxBps),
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
      signingMode: S(c.signingMode),
    },
    billing: {
      nextChargeDate: fmtDate(chargeDate, tz),
      cardBrand: cap(b.pmBrand),
      cardLast4: last4,
      cardExpiry,
      status: S(b.status),
      startedAt: fmtDate(b.startedAt, tz),
      endsAt: fmtDate(endsAt, tz),
    },
    payment: {
      number: S(pay.number),
      paidOn: fmtDate(pay.paidAt, tz),
      periodStart: fmtDate(pay.periodStart, tz),
      periodEnd: fmtDate(pay.periodEnd, tz),
      subtotal: fmtCad(pay.subtotalCents),
      tax: fmtCad(pay.taxCents),
      total: fmtCad(pay.totalCents),
      amountPaid: fmtCad(amountPaidCents),
      amountDue: fmtCad(amountDueCents),
      invoiceUrl: S(pay.hostedInvoiceUrl),
      pdfUrl: S(pay.invoicePdfUrl),
      failureReason,
      nextAttempt: fmtDate(nextAttempt, tz),
    },
    links,
    callList: (alarm.callList || [])
      .filter((r) => r && (S(r.name).trim() || S(r.phone).trim()))
      .map((r, i) => ({ n: String(i + 1), name: S(r.name).trim(), relationship: S(r.relationship).trim(), phone: S(r.phone).trim() })),
    dates: { today: fmtDate(now, tz), year: String(now.getFullYear()), timezone: tz },
    owner: { name: S(s.owner && s.owner.name), email: S(s.owner && s.owner.email), phone: S(s.owner && s.owner.phone) },
    settings: {
      payLinkTtlDays: S(alarmS.payLinkTtlDays != null ? alarmS.payLinkTtlDays : 14),
      reminderDaysBefore: S(alarmS.reminderDaysBefore != null ? alarmS.reminderDaysBefore : 3),
      paymentSetupNudgeDays: S(alarmS.paymentSetupNudgeDays != null ? alarmS.paymentSetupNudgeDays : 3),
    },
    flags: {
      hasPassword: yes(d.hasPassword),
      awaitingPayment: yes(!status || status === 'awaiting_payment'),
      active: yes(status === 'active'),
      atPeriodEnd: yes(d.atPeriodEnd),
      isInvite: yes(purpose === 'invite'),
      hasPayLink: yes(links.payNow),
      hasCard: yes(last4),
      partialPayment: yes(pay.totalCents != null && amountPaidCents != null && Number(amountPaidCents) !== Number(pay.totalCents)),
      installed: yes(alarm.installationStatus === 'installed'),
    },
    alert: {
      title: S(d.title),
      kind: S(d.alertKind),
      lines: Array.isArray(d.lines) ? d.lines.filter(Boolean).map(S) : [],
    },
  };

  if (codes && typeof codes === 'object') {
    ctx.codes = {
      passcode: S(codes.passcode),
      duressPhrase: S(codes.duressPhrase),
      duressPin: S(codes.duressPin),
      pins: (codes.pins || [])
        .filter(Boolean)
        .map((p) => ({ name: S(p.name), pin: S(p.pin), type: S(p.type) || 'user', typeLabel: PIN_TYPE_LABEL[p.type] || PIN_TYPE_LABEL.user })),
    };
  }
  return ctx;
}

// ---------------------------------------------------------------------------
// Handlebars (two dedicated instances: HTML-escaped for emails, plain text
// for PDF bodies and subjects)
// ---------------------------------------------------------------------------

const rootOf = (options) => (options && options.data && options.data.root) || {};

function moneyHelper(v) {
  const s = S(v).trim();
  if (!s) return '';
  if (/^[^\d-]/.test(s) && !/^\d/.test(s)) return s; // already "$32.99"
  return fmtCad(s);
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

function createEngine({ html }) {
  const hbs = Handlebars.create();
  hbs.registerHelper('money', moneyHelper);
  hbs.registerHelper('date', dateHelper);
  hbs.registerHelper('upper', (v) => S(v).toUpperCase());
  hbs.registerHelper('lower', (v) => S(v).toLowerCase());
  hbs.registerHelper('eq', (a, b) => S(a) === S(b));
  hbs.registerHelper('default', (v, fallback) => (S(v).trim() !== '' ? v : typeof fallback === 'string' ? fallback : ''));
  hbs.registerHelper('button', function button(url, label, options) {
    if (typeof label !== 'string') {
      options = label;
      label = 'Open';
    }
    const u = S(url);
    if (!u) return '';
    if (!html) return `${label}: ${u}`;
    const { buttonHtml } = require('./emails');
    return new hbs.SafeString(buttonHtml(u, label, rootOf(options).brand));
  });
  return hbs;
}

const engines = { html: createEngine({ html: true }), text: createEngine({ html: false }) };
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
    fn = hbs.compile(body, { noEscape: mode === 'text', strict: false, assumeObjects: false, preventIndent: true });
  } catch (err) {
    throw templateInvalid(err);
  }
  if (compiled.size >= CACHE_MAX) compiled.delete(compiled.keys().next().value);
  compiled.set(key, fn);
  return fn;
}

function render(mode, body, ctx) {
  const src = S(body);
  if (!src.trim()) return '';
  const fn = compileBody(mode, src);
  try {
    return fn(ctx || {});
  } catch (err) {
    throw templateInvalid(err);
  }
}

/** Handlebars, noEscape (PDF bodies, subjects, titles). Throws template_invalid. */
function renderText(body, ctx) {
  return render('text', body, ctx);
}

/** Handlebars, HTML-escaped, helpers money / date / upper / button (email bodies). */
function renderHtml(body, ctx) {
  return render('html', body, ctx);
}

// Throws template_invalid when any editable field of a template fails to
// compile, or to render against the sample context (a runtime error such as
// an unknown helper `{{foo bar}}` only shows when rendering), so PUT refuses
// it with the Handlebars message. Used by saveTemplate; cheap.
function validateTemplate(kind, fields) {
  const ctx = sampleContext({ codes: kind === 'pdf' });
  const check = (mode, text, label) => {
    try {
      render(mode, S(text), ctx);
    } catch (err) {
      throw contractError('template_invalid', `${label}: ${S(err.message).replace(/^Template error: /, '')}`);
    }
  };
  check(kind === 'email' ? 'html' : 'text', fields.body, 'Body');
  check('text', fields.subject, 'Subject');
  check('text', fields.title, 'Title');
  check('text', fields.subtitle, 'Subtitle');
  check('text', fields.headerNote, 'Header note');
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

function fromRow(row, def) {
  return {
    key: def.key,
    kind: def.kind,
    name: S(row.name) || def.name,
    description: S(row.description) || def.description,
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
    isDefault: sameAsDefault(row, def),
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
  return row ? fromRow(row, def) : def;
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
    const t = byKey.has(key) ? fromRow(byKey.get(key), def) : def;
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
 * Save edits: validates (compiles + renders) the result, keeps the previous
 * version in history (newest HISTORY_LIMIT) and bumps the version. Two
 * guards against editors overwriting each other: `patch.version` (the version
 * the editor loaded) must equal the stored version, and the write itself is
 * a compare-and-set on the version read here.
 * @returns the saved template (getTemplate shape)
 */
async function saveTemplate(key, patch, { user = '' } = {}) {
  const def = defaultTemplate(key);
  if (!def) throw notFound(key);
  const { version: expected, ...clean } = cleanPatch(patch);
  const Model = requireStore();
  const row = await Model.findOne({ key }).lean();
  const current = row ? fromRow(row, def) : def;
  assertVersion(expected, current.version);
  const merged = { ...defaultFields(current), ...clean };
  validateTemplate(def.kind, merged);
  const contentChanged = EDITABLE_FIELDS.some((f) => (f === 'cover' ? Boolean(merged[f]) !== Boolean(current[f]) : S(merged[f]) !== S(current[f])));
  const now = deps.now();
  const who = S(user).slice(0, 120);
  // Nothing to store: an untouched default stays a default (no row, so the
  // list keeps reporting it as not customised).
  if (!row && !contentChanged && clean.enabled !== false) return def;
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
 * Back to the code default (the edited version goes into history).
 * `version` (optional) = the version the editor loaded; invalid_state when
 * the stored one differs.
 */
async function resetTemplate(key, { user = '', version } = {}) {
  const def = defaultTemplate(key);
  if (!def) throw notFound(key);
  const expected = version == null || version === '' ? null : parseVersion(version);
  const Model = requireStore();
  const row = await Model.findOne({ key }).lean();
  if (!row) {
    assertVersion(expected, def.version);
    return def;
  }
  const current = fromRow(row, def);
  assertVersion(expected, current.version);
  const update = {
    $set: { ...defaultFields(def), enabled: true, version: current.version + 1, updatedBy: S(user).slice(0, 120) },
    $push: { history: { $each: [snapshot(current, { version: current.version, updatedAt: row.updatedAt || deps.now(), updatedBy: row.updatedBy })], $slice: -HISTORY_LIMIT } },
  };
  const r = await Model.updateOne({ key, version: row.version }, update);
  if (!r || !r.matchedCount) throw contractError('invalid_state', 'This template was changed by someone else. Reload and try again.');
  return getTemplate(key);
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
    return { key, kind: def.kind, name: def.name, description: def.description, ...defaultFields(def), enabled: true, version: 1, updatedBy: '', history: [] };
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

// Block data a document can always fall back on, built from the context
// (S2b's contractDocuments builders override these tag by tag).
function defaultBlocks(key, ctx) {
  const b = ctx.brand || {};
  const h = ctx.homeowner || { primary: {} };
  const acc = ctx.account || {};
  const pr = ctx.property || {};
  const sys = ctx.system || {};
  const codes = ctx.codes || null;
  const rows = (list) => list.filter(([, v]) => S(v).trim());
  const shortName = S(b.companyName).split(/\s+/)[0] || S(b.companyName);
  const blocks = {
    cover: { title: `Welcome to ${b.companyName}`, subtitle: h.name ? `Prepared for ${h.name}` : '' },
    account: {
      rows: rows([
        ['Account holder', h.name],
        ['Monitoring account', acc.number],
        ['Service address', pr.address],
        ['Phone', h.primary && h.primary.phone],
        ['Email', h.primary && h.primary.email],
        ['Installed on', acc.installedOn],
        ['Installed by', acc.installedBy],
      ]),
    },
    kv: {
      rows: rows([
        ['Service address', pr.address],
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
      columns: ['#', 'Name', 'Relationship', 'Phone'],
      rows: (ctx.callList || []).map((r) => [r.n, r.name, r.relationship, r.phone]),
    },
    emergencybar: { text: `Emergency ${b.emergencyNumber}   |   ${shortName} ${b.phone}` },
    whotocall: {
      cards: [
        { label: 'Emergency', value: b.emergencyNumber, note: 'Fire, medical or a crime in progress' },
        { label: b.companyName, value: b.phone, note: `Service, questions and changes to your account. ${b.email}` },
      ],
    },
    signoff: { lines: ['Welcome aboard,', `The ${b.companyName} team`] },
  };
  if (codes) {
    blocks.codewords = {
      items: [
        { label: 'Passcode', value: codes.passcode, note: 'Give this when the monitoring centre calls you.' },
        { label: 'Duress phrase', value: codes.duressPhrase, note: 'Give this instead, only if someone is forcing you. The operator will quietly send police.' },
      ],
    };
    blocks.usercodes = {
      columns: ['User', 'PIN', 'Type'],
      rows: [
        ...(codes.pins || []).map((p) => [p.name, p.pin, p.typeLabel]),
        ...(codes.duressPin ? [['Duress', codes.duressPin, 'Disarms normally and silently alerts the monitoring centre']] : []),
      ],
    };
  }
  return blocks;
}

/**
 * Render a PDF template object (no DB): builds the context, substitutes the
 * placeholders, fills in any block the caller did not supply, draws the PDF.
 */
async function renderDocumentTemplate(template, { contract, setting, codes = null, blocks = {}, logo, data = {}, meta = {} } = {}) {
  const s = plain(setting) || {};
  const ctx = buildContext({ contract, setting: s, data, codes });
  const bodyText = renderText(template.body, ctx);
  const tpl = {
    title: renderText(template.title, ctx),
    subtitle: renderText(template.subtitle, ctx),
    headerNote: renderText(template.headerNote, ctx),
    cover: Boolean(template.cover),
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
 * Render a stored document ('code_sheet' / 'welcome_packet'; 'agreement'
 * delegates to agreementPdf). Loads the template and, when not given, the
 * settings and the logo.
 * @returns {Promise<Buffer>}
 */
async function renderDocument(key, { contract, setting, codes = null, blocks = {}, logo, data = {}, meta = {} } = {}) {
  if (!isTemplateKey(key) || DEFAULTS[key].kind !== 'pdf') throw notFound(key);
  if (key === 'agreement') return require('./agreementPdf').renderAgreementForContract(plain(contract) || {});
  const template = await effectiveTemplate(key);
  const s = await loadSetting(setting);
  const args = { contract, setting: s, codes, blocks, logo, data, meta };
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

/** Render an email template object (no DB): { subject, html } wrapped in the brand layout. */
function renderEmailTemplate(template, { contract, setting, data = {}, payment = null } = {}) {
  const s = plain(setting) || {};
  const ctx = buildContext({ contract, setting: s, data, payment });
  const subject = renderText(template.subject, ctx).replace(/\s+/g, ' ').trim();
  const body = renderHtml(template.body, ctx);
  const kind = defaults.emailKindOf(template.key) || '';
  const { brandLayout } = require('./emails');
  const html = brandLayout(body, { brand: ctx.brand, contract: plain(contract), setting: s, minimal: kind === 'admin_alert' });
  return { subject, html, template: { key: template.key, version: template.version } };
}

/**
 * Template-first email rendering: null when there is no enabled stored
 * template for the kind (the caller then uses its built-in builder); throws
 * template_invalid when the stored template is broken.
 * @returns {Promise<{subject: string, html: string} | null>}
 */
async function renderEmail(kind, { contract, setting, data = {}, payment = null } = {}) {
  const key = `email_${S(kind)}`;
  if (!isTemplateKey(key)) return null;
  const row = await loadRow(key);
  if (!row || row.enabled === false) return null;
  const template = fromRow(row, defaultTemplate(key));
  const s = await loadSetting(setting);
  return renderEmailTemplate(template, { contract, setting: s, data, payment });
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
const SAMPLE_ACCOUNT = 'AK00042';

function sampleContract() {
  return {
    _id: SAMPLE_ID,
    number: 'GA-2026-00042',
    status: 'active',
    signingMode: 'remote',
    package: 'smart',
    pricing: { unitCents: 3299, taxBps: 1300, taxCents: 429, totalCents: 3728, currency: 'cad' },
    property: {
      projectName: 'Example Heights',
      model: 'The Maple',
      lotNumber: '0042',
      address: '1 Example Lane, Anytown, ON A1A 1A1',
      closingDate: new Date('2026-11-14T12:00:00Z'),
    },
    purchasers: [
      { role: 'buyer', name: 'Jordan Example', email: 'jordan@example.com', phone: '647-555-0101', signs: true },
      { role: 'coBuyer', name: 'Casey Example', email: 'casey@example.com', phone: '416-555-0102', signs: true },
    ],
    signedAt: new Date('2026-12-01T15:00:00Z'),
    termsVersion: '2026-11',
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
      accountNumber: SAMPLE_ACCOUNT,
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
        { name: 'Jordan Example', relationship: 'Account holder', phone: '647-555-0101' },
        { name: 'Casey Example', relationship: 'Spouse', phone: '416-555-0102' },
      ],
    },
  };
}

// Made-up codes (they pass codes.isWeakPin, so a sample sheet looks real).
function sampleCodes() {
  return {
    passcode: 'Blue Kettle',
    duressPhrase: 'Paper Lantern',
    duressPin: '7391',
    pins: [
      { name: 'Jordan Example', type: 'main', pin: '2580' },
      { name: 'Casey Example', type: 'user', pin: '1593' },
    ],
  };
}

function samplePayment() {
  return {
    number: 'APEX-0001',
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
    owner: { name: 'Genius Smart Home', email: 'genius@example.com', phone: '416-555-0100' },
    alarm: { taxBps: 1300, taxLabel: 'HST', payLinkTtlDays: 14, reminderDaysBefore: 3, paymentSetupNudgeDays: 3 },
    schedule: { timezone: 'America/Toronto' },
  };
}

// Per-kind email payload for previews and test sends.
function sampleData(kind, { contract } = {}) {
  const emails = require('./emails');
  const id = (contract && contract._id && String(contract._id)) || SAMPLE_ID;
  const payment = samplePayment();
  switch (kind) {
    case 'welcome':
      return { actionUrl: emails.setPasswordUrl('sample-token', 'invite'), hasPassword: false, recipientName: '', payLinkUrl: `${emails.payUrl(id)}#t=sample-token` };
    case 'pay_link':
      return { payLinkUrl: `${emails.payUrl(id)}#t=sample-token` };
    case 'payment_nudge':
      return { payUrl: emails.payUrl(id) };
    case 'receipt':
      return { payment };
    case 'payment_failed':
      return {
        payment: { ...payment, status: 'open', amountPaidCents: 0, amountRemainingCents: 3728, nextPaymentAttempt: new Date('2026-12-16T15:00:00Z') },
        failureMessage: 'Your card was declined.',
        nextAttemptAt: new Date('2026-12-16T15:00:00Z'),
      };
    case 'card_expiring':
      return { expMonth: 11, expYear: 2026, chargeDate: new Date('2027-01-13T15:00:00Z') };
    case 'password_reset':
      return { actionUrl: emails.setPasswordUrl('sample-token', 'reset'), purpose: 'reset' };
    case 'canceled':
      return { atPeriodEnd: true, endsAt: new Date('2027-01-13T15:00:00Z') };
    case 'admin_alert':
      return { title: 'Sample alert', alertKind: 'sample', lines: ['This is what an internal alert looks like.', 'Nothing has happened.'] };
    default:
      return {};
  }
}

/** The full sample context (PDF flavour, with codes) used by the catalog and previews. */
function sampleContext({ codes = true } = {}) {
  return buildContext({
    contract: sampleContract(),
    setting: sampleSetting(),
    data: { ...sampleData('welcome'), payment: samplePayment() },
    codes: codes ? sampleCodes() : null,
    payment: samplePayment(),
    extra: { now: new Date('2026-12-14T15:00:00Z') },
  });
}

// ---------------------------------------------------------------------------
// Placeholder catalog (editor palette)
// ---------------------------------------------------------------------------

const GROUP_NAMES = {
  brand: 'Brand',
  homeowner: 'Homeowner',
  recipient: 'Recipient (this email)',
  purchasers: 'Purchasers (list)',
  property: 'Property',
  account: 'Monitoring account',
  system: 'System',
  package: 'Package',
  pricing: 'Pricing',
  packages: 'Packages on offer (list, configured prices)',
  contract: 'Agreement',
  billing: 'Billing',
  payment: 'Payment / invoice',
  links: 'Links',
  codes: 'Codes (PDF documents only)',
  callList: 'Emergency call list (list)',
  dates: 'Dates',
  owner: 'Owner (Settings)',
  settings: 'Settings',
  flags: 'Conditions (use with {{#if}})',
  alert: 'Internal alert',
};

const DESCRIPTIONS = {
  'brand.companyName': 'Company name shown on documents and emails',
  'brand.legalName': 'Legal name used on the agreement',
  'brand.monitoringCentreName': 'Monitoring centre name',
  'brand.phone': 'Customer phone number',
  'brand.phoneDigits': 'Phone number digits only (tel: links)',
  'brand.emergencyNumber': 'Emergency number (911)',
  'brand.logoUrl': 'URL of the logo image (emails)',
  'homeowner.name': 'All purchasers, shared surname written once ("Jordan and Casey Example")',
  'homeowner.firstName': 'First names ("Jordan and Casey")',
  'homeowner.primary.name': 'Primary purchaser',
  'recipient.name': 'The person this email is addressed to (falls back to the homeowner names)',
  'property.address': 'Service address',
  'property.closingDate': 'Closing date',
  'account.number': 'Monitoring account number (prefix + counter from Settings, e.g. AK00042)',
  'account.installedOn': 'Installation date',
  'account.installedBy': 'Installer',
  'account.installationStatusLabel': 'Pending / Scheduled / Installed',
  'account.monitoredBy': 'Monitoring centre name',
  'system.appName': 'Name of the homeowner app',
  'package.label': 'Chosen package',
  'pricing.unit': 'Monthly price before tax',
  'pricing.tax': 'Tax per month',
  'pricing.total': 'Monthly total including tax',
  'pricing.taxLabel': 'Tax name (HST)',
  'pricing.taxRate': 'Tax rate ("13%")',
  'pricing.taxNumber': 'Tax registration number (receipts)',
  'pricing.packagesLine': 'Every package on offer with its configured price ("$24.99/month for Basic Monitoring or …")',
  'contract.number': 'Agreement number',
  'contract.statusLabel': 'Agreement status',
  'contract.signedAt': 'Date signed',
  'billing.nextChargeDate': 'Next charge date',
  'billing.cardLast4': 'Last 4 digits of the card on file',
  'billing.cardExpiry': 'Card expiry (MM/YYYY)',
  'billing.endsAt': 'Cancellation / end date',
  'payment.number': 'Invoice number',
  'payment.amountPaid': 'Amount paid',
  'payment.amountDue': 'Amount owing (failed payment)',
  'payment.failureReason': 'Reason given by the card issuer',
  'payment.nextAttempt': 'Next automatic retry date',
  'payment.invoiceUrl': 'Stripe hosted invoice link',
  'links.portal': 'Homeowner portal',
  'links.pay': 'Portal pay page (password protected)',
  'links.payNow': 'Magic pay link (no password; welcome and pay-link emails)',
  'links.action': 'The personal link of this email (create password / log in / reset)',
  'links.contractAdmin': 'Admin page of the agreement (staff emails)',
  'codes.passcode': 'Passcode phrase for the monitoring centre',
  'codes.duressPhrase': 'Duress phrase',
  'codes.duressPin': 'Duress PIN',
  'dates.today': "Today's date",
  'dates.year': 'Current year',
  'settings.payLinkTtlDays': 'Days a pay link stays valid',
  'flags.hasPassword': 'The recipient already has a portal password',
  'flags.awaitingPayment': 'The agreement is signed but payment is not set up',
  'flags.atPeriodEnd': 'Cancellation takes effect at the end of the period',
  'flags.isInvite': 'Password email is a 7-day set-password link',
  'flags.partialPayment': 'Amount paid differs from the invoice total',
  'alert.title': 'Alert title',
  'alert.lines': 'Alert detail lines (list)',
};

const LIST_DESCRIPTIONS = {
  purchasers: 'Each purchaser: name, email, phone, roleLabel',
  packages: 'Each package on offer (Settings → Packages): key, label, desc, unit, tax, total, line',
  'homeowner.names': 'Purchaser names',
  callList: 'Each contact: n, name, relationship, phone',
  'codes.pins': 'Each panel user: name, pin, type, typeLabel',
  'alert.lines': 'Alert detail lines',
};

const BLOCKS = [
  { tag: 'cover', description: 'Dark cover band with the logo, title and subtitle (first line of the body)', documents: ['welcome_packet'] },
  { tag: 'account', description: 'Account grid: holder, account number, address, phone, email, installed on / by', documents: ['code_sheet'] },
  { tag: 'codewords', description: 'Passcode and duress phrase cards', documents: ['code_sheet'] },
  { tag: 'usercodes', description: 'Table of panel users and PINs, including the duress PIN', documents: ['code_sheet'] },
  { tag: 'calllist', description: 'Emergency call list table', documents: ['code_sheet'] },
  { tag: 'emergencybar', description: 'Tinted bar: emergency number and the company phone', documents: ['code_sheet'] },
  { tag: 'kv', description: 'Account summary grid: address, account number, installed on / by, monitored by', documents: ['welcome_packet'] },
  { tag: 'system', description: 'System grid: panel, keypads, sensors, connection', documents: ['welcome_packet'] },
  { tag: 'whotocall', description: 'Emergency and company contact cards', documents: ['welcome_packet'] },
  { tag: 'signoff', description: '"Welcome aboard, / The company team"', documents: ['welcome_packet'] },
  { tag: 'property', description: 'Property box (fixed position)', documents: ['agreement'] },
  { tag: 'purchasers', description: 'Purchaser list (fixed position)', documents: ['agreement'] },
  { tag: 'packages', description: 'Package choices with the DocuSign radio anchors (fixed position)', documents: ['agreement'] },
  { tag: 'signatures', description: 'Signature blocks with the DocuSign anchors (fixed position)', documents: ['agreement'] },
];

const HELPERS = [
  { name: 'money', usage: '{{money pricing.unitCents}}', description: 'Formats cents as dollars ($32.99)' },
  { name: 'date', usage: '{{date billing.nextChargeDate}}', description: 'Formats a date (December 3, 2026) in the schedule timezone' },
  { name: 'upper', usage: '{{upper account.number}}', description: 'Upper case' },
  { name: 'lower', usage: '{{lower homeowner.primary.email}}', description: 'Lower case' },
  { name: 'default', usage: '{{default system.sensors "not recorded"}}', description: 'Fallback text when the value is blank' },
  { name: 'button', usage: '{{{button links.payNow "Set up your payment"}}}', description: 'Branded button with the link printed underneath (emails)' },
  { name: 'if / each', usage: '{{#if flags.hasPassword}}…{{else}}…{{/if}}  {{#each callList}}{{name}}{{/each}}', description: 'Conditions and lists' },
  { name: 'each with separators', usage: '{{#each packages}}{{label}} ({{unit}}/month){{#unless @last}} or {{/unless}}{{/each}}', description: 'List items joined by a word' },
];

const MARKUP = [
  { syntax: '# Heading', description: 'Section heading with a short brand-colour rule' },
  { syntax: '## Subheading', description: 'Smaller heading' },
  { syntax: 'Plain text', description: 'Paragraph (blank line = new paragraph); **text** = bold paragraph' },
  { syntax: '- item', description: 'Bullet; "- Title :: text" makes the title bold' },
  { syntax: '1. step', description: 'Numbered step; "1. Title :: text"' },
  { syntax: '> text', description: 'Callout box; "> Title :: text"' },
  { syntax: 'Term :: description', description: 'Definition row (consecutive rows form a table)' },
  { syntax: '---', description: 'Page break' },
  { syntax: '[[block]]', description: 'Generated block (see the block list)' },
];

/** Context keys with sample values, grouped, plus block tags, helpers and markup. */
function placeholderCatalog() {
  const ctx = sampleContext();
  const groups = [];
  for (const [group, value] of Object.entries(ctx)) {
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
    groups.push({ name: GROUP_NAMES[group] || group, key: group, items });
  }
  return { groups, blocks: BLOCKS, helpers: HELPERS, markup: MARKUP };
}

module.exports = {
  HISTORY_LIMIT,
  MAX_BODY_CHARS,
  buildContext,
  renderText,
  renderHtml,
  validateTemplate,
  getTemplate,
  listTemplates,
  saveTemplate,
  resetTemplate,
  seedDocumentTemplates,
  renderDocument,
  renderDocumentTemplate,
  renderEmail,
  renderEmailTemplate,
  placeholderCatalog,
  defaultBlocks,
  loadLogo,
  // pure helpers + samples
  fmtDate,
  fmtDateOnly,
  familyNames,
  joinNames,
  joinOr,
  packageList,
  cleanPatch,
  parseVersion,
  SAMPLE_ACCOUNT,
  sampleContract,
  sampleCodes,
  samplePayment,
  sampleSetting,
  sampleData,
  sampleContext,
  _deps: deps,
};
