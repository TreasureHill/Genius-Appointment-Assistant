import { useRef, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import Icon from './icons.jsx';
import { PortalAuthFrame } from './PortalShell.jsx';
import { errText, isPayScope, safeReturnPath, useBrand, usePortalAuth, usePortalTitle } from './portalAuth.jsx';
import { Notice, PasswordInput, Spinner, updateThenFocus } from './ui.jsx';

// /portal/login. `?next=` (a portal page the session was lost on, kept by
// PortalProtected and the session-expiry handler) is sent to the server and
// followed after signing in. A signed-in homeowner goes straight on; a
// pay-link session (scope 'pay') still sees the form, since signing in is
// how it becomes a full account.

const NOTICES = {
  expired: { tone: 'info', title: 'Your session has ended', text: 'For your security, you were signed out. Sign in again to continue where you left off.' },
  signed_out: { tone: 'ok', title: 'You are signed out', text: '' },
  signed_out_all: { tone: 'ok', title: 'You are signed out on every device', text: 'Payment links we emailed you no longer work. Sign in here whenever you need your account.' },
};

export default function PortalLogin() {
  const { me, loading, login, notice } = usePortalAuth();
  const brand = useBrand();
  const nav = useNavigate();
  const location = useLocation();
  const [params] = useSearchParams();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pwRef = useRef(null);
  const emailRef = useRef(null);
  usePortalTitle('Sign in');

  // Where to go afterwards: ?next=, or (older links) router state.
  const stateFrom = location.state && location.state.from ? `${location.state.from.pathname || ''}${location.state.from.search || ''}` : '';
  const next = safeReturnPath(params.get('next') || '') || safeReturnPath(stateFrom);

  if (!loading && me && !isPayScope(me) && !busy) return <Navigate to={next || '/portal'} replace />;

  async function submit(e) {
    e.preventDefault();
    setError('');
    if (!email.trim() || !password) {
      setError(!email.trim() ? 'Enter your email address.' : 'Enter your password.');
      const el = !email.trim() ? emailRef.current : pwRef.current;
      if (el) el.focus();
      return;
    }
    setBusy(true);
    try {
      const r = await login(email.trim(), password, next || undefined);
      nav(next || safeReturnPath(r && r.next) || '/portal', { replace: true });
    } catch (err) {
      updateThenFocus(() => {
        setError(errText(err, 'You could not be signed in. Please try again.'));
        setPassword('');
        setBusy(false);
      }, pwRef);
    }
  }

  const n = NOTICES[notice];
  const payScope = isPayScope(me);
  return (
    <PortalAuthFrame onSubmit={submit} label="Sign in">
      <h1 className="pt-auth-title">Sign in</h1>
      <p className="pt-auth-sub">Your home monitoring account: plan, payments, documents and emergency details.</p>

      {n && !payScope && (
        <Notice tone={n.tone} title={n.title} quiet>
          {n.text ? <p>{n.text}</p> : null}
        </Notice>
      )}
      {payScope && (
        <Notice tone="info" title="You opened a payment link" quiet>
          <p>Sign in with your password to see your whole account: receipts, documents and your card.</p>
        </Notice>
      )}

      <div className="pt-field">
        <label className="pt-label" htmlFor="portal-email">
          Email
        </label>
        <input
          id="portal-email"
          ref={emailRef}
          className="pt-input"
          type="email"
          autoComplete="username"
          inputMode="email"
          autoCapitalize="none"
          spellCheck={false}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          autoFocus
          required
          disabled={busy}
        />
      </div>
      <div className="pt-field">
        <div className="pt-label-row">
          <label className="pt-label" htmlFor="portal-password">
            Password
          </label>
          <Link to="/portal/forgot" className="pt-link pt-label-link">
            Forgot your password?
          </Link>
        </div>
        <PasswordInput id="portal-password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" inputRef={pwRef} disabled={busy} invalid={Boolean(error)} describedById={error ? 'pt-login-error' : undefined} />
      </div>

      {error && (
        <p className="pt-inline-error" role="alert" id="pt-login-error">
          <Icon name="alert" size={16} />
          <span>{error}</span>
        </p>
      )}

      <button type="submit" className="pt-btn pt-btn-primary pt-btn-block pt-btn-lg" disabled={busy}>
        {busy ? <Spinner /> : null}
        <span>{busy ? 'Signing in…' : 'Sign in'}</span>
      </button>

      <div className="pt-auth-divider" role="presentation" />
      <p className="pt-auth-foot">
        <strong>First time here?</strong> Use the “Create your password” link in the email from {brand.companyName}. Lost it?{' '}
        <Link to="/portal/forgot" className="pt-link">
          Get a new link
        </Link>
        .
      </p>
    </PortalAuthFrame>
  );
}
