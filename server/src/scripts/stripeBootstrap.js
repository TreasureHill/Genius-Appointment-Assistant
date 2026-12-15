/**
 * Stripe catalog sync for alarm monitoring — one function, two entry points:
 *
 *   - Settings → Packages & pricing → "Sync prices to Stripe"
 *     (POST /api/settings/alarm/packages/sync-stripe → syncCatalog())
 *   - CLI, once per mode (test and live):  npm run stripe:bootstrap -w server
 *     (connects to Mongo, loads the configured packages, then syncCatalog()).
 *
 * syncCatalog() idempotently finds-or-creates, for every ENABLED configured
 * package (pricing.getPackages(); Setting.alarm.packages or the code defaults):
 *  - the product (metadata.package = key, metadata.genius 'alarm_monitoring')
 *  - the monthly price by lookup_key (pkg.lookupKey, unit_amount pkg.unitCents,
 *    tax_behavior 'exclusive')
 * and the exclusive tax rate for the configured taxBps / taxLabel (CA/ON,
 * metadata.genius_key 'hst_on_<bps>'; the pre-v2 key 'hst_on_13' is still
 * accepted for 13%). Running it again changes nothing. If the price behind a
 * lookup_key has the wrong amount (the price was edited in Settings), a new
 * price is created and the lookup_key moved onto it (transfer_lookup_key) —
 * Stripe prices are immutable, and existing subscriptions keep their old price
 * until changed by hand (contracts snapshot their pricing anyway). A price with
 * an `inclusive` tax_behavior (write-once in Stripe) is replaced the same way,
 * otherwise the catalog gate would report it forever.
 *
 * When Mongo is connected (deps.isConnected), the resulting price ids are written back onto
 * Setting.alarm.packages[i].stripePriceId (materialising the defaults if the
 * list was empty) and alarm.lastStripeCatalogSyncAt is stamped; the live
 * pricing module is then reloaded so stripeClient.resolvePrices() uses the ids.
 * Never prints or returns the secret key.
 *
 * Owner: S1 (settings / pricing).
 */
const env = require('../config/env');
const pricing = require('../services/contracts/pricing');
const { requireStripe, catalogProblems, invalidateCatalogCache, OK_TAX_BEHAVIORS } = require('../services/contracts/stripeClient');

// Collaborators of the Settings write-back, replaceable in tests (no Mongo).
const deps = {
  isConnected: () => {
    const mongoose = require('mongoose');
    return Boolean(mongoose.connection && mongoose.connection.readyState === 1);
  },
  Setting: () => require('../models/Setting'),
  reloadPricing: () => pricing.loadConfiguredPricing(),
  now: () => new Date(),
};

const LEGACY_TAX_RATE_KEY = 'hst_on_13'; // pre-v2 bootstrap (13% only)
const taxRateKeyFor = (bps) => `hst_on_${bps}`;
// Stripe TaxRate.tax_type values we can map a label onto; anything else is left unset.
const TAX_TYPES = new Set(['hst', 'gst', 'pst', 'qst', 'vat', 'sales_tax']);

const idOf = (x) => (x && typeof x === 'object' ? x.id : x);
const pct = (bps) => Number(bps) / 100;

async function findProduct(s, key) {
  for await (const p of s.products.list({ active: true, limit: 100 })) {
    if (p.metadata && p.metadata.package === key && p.metadata.genius === 'alarm_monitoring') return p;
  }
  return null;
}

async function ensurePrice(s, pkg, ctx) {
  const { log, created, updated } = ctx;
  const currency = pricing.getCurrency();
  const found = await s.prices.list({ lookup_keys: [pkg.lookupKey], limit: 1 });
  const existing = found.data && found.data[0];
  // Exactly what the catalog gate accepts (stripeClient.catalogProblems); a
  // price failing any of these is replaced, since Stripe prices are immutable.
  const wanted = (p) =>
    p.active &&
    p.unit_amount === pkg.unitCents &&
    p.currency === currency &&
    p.recurring &&
    p.recurring.interval === 'month' &&
    Number(p.recurring.interval_count || 1) === 1 &&
    (!p.recurring.usage_type || p.recurring.usage_type === 'licensed') &&
    OK_TAX_BEHAVIORS.includes(p.tax_behavior);
  if (existing && wanted(existing)) {
    log(`price ${pkg.lookupKey}: found ${existing.id}`);
    return { product: idOf(existing.product), price: existing.id };
  }
  let product = existing ? idOf(existing.product) : null;
  if (!product) {
    const p = await findProduct(s, pkg.key);
    if (p) {
      product = p.id;
      log(`product ${pkg.key}: found ${product}`);
    } else {
      const made = await s.products.create(
        {
          name: `Alarm Monitoring – ${pkg.label}`,
          description: pkg.desc || undefined,
          metadata: { package: pkg.key, genius: 'alarm_monitoring' },
        },
        { idempotencyKey: `genius-product-${pkg.key}-${env.stripe.mode}` }
      );
      product = made.id;
      created.push(`product ${pkg.key} ${product}`);
      log(`product ${pkg.key}: created ${product}`);
    }
  }
  const price = await s.prices.create({
    product,
    currency,
    unit_amount: pkg.unitCents,
    recurring: { interval: 'month', interval_count: 1 },
    lookup_key: pkg.lookupKey,
    // Moves the lookup_key off a wrong/archived price, if there is one.
    transfer_lookup_key: Boolean(existing),
    tax_behavior: 'exclusive',
    nickname: `${pkg.label} monthly`,
    metadata: { package: pkg.key },
  });
  if (existing) {
    updated.push(`price ${pkg.lookupKey} ${existing.id} → ${price.id}`);
    log(`price ${pkg.lookupKey}: replaced ${existing.id} (${existing.unit_amount} ${existing.currency}, tax_behavior ${existing.tax_behavior || 'unspecified'}) with ${price.id} (${pkg.unitCents} ${currency})`);
  } else {
    created.push(`price ${pkg.lookupKey} ${price.id}`);
    log(`price ${pkg.lookupKey}: created ${price.id}`);
  }
  return { product, price: price.id };
}

async function ensureTaxRate(s, tax, ctx) {
  const { log, created } = ctx;
  const key = taxRateKeyFor(tax.taxBps);
  const keys = new Set([key, ...(tax.taxBps === 1300 ? [LEGACY_TAX_RATE_KEY] : [])]);
  const good = (r) => r.active && Number(r.percentage) === pct(tax.taxBps) && !r.inclusive;
  if (env.stripe.taxRateId) {
    try {
      const r = await s.taxRates.retrieve(env.stripe.taxRateId);
      if (good(r)) {
        log(`tax rate: STRIPE_TAX_RATE_ID ${r.id} is fine`);
        return r.id;
      }
      log(`tax rate: STRIPE_TAX_RATE_ID ${r.id} is not an active exclusive ${pct(tax.taxBps)}% rate; looking for another`);
    } catch {
      log(`tax rate: STRIPE_TAX_RATE_ID ${env.stripe.taxRateId} not found in this mode; looking for another`);
    }
  }
  for await (const r of s.taxRates.list({ active: true, limit: 100 })) {
    if (r.metadata && keys.has(r.metadata.genius_key) && good(r)) {
      log(`tax rate: found ${r.id}`);
      return r.id;
    }
  }
  const label = tax.taxLabel || 'Tax';
  const taxType = label.toLowerCase().replace(/\s+/g, '_');
  const r = await s.taxRates.create(
    {
      display_name: label,
      description: `Ontario ${label} ${pct(tax.taxBps)}%`,
      percentage: pct(tax.taxBps),
      inclusive: false,
      active: true,
      country: 'CA',
      state: 'ON',
      jurisdiction: 'Ontario',
      ...(TAX_TYPES.has(taxType) ? { tax_type: taxType } : {}),
      metadata: { genius_key: key },
    },
    { idempotencyKey: `genius-tax-${key}-${env.stripe.mode}` }
  );
  created.push(`tax rate ${key} ${r.id}`);
  log(`tax rate: created ${r.id} (${label} ${pct(tax.taxBps)}%)`);
  return r.id;
}

/**
 * Write the price ids onto Setting.alarm.packages (positional update per key
 * when rows are stored; the code defaults are materialised with their ids when
 * the list is empty), stamp alarm.lastStripeCatalogSyncAt and reload the live
 * pricing — only when a database is connected. Best effort: a failure is a
 * note in ctx.notes, never a throw.
 * @param {Record<string, string>} prices package key → price id
 * @param {{log: Function, notes: string[]}} ctx
 * @returns {Promise<boolean>} saved
 */
async function persistPriceIds(prices, ctx) {
  const { log, notes } = ctx;
  try {
    if (!deps.isConnected()) {
      notes.push('Price ids were not saved to Settings (no database connection)');
      return false;
    }
    const Setting = deps.Setting();
    const s = await Setting.findOne({ key: 'singleton' }).select('alarm.packages').lean();
    const stored = (s && s.alarm && s.alarm.packages) || [];
    if (stored.length) {
      for (const [key, id] of Object.entries(prices)) {
        await Setting.updateOne({ key: 'singleton', 'alarm.packages.key': key }, { $set: { 'alarm.packages.$.stripePriceId': id } });
      }
    } else {
      // The code defaults are in use: materialise them so the ids have a home.
      const list = pricing.getPackages().map(({ key, label, desc, unitCents, lookupKey, stripePriceId, enabled, features }) => ({
        key,
        label,
        desc,
        unitCents,
        lookupKey,
        stripePriceId: prices[key] || stripePriceId || '',
        enabled,
        features,
      }));
      await Setting.updateOne({ key: 'singleton' }, { $set: { 'alarm.packages': list } });
    }
    await Setting.updateOne({ key: 'singleton' }, { $set: { 'alarm.lastStripeCatalogSyncAt': deps.now() } });
    await deps.reloadPricing();
    log('saved the price ids to Settings');
    return true;
  } catch (err) {
    notes.push(`Price ids were not saved to Settings: ${err.message}`);
    return false;
  }
}

/**
 * Sync the configured packages + tax to Stripe (see the header). Connects to
 * nothing itself: call it from the running server, or from the CLI after
 * connectDb() + pricing.loadConfiguredPricing().
 * @param {{log?: (line: string) => void, persist?: boolean}} [opts] persist=false skips the Settings write-back
 * @returns {Promise<{products: Record<string, string>, prices: Record<string, string>, taxRateId: string, mode: string, created: string[], updated: string[], notes: string[], problems: string[], skipped: string[]}>}
 * @throws not_configured (no STRIPE_SECRET_KEY) or the Stripe error
 */
async function syncCatalog({ log = console.log, persist = true } = {}) {
  const s = requireStripe();
  const ctx = { log, created: [], updated: [], notes: [] };
  const packages = pricing.getPackages();
  const tax = pricing.getTax();
  const products = {};
  const prices = {};
  const skipped = [];
  for (const pkg of packages) {
    if (!pkg.enabled) {
      skipped.push(pkg.key);
      log(`package ${pkg.key}: disabled, skipped`);
      continue;
    }
    const r = await ensurePrice(s, pkg, ctx);
    products[pkg.key] = r.product;
    prices[pkg.key] = r.price;
  }
  const taxRateId = await ensureTaxRate(s, tax, ctx);
  // Same check checkout runs, as a final sanity pass.
  const retrieved = {};
  for (const [key, id] of Object.entries(prices)) retrieved[key] = await s.prices.retrieve(id);
  const taxRate = await s.taxRates.retrieve(taxRateId);
  const problems = catalogProblems({ prices: retrieved, taxRate, taxRateId, mode: env.stripe.mode, packages: packages.filter((p) => p.enabled), tax });
  if (problems.length) {
    log(`WARNING: catalog check still reports: ${problems.join('; ')}`);
    ctx.notes.push(`Catalog check still reports: ${problems.join('; ')}`);
  }
  if (taxRateId !== env.stripe.taxRateId) {
    ctx.notes.push(`Set STRIPE_TAX_RATE_ID=${taxRateId} in .env and restart the server (currently ${env.stripe.taxRateId ? env.stripe.taxRateId : 'unset'}) — checkout stays blocked until then`);
  }
  if (persist) await persistPriceIds(prices, ctx);
  invalidateCatalogCache();
  return { products, prices, taxRateId, mode: env.stripe.mode, created: ctx.created, updated: ctx.updated, notes: ctx.notes, problems, skipped };
}

module.exports = { syncCatalog, bootstrap: syncCatalog, ensurePrice, ensureTaxRate, persistPriceIds, taxRateKeyFor, _deps: deps };

if (require.main === module) {
  if (!env.stripe.configured) {
    console.error('STRIPE_SECRET_KEY is not set in .env');
    process.exit(1);
  }
  const { connect: connectDb } = require('../config/db');
  console.log(`Stripe catalog sync (${env.stripe.mode || 'unknown'} mode)`);
  (async () => {
    // Load the prices configured in Settings (defaults when none / no DB).
    try {
      await connectDb();
      await pricing.loadConfiguredPricing();
      console.log(`  using ${pricing.getConfig().source === 'settings' ? 'the packages configured in Settings' : 'the default packages'}`);
    } catch (err) {
      console.warn(`  could not connect to Mongo (${err.message}); syncing the default packages, ids will not be saved`);
    }
    const r = await syncCatalog({ log: (l) => console.log(`  ${l}`) });
    console.log(JSON.stringify(r, null, 2));
    console.log('\nAdd to .env:');
    console.log(`STRIPE_TAX_RATE_ID=${r.taxRateId}`);
    console.log('# optional (lookup_key / the ids saved in Settings are used when blank):');
    for (const [key, id] of Object.entries(r.prices)) console.log(`# STRIPE_PRICE_${key.toUpperCase()}=${id}`);
    process.exit(0);
  })().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
