import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import Icon from './icons.jsx';
import { papi } from './portalApi.js';
import { errField, errText, useBrand, usePortalAuth, usePortalTitle } from './portalAuth.jsx';
import { useContract } from './PortalData.jsx';
import { dateLong, money, sentence, telHref } from './format.js';
import { Card, Field, KeepTogether, Notice, PageHeader, PasswordInput, Spinner, describedBy, updateThenFocus } from './ui.jsx';
import { CallUsLink, ContractGate } from './parts.jsx';

// /portal/help/cancel — "Cancel my service" (§3.5): choose when the service
// ends (the end of the month already paid for, or today), read what happens
// next, confirm with the password, then a confirmation. POST
// …/contracts/:id/cancel {effective, password}; the server schedules Stripe
// at once, emails everyone on the agreement and tells our team.
// What each date does with the money is the server's (cancelService.terms:
// refundText and chargeText, the same words as the cancel_requested email):
// a refund of every payment inside a legal cancellation period (then only
// today), an overdue payment that stays due, nothing paid yet. The page
// never words a refund from the policy alone.

const RETENTION_DAYS = 30; // SECRET_RETENTION_DAYS (§4.7), the number the agreement prints
const REFUND_DAYS = 15;
// The refund rules that mean money goes back once our team finishes.
const REFUND_RULES = ['statutory', 'unused_days'];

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

/**
 * The money sentences for one end date, as the server words them (pure):
 * the refund, then what is still charged. Nothing paid: one sentence.
 * @param {{refundRule?: string, refundText?: string, chargeText?: string}} term
 */
export function moneyText(term) {
  const t = term || {};
  if (t.refundRule === 'nothing_paid') return sentence(t.chargeText || 'You have not paid anything, so nothing is charged or refunded');
  return [sentence(t.refundText), sentence(t.chargeText)].filter(Boolean).join(' ');
}

const refundComing = (term) => Boolean(term && REFUND_RULES.includes(term.refundRule) && Number(term.refundCents) > 0);

function CancelFlow({ c }) {
  const { me } = usePortalAuth();
  const brand = useBrand();
  const { link, reload } = useContract();
  const tz = me && me.timezone;
  const cs = c.cancelService || {};
  const options = Array.isArray(cs.options) ? cs.options : [];
  const terms = cs.terms || {};
  const termOf = (eff) => terms[eff] || {};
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
          ? 'This agreement is not signed yet, so there is nothing to cancel. If you do not want it, you do not have to sign it. Questions? Call us.'
          : 'This agreement cannot be cancelled online. Please call us and we will help.';
    return (
      <Notice tone="neutral" title="Nothing to cancel online" actions={<CallUsLink />}>
        <p>{why}</p>
      </Notice>
    );
  }

  const periodEnd = cs.periodEndAt ? dateLong(cs.periodEndAt, tz) : '';
  const choices = [
    options.includes('period_end') && {
      value: 'period_end',
      title: periodEnd ? `At the end of the month you paid for: ${periodEnd}` : 'At the end of the month you paid for',
      text: `${c.monitoringStartedAt ? 'Your home stays monitored until then. ' : ''}${moneyText(termOf('period_end'))}`,
    },
    options.includes('today') && {
      value: 'today',
      title: 'Today',
      text: `${c.monitoringStartedAt ? 'Monitoring stops today.' : 'Your agreement ends today.'} ${moneyText(termOf('today'))}`,
    },
  ].filter(Boolean);
  const onlyToday = options.length === 1 && options[0] === 'today';
  const onlyTodayWhy = !onlyToday || cs.statutory
    ? ''
    : Number(cs.openCents) > 0
      ? 'A payment is overdue, so your service can only end today.'
      : c.status !== 'awaiting_payment'
        ? 'Your agreement has no monthly payment running, so it can only end today.'
        : '';
  const picked = effective ? termOf(effective) : null;
  const phoneLink = brand.phone ? (
    <>
      {' '}
      at <a href={telHref(brand.phoneDigits || brand.phone)}>{brand.phone}</a>
    </>
  ) : null;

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
      // and the confirmation is worded from what it was (monitored?) and the
      // terms the server recorded.
      setResult({ ...r, effective: (r && r.cancelRequest && r.cancelRequest.effective) || effective, before: c });
      reload();
    } catch (err) {
      const code = err.message;
      let next;
      if (code === 'wrong_password' || errField(err) === 'password') {
        next = { field: 'password', text: errText(err) };
      } else if (code === 'not_configured') {
        next = { field: '', text: `Cancelling online is not available right now. Please call us${brand.phone ? ` at ${brand.phone}` : ''} to cancel.` };
      } else {
        next = { field: '', text: errText(err, 'Your request could not be sent. Please try again, or call us.') };
      }
      // The password is asked again, so focus goes back to it.
      updateThenFocus(() => {
        setPassword('');
        setError(next);
        setBusy(false);
      }, pwRef);
      return;
    }
    setBusy(false);
  }

  if (step === 'confirm') {
    const chosen = choices.find((x) => x.value === effective) || choices[0];
    const term = termOf(chosen ? chosen.value : effective);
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
            {term.refundRule !== 'nothing_paid' && term.refundText && (
              <div>
                <dt>Refund</dt>
                <dd>{sentence(term.refundText)}</dd>
              </div>
            )}
            <div>
              <dt>Payments</dt>
              <dd>{sentence(term.chargeText) || 'You are not charged again.'}</dd>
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
      {cs.statutory && (
        <Notice tone="info" title="You can cancel with a full refund">
          <p>
            You are cancelling within a period the Consumer Protection Act, 2002 gives you, so everything you paid
            {Number(termOf('today').refundCents) > 0 ? ` (${money(termOf('today').refundCents)})` : ''} is refunded within {REFUND_DAYS} days. Cancelling this way ends
            your agreement today.
          </p>
        </Notice>
      )}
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
        {onlyTodayWhy && <p className="pt-hint">{onlyTodayWhy}</p>}
      </Card>

      <Card title="What happens next" icon="info">
        <ol className="pt-next-list">
          <li>We email you and everyone on the agreement to confirm your request.</li>
          <li>
            {effective === 'today'
              ? refundComing(picked)
                ? 'Your agreement ends when you confirm. Our team sends your refund and emails you when it is done.'
                : 'Your agreement ends when you confirm. Our team finishes the paperwork and emails you when it is done.'
              : 'Our team finishes the cancellation and emails you when it is done.'}
          </li>
          <li>
            {c.monitoringStartedAt
              ? effective === 'today'
                ? 'Monitoring stops today, as soon as you confirm.'
                : 'Monitoring stops on the date you choose. Until then, the monitoring centre keeps watching your home.'
              : 'Your agreement ends on the date you choose. Your monitoring has not started yet.'}
          </li>
          <li>Any emergency contacts and codes you saved are deleted {RETENTION_DAYS} days after your service ends. Your agreement, receipts and documents stay in this portal.</li>
          <li>
            {effective === 'today' ? 'Changed your mind? Call us right away' : 'Changed your mind before the end date? Call us'}
            {phoneLink}. You can also start again later with a new agreement.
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
  // Ended now (today, or nothing paid ran on): the agreement is cancelled
  // already; only a refund (or the final email) is left for our team.
  const ended = result.status === 'canceled';
  const term = { refundRule: result.refundRule, refundCents: result.refundCents, refundText: result.refundText, chargeText: result.chargeText };
  const moneyLine = moneyText(term);
  const title = result.alreadyRequested ? 'Your cancellation was already requested' : ended ? 'Your agreement is cancelled' : 'Your cancellation request is in';
  const next = !ended
    ? 'We emailed you a confirmation. Our team finishes the cancellation and emails you when it is done.'
    : refundComing(term)
      ? 'We emailed you a confirmation. Our team sends your refund and emails you when it is done.'
      : 'We emailed you a confirmation. Our team finishes the paperwork and emails you when it is done.';
  return (
    <Card>
      <div className="pt-success" role="status">
        <span className="pt-success-icon" aria-hidden="true">
          <Icon name="checkCircle" size={28} />
        </span>
        <div>
          <h2 className="pt-success-title" tabIndex={-1} ref={ref}>
            {title}
          </h2>
          <p>{today ? (was.monitoringStartedAt ? 'Monitoring stops today.' : 'Your agreement ends today.') : `Your service ends on ${dateLong(req.effectiveAt, tz) || 'the last day of the month you paid for'}.${was.monitoringStartedAt ? ' Your home stays monitored until then.' : ''}`}</p>
          {moneyLine && <p>{moneyLine}</p>}
          <p>{next}</p>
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
