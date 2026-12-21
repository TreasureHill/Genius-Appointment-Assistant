const cron = require('node-cron');
const env = require('../config/env');
const { resolveScheduleTimezone, zonedParts, zonedTimeToUtc } = require('../services/sendWindow');
const schedule = require('../services/contracts/schedule');

// Monitoring payment emails on a schedule (hourly at minute 23), only inside
// the Alarm Monitoring email hours: Setting.alarm.sendWindows, a monitoring
// manager's setting (Monitoring → Settings), per day of the week in the
// shared schedule timezone (Setting.schedule.timezone, shown to every user);
// see withinMonitoringHours. The Genius Appointments send windows
// (Setting.schedule.sendWindows, an appointments manager's setting) never
// gate these emails: the two modules' settings are separate
// (docs/users-modules-design.md §1); existing installs started from a copy of
// them (seedBoot.migrateAlarmSendWindows). With every day off (the app never
// stores that: PATCH /api/settings/alarm refuses it, and the copy of such a
// week stores 09:00–18:00 every day instead; only a value written outside
// the app can be) the hours fall back to 9:00–18:00 every day
// (schedule.isWithinReminderHours) rather than holding these emails for
// good. Only the scheduled emails below wait for the hours;
// emails a person or an event triggers (portal invites, pay links, receipts,
// welcome packets, admin alerts) are sent at once by their own code.
// Every knob lives in Setting.alarm (Alarm Monitoring → Settings → Reminders & emails):
//  - "upcoming payment" reminder reminderDaysBefore days before
//    billing.currentPeriodEnd for ACTIVE contracts (schedule.isReminderDue),
//    claimed per period on reminders.lastRemindedPeriodEnd; claim reverted
//    (CAS) if the send fails
//  - "card expires before the next charge" (schedule.cardExpiresBefore), once
//    per expiry (reminders.lastCardExpiryNoticeFor)
//  - failed-payment reminders for past_due / unpaid contracts on the day
//    offsets failedPaymentReminderDays (default 1, 3, 7) after the failure,
//    at most maxFailedPaymentReminders per failure (schedule.isFailedReminderDue).
//    The failure is anchored on the newest missed invoice
//    (ContractPayment.missed → invoiceCreatedAt), falling back to
//    billing.lastFailureAt; the counter lives in reminders.failedNoticeCount /
//    failedNoticeForFailureAt and billing.js resets it when a payment lands.
//    A new failed invoice restarts the cadence. (The event-driven
//    'payment_failed' email at the moment of failure is billing.js's.)
//  - "set up your payment" nudges for signed contracts still awaiting payment:
//    first paymentSetupNudgeDays after signing, then every
//    paymentSetupNudgeRepeatDays, at most maxPaymentSetupNudges
//    (schedule.isNudgeDue, paymentSetupNudgeSentAt / paymentSetupNudgeCount).
//    When payLinkOnSign is on each portal user gets a personal nudge carrying
//    the magic pay link (paylink.payNowUrl) instead of the password page. It
//    goes out as kind 'pay_link', a PERSONAL kind emails.js never BCCs to the
//    internal contracts inbox: a copy of the link there would log anyone
//    reading that inbox straight into the homeowner's account. tokenSafeKind
//    enforces the rule — a URL carrying '#t=' only travels in a kind listed
//    in emails.PERSONAL_LINK_KINDS, otherwise the token-free nudge goes out.
//  - the failed-payment reminder only quotes Stripe's next retry date while
//    it is still ahead (futureDate): a past date reads as a glitch.
//  - setup reminders (docs/clients-portal-design.md §4.5): setup_reminder 2
//    and 5 days after activation (the first payment; the signature when the
//    payment came first), at most two, for current active / past_due /
//    unpaid contracts whose alarm.setup.status is explicitly not_started |
//    in_progress | needs_confirmation and that were signed on or after
//    Setting.alarm.setupFeatureStartedAt (setupReminderDue). Never while
//    awaiting_payment, never for '' (unknown) or 'legacy'. Claimed on
//    alarm.setup.reminderCount / lastReminderAt; switched off by
//    Setting.alarm.setupRemindersEnabled. The emails are routes/contractSetup's
//    sendSetupReminders, the ones staff send from the contract page.
//  - open cancellation requests (§3.5): a client's "Cancel my service" that
//    staff have not finished (cancelRequest.handledAt null) one business day
//    after it was made (Monday to Friday in the schedule timezone,
//    addBusinessDays) gets a minimal admin alert, then one a day until it is
//    handled (cancelAlertDue). Each alert that went out is an 'alert' event
//    {kind: 'cancel_request_open'}; the newest one is the "already alerted
//    today" check, so a failed send is simply tried at the next run.
// Gates live in emails.sendContractEmail; the worker short-circuits the
// reminder + card passes with {skipped:'reminders_disabled'} when the global
// toggle is off (failed notices, nudges, setup reminders and cancellation
// alerts still run — they are not payment "reminders"). Contracts whose own reminders are off, or that are cancelling
// at period end, never get the upcoming / card emails.
//
// Owner: reminders track (S3); the setup reminders and the cancellation-request
// alerts are the portal & setup track's (S4). Same worker pattern as docusignPoller. Invoice
// receipts and the first failure email are event-driven (Stripe webhook),
// never sent from here. Every send is claim → send → keep or revert
// (compare-and-set), so two workers or a crash mid-run never double-send.

const MS_DAY = 24 * 60 * 60 * 1000;
const BATCH_LIMIT = 200;

// Setup reminders (§4.5): days after activation, one entry per reminder.
const SETUP_REMINDER_DAYS = Object.freeze([2, 5]);
// Never two setup reminders closer together than this (one staff sent from
// the contract page counts), so a contract that became eligible late does not
// get both on consecutive runs.
const SETUP_REMINDER_MIN_GAP_DAYS = 2;
// Paid and running: "While awaiting_payment, no setup reminder" (§4.5).
const SETUP_REMINDER_CONTRACT_STATUSES = Object.freeze(['active', 'past_due', 'unpaid']);
// Explicit setup statuses that still need the homeowner (routes/contractSetup
// REMINDER_STATUSES; contractSchedule.test.js keeps the two equal).
const SETUP_REMINDER_SETUP_STATUSES = Object.freeze(['not_started', 'in_progress', 'needs_confirmation']);
// ContractEvent 'alert' meta.kind of the repeat cancellation-request alert.
const CANCEL_ALERT_KIND = 'cancel_request_open';

let running = false;

// Lazy so the pure helpers below can be required (tests) without models.
const models = () => ({
  AlarmContract: require('../models/AlarmContract'),
  ContractEvent: require('../models/ContractEvent'),
  ContractPayment: require('../models/ContractPayment'),
  PortalUser: require('../models/PortalUser'),
  Setting: require('../models/Setting'),
});
const emails = () => require('../services/contracts/emails');
const mailer = () => require('../services/mailer');
const eventLogger = () => require('../services/contracts/eventLogger');

const clampInt = (v, min, max, dflt) => {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, n));
};
const sameTime = (a, b) => (a ? new Date(a).getTime() : null) === (b ? new Date(b).getTime() : null);

/**
 * The worker's knobs from Setting.alarm, cleaned and defaulted (pure).
 * @param {object} [alarm] Setting.alarm
 */
function reminderConfig(alarm = {}) {
  const a = alarm || {};
  return {
    remindersOn: a.paymentRemindersEnabled !== false,
    failedEmailsOn: a.sendFailedPaymentEmails !== false,
    daysBefore: clampInt(a.reminderDaysBefore, 1, 14, 3),
    failedDays: schedule.normalizeReminderDays(a.failedPaymentReminderDays === undefined ? [1, 3, 7] : a.failedPaymentReminderDays),
    maxFailed: clampInt(a.maxFailedPaymentReminders, 0, 20, 3),
    nudgeDays: clampInt(a.paymentSetupNudgeDays, 1, 60, 3),
    nudgeRepeatDays: clampInt(a.paymentSetupNudgeRepeatDays, 1, 60, 4),
    maxNudges: clampInt(a.maxPaymentSetupNudges, 0, 20, 3),
    payLinkOnSign: a.payLinkOnSign !== false,
    payLinkTtlDays: a.payLinkTtlDays,
  };
}

/**
 * When the current failure happened, for the cadence (pure): the newest
 * missed invoice's date (stable per invoice — billing.lastFailureAt moves
 * with every re-sync of an unpaid row), else billing.lastFailureAt.
 * @returns {Date|null}
 */
function failureAnchor(c, openPayment) {
  const p = openPayment || null;
  if (p && (p.missed || p.attempted || Number(p.attemptCount) > 0)) {
    const at = p.invoiceCreatedAt || p.periodStart;
    if (at) return new Date(at);
  }
  const b = (c && c.billing) || {};
  return b.lastFailureAt ? new Date(b.lastFailureAt) : null;
}

/**
 * Is it inside the Alarm Monitoring email hours? (pure) alarm.sendWindows in
 * the schedule timezone, through schedule.isWithinReminderHours: every day
 * off, or no hours at all (a plain object without them), means 9:00–18:00
 * every day. Never reads the Genius Appointments send windows
 * (schedule.sendWindows), whatever they say (see the header).
 * @param {object} setting Setting doc / lean (alarm.sendWindows and the timezone are read)
 * @param {Date} [now]
 * @returns {boolean}
 */
function withinMonitoringHours(setting, now = new Date()) {
  const sendWindows = setting && setting.alarm ? setting.alarm.sendWindows : undefined;
  return schedule.isWithinReminderHours({ sendWindows, now, tz: resolveScheduleTimezone(setting) });
}

// Effective nudge count: a pre-cadence contract nudged once has count 0.
const nudgeCountOf = (c) => Math.max(0, Number(c.paymentSetupNudgeCount) || (c.paymentSetupNudgeSentAt ? 1 : 0));

/**
 * `d` as a Date when it is still ahead of `now`, else null (pure). Stripe's
 * nextPaymentAttempt stays on a row after that retry has also failed; the
 * reminder must not promise "we'll try again on <a date gone by>".
 * @param {Date|string|number|null} d
 * @param {Date} [now]
 * @returns {Date|null}
 */
function futureDate(d, now = new Date()) {
  if (!d) return null;
  const at = new Date(d);
  return Number.isNaN(at.getTime()) || at.getTime() <= now.getTime() ? null : at;
}

/**
 * The email kind a URL may travel in (pure). A URL carrying a one-time token
 * ('#t=') is only allowed in a kind emails.js lists as personal (never BCC'd
 * to the internal inbox); any other URL may go in any kind.
 * @param {string} kind the kind the caller wants to send
 * @param {string} url
 * @param {Set<string>|undefined} personalKinds emails.PERSONAL_LINK_KINDS
 * @returns {string|null} the kind, or null = this URL must not be sent as this kind
 */
function tokenSafeKind(kind, url, personalKinds) {
  if (!/#t=/.test(String(url || ''))) return kind;
  return personalKinds && typeof personalKinds.has === 'function' && personalKinds.has(kind) ? kind : null;
}

/**
 * What is due for one contract right now (pure).
 * @param {object} c lean AlarmContract
 * @param {{now: Date, tz: string, daysBefore: number, remindersOn: boolean, failedEmailsOn?: boolean,
 *   failedDays?: number[], maxFailed?: number, nudgeDays?: number, nudgeRepeatDays?: number, maxNudges?: number,
 *   openPayment?: object|null}} o  openPayment = the newest missed ContractPayment row, when known
 * @returns {{reminder: 'upcoming_payment'|null, periodEnd: Date|null, cardNotice: string|null,
 *   nudge: boolean, nudgeCount: number, failedNotice: boolean, failureAt: Date|null, noticeCount: number}}
 */
function dueActions(c, o) {
  const {
    now, tz, daysBefore, remindersOn, failedEmailsOn = true, failedDays = [], maxFailed = 0,
    nudgeDays, nudgeRepeatDays, maxNudges, openPayment = null,
  } = o;
  const out = { reminder: null, periodEnd: null, cardNotice: null, nudge: false, nudgeCount: 0, failedNotice: false, failureAt: null, noticeCount: 0 };
  const b = c.billing || {};
  const rem = c.reminders || {};
  const billed = ['active', 'past_due'].includes(c.status);
  const remindable = remindersOn && billed && rem.enabled !== false && !b.cancelAtPeriodEnd && b.currentPeriodEnd;
  if (remindable) {
    // Only an active contract hears "we'll charge you on …": a past-due one
    // is on the failure cadence below instead.
    if (c.status === 'active') {
      const due = schedule.isReminderDue({
        periodEnd: b.currentPeriodEnd,
        daysBefore,
        now,
        tz,
        lastRemindedPeriodEnd: rem.lastRemindedPeriodEnd,
      });
      if (due) {
        out.reminder = 'upcoming_payment';
        out.periodEnd = new Date(b.currentPeriodEnd);
      }
    }
    const key = schedule.cardExpiryKey({ expMonth: b.pmExpMonth, expYear: b.pmExpYear });
    if (key && key !== rem.lastCardExpiryNoticeFor &&
        schedule.cardExpiresBefore({ expMonth: b.pmExpMonth, expYear: b.pmExpYear }, b.currentPeriodEnd)) {
      out.cardNotice = key;
    }
  }
  // Failed-payment cadence.
  const cadenceOn = failedEmailsOn && Array.isArray(failedDays) && failedDays.length > 0 && Number(maxFailed) > 0;
  if (cadenceOn && ['past_due', 'unpaid'].includes(c.status)) {
    const anchor = failureAnchor(c, openPayment);
    if (anchor) {
      const sameFailure = Boolean(rem.failedNoticeForFailureAt) && sameTime(rem.failedNoticeForFailureAt, anchor);
      const count = sameFailure ? Math.max(0, Number(rem.failedNoticeCount) || 0) : 0;
      out.failureAt = anchor;
      out.noticeCount = count;
      out.failedNotice = schedule.isFailedReminderDue({
        failureAt: anchor,
        now,
        tz,
        days: failedDays,
        noticeCount: count,
        maxNotices: maxFailed,
        lastNoticeAt: sameFailure ? rem.lastFailedNoticeAt : null,
      });
    }
  }
  // Payment-setup nudges.
  if (c.status === 'awaiting_payment' && !c.needsAttention && c.portal && c.portal.invitedAt) {
    out.nudgeCount = nudgeCountOf(c);
    const cadence = nudgeRepeatDays != null && maxNudges != null;
    out.nudge = schedule.isNudgeDue({
      signedAt: c.signedAt,
      now,
      nudgeSentAt: c.paymentSetupNudgeSentAt,
      nudgeCount: out.nudgeCount,
      days: nudgeDays != null ? nudgeDays : 3,
      ...(cadence ? { firstDays: nudgeDays != null ? nudgeDays : 3, repeatDays: nudgeRepeatDays, maxNudges } : {}),
    });
  }
  return out;
}

// Milliseconds of a date-ish value, or null when missing / invalid.
const timeOf = (d) => {
  if (d == null || d === '') return null;
  const ms = new Date(d).getTime();
  return Number.isNaN(ms) ? null : ms;
};

/**
 * When the setup reminder clock starts (pure, §4.5): activation, i.e. the
 * first payment (billing.firstPaidAt, else the subscription start), or the
 * signature when the payment came first: whichever is later.
 * @param {object} c lean AlarmContract
 * @returns {Date|null} null when neither is known
 */
function setupReminderAnchor(c) {
  const b = (c && c.billing) || {};
  const activated = timeOf(b.firstPaidAt) ?? timeOf(b.startedAt);
  const signed = timeOf(c && c.signedAt);
  if (activated == null && signed == null) return null;
  return new Date(Math.max(activated ?? -Infinity, signed ?? -Infinity));
}

/**
 * Which setup reminder is due now (pure, §4.5): 1 or 2, or 0 for none. Only a
 * current, paid and running contract (active | past_due | unpaid) whose
 * setup status is explicitly not_started | in_progress | needs_confirmation,
 * signed on or after the day setup went live (featureStartedAt, none = no
 * reminders at all) and not purged. Reminder n is due days[n-1] days after
 * setupReminderAnchor, and never within minGapDays of the previous one
 * (alarm.setup.lastReminderAt, a staff reminder included).
 * @param {object} c lean AlarmContract
 * @param {{now: Date, featureStartedAt: Date|string|null, days?: number[], minGapDays?: number}} o
 * @returns {number}
 */
function setupReminderDue(c, { now, featureStartedAt, days = SETUP_REMINDER_DAYS, minGapDays = SETUP_REMINDER_MIN_GAP_DAYS }) {
  if (!c || c.isCurrent === false || !SETUP_REMINDER_CONTRACT_STATUSES.includes(c.status)) return 0;
  const setup = (c.alarm && c.alarm.setup) || {};
  if (!SETUP_REMINDER_SETUP_STATUSES.includes(setup.status) || setup.purgedAt) return 0;
  const since = timeOf(featureStartedAt);
  const signed = timeOf(c.signedAt);
  if (since == null || signed == null || signed < since) return 0;
  const count = Math.max(0, Math.floor(Number(setup.reminderCount) || 0));
  if (count >= days.length) return 0;
  const anchor = setupReminderAnchor(c);
  const at = now.getTime();
  if (!anchor || at < anchor.getTime() + days[count] * MS_DAY) return 0;
  const last = timeOf(setup.lastReminderAt);
  if (last != null && at - last < minGapDays * MS_DAY) return 0;
  return count + 1;
}

// The calendar date `i` days after {year, month, day}, with its weekday (0 = Sunday).
function dayAfter({ year, month, day }, i) {
  const d = new Date(Date.UTC(year, month - 1, day + i, 12));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), weekday: d.getUTCDay() };
}
const isWeekday = (w) => w >= 1 && w <= 5;

/**
 * The instant `n` business days (Monday to Friday in `tz`) after `date`, at
 * the same wall-clock time (pure). A start on a weekend counts from Monday
 * 00:00, so a request made on Saturday leaves staff all of Monday. There are
 * no public holidays: the app keeps no holiday calendar.
 * @param {Date|string} date
 * @param {number} n whole business days
 * @param {string} tz IANA timezone (the shared schedule timezone)
 * @returns {Date|null} null for a missing / invalid date
 */
function addBusinessDays(date, n, tz) {
  const ms = timeOf(date);
  if (ms == null) return null;
  const p = zonedParts(new Date(ms), tz);
  let cur = { year: p.year, month: p.month, day: p.day, weekday: p.weekday };
  let wall = { hour: p.hour, minute: p.minute, second: p.second || 0 };
  if (!isWeekday(cur.weekday)) {
    while (!isWeekday(cur.weekday)) cur = dayAfter(cur, 1);
    wall = { hour: 0, minute: 0, second: 0 };
  }
  for (let left = Math.max(0, Math.floor(Number(n) || 0)); left > 0; ) {
    cur = dayAfter(cur, 1);
    if (isWeekday(cur.weekday)) left -= 1;
  }
  const at = zonedTimeToUtc({ year: cur.year, month: cur.month, day: cur.day, hour: wall.hour, minute: wall.minute }, tz);
  return new Date(at.getTime() + wall.second * 1000);
}

// Calendar day of an instant in `tz`, as a comparable number.
function localDay(date, tz) {
  const p = zonedParts(date, tz);
  return Date.UTC(p.year, p.month - 1, p.day);
}

// "2026-06-10": the day of an instant in `tz` (alert titles).
function localDate(date, tz) {
  const p = zonedParts(new Date(date), tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/**
 * Is the "cancellation request still open" alert due? (pure, §3.5) For a
 * request staff have not finished (cancelRequest.requestedAt set, handledAt
 * null) on a current contract: from one business day after the request
 * (addBusinessDays), then once a calendar day in `tz` until it is handled.
 * @param {object} c lean AlarmContract
 * @param {{now: Date, tz: string, lastAlertAt?: Date|string|null}} o lastAlertAt = the newest repeat alert for this request
 * @returns {boolean}
 */
function cancelAlertDue(c, { now, tz, lastAlertAt = null }) {
  const r = (c && c.cancelRequest) || {};
  if (!c || c.isCurrent === false || !r.requestedAt || r.handledAt) return false;
  const due = addBusinessDays(r.requestedAt, 1, tz);
  if (!due || now.getTime() < due.getTime()) return false;
  const last = timeOf(lastAlertAt);
  return last == null || localDay(new Date(last), tz) < localDay(now, tz);
}

// Claim → send → keep or revert. `claim` is the compare-and-set filter extra
// and `set` the fields it writes; `revert` puts the previous values back,
// guarded on our own claim so a newer claim is never undone.
async function claimAndSend(c, { claim, set, revert, send }) {
  const { AlarmContract } = models();
  const won = await AlarmContract.findOneAndUpdate({ _id: c._id, ...claim }, { $set: set }, { new: true }).lean();
  if (!won) return 'claimed';
  let r;
  try {
    r = await send(won);
  } catch (err) {
    r = { ok: false, error: err.message };
  }
  if (r && r.ok) return 'sent';
  // A missing address won't fix itself by retrying hourly; everything else
  // (provider down, toggled off mid-run) gives the slot back.
  if (r && r.skipped === 'no_recipient') return 'skipped';
  await AlarmContract.updateOne({ _id: c._id, ...set }, { $set: revert });
  return r && r.skipped ? 'skipped' : 'failed';
}

// The newest invoice Stripe tried and could not collect (the failure the
// cadence is about), else the newest open one.
async function latestMissedPayment(contractId) {
  const { ContractPayment } = models();
  const missed = await ContractPayment.findOne({ contract: contractId, missed: true })
    .sort({ invoiceCreatedAt: -1, periodStart: -1 })
    .lean();
  if (missed) return missed;
  return ContractPayment.findOne({ contract: contractId, status: { $in: ['open', 'uncollectible'] } })
    .sort({ periodStart: -1, invoiceCreatedAt: -1 })
    .lean();
}

/**
 * One setup reminder for a claimed contract (§4.5), through routes/
 * contractSetup's sendSetupReminders: the emails staff send from the contract
 * page, one personal email per portal account (a set-password link for an
 * account with no password yet). Its per-account results become the claim's
 * outcome: any email sent → ok; no account with an address → skipped
 * 'no_recipient' (the claim is kept: an hourly retry would not find one
 * either); every account skipped for one reason (switched off, mailer not
 * configured) → that skip; otherwise the first error. Both give the slot back.
 * @param {object} fresh the claimed contract (lean)
 * @param {number} reminderNumber 1 or 2
 * @param {{setup?: object}} [o] routes/contractSetup's `setup` helpers (tests)
 * @returns {Promise<{ok: boolean, sent?: number, skipped?: string, error?: string}>}
 */
async function sendSetupReminder(fresh, reminderNumber, { setup = null } = {}) {
  const helpers = setup || require('../routes/contractSetup').setup;
  const r = await helpers.sendSetupReminders(fresh, { reminderNumber, actor: 'reminder_worker' });
  const results = r && Array.isArray(r.results) ? r.results.filter(Boolean) : [];
  if (r && r.sent > 0) return { ok: true, sent: r.sent };
  if (!results.length) return { ok: false, skipped: 'no_recipient' };
  const skips = new Set(results.map((x) => x.skipped || ''));
  if (skips.size === 1 && !skips.has('')) return { ok: false, skipped: [...skips][0] };
  // A real failure says more than a skip next to it.
  const failed = results.find((x) => x.error && !x.skipped) || results.find((x) => x.error);
  return { ok: false, error: (failed && failed.error) || 'send_failed' };
}

/**
 * The repeat staff alert for a cancellation request nobody finished (§3.5):
 * a minimal admin alert (title and link only), then an 'alert' event
 * {kind: 'cancel_request_open'}, logged only once the email went out so a
 * failed send is tried again at the next run (cancelAlertDue reads the
 * newest such event).
 * @param {object} c lean AlarmContract with an open cancelRequest
 * @param {{tz: string}} o
 * @returns {Promise<'sent'|'skipped'|'failed'>}
 */
async function alertOpenCancelRequest(c, { tz }) {
  const r = c.cancelRequest || {};
  const since = localDate(r.requestedAt, tz);
  const when = r.effective === 'today' ? 'effective today' : 'effective at the end of the paid period';
  let res;
  try {
    res = await emails().sendAdminAlert({
      contract: c,
      alertKind: CANCEL_ALERT_KIND,
      title: `${c.number}: the client's cancellation request of ${since} (${when}) is still open. Finish it in the Cancel dialog.`,
      minimal: true,
    });
  } catch (err) {
    res = { ok: false, error: err.message };
  }
  if (!res || !res.ok) return res && res.skipped ? 'skipped' : 'failed';
  await eventLogger().logContractEvent({
    contract: c,
    type: 'alert',
    actor: 'reminder_worker',
    message: `The cancellation request of ${since} is still open: staff alerted again`,
    meta: { kind: CANCEL_ALERT_KIND, requestedAt: new Date(r.requestedAt) },
  });
  return 'sent';
}

/**
 * @param {{now?: Date}} [opts]
 * @returns {Promise<{skipped?: string, reminders?: number, cardNotices?: number, failedNotices?: number, nudges?: number,
 *   setupReminders?: number, cancelAlerts?: number, failed?: number}>}
 */
async function runOnce({ now = new Date() } = {}) {
  if (running) return { skipped: 'running' };
  // Alarm Monitoring email goes through Resend only: without it there is
  // nothing to send (SMTP never stands in).
  if (!mailer().isConfiguredFor('monitoring')) return { skipped: 'resend_not_configured' };
  running = true;
  try {
    const { AlarmContract, ContractEvent, PortalUser, Setting } = models();
    const setting = await Setting.getSingleton();
    const tz = resolveScheduleTimezone(setting);
    if (!withinMonitoringHours(setting, now)) return { skipped: 'outside_send_window' };

    const cfg = reminderConfig(setting.alarm || {});
    const opts = { now, tz, ...cfg };
    const summary = { reminders: 0, cardNotices: 0, failedNotices: 0, nudges: 0, setupReminders: 0, cancelAlerts: 0, failed: 0 };
    const tally = (outcome, key) => {
      if (outcome === 'sent') summary[key] += 1;
      else if (outcome === 'failed') summary.failed += 1;
    };
    const send = (c, kind, data, to) =>
      emails().sendContractEmail({ contract: c, kind, data, to, actor: 'reminder_worker' });

    // ---- 1. Upcoming payment reminder + card expiry ---------------------------
    if (cfg.remindersOn) {
      // Charges within the reminder horizon (+1 day for the timezone edge),
      // plus anything whose card may lapse before the next charge.
      const horizon = new Date(now.getTime() + (cfg.daysBefore + 1) * MS_DAY);
      const candidates = await AlarmContract.find({
        isCurrent: true,
        status: { $in: ['active', 'past_due'] },
        'reminders.enabled': { $ne: false },
        'billing.cancelAtPeriodEnd': { $ne: true },
        'billing.currentPeriodEnd': { $gt: now },
        $or: [{ 'billing.currentPeriodEnd': { $lte: horizon } }, { 'billing.pmExpYear': { $ne: null } }],
      })
        .limit(BATCH_LIMIT * 5)
        .lean();

      for (const c of candidates) {
        const due = dueActions(c, opts);
        if (due.reminder) {
          const prev = c.reminders || {};
          const outcome = await claimAndSend(c, {
            claim: {
              'reminders.lastRemindedPeriodEnd': { $ne: due.periodEnd },
              'billing.currentPeriodEnd': due.periodEnd,
            },
            set: { 'reminders.lastRemindedPeriodEnd': due.periodEnd, 'reminders.lastRemindedAt': now },
            revert: {
              'reminders.lastRemindedPeriodEnd': prev.lastRemindedPeriodEnd || null,
              'reminders.lastRemindedAt': prev.lastRemindedAt || null,
            },
            send: (fresh) => send(fresh, 'upcoming_payment', { chargeDate: due.periodEnd }),
          });
          tally(outcome, 'reminders');
        }
        if (due.cardNotice) {
          const prevKey = (c.reminders && c.reminders.lastCardExpiryNoticeFor) || '';
          const outcome = await claimAndSend(c, {
            claim: { 'reminders.lastCardExpiryNoticeFor': { $ne: due.cardNotice } },
            set: { 'reminders.lastCardExpiryNoticeFor': due.cardNotice },
            revert: { 'reminders.lastCardExpiryNoticeFor': prevKey },
            send: (fresh) =>
              send(fresh, 'card_expiring', {
                expMonth: fresh.billing.pmExpMonth,
                expYear: fresh.billing.pmExpYear,
                chargeDate: fresh.billing.currentPeriodEnd,
              }),
          });
          tally(outcome, 'cardNotices');
        }
      }
    }

    // ---- 2. Failed-payment reminder cadence ------------------------------------
    if (cfg.failedEmailsOn && cfg.failedDays.length && cfg.maxFailed > 0) {
      const delinquent = await AlarmContract.find({ isCurrent: true, status: { $in: ['past_due', 'unpaid'] } })
        .limit(BATCH_LIMIT * 5)
        .lean();
      for (const c of delinquent) {
        const openPayment = await latestMissedPayment(c._id);
        const due = dueActions(c, { ...opts, openPayment });
        if (!due.failedNotice) continue;
        const prev = c.reminders || {};
        const prevCount = Math.max(0, Number(prev.failedNoticeCount) || 0);
        const prevKey = prev.failedNoticeForFailureAt || null;
        const outcome = await claimAndSend(c, {
          // Exactly the state we read: two workers can't both count a notice.
          claim: {
            status: { $in: ['past_due', 'unpaid'] },
            'reminders.failedNoticeCount': prevCount ? prevCount : { $in: [0, null] },
            'reminders.failedNoticeForFailureAt': prevKey,
          },
          set: {
            'reminders.failedNoticeCount': due.noticeCount + 1,
            'reminders.lastFailedNoticeAt': now,
            'reminders.failedNoticeForFailureAt': due.failureAt,
          },
          revert: {
            'reminders.failedNoticeCount': prevCount,
            'reminders.lastFailedNoticeAt': prev.lastFailedNoticeAt || null,
            'reminders.failedNoticeForFailureAt': prevKey,
          },
          send: (fresh) =>
            send(fresh, 'payment_failed', {
              payment: openPayment || {},
              failureMessage: (openPayment && openPayment.failureMessage) || fresh.billing.lastFailureMessage || '',
              // Only a retry still ahead is worth announcing (see futureDate).
              nextAttemptAt: futureDate(openPayment && openPayment.nextPaymentAttempt, now),
              reminder: true,
              noticeNumber: due.noticeCount + 1,
              maxNotices: cfg.maxFailed,
            }),
        });
        tally(outcome, 'failedNotices');
      }
    }

    // ---- 3. Payment-setup nudges -------------------------------------------------
    if (cfg.maxNudges > 0) {
      const signedBefore = new Date(now.getTime() - cfg.nudgeDays * MS_DAY);
      const repeatBefore = new Date(now.getTime() - cfg.nudgeRepeatDays * MS_DAY);
      const unpaid = await AlarmContract.find({
        isCurrent: true,
        status: 'awaiting_payment',
        needsAttention: { $in: ['', null] },
        'portal.invitedAt': { $ne: null },
        signedAt: { $ne: null, $lte: signedBefore },
        $or: [{ paymentSetupNudgeSentAt: null }, { paymentSetupNudgeSentAt: { $lte: repeatBefore } }],
      })
        .limit(BATCH_LIMIT)
        .lean();
      for (const c of unpaid) {
        const due = dueActions(c, opts);
        if (!due.nudge) continue;
        const prevSentAt = c.paymentSetupNudgeSentAt || null;
        const prevCount = Math.max(0, Number(c.paymentSetupNudgeCount) || 0);
        const outcome = await claimAndSend(c, {
          claim: {
            status: 'awaiting_payment',
            paymentSetupNudgeSentAt: prevSentAt,
            paymentSetupNudgeCount: prevCount ? prevCount : { $in: [0, null] },
          },
          set: { paymentSetupNudgeSentAt: now, paymentSetupNudgeCount: due.nudgeCount + 1 },
          revert: { paymentSetupNudgeSentAt: prevSentAt, paymentSetupNudgeCount: prevCount },
          send: (fresh) => sendNudge(fresh, { cfg, send, PortalUser }),
        });
        tally(outcome, 'nudges');
      }
    }

    // ---- 4. Setup reminders (§4.5) ------------------------------------------------
    const alarm = setting.alarm || {};
    const featureStartedAt = alarm.setupFeatureStartedAt || null;
    if (alarm.setupRemindersEnabled !== false && timeOf(featureStartedAt) != null) {
      // The anchor is never before the signature, so nothing signed in the
      // last SETUP_REMINDER_DAYS[0] days can be due yet.
      const signedBy = new Date(now.getTime() - SETUP_REMINDER_DAYS[0] * MS_DAY);
      const pending = await AlarmContract.find({
        isCurrent: true,
        status: { $in: SETUP_REMINDER_CONTRACT_STATUSES },
        'alarm.setup.status': { $in: SETUP_REMINDER_SETUP_STATUSES },
        'alarm.setup.reminderCount': { $not: { $gte: SETUP_REMINDER_DAYS.length } },
        'alarm.setup.purgedAt': null,
        signedAt: { $gte: new Date(featureStartedAt), $lte: signedBy },
      })
        .limit(BATCH_LIMIT)
        .lean();
      for (const c of pending) {
        const number = setupReminderDue(c, { now, featureStartedAt });
        if (!number) continue;
        const prev = (c.alarm && c.alarm.setup) || {};
        const prevCount = Math.max(0, Math.floor(Number(prev.reminderCount) || 0));
        const prevAt = prev.lastReminderAt || null;
        const outcome = await claimAndSend(c, {
          // Exactly the state we read: a staff reminder or a submit in
          // between makes the claim lose.
          claim: {
            status: { $in: SETUP_REMINDER_CONTRACT_STATUSES },
            'alarm.setup.status': { $in: SETUP_REMINDER_SETUP_STATUSES },
            'alarm.setup.reminderCount': prevCount ? prevCount : { $in: [0, null] },
            'alarm.setup.lastReminderAt': prevAt,
          },
          set: { 'alarm.setup.reminderCount': number, 'alarm.setup.lastReminderAt': now },
          revert: { 'alarm.setup.reminderCount': prevCount, 'alarm.setup.lastReminderAt': prevAt },
          send: (fresh) => sendSetupReminder(fresh, number),
        });
        tally(outcome, 'setupReminders');
      }
    }

    // ---- 5. Cancellation requests staff have not finished (§3.5) ---------------------
    // A business day is never shorter than a calendar day.
    const dayOld = new Date(now.getTime() - MS_DAY);
    const openRequests = await AlarmContract.find({
      isCurrent: true,
      'cancelRequest.requestedAt': { $ne: null, $lte: dayOld },
      'cancelRequest.handledAt': null,
    })
      .limit(BATCH_LIMIT)
      .lean();
    for (const c of openRequests) {
      const last = await ContractEvent.findOne({
        contract: c._id,
        type: 'alert',
        'meta.kind': CANCEL_ALERT_KIND,
        createdAt: { $gte: new Date(c.cancelRequest.requestedAt) },
      })
        .sort({ createdAt: -1 })
        .select('createdAt')
        .lean();
      if (!cancelAlertDue(c, { now, tz, lastAlertAt: last && last.createdAt })) continue;
      tally(await alertOpenCancelRequest(c, { tz }), 'cancelAlerts');
    }

    if (Object.values(summary).some(Boolean)) {
      console.log(
        `[payment-reminders] reminders ${summary.reminders}, card notices ${summary.cardNotices}, failed-payment notices ${summary.failedNotices}, nudges ${summary.nudges}, setup reminders ${summary.setupReminders}, cancellation alerts ${summary.cancelAlerts}, failed ${summary.failed}`
      );
    }
    return cfg.remindersOn ? summary : { ...summary, skipped: 'reminders_disabled' };
  } finally {
    running = false;
  }
}

// One nudge per portal user with a personal magic pay link (payLinkOnSign),
// else the classic single email pointing at the password-protected pay page.
// The personal link goes out as kind 'pay_link' (one email per user, To that
// user only): emails.js lists it in PERSONAL_LINK_KINDS, so the internal
// inbox never gets a copy of a live login token. Should emails.js ever stop
// treating it as personal, tokenSafeKind refuses and the token-free nudge
// goes out instead — the link may be less convenient, never leaked.
// `paylink` / `personalKinds` are injectable for tests; production resolves them.
let warnedUnsafeKind = false;
async function sendNudge(fresh, { cfg, send, PortalUser, paylink: injectedPaylink = null, personalKinds = null }) {
  if (cfg.payLinkOnSign) {
    let paylink = injectedPaylink;
    if (!paylink) {
      try {
        paylink = require('../services/contracts/paylink');
      } catch (err) {
        console.warn('[payment-reminders] pay link module unavailable, nudging with the portal link', err.message);
      }
    }
    const users = paylink
      ? await PortalUser.find({ contracts: fresh._id, disabled: { $ne: true } }).select('email name tokenVersion passwordHash').lean()
      : [];
    const kinds = personalKinds || emails().PERSONAL_LINK_KINDS;
    const ttlDays = typeof paylink?.clampTtlDays === 'function' ? paylink.clampTtlDays(cfg.payLinkTtlDays) : cfg.payLinkTtlDays;
    const results = [];
    for (const u of users) {
      if (!u || !u.email) continue;
      const payLinkUrl = paylink.payNowUrl(fresh, u, { ttlDays: cfg.payLinkTtlDays });
      const kind = tokenSafeKind('pay_link', payLinkUrl, kinds);
      if (!kind) {
        if (!warnedUnsafeKind) {
          warnedUnsafeKind = true;
          console.warn('[payment-reminders] pay_link is not a personal email kind in this build; nudging without the magic link');
        }
        results.length = 0;
        break;
      }
      results.push(
        await send(
          fresh,
          kind,
          { payLinkUrl, recipientName: u.name || '', ttlDays, nudge: true, nudgeNumber: Math.max(1, Number(fresh.paymentSetupNudgeCount) || 1) },
          u.email
        )
      );
    }
    const ok = results.find((r) => r && r.ok);
    if (ok) return ok;
    if (results.length) return results[0];
  }
  return send(fresh, 'payment_nudge', {});
}

function start() {
  if (!env.stripe.configured) {
    console.log('[payment-reminders] worker not starting — Stripe not configured');
    return;
  }
  cron.schedule('23 * * * *', () => {
    runOnce().catch((e) => console.error('[payment-reminders]', e.message));
  });
  console.log('[payment-reminders] worker started (hourly at :23, inside the Alarm Monitoring email hours)');
}

module.exports = {
  start,
  runOnce,
  dueActions,
  reminderConfig,
  failureAnchor,
  sendNudge,
  tokenSafeKind,
  futureDate,
  withinMonitoringHours,
  // Setup reminders and open cancellation requests (§4.5, §3.5)
  SETUP_REMINDER_DAYS,
  SETUP_REMINDER_MIN_GAP_DAYS,
  SETUP_REMINDER_CONTRACT_STATUSES,
  SETUP_REMINDER_SETUP_STATUSES,
  CANCEL_ALERT_KIND,
  setupReminderAnchor,
  setupReminderDue,
  sendSetupReminder,
  addBusinessDays,
  cancelAlertDue,
  alertOpenCancelRequest,
};
