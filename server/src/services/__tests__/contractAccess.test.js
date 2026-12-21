/**
 * Users, roles and module access (docs/users-modules-design.md §2–§4.2):
 * services/access (pure rules), middleware/auth (sessions, the 30 s user
 * cache, the password-change gate, every guard), the template editor and
 * contracts manager-path guards, the REAL index.js mount table (loaded with
 * stand-in routers and a database that never connects: guards, slash
 * collapsing, the error handler, trust proxy), seedBoot.migrateUsers, and the
 * response filters of routes/lots, dashboard and activity. No database: the
 * user loader and the model statics are stubbed and restored at the end, and
 * every module swapped in for index.js is put back right after it loads.
 */
const assert = require('assert');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const { t, group, done } = require('./contractHarness')(__filename);
const env = require('../../config/env');
const access = require('../access');
const auth = require('../../middleware/auth');
const { signPortalToken } = require('../../middleware/portalAuth');

const { MODULES, LEVELS, ROLES, MODULE_LABEL, accessFor, can, canAny, profileFor, validateUserInput, validatePassword } = access;

// ---------------------------------------------------------------------------
group('services/access: constants');

t('MODULES, LEVELS (ordered), ROLES and labels are fixed and frozen', () => {
  assert.deepStrictEqual(MODULES, ['appointments', 'monitoring']);
  assert.deepStrictEqual(LEVELS, ['none', 'staff', 'manager']);
  assert.deepStrictEqual(ROLES, ['admin', 'member']);
  assert.deepStrictEqual(MODULE_LABEL, { appointments: 'Genius Appointments', monitoring: 'Alarm Monitoring' });
  for (const x of [MODULES, LEVELS, ROLES, MODULE_LABEL]) assert.ok(Object.isFrozen(x));
});
t('exports exactly the §4.1 contract', () => {
  assert.deepStrictEqual(Object.keys(access).sort(), [
    'LEVELS',
    'MODULES',
    'MODULE_LABEL',
    'ROLES',
    'accessFor',
    'can',
    'canAny',
    'profileFor',
    'validatePassword',
    'validateUserInput',
  ]);
});

// ---------------------------------------------------------------------------
group('accessFor / can / canAny');

const member = (appointments, monitoring, extra = {}) => ({ role: 'member', modules: { appointments, monitoring }, active: true, ...extra });

t('admin → manager on both, whatever is stored', () => {
  assert.deepStrictEqual(accessFor({ role: 'admin', modules: { appointments: 'none', monitoring: 'staff' } }), {
    admin: true,
    modules: { appointments: 'manager', monitoring: 'manager' },
  });
  assert.deepStrictEqual(accessFor({ role: 'admin' }).modules, { appointments: 'manager', monitoring: 'manager' }, 'legacy admin with no modules');
});
t('member → the stored levels; junk and missing levels are none', () => {
  assert.deepStrictEqual(accessFor(member('staff', 'manager')), { admin: false, modules: { appointments: 'staff', monitoring: 'manager' } });
  assert.deepStrictEqual(accessFor({ role: 'member', modules: { appointments: 'owner', monitoring: 7 } }).modules, { appointments: 'none', monitoring: 'none' });
  assert.deepStrictEqual(accessFor({ role: 'member' }).modules, { appointments: 'none', monitoring: 'none' });
});
t('inactive users, missing users and unknown roles have no access', () => {
  const none = { admin: false, modules: { appointments: 'none', monitoring: 'none' } };
  assert.deepStrictEqual(accessFor({ role: 'admin', active: false }), none);
  assert.deepStrictEqual(accessFor(member('manager', 'manager', { active: false })), none);
  assert.deepStrictEqual(accessFor(null), none);
  assert.deepStrictEqual(accessFor(undefined), none);
  assert.strictEqual(accessFor({ role: 'owner', modules: { appointments: 'staff' } }).admin, false);
  assert.strictEqual(accessFor({ modules: { appointments: 'staff' } }).modules.appointments, 'staff', 'no role = member');
  assert.strictEqual(accessFor({ role: 'admin', active: undefined }).admin, true, 'a missing active flag is active');
});
t('can: ordered levels, default staff; unknown module / level → false', () => {
  const u = member('staff', 'manager');
  assert.strictEqual(can(u, 'appointments'), true);
  assert.strictEqual(can(u, 'appointments', 'staff'), true);
  assert.strictEqual(can(u, 'appointments', 'manager'), false);
  assert.strictEqual(can(u, 'monitoring', 'manager'), true);
  assert.strictEqual(can(u, 'monitoring', 'none'), true);
  assert.strictEqual(can(member('none', 'none'), 'appointments'), false);
  assert.strictEqual(can(u, 'billing'), false);
  assert.strictEqual(can(u, 'appointments', 'owner'), false);
  assert.strictEqual(can({ role: 'admin' }, 'monitoring', 'manager'), true);
  assert.strictEqual(can({ role: 'admin', active: false }, 'monitoring'), false);
  assert.strictEqual(can(null, 'appointments'), false);
});
t('canAny: admin or any module at staff or above', () => {
  assert.strictEqual(canAny({ role: 'admin' }), true);
  assert.strictEqual(canAny(member('staff', 'none')), true);
  assert.strictEqual(canAny(member('none', 'manager')), true);
  assert.strictEqual(canAny(member('none', 'none')), false);
  assert.strictEqual(canAny(member('manager', 'manager', { active: false })), false);
  assert.strictEqual(canAny(null), false);
});
t('access works on the req.user the middleware builds (effective modules, role kept)', () => {
  const reqUser = { id: 'x', role: 'admin', admin: true, modules: { appointments: 'manager', monitoring: 'manager' } };
  assert.strictEqual(can(reqUser, 'monitoring', 'manager'), true);
  const staff = { id: 'y', role: 'member', admin: false, modules: { appointments: 'staff', monitoring: 'none' } };
  assert.strictEqual(can(staff, 'appointments'), true);
  assert.strictEqual(can(staff, 'monitoring'), false);
});

// ---------------------------------------------------------------------------
group('profileFor');

t('the public shape: no hash, no tokenVersion, id as a string', () => {
  const p = profileFor({
    _id: { toString: () => '64f0000000000000000000aa' },
    username: 'jane',
    name: 'Jane Roe',
    email: 'jane@example.com',
    passwordHash: '$2a$10$secret',
    tokenVersion: 4,
    role: 'member',
    modules: { appointments: 'staff', monitoring: 'none' },
    active: true,
    mustChangePassword: true,
    lastLoginAt: new Date('2026-12-01T10:00:00Z'),
  });
  assert.deepStrictEqual(Object.keys(p), ['id', 'username', 'name', 'email', 'role', 'admin', 'modules', 'mustChangePassword', 'active', 'lastLoginAt']);
  assert.strictEqual(p.id, '64f0000000000000000000aa');
  assert.strictEqual(p.admin, false);
  assert.deepStrictEqual(p.modules, { appointments: 'staff', monitoring: 'none' });
  assert.strictEqual(p.mustChangePassword, true);
  assert.ok(!JSON.stringify(p).includes('secret') && !('tokenVersion' in p));
});
t('admins show manager on both; inactive members keep their stored levels (the Users page edits them)', () => {
  const admin = profileFor({ _id: 'a', username: 'boss', role: 'admin', modules: { appointments: 'none', monitoring: 'none' } });
  assert.strictEqual(admin.admin, true);
  assert.deepStrictEqual(admin.modules, { appointments: 'manager', monitoring: 'manager' });
  const off = profileFor({ _id: 'b', username: 'gone', role: 'member', active: false, modules: { appointments: 'manager', monitoring: 'staff' } });
  assert.strictEqual(off.active, false);
  assert.deepStrictEqual(off.modules, { appointments: 'manager', monitoring: 'staff' });
});
t('defaults for a legacy / partial document and a Mongoose document', () => {
  const p = profileFor({ _id: 'c', username: 'old' });
  assert.deepStrictEqual(p, {
    id: 'c',
    username: 'old',
    name: '',
    email: '',
    role: 'member',
    admin: false,
    modules: { appointments: 'none', monitoring: 'none' },
    mustChangePassword: false,
    active: true,
    lastLoginAt: null,
  });
  const User = require('../../models/User');
  const doc = new User({ username: 'Doc', passwordHash: 'h', role: 'admin' });
  const fromDoc = profileFor(doc);
  assert.strictEqual(fromDoc.id, String(doc._id));
  assert.strictEqual(fromDoc.username, 'doc', 'lowercased by the schema');
  assert.strictEqual(fromDoc.admin, true);
});

// ---------------------------------------------------------------------------
group('validatePassword');

t('≥ 10 characters (code points), ≤ 200', () => {
  assert.strictEqual(validatePassword('short9chr'), 'Password must be at least 10 characters');
  assert.strictEqual(validatePassword('ten-chars!'), null);
  assert.strictEqual(validatePassword('😀😀😀😀😀ab12'), 'Password must be at least 10 characters', '9 code points, 14 UTF-16 units');
  assert.strictEqual(validatePassword('x'.repeat(199) + 'y'), null);
  assert.strictEqual(validatePassword('x'.repeat(200) + 'y'), 'Password must be at most 200 characters');
});
t('not one character repeated (whitespace and emoji included)', () => {
  assert.strictEqual(validatePassword('aaaaaaaaaaaa'), 'Password cannot be one character repeated');
  assert.strictEqual(validatePassword(' '.repeat(12)), 'Password cannot be one character repeated');
  assert.strictEqual(validatePassword('😀'.repeat(10)), 'Password cannot be one character repeated');
  assert.strictEqual(validatePassword('aaaaaaaaaab'), null);
});
t('not the username (case-insensitive, surrounding spaces ignored)', () => {
  assert.strictEqual(validatePassword('jane.roe.2026', 'jane.roe.2026'), 'Password cannot be the username');
  assert.strictEqual(validatePassword('JANE.ROE.2026 ', 'jane.roe.2026'), 'Password cannot be the username');
  assert.strictEqual(validatePassword('jane.roe.2026!', 'jane.roe.2026'), null);
  assert.strictEqual(validatePassword('jane.roe.2026'), null, 'no username given');
});
t('missing or non-string → required', () => {
  for (const v of [undefined, null, '', 12345678901, ['a'.repeat(12)], { pw: 1 }]) {
    assert.strictEqual(validatePassword(v), 'Password is required', JSON.stringify(v));
  }
});

// ---------------------------------------------------------------------------
group('validateUserInput');

const fields = (r) => r.problems.map((p) => p.field);

t('create: defaults (member, no modules, blank name / email) and a normalised username', () => {
  const r = validateUserInput({ username: '  Jane.Roe ', password: 'a-long-temp-pass' }, { creating: true });
  assert.deepStrictEqual(r.problems, []);
  assert.deepStrictEqual(r.value, {
    username: 'jane.roe',
    name: '',
    email: '',
    role: 'member',
    modules: { appointments: 'none', monitoring: 'none' },
    password: 'a-long-temp-pass',
  });
});
t('create: every field validated, all problems reported with their field', () => {
  const r = validateUserInput(
    { username: 'a', name: 5, email: 'not-an-email', role: 'owner', modules: { appointments: 'boss', billing: 'staff' }, active: 'yes', password: 'short' },
    { creating: true }
  );
  assert.deepStrictEqual(fields(r).sort(), ['active', 'email', 'modules.appointments', 'modules.billing', 'name', 'password', 'role', 'username']);
  assert.strictEqual(validateUserInput({ password: 'a-long-temp-pass' }, { creating: true }).problems[0].field, 'username');
  assert.deepStrictEqual(fields(validateUserInput({ username: 'jane', password: 'jane' + '' }, { creating: true })), ['password']);
  assert.match(validateUserInput({ username: 'jane.roe.2026', password: 'Jane.Roe.2026' }, { creating: true }).problems[0].message, /username/);
});
t('create: usernames are 2–40 of a-z 0-9 . _ - starting with a letter or digit (never an @)', () => {
  const ok = (u) => validateUserInput({ username: u, password: 'a-long-temp-pass' }, { creating: true }).problems.length === 0;
  for (const u of ['jo', 'jane_roe', 'j.roe-2', '1st.shift', 'x'.repeat(40)]) assert.ok(ok(u), u);
  for (const u of ['j', '.jane', '-jane', 'jane roe', 'jane@example.com', 'x'.repeat(41), 'jané']) assert.ok(!ok(u), u);
});
t('create: name cleaned to one line; email lowercased; modules partial over none', () => {
  const r = validateUserInput(
    { username: 'jane', name: '  Jane\nRoe\t ', email: ' Jane@Example.COM ', modules: { monitoring: 'manager' }, role: 'admin', password: 'a-long-temp-pass' },
    { creating: true }
  );
  assert.deepStrictEqual(r.problems, []);
  assert.strictEqual(r.value.name, 'Jane Roe');
  assert.strictEqual(r.value.email, 'jane@example.com');
  assert.deepStrictEqual(r.value.modules, { appointments: 'none', monitoring: 'manager' });
  assert.strictEqual(r.value.role, 'admin');
  assert.strictEqual(validateUserInput({ username: 'jane', name: 'x'.repeat(101), password: 'a-long-temp-pass' }, { creating: true }).problems[0].field, 'name');
});
t('update: only the fields given; partial modules; blank email clears; username ignored; password refused', () => {
  assert.deepStrictEqual(validateUserInput({}, { creating: false }), { value: {}, problems: [] });
  const r = validateUserInput({ name: 'New', email: '', modules: { appointments: 'staff' }, active: false, username: 'renamed', extra: 1 }, { creating: false });
  assert.deepStrictEqual(r.problems, []);
  assert.deepStrictEqual(r.value, { name: 'New', email: '', modules: { appointments: 'staff' }, active: false });
  const pw = validateUserInput({ password: 'a-long-temp-pass' }, { creating: false });
  assert.deepStrictEqual(fields(pw), ['password']);
  assert.deepStrictEqual(fields(validateUserInput({ role: 'root' })), ['role'], 'creating defaults to false');
  assert.deepStrictEqual(fields(validateUserInput({ modules: ['staff'] })), ['modules']);
  assert.deepStrictEqual(fields(validateUserInput({ active: 1 })), ['active']);
  assert.deepStrictEqual(validateUserInput({ name: undefined, role: undefined }).value, {}, 'undefined = not given');
});
t('a body that is not an object is one problem', () => {
  for (const b of [null, undefined, 'x', [1], 5]) {
    const r = validateUserInput(b, { creating: true });
    assert.deepStrictEqual(r, { value: {}, problems: [{ field: '', message: 'A JSON object body is required' }] }, JSON.stringify(b));
  }
});

// ---------------------------------------------------------------------------
// middleware/auth with a stubbed user loader
// ---------------------------------------------------------------------------

const savedDeps = { ...auth._deps };
const ID = {
  admin: '64f000000000000000000001',
  appt: '64f000000000000000000002',
  mon: '64f000000000000000000003',
  mgr: '64f000000000000000000004',
  none: '64f000000000000000000005',
  off: '64f000000000000000000006',
  must: '64f000000000000000000007',
  legacy: '64f000000000000000000008',
  both: '64f000000000000000000009',
};
const people = new Map();
function seedPeople() {
  people.clear();
  const add = (key, doc) => people.set(ID[key], { _id: ID[key], passwordHash: '$2a$10$never-sent', tokenVersion: 0, active: true, mustChangePassword: false, ...doc });
  add('admin', { username: 'boss', name: 'The Boss', role: 'admin', modules: { appointments: 'none', monitoring: 'none' } });
  add('appt', { username: 'appt', role: 'member', modules: { appointments: 'staff', monitoring: 'none' } });
  add('mon', { username: 'mon', role: 'member', modules: { appointments: 'none', monitoring: 'staff' } });
  add('mgr', { username: 'mgr', role: 'member', modules: { appointments: 'none', monitoring: 'manager' } });
  add('none', { username: 'nobody', role: 'member', modules: { appointments: 'none', monitoring: 'none' } });
  add('off', { username: 'gone', role: 'member', active: false, modules: { appointments: 'manager', monitoring: 'manager' } });
  add('must', { username: 'newbie', role: 'member', mustChangePassword: true, modules: { appointments: 'staff', monitoring: 'none' } });
  add('both', { username: 'both', role: 'member', modules: { appointments: 'manager', monitoring: 'staff' } });
  // Before roles: username / hash / role only.
  people.set(ID.legacy, { _id: ID.legacy, username: 'old', passwordHash: '$2a$10$x', role: 'admin' });
}
let loads = [];
let clock = Date.parse('2026-12-15T12:00:00Z');
function useLoader(fn) {
  auth._deps.loadUser = fn || (async (id) => {
    loads.push(id);
    const u = people.get(String(id));
    return u ? JSON.parse(JSON.stringify(u)) : null;
  });
  auth._deps.now = () => clock;
}
// A token signed like signToken but WITHOUT seeding the cache.
const tokenFor = (key, extra = {}) => {
  const u = people.get(ID[key]);
  const claims = { sub: ID[key], username: u.username, role: u.role === 'admin' ? 'admin' : 'member', ...extra };
  if (!('tv' in extra)) claims.tv = Number(u.tokenVersion) || 0;
  if (extra.tv === undefined && 'tv' in extra) delete claims.tv;
  return jwt.sign(claims, env.jwtSecret, { algorithm: 'HS256', expiresIn: '1h' });
};

function mockRes() {
  const res = { statusCode: 200, body: undefined, cleared: [], cookies: {} };
  res.status = (c) => {
    res.statusCode = c;
    return res;
  };
  res.json = (b) => {
    res.body = b;
    return res;
  };
  res.clearCookie = (name, opts) => res.cleared.push({ name, opts });
  res.cookie = (name, val, opts) => {
    res.cookies[name] = { val, opts };
  };
  return res;
}
async function run(mw, req) {
  const res = mockRes();
  let nextCalled = false;
  req.headers = req.headers || {};
  req.cookies = req.cookies || {};
  await mw(req, res, () => {
    nextCalled = true;
  });
  return { res, nextCalled, req };
}
const bearer = (tok) => ({ headers: { authorization: `Bearer ${tok}` }, cookies: {} });
const cookie = (tok) => ({ headers: {}, cookies: { sid: tok } });
const reset = () => {
  auth.invalidateUser();
  loads = [];
};

// ---------------------------------------------------------------------------
group('signToken');

t('HS256, 7 days, claims { sub, username, role, tv }', () => {
  seedPeople();
  useLoader();
  reset();
  const tok = auth.signToken({ ...people.get(ID.mgr), tokenVersion: 3 });
  const { header, payload } = jwt.decode(tok, { complete: true });
  assert.strictEqual(header.alg, 'HS256');
  assert.deepStrictEqual(Object.keys(payload).sort(), ['exp', 'iat', 'role', 'sub', 'tv', 'username']);
  assert.strictEqual(payload.sub, ID.mgr);
  assert.strictEqual(payload.username, 'mgr');
  assert.strictEqual(payload.role, 'member');
  assert.strictEqual(payload.tv, 3);
  assert.strictEqual(payload.exp - payload.iat, 7 * 24 * 60 * 60);
  const legacy = jwt.decode(auth.signToken(people.get(ID.legacy)));
  assert.strictEqual(legacy.role, 'admin');
  assert.strictEqual(legacy.tv, 0, 'a missing tokenVersion signs as 0');
});
t('signToken seeds the cache: the next request needs no lookup', async () => {
  seedPeople();
  useLoader();
  reset();
  const tok = auth.signToken(people.get(ID.appt));
  const r = await run(auth.requireAuth, cookie(tok));
  assert.strictEqual(r.nextCalled, true);
  assert.deepStrictEqual(loads, []);
});
t('signToken(user, { since }): seeds only when nothing was invalidated after the mark', async () => {
  seedPeople();
  useLoader();
  reset();
  const quiet = auth.userCacheMark();
  const tok = auth.signToken(people.get(ID.appt), { since: quiet });
  await run(auth.requireAuth, cookie(tok));
  assert.deepStrictEqual(loads, [], 'no change since the mark: seeded');

  // The user was read for a login, then an admin deactivated them before the
  // token was signed: the copy read earlier must not be cached.
  const mark = auth.userCacheMark();
  const readForLogin = { ...people.get(ID.mon) };
  people.get(ID.mon).active = false;
  auth.invalidateUser(ID.mon);
  const late = auth.signToken(readForLogin, { since: mark });
  const r = await run(auth.requireAuth, cookie(late));
  assert.strictEqual(r.res.statusCode, 401, 'the next request reads the database');
  assert.deepStrictEqual(loads, [ID.mon]);

  // An entry already cached for that user is dropped as well.
  auth.signToken(people.get(ID.both));
  const mark2 = auth.userCacheMark();
  auth.invalidateUser(ID.admin);
  auth.signToken(people.get(ID.both), { since: mark2 });
  await run(auth.requireAuth, cookie(tokenFor('both')));
  assert.deepStrictEqual(loads, [ID.mon, ID.both]);
});

// ---------------------------------------------------------------------------
group('authenticate / requireAuth');

t('a valid session passes; req.user is the §4.2 shape with effective modules', async () => {
  seedPeople();
  useLoader();
  reset();
  const r = await run(auth.requireAuth, cookie(tokenFor('both')));
  assert.strictEqual(r.nextCalled, true);
  assert.deepStrictEqual(r.req.user, {
    id: ID.both,
    sub: ID.both,
    username: 'both',
    name: '',
    role: 'member',
    admin: false,
    modules: { appointments: 'manager', monitoring: 'staff' },
    mustChangePassword: false,
  });
  assert.deepStrictEqual(loads, [ID.both]);
  assert.ok(Object.isFrozen(r.req.authUser), 'the cached user cannot be changed by a handler');
  assert.ok(!('passwordHash' in r.req.authUser));
});
t('an admin keeps role "admin" and gets manager on both modules', async () => {
  seedPeople();
  useLoader();
  reset();
  const r = await run(auth.requireAuth, bearer(tokenFor('admin')));
  assert.strictEqual(r.nextCalled, true);
  assert.strictEqual(r.req.user.role, 'admin');
  assert.strictEqual(r.req.user.admin, true);
  assert.deepStrictEqual(r.req.user.modules, { appointments: 'manager', monitoring: 'manager' });
  assert.strictEqual(r.req.user.name, 'The Boss');
});
t('legacy: a token without tv and an account without tokenVersion / active / modules keep working', async () => {
  seedPeople();
  useLoader();
  reset();
  const old = jwt.sign({ sub: ID.legacy, username: 'old', role: 'admin' }, env.jwtSecret, { expiresIn: '7d' });
  const r = await run(auth.requireAuth, cookie(old));
  assert.strictEqual(r.nextCalled, true, JSON.stringify(r.res.body));
  assert.strictEqual(r.req.user.role, 'admin');
  assert.deepStrictEqual(r.req.user.modules, { appointments: 'manager', monitoring: 'manager' });
  // A token without tv against tokenVersion 0 (migrated account) passes too.
  const migrated = await run(auth.requireAuth, cookie(tokenFor('admin', { tv: undefined })));
  assert.strictEqual(migrated.nextCalled, true);
});
t('tv ≠ tokenVersion → 401 invalid_token (a missing tv is 0; no type coercion)', async () => {
  seedPeople();
  people.get(ID.appt).tokenVersion = 2;
  useLoader();
  reset();
  for (const extra of [{ tv: 1 }, { tv: 3 }, { tv: undefined }, { tv: '2' }, { tv: null }]) {
    auth.invalidateUser();
    const r = await run(auth.requireAuth, cookie(tokenFor('appt', extra)));
    assert.strictEqual(r.res.statusCode, 401, JSON.stringify(extra));
    assert.deepStrictEqual(r.res.body, { error: 'invalid_token' });
    assert.strictEqual(r.nextCalled, false);
  }
  assert.strictEqual((await run(auth.requireAuth, cookie(tokenFor('appt', { tv: 2 })))).nextCalled, true);
});
t('inactive or missing user → 401 invalid_token; the sid cookie is cleared, a Bearer caller has none to clear', async () => {
  seedPeople();
  useLoader();
  reset();
  const off = await run(auth.requireAuth, cookie(tokenFor('off')));
  assert.strictEqual(off.res.statusCode, 401);
  assert.deepStrictEqual(off.res.body, { error: 'invalid_token' });
  assert.deepStrictEqual(off.res.cleared, [{ name: 'sid', opts: { path: '/' } }]);
  const offBearer = await run(auth.authenticate, bearer(tokenFor('off')));
  assert.strictEqual(offBearer.res.statusCode, 401, 'authenticate refuses inactive users too');
  assert.deepStrictEqual(offBearer.res.cleared, []);
  const ghost = jwt.sign({ sub: '64f0000000000000000000ff', username: 'ghost', role: 'member', tv: 0 }, env.jwtSecret, { expiresIn: '1h' });
  assert.strictEqual((await run(auth.requireAuth, cookie(ghost))).res.statusCode, 401);
  for (const sub of [undefined, '', 42]) {
    const tok = jwt.sign({ ...(sub === undefined ? {} : { sub }), role: 'admin', tv: 0 }, env.jwtSecret, { expiresIn: '1h' });
    const r = await run(auth.requireAuth, cookie(tok));
    assert.strictEqual(r.res.statusCode, 401, `sub ${JSON.stringify(sub)}`);
  }
});
t('the lookup failing (database down) → 503 auth_unavailable, not a logout', async () => {
  seedPeople();
  useLoader(async () => {
    throw new Error('connection reset');
  });
  reset();
  const warn = console.warn;
  console.warn = () => {};
  try {
    const r = await run(auth.requireAuth, cookie(tokenFor('appt')));
    assert.strictEqual(r.res.statusCode, 503);
    assert.strictEqual(r.res.body.error, 'auth_unavailable');
    assert.deepStrictEqual(r.res.cleared, []);
  } finally {
    console.warn = warn;
  }
});
t('refused before any lookup: no token 401, bad signature / alg none / HS512 / expired 401, portal token 401', async () => {
  seedPeople();
  useLoader();
  reset();
  assert.deepStrictEqual((await run(auth.requireAuth, {})).res.body, { error: 'unauthenticated' });
  const claims = { sub: ID.admin, username: 'boss', role: 'admin', tv: 0 };
  const cases = {
    'wrong secret': jwt.sign(claims, 'another-secret', { expiresIn: '1h' }),
    'alg none': jwt.sign(claims, '', { algorithm: 'none' }),
    HS512: jwt.sign(claims, env.jwtSecret, { algorithm: 'HS512', expiresIn: '1h' }),
    expired: jwt.sign({ ...claims, exp: Math.floor(Date.now() / 1000) - 10 }, env.jwtSecret),
    portal: signPortalToken({ _id: ID.admin, tokenVersion: 0 }),
  };
  for (const [name, tok] of Object.entries(cases)) {
    const r = await run(auth.requireAuth, bearer(tok));
    assert.strictEqual(r.res.statusCode, 401, name);
    assert.deepStrictEqual(r.res.body, { error: 'invalid_token' }, name);
  }
  // Only sid / Bearer are read: a portal cookie alone is no session.
  assert.strictEqual((await run(auth.requireAuth, { cookies: { psid: cases.portal } })).res.statusCode, 401);
  assert.deepStrictEqual(loads, []);
});
t('an audience or a role we never issue → 403 forbidden, before any lookup', async () => {
  seedPeople();
  useLoader();
  reset();
  for (const extra of [{ aud: 'portal' }, { aud: 'genius' }, { role: 'homeowner' }, { role: undefined }, { role: 'superuser' }]) {
    const claims = { sub: ID.admin, username: 'boss', role: 'admin', tv: 0, ...extra };
    if (extra.role === undefined && 'role' in extra) delete claims.role;
    const r = await run(auth.requireAuth, bearer(jwt.sign(claims, env.jwtSecret, { expiresIn: '1h' })));
    assert.strictEqual(r.res.statusCode, 403, JSON.stringify(extra));
    assert.strictEqual(r.res.body.error, 'forbidden');
  }
  assert.deepStrictEqual(loads, []);
});
t('password gate: requireAuth answers 403 password_change_required, authenticate lets the user through', async () => {
  seedPeople();
  useLoader();
  reset();
  const gated = await run(auth.requireAuth, cookie(tokenFor('must')));
  assert.strictEqual(gated.res.statusCode, 403);
  assert.deepStrictEqual(gated.res.body, { error: 'password_change_required', message: 'Set a new password to continue' });
  assert.strictEqual(gated.nextCalled, false);
  assert.deepStrictEqual(gated.res.cleared, [], 'the session stays');
  const open = await run(auth.authenticate, cookie(tokenFor('must')));
  assert.strictEqual(open.nextCalled, true);
  assert.strictEqual(open.req.user.mustChangePassword, true);
  assert.strictEqual(auth.PASSWORD_CHANGE_REQUIRED.error, 'password_change_required');
});

// ---------------------------------------------------------------------------
group('user cache (30 s, per process)');

t('one lookup per user per 30 s; expired entries are read again', async () => {
  seedPeople();
  useLoader();
  reset();
  const tok = tokenFor('appt');
  for (let i = 0; i < 3; i += 1) assert.strictEqual((await run(auth.requireAuth, cookie(tok))).nextCalled, true);
  assert.deepStrictEqual(loads, [ID.appt]);
  clock += auth.USER_CACHE_TTL_MS - 1;
  await run(auth.requireAuth, cookie(tok));
  assert.strictEqual(loads.length, 1, 'still cached just before 30 s');
  clock += 2;
  await run(auth.requireAuth, cookie(tok));
  assert.strictEqual(loads.length, 2, 'read again after 30 s');
  assert.strictEqual(auth.USER_CACHE_TTL_MS, 30 * 1000);
});
t('a change in the database reaches the session within 30 s; invalidateUser makes it immediate', async () => {
  seedPeople();
  useLoader();
  reset();
  const tok = tokenFor('appt');
  assert.strictEqual((await run(auth.requireAuth, cookie(tok))).nextCalled, true);
  people.get(ID.appt).active = false; // deactivated elsewhere, no invalidation
  assert.strictEqual((await run(auth.requireAuth, cookie(tok))).nextCalled, true, 'still the cached copy');
  clock += auth.USER_CACHE_TTL_MS + 1;
  assert.strictEqual((await run(auth.requireAuth, cookie(tok))).res.statusCode, 401, 'refused once the entry expires');
  people.get(ID.appt).active = true;
  auth.invalidateUser(ID.appt);
  assert.strictEqual((await run(auth.requireAuth, cookie(tok))).nextCalled, true);
  people.get(ID.appt).modules.monitoring = 'staff';
  auth.invalidateUser(ID.appt);
  const r = await run(auth.requireAuth, cookie(tok));
  assert.strictEqual(r.req.user.modules.monitoring, 'staff', 'new access at once after invalidateUser');
});
t('invalidateUser() with no id forgets everyone; with an id only that user', async () => {
  seedPeople();
  useLoader();
  reset();
  await run(auth.requireAuth, cookie(tokenFor('appt')));
  await run(auth.requireAuth, cookie(tokenFor('mon')));
  auth.invalidateUser(ID.appt);
  await run(auth.requireAuth, cookie(tokenFor('appt')));
  await run(auth.requireAuth, cookie(tokenFor('mon')));
  assert.deepStrictEqual(loads, [ID.appt, ID.mon, ID.appt]);
  auth.invalidateUser();
  await run(auth.requireAuth, cookie(tokenFor('mon')));
  assert.deepStrictEqual(loads, [ID.appt, ID.mon, ID.appt, ID.mon]);
});
t('a lookup in flight during invalidateUser is not cached (no stale access for 30 s)', async () => {
  seedPeople();
  reset();
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  let calls = 0;
  useLoader(async (id) => {
    calls += 1;
    const snapshot = JSON.parse(JSON.stringify(people.get(id)));
    if (calls === 1) await gate; // the first read is slow and returns what it saw before the change
    return snapshot;
  });
  const tok = tokenFor('appt');
  const first = run(auth.requireAuth, cookie(tok));
  people.get(ID.appt).active = false; // the admin deactivates…
  auth.invalidateUser(ID.appt); // …and invalidates while the read is in flight
  release();
  assert.strictEqual((await first).nextCalled, true, 'the in-flight request used what it read');
  const second = await run(auth.requireAuth, cookie(tok));
  assert.strictEqual(second.res.statusCode, 401, 'but the stale copy was not kept');
  assert.strictEqual(calls, 2);
});

// ---------------------------------------------------------------------------
group('guards');

const USERS = {};
t('build req.user for each test account through authenticate', async () => {
  seedPeople();
  useLoader();
  reset();
  for (const key of ['admin', 'appt', 'mon', 'mgr', 'none', 'both', 'legacy']) {
    const r = await run(auth.authenticate, cookie(tokenFor(key)));
    assert.strictEqual(r.nextCalled, true, key);
    USERS[key] = r.req.user;
  }
});
const guardCode = async (mw, user, method = 'GET') => {
  const r = await run(mw, { method, user });
  return r.nextCalled ? 'next' : r.res.statusCode;
};
t('requireAdmin: admins (legacy included) only', async () => {
  assert.strictEqual(await guardCode(auth.requireAdmin, USERS.admin), 'next');
  assert.strictEqual(await guardCode(auth.requireAdmin, USERS.legacy), 'next');
  for (const k of ['appt', 'mon', 'mgr', 'none', 'both']) assert.strictEqual(await guardCode(auth.requireAdmin, USERS[k]), 403, k);
  const r = await run(auth.requireAdmin, { user: USERS.both });
  assert.deepStrictEqual(r.res.body, { error: 'forbidden', message: 'Only an admin can do this' });
  assert.strictEqual(await guardCode(auth.requireAdmin, undefined), 401);
});
t('requireModule: staff and manager levels per module', async () => {
  const apptStaff = auth.requireModule('appointments');
  const monStaff = auth.requireModule('monitoring', 'staff');
  const monManager = auth.requireModule('monitoring', 'manager');
  const expect = {
    admin: ['next', 'next', 'next'],
    appt: ['next', 403, 403],
    mon: [403, 'next', 403],
    mgr: [403, 'next', 'next'],
    none: [403, 403, 403],
    both: ['next', 'next', 403],
  };
  for (const [k, want] of Object.entries(expect)) {
    const got = [await guardCode(apptStaff, USERS[k]), await guardCode(monStaff, USERS[k]), await guardCode(monManager, USERS[k])];
    assert.deepStrictEqual(got, want, k);
  }
  const r = await run(monManager, { user: USERS.mon });
  assert.deepStrictEqual(r.res.body, { error: 'forbidden', message: 'This needs Alarm Monitoring manager access' });
  assert.strictEqual((await run(apptStaff, { user: USERS.mon })).res.body.message, 'This needs Genius Appointments access');
  assert.strictEqual(await guardCode(apptStaff, undefined), 401);
});
t('requireModule refuses bad arguments at mount time', () => {
  assert.throws(() => auth.requireModule('billing'), /unknown module/);
  assert.throws(() => auth.requireModule('appointments', 'none'), /staff or manager/);
  assert.throws(() => auth.requireModule('appointments', 'owner'), /staff or manager/);
  assert.throws(() => auth.readsOrModule([], 'appointments'), /non-empty/);
  assert.throws(() => auth.readsOrModule(['appointments', 'billing'], 'appointments'), /unknown module/);
  assert.throws(() => auth.readsOrModule(['appointments'], 'billing'), /unknown module/);
});
t('requireAnyModule: admin or staff somewhere; nobody without a module', async () => {
  for (const k of ['admin', 'appt', 'mon', 'mgr', 'both', 'legacy']) assert.strictEqual(await guardCode(auth.requireAnyModule, USERS[k]), 'next', k);
  const r = await run(auth.requireAnyModule, { user: USERS.none });
  assert.strictEqual(r.res.statusCode, 403);
  assert.deepStrictEqual(r.res.body, { error: 'forbidden', message: 'Your account has no access yet; ask an admin' });
});
t('readsOrModule: GET / HEAD with either module, writes with the owning module only', async () => {
  const guard = auth.readsOrModule(['appointments', 'monitoring'], 'appointments');
  for (const method of ['GET', 'HEAD']) {
    for (const k of ['admin', 'appt', 'mon', 'mgr', 'both']) assert.strictEqual(await guardCode(guard, USERS[k], method), 'next', `${k} ${method}`);
    assert.strictEqual(await guardCode(guard, USERS.none, method), 403);
  }
  for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
    for (const k of ['admin', 'appt', 'both']) assert.strictEqual(await guardCode(guard, USERS[k], method), 'next', `${k} ${method}`);
    for (const k of ['mon', 'mgr', 'none']) assert.strictEqual(await guardCode(guard, USERS[k], method), 403, `${k} ${method}`);
  }
  assert.strictEqual((await run(guard, { method: 'GET', user: USERS.none })).res.body.message, 'This needs Genius Appointments or Alarm Monitoring access');
  assert.strictEqual((await run(guard, { method: 'POST', user: USERS.mgr })).res.body.message, 'Changing this needs Genius Appointments access');
});

// ---------------------------------------------------------------------------
group('routes/contractTemplates: the template editor guard');

const contractTemplates = require('../../routes/contractTemplates');
t('reads and previews are staff work; saves, resets and test sends need a monitoring manager', async () => {
  const { isStaffTemplateRequest } = contractTemplates.helpers;
  const staff = [
    ['GET', '/'],
    ['GET', '/placeholders'],
    ['HEAD', '/email_welcome'],
    ['POST', '/email_welcome/preview'],
    ['POST', '/code_sheet/PREVIEW/'],
  ];
  const manager = [
    ['PUT', '/email_welcome'],
    ['POST', '/email_welcome/reset'],
    ['POST', '/email_welcome/test'],
    ['POST', '/preview'],
    ['POST', '/a/b/preview'],
    ['DELETE', '/email_welcome'],
    ['PATCH', '/email_welcome/preview'],
  ];
  for (const [m, p] of staff) assert.strictEqual(isStaffTemplateRequest(m, p), true, `${m} ${p}`);
  for (const [m, p] of manager) assert.strictEqual(isStaffTemplateRequest(m, p), false, `${m} ${p}`);
  const code = async (user, method, path) => {
    const r = await run(contractTemplates.requireTemplateEditor, { method, path, user });
    return r.nextCalled ? 'next' : r.res.statusCode;
  };
  assert.strictEqual(await code(USERS.mon, 'GET', '/email_welcome'), 'next');
  assert.strictEqual(await code(USERS.mon, 'POST', '/email_welcome/preview'), 'next');
  assert.strictEqual(await code(USERS.mon, 'PUT', '/email_welcome'), 403);
  assert.strictEqual(await code(USERS.mon, 'POST', '/email_welcome/test'), 403);
  assert.strictEqual(await code(USERS.mgr, 'PUT', '/email_welcome'), 'next');
  assert.strictEqual(await code(USERS.mgr, 'POST', '/email_welcome/reset'), 'next');
  assert.strictEqual(await code(USERS.admin, 'POST', '/email_welcome/test'), 'next');
});

// ---------------------------------------------------------------------------
group('routes/contractsExtra: the manager-path guard');

const contractsExtra = require('../../routes/contractsExtra');
const answerAs = (name) => (req, res) => res.json({ router: name, path: req.path, url: req.url, query: req.query, ip: req.ip });
// A stand-in with a real router's route table (same paths and methods, so the
// same matching) whose routes answer { router, path, … } instead of working.
function mirrorRouter(name, real) {
  const r = express.Router();
  for (const layer of real.stack) {
    if (!layer.route) continue;
    for (const method of Object.keys(layer.route.methods)) r[method === '_all' ? 'all' : method](layer.route.path, answerAs(name));
  }
  return r;
}
async function listen(app) {
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}
const closeServer = (server) => new Promise((r) => server.close(r));

t('isManagerPath: analytics, payments.csv and webhooks* in every spelling a router could match; nothing else', () => {
  const { isManagerPath } = contractsExtra.helpers;
  const manager = [
    '/analytics',
    '/analytics/',
    '/ANALYTICS',
    '//analytics',
    '///analytics/',
    '/%61nalytics',
    '/analytics%2F',
    '/%2Fanalytics',
    '/./analytics',
    '/payments.csv',
    '/Payments.CSV',
    '/webhooks',
    '/webhooks/',
    '/webhooks/64e000000000000000000001/retry',
    '//webhooks//64e000000000000000000001/retry',
    '/WEBHOOKS/x',
  ];
  const staff = ['/', '', '/clients', '/clients.csv', '/64c000000000000000000001', '/candidate-lots', '/export.csv', '/templates/email_welcome', '/analyticsx', '/webhooks-log', '/payments', '/%E0%A4%A', '/64c000000000000000000001/analytics'];
  for (const p of manager) assert.strictEqual(isManagerPath(p), true, p);
  for (const p of staff) assert.strictEqual(isManagerPath(p), false, p);
});
t('mounted on the routers’ own path it refuses monitoring staff every spelling the router answers (nothing collapses slashes in front)', async () => {
  const build = (oldPattern) => {
    const app = express();
    app.use((req, res, next) => {
      req.user = USERS[req.get('x-as')];
      next();
    });
    if (oldPattern) {
      // How index.js mounted the manager guards before: exact-path layers of
      // their own, apart from the router that answers.
      app.use('/api/contracts', auth.requireModule('monitoring'));
      app.get(['/api/contracts/analytics', '/api/contracts/payments.csv'], auth.requireModule('monitoring', 'manager'));
      app.use('/api/contracts/webhooks', auth.requireModule('monitoring', 'manager'));
    } else {
      app.use('/api/contracts', auth.requireModule('monitoring'), contractsExtra.requireManagerPaths);
    }
    app.use('/api/contracts', mirrorRouter('contractsExtra', contractsExtra));
    return app;
  };
  const now = await listen(build(false));
  const before = await listen(build(true));
  try {
    const hit = (base, as, method, p) => fetch(base + p, { method, headers: { 'x-as': as } });
    const managerOnly = [
      ['GET', '/api/contracts/analytics'],
      ['GET', '/api/contracts//analytics'],
      ['HEAD', '/api/contracts//analytics'],
      ['GET', '/api/contracts/ANALYTICS/'],
      ['GET', '/api/contracts//payments.csv'],
      ['GET', '/api/contracts//webhooks'],
      ['POST', '/api/contracts//webhooks/64e000000000000000000001/retry'],
    ];
    for (const [method, p] of managerOnly) {
      for (const as of ['mon', 'both']) assert.strictEqual((await hit(now.base, as, method, p)).status, 403, `${as} ${method} ${p}`);
      assert.strictEqual((await hit(now.base, 'mgr', method, p)).status, 200, `mgr ${method} ${p}`);
    }
    for (const p of ['/api/contracts/clients', '/api/contracts//clients', '/api/contracts//clients.csv']) {
      assert.strictEqual((await hit(now.base, 'mon', 'GET', p)).status, 200, `staff work in any spelling: ${p}`);
    }
    // The hole of the old pattern (why the guard lives on the routers' path):
    // the prefix mount swallows the extra slash, the exact-path guard does not.
    for (const p of ['/api/contracts//analytics', '/api/contracts//payments.csv', '/api/contracts//webhooks']) {
      const r = await hit(before.base, 'mon', 'GET', p);
      assert.strictEqual(r.status, 200, `old pattern ${p}`);
      assert.strictEqual((await r.json()).router, 'contractsExtra');
    }
  } finally {
    await closeServer(now.server);
    await closeServer(before.server);
  }
});

// ---------------------------------------------------------------------------
group('index.js: the real mount table (stub routers, real guards, no database)');

const Module = require('module');
const fs = require('fs');
const path = require('path');
const SRC = path.join(__dirname, '..', '..');
let indexApp;
let indexServer;
let indexBase;

t('index.js loads with stub routers and a database that never connects', () => {
  const indexFile = path.join(SRC, 'index.js');
  const catchAll = (name) => {
    const r = express.Router();
    r.all('*', answerAs(name));
    return r;
  };
  // Every router index.js requires, as a stand-in answering everything…
  const routeNames = [...fs.readFileSync(indexFile, 'utf8').matchAll(/require\('\.\/routes\/(\w+)'\)/g)].map((m) => m[1]);
  assert.ok(routeNames.length >= 20 && routeNames.includes('contractsExtra') && routeNames.includes('users'), routeNames.join(','));
  const stubs = new Map(routeNames.map((name) => [path.join(SRC, 'routes', `${name}.js`), catchAll(name)]));
  // …except the three monitoring routers, which keep their real route tables
  // (so a request reaches a stand-in exactly when it would reach the router)
  // and their real guards.
  const extra = mirrorRouter('contractsExtra', contractsExtra);
  extra.requireManagerPaths = contractsExtra.requireManagerPaths;
  const templates = mirrorRouter('contractTemplates', contractTemplates);
  templates.requireTemplateEditor = contractTemplates.requireTemplateEditor;
  stubs.set(path.join(SRC, 'routes', 'contractsExtra.js'), extra);
  stubs.set(path.join(SRC, 'routes', 'contractTemplates.js'), templates);
  stubs.set(path.join(SRC, 'routes', 'contracts.js'), mirrorRouter('contracts', require('../../routes/contracts')));
  // routes/contractSetup.js shares the /api/contracts mount and sits in front
  // of routes/contracts.js, so its stand-in keeps the real route table too: a
  // catch-all there would answer every contract path.
  stubs.set(path.join(SRC, 'routes', 'contractSetup.js'), mirrorRouter('contractSetup', require('../../routes/contractSetup')));
  // The lots router keeps its real route table too, answering with the route
  // it matched: POST /:id/closing is the one lot write Alarm Monitoring staff
  // may make, and index.js decides it at the mount on the path this router
  // matches.
  const lots = express.Router();
  for (const layer of require('../../routes/lots').stack) {
    if (!layer.route) continue;
    for (const method of Object.keys(layer.route.methods)) {
      lots[method === '_all' ? 'all' : method](layer.route.path, (req, res) => res.json({ router: 'lots', route: req.route.path, method: req.method, path: req.path }));
    }
  }
  stubs.set(path.join(SRC, 'routes', 'lots.js'), lots);
  // The reports stand-in also fails on purpose, for the error handler.
  const reports = express.Router();
  reports.get('/throw', () => {
    throw new Error('connect ECONNREFUSED 127.0.0.1:36589');
  });
  reports.get('/upstream', (req, res, next) => next(Object.assign(new Error('upstream said token=abc123'), { status: 502 })));
  reports.get('/conflict', (req, res, next) => next(Object.assign(new Error('Already merged'), { status: 409 })));
  reports.get('/odd', (req, res, next) => next(Object.assign(new Error('odd status'), { status: 700 })));
  reports.post('/echo', (req, res) => res.json({ body: req.body }));
  reports.all('*', answerAs('reports'));
  stubs.set(path.join(SRC, 'routes', 'reports.js'), reports);
  // main() waits on the database forever: no listen, no seeding, no workers.
  stubs.set(path.join(SRC, 'config', 'db.js'), { connect: () => new Promise(() => {}) });
  stubs.set(path.join(SRC, 'workers', 'index.js'), {
    startWorkers() {
      throw new Error('workers must not start in a test');
    },
  });
  // express-async-errors patches Express for the whole process; the
  // stand-ins never fail asynchronously, so the rest of the suite keeps plain
  // Express.
  stubs.set(require.resolve('express-async-errors', { paths: [SRC] }), {});

  const saved = new Map();
  for (const [file, value] of stubs) {
    saved.set(file, require.cache[file]);
    const m = new Module(file, module);
    m.filename = file;
    m.loaded = true;
    m.exports = value;
    require.cache[file] = m;
  }
  delete require.cache[indexFile];
  try {
    indexApp = require(indexFile);
  } finally {
    delete require.cache[indexFile];
    for (const [file, prev] of saved) {
      if (prev) require.cache[file] = prev;
      else delete require.cache[file];
    }
  }
  assert.strictEqual(typeof indexApp, 'function', 'index.js exports its app');
  assert.strictEqual(typeof indexApp.handle, 'function');
});
t('start it on a test port', async () => {
  seedPeople();
  useLoader();
  reset();
  ({ server: indexServer, base: indexBase } = await listen(indexApp));
});

async function callIndex(as, method, p, { headers = {}, body } = {}) {
  const h = { ...headers };
  if (as) h.authorization = `Bearer ${tokenFor(as)}`;
  const res = await fetch(indexBase + p, { method, headers: h, body });
  const text = method === 'HEAD' ? '' : await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}
// A raw request: the target goes out exactly as given (fetch would resolve
// dot segments), absolute-form included.
function rawIndex(as, target) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: indexServer.address().port, method: 'GET', path: target, headers: { authorization: `Bearer ${tokenFor(as)}` } },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          let json = null;
          try {
            json = data ? JSON.parse(data) : null;
          } catch {
            json = null; // Express's own HTML 404
          }
          resolve({ status: res.statusCode, json });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

const SIGNED_IN = ['admin', 'legacy', 'appt', 'mon', 'mgr', 'both', 'none'];
const MAY = {
  admin: ['admin', 'legacy'],
  anyModule: ['admin', 'legacy', 'appt', 'mon', 'mgr', 'both'],
  appointments: ['admin', 'legacy', 'appt', 'both'],
  monitoring: ['admin', 'legacy', 'mon', 'mgr', 'both'],
  monitoringManager: ['admin', 'legacy', 'mgr'],
  signedIn: SIGNED_IN,
};
// [method, path, who may, the router that answers] — design §2, with the
// spellings that once slipped past a guard.
const MOUNT_TABLE = [
  ['GET', '/api/users', 'admin', 'users'],
  ['POST', '/api/admin/wipe', 'admin', 'admin'],
  ['GET', '/api/projects', 'anyModule', 'projects'],
  ['POST', '/api/projects', 'appointments', 'projects'],
  ['GET', '/api/lots/64d000000000000000000001', 'anyModule', 'lots'],
  ['HEAD', '/api/lots', 'anyModule'],
  ['PATCH', '/api/lots/64d000000000000000000001', 'appointments', 'lots'],
  ['GET', '/api/templates', 'appointments', 'templates'],
  ['GET', '/api/sheets/batches', 'appointments', 'sheets'],
  ['GET', '/api/messages/history', 'appointments', 'messages'],
  ['GET', '/api/calls', 'appointments', 'calls'],
  ['GET', '/api/queue', 'appointments', 'queue'],
  ['GET', '/api/activity', 'appointments', 'activity'],
  ['GET', '/api/calendly/unmatched', 'appointments', 'calendly'],
  ['GET', '/api/reports', 'appointments', 'reports'],
  ['GET', '/api/reviews', 'appointments', 'reviews'],
  ['GET', '/api/dashboard', 'anyModule', 'dashboard'],
  ['GET', '/api/settings', 'signedIn', 'settings'],
  ['GET', '/api/contracts', 'monitoring', 'contracts'],
  ['POST', '/api/contracts', 'monitoring', 'contracts'],
  ['GET', '/api/contracts/64c000000000000000000001', 'monitoring', 'contracts'],
  ['GET', '/api/contracts/clients', 'monitoring', 'contractsExtra'],
  ['GET', '/api/contracts//clients.csv', 'monitoring', 'contractsExtra'],
  ['GET', '/api/contracts/templates', 'monitoring', 'contractTemplates'],
  ['POST', '/api/contracts/templates/email_welcome/preview', 'monitoring', 'contractTemplates'],
  ['PUT', '/api/contracts/templates/email_welcome', 'monitoringManager', 'contractTemplates'],
  ['PUT', '/api/contracts//templates//email_welcome', 'monitoringManager', 'contractTemplates'],
  ['POST', '/api/contracts/TEMPLATES/email_welcome/reset', 'monitoringManager', 'contractTemplates'],
  ['POST', '/api/contracts/templates/email_welcome/test', 'monitoringManager', 'contractTemplates'],
  ['GET', '/api/contracts/analytics', 'monitoringManager', 'contractsExtra'],
  ['GET', '/api/contracts//analytics', 'monitoringManager', 'contractsExtra'],
  ['HEAD', '/api/contracts//analytics', 'monitoringManager'],
  ['GET', '/api/contracts///analytics/', 'monitoringManager', 'contractsExtra'],
  ['GET', '/api//contracts/ANALYTICS', 'monitoringManager', 'contractsExtra'],
  ['GET', '/api/contracts/payments.csv', 'monitoringManager', 'contractsExtra'],
  ['GET', '/api/contracts//payments.csv', 'monitoringManager', 'contractsExtra'],
  ['GET', '/api/contracts/webhooks', 'monitoringManager', 'contractsExtra'],
  ['GET', '/api/contracts//webhooks', 'monitoringManager', 'contractsExtra'],
  ['POST', '/api/contracts//webhooks/64e000000000000000000001/retry', 'monitoringManager', 'contractsExtra'],
  ['POST', '/api/contracts/webhooks//64e000000000000000000001//retry', 'monitoringManager', 'contractsExtra'],
];
t('every area answers exactly the users design §2 allows, in every spelling (403 forbidden otherwise)', async () => {
  for (const [method, p, who, router] of MOUNT_TABLE) {
    for (const as of SIGNED_IN) {
      const r = await callIndex(as, method, p);
      if (MAY[who].includes(as)) {
        assert.strictEqual(r.status, 200, `${as} ${method} ${p}: ${r.text}`);
        if (router) assert.strictEqual(r.json.router, router, `${as} ${method} ${p}`);
      } else {
        assert.strictEqual(r.status, 403, `${as} ${method} ${p}`);
        if (method !== 'HEAD') assert.strictEqual(r.json.error, 'forbidden', `${as} ${method} ${p}`);
      }
    }
  }
});
// POST /api/lots/:id/closing (mark closed, change the closing date, reopen)
// is the one lot write Alarm Monitoring staff may make; every other lot write
// stays Genius Appointments only (design §2).
const LOT_PATH = '/api/lots/64d000000000000000000001';
const jsonBody = (body) => ({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const CHANGING_LOTS = { error: 'forbidden', message: 'Changing this needs Genius Appointments access' };
t('POST /api/lots/:id/closing: Genius Appointments or Alarm Monitoring staff (managers and admins too) reach the closing route — mark closed, change the date, reopen; no module 403', async () => {
  for (const body of [{ closed: true }, { closed: true, closingDate: '2026-12-01' }, { closed: false }]) {
    for (const as of SIGNED_IN) {
      const r = await callIndex(as, 'POST', `${LOT_PATH}/closing`, jsonBody(body));
      if (as === 'none') {
        assert.deepStrictEqual([r.status, r.json], [403, { error: 'forbidden', message: 'This needs Genius Appointments or Alarm Monitoring access' }], JSON.stringify(body));
      } else {
        assert.strictEqual(r.status, 200, `${as} ${JSON.stringify(body)}: ${r.text}`);
        assert.deepStrictEqual([r.json.router, r.json.route, r.json.method], ['lots', '/:id/closing', 'POST'], as);
      }
    }
  }
  assert.strictEqual((await callIndex(null, 'POST', `${LOT_PATH}/closing`, jsonBody({ closed: true }))).status, 401, 'no session');
});
t('every other lot write stays Genius Appointments only: 403 for Alarm Monitoring staff and managers; appointments staff and admins as before', async () => {
  const writes = [
    ['PATCH', LOT_PATH, '/:id'],
    ['POST', `${LOT_PATH}/status`, '/:id/status'],
    ['DELETE', LOT_PATH, '/:id'],
    ['POST', '/api/lots/bulk-delete', '/bulk-delete'],
    ['POST', `${LOT_PATH}/call`, '/:id/call'],
    ['POST', `${LOT_PATH}/clear-bounce`, '/:id/clear-bounce'],
    ['POST', `${LOT_PATH}/send`, '/:id/send'],
    ['POST', '/api/lots', '/'],
  ];
  for (const [method, p, route] of writes) {
    for (const as of SIGNED_IN) {
      const r = await callIndex(as, method, p, jsonBody({ closed: true }));
      if (MAY.appointments.includes(as)) {
        assert.strictEqual(r.status, 200, `${as} ${method} ${p}: ${r.text}`);
        assert.deepStrictEqual([r.json.router, r.json.route], ['lots', route], `${as} ${method} ${p}`);
      } else {
        assert.deepStrictEqual([r.status, r.json], [403, CHANGING_LOTS], `${as} ${method} ${p}`);
      }
    }
  }
  // Only POST is the exception: other methods on the closing path meet the
  // usual guard (a write needs Genius Appointments, a read either module).
  for (const method of ['PUT', 'PATCH', 'DELETE']) {
    for (const as of ['mon', 'mgr']) assert.deepStrictEqual((await callIndex(as, method, `${LOT_PATH}/closing`, jsonBody({ closed: true }))).json, CHANGING_LOTS, `${as} ${method}`);
  }
  for (const as of ['mon', 'mgr', 'admin']) assert.strictEqual((await callIndex(as, 'GET', `${LOT_PATH}/closing`)).status, 404, `${as}: a read, past the guard, and no such route`);
  // Reading lots is unchanged for both modules.
  for (const as of ['mon', 'mgr', 'appt']) assert.deepStrictEqual((await callIndex(as, 'GET', LOT_PATH)).json.route, '/:id', as);
});
// Spellings near POST /:id/closing. [path as sent, does the lots router run the closing route]
const CLOSING_LOOKALIKES = [
  [`${LOT_PATH}/closing`, true],
  [`${LOT_PATH}/closing/`, true],
  [`${LOT_PATH}/CLOSING`, true],
  ['/api/LOTS/64d000000000000000000001/Closing', true],
  ['/api/lots//64d000000000000000000001//closing/', true],
  ['//api//lots//x//closing//', true],
  ['/api/lots/x%2Fy/closing', true],
  ['/api/lots/x/closing?closed=1', true],
  [`${LOT_PATH}/closing/extra`, false],
  ['/api/lots/closing', false],
  ['/api/lots//closing', false],
  ['/api/lots/x/y/closing', false],
  [`${LOT_PATH}/closingx`, false],
  [`${LOT_PATH}/closing.json`, false],
  [`${LOT_PATH}/x/closing`, false],
];
t('look-alike paths: Alarm Monitoring staff reach the closing route exactly when the real lots router would run it (an admin’s answer says which); 403 otherwise', async () => {
  for (const [p, closing] of CLOSING_LOOKALIKES) {
    const admin = await callIndex('admin', 'POST', p, jsonBody({ closed: true }));
    const routed = admin.status === 200 && Boolean(admin.json) && admin.json.route === '/:id/closing';
    assert.strictEqual(routed, closing, `the lots router ${closing ? 'runs' : 'does not run'} POST /:id/closing for ${p} (${admin.status} ${admin.text.slice(0, 80)})`);
    for (const as of ['mon', 'mgr']) {
      const r = await callIndex(as, 'POST', p, jsonBody({ closed: true }));
      if (closing) assert.deepStrictEqual([r.status, r.json.route], [200, '/:id/closing'], `${as} ${p}`);
      else assert.deepStrictEqual([r.status, r.json], [403, CHANGING_LOTS], `${as} ${p}`);
    }
    // Appointments staff are unaffected: the router's own answer, as for an admin.
    const appt = await callIndex('appt', 'POST', p, jsonBody({ closed: true }));
    assert.deepStrictEqual([appt.status, appt.json], [admin.status, admin.json], `appt ${p}`);
  }
});
t('the closing exception is decided on the /api/lots mount, not by an exact-path app route', () => {
  const lotPaths = [`${LOT_PATH}/closing`, LOT_PATH, '/api/lots/bulk-delete'];
  for (const layer of indexApp._router.stack) {
    const sees = lotPaths.map((p) => layer.regexp.test(p));
    assert.ok(sees.every(Boolean) || !sees.some(Boolean), `the app layer ${layer.name} (${layer.regexp}) sees only some lot paths: ${sees}`);
  }
});
t('no guard narrower than its router: every app layer that sees a manager path also sees the rest of /api/contracts', () => {
  // An exact-path layer (app.get('/api/contracts/analytics', guard)) would
  // see the first but not the second; that is the pattern a prefix mount's
  // swallowed slash slipped past.
  const sibling = '/api/contracts/64c000000000000000000001';
  for (const p of ['/api/contracts/analytics', '/api/contracts/payments.csv', '/api/contracts/webhooks', '/api/contracts/webhooks/64e000000000000000000001/retry']) {
    for (const layer of indexApp._router.stack) {
      if (layer.regexp.test(p)) assert.ok(layer.regexp.test(sibling), `the app layer ${layer.name} (${layer.regexp}) sees ${p} but not ${sibling}`);
    }
  }
});
t('raw targets: dot segments and absolute-form requests meet the same guards', async () => {
  const target = (p) => `${indexBase}${p}`;
  assert.strictEqual((await rawIndex('mon', '/api/contracts/./analytics')).status, 403);
  assert.strictEqual((await rawIndex('mon', target('/api/contracts//analytics'))).status, 403, 'absolute-form');
  const mgr = await rawIndex('mgr', target('/api/contracts//analytics?months=12'));
  assert.strictEqual(mgr.status, 200);
  assert.deepStrictEqual([mgr.json.router, mgr.json.path, mgr.json.query], ['contractsExtra', '/analytics', { months: '12' }]);
});
t('repeated slashes are collapsed in the path, never in the query', async () => {
  const r = await callIndex('admin', 'GET', '/api//settings///email//x?next=//example.test//y');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual([r.json.router, r.json.path, r.json.url, r.json.query], ['settings', '/email/x', '/email/x?next=//example.test//y', { next: '//example.test//y' }]);
  const absolute = await rawIndex('admin', `${indexBase}//api//settings//x?next=//y`);
  // Express keeps an absolute-form target's scheme and host on req.url.
  assert.deepStrictEqual([absolute.status, absolute.json.path, absolute.json.url], [200, '/x', `${indexBase}/x?next=//y`], 'absolute-form keeps its scheme and host');
});
t('the wall: no token 401, inactive 401, pending password change 403 — public mounts stay open', async () => {
  for (const p of ['/api/dashboard', '/api/settings', '/api/contracts//analytics', '/api/users']) {
    const anon = await callIndex(null, 'GET', p);
    assert.deepStrictEqual([anon.status, anon.json], [401, { error: 'unauthenticated' }], p);
    const off = await callIndex('off', 'GET', p);
    assert.deepStrictEqual([off.status, off.json], [401, { error: 'invalid_token' }], p);
    const must = await callIndex('must', 'GET', p);
    assert.deepStrictEqual([must.status, must.json.error], [403, 'password_change_required'], p);
  }
  assert.strictEqual((await callIndex('must', 'GET', '/api/auth/me')).json.router, 'auth', '/api/auth sits before the wall');
  for (const [p, router] of [
    ['/api/auth/login', 'auth'],
    ['/api/aria/tools/x', 'aria'],
    ['/api/portal/me', 'portal'],
    ['/api/portal/sign/view', 'portalSign'],
    ['/api/portal//sign', 'portalSign'],
    ['/api/portal/signup', 'portal'],
    ['/api/brand/logo', 'brand'],
    ['/api/webhooks/stripe', 'webhooks'],
  ]) {
    const r = await callIndex(null, 'GET', p);
    assert.deepStrictEqual([r.status, r.json.router], [200, router], p);
  }
  const health = await callIndex(null, 'GET', '/api/health');
  assert.strictEqual(health.json.ok, true);
});
t('the signing pages: their own router, mounted before the portal one, no session needed', async () => {
  // No token and no portal session: the stand-in answers, so no wall is in front.
  const r = await callIndex(null, 'POST', '/api/portal/sign/view', jsonBody({ token: 'x' }));
  assert.deepStrictEqual([r.status, r.json.router, r.json.path], [200, 'portalSign', '/view']);
  const stack = indexApp._router.stack;
  const signAt = stack.findIndex((l) => l.regexp.test('/api/portal/sign/view') && !l.regexp.test('/api/portal/me'));
  const portalAt = stack.findIndex((l) => l.regexp.test('/api/portal/me') && !l.regexp.test('/api/health'));
  assert.ok(signAt !== -1 && portalAt !== -1 && signAt < portalAt, `the /api/portal/sign mount (${signAt}) comes before /api/portal (${portalAt})`);
});
t('security headers on every answer: nosniff, DENY, no x-powered-by; HSTS only while APP_URL is https', async () => {
  const appUrl = env.appUrl;
  const headersOf = async (as, p) => {
    const res = await fetch(indexBase + p, { headers: as ? { authorization: `Bearer ${tokenFor(as)}` } : {} });
    await res.text();
    return { status: res.status, h: res.headers };
  };
  try {
    env.appUrl = 'http://localhost:4000';
    for (const [as, p, status] of [
      [null, '/api/health', 200],
      [null, '/api/portal/me', 200],
      [null, '/api/portal/sign/view', 200],
      ['admin', '/api/settings', 200],
      [null, '/api/dashboard', 401],
      ['appt', '/api/contracts', 403],
    ]) {
      const { status: got, h } = await headersOf(as, p);
      assert.strictEqual(got, status, p);
      assert.strictEqual(h.get('x-content-type-options'), 'nosniff', p);
      assert.strictEqual(h.get('x-frame-options'), 'DENY', p);
      assert.strictEqual(h.get('x-powered-by'), null, p);
      assert.strictEqual(h.get('strict-transport-security'), null, `${p}: no HSTS on plain http`);
    }
    env.appUrl = 'https://app.example.com';
    for (const p of ['/api/health', '/api/portal/me']) {
      assert.strictEqual((await headersOf(null, p)).h.get('strict-transport-security'), 'max-age=31536000', p);
    }
  } finally {
    env.appUrl = appUrl;
  }
});
t('the error handler: unexpected errors and 5xx answer a bare server_error; deliberate 4xx keep their message', async () => {
  const error = console.error;
  console.error = () => {};
  try {
    const thrown = await callIndex('admin', 'GET', '/api/reports/throw');
    assert.deepStrictEqual([thrown.status, thrown.json], [500, { error: 'server_error' }]);
    assert.ok(!thrown.text.includes('ECONNREFUSED') && !thrown.text.includes('36589'), 'no database host or port');
    const upstream = await callIndex('admin', 'GET', '/api/reports/upstream');
    assert.deepStrictEqual([upstream.status, upstream.json], [502, { error: 'server_error' }]);
    const odd = await callIndex('admin', 'GET', '/api/reports/odd');
    assert.deepStrictEqual([odd.status, odd.json], [500, { error: 'server_error' }], 'a status outside 4xx / 5xx is a 500');
    const conflict = await callIndex('admin', 'GET', '/api/reports/conflict');
    assert.deepStrictEqual([conflict.status, conflict.json], [409, { error: 'Already merged' }]);
    const badJson = await callIndex('admin', 'POST', '/api/reports/echo', { headers: { 'content-type': 'application/json' }, body: '{"a":' });
    assert.strictEqual(badJson.status, 400);
    assert.ok(typeof badJson.json.error === 'string' && badJson.json.error !== 'server_error', badJson.text);
    const good = await callIndex('admin', 'POST', '/api/reports/echo', { headers: { 'content-type': 'application/json' }, body: '{"a":1}' });
    assert.deepStrictEqual(good.json, { body: { a: 1 } });
  } finally {
    console.error = error;
  }
});
t('trust proxy: X-Forwarded-For only from loopback or private-network proxies', async () => {
  const trust = indexApp.get('trust proxy fn');
  for (const a of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '10.0.0.5', '172.17.0.1', '192.168.1.2', 'fd00::1', 'fe80::1']) assert.strictEqual(trust(a, 0), true, a);
  for (const a of ['203.0.113.9', '::ffff:198.51.100.7', '8.8.8.8', '2001:db8::1']) assert.strictEqual(trust(a, 0), false, a);
  // Over loopback (this test is the proxy): the hop the proxy saw is the client…
  const one = await callIndex(null, 'GET', '/api/brand/logo', { headers: { 'x-forwarded-for': '198.51.100.7' } });
  assert.strictEqual(one.json.ip, '198.51.100.7');
  // …and an address the client wrote in front of it is not believed.
  const two = await callIndex(null, 'GET', '/api/brand/logo', { headers: { 'x-forwarded-for': '203.0.113.5, 198.51.100.7' } });
  assert.strictEqual(two.json.ip, '198.51.100.7');
});
t('stop the index.js app', async () => {
  await closeServer(indexServer);
});

// ---------------------------------------------------------------------------
group('scripts/seedBoot.migrateUsers (stubbed User.collection, no DB)');

const seedBoot = require('../../scripts/seedBoot');
const User = require('../../models/User');
const getPath = (doc, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), doc);
function setPath(doc, path, value) {
  const keys = path.split('.');
  let o = doc;
  for (const k of keys.slice(0, -1)) {
    if (o[k] == null || typeof o[k] !== 'object') o[k] = {};
    o = o[k];
  }
  o[keys[keys.length - 1]] = value;
}
async function runUserMigration(docs, { fail } = {}) {
  const writes = [];
  const logs = [];
  const errors = [];
  const saved = { updateMany: User.collection.updateMany, log: console.log, error: console.error };
  User.collection.updateMany = async (filter, update) => {
    writes.push({ filter, update });
    const [field] = Object.keys(filter);
    if (field === fail) throw new Error('connection reset');
    let n = 0;
    for (const d of docs) {
      if (getPath(d, field) !== undefined) continue;
      for (const [k, v] of Object.entries(update.$set)) setPath(d, k, v);
      n += 1;
    }
    return { matchedCount: n, modifiedCount: n };
  };
  console.log = (...a) => logs.push(a.join(' '));
  console.error = (...a) => errors.push(a.join(' '));
  try {
    return { result: await seedBoot.migrateUsers(), writes, logs, errors, docs };
  } finally {
    User.collection.updateMany = saved.updateMany;
    console.log = saved.log;
    console.error = saved.error;
  }
}
t('accounts from before roles become admins with every default filled; nobody is logged out', async () => {
  const before = [
    { _id: 1, username: 'admin', passwordHash: 'h1', role: 'admin' },
    { _id: 2, username: 'owner@example.com', passwordHash: 'h2' }, // no role at all: still an admin
  ];
  const { result, writes, logs, docs } = await runUserMigration(before);
  assert.strictEqual(writes.length, Object.keys(seedBoot.USER_FIELD_DEFAULTS).length);
  for (const w of writes) {
    const [field] = Object.keys(w.filter);
    assert.deepStrictEqual(w.filter, { [field]: { $exists: false } });
    assert.deepStrictEqual(Object.keys(w.update), ['$set']);
  }
  for (const d of docs) {
    assert.strictEqual(d.role, 'admin');
    assert.strictEqual(d.active, true);
    assert.strictEqual(d.tokenVersion, 0, 'old tokens (no tv) still match');
    assert.strictEqual(d.mustChangePassword, false);
    assert.deepStrictEqual(d.modules, { appointments: 'none', monitoring: 'none' });
    assert.strictEqual(d.email, '');
    assert.strictEqual(d.name, '');
    assert.strictEqual(d.lastLoginAt, null);
  }
  assert.strictEqual(docs[0].passwordHash, 'h1');
  assert.strictEqual(result.filled.role, 1);
  assert.strictEqual(result.filled.tokenVersion, 2);
  assert.ok(logs.some((l) => /1 account\(s\) from before roles kept as admin/.test(l)), logs.join('\n'));
  assert.ok(accessFor(docs[1]).admin);
});
t('a stored role (member or admin) and every stored field are never touched; a re-run writes nothing', async () => {
  const docs = [
    { _id: 3, username: 'jane', role: 'member', name: 'Jane', email: 'jane@example.com', modules: { appointments: 'staff', monitoring: 'none' }, active: false, mustChangePassword: true, tokenVersion: 4, lastLoginAt: null, createdBy: 'boss', updatedBy: 'boss' },
  ];
  const snapshot = JSON.parse(JSON.stringify(docs));
  const first = await runUserMigration(docs);
  assert.deepStrictEqual(docs, snapshot);
  assert.deepStrictEqual(first.result, { filled: {}, failed: [] });
  assert.deepStrictEqual(first.logs, []);
  const migrated = [{ _id: 4, username: 'old', passwordHash: 'h', role: 'admin' }];
  await runUserMigration(migrated);
  const again = await runUserMigration(migrated);
  assert.deepStrictEqual(again.result.filled, {}, 'idempotent');
});
t('a failing statement is logged and the others still run (startup never blocks)', async () => {
  const docs = [{ _id: 5, username: 'old', passwordHash: 'h', role: 'admin' }];
  const { result, writes, errors } = await runUserMigration(docs, { fail: 'tokenVersion' });
  assert.deepStrictEqual(result.failed, ['tokenVersion']);
  assert.strictEqual(writes.length, Object.keys(seedBoot.USER_FIELD_DEFAULTS).length);
  assert.strictEqual(docs[0].active, true);
  assert.ok(errors.some((e) => e.includes('tokenVersion')));
});
t('the defaults match the schema, except role (a pre-roles account is an admin; a new one a member)', () => {
  const fresh = new User({ username: 'x', passwordHash: 'h' }).toObject();
  for (const [path, value] of Object.entries(seedBoot.USER_FIELD_DEFAULTS)) {
    if (path === 'role') continue;
    assert.deepStrictEqual(getPath(fresh, path), value, path);
  }
  assert.strictEqual(fresh.role, 'member');
  assert.strictEqual(seedBoot.USER_FIELD_DEFAULTS.role, 'admin');
});
t('the email index is unique only for non-empty emails', () => {
  const idx = User.schema.indexes().find(([fields]) => fields.email === 1);
  assert.ok(idx, 'email index declared');
  assert.strictEqual(idx[1].unique, true);
  assert.deepStrictEqual(idx[1].partialFilterExpression, { email: { $gt: '' } });
  assert.strictEqual(User.schema.path('username').options.unique, true);
});

// ---------------------------------------------------------------------------
// Response filters: lots, dashboard, activity (stubbed model statics)
// ---------------------------------------------------------------------------

group('response filters by module (routes/lots, dashboard, activity over HTTP)');

const Lot = require('../../models/Lot');
const LotEvent = require('../../models/LotEvent');
const MessageLog = require('../../models/MessageLog');
const Outbox = require('../../models/Outbox');
const AlarmContract = require('../../models/AlarmContract');
const Project = require('../../models/Project');
const Setting = require('../../models/Setting');
const CalendlyUnmatch = require('../../models/CalendlyUnmatch');
const CallQueueItem = require('../../models/CallQueueItem');
const contractMetrics = require('../contracts/metrics');

const restores = [];
function patch(obj, key, value) {
  const had = Object.prototype.hasOwnProperty.call(obj, key);
  const prev = obj[key];
  obj[key] = value;
  restores.push(() => {
    if (had) obj[key] = prev;
    else delete obj[key];
  });
}
// Evaluates what the filters under test use: equality on plain values, a
// regex, $ne, $not (regex) and $in; other operators ($gte, $nor …) and
// top-level $or / $and are ignored by the stub.
function passes(doc, filter) {
  return Object.entries(filter || {}).every(([k, cond]) => {
    if (k.startsWith('$')) return true;
    const v = doc[k];
    if (cond instanceof RegExp) return cond.test(String(v == null ? '' : v));
    if (cond == null || typeof cond !== 'object') return String(v) === String(cond);
    if (Array.isArray(cond)) return true;
    if ('$ne' in cond) return v !== cond.$ne;
    if ('$not' in cond) return !cond.$not.test(String(v == null ? '' : v));
    if ('$in' in cond) return cond.$in.map(String).includes(String(v));
    return true;
  });
}
// A thenable query chain over `rows` (filtered with `passes`).
function chain(rows, filter, log) {
  if (log) log.push(filter);
  const result = () => Promise.resolve(Array.isArray(rows) ? rows.filter((r) => passes(r, filter)) : rows);
  const c = {};
  for (const m of ['populate', 'select', 'sort', 'limit', 'skip']) c[m] = () => c;
  c.lean = result;
  c.then = (ok, ko) => result().then(ok, ko);
  return c;
}
// MessageLog.aggregate over fx.messages: the first $match (via `passes`),
// then one send per row, counted by the keys of the last $group's _id
// ({ type, direction } for the dashboard, { lot, type } for the board).
function aggregateMessages(pipeline) {
  const match = (pipeline.find((stage) => stage.$match) || {}).$match;
  const group = [...pipeline].reverse().find((stage) => stage.$group).$group;
  const counts = new Map();
  for (const m of fx.messages.filter((row) => passes(row, match))) {
    const id = {};
    for (const key of Object.keys(group._id)) id[key] = m[key];
    const k = JSON.stringify(id);
    counts.set(k, { _id: id, n: ((counts.get(k) || {}).n || 0) + 1 });
  }
  return [...counts.values()];
}

const LOT_ID = '64d000000000000000000001';
const CONTRACT_ID = '64c000000000000000000001';
const clone = (x) => JSON.parse(JSON.stringify(x));
const fx = {
  // One lot carrying both modules' data (the shared fields, the contract
  // shortcut, and appointment work that monitoring-only readers never get).
  lot: {
    _id: LOT_ID,
    project: { _id: 'p1', name: 'Smoke' },
    lotNumber: '12',
    address: '12 Example Lane',
    model: 'A3',
    buyers: [{ role: 'buyer', name: 'Jordan Example', email: 'jordan@example.com', phone: '+15550100', optedOut: false }],
    status: 'contacted',
    closing: { closed: false, closingDate: null, closedAt: null, closedBy: '' },
    alarmContract: CONTRACT_ID,
    notes: 'APPT-NOTE gate code 4321',
    reminderCount: 2,
    lastContactedAt: '2026-12-10T15:00:00.000Z',
    calendlyWarning: '',
    calendlyEventUri: 'https://api.calendly.com/scheduled_events/EXAMPLE',
    calendlyEvent: { name: 'Walkthrough', startTime: '2026-12-20T15:00:00.000Z', inviteeEmail: 'jordan@example.com', cancelUrl: 'https://calendly.com/cancellations/EXAMPLE' },
    call: { status: 'completed', conversationId: 'conv_1', transcript: 'APPT-TRANSCRIPT', summary: 'APPT-SUMMARY' },
    bounceCount: 1,
    lastBounceError: 'APPT-BOUNCE mailbox full',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
  },
  messages: [
    { _id: 'm1', lot: LOT_ID, type: 'email', direction: 'out', subject: 'Book your appointment', sendGroup: 'g-1', status: 'sent', createdAt: new Date('2026-12-14T10:00:00Z') },
    { _id: 'm2', lot: LOT_ID, type: 'email', direction: 'out', subject: 'Your monitoring agreement', sendGroup: `contract:${CONTRACT_ID}:welcome`, status: 'failed', createdAt: new Date('2026-12-14T11:00:00Z') },
    { _id: 'm3', lot: LOT_ID, type: 'sms', direction: 'out', subject: '', status: 'failed', createdAt: new Date('2026-12-14T09:00:00Z') },
  ],
  events: [
    { _id: 'e1', lot: LOT_ID, type: 'status_change', fromStatus: 'pending', toStatus: 'contacted', actor: 'sender_worker', message: '', createdAt: new Date('2026-12-14T10:30:00Z') },
    { _id: 'e2', lot: LOT_ID, type: 'contract', actor: 'docusign', message: 'GA-2026-0001: Monitoring agreement signed', createdAt: new Date('2026-12-14T12:00:00Z') },
    { _id: 'e3', lot: LOT_ID, type: 'closing', actor: 'user', message: 'Lot marked closed', createdAt: new Date('2026-12-14T08:00:00Z') },
    { _id: 'e4', lot: LOT_ID, actor: 'calendly_sync', message: 'older row without a type', createdAt: new Date('2026-12-13T08:00:00Z') },
  ],
  queued: [{ _id: 'o1', lot: LOT_ID, status: 'pending', subject: 'APPT-QUEUED-BODY' }],
  // What AlarmContract.findOne answers (null: the lot has no contract).
  contract: null,
};
const queries = { messageFind: [], eventFind: [], messageAggregates: [], outbox: 0, contractFind: 0, contractFindOne: 0, dashboardBlock: 0, appointmentAggregates: 0 };
let filterServer;
let filterBase;
const send = async (as, method, path, body) => {
  const res = await fetch(filterBase + path, {
    method,
    headers: { 'x-as': as, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const type = res.headers.get('content-type') || '';
  return { status: res.status, json: type.includes('json') ? await res.json() : null, text: type.includes('json') ? '' : await res.text() };
};
const get = (as, path) => send(as, 'GET', path);

t('start the three routers with stubbed models', async () => {
  patch(MessageLog, 'find', (f) => chain(fx.messages, f, queries.messageFind));
  patch(MessageLog, 'countDocuments', async (f) => fx.messages.filter((r) => passes(r, f)).length);
  patch(MessageLog, 'aggregate', async (pipeline) => {
    queries.appointmentAggregates += 1;
    queries.messageAggregates.push(pipeline);
    return aggregateMessages(pipeline);
  });
  patch(LotEvent, 'find', (f) => chain(fx.events, f, queries.eventFind));
  patch(LotEvent, 'countDocuments', async (f) => fx.events.filter((r) => passes(r, f)).length);
  patch(Lot, 'find', (f) => chain(f && f.bounceCount ? [] : f && f.calendlyWarning ? [] : [clone(fx.lot)], f));
  patch(Lot, 'findById', () => chain(clone(fx.lot)));
  patch(Lot, 'findByIdAndUpdate', () => chain(clone(fx.lot)));
  patch(Lot, 'aggregate', async () => {
    queries.appointmentAggregates += 1;
    return [{ _id: 'pending', n: 1 }];
  });
  patch(Outbox, 'aggregate', async () => {
    queries.outbox += 1;
    return [{ _id: LOT_ID, n: 1 }];
  });
  patch(Outbox, 'find', (f) => {
    queries.outbox += 1;
    return chain(fx.queued, f);
  });
  patch(Outbox, 'findOne', (f) => chain(null, f));
  patch(AlarmContract, 'find', (f) => {
    queries.contractFind += 1;
    return chain([{ _id: CONTRACT_ID, lot: LOT_ID, isCurrent: true, number: 'GA-2026-0001', status: 'active', package: 'smart' }], f);
  });
  patch(AlarmContract, 'findOne', (f) => {
    queries.contractFindOne += 1;
    return chain(fx.contract, f);
  });
  patch(Project, 'aggregate', async () => []);
  patch(Setting, 'getSingleton', async () => ({
    schedule: { timezone: 'America/Toronto' },
    smtpHealth: { ok: true },
    twilioHealth: { ok: false },
    calendlyHealth: { ok: false },
    lastCalendlySync: null,
    senderPaused: false,
    remindersPaused: false,
    stripeHealth: { ok: true, checkedAt: new Date('2026-12-01T00:00:00Z') },
  }));
  patch(CalendlyUnmatch, 'countDocuments', async () => 0);
  patch(CalendlyUnmatch, 'find', (f) => chain([], f));
  patch(CallQueueItem, 'aggregate', async () => []);
  patch(contractMetrics, 'dashboardBlock', async () => {
    queries.dashboardBlock += 1;
    return { active: 3, mrrCents: 9897, pastDue: 0 };
  });
  patch(require('../elevenlabs'), 'fetchConversationAudio', async () => ({
    stream: require('stream').Readable.from([Buffer.from('AUDIO')]),
    contentType: 'audio/mpeg',
    contentLength: 5,
  }));
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = USERS[req.get('x-as')];
    next();
  });
  app.use('/api/lots', require('../../routes/lots'));
  app.use('/api/dashboard', require('../../routes/dashboard'));
  app.use('/api/activity', require('../../routes/activity'));
  filterServer = http.createServer(app);
  await new Promise((r) => filterServer.listen(0, '127.0.0.1', r));
  filterBase = `http://127.0.0.1:${filterServer.address().port}`;
});
t('GET /api/lots: the contract badge only with monitoring access (no contract query otherwise)', async () => {
  queries.contractFind = 0;
  const appt = await get('appt', '/api/lots');
  assert.strictEqual(appt.status, 200);
  assert.ok(!('contract' in appt.json[0]), 'no badge key for appointments-only staff');
  assert.strictEqual(queries.contractFind, 0);
  for (const as of ['mon', 'both', 'admin']) {
    const r = await get(as, '/api/lots');
    assert.deepStrictEqual(r.json[0].contract, { _id: CONTRACT_ID, number: 'GA-2026-0001', status: 'active', needsAttention: '', package: 'smart' }, as);
  }
  assert.strictEqual(queries.contractFind, 3);
});

// The shared lot fields (routes/lots SHARED_LOT_FIELDS) plus what a
// monitoring-only reader gets on top.
const SHARED_KEYS = ['_id', 'address', 'buyers', 'closing', 'createdAt', 'lotNumber', 'model', 'project', 'status', 'updatedAt'];
const MONITORING_ONLY_LOT_KEYS = [...SHARED_KEYS, 'alarmContract', 'calendlyEvent'].sort();
t('GET /api/lots: without monitoring no contract id and no contract emails in the channel counts', async () => {
  queries.messageAggregates = [];
  const appt = await get('appt', '/api/lots');
  const row = appt.json[0];
  assert.ok(!('alarmContract' in row), 'no contract id for appointments-only staff');
  assert.deepStrictEqual(row.comms, { email: 1, sms: 1 }, 'the contract email is not counted');
  assert.strictEqual(row.pendingMessages, 1);
  assert.strictEqual(row.call.transcript, 'APPT-TRANSCRIPT', 'appointment work stays');
  assert.deepStrictEqual(queries.messageAggregates[0][0].$match.sendGroup, { $not: /^contract:/ });
  const both = await get('both', '/api/lots');
  assert.strictEqual(both.json[0].alarmContract, CONTRACT_ID);
  assert.deepStrictEqual(both.json[0].comms, { email: 2, sms: 1 });
});
t('GET /api/lots: monitoring-only readers get the shared lot fields, the contract and nothing of the appointment work', async () => {
  queries.messageAggregates = [];
  queries.outbox = 0;
  const r = await get('mon', '/api/lots');
  assert.strictEqual(r.status, 200);
  const row = r.json[0];
  assert.deepStrictEqual(Object.keys(row).sort(), [...MONITORING_ONLY_LOT_KEYS, 'contract'].sort());
  assert.deepStrictEqual(row.calendlyEvent, { startTime: '2026-12-20T15:00:00.000Z' }, 'only when the appointment starts (as candidate-lots)');
  assert.strictEqual(row.alarmContract, CONTRACT_ID);
  assert.ok(!JSON.stringify(row).includes('APPT-'), JSON.stringify(row));
  assert.strictEqual(queries.messageAggregates.length + queries.outbox, 0, 'no message or outbox query ran');
});
t('GET /api/lots/:id: contract card and monitoring traces only with monitoring access', async () => {
  queries.contractFindOne = 0;
  const appt = await get('appt', `/api/lots/${LOT_ID}`);
  assert.strictEqual(appt.status, 200);
  assert.ok(!('contract' in appt.json), 'no contract key');
  assert.ok(!('alarmContract' in appt.json.lot), 'no contract id on the lot');
  assert.strictEqual(appt.json.lot.call.summary, 'APPT-SUMMARY');
  assert.strictEqual(queries.contractFindOne, 0);
  assert.deepStrictEqual(appt.json.history.map((m) => m._id), ['m1', 'm3'], 'no contract emails');
  assert.deepStrictEqual(appt.json.events.map((e) => e._id), ['e1', 'e3', 'e4'], 'no contract milestones; closings and untyped rows stay');
  assert.deepStrictEqual(appt.json.queued.map((o) => o._id), ['o1']);
  const both = await get('both', `/api/lots/${LOT_ID}`);
  assert.strictEqual(both.json.contract, null, 'present (null: this lot has none)');
  assert.strictEqual(both.json.lot.alarmContract, CONTRACT_ID);
  assert.deepStrictEqual(both.json.history.map((m) => m._id), ['m1', 'm2', 'm3']);
  assert.deepStrictEqual(both.json.events.map((e) => e._id), ['e1', 'e2', 'e3', 'e4']);
  assert.deepStrictEqual(both.json.queued.map((o) => o._id), ['o1']);
  assert.strictEqual(queries.contractFindOne, 1);
});
t('GET /api/lots/:id: monitoring-only readers get the lot cut down, contract emails / milestones / closings only, and no queued sends', async () => {
  queries.outbox = 0;
  const mon = await get('mon', `/api/lots/${LOT_ID}`);
  assert.strictEqual(mon.status, 200);
  assert.deepStrictEqual(Object.keys(mon.json).sort(), ['contract', 'events', 'history', 'lot']);
  assert.deepStrictEqual(Object.keys(mon.json.lot).sort(), MONITORING_ONLY_LOT_KEYS);
  assert.deepStrictEqual(mon.json.lot.buyers, fx.lot.buyers, 'the buyers prefill a new contract');
  assert.deepStrictEqual(mon.json.history.map((m) => m._id), ['m2'], 'contract emails only');
  assert.deepStrictEqual(mon.json.events.map((e) => e._id), ['e2', 'e3'], 'contract milestones and closings only');
  assert.ok(!JSON.stringify(mon.json).includes('APPT-'), JSON.stringify(mon.json));
  assert.strictEqual(queries.outbox, 0, 'the outbox is not read');
});
t('GET /api/lots/:id/recording: call audio is Genius Appointments only', async () => {
  const mon = await get('mon', `/api/lots/${LOT_ID}/recording`);
  assert.deepStrictEqual([mon.status, mon.json], [403, { error: 'forbidden', message: 'This needs Genius Appointments access' }]);
  const appt = await get('appt', `/api/lots/${LOT_ID}/recording`);
  assert.deepStrictEqual([appt.status, appt.text], [200, 'AUDIO']);
});
t('lot writes: the answer carries the contract id only for writers with monitoring access', async () => {
  const appt = await send('appt', 'PATCH', `/api/lots/${LOT_ID}`, { notes: 'x' });
  assert.strictEqual(appt.status, 200);
  assert.strictEqual(appt.json.lotNumber, '12');
  assert.ok(!('alarmContract' in appt.json));
  const both = await send('both', 'PATCH', `/api/lots/${LOT_ID}`, { notes: 'x' });
  assert.strictEqual(both.json.alarmContract, CONTRACT_ID);
  const cleared = await send('appt', 'POST', `/api/lots/${LOT_ID}/clear-bounce`);
  assert.ok(cleared.json.lotNumber === '12' && !('alarmContract' in cleared.json));
});
t('a refusal caused by a contract names it only for readers with monitoring access (delete, reopen)', async () => {
  fx.contract = { _id: CONTRACT_ID, number: 'GA-2026-0001', status: 'active' };
  const closedLot = fx.lot.closing;
  fx.lot.closing = { closed: true, closingDate: '2026-12-01T12:00:00.000Z', closedAt: null, closedBy: 'boss' };
  try {
    const del = await send('appt', 'DELETE', `/api/lots/${LOT_ID}`);
    assert.strictEqual(del.status, 409);
    assert.strictEqual(del.json.error, 'contract_in_progress');
    assert.ok(!/GA-2026|active/.test(del.json.message) && /Alarm Monitoring/.test(del.json.message), del.json.message);
    const delBoth = await send('both', 'DELETE', `/api/lots/${LOT_ID}`);
    assert.match(delBoth.json.message, /GA-2026-0001 \(active\)/);
    const reopen = await send('appt', 'POST', `/api/lots/${LOT_ID}/closing`, { closed: false });
    assert.strictEqual(reopen.status, 409);
    assert.ok(!/GA-2026|active/.test(reopen.json.message) && /Alarm Monitoring/.test(reopen.json.message), reopen.json.message);
    const reopenBoth = await send('both', 'POST', `/api/lots/${LOT_ID}/closing`, { closed: false });
    assert.match(reopenBoth.json.message, /Contract GA-2026-0001 is active/);
  } finally {
    fx.contract = null;
    fx.lot.closing = closedLot;
  }
});
t('POST /api/lots/:id/closing by Alarm Monitoring staff: mark closed, change the date, reopen — each answer the lot cut down; a contract in progress blocks the reopen and is named', async () => {
  const saved = { findById: Lot.findById, findByIdAndUpdate: Lot.findByIdAndUpdate, create: LotEvent.create, ownCreate: Object.prototype.hasOwnProperty.call(LotEvent, 'create') };
  const logged = [];
  // The stored lot follows the updates, as Mongo would.
  let stored = clone(fx.lot);
  Lot.findById = () => chain(clone(stored));
  Lot.findByIdAndUpdate = (id, update) => {
    for (const [k, v] of Object.entries(update.$set)) stored.closing[k.replace(/^closing\./, '')] = v;
    stored = clone(stored);
    return chain(clone(stored));
  };
  LotEvent.create = async (doc) => {
    logged.push(doc);
    return doc;
  };
  const closing = (as, body) => send(as, 'POST', `/api/lots/${LOT_ID}/closing`, body);
  try {
    for (const as of ['mon', 'mgr']) {
      stored = clone(fx.lot); // open
      logged.length = 0;
      const closed = await closing(as, { closed: true, closingDate: '2026-12-01' });
      assert.strictEqual(closed.status, 200, JSON.stringify(closed.json));
      assert.deepStrictEqual(Object.keys(closed.json).sort(), MONITORING_ONLY_LOT_KEYS, as);
      assert.deepStrictEqual([closed.json.closing.closed, closed.json.closing.closingDate, closed.json.closing.closedBy], [true, '2026-12-01T12:00:00.000Z', as]);
      assert.ok(!JSON.stringify(closed.json).includes('APPT-'), JSON.stringify(closed.json));
      const moved = await closing(as, { closed: true, closingDate: '2026-12-05' });
      assert.strictEqual(moved.status, 200);
      assert.deepStrictEqual(Object.keys(moved.json).sort(), MONITORING_ONLY_LOT_KEYS);
      assert.strictEqual(moved.json.closing.closingDate, '2026-12-05T12:00:00.000Z');
      const reopened = await closing(as, { closed: false });
      assert.strictEqual(reopened.status, 200);
      assert.deepStrictEqual(Object.keys(reopened.json).sort(), MONITORING_ONLY_LOT_KEYS);
      assert.deepStrictEqual([reopened.json.closing.closed, reopened.json.closing.closingDate], [false, null]);
      assert.deepStrictEqual(
        logged.map((e) => [e.type, e.message]),
        [
          ['closing', 'Lot marked closed (closing Dec 1, 2026)'],
          ['closing', 'Closing date changed to Dec 5, 2026'],
          ['closing', 'Lot reopened (closing cleared)'],
        ],
        as
      );
    }
    // A contract in progress blocks the reopen; a monitoring reader is told which.
    stored = clone({ ...fx.lot, closing: { closed: true, closingDate: '2026-12-01T12:00:00.000Z', closedAt: null, closedBy: 'boss' } });
    fx.contract = { _id: CONTRACT_ID, number: 'GA-2026-0001', status: 'active' };
    for (const as of ['mon', 'mgr']) {
      const blocked = await closing(as, { closed: false });
      assert.deepStrictEqual([blocked.status, blocked.json], [409, { error: 'contract_in_progress', message: 'Contract GA-2026-0001 is active; void or cancel it before reopening the lot.' }], as);
    }
    assert.strictEqual(stored.closing.closed, true, 'still closed');
    fx.contract = { _id: CONTRACT_ID, number: 'GA-2026-0001', status: 'voided' };
    const reopened = await closing('mon', { closed: false });
    assert.deepStrictEqual([reopened.status, reopened.json.closing.closed], [200, false], 'a voided contract no longer blocks');
    // The body is checked as before.
    assert.strictEqual((await closing('mon', { closed: 'yes' })).status, 400);
  } finally {
    fx.contract = null;
    Lot.findById = saved.findById;
    Lot.findByIdAndUpdate = saved.findByIdAndUpdate;
    if (saved.ownCreate) LotEvent.create = saved.create;
    else delete LotEvent.create;
  }
});
t('GET /api/activity: without monitoring no contract milestones or contract emails, and the total counts what is shown', async () => {
  const appt = await get('appt', '/api/activity');
  assert.strictEqual(appt.status, 200);
  const ids = appt.json.items.map((i) => i._id);
  assert.ok(!ids.includes('m-m2') && !ids.includes('e-e2'), ids.join(','));
  assert.deepStrictEqual(ids.sort(), ['e-e1', 'e-e3', 'e-e4', 'm-m1', 'm-m3']);
  assert.strictEqual(appt.json.total, 5);
  const both = await get('both', '/api/activity');
  assert.strictEqual(both.json.total, 7);
  assert.ok(both.json.items.some((i) => i._id === 'e-e2') && both.json.items.some((i) => i._id === 'm-m2'));
  // The narrowing survives the other filters (status=failed → messages only).
  const failed = await get('appt', '/api/activity?status=failed');
  assert.deepStrictEqual(failed.json.items.map((i) => i._id), ['m-m3']);
});
t('GET /api/dashboard: appointments-only staff get no alarm block and no Stripe / DocuSign health', async () => {
  queries.dashboardBlock = 0;
  const r = await get('appt', '/api/dashboard');
  assert.strictEqual(r.status, 200);
  assert.ok(!('alarm' in r.json));
  assert.strictEqual(queries.dashboardBlock, 0, 'the alarm tiles are not even computed');
  for (const k of ['lotsByStatus', 'outboxByStatus', 'schedule', 'nextSendAt', 'callQueue', 'messages', 'recent', 'warnings', 'perProject', 'unmatchedCalendly', 'bouncedLots', 'recentFailures']) {
    assert.ok(k in r.json, k);
  }
  assert.deepStrictEqual(Object.keys(r.json.health).sort(), ['aria', 'calendly', 'lastCalendlySync', 'remindersPaused', 'senderPaused', 'smtp', 'twilio']);
  assert.strictEqual(r.json.timezone, 'America/Toronto');
  assert.deepStrictEqual(r.json.recent.map((m) => m._id), ['m1', 'm3'], 'no contract emails in the recent list');
  assert.deepStrictEqual(r.json.recentFailures.map((m) => m._id), ['m3']);
});
t('GET /api/dashboard: monitoring-only staff get the alarm block and its health, no appointment numbers', async () => {
  queries.appointmentAggregates = 0;
  const r = await get('mon', '/api/dashboard');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(Object.keys(r.json).sort(), ['alarm', 'health', 'timezone']);
  assert.deepStrictEqual(r.json.alarm, { active: 3, mrrCents: 9897, pastDue: 0 });
  assert.deepStrictEqual(Object.keys(r.json.health).sort(), ['docusign', 'stripe']);
  assert.strictEqual(queries.appointmentAggregates, 0, 'no appointment query ran');
});
t('GET /api/dashboard: both modules (and admins) get everything, contract emails included', async () => {
  for (const as of ['both', 'admin']) {
    const r = await get(as, '/api/dashboard');
    assert.ok('alarm' in r.json && 'lotsByStatus' in r.json, as);
    assert.deepStrictEqual(Object.keys(r.json.health).sort(), ['aria', 'calendly', 'docusign', 'lastCalendlySync', 'remindersPaused', 'senderPaused', 'smtp', 'stripe', 'twilio'], as);
    assert.deepStrictEqual(r.json.recent.map((m) => m._id), ['m1', 'm2', 'm3'], as);
  }
  const failing = contractMetrics.dashboardBlock;
  contractMetrics.dashboardBlock = async () => {
    throw new Error('aggregate failed');
  };
  const warn = console.warn;
  console.warn = () => {};
  try {
    const r = await get('mon', '/api/dashboard');
    assert.strictEqual(r.status, 200);
    assert.ok('alarm' in r.json && r.json.alarm === null, 'a failing alarm block is null, the dashboard still answers');
  } finally {
    console.warn = warn;
    contractMetrics.dashboardBlock = failing;
  }
});
t('GET /api/dashboard: the send counts leave out contract emails without monitoring access', async () => {
  queries.messageAggregates = [];
  const appt = await get('appt', '/api/dashboard');
  for (const period of ['last24h', 'last7d', 'last30d']) {
    assert.deepStrictEqual(appt.json.messages[period].email, { out: 1, in: 0 }, `${period}: the contract email is not counted`);
    assert.deepStrictEqual(appt.json.messages[period].sms, { out: 1, in: 0 }, period);
  }
  assert.strictEqual(queries.messageAggregates.length, 3);
  for (const pipeline of queries.messageAggregates) assert.deepStrictEqual(pipeline[0].$match.sendGroup, { $not: /^contract:/ });
  for (const as of ['both', 'admin']) {
    const r = await get(as, '/api/dashboard');
    assert.deepStrictEqual(r.json.messages.last24h.email, { out: 2, in: 0 }, `${as}: contract emails count`);
  }
});
t('restore the models, the loader and the cache', async () => {
  await new Promise((r) => filterServer.close(r));
  while (restores.length) restores.pop()();
  Object.assign(auth._deps, savedDeps);
  auth.invalidateUser();
  assert.strictEqual(typeof MessageLog.find, 'function');
  assert.ok(!Object.prototype.hasOwnProperty.call(MessageLog, 'find'), 'inherited statics are back');
});

module.exports = done();
