const assert = require('assert');
const { t, group, done } = require('./contractHarness')(__filename);
const a = require('../contracts/analytics');

// Revenue analytics, Clients rows and the payments CSV — the pure helpers in
// services/contracts/analytics against a small fixture. No DB, no network.

const NOW = new Date('2026-12-14T15:00:00Z');
const D = (iso) => new Date(iso);
const smart = { unitCents: 3299, taxBps: 1300, taxCents: 429, totalCents: 3728, currency: 'cad' };
const basic = { unitCents: 2499, taxBps: 1300, taxCents: 325, totalCents: 2824, currency: 'cad' };
const P1 = '64b000000000000000000001';
const P2 = '64b000000000000000000002';
const projectNames = new Map([[P1, 'Sereno'], [P2, 'Union Village']]);

function contract(id, over = {}) {
  return {
    _id: `64c0000000000000000000${id}`,
    number: `GA-2026-000${id}`,
    isCurrent: true,
    status: 'draft',
    project: P1,
    lot: `64d0000000000000000000${id}`,
    purchasers: [{ role: 'buyer', name: `Buyer ${id}` }],
    property: { projectName: 'Sereno', lotNumber: `L${id}`, address: `${id} Main St` },
    package: 'smart',
    pricing: smart,
    billing: {},
    ...over,
  };
}
const cid = (id) => `64c0000000000000000000${id}`;

const contracts = [
  // A: active since March, renews Dec 20
  contract('a1', { status: 'active', billing: { status: 'active', startedAt: D('2026-03-10T15:00:00Z'), paidCount: 9, currentPeriodEnd: D('2026-12-20T15:00:00Z') } }),
  // B: basic, active since Nov 20 (new last month), P2, renews Dec 28
  contract('b2', { status: 'active', project: P2, property: { projectName: 'Union Village', lotNumber: 'L2' }, package: 'basic', pricing: basic, billing: { status: 'active', startedAt: D('2026-11-20T15:00:00Z'), paidCount: 1, currentPeriodEnd: D('2026-12-28T15:00:00Z') } }),
  // C: cancelled Dec 5 after paying since January (churn this month)
  contract('c3', { status: 'canceled', billing: { status: 'canceled', startedAt: D('2026-01-15T15:00:00Z'), endedAt: D('2026-12-05T15:00:00Z'), paidCount: 10 } }),
  // D: past due since June, renews Jan 1 (within 30 days)
  contract('d4', { status: 'past_due', billing: { status: 'past_due', startedAt: D('2026-06-01T15:00:00Z'), paidCount: 5, currentPeriodEnd: D('2027-01-01T15:00:00Z'), lastFailureAt: D('2026-12-01T16:00:00Z') } }),
  // E: signed, never paid
  contract('e5', { status: 'awaiting_payment', signedAt: D('2026-12-10T15:00:00Z') }),
  // F: Checkout that expired before the first payment — never billed
  contract('f6', { status: 'canceled', billing: { status: 'incomplete_expired', startedAt: D('2026-11-01T15:00:00Z'), endedAt: D('2026-11-02T15:00:00Z'), paidCount: 0 } }),
  // G: older, non-current (regenerated) contract that billed Dec 2025 – Feb 2026
  contract('g7', { isCurrent: false, status: 'canceled', package: 'basic', pricing: basic, billing: { status: 'canceled', startedAt: D('2025-12-01T15:00:00Z'), endedAt: D('2026-02-10T15:00:00Z'), paidCount: 2 } }),
  // H: basic, activated this month, P2, cancelling at period end (no upcoming charge)
  contract('h8', { status: 'active', project: P2, property: { projectName: 'Union Village', lotNumber: 'L8' }, package: 'basic', pricing: basic, billing: { status: 'active', startedAt: D('2026-12-02T15:00:00Z'), paidCount: 1, currentPeriodEnd: D('2027-01-02T15:00:00Z'), cancelAtPeriodEnd: true } }),
];

function payment(id, over = {}) {
  return { _id: `p${id}`, contract: cid(id), status: 'paid', attempted: true, attemptCount: 1, subtotalCents: 3299, taxCents: 429, totalCents: 3728, amountPaidCents: 3728, amountRemainingCents: 0, amountRefundedCents: 0, ...over };
}
const payments = [
  payment('a1', { number: 'A-0011', paidAt: D('2026-11-10T15:00:00Z'), invoiceCreatedAt: D('2026-11-10T14:00:00Z'), periodStart: D('2026-11-10T15:00:00Z'), periodEnd: D('2026-12-10T15:00:00Z') }),
  // retry succeeded on the second attempt → a failure inside the 30-day window
  payment('a1', { number: 'A-0012', attemptCount: 2, paidAt: D('2026-12-10T15:00:00Z'), invoiceCreatedAt: D('2026-12-10T14:00:00Z'), periodStart: D('2026-12-10T15:00:00Z'), periodEnd: D('2027-01-10T15:00:00Z') }),
  payment('b2', { number: 'B-0001', subtotalCents: 2499, taxCents: 325, totalCents: 2824, amountPaidCents: 2824, paidAt: D('2026-11-20T15:00:00Z'), invoiceCreatedAt: D('2026-11-20T15:00:00Z') }),
  // fully refunded October payment
  payment('c3', { number: 'C-0010', amountRefundedCents: 3728, paidAt: D('2026-10-15T15:00:00Z'), invoiceCreatedAt: D('2026-10-15T14:00:00Z') }),
  // D: this month's failed invoice (open, missed) and an old uncollectible one
  payment('d4', { number: 'D-0007', status: 'open', missed: true, attemptCount: 2, amountPaidCents: 0, amountRemainingCents: 3728, invoiceCreatedAt: D('2026-12-01T15:00:00Z'), nextPaymentAttempt: D('2026-12-20T15:00:00Z'), failureMessage: 'Your card was declined.' }),
  payment('d4', { number: 'D-0004', status: 'uncollectible', missed: true, attemptCount: 4, amountPaidCents: 0, amountRemainingCents: 3728, invoiceCreatedAt: D('2026-09-01T15:00:00Z') }),
  payment('h8', { number: 'H-0001', subtotalCents: 2499, taxCents: 325, totalCents: 2824, amountPaidCents: 2824, paidAt: D('2026-12-02T15:00:00Z'), invoiceCreatedAt: D('2026-12-02T15:00:00Z') }),
  // noise: a draft and a void invoice
  payment('a1', { status: 'draft', amountPaidCents: 0, paidAt: null, invoiceCreatedAt: D('2026-12-13T15:00:00Z') }),
  payment('b2', { status: 'void', amountPaidCents: 0, paidAt: null, invoiceCreatedAt: D('2026-12-13T15:00:00Z') }),
];

group('months');
t('clampMonths: 3..36, default 12', () => {
  assert.strictEqual(a.clampMonths(undefined), 12);
  assert.strictEqual(a.clampMonths('abc'), 12);
  assert.strictEqual(a.clampMonths(1), 3);
  assert.strictEqual(a.clampMonths(24), 24);
  assert.strictEqual(a.clampMonths(999), 36);
});
t('everBilled: needs a start and either a live status or a payment', () => {
  assert.strictEqual(a.everBilled(contracts[0]), true);
  assert.strictEqual(a.everBilled(contracts[2]), true, 'cancelled after paying');
  assert.strictEqual(a.everBilled(contracts[4]), false, 'awaiting payment');
  assert.strictEqual(a.everBilled(contracts[5]), false, 'expired checkout');
  assert.strictEqual(a.everBilled({ status: 'active', billing: { startedAt: D('2026-12-01T00:00:00Z') } }), true);
});
t('buildMonthlySeries: 12 months of MRR history, activations, churn, collected, failed, refunds', () => {
  const rows = a.buildMonthlySeries({ contracts, payments, now: NOW, months: 12 });
  assert.strictEqual(rows.length, 12);
  assert.strictEqual(rows[0].month, '2026-01');
  assert.strictEqual(rows[11].month, '2026-12');
  const by = Object.fromEntries(rows.map((r) => [r.month, r]));
  // January: C + the old non-current G
  assert.strictEqual(by['2026-01'].mrrCents, 3299 + 2499);
  assert.strictEqual(by['2026-01'].activeCount, 2);
  assert.strictEqual(by['2026-01'].newActivations, 1, 'C started Jan 15; G started in December 2025, outside the window');
  // February: G ended Feb 10 → still live in February, churned in February
  assert.strictEqual(by['2026-02'].mrrCents, 5798);
  assert.strictEqual(by['2026-02'].churned, 1);
  // March: A starts
  assert.strictEqual(by['2026-03'].mrrCents, 3299 + 3299);
  assert.strictEqual(by['2026-03'].newActivations, 1);
  // June: D starts
  assert.strictEqual(by['2026-06'].newActivations, 1);
  assert.strictEqual(by['2026-06'].mrrCents, 3299 * 3);
  // November: A, B (new), C, D
  assert.strictEqual(by['2026-11'].mrrCents, 3299 + 2499 + 3299 + 3299);
  assert.strictEqual(by['2026-11'].activeCount, 4);
  assert.strictEqual(by['2026-11'].newActivations, 1);
  assert.strictEqual(by['2026-11'].collectedCents, 3728 + 2824);
  assert.strictEqual(by['2026-11'].collectedTaxCents, 429 + 325);
  assert.strictEqual(by['2026-11'].paidCount, 2);
  // December: A, B, C (ended Dec 5), D, H (new); C churned; F never counts
  assert.strictEqual(by['2026-12'].mrrCents, 3299 + 2499 + 3299 + 3299 + 2499);
  assert.strictEqual(by['2026-12'].activeCount, 5);
  assert.strictEqual(by['2026-12'].newActivations, 1);
  assert.strictEqual(by['2026-12'].churned, 1);
  assert.strictEqual(by['2026-12'].collectedCents, 3728 + 2824);
  assert.strictEqual(by['2026-12'].failedCents, 3728);
  assert.strictEqual(by['2026-12'].failedCount, 1);
  // October: fully refunded → nothing collected, refund recorded
  assert.strictEqual(by['2026-10'].collectedCents, 0);
  assert.strictEqual(by['2026-10'].collectedTaxCents, 0);
  assert.strictEqual(by['2026-10'].refundedCents, 3728);
  // September: the uncollectible invoice
  assert.strictEqual(by['2026-09'].failedCents, 3728);
  const total = rows.reduce((n, r) => n + r.collectedCents, 0);
  assert.strictEqual(total, 3728 + 3728 + 2824 + 2824, 'drafts and voids never count');
});
t('buildMonthlySeries: 24 months reaches back to G, empty inputs give zero rows', () => {
  const rows = a.buildMonthlySeries({ contracts, payments, now: NOW, months: 24 });
  assert.strictEqual(rows.length, 24);
  assert.strictEqual(rows[0].month, '2025-01');
  const dec25 = rows.find((r) => r.month === '2025-12');
  assert.strictEqual(dec25.newActivations, 1);
  assert.strictEqual(dec25.mrrCents, 2499);
  const empty = a.buildMonthlySeries({ now: NOW, months: 3 });
  assert.deepStrictEqual(empty.map((r) => r.month), ['2026-10', '2026-11', '2026-12']);
  assert.ok(empty.every((r) => r.mrrCents === 0 && r.collectedCents === 0 && r.activeCount === 0));
});
t('partial refunds prorate the tax', () => {
  const rows = a.buildMonthlySeries({
    contracts: [],
    payments: [payment('a1', { amountPaidCents: 3728, amountRefundedCents: 1864, taxCents: 429, paidAt: D('2026-12-03T15:00:00Z') })],
    now: NOW,
    months: 3,
  });
  const dec = rows[2];
  assert.strictEqual(dec.collectedCents, 1864);
  assert.strictEqual(dec.collectedTaxCents, Math.round(429 / 2));
  assert.strictEqual(dec.refundedCents, 1864);
});

group('kpis');
t('computeKpis: the headline numbers', () => {
  const k = a.computeKpis({ contracts, payments, now: NOW });
  assert.strictEqual(k.mrrCents, 3299 + 2499 + 3299 + 2499, 'A, B, D, H (current, live)');
  assert.strictEqual(k.arrCents, k.mrrCents * 12);
  assert.strictEqual(k.activeCount, 4);
  assert.strictEqual(k.pastDueCount, 1);
  assert.strictEqual(k.arpaCents, Math.round(11596 / 4));
  assert.strictEqual(k.newThisMonth, 1, 'H');
  assert.strictEqual(k.churnedThisMonth, 1, 'C');
  assert.strictEqual(k.netNewMrrCents, 2499 - 3299);
  assert.strictEqual(k.collectedThisMonthCents, 3728 + 2824);
  assert.strictEqual(k.collectedLastMonthCents, 3728 + 2824);
  assert.strictEqual(k.collectedYtdCents, 2 * (3728 + 2824), 'October was fully refunded');
  assert.strictEqual(k.taxCollectedYtdCents, 2 * (429 + 325));
  assert.strictEqual(k.refundedYtdCents, 3728);
  assert.strictEqual(k.outstandingCents, 3728 * 2);
  assert.strictEqual(k.outstandingCount, 2);
  assert.strictEqual(k.invoices30d, 4, 'A Dec 10, D Dec 1, H Dec 2, B Nov 20 (drafts/voids excluded)');
  assert.strictEqual(k.failed30d, 2, 'A retried once, D failed');
  assert.strictEqual(k.failedRate30d, 0.5);
  // months active: A 9, B 0, C 10, D 6, G 2, H 0 → 27 / 6
  assert.strictEqual(k.avgMonthsActive, 4.5);
});
t('computeKpis on nothing is all zeros', () => {
  const k = a.computeKpis({ now: NOW });
  assert.ok(Object.values(k).every((v) => v === 0));
});
t('packageMix, byProject, upcoming30d, aging', () => {
  assert.deepStrictEqual(a.packageMix(contracts), [
    { key: 'smart', label: 'Smart Monitoring', count: 2, mrrCents: 6598 },
    { key: 'basic', label: 'Basic Monitoring', count: 2, mrrCents: 4998 },
  ]);
  const bp = a.byProject({ contracts, payments, projectNames });
  // accounts = the billing accounts behind the MRR (A active + D past due on
  // Sereno), the same statuses as the "Billing accounts" tile (V-07).
  assert.deepStrictEqual(bp, [
    { projectId: P1, name: 'Sereno', accounts: 2, active: 1, total: 5, mrrCents: 6598, collectedCents: 3728 + 3728 },
    { projectId: P2, name: 'Union Village', accounts: 2, active: 2, total: 2, mrrCents: 4998, collectedCents: 2824 + 2824 },
  ]);
  assert.strictEqual(
    bp.reduce((n, r) => n + r.accounts, 0),
    a.computeKpis({ contracts, payments, now: NOW }).activeCount,
    'the column adds up to the tile'
  );
  const up = a.upcoming30d(contracts, NOW);
  assert.deepStrictEqual(up.map((u) => [u.number, u.totalCents, u.chargeDate.toISOString().slice(0, 10)]), [
    ['GA-2026-000a1', 3728, '2026-12-20'],
    ['GA-2026-000b2', 2824, '2026-12-28'],
    ['GA-2026-000d4', 3728, '2027-01-01'],
  ]);
  assert.strictEqual(up[0].homeowner, 'Buyer a1');
  assert.ok(!up.some((u) => u.number === 'GA-2026-000h8'), 'cancelling at period end has no next charge');
  const ag = a.aging(payments, NOW);
  assert.deepStrictEqual(ag, {
    d0_30: { cents: 3728, count: 1 },
    d31_60: { cents: 0, count: 0 },
    d61_90: { cents: 0, count: 0 },
    d90p: { cents: 3728, count: 1 },
    totalCents: 7456,
    count: 2,
  });
});
t('buildAnalyticsPayload has the §4.8 shape', () => {
  const p = a.buildAnalyticsPayload({ contracts, payments, projectNames, now: NOW, months: 12, projectIds: [P1] });
  assert.deepStrictEqual(Object.keys(p).sort(), ['aging', 'byProject', 'generatedAt', 'kpis', 'months', 'monthsRequested', 'packageMix', 'projectIds', 'testMode', 'upcoming30d']);
  assert.strictEqual(p.months.length, 12);
  assert.strictEqual(p.generatedAt, NOW.toISOString());
  assert.deepStrictEqual(p.projectIds, [P1]);
  assert.strictEqual(typeof p.testMode, 'boolean');
  assert.strictEqual(JSON.stringify(p).includes('customerId'), false);
});

group('clients');
t('groupDocuments keeps the newest per kind and maps kinds to slots', () => {
  const g = a.groupDocuments([
    { _id: 'd1', contract: cid('a1'), kind: 'welcome_packet', createdAt: D('2026-12-01T00:00:00Z') },
    { _id: 'd2', contract: cid('a1'), kind: 'welcome_packet', createdAt: D('2026-12-05T00:00:00Z') },
    { _id: 'd3', contract: cid('a1'), kind: 'agreement_signed', createdAt: D('2026-03-01T00:00:00Z') },
    { _id: 'd4', contract: cid('b2'), kind: 'code_sheet', createdAt: D('2026-11-21T00:00:00Z') },
    { _id: 'd5', contract: cid('b2'), kind: 'other', createdAt: D('2026-11-21T00:00:00Z') },
    { _id: 'd6', contract: cid('b2'), kind: 'agreement_unsigned', createdAt: D('2026-11-21T00:00:00Z') },
  ]);
  assert.deepStrictEqual(g.get(cid('a1')), {
    signed: { id: 'd3', createdAt: D('2026-03-01T00:00:00Z') },
    certificate: null,
    codeSheet: null,
    welcomePacket: { id: 'd2', createdAt: D('2026-12-05T00:00:00Z') },
  });
  assert.strictEqual(g.get(cid('b2')).codeSheet.id, 'd4');
  assert.strictEqual(g.get(cid('b2')).signed, null);
});
t('toClientRow: dashboard row + alarm account + documents + pay link, no codes', () => {
  const c = contract('a1', {
    status: 'active',
    billing: { status: 'active', startedAt: D('2026-03-10T15:00:00Z'), paidCount: 9, currentPeriodEnd: D('2026-12-20T15:00:00Z'), customerId: 'cus_SECRET' },
    purchasers: [{ role: 'buyer', name: 'Jordan Example', email: 'alex@example.com' }, { role: 'coBuyer', name: 'Casey Example', email: 'alex@example.com' }],
    alarm: {
      accountNumber: 'AK84501',
      installationStatus: 'installed',
      installedOn: D('2026-12-01T12:00:00Z'),
      installedBy: 'Sam',
      codesVersion: 2,
      users: [{ name: 'Alex', type: 'main' }, { name: 'Christina', type: 'user' }],
      callList: [{ name: 'Mom', relationship: 'Mother', phone: '555' }],
      system: { panelModel: 'Qolsys IQ Panel 4', appName: 'Alarm.com app' },
      documents: { welcomePacketSentAt: D('2026-12-02T12:00:00Z') },
    },
    payLink: { lastSentAt: D('2026-11-01T12:00:00Z'), sentCount: 2 },
    portal: { invitedAt: D('2026-03-01T12:00:00Z'), inviteCount: 1, firstLoginAt: D('2026-03-02T12:00:00Z') },
    paymentSetupNudgeSentAt: D('2026-03-04T12:00:00Z'),
    reminders: { enabled: true, failedNoticeCount: 1, lastFailedNoticeAt: D('2026-12-02T12:00:00Z') },
  });
  const r = a.toClientRow(c, { now: NOW, documents: { signed: { id: 'd3', createdAt: D('2026-03-01T00:00:00Z') }, certificate: null, codeSheet: null, welcomePacket: { id: 'd2', createdAt: D('2026-12-05T00:00:00Z') } } });
  assert.strictEqual(r.number, 'GA-2026-000a1');
  assert.strictEqual(r.homeowner, 'Jordan Example & Casey Example');
  assert.strictEqual(r.address, 'a1 Main St');
  assert.strictEqual(r.packageLabel, 'Smart Monitoring');
  assert.strictEqual(r.monthsActive, 9);
  assert.strictEqual(r.alarm.accountNumber, 'AK84501');
  assert.strictEqual(r.alarm.installationStatus, 'installed');
  assert.strictEqual(r.alarm.installedBy, 'Sam');
  assert.strictEqual(r.alarm.usersCount, 2);
  assert.strictEqual(r.alarm.callListCount, 1);
  assert.strictEqual(r.alarm.system.panelModel, 'Qolsys IQ Panel 4');
  assert.strictEqual(r.codesVersion, 2);
  assert.strictEqual(r.documents.welcomePacket.id, 'd2');
  assert.strictEqual(r.documents.codeSheet, null);
  assert.deepStrictEqual(r.payLink, { lastSentAt: D('2026-11-01T12:00:00Z'), sentCount: 2 });
  assert.deepStrictEqual(r.nudges, { count: 1, lastAt: D('2026-03-04T12:00:00Z') });
  assert.strictEqual(r.reminders.failedNoticeCount, 1);
  assert.strictEqual(r.portal.inviteCount, 1);
  const json = JSON.stringify(r);
  assert.ok(!json.includes('cus_SECRET'), 'provider ids stay out of the list');
  // pinsRequired is a yes/no about the client (W4), never a code.
  assert.strictEqual(r.pinsRequired, true, 'a lot client has keypad PINs');
  const { pinsRequired: _flag, ...rest } = r;
  assert.ok(!/pin|passcode|duress/i.test(JSON.stringify(rest)), 'no code material in a list row');
  const bare = a.toClientRow(contract('e5', { status: 'awaiting_payment' }), { now: NOW });
  assert.strictEqual(bare.alarm.installationStatus, 'pending');
  assert.deepStrictEqual(bare.documents, { signed: null, certificate: null, codeSheet: null, welcomePacket: null });
  assert.deepStrictEqual(bare.nudges, { count: 0, lastAt: null });
});
t('pinsRequired: lot clients always; custom clients only when Settings program their panel; the same rule as the templates and the setup routes (W4)', () => {
  const templates = require('../contracts/templates');
  const setupRule = require('../../routes/contractSetup').setup.pinsRequiredFor;
  const lot = contract('a1');
  const custom = contract('c9', { clientType: 'custom', lot: null, project: null });
  // Older rows with no clientType: a lot makes a lot client.
  const legacyLot = contract('l2', { clientType: undefined });
  const legacyNoLot = contract('l3', { clientType: undefined, lot: null });
  const on = { alarm: { programCustomPanels: true } };
  const off = { alarm: { programCustomPanels: false } };
  for (const [c, setting, expected] of [
    [lot, null, true],
    [lot, off, true],
    [custom, null, false],
    [custom, off, false],
    [custom, { alarm: {} }, false],
    [custom, on, true],
    [legacyLot, off, true],
    [legacyNoLot, off, false],
    [legacyNoLot, on, true],
  ]) {
    const label = `${c.number} ${JSON.stringify(setting)}`;
    assert.strictEqual(a.pinsRequiredFor(c, setting), expected, label);
    assert.strictEqual(templates.pinsRequiredFor(c, setting), expected, `templates: ${label}`);
    assert.strictEqual(setupRule(c, setting), expected, `setup: ${label}`);
    assert.strictEqual(a.toClientRow(c, { now: NOW, setting }).pinsRequired, expected, `row: ${label}`);
  }
  // CLIENT_FIELDS selects what the rule reads.
  const client = a.FIELD_LISTS.CLIENT_FIELDS.split(' ');
  for (const f of ['clientType', 'lot']) assert.ok(client.includes(f), f);
});
t('clientsSummary tiles', () => {
  const rows = [
    { status: 'active', alarm: { accountNumber: 'AK1', installationStatus: 'installed', documents: { welcomePacket: 'w', codeSheet: 'c' } } },
    { status: 'active', alarm: { accountNumber: 'AK2', installationStatus: 'scheduled', documents: { welcomePacket: 'w' } } },
    { status: 'awaiting_payment', alarm: { accountNumber: '', installationStatus: 'pending', documents: {} } },
    { status: 'past_due', alarm: { accountNumber: 'AK4', documents: {} } },
    { status: 'canceled', alarm: { accountNumber: 'AK5', installationStatus: 'installed', documents: {} } },
  ];
  assert.deepStrictEqual(a.clientsSummary(rows), {
    total: 5,
    withAccount: 4,
    installed: 2,
    // AK1: the cancelled AK5 is installed but no longer running.
    installedRunning: 1,
    scheduled: 1,
    awaitingInstall: 3,
    pendingInstall: 2,
    scheduledInstall: 1,
    awaitingPayment: 1,
    active: 2,
    pastDue: 1,
    // AK4 only: AK2 has its welcome packet, and a code sheet is never stored (§4.6).
    documentsMissing: 1,
    inProgress: 0,
  });
  // The "In progress" count (drafts + sent) is counted by clientsRows and passed in.
  assert.strictEqual(a.clientsSummary(rows, { inProgress: 3 }).inProgress, 3);
});
t('clientsSummary (V-04): a cancelled client never waits for an install or a connection; pending and scheduled are split; the installation tiles add up to the running agreements', () => {
  const rows = [
    { status: 'active', clientType: 'custom', alarm: { installationStatus: 'pending' } },
    { status: 'unpaid', clientType: 'custom', alarm: {} },
    { status: 'awaiting_payment', clientType: 'custom', alarm: { installationStatus: 'scheduled' } },
    { status: 'active', clientType: 'custom', alarm: { installationStatus: 'installed' } },
    { status: 'past_due', clientType: 'lot', alarm: { installationStatus: 'installed' } },
    // Cancelled: not waiting, whatever its status says (like #2 of the harness),
    // and not counted as installed or connected either.
    { status: 'canceled', clientType: 'custom', alarm: { installationStatus: 'pending' } },
    { status: 'canceled', clientType: 'custom', alarm: { installationStatus: 'scheduled' } },
    { status: 'canceled', clientType: 'custom', alarm: { installationStatus: 'installed' } },
  ];
  const s = a.clientsSummary(rows);
  assert.deepStrictEqual([s.total, s.awaitingInstall, s.pendingInstall, s.scheduledInstall], [8, 3, 2, 1]);
  assert.strictEqual(s.scheduled, 2, 'scheduled still counts every status (older pages)');
  assert.deepStrictEqual([s.installed, s.installedRunning], [3, 2], 'installed still counts every status (older pages)');
  const running = rows.filter((r) => a.INSTALL_WAIT_STATUSES.includes(r.status)).length;
  assert.strictEqual(s.installedRunning + s.pendingInstall + s.scheduledInstall, running, 'Installed + Awaiting (+ scheduled) = Accounts');
  assert.strictEqual(running, s.awaitingPayment + s.active + s.pastDue, 'the Accounts tile counts the same agreements');
  assert.deepStrictEqual(a.INSTALL_WAIT_STATUSES, ['awaiting_payment', 'active', 'past_due', 'unpaid']);
});
t('clientsSummary: a missing code sheet never counts as a missing document (made on demand, never stored, §4.6)', () => {
  const rows = [
    { status: 'active', alarm: { documents: { welcomePacket: 'w' } } },
    { status: 'past_due', alarm: { documents: { welcomePacket: 'w', codeSheet: null } } },
    { status: 'unpaid', alarm: { documents: { codeSheet: 'c' } } },
  ];
  assert.strictEqual(a.clientsSummary(rows).documentsMissing, 1, 'only the account without a welcome packet');
});
t('clientsFilter: signed statuses by default, status=all lifts it, extra filters validated', () => {
  const f = a.clientsFilter({}, NOW);
  assert.deepStrictEqual(f.status, { $in: a.DEFAULT_CLIENT_STATUSES });
  assert.strictEqual(f.isCurrent, true);
  assert.strictEqual(a.clientsFilter({ status: 'all' }, NOW).status, undefined);
  assert.strictEqual(a.clientsFilter({ status: 'active' }, NOW).status, 'active');
  const g = a.clientsFilter({ installation: 'installed', account: '1', docs: 'missing', q: 'Bott', project: P1 }, NOW);
  assert.deepStrictEqual(g.$and, [
    { 'alarm.installationStatus': 'installed' },
    { 'alarm.accountNumber': { $nin: ['', null] } },
    { 'alarm.documents.welcomePacket': null },
  ]);
  assert.ok(Array.isArray(g.$or), 'the text search keeps its own $or');
  assert.strictEqual(g.project, P1);
  assert.deepStrictEqual(a.clientsFilter({ installation: 'pending' }, NOW).$and, [{ 'alarm.installationStatus': { $in: ['pending', null] } }]);
  assert.deepStrictEqual(a.clientsFilter({ account: '0' }, NOW).$and, [{ 'alarm.accountNumber': { $in: ['', null] } }]);
  assert.throws(() => a.clientsFilter({ installation: 'done' }), (e) => e.code === 'validation_failed' && e.field === 'installation');
  assert.throws(() => a.clientsFilter({ account: 'yes' }), (e) => e.code === 'validation_failed');
  assert.throws(() => a.clientsFilter({ docs: 'all' }), (e) => e.code === 'validation_failed');
});
t('clientsFilter refuses operator objects in the extra filters', () => {
  assert.throws(() => a.clientsFilter({ installation: { $ne: null } }), (e) => e.code === 'validation_failed');
  assert.throws(() => a.clientsFilter({ account: ['1'] }), (e) => e.code === 'validation_failed');
});
t('clientsSortSpec: alarm keys plus the dashboard keys', () => {
  assert.deepStrictEqual(a.clientsSortSpec('account'), { 'alarm.accountNumber': 1, _id: 1 });
  assert.deepStrictEqual(a.clientsSortSpec('-installed'), { 'alarm.installedOn': -1, _id: -1 });
  assert.deepStrictEqual(a.clientsSortSpec('-nextCharge'), { 'billing.currentPeriodEnd': -1, _id: -1 });
  assert.deepStrictEqual(a.clientsSortSpec('nope'), { createdAt: -1, _id: -1 });
});

t('clientsFilter: status=in_progress lists drafts + sent agreements; clientType and the custom project bucket pass through', () => {
  assert.deepStrictEqual(a.clientsFilter({ status: 'in_progress' }, NOW).status, { $in: ['draft', 'sent'] });
  assert.deepStrictEqual(a.IN_PROGRESS_STATUSES, ['draft', 'sent']);
  assert.strictEqual(a.clientsFilter({ clientType: 'custom' }, NOW).clientType, 'custom');
  assert.strictEqual(a.clientsFilter({ project: 'custom' }, NOW).clientType, 'custom');
  assert.deepStrictEqual(a.validProjectIds(`${P1},custom,nope`), [P1, 'custom']);
});
t('custom clients: one "Custom clients" project bucket, custom plans as one "Custom plan" row, signed label on the Clients row', () => {
  const custom = (id, over = {}) =>
    contract(id, {
      clientType: 'custom',
      project: null,
      lot: null,
      property: { address: '14 King St W', city: 'Toronto' },
      ...over,
    });
  const fleet = [
    ...contracts,
    custom('k1', { status: 'active', package: 'c_ab12cd', pricing: { ...smart, unitCents: 4500, label: 'Cottage plan' }, billing: { status: 'active', startedAt: D('2026-12-01T15:00:00Z'), paidCount: 1 } }),
    custom('k2', { status: 'active', package: 'c_zz99yy', pricing: { ...smart, unitCents: 1500, label: 'Seasonal plan' }, billing: { status: 'active', startedAt: D('2026-12-01T15:00:00Z'), paidCount: 1 } }),
    custom('k3', { status: 'draft', package: null, pricing: {} }),
  ];
  const mix = a.packageMix(fleet);
  assert.deepStrictEqual(mix.find((r) => r.key === 'custom'), { key: 'custom', label: 'Custom plan', count: 2, mrrCents: 6000 });
  assert.ok(!mix.some((r) => /^c_/.test(r.key)), 'no row per one-off plan');
  const bp = a.byProject({ contracts: fleet, payments, projectNames });
  assert.deepStrictEqual(bp.find((r) => r.projectId === 'custom'), { projectId: 'custom', name: 'Custom clients', accounts: 2, active: 2, total: 3, mrrCents: 6000, collectedCents: 0 });
  const row = a.toClientRow(fleet[fleet.length - 3], { now: NOW });
  assert.strictEqual(row.packageLabel, 'Cottage plan');
  assert.strictEqual(row.clientType, 'custom');
  assert.strictEqual(row.propertyLabel, '14 King St W, Toronto');
  assert.deepStrictEqual([row.project.name, row.lot.lotNumber], ['', '']);
});

group('payments csv');
t('paymentsToCsv: header + one line per invoice, dollars, dates, defused formulas', () => {
  const byId = new Map([
    [cid('a1'), { number: 'GA-2026-000a1', purchasers: [{ name: '=HYPERLINK("x")' }], project: { name: 'Sereno' }, lot: { lotNumber: '0006' } }],
    [cid('d4'), { number: 'GA-2026-000d4', purchasers: [{ name: 'Dee, Dana' }], property: { projectName: 'Sereno', lotNumber: 'L4' } }],
  ]);
  const csv = a.paymentsToCsv([payments[1], payments[4]], byId);
  const lines = csv.split('\r\n');
  assert.strictEqual(lines[0], 'Contract,Homeowner,Project,Lot,Invoice,Status,Period start,Period end,Subtotal,Tax,Total,Paid,Refunded,Paid at,Failure reason');
  assert.strictEqual(lines[1], `GA-2026-000a1,"'=HYPERLINK(""x"")",Sereno,0006,A-0012,paid,2026-12-10,2027-01-10,32.99,4.29,37.28,37.28,0.00,2026-12-10,`);
  assert.strictEqual(lines[2], 'GA-2026-000d4,"Dee, Dana",Sereno,L4,D-0007,open (missed),,,32.99,4.29,37.28,0.00,0.00,,Your card was declined.');
  assert.strictEqual(lines[3], '');
  assert.strictEqual(lines.length, 4);
  assert.strictEqual(a.paymentsToCsv([], new Map()).split('\r\n').length, 2);
});
t('parseRange: inclusive days, validation', () => {
  const r = a.parseRange({ from: '2026-11-01', to: '2026-11-30' });
  assert.strictEqual(r.from.toISOString(), '2026-11-01T00:00:00.000Z');
  assert.strictEqual(r.toExclusive.toISOString(), '2026-12-01T00:00:00.000Z');
  assert.deepStrictEqual(a.parseRange({}), { from: null, toExclusive: null });
  assert.throws(() => a.parseRange({ from: 'yesterday' }), (e) => e.code === 'validation_failed' && e.field === 'from');
  assert.throws(() => a.parseRange({ to: '2026-02-31' }), (e) => e.code === 'validation_failed' && e.field === 'to');
  assert.throws(() => a.parseRange({ from: '2026-12-01', to: '2026-11-01' }), (e) => e.code === 'validation_failed');
});
t('validProjectIds drops junk', () => {
  assert.deepStrictEqual(a.validProjectIds(`${P1},nope,${P2}`), [P1, P2]);
  assert.deepStrictEqual(a.validProjectIds(undefined), []);
  assert.deepStrictEqual(a.validProjectIds([P1, { $ne: null }]), [P1]);
});

group('clients csv');
const pricing = require('../contracts/pricing');
const CLIENT_CSV_HEADER = (tax) =>
  `Homeowner(s),Emails,Contract,Status,Project,Lot,Address,Account,Installation,Installed on,Package,Monthly (pre-tax),Monthly incl. ${tax},Next charge,Signed,Code sheet,Welcome packet,Codes version,Pay link sent,Last pay link`;
t('clientsToCsv: the Clients columns (account, installation, documents, codes version, pay link), dates, dollars, defused formulas', () => {
  const full = a.toClientRow(
    contract('a1', {
      status: 'active',
      signedAt: D('2026-03-01T15:00:00Z'),
      billing: { status: 'active', startedAt: D('2026-03-10T15:00:00Z'), paidCount: 9, currentPeriodEnd: D('2026-12-20T15:00:00Z'), customerId: 'cus_SECRET' },
      purchasers: [{ role: 'buyer', name: '=HYPERLINK("x")', email: 'alex@example.com' }, { role: 'coBuyer', name: 'Casey Example', email: 'casey@example.com' }],
      property: { projectName: 'Sereno', lotNumber: 'L1', address: '1 Main St, King City' },
      alarm: { accountNumber: 'AK84501', installationStatus: 'installed', installedOn: D('2026-12-01T12:00:00Z'), codesVersion: 2, users: [{ name: 'Alex', type: 'main' }] },
      payLink: { lastSentAt: D('2026-11-01T12:00:00Z'), sentCount: 2 },
    }),
    { now: NOW, documents: { signed: { id: 'd3', createdAt: D('2026-03-01T00:00:00Z') }, certificate: null, codeSheet: { id: 'd4', createdAt: D('2026-11-21T00:00:00Z') }, welcomePacket: { id: 'd2', createdAt: D('2026-12-05T00:00:00Z') } } }
  );
  const bare = a.toClientRow(contract('e5', { status: 'awaiting_payment', signedAt: D('2026-12-10T15:00:00Z') }), { now: NOW });
  const lines = a.clientsToCsv([full, bare], { taxLabel: 'HST' }).split('\r\n');
  assert.strictEqual(lines[0], CLIENT_CSV_HEADER('HST'));
  assert.strictEqual(
    lines[1],
    `"'=HYPERLINK(""x"") & Casey Example",alex@example.com; casey@example.com,GA-2026-000a1,active,Sereno,L1,"1 Main St, King City",AK84501,installed,2026-12-01,Smart Monitoring,32.99,37.28,2026-12-20,2026-03-01,2026-11-21,2026-12-05,2,2,2026-11-01`
  );
  assert.strictEqual(lines[2], 'Buyer e5,,GA-2026-000e5,awaiting_payment,Sereno,Le5,e5 Main St,,pending,,Smart Monitoring,32.99,37.28,,2026-12-10,,,0,0,');
  assert.deepStrictEqual(lines.slice(3), [''], 'CRLF-terminated, nothing after the last row');
  assert.strictEqual(lines[0].split(',').length, a.clientCsvColumns('HST').length, 'one header per column');
  assert.strictEqual(lines[1].includes('cus_SECRET'), false, 'provider ids stay out');
});
t('clientsToCsv: the tax column header carries the configured label, never a hard-coded HST', () => {
  assert.strictEqual(a.clientsToCsv([], { taxLabel: 'GST' }).split('\r\n')[0], CLIENT_CSV_HEADER('GST'));
  assert.strictEqual(a.clientsToCsv([]).split('\r\n')[0], CLIENT_CSV_HEADER(pricing.getTax().taxLabel), 'default = pricing.getTax()');
  assert.strictEqual(a.clientsToCsv([], { taxLabel: '  ' }).split('\r\n')[0], CLIENT_CSV_HEADER('tax'), 'a blank label still yields a header');
  assert.strictEqual(a.clientsToCsv([]).split('\r\n').length, 2, 'header only when there are no rows');
});
t('clientsToCsv never carries code material: the columns read only toClientRow bookkeeping', () => {
  const row = a.toClientRow(
    contract('a1', { status: 'active', alarm: { accountNumber: 'AK84501', codesVersion: 3, users: [{ name: 'Alex', type: 'main' }], callList: [{ name: 'Mom', phone: '555' }] } }),
    { now: NOW }
  );
  // Even if a caller smuggled secrets onto the row, no column reads them.
  row.codes = { passcode: 'Maple Tiger', duressPin: '4719', pins: [{ pin: '2580' }] };
  row.alarm.codes = row.codes;
  const csv = a.clientsToCsv([row], { taxLabel: 'HST' });
  assert.ok(!/Maple Tiger|4719|2580|passcode|duress/i.test(csv), csv);
  assert.ok(csv.includes(',AK84501,'), 'the account number is there');
  assert.ok(/,3,0,\r\n$/.test(csv), 'codes version 3, pay link sent 0, no last pay link');
});

group('projections: no Mongo path collisions');
const metrics = require('../contracts/metrics');
t('mergeFields: dedupes and drops a subpath when its parent is listed', () => {
  assert.strictEqual(a.mergeFields('a b.c', 'b d', 'a'), 'a b d');
  assert.strictEqual(a.mergeFields('reminders.enabled', 'reminders'), 'reminders');
  assert.strictEqual(a.mergeFields('property.address property.closingDate', 'property'), 'property');
  assert.strictEqual(a.mergeFields('x.y', 'x.z'), 'x.y x.z', 'siblings stay');
  assert.strictEqual(a.mergeFields('xy', 'x.y'), 'xy x.y', 'a prefix without a dot is not a parent');
  assert.strictEqual(a.mergeFields('a.b.c', 'a.b'), 'a.b', 'nested parent wins');
  assert.strictEqual(a.mergeFields('', null, undefined, '  '), '');
});
t('projectionCollisions names every subpath that collides with a listed parent', () => {
  assert.deepStrictEqual(a.projectionCollisions('property property.address reminders.enabled reminders'), ['property.address', 'reminders.enabled']);
  assert.deepStrictEqual(a.projectionCollisions('a.b a.c d'), []);
  assert.deepStrictEqual(a.projectionCollisions(''), []);
  // The shape that broke GET /clients: ROW_FIELDS (whole property, reminders.enabled) + subpaths and the parent.
  // ROW_FIELDS also carries alarm.setup.status (the list rows' setup state), a subpath of `alarm`.
  const broken = `${metrics.ROW_FIELDS} property.address property.closingDate alarm payLink reminders portal`;
  assert.deepStrictEqual(a.projectionCollisions(broken).sort(), ['alarm.setup.status', 'property.address', 'property.closingDate', 'reminders.enabled']);
});
t('every projection analytics.js sends to Mongo is collision-free and still carries what the rows need', () => {
  const AlarmContract = require('../../models/AlarmContract');
  const ContractPayment = require('../../models/ContractPayment');
  assert.deepStrictEqual(Object.keys(a.FIELD_LISTS).sort(), ['ANALYTICS_FIELDS', 'CLIENT_FIELDS', 'CLIENT_TILE_FIELDS', 'CSV_CONTRACT_FIELDS', 'PAYMENT_FIELDS']);
  for (const [name, fields] of Object.entries(a.FIELD_LISTS)) {
    assert.deepStrictEqual(a.projectionCollisions(fields), [], name);
    assert.ok(fields.split(' ').length > 1, `${name} is not empty`);
    // Mongoose builds the projection without a connection; MongoDB would
    // reject any key whose parent is also a key.
    const Model = name === 'PAYMENT_FIELDS' ? ContractPayment : AlarmContract;
    const keys = Object.keys(Model.find({}).select(fields).projection());
    assert.deepStrictEqual(keys.filter((k) => keys.some((p) => p !== k && k.startsWith(`${p}.`))), [], `${name} as mongoose sends it`);
    assert.ok(!keys.some((k) => /^data$|AlarmSecret|codes\./.test(k)), `${name} never selects document data or codes`);
  }
  const client = a.FIELD_LISTS.CLIENT_FIELDS.split(' ');
  // Each ROW_FIELDS path is selected itself or through a selected parent (reminders, alarm).
  const covered = (f) => client.includes(f) || client.some((p) => f.startsWith(`${p}.`));
  for (const f of metrics.ROW_FIELDS.split(' ')) assert.ok(covered(f), `CLIENT_FIELDS keeps ROW_FIELDS' ${f}`);
  assert.ok(!client.includes('alarm.setup.status'), 'the alarm parent replaces the subpath');
  for (const f of ['reminders', 'alarm', 'payLink', 'portal', 'paymentSetupNudgeSentAt', 'paymentSetupNudgeCount']) assert.ok(client.includes(f), f);
  assert.ok(!client.includes('reminders.enabled'), 'the parent replaces the subpath');
  // toClientRow reads nothing CLIENT_FIELDS does not select (lean docs: a missing field is undefined).
  const row = a.toClientRow({ ...contracts[0], alarm: { accountNumber: 'AK84501' }, reminders: { enabled: true, failedNoticeCount: 1 }, portal: { invitedAt: NOW }, payLink: { sentCount: 2 } }, { now: NOW });
  assert.strictEqual(row.alarm.accountNumber, 'AK84501');
  assert.strictEqual(row.reminders.failedNoticeCount, 1);
  assert.strictEqual(row.payLink.sentCount, 2);
});

group('routes/contractsExtra helpers');
const extra = require('../../routes/contractsExtra');
t('intParam: whole decimal strings in range only', () => {
  const o = { min: 3, max: 36, field: 'months', dflt: 12 };
  assert.strictEqual(extra.helpers.intParam(undefined, o), 12);
  assert.strictEqual(extra.helpers.intParam('', o), 12);
  assert.strictEqual(extra.helpers.intParam('24', o), 24);
  assert.strictEqual(extra.helpers.intParam(' 3 ', o), 3);
  for (const bad of ['2', '37', 'abc', '12.5', '-12', '1e1', ['12'], ['12', '24'], { $gt: 1 }, 12]) {
    assert.throws(() => extra.helpers.intParam(bad, o), (e) => e.code === 'validation_failed' && e.field === 'months', JSON.stringify(bad));
  }
});
t('publicWebhookRow carries bookkeeping only; oneOf validates', () => {
  const row = extra.helpers.publicWebhookRow({ _id: 'w1', provider: 'stripe', eventId: 'evt_1', type: 'invoice.paid', objectId: 'in_1', status: 'failed', attempts: 2, error: 'boom', receivedAt: D('2026-12-01T00:00:00Z'), startedAt: D('2026-12-01T00:00:01Z'), processedAt: null, payload: { secret: 'x' } });
  assert.deepStrictEqual(Object.keys(row).sort(), ['_id', 'attempts', 'createdAt', 'eventId', 'lastError', 'objectId', 'processedAt', 'provider', 'retryable', 'startedAt', 'status', 'type', 'updatedAt']);
  assert.strictEqual(row.retryable, true);
  assert.strictEqual(row.lastError, 'boom');
  assert.strictEqual(row.updatedAt.toISOString(), '2026-12-01T00:00:01.000Z');
  assert.strictEqual(extra.helpers.publicWebhookRow({ status: 'processed', receivedAt: D('2026-12-01T00:00:00Z') }).retryable, false);
  assert.strictEqual(extra.helpers.oneOf('failed', extra.helpers.WEBHOOK_STATUSES, 'status'), 'failed');
  assert.strictEqual(extra.helpers.oneOf('', extra.helpers.WEBHOOK_STATUSES, 'status'), '');
  assert.throws(() => extra.helpers.oneOf('bogus', extra.helpers.WEBHOOK_STATUSES, 'status'), (e) => e.code === 'validation_failed' && e.field === 'status');
  assert.throws(() => extra.helpers.oneOf({ $ne: null }, extra.helpers.WEBHOOK_PROVIDERS, 'provider'), (e) => e.code === 'validation_failed');
  assert.throws(() => extra.helpers.oneOf(['stripe'], extra.helpers.WEBHOOK_PROVIDERS, 'provider'), (e) => e.code === 'validation_failed', 'a one-element array is not coerced');
});

group('routes/contractsExtra over HTTP (stubbed models, no DB)');
const http = require('http');
const express = require('express');
const env = require('../../config/env');
const stripeClient = require('../contracts/stripeClient');
const realWebhookEvents = require('../contracts/webhookEvents');
const savedExtraDeps = { ...extra._deps };
const savedEnv = { stripe: { ...env.stripe }, docusign: { ...env.docusign } };
let prevStripeClient = null;
let server;
let base;
const calls = { analytics: [], clients: [], clientsCsv: [], csv: [], finds: [], retries: [], events: [] };
const W = (n) => `64e00000000000000000000${n}`;
const webhookRows = {
  [W(1)]: { _id: W(1), provider: 'stripe', eventId: 'evt_1', type: 'invoice.paid', objectId: 'in_1', status: 'failed', attempts: 2, error: 'boom', receivedAt: D('2026-12-01T00:00:00Z') },
  [W(2)]: { _id: W(2), provider: 'stripe', eventId: 'evt_2', type: 'invoice.paid', objectId: 'in_2', status: 'processed', attempts: 1, error: '', receivedAt: D('2026-12-02T00:00:00Z'), processedAt: D('2026-12-02T00:00:01Z') },
  [W(3)]: { _id: W(3), provider: 'docusign', eventId: 'ds_3', type: 'envelope-completed', objectId: 'env-3', status: 'failed', attempts: 1, error: 'timeout', receivedAt: D('2026-12-03T00:00:00Z') },
  [W(4)]: { _id: W(4), provider: 'docusign', eventId: 'ds_4', type: 'envelope-completed', objectId: 'env-4', status: 'failed', attempts: realWebhookEvents.MAX_ATTEMPTS, error: 'x', receivedAt: D('2026-12-04T00:00:00Z') },
  [W(5)]: { _id: W(5), provider: 'docusign', eventId: 'ds_5', type: 'envelope-sent', objectId: '', status: 'failed', attempts: 0, error: 'x', receivedAt: D('2026-12-05T00:00:00Z') },
  [W(6)]: { _id: W(6), provider: 'stripe', eventId: 'evt_6', type: 'x', objectId: '', status: 'ignored', attempts: 1, error: '', receivedAt: D('2026-12-06T00:00:00Z') },
};
async function call(method, path, body) {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  // Raw bytes: Response.text() would strip a leading UTF-8 BOM (WHATWG decode).
  const text = Buffer.from(await res.arrayBuffer()).toString('utf8');
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text, headers: res.headers };
}
t('start test server with stubbed deps', async () => {
  Object.assign(env.stripe, { configured: false });
  Object.assign(env.docusign, { configured: false });
  prevStripeClient = stripeClient.stripe();
  stripeClient._setClientForTests(null);
  extra._deps.analytics = () => ({
    ...a,
    analytics: async (args) => {
      calls.analytics.push(args);
      return { months: [], kpis: { mrrCents: 0 }, generatedAt: NOW.toISOString() };
    },
    clientsRows: async (q) => {
      calls.clients.push(q);
      return { items: [], total: 0, page: 1, pages: 1, limit: 25, summary: {} };
    },
    clientsCsv: async (q) => {
      calls.clientsCsv.push(q);
      return a.clientsToCsv([], { taxLabel: 'HST' });
    },
    paymentsCsv: async (f) => {
      calls.csv.push(f);
      return a.paymentsToCsv([], new Map());
    },
  });
  extra._deps.WebhookEvent = () => ({
    find: (filter) => {
      const q = { filter, limit: null };
      calls.finds.push(q);
      const chain = {
        select: () => chain,
        sort: () => chain,
        limit: (n) => {
          q.limit = n;
          return chain;
        },
        lean: async () =>
          Object.values(webhookRows)
            .filter((r) => Object.entries(filter).every(([k, v]) => r[k] === v))
            .slice(0, q.limit || 100),
      };
      return chain;
    },
    aggregate: async () => [
      { _id: { provider: 'stripe', status: 'failed' }, n: 1 },
      { _id: { provider: 'stripe', status: 'processed' }, n: 1 },
      { _id: { provider: 'stripe', status: 'ignored' }, n: 1 },
      { _id: { provider: 'docusign', status: 'failed' }, n: 3 },
    ],
    findById: (id) => ({ select: () => ({ lean: async () => webhookRows[id] || null }) }),
  });
  extra._deps.webhookEvents = () => ({
    ...realWebhookEvents,
    retryWebhookEvent: async (row, handler) => {
      calls.retries.push(row.eventId);
      return { status: 200, body: await handler() };
    },
  });
  extra._deps.envelopeSync = () => ({ applyEnvelopeStatus: async (envelopeId, opts) => ({ contractId: '64c0000000000000000000a1', envelopeId, actor: opts.actor, actorName: opts.actorName }) });
  extra._deps.billing = () => ({ applyStripeEvent: async () => ({ contractId: 'never-reached' }) });
  extra._deps.logContractEvent = async (ev) => {
    calls.events.push(ev);
    return ev;
  };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = { username: 'tester' };
    next();
  });
  app.use('/api/contracts', extra);
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api/contracts`;
});
t('GET /analytics: months range + type validation, project ids filtered, no-store', async () => {
  for (const q of ['months=2', 'months=37', 'months=abc', 'months=12.5', 'months=12&months=24', 'months[]=12']) {
    const r = await call('GET', `/analytics?${q}`);
    assert.strictEqual(r.status, 400, q);
    assert.strictEqual(r.json.error, 'validation_failed', q);
    assert.strictEqual(r.json.field, 'months', q);
  }
  assert.strictEqual(calls.analytics.length, 0, 'nothing fetched on a bad request');
  const dflt = await call('GET', '/analytics?months=');
  assert.strictEqual(dflt.status, 200);
  assert.deepStrictEqual(calls.analytics[0], { projectIds: [], months: 12 });
  const r = await call('GET', `/analytics?months=24&project=${P1},junk,${P2}`);
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(calls.analytics[1], { projectIds: [P1, P2], months: 24 });
  assert.strictEqual(r.json.kpis.mrrCents, 0);
  assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');
});
t('GET /clients: single-string guards, length cap, arrays allowed only for status/project', async () => {
  for (const q of ['q=a&q=b', `q=${'x'.repeat(201)}`, 'page=1&page=2', 'installation[]=installed', 'sort=a&sort=b']) {
    const r = await call('GET', `/clients?${q}`);
    assert.strictEqual(r.status, 400, q);
    assert.strictEqual(r.json.error, 'validation_failed', q);
  }
  assert.strictEqual(calls.clients.length, 0);
  const r = await call('GET', `/clients?q=jane&installation=installed&status=active&status=past_due&project=${P1}&page=2&limit=10`);
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(calls.clients[0], { q: 'jane', installation: 'installed', status: ['active', 'past_due'], project: P1, page: '2', limit: '10' });
  assert.deepStrictEqual(r.json, { items: [], total: 0, page: 1, pages: 1, limit: 25, summary: {} });
  assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');
});
t('GET /payments.csv: dates must be single strings; CSV headers, BOM and a range-named attachment', async () => {
  const bad = await call('GET', '/payments.csv?from=2026-01-01&from=2026-02-01');
  assert.strictEqual(bad.status, 400);
  assert.strictEqual(bad.json.field, 'from');
  const r = await call('GET', `/payments.csv?from=2026-11-01&to=2026-11-30&project=${P1}`);
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(calls.csv[0], { from: '2026-11-01', to: '2026-11-30', project: P1 });
  assert.match(r.headers.get('content-type'), /^text\/csv/);
  assert.strictEqual(r.headers.get('content-disposition'), 'attachment; filename="monitoring-payments-2026-11-01_to_2026-11-30.csv"');
  assert.strictEqual(r.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(r.text.startsWith('\uFEFFContract,Homeowner,'), JSON.stringify(r.text.slice(0, 30)));
  const today = await call('GET', '/payments.csv');
  assert.match(today.headers.get('content-disposition'), /monitoring-payments-\d{4}-\d{2}-\d{2}\.csv/);
});
t('GET /clients.csv: the Clients filters (installation, docs, account included) pass through; same guards as /clients; CSV headers + BOM', async () => {
  for (const q of ['q=a&q=b', `q=${'x'.repeat(201)}`, 'installation[]=installed', 'docs=missing&docs=missing', 'sort=a&sort=b']) {
    const r = await call('GET', `/clients.csv?${q}`);
    assert.strictEqual(r.status, 400, q);
    assert.strictEqual(r.json.error, 'validation_failed', q);
  }
  assert.strictEqual(calls.clientsCsv.length, 0, 'nothing fetched on a bad request');
  const r = await call('GET', `/clients.csv?q=jane&installation=installed&docs=missing&account=1&status=active&status=past_due&project=${P1}&sort=account`);
  assert.strictEqual(r.status, 200, r.text.slice(0, 200));
  assert.deepStrictEqual(calls.clientsCsv[0], { q: 'jane', installation: 'installed', docs: 'missing', account: '1', status: ['active', 'past_due'], project: P1, sort: 'account' });
  assert.match(r.headers.get('content-type'), /^text\/csv; charset=utf-8/);
  assert.match(r.headers.get('content-disposition'), /^attachment; filename="monitoring-clients-\d{4}-\d{2}-\d{2}\.csv"$/);
  assert.strictEqual(r.headers.get('x-content-type-options'), 'nosniff');
  assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');
  assert.ok(r.text.startsWith(`\uFEFF${CLIENT_CSV_HEADER('HST')}\r\n`), JSON.stringify(r.text.slice(0, 60)));
  assert.strictEqual(calls.clients.length, 1, 'the JSON list was not called for the CSV');
  // GET /clients still answers JSON: the two paths do not shadow each other.
  const json = await call('GET', '/clients?installation=installed');
  assert.strictEqual(json.status, 200);
  assert.deepStrictEqual(json.json.items, []);
  assert.strictEqual(calls.clients.length, 2);
});
t('GET /webhooks: limit / status / provider validation, bookkeeping rows only, counts', async () => {
  for (const q of ['limit=0', 'limit=501', 'limit=abc', 'limit=5&limit=6', 'status=bogus', 'provider=bogus', 'provider[]=stripe']) {
    const r = await call('GET', `/webhooks?${q}`);
    assert.strictEqual(r.status, 400, q);
    assert.strictEqual(r.json.error, 'validation_failed', q);
  }
  assert.strictEqual(calls.finds.length, 0);
  const r = await call('GET', '/webhooks?status=failed&provider=stripe&limit=5');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(calls.finds[0].filter, { status: 'failed', provider: 'stripe' });
  assert.strictEqual(calls.finds[0].limit, 5);
  assert.strictEqual(r.json.items.length, 1);
  assert.strictEqual(r.json.items[0].eventId, 'evt_1');
  assert.strictEqual(r.json.items[0].lastError, 'boom');
  assert.strictEqual(r.json.items[0].retryable, true);
  assert.ok(!('error' in r.json.items[0]) && !('payload' in r.json.items[0]));
  assert.strictEqual(r.json.counts.total, 6);
  assert.strictEqual(r.json.counts.failed, 4);
  assert.strictEqual(r.json.counts.processed, 1);
  assert.deepStrictEqual(r.json.byProvider.docusign, { total: 3, failed: 3 });
  assert.deepStrictEqual(r.json.providers, { stripe: { configured: false }, docusign: { configured: false } });
  const all = await call('GET', '/webhooks');
  assert.deepStrictEqual(calls.finds[1], { filter: {}, limit: 100 });
  assert.strictEqual(all.json.items.length, 6);
});
t('POST /webhooks/:id/retry: 404 / 409 invalid_state / 503 not_configured branches', async () => {
  const notFound = await call('POST', '/webhooks/bad-id/retry');
  assert.strictEqual(notFound.status, 404);
  assert.strictEqual(notFound.json.error, 'not_found');
  assert.strictEqual((await call('POST', `/webhooks/${W(9)}/retry`)).status, 404);
  const processed = await call('POST', `/webhooks/${W(2)}/retry`);
  assert.strictEqual(processed.status, 409);
  assert.strictEqual(processed.json.error, 'invalid_state');
  assert.match(processed.json.message, /already processed/);
  assert.strictEqual((await call('POST', `/webhooks/${W(6)}/retry`)).status, 409, 'ignored rows are final too');
  const stripeOff = await call('POST', `/webhooks/${W(1)}/retry`);
  assert.strictEqual(stripeOff.status, 503, JSON.stringify(stripeOff.json));
  assert.strictEqual(stripeOff.json.error, 'not_configured');
  assert.match(stripeOff.json.message, /Stripe/);
  const dsOff = await call('POST', `/webhooks/${W(3)}/retry`);
  assert.strictEqual(dsOff.status, 503);
  assert.match(dsOff.json.message, /DocuSign/);
  assert.strictEqual(calls.retries.length, 0, 'nothing replayed');
  Object.assign(env.docusign, { configured: true });
  const exhausted = await call('POST', `/webhooks/${W(4)}/retry`);
  assert.strictEqual(exhausted.status, 409);
  assert.match(exhausted.json.message, /attempted 8 times/);
  const noEnvelope = await call('POST', `/webhooks/${W(5)}/retry`);
  assert.strictEqual(noEnvelope.status, 409);
  assert.match(noEnvelope.json.message, /no envelope id/);
  assert.strictEqual(calls.retries.length, 0);
});
t('POST /webhooks/:id/retry: a DocuSign replay re-syncs the envelope and audits the contract', async () => {
  Object.assign(env.docusign, { configured: true });
  const r = await call('POST', `/webhooks/${W(3)}/retry`);
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(r.json.ok, true);
  assert.deepStrictEqual(r.json.result, { contractId: '64c0000000000000000000a1', envelopeId: 'env-3', actor: 'user', actorName: 'tester' });
  assert.strictEqual(r.json.row.eventId, 'ds_3');
  assert.ok(!('error' in r.json.row));
  assert.deepStrictEqual(calls.retries, ['ds_3']);
  assert.strictEqual(calls.events.length, 1);
  assert.strictEqual(calls.events[0].type, 'admin_action');
  assert.strictEqual(calls.events[0].actorName, 'tester');
  assert.strictEqual(calls.events[0].contract, '64c0000000000000000000a1');
  assert.match(calls.events[0].message, /docusign webhook envelope-completed replayed by staff/);
});
t('stop test server + restore deps, env and the Stripe client', async () => {
  await new Promise((r) => server.close(r));
  Object.assign(extra._deps, savedExtraDeps);
  Object.assign(env.stripe, savedEnv.stripe);
  Object.assign(env.docusign, savedEnv.docusign);
  stripeClient._setClientForTests(prevStripeClient);
  assert.strictEqual(extra._deps.analytics(), a, 'real analytics module back in place');
});

group('scripts/seedBoot.migrateAlarmDefaults arms the account counter (stubbed Setting.collection, no DB)');
const seedBoot = require('../../scripts/seedBoot');
const Setting = require('../../models/Setting');
// A tiny stand-in for the stored singleton: matches the two filters the
// migration uses (equality and {$exists:false} on dotted paths) and applies
// a $set of dotted paths, so the tests see what Mongo would keep.
const getPath = (doc, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), doc);
function setPath(doc, path, value) {
  const keys = path.split('.');
  let o = doc;
  for (const k of keys.slice(0, -1)) {
    if (o[k] == null || typeof o[k] !== 'object') o[k] = {};
    o = o[k];
  }
  o[keys[keys.length - 1]] = value;
}
function storedMatches(doc, filter) {
  return Object.entries(filter).every(([k, v]) => {
    if (v && typeof v === 'object' && '$exists' in v) return (getPath(doc, k) !== undefined) === v.$exists;
    return getPath(doc, k) === v;
  });
}
// Runs the migration against `doc` with console captured; `fail` makes the
// n-th updateOne reject. Returns { result, writes, logs, errors, doc }.
async function runMigration(doc, { fail = -1 } = {}) {
  const writes = [];
  const logs = [];
  const errors = [];
  const saved = { updateOne: Setting.collection.updateOne, log: console.log, error: console.error };
  Setting.collection.updateOne = async (filter, update) => {
    writes.push({ filter, update });
    if (writes.length - 1 === fail) throw new Error('connection reset');
    if (!doc || !storedMatches(doc, filter)) return { matchedCount: 0, modifiedCount: 0 };
    for (const [k, v] of Object.entries(update.$set)) setPath(doc, k, v);
    return { matchedCount: 1, modifiedCount: 1 };
  };
  console.log = (...args) => logs.push(args.join(' '));
  console.error = (...args) => errors.push(args.join(' '));
  try {
    return { result: await seedBoot.migrateAlarmDefaults(), writes, logs, errors, doc };
  } finally {
    Setting.collection.updateOne = saved.updateOne;
    console.log = saved.log;
    console.error = saved.error;
  }
}
t('exports the counter defaults the schema promises (84500 → AK84501) and the filter keyed on the counter itself', () => {
  assert.deepStrictEqual(seedBoot.ACCOUNT_COUNTER_DEFAULTS, { 'alarm.accountSeq': 84500, 'alarm.accountPrefix': 'AK', 'alarm.accountDigits': 5 });
  assert.deepStrictEqual(seedBoot.ACCOUNT_COUNTER_FILTER, { key: 'singleton', 'alarm.accountSeq': { $exists: false } });
  assert.strictEqual(seedBoot.firstAccountNumber(), 'AK84501');
  // The same defaults the Setting schema applies to a fresh singleton.
  const fresh = new Setting({ key: 'singleton' }).toObject();
  assert.strictEqual(fresh.alarm.accountSeq, 84500);
  assert.strictEqual(fresh.alarm.accountPrefix, 'AK');
  assert.strictEqual(fresh.alarm.accountDigits, 5);
});
t('main-shaped singleton (no alarm group at all): adds the PR #52 group AND arms the counter, in two statements', async () => {
  const { result, writes, logs, doc } = await runMigration({ key: 'singleton', emailFromName: 'Genius' });
  assert.deepStrictEqual(result, { alarmGroupAdded: true, accountCounterArmed: true });
  assert.strictEqual(writes.length, 2);
  assert.deepStrictEqual(writes[0].filter, { key: 'singleton', alarm: { $exists: false } });
  assert.strictEqual(writes[0].update.$set.alarm.contractSeq, 0);
  assert.deepStrictEqual(writes[1].filter, { key: 'singleton', 'alarm.accountSeq': { $exists: false } });
  assert.deepStrictEqual(writes[1].update, { $set: { 'alarm.accountSeq': 84500, 'alarm.accountPrefix': 'AK', 'alarm.accountDigits': 5 } });
  assert.strictEqual(doc.alarm.accountSeq, 84500, 'a raw $inc now yields 84501 → AK84501, not 1 → AK00001');
  assert.strictEqual(doc.alarm.contractSeq, 0, 'the PR #52 fields are still written');
  assert.strictEqual(doc.emailFromName, 'Genius', 'nothing else touched');
  assert.ok(logs.some((l) => l.includes('[migration] added alarm monitoring settings defaults')), logs.join('\n'));
  assert.ok(logs.some((l) => /\[migration\] armed the monitoring account counter at 84500 \(next number AK84501\)/.test(l)), logs.join('\n'));
});
t('PR #52-shaped singleton (alarm group, no counter): the group write matches nothing, the counter is still armed', async () => {
  const { result, writes, logs, doc } = await runMigration({ key: 'singleton', alarm: { contractSeq: 7, termsVersion: '2026-11' } });
  assert.deepStrictEqual(result, { alarmGroupAdded: false, accountCounterArmed: true });
  assert.strictEqual(writes.length, 2, 'the counter statement runs whether or not the group existed');
  assert.deepStrictEqual(doc.alarm, { contractSeq: 7, termsVersion: '2026-11', accountSeq: 84500, accountPrefix: 'AK', accountDigits: 5 });
  assert.ok(!logs.some((l) => l.includes('added alarm monitoring settings defaults')));
  assert.ok(logs.some((l) => l.includes('armed the monitoring account counter')));
});
t('a stored counter is never overwritten (not even prefix / digits), and nothing is logged', async () => {
  const stored = { key: 'singleton', alarm: { contractSeq: 7, accountSeq: 84507, accountPrefix: 'AP', accountDigits: 6 } };
  const { result, writes, logs, doc } = await runMigration(stored);
  assert.deepStrictEqual(result, { alarmGroupAdded: false, accountCounterArmed: false });
  assert.strictEqual(writes.length, 2);
  assert.deepStrictEqual(doc.alarm, { contractSeq: 7, accountSeq: 84507, accountPrefix: 'AP', accountDigits: 6 });
  assert.deepStrictEqual(logs, []);
  // A counter that was explicitly set to 0 is "stored" too: $exists, not truthiness.
  const zero = await runMigration({ key: 'singleton', alarm: { accountSeq: 0 } });
  assert.strictEqual(zero.result.accountCounterArmed, false);
  assert.strictEqual(zero.doc.alarm.accountSeq, 0);
});
t('a failing write never throws (startup must not block) and the counter statement still runs after a failed group write', async () => {
  const { result, writes, errors, doc } = await runMigration({ key: 'singleton' }, { fail: 0 });
  assert.deepStrictEqual(result, { alarmGroupAdded: false, accountCounterArmed: true });
  assert.strictEqual(writes.length, 2);
  assert.strictEqual(doc.alarm.accountSeq, 84500);
  assert.ok(errors.some((e) => /alarm settings defaults failed: connection reset/.test(e)), errors.join('\n'));
  const second = await runMigration({ key: 'singleton', alarm: {} }, { fail: 1 });
  assert.deepStrictEqual(second.result, { alarmGroupAdded: false, accountCounterArmed: false });
  assert.ok(second.errors.some((e) => /monitoring account counter default failed: connection reset/.test(e)));
  // No singleton yet (first ever boot): nothing matches, nothing breaks; Mongoose's create() writes the schema defaults.
  const none = await runMigration(null);
  assert.deepStrictEqual(none.result, { alarmGroupAdded: false, accountCounterArmed: false });
});

module.exports = done();
