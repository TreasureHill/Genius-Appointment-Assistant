import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../../api';
import { useAuth } from '../../../auth.jsx';
import { emailProblemText } from '../emailProblem.js';
import { OFFICE_TZ, dayText, dollars, plural, sentence } from '../fmt.js';
import { staffErr } from './errors.js';
import { Choice, Dialog, FieldError, Icon, Notice } from './parts.jsx';

// Cancel a signed agreement (docs/clients-portal-design.md §3.1–3.5).
// GET /:id/cancel-preview first: what each refund pays, the legal windows
// judged on the client's notice, the least the server accepts and the
// suggested choice, plus what the choice cannot change: charges raised after
// the notice (always refunded in full), unpaid invoices (overdue ones stay
// due unless staff void them), one-off charges (refunded only when ticked)
// and what an interrupted run of this cancellation already refunded (never
// refunded twice). Then the choices: the day the client gave notice (a phone
// or email notice: ?noticeOn=YYYY-MM-DD reloads the numbers), who asked, when
// it ends, the refund. The legal minimums are checked here exactly as the
// server does (statutory.js checkCancelChoice), so the note that lets staff
// go below one appears before the request; a 409 from the server
// (refund_below_agreement / statutory_refund_required) opens the same note.
// Type CANCEL to confirm. The result says what happened to the refund, the
// unpaid invoices and the email, with "Send it again" when the email did not
// go out (POST /:id/cancel-email). "Prepare a new agreement right after"
// sends restart: true and links to the new draft. A new notice day reloads
// the numbers once typing pauses (300 ms); an older answer is dropped.
//
// Props: d (detail), preset ({initiatedBy, when, restart} | null),
// onClose(), onDone(response) — the page applies the detail.

const RANK = { none: 0, unused_days: 1, last_payment: 2, all_payments: 3 };
const REFUND_LABELS = {
  none: 'no refund',
  unused_days: 'a refund of the unused days',
  last_payment: 'a refund of the last payment',
  all_payments: 'a refund of every payment',
};
const REASON_MAX = 500;
const NOTE_MAX = 500;

function agreementMinimum(policy, when, initiatedBy) {
  if (when === 'period_end') return { refund: 'none', reason: 'Service continues to the end of the paid period, so nothing is left unused' };
  if (initiatedBy === 'company') return { refund: 'unused_days', reason: 'We are ending the service, so the client gets the unused days back' };
  if (policy === 'unused_days') return { refund: 'unused_days', reason: 'The agreement refunds the unused days when the client cancels' };
  return { refund: 'none', reason: 'The agreement keeps service to the end of the paid month; ending it today is the client’s own choice (recorded)' };
}

/** The server's checkCancelChoice, without throwing: what the choice needs. */
export function legalCheck(preview, { when, refund, initiatedBy }) {
  const amounts = {
    none: 0,
    unused_days: Number(preview.unusedDays && preview.unusedDays.cents) || 0,
    last_payment: Number(preview.lastPayment && preview.lastPayment.cents) || 0,
    all_payments: Number(preview.allPayments && preview.allPayments.cents) || 0,
  };
  const nothingPaid = amounts.all_payments === 0;
  const meets = (min) => RANK[refund] >= RANK[min] || amounts[refund] >= amounts[min];
  const st = preview.statutory || {};
  const statutoryOpen = Boolean(st.open) && !nothingPaid && !(when === 'now' && meets('all_payments'));
  const enforced = st.enforced !== false;
  const min = agreementMinimum(preview.policy, when, initiatedBy);
  const belowMinimum = !nothingPaid && !meets(min.refund);
  // The server records it (customer_ended_early) under the same condition:
  // only while paid days are left. Not shown beside an open statutory window
  // (the server records that override too; its own note covers it here).
  const endedEarly =
    !belowMinimum &&
    !statutoryOpen &&
    when === 'now' &&
    initiatedBy === 'customer' &&
    preview.policy === 'end_of_month' &&
    refund === 'none' &&
    !nothingPaid &&
    amounts.unused_days > 0;
  return { amounts, nothingPaid, statutoryOpen, statutoryNeedsNote: statutoryOpen && enforced, statutoryWarnOnly: statutoryOpen && !enforced, min, belowMinimum, endedEarly };
}

// "YYYY-MM-DD" of a moment in the office time zone (a date field's value).
function dayInput(d) {
  const date = d ? new Date(d) : null;
  if (!date || Number.isNaN(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: OFFICE_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

// "invoice NWHS-0019" / "invoices NWHS-0019 and NWHS-0020"; '' without numbers.
function invoiceNames(list) {
  const nums = (Array.isArray(list) ? list : []).map((x) => x && x.number).filter(Boolean);
  if (!nums.length) return '';
  const joined = nums.length === 1 ? nums[0] : `${nums.slice(0, -1).join(', ')} and ${nums[nums.length - 1]}`;
  return `${nums.length === 1 ? 'invoice' : 'invoices'} ${joined}`;
}

// The money line of the summary: the total this cancellation refunds, what
// it is made of, and what an earlier run already refunded.
function refundSummary({ kind, kindCents, afterCents, otherCents, alreadyCents, card }) {
  const total = kindCents + afterCents + otherCents;
  if (!total) return 'Nothing is refunded.';
  const parts = [];
  if (kindCents > 0 && kind !== 'none') parts.push(REFUND_LABELS[kind]);
  if (afterCents > 0) parts.push(`${dollars(afterCents)} charged after the notice`);
  if (otherCents > 0) parts.push(`${dollars(otherCents)} in one-off charges`);
  let s = `${dollars(total)} is refunded${card ? ` to the ${card}` : ''}${parts.length ? ` (${parts.join(', plus ')})` : ''}.`;
  const already = Math.min(alreadyCents, total);
  if (already > 0) {
    s += already >= total ? ' All of it was refunded already, so nothing more is refunded now.' : ` ${dollars(already)} of it was refunded already; ${dollars(total - already)} is refunded now.`;
  }
  return s;
}

// What became of the confirmation email, and whether "Send it again" helps
// (exported: the contract page words its own "Send the cancellation email
// again" the same way). email.reason is the server's code (R4-05).
export function emailState(email, { canManage = false } = {}) {
  if (!email) return null;
  if (email.ok) return { tone: 'is-ok', text: 'The client was emailed the confirmation.', resend: false };
  const why = email.reason || email.skipped || email.error || '';
  if (why === 'no_recipient') return { tone: 'is-warn', text: 'No email address is on file, so no confirmation email was sent.', resend: false };
  if (why === 'in_progress') return { tone: 'is-ok', text: 'The confirmation email is being sent.', resend: false };
  if (why === 'already_sent') return { tone: 'is-ok', text: 'The confirmation email went out before.', resend: false };
  if (why === 'disabled') return { tone: 'is-warn', text: 'Cancellation emails are turned off in Alarm Monitoring settings, so none was sent.', resend: true, label: 'Send it anyway' };
  return { tone: 'is-warn', text: emailProblemText(why, { canManage, what: 'The confirmation email' }), resend: true };
}

// A refund choice: the amount sits in one right-hand column for every row.
function RefundChoice({ name, value, checked, onChange, title, amount, tag, tagTone = 'info', disabled = false, children }) {
  return (
    <label className={`cd-choice${checked ? ' is-checked' : ''}${disabled ? ' is-disabled' : ''}`}>
      <input type="radio" name={name} value={value} checked={checked} onChange={() => onChange(value)} disabled={disabled} />
      <span className="cd-choice-body" style={{ flex: 1 }}>
        <span className="cd-choice-title">
          <span>{title}</span>
          {tag && <span className={`cd-mini-tag is-${tagTone}`}>{tag}</span>}
        </span>
        {children && <span className="cd-choice-text">{children}</span>}
      </span>
      <span className="cd-amount" style={{ fontWeight: 600, paddingLeft: 8 }}>
        {amount}
      </span>
    </label>
  );
}

// The result reads the response (result) and what submit recorded (outcome),
// never d.contract: onDone(result) has already replaced it with the
// cancelled agreement. Only its id is used (Send it again).
function ResultView({ result, outcome, d, onClose, onDone }) {
  const refund = result.refund;
  const restart = result.restart;
  const warnings = (result.warnings || []).filter(Boolean);
  const voided = Array.isArray(result.voidedInvoices) ? result.voidedInvoices.length : 0;
  const [email, setEmail] = useState(result.email || null);
  const [sending, setSending] = useState(false);
  const [sendErr, setSendErr] = useState('');
  const canManage = useAuth().can('monitoring', 'manager');
  const mail = emailState(email, { canManage });
  const scheduled = Boolean(result.contract && result.contract.status !== 'canceled' && result.contract.billing && result.contract.billing.cancelAtPeriodEnd);

  async function resend() {
    setSending(true);
    setSendErr('');
    try {
      const r = await api.post(`/api/contracts/${d.contract._id}/cancel-email`, {});
      setEmail((r && r.email) || { ok: false, error: 'send_failed' });
      onDone(r);
    } catch (e) {
      setSendErr(sentence(staffErr(e)));
    } finally {
      setSending(false);
    }
  }

  return (
    <>
      <div className="cd-dialog-body">
        <div className="cd-result" role="status">
          <div className="cd-result-row is-ok">
            <Icon name="check" />
            <div>
              {result.contract && result.contract.status === 'canceled'
                ? outcome.closedOut
                  ? 'The agreement is closed out. Its payment page no longer works.'
                  : 'The service is cancelled.'
                : scheduled
                  ? `The service ends on ${dayText(result.contract.billing.currentPeriodEnd)}. ${
                      outcome.keptCents > 0 ? `${dollars(outcome.keptCents)} is still unpaid; Stripe keeps retrying it until then.` : 'Nothing more is charged.'
                    }`
                  : 'The cancellation is recorded.'}
            </div>
          </div>
          {refund && (
            <div className={`cd-result-row ${refund.ok === false || refund.status === 'failed' ? 'is-err' : refund.status === 'pending' ? 'is-warn' : 'is-ok'}`}>
              <Icon name={refund.ok === false || refund.status === 'failed' ? 'alert' : 'card'} />
              <div>
                {refund.ok === false || refund.status === 'failed'
                  ? `The refund failed: ${sentence(refund.message || 'Stripe refused it')} Refund it in Stripe and note it here.`
                  : refund.cents
                    ? `${dollars(refund.cents)} refunded${refund.status === 'pending' ? ' (Stripe is still processing it)' : ''}.`
                    : 'No refund.'}
              </div>
            </div>
          )}
          {voided > 0 && (
            <div className="cd-result-row is-ok">
              <Icon name="file" />
              <div>{plural(voided, 'unpaid invoice')} voided.</div>
            </div>
          )}
          {mail && (
            <div className={`cd-result-row ${mail.tone}`}>
              <Icon name="mail" />
              <div>
                {mail.text}
                {mail.resend && (
                  <>
                    {' '}
                    <button type="button" className="secondary small" onClick={resend} disabled={sending}>
                      {sending ? 'Sending…' : mail.label || 'Send it again'}
                    </button>
                  </>
                )}
                {sendErr && <div className="cd-field-error">{sendErr}</div>}
              </div>
            </div>
          )}
          {restart && restart.ok && (
            <div className="cd-result-row is-ok">
              <Icon name="restart" />
              <div>
                New draft {restart.number} is ready.{' '}
                <Link to={`/contracts/${restart.contractId}`} onClick={onClose}>
                  Open {restart.number}
                </Link>
              </div>
            </div>
          )}
          {warnings.map((w) => (
            <div key={w} className="cd-result-row is-warn">
              <Icon name="alert" />
              <div>{sentence(w)}</div>
            </div>
          ))}
        </div>
      </div>
      <div className="cd-dialog-foot">
        <button type="button" onClick={onClose} disabled={sending}>
          Done
        </button>
      </div>
    </>
  );
}

export default function CancelDialog({ d, preset, onClose, onDone }) {
  const c = d.contract;
  const id = c._id;
  const titleId = useId();
  const base = useId();
  const [preview, setPreview] = useState(null);
  const [loadErr, setLoadErr] = useState('');
  const [reloading, setReloading] = useState(false);
  const [initiatedBy, setInitiatedBy] = useState((preset && preset.initiatedBy) || 'customer');
  const [when, setWhen] = useState('now');
  const [refund, setRefund] = useState('none');
  // The client's notice: the default is the portal request, the recorded
  // cancellation, else today (baseNotice); noticeOn is a day staff entered
  // for a phone or email notice ('' = the default), noticeDraft the field.
  const [baseNotice, setBaseNotice] = useState(null);
  const [noticeOn, setNoticeOn] = useState('');
  const [noticeDraft, setNoticeDraft] = useState('');
  const [voidArrears, setVoidArrears] = useState(false);
  const [includeOther, setIncludeOther] = useState(false);
  const [reason, setReason] = useState('');
  const [lessNote, setLessNote] = useState('');
  const [statNote, setStatNote] = useState('');
  const [restart, setRestart] = useState(Boolean(preset && preset.restart));
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fields, setFields] = useState({});
  const [forced, setForced] = useState({ less: false, statutory: false });
  const [result, setResult] = useState(null);
  const [outcome, setOutcome] = useState({ keptCents: 0, closedOut: false });
  const [tried, setTried] = useState(false);
  const seq = useRef(0);
  const noticeTimer = useRef(null);
  useEffect(() => () => clearTimeout(noticeTimer.current), []);

  async function load(who, day) {
    const n = ++seq.current;
    setLoadErr('');
    try {
      const p = await api.get(`/api/contracts/${id}/cancel-preview?initiatedBy=${who}${day ? `&noticeOn=${encodeURIComponent(day)}` : ''}`);
      if (n !== seq.current) return null;
      setPreview(p);
      return p;
    } catch (e) {
      if (n !== seq.current) return null;
      const data = (e && e.data) || {};
      if (day && data.field === 'noticeOn') setFields((f) => ({ ...f, noticeOn: sentence(data.message || staffErr(e)) }));
      else setLoadErr(staffErr(e));
      return null;
    }
  }

  // The suggested choice (or the preset) for who asked.
  function apply(p, who, chosen = null) {
    const own = (p.byInitiator && p.byInitiator[who] && p.byInitiator[who].recommended) || p.recommended || {};
    const rec = chosen || own;
    const w = restart || !p.canSchedule ? 'now' : rec.when === 'period_end' ? 'period_end' : 'now';
    setWhen(w);
    setRefund(w === 'period_end' ? 'none' : rec.refund && RANK[rec.refund] != null ? rec.refund : own.refund || 'none');
  }

  async function start() {
    const p = await load(initiatedBy, '');
    if (!p) return;
    setBaseNotice(p.notice || null);
    setNoticeDraft(p.notice ? dayInput(p.notice.at) : '');
    apply(p, initiatedBy, preset && preset.when ? { when: preset.when, refund: preset.refund || null } : null);
  }
  useEffect(() => {
    start();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // A phone or email notice: the windows and the after-notice charges are
  // judged on that day, so the numbers and the suggestion are read again,
  // once the typing pauses (A4). The submit waits meanwhile (reloading), and
  // an answer for a day since changed is dropped (load's sequence).
  function changeNotice(day) {
    setNoticeDraft(day);
    setFields((f) => {
      const next = { ...f };
      delete next.noticeOn;
      return next;
    });
    clearTimeout(noticeTimer.current);
    if (!day) {
      seq.current += 1;
      setReloading(false);
      return;
    }
    const entered = baseNotice && day === dayInput(baseNotice.at) ? '' : day;
    setReloading(true);
    noticeTimer.current = setTimeout(async () => {
      const mine = seq.current + 1;
      const p = await load(initiatedBy, entered);
      if (seq.current !== mine) return;
      setReloading(false);
      if (!p) return;
      setNoticeOn(entered);
      setForced({ less: false, statutory: false });
      apply(p, initiatedBy);
    }, 300);
  }

  const check = useMemo(() => (preview ? legalCheck(preview, { when, refund, initiatedBy }) : null), [preview, when, refund, initiatedBy]);
  const st = (preview && preview.statutory) || {};
  const enforcedOpen = Boolean(check && st.open && st.enforced !== false && !check.nothingPaid);
  const showStat = Boolean(check && check.statutoryNeedsNote) || forced.statutory;
  const showLess = Boolean(check && (check.belowMinimum || check.endedEarly)) || forced.less;
  const unpaidYet = c.status === 'awaiting_payment';
  const finishing = c.status === 'canceled';
  const card = preview && preview.billing && preview.billing.cardLast4 ? `${(preview.billing.cardBrand || 'card').replace(/^\w/, (m) => m.toUpperCase())} ending ${preview.billing.cardLast4}` : '';
  const periodEnd = preview && preview.billing && preview.billing.currentPeriodEnd ? dayText(preview.billing.currentPeriodEnd) : '';
  const notice = (preview && preview.notice) || null;
  const noticeDay = notice ? dayText(notice.at) : '';
  const noticePast = Boolean(notice && notice.source !== 'now');
  const open = (preview && preview.openInvoices) || { cents: 0, count: 0, arrearsCents: 0, nextAttemptAt: null, invoices: [] };
  const after = (preview && preview.afterNotice) || { cents: 0, more: 0, payments: [] };
  const late = (preview && preview.paidLate) || { cents: 0, payments: [] };
  const other = (preview && preview.otherPayments) || { cents: 0, more: 0, count: 0, payments: [] };
  const already = (preview && preview.alreadyRefunded) || { cents: 0, kind: '' };
  const floorKind = already.cents > 0 && RANK[already.kind] != null ? already.kind : '';
  // Nothing paid and nothing refunded yet: the refund choices would all read $0.00.
  const noRefundRows = Boolean(check && check.nothingPaid) && after.cents === 0 && already.cents === 0;
  // Unpaid invoices: those for service after the notice are voided when the
  // service ends now (or the notice is in the past); arrears only when ticked.
  const laterCents = Math.max(0, open.cents - open.arrearsCents);
  const voidedCents = (when === 'now' || noticePast ? laterCents : 0) + (voidArrears ? open.arrearsCents : 0);
  const keptCents = Math.max(0, open.cents - voidedCents);
  const lateStartUnconfirmed = Boolean(!st.open && Array.isArray(st.unconfirmed) && st.unconfirmed.includes('late_start'));
  const signedDay = c.signedAt ? dayInput(c.signedAt) : '';
  const maxNoticeDay = baseNotice && baseNotice.source !== 'now' ? dayInput(baseNotice.at) : dayInput(new Date());

  function chooseInitiator(who) {
    setInitiatedBy(who);
    setFields((f) => (f.noticeOn ? { noticeOn: f.noticeOn } : {}));
    setForced({ less: false, statutory: false });
    if (preview) apply(preview, who);
  }
  function chooseWhen(w) {
    setWhen(w);
    if (w === 'period_end') {
      setRefund('none');
      setRestart(false);
    }
  }

  const problems = {};
  if (preview && !unpaidYet && !noticeDraft) problems.noticeOn = 'Enter the day the client gave notice.';
  if (!reason.trim()) problems.reason = 'Enter the reason for cancelling. Staff only, never sent to the client.';
  if (check && check.belowMinimum && !lessNote.trim()) problems['customerAgreedToLess.note'] = 'Write how the client agreed to less than the agreement gives.';
  if (check && check.statutoryNeedsNote && !statNote.trim()) problems['statutoryOverride.note'] = 'Write why the full refund the law requires does not apply.';
  if (confirm.trim() !== 'CANCEL') problems.confirm = 'Type CANCEL in capital letters.';
  const shown = { ...(tried ? problems : {}), ...fields };

  async function submit(e) {
    e.preventDefault();
    setTried(true);
    if (!preview || busy || reloading) return;
    if (Object.keys(problems).length || fields.noticeOn) {
      const first = fields.noticeOn ? 'noticeOn' : Object.keys(problems)[0];
      const el = document.getElementById(`${base}-${first.replace(/\W/g, '-')}`);
      if (el) el.focus();
      return;
    }
    setBusy(true);
    setError('');
    setFields({});
    const finalWhen = restart || unpaidYet ? 'now' : when;
    const body = { confirm: 'CANCEL', when: finalWhen, refund: when === 'period_end' || unpaidYet ? 'none' : refund, initiatedBy, reason: reason.trim() };
    if (noticeOn) body.noticeOn = noticeOn;
    if (voidArrears && open.arrearsCents > 0) body.voidArrears = true;
    if (includeOther && other.count > 0) body.includeOtherPayments = true;
    if (lessNote.trim() && showLess) body.customerAgreedToLess = { note: lessNote.trim() };
    if (statNote.trim() && showStat) body.statutoryOverride = { note: statNote.trim() };
    if (restart) body.restart = true;
    try {
      const r = await api.post(`/api/contracts/${id}/cancel`, body);
      // What the result says is decided here, from the agreement as it was:
      // onDone(r) puts the cancelled agreement in d before the result shows.
      setOutcome({ keptCents: finalWhen === 'period_end' ? keptCents : 0, closedOut: unpaidYet });
      setResult(r);
      onDone(r);
    } catch (err) {
      const data = (err && err.data) || {};
      const code = data.error || err.message;
      if (code === 'refund_below_agreement') {
        setForced((f) => ({ ...f, less: true }));
        setFields({ 'customerAgreedToLess.note': sentence(data.message || 'Record that the client agreed to less') });
      } else if (code === 'statutory_refund_required') {
        setForced((f) => ({ ...f, statutory: true }));
        setFields({ 'statutoryOverride.note': sentence(data.message || 'The law requires a full refund here') });
      } else if (data.field) {
        setFields({ [data.field]: sentence(data.message || staffErr(err)) });
      }
      setError(sentence(staffErr(err)));
    } finally {
      setBusy(false);
    }
  }

  const title = unpaidYet ? 'Close out the agreement' : finishing ? 'Finish the cancellation' : 'Cancel the service';
  if (result) {
    return (
      <Dialog title="Cancellation done" titleId={titleId} onClose={onClose} wide>
        <ResultView result={result} outcome={outcome} d={d} onClose={onClose} onDone={onDone} />
      </Dialog>
    );
  }

  const fieldId = (k) => `${base}-${k.replace(/\W/g, '-')}`;
  const ud = (preview && preview.unusedDays) || {};
  const refundRows = preview
    ? [
        { key: 'none', title: 'No refund', text: 'Nothing is refunded.', cents: 0 },
        {
          key: 'unused_days',
          title: 'Unused days',
          text: !ud.totalDays
            ? 'The part of the last payment not used yet.'
            : ud.daysLeft > 0
              ? `About ${plural(ud.daysLeft, 'day')} of ${ud.totalDays} left in the paid period.`
              : 'The paid period is over: no paid days are left.',
          cents: check.amounts.unused_days,
        },
        { key: 'last_payment', title: 'Last payment', text: preview.lastPayment && preview.lastPayment.number ? `Invoice ${preview.lastPayment.number}, in full.` : 'The latest payment, in full.', cents: check.amounts.last_payment },
        {
          key: 'all_payments',
          title: 'Every payment',
          text: preview.allPayments && preview.allPayments.count ? `${plural(preview.allPayments.count, 'payment')}, in full. For legal cancellations.` : 'For legal cancellations.',
          cents: check.amounts.all_payments,
        },
      ]
    : [];
  const minRefund = check ? check.min.refund : 'none';
  const recRefund = preview && preview.byInitiator && preview.byInitiator[initiatedBy] ? preview.byInitiator[initiatedBy].recommended.refund : '';
  const source = (baseNotice && baseNotice.source) || 'now';
  const noticeHint = `${
    noticeOn
      ? 'The day the client told us, by phone or email.'
      : source === 'portal'
      ? `The client cancelled in the portal on ${dayText(baseNotice.at)}. Change it only if they told us earlier, by phone or email.`
      : source === 'recorded'
        ? `The cancellation was recorded on ${dayText(baseNotice.at)}. Change it only if the client told us earlier, by phone or email.`
        : source === 'staff'
          ? `The day recorded for the client’s notice. Change it only if they told us earlier.`
          : 'Today, unless the client told us earlier by phone or email.'
  } The legal cancellation windows are judged on this day, and anything charged after it is refunded.`;
  const kindCents = when === 'now' && check ? check.amounts[refund] : 0;
  const emailLine = c.signingMode !== 'in_person' || (c.purchasers || []).some((p) => p.email);
  // Whether Alarm Monitoring email can go out at all (R4-05); an older server
  // does not say, and the promise stays.
  const emailReady = !(d.config && d.config.monitoringEmail === false);

  return (
    <Dialog title={title} titleId={titleId} describedBy={`${base}-intro`} onClose={onClose} busy={busy} wide as="form" onSubmit={submit}>
      <div className="cd-dialog-body">
        <p id={`${base}-intro`} className="cd-dialog-intro">
          {unpaidYet
            ? `${c.number} was signed, but payment was never set up. Closing it out stops the payment page; nothing is charged or refunded.`
            : finishing
              ? `${c.number} already ended. Choose the refund and send the one confirmation email.`
              : `Cancels the monitoring of ${c.number}. Choose who asked, when it ends and any refund.`}
        </p>
        {!preview ? (
          loadErr ? (
            <Notice tone="err">
              The refund amounts could not be loaded: {loadErr}{' '}
              <button type="button" className="secondary small" onClick={() => start()}>
                Try again
              </button>
            </Notice>
          ) : (
            <p className="cd-quiet" role="status">
              Loading the refund amounts…
            </p>
          )
        ) : (
          <>
            {preview.cancelRequest && (
              <Notice tone="info">
                {preview.cancelRequest.by || 'The client'} asked to cancel on {dayText(preview.cancelRequest.requestedAt)}
                {preview.cancelRequest.effective === 'today' ? ', effective that day.' : ', at the end of the paid period.'} The choices below start from that request.
              </Notice>
            )}

            {!unpaidYet && (
              <div style={{ marginTop: 16, marginBottom: 16 }}>
                <label htmlFor={fieldId('noticeOn')}>The client gave notice on</label>
                <input
                  id={fieldId('noticeOn')}
                  type="date"
                  value={noticeDraft}
                  min={signedDay || undefined}
                  max={maxNoticeDay || undefined}
                  onChange={(ev) => changeNotice(ev.target.value)}
                  style={{ maxWidth: 200 }}
                  aria-invalid={shown.noticeOn ? 'true' : undefined}
                  aria-describedby={`${fieldId('noticeOn')}-hint${shown.noticeOn ? ` ${fieldId('noticeOn')}-err` : ''}`}
                  disabled={busy}
                />
                <div id={`${fieldId('noticeOn')}-hint`} className="cd-hint">
                  {noticeHint}
                </div>
                <FieldError id={`${fieldId('noticeOn')}-err`}>{shown.noticeOn}</FieldError>
                {reloading && (
                  <p className="cd-quiet" role="status" style={{ margin: '4px 0 0' }}>
                    Updating the amounts…
                  </p>
                )}
              </div>
            )}

            {(enforcedOpen || forced.statutory) && (
              <div style={{ marginBottom: 16 }}>
                <Notice tone={showStat ? 'err' : 'info'}>
                  <strong>{st.label || 'A legal cancellation window'}</strong>
                  {`: the client’s notice on ${noticeDay} fell inside it`}
                  {st.endsAt ? ` (the window ${new Date(st.endsAt).getTime() > Date.now() ? 'is open until' : 'closed on'} ${dayText(st.endsAt)})` : ''}. The law gives the client a refund of every payment when the service ends now.
                  {showStat ? ' To do anything else, record why.' : ''}
                </Notice>
                {showStat && (
                  <>
                    <label htmlFor={fieldId('statutoryOverride.note')}>Why the full refund does not apply (kept on the record)</label>
                    <textarea
                      id={fieldId('statutoryOverride.note')}
                      rows={2}
                      maxLength={NOTE_MAX}
                      value={statNote}
                      onChange={(ev) => setStatNote(ev.target.value)}
                      aria-invalid={shown['statutoryOverride.note'] ? 'true' : undefined}
                      aria-describedby={shown['statutoryOverride.note'] ? `${fieldId('statutoryOverride.note')}-err` : undefined}
                      disabled={busy}
                    />
                    <FieldError id={`${fieldId('statutoryOverride.note')}-err`}>{shown['statutoryOverride.note']}</FieldError>
                  </>
                )}
              </div>
            )}

            {(preview.warnings || []).filter(Boolean).map((w) => (
              <div key={w} style={{ marginBottom: 12 }}>
                <Notice tone="warn">{sentence(w)}</Notice>
              </div>
            ))}
            {lateStartUnconfirmed && d.actions && d.actions.monitoring_live && (
              <p className="cd-quiet" style={{ marginTop: 0 }}>
                To record the start date, close this dialog and choose {finishing ? 'Record when monitoring started' : 'Mark monitoring live'} in the More menu.
              </p>
            )}

            <fieldset className="cd-fieldset" style={{ marginTop: 16 }}>
              <legend>Who asked to cancel?</legend>
              <div className="cd-choices is-row">
                <Choice name={`${base}-who`} value="customer" checked={initiatedBy === 'customer'} onChange={chooseInitiator} title="The client" disabled={busy}>
                  They asked us to stop the service.
                </Choice>
                <Choice name={`${base}-who`} value="company" checked={initiatedBy === 'company'} onChange={chooseInitiator} title="We are ending it" disabled={busy}>
                  The company stops the service, for example after missed payments.
                </Choice>
              </div>
            </fieldset>

            {!unpaidYet && (
              <fieldset className="cd-fieldset">
                <legend>When does it end?</legend>
                <div className="cd-choices is-row">
                  <Choice name={`${base}-when`} value="now" checked={when === 'now'} onChange={chooseWhen} title="Today" disabled={busy}>
                    {finishing ? 'The service has already ended.' : 'Monitoring stops now.'}
                    {laterCents > 0 ? ' Unpaid invoices for service after the notice are voided.' : ''}
                    {open.arrearsCents > 0 ? ` The overdue ${dollars(open.arrearsCents)} stays due unless you void it below.` : ''}
                  </Choice>
                  <Choice
                    name={`${base}-when`}
                    value="period_end"
                    checked={when === 'period_end'}
                    onChange={chooseWhen}
                    title={`${open.cents > 0 ? 'At the end of the current period (unpaid)' : 'At the end of the paid period'}${periodEnd ? `, ${periodEnd}` : ''}`}
                    disabled={busy || !preview.canSchedule || restart}
                  >
                    {!preview.canSchedule
                      ? finishing
                        ? 'Not possible: the service has already ended.'
                        : 'Not possible: there is no paid period to run out.'
                      : restart
                        ? 'Not with a new agreement: starting again ends this one today.'
                        : open.arrearsCents > 0
                          ? `Monitoring continues until then. ${dollars(open.arrearsCents)} is unpaid, and Stripe keeps retrying it until then${open.nextAttemptAt ? ` (next try ${dayText(open.nextAttemptAt)})` : ''}.`
                          : 'Monitoring continues until then. Nothing more is charged.'}
                  </Choice>
                </div>
              </fieldset>
            )}

            {!unpaidYet && open.count > 0 && (
              <fieldset className="cd-fieldset">
                <legend>Unpaid invoices</legend>
                <ul className="cd-lines" style={{ margin: 0, paddingLeft: 18, fontSize: 13 }}>
                  {open.invoices.map((x) => (
                    <li key={x.invoiceId}>
                      <span className="cd-amount">{dollars(x.cents)}</span>
                      {x.number ? `, invoice ${x.number}` : ''}
                      {x.periodStart ? `, for service from ${dayText(x.periodStart)}${x.periodEnd ? ` to ${dayText(x.periodEnd)}` : ''}` : ''}.{' '}
                      {x.arrears
                        ? 'Its period began before the notice, so it is owed: it stays due unless you void it.'
                        : 'Its period begins after the notice, so it is voided.'}
                    </li>
                  ))}
                </ul>
                {open.arrearsCents > 0 && (
                  <label className="cd-check">
                    <input type="checkbox" checked={voidArrears} onChange={(ev) => setVoidArrears(ev.target.checked)} disabled={busy} />
                    <span className="cd-check-text">
                      Also void the overdue {dollars(open.arrearsCents)}
                      <span className="cd-hint">
                        Voiding writes it off, and it is logged.{' '}
                        {when === 'period_end'
                          ? `Left unticked, it stays due and Stripe keeps retrying it until ${periodEnd || 'the end of the period'}.`
                          : 'Left unticked, it stays due: Stripe stops retrying once the service ends, so collect it another way.'}
                      </span>
                    </span>
                  </label>
                )}
              </fieldset>
            )}

            {!unpaidYet && (
              <fieldset className="cd-fieldset">
                <legend>Refund</legend>
                {noRefundRows && (
                  <p className="cd-quiet" style={{ marginTop: 0 }}>
                    {other.count > 0 ? 'No monthly payment was made, so only the one-off charges below can be refunded.' : 'Nothing was paid, so there is nothing to refund.'}
                  </p>
                )}
                {already.cents > 0 && (
                  <div style={{ marginBottom: 8 }}>
                    <Notice tone="info">
                      This cancellation already refunded {dollars(already.cents)}
                      {floorKind ? ` (${REFUND_LABELS[floorKind]})` : ''}. Nothing is refunded twice: each amount below is the total, and only what is left is refunded now.
                    </Notice>
                  </div>
                )}
                {after.cents > 0 && (
                  <div style={{ marginBottom: 8 }}>
                    <Notice tone="info">
                      {dollars(after.cents)} was charged after the client’s notice on {noticeDay}
                      {invoiceNames(after.payments) ? ` (${invoiceNames(after.payments)})` : ''}. It is refunded in full whatever you choose.
                    </Notice>
                  </div>
                )}
                {!noRefundRows && (
                <div className="cd-choices">
                  {refundRows.map((row) => {
                    const belowAlready = Boolean(floorKind) && RANK[row.key] < RANK[floorKind];
                    const off = busy || (when === 'period_end' && row.key !== 'none') || (row.key !== 'none' && !row.cents) || belowAlready;
                    return (
                      <RefundChoice
                        key={row.key}
                        name={`${base}-refund`}
                        value={row.key}
                        checked={refund === row.key}
                        onChange={setRefund}
                        disabled={off}
                        title={row.title}
                        amount={dollars(row.cents)}
                        tag={row.key === minRefund && minRefund !== 'none' ? 'Least the agreement allows' : row.key === recRefund ? 'Suggested' : ''}
                        tagTone={row.key === minRefund && minRefund !== 'none' ? 'warn' : 'info'}
                      >
                        {when === 'period_end' && row.key !== 'none'
                          ? 'Nothing is refunded when the service runs to the end of the current period.'
                          : belowAlready
                            ? 'Less than this cancellation already refunded.'
                            : row.text}
                      </RefundChoice>
                    );
                  })}
                </div>
                )}
                {late.cents > 0 && (
                  <p className="cd-quiet" style={{ marginBottom: 0 }}>
                    {dollars(late.cents)} for service before the notice was paid after it{invoiceNames(late.payments) ? ` (${invoiceNames(late.payments)})` : ''}. It was owed, so it is not refunded
                    automatically.
                  </p>
                )}
                {other.count > 0 && (
                  <label className="cd-check" style={{ marginTop: 12 }}>
                    <input type="checkbox" checked={includeOther} onChange={(ev) => setIncludeOther(ev.target.checked)} disabled={busy} />
                    <span className="cd-check-text">
                      Also refund the one-off {other.count === 1 ? 'charge' : 'charges'} ({dollars(other.cents)})
                      <span className="cd-hint">
                        {invoiceNames(other.payments) ? `${sentence(invoiceNames(other.payments)).replace(/^\w/, (m) => m.toUpperCase())} ` : ''}
                        {other.count === 1 ? 'It is not a monthly monitoring payment' : 'They are not monthly monitoring payments'} (for example a false-alarm fee), so the refunds above leave{' '}
                        {other.count === 1 ? 'it' : 'them'} out.
                      </span>
                    </span>
                  </label>
                )}
              </fieldset>
            )}

            {showLess && (
              <div style={{ marginBottom: 16 }}>
                {check.belowMinimum || forced.less ? (
                  <Notice tone="err">
                    The agreement gives at least {REFUND_LABELS[check.min.refund]} here ({check.min.reason.charAt(0).toLowerCase() + check.min.reason.slice(1)}). To give less,
                    record how the client agreed.
                  </Notice>
                ) : (
                  <Notice tone="info">The client chose to stop before the end of the month they paid for. This is recorded; a note is optional.</Notice>
                )}
                <label htmlFor={fieldId('customerAgreedToLess.note')}>
                  {check.belowMinimum || forced.less ? 'How the client agreed to less (kept on the record)' : 'Note (optional)'}
                </label>
                <textarea
                  id={fieldId('customerAgreedToLess.note')}
                  rows={2}
                  maxLength={NOTE_MAX}
                  value={lessNote}
                  onChange={(ev) => setLessNote(ev.target.value)}
                  placeholder="e.g. Agreed by phone on Dec 17 with Jane Example"
                  aria-invalid={shown['customerAgreedToLess.note'] ? 'true' : undefined}
                  aria-describedby={shown['customerAgreedToLess.note'] ? `${fieldId('customerAgreedToLess.note')}-err` : undefined}
                  disabled={busy}
                />
                <FieldError id={`${fieldId('customerAgreedToLess.note')}-err`}>{shown['customerAgreedToLess.note']}</FieldError>
              </div>
            )}

            <label htmlFor={fieldId('reason')}>Reason for cancelling (staff only, never sent to the client)</label>
            <textarea
              id={fieldId('reason')}
              rows={2}
              maxLength={REASON_MAX}
              value={reason}
              onChange={(ev) => setReason(ev.target.value)}
              placeholder="e.g. Moving out of the province; asked by phone"
              aria-invalid={shown.reason ? 'true' : undefined}
              aria-describedby={shown.reason ? `${fieldId('reason')}-err` : undefined}
              disabled={busy}
            />
            <FieldError id={`${fieldId('reason')}-err`}>{shown.reason}</FieldError>

            {c.isCurrent !== false && !finishing && (
              <label className="cd-check" style={{ marginTop: 16 }}>
                <input
                  type="checkbox"
                  checked={restart}
                  onChange={(ev) => {
                    setRestart(ev.target.checked);
                    if (ev.target.checked) chooseWhen('now');
                  }}
                  disabled={busy}
                />
                <span className="cd-check-text">
                  Prepare a new agreement right after
                  <span className="cd-hint">
                    For a change of plan or details. A new draft is made for the same household, with the same account number and setup. If you change the signers in
                    it, the copied contacts, codes and saved card are not kept.
                  </span>
                </span>
              </label>
            )}

            <div className="cd-summary" style={{ marginTop: 16 }} aria-live="polite">
              <div className="cd-summary-title">What happens</div>
              <ul>
                {unpaidYet ? (
                  <li>The agreement closes now. The payment page stops working and nothing is charged.</li>
                ) : when === 'period_end' ? (
                  <li>
                    Monitoring continues until {periodEnd || 'the end of the paid period'}, then stops.
                    {voidedCents > 0 ? ` Unpaid invoices for ${dollars(voidedCents)} are voided now.` : ''}
                    {keptCents > 0 ? ` ${dollars(keptCents)} is still unpaid; Stripe keeps retrying it until then.` : ' Nothing more is charged.'}
                  </li>
                ) : (
                  <li>
                    {finishing ? 'The service has already ended.' : 'Monitoring stops today.'}
                    {voidedCents > 0 ? ` Unpaid invoices for ${dollars(voidedCents)} are voided.` : ''}
                    {keptCents > 0 ? ` The overdue ${dollars(keptCents)} stays due.` : ''}
                  </li>
                )}
                {!unpaidYet && (
                  <li>
                    {refundSummary({
                      kind: when === 'period_end' ? 'none' : refund,
                      kindCents,
                      afterCents: after.cents,
                      otherCents: includeOther ? other.cents : 0,
                      alreadyCents: already.cents,
                      card,
                    })}
                  </li>
                )}
                {emailLine ? (
                  emailReady ? (
                    <li>The client gets one email confirming the cancellation.</li>
                  ) : (
                    <li>No email can be sent now: email sending is not set up yet. Tell the client yourself, then send the confirmation once it is set up.</li>
                  )
                ) : null}
                {restart && <li>A new draft agreement opens for the same household. Send it from there.</li>}
              </ul>
            </div>

            <label htmlFor={fieldId('confirm')}>
              Type <span className="kbd">CANCEL</span> to confirm
            </label>
            <input
              id={fieldId('confirm')}
              className="cd-confirm-input"
              value={confirm}
              onChange={(ev) => setConfirm(ev.target.value)}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={shown.confirm ? 'true' : undefined}
              aria-describedby={shown.confirm ? `${fieldId('confirm')}-err` : undefined}
              disabled={busy}
            />
            <FieldError id={`${fieldId('confirm')}-err`}>{shown.confirm}</FieldError>
            {error && (
              <div style={{ marginTop: 16 }}>
                <Notice tone="err">{error}</Notice>
              </div>
            )}
          </>
        )}
      </div>
      <div className="cd-dialog-foot">
        <button type="button" className="secondary" onClick={onClose} disabled={busy}>
          {unpaidYet ? 'Keep the agreement' : 'Keep the service'}
        </button>
        <button type="submit" className="danger" disabled={busy || !preview || reloading}>
          {busy ? 'Working…' : unpaidYet ? 'Close out' : finishing ? 'Finish cancellation' : restart ? 'Cancel and start again' : 'Cancel the service'}
        </button>
      </div>
    </Dialog>
  );
}
