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
// still match (never charge a wrong amount).
//
// Checkout for ONE contract (docs/clients-portal-design.md §2.3) checks only
// what that checkout uses: requireTaxRate() always, requirePrice(key) when it
// charges the catalog price id. An unsynced or disabled plan therefore blocks
// its own catalog-priced checkouts and nothing else. Custom plans (c_ keys),
// plans no longer in Settings and signed amounts that differ from the catalog
// are charged as an inline price_data on a product: the catalog plan's own
// product when its price resolves, else the shared "Alarm monitoring — custom
// plan" product (ensureCustomProduct, one per Stripe mode, id kept in
// Setting.alarm.stripe.customProduct). verifyCatalog / assertCatalog remain the
// whole-catalog health check for Settings and the boot log.
// checkWebhookEndpoint compares the Stripe webhook endpoint for our URL with
// the events the app handles (Settings → Stripe → Test connection).
// The caches remember pricing.configVersion(): a price edit here or in another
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

let priceCache = null; // { at, prices, notes, problems, version }
let catalogCache = null; // { at, result, version }
let taxCache = null; // { at, result: {taxRateId, problems}, version }
let customProductCache = null; // { at, key, mode, id }

// The shared Stripe product custom plans hang off (§2.3). Customer-visible on
// invoices, so it names the service, not the company.
const CUSTOM_PRODUCT_NAME = 'Alarm monitoring — custom plan';
const CUSTOM_PRODUCT_MARKER = 'alarm_custom_plan_v1';
const CUSTOM_PRODUCT_TTL_MS = 10 * 60 * 1000;

// Models are reached lazily (and swappable in tests): this module is loaded by
// scripts that never touch Mongo.
const deps = {
  Setting: () => require('../../models/Setting'),
};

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

// Every configured package's price as far as it resolves, with the problems
// (an ENABLED package without a price) and notes, cached either way: a
// failure for one plan must not stop the others from resolving.
async function resolveAll({ force = false } = {}) {
  const s = requireStripe();
  if (!force && priceCache && cacheFresh(priceCache, priceCache.problems.length ? CATALOG_FAIL_TTL_MS : PRICE_TTL_MS)) {
    return priceCache;
  }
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
  priceCache = { at: Date.now(), prices, notes, problems, version };
  return priceCache;
}

/**
 * Resolve the monthly price of every configured package (env id override →
 * Settings stripePriceId → prices.list({lookup_keys})). Cached for the process
 * (~10 min, 1 min after a failure); pass force to refresh. The map is keyed by
 * package key.
 * @param {{force?: boolean}} [opts]
 * @returns {Promise<Record<string, import('stripe').Stripe.Price>>}
 * @throws not_configured | stripe_catalog_mismatch (an ENABLED package has no price)
 */
async function resolvePrices({ force = false } = {}) {
  const r = await resolveAll({ force });
  if (r.problems.length) {
    throw contractError('stripe_catalog_mismatch', r.problems.join('; '), { problems: [...r.problems], notes: [...r.notes] });
  }
  return r.prices;
}

/**
 * Pure: what is wrong with one package's Stripe price compared with the
 * configured package (amount, currency, monthly, active, tax_behavior, mode).
 * @param {object} pkg configured package {key, label, unitCents}
 * @param {object} p Stripe price
 * @param {{mode?: string, currency?: string, tax?: {taxLabel: string}}} [opts]
 * @returns {string[]}
 */
function priceProblems(pkg, p, { mode = '', currency = pricing.getCurrency(), tax = pricing.getTax() } = {}) {
  const problems = [];
  const live = mode === 'live' ? true : mode === 'test' ? false : null;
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
  return problems;
}

/**
 * Pure: what is wrong with the Stripe tax rate (STRIPE_TAX_RATE_ID) compared
 * with the configured tax: set, found, the configured percentage, exclusive,
 * active, same mode as the key. The one check every checkout needs.
 * @param {{taxRate?: object|null, taxRateId?: string, mode?: string, tax?: {taxBps: number}}} a
 * @returns {string[]}
 */
function taxRateProblems({ taxRate = null, taxRateId = '', mode = '', tax = pricing.getTax() } = {}) {
  const problems = [];
  const live = mode === 'live' ? true : mode === 'test' ? false : null;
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
 * Pure: everything wrong with the catalog compared with the configured prices.
 * `packages` / `tax` default to the live configuration (pricing.getPackages()
 * / getTax()); pass them explicitly for a fully pure check.
 * @param {{prices: Record<string, object>, taxRate?: object|null, taxRateId?: string, mode?: string, packages?: Array<object>, tax?: {taxBps: number, taxLabel: string}}} a
 * @returns {string[]} empty when the catalog matches
 */
function catalogProblems({ prices = {}, taxRate = null, taxRateId = '', mode = '', packages = pricing.getPackages(), tax = pricing.getTax() }) {
  const problems = [];
  const currency = pricing.getCurrency();
  for (const pkg of packages) {
    const p = prices[pkg.key];
    if (!p) {
      // Nobody can newly buy a disabled package, so its missing price is not a gate failure.
      if (pkg.enabled !== false) problems.push(`${pkg.label}: price not found`);
      continue;
    }
    problems.push(...priceProblems(pkg, p, { mode, currency, tax }));
  }
  problems.push(...taxRateProblems({ taxRate, taxRateId, mode, tax }));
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
  const resolved = await resolveAll({ force });
  const prices = resolved.prices;
  const problems = [...resolved.problems];
  const notes = [...resolved.notes];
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
 * The WHOLE catalog must match, so one unsynced plan fails it: checkout uses
 * requireTaxRate() / requirePrice(key) instead; this stays for callers that
 * want the all-or-nothing answer.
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

/**
 * The checkout tax gate: STRIPE_TAX_RATE_ID exists in this Stripe mode, is the
 * configured percentage, exclusive and active (taxRateProblems). Every checkout
 * needs it, whatever plan it charges. Cached ~10 min (1 min after a failure).
 * @param {{force?: boolean}} [opts]
 * @returns {Promise<{taxRateId: string}>}
 * @throws not_configured | stripe_catalog_mismatch {problems}
 */
async function requireTaxRate({ force = false } = {}) {
  const s = requireStripe();
  let result = !force && taxCache && cacheFresh(taxCache, taxCache.result.problems.length ? CATALOG_FAIL_TTL_MS : CATALOG_OK_TTL_MS)
    ? taxCache.result
    : null;
  if (!result) {
    const version = pricing.configVersion();
    const taxRateId = env.stripe.taxRateId || '';
    let taxRate = null;
    if (taxRateId) {
      try {
        taxRate = await s.taxRates.retrieve(taxRateId);
      } catch (err) {
        if (!isMissingResource(err)) throw err;
      }
    }
    result = { taxRateId, problems: taxRateProblems({ taxRate, taxRateId, mode: env.stripe.mode }) };
    taxCache = { at: Date.now(), result, version };
  }
  if (result.problems.length) {
    throw contractError('stripe_catalog_mismatch', 'Online payment is temporarily unavailable (Stripe tax rate check failed)', {
      problems: [...result.problems],
    });
  }
  return { taxRateId: result.taxRateId };
}

/**
 * The checkout price gate for ONE catalog plan charged at its catalog price:
 * the plan is configured (enabled or not), its Stripe price resolved and
 * matches it (priceProblems). Other plans' problems never matter here.
 * @param {string} key package key
 * @returns {Promise<{priceId: string, productId: string}>} productId '' when the listed price does not carry it
 * @throws not_configured | stripe_catalog_mismatch {problems}
 */
async function requirePrice(key) {
  const pkg = pricing.getPackage(key);
  if (!pkg) {
    throw contractError('stripe_catalog_mismatch', 'Online payment is temporarily unavailable for this package', {
      problems: [`${String(key)}: this package is no longer configured; add it back under Settings → Packages (disabled is fine) and run "Sync prices to Stripe".`],
    });
  }
  const r = await resolveAll();
  const price = r.prices[pkg.key];
  if (!price) {
    const problem = pkg.enabled === false
      ? `${pkg.label}: Stripe has no active price for this package (it is disabled). Re-enable it under Settings → Packages and run "Sync prices to Stripe", or enter its Stripe price id, then retry.`
      : `${pkg.label}: no active Stripe price for this package (run "Sync prices to Stripe")`;
    throw contractError('stripe_catalog_mismatch', 'Online payment is temporarily unavailable for this package', { problems: [problem] });
  }
  const problems = priceProblems(pkg, price, { mode: env.stripe.mode });
  if (problems.length) {
    throw contractError('stripe_catalog_mismatch', 'Online payment is temporarily unavailable for this package', { problems });
  }
  const product = price.product;
  return { priceId: price.id, productId: typeof product === 'string' ? product : (product && product.id) || '' };
}

/**
 * The Stripe price a catalog plan resolved to, whatever its amount (the
 * snapshot checkout only borrows its product). null when it did not resolve.
 * Never throws for a catalog problem.
 * @param {string} key
 * @returns {Promise<object|null>}
 */
async function catalogPriceFor(key) {
  const r = await resolveAll();
  return (key && r.prices[key]) || null;
}

const stripeModeKey = () => (env.stripe.mode === 'live' ? 'live' : 'test');

/**
 * The shared product for custom plans and custom prices (§2.3), one per Stripe
 * mode: Setting.alarm.stripe.customProduct[test|live]. The stored id is
 * verified with products.retrieve (active, same livemode as the key) before
 * use; a missing (resource_missing), archived or other-mode product is
 * replaced by a new one. The idempotency key carries the id it replaces, so a
 * double click creates one product while a later replacement is a new one.
 * @param {{force?: boolean}} [opts]
 * @returns {Promise<string>} product id
 * @throws not_configured
 */
async function ensureCustomProduct({ force = false } = {}) {
  const s = requireStripe();
  const mode = stripeModeKey();
  const key = env.stripe.secretKey || '';
  const c = customProductCache;
  if (!force && c && c.mode === mode && c.key === key && Date.now() - c.at < CUSTOM_PRODUCT_TTL_MS) return c.id;
  const Setting = deps.Setting();
  const stored = await Setting.findOne({ key: 'singleton' }).select('alarm.stripe.customProduct').lean();
  const storedId = String((stored && stored.alarm && stored.alarm.stripe && stored.alarm.stripe.customProduct && stored.alarm.stripe.customProduct[mode]) || '');
  let id = '';
  if (storedId) {
    try {
      const p = await s.products.retrieve(storedId);
      const live = expectedLivemode();
      const sameMode = live === null || typeof p.livemode !== 'boolean' || p.livemode === live;
      if (p && p.active && !p.deleted && sameMode) id = p.id;
    } catch (err) {
      if (!isMissingResource(err)) throw err;
    }
  }
  if (!id) {
    const p = await s.products.create(
      { name: CUSTOM_PRODUCT_NAME, metadata: { app: CUSTOM_PRODUCT_MARKER } },
      { idempotencyKey: `custom-product-${mode}-${storedId || 'first'}` }
    );
    id = p.id;
    await Setting.updateOne({ key: 'singleton' }, { $set: { [`alarm.stripe.customProduct.${mode}`]: id } });
    console.log(`[contracts] Stripe custom-plan product ${storedId ? `${storedId} replaced by` : 'created:'} ${id} (${mode} mode)`);
  }
  customProductCache = { at: Date.now(), key, mode, id };
  return id;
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

// ---------------------------------------------------------------------------
// The webhook endpoint (Settings → Stripe → Test connection)
// ---------------------------------------------------------------------------

// Stripe keeps an endpoint's URL as it was typed: compare scheme, host, port,
// path (no trailing slash) and query, ignoring letter case (the Express
// routes are case-insensitive too).
function webhookUrlKey(u) {
  try {
    const x = new URL(String(u || '').trim());
    return `${x.protocol}//${x.host}${x.pathname.replace(/\/+$/, '')}${x.search}`.toLowerCase();
  } catch {
    return '';
  }
}

const eventsText = (list) => (list.length === 1 ? `this event the app needs: ${list[0]}` : `these ${list.length} events the app needs: ${list.join(', ')}`);

/**
 * Pure: is the Stripe webhook endpoint for `url` there, turned on, and does
 * it send every event in `events`? An endpoint that sends '*' (all events)
 * sends them all. Missing events, no endpoint for the URL or a turned-off
 * one are problems; several endpoints for the same URL is a warning (only
 * the one whose signing secret is STRIPE_WEBHOOK_SECRET gets through).
 * The texts are for the owner: plain words, with what to do in Stripe.
 * @param {{endpoints?: Array<{id?: string, url?: string, status?: string, enabled_events?: string[]}>,
 *   url: string, events?: string[], mode?: string}} a
 * @returns {{matched: string[], missing: string[], problems: string[], warnings: string[], summary: string}}
 *   summary: one short clause for the status line ('' when nothing is wrong)
 */
function webhookEndpointProblems({ endpoints = [], url = '', events = [], mode = '' } = {}) {
  const key = webhookUrlKey(url);
  const matching = (Array.isArray(endpoints) ? endpoints : []).filter((e) => e && key && webhookUrlKey(e.url) === key);
  const enabled = matching.filter((e) => e.status !== 'disabled');
  const out = { matched: matching.map((e) => String(e.id || '')), missing: [], problems: [], warnings: [], summary: '' };
  if (!matching.length) {
    const where = mode === 'live' || mode === 'test' ? ` in ${mode} mode` : '';
    out.problems.push(
      `Stripe has no webhook endpoint for ${url}${where}. In the Stripe Dashboard, open Developers → Webhooks and add one for this address with the events listed under “Set up the webhook”. Then put its signing secret in STRIPE_WEBHOOK_SECRET in .env and restart the server.`
    );
    out.summary = `Stripe has no webhook endpoint for ${url}${where}`;
    return out;
  }
  if (!enabled.length) {
    out.problems.push(`The Stripe webhook endpoint for ${url} is turned off. In the Stripe Dashboard, open Developers → Webhooks, open it and turn it back on.`);
    out.summary = 'the webhook endpoint is turned off in Stripe';
    return out;
  }
  const sent = new Set(enabled.flatMap((e) => (Array.isArray(e.enabled_events) ? e.enabled_events.map(String) : [])));
  if (!sent.has('*')) out.missing = (Array.isArray(events) ? events : []).map(String).filter((ev) => !sent.has(ev));
  if (out.missing.length) {
    out.problems.push(
      `The Stripe webhook endpoint for ${url} does not send ${eventsText(out.missing)}. In the Stripe Dashboard, open Developers → Webhooks, open this endpoint and add ${out.missing.length === 1 ? 'it' : 'them'} to its events.`
    );
    out.summary = `the webhook endpoint does not send ${out.missing.length === 1 ? '1 event' : `${out.missing.length} events`} the app needs (${out.missing.join(', ')})`;
  }
  if (enabled.length > 1) {
    out.warnings.push(
      `${enabled.length} webhook endpoints in Stripe use ${url}. Keep only one: the app accepts only events signed with the secret in STRIPE_WEBHOOK_SECRET, so the others fail.`
    );
  }
  return out;
}

/**
 * The webhook check behind Settings → Stripe → Test connection: lists the
 * account's webhook endpoints (one page of 100; Stripe allows far fewer per
 * account) and compares the one for `url` with `events`
 * (webhookEndpointProblems). Never throws: a list that fails (no network, a
 * key that may not read endpoints) is a warning, never a failed test. An
 * APP_URL that is not https is not checked: Stripe cannot reach it.
 * @param {{url: string, events?: string[]}} a
 * @returns {Promise<{checked: boolean, url: string, matched: string[], missing: string[], problems: string[], warnings: string[], summary: string}>}
 */
async function checkWebhookEndpoint({ url = '', events = [] } = {}) {
  const base = { checked: false, url, matched: [], missing: [], problems: [], warnings: [], summary: '' };
  if (!/^https:\/\//i.test(String(url))) {
    return {
      ...base,
      warnings: [
        `The webhook endpoint was not checked: APP_URL is not a public https address, so Stripe cannot send events to ${url}. For local testing, run: stripe listen --forward-to localhost:4000/api/webhooks/stripe`,
      ],
    };
  }
  let page;
  try {
    page = await requireStripe().webhookEndpoints.list({ limit: 100 });
  } catch (err) {
    const why = err && err.type === 'StripePermissionError' ? 'this Stripe key may not read webhook endpoints' : safeStripeMessage(err);
    return {
      ...base,
      warnings: [
        `Could not check the webhook endpoint (${why}). In the Stripe Dashboard, under Developers → Webhooks, check that ${url} sends every event listed under “Set up the webhook”.`,
      ],
    };
  }
  return { ...base, checked: true, ...webhookEndpointProblems({ endpoints: (page && page.data) || [], url, events, mode: env.stripe.mode }) };
}

/** Drop the price + catalog caches (after a Settings price edit or a Stripe sync). */
function invalidateCatalogCache() {
  priceCache = null;
  catalogCache = null;
  taxCache = null;
}

// Tests only: inject a fake client (or null to go back to the real one) and
// drop the caches.
function _setClientForTests(fake) {
  client = fake || null;
  invalidateCatalogCache();
  customProductCache = null;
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
  requireTaxRate,
  requirePrice,
  catalogPriceFor,
  ensureCustomProduct,
  CUSTOM_PRODUCT_NAME,
  verifyStripe,
  webhookEndpointProblems,
  checkWebhookEndpoint,
  catalogProblems,
  priceProblems,
  taxRateProblems,
  safeStripeMessage,
  invalidateCatalogCache,
  _setClientForTests,
  _deps: deps,
};
