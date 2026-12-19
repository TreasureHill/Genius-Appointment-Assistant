import { useEffect, useRef } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import { useAuth } from '../../auth.jsx';
import { errText } from './fmt.js';
import './ct-monitoring.css';
import './contracts.css';

// Sub-navigation shared by every alarm-monitoring page: Contracts · Clients ·
// Revenue · Settings (Revenue and Settings for Alarm Monitoring managers
// only). Rendered at the top of each page, above its header. The
// optional `actions` slot (or children) sits on the right for page buttons
// (Export CSV, New contract, Refresh…).
//
// Also home to the small pieces the monitoring pages share: the stroke icon
// set (MonIcon), and the "this endpoint is not on the server yet" strip the
// v2 pages show instead of a blank screen (apiUnavailable + UnavailableCard).

const TABS = [
  { to: '/contracts', label: 'Contracts', icon: 'shield', hint: 'Agreements: signing, subscriptions and payments' },
  { to: '/contracts/clients', label: 'Clients', icon: 'users', hint: 'Every homeowner account: installation, documents, codes' },
  { to: '/contracts/revenue', label: 'Revenue', icon: 'chart', hint: 'MRR, collections, churn and analytics', manager: true },
  { to: '/contracts/settings', label: 'Settings', icon: 'sliders', hint: 'Branding, pricing, reminders, templates and email', manager: true },
];
// /contracts/<one of these> is its own tab; any other /contracts/<id> is a
// contract, which belongs to the Contracts tab.
const SUB_PAGES = new Set(['clients', 'revenue', 'settings']);

const ICONS = {
  shield: <path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z" />,
  users: (
    <>
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
    </>
  ),
  chart: (
    <>
      <path d="M3 3v18h18" />
      <path d="M7 15l4-5 4 3 5-7" />
    </>
  ),
  sliders: (
    <>
      <path d="M4 6h8M16 6h4M4 12h2M10 12h10M4 18h10M18 18h2" />
      <circle cx="14" cy="6" r="2" />
      <circle cx="8" cy="12" r="2" />
      <circle cx="16" cy="18" r="2" />
    </>
  ),
  fileSigned: (
    <>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5" />
      <path d="M9 15l2 2 4-4" />
    </>
  ),
  certificate: (
    <>
      <circle cx="12" cy="9" r="5" />
      <path d="M9 13.5L8 21l4-2 4 2-1-7.5" />
    </>
  ),
  key: (
    <>
      <circle cx="7.5" cy="15.5" r="4.5" />
      <path d="M10.7 12.3L21 2M16 7l3 3M13 10l3 3" />
    </>
  ),
  packet: (
    <>
      <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
      <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
    </>
  ),
  download: (
    <>
      <path d="M12 3v12" />
      <path d="M7 10l5 5 5-5" />
      <path d="M4 21h16" />
    </>
  ),
  copy: (
    <>
      <rect x="9" y="9" width="12" height="12" rx="2" />
      <path d="M5 15V5a2 2 0 0 1 2-2h10" />
    </>
  ),
  eye: (
    <>
      <path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  eyeOff: <path d="M17.9 17.9A10.9 10.9 0 0 1 12 19c-7 0-11-7-11-7a20 20 0 0 1 5.1-5.9M9.9 4.2A10 10 0 0 1 12 5c7 0 11 7 11 7a20 20 0 0 1-3.2 4.2M1 1l22 22" />,
  send: (
    <>
      <path d="M22 2L11 13" />
      <path d="M22 2l-7 20-4-9-9-4z" />
    </>
  ),
  mail: (
    <>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="M3 7l9 6 9-6" />
    </>
  ),
  more: (
    <>
      <circle cx="12" cy="5" r="1.6" />
      <circle cx="12" cy="12" r="1.6" />
      <circle cx="12" cy="19" r="1.6" />
    </>
  ),
  external: (
    <>
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
      <path d="M15 3h6v6M10 14L21 3" />
    </>
  ),
  refresh: (
    <>
      <path d="M21 12a9 9 0 1 1-2.6-6.4" />
      <path d="M21 3v6h-6" />
    </>
  ),
  alert: (
    <>
      <path d="M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
      <path d="M12 9v4M12 17h.01" />
    </>
  ),
  check: <path d="M20 6L9 17l-5-5" />,
  plus: <path d="M12 5v14M5 12h14" />,
  minus: <path d="M5 12h14" />,
  home: (
    <>
      <path d="M3 11l9-8 9 8" />
      <path d="M5 10v10h14V10" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  x: <path d="M18 6L6 18M6 6l12 12" />,
  lock: (
    <>
      <rect x="4" y="11" width="16" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </>
  ),
  table: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M3 10h18M9 4v16" />
    </>
  ),
  trendUp: (
    <>
      <path d="M3 17l6-6 4 4 8-8" />
      <path d="M14 7h7v7" />
    </>
  ),
  trendDown: (
    <>
      <path d="M3 7l6 6 4-4 8 8" />
      <path d="M14 17h7v-7" />
    </>
  ),
};

// Stroke icon (stroke = currentColor), same construction as Layout.jsx's menu
// icons and LotContractCard's ShieldIcon. Decorative by default; pass `label`
// for an icon that stands alone.
export function MonIcon({ name, size = 16, label, className = '' }) {
  return (
    <svg
      className={`ct-icon${className ? ` ${className}` : ''}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden={label ? undefined : 'true'}
      role={label ? 'img' : undefined}
      aria-label={label}
    >
      {ICONS[name] || null}
    </svg>
  );
}

// True when the server does not serve a v2 endpoint yet (older build, route
// not mounted, integration not configured) — the page then shows a hint and
// keeps its chrome instead of a blank screen or an endless "Loading…".
export function apiUnavailable(e) {
  if (!e) return false;
  if ([404, 501, 503].includes(Number(e.status))) return true;
  const code = String((e.data && e.data.error) || e.message || '');
  return ['not_configured', 'not_available', 'not_implemented', 'not_found'].includes(code);
}

export function UnavailableCard({ what = 'This page', error, onRetry, busy }) {
  const status = error && error.status ? ` (HTTP ${error.status})` : '';
  return (
    <div className="card alert alert-warn ct-unavailable" role="status">
      <div className="ct-unavailable-icon">
        <MonIcon name="alert" size={20} />
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <strong>{what} is not available on this server yet.</strong>
        <div className="muted" style={{ fontSize: 13, marginTop: 2 }}>
          The server answered “{errText(error)}”{status}. Deploy the latest server build (the monitoring v2 routes) and reload — no Stripe, DocuSign or
          Resend keys are needed for this page.
        </div>
      </div>
      {onRetry && (
        <button type="button" className="secondary small" onClick={onRetry} disabled={!!busy}>
          {busy ? 'Retrying…' : 'Retry'}
        </button>
      )}
    </div>
  );
}

export default function MonitoringNav({ actions, children }) {
  const { pathname } = useLocation();
  const { can } = useAuth();
  const manager = can('monitoring', 'manager');
  const tabs = TABS.filter((t) => manager || !t.manager);
  const seg = pathname.split('/')[2] || '';
  const onContract = pathname.startsWith('/contracts') && !SUB_PAGES.has(seg);
  const slot = actions || children;
  const navRef = useRef(null);
  // On a narrow screen the tabs scroll sideways: keep the current one in view.
  useEffect(() => {
    const nav = navRef.current;
    if (!nav || nav.scrollWidth <= nav.clientWidth) return;
    const current = nav.querySelector('.ct-nav-tab.active');
    if (!current) return;
    const left = current.offsetLeft - (nav.clientWidth - current.offsetWidth) / 2;
    nav.scrollLeft = Math.max(0, left);
  }, [pathname]);
  return (
    <div className="ct-nav-row">
      <nav className="ct-nav" aria-label="Monitoring sections" ref={navRef}>
        {tabs.map((t) => (
          <NavLink
            key={t.to}
            to={t.to}
            end={t.to === '/contracts'}
            title={t.hint}
            className={({ isActive }) => `ct-nav-tab${isActive || (t.to === '/contracts' && onContract) ? ' active' : ''}`}
            aria-current={t.to === '/contracts' && onContract ? 'page' : undefined}
          >
            <MonIcon name={t.icon} />
            <span>{t.label}</span>
          </NavLink>
        ))}
      </nav>
      {slot ? <div className="ct-nav-actions">{slot}</div> : null}
    </div>
  );
}
