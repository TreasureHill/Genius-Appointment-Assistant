import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { BRAND_FALLBACK, brandVars, useBrand, usePortalAuth } from './portalAuth.jsx';

// Chrome for the portal pages: a slim brand bar (logo, company name, portal
// title; no admin sidebar, no admin links) and a centred, phone-friendly
// content column. The brand's colours are applied as CSS variables on the
// page root (portalAuth.brandVars → portal.css).

// The uploaded (or bundled) logo, with a lettermark fallback when the image
// cannot load. `plate` puts it on a small white chip so any logo reads on
// the dark header.
export function BrandLogo({ brand, height = 28, plate = false }) {
  const [broken, setBroken] = useState(false);
  const b = brand || BRAND_FALLBACK;
  if (broken || !b.logoUrl) {
    return (
      <span className="portal-mark" aria-hidden="true" style={{ width: height + 2, height: height + 2 }}>
        {(b.companyName || 'A').trim().charAt(0).toUpperCase()}
      </span>
    );
  }
  const img = <img className="portal-logo" src={b.logoUrl} alt="" height={height} style={{ height }} onError={() => setBroken(true)} />;
  return plate ? <span className="portal-logo-plate">{img}</span> : img;
}

// The auth pages (log in, forgot, set / reset password): a branded card on
// the dark brand background. Renders a <form>; pass onSubmit.
export function PortalAuthFrame({ onSubmit, children, label }) {
  const brand = useBrand();
  return (
    <div className="login-page portal-login" style={brandVars(brand)}>
      <form className="login-card portal-auth-card" onSubmit={onSubmit} aria-label={label}>
        <div className="portal-auth-brand">
          <BrandLogo brand={brand} height={30} />
          <span className="portal-brand-text">
            <span className="portal-auth-name">{brand.companyName}</span>
            <span className="portal-auth-title">{brand.portalTitle}</span>
          </span>
        </div>
        {children}
      </form>
    </div>
  );
}

// `plain` leaves out the log in / log out corner (the pay page while it is
// still exchanging a magic link: a "Log in" link would be noise).
export default function PortalShell({ children, plain = false }) {
  const { me, logout } = usePortalAuth();
  const brand = useBrand();
  const nav = useNavigate();

  async function onLogout() {
    await logout();
    nav('/portal/login', { replace: true });
  }

  return (
    <div className="portal-root" style={brandVars(brand)}>
      <header className="portal-top">
        <Link to="/portal" className="portal-brand" aria-label={`${brand.companyName}: ${brand.portalTitle}`}>
          <BrandLogo brand={brand} plate />
          <span className="portal-brand-text">
            <span className="portal-brand-name">{brand.companyName}</span>
            <span className="portal-brand-title">{brand.portalTitle}</span>
          </span>
        </Link>
        {!plain && (
          <div className="portal-top-right">
            {me ? (
              <>
                <span className="portal-user muted">{me.name || me.email}</span>
                <button className="secondary small" onClick={onLogout}>
                  Log out
                </button>
              </>
            ) : (
              <Link to="/portal/login" className="btn-link portal-top-login">
                Log in
              </Link>
            )}
          </div>
        )}
      </header>
      <main className="main portal-main">{children}</main>
    </div>
  );
}
