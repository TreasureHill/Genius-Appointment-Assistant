import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useBlocker, useNavigate } from 'react-router-dom';
import { api } from '../../../api';
import { useAuth } from '../../../auth.jsx';
import MonitoringNav, { MonIcon, UnavailableCard, apiUnavailable } from '../MonitoringNav.jsx';
import { initialOffer } from '../OfferBuilder.jsx';
import { ContractStatusChip } from '../bits.jsx';
import { useDialogFocus } from '../dialog.jsx';
import { clockText, errText, openAfter, pricingFromAlarm, sentence, sentences } from '../fmt.js';
import { STEPS, createBody, emptyForm, newCreateKey, patchBody, problemsByStep, propertyFor, purchasersFor, snapshotOf, stepForField } from './wizardModel.js';
import { ClientStep, ErrorSummary, PlansStep, ReviewStep, SigningStep, Stepper } from './WizardSteps.jsx';
import '../ct-admin.css';
import '../ct-monitoring.css';
import './clients.css';

// New client wizard (docs/clients-portal-design.md §10 Clients, §1.3): an
// agreement for someone without a builder lot. Client → Plans → Signing →
// Review, then Save draft or Create and send; the contract page opens after
// saving.
//
// * One createKey per wizard session: a double click or a retry after a lost
//   answer gets the same contract back (200 replayed), never a second one.
//   Once a draft exists (Save draft, or the agreement preview, which saves
//   first), later saves PATCH that draft and sending is POST /:id/send.
// * 409 possible_duplicate lists the matching agreements (links open in a
//   new tab, so nothing typed here is lost) with "Create anyway"
//   (confirmDuplicate: true).
// * Custom clients sign the new agreement: while it is not published
//   (Settings → Agreement & legal) or DocuSign is not set up, Create and send
//   is disabled with the reason and Save draft is the main button. A send
//   the server refuses after the draft was made shows what was saved and why
//   it was not sent (agreement_not_published included).
// * Leaving with unsaved input asks first (in-app navigation through
//   useBlocker, reload / close through beforeunload).

const STEP_INTRO = {
  client: 'Who the agreement is for and where the alarm system is.',
  plans: 'The plans this client can choose from, in the order they see them. You can set a price for this client or add a custom plan.',
  signing: 'How the agreement gets signed.',
  review: 'Check everything, then save a draft or create and send the agreement.',
};

function LeaveDialog({ saved, onStay, onLeave }) {
  const cardRef = useRef(null);
  useDialogFocus(cardRef, onStay);
  return (
    <div className="modal-overlay" onClick={onStay}>
      <div
        ref={cardRef}
        className="card ct-dialog ct-wz-leave"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="ct-wz-leave-title"
        aria-describedby="ct-wz-leave-text"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="ct-head">
          <h2 id="ct-wz-leave-title">Leave without saving?</h2>
        </div>
        <p id="ct-wz-leave-text" className="ct-wz-leave-text">
          {saved
            ? sentences('Your latest changes are not saved', `Draft ${saved.number} keeps what was saved at ${clockText(saved.savedAt)}`)
            : 'Nothing has been saved yet. The details you entered will be lost.'}
        </p>
        <div className="ct-actions">
          <button type="button" onClick={onStay}>
            Keep editing
          </button>
          <button type="button" className="secondary" onClick={onLeave}>
            Leave without saving
          </button>
        </div>
      </div>
    </div>
  );
}

// Plain words for the send failures staff can act on; anything else shows
// the server's own message.
function notSentText(code, text) {
  if (code === 'agreement_not_published') return 'The new agreement is not published yet.';
  if (code === 'not_configured' && /docusign/i.test(text || '')) return 'DocuSign is not set up yet, so the agreement could not be sent for signature.';
  return sentence(text) || 'The agreement could not be sent.';
}

function SendBlockNotice({ kind, manager, onRecheck, rechecking }) {
  if (!kind) return null;
  const unpublished = kind === 'unpublished';
  return (
    <div className="ct-wz-notice is-warn" role="note">
      <MonIcon name="alert" size={16} />
      <div>
        <strong>{unpublished ? 'The new agreement is not published yet.' : 'DocuSign is not set up yet.'}</strong>{' '}
        {unpublished
          ? 'Clients without a builder lot sign the new agreement, so this one cannot be sent until the owner publishes it in Settings → Agreement & legal. You can save a draft now and send it later.'
          : 'Agreements cannot be sent for signature until DocuSign is connected in Settings → Stripe and DocuSign. You can save a draft now and send it later.'}
        <div className="ct-wz-notice-actions">
          {manager ? (
            <Link to={unpublished ? '/contracts/settings?tab=agreement' : '/contracts/settings?tab=integrations'} target="_blank" rel="noopener noreferrer">
              Open {unpublished ? 'Agreement & legal' : 'Stripe and DocuSign'} <span className="ct-sr-only">(opens in a new tab)</span>
              <MonIcon name="external" size={12} />
            </Link>
          ) : (
            <span>Ask an Alarm Monitoring manager to {unpublished ? 'publish it' : 'set it up'}.</span>
          )}
          <button type="button" className="ct-link-btn" onClick={onRecheck} disabled={rechecking}>
            {rechecking ? 'Checking…' : 'Check again'}
          </button>
        </div>
      </div>
    </div>
  );
}

function DuplicatePanel({ dup, busy, onCreateAnyway, onCancel, panelRef }) {
  const list = Array.isArray(dup.contracts) ? dup.contracts : [];
  return (
    <div className="ct-wz-notice is-warn ct-wz-dup" role="alert" tabIndex={-1} ref={panelRef} aria-labelledby="ct-wz-dup-title">
      <MonIcon name="alert" size={16} />
      <div>
        <strong id="ct-wz-dup-title">This client may already have an agreement.</strong>{' '}
        {list.length === 1 ? 'An agreement has' : 'Agreements have'} the same email or the same address. Open {list.length === 1 ? 'it' : 'them'} to check (a new tab opens, nothing here is lost), or
        create this one if it is a different client.
        <ul className="ct-wz-dups">
          {list.map((c) => (
            <li key={c.id}>
              <a href={`/contracts/${c.id}`} target="_blank" rel="noopener noreferrer">
                {c.number || 'Agreement'}
                <span className="ct-sr-only"> (opens in a new tab)</span>
                <MonIcon name="external" size={12} />
              </a>
              <ContractStatusChip status={c.status} />
              {c.propertyLabel && <span className="ct-wz-dup-prop">{c.propertyLabel}</span>}
              {c.clientType === 'custom' && <span className="ct-tag">Custom</span>}
            </li>
          ))}
        </ul>
        <div className="ct-actions">
          <button type="button" onClick={onCreateAnyway} disabled={Boolean(busy)}>
            {busy ? 'Saving…' : 'Create anyway'}
          </button>
          <button type="button" className="secondary" onClick={onCancel} disabled={Boolean(busy)}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

export default function NewClientWizard() {
  const navigate = useNavigate();
  const manager = useAuth().can('monitoring', 'manager');
  const [settings, setSettings] = useState(null);
  const [loadErr, setLoadErr] = useState(null);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState(null);
  const [baseline, setBaseline] = useState('');
  const [createKey] = useState(newCreateKey);
  const [stepIdx, setStepIdx] = useState(0);
  const [reached, setReached] = useState(0);
  const [showErrors, setShowErrors] = useState({});
  const [draft, setDraft] = useState(null); // { id, number, savedAt }
  const [busy, setBusy] = useState(''); // '' | 'draft' | 'send' | 'preview'
  const [failure, setFailure] = useState(null); // { text, step }
  const [offerServerProblems, setOfferServerProblems] = useState(null);
  const [dup, setDup] = useState(null); // { contracts, action }
  const [dupConfirmed, setDupConfirmed] = useState(false);
  const [notSent, setNotSent] = useState(null); // { id, number, code, text }
  const [announce, setAnnounce] = useState('');
  const [rechecking, setRechecking] = useState(false);
  const leaving = useRef(false);
  const headingRef = useRef(null);
  const summaryRef = useRef(null);
  const dupRef = useRef(null);
  const firstRender = useRef(true);

  // ---- Settings: plans, tax, default signing mode, delivery, agreement ----
  const loadSettings = useCallback(async ({ quiet = false } = {}) => {
    if (!quiet) setLoading(true);
    try {
      const s = await api.get('/api/settings');
      setSettings(s || {});
      setLoadErr(null);
      setForm((f) => {
        if (f) return f;
        const a = (s && s.alarm) || {};
        const pricing = pricingFromAlarm(a);
        const next = emptyForm({ signingMode: a.defaultSigningMode });
        next.offer = initialOffer(pricing.packages, pricing.offerDefaults);
        return next;
      });
    } catch (e) {
      if (!quiet) setLoadErr(e);
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);
  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  const pricing = useMemo(() => pricingFromAlarm(settings && settings.alarm), [settings]);
  const problems = useMemo(() => (form ? problemsByStep(form, pricing.packages) : {}), [form, pricing]);
  const snapshot = useMemo(() => (form ? snapshotOf(form) : ''), [form]);
  useEffect(() => {
    if (form && !baseline) setBaseline(snapshot);
  }, [form, baseline, snapshot]);
  const dirty = Boolean(form && baseline && snapshot !== baseline);

  // A new name, email or address is checked for duplicates again.
  const clientKey = useMemo(() => (form ? JSON.stringify([purchasersFor(form), propertyFor(form)]) : ''), [form]);
  useEffect(() => {
    setDupConfirmed(false);
  }, [clientKey]);

  // ---- Leaving with unsaved input --------------------------------------
  const blocker = useBlocker(useCallback(({ currentLocation, nextLocation }) => dirty && !leaving.current && currentLocation.pathname !== nextLocation.pathname, [dirty]));
  useEffect(() => {
    if (!dirty) return undefined;
    const onUnload = (e) => {
      if (leaving.current) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [dirty]);
  useEffect(() => {
    if (blocker.state === 'blocked' && !dirty) blocker.proceed();
  }, [blocker, dirty]);

  // ---- Steps -----------------------------------------------------------
  const stepKey = STEPS[stepIdx].key;
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    if (headingRef.current) headingRef.current.focus();
  }, [stepIdx]);

  const update = useCallback((fn) => setForm((f) => (f ? fn(f) : f)), []);

  function showProblemsOf(key) {
    setShowErrors((s) => ({ ...s, [key]: true }));
    setTimeout(() => {
      if (summaryRef.current) summaryRef.current.focus();
    }, 0);
  }

  // Move to step `target`; moving forward checks every step on the way and
  // stops at the first one with something to fix.
  function goTo(target) {
    if (target === stepIdx || target < 0 || target >= STEPS.length) return;
    if (target > stepIdx) {
      for (let i = stepIdx; i < target; i += 1) {
        const key = STEPS[i].key;
        if (problems[key] && problems[key].length) {
          if (i !== stepIdx) setStepIdx(i);
          showProblemsOf(key);
          return;
        }
      }
    }
    setFailure(null);
    setStepIdx(target);
    setReached((r) => Math.max(r, target));
  }

  // ---- Saving and sending ------------------------------------------------
  const isPaper = form ? form.signingMode === 'paper' : false;
  const sendBlock = useMemo(() => {
    if (!settings || !form || form.signingMode === 'paper') return '';
    const a = settings.alarm || {};
    if (a.agreementApproval && a.agreementApproval.published === false) return 'unpublished';
    if (settings.docusign && settings.docusign.dispatchable === false) return 'docusign';
    return '';
  }, [settings, form]);

  async function sendDraft(id) {
    try {
      await api.post(`/api/contracts/${id}/send`, {});
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message, message: errText(e) };
    }
  }

  // Create the draft (POST, createKey) or bring it up to date (PATCH);
  // optionally send it. → { id, number, sendResult }
  async function persist({ send, confirmDuplicate }) {
    const snap = snapshotOf(form);
    const wantSend = send && form.signingMode !== 'paper';
    if (!draft) {
      const res = await api.post('/api/contracts', createBody(form, { createKey, confirmDuplicate, send: wantSend }));
      const c = (res && res.contract) || {};
      if (!c._id) throw new Error('The server did not return the new agreement.');
      let sendResult = wantSend ? res.send || null : null;
      if (res.replayed) {
        // A retry of a save that already went through: make the draft match
        // what is on screen now, then send it if that was asked.
        sendResult = null;
        if (c.status === 'draft') {
          await api.patch(`/api/contracts/${c._id}`, patchBody(form));
          if (wantSend) sendResult = await sendDraft(c._id);
        }
      }
      const saved = { id: c._id, number: c.number || '', savedAt: new Date() };
      setDraft(saved);
      setBaseline(snap);
      return { ...saved, sendResult };
    }
    let saved = draft;
    if (snap !== baseline) {
      await api.patch(`/api/contracts/${draft.id}`, patchBody(form));
      saved = { ...draft, savedAt: new Date() };
      setDraft(saved);
      setBaseline(snap);
    }
    const sendResult = wantSend ? await sendDraft(draft.id) : null;
    return { ...saved, sendResult };
  }

  function handleFailure(e, action) {
    if (e && e.message === 'possible_duplicate') {
      setDup({ contracts: (e.data && e.data.contracts) || [], action });
      setTimeout(() => {
        if (dupRef.current) dupRef.current.focus();
      }, 0);
      return;
    }
    const field = e && e.data && e.data.field;
    const key = field ? stepForField(field) : '';
    if (e && e.data && Array.isArray(e.data.problems) && key === 'plans') setOfferServerProblems(e.data.problems);
    setFailure({ text: sentence(errText(e)), step: key && key !== 'review' ? key : '' });
  }

  async function run(action, { confirmDuplicate = dupConfirmed } = {}) {
    if (busy || !form) return;
    const bad = STEPS.findIndex((s) => problems[s.key] && problems[s.key].length);
    if (bad !== -1) {
      setStepIdx(bad);
      showProblemsOf(STEPS[bad].key);
      return;
    }
    setBusy(action);
    setFailure(null);
    setDup(null);
    setOfferServerProblems(null);
    setAnnounce(action === 'send' ? 'Creating and sending…' : 'Saving the draft…');
    try {
      if (action === 'preview') {
        await openAfter(async () => {
          const s = await persist({ send: false, confirmDuplicate });
          return `/api/contracts/${s.id}/agreement-preview.pdf`;
        });
        setAnnounce('Draft saved. The agreement preview opened in a new tab.');
        return;
      }
      const s = await persist({ send: action === 'send', confirmDuplicate });
      if (action === 'send' && s.sendResult && s.sendResult.ok === false) {
        setNotSent({ id: s.id, number: s.number, code: s.sendResult.error || '', text: s.sendResult.message || '' });
        setAnnounce(`Draft ${s.number} saved. It was not sent.`);
        return;
      }
      leaving.current = true;
      navigate(`/contracts/${s.id}`);
    } catch (e) {
      handleFailure(e, action);
      setAnnounce('');
    } finally {
      setBusy('');
    }
  }

  function createAnyway() {
    if (!dup) return;
    setDupConfirmed(true);
    run(dup.action, { confirmDuplicate: true });
  }

  async function recheck() {
    setRechecking(true);
    await loadSettings({ quiet: true });
    setRechecking(false);
  }

  // ---- Rendering ---------------------------------------------------------
  const errorsFor = (key) => {
    if (!showErrors[key]) return () => '';
    const list = problems[key] || [];
    return (field) => {
      const p = list.find((x) => x.field === field);
      return p ? p.message : '';
    };
  };
  const stepProblems = showErrors[stepKey] ? problems[stepKey] || [] : [];

  const head = (
    <div className="page-head ct-wz-head">
      <div>
        <div className="ct-wz-crumbs">
          <Link to="/contracts/clients">Clients</Link>
          <span aria-hidden="true"> / </span>
          <span>New client</span>
        </div>
        <h1 className="ct-title">New client</h1>
        <div className="ct-sub">An agreement for someone without a builder lot. Builder lots start from the lot, or from New contract on the Contracts page.</div>
      </div>
    </div>
  );

  if (!form) {
    return (
      <div>
        <MonitoringNav />
        {head}
        {loadErr ? (
          apiUnavailable(loadErr) ? (
            <UnavailableCard what="The new client form" error={loadErr} onRetry={() => loadSettings()} busy={loading} />
          ) : (
            <div className="card alert alert-err" role="alert">
              <strong>The form could not be loaded.</strong> {sentence(errText(loadErr))}
              <div className="ct-actions">
                <button type="button" className="secondary" onClick={() => loadSettings()} disabled={loading}>
                  {loading ? 'Trying again…' : 'Try again'}
                </button>
              </div>
            </div>
          )
        ) : (
          <div className="card ct-wz-card muted" role="status">
            Loading the form…
          </div>
        )}
      </div>
    );
  }

  if (notSent) {
    const unpublished = notSent.code === 'agreement_not_published';
    return (
      <div>
        <MonitoringNav />
        {head}
        <div className="card ct-wz-card ct-wz-result" role="status">
          <div className="ct-wz-result-head">
            <MonIcon name="alert" size={20} />
            <h2>
              Draft {notSent.number} is saved, but it was not sent
            </h2>
          </div>
          <p>{notSentText(notSent.code, notSent.text)}</p>
          {unpublished && (
            <p>
              Clients without a builder lot sign the new agreement. The owner publishes it in Settings → Agreement & legal
              {manager ? (
                <>
                  {' '}
                  (<Link to="/contracts/settings?tab=agreement">open Agreement & legal</Link>)
                </>
              ) : null}
              . Then send the draft from its contract page.
            </p>
          )}
          {!unpublished && <p>Fix the problem, then send the draft from its contract page. Nothing was emailed to the client.</p>}
          <div className="ct-actions">
            <button
              type="button"
              onClick={() => {
                leaving.current = true;
                navigate(`/contracts/${notSent.id}`);
              }}
            >
              Open the draft
            </button>
            <Link
              className="btn-link"
              to="/contracts/clients"
              onClick={() => {
                leaving.current = true;
              }}
            >
              Back to Clients
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const previewLabel = draft ? (dirty ? 'Save changes and preview' : 'Preview the agreement') : 'Save draft and preview';
  const preview = (
    <>
      <p className="ct-wz-hint">
        {draft
          ? sentences(
              `Draft ${draft.number} was saved at ${clockText(draft.savedAt)}`,
              dirty ? 'Your latest changes are saved before the preview opens' : '',
              'The preview opens as a PDF in a new tab'
            )
          : 'The preview is the PDF the client signs. It opens in a new tab after the draft is saved.'}
      </p>
      <button type="button" className="secondary small" onClick={() => run('preview')} disabled={Boolean(busy)}>
        <MonIcon name="eye" size={14} /> {busy === 'preview' ? 'Saving…' : previewLabel}
      </button>
    </>
  );

  const sendLabel = form.signingMode === 'in_person' ? 'Create and sign in person' : 'Create and send';
  const sendReasonId = 'ct-wz-send-why';
  let actions;
  if (stepKey !== 'review') {
    actions = (
      <div className="ct-wz-foot">
        {stepIdx === 0 ? (
          <Link className="btn-link ct-wz-cancel" to="/contracts/clients">
            Cancel
          </Link>
        ) : (
          <button type="button" className="secondary" onClick={() => goTo(stepIdx - 1)}>
            Back
          </button>
        )}
        <button type="button" onClick={() => goTo(stepIdx + 1)}>
          Next: {STEPS[stepIdx + 1].label}
        </button>
      </div>
    );
  } else if (isPaper) {
    actions = (
      <div className="ct-wz-foot">
        <button type="button" className="secondary" onClick={() => goTo(stepIdx - 1)} disabled={Boolean(busy)}>
          Back
        </button>
        <div className="ct-wz-foot-main">
          <button type="button" onClick={() => run('draft')} disabled={Boolean(busy)}>
            {busy === 'draft' ? 'Saving…' : 'Save and record the signed copy'}
          </button>
          <p className="ct-wz-foot-note">The contract page opens next. Upload the signed PDF there.</p>
        </div>
      </div>
    );
  } else {
    actions = (
      <div className="ct-wz-foot">
        <button type="button" className="secondary" onClick={() => goTo(stepIdx - 1)} disabled={Boolean(busy)}>
          Back
        </button>
        <div className="ct-wz-foot-main">
          <div className="ct-wz-foot-buttons">
            <button type="button" className={sendBlock ? '' : 'secondary'} onClick={() => run('draft')} disabled={Boolean(busy)}>
              {busy === 'draft' ? 'Saving…' : 'Save draft'}
            </button>
            <button
              type="button"
              className={sendBlock ? 'secondary' : ''}
              onClick={() => run('send')}
              disabled={Boolean(busy) || Boolean(sendBlock)}
              aria-describedby={sendBlock ? sendReasonId : undefined}
            >
              {busy === 'send' ? 'Sending…' : sendLabel}
            </button>
          </div>
          {sendBlock ? (
            <p className="ct-wz-foot-note" id={sendReasonId}>
              {sendBlock === 'unpublished' ? 'Sending waits until the new agreement is published.' : 'Sending waits until DocuSign is set up.'}
            </p>
          ) : (
            <p className="ct-wz-foot-note">
              {form.signingMode === 'in_person' ? 'The contract page opens next, ready to sign on this device.' : 'The contract page opens after saving.'}
            </p>
          )}
        </div>
      </div>
    );
  }

  return (
    <div>
      <MonitoringNav />
      {head}
      <div className="ct-wz">
        <Stepper current={stepIdx} reached={reached} onGo={goTo} />
        <div className="card ct-wz-card">
          <div className="ct-wz-card-head">
            <div className="ct-wz-count">
              Step {stepIdx + 1} of {STEPS.length}
            </div>
            <h2 ref={headingRef} tabIndex={-1} className="ct-wz-title">
              {STEPS[stepIdx].label}
            </h2>
            <p className="ct-sub">{STEP_INTRO[stepKey]}</p>
          </div>

          <ErrorSummary problems={stepProblems} summaryRef={summaryRef} />

          {stepKey === 'client' && <ClientStep form={form} update={update} errorFor={errorsFor('client')} />}
          {stepKey === 'plans' && <PlansStep form={form} update={update} pricing={pricing} showErrors={Boolean(showErrors.plans)} serverProblems={offerServerProblems} />}
          {stepKey === 'signing' && (
            <>
              <SigningStep form={form} update={update} settings={settings} errorFor={errorsFor('signing')} />
              <SendBlockNotice kind={sendBlock} manager={manager} onRecheck={recheck} rechecking={rechecking} />
            </>
          )}
          {stepKey === 'review' && (
            <>
              <ReviewStep form={form} update={update} pricing={pricing} settings={settings} onEdit={goTo} preview={preview} />
              <SendBlockNotice kind={sendBlock} manager={manager} onRecheck={recheck} rechecking={rechecking} />
            </>
          )}

          {dup && <DuplicatePanel dup={dup} busy={busy} onCreateAnyway={createAnyway} onCancel={() => setDup(null)} panelRef={dupRef} />}
          {failure && (
            <div className="ct-wz-notice is-err" role="alert">
              <MonIcon name="alert" size={16} />
              <div>
                <strong>{draft ? 'The changes could not be saved.' : 'The client could not be saved.'}</strong> {failure.text}
                <div className="ct-wz-notice-actions">
                  {failure.step && failure.step !== stepKey && (
                    <button type="button" className="ct-link-btn" onClick={() => goTo(STEPS.findIndex((s) => s.key === failure.step))}>
                      Go to {STEPS.find((s) => s.key === failure.step).label}
                    </button>
                  )}
                  {draft && (
                    <Link to={`/contracts/${draft.id}`} target="_blank" rel="noopener noreferrer">
                      Open draft {draft.number} <span className="ct-sr-only">(opens in a new tab)</span>
                      <MonIcon name="external" size={12} />
                    </Link>
                  )}
                </div>
              </div>
            </div>
          )}

          {actions}
          <div className="ct-sr-only" aria-live="polite">
            {announce}
          </div>
        </div>
        {draft && stepKey !== 'review' && (
          <p className="ct-wz-saved-note">
            {sentences(`Draft ${draft.number} saved at ${clockText(draft.savedAt)}`, dirty ? 'Newer changes are not saved yet' : '')}
          </p>
        )}
      </div>

      {blocker.state === 'blocked' && (
        <LeaveDialog
          saved={draft}
          onStay={() => blocker.reset()}
          onLeave={() => {
            leaving.current = true;
            blocker.proceed();
          }}
        />
      )}
    </div>
  );
}
