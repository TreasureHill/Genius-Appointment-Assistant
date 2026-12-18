import { useEffect, useId, useRef, useState } from 'react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom';
import Icon from './icons.jsx';
import { BRAND_FALLBACK, brandVars, useBrand, usePortalAuth } from './portalAuth.jsx';
import { useContract } from './PortalData.jsx';
import { agreementLabel, addressLine, initials, keepTimesTogether, statusMeta, telHref } from './format.js';
import { Spinner, StatusPill } from './ui.jsx';

// The portal's frames:
//   PortalShell   signed-in pages: header (logo, agreement switcher, profile,
//                 sign out), side navigation on desktop, bottom tabs on phones
//                 (640 px and less), the page, a footer
//   PublicShell   the pay page of a pay-link session and the signing pages: the
//                 header and footer only
//   PortalAuthFrame  sign-in, forgot and set-password: a brand panel and a form card
// Brand colours arrive as CSS variables on each root (portalAuth.brandVars).

export const NAV_ITEMS = Object.freeze([
  { to: '/portal', label: 'Overview', icon: 'home', end: true },
  { to: '/portal/setup', label: 'Setup', icon: 'shield' },
  { to: '/portal/billing', label: 'Billing', icon: 'card' },
  { to: '/portal/documents', label: 'Documents', icon: 'file' },
  { to: '/portal/help', label: 'Help', icon: 'help' },
  { to: '/portal/profile', label: 'Profile', icon: 'user', desktopOnly: true },
]);

/**
 * The uploaded logo (alt = company name), or a lettermark and the name when
 * the image cannot load.
 */
export function BrandLogo({ brand, height = 32, showNameOnFallback = true }) {
  const [broken, setBroken] = useState(false);
  const b = brand || BRAND_FALLBACK;
  if (broken || !b.logoUrl) {
    return (
      <span className="pt-logo-fallback">
        <span className="pt-lettermark" aria-hidden="true" style={{ width: height, height }}>
          {(b.companyName || 'A').trim().charAt(0).toUpperCase()}
        </span>
        {showNameOnFallback ? <span className="pt-logo-name">{b.companyName}</span> : <span className="pt-sr-only">{b.companyName}</span>}
      </span>
    );
  }
  return <img className="pt-logo" src={b.logoUrl} alt={b.companyName} height={height} style={{ height }} onError={() => setBroken(true)} />;
}

/** Full-screen "loading" in the brand (the session check on first load). */
export function PortalLoadingScreen({ label = 'Loading your account' }) {
  const brand = useBrand();
  return (
    <div className="pt-app pt-loading-screen" style={brandVars(brand)} role="status" aria-live="polite">
      <Spinner size={28} />
      <span className="pt-loading-label">{label}…</span>
    </div>
  );
}

function SkipLink() {
  return (
    <a className="pt-skip" href="#pt-main">
      Skip to content
    </a>
  );
}

function Footer() {
  const brand = useBrand();
  const year = new Date().getFullYear();
  return (
    <footer className="pt-footer">
      <p>
        © {year} {brand.legalName || brand.companyName}
        {brand.address ? ` · ${brand.address}` : ''}
      </p>
      <p className="pt-footer-links">
        {brand.phone && <a href={telHref(brand.phoneDigits || brand.phone)}>{brand.phone}</a>}
        {brand.email && <a href={`mailto:${brand.email}`}>{brand.email}</a>}
      </p>
    </footer>
  );
}

// ---------------------------------------------------------------------------
// Agreement switcher (a listbox popup; only shown with two or more agreements)
// ---------------------------------------------------------------------------

export function AgreementSwitcher({ variant = 'header' }) {
  const { contracts, summary, select } = useContract();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const btnRef = useRef(null);
  const listRef = useRef(null);
  const wrapRef = useRef(null);
  const uid = useId();
  const selectedIndex = Math.max(0, contracts.findIndex((c) => summary && c.id === summary.id));

  useEffect(() => {
    if (!open) return undefined;
    setActive(selectedIndex);
    const t = setTimeout(() => listRef.current && listRef.current.focus({ preventScroll: true }), 0);
    function onDoc(e) {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false);
    }
    document.addEventListener('mousedown', onDoc);
    return () => {
      clearTimeout(t);
      document.removeEventListener('mousedown', onDoc);
    };
  }, [open, selectedIndex]);

  if (contracts.length < 2 || !summary) return null;

  function choose(i) {
    const c = contracts[i];
    setOpen(false);
    if (btnRef.current) btnRef.current.focus({ preventScroll: true });
    if (c && c.id !== summary.id) select(c.id);
  }

  function onListKey(e) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((i) => Math.min(contracts.length - 1, i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((i) => Math.max(0, i - 1));
    } else if (e.key === 'Home') {
      e.preventDefault();
      setActive(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setActive(contracts.length - 1);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      choose(active);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
      if (btnRef.current) btnRef.current.focus({ preventScroll: true });
    } else if (e.key === 'Tab') {
      setOpen(false);
    }
  }

  const meta = statusMeta(summary.status);
  return (
    <div className={`pt-switcher pt-switcher-${variant}`} ref={wrapRef}>
      <span className="pt-sr-only" id={`${uid}-label`}>
        Agreement shown
      </span>
      <button
        type="button"
        ref={btnRef}
        className="pt-switcher-btn"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-labelledby={`${uid}-label ${uid}-value`}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        <span className={`pt-dot pt-tone-${meta.tone}`} aria-hidden="true" />
        <span className="pt-switcher-value" id={`${uid}-value`}>
          {agreementLabel(summary)}
        </span>
        <Icon name="chevronDown" size={18} className="pt-switcher-chevron" />
      </button>
      {open && (
        <ul
          className="pt-switcher-list"
          role="listbox"
          ref={listRef}
          tabIndex={-1}
          aria-labelledby={`${uid}-label`}
          aria-activedescendant={`${uid}-opt-${active}`}
          onKeyDown={onListKey}
        >
          {contracts.map((c, i) => (
            <li
              key={c.id}
              id={`${uid}-opt-${i}`}
              role="option"
              aria-selected={c.id === summary.id}
              className={`pt-switcher-opt${i === active ? ' is-active' : ''}${c.id === summary.id ? ' is-selected' : ''}`}
              onMouseEnter={() => setActive(i)}
              onClick={() => choose(i)}
            >
              <span className="pt-switcher-opt-main">
                <span className="pt-switcher-opt-num">{c.number}</span>
                <StatusPill status={c.status} />
              </span>
              <span className="pt-switcher-opt-addr">{addressLine(c) || 'Monitoring agreement'}</span>
              {c.id === summary.id && <Icon name="check" size={18} className="pt-switcher-opt-check" />}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Signed-in shell
// ---------------------------------------------------------------------------

function SignOutButton({ compact = false }) {
  const { logout } = usePortalAuth();
  const nav = useNavigate();
  const [busy, setBusy] = useState(false);
  async function onClick() {
    setBusy(true);
    await logout();
    nav('/portal/login', { replace: true });
  }
  return (
    <button type="button" className={`pt-btn pt-btn-ghost pt-signout${compact ? ' is-compact' : ''}`} onClick={onClick} disabled={busy} aria-label={compact ? 'Sign out' : undefined}>
      <Icon name="logout" size={18} />
      <span className="pt-signout-label">{busy ? 'Signing out…' : 'Sign out'}</span>
    </button>
  );
}

export default function PortalShell({ children }) {
  const { me } = usePortalAuth();
  const brand = useBrand();
  const { link, multi } = useContract();
  const location = useLocation();
  const mainRef = useRef(null);
  const firstPath = useRef(location.pathname);

  // A new page: back to the top, and focus to the page so screen readers
  // start there (not on the first load: the browser's own start is fine).
  useEffect(() => {
    if (firstPath.current === location.pathname) return;
    firstPath.current = location.pathname;
    window.scrollTo(0, 0);
    if (mainRef.current) mainRef.current.focus({ preventScroll: true });
  }, [location.pathname]);

  const name = (me && (me.name || me.email)) || '';
  return (
    <div className="pt-app" style={brandVars(brand)}>
      <SkipLink />
      <header className="pt-header">
        <Link to={link('/portal')} className="pt-brand" aria-label={`${brand.companyName}, ${brand.portalTitle}: overview`}>
          <BrandLogo brand={brand} height={32} />
          <span className="pt-brand-divider" aria-hidden="true" />
          <span className="pt-brand-title" aria-hidden="true">
            {brand.portalTitle}
          </span>
        </Link>
        <div className="pt-header-spacer" />
        {multi && <AgreementSwitcher variant="header" />}
        {/* Named by what it shows (the initials, then the name, which phones
            keep for screen readers only) and where it goes: no aria-label
            that could differ from the visible text (WCAG 2.5.3). */}
        <Link to={link('/portal/profile')} className="pt-user-chip">
          <span className="pt-avatar">{initials(me && me.name, me && me.email)}</span>
          <span className="pt-user-name">
            <span className="pt-sr-only"> </span>
            {name}
          </span>
          <span className="pt-sr-only">(your profile)</span>
        </Link>
        <SignOutButton />
      </header>

      <div className="pt-body">
        <nav className="pt-sidenav" aria-label="Main">
          <ul className="pt-nav-list">
            {NAV_ITEMS.map((item) => (
              <li key={item.to}>
                <NavLink to={link(item.to)} end={item.end} className={({ isActive }) => `pt-nav-link${isActive ? ' is-active' : ''}`}>
                  <Icon name={item.icon} size={20} />
                  <span>{item.label}</span>
                </NavLink>
              </li>
            ))}
          </ul>
          <div className="pt-sidenav-help">
            <p className="pt-sidenav-help-title">Questions?</p>
            {brand.phone && (
              <a href={telHref(brand.phoneDigits || brand.phone)} className="pt-sidenav-help-link">
                <Icon name="phone" size={16} />
                <span>{brand.phone}</span>
              </a>
            )}
            {brand.officeHours && <p className="pt-sidenav-help-hours">{keepTimesTogether(brand.officeHours)}</p>}
          </div>
        </nav>

        <main className="pt-main" id="pt-main" ref={mainRef} tabIndex={-1}>
          {multi && (
            <div className="pt-switcher-bar">
              <AgreementSwitcher variant="inline" />
            </div>
          )}
          <div className="pt-content">{children}</div>
          <Footer />
        </main>
      </div>

      <nav className="pt-tabbar" aria-label="Main">
        {NAV_ITEMS.filter((i) => !i.desktopOnly).map((item) => (
          <NavLink key={item.to} to={link(item.to)} end={item.end} className={({ isActive }) => `pt-tab${isActive ? ' is-active' : ''}`}>
            <Icon name={item.icon} size={22} />
            <span>{item.label}</span>
          </NavLink>
        ))}
      </nav>
    </div>
  );
}

/**
 * Header and footer only: the pay page of a pay-link session, and the
 * signing pages. `aside` goes on the right of the header (a sign-in link).
 */
export function PublicShell({ children, aside, narrow = true }) {
  const brand = useBrand();
  return (
    <div className="pt-app pt-public" style={brandVars(brand)}>
      <SkipLink />
      <header className="pt-header">
        <span className="pt-brand">
          <BrandLogo brand={brand} height={32} />
          <span className="pt-brand-divider" aria-hidden="true" />
          <span className="pt-brand-title">{brand.portalTitle}</span>
        </span>
        <div className="pt-header-spacer" />
        {aside}
      </header>
      <main className="pt-main pt-main-public" id="pt-main" tabIndex={-1}>
        <div className={`pt-content${narrow ? ' pt-content-narrow' : ''}`}>{children}</div>
        <Footer />
      </main>
    </div>
  );
}

/**
 * Sign-in, forgot password and set password: the brand panel on the left
 * (desktop) and a form card. Renders a <form> when onSubmit is given.
 */
export function PortalAuthFrame({ onSubmit, children, label, wide = false }) {
  const brand = useBrand();
  const Body = onSubmit ? 'form' : 'div';
  return (
    <div className="pt-auth" style={brandVars(brand)}>
      <aside className="pt-auth-aside" aria-label={`About ${brand.companyName}`}>
        <div className="pt-auth-aside-inner">
          <p className="pt-auth-company">{brand.companyName}</p>
          <p className="pt-auth-headline">Your home monitoring account, in one place.</p>
          <ul className="pt-auth-points">
            <li>
              <Icon name="card" size={20} />
              <span>See your plan, payments and receipts</span>
            </li>
            <li>
              <Icon name="shield" size={20} />
              <span>Keep your emergency contacts and codes current</span>
            </li>
            <li>
              <Icon name="file" size={20} />
              <span>Download your agreement and documents</span>
            </li>
          </ul>
          {(brand.phone || brand.email) && (
            <div className="pt-auth-contact">
              <p className="pt-auth-contact-title">Questions?</p>
              {brand.phone && <a href={telHref(brand.phoneDigits || brand.phone)}>{brand.phone}</a>}
              {brand.email && <a href={`mailto:${brand.email}`}>{brand.email}</a>}
              {brand.officeHours && <p>{keepTimesTogether(brand.officeHours)}</p>}
            </div>
          )}
        </div>
      </aside>
      <main className="pt-auth-main" id="pt-main">
        <div className={`pt-auth-card${wide ? ' is-wide' : ''}`}>
          <div className="pt-auth-logo">
            <BrandLogo brand={brand} height={40} />
          </div>
          <Body className="pt-auth-form" onSubmit={onSubmit} aria-label={label} noValidate={onSubmit ? true : undefined}>
            {children}
          </Body>
        </div>
        <p className="pt-auth-legal">
          © {new Date().getFullYear()} {brand.legalName || brand.companyName}
        </p>
      </main>
    </div>
  );
}
