/**
 * Staff accounts over HTTP (docs/users-modules-design.md §4.3): routes/users
 * (admin only; last-admin and self rules, duplicates, tokenVersion bumps,
 * password resets) and routes/auth (login by username or email, logout, /me,
 * change-password), mounted like index.js behind the real requireAuth. No
 * database: an in-memory User store built on the real schema (defaults,
 * lowercasing and enum validation come from models/User), and the
 * middleware's user loader reads that store.
 */
const assert = require('assert');
const http = require('http');
const express = require('express');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcryptjs');
const { t, group, done } = require('./contractHarness')(__filename);
const User = require('../../models/User');
const auth = require('../../middleware/auth');
const usersRouter = require('../../routes/users');
const authRouter = require('../../routes/auth');

// ---------------------------------------------------------------------------
// In-memory User store (the subset of the Mongoose API the routes use)
// ---------------------------------------------------------------------------

// Deep copy that keeps the *At timestamps as Dates (like documents do).
const clone = (v) => {
  if (v == null) return v;
  if (v instanceof Date) return new Date(v);
  return JSON.parse(JSON.stringify(v), (k, x) => (/At$/.test(k) && typeof x === 'string' ? new Date(x) : x));
};
const same = (a, b) => a === b || (a != null && b != null && String(a) === String(b));

function matches(doc, filter) {
  return Object.entries(filter || {}).every(([k, cond]) => {
    if (k === '$or') return cond.some((f) => matches(doc, f));
    const v = doc[k];
    if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
      if ('$ne' in cond) return !same(v, cond.$ne);
      if ('$in' in cond) return cond.$in.some((x) => (x === null ? v == null : same(v, x)));
      throw new Error(`stub: unsupported condition ${JSON.stringify(cond)}`);
    }
    return same(v, cond);
  });
}

function project(doc, spec) {
  if (!doc || !spec) return doc;
  const names = String(spec).split(/\s+/).filter(Boolean);
  if (names[0].startsWith('-')) {
    const out = { ...doc };
    for (const n of names) delete out[n.slice(1)];
    return out;
  }
  const out = { _id: doc._id };
  for (const n of names) if (n in doc) out[n] = doc[n];
  return out;
}

function duplicateError(field) {
  const err = new Error(`E11000 duplicate key error collection: users index: ${field}_1`);
  err.code = 11000;
  err.keyPattern = { [field]: 1 };
  return err;
}

function createStore() {
  const docs = [];
  const hooks = { afterUpdate: null, findOneOverride: null };
  const calls = { countDocuments: [] };

  function assertUnique(candidate) {
    for (const d of docs) {
      if (same(d._id, candidate._id)) continue;
      if (d.username === candidate.username) throw duplicateError('username');
      if (candidate.email && d.email === candidate.email) throw duplicateError('email');
    }
  }
  function query(run) {
    let spec = null;
    let sortSpec = null;
    const q = {
      select: (s) => {
        spec = s;
        return q;
      },
      sort: (s) => {
        sortSpec = s;
        return q;
      },
      lean: () => Promise.resolve().then(() => {
        let r = run();
        if (Array.isArray(r)) {
          if (sortSpec) {
            const [[key, dir]] = Object.entries(sortSpec);
            r = r.slice().sort((a, b) => (a[key] < b[key] ? -dir : a[key] > b[key] ? dir : 0));
          }
          return r.map((d) => project(clone(d), spec));
        }
        return r ? project(clone(r), spec) : null;
      }),
    };
    q.then = (ok, ko) => q.lean().then(ok, ko);
    return q;
  }
  // { timestamps: false } leaves updatedAt alone, like Mongoose.
  function applyUpdate(doc, update, options) {
    const next = clone(doc);
    for (const [k, v] of Object.entries(update.$set || {})) next[k] = clone(v);
    for (const [k, v] of Object.entries(update.$inc || {})) next[k] = (Number(next[k]) || 0) + v;
    if (!(options && options.timestamps === false)) next.updatedAt = new Date();
    assertUnique(next);
    Object.assign(doc, next);
  }
  const model = {
    find: (filter) => query(() => docs.filter((d) => matches(d, filter))),
    findById: (id) => query(() => docs.find((d) => same(d._id, id)) || null),
    findOne: (filter) =>
      query(() => {
        if (hooks.findOneOverride) {
          const o = hooks.findOneOverride(filter);
          if (o !== undefined) return o;
        }
        return docs.find((d) => matches(d, filter)) || null;
      }),
    countDocuments: async (filter) => {
      calls.countDocuments.push(filter);
      return docs.filter((d) => matches(d, filter)).length;
    },
    // The real schema decides defaults, lowercasing and enums.
    create: async (data) => {
      const doc = new User(data);
      await doc.validate();
      const obj = doc.toObject();
      obj._id = String(obj._id);
      obj.createdAt = new Date();
      obj.updatedAt = obj.createdAt;
      assertUnique(obj);
      docs.push(obj);
      return { ...clone(obj), toObject: () => clone(obj) };
    },
    // hooks.afterUpdate(doc, update) runs after every write: another
    // request landing right after this one's.
    findOneAndUpdate: (filter, update, options) =>
      query(() => {
        const doc = docs.find((d) => matches(d, filter));
        if (!doc) return null;
        applyUpdate(doc, update, options);
        if (hooks.afterUpdate) hooks.afterUpdate(doc, update);
        return doc;
      }),
    updateOne: async (filter, update, options) => {
      const doc = docs.find((d) => matches(d, filter));
      if (doc) {
        applyUpdate(doc, update, options);
        if (hooks.afterUpdate) hooks.afterUpdate(doc, update);
      }
      return { matchedCount: doc ? 1 : 0, modifiedCount: doc ? 1 : 0 };
    },
  };
  return { model, docs, hooks, calls, get: (username) => docs.find((d) => d.username === username) };
}

// ---------------------------------------------------------------------------
// App: /api/auth before the wall, then requireAuth, then /api/users (admin)
// ---------------------------------------------------------------------------

const store = createStore();
const savedAuthDeps = { ...auth._deps };
const savedUsersDeps = { ...usersRouter._deps };
const savedAuthRouteDeps = { ...authRouter._deps };
const fastHash = (pw) => bcrypt.hash(pw, 4);
let server;
let base;

async function seed(data, password) {
  const created = await store.model.create({ passwordHash: await fastHash(password), ...data });
  return created._id;
}

function sidOf(res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  const c = raw.find((x) => x.startsWith('sid='));
  if (!c) return null;
  return { value: c.slice(4).split(';')[0], raw: c, cleared: /Expires=Thu, 01 Jan 1970/i.test(c) || c.startsWith('sid=;') };
}

async function call(method, path, { body, token } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.cookie = `sid=${token}`;
  const res = await fetch(base + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text, sid: sidOf(res), headers: res.headers };
}

const tokenOf = (username) => auth.signToken(store.get(username));
const PW = { boss: 'boss-password-1', ann: 'ann-password-12', admin2: 'second-admin-pw', legacy: 'legacy-owner-pw' };
let IDS = {};

group('setup');

t('start the app on the in-memory store', async () => {
  auth._deps.loadUser = async (id) => {
    const d = store.docs.find((x) => same(x._id, id));
    return d ? clone(d) : null;
  };
  usersRouter._deps.User = () => store.model;
  usersRouter._deps.hash = fastHash;
  authRouter._deps.User = () => store.model;
  authRouter._deps.hash = fastHash;
  auth.invalidateUser();
  IDS = {
    boss: await seed({ username: 'boss', name: 'The Boss', email: 'boss@example.com', role: 'admin' }, PW.boss),
    ann: await seed({ username: 'ann', role: 'member', modules: { appointments: 'staff', monitoring: 'none' } }, PW.ann),
    admin2: await seed({ username: 'admin2', role: 'admin' }, PW.admin2),
    // An old account whose username is an address (ADMIN_USER was an email).
    legacy: await seed({ username: 'owner@example.com', role: 'admin' }, PW.legacy),
  };
  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use('/api/auth', authRouter);
  app.use('/api', auth.requireAuth);
  app.use('/api/users', auth.requireAdmin, usersRouter);
  // Stands in for every other guarded route.
  app.get('/api/ping', (req, res) => res.json({ ok: true, user: req.user }));
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  assert.strictEqual(store.get('ann').mustChangePassword, false, 'seeded through the real schema');
});

// ---------------------------------------------------------------------------
group('routes/users: admin only');

t('members get 403 on every endpoint, no session 401, admins 200', async () => {
  const ann = tokenOf('ann');
  const forbidden = [
    ['GET', '/api/users'],
    ['POST', '/api/users', { username: 'x1', password: 'a-long-temp-pass' }],
    ['PATCH', `/api/users/${IDS.ann}`, { name: 'Me' }],
    ['POST', `/api/users/${IDS.ann}/reset-password`, { password: 'a-long-temp-pass' }],
  ];
  for (const [m, p, body] of forbidden) {
    const r = await call(m, p, { body, token: ann });
    assert.strictEqual(r.status, 403, `${m} ${p}`);
    assert.deepStrictEqual(r.json, { error: 'forbidden', message: 'Only an admin can do this' });
    assert.strictEqual((await call(m, p, { body })).status, 401, `${m} ${p} without a session`);
  }
  assert.strictEqual(store.docs.length, 4, 'nothing created');
  assert.strictEqual((await call('GET', '/api/users', { token: tokenOf('boss') })).status, 200);
  // The router guards itself too (mounted anywhere, still admin-only).
  const bare = express();
  bare.use((req, res, next) => {
    req.user = { id: IDS.ann, username: 'ann', role: 'member', admin: false, modules: { appointments: 'manager', monitoring: 'manager' } };
    next();
  });
  bare.use('/u', usersRouter);
  const s = http.createServer(bare);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const res = await fetch(`http://127.0.0.1:${s.address().port}/u`);
  assert.strictEqual(res.status, 403);
  await new Promise((r) => s.close(r));
});
t('GET /: everyone, sorted by username, no hash or token version', async () => {
  const r = await call('GET', '/api/users', { token: tokenOf('boss') });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.json.items.map((u) => u.username), ['admin2', 'ann', 'boss', 'owner@example.com']);
  const boss = r.json.items.find((u) => u.username === 'boss');
  assert.deepStrictEqual(Object.keys(boss), ['id', 'username', 'name', 'email', 'role', 'admin', 'modules', 'mustChangePassword', 'active', 'lastLoginAt', 'createdAt', 'createdBy', 'updatedAt', 'updatedBy']);
  assert.strictEqual(boss.id, IDS.boss);
  assert.deepStrictEqual(boss.modules, { appointments: 'manager', monitoring: 'manager' });
  assert.ok(!/passwordHash|tokenVersion|\$2a\$/.test(r.text));
  assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');
});

// ---------------------------------------------------------------------------
group('routes/users: create');

t('POST validates every field: 400 validation_failed with the first field and all problems; nothing stored', async () => {
  const boss = tokenOf('boss');
  const cases = [
    [{ password: 'a-long-temp-pass' }, 'username'],
    [{ username: 'x', password: 'a-long-temp-pass' }, 'username'],
    [{ username: 'new.user', password: 'short' }, 'password'],
    [{ username: 'new.user', password: 'new.user' }, 'password'],
    [{ username: 'new.user', password: 'a-long-temp-pass', role: 'owner' }, 'role'],
    [{ username: 'new.user', password: 'a-long-temp-pass', modules: { monitoring: 'boss' } }, 'modules.monitoring'],
    [{ username: 'new.user', password: 'a-long-temp-pass', email: 'nope' }, 'email'],
  ];
  for (const [body, field] of cases) {
    const r = await call('POST', '/api/users', { body, token: boss });
    assert.strictEqual(r.status, 400, JSON.stringify(body));
    assert.strictEqual(r.json.error, 'validation_failed');
    assert.strictEqual(r.json.field, field, JSON.stringify(body));
    assert.ok(Array.isArray(r.json.problems) && r.json.problems.length >= 1);
  }
  const many = await call('POST', '/api/users', { body: { username: '', password: '', role: 'x' }, token: boss });
  assert.deepStrictEqual(many.json.problems.map((p) => p.field), ['username', 'role', 'password']);
  assert.strictEqual(store.docs.length, 4);
});
t('POST creates a member with a temporary password (must change it) and records who created it', async () => {
  const r = await call('POST', '/api/users', {
    body: { username: ' Mon.Staff ', name: 'Mona', email: 'Mona@Example.com', modules: { monitoring: 'staff' }, password: 'temporary-pass-1' },
    token: tokenOf('boss'),
  });
  assert.strictEqual(r.status, 201, r.text);
  assert.strictEqual(r.json.username, 'mon.staff');
  assert.strictEqual(r.json.email, 'mona@example.com');
  assert.strictEqual(r.json.role, 'member');
  assert.strictEqual(r.json.admin, false);
  assert.deepStrictEqual(r.json.modules, { appointments: 'none', monitoring: 'staff' });
  assert.strictEqual(r.json.mustChangePassword, true);
  assert.strictEqual(r.json.active, true);
  assert.strictEqual(r.json.createdBy, 'boss');
  assert.ok(!/passwordHash|temporary-pass-1/.test(r.text));
  const stored = store.get('mon.staff');
  assert.notStrictEqual(stored.passwordHash, 'temporary-pass-1');
  assert.ok(await bcrypt.compare('temporary-pass-1', stored.passwordHash));
  assert.strictEqual(stored.tokenVersion, 0);
  IDS.mon = stored._id;
});
t('POST duplicates → 409 invalid_state: username (any case), email, an email that is another login name, and a race past the check', async () => {
  const boss = tokenOf('boss');
  const dupName = await call('POST', '/api/users', { body: { username: 'ANN', password: 'a-long-temp-pass' }, token: boss });
  assert.strictEqual(dupName.status, 409);
  assert.strictEqual(dupName.json.error, 'invalid_state');
  assert.strictEqual(dupName.json.field, 'username');
  const dupEmail = await call('POST', '/api/users', { body: { username: 'other', email: 'BOSS@example.com', password: 'a-long-temp-pass' }, token: boss });
  assert.strictEqual(dupEmail.status, 409);
  assert.strictEqual(dupEmail.json.field, 'email');
  const asLogin = await call('POST', '/api/users', { body: { username: 'other', email: 'owner@example.com', password: 'a-long-temp-pass' }, token: boss });
  assert.strictEqual(asLogin.status, 409, 'that address is already a username');
  assert.strictEqual(asLogin.json.field, 'email');
  // A concurrent create slips past findDuplicate: the unique index answers.
  store.hooks.findOneOverride = () => null;
  try {
    const race = await call('POST', '/api/users', { body: { username: 'ann', password: 'a-long-temp-pass' }, token: boss });
    assert.strictEqual(race.status, 409);
    assert.strictEqual(race.json.field, 'username');
  } finally {
    store.hooks.findOneOverride = null;
  }
  assert.strictEqual(store.docs.length, 5);
});

// ---------------------------------------------------------------------------
group('routes/users: update');

t('an admin cannot deactivate or demote themself (409, nothing written)', async () => {
  const boss = tokenOf('boss');
  const before = { ...store.get('boss') };
  const off = await call('PATCH', `/api/users/${IDS.boss}`, { body: { active: false }, token: boss });
  assert.strictEqual(off.status, 409);
  assert.deepStrictEqual(off.json, { error: 'invalid_state', message: 'You cannot deactivate your own account', field: 'active' });
  const demote = await call('PATCH', `/api/users/${IDS.boss}`, { body: { role: 'member' }, token: boss });
  assert.strictEqual(demote.status, 409);
  assert.strictEqual(demote.json.field, 'role');
  assert.strictEqual(store.get('boss').role, 'admin');
  assert.strictEqual(store.get('boss').tokenVersion, before.tokenVersion);
  // Editing their own name is fine and does not end their session.
  const name = await call('PATCH', `/api/users/${IDS.boss}`, { body: { name: 'Big Boss', role: 'admin', active: true, modules: { appointments: 'manager', monitoring: 'manager' } }, token: boss });
  assert.strictEqual(name.status, 200, name.text);
  assert.strictEqual(store.get('boss').tokenVersion, before.tokenVersion, 'an admin re-sending role / modules / active is no access change');
  assert.strictEqual((await call('GET', '/api/ping', { token: boss })).status, 200);
});
t('the last active admin cannot be demoted or deactivated', async () => {
  // boss was deactivated a moment ago by another process: still cached here,
  // but the database has admin2 as the only active admin.
  const boss = tokenOf('boss');
  store.get('boss').active = false;
  store.get('owner@example.com').active = false;
  try {
    for (const [body, field] of [
      [{ role: 'member' }, 'role'],
      [{ active: false }, 'active'],
    ]) {
      const r = await call('PATCH', `/api/users/${IDS.admin2}`, { body, token: boss });
      assert.strictEqual(r.status, 409, JSON.stringify(body));
      assert.deepStrictEqual(r.json, { error: 'invalid_state', message: 'This is the last active admin; make another user an admin first', field });
    }
    assert.strictEqual(store.get('admin2').role, 'admin');
    assert.strictEqual(store.get('admin2').active, true);
  } finally {
    store.get('boss').active = true;
    store.get('owner@example.com').active = true;
    auth.invalidateUser();
  }
});
t('two admins demoting each other at the same moment: the write that would leave none is rolled back', async () => {
  const boss = tokenOf('boss');
  store.get('owner@example.com').active = false;
  // admin2's own "demote boss" lands right after this request's write.
  store.hooks.afterUpdate = (doc) => {
    if (doc.username === 'admin2') store.get('boss').role = 'member';
  };
  try {
    const r = await call('PATCH', `/api/users/${IDS.admin2}`, { body: { role: 'member' }, token: boss });
    assert.strictEqual(r.status, 409, r.text);
    assert.strictEqual(r.json.error, 'invalid_state');
    assert.strictEqual(store.get('admin2').role, 'admin', 'rolled back');
    assert.strictEqual(store.get('admin2').active, true);
  } finally {
    store.hooks.afterUpdate = null;
    store.get('boss').role = 'admin';
    store.get('owner@example.com').active = true;
    auth.invalidateUser();
  }
});
t('a change refused by that second check leaves its target exactly as it was: other fields, modules, session version, updatedAt, sessions', async () => {
  const boss = tokenOf('boss');
  const admin2 = tokenOf('admin2');
  assert.strictEqual((await call('GET', '/api/ping', { token: admin2 })).status, 200);
  store.get('owner@example.com').active = false;
  const before = clone(store.get('admin2'));
  store.hooks.afterUpdate = (doc) => {
    if (doc.username === 'admin2') store.get('boss').role = 'member';
  };
  try {
    for (const [body, field] of [
      [{ role: 'member', name: 'Renamed Admin', email: 'renamed-admin@example.com', modules: { appointments: 'staff', monitoring: 'none' } }, 'role'],
      [{ active: false, name: 'Renamed Again', email: 'another-admin@example.com' }, 'active'],
    ]) {
      store.get('boss').role = 'admin';
      const r = await call('PATCH', `/api/users/${IDS.admin2}`, { body, token: boss });
      assert.strictEqual(r.status, 409, r.text);
      assert.deepStrictEqual(r.json, { error: 'invalid_state', message: 'This is the last active admin; make another user an admin first', field });
      assert.deepStrictEqual(store.get('admin2'), before, `nothing of ${JSON.stringify(body)} is left behind`);
    }
    const ping = await call('GET', '/api/ping', { token: admin2 });
    assert.strictEqual(ping.status, 200, "admin2's sessions keep working");
    assert.strictEqual(ping.json.user.admin, true);
  } finally {
    store.hooks.afterUpdate = null;
    store.get('boss').role = 'admin';
    store.get('owner@example.com').active = true;
    auth.invalidateUser();
  }
});
t('the write after the second check never sets role / active again: an admin put back meanwhile stays an admin', async () => {
  const boss = tokenOf('boss');
  const name = store.get('admin2').name;
  store.get('owner@example.com').active = false;
  // Right after this request's first write of the role: admin2's own
  // "demote boss" lands, and another refused change has just put admin2
  // back. The check then counts admin2; writing role 'member' again after it
  // would leave no admin.
  let landed = false;
  store.hooks.afterUpdate = (doc, update) => {
    if (!landed && doc.username === 'admin2' && update.$set && update.$set.role === 'member') {
      landed = true;
      store.get('boss').role = 'member';
      doc.role = 'admin';
    }
  };
  try {
    const r = await call('PATCH', `/api/users/${IDS.admin2}`, { body: { role: 'member', name: 'Renamed Too' }, token: boss });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.json.role, 'admin', 'the answer shows what is stored');
    assert.strictEqual(store.get('admin2').name, 'Renamed Too', 'the other fields are written');
    const admins = store.docs.filter((d) => d.role === 'admin' && d.active !== false).map((d) => d.username);
    assert.deepStrictEqual(admins, ['admin2'], 'still one active admin');
  } finally {
    store.hooks.afterUpdate = null;
    store.get('boss').role = 'admin';
    store.get('owner@example.com').active = true;
    store.get('admin2').name = name;
    auth.invalidateUser();
  }
});
t('a demotion that loses a race to the unique email index answers 409 and leaves the admin as it was', async () => {
  const boss = tokenOf('boss');
  const before = clone(store.get('admin2'));
  // Another account claims the address between the duplicate check and the write.
  const race = (store.hooks.findOneOverride = () => null);
  try {
    const r = await call('PATCH', `/api/users/${IDS.admin2}`, { body: { role: 'member', email: 'mona@example.com' }, token: boss });
    assert.strictEqual(r.status, 409, r.text);
    assert.strictEqual(r.json.field, 'email');
    assert.deepStrictEqual(store.get('admin2'), before, 'still an active admin, nothing else changed');
  } finally {
    if (store.hooks.findOneOverride === race) store.hooks.findOneOverride = null;
    auth.invalidateUser();
  }
  const session = tokenOf('admin2');
  const ok = await call('PATCH', `/api/users/${IDS.admin2}`, { body: { role: 'member', name: 'Demoted Admin' }, token: boss });
  assert.strictEqual(ok.status, 200, 'with another active admin the demotion goes through');
  assert.strictEqual(store.get('admin2').name, 'Demoted Admin');
  assert.strictEqual(store.get('admin2').role, 'member');
  assert.strictEqual(store.get('admin2').tokenVersion, before.tokenVersion + 1, 'bumped once');
  assert.strictEqual((await call('GET', '/api/ping', { token: session })).status, 401, 'and its sessions end');
  const back = await call('PATCH', `/api/users/${IDS.admin2}`, { body: { role: 'admin', name: before.name }, token: boss });
  assert.strictEqual(back.status, 200);
});
t('role, modules and active changes bump tokenVersion (sessions end); name / email changes do not', async () => {
  const boss = tokenOf('boss');
  const ann = tokenOf('ann');
  const tv = () => store.get('ann').tokenVersion;
  const start = tv();

  const renamed = await call('PATCH', `/api/users/${IDS.ann}`, { body: { name: 'Ann Smith', email: 'ann@example.com' }, token: boss });
  assert.strictEqual(renamed.status, 200, renamed.text);
  assert.strictEqual(renamed.json.name, 'Ann Smith');
  assert.strictEqual(renamed.json.updatedBy, 'boss');
  assert.strictEqual(tv(), start);
  const ping = await call('GET', '/api/ping', { token: ann });
  assert.strictEqual(ping.status, 200);
  assert.strictEqual(ping.json.user.name, 'Ann Smith', 'invalidateUser: the new name at once');

  const mods = await call('PATCH', `/api/users/${IDS.ann}`, { body: { modules: { monitoring: 'manager' } }, token: boss });
  assert.strictEqual(mods.status, 200);
  assert.deepStrictEqual(mods.json.modules, { appointments: 'staff', monitoring: 'manager' }, 'partial modules merge over the stored ones');
  assert.strictEqual(tv(), start + 1);
  const ended = await call('GET', '/api/ping', { token: ann });
  assert.strictEqual(ended.status, 401, 'the old session ends at once');
  assert.deepStrictEqual(ended.json, { error: 'invalid_token' });
  assert.ok(ended.sid && ended.sid.cleared, 'and its cookie is cleared');

  const same = await call('PATCH', `/api/users/${IDS.ann}`, { body: { modules: { monitoring: 'manager' } }, token: boss });
  assert.strictEqual(same.status, 200);
  assert.strictEqual(tv(), start + 1, 'the same levels again are no change');

  const promoted = await call('PATCH', `/api/users/${IDS.ann}`, { body: { role: 'admin' }, token: boss });
  assert.strictEqual(promoted.json.admin, true);
  assert.strictEqual(tv(), start + 2);
  const adminMods = await call('PATCH', `/api/users/${IDS.ann}`, { body: { modules: { appointments: 'none' } }, token: boss });
  assert.strictEqual(adminMods.status, 200);
  assert.strictEqual(tv(), start + 2, "an admin's stored modules do not change their access");
  const demoted = await call('PATCH', `/api/users/${IDS.ann}`, { body: { role: 'member', modules: { appointments: 'staff' } }, token: boss });
  assert.strictEqual(demoted.json.role, 'member');
  assert.deepStrictEqual(demoted.json.modules, { appointments: 'staff', monitoring: 'manager' });
  assert.strictEqual(tv(), start + 3);
  const off = await call('PATCH', `/api/users/${IDS.ann}`, { body: { active: false }, token: boss });
  assert.strictEqual(off.json.active, false);
  assert.strictEqual(tv(), start + 4);
  const login = await call('POST', '/api/auth/login', { body: { username: 'ann', password: PW.ann } });
  assert.strictEqual(login.status, 401, 'a deactivated user cannot log in');
  assert.deepStrictEqual(login.json, { error: 'invalid_credentials' });
  const on = await call('PATCH', `/api/users/${IDS.ann}`, { body: { active: true }, token: boss });
  assert.strictEqual(on.json.active, true);
  assert.strictEqual(tv(), start + 5);
});
t('PATCH: duplicate email 409; a password 400; bad or unknown id 404', async () => {
  const boss = tokenOf('boss');
  const dup = await call('PATCH', `/api/users/${IDS.ann}`, { body: { email: 'mona@example.com' }, token: boss });
  assert.strictEqual(dup.status, 409);
  assert.strictEqual(dup.json.field, 'email');
  const own = await call('PATCH', `/api/users/${IDS.ann}`, { body: { email: 'ANN@example.com' }, token: boss });
  assert.strictEqual(own.status, 200, 'keeping your own email is no clash');
  const pw = await call('PATCH', `/api/users/${IDS.ann}`, { body: { password: 'a-long-temp-pass' }, token: boss });
  assert.strictEqual(pw.status, 400);
  assert.strictEqual(pw.json.field, 'password');
  assert.strictEqual((await call('PATCH', '/api/users/not-an-id', { body: { name: 'x' }, token: boss })).status, 404);
  assert.strictEqual((await call('PATCH', '/api/users/64a0000000000000000000ff', { body: { name: 'x' }, token: boss })).status, 404);
  const race = (store.hooks.findOneOverride = () => null);
  try {
    const r = await call('PATCH', `/api/users/${IDS.ann}`, { body: { email: 'mona@example.com' }, token: boss });
    assert.strictEqual(r.status, 409, 'the unique index answers a race too');
    assert.strictEqual(r.json.field, 'email');
  } finally {
    if (store.hooks.findOneOverride === race) store.hooks.findOneOverride = null;
  }
});

// ---------------------------------------------------------------------------
group('routes/users: reset password');

t('reset-password: weak 400, unknown 404; success forces a change and logs the user out everywhere', async () => {
  const boss = tokenOf('boss');
  const mona = tokenOf('mon.staff');
  const weak = await call('POST', `/api/users/${IDS.mon}/reset-password`, { body: { password: 'mon.staff' }, token: boss });
  assert.strictEqual(weak.status, 400);
  assert.strictEqual(weak.json.error, 'weak_password');
  assert.strictEqual(weak.json.field, 'password');
  assert.strictEqual((await call('POST', `/api/users/${IDS.mon}/reset-password`, { body: {}, token: boss })).json.message, 'Password is required');
  assert.strictEqual((await call('POST', '/api/users/64a0000000000000000000ff/reset-password', { body: { password: 'a-long-temp-pass' }, token: boss })).status, 404);
  const before = store.get('mon.staff').tokenVersion;
  const r = await call('POST', `/api/users/${IDS.mon}/reset-password`, { body: { password: 'fresh-temp-pass-2' }, token: boss });
  assert.strictEqual(r.status, 200, r.text);
  assert.strictEqual(r.json.mustChangePassword, true);
  assert.ok(!/passwordHash|fresh-temp-pass-2/.test(r.text));
  assert.strictEqual(store.get('mon.staff').tokenVersion, before + 1);
  assert.ok(await bcrypt.compare('fresh-temp-pass-2', store.get('mon.staff').passwordHash));
  assert.strictEqual((await call('GET', '/api/auth/me', { token: mona })).status, 401, 'old sessions end');
});

// ---------------------------------------------------------------------------
group('routes/auth');

t('login by username (any case) or email; profile + an HttpOnly sid cookie; lastLoginAt recorded', async () => {
  const r = await call('POST', '/api/auth/login', { body: { username: ' BOSS ', password: PW.boss } });
  assert.strictEqual(r.status, 200, r.text);
  assert.strictEqual(r.json.username, 'boss');
  assert.strictEqual(r.json.admin, true);
  assert.ok(r.json.lastLoginAt);
  assert.ok(r.sid && r.sid.value);
  assert.match(r.sid.raw, /HttpOnly/i);
  assert.match(r.sid.raw, /SameSite=Lax/i);
  assert.match(r.sid.raw, /Path=\//);
  assert.ok(store.get('boss').lastLoginAt instanceof Date);
  const byEmail = await call('POST', '/api/auth/login', { body: { username: 'Boss@Example.com', password: PW.boss } });
  assert.strictEqual(byEmail.status, 200);
  assert.strictEqual(byEmail.json.username, 'boss');
  const emailField = await call('POST', '/api/auth/login', { body: { email: 'boss@example.com', password: PW.boss } });
  assert.strictEqual(emailField.status, 200, 'an `email` field works too');
  // An old username that is an address wins over the email lookup.
  const legacy = await call('POST', '/api/auth/login', { body: { username: 'owner@example.com', password: PW.legacy } });
  assert.strictEqual(legacy.status, 200);
  assert.strictEqual(legacy.json.username, 'owner@example.com');
  const me = await call('GET', '/api/auth/me', { token: r.sid.value });
  assert.strictEqual(me.status, 200);
  assert.strictEqual(me.json.username, 'boss');
});
t('wrong password, unknown user and a deactivated account all answer 401 invalid_credentials; missing fields 400', async () => {
  const wrong = await call('POST', '/api/auth/login', { body: { username: 'boss', password: 'not-the-password' } });
  const unknown = await call('POST', '/api/auth/login', { body: { username: 'nobody', password: PW.boss } });
  store.get('admin2').active = false;
  const inactive = await call('POST', '/api/auth/login', { body: { username: 'admin2', password: PW.admin2 } });
  store.get('admin2').active = true;
  for (const r of [wrong, unknown, inactive]) {
    assert.strictEqual(r.status, 401);
    assert.deepStrictEqual(r.json, { error: 'invalid_credentials' });
    assert.strictEqual(r.sid, null, 'no cookie');
  }
  for (const body of [{ username: 'boss' }, { password: 'x' }, { username: ['boss'], password: PW.boss }, {}]) {
    assert.strictEqual((await call('POST', '/api/auth/login', { body })).status, 400, JSON.stringify(body));
  }
});
t('a user deactivated while they were signing in gets a cookie that no longer works', async () => {
  const realFindOne = store.model.findOne;
  store.model.findOne = (filter) => {
    const q = realFindOne(filter);
    const lean = q.lean;
    q.lean = async () => {
      const r = await lean();
      if (r && r.username === 'admin2') {
        // The admin's PATCH lands right after the login read the account.
        store.get('admin2').active = false;
        auth.invalidateUser(r._id);
      }
      return r;
    };
    return q;
  };
  try {
    const login = await call('POST', '/api/auth/login', { body: { username: 'admin2', password: PW.admin2 } });
    assert.strictEqual(login.status, 200, 'it read an active account');
    const next = await call('GET', '/api/ping', { token: login.sid.value });
    assert.strictEqual(next.status, 401, 'the stale copy was not cached: the deactivation holds at once');
  } finally {
    store.model.findOne = realFindOne;
    store.get('admin2').active = true;
    auth.invalidateUser();
  }
});
t('logout clears the cookie', async () => {
  const r = await call('POST', '/api/auth/logout', { token: tokenOf('boss') });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.json, { ok: true });
  assert.ok(r.sid && r.sid.cleared);
});
t('first login with a temporary password: only /me, change-password and logout until it is changed', async () => {
  const created = await call('POST', '/api/users', { body: { username: 'newbie', modules: { appointments: 'staff' }, password: 'temporary-pass-9' }, token: tokenOf('boss') });
  assert.strictEqual(created.status, 201);
  const login = await call('POST', '/api/auth/login', { body: { username: 'newbie', password: 'temporary-pass-9' } });
  assert.strictEqual(login.status, 200);
  assert.strictEqual(login.json.mustChangePassword, true);
  const tmp = login.sid.value;
  const gated = await call('GET', '/api/ping', { token: tmp });
  assert.strictEqual(gated.status, 403);
  assert.deepStrictEqual(gated.json, { error: 'password_change_required', message: 'Set a new password to continue' });
  const me = await call('GET', '/api/auth/me', { token: tmp });
  assert.strictEqual(me.status, 200);
  assert.strictEqual(me.json.mustChangePassword, true);

  const wrong = await call('POST', '/api/auth/change-password', { body: { currentPassword: 'nope-nope-nope', newPassword: 'my-own-password-1' }, token: tmp });
  assert.strictEqual(wrong.status, 400);
  assert.strictEqual(wrong.json.error, 'invalid_credentials');
  assert.strictEqual(wrong.json.field, 'currentPassword');
  for (const newPassword of ['short', 'newbie', 'temporary-pass-9', undefined]) {
    const weak = await call('POST', '/api/auth/change-password', { body: { currentPassword: 'temporary-pass-9', newPassword }, token: tmp });
    assert.strictEqual(weak.status, 400, String(newPassword));
    assert.strictEqual(weak.json.error, 'weak_password', String(newPassword));
    assert.strictEqual(weak.json.field, 'newPassword');
  }
  const tvBefore = store.get('newbie').tokenVersion;
  const ok = await call('POST', '/api/auth/change-password', { body: { currentPassword: 'temporary-pass-9', newPassword: 'my-own-password-1' }, token: tmp });
  assert.strictEqual(ok.status, 200, ok.text);
  assert.strictEqual(ok.json.mustChangePassword, false);
  assert.ok(ok.sid && ok.sid.value && ok.sid.value !== tmp, 'a fresh cookie');
  const stored = store.get('newbie');
  assert.strictEqual(stored.tokenVersion, tvBefore + 1);
  assert.strictEqual(stored.mustChangePassword, false);
  assert.strictEqual(stored.updatedBy, 'newbie');
  assert.ok(await bcrypt.compare('my-own-password-1', stored.passwordHash));
  assert.strictEqual((await call('GET', '/api/ping', { token: tmp })).status, 401, 'the temporary session is over');
  const after = await call('GET', '/api/ping', { token: ok.sid.value });
  assert.strictEqual(after.status, 200, 'the new session works at once');
  assert.deepStrictEqual(after.json.user.modules, { appointments: 'staff', monitoring: 'none' });
});
t('change-password refuses a session ended elsewhere (reset or deactivated) even while it is still cached here', async () => {
  const tok = tokenOf('mon.staff'); // seeds the cache with the current tokenVersion
  store.get('mon.staff').tokenVersion += 1; // an admin reset it in another process
  const r = await call('POST', '/api/auth/change-password', { body: { currentPassword: 'fresh-temp-pass-2', newPassword: 'another-password-3' }, token: tok });
  assert.strictEqual(r.status, 401);
  assert.deepStrictEqual(r.json, { error: 'invalid_token' });
  assert.ok(await bcrypt.compare('fresh-temp-pass-2', store.get('mon.staff').passwordHash), 'nothing changed');
  const tok2 = tokenOf('mon.staff');
  store.get('mon.staff').active = false;
  const off = await call('POST', '/api/auth/change-password', { body: { currentPassword: 'fresh-temp-pass-2', newPassword: 'another-password-3' }, token: tok2 });
  assert.strictEqual(off.status, 401);
  store.get('mon.staff').active = true;
  assert.strictEqual((await call('POST', '/api/auth/change-password', { body: {} })).status, 401, 'no session');
});
t('change-password: the write only applies while the session token version is still the stored one', async () => {
  const tok = tokenOf('mon.staff');
  // The version moves between the read and the write (a reset landing).
  const realFindById = store.model.findById;
  store.model.findById = (id) => {
    const q = realFindById(id);
    const lean = q.lean;
    q.lean = async () => {
      const r = await lean();
      store.get('mon.staff').tokenVersion += 1;
      return r;
    };
    return q;
  };
  try {
    const r = await call('POST', '/api/auth/change-password', { body: { currentPassword: 'fresh-temp-pass-2', newPassword: 'another-password-3' }, token: tok });
    assert.strictEqual(r.status, 401);
    assert.ok(await bcrypt.compare('fresh-temp-pass-2', store.get('mon.staff').passwordHash), 'not written');
  } finally {
    store.model.findById = realFindById;
  }
});

t('restore the routers, the loader and the cache', async () => {
  await new Promise((r) => server.close(r));
  Object.assign(auth._deps, savedAuthDeps);
  Object.assign(usersRouter._deps, savedUsersDeps);
  Object.assign(authRouter._deps, savedAuthRouteDeps);
  auth.invalidateUser();
});

module.exports = done();
