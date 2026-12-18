import { useEffect, useRef, useState } from 'react';
import Icon from '../icons.jsx';
import { errField, errText } from '../portalAuth.jsx';
import { sentence } from '../format.js';
import { Dialog, Field, PasswordInput, Spinner, describedBy, updateThenFocus } from '../ui.jsx';
import { MESSAGES } from '../../lib/setupRules.js';

// Pieces the setup page shares: the masked code input, the password check
// before showing or changing saved details, the contacts' consent, the
// server-error mapping and a few icons the shell's set does not have.
//
// Code values live only in component state while a form is open or a reveal
// is on screen. They are never logged, never put in a URL and never stored
// in the browser.

// The words of the agreement's emergency contacts clause (server
// templateDefaults.js): by adding someone, the homeowner confirms they agreed
// to be listed and called. The error text is setupRules' `consent` message.
export const CONSENT_LABEL = 'My contacts agreed to be listed and to be called about alarms at my home.';
export const CONSENT_HINT = 'We use their information only to verify alarms and respond to emergencies at your home, and we delete it when you remove the contact or when this agreement ends.';
export const PENDING_SYNC_TEXT = 'We will update the monitoring centre within 1 business day.';

const EXTRA_PATHS = {
  trash: ['M4.5 7h15', 'M9.5 7V5a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v2', 'M6.5 7l.8 12.1a1.5 1.5 0 0 0 1.5 1.4h6.4a1.5 1.5 0 0 0 1.5-1.4L17.5 7', 'M10 11v6', 'M14 11v6'],
  arrowUp: ['M12 19V5', 'm6.5 10.5 5.5-5.5 5.5 5.5'],
  arrowDown: ['M12 5v14', 'm6.5 13.5 5.5 5.5 5.5-5.5'],
  undo: ['M9 14 4.5 9.5 9 5', 'M4.5 9.5h10a5 5 0 0 1 0 10H11'],
};

/** The shell's icons plus trash, arrowUp, arrowDown and undo (same drawing style). */
export function SetupIcon({ name, size = 20, className = '' }) {
  const paths = EXTRA_PATHS[name];
  if (!paths) return <Icon name={name} size={size} className={className} />;
  return (
    <svg className={`pt-icon ${className}`.trim()} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" focusable="false" aria-hidden="true">
      {paths.map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}

// Text inputs masked with CSS where the browser can (no "save password?"
// prompt, no password-manager autofill of a disarm phrase into the sign-in
// form); a password-type input where it cannot.
const CAN_MASK_TEXT = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('-webkit-text-security', 'disc');

/**
 * A code input (disarm phrase, duress word, PIN) with Show / Hide. Never
 * autocompleted, corrected or spell-checked.
 */
export function SecretInput({ id, value, onChange, onBlur, shown, onToggle, invalid = false, describedById, numeric = false, disabled = false, inputRef, label }) {
  const masked = !shown;
  const type = masked && !CAN_MASK_TEXT ? 'password' : 'text';
  return (
    <div className={`pt-password pt-secret${numeric ? ' is-pin' : ''}`}>
      <input
        id={id}
        ref={inputRef}
        className={`pt-input${masked && CAN_MASK_TEXT ? ' pt-secret-masked' : ''}${numeric ? ' pt-secret-pin' : ''}`}
        type={type}
        value={value}
        onChange={onChange}
        onBlur={onBlur}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="none"
        spellCheck={false}
        data-lpignore="true"
        data-1p-ignore="true"
        data-form-type="other"
        inputMode={numeric ? 'numeric' : undefined}
        pattern={numeric ? '[0-9]*' : undefined}
        maxLength={numeric ? 4 : 60}
        aria-invalid={invalid || undefined}
        aria-describedby={describedById}
        disabled={disabled}
      />
      <button type="button" className="pt-password-toggle" onClick={onToggle} aria-pressed={shown} aria-controls={id} aria-label={`${shown ? 'Hide' : 'Show'} ${label}`} disabled={disabled}>
        <Icon name={shown ? 'eyeOff' : 'eye'} size={18} />
        <span className="pt-secret-toggle-text" aria-hidden="true">
          {shown ? 'Hide' : 'Show'}
        </span>
      </button>
    </div>
  );
}

/** The contacts' consent checkbox (required with every save of the contacts). */
export function ConsentCheck({ id, checked, onChange, error, disabled = false, inputRef }) {
  return (
    <div className={`pt-setup-consent${error ? ' has-error' : ''}`}>
      <label className="pt-check" htmlFor={id}>
        <input id={id} ref={inputRef} type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} disabled={disabled} aria-invalid={error ? true : undefined} aria-describedby={`${id}-hint${error ? ` ${id}-error` : ''}`} />
        <span className="pt-check-text">
          <span className="pt-check-label">{CONSENT_LABEL}</span>
          <span className="pt-hint" id={`${id}-hint`}>
            {CONSENT_HINT}
          </span>
        </span>
      </label>
      {error && (
        <p className="pt-field-error" id={`${id}-error`}>
          <Icon name="alert" size={16} />
          <span>{error}</span>
        </p>
      )}
    </div>
  );
}

/** The form message while fields show their own problems. */
export const CHECK_FIELDS = 'Check the highlighted fields.';

/**
 * A server error → {fields: {'contacts.0.phone': message, …}, form: sentence}.
 * validation_failed carries every problem; consent_required and
 * wrong_password point at their field.
 */
export function readSaveError(err, fallback = 'Your changes were not saved. Please try again.') {
  const data = (err && err.data) || {};
  const code = data.error || (err && err.message) || '';
  const fields = {};
  if (code === 'validation_failed') {
    for (const p of Array.isArray(data.problems) ? data.problems : []) {
      if (p && p.field && !fields[p.field]) fields[p.field] = String(p.message || '');
    }
    if (!Object.keys(fields).length && data.field) fields[data.field] = String(data.message || '');
    return { code, fields, form: CHECK_FIELDS };
  }
  if (code === 'consent_required') return { code, fields: { consent: MESSAGES.consent }, form: '' };
  if (code === 'wrong_password') return { code, fields: { [errField(err) || 'password']: 'That password is not right.' }, form: '' };
  return { code, fields, form: errText(err, fallback) };
}

/**
 * "Enter your password" before showing or changing saved details. onConfirm
 * receives the password and returns a promise; a wrong password keeps the
 * dialog open with the reason, anything else is shown as a sentence.
 */
export function PasswordDialog({ title, description, confirmLabel, busyLabel = 'Checking…', icon = 'lock', onClose, onConfirm }) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState({ field: '', text: '' });
  const pwRef = useRef(null);
  const live = useRef(true);
  // Set on every mount (React runs effects twice in development).
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  async function submit() {
    if (!password) {
      setError({ field: 'password', text: 'Enter your password.' });
      if (pwRef.current) pwRef.current.focus();
      return;
    }
    setBusy(true);
    setError({ field: '', text: '' });
    try {
      await onConfirm(password);
      return; // the parent closes the dialog
    } catch (err) {
      if (!live.current) return;
      const code = (err && err.data && err.data.error) || (err && err.message) || '';
      const field = code === 'wrong_password' || (code === 'validation_failed' && errField(err) === 'password') ? 'password' : '';
      // The password is asked again, so focus goes back to it.
      updateThenFocus(() => {
        setError({ field, text: field ? (code === 'wrong_password' ? 'That password is not right. Try again.' : 'Enter your password.') : errText(err) });
        setPassword('');
        setBusy(false);
      }, pwRef);
    }
  }

  const pwError = error.field === 'password' ? error.text : '';
  const formError = !error.field ? error.text : '';
  return (
    <Dialog
      title={title}
      description={description}
      onClose={onClose}
      busy={busy}
      onSubmit={submit}
      initialFocus={pwRef}
      size="sm"
      footer={
        <>
          <button type="button" className="pt-btn pt-btn-secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="pt-btn pt-btn-primary" disabled={busy}>
            {busy ? <Spinner /> : <Icon name={icon} size={18} />}
            <span>{busy ? busyLabel : confirmLabel}</span>
          </button>
        </>
      }
    >
      <Field id="pt-setup-pw" label="Your portal password" hint="We ask for it to keep your contacts and codes private." error={pwError}>
        <PasswordInput
          id="pt-setup-pw"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          invalid={Boolean(pwError)}
          describedById={describedBy('pt-setup-pw', { hint: true, error: Boolean(pwError) })}
          inputRef={pwRef}
          disabled={busy}
        />
      </Field>
      {formError && (
        <p className="pt-inline-error" role="alert">
          <Icon name="alert" size={16} />
          <span>{sentence(formError)}</span>
        </p>
      )}
    </Dialog>
  );
}

/** Seconds left until `until` (a Date or ISO string), ticking every second; 0 when past or missing. */
export function useSecondsLeft(until) {
  const target = until ? new Date(until).getTime() : 0;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!target) return undefined;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [target]);
  if (!target) return 0;
  return Math.max(0, Math.ceil((target - now) / 1000));
}

/** "1:05" for 65 seconds. */
export function clock(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** A small label row: a field label on the left, an action (Suggest) on the right. */
export function LabelRow({ htmlFor, label, optional = false, action }) {
  return (
    <div className="pt-label-row">
      <label className="pt-label" htmlFor={htmlFor}>
        {label}
        {optional && <span className="pt-optional"> (optional)</span>}
      </label>
      {action}
    </div>
  );
}

/** The error line under a control (same look as Field's). */
export function FieldError({ id, children }) {
  if (!children) return null;
  return (
    <p className="pt-field-error" id={id}>
      <Icon name="alert" size={16} />
      <span>{children}</span>
    </p>
  );
}
