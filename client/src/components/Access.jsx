import { Link } from 'react-router-dom';
import { useAuth } from '../auth.jsx';
import { MODULE_HOME, MODULE_LABEL, accessSummary, canAccess } from '../access.js';
import './access.css';

// Route guards and the friendly pages behind them (design §5 "Guards"):
//   <RequireAccess module="monitoring" level="manager">…</RequireAccess>
//   <RequireAccess anyOf={['appointments', 'monitoring']}>…</RequireAccess>
//   <RequireAccess admin>…</RequireAccess>
// render the page, or a "No access" page that names the module. The server
// refuses the same calls with 403; this only keeps people off pages that
// would not work for them.

function StateIcon({ name }) {
  const paths = {
    lock: (
      <>
        <rect x="4" y="11" width="16" height="10" rx="2" />
        <path d="M8 11V7a4 4 0 0 1 8 0v4" />
      </>
    ),
    key: (
      <>
        <circle cx="7.5" cy="15.5" r="4.5" />
        <path d="M10.7 12.3L21 2M16 7l3 3M13 10l3 3" />
      </>
    ),
    swap: (
      <>
        <path d="M16 3l4 4-4 4M20 7H8" />
        <path d="M8 21l-4-4 4-4M4 17h12" />
      </>
    ),
  };
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name] || null}
    </svg>
  );
}

export function NoAccess({ module: wanted, anyOf, level = 'staff', admin = false }) {
  const { user, homePath, homeLabel, modules } = useAuth();
  // A page either module opens (anyOf): the module the user has, if any, else
  // both are named ("Genius Appointments or Alarm Monitoring").
  const options = Array.isArray(anyOf) && anyOf.length ? anyOf : null;
  const module = options ? options.find((m) => canAccess(user, m)) || options[0] : wanted;
  const label = options && !canAccess(user, module) ? options.map((m) => MODULE_LABEL[m] || m).join(' or ') : MODULE_LABEL[module] || 'this module';
  const hasModule = !admin && canAccess(user, module);
  let title;
  let text;
  if (admin) {
    title = 'Admins only';
    text = 'Only admins can manage users. Ask an admin if something about your account needs to change.';
  } else if (level === 'manager' && hasModule) {
    title = `For ${label} managers`;
    text = `This page is for ${label} managers. Your ${label} access is Staff; ask an admin if you need manager access.`;
  } else {
    title = `No access to ${label}`;
    text = `Your account does not include ${label}. Ask an admin if you need it.`;
  }
  let action = null;
  if (hasModule) action = { to: MODULE_HOME[module], text: `Open ${label}` };
  else if (modules.length) action = { to: homePath, text: `Go to ${homeLabel}` };
  return (
    <div className="ax-state" role="status">
      <div className="card ax-state-card">
        <div className="ax-state-icon">
          <StateIcon name="lock" />
        </div>
        <h1>{title}</h1>
        <p className="muted">{text}</p>
        <div className="ax-state-actions">
          {action && (
            <Link className="btn-link" to={action.to}>
              {action.text}
            </Link>
          )}
          <Link to="/account">Your account</Link>
        </div>
      </div>
    </div>
  );
}

// "/" for a signed-in user with no module at all.
export function NoModules() {
  const { user } = useAuth();
  const first = String((user && (user.name || user.username)) || '').split(/\s+/)[0];
  return (
    <div className="ax-state" role="status">
      <div className="card ax-state-card">
        <div className="ax-state-icon">
          <StateIcon name="key" />
        </div>
        <h1>Your account has no access yet</h1>
        <p className="muted">
          {first ? `Hi ${first}. ` : ''}You are signed in, but your account does not include {MODULE_LABEL.appointments} or {MODULE_LABEL.monitoring} yet. Ask an
          admin to give you access; once they have, sign in again.
        </p>
        <div className="ax-state-actions">
          <Link className="btn-link" to="/account">
            Your account
          </Link>
        </div>
      </div>
    </div>
  );
}

// After this tab followed a sign-in made in another tab or window (every tab
// of a browser shares one sign-in, see auth.jsx): who is signed in now, so
// nobody works on, or saves as, an account they did not expect.
export function SessionNotice({ compact = false }) {
  const { user, switchNotice, clearSwitchNotice, logout } = useAuth();
  if (!switchNotice || !user) return null;
  const who = user.name ? `${user.name} (${user.username})` : user.username;
  const switched = switchNotice.kind === 'switched';
  if (compact) {
    return (
      <div className="login-notice" role="status">
        {switched ? `This browser was signed in as ${who} in another tab or window, so this tab switched to that account.` : `Your access changed. ${accessSummary(user)}.`}
      </div>
    );
  }
  return (
    <div className="card alert alert-warn ax-session-notice" role="status">
      <span className="ax-session-icon">
        <StateIcon name={switched ? 'swap' : 'key'} />
      </span>
      <div className="ax-session-text">
        {switched ? (
          <>
            <strong>You are now signed in as {who}.</strong> Someone signed in to this browser in another tab or window, and all tabs share one
            sign-in, so this tab switched to that account.
          </>
        ) : (
          <>
            <strong>Your access changed.</strong> {accessSummary(user)}. The menus and pages now match it.
          </>
        )}
      </div>
      <div className="ax-session-actions">
        {switched && (
          <button type="button" className="secondary small" onClick={logout}>
            Sign out
          </button>
        )}
        <button type="button" className="small" onClick={clearSwitchNotice}>
          OK
        </button>
      </div>
    </div>
  );
}

export function RequireAccess({ module, anyOf, level = 'staff', admin = false, children }) {
  const { can, isAdmin } = useAuth();
  const ok = admin ? isAdmin : Array.isArray(anyOf) && anyOf.length ? anyOf.some((m) => can(m, level)) : can(module, level);
  return ok ? children : <NoAccess module={module} anyOf={anyOf} level={level} admin={admin} />;
}

// A link into a page the user may not be allowed to open (a lot page from
// the monitoring screens, a settings page from a staff screen): a normal
// <Link> when they can, otherwise plain text (or `fallback`, e.g. null to
// leave a button-style link out entirely).
export function GuardedLink({ module, level = 'staff', admin = false, to, children, fallback, className, style, onClick, title, ...rest }) {
  const { can, isAdmin } = useAuth();
  const ok = admin ? isAdmin : can(module, level);
  if (ok) {
    return (
      <Link to={to} className={className} style={style} onClick={onClick} title={title} {...rest}>
        {children}
      </Link>
    );
  }
  if (fallback !== undefined) return fallback;
  return <span>{children}</span>;
}
