import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../auth.jsx';
import { useTimezone } from '../timezone.jsx';
import { fmtDateTime, relativeTime } from '../time';
import { MODULES, MODULE_LABEL, ROLE_LABEL } from '../access.js';
import ChangePasswordForm from '../components/ChangePasswordForm.jsx';
import { LevelBadge, UserAvatar } from './Users.jsx';
import '../components/access.css';

// /account: who you are signed in as, what you can open, and your password.
// Name, email, role and access are changed by an admin on the Users page.
export default function Account() {
  const { user, isAdmin } = useAuth();
  const { timezone: tz } = useTimezone();
  const [done, setDone] = useState('');
  const display = user.name || user.username;

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 style={{ margin: 0 }}>Account</h1>
          <div className="muted" style={{ fontSize: 13 }}>
            Your profile, your access and your password.
          </div>
        </div>
      </div>

      <div className="ax-account-grid">
        <div className="card">
          <div className="ax-profile">
            <UserAvatar user={user} size="lg" />
            <div style={{ minWidth: 0 }}>
              <div className="ax-profile-name">{display}</div>
              {(user.name || user.email) && <div className="muted ax-profile-sub">{[user.name ? user.username : '', user.email].filter(Boolean).join(' · ')}</div>}
            </div>
            <span className={`badge ${isAdmin ? 'ax-role-admin' : 'pending'}`} style={{ marginLeft: 'auto' }}>
              {ROLE_LABEL[user.role] || 'Member'}
            </span>
          </div>

          <dl className="ax-dl">
            <dt>Username</dt>
            <dd>{user.username}</dd>
            <dt>Email</dt>
            <dd>{user.email || <span className="muted">Not set</span>}</dd>
            {MODULES.map((m) => (
              <div key={m} style={{ display: 'contents' }}>
                <dt>{MODULE_LABEL[m]}</dt>
                <dd>
                  <LevelBadge level={user.modules[m]} />
                </dd>
              </div>
            ))}
            <dt>Last sign-in</dt>
            <dd>
              {user.lastLoginAt ? (
                <span title={fmtDateTime(user.lastLoginAt, tz)}>
                  {fmtDateTime(user.lastLoginAt, tz)} <span className="muted">({relativeTime(user.lastLoginAt)})</span>
                </span>
              ) : (
                <span className="muted">This session</span>
              )}
            </dd>
          </dl>
          <p className="muted ax-note">
            {isAdmin ? (
              <>
                Admins manage both modules, the users and the system actions. Change names, emails and access on the <Link to="/users">Users</Link> page.
              </>
            ) : (
              'To change your name, email or access, ask an admin.'
            )}
          </p>
        </div>

        <div className="card">
          <h2 style={{ marginTop: 0 }}>Change password</h2>
          <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
            Changing your password signs you out on every other device; this one stays signed in.
          </p>
          {done && (
            <div className="success" role="status">
              {done}
            </div>
          )}
          <ChangePasswordForm username={user.username} onDone={() => setDone('Password changed. Other devices were signed out.')} />
        </div>
      </div>
    </div>
  );
}
