import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { PortalAuthFrame } from './PortalShell.jsx';
import { useBrand, usePortalTitle } from './portalAuth.jsx';

// The server answers the same way whether or not the email has an account,
// and so does this page: after submit it always shows the same message, even
// on a network error, so the page can't be used to probe for accounts.
// Someone who never set a password gets a fresh "create your password" link
// (same page as the welcome email), so this doubles as "create a password".
export default function PortalForgot() {
  const brand = useBrand();
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);

  usePortalTitle('Reset password');

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    try {
      await api.post('/api/portal/auth/forgot', { email: email.trim() });
    } catch {
      /* same answer either way (see above) */
    } finally {
      setBusy(false);
      setSent(true);
    }
  }

  return (
    <PortalAuthFrame onSubmit={submit} label="Reset your password">
      <h1>Reset or create your password</h1>
      {sent ? (
        <>
          <div className="success" role="status">
            If that email has a {brand.companyName} account, a link is on its way.
          </div>
          <p className="muted portal-auth-foot">
            A reset link works for one hour; a first-time "create your password" link for seven days. Check your spam folder if it hasn't arrived
            in a few minutes.
          </p>
        </>
      ) : (
        <>
          <div className="sub">Enter the email address on your monitoring agreement and we'll email you a link to set your password.</div>
          <label htmlFor="portal-forgot-email">Email</label>
          <input id="portal-forgot-email" type="email" autoComplete="email" inputMode="email" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus required />
          <button type="submit" disabled={busy} className="portal-wide">
            {busy ? 'Sending…' : 'Email me a link'}
          </button>
        </>
      )}
      <div className="portal-auth-links">
        <Link to="/portal/login">Back to log in</Link>
      </div>
    </PortalAuthFrame>
  );
}
