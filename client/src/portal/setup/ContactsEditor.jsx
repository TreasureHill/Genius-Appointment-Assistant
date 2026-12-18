import { useEffect, useMemo, useRef, useState } from 'react';
import Icon from '../icons.jsx';
import { Spinner, describedBy, updateThenFocus } from '../ui.jsx';
import { LIMITS, validateContacts } from '../../lib/setupRules.js';
import { CHECK_FIELDS, ConsentCheck, FieldError, SetupIcon, readSaveError } from './parts.jsx';

// The emergency contacts form (§4.1, §4.2): up to 8 people in call order,
// each with a name, relationship, phone, email and whether they have a key;
// add, remove (with Undo), move up and down; the consent checkbox. Errors use
// the same rules and words as the server (lib/setupRules.js) and appear once
// a field was left or a save was tried. onSave({contacts, consent}) saves.

let keySeq = 0;
const newKey = () => `c${(keySeq += 1)}`;
const blank = () => ({ key: newKey(), name: '', relationship: '', phone: '', email: '', hasKeys: false });
const ORDINAL = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth'];

function rowsFrom(list) {
  const rows = (Array.isArray(list) ? list : []).map((c) => ({
    key: newKey(),
    name: c.name || '',
    relationship: c.relationship || '',
    phone: c.phone || '',
    email: c.email || '',
    hasKeys: c.hasKeys === true,
  }));
  return rows.length ? rows : [blank()];
}

const FIELDS = ['name', 'phone', 'relationship', 'email'];

export default function ContactsEditor({ initial, onSave, onCancel, saveLabel = 'Save contacts', busyLabel = 'Saving…', cancelLabel = 'Cancel', idPrefix = 'pt-ct', intro }) {
  const [rows, setRows] = useState(() => rowsFrom(initial));
  const [consent, setConsent] = useState(false);
  const [touched, setTouched] = useState({});
  const [showAll, setShowAll] = useState(false);
  const [serverErrors, setServerErrors] = useState({});
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState(false);
  const [live, setLive] = useState('');
  const [removed, setRemoved] = useState(null); // {row, index}
  const focusNext = useRef('');
  const consentRef = useRef(null);
  const addRef = useRef(null);
  const formErrorRef = useRef(null);

  // Move focus after the list changed (a new row's name, a moved row's
  // button, the next row after a removal).
  useEffect(() => {
    if (!focusNext.current) return;
    const el = document.getElementById(focusNext.current);
    focusNext.current = '';
    if (el && !el.disabled) el.focus();
    else if (addRef.current) addRef.current.focus();
  });

  const check = useMemo(() => validateContacts(rows), [rows]);
  // 'contacts.2.phone' → the row's key, so errors follow a row that moves.
  const clientErrors = useMemo(() => {
    const out = {};
    for (const [path, msg] of Object.entries(check.errors)) {
      const m = /^contacts\.(\d+)\.(\w+)$/.exec(path);
      if (m && rows[Number(m[1])]) out[`${rows[Number(m[1])].key}.${m[2]}`] = msg;
      else out[path] = msg;
    }
    return out;
  }, [check, rows]);

  const errorFor = (rowKey, field) => {
    const k = `${rowKey}.${field}`;
    return serverErrors[k] || (showAll || touched[k] ? clientErrors[k] || '' : '');
  };
  const consentError = serverErrors.consent || (showAll && !consent ? 'Confirm that your contacts agreed to be called' : '');
  const listError = serverErrors.contacts || (showAll ? clientErrors.contacts || '' : '');
  // "Check the highlighted fields" only while a field still shows a problem;
  // any other message stays until the next save.
  const fieldsInError = Object.values(serverErrors).some(Boolean) || (showAll && (Object.keys(clientErrors).length > 0 || !consent));
  const shownFormError = formError === CHECK_FIELDS && !fieldsInError ? '' : formError;

  function update(key, field, value) {
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, [field]: value } : r)));
    if (serverErrors[`${key}.${field}`]) {
      setServerErrors((e) => {
        const next = { ...e };
        delete next[`${key}.${field}`];
        return next;
      });
    }
  }
  const touch = (key, field) => setTouched((t) => (t[`${key}.${field}`] ? t : { ...t, [`${key}.${field}`]: true }));

  function add() {
    if (rows.length >= LIMITS.maxContacts) return;
    const row = blank();
    setRows((rs) => [...rs, row]);
    setRemoved(null);
    focusNext.current = `${idPrefix}-${row.key}-name`;
    setLive(`Contact ${rows.length + 1} added.`);
  }

  function remove(index) {
    const row = rows[index];
    setRows((rs) => rs.filter((_, i) => i !== index));
    setRemoved({ row, index });
    const next = rows[index + 1] || rows[index - 1];
    focusNext.current = next ? `${idPrefix}-${next.key}-name` : '';
    setLive(`${row.name.trim() || `Contact ${index + 1}`} removed.`);
  }

  function undo() {
    if (!removed) return;
    const { row, index } = removed;
    setRows((rs) => {
      const copy = [...rs];
      copy.splice(Math.min(index, copy.length), 0, row);
      return copy.slice(0, LIMITS.maxContacts);
    });
    setRemoved(null);
    focusNext.current = `${idPrefix}-${row.key}-name`;
    setLive(`${row.name.trim() || 'The contact'} is back in the list.`);
  }

  function move(index, dir) {
    const to = index + dir;
    if (to < 0 || to >= rows.length) return;
    const row = rows[index];
    setRows((rs) => {
      const copy = [...rs];
      copy.splice(index, 1);
      copy.splice(to, 0, row);
      return copy;
    });
    // Keep focus on the same button; at the end of the list, the other one.
    const atEdge = (dir < 0 && to === 0) || (dir > 0 && to === rows.length - 1);
    focusNext.current = `${idPrefix}-${row.key}-${atEdge ? (dir < 0 ? 'down' : 'up') : dir < 0 ? 'up' : 'down'}`;
    setLive(`${row.name.trim() || 'Contact'} is now number ${to + 1} of ${rows.length}.`);
  }

  // The first field with a problem, else the consent box, else the form message.
  function firstProblem(fieldErrs) {
    for (const r of rows) {
      for (const f of FIELDS) {
        if (fieldErrs[`${r.key}.${f}`]) {
          const el = document.getElementById(`${idPrefix}-${r.key}-${f}`);
          if (el) return el;
        }
      }
    }
    if (fieldErrs.consent && consentRef.current) return consentRef.current;
    return formErrorRef.current;
  }

  async function save(e) {
    e.preventDefault();
    if (busy) return;
    setShowAll(true);
    const errs = { ...clientErrors };
    if (!consent) errs.consent = 'Confirm that your contacts agreed to be called';
    if (Object.keys(errs).length) {
      updateThenFocus(() => setFormError(Object.keys(errs).length === 1 && errs.consent ? '' : CHECK_FIELDS), () => firstProblem(errs));
      return;
    }
    setBusy(true);
    setFormError('');
    setServerErrors({});
    try {
      await onSave({ contacts: check.value, consent: true });
      setBusy(false);
      setRemoved(null);
    } catch (err) {
      const r = readSaveError(err, 'Your contacts were not saved. Please try again.');
      // Server paths name rows by index (contacts.1.phone): map to keys.
      const mapped = {};
      for (const [path, msg] of Object.entries(r.fields)) {
        const m = /^contacts\.(\d+)\.(\w+)$/.exec(path);
        if (m && rows[Number(m[1])]) mapped[`${rows[Number(m[1])].key}.${m[2]}`] = msg;
        else mapped[path] = msg;
      }
      // Fields are enabled again before focus moves (they were disabled
      // while saving).
      updateThenFocus(() => {
        setServerErrors(mapped);
        setFormError(r.form);
        setBusy(false);
      }, () => firstProblem(mapped));
    }
  }

  const full = rows.length >= LIMITS.maxContacts;
  return (
    <form className="pt-setup-form" onSubmit={save} noValidate aria-label="Emergency contacts">
      {intro}
      {listError && (
        <p className="pt-inline-error" role="alert">
          <Icon name="alert" size={16} />
          <span>{listError}</span>
        </p>
      )}
      <ol className="pt-contact-rows">
        {rows.map((r, i) => {
          const id = (f) => `${idPrefix}-${r.key}-${f}`;
          const err = (f) => errorFor(r.key, f);
          const title = r.name.trim() || `Contact ${i + 1}`;
          return (
            <li key={r.key} className="pt-contact-row" aria-label={`Contact ${i + 1} of ${rows.length}`}>
              <div className="pt-contact-row-head">
                <span className="pt-contact-num" aria-hidden="true">
                  {i + 1}
                </span>
                <div className="pt-contact-row-title">
                  <p className="pt-contact-row-name">{title}</p>
                  <p className="pt-contact-row-order">Called {ORDINAL[i] || `number ${i + 1}`}</p>
                </div>
                <div className="pt-contact-row-tools">
                  <button type="button" id={id('up')} className="pt-icon-btn pt-setup-tool" onClick={() => move(i, -1)} disabled={busy || i === 0} aria-label={`Move ${title} up`} title="Move up">
                    <SetupIcon name="arrowUp" size={18} />
                  </button>
                  <button type="button" id={id('down')} className="pt-icon-btn pt-setup-tool" onClick={() => move(i, 1)} disabled={busy || i === rows.length - 1} aria-label={`Move ${title} down`} title="Move down">
                    <SetupIcon name="arrowDown" size={18} />
                  </button>
                  {rows.length > 1 && (
                    <button type="button" className="pt-btn pt-btn-ghost pt-btn-sm pt-setup-remove" onClick={() => remove(i)} disabled={busy} aria-label={`Remove ${title}`} title="Remove">
                      <SetupIcon name="trash" size={16} />
                      <span className="pt-setup-remove-text">Remove</span>
                    </button>
                  )}
                </div>
              </div>
              <div className="pt-contact-grid">
                <div className={`pt-field${err('name') ? ' has-error' : ''}`}>
                  <label className="pt-label" htmlFor={id('name')}>
                    Name
                  </label>
                  <input
                    id={id('name')}
                    className="pt-input"
                    value={r.name}
                    onChange={(e) => update(r.key, 'name', e.target.value)}
                    onBlur={() => touch(r.key, 'name')}
                    autoComplete="off"
                    maxLength={LIMITS.nameMax + 20}
                    aria-invalid={err('name') ? true : undefined}
                    aria-describedby={describedBy(id('name'), { error: Boolean(err('name')) })}
                    disabled={busy}
                  />
                  <FieldError id={`${id('name')}-error`}>{err('name')}</FieldError>
                </div>
                <div className={`pt-field${err('relationship') ? ' has-error' : ''}`}>
                  <label className="pt-label" htmlFor={id('relationship')}>
                    Relationship<span className="pt-optional"> (optional)</span>
                  </label>
                  <input
                    id={id('relationship')}
                    className="pt-input"
                    value={r.relationship}
                    onChange={(e) => update(r.key, 'relationship', e.target.value)}
                    onBlur={() => touch(r.key, 'relationship')}
                    autoComplete="off"
                    placeholder="Sister, neighbour, friend"
                    maxLength={LIMITS.relationshipMax + 20}
                    aria-invalid={err('relationship') ? true : undefined}
                    aria-describedby={describedBy(id('relationship'), { error: Boolean(err('relationship')) })}
                    disabled={busy}
                  />
                  <FieldError id={`${id('relationship')}-error`}>{err('relationship')}</FieldError>
                </div>
                <div className={`pt-field${err('phone') ? ' has-error' : ''}`}>
                  <label className="pt-label" htmlFor={id('phone')}>
                    Phone
                  </label>
                  <input
                    id={id('phone')}
                    className="pt-input"
                    type="tel"
                    inputMode="tel"
                    value={r.phone}
                    onChange={(e) => update(r.key, 'phone', e.target.value)}
                    onBlur={() => touch(r.key, 'phone')}
                    autoComplete="off"
                    placeholder="416-555-0100"
                    maxLength={LIMITS.phoneMax}
                    aria-invalid={err('phone') ? true : undefined}
                    aria-describedby={describedBy(id('phone'), { error: Boolean(err('phone')) })}
                    disabled={busy}
                  />
                  <FieldError id={`${id('phone')}-error`}>{err('phone')}</FieldError>
                </div>
                <div className={`pt-field${err('email') ? ' has-error' : ''}`}>
                  <label className="pt-label" htmlFor={id('email')}>
                    Email<span className="pt-optional"> (optional)</span>
                  </label>
                  <input
                    id={id('email')}
                    className="pt-input"
                    type="email"
                    inputMode="email"
                    value={r.email}
                    onChange={(e) => update(r.key, 'email', e.target.value)}
                    onBlur={() => touch(r.key, 'email')}
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    maxLength={LIMITS.emailMax}
                    aria-invalid={err('email') ? true : undefined}
                    aria-describedby={describedBy(id('email'), { error: Boolean(err('email')) })}
                    disabled={busy}
                  />
                  <FieldError id={`${id('email')}-error`}>{err('email')}</FieldError>
                </div>
              </div>
              <label className="pt-setup-key" htmlFor={id('keys')}>
                <input id={id('keys')} type="checkbox" checked={r.hasKeys} onChange={(e) => update(r.key, 'hasKeys', e.target.checked)} disabled={busy} />
                <span>
                  <Icon name="key" size={16} />
                  Has a key to my home
                </span>
              </label>
            </li>
          );
        })}
      </ol>

      <div className="pt-setup-addrow">
        <button type="button" ref={addRef} className="pt-btn pt-btn-secondary" onClick={add} disabled={busy || full} aria-describedby={`${idPrefix}-add-hint`}>
          <Icon name="plus" size={18} />
          <span>Add a contact</span>
        </button>
        <p className="pt-hint" id={`${idPrefix}-add-hint`}>
          {full ? `You have the most contacts we can take (${LIMITS.maxContacts}).` : `Up to ${LIMITS.maxContacts} people. We call them in this order.`}
        </p>
      </div>

      {removed && (
        <div className="pt-setup-undo">
          <span>
            {removed.row.name.trim() || 'A contact'} was removed. The change is kept when you save.
          </span>
          <button type="button" className="pt-btn pt-btn-ghost pt-btn-sm" onClick={undo} disabled={busy}>
            <SetupIcon name="undo" size={16} />
            <span>Undo</span>
          </button>
        </div>
      )}

      <ConsentCheck id={`${idPrefix}-consent`} checked={consent} onChange={(v) => { setConsent(v); if (serverErrors.consent) setServerErrors((e) => ({ ...e, consent: '' })); }} error={consentError} disabled={busy} inputRef={consentRef} />

      {shownFormError && (
        <p className="pt-inline-error" role="alert" tabIndex={-1} ref={formErrorRef}>
          <Icon name="alert" size={16} />
          <span>{shownFormError}</span>
        </p>
      )}

      <div className="pt-setup-actions">
        {onCancel && (
          <button type="button" className="pt-btn pt-btn-secondary" onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </button>
        )}
        <button type="submit" className="pt-btn pt-btn-primary" disabled={busy}>
          {busy ? <Spinner /> : <Icon name="check" size={18} />}
          <span>{busy ? busyLabel : saveLabel}</span>
        </button>
      </div>
      <span className="pt-sr-only" role="status" aria-live="polite">
        {live}
      </span>
    </form>
  );
}
