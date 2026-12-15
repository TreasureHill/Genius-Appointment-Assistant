import { useEffect, useState } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../auth.jsx';
import { authErrorText, canVisit, returnPathAfterLogin } from '../access.js';

export default function Login() {
  const { user, login, notice, clearNotice } = useAuth();
  const [username, setU] = useState('');
  const [password, setP] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const nav = useNavigate();
  const location = useLocation();
  // Where the auth guard bounced the user from (deep link, bookmark, shared
  // URL; DocuSign's consent return goes to Alarm Monitoring settings ›
  // Integrations). Fall back to the start page when they came to /login
  // directly, or when the page is not one this account can open (e.g.
  // someone else was signed in on this browser before).
  const from = returnPathAfterLogin(location.state?.from);
  const target = (u) => (u && canVisit(u, from) ? from : '/');

  useEffect(() => {
    if (user) nav(target(user), { replace: true });
  }, [user]); // eslint-disable-line react-hooks/exhaustive-deps

  async function submit(e) {
    e.preventDefault();
    if (!username.trim() || !password) {
      setErr('Enter your username and password.');
      return;
    }
    setErr('');
    setBusy(true);
    try {
      const me = await login(username.trim(), password);
      nav(target(me), { replace: true });
    } catch (ex) {
      setErr(authErrorText(ex, 'Sign-in failed. Try again.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login-page">
      <form className="login-card" onSubmit={submit} noValidate>
        <h1>Genius Appointment Assistant</h1>
        <div className="sub">Sign in to Genius Appointments and Alarm Monitoring.</div>
        {notice && (
          <div className="login-notice" role="status">
            {notice}
          </div>
        )}
        <label htmlFor="login-username">Username or email</label>
        <input
          id="login-username"
          value={username}
          onChange={(e) => {
            setU(e.target.value);
            if (notice) clearNotice();
          }}
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          autoFocus
        />
        <label htmlFor="login-password">Password</label>
        <input id="login-password" type="password" value={password} onChange={(e) => setP(e.target.value)} autoComplete="current-password" />
        {err && (
          <div className="error" role="alert">
            {err}
          </div>
        )}
        <button type="submit" disabled={busy} style={{ width: '100%', marginTop: 16 }}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
        <div className="login-foot">Forgot your password? Ask an admin to reset it.</div>
      </form>
    </div>
  );
}
