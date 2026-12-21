const assert = require('assert');
const http = require('http');
const express = require('express');
const cookieParser = require('cookie-parser');
const mongoose = require('mongoose');
const { t, group, done } = require('./contractHarness')(__filename);
const { signPortalToken, verifyPortalToken, PORTAL_COOKIE, PASSWORD_REQUIRED, normalizeScope, hasFullScope } = require('../../middleware/portalAuth');
const PortalUser = require('../../models/PortalUser');
const AlarmContract = require('../../models/AlarmContract');
const Setting = require('../../models/Setting');
const portalRouter = require('../../routes/portal');

// Homeowner portal scoping: the pure helpers behind routes/portal.js, and the
// real router over HTTP for the paths that must answer before any contract
// query (foreign ids → 404, document kinds outside the allow-list → 404, bad
// bodies → 400). No database: PortalUser.findById is stubbed for the session
// check, and every request here is rejected before AlarmContract is touched.

const h = portalRouter.helpers;
const mine = new mongoose.Types.ObjectId();
const other = new mongoose.Types.ObjectId();
const user = { _id: new mongoose.Types.ObjectId(), email: 'jane@example.com', name: 'Jane', tokenVersion: 2, disabled: false, contracts: [mine] };

group('helpers');
t('ownsContract: only ids in user.contracts, malformed ids are "no"', () => {
  assert.strictEqual(h.ownsContract(user, String(mine)), true);
  assert.strictEqual(h.ownsContract(user, String(mine).toUpperCase()), true);
  assert.strictEqual(h.ownsContract(user, String(other)), false);
  assert.strictEqual(h.ownsContract(user, 'not-an-id'), false);
  assert.strictEqual(h.ownsContract(user, '123456789012'), false, '12-char strings are valid ObjectIds to mongoose but not ours');
  assert.strictEqual(h.ownsContract(user, { $ne: null }), false);
  assert.strictEqual(h.ownsContract(null, String(mine)), false);
  assert.strictEqual(h.ownsContract({ contracts: [] }, String(mine)), false);
});
t('documents: only the signed agreement and the certificate', () => {
  assert.strictEqual(h.isPortalDocumentKind('agreement_signed'), true);
  assert.strictEqual(h.isPortalDocumentKind('certificate'), true);
  assert.strictEqual(h.isPortalDocumentKind('agreement_unsigned'), false);
  assert.strictEqual(h.isPortalDocumentKind('other'), false);
  assert.strictEqual(h.isPortalDocumentKind('__proto__'), false);
  assert.strictEqual(h.isPortalDocumentKind('constructor'), false);
});
t('nextPathFor: pay page of the first contract that can check out', () => {
  const awaiting = { _id: mine, status: 'awaiting_payment', needsAttention: '', billing: { status: 'none' } };
  assert.strictEqual(h.nextPathFor([{ _id: other, status: 'active', billing: { status: 'active' } }, awaiting]), `/portal/pay?contract=${mine}`);
  assert.strictEqual(h.nextPathFor([{ ...awaiting, needsAttention: 'package_missing' }]), '/portal');
  assert.strictEqual(h.nextPathFor([]), '/portal');
});
t('publicContract leaks no provider ids, staff notes or co-buyer contacts', () => {
  const c = {
    _id: mine,
    number: 'GA-2026-00042',
    status: 'active',
    package: 'smart',
    pricing: { unitCents: 3299, taxBps: 1300, taxCents: 429, totalCents: 3728, currency: 'cad' },
    property: { projectName: 'Sereno', lotNumber: '0006', address: '12 Main', model: 'A3' },
    purchasers: [{ role: 'buyer', name: 'Jane', email: 'jane@example.com', phone: '416', clientUserId: 'cu1', recipientId: '1' }],
    envelope: { id: 'env-secret-id', status: 'completed' },
    billing: { status: 'active', customerId: 'cus_SECRET', subscriptionId: 'sub_SECRET', checkoutSessionId: 'cs_SECRET', priceId: 'price_SECRET', pmLast4: '4242', pmBrand: 'visa', currentPeriodEnd: new Date('2026-12-03T15:00:00Z') },
    notes: 'staff only remark',
    cancelReason: 'internal',
    createdBy: 'admin',
    reminders: { enabled: false },
  };
  const out = h.publicContract(c, {
    payments: [{ _id: 'p1', status: 'draft' }, { _id: 'p2', status: 'paid', totalCents: 3728, stripeInvoiceId: 'in_SECRET', stripeCustomerId: 'cus_SECRET', receiptEmail: { sentAt: new Date() } }],
    documents: [{ kind: 'agreement_signed', filename: 'a.pdf', size: 10 }, { kind: 'agreement_unsigned', filename: 'u.pdf', size: 10 }],
    setting: { alarm: { reminderDaysBefore: 5, paymentRemindersEnabled: true } },
  });
  const json = JSON.stringify(out);
  for (const secret of ['SECRET', 'env-secret-id', 'staff only remark', 'internal', 'jane@example.com', 'cu1', '"416"']) {
    assert.ok(!json.includes(secret), `leaked ${secret}`);
  }
  assert.strictEqual(out.payments.length, 1, 'drafts hidden');
  assert.deepStrictEqual(out.documents.map((d) => d.kind), ['agreement_signed']);
  assert.deepStrictEqual(out.purchasers, [{ role: 'buyer', name: 'Jane' }]);
  assert.strictEqual(out.billing.card.last4, '4242');
  assert.strictEqual(out.reminders.enabled, false);
  assert.strictEqual(out.reminders.daysBefore, 5);
  assert.strictEqual(out.nextChargeAt.toISOString(), '2026-12-03T15:00:00.000Z');
  assert.strictEqual(out.packageLabel, 'Smart Monitoring');
  // words from the snapshot (what they signed), with the configured fallbacks
  assert.strictEqual(out.taxLabel, 'HST');
  assert.strictEqual(out.pricing.label, 'Smart Monitoring');
  assert.strictEqual(out.pricing.taxLabel, 'HST');
  const renamed = h.publicContract({ ...c, pricing: { ...c.pricing, label: 'Smart (2026 plan)', taxLabel: 'GST' } }, {});
  assert.strictEqual(renamed.packageLabel, 'Smart (2026 plan)');
  assert.strictEqual(renamed.taxLabel, 'GST');
  assert.strictEqual(renamed.pricing.taxLabel, 'GST');
  // the welcome packet wording switch + the company name (finding 19 of the client review)
  assert.strictEqual(out.welcomePacketOnActivation, true);
  assert.strictEqual(out.welcomePacketSentAt, null);
  assert.strictEqual(out.companyName, 'Apex Surveillance');
  const off = h.publicContract(
    { ...c, alarm: { documents: { welcomePacketSentAt: new Date('2026-12-05T15:00:00Z') } } },
    { setting: { alarm: { sendWelcomePacketOnActivation: false, brand: { companyName: 'Acme Alarms' } } } }
  );
  assert.strictEqual(off.welcomePacketOnActivation, false);
  assert.strictEqual(off.welcomePacketSentAt.toISOString(), '2026-12-05T15:00:00.000Z');
  assert.strictEqual(off.companyName, 'Acme Alarms');
});
t('cancelServiceFor: the dates offered and the money sentences come from the recorded terms (R1-04, R5-01, R5-02, R5-04, EXTRA-B2)', () => {
  const D = (x) => new Date(x);
  const NOW = D('2026-12-17T12:00:00Z');
  const paidRow = (id, start, end, extra = {}) => ({
    stripeInvoiceId: id, status: 'paid', amountPaidCents: 3728, amountRefundedCents: 0, billingReason: 'subscription_cycle',
    stripeSubscriptionId: 'sub_1', periodStart: D(start), periodEnd: D(end), paidAt: D(start), invoiceCreatedAt: D(start), ...extra,
  });
  const dec = paidRow('in_dec', '2026-12-02T16:00:00Z', '2027-01-02T16:00:00Z');
  const base = {
    _id: mine, number: 'GA-2026-00042', status: 'active', isCurrent: true, signingMode: 'remote', signedAt: D('2026-10-01T15:00:00Z'),
    legalRules: 2, cancelPolicy: 'end_of_month', monitoringStartedAt: D('2026-10-05T15:00:00Z'), documents: { copySentAt: D('2026-10-01T15:05:00Z') },
    billing: { status: 'active', subscriptionId: 'sub_1', currentPeriodEnd: D('2027-01-02T16:00:00Z') }, cancelRequest: {},
  };
  // The agreement's own rule: both dates, nothing refunded, nothing charged again.
  let cs = h.cancelServiceFor(base, { payments: [dec], now: NOW });
  assert.deepStrictEqual([cs.available, cs.options, cs.statutory, cs.openCents], [true, ['period_end', 'today'], null, 0]);
  assert.deepStrictEqual(cs.terms.today, { refundRule: 'end_of_month', refundCents: 0, refundText: 'The rest of the month you already paid for is not refunded', chargeText: 'You are not charged again.' });
  assert.strictEqual(cs.terms.period_end.refundText, 'Nothing is refunded: your service continues until the end of the period you paid for');
  // An enforced cooling-off window open now: today only, every payment back (R1-04).
  const cooling = { ...base, signingMode: 'paper', signedAt: D('2026-12-01T15:00:00Z'), monitoringStartedAt: D('2026-12-02T15:00:00Z'), documents: { copyReceivedAt: D('2026-12-12T15:00:00Z') } };
  cs = h.cancelServiceFor(cooling, { payments: [dec], now: NOW });
  assert.deepStrictEqual(cs.options, ['today']);
  assert.deepStrictEqual(cs.terms.today, { refundRule: 'statutory', refundCents: 3728, refundText: 'Everything you paid ($37.28) is refunded within 15 days', chargeText: 'You are not charged again.' });
  assert.strictEqual(cs.statutory.rule, 'direct_cooling_off');
  // The same window on an agreement sent before the published terms: our team checks, nothing promised (EXTRA-B2).
  cs = h.cancelServiceFor({ ...cooling, legalRules: 1 }, { payments: [dec], now: NOW });
  assert.deepStrictEqual([cs.options, cs.statutory, cs.terms.today.refundText], [['period_end', 'today'], null, 'Our team checks your payments and confirms any refund by email']);
  // A legacy in-person agreement with no copy date, signed before copies were tracked: no window opened by a missing record.
  const oldPaper = { ...base, legalRules: undefined, signingMode: 'paper', documents: {} };
  cs = h.cancelServiceFor(oldPaper, { payments: [dec], now: NOW, setting: { alarm: { setupFeatureStartedAt: D('2026-11-01T00:00:00Z') } } });
  assert.strictEqual(cs.terms.today.refundRule, 'end_of_month');
  // Past due: an unpaid invoice for service before today stays due; only today (R5-02).
  const nov = paidRow('in_nov', '2026-11-02T16:00:00Z', '2026-12-02T16:00:00Z');
  const open = { stripeInvoiceId: 'in_due', status: 'open', amountDueCents: 3728, amountRemainingCents: 3728, billingReason: 'subscription_cycle', stripeSubscriptionId: 'sub_1', periodStart: D('2026-12-02T16:00:00Z'), periodEnd: D('2027-01-02T16:00:00Z'), invoiceCreatedAt: D('2026-12-02T16:00:00Z') };
  cs = h.cancelServiceFor({ ...base, status: 'past_due', billing: { ...base.billing, status: 'past_due' } }, { payments: [open, nov], now: NOW });
  assert.deepStrictEqual([cs.options, cs.openCents], [['today'], 3728]);
  assert.strictEqual(cs.terms.today.chargeText, 'Your overdue payment of $37.28 is still due. Apart from it, you are not charged again.');
  // Nothing paid yet (R5-04): today, nothing to refund, never monitored.
  cs = h.cancelServiceFor({ ...base, status: 'awaiting_payment', monitoringStartedAt: null, billing: { status: 'checkout_open' } }, { payments: [], now: NOW });
  assert.deepStrictEqual([cs.options, cs.terms.today.refundRule, cs.paid, cs.monitored], [['today'], 'nothing_paid', false, false]);
  assert.strictEqual(cs.terms.today.chargeText, 'You have not paid anything, so nothing is charged or refunded.');
  // An open request: not offered again; the terms judged at the request.
  cs = h.cancelServiceFor({ ...cooling, cancelRequest: { requestedAt: D('2026-12-14T12:00:00Z'), effective: 'today', effectiveAt: D('2026-12-14T12:00:00Z') } }, { payments: [dec], now: D('2026-12-30T12:00:00Z') });
  assert.deepStrictEqual([cs.available, cs.options, cs.request.effective, cs.terms.today.refundRule], [false, [], 'today', 'statutory']);
});
t('cancelAlertLines: the staff alert says why a portal cancellation needs staff (R1-04, R1-07, EXTRA-A1, EXTRA-B2)', () => {
  const FINISH = "Finish it in the Cancel dialog (pre-filled with the client's request).";
  assert.deepStrictEqual(h.cancelAlertLines({ refundRule: 'end_of_month', openCents: 0 }), [FINISH]);
  assert.deepStrictEqual(h.cancelAlertLines({ refundRule: 'statutory', openCents: 3728 }), [
    FINISH,
    'A statutory cancellation window was open when the client gave notice: the law requires a refund of every payment.',
    'An overdue payment of $37.28 for service before the notice stays due; it was not voided.',
  ]);
  // A window the app does not enforce (an older agreement) …
  assert.deepStrictEqual(h.cancelAlertLines({ refundRule: 'review', statutory: { open: true, enforced: false } })[1], 'A statutory window may apply that the app does not enforce for this agreement: check the dates before choosing the refund.');
  // … or a late start nobody can confirm: no window is open, the start date is missing.
  assert.deepStrictEqual(
    h.cancelAlertLines({ refundRule: 'review', statutory: { open: false, enforced: true } })[1],
    'No monitoring start date is recorded: if monitoring did not start within 30 days of signing, the client may cancel with a full refund (CPA s. 23). Record the start date, or refund every payment.'
  );
  // An answer without the windows (an older caller) keeps the general line.
  assert.ok(h.cancelAlertLines({ refundRule: 'review' })[1].startsWith('A statutory window may apply'));
});
t('session scope helpers: anything but pay is full; tokens carry the claim only for pay', () => {
  assert.strictEqual(normalizeScope('pay'), 'pay');
  assert.strictEqual(normalizeScope('full'), 'full');
  assert.strictEqual(normalizeScope(undefined), 'full');
  assert.strictEqual(normalizeScope('admin'), 'full');
  assert.strictEqual(hasFullScope({ portalScope: 'pay' }), false);
  assert.strictEqual(hasFullScope({ portalScope: 'full' }), true);
  assert.strictEqual(hasFullScope({}), true);
  assert.strictEqual(verifyPortalToken(signPortalToken(user, { scope: 'pay' })).scope, 'pay');
  assert.strictEqual(verifyPortalToken(signPortalToken(user)).scope, 'full');
  assert.strictEqual(verifyPortalToken(signPortalToken(user, { scope: 'bogus' })).scope, 'full');
  assert.deepStrictEqual(PASSWORD_REQUIRED, { error: 'password_required', message: 'Create a password to open this part of your account' });
});

group('router (HTTP, no DB)');
let server;
let base;
const realFindById = PortalUser.findById;
async function start() {
  PortalUser.findById = async (id) => (String(id) === String(user._id) ? { ...user } : null);
  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use('/api/portal', portalRouter);
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api/portal`;
}
async function stop() {
  PortalUser.findById = realFindById;
  await new Promise((r) => server.close(r));
}
const cookie = () => `${PORTAL_COOKIE}=${signPortalToken(user)}`;
const payCookie = () => `${PORTAL_COOKIE}=${signPortalToken(user, { scope: 'pay' })}`;
async function call(method, path, { body, auth = true, scope = 'full' } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(auth ? { cookie: scope === 'pay' ? payCookie() : cookie() } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json, headers: res.headers };
}

t('start test server', start);
t('protected routes need a portal session', async () => {
  const r = await call('GET', '/me', { auth: false });
  assert.strictEqual(r.status, 401);
  assert.strictEqual(r.json.error, 'unauthenticated');
});
t("another homeowner's contract is a 404 on every :id route", async () => {
  const id = String(other);
  for (const [m, p, body] of [
    ['GET', `/contracts/${id}`],
    ['POST', `/contracts/${id}/checkout`],
    ['POST', `/contracts/${id}/billing-portal`],
    ['GET', `/contracts/${id}/checkout-status?session_id=cs_test_1`],
    ['GET', `/contracts/${id}/documents/agreement_signed`],
    ['PATCH', `/contracts/${id}/reminders`, { enabled: false }],
  ]) {
    const r = await call(m, p, { body });
    assert.strictEqual(r.status, 404, `${m} ${p}`);
    assert.strictEqual(r.json.error, 'not_found');
  }
});
t('a pay-link session (scope pay) may see the account and check out; card changes, documents and settings answer 403 password_required', async () => {
  // The scope gate runs before the ownership lookup, so a foreign id shows
  // the difference without a database: 403 = refused by scope, 404 = the
  // route ran and failed ownership.
  const id = String(other);
  for (const [m, p, body] of [
    ['POST', `/contracts/${id}/billing-portal`],
    ['GET', `/contracts/${id}/documents/agreement_signed`],
    ['GET', `/contracts/${mine}/documents/agreement_signed`],
    ['PATCH', `/contracts/${id}/reminders`, { enabled: false }],
  ]) {
    const r = await call(m, p, { body, scope: 'pay' });
    assert.strictEqual(r.status, 403, `${m} ${p}`);
    assert.deepStrictEqual(r.json, { error: 'password_required', message: 'Create a password to open this part of your account' });
  }
  for (const [m, p] of [
    ['GET', `/contracts/${id}`],
    ['POST', `/contracts/${id}/checkout`],
    ['GET', `/contracts/${id}/checkout-status?session_id=cs_test_1`],
  ]) {
    const r = await call(m, p, { scope: 'pay' });
    assert.strictEqual(r.status, 404, `${m} ${p} passes the scope gate`);
    assert.strictEqual(r.json.error, 'not_found');
  }
  // a password session is untouched by the gate
  for (const [m, p, body] of [
    ['POST', `/contracts/${id}/billing-portal`],
    ['GET', `/contracts/${id}/documents/agreement_signed`],
    ['PATCH', `/contracts/${id}/reminders`, { enabled: false }],
  ]) {
    const r = await call(m, p, { body });
    assert.strictEqual(r.status, 404, `${m} ${p} full scope`);
  }
  // logout works for either
  assert.strictEqual((await call('POST', '/auth/logout', { scope: 'pay' })).status, 200);
});
t('GET /me reports the session scope and whether a password exists', async () => {
  const realGet = Setting.getSingleton;
  const realFind = AlarmContract.find;
  Setting.getSingleton = async () => ({ alarm: {}, owner: {} });
  AlarmContract.find = () => ({ sort: () => ({ lean: async () => [] }) });
  try {
    const pay = await call('GET', '/me', { scope: 'pay' });
    assert.strictEqual(pay.status, 200);
    assert.strictEqual(pay.json.scope, 'pay');
    assert.strictEqual(pay.json.hasPassword, false);
    assert.strictEqual(pay.json.email, 'jane@example.com');
    const full = await call('GET', '/me');
    assert.strictEqual(full.json.scope, 'full');
    assert.strictEqual(full.json.hasPassword, false);
  } finally {
    Setting.getSingleton = realGet;
    AlarmContract.find = realFind;
  }
});
t('malformed ids are 404, not 500', async () => {
  const r = await call('GET', '/contracts/zzz');
  assert.strictEqual(r.status, 404);
});
t('document kinds outside the allow-list are 404 even for my contract', async () => {
  for (const kind of ['agreement_unsigned', 'other', 'constructor']) {
    const r = await call('GET', `/contracts/${mine}/documents/${kind}`);
    assert.strictEqual(r.status, 404, kind);
  }
});
t('PATCH reminders validates the body', async () => {
  const r = await call('PATCH', `/contracts/${mine}/reminders`, { body: { enabled: 'no' } });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.json.field, 'enabled');
});
t('protected responses are private, no-store', async () => {
  const r = await call('GET', `/contracts/${other}`);
  assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');
});
t('forgot always answers 200 with the same body, naming the company from the brand settings', async () => {
  const realGet = Setting.getSingleton;
  const realFindOne = PortalUser.findOne;
  const lookups = [];
  Setting.getSingleton = async () => ({ alarm: { brand: { companyName: 'Example Alarms' } }, owner: {} });
  // No account behind either address: the reply must not tell them apart.
  PortalUser.findOne = async (q) => {
    lookups.push(q);
    return null;
  };
  try {
    const a = await call('POST', '/auth/forgot', { body: { email: 'not-an-email' }, auth: false });
    const b = await call('POST', '/auth/forgot', { body: { email: 'nobody@example.com' }, auth: false });
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(a.status, 200);
    assert.strictEqual(a.json.ok, true);
    assert.deepStrictEqual(a.json, b.json);
    assert.strictEqual(a.json.message, 'If Example Alarms has an account for that email, a reset link is on its way.');
    assert.deepStrictEqual(lookups, [{ email: 'nobody@example.com' }], 'only a plausible address is looked up, after the reply');
  } finally {
    Setting.getSingleton = realGet;
    PortalUser.findOne = realFindOne;
  }
});
t('login without fields is a 400; token-info with no token is invalid', async () => {
  assert.strictEqual((await call('POST', '/auth/login', { body: {}, auth: false })).status, 400);
  const r = await call('POST', '/auth/token-info', { body: {}, auth: false });
  assert.deepStrictEqual(r.json, { valid: false });
});
t('logout clears the psid cookie', async () => {
  const r = await call('POST', '/auth/logout', { auth: false });
  assert.strictEqual(r.status, 200);
  assert.match(r.headers.get('set-cookie') || '', /psid=;.*Path=\/api\/portal/);
});
t('form-encoded (cross-site form) POSTs are refused before any auth work', async () => {
  for (const type of ['application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'text/plain']) {
    const res = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'content-type': type }, body: 'email=a%40b.co&password=xxxxxxxxxxxx' });
    assert.strictEqual(res.status, 415, type);
  }
  // no body at all (checkout / logout from our own client) is still fine
  const r = await fetch(`${base}/auth/logout`, { method: 'POST' });
  assert.strictEqual(r.status, 200);
});
t('a locked account answers exactly like a wrong password', async () => {
  const realFindOne = PortalUser.findOne;
  const hash = await require('../contracts/portalTokens').hashPassword('right-password-123');
  PortalUser.findOne = async () => ({ _id: user._id, email: 'locked@example.com', passwordHash: hash, lockedUntil: new Date(Date.now() + 600e3) });
  try {
    const locked = await call('POST', '/auth/login', { body: { email: 'locked@example.com', password: 'right-password-123' }, auth: false });
    PortalUser.findOne = async () => null;
    const unknown = await call('POST', '/auth/login', { body: { email: 'nobody@example.com', password: 'whatever-123' }, auth: false });
    assert.strictEqual(locked.status, 401);
    assert.deepStrictEqual(locked.json, unknown.json);
    assert.strictEqual(locked.headers.get('retry-after'), null);
  } finally {
    PortalUser.findOne = realFindOne;
  }
});
t('unknown upstream errors reach the homeowner as a generic message', () => {
  let out;
  const res = { status(s) { out = { s }; return this; }, json(b) { out.b = b; return this; } };
  const realError = console.error;
  console.error = () => {};
  try {
    h.sendError(res, Object.assign(new Error("No such customer: 'cus_SECRET'"), { type: 'StripeInvalidRequestError' }));
  } finally {
    console.error = realError;
  }
  assert.strictEqual(out.s, 502);
  assert.ok(!/cus_SECRET/.test(out.b.message));
  h.sendError(res, require('../contracts/errors').contractError('no_customer', 'Payment has not been set up for this agreement yet'));
  assert.strictEqual(out.b.message, 'Payment has not been set up for this agreement yet');
});
t('stop test server', stop);

module.exports = done();
