import { useEffect, useRef, useState } from 'react';
import { useAuth } from '../auth.jsx';
import { PASSWORD_MIN, authErrorText, charCount, isOneRepeatedChar, passwordProblem } from '../access.js';
import './access.css';

// Current + new + confirm, checked against the server rule as you type
// (at least 10 characters, not one character repeated, not the username),
// then POST /api/auth/change-password through auth.changePassword, which
// re-reads the profile (clearing mustChangePassword). Used by the forced
// "Set your password" screen and the Account page.

let seq = 0;

function RuleIcon({ ok }) {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {ok ? <path d="M20 6L9 17l-5-5" /> : <circle cx="12" cy="12" r="3.5" />}
    </svg>
  );
}

export default function ChangePasswordForm({ username, currentLabel = 'Current password', submitLabel = 'Change password', busyLabel = 'Saving…', autoFocus = false, onDone, children }) {
  const { changePassword } = useAuth();
  const [ids] = useState(() => {
    seq += 1;
    return `ax-pw-${seq}`;
  });
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [show, setShow] = useState(false);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const firstRef = useRef(null);

  useEffect(() => {
    if (autoFocus && firstRef.current) firstRef.current.focus();
  }, [autoFocus]);

  const uname = String(username || '').trim().toLowerCase();
  const rules = [
    { key: 'len', ok: charCount(next) >= PASSWORD_MIN, text: `At least ${PASSWORD_MIN} characters` },
    { key: 'rep', ok: next.length > 0 && !isOneRepeatedChar(next), text: 'Not one character repeated' },
    { key: 'user', ok: next.length > 0 && next.trim().toLowerCase() !== uname, text: 'Not your username' },
    { key: 'match', ok: next.length > 0 && next === confirm, text: 'Both new passwords match' },
  ];

  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    const problem = !current ? `Enter your ${currentLabel.toLowerCase()}.` : passwordProblem(next, username) || (next !== confirm ? 'The two new passwords do not match.' : next === current ? 'Choose a password different from the current one.' : null);
    if (problem) {
      setErr(problem);
      return;
    }
    setBusy(true);
    setErr('');
    try {
      await changePassword(current, next);
      setCurrent('');
      setNext('');
      setConfirm('');
      if (onDone) onDone();
    } catch (ex) {
      const code = (ex && ex.data && ex.data.error) || (ex && ex.message) || '';
      setErr(code === 'invalid_credentials' ? `The ${currentLabel.toLowerCase()} is not correct.` : authErrorText(ex));
    } finally {
      setBusy(false);
    }
  }

  const type = show ? 'text' : 'password';
  return (
    <form className="ax-pw-form" onSubmit={submit} noValidate>
      {/* Lets password managers file the new password under the right account. */}
      <input type="text" name="username" autoComplete="username" value={username || ''} readOnly hidden />
      <label htmlFor={`${ids}-cur`}>{currentLabel}</label>
      <input id={`${ids}-cur`} ref={firstRef} type={type} autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} disabled={busy} />
      <label htmlFor={`${ids}-new`}>New password</label>
      <input id={`${ids}-new`} type={type} autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} disabled={busy} aria-describedby={`${ids}-rules`} />
      <label htmlFor={`${ids}-confirm`}>Confirm new password</label>
      <input id={`${ids}-confirm`} type={type} autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} disabled={busy} />
      <ul className="ax-rules" id={`${ids}-rules`} aria-label="Password rules">
        {rules.map((r) => (
          <li key={r.key} className={r.ok ? 'is-ok' : ''}>
            <RuleIcon ok={r.ok} />
            <span>{r.text}</span>
            <span className="ax-sr-only">{r.ok ? ' (done)' : ' (not yet)'}</span>
          </li>
        ))}
      </ul>
      <label className="ax-check">
        <input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} /> Show passwords
      </label>
      {err && (
        <div className="error" role="alert">
          {err}
        </div>
      )}
      <div className="ax-pw-actions">
        <button type="submit" disabled={busy}>
          {busy ? busyLabel : submitLabel}
        </button>
        {children}
      </div>
    </form>
  );
}
