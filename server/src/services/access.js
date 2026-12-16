// Users, roles and module access (docs/users-modules-design.md §1–§4.1).
//
// Pure: no database, no Express. middleware/auth.js, routes/auth.js,
// routes/users.js and the response filters (lots, dashboard, activity) all
// read access through these functions, so the rules live in one place:
//
//   - Two modules, MODULES = appointments (Genius Appointments) and
//     monitoring (Alarm Monitoring). Each member has one level per module,
//     LEVELS = none < staff < manager (the array order IS the ranking).
//   - Role 'admin' has everything: manager on both modules whatever the
//     stored `modules` say (those only matter if the admin is later demoted),
//     plus the Users page and system actions. Role 'member' has exactly the
//     stored levels.
//   - An inactive user (active === false) has no access at all. A missing
//     `active` is active (documents written before the field existed).
//   - Anything unknown counts as no access: a junk level is 'none', a
//     missing / unknown role is a member. Legacy accounts (before roles) are
//     turned into admins by scripts/seedBoot.migrateUsers at boot, never by
//     guessing here.
//
// profileFor(user) is the one user shape the API sends (login, /me, users
// list): it never carries passwordHash or tokenVersion. Its `modules` are what
// the user can do: manager / manager for an admin, the stored levels for a
// member (also while inactive, so the Users page edits the real values).

const MODULES = Object.freeze(['appointments', 'monitoring']);
const LEVELS = Object.freeze(['none', 'staff', 'manager']);
const ROLES = Object.freeze(['admin', 'member']);
const MODULE_LABEL = Object.freeze({ appointments: 'Genius Appointments', monitoring: 'Alarm Monitoring' });

const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,39}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const NAME_MAX = 100;
const EMAIL_MAX = 254;
const PASSWORD_MIN = 10;
const PASSWORD_MAX = 200;

const rank = (level) => LEVELS.indexOf(level); // -1 for anything unknown
const levelOf = (v) => (LEVELS.includes(v) ? v : 'none');
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined;

const noModules = () => ({ appointments: 'none', monitoring: 'none' });
const allModules = () => ({ appointments: 'manager', monitoring: 'manager' });

// The stored levels, normalised (junk → 'none').
function storedModules(user) {
  const m = (user && user.modules) || {};
  return { appointments: levelOf(m.appointments), monitoring: levelOf(m.monitoring) };
}

/**
 * What a user can do right now.
 * @returns {{admin: boolean, modules: {appointments: string, monitoring: string}}}
 *   admin → manager on both; inactive (or no user) → none on both
 */
function accessFor(user) {
  if (!user || user.active === false) return { admin: false, modules: noModules() };
  if (user.role === 'admin') return { admin: true, modules: allModules() };
  return { admin: false, modules: storedModules(user) };
}

/** Does the user have at least `level` in `module`? Unknown module / level → false. */
function can(user, module, level = 'staff') {
  if (!MODULES.includes(module) || rank(level) < 0) return false;
  return rank(accessFor(user).modules[module]) >= rank(level);
}

/** Admin, or at least staff in one module. */
function canAny(user) {
  const a = accessFor(user);
  return a.admin || MODULES.some((m) => rank(a.modules[m]) >= rank('staff'));
}

/**
 * The public user shape (see the header). Accepts a User document, a lean
 * object or a cached user; never reads passwordHash.
 */
function profileFor(user) {
  const u = user && typeof user.toObject === 'function' ? user.toObject() : user || {};
  const role = u.role === 'admin' ? 'admin' : 'member';
  const id = u._id != null ? u._id : u.id;
  return {
    id: id != null ? String(id) : '',
    username: u.username || '',
    name: u.name || '',
    email: u.email || '',
    role,
    admin: role === 'admin',
    modules: role === 'admin' ? allModules() : storedModules(u),
    mustChangePassword: Boolean(u.mustChangePassword),
    active: u.active !== false,
    lastLoginAt: u.lastLoginAt || null,
  };
}

/**
 * Password rules (pure): ≥ 10 characters, at most 200, not one character
 * repeated, not the username (case-insensitive). Characters are counted as
 * code points, so an emoji is one.
 * @param {string} pw
 * @param {string} [username] the account's login name, when known
 * @returns {string|null} the problem, or null when the password is fine
 */
function validatePassword(pw, username = '') {
  if (typeof pw !== 'string' || !pw) return 'Password is required';
  const length = Array.from(pw).length;
  if (length < PASSWORD_MIN) return `Password must be at least ${PASSWORD_MIN} characters`;
  if (length > PASSWORD_MAX) return `Password must be at most ${PASSWORD_MAX} characters`;
  if (/^(.)\1*$/su.test(pw)) return 'Password cannot be one character repeated';
  const name = String(username || '').trim().toLowerCase();
  if (name && pw.trim().toLowerCase() === name) return 'Password cannot be the username';
  return null;
}

// Single-line text: control characters become spaces, then trimmed.
const cleanLine = (s) => String(s).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();

/**
 * Validate a create (POST /api/users) or update (PATCH /api/users/:id) body.
 *
 * creating: username (2–40 of a-z 0-9 . _ -, starting with a letter or digit;
 * lowercased) and password (validatePassword) are required; name, email,
 * role and modules default to '', '', 'member' and none / none.
 * updating: only the fields present are returned (name, email, role, modules,
 * active); `modules` may be partial ({ monitoring: 'staff' }) and is merged
 * over the stored levels by the route. A username in an update body is
 * ignored (usernames never change); a password is refused (reset-password
 * changes passwords). Unknown fields are ignored.
 *
 * @param {object} body
 * @param {{creating?: boolean}} [opts]
 * @returns {{value: object, problems: Array<{field: string, message: string}>}}
 */
function validateUserInput(body, { creating = false } = {}) {
  const problems = [];
  const value = {};
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { value, problems: [{ field: '', message: 'A JSON object body is required' }] };
  }
  const bad = (field, message) => problems.push({ field, message });

  if (creating) {
    const username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
    if (!username) bad('username', 'Username is required');
    else if (!USERNAME_RE.test(username)) {
      bad('username', 'Username must be 2–40 letters, digits, dots, dashes or underscores, starting with a letter or digit');
    } else value.username = username;
  }

  if (own(body, 'name')) {
    if (typeof body.name !== 'string') bad('name', 'Name must be text');
    else {
      const name = cleanLine(body.name);
      if (name.length > NAME_MAX) bad('name', `Name must be at most ${NAME_MAX} characters`);
      else value.name = name;
    }
  } else if (creating) value.name = '';

  if (own(body, 'email')) {
    if (typeof body.email !== 'string') bad('email', 'Email must be text');
    else {
      const email = body.email.trim().toLowerCase();
      if (email && (email.length > EMAIL_MAX || !EMAIL_RE.test(email))) bad('email', 'Email address is not valid');
      else value.email = email;
    }
  } else if (creating) value.email = '';

  if (own(body, 'role')) {
    if (!ROLES.includes(body.role)) bad('role', 'Role must be admin or member');
    else value.role = body.role;
  } else if (creating) value.role = 'member';

  if (own(body, 'modules')) {
    const m = body.modules;
    if (!m || typeof m !== 'object' || Array.isArray(m)) bad('modules', 'Modules must be an object');
    else {
      const given = {};
      for (const [key, level] of Object.entries(m)) {
        if (!MODULES.includes(key)) bad(`modules.${key}`, `Unknown module "${String(key).slice(0, 40)}"`);
        else if (!LEVELS.includes(level)) bad(`modules.${key}`, `${MODULE_LABEL[key]} access must be none, staff or manager`);
        else given[key] = level;
      }
      value.modules = creating ? { ...noModules(), ...given } : given;
    }
  } else if (creating) value.modules = noModules();

  if (own(body, 'active')) {
    if (typeof body.active !== 'boolean') bad('active', 'Active must be true or false');
    else value.active = body.active;
  }

  if (creating) {
    const problem = validatePassword(body.password, value.username || '');
    if (problem) bad('password', problem);
    else value.password = body.password;
  } else if (own(body, 'password')) {
    bad('password', 'Passwords are changed with Reset password, not here');
  }

  return { value, problems };
}

module.exports = {
  MODULES,
  LEVELS,
  ROLES,
  MODULE_LABEL,
  accessFor,
  can,
  canAny,
  profileFor,
  validateUserInput,
  validatePassword,
};
