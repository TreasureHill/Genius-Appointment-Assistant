// Legal minimums for a staff cancellation (docs/clients-portal-design.md
// §3.2–3.3): the statutory cancellation windows of Ontario's Consumer
// Protection Act, 2002 and the refund the agreement itself promises.
//
// Pure: no database, no network, no clock except opts.now. The cancel route
// and the preview pass the contract (a lean read is fine) and, when they have
// them, the refund amounts each kind would pay (billing.refundOptions).
//
// Staff still choose the refund. These rules only refuse a choice that gives
// the client less than the law or the agreement requires, unless staff record
// why (statutoryOverride / customerAgreedToLess) or a valid s. 83
// compensation. Statutory windows are ENFORCED only for agreements sent with
// the published agreement (legalRules >= 2); older ones get warnings.
//
// The windows are judged on the client's NOTICE date (opts.at / noticeAt: the
// portal request's requestedAt, or the day staff were told), never on the day
// staff happen to finish (CPA s. 92: a notice counts from when it was given).
// late_start needs evidence: a recorded monitoringStartedAt. Without one the
// rule is only "unconfirmed" (a warning for staff), because a missed "Mark
// monitoring live" click is not proof that monitoring never started.
//
// Not legal advice: the rules follow docs/legal/ontario-monitoring-clauses.md
// §6 (CPA ss. 23, 40, 43; O. Reg. 17/05 s. 83) and must be reviewed by an
// Ontario lawyer together with the agreement text.

const { contractError } = require('./errors');

const DAY_MS = 24 * 60 * 60 * 1000;

// Day counts the rules use (the agreement and the statutory statement print
// the same numbers).
const LIMITS = Object.freeze({
  // Direct agreement: cancel for any reason until 10 days after the client
  // receives the written copy (CPA s. 43(1)).
  coolingOffDays: 10,
  // Direct agreement with no copy (or missing content): 1 year (s. 43(2)).
  directNoCopyDays: 365,
  // Internet agreement: the copy is due within 15 days of signing ...
  internetCopyDays: 15,
  // ... otherwise the client may cancel within 30 days of signing (s. 40(2)).
  internetCancelDays: 30,
  // Service not started within 30 days: cancel any time before it starts (s. 23).
  lateStartDays: 30,
  // s. 83 compensation covers services received before the 11th day after
  // the agreement was entered into (or the notice, if earlier).
  s83CapDays: 11,
});

const RULE_LABELS = Object.freeze({
  direct_cooling_off: '10-day cooling-off period of an in-person agreement',
  direct_no_copy: 'In-person agreement with no copy recorded (1 year to cancel)',
  internet_no_copy: 'Online agreement whose copy was not sent within 15 days (30 days to cancel)',
  late_start: 'Monitoring did not start within 30 days of signing (cancel any time before it starts)',
});

// all_payments > last_payment >= unused_days > none (§3.3). last_payment is
// ranked above unused_days because unused days are a part of the last payment.
const REFUND_RANK = Object.freeze({ none: 0, unused_days: 1, last_payment: 2, all_payments: 3 });
const REFUND_LABELS = Object.freeze({
  none: 'no refund',
  unused_days: 'a refund of the unused days',
  last_payment: 'a refund of the last payment',
  all_payments: 'a refund of every payment',
});
const REFUND_KINDS = Object.freeze(Object.keys(REFUND_RANK));
const CANCEL_POLICIES = Object.freeze(['end_of_month', 'unused_days']);
const NOTE_MAX = 500;

function toDate(v) {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}
const nowOf = (opts) => toDate(opts && opts.now) || new Date();
const addDays = (d, n) => new Date(d.getTime() + n * DAY_MS);
const ymd = (d) => (d ? d.toISOString().slice(0, 10) : '');
// "December 11, 2026": a day in staff-facing messages, in Toronto time.
const DAY_TEXT = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', year: 'numeric', month: 'long', day: 'numeric' });
const dayText = (d) => (d ? DAY_TEXT.format(d) : '');
const money = (cents) => `$${(Math.round(Number(cents) || 0) / 100).toFixed(2)}`;
const noteOf = (o) => (o && typeof o.note === 'string' ? o.note.trim().slice(0, NOTE_MAX) : '');

/**
 * A direct agreement (CPA s. 20): signed in person or on paper, or negotiated
 * in person even if signed online afterwards (§7.4 signing.isDirect).
 * @param {object} c contract
 * @returns {boolean}
 */
function isDirect(c) {
  if (!c) return false;
  return c.signingMode === 'in_person' || c.signingMode === 'paper' || Boolean(c.signingDetails && c.signingDetails.negotiatedInPerson);
}

/**
 * When the client first had a written copy of the signed agreement: the
 * earlier of a copy handed over (documents.copyReceivedAt, paper / in person)
 * and a copy emailed with the PDF attached (documents.copySentAt).
 * @param {object} c contract
 * @returns {Date|null}
 */
function copyAt(c) {
  const docs = (c && c.documents) || {};
  const dates = [toDate(docs.copyReceivedAt), toDate(docs.copySentAt)].filter(Boolean);
  if (!dates.length) return null;
  return new Date(Math.min(...dates.map((d) => d.getTime())));
}

/** true when the contract was sent with the published agreement (§8.1): the windows are enforced. */
function isEnforced(c) {
  return Number(c && c.legalRules) >= 2;
}

/**
 * Every statutory window that applies to a signed contract, open or not,
 * judged at `at` (the notice date; default now). Unsigned contracts have none.
 *
 * Copy-based rules (direct_cooling_off / direct_no_copy / internet_no_copy)
 * need copy records: a contract signed before `copyTrackedSince`
 * (Setting.alarm.setupFeatureStartedAt) never recorded its copy, so they are
 * left out unless a copy date is actually known.
 *
 * late_start: with a recorded monitoringStartedAt later than day 30 it is
 * open from day 30 until that start. With none recorded it never opens; past
 * day 30 it is marked `unconfirmed` (staff check and record the start).
 * @param {object} c contract
 * @param {{now?: Date, at?: Date, copyTrackedSince?: Date|null}} [opts]
 * @returns {Array<{rule: string, label: string, open: boolean, endsAt: Date|null, unconfirmed?: boolean}>}
 *   endsAt null = no fixed end (late_start with no start recorded)
 */
function statutoryWindows(c, opts = {}) {
  const at = toDate(opts.at) || nowOf(opts);
  const signedAt = toDate(c && c.signedAt);
  if (!signedAt) return [];
  const out = [];
  const add = (rule, open, endsAt, extra = {}) => out.push({ rule, label: RULE_LABELS[rule], open: Boolean(open), endsAt, ...extra });
  const copy = copyAt(c);
  const since = toDate(opts.copyTrackedSince);
  const copyTracked = Boolean(copy) || !since || signedAt.getTime() >= since.getTime();
  if (copyTracked && isDirect(c)) {
    if (copy) {
      const ends = addDays(copy, LIMITS.coolingOffDays);
      add('direct_cooling_off', at < ends, ends);
    } else {
      const ends = addDays(signedAt, LIMITS.directNoCopyDays);
      add('direct_no_copy', at < ends, ends);
    }
  } else if (copyTracked) {
    // Until the copy deadline passes nobody knows yet whether it is late.
    const due = addDays(signedAt, LIMITS.internetCopyDays);
    const ends = addDays(signedAt, LIMITS.internetCancelDays);
    const late = copy ? copy > due : at > due;
    add('internet_no_copy', late && at < ends, ends);
  }
  const lateAt = addDays(signedAt, LIMITS.lateStartDays);
  const started = toDate(c.monitoringStartedAt);
  if (started) {
    // Started late: the client could cancel from day 30 until the start.
    if (started > lateAt) add('late_start', at > lateAt && at < started, started);
  } else {
    add('late_start', false, null, { unconfirmed: at > lateAt });
  }
  return out;
}

/**
 * The open statutory windows at the notice date, summarised for the preview
 * and the checks.
 * @param {object} c contract
 * @param {{now?: Date, at?: Date, copyTrackedSince?: Date|null}} [opts]
 * @returns {{open: boolean, rule: string, rules: string[], label: string, endsAt: Date|null, enforced: boolean,
 *   unconfirmed: string[], at: Date, windows: object[]}}
 *   rule = the first open rule (cooling-off first); endsAt = when the last
 *   open window closes (null while one is open-ended or none is open);
 *   unconfirmed = rules that depend on a record staff have not made yet
 *   (late_start with no start date)
 */
function statutoryStatus(c, opts = {}) {
  const windows = statutoryWindows(c, opts);
  const open = windows.filter((w) => w.open);
  let endsAt = null;
  if (open.length && open.every((w) => w.endsAt)) endsAt = new Date(Math.max(...open.map((w) => w.endsAt.getTime())));
  return {
    open: open.length > 0,
    rule: open.length ? open[0].rule : '',
    rules: open.map((w) => w.rule),
    label: open.length ? open[0].label : '',
    endsAt,
    enforced: isEnforced(c),
    unconfirmed: windows.filter((w) => w.unconfirmed).map((w) => w.rule),
    at: toDate(opts.at) || nowOf(opts),
    windows,
  };
}

// The statutory status a cancel is judged by: at the notice date.
const statusAtNotice = (c, opts = {}) =>
  statutoryStatus(c, { now: opts.now, at: opts.noticeAt || opts.now, copyTrackedSince: opts.copyTrackedSince });

/**
 * The refund rule frozen at send (Setting.alarm.cancelRefundPolicy then);
 * contracts sent before the policy existed ('') follow 'unused_days'.
 * @param {object} c contract
 * @returns {'end_of_month'|'unused_days'}
 */
function effectivePolicy(c) {
  return c && c.cancelPolicy === 'end_of_month' ? 'end_of_month' : 'unused_days';
}

/**
 * What the AGREEMENT promises for a cancellation (no statutory window).
 * period_end never leaves unused days, so 'none' meets it.
 * @param {object} c contract
 * @param {{when?: 'now'|'period_end', initiatedBy?: 'customer'|'company'}} [choice]
 * @returns {{when: string, refund: string, reason: string}}
 */
function agreementMinimum(c, { when = 'now', initiatedBy = 'customer' } = {}) {
  if (when === 'period_end') {
    return { when: 'period_end', refund: 'none', reason: 'Service continues to the end of the paid period, so nothing is left unused' };
  }
  if (initiatedBy === 'company') {
    return { when: 'now', refund: 'unused_days', reason: 'We are ending the service, so the client gets the unused days back' };
  }
  if (effectivePolicy(c) === 'unused_days') {
    return { when: 'now', refund: 'unused_days', reason: 'The agreement refunds the unused days when the client cancels' };
  }
  return {
    when: 'now',
    refund: 'none',
    reason: 'The agreement keeps service to the end of the paid month; ending it today is the client’s own choice (recorded)',
  };
}

/**
 * The least the server accepts without an override, for the preview:
 * all payments now while an enforced statutory window was open at the notice
 * and something was paid, otherwise the agreement minimum for an immediate
 * cancel.
 * @param {object} c contract
 * @param {{initiatedBy?: string, now?: Date, noticeAt?: Date|null, paidCents?: number, copyTrackedSince?: Date|null}} [opts]
 * @returns {{when: string, refund: string, reason: string}}
 */
function minimumFor(c, { initiatedBy = 'customer', now, noticeAt = null, paidCents, copyTrackedSince = null } = {}) {
  const statutory = statusAtNotice(c, { now, noticeAt, copyTrackedSince });
  const paid = paidCents == null ? 1 : Number(paidCents) || 0;
  if (statutory.open && statutory.enforced && paid > 0) {
    return { when: 'now', refund: 'all_payments', reason: `${statutory.label}: the law requires a full refund` };
  }
  return agreementMinimum(c, { when: 'now', initiatedBy });
}

/**
 * The choice the Cancel dialog pre-selects. Only an ENFORCED window
 * pre-selects a full refund (legacy agreements get a warning, never a
 * pre-selected refund). An unpaid invoice (past due) or a charge taken after
 * the notice ends it now: "the end of the paid period" would be a period
 * nobody paid for, or one the client asked not to be charged for.
 * @param {object} c contract
 * @param {{initiatedBy?: string, now?: Date, noticeAt?: Date|null, paidCents?: number, openCents?: number,
 *   afterNoticeCents?: number, copyTrackedSince?: Date|null}} [opts]
 * @returns {{when: 'now'|'period_end', refund: string}}
 */
function recommendedChoice(c, { initiatedBy = 'customer', now, noticeAt = null, paidCents, openCents = 0, afterNoticeCents = 0, copyTrackedSince = null } = {}) {
  const statutory = statusAtNotice(c, { now, noticeAt, copyTrackedSince });
  const paid = paidCents == null ? 1 : Number(paidCents) || 0;
  if (statutory.open && statutory.enforced && paid > 0) return { when: 'now', refund: 'all_payments' };
  if (initiatedBy === 'company') return { when: 'now', refund: 'unused_days' };
  const policy = effectivePolicy(c);
  const nowRefund = policy === 'unused_days' ? 'unused_days' : 'none';
  const billingStatus = (c && c.billing && c.billing.status) || '';
  if (Number(openCents) > 0 || ['past_due', 'unpaid'].includes(billingStatus) || Number(afterNoticeCents) > 0) {
    return { when: 'now', refund: nowRefund };
  }
  // The client's own portal request says which date they chose (§3.5).
  const request = (c && c.cancelRequest) || {};
  const pending = request.requestedAt && !request.handledAt;
  if (pending && request.effective === 'today') return { when: 'now', refund: nowRefund };
  if (pending && request.effective === 'period_end') return { when: 'period_end', refund: 'none' };
  return policy === 'unused_days' ? { when: 'now', refund: 'unused_days' } : { when: 'period_end', refund: 'none' };
}

/**
 * The monthly total (incl. tax) spread over the year, per day: the "daily
 * rate" the agreement prints for s. 83 compensation. 0 without a price.
 * @param {object} c contract
 * @returns {number} cents
 */
function dailyRateCents(c) {
  const total = Number(c && c.pricing && c.pricing.totalCents);
  if (!Number.isFinite(total) || total <= 0) return 0;
  return Math.round((total * 12) / 365);
}

/**
 * The most a direct agreement's cooling-off cancellation may keep under
 * O. Reg. 17/05 s. 83: days monitored (from monitoringStartedAt to the
 * earlier of the notice and the 11th day after signing) × the daily rate.
 * @param {object} c contract
 * @param {{now?: Date, noticeAt?: Date}} [opts] noticeAt defaults to an open portal cancel request, else now
 * @returns {{daysMonitored: number, dailyRateCents: number, maxKeepCents: number}}
 */
function s83Limit(c, opts = {}) {
  const now = nowOf(opts);
  const rate = dailyRateCents(c);
  const started = toDate(c && c.monitoringStartedAt);
  const signedAt = toDate(c && c.signedAt);
  if (!started || !signedAt) return { daysMonitored: 0, dailyRateCents: rate, maxKeepCents: 0 };
  const request = (c && c.cancelRequest) || {};
  const notice = toDate(opts.noticeAt) || (!request.handledAt && toDate(request.requestedAt)) || now;
  const end = Math.min(notice.getTime(), addDays(signedAt, LIMITS.s83CapDays).getTime());
  const days = Math.min(LIMITS.s83CapDays, Math.max(0, Math.ceil((end - started.getTime()) / DAY_MS)));
  return { daysMonitored: days, dailyRateCents: rate, maxKeepCents: days * rate };
}

// Public part of the statutory status for an error body / response.
function publicStatutory(s) {
  return {
    open: s.open,
    rule: s.rule,
    rules: s.rules,
    label: s.label,
    endsAt: s.endsAt,
    enforced: s.enforced,
    unconfirmed: s.unconfirmed || [],
    at: s.at || null,
  };
}

/**
 * Pure: the staff warning for a late start nobody can confirm (no monitoring
 * start date recorded, more than 30 days after signing at the notice), or ''.
 * @param {object} c contract
 * @param {object} s statutoryStatus result
 * @returns {string}
 */
function unconfirmedLateStartWarning(c, s) {
  if (!s || !(s.unconfirmed || []).includes('late_start')) return '';
  const signedAt = toDate(c && c.signedAt);
  const by = signedAt ? dayText(addDays(signedAt, LIMITS.lateStartDays)) : '';
  return `No monitoring start date is recorded. If monitoring did not start${by ? ` by ${by}` : ' within 30 days of signing'}, the client may cancel with a full refund (CPA s. 23): record the start date, or refund every payment.`;
}

/**
 * Check a staff cancel choice against the statutory windows and the
 * agreement (§3.3). Returns what to record; throws when the choice gives the
 * client less than required and nothing recorded allows it.
 *
 * A choice "meets" a required refund when its kind ranks at least as high,
 * or (with `amounts`) when it pays at least as much: when the unused days
 * come to $0, no refund is not less.
 * Nothing paid (amounts.all_payments 0, or opts.paidCents 0): there is
 * nothing to refund, so only the record is returned.
 *
 * @param {object} c contract
 * @param {{when?: string, refund?: string, initiatedBy?: string,
 *   customerAgreedToLess?: {note: string}, statutoryOverride?: {note: string},
 *   s83?: {customerAskedToStartAt: string|Date, keepCents: number, note: string}}} choice
 * @param {{now?: Date, by?: string, amounts?: Record<string, number>, paidCents?: number, noticeAt?: Date,
 *   copyTrackedSince?: Date|null, recordedRule?: string}} [opts]
 *   amounts = cents each refund kind pays (none/unused_days/last_payment/all_payments);
 *   noticeAt = the client's notice (the windows are judged then; default now);
 *   recordedRule = the window recorded when the notice came in (cancel.statutoryRule)
 * @returns {{statutory: object, minimum: object, statutoryRule: string, keepCents: number,
 *   override: {kind: string, note: string, by: string, at: Date}|null, warnings: string[]}}
 * @throws validation_failed | statutory_refund_required (409; err.statutory, err.required) |
 *   refund_below_agreement (409; err.minimum)
 */
function checkCancelChoice(c, choice = {}, opts = {}) {
  const now = nowOf(opts);
  const when = choice.when === 'period_end' ? 'period_end' : 'now';
  const refund = Object.prototype.hasOwnProperty.call(REFUND_RANK, choice.refund) ? choice.refund : 'none';
  const initiatedBy = choice.initiatedBy === 'company' ? 'company' : 'customer';
  const amounts = opts.amounts || null;
  if (when === 'period_end' && refund !== 'none') {
    throw contractError('validation_failed', 'A cancel at the end of the paid period refunds nothing: choose “No refund” or cancel now', { field: 'refund' });
  }
  const paid = amounts ? Number(amounts.all_payments) || 0 : opts.paidCents == null ? null : Number(opts.paidCents) || 0;
  const nothingPaid = paid === 0;
  const amountOf = (k) => (amounts ? Number(amounts[k]) || 0 : 0);
  const meets = (min) => REFUND_RANK[refund] >= REFUND_RANK[min] || Boolean(amounts && amountOf(refund) >= amountOf(min));

  const statutory = statusAtNotice(c, { now, noticeAt: toDate(opts.noticeAt), copyTrackedSince: opts.copyTrackedSince });
  const overrides = [];
  const warnings = [];
  let keepCents = 0;
  const fullNow = when === 'now' && meets('all_payments');

  if (choice.s83) {
    const s = validateS83(c, { when, refund, initiatedBy, s83: choice.s83 }, { now, statutory, noticeAt: opts.noticeAt, paid });
    keepCents = s.keepCents;
    overrides.push({ kind: 's83', note: s.note });
  } else if (statutory.open && !nothingPaid && !fullNow) {
    const note = noteOf(choice.statutoryOverride);
    if (note) {
      overrides.push({ kind: 'statutory_override', note });
    } else if (!statutory.enforced) {
      warnings.push(`${statutory.label}: the law may require a full refund. This agreement was sent before the new rules, so the app does not enforce it; check before going ahead.`);
    } else {
      throw contractError(
        'statutory_refund_required',
        `${statutory.label}${statutory.endsAt ? ` (until ${dayText(statutory.endsAt)})` : ''}: cancel now with a refund of every payment, or record why not`,
        { statutory: publicStatutory(statutory), required: { when: 'now', refund: 'all_payments' } }
      );
    }
  }

  if (!statutory.open && !nothingPaid && !fullNow) {
    const late = unconfirmedLateStartWarning(c, statutory);
    if (late) warnings.push(late);
    const recorded = String(opts.recordedRule || '');
    if (recorded && RULE_LABELS[recorded]) {
      warnings.push(`When the client gave notice, the app recorded this window as open: ${RULE_LABELS[recorded]}. Check the dates before refunding less than every payment.`);
    }
  }

  const minimum = agreementMinimum(c, { when, initiatedBy });
  if (!nothingPaid && !meets(minimum.refund)) {
    const note = noteOf(choice.customerAgreedToLess);
    if (!note) {
      throw contractError(
        'refund_below_agreement',
        `The agreement promises at least ${REFUND_LABELS[minimum.refund]} here (${minimum.reason}); record that the client agreed to less to go ahead`,
        { minimum }
      );
    }
    overrides.push({ kind: 'customer_agreed_to_less', note });
  } else if (
    when === 'now' &&
    initiatedBy === 'customer' &&
    effectivePolicy(c) === 'end_of_month' &&
    refund === 'none' &&
    !nothingPaid &&
    (!amounts || amountOf('unused_days') > 0)
  ) {
    // Allowed, but the record shows the client chose to stop before the end
    // of the month they paid for (only while paid days are left: the Cancel
    // dialog shows the same note under the same condition).
    overrides.push({ kind: 'customer_ended_early', note: noteOf(choice.customerAgreedToLess) });
  }

  const override = overrides.length
    ? {
        kind: overrides.map((o) => o.kind).join('+'),
        note: overrides.map((o) => o.note).filter(Boolean).join(' | ').slice(0, 1000),
        by: String(opts.by || ''),
        at: now,
      }
    : null;
  return {
    statutory: publicStatutory(statutory),
    minimum,
    statutoryRule: statutory.rule,
    keepCents,
    override,
    warnings,
  };
}

// s. 83 compensation: only while the cooling-off window of a direct agreement
// is the only open window, for the client's own cancellation, with a recorded
// request to start, and only out of a full refund of every payment.
function validateS83(c, { when, refund, initiatedBy, s83 }, { now, statutory, noticeAt, paid }) {
  const bad = (message, field) => contractError('validation_failed', message, { field: `s83.${field}` });
  if (!isDirect(c)) throw bad('Compensation under s. 83 applies to in-person (direct) agreements only', 'note');
  if (!statutory.open || statutory.rules.some((r) => r !== 'direct_cooling_off')) {
    throw bad('Compensation under s. 83 applies only during the 10-day cooling-off period', 'note');
  }
  if (initiatedBy !== 'customer') throw bad('Compensation under s. 83 applies only when the client cancels', 'note');
  if (when !== 'now' || refund !== 'all_payments') {
    throw bad('With s. 83 compensation, cancel now and refund every payment (less the compensation)', 'keepCents');
  }
  const asked = toDate(s83 && s83.customerAskedToStartAt);
  if (!asked || asked.getTime() > now.getTime()) throw bad('Enter the date the client asked for monitoring to start (not in the future)', 'customerAskedToStartAt');
  const keep = Number(s83 && s83.keepCents);
  if (!Number.isInteger(keep) || keep < 0) throw bad('The amount kept must be a whole number of cents, 0 or more', 'keepCents');
  const limit = s83Limit(c, { now, noticeAt });
  const max = paid == null ? limit.maxKeepCents : Math.min(limit.maxKeepCents, paid);
  if (keep > max) {
    throw bad(`At most ${money(max)} may be kept (${limit.daysMonitored} day(s) monitored × ${money(limit.dailyRateCents)} a day)`, 'keepCents');
  }
  const note = noteOf(s83);
  if (!note) throw bad('Record what the client asked for (when and how they asked monitoring to start)', 'note');
  return {
    keepCents: keep,
    note: `${note} (client asked to start on ${ymd(asked)}; ${money(keep)} kept for ${limit.daysMonitored} day(s) monitored)`,
  };
}

module.exports = {
  LIMITS,
  RULE_LABELS,
  REFUND_RANK,
  REFUND_LABELS,
  REFUND_KINDS,
  CANCEL_POLICIES,
  isDirect,
  copyAt,
  isEnforced,
  statutoryWindows,
  statutoryStatus,
  statusAtNotice,
  publicStatutory,
  unconfirmedLateStartWarning,
  effectivePolicy,
  agreementMinimum,
  minimumFor,
  recommendedChoice,
  dailyRateCents,
  s83Limit,
  checkCancelChoice,
};
