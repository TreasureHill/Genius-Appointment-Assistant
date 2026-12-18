const mongoose = require('mongoose');
const env = require('../../config/env');
const AlarmContract = require('../../models/AlarmContract');
const ContractPayment = require('../../models/ContractPayment');
const ContractEvent = require('../../models/ContractEvent');
const { contractError } = require('./errors');
const { requireStripe, requireTaxRate, requirePrice, catalogPriceFor, ensureCustomProduct, safeStripeMessage } = require('./stripeClient');
const { assertCan, canPerform, mapStripeSubStatus, LIVE_BILLING_STATUSES } = require('./status');
const { fmtCad, formatTaxRate, getPackage, getTax, getCurrency } = require('./pricing');
const { labelsFor, hasSignedPackage } = require('./offer');
const { propertyLabel } = require('./clientLabel');
const statutory = require('./statutory');
const { logContractEvent } = require('./eventLogger');

// Stripe billing for monitoring contracts: hosted Checkout, Billing Portal,
// cancel, the webhook event handler, reconcile, and the aggregates the
// dashboard reads.
//
// Owner: Stripe track (tests: contractStripe.test.js). The pure helpers at the
// bottom were shipped by the foundation; the owner adds fixtures/tests and may
// refine them.
//
// Conventions:
//  - every applyStripeEvent branch re-retrieves the object from Stripe (events
//    arrive out of order and, in dev, unsigned — the payload is only a hint)
//  - writes are upserts / compare-and-set, then AlarmContract.refreshStatus(id)
//  - aggregates are recomputed from ContractPayment (recomputeBillingAggregates),
//    never $inc'd
//  - emails go through emails.sendContractEmail (receipt / payment_failed /
//    canceled / admin_alert) behind the ContractPayment receiptEmail /
//    failureEmail claims
//  - CHECKOUT CHARGES THE SIGNED SNAPSHOT (contract.pricing), never the
//    catalog of the day: buildCheckoutSessionParams compares the snapshot
//    with the configured package + tax (checkoutPriceMode). Same price → the
//    catalog price id (requirePrice proved Stripe matches it); a different
//    unit price, a custom plan (c_ key) or a plan no longer in Settings → an
//    inline price_data at the signed amount, on the catalog plan's Stripe
//    product when it resolves, else on the shared custom-plan product
//    (stripeClient.ensureCustomProduct); a different TAX rate → invalid_state
//    (409) plus one admin alert, because no line item can honour a tax rate
//    the signed agreement did not state. The after-the-fact amountMismatch
//    alert on invoices stays as the belt to this suspender.
//  - cancel (docs/clients-portal-design.md §3): the staff route goes through
//    cancelContract (legal minimums from statutory.js, refunds by invoice
//    payment, open invoices voided) and the portal through
//    scheduleCustomerCancel. ONE cancel email: the cancel record is written
//    before Stripe is called with cancel.emailPending, so the status change
//    below does not send a second one, and sendCancelEmail sends it once the
//    refund is known.

// emails.js / portal code may grow a dependency on this module; require it
// lazily so a cycle can never hand us a half-initialised export object.
const emails = () => require('./emails');
const mailer = () => require('../mailer');

// Activation hook (design §4.6 / §4.9): the first time a contract goes active,
// generate + email the welcome packet (services/contracts/contractDocuments,
// another track's module) when Setting.alarm.sendWelcomePacketOnActivation is
// on. Fire-and-forget and never throws: a missing module, a settings read
// failure or a PDF error is a console warning, never a failed webhook.
// Skipped without a live Mongo connection (there is nowhere to store the
// packet; this also keeps the in-memory model tests out of mongoose's
// 10 s buffering). Swappable through _hooks for tests.
const hooks = {
  onActivated: async (contractId, { actor = 'stripe', actorName = '' } = {}) => {
    if (mongoose.connection.readyState !== 1) return { ok: false, skipped: 'no_db' };
    const setting = await require('../../models/Setting').getSingleton();
    if (setting && setting.alarm && setting.alarm.sendWelcomePacketOnActivation === false) return { ok: false, skipped: 'disabled' };
    let docs;
    try {
      docs = require('./contractDocuments');
    } catch (err) {
      console.warn('[contracts] welcome packet not sent: contractDocuments module unavailable', err.message);
      return { ok: false, skipped: 'not_available' };
    }
    if (typeof docs.sendWelcomePacket !== 'function') return { ok: false, skipped: 'not_available' };
    return docs.sendWelcomePacket(String(contractId), { actor, actorName });
  },
  // Setting.alarm.setupFeatureStartedAt: contracts signed before it never
  // recorded their copies, so statutory.js leaves their copy-based windows
  // shut unless a copy date is known. null without a live connection.
  copyTrackedSince: async () => {
    if (mongoose.connection.readyState !== 1) return null;
    const setting = await require('../../models/Setting').getSingleton();
    return (setting && setting.alarm && setting.alarm.setupFeatureStartedAt) || null;
  },
};
async function copyTrackedSince() {
  try {
    const v = await hooks.copyTrackedSince();
    const d = v ? new Date(v) : null;
    return d && !Number.isNaN(d.getTime()) ? d : null;
  } catch (err) {
    console.warn('[contracts] could not read setupFeatureStartedAt', err.message);
    return null;
  }
}
function fireActivated(contractId, opts) {
  setImmediate(() => {
    Promise.resolve()
      .then(() => hooks.onActivated(contractId, opts))
      .then((r) => {
        if (r && r.error) console.warn('[contracts] welcome packet on activation failed', String(contractId), r.error);
      })
      .catch((err) => console.warn('[contracts] welcome packet on activation failed', String(contractId), err.message));
  });
}

// A payment landed: the failed-payment reminder cadence starts over on the
// next failure (workers/paymentReminderWorker). Fire-and-forget safe.
async function resetFailedNotices(contractId) {
  try {
    await AlarmContract.updateOne(
      { _id: contractId, 'reminders.failedNoticeCount': { $gt: 0 } },
      { $set: { 'reminders.failedNoticeCount': 0, 'reminders.failedNoticeForFailureAt': null } }
    );
  } catch (err) {
    console.warn('[contracts] could not reset the failed-payment reminder counter', String(contractId), err.message);
  }
}

const SUBSCRIPTION_EXPAND = ['default_payment_method'];
// A Checkout Session is reused while it has more than this left.
const SESSION_REUSE_MARGIN_MS = 5 * 60 * 1000;
// Stripe allows expires_at between 30 min and 24 h out; 1 h is plenty to type
// a card number and short enough that abandoned sessions clear the same day.
const SESSION_TTL_S = 60 * 60;
// Email claims: an in-flight claim older than this is assumed to have crashed.
const EMAIL_CLAIM_STALE_MS = 10 * 60 * 1000;
const MAX_EMAIL_ATTEMPTS = 3;
// The reconciler only sends a receipt / failure email it discovered itself
// (missed webhook) when the payment is this recent — rebuilding deleted rows
// must not re-email a year of receipts.
const RECONCILE_EMAIL_WINDOW_MS = 72 * 60 * 60 * 1000;
const FAILURE_EMAIL_MAX_AGE_MS = 45 * 24 * 60 * 60 * 1000;

const idStr = (v) => (v == null ? '' : String((v && v._id) || v));

// When we STARTED reading a Stripe object. Handlers run concurrently (an
// invoice.finalized and an invoice.paid for the same invoice, a
// subscription.updated racing an invoice.paid) and each writes what it read,
// so without a guard an older read can land last and undo a newer one (paid
// back to open, active back to past_due). Every write carries the read time
// and is a compare-and-set against the stored one: a read that started later
// saw at least as new a state, so it wins. Kept as a non-enumerable symbol so
// it never travels into a $set or a log line.
const READ_AT = Symbol('stripeReadAt');
function stampRead(obj, at) {
  if (obj && typeof obj === 'object') Object.defineProperty(obj, READ_AT, { value: at, enumerable: false, configurable: true });
  return obj;
}
const readAtOf = (obj) => (obj && obj[READ_AT]) || null;
// "The stored read time is unset or not newer than `at`."
const notNewerThan = (field, at) => ({ $or: [{ [field]: null }, { [field]: { $lte: at } }] });

const sameTime = (a, b) => (a ? new Date(a).getTime() : null) === (b ? new Date(b).getTime() : null);

async function loadContract(contractOrId) {
  const id = idStr(contractOrId);
  if (!mongoose.isValidObjectId(id)) throw contractError('not_found', 'Contract not found');
  const c = await AlarmContract.findById(id).lean();
  if (!c) throw contractError('not_found', 'Contract not found');
  return c;
}

// Contracts that never bill: a draft or a sent agreement (a restart draft
// carries its household's customer id, §3.6), or one that never got signed.
const UNBILLED_STATUSES = Object.freeze(['draft', 'sent', 'voided', 'declined']);

// Which contract a Stripe object belongs to. The linked subscription id is
// authoritative; then our own metadata (client_reference_id / metadata.contractId);
// then the customer. A customer can be shared by one household's agreements
// (a restart keeps it, §3.6), so the fallback takes a signed one only: the
// current one with a subscription, else the newest signed one. Never a
// draft or a sent agreement, whose invoices would otherwise show up as
// payments (and receipts) on an unsigned contract.
async function findContract({ subscriptionId, contractId, customerId }) {
  if (subscriptionId) {
    const c = await AlarmContract.findOne({ 'billing.subscriptionId': subscriptionId }).lean();
    if (c) return c;
  }
  if (contractId && mongoose.isValidObjectId(String(contractId))) {
    const c = await AlarmContract.findById(String(contractId)).lean();
    if (c) return c;
  }
  if (customerId) {
    const rows = await AlarmContract.find({ 'billing.customerId': customerId, status: { $nin: UNBILLED_STATUSES } })
      .sort({ createdAt: -1 })
      .lean();
    const hasSub = (x) => Boolean(x.billing && x.billing.subscriptionId);
    const c = rows.find((x) => x.isCurrent !== false && hasSub(x)) || rows.find(hasSub) || rows[0];
    if (c) return c;
  }
  return null;
}

// Signer emails (lower case, sorted): the household test of §3.6, the same
// as routes/contracts.js.
function signerEmailsOf(purchasers) {
  return (Array.isArray(purchasers) ? purchasers : [])
    .filter((p) => p && p.signs !== false)
    .map((p) => String(p.email || '').trim().toLowerCase())
    .filter(Boolean)
    .sort();
}
function sameSigners(a, b) {
  const x = signerEmailsOf(a);
  const y = signerEmailsOf(b);
  return x.length === y.length && x.every((e, i) => e === y[i]);
}

/**
 * Who else uses this contract's Stripe customer for a DIFFERENT household
 * (other signer emails). A customer is shared only within one household
 * (§3.6): a new household must never see another's invoices or saved card.
 * inherited = an older agreement of another household owns the customer
 * (this one only carries its id); otherBilling = another household is
 * billed on it.
 * @param {object} c contract (lean, with billing.customerId, purchasers, createdAt)
 * @returns {Promise<{others: object[], inherited: boolean, otherBilling: boolean}>}
 */
async function customerShare(c) {
  const customerId = c && c.billing && c.billing.customerId;
  if (!customerId) return { others: [], inherited: false, otherBilling: false };
  const rows = await AlarmContract.find({ 'billing.customerId': customerId, _id: { $ne: c._id } })
    .select('_id number status isCurrent purchasers billing.subscriptionId createdAt')
    .lean();
  const others = rows.filter((x) => !sameSigners(x.purchasers, c.purchasers));
  const mine = c.createdAt ? new Date(c.createdAt).getTime() : NaN;
  return {
    others,
    inherited: others.some((x) => x.createdAt && new Date(x.createdAt).getTime() < mine),
    otherBilling: others.some((x) => Boolean(x.billing && x.billing.subscriptionId)),
  };
}

/**
 * A restart draft being deleted hands its payment rows back to the agreement
 * it replaced (R1-06). Before this release the customer fallback could
 * attach a one-off invoice of the shared customer to the draft; deleting the
 * draft would orphan it. The previous agreement owns that customer, so the
 * rows (and their totals) go back to it, with a line in its history.
 * @param {object} draft the deleted draft (lean: _id, number, regeneratedFrom)
 * @param {{user?: string}} [opts]
 * @returns {Promise<number>} rows moved
 */
async function movePaymentsToReplaced(draft, { user = '' } = {}) {
  const from = draft && draft._id;
  const to = draft && draft.regeneratedFrom;
  if (!from || !to) return 0;
  const rows = await ContractPayment.find({ contract: from }).select('_id stripeInvoiceId').lean();
  if (!rows.length) return 0;
  await ContractPayment.updateMany({ contract: from }, { $set: { contract: to } });
  await recomputeBillingAggregates(to);
  await logContractEvent({
    contract: { _id: to, lot: draft.lot || null, project: draft.project || null },
    type: 'admin_action',
    actor: 'user',
    actorName: user,
    message: `${rows.length} payment record${rows.length === 1 ? '' : 's'} moved back from the deleted draft ${draft.number || ''}`.trim(),
    meta: { kind: 'payments_moved', from: String(from), invoiceIds: rows.map((r) => r.stripeInvoiceId).filter(Boolean) },
  });
  return rows.length;
}

// ---------------------------------------------------------------------------
// Status bookkeeping
// ---------------------------------------------------------------------------

// Recompute the derived status after a billing write and log what changed:
// 'activated' the first time a contract goes active (mirrored to the lot),
// 'canceled' (mirrored; plus the homeowner email) when it ends, otherwise a
// plain 'subscription_status'. refreshStatus is a compare-and-set, so only
// one concurrent writer sees `changed` and logs.
//
// The cancel email (§3.4) goes out here only when nobody else owns it: the
// staff cancel and the portal "cancel today" hold it with
// cancel.emailPending (sent once the refund is known), and a confirmation
// already sent (cancel.notified, e.g. a period-end cancel confirmed when it
// was requested) is not repeated when the subscription finally ends. It is
// sent whenever the agreement was signed, so dunning and every other path
// still tell the client.
async function afterBillingWrite(contractId, { actor = 'stripe', actorName = '' } = {}) {
  const r = await AlarmContract.refreshStatus(contractId);
  if (!r.changed) return r;
  const c = await AlarmContract.findById(contractId).lean();
  if (!c) return r;
  const base = { contract: c, actor, actorName, fromStatus: r.from, toStatus: r.to };
  if (r.to === 'active' && !(await ContractEvent.exists({ contract: c._id, type: 'activated' }))) {
    await logContractEvent({ ...base, type: 'activated', message: 'Monitoring active: first payment received' });
    fireActivated(c._id, { actor, actorName });
    return r;
  }
  if (r.to === 'canceled') {
    const expired = c.billing.status === 'incomplete_expired';
    const why = expired ? 'the first payment never completed' : c.cancelReason || '';
    await logContractEvent({ ...base, type: 'canceled', message: `Monitoring cancelled${why ? ` (${why})` : ''}` });
    // An expired first checkout is a payment that never went through, not a
    // cancellation anybody asked for: no cancel email (staff follow up).
    const k = c.cancel || {};
    if (!expired && !k.emailPending && !k.notified) await sendCancelEmail(c._id, { actor, actorName });
    return r;
  }
  await logContractEvent({ ...base, type: 'subscription_status', message: `Billing status ${r.from} → ${r.to}` });
  return r;
}

// Write a (freshly retrieved) subscription onto the contract. Only adopts the
// subscription when the contract has none yet or already has this one — a
// different subscription is the double-subscription case, handled by the
// checkout.session.completed guard. Returns { changed: string[] } (field names
// that differed) or { skipped }.
async function syncSubscription(contract, sub, { actor = 'stripe', actorName = '' } = {}) {
  const linked = contract.billing && contract.billing.subscriptionId;
  if (linked && linked !== sub.id) return { skipped: 'other_subscription', changed: [] };
  const fields = subscriptionFields(sub);
  if (!fields.status) {
    console.warn(`[stripe] unknown subscription status "${sub.status}" on ${sub.id}; mirror left alone`);
    delete fields.status;
  }
  const before = contract.billing || {};
  const changed = Object.keys(fields).filter((k) =>
    fields[k] instanceof Date || before[k] instanceof Date ? !sameTime(fields[k], before[k]) : (before[k] ?? null) !== (fields[k] ?? null)
  );
  if (!linked) changed.push('subscriptionId');
  const $set = { 'billing.subscriptionId': sub.id };
  for (const [k, v] of Object.entries(fields)) $set[`billing.${k}`] = v;
  const customerId = idOf(sub.customer);
  if (customerId && !before.customerId) $set['billing.customerId'] = customerId;
  // Once a subscription exists the checkout session is history.
  if (fields.status && fields.status !== 'checkout_open') $set['billing.checkoutExpiresAt'] = null;
  // Stale-read guard (see READ_AT). Objects that didn't come through
  // retrieveSubscription (tests, fixtures) carry no read time and skip it.
  const readAt = readAtOf(sub);
  const fresher = readAt ? notNewerThan('billing.subscriptionReadAt', readAt) : {};
  if (readAt && before.subscriptionReadAt && new Date(before.subscriptionReadAt).getTime() > readAt.getTime()) {
    return { skipped: 'stale_read', changed: [] };
  }
  if (!changed.length) {
    // Nothing to write, but still record that state as of `readAt` is known,
    // so an older read finishing after this one can't overwrite it.
    if (readAt) await AlarmContract.updateOne({ _id: contract._id, ...fresher }, { $set: { 'billing.subscriptionReadAt': readAt } });
    return { changed };
  }
  if (readAt) $set['billing.subscriptionReadAt'] = readAt;
  const r = await AlarmContract.updateOne(
    { _id: contract._id, 'billing.subscriptionId': { $in: [null, sub.id] }, ...fresher },
    { $set }
  );
  if (!r.matchedCount) {
    const now = await AlarmContract.findById(contract._id).select('billing.subscriptionId').lean();
    const other = now && now.billing && now.billing.subscriptionId && now.billing.subscriptionId !== sub.id;
    return { skipped: other ? 'other_subscription' : 'stale_read', changed: [] };
  }
  await afterBillingWrite(contract._id, { actor, actorName });
  return { changed };
}

async function retrieveSubscription(s, subId) {
  const at = new Date();
  return stampRead(await s.subscriptions.retrieve(subId, { expand: SUBSCRIPTION_EXPAND }), at);
}

// ---------------------------------------------------------------------------
// Checkout / Billing Portal / cancel
// ---------------------------------------------------------------------------

// Find-or-create the contract's one Stripe customer. The idempotency key makes
// a double click (or a retry after a timeout) return the same customer, and
// the compare-and-set keeps whichever id landed first. Customer params come
// from the contract only (not the clicking portal user) so a retry with the
// same key always sends identical params.
async function ensureCustomer(s, c) {
  const stored = (c.billing && c.billing.customerId) || '';
  if (stored) {
    // Kept from the previous agreement (§3.6): only for the same household.
    const { others, inherited } = await customerShare(c);
    if (!inherited) return stored;
    // Another household's customer: give this agreement its own (below) and
    // drop the inherited id, so Checkout and the Billing Portal never open
    // the other household's invoices or card.
    const r = await AlarmContract.updateOne(
      { _id: c._id, 'billing.customerId': stored, 'billing.subscriptionId': { $in: [null, ''] } },
      { $set: { 'billing.customerId': '' } }
    );
    if (!r.modifiedCount) throw contractError('invalid_state', 'Payment was just set up for this agreement; reload and try again');
    await logContractEvent({
      contract: c,
      type: 'admin_action',
      message: `The Stripe customer of ${others.map((x) => x.number).filter(Boolean).join(', ') || 'another agreement'} belongs to other signers; this agreement gets its own`,
      meta: { kind: 'customer_not_shared', previousCustomerId: stored },
    });
    c = { ...c, billing: { ...(c.billing || {}), customerId: '' } };
  }
  const people = (c.purchasers || []).filter((p) => p.name || p.email);
  const primary = people.find((p) => p.email) || people[0] || {};
  const params = {
    name: people.map((p) => p.name).filter(Boolean).join(' & ') || primary.email || c.number,
    email: primary.email || undefined,
    phone: primary.phone || undefined,
    // "GA-2026-00042 · Lot 12, Maple Grove" or "… · 14 King St W, Toronto"
    // (custom clients have no lot; clientLabel prints either).
    description: [c.number, propertyLabel(c)].filter(Boolean).join(' · '),
    metadata: { contractId: String(c._id), contractNumber: c.number, lotId: idStr(c.lot), projectId: idStr(c.project) },
  };
  // A replaced inherited customer needs a key of its own: `cust-<id>` may
  // already have been spent on nothing (the id was inherited, not created).
  let opts = { idempotencyKey: `cust-${c._id}${stored ? '-own' : ''}` };
  // Dev only: a test clock per customer lets Settings-free renewals be
  // simulated (STRIPE_TEST_CLOCKS=1, test keys). Clock creation can't share
  // the idempotency key, so the compare-and-set below is the guard.
  if (env.stripe.testClocks && env.stripe.mode === 'test') {
    const clock = await s.testHelpers.testClocks.create({ frozen_time: Math.floor(Date.now() / 1000), name: c.number });
    params.test_clock = clock.id;
    opts = {};
  }
  const customer = await s.customers.create(params, opts);
  const r = await AlarmContract.updateOne(
    { _id: c._id, 'billing.customerId': { $in: ['', null] } },
    { $set: { 'billing.customerId': customer.id } }
  );
  if (r.modifiedCount) return customer.id;
  const fresh = await AlarmContract.findById(c._id).select('billing.customerId').lean();
  return (fresh && fresh.billing.customerId) || customer.id;
}

/**
 * Create (or reuse, if > 5 min left) a hosted Checkout Session.
 * mode:'subscription', customer (created with idempotencyKey `cust-${id}`),
 * line_items [{price, quantity:1, tax_rates:[taxRateId]}] — price from the
 * server-side contract.package only — client_reference_id + metadata
 * contractId, subscription_data.metadata, expires_at now+1h,
 * success_url `${appUrl}/portal/pay?contract=:id&checkout=success&session_id={CHECKOUT_SESSION_ID}`,
 * cancel_url `…&checkout=cancel`. Sets billing.status 'checkout_open'.
 * @param {object} contract  AlarmContract doc
 * @param {object} portalUser PortalUser doc (must be linked to the contract)
 * @returns {Promise<{url: string, sessionId: string, reused: boolean}>}
 * @throws not_configured | invalid_state | package_missing | already_subscribed | stripe_catalog_mismatch | no_portal_user
 */
async function createCheckoutForContract(contract, portalUser) {
  const s = requireStripe();
  if (!env.stripe.billable) throw contractError('not_configured', 'Online payment is not set up yet (STRIPE_TAX_RATE_ID missing)');
  const c = await loadContract(contract);
  const b = c.billing || {};
  // Checked before the generic guard so a live subscription gets the specific code.
  if (b.subscriptionId && LIVE_BILLING_STATUSES.includes(b.status)) {
    throw contractError('already_subscribed', 'Monthly payments are already set up for this agreement');
  }
  assertCan('checkout', c); // invalid_state | package_missing
  // A signed plan: a catalog key, a row of the frozen price table, or an
  // offered (custom) plan. Anything outside the catalog can only be charged
  // at the signed amount, so it needs a whole-cent price on the contract.
  if (!hasSignedPackage(c)) throw contractError('package_missing', 'The monitoring package must be set before payment');
  if (!getPackage(c.package) && !signedUnitCents(c)) {
    throw contractError('package_missing', 'The signed monthly price of this plan is missing; set the plan again before payment');
  }
  const linked = portalUser && (portalUser.contracts || []).some((id) => idStr(id) === String(c._id));
  if (!linked) throw contractError('no_portal_user', 'This account is not linked to the agreement');

  // Reuse the open session (two tabs, a back button) instead of minting another.
  if (b.status === 'checkout_open' && b.checkoutSessionId && b.checkoutExpiresAt &&
      new Date(b.checkoutExpiresAt).getTime() - Date.now() > SESSION_REUSE_MARGIN_MS) {
    const existing = await s.checkout.sessions.retrieve(b.checkoutSessionId).catch(() => null);
    if (existing && existing.status === 'open' && existing.url) {
      return { url: existing.url, sessionId: existing.id, reused: true };
    }
    if (existing && existing.status === 'complete') {
      // Paid but the webhook hasn't landed yet: link it now and refuse a second one.
      await linkCompletedSession(s, c, existing, { actor: 'homeowner' });
      throw contractError('already_subscribed', 'Monthly payments are already set up for this agreement');
    }
  }

  // Only what THIS checkout uses is checked (§2.3): the tax rate always, the
  // plan's catalog price only when it charges that price id. An unsynced or
  // disabled plan never blocks another plan's checkout.
  const { taxRateId } = await requireTaxRate();
  // The configured package + tax versus the signed snapshot — see
  // checkoutPriceMode (a key outside the catalog has no unitCents here).
  const catalog = catalogFor(c.package);
  let mode;
  try {
    mode = checkoutPriceMode(c, catalog);
  } catch (err) {
    if (err && err.code === 'invalid_state' && err.taxChanged) await alertTaxChanged(c, err.taxChanged);
    throw err;
  }
  let priceId = '';
  if (mode === 'snapshot') {
    catalog.productId = await snapshotProductId(s, c);
    await noteSnapshotPricing(c, catalog);
  } else {
    ({ priceId } = await requirePrice(c.package));
  }
  const customerId = await ensureCustomer(s, c);
  const nowMs = Date.now();
  const params = buildCheckoutSessionParams({ contract: c, customerId, priceId, taxRateId, nowMs, catalog });
  // Same minute + same params → Stripe returns the same session (double click).
  const session = await s.checkout.sessions.create(params, {
    idempotencyKey: `checkout-${c._id}-${Math.floor(nowMs / 60000)}`,
  });
  const expiresAt = new Date(session.expires_at * 1000);
  await AlarmContract.updateOne(
    { _id: c._id, 'billing.status': { $in: ['none', 'checkout_open'] } },
    { $set: { 'billing.status': 'checkout_open', 'billing.checkoutSessionId': session.id, 'billing.checkoutExpiresAt': expiresAt } }
  );
  await afterBillingWrite(c._id, { actor: 'homeowner', actorName: portalUser.email || '' });
  await logContractEvent({
    contract: c,
    type: 'checkout_started',
    actor: 'homeowner',
    actorName: portalUser.email || '',
    message: `Checkout opened for ${labelsFor(c).packageLabel || c.package}`,
    meta: { sessionId: session.id, pricedFrom: mode },
  });
  return { url: session.url, sessionId: session.id, reused: false };
}

// The signed monthly price in whole cents (> 0), or 0 when the contract has
// none (legacy contracts signed before the snapshot existed).
function signedUnitCents(c) {
  const v = c && c.pricing && c.pricing.unitCents;
  const n = Number(v);
  return v != null && v !== '' && Number.isInteger(n) && n > 0 ? n : 0;
}

// The Stripe product an inline (snapshot) price hangs off. A catalog plan
// keeps its own product so the subscription still reads as that plan in
// Stripe (one extra call when the listed price did not carry it); a custom
// plan, a plan no longer configured, or a catalog plan whose price does not
// resolve uses the shared custom-plan product (§2.3).
async function snapshotProductId(s, c) {
  if (getPackage(c.package)) {
    const price = await catalogPriceFor(c.package);
    if (price && price.active !== false) {
      let product = idOf(price.product);
      if (!product) {
        const full = await s.prices.retrieve(price.id).catch(() => null);
        product = idOf(full && full.product);
      }
      if (product) return product;
    }
  }
  return ensureCustomProduct();
}

// The configured side of the snapshot comparison for one package (today's
// unit price and tax). unitCents is undefined for a key the catalog does not
// have (custom plan, removed plan): checkoutPriceMode then prices it from the
// snapshot.
function catalogFor(pkgKey) {
  const pkg = getPackage(pkgKey) || {};
  const tax = getTax();
  return { unitCents: pkg.unitCents, taxBps: tax.taxBps, taxLabel: tax.taxLabel, currency: getCurrency(), productId: '' };
}

// Once per (contract, new rate): history line + admin alert email. Staff
// must either re-paper the agreement or put the tax setting back.
async function alertTaxChanged(c, { from, to }) {
  const meta = { kind: 'tax_changed', fromTaxBps: from, toTaxBps: to };
  if (await ContractEvent.exists({ contract: c._id, type: 'alert', 'meta.kind': 'tax_changed', 'meta.toTaxBps': to })) return;
  const line = `the agreement states ${formatTaxRate(from)} ${labelsFor(c).taxLabel}, the tax setting is now ${formatTaxRate(to)} ${getTax().taxLabel}`;
  await logContractEvent({
    contract: c,
    type: 'alert',
    actor: 'system',
    message: `Checkout refused: the tax rate changed since this agreement was signed (${line}). Update the agreement or the tax setting before taking payment.`,
    meta,
  });
  try {
    await emails().sendAdminAlert({
      contract: c,
      alertKind: 'tax_changed',
      title: `${c.number}: payment blocked, the tax rate changed since signing`,
      lines: [
        `The homeowner tried to set up payment, but ${line}.`,
        'Stripe cannot charge a tax rate the signed agreement does not state. Either regenerate and re-sign the agreement at the new rate, or restore the previous rate under Alarm Monitoring → Settings → Packages & pricing.',
      ],
    });
  } catch (err) {
    console.warn('[contracts] tax-change alert email failed', String(c._id), err.message);
  }
}

// Once per (contract, catalog price): a history line saying why the Stripe
// subscription carries an inline price instead of the catalog one.
async function noteSnapshotPricing(c, catalog) {
  const signed = Number(c.pricing && c.pricing.unitCents);
  // A plan outside the catalog has no catalog price to compare with (null).
  const catalogUnitCents = catalog.unitCents == null ? null : catalog.unitCents;
  const filter = { contract: c._id, type: 'note', 'meta.kind': 'snapshot_price', 'meta.catalogUnitCents': catalogUnitCents };
  if (await ContractEvent.exists(filter)) return;
  const label = labelsFor(c).packageLabel;
  await logContractEvent({
    contract: c,
    type: 'note',
    actor: 'system',
    message:
      catalogUnitCents == null
        ? `Checkout priced at the signed ${fmtCad(signed)}/month for ${label} (a plan made for this client)`
        : `Checkout priced at the signed ${fmtCad(signed)}/month; the ${label} package is ${fmtCad(catalogUnitCents)}/month in Settings today`,
    meta: { kind: 'snapshot_price', signedUnitCents: signed, catalogUnitCents },
  });
}

// The Billing Portal configuration every session is pinned to. Relying on the
// account's DEFAULT configuration would make "homeowners can't cancel or
// switch plans" a dashboard checkbox someone can untick; this one is created
// by code with cancel and plan switching off, found again by its metadata
// marker, and cached per process (per Stripe key).
const PORTAL_CONFIG_MARKER = 'genius_alarm_portal_v1';
let portalConfigCache = { key: '', id: '' };

async function lockedPortalConfigurationId(s) {
  const key = env.stripe.secretKey || '';
  if (portalConfigCache.id && portalConfigCache.key === key) return portalConfigCache.id;
  let id = '';
  const existing = await s.billingPortal.configurations.list({ active: true, limit: 100 });
  for (const cfg of (existing && existing.data) || []) {
    const f = cfg.features || {};
    const locked = cfg.metadata && cfg.metadata.app === PORTAL_CONFIG_MARKER
      && !(f.subscription_cancel && f.subscription_cancel.enabled)
      && !(f.subscription_update && f.subscription_update.enabled);
    if (locked) {
      id = cfg.id;
      break;
    }
  }
  if (!id) {
    const cfg = await s.billingPortal.configurations.create({
      name: 'Genius alarm monitoring (card updates only)',
      metadata: { app: PORTAL_CONFIG_MARKER },
      features: {
        payment_method_update: { enabled: true },
        invoice_history: { enabled: true },
        customer_update: { enabled: false },
        subscription_cancel: { enabled: false },
        subscription_update: { enabled: false },
      },
    });
    id = cfg.id;
  }
  portalConfigCache = { key, id };
  return id;
}

/**
 * Stripe Billing Portal session (update card, view invoices). Always pinned to
 * the code-defined configuration above, never the account default.
 * @param {object} contract
 * @param {{returnUrl?: string}} [opts] default `${appUrl}/portal`
 * @returns {Promise<{url: string}>}
 * @throws not_configured | no_customer
 */
async function createBillingPortalSession(contract, { returnUrl } = {}) {
  const s = requireStripe();
  const c = await loadContract(contract);
  if (!c.billing || !c.billing.customerId) throw contractError('no_customer', 'Payment has not been set up for this agreement yet');
  // Signed or ended agreements only: a restart draft carries a customer id
  // it does not own yet (§3.6).
  assertCan('billing_portal', c);
  // A customer another household owns (this agreement only carries its id),
  // or one another household is billed on: the portal would show their
  // invoices and card (§3.6).
  const share = await customerShare(c);
  if (share.inherited || share.otherBilling) {
    throw contractError('invalid_state', 'Card and invoice details for this agreement are not available online. Please call us.');
  }
  const configuration = await lockedPortalConfigurationId(s);
  const session = await s.billingPortal.sessions.create({
    customer: c.billing.customerId,
    configuration,
    return_url: returnUrl || `${env.appUrl}/portal`,
  });
  return { url: session.url };
}

// ---------------------------------------------------------------------------
// Cancel, refunds, the one cancel email (docs/clients-portal-design.md §3)
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;
const CANCEL_NOTE_MAX = 500;
const toDate = (v) => {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};
const timeOf = (v) => (toDate(v) ? toDate(v).getTime() : 0);

// A cancel the client asked for from the portal that staff have not
// finished yet (§3.5), or null.
function pendingCancelRequest(c) {
  const r = (c && c.cancelRequest) || {};
  return r.requestedAt && !r.handledAt ? r : null;
}

// Expire an open Checkout session so it cannot complete after the contract
// is closed. Already expired is fine; already COMPLETE means the homeowner
// just paid and the webhook is on its way, so it is not closed under them.
async function expireOpenCheckout(c) {
  const sessionId = c.billing && c.billing.status === 'checkout_open' ? c.billing.checkoutSessionId : '';
  if (!sessionId) return;
  const s = requireStripe();
  try {
    await s.checkout.sessions.expire(sessionId);
  } catch (err) {
    const session = await s.checkout.sessions.retrieve(sessionId).catch(() => null);
    if (session && session.status === 'complete') {
      throw contractError('invalid_state', 'The homeowner just completed payment. Sync with Stripe, then cancel the subscription if needed.');
    }
    if (!session || session.status !== 'expired') throw err;
  }
}

// Close a contract with no Stripe subscription (payment never set up):
// expire the open Checkout, then billing → canceled. `extra` is $set with it
// (the cancel record / reason), in one write.
async function closeWithoutSubscription(c, { user = '', actor = 'user', extra = {} } = {}) {
  if (c.billing && c.billing.subscriptionId) throw contractError('invalid_state', 'This contract has a Stripe subscription; cancel it instead');
  await expireOpenCheckout(c);
  const now = new Date();
  const r = await AlarmContract.updateOne(
    { _id: c._id, 'billing.subscriptionId': { $in: [null, ''] } },
    {
      $set: {
        'billing.status': 'canceled',
        'billing.canceledAt': now,
        'billing.endedAt': now,
        'billing.checkoutExpiresAt': null,
        ...extra,
      },
    }
  );
  if (!r.matchedCount) throw contractError('invalid_state', 'Payment was just set up for this contract; reload and try again');
  await afterBillingWrite(c._id, { actor, actorName: user });
}

/**
 * Staff close a signed contract whose payment was never set up (no Stripe
 * subscription): expire an open Checkout session so it can't complete
 * afterwards, then mark billing canceled. The agreement was signed, so the
 * client gets the cancel email (§3.4). Works without Stripe configured when
 * no session is open. The staff Cancel dialog goes through cancelContract.
 * @param {object} contract
 * @param {{reason?: string, user?: string}} [opts]
 * @returns {Promise<object>} updated contract (lean)
 * @throws invalid_state (a subscription exists / payment just completed) | not_configured
 */
async function cancelWithoutSubscription(contract, { reason = '', user = '' } = {}) {
  const c = await loadContract(contract);
  assertCan('cancel', c);
  await closeWithoutSubscription(c, { user, extra: { canceledBy: user || '', cancelReason: String(reason || '').slice(0, CANCEL_NOTE_MAX) } });
  return AlarmContract.findById(c._id).lean();
}

// subscriptions.cancel (no proration, no final invoice), tolerating a
// subscription that already ended (a double click, the portal got there
// first).
async function cancelStripeSubscription(s, subId, details = {}) {
  try {
    await s.subscriptions.cancel(subId, { prorate: false, invoice_now: false, ...details });
  } catch (err) {
    const sub = await s.subscriptions.retrieve(subId).catch(() => null);
    if (!sub || !['canceled', 'incomplete_expired'].includes(sub.status)) throw err;
  }
}

/**
 * Staff cancel through Stripe (kept for scripts and tests; the Cancel dialog
 * goes through cancelContract). atPeriodEnd (default) sets
 * cancel_at_period_end; otherwise cancels now. Syncs the subscription
 * immediately, logs 'canceled', and the status change sends the 'canceled'
 * email when it actually ends.
 * @param {object} contract
 * @param {{atPeriodEnd?: boolean, reason?: string, user?: string}} [opts]
 * @returns {Promise<object>} updated contract (lean)
 * @throws not_configured | invalid_state
 */
async function cancelSubscription(contract, { atPeriodEnd = true, reason = '', user = '' } = {}) {
  const s = requireStripe();
  const c = await loadContract(contract);
  assertCan('cancel', c);
  const subId = c.billing && c.billing.subscriptionId;
  if (!subId) throw contractError('invalid_state', 'This contract has no Stripe subscription to cancel');
  const comment = String(reason || '').slice(0, CANCEL_NOTE_MAX);
  // Recorded first so the status-change log / email below can quote it.
  await AlarmContract.updateOne({ _id: c._id }, { $set: { canceledBy: user || '', cancelReason: comment } });
  const details = comment ? { cancellation_details: { comment } } : {};
  if (atPeriodEnd) {
    await s.subscriptions.update(subId, { cancel_at_period_end: true, ...details });
  } else {
    await s.subscriptions.cancel(subId, { prorate: false, invoice_now: false, ...details });
  }
  const sub = await retrieveSubscription(s, subId);
  const fresh = await loadContract(c._id);
  await syncSubscription(fresh, sub, { actor: 'user', actorName: user });
  if (atPeriodEnd) {
    const ends = getPeriodEnd(sub);
    await logContractEvent({
      contract: c,
      type: 'admin_action',
      actor: 'user',
      actorName: user,
      message: `Cancellation scheduled for the end of the period${ends ? ` (${ends.toISOString().slice(0, 10)})` : ''}${comment ? `: ${comment}` : ''}`,
    });
  }
  return AlarmContract.findById(c._id).lean();
}

// A monitoring payment: an invoice of the contract's subscription. A one-off
// invoice on the same customer (a false-alarm fee: no subscription, billed
// 'manual' or from invoice items) is separate (§3.1): never "the last
// payment", no unused days, refunded only when staff add it.
function isMonitoringRow(p) {
  if (!p) return false;
  if (p.stripeSubscriptionId) return true;
  const reason = String(p.billingReason || '');
  return !reason || reason.startsWith('subscription');
}

// What this contract's cancel already refunded on one invoice
// (ContractPayment.cancelRefunds, written as each refund is made). A failed
// refund gave nothing back.
function refundedByCancel(p) {
  return (Array.isArray(p && p.cancelRefunds) ? p.cancelRefunds : [])
    .filter((r) => r && r.status !== 'failed')
    .reduce((n, r) => n + Math.max(0, Number(r.cents) || 0), 0);
}

// When an invoice was raised: a charge "after the notice" is one raised
// after it.
const raisedAt = (p) => timeOf(p.invoiceCreatedAt) || timeOf(p.periodStart) || timeOf(p.paidAt);

// Paid invoices a cancel can still refund something of, newest first:
// monitoring payments, or with { monitoring: false } the one-off ones.
//   paid     what was paid
//   byCancel refunded by this cancel already (an earlier, interrupted run)
//   avail    paid − refunds made elsewhere (dashboard, dispute): the most a
//            cancel can refund on it in all
//   net      avail − byCancel: what is still refundable now
// The webhook may not have counted this cancel's own refunds yet, so the
// refunds made elsewhere are the refunded amount beyond byCancel.
function paidRows(payments, { monitoring = true } = {}) {
  return (Array.isArray(payments) ? payments : [])
    .filter((p) => p && p.status === 'paid' && p.stripeInvoiceId && isMonitoringRow(p) === monitoring)
    .map((p) => {
      const paid = Math.max(0, Number(p.amountPaidCents) || 0);
      const refunded = Math.min(Math.max(0, Number(p.amountRefundedCents) || 0), paid);
      const byCancel = Math.min(refundedByCancel(p), paid);
      const avail = paid - Math.max(0, refunded - byCancel);
      return {
        row: p,
        invoiceId: p.stripeInvoiceId,
        paid,
        byCancel,
        avail,
        net: Math.max(0, avail - byCancel),
        at: timeOf(p.paidAt) || timeOf(p.invoiceCreatedAt) || timeOf(p.periodStart),
        raised: raisedAt(p),
      };
    })
    .filter((p) => p.avail > 0)
    .sort((a, b) => b.at - a.at);
}

// The unused part of one paid invoice (§3.1): round(amountPaid × max(0,
// end − at) / (end − start)) over the subscription line's period (the
// ContractPayment period, not invoice.period_*), never more than a cancel
// can refund on it. `at` = when the service ends: now, or when it ended for
// a cancel being finished. daysLeft is the same fraction in whole days
// (rounded), so "about N of M days" matches the amount.
function unusedPart(p, at) {
  const start = timeOf(p.row.periodStart);
  const end = timeOf(p.row.periodEnd);
  if (!start || !end || end <= start) return { cents: 0, daysLeft: 0, totalDays: 0, periodStart: null, periodEnd: null };
  const left = Math.min(Math.max(0, end - at.getTime()), end - start);
  return {
    cents: Math.min(p.avail, Math.round((p.paid * left) / (end - start))),
    daysLeft: Math.round(left / DAY_MS),
    totalDays: Math.round((end - start) / DAY_MS),
    periodStart: new Date(start),
    periodEnd: new Date(end),
  };
}

// Charges raised after the client's notice are refunded whatever the kind
// (§3.5: nothing is charged after the notice). An invoice already due at the
// notice and paid later (an overdue one) is a debt for service before it:
// listed (late), never refunded automatically.
function afterNoticeSplit(rows, noticeAt) {
  const notice = timeOf(noticeAt);
  if (!notice) return { after: [], late: [] };
  return {
    after: rows.filter((p) => p.raised > notice),
    late: rows.filter((p) => p.raised <= notice && p.at > notice),
  };
}

const invoiceView = (p) => ({
  invoiceId: p.invoiceId,
  number: p.row.number || '',
  cents: p.avail,
  more: p.net,
  paidAt: toDate(p.row.paidAt),
  periodStart: toDate(p.row.periodStart),
  periodEnd: toDate(p.row.periodEnd),
});

/**
 * Pure: what each refund kind would pay for a contract's payments (§3.2).
 * Monitoring payments only; one-off invoices are listed in otherPayments.
 * Each kind gives the TOTAL this cancel refunds with it (cents) and what is
 * still to refund now (more). They differ only when an earlier, interrupted
 * run of the same cancel already refunded something (alreadyRefunded), which
 * is never refunded twice; last_payment / unused_days then mean the invoice
 * that run chose.
 * @param {Array<object>} payments ContractPayment rows (lean)
 * @param {{now?: Date, noticeAt?: Date|null, endAt?: Date|null}} [opts]
 *   noticeAt = the client's notice: charges raised after it are listed in
 *   afterNotice (always refunded in full) and left out of the kinds;
 *   endAt = when the service ended (a cancel being finished), for the unused
 *   days; default now
 * @returns {{none: object, last_payment: object, unused_days: object, all_payments: object,
 *   afterNotice: object, paidLate: object, otherPayments: object, alreadyRefunded: {cents: number, invoiceIds: string[]}}}
 */
function refundOptions(payments, { now = new Date(), noticeAt = null, endAt = null } = {}) {
  const all = paidRows(payments);
  const { after, late } = afterNoticeSplit(all, noticeAt);
  const rows = all.filter((p) => !after.includes(p));
  const target = rows.find((p) => p.byCancel > 0) || rows[0] || null;
  const at = toDate(endAt) || now;
  const unused = target ? unusedPart(target, at) : unusedPart({ row: {}, paid: 0, avail: 0 }, at);
  const other = paidRows(payments, { monitoring: false });
  const sum = (list, k) => list.reduce((n, p) => n + p[k], 0);
  const refundedRows = [...all, ...other].filter((p) => p.byCancel > 0);
  return {
    none: { cents: 0, more: 0 },
    last_payment: target
      ? { cents: target.avail, more: target.net, invoiceId: target.invoiceId, number: target.row.number || '', paidAt: toDate(target.row.paidAt) }
      : { cents: 0, more: 0, invoiceId: '', number: '', paidAt: null },
    unused_days: {
      cents: unused.cents,
      more: target ? Math.max(0, unused.cents - target.byCancel) : 0,
      invoiceId: target ? target.invoiceId : '',
      daysLeft: unused.daysLeft,
      totalDays: unused.totalDays,
      periodStart: unused.periodStart,
      periodEnd: unused.periodEnd,
    },
    all_payments: { cents: sum(rows, 'avail'), more: sum(rows, 'net'), count: rows.length },
    afterNotice: { cents: sum(after, 'avail'), more: sum(after, 'net'), invoiceIds: after.map((p) => p.invoiceId), payments: after.map(invoiceView) },
    paidLate: { cents: sum(late, 'avail'), invoiceIds: late.map((p) => p.invoiceId), payments: late.map(invoiceView) },
    otherPayments: { cents: sum(other, 'avail'), more: sum(other, 'net'), count: other.length, payments: other.map(invoiceView) },
    alreadyRefunded: { cents: sum(refundedRows, 'byCancel'), invoiceIds: refundedRows.map((p) => p.invoiceId) },
  };
}

/**
 * Pure: the refunds to issue now, one per invoice, net of what this cancel
 * already refunded: none → [], last_payment → the latest monitoring invoice
 * in full (or the one an earlier run of this cancel chose), unused_days →
 * its unused part, all_payments → every monitoring invoice. A monitoring
 * charge raised after the client's notice (noticeAt) is refunded in full
 * whatever the kind, on every finish. One-off invoices only with
 * includeOther. keepCents (s. 83 compensation) is kept from the newest
 * refunds first.
 * @param {Array<object>} payments ContractPayment rows
 * @param {string} kind none | last_payment | unused_days | all_payments
 * @param {{now?: Date, keepCents?: number, noticeAt?: Date|null, endAt?: Date|null, includeOther?: boolean}} [opts]
 * @returns {Array<{invoiceId: string, cents: number, afterNotice?: boolean, other?: boolean}>}
 */
function planRefunds(payments, kind, { now = new Date(), keepCents = 0, noticeAt = null, endAt = null, includeOther = false } = {}) {
  const all = paidRows(payments);
  const { after } = afterNoticeSplit(all, noticeAt);
  const rest = all.filter((p) => !after.includes(p));
  const plan = after.map((p) => ({ invoiceId: p.invoiceId, cents: p.net, afterNotice: true }));
  const target = rest.find((p) => p.byCancel > 0) || rest[0];
  if (kind === 'all_payments') plan.push(...rest.map((p) => ({ invoiceId: p.invoiceId, cents: p.net })));
  else if (kind === 'last_payment' && target) plan.push({ invoiceId: target.invoiceId, cents: target.net });
  else if (kind === 'unused_days' && target) {
    plan.push({ invoiceId: target.invoiceId, cents: Math.max(0, unusedPart(target, toDate(endAt) || now).cents - target.byCancel) });
  }
  if (includeOther) plan.push(...paidRows(payments, { monitoring: false }).map((p) => ({ invoiceId: p.invoiceId, cents: p.net, other: true })));
  let keep = Math.max(0, Math.round(Number(keepCents) || 0));
  for (const p of plan) {
    if (!keep) break;
    const k = Math.min(keep, p.cents);
    p.cents -= k;
    keep -= k;
  }
  return plan.filter((p) => p.cents > 0);
}

// When an unpaid invoice's service period starts: its subscription line's
// period (a row's periodStart), else when it was raised.
const serviceStartOf = (p) => timeOf(p.periodStart) || raisedAt(p);

/**
 * Pure: the monitoring invoices still unpaid (open or uncollectible). An
 * invoice whose service period started before the notice is ARREARS (owed
 * for service given): never voided without staff saying so. One for a period
 * starting at or after the notice is for service the client asked not to get.
 * @param {Array<object>} payments ContractPayment rows
 * @param {{noticeAt?: Date|null, now?: Date}} [opts]
 * @returns {{cents: number, count: number, arrearsCents: number, nextAttemptAt: Date|null,
 *   invoices: Array<{invoiceId: string, number: string, cents: number, periodStart: Date|null, periodEnd: Date|null, nextAttemptAt: Date|null, arrears: boolean}>}}
 */
function openInvoicesOf(payments, { noticeAt = null, now = new Date() } = {}) {
  const notice = timeOf(noticeAt) || now.getTime();
  const invoices = (Array.isArray(payments) ? payments : [])
    .filter((p) => p && p.stripeInvoiceId && ['open', 'uncollectible'].includes(p.status) && isMonitoringRow(p))
    .map((p) => ({
      invoiceId: p.stripeInvoiceId,
      number: p.number || '',
      cents: Math.max(0, Number(p.amountRemainingCents) || Number(p.amountDueCents) || 0),
      periodStart: toDate(p.periodStart),
      periodEnd: toDate(p.periodEnd),
      nextAttemptAt: p.status === 'open' ? toDate(p.nextPaymentAttempt) : null,
      arrears: serviceStartOf(p) < notice,
    }))
    .filter((x) => x.cents > 0)
    .sort((a, b) => timeOf(a.periodStart) - timeOf(b.periodStart));
  const next = invoices.map((x) => timeOf(x.nextAttemptAt)).filter((t) => t > now.getTime()).sort((a, b) => a - b)[0];
  return {
    cents: invoices.reduce((n, x) => n + x.cents, 0),
    count: invoices.length,
    arrearsCents: invoices.filter((x) => x.arrears).reduce((n, x) => n + x.cents, 0),
    nextAttemptAt: next ? new Date(next) : null,
    invoices,
  };
}

/** Pure: the end of the last paid monitoring period (what the client paid up to), or null. */
function paidThroughOf(payments) {
  const ends = paidRows(payments).map((p) => timeOf(p.row.periodEnd)).filter(Boolean);
  return ends.length ? new Date(Math.max(...ends)) : null;
}

// Stripe refund status → ours: requires_action is still in flight.
function mapRefundStatus(s) {
  if (s === 'succeeded') return 'succeeded';
  if (s === 'failed' || s === 'canceled') return 'failed';
  return 'pending';
}

/** Pure: one status for several refunds (failed > pending > succeeded; '' for none). */
function summarizeRefunds(results = []) {
  if (!results.length) return { status: '', cents: 0, ids: [], error: '' };
  const status = results.some((r) => r.status === 'failed') ? 'failed' : results.some((r) => r.status === 'pending') ? 'pending' : 'succeeded';
  return {
    status,
    cents: results.filter((r) => r.status !== 'failed').reduce((n, r) => n + (Number(r.cents) || 0), 0),
    ids: results.map((r) => r.refundId).filter(Boolean),
    error: results.filter((r) => r.status === 'failed').map((r) => r.error).filter(Boolean).join('; ').slice(0, CANCEL_NOTE_MAX),
  };
}

const isIdempotencyError = (err) =>
  Boolean(err) && (err.type === 'StripeIdempotencyError' || err.rawType === 'idempotency_error' || err.type === 'idempotency_error' || err.code === 'idempotency_key_in_use');

// Refunds this cancel made on one payment, from Stripe (the metadata
// issueRefunds writes): the safety net when the database write after a
// refund was lost. Best effort: [] when Stripe cannot list them.
async function cancelRefundsAt(s, target, contractId, invoiceId) {
  try {
    const list = await s.refunds.list({ ...target, limit: 100 });
    return ((list && list.data) || []).filter(
      (r) => r && r.metadata && r.metadata.contractId === String(contractId) && r.metadata.invoiceId === invoiceId && !['failed', 'canceled'].includes(r.status)
    );
  } catch (err) {
    return [];
  }
}

// Record a refund on its invoice row (ContractPayment.cancelRefunds) the
// moment Stripe accepts it, so an interrupted cancel finished later nets it
// out instead of refunding again.
async function noteCancelRefund(c, invoiceId, r, kind) {
  if (!r.refundId) return;
  try {
    await ContractPayment.updateOne(
      { contract: c._id, stripeInvoiceId: invoiceId, 'cancelRefunds.refundId': { $ne: r.refundId } },
      { $push: { cancelRefunds: { refundId: r.refundId, cents: Number(r.cents) || 0, status: r.status, kind: kind || '', at: new Date() } } }
    );
  } catch (err) {
    console.warn('[contracts] could not record a cancel refund', invoiceId, r.refundId, err.message);
  }
}

/**
 * Refund planned amounts, one invoice at a time. Basil invoices carry no
 * payment_intent / charge: the invoice's payments say what to refund (by
 * payment_intent, or by charge when the payment type is 'charge').
 *
 * Never refunds twice: the plan is net of this cancel's recorded refunds
 * (ContractPayment.cancelRefunds, written as each refund is made); before a
 * refund Stripe is asked for one this cancel already made on that payment
 * (metadata contractId + invoiceId) in case that record was lost; and the
 * idempotency key (contract + invoice, plus a count for a later top-up)
 * covers a retry inside Stripe's 24 hours. An idempotency error means such a
 * refund exists: it is looked up and reported as made, never as a failure.
 * Never throws: a failure is a result row (status 'failed', error).
 * @param {object} s Stripe client
 * @param {object} c contract
 * @param {Array<{invoiceId: string, cents: number}>} plan
 * @param {{kind: string, payments?: Array<object>}} opts payments = the rows the plan came from
 * @returns {Promise<Array<{invoiceId: string, refundId: string, cents: number, status: string, error: string}>>}
 */
async function issueRefunds(s, c, plan, { kind, payments = [] }) {
  const results = [];
  for (const item of plan) {
    let remaining = item.cents;
    let n = 0;
    const row = (payments || []).find((p) => p && p.stripeInvoiceId === item.invoiceId) || {};
    const recorded = new Set(((row && row.cancelRefunds) || []).map((r) => r && r.refundId).filter(Boolean));
    const topUp = recorded.size;
    const adopt = async (refunds) => {
      for (const r of refunds) {
        if (recorded.has(r.id)) continue;
        recorded.add(r.id);
        const res = { invoiceId: item.invoiceId, refundId: r.id, cents: Number(r.amount) || 0, status: mapRefundStatus(r.status), error: '' };
        remaining -= res.cents;
        results.push(res);
        await noteCancelRefund(c, item.invoiceId, res, kind);
      }
    };
    try {
      const list = await s.invoicePayments.list({ invoice: item.invoiceId, limit: 10 });
      for (const ip of (list && list.data) || []) {
        if (remaining <= 0) break;
        const pay = (ip && ip.payment) || {};
        if (ip.status !== 'paid') continue;
        const target = pay.type === 'charge' ? { charge: idOf(pay.charge) } : { payment_intent: idOf(pay.payment_intent) };
        if (!target.charge && !target.payment_intent) continue;
        // A refund this cancel made whose record was lost: counted, not repeated.
        await adopt(await cancelRefundsAt(s, target, c._id, item.invoiceId));
        if (remaining <= 0) break;
        const amount = Math.min(remaining, Number(ip.amount_paid) > 0 ? Number(ip.amount_paid) : remaining);
        const idempotencyKey = `cancel-refund-${c._id}-${item.invoiceId}${n ? `-${n}` : ''}${topUp ? `-r${topUp}` : ''}`;
        n += 1;
        try {
          const refund = await s.refunds.create(
            { ...target, amount, reason: 'requested_by_customer', metadata: { contractId: String(c._id), invoiceId: item.invoiceId, kind } },
            { idempotencyKey }
          );
          recorded.add(refund.id);
          remaining -= amount;
          const res = {
            invoiceId: item.invoiceId,
            refundId: refund.id,
            cents: Number(refund.amount) || amount,
            status: mapRefundStatus(refund.status),
            error: refund.failure_reason ? String(refund.failure_reason).replace(/_/g, ' ') : '',
          };
          results.push(res);
          await noteCancelRefund(c, item.invoiceId, res, kind);
        } catch (err) {
          // Someone refunded it already (dashboard, a dispute): the money is back.
          if (err && err.code === 'charge_already_refunded') {
            remaining -= amount;
            results.push({ invoiceId: item.invoiceId, refundId: '', cents: 0, status: 'succeeded', error: '' });
            continue;
          }
          // The same key with other parameters: this cancel's refund exists.
          if (isIdempotencyError(err)) {
            const before = remaining;
            await adopt(await cancelRefundsAt(s, target, c._id, item.invoiceId));
            if (remaining < before) continue;
          }
          throw err;
        }
      }
      if (remaining > 0) {
        results.push({ invoiceId: item.invoiceId, refundId: '', cents: remaining, status: 'failed', error: `Stripe holds no refundable payment for ${fmtCad(remaining)} of this invoice` });
      }
    } catch (err) {
      results.push({ invoiceId: item.invoiceId, refundId: '', cents: remaining, status: 'failed', error: safeStripeMessage(err) });
    }
  }
  return results;
}

// The service start of an open invoice at Stripe: its subscription line's
// period start, else when it was created.
function invoiceServiceStart(inv) {
  const line = subscriptionLine(inv);
  return fromUnix((line && line.period && line.period.start) || inv.period_start || inv.created);
}

/**
 * Void the subscription's open invoices for service the client asked not to
 * get: periods starting at or after `after` (the notice, or when the service
 * ends). ARREARS (a period that started before it: service already given)
 * stay open unless staff chose to void them too (includeArrears), so they
 * are never written off silently. A failure is logged and skipped (an
 * invoice paid meanwhile cannot be voided).
 * @param {object} s Stripe client
 * @param {string} subId
 * @param {{after?: Date|null, includeArrears?: boolean}} [opts] no `after` = every open invoice is arrears
 * @returns {Promise<{voided: Array<object>, kept: Array<object>}>} {id, number, cents, periodStart}
 */
async function voidOpenInvoices(s, subId, { after = null, includeArrears = false } = {}) {
  const out = { voided: [], kept: [] };
  if (!subId) return out;
  const cut = timeOf(after);
  const list = await s.invoices.list({ subscription: subId, status: 'open', limit: 100 });
  for (const inv of (list && list.data) || []) {
    if (inv.status !== 'open') continue;
    const start = invoiceServiceStart(inv);
    const view = { id: inv.id, number: inv.number || '', cents: Number(inv.amount_remaining) || Number(inv.amount_due) || 0, periodStart: start };
    const arrears = !cut || !start || start.getTime() < cut;
    if (arrears && !includeArrears) {
      out.kept.push(view);
      continue;
    }
    try {
      await s.invoices.voidInvoice(inv.id);
      out.voided.push(view);
    } catch (err) {
      console.warn('[contracts] could not void open invoice', inv.id, safeStripeMessage(err));
      out.kept.push(view);
    }
  }
  // The rows follow at once (the invoice.voided webhook may lag), so the
  // cancel email and the dialog do not count them as still owed.
  if (out.voided.length) {
    await ContractPayment.updateMany(
      { stripeInvoiceId: { $in: out.voided.map((v) => v.id) } },
      { $set: { status: 'void', amountRemainingCents: 0, missed: false } }
    ).catch((err) => console.warn('[contracts] could not mark voided invoices', err.message));
  }
  return out;
}

// History for invoices a cancel voided (and the arrears it left open), and
// one admin alert so staff see both: arrears are never written off silently.
async function recordVoids(c, { voided = [], kept = [] }, { user = '', actor = 'user', why = '' } = {}) {
  const list = (xs) => xs.map((v) => `${v.number || v.id} (${fmtCad(v.cents)})`).join(', ');
  if (voided.length) {
    await logContractEvent({
      contract: c,
      type: 'admin_action',
      actor,
      actorName: user,
      message: `${voided.length} open invoice${voided.length === 1 ? '' : 's'} voided after the cancellation: ${list(voided)}${why ? ` (${why})` : ''}`,
      meta: { kind: 'invoices_voided', invoiceIds: voided.map((v) => v.id), cents: voided.reduce((n, v) => n + v.cents, 0) },
    });
  }
  if (kept.length) {
    await logContractEvent({
      contract: c,
      type: 'admin_action',
      actor,
      actorName: user,
      message: `${kept.length} unpaid invoice${kept.length === 1 ? '' : 's'} for service before the cancellation left open: ${list(kept)}`,
      meta: { kind: 'arrears_kept', invoiceIds: kept.map((v) => v.id), cents: kept.reduce((n, v) => n + v.cents, 0) },
    });
  }
  if (!voided.length && !kept.length) return;
  try {
    await emails().sendAdminAlert({
      contract: c,
      alertKind: 'cancel_invoices',
      title: `${c.number}: unpaid invoices at the cancellation`,
      lines: [
        voided.length ? `Voided (service after the cancellation): ${list(voided)}.` : '',
        kept.length ? `Still due (service before the cancellation): ${list(kept)}. Collect them, or void them in the Cancel dialog when you finish the cancellation.` : '',
      ].filter(Boolean),
    });
  } catch (err) {
    console.warn('[contracts] invoice alert email failed', String(c._id), err.message);
  }
}

const REFUND_KIND_LABEL = Object.freeze({
  none: 'no refund',
  last_payment: 'last payment',
  unused_days: 'unused days',
  all_payments: 'all payments',
});

// History + one admin alert for the refunds of a cancel (§3.1: amount, kind,
// staff name). Failures get their own event and an alert that says so. A
// refund an earlier, interrupted run already logged is not logged or alerted
// again; one it made but never logged (it stopped first) is.
async function recordRefunds(c, results, { kind, user = '', actor = 'user' }) {
  if (!results.length) return;
  const kindLabel = REFUND_KIND_LABEL[kind] || kind;
  const fresh = [];
  for (const r of results) {
    if (r.status === 'failed') {
      await logContractEvent({
        contract: c,
        type: 'refund_failed',
        actor,
        actorName: user,
        message: `Refund of ${fmtCad(r.cents)} (${kindLabel}) failed${r.error ? `: ${r.error}` : ''}`,
        meta: { invoiceId: r.invoiceId, refundId: r.refundId || '', cents: r.cents, kind },
      });
      fresh.push(r);
    } else if (r.refundId && !(await ContractEvent.exists({ contract: c._id, type: 'refund_issued', 'meta.refundId': r.refundId }))) {
      await logContractEvent({
        contract: c,
        type: 'refund_issued',
        actor,
        actorName: user,
        message: `${fmtCad(r.cents)} refunded (${kindLabel})${r.status === 'pending' ? ', pending at the bank' : ''}`,
        meta: { invoiceId: r.invoiceId, refundId: r.refundId, cents: r.cents, kind, status: r.status },
      });
      fresh.push(r);
    } else if (!r.refundId) {
      // Refunded elsewhere already (charge_already_refunded): staff are told.
      fresh.push(r);
    }
  }
  if (!fresh.length) return;
  const sum = summarizeRefunds(fresh);
  const failed = sum.status === 'failed';
  try {
    await emails().sendAdminAlert({
      contract: c,
      alertKind: failed ? 'refund_failed' : 'refund_issued',
      title: failed ? `${c.number}: a cancellation refund failed` : `${c.number}: ${fmtCad(sum.cents)} refunded (${kindLabel})`,
      lines: [
        ...fresh.map((r) => `${fmtCad(r.cents)} on invoice ${r.invoiceId}: ${r.status}${r.error ? ` (${r.error})` : ''}`),
        `Refund: ${kindLabel}${user ? `, by ${user}` : ''}.`,
        failed ? 'The contract stays cancelled. Refund the rest from the Stripe dashboard and note it on the contract.' : '',
      ].filter(Boolean),
    });
  } catch (err) {
    console.warn('[contracts] refund alert email failed', String(c._id), err.message);
  }
}

/**
 * Pure: the `data.cancel` every 'canceled' email gets (§3.4), built from the
 * contract's cancel record and billing mirror, whichever path sends it.
 * @param {object} c contract (lean)
 * @param {{variant?: ''|'restart', now?: Date, openCents?: number, paid?: boolean|null}} [opts]
 *   'restart' = a new agreement is on its way to sign; openCents = monitoring
 *   invoices still unpaid after the cancellation (arrears are never written
 *   off silently, so the client is told they are still due); paid = a
 *   monitoring payment was ever made (null: from the billing mirror)
 * @returns {{when: string, scheduled: boolean, effectiveAt: Date|null, refundKind: string, refundCents: number,
 *   refundStatus: string, cardBrand: string, cardLast4: string, initiatedBy: string, variant: string,
 *   openCents: number, paid: boolean, monitored: boolean}}
 */
function cancelEmailData(c, { variant = '', now = new Date(), openCents = 0, paid = null } = {}) {
  const k = (c && c.cancel) || {};
  const b = (c && c.billing) || {};
  const ended = ['canceled', 'incomplete_expired'].includes(b.status);
  const when = k.when || (b.cancelAtPeriodEnd && !ended ? 'period_end' : 'now');
  const effectiveAt =
    when === 'period_end'
      ? toDate(b.currentPeriodEnd) || toDate(b.endedAt) || null
      : toDate(b.endedAt) || toDate(b.canceledAt) || toDate(k.at) || now;
  const everPaid = paid == null ? Number(b.paidCount) > 0 || Boolean(b.firstPaidAt) || Number(k.refundCents) > 0 : Boolean(paid);
  return {
    when,
    scheduled: when === 'period_end' && !ended && Boolean(effectiveAt) && effectiveAt.getTime() > now.getTime(),
    effectiveAt,
    refundKind: k.refundKind || 'none',
    refundCents: Number(k.refundCents) || 0,
    refundStatus: k.refundStatus || '',
    cardBrand: b.pmBrand || '',
    cardLast4: b.pmLast4 || '',
    initiatedBy: k.initiatedBy || '',
    variant: variant === 'restart' ? 'restart' : '',
    openCents: Math.max(0, Math.round(Number(openCents) || 0)),
    paid: everPaid,
    // Never monitored (cancelled before the start, nothing paid): no "your
    // home will not be monitored" warning.
    monitored: Boolean(c && c.monitoringStartedAt) || everPaid,
  };
}

// A monitoring payment was ever taken (refunded or not).
const everPaidOf = (payments) =>
  (Array.isArray(payments) ? payments : []).some((p) => p && p.status === 'paid' && Number(p.amountPaidCents) > 0 && isMonitoringRow(p));

// One process sends a contract's cancel email at a time: the staff cancel,
// the status change and the reconciler's retry can meet.
const cancelEmailsInFlight = new Set();

/**
 * Send THE cancel email (kind 'canceled', §3.4) and settle the record:
 * cancel.emailPending false, cancel.notified true once it went out (or can
 * never go: no address, turned off). The staff cancel calls it after the
 * refund attempt; the status change calls it when nobody holds the email;
 * the reconciler retries a failed one (retryPendingEmails); staff resend it
 * with force.
 * @param {string} contractId
 * @param {{variant?: ''|'restart', actor?: string, actorName?: string, force?: boolean}} [opts]
 *   force re-sends even when already notified (and skips the email toggles)
 * @returns {Promise<{ok: boolean, skipped?: string, error?: string}>}
 */
async function sendCancelEmail(contractId, { variant = '', actor = 'user', actorName = '', force = false } = {}) {
  const c = await AlarmContract.findById(contractId).lean();
  if (!c) return { ok: false, error: 'not_found' };
  if (!force && c.cancel && c.cancel.notified) return { ok: false, skipped: 'already_sent' };
  const key = String(c._id);
  if (cancelEmailsInFlight.has(key)) return { ok: false, skipped: 'in_progress' };
  cancelEmailsInFlight.add(key);
  try {
    // What is still due (arrears left open) and whether anything was ever
    // paid, so the email says what actually happens.
    let payments = null;
    try {
      payments = await ContractPayment.find({ contract: c._id }).lean();
    } catch (err) {
      console.warn('[contracts] cancel email: payments not read', key, err.message);
    }
    const open = payments ? openInvoicesOf(payments).cents : 0;
    const cancel = cancelEmailData(c, { variant, openCents: open, paid: payments ? everPaidOf(payments) || null : null });
    let r;
    try {
      r = await emails().sendContractEmail({
        contract: c,
        kind: 'canceled',
        // atPeriodEnd / endsAt: the fields older templates read.
        data: { cancel, atPeriodEnd: cancel.scheduled, endsAt: cancel.effectiveAt },
        actor,
        actorName,
        force,
      });
    } catch (err) {
      r = { ok: false, error: err.message };
    }
    r = r || { ok: false, error: 'send_failed' };
    const final = r.ok || r.skipped === 'no_recipient' || r.skipped === 'disabled';
    // A staff resend that fails does not undo the confirmation sent before.
    const notified = Boolean(final) || Boolean(force && c.cancel && c.cancel.notified);
    await AlarmContract.updateOne({ _id: c._id }, { $set: { 'cancel.emailPending': false, 'cancel.notified': notified } });
    return r;
  } finally {
    cancelEmailsInFlight.delete(key);
  }
}

// The staff body (§3.1) → a clean choice. Legacy bodies: atPeriodEnd:false
// = now, anything else without `when` = the end of the period.
//   voidArrears           also void unpaid invoices for service before the
//                         notice (otherwise they stay due, §3.1)
//   includeOtherPayments  also refund one-off charges (a false-alarm fee)
function cancelChoiceFrom(input = {}) {
  const bad = (message, field) => contractError('validation_failed', message, { field });
  const when = input.when === 'now' || input.when === 'period_end' ? input.when : input.atPeriodEnd === false ? 'now' : 'period_end';
  if (input.when != null && input.when !== '' && !['now', 'period_end'].includes(input.when)) throw bad('Choose when the service ends: now or at the end of the paid period', 'when');
  const refund = input.refund == null || input.refund === '' ? 'none' : input.refund;
  if (!statutory.REFUND_KINDS.includes(refund)) throw bad('Choose a refund: none, last payment, unused days or all payments', 'refund');
  const initiatedBy = input.initiatedBy == null || input.initiatedBy === '' ? 'customer' : input.initiatedBy;
  if (!['customer', 'company'].includes(initiatedBy)) throw bad('Say who is ending the agreement: the client or us', 'initiatedBy');
  const noteObj = (v) => (v && typeof v === 'object' && typeof v.note === 'string' && v.note.trim() ? { note: v.note.trim().slice(0, CANCEL_NOTE_MAX) } : null);
  let s83 = null;
  if (input.s83 && typeof input.s83 === 'object') {
    s83 = {
      customerAskedToStartAt: input.s83.customerAskedToStartAt || null,
      keepCents: Number(input.s83.keepCents),
      note: String(input.s83.note || '').slice(0, CANCEL_NOTE_MAX),
    };
  }
  return {
    when,
    refund,
    initiatedBy,
    reason: String(input.reason == null ? '' : input.reason).replace(/[\r\n]+/g, ' ').trim().slice(0, CANCEL_NOTE_MAX),
    customerAgreedToLess: noteObj(input.customerAgreedToLess),
    statutoryOverride: noteObj(input.statutoryOverride),
    s83,
    voidArrears: input.voidArrears === true,
    includeOtherPayments: input.includeOtherPayments === true,
  };
}

// A cancellation recorded on the contract that still stands: scheduled for
// the end of the period, or done (and maybe being finished). A period-end
// cancellation taken back (cancel_at_period_end off again) no longer does.
function cancelInForce(c) {
  const k = (c && c.cancel) || {};
  const b = (c && c.billing) || {};
  const revoked = k.when === 'period_end' && !b.cancelAtPeriodEnd && c.status !== 'canceled';
  return Boolean(toDate(k.at) && k.when && !revoked);
}

/**
 * The client's notice date for a cancellation (§3.3; CPA s. 92: notice
 * counts when it is given). The statutory windows are judged then, and
 * charges raised after it are refunded in full:
 *  - an open portal request (or a staff-entered notice being processed): its requestedAt;
 *  - a cancellation already recorded (scheduled, or ended and being
 *    finished): the request it came from, else when it was recorded;
 *  - otherwise a date staff entered for a phone or email notice (not in the
 *    future), else now.
 * A staff-entered date earlier than the recorded one wins (the client called
 * before writing).
 * @param {object} c contract
 * @param {{noticeAt?: Date|null, now?: Date}} [opts]
 * @returns {{at: Date, source: 'portal'|'staff'|'recorded'|'now'}}
 */
function noticeFor(c, { noticeAt = null, now = new Date() } = {}) {
  const entered = toDate(noticeAt);
  const staff = entered && entered.getTime() <= now.getTime() ? entered : null;
  const pick = (at, source) => (staff && staff.getTime() < at.getTime() ? { at: staff, source: 'staff' } : { at, source });
  const r = (c && c.cancelRequest) || {};
  const open = pendingCancelRequest(c);
  if (open && toDate(open.requestedAt)) return pick(toDate(open.requestedAt), open.by ? 'portal' : 'staff');
  const k = (c && c.cancel) || {};
  if (cancelInForce(c)) {
    const fromRequest = toDate(r.requestedAt) && toDate(r.handledAt) && timeOf(r.handledAt) >= timeOf(k.at) ? toDate(r.requestedAt) : null;
    if (fromRequest) return pick(fromRequest, r.by ? 'portal' : 'staff');
    return pick(toDate(k.at), 'recorded');
  }
  return staff ? { at: staff, source: 'staff' } : { at: now, source: 'now' };
}

// When the service of a cancellation being finished ended.
function endedAtOf(c, now) {
  const b = (c && c.billing) || {};
  const k = (c && c.cancel) || {};
  return toDate(b.endedAt) || toDate(b.canceledAt) || toDate(k.at) || now;
}

// The statutory rule recorded for this cancellation when the notice came in
// (the portal request, or the cancellation in force), '' when none.
function recordedRuleOf(c) {
  const k = (c && c.cancel) || {};
  return (cancelInForce(c) || pendingCancelRequest(c)) && k.statutoryRule ? String(k.statutoryRule) : '';
}

// Refunds this contract's cancellation already made (ContractPayment.cancelRefunds).
const recordedRefundsOf = (payments) =>
  (Array.isArray(payments) ? payments : []).flatMap((p) =>
    (Array.isArray(p && p.cancelRefunds) ? p.cancelRefunds : [])
      .filter((r) => r && r.refundId)
      .map((r) => ({ invoiceId: p.stripeInvoiceId, refundId: r.refundId, cents: Number(r.cents) || 0, status: r.status || 'pending', error: '' }))
  );

const union = (...lists) => [...new Set(lists.flat().filter(Boolean))];

// A previous run's recorded override (a finish keeps it) with this run's.
function mergeOverride(prev, next) {
  const empty = { kind: '', note: '', by: '', at: null };
  if (!prev || !prev.kind) return next || empty;
  if (!next) return prev;
  return {
    kind: union(String(prev.kind).split('+'), String(next.kind).split('+')).join('+'),
    note: union([prev.note], [next.note]).join(' | ').slice(0, 1000),
    by: next.by,
    at: next.at,
  };
}

/**
 * Pure: what the client's own cancellation (§3.5) will do, worded the same
 * on the portal page and in the cancel_requested email: which end dates they
 * may choose, and per date the refund rule (a code templates.refundRuleText
 * words) and amount. In order:
 *  - nothing ever paid → 'nothing_paid';
 *  - an ENFORCED statutory window open at the notice → only 'today', with a
 *    refund of every payment ('statutory', the law: within 15 days);
 *  - a window the app does not enforce (a legacy agreement) or a late start
 *    nobody has confirmed → 'review' (staff decide; the page promises
 *    neither a refund nor none);
 *  - monitoring invoices unpaid for service before the notice (past due) →
 *    only 'today': "the end of the paid period" would be a period nobody
 *    paid for. What is overdue stays due (openCents): a client's click never
 *    writes arrears off;
 *  - otherwise the agreement's policy: today → 'unused_days' (the unused
 *    part) or 'end_of_month' (the rest of the month is not refunded), 'none'
 *    when nothing is left; period_end → 'period_end' (nothing left unused).
 * @param {object} c contract
 * @param {Array<object>} payments its ContractPayment rows
 * @param {{now?: Date, noticeAt?: Date|null, copyTrackedSince?: Date|null}} [opts]
 * @returns {{policy: string, options: string[], terms: Record<string, {refundRule: string, refundCents: number}>,
 *   paid: boolean, monitored: boolean, openCents: number, paidThrough: Date|null, periodEndAt: Date|null,
 *   statutory: {open: boolean, enforced: boolean, rule: string, label: string, endsAt: Date|null}}}
 */
function customerCancelTerms(c, payments, { now = new Date(), noticeAt = null, copyTrackedSince = null } = {}) {
  const notice = toDate(noticeAt) || now;
  const b = (c && c.billing) || {};
  const policy = statutory.effectivePolicy(c);
  const live = Boolean(b.subscriptionId) && LIVE_BILLING_STATUSES.includes(b.status) && b.status !== 'incomplete';
  const options = refundOptions(payments, { now, noticeAt: notice });
  const open = openInvoicesOf(payments, { noticeAt: notice, now });
  const paid = everPaidOf(payments);
  const st = statutory.statusAtNotice(c, { now, noticeAt: notice, copyTrackedSince });
  const enforcedOpen = paid && st.open && st.enforced;
  const review = paid && !enforcedOpen && (st.open || (st.unconfirmed || []).includes('late_start'));
  const paidThrough = paidThroughOf(payments);
  // Overdue = unpaid invoices for service before the notice (arrears): they
  // stay due. One for a later period is voided when the service ends.
  const overdue = open.arrearsCents;
  const effectives = !live || enforcedOpen || overdue > 0 ? ['today'] : ['period_end', 'today'];
  const termFor = (eff) => {
    if (!paid) return { refundRule: 'nothing_paid', refundCents: 0 };
    if (enforcedOpen) return { refundRule: 'statutory', refundCents: options.all_payments.cents + options.afterNotice.cents };
    if (review) return { refundRule: 'review', refundCents: 0 };
    if (eff === 'period_end') return { refundRule: 'period_end', refundCents: 0 };
    if (policy === 'unused_days') {
      const cents = options.unused_days.cents;
      return cents > 0 ? { refundRule: 'unused_days', refundCents: cents } : { refundRule: 'none', refundCents: 0 };
    }
    return paidThrough && paidThrough.getTime() > now.getTime() ? { refundRule: 'end_of_month', refundCents: 0 } : { refundRule: 'none', refundCents: 0 };
  };
  return {
    policy,
    options: effectives,
    // Both, offered or not: an open request keeps the date it chose.
    terms: { today: termFor('today'), period_end: termFor('period_end') },
    paid,
    monitored: Boolean(c && c.monitoringStartedAt) || paid,
    openCents: overdue,
    paidThrough,
    periodEndAt: live ? toDate(b.currentPeriodEnd) : null,
    statutory: { open: st.open, enforced: st.enforced, rule: st.rule, label: st.label, endsAt: st.endsAt },
  };
}

/**
 * The Cancel dialog's numbers (GET /:id/cancel-preview, §3.2): what each
 * refund would pay, the statutory windows at the client's notice, the least
 * the server accepts without an override and the pre-selected choice, for
 * the client's own cancellation and for ours. Also what the choice cannot
 * change: charges raised after the notice (always refunded in full), unpaid
 * invoices (arrears stay due unless voided), one-off charges and what an
 * earlier, interrupted run of this cancellation already refunded.
 * @param {object|string} contractOrId
 * @param {{initiatedBy?: 'customer'|'company', now?: Date, noticeAt?: Date|null}} [opts]
 *   noticeAt = a phone or email notice staff entered (default: the portal
 *   request, the recorded cancellation, else today)
 * @returns {Promise<object>} {status, canCancelNow, canSchedule, finishing, policy, initiatedBy, notice,
 *   lastPayment, unusedDays, allPayments, afterNotice, paidLate, otherPayments, alreadyRefunded,
 *   openInvoices, paidThrough, statutory, s83, minimum, recommended, byInitiator, cancelRequest, billing, warnings}
 */
async function cancelPreview(contractOrId, { initiatedBy = 'customer', now = new Date(), noticeAt = null } = {}) {
  const c = await loadContract(contractOrId);
  const who = initiatedBy === 'company' ? 'company' : 'customer';
  const b = c.billing || {};
  const payments = b.subscriptionId || b.customerId ? await ContractPayment.find({ contract: c._id }).lean() : [];
  const request = pendingCancelRequest(c);
  const finishing = c.status === 'canceled';
  const notice = noticeFor(c, { noticeAt, now });
  const endAt = finishing ? endedAtOf(c, now) : now;
  const options = refundOptions(payments, { now, noticeAt: notice.at, endAt });
  const since = await copyTrackedSince();
  const st = statutory.statusAtNotice(c, { now, noticeAt: notice.at, copyTrackedSince: since });
  const open = openInvoicesOf(payments, { noticeAt: notice.at, now });
  const paidCents = options.all_payments.cents;
  const recordedRule = recordedRuleOf(c);
  const prev = c.cancel || {};
  const forWho = (w) => {
    const recommended = statutory.recommendedChoice(c, {
      initiatedBy: w,
      now,
      noticeAt: notice.at,
      paidCents,
      openCents: open.cents,
      afterNoticeCents: options.afterNotice.cents,
      copyTrackedSince: since,
    });
    // Finishing: nothing runs on, and never less than what was refunded already.
    if (finishing) recommended.when = 'now';
    if (options.alreadyRefunded.cents > 0 && prev.refundKind && statutory.REFUND_RANK[recommended.refund] < statutory.REFUND_RANK[prev.refundKind]) {
      recommended.refund = prev.refundKind;
    }
    return { minimum: statutory.minimumFor(c, { initiatedBy: w, now, noticeAt: notice.at, paidCents, copyTrackedSince: since }), recommended };
  };
  const s83Open = st.open && statutory.isDirect(c) && st.rules.every((r) => r === 'direct_cooling_off');
  const live = Boolean(b.subscriptionId) && LIVE_BILLING_STATUSES.includes(b.status) && b.status !== 'incomplete';
  const byInitiator = { customer: forWho('customer'), company: forWho('company') };
  const warnings = [];
  if (st.open && !st.enforced && paidCents > 0) {
    warnings.push(`${st.label}: the law may require a full refund. This agreement was sent before the new rules, so the app does not enforce it; check before going ahead.`);
  }
  if (!st.open && paidCents > 0) {
    const late = statutory.unconfirmedLateStartWarning(c, st);
    if (late) warnings.push(late);
  }
  if (recordedRule && !st.rules.includes(recordedRule) && statutory.RULE_LABELS[recordedRule]) {
    warnings.push(`When the client gave notice, the app recorded this window as open: ${statutory.RULE_LABELS[recordedRule]}. Check the dates before refunding less than every payment.`);
  }
  return {
    status: c.status,
    canCancelNow: canPerform('cancel', c),
    canSchedule: live && !finishing,
    finishing,
    policy: statutory.effectivePolicy(c),
    initiatedBy: who,
    notice,
    lastPayment: options.last_payment,
    unusedDays: options.unused_days,
    allPayments: options.all_payments,
    afterNotice: options.afterNotice,
    paidLate: options.paidLate,
    otherPayments: options.otherPayments,
    alreadyRefunded: { ...options.alreadyRefunded, kind: options.alreadyRefunded.cents > 0 ? prev.refundKind || '' : '' },
    openInvoices: open,
    paidThrough: paidThroughOf(payments),
    statutory: { ...statutory.publicStatutory(st), recordedRule },
    s83: s83Open ? { allowed: true, ...statutory.s83Limit(c, { now, noticeAt: notice.at }) } : { allowed: false },
    minimum: byInitiator[who].minimum,
    recommended: byInitiator[who].recommended,
    byInitiator,
    cancelRequest: request
      ? { requestedAt: toDate(request.requestedAt), effective: request.effective || '', effectiveAt: toDate(request.effectiveAt), by: request.by || '' }
      : null,
    billing: {
      currentPeriodEnd: toDate(b.currentPeriodEnd),
      cancelAtPeriodEnd: Boolean(b.cancelAtPeriodEnd),
      cardBrand: b.pmBrand || '',
      cardLast4: b.pmLast4 || '',
    },
    warnings,
  };
}

/**
 * Staff cancel of a SIGNED contract (§3.1, the Cancel dialog). An unsigned
 * one (sent) is voided by the route instead.
 *  - no subscription (payment never set up): close it now, nothing to refund;
 *  - live subscription + period_end: cancel_at_period_end, confirmation email now;
 *  - live subscription + now: subscriptions.cancel (no proration, no final
 *    invoice), then the refunds;
 *  - already ended by the client's own "cancel today" (portal) or an earlier
 *    attempt that did not finish: staff finish it (refund + email).
 * The notice (noticeFor: the portal request, the recorded cancellation, or a
 * date staff entered for a phone or email notice) decides which statutory
 * windows apply; legal minimums first (statutory.checkCancelChoice; 409
 * statutory_refund_required / refund_below_agreement).
 * Money: charges raised after the notice are refunded in full on every path
 * (period_end included); open invoices for service after the notice are
 * voided; ARREARS (service before the notice) stay due unless staff void them
 * (voidArrears), and either way it is logged and staff are alerted. Refunds
 * are idempotent and resumable: each is recorded on its invoice row as it is
 * made, so finishing an interrupted cancel refunds only what is still owed.
 * The cancel record is written BEFORE Stripe is called (emailPending for now)
 * so exactly one cancel email goes out: here, after the refund attempt,
 * unless opts.sendEmail is false (the caller sends it with sendCancelEmail,
 * e.g. with variant 'restart').
 * A failed refund leaves the contract cancelled with cancel.refundStatus
 * 'failed' and is reported in `refund`, not thrown.
 * @param {object|string} contractOrId
 * @param {object} input {when, refund, initiatedBy, reason, customerAgreedToLess, statutoryOverride, s83,
 *   voidArrears, includeOtherPayments} (legacy: atPeriodEnd)
 * @param {{user?: string, now?: Date, sendEmail?: boolean, noticeAt?: Date|null}} [opts]
 *   noticeAt = the date the client gave notice by phone or email (staff-entered)
 * @returns {Promise<{contract: object, refund: {ok: boolean, kind: string, cents: number, status: string, ids: string[], message: string},
 *   email: object|null, voidedInvoices: string[], arrearsKept: object[], warnings: string[]}>}
 * @throws validation_failed | invalid_state | statutory_refund_required | refund_below_agreement | not_configured
 */
async function cancelContract(contractOrId, input = {}, { user = '', now = new Date(), sendEmail = true, noticeAt = null } = {}) {
  const c = await loadContract(contractOrId);
  assertCan('cancel', c);
  if (c.status === 'sent' || c.status === 'draft') throw contractError('invalid_state', 'This agreement is not signed yet: void it instead');
  const choice = cancelChoiceFrom(input);
  if (!choice.reason) throw contractError('validation_failed', 'Enter the reason for cancelling (staff only, never sent to the client)', { field: 'reason' });
  const b = c.billing || {};
  const subId = b.subscriptionId || '';
  const finishing = c.status === 'canceled';
  const live = Boolean(subId) && LIVE_BILLING_STATUSES.includes(b.status);
  // Nothing paid runs on (no subscription, a first payment still pending,
  // already ended): it ends now.
  if (!live || finishing || b.status === 'incomplete') {
    if (input.when === 'period_end') throw contractError('validation_failed', 'There is no paid period to run out: this agreement can only end now', { field: 'when' });
    choice.when = 'now';
  }
  const payments = subId || b.customerId ? await ContractPayment.find({ contract: c._id }).lean() : [];
  const request = pendingCancelRequest(c);
  const notice = noticeFor(c, { noticeAt, now });
  const prev = c.cancel || {};
  const endAt = finishing ? endedAtOf(c, now) : now;
  const options = refundOptions(payments, { now, noticeAt: notice.at, endAt });
  const already = options.alreadyRefunded;
  // An earlier run of this cancellation refunded something: never record a
  // smaller refund than that (nothing is refunded twice either way).
  if (already.cents > 0 && prev.refundKind && statutory.REFUND_RANK[choice.refund] < statutory.REFUND_RANK[prev.refundKind]) {
    choice.refund = prev.refundKind;
  }
  const amounts = {
    none: 0,
    last_payment: options.last_payment.cents,
    unused_days: options.unused_days.cents,
    all_payments: options.all_payments.cents,
  };
  const since = await copyTrackedSince();
  const recordedRule = recordedRuleOf(c);
  const check = statutory.checkCancelChoice(c, choice, { now, by: user, amounts, noticeAt: notice.at, copyTrackedSince: since, recordedRule });
  // After-notice charges are in every plan (period_end too); the kind adds the rest.
  const plan = planRefunds(payments, choice.when === 'now' ? choice.refund : 'none', {
    now,
    keepCents: check.keepCents,
    noticeAt: notice.at,
    endAt,
    includeOther: choice.includeOtherPayments,
  });
  const plannedCents = plan.reduce((n, p) => n + p.cents, 0);
  const earlier = recordedRefundsOf(payments);
  // Stripe must be there before anything is written (not_configured).
  const s = subId || plan.length ? requireStripe() : null;

  // The record goes in before Stripe (§3.4). Compare-and-set on the previous
  // record's time: a second submit (another tab, another staff member) that
  // read the same state loses instead of cancelling and refunding twice.
  const prevAt = (c.cancel && c.cancel.at) || null;
  const before = c.cancel || null;
  // A cancellation in force (being finished, or scheduled and now brought
  // forward) keeps what it recorded: refunds, the override notes.
  const carry = cancelInForce(c);
  const record = {
    when: choice.when,
    initiatedBy: choice.initiatedBy,
    refundKind: choice.refund,
    refundCents: already.cents + plannedCents,
    refundIds: union(carry ? prev.refundIds || [] : [], earlier.map((r) => r.refundId)),
    refundStatus: carry ? prev.refundStatus || '' : '',
    refundError: carry ? prev.refundError || '' : '',
    emailPending: choice.when === 'now',
    notified: false,
    // The window open at the notice; the one recorded then is kept.
    statutoryRule: check.statutoryRule || recordedRule || '',
    override: mergeOverride(carry ? prev.override : null, check.override),
    at: now,
    by: user,
  };
  // A phone or email notice staff entered is kept as the request it is (the
  // notice date survives an interrupted run); handled below.
  const staffNotice =
    !request && notice.source === 'staff'
      ? { requestedAt: notice.at, effectiveAt: choice.when === 'now' ? now : toDate(b.currentPeriodEnd), effective: choice.when === 'now' ? 'today' : 'period_end', by: '', handledAt: null, handledBy: '' }
      : null;
  const claim = await AlarmContract.updateOne(
    { _id: c._id, 'cancel.at': prevAt },
    { $set: { cancel: record, canceledBy: user, cancelReason: choice.reason, ...(staffNotice ? { cancelRequest: staffNotice } : {}) } }
  );
  if (!claim.matchedCount) throw contractError('invalid_state', 'Someone else is cancelling this contract; reload and try again');
  const emptyRequest = { requestedAt: null, effectiveAt: null, effective: '', by: '', handledAt: null, handledBy: '' };
  const restore = () =>
    AlarmContract.updateOne(
      { _id: c._id },
      {
        $set: {
          cancel: before || { ...record, when: '', refundKind: '', emailPending: false, at: null, by: '' },
          ...(staffNotice ? { cancelRequest: c.cancelRequest || emptyRequest } : {}),
        },
      }
    ).catch(() => {});

  const warnings = [...check.warnings];
  let voids = { voided: [], kept: [] };
  let results = [];
  const details = { cancellation_details: { comment: choice.reason } };
  if (!subId) {
    // Signed, payment never set up: nothing to stop in Stripe.
    if (!finishing) {
      try {
        await closeWithoutSubscription(c, { user });
      } catch (err) {
        await restore();
        throw err;
      }
    }
  } else {
    if (choice.when === 'period_end') {
      try {
        await s.subscriptions.update(subId, { cancel_at_period_end: true, ...details });
      } catch (err) {
        await restore();
        throw err;
      }
    } else if (!finishing || live) {
      try {
        await cancelStripeSubscription(s, subId, details);
      } catch (err) {
        await restore();
        throw err;
      }
    }
    // Open invoices for service after the notice are voided; arrears only
    // when staff said so. A period-end cancel with today's notice has none.
    if (choice.when === 'now' || choice.voidArrears || notice.at.getTime() < now.getTime()) {
      try {
        voids = await voidOpenInvoices(s, subId, { after: notice.at, includeArrears: choice.voidArrears });
      } catch (err) {
        warnings.push(`Open invoices could not be checked or voided: ${safeStripeMessage(err)}`);
      }
    }
    // Mirror the subscription now (the webhook may lag); the status change
    // logs 'canceled' and leaves the email to us (emailPending).
    try {
      const sub = await retrieveSubscription(s, subId);
      await syncSubscription(await loadContract(c._id), sub, { actor: 'user', actorName: user });
    } catch (err) {
      warnings.push(`Stripe sync failed (the webhook will catch up): ${safeStripeMessage(err)}`);
    }
  }
  if (plan.length) results = await issueRefunds(s, c, plan, { kind: choice.refund, payments });
  // Arrears left open after the service ended are flagged to staff; for a
  // period-end cancel the period runs on and they may still be paid.
  const kept = choice.when === 'now' ? voids.kept : [];
  if (voids.voided.length || kept.length) await recordVoids(c, { voided: voids.voided, kept }, { user, why: choice.voidArrears ? 'staff chose to void the arrears' : '' });
  if (kept.length) {
    warnings.push(`${fmtCad(kept.reduce((n, v) => n + v.cents, 0))} for service before the notice is still due (${kept.map((v) => v.number || v.id).join(', ')}).`);
  }

  // Totals for this cancellation: this run's refunds and an earlier run's
  // (a failed one this run replaced no longer counts).
  const redone = new Set(results.map((r) => r.invoiceId));
  const fromBefore = earlier.filter((e) => !results.some((r) => r.refundId && r.refundId === e.refundId) && !(e.status === 'failed' && redone.has(e.invoiceId)));
  const all = [...fromBefore, ...results];
  const sum = summarizeRefunds(all);
  const $set = {
    'cancel.refundIds': union(record.refundIds, sum.ids),
    'cancel.refundStatus': sum.status,
    'cancel.refundError': sum.error,
    'cancel.refundCents': all.length ? sum.cents : plannedCents,
  };
  if (request || staffNotice) Object.assign($set, { 'cancelRequest.handledAt': now, 'cancelRequest.handledBy': user });
  await AlarmContract.updateOne({ _id: c._id }, { $set });
  // This run's refunds, and an earlier run's it never got to log.
  await recordRefunds(c, [...fromBefore.filter((e) => e.status !== 'failed'), ...results], { kind: choice.refund, user });
  if (choice.when === 'period_end') {
    const ends = await AlarmContract.findById(c._id).select('billing.currentPeriodEnd').lean();
    const at = toDate(ends && ends.billing && ends.billing.currentPeriodEnd);
    await logContractEvent({
      contract: c,
      type: 'admin_action',
      actor: 'user',
      actorName: user,
      message: `Cancellation scheduled for the end of the paid period${at ? ` (${at.toISOString().slice(0, 10)})` : ''}`,
      meta: { kind: 'cancel_scheduled', initiatedBy: choice.initiatedBy },
    });
  }
  let email = null;
  if (sendEmail) email = await sendCancelEmail(c._id, { actor: 'user', actorName: user });
  const refund = {
    ok: sum.status !== 'failed',
    kind: choice.refund,
    cents: all.length ? sum.cents : 0,
    status: sum.status,
    ids: sum.ids,
    // Stripe messages end with a full stop; do not print two.
    message: sum.status === 'failed' ? `The refund failed: ${(sum.error || 'see the contract history').replace(/[.\s]+$/, '')}. The contract is cancelled; refund the rest from Stripe.` : '',
  };
  return {
    contract: await AlarmContract.findById(c._id).lean(),
    refund,
    email,
    voidedInvoices: voids.voided.map((v) => v.id),
    arrearsKept: kept,
    warnings,
  };
}

/**
 * The client's own "Cancel my service" from the portal (§3.5) [called by the
 * portal route]. Claims the request first (one per agreement: a double
 * submit acts once), then schedules Stripe at once so nothing is charged
 * after the notice:
 *  - 'period_end' with a live subscription → cancel_at_period_end;
 *  - 'today' (or no live subscription) → cancelled now; open invoices for
 *    service after the notice are voided, arrears stay due (logged, staff
 *    alerted); the refund is left to staff (the Cancel dialog, pre-filled),
 *    so the 'canceled' email is held (cancel.emailPending) until they finish.
 * The terms (customerCancelTerms) decide which dates are offered and what
 * the confirmation promises; the statutory window open at the notice is
 * recorded (cancel.statutoryRule) and kept. Logs 'cancel_requested'. Sends
 * NO email itself: the portal route emails cancel_requested and alerts staff.
 * Calling it again while a request is open returns that request
 * (alreadyRequested).
 * @param {object|string} contract
 * @param {{effective?: 'today'|'period_end', requestedAt?: Date, by?: string}} [opts] by = the portal user's email
 * @returns {Promise<{contract: object, effective: string, effectiveAt: Date|null, refundRule: string, refundCents: number,
 *   openCents: number, monitored: boolean, policy: string, statutory: object, alreadyRequested: boolean}>}
 *   refundRule: statutory | review | nothing_paid | unused_days | end_of_month | period_end | none;
 *   statutory: the windows at the notice ({open, enforced, rule, label, endsAt}): with 'review',
 *   open = a window the app does not enforce, closed = a late start nobody confirmed
 * @throws invalid_state (not a signed, running agreement) | validation_failed (that end date is not offered) | not_configured
 */
async function scheduleCustomerCancel(contract, { effective = 'period_end', requestedAt = null, by = '' } = {}) {
  const c = await loadContract(contract);
  const b = c.billing || {};
  const subId = b.subscriptionId || '';
  const readPayments = async (x) => (subId || (x.billing && x.billing.customerId) ? ContractPayment.find({ contract: x._id }).lean() : []);
  const since = await copyTrackedSince();
  const answer = async (x, open) => {
    const terms = customerCancelTerms(x, await readPayments(x), { noticeAt: toDate(open.requestedAt), copyTrackedSince: since });
    const term = terms.terms[open.effective === 'period_end' ? 'period_end' : 'today'];
    return {
      contract: x,
      effective: open.effective || '',
      effectiveAt: toDate(open.effectiveAt),
      refundRule: term.refundRule,
      refundCents: term.refundCents,
      openCents: terms.openCents,
      monitored: terms.monitored,
      policy: terms.policy,
      statutory: terms.statutory,
      alreadyRequested: true,
    };
  };
  const pending = pendingCancelRequest(c);
  if (pending) return answer(c, pending);
  if (!['awaiting_payment', 'active', 'past_due', 'unpaid'].includes(c.status) || c.isCurrent === false) {
    throw contractError('invalid_state', 'This agreement is not running, so there is nothing to cancel');
  }
  const now = new Date();
  const noticeAt = toDate(requestedAt) || now;
  const payments = await readPayments(c);
  const terms = customerCancelTerms(c, payments, { now, noticeAt, copyTrackedSince: since });
  const live = Boolean(subId) && LIVE_BILLING_STATUSES.includes(b.status) && b.status !== 'incomplete';
  let eff = effective === 'today' ? 'today' : 'period_end';
  if (!terms.options.includes(eff)) {
    // Nothing paid runs on: it ends today. Otherwise the page was out of date.
    if (live) {
      throw contractError('validation_failed', 'Ending at the end of the paid period is not available for this agreement. Choose today, or call us.', { field: 'effective' });
    }
    eff = 'today';
  }
  const term = terms.terms[eff];
  const rule = terms.statutory.rule || '';
  const comment = 'Cancelled by the client from the portal';

  // The claim: one open request per agreement. A second submit (double
  // click, two tabs, two household members) that lost gets the open one.
  const request = { requestedAt: noticeAt, effectiveAt: eff === 'today' ? now : toDate(b.currentPeriodEnd), effective: eff, by, handledAt: null, handledBy: '' };
  const claim = await AlarmContract.updateOne(
    { _id: c._id, $or: [{ 'cancelRequest.requestedAt': null }, { 'cancelRequest.handledAt': { $ne: null } }] },
    { $set: { cancelRequest: request } }
  );
  if (!claim.matchedCount) {
    const fresh = await loadContract(c._id);
    const open = pendingCancelRequest(fresh);
    if (open) return answer(fresh, open);
    throw contractError('invalid_state', 'Your cancellation could not be recorded; reload and try again');
  }
  const emptyRequest = { requestedAt: null, effectiveAt: null, effective: '', by: '', handledAt: null, handledBy: '' };
  const putBack = (extra = {}) =>
    AlarmContract.updateOne({ _id: c._id }, { $set: { cancelRequest: c.cancelRequest || emptyRequest, ...extra } }).catch(() => {});

  let effectiveAt = request.effectiveAt;
  let voids = { voided: [], kept: [] };
  if (eff === 'period_end') {
    try {
      const s = requireStripe();
      await s.subscriptions.update(subId, { cancel_at_period_end: true, cancellation_details: { comment } });
      const sub = await retrieveSubscription(s, subId);
      await syncSubscription(await loadContract(c._id), sub, { actor: 'homeowner', actorName: by });
      effectiveAt = getPeriodEnd(sub) || toDate(b.currentPeriodEnd);
    } catch (err) {
      // Nothing changed at Stripe: drop the request so the client can try again.
      await putBack();
      throw err;
    }
    // The window open at the notice (a legacy one: staff decide), kept for the finish.
    await AlarmContract.updateOne({ _id: c._id }, { $set: { 'cancelRequest.effectiveAt': effectiveAt, 'cancel.statutoryRule': rule } });
  } else {
    // Held for staff: one email, once the refund is known.
    const record = {
      when: 'now',
      initiatedBy: 'customer',
      refundKind: '',
      refundCents: 0,
      refundIds: [],
      refundStatus: '',
      refundError: '',
      emailPending: true,
      notified: false,
      statutoryRule: rule,
      override: { kind: '', note: '', by: '', at: null },
      at: now,
      by,
    };
    await AlarmContract.updateOne({ _id: c._id }, { $set: { cancel: record, canceledBy: by, cancelReason: comment } });
    try {
      if (!subId) {
        await closeWithoutSubscription(c, { user: by, actor: 'homeowner' });
      } else {
        const s = requireStripe();
        await cancelStripeSubscription(s, subId, { cancellation_details: { comment } });
        // Service after the notice is not billed; arrears stay due (EXTRA-A1).
        try {
          voids = await voidOpenInvoices(s, subId, { after: noticeAt });
        } catch (err) {
          console.warn('[contracts] could not check open invoices', String(c._id), safeStripeMessage(err));
        }
        const sub = await retrieveSubscription(s, subId);
        await syncSubscription(await loadContract(c._id), sub, { actor: 'homeowner', actorName: by });
      }
    } catch (err) {
      await putBack({
        cancel: c.cancel || { ...record, when: '', initiatedBy: '', emailPending: false, statutoryRule: '', at: null, by: '' },
      });
      throw err;
    }
    await recordVoids(c, voids, { user: by, actor: 'homeowner', why: 'the client cancelled from the portal' });
  }
  await logContractEvent({
    contract: c,
    type: 'cancel_requested',
    actor: 'homeowner',
    actorName: by,
    message:
      eff === 'today'
        ? 'The client cancelled from the portal, effective today'
        : `The client cancelled from the portal, effective at the end of the paid period${effectiveAt ? ` (${effectiveAt.toISOString().slice(0, 10)})` : ''}`,
    meta: { effective: eff, refundRule: term.refundRule, ...(term.refundCents ? { refundCents: term.refundCents } : {}), ...(rule ? { statutoryRule: rule } : {}) },
  });
  return {
    contract: await AlarmContract.findById(c._id).lean(),
    effective: eff,
    effectiveAt,
    refundRule: term.refundRule,
    refundCents: term.refundCents,
    openCents: terms.openCents,
    monitored: terms.monitored,
    policy: terms.policy,
    statutory: terms.statutory,
    alreadyRequested: false,
  };
}

async function syncCancelRefundStatus(invoiceId, refundId, status) {
  try {
    const row = await ContractPayment.findOne({ stripeInvoiceId: invoiceId }).select('cancelRefunds').lean();
    const list = (row && Array.isArray(row.cancelRefunds) ? row.cancelRefunds : []);
    const i = list.findIndex((r) => r && r.refundId === refundId);
    if (i < 0 || list[i].status === status) return;
    const next = list.map((r, j) => (j === i ? { ...r, status } : r));
    await ContractPayment.updateOne({ _id: row._id }, { $set: { cancelRefunds: next } });
  } catch (err) {
    console.warn('[contracts] could not update a cancel refund record', invoiceId, refundId, err.message);
  }
}

// Refund webhooks (refund.updated / refund.failed): keep cancel.refundStatus
// in step with Stripe, give a failed refund its event and admin alert, and
// re-read the charge so the payment row's refunded amount stays net.
async function applyRefundUpdate(s, refundId, { actor = 'stripe' } = {}) {
  const refund = await s.refunds.retrieve(refundId);
  const contractId = refund && refund.metadata && refund.metadata.contractId;
  let c = null;
  if (contractId && mongoose.isValidObjectId(String(contractId))) c = await AlarmContract.findById(String(contractId)).lean();
  if (!c) c = await AlarmContract.findOne({ 'cancel.refundIds': refund.id }).lean();
  if (!c) return { ignored: 'unknown_contract' };
  const chargeId = idOf(refund.charge);
  if (chargeId) {
    const charge = await s.charges.retrieve(chargeId);
    await applyChargeRefund(s, charge, { actor });
  }
  // The per-invoice record a later finish nets out (a failed refund gave
  // nothing back, so it no longer counts).
  const invoiceId = refund.metadata && refund.metadata.invoiceId;
  if (invoiceId) await syncCancelRefundStatus(invoiceId, refund.id, mapRefundStatus(refund.status));
  const ids = (c.cancel && c.cancel.refundIds) || [];
  if (!ids.includes(refund.id)) return { handled: true, contractId: String(c._id), changed: false };
  const statuses = [];
  for (const id of ids) {
    const r = id === refund.id ? refund : await s.refunds.retrieve(id).catch(() => null);
    statuses.push(r ? mapRefundStatus(r.status) : 'pending');
  }
  const agg = statuses.includes('failed') ? 'failed' : statuses.includes('pending') ? 'pending' : 'succeeded';
  const failedNow = mapRefundStatus(refund.status) === 'failed';
  const reason = failedNow ? String(refund.failure_reason || 'unknown').replace(/_/g, ' ') : '';
  const $set = { 'cancel.refundStatus': agg };
  if (failedNow) $set['cancel.refundError'] = `Refund ${refund.id} failed: ${reason}`.slice(0, CANCEL_NOTE_MAX);
  const changed = agg !== (c.cancel.refundStatus || '');
  if (changed || failedNow) await AlarmContract.updateOne({ _id: c._id }, { $set });
  if (failedNow && !(await ContractEvent.exists({ contract: c._id, type: 'refund_failed', 'meta.refundId': refund.id }))) {
    await logContractEvent({
      contract: c,
      type: 'refund_failed',
      actor,
      message: `Refund of ${fmtCad(refund.amount)} failed at the bank (${reason})`,
      meta: { refundId: refund.id, cents: Number(refund.amount) || 0, kind: (refund.metadata && refund.metadata.kind) || '' },
    });
    try {
      await emails().sendAdminAlert({
        contract: c,
        alertKind: 'refund_failed',
        title: `${c.number}: a cancellation refund failed`,
        lines: [
          `Stripe reports that the refund of ${fmtCad(refund.amount)} failed (${reason}).`,
          'Contact the client for another way to return the money and note it on the contract.',
        ],
      });
    } catch (err) {
      console.warn('[contracts] refund alert email failed', String(c._id), err.message);
    }
  }
  return { handled: true, contractId: String(c._id), changed };
}

// invoice.payment_action_required (3-D Secure and similar): the client must
// confirm the payment on the hosted invoice page. Once per invoice attempt.
async function sendPaymentAction(c, payment, inv) {
  const meta = { kind: 'payment_action', invoiceId: payment.stripeInvoiceId, attemptCount: payment.attemptCount || 0 };
  if (await ContractEvent.exists({ contract: c._id, type: 'note', 'meta.kind': 'payment_action', 'meta.invoiceId': meta.invoiceId, 'meta.attemptCount': meta.attemptCount })) {
    return { ok: false, skipped: 'already_sent' };
  }
  const r = await emails().sendContractEmail({
    contract: c,
    kind: 'payment_action',
    data: {
      payment,
      amountCents: payment.amountDueCents || payment.totalCents || 0,
      dueAt: fromUnix(inv && inv.due_date) || payment.nextPaymentAttempt || null,
      invoiceUrl: payment.hostedInvoiceUrl || '',
    },
    actor: 'stripe',
  });
  await logContractEvent({
    contract: c,
    type: 'note',
    actor: 'stripe',
    message: `The bank asked the client to confirm the ${fmtCad(payment.amountDueCents || payment.totalCents)} payment${r && r.ok ? '; they were emailed the link' : ''}`,
    meta,
  });
  return r;
}

// ---------------------------------------------------------------------------
// Checkout completion + the double-subscription guard
// ---------------------------------------------------------------------------

// Refund every paid payment of one invoice. Basil removed invoice.charge /
// invoice.payment_intent, so the payment comes from invoicePayments: a
// PaymentIntent, or a bare charge when the payment type is 'charge'.
async function refundInvoice(s, invoiceId, { contractId = '' } = {}) {
  const list = await s.invoicePayments.list({ invoice: invoiceId, limit: 10 });
  const refunded = [];
  for (const ip of list.data || []) {
    const pay = ip.payment || {};
    const pi = pay.type === 'payment_intent' ? idOf(pay.payment_intent) : null;
    const charge = pay.type === 'charge' ? idOf(pay.charge) : null;
    if (!(pi || charge) || ip.status !== 'paid') continue;
    try {
      await s.refunds.create(
        { ...(pi ? { payment_intent: pi } : { charge }), reason: 'duplicate', metadata: { contractId: String(contractId), invoiceId } },
        { idempotencyKey: `dup-refund-${pi || charge}` }
      );
      refunded.push(pi || charge);
    } catch (err) {
      if (err && err.code === 'charge_already_refunded') continue;
      throw err;
    }
  }
  return refunded;
}

// A second subscription reached the contract (two Checkouts completed, or a
// stale session paid after staff cancelled): cancel it now, refund what it
// charged, tell staff. The contract keeps its original subscription.
async function handleDuplicateSubscription(s, c, session, subId) {
  const sub = await s.subscriptions.retrieve(subId).catch(() => null);
  if (sub && !['canceled', 'incomplete_expired'].includes(sub.status)) {
    await s.subscriptions.cancel(subId, { prorate: false, invoice_now: false });
  }
  const invoiceIds = new Set();
  if (session.invoice) invoiceIds.add(idOf(session.invoice));
  const invs = await s.invoices.list({ subscription: subId, limit: 10 });
  for (const inv of invs.data || []) if (inv.status === 'paid') invoiceIds.add(inv.id);
  const refunded = [];
  for (const invoiceId of invoiceIds) refunded.push(...(await refundInvoice(s, invoiceId, { contractId: c._id })));
  await logContractEvent({
    contract: c,
    type: 'alert',
    actor: 'stripe',
    message: `Duplicate subscription ${subId} cancelled${refunded.length ? ` and ${refunded.length} payment(s) refunded` : ''}; the contract keeps ${c.billing.subscriptionId}`,
    meta: { duplicateSubscriptionId: subId, sessionId: session.id, refunded },
  });
  await emails().sendAdminAlert({
    contract: c,
    alertKind: 'double_subscription',
    title: `Duplicate monitoring subscription cancelled (${c.number})`,
    lines: [
      `A second Stripe Checkout completed for ${c.number}.`,
      `The new subscription ${subId} was cancelled immediately${refunded.length ? ' and its payment refunded' : ''}.`,
      `The contract keeps subscription ${c.billing.subscriptionId}. Check the Stripe dashboard if anything looks off.`,
    ],
  });
  return { handled: true, contractId: String(c._id), duplicate: true };
}

// Link a completed subscription-mode Checkout Session to its contract (webhook
// or reconcile). Compare-and-set on an empty subscriptionId; if another
// subscription is already linked, that's the double-subscription guard.
async function linkCompletedSession(s, c, session, { actor = 'stripe' } = {}) {
  const subId = idOf(session.subscription);
  if (!subId) return { ignored: 'no_subscription' };
  const customerId = idOf(session.customer);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const current = attempt === 0 ? c : await loadContract(c._id);
    const linked = current.billing && current.billing.subscriptionId;
    if (linked && linked !== subId) return handleDuplicateSubscription(s, current, session, subId);
    const $set = { 'billing.subscriptionId': subId, 'billing.checkoutExpiresAt': null };
    if (customerId && !current.billing.customerId) $set['billing.customerId'] = customerId;
    const r = await AlarmContract.updateOne({ _id: c._id, 'billing.subscriptionId': { $in: [null, subId] } }, { $set });
    if (!r.matchedCount) continue; // lost a race; re-read and decide again
    const isNew = !linked;
    const sub = await retrieveSubscription(s, subId);
    await syncSubscription(await loadContract(c._id), sub, { actor });
    if (isNew) {
      await logContractEvent({
        contract: c,
        type: 'checkout_completed',
        actor,
        message: 'Payment set up through Stripe Checkout',
        meta: { sessionId: session.id, subscriptionId: subId },
      });
    }
    // The first invoice may have been paid before the link existed.
    if (session.invoice) await applyInvoice(s, idOf(session.invoice), { actor, eventType: 'invoice.paid', contract: await loadContract(c._id) });
    return { handled: true, contractId: String(c._id), linked: isNew };
  }
  return { ignored: 'link_conflict' };
}

// ---------------------------------------------------------------------------
// Invoices → ContractPayment
// ---------------------------------------------------------------------------

function contractIdFromInvoice(inv) {
  const details = (inv.parent && inv.parent.subscription_details) || inv.subscription_details || {};
  return (details.metadata && details.metadata.contractId) || (inv.metadata && inv.metadata.contractId) || null;
}

// Best-effort decline reason for a failed invoice ("Your card was declined.").
async function invoiceFailureMessage(s, inv) {
  try {
    let pi = null;
    if (inv.payment_intent) {
      pi = typeof inv.payment_intent === 'object' ? inv.payment_intent : await s.paymentIntents.retrieve(inv.payment_intent);
    } else {
      const list = await s.invoicePayments.list({ invoice: inv.id, limit: 10, expand: ['data.payment.payment_intent'] });
      const withPi = (list.data || [])
        .filter((ip) => ip.payment && ip.payment.payment_intent && typeof ip.payment.payment_intent === 'object')
        .sort((a, b) => (b.created || 0) - (a.created || 0));
      pi = withPi.length ? withPi[0].payment.payment_intent : null;
    }
    const e = pi && pi.last_payment_error;
    return (e && (e.message || e.decline_code || e.code)) || '';
  } catch {
    return '';
  }
}

// Upsert one invoice. Returns { payment, prev } (prev = the row before, null
// when created). The webhook and the reconciler both come through here, so a
// replay converges on the same row.
//
// Stale-read guard (see READ_AT): the write only applies when the stored row
// was read no later than this invoice was. A newer row makes the filtered
// upsert try an insert, which the unique stripeInvoiceId index refuses; a
// second refusal therefore means "stale", and the row is left as it is.
async function upsertPayment(s, c, inv) {
  const fields = paymentFromInvoice(inv);
  fields.contract = c._id;
  fields.amountMismatch = isAmountMismatch(fields, c);
  if (!fields.failureMessage && fields.status === 'open' && fields.attemptCount > 0) {
    fields.failureMessage = await invoiceFailureMessage(s, inv);
  }
  const readAt = readAtOf(inv);
  if (readAt) fields.stripeReadAt = readAt;
  const filter = readAt ? { stripeInvoiceId: inv.id, ...notNewerThan('stripeReadAt', readAt) } : { stripeInvoiceId: inv.id };
  const run = () =>
    ContractPayment.findOneAndUpdate(filter, { $set: fields }, { upsert: true, new: false, setDefaultsOnInsert: true }).lean();
  let prev;
  let stale = false;
  try {
    prev = await run();
  } catch (err) {
    if (err.code !== 11000) throw err;
    try {
      prev = await run(); // two upserts raced on insert; the second is an update now
    } catch (err2) {
      if (err2.code !== 11000 || !readAt) throw err2;
      stale = true; // a newer read already wrote this row
    }
  }
  const payment = await ContractPayment.findOne({ stripeInvoiceId: inv.id }).lean();
  // prev === payment for a stale read: nothing changed, nothing to log.
  return { payment, prev: stale ? payment : prev, stale };
}

// History lines for a payment row change (shared by webhook + reconcile).
async function logPaymentChange(c, payment, prev, { actor }) {
  let becamePaid = payment.status === 'paid' && payment.amountPaidCents > 0 && (!prev || prev.status !== 'paid');
  let newFailure = payment.status !== 'paid' && payment.attemptCount > 0 && payment.attempted &&
    (!prev || (prev.attemptCount || 0) < payment.attemptCount);
  // A row rebuilt from scratch (deleted rows re-synced by the reconciler)
  // looks "new", but its history lines were already written the first time.
  if (!prev && becamePaid) {
    becamePaid = !(await ContractEvent.exists({ contract: c._id, type: 'payment_succeeded', 'meta.invoiceId': payment.stripeInvoiceId }));
  }
  if (!prev && newFailure) {
    newFailure = !(await ContractEvent.exists({
      contract: c._id,
      type: 'payment_failed',
      'meta.invoiceId': payment.stripeInvoiceId,
      'meta.attemptCount': payment.attemptCount,
    }));
  }
  const label = payment.number ? `invoice ${payment.number}` : payment.stripeInvoiceId;
  if (becamePaid) {
    await logContractEvent({
      contract: c,
      type: 'payment_succeeded',
      actor,
      message: `Payment of ${fmtCad(payment.amountPaidCents)} received (${label})`,
      meta: { invoiceId: payment.stripeInvoiceId },
    });
  }
  if (newFailure) {
    await logContractEvent({
      contract: c,
      type: 'payment_failed',
      actor,
      message: `Payment of ${fmtCad(payment.amountDueCents || payment.totalCents)} failed (${label}, attempt ${payment.attemptCount})${payment.failureMessage ? `: ${payment.failureMessage}` : ''}`,
      meta: { invoiceId: payment.stripeInvoiceId, attemptCount: payment.attemptCount },
    });
  }
  if (payment.amountMismatch && (!prev || !prev.amountMismatch)) {
    await logContractEvent({
      contract: c,
      type: 'alert',
      actor,
      message: `${label} total ${fmtCad(payment.totalCents)} differs from the contract price ${fmtCad(c.pricing && c.pricing.totalCents)}`,
      meta: { invoiceId: payment.stripeInvoiceId },
    });
  }
  return { becamePaid, newFailure };
}

// invoice.* handler body (also used after linking a Checkout).
async function applyInvoice(s, invoiceId, { actor = 'stripe', eventType = '', contract = null } = {}) {
  const readAt = new Date();
  const inv = stampRead(await s.invoices.retrieve(invoiceId), readAt);
  const subId = getSubscriptionId(inv);
  let c =
    contract ||
    (await findContract({ subscriptionId: subId, contractId: contractIdFromInvoice(inv), customerId: idOf(inv.customer) }));
  if (!c) return { ignored: 'unknown_contract' };
  // Only the contract's own subscription bills it. A second subscription (two
  // Checkout tabs paid) still carries our contractId metadata and the same
  // customer, but it is cancelled + refunded by handleDuplicateSubscription:
  // its invoices must not become payment rows, receipts or history. Nothing
  // linked yet (the invoice beat checkout.session.completed): adopt the
  // subscription through syncSubscription's compare-and-set first, so exactly
  // one subscription wins, then check again.
  if (subId) {
    if (!(c.billing && c.billing.subscriptionId)) {
      await syncSubscription(c, await retrieveSubscription(s, subId), { actor });
      c = await loadContract(c._id);
    }
    if (c.billing.subscriptionId && c.billing.subscriptionId !== subId) return { ignored: 'other_subscription' };
  }
  const { payment, prev } = await upsertPayment(s, c, inv);
  const change = await logPaymentChange(c, payment, prev, { actor });
  await recomputeBillingAggregates(c._id);
  // The subscription status moves with the invoice (incomplete → active,
  // active ⇄ past_due); re-sync it so ordering of the two events doesn't matter.
  const moves = ['invoice.paid', 'invoice.payment_failed', 'invoice.payment_action_required'];
  if (subId && c.billing.subscriptionId === subId && moves.includes(eventType)) {
    await syncSubscription(await loadContract(c._id), await retrieveSubscription(s, subId), { actor });
  }
  if (eventType === 'invoice.payment_action_required' && payment.status === 'open') {
    await sendPaymentAction(c, payment, inv);
  }
  if (eventType === 'invoice.paid' && payment.status === 'paid' && payment.amountPaidCents > 0) {
    await resetFailedNotices(c._id);
    await sendReceiptForPayment(payment._id, { actor });
  }
  if (eventType === 'invoice.payment_failed' && payment.status === 'open') {
    await sendFailureForPayment(payment._id, { actor });
    if (change.newFailure && payment.attemptCount === 1) await alertPaymentFailed(c, payment);
  }
  return { handled: true, contractId: String(c._id) };
}

async function alertPaymentFailed(c, payment) {
  await emails().sendAdminAlert({
    contract: c,
    alertKind: 'payment_failed',
    title: `Monitoring payment failed (${c.number})`,
    lines: [
      `${fmtCad(payment.amountDueCents || payment.totalCents)} could not be charged${payment.number ? ` (invoice ${payment.number})` : ''}.`,
      payment.failureMessage ? `Reason: ${payment.failureMessage}` : '',
      payment.nextPaymentAttempt ? `Stripe retries automatically on ${new Date(payment.nextPaymentAttempt).toISOString().slice(0, 10)}.` : 'No automatic retry is scheduled.',
    ].filter(Boolean),
  });
}

// PaymentIntent → invoice id. Basil removed charge.invoice; invoicePayments
// can be filtered by the payment instead.
async function invoiceIdForPaymentIntent(s, paymentIntentId) {
  const list = await s.invoicePayments.list({ payment: { type: 'payment_intent', payment_intent: paymentIntentId }, limit: 1 });
  const ip = list.data && list.data[0];
  return ip ? idOf(ip.invoice) : null;
}

// Copy a charge's refunded amount onto its ContractPayment. Returns
// { ignored } or { handled, contractId, changed }.
async function applyChargeRefund(s, charge, { actor = 'stripe' } = {}) {
  const pi = idOf(charge.payment_intent);
  const invoiceId = (pi && (await invoiceIdForPaymentIntent(s, pi))) || idOf(charge.invoice); // legacy shape fallback
  if (!invoiceId) return { ignored: 'no_invoice' };
  let row = await ContractPayment.findOne({ stripeInvoiceId: invoiceId }).lean();
  if (!row) {
    const r = await applyInvoice(s, invoiceId, { actor });
    if (r.ignored) return r;
    row = await ContractPayment.findOne({ stripeInvoiceId: invoiceId }).lean();
    if (!row) return { ignored: 'unknown_contract' };
  }
  const refunded = Number(charge.amount_refunded) || 0;
  if ((row.amountRefundedCents || 0) === refunded) return { handled: true, contractId: String(row.contract), changed: false };
  await ContractPayment.updateOne({ _id: row._id }, { $set: { amountRefundedCents: refunded } });
  await recomputeBillingAggregates(row.contract);
  await logContractEvent({
    contract: row.contract,
    type: 'payment_refunded',
    actor,
    message: `${fmtCad(refunded)} refunded${row.number ? ` on invoice ${row.number}` : ''}`,
    meta: { invoiceId, paymentIntent: pi },
  });
  return { handled: true, contractId: String(row.contract), changed: true };
}

// ---------------------------------------------------------------------------
// Webhook entry point
// ---------------------------------------------------------------------------

const INVOICE_EVENTS = new Set([
  'invoice.finalized',
  'invoice.paid',
  'invoice.payment_failed',
  'invoice.payment_action_required',
  'invoice.voided',
  'invoice.marked_uncollectible',
]);
// Refunds issued by a cancel (§3.1) can still fail at the bank later.
const REFUND_EVENTS = new Set(['refund.updated', 'refund.failed']);
const SUBSCRIPTION_EVENTS = new Set([
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'customer.subscription.paused',
  'customer.subscription.resumed',
]);
const HANDLED_EVENTS = new Set([
  'checkout.session.completed',
  'checkout.session.expired',
  ...SUBSCRIPTION_EVENTS,
  ...INVOICE_EVENTS,
  'charge.refunded',
  ...REFUND_EVENTS,
]);

/**
 * Apply one verified Stripe event (called by routes/webhooks.js inside the
 * WebhookEvent claim, and by the reconciler on retries). Handles
 * checkout.session.completed (+ double-subscription guard),
 * checkout.session.expired, customer.subscription.created|updated|deleted,
 * invoice.finalized|paid|payment_failed|payment_action_required|voided|marked_uncollectible,
 * charge.refunded, refund.updated|failed. Anything else → { ignored: 'unhandled_type' }. Events for
 * objects with no matching contract → { ignored: 'unknown_contract' }.
 * Throws on transient failures so the webhook answers 500 and Stripe retries.
 * @param {import('stripe').Stripe.Event} event
 * @returns {Promise<{handled?: boolean, contractId?: string, ignored?: string}>}
 */
async function applyStripeEvent(event) {
  const type = event && event.type;
  if (!HANDLED_EVENTS.has(type)) return { ignored: 'unhandled_type' };
  const s = requireStripe();
  const obj = (event.data && event.data.object) || {};
  if (!obj.id) return { ignored: 'no_object' };

  if (type === 'checkout.session.completed' || type === 'checkout.session.expired') {
    const session = await s.checkout.sessions.retrieve(obj.id);
    if (session.mode !== 'subscription') return { ignored: 'not_subscription' };
    const c = await findContract({
      contractId: session.client_reference_id || (session.metadata && session.metadata.contractId),
      customerId: idOf(session.customer),
    });
    if (!c) return { ignored: 'unknown_contract' };
    if (type === 'checkout.session.expired') return expireSession(c, session, { actor: 'stripe' });
    if (session.status !== 'complete') return { ignored: 'not_complete' };
    return linkCompletedSession(s, c, session, { actor: 'stripe' });
  }

  if (SUBSCRIPTION_EVENTS.has(type)) {
    const sub = await retrieveSubscription(s, obj.id);
    const c = await findContract({
      subscriptionId: sub.id,
      contractId: sub.metadata && sub.metadata.contractId,
    });
    if (!c) return { ignored: 'unknown_contract' };
    const r = await syncSubscription(c, sub, { actor: 'stripe' });
    if (r.skipped) return { ignored: r.skipped };
    return { handled: true, contractId: String(c._id) };
  }

  if (INVOICE_EVENTS.has(type)) return applyInvoice(s, obj.id, { actor: 'stripe', eventType: type });

  if (REFUND_EVENTS.has(type)) return applyRefundUpdate(s, obj.id, { actor: 'stripe' });

  // charge.refunded
  const charge = await s.charges.retrieve(obj.id);
  return applyChargeRefund(s, charge, { actor: 'stripe' });
}

// checkout.session.expired (or the reconciler finding one): back to 'none',
// compare-and-set on this session so a newer session is never cleared.
async function expireSession(c, session, { actor = 'stripe' } = {}) {
  const r = await AlarmContract.updateOne(
    { _id: c._id, 'billing.checkoutSessionId': session.id, 'billing.status': 'checkout_open' },
    { $set: { 'billing.status': 'none', 'billing.checkoutSessionId': '', 'billing.checkoutExpiresAt': null } }
  );
  if (!r.modifiedCount) return { handled: true, contractId: String(c._id), changed: false };
  await afterBillingWrite(c._id, { actor });
  await logContractEvent({ contract: c, type: 'checkout_expired', actor, message: 'Checkout expired without payment', meta: { sessionId: session.id } });
  return { handled: true, contractId: String(c._id), changed: true };
}

// ---------------------------------------------------------------------------
// Reconcile
// ---------------------------------------------------------------------------

/**
 * Re-sync one contract from Stripe: subscription (status, period, card),
 * every invoice (auto-pagination) → ContractPayment upserts, link a completed
 * Checkout whose webhook never arrived, recompute aggregates. Each correction
 * logs a 'reconcile_fix' ContractEvent.
 * @param {object|string} contractOrId
 * @param {{actor?: 'stripe_reconciler'|'user'|'homeowner'|'system'}} [opts]
 * @returns {Promise<{fixes: number, payments: number, status: string}>}
 */
async function reconcileContract(contractOrId, { actor = 'stripe_reconciler' } = {}) {
  const s = requireStripe();
  let c = await loadContract(contractOrId);
  let fixes = 0;
  const fix = async (message, meta) => {
    fixes += 1;
    await logContractEvent({ contract: c, type: 'reconcile_fix', actor, message, meta });
  };

  // 1. Checkout sessions whose webhook never arrived.
  if (!c.billing.subscriptionId) {
    const sessions = [];
    if (c.billing.checkoutSessionId) {
      const one = await s.checkout.sessions.retrieve(c.billing.checkoutSessionId).catch(() => null);
      if (one) sessions.push(one);
    }
    if (c.billing.customerId) {
      const list = await s.checkout.sessions.list({ customer: c.billing.customerId, limit: 20 });
      for (const x of list.data || []) if (!sessions.some((y) => y.id === x.id)) sessions.push(x);
    }
    const mine = (x) => x.mode === 'subscription' && (!x.client_reference_id || x.client_reference_id === String(c._id));
    const complete = sessions.find((x) => mine(x) && x.status === 'complete' && x.subscription);
    if (complete) {
      const r = await linkCompletedSession(s, c, complete, { actor });
      if (r.handled) await fix(`Linked completed Checkout ${complete.id} (webhook missed)`, { sessionId: complete.id });
    } else if (c.billing.status === 'checkout_open' && c.billing.checkoutSessionId) {
      const open = sessions.find((x) => x.id === c.billing.checkoutSessionId);
      const pastExpiry = c.billing.checkoutExpiresAt && new Date(c.billing.checkoutExpiresAt).getTime() < Date.now();
      if ((open && open.status === 'expired') || (!open && pastExpiry)) {
        const r = await expireSession(c, { id: c.billing.checkoutSessionId }, { actor });
        if (r.changed) await fix('Cleared an expired Checkout session');
      }
    }
    c = await loadContract(c._id);
  }

  // 2. Subscription mirror.
  if (c.billing.subscriptionId) {
    const sub = await retrieveSubscription(s, c.billing.subscriptionId);
    const r = await syncSubscription(c, sub, { actor });
    if (r.changed && r.changed.length) await fix(`Subscription mirror corrected (${r.changed.join(', ')})`, { fields: r.changed });
    c = await loadContract(c._id);
  }

  // 3. Every invoice of the customer → ContractPayment.
  let payments = 0;
  if (c.billing.customerId) {
    let created = 0;
    let updated = 0;
    const now = Date.now();
    // Every invoice is stamped with the time the listing started: later pages
    // are at least that fresh, and a webhook read after it wins (READ_AT).
    const listedAt = new Date();
    for await (const raw of s.invoices.list({ customer: c.billing.customerId, limit: 100 })) {
      const inv = stampRead(raw, listedAt);
      if (inv.status === 'draft') continue; // not final yet; invoice.finalized brings it in
      // Invoices of any other subscription on this customer (a cancelled
      // duplicate) are not this contract's payments; see applyInvoice.
      const invSub = getSubscriptionId(inv);
      if (invSub && invSub !== c.billing.subscriptionId) continue;
      // An invoice of no subscription (a one-off fee) belongs to the contract
      // its metadata names, else to the customer's billed contract
      // (findContract): one household's agreements can share the customer
      // (§3.6), and each run must give it the same owner.
      if (!invSub) {
        const owner = await findContract({ contractId: contractIdFromInvoice(inv), customerId: c.billing.customerId });
        if (!owner || String(owner._id) !== String(c._id)) continue;
      }
      payments += 1;
      const { payment, prev } = await upsertPayment(s, c, inv);
      if (!prev) created += 1;
      else if (paymentDiffers(prev, payment)) updated += 1;
      else continue;
      const change = await logPaymentChange(c, payment, prev, { actor });
      // A webhook we never got: send the email it would have sent, if recent.
      if (change.becamePaid) await resetFailedNotices(c._id);
      if (change.becamePaid && payment.paidAt && now - new Date(payment.paidAt).getTime() < RECONCILE_EMAIL_WINDOW_MS) {
        await sendReceiptForPayment(payment._id, { actor });
      }
      // A failure notice is still useful while Stripe is retrying (the claim
      // keeps it to one per invoice); older open invoices are left alone.
      if (change.newFailure && payment.status === 'open' &&
          (!payment.invoiceCreatedAt || now - new Date(payment.invoiceCreatedAt).getTime() < FAILURE_EMAIL_MAX_AGE_MS)) {
        await sendFailureForPayment(payment._id, { actor });
      }
    }
    if (created || updated) await fix(`Payments re-synced from Stripe (${created} added, ${updated} updated)`, { created, updated });

    // 4. Refunds. Only refunded charges need the invoice lookup.
    let refundFixes = 0;
    for await (const ch of s.charges.list({ customer: c.billing.customerId, limit: 100 })) {
      if (!(ch.amount_refunded > 0)) continue;
      const r = await applyChargeRefund(s, ch, { actor });
      if (r.changed) refundFixes += 1;
    }
    if (refundFixes) await fix(`Refunds re-synced from Stripe (${refundFixes})`);
  }

  await recomputeBillingAggregates(c._id);
  await AlarmContract.updateOne({ _id: c._id }, { $set: { 'billing.lastReconciledAt': new Date() } });
  await afterBillingWrite(c._id, { actor });
  const final = await AlarmContract.findById(c._id).select('status').lean();
  return { fixes, payments, status: final ? final.status : c.status };
}

function paymentDiffers(a, b) {
  const keys = ['status', 'attemptCount', 'amountPaidCents', 'amountRemainingCents', 'totalCents', 'number', 'missed', 'amountMismatch'];
  if (keys.some((k) => (a[k] ?? null) !== (b[k] ?? null))) return true;
  return !sameTime(a.paidAt, b.paidAt) || !sameTime(a.periodEnd, b.periodEnd);
}

/**
 * Recompute billing.{firstPaidAt,lastPaidAt,paidCount,totalPaidCents,
 * totalTaxCents,failedCount,missedCount,missedOpenCents,consecutiveMissed,
 * lastFailureAt,lastFailureMessage} from ContractPayment and $set them.
 * @param {string} contractId
 * @returns {Promise<object>} the aggregates written
 */
async function recomputeBillingAggregates(contractId) {
  const readAggregates = async () => {
    const rows = await ContractPayment.find({ contract: contractId })
      .select('status attempted attemptCount amountPaidCents amountRefundedCents amountRemainingCents amountDueCents totalCents taxCents paidAt periodStart periodEnd invoiceCreatedAt failureMessage updatedAt missed')
      .lean();
    return { rows, agg: computeAggregates(rows) };
  };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  let { rows, agg } = await readAggregates();
  // Keep the stored per-row flag honest too (isMissed may have been refined).
  const fixMissed = rows.filter((r) => Boolean(r.missed) !== isMissed(r));
  for (const r of fixMissed) await ContractPayment.updateOne({ _id: r._id }, { $set: { missed: isMissed(r) } });
  // Two recomputes can interleave (webhook + reconciler): one reads the rows
  // before the other's payment write and then writes last. So after writing,
  // read again; if the rows moved meanwhile, write the newer answer. The last
  // writer always re-checks after its own write, so the stored value settles
  // on the current rows.
  for (let i = 0; i < 3; i += 1) {
    const $set = {};
    for (const [k, v] of Object.entries(agg)) $set[`billing.${k}`] = v;
    await AlarmContract.updateOne({ _id: contractId }, { $set });
    const again = (await readAggregates()).agg;
    if (same(again, agg)) break;
    agg = again;
  }
  return agg;
}

// ---------------------------------------------------------------------------
// Receipt / failure emails behind the ContractPayment claims
// ---------------------------------------------------------------------------

// Claim → send → sentAt. A failed send releases the claim (claimedAt null +
// error) for the reconciler to retry (≤ MAX_EMAIL_ATTEMPTS). A send the gates
// skipped ('disabled' / 'no_recipient') keeps its claim with error
// 'skipped:<reason>' and is final — only force (admin button) re-sends it.
// 'resend_not_configured' (Alarm Monitoring email goes through Resend only)
// is not a failed try: the claim is released with the attempt count it had
// before this claim and error 'resend_not_configured', which retryPendingEmails
// also picks up once Resend is set up; the email still gets all
// MAX_EMAIL_ATTEMPTS real tries.
async function sendWithClaim(paymentId, field, kind, { force = false, actor = 'system', user = '', data }) {
  const now = new Date();
  const stale = new Date(now.getTime() - EMAIL_CLAIM_STALE_MS);
  const f = (k) => `${field}.${k}`;
  const filter = force
    ? {
        _id: paymentId,
        $or: [{ [f('claimedAt')]: null }, { [f('claimedAt')]: { $lt: stale } }, { [f('sentAt')]: { $ne: null } }, { [f('error')]: { $nin: ['', null] } }],
      }
    : {
        _id: paymentId,
        [f('sentAt')]: null,
        [f('attempts')]: { $not: { $gte: MAX_EMAIL_ATTEMPTS } },
        $or: [{ [f('claimedAt')]: null }, { [f('claimedAt')]: { $lt: stale }, [f('error')]: { $in: ['', null] } }],
      };
  const claimed = await ContractPayment.findOneAndUpdate(
    filter,
    { $set: { [f('claimedAt')]: now, [f('error')]: '' }, $inc: { [f('attempts')]: 1 } },
    { new: true }
  ).lean();
  if (!claimed) {
    const row = await ContractPayment.findById(paymentId).select(field).lean();
    if (!row) return { ok: false, error: 'not_found' };
    const claim = row[field] || {};
    return { ok: false, skipped: claim.sentAt ? 'already_sent' : String(claim.error || '').startsWith('skipped:') ? claim.error.slice(8) : 'claimed' };
  }
  const contract = await AlarmContract.findById(claimed.contract).lean();
  if (!contract) {
    await ContractPayment.updateOne({ _id: paymentId }, { $set: { [f('error')]: 'skipped:no_contract' } });
    return { ok: false, skipped: 'no_contract' };
  }
  let r;
  try {
    r = await emails().sendContractEmail({ contract, kind, data: data(claimed), force, actor, actorName: user });
  } catch (err) {
    r = { ok: false, error: err.message }; // sendContractEmail shouldn't throw; belt and braces
  }
  if (r.ok) {
    await ContractPayment.updateOne({ _id: paymentId }, { $set: { [f('sentAt')]: new Date(), [f('error')]: '' } });
  } else if (r.skipped === 'disabled' || r.skipped === 'no_recipient') {
    await ContractPayment.updateOne({ _id: paymentId }, { $set: { [f('error')]: `skipped:${r.skipped}` } });
  } else if (r.skipped === 'resend_not_configured') {
    // `claimed` holds the count after this claim's $inc.
    const before = Math.max(0, Number((claimed[field] || {}).attempts || 1) - 1);
    await ContractPayment.updateOne(
      { _id: paymentId },
      { $set: { [f('claimedAt')]: null, [f('error')]: 'resend_not_configured', [f('attempts')]: before } }
    );
  } else {
    await ContractPayment.updateOne(
      { _id: paymentId },
      { $set: { [f('claimedAt')]: null, [f('error')]: String(r.error || r.skipped || 'send_failed').slice(0, 300) } }
    );
  }
  return { ok: Boolean(r.ok), ...(r.skipped ? { skipped: r.skipped } : {}), ...(r.error ? { error: r.error } : {}) };
}

/**
 * Send (or re-send) the receipt email for one ContractPayment through its
 * receiptEmail claim. force:true (admin "Email receipt") ignores the toggles
 * and an earlier sentAt.
 * @param {string} paymentId
 * @param {{force?: boolean, actor?: string, user?: string}} [opts]
 * @returns {Promise<{ok: boolean, skipped?: string, error?: string}>}
 */
async function sendReceiptForPayment(paymentId, { force = false, actor = 'system', user = '' } = {}) {
  const row = await ContractPayment.findById(paymentId).select('status').lean();
  if (!row) return { ok: false, error: 'not_found' };
  if (row.status !== 'paid') return { ok: false, skipped: 'not_paid' };
  return sendWithClaim(paymentId, 'receiptEmail', 'receipt', { force, actor, user, data: (payment) => ({ payment }) });
}

/** Failed-payment email for one ContractPayment (failureEmail claim, once per invoice). */
async function sendFailureForPayment(paymentId, { force = false, actor = 'system', user = '' } = {}) {
  const row = await ContractPayment.findById(paymentId).select('status').lean();
  if (!row) return { ok: false, error: 'not_found' };
  if (row.status !== 'open') return { ok: false, skipped: 'not_open' };
  return sendWithClaim(paymentId, 'failureEmail', 'payment_failed', {
    force,
    actor,
    user,
    data: (payment) => ({ payment, failureMessage: payment.failureMessage || '', nextAttemptAt: payment.nextPaymentAttempt || null }),
  });
}

// Reconciler: email claims that failed (or crashed) and still have attempts
// left, and those held while Resend was not configured (error
// 'resend_not_configured', attempts uncounted by sendWithClaim). A row no
// send was ever tried for (attempts 0, no error: an older invoice the
// reconciler brought in) is never picked up. Nothing to do while Resend is
// not configured: the held rows wait and go out on the first run after.
async function retryPendingEmails({ limit = 50, now = new Date(), actor = 'stripe_reconciler' } = {}) {
  if (!mailer().isConfiguredFor('monitoring')) return 0;
  const stale = new Date(now.getTime() - EMAIL_CLAIM_STALE_MS);
  const pending = (field, status) => ({
    status,
    [`${field}.sentAt`]: null,
    [`${field}.attempts`]: { $lt: MAX_EMAIL_ATTEMPTS },
    $and: [
      { $or: [{ [`${field}.attempts`]: { $gt: 0 } }, { [`${field}.error`]: 'resend_not_configured' }] },
      { $or: [{ [`${field}.claimedAt`]: null }, { [`${field}.claimedAt`]: { $lt: stale }, [`${field}.error`]: { $in: ['', null] } }] },
    ],
  });
  let retried = 0;
  const receipts = await ContractPayment.find(pending('receiptEmail', 'paid')).select('_id').limit(limit).lean();
  for (const r of receipts) {
    await sendReceiptForPayment(r._id, { actor });
    retried += 1;
  }
  const failures = await ContractPayment.find(pending('failureEmail', 'open')).select('_id').limit(limit).lean();
  for (const r of failures) {
    await sendFailureForPayment(r._id, { actor });
    retried += 1;
  }
  retried += await retryCancelEmails({ limit, now, actor });
  return retried;
}

// The cancel email is retried for a week after the cancellation.
const CANCEL_EMAIL_RETRY_MS = 7 * DAY_MS;

/**
 * Reconciler: THE cancel email (§3.4) when it failed (a provider outage) or
 * was held while Resend was not configured. Candidates: the cancel record
 * says it is not sent and nobody holds it (cancel.notified false,
 * cancel.emailPending false: written by this release's cancel paths only),
 * for a cancellation recorded (or a service ended) in the last 7 days and
 * settled for 10 minutes (a staff cancel still running sends its own).
 * At most MAX_EMAIL_ATTEMPTS real failures (email_failed events since the
 * cancellation; a skip while Resend is not configured logs none). An email
 * that went out but whose record was lost (an email_sent event) is only
 * marked sent. sendCancelEmail keeps one send per contract at a time.
 * @param {{limit?: number, now?: Date, actor?: string}} [opts]
 * @returns {Promise<number>} emails tried
 */
async function retryCancelEmails({ limit = 50, now = new Date(), actor = 'stripe_reconciler' } = {}) {
  const since = new Date(now.getTime() - CANCEL_EMAIL_RETRY_MS);
  const settled = new Date(now.getTime() - EMAIL_CLAIM_STALE_MS);
  const rows = await AlarmContract.find({
    'cancel.notified': false,
    'cancel.emailPending': false,
    'billing.status': { $ne: 'incomplete_expired' },
    $or: [{ 'cancel.at': { $gte: since, $lte: settled } }, { status: 'canceled', 'billing.endedAt': { $gte: since, $lte: settled } }],
  })
    .select('_id status cancel replacedBy billing.endedAt')
    .limit(limit)
    .lean();
  let tried = 0;
  for (const c of rows) {
    const from = toDate(c.cancel && c.cancel.at) || toDate(c.billing && c.billing.endedAt) || since;
    const events = await ContractEvent.find({ contract: c._id, type: { $in: ['email_sent', 'email_failed'] }, 'meta.kind': 'canceled', createdAt: { $gte: from } })
      .select('type')
      .lean();
    if (events.some((e) => e.type === 'email_sent')) {
      await AlarmContract.updateOne({ _id: c._id, 'cancel.notified': false }, { $set: { 'cancel.notified': true } });
      continue;
    }
    if (events.filter((e) => e.type === 'email_failed').length >= MAX_EMAIL_ATTEMPTS) continue;
    await sendCancelEmail(c._id, { variant: c.replacedBy ? 'restart' : '', actor });
    tried += 1;
  }
  return tried;
}

// ---------------------------------------------------------------------------
// Pure helpers (Stripe track)
// ---------------------------------------------------------------------------

/** success / cancel URLs for a contract's Checkout (pure). */
function checkoutUrls(contractId) {
  const base = `${env.appUrl}/portal/pay?contract=${encodeURIComponent(String(contractId))}`;
  return {
    // {CHECKOUT_SESSION_ID} is a Stripe template literal, left unencoded.
    success_url: `${base}&checkout=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${base}&checkout=cancel`,
  };
}

/**
 * Pure: how a Checkout for `contract` must be priced, given the configured
 * package + tax (`catalog` = { unitCents, taxBps }; omitted = no comparison).
 *   'catalog'  no snapshot, or the snapshot equals the catalog → the catalog price id
 *   'snapshot' the unit price differs, or the key is not in the catalog
 *              (catalog.unitCents missing: a custom plan or a removed plan)
 *              → an inline price at the signed amount
 * @throws invalid_state (err.taxChanged = {from, to} in basis points) when the
 *   TAX RATE differs from the signed agreement: the homeowner agreed to one
 *   rate and the tax line of a Stripe invoice cannot honour another.
 */
function checkoutPriceMode(contract, catalog) {
  const snap = (contract && contract.pricing) || {};
  if (!catalog || snap.unitCents == null) return 'catalog';
  const from = snap.taxBps == null ? Number(catalog.taxBps) : Number(snap.taxBps);
  const to = Number(catalog.taxBps);
  if (from !== to) {
    throw contractError(
      'invalid_state',
      `The tax rate changed since this agreement was signed (${formatTaxRate(from)} → ${formatTaxRate(to)}); update the agreement or the tax setting before taking payment`,
      { taxChanged: { from, to } }
    );
  }
  if (catalog.unitCents == null) return 'snapshot';
  return Number(snap.unitCents) === Number(catalog.unitCents) ? 'catalog' : 'snapshot';
}

/**
 * Checkout Session params (pure). Always `customer`, never `customer_email`, so
 * every session of a contract hangs off one customer and the
 * double-subscription guard can key on it. The price comes from the stored
 * package, never from the request — and from the stored SNAPSHOT when
 * `catalog` ({ unitCents, taxBps, productId, currency }) says the configured
 * price moved since signing or the plan is not a catalog plan
 * (checkoutPriceMode): then the line item is an inline price_data at
 * contract.pricing.unitCents on catalog.productId (the plan's own product, or
 * the shared custom-plan product). The subscription description names the
 * service, plan and agreement number, never a company (customer-visible).
 * @throws invalid_state (tax changed) | stripe_catalog_mismatch (snapshot price needed but no product id)
 */
function buildCheckoutSessionParams({ contract, customerId, priceId, taxRateId, nowMs = Date.now(), catalog = null }) {
  const id = String(contract._id);
  const planLabel = labelsFor(contract).packageLabel || String(contract.package || '');
  const snap = contract.pricing || {};
  const mode = checkoutPriceMode(contract, catalog);
  // Derived from the minute bucket so a same-minute retry sends identical
  // params (the idempotency key is per minute too).
  const expiresAt = (Math.floor(nowMs / 60000) + 1) * 60 + SESSION_TTL_S;
  const meta = { contractId: id, contractNumber: contract.number || '', package: contract.package };
  let lineItem;
  if (mode === 'snapshot') {
    if (!catalog.productId) {
      throw contractError('stripe_catalog_mismatch', 'Online payment is temporarily unavailable (the Stripe product for this package could not be resolved)', {
        problems: [`${planLabel}: no Stripe product to attach the signed price to`],
      });
    }
    meta.pricedFrom = 'snapshot';
    meta.signedUnitCents = String(snap.unitCents);
    lineItem = {
      price_data: {
        currency: String(snap.currency || catalog.currency || 'cad').toLowerCase(),
        product: catalog.productId,
        unit_amount: Number(snap.unitCents),
        recurring: { interval: 'month' },
        tax_behavior: 'exclusive',
      },
      quantity: 1,
      tax_rates: [taxRateId],
    };
  } else {
    lineItem = { price: priceId, quantity: 1, tax_rates: [taxRateId] };
  }
  return {
    mode: 'subscription',
    customer: customerId,
    client_reference_id: id,
    metadata: meta,
    line_items: [lineItem],
    subscription_data: {
      metadata: meta,
      description: `Alarm monitoring – ${planLabel} – ${contract.number || id}`,
    },
    expires_at: expiresAt,
    ...checkoutUrls(id),
  };
}

/** Subscription → billing.* mirror fields (pure; basil + legacy). */
function subscriptionFields(sub) {
  const item = sub.items && sub.items.data && sub.items.data[0];
  const pm = sub.default_payment_method && typeof sub.default_payment_method === 'object' ? sub.default_payment_method : null;
  const card = pm && pm.card;
  const out = {
    status: mapStripeSubStatus(sub.status),
    priceId: (item && item.price && item.price.id) || '',
    startedAt: fromUnix(sub.start_date),
    currentPeriodStart: getPeriodStart(sub),
    currentPeriodEnd: getPeriodEnd(sub),
    cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
    canceledAt: fromUnix(sub.canceled_at),
    endedAt: fromUnix(sub.ended_at),
  };
  // Only overwrite the card when Stripe gave us one (an unexpanded id or a
  // non-card method leaves the last known card alone).
  if (card) {
    out.pmBrand = card.brand || '';
    out.pmLast4 = card.last4 || '';
    out.pmExpMonth = card.exp_month || null;
    out.pmExpYear = card.exp_year || null;
  }
  return out;
}

/** Subscription invoice total ≠ the contract's agreed monthly total (pure). */
function isAmountMismatch(payment, contract) {
  const expected = contract && contract.pricing && contract.pricing.totalCents;
  if (expected == null) return false;
  if (!['subscription_create', 'subscription_cycle'].includes(payment.billingReason)) return false;
  return Number(payment.totalCents) !== Number(expected);
}

/**
 * Billing aggregates from a contract's ContractPayment rows (pure).
 *  - paid: status paid with money left after refunds; totals are net of refunds
 *    (tax prorated on partial refunds)
 *  - failedCount: invoices with at least one failed attempt (open/uncollectible
 *    after an attempt, or paid on a retry)
 *  - missed (critique #16): per billing period, isMissed()
 *  - consecutiveMissed: newest-first run of missed periods; a period still
 *    waiting for its first attempt is skipped, a paid period ends the run
 *  - lastFailure*: the newest invoice that had a failed attempt (time = when
 *    the row last changed while unpaid, else its invoice date)
 */
function computeAggregates(rows = []) {
  const live = rows.filter((r) => r.status !== 'void' && r.status !== 'draft');
  const agg = {
    firstPaidAt: null,
    lastPaidAt: null,
    paidCount: 0,
    totalPaidCents: 0,
    totalTaxCents: 0,
    failedCount: 0,
    missedCount: 0,
    missedOpenCents: 0,
    consecutiveMissed: 0,
    lastFailureAt: null,
    lastFailureMessage: '',
  };
  const t = (d) => (d ? new Date(d).getTime() : 0);
  let lastFailure = null;
  for (const r of live) {
    const paid = Number(r.amountPaidCents) || 0;
    const refunded = Math.min(Number(r.amountRefundedCents) || 0, paid);
    if (r.status === 'paid' && paid - refunded > 0) {
      agg.paidCount += 1;
      agg.totalPaidCents += paid - refunded;
      const tax = Number(r.taxCents) || 0;
      agg.totalTaxCents += refunded ? Math.round((tax * (paid - refunded)) / paid) : tax;
      if (r.paidAt) {
        if (!agg.firstPaidAt || t(r.paidAt) < t(agg.firstPaidAt)) agg.firstPaidAt = new Date(r.paidAt);
        if (!agg.lastPaidAt || t(r.paidAt) > t(agg.lastPaidAt)) agg.lastPaidAt = new Date(r.paidAt);
      }
    }
    const attempts = Number(r.attemptCount) || 0;
    const hadFailure = r.status === 'paid' ? attempts > 1 : attempts > 0 || Boolean(r.attempted);
    if (hadFailure) {
      agg.failedCount += 1;
      if (!lastFailure || t(r.invoiceCreatedAt) > t(lastFailure.invoiceCreatedAt)) lastFailure = r;
    }
    if (isMissed(r)) {
      agg.missedCount += 1;
      agg.missedOpenCents += Number(r.amountRemainingCents) || 0;
    }
  }
  if (lastFailure) {
    agg.lastFailureAt = new Date((lastFailure.status !== 'paid' && lastFailure.updatedAt) || lastFailure.invoiceCreatedAt || Date.now());
    agg.lastFailureMessage = lastFailure.failureMessage || '';
  }
  // Group by billing period (one invoice per period normally; a re-issued
  // invoice for the same period must not count twice).
  const periods = new Map();
  for (const r of live) {
    const key = t(r.periodStart) || t(r.invoiceCreatedAt);
    const p = periods.get(key) || { key, missed: false, paid: false };
    if (isMissed(r)) p.missed = true;
    if (r.status === 'paid') p.paid = true;
    periods.set(key, p);
  }
  for (const p of [...periods.values()].sort((a, b) => b.key - a.key)) {
    if (p.missed && !p.paid) agg.consecutiveMissed += 1;
    else if (p.paid) break;
    // neither: open and not attempted yet — skip, don't break the run
  }
  return agg;
}

// ---------------------------------------------------------------------------
// Pure helpers (foundation) — handle both basil (2025-03-31+) and legacy shapes
// ---------------------------------------------------------------------------

const idOf = (x) => (x && typeof x === 'object' ? x.id || null : x || null);
const fromUnix = (s) => (s ? new Date(Number(s) * 1000) : null);

/** Subscription id of an invoice: basil parent.subscription_details.subscription, else legacy invoice.subscription. */
function getSubscriptionId(inv) {
  if (!inv) return null;
  const details = inv.parent && inv.parent.subscription_details;
  if (details && details.subscription) return idOf(details.subscription);
  return idOf(inv.subscription);
}

/** Current period end of a subscription: basil items.data[0].current_period_end, else legacy top level. @returns {Date|null} */
function getPeriodEnd(sub) {
  if (!sub) return null;
  const item = sub.items && sub.items.data && sub.items.data[0];
  return fromUnix((item && item.current_period_end) || sub.current_period_end);
}

/** Same for the period start. @returns {Date|null} */
function getPeriodStart(sub) {
  if (!sub) return null;
  const item = sub.items && sub.items.data && sub.items.data[0];
  return fromUnix((item && item.current_period_start) || sub.current_period_start);
}

/** Tax on an invoice: basil total_taxes[].amount, else total_tax_amounts[].amount, else legacy `tax`. */
function getInvoiceTaxCents(inv) {
  if (!inv) return 0;
  const sum = (arr) => arr.reduce((n, t) => n + (Number(t && t.amount) || 0), 0);
  if (Array.isArray(inv.total_taxes)) return sum(inv.total_taxes);
  if (Array.isArray(inv.total_tax_amounts)) return sum(inv.total_tax_amounts);
  return Number(inv.tax) || 0;
}

/**
 * Was this payment missed? Money still owing AND either uncollectible or an
 * open invoice Stripe already tried to charge. (Per billing period, not per
 * retry attempt.)
 * @param {{status: string, attempted?: boolean, attemptCount?: number, amountRemainingCents?: number}} p
 */
function isMissed(p) {
  if (!p || !(Number(p.amountRemainingCents) > 0)) return false;
  if (p.status === 'uncollectible') return true;
  return p.status === 'open' && (Boolean(p.attempted) || Number(p.attemptCount) > 0);
}

/**
 * Stripe invoice → ContractPayment fields (without `contract`, amountRefundedCents,
 * amountMismatch or the email claims, which the caller owns).
 * Service period comes from the first line item when present (a
 * subscription_create invoice has period_start === period_end).
 * @param {import('stripe').Stripe.Invoice} inv
 * @returns {object}
 */
// The invoice line that bills the subscription (basil: parent.type
// 'subscription_item_details'; older API versions: type 'subscription').
// Its period is the service period; a one-off line (an invoice item, e.g. a
// fee added to the invoice) has a zero-length or unrelated period.
function subscriptionLine(inv) {
  const lines = (inv && inv.lines && inv.lines.data) || [];
  return (
    lines.find((l) => l && l.parent && (l.parent.type === 'subscription_item_details' || l.parent.subscription_item_details)) ||
    lines.find((l) => l && (l.type === 'subscription' || l.subscription_item)) ||
    lines[0] ||
    null
  );
}

function paymentFromInvoice(inv) {
  const line = subscriptionLine(inv);
  const period = (line && line.period) || {};
  const p = {
    stripeInvoiceId: inv.id,
    stripeCustomerId: idOf(inv.customer) || '',
    stripeSubscriptionId: getSubscriptionId(inv) || '',
    number: inv.number || '',
    status: inv.status || 'draft',
    billingReason: inv.billing_reason || '',
    attempted: Boolean(inv.attempted),
    attemptCount: Number(inv.attempt_count) || 0,
    nextPaymentAttempt: fromUnix(inv.next_payment_attempt),
    subtotalCents: Number(inv.subtotal) || 0,
    taxCents: getInvoiceTaxCents(inv),
    totalCents: Number(inv.total) || 0,
    amountDueCents: Number(inv.amount_due) || 0,
    amountPaidCents: Number(inv.amount_paid) || 0,
    amountRemainingCents: Number(inv.amount_remaining) || 0,
    currency: inv.currency || 'cad',
    periodStart: fromUnix(period.start || inv.period_start),
    periodEnd: fromUnix(period.end || inv.period_end),
    invoiceCreatedAt: fromUnix(inv.created),
    paidAt: fromUnix(inv.status_transitions && inv.status_transitions.paid_at),
    hostedInvoiceUrl: inv.hosted_invoice_url || '',
    invoicePdfUrl: inv.invoice_pdf || '',
    failureMessage: (inv.last_finalization_error && inv.last_finalization_error.message) || '',
  };
  p.missed = isMissed(p);
  return p;
}

module.exports = {
  createCheckoutForContract,
  createBillingPortalSession,
  cancelSubscription,
  cancelWithoutSubscription,
  // §3 cancel / refunds / the one cancel email
  cancelContract,
  cancelPreview,
  scheduleCustomerCancel,
  sendCancelEmail,
  cancelEmailData,
  customerCancelTerms,
  refundOptions,
  planRefunds,
  openInvoicesOf,
  paidThroughOf,
  isMonitoringRow,
  movePaymentsToReplaced,
  summarizeRefunds,
  HANDLED_EVENTS,
  applyStripeEvent,
  reconcileContract,
  recomputeBillingAggregates,
  afterBillingWrite,
  sendReceiptForPayment,
  // The household test of a shared customer (§3.6), pure: also read by
  // scripts/stripeSharedCustomers.js.
  signerEmailsOf,
  sameSigners,
  // Stripe-track extras (reconciler, admin "Email failure notice", tests)
  sendFailureForPayment,
  retryPendingEmails,
  retryCancelEmails,
  checkoutUrls,
  buildCheckoutSessionParams,
  checkoutPriceMode,
  catalogFor,
  subscriptionFields,
  isAmountMismatch,
  computeAggregates,
  // internal steps, exported for the stubbed-client tests
  _internal: {
    refundInvoice,
    invoiceIdForPaymentIntent,
    findContract,
    customerShare,
    ensureCustomer,
    resetFailedNotices,
    issueRefunds,
    voidOpenInvoices,
    mapRefundStatus,
    cancelChoiceFrom,
    noticeFor,
    unusedPart,
    signedUnitCents,
  },
  // activation hook seam (welcome packet); tests swap it
  _hooks: hooks,
  getSubscriptionId,
  getPeriodEnd,
  getPeriodStart,
  getInvoiceTaxCents,
  isMissed,
  paymentFromInvoice,
};
