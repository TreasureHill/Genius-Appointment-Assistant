import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import Icon from './icons.jsx';
import { papi } from './portalApi.js';
import { PortalAuthFrame } from './PortalShell.jsx';
import { errText, useBrand, usePortalTitle } from './portalAuth.jsx';
import { sentence } from './format.js';
import { Spinner, updateThenFocus } from './ui.jsx';

// /portal/forgot — reset a password, or create one (someone who never set a
// password gets a fresh "create your password" link). The server answers the
// same way whether or not the email has an account, and so does this page.
// Only a refusal to send (too many requests) or a network failure keeps the
// form, with a sentence saying so.

export default function PortalForgot() {
  const brand = useBrand();
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const inputRef = useRef(null);
  const doneRef = useRef(null);
  usePortalTitle('Reset your password');

  useEffect(() => {
    if (sent && doneRef.current) doneRef.current.focus();
  }, [sent]);

  async function submit(e) {
    e.preventDefault();
    setError('');
    const value = email.trim();
    if (!value || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      setError(value ? 'Enter a complete email address, like jane@example.com.' : 'Enter your email address.');
      if (inputRef.current) inputRef.current.focus();
      return;
    }
    setBusy(true);
    try {
      const r = await papi.post('/api/portal/auth/forgot', { email: value });
      setSent(sentence(r && r.message) || `If ${brand.companyName} has an account for that email, a link is on its way.`);
    } catch (err) {
      if (err.status === 429 || err.status === 0 || !err.status) {
        // The field is enabled again before focus goes back to it.
        updateThenFocus(() => {
          setError(errText(err, 'Too many requests. Please wait a few minutes and try again.'));
          setBusy(false);
        }, inputRef);
        return;
      } else {
        // Same answer whatever happened, so the page cannot be used to check for accounts.
        setSent(`If ${brand.companyName} has an account for that email, a link is on its way.`);
      }
    }
    setBusy(false);
  }

  if (sent) {
    return (
      <PortalAuthFrame label="Check your email">
        <span className="pt-auth-badge" aria-hidden="true">
          <Icon name="mail" size={26} />
        </span>
        <h1 className="pt-auth-title" tabIndex={-1} ref={doneRef}>
          Check your email
        </h1>
        <p className="pt-auth-sub" role="status">
          {sent}
        </p>
        <ul className="pt-auth-list">
          <li>A reset link works for one hour. A first “create your password” link works for seven days.</li>
          <li>Nothing after a few minutes? Check your spam or junk folder.</li>
        </ul>
        <Link to="/portal/login" className="pt-btn pt-btn-secondary pt-btn-block">
          <Icon name="chevronLeft" size={18} />
          <span>Back to sign in</span>
        </Link>
        <button
          type="button"
          className="pt-btn pt-btn-ghost pt-btn-block"
          onClick={() => {
            setSent('');
            setEmail('');
          }}
        >
          Use a different email
        </button>
      </PortalAuthFrame>
    );
  }

  return (
    <PortalAuthFrame onSubmit={submit} label="Reset your password">
      <h1 className="pt-auth-title">Reset or create your password</h1>
      <p className="pt-auth-sub">Enter the email address on your monitoring agreement. We will email you a link to choose a password.</p>
      <div className={`pt-field${error ? ' has-error' : ''}`}>
        <label className="pt-label" htmlFor="portal-forgot-email">
          Email
        </label>
        <input
          id="portal-forgot-email"
          ref={inputRef}
          className="pt-input"
          type="email"
          autoComplete="email"
          inputMode="email"
          autoCapitalize="none"
          spellCheck={false}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? 'portal-forgot-error' : undefined}
          autoFocus
          required
          disabled={busy}
        />
        {error && (
          <p className="pt-field-error" id="portal-forgot-error" role="alert">
            <Icon name="alert" size={16} />
            <span>{error}</span>
          </p>
        )}
      </div>
      <button type="submit" className="pt-btn pt-btn-primary pt-btn-block pt-btn-lg" disabled={busy}>
        {busy ? <Spinner /> : null}
        <span>{busy ? 'Sending…' : 'Email me a link'}</span>
      </button>
      <Link to="/portal/login" className="pt-btn pt-btn-ghost pt-btn-block">
        <Icon name="chevronLeft" size={18} />
        <span>Back to sign in</span>
      </Link>
    </PortalAuthFrame>
  );
}
