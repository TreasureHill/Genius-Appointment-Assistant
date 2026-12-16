const jwt = require('jsonwebtoken');
const env = require('../config/env');
const access = require('../services/access');

// Staff sessions and the API guards (docs/users-modules-design.md §2, §4.2).
//
// Session = the `sid` cookie (or a Bearer header): an HS256 JWT signed with
// JWT_SECRET, claims { sub, username, role, tv }, 7 days. The token only says
// WHO; what they may do is read from the User document on every request:
//
//   - authenticate verifies the JWT (HS256 only), refuses anything carrying an
//     audience (homeowner portal tokens are aud 'portal'; staff tokens never
//     have one) or an unknown role claim with 403, then loads the user by
//     `sub` through a per-process cache (USER_CACHE_TTL_MS = 30 s). A missing
//     or inactive user, or `tv` ≠ User.tokenVersion (a missing `tv` is 0),
//     answers 401 invalid_token and clears a cookie session. So deactivating
//     a user, changing their access or resetting their password takes effect
//     within 30 s everywhere, and at once in the process that made the change
//     (routes call invalidateUser).
//   - requireAuth = authenticate + the password gate: 403
//     password_change_required while User.mustChangePassword is set. /api/auth
//     uses authenticate alone, so /me, change-password and logout still work.
//   - req.user = { id, sub, username, name, role, admin, modules,
//     mustChangePassword }: `modules` is the effective access
//     (access.accessFor: an admin is manager on both) and `role` stays 'admin'
//     for admins, so older `req.user.role === 'admin'` checks keep working.
//     req.authUser is the cached user (frozen; profileFor(req.authUser) is
//     what /me answers).
//   - Guards (requireAdmin, requireModule, requireAnyModule, readsOrModule)
//     run after requireAuth and answer 403 { error: 'forbidden', message }.
//
// Nobody is logged out by the move to users and roles: tokens issued before
// it carry role 'admin' and no `tv` (= 0), and seedBoot.migrateUsers gives the
// old accounts role admin and tokenVersion 0.
//
// The cache only ever holds what the database said (or what login /
// change-password just read and signed): never passwordHash. signToken seeds
// it with the user it signs for, so the request right after a login is served
// without another lookup. Nothing read before an invalidateUser() is kept: a
// load that started earlier is not cached (global epoch), and login /
// change-password pass the mark they took before reading the user
// (signToken(user, { since: userCacheMark() })), so a user deactivated while
// they were signing in is not seeded back for 30 s either. The user lookup is
// a seam (_deps.loadUser) for tests.

const COOKIE = 'sid';
const TOKEN_TTL = '7d';
const COOKIE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const USER_CACHE_TTL_MS = 30 * 1000;
const USER_CACHE_MAX = 1000;
// What the middleware reads; never passwordHash.
const USER_FIELDS = 'username name email role modules active mustChangePassword tokenVersion lastLoginAt';

const deps = {
  // User by id (lean), or null. Lazy require: this module stays loadable (and
  // testable) without the models.
  loadUser: async (id) => {
    const mongoose = require('mongoose');
    if (!mongoose.isValidObjectId(id)) return null;
    return require('../models/User').findById(id).select(USER_FIELDS).lean();
  },
  now: () => Date.now(),
};

// ---------------------------------------------------------------------------
// User cache
// ---------------------------------------------------------------------------

const cache = new Map(); // id → { user, expiresAt }
let epoch = 0;

// The cached shape: only the fields access decisions and /me need, frozen so
// a handler can never change what the next request sees.
function cacheShape(doc) {
  const u = doc && typeof doc.toObject === 'function' ? doc.toObject() : doc || {};
  const m = u.modules || {};
  return Object.freeze({
    _id: String(u._id != null ? u._id : u.id),
    username: u.username || '',
    name: u.name || '',
    email: u.email || '',
    role: u.role,
    modules: Object.freeze({ appointments: m.appointments, monitoring: m.monitoring }),
    active: u.active !== false,
    mustChangePassword: Boolean(u.mustChangePassword),
    tokenVersion: Number(u.tokenVersion) || 0,
    lastLoginAt: u.lastLoginAt || null,
  });
}

function store(user) {
  if (!user._id || user._id === 'undefined') return;
  if (cache.size >= USER_CACHE_MAX) {
    const now = deps.now();
    for (const [id, e] of cache) if (e.expiresAt <= now) cache.delete(id);
    if (cache.size >= USER_CACHE_MAX) cache.delete(cache.keys().next().value);
  }
  cache.set(user._id, { user, expiresAt: deps.now() + USER_CACHE_TTL_MS });
}

// Cached user, or a fresh load (null when there is no such user). Throws when
// the lookup itself fails (database down).
async function loadCachedUser(id) {
  const hit = cache.get(id);
  if (hit && hit.expiresAt > deps.now()) return hit.user;
  if (hit) cache.delete(id);
  const started = epoch;
  const doc = await deps.loadUser(id);
  if (!doc) return null;
  const user = cacheShape(doc);
  if (epoch === started) store(user);
  return user;
}

/**
 * Forget a cached user so the next request reads the database. Call it after
 * every change to a user (users routes, change-password). No id = forget all.
 */
function invalidateUser(id) {
  epoch += 1;
  if (id == null) cache.clear();
  else cache.delete(String(id));
}

/**
 * An opaque mark of the cache's invalidation state. Take it BEFORE reading a
 * user and hand it to signToken(user, { since }): the user is then only
 * seeded into the cache if nothing was invalidated in between.
 */
function userCacheMark() {
  return epoch;
}

// ---------------------------------------------------------------------------
// Tokens and cookies
// ---------------------------------------------------------------------------

/**
 * Sign a session for a User (document or lean object) and seed the cache
 * with it. Claims { sub, username, role, tv }; HS256; 7 days.
 * @param {object} user
 * @param {{since?: number}} [opts] since: a userCacheMark() taken before the
 *   user was read; when anything was invalidated after it, the cache is not
 *   seeded (the next request reads the database)
 */
function signToken(user, { since } = {}) {
  const shaped = cacheShape(user);
  if (since === undefined || since === epoch) store(shaped);
  else cache.delete(shaped._id);
  return jwt.sign(
    { sub: shaped._id, username: shaped.username, role: shaped.role === 'admin' ? 'admin' : 'member', tv: shaped.tokenVersion },
    env.jwtSecret,
    { algorithm: 'HS256', expiresIn: TOKEN_TTL }
  );
}

function setAuthCookie(res, token) {
  res.cookie(COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: env.cookieSecure,
    path: '/',
    maxAge: COOKIE_MAX_AGE_MS,
  });
}

function clearAuthCookie(res) {
  res.clearCookie(COOKIE, { path: '/' });
}

// The session token: the sid cookie first, else a Bearer header. Only these
// two are read, so a homeowner's psid cookie never reaches jwt.verify.
function readToken(req) {
  return readTokenWithSource(req).token;
}

function readTokenWithSource(req) {
  const fromCookie = req.cookies && req.cookies[COOKIE];
  if (fromCookie) return { token: fromCookie, cookie: true };
  const auth = req.headers && req.headers.authorization;
  if (auth && auth.startsWith('Bearer ')) return { token: auth.slice(7), cookie: false };
  return { token: null, cookie: false };
}

// ---------------------------------------------------------------------------
// authenticate / requireAuth
// ---------------------------------------------------------------------------

const NOT_STAFF = Object.freeze({ error: 'forbidden', message: 'This is not a staff session' });
const PASSWORD_CHANGE_REQUIRED = Object.freeze({
  error: 'password_change_required',
  message: 'Set a new password to continue',
});

// req.user for a loaded user (see the header).
function requestUser(user) {
  const a = access.accessFor(user);
  return {
    id: user._id,
    sub: user._id,
    username: user.username,
    name: user.name,
    role: a.admin ? 'admin' : 'member',
    admin: a.admin,
    modules: a.modules,
    mustChangePassword: user.mustChangePassword,
  };
}

function createAuthenticate({ gate }) {
  return async function authenticateSession(req, res, next) {
    const { token, cookie } = readTokenWithSource(req);
    if (!token) return res.status(401).json({ error: 'unauthenticated' });
    let claims;
    try {
      claims = jwt.verify(token, env.jwtSecret, { algorithms: ['HS256'] });
    } catch {
      return res.status(401).json({ error: 'invalid_token' });
    }
    // Defence in depth in case the portal and admin secrets were ever the
    // same: a token with an audience (portal) or a role we never issue is not
    // a staff session.
    if (!claims || typeof claims !== 'object' || claims.aud !== undefined || !access.ROLES.includes(claims.role)) {
      return res.status(403).json({ ...NOT_STAFF });
    }
    const refuse = () => {
      if (cookie) clearAuthCookie(res);
      return res.status(401).json({ error: 'invalid_token' });
    };
    if (typeof claims.sub !== 'string' || !claims.sub) return refuse();
    let user;
    try {
      user = await loadCachedUser(claims.sub);
    } catch (err) {
      console.warn('[auth] user lookup failed:', err && err.message);
      return res.status(503).json({ error: 'auth_unavailable', message: 'Could not check your session right now; try again shortly' });
    }
    const tv = claims.tv === undefined ? 0 : claims.tv;
    if (!user || user.active === false || user.tokenVersion !== tv) return refuse();
    req.user = requestUser(user);
    req.authUser = user;
    if (gate && user.mustChangePassword) return res.status(403).json({ ...PASSWORD_CHANGE_REQUIRED });
    return next();
  };
}

const authenticate = createAuthenticate({ gate: false });
const requireAuth = createAuthenticate({ gate: true });

// ---------------------------------------------------------------------------
// Guards (after requireAuth)
// ---------------------------------------------------------------------------

const forbid = (res, message) => res.status(403).json({ error: 'forbidden', message });
const unauthenticated = (res) => res.status(401).json({ error: 'unauthenticated' });
const isRead = (req) => req.method === 'GET' || req.method === 'HEAD';
const label = (module) => access.MODULE_LABEL[module];

function assertModule(module, where) {
  if (!access.MODULES.includes(module)) throw new Error(`${where}: unknown module "${module}"`);
}

function requireAdmin(req, res, next) {
  if (!req.user) return unauthenticated(res);
  if (!access.accessFor(req.user).admin) return forbid(res, 'Only an admin can do this');
  return next();
}

/**
 * Guard: the module at `level` or above ('staff' | 'manager'). Bad arguments
 * throw at mount time, so a typo can never become an open route.
 */
function requireModule(module, level = 'staff') {
  assertModule(module, 'requireModule');
  if (level !== 'staff' && level !== 'manager') throw new Error(`requireModule: level must be staff or manager, not "${level}"`);
  const message = `This needs ${label(module)}${level === 'manager' ? ' manager' : ''} access`;
  return function requireModuleGuard(req, res, next) {
    if (!req.user) return unauthenticated(res);
    if (!access.can(req.user, module, level)) return forbid(res, message);
    return next();
  };
}

/** Guard: admin, or staff in at least one module. */
function requireAnyModule(req, res, next) {
  if (!req.user) return unauthenticated(res);
  if (!access.canAny(req.user)) return forbid(res, 'Your account has no access yet; ask an admin');
  return next();
}

/**
 * Guard for data both modules read but one module owns: GET / HEAD pass with
 * staff in any of `readModules`; every other method needs `writeModule` ≥
 * staff.
 */
function readsOrModule(readModules, writeModule) {
  if (!Array.isArray(readModules) || !readModules.length) throw new Error('readsOrModule: readModules must be a non-empty array');
  readModules.forEach((m) => assertModule(m, 'readsOrModule'));
  assertModule(writeModule, 'readsOrModule');
  const readMessage = `This needs ${readModules.map(label).join(' or ')} access`;
  const writeMessage = `Changing this needs ${label(writeModule)} access`;
  return function readsOrModuleGuard(req, res, next) {
    if (!req.user) return unauthenticated(res);
    if (isRead(req)) {
      if (!readModules.some((m) => access.can(req.user, m, 'staff'))) return forbid(res, readMessage);
    } else if (!access.can(req.user, writeModule, 'staff')) {
      return forbid(res, writeMessage);
    }
    return next();
  };
}

module.exports = {
  signToken,
  setAuthCookie,
  clearAuthCookie,
  readToken,
  authenticate,
  requireAuth,
  requireAdmin,
  requireModule,
  requireAnyModule,
  readsOrModule,
  invalidateUser,
  userCacheMark,
  USER_CACHE_TTL_MS,
  PASSWORD_CHANGE_REQUIRED,
  _deps: deps,
};
