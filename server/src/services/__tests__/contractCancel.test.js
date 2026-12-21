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
  assert.deepStrictEqual(o.none, { cents: 0, more: 0 });
  assert.deepStrictEqual(o.last_payment, { cents: 3728, more: 3728, invoiceId: 'in_dec', number: 'INV-in_dec', paidAt: DEC.paidAt });
  assert.strictEqual(o.unused_days.cents, Math.round((3728 * 14.5) / 31));
  assert.strictEqual(o.unused_days.cents, 1744);
  assert.strictEqual(o.unused_days.daysLeft, 15);
  assert.strictEqual(o.unused_days.totalDays, 31);
  assert.strictEqual(o.unused_days.invoiceId, 'in_dec');
  assert.deepStrictEqual(o.all_payments, { cents: 7456, more: 7456, count: 2 });
  assert.deepStrictEqual(o.afterNotice, { cents: 0, more: 0, invoiceIds: [], payments: [] });
  assert.deepStrictEqual(o.alreadyRefunded, { cents: 0, invoiceIds: [] });
  const notice = billing.refundOptions(rows, { now: NOW, noticeAt: D('2026-11-20T00:00:00Z') });
  assert.deepStrictEqual([notice.afterNotice.cents, notice.afterNotice.invoiceIds], [3728, ['in_dec']]);
  assert.strictEqual(notice.afterNotice.payments[0].number, 'INV-in_dec');
  // The after-notice charge is left out of the kinds (it is refunded in full anyway).
  assert.deepStrictEqual([notice.last_payment.invoiceId, notice.all_payments.cents], ['in_nov', 3728]);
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
    openCents: 0,
    paid: true,
    monitored: true,
  });
  assert.strictEqual(billing.cancelEmailData(ended, { now: NOW, variant: 'restart' }).variant, 'restart');
  // Arrears left due, and a cancellation before any payment or monitoring.
  assert.strictEqual(billing.cancelEmailData(ended, { now: NOW, openCents: 3728.4 }).openCents, 3728);
  const never = billing.cancelEmailData({ cancel: { when: 'now' }, billing: { status: 'canceled', paidCount: 0 } }, { now: NOW, paid: false });
  assert.deepStrictEqual([never.paid, never.monitored], [false, false]);
  const startedUnpaid = billing.cancelEmailData({ monitoringStartedAt: NOW, cancel: { when: 'now' }, billing: { status: 'canceled' } }, { now: NOW, paid: false });
  assert.deepStrictEqual([startedUnpaid.paid, startedUnpaid.monitored], [false, true]);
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
  assert.deepStrictEqual(choice({}), {
    when: 'period_end',
    refund: 'none',
    initiatedBy: 'customer',
    reason: '',
    customerAgreedToLess: null,
    statutoryOverride: null,
    s83: null,
    voidArrears: false,
    includeOtherPayments: false,
  });
  assert.deepStrictEqual([choice({ voidArrears: true }).voidArrears, choice({ voidArrears: 'yes' }).voidArrears], [true, false]);
  assert.strictEqual(choice({ includeOtherPayments: true }).includeOtherPayments, true);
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

// Through arrays like Mongo: 'cancelRefunds.refundId' → every element's refundId.
const getPath = (o, p) =>
  p.split('.').reduce((v, k) => (v == null ? undefined : Array.isArray(v) && !/^\d+$/.test(k) ? v.map((x) => (x == null ? undefined : x[k])) : v[k]), o);
const setPath = (o, p, val) => {
  const ks = p.split('.');
  let cur = o;
  for (const k of ks.slice(0, -1)) cur = cur[k] = cur[k] && typeof cur[k] === 'object' ? cur[k] : {};
  cur[ks[ks.length - 1]] = val;
};
const norm = (v) => (v instanceof mongoose.Types.ObjectId ? String(v) : v instanceof Date ? v.getTime() : v);
const eq = (a, b) => (Array.isArray(a) && !Array.isArray(b) ? a.some((x) => eq(x, b)) : b === null ? a == null : norm(a) === norm(b));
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
function applyUpdate(d, u) {
  for (const [k, v] of Object.entries(u.$set || {})) setPath(d, k, clone(v));
  for (const [k, v] of Object.entries(u.$push || {})) {
    const list = getPath(d, k);
    setPath(d, k, [...(Array.isArray(list) ? list : []), clone(v)]);
  }
}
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
      if (fakeModel.failNext && fakeModel.failNext(Model, f, u)) throw new Error('fake: database write failed');
      const d = rows.find((r) => matches(r, f));
      if (!d) return { matchedCount: 0, modifiedCount: 0 };
      applyUpdate(d, u);
      return { matchedCount: 1, modifiedCount: 1 };
    },
    updateMany: async (f, u) => {
      const ds = rows.filter((r) => matches(r, f));
      ds.forEach((d) => applyUpdate(d, u));
      return { matchedCount: ds.length, modifiedCount: ds.length };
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
    refunds: { create: rec('refunds.create'), retrieve: rec('refunds.retrieve'), list: rec('refunds.list') },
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
      // Refunds made so far (by payment), as Stripe lists them.
      'refunds.list': async (params) => ({
        data: (state.made || []).filter((r) => (params.charge ? r.charge === params.charge : r.payment_intent === params.payment_intent)),
      }),
      'sessions.expire': async (sid) => ({ id: sid, status: 'expired' }),
      ...(state.extra || {}),
    })
  );
}
// An open invoice as Stripe lists it: its subscription line's service period.
const openInvoice = (id, periodStart, o = {}) => ({
  id,
  status: 'open',
  number: `INV-${id}`,
  amount_due: 3728,
  amount_remaining: 3728,
  created: unix(periodStart),
  lines: { data: [{ parent: { type: 'subscription_item_details' }, period: { start: unix(periodStart), end: unix(new Date(periodStart.getTime() + 31 * DAY)) } }] },
  ...o,
});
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
  assert.deepStrictEqual(p.allPayments, { cents: 7456, more: 7456, count: 2 });
  assert.deepStrictEqual(p.statutory, { open: false, rule: '', rules: [], label: '', endsAt: null, enforced: true, unconfirmed: [], at: NOW, recordedRule: '' });
  assert.deepStrictEqual(p.notice, { at: NOW, source: 'now' });
  assert.strictEqual(p.finishing, false);
  assert.deepStrictEqual([p.openInvoices.cents, p.openInvoices.count], [0, 0]);
  assert.strictEqual(p.paidThrough.getTime(), DEC.periodEnd.getTime());
  assert.deepStrictEqual(p.warnings, []);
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
    // Raised for the next period (after the notice: voided), an unpaid
    // November (service given: arrears, kept and flagged), one paid meanwhile.
    openInvoices: [
      openInvoice('in_open', D('2026-12-20T00:00:00Z')),
      openInvoice('in_arrears', D('2026-11-01T00:00:00Z'), { amount_remaining: 1000 }),
      { id: 'in_paid_meanwhile', status: 'paid' },
    ],
    invoicePayments: { in_dec: [paidBy('pi', 'pi_dec')] },
    refund: async (params) => ({ id: 're_now', amount: params.amount, status: 'succeeded' }),
  };
  useStripe(state);
  pay(c, 'in_open', { status: 'open', amountPaidCents: 0, amountRemainingCents: 3728, stripeSubscriptionId: 'sub_now', periodStart: D('2026-12-20T00:00:00Z') });
  pay(c, 'in_arrears', { status: 'open', amountPaidCents: 0, amountRemainingCents: 1000, stripeSubscriptionId: 'sub_now', ...NOV, paidAt: null });
  const out = await billing.cancelContract(c._id, { when: 'now', refund: 'unused_days', initiatedBy: 'customer', reason: 'Moved away' }, { user: 'staff.example', now: NOW });
  assert.deepStrictEqual(called('subscriptions.cancel')[0].args, ['sub_now', { prorate: false, invoice_now: false, cancellation_details: { comment: 'Moved away' } }]);
  assert.deepStrictEqual(called('invoices.list')[0].args[0], { subscription: 'sub_now', status: 'open', limit: 100 });
  assert.deepStrictEqual(called('invoices.voidInvoice').map((x) => x.args[0]), ['in_open']);
  assert.strictEqual(db.payments.find((p) => p.stripeInvoiceId === 'in_open').status, 'void', 'the row follows at once');
  assert.deepStrictEqual(out.arrearsKept.map((x) => [x.id, x.cents]), [['in_arrears', 1000]]);
  assert.deepStrictEqual(called('invoicePayments.list')[0].args[0], { invoice: 'in_dec', limit: 10 });
  assert.deepStrictEqual(called('refunds.create')[0].args, [
    { payment_intent: 'pi_dec', amount: 1744, reason: 'requested_by_customer', metadata: { contractId: id, invoiceId: 'in_dec', kind: 'unused_days' } },
    { idempotencyKey: `cancel-refund-${id}-in_dec` },
  ]);
  assert.deepStrictEqual(out.refund, { ok: true, kind: 'unused_days', cents: 1744, status: 'succeeded', ids: ['re_now'], message: '' });
  assert.deepStrictEqual(out.voidedInvoices, ['in_open']);
  assert.deepStrictEqual(out.warnings, ['$10.00 for service before the notice is still due (INV-in_arrears).']);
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
  // History: canceled (from the status change), the voided invoice, the
  // arrears left due, the refund; staff are told about both.
  assert.strictEqual(eventsOf(c, 'canceled').length, 1);
  assert.deepStrictEqual(
    eventsOf(c, 'admin_action').map((e) => e.meta),
    [
      { kind: 'invoices_voided', invoiceIds: ['in_open'], cents: 3728 },
      { kind: 'arrears_kept', invoiceIds: ['in_arrears'], cents: 1000 },
    ]
  );
  assert.deepStrictEqual(eventsOf(c, 'refund_issued')[0].meta, { invoiceId: 'in_dec', refundId: 're_now', cents: 1744, kind: 'unused_days', status: 'succeeded' });
  assert.deepStrictEqual(alerts.map((a) => a.alertKind), ['cancel_invoices', 'refund_issued']);
  assert.ok(alerts[0].lines.some((l) => /Still due .*INV-in_arrears \(\$10\.00\)/.test(l)), alerts[0].lines.join('\n'));
  assert.strictEqual(alerts[1].title, 'GA-2026-00077: $17.44 refunded (unused days)');
  assert.ok(alerts[1].lines.some((l) => /by staff\.example/.test(l)));
  // The refund is recorded on its invoice as it is made (a finish nets it out).
  assert.deepStrictEqual(
    db.payments.find((p) => p.stripeInvoiceId === 'in_dec' && String(p.contract) === id).cancelRefunds.map((r) => [r.refundId, r.cents, r.status, r.kind]),
    [['re_now', 1744, 'succeeded', 'unused_days']]
  );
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
    openCents: 1000,
    paid: true,
    monitored: true,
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
  pay(c, 'in_dec', { ...DEC, stripeSubscriptionId: 'sub_portal' });
  const state = { sub: subscription('sub_portal', { customer: 'cus_portal' }) };
  useStripe(state);
  const requestedAt = D('2026-12-16T20:00:00Z');
  const r = await billing.scheduleCustomerCancel(c._id, { effective: 'period_end', requestedAt, by: 'jane@example.com' });
  assert.deepStrictEqual(called('subscriptions.update')[0].args, ['sub_portal', { cancel_at_period_end: true, cancellation_details: { comment: 'Cancelled by the client from the portal' } }]);
  assert.strictEqual(r.effective, 'period_end');
  assert.strictEqual(r.effectiveAt.getTime(), DEC.periodEnd.getTime());
  // The period runs to its end: nothing is left unused (the policy is end_of_month).
  assert.deepStrictEqual([r.refundRule, r.refundCents, r.openCents, r.monitored, r.policy], ['period_end', 0, 0, true, 'end_of_month']);
  assert.strictEqual(r.alreadyRequested, false);
  const after = contractNow(c);
  assert.strictEqual(after.status, 'active');
  assert.strictEqual(after.billing.cancelAtPeriodEnd, true);
  assert.deepStrictEqual(
    { ...after.cancelRequest, requestedAt: after.cancelRequest.requestedAt.getTime(), effectiveAt: after.cancelRequest.effectiveAt.getTime() },
    { requestedAt: requestedAt.getTime(), effectiveAt: DEC.periodEnd.getTime(), effective: 'period_end', by: 'jane@example.com', handledAt: null, handledBy: '' }
  );
  assert.deepStrictEqual(eventsOf(c, 'cancel_requested')[0].meta, { effective: 'period_end', refundRule: 'period_end' });
  assert.strictEqual(after.cancel.statutoryRule, '', 'no window open at the notice (recorded for the finish)');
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

group('the notice date, interrupted cancels, one-off charges, arrears, one email (review fixes)');

// A direct (paper) agreement whose copy was handed over on Dec 2: the 10-day
// cooling-off period closes on Dec 12, before NOW (Dec 17).
const COPY_AT = D('2026-12-02T15:00:00Z');
const DIRECT = { periodStart: D('2026-12-02T16:00:00Z'), periodEnd: D('2027-01-02T16:00:00Z'), paidAt: D('2026-12-02T16:00:00Z') };
function coolingOffContract(sub, extra = {}) {
  return makeContract({
    signingMode: 'paper',
    signedAt: D('2026-12-01T15:00:00Z'),
    monitoringStartedAt: COPY_AT,
    documents: { copyReceivedAt: COPY_AT },
    billing: { status: 'active', subscriptionId: sub, customerId: `cus_${sub}`, currentPeriodEnd: DIRECT.periodEnd, pmBrand: 'visa', pmLast4: '4242' },
    ...extra,
  });
}
// Stripe answers refunds like the real one: each is listed afterwards by its payment.
const recordingRefunds = (state, prefix) => async (params) => {
  const r = { id: `${prefix}_${state.made.length + 1}`, amount: params.amount, status: 'succeeded', payment_intent: params.payment_intent, charge: params.charge, metadata: params.metadata };
  state.made.push(r);
  return r;
};
const failing = (pred) => {
  fakeModel.failNext = pred;
  return () => {
    fakeModel.failNext = null;
  };
};

t('R1-01: a portal notice given inside the cooling-off period is judged then; the finish a week later still owes every payment and keeps the window', async () => {
  reset();
  const c = coolingOffContract('sub_r101');
  pay(c, 'in_r101', { ...DIRECT, stripeSubscriptionId: 'sub_r101' });
  const state = {
    sub: subscription('sub_r101', { customer: 'cus_sub_r101' }),
    openInvoices: [],
    invoicePayments: { in_r101: [paidBy('pi', 'pi_r101')] },
    made: [],
  };
  state.refund = recordingRefunds(state, 're_r101');
  useStripe(state);
  const requestedAt = D('2026-12-10T12:00:00Z');
  // While an enforced window is open the portal offers only "today", with everything back.
  await assert.rejects(billing.scheduleCustomerCancel(c._id, { effective: 'period_end', requestedAt, by: 'jane@example.com' }), {
    code: 'validation_failed',
    message: 'Ending at the end of the paid period is not available for this agreement. Choose today, or call us.',
  });
  assert.strictEqual(calls.length, 0, 'nothing reached Stripe');
  const r = await billing.scheduleCustomerCancel(c._id, { effective: 'today', requestedAt, by: 'jane@example.com' });
  assert.deepStrictEqual([r.effective, r.refundRule, r.refundCents, r.openCents, r.monitored, r.alreadyRequested], ['today', 'statutory', 3728, 0, true, false]);
  assert.strictEqual(contractNow(c).cancel.statutoryRule, 'direct_cooling_off', 'recorded at the notice');
  assert.deepStrictEqual(eventsOf(c, 'cancel_requested')[0].meta, { effective: 'today', refundRule: 'statutory', refundCents: 3728, statutoryRule: 'direct_cooling_off' });
  // Staff open the dialog on Dec 17, after the window closed: judged at the notice.
  const preview = await billing.cancelPreview(c._id, { now: NOW });
  assert.deepStrictEqual([preview.notice.at.getTime(), preview.notice.source], [requestedAt.getTime(), 'portal']);
  assert.deepStrictEqual([preview.statutory.open, preview.statutory.rule, preview.statutory.recordedRule], [true, 'direct_cooling_off', 'direct_cooling_off']);
  assert.strictEqual(preview.statutory.at.getTime(), requestedAt.getTime());
  assert.deepStrictEqual(preview.recommended, { when: 'now', refund: 'all_payments' });
  assert.strictEqual(preview.minimum.refund, 'all_payments');
  // Less than every payment is refused before anything is written.
  await assert.rejects(billing.cancelContract(c._id, { when: 'now', refund: 'none', reason: 'Client cancelled from the portal' }, { user: 'staff.example', now: NOW }), {
    code: 'statutory_refund_required',
  });
  assert.strictEqual(called('refunds.create').length, 0);
  assert.strictEqual(contractNow(c).cancel.statutoryRule, 'direct_cooling_off', 'a refused finish erases nothing');
  const out = await billing.cancelContract(c._id, { when: 'now', refund: 'all_payments', reason: 'Client cancelled from the portal' }, { user: 'staff.example', now: NOW });
  assert.deepStrictEqual(out.refund, { ok: true, kind: 'all_payments', cents: 3728, status: 'succeeded', ids: ['re_r101_1'], message: '' });
  const after = contractNow(c);
  assert.strictEqual(after.cancel.statutoryRule, 'direct_cooling_off', 'kept on the finish');
  assert.strictEqual(after.cancelRequest.handledAt.getTime(), NOW.getTime());
  assert.strictEqual(cancelEmails(c).length, 1);
  assert.strictEqual(cancelEmails(c)[0].data.cancel.refundCents, 3728);
});

t('R1-01 + R1-03: a phone notice staff enter is judged then and kept; a cancel cut off after its refund is finished without refunding twice', async () => {
  reset();
  const c = coolingOffContract('sub_r103');
  pay(c, 'in_r103', { ...DIRECT, stripeSubscriptionId: 'sub_r103' });
  const state = {
    sub: subscription('sub_r103', { customer: 'cus_sub_r103' }),
    openInvoices: [],
    invoicePayments: { in_r103: [paidBy('pi', 'pi_r103')] },
    made: [],
  };
  state.refund = recordingRefunds(state, 're_r103');
  useStripe(state);
  const phoned = D('2026-12-11T14:00:00Z');
  // Judged at the phone call the window was open: the end of the period without a refund is refused.
  await assert.rejects(
    billing.cancelContract(c._id, { when: 'period_end', refund: 'none', reason: 'Client phoned to cancel' }, { user: 'staff.example', now: NOW, noticeAt: phoned }),
    { code: 'statutory_refund_required' }
  );
  // A notice date in the future is not a notice: judged today (window shut), so it goes through the agreement rules only.
  assert.strictEqual(billing._internal.noticeFor(c, { noticeAt: D('2027-01-05T00:00:00Z'), now: NOW }).source, 'now');
  // The run stops after the refund, before its totals are saved.
  const restoreDb = failing((Model, f, u) => Model === AlarmContract && Boolean(u.$set && u.$set['cancel.refundIds']));
  try {
    await assert.rejects(
      billing.cancelContract(c._id, { when: 'now', refund: 'all_payments', reason: 'Client phoned to cancel' }, { user: 'staff.example', now: NOW, noticeAt: phoned }),
      /database write failed/
    );
  } finally {
    restoreDb();
  }
  assert.strictEqual(called('refunds.create').length, 1);
  const cut = contractNow(c);
  assert.strictEqual(cut.status, 'canceled');
  assert.strictEqual(cut.cancel.emailPending, true, 'still to finish');
  assert.deepStrictEqual([cut.cancelRequest.requestedAt.getTime(), cut.cancelRequest.by, cut.cancelRequest.handledAt], [phoned.getTime(), '', null], 'the notice date is kept');
  assert.deepStrictEqual(db.payments.find((p) => p.stripeInvoiceId === 'in_r103').cancelRefunds.map((x) => [x.refundId, x.cents, x.kind]), [['re_r103_1', 3728, 'all_payments']]);
  assert.strictEqual(status.canPerform('cancel', cut), true);
  assert.strictEqual(cancelEmails(c).length, 0);
  // The dialog shows what was refunded already and nothing more to refund.
  const preview = await billing.cancelPreview(c._id, { now: NOW });
  assert.deepStrictEqual([preview.notice.at.getTime(), preview.notice.source], [phoned.getTime(), 'staff']);
  assert.strictEqual(preview.statutory.open, true);
  assert.deepStrictEqual(preview.alreadyRefunded, { cents: 3728, invoiceIds: ['in_r103'], kind: 'all_payments' });
  assert.deepStrictEqual([preview.allPayments.cents, preview.allPayments.more], [3728, 0]);
  assert.deepStrictEqual(preview.recommended, { when: 'now', refund: 'all_payments' });
  // Finishing (no date entered this time; "none" is raised to what was refunded): nothing is refunded twice.
  const out = await billing.cancelContract(c._id, { when: 'now', refund: 'none', reason: 'Finish the cancellation' }, { user: 'staff.example', now: NOW });
  assert.strictEqual(called('refunds.create').length, 1, 'never refunded twice');
  assert.deepStrictEqual(out.refund, { ok: true, kind: 'all_payments', cents: 3728, status: 'succeeded', ids: ['re_r103_1'], message: '' });
  const done = contractNow(c);
  assert.deepStrictEqual([done.cancel.refundKind, done.cancel.refundCents, done.cancel.refundStatus, done.cancel.refundIds], ['all_payments', 3728, 'succeeded', ['re_r103_1']]);
  assert.strictEqual(done.cancel.statutoryRule, 'direct_cooling_off');
  assert.strictEqual(done.cancelRequest.handledBy, 'staff.example');
  // The refund the cut-off run never logged is logged once, and staff are told.
  assert.deepStrictEqual(eventsOf(c, 'refund_issued').map((e) => e.meta.refundId), ['re_r103_1']);
  assert.deepStrictEqual(alerts.filter((a) => a.alertKind === 'refund_issued').map((a) => a.title), ['GA-2026-00077: $37.28 refunded (all payments)']);
  assert.strictEqual(cancelEmails(c).length, 1);
  assert.strictEqual(cancelEmails(c)[0].data.cancel.refundCents, 3728);
});

t('R1-03: a refund whose record was lost is found at Stripe and counted; an idempotency answer means it exists, never that it failed', async () => {
  reset();
  // (a) The row write after the refund was lost as well: Stripe's own list of this cancel's refunds is the record.
  const a = makeContract({ billing: { status: 'active', subscriptionId: 'sub_lost', customerId: 'cus_lost', currentPeriodEnd: DEC.periodEnd, pmBrand: 'visa', pmLast4: '4242' } });
  pay(a, 'in_lost', { ...DEC, stripeSubscriptionId: 'sub_lost' });
  const stateA = { sub: subscription('sub_lost', { customer: 'cus_lost' }), openInvoices: [], invoicePayments: { in_lost: [paidBy('pi', 'pi_lost')] }, made: [] };
  stateA.refund = recordingRefunds(stateA, 're_lost');
  useStripe(stateA);
  const restoreDb = failing((Model, f, u) => (Model === ContractPayment && Boolean(u.$push)) || (Model === AlarmContract && Boolean(u.$set && u.$set['cancel.refundIds'])));
  const warn = console.warn;
  console.warn = () => {};
  try {
    await assert.rejects(billing.cancelContract(a._id, { when: 'now', refund: 'unused_days', reason: 'Moved away' }, { user: 'staff.example', now: NOW }), /database write failed/);
  } finally {
    restoreDb();
    console.warn = warn;
  }
  assert.strictEqual(called('refunds.create').length, 1);
  assert.ok(!(db.payments.find((p) => p.stripeInvoiceId === 'in_lost').cancelRefunds || []).length, 'nothing recorded in the database');
  const outA = await billing.cancelContract(a._id, { when: 'now', refund: 'unused_days', reason: 'Moved away' }, { user: 'staff.example', now: NOW });
  assert.strictEqual(called('refunds.create').length, 1, 'found at Stripe, not repeated');
  assert.deepStrictEqual(called('refunds.list').slice(-1)[0].args[0], { payment_intent: 'pi_lost', limit: 100 });
  assert.deepStrictEqual(outA.refund, { ok: true, kind: 'unused_days', cents: 1744, status: 'succeeded', ids: ['re_lost_1'], message: '' });
  assert.deepStrictEqual(db.payments.find((p) => p.stripeInvoiceId === 'in_lost').cancelRefunds.map((x) => [x.refundId, x.cents]), [['re_lost_1', 1744]]);
  assert.strictEqual(cancelEmails(a).length, 1);

  // (b) Stripe answers the retry with an idempotency error (same key, other
  // amount): the refund exists. Its list lags, so it shows on the second look.
  reset();
  const b = makeContract({ billing: { status: 'active', subscriptionId: 'sub_idem', customerId: 'cus_idem', currentPeriodEnd: DEC.periodEnd, pmBrand: 'visa', pmLast4: '4242' } });
  pay(b, 'in_idem', { ...DEC, stripeSubscriptionId: 'sub_idem' });
  const existing = { id: 're_idem', amount: 1744, status: 'succeeded', payment_intent: 'pi_idem', metadata: { contractId: String(b._id), invoiceId: 'in_idem', kind: 'unused_days' } };
  let looks = 0;
  useStripe({
    sub: subscription('sub_idem', { customer: 'cus_idem' }),
    openInvoices: [],
    invoicePayments: { in_idem: [paidBy('pi', 'pi_idem')] },
    refund: async () => {
      const err = new Error('Keys for idempotent requests can only be used with the same parameters they were first used with.');
      err.type = 'StripeIdempotencyError';
      err.rawType = 'idempotency_error';
      throw err;
    },
    extra: { 'refunds.list': async () => ({ data: looks++ ? [existing] : [] }) },
  });
  const outB = await billing.cancelContract(b._id, { when: 'now', refund: 'unused_days', reason: 'Moved away' }, { user: 'staff.example', now: NOW });
  assert.deepStrictEqual(outB.refund, { ok: true, kind: 'unused_days', cents: 1744, status: 'succeeded', ids: ['re_idem'], message: '' });
  assert.strictEqual(eventsOf(b, 'refund_failed').length, 0);
  assert.deepStrictEqual(eventsOf(b, 'refund_issued').map((e) => e.meta.refundId), ['re_idem']);
  assert.deepStrictEqual([contractNow(b).cancel.refundStatus, contractNow(b).cancel.refundError], ['succeeded', '']);
  assert.deepStrictEqual(alerts.map((x) => x.alertKind), ['refund_issued']);
  assert.strictEqual(cancelEmails(b)[0].data.cancel.refundStatus, 'succeeded');
});

t('R1-05: a one-off charge (a false-alarm fee) is not a monitoring payment: listed apart, refunded only when staff add it', async () => {
  reset();
  const fee = {
    billingReason: 'manual',
    amountPaidCents: 16950,
    totalCents: 16950,
    paidAt: D('2026-12-15T00:00:00Z'),
    invoiceCreatedAt: D('2026-12-15T00:00:00Z'),
    periodStart: D('2026-12-15T00:00:00Z'),
    periodEnd: D('2026-12-15T00:00:00Z'),
  };
  const rows = [paymentRow('in_nov', { ...NOV, stripeSubscriptionId: 'sub_fee' }), paymentRow('in_dec', { ...DEC, stripeSubscriptionId: 'sub_fee' }), paymentRow('in_fee', fee)];
  const o = billing.refundOptions(rows, { now: NOW });
  assert.strictEqual(o.last_payment.invoiceId, 'in_dec', 'never the fee');
  assert.deepStrictEqual([o.unused_days.invoiceId, o.unused_days.cents, o.unused_days.totalDays], ['in_dec', 1744, 31]);
  assert.strictEqual(o.all_payments.cents, 7456, 'monitoring payments only');
  assert.deepStrictEqual([o.otherPayments.cents, o.otherPayments.count, o.otherPayments.payments.map((p) => p.invoiceId)], [16950, 1, ['in_fee']]);
  // A fee raised after the client's notice is not refunded automatically either.
  const notice = D('2026-12-10T00:00:00Z');
  assert.strictEqual(billing.refundOptions(rows, { now: NOW, noticeAt: notice }).afterNotice.cents, 0);
  assert.deepStrictEqual(billing.planRefunds(rows, 'none', { now: NOW, noticeAt: notice }), []);
  assert.deepStrictEqual(billing.planRefunds(rows, 'unused_days', { now: NOW, includeOther: true }), [
    { invoiceId: 'in_dec', cents: 1744 },
    { invoiceId: 'in_fee', cents: 16950, other: true },
  ]);
  assert.deepStrictEqual([billing.isMonitoringRow(rows[2]), billing.isMonitoringRow(paymentRow('x', { billingReason: 'subscription_cycle' }))], [false, true]);
  // The service period comes from the subscription line, whatever line is first.
  const mixed = billing.paymentFromInvoice({
    id: 'in_mixed',
    status: 'paid',
    subscription: 'sub_fee',
    lines: {
      data: [
        { parent: { type: 'invoice_item_details' }, period: { start: unix(D('2026-12-15T00:00:00Z')), end: unix(D('2026-12-15T00:00:00Z')) } },
        { parent: { type: 'subscription_item_details' }, period: { start: unix(DEC.periodStart), end: unix(DEC.periodEnd) } },
      ],
    },
  });
  assert.deepStrictEqual([mixed.periodStart.getTime(), mixed.periodEnd.getTime()], [DEC.periodStart.getTime(), DEC.periodEnd.getTime()]);

  const c = makeContract({ billing: { status: 'active', subscriptionId: 'sub_fee', customerId: 'cus_fee', currentPeriodEnd: DEC.periodEnd, pmBrand: 'visa', pmLast4: '4242' } });
  pay(c, 'in_nov', { ...NOV, stripeSubscriptionId: 'sub_fee' });
  pay(c, 'in_dec', { ...DEC, stripeSubscriptionId: 'sub_fee' });
  pay(c, 'in_fee', fee);
  useStripe({
    sub: subscription('sub_fee', { customer: 'cus_fee' }),
    openInvoices: [],
    invoicePayments: { in_dec: [paidBy('pi', 'pi_dec_fee')], in_fee: [paidBy('charge', 'ch_fee', 16950)] },
    refund: async (params) => ({ id: `re_${params.metadata.invoiceId}`, amount: params.amount, status: 'succeeded' }),
  });
  const preview = await billing.cancelPreview(c._id, { now: NOW });
  assert.deepStrictEqual(
    [preview.lastPayment.invoiceId, preview.unusedDays.cents, preview.allPayments.cents, preview.otherPayments.cents],
    ['in_dec', 1744, 7456, 16950]
  );
  const out = await billing.cancelContract(c._id, { when: 'now', refund: 'unused_days', includeOtherPayments: true, reason: 'Moved away' }, { user: 'staff.example', now: NOW });
  assert.deepStrictEqual(
    called('refunds.create').map((x) => [x.args[0].metadata.invoiceId, x.args[0].amount, x.args[0].charge || x.args[0].payment_intent]),
    [['in_dec', 1744, 'pi_dec_fee'], ['in_fee', 16950, 'ch_fee']]
  );
  assert.strictEqual(out.refund.cents, 18694);
  assert.strictEqual(contractNow(c).cancel.refundCents, 18694);
});

t('R4-02 / R5-02 / EXTRA-A1: a past-due account ends today only; the overdue month stays due, a later invoice is voided, both logged and flagged', async () => {
  reset();
  // November paid; December open after failed tries (service given: arrears);
  // an invoice for a period that starts after the client's notice.
  const c = makeContract({ billing: { status: 'past_due', subscriptionId: 'sub_due', customerId: 'cus_due', currentPeriodEnd: DEC.periodEnd, pmBrand: 'visa', pmLast4: '4242' } });
  pay(c, 'in_nov', { ...NOV, stripeSubscriptionId: 'sub_due' });
  pay(c, 'in_due', { ...DEC, paidAt: null, status: 'open', amountPaidCents: 0, amountRemainingCents: 3728, stripeSubscriptionId: 'sub_due', nextPaymentAttempt: D('2027-01-19T12:00:00Z') });
  const laterStart = D('2026-12-16T00:00:00Z');
  pay(c, 'in_later', { periodStart: laterStart, periodEnd: D('2027-01-16T00:00:00Z'), paidAt: null, status: 'open', amountPaidCents: 0, amountRemainingCents: 3728, stripeSubscriptionId: 'sub_due' });
  const state = {
    sub: subscription('sub_due', { customer: 'cus_due', status: 'past_due' }),
    openInvoices: [openInvoice('in_due', DEC.periodStart), openInvoice('in_later', laterStart)],
    invoicePayments: {},
  };
  useStripe(state);
  // The staff dialog: end now (the period is unpaid), with the open invoices listed.
  const preview = await billing.cancelPreview(c._id, { now: NOW });
  assert.deepStrictEqual(preview.recommended, { when: 'now', refund: 'none' });
  assert.deepStrictEqual([preview.openInvoices.cents, preview.openInvoices.count], [7456, 2]);
  // The portal: only "today"; the end of the period is refused.
  const requestedAt = D('2026-12-15T12:00:00Z');
  const terms = billing.customerCancelTerms(contractNow(c), db.payments.filter((p) => String(p.contract) === String(c._id)), { now: requestedAt, noticeAt: requestedAt });
  assert.deepStrictEqual([terms.options, terms.openCents, terms.terms.today.refundRule], [['today'], 3728, 'none']);
  await assert.rejects(billing.scheduleCustomerCancel(c._id, { effective: 'period_end', requestedAt, by: 'jane@example.com' }), { code: 'validation_failed' });
  const r = await billing.scheduleCustomerCancel(c._id, { effective: 'today', requestedAt, by: 'jane@example.com' });
  assert.deepStrictEqual([r.effective, r.refundRule, r.openCents, r.monitored], ['today', 'none', 3728, true]);
  // Only the invoice for after the notice is voided; the overdue December stays due.
  assert.deepStrictEqual(called('invoices.voidInvoice').map((x) => x.args[0]), ['in_later']);
  assert.deepStrictEqual(
    db.payments.filter((p) => String(p.contract) === String(c._id)).map((p) => [p.stripeInvoiceId, p.status]),
    [['in_nov', 'paid'], ['in_due', 'open'], ['in_later', 'void']]
  );
  assert.deepStrictEqual(
    eventsOf(c, 'admin_action').map((e) => [e.meta.kind, e.meta.invoiceIds, e.actor]),
    [['invoices_voided', ['in_later'], 'homeowner'], ['arrears_kept', ['in_due'], 'homeowner']]
  );
  assert.deepStrictEqual(alerts.map((a) => a.alertKind), ['cancel_invoices']);
  assert.ok(alerts[0].lines.some((l) => l.startsWith('Still due (service before the cancellation): INV-in_due ($37.28)')), alerts[0].lines.join('\n'));
  // Staff finish; they choose to void the overdue month too (logged, and the email says nothing is due).
  state.openInvoices = [openInvoice('in_due', DEC.periodStart)];
  const out = await billing.cancelContract(c._id, { when: 'now', refund: 'none', voidArrears: true, reason: 'Client cancelled from the portal' }, { user: 'staff.example', now: NOW });
  assert.deepStrictEqual(out.voidedInvoices, ['in_due']);
  assert.deepStrictEqual(out.arrearsKept, []);
  assert.deepStrictEqual(eventsOf(c, 'admin_action').slice(-1)[0].meta, { kind: 'invoices_voided', invoiceIds: ['in_due'], cents: 3728 });
  assert.match(eventsOf(c, 'admin_action').slice(-1)[0].message, /staff chose to void the arrears/);
  assert.deepStrictEqual([cancelEmails(c).length, cancelEmails(c)[0].data.cancel.openCents], [1, 0]);
});

t('R4-02: a staff cancel that leaves the overdue month due says so in the email (never "not charged again" alone)', async () => {
  reset();
  const c = makeContract({ billing: { status: 'past_due', subscriptionId: 'sub_due2', customerId: 'cus_due2', currentPeriodEnd: DEC.periodEnd, pmBrand: 'visa', pmLast4: '4242' } });
  pay(c, 'in_nov', { ...NOV, stripeSubscriptionId: 'sub_due2' });
  pay(c, 'in_due2', { ...DEC, paidAt: null, status: 'open', amountPaidCents: 0, amountRemainingCents: 3728, stripeSubscriptionId: 'sub_due2' });
  useStripe({ sub: subscription('sub_due2', { customer: 'cus_due2', status: 'past_due' }), openInvoices: [openInvoice('in_due2', DEC.periodStart)], invoicePayments: {} });
  const out = await billing.cancelContract(c._id, { when: 'now', refund: 'none', reason: 'Client asked to stop' }, { user: 'staff.example', now: NOW });
  assert.strictEqual(called('invoices.voidInvoice').length, 0, 'arrears are never written off silently');
  assert.deepStrictEqual(out.warnings, ['$37.28 for service before the notice is still due (INV-in_due2).']);
  const data = cancelEmails(c)[0].data;
  assert.strictEqual(data.cancel.openCents, 3728);
  const txt = emails.canceledEmail({ contract: contractNow(c), setting: {}, data }).text;
  assert.ok(txt.includes('Your overdue payment of $37.28 is still due. Apart from it, you are not charged again.'), txt);
});

t('EXTRA-C3: a charge raised after the client\'s notice is shown, recommended against, and refunded in full on every finish (the end of the period too)', async () => {
  reset();
  const c = makeContract({ billing: { status: 'active', subscriptionId: 'sub_c3', customerId: 'cus_c3', currentPeriodEnd: DEC.periodEnd, pmBrand: 'visa', pmLast4: '4242' } });
  pay(c, 'in_nov', { ...NOV, stripeSubscriptionId: 'sub_c3' });
  pay(c, 'in_dec', { ...DEC, invoiceCreatedAt: DEC.periodStart, stripeSubscriptionId: 'sub_c3' });
  const state = {
    sub: subscription('sub_c3', { customer: 'cus_c3' }),
    openInvoices: [],
    invoicePayments: { in_dec: [paidBy('pi', 'pi_c3')] },
    refund: async (params) => ({ id: 're_c3', amount: params.amount, status: 'succeeded' }),
  };
  useStripe(state);
  const phoned = D('2026-11-28T15:00:00Z'); // before December was charged
  const preview = await billing.cancelPreview(c._id, { now: NOW, noticeAt: phoned });
  assert.deepStrictEqual([preview.afterNotice.cents, preview.afterNotice.invoiceIds], [3728, ['in_dec']]);
  assert.deepStrictEqual(preview.recommended, { when: 'now', refund: 'none' });
  assert.strictEqual(preview.allPayments.cents, 3728, 'November; December is refunded whatever the kind');
  const out = await billing.cancelContract(c._id, { when: 'period_end', refund: 'none', reason: 'Client phoned to cancel' }, { user: 'staff.example', now: NOW, noticeAt: phoned });
  assert.deepStrictEqual(called('refunds.create').map((x) => [x.args[0].metadata.invoiceId, x.args[0].amount]), [['in_dec', 3728]]);
  assert.deepStrictEqual([out.refund.kind, out.refund.cents, out.refund.ok], ['none', 3728, true]);
  const after = contractNow(c);
  assert.strictEqual(after.billing.cancelAtPeriodEnd, true);
  assert.deepStrictEqual([after.cancelRequest.requestedAt.getTime(), after.cancelRequest.effective, after.cancelRequest.handledBy], [phoned.getTime(), 'period_end', 'staff.example']);
  assert.strictEqual(cancelEmails(c)[0].data.cancel.refundCents, 3728);
});

t('R1-09: two portal submits at once act once (one Stripe call, one request, one event)', async () => {
  reset();
  const c = makeContract({ billing: { status: 'active', subscriptionId: 'sub_twice', customerId: 'cus_twice', currentPeriodEnd: DEC.periodEnd } });
  pay(c, 'in_dec', { ...DEC, stripeSubscriptionId: 'sub_twice' });
  useStripe({ sub: subscription('sub_twice', { customer: 'cus_twice' }), openInvoices: [] });
  const [a, b] = await Promise.all([
    billing.scheduleCustomerCancel(c._id, { effective: 'today', by: 'jane@example.com' }),
    billing.scheduleCustomerCancel(c._id, { effective: 'today', by: 'john@example.com' }),
  ]);
  assert.deepStrictEqual([a.alreadyRequested, b.alreadyRequested], [false, true]);
  assert.strictEqual(called('subscriptions.cancel').length, 1);
  assert.strictEqual(called('invoices.list').length, 1);
  assert.strictEqual(eventsOf(c, 'cancel_requested').length, 1);
  assert.strictEqual(contractNow(c).cancelRequest.by, 'jane@example.com');
  assert.strictEqual(b.effective, 'today');
});

t('R1-04 / R5-01 / R5-04: what the portal promises follows what will happen (a statutory full refund, a review, nothing paid, the policy)', () => {
  const base = {
    status: 'active',
    isCurrent: true,
    signedAt: D('2026-10-01T15:00:00Z'),
    legalRules: 2,
    cancelPolicy: 'end_of_month',
    signingMode: 'remote',
    documents: { copySentAt: D('2026-10-01T15:05:00Z') },
    monitoringStartedAt: D('2026-10-02T15:00:00Z'),
    billing: { status: 'active', subscriptionId: 'sub_t', currentPeriodEnd: DEC.periodEnd },
  };
  const paidRowsT = [paymentRow('in_nov', { ...NOV, stripeSubscriptionId: 'sub_t' }), paymentRow('in_dec', { ...DEC, stripeSubscriptionId: 'sub_t' })];
  const plain = billing.customerCancelTerms(base, paidRowsT, { now: NOW });
  assert.deepStrictEqual(plain.options, ['period_end', 'today']);
  assert.deepStrictEqual(plain.terms, { today: { refundRule: 'end_of_month', refundCents: 0 }, period_end: { refundRule: 'period_end', refundCents: 0 } });
  assert.deepStrictEqual([plain.paid, plain.monitored, plain.openCents, plain.paidThrough.getTime()], [true, true, 0, DEC.periodEnd.getTime()]);
  assert.deepStrictEqual(billing.customerCancelTerms({ ...base, cancelPolicy: 'unused_days' }, paidRowsT, { now: NOW }).terms.today, { refundRule: 'unused_days', refundCents: 1744 });
  // An enforced window open at the notice: only today, everything back.
  const cooling = { ...base, signingMode: 'paper', signedAt: D('2026-12-01T15:00:00Z'), monitoringStartedAt: COPY_AT, documents: { copyReceivedAt: D('2026-12-12T15:00:00Z') } };
  const decOnly = [paymentRow('in_dec', { ...DEC, stripeSubscriptionId: 'sub_t' })];
  const st = billing.customerCancelTerms(cooling, decOnly, { now: NOW });
  assert.deepStrictEqual([st.options, st.terms.today], [['today'], { refundRule: 'statutory', refundCents: 3728 }]);
  assert.deepStrictEqual([st.statutory.open, st.statutory.enforced, st.statutory.rule], [true, true, 'direct_cooling_off']);
  // The same window on an older agreement (not enforced): staff review, nothing promised either way.
  const legacy = billing.customerCancelTerms({ ...cooling, legalRules: 1 }, decOnly, { now: NOW });
  assert.deepStrictEqual([legacy.options, legacy.terms.today.refundRule, legacy.terms.period_end.refundRule], [['period_end', 'today'], 'review', 'review']);
  // A late start nobody recorded: a review too, never a promise. No window is
  // open (statutory.open false), which is how the staff alert tells the two
  // reviews apart (R1-07).
  const noStart = billing.customerCancelTerms({ ...base, monitoringStartedAt: null }, paidRowsT, { now: NOW });
  assert.deepStrictEqual([noStart.terms.today.refundRule, noStart.statutory.open], ['review', false]);
  assert.deepStrictEqual([legacy.statutory.open, legacy.statutory.enforced], [true, false]);
  // Nothing paid (awaiting the first payment): nothing to refund; never monitored.
  const unpaid = billing.customerCancelTerms({ ...base, status: 'awaiting_payment', monitoringStartedAt: null, billing: { status: 'checkout_open' } }, [], { now: NOW });
  assert.deepStrictEqual([unpaid.options, unpaid.terms.today, unpaid.paid, unpaid.monitored], [['today'], { refundRule: 'nothing_paid', refundCents: 0 }, false, false]);
  // Past due: only today; what is overdue stays due.
  const dueRows = [paidRowsT[0], paymentRow('in_dec', { ...DEC, status: 'open', amountPaidCents: 0, amountRemainingCents: 3728, paidAt: null, stripeSubscriptionId: 'sub_t' })];
  const due = billing.customerCancelTerms({ ...base, billing: { ...base.billing, status: 'past_due' } }, dueRows, { now: NOW });
  assert.deepStrictEqual([due.options, due.openCents, due.terms.today.refundRule], [['today'], 3728, 'none']);
});

t('R4-11: the unused days shown match the amount (one fraction, whole days rounded)', () => {
  const { unusedPart } = billing._internal;
  const row = { periodStart: D('2026-12-09T00:00:00Z'), periodEnd: D('2027-01-08T00:00:00Z') };
  const u = unusedPart({ row, paid: 5084, avail: 5084 }, D('2026-12-31T20:00:00Z')); // 7.17 days left
  assert.deepStrictEqual([u.cents, u.daysLeft, u.totalDays], [1215, 7, 30]);
  assert.ok(Math.abs(u.daysLeft * (5084 / 30) - u.cents) <= 5084 / 30 / 2, 'days × the daily amount is within half a day of the amount');
  assert.strictEqual(unusedPart({ row, paid: 5084, avail: 5084 }, D('2026-12-31T05:00:00Z')).daysLeft, 8, '7.8 days → about 8');
});

t('R1-08: a cancel email that failed is retried (at most 3 tries, settled 10 minutes, for 7 days); one sent but not recorded is only marked', async () => {
  reset();
  const at = D('2027-02-01T12:00:00Z');
  const ended = (minutesAgo, extra = {}) => {
    const when = new Date(at.getTime() - minutesAgo * 60 * 1000);
    return makeContract({
      billing: { status: 'canceled', subscriptionId: 'sub_gone', customerId: 'cus_gone', endedAt: when, canceledAt: when },
      cancel: { when: 'now', initiatedBy: 'customer', refundKind: 'none', refundCents: 0, refundStatus: '', emailPending: false, notified: false, at: when, by: 'staff.example' },
      ...extra,
    });
  };
  const failedTimes = (c, n, sentToo = false) => {
    for (let i = 0; i < n; i += 1) db.events.push({ _id: oid(), contract: c._id, type: 'email_failed', meta: { kind: 'canceled' }, createdAt: new Date(c.cancel.at.getTime() + 1000) });
    if (sentToo) db.events.push({ _id: oid(), contract: c._id, type: 'email_sent', meta: { kind: 'canceled' }, createdAt: new Date(c.cancel.at.getTime() + 2000) });
  };
  const retry = ended(60);
  failedTimes(retry, 1);
  const spent = ended(60);
  failedTimes(spent, 3);
  const wentOut = ended(60);
  failedTimes(wentOut, 1, true);
  const tooFresh = ended(5);
  failedTimes(tooFresh, 1);
  const tooOld = ended(8 * 24 * 60);
  failedTimes(tooOld, 1);
  const restart = ended(60, { replacedBy: oid() });
  failedTimes(restart, 1);
  const held = ended(60);
  db.contracts.find((x) => x === held).cancel.emailPending = true; // staff still finishing it
  const tried = await billing.retryCancelEmails({ now: at });
  assert.strictEqual(tried, 2);
  assert.deepStrictEqual(sent.map((s) => s.contractId).sort(), [String(retry._id), String(restart._id)].sort());
  assert.strictEqual(sent.find((s) => s.contractId === String(restart._id)).data.cancel.variant, 'restart');
  assert.deepStrictEqual(
    [retry, spent, wentOut, tooFresh, tooOld, restart, held].map((c) => contractNow(c).cancel.notified),
    [true, false, true, false, false, true, false]
  );
  // A second run finds nothing left to do.
  reset();
  assert.strictEqual(await billing.retryCancelEmails({ now: at }), 0);
  assert.strictEqual(sent.length, 0);
});

t('R1-08: staff resend the cancel email (force): it goes out again even after it was sent; a failed resend keeps the earlier confirmation', async () => {
  reset();
  const c = makeContract({
    billing: { status: 'canceled', subscriptionId: 'sub_resend', customerId: 'cus_resend', endedAt: NOW, canceledAt: NOW },
    cancel: { when: 'now', initiatedBy: 'customer', refundKind: 'none', refundCents: 0, refundStatus: '', emailPending: false, notified: true, at: NOW, by: 'staff.example' },
  });
  assert.deepStrictEqual(await billing.sendCancelEmail(c._id), { ok: false, skipped: 'already_sent' });
  const r = await billing.sendCancelEmail(c._id, { force: true, actorName: 'staff.example' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(cancelEmails(c).length, 1);
  // A failed resend does not undo the confirmation sent before.
  emails.sendContractEmail = async () => ({ ok: false, error: 'provider down' });
  try {
    await billing.sendCancelEmail(c._id, { force: true });
  } finally {
    emails.sendContractEmail = async (a) => {
      sent.push({ kind: a.kind, contractId: String(a.contract && a.contract._id), data: a.data });
      return { ok: true, messageId: `m${sent.length}` };
    };
  }
  assert.strictEqual(contractNow(c).cancel.notified, true);
});

t('R6-04 / R6-05 / R6-06 / R5-04: the cancel emails say what actually happens', () => {
  const setting = {};
  const textOf = (r) => r.text.replace(/\s+/g, ' ');
  const canceled = (c, opts = {}) => {
    const cancel = billing.cancelEmailData(c, { now: NOW, ...opts });
    return textOf(emails.canceledEmail({ contract: c, setting, data: { cancel, atPeriodEnd: cancel.scheduled, endsAt: cancel.effectiveAt } }));
  };
  const live = {
    _id: oid(),
    number: 'GA-2026-00088',
    status: 'active',
    purchasers: [{ role: 'buyer', name: 'Jane Example', email: 'jane@example.com' }],
    monitoringStartedAt: D('2026-10-02T15:00:00Z'),
    billing: { status: 'active', cancelAtPeriodEnd: true, currentPeriodEnd: DEC.periodEnd, paidCount: 3, pmBrand: 'visa', pmLast4: '4242' },
  };
  // R6-04: we end it on notice → no "As requested".
  const ours = canceled({ ...live, cancel: { when: 'period_end', initiatedBy: 'company', at: NOW } });
  assert.ok(ours.includes('We are ending your') && !ours.includes('As requested'), ours);
  assert.ok(ours.includes('If you have questions about this, reply to this email'), ours);
  const theirs = canceled({ ...live, cancel: { when: 'period_end', initiatedBy: 'customer', at: NOW } });
  assert.ok(theirs.includes('As requested'), theirs);
  // R6-05: a restart says whether the home is monitored in between.
  const ended = { ...live, status: 'canceled', billing: { ...live.billing, status: 'canceled', cancelAtPeriodEnd: false, endedAt: NOW } };
  const restart = canceled({ ...ended, cancel: { when: 'now', initiatedBy: 'company', at: NOW } }, { variant: 'restart' });
  assert.ok(restart.includes('Until you sign the new agreement and set up payment, alarms from your system are not monitored under an agreement with us.'), restart);
  // R5-04: cancelled before anything was paid or monitored: no "paid month", no "will not be monitored".
  const never = canceled(
    { ...ended, monitoringStartedAt: null, billing: { status: 'canceled', endedAt: NOW, paidCount: 0 }, cancel: { when: 'now', initiatedBy: 'customer', at: NOW } },
    { paid: false }
  );
  assert.ok(never.includes('You have not paid anything, so nothing is charged or refunded.'), never);
  assert.ok(!never.includes('will not be monitored') && !never.includes('police'), never);
  assert.ok(never.includes('monitoring agreement has been cancelled'), never);
  // A charge refunded with "no refund" (after the notice) is still shown.
  const refunded = canceled({ ...ended, cancel: { when: 'now', initiatedBy: 'customer', refundKind: 'none', refundCents: 3728, refundStatus: 'succeeded', at: NOW } });
  assert.ok(refunded.includes('We refunded $37.28 to your Visa card ending in 4242.'), refunded);

  // cancel_requested (portal): today vs the end of the period, statutory, overdue, nothing paid.
  const requested = (data, c = live) => textOf(emails.cancelRequestedEmail({ contract: c, setting, data }));
  const today = requested({ requestedAt: NOW, effectiveAt: NOW, effective: 'today', refundRule: 'statutory', refundCents: 3728, openCents: 0, monitored: true });
  assert.ok(today.includes('Monitoring ends: Today') || today.includes('Monitoring ends Today'), today);
  assert.ok(today.includes('Everything you paid ($37.28) is refunded within 15 days'), today);
  assert.ok(today.includes('From now on, alarms from your system are not monitored'), today);
  assert.ok(today.includes('If this was a mistake, call us right away') && !today.includes('before that date'), today);
  const later = requested({ requestedAt: NOW, effectiveAt: DEC.periodEnd, effective: 'period_end', refundRule: 'period_end', refundCents: 0, openCents: 0, monitored: true });
  assert.ok(later.includes('If you change your mind') && later.includes('before that date'), later);
  assert.ok(later.includes('Nothing is refunded: your service continues until the end of the period you paid for'), later);
  const overdue = requested({ requestedAt: NOW, effectiveAt: NOW, effective: 'today', refundRule: 'none', refundCents: 0, openCents: 3728, monitored: true });
  assert.ok(overdue.includes('Your overdue payment of $37.28 is still due. Apart from it, you are not charged again.'), overdue);
  assert.ok(!overdue.includes('You are not charged again.'), overdue);
  const nothing = requested(
    { requestedAt: NOW, effectiveAt: NOW, effective: 'today', refundRule: 'nothing_paid', refundCents: 0, openCents: 0, monitored: false },
    { ...live, status: 'awaiting_payment', monitoringStartedAt: null, billing: { status: 'checkout_open' } }
  );
  assert.ok(nothing.includes('You have not paid anything, so there is nothing to refund'), nothing);
  assert.ok(!nothing.includes('already paid') && !nothing.includes('police'), nothing);
  assert.ok(nothing.includes('Your agreement ends'), nothing);
});

t('teardown', () => {
  restorers.forEach((r) => r());
  Object.assign(env.stripe, savedEnv);
  Object.assign(emails, savedEmails);
  stripeClient._setClientForTests(null);
});

module.exports = done();
