/**
 * scripts/stripeSharedCustomers.js (W10): the read-only report of Stripe
 * customers used by the agreements of more than one household. The grouping
 * is pure and uses billing.sameSigners, the rule that keeps a customer from
 * one agreement to the next. The report reads with find() only, never
 * writes and never calls Stripe. Fictional data; no database.
 *
 * Run: node server/src/services/__tests__/contractStripeSharedCustomers.test.js
 * (also part of npm run test:contracts).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { t, group, done } = require('./contractHarness')(__filename);
const script = require('../../scripts/stripeSharedCustomers');
const billing = require('../contracts/billing');

const D = (iso) => new Date(iso);
let n = 0;
const row = (o = {}) => ({
  _id: `64b00000000000000000${String((n += 1)).padStart(4, '0')}`,
  number: `GA-2026-${String(n).padStart(5, '0')}`,
  status: 'active',
  isCurrent: true,
  clientType: 'custom',
  property: { address: '14 Example St', city: 'Toronto' },
  purchasers: [{ role: 'buyer', name: 'Jane Example', email: 'jane@example.com' }],
  createdAt: D('2026-11-03T15:00:00Z'),
  billing: { customerId: 'cus_Example1', subscriptionId: '' },
  ...o,
});

group('sharedCustomers (pure)');
t('one household on a customer (a restart, the same signers in any order or case) is not shared', () => {
  const a = row({ purchasers: [{ name: 'Jane Example', email: 'Jane@Example.com' }, { name: 'Sam Example', email: 'sam@example.com' }] });
  const b = row({ status: 'canceled', isCurrent: false, purchasers: [{ name: 'Sam Example', email: 'sam@example.com ' }, { name: 'Jane Example', email: 'jane@example.com' }] });
  assert.strictEqual(billing.sameSigners(a.purchasers, b.purchasers), true, 'the billing rule says one household');
  assert.deepStrictEqual(script.sharedCustomers([a, b]), []);
  // A co-buyer who does not sign is not part of the test (billing's rule).
  const c = row({ purchasers: [...a.purchasers, { name: 'Alex Example', email: 'alex@example.com', signs: false }] });
  assert.deepStrictEqual(script.sharedCustomers([a, c]), []);
});
t('two households on one customer are listed, oldest agreement first; other customers and rows without an id are left out', () => {
  const old = row({ number: 'GA-2026-00012', createdAt: D('2026-06-01T15:00:00Z'), status: 'canceled', purchasers: [{ name: 'Jane Example', email: 'jane@example.com' }] });
  const next = row({ number: 'GA-2026-00031', createdAt: D('2026-12-01T15:00:00Z'), billing: { customerId: 'cus_Example1', subscriptionId: 'sub_Example1' }, purchasers: [{ name: 'Sam Example', email: 'sam@example.com' }] });
  const again = row({ number: 'GA-2026-00040', createdAt: D('2026-12-05T15:00:00Z'), purchasers: [{ name: 'Sam Example', email: 'SAM@example.com' }] });
  const alone = row({ billing: { customerId: 'cus_Example2' } });
  const none = row({ billing: { customerId: '' } });
  const noBilling = row({ billing: undefined });
  const groups = script.sharedCustomers([next, alone, again, none, old, noBilling]);
  assert.strictEqual(groups.length, 1);
  assert.strictEqual(groups[0].customerId, 'cus_Example1');
  assert.strictEqual(groups[0].households, 2, 'Jane, then Sam (twice)');
  assert.deepStrictEqual(groups[0].contracts.map((c) => c.number), ['GA-2026-00012', 'GA-2026-00031', 'GA-2026-00040']);
});
t('groups come oldest first; a customer id is trimmed; no signer emails at all count as one household', () => {
  const g2a = row({ createdAt: D('2026-09-01T15:00:00Z'), billing: { customerId: ' cus_Example3 ' }, purchasers: [{ name: 'Ann Example', email: 'ann@example.com' }] });
  const g2b = row({ createdAt: D('2026-10-01T15:00:00Z'), billing: { customerId: 'cus_Example3' }, purchasers: [{ name: 'Bo Example', email: 'bo@example.com' }] });
  const g1a = row({ createdAt: D('2026-01-01T15:00:00Z'), billing: { customerId: 'cus_Example4' }, purchasers: [] });
  const g1b = row({ createdAt: D('2026-02-01T15:00:00Z'), billing: { customerId: 'cus_Example4' }, purchasers: [{ name: 'Cy Example', email: 'cy@example.com' }] });
  const blank = row({ billing: { customerId: 'cus_Example5' }, purchasers: [{ name: 'No Mail', email: '' }] });
  const blank2 = row({ billing: { customerId: 'cus_Example5' }, purchasers: [] });
  const groups = script.sharedCustomers([g2b, g1b, blank, g2a, g1a, blank2]);
  assert.deepStrictEqual(groups.map((g) => g.customerId), ['cus_Example4', 'cus_Example3']);
  assert.deepStrictEqual(script.sharedCustomers([]), []);
  assert.deepStrictEqual(script.sharedCustomers(null), []);
});

group('the report (read only)');
t('reportLines: one block per shared id with each agreement (number, client, status, created date, id) and the one-line what-to-do', () => {
  const a = row({ _id: '64b000000000000000000a01', number: 'GA-2026-00012', clientType: 'lot', lot: null, property: { lotNumber: '12', projectName: 'Maple Grove' }, status: 'canceled', createdAt: D('2026-06-01T15:00:00Z') });
  const b = row({ _id: '64b000000000000000000a02', number: 'GA-2026-00031', purchasers: [{ name: 'Sam Example', email: 'sam@example.com' }], billing: { customerId: 'cus_Example1', subscriptionId: 'sub_Example1' }, createdAt: D('2026-12-01T15:00:00Z') });
  const lines = script.reportLines(script.sharedCustomers([a, b]));
  assert.deepStrictEqual(lines, [
    'Stripe customer cus_Example1: 2 households, 2 agreements',
    '  GA-2026-00012  Jane Example · Lot 12, Maple Grove  Cancelled  created Jun 1, 2026  (id 64b000000000000000000a01)',
    '  GA-2026-00031  Sam Example · 14 Example St, Toronto  Active, billed  created Dec 1, 2026  (id 64b000000000000000000a02)',
    `  ${script.WHAT_TO_DO}`,
    '',
    '1 shared Stripe customer found. Nothing was changed.',
  ]);
  assert.ok(/^What to do: /.test(script.WHAT_TO_DO) && !/\n/.test(script.WHAT_TO_DO), 'one line');
  assert.deepStrictEqual(script.reportLines([]), ['No shared Stripe customers found.']);
});
t('report(): reads with find().select().lean() only, prints the lines, returns the groups; codes and payment details are never read', async () => {
  const calls = [];
  const rows = [row({ purchasers: [{ name: 'Jane Example', email: 'jane@example.com' }] }), row({ purchasers: [{ name: 'Sam Example', email: 'sam@example.com' }] })];
  const model = {
    find: (filter) => {
      calls.push(['find', filter]);
      const q = {
        select: (f) => {
          calls.push(['select', f]);
          return q;
        },
        lean: async () => rows,
      };
      return q;
    },
  };
  for (const m of ['updateOne', 'updateMany', 'findOneAndUpdate', 'deleteOne', 'deleteMany', 'insertMany', 'create', 'bulkWrite']) {
    model[m] = () => {
      throw new Error(`${m} must not be called`);
    };
  }
  const out = [];
  const groups = await script.report({ AlarmContract: model, log: (l) => out.push(l) });
  assert.strictEqual(groups.length, 1);
  assert.deepStrictEqual(calls[0], ['find', { 'billing.customerId': { $nin: [null, ''] } }]);
  assert.strictEqual(calls[1][1], script.FIELDS);
  assert.ok(!/alarm|codes|pin|duress|card|pm/i.test(script.FIELDS), script.FIELDS);
  assert.strictEqual(out[0], 'Stripe customer cus_Example1: 2 households, 2 agreements');
  out.length = 0;
  await script.report({ AlarmContract: { find: () => ({ select: () => ({ lean: async () => [] }) }) }, log: (l) => out.push(l) });
  assert.deepStrictEqual(out, ['No shared Stripe customers found.']);
});
t('the script never calls Stripe and never writes: no Stripe client, no write method in its source; npm run stripe:shared-customers runs it', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'stripeSharedCustomers.js'), 'utf8');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  assert.ok(!/stripeClient|requireStripe|require\('stripe'\)/.test(code), 'no Stripe client');
  assert.ok(!/\.(updateOne|updateMany|findOneAndUpdate|deleteOne|deleteMany|insertMany|bulkWrite|save|create)\(/.test(code), 'no writes');
  assert.ok(code.includes("require('../config/env')"), '.env is loaded like the other scripts');
  const pkg = require('../../../package.json');
  assert.strictEqual(pkg.scripts['stripe:shared-customers'], 'node src/scripts/stripeSharedCustomers.js');
});

module.exports = done();
