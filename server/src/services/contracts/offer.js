// The plans offered to one client (docs/clients-portal-design.md §2.2): the
// ONLY place that interprets AlarmContract.offer. Everything that asks "which
// plans may this client choose", "is this key one of them", "does this
// contract have a usable signed plan" or "what is this plan called" goes
// through here, so a custom plan (key c_<6 base36>, no Settings entry) is
// handled the same way everywhere.
//
// An offer row is { key, source, label, desc, unitCents }:
//   catalog: a Settings plan. Empty label / desc = the catalog text; unitCents
//            null = the catalog price, a number = this client's own price
//            (the key stays the catalog key).
//   custom:  a one-off plan with its own label, description and price and a
//            server-made key c_<6 base36>. Catalog keys never start with c_
//            (pricing.validatePackagesInput), so the two cannot collide.
// An empty offer is legacy: every enabled catalog plan at the catalog price.
//
// Pure apart from reading the live catalog through pricing (no DB, no
// network). Reads tolerate lean documents and Mongoose documents alike.

const crypto = require('crypto');
const pricing = require('./pricing');
const { contractError } = require('./errors');

const MAX_OFFER_ROWS = 6;
const CUSTOM_KEY_RE = /^c_[a-z0-9]{6}$/;
const CUSTOM_PLAN_LABEL = 'Custom plan';
const SOURCES = ['catalog', 'custom'];
const BASE36 = '0123456789abcdefghijklmnopqrstuvwxyz';

const plain = (v) => (v && typeof v.toObject === 'function' ? v.toObject() : v);
// One line of text: newlines folded to spaces, trimmed.
const line = (v) => String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim();
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** True for a custom-plan key (c_ + 6 lowercase base36 characters). */
function isCustomKey(key) {
  return typeof key === 'string' && CUSTOM_KEY_RE.test(key);
}

/**
 * A fresh custom-plan key, "c_" + 6 base36 characters.
 * @param {() => number} [rng] returns a number in [0, 1) (tests); default crypto
 * @returns {string}
 */
function newCustomKey(rng) {
  let out = 'c_';
  for (let i = 0; i < 6; i += 1) {
    const n = typeof rng === 'function' ? Math.floor(Number(rng()) * 36) : crypto.randomInt(0, 36);
    out += BASE36[Number.isInteger(n) && n >= 0 ? n % 36 : 0];
  }
  return out;
}

// Same as agreementPdf.isDraft (kept local so this module does not load the
// PDF stack): a contract whose status is draft, or a status-less object that
// has no envelope yet.
function isDraft(c) {
  if (!c) return true;
  if (c.status) return c.status === 'draft';
  return !(c.envelope && c.envelope.status);
}

// The stored offer rows as plain objects ([] when missing: legacy contract).
function offerRows(c) {
  const list = c && c.offer;
  return Array.isArray(list) ? list.map(plain).filter(isPlainObject) : [];
}

function priceProblem(cents) {
  if (!Number.isInteger(cents)) return 'The monthly price must be a whole number of cents';
  if (cents < pricing.LIMITS.unitMin) return 'The monthly price must be at least $1.00';
  if (cents > pricing.LIMITS.unitMax) return 'The monthly price can be at most $1,000.00';
  return '';
}

// unitCents as stored: null when blank, else the number given (validated by
// the caller). A numeric string from a form counts as a number.
function centsInput(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'string' && /^\s*\d+\s*$/.test(v)) return Number(v);
  return typeof v === 'number' ? v : NaN;
}

/**
 * Clean and validate an offer from the API (pure apart from the catalog).
 * Rules: 1..6 rows; a catalog row names an enabled Settings plan, offered
 * once; a custom row needs a name (1..60) and a price; descriptions ≤ 200;
 * prices are whole cents 100..100000 (0 is rejected); no two rows may carry
 * the same name. A row without `source` is a catalog row when its key is not
 * a custom key. Custom rows keep a valid key they already have (stable keys
 * while a draft is edited) and get a new one otherwise.
 * @param {Array<object>} input
 * @param {{catalog?: Array<object>, rng?: () => number}} [opts] catalog:
 *   the Settings plans, disabled ones included (default pricing.getPackages())
 * @returns {Array<{key: string, source: string, label: string, desc: string, unitCents: (number|null)}>}
 * @throws contractError validation_failed {field, problems: [{field, message}]}
 */
function normalizeOffer(input, { catalog, rng } = {}) {
  const plans = (Array.isArray(catalog) ? catalog : pricing.getPackages({ includeDisabled: true })).map(plain).filter(isPlainObject);
  const byKey = new Map(plans.map((p) => [String(p.key), p]));
  const problems = [];
  const add = (field, message) => problems.push({ field, message });
  const fail = () => {
    const first = problems[0];
    return contractError('validation_failed', first.message, { field: first.field, problems });
  };

  if (!Array.isArray(input)) {
    add('offer', 'Choose the plans to offer');
    throw fail();
  }
  if (input.length === 0) add('offer', 'Choose at least one plan to offer');
  if (input.length > MAX_OFFER_ROWS) add('offer', `Offer at most ${MAX_OFFER_ROWS} plans`);
  if (problems.length) throw fail();

  const rows = [];
  input.forEach((raw, i) => {
    const f = (name) => `offer.${i}.${name}`;
    const r = plain(raw);
    if (!isPlainObject(r)) {
      add(`offer.${i}`, 'Each plan must be an object');
      return;
    }
    const key = line(r.key);
    let source = line(r.source);
    if (!source) source = !key || isCustomKey(key) ? 'custom' : 'catalog';
    if (!SOURCES.includes(source)) {
      add(f('source'), 'A plan is either from Settings (catalog) or custom');
      return;
    }
    const label = line(r.label);
    const desc = line(r.desc);
    const unitCents = centsInput(r.unitCents);
    if (label.length > pricing.LIMITS.labelMax) add(f('label'), `Plan names can be at most ${pricing.LIMITS.labelMax} characters`);
    if (desc.length > pricing.LIMITS.descMax) add(f('desc'), `Plan descriptions can be at most ${pricing.LIMITS.descMax} characters`);

    if (source === 'catalog') {
      const plan = byKey.get(key);
      if (!plan) {
        add(f('key'), key ? `"${key}" is not a plan in Settings` : 'Choose a plan');
        return;
      }
      if (plan.enabled === false) add(f('key'), `"${line(plan.label) || key}" is turned off in Settings`);
      if (unitCents !== null) {
        const p = priceProblem(unitCents);
        if (p) add(f('unitCents'), p);
      }
      rows.push({ key, source, label, desc, unitCents, shown: label || line(plan.label) || key, index: i });
      return;
    }

    // custom
    if (!label) add(f('label'), 'Give the custom plan a name');
    if (unitCents === null) add(f('unitCents'), 'Enter a monthly price for the custom plan');
    else {
      const p = priceProblem(unitCents);
      if (p) add(f('unitCents'), p);
    }
    rows.push({ key: isCustomKey(key) && !byKey.has(key) ? key : '', source, label, desc, unitCents, shown: label, index: i });
  });

  // Each catalog plan once; no two rows with the same name (the signer picks
  // by name on the agreement).
  const seenKeys = new Set();
  const seenNames = new Set();
  for (const row of rows) {
    if (row.source === 'catalog') {
      if (seenKeys.has(row.key)) {
        add(`offer.${row.index}.key`, `"${row.shown}" is offered twice`);
        continue; // its name clash is the same problem
      }
      seenKeys.add(row.key);
    }
    const name = row.shown.toLowerCase();
    if (name && seenNames.has(name)) add(`offer.${row.index}.label`, `Two plans are called "${row.shown}"`);
    if (name) seenNames.add(name);
  }
  if (problems.length) throw fail();

  // Custom keys: keep a valid, unused one; otherwise draw a fresh key.
  const used = new Set(rows.filter((r) => r.source === 'catalog').map((r) => r.key));
  for (const row of rows) {
    if (row.source !== 'custom') continue;
    if (!row.key || used.has(row.key)) {
      const taken = (k) => used.has(k) || byKey.has(k);
      let k = newCustomKey(rng);
      for (let tries = 0; taken(k) && tries < 20; tries += 1) k = newCustomKey(rng);
      // A degenerate rng (a test's fixed sequence) can keep drawing the same
      // key: step to the next free one instead of keeping a duplicate.
      while (taken(k)) k = `c_${((parseInt(k.slice(2), 36) + 1) % 36 ** 6).toString(36).padStart(6, '0')}`;
      row.key = k;
    }
    used.add(row.key);
  }

  return rows.map(({ key, source, label, desc, unitCents }) => ({ key, source, label, desc, unitCents }));
}

// One offer row priced at today's tax. strict: throw invalid_package for a
// row that can no longer be quoted (its catalog plan was removed, or a
// custom row has no usable price); otherwise return null for it.
function quoteRow(row, { strict }) {
  const { taxBps, taxLabel } = pricing.getTax();
  const currency = pricing.getCurrency();
  const key = line(row.key);
  const stored = centsInput(row.unitCents);
  // Same field order as pricing.quote(), then source / customPrice.
  const priced = (unitCents, { package: pkg, label, desc, enabled, source, customPrice }) => {
    const taxCents = pricing.taxFor(unitCents, taxBps);
    return { package: pkg, label, desc, unitCents, taxBps, taxLabel, taxCents, totalCents: unitCents + taxCents, currency, enabled, source, customPrice };
  };
  const source = row.source === 'custom' || (!row.source && isCustomKey(key) && !pricing.isValidPackage(key)) ? 'custom' : 'catalog';

  if (source === 'catalog') {
    if (!pricing.isValidPackage(key)) {
      if (!strict) return null;
      throw contractError('invalid_package', `The plan "${key}" offered to this client is no longer in Settings. Edit the plans offered.`);
    }
    const q = pricing.quote(key);
    const own = Number.isInteger(stored) && stored > 0;
    const unitCents = own ? stored : q.unitCents;
    return priced(unitCents, {
      package: key,
      label: line(row.label) || q.label,
      desc: line(row.desc) || q.desc,
      enabled: q.enabled,
      source,
      customPrice: own && stored !== q.unitCents,
    });
  }

  if (!Number.isInteger(stored) || stored <= 0 || !key) {
    if (!strict) return null;
    throw contractError('invalid_package', `The custom plan "${line(row.label) || key}" has no usable price. Edit the plans offered.`);
  }
  return priced(stored, {
    package: key,
    label: line(row.label) || CUSTOM_PLAN_LABEL,
    desc: line(row.desc),
    enabled: true,
    source,
    customPrice: false,
  });
}

/**
 * The plans this contract offers, priced at today's tax, in offer order:
 * quote-shaped rows ({package, label, desc, unitCents, taxBps, taxLabel,
 * taxCents, totalCents, currency, enabled}) plus `source` ('catalog' |
 * 'custom') and `customPrice` (a catalog plan at a price of its own). An
 * empty offer = every enabled catalog plan (pricing.allQuotes()). These are
 * the rows the agreement prints and the envelope radios are built from.
 * @param {object} c contract (lean or document)
 * @returns {Array<object>}
 * @throws contractError invalid_package when a row can no longer be priced
 */
function offerQuotes(c) {
  const rows = offerRows(c);
  if (!rows.length) return pricing.allQuotes().map((q) => ({ ...q, source: 'catalog', customPrice: false }));
  return rows.map((r) => quoteRow(r, { strict: true }));
}

// Keys of the frozen price table rows that carry a usable price.
function tableKeys(c) {
  const table = c && Array.isArray(c.priceTable) ? c.priceTable : [];
  const keys = [];
  for (const raw of table) {
    const r = plain(raw);
    if (r && typeof r.package === 'string' && r.package && pricing.priceTableRow([r], r.package) && !keys.includes(r.package)) {
      keys.push(r.package);
    }
  }
  return keys;
}

/**
 * The plan keys this contract's signer may end up with. A draft: the keys of
 * offerQuotes(c) (any stored table is ignored: it is re-frozen at send; rows
 * that can no longer be priced are left out instead of throwing). Sent or
 * later: the frozen price table, else the offer, else (legacy, neither) every
 * configured catalog key.
 * @param {object} c
 * @returns {string[]}
 */
function offeredKeys(c) {
  if (isDraft(c)) {
    const rows = offerRows(c);
    if (!rows.length) return pricing.allQuotes().map((q) => q.package);
    return rows.map((r) => quoteRow(r, { strict: false })).filter(Boolean).map((q) => q.package);
  }
  const fromTable = tableKeys(c);
  if (fromTable.length) return fromTable;
  const fromOffer = offerRows(c)
    .map((r) => line(r.key))
    .filter(Boolean);
  if (fromOffer.length) return [...new Set(fromOffer)];
  return pricing.getPackages({ includeDisabled: true }).map((p) => p.key);
}

/**
 * Whether `key` is one of the plans this contract offers (offeredKeys). A
 * legacy contract (no frozen table, no offer) accepts any configured catalog
 * key, as before offers existed.
 * @param {object} c
 * @param {string} key
 * @returns {boolean}
 */
function isOfferedKey(c, key) {
  if (typeof key !== 'string' || !key) return false;
  if (!isDraft(c) && !tableKeys(c).length && !offerRows(c).length) return pricing.isValidPackage(key);
  return offeredKeys(c).includes(key);
}

/**
 * The contract has a plan that billing can charge: a catalog key, a key with
 * a priced row in the frozen table, or a key the offer carries.
 * @param {object} c
 * @returns {boolean}
 */
function hasSignedPackage(c) {
  if (!c || !c.package) return false;
  const key = c.package;
  return (
    pricing.isValidPackage(key) ||
    Boolean(pricing.priceTableRow(c.priceTable, key)) ||
    offerRows(c).some((r) => r.key === key)
  );
}

/**
 * Display labels for a contract's plan: the signed snapshot
 * (c.pricing.label) → the frozen table row → the offer row → the catalog →
 * the key. Custom plans group as "Custom plan" (analytics, lists).
 * @param {object} c
 * @returns {{packageLabel: string, taxLabel: string, isCustom: boolean, groupKey: string, groupLabel: string}}
 */
function labelsFor(c) {
  const contract = plain(c) || {};
  const key = typeof contract.package === 'string' ? contract.package : '';
  const snap = plain(contract.pricing) || {};
  const tableRow = key
    ? (Array.isArray(contract.priceTable) ? contract.priceTable : []).map(plain).find((r) => r && r.package === key)
    : null;
  const offerRow = key ? offerRows(contract).find((r) => r.key === key) : null;
  const catalog = key && pricing.isValidPackage(key) ? pricing.getPackage(key) : null;
  const max = pricing.LIMITS.labelMax;
  const packageLabel =
    line(snap.label).slice(0, max) ||
    line(tableRow && tableRow.label).slice(0, max) ||
    line(offerRow && offerRow.label).slice(0, max) ||
    (catalog ? catalog.label : '') ||
    key;
  const taxLabel = line(snap.taxLabel) || line(tableRow && tableRow.taxLabel) || pricing.getTax().taxLabel;
  const isCustom = Boolean(key) && isCustomKey(key) && !catalog;
  return {
    packageLabel,
    taxLabel,
    isCustom,
    groupKey: isCustom ? 'custom' : key,
    groupLabel: isCustom ? CUSTOM_PLAN_LABEL : packageLabel,
  };
}

/**
 * The offer a new contract starts with from Setting.alarm.offerDefaults:
 * those catalog plans that are still enabled, in catalog order, at most 6.
 * Empty defaults (or none still enabled) = [] (legacy: every enabled plan).
 * @param {string[]} keys
 * @param {{catalog?: Array<object>}} [opts]
 * @returns {Array<{key: string, source: string, label: string, desc: string, unitCents: null}>}
 */
function defaultOffer(keys, { catalog } = {}) {
  const wanted = new Set((Array.isArray(keys) ? keys : []).map(line).filter(Boolean));
  if (!wanted.size) return [];
  const plans = (Array.isArray(catalog) ? catalog : pricing.getPackages({ includeDisabled: true })).map(plain).filter(isPlainObject);
  return plans
    .filter((p) => p.enabled !== false && wanted.has(String(p.key)))
    .slice(0, MAX_OFFER_ROWS)
    .map((p) => ({ key: String(p.key), source: 'catalog', label: '', desc: '', unitCents: null }));
}

module.exports = {
  MAX_OFFER_ROWS,
  CUSTOM_KEY_RE,
  CUSTOM_PLAN_LABEL,
  isCustomKey,
  newCustomKey,
  normalizeOffer,
  offerQuotes,
  offeredKeys,
  isOfferedKey,
  hasSignedPackage,
  labelsFor,
  defaultOffer,
};
