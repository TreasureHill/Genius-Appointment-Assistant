import { useEffect, useId, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../../api';
import { dayText, dollars, plural, sentence } from '../fmt.js';
import { staffErr } from './errors.js';
import { Choice, Dialog, FieldError, Icon, Notice } from './parts.jsx';

// Cancel a signed agreement (docs/clients-portal-design.md §3.1–3.4).
// GET /:id/cancel-preview first (what each refund pays, the legal windows,
// the least the server accepts), then the choices: who asked, when it ends,
// the refund. The legal minimums are checked here exactly as the server
// does (statutory.js checkCancelChoice), so the note that lets staff go
// below one appears before the request; a 409 from the server
// (refund_below_agreement / statutory_refund_required) opens the same note.
// Type CANCEL to confirm. The result says what happened to the refund and
// the email. "Prepare a new agreement right after" sends restart: true and
// links to the new draft.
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
  const endedEarly = !belowMinimum && when === 'now' && initiatedBy === 'customer' && preview.policy === 'end_of_month' && refund === 'none' && !nothingPaid;
  return { amounts, nothingPaid, statutoryOpen, statutoryNeedsNote: statutoryOpen && enforced, statutoryWarnOnly: statutoryOpen && !enforced, min, belowMinimum, endedEarly };
}

function refundSentence(kind, cents, card) {
  if (kind === 'none' || !cents) return 'Nothing is refunded.';
  return `${dollars(cents)} is refunded${card ? ` to the ${card}` : ''} (${REFUND_LABELS[kind]}).`;
}

function ResultView({ result, d, onClose }) {
  const refund = result.refund;
  const email = result.email;
  const restart = result.restart;
  const warnings = (result.warnings || []).filter(Boolean);
  const inPerson = d.contract.signingMode === 'in_person';
  return (
    <>
      <div className="cd-dialog-body">
        <div className="cd-result" role="status">
          <div className="cd-result-row is-ok">
            <Icon name="check" />
            <div>
              {result.contract && result.contract.status === 'canceled'
                ? 'The service is cancelled.'
                : result.contract && result.contract.billing && result.contract.billing.cancelAtPeriodEnd
                  ? `The service ends on ${dayText(result.contract.billing.currentPeriodEnd)}. Nothing more is charged.`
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
          {email && !inPerson && (
            <div className={`cd-result-row ${email.ok ? 'is-ok' : 'is-warn'}`}>
              <Icon name="mail" />
              <div>{email.ok ? 'The client was emailed the confirmation.' : `The confirmation email was not sent${email.error ? ` (${String(email.error).replace(/_/g, ' ')})` : ''}.`}</div>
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
        <button type="button" onClick={onClose}>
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
  const [initiatedBy, setInitiatedBy] = useState((preset && preset.initiatedBy) || 'customer');
  const [when, setWhen] = useState('now');
  const [refund, setRefund] = useState('none');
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
  const [tried, setTried] = useState(false);

  async function load(who) {
    setLoadErr('');
    try {
      const p = await api.get(`/api/contracts/${id}/cancel-preview?initiatedBy=${who}`);
      setPreview(p);
      return p;
    } catch (e) {
      setLoadErr(staffErr(e));
      return null;
    }
  }
  useEffect(() => {
    load(initiatedBy).then((p) => {
      if (!p) return;
      const rec = (preset && preset.when ? { when: preset.when, refund: preset.refund || null } : null) || p.recommended || {};
      const canSchedule = p.canSchedule;
      const w = restart || !canSchedule ? 'now' : rec.when === 'period_end' ? 'period_end' : 'now';
      setWhen(w);
      setRefund(w === 'period_end' ? 'none' : rec.refund && RANK[rec.refund] != null ? rec.refund : (p.recommended && p.recommended.refund) || 'none');
    });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const check = useMemo(() => (preview ? legalCheck(preview, { when, refund, initiatedBy }) : null), [preview, when, refund, initiatedBy]);
  const showLess = Boolean(check && (check.belowMinimum || check.endedEarly)) || forced.less;
  const showStat = Boolean(check && check.statutoryOpen) || forced.statutory;
  const unpaidYet = c.status === 'awaiting_payment';
  const finishing = c.status === 'canceled';
  const card = preview && preview.billing && preview.billing.cardLast4 ? `${(preview.billing.cardBrand || 'card').replace(/^\w/, (m) => m.toUpperCase())} ending ${preview.billing.cardLast4}` : '';
  const periodEnd = preview && preview.billing && preview.billing.currentPeriodEnd ? dayText(preview.billing.currentPeriodEnd) : '';

  function chooseInitiator(who) {
    setInitiatedBy(who);
    setFields({});
    setForced({ less: false, statutory: false });
    const rec = preview && preview.byInitiator && preview.byInitiator[who] && preview.byInitiator[who].recommended;
    if (rec) {
      const w = restart || !preview.canSchedule ? 'now' : rec.when;
      setWhen(w);
      setRefund(w === 'period_end' ? 'none' : rec.refund);
    }
  }
  function chooseWhen(w) {
    setWhen(w);
    if (w === 'period_end') {
      setRefund('none');
      setRestart(false);
    }
  }

  const problems = {};
  if (!reason.trim()) problems.reason = 'Enter the reason for cancelling. Staff only, never sent to the client.';
  if (check && check.belowMinimum && !lessNote.trim()) problems['customerAgreedToLess.note'] = 'Write how the client agreed to less than the agreement gives.';
  if (check && check.statutoryNeedsNote && !statNote.trim()) problems['statutoryOverride.note'] = 'Write why the full refund the law requires does not apply.';
  if (confirm.trim() !== 'CANCEL') problems.confirm = 'Type CANCEL in capital letters.';
  const shown = { ...(tried ? problems : {}), ...fields };

  async function submit(e) {
    e.preventDefault();
    setTried(true);
    if (!preview || busy) return;
    if (Object.keys(problems).length) {
      const first = Object.keys(problems)[0];
      const el = document.getElementById(`${base}-${first.replace(/\W/g, '-')}`);
      if (el) el.focus();
      return;
    }
    setBusy(true);
    setError('');
    setFields({});
    const body = { confirm: 'CANCEL', when: restart || unpaidYet ? 'now' : when, refund: when === 'period_end' || unpaidYet ? 'none' : refund, initiatedBy, reason: reason.trim() };
    if (lessNote.trim() && showLess) body.customerAgreedToLess = { note: lessNote.trim() };
    if (statNote.trim() && showStat) body.statutoryOverride = { note: statNote.trim() };
    if (restart) body.restart = true;
    try {
      const r = await api.post(`/api/contracts/${id}/cancel`, body);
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
        <ResultView result={result} d={d} onClose={onClose} />
      </Dialog>
    );
  }

  const fieldId = (k) => `${base}-${k.replace(/\W/g, '-')}`;
  const ud = (preview && preview.unusedDays) || {};
  const refundRows = preview
    ? [
        { key: 'none', title: 'No refund', text: 'The client keeps nothing back.', cents: 0 },
        {
          key: 'unused_days',
          title: 'Unused days',
          text: ud.totalDays ? `${plural(ud.daysLeft || 0, 'day')} of ${ud.totalDays} left in the paid period.` : 'The part of the last payment not used yet.',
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
              <button type="button" className="secondary small" onClick={() => load(initiatedBy)}>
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
                    Monitoring stops now. Open invoices are voided.
                  </Choice>
                  <Choice
                    name={`${base}-when`}
                    value="period_end"
                    checked={when === 'period_end'}
                    onChange={chooseWhen}
                    title={periodEnd ? `At the end of the paid period, ${periodEnd}` : 'At the end of the paid period'}
                    disabled={busy || !preview.canSchedule || restart}
                  >
                    {!preview.canSchedule
                      ? finishing
                        ? 'Not possible: the service has already ended.'
                        : 'Not possible: there is no paid period to run out.'
                      : restart
                        ? 'Not with a new agreement: starting again ends this one today.'
                        : 'Monitoring continues until then. Nothing more is charged.'}
                  </Choice>
                </div>
              </fieldset>
            )}

            {!unpaidYet && (
              <fieldset className="cd-fieldset">
                <legend>Refund</legend>
                {check.nothingPaid && <p className="cd-quiet" style={{ marginTop: 0 }}>Nothing was paid, so there is nothing to refund.</p>}
                <div className="cd-choices">
                  {refundRows.map((row) => {
                    const off = busy || (when === 'period_end' && row.key !== 'none') || (row.key !== 'none' && !row.cents);
                    return (
                      <Choice
                        key={row.key}
                        name={`${base}-refund`}
                        value={row.key}
                        checked={refund === row.key}
                        onChange={setRefund}
                        disabled={off}
                        title={
                          <>
                            <span>{row.title}</span>
                            <span className="cd-amount" style={{ marginLeft: 'auto' }}>
                              {dollars(row.cents)}
                            </span>
                          </>
                        }
                        tag={row.key === minRefund && minRefund !== 'none' ? 'Least the agreement allows' : row.key === recRefund ? 'Suggested' : ''}
                        tagTone={row.key === minRefund && minRefund !== 'none' ? 'warn' : 'info'}
                      >
                        {when === 'period_end' && row.key !== 'none' ? 'Nothing is refunded when the service runs to the end of the paid period.' : row.text}
                      </Choice>
                    );
                  })}
                </div>
              </fieldset>
            )}

            {showStat && (
              <div style={{ marginBottom: 16 }}>
                <Notice tone={check.statutoryWarnOnly ? 'warn' : 'err'}>
                  <strong>{preview.statutory.label || 'A legal cancellation window is open'}</strong>
                  {preview.statutory.endsAt ? ` (until ${dayText(preview.statutory.endsAt)})` : ''}. The law gives the client a refund of every payment when the service ends today.
                  {check.statutoryWarnOnly ? ' This agreement was sent before the new rules, so the app does not enforce it. Check before going ahead.' : ' To do anything else, record why.'}
                </Notice>
                {!check.statutoryWarnOnly && (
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
                  <span className="cd-hint">For a change of plan or details. A new draft is made for the same household, with the same account number and setup.</span>
                </span>
              </label>
            )}

            <div className="cd-summary" style={{ marginTop: 16 }} aria-live="polite">
              <div className="cd-summary-title">What happens</div>
              <ul>
                {unpaidYet ? (
                  <li>The agreement closes now. The payment page stops working and nothing is charged.</li>
                ) : when === 'period_end' ? (
                  <li>Monitoring continues until {periodEnd || 'the end of the paid period'}, then stops. Nothing more is charged.</li>
                ) : (
                  <li>Monitoring stops today{finishing ? '' : ' and open invoices are voided'}.</li>
                )}
                {!unpaidYet && <li>{refundSentence(when === 'period_end' ? 'none' : refund, when === 'period_end' ? 0 : check.amounts[refund], card)}</li>}
                {c.signingMode !== 'in_person' || (c.purchasers || []).some((p) => p.email) ? <li>The client gets one email confirming the cancellation.</li> : null}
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
          Keep the service
        </button>
        <button type="submit" className="danger" disabled={busy || !preview}>
          {busy ? 'Working…' : unpaidYet ? 'Close out' : finishing ? 'Finish cancellation' : restart ? 'Cancel and start again' : 'Cancel the service'}
        </button>
      </div>
    </Dialog>
  );
}
