/**
 * Legal minimums of a staff cancellation (statutory.js, design §3.2–3.3):
 * the CPA cancellation windows, the refund the agreement promises, s. 83
 * compensation and the overrides staff record. Pure: fixed dates, no clock,
 * no database. Fictional data only.
 *
 * Run: node server/src/services/__tests__/contractStatutory.test.js
 * (also part of npm run test:contracts).
 */
const assert = require('assert');
const { t, group, done } = require('./contractHarness')(__filename);
const statutory = require('../contracts/statutory');

const DAY = 24 * 60 * 60 * 1000;
const SIGNED = new Date('2026-12-01T15:00:00Z');
const day = (n) => new Date(SIGNED.getTime() + n * DAY);

// A signed contract; legalRules 2 = sent with the published agreement (enforced).
function contract(extra = {}) {
  return {
    _id: 'c1',
    status: 'active',
    signingMode: 'remote',
    signingDetails: {},
    signedAt: SIGNED,
    legalRules: 2,
    cancelPolicy: 'end_of_month',
    pricing: { unitCents: 3299, taxBps: 1300, taxCents: 429, totalCents: 3728 },
    documents: {},
    monitoringStartedAt: null,
    cancelRequest: {},
    ...extra,
  };
}
const rejectsWith = (fn, code, check = () => true) =>
  assert.throws(fn, (err) => {
    assert.strictEqual(err.code, code, err.message);
    return check(err) !== false;
  });

group('direct agreements, copies, enforcement');
t('isDirect: in person, paper, or an online signature after an in-person negotiation', () => {
  assert.strictEqual(statutory.isDirect(contract({ signingMode: 'in_person' })), true);
  assert.strictEqual(statutory.isDirect(contract({ signingMode: 'paper' })), true);
  assert.strictEqual(statutory.isDirect(contract({ signingMode: 'remote' })), false);
  assert.strictEqual(statutory.isDirect(contract({ signingMode: 'remote', signingDetails: { negotiatedInPerson: true } })), true);
  assert.strictEqual(statutory.isDirect(null), false);
});
t('copyAt: the earlier of a copy handed over and a copy emailed; none → null', () => {
  assert.strictEqual(statutory.copyAt(contract()), null);
  assert.strictEqual(statutory.copyAt(contract({ documents: { copySentAt: day(3), copyReceivedAt: day(1) } })).getTime(), day(1).getTime());
  assert.strictEqual(statutory.copyAt(contract({ documents: { copySentAt: day(2).toISOString() } })).getTime(), day(2).getTime());
  assert.strictEqual(statutory.copyAt(contract({ documents: { copySentAt: 'not a date' } })), null);
});
t('isEnforced only for agreements sent with the published agreement (legalRules >= 2)', () => {
  assert.strictEqual(statutory.isEnforced(contract()), true);
  assert.strictEqual(statutory.isEnforced(contract({ legalRules: 1 })), false);
  assert.strictEqual(statutory.isEnforced(contract({ legalRules: undefined })), false);
});

group('statutory windows');
t('an unsigned contract has none', () => {
  assert.deepStrictEqual(statutory.statutoryWindows(contract({ signedAt: null }), { now: day(1) }), []);
  const s = statutory.statutoryStatus(contract({ signedAt: null }), { now: day(1) });
  assert.strictEqual(s.open, false);
  assert.strictEqual(s.rule, '');
  assert.strictEqual(s.endsAt, null);
});
t('direct with a copy: 10 days from the copy (s. 43(1)), then closed', () => {
  const c = contract({ signingMode: 'paper', documents: { copyReceivedAt: day(2) }, monitoringStartedAt: day(1) });
  const open = statutory.statutoryStatus(c, { now: day(11) });
  assert.strictEqual(open.open, true);
  assert.strictEqual(open.rule, 'direct_cooling_off');
  assert.strictEqual(open.label, statutory.RULE_LABELS.direct_cooling_off);
  assert.strictEqual(open.endsAt.getTime(), day(12).getTime());
  assert.strictEqual(open.enforced, true);
  assert.strictEqual(statutory.statutoryStatus(c, { now: day(12) }).open, false);
});
t('direct without a copy: 1 year from signing (s. 43(2))', () => {
  const c = contract({ signingMode: 'in_person', monitoringStartedAt: day(1) });
  const s = statutory.statutoryStatus(c, { now: day(200) });
  assert.strictEqual(s.rule, 'direct_no_copy');
  assert.strictEqual(s.endsAt.getTime(), day(365).getTime());
  assert.strictEqual(statutory.statutoryStatus(c, { now: day(366) }).open, false);
});
t('internet: open only once the 15-day copy deadline passed without a copy, until day 30 (s. 40(2))', () => {
  const noCopy = contract({ monitoringStartedAt: day(1) });
  assert.strictEqual(statutory.statutoryStatus(noCopy, { now: day(10) }).open, false, 'not late yet');
  const late = statutory.statutoryStatus(noCopy, { now: day(20) });
  assert.strictEqual(late.rule, 'internet_no_copy');
  assert.strictEqual(late.endsAt.getTime(), day(30).getTime());
  assert.strictEqual(statutory.statutoryStatus(noCopy, { now: day(31) }).open, false);
  const onTime = contract({ monitoringStartedAt: day(1), documents: { copySentAt: day(0) } });
  assert.strictEqual(statutory.statutoryStatus(onTime, { now: day(20) }).open, false);
  const lateCopy = contract({ monitoringStartedAt: day(1), documents: { copySentAt: day(16) } });
  assert.strictEqual(statutory.statutoryStatus(lateCopy, { now: day(20) }).rule, 'internet_no_copy');
});
t('late start: monitoring not started within 30 days opens an open-ended window (s. 23); started → no window', () => {
  const c = contract({ documents: { copySentAt: day(0) } });
  assert.strictEqual(statutory.statutoryStatus(c, { now: day(29) }).open, false);
  const s = statutory.statutoryStatus(c, { now: day(31) });
  assert.deepStrictEqual(s.rules, ['late_start']);
  assert.strictEqual(s.endsAt, null, 'open until monitoring starts');
  const started = contract({ documents: { copySentAt: day(0) }, monitoringStartedAt: day(31) });
  assert.ok(!statutory.statutoryWindows(started, { now: day(40) }).some((w) => w.rule === 'late_start'));
});
t('two open windows: the first open rule leads, endsAt null while one is open-ended', () => {
  const c = contract({ signingMode: 'in_person', documents: { copyReceivedAt: day(25) } });
  const s = statutory.statutoryStatus(c, { now: day(31) });
  assert.deepStrictEqual(s.rules, ['direct_cooling_off', 'late_start']);
  assert.strictEqual(s.rule, 'direct_cooling_off');
  assert.strictEqual(s.endsAt, null);
  assert.strictEqual(s.windows.length, 2);
});

group('agreement minimum and recommendations');
t('effectivePolicy: end_of_month as frozen; anything else (older contracts) follows unused_days', () => {
  assert.strictEqual(statutory.effectivePolicy(contract()), 'end_of_month');
  assert.strictEqual(statutory.effectivePolicy(contract({ cancelPolicy: 'unused_days' })), 'unused_days');
  assert.strictEqual(statutory.effectivePolicy(contract({ cancelPolicy: '' })), 'unused_days');
  assert.deepStrictEqual(statutory.CANCEL_POLICIES, ['end_of_month', 'unused_days']);
});
t('agreementMinimum: period end → none; the company ends it → unused days; the client → per the frozen policy', () => {
  assert.strictEqual(statutory.agreementMinimum(contract(), { when: 'period_end' }).refund, 'none');
  assert.strictEqual(statutory.agreementMinimum(contract(), { when: 'now', initiatedBy: 'company' }).refund, 'unused_days');
  assert.strictEqual(statutory.agreementMinimum(contract({ cancelPolicy: 'unused_days' }), { when: 'now', initiatedBy: 'customer' }).refund, 'unused_days');
  assert.strictEqual(statutory.agreementMinimum(contract(), { when: 'now', initiatedBy: 'customer' }).refund, 'none');
});
t('minimumFor: a full refund while an enforced window is open and something was paid; else the agreement minimum', () => {
  const open = contract({ signingMode: 'paper', documents: { copyReceivedAt: day(1) }, monitoringStartedAt: day(1) });
  assert.deepStrictEqual(
    { when: statutory.minimumFor(open, { now: day(3) }).when, refund: statutory.minimumFor(open, { now: day(3) }).refund },
    { when: 'now', refund: 'all_payments' }
  );
  assert.strictEqual(statutory.minimumFor(open, { now: day(3), paidCents: 0 }).refund, 'none');
  assert.strictEqual(statutory.minimumFor({ ...open, legalRules: 1 }, { now: day(3) }).refund, 'none');
  assert.strictEqual(statutory.minimumFor({ ...open, legalRules: 1 }, { now: day(3), initiatedBy: 'company' }).refund, 'unused_days');
});
t('recommendedChoice: window → full refund; company → unused days; a pending portal request picks its date; else the policy', () => {
  const started = { monitoringStartedAt: day(1), documents: { copySentAt: day(0) } };
  const now = day(60);
  assert.deepStrictEqual(statutory.recommendedChoice(contract({ signingMode: 'paper', documents: { copyReceivedAt: day(58) } }), { now }), { when: 'now', refund: 'all_payments' });
  assert.deepStrictEqual(statutory.recommendedChoice(contract(started), { now, initiatedBy: 'company' }), { when: 'now', refund: 'unused_days' });
  assert.deepStrictEqual(statutory.recommendedChoice(contract({ ...started, cancelRequest: { requestedAt: day(59), effective: 'today' } }), { now }), { when: 'now', refund: 'none' });
  assert.deepStrictEqual(
    statutory.recommendedChoice(contract({ ...started, cancelPolicy: 'unused_days', cancelRequest: { requestedAt: day(59), effective: 'today' } }), { now }),
    { when: 'now', refund: 'unused_days' }
  );
  assert.deepStrictEqual(statutory.recommendedChoice(contract({ ...started, cancelRequest: { requestedAt: day(59), effective: 'period_end' } }), { now }), { when: 'period_end', refund: 'none' });
  // A handled request no longer steers the choice.
  assert.deepStrictEqual(
    statutory.recommendedChoice(contract({ ...started, cancelRequest: { requestedAt: day(20), handledAt: day(21), effective: 'today' } }), { now }),
    { when: 'period_end', refund: 'none' }
  );
  assert.deepStrictEqual(statutory.recommendedChoice(contract({ ...started, cancelPolicy: 'unused_days' }), { now }), { when: 'now', refund: 'unused_days' });
});

group('s. 83 compensation limit');
t('dailyRateCents spreads the monthly total over the year; no price → 0', () => {
  assert.strictEqual(statutory.dailyRateCents(contract()), Math.round((3728 * 12) / 365));
  assert.strictEqual(statutory.dailyRateCents(contract({ pricing: {} })), 0);
});
t('s83Limit: days monitored up to the notice, capped at the 11th day after signing', () => {
  const rate = statutory.dailyRateCents(contract());
  const c = contract({ signingMode: 'paper', monitoringStartedAt: day(1) });
  assert.deepStrictEqual(statutory.s83Limit(c, { now: day(5) }), { daysMonitored: 4, dailyRateCents: rate, maxKeepCents: 4 * rate });
  assert.strictEqual(statutory.s83Limit(c, { now: day(30) }).daysMonitored, 10, 'capped at day 11');
  // An open portal request is the notice.
  assert.strictEqual(statutory.s83Limit({ ...c, cancelRequest: { requestedAt: day(3) } }, { now: day(9) }).daysMonitored, 2);
  assert.strictEqual(statutory.s83Limit({ ...c, cancelRequest: { requestedAt: day(3), handledAt: day(4) } }, { now: day(9) }).daysMonitored, 8);
  assert.strictEqual(statutory.s83Limit(contract({ signingMode: 'paper' }), { now: day(5) }).maxKeepCents, 0, 'not started');
});

group('checkCancelChoice');
const amounts = { none: 0, unused_days: 1450, last_payment: 3728, all_payments: 7456 };
const coolingOff = () => contract({ signingMode: 'paper', documents: { copyReceivedAt: day(1) }, monitoringStartedAt: day(1) });
t('a period-end cancel refunds nothing', () => {
  rejectsWith(() => statutory.checkCancelChoice(contract(), { when: 'period_end', refund: 'unused_days' }, { now: day(60), amounts }), 'validation_failed', (e) => e.field === 'refund');
});
t('an enforced open window refuses less than a full refund now (409 statutory_refund_required with the rule and the requirement)', () => {
  rejectsWith(
    () => statutory.checkCancelChoice(coolingOff(), { when: 'now', refund: 'unused_days' }, { now: day(4), amounts }),
    'statutory_refund_required',
    (e) => {
      assert.strictEqual(e.statutory.rule, 'direct_cooling_off');
      assert.strictEqual(e.statutory.enforced, true);
      assert.ok(!('windows' in e.statutory), 'public part only');
      assert.deepStrictEqual(e.required, { when: 'now', refund: 'all_payments' });
      assert.match(e.message, /until 2026-12-12/);
    }
  );
  rejectsWith(() => statutory.checkCancelChoice(coolingOff(), { when: 'period_end', refund: 'none' }, { now: day(4), amounts }), 'statutory_refund_required');
  const ok = statutory.checkCancelChoice(coolingOff(), { when: 'now', refund: 'all_payments' }, { now: day(4), amounts, by: 'staff.example' });
  assert.strictEqual(ok.override, null);
  assert.strictEqual(ok.statutoryRule, 'direct_cooling_off');
  assert.deepStrictEqual(ok.warnings, []);
});
t('a recorded statutory override lets staff go ahead; the record keeps who, when and why', () => {
  const r = statutory.checkCancelChoice(
    coolingOff(),
    { when: 'now', refund: 'unused_days', statutoryOverride: { note: '  Client confirmed in writing they want monitoring kept to today  ' } },
    { now: day(4), amounts, by: 'staff.example' }
  );
  assert.strictEqual(r.override.kind, 'statutory_override');
  assert.strictEqual(r.override.note, 'Client confirmed in writing they want monitoring kept to today');
  assert.strictEqual(r.override.by, 'staff.example');
  assert.strictEqual(r.override.at.getTime(), day(4).getTime());
});
t('older agreements (not enforced) get a warning instead of a refusal', () => {
  const r = statutory.checkCancelChoice({ ...coolingOff(), legalRules: 1, cancelPolicy: '' }, { when: 'now', refund: 'unused_days' }, { now: day(4), amounts });
  assert.strictEqual(r.warnings.length, 1);
  assert.match(r.warnings[0], /does not enforce it/);
  assert.strictEqual(r.override, null);
});
t('nothing paid: nothing to refund, nothing refused', () => {
  const r = statutory.checkCancelChoice(coolingOff(), { when: 'now', refund: 'none' }, { now: day(4), amounts: { none: 0, unused_days: 0, last_payment: 0, all_payments: 0 } });
  assert.strictEqual(r.override, null);
  const r2 = statutory.checkCancelChoice(contract({ cancelPolicy: 'unused_days', monitoringStartedAt: day(1) }), { when: 'now', refund: 'none', initiatedBy: 'company' }, { now: day(60), paidCents: 0 });
  assert.strictEqual(r2.override, null);
});
t('below what the agreement promises → 409 refund_below_agreement unless the client agreed to less', () => {
  const c = contract({ cancelPolicy: 'unused_days', monitoringStartedAt: day(1), documents: { copySentAt: day(0) } });
  rejectsWith(() => statutory.checkCancelChoice(c, { when: 'now', refund: 'none' }, { now: day(60), amounts }), 'refund_below_agreement', (e) => e.minimum.refund === 'unused_days');
  // The company ending it owes the unused days whatever the policy.
  rejectsWith(
    () => statutory.checkCancelChoice({ ...c, cancelPolicy: 'end_of_month' }, { when: 'now', refund: 'none', initiatedBy: 'company' }, { now: day(60), amounts }),
    'refund_below_agreement'
  );
  const agreed = statutory.checkCancelChoice(c, { when: 'now', refund: 'none', customerAgreedToLess: { note: 'Client asked for no refund by phone' } }, { now: day(60), amounts, by: 'staff.example' });
  assert.strictEqual(agreed.override.kind, 'customer_agreed_to_less');
  assert.strictEqual(agreed.override.note, 'Client asked for no refund by phone');
  // A bigger kind meets a smaller requirement; unused days worth $0 make "no refund" enough.
  assert.strictEqual(statutory.checkCancelChoice(c, { when: 'now', refund: 'last_payment' }, { now: day(60), amounts }).override, null);
  assert.strictEqual(statutory.checkCancelChoice(c, { when: 'now', refund: 'none' }, { now: day(60), amounts: { ...amounts, unused_days: 0 } }).override, null);
});
t('end-of-month policy: the client stopping today without a refund is allowed and recorded as their choice', () => {
  const c = contract({ monitoringStartedAt: day(1), documents: { copySentAt: day(0) } });
  const r = statutory.checkCancelChoice(c, { when: 'now', refund: 'none' }, { now: day(60), amounts });
  assert.strictEqual(r.override.kind, 'customer_ended_early');
  assert.strictEqual(statutory.checkCancelChoice(c, { when: 'period_end', refund: 'none' }, { now: day(60), amounts }).override, null);
});
t('s. 83: the client asked to start during the cooling-off period → keep at most the days monitored', () => {
  const c = coolingOff(); // monitoring from day 1; cooling-off until day 11
  const rate = statutory.dailyRateCents(c);
  const choice = (s83, extra = {}) => ({ when: 'now', refund: 'all_payments', s83, ...extra });
  const good = { customerAskedToStartAt: day(1), keepCents: 3 * rate, note: 'Client asked by email to start right away' };
  const r = statutory.checkCancelChoice(c, choice(good), { now: day(4), amounts, by: 'staff.example' });
  assert.strictEqual(r.keepCents, 3 * rate);
  assert.strictEqual(r.override.kind, 's83');
  assert.match(r.override.note, /Client asked by email to start right away \(client asked to start on 2026-12-02; \$\d+\.\d\d kept for 3 day\(s\) monitored\)/);
  const field = (s83, extra, f) => rejectsWith(() => statutory.checkCancelChoice(c, choice(s83, extra), { now: day(4), amounts }), 'validation_failed', (e) => e.field === f);
  field({ ...good, keepCents: 4 * rate }, {}, 's83.keepCents');
  field({ ...good, keepCents: 1.5 }, {}, 's83.keepCents');
  field({ ...good, customerAskedToStartAt: day(10) }, {}, 's83.customerAskedToStartAt');
  field({ ...good, note: ' ' }, {}, 's83.note');
  field(good, { initiatedBy: 'company' }, 's83.note');
  field(good, { refund: 'last_payment' }, 's83.keepCents');
  rejectsWith(() => statutory.checkCancelChoice({ ...c, signingMode: 'remote' }, choice(good), { now: day(4), amounts }), 'validation_failed', (e) => /in-person/.test(e.message));
  rejectsWith(() => statutory.checkCancelChoice(c, choice(good), { now: day(20), amounts }), 'validation_failed', (e) => /cooling-off/.test(e.message));
});

module.exports = done();
