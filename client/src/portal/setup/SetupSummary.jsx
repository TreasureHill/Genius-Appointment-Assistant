import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import Icon from '../icons.jsx';
import { useContract } from '../PortalData.jsx';
import { usePortalAuth } from '../portalAuth.jsx';
import { dateLong, dateShort } from '../format.js';
import { Card, Dialog, LiveMessage, Notice, Pill, Spinner, updateThenFocus } from '../ui.jsx';
import ContactsEditor from './ContactsEditor.jsx';
import CodesEditor from './CodesEditor.jsx';
import NotesEditor from './NotesEditor.jsx';
import { ConsentCheck, PENDING_SYNC_TEXT, PasswordDialog, clock, readSaveError, useSecondsLeft } from './parts.jsx';

// The setup after it was submitted (§4.3, §5.1): contacts masked (name,
// relationship, has a key, "••• ••• 1234", "j•••@…"), code flags only, notes
// hidden. Show and Change ask for the password first: contacts and notes stay
// open for the server's 10-minute window (editableUntil), code values for the
// reveal's hideAfterSeconds. Also the "Set up before the portal" (legacy)
// view, the "Confirm or change" of a restart (needs_confirmation) and the
// read-only view of an agreement that has ended.

const codeOf = (err) => (err && err.data && err.data.error) || (err && err.message) || '';
const BULLETS = /^[\u2022\s]+/;

/** "••• ••• 1234" read as "ending in 1234"; "j•••@…" as "starting with j". */
function MaskedText({ value, kind }) {
  const v = String(value || '');
  if (!v.includes('\u2022')) return v;
  if (kind === 'phone') {
    const last = v.replace(BULLETS, '');
    return (
      <>
        <span aria-hidden="true">{v}</span>
        <span className="pt-sr-only">{last ? `Hidden, ending in ${last}` : 'Hidden'}</span>
      </>
    );
  }
  return (
    <>
      <span aria-hidden="true">{v}</span>
      <span className="pt-sr-only">{`Hidden, starting with ${v.charAt(0)}`}</span>
    </>
  );
}

function ContactList({ contacts }) {
  if (!contacts.length) {
    return <p className="pt-muted">No contacts yet.</p>;
  }
  return (
    <ol className="pt-setup-contact-list">
      {contacts.map((c, i) => (
        <li key={`${i}-${c.name}`} className="pt-contact-item">
          <span className="pt-contact-num" aria-hidden="true">
            {i + 1}
          </span>
          <div className="pt-contact-main">
            <p className="pt-contact-name">
              <span className="pt-sr-only">{`Number ${i + 1}: `}</span>
              {c.name}
              {c.relationship && <span className="pt-contact-rel"> · {c.relationship}</span>}
            </p>
            <p className="pt-contact-meta">
              {c.phone && (
                <span className="pt-contact-detail">
                  <Icon name="phone" size={16} />
                  <span className="pt-nowrap">
                    <MaskedText value={c.phone} kind="phone" />
                  </span>
                </span>
              )}
              {c.email && (
                <span className="pt-contact-detail">
                  <Icon name="mail" size={16} />
                  <span className="pt-contact-email">
                    <MaskedText value={c.email} kind="email" />
                  </span>
                </span>
              )}
            </p>
          </div>
          {c.hasKeys && (
            <Pill tone="neutral" icon="key" className="pt-contact-key">
              Has a key
            </Pill>
          )}
        </li>
      ))}
    </ol>
  );
}

/** Set / not set, in words (never by colour alone). */
function Flag({ on, label, detail }) {
  return (
    <div className="pt-code-flag">
      <dt>{label}</dt>
      <dd className={on ? 'is-set' : 'is-unset'}>
        <Icon name={on ? 'checkCircle' : 'minus'} size={16} />
        <span>{on ? detail || 'Set' : 'Not set'}</span>
      </dd>
    </div>
  );
}

export function CodeFlags({ codes, pinsRequired }) {
  const pins = Array.isArray(codes.pins) ? codes.pins : [];
  return (
    <dl className="pt-code-flags">
      <Flag on={codes.hasPasscode} label="Disarm phrase" />
      <Flag on={codes.hasDuressPhrase} label="Duress word" />
      {(pinsRequired || pins.length > 0) && (
        <Flag on={pins.length > 0} label="Keypad PINs" detail={pins.length ? pins.map((p) => (p.type === 'main' ? `${p.name} (main user)` : p.name)).join(', ') : ''} />
      )}
      {(pinsRequired || codes.hasDuressPin) && <Flag on={codes.hasDuressPin} label="Duress PIN" />}
    </dl>
  );
}

/** The code values on screen, hidden again after `seconds` (or when the tab is left). */
function CodesReveal({ codes, until, onHide }) {
  const left = useSecondsLeft(until);
  const hideBtn = useRef(null);
  const hide = useRef(onHide);
  hide.current = onHide;
  useEffect(() => {
    if (left === 0) hide.current();
  }, [left]);
  // Leaving the tab (or locking the phone) hides them at once.
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === 'hidden') hide.current();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);
  useEffect(() => {
    if (hideBtn.current) hideBtn.current.focus({ preventScroll: true });
  }, []);
  const pins = Array.isArray(codes.pins) ? codes.pins : [];
  return (
    <div className="pt-codes-reveal" role="group" aria-label="Your codes">
      <dl className="pt-codes-values">
        <div>
          <dt>Disarm phrase</dt>
          <dd className="pt-code-value">{codes.passcode || 'Not set'}</dd>
        </div>
        <div>
          <dt>Duress word</dt>
          <dd className="pt-code-value">{codes.duressPhrase || 'Not set'}</dd>
        </div>
        {pins.map((p, i) => (
          <div key={`${i}-${p.name}`}>
            <dt>
              PIN for {p.name}
              {p.type === 'main' ? ' (main user)' : ''}
            </dt>
            <dd className="pt-code-value pt-code-pin">{p.pin}</dd>
          </div>
        ))}
        {codes.duressPin && (
          <div>
            <dt>Duress PIN</dt>
            <dd className="pt-code-value pt-code-pin">{codes.duressPin}</dd>
          </div>
        )}
      </dl>
      <div className="pt-codes-reveal-foot">
        <p className="pt-fine">
          <Icon name="clock" size={16} />
          <span>
            Hidden again in <span className="pt-nowrap pt-count">{clock(left)}</span>
          </span>
        </p>
        <button type="button" ref={hideBtn} className="pt-btn pt-btn-secondary pt-btn-sm" onClick={() => hide.current()}>
          <Icon name="eyeOff" size={16} />
          <span>Hide now</span>
        </button>
      </div>
    </div>
  );
}

function ConfirmDialog({ view, onClose, onConfirm }) {
  const needConsent = !(view.consent && view.consent.given);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState({ consent: '', form: '' });
  const consentRef = useRef(null);
  const confirmRef = useRef(null);

  async function submit() {
    if (needConsent && !consent) {
      setError({ consent: 'Confirm that your contacts agreed to be called', form: '' });
      if (consentRef.current) consentRef.current.focus();
      return;
    }
    setBusy(true);
    setError({ consent: '', form: '' });
    try {
      await onConfirm({ consent: needConsent ? true : undefined });
    } catch (err) {
      const r = readSaveError(err, 'We could not confirm them. Please try again.');
      const fieldMessages = Object.entries(r.fields)
        .filter(([k]) => k !== 'consent')
        .map(([, m]) => m);
      // The dialog is enabled again before focus moves (it was disabled meanwhile).
      updateThenFocus(() => {
        setError({ consent: r.fields.consent || '', form: fieldMessages.length ? fieldMessages.join('. ') : r.form });
        setBusy(false);
      }, r.fields.consent && consentRef.current ? consentRef : confirmRef);
    }
  }

  return (
    <Dialog
      title="Confirm your contacts and codes"
      description="We will tell the monitoring centre that they are still right."
      onClose={onClose}
      busy={busy}
      onSubmit={submit}
      size="sm"
      footer={
        <>
          <button type="button" className="pt-btn pt-btn-secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="pt-btn pt-btn-primary" disabled={busy} ref={confirmRef}>
            {busy ? <Spinner /> : <Icon name="check" size={18} />}
            <span>{busy ? 'Confirming…' : 'Confirm'}</span>
          </button>
        </>
      }
    >
      <p>
        {view.contactsCount} {view.contactsCount === 1 ? 'contact' : 'contacts'}, your disarm phrase and duress word
        {view.pinsRequired ? ', keypad PINs and duress PIN' : ''}.
      </p>
      {needConsent && <ConsentCheck id="pt-confirm-consent" checked={consent} onChange={setConsent} error={error.consent} disabled={busy} inputRef={consentRef} />}
      {error.form && (
        <p className="pt-inline-error" role="alert">
          <Icon name="alert" size={16} />
          <span>{error.form}</span>
        </p>
      )}
    </Dialog>
  );
}

const ASK = {
  'contacts-show': { title: 'Show your contacts', description: 'Enter your password to see their full phone numbers and email addresses. They stay on screen for 10 minutes.', confirmLabel: 'Show contacts', icon: 'eye' },
  'contacts-edit': { title: 'Change your contacts', description: 'Enter your password to change your emergency contacts. You have 10 minutes to save your changes.', confirmLabel: 'Continue', icon: 'lock' },
  'notes-show': { title: 'Show your notes', description: 'Enter your password to see your notes for responders. They stay on screen for 10 minutes.', confirmLabel: 'Show notes', icon: 'eye' },
  'notes-edit': { title: 'Change your notes', description: 'Enter your password to change your notes for responders. You have 10 minutes to save your changes.', confirmLabel: 'Continue', icon: 'lock' },
  reauth: { title: 'Enter your password again', description: 'Your 10 minutes to make changes are up. Enter your password, then save again. Your changes are still on the page.', confirmLabel: 'Continue', icon: 'lock' },
  'codes-show': { title: 'Show your codes', description: 'Enter your password to see your codes. They stay on screen for 1 minute.', confirmLabel: 'Show codes', icon: 'eye' },
};

/**
 * @param {{c: object, view: object, api: object, banner?: ''|'submitted', readOnly?: boolean, onChanged?: Function}} p
 */
export default function SetupSummary({ c, view, api, banner = '', readOnly = false, onChanged }) {
  const { me } = usePortalAuth();
  const { link } = useContract();
  const tz = me && me.timezone;
  const [ask, setAsk] = useState(null); // a key of ASK
  const [editing, setEditing] = useState(''); // 'contacts' | 'codes' | 'notes'
  const [reveal, setReveal] = useState(null); // {codes, until}
  const [confirming, setConfirming] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  // A result, said in the card it is about (aria-live there).
  const [live, setLive] = useState({ at: '', tone: 'ok', text: '' });

  const status = view.status;
  const maskable = status === 'submitted' || status === 'needs_confirmation';
  const canEdit = !readOnly && view.open;
  const windowLeft = useSecondsLeft(view.editableUntil);
  const windowOpen = Boolean(view.editableUntil) && windowLeft > 0;

  // The 10 minutes are up: mask again on this screen (an open editor keeps
  // its rows; saving then asks for the password again).
  useEffect(() => {
    if (view.editableUntil && windowLeft === 0 && editing !== 'contacts' && editing !== 'notes') {
      api.hideContacts();
    }
  }, [windowLeft, view.editableUntil, editing, api]);

  // Just submitted or confirmed: the thank-you panel takes focus (and
  // comes into view).
  useEffect(() => {
    if (banner !== 'submitted' && !confirmed) return;
    const h = document.getElementById('pt-setup-done-title');
    if (h) {
      h.scrollIntoView({ block: 'center' });
      h.focus({ preventScroll: true });
    }
  }, [banner, confirmed]);

  const say = (at, text, tone = 'ok') => setLive({ at, tone, text });
  const liveIn = (at) => <LiveMessage tone={live.tone}>{live.at === at ? live.text : ''}</LiveMessage>;
  // After a control disappears (Hide now), keep the keyboard in the card.
  const focusLater = (selector) =>
    window.requestAnimationFrame(() => {
      const el = document.querySelector(selector);
      if (el) el.focus();
    });
  const afterChange = (at, what) => {
    if (onChanged) onChanged();
    say(at, status === 'submitted' ? `${what} saved. ${PENDING_SYNC_TEXT}` : `${what} saved.`);
  };

  async function onPassword(password) {
    const kind = ask;
    if (kind === 'codes-show') {
      const r = await api.revealCodes(password);
      const seconds = Number(r && r.hideAfterSeconds) > 0 ? Number(r.hideAfterSeconds) : 60;
      setEditing((e) => (e === 'codes' ? '' : e));
      setReveal({ codes: (r && r.codes) || {}, until: new Date(Date.now() + seconds * 1000) });
      setAsk(null);
      say('codes', `Your codes are shown for ${seconds === 60 ? '1 minute' : `${seconds} seconds`}.`);
      return;
    }
    await api.revealContacts(password);
    setAsk(null);
    if (kind === 'contacts-edit') setEditing('contacts');
    else if (kind === 'notes-edit') setEditing('notes');
    const at = kind === 'notes-show' || kind === 'notes-edit' || (kind === 'reauth' && editing === 'notes') ? 'notes' : 'contacts';
    if (kind === 'reauth') say(at, 'You can save your changes now.');
    else say(at, kind === 'contacts-show' || kind === 'notes-show' ? 'Shown for 10 minutes.' : 'You can make changes for 10 minutes.');
  }

  const needsWindow = maskable && !windowOpen;
  function startEdit(what) {
    setReveal(null);
    if (what === 'codes') {
      setEditing('codes');
      return;
    }
    if (needsWindow) setAsk(what === 'contacts' ? 'contacts-edit' : 'notes-edit');
    else setEditing(what);
  }

  function hideCodes() {
    setReveal(null);
    say('codes', 'Your codes are hidden.');
    focusLater('button[aria-label="Show your codes"]');
  }

  function hideContacts() {
    api.hideContacts();
    say('contacts', 'Hidden again.');
    focusLater('button[aria-label="Show your contacts"]');
  }

  const reauthGuard = (err) => {
    if (codeOf(err) === 'reauth_required') {
      setAsk('reauth');
      const e = new Error('reauth_required');
      e.data = { error: 'reauth_required', message: 'Your 10 minutes to make changes are up. Enter your password, then save again.' };
      throw e;
    }
    throw err;
  };

  async function saveContacts({ contacts }) {
    try {
      await api.saveContacts(contacts);
    } catch (err) {
      reauthGuard(err);
    }
    setEditing('');
    afterChange('contacts', 'Contacts');
  }
  async function saveNotes(notes) {
    try {
      await api.saveNotes(notes);
    } catch (err) {
      reauthGuard(err);
    }
    setEditing('');
    afterChange('notes', 'Notes');
  }
  async function saveCodes(payload) {
    await api.saveCodes(payload);
    setEditing('');
    afterChange('codes', 'Codes');
  }
  async function confirm(payload) {
    await api.submit(payload);
    setConfirming(false);
    setConfirmed(true);
    if (onChanged) onChanged();
  }

  const codes = view.codes || {};
  const contacts = Array.isArray(view.contacts) ? view.contacts : [];
  const shownMasked = view.masked;
  const ready = view.contactsCount >= 1 && codes.set && !codes.unreadable;

  // --- The status line at the top -------------------------------------------
  let top = null;
  if (readOnly) {
    top = null;
  } else if (banner === 'submitted' || confirmed) {
    top = (
      <section className="pt-card pt-success pt-setup-done" aria-labelledby="pt-setup-done-title">
        <span className="pt-success-icon" aria-hidden="true">
          <Icon name="checkCircle" size={28} />
        </span>
        <div className="pt-success-text">
          <h2 className="pt-success-title" id="pt-setup-done-title" tabIndex={-1}>
            {confirmed ? 'Your contacts and codes are confirmed' : 'Your contacts and codes are in'}
          </h2>
          <p>Thank you. {PENDING_SYNC_TEXT} We are also emailing you a confirmation.</p>
          <p>You can change them here at any time. We ask for your password first.</p>
        </div>
      </section>
    );
  } else if (status === 'needs_confirmation' && !confirmed && canEdit) {
    top = (
      <Notice
        tone="brand"
        icon="shield"
        title="Confirm your contacts and codes"
        actions={
          <>
            <button type="button" className="pt-btn pt-btn-primary" onClick={() => setConfirming(true)} disabled={!ready} aria-describedby={!ready ? 'pt-confirm-why' : undefined}>
              <Icon name="check" size={18} />
              <span>Confirm they are right</span>
            </button>
            {!ready && (
              <p className="pt-hint" id="pt-confirm-why">
                {view.contactsCount < 1 ? 'Add at least one contact first.' : 'Choose your codes first.'}
              </p>
            )}
          </>
        }
      >
        <p>We copied them from your previous agreement. Check that they are still right, change anything that is not, then confirm.</p>
      </Notice>
    );
  } else if (status === 'submitted') {
    top = view.pendingSync ? (
      <Notice tone="info" icon="clock" title={view.syncedAt ? 'We received your changes' : view.submittedAt ? `Submitted on ${dateLong(view.submittedAt, tz)}` : 'Submitted'}>
        <p>{PENDING_SYNC_TEXT}</p>
      </Notice>
    ) : (
      <Notice tone="ok" icon="checkCircle" title="The monitoring centre has your contacts and codes">
        <p>{view.syncedAt ? `Last updated on ${dateLong(view.syncedAt, tz)}.` : 'They are up to date.'}</p>
      </Notice>
    );
  } else if (status === 'legacy') {
    top = (
      <Notice tone="neutral" icon="info" title="Set up with our team">
        <p>Your contacts and codes were set up with us before this portal. Check that they are still right. You can change them here.</p>
      </Notice>
    );
  }

  const windowNote =
    maskable && windowOpen ? (
      <p className="pt-setup-window">
        <Icon name="eye" size={16} />
        <span>
          Shown for <span className="pt-nowrap pt-count">{clock(windowLeft)}</span>
        </span>
        <button type="button" className="pt-btn pt-btn-ghost pt-btn-sm" onClick={hideContacts}>
          <Icon name="eyeOff" size={16} />
          <span>Hide now</span>
        </button>
      </p>
    ) : null;

  const editAction = (what, label, ariaLabel) =>
    canEdit && editing !== what ? (
      <button type="button" className="pt-btn pt-btn-secondary pt-btn-sm" onClick={() => startEdit(what)} aria-label={ariaLabel}>
        <Icon name="pen" size={16} />
        <span>{label}</span>
      </button>
    ) : null;

  return (
    <div className="pt-stack">
      {top}

      {/* Contacts ------------------------------------------------------- */}
      <Card
        className="pt-setup-card"
        title="Emergency contacts"
        icon="user"
        subtitle={contacts.length ? `Called in this order. ${view.contactsUpdatedAt ? `Updated ${dateShort(view.contactsUpdatedAt, tz)}.` : ''}`.trim() : ''}
        actions={
          editing === 'contacts' ? null : (
            <div className="pt-setup-card-actions">
              {maskable && shownMasked && contacts.length > 0 && !readOnly && (
                <button type="button" className="pt-btn pt-btn-ghost pt-btn-sm" onClick={() => setAsk('contacts-show')} aria-label="Show your contacts">
                  <Icon name="eye" size={16} />
                  <span>Show</span>
                </button>
              )}
              {editAction('contacts', 'Change', 'Change your contacts')}
            </div>
          )
        }
      >
        {editing === 'contacts' ? (
          <>
            {maskable && (
              <p className="pt-setup-window">
                <Icon name="clock" size={16} />
                <span>
                  {windowOpen ? (
                    <>
                      Save within <span className="pt-nowrap pt-count">{clock(windowLeft)}</span>, or we ask for your password again.
                    </>
                  ) : (
                    'We will ask for your password again when you save.'
                  )}
                </span>
              </p>
            )}
            <ContactsEditor initial={contacts} onSave={saveContacts} onCancel={() => setEditing('')} idPrefix="pt-sum-ct" />
          </>
        ) : (
          <>
            {windowNote}
            <ContactList contacts={contacts} />
            {!contacts.length && canEdit && (
              <button type="button" className="pt-btn pt-btn-primary" onClick={() => startEdit('contacts')}>
                <Icon name="plus" size={18} />
                <span>Add contacts</span>
              </button>
            )}
          </>
        )}
        {liveIn('contacts')}
      </Card>

      {/* Codes ---------------------------------------------------------- */}
      <Card
        className="pt-setup-card"
        title="Codes"
        icon="key"
        subtitle={codes.set && codes.updatedAt ? `Updated ${dateShort(codes.updatedAt, tz)}.` : ''}
        actions={
          editing === 'codes' || readOnly ? null : (
            <div className="pt-setup-card-actions">
              {codes.set && !codes.unreadable && !reveal && (
                <button type="button" className="pt-btn pt-btn-ghost pt-btn-sm" onClick={() => setAsk('codes-show')} aria-label="Show your codes">
                  <Icon name="eye" size={16} />
                  <span>Show</span>
                </button>
              )}
              {canEdit && codes.set && editAction('codes', 'Change', 'Change your codes')}
            </div>
          )
        }
      >
        {editing === 'codes' ? (
          <CodesEditor view={view} onSave={saveCodes} onCancel={() => setEditing('')} idPrefix="pt-sum-cd" />
        ) : (
          <>
            {codes.unreadable && (
              <Notice tone="warn" title="We cannot read your saved codes">
                <p>Choose new codes so the monitoring centre has them.</p>
              </Notice>
            )}
            {reveal ? <CodesReveal codes={reveal.codes} until={reveal.until} onHide={hideCodes} /> : <CodeFlags codes={codes} pinsRequired={view.pinsRequired} />}
            {codes.set && (codes.source === 'generated' || codes.source === 'staff') && !reveal && (
              <p className="pt-fine">Chosen by our team. Show them to learn them, or choose your own.</p>
            )}
            {canEdit && (!codes.set || codes.unreadable) && (
              <button type="button" className="pt-btn pt-btn-primary" onClick={() => startEdit('codes')}>
                <Icon name="key" size={18} />
                <span>{codes.unreadable ? 'Choose new codes' : 'Choose your codes'}</span>
              </button>
            )}
            {view.codeSheet && view.codeSheet.available && !readOnly && (
              <p className="pt-setup-sheet">
                <Icon name="file" size={16} />
                <span>
                  Want them on paper? <Link to={link('/portal/documents')}>Get your code sheet</Link> on the Documents page.
                </span>
              </p>
            )}
          </>
        )}
        {liveIn('codes')}
      </Card>

      {/* Notes ---------------------------------------------------------- */}
      <Card
        className="pt-setup-card"
        title="Notes for responders"
        icon="message"
        actions={
          editing === 'notes' ? null : (
            <div className="pt-setup-card-actions">
              {maskable && shownMasked && view.hasNotes && !readOnly && (
                <button type="button" className="pt-btn pt-btn-ghost pt-btn-sm" onClick={() => setAsk('notes-show')} aria-label="Show your notes">
                  <Icon name="eye" size={16} />
                  <span>Show</span>
                </button>
              )}
              {editAction('notes', view.hasNotes ? 'Change' : 'Add', view.hasNotes ? 'Change your notes' : 'Add notes')}
            </div>
          )
        }
      >
        {editing === 'notes' ? (
          <NotesEditor initial={view.notes || ''} onSave={saveNotes} onCancel={() => setEditing('')} idPrefix="pt-sum-nt" />
        ) : view.notes ? (
          <p className="pt-setup-notes">{view.notes}</p>
        ) : view.hasNotes ? (
          <p className="pt-muted pt-setup-hidden-note">
            <Icon name="lock" size={16} />
            <span>Saved and hidden. Show them with your password.</span>
          </p>
        ) : (
          <p className="pt-muted">No notes. Add pets, which door to use or a gate, if it helps.</p>
        )}
        {liveIn('notes')}
      </Card>

      {ask && ASK[ask] && (
        <PasswordDialog
          title={ASK[ask].title}
          description={ASK[ask].description}
          confirmLabel={ASK[ask].confirmLabel}
          icon={ASK[ask].icon}
          onClose={() => setAsk(null)}
          onConfirm={onPassword}
        />
      )}
      {confirming && <ConfirmDialog view={view} onClose={() => setConfirming(false)} onConfirm={confirm} />}
    </div>
  );
}

export { CodesReveal, ContactList, MaskedText };
