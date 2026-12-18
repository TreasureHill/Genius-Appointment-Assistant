// The 30-day start rule (CPA s. 23; server services/contracts/statutory.js,
// LIMITS.lateStartDays, design §3.3): when monitoring does not start within
// 30 days of signing, the client may cancel with a full refund until it
// starts. Only a recorded monitoring start date rules that out, so from day
// 21 after signing a signed agreement without one asks staff to record it
// (the contract page banner and the Contracts list's next step). Pure.

const DAY_MS = 24 * 60 * 60 * 1000;
export const LATE_START_DAYS = 30;
export const START_DATE_ASK_DAYS = 21;
const SIGNED_LIVE = ['awaiting_payment', 'active', 'past_due', 'unpaid'];

/**
 * Whether the monitoring start date is due (A5).
 * @param {object} c contract (monitoringStartedAt) or Contracts list row (monitoringLive)
 * @param {Date} [now]
 * @returns {null | {by: Date, late: boolean}} by: day 30 after signing; late: it has passed
 */
export function startDateDue(c, now = new Date()) {
  if (!c || !SIGNED_LIVE.includes(c.status) || c.isCurrent === false) return null;
  if (c.monitoringStartedAt || c.monitoringLive) return null;
  const signed = c.signedAt ? new Date(c.signedAt).getTime() : NaN;
  if (!Number.isFinite(signed) || now.getTime() - signed < START_DATE_ASK_DAYS * DAY_MS) return null;
  const by = new Date(signed + LATE_START_DAYS * DAY_MS);
  return { by, late: now.getTime() > by.getTime() };
}
