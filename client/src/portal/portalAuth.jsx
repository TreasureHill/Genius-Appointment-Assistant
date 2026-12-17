import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { papi, onSessionExpired } from './portalApi.js';
import { sentence, waitFor } from './format.js';

// Homeowner session, the portal's twin of auth.jsx. It talks only to
// /api/portal/* (psid cookie, scoped to that path) and never to the staff
// /api/auth/me or /api/settings, so a homeowner's browser makes no staff
// calls. `me` (GET /api/portal/me) carries the contract summaries, the brand
// and the business time zone.
//
// Session end: any 401 from a session route (portalApi.onSessionExpired)
// forgets `me` and sets notice 'expired'; the protected pages then go to the
// sign-in page with a return path (PortalApp). The session is also checked
// again when the tab comes back after a while, so an old tab does not show a
// session that ended elsewhere.
//
// Branding: GET /api/portal/brand is public, so the sign-in pages are branded
// too; once signed in, /me carries the same block.

const PortalAuthCtx = createContext(null);

// Shown only until the brand answers (or if it fails); the server always fills
// every field from its own defaults.
export const BRAND_FALLBACK = Object.freeze({
  companyName: 'Apex Surveillance',
  legalName: '',
  tagline: 'Professional alarm monitoring',
  phone: '',
  phoneDigits: '',
  email: '',
  website: '',
  address: '',
  primaryColor: '#F5A800',
  darkColor: '#0B0B0B',
  portalTitle: 'Homeowner portal',
  monitoringCentreName: '',
  monitoringCentrePhone: '',
  monitoringCentrePhoneDigits: '',
  officeHours: '',
  emergencyNumber: '911',
  logoUrl: '/api/brand/logo',
});
const HEX = /^#[0-9a-f]{6}$/i;

/** Server answer → a complete, safe brand object (pure). */
export function cleanBrand(b) {
  const out = { ...BRAND_FALLBACK };
  if (b && typeof b === 'object') {
    for (const k of Object.keys(BRAND_FALLBACK)) {
      if (typeof b[k] === 'string' && b[k].trim()) out[k] = b[k].trim();
    }
  }
  if (!HEX.test(out.primaryColor)) out.primaryColor = BRAND_FALLBACK.primaryColor;
  if (!HEX.test(out.darkColor)) out.darkColor = BRAND_FALLBACK.darkColor;
  // Same-origin or https only: never a javascript: or data: URL from settings.
  if (!/^(\/[^/]|https:\/\/)/.test(out.logoUrl)) out.logoUrl = BRAND_FALLBACK.logoUrl;
  if (!out.legalName) out.legalName = out.companyName;
  if (!/^\d{1,15}$/.test(out.phoneDigits)) out.phoneDigits = out.phone.replace(/\D/g, '').slice(0, 15);
  if (!/^\d{1,15}$/.test(out.monitoringCentrePhoneDigits)) out.monitoringCentrePhoneDigits = out.monitoringCentrePhone.replace(/\D/g, '').slice(0, 15);
  return out;
}

// The company name used inside error sentences (kept current by the provider).
let brandName = BRAND_FALLBACK.companyName;

// ---------------------------------------------------------------------------
// Colours → CSS custom properties (portal.css reads them)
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
/** WCAG contrast ratio between two hex colours (pure). */
export function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
/** amount < 0 mixes towards black, > 0 towards white (pure). */
export function shade(hex, amount) {
  const target = amount < 0 ? 0 : 255;
  const p = Math.min(1, Math.abs(amount));
  return rgbToHex(hexToRgb(hex).map((v) => v + (target - v) * p));
}
// Darken until the colour reads at 4.5:1 on every given background.
function readableOn(hex, backgrounds) {
  let out = hex;
  for (let i = 0; i < 24 && backgrounds.some((bg) => contrast(out, bg) < 4.5); i += 1) out = shade(out, -0.08);
  return out;
}

/**
 * The brand as CSS variables for a portal root (pure):
 *   --pt-brand        the accent (primary buttons, active marks)
 *   --pt-brand-ink    text on the accent: white or near-black, whichever
 *                     reads better (one of them always reaches 4.5:1)
 *   --pt-brand-hover  the accent a little darker
 *   --pt-brand-soft   a light tint (active navigation, selected rows)
 *   --pt-brand-softer an even lighter tint (hero wash, notes)
 *   --pt-brand-text   the accent darkened to 4.5:1 on white, the page
 *                     background and the soft tint (links, icons, labels)
 *   --pt-focus        the focus outline colour (= brand text)
 *   --pt-dark / --pt-dark-ink  the brand's dark colour and the text on it
 */
export function brandVars(brand) {
  const b = brand || BRAND_FALLBACK;
  const accent = HEX.test(b.primaryColor) ? b.primaryColor : BRAND_FALLBACK.primaryColor;
  const dark = HEX.test(b.darkColor) ? b.darkColor : BRAND_FALLBACK.darkColor;
  const ink = contrast(accent, '#ffffff') >= contrast(accent, '#0b0b0b') ? '#ffffff' : '#0b0b0b';
  const soft = shade(accent, 0.88);
  const softer = shade(accent, 0.95);
  const text = readableOn(accent, ['#ffffff', '#f4f6f9', soft]);
  const darkInk = contrast(dark, '#ffffff') >= contrast(dark, '#0b0b0b') ? '#ffffff' : '#0b0b0b';
  return {
    '--pt-brand': accent,
    '--pt-brand-ink': ink,
    '--pt-brand-hover': shade(accent, ink === '#ffffff' ? -0.12 : -0.08),
    '--pt-brand-soft': soft,
    '--pt-brand-softer': softer,
    '--pt-brand-text': text,
    '--pt-focus': text,
    '--pt-dark': dark,
    '--pt-dark-ink': darkInk,
    '--pt-dark-muted': darkInk === '#ffffff' ? 'rgba(255, 255, 255, 0.78)' : 'rgba(11, 11, 11, 0.74)',
    '--pt-dark-line': darkInk === '#ffffff' ? 'rgba(255, 255, 255, 0.16)' : 'rgba(11, 11, 11, 0.14)',
  };
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

const RECHECK_AFTER_MS = 5 * 60 * 1000;

export function PortalAuthProvider({ children }) {
  const [me, setMeState] = useState(null);
  const [loading, setLoading] = useState(true);
  const [publicBrand, setPublicBrand] = useState(null);
  // Why the sign-in page is shown: '' | 'expired' | 'signed_out' | 'signed_out_all'.
  const [notice, setNotice] = useState('');
  const meRef = useRef(null);
  const lastCheck = useRef(0);
  const setMe = useCallback((v) => {
    meRef.current = v;
    setMeState(v);
  }, []);

  useEffect(() => {
    let live = true;
    papi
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

  // Several /me reads can be in flight (the first read and the one after a
  // sign-in): only the latest answer counts, so a late 401 never undoes a
  // fresh sign-in.
  const seq = useRef(0);
  const refresh = useCallback(async () => {
    const n = (seq.current += 1);
    lastCheck.current = Date.now();
    try {
      const data = await papi.get('/api/portal/me');
      if (n === seq.current) setMe(data);
      return data;
    } catch (err) {
      if (n === seq.current) {
        // A network failure keeps what is on screen; a 401 means signed out.
        if (err.status === 401 || !meRef.current) {
          if (err.status === 401 && meRef.current) setNotice('expired');
          setMe(null);
        }
      }
      return null;
    } finally {
      if (n === seq.current) setLoading(false);
    }
  }, [setMe]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Any session route answering 401: the session is over.
  useEffect(
    () =>
      onSessionExpired(() => {
        if (!meRef.current) return;
        seq.current += 1;
        setNotice('expired');
        setMe(null);
      }),
    [setMe]
  );

  // Back to an old tab: ask again whether the session still holds.
  useEffect(() => {
    function onShow() {
      if (document.visibilityState === 'visible' && meRef.current && Date.now() - lastCheck.current > RECHECK_AFTER_MS) refresh();
    }
    document.addEventListener('visibilitychange', onShow);
    window.addEventListener('focus', onShow);
    return () => {
      document.removeEventListener('visibilitychange', onShow);
      window.removeEventListener('focus', onShow);
    };
  }, [refresh]);

  // Each sets the cookie server-side and answers {next}; /me is read straight
  // away so the pages render with data, not a flash of the sign-in form.
  const login = useCallback(
    async (email, password, next) => {
      const r = await papi.post('/api/portal/auth/login', { email, password, ...(next ? { next } : {}) });
      setNotice('');
      await refresh();
      return r;
    },
    [refresh]
  );

  // The emailed "set up your payment" link (/portal/pay#t=…) → a pay session.
  const loginWithPayLink = useCallback(
    async (token) => {
      const r = await papi.post('/api/portal/auth/paylink', { token });
      setNotice('');
      await refresh();
      return r;
    },
    [refresh]
  );

  // Set-password (invite) and reset links. `next` is the link's ?next= (for
  // example /setup?contract=…), which the server turns into a portal path.
  const setPassword = useCallback(
    async (mode, token, password, next) => {
      const url = mode === 'reset' ? '/api/portal/auth/reset' : '/api/portal/auth/set-password';
      const r = await papi.post(url, { token, password, ...(next ? { next } : {}) });
      setNotice('');
      await refresh();
      return r;
    },
    [refresh]
  );

  const logout = useCallback(async () => {
    try {
      await papi.post('/api/portal/auth/logout');
    } catch {
      /* the cookie is cleared or already gone either way */
    }
    seq.current += 1; // a /me read still in flight must not sign back in
    setNotice('signed_out');
    setMe(null);
  }, [setMe]);

  // Every session and every emailed pay link of the account ends.
  const logoutAll = useCallback(async () => {
    await papi.post('/api/portal/auth/logout-all');
    seq.current += 1;
    setNotice('signed_out_all');
    setMe(null);
  }, [setMe]);

  // Profile changes (name, phone) without another round trip.
  const patchMe = useCallback(
    (fields) => {
      if (!meRef.current) return;
      setMe({ ...meRef.current, ...fields });
    },
    [setMe]
  );

  const value = useMemo(
    () => ({ me, loading, brand, brandReady: Boolean(publicBrand || me), notice, clearNotice: () => setNotice(''), refresh, login, loginWithPayLink, setPassword, logout, logoutAll, patchMe }),
    [me, loading, brand, publicBrand, notice, refresh, login, loginWithPayLink, setPassword, logout, logoutAll, patchMe]
  );
  return <PortalAuthCtx.Provider value={value}>{children}</PortalAuthCtx.Provider>;
}

export function usePortalAuth() {
  return useContext(PortalAuthCtx);
}

export function useBrand() {
  const ctx = useContext(PortalAuthCtx);
  return (ctx && ctx.brand) || BRAND_FALLBACK;
}

/** "Billing · Northwind Home Security" in the browser tab. */
export function usePortalTitle(page) {
  const brand = useBrand();
  useEffect(() => {
    document.title = page ? `${page} · ${brand.companyName}` : `${brand.portalTitle} · ${brand.companyName}`;
  }, [page, brand.companyName, brand.portalTitle]);
}

// ---------------------------------------------------------------------------
// Session scope (shared by the shell and the pay page)
// ---------------------------------------------------------------------------

// GET /me → scope 'pay': a session opened by the emailed "set up your payment"
// link. It covers the pay page only (§5.4); everything else answers 403
// password_required until the homeowner signs in with a password.
export function isPayScope(me) {
  return Boolean(me && me.scope === 'pay');
}

// The way to a full account from a pay-link session: sign in with the
// password, or create one first (the forgot-password page emails a link).
export function unlockAction(me) {
  if (me && me.hasPassword) return { to: '/portal/login', label: 'Sign in for your full account' };
  return { to: '/portal/forgot', label: 'Create a password for your full account' };
}

// Whether the welcome packet is emailed when the first payment lands
// (Settings → sendWelcomePacketOnActivation, on the contract payload). Only an
// explicit false turns the promise off.
export function welcomePacketFollowsPayment(contract, me) {
  if (contract && typeof contract.welcomePacketOnActivation === 'boolean') return contract.welcomePacketOnActivation;
  if (me && typeof me.welcomePacketOnActivation === 'boolean') return me.welcomePacketOnActivation;
  return true;
}

// ---------------------------------------------------------------------------
// Links, tokens and return paths
// ---------------------------------------------------------------------------

// One-time tokens arrive in the URL fragment (#t=…), which browsers never send
// to a server, so they stay out of access logs and Referer headers.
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

/**
 * A portal page to return to after signing in, or '' (pure). Only plain
 * /portal paths: never another site, never the sign-in pages themselves.
 * @param {string} p "/portal/billing?contract=…"
 */
export function safeReturnPath(p) {
  const s = String(p || '').trim();
  if (!/^\/portal(\/|\?|$)/.test(s)) return '';
  if (/^\/portal\/(login|forgot|set-password|reset)(\/|\?|$)/.test(s)) return '';
  if (s.includes('..') || s.includes('//') || /%2e|%2f|\\/i.test(s) || s.includes('#')) return '';
  return s;
}

/** "/portal/login?next=…" for a page the session was lost on (pure). */
export function loginPathFor(location) {
  const here = safeReturnPath(`${(location && location.pathname) || ''}${(location && location.search) || ''}`);
  return here && here !== '/portal' ? `/portal/login?next=${encodeURIComponent(here)}` : '/portal/login';
}

// ---------------------------------------------------------------------------
// Error sentences
// ---------------------------------------------------------------------------

// api errors keep the short code in err.message and the server's body in
// err.data; homeowners read a sentence, never "invalid_state". The server's
// own message is used when it has one (they are written for homeowners),
// except for the codes below, whose wording is better here.
const OWN_WORDS = {
  network_error: 'We could not reach the server. Check your connection and try again.',
  server_error: 'Something went wrong on our side. Please try again in a few minutes.',
  upstream_error: 'Something went wrong on our side. Please try again in a few minutes.',
  unauthenticated: 'Your session has ended. Please sign in again.',
  session_expired: 'Your session has ended. Please sign in again.',
  password_required: 'Sign in with your password to open this part of your account.',
  not_found: 'We could not find that on your account.',
  not_configured: () => `This is not available online right now. Please call ${brandName}.`,
};
const FALLBACK_WORDS = {
  invalid_credentials: 'The email or password is not right.',
  rate_limited: 'Too many attempts. Please wait a few minutes and try again.',
  wrong_password: 'That password is not right.',
  reauth_required: 'Enter your password to continue.',
  invalid_token: 'This link has expired or was already used.',
  weak_password: 'Use at least 10 characters.',
  link_not_needed: 'This link is no longer needed. Sign in to see your account.',
};

/**
 * The sentence to show for an API error (pure apart from the brand name).
 * @param {Error & {data?: object, status?: number}} err
 * @param {string} [fallback]
 */
export function errText(err, fallback = 'Something went wrong. Please try again.') {
  if (!err) return fallback;
  const code = (err.data && err.data.error) || err.message || '';
  if (code === 'account_locked') {
    const wait = err.data && err.data.retryAfter ? waitFor(err.data.retryAfter) : 'a few minutes';
    return `Too many wrong passwords. For your security, try again in ${wait}, or reset your password.`;
  }
  const own = OWN_WORDS[code];
  if (own) return typeof own === 'function' ? own() : own;
  if (err.data && typeof err.data.message === 'string' && err.data.message.trim()) return sentence(err.data.message);
  if (FALLBACK_WORDS[code]) return FALLBACK_WORDS[code];
  if (err.status >= 500) return OWN_WORDS.server_error;
  return fallback;
}

/** The field an error points at (err.data.field), or ''. */
export function errField(err) {
  return (err && err.data && typeof err.data.field === 'string' && err.data.field) || '';
}
