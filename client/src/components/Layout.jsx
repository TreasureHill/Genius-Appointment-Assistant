import { useEffect, useState } from 'react';
import { Link, NavLink, Outlet, useLocation } from 'react-router-dom';
import { useAuth } from '../auth.jsx';
import { MODULE_HOME, MODULE_LABEL, accessSummary, initialsOf, moduleForPath } from '../access.js';
import ErrorBoundary from './ErrorBoundary.jsx';
import { SessionNotice } from './Access.jsx';
import { TimezoneProvider } from '../timezone.jsx';

// Simple, professional line icons (stroke = currentColor) — no emojis.
function Icon({ name }) {
  const paths = {
    dashboard: (
      <>
        <rect x="3" y="3" width="7" height="7" rx="1" />
        <rect x="14" y="3" width="7" height="7" rx="1" />
        <rect x="14" y="14" width="7" height="7" rx="1" />
        <rect x="3" y="14" width="7" height="7" rx="1" />
      </>
    ),
    board: (
      <>
        <rect x="3" y="3" width="18" height="18" rx="2" />
        <path d="M9 3v18M15 3v18" />
      </>
    ),
    queue: (
      <>
        <path d="M4 6h9M4 11h7M4 16h5" />
        <circle cx="16.5" cy="15.5" r="4.5" />
        <path d="M16.5 13v2.5l1.8 1.2" />
      </>
    ),
    projects: <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />,
    templates: (
      <>
        <rect x="4" y="3" width="16" height="18" rx="2" />
        <path d="M8 8h8M8 12h8M8 16h5" />
      </>
    ),
    importExport: (
      <>
        <path d="M17 3l4 4-4 4M21 7H9" />
        <path d="M7 21l-4-4 4-4M3 17h12" />
      </>
    ),
    activity: <path d="M3 12h4l3 8 4-16 3 8h4" />,
    history: (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7v5l3 2" />
      </>
    ),
    calendar: (
      <>
        <rect x="3" y="4" width="18" height="17" rx="2" />
        <path d="M3 9h18M8 2v4M16 2v4" />
      </>
    ),
    reports: (
      <>
        <path d="M3 21h18" />
        <rect x="5" y="11" width="3" height="7" rx="0.5" />
        <rect x="10.5" y="7" width="3" height="11" rx="0.5" />
        <rect x="16" y="13" width="3" height="5" rx="0.5" />
      </>
    ),
    shield: <path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z" />,
    star: <path d="M12 3l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.8 6.2 20.9l1.1-6.5L2.6 9.8l6.5-.9z" />,
    settings: (
      <>
        <circle cx="12" cy="12" r="3" />
        <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
      </>
    ),
    collapse: <path d="M15 6l-6 6 6 6" />,
    expand: <path d="M9 6l6 6-6 6" />,
    // Module marks: a calendar with a check (Genius Appointments), a shield
    // with a check (Alarm Monitoring).
    appointments: (
      <>
        <rect x="3" y="4" width="18" height="17" rx="2" />
        <path d="M3 9h18M8 2v4M16 2v4" />
        <path d="M9 14.5l2 2 4-4" />
      </>
    ),
    monitoring: (
      <>
        <path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z" />
        <path d="M9 12l2 2 4-4" />
      </>
    ),
    clients: (
      <>
        <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
        <circle cx="9" cy="7" r="4" />
        <path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
      </>
    ),
    revenue: (
      <>
        <path d="M3 3v18h18" />
        <path d="M7 15l4-5 4 3 5-7" />
      </>
    ),
    users: (
      <>
        <circle cx="9" cy="8" r="3.5" />
        <path d="M2.5 20a6.5 6.5 0 0 1 13 0" />
        <path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18.5 14.3A6.5 6.5 0 0 1 21.5 20" />
      </>
    ),
    account: (
      <>
        <circle cx="12" cy="8" r="4" />
        <path d="M4 21a8 8 0 0 1 16 0" />
      </>
    ),
    logout: (
      <>
        <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
        <path d="M16 17l5-5-5-5M21 12H9" />
      </>
    ),
  };
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[name] || null}
    </svg>
  );
}

// Per-module menus (design §5). Genius Appointments follows the daily flow:
// see the state (Dashboard), act on lots (Board), watch what's about to go
// out (Queue), see what happened (Activity). `level: 'manager'` items are
// only shown to that module's managers (and admins).
const MENUS = {
  appointments: [
    { to: '/', label: 'Dashboard', icon: 'dashboard', end: true },
    { to: '/board', label: 'Board', icon: 'board' },
    { to: '/queue', label: 'Queue', icon: 'queue' },
    { to: '/activity', label: 'Activity', icon: 'activity' },
    { to: '/projects', label: 'Projects', icon: 'projects' },
    { to: '/templates', label: 'Templates', icon: 'templates' },
    { to: '/import', label: 'Import / Export', icon: 'importExport' },
    { to: '/calendly', label: 'Calendly events', icon: 'calendar' },
    { to: '/reports', label: 'Reports', icon: 'reports' },
    { to: '/reviews', label: 'Reviews', icon: 'star' },
    { to: '/settings', label: 'Settings', icon: 'settings', level: 'manager' },
  ],
  monitoring: [
    { to: '/contracts', label: 'Contracts', icon: 'shield', contracts: true },
    { to: '/contracts/clients', label: 'Clients', icon: 'clients' },
    { to: '/contracts/revenue', label: 'Revenue', icon: 'revenue', level: 'manager' },
    { to: '/contracts/settings', label: 'Settings', icon: 'settings', level: 'manager' },
  ],
};
// /contracts/<one of these> is its own menu item; any other /contracts/<id>
// is a contract, which belongs to Contracts.
const MONITORING_SUB_PAGES = new Set(['clients', 'revenue', 'settings']);
const MODULE_HINT = {
  appointments: 'Projects, lots, outreach and scheduling',
  monitoring: 'Contracts, clients and billing',
};
// On a phone the two full names do not fit side by side in the switcher; it
// shows these instead (styles.css). The link's name stays the full one.
const MODULE_SHORT = { appointments: 'Appointments', monitoring: 'Monitoring' };
const LAST_MODULE_KEY = 'nav:module';

function readLastModule() {
  try {
    return sessionStorage.getItem(LAST_MODULE_KEY) || '';
  } catch {
    return '';
  }
}

export default function Layout() {
  const { user, logout, can, isAdmin, modules } = useAuth();
  const location = useLocation();
  const { pathname } = location;
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('sidebar:collapsed') === '1');
  const [lastModule, setLastModule] = useState(readLastModule);

  // The active module follows the route (/contracts* is Alarm Monitoring);
  // pages that belong to neither (Account, Users, a 404) keep the module the
  // user was last in.
  const routeModule = moduleForPath(pathname);
  useEffect(() => {
    if (!routeModule || !can(routeModule)) return;
    setLastModule(routeModule);
    try {
      sessionStorage.setItem(LAST_MODULE_KEY, routeModule);
    } catch {
      /* private mode */
    }
  }, [routeModule, can]);
  const active = [routeModule, lastModule, ...modules].find((m) => m && modules.includes(m)) || null;
  const items = active ? MENUS[active].filter((it) => can(active, it.level || 'staff')) : [];
  const contractSeg = pathname.split('/')[2] || '';
  const onContractPage = pathname.startsWith('/contracts') && !MONITORING_SUB_PAGES.has(contractSeg);

  function toggle() {
    setCollapsed((c) => {
      const next = !c;
      localStorage.setItem('sidebar:collapsed', next ? '1' : '0');
      return next;
    });
  }

  async function onLogout() {
    await logout();
    // No manual redirect: clearing the user makes the auth guard render its
    // <Navigate to="/login"> (remembering this page), so navigating here too
    // would just race it.
  }

  const displayName = (user && (user.name || user.username)) || '';
  const roleText = user ? (user.admin ? 'Admin' : 'Member') : '';

  return (
    <div className={`app${collapsed ? ' collapsed' : ''}`}>
      <aside className={`sidebar${collapsed ? ' collapsed' : ''}`}>
        <div className="brand">
          <span className="brand-mark">G</span>
          {!collapsed && <span className="brand-name">Genius</span>}
          <button
            className="sidebar-toggle"
            onClick={toggle}
            title={collapsed ? 'Expand menu' : 'Collapse menu'}
            aria-label={collapsed ? 'Expand menu' : 'Collapse menu'}
          >
            <Icon name={collapsed ? 'expand' : 'collapse'} />
          </button>
        </div>

        {/* Module switcher: only with access to both modules. */}
        {modules.length > 1 && (
          <div className="module-switch" role="group" aria-label="Module">
            {modules.map((m) => (
              <Link
                key={m}
                to={MODULE_HOME[m]}
                className={`module-switch-item${m === active ? ' active' : ''}`}
                aria-current={m === active ? 'true' : undefined}
                aria-label={MODULE_LABEL[m]}
                title={collapsed ? `${MODULE_LABEL[m]}: ${MODULE_HINT[m]}` : MODULE_HINT[m]}
              >
                <span className="module-mark">
                  <Icon name={m} />
                </span>
                {!collapsed && (
                  <span className="module-switch-label">
                    <span className="module-label-full">{MODULE_LABEL[m]}</span>
                    <span className="module-label-short">{MODULE_SHORT[m]}</span>
                  </span>
                )}
              </Link>
            ))}
          </div>
        )}
        {modules.length === 1 && !collapsed && <div className="module-caption">{MODULE_LABEL[modules[0]]}</div>}

        <nav aria-label={active ? `${MODULE_LABEL[active]} menu` : 'Menu'}>
          {items.map((l) => (
            <NavLink
              key={l.to}
              to={l.to}
              end={l.end || l.contracts}
              title={collapsed ? l.label : undefined}
              className={({ isActive }) => (isActive || (l.contracts && onContractPage) ? 'active' : undefined)}
            >
              <span className="nav-icon">
                <Icon name={l.icon} />
              </span>
              {!collapsed && <span className="nav-label">{l.label}</span>}
            </NavLink>
          ))}
          {!active && !collapsed && <div className="nav-empty">No modules yet</div>}
        </nav>

        <div className="sidebar-foot">
          <nav className="foot-nav" aria-label="Account">
            {isAdmin && (
              <NavLink to="/users" title={collapsed ? 'Users' : undefined}>
                <span className="nav-icon">
                  <Icon name="users" />
                </span>
                {!collapsed && <span className="nav-label">Users</span>}
              </NavLink>
            )}
            <NavLink to="/account" title={collapsed ? 'Account' : undefined}>
              <span className="nav-icon">
                <Icon name="account" />
              </span>
              {!collapsed && <span className="nav-label">Account</span>}
            </NavLink>
          </nav>
          <div className="user-row">
            <div className="user-chip" title={`Signed in as ${user?.username || ''}. ${accessSummary(user)}`}>
              <span className="avatar">{initialsOf(user)}</span>
              {!collapsed && (
                <span className="user-meta">
                  <span className="user-name">{displayName}</span>
                  <span className="user-role">{roleText}</span>
                </span>
              )}
            </div>
            <button className="logout" onClick={onLogout} title="Log out" aria-label="Log out">
              {collapsed ? <Icon name="logout" /> : 'Log out'}
            </button>
          </div>
        </div>
      </aside>
      <main className="main">
        {/* Signed in elsewhere as someone else: say who this tab acts as now. */}
        <SessionNotice />
        {/* Key by path so a crash on one page becomes an inline, recoverable
            error (sidebar stays usable) and navigating elsewhere resets it. */}
        <ErrorBoundary key={location.pathname}>
          <TimezoneProvider>
            <Outlet />
          </TimezoneProvider>
        </ErrorBoundary>
      </main>
    </div>
  );
}
