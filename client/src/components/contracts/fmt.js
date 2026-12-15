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
});

// GET /api/settings → alarm → the pricing config the screens use:
// { configured, packages: [{ key, label, desc, unitCents, taxCents, totalCents,
//   enabled }], labels: { key → label }, taxLabel, taxBps, taxRate }.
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
