/**
 * The plans offered to one client (docs/clients-portal-design.md §2):
 * services/contracts/offer.js (normalizeOffer, offerQuotes, offeredKeys,
 * isOfferedKey, hasSignedPackage, labelsFor, defaultOffer, custom keys), the
 * AlarmContract `package` validator that accepts an offered custom plan, and
 * the plan / company anchors in signers.ANCHORS. No DB or network; the
 * pricing catalog is configured in memory and reset after each test that
 * changes it.
 */
const assert = require('assert');
const mongoose = require('mongoose');
const { t, group, done } = require('./contractHarness')(__filename);
const offer = require('../contracts/offer');
const pricing = require('../contracts/pricing');
const { ANCHORS } = require('../contracts/signers');
const AlarmContract = require('../../models/AlarmContract');

const oid = (n) => new mongoose.Types.ObjectId(String(n).padStart(24, '0'));
// A seeded rng in [0, 1) for stable custom keys.
function seeded(values) {
  let i = 0;
  return () => values[i++ % values.length];
}
function throwsValidation(fn, field, message) {
  let err = null;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'expected validation_failed');
  assert.strictEqual(err.code, 'validation_failed');
  assert.strictEqual(err.status, 400);
  if (field) assert.strictEqual(err.field, field);
  if (message) assert.strictEqual(err.message, message);
  assert.ok(Array.isArray(err.problems) && err.problems.length >= 1);
  assert.deepStrictEqual(err.problems[0], { field: err.field, message: err.message });
  return err;
}
function withCatalog(packages, fn, tax = {}) {
  pricing.configure({ packages, ...tax });
  try {
    return fn();
  } finally {
    pricing.resetToDefaults();
  }
}
const CATALOG = [
  { key: 'basic', label: 'Basic Monitoring', desc: 'Monitoring only', unitCents: 2499 },
  { key: 'smart', label: 'Smart Monitoring', desc: 'Monitoring and app', unitCents: 3299 },
  { key: 'old', label: 'Old Plan', unitCents: 999, enabled: false },
];

group('custom keys');
t('newCustomKey: c_ + 6 base36 characters; seeded rng is stable; crypto keys differ', () => {
  assert.strictEqual(offer.newCustomKey(seeded([0, 0.5, 0.999, 0.1, 0.2, 0.3])), 'c_0iz37a');
  for (let i = 0; i < 50; i += 1) assert.ok(offer.CUSTOM_KEY_RE.test(offer.newCustomKey()));
  const keys = new Set(Array.from({ length: 50 }, () => offer.newCustomKey()));
  assert.ok(keys.size > 45, 'random keys');
  assert.strictEqual(offer.isCustomKey('c_abc123'), true);
  for (const k of ['c_ABC123', 'c_abc12', 'c_abc1234', 'basic', '', null, 'x_abc123']) assert.strictEqual(offer.isCustomKey(k), false, String(k));
});

group('normalizeOffer');
t('catalog rows: key kept, blank label / desc / price = the catalog; a price of its own is kept', () => {
  const rows = offer.normalizeOffer([{ key: 'basic' }, { key: 'smart', source: 'catalog', unitCents: 2999, label: ' Smart (builder price) ' }]);
  assert.deepStrictEqual(rows, [
    { key: 'basic', source: 'catalog', label: '', desc: '', unitCents: null },
    { key: 'smart', source: 'catalog', label: 'Smart (builder price)', desc: '', unitCents: 2999 },
  ]);
});
t('custom rows: name, description and price; a server key; a source-less row with no key is custom', () => {
  const rows = offer.normalizeOffer(
    [
      { source: 'custom', label: 'Cottage plan', desc: 'Seasonal monitoring', unitCents: 1999 },
      { label: 'Office plan', unitCents: '4500' },
    ],
    { rng: seeded([0.1, 0.2, 0.3, 0.4, 0.5, 0.6]) }
  );
  assert.strictEqual(rows.length, 2);
  assert.deepStrictEqual(rows[0], { key: rows[0].key, source: 'custom', label: 'Cottage plan', desc: 'Seasonal monitoring', unitCents: 1999 });
  assert.deepStrictEqual(rows[1], { key: rows[1].key, source: 'custom', label: 'Office plan', desc: '', unitCents: 4500 });
  assert.ok(offer.CUSTOM_KEY_RE.test(rows[0].key) && offer.CUSTOM_KEY_RE.test(rows[1].key));
  assert.notStrictEqual(rows[0].key, rows[1].key, 'two custom rows never share a key, even with a repeating rng');
});
t('custom keys stay stable while a draft is edited; a clashing or malformed one is replaced', () => {
  const rows = offer.normalizeOffer([
    { key: 'c_abc123', source: 'custom', label: 'Cottage plan', unitCents: 1999 },
    { key: 'c_abc123', source: 'custom', label: 'Office plan', unitCents: 4500 },
    { key: 'not-a-key', source: 'custom', label: 'Shop plan', unitCents: 3000 },
    { key: 'basic', source: 'custom', label: 'Garage plan', unitCents: 1500 },
  ]);
  assert.strictEqual(rows[0].key, 'c_abc123');
  assert.notStrictEqual(rows[1].key, 'c_abc123');
  for (const r of rows.slice(1)) assert.ok(offer.CUSTOM_KEY_RE.test(r.key), r.key);
  assert.strictEqual(new Set(rows.map((r) => r.key)).size, 4);
});
t('row count: at least one, at most 6; not a list', () => {
  throwsValidation(() => offer.normalizeOffer([]), 'offer', 'Choose at least one plan to offer');
  const seven = Array.from({ length: 7 }, (_, i) => ({ source: 'custom', label: `Plan ${i}`, unitCents: 1000 + i }));
  throwsValidation(() => offer.normalizeOffer(seven), 'offer', 'Offer at most 6 plans');
  assert.strictEqual(offer.normalizeOffer(seven.slice(0, 6)).length, 6);
  throwsValidation(() => offer.normalizeOffer('basic'), 'offer');
  throwsValidation(() => offer.normalizeOffer(null), 'offer');
  assert.strictEqual(offer.MAX_OFFER_ROWS, 6);
});
t('catalog rows: unknown and disabled plans are refused', () => {
  withCatalog(CATALOG, () => {
    throwsValidation(() => offer.normalizeOffer([{ key: 'premium' }]), 'offer.0.key', '"premium" is not a plan in Settings');
    throwsValidation(() => offer.normalizeOffer([{ key: 'basic' }, { key: 'old' }]), 'offer.1.key', '"Old Plan" is turned off in Settings');
    throwsValidation(() => offer.normalizeOffer([{ source: 'catalog' }]), 'offer.0.key', 'Choose a plan');
  });
});
t('an explicit catalog list wins over the live one', () => {
  const catalog = [{ key: 'gold', label: 'Gold', unitCents: 5000, enabled: true }];
  assert.deepStrictEqual(offer.normalizeOffer([{ key: 'gold' }], { catalog }), [{ key: 'gold', source: 'catalog', label: '', desc: '', unitCents: null }]);
  throwsValidation(() => offer.normalizeOffer([{ key: 'basic' }], { catalog }), 'offer.0.key');
});
t('prices: whole cents from $1.00 to $1,000.00 (0 is refused)', () => {
  throwsValidation(() => offer.normalizeOffer([{ key: 'basic', unitCents: 0 }]), 'offer.0.unitCents', 'The monthly price must be at least $1.00');
  throwsValidation(() => offer.normalizeOffer([{ key: 'basic', unitCents: 99 }]), 'offer.0.unitCents', 'The monthly price must be at least $1.00');
  throwsValidation(() => offer.normalizeOffer([{ key: 'basic', unitCents: 24.99 }]), 'offer.0.unitCents', 'The monthly price must be a whole number of cents');
  throwsValidation(() => offer.normalizeOffer([{ key: 'basic', unitCents: '24.99' }]), 'offer.0.unitCents');
  throwsValidation(() => offer.normalizeOffer([{ key: 'basic', unitCents: 100001 }]), 'offer.0.unitCents', 'The monthly price can be at most $1,000.00');
  throwsValidation(() => offer.normalizeOffer([{ source: 'custom', label: 'Cottage plan' }]), 'offer.0.unitCents', 'Enter a monthly price for the custom plan');
  assert.strictEqual(offer.normalizeOffer([{ key: 'basic', unitCents: 100 }])[0].unitCents, 100);
  assert.strictEqual(offer.normalizeOffer([{ key: 'basic', unitCents: 100000 }])[0].unitCents, 100000);
});
t('names and descriptions: a custom plan needs a name; 60 / 200 characters at most', () => {
  throwsValidation(() => offer.normalizeOffer([{ source: 'custom', unitCents: 1999 }]), 'offer.0.label', 'Give the custom plan a name');
  throwsValidation(() => offer.normalizeOffer([{ source: 'custom', label: 'x'.repeat(61), unitCents: 1999 }]), 'offer.0.label', 'Plan names can be at most 60 characters');
  throwsValidation(() => offer.normalizeOffer([{ key: 'basic', desc: 'y'.repeat(201) }]), 'offer.0.desc', 'Plan descriptions can be at most 200 characters');
  throwsValidation(() => offer.normalizeOffer([{ key: 'basic', source: 'bundle' }]), 'offer.0.source');
  throwsValidation(() => offer.normalizeOffer(['basic']), 'offer.0');
});
t('duplicates: a catalog plan once (reported once); no two plans with the same name, any case', () => {
  const twice = throwsValidation(() => offer.normalizeOffer([{ key: 'basic' }, { key: 'smart' }, { key: 'basic' }]), 'offer.2.key', '"Basic Monitoring" is offered twice');
  assert.strictEqual(twice.problems.length, 1);
  throwsValidation(
    () => offer.normalizeOffer([{ key: 'basic' }, { source: 'custom', label: 'basic monitoring', unitCents: 1999 }]),
    'offer.1.label',
    'Two plans are called "basic monitoring"'
  );
  throwsValidation(() => offer.normalizeOffer([{ key: 'basic', label: 'Plan A' }, { key: 'smart', label: 'PLAN A' }]), 'offer.1.label');
});
t('every problem is listed; the first is the message', () => {
  const err = throwsValidation(() => offer.normalizeOffer([{ key: 'premium' }, { source: 'custom', unitCents: 0 }]), 'offer.0.key');
  assert.deepStrictEqual(
    err.problems.map((p) => p.field),
    ['offer.0.key', 'offer.1.label', 'offer.1.unitCents']
  );
});

group('offerQuotes');
t('an empty offer is legacy: every enabled catalog plan, catalog price', () => {
  const rows = offer.offerQuotes({ offer: [] });
  assert.deepStrictEqual(rows, pricing.allQuotes().map((q) => ({ ...q, source: 'catalog', customPrice: false })));
  assert.deepStrictEqual(offer.offerQuotes({}).map((q) => q.package), ['basic', 'smart']);
});
t('quote-shaped rows in offer order: catalog text or overrides, own prices, custom plans; tax from the configured rate', () => {
  const c = {
    status: 'draft',
    offer: [
      { key: 'c_abc123', source: 'custom', label: 'Cottage plan', desc: 'Seasonal', unitCents: 1999 },
      { key: 'smart', source: 'catalog', label: '', desc: '', unitCents: 2999 },
      { key: 'basic', source: 'catalog', label: 'Builder basic', desc: '', unitCents: null },
    ],
  };
  assert.deepStrictEqual(offer.offerQuotes(c), [
    { package: 'c_abc123', label: 'Cottage plan', desc: 'Seasonal', unitCents: 1999, taxBps: 1300, taxLabel: 'HST', taxCents: 260, totalCents: 2259, currency: 'cad', enabled: true, source: 'custom', customPrice: false },
    { package: 'smart', label: 'Smart Monitoring', desc: 'Monitoring + mobile app control & notifications', unitCents: 2999, taxBps: 1300, taxLabel: 'HST', taxCents: 390, totalCents: 3389, currency: 'cad', enabled: true, source: 'catalog', customPrice: true },
    { package: 'basic', label: 'Builder basic', desc: 'Monitoring, no app functionality', unitCents: 2499, taxBps: 1300, taxLabel: 'HST', taxCents: 325, totalCents: 2824, currency: 'cad', enabled: true, source: 'catalog', customPrice: false },
  ]);
  withCatalog(CATALOG, () => {
    const [row] = offer.offerQuotes({ offer: [{ key: 'c_abc123', source: 'custom', label: 'Cottage plan', unitCents: 2000 }] });
    assert.deepStrictEqual([row.taxBps, row.taxLabel, row.taxCents, row.totalCents], [1500, 'GST', 300, 2300]);
  }, { taxBps: 1500, taxLabel: 'GST' });
});
t('a row that can no longer be priced stops the send: invalid_package', () => {
  for (const bad of [{ key: 'gone', source: 'catalog' }, { key: 'c_abc123', source: 'custom', label: 'No price', unitCents: null }]) {
    assert.throws(() => offer.offerQuotes({ offer: [bad] }), (e) => e.code === 'invalid_package' && e.status === 400, JSON.stringify(bad));
  }
});
t('Mongoose documents work like lean objects', () => {
  const doc = new AlarmContract({ number: 'GA-2026-00001', offer: [{ key: 'c_abc123', source: 'custom', label: 'Cottage plan', unitCents: 1999 }] });
  assert.deepStrictEqual(offer.offerQuotes(doc).map((q) => [q.package, q.totalCents]), [['c_abc123', 2259]]);
  assert.deepStrictEqual(offer.offeredKeys(doc), ['c_abc123']);
});

group('offeredKeys / isOfferedKey');
const TABLE = [
  { package: 'smart', label: 'Smart Monitoring', unitCents: 3299, taxBps: 1300, taxCents: 429, totalCents: 3728 },
  { package: 'c_abc123', label: 'Cottage plan', unitCents: 1999, taxBps: 1300, taxCents: 260, totalCents: 2259 },
  { package: 'broken', label: 'No price', unitCents: 0 },
];
t('a draft offers the keys of its quotes: any stored table is ignored, unusable rows left out', () => {
  const draft = { status: 'draft', priceTable: TABLE, offer: [{ key: 'basic', source: 'catalog' }, { key: 'gone', source: 'catalog' }, { key: 'c_zzz999', source: 'custom', label: 'Shop', unitCents: 3000 }] };
  assert.deepStrictEqual(offer.offeredKeys(draft), ['basic', 'c_zzz999']);
  assert.strictEqual(offer.isOfferedKey(draft, 'smart'), false, 'the stale table does not count');
  assert.strictEqual(offer.isOfferedKey(draft, 'c_zzz999'), true);
  assert.deepStrictEqual(offer.offeredKeys({ status: 'draft' }), ['basic', 'smart'], 'empty offer: the enabled catalog');
  assert.deepStrictEqual(offer.offeredKeys({ envelope: { status: null }, offer: [{ key: 'smart', source: 'catalog' }] }), ['smart'], 'no status, no envelope = draft');
});
t('sent or later: the frozen table (priced rows only), else the offer', () => {
  const sent = { status: 'sent', priceTable: TABLE, offer: [{ key: 'basic', source: 'catalog' }] };
  assert.deepStrictEqual(offer.offeredKeys(sent), ['smart', 'c_abc123']);
  assert.strictEqual(offer.isOfferedKey(sent, 'basic'), false);
  assert.strictEqual(offer.isOfferedKey(sent, 'broken'), false);
  const noTable = { status: 'awaiting_payment', offer: [{ key: 'c_abc123', source: 'custom', label: 'Cottage plan', unitCents: 1999 }] };
  assert.deepStrictEqual(offer.offeredKeys(noTable), ['c_abc123']);
  assert.strictEqual(offer.isOfferedKey({ envelope: { status: 'completed' }, offer: noTable.offer }, 'c_abc123'), true);
});
t('legacy (no table, no offer): any configured catalog key, as before offers', () => {
  withCatalog(CATALOG, () => {
    const legacy = { status: 'awaiting_payment' };
    assert.deepStrictEqual(offer.offeredKeys(legacy), ['basic', 'smart', 'old']);
    for (const k of ['basic', 'smart', 'old']) assert.strictEqual(offer.isOfferedKey(legacy, k), true, k);
    for (const k of ['c_abc123', 'premium', '', null, 7]) assert.strictEqual(offer.isOfferedKey(legacy, k), false, String(k));
  });
});

group('hasSignedPackage');
t('a catalog key, a priced table row or an offer row; nothing else', () => {
  assert.strictEqual(offer.hasSignedPackage(null), false);
  assert.strictEqual(offer.hasSignedPackage({ package: null }), false);
  assert.strictEqual(offer.hasSignedPackage({ package: '' }), false);
  assert.strictEqual(offer.hasSignedPackage({ package: 'basic' }), true);
  assert.strictEqual(offer.hasSignedPackage({ package: 'c_abc123', priceTable: TABLE }), true);
  assert.strictEqual(offer.hasSignedPackage({ package: 'broken', priceTable: TABLE }), false, 'a table row without a price');
  assert.strictEqual(offer.hasSignedPackage({ package: 'c_abc123', offer: [{ key: 'c_abc123', source: 'custom' }] }), true);
  assert.strictEqual(offer.hasSignedPackage({ package: 'c_abc123' }), false);
  assert.strictEqual(offer.hasSignedPackage({ package: 'premium', priceTable: TABLE, offer: [] }), false);
});

group('labelsFor');
t('snapshot → table row → offer row → catalog → key; custom plans group as "Custom plan"', () => {
  const offerRows = [{ key: 'c_abc123', source: 'custom', label: 'Cottage plan (offer)', unitCents: 1999 }];
  assert.deepStrictEqual(offer.labelsFor({ package: 'c_abc123', pricing: { label: 'Cottage plan (signed)', taxLabel: 'GST' }, priceTable: TABLE, offer: offerRows }), {
    packageLabel: 'Cottage plan (signed)',
    taxLabel: 'GST',
    isCustom: true,
    groupKey: 'custom',
    groupLabel: offer.CUSTOM_PLAN_LABEL,
  });
  assert.strictEqual(offer.labelsFor({ package: 'c_abc123', priceTable: TABLE, offer: offerRows }).packageLabel, 'Cottage plan');
  assert.strictEqual(offer.labelsFor({ package: 'c_abc123', offer: offerRows }).packageLabel, 'Cottage plan (offer)');
  assert.strictEqual(offer.labelsFor({ package: 'c_abc123' }).packageLabel, 'c_abc123');
  assert.deepStrictEqual(offer.labelsFor({ package: 'smart' }), { packageLabel: 'Smart Monitoring', taxLabel: 'HST', isCustom: false, groupKey: 'smart', groupLabel: 'Smart Monitoring' });
  assert.deepStrictEqual(offer.labelsFor({}), { packageLabel: '', taxLabel: 'HST', isCustom: false, groupKey: '', groupLabel: '' });
  assert.strictEqual(offer.CUSTOM_PLAN_LABEL, 'Custom plan');
});

group('defaultOffer (Setting.alarm.offerDefaults)');
t('enabled catalog plans in catalog order, at most 6; empty or none left = [] (legacy)', () => {
  withCatalog(CATALOG, () => {
    assert.deepStrictEqual(offer.defaultOffer([]), []);
    assert.deepStrictEqual(offer.defaultOffer(undefined), []);
    assert.deepStrictEqual(offer.defaultOffer(['smart', 'basic', 'smart']).map((r) => r.key), ['basic', 'smart']);
    assert.deepStrictEqual(offer.defaultOffer(['old', 'premium']), []);
    assert.deepStrictEqual(offer.defaultOffer(['smart'])[0], { key: 'smart', source: 'catalog', label: '', desc: '', unitCents: null });
  });
  const many = Array.from({ length: 8 }, (_, i) => ({ key: `plan${i}`, label: `Plan ${i}`, unitCents: 1000 + i, enabled: true }));
  assert.strictEqual(offer.defaultOffer(many.map((p) => p.key), { catalog: many }).length, 6);
});

group('AlarmContract.package validator');
const base = () => ({ number: 'GA-2026-00001', project: oid(1), lot: oid(2), purchasers: [{ name: 'Jane Example', email: 'jane@example.com' }] });
const packageError = (extra) => {
  const err = new AlarmContract({ ...base(), ...extra }).validateSync();
  return err && err.errors && err.errors.package ? err.errors.package.message : null;
};
t('null, a catalog key, or a key this contract offers or printed', () => {
  assert.strictEqual(packageError({}), null);
  assert.strictEqual(packageError({ package: null }), null);
  assert.strictEqual(packageError({ package: 'basic' }), null);
  assert.strictEqual(packageError({ package: 'c_abc123', offer: [{ key: 'c_abc123', source: 'custom', label: 'Cottage plan', unitCents: 1999 }] }), null);
  assert.strictEqual(packageError({ package: 'retired', priceTable: [{ package: 'retired', label: 'Retired plan', unitCents: 1999 }] }), null);
  assert.strictEqual(packageError({ package: 'c_abc123' }), 'Unknown monitoring package "c_abc123"');
  assert.strictEqual(packageError({ package: 'premium' }), 'Unknown monitoring package "premium"');
  assert.strictEqual(packageError({ package: 'premium', offer: [{ key: 'c_abc123', source: 'custom' }] }), 'Unknown monitoring package "premium"');
});
t('as an update validator (runValidators: no document) a custom key is judged on its shape', () => {
  const { validator } = AlarmContract.schema.path('package').validators.find((v) => typeof v.validator === 'function');
  const query = AlarmContract.find();
  assert.strictEqual(validator.call(query, 'c_abc123'), true);
  assert.strictEqual(validator.call(query, 'basic'), true);
  assert.strictEqual(validator.call(query, 'premium'), false);
  assert.strictEqual(validator.call(query, null), true);
});
t('offer rows: source enum, unitCents null by default, no _id', () => {
  const doc = new AlarmContract({ ...base(), offer: [{ key: 'basic' }] });
  assert.deepStrictEqual(doc.toObject().offer, [{ key: 'basic', source: 'catalog', label: '', desc: '', unitCents: null }]);
  const err = new AlarmContract({ ...base(), offer: [{ key: 'x', source: 'bundle' }] }).validateSync();
  assert.ok(err && err.errors['offer.0.source']);
});

group('signers.ANCHORS: plan rows and the company signature');
t('packageFor(n) = \\gpk<n>\\ for a 1-based row; anything else throws', () => {
  assert.strictEqual(ANCHORS.packageFor(1), '\\gpk1\\');
  assert.strictEqual(ANCHORS.packageFor(12), '\\gpk12\\');
  for (const bad of [0, -1, 1.5, '1', null, undefined, NaN]) assert.throws(() => ANCHORS.packageFor(bad), RangeError, String(bad));
});
t('company anchors; the signer anchors are unchanged and the legacy plan anchors are gone', () => {
  assert.strictEqual(ANCHORS.companySignHere, '\\gcsig\\');
  assert.strictEqual(ANCHORS.companyName, '\\gcnam\\');
  assert.strictEqual(ANCHORS.companyDate, '\\gcdat\\');
  // The two fixed plan anchors of the first agreements are gone: every plan
  // is a row (packageFor), and completion reads the radio group, not anchors.
  assert.strictEqual(ANCHORS.packageBasic, undefined);
  assert.strictEqual(ANCHORS.packageSmart, undefined);
  assert.strictEqual(ANCHORS.signHere(2), '\\gsig2\\');
  assert.strictEqual(ANCHORS.fullName(2), '\\gnam2\\');
  assert.strictEqual(ANCHORS.dateSigned(2), '\\gdat2\\');
  assert.ok(Object.isFrozen(ANCHORS));
});
t('no anchor is found inside another (DocuSign matches anchors as substrings)', () => {
  const all = [ANCHORS.companySignHere, ANCHORS.companyName, ANCHORS.companyDate];
  for (let n = 1; n <= 12; n += 1) all.push(ANCHORS.packageFor(n));
  for (let n = 1; n <= 10; n += 1) all.push(ANCHORS.signHere(n), ANCHORS.fullName(n), ANCHORS.dateSigned(n));
  assert.strictEqual(new Set(all).size, all.length);
  for (const a of all) for (const b of all) if (a !== b) assert.ok(!b.includes(a), `${a} inside ${b}`);
});

module.exports = done();
