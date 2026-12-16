import { useAuth } from '../auth.jsx';
import ChangePasswordForm from '../components/ChangePasswordForm.jsx';
import { SessionNotice } from '../components/Access.jsx';
import '../components/access.css';

// Shown on every staff route while user.mustChangePassword is true (a new
// account or a password an admin reset): the server refuses everything else
// with 403 password_change_required until the user picks their own password.
export default function SetPassword() {
  const { user, logout } = useAuth();
  const first = String(user.name || '').trim().split(/\s+/)[0];
  return (
    <div className="login-page">
      <div className="login-card ax-setpw" role="main">
        <div className="ax-setpw-mark" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="7.5" cy="15.5" r="4.5" />
            <path d="M10.7 12.3L21 2M16 7l3 3M13 10l3 3" />
          </svg>
        </div>
        <h1>Set your password</h1>
        <div className="sub">
          {first ? `Welcome, ${first}. ` : 'Welcome. '}Your account <strong>{user.username}</strong> was given a temporary password by an admin. Choose your own
          password to continue.
        </div>
        <SessionNotice compact />
        <ChangePasswordForm username={user.username} currentLabel="Temporary password" submitLabel="Set password and continue" busyLabel="Setting password…" autoFocus />
        <div className="ax-setpw-foot">
          Not you?{' '}
          <button type="button" className="ax-linkbtn" onClick={logout}>
            Sign out
          </button>
        </div>
      </div>
    </div>
  );
}
