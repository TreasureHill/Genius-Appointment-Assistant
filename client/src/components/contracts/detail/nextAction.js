// What the contract page says and offers first (docs/clients-portal-design.md
// §10): one plain status sentence and ONE primary next action, both read from
// the detail payload (GET /api/contracts/:id) and its `actions` guards. Pure
// functions, no React.
import { dayText, dollars } from '../fmt.js';

export const SIGNED_LIVE = new Set(['awaiting_payment', 'active', 'past_due', 'unpaid']);
const DONE = new Set(['signed', 'completed']);
const DOCUSIGN_OFF = 'DocuSign is not set up yet, so signing cannot open. An administrator can set it up in Alarm Monitoring settings.';

/** "Sam", "Sam and Charlie", "Sam, Charlie and Riley". */
export function joinNames(names) {
  const list = (names || []).filter(Boolean);
  if (list.length <= 1) return list[0] || '';
  return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
}

/** Who signs, who has signed, whose turn it is (purchasers only). */
export function signingState(c) {
  const signers = (c.purchasers || []).filter((p) => p && p.signs !== false);
  const waiting = signers.filter((p) => !DONE.has(p.signStatus) && p.signStatus !== 'declined');
  const order = waiting.length ? Math.min(...waiting.map((p) => Number(p.routingOrder) || 0)) : 0;
  const turn = waiting.filter((p) => (Number(p.routingOrder) || 0) === order);
  const cs = c.companySigner || {};
  const hasCompany = Boolean(cs.recipientId || cs.name);
  const companyDone = DONE.has(cs.signStatus);
  return {
    signers,
    waiting,
    turn,
    allClientsSigned: signers.length > 0 && waiting.length === 0,
    hasCompany,
    companyDone,
    companyTurn: hasCompany && !companyDone && signers.length > 0 && waiting.length === 0,
  };
}

/** A customer cancel request not handled yet (portal "Cancel my service"). */
export function openCancelRequest(c) {
  const r = c.cancelRequest || {};
  return r.requestedAt && !r.handledAt ? r : null;
}

/** The record of a cancellation that still has to be finished (email, request). */
export function cancelToFinish(c) {
  return Boolean(openCancelRequest(c) || (c.cancel && c.cancel.emailPending));
}

function replacedNumber(d) {
  const c = d.contract;
  if (!c.replacedBy) return '';
  const row = (d.history || []).find((h) => String(h._id) === String(c.replacedBy));
  return row ? row.number : '';
}

function clientsSignedPhrase(n) {
  if (n <= 1) return 'The client signed';
  if (n === 2) return 'Both clients signed';
  return `All ${n} clients signed`;
}

/**
 * The one sentence under the title: where the agreement stands and what
 * happens next. Plain words, no jargon, never an exclamation mark.
 */
export function statusLine(d, tz) {
  const c = d.contract;
  const e = c.envelope || {};
  const b = c.billing || {};
  const total = c.pricing && c.pricing.totalCents != null ? dollars(c.pricing.totalCents) : '';
  switch (c.status) {
    case 'draft': {
      if (c.signingMode === 'paper') return 'Draft for a paper agreement. Print it, have it signed, then record the signed copy here.';
      if (c.signingMode === 'in_person') return 'Draft. When you send it, the clients sign on this device with you.';
      return 'Draft. Nothing has been sent to the clients yet.';
    }
    case 'sent': {
      const s = signingState(c);
      const sent = e.sentAt ? ` Sent ${dayText(e.sentAt, tz)}.` : '';
      if (s.companyTurn) {
        return `${clientsSignedPhrase(s.signers.length)}. Waiting for ${(c.companySigner && c.companySigner.name) || 'the company'} to countersign.`;
      }
      const names = joinNames(s.turn.map((p) => p.name));
      if (c.signingMode === 'in_person') return names ? `Ready to sign in person. ${names} ${s.turn.length > 1 ? 'sign' : 'signs'} next.` : 'Ready to sign in person.';
      return names ? `Waiting for ${names} to sign.${sent}` : `Out for signature.${sent}`;
    }
    case 'awaiting_payment': {
      if (c.needsAttention === 'package_missing') return 'Signed, but no plan was chosen. Set the plan to continue.';
      const signed = c.signedAt ? `Signed ${dayText(c.signedAt, tz)}. ` : 'Signed. ';
      const link = c.payLink && c.payLink.lastSentAt ? ` Payment link sent ${dayText(c.payLink.lastSentAt, tz)}.` : '';
      return `${signed}Waiting for the client to set up payment.${link}`;
    }
    case 'active': {
      if (b.cancelAtPeriodEnd) {
        const end = b.currentPeriodEnd ? dayText(b.currentPeriodEnd, tz) : '';
        return end ? `Active until ${end}. The service ends then and nothing more is charged.` : 'Active. The service ends at the end of the paid period.';
      }
      const since = b.startedAt || b.firstPaidAt || c.signedAt;
      const next = d.nextChargeAt ? ` Next charge ${dayText(d.nextChargeAt, tz)}${total ? `, ${total}` : ''}.` : '';
      const live = c.monitoringStartedAt ? '' : ' Monitoring is not marked live yet.';
      return `Active${since ? ` since ${dayText(since, tz)}` : ''}.${next}${live}`;
    }
    case 'past_due': {
      const when = b.lastFailureAt ? ` on ${dayText(b.lastFailureAt, tz)}` : '';
      const due = b.missedOpenCents ? ` ${dollars(b.missedOpenCents)} is due.` : '';
      return `A payment failed${when}. Stripe is trying the card again.${due}`;
    }
    case 'unpaid': {
      const due = b.missedOpenCents ? ` ${dollars(b.missedOpenCents)} is due.` : '';
      return `Unpaid. Stripe stopped trying the card.${due}`;
    }
    case 'canceled': {
      const at = b.canceledAt || (c.cancel && c.cancel.at) || null;
      const by = replacedNumber(d);
      const finish = cancelToFinish(c) ? ' The cancellation still has to be finished.' : '';
      return `Cancelled${at ? ` on ${dayText(at, tz)}` : ''}.${by ? ` Replaced by ${by}.` : ''}${finish}`;
    }
    case 'declined': {
      const who = (c.purchasers || []).find((p) => p.signStatus === 'declined');
      const at = e.declinedAt ? ` on ${dayText(e.declinedAt, tz)}` : '';
      return `${who && who.name ? `${who.name} declined to sign` : 'The client declined to sign'}${at}. Start again to prepare a new agreement.`;
    }
    case 'voided': {
      const at = e.voidedAt ? ` on ${dayText(e.voidedAt, tz)}` : '';
      return `Voided${at}. The clients can no longer sign it.`;
    }
    default:
      return '';
  }
}

/**
 * The single primary action for the header, from the server's guards.
 * → {key, label, icon, danger?, disabledReason?} | null. The page maps `key`
 * to its handler; a disabled one keeps its place and says why.
 */
export function primaryAction(d, user) {
  const c = d.contract;
  const a = d.actions || {};
  const e = c.envelope || {};
  if (c.needsAttention === 'package_missing' && a.set_package) return { key: 'set_package', label: 'Set the plan', icon: 'list' };
  switch (c.status) {
    case 'draft':
      if (c.signingMode === 'paper' && a.manual_signed) return { key: 'edit', label: 'Record signed copy', icon: 'upload' };
      if (a.send || a.edit) return { key: 'edit', label: 'Review and send', icon: 'send' };
      return null;
    case 'sent': {
      // Both signing screens open inside DocuSign (POST /countersign and
      // /signing-view answer 503 not_configured without it).
      const noDocusign = (d.config || {}).docusign === false;
      if (a.countersign) {
        const cs = c.companySigner || {};
        const mine = user && cs.userId && String(cs.userId) === String(user.id);
        let disabledReason = '';
        if (!mine) disabledReason = `Only ${cs.name || 'the company representative'} can countersign. Ask them to open this page.`;
        else if (noDocusign) disabledReason = DOCUSIGN_OFF;
        return { key: 'countersign', label: 'Countersign', icon: 'pen', disabledReason };
      }
      if (a.signing_view) return { key: 'sign_now', label: 'Continue signing', icon: 'pen', disabledReason: noDocusign ? DOCUSIGN_OFF : '' };
      if (e.signEmailProblem && e.signEmailProblem.at && a.resend) return { key: 'resend', label: 'Resend signing email', icon: 'mail' };
      return null;
    }
    case 'declined':
    case 'voided':
      return a.regenerate ? { key: 'start_again', label: 'Start again', icon: 'restart' } : null;
    case 'canceled':
      if (a.cancel) return { key: 'finish_cancel', label: 'Finish cancellation', icon: 'stop' };
      return a.regenerate ? { key: 'start_again', label: 'Start again', icon: 'restart' } : null;
    case 'awaiting_payment':
      return a.payment_link && (d.modules || {}).paylink !== false ? { key: 'send_pay_link', label: 'Send pay link', icon: 'send' } : null;
    case 'active':
    case 'past_due':
    case 'unpaid':
      if (openCancelRequest(c) && a.cancel) return { key: 'finish_cancel', label: 'Finish cancellation', icon: 'stop' };
      // Overdue: help the client pay. The portal payment page (they sign in
      // first) is safe to give on the phone; nothing is emailed from here.
      if (c.status !== 'active' && a.payment_link) return { key: 'copy_pay_page', label: 'Copy payment page link', icon: 'link' };
      if (a.monitoring_live) return { key: 'monitoring_live', label: 'Mark monitoring live', icon: 'pulse' };
      return null;
    default:
      return null;
  }
}
