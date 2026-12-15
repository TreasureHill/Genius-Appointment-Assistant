const env = require('../../config/env');
const { contractError } = require('./errors');
const pricing = require('./pricing');

// Stripe SDK wrapper: one lazy client with the pinned API version, price
// resolution by lookup_key, and the catalog gate that refuses checkout if
// Stripe's prices / tax rate disagree with the CONFIGURED prices
// (pricing.getPackages() / getTax(), i.e. Setting.alarm → pricing.configure).
// A price edit in Settings therefore blocks checkout until "Sync prices to
// Stripe" (scripts/stripeBootstrap.syncCatalog) has created the new price.
//
// Price precedence per package: STRIPE_PRICE_BASIC / STRIPE_PRICE_SMART (env,
// keys basic/smart only) → the package's stripePriceId from Settings (written
// by the sync) → active price with the package's lookup_key.
// Disabled packages are still resolved (an unpaid contract may hold one) but a
// missing price for them is a note, not a gate failure; a present one must
// still match (never charge a wrong amount). Checkout for ONE contract calls
// assertCatalog({ package }) so a disabled package without a price gets a clear
// stripe_catalog_mismatch instead of an undefined price id sent to Stripe.
// Both caches remember pricing.configVersion(): a price edit here or in another
// process (pricing.watchConfiguredPricing) makes them stale at once.
//
// Owner: Stripe track (tests: contractStripe.test.js). `stripe()`,
// `expectedLivemode()` and `dashboardUrl()` were shipped by the foundation.

let client = null;

/**
 * Lazy Stripe client, or null when STRIPE_SECRET_KEY is blank. Callers that
 * need it should use requireStripe().
 * @returns {import('stripe').Stripe|null}
 */
function stripe() {
  // `client` is only ever set while configured (or by _setClientForTests).
  if (client) return client;
  if (!env.stripe.configured) return null;
  {
    const Stripe = require('stripe');
    // Pinned API version (STRIPE_API_VERSION, else the SDK's own — env.js
    // fills it in). It must match the webhook endpoint's version so event
    // payloads have the shape the basil helpers below expect.
    client = new Stripe(env.stripe.secretKey, {
      apiVersion: env.stripe.apiVersion || undefined,
      maxNetworkRetries: 2,
      appInfo: { name: 'genius-appointment-assistant' },
    });
  }
  return client;
}

/** stripe() or throw contractError('not_configured'). */
function requireStripe() {
  const s = stripe();
  if (!s) throw contractError('not_configured', 'Stripe is not configured');
  return s;
}

/** true (live key) / false (test key) / null (not configured). Webhook livemode guard. */
function expectedLivemode() {
  if (env.stripe.mode === 'live') return true;
  if (env.stripe.mode === 'test') return false;
  return null;
}

/** "https://dashboard.stripe.com/test/customers/cus_…" for admin links. */
function dashboardUrl(path = '') {
  const base = env.stripe.mode === 'live' ? 'https://dashboard.stripe.com' : 'https://dashboard.stripe.com/test';
  return `${base}/${String(path).replace(/^\/+/, '')}`;
}

// ---------------------------------------------------------------------------
// Catalog: prices + the HST tax rate
// ---------------------------------------------------------------------------

// Prices barely ever change, but a wrong one means charging the wrong amount,
// so both caches are short. A failed catalog check is cached for a minute
// only, so fixing Stripe and clicking Settings → Stripe → Test (force) or just
// retrying a minute later unblocks checkout.
const PRICE_TTL_MS = 10 * 60 * 1000;
const CATALOG_OK_TTL_MS = 10 * 60 * 1000;
const CATALOG_FAIL_TTL_MS = 60 * 1000;
// Price tax_behavior is write-once in Stripe and only matters for Stripe Tax.
// We charge HST through a manual TaxRate (whose `inclusive` flag decides), so
// a price created by hand before the bootstrap ('unspecified') is fine.
const OK_TAX_BEHAVIORS = ['exclusive', 'unspecified', null, undefined];

let priceCache = null; // { at, prices, notes, version }
let catalogCache = null; // { at, result, version }

// A cache entry is usable while it is younger than `ttl` and the price list
// has not been reconfigured since it was computed.
const cacheFresh = (entry, ttl) => Boolean(entry && entry.version === pricing.configVersion() && Date.now() - entry.at < ttl);

const isMissingResource = (err) =>
  Boolean(err && (err.code === 'resource_missing' || err.statusCode === 404));

// Env price-id overrides only exist for the two original packages.
function envPriceOverride(key) {
  if (key === 'basic') return env.stripe.priceBasic || '';
  if (key === 'smart') return env.stripe.priceSmart || '';
  return '';
}

/**
 * Resolve the monthly price of every configured package (env id override →
 * Settings stripePriceId → prices.list({lookup_keys})). Cached for the process
 * (~10 min); pass force to refresh. The map is keyed by package key.
 * @param {{force?: boolean}} [opts]
 * @returns {Promise<Record<string, import('stripe').Stripe.Price>>}
 * @throws not_configured | stripe_catalog_mismatch (an ENABLED package has no price)
 */
async function resolvePrices({ force = false } = {}) {
  const s = requireStripe();
  if (!force && cacheFresh(priceCache, PRICE_TTL_MS)) return priceCache.prices;
  const version = pricing.configVersion();
  const packages = pricing.getPackages();
  const prices = {};
  const problems = [];
  const notes = [];
  const byLookup = [];
  for (const pkg of packages) {
    const override = envPriceOverride(pkg.key);
    if (override) {
      try {
        prices[pkg.key] = await s.prices.retrieve(override);
        continue;
      } catch (err) {
        if (!isMissingResource(err)) throw err;
        const msg = `${pkg.label}: price ${override} (STRIPE_PRICE_${pkg.key.toUpperCase()}) does not exist in this Stripe account/mode`;
        // A stale override for a package nobody can newly buy must not block
        // every checkout: note it and fall back to the Settings id / lookup_key.
        if (pkg.enabled) {
          problems.push(msg);
          continue;
        }
        notes.push(`${msg}; used the Settings price id / lookup_key ${pkg.lookupKey} instead`);
      }
    }
    if (pkg.stripePriceId) {
      try {
        prices[pkg.key] = await s.prices.retrieve(pkg.stripePriceId);
        continue;
      } catch (err) {
        if (!isMissingResource(err)) throw err;
        // Stale id in Settings (price deleted / other mode): fall back to the lookup key.
        notes.push(`${pkg.label}: price ${pkg.stripePriceId} from Settings does not exist in this Stripe account/mode; used lookup_key ${pkg.lookupKey}`);
      }
    }
    byLookup.push(pkg);
  }
  if (byLookup.length) {
    const list = await s.prices.list({ lookup_keys: byLookup.map((p) => p.lookupKey), active: true, limit: Math.max(10, byLookup.length) });
    for (const pkg of byLookup) {
      const found = (list.data || []).find((p) => p.lookup_key === pkg.lookupKey);
      if (found) prices[pkg.key] = found;
      else if (pkg.enabled) problems.push(`${pkg.label}: no active price with lookup_key ${pkg.lookupKey} (run Sync prices to Stripe)`);
      else notes.push(`${pkg.label} (disabled): no active price with lookup_key ${pkg.lookupKey}`);
    }
  }
  if (problems.length) throw contractError('stripe_catalog_mismatch', problems.join('; '), { problems, notes });
  priceCache = { at: Date.now(), prices, notes, version };
  return prices;
}

/**
 * Pure: everything wrong with the catalog compared with the configured prices.
 * `packages` / `tax` default to the live configuration (pricing.getPackages()
 * / getTax()); pass them explicitly for a fully pure check.
 * @param {{prices: Record<string, object>, taxRate?: object|null, taxRateId?: string, mode?: string, packages?: Array<object>, tax?: {taxBps: number, taxLabel: string}}} a
 * @returns {string[]} empty when the catalog matches
 */
function catalogProblems({ prices = {}, taxRate = null, taxRateId = '', mode = '', packages = pricing.getPackages(), tax = pricing.getTax() }) {
  const problems = [];
  const live = mode === 'live' ? true : mode === 'test' ? false : null;
  const currency = pricing.getCurrency();
  for (const pkg of packages) {
    const p = prices[pkg.key];
    if (!p) {
      // Nobody can newly buy a disabled package, so its missing price is not a gate failure.
      if (pkg.enabled !== false) problems.push(`${pkg.label}: price not found`);
      continue;
    }
    const name = `${pkg.label} (${p.id})`;
    if (!p.active) problems.push(`${name}: price is archived`);
    if (p.unit_amount !== pkg.unitCents) problems.push(`${name}: amount is ${p.unit_amount} cents, expected ${pkg.unitCents}`);
    if (String(p.currency || '').toLowerCase() !== currency) problems.push(`${name}: currency is ${p.currency}, expected ${currency}`);
    const r = p.recurring || {};
    if (p.type && p.type !== 'recurring') problems.push(`${name}: not a recurring price`);
    if (r.interval !== 'month' || Number(r.interval_count || 1) !== 1) {
      problems.push(`${name}: billing interval is ${r.interval_count || 1} ${r.interval || 'none'}, expected 1 month`);
    }
    if (r.usage_type && r.usage_type !== 'licensed') problems.push(`${name}: metered prices are not supported`);
    if (!OK_TAX_BEHAVIORS.includes(p.tax_behavior)) {
      problems.push(`${name}: tax_behavior is ${p.tax_behavior}, expected exclusive (${tax.taxLabel} is added on top)`);
    }
    if (live !== null && typeof p.livemode === 'boolean' && p.livemode !== live) {
      problems.push(`${name}: belongs to ${p.livemode ? 'live' : 'test'} mode but the key is ${mode}`);
    }
  }
  const expectedPct = tax.taxBps / 100;
  if (!taxRateId) {
    problems.push('STRIPE_TAX_RATE_ID is not set (run Sync prices to Stripe, then set it in .env)');
  } else if (!taxRate) {
    problems.push(`Tax rate ${taxRateId} does not exist in this Stripe account/mode`);
  } else {
    // The real gate: the configured rate added on top, and still usable.
    if (Number(taxRate.percentage) !== expectedPct) problems.push(`Tax rate ${taxRateId}: ${taxRate.percentage}%, expected ${expectedPct}%`);
    if (taxRate.inclusive) problems.push(`Tax rate ${taxRateId}: is inclusive, expected exclusive (added on top)`);
    if (!taxRate.active) problems.push(`Tax rate ${taxRateId}: is archived`);
    if (live !== null && typeof taxRate.livemode === 'boolean' && taxRate.livemode !== live) {
      problems.push(`Tax rate ${taxRateId}: belongs to ${taxRate.livemode ? 'live' : 'test'} mode but the key is ${mode}`);
    }
  }
  return problems;
}

/**
 * Compare Stripe's catalog with the configured prices: each enabled package's
 * price unit_amount, currency, recurring month, active, tax_behavior in
 * ['exclusive','unspecified']; tax rate STRIPE_TAX_RATE_ID percentage =
 * configured taxBps / 100, inclusive false, active; key livemode vs mode.
 * Cached ~10 min (1 min after a failure).
 * @param {{force?: boolean}} [opts]
 * @returns {Promise<{ok: boolean, problems: string[], notes: string[], prices?: Record<string, string>, taxRateId?: string}>}
 *          `prices` (package key → price id) only when every ENABLED package
 *          resolved. Never throws for a mismatch (ok:false + problems); throws not_configured.
 */
async function verifyCatalog({ force = false } = {}) {
  const s = requireStripe();
  if (!force && catalogCache && cacheFresh(catalogCache, catalogCache.result.ok ? CATALOG_OK_TTL_MS : CATALOG_FAIL_TTL_MS)) {
    return catalogCache.result;
  }
  const version = pricing.configVersion();
  let prices = {};
  const problems = [];
  const notes = [];
  try {
    prices = await resolvePrices({ force });
    notes.push(...((priceCache && priceCache.notes) || []));
  } catch (err) {
    if (err.code !== 'stripe_catalog_mismatch') throw err;
    problems.push(...(err.problems || [err.message]));
    notes.push(...(err.notes || []));
  }
  const taxRateId = env.stripe.taxRateId;
  let taxRate = null;
  if (taxRateId) {
    try {
      taxRate = await s.taxRates.retrieve(taxRateId);
    } catch (err) {
      if (!isMissingResource(err)) throw err;
    }
  }
  // Missing prices were already reported by resolvePrices; only check the ones we have.
  const found = catalogProblems({ prices, taxRate, taxRateId, mode: env.stripe.mode }).filter(
    (p) => !/: price not found$/.test(p)
  );
  problems.push(...found);
  const result = { ok: problems.length === 0, problems, notes };
  const packages = pricing.getPackages();
  if (packages.filter((p) => p.enabled).every((p) => prices[p.key])) {
    result.prices = {};
    for (const p of packages) if (prices[p.key]) result.prices[p.key] = prices[p.key].id;
  }
  if (taxRateId) result.taxRateId = taxRateId;
  catalogCache = { at: Date.now(), result, version };
  return result;
}

/**
 * verifyCatalog() or throw contractError('stripe_catalog_mismatch', …, {problems}).
 * With `package` (the contract's key) the price for THAT package must have
 * resolved too — the gate only requires the enabled ones, and a contract may
 * still be awaiting payment on a package that was disabled after signing.
 * @param {{package?: string}} [opts]
 * @returns {Promise<{prices: Record<string, string>, taxRateId: string}>} package key → price id
 */
async function assertCatalog({ package: pkgKey } = {}) {
  const r = await verifyCatalog();
  if (!r.ok || !r.prices || !r.taxRateId) {
    const problems = r.problems.length ? r.problems : ['Stripe catalog is incomplete'];
    throw contractError('stripe_catalog_mismatch', 'Online payment is temporarily unavailable (Stripe catalog check failed)', {
      problems,
    });
  }
  if (pkgKey != null && !r.prices[pkgKey]) {
    const known = pricing.getPackage(pkgKey);
    const label = (known && known.label) || String(pkgKey);
    const problem = known
      ? `${label}: Stripe has no active price for this package (it is disabled). Re-enable it under Settings → Packages and run "Sync prices to Stripe", or enter its Stripe price id, then retry.`
      : `${label}: this package is no longer configured; add it back under Settings → Packages (disabled is fine) and run "Sync prices to Stripe".`;
    throw contractError('stripe_catalog_mismatch', 'Online payment is temporarily unavailable for this package', { problems: [problem] });
  }
  return { prices: r.prices, taxRateId: r.taxRateId };
}

// Stripe error text is shown in Settings. Stripe already masks keys in its
// messages, but scrub anything key-shaped anyway.
function safeStripeMessage(err) {
  if (err && err.type === 'StripeAuthenticationError') return 'Stripe rejected the API key (check STRIPE_SECRET_KEY)';
  if (err && err.type === 'StripePermissionError') return 'The Stripe key lacks permission for prices / tax rates';
  if (err && err.type === 'StripeConnectionError') return 'Could not reach Stripe';
  return String((err && err.message) || 'Stripe request failed').replace(/\b(sk|rk|pk|whsec)_[A-Za-z0-9_*]+/g, '[redacted]');
}

/**
 * Health for Settings → Stripe → Test. Never throws.
 * @returns {Promise<{ok: boolean, message: string, mode: 'test'|'live'|'', catalogOk: boolean, problems: string[]}>}
 */
async function verifyStripe() {
  if (!env.stripe.configured) return { ok: false, message: 'Stripe not configured', mode: '', catalogOk: false, problems: [] };
  const mode = env.stripe.mode;
  try {
    // A forced catalog check is also the auth check: it lists prices and
    // retrieves the tax rate with the key.
    const r = await verifyCatalog({ force: true });
    const notes = [...(r.notes || [])];
    if (!env.stripe.webhookSecret) notes.push('STRIPE_WEBHOOK_SECRET is not set');
    if (r.ok) {
      return {
        ok: true,
        message: `Connected (${mode || 'unknown'} mode); catalog matches${notes.length ? `; ${notes.join('; ')}` : ''}`,
        mode,
        catalogOk: true,
        problems: [],
      };
    }
    return {
      ok: false,
      message: `Connected (${mode || 'unknown'} mode) but the catalog does not match: ${r.problems.join('; ')}`,
      mode,
      catalogOk: false,
      problems: r.problems,
    };
  } catch (err) {
    return { ok: false, message: safeStripeMessage(err), mode, catalogOk: false, problems: [] };
  }
}

/** Drop the price + catalog caches (after a Settings price edit or a Stripe sync). */
function invalidateCatalogCache() {
  priceCache = null;
  catalogCache = null;
}

// Tests only: inject a fake client (or null to go back to the real one) and
// drop the caches.
function _setClientForTests(fake) {
  client = fake || null;
  invalidateCatalogCache();
}

module.exports = {
  OK_TAX_BEHAVIORS,
  stripe,
  requireStripe,
  expectedLivemode,
  dashboardUrl,
  resolvePrices,
  verifyCatalog,
  assertCatalog,
  verifyStripe,
  catalogProblems,
  safeStripeMessage,
  invalidateCatalogCache,
  _setClientForTests,
};
