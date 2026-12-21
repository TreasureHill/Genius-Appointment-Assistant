// Formatting + small utilities for the admin contract screens (lot card,
// Contracts page, contract detail, send dialog). Kept apart from bits.jsx so
// the shared badge/label module stays small.
import { SERVER_ERROR_TEXT } from '../../access.js';

// Closing and signed dates are date-only values the server stores at 12:00
// UTC, so they are formatted in UTC: the same calendar day in every zone.
export function fmtDay(d) {
  if (!d) return '';
  const date = new Date(d);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
}

// A real instant (next charge, subscription start) as "Nov 3, 2026" in the
// schedule timezone.
export function fmtDayIn(d, tz) {
  if (!d) return '';
  const date = new Date(d);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return date.toLocaleDateString('en-US', { timeZone: tz || undefined, month: 'short', day: 'numeric', year: 'numeric' });
  } catch {
    return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }
}

// Date-only value → "YYYY-MM-DD" for an <input type="date">.
export function toDateInput(d) {
  if (!d) return '';
  const date = new Date(d);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString().slice(0, 10);
}

// Today in the browser's zone as "YYYY-MM-DD" (the default closing / signed
// date — staff click "Mark closed" on the day of the closing).
export function todayInput() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(0)} KB`;
  return `${(v / 1024 / 1024).toFixed(1)} MB`;
}

// "45 s" / "12 min" for a refresh throttle's retryAfter (seconds).
export function waitText(sec) {
  const n = Math.max(1, Math.ceil(Number(sec) || 0));
  return n < 60 ? `${n} s` : `${Math.ceil(n / 60)} min`;
}

export const plural = (n, word, pluralWord) => `${Number(n || 0).toLocaleString()} ${n === 1 ? word : pluralWord || `${word}s`}`;

export const ROLE_LABEL = { buyer: 'Buyer', coBuyer: 'Co-buyer', thirdBuyer: 'Third buyer' };

// ---------------------------------------------------------------------------
// Configured packages + tax (design §1 F)
// ---------------------------------------------------------------------------
// Package names, prices and the tax label are editable in Monitoring settings
// (Packages & pricing), so the admin screens never print the code defaults
// when something else is known. Order of preference for a contract:
//   1. its own pricing snapshot / row: pricing.label, pricing.taxLabel,
//      packageLabel, taxLabel — what this homeowner actually signed for
//   2. the configured packages and tax from GET /api/settings → alarm
//      (pricingFromAlarm; bits.jsx usePricingConfig caches one read per page)
//   3. the built-in names below and 'HST' / 13%
// Amounts always come from the snapshot (the server computes tax); only the
// words are resolved here. Pure, so it is unit-tested outside the browser.

// The names the code shipped with: the last resort, never the first choice.
export const PACKAGE_LABEL = {
  basic: 'Basic Monitoring',
  smart: 'Smart Monitoring',
};

// "13%" / "13.5%" for basis points (mirrors pricing.formatTaxRate).
export function formatTaxRate(bps) {
  const pct = Number(bps) / 100;
  if (!Number.isFinite(pct)) return '';
  return `${Number.isInteger(pct) ? pct : pct.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')}%`;
}

const str = (v) => (v == null ? '' : String(v).trim());
const cents = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

// What the screens render before (or without) a settings read: the built-in
// packages with no prices, 13% HST. `configured: false` says so, so copy that
// quotes amounts (the lot card) stays silent instead of quoting old prices.
export const DEFAULT_PRICING = Object.freeze({
  configured: false,
  packages: Object.entries(PACKAGE_LABEL).map(([key, label]) => ({ key, label, desc: '', unitCents: null, taxCents: null, totalCents: null, enabled: true })),
  labels: { ...PACKAGE_LABEL },
  taxLabel: 'HST',
  taxBps: 1300,
  taxRate: '13%',
  offerDefaults: [],
});

// GET /api/settings → alarm → the pricing config the screens use:
// { configured, packages: [{ key, label, desc, unitCents, taxCents, totalCents,
//   enabled }], labels: { key → label }, taxLabel, taxBps, taxRate,
//   offerDefaults }.
// Tolerates an older server (no packages / tax block, legacy `package` key on
// the rows, flat taxBps / taxLabel): anything missing keeps the default.
export function pricingFromAlarm(alarm) {
  const a = alarm && typeof alarm === 'object' ? alarm : {};
  const tax = a.tax && typeof a.tax === 'object' ? a.tax : {};
  const taxBps = cents(tax.taxBps) ?? cents(a.taxBps);
  const taxLabel = str(tax.taxLabel) || str(a.taxLabel);
  const packages = (Array.isArray(a.packages) ? a.packages : [])
    .map((p) => {
      const key = str(p && (p.key || p.package)).toLowerCase();
      if (!key) return null;
      return {
        key,
        label: str(p.label) || PACKAGE_LABEL[key] || key,
        desc: str(p.desc),
        unitCents: cents(p.unitCents),
        taxCents: cents(p.taxCents),
        totalCents: cents(p.totalCents),
        enabled: p.enabled !== false,
      };
    })
    .filter(Boolean);
  const configured = packages.length > 0 || Boolean(taxLabel) || taxBps != null;
  if (!configured) return DEFAULT_PRICING;
  const bps = taxBps == null ? DEFAULT_PRICING.taxBps : taxBps;
  return {
    configured: true,
    packages: packages.length ? packages : DEFAULT_PRICING.packages,
    labels: packages.length ? Object.fromEntries(packages.map((p) => [p.key, p.label])) : { ...PACKAGE_LABEL },
    taxLabel: taxLabel || DEFAULT_PRICING.taxLabel,
    taxBps: bps,
    taxRate: str(tax.rate) || formatTaxRate(bps),
    // Settings → Packages: the catalog plans pre-ticked when plans are
    // offered (empty = every enabled plan), see OfferBuilder initialOffer().
    offerDefaults: Array.isArray(a.offerDefaults) ? a.offerDefaults.map(str).filter(Boolean) : [],
  };
}

// The package name for a contract (detail payload, list row or the lot's
// summary): its own snapshot / row label first, then the configured name,
// then the built-in one, then the bare key. '' when no package is chosen.
export function packageLabelFor(contract, config) {
  const c = contract || {};
  const pricing = c.pricing && typeof c.pricing === 'object' ? c.pricing : {};
  const key = str(c.package);
  const labels = (config && config.labels) || {};
  return str(pricing.label) || str(c.packageLabel) || (key && (labels[key] || PACKAGE_LABEL[key])) || key;
}

// The tax label next to a contract's amounts: its snapshot first (that is the
// tax it is charged), then the configured label, then HST.
export function taxLabelFor(contract, config) {
  const c = contract || {};
  const pricing = c.pricing && typeof c.pricing === 'object' ? c.pricing : {};
  return str(pricing.taxLabel) || str(c.taxLabel) || (config && str(config.taxLabel)) || DEFAULT_PRICING.taxLabel;
}

// The packages a staff member can set by hand (the "signed without a
// package" repair), in display order: the configured ones that are enabled
// (plus a disabled one the contract already points at, so it stays
// selectable), or the built-in pair when nothing is configured.
export function packageOptions(config, current) {
  const list = (config && Array.isArray(config.packages) && config.packages.length ? config.packages : DEFAULT_PRICING.packages).filter((p) => p.enabled || p.key === current);
  return list.map((p) => ({ key: p.key, label: p.label }));
}

// "Basic Monitoring $24.99 or Smart Monitoring $32.99 a month + HST" from the
// configured packages, for copy that quotes today's prices. '' until the
// config has been read (so no screen quotes the code defaults) or when no
// enabled package has a price.
export function packagesPhrase(config) {
  if (!config || !config.configured) return '';
  const priced = (config.packages || []).filter((p) => p.enabled && p.unitCents != null);
  if (!priced.length) return '';
  const money = (c) => `$${(c / 100).toFixed(2)}`;
  return `${priced.map((p) => `${p.label} ${money(p.unitCents)}`).join(' or ')} a month + ${config.taxLabel}`;
}

// ContractEvent.actor → who did it, for the history lists.
export const EVENT_ACTOR_LABEL = {
  user: 'Staff',
  homeowner: 'Homeowner',
  docusign: 'DocuSign',
  docusign_poller: 'DocuSign check',
  stripe: 'Stripe',
  stripe_reconciler: 'Stripe sync',
  reminder_worker: 'Reminders',
  system: 'System',
};

// The human sentence for an API error. api.js keeps the short code in
// err.message and the full JSON body in err.data; the routes put a readable
// sentence in data.message.
export function errText(e) {
  if (!e) return 'Something went wrong';
  const m = e.data && e.data.message;
  if (m) return m;
  const code = e.message || '';
  const known = {
    not_configured: 'This integration is not configured yet (see Settings).',
    docusign_consent_required: 'DocuSign needs a one-time consent before it can send.',
    invalid_state: 'That is not possible in the contract’s current state. Reload and try again.',
    contract_exists: 'This lot already has a monitoring contract.',
    contract_in_progress: 'A monitoring contract is in progress on this lot.',
    lot_not_closed: 'Mark the lot closed first.',
    no_signer_email: 'Each purchaser who signs needs a valid email.',
    document_too_large: 'The file is larger than 15 MB.',
    invalid_document: 'That file could not be used.',
    not_implemented: 'This part is not available yet.',
    forbidden: 'Your account does not have access to this.',
    password_change_required: 'Set your own password first.',
    resend_not_configured: 'Resend is not configured, so Alarm Monitoring emails are not being sent.',
    // An unexpected failure: the server answers { error: 'server_error' }
    // only (api.js already puts this sentence in err.message).
    server_error: SERVER_ERROR_TEXT,
  };
  return known[code] || code || 'Something went wrong';
}

// Copy to the clipboard; resolves false when the browser refuses (no HTTPS,
// permissions) so the caller can show the text for a manual copy instead.
export async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

// Open a same-origin URL (cookie auth) in a new tab. The tab is opened
// synchronously by the click and pointed at the URL once `prepare` resolves,
// so popup blockers allow it even when we save first.
export async function openAfter(prepare) {
  const w = window.open('about:blank', '_blank');
  try {
    const url = await prepare();
    if (!url) {
      if (w) w.close();
      return;
    }
    if (w) w.location.href = url;
    else window.location.href = url;
  } catch (e) {
    if (w) w.close();
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Times and sentences for the v3 staff screens (docs/clients-portal-design.md
// §9, §10). Office time is Toronto. "a.m." / "p.m." are written by hand so
// every browser prints the same thing (Intl gives "PM" or "p.m." by locale),
// and sentence() closes a sentence without doubling a period that is already
// there ("3:45 p.m." never becomes "3:45 p.m..", "declined." never
// "declined..").
// ---------------------------------------------------------------------------

export const OFFICE_TZ = 'America/Toronto';

function asDate(d) {
  if (!d) return null;
  const date = d instanceof Date ? d : new Date(d);
  return Number.isNaN(date.getTime()) ? null : date;
}

function zoneOr(tz) {
  if (tz) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return tz;
    } catch {
      /* fall back to the office zone */
    }
  }
  return OFFICE_TZ;
}

function partsIn(date, tz) {
  const out = {};
  for (const p of new Intl.DateTimeFormat('en-US', {
    timeZone: zoneOr(tz),
    hourCycle: 'h23',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).formatToParts(date)) {
    if (p.type !== 'literal') out[p.type] = p.value;
  }
  return out;
}

// "3:45 p.m." (office time unless another zone is given); '' for no date.
// A no-break space keeps "a.m." / "p.m." on the line of its time.
export function clockText(d, tz) {
  const date = asDate(d);
  if (!date) return '';
  const p = partsIn(date, tz);
  const h = Number(p.hour) % 24;
  return `${h % 12 === 0 ? 12 : h % 12}:${p.minute}\u00a0${h < 12 ? 'a.m.' : 'p.m.'}`;
}

// "Dec 17, 3:45 p.m."; the year is added when it is not this year
// ("Dec 17, 2025, 3:45 p.m."). '' for no date.
export function whenText(d, tz, now = new Date()) {
  const date = asDate(d);
  if (!date) return '';
  const p = partsIn(date, tz);
  const thisYear = partsIn(now, tz).year;
  return `${p.month} ${p.day}${p.year === thisYear ? '' : `, ${p.year}`}, ${clockText(date, tz)}`;
}

// "Dec 17" / "Dec 17, 2025" (office time).
export function dayText(d, tz, now = new Date()) {
  const date = asDate(d);
  if (!date) return '';
  const p = partsIn(date, tz);
  return `${p.month} ${p.day}${p.year === partsIn(now, tz).year ? '' : `, ${p.year}`}`;
}

// Close a sentence: adds a period unless it already ends with . ? or …
// (closing quotes and brackets allowed after it). Never adds "!".
export function sentence(text) {
  const s = String(text == null ? '' : text).trim();
  if (!s) return '';
  return /[.?…]["'”’)\]]*$/.test(s) ? s : `${s}.`;
}

// Sentences joined with one space, empty parts left out, each closed once.
export function sentences(...parts) {
  return parts
    .flat()
    .map(sentence)
    .filter(Boolean)
    .join(' ');
}

const MINUTE = 60 * 1000;

// "just now", "4 min ago", "2 h ago", "3 days ago"; '' for no date.
export function agoText(d, now = new Date()) {
  const date = asDate(d);
  if (!date) return '';
  const ms = now.getTime() - date.getTime();
  if (ms < MINUTE) return 'just now';
  if (ms < 60 * MINUTE) return `${Math.round(ms / MINUTE)} min ago`;
  if (ms < 24 * 60 * MINUTE) return `${Math.round(ms / (60 * MINUTE))} h ago`;
  const days = Math.round(ms / (24 * 60 * MINUTE));
  return `${days} ${days === 1 ? 'day' : 'days'} ago`;
}

// "in about 11 min", "in about 2 h", "any moment now" (due or past); '' for no date.
export function untilText(d, now = new Date()) {
  const date = asDate(d);
  if (!date) return '';
  const ms = date.getTime() - now.getTime();
  if (ms <= 30 * 1000) return 'any moment now';
  if (ms < 60 * MINUTE) return `in about ${Math.max(1, Math.round(ms / MINUTE))} min`;
  const h = Math.round(ms / (60 * MINUTE));
  return `in about ${h} h`;
}

// Cents → "$24.99" (always two decimals, no currency code).
export function dollars(cents) {
  const n = Number(cents);
  if (cents == null || cents === '' || !Number.isFinite(n)) return '';
  const neg = n < 0;
  const abs = Math.abs(Math.round(n));
  const whole = Math.floor(abs / 100).toLocaleString('en-CA');
  return `${neg ? '-' : ''}$${whole}.${String(abs % 100).padStart(2, '0')}`;
}

// The tax on a monthly price exactly as the server computes it
// (pricing.taxFor: Math.round(unitCents × bps / 10000), half up).
export function taxCentsFor(unitCents, taxBps) {
  const u = Number(unitCents);
  const b = Number(taxBps);
  if (!Number.isFinite(u) || !Number.isFinite(b)) return null;
  return Math.round((u * b) / 10000);
}

// "$24.99 + HST $3.25 = $28.24" for a price and tax (cents).
export function priceLine(unitCents, taxCents, taxLabel = 'HST') {
  if (unitCents == null || taxCents == null) return '';
  return `${dollars(unitCents)} + ${taxLabel} ${dollars(taxCents)} = ${dollars(Number(unitCents) + Number(taxCents))}`;
}

// ---------------------------------------------------------------------------
// Contract history labels: every ContractEvent type
// (server/src/models/ContractEvent.js) → { label, icon, tone }. `icon` names
// an icon of LotContractCard's EventIcon; `tone` is ok | err | warn | primary
// | '' (neutral). The label is never the only signal: the event's own message
// is printed next to it. eventTitle(event) also reads meta.kind for the
// events that carry one (admin_action, alert, document_generated, note,
// portal_request).
// ---------------------------------------------------------------------------

export const CONTRACT_EVENT_META = {
  created: { label: 'Agreement prepared', icon: 'file', tone: '' },
  updated: { label: 'Details updated', icon: 'edit', tone: '' },
  sent: { label: 'Sent for signature', icon: 'send', tone: 'primary' },
  resent: { label: 'Signing email sent again', icon: 'send', tone: '' },
  delivered: { label: 'Opened by a signer', icon: 'mail', tone: '' },
  recipient_signed: { label: 'Signer signed', icon: 'pen', tone: 'ok' },
  completed: { label: 'Agreement signed by everyone', icon: 'check', tone: 'ok' },
  declined: { label: 'Declined', icon: 'x', tone: 'err' },
  voided: { label: 'Agreement withdrawn', icon: 'x', tone: 'warn' },
  regenerated: { label: 'New agreement prepared', icon: 'file', tone: '' },
  paper_signed: { label: 'Paper copy recorded', icon: 'pen', tone: 'ok' },
  documents_stored: { label: 'Documents stored', icon: 'file', tone: '' },
  document_uploaded: { label: 'Document uploaded', icon: 'upload', tone: '' },
  package_set: { label: 'Plan set', icon: 'tag', tone: '' },
  package_missing: { label: 'Plan missing', icon: 'alert', tone: 'err' },
  invite_sent: { label: 'Portal invite sent', icon: 'mail', tone: '' },
  portal_login: { label: 'Signed in to the portal', icon: 'user', tone: '' },
  password_set: { label: 'Portal password set', icon: 'lock', tone: '' },
  checkout_started: { label: 'Payment setup started', icon: 'card', tone: '' },
  checkout_completed: { label: 'Payment setup finished', icon: 'card', tone: 'ok' },
  checkout_expired: { label: 'Payment setup expired', icon: 'card', tone: 'warn' },
  subscription_status: { label: 'Subscription changed', icon: 'card', tone: '' },
  activated: { label: 'Monitoring activated', icon: 'check', tone: 'ok' },
  payment_succeeded: { label: 'Payment received', icon: 'card', tone: 'ok' },
  payment_failed: { label: 'Payment failed', icon: 'card', tone: 'err' },
  payment_refunded: { label: 'Payment refunded', icon: 'card', tone: 'warn' },
  reminder_sent: { label: 'Payment reminder sent', icon: 'bell', tone: '' },
  card_expiry_notice: { label: 'Card expiry notice sent', icon: 'card', tone: 'warn' },
  nudge_sent: { label: 'Payment setup reminder sent', icon: 'bell', tone: '' },
  invoice_emailed: { label: 'Receipt emailed', icon: 'mail', tone: '' },
  email_sent: { label: 'Email sent', icon: 'mail', tone: '' },
  email_failed: { label: 'Email not delivered', icon: 'mail', tone: 'err' },
  canceled: { label: 'Monitoring cancelled', icon: 'x', tone: 'err' },
  reconcile_fix: { label: 'Stripe sync correction', icon: 'refresh', tone: 'warn' },
  admin_action: { label: 'Staff action', icon: 'user', tone: '' },
  alert: { label: 'Needs attention', icon: 'alert', tone: 'err' },
  note: { label: 'Note', icon: 'edit', tone: '' },
  account_assigned: { label: 'Account number assigned', icon: 'hash', tone: 'primary' },
  codes_generated: { label: 'Panel codes generated', icon: 'key', tone: 'primary' },
  codes_regenerated: { label: 'Panel codes replaced', icon: 'key', tone: 'warn' },
  codes_viewed: { label: 'Panel codes shown to staff', icon: 'eye', tone: 'warn' },
  document_generated: { label: 'Document generated', icon: 'file', tone: 'primary' },
  paylink_sent: { label: 'Payment link sent', icon: 'link', tone: 'primary' },
  system_updated: { label: 'Alarm system details updated', icon: 'sliders', tone: '' },
  installed: { label: 'System installed', icon: 'tool', tone: 'ok' },
  welcome_packet_sent: { label: 'Welcome packet sent', icon: 'packet', tone: 'ok' },
  settings_changed: { label: 'Monitoring settings changed', icon: 'sliders', tone: '' },
  refund_issued: { label: 'Refund issued', icon: 'card', tone: 'warn' },
  refund_failed: { label: 'Refund failed', icon: 'card', tone: 'err' },
  restarted: { label: 'Started again', icon: 'refresh', tone: 'primary' },
  account_number_moved: { label: 'Account number moved', icon: 'hash', tone: '' },
  offer_updated: { label: 'Plans offered changed', icon: 'tag', tone: '' },
  setup_contacts_saved: { label: 'Emergency contacts saved', icon: 'user', tone: '' },
  setup_codes_saved: { label: 'Alarm codes saved', icon: 'key', tone: '' },
  setup_notes_saved: { label: 'Notes for responders saved', icon: 'edit', tone: '' },
  setup_submitted: { label: 'Monitoring setup submitted', icon: 'check', tone: 'ok' },
  setup_confirmed: { label: 'Monitoring setup confirmed', icon: 'check', tone: 'ok' },
  setup_synced: { label: 'Copied to the monitoring centre', icon: 'check', tone: 'ok' },
  setup_dropped_new_household: { label: 'Setup cleared for a new household', icon: 'x', tone: 'warn' },
  contacts_viewed: { label: 'Contacts opened by staff', icon: 'eye', tone: '' },
  code_sheet_generated: { label: 'Code sheet generated', icon: 'key', tone: 'primary' },
  portal_request: { label: 'Message from the client', icon: 'mail', tone: 'primary' },
  portal_request_handled: { label: 'Client message handled', icon: 'check', tone: 'ok' },
  cancel_requested: { label: 'Client asked to cancel', icon: 'alert', tone: 'warn' },
  sign_link_opened: { label: 'Signing link opened', icon: 'link', tone: '' },
  sign_request_sent: { label: 'Signing email sent', icon: 'send', tone: 'primary' },
  sign_reviewed: { label: 'Agreement reviewed by a signer', icon: 'eye', tone: '' },
  sign_correction_requested: { label: 'Signer asked for a correction', icon: 'alert', tone: 'warn' },
  countersigned: { label: 'Countersigned', icon: 'pen', tone: 'ok' },
  copy_sent: { label: 'Signed copy sent', icon: 'mail', tone: 'ok' },
  copy_failed: { label: 'Signed copy not delivered', icon: 'mail', tone: 'err' },
  copy_received: { label: 'Signed copy received', icon: 'check', tone: 'ok' },
  monitoring_started: { label: 'Monitoring live', icon: 'check', tone: 'ok' },
  profile_updated: { label: 'Client details updated', icon: 'user', tone: '' },
  password_changed: { label: 'Portal password changed', icon: 'lock', tone: '' },
  security_notice_sent: { label: 'Security notice sent', icon: 'lock', tone: '' },
  secrets_purged: { label: 'Codes and contacts deleted', icon: 'x', tone: '' },
};

// meta.kind refinements → label (and tone when it differs).
const EVENT_KIND_META = {
  admin_action: {
    withdrawn: { label: 'Agreement withdrawn', icon: 'x', tone: 'warn' },
    restart_deleted: { label: 'Draft removed to start again', icon: 'x', tone: '' },
    countersign: { label: 'Countersigned by staff', icon: 'pen', tone: 'ok' },
    cancel_scheduled: { label: 'Cancellation scheduled', icon: 'bell', tone: 'warn' },
  },
  alert: {
    sign_email_failed: { label: 'Signing email not delivered', icon: 'mail', tone: 'err' },
    copy_not_delivered: { label: 'Signed copy not delivered', icon: 'mail', tone: 'err' },
    welcome_packet_failed: { label: 'Welcome packet not delivered', icon: 'packet', tone: 'err' },
    cancel_request_open: { label: 'Cancel request waiting', icon: 'alert', tone: 'warn' },
  },
  document_generated: {
    code_sheet: { label: 'Code sheet generated', icon: 'key', tone: 'primary' },
    proof_of_monitoring: { label: 'Proof of monitoring generated', icon: 'file', tone: 'primary' },
    welcome_packet: { label: 'Welcome packet generated', icon: 'packet', tone: 'primary' },
  },
  note: {
    payment_action: { label: 'Payment needs the client to confirm', icon: 'card', tone: 'warn' },
  },
};

// The client's portal message kinds (routes/contractSetup.js REQUEST_LABELS).
export const PORTAL_REQUEST_LABEL = {
  question: 'Question',
  update_details: 'Update my details',
  service_visit: 'Service visit',
  system_test: 'Put my system on test',
  agreement_correction: 'Agreement correction',
};

// A custom client's own system is connected and tested, not installed (W9):
// the agreement is a custom client's (opts.custom, for older events too), or
// the server said so when it wrote the event (meta.connected).
const isConnectedEvent = (e, meta, opts) => e.type === 'installed' && (Boolean(opts && opts.custom) || meta.connected === true);

/**
 * { label, icon, tone } for one event ({type, meta}); unknown types get their
 * type in words. opts.custom: the agreement is a custom client's. Pure.
 */
export function eventMeta(event, opts = {}) {
  const e = event || {};
  const base = CONTRACT_EVENT_META[e.type] || { label: String(e.type || 'Event').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()), icon: 'file', tone: '' };
  const meta = e.meta && typeof e.meta === 'object' ? e.meta : {};
  if (isConnectedEvent(e, meta, opts)) return { ...base, label: 'System connected' };
  const kinds = EVENT_KIND_META[e.type];
  if (kinds && meta.kind && kinds[meta.kind]) return { ...base, ...kinds[meta.kind] };
  if (e.type === 'admin_action' && meta.revealed) return { ...base, label: 'Payment link shown to staff', icon: 'link' };
  if (e.type === 'admin_action' && Array.isArray(meta.invoiceIds)) return { ...base, label: 'Open invoices voided', icon: 'card', tone: 'warn' };
  if (e.type === 'admin_action' && meta.provider) return { ...base, label: 'Webhook replayed', icon: 'refresh' };
  if (e.type === 'portal_request') {
    const kind = meta.requestType || meta.kind;
    if (kind === 'agreement_correction') return { ...base, label: 'Client asked for a correction', icon: 'alert', tone: 'warn' };
    if (PORTAL_REQUEST_LABEL[kind]) return { ...base, label: `Client message: ${PORTAL_REQUEST_LABEL[kind]}` };
  }
  return base;
}

// The short label of an event (see eventMeta).
export const eventTitle = (event, opts) => eventMeta(event, opts).label;

// Contract statuses in lower-case words, for sentences (bits.jsx
// CONTRACT_STATUS_META has the chip labels; fmt.js stays free of bits.jsx).
const STATUS_WORDS = {
  draft: 'draft',
  sent: 'awaiting signature',
  declined: 'declined',
  voided: 'voided',
  awaiting_payment: 'awaiting payment setup',
  active: 'active',
  past_due: 'past due',
  unpaid: 'unpaid',
  canceled: 'cancelled',
};
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * The sentence an event list shows for one event ({type, message,
 * fromStatus, toStatus}). Some server messages carry raw values: a billing
 * status change ("Billing status active → past_due") and date-only values
 * written as "2027-01-01" ("(2027-01-01)", "Monitoring live since
 * 2026-10-10"). Those read as "Billing status changed from active to past
 * due." and "Jan 1, 2027" (the date as written, no timezone shift). Full
 * timestamps are left alone. Everything else is the server's message, closed
 * with one period. Pure.
 */
export function eventMessage(event, opts = {}) {
  const e = event || {};
  let text = String(e.message || '');
  // Older events of a custom client say "System installed": shown as connected.
  if (isConnectedEvent(e, e.meta && typeof e.meta === 'object' ? e.meta : {}, opts)) text = text.replace(/^System installed\b/, 'System connected');
  if (e.type === 'subscription_status' && STATUS_WORDS[e.fromStatus] && STATUS_WORDS[e.toStatus]) {
    text = `Billing status changed from ${STATUS_WORDS[e.fromStatus]} to ${STATUS_WORDS[e.toStatus]}`;
  }
  text = text.replace(/\b(\d{4})-(\d{2})-(\d{2})\b(?![T:]\d)/g, (all, y, m, d) => {
    const month = MONTHS_SHORT[Number(m) - 1];
    return month && Number(d) >= 1 && Number(d) <= 31 ? `${month} ${Number(d)}, ${y}` : all;
  });
  return sentence(text);
}
