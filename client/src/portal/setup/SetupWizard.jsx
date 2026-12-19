import { useEffect, useRef, useState } from 'react';
import Icon from '../icons.jsx';
import { LiveMessage, Notice, Spinner } from '../ui.jsx';
import ContactsEditor from './ContactsEditor.jsx';
import CodesEditor from './CodesEditor.jsx';
import NotesEditor from './NotesEditor.jsx';
import { CodeFlags, CodesReveal, ContactList } from './SetupSummary.jsx';
import { PENDING_SYNC_TEXT, PasswordDialog, readSaveError } from './parts.jsx';

// The guided setup (§5.1 Setup): 1 contacts, 2 codes, 3 notes for
// responders (optional), 4 review and submit. Each step saves to the server
// before moving on, so the homeowner can stop and come back; the page opens
// on the first step that is not done. Every panel stays mounted (hidden) so
// moving between steps keeps what was typed; a codes form is dropped as soon
// as its codes are saved.

const STEPS = [
  { key: 'contacts', label: 'Emergency contacts' },
  { key: 'codes', label: 'Codes' },
  { key: 'notes', label: 'Notes for responders', optional: true },
  { key: 'review', label: 'Review and submit' },
];

function StepHead({ index, id, title, children }) {
  return (
    <div className="pt-wiz-head">
      <p className="pt-eyebrow">
        Step {index + 1} of {STEPS.length}
      </p>
      <h2 className="pt-h2" id={id} tabIndex={-1}>
        {title}
      </h2>
      {children && <div className="pt-wiz-lead">{children}</div>}
    </div>
  );
}

function Stepper({ step, done, onGo }) {
  const index = STEPS.findIndex((s) => s.key === step);
  return (
    <nav className="pt-wiz-nav" aria-label="Setup steps">
      <p className="pt-wiz-count" aria-hidden="true">
        Step {index + 1} of {STEPS.length}: <strong>{STEPS[index].label}</strong>
      </p>
      <ol className="pt-wiz-steps">
        {STEPS.map((s, i) => {
          const current = s.key === step;
          const isDone = Boolean(done[s.key]);
          const state = isDone ? 'Done' : current ? 'Current step' : s.optional ? 'Optional' : 'To do';
          return (
            <li key={s.key} className={`pt-wiz-step${current ? ' is-current' : ''}${isDone ? ' is-done' : ''}`}>
              <button type="button" className="pt-wiz-step-btn" onClick={() => onGo(s.key)} aria-current={current ? 'step' : undefined}>
                <span className="pt-wiz-mark" aria-hidden="true">
                  {isDone ? <Icon name="check" size={16} strokeWidth={2.5} /> : i + 1}
                </span>
                <span className="pt-wiz-step-text" aria-hidden="true">
                  <span className="pt-wiz-step-label">{s.label}</span>
                  <span className="pt-wiz-step-state">{state}</span>
                </span>
                <span className="pt-sr-only">{`Step ${i + 1}: ${s.label}. ${state}.`}</span>
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/** Codes already saved during the setup: what is set, Show (password) and Change. */
function SavedCodes({ view, api, onChange, onBack, onContinue }) {
  const [asking, setAsking] = useState(false);
  const [reveal, setReveal] = useState(null);
  const [live, setLive] = useState('');
  const showBtn = useRef(null);
  const codes = view.codes || {};

  async function show(password) {
    const r = await api.revealCodes(password);
    const seconds = Number(r && r.hideAfterSeconds) > 0 ? Number(r.hideAfterSeconds) : 60;
    setReveal({ codes: (r && r.codes) || {}, until: new Date(Date.now() + seconds * 1000) });
    setAsking(false);
    setLive(`Your codes are shown for ${seconds === 60 ? '1 minute' : `${seconds} seconds`}.`);
  }

  return (
    <div className="pt-setup-form">
      <Notice tone="ok" icon="checkCircle" title="Your codes are saved">
        <p>{codes.source === 'homeowner' ? 'You can check them or choose new ones.' : 'Our team set codes for you. Show them to learn them, or choose your own.'}</p>
      </Notice>
      {reveal ? (
        <CodesReveal
          codes={reveal.codes}
          until={reveal.until}
          onHide={() => {
            setReveal(null);
            setLive('Your codes are hidden.');
            // The Hide now button is gone: keep the keyboard here.
            window.requestAnimationFrame(() => showBtn.current && showBtn.current.focus());
          }}
        />
      ) : (
        <CodeFlags codes={codes} pinsRequired={view.pinsRequired} />
      )}
      <div className="pt-setup-inline-actions">
        {!reveal && (
          <button type="button" ref={showBtn} className="pt-btn pt-btn-secondary pt-btn-sm" onClick={() => setAsking(true)}>
            <Icon name="eye" size={16} />
            <span>Show codes</span>
          </button>
        )}
        <button
          type="button"
          className="pt-btn pt-btn-secondary pt-btn-sm"
          onClick={() => {
            setReveal(null);
            onChange();
          }}
        >
          <Icon name="pen" size={16} />
          <span>Choose new codes</span>
        </button>
      </div>
      <LiveMessage>{live}</LiveMessage>
      <div className="pt-setup-actions">
        <button type="button" className="pt-btn pt-btn-secondary" onClick={onBack}>
          Back
        </button>
        <button type="button" className="pt-btn pt-btn-primary" onClick={onContinue}>
          <span>Continue</span>
          <Icon name="arrowRight" size={18} />
        </button>
      </div>
      {asking && (
        <PasswordDialog
          title="Show your codes"
          description="Enter your password to see your codes. They stay on screen for 1 minute."
          confirmLabel="Show codes"
          icon="eye"
          onClose={() => setAsking(false)}
          onConfirm={show}
        />
      )}
    </div>
  );
}

function ReviewBlock({ title, editLabel, onEdit, children }) {
  return (
    <section className="pt-review-block" aria-label={title}>
      <div className="pt-review-head">
        <h3 className="pt-h3">{title}</h3>
        <button type="button" className="pt-btn pt-btn-ghost pt-btn-sm" onClick={onEdit} aria-label={editLabel}>
          <Icon name="pen" size={16} />
          <span>Edit</span>
        </button>
      </div>
      {children}
    </section>
  );
}

function Missing({ children }) {
  return (
    <p className="pt-review-missing">
      <Icon name="alert" size={16} />
      <span>{children}</span>
    </p>
  );
}

/**
 * @param {{view: object, api: object, onSubmitted: Function, onChanged?: Function}} p
 */
export default function SetupWizard({ view, api, onSubmitted, onChanged }) {
  const contactsDone = view.contactsCount >= 1 && Boolean(view.consent && view.consent.given);
  const codesDone = Boolean(view.codes && view.codes.set && !view.codes.unreadable);
  const [step, setStep] = useState(() => (!contactsDone ? 'contacts' : !codesDone ? 'codes' : 'review'));
  const [notesSeen, setNotesSeen] = useState(Boolean(view.hasNotes));
  const [codesEditing, setCodesEditing] = useState(!codesDone);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [live, setLive] = useState('');
  const moved = useRef(false);
  const wizRef = useRef(null);

  // A new step: its heading takes focus (screen readers hear where they are)
  // and the top of the steps comes into view.
  useEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    if (wizRef.current) wizRef.current.scrollIntoView({ block: 'start' });
    const h = document.getElementById(`pt-wiz-${step}-title`);
    if (h) h.focus({ preventScroll: true });
  }, [step]);

  function go(key) {
    if (key === step) return;
    setSubmitError('');
    moved.current = true;
    setStep(key);
  }

  const changed = () => {
    if (onChanged) onChanged();
  };

  async function saveContacts({ contacts }) {
    await api.saveContacts(contacts);
    changed();
    setLive('Contacts saved.');
    go('codes');
  }
  async function saveCodes(payload) {
    await api.saveCodes(payload);
    changed();
    setCodesEditing(false);
    setLive('Codes saved.');
    go('notes');
  }
  async function saveNotes(notes) {
    await api.saveNotes(notes);
    changed();
    setNotesSeen(true);
    setLive('Notes saved.');
    go('review');
  }

  const ready = contactsDone && codesDone;
  async function submit() {
    if (!ready || submitting) return;
    setSubmitting(true);
    setSubmitError('');
    try {
      await api.submit({});
      changed();
      onSubmitted();
    } catch (err) {
      const r = readSaveError(err, 'Your contacts and codes were not sent. Please try again.');
      const fieldMessages = Object.values(r.fields);
      setSubmitError(fieldMessages.length ? fieldMessages.join('. ') : r.form);
      setSubmitting(false);
    }
  }

  const done = { contacts: contactsDone, codes: codesDone, notes: notesSeen || view.hasNotes, review: false };
  const firstTime = view.status === 'not_started' || !view.status;
  const contacts = Array.isArray(view.contacts) ? view.contacts : [];
  const index = (key) => STEPS.findIndex((s) => s.key === key);

  return (
    <div className="pt-wiz" ref={wizRef}>
      <Stepper step={step} done={done} onGo={go} />

      {/* 1 Contacts */}
      <section className="pt-card pt-wiz-panel" hidden={step !== 'contacts'} aria-labelledby="pt-wiz-contacts-title">
        <StepHead index={index('contacts')} id="pt-wiz-contacts-title" title="Who should we call?">
          <p>When your alarm goes off, the monitoring centre calls these people in this order. Choose people who live nearby and can check on your home.</p>
          {firstTime && (
            <div className="pt-wiz-intro">
              <p className="pt-wiz-intro-title">It takes about 5 minutes. You need:</p>
              <ul className="pt-bullets">
                <li>The name and phone number of 1 to 8 people who agreed to be called</li>
                <li>A disarm phrase and a duress word you will remember</li>
                {view.pinsRequired && <li>A 4-digit PIN for each person who uses the keypad</li>}
              </ul>
              <p className="pt-fine">Each step is saved as you go. Until you finish, the monitoring centre calls the phone numbers on your account.</p>
            </div>
          )}
        </StepHead>
        <ContactsEditor initial={contacts} onSave={saveContacts} saveLabel="Save and continue" idPrefix="pt-wiz-ct" />
      </section>

      {/* 2 Codes */}
      <section className="pt-card pt-wiz-panel" hidden={step !== 'codes'} aria-labelledby="pt-wiz-codes-title">
        <StepHead index={index('codes')} id="pt-wiz-codes-title" title="Choose your codes">
          <p>The monitoring centre uses these to know it is really you. Pick words you will remember, not names or dates.</p>
        </StepHead>
        {codesDone && !codesEditing ? (
          <SavedCodes view={view} api={api} onChange={() => setCodesEditing(true)} onBack={() => go('contacts')} onContinue={() => go('notes')} />
        ) : (
          <CodesEditor
            view={view}
            onSave={saveCodes}
            onCancel={codesDone ? () => setCodesEditing(false) : () => go('contacts')}
            cancelLabel={codesDone ? 'Cancel' : 'Back'}
            saveLabel="Save and continue"
            idPrefix="pt-wiz-cd"
          />
        )}
      </section>

      {/* 3 Notes */}
      <section className="pt-card pt-wiz-panel" hidden={step !== 'notes'} aria-labelledby="pt-wiz-notes-title">
        <StepHead index={index('notes')} id="pt-wiz-notes-title" title="Notes for responders">
          <p>Anything a guard or the fire department should know when they come to your home. This step is optional.</p>
        </StepHead>
        <NotesEditor
          initial={view.notes || ''}
          onSave={saveNotes}
          onUnchanged={() => {
            setNotesSeen(true);
            go('review');
          }}
          onCancel={() => go('codes')}
          cancelLabel="Back"
          saveLabel="Save and continue"
          idPrefix="pt-wiz-nt"
        />
      </section>

      {/* 4 Review */}
      <section className="pt-card pt-wiz-panel" hidden={step !== 'review'} aria-labelledby="pt-wiz-review-title">
        <StepHead index={index('review')} id="pt-wiz-review-title" title="Review and submit">
          <p>Check that everything is right, then send it to us.</p>
        </StepHead>
        <div className="pt-review">
          <ReviewBlock title="Emergency contacts" editLabel="Edit your contacts" onEdit={() => go('contacts')}>
            {contactsDone ? <ContactList contacts={contacts} /> : <Missing>{contacts.length ? 'Save your contacts and confirm that they agreed to be called.' : 'Add at least one contact.'}</Missing>}
          </ReviewBlock>
          <ReviewBlock title="Codes" editLabel="Edit your codes" onEdit={() => go('codes')}>
            {codesDone ? <CodeFlags codes={view.codes} pinsRequired={view.pinsRequired} /> : <Missing>Choose your codes.</Missing>}
          </ReviewBlock>
          <ReviewBlock title="Notes for responders" editLabel="Edit your notes" onEdit={() => go('notes')}>
            {view.notes ? <p className="pt-setup-notes">{view.notes}</p> : <p className="pt-muted">None.</p>}
          </ReviewBlock>
        </div>

        <div className="pt-wiz-next">
          <p className="pt-wiz-intro-title">What happens next</p>
          <ul className="pt-bullets">
            <li>{PENDING_SYNC_TEXT}</li>
            <li>We email you a confirmation. It never contains your codes.</li>
            <li>You can change them here at any time. We ask for your password first.</li>
          </ul>
        </div>

        {submitError && (
          <p className="pt-inline-error" role="alert">
            <Icon name="alert" size={16} />
            <span>{submitError}</span>
          </p>
        )}
        <div className="pt-setup-actions">
          <button type="button" className="pt-btn pt-btn-secondary" onClick={() => go('notes')} disabled={submitting}>
            Back
          </button>
          <button type="button" className="pt-btn pt-btn-primary" onClick={submit} disabled={!ready || submitting} aria-describedby={!ready ? 'pt-wiz-submit-why' : undefined}>
            {submitting ? <Spinner /> : <Icon name="send" size={18} />}
            <span>{submitting ? 'Sending…' : 'Submit contacts and codes'}</span>
          </button>
        </div>
        {!ready && (
          <p className="pt-hint pt-wiz-why" id="pt-wiz-submit-why">
            {!contactsDone && !codesDone ? 'Add your contacts and choose your codes first.' : !contactsDone ? 'Save your contacts first.' : 'Choose your codes first.'}
          </p>
        )}
      </section>

      <span className="pt-sr-only" role="status" aria-live="polite">
        {live}
      </span>
    </div>
  );
}
