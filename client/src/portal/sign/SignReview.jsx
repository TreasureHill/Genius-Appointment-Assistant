import { useCallback, useEffect, useRef, useState } from 'react';
import Icon from '../icons.jsx';
import { papi, savePdf } from '../portalApi.js';
import { errText, useBrand, usePortalTitle } from '../portalAuth.jsx';
import { fileSize, sentence, telHref } from '../format.js';
import { Card, Dialog, LiveMessage, LoadingCard, Notice, Spinner, updateThenFocus } from '../ui.jsx';
import { forgetSignToken } from './signToken.js';
import { CallLine, SignProblem } from './SignParts.jsx';
import SignOutcome from './SignOutcome.jsx';

// /portal/sign — the review step before signing (§7.2): who is signing, the
// plan(s) with price + HST = total as the server worked them out, when
// monitoring starts, how to cancel, the exact unsigned PDF; then Review and
// sign (DocuSign opens in this window, never in a frame), Something is wrong
// (a message to the company) or Decline (with a confirmation).

const codeOf = (err) => (err && err.data && err.data.error) || (err && err.message) || '';
// Link problems after which the token can do nothing more.
const DEAD = ['invalid_token', 'link_expired', 'link_replaced', 'agreement_changed', 'not_available'];
const MESSAGE_MAX = 1000;

// Who chooses the plan: the first signer picks it in DocuSign and later
// signers see that choice in the agreement, read-only, when they sign. We only
// read the choice once everyone has signed, so this never names the plan.
function plansNote(data, count) {
  if (count < 2) return '';
  if (data.choosesPlan) return 'You choose one of these plans when you sign.';
  const chooser = data.planChooser || null;
  const who = (chooser && String(chooser.firstName || '').trim()) || '';
  if (chooser && chooser.signed) return `${who || 'The first person to sign'} already chose one of these plans. You will see the choice in the agreement when you sign.`;
  if (who) return `${who} chooses one of these plans when they sign. You will see the choice in the agreement when it is your turn.`;
  return 'The first person to sign chooses one of these plans. You will see the choice in the agreement when you sign.';
}

function PlanList({ plans }) {
  return (
    <ul className="pt-sign-plans">
      {plans.map((p) => (
        <li key={p.key} className="pt-sign-plan">
          <div className="pt-sign-plan-head">
            <p className="pt-sign-plan-name">{p.label}</p>
            <p className="pt-sign-plan-total">
              <strong>{p.total}</strong> a month
            </p>
          </div>
          {p.desc && <p className="pt-sign-plan-desc">{sentence(p.desc)}</p>}
          <dl className="pt-price">
            <div>
              <dt>Monthly price</dt>
              <dd>{p.unit}</dd>
            </div>
            <div>
              <dt>{p.taxRate ? `${p.taxLabel || 'Tax'} (${p.taxRate})` : p.taxLabel || 'Tax'}</dt>
              <dd>{p.tax}</dd>
            </div>
            <div className="pt-price-total">
              <dt>Total a month</dt>
              <dd>{p.total}</dd>
            </div>
          </dl>
        </li>
      ))}
    </ul>
  );
}

function CorrectionDialog({ token, company, onClose, onSent }) {
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState({ field: '', text: '' });
  const boxRef = useRef(null);
  const count = message.length;

  async function submit() {
    if (!message.trim()) {
      setError({ field: 'message', text: 'Tell us what is wrong.' });
      if (boxRef.current) boxRef.current.focus();
      return;
    }
    if (count > MESSAGE_MAX) {
      setError({ field: 'message', text: `Keep it under ${MESSAGE_MAX} characters.` });
      if (boxRef.current) boxRef.current.focus();
      return;
    }
    setBusy(true);
    setError({ field: '', text: '' });
    try {
      await papi.post('/api/portal/sign/correction', { token, message: message.trim() });
      onSent();
    } catch (err) {
      const field = codeOf(err) === 'validation_failed' ? 'message' : '';
      // The box is enabled again before focus goes back to it (the text is kept).
      updateThenFocus(() => {
        setError({ field, text: errText(err, 'Your message was not sent. Please try again.') });
        setBusy(false);
      }, boxRef);
    }
  }

  const fieldError = error.field === 'message' ? error.text : '';
  return (
    <Dialog
      title="Something is wrong"
      description={`Tell ${company || 'us'} what needs to change. We will contact you and send you a corrected agreement.`}
      onClose={onClose}
      busy={busy}
      onSubmit={submit}
      initialFocus={boxRef}
      footer={
        <>
          <button type="button" className="pt-btn pt-btn-secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="pt-btn pt-btn-primary" disabled={busy}>
            {busy ? <Spinner /> : <Icon name="send" size={18} />}
            <span>{busy ? 'Sending…' : 'Send message'}</span>
          </button>
        </>
      }
    >
      <div className="pt-field">
        <label className="pt-label" htmlFor="pt-sign-msg">
          What is wrong?
        </label>
        <textarea
          id="pt-sign-msg"
          ref={boxRef}
          className="pt-input pt-textarea"
          value={message}
          onChange={(e) => {
            setMessage(e.target.value);
            if (error.text) setError({ field: '', text: '' });
          }}
          rows={5}
          placeholder="For example: my name is spelled wrong, or the address is not right."
          aria-invalid={fieldError ? true : undefined}
          aria-describedby={`pt-sign-msg-hint${fieldError ? ' pt-sign-msg-error' : ''}`}
          disabled={busy}
        />
        <p className="pt-hint pt-hint-row" id="pt-sign-msg-hint">
          <span>Do not sign until we send you the corrected agreement.</span>
          <span className={count > MESSAGE_MAX - 100 ? 'pt-count is-near' : 'pt-count'}>
            {count} of {MESSAGE_MAX}
          </span>
        </p>
        {fieldError && (
          <p className="pt-field-error" id="pt-sign-msg-error">
            <Icon name="alert" size={16} />
            <span>{fieldError}</span>
          </p>
        )}
      </div>
      {error.text && !fieldError && (
        <p className="pt-inline-error" role="alert">
          <Icon name="alert" size={16} />
          <span>{error.text}</span>
        </p>
      )}
    </Dialog>
  );
}

function DeclineDialog({ token, onClose, onDeclined }) {
  const brand = useBrand();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const cancelRef = useRef(null);

  async function submit() {
    setBusy(true);
    setError('');
    try {
      const r = await papi.post('/api/portal/sign/decline', { token, reason: reason.trim() });
      onDeclined(r && r.state ? r : { state: 'declined' });
    } catch (err) {
      const code = codeOf(err);
      setError(
        code === 'not_configured'
          ? `Declining online is not available right now. Please call ${brand.companyName}${brand.phone ? ` at ${brand.phone}` : ''}.`
          : errText(err, 'The agreement was not declined. Please try again.')
      );
      setBusy(false);
    }
  }

  return (
    <Dialog
      title="Decline this agreement?"
      description="The agreement is cancelled for everyone who was going to sign it. To set up monitoring later, we would send you a new agreement."
      onClose={onClose}
      busy={busy}
      onSubmit={submit}
      initialFocus={cancelRef}
      tone="danger"
      footer={
        <>
          <button type="button" ref={cancelRef} className="pt-btn pt-btn-secondary" onClick={onClose} disabled={busy}>
            Keep the agreement
          </button>
          <button type="submit" className="pt-btn pt-btn-danger" disabled={busy}>
            {busy ? <Spinner /> : <Icon name="close" size={18} />}
            <span>{busy ? 'Declining…' : 'Decline agreement'}</span>
          </button>
        </>
      }
    >
      <div className="pt-field">
        <label className="pt-label" htmlFor="pt-sign-reason">
          Reason<span className="pt-optional"> (optional)</span>
        </label>
        <textarea
          id="pt-sign-reason"
          className="pt-input pt-textarea pt-sign-reason"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          rows={3}
          maxLength={MESSAGE_MAX}
          aria-describedby="pt-sign-reason-hint"
          disabled={busy}
        />
        <p className="pt-hint" id="pt-sign-reason-hint">
          It helps us understand. If only something needs fixing, choose Something is wrong instead.
        </p>
      </div>
      {error && (
        <p className="pt-inline-error" role="alert">
          <Icon name="alert" size={16} />
          <span>{error}</span>
        </p>
      )}
    </Dialog>
  );
}

/**
 * @param {{link: {token: string}}} p
 */
export default function SignReview({ link }) {
  const brand = useBrand();
  const token = link.token;
  const [state, setState] = useState(() => (token ? { phase: 'loading' } : { phase: 'problem', code: 'no_token' }));
  const [signing, setSigning] = useState(false);
  const [signError, setSignError] = useState('');
  const [dialog, setDialog] = useState(''); // 'correction' | 'decline'
  const [corrected, setCorrected] = useState(false);
  // Results said next to the control that asked (aria-live).
  const [live, setLive] = useState({ tone: 'ok', text: '' });
  const [docLive, setDocLive] = useState({ tone: 'ok', text: '' });
  const [downloading, setDownloading] = useState(false);
  const seq = useRef(0);
  const signBtnRef = useRef(null);

  const load = useCallback(async () => {
    if (!token) return;
    const n = (seq.current += 1);
    setState({ phase: 'loading' });
    try {
      const data = await papi.post('/api/portal/sign/review', { token });
      if (n === seq.current) setState({ phase: 'ready', data });
    } catch (err) {
      if (n !== seq.current) return;
      const code = codeOf(err);
      if (code === 'already_signed') {
        // Signed with this link before: say where things stand now.
        try {
          const outcome = await papi.post('/api/portal/sign/return', { token });
          if (n !== seq.current) return;
          if (outcome && ['signed', 'declined', 'not_available'].includes(outcome.state)) forgetSignToken();
          setState({ phase: 'outcome', outcome: outcome && outcome.state && outcome.state !== 'not_finished' ? outcome : { state: 'waiting_for_others' } });
        } catch {
          if (n === seq.current) setState({ phase: 'outcome', outcome: { state: 'waiting_for_others' } });
        }
        return;
      }
      if (DEAD.includes(code)) forgetSignToken();
      setState({ phase: 'problem', error: err });
    }
  }, [token]);

  useEffect(() => {
    load();
  }, [load]);

  const data = state.phase === 'ready' ? state.data : null;
  usePortalTitle(data ? `Review agreement ${data.contract.number}` : 'Review and sign');

  // The page heading takes focus once the agreement is in (or a problem shows).
  useEffect(() => {
    if (state.phase === 'ready' || state.phase === 'problem') {
      const h = document.getElementById('pt-sign-title');
      if (h) h.focus({ preventScroll: true });
    }
  }, [state.phase]);

  if (state.phase === 'loading') return <LoadingCard lines={6} label="Loading your agreement" tall />;
  if (state.phase === 'problem') return <SignProblem error={state.error} code={state.code} onRetry={load} />;
  if (state.phase === 'outcome') return <SignOutcome outcome={state.outcome} />;
  if (!data) return null;

  const plans = Array.isArray(data.plans) ? data.plans : [];
  const turn = data.turn || { yours: true, waitingFor: '' };
  const yours = turn.yours !== false;
  const waitingFor = String(turn.waitingFor || '').trim();
  const doc = data.document || {};
  const company = (data.company && data.company.name) || brand.companyName;
  const phone = (data.company && data.company.phone) || brand.phone;

  async function sign() {
    if (!yours || signing) return;
    setSigning(true);
    setSignError('');
    try {
      const r = await papi.post('/api/portal/sign/view', { token });
      if (r && typeof r.url === 'string' && /^https:\/\//i.test(r.url)) {
        // DocuSign's page refuses frames: it opens in this window and comes
        // back to /portal/sign/done. The button stays busy until it leaves.
        window.location.assign(r.url);
        return;
      }
      setSignError('Signing is not available right now. Please try again later.');
    } catch (err) {
      const code = codeOf(err);
      if (code === 'waiting') {
        setState((s) => (s.phase === 'ready' ? { ...s, data: { ...s.data, turn: { yours: false, waitingFor: (err.data && err.data.waitingFor) || '' } } } : s));
        setLive({ tone: 'warn', text: errText(err, 'It is not your turn to sign yet.') });
      } else if (code === 'already_signed' || DEAD.includes(code)) {
        load();
      } else {
        setSignError(code === 'not_configured' ? 'Signing is not available right now. Please try again later.' : errText(err, 'DocuSign could not be opened. Please try again.'));
      }
    }
    // Still on this page: the button is enabled again and gets the focus
    // back (while busy it was disabled, which drops the focus to the page).
    updateThenFocus(() => setSigning(false), signBtnRef);
  }

  async function download() {
    setDownloading(true);
    setDocLive({ tone: 'ok', text: '' });
    try {
      await savePdf('/api/portal/sign/document', { method: 'POST', body: { token }, fallbackName: doc.filename || 'agreement.pdf' });
      setDocLive({ tone: 'ok', text: 'The agreement was downloaded.' });
    } catch (err) {
      const code = codeOf(err);
      if (DEAD.includes(code)) {
        load();
      } else {
        setDocLive({ tone: 'danger', text: errText(err, 'The agreement could not be downloaded. Please try again.') });
      }
    }
    setDownloading(false);
  }

  return (
    <div className="pt-sign">
      <header className="pt-sign-head">
        <p className="pt-eyebrow">Agreement {data.contract.number}</p>
        <h1 className="pt-h1" id="pt-sign-title" tabIndex={-1}>
          Review your agreement
        </h1>
        {data.contract.property && <p className="pt-lead">{data.contract.property}</p>}
      </header>

      <div className="pt-sign-who">
        <span className="pt-sign-who-icon" aria-hidden="true">
          <Icon name="user" size={20} />
        </span>
        <p>
          You are signing as <strong>{data.signer.name}</strong>. Not {data.signer.firstName || 'you'}? Do not sign
          {phone ? (
            <>
              . Call us at{' '}
              <a href={telHref(phone)} className="pt-nowrap">
                {phone}
              </a>
            </>
          ) : null}
          .
        </p>
      </div>

      {corrected && (
        <Notice tone="ok" title="Thank you. We received your message">
          <p>We will contact you soon. Please wait for the corrected agreement before you sign.</p>
        </Notice>
      )}
      {!yours && (
        <Notice tone="info" icon="clock" title={waitingFor ? `${waitingFor} signs first` : 'Another person signs first'}>
          <p>We will email you when it is your turn. You can read the agreement now.</p>
        </Notice>
      )}

      <Card title={plans.length > 1 ? 'Plans on this agreement' : 'Your plan'} icon="shield" subtitle={plansNote(data, plans.length)}>
        {plans.length ? <PlanList plans={plans} /> : <p className="pt-muted">The plan is described in the agreement below.</p>}
      </Card>

      <Card title="Before you sign" icon="info">
        <dl className="pt-facts">
          {data.start && (
            <div>
              <dt>Monitoring starts</dt>
              <dd>{sentence(data.start)}</dd>
            </div>
          )}
          {data.cancel && data.cancel.text && (
            <div>
              <dt>If you cancel</dt>
              <dd>{sentence(data.cancel.text)}</dd>
            </div>
          )}
        </dl>
      </Card>

      <Card title="The full agreement" icon="file" subtitle="Please read it before you sign. It is the exact document you sign.">
        {doc.available ? (
          <div className="pt-sign-doc">
            <button type="button" className="pt-btn pt-btn-secondary" onClick={download} disabled={downloading}>
              {downloading ? <Spinner /> : <Icon name="download" size={18} />}
              <span>{downloading ? 'Downloading…' : 'Download PDF'}</span>
            </button>
            <span className="pt-fine">{[doc.filename, doc.size ? fileSize(doc.size) : ''].filter(Boolean).join(' · ')}</span>
          </div>
        ) : (
          <p className="pt-muted">The document is being prepared. You can also read it in DocuSign before you sign.</p>
        )}
        <LiveMessage tone={docLive.tone}>{docLive.text}</LiveMessage>
      </Card>

      <section className="pt-card pt-sign-action" aria-labelledby="pt-sign-action-title">
        <h2 className="pt-h2" id="pt-sign-action-title">
          Ready to sign?
        </h2>
        <p className="pt-muted">You sign with DocuSign, our e-signature service. It opens in this window and brings you back here when you are done.</p>
        <button type="button" ref={signBtnRef} className="pt-btn pt-btn-primary pt-btn-lg pt-sign-go" onClick={sign} disabled={!yours || signing} aria-describedby={!yours ? 'pt-sign-why' : undefined}>
          {signing ? <Spinner /> : <Icon name="pen" size={18} />}
          <span>{signing ? 'Opening DocuSign…' : 'Review and sign'}</span>
        </button>
        {!yours && (
          <p className="pt-hint" id="pt-sign-why">
            You can sign once {waitingFor || 'the other person'} has signed.
          </p>
        )}
        {signError && (
          <p className="pt-inline-error" role="alert">
            <Icon name="alert" size={16} />
            <span>{signError}</span>
          </p>
        )}
        <div className="pt-sign-more">
          <button type="button" className="pt-btn pt-btn-ghost" onClick={() => setDialog('correction')} disabled={signing}>
            <Icon name="message" size={18} />
            <span>Something is wrong</span>
          </button>
          <button type="button" className="pt-btn pt-btn-ghost pt-sign-decline" onClick={() => setDialog('decline')} disabled={signing}>
            <Icon name="close" size={18} />
            <span>Decline</span>
          </button>
        </div>
        <LiveMessage tone={live.tone}>{live.text}</LiveMessage>
      </section>

      <CallLine />

      {dialog === 'correction' && (
        <CorrectionDialog
          token={token}
          company={company}
          onClose={() => setDialog('')}
          onSent={() => {
            setDialog('');
            setCorrected(true);
            setLive({ tone: 'ok', text: 'Your message was sent. Please wait for the corrected agreement before you sign.' });
          }}
        />
      )}
      {dialog === 'decline' && (
        <DeclineDialog
          token={token}
          onClose={() => setDialog('')}
          onDeclined={(outcome) => {
            setDialog('');
            forgetSignToken();
            setState({ phase: 'outcome', outcome });
          }}
        />
      )}
    </div>
  );
}
