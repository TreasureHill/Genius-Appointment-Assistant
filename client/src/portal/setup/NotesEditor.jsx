import { useRef, useState } from 'react';
import Icon from '../icons.jsx';
import { Spinner, updateThenFocus } from '../ui.jsx';
import { NOTES_MAX, validateNotes } from '../../lib/setupRules.js';
import { FieldError, readSaveError } from './parts.jsx';

// Notes for responders (§4.1: pets, which door, a side gate; ≤ 500
// characters). Codes never go here: the page says so above the box.
// onSave(notes) saves; an unchanged box calls onUnchanged instead when given
// (the setup steps just move on).

export default function NotesEditor({ initial = '', onSave, onUnchanged, onCancel, saveLabel = 'Save notes', busyLabel = 'Saving…', cancelLabel = 'Cancel', idPrefix = 'pt-nt', intro }) {
  const [notes, setNotes] = useState(initial || '');
  const [error, setError] = useState('');
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState(false);
  const boxRef = useRef(null);
  const formErrorRef = useRef(null);
  const id = `${idPrefix}-notes`;
  const count = notes.length;
  const tooLong = count > NOTES_MAX;
  const shownError = error || (tooLong ? validateNotes(notes).errors.notes || '' : '');

  async function save(e) {
    e.preventDefault();
    if (busy) return;
    const r = validateNotes(notes);
    if (!r.ok) {
      setError(r.errors.notes);
      if (boxRef.current) boxRef.current.focus();
      return;
    }
    if (onUnchanged && r.value === String(initial || '').trim()) {
      onUnchanged();
      return;
    }
    setBusy(true);
    setError('');
    setFormError('');
    try {
      await onSave(r.value);
      setBusy(false);
    } catch (err) {
      const s = readSaveError(err, 'Your notes were not saved. Please try again.');
      // The box is enabled again before focus moves (it was disabled while saving).
      updateThenFocus(() => {
        setError(s.fields.notes || '');
        setFormError(s.fields.notes ? '' : s.form);
        setBusy(false);
      }, () => (s.fields.notes ? boxRef.current : formErrorRef.current));
    }
  }

  return (
    <form className="pt-setup-form" onSubmit={save} noValidate aria-label="Notes for responders">
      {intro}
      <p className="pt-setup-never" id={`${id}-never`}>
        <Icon name="lock" size={16} />
        <span>Never type your alarm codes, PINs or disarm phrase here.</span>
      </p>
      <div className={`pt-field${shownError ? ' has-error' : ''}`}>
        <label className="pt-label" htmlFor={id}>
          Notes for responders<span className="pt-optional"> (optional)</span>
        </label>
        <textarea
          id={id}
          ref={boxRef}
          className="pt-input pt-textarea"
          value={notes}
          onChange={(e) => {
            setNotes(e.target.value);
            if (error) setError('');
          }}
          rows={5}
          autoComplete="off"
          placeholder="For example: a friendly dog in the backyard, use the side gate, the key box is by the garage."
          aria-invalid={shownError ? true : undefined}
          aria-describedby={`${id}-never ${id}-hint${shownError ? ` ${id}-error` : ''}`}
          disabled={busy}
        />
        <p className="pt-hint pt-hint-row" id={`${id}-hint`}>
          <span>Pets, which door to use, a gate or anything that helps a guard or the fire department.</span>
          <span className={count > NOTES_MAX - 50 ? 'pt-count is-near' : 'pt-count'}>
            {count} of {NOTES_MAX}
          </span>
        </p>
        <FieldError id={`${id}-error`}>{shownError}</FieldError>
      </div>

      {formError && (
        <p className="pt-inline-error" role="alert" tabIndex={-1} ref={formErrorRef}>
          <Icon name="alert" size={16} />
          <span>{formError}</span>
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
    </form>
  );
}
