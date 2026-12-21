import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { api } from '../../../api';
import { useAuth } from '../../../auth.jsx';
import { CodesModal } from '../AlarmAccountCard.jsx';
import { SetupStatusChip, StatusChip } from '../bits.jsx';
import { emailProblemText } from '../emailProblem.js';
import { dayText, plural, sentence, whenText } from '../fmt.js';
import { staffErr } from './errors.js';
import { LIMITS, MAX_CONTACTS, MAX_PIN_USERS, NOTES_MAX, validateCodes, validateContacts, validateNotes } from '../../../lib/setupRules.js';
import { CardHead, Empty, FieldError, Icon, KV, Notice, fieldErrors, pdfOpener, putJson } from './parts.jsx';

// Monitoring setup on the contract page (docs/clients-portal-design.md §4.4):
// status, emergency contacts, codes (masked; the reveal is the audited POST
// /alarm/codes/reveal), notes for responders, portal requests, Mark synced,
// Send reminder, the code sheet (on demand, never stored) and the proof of
// monitoring letter. Staff can enter contacts, codes and notes while the
// setup is open (PUT /:id/setup/*), checked with the same rules as the
// server (lib/setupRules.js); the server's field errors land on the field.
//
// GET /:id/setup is audited (contacts_viewed), so it is read when this tab
// opens and again only when the contract says the setup changed (`version`
// from the page) or after a change made here. Code values are never kept
// beyond the 60-second reveal dialog, never logged and never put in a URL.
//
// Props: d (detail), tz, version (string that changes with the setup),
// requests ({requests, open} | null), onChanged() (re-read the contract and
// the requests), contactsElsewhere (the page edits the call list in the
// alarm card before signing, so this panel does not show a second editor:
// R4-03).

const EMPTY_CONTACT = { name: '', relationship: '', phone: '', email: '', hasKeys: false };
// Whether the client can open the code sheet in the portal (view.codeSheet,
// the server's codeSheetOffer). Staff can always open it once there are codes
// and an account number.
const PORTAL_SHEET_TEXT = {
  no_codes: 'Not yet: no codes',
  no_account_number: 'Not yet: no account number',
  not_running: 'No: the agreement is not running',
  not_submitted: 'After the client submits the setup',
  staff_only: 'No: staff hand it out (Settings)',
};

// ---------------------------------------------------------------------------
// Contacts
// ---------------------------------------------------------------------------

function ContactsEditor({ initial, consent, busy, errors, onCancel, onSave }) {
  const [rows, setRows] = useState(() => (initial.length ? initial.map((r) => ({ ...EMPTY_CONTACT, ...r })) : [{ ...EMPTY_CONTACT }]));
  const [agreed, setAgreed] = useState(false);
  const [local, setLocal] = useState({});
  const [tried, setTried] = useState(false);
  const base = useId();
  const shown = { ...(tried ? local : {}), ...errors };
  const set = (i, patch) => setRows((list) => list.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const move = (i, dir) =>
    setRows((list) => {
      const j = i + dir;
      if (j < 0 || j >= list.length) return list;
      const next = [...list];
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
  useEffect(() => {
    setLocal(validateContacts(rows).errors);
  }, [rows]);

  function submit(e) {
    e.preventDefault();
    setTried(true);
    const r = validateContacts(rows);
    if (!r.ok) {
      setLocal(r.errors);
      const first = Object.keys(r.errors)[0];
      const m = /^contacts\.(\d+)\.(\w+)$/.exec(first || '');
      const el = m && document.getElementById(`${base}-${m[1]}-${m[2]}`);
      if (el) el.focus();
      return;
    }
    onSave(r.value, agreed);
  }

  const field = (i, f, label, props = {}) => {
    const key = `contacts.${i}.${f}`;
    const id = `${base}-${i}-${f}`;
    const err = shown[key];
    return (
      <div className={props.wide ? 'is-wide' : ''}>
        <label htmlFor={id}>{label}</label>
        <input
          id={id}
          value={rows[i][f]}
          onChange={(ev) => set(i, { [f]: ev.target.value })}
          aria-invalid={err ? 'true' : undefined}
          aria-describedby={err ? `${id}-err` : undefined}
          disabled={busy}
          autoComplete="off"
          {...props.input}
        />
        <FieldError id={`${id}-err`}>{err}</FieldError>
      </div>
    );
  };

  return (
    <form onSubmit={submit} noValidate>
      <p className="cd-quiet" style={{ marginTop: 0 }}>
        The monitoring centre calls these people in this order when the alarm goes off. A phone number needs 10 to 15 digits.
      </p>
      <div className="cd-edit-list">
        {rows.map((r, i) => (
          <div key={i} className="cd-edit-row" role="group" aria-labelledby={`${base}-${i}-title`}>
            <div className="cd-edit-row-head">
              <span id={`${base}-${i}-title`} className="cd-edit-row-title">
                Contact {i + 1}
                {r.name ? `: ${r.name}` : ''}
              </span>
              <button type="button" className="cd-icon-btn" onClick={() => move(i, -1)} disabled={busy || i === 0} aria-label={`Move contact ${i + 1} up`}>
                <Icon name="up" />
              </button>
              <button type="button" className="cd-icon-btn" onClick={() => move(i, 1)} disabled={busy || i === rows.length - 1} aria-label={`Move contact ${i + 1} down`}>
                <Icon name="down" />
              </button>
              <button type="button" className="cd-icon-btn" onClick={() => setRows((list) => list.filter((_, j) => j !== i))} disabled={busy} aria-label={`Remove contact ${i + 1}`}>
                <Icon name="trash" />
              </button>
            </div>
            <div className="cd-edit-fields">
              {field(i, 'name', 'Name', { input: { maxLength: LIMITS.nameMax } })}
              {field(i, 'relationship', 'Relationship (optional)', { input: { maxLength: LIMITS.relationshipMax, placeholder: 'e.g. Neighbour' } })}
              {field(i, 'phone', 'Phone', { input: { type: 'tel', maxLength: LIMITS.phoneMax, placeholder: '416-555-0100' } })}
              {field(i, 'email', 'Email (optional)', { input: { type: 'email', maxLength: LIMITS.emailMax, placeholder: 'name@example.com' } })}
              <div className="is-wide">
                <label className="cd-check" style={{ marginTop: 12 }}>
                  <input type="checkbox" checked={r.hasKeys} onChange={(ev) => set(i, { hasKeys: ev.target.checked })} disabled={busy} />
                  <span className="cd-check-text">Has a key and can let responders in</span>
                </label>
              </div>
            </div>
          </div>
        ))}
      </div>
      <FieldError id={`${base}-list-err`}>{shown.contacts}</FieldError>
      <div className="cd-actions" style={{ marginTop: 12 }}>
        <button type="button" className="secondary small" onClick={() => setRows((list) => [...list, { ...EMPTY_CONTACT }])} disabled={busy || rows.length >= MAX_CONTACTS}>
          <Icon name="plus" size={14} /> Add contact
        </button>
        {rows.length >= MAX_CONTACTS && <span className="cd-quiet">At most {MAX_CONTACTS} contacts.</span>}
      </div>
      <label className="cd-check" style={{ marginTop: 16 }}>
        <input type="checkbox" checked={agreed} onChange={(ev) => setAgreed(ev.target.checked)} disabled={busy} />
        <span className="cd-check-text">
          The client told us these people agreed to be called
          <span className="cd-hint">{consent && consent.given ? `Already recorded${consent.by ? ` from ${consent.by}` : ''}. Tick it to record it again.` : 'Recorded with your name and the time.'}</span>
        </span>
      </label>
      <FieldError id={`${base}-consent-err`}>{shown.consent}</FieldError>
      <div className="cd-actions">
        <button type="submit" disabled={busy}>
          {busy ? 'Saving…' : 'Save contacts'}
        </button>
        <button type="button" className="secondary" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function ContactsCard({ view, canEdit, closedReason, busy, onSave, notice }) {
  const [editing, setEditing] = useState(false);
  const [errors, setErrors] = useState({});
  const contacts = view.contacts || [];
  async function save(list, consent) {
    setErrors({});
    const r = await onSave(list, consent);
    if (r && r.ok) setEditing(false);
    else if (r && r.errors) setErrors(r.errors);
  }
  return (
    <section className="card" aria-labelledby="cd-contacts-title">
      <CardHead icon="phone" title="Emergency contacts" id="cd-contacts-title" sub={contacts.length ? `${plural(contacts.length, 'contact')}, called in this order` : ''}>
        {!editing && canEdit && (
          <button type="button" className="secondary small" onClick={() => setEditing(true)} disabled={Boolean(busy)}>
            <Icon name="pen" size={14} /> {contacts.length ? 'Edit contacts' : 'Add contacts'}
          </button>
        )}
      </CardHead>
      {notice}
      {editing ? (
        <ContactsEditor
          initial={contacts}
          consent={view.consent}
          busy={busy === 'contacts'}
          errors={errors}
          onCancel={() => {
            setErrors({});
            setEditing(false);
          }}
          onSave={save}
        />
      ) : contacts.length ? (
        <>
          <ol className="cd-contacts">
            {contacts.map((ct, i) => (
              <li key={`${ct.name}-${i}`} className="cd-contact">
                <span className="cd-signer-num" aria-hidden="true">
                  {i + 1}
                </span>
                <div style={{ minWidth: 0 }}>
                  <div className="cd-contact-name">
                    {ct.name}
                    {ct.relationship ? <span className="cd-signer-role"> · {ct.relationship}</span> : null}
                  </div>
                  <div className="cd-contact-meta">{[ct.phone, ct.email].filter(Boolean).join(' · ')}</div>
                </div>
                <div className="cd-signer-actions">{ct.hasKeys ? <StatusChip tone="ok">Has a key</StatusChip> : <StatusChip tone="neutral">No key</StatusChip>}</div>
              </li>
            ))}
          </ol>
          <p className="cd-quiet" style={{ margin: '12px 0 0' }}>
            {view.consent && view.consent.given
              ? `The client confirmed these people agreed to be called${view.consent.at ? ` (${whenText(view.consent.at)}${view.consent.by ? `, ${view.consent.by}` : ''})` : ''}.`
              : 'No record yet that these people agreed to be called.'}
          </p>
        </>
      ) : (
        <Empty icon="phone" title="No emergency contacts yet">
          {canEdit ? 'The client adds them in the portal. You can also add them here, for example after a phone call.' : closedReason}
        </Empty>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Codes
// ---------------------------------------------------------------------------

function CodesEditor({ view, busy, errors, onCancel, onSave }) {
  const pinsRequired = view.pinsRequired !== false;
  const names = (view.codes && view.codes.pins && view.codes.pins.length ? view.codes.pins : (view.ruleContext.purchaserNames || []).map((name, i) => ({ name, type: i === 0 ? 'main' : 'user' }))).slice(0, MAX_PIN_USERS);
  const [codes, setCodes] = useState(() => ({
    passcode: '',
    duressPhrase: '',
    duressPin: '',
    pins: pinsRequired ? (names.length ? names : [{ name: '', type: 'main' }]).map((p) => ({ name: p.name || '', type: p.type === 'main' ? 'main' : 'user', pin: '' })) : [],
  }));
  const [tried, setTried] = useState(false);
  const base = useId();
  const ctx = view.ruleContext || {};
  const check = (value) =>
    validateCodes(value, {
      purchasers: (ctx.purchaserNames || []).map((name) => ({ name })),
      contacts: view.contacts || [],
      exclude: ctx.exclude || [],
      pinsRequired,
    });
  const local = tried ? check(codes).errors : {};
  const shown = { ...local, ...errors };
  const setPin = (i, patch) => setCodes((c) => ({ ...c, pins: c.pins.map((p, j) => (j === i ? { ...p, ...patch } : p)) }));
  const setMain = (i) => setCodes((c) => ({ ...c, pins: c.pins.map((p, j) => ({ ...p, type: j === i ? 'main' : 'user' })) }));

  function submit(e) {
    e.preventDefault();
    setTried(true);
    const r = check(codes);
    if (!r.ok) {
      const first = Object.keys(r.errors)[0] || '';
      const m = /^pins\.(\d+)\.(\w+)$/.exec(first);
      const el = document.getElementById(m ? `${base}-pin-${m[1]}-${m[2]}` : `${base}-${first}`);
      if (el) el.focus();
      return;
    }
    onSave(r.value);
  }

  const input = (key, label, hint, props = {}) => {
    const id = `${base}-${key}`;
    const err = shown[key];
    return (
      <div>
        <label htmlFor={id}>{label}</label>
        <input
          id={id}
          value={codes[key]}
          onChange={(ev) => setCodes((c) => ({ ...c, [key]: ev.target.value }))}
          aria-invalid={err ? 'true' : undefined}
          aria-describedby={`${id}-hint${err ? ` ${id}-err` : ''}`}
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
          {...props}
        />
        <div id={`${id}-hint`} className="cd-hint">
          {hint}
        </div>
        <FieldError id={`${id}-err`}>{err}</FieldError>
      </div>
    );
  };

  return (
    <form onSubmit={submit} noValidate>
      <Notice tone="warn">
        Saving replaces every code (version {Number((view.codes && view.codes.version) || 0) + 1}). Type the codes the client gave you; they are stored encrypted and
        never shown again except through Reveal.
      </Notice>
      <div className="cd-edit-fields" style={{ marginTop: 8 }}>
        {input('passcode', 'Disarm phrase', `What the client says to cancel a false alarm. ${LIMITS.phraseMin} to ${LIMITS.phraseMax} characters.`, { maxLength: LIMITS.phraseMax })}
        {input('duressPhrase', 'Duress word', 'Sounds like a cancel but quietly asks for police. Must differ from the disarm phrase.', { maxLength: LIMITS.phraseMax })}
        {pinsRequired && input('duressPin', 'Duress PIN', 'Four digits. Disarms the panel and quietly asks for help.', { inputMode: 'numeric', maxLength: 4, pattern: '[0-9]*' })}
      </div>
      {pinsRequired && (
        <fieldset className="cd-fieldset" style={{ marginTop: 16 }}>
          <legend>Keypad PINs</legend>
          <div className="cd-edit-list">
            {codes.pins.map((p, i) => (
              <div key={i} className="cd-edit-row">
                <div className="cd-edit-row-head">
                  <span className="cd-edit-row-title">User {i + 1}</span>
                  <label className="cd-check" style={{ margin: 0, fontSize: 13 }}>
                    <input type="radio" name={`${base}-main`} checked={p.type === 'main'} onChange={() => setMain(i)} disabled={busy} />
                    Main user
                  </label>
                  <button
                    type="button"
                    className="cd-icon-btn"
                    onClick={() => setCodes((c) => ({ ...c, pins: c.pins.filter((_, j) => j !== i) }))}
                    disabled={busy || codes.pins.length <= 1}
                    aria-label={`Remove user ${i + 1}`}
                  >
                    <Icon name="trash" />
                  </button>
                </div>
                <div className="cd-edit-fields">
                  <div>
                    <label htmlFor={`${base}-pin-${i}-name`}>Name</label>
                    <input
                      id={`${base}-pin-${i}-name`}
                      value={p.name}
                      maxLength={LIMITS.nameMax}
                      onChange={(ev) => setPin(i, { name: ev.target.value })}
                      aria-invalid={shown[`pins.${i}.name`] ? 'true' : undefined}
                      aria-describedby={shown[`pins.${i}.name`] ? `${base}-pin-${i}-name-err` : undefined}
                      disabled={busy}
                      autoComplete="off"
                    />
                    <FieldError id={`${base}-pin-${i}-name-err`}>{shown[`pins.${i}.name`]}</FieldError>
                  </div>
                  <div>
                    <label htmlFor={`${base}-pin-${i}-pin`}>PIN</label>
                    <input
                      id={`${base}-pin-${i}-pin`}
                      value={p.pin}
                      inputMode="numeric"
                      pattern="[0-9]*"
                      maxLength={4}
                      onChange={(ev) => setPin(i, { pin: ev.target.value.replace(/\D/g, '') })}
                      aria-invalid={shown[`pins.${i}.pin`] ? 'true' : undefined}
                      aria-describedby={shown[`pins.${i}.pin`] ? `${base}-pin-${i}-pin-err` : undefined}
                      disabled={busy}
                      autoComplete="off"
                    />
                    <FieldError id={`${base}-pin-${i}-pin-err`}>{shown[`pins.${i}.pin`]}</FieldError>
                  </div>
                </div>
              </div>
            ))}
          </div>
          <FieldError id={`${base}-pins-err`}>{shown.pins}</FieldError>
          <div className="cd-actions" style={{ marginTop: 12 }}>
            <button
              type="button"
              className="secondary small"
              onClick={() => setCodes((c) => ({ ...c, pins: [...c.pins, { name: '', type: c.pins.length ? 'user' : 'main', pin: '' }] }))}
              disabled={busy || codes.pins.length >= MAX_PIN_USERS}
            >
              <Icon name="plus" size={14} /> Add PIN user
            </button>
            <span className="cd-quiet">No repeated digits, no runs like 1234, not the last 4 digits of a phone number or the street number.</span>
          </div>
        </fieldset>
      )}
      {!pinsRequired && <p className="cd-quiet">Keypad PINs are not used for this service (monitoring only, the panel is not programmed by us).</p>}
      <div className="cd-actions">
        <button type="submit" disabled={busy}>
          {busy ? 'Saving…' : 'Save codes'}
        </button>
        <button type="button" className="secondary" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      </div>
    </form>
  );
}

// Who set the codes, for the card's subtitle.
const CODES_SOURCE = { homeowner: 'the client', staff: 'staff', generated: 'the system' };

// "Version 2, saved Dec 3 by the client"; codes Start again copied and nobody
// changed since: "Version 1, copied Dec 3 from the previous agreement (set by
// the client on Aug 2)" (R4-14: the server's copiedAt / setAt).
function codesSubtitle(codes, tz) {
  if (!codes.set) return '';
  const by = CODES_SOURCE[codes.source] || '';
  if (codes.copiedAt) {
    const set = codes.setAt ? ` (set${by ? ` by ${by}` : ''} on ${dayText(codes.setAt, tz)})` : '';
    return `Version ${codes.version}, copied ${dayText(codes.copiedAt, tz)} from the previous agreement${set}`;
  }
  return `Version ${codes.version}${codes.updatedAt ? `, saved ${whenText(codes.updatedAt, tz)}` : ''}${by ? ` by ${by}` : ''}`;
}

function CodesCard({ d, tz, view, canEdit, closedReason, busy, onSave, onReveal, onGenerate, notice }) {
  const [editing, setEditing] = useState(false);
  const [errors, setErrors] = useState({});
  const codes = view.codes || {};
  const a = d.actions || {};
  const pinsRequired = view.pinsRequired !== false;
  async function save(value) {
    setErrors({});
    const r = await onSave(value);
    if (r && r.ok) setEditing(false);
    else if (r && r.errors) setErrors(r.errors);
  }
  const flag = (on) => (on ? <span className="cd-code-value" aria-label="Set, hidden">••••</span> : <span className="cd-quiet">Not set</span>);
  return (
    <section className="card" aria-labelledby="cd-codes-title">
      <CardHead
        icon="key"
        title="Codes"
        id="cd-codes-title"
        sub={codesSubtitle(codes, tz)}
      >
        {!editing && codes.set && !codes.unreadable && (
          <button type="button" className="secondary small" onClick={onReveal} disabled={Boolean(busy)} title="Shows the codes for 60 seconds. Recorded in the history.">
            <Icon name="eye" size={14} /> {busy === 'reveal' ? 'Opening…' : 'Reveal'}
          </button>
        )}
        {!editing && canEdit && (
          <button type="button" className="secondary small" onClick={() => setEditing(true)} disabled={Boolean(busy)}>
            <Icon name="pen" size={14} /> {codes.set ? 'Enter new codes' : 'Enter codes'}
          </button>
        )}
      </CardHead>
      {notice}
      {editing ? (
        <CodesEditor
          view={view}
          busy={busy === 'codes'}
          errors={errors}
          onCancel={() => {
            setErrors({});
            setEditing(false);
          }}
          onSave={save}
        />
      ) : codes.set ? (
        <>
          {codes.unreadable && (
            <Notice tone="err">The stored codes cannot be read (the encryption key changed). Ask the client for new codes and enter them here.</Notice>
          )}
          <div className="cd-codes-grid">
            <div className="cd-code">
              <span className="cd-code-label">Disarm phrase</span>
              {flag(codes.hasPasscode)}
            </div>
            <div className="cd-code">
              <span className="cd-code-label">Duress word</span>
              {flag(codes.hasDuressPhrase)}
            </div>
            {pinsRequired && (
              <div className="cd-code">
                <span className="cd-code-label">Duress PIN</span>
                {flag(codes.hasDuressPin)}
              </div>
            )}
            {pinsRequired &&
              (codes.pins || []).map((p, i) => (
                <div key={`${p.name}-${i}`} className="cd-code">
                  <span className="cd-code-label">
                    {p.name || `User ${i + 1}`}
                    {p.type === 'main' ? ' (main)' : ''}
                  </span>
                  {flag(true)}
                </div>
              ))}
          </div>
          <p className="cd-quiet" style={{ margin: '12px 0 0' }}>
            Codes are stored encrypted. Each reveal and each code sheet is recorded in the history.
            {view.codesViewedAt ? ` Last revealed ${whenText(view.codesViewedAt)}${view.codesViewedBy ? ` by ${view.codesViewedBy}` : ''}.` : ''}
          </p>
        </>
      ) : (
        <Empty
          icon="key"
          title="No codes yet"
          action={
            a.generate_codes && canEdit ? (
              <button type="button" className="secondary small" onClick={onGenerate} disabled={Boolean(busy)}>
                {busy === 'generate' ? 'Generating…' : 'Generate random codes'}
              </button>
            ) : null
          }
        >
          {canEdit ? 'The client chooses them in the portal. You can also enter the codes they give you, or generate random ones.' : closedReason}
        </Empty>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Notes for responders
// ---------------------------------------------------------------------------

function NotesCard({ view, canEdit, busy, onSave, notice }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const id = useId();
  async function save(e) {
    e.preventDefault();
    const r = validateNotes(text);
    if (!r.ok) return setError(r.errors.notes);
    setError('');
    const out = await onSave(r.value);
    if (out && out.ok) setEditing(false);
    else if (out && out.errors) setError(out.errors.notes || Object.values(out.errors)[0] || '');
  }
  return (
    <section className="card" aria-labelledby="cd-respnotes-title">
      <CardHead icon="message" title="Notes for responders" id="cd-respnotes-title" sub="Pets, gate codes, where to park">
        {!editing && canEdit && (
          <button
            type="button"
            className="secondary small"
            onClick={() => {
              setText(view.notes || '');
              setError('');
              setEditing(true);
            }}
            disabled={Boolean(busy)}
          >
            <Icon name="pen" size={14} /> {view.notes ? 'Edit notes' : 'Add notes'}
          </button>
        )}
      </CardHead>
      {notice}
      {editing ? (
        <form onSubmit={save} noValidate>
          <label htmlFor={id}>Notes ({text.length} of {NOTES_MAX} characters)</label>
          <textarea
            id={id}
            rows={4}
            value={text}
            maxLength={NOTES_MAX + 50}
            onChange={(ev) => setText(ev.target.value)}
            aria-invalid={error ? 'true' : undefined}
            aria-describedby={error ? `${id}-err` : undefined}
            disabled={busy === 'notes'}
          />
          <FieldError id={`${id}-err`}>{error}</FieldError>
          <div className="cd-actions">
            <button type="submit" disabled={busy === 'notes'}>
              {busy === 'notes' ? 'Saving…' : 'Save notes'}
            </button>
            <button type="button" className="secondary" onClick={() => setEditing(false)} disabled={busy === 'notes'}>
              Cancel
            </button>
          </div>
        </form>
      ) : view.notes ? (
        <p className="cd-pre">{view.notes}</p>
      ) : (
        <p className="cd-quiet" style={{ margin: 0 }}>
          No notes.
        </p>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Portal requests
// ---------------------------------------------------------------------------

function RequestsCard({ requests, busy, onHandled, tz }) {
  const list = (requests && requests.requests) || [];
  if (!list.length) return null;
  return (
    <section className="card" aria-labelledby="cd-requests-title">
      <CardHead icon="message" title="Requests from the portal" id="cd-requests-title" sub={requests.open ? `${requests.open} open` : 'All handled'} />
      <ul className="cd-reqs">
        {list.slice(0, 20).map((r) => (
          <li key={r.id} className="cd-req">
            <div style={{ minWidth: 0 }}>
              <div className="cd-req-title">
                {r.label}
                {r.handledAt ? <StatusChip tone="ok">Handled</StatusChip> : <StatusChip tone="warn">Open</StatusChip>}
              </div>
              {r.message && <div className="cd-req-msg">{r.message}</div>}
              <div className="cd-quiet" style={{ marginTop: 4 }}>
                {[r.from, whenText(r.at, tz)].filter(Boolean).join(' · ')}
                {r.handledAt ? ` · handled ${whenText(r.handledAt, tz)}${r.handledBy ? ` by ${r.handledBy}` : ''}` : ''}
              </div>
            </div>
            {!r.handledAt && (
              <div>
                <button type="button" className="secondary small" onClick={() => onHandled(r.id)} disabled={Boolean(busy)}>
                  {busy === `handled-${r.id}` ? 'Saving…' : 'Mark handled'}
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

// ---------------------------------------------------------------------------
// The panel
// ---------------------------------------------------------------------------

export default function SetupPanel({ d, tz, version, requests, onChanged, contactsElsewhere = false, children }) {
  const c = d.contract;
  const id = c._id;
  const canManage = useAuth().can('monitoring', 'manager');
  const [view, setView] = useState(null);
  const [loadErr, setLoadErr] = useState('');
  const [busy, setBusy] = useState('');
  const [notes, setNotes] = useState({}); // place → {tone, text}
  const [modal, setModal] = useState(null); // {title, intro, codes, holders, version}
  const [modalErr, setModalErr] = useState('');
  const [confirmGen, setConfirmGen] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    try {
      const v = await api.get(`/api/contracts/${id}/setup`);
      if (mounted.current) {
        setView(v);
        setLoadErr('');
      }
    } catch (e) {
      if (mounted.current) setLoadErr(staffErr(e));
    }
  }, [id]);
  useEffect(() => {
    load();
  }, [load, version]);

  const say = (place, tone, text) => setNotes((n) => ({ ...n, [place]: text ? { tone, text } : null }));
  const noticeFor = (place) =>
    notes[place] ? (
      <Notice tone={notes[place].tone} onDismiss={() => say(place, '', '')} className="cd-flash">
        {notes[place].text}
      </Notice>
    ) : null;

  async function run(kind, place, fn, okText) {
    setBusy(kind);
    say(place, '', '');
    try {
      const r = await fn();
      if (r && r.contractId) setView(r);
      const text = typeof okText === 'function' ? okText(r) : okText;
      if (text && typeof text === 'object') say(place, text.tone, text.text);
      else if (text) say(place, 'ok', text);
      onChanged && onChanged();
      return { ok: true, r };
    } catch (e) {
      const errors = e && e.status === 400 ? fieldErrors(e) : {};
      say(place, 'err', Object.keys(errors).length ? 'Nothing was saved. Check the fields marked below.' : sentence(staffErr(e)));
      return { ok: false, errors };
    } finally {
      if (mounted.current) setBusy('');
    }
  }

  const saveContacts = (list, consent) =>
    run('contacts', 'contacts', () => putJson(`/api/contracts/${id}/setup/contacts`, consent ? { contacts: list, consent: true } : { contacts: list }), (r) =>
      r && r.submitted ? 'Contacts saved. The setup is complete and the client was emailed to review it.' : 'Contacts saved.'
    );
  const saveCodes = (codes) =>
    run('codes', 'codes', () => putJson(`/api/contracts/${id}/setup/codes`, { codes }), (r) =>
      r && r.submitted ? `Codes saved as version ${r.version}. The setup is complete and the client was emailed to review it.` : `Codes saved as version ${(r && r.version) || ''}.`.replace(' .', '.')
    );
  const saveNotes = (text) => run('notes', 'notes', () => putJson(`/api/contracts/${id}/setup/notes`, { notes: text }), 'Notes saved.');
  const markSynced = () => run('synced', 'status', () => api.post(`/api/contracts/${id}/setup/mark-synced`, {}), 'Marked as copied to the monitoring centre.');
  const remind = () =>
    run('remind', 'status', () => api.post(`/api/contracts/${id}/setup/remind`, {}), (r) =>
      r && r.sent
        ? `Reminder emailed to ${plural(r.sent, 'person', 'people')}.`
        : { tone: 'warn', text: emailProblemText((r && r.reason) || '', { canManage, what: 'The reminder' }) }
    );
  async function handled(eventId) {
    setBusy(`handled-${eventId}`);
    say('requests', '', '');
    try {
      await api.post(`/api/contracts/${id}/requests/${eventId}/handled`, {});
      onChanged && onChanged();
    } catch (e) {
      say('requests', 'err', sentence(staffErr(e)));
    } finally {
      if (mounted.current) setBusy('');
    }
  }

  const holdersOf = (codes) => ((codes && codes.pins) || []).map((p) => ({ name: p.name, type: p.type }));
  const modalBase = () => ({
    account: (c.alarm && c.alarm.accountNumber) || '',
    number: c.number,
    homeowner: (d.client && d.client.householdName) || '',
  });
  async function reveal(intoModal) {
    setBusy('reveal');
    setModalErr('');
    say('codes', '', '');
    try {
      const r = await api.post(`/api/contracts/${id}/alarm/codes/reveal`, {});
      if (!mounted.current) return;
      setModal((m) => ({ ...modalBase(), ...(intoModal && m ? m : { title: 'Codes', intro: '' }), codes: r.codes, holders: holdersOf(r.codes), version: r.version }));
      onChanged && onChanged();
    } catch (e) {
      if (intoModal) setModalErr(sentence(staffErr(e)));
      else say('codes', 'err', sentence(staffErr(e)));
    } finally {
      if (mounted.current) setBusy('');
    }
  }
  async function generate() {
    setConfirmGen(false);
    const out = await run('generate', 'codes', () => api.post(`/api/contracts/${id}/alarm/codes/generate`, {}), 'Random codes generated.');
    if (out.ok && out.r && out.r.codes) {
      setModal({
        ...modalBase(),
        title: 'New codes',
        intro: 'Give these to the client now or open the code sheet. Afterwards they are only shown through Reveal, which is recorded.',
        codes: out.r.codes,
        holders: holdersOf(out.r.codes),
        version: out.r.version,
      });
      load();
    }
  }
  async function openSheet(verbal, place = 'status') {
    setBusy(verbal ? 'sheet' : 'sheet-nv');
    say(place, '', '');
    try {
      await pdfOpener(`/api/contracts/${id}/setup/code-sheet.pdf${verbal ? '' : '?verbal=0'}`);
    } catch (e) {
      if (place === 'modal') setModalErr(sentence(staffErr(e)));
      else say(place, 'err', sentence(staffErr(e)));
    } finally {
      if (mounted.current) setBusy('');
    }
  }
  async function openProof() {
    setBusy('proof');
    say('status', '', '');
    try {
      await pdfOpener(`/api/contracts/${id}/proof-of-monitoring.pdf`);
    } catch (e) {
      say('status', 'err', sentence(staffErr(e)));
    } finally {
      if (mounted.current) setBusy('');
    }
  }

  if (!view) {
    return (
      <section className="card" aria-busy={!loadErr}>
        {loadErr ? (
          <Notice tone="err">
            The setup could not be loaded: {loadErr}{' '}
            <button type="button" className="secondary small" onClick={load}>
              Try again
            </button>
          </Notice>
        ) : (
          <p className="cd-quiet" style={{ margin: 0 }} role="status">
            Loading the monitoring setup…
          </p>
        )}
      </section>
    );
  }

  const canEdit = Boolean(view.canEdit) && !view.purged;
  const closedReason =
    c.status === 'draft' || c.status === 'sent'
      ? 'The setup opens once the agreement is signed. The client then adds contacts and codes in the portal.'
      : c.isCurrent === false
        ? 'This agreement was replaced. The setup continues on the current agreement.'
        : 'The agreement has ended, so the setup can no longer be changed.';
  const sheet = view.codeSheet || {};
  const hasAccount = Boolean(c.alarm && c.alarm.accountNumber);
  // Staff rules (the staff route): codes and an account number.
  const sheetReason =
    c.isCurrent === false
      ? 'only for the current agreement.'
      : !(view.codes && view.codes.set)
        ? 'add the codes first.'
        : !hasAccount
          ? 'assign an account number first.'
          : '';
  // The sheet without spoken words prints the keypad PINs only: nothing to
  // print for a client with no PINs (monitoring only, none stored).
  const sheetHasPins = view.pinsRequired !== false || Boolean(view.codes && view.codes.pins && view.codes.pins.length);
  const proofReason = !['active', 'past_due'].includes(c.status)
    ? 'only while the agreement is active.'
    : c.isCurrent === false
      ? 'only for the current agreement.'
      : !hasAccount
        ? 'assign an account number first.'
        : !c.monitoringStartedAt
          ? 'mark the monitoring live first.'
          : '';
  const copied = view.status === 'needs_confirmation' && (view.contactsCount > 0 || (view.codes && view.codes.set));

  return (
    <div className="cd-stack">
      <section className="card" aria-labelledby="cd-setup-title">
        <CardHead icon="shield" title="Monitoring setup" id="cd-setup-title">
          <SetupStatusChip status={view.status} pendingSync={view.pendingSync} purged={view.purged} />
        </CardHead>
        {noticeFor('status')}
        {view.purged ? (
          <Empty icon="trash" title="The contacts and codes were deleted">
            They are deleted {LIMITS.retentionDays} days after an agreement ends{view.purgedAt ? ` (deleted ${whenText(view.purgedAt, tz)})` : ''}. Nothing can be shown or added.
          </Empty>
        ) : (
          <>
            {copied && (
              <Notice tone="info">
                Copied from the previous agreement. {c.status === 'draft' || c.status === 'sent' ? 'After signing, the client confirms them in the portal.' : 'The client confirms them in the portal.'}
              </Notice>
            )}
            {!canEdit && !copied && (
              <p className="cd-quiet" style={{ marginTop: 0 }}>
                {closedReason}
              </p>
            )}
            <KV
              items={[
                { label: 'Contacts', value: view.contactsCount ? plural(view.contactsCount, 'contact') : 'None yet' },
                { label: 'Codes', value: view.codes && view.codes.set ? `Set (version ${view.codes.version})` : 'Not set' },
                { label: 'Submitted', value: view.submittedAt ? `${whenText(view.submittedAt, tz)}${view.submittedBy ? ` by ${view.submittedBy}` : ''}` : 'Not yet' },
                {
                  label: 'Copied to the monitoring centre',
                  value: view.pendingSync ? 'Not yet (changed since)' : view.syncedAt ? `${whenText(view.syncedAt, tz)}${view.syncedBy ? ` by ${view.syncedBy}` : ''}` : 'Not yet',
                },
                { label: 'Code sheet in the portal', value: sheet.available ? 'Yes' : PORTAL_SHEET_TEXT[sheet.reason] || 'No', hide: !view.open },
                { label: 'Reminders sent', value: view.reminderCount ? `${view.reminderCount}${view.lastReminderAt ? `, last ${whenText(view.lastReminderAt, tz)}` : ''}` : 'None', hide: view.status === 'submitted' && !view.reminderCount },
              ]}
            />
            <div className="cd-actions">
              {(view.pendingSync || (view.status === 'submitted' && !view.syncedAt)) && (
                <button type="button" onClick={markSynced} disabled={Boolean(busy)}>
                  <Icon name="sync" size={15} /> {busy === 'synced' ? 'Saving…' : 'Mark synced'}
                </button>
              )}
              {view.open && view.status !== 'submitted' && (
                <button type="button" className="secondary" onClick={remind} disabled={Boolean(busy)}>
                  <Icon name="mail" size={15} /> {busy === 'remind' ? 'Sending…' : 'Send reminder'}
                </button>
              )}
              <button
                type="button"
                className="secondary"
                onClick={() => openSheet(true)}
                disabled={Boolean(busy) || Boolean(sheetReason)}
                aria-describedby={sheetReason ? 'cd-sheet-why' : undefined}
                title="Made on demand and never stored. Opening it is recorded in the history."
              >
                <Icon name="download" size={15} /> {busy === 'sheet' ? 'Opening…' : 'Code sheet'}
              </button>
              {!sheetReason && sheetHasPins && (
                <button type="button" className="secondary" onClick={() => openSheet(false)} disabled={Boolean(busy)} title="The PINs only, without the spoken code words">
                  {busy === 'sheet-nv' ? 'Opening…' : 'Code sheet without spoken words'}
                </button>
              )}
              <button type="button" className="secondary" onClick={openProof} disabled={Boolean(busy) || Boolean(proofReason)} aria-describedby={proofReason ? 'cd-proof-why' : undefined}>
                <Icon name="file" size={15} /> {busy === 'proof' ? 'Opening…' : 'Proof of monitoring'}
              </button>
            </div>
            {(sheetReason || proofReason) && (
              <p className="cd-quiet" style={{ margin: '8px 0 0' }}>
                {sheetReason && <span id="cd-sheet-why">Code sheet: {sheetReason} </span>}
                {proofReason && <span id="cd-proof-why">Proof of monitoring: {proofReason}</span>}
              </p>
            )}
          </>
        )}
      </section>

      {!view.purged && (
        <>
          <RequestsCard requests={requests} busy={busy} onHandled={handled} tz={tz} />
          {noticeFor('requests')}
          {!contactsElsewhere && <ContactsCard view={view} canEdit={canEdit} closedReason={closedReason} busy={busy} onSave={saveContacts} notice={noticeFor('contacts')} />}
          <CodesCard
            d={d}
            tz={tz}
            view={view}
            canEdit={canEdit}
            closedReason={closedReason}
            busy={busy}
            onSave={saveCodes}
            onReveal={() => reveal(false)}
            onGenerate={() => setConfirmGen(true)}
            notice={
              <>
                {noticeFor('codes')}
                {confirmGen && (
                  <div className="cd-notice is-warn" role="group" aria-label="Confirm generating codes" style={{ marginBottom: 16 }}>
                    <Icon name="alert" />
                    <div className="cd-notice-body">
                      <strong>Generate random codes?</strong> The client can still change them in the portal. The codes are shown once, for 60 seconds.
                      <div className="cd-actions" style={{ marginTop: 8 }}>
                        <button type="button" className="small" onClick={generate} disabled={Boolean(busy)}>
                          Generate codes
                        </button>
                        <button type="button" className="secondary small" onClick={() => setConfirmGen(false)} disabled={Boolean(busy)}>
                          Cancel
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </>
            }
          />
          <NotesCard view={view} canEdit={canEdit} busy={busy} onSave={saveNotes} notice={noticeFor('notes')} />
        </>
      )}
      {children}
      {modal && (
        <CodesModal
          {...modal}
          pinsRequired={view.pinsRequired !== false}
          error={modalErr}
          onClose={() => {
            setModal(null);
            setModalErr('');
          }}
          onHidden={() => setModal((m) => (m ? { ...m, codes: null } : m))}
          onShowAgain={() => reveal(true)}
          showAgainBusy={busy === 'reveal'}
          onOpenSheet={!sheetReason ? () => openSheet(true, 'modal') : undefined}
          sheetBusy={busy === 'sheet'}
        />
      )}
    </div>
  );
}
