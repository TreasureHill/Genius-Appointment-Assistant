// Billing calendar helpers — pure (no DB, no network). Used by the payment
// reminder worker, metrics (months active) and the card-expiry notice.
// Calendar maths happens in the schedule timezone (Settings → Sending
// schedule), so "3 days before" means three Toronto calendar days whatever the
// server clock or DST says.
//
// Owner: reminders track (tests: contractSchedule.test.js). Foundation shipped
// working versions so the signatures are settled; refine freely.

const { zonedParts, isWithinSendWindow, DEFAULT_TIMEZONE } = require('../sendWindow');

const MS_DAY = 24 * 60 * 60 * 1000;

const toDate = (d) => (d == null ? null : d instanceof Date ? d : new Date(d));

// Calendar day of an instant in `tz`, as a comparable UTC-midnight number.
function dayNumber(date, tz) {
  const p = zonedParts(date, tz);
  return Date.UTC(p.year, p.month - 1, p.day);
}

/**
 * The calendar day (in tz) on which the upcoming-payment reminder becomes due:
 * `daysBefore` calendar days before the charge date. Returned as the instant
 * of that day's 00:00 UTC-equivalent number (only for comparisons).
 * @returns {number|null}
 */
function reminderDay({ periodEnd, daysBefore = 3, tz = DEFAULT_TIMEZONE }) {
  const pe = toDate(periodEnd);
  if (!pe || Number.isNaN(pe.getTime())) return null;
  return dayNumber(pe, tz) - Math.max(0, Number(daysBefore) || 0) * MS_DAY;
}

/**
 * Is the "upcoming payment" reminder due for this billing period?
 * True from the start of the reminder day (tz calendar) until the charge
 * itself, unless this exact period end was already reminded about.
 * @param {{periodEnd: Date|string, daysBefore: number, now?: Date, tz?: string, lastRemindedPeriodEnd?: Date|string|null}} a
 * @returns {boolean}
 */
function isReminderDue({ periodEnd, daysBefore = 3, now = new Date(), tz = DEFAULT_TIMEZONE, lastRemindedPeriodEnd = null }) {
  const pe = toDate(periodEnd);
  if (!pe || Number.isNaN(pe.getTime())) return false;
  const n = toDate(now);
  if (n.getTime() >= pe.getTime()) return false; // the charge already happened
  const last = toDate(lastRemindedPeriodEnd);
  if (last && last.getTime() === pe.getTime()) return false; // already reminded for this period
  return dayNumber(n, tz) >= reminderDay({ periodEnd: pe, daysBefore, tz });
}

// Add whole months, clamping to the last day of shorter months (Jan 31 + 1 =
// Feb 28/29), the way Stripe anchors monthly billing. UTC-based.
function addMonths(date, months) {
  const d = toDate(date);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(
    Date.UTC(y, m, Math.min(d.getUTCDate(), lastDay), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds())
  );
}

/**
 * Whole months from `start` to `end` (default now): the number of monthly
 * anniversaries that have passed, month-end aware (Jan 31 → Feb 28 = 1).
 * 0 for missing start or end before start.
 * @returns {number}
 */
function monthsBetween(start, end = new Date()) {
  const s = toDate(start);
  const e = toDate(end);
  if (!s || !e || Number.isNaN(s.getTime()) || e < s) return 0;
  let n = (e.getUTCFullYear() - s.getUTCFullYear()) * 12 + (e.getUTCMonth() - s.getUTCMonth());
  if (n > 0 && addMonths(s, n) > e) n -= 1;
  return Math.max(0, n);
}

/**
 * Does a card stop working before `date`? Cards are valid through the last
 * day of their expiry month.
 * @param {{expMonth: number, expYear: number}} card
 * @param {Date} date — usually billing.currentPeriodEnd
 * @returns {boolean} false when the expiry is unknown
 */
function cardExpiresBefore({ expMonth, expYear } = {}, date) {
  const m = Number(expMonth);
  const y = Number(expYear);
  const d = toDate(date);
  if (!m || !y || !d) return false;
  const firstInvalid = Date.UTC(y, m, 1); // 1st of the month after expiry
  return d.getTime() >= firstInvalid;
}

/**
 * "Set up your payment" nudges while a signed contract is still awaiting
 * payment. Two modes, one function:
 *  - legacy (no repeatDays / maxNudges): one nudge, `days` days after signing,
 *    never repeated (nudgeSentAt set → false)
 *  - cadence (Setting.alarm.paymentSetupNudgeDays / ...RepeatDays /
 *    maxPaymentSetupNudges): the first nudge `firstDays` after signing, then
 *    one every `repeatDays` after the previous one, at most `maxNudges` in
 *    total. A pre-cadence contract that was nudged once (nudgeSentAt set,
 *    nudgeCount 0) counts as having had one.
 * @param {{signedAt: Date|string, now?: Date, nudgeSentAt?: Date|string|null, nudgeCount?: number,
 *   days?: number, firstDays?: number, repeatDays?: number, maxNudges?: number}} a
 * @returns {boolean}
 */
function isNudgeDue({ signedAt, now = new Date(), nudgeSentAt = null, nudgeCount, days = 3, firstDays, repeatDays, maxNudges }) {
  const s = toDate(signedAt);
  if (!s || Number.isNaN(s.getTime())) return false;
  const n = toDate(now).getTime();
  const first = Math.max(0, Number(firstDays != null ? firstDays : days) || 0);
  const sentAt = toDate(nudgeSentAt);
  if (repeatDays == null || maxNudges == null) {
    if (sentAt) return false;
    return n - s.getTime() >= first * MS_DAY;
  }
  const count = Math.max(0, Number(nudgeCount) || (sentAt ? 1 : 0));
  if (count >= Math.max(0, Number(maxNudges) || 0)) return false;
  if (!sentAt) return n - s.getTime() >= first * MS_DAY;
  const every = Number(repeatDays) || 0;
  if (every <= 0) return false;
  return n - sentAt.getTime() >= every * MS_DAY;
}

/**
 * The configured failed-payment reminder offsets, cleaned (pure): whole days
 * ≥ 1 (day 0 is the event-driven failure email itself), unique, ascending,
 * ≤ `max`. Accepts an array or a "1, 3, 7" string.
 * @returns {number[]}
 */
function normalizeReminderDays(days, { max = 90 } = {}) {
  const arr = Array.isArray(days) ? days : typeof days === 'string' ? days.split(/[\s,;]+/) : [];
  const out = new Set();
  for (const d of arr) {
    if (d === '' || d == null) continue;
    const n = Math.round(Number(d));
    if (Number.isFinite(n) && n >= 1 && n <= max) out.add(n);
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * Is the next failed-payment reminder due? (pure) The n-th reminder
 * (n = noticeCount, 0-based) becomes due at the start of the calendar day
 * `days[n]` days after the failure (tz), as long as n < min(maxNotices,
 * days.length). At most one notice per calendar day, so a worker catching up
 * after an outage still spaces them out instead of sending two at once.
 * @param {{failureAt: Date|string, now?: Date, days?: number[], noticeCount?: number, maxNotices?: number,
 *   lastNoticeAt?: Date|string|null, tz?: string}} a
 * @returns {boolean}
 */
function isFailedReminderDue({ failureAt, now = new Date(), days = [1, 3, 7], noticeCount = 0, maxNotices = 3, lastNoticeAt = null, tz = DEFAULT_TIMEZONE }) {
  const f = toDate(failureAt);
  if (!f || Number.isNaN(f.getTime())) return false;
  const offsets = normalizeReminderDays(days);
  const n = Math.max(0, Number(noticeCount) || 0);
  const cap = Math.min(offsets.length, Math.max(0, Number(maxNotices) || 0));
  if (n >= cap) return false;
  const today = dayNumber(toDate(now), tz);
  if (today < dayNumber(f, tz) + offsets[n] * MS_DAY) return false;
  const last = toDate(lastNoticeAt);
  if (last && !Number.isNaN(last.getTime()) && dayNumber(last, tz) >= today) return false;
  return true;
}

/**
 * "MM/YYYY" for a card expiry — the value stored in
 * reminders.lastCardExpiryNoticeFor so each card gets one notice. '' when unknown.
 */
function cardExpiryKey({ expMonth, expYear } = {}) {
  const m = Number(expMonth);
  const y = Number(expYear);
  if (!m || !y || m < 1 || m > 12) return '';
  return `${String(m).padStart(2, '0')}/${y}`;
}

// Fallback business hours when no send window is configured at all.
const FALLBACK_START_HOUR = 9;
const FALLBACK_END_HOUR = 18;
// The same hours as one 'HH:MM' window (end exclusive, as in a send window):
// what scripts/seedBoot stores as the Alarm Monitoring email hours when the
// appointment send windows it copies have no day on.
const hm = (hour) => `${String(hour).padStart(2, '0')}:00`;
const REMINDER_FALLBACK_HOURS = Object.freeze({ start: hm(FALLBACK_START_HOUR), end: hm(FALLBACK_END_HOUR) });

/**
 * May the payment reminder worker email homeowners right now? Inside the
 * Settings send window for today (sendWindow.isWithinSendWindow); with no
 * windows configured (or every day switched off, which would otherwise stop
 * payment emails for good) it falls back to 9:00–18:00 in tz.
 * @returns {boolean}
 */
function isWithinReminderHours({ sendWindows, now = new Date(), tz = DEFAULT_TIMEZONE }) {
  const sw = sendWindows && typeof sendWindows.toObject === 'function' ? sendWindows.toObject() : sendWindows;
  const anyEnabled = sw && Object.values(sw).some((w) => w && w.enabled);
  if (anyEnabled) return isWithinSendWindow(sw, toDate(now), tz);
  const p = zonedParts(toDate(now), tz);
  return p.hour >= FALLBACK_START_HOUR && p.hour < FALLBACK_END_HOUR;
}

module.exports = {
  reminderDay,
  isReminderDue,
  addMonths,
  monthsBetween,
  cardExpiresBefore,
  cardExpiryKey,
  isNudgeDue,
  normalizeReminderDays,
  isFailedReminderDue,
  isWithinReminderHours,
  REMINDER_FALLBACK_HOURS,
};
