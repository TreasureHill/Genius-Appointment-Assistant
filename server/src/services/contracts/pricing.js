// Monitoring prices — the single source of truth for the agreement PDF, the
// emails, the API and the Stripe catalog check (stripeClient.verifyCatalog
// refuses checkout if Stripe disagrees with these numbers).
//
// CONFIGURABLE (alarm monitoring v2): the live package list and the tax come
// from Setting.alarm (Monitoring → Settings → Packages & pricing). configure()
// replaces the live list IN PLACE, so every module that destructured
// `{ PACKAGES, PACKAGE_KEYS }` at require time keeps seeing the current list;
// prefer getPackages() / getTax() in new code. With nothing configured (empty
// Setting.alarm.packages) the list is DEFAULT_PACKAGES: the two packages on the
// Apex code sheet, 13% Ontario HST added on top.
//
// INVARIANT — contracts snapshot pricing: pricingFor(pkg) is copied onto
// AlarmContract.pricing the moment the package is chosen, and every email /
// receipt / portal page reads that snapshot. Editing a price here therefore
// never changes what an existing homeowner pays; it only affects new
// contracts, the Settings table and the Stripe catalog gate (which compares
// Stripe against the CONFIGURED values, so a price change blocks checkout
// until "Sync prices to Stripe" has run).
//
// Tax is rounded per line the same way Stripe rounds a single-line invoice, so
// what we quote is what Stripe charges:
//   Basic: 2499 + 325 = 2824  ($28.24)
//   Smart: 3299 + 429 = 3728  ($37.28)
//
// Every configure() that actually changes something bumps configVersion();
// stripeClient keys its price / catalog caches on it, so a price edit (here
// or in another process, via watchConfiguredPricing) is never served from a
// stale Stripe check.
//
// Pure (no DB, no network) except loadConfiguredPricing(), which lazily reads
// the Setting model once at boot and after a Settings save, and
// watchConfiguredPricing(), which re-runs it on a timer for multi-process
// deployments (PM2 cluster): the live list is per process otherwise.

const HST_BPS = 1300; // default tax, basis points: 1300 = 13.00%
const TAX_LABEL = 'HST';
const CURRENCY = 'cad';

const DEFAULT_PACKAGES = Object.freeze([
  Object.freeze({
    key: 'basic',
    label: 'Basic Monitoring',
    desc: 'Monitoring, no app functionality',
    unitCents: 2499,
    // Stripe Price lookup_key (scripts/stripeBootstrap.js creates it).
    lookupKey: 'genius_monitoring_basic_monthly',
    stripePriceId: '',
    enabled: true,
    features: Object.freeze([]),
  }),
  Object.freeze({
    key: 'smart',
    label: 'Smart Monitoring',
    desc: 'Monitoring + mobile app control & notifications',
    unitCents: 3299,
    lookupKey: 'genius_monitoring_smart_monthly',
    stripePriceId: '',
    enabled: true,
    features: Object.freeze([]),
  }),
]);

// Validation limits (also the Settings form's hints).
const LIMITS = Object.freeze({
  maxPackages: 12,
  keyPattern: /^[a-z][a-z0-9_]{1,23}$/, // 2..24 chars, letter first (a numeric key would re-order Object.keys)
  labelMax: 60,
  descMax: 200,
  unitMin: 100, // $1.00
  unitMax: 100000, // $1,000.00
  lookupKeyPattern: /^[A-Za-z0-9_.-]{1,200}$/, // Stripe lookup_key rules
  priceIdPattern: /^price_[A-Za-z0-9]{1,64}$/,
  featuresMax: 10,
  featureMax: 120,
  taxBpsMax: 5000,
  taxLabelMax: 20,
});

// Catalog keys may not start with this: c_<6 base36> is the key shape of a
// one-off plan made for a single client (services/contracts/offer.js).
const RESERVED_KEY_PREFIX = 'c_';

// Live state. PACKAGES / PACKAGE_KEYS are mutated in place by configure().
const PACKAGES = {};
const PACKAGE_KEYS = [];
const state = { taxBps: HST_BPS, taxLabel: TAX_LABEL, currency: CURRENCY, source: 'default', version: 0, signature: '', updatedAt: null };

const str = (v, max) => String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim().slice(0, max);
const plain = (v) => (v && typeof v.toObject === 'function' ? v.toObject() : v);

function validationError(problems) {
  const first = problems[0] || { message: 'Invalid pricing' };
  const err = new Error(first.message);
  err.code = 'validation_failed';
  err.status = 400;
  err.field = first.field;
  err.problems = problems;
  return err;
}

/**
 * Clean + validate a package list from the Settings form (pure).
 * Rules: 1..12 rows; key = lowercase slug [a-z][a-z0-9_]{1,23}, unique, not
 * starting with c_ (reserved for custom plans); label
 * required; unitCents integer 100..100000; lookupKey auto
 * 'genius_monitoring_<key>_monthly' when blank, unique; stripePriceId blank or
 * price_…; enabled defaults to true; features ≤ 10 strings; at least one
 * enabled package.
 * @returns {{ packages: Array<object>, problems: Array<{field: string, message: string}> }}
 */
function validatePackagesInput(list) {
  const problems = [];
  const packages = [];
  if (!Array.isArray(list)) return { packages, problems: [{ field: 'packages', message: 'packages must be a list' }] };
  if (!list.length) return { packages, problems: [{ field: 'packages', message: 'Add at least one package' }] };
  if (list.length > LIMITS.maxPackages) {
    return { packages, problems: [{ field: 'packages', message: `At most ${LIMITS.maxPackages} packages` }] };
  }
  const keys = new Set();
  const lookups = new Set();
  list.forEach((raw, i) => {
    const p = plain(raw);
    const f = (name) => `packages.${i}.${name}`;
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      problems.push({ field: f('key'), message: `Package ${i + 1} is not an object` });
      return;
    }
    const key = str(p.key, 40).toLowerCase();
    if (!LIMITS.keyPattern.test(key)) {
      problems.push({ field: f('key'), message: `Package ${i + 1}: key must be 2–24 lowercase letters, digits or _ and start with a letter` });
    } else if (key.startsWith(RESERVED_KEY_PREFIX)) {
      // c_… keys are the one-off plans made for a single client
      // (offer.CUSTOM_KEY_RE); a catalog plan with such a key would be read
      // as a custom plan by every offer / analytics helper.
      problems.push({ field: f('key'), message: `Package ${i + 1}: keys starting with "${RESERVED_KEY_PREFIX}" are reserved for custom plans` });
    } else if (keys.has(key)) {
      problems.push({ field: f('key'), message: `Package key "${key}" is used twice` });
    }
    keys.add(key);
    const label = str(p.label, LIMITS.labelMax);
    if (!label) problems.push({ field: f('label'), message: `Package ${i + 1} (${key || 'no key'}) needs a label` });
    const desc = str(p.desc, LIMITS.descMax);
    const unitRaw = typeof p.unitCents === 'string' ? p.unitCents.trim() : p.unitCents;
    const unitCents = unitRaw === '' || unitRaw == null ? NaN : Number(unitRaw);
    if (!Number.isInteger(unitCents) || unitCents < LIMITS.unitMin || unitCents > LIMITS.unitMax) {
      problems.push({ field: f('unitCents'), message: `${label || `Package ${i + 1}`}: monthly price must be a whole number of cents from ${LIMITS.unitMin} to ${LIMITS.unitMax}` });
    }
    let lookupKey = str(p.lookupKey, 200);
    if (!lookupKey && key) lookupKey = `genius_monitoring_${key}_monthly`;
    if (lookupKey && !LIMITS.lookupKeyPattern.test(lookupKey)) {
      problems.push({ field: f('lookupKey'), message: `${label || key}: Stripe lookup key may only contain letters, digits, _ . -` });
    } else if (lookupKey && lookups.has(lookupKey)) {
      problems.push({ field: f('lookupKey'), message: `Stripe lookup key "${lookupKey}" is used twice` });
    }
    if (lookupKey) lookups.add(lookupKey);
    const stripePriceId = str(p.stripePriceId, 80);
    if (stripePriceId && !LIMITS.priceIdPattern.test(stripePriceId)) {
      problems.push({ field: f('stripePriceId'), message: `${label || key}: Stripe price id must look like price_…` });
    }
    const enabled = p.enabled == null ? true : p.enabled === true || p.enabled === 'true' || p.enabled === 1;
    let features = [];
    if (p.features != null) {
      if (!Array.isArray(p.features)) {
        problems.push({ field: f('features'), message: `${label || key}: features must be a list of short lines` });
      } else {
        features = p.features.map((x) => str(x, LIMITS.featureMax)).filter(Boolean);
        if (features.length > LIMITS.featuresMax) {
          problems.push({ field: f('features'), message: `${label || key}: at most ${LIMITS.featuresMax} features` });
        }
      }
    }
    packages.push({ key, label, desc, unitCents, lookupKey, stripePriceId, enabled, features });
  });
  if (!problems.length && !packages.some((p) => p.enabled)) {
    problems.push({ field: 'packages', message: 'At least one package must be enabled' });
  }
  return { packages, problems };
}

/** Tax fields from the Settings form (pure). null/undefined = keep the default. */
function validateTaxInput({ taxBps, taxLabel } = {}) {
  const problems = [];
  let bps = HST_BPS;
  let label = TAX_LABEL;
  if (taxBps != null && taxBps !== '') {
    const n = Number(taxBps);
    if (!Number.isInteger(n) || n < 0 || n > LIMITS.taxBpsMax) {
      problems.push({ field: 'taxBps', message: `Tax rate must be a whole number of basis points from 0 to ${LIMITS.taxBpsMax} (1300 = 13%)` });
    } else bps = n;
  }
  if (taxLabel != null) {
    label = str(taxLabel, LIMITS.taxLabelMax);
    if (!label) problems.push({ field: 'taxLabel', message: 'Tax label is required (e.g. HST)' });
  }
  return { taxBps: bps, taxLabel: label, problems };
}

/** validatePackagesInput + validateTaxInput for PATCH /api/settings/alarm/packages. */
function validatePricingInput({ packages, taxBps, taxLabel } = {}) {
  const p = validatePackagesInput(packages);
  const t = validateTaxInput({ taxBps, taxLabel });
  return { packages: p.packages, taxBps: t.taxBps, taxLabel: t.taxLabel, problems: [...p.problems, ...t.problems] };
}

/**
 * Pure: which configured packages the agreement's signing form cannot offer.
 * `signableKeys` = the package keys the DocuSign radio group and the PDF
 * anchors know (signers.ANCHORS; null = any key, once the signing flow builds
 * them from the configured list). While the group is static, the ENABLED
 * packages must be exactly those keys: a missing / disabled one leaves a
 * required radio without its anchor (every remote send fails with
 * anchor_missing), an extra one is printed without a radio (nobody can choose
 * it). Disabled extra packages (kept for old contracts) are fine.
 * @param {Array<{key: string, label?: string, enabled?: boolean}>} packages
 * @param {string[]|null} signableKeys
 * @returns {Array<{field: string, message: string}>}
 */
function packageSigningProblems(packages, signableKeys) {
  if (!Array.isArray(signableKeys)) return [];
  const problems = [];
  const list = (Array.isArray(packages) ? packages : []).map(plain).filter((p) => p && typeof p === 'object');
  const signable = new Set(signableKeys);
  const offered = signableKeys.map((k) => `"${k}"`).join(' and ');
  list.forEach((p, i) => {
    if (p.enabled !== false && !signable.has(p.key)) {
      problems.push({
        field: `packages.${i}.enabled`,
        message: `"${p.label || p.key}" cannot be offered yet: the agreement's signing form only offers ${offered}. Keep it disabled until the signing flow supports custom packages.`,
      });
    }
  });
  for (const key of signableKeys) {
    const i = list.findIndex((p) => p.key === key);
    if (i < 0) {
      problems.push({ field: 'packages', message: `The "${key}" package must stay in the list and enabled: the agreement's signing form always offers it.` });
    } else if (list[i].enabled === false) {
      problems.push({
        field: `packages.${i}.enabled`,
        message: `"${list[i].label || key}" must stay enabled: the agreement's signing form always offers it (disabling it would break every remote send).`,
      });
    }
  }
  return problems;
}

/**
 * Replace the live price list + tax. Mutates PACKAGES / PACKAGE_KEYS in place.
 * Empty / missing `packages` = DEFAULT_PACKAGES; missing tax fields = defaults.
 * Throws err.code='validation_failed' (with .problems) on bad input — callers
 * validate first (the route) or catch (loadConfiguredPricing).
 */
function configure({ packages, taxBps, taxLabel, currency } = {}) {
  const fromSettings = Array.isArray(packages) && packages.length > 0;
  const v = validatePackagesInput(fromSettings ? packages : DEFAULT_PACKAGES);
  const t = validateTaxInput({ taxBps, taxLabel });
  const problems = [...v.problems, ...t.problems];
  const cur = str(currency, 10).toLowerCase() || CURRENCY;
  if (!/^[a-z]{3}$/.test(cur)) problems.push({ field: 'currency', message: 'Currency must be a 3-letter ISO code' });
  if (problems.length) throw validationError(problems);

  for (const k of Object.keys(PACKAGES)) delete PACKAGES[k];
  PACKAGE_KEYS.splice(0, PACKAGE_KEYS.length);
  for (const p of v.packages) {
    PACKAGES[p.key] = Object.freeze({ ...p, features: Object.freeze([...p.features]) });
    PACKAGE_KEYS.push(p.key);
  }
  state.taxBps = t.taxBps;
  state.taxLabel = t.taxLabel;
  state.currency = cur;
  state.source = fromSettings ? 'settings' : 'default';
  // Only a real change invalidates the Stripe caches (the watcher re-runs this every minute).
  const signature = JSON.stringify({ packages: v.packages, taxBps: t.taxBps, taxLabel: t.taxLabel, currency: cur });
  if (signature !== state.signature) {
    state.signature = signature;
    state.version += 1;
    state.updatedAt = new Date();
  }
  return getConfig();
}

/** configure() from a Setting document / lean object (its .alarm group). */
function configureFromSetting(setting) {
  const a = plain(setting && setting.alarm) || {};
  return configure({ packages: plain(a.packages), taxBps: a.taxBps, taxLabel: a.taxLabel, currency: a.currency });
}

/** Back to DEFAULT_PACKAGES + 13% HST (tests, and the "reset" path). */
function resetToDefaults() {
  return configure({});
}

/**
 * Boot hook (index.js main(), after migrations; also after PATCH
 * /settings/alarm/packages): read Setting.alarm and configure(). Never throws
 * — a missing / unreadable setting leaves the defaults in place with a warning.
 * @returns {Promise<void>}
 */
async function loadConfiguredPricing() {
  try {
    const Setting = require('../../models/Setting'); // lazy: pricing stays pure for tests
    const s = await Setting.findOne({ key: 'singleton' }).select('alarm.packages alarm.taxBps alarm.taxLabel alarm.currency').lean();
    configureFromSetting(s || {});
  } catch (err) {
    console.warn('[pricing] could not load the configured packages, keeping the current list:', err.message);
  }
}

let watcher = null;
const WATCH_MIN_MS = 10;

/**
 * Re-run loadConfiguredPricing() every `intervalMs` (default 60 s) so a price
 * edit saved by ANOTHER process (PM2 cluster mode, a second instance) reaches
 * this one without a restart. Optional: a single-process deployment needs no
 * watcher (the Settings route reconfigures its own process on save).
 * Idempotent (replaces a running watcher); the timer never keeps the process
 * alive. Returns the stop function.
 */
function watchConfiguredPricing({ intervalMs = 60 * 1000 } = {}) {
  stopWatchingConfiguredPricing();
  const ms = Math.max(WATCH_MIN_MS, Number(intervalMs) || 60 * 1000);
  watcher = setInterval(() => {
    loadConfiguredPricing(); // never rejects
  }, ms);
  if (typeof watcher.unref === 'function') watcher.unref();
  return stopWatchingConfiguredPricing;
}

function stopWatchingConfiguredPricing() {
  if (watcher) clearInterval(watcher);
  watcher = null;
}

/**
 * Monotonic counter, +1 on every configure() that changed a package, the tax
 * or the currency (not on a no-op reload). Caches derived from the price list
 * (stripeClient) store it and treat a different value as stale.
 */
function configVersion() {
  return state.version;
}

/** Snapshot of the live configuration (copies; safe to send to the UI). */
function getConfig() {
  return {
    packages: getPackages(),
    taxBps: state.taxBps,
    taxLabel: state.taxLabel,
    currency: state.currency,
    source: state.source,
    version: state.version,
    updatedAt: state.updatedAt,
  };
}

/**
 * Configured packages in display order (copies).
 * @param {{includeDisabled?: boolean}} [opts] default: every package
 */
function getPackages({ includeDisabled = true } = {}) {
  return PACKAGE_KEYS.map((k) => ({ ...PACKAGES[k], features: [...PACKAGES[k].features] })).filter((p) => includeDisabled || p.enabled);
}

/** One configured package (copy) or null. */
function getPackage(key) {
  return isValidPackage(key) ? { ...PACKAGES[key], features: [...PACKAGES[key].features] } : null;
}

/** @returns {{taxBps: number, taxLabel: string}} the configured tax */
function getTax() {
  return { taxBps: state.taxBps, taxLabel: state.taxLabel };
}

function getCurrency() {
  return state.currency;
}

// Any configured key, enabled or not: existing contracts keep validating after
// a package is switched off (disable, never delete, a package in use).
function isValidPackage(pkg) {
  return typeof pkg === 'string' && Object.prototype.hasOwnProperty.call(PACKAGES, pkg);
}

// Offered to new contracts.
function isPackageEnabled(pkg) {
  return isValidPackage(pkg) && PACKAGES[pkg].enabled === true;
}

// Tax on a pre-tax amount at the configured rate (or `bps`), rounded half-up
// to the cent.
function taxFor(unitCents, bps = state.taxBps) {
  return Math.round((Number(unitCents) * bps) / 10000);
}

// "13%" / "13.5%" for the configured (or given) basis points.
function formatTaxRate(bps = state.taxBps) {
  const pct = Number(bps) / 100;
  return `${Number.isInteger(pct) ? pct : pct.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')}%`;
}

function invalidPackage(pkg) {
  const err = new Error(`Unknown monitoring package "${pkg}"`);
  err.code = 'invalid_package';
  err.status = 400;
  return err;
}

// Full price breakdown for a package at today's configured prices. Throws
// err.code='invalid_package'. (Existing contracts use their stored snapshot.)
function quote(pkg) {
  if (!isValidPackage(pkg)) throw invalidPackage(pkg);
  const p = PACKAGES[pkg];
  const taxCents = taxFor(p.unitCents);
  return {
    package: p.key,
    label: p.label,
    desc: p.desc,
    unitCents: p.unitCents,
    taxBps: state.taxBps,
    taxLabel: state.taxLabel,
    taxCents,
    totalCents: p.unitCents + taxCents,
    currency: state.currency,
    enabled: p.enabled,
  };
}

// A frozen price-table row (AlarmContract.priceTable, written by
// agreementPdf when the agreement is rendered) for `pkg`, or null. Only a row
// with a usable unit price counts; `table` may be anything (legacy contracts
// have none).
function priceTableRow(table, pkg) {
  if (!Array.isArray(table) || typeof pkg !== 'string') return null;
  const row = table.map(plain).find((r) => r && r.package === pkg);
  return row && Number.isInteger(Number(row.unitCents)) && Number(row.unitCents) > 0 ? row : null;
}

// The money part of the `pricing` subdocument stored on AlarmContract once the
// package is known (the snapshot — see the header), at today's configured
// price. Kept to these five fields (the Settings track's tests pin the
// shape); what the completion tail actually stores is snapshotFor() below.
function pricingFor(pkg) {
  const q = quote(pkg);
  return {
    unitCents: q.unitCents,
    taxBps: q.taxBps,
    taxCents: q.taxCents,
    totalCents: q.totalCents,
    currency: q.currency,
  };
}

/**
 * The full `pricing` snapshot for a contract whose package is now known:
 * pricingFor() plus `label` / `taxLabel`, so receipts, the portal and the
 * lists never have to look the package up again (and keep the right words
 * after a package is renamed). With `priceTable` (the contract's frozen table,
 * AlarmContract.priceTable) the numbers are the ROW PRINTED ON THE AGREEMENT
 * the homeowner signed, whatever the catalog says today; without a matching
 * row (legacy contracts) they are today's configured price.
 * @param {string} pkg
 * @param {{priceTable?: Array<object>|null}} [opts]
 * @returns {{unitCents: number, taxBps: number, taxCents: number, totalCents: number, currency: string, label: string, taxLabel: string}}
 * @throws invalid_package (no row and the package is not configured)
 */
function snapshotFor(pkg, { priceTable = null } = {}) {
  const row = priceTableRow(priceTable, pkg);
  if (row) {
    const unitCents = Number(row.unitCents);
    const taxBps = Number.isInteger(Number(row.taxBps)) ? Number(row.taxBps) : state.taxBps;
    const taxCents = Number.isInteger(Number(row.taxCents)) ? Number(row.taxCents) : taxFor(unitCents, taxBps);
    const totalCents = Number.isInteger(Number(row.totalCents)) ? Number(row.totalCents) : unitCents + taxCents;
    return {
      unitCents,
      taxBps,
      taxCents,
      totalCents,
      currency: str(row.currency, 10).toLowerCase() || state.currency,
      label: str(row.label, LIMITS.labelMax) || (isValidPackage(pkg) ? PACKAGES[pkg].label : String(pkg)),
      taxLabel: str(row.taxLabel, LIMITS.taxLabelMax) || state.taxLabel,
    };
  }
  const q = quote(pkg);
  return { ...pricingFor(pkg), label: q.label, taxLabel: q.taxLabel };
}

/**
 * Display labels for a stored contract (pure): the snapshot's own label /
 * taxLabel, else the configured package / tax (legacy snapshots), else the key.
 * @param {{package?: string, pricing?: {label?: string, taxLabel?: string}}} contract
 * @returns {{packageLabel: string, taxLabel: string}}
 */
function labelsFor(contract) {
  const c = plain(contract) || {};
  const snap = plain(c.pricing) || {};
  const pkg = isValidPackage(c.package) ? PACKAGES[c.package] : null;
  return {
    packageLabel: str(snap.label, LIMITS.labelMax) || (pkg ? pkg.label : c.package ? String(c.package) : ''),
    taxLabel: str(snap.taxLabel, LIMITS.taxLabelMax) || state.taxLabel,
  };
}

// The packages a homeowner can choose today, in display order (agreement
// price table, send dialog, portal, API). Disabled ones only on request.
function allQuotes({ includeDisabled = false } = {}) {
  return PACKAGE_KEYS.filter((k) => includeDisabled || PACKAGES[k].enabled).map(quote);
}

const formatters = new Map();
function formatterFor(currency) {
  const cur = String(currency || CURRENCY).toUpperCase();
  if (!formatters.has(cur)) {
    try {
      formatters.set(cur, new Intl.NumberFormat('en-CA', { style: 'currency', currency: cur }));
    } catch {
      formatters.set(cur, new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD' }));
    }
  }
  return formatters.get(cur);
}

// 2824 → "$28.24" (in the configured currency; CAD prints as "$"). Blank for
// null / non-numbers so templates can print it unguarded.
function fmtCad(cents) {
  if (cents == null || cents === '' || !Number.isFinite(Number(cents))) return '';
  return formatterFor(state.currency).format(Number(cents) / 100);
}

// "Smart Monitoring – $32.99/month + 13% HST ($4.29) = $37.28/month"
function describeQuote(pkg) {
  const q = quote(pkg);
  return `${q.label} – ${fmtCad(q.unitCents)}/month + ${formatTaxRate(q.taxBps)} ${q.taxLabel} (${fmtCad(q.taxCents)}) = ${fmtCad(
    q.totalCents
  )}/month`;
}

// Start with the defaults so the module is usable before any Setting is read.
configure({});

module.exports = {
  HST_BPS,
  TAX_LABEL,
  CURRENCY,
  DEFAULT_PACKAGES,
  LIMITS,
  RESERVED_KEY_PREFIX,
  PACKAGES,
  PACKAGE_KEYS,
  configure,
  configureFromSetting,
  resetToDefaults,
  loadConfiguredPricing,
  watchConfiguredPricing,
  stopWatchingConfiguredPricing,
  configVersion,
  getConfig,
  getPackages,
  getPackage,
  getTax,
  getCurrency,
  validatePackagesInput,
  validateTaxInput,
  validatePricingInput,
  packageSigningProblems,
  isValidPackage,
  isPackageEnabled,
  taxFor,
  formatTaxRate,
  quote,
  pricingFor,
  snapshotFor,
  priceTableRow,
  labelsFor,
  allQuotes,
  fmtCad,
  describeQuote,
};
