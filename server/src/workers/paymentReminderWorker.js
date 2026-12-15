const cron = require('node-cron');
const env = require('../config/env');
const { resolveScheduleTimezone } = require('../services/sendWindow');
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
// Gates live in emails.sendContractEmail; the worker short-circuits the
// reminder + card passes with {skipped:'reminders_disabled'} when the global
// toggle is off (failed notices and nudges still run — they are not
// "reminders"). Contracts whose own reminders are off, or that are cancelling
// at period end, never get the upcoming / card emails.
//
// Owner: reminders track (S3). Same worker pattern as docusignPoller. Invoice
// receipts and the first failure email are event-driven (Stripe webhook),
// never sent from here. Every send is claim → send → keep or revert
// (compare-and-set), so two workers or a crash mid-run never double-send.

const MS_DAY = 24 * 60 * 60 * 1000;
const BATCH_LIMIT = 200;

let running = false;

// Lazy so the pure helpers below can be required (tests) without models.
const models = () => ({
  AlarmContract: require('../models/AlarmContract'),
  ContractPayment: require('../models/ContractPayment'),
  PortalUser: require('../models/PortalUser'),
  Setting: require('../models/Setting'),
});
const emails = () => require('../services/contracts/emails');
const mailer = () => require('../services/mailer');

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
 * @param {{now?: Date}} [opts]
 * @returns {Promise<{skipped?: string, reminders?: number, cardNotices?: number, failedNotices?: number, nudges?: number, failed?: number}>}
 */
async function runOnce({ now = new Date() } = {}) {
  if (running) return { skipped: 'running' };
  // Alarm Monitoring email goes through Resend only: without it there is
  // nothing to send (SMTP never stands in).
  if (!mailer().isConfiguredFor('monitoring')) return { skipped: 'resend_not_configured' };
  running = true;
  try {
    const { AlarmContract, PortalUser, Setting } = models();
    const setting = await Setting.getSingleton();
    const tz = resolveScheduleTimezone(setting);
    if (!withinMonitoringHours(setting, now)) return { skipped: 'outside_send_window' };

    const cfg = reminderConfig(setting.alarm || {});
    const opts = { now, tz, ...cfg };
    const summary = { reminders: 0, cardNotices: 0, failedNotices: 0, nudges: 0, failed: 0 };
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

    if (summary.reminders || summary.cardNotices || summary.failedNotices || summary.nudges || summary.failed) {
      console.log(
        `[payment-reminders] reminders ${summary.reminders}, card notices ${summary.cardNotices}, failed-payment notices ${summary.failedNotices}, nudges ${summary.nudges}, failed ${summary.failed}`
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

module.exports = { start, runOnce, dueActions, reminderConfig, failureAnchor, sendNudge, tokenSafeKind, futureDate, withinMonitoringHours };
