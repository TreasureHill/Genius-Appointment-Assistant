/**
 * Contract state machine: status derivation, forward-only envelope ranks,
 * Stripe status mapping, action guards, the webhook dedupe decision and the
 * AlarmContract model helpers. No DB or network.
 */
const assert = require('assert');
const { t, group, done } = require('./contractHarness')(__filename);
const S = require('../contracts/status');
const { decideOnExisting, STALE_MS } = require('../contracts/webhookEvents');
const { lotActorFor, MILESTONE_TYPES } = require('../contracts/eventLogger');
const AlarmContract = require('../../models/AlarmContract');
const ContractDocument = require('../../models/ContractDocument');

const c = (envelopeStatus, billingStatus, extra = {}) => {
  const o = { envelope: { status: envelopeStatus }, billing: { status: billingStatus }, signingMode: 'remote', ...extra };
  o.status = S.deriveContractStatus(o);
  return o;
};

group('deriveContractStatus');
t('envelope half', () => {
  assert.strictEqual(S.deriveContractStatus({}), 'draft');
  assert.strictEqual(S.deriveContractStatus({ envelope: { status: null } }), 'draft');
  assert.strictEqual(S.deriveContractStatus({ envelope: { status: 'created' } }), 'draft');
  assert.strictEqual(S.deriveContractStatus({ envelope: { status: 'sent' } }), 'sent');
  assert.strictEqual(S.deriveContractStatus({ envelope: { status: 'delivered' } }), 'sent');
  assert.strictEqual(S.deriveContractStatus({ envelope: { status: 'declined' } }), 'declined');
  assert.strictEqual(S.deriveContractStatus({ envelope: { status: 'voided' } }), 'voided');
  assert.strictEqual(S.deriveContractStatus({ envelope: { status: 'completed' } }), 'awaiting_payment');
});
t('signed but not paying yet stays awaiting_payment', () => {
  for (const b of ['none', 'checkout_open', 'incomplete']) {
    assert.strictEqual(c('completed', b).status, 'awaiting_payment', b);
  }
});
t('billing half wins once a subscription exists', () => {
  assert.strictEqual(c('completed', 'active').status, 'active');
  assert.strictEqual(c('completed', 'past_due').status, 'past_due');
  assert.strictEqual(c('completed', 'unpaid').status, 'unpaid');
  assert.strictEqual(c('completed', 'canceled').status, 'canceled');
  assert.strictEqual(c('completed', 'incomplete_expired').status, 'canceled');
  assert.strictEqual(c('completed', 'paused').status, 'past_due');
});
t('every derived value is a known status with meta', () => {
  for (const e of [null, ...S.ENVELOPE_STATUSES]) {
    for (const b of S.BILLING_STATUSES) {
      const s = c(e, b).status;
      assert.ok(S.CONTRACT_STATUSES.includes(s), `${e}/${b} → ${s}`);
      assert.ok(S.CONTRACT_STATUS_META[s].label && S.CONTRACT_STATUS_META[s].badge);
    }
  }
});

group('envelope ranks (forward only)');
t('moves forward, never back', () => {
  assert.strictEqual(S.canAdvanceEnvelope(null, 'sent'), true);
  assert.strictEqual(S.canAdvanceEnvelope('sent', 'delivered'), true);
  assert.strictEqual(S.canAdvanceEnvelope('delivered', 'completed'), true);
  assert.strictEqual(S.canAdvanceEnvelope('delivered', 'sent'), false);
  assert.strictEqual(S.canAdvanceEnvelope('sent', 'sent'), false);
});
t('terminal states are final (a late delivered or a second terminal is ignored)', () => {
  assert.strictEqual(S.canAdvanceEnvelope('completed', 'delivered'), false);
  assert.strictEqual(S.canAdvanceEnvelope('completed', 'voided'), false);
  assert.strictEqual(S.canAdvanceEnvelope('declined', 'completed'), false);
});
t('unknown statuses never apply', () => {
  assert.strictEqual(S.canAdvanceEnvelope('sent', 'bogus'), false);
  assert.deepStrictEqual(S.envelopeStatusesBelow('bogus'), []);
});
t('envelopeStatusesBelow builds the compare-and-set filter', () => {
  assert.deepStrictEqual(S.envelopeStatusesBelow('delivered'), [null, 'created', 'sent']);
  assert.deepStrictEqual(S.envelopeStatusesBelow('completed'), [null, 'created', 'sent', 'delivered']);
  assert.ok(!S.envelopeStatusesBelow('voided').includes('completed'));
});

group('mapStripeSubStatus');
t('maps every Stripe subscription status', () => {
  assert.strictEqual(S.mapStripeSubStatus('trialing'), 'active');
  for (const s of ['active', 'past_due', 'unpaid', 'canceled', 'incomplete', 'incomplete_expired', 'paused']) {
    assert.strictEqual(S.mapStripeSubStatus(s), s);
    assert.ok(S.BILLING_STATUSES.includes(S.mapStripeSubStatus(s)));
  }
  assert.strictEqual(S.mapStripeSubStatus('something_new'), null);
});

group('action guards');
t('draft: edit / send / delete / paper upload only', () => {
  const d = c(null, 'none');
  for (const a of ['edit', 'send', 'delete', 'manual_signed']) assert.ok(S.canPerform(a, d), a);
  for (const a of ['resend', 'void', 'regenerate', 'cancel', 'checkout']) assert.ok(!S.canPerform(a, d), a);
});
t('paper drafts cannot be sent through DocuSign', () => {
  assert.strictEqual(S.canPerform('send', c(null, 'none', { signingMode: 'paper' })), false);
});
t('sent: resend (remote only) / void / signing view (in person only)', () => {
  assert.ok(S.canPerform('resend', c('sent', 'none')));
  assert.ok(!S.canPerform('resend', c('sent', 'none', { signingMode: 'in_person' })));
  assert.ok(S.canPerform('void', c('delivered', 'none')));
  assert.ok(S.canPerform('signing_view', c('sent', 'none', { signingMode: 'in_person' })));
  assert.ok(!S.canPerform('signing_view', c('sent', 'none')));
  assert.ok(!S.canPerform('edit', c('sent', 'none')));
});
t('regenerate only after decline / void / cancellation', () => {
  assert.ok(S.canPerform('regenerate', c('declined', 'none')));
  assert.ok(S.canPerform('regenerate', c('voided', 'none')));
  assert.ok(!S.canPerform('regenerate', c('completed', 'none')));
  assert.ok(S.canPerform('regenerate', c('completed', 'canceled')), 'a cancelled contract can be replaced');
  assert.ok(!S.canPerform('regenerate', c('completed', 'active')));
});
t('regenerate: once (a replaced contract is not current), and not while a cancellation is left to finish (§3.5)', () => {
  assert.ok(!S.canPerform('regenerate', c('voided', 'none', { isCurrent: false })));
  assert.throws(() => S.assertCan('regenerate', c('voided', 'none', { isCurrent: false })), (e) => e.code === 'invalid_state' && /already been replaced/.test(e.message));
  const portalToday = c('completed', 'canceled', { cancelRequest: { requestedAt: new Date('2026-12-01'), handledAt: null } });
  assert.ok(!S.canPerform('regenerate', portalToday), 'the client cancelled today from the portal: staff finish it first');
  assert.throws(() => S.assertCan('regenerate', portalToday), (e) => e.code === 'invalid_state' && /Finish the cancellation first/.test(e.message));
  const emailHeld = c('completed', 'canceled', { cancel: { emailPending: true } });
  assert.ok(!S.canPerform('regenerate', emailHeld), 'the one cancel email is still held');
  assert.ok(S.canPerform('cancel', emailHeld), 'the Cancel dialog finishes it (and can start again)');
  const handled = c('completed', 'canceled', { cancelRequest: { requestedAt: new Date('2026-12-01'), handledAt: new Date('2026-12-02') }, cancel: { emailPending: false, notified: true } });
  assert.ok(S.canPerform('regenerate', handled));
  assert.ok(!S.canPerform('cancel', handled));
});
t('package_missing blocks checkout with its own code', () => {
  const pm = c('completed', 'none', { needsAttention: 'package_missing' });
  assert.ok(!S.canPerform('checkout', pm));
  assert.ok(S.canPerform('set_package', pm));
  assert.throws(() => S.assertCan('checkout', pm), (e) => e.code === 'package_missing' && e.status === 409);
});
t('checkout refused once a live subscription exists', () => {
  assert.ok(S.canPerform('checkout', c('completed', 'checkout_open')));
  const live = c('completed', 'incomplete', { billing: { status: 'incomplete', subscriptionId: 'sub_1' } });
  assert.ok(!S.canPerform('checkout', live));
});
t('cancel while billing, or signed with payment never set up', () => {
  for (const b of ['active', 'past_due', 'unpaid']) assert.ok(S.canPerform('cancel', c('completed', b)), b);
  assert.ok(S.canPerform('cancel', c('completed', 'none')), 'awaiting_payment can be closed out');
  assert.ok(S.canPerform('cancel', c('completed', 'checkout_open')));
  assert.ok(!S.canPerform('cancel', c('completed', 'canceled')));
  // §3.1: the Cancel dialog withdraws a sent agreement (the envelope is voided).
  assert.ok(S.canPerform('cancel', c('sent', 'none')));
  assert.ok(S.canPerform('cancel', c('delivered', 'none')));
  assert.ok(!S.canPerform('cancel', c(null, 'none')), 'a draft is deleted, not cancelled');
  assert.ok(!S.canPerform('cancel', c('declined', 'none')));
  assert.ok(!S.canPerform('cancel', c('voided', 'none')));
});
t('monitoring live: once, on a signed current agreement (§8.6)', () => {
  for (const b of ['none', 'active', 'past_due', 'unpaid']) assert.ok(S.canPerform('monitoring_live', c('completed', b)), b);
  assert.ok(!S.canPerform('monitoring_live', c('sent', 'none')));
  assert.ok(!S.canPerform('monitoring_live', c('completed', 'canceled')));
  assert.ok(!S.canPerform('monitoring_live', c('completed', 'active', { isCurrent: false })));
  const live = c('completed', 'active', { monitoringStartedAt: new Date('2026-12-01') });
  assert.ok(!S.canPerform('monitoring_live', live));
  assert.throws(() => S.assertCan('monitoring_live', live), (e) => e.code === 'invalid_state' && /already marked live/.test(e.message));
});
t('monitoring live on a cancelled agreement: only while its cancellation is still to finish, so the late-start check can read the real start (R1-07)', () => {
  const signedAt = new Date('2026-10-01');
  const asked = { cancelRequest: { requestedAt: new Date('2026-12-01'), effective: 'today' } };
  assert.ok(S.canPerform('monitoring_live', c('completed', 'canceled', { signedAt, ...asked })), 'portal "cancel today" left to staff');
  assert.ok(S.canPerform('monitoring_live', c('completed', 'canceled', { signedAt, cancel: { emailPending: true } })), 'an unfinished staff cancel');
  assert.ok(!S.canPerform('monitoring_live', c('completed', 'canceled', { signedAt })), 'cancellation finished: nothing reads it any more');
  assert.ok(!S.canPerform('monitoring_live', c('completed', 'canceled', { ...asked })), 'never signed');
  assert.ok(!S.canPerform('monitoring_live', c('completed', 'canceled', { signedAt, ...asked, isCurrent: false })), 'replaced');
  assert.ok(!S.canPerform('monitoring_live', c('completed', 'canceled', { signedAt, ...asked, monitoringStartedAt: signedAt })), 'already recorded');
  assert.ok(!S.canPerform('monitoring_live', c('voided', 'none', { signedAt, ...asked })));
});
t('copy received: signed agreements (cancelled ones too), never before signing (§7.4)', () => {
  const signedAt = new Date('2026-12-01');
  for (const b of ['none', 'active', 'canceled']) assert.ok(S.canPerform('copy_received', c('completed', b, { signedAt })), b);
  assert.ok(!S.canPerform('copy_received', c('completed', 'active')), 'no signing date recorded');
  assert.ok(!S.canPerform('copy_received', c('sent', 'none', { signedAt })));
  assert.ok(!S.canPerform('copy_received', c(null, 'none')));
});
t('Stripe sync and the billing portal: a signed (or ended) agreement with a customer; never a restart draft carrying the previous customer id (§3.6)', () => {
  const customer = (envelopeStatus, billingStatus) => c(envelopeStatus, billingStatus, { billing: { status: billingStatus, customerId: 'cus_example' } });
  for (const b of ['none', 'checkout_open', 'active', 'past_due', 'unpaid', 'canceled']) {
    assert.ok(S.canPerform('sync_stripe', customer('completed', b)), b);
    assert.ok(S.canPerform('billing_portal', customer('completed', b)), b);
  }
  for (const env of [null, 'sent', 'declined', 'voided']) {
    assert.ok(!S.canPerform('sync_stripe', customer(env, 'none')), String(env));
    assert.ok(!S.canPerform('billing_portal', customer(env, 'none')), String(env));
  }
  assert.ok(!S.canPerform('sync_stripe', c('completed', 'active')), 'no customer, nothing to sync');
});
t('payment reminder now: active or past due, never once the service ends at the period end (no payment is coming)', () => {
  for (const b of ['active', 'past_due']) assert.ok(S.canPerform('send_reminder', c('completed', b)), b);
  for (const b of ['none', 'unpaid', 'canceled']) assert.ok(!S.canPerform('send_reminder', c('completed', b)), b);
  const ending = c('completed', 'active', { billing: { status: 'active', cancelAtPeriodEnd: true } });
  assert.strictEqual(ending.status, 'active');
  assert.ok(!S.canPerform('send_reminder', ending), 'the reminder worker skips these too');
  assert.throws(() => S.assertCan('send_reminder', ending), (e) => e.code === 'invalid_state' && /ends at the end of the paid period/.test(e.message));
  assert.throws(() => S.assertCan('send_reminder', c('completed', 'unpaid')), (e) => e.code === 'invalid_state' && /Cannot send reminder/.test(e.message));
});
t('purchaser contact can be corrected once signed, not before', () => {
  assert.ok(S.canPerform('update_contact', c('completed', 'none')));
  assert.ok(S.canPerform('update_contact', c('completed', 'active')));
  assert.ok(!S.canPerform('update_contact', c('completed', 'canceled')));
  assert.ok(!S.canPerform('update_contact', c('sent', 'none')));
});
t('sending a paper draft explains the upload path', () => {
  assert.throws(
    () => S.assertCan('send', { status: 'draft', signingMode: 'paper', envelope: {}, billing: {} }),
    (e) => e.code === 'invalid_state' && /paper contract/.test(e.message)
  );
});
t('assertCan throws invalid_state (409)', () => {
  assert.throws(() => S.assertCan('void', c(null, 'none')), (e) => e.code === 'invalid_state' && e.status === 409);
  assert.throws(() => S.canPerform('fly', c(null, 'none')), /Unknown contract action/);
});
t('countersign (§7.4): a remote direct agreement once every client signed, until the company signs', () => {
  const direct = (extra = {}) =>
    c('delivered', 'none', {
      envelope: { id: 'env-1', status: 'delivered' },
      companySigner: { name: 'Sam Staff', recipientId: '9', clientUserId: 'cs-1', signStatus: 'sent' },
      purchasers: [
        { name: 'Jane Example', recipientId: '1', signStatus: 'completed' },
        { name: 'John Example', recipientId: '2', signStatus: 'signed' },
        { name: 'Not signing', signs: false },
      ],
      ...extra,
    });
  assert.ok(S.canPerform('countersign', direct()));
  // A client still to sign, or one who declined: not the company's turn.
  assert.ok(!S.canPerform('countersign', direct({ purchasers: [{ recipientId: '1', signStatus: 'completed' }, { recipientId: '2', signStatus: 'sent' }] })));
  assert.ok(!S.canPerform('countersign', direct({ purchasers: [{ recipientId: '1', signStatus: 'declined' }] })));
  // Already countersigned, no company signer, in person (the tablet), or not out for signature.
  assert.ok(!S.canPerform('countersign', direct({ companySigner: { recipientId: '9', clientUserId: 'cs-1', signStatus: 'completed' } })));
  assert.ok(!S.canPerform('countersign', direct({ companySigner: {} })));
  assert.ok(!S.canPerform('countersign', direct({ signingMode: 'in_person' })));
  assert.ok(!S.canPerform('countersign', c(null, 'none')));
  assert.ok(!S.canPerform('countersign', c('completed', 'none')));
  assert.throws(() => S.assertCan('countersign', c(null, 'none')), (e) => e.code === 'invalid_state' && e.status === 409);
});
t('shared error map (errors.js): the spec codes have their status and pass their public fields through', () => {
  const { contractError, httpErrorFor, CONTRACT_ERROR_HTTP } = require('../contracts/errors');
  const expected = {
    possible_duplicate: 409,
    statutory_refund_required: 409,
    refund_below_agreement: 409,
    agreement_not_published: 409,
    brand_incomplete: 409,
    statement_overflow: 409,
    not_ready: 501,
    not_allowed_in_email: 400,
    missing_required_block: 400,
    consent_required: 400,
    wrong_password: 400,
    password_required: 403,
    reauth_required: 403,
    link_not_needed: 409,
    rate_limited: 429,
    request_failed: 500,
    link_expired: 410,
    link_replaced: 409,
    agreement_changed: 409,
    already_signed: 409,
    not_available: 503,
  };
  for (const [code, status] of Object.entries(expected)) {
    assert.strictEqual(CONTRACT_ERROR_HTTP[code], status, code);
    assert.strictEqual(contractError(code, 'x').status, status, code);
    assert.strictEqual(httpErrorFor(contractError(code, 'x')).status, status, code);
  }
  const dup = httpErrorFor(contractError('possible_duplicate', 'Maybe', { contracts: [{ id: 'a' }], internal: 'never' }));
  assert.deepStrictEqual(dup, { status: 409, body: { error: 'possible_duplicate', message: 'Maybe', contracts: [{ id: 'a' }] } });
  assert.deepStrictEqual(httpErrorFor(contractError('brand_incomplete', 'Legal', { fields: ['legalName'] })).body.fields, ['legalName']);
  assert.strictEqual(httpErrorFor(contractError('link_not_needed', 'Signed in', { next: '/portal/login' })).body.next, '/portal/login');
  // Inherited names are not codes.
  assert.strictEqual(contractError('constructor', 'x').status, 500);
  assert.deepStrictEqual(httpErrorFor(Object.assign(new Error('boom'), { code: 'toString' })), { status: 502, body: { error: 'upstream_error', message: 'boom' } });
});
t('lot reopen allowed only before a live contract', () => {
  assert.ok(S.canReopenLot(null));
  for (const s of ['draft', 'declined', 'voided']) assert.ok(S.canReopenLot(s), s);
  for (const s of ['sent', 'awaiting_payment', 'active', 'canceled']) assert.ok(!S.canReopenLot(s), s);
});

group('webhook dedupe decision');
t('new / processed / ignored / failed', () => {
  const now = new Date('2026-11-01T12:00:00Z');
  assert.strictEqual(decideOnExisting(null, now), 'process');
  assert.strictEqual(decideOnExisting({ status: 'processed' }, now), 'duplicate');
  assert.strictEqual(decideOnExisting({ status: 'ignored' }, now), 'duplicate');
  assert.strictEqual(decideOnExisting({ status: 'failed' }, now), 'retry');
});
t('processing: 409 while fresh, retried once stale', () => {
  const now = new Date('2026-11-01T12:00:00Z');
  const fresh = { status: 'processing', startedAt: new Date(now.getTime() - 1000) };
  const stale = { status: 'processing', startedAt: new Date(now.getTime() - STALE_MS - 1) };
  assert.strictEqual(decideOnExisting(fresh, now), 'in_progress');
  assert.strictEqual(decideOnExisting(stale, now), 'retry');
});

group('event logger mapping');
t('contract actors collapse onto the lot timeline actors', () => {
  assert.strictEqual(lotActorFor('user'), 'user');
  assert.strictEqual(lotActorFor('docusign_poller'), 'docusign');
  assert.strictEqual(lotActorFor('stripe_reconciler'), 'stripe');
  assert.strictEqual(lotActorFor('reminder_worker'), 'contracts');
  assert.strictEqual(lotActorFor('homeowner'), 'contracts');
});
t('milestones are mirrored; chatter is not', () => {
  for (const m of ['sent', 'completed', 'paper_signed', 'declined', 'voided', 'activated', 'canceled']) assert.ok(MILESTONE_TYPES.has(m));
  for (const m of ['delivered', 'reminder_sent', 'payment_succeeded']) assert.ok(!MILESTONE_TYPES.has(m));
});

group('models (no DB)');
t('contract numbers look like GA-2026-00042', () => {
  assert.strictEqual(AlarmContract.formatNumber(42, new Date('2026-11-03T12:00:00Z')), 'GA-2026-00042');
});
t('a new contract validates and defaults to draft', () => {
  const doc = new AlarmContract({
    number: 'GA-2026-00001',
    project: '64b000000000000000000001',
    lot: '64b000000000000000000002',
    purchasers: [{ role: 'buyer', name: 'Jane', email: 'JANE@x.com' }],
  });
  assert.strictEqual(doc.validateSync(), undefined);
  assert.strictEqual(doc.status, 'draft');
  assert.strictEqual(doc.billing.status, 'none');
  assert.strictEqual(doc.purchasers[0].email, 'jane@x.com');
  assert.strictEqual(doc.reminders.enabled, true);
});
t('package and signing mode are enum-checked', () => {
  const doc = new AlarmContract({
    number: 'x',
    project: '64b000000000000000000001',
    lot: '64b000000000000000000002',
    package: 'premium',
    signingMode: 'fax',
  });
  const err = doc.validateSync();
  assert.ok(err.errors.package && err.errors.signingMode);
});
t('documents over 15 MB are rejected', () => {
  const big = new ContractDocument({
    contract: '64b000000000000000000001',
    kind: 'agreement_signed',
    data: Buffer.alloc(1),
    size: 16 * 1024 * 1024,
    sha256: 'x',
  });
  assert.ok(big.validateSync().errors.size);
});
t('the unique-per-envelope flag is set for the fixed kinds only', async () => {
  const mk = (kind) => new ContractDocument({ contract: '64b000000000000000000001', kind, data: Buffer.alloc(1), size: 1, sha256: 'x' });
  const other = mk('other');
  await other.validate(); // runs the pre('validate') hook, no DB needed
  assert.strictEqual(other.singleton, false);
  const signed = mk('agreement_signed');
  await signed.validate();
  assert.strictEqual(signed.singleton, true);
});

module.exports = done();
