const jwt = require('jsonwebtoken');
const env = require('../config/env');

// Homeowner portal sessions — isolated from the admin session on purpose:
//   - its own cookie, `psid`, scoped to /api/portal (never sent to the admin API)
//   - cookie only: a Bearer header is ignored, so nothing but the browser
//     session can authenticate
//   - its own secret (env.portal.jwtSecret, never equal to JWT_SECRET)
//   - aud 'portal' + role 'homeowner', which requireAuth refuses outright
//   - `pv` = PortalUser.tokenVersion, bumped on every password set/reset so
//     old sessions die with the old password
//   - `scope`: 'full' (password login, set-password, reset) or 'pay' — a
//     session started from the emailed "set up your payment" link
//     (routes/portal POST /auth/paylink). A pay-scoped session is exactly
//     what the link promised: see the account, open Stripe Checkout and watch
//     it complete (GET /me, GET /contracts/:id, POST checkout, GET
//     checkout-status). Everything else — the Stripe Billing Portal (change
//     the card, read invoices), document downloads, reminder settings —
//     answers 403 password_required until the homeowner creates a password
//     (requireFullPortalScope). So a forwarded or leaked pay-link email never
//     becomes a full account, and a replayed link is only ever a checkout.
const PORTAL_COOKIE = 'psid';
const PORTAL_COOKIE_PATH = '/api/portal';
const SESSION_TTL_SEC = 7 * 24 * 60 * 60;
const SCOPES = ['full', 'pay'];

/** Normalise a scope value: anything but 'pay' is a full session (pure). */
function normalizeScope(scope) {
  return scope === 'pay' ? 'pay' : 'full';
}

/**
 * @param {object} user PortalUser (_id, tokenVersion)
 * @param {{scope?: 'full'|'pay'}} [opts] default full; 'pay' adds the claim
 */
function signPortalToken(user, { scope = 'full' } = {}) {
  const payload = { sub: String(user._id), pv: Number(user.tokenVersion) || 0, role: 'homeowner' };
  if (normalizeScope(scope) === 'pay') payload.scope = 'pay';
  return jwt.sign(payload, env.portal.jwtSecret, { algorithm: 'HS256', audience: 'portal', issuer: 'genius', expiresIn: SESSION_TTL_SEC });
}

// Throws (jsonwebtoken errors) when the token is bad, expired, or not a
// portal token. The returned claims always carry a normalised `scope`.
function verifyPortalToken(token) {
  const claims = jwt.verify(token, env.portal.jwtSecret, {
    algorithms: ['HS256'],
    audience: 'portal',
    issuer: 'genius',
  });
  if (claims.role !== 'homeowner') throw new Error('not a homeowner token');
  claims.scope = normalizeScope(claims.scope);
  return claims;
}

function cookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: env.cookieSecure,
    path: PORTAL_COOKIE_PATH,
  };
}

function setPortalCookie(res, token) {
  res.cookie(PORTAL_COOKIE, token, { ...cookieOptions(), maxAge: SESSION_TTL_SEC * 1000 });
}

function clearPortalCookie(res) {
  res.clearCookie(PORTAL_COOKIE, cookieOptions());
}

// Sign + set in one go (login / set-password / reset → full; the pay link → 'pay').
function startPortalSession(res, user, { scope = 'full' } = {}) {
  setPortalCookie(res, signPortalToken(user, { scope }));
}

// The 403 a pay-scoped session gets outside the pay flow. One body everywhere
// so the portal UI can recognise it and offer "create a password".
const PASSWORD_REQUIRED = Object.freeze({
  error: 'password_required',
  message: 'Create a password to open this part of your account',
});

/** Is this request's session allowed on a full-scope route? (pure) */
function hasFullScope(req) {
  return normalizeScope(req && req.portalScope) === 'full';
}

// Route guard for everything the pay link did not promise (billing portal,
// documents, settings …). Runs after requirePortalAuth.
function requireFullPortalScope(req, res, next) {
  if (!hasFullScope(req)) return res.status(403).json({ ...PASSWORD_REQUIRED });
  return next();
}

function readPortalToken(req) {
  return (req.cookies && req.cookies[PORTAL_COOKIE]) || null;
}

// Builds the middleware around a user loader so tests can run it without a
// database. loadUser(id) → PortalUser doc (or null).
function createRequirePortalAuth(loadUser) {
  return async function requirePortalAuth(req, res, next) {
    const token = readPortalToken(req);
    if (!token) return res.status(401).json({ error: 'unauthenticated' });
    let claims;
    try {
      claims = verifyPortalToken(token);
    } catch {
      clearPortalCookie(res);
      return res.status(401).json({ error: 'invalid_token' });
    }
    let user;
    try {
      user = await loadUser(claims.sub);
    } catch {
      user = null;
    }
    if (!user || user.disabled) {
      clearPortalCookie(res);
      return res.status(401).json({ error: 'invalid_token' });
    }
    if ((Number(user.tokenVersion) || 0) !== claims.pv) {
      clearPortalCookie(res);
      return res.status(401).json({ error: 'session_expired' });
    }
    req.portalUser = user;
    req.portalClaims = claims;
    req.portalScope = claims.scope; // 'full' | 'pay'
    return next();
  };
}

// Lazy require keeps this module loadable (and testable) without mongoose
// models being registered first.
const requirePortalAuth = createRequirePortalAuth((id) => require('../models/PortalUser').findById(id));

module.exports = {
  PORTAL_COOKIE,
  PORTAL_COOKIE_PATH,
  SCOPES,
  PASSWORD_REQUIRED,
  normalizeScope,
  signPortalToken,
  verifyPortalToken,
  setPortalCookie,
  clearPortalCookie,
  startPortalSession,
  readPortalToken,
  createRequirePortalAuth,
  requirePortalAuth,
  hasFullScope,
  requireFullPortalScope,
};
