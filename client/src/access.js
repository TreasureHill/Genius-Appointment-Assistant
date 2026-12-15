// Users, roles and the two modules (docs/users-modules-design.md §5): the
// client-side mirror of server/src/services/access.js. Pure (no React, no
// DOM) so it can be exercised outside the browser. The server is the
// authority: these helpers only decide what to show, every endpoint checks
// again.

export const MODULES = ['appointments', 'monitoring'];
export const LEVELS = ['none', 'staff', 'manager']; // ordered
export const MODULE_LABEL = { appointments: 'Genius Appointments', monitoring: 'Alarm Monitoring' };
export const MODULE_HOME = { appointments: '/', monitoring: '/contracts' };
export const LEVEL_LABEL = { none: 'No access', staff: 'Staff', manager: 'Manager' };
export const ROLE_LABEL = { admin: 'Admin', member: 'Member' };

const rank = (level) => Math.max(0, LEVELS.indexOf(level));

// Server profile → the shape the app works with. Missing fields get safe
// values; an older server answers { username, role } only, and 'admin' was
// its only role, so that session keeps full access.
export function normalizeProfile(p) {
  if (!p || typeof p !== 'object' || !p.username) return null;
  const admin = p.admin === true || p.role === 'admin';
  const modules = {};
  for (const m of MODULES) {
    const raw = p.modules && p.modules[m];
    modules[m] = admin ? 'manager' : LEVELS.includes(raw) ? raw : 'none';
  }
  return {
    ...p,
    id: p.id || p._id || '',
    name: typeof p.name === 'string' ? p.name : '',
    email: typeof p.email === 'string' ? p.email : '',
    role: admin ? 'admin' : 'member',
    admin,
    modules,
    active: p.active !== false,
    mustChangePassword: p.mustChangePassword === true,
  };
}

// can(user, 'monitoring') — staff or better; can(user, 'monitoring', 'manager').
export function canAccess(user, module, level = 'staff') {
  if (!user || user.active === false) return false;
  if (user.admin) return true;
  const need = Math.max(1, rank(level)); // 'none' is never a requirement
  return rank(user.modules && user.modules[module]) >= need;
}

export function accessibleModules(user) {
  return MODULES.filter((m) => canAccess(user, m));
}

// Who is signed in and what they can open, as one string. When it changes
// (another tab signed in as someone else, or the same person came back with
// different access) every page must load again as that account: App.jsx keys
// the signed-in tree with it.
export function sessionKeyOf(user) {
  if (!user) return 'signed-out';
  const m = user.modules || {};
  return [user.id || user.username || '', user.admin ? 'admin' : 'member', m.appointments || 'none', m.monitoring || 'none'].join('|');
}

export const sameAccount = (a, b) => Boolean(a && b) && (a.id || a.username) === (b.id || b.username);
export const sameAccess = (a, b) => sessionKeyOf(a) === sessionKeyOf(b);

// Nothing the app shows differs (so a re-read profile need not re-render).
const PROFILE_FIELDS = ['username', 'name', 'email', 'role', 'active', 'mustChangePassword', 'lastLoginAt'];
export function sameProfile(a, b) {
  if (!a || !b) return a === b;
  return sameAccess(a, b) && PROFILE_FIELDS.every((k) => String(a[k] ?? '') === String(b[k] ?? ''));
}

// Where "home" is: the dashboard with Genius Appointments, the contracts
// list for monitoring-only users, the "no access yet" page otherwise.
export function homePathFor(user) {
  if (canAccess(user, 'appointments')) return '/';
  if (canAccess(user, 'monitoring')) return '/contracts';
  return '/';
}

export function homeLabelFor(user) {
  if (canAccess(user, 'appointments')) return 'the dashboard';
  if (canAccess(user, 'monitoring')) return 'Contracts';
  return 'the start page';
}

const APPOINTMENT_PATHS = ['/board', '/projects', '/lots', '/templates', '/import', '/queue', '/activity', '/history', '/calendly', '/reports', '/reviews', '/settings'];
const under = (path, base) => path === base || path.startsWith(`${base}/`);

// The Board and the lot pages: Genius Appointments pages that Alarm
// Monitoring staff open too. Both modules read lots (the server trims what a
// monitoring-only reader gets), and the Mark closed control sits in the lot
// page's Alarm Monitoring card (POST /api/lots/:id/closing is open to
// monitoring staff). A monitoring-only user sees them read-only.
export const LOT_PAGE_MODULES = ['appointments', 'monitoring'];
const LOT_PAGE_PATHS = ['/board', '/lots'];
export const canOpenLotPages = (user) => LOT_PAGE_MODULES.some((m) => canAccess(user, m));

// The module a page belongs to, for the sidebar: /contracts* is Alarm
// Monitoring, the appointment pages are Genius Appointments, everything else
// (/account, /users, unknown paths) belongs to neither.
export function moduleForPath(pathname) {
  const p = String(pathname || '/');
  if (under(p, '/contracts')) return 'monitoring';
  if (p === '/' || APPOINTMENT_PATHS.some((b) => under(p, b))) return 'appointments';
  return null;
}

// What a page needs (mirrors the route guards in App.jsx); null = any
// signed-in user. `anyOf`: staff of any of those modules. Used to decide
// where to land after signing in.
export function routeAccess(pathname) {
  const p = String(pathname || '/');
  if (under(p, '/users')) return { admin: true };
  if (p === '/contracts/revenue' || p === '/contracts/settings') return { module: 'monitoring', level: 'manager' };
  if (p === '/settings') return { module: 'appointments', level: 'manager' };
  if (p === '/') return null; // Home redirects by access itself
  if (LOT_PAGE_PATHS.some((b) => under(p, b))) return { anyOf: LOT_PAGE_MODULES, level: 'staff' };
  const module = moduleForPath(p);
  return module ? { module, level: 'staff' } : null;
}

export function canVisit(user, pathname) {
  const need = routeAccess(String(pathname || '/').split(/[?#]/)[0]);
  if (!need) return Boolean(user);
  if (need.admin) return Boolean(user && user.admin);
  if (need.anyOf) return need.anyOf.some((m) => canAccess(user, m, need.level));
  return canAccess(user, need.module, need.level);
}

// DocuSign's consent return: DOCUSIGN_REDIRECT_URI defaults to
// APP_URL/settings, so after "Grant consent" DocuSign sends the browser to
// /settings?code=… (?error=… when refused). The DocuSign card is in Alarm
// Monitoring settings › Integrations, so that is where the return lands:
// App.jsx when signed in, Login when the session ended in the meantime.
export const DOCUSIGN_CONSENT_LANDING = '/contracts/settings?tab=integrations';
export function isDocusignConsentReturn(pathname, search) {
  // Matched like the /settings route (any case, trailing slash allowed).
  if (String(pathname || '').replace(/\/+$/, '').toLowerCase() !== '/settings') return false;
  const q = new URLSearchParams(search || '');
  return q.has('code') || q.has('error');
}

// Where to go after signing in, from the location the auth guard bounced the
// user from (Protected's state.from): that page again, or the consent
// landing above for DocuSign's return. Login still checks canVisit on it.
export function returnPathAfterLogin(from) {
  if (!from || !from.pathname) return '/';
  if (isDocusignConsentReturn(from.pathname, from.search)) return DOCUSIGN_CONSENT_LANDING;
  return from.pathname + (from.search || '');
}

// "JS" for Jordan Smith, "A" for admin (avatars).
export function initialsOf(user) {
  const src = String((user && (user.name || user.username)) || '?').trim() || '?';
  const parts = src.split(/[\s._-]+/).filter(Boolean);
  const letters = parts.length > 1 ? parts[0][0] + parts[parts.length - 1][0] : src.slice(0, 1);
  return letters.toUpperCase();
}

// "Genius Appointments: Manager · Alarm Monitoring: Staff" for tooltips.
export function accessSummary(user) {
  if (!user) return '';
  if (user.admin) return 'Admin: manages both modules, users and system actions';
  const parts = MODULES.filter((m) => canAccess(user, m)).map((m) => `${MODULE_LABEL[m]}: ${LEVEL_LABEL[user.modules[m]]}`);
  return parts.length ? parts.join(' · ') : 'No module access yet';
}

// ---------------------------------------------------------------------------
// Passwords
// ---------------------------------------------------------------------------
// The server rule (access.validatePassword): at least 10 characters, not one
// character repeated (like "aaaaaaaaaa"), not the username. The client checks
// first so the common mistakes never make a round trip; the server checks
// again.
export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 200;
export const PASSWORD_RULE = `At least ${PASSWORD_MIN} characters, not one character repeated, and not the username.`;

// Characters as the server counts them (code points: an emoji is one).
export const charCount = (s) => Array.from(String(s == null ? '' : s)).length;
export const isOneRepeatedChar = (s) => /^(.)\1*$/su.test(String(s || ''));

export function passwordProblem(pw, username) {
  const s = String(pw == null ? '' : pw);
  if (!s) return 'Enter a password.';
  const n = charCount(s);
  if (n < PASSWORD_MIN) return `Use at least ${PASSWORD_MIN} characters (${n} so far).`;
  if (n > PASSWORD_MAX) return `Use at most ${PASSWORD_MAX} characters.`;
  if (isOneRepeatedChar(s)) return 'Use more than one kind of character (not one character repeated).';
  const name = String(username || '').trim().toLowerCase();
  if (name && s.trim().toLowerCase() === name) return 'The password cannot be the username.';
  return null;
}

// A temporary password an admin can read out or paste: 3 groups of 4 from an
// alphabet without look-alikes (no 0/O, 1/l/I), e.g. "Xk7m-Pq4r-Tz9w"
// (12 random characters, ~70 bits). Always passes passwordProblem.
const PW_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
export function generatePassword(groups = 3, size = 4) {
  const n = groups * size;
  const values = new Uint32Array(n);
  globalThis.crypto.getRandomValues(values);
  let out = '';
  for (let i = 0; i < n; i += 1) {
    if (i && i % size === 0) out += '-';
    out += PW_ALPHABET[values[i] % PW_ALPHABET.length];
  }
  return out;
}

// Usernames: what the server stores (trimmed, lowercase). Letters, digits and
// . _ - keep them easy to type on any device.
export const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,39}$/;
export function usernameProblem(u) {
  const s = String(u || '').trim().toLowerCase();
  if (!s) return 'Enter a username.';
  if (!USERNAME_RE.test(s)) return 'Use 2–40 lowercase letters, numbers, dots, dashes or underscores (starting with a letter or number).';
  return null;
}

export const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

// An unexpected server failure answers a bare { error: 'server_error' } (the
// details are in the server log, never in the answer). api.js puts this
// sentence in err.message for it, so a page that prints err.message never
// shows the code; authErrorText and fmt.js errText use it too.
export const SERVER_ERROR_TEXT = 'Something went wrong on the server. Please try again; if it keeps happening, check the server log.';

// A readable sentence for the errors these pages can meet (server code →
// words). `data.message` from the server wins when it has one.
const AUTH_ERRORS = {
  invalid_credentials: 'Wrong username or password.',
  username_and_password_required: 'Enter your username and password.',
  weak_password: PASSWORD_RULE,
  password_change_required: 'Set your own password first.',
  forbidden: 'Your account does not have access to this.',
  unauthenticated: 'Your session has ended. Sign in again.',
  invalid_token: 'Your session has ended. Sign in again.',
  invalid_state: 'That change is not allowed.',
  not_found: 'Not found.',
  too_many_requests: 'Too many attempts. Wait a few minutes and try again.',
};

// `pageFallback` is the page's own sentence ("The reports could not be
// loaded."): shown for answers that carry no sentence of their own, an
// unexpected server failure included; without one those get a generic text.
export function authErrorText(e, pageFallback) {
  const fallback = pageFallback || 'Something went wrong. Try again.';
  if (!e) return fallback;
  const msg = e.data && typeof e.data.message === 'string' && e.data.message.trim();
  if (msg) return msg;
  if (Number(e.status) === 429) return AUTH_ERRORS.too_many_requests;
  // An HTTP error without a JSON body (a proxy's 502 page, a crash): the
  // message is only the status text ("Internal Server Error").
  if (Number(e.status) >= 400 && !e.data) return fallback;
  const code = (e.data && e.data.error) || e.message || '';
  if (code === 'server_error' || code === SERVER_ERROR_TEXT) return pageFallback || SERVER_ERROR_TEXT;
  if (AUTH_ERRORS[code]) return AUTH_ERRORS[code];
  if (e instanceof TypeError || /failed to fetch|networkerror|load failed/i.test(String(code))) return 'The server could not be reached. Check the connection and try again.';
  // A sentence is shown as is; a bare code or HTTP status text is not.
  return /\s/.test(String(code).trim()) ? code : fallback;
}
