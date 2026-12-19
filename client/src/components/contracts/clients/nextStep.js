// The Contracts list's "Next step" and "Signing / setup" columns
// (docs/clients-portal-design.md §10 Contracts). One short line per
// contract, read from the list row and the facts GET /api/contracts adds to
// it (routes/contracts.js listRowExtras: waitingFor, countersignWaiting,
// signEmailProblem, copyMissing, setupPendingSync, setupPurged, openRequests,
// cancelRequested, monitoringLive, updatedAt). The verbs match the contract
// page's main button (detail/nextAction.js), so the list and the page say
// the same thing. Pure: no React.
//
// tone: 'err' | 'warn' | 'action' | 'wait' | 'none'. The words always say
// what to do; the tone only adds an icon and colour.
//
// From day 21 after signing, a signed agreement with no monitoring start
// date asks for it (lateStart.js, the 30-day start rule): the contract page
// banner says why.

import { startDateDue } from '../lateStart.js';

const DAY_MS = 24 * 60 * 60 * 1000;
// A signed client who has not set up payment after this many days gets the
// pay link nudge (same 7 days as the Contracts tile "signed over 7 days ago").
const STALE_PAYMENT_DAYS = 7;

export const SIGNING_MODE_SHORT = {
  remote: 'Remote signing',
  in_person: 'Signs in person',
  paper: 'Paper agreement',
};

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function step(text, tone) {
  return { text, tone };
}

/** Setup and follow-ups of a signed contract, most urgent first. */
function signedFollowUp(r, now) {
  if (r.cancelRequested) return step('Finish the cancel request', 'warn');
  if (r.status === 'past_due' || r.status === 'unpaid') return step('Follow up on the missed payment', 'err');
  if (r.copyMissing) return step('Signed copy not delivered: send it again', 'warn');
  if (r.openRequests > 0) return step(`Answer ${plural(r.openRequests, 'client message', 'client messages')}`, 'warn');
  const startDue = startDateDue(r, now);
  if (startDue) return step('Record when monitoring started (30-day start rule)', startDue.late ? 'err' : 'warn');
  if (r.status === 'awaiting_payment') {
    const signed = r.signedAt ? new Date(r.signedAt).getTime() : NaN;
    const stale = Number.isFinite(signed) && now.getTime() - signed > STALE_PAYMENT_DAYS * DAY_MS;
    return stale ? step('Payment not set up after a week: send the pay link', 'warn') : step('Waiting for the client to set up payment', 'wait');
  }
  if (r.setupPendingSync) return step('Copy the setup changes to the monitoring centre', 'warn');
  const setup = r.setupStatus || '';
  if (setup === 'needs_confirmation') return step('Confirm the monitoring setup', 'action');
  if (setup === 'in_progress') return step('Client is filling in the monitoring setup', 'wait');
  if (setup === '' || setup === 'not_started') return step('Waiting for the client’s monitoring setup', 'wait');
  if (!r.monitoringLive) return step('Mark monitoring live', 'action');
  return step('Nothing to do', 'none');
}

/**
 * The next step for one list row → { text, tone }.
 * @param {object} row GET /api/contracts item (with the list extras)
 * @param {Date} [now]
 */
export function nextStep(row, now = new Date()) {
  const r = row || {};
  const mode = r.signingMode || 'remote';
  if (r.needsAttention === 'package_missing') return step('Set the plan the client chose', 'err');
  switch (r.status) {
    case 'draft':
      return mode === 'paper' ? step('Record the signed paper copy', 'action') : step('Review and send', 'action');
    case 'sent':
      if (r.signEmailProblem) return step('Signing email not delivered: resend it', 'err');
      if (r.countersignWaiting) return step('Countersign for the company', 'action');
      if (mode === 'in_person') return step(r.waitingFor ? `Continue signing in person with ${r.waitingFor}` : 'Continue signing in person', 'action');
      if (r.waitingFor) return step(`Waiting for ${r.waitingFor} to sign`, 'wait');
      return step('Waiting for DocuSign to finish', 'wait');
    case 'awaiting_payment':
    case 'active':
    case 'past_due':
    case 'unpaid':
      return signedFollowUp(r, now);
    case 'declined':
      return step('Start again if the client still wants monitoring', 'none');
    case 'canceled':
      return r.cancelRequested ? step('Finish the cancel request', 'warn') : step('Nothing to do', 'none');
    case 'voided':
      return step('Nothing to do', 'none');
    default:
      return step('', 'none');
  }
}

/**
 * The "Signing / setup" cell → { kind: 'signing', text, signed, total } for
 * an agreement not signed yet, { kind: 'setup' } for a signed one (the page
 * shows SetupStatusChip), or { kind: 'none' }.
 */
export function signingOrSetup(row) {
  const r = row || {};
  const mode = SIGNING_MODE_SHORT[r.signingMode] || SIGNING_MODE_SHORT.remote;
  if (r.status === 'draft') return { kind: 'signing', text: mode, signed: null, total: null };
  if (r.status === 'sent') {
    const total = Number(r.signersTotal) || 0;
    const signed = Math.min(Number(r.signersSigned) || 0, total);
    return { kind: 'signing', text: mode, signed, total };
  }
  if (['awaiting_payment', 'active', 'past_due', 'unpaid'].includes(r.status)) return { kind: 'setup' };
  if (r.setupPurged) return { kind: 'setup' };
  return { kind: 'none' };
}

/** "Jane Example and John Example" / "Jane Example, John Example and Sam Example" (names only). */
export function householdOf(row) {
  const r = row || {};
  if (r.homeowner) return String(r.homeowner);
  const names = (r.purchasers || []).map((p) => (p && p.name ? String(p.name).trim() : '')).filter(Boolean);
  if (!names.length) return '';
  if (names.length === 1) return names[0];
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
