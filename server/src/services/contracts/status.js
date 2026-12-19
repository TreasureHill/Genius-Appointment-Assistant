// Contract state machine — pure functions only (no DB, no network).
//
// A contract's `status` is never set directly. It is DERIVED from the two
// provider mirrors, `envelope.status` (DocuSign) and `billing.status`
// (Stripe), so the signing half and the billing half can never disagree.
// The derived value is stored on AlarmContract only so it can be queried and
// indexed; AlarmContract recomputes it on every save (see the model).
//
//   draft ──send──▶ sent ──completed──▶ awaiting_payment ──first invoice──▶ active
//                    ├─ declined                          active ⇄ past_due → unpaid
//                    └─ voided                            active|past_due|unpaid → canceled

const { contractError } = require('./errors');

const CONTRACT_STATUSES = Object.freeze([
  'draft',
  'sent',
  'declined',
  'voided',
  'awaiting_payment',
  'active',
  'past_due',
  'unpaid',
  'canceled',
]);

// DocuSign envelope statuses we mirror. ('sent' covers "emailed, not opened";
// 'delivered' = a signer opened it.)
const ENVELOPE_STATUSES = Object.freeze(['created', 'sent', 'delivered', 'completed', 'declined', 'voided']);

// Envelope status only moves forward. The three terminal states share the top
// rank, so once one is reached nothing (not even another terminal state) can
// replace it.
const ENVELOPE_RANK = Object.freeze({ created: 0, sent: 1, delivered: 2, completed: 3, declined: 3, voided: 3 });
const TERMINAL_ENVELOPE_STATUSES = Object.freeze(['completed', 'declined', 'voided']);

// Our mirror of the Stripe subscription lifecycle. 'none' = no checkout yet;
// 'checkout_open' = a Checkout Session exists and has not completed/expired.
const BILLING_STATUSES = Object.freeze([
  'none',
  'checkout_open',
  'incomplete',
  'active',
  'past_due',
  'unpaid',
  'canceled',
  'incomplete_expired',
  'paused',
]);

// A subscription in one of these is "live": a second checkout must be refused
// (already_subscribed).
const LIVE_BILLING_STATUSES = Object.freeze(['incomplete', 'active', 'past_due', 'unpaid', 'paused']);

function envelopeRank(status) {
  return Object.prototype.hasOwnProperty.call(ENVELOPE_RANK, status) ? ENVELOPE_RANK[status] : -1;
}

// True when moving the mirror from `from` to `to` is a forward step. A missing
// `from` (never synced) accepts anything known.
function canAdvanceEnvelope(from, to) {
  if (envelopeRank(to) < 0) return false;
  if (!from) return true;
  if (TERMINAL_ENVELOPE_STATUSES.includes(from)) return false;
  return envelopeRank(to) > envelopeRank(from);
}

// The values `envelope.status` may currently hold for a compare-and-set write
// to `to` to be allowed. Includes null (never synced). Use as
//   { 'envelope.status': { $in: envelopeStatusesBelow(to) } }
function envelopeStatusesBelow(to) {
  const r = envelopeRank(to);
  if (r < 0) return [];
  return [null, ...ENVELOPE_STATUSES.filter((s) => envelopeRank(s) < r)];
}

// Stripe subscription.status → our billing.status. Unknown values return null
// (caller should leave the mirror alone and log).
function mapStripeSubStatus(s) {
  switch (s) {
    case 'trialing':
    case 'active':
      return 'active';
    case 'past_due':
      return 'past_due';
    case 'unpaid':
      return 'unpaid';
    case 'canceled':
      return 'canceled';
    case 'incomplete':
      return 'incomplete';
    case 'incomplete_expired':
      return 'incomplete_expired';
    case 'paused':
      return 'paused';
    default:
      return null;
  }
}

// The one derivation. Accepts a contract (doc or plain object) or just
// { envelope, billing }.
function deriveContractStatus({ envelope, billing } = {}) {
  const b = (billing && billing.status) || 'none';
  if (b === 'active' || b === 'past_due' || b === 'unpaid' || b === 'canceled') return b;
  // The first Checkout payment never went through and Stripe gave up on the
  // subscription: the contract is over (staff regenerate if needed).
  if (b === 'incomplete_expired') return 'canceled';
  // Paused subscriptions don't bill; surface them with the delinquent ones so
  // staff notice.
  if (b === 'paused') return 'past_due';
  const e = envelope && envelope.status;
  if (e === 'completed') return 'awaiting_payment'; // includes checkout_open / incomplete
  if (e === 'declined' || e === 'voided') return e;
  if (e === 'sent' || e === 'delivered') return 'sent';
  return 'draft';
}

// Label + badge class (existing .badge.* classes in client/src/styles.css).
// The client keeps a mirror copy in components/contracts/bits.jsx.
const CONTRACT_STATUS_META = Object.freeze({
  draft: { label: 'Draft', badge: 'pending' },
  sent: { label: 'Awaiting signature', badge: 'contacted' },
  declined: { label: 'Declined', badge: 'opted_out' },
  voided: { label: 'Voided', badge: 'completed' },
  awaiting_payment: { label: 'Awaiting payment setup', badge: 'scheduled' },
  active: { label: 'Active', badge: 'ok' },
  past_due: { label: 'Past due', badge: 'err' },
  unpaid: { label: 'Unpaid', badge: 'err' },
  canceled: { label: 'Cancelled', badge: 'completed' },
});

// Admin / portal action guards. Each takes the contract (status must already be
// derived) and returns true when the action is allowed right now.
const st = (c) => (c && c.status) || deriveContractStatus(c || {});
const SIGNED_LIVE = Object.freeze(['awaiting_payment', 'active', 'past_due', 'unpaid']);
// A cancellation staff still have to finish (docs/clients-portal-design.md
// §3.5): the client's own "cancel today" from the portal ended the service
// and left the refund to staff, or an earlier cancel stopped before its
// email went out (cancel.emailPending).
function cancelToFinish(c) {
  if (!c) return false;
  const r = c.cancelRequest || {};
  return Boolean((r.requestedAt && !r.handledAt) || (c.cancel && c.cancel.emailPending));
}
// A remote direct agreement whose clients have all signed waits for the
// company's countersignature (§7.4): the same turn rule as
// envelopeSync.currentTurn, which this module cannot require (envelopeSync
// requires it). In person the representative signs on the same tablet
// (signing_view); POST /:id/countersign checks the turn again itself.
const SIGNER_DONE = new Set(['signed', 'completed']);
function countersignOpen(c) {
  if (!c || st(c) !== 'sent' || c.signingMode === 'in_person') return false;
  const e = c.envelope || {};
  if (!e.id || !['sent', 'delivered'].includes(e.status)) return false;
  const cs = c.companySigner || {};
  if (!cs.recipientId || !cs.clientUserId || SIGNER_DONE.has(cs.signStatus) || cs.signStatus === 'declined') return false;
  const signers = (c.purchasers || []).filter((p) => p && p.recipientId && p.signs !== false);
  return !signers.some((p) => p.signStatus === 'declined') && signers.every((p) => SIGNER_DONE.has(p.signStatus));
}
const ACTION_GUARDS = Object.freeze({
  // Draft-only edits of purchasers / property / signing mode.
  edit: (c) => st(c) === 'draft',
  delete: (c) => st(c) === 'draft',
  send: (c) => st(c) === 'draft' && c.signingMode !== 'paper',
  // Paper upload of an already-signed agreement. Draft only: a live DocuSign
  // envelope must be voided first so two signed copies can't exist.
  manual_signed: (c) => st(c) === 'draft',
  resend: (c) => st(c) === 'sent' && c.signingMode === 'remote',
  void: (c) => st(c) === 'sent',
  refresh: (c) => Boolean(c && c.envelope && c.envelope.id),
  signing_view: (c) => st(c) === 'sent' && c.signingMode === 'in_person',
  countersign: (c) => countersignOpen(c),
  // A dead contract (declined, voided, or cancelled: the homeowner wants to
  // restart, or the house changed hands) is replaced by a fresh draft, once
  // (a replaced one is not current any more). A cancellation still to finish
  // (the refund and the client's one cancel email, §3.4/§3.5) goes through
  // the Cancel dialog first; its `restart` option starts again in the same step.
  regenerate: (c) =>
    ['declined', 'voided', 'canceled'].includes(st(c)) && c.isCurrent !== false && !(st(c) === 'canceled' && cancelToFinish(c)),
  set_package: (c) => c && c.needsAttention === 'package_missing',
  // Fix or add a purchaser's email / phone after signing (paper contracts can
  // be recorded without one; typos happen). Re-invites the portal account.
  update_contact: (c) => ['awaiting_payment', 'active', 'past_due', 'unpaid'].includes(st(c)),
  resend_invite: (c) => ['awaiting_payment', 'active', 'past_due', 'unpaid'].includes(st(c)) && !c.needsAttention,
  payment_link: (c) => ['awaiting_payment', 'active', 'past_due', 'unpaid'].includes(st(c)) && !c.needsAttention,
  checkout: (c) =>
    st(c) === 'awaiting_payment' &&
    !c.needsAttention &&
    !(c.billing && c.billing.subscriptionId && LIVE_BILLING_STATUSES.includes(c.billing.status)),
  // A Stripe customer of its own: signed (or ended) agreements only. A
  // restart draft carries the previous agreement's customer id (§3.6) but has
  // no billing yet, so it gets neither the portal nor the sync.
  billing_portal: (c) => Boolean(c && c.billing && c.billing.customerId) && [...SIGNED_LIVE, 'canceled'].includes(st(c)),
  // "Your next payment" now. Not once the service ends at the end of the
  // paid period: no payment is coming (the reminder worker skips those too).
  send_reminder: (c) => ['active', 'past_due'].includes(st(c)) && !(c.billing && c.billing.cancelAtPeriodEnd),
  // The Cancel dialog (§3.1): sent → the envelope is voided; awaiting_payment
  // too (a signed contract whose homeowner never sets up payment must be
  // closable); a cancelled contract only while a cancel is left to finish
  // (portal "cancel today", or an unfinished staff cancel).
  cancel: (c) => ['sent', ...SIGNED_LIVE].includes(st(c)) || (st(c) === 'canceled' && cancelToFinish(c)),
  sync_stripe: (c) => Boolean(c && c.billing && c.billing.customerId) && [...SIGNED_LIVE, 'canceled'].includes(st(c)),
  // §8.6: staff mark the monitoring live once, on a signed current contract.
  // A signed one already cancelled, while its cancellation is still to
  // finish, may get its real (past) start date: the late-start check of that
  // cancel reads it (R1-07; the route then requires the day and sends no email).
  monitoring_live: (c) =>
    c.isCurrent !== false &&
    !c.monitoringStartedAt &&
    (SIGNED_LIVE.includes(st(c)) || (st(c) === 'canceled' && Boolean(c.signedAt) && cancelToFinish(c))),
  // §7.4: "Copy given to the client?" after an in-person / paper signing.
  copy_received: (c) => [...SIGNED_LIVE, 'canceled'].includes(st(c)) && Boolean(c.signedAt),
  // Monitoring v2 — the alarm account. A live contract (not dead, not replaced)
  // can get its account number and panel codes at any stage; the welcome
  // packet goes out once the agreement is signed.
  assign_account: (c) => Boolean(c) && c.isCurrent !== false && !['declined', 'voided', 'canceled'].includes(st(c)),
  generate_codes: (c) => Boolean(c) && c.isCurrent !== false && !['declined', 'voided', 'canceled'].includes(st(c)),
  send_welcome_packet: (c) => ['awaiting_payment', 'active', 'past_due', 'unpaid'].includes(st(c)),
});

function canPerform(action, contract) {
  const guard = ACTION_GUARDS[action];
  if (!guard) throw new Error(`Unknown contract action "${action}"`);
  return Boolean(guard(contract));
}

// Throws err.code='invalid_state' (409) when not allowed. A package-missing
// contract asking for checkout gets the more specific 'package_missing'.
function assertCan(action, contract) {
  if (canPerform(action, contract)) return;
  if ((action === 'checkout' || action === 'payment_link') && contract && contract.needsAttention === 'package_missing') {
    throw contractError('package_missing', 'The monitoring package must be set before payment');
  }
  if (action === 'send' && contract && contract.signingMode === 'paper' && st(contract) === 'draft') {
    throw contractError('invalid_state', 'This is a paper contract: upload the signed PDF instead of sending it through DocuSign');
  }
  if (action === 'monitoring_live' && contract && contract.monitoringStartedAt) {
    throw contractError('invalid_state', 'Monitoring is already marked live for this agreement');
  }
  if (action === 'send_reminder' && contract && contract.billing && contract.billing.cancelAtPeriodEnd && ['active', 'past_due'].includes(st(contract))) {
    throw contractError('invalid_state', 'No payment is coming: the service ends at the end of the paid period');
  }
  if (action === 'regenerate' && contract && ['declined', 'voided', 'canceled'].includes(st(contract))) {
    if (contract.isCurrent === false) throw contractError('invalid_state', 'This contract has already been replaced');
    throw contractError('invalid_state', "Finish the cancellation first (Cancel): the refund and the client's cancel email are still open");
  }
  throw contractError('invalid_state', `Cannot ${action.replace(/_/g, ' ')} a contract that is ${st(contract)}`);
}

// A closed lot can be reopened only while its current contract (if any) hasn't
// gone past draft — or is dead (declined / voided).
function canReopenLot(contractStatus) {
  return !contractStatus || ['draft', 'declined', 'voided'].includes(contractStatus);
}

module.exports = {
  CONTRACT_STATUSES,
  ENVELOPE_STATUSES,
  ENVELOPE_RANK,
  TERMINAL_ENVELOPE_STATUSES,
  BILLING_STATUSES,
  LIVE_BILLING_STATUSES,
  CONTRACT_STATUS_META,
  ACTION_GUARDS,
  envelopeRank,
  canAdvanceEnvelope,
  envelopeStatusesBelow,
  mapStripeSubStatus,
  deriveContractStatus,
  canPerform,
  assertCan,
  canReopenLot,
  cancelToFinish,
};
