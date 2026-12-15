import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';

// Homeowner session, the portal's twin of auth.jsx. It talks only to
// /api/portal/* (psid cookie, scoped to that path) and never to the admin
// /api/auth/me or /api/settings, so a homeowner's browser makes no admin
// calls at all. `me` carries the contracts summary, the support contact, the
// brand and the business timezone, which is why the portal needs no
// TimezoneProvider.
//
// Branding (v2): GET /api/portal/brand is public, so the login page is
// branded too; once logged in, /me carries the same block. Defaults are the
// server's schema defaults (Apex Surveillance), so nothing is ever unbranded
// while the request is in flight or if it fails.

const PortalAuthCtx = createContext(null);

export const BRAND_FALLBACK = Object.freeze({
  companyName: 'Apex Surveillance',
  tagline: 'Professional alarm monitoring',
  phone: '1-844-420-APEX (2739)',
  email: 'Info@apexsurveillance.com',
  website: 'apexsurveillance.com',
  primaryColor: '#F5A800',
  darkColor: '#0B0B0B',
  portalTitle: 'Homeowner portal',
  logoUrl: '/api/brand/logo',
});
const HEX = /^#[0-9a-f]{6}$/i;

// Server answer → a complete, safe brand object (pure).
export function cleanBrand(b) {
  const out = { ...BRAND_FALLBACK };
  if (b && typeof b === 'object') {
    for (const k of Object.keys(BRAND_FALLBACK)) {
      if (typeof b[k] === 'string' && b[k].trim()) out[k] = b[k].trim();
    }
  }
  if (!HEX.test(out.primaryColor)) out.primaryColor = BRAND_FALLBACK.primaryColor;
  if (!HEX.test(out.darkColor)) out.darkColor = BRAND_FALLBACK.darkColor;
  // Same-origin or https only: never a javascript: / data: URL from settings.
  if (!/^(\/[^/]|https:\/\/)/.test(out.logoUrl)) out.logoUrl = BRAND_FALLBACK.logoUrl;
  return out;
}

// The company name errText uses in its sentences (kept current by the provider).
let brandName = BRAND_FALLBACK.companyName;

// ---------------------------------------------------------------------------
// Colours → CSS custom properties
// ---------------------------------------------------------------------------

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function rgbToHex(rgb) {
  return `#${rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;
}
function luminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
// WCAG contrast ratio between two hex colours.
export function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
// amount < 0 mixes towards black, > 0 towards white.
function shade(hex, amount) {
  const target = amount < 0 ? 0 : 255;
  const p = Math.min(1, Math.abs(amount));
  return rgbToHex(hexToRgb(hex).map((v) => v + (target - v) * p));
}
function withAlpha(hex, a) {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

// The brand as CSS variables for a page root (portal.css reads them): the
// accent on buttons with an ink colour that stays readable on it (dark text
// on amber, white on navy), a darker shade for link text on white, a soft
// tint for focus rings and notes, and the dark header colours.
export function brandVars(brand) {
  const b = brand || BRAND_FALLBACK;
  const accent = b.primaryColor;
  const ink = contrast(accent, '#0b0b0b') >= contrast(accent, '#ffffff') ? '#0b0b0b' : '#ffffff';
  let text = accent;
  for (let i = 0; i < 8 && contrast(text, '#ffffff') < 4.5; i += 1) text = shade(text, -0.12);
  return {
    '--portal-accent': accent,
    '--portal-accent-ink': ink,
    '--portal-accent-hover': shade(accent, -0.1),
    '--portal-accent-text': text,
    '--portal-accent-soft': withAlpha(accent, 0.16),
    '--portal-dark': b.darkColor,
    '--portal-dark-2': shade(b.darkColor, 0.16),
  };
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export function PortalAuthProvider({ children }) {
  const [me, setMe] = useState(null);
  const [loading, setLoading] = useState(true);
  const [publicBrand, setPublicBrand] = useState(null);

  // Public branding, once per load (also served from the HTTP cache).
  useEffect(() => {
    let live = true;
    api
      .get('/api/portal/brand')
      .then((b) => live && setPublicBrand(cleanBrand(b)))
      .catch(() => live && setPublicBrand(cleanBrand(null)));
    return () => {
      live = false;
    };
  }, []);

  const brand = useMemo(() => cleanBrand((me && me.brand) || publicBrand), [me, publicBrand]);
  useEffect(() => {
    brandName = brand.companyName;
  }, [brand]);

  // Several /me reads can be in flight at once (the mount read without a
  // cookie and the one right after a magic-link exchange): only the latest
  // call's answer counts, so a late 401 never undoes a fresh login.
  const seq = useRef(0);
  const refresh = useCallback(async () => {
    const n = (seq.current += 1);
    try {
      const data = await api.get('/api/portal/me');
      if (n === seq.current) setMe(data);
      return data;
    } catch {
      // 401 (no cookie, expired, password changed elsewhere) just means
      // "logged out"; api.js never redirects, PortalProtected does.
      if (n === seq.current) setMe(null);
      return null;
    } finally {
      if (n === seq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Each of these sets the cookie server-side and returns { next }; we load
  // /me straight away so the protected pages render with data, not a flash
  // of the login screen.
  async function login(email, password) {
    const r = await api.post('/api/portal/auth/login', { email, password });
    await refresh();
    return r;
  }

  // The magic "set up your payment" link (/portal/pay#t=…): the token from
  // the URL fragment becomes a normal session (design §4.5).
  async function loginWithPayLink(token) {
    const r = await api.post('/api/portal/auth/paylink', { token });
    await refresh();
    return r;
  }

  async function setPassword(mode, token, password) {
    const url = mode === 'reset' ? '/api/portal/auth/reset' : '/api/portal/auth/set-password';
    const r = await api.post(url, { token, password });
    await refresh();
    return r;
  }

  async function logout() {
    try {
      await api.post('/api/portal/auth/logout');
    } catch {
      /* the cookie is cleared or already gone either way */
    }
    seq.current += 1; // a /me read still in flight must not log back in
    setMe(null);
  }

  return (
    <PortalAuthCtx.Provider value={{ me, loading, brand, brandReady: Boolean(publicBrand || me), refresh, login, loginWithPayLink, setPassword, logout }}>
      {children}
    </PortalAuthCtx.Provider>
  );
}

export function usePortalAuth() {
  return useContext(PortalAuthCtx);
}

export function useBrand() {
  const ctx = useContext(PortalAuthCtx);
  return (ctx && ctx.brand) || BRAND_FALLBACK;
}

// "Set up payment · Apex Surveillance" in the browser tab.
export function usePortalTitle(page) {
  const brand = useBrand();
  useEffect(() => {
    document.title = page ? `${page} · ${brand.companyName}` : `${brand.portalTitle} · ${brand.companyName}`;
  }, [page, brand.companyName, brand.portalTitle]);
}

// ---------------------------------------------------------------------------
// Session scope and welcome-packet wording (shared by the home and pay pages)
// ---------------------------------------------------------------------------

// GET /me carries `scope`: 'pay' for a session opened through the magic
// "set up your payment" link (design §4.5), which covers payment setup only.
// Document downloads, the card settings (billing portal) and reminders
// answer 403 password_required until the homeowner creates a password, so
// the pages hide those controls and point at "Create a password" instead.
// An older server sends no scope: that is a full session.
export function isPayScope(me) {
  return Boolean(me && me.scope === 'pay');
}

// What unlocks the rest of the account for a pay-link session: a homeowner
// who already has a password logs in with it; anyone else creates one
// (the forgot/reset flow doubles as "create a password").
export function unlockAction(me) {
  if (me && me.hasPassword) return { to: '/portal/login', label: 'Log in with your password', verb: 'Log in with your password' };
  return { to: '/portal/forgot', label: 'Create a password', verb: 'Create a password' };
}

// Whether the welcome packet is emailed when the first payment lands
// (Setting.alarm.sendWelcomePacketOnActivation, exposed to the portal as
// `welcomePacketOnActivation` on the contract payload; /me is read as a
// fallback). Only an explicit false switches the promise off: an older
// server sends no flag, and the setting defaults to on.
export function welcomePacketFollowsPayment(contract, me) {
  if (contract && typeof contract.welcomePacketOnActivation === 'boolean') return contract.welcomePacketOnActivation;
  if (me && typeof me.welcomePacketOnActivation === 'boolean') return me.welcomePacketOnActivation;
  return true;
}

// ---------------------------------------------------------------------------
// Small display helpers shared by the portal pages
// ---------------------------------------------------------------------------

// One-time tokens arrive in the URL fragment (#t=…), which browsers never
// send to a server, so they stay out of access logs and Referer headers.
export function readHashToken(hash = window.location.hash) {
  try {
    const m = /(?:^#|&)t=([^&]+)/.exec(hash || '');
    return m ? decodeURIComponent(m[1]) : '';
  } catch {
    return '';
  }
}

// Take the token out of the address bar (history, bookmarks, screen shares)
// as soon as it is held in memory.
export function stripHash() {
  if (window.location.hash) {
    window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
  }
}

// api.js errors keep the short code in err.message and the server's body in
// err.data; homeowners should see the sentence, never "invalid_state".
const FRIENDLY = {
  invalid_credentials: 'The email or password is incorrect.',
  account_locked: 'Too many failed attempts. Try again in a few minutes, or reset your password.',
  rate_limited: 'Too many attempts. Please wait a few minutes and try again.',
  invalid_token: 'This link has expired or was already used.',
  weak_password: 'Choose a longer password (at least 10 characters).',
  not_configured: () => `Online payments are not available yet. ${brandName} will be in touch.`,
  stripe_catalog_mismatch: 'Online payments are temporarily unavailable. Please try again later.',
  already_subscribed: 'Your monthly payment is already set up.',
  package_missing: () => `We are confirming your monitoring package. ${brandName} will be in touch.`,
  no_customer: 'There is no card on file yet.',
  not_found: 'We could not find that agreement on your account.',
  unauthenticated: 'Your session has ended. Please log in again.',
  session_expired: 'Your session has ended. Please log in again.',
  password_required: 'Create a password to open this part of your account: use the "Create a password" link on this page.',
  'Failed to fetch': 'Could not reach the server. Check your connection and try again.',
};

export function errText(err, fallback = 'Something went wrong. Please try again.') {
  if (!err) return fallback;
  const code = err.message || '';
  const friendly = FRIENDLY[code];
  if (friendly) return typeof friendly === 'function' ? friendly() : friendly;
  if (err.data && err.data.message) return err.data.message;
  return fallback;
}

function safeTz(tz) {
  if (!tz) return undefined;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz });
    return tz;
  } catch {
    return undefined;
  }
}

// "November 3, 2026" in the business timezone (falls back to the browser's).
export function fmtDate(d, tz) {
  if (!d) return '';
  const date = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: 'long', day: 'numeric', timeZone: safeTz(tz) }).format(date);
}

// "Nov 3, 2026" for dense table rows.
export function fmtShortDate(d, tz) {
  if (!d) return '';
  const date = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: 'short', day: 'numeric', timeZone: safeTz(tz) }).format(date);
}

// Day of the month for `d` in `tz`, as "3rd" / "21st" / "30th".
export function dayOrdinal(d, tz) {
  const date = d instanceof Date ? d : new Date(d || Date.now());
  const n = Number(new Intl.DateTimeFormat('en-CA', { day: 'numeric', timeZone: safeTz(tz) }).format(date));
  const mod100 = n % 100;
  const suffix = mod100 >= 11 && mod100 <= 13 ? 'th' : { 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th';
  return `${n}${suffix}`;
}
