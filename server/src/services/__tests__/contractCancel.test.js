/**
 * Staff cancel, refunds and the one cancel email (billing.js, design §3.1–3.5):
 * the pure refund maths, the Cancel dialog preview, cancelContract against a
 * fake Stripe client (basil invoice payments, idempotency keys, open invoices
 * voided, refund failures), the legal-minimum refusals before anything is
 * touched, and the client's own portal cancel (scheduleCustomerCancel) that
 * staff then finish.
 *
 * No database, no network: the models are swapped for in-memory fakes and
 * Stripe for a recorded fake. Fictional data only.
 *
 * Run: node server/src/services/__tests__/contractCancel.test.js
 * (also part of npm run test:contracts).
 */
const assert = require('assert');
const mongoose = require('mongoose');
const { t, group, done } = require('./contractHarness')(__filename);
const env = require('../../config/env');
const billing = require('../contracts/billing');
const stripeClient = require('../contracts/stripeClient');
const emails = require('../contracts/emails');
const status = require('../contracts/status');
const AlarmContract = require('../../models/AlarmContract');
const ContractPayment = require('../../models/ContractPayment');
const ContractEvent = require('../../models/ContractEvent');
const LotEvent = require('../../models/LotEvent');

const DAY = 24 * 60 * 60 * 1000;
const D = (iso) => new Date(iso);
const unix = (d) => Math.floor(d.getTime() / 1000);
const NOW = D('2026-12-17T12:00:00Z');
const oid = () => new mongoose.Types.ObjectId();

// The two monthly payments most tests use: November (used up) and December
// (14.5 of 31 days left at NOW → 1744 of 3728 unused).
const NOV = { periodStart: D('2026-11-01T00:00:00Z'), periodEnd: D('2026-12-01T00:00:00Z'), paidAt: D('2026-11-01T01:00:00Z') };
const DEC = { periodStart: D('2026-12-01T00:00:00Z'), periodEnd: D('2027-01-01T00:00:00Z'), paidAt: D('2026-12-01T01:00:00Z') };
const paymentRow = (invoiceId, o = {}) => ({
  _id: oid(),
  stripeInvoiceId: invoiceId,
  number: `INV-${invoiceId}`,
  status: 'paid',
  amountPaidCents: 3728,
  amountRefundedCents: 0,
  totalCents: 3728,
  ...o,
});

group('refund maths (pure)');
t('refundOptions: last payment, its unused days, every payment (net of refunds), payments after the notice', () => {
  const rows = [
    paymentRow('in_nov', NOV),
    paymentRow('in_dec', DEC),
    paymentRow('in_open', { status: 'open', amountPaidCents: 0, ...DEC }),
    paymentRow('in_refunded', { amountRefundedCents: 3728, ...NOV }),
  ];
  const o = billing.refundOptions(rows, { now: NOW });
  assert.deepStrictEqual(o.none, { cents: 0 });
  assert.deepStrictEqual(o.last_payment, { cents: 3728, invoiceId: 'in_dec', number: 'INV-in_dec', paidAt: DEC.paidAt });
  assert.strictEqual(o.unused_days.cents, Math.round((3728 * 14.5) / 31));
  assert.strictEqual(o.unused_days.cents, 1744);
  assert.strictEqual(o.unused_days.daysLeft, 15);
  assert.strictEqual(o.unused_days.totalDays, 31);
  assert.strictEqual(o.unused_days.invoiceId, 'in_dec');
  assert.deepStrictEqual(o.all_payments, { cents: 7456, count: 2 });
  assert.deepStrictEqual(o.afterNotice, { cents: 0, invoiceIds: [] });
  const notice = billing.refundOptions(rows, { now: NOW, noticeAt: D('2026-11-20T00:00:00Z') });
  assert.deepStrictEqual(notice.afterNotice, { cents: 3728, invoiceIds: ['in_dec'] });
  // A partial refund already made counts against what is left.
  const partial = billing.refundOptions([paymentRow('in_dec', { ...DEC, amountRefundedCents: 3000 })], { now: NOW });
  assert.strictEqual(partial.last_payment.cents, 728);
  assert.strictEqual(partial.unused_days.cents, 728, 'never more than is left on the invoice');
  const none = billing.refundOptions([], { now: NOW });
  assert.strictEqual(none.last_payment.cents, 0);
  assert.strictEqual(none.unused_days.cents, 0);
});
t('planRefunds: one refund per invoice; payments after the notice always in full; s. 83 keep from the newest first', () => {
  const rows = [paymentRow('in_nov', NOV), paymentRow('in_dec', DEC)];
  assert.deepStrictEqual(billing.planRefunds(rows, 'none', { now: NOW }), []);
  assert.deepStrictEqual(billing.planRefunds(rows, 'last_payment', { now: NOW }), [{ invoiceId: 'in_dec', cents: 3728 }]);
  assert.deepStrictEqual(billing.planRefunds(rows, 'unused_days', { now: NOW }), [{ invoiceId: 'in_dec', cents: 1744 }]);
  assert.deepStrictEqual(billing.planRefunds(rows, 'all_payments', { now: NOW }), [
    { invoiceId: 'in_dec', cents: 3728 },
    { invoiceId: 'in_nov', cents: 3728 },
  ]);
  // December was charged after the client's notice (Nov 20): refunded in full
  // even with "no refund"; November's unused part is 0 and drops out.
  assert.deepStrictEqual(billing.planRefunds(rows, 'none', { now: NOW, noticeAt: D('2026-11-20T00:00:00Z') }), [{ invoiceId: 'in_dec', cents: 3728, afterNotice: true }]);
  assert.deepStrictEqual(billing.planRefunds(rows, 'unused_days', { now: NOW, noticeAt: D('2026-11-20T00:00:00Z') }), [{ invoiceId: 'in_dec', cents: 3728, afterNotice: true }]);
  assert.deepStrictEqual(billing.planRefunds(rows, 'all_payments', { now: NOW, keepCents: 1000 }), [
    { invoiceId: 'in_dec', cents: 2728 },
    { invoiceId: 'in_nov', cents: 3728 },
  ]);
  assert.deepStrictEqual(billing.planRefunds(rows, 'all_payments', { now: NOW, keepCents: 5000 }), [{ invoiceId: 'in_nov', cents: 2456 }]);
});
t('summarizeRefunds: failed > pending > succeeded; failed amounts are not counted as refunded', () => {
  assert.deepStrictEqual(billing.summarizeRefunds([]), { status: '', cents: 0, ids: [], error: '' });
  assert.deepStrictEqual(
    billing.summarizeRefunds([
      { status: 'succeeded', cents: 100, refundId: 're_1' },
      { status: 'pending', cents: 50, refundId: 're_2' },
    ]),
    { status: 'pending', cents: 150, ids: ['re_1', 're_2'], error: '' }
  );
  assert.deepStrictEqual(
    billing.summarizeRefunds([
      { status: 'succeeded', cents: 100, refundId: 're_1' },
      { status: 'failed', cents: 70, refundId: '', error: 'Charge has expired for refund' },
    ]),
    { status: 'failed', cents: 100, ids: ['re_1'], error: 'Charge has expired for refund' }
  );
  const map = billing._internal.mapRefundStatus;
  assert.deepStrictEqual(['succeeded', 'pending', 'requires_action', 'failed', 'canceled'].map(map), ['succeeded', 'pending', 'pending', 'failed', 'failed']);
});
t('cancelEmailData: the data.cancel every canceled email gets, whichever path sends it', () => {
  const ended = {
    cancel: { when: 'now', initiatedBy: 'customer', refundKind: 'unused_days', refundCents: 1744, refundStatus: 'succeeded' },
    billing: { status: 'canceled', endedAt: NOW, pmBrand: 'visa', pmLast4: '4242' },
  };
  assert.deepStrictEqual(billing.cancelEmailData(ended, { now: NOW }), {
    when: 'now',
    scheduled: false,
    effectiveAt: NOW,
    refundKind: 'unused_days',
    refundCents: 1744,
    refundStatus: 'succeeded',
    cardBrand: 'visa',
    cardLast4: '4242',
    initiatedBy: 'customer',
    variant: '',
  });
  assert.strictEqual(billing.cancelEmailData(ended, { now: NOW, variant: 'restart' }).variant, 'restart');
  assert.strictEqual(billing.cancelEmailData(ended, { now: NOW, variant: 'other' }).variant, '');
  const scheduled = billing.cancelEmailData(
    { cancel: { when: 'period_end', refundKind: 'none' }, billing: { status: 'active', cancelAtPeriodEnd: true, currentPeriodEnd: DEC.periodEnd } },
    { now: NOW }
  );
  assert.strictEqual(scheduled.when, 'period_end');
  assert.strictEqual(scheduled.scheduled, true);
  assert.strictEqual(scheduled.effectiveAt.getTime(), DEC.periodEnd.getTime());
  // No cancel record (dunning ended it, the Billing Portal): from the mirror.
  const dunning = billing.cancelEmailData({ billing: { status: 'canceled', canceledAt: NOW } }, { now: NOW });
  assert.strictEqual(dunning.when, 'now');
  assert.strictEqual(dunning.refundKind, 'none');
  assert.strictEqual(dunning.effectiveAt.getTime(), NOW.getTime());
});
t('cancelChoiceFrom: the staff body to a clean choice (legacy atPeriodEnd kept)', () => {
  const choice = billing._internal.cancelChoiceFrom;
  const fieldOf = (input) => {
    try {
      choice(input);
    } catch (err) {
      assert.strictEqual(err.code, 'validation_failed');
      return err.field;
    }
    return null;
  };
  assert.deepStrictEqual(choice({}), { when: 'period_end', refund: 'none', initiatedBy: 'customer', reason: '', customerAgreedToLess: null, statutoryOverride: null, s83: null });
  assert.strictEqual(choice({ atPeriodEnd: false }).when, 'now');
  assert.strictEqual(choice({ when: 'now', atPeriodEnd: true }).when, 'now');
  assert.strictEqual(fieldOf({ when: 'soon' }), 'when');
  assert.strictEqual(fieldOf({ refund: 'half' }), 'refund');
  assert.strictEqual(fieldOf({ initiatedBy: 'neighbour' }), 'initiatedBy');
  assert.strictEqual(choice({ reason: '  Moved\r\naway ' }).reason, 'Moved away');
  assert.strictEqual(choice({ customerAgreedToLess: { note: '  ' } }).customerAgreedToLess, null);
  assert.deepStrictEqual(choice({ statutoryOverride: { note: ' Asked in writing ' } }).statutoryOverride, { note: 'Asked in writing' });
  assert.deepStrictEqual(choice({ s83: { customerAskedToStartAt: '2026-12-02', keepCents: '300', note: 'By email' } }).s83, {
    customerAskedToStartAt: '2026-12-02',
    keepCents: 300,
    note: 'By email',
  });
});

// ---------------------------------------------------------------------------
// In-memory models + a recorded fake Stripe
// ---------------------------------------------------------------------------

const getPath = (o, p) => p.split('.').reduce((v, k) => (v == null ? undefined : v[k]), o);
const setPath = (o, p, val) => {
  const ks = p.split('.');
  let cur = o;
  for (const k of ks.slice(0, -1)) cur = cur[k] = cur[k] && typeof cur[k] === 'object' ? cur[k] : {};
  cur[ks[ks.length - 1]] = val;
};
const norm = (v) => (v instanceof mongoose.Types.ObjectId ? String(v) : v instanceof Date ? v.getTime() : v);
const eq = (a, b) => (b === null ? a == null : norm(a) === norm(b));
function matchCond(val, cond) {
  if (cond && typeof cond === 'object' && !(cond instanceof Date) && !(cond instanceof mongoose.Types.ObjectId)) {
    return Object.entries(cond).every(([op, arg]) => {
      switch (op) {
        case '$in': return arg.some((x) => eq(val, x));
        case '$nin': return !arg.some((x) => eq(val, x));
        case '$ne': return !eq(val, arg);
        case '$exists': return (val !== undefined) === Boolean(arg);
        case '$lt': return val != null && norm(val) < norm(arg);
        case '$lte': return val != null && norm(val) <= norm(arg);
        case '$gt': return val != null && norm(val) > norm(arg);
        case '$gte': return val != null && norm(val) >= norm(arg);
        default: throw new Error(`fake: unsupported operator ${op}`);
      }
    });
  }
  return eq(val, cond);
}
function matches(doc, filter) {
  return Object.entries(filter).every(([k, cond]) => {
    if (k === '$or') return cond.some((f) => matches(doc, f));
    if (k === '$and') return cond.every((f) => matches(doc, f));
    return matchCond(getPath(doc, k), cond);
  });
}
const clone = (o) => {
  if (o == null || typeof o !== 'object' || o instanceof Date || o instanceof mongoose.Types.ObjectId) return o;
  if (Array.isArray(o)) return o.map(clone);
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, clone(v)]));
};
const q = (v) => {
  const p = Promise.resolve(clone(v));
  const chain = { lean: () => p, select: () => chain, sort: () => chain, limit: () => chain, then: (a, b) => p.then(a, b) };
  return chain;
};
function fakeModel(Model, rows) {
  const originals = {};
  const patch = {
    findById: (id) => q(rows.find((r) => String(r._id) === String(id)) || null),
    findOne: (f) => q(rows.find((r) => matches(r, f)) || null),
    find: (f) => q(rows.filter((r) => matches(r, f))),
    exists: async (f) => (rows.some((r) => matches(r, f)) ? { _id: 1 } : null),
    create: async (doc) => {
      const d = { _id: oid(), createdAt: new Date(), ...clone(doc) };
      rows.push(d);
      return d;
    },
    updateOne: async (f, u) => {
      const d = rows.find((r) => matches(r, f));
      if (!d) return { matchedCount: 0, modifiedCount: 0 };
      for (const [k, v] of Object.entries(u.$set || {})) setPath(d, k, clone(v));
      return { matchedCount: 1, modifiedCount: 1 };
    },
  };
  for (const k of Object.keys(patch)) {
    originals[k] = Object.prototype.hasOwnProperty.call(Model, k) ? Model[k] : undefined;
    Model[k] = patch[k];
  }
  return () => {
    for (const [k, v] of Object.entries(originals)) {
      if (v === undefined) delete Model[k];
      else Model[k] = v;
    }
  };
}

const db = { contracts: [], payments: [], events: [], lotEvents: [] };
const sent = [];
const alerts = [];
const calls = [];
const restorers = [];
const savedEnv = { ...env.stripe };
const savedEmails = { sendContractEmail: emails.sendContractEmail, sendAdminAlert: emails.sendAdminAlert };

function reset() {
  sent.length = 0;
  alerts.length = 0;
  calls.length = 0;
}
const called = (name) => calls.filter((c) => c.name === name);
const contractNow = (c) => db.contracts.find((x) => String(x._id) === String(c._id));
const eventsOf = (c, type) => db.events.filter((e) => String(e.contract) === String(c._id) && (!type || e.type === type));
const cancelEmails = (c) => sent.filter((s) => s.kind === 'canceled' && s.contractId === String(c._id));

// A signed, paying contract: online signature with the copy emailed at once
// and monitoring started, so no statutory window is open at NOW.
function makeContract(extra = {}) {
  const c = {
    _id: oid(),
    number: 'GA-2026-00077',
    lot: oid(),
    project: oid(),
    clientType: 'lot',
    isCurrent: true,
    property: { projectName: 'Example Meadows', lotNumber: '12' },
    purchasers: [{ role: 'buyer', name: 'Jane Example', email: 'jane@example.com', phone: '416-555-0100' }],
    signingMode: 'remote',
    signingDetails: {},
    package: 'smart',
    pricing: { unitCents: 3299, taxBps: 1300, taxCents: 429, totalCents: 3728, currency: 'cad' },
    envelope: { status: 'completed' },
    signedAt: D('2026-10-01T15:00:00Z'),
    monitoringStartedAt: D('2026-10-02T15:00:00Z'),
    documents: { copySentAt: D('2026-10-01T15:05:00Z') },
    legalRules: 2,
    cancelPolicy: 'end_of_month',
    billing: { status: 'active', subscriptionId: 'sub_x', customerId: 'cus_x', currentPeriodEnd: DEC.periodEnd, pmBrand: 'visa', pmLast4: '4242' },
    cancelReason: '',
    ...extra,
  };
  c.status = status.deriveContractStatus(c);
  db.contracts.push(c);
  return c;
}
function pay(c, invoiceId, o = {}) {
  const row = { ...paymentRow(invoiceId, o), contract: c._id };
  db.payments.push(row);
  return row;
}

function fakeStripe(h) {
  const rec = (name) => async (...args) => {
    calls.push({ name, args });
    if (!h[name]) throw new Error(`fake stripe: unexpected call ${name}`);
    return h[name](...args);
  };
  return {
    checkout: { sessions: { expire: rec('sessions.expire'), retrieve: rec('sessions.retrieve') } },
    subscriptions: { retrieve: rec('subscriptions.retrieve'), cancel: rec('subscriptions.cancel'), update: rec('subscriptions.update') },
    invoices: { list: rec('invoices.list'), voidInvoice: rec('invoices.voidInvoice') },
    invoicePayments: { list: rec('invoicePayments.list') },
    refunds: { create: rec('refunds.create'), retrieve: rec('refunds.retrieve') },
  };
}
// A basil subscription in the state the fake keeps.
function subscription(id, o = {}) {
  return {
    id,
    object: 'subscription',
    customer: 'cus_x',
    status: 'active',
    start_date: unix(D('2026-10-02T15:00:00Z')),
    cancel_at_period_end: false,
    canceled_at: null,
    ended_at: null,
    metadata: {},
    items: { data: [{ id: 'si_1', current_period_start: unix(DEC.periodStart), current_period_end: unix(DEC.periodEnd), price: { id: 'price_smart' } }] },
    default_payment_method: { id: 'pm_1', object: 'payment_method', type: 'card', card: { brand: 'visa', last4: '4242', exp_month: 4, exp_year: 2030 } },
    ...o,
  };
}
// Stripe for one contract: cancel / update move the subscription; the open
// invoices, the invoice payments and the refund answer come from `state`.
function useStripe(state) {
  stripeClient._setClientForTests(
    fakeStripe({
      'subscriptions.cancel': async () => {
        state.sub = { ...state.sub, status: 'canceled', canceled_at: unix(NOW), ended_at: unix(NOW) };
        return state.sub;
      },
      'subscriptions.update': async (id, params) => {
        state.sub = { ...state.sub, cancel_at_period_end: Boolean(params.cancel_at_period_end) };
        return state.sub;
      },
      'subscriptions.retrieve': async () => state.sub,
      'invoices.list': async () => ({ data: state.openInvoices || [] }),
      'invoices.voidInvoice': async (invId) => ({ id: invId, status: 'void' }),
      'invoicePayments.list': async ({ invoice }) => ({ data: (state.invoicePayments || {})[invoice] || [] }),
      'refunds.create': async (params, opts) => state.refund(params, opts),
      'sessions.expire': async (sid) => ({ id: sid, status: 'expired' }),
      ...(state.extra || {}),
    })
  );
}
const paidBy = (type, ref, amount = 3728) => ({
  id: `inpay_${ref}`,
  status: 'paid',
  amount_paid: amount,
  payment: type === 'charge' ? { type: 'charge', charge: ref } : { type: 'payment_intent', payment_intent: ref },
});

group('cancel flows (fake Stripe, in-memory models)');
t('setup', () => {
  restorers.push(fakeModel(AlarmContract, db.contracts));
  restorers.push(fakeModel(ContractPayment, db.payments));
  restorers.push(fakeModel(ContractEvent, db.events));
  restorers.push(fakeModel(LotEvent, db.lotEvents));
  Object.assign(env.stripe, { configured: true, billable: true, taxRateId: 'txr_hst', mode: 'test' });
  emails.sendContractEmail = async (a) => {
    sent.push({ kind: a.kind, contractId: String(a.contract && a.contract._id), data: a.data });
    return { ok: true, messageId: `m${sent.length}` };
  };
  emails.sendAdminAlert = async (a) => {
    alerts.push(a);
    return { ok: true };
  };
});

t('preview: what each refund pays, the policy, the recommendation for the client and for us', async () => {
  const c = makeContract({ billing: { status: 'active', subscriptionId: 'sub_prev', customerId: 'cus_prev', currentPeriodEnd: DEC.periodEnd, pmBrand: 'visa', pmLast4: '4242' } });
  pay(c, 'in_nov', NOV);
  pay(c, 'in_dec', DEC);
  const p = await billing.cancelPreview(c._id, { now: NOW });
  assert.strictEqual(p.status, 'active');
  assert.strictEqual(p.canCancelNow, true);
  assert.strictEqual(p.canSchedule, true);
  assert.strictEqual(p.policy, 'end_of_month');
  assert.strictEqual(p.initiatedBy, 'customer');
  assert.strictEqual(p.lastPayment.cents, 3728);
  assert.strictEqual(p.unusedDays.cents, 1744);
  assert.strictEqual(p.unusedDays.daysLeft, 15);
  assert.deepStrictEqual(p.allPayments, { cents: 7456, count: 2 });
  assert.deepStrictEqual(p.statutory, { open: false, rule: '', rules: [], label: '', endsAt: null, enforced: true });
  assert.deepStrictEqual(p.s83, { allowed: false });
  assert.deepStrictEqual(p.recommended, { when: 'period_end', refund: 'none' });
  assert.strictEqual(p.minimum.refund, 'none');
  assert.deepStrictEqual(p.byInitiator.company.recommended, { when: 'now', refund: 'unused_days' });
  assert.strictEqual(p.byInitiator.company.minimum.refund, 'unused_days');
  assert.strictEqual(p.cancelRequest, null);
  assert.deepStrictEqual(p.billing, { currentPeriodEnd: DEC.periodEnd, cancelAtPeriodEnd: false, cardBrand: 'visa', cardLast4: '4242' });
  const company = await billing.cancelPreview(c._id, { now: NOW, initiatedBy: 'company' });
  assert.strictEqual(company.initiatedBy, 'company');
  assert.deepStrictEqual(company.recommended, { when: 'now', refund: 'unused_days' });

  // In person, copy handed over yesterday: the cooling-off period is open,
  // a full refund is the minimum and s. 83 compensation is possible.
  const fresh = makeContract({
    signingMode: 'paper',
    signedAt: D('2026-12-15T15:00:00Z'),
    documents: { copyReceivedAt: D('2026-12-16T15:00:00Z') },
    monitoringStartedAt: D('2026-12-15T18:00:00Z'),
    billing: { status: 'active', subscriptionId: 'sub_prev2', customerId: 'cus_prev2' },
  });
  pay(fresh, 'in_first', { periodStart: D('2026-12-15T18:00:00Z'), periodEnd: D('2027-01-15T18:00:00Z'), paidAt: D('2026-12-15T18:05:00Z') });
  const open = await billing.cancelPreview(fresh._id, { now: NOW });
  assert.strictEqual(open.statutory.open, true);
  assert.strictEqual(open.statutory.rule, 'direct_cooling_off');
  assert.strictEqual(open.statutory.endsAt.getTime(), D('2026-12-26T15:00:00Z').getTime());
  assert.deepStrictEqual({ when: open.minimum.when, refund: open.minimum.refund }, { when: 'now', refund: 'all_payments' });
  assert.deepStrictEqual(open.recommended, { when: 'now', refund: 'all_payments' });
  assert.strictEqual(open.s83.allowed, true);
  assert.strictEqual(open.s83.daysMonitored, 2);
  assert.strictEqual(open.s83.maxKeepCents, 2 * open.s83.dailyRateCents);
});

t('cancel now + unused days: no proration, open invoices voided, the refund keyed per contract + invoice, one cancel email after it', async () => {
  reset();
  const c = makeContract({ billing: { status: 'active', subscriptionId: 'sub_now', customerId: 'cus_now', currentPeriodEnd: DEC.periodEnd, pmBrand: 'visa', pmLast4: '4242' } });
  const id = String(c._id);
  pay(c, 'in_nov', NOV);
  pay(c, 'in_dec', DEC);
  const state = {
    sub: subscription('sub_now', { customer: 'cus_now' }),
    openInvoices: [{ id: 'in_open', status: 'open' }, { id: 'in_paid_meanwhile', status: 'paid' }],
    invoicePayments: { in_dec: [paidBy('pi', 'pi_dec')] },
    refund: async (params) => ({ id: 're_now', amount: params.amount, status: 'succeeded' }),
  };
  useStripe(state);
  const out = await billing.cancelContract(c._id, { when: 'now', refund: 'unused_days', initiatedBy: 'customer', reason: 'Moved away' }, { user: 'staff.example', now: NOW });
  assert.deepStrictEqual(called('subscriptions.cancel')[0].args, ['sub_now', { prorate: false, invoice_now: false, cancellation_details: { comment: 'Moved away' } }]);
  assert.deepStrictEqual(called('invoices.list')[0].args[0], { subscription: 'sub_now', status: 'open', limit: 100 });
  assert.deepStrictEqual(called('invoices.voidInvoice').map((x) => x.args[0]), ['in_open']);
  assert.deepStrictEqual(called('invoicePayments.list')[0].args[0], { invoice: 'in_dec', limit: 10 });
  assert.deepStrictEqual(called('refunds.create')[0].args, [
    { payment_intent: 'pi_dec', amount: 1744, reason: 'requested_by_customer', metadata: { contractId: id, invoiceId: 'in_dec', kind: 'unused_days' } },
    { idempotencyKey: `cancel-refund-${id}-in_dec` },
  ]);
  assert.deepStrictEqual(out.refund, { ok: true, kind: 'unused_days', cents: 1744, status: 'succeeded', ids: ['re_now'], message: '' });
  assert.deepStrictEqual(out.voidedInvoices, ['in_open']);
  assert.deepStrictEqual(out.warnings, []);
  assert.strictEqual(out.email.ok, true);
  const after = out.contract;
  assert.strictEqual(after.status, 'canceled');
  assert.strictEqual(after.canceledBy, 'staff.example');
  assert.strictEqual(after.cancelReason, 'Moved away');
  assert.deepStrictEqual(
    { ...after.cancel, at: after.cancel.at.getTime() },
    {
      when: 'now',
      initiatedBy: 'customer',
      refundKind: 'unused_days',
      refundCents: 1744,
      refundIds: ['re_now'],
      refundStatus: 'succeeded',
      refundError: '',
      emailPending: false,
      notified: true,
      statutoryRule: '',
      override: { kind: '', note: '', by: '', at: null },
      at: NOW.getTime(),
      by: 'staff.example',
    }
  );
  // History: canceled (from the status change), the voided invoice, the refund.
  assert.strictEqual(eventsOf(c, 'canceled').length, 1);
  assert.deepStrictEqual(eventsOf(c, 'admin_action')[0].meta, { invoiceIds: ['in_open'] });
  assert.deepStrictEqual(eventsOf(c, 'refund_issued')[0].meta, { invoiceId: 'in_dec', refundId: 're_now', cents: 1744, kind: 'unused_days', status: 'succeeded' });
  assert.strictEqual(alerts.length, 1);
  assert.strictEqual(alerts[0].alertKind, 'refund_issued');
  assert.strictEqual(alerts[0].title, 'GA-2026-00077: $17.44 refunded (unused days)');
  assert.ok(alerts[0].lines.some((l) => /by staff\.example/.test(l)));
  // THE cancel email: once, after the refund, with what the client needs to know.
  assert.strictEqual(cancelEmails(c).length, 1);
  assert.deepStrictEqual(cancelEmails(c)[0].data.cancel, {
    when: 'now',
    scheduled: false,
    effectiveAt: NOW,
    refundKind: 'unused_days',
    refundCents: 1744,
    refundStatus: 'succeeded',
    cardBrand: 'visa',
    cardLast4: '4242',
    initiatedBy: 'customer',
    variant: '',
  });
  assert.strictEqual(cancelEmails(c)[0].data.atPeriodEnd, false);
  assert.ok(!JSON.stringify(cancelEmails(c)[0].data).includes('Moved away'), 'the staff reason never reaches the client');
  // A second submit is refused: the contract is cancelled and nothing is left to finish.
  await assert.rejects(billing.cancelContract(c._id, { when: 'now', refund: 'unused_days', reason: 'Again' }, { user: 'staff.example', now: NOW }), { code: 'invalid_state' });
  assert.strictEqual(called('refunds.create').length, 1);
  // The email is not repeated by a later status write either.
  assert.deepStrictEqual(await billing.sendCancelEmail(c._id), { ok: false, skipped: 'already_sent' });
});

t('cancel now + every payment, initiated by us: split payments refunded separately (-n keys); a failed refund leaves it cancelled, reported, alerted, emailed once', async () => {
  reset();
  const c = makeContract({ billing: { status: 'active', subscriptionId: 'sub_all', customerId: 'cus_all', currentPeriodEnd: DEC.periodEnd, pmBrand: 'mastercard', pmLast4: '4444' } });
  const id = String(c._id);
  pay(c, 'in_nov', NOV);
  pay(c, 'in_dec', DEC);
  const state = {
    sub: subscription('sub_all', {
      customer: 'cus_all',
      default_payment_method: { id: 'pm_2', object: 'payment_method', type: 'card', card: { brand: 'mastercard', last4: '4444', exp_month: 8, exp_year: 2031 } },
    }),
    openInvoices: [],
    invoicePayments: {
      in_dec: [paidBy('pi', 'pi_dec_a', 2000), paidBy('charge', 'ch_dec_b', 1728)],
      in_nov: [paidBy('charge', 'ch_nov', 3728)],
    },
    refund: async (params) => {
      if (params.charge === 'ch_nov') throw Object.assign(new Error('Charge ch_nov has expired for refund.'), { type: 'StripeInvalidRequestError', code: 'charge_expired_for_refund' });
      return { id: `re_${params.payment_intent || params.charge}`, amount: params.amount, status: params.charge ? 'pending' : 'succeeded' };
    },
  };
  useStripe(state);
  const out = await billing.cancelContract(c._id, { when: 'now', refund: 'all_payments', initiatedBy: 'company', reason: 'Service area closed' }, { user: 'staff.example', now: NOW });
  assert.deepStrictEqual(
    called('refunds.create').map((x) => [x.args[0].payment_intent || x.args[0].charge, x.args[0].amount, x.args[1].idempotencyKey]),
    [
      ['pi_dec_a', 2000, `cancel-refund-${id}-in_dec`],
      ['ch_dec_b', 1728, `cancel-refund-${id}-in_dec-1`],
      ['ch_nov', 3728, `cancel-refund-${id}-in_nov`],
    ]
  );
  assert.deepStrictEqual(out.refund, {
    ok: false,
    kind: 'all_payments',
    cents: 3728,
    status: 'failed',
    ids: ['re_pi_dec_a', 're_ch_dec_b'],
    message: 'The refund failed: Charge ch_nov has expired for refund. The contract is cancelled; refund the rest from Stripe.',
  });
  const after = contractNow(c);
  assert.strictEqual(after.status, 'canceled');
  assert.strictEqual(after.cancel.refundStatus, 'failed');
  assert.strictEqual(after.cancel.refundError, 'Charge ch_nov has expired for refund.');
  assert.strictEqual(after.cancel.refundCents, 3728);
  assert.strictEqual(after.cancel.initiatedBy, 'company');
  assert.strictEqual(eventsOf(c, 'refund_issued').length, 2);
  assert.match(eventsOf(c, 'refund_issued')[1].message, /pending at the bank/);
  assert.deepStrictEqual(eventsOf(c, 'refund_failed')[0].meta, { invoiceId: 'in_nov', refundId: '', cents: 3728, kind: 'all_payments' });
  assert.strictEqual(alerts.length, 1, 'one alert for the whole cancellation');
  assert.strictEqual(alerts[0].alertKind, 'refund_failed');
  assert.ok(alerts[0].lines.some((l) => /Refund the rest from the Stripe dashboard/.test(l)));
  assert.strictEqual(cancelEmails(c).length, 1);
  assert.strictEqual(cancelEmails(c)[0].data.cancel.refundStatus, 'failed');
  assert.strictEqual(cancelEmails(c)[0].data.cancel.initiatedBy, 'company');
  assert.strictEqual(cancelEmails(c)[0].data.cancel.cardLast4, '4444');
});

t('cancel at the end of the paid period: cancel_at_period_end, nothing refunded or voided, the confirmation now and no second email when it ends', async () => {
  reset();
  const ends = new Date(Date.now() + 14 * DAY);
  ends.setUTCMilliseconds(0);
  const c = makeContract({ billing: { status: 'active', subscriptionId: 'sub_pe', customerId: 'cus_pe', currentPeriodEnd: ends, pmBrand: 'visa', pmLast4: '4242' } });
  pay(c, 'in_dec', DEC);
  const state = {
    sub: subscription('sub_pe', { customer: 'cus_pe', items: { data: [{ id: 'si_pe', current_period_start: unix(DEC.periodStart), current_period_end: unix(ends), price: { id: 'price_smart' } }] } }),
    refund: async () => {
      throw new Error('no refund expected');
    },
  };
  useStripe(state);
  const out = await billing.cancelContract(c._id, { when: 'period_end', refund: 'none', reason: 'Selling the house' }, { user: 'staff.example', now: NOW });
  assert.deepStrictEqual(called('subscriptions.update')[0].args, ['sub_pe', { cancel_at_period_end: true, cancellation_details: { comment: 'Selling the house' } }]);
  assert.strictEqual(called('subscriptions.cancel').length, 0);
  assert.strictEqual(called('invoices.list').length, 0);
  assert.strictEqual(called('refunds.create').length, 0);
  assert.deepStrictEqual(out.refund, { ok: true, kind: 'none', cents: 0, status: '', ids: [], message: '' });
  assert.strictEqual(out.contract.status, 'active', 'service continues to the end of the period');
  assert.strictEqual(out.contract.billing.cancelAtPeriodEnd, true);
  assert.strictEqual(out.contract.cancel.when, 'period_end');
  assert.strictEqual(out.contract.cancel.notified, true);
  const scheduled = eventsOf(c, 'admin_action').find((e) => e.meta && e.meta.kind === 'cancel_scheduled');
  assert.ok(scheduled && scheduled.message.includes(ends.toISOString().slice(0, 10)));
  assert.deepStrictEqual(scheduled.meta, { kind: 'cancel_scheduled', initiatedBy: 'customer' });
  assert.strictEqual(cancelEmails(c).length, 1);
  const data = cancelEmails(c)[0].data;
  assert.strictEqual(data.cancel.when, 'period_end');
  assert.strictEqual(data.cancel.scheduled, true);
  assert.strictEqual(data.cancel.effectiveAt.getTime(), ends.getTime());
  assert.strictEqual(data.atPeriodEnd, true);
  // The period runs out: Stripe deletes the subscription. Status → canceled, no second email.
  state.sub = { ...state.sub, status: 'canceled', ended_at: unix(ends), canceled_at: unix(ends) };
  const r = await billing.applyStripeEvent({ id: 'evt_del', type: 'customer.subscription.deleted', data: { object: { id: 'sub_pe' } } });
  assert.strictEqual(r.handled, true);
  assert.strictEqual(contractNow(c).status, 'canceled');
  assert.strictEqual(eventsOf(c, 'canceled').length, 1);
  assert.strictEqual(cancelEmails(c).length, 1);
});

t('legal minimums are checked before anything is written or sent to Stripe (409 codes), and a recorded agreement lets it through', async () => {
  reset();
  const cooling = makeContract({
    signingMode: 'paper',
    signedAt: D('2026-12-11T12:00:00Z'),
    documents: { copyReceivedAt: D('2026-12-11T12:00:00Z') },
    monitoringStartedAt: D('2026-12-12T12:00:00Z'),
    billing: { status: 'active', subscriptionId: 'sub_cool', customerId: 'cus_cool', currentPeriodEnd: D('2027-01-12T12:00:00Z') },
  });
  pay(cooling, 'in_cool', { periodStart: D('2026-12-12T12:00:00Z'), periodEnd: D('2027-01-12T12:00:00Z'), paidAt: D('2026-12-12T12:05:00Z') });
  useStripe({ sub: subscription('sub_cool'), refund: async () => ({ id: 're_x', status: 'succeeded' }) });
  await assert.rejects(
    billing.cancelContract(cooling._id, { when: 'now', refund: 'unused_days', reason: 'Changed their mind' }, { user: 'staff.example', now: NOW }),
    (err) => {
      assert.strictEqual(err.code, 'statutory_refund_required');
      assert.strictEqual(err.statutory.rule, 'direct_cooling_off');
      assert.deepStrictEqual(err.required, { when: 'now', refund: 'all_payments' });
      return true;
    }
  );
  assert.strictEqual(calls.length, 0, 'nothing sent to Stripe');
  assert.strictEqual(contractNow(cooling).cancel, undefined, 'no cancel record written');
  assert.strictEqual(contractNow(cooling).status, 'active');

  const policy = makeContract({ cancelPolicy: 'unused_days', billing: { status: 'active', subscriptionId: 'sub_pol', customerId: 'cus_pol', currentPeriodEnd: DEC.periodEnd } });
  pay(policy, 'in_pol', DEC);
  const state = { sub: subscription('sub_pol', { customer: 'cus_pol' }), refund: async () => ({ id: 're_none', status: 'succeeded' }) };
  useStripe(state);
  await assert.rejects(
    billing.cancelContract(policy._id, { when: 'now', refund: 'none', reason: 'Moving' }, { user: 'staff.example', now: NOW }),
    (err) => err.code === 'refund_below_agreement' && err.minimum.refund === 'unused_days'
  );
  assert.strictEqual(calls.length, 0);
  const out = await billing.cancelContract(
    policy._id,
    { when: 'now', refund: 'none', reason: 'Moving', customerAgreedToLess: { note: 'Client asked for no refund by phone' } },
    { user: 'staff.example', now: NOW }
  );
  assert.strictEqual(out.contract.status, 'canceled');
  assert.strictEqual(out.contract.cancel.override.kind, 'customer_agreed_to_less');
  assert.strictEqual(out.contract.cancel.override.note, 'Client asked for no refund by phone');
  assert.strictEqual(out.contract.cancel.override.by, 'staff.example');
  assert.strictEqual(called('refunds.create').length, 0);
  assert.strictEqual(cancelEmails(policy).length, 1);
  assert.strictEqual(cancelEmails(policy)[0].data.cancel.refundKind, 'none');
});

t('state and input: reason required, unsigned refused (void instead), no paid period to run out, no subscription closes now', async () => {
  reset();
  stripeClient._setClientForTests(fakeStripe({ 'sessions.expire': async (sid) => ({ id: sid, status: 'expired' }) }));
  const live = makeContract({ billing: { status: 'active', subscriptionId: 'sub_r', customerId: 'cus_r' } });
  await assert.rejects(billing.cancelContract(live._id, { when: 'now', refund: 'none' }, { now: NOW }), (err) => err.code === 'validation_failed' && err.field === 'reason');
  const sentOne = makeContract({ envelope: { status: 'sent' }, billing: { status: 'none' } });
  await assert.rejects(billing.cancelContract(sentOne._id, { when: 'now', reason: 'x' }, { now: NOW }), (err) => err.code === 'invalid_state' && /void it instead/.test(err.message));
  const draft = makeContract({ envelope: { status: '' }, billing: { status: 'none' } });
  await assert.rejects(billing.cancelContract(draft._id, { when: 'now', reason: 'x' }, { now: NOW }), { code: 'invalid_state' });
  // Signed, payment never set up (a Checkout still open).
  const unpaid = makeContract({ billing: { status: 'checkout_open', customerId: 'cus_u', checkoutSessionId: 'cs_open', checkoutExpiresAt: new Date(Date.now() + 3600e3) } });
  assert.strictEqual(unpaid.status, 'awaiting_payment');
  await assert.rejects(
    billing.cancelContract(unpaid._id, { when: 'period_end', reason: 'Never paid' }, { now: NOW }),
    (err) => err.code === 'validation_failed' && err.field === 'when'
  );
  const out = await billing.cancelContract(unpaid._id, { when: 'now', refund: 'none', reason: 'Never paid' }, { user: 'staff.example', now: NOW });
  assert.deepStrictEqual(called('sessions.expire').map((x) => x.args[0]), ['cs_open']);
  assert.strictEqual(out.contract.status, 'canceled');
  assert.strictEqual(out.contract.billing.status, 'canceled');
  assert.deepStrictEqual(out.refund, { ok: true, kind: 'none', cents: 0, status: '', ids: [], message: '' });
  assert.strictEqual(cancelEmails(unpaid).length, 1);
  assert.strictEqual(cancelEmails(unpaid)[0].data.cancel.refundKind, 'none');
});

t('portal cancel at the end of the period: Stripe scheduled at once, request recorded, no email from billing; asking again returns the open request', async () => {
  reset();
  const c = makeContract({ billing: { status: 'active', subscriptionId: 'sub_portal', customerId: 'cus_portal', currentPeriodEnd: DEC.periodEnd } });
  const state = { sub: subscription('sub_portal', { customer: 'cus_portal' }) };
  useStripe(state);
  const requestedAt = D('2026-12-16T20:00:00Z');
  const r = await billing.scheduleCustomerCancel(c._id, { effective: 'period_end', requestedAt, by: 'jane@example.com' });
  assert.deepStrictEqual(called('subscriptions.update')[0].args, ['sub_portal', { cancel_at_period_end: true, cancellation_details: { comment: 'Cancelled by the client from the portal' } }]);
  assert.strictEqual(r.effective, 'period_end');
  assert.strictEqual(r.effectiveAt.getTime(), DEC.periodEnd.getTime());
  assert.strictEqual(r.refundRule, 'end_of_month');
  assert.strictEqual(r.alreadyRequested, false);
  const after = contractNow(c);
  assert.strictEqual(after.status, 'active');
  assert.strictEqual(after.billing.cancelAtPeriodEnd, true);
  assert.deepStrictEqual(
    { ...after.cancelRequest, requestedAt: after.cancelRequest.requestedAt.getTime(), effectiveAt: after.cancelRequest.effectiveAt.getTime() },
    { requestedAt: requestedAt.getTime(), effectiveAt: DEC.periodEnd.getTime(), effective: 'period_end', by: 'jane@example.com', handledAt: null, handledBy: '' }
  );
  assert.deepStrictEqual(eventsOf(c, 'cancel_requested')[0].meta, { effective: 'period_end', refundRule: 'end_of_month' });
  assert.strictEqual(eventsOf(c, 'cancel_requested')[0].actor, 'homeowner');
  assert.strictEqual(sent.length, 0, 'the portal route sends cancel_requested, not billing');
  const again = await billing.scheduleCustomerCancel(c._id, { effective: 'today', by: 'jane@example.com' });
  assert.strictEqual(again.alreadyRequested, true);
  assert.strictEqual(again.effective, 'period_end');
  assert.strictEqual(called('subscriptions.update').length, 1);
  assert.strictEqual(called('subscriptions.cancel').length, 0);
});

t('portal cancel today: ended now with the email held; staff finish it from Cancel (refund + the one email, request handled)', async () => {
  reset();
  const c = makeContract({ billing: { status: 'active', subscriptionId: 'sub_today', customerId: 'cus_today', currentPeriodEnd: DEC.periodEnd, pmBrand: 'visa', pmLast4: '4242' } });
  const id = String(c._id);
  pay(c, 'in_nov', NOV);
  pay(c, 'in_dec', DEC);
  const state = {
    sub: subscription('sub_today', { customer: 'cus_today' }),
    openInvoices: [],
    invoicePayments: { in_dec: [paidBy('pi', 'pi_today')] },
    refund: async (params) => ({ id: 're_today', amount: params.amount, status: 'pending' }),
  };
  useStripe(state);
  const requestedAt = new Date(Date.now() - 60 * 1000);
  const r = await billing.scheduleCustomerCancel(c._id, { effective: 'today', requestedAt, by: 'jane@example.com' });
  assert.strictEqual(r.effective, 'today');
  assert.strictEqual(called('subscriptions.cancel').length, 1);
  assert.strictEqual(called('invoices.list').length, 1, 'open invoices voided');
  const held = contractNow(c);
  assert.strictEqual(held.status, 'canceled');
  assert.strictEqual(held.cancel.emailPending, true);
  assert.strictEqual(held.cancel.notified, false);
  assert.strictEqual(held.cancel.initiatedBy, 'customer');
  assert.strictEqual(held.cancelRequest.effective, 'today');
  assert.strictEqual(eventsOf(c, 'canceled').length, 1);
  assert.strictEqual(cancelEmails(c).length, 0, 'held until staff know the refund');
  // The contract shows as a cancellation to finish: Cancel stays open, Start again waits.
  assert.strictEqual(status.canPerform('cancel', held), true);
  assert.strictEqual(status.canPerform('regenerate', held), false);
  // The dialog pre-selects the client's own choice (end-of-month policy: today, no refund) …
  const preview = await billing.cancelPreview(c._id, { now: NOW });
  assert.deepStrictEqual(preview.recommended, { when: 'now', refund: 'none' });
  assert.strictEqual(preview.cancelRequest.effective, 'today');
  assert.strictEqual(preview.canCancelNow, true);
  assert.strictEqual(preview.canSchedule, false);
  // … but staff refund the unused days. Stripe is not cancelled twice.
  const out = await billing.cancelContract(c._id, { when: 'now', refund: 'unused_days', reason: 'Client cancelled from the portal' }, { user: 'staff.example', now: NOW });
  assert.strictEqual(called('subscriptions.cancel').length, 1);
  assert.deepStrictEqual(called('refunds.create')[0].args[1], { idempotencyKey: `cancel-refund-${id}-in_dec` });
  assert.deepStrictEqual(out.refund, { ok: true, kind: 'unused_days', cents: 1744, status: 'pending', ids: ['re_today'], message: '' });
  const finished = contractNow(c);
  assert.strictEqual(finished.cancelRequest.handledBy, 'staff.example');
  assert.strictEqual(finished.cancelRequest.handledAt.getTime(), NOW.getTime());
  assert.strictEqual(finished.cancel.emailPending, false);
  assert.strictEqual(finished.cancel.notified, true);
  assert.strictEqual(cancelEmails(c).length, 1);
  assert.strictEqual(cancelEmails(c)[0].data.cancel.refundStatus, 'pending');
  assert.strictEqual(status.canPerform('cancel', finished), false);
  assert.strictEqual(status.canPerform('regenerate', finished), true);
});

t('portal cancel: no subscription closes it today; a contract that is not running is refused', async () => {
  reset();
  stripeClient._setClientForTests(fakeStripe({}));
  const unpaid = makeContract({ billing: { status: 'none', customerId: '' } });
  const r = await billing.scheduleCustomerCancel(unpaid._id, { effective: 'period_end', by: 'jane@example.com' });
  assert.strictEqual(r.effective, 'today', 'nothing paid runs on');
  assert.strictEqual(contractNow(unpaid).status, 'canceled');
  assert.strictEqual(contractNow(unpaid).cancel.emailPending, true);
  assert.strictEqual(calls.length, 0);
  assert.strictEqual(sent.length, 0);
  const notRunning = makeContract({ envelope: { status: 'sent' }, billing: { status: 'none' } });
  await assert.rejects(billing.scheduleCustomerCancel(notRunning._id, { effective: 'today' }), { code: 'invalid_state' });
  const replaced = makeContract({ isCurrent: false });
  await assert.rejects(billing.scheduleCustomerCancel(replaced._id, { effective: 'today' }), { code: 'invalid_state' });
});

t('teardown', () => {
  restorers.forEach((r) => r());
  Object.assign(env.stripe, savedEnv);
  Object.assign(emails, savedEmails);
  stripeClient._setClientForTests(null);
});

module.exports = done();
