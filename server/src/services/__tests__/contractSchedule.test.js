const assert = require('assert');
const { t, group, done } = require('./contractHarness')(__filename);
const s = require('../contracts/schedule');
const { dueActions, reminderConfig, failureAnchor, sendNudge, tokenSafeKind, futureDate } = require('../../workers/paymentReminderWorker');

// Billing calendar helpers (pure) and the reminder worker's per-contract
// decision. Toronto DST 2026: starts Sun Mar 8, ends Sun Nov 1.

const TZ = 'America/Toronto';
const D = (iso) => new Date(iso);

group('isReminderDue');
t('3 days before, by Toronto calendar day', () => {
  const periodEnd = D('2026-06-10T13:00:00Z'); // Jun 10 09:00 EDT
  assert.strictEqual(s.isReminderDue({ periodEnd, daysBefore: 3, now: D('2026-06-07T03:59:00Z'), tz: TZ }), false); // Jun 6 23:59
  assert.strictEqual(s.isReminderDue({ periodEnd, daysBefore: 3, now: D('2026-06-07T04:00:00Z'), tz: TZ }), true); // Jun 7 00:00
  assert.strictEqual(s.isReminderDue({ periodEnd, daysBefore: 3, now: D('2026-06-10T12:59:00Z'), tz: TZ }), true);
  assert.strictEqual(s.isReminderDue({ periodEnd, daysBefore: 3, now: D('2026-06-10T13:00:00Z'), tz: TZ }), false, 'charge already happened');
});
t('across the fall-back DST change (Nov 1)', () => {
  const periodEnd = D('2026-11-03T14:00:00Z'); // Nov 3 09:00 EST
  assert.strictEqual(s.isReminderDue({ periodEnd, daysBefore: 3, now: D('2026-10-31T03:30:00Z'), tz: TZ }), false); // Oct 30 23:30 EDT
  assert.strictEqual(s.isReminderDue({ periodEnd, daysBefore: 3, now: D('2026-10-31T04:30:00Z'), tz: TZ }), true); // Oct 31 00:30 EDT
});
t('across the spring-forward DST change (Mar 8)', () => {
  const periodEnd = D('2026-03-10T13:00:00Z'); // Mar 10 09:00 EDT
  assert.strictEqual(s.isReminderDue({ periodEnd, daysBefore: 3, now: D('2026-03-07T04:30:00Z'), tz: TZ }), false); // Mar 6 23:30 EST
  assert.strictEqual(s.isReminderDue({ periodEnd, daysBefore: 3, now: D('2026-03-07T05:30:00Z'), tz: TZ }), true); // Mar 7 00:30 EST
});
t('a late-evening UTC charge counts the Toronto date, not the UTC date', () => {
  // Charge at 02:00 UTC Jun 10 = Jun 9 22:00 EDT → reminder day is Jun 6.
  const periodEnd = D('2026-06-10T02:00:00Z');
  assert.strictEqual(s.isReminderDue({ periodEnd, daysBefore: 3, now: D('2026-06-06T14:00:00Z'), tz: TZ }), true);
  assert.strictEqual(s.isReminderDue({ periodEnd, daysBefore: 3, now: D('2026-06-06T14:00:00Z'), tz: 'UTC' }), false);
});
t('one reminder per period (lastRemindedPeriodEnd)', () => {
  const periodEnd = D('2026-06-10T13:00:00Z');
  const now = D('2026-06-08T15:00:00Z');
  assert.strictEqual(s.isReminderDue({ periodEnd, daysBefore: 3, now, tz: TZ, lastRemindedPeriodEnd: D('2026-05-10T13:00:00Z') }), true);
  assert.strictEqual(s.isReminderDue({ periodEnd, daysBefore: 3, now, tz: TZ, lastRemindedPeriodEnd: '2026-06-10T13:00:00.000Z' }), false);
});
t('missing / invalid period end is never due', () => {
  assert.strictEqual(s.isReminderDue({ periodEnd: null, now: D('2026-06-08T15:00:00Z'), tz: TZ }), false);
  assert.strictEqual(s.isReminderDue({ periodEnd: 'garbage', now: D('2026-06-08T15:00:00Z'), tz: TZ }), false);
});

group('months');
t('addMonths clamps to month end (Jan 31 anchor)', () => {
  assert.strictEqual(s.addMonths(D('2026-01-31T15:00:00Z'), 1).toISOString(), '2026-02-28T15:00:00.000Z');
  assert.strictEqual(s.addMonths(D('2028-01-31T15:00:00Z'), 1).toISOString(), '2028-02-29T15:00:00.000Z');
  assert.strictEqual(s.addMonths(D('2026-01-31T15:00:00Z'), 3).toISOString(), '2026-04-30T15:00:00.000Z');
  assert.strictEqual(s.addMonths(D('2026-11-15T15:00:00Z'), 2).toISOString(), '2027-01-15T15:00:00.000Z');
});
t('monthsBetween counts monthly anniversaries', () => {
  const start = D('2026-01-31T15:00:00Z');
  assert.strictEqual(s.monthsBetween(start, D('2026-02-27T15:00:00Z')), 0);
  assert.strictEqual(s.monthsBetween(start, D('2026-02-28T15:00:00Z')), 1);
  assert.strictEqual(s.monthsBetween(start, D('2026-03-30T15:00:00Z')), 1);
  assert.strictEqual(s.monthsBetween(start, D('2026-03-31T15:00:00Z')), 2);
  assert.strictEqual(s.monthsBetween(D('2026-03-03T15:00:00Z'), D('2027-03-03T15:00:00Z')), 12);
  assert.strictEqual(s.monthsBetween(null, D('2026-03-31T15:00:00Z')), 0);
  assert.strictEqual(s.monthsBetween(D('2026-05-01T00:00:00Z'), D('2026-04-01T00:00:00Z')), 0);
});

group('cards + nudge');
t('cardExpiresBefore: valid through the last day of the expiry month', () => {
  const card = { expMonth: 11, expYear: 2026 };
  assert.strictEqual(s.cardExpiresBefore(card, D('2026-11-30T23:00:00Z')), false);
  assert.strictEqual(s.cardExpiresBefore(card, D('2026-12-01T00:00:00Z')), true);
  assert.strictEqual(s.cardExpiresBefore({ expMonth: 12, expYear: 2026 }, D('2027-01-03T00:00:00Z')), true);
  assert.strictEqual(s.cardExpiresBefore({}, D('2027-01-03T00:00:00Z')), false);
});
t('cardExpiryKey is MM/YYYY', () => {
  assert.strictEqual(s.cardExpiryKey({ expMonth: 3, expYear: 2027 }), '03/2027');
  assert.strictEqual(s.cardExpiryKey({ expMonth: 13, expYear: 2027 }), '');
  assert.strictEqual(s.cardExpiryKey({}), '');
});
t('isNudgeDue: 3 days after signing, once', () => {
  const signedAt = D('2026-06-01T15:00:00Z');
  assert.strictEqual(s.isNudgeDue({ signedAt, now: D('2026-06-04T14:59:00Z') }), false);
  assert.strictEqual(s.isNudgeDue({ signedAt, now: D('2026-06-04T15:00:00Z') }), true);
  assert.strictEqual(s.isNudgeDue({ signedAt, now: D('2026-06-09T15:00:00Z'), nudgeSentAt: D('2026-06-05T15:00:00Z') }), false);
  assert.strictEqual(s.isNudgeDue({ signedAt: null, now: D('2026-06-09T15:00:00Z') }), false);
});
t('isNudgeDue cadence: first after N days, then every M days, at most K', () => {
  const signedAt = D('2026-06-01T15:00:00Z');
  const cad = { firstDays: 3, repeatDays: 4, maxNudges: 3 };
  assert.strictEqual(s.isNudgeDue({ signedAt, now: D('2026-06-04T14:59:00Z'), ...cad }), false);
  assert.strictEqual(s.isNudgeDue({ signedAt, now: D('2026-06-04T15:00:00Z'), ...cad }), true);
  const first = D('2026-06-04T15:30:00Z');
  assert.strictEqual(s.isNudgeDue({ signedAt, now: D('2026-06-08T15:00:00Z'), nudgeSentAt: first, nudgeCount: 1, ...cad }), false, 'repeat not yet due');
  assert.strictEqual(s.isNudgeDue({ signedAt, now: D('2026-06-08T15:30:00Z'), nudgeSentAt: first, nudgeCount: 1, ...cad }), true);
  assert.strictEqual(s.isNudgeDue({ signedAt, now: D('2026-07-01T15:30:00Z'), nudgeSentAt: first, nudgeCount: 3, ...cad }), false, 'cap reached');
  assert.strictEqual(s.isNudgeDue({ signedAt, now: D('2026-07-01T15:30:00Z'), nudgeSentAt: first, nudgeCount: 1, ...cad, maxNudges: 0 }), false, 'nudges off');
  assert.strictEqual(s.isNudgeDue({ signedAt, now: D('2026-06-04T15:00:00Z'), ...cad, maxNudges: 0 }), false, 'nudges off: not even the first');
  // A pre-cadence contract nudged once (count 0) counts as one nudge.
  assert.strictEqual(s.isNudgeDue({ signedAt, now: D('2026-06-08T15:30:00Z'), nudgeSentAt: first, nudgeCount: 0, ...cad }), true);
  assert.strictEqual(s.isNudgeDue({ signedAt, now: D('2026-06-08T15:30:00Z'), nudgeSentAt: first, nudgeCount: 0, ...cad, maxNudges: 1 }), false);
  assert.strictEqual(s.isNudgeDue({ signedAt, now: D('2026-06-08T15:30:00Z'), nudgeSentAt: first, nudgeCount: 1, ...cad, repeatDays: 0 }), false, 'no repeat interval → no repeats');
  // Legacy callers (no repeatDays / maxNudges) behave as before.
  assert.strictEqual(s.isNudgeDue({ signedAt, now: D('2026-06-20T15:00:00Z'), nudgeSentAt: first, days: 3 }), false);
});

group('failed-payment cadence');
t('normalizeReminderDays: whole days ≥ 1, unique, ascending; strings accepted', () => {
  assert.deepStrictEqual(s.normalizeReminderDays([7, 1, 3]), [1, 3, 7]);
  assert.deepStrictEqual(s.normalizeReminderDays('7, 1,3;3'), [1, 3, 7]);
  assert.deepStrictEqual(s.normalizeReminderDays([0, -2, 'x', null, 2.4, 91, 90]), [2, 90]);
  assert.deepStrictEqual(s.normalizeReminderDays(undefined), []);
  assert.deepStrictEqual(s.normalizeReminderDays([]), []);
});
t('isFailedReminderDue: offsets in Toronto calendar days, one per day, capped', () => {
  const failureAt = D('2026-06-01T14:00:00Z'); // Jun 1 10:00 EDT
  const base = { failureAt, days: [1, 3, 7], maxNotices: 3, tz: TZ };
  assert.strictEqual(s.isFailedReminderDue({ ...base, now: D('2026-06-02T03:59:00Z'), noticeCount: 0 }), false); // Jun 1 23:59
  assert.strictEqual(s.isFailedReminderDue({ ...base, now: D('2026-06-02T04:00:00Z'), noticeCount: 0 }), true); // Jun 2 00:00
  assert.strictEqual(s.isFailedReminderDue({ ...base, now: D('2026-06-03T15:00:00Z'), noticeCount: 1 }), false, 'second notice waits for day 3');
  assert.strictEqual(s.isFailedReminderDue({ ...base, now: D('2026-06-04T15:00:00Z'), noticeCount: 1 }), true);
  assert.strictEqual(s.isFailedReminderDue({ ...base, now: D('2026-06-07T15:00:00Z'), noticeCount: 2 }), false);
  assert.strictEqual(s.isFailedReminderDue({ ...base, now: D('2026-06-08T15:00:00Z'), noticeCount: 2 }), true);
  assert.strictEqual(s.isFailedReminderDue({ ...base, now: D('2026-07-08T15:00:00Z'), noticeCount: 3 }), false, 'all offsets used');
  assert.strictEqual(s.isFailedReminderDue({ ...base, now: D('2026-06-08T15:00:00Z'), noticeCount: 2, maxNotices: 2 }), false, 'cap below the offsets');
  assert.strictEqual(s.isFailedReminderDue({ ...base, now: D('2026-06-08T15:00:00Z'), noticeCount: 0, maxNotices: 0 }), false, 'switched off');
  assert.strictEqual(s.isFailedReminderDue({ ...base, days: [], now: D('2026-06-08T15:00:00Z') }), false);
  // Catching up after an outage: day 3 and day 1 both passed, but only one notice today.
  assert.strictEqual(s.isFailedReminderDue({ ...base, now: D('2026-06-04T15:00:00Z'), noticeCount: 0 }), true);
  assert.strictEqual(s.isFailedReminderDue({ ...base, now: D('2026-06-04T16:00:00Z'), noticeCount: 1, lastNoticeAt: D('2026-06-04T15:00:00Z') }), false);
  assert.strictEqual(s.isFailedReminderDue({ ...base, now: D('2026-06-05T15:00:00Z'), noticeCount: 1, lastNoticeAt: D('2026-06-04T15:00:00Z') }), true);
  assert.strictEqual(s.isFailedReminderDue({ ...base, failureAt: null, now: D('2026-06-05T15:00:00Z') }), false);
  assert.strictEqual(s.isFailedReminderDue({ ...base, failureAt: 'junk', now: D('2026-06-05T15:00:00Z') }), false);
});
t('reminderConfig: Settings knobs cleaned and defaulted', () => {
  const d = reminderConfig({});
  assert.deepStrictEqual(d, {
    remindersOn: true,
    failedEmailsOn: true,
    daysBefore: 3,
    failedDays: [1, 3, 7],
    maxFailed: 3,
    nudgeDays: 3,
    nudgeRepeatDays: 4,
    maxNudges: 3,
    payLinkOnSign: true,
    payLinkTtlDays: undefined,
  });
  const c = reminderConfig({
    paymentRemindersEnabled: false,
    sendFailedPaymentEmails: false,
    reminderDaysBefore: 99,
    failedPaymentReminderDays: [5, 2, 2],
    maxFailedPaymentReminders: 50,
    paymentSetupNudgeDays: 0,
    paymentSetupNudgeRepeatDays: 'x',
    maxPaymentSetupNudges: 0,
    payLinkOnSign: false,
    payLinkTtlDays: 7,
  });
  assert.deepStrictEqual(c, {
    remindersOn: false,
    failedEmailsOn: false,
    daysBefore: 14,
    failedDays: [2, 5],
    maxFailed: 20,
    nudgeDays: 1,
    nudgeRepeatDays: 4,
    maxNudges: 0,
    payLinkOnSign: false,
    payLinkTtlDays: 7,
  });
  assert.deepStrictEqual(reminderConfig({ failedPaymentReminderDays: [] }).failedDays, [], 'an emptied list stays empty (cadence off)');
  assert.deepStrictEqual(reminderConfig(null).failedDays, [1, 3, 7]);
});
t('failureAnchor: the newest missed invoice date, else billing.lastFailureAt', () => {
  const c = { billing: { lastFailureAt: D('2026-06-02T09:00:00Z') } };
  assert.strictEqual(failureAnchor(c, null).toISOString(), '2026-06-02T09:00:00.000Z');
  assert.strictEqual(failureAnchor(c, { missed: true, invoiceCreatedAt: D('2026-06-01T13:00:00Z') }).toISOString(), '2026-06-01T13:00:00.000Z');
  assert.strictEqual(failureAnchor(c, { attempted: false, attemptCount: 0, invoiceCreatedAt: D('2026-06-01T13:00:00Z') }).toISOString(), '2026-06-02T09:00:00.000Z', 'an untried invoice is not a failure');
  assert.strictEqual(failureAnchor({ billing: {} }, null), null);
  assert.strictEqual(failureAnchor({ billing: {} }, { missed: true, periodStart: D('2026-06-01T00:00:00Z') }).toISOString(), '2026-06-01T00:00:00.000Z');
});

group('reminder hours');
const weekdays = { monday: 1, tuesday: 1, wednesday: 1, thursday: 1, friday: 1 };
const windows = Object.fromEntries(
  ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'].map((d) => [d, { enabled: Boolean(weekdays[d]), start: '09:00', end: '17:00' }])
);
t('inside / outside the configured send window', () => {
  assert.strictEqual(s.isWithinReminderHours({ sendWindows: windows, now: D('2026-06-10T14:00:00Z'), tz: TZ }), true); // Wed 10:00
  assert.strictEqual(s.isWithinReminderHours({ sendWindows: windows, now: D('2026-06-10T22:00:00Z'), tz: TZ }), false); // Wed 18:00
  assert.strictEqual(s.isWithinReminderHours({ sendWindows: windows, now: D('2026-06-13T14:00:00Z'), tz: TZ }), false); // Sat
});
t('no window configured → 9:00–18:00 fallback', () => {
  assert.strictEqual(s.isWithinReminderHours({ sendWindows: null, now: D('2026-06-13T14:00:00Z'), tz: TZ }), true); // Sat 10:00
  assert.strictEqual(s.isWithinReminderHours({ sendWindows: null, now: D('2026-06-13T23:00:00Z'), tz: TZ }), false); // 19:00
  const allOff = Object.fromEntries(Object.keys(windows).map((d) => [d, { enabled: false, start: '09:00', end: '17:00' }]));
  assert.strictEqual(s.isWithinReminderHours({ sendWindows: allOff, now: D('2026-06-10T14:00:00Z'), tz: TZ }), true);
});

group('worker: dueActions');
const base = {
  status: 'active',
  billing: { currentPeriodEnd: D('2026-06-10T13:00:00Z'), pmExpMonth: 12, pmExpYear: 2027, cancelAtPeriodEnd: false },
  reminders: { enabled: true, lastRemindedPeriodEnd: null, lastCardExpiryNoticeFor: '' },
};
const opts = { now: D('2026-06-08T15:00:00Z'), tz: TZ, daysBefore: 3, remindersOn: true };
t('active → upcoming payment reminder for the period', () => {
  const r = dueActions(base, opts);
  assert.strictEqual(r.reminder, 'upcoming_payment');
  assert.strictEqual(r.periodEnd.toISOString(), '2026-06-10T13:00:00.000Z');
  assert.strictEqual(r.cardNotice, null);
});
t('past_due → no renewal reminder; the failure cadence takes over', () => {
  const r = dueActions({ ...base, status: 'past_due' }, opts);
  assert.strictEqual(r.reminder, null);
  assert.strictEqual(r.failedNotice, false, 'no cadence knobs given → nothing');
  const cad = { ...opts, failedEmailsOn: true, failedDays: [1, 3, 7], maxFailed: 3 };
  const pastDue = { ...base, status: 'past_due', billing: { ...base.billing, lastFailureAt: D('2026-06-05T13:00:00Z') } };
  const due = dueActions(pastDue, { ...cad, now: D('2026-06-06T15:00:00Z') });
  assert.strictEqual(due.failedNotice, true);
  assert.strictEqual(due.noticeCount, 0);
  assert.strictEqual(due.failureAt.toISOString(), '2026-06-05T13:00:00.000Z');
  assert.strictEqual(dueActions(pastDue, { ...cad, now: D('2026-06-05T20:00:00Z') }).failedNotice, false, 'day 0 is the webhook email');
  assert.strictEqual(dueActions(pastDue, { ...cad, failedEmailsOn: false, now: D('2026-06-06T15:00:00Z') }).failedNotice, false);
  assert.strictEqual(dueActions(pastDue, { ...cad, maxFailed: 0, now: D('2026-06-06T15:00:00Z') }).failedNotice, false);
  assert.strictEqual(dueActions({ ...pastDue, status: 'unpaid' }, { ...cad, now: D('2026-06-06T15:00:00Z') }).failedNotice, true);
  assert.strictEqual(dueActions({ ...pastDue, status: 'active' }, { ...cad, now: D('2026-06-06T15:00:00Z') }).failedNotice, false);
  // Card expiry notices still go to a past-due homeowner.
  assert.strictEqual(dueActions({ ...pastDue, billing: { ...pastDue.billing, pmExpMonth: 5, pmExpYear: 2026 } }, cad).cardNotice, '05/2026');
});
t('failure cadence counts per failure and prefers the missed invoice as the anchor', () => {
  const cad = { ...opts, failedEmailsOn: true, failedDays: [1, 3, 7], maxFailed: 3 };
  const invoiceAt = D('2026-06-01T13:00:00Z');
  const openPayment = { missed: true, invoiceCreatedAt: invoiceAt, failureMessage: 'card_declined' };
  const c = {
    ...base,
    status: 'past_due',
    billing: { ...base.billing, lastFailureAt: D('2026-06-03T02:00:00Z') }, // drifts on every re-sync
    reminders: { enabled: true, failedNoticeCount: 1, lastFailedNoticeAt: D('2026-06-02T15:00:00Z'), failedNoticeForFailureAt: invoiceAt },
  };
  const r = dueActions(c, { ...cad, now: D('2026-06-04T15:00:00Z'), openPayment });
  assert.strictEqual(r.failureAt.toISOString(), invoiceAt.toISOString(), 'anchored on the invoice, not the drifting aggregate');
  assert.strictEqual(r.noticeCount, 1);
  assert.strictEqual(r.failedNotice, true, 'second notice on day 3');
  assert.strictEqual(dueActions(c, { ...cad, now: D('2026-06-03T15:00:00Z'), openPayment }).failedNotice, false);
  // Already three notices for this failure → done.
  assert.strictEqual(dueActions({ ...c, reminders: { ...c.reminders, failedNoticeCount: 3 } }, { ...cad, now: D('2026-06-20T15:00:00Z'), openPayment }).failedNotice, false);
  // A NEW failed invoice resets the count and restarts the cadence.
  const newer = { missed: true, invoiceCreatedAt: D('2026-07-01T13:00:00Z') };
  const r2 = dueActions({ ...c, reminders: { ...c.reminders, failedNoticeCount: 3 } }, { ...cad, now: D('2026-07-02T15:00:00Z'), openPayment: newer });
  assert.strictEqual(r2.noticeCount, 0);
  assert.strictEqual(r2.failedNotice, true);
  // Same day as the last notice → wait for tomorrow.
  assert.strictEqual(dueActions({ ...c, reminders: { ...c.reminders, lastFailedNoticeAt: D('2026-06-04T14:00:00Z') } }, { ...cad, now: D('2026-06-04T15:00:00Z'), openPayment }).failedNotice, false);
});
t('toggles: global off, contract off, cancelling at period end', () => {
  assert.strictEqual(dueActions(base, { ...opts, remindersOn: false }).reminder, null);
  assert.strictEqual(dueActions({ ...base, reminders: { enabled: false } }, opts).reminder, null);
  assert.strictEqual(dueActions({ ...base, billing: { ...base.billing, cancelAtPeriodEnd: true } }, opts).reminder, null);
});
t('card expiring before the next charge → once per expiry', () => {
  const c = { ...base, billing: { ...base.billing, pmExpMonth: 5, pmExpYear: 2026 } };
  assert.strictEqual(dueActions(c, opts).cardNotice, '05/2026');
  assert.strictEqual(dueActions({ ...c, reminders: { ...c.reminders, lastCardExpiryNoticeFor: '05/2026' } }, opts).cardNotice, null);
});
t('nudge only for invited, awaiting-payment contracts without a package problem', () => {
  const c = { status: 'awaiting_payment', signedAt: D('2026-06-01T15:00:00Z'), portal: { invitedAt: D('2026-06-01T15:00:00Z') }, needsAttention: '' };
  assert.strictEqual(dueActions(c, opts).nudge, true);
  assert.strictEqual(dueActions({ ...c, paymentSetupNudgeSentAt: D('2026-06-05T00:00:00Z') }, opts).nudge, false);
  assert.strictEqual(dueActions({ ...c, needsAttention: 'package_missing' }, opts).nudge, false);
  assert.strictEqual(dueActions({ ...c, portal: { invitedAt: null } }, opts).nudge, false);
  assert.strictEqual(dueActions({ ...c, status: 'active' }, opts).nudge, false);
});
t('nudges repeat with the configured cadence and count', () => {
  const cad = { ...opts, nudgeDays: 3, nudgeRepeatDays: 4, maxNudges: 3 };
  const c = { status: 'awaiting_payment', signedAt: D('2026-06-01T15:00:00Z'), portal: { invitedAt: D('2026-06-01T15:00:00Z') }, needsAttention: '' };
  assert.strictEqual(dueActions(c, { ...cad, now: D('2026-06-04T14:00:00Z') }).nudge, false);
  const first = dueActions(c, { ...cad, now: D('2026-06-04T15:00:00Z') });
  assert.strictEqual(first.nudge, true);
  assert.strictEqual(first.nudgeCount, 0);
  const nudged = { ...c, paymentSetupNudgeSentAt: D('2026-06-04T15:30:00Z'), paymentSetupNudgeCount: 1 };
  assert.strictEqual(dueActions(nudged, { ...cad, now: D('2026-06-08T15:00:00Z') }).nudge, false);
  const second = dueActions(nudged, { ...cad, now: D('2026-06-08T15:30:00Z') });
  assert.strictEqual(second.nudge, true);
  assert.strictEqual(second.nudgeCount, 1);
  assert.strictEqual(dueActions({ ...nudged, paymentSetupNudgeCount: 3 }, { ...cad, now: D('2026-07-08T15:30:00Z') }).nudge, false);
  assert.strictEqual(dueActions(nudged, { ...cad, maxNudges: 0, now: D('2026-07-08T15:30:00Z') }).nudge, false);
  // Legacy contract nudged once before the cadence existed.
  const legacy = { ...c, paymentSetupNudgeSentAt: D('2026-06-04T15:30:00Z') };
  const r = dueActions(legacy, { ...cad, now: D('2026-06-08T15:30:00Z') });
  assert.strictEqual(r.nudgeCount, 1);
  assert.strictEqual(r.nudge, true);
});

group('worker: Alarm Monitoring email gate (Resend only)');
t('runOnce does nothing without Resend, even with SMTP configured (no fallback, no database touched)', async () => {
  const env = require('../../config/env');
  const { runOnce } = require('../../workers/paymentReminderWorker');
  const saved = { smtp: { ...env.smtp }, resend: { ...env.resend } };
  try {
    Object.assign(env.smtp, { host: 'smtp.treasurehill.test', from: 'mariyama@treasurehill.test', configured: true });
    Object.assign(env.resend, { apiKey: '', from: '', configured: false });
    assert.deepStrictEqual(await runOnce({ now: new Date('2026-12-15T15:00:00Z') }), { skipped: 'resend_not_configured' });
  } finally {
    Object.assign(env.smtp, saved.smtp);
    Object.assign(env.resend, saved.resend);
  }
});

group('worker: Alarm Monitoring email hours (alarm.sendWindows, never the Genius Appointments send windows)');
const { withinMonitoringHours } = require('../../workers/paymentReminderWorker');
const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const week = (fn) => Object.fromEntries(DAYS.map((d) => [d, fn(d)]));
// Genius Appointments windows an appointments manager could set: open only
// Monday 00:00–00:30 (the hourly :23 run would almost never fit), wide open,
// or every day off.
const narrow = week((d) => ({ enabled: d === 'monday', start: '00:00', end: '00:30' }));
const wide = week(() => ({ enabled: true, start: '00:00', end: '23:59' }));
const apptAllOff = week(() => ({ enabled: false, start: '09:00', end: '17:00' }));
// The Alarm Monitoring email hours a monitoring manager set: weekdays
// 08:00–17:00, Saturday 10:00–14:00, Sunday off. (Toronto is UTC−4 in June.)
const monHours = week((d) => (d === 'saturday' ? { enabled: true, start: '10:00', end: '14:00' } : { enabled: d !== 'sunday', start: '08:00', end: '17:00' }));
const MON_HOURS_CASES = [
  ['2026-06-10T12:23:00Z', true, 'Wed 08:23'],
  ['2026-06-10T20:59:00Z', true, 'Wed 16:59'],
  ['2026-06-10T21:23:00Z', false, 'Wed 17:23, after the monitoring hours'],
  ['2026-06-10T11:23:00Z', false, 'Wed 07:23, before them'],
  ['2026-06-13T17:23:00Z', true, 'Sat 13:23'],
  ['2026-06-13T18:23:00Z', false, 'Sat 14:23'],
  ['2026-06-14T16:23:00Z', false, 'Sun 12:23, Sunday off'],
  ['2026-06-15T04:23:00Z', false, 'Mon 00:23, inside the narrow appointment window'],
];
t('withinMonitoringHours: the Alarm Monitoring email hours (alarm.sendWindows) in the schedule timezone', () => {
  const setting = { schedule: { timezone: TZ }, alarm: { sendWindows: monHours } };
  for (const [iso, want, label] of MON_HOURS_CASES) assert.strictEqual(withinMonitoringHours(setting, D(iso)), want, label);
  // The zone is the shared one: 08:23 in Vancouver is 11:23 in Toronto.
  const vancouver = { schedule: { timezone: 'America/Vancouver' }, alarm: { sendWindows: monHours } };
  assert.strictEqual(withinMonitoringHours(vancouver, D('2026-06-10T15:23:00Z')), true, 'Wed 08:23 there');
  assert.strictEqual(withinMonitoringHours(vancouver, D('2026-06-10T14:23:00Z')), false, 'Wed 07:23 there (10:23 in Toronto)');
});
t('narrowing, widening or switching off the appointment send windows changes nothing for monitoring (they are never read)', () => {
  for (const sendWindows of [narrow, wide, apptAllOff, undefined]) {
    const setting = { schedule: { timezone: TZ, sendWindows }, alarm: { sendWindows: monHours } };
    for (const [iso, want, label] of MON_HOURS_CASES) assert.strictEqual(withinMonitoringHours(setting, D(iso)), want, `${label} (${sendWindows === narrow ? 'narrow' : sendWindows === wide ? 'wide' : sendWindows ? 'all off' : 'none'})`);
  }
  // Not even looked at: a getter on schedule.sendWindows is never called.
  let reads = 0;
  const schedule = { timezone: TZ };
  Object.defineProperty(schedule, 'sendWindows', {
    enumerable: true,
    get() {
      reads += 1;
      return wide;
    },
  });
  assert.strictEqual(withinMonitoringHours({ schedule, alarm: { sendWindows: monHours } }, D('2026-06-10T21:23:00Z')), false);
  assert.strictEqual(withinMonitoringHours({ schedule }, D('2026-06-10T21:23:00Z')), true, 'no hours stored: the 9:00–18:00 fallback, still not the appointment windows');
  assert.strictEqual(reads, 0, 'schedule.sendWindows is never read');
});
t('Sunday off by default: a Setting with no hours stored uses the schema defaults (Mon–Fri 09:00–21:00, Sat 10:00–18:00, Sun off)', () => {
  const Setting = require('../../models/Setting');
  const doc = new Setting({ schedule: { timezone: TZ } });
  assert.deepStrictEqual(doc.alarm.sendWindows.toObject(), Setting.SEND_WINDOW_DEFAULTS);
  for (const [iso, want, label] of [
    ['2026-06-14T16:23:00Z', false, 'Sun 12:23'],
    ['2026-06-13T16:23:00Z', true, 'Sat 12:23'],
    ['2026-06-13T22:23:00Z', false, 'Sat 18:23'],
    ['2026-06-16T00:23:00Z', true, 'Mon 20:23'],
    ['2026-06-16T01:23:00Z', false, 'Mon 21:23'],
    ['2026-06-15T12:23:00Z', false, 'Mon 08:23'],
  ]) {
    assert.strictEqual(withinMonitoringHours(doc, D(iso)), want, label);
  }
  // An appointments manager opening Sunday opens it for appointments only.
  doc.schedule.sendWindows.sunday.enabled = true;
  assert.strictEqual(withinMonitoringHours(doc, D('2026-06-14T16:23:00Z')), false, 'Sun 12:23 stays closed for monitoring');
  doc.alarm.sendWindows.sunday.enabled = true;
  assert.strictEqual(withinMonitoringHours(doc, D('2026-06-14T16:23:00Z')), true, 'the monitoring manager opening Sunday opens it');
});
t('documented fallback: every day off (never stored by the app: PATCH refuses it, and the upgrade copy stores these very hours instead) or no hours at all → schedule.isWithinReminderHours’ 9:00–18:00 every day', () => {
  const Setting = require('../../models/Setting');
  const allOff = week(() => ({ enabled: false, start: '08:00', end: '17:00' }));
  const doc = new Setting({ schedule: { timezone: TZ }, alarm: { sendWindows: allOff } });
  for (const setting of [{ schedule: { timezone: TZ }, alarm: { sendWindows: allOff } }, doc, { schedule: { timezone: TZ }, alarm: {} }, { schedule: { timezone: TZ } }]) {
    assert.strictEqual(withinMonitoringHours(setting, D('2026-06-14T14:23:00Z')), true, 'Sun 10:23 (the fallback runs every day)');
    assert.strictEqual(withinMonitoringHours(setting, D('2026-06-10T21:59:00Z')), true, 'Wed 17:59');
    assert.strictEqual(withinMonitoringHours(setting, D('2026-06-10T22:23:00Z')), false, 'Wed 18:23');
    assert.strictEqual(withinMonitoringHours(setting, D('2026-06-10T12:23:00Z')), false, 'Wed 08:23, although the stored days say 08:00');
  }
});
t('runOnce: the worker gate is the monitoring email hours; the appointment windows neither stop nor widen it', async () => {
  const env = require('../../config/env');
  const { runOnce } = require('../../workers/paymentReminderWorker');
  const Setting = require('../../models/Setting');
  const AlarmContract = require('../../models/AlarmContract');
  const saved = { resend: { ...env.resend }, getSingleton: Setting.getSingleton, find: AlarmContract.find };
  const queries = [];
  try {
    Object.assign(env.resend, { apiKey: 're_test_key', from: 'no-reply@apex.test', configured: true });
    const doc = { schedule: { timezone: TZ, sendWindows: narrow }, alarm: { sendWindows: monHours } };
    Setting.getSingleton = async () => doc;
    AlarmContract.find = (q) => {
      queries.push(q);
      return { limit: () => ({ lean: async () => [] }) };
    };
    const idle = { reminders: 0, cardNotices: 0, failedNotices: 0, nudges: 0, failed: 0 };
    for (const sendWindows of [narrow, wide]) {
      doc.schedule.sendWindows = sendWindows;
      queries.length = 0;
      assert.deepStrictEqual(await runOnce({ now: D('2026-06-10T12:23:00Z') }), idle, 'Wed 08:23: inside the monitoring hours');
      assert.ok(queries.length > 0, 'the worker ran its passes');
      queries.length = 0;
      assert.deepStrictEqual(await runOnce({ now: D('2026-06-10T22:23:00Z') }), { skipped: 'outside_send_window' }, 'Wed 18:23');
      assert.deepStrictEqual(await runOnce({ now: D('2026-06-14T16:23:00Z') }), { skipped: 'outside_send_window' }, 'Sun 12:23');
      assert.strictEqual(queries.length, 0, 'nothing queried outside the monitoring hours');
    }
  } finally {
    Object.assign(env.resend, saved.resend);
    Setting.getSingleton = saved.getSingleton;
    AlarmContract.find = saved.find;
  }
});

group('worker: the payment-setup nudge never leaks a magic link');
const jwt = require('jsonwebtoken');
const emailsMod = require('../contracts/emails');
t('tokenSafeKind: a URL carrying a token only travels in a personal kind', () => {
  const personal = new Set(['welcome', 'password_reset', 'pay_link']);
  assert.strictEqual(tokenSafeKind('pay_link', 'https://x/portal/pay?contract=1#t=abc', personal), 'pay_link');
  assert.strictEqual(tokenSafeKind('payment_nudge', 'https://x/portal/pay?contract=1#t=abc', personal), null);
  assert.strictEqual(tokenSafeKind('payment_nudge', 'https://x/portal/pay?contract=1', personal), 'payment_nudge');
  assert.strictEqual(tokenSafeKind('pay_link', 'https://x/#t=abc', undefined), null);
  assert.strictEqual(tokenSafeKind('pay_link', 'https://x/#t=abc', { has: 'not a set' }), null);
  assert.strictEqual(tokenSafeKind('pay_link', '', null), 'pay_link');
  assert.ok(emailsMod.PERSONAL_LINK_KINDS.has('pay_link'), 'emails.js keeps pay_link personal');
  assert.ok(!emailsMod.PERSONAL_LINK_KINDS.has('payment_nudge'), 'payment_nudge is BCC’d — so it must never carry a token');
});
t('futureDate: only a date still ahead of now', () => {
  const now = D('2026-06-10T15:00:00Z');
  assert.strictEqual(futureDate(D('2026-06-09T15:00:00Z'), now), null);
  assert.strictEqual(futureDate(now, now), null);
  assert.strictEqual(futureDate(D('2026-06-11T15:00:00Z'), now).toISOString(), '2026-06-11T15:00:00.000Z');
  assert.strictEqual(futureDate('2026-06-11T15:00:00Z', now).toISOString(), '2026-06-11T15:00:00.000Z');
  assert.strictEqual(futureDate(null, now), null);
  assert.strictEqual(futureDate('garbage', now), null);
});
const NUDGE_CONTRACT_ID = '64b000000000000000000011';
function nudgeSetup(alarmOver = {}) {
  const contract = {
    _id: NUDGE_CONTRACT_ID,
    number: 'GA-2026-00011',
    status: 'awaiting_payment',
    lot: 'l1',
    project: 'p1',
    paymentSetupNudgeCount: 2,
    purchasers: [
      { name: 'Jane Doe', email: 'jane@example.com', signs: true },
      { name: 'Kim Lee', email: 'kim@example.com', signs: true },
    ],
  };
  const users = [
    { _id: '64b0000000000000000000a1', email: 'jane@example.com', name: 'Jane Doe', tokenVersion: 0, passwordHash: '' },
    { _id: '64b0000000000000000000a2', email: 'kim@example.com', name: 'Kim Lee', tokenVersion: 3, passwordHash: '$2a$12$x' },
    { _id: '64b0000000000000000000a3', email: '', name: 'No Email', tokenVersion: 0 },
  ];
  const finds = [];
  const PortalUser = {
    find: (filter) => ({
      select: (fields) => ({
        lean: async () => {
          finds.push({ filter, fields });
          return users;
        },
      }),
    }),
  };
  const sent = [];
  const send = async (c, kind, data, to) => {
    sent.push({ contract: c, kind, data, to });
    return { ok: true, messageId: `m${sent.length}` };
  };
  const cfg = reminderConfig({ payLinkOnSign: true, payLinkTtlDays: 10, ...alarmOver });
  return { contract, users, finds, PortalUser, sent, send, cfg };
}
t('payLinkOnSign: one personal pay_link email per portal user, To that user only, no BCC copy of the token', async () => {
  const s = nudgeSetup();
  const r = await sendNudge(s.contract, { cfg: s.cfg, send: s.send, PortalUser: s.PortalUser });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(s.finds[0].filter, { contracts: NUDGE_CONTRACT_ID, disabled: { $ne: true } });
  assert.deepStrictEqual(s.sent.map((x) => x.kind), ['pay_link', 'pay_link']);
  assert.deepStrictEqual(s.sent.map((x) => x.to), ['jane@example.com', 'kim@example.com']);
  const setting = { alarm: { contractsCcEmail: 'contracts@apex.test' } };
  for (const x of s.sent) {
    assert.ok(x.data.payLinkUrl.includes(`/portal/pay?contract=${NUDGE_CONTRACT_ID}#t=`), x.data.payLinkUrl);
    assert.ok(!('payUrl' in x.data), 'the token-free payUrl field is not used for a magic link');
    assert.strictEqual(x.data.ttlDays, 10);
    assert.strictEqual(x.data.nudge, true);
    assert.strictEqual(x.data.nudgeNumber, 2);
    assert.ok(emailsMod.PERSONAL_LINK_KINDS.has(x.kind), 'the kind the worker picks must be personal in emails.js');
    // The real recipient rules for that kind: To the user, nothing on CC, nothing on BCC.
    const rcpt = emailsMod.resolveRecipients({ contract: x.contract, kind: x.kind, to: x.to, setting });
    assert.deepStrictEqual({ to: rcpt.to, cc: rcpt.cc, bcc: rcpt.bcc }, { to: x.to, cc: '', bcc: '' });
  }
  // Each token is bound to its own user and token version, TTL from Settings.
  const tokens = s.sent.map((x) => jwt.decode(decodeURIComponent(x.data.payLinkUrl.split('#t=')[1])));
  assert.strictEqual(tokens[0].sub, '64b0000000000000000000a1');
  assert.strictEqual(tokens[0].pw, 0);
  assert.strictEqual(tokens[1].sub, '64b0000000000000000000a2');
  assert.strictEqual(tokens[1].tv, 3);
  assert.strictEqual(tokens[1].pw, 1);
  assert.strictEqual(tokens[0].exp - tokens[0].iat, 10 * 24 * 3600);
});
t('control: with payLinkOnSign off the classic nudge carries no token, so its BCC to the internal inbox is harmless', async () => {
  const s = nudgeSetup({ payLinkOnSign: false });
  await sendNudge(s.contract, { cfg: s.cfg, send: s.send, PortalUser: s.PortalUser });
  assert.strictEqual(s.finds.length, 0, 'no portal lookup needed');
  assert.deepStrictEqual(s.sent, [{ contract: s.contract, kind: 'payment_nudge', data: {}, to: undefined }]);
  assert.ok(!JSON.stringify(s.sent).includes('#t='));
  const rcpt = emailsMod.resolveRecipients({ contract: s.contract, kind: 'payment_nudge', setting: { alarm: { contractsCcEmail: 'contracts@apex.test' } } });
  assert.strictEqual(rcpt.bcc, 'contracts@apex.test');
});
t('were pay_link ever not personal in emails.js, the token is withheld and the token-free nudge goes out', async () => {
  const s = nudgeSetup();
  const realWarn = console.warn;
  console.warn = () => {};
  try {
    const r = await sendNudge(s.contract, { cfg: s.cfg, send: s.send, PortalUser: s.PortalUser, personalKinds: new Set(['welcome', 'password_reset']) });
    assert.strictEqual(r.ok, true);
  } finally {
    console.warn = realWarn;
  }
  assert.deepStrictEqual(s.sent.map((x) => x.kind), ['payment_nudge']);
  assert.ok(!JSON.stringify(s.sent).includes('#t='), 'no token anywhere');
});
t('no portal users → the classic nudge; a failing personal send is reported, never swallowed', async () => {
  const s = nudgeSetup();
  s.users.length = 0;
  await sendNudge(s.contract, { cfg: s.cfg, send: s.send, PortalUser: s.PortalUser });
  assert.deepStrictEqual(s.sent.map((x) => x.kind), ['payment_nudge']);
  const f = nudgeSetup();
  const failing = async (c, kind, data, to) => {
    f.sent.push({ kind, to });
    return { ok: false, error: 'smtp down' };
  };
  const r = await sendNudge(f.contract, { cfg: f.cfg, send: failing, PortalUser: f.PortalUser });
  assert.deepStrictEqual(r, { ok: false, error: 'smtp down' });
  assert.strictEqual(f.sent.length, 2, 'every user was tried');
  // The pay link module can be injected (a build without it nudges with the portal link).
  const g = nudgeSetup();
  await sendNudge(g.contract, { cfg: g.cfg, send: g.send, PortalUser: g.PortalUser, paylink: require('../contracts/paylink') });
  assert.deepStrictEqual(g.sent.map((x) => x.kind), ['pay_link', 'pay_link']);
});

group('billing: failed-notice reset + activation hook');
t('resetFailedNotices clears the cadence counter only where one exists', async () => {
  const billing = require('../contracts/billing');
  const AlarmContract = require('../../models/AlarmContract');
  const real = AlarmContract.updateOne;
  const calls = [];
  AlarmContract.updateOne = async (filter, update) => {
    calls.push({ filter, update });
    return { modifiedCount: 1 };
  };
  try {
    await billing._internal.resetFailedNotices('64b000000000000000000001');
  } finally {
    AlarmContract.updateOne = real;
  }
  assert.strictEqual(calls.length, 1);
  assert.deepStrictEqual(calls[0].filter, { _id: '64b000000000000000000001', 'reminders.failedNoticeCount': { $gt: 0 } });
  assert.deepStrictEqual(calls[0].update, { $set: { 'reminders.failedNoticeCount': 0, 'reminders.failedNoticeForFailureAt': null } });
});
t('the default activation hook skips without a database and never throws', async () => {
  const billing = require('../contracts/billing');
  const mongoose = require('mongoose');
  assert.notStrictEqual(mongoose.connection.readyState, 1, 'tests run without Mongo');
  assert.deepStrictEqual(await billing._hooks.onActivated('64b000000000000000000001', { actor: 'stripe' }), { ok: false, skipped: 'no_db' });
});
t('afterBillingWrite fires the hook once, after the activated milestone, without blocking', async () => {
  const billing = require('../contracts/billing');
  const AlarmContract = require('../../models/AlarmContract');
  const ContractEvent = require('../../models/ContractEvent');
  const LotEvent = require('../../models/LotEvent');
  const saved = {
    refresh: AlarmContract.refreshStatus,
    findById: AlarmContract.findById,
    exists: ContractEvent.exists,
    ceCreate: ContractEvent.create,
    leCreate: LotEvent.create,
    hook: billing._hooks.onActivated,
  };
  const id = '64b000000000000000000002';
  const events = [];
  const hookCalls = [];
  let resolveHook;
  const hookStarted = new Promise((r) => {
    resolveHook = r;
  });
  AlarmContract.refreshStatus = async () => ({ from: 'awaiting_payment', to: 'active', changed: true });
  AlarmContract.findById = () => ({ lean: async () => ({ _id: id, lot: 'l1', project: 'p1', number: 'GA-2', billing: { status: 'active' } }) });
  ContractEvent.exists = async () => null;
  ContractEvent.create = async (ev) => {
    events.push(ev);
    return ev;
  };
  LotEvent.create = async (ev) => ev;
  billing._hooks.onActivated = async (contractId, opts) => {
    hookCalls.push({ contractId: String(contractId), opts });
    resolveHook();
    return { ok: true };
  };
  try {
    const r = await billing.afterBillingWrite(id, { actor: 'stripe', actorName: '' });
    assert.strictEqual(r.to, 'active');
    assert.strictEqual(events.filter((e) => e.type === 'activated').length, 1);
    assert.strictEqual(hookCalls.length, 0, 'the hook runs after the write returns, not inside it');
    await hookStarted;
    assert.deepStrictEqual(hookCalls, [{ contractId: id, opts: { actor: 'stripe', actorName: '' } }]);
    // Already activated once → no second hook call.
    ContractEvent.exists = async () => ({ _id: 'e1' });
    await billing.afterBillingWrite(id, { actor: 'stripe' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(hookCalls.length, 1);
    assert.strictEqual(events.filter((e) => e.type === 'subscription_status').length, 1);
    // A hook that throws is only a warning.
    ContractEvent.exists = async () => null;
    billing._hooks.onActivated = async () => {
      throw new Error('pdf exploded');
    };
    const warned = [];
    const realWarn = console.warn;
    console.warn = (...args) => warned.push(args.join(' '));
    try {
      await billing.afterBillingWrite(id, { actor: 'stripe' });
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      console.warn = realWarn;
    }
    assert.ok(warned.some((w) => /welcome packet on activation failed.*pdf exploded/.test(w)), warned.join('\n'));
  } finally {
    AlarmContract.refreshStatus = saved.refresh;
    AlarmContract.findById = saved.findById;
    ContractEvent.exists = saved.exists;
    ContractEvent.create = saved.ceCreate;
    LotEvent.create = saved.leCreate;
    billing._hooks.onActivated = saved.hook;
  }
});

module.exports = done();
