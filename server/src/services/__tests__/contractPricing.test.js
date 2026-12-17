/**
 * Monitoring prices: 13% HST added on top, rounded the way Stripe rounds a
 * one-line invoice; the configurable package list (configure / validate /
 * defaults) and the boot hook. No DB or network (Setting.findOne is stubbed).
 */
const assert = require('assert');
const { t, group, done } = require('./contractHarness')(__filename);
const pricing = require('../contracts/pricing');

// Every group below ends on the defaults so the files that run after this one
// (stripe, emails, pdf) see the two code packages.
const reset = () => pricing.resetToDefaults();

group('quote');
t('basic: 2499 + 325 HST = 2824', () => {
  const q = pricing.quote('basic');
  assert.strictEqual(q.unitCents, 2499);
  assert.strictEqual(q.taxCents, 325);
  assert.strictEqual(q.totalCents, 2824);
  assert.strictEqual(q.taxBps, 1300);
  assert.strictEqual(q.taxLabel, 'HST');
  assert.strictEqual(q.currency, 'cad');
  assert.strictEqual(q.enabled, true);
});
t('smart: 3299 + 429 HST = 3728', () => {
  const q = pricing.quote('smart');
  assert.strictEqual(q.unitCents, 3299);
  assert.strictEqual(q.taxCents, 429);
  assert.strictEqual(q.totalCents, 3728);
});
t('unknown packages are rejected with invalid_package', () => {
  for (const bad of ['premium', '', null, undefined, 'BASIC', 'toString', '__proto__']) {
    assert.throws(() => pricing.quote(bad), (e) => e.code === 'invalid_package' && e.status === 400);
    assert.strictEqual(pricing.isValidPackage(bad), false);
    assert.strictEqual(pricing.isPackageEnabled(bad), false);
  }
});
t('pricingFor gives the stored subdocument shape', () => {
  assert.deepStrictEqual(pricing.pricingFor('smart'), {
    unitCents: 3299,
    taxBps: 1300,
    taxCents: 429,
    totalCents: 3728,
    currency: 'cad',
  });
});
t('allQuotes lists basic then smart', () => {
  assert.deepStrictEqual(
    pricing.allQuotes().map((q) => q.package),
    ['basic', 'smart']
  );
});
t('taxFor rounds half up to the cent', () => {
  assert.strictEqual(pricing.taxFor(2499), 325); // 324.87
  assert.strictEqual(pricing.taxFor(3299), 429); // 428.87
  assert.strictEqual(pricing.taxFor(50), 7); // 6.5 → 7
  assert.strictEqual(pricing.taxFor(2499, 1500), 375); // explicit bps still wins
});
t('lookup keys match the Stripe bootstrap names', () => {
  assert.strictEqual(pricing.PACKAGES.basic.lookupKey, 'genius_monitoring_basic_monthly');
  assert.strictEqual(pricing.PACKAGES.smart.lookupKey, 'genius_monitoring_smart_monthly');
});
t('DEFAULT_PACKAGES are the two code-sheet packages, frozen, and getTax is 13% HST', () => {
  assert.deepStrictEqual(
    pricing.DEFAULT_PACKAGES.map((p) => [p.key, p.label, p.unitCents, p.lookupKey, p.enabled]),
    [
      ['basic', 'Basic Monitoring', 2499, 'genius_monitoring_basic_monthly', true],
      ['smart', 'Smart Monitoring', 3299, 'genius_monitoring_smart_monthly', true],
    ]
  );
  assert.ok(Object.isFrozen(pricing.DEFAULT_PACKAGES) && Object.isFrozen(pricing.DEFAULT_PACKAGES[0]));
  assert.deepStrictEqual(pricing.getTax(), { taxBps: 1300, taxLabel: 'HST' });
  assert.strictEqual(pricing.getCurrency(), 'cad');
  assert.strictEqual(pricing.getConfig().source, 'default');
});

group('fmtCad / describeQuote');
t('formats cents as Canadian dollars', () => {
  assert.strictEqual(pricing.fmtCad(2824), '$28.24');
  assert.strictEqual(pricing.fmtCad(0), '$0.00');
  assert.strictEqual(pricing.fmtCad(123456), '$1,234.56');
});
t('blank for missing amounts', () => {
  assert.strictEqual(pricing.fmtCad(null), '');
  assert.strictEqual(pricing.fmtCad(undefined), '');
  assert.strictEqual(pricing.fmtCad('x'), '');
});
t('describeQuote spells out the HST', () => {
  assert.strictEqual(pricing.describeQuote('basic'), 'Basic Monitoring – $24.99/month + 13% HST ($3.25) = $28.24/month');
});
t('formatTaxRate trims trailing zeros', () => {
  assert.strictEqual(pricing.formatTaxRate(1300), '13%');
  assert.strictEqual(pricing.formatTaxRate(1350), '13.5%');
  assert.strictEqual(pricing.formatTaxRate(1325), '13.25%');
  assert.strictEqual(pricing.formatTaxRate(0), '0%');
});

group('validatePackagesInput');
t('cleans a good list: lowercases keys, auto lookup key, enabled default, trims features', () => {
  const { packages, problems } = pricing.validatePackagesInput([
    { key: ' Basic ', label: ' Basic Monitoring ', desc: 'x', unitCents: '2499' },
    { key: 'pro_plus', label: 'Pro', unitCents: 4999, enabled: false, features: [' Cameras ', '', 'App'], lookupKey: 'my_pro', stripePriceId: 'price_123' },
  ]);
  assert.deepStrictEqual(problems, []);
  assert.deepStrictEqual(packages, [
    { key: 'basic', label: 'Basic Monitoring', desc: 'x', unitCents: 2499, lookupKey: 'genius_monitoring_basic_monthly', stripePriceId: '', enabled: true, features: [] },
    { key: 'pro_plus', label: 'Pro', desc: '', unitCents: 4999, lookupKey: 'my_pro', stripePriceId: 'price_123', enabled: false, features: ['Cameras', 'App'] },
  ]);
});
t('accepts mongoose-style rows (toObject) and string booleans', () => {
  const row = { toObject: () => ({ key: 'basic', label: 'B', unitCents: 2499, enabled: 'false' }) };
  const { packages, problems } = pricing.validatePackagesInput([row, { key: 'smart', label: 'S', unitCents: 3299, enabled: 'true' }]);
  assert.deepStrictEqual(problems, []);
  assert.strictEqual(packages[0].enabled, false);
  assert.strictEqual(packages[1].enabled, true);
});
t('rejects bad keys, duplicates, prices out of range, bad ids, missing labels', () => {
  const { problems } = pricing.validatePackagesInput([
    { key: '12ab', label: 'Numeric-first key', unitCents: 2499 },
    { key: 'Has Space', label: 'Space', unitCents: 2499 },
    { key: 'dup', label: 'One', unitCents: 99 },
    { key: 'dup', label: 'Two', unitCents: 100001 },
    { key: 'nolabel', label: '  ', unitCents: 2499 },
    { key: 'badid', label: 'Bad id', unitCents: 2499, stripePriceId: 'cus_123' },
    { key: 'badlookup', label: 'Bad lookup', unitCents: 2499, lookupKey: 'has space' },
    { key: 'frac', label: 'Fraction', unitCents: 24.99 },
    { key: 'feat', label: 'Features', unitCents: 2499, features: 'not a list' },
  ]);
  const fields = problems.map((p) => p.field);
  for (const f of ['packages.0.key', 'packages.1.key', 'packages.2.unitCents', 'packages.3.key', 'packages.3.unitCents', 'packages.4.label', 'packages.5.stripePriceId', 'packages.6.lookupKey', 'packages.7.unitCents', 'packages.8.features']) {
    assert.ok(fields.includes(f), `expected a problem on ${f}: ${fields.join(', ')}`);
  }
  assert.ok(problems.every((p) => typeof p.message === 'string' && p.message.length));
});
t('at least one enabled package; non-list / empty / too long lists', () => {
  assert.strictEqual(pricing.validatePackagesInput([{ key: 'a1', label: 'A', unitCents: 2499, enabled: false }]).problems[0].message, 'At least one package must be enabled');
  assert.strictEqual(pricing.validatePackagesInput(null).problems[0].field, 'packages');
  assert.strictEqual(pricing.validatePackagesInput([]).problems[0].field, 'packages');
  assert.strictEqual(pricing.validatePackagesInput('basic').problems[0].field, 'packages');
  const many = Array.from({ length: 13 }, (_, i) => ({ key: `p${i}`, label: `P${i}`, unitCents: 2499 }));
  assert.ok(/At most 12/.test(pricing.validatePackagesInput(many).problems[0].message));
  assert.strictEqual(pricing.validatePackagesInput([null, 5]).problems.length, 2);
});
t('catalog keys may not start with c_ (reserved for the plans made for one client, §2.1)', () => {
  assert.strictEqual(pricing.RESERVED_KEY_PREFIX, 'c_');
  const { problems } = pricing.validatePackagesInput([
    { key: 'basic', label: 'Basic', unitCents: 2499 },
    { key: 'c_ab12cd', label: 'Looks custom', unitCents: 2750 },
    { key: 'C_Cottage', label: 'Upper case too', unitCents: 2750 },
    { key: 'cottage', label: 'Starts with c but no underscore', unitCents: 2750 },
    { key: 'co_op', label: 'Underscore later', unitCents: 2750 },
  ]);
  assert.deepStrictEqual(problems.map((p) => p.field), ['packages.1.key', 'packages.2.key']);
  assert.ok(problems.every((p) => /reserved for custom plans/.test(p.message)));
  // The combined Settings validator reports it on the same field.
  const v = pricing.validatePricingInput({ packages: [{ key: 'c_zz99yy', label: 'Z', unitCents: 2499 }] });
  assert.deepStrictEqual(v.problems.map((p) => p.field), ['packages.0.key']);
  // configure() refuses it and keeps the live list.
  const before = pricing.getPackages().map((p) => p.key);
  assert.throws(() => pricing.configure({ packages: [{ key: 'c_ab12cd', label: 'X', unitCents: 2499 }] }), { code: 'validation_failed' });
  assert.deepStrictEqual(pricing.getPackages().map((p) => p.key), before);
});
t('duplicate lookup keys are a problem', () => {
  const { problems } = pricing.validatePackagesInput([
    { key: 'a1', label: 'A', unitCents: 2499, lookupKey: 'same' },
    { key: 'b1', label: 'B', unitCents: 2499, lookupKey: 'same' },
  ]);
  assert.strictEqual(problems.length, 1);
  assert.strictEqual(problems[0].field, 'packages.1.lookupKey');
});
t('validateTaxInput / validatePricingInput', () => {
  assert.deepStrictEqual(pricing.validateTaxInput({}), { taxBps: 1300, taxLabel: 'HST', problems: [] });
  assert.deepStrictEqual(pricing.validateTaxInput({ taxBps: '1500', taxLabel: ' GST ' }), { taxBps: 1500, taxLabel: 'GST', problems: [] });
  assert.strictEqual(pricing.validateTaxInput({ taxBps: 13 }).taxBps, 13);
  assert.strictEqual(pricing.validateTaxInput({ taxBps: 5001 }).problems[0].field, 'taxBps');
  assert.strictEqual(pricing.validateTaxInput({ taxBps: 12.5 }).problems[0].field, 'taxBps');
  assert.strictEqual(pricing.validateTaxInput({ taxBps: -1 }).problems[0].field, 'taxBps');
  assert.strictEqual(pricing.validateTaxInput({ taxLabel: '' }).problems[0].field, 'taxLabel');
  const v = pricing.validatePricingInput({ packages: [{ key: 'x1', label: 'X', unitCents: 50 }], taxBps: 9999 });
  assert.deepStrictEqual(v.problems.map((p) => p.field), ['packages.0.unitCents', 'taxBps']);
});

group('configure');
t('replaces the live list in place: quotes, PACKAGES / PACKAGE_KEYS references, tax', () => {
  const PACKAGES = pricing.PACKAGES;
  const KEYS = pricing.PACKAGE_KEYS;
  try {
    const cfg = pricing.configure({
      packages: [
        { key: 'basic', label: 'Basic Plus', unitCents: 2999 },
        { key: 'elite', label: 'Elite', desc: 'Cameras too', unitCents: 5999, enabled: false },
      ],
      taxBps: 1500,
      taxLabel: 'Tax',
    });
    assert.strictEqual(cfg.source, 'settings');
    assert.strictEqual(pricing.PACKAGES, PACKAGES, 'same object');
    assert.strictEqual(pricing.PACKAGE_KEYS, KEYS, 'same array');
    assert.deepStrictEqual(KEYS, ['basic', 'elite']);
    assert.deepStrictEqual(Object.keys(PACKAGES), ['basic', 'elite']);
    assert.strictEqual(pricing.isValidPackage('smart'), false, 'smart is gone');
    const q = pricing.quote('basic');
    assert.deepStrictEqual([q.label, q.unitCents, q.taxBps, q.taxCents, q.totalCents, q.taxLabel], ['Basic Plus', 2999, 1500, 450, 3449, 'Tax']);
    assert.deepStrictEqual(pricing.pricingFor('elite'), { unitCents: 5999, taxBps: 1500, taxCents: 900, totalCents: 6899, currency: 'cad' });
    assert.deepStrictEqual(pricing.getTax(), { taxBps: 1500, taxLabel: 'Tax' });
    assert.strictEqual(pricing.taxFor(10000), 1500, 'default bps follows the configuration');
    assert.strictEqual(pricing.describeQuote('elite'), 'Elite – $59.99/month + 15% Tax ($9.00) = $68.99/month');
    assert.strictEqual(PACKAGES.basic.lookupKey, 'genius_monitoring_basic_monthly');
    assert.ok(Object.isFrozen(PACKAGES.basic));
  } finally {
    reset();
  }
});
t('disabled packages: valid (existing contracts keep validating) but not offered', () => {
  try {
    pricing.configure({ packages: [{ key: 'basic', label: 'B', unitCents: 2499 }, { key: 'old', label: 'Old', unitCents: 1999, enabled: false }] });
    assert.strictEqual(pricing.isValidPackage('old'), true);
    assert.strictEqual(pricing.isPackageEnabled('old'), false);
    assert.strictEqual(pricing.isPackageEnabled('basic'), true);
    assert.deepStrictEqual(pricing.allQuotes().map((q) => q.package), ['basic']);
    assert.deepStrictEqual(pricing.allQuotes({ includeDisabled: true }).map((q) => q.package), ['basic', 'old']);
    assert.deepStrictEqual(pricing.getPackages().map((p) => p.key), ['basic', 'old']);
    assert.deepStrictEqual(pricing.getPackages({ includeDisabled: false }).map((p) => p.key), ['basic']);
    assert.strictEqual(pricing.getPackage('old').enabled, false);
    assert.strictEqual(pricing.getPackage('nope'), null);
  } finally {
    reset();
  }
});
t('getPackages / getPackage return copies', () => {
  const a = pricing.getPackages();
  a[0].label = 'mutated';
  a[0].features.push('x');
  assert.strictEqual(pricing.PACKAGES.basic.label, 'Basic Monitoring');
  assert.strictEqual(pricing.PACKAGES.basic.features.length, 0);
  const p = pricing.getPackage('basic');
  p.unitCents = 1;
  assert.strictEqual(pricing.quote('basic').unitCents, 2499);
});
t('bad input throws validation_failed and leaves the live list untouched', () => {
  assert.throws(() => pricing.configure({ packages: [{ key: 'x1', label: 'X', unitCents: 1 }] }), (e) => e.code === 'validation_failed' && e.status === 400 && e.problems.length === 1 && e.field === 'packages.0.unitCents');
  assert.throws(() => pricing.configure({ taxBps: 99999 }), (e) => e.code === 'validation_failed');
  assert.throws(() => pricing.configure({ currency: 'dollars' }), (e) => e.code === 'validation_failed');
  assert.deepStrictEqual(pricing.PACKAGE_KEYS, ['basic', 'smart']);
  assert.deepStrictEqual(pricing.getTax(), { taxBps: 1300, taxLabel: 'HST' });
});
t('empty / missing packages mean the defaults; configure(DEFAULT) and resetToDefaults revert', () => {
  try {
    pricing.configure({ packages: [{ key: 'solo', label: 'Solo', unitCents: 1000 }], taxBps: 500, taxLabel: 'GST' });
    assert.deepStrictEqual(pricing.PACKAGE_KEYS, ['solo']);
    pricing.configure({ packages: [] });
    assert.deepStrictEqual(pricing.PACKAGE_KEYS, ['basic', 'smart']);
    assert.strictEqual(pricing.getConfig().source, 'default');
    assert.deepStrictEqual(pricing.getTax(), { taxBps: 1300, taxLabel: 'HST' }, 'missing tax fields = defaults');
    pricing.configure({ packages: [{ key: 'solo', label: 'Solo', unitCents: 1000 }] });
    pricing.configure({ packages: pricing.DEFAULT_PACKAGES, taxBps: 1300, taxLabel: 'HST' });
    assert.strictEqual(pricing.quote('smart').totalCents, 3728);
    pricing.configure({ packages: [{ key: 'solo', label: 'Solo', unitCents: 1000 }] });
    pricing.resetToDefaults();
    assert.strictEqual(pricing.quote('basic').totalCents, 2824);
  } finally {
    reset();
  }
});
t('configureFromSetting reads Setting.alarm (lean docs without defaults included)', () => {
  try {
    pricing.configureFromSetting({ alarm: { packages: [{ key: 'basic', label: 'B', unitCents: 2599 }], taxBps: 1300, taxLabel: 'HST' } });
    assert.strictEqual(pricing.quote('basic').unitCents, 2599);
    pricing.configureFromSetting({ alarm: {} });
    assert.strictEqual(pricing.getConfig().source, 'default');
    pricing.configureFromSetting(null);
    assert.deepStrictEqual(pricing.PACKAGE_KEYS, ['basic', 'smart']);
    // Mongoose-style: toObject on the group and on each row.
    pricing.configureFromSetting({ alarm: { toObject: () => ({ packages: [{ toObject: () => ({ key: 'smart', label: 'S', unitCents: 3399 }) }], taxBps: 1400, taxLabel: 'HST' }) } });
    assert.strictEqual(pricing.quote('smart').unitCents, 3399);
    assert.strictEqual(pricing.getTax().taxBps, 1400);
  } finally {
    reset();
  }
});

group('loadConfiguredPricing (boot hook)');
const Setting = require('../../models/Setting');
const realFindOne = Setting.findOne;
const stubFindOne = (impl) => {
  Setting.findOne = () => ({ select: () => ({ lean: impl }) });
};
t('configures from the stored setting', async () => {
  try {
    stubFindOne(async () => ({ alarm: { packages: [{ key: 'basic', label: 'Boot', unitCents: 2799 }], taxBps: 1300, taxLabel: 'HST' } }));
    await pricing.loadConfiguredPricing();
    assert.strictEqual(pricing.quote('basic').label, 'Boot');
    assert.strictEqual(pricing.getConfig().source, 'settings');
  } finally {
    Setting.findOne = realFindOne;
    reset();
  }
});
t('no setting / empty packages → defaults; a read failure or bad data never throws and keeps the current list', async () => {
  const warn = console.warn;
  const warned = [];
  console.warn = (...a) => warned.push(a.join(' '));
  try {
    stubFindOne(async () => null);
    await pricing.loadConfiguredPricing();
    assert.strictEqual(pricing.getConfig().source, 'default');
    stubFindOne(async () => ({ alarm: { packages: [] } }));
    await pricing.loadConfiguredPricing();
    assert.deepStrictEqual(pricing.PACKAGE_KEYS, ['basic', 'smart']);
    stubFindOne(async () => {
      throw new Error('db down');
    });
    await pricing.loadConfiguredPricing();
    assert.deepStrictEqual(pricing.PACKAGE_KEYS, ['basic', 'smart']);
    stubFindOne(async () => ({ alarm: { packages: [{ key: '!!', label: '', unitCents: 0 }] } }));
    await pricing.loadConfiguredPricing();
    assert.deepStrictEqual(pricing.PACKAGE_KEYS, ['basic', 'smart']);
    assert.strictEqual(warned.length, 2);
  } finally {
    console.warn = warn;
    Setting.findOne = realFindOne;
    reset();
  }
});

group('configVersion');
t('bumps only when a configure() actually changes the list, the tax or the currency', () => {
  try {
    const v0 = pricing.configVersion();
    assert.ok(Number.isInteger(v0) && v0 >= 1, 'the initial configure({}) counts');
    pricing.configure({});
    assert.strictEqual(pricing.configVersion(), v0, 'a no-op reload is not a change');
    pricing.configure({ packages: pricing.DEFAULT_PACKAGES, taxBps: 1300, taxLabel: 'HST' });
    assert.strictEqual(pricing.configVersion(), v0, 'the defaults spelled out are the same configuration');
    pricing.configure({ packages: [{ key: 'basic', label: 'B', unitCents: 2599 }] });
    assert.strictEqual(pricing.configVersion(), v0 + 1);
    assert.strictEqual(pricing.getConfig().version, v0 + 1);
    assert.ok(pricing.getConfig().updatedAt instanceof Date);
    pricing.configure({ packages: [{ key: 'basic', label: 'B', unitCents: 2599 }] });
    assert.strictEqual(pricing.configVersion(), v0 + 1, 'same list again: unchanged');
    pricing.configure({ packages: [{ key: 'basic', label: 'B', unitCents: 2599 }], taxBps: 1500 });
    assert.strictEqual(pricing.configVersion(), v0 + 2, 'a tax change counts');
    assert.throws(() => pricing.configure({ taxBps: 99999 }));
    assert.strictEqual(pricing.configVersion(), v0 + 2, 'a rejected configure does not count');
    pricing.resetToDefaults();
    assert.strictEqual(pricing.configVersion(), v0 + 3);
  } finally {
    reset();
  }
});

group('packageSigningProblems');
const SIGNABLE = ['basic', 'smart'];
const both = [
  { key: 'basic', label: 'Basic', enabled: true },
  { key: 'smart', label: 'Smart', enabled: true },
];
t('null signable keys (the signing flow builds its radios from the list) → never a problem', () => {
  assert.deepStrictEqual(pricing.packageSigningProblems([{ key: 'premium', enabled: true }], null), []);
  assert.deepStrictEqual(pricing.packageSigningProblems([], undefined), []);
});
t('exactly the signable keys enabled → fine; a disabled extra package is fine too', () => {
  assert.deepStrictEqual(pricing.packageSigningProblems(both, SIGNABLE), []);
  assert.deepStrictEqual(pricing.packageSigningProblems([...both, { key: 'legacy', label: 'Legacy', enabled: false }], SIGNABLE), []);
  assert.deepStrictEqual(pricing.packageSigningProblems([both[1], both[0]], SIGNABLE), [], 'order does not matter');
  assert.deepStrictEqual(pricing.packageSigningProblems([{ key: 'basic' }, { key: 'smart' }], SIGNABLE), [], 'enabled defaults to true');
});
t('a disabled or missing signable key, or an enabled extra package, is a problem on its row', () => {
  const disabled = pricing.packageSigningProblems([both[0], { ...both[1], enabled: false }], SIGNABLE);
  assert.strictEqual(disabled.length, 1);
  assert.strictEqual(disabled[0].field, 'packages.1.enabled');
  assert.ok(/"Smart" must stay enabled/.test(disabled[0].message), disabled[0].message);
  const missing = pricing.packageSigningProblems([both[0]], SIGNABLE);
  assert.deepStrictEqual(missing.map((p) => p.field), ['packages']);
  assert.ok(/"smart" package must stay in the list/.test(missing[0].message));
  const extra = pricing.packageSigningProblems([...both, { key: 'premium', label: 'Premium', unitCents: 4999, enabled: true }], SIGNABLE);
  assert.strictEqual(extra.length, 1);
  assert.strictEqual(extra[0].field, 'packages.2.enabled');
  assert.ok(/"Premium" cannot be offered yet/.test(extra[0].message) && /"basic" and "smart"/.test(extra[0].message), extra[0].message);
  const everything = pricing.packageSigningProblems([{ key: 'premium', enabled: true }], SIGNABLE);
  assert.strictEqual(everything.length, 3, 'extra enabled + two missing');
  assert.strictEqual(pricing.packageSigningProblems('nope', SIGNABLE).length, 2, 'a non-list misses every signable key');
  // Mongoose-style rows work too.
  assert.deepStrictEqual(pricing.packageSigningProblems([{ toObject: () => both[0] }, { toObject: () => both[1] }], SIGNABLE), []);
});

group('watchConfiguredPricing');
t('re-reads the setting on a timer, only a real change bumps the version; stop() ends it', async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Poll for a condition (deadline 3 s) instead of trusting fixed sleeps on a loaded machine.
  const waitFor = async (cond, what) => {
    const deadline = Date.now() + 3000;
    while (!cond()) {
      if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
      await sleep(5);
    }
  };
  let stored = { alarm: { packages: [{ key: 'basic', label: 'Watched', unitCents: 2699 }], taxBps: 1300, taxLabel: 'HST' } };
  let reads = 0;
  try {
    stubFindOne(async () => {
      reads += 1;
      return stored;
    });
    const v0 = pricing.configVersion();
    const stop = pricing.watchConfiguredPricing({ intervalMs: 10 });
    assert.strictEqual(typeof stop, 'function');
    await waitFor(() => pricing.quote('basic').label === 'Watched', 'the first reload');
    await waitFor(() => reads >= 3, 'a few more ticks');
    assert.strictEqual(pricing.configVersion(), v0 + 1, 'several reloads of the same setting bump once');
    stored = { alarm: { packages: [{ key: 'basic', label: 'Changed', unitCents: 2799 }] } };
    await waitFor(() => pricing.quote('basic').label === 'Changed', 'the change to be picked up');
    assert.strictEqual(pricing.configVersion(), v0 + 2);
    stop();
    const readsAtStop = reads;
    stored = { alarm: { packages: [{ key: 'basic', label: 'After stop', unitCents: 2899 }] } };
    await sleep(50);
    assert.strictEqual(pricing.quote('basic').label, 'Changed', 'stopped watcher reads nothing');
    assert.ok(reads <= readsAtStop + 1, 'at most one in-flight read after stop');
    // Idempotent: a second watcher replaces the first; stopWatchingConfiguredPricing is safe to repeat.
    pricing.watchConfiguredPricing({ intervalMs: 10 });
    pricing.watchConfiguredPricing({ intervalMs: 10 });
    pricing.stopWatchingConfiguredPricing();
    pricing.stopWatchingConfiguredPricing();
  } finally {
    pricing.stopWatchingConfiguredPricing();
    Setting.findOne = realFindOne;
    reset();
  }
});

module.exports = done();
