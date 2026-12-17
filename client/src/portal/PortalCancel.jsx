import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import Icon from './icons.jsx';
import { papi } from './portalApi.js';
import { errField, errText, useBrand, usePortalAuth, usePortalTitle } from './portalAuth.jsx';
import { useContract } from './PortalData.jsx';
import { dateLong, telHref } from './format.js';
import { Card, Field, KeepTogether, Notice, PageHeader, PasswordInput, Spinner, describedBy } from './ui.jsx';
import { CallUsLink, ContractGate } from './parts.jsx';

// /portal/help/cancel — "Cancel my service" (§3.5): choose when the service
// ends (the end of the month already paid for, or today), read what happens
// next, confirm with the password, then a confirmation. POST
// …/contracts/:id/cancel {effective, password}; the server schedules Stripe
// at once, emails everyone on the agreement and tells our team.

const RETENTION_DAYS = 30; // SECRET_RETENTION_DAYS (§4.7), the number the agreement prints
const REFUND_DAYS = 15;

export default function PortalCancel() {
  usePortalTitle('Cancel my service');
  const { link } = useContract();
  return (
    <>
      <PageHeader
        eyebrow={
          <Link to={link('/portal/help')} className="pt-back">
            <Icon name="chevronLeft" size={16} />
            <span>Help</span>
          </Link>
        }
        title="Cancel my service"
        subtitle="Choose when your monitoring ends. Nothing changes until you confirm."
      />
      <ContractGate loadingLines={5}>{(c) => <CancelFlow c={c} />}</ContractGate>
    </>
  );
}

/** The sentence about money for an end date (pure). */
export function refundSentence(effective, policy, c) {
  const paidOnce = Boolean(c && c.billing && c.billing.paidCount > 0);
  if (!paidOnce && c && c.status === 'awaiting_payment') return 'You have not paid anything yet, so nothing is charged.';
  if (effective === 'period_end') return 'You are not charged again.';
  if (policy === 'unused_days') return `Unused days you paid for are refunded to your card within ${REFUND_DAYS} days. You are not charged again.`;
  return 'The month you already paid for is not refunded, and you are not charged again.';
}

function CancelFlow({ c }) {
  const { me } = usePortalAuth();
  const brand = useBrand();
  const { link, reload } = useContract();
  const tz = me && me.timezone;
  const cs = c.cancelService || {};
  const options = Array.isArray(cs.options) ? cs.options : [];
  const [step, setStep] = useState('choose');
  const [effective, setEffective] = useState(options.length === 1 ? options[0] : '');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState({ field: '', text: '' });
  const [result, setResult] = useState(null);
  const headRef = useRef(null);
  const pwRef = useRef(null);
  const shownStep = useRef(step);

  useEffect(() => {
    // When the step changes, start at its heading (keyboard and screen reader
    // users); on arrival the page itself has focus.
    if (shownStep.current === step) return;
    shownStep.current = step;
    if (headRef.current) headRef.current.focus({ preventScroll: false });
  }, [step]);

  // Done: the confirmation stays even after the agreement data changes.
  if (result) return <Done c={c} result={result} />;

  if (cs.request || cs.scheduledEndAt) {
    const endsAt = (cs.request && cs.request.effectiveAt) || cs.scheduledEndAt;
    return (
      <Card>
        <div className="pt-success is-neutral">
          <span className="pt-success-icon" aria-hidden="true">
            <Icon name="calendar" size={28} />
          </span>
          <div>
            <h2 className="pt-success-title">Your cancellation is already on its way</h2>
            <p>
              {cs.request && cs.request.requestedAt ? `You asked to cancel on ${dateLong(cs.request.requestedAt, tz)}. ` : ''}
              {endsAt ? `Your service ends on ${dateLong(endsAt, tz)}.` : 'Our team is finishing it now.'} Changed your mind? Call us{brand.phone && <> at <span className="pt-nowrap">{brand.phone}</span></>}.
            </p>
          </div>
        </div>
        <div className="pt-form-actions">
          <Link to={link('/portal')} className="pt-btn pt-btn-secondary">
            Back to overview
          </Link>
        </div>
      </Card>
    );
  }

  if (!cs.available) {
    const why =
      c.status === 'canceled'
        ? 'This agreement has already ended, so there is nothing to cancel.'
        : c.status === 'sent'
          ? 'This agreement is not signed yet, so there is nothing to cancel. If you do not want it, you can simply not sign it, or call us.'
          : 'This agreement cannot be cancelled online. Please call us and we will help.';
    return (
      <Notice tone="neutral" title="Nothing to cancel online" actions={<CallUsLink />}>
        <p>{why}</p>
      </Notice>
    );
  }

  const policy = cs.policy || 'end_of_month';
  const periodEnd = cs.periodEndAt ? dateLong(cs.periodEndAt, tz) : '';
  const choices = [
    options.includes('period_end') && {
      value: 'period_end',
      title: periodEnd ? `At the end of the month you paid for: ${periodEnd}` : 'At the end of the month you paid for',
      text: `${c.monitoringStartedAt ? 'Your home stays monitored until then. ' : ''}${refundSentence('period_end', policy, c)}`,
    },
    options.includes('today') && {
      value: 'today',
      title: 'Today',
      text: `${c.monitoringStartedAt ? 'Monitoring stops today.' : 'Your agreement ends today.'} ${refundSentence('today', policy, c)}`,
    },
  ].filter(Boolean);

  async function confirm(ev) {
    ev.preventDefault();
    if (!password) {
      setError({ field: 'password', text: 'Enter your password.' });
      if (pwRef.current) pwRef.current.focus();
      return;
    }
    setBusy(true);
    setError({ field: '', text: '' });
    try {
      const r = await papi.post(`/api/portal/contracts/${encodeURIComponent(c.id)}/cancel`, { effective, password });
      setPassword('');
      // Keep the agreement as it was before: the reload below shows it cancelled,
      // and the confirmation is worded from what it was (paid? monitored?).
      setResult({ ...r, effective: (r && r.cancelRequest && r.cancelRequest.effective) || effective, before: c });
      reload();
    } catch (err) {
      setPassword('');
      const code = err.message;
      if (code === 'wrong_password' || errField(err) === 'password') {
        setError({ field: 'password', text: errText(err) });
        if (pwRef.current) pwRef.current.focus();
      } else if (code === 'not_configured') {
        setError({ field: '', text: `Cancelling online is not available right now. Please call us${brand.phone ? ` at ${brand.phone}` : ''} to cancel.` });
      } else {
        setError({ field: '', text: errText(err, 'Your request could not be sent. Please try again, or call us.') });
      }
    }
    setBusy(false);
  }

  if (step === 'confirm') {
    const chosen = choices.find((x) => x.value === effective) || choices[0];
    const pwError = error.field === 'password' ? error.text : '';
    return (
      <form className="pt-stack" onSubmit={confirm} noValidate>
        <Card>
          <p className="pt-steps-count">Step 2 of 2</p>
          <h2 className="pt-h2" tabIndex={-1} ref={headRef}>
            Confirm your cancellation
          </h2>
          <dl className="pt-facts pt-facts-boxed">
            <div>
              <dt>Agreement</dt>
              <dd>{c.number}</dd>
            </div>
            <div>
              <dt>Your service ends</dt>
              <dd>{effective === 'today' ? 'Today' : periodEnd || 'At the end of the month you paid for'}</dd>
            </div>
            <div>
              <dt>Payments</dt>
              <dd>{refundSentence(effective, policy, c)}</dd>
            </div>
          </dl>
          <p className="pt-muted">
            {!c.monitoringStartedAt
              ? chosen && chosen.value === 'today'
                ? 'Once you confirm, your agreement ends today.'
                : 'Until then, nothing changes.'
              : chosen && chosen.value === 'today'
                ? 'Once you confirm, the monitoring centre stops watching your home today.'
                : 'Until then, nothing changes: the monitoring centre keeps watching your home.'}
          </p>
          <Field
            id="pt-cancel-password"
            className="pt-form-narrow"
            label="Enter your password to confirm"
            hint="This keeps anyone else from cancelling your service."
            error={pwError}
          >
            <PasswordInput
              id="pt-cancel-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              invalid={Boolean(pwError)}
              describedById={describedBy('pt-cancel-password', { hint: true, error: Boolean(pwError) })}
              inputRef={pwRef}
              disabled={busy}
            />
          </Field>
          {error.text && !error.field && (
            <p className="pt-inline-error" role="alert">
              <Icon name="alert" size={16} />
              <span>
                <KeepTogether text={error.text} />
              </span>
            </p>
          )}
          <div className="pt-form-actions pt-form-actions-split">
            <button type="button" className="pt-btn pt-btn-secondary" onClick={() => setStep('choose')} disabled={busy}>
              <Icon name="chevronLeft" size={18} />
              <span>Back</span>
            </button>
            <button type="submit" className="pt-btn pt-btn-danger" disabled={busy}>
              {busy ? <Spinner /> : null}
              <span>{busy ? 'Cancelling…' : 'Cancel my service'}</span>
            </button>
          </div>
        </Card>
      </form>
    );
  }

  return (
    <div className="pt-stack">
      <Card>
        <p className="pt-steps-count">Step 1 of 2</p>
        <h2 className="pt-h2" tabIndex={-1} ref={headRef} id="pt-cancel-when">
          When should your service end?
        </h2>
        <div className="pt-choice-list" role="radiogroup" aria-labelledby="pt-cancel-when">
          {choices.map((x) => (
            <label key={x.value} className={`pt-choice pt-choice-wide${effective === x.value ? ' is-checked' : ''}`}>
              <input type="radio" name="pt-cancel-effective" value={x.value} checked={effective === x.value} onChange={() => setEffective(x.value)} />
              <span className="pt-choice-text">
                <span className="pt-choice-label">{x.title}</span>
                <span className="pt-choice-hint">{x.text}</span>
              </span>
            </label>
          ))}
        </div>
        {options.length === 1 && options[0] === 'today' && c.status !== 'awaiting_payment' && <p className="pt-hint">Your agreement has no monthly payment running, so it can only end today.</p>}
      </Card>

      <Card title="What happens next" icon="info">
        <ol className="pt-next-list">
          <li>We email you and everyone on the agreement to confirm your request.</li>
          <li>Our team finishes the cancellation and emails you when it is done{policy === 'unused_days' ? ', with any refund' : ''}.</li>
          <li>
            {c.monitoringStartedAt
              ? 'Monitoring stops on the date you choose. Until then, the monitoring centre keeps watching your home.'
              : 'Your agreement ends on the date you choose. Your monitoring has not started yet.'}
          </li>
          <li>Any emergency contacts and codes you saved are deleted {RETENTION_DAYS} days after your service ends. Your agreement, receipts and documents stay in this portal.</li>
          <li>
            Changed your mind before the end date? Call us{brand.phone ? (
              <>
                {' '}
                at <a href={telHref(brand.phoneDigits || brand.phone)}>{brand.phone}</a>
              </>
            ) : null}
            . You can also start again later with a new agreement.
          </li>
        </ol>
      </Card>

      <div className="pt-form-actions pt-form-actions-split">
        <Link to={link('/portal/help')} className="pt-btn pt-btn-secondary">
          Keep my service
        </Link>
        <button
          type="button"
          className="pt-btn pt-btn-primary"
          onClick={() => {
            setError({ field: '', text: '' });
            setStep('confirm');
          }}
          disabled={!effective}
          aria-describedby={!effective ? 'pt-cancel-choose-first' : undefined}
        >
          <span>Continue</span>
          <Icon name="arrowRight" size={18} />
        </button>
      </div>
      {!effective && (
        <p className="pt-hint pt-text-right" id="pt-cancel-choose-first">
          Choose when your service should end to continue.
        </p>
      )}
    </div>
  );
}

function Done({ c, result }) {
  const { me } = usePortalAuth();
  const brand = useBrand();
  const { link } = useContract();
  const tz = me && me.timezone;
  const ref = useRef(null);
  useEffect(() => {
    if (ref.current) ref.current.focus();
  }, []);
  const was = (result && result.before) || c;
  const req = (result && result.cancelRequest) || {};
  const today = result.effective === 'today';
  const policy = (result && result.refundRule) || (was.cancelService && was.cancelService.policy) || 'end_of_month';
  return (
    <Card>
      <div className="pt-success" role="status">
        <span className="pt-success-icon" aria-hidden="true">
          <Icon name="checkCircle" size={28} />
        </span>
        <div>
          <h2 className="pt-success-title" tabIndex={-1} ref={ref}>
            {result.alreadyRequested ? 'Your cancellation was already requested' : 'Your cancellation request is in'}
          </h2>
          <p>{today ? (was.monitoringStartedAt ? 'Monitoring stops today.' : 'Your agreement ends today.') : `Your service ends on ${dateLong(req.effectiveAt, tz) || 'the last day of the month you paid for'}.${was.monitoringStartedAt ? ' Your home stays monitored until then.' : ''}`}</p>
          <p>{refundSentence(result.effective, policy, was)}</p>
          <p>We emailed you a confirmation. Our team finishes the cancellation and emails you when it is done.</p>
        </div>
      </div>
      <div className="pt-form-actions">
        <Link to={link('/portal')} className="pt-btn pt-btn-primary">
          Back to overview
        </Link>
        {brand.phone && (
          <a className="pt-btn pt-btn-ghost" href={telHref(brand.phoneDigits || brand.phone)}>
            <Icon name="phone" size={18} />
            <span>
              {today ? 'Questions? Call' : 'Changed your mind? Call'} <span className="pt-nowrap">{brand.phone}</span>
            </span>
          </a>
        )}
      </div>
    </Card>
  );
}
