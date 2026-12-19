const cron = require('node-cron');
const env = require('../config/env');
const AlarmContract = require('../models/AlarmContract');
const ContractEvent = require('../models/ContractEvent');
const Setting = require('../models/Setting');
const envelopeSync = require('../services/contracts/envelopeSync');
const emails = require('../services/contracts/emails');
const clientLabel = require('../services/contracts/clientLabel');
const schedule = require('../services/contracts/schedule');
const { resolveScheduleTimezone } = require('../services/sendWindow');
// Module object, not destructured: tests stub eventLogger.logContractEvent.
const eventLogger = require('../services/contracts/eventLogger');
const mailer = require('../services/mailer');

// Signing emails of app-delivered agreements (docs/clients-portal-design.md
// §7.2, sign_reminder in §6.3), hourly at :41, for agreements out for
// signature whose links the app emails (envelope.delivery 'app'):
//  1. Signing emails that did not go out. envelopeSync.sendSignRequests gives
//     the signRequestSentAt claim back when a send fails or is skipped and
//     records envelope.signEmailProblem ("Signing email not delivered" on the
//     contract); a crash between the DocuSign sync and the email leaves the
//     claim empty too. Retried every run for SIGN_RETRY_WINDOW_MS after the
//     first failure, then left to staff (Resend on the contract page).
//  2. One staff alert per problem once it is an hour old
//     (ContractEvent 'alert', meta.kind 'sign_email_failed', plus the
//     admin_alert email). A send that later succeeds clears the problem.
//  3. Reminders (sign_reminder) to the signer whose turn it is, 2 and 5 days
//     after their sign_request went out, at least a day apart, while
//     Setting.alarm.signRemindersEnabled and inside the Alarm Monitoring
//     email hours (alarm.sendWindows, as the payment reminders).
//
// Alarm Monitoring email goes through Resend only: without it there is
// nothing to send, so a run claims and logs nothing. Same worker pattern as
// docusignPoller: `running` re-entrancy flag, boot run after 60 s, runOnce()
// returns a summary and logs only when it did work.

const MS_HOUR = 60 * 60 * 1000;
const MS_DAY = 24 * MS_HOUR;
const SIGN_RETRY_WINDOW_MS = MS_DAY;
const ALERT_AFTER_MS = MS_HOUR;
const REMINDER_DAYS = Object.freeze([2, 5]);
const MIN_REMINDER_GAP_MS = 20 * MS_HOUR;
const BATCH_LIMIT = 500;
const CRON = '41 * * * *';

// Swapped by tests (no database, no email).
const deps = {
  AlarmContract,
  ContractEvent,
  Setting,
  envelopeSync,
  emails,
  eventLogger,
  emailConfigured: () => mailer.isConfiguredFor('monitoring'),
  docusignConfigured: () => Boolean(env.docusign.configured),
};

let running = false;

const ms = (d) => (d ? new Date(d).getTime() : NaN);

/**
 * Inside the Alarm Monitoring email hours? (pure) alarm.sendWindows in the
 * schedule timezone, with the 9:00–18:00 fallback of
 * schedule.isWithinReminderHours.
 * @param {object} setting
 * @param {Date} now
 * @returns {boolean}
 */
function withinEmailHours(setting, now) {
  const sendWindows = setting && setting.alarm ? setting.alarm.sendWindows : undefined;
  return schedule.isWithinReminderHours({ sendWindows, now, tz: resolveScheduleTimezone(setting) });
}

/**
 * Should the worker try the missing sign_request(s) again now? (pure) Yes
 * while nothing failed yet (a crash left the claim empty) or within
 * SIGN_RETRY_WINDOW_MS of the first failure.
 * @param {object} c contract (envelope.signEmailProblem read)
 * @param {Date} now
 * @returns {boolean}
 */
function signRetryDue(c, now) {
  const at = ms(c && c.envelope && c.envelope.signEmailProblem && c.envelope.signEmailProblem.at);
  if (Number.isNaN(at)) return true;
  return now.getTime() - at < SIGN_RETRY_WINDOW_MS;
}

/**
 * The reminder due now for one signer (pure): 1 or 2, or 0 when none is.
 * Counted from purchasers[i].signRequestSentAt (when it became their turn);
 * at most two, at least MIN_REMINDER_GAP_MS apart.
 * @param {object} p purchaser
 * @param {Date} now
 * @returns {number}
 */
function reminderDue(p, now) {
  const sent = ms(p && p.signRequestSentAt);
  if (Number.isNaN(sent)) return 0;
  const count = Math.max(0, Number(p.signReminderCount) || 0);
  if (count >= REMINDER_DAYS.length) return 0;
  if (now.getTime() < sent + REMINDER_DAYS[count] * MS_DAY) return 0;
  const last = ms(p.lastSignReminderAt);
  if (!Number.isNaN(last) && now.getTime() - last < MIN_REMINDER_GAP_MS) return 0;
  return count + 1;
}

// One staff alert per signing-email problem, once it is an hour old.
async function alertSignEmailProblem(c, now) {
  const prob = (c.envelope && c.envelope.signEmailProblem) || {};
  const at = ms(prob.at);
  if (Number.isNaN(at) || now.getTime() - at < ALERT_AFTER_MS) return false;
  const since = new Date(at);
  if (await deps.ContractEvent.exists({ contract: c._id, type: 'alert', 'meta.kind': 'sign_email_failed', createdAt: { $gte: since } })) {
    return false;
  }
  const message = prob.message || 'Signing email not delivered';
  await deps.eventLogger.logContractEvent({
    contract: c,
    type: 'alert',
    actor: 'reminder_worker',
    message: `${message}. Check the email address, then use Resend on the contract page.`,
    meta: { kind: 'sign_email_failed', since },
  });
  await deps.emails.sendAdminAlert({
    contract: c,
    alertKind: 'sign_email_failed',
    title: `${c.number}: signing email not delivered`,
    lines: [
      clientLabel.propertyLabel(c),
      message,
      'Check the email address on the contract, then use Resend to send the signing link again.',
    ].filter(Boolean),
  });
  return true;
}

/**
 * @param {{now?: Date}} [opts]
 * @returns {Promise<{skipped?: 'running'|'resend_not_configured', checked: number, requestsSent: number,
 *   requestsFailed: number, alerts: number, reminders: number, remindersFailed: number, failed: number}>}
 */
async function runOnce({ now = new Date() } = {}) {
  if (running) return { skipped: 'running' };
  if (!deps.emailConfigured()) return { skipped: 'resend_not_configured' };
  running = true;
  const summary = { checked: 0, requestsSent: 0, requestsFailed: 0, alerts: 0, reminders: 0, remindersFailed: 0, failed: 0 };
  try {
    const setting = await deps.Setting.getSingleton();
    const alarm = (setting && setting.alarm) || {};
    const remindersOn = alarm.signRemindersEnabled !== false && withinEmailHours(setting, now);
    const open = await deps.AlarmContract.find({
      signingMode: 'remote',
      'envelope.delivery': 'app',
      'envelope.status': { $in: ['sent', 'delivered'] },
    })
      .select('_id number lot project clientType property signingMode envelope purchasers companySigner')
      .sort({ 'envelope.sentAt': 1 })
      .limit(BATCH_LIMIT)
      .lean();
    summary.checked = open.length;

    for (const c of open) {
      try {
        const turn = deps.envelopeSync.currentTurn(c);
        // ---- 1. signing emails that did not go out ------------------------
        let current = c;
        if (turn.indexes.some((i) => !c.purchasers[i].signRequestSentAt) && signRetryDue(c, now)) {
          const r = await deps.envelopeSync.sendSignRequests(c._id, { actor: 'reminder_worker' });
          summary.requestsSent += r.sent || 0;
          summary.requestsFailed += r.failed || 0;
          const fresh = await deps.AlarmContract.findById(c._id).select('envelope.signEmailProblem').lean();
          if (fresh) current = { ...c, envelope: { ...c.envelope, signEmailProblem: (fresh.envelope || {}).signEmailProblem } };
        }
        // ---- 2. the staff alert, once the problem is an hour old ----------
        if (await alertSignEmailProblem(current, now)) summary.alerts += 1;
        // ---- 3. reminders -------------------------------------------------
        if (!remindersOn) continue;
        for (const i of turn.indexes) {
          const n = reminderDue(c.purchasers[i], now);
          if (!n) continue;
          const r = await deps.envelopeSync.sendSignReminder(c, i, { reminderNumber: n, actor: 'reminder_worker' });
          if (r && r.ok) summary.reminders += 1;
          else if (!(r && r.skipped === 'claimed')) summary.remindersFailed += 1;
        }
      } catch (err) {
        summary.failed += 1;
        console.warn('[sign-reminders] contract skipped', String(c._id), err.code || '', err.message);
      }
    }

    if (summary.requestsSent || summary.requestsFailed || summary.alerts || summary.reminders || summary.remindersFailed || summary.failed) {
      console.log(
        `[sign-reminders] signing emails sent ${summary.requestsSent}, still failing ${summary.requestsFailed}, alerts ${summary.alerts}, reminders sent ${summary.reminders}, reminders failed ${summary.remindersFailed}, errors ${summary.failed}`
      );
    }
    return summary;
  } finally {
    running = false;
  }
}

/** Schedule the worker (a logged no-op while DocuSign is not configured). */
function start() {
  if (!deps.docusignConfigured()) {
    console.log('[sign-reminders] worker not starting — DocuSign not configured');
    return;
  }
  const tick = () => runOnce().catch((e) => console.error('[sign-reminders]', e.message));
  cron.schedule(CRON, tick);
  setTimeout(tick, 60_000).unref();
  console.log('[sign-reminders] worker started (hourly at :41: signing email retries, staff alerts, reminders 2 and 5 days after the signing email)');
}

module.exports = {
  start,
  runOnce,
  withinEmailHours,
  signRetryDue,
  reminderDue,
  REMINDER_DAYS,
  SIGN_RETRY_WINDOW_MS,
  ALERT_AFTER_MS,
  CRON,
  _deps: deps,
};
