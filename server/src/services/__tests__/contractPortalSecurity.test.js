const assert = require('assert');
const http = require('http');
const express = require('express');
const cookieParser = require('cookie-parser');
const { t, group, done } = require('./contractHarness')(__filename);
const portalAuth = require('../../middleware/portalAuth');
const PortalUser = require('../../models/PortalUser');
const portalRouter = require('../../routes/portal');
const contractSetup = require('../../routes/contractSetup');
const portalTokens = require('../contracts/portalTokens');

// Homeowner portal security (docs/clients-portal-design.md §3.5, §4.3, §5):
// revoked and stale sessions, the password checks behind reveals, codes,
// the code sheet, cancel and password change (shared lockout, IP and
// per-user limits), sign out of all devices, the pay-scope and ownership
// walls on every new route, the 10-minute reveal window, messages, cancel,
// activity, the on-demand documents, sign-link and the profile. The real
// router runs over HTTP on 127.0.0.1; every model and service it reaches is
// swapped through portalRouter._deps, contractSetup._deps and
// portalAuth._deps (bcrypt included), so there is no database and no outside
// network.

const h = portalRouter.helpers;
const D = (iso) => new Date(iso);
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const NOW = D('2026-06-10T14:00:00Z');
const PERIOD_END = D('2026-07-01T15:00:00Z');
const UA = 'ExampleBrowser/1.0';
const RIGHT = 'right-password-123';
const WRONG = 'wrong-password-123';
const ID = {
  mine: '64c000000000000000000071',
  sent: '64c000000000000000000072',
  draft: '64c000000000000000000073',
  declined: '64c000000000000000000074',
  voided: '64c000000000000000000075',
  oldSent: '64c000000000000000000076',
  canceled: '64c000000000000000000077',
  foreign: '64c000000000000000000078',
};
const JANE = '64d000000000000000000001';
const SAM = '64d000000000000000000002';
const PAT = '64d000000000000000000003';

const clone = (v) => (v == null ? v : structuredClone(v));
const idOf = (v) => String((v && v._id) || v || '');
const getPath = (obj, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
const hashOf = (pw) => `test-hash:${pw}`;

const contactsIn = () => [{ name: 'Alex Example', relationship: 'Neighbour', phone: '416-555-0142', email: 'alex@example.com', hasKeys: true }];
const codesIn = () => ({ passcode: 'blue harbour', duressPhrase: 'red canyon', duressPin: '7351', pins: [{ name: 'Jane Example', type: 'main', pin: '8264' }] });
// Values that must never reach an event, an email, an alert or a page outside the reveal.
const SECRETS = ['Alex Example', '416-555-0142', 'alex@example.com', 'Dog in the yard', 'blue harbour', 'red canyon', '7351', '8264'];

function fixtures() {
  const people = () => [
    { role: 'buyer', name: 'Jane Example', email: 'jane@example.com', phone: '416-555-0100', signs: true, recipientId: '1', signStatus: 'sent', signLinkVersion: 2 },
    { role: 'co_buyer', name: 'Sam Example', email: 'sam@example.com', phone: '416-555-0199', signs: true, recipientId: '2', signStatus: 'sent' },
  ];
  const make = (id, over = {}) => ({
    _id: id,
    number: `GA-2026-000${id.slice(-2)}`,
    status: 'active',
    isCurrent: true,
    clientType: 'lot',
    lot: 'l1',
    project: 'p1',
    signedAt: D('2026-06-01T15:00:00Z'),
    createdAt: D('2026-05-20T15:00:00Z'),
    purchasers: people(),
    property: { address: '4821 Example Road', city: 'Toronto', province: 'ON', lotNumber: '12' },
    billing: { status: 'active', subscriptionId: 'sub_test_71', currentPeriodEnd: PERIOD_END },
    portal: { openRequests: 0 },
    alarm: { accountNumber: '', codesVersion: 0, codesSource: '', callList: [], setup: { status: '', notes: '' } },
    ...over,
  });
  const unsigned = { signedAt: null, billing: {} };
  const contracts = [
    make(ID.mine, {
      monitoringStartedAt: D('2026-06-05T15:00:00Z'),
      alarm: {
        accountNumber: 'AK10071',
        codesVersion: 1,
        codesSource: 'homeowner',
        callList: contactsIn(),
        setup: {
          status: 'submitted',
          submittedAt: D('2026-06-03T15:00:00Z'),
          contactsConsentAt: D('2026-06-03T15:00:00Z'),
          notes: 'Dog in the yard',
          pendingSync: false,
          reminderCount: 0,
        },
      },
    }),
    make(ID.sent, { ...unsigned, status: 'sent', envelope: { id: 'env-test-72', delivery: 'app' } }),
    make(ID.draft, { ...unsigned, status: 'draft' }),
    make(ID.declined, { ...unsigned, status: 'declined' }),
    make(ID.voided, { ...unsigned, status: 'voided' }),
    make(ID.oldSent, { ...unsigned, status: 'sent', isCurrent: false, envelope: { id: 'env-test-76', delivery: 'app' } }),
    make(ID.canceled, { status: 'canceled', isCurrent: false, billing: { status: 'canceled' } }),
    make(ID.foreign, { purchasers: [{ role: 'buyer', name: 'Lee Example', email: 'lee@example.com', phone: '416-555-0188', signs: true }] }),
  ];
  const account = (id, email, name, password, over = {}) => ({
    _id: id,
    email,
    name,
    phone: '',
    tokenVersion: 0,
    passwordHash: hashOf(password),
    failedLogins: 0,
    lockedUntil: null,
    disabled: false,
    contracts: [ID.mine],
    ...over,
  });
  return {
    contracts: Object.fromEntries(contracts.map((c) => [c._id, c])),
    users: [
      account(JANE, 'jane@example.com', 'Jane Example', RIGHT, {
        phone: '416-555-0100',
        tokenVersion: 3,
        contracts: [ID.mine, ID.sent, ID.draft, ID.declined, ID.voided, ID.oldSent, ID.canceled],
      }),
      account(SAM, 'sam@example.com', 'Sam Example', 'sam-password-123'),
    ],
    pat: () => account(PAT, 'pat@example.com', 'Pat Example', 'pat-password-123'),
  };
}

// Dotted-path $set / $inc onto a plain object.
function applyUpdate(obj, update) {
  const walk = (path, fn) => {
    const keys = path.split('.');
    let o = obj;
    for (const k of keys.slice(0, -1)) {
      if (o[k] == null || typeof o[k] !== 'object') o[k] = {};
      o = o[k];
    }
    fn(o, keys[keys.length - 1]);
  };
  for (const [p, v] of Object.entries(update.$set || {})) walk(p, (o, k) => (o[k] = clone(v)));
  for (const [p, v] of Object.entries(update.$inc || {})) walk(p, (o, k) => (o[k] = (Number(o[k]) || 0) + v));
}

// The filters these routes write with: equality (null = missing), $in, $ne.
function matches(obj, filter) {
  return Object.entries(filter || {}).every(([k, v]) => {
    if (k === '_id') return idOf(obj) === idOf(v);
    const cur = getPath(obj, k);
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('$in' in v) return v.$in.some((x) => (x == null ? cur == null : x === cur));
      if ('$ne' in v) return cur !== v.$ne;
      return false;
    }
    return v == null ? cur == null : cur === v;
  });
}

// A mongoose-like query: .sort/.select/.limit chain, then .lean() or await.
function chain(value) {
  const q = {
    sort: () => q,
    select: () => q,
    limit: () => q,
    lean: async () => clone(value),
    then: (ok, fail) => Promise.resolve(clone(value)).then(ok, fail),
  };
  return q;
}

function world() {
  const saved = {
    portal: { ...portalRouter._deps },
    setup: { ...contractSetup._deps },
    auth: { ...portalAuth._deps },
    tokens: { verifyPassword: portalTokens.verifyPassword, hashPassword: portalTokens.hashPassword },
    findByIdOwn: Object.prototype.hasOwnProperty.call(PortalUser, 'findById'),
    findById: PortalUser.findById,
  };
  h.resetRateLimits();
  h.resetWindows();
  contractSetup._resetThrottles();
  const f = fixtures();
  const w = {
    now: NOW,
    setting: { alarm: { setupFeatureStartedAt: D('2026-05-01T12:00:00Z'), brand: { companyName: 'Example Alarms' } }, owner: {} },
    contracts: f.contracts,
    users: f.users,
    newPat: f.pat,
    events: [],
    requests: [],
    activity: [],
    activityQueries: [],
    emails: [],
    alerts: [],
    userUpdates: [],
    contractUpdates: [],
    cancels: [],
    sheets: [],
    proofs: [],
    codeReveals: [],
    replaced: [],
    signTokens: [],
    revoked: [],
    revokedJtis: new Set(),
    failCreate: false,
  };
  w.user = (id = JANE) => w.users.find((u) => u._id === id);
  // billing.scheduleCustomerCancel: the first ask opens the request, the next returns it.
  w.cancelResult = (id, o) => {
    const c = w.contracts[id];
    const open = Boolean(c.cancelRequest && c.cancelRequest.requestedAt && !c.cancelRequest.handledAt);
    if (!open) {
      c.cancelRequest = { requestedAt: o.requestedAt, effectiveAt: o.effective === 'today' ? o.requestedAt : PERIOD_END, effective: o.effective, by: o.by };
    }
    return { contract: clone(c), effective: c.cancelRequest.effective, effectiveAt: c.cancelRequest.effectiveAt, refundRule: 'none', alreadyRequested: open };
  };

  const log = async (ev) => {
    w.events.push({ ...ev, at: w.now });
    return ev;
  };
  const contractModel = () => ({
    findOne: (q) => {
      const [byId, scope] = q.$and || [q];
      const id = idOf(byId._id);
      const allowed = !scope || (scope._id.$in || []).map(idOf).includes(id);
      return chain(allowed ? w.contracts[id] || null : null);
    },
    find: (q) => {
      let list = ((q._id && q._id.$in) || []).map((id) => w.contracts[idOf(id)]).filter(Boolean);
      if ('portal.firstLoginAt' in q) list = list.filter((c) => !getPath(c, 'portal.firstLoginAt'));
      return chain(list);
    },
    findById: (id) => chain(w.contracts[idOf(id)] || null),
    updateOne: async (filter, update) => {
      w.contractUpdates.push({ filter, update });
      const c = w.contracts[idOf(filter._id)];
      if (!c || !matches(c, filter)) return { matchedCount: 0, modifiedCount: 0 };
      applyUpdate(c, update);
      return { matchedCount: 1, modifiedCount: 1 };
    },
    updateMany: async (filter, update, opts) => {
      w.contractUpdates.push({ filter, update, opts });
      return { matchedCount: 1, modifiedCount: 1 };
    },
  });
  const userModel = () => ({
    findOne: async (q) => clone(w.users.find((u) => u.email === q.email) || null),
    find: (q) => chain(w.users.filter((u) => !u.disabled && (u.contracts || []).map(idOf).includes(idOf(q.contracts)))),
    updateOne: async (filter, update) => {
      w.userUpdates.push({ filter, update });
      const u = w.users.find((x) => matches(x, filter));
      if (u) applyUpdate(u, update);
      return { matchedCount: u ? 1 : 0, modifiedCount: u ? 1 : 0 };
    },
    findOneAndUpdate: async (filter, update) => {
      w.userUpdates.push({ filter, update });
      const u = w.users.find((x) => matches(x, filter));
      if (!u) return null;
      applyUpdate(u, update);
      return clone(u);
    },
  });
  const emails = () => ({
    sendContractEmail: async (a) => {
      w.emails.push(a);
      return { ok: true };
    },
    sendAdminAlert: async (a) => {
      w.alerts.push(a);
      return { ok: true };
    },
    signUrl: (token) => `https://portal.example.test/portal/sign#t=${token}`,
    setPasswordUrl: (raw) => `https://portal.example.test/portal/reset#t=${raw}`,
  });
  const documents = () => ({
    // The real render audits the reveal itself (codes_viewed via code_sheet).
    renderCodeSheet: async (c, o) => {
      w.sheets.push(o);
      await log({ contract: c, type: 'codes_viewed', actor: o.actor, actorName: o.actorName, meta: { via: 'code_sheet' } });
      return Buffer.from('%PDF-1.4 code sheet');
    },
    renderProofOfMonitoring: async (c, o) => {
      w.proofs.push(o);
      return Buffer.from('%PDF-1.4 proof');
    },
    openDocumentData: (doc) => doc.data,
  });
  const isReveal = (e) => e.type === 'codes_viewed' || (e.type === 'contacts_viewed' && Boolean(e.meta && e.meta.reveal));

  Object.assign(portalRouter._deps, {
    AlarmContract: contractModel,
    ContractPayment: () => ({ find: () => chain([]) }),
    ContractDocument: () => ({ find: () => chain([]), findOne: () => chain(null) }),
    ContractEvent: () => ({
      countDocuments: async (q) => {
        const since = q.createdAt.$gte.getTime();
        const mine = (e) => idOf(e.contract) === idOf(q.contract) && e.actor === q.actor;
        if (q.type === 'portal_request') return w.requests.filter((e) => mine(e) && e.createdAt.getTime() >= since).length;
        return w.events.filter((e) => mine(e) && e.at.getTime() >= since && isReveal(e)).length;
      },
      create: async (doc) => {
        if (w.failCreate) throw new Error('write concern timeout');
        const ev = { ...clone(doc), _id: `64e0000000000000000000${String(w.requests.length + 1).padStart(2, '0')}`, createdAt: w.now };
        w.requests.push(ev);
        return ev;
      },
      find: (q) => {
        w.activityQueries.push(q);
        return chain(w.activity.filter((e) => q.type.$in.includes(e.type)));
      },
    }),
    PortalUser: userModel,
    getSetting: async () => w.setting,
    emails,
    billing: () => ({
      scheduleCustomerCancel: async (id, o) => {
        w.cancels.push({ id: idOf(id), ...o });
        return w.cancelResult(idOf(id), o);
      },
    }),
    codes: () => ({
      revealCodes: async (c, o) => {
        w.codeReveals.push(o);
        return { ...codesIn(), version: Number(c.alarm.codesVersion) };
      },
      auditCodesViewed: async (c, o) =>
        log({ contract: c, type: 'codes_viewed', actor: o.actor, actorName: o.actorName, meta: { via: o.via, version: o.version, ...(o.meta || {}) } }),
    }),
    contractDocuments: documents,
    signers: () => ({
      issueSignToken: (o) => {
        w.signTokens.push(o);
        return { token: 'sign-token-72', expiresAt: new Date(w.now.getTime() + 72 * HOUR) };
      },
    }),
    stripeClient: () => {
      throw new Error('Stripe is not used in these tests');
    },
    logContractEvent: log,
    now: () => w.now,
  });
  Object.assign(contractSetup._deps, {
    AlarmContract: contractModel,
    ContractEvent: () => ({ find: () => chain([]), findOne: () => chain(null), updateOne: async () => ({ matchedCount: 0, modifiedCount: 0 }) }),
    PortalUser: userModel,
    getSetting: async () => w.setting,
    codes: () => ({
      codesFlags: async (c) => ({
        set: true,
        version: Number(c.alarm.codesVersion),
        updatedAt: NOW,
        hasPasscode: true,
        hasDuressPhrase: true,
        hasDuressPin: true,
        pins: [{ name: 'Jane Example', type: 'main' }],
        unreadable: false,
      }),
      replaceCodes: async (c, value, opts) => {
        w.replaced.push({ value, opts });
        const live = w.contracts[idOf(c)];
        live.alarm.codesVersion = Number(live.alarm.codesVersion) + 1;
        live.alarm.codesSource = opts.source;
        return { version: live.alarm.codesVersion, codeSheetWithdrawn: false };
      },
    }),
    emails,
    portalTokens: () => ({ upsertPortalUsersForContract: async () => [], inviteUrlFor: async () => 'https://portal.example.test/portal/set-password#t=invite' }),
    contractDocuments: documents,
    logContractEvent: log,
    now: () => w.now,
  });
  portalAuth._deps.isRevoked = async (jti) => w.revokedJtis.has(String(jti));
  portalAuth._deps.revoke = async (jti, expiresAt) => {
    w.revoked.push({ jti, expiresAt });
    w.revokedJtis.add(String(jti));
    return true;
  };
  // requirePortalAuth loads the account through the model itself.
  PortalUser.findById = async (id) => clone(w.users.find((u) => u._id === String(id)) || null);
  // bcrypt is slow on purpose; contractPortalTokens tests the real thing.
  portalTokens.verifyPassword = async (u, pw) => Boolean(u && u.passwordHash) && typeof pw === 'string' && u.passwordHash === hashOf(pw);
  portalTokens.hashPassword = async (pw) => hashOf(pw);

  w.restore = () => {
    Object.assign(portalRouter._deps, saved.portal);
    Object.assign(contractSetup._deps, saved.setup);
    Object.assign(portalAuth._deps, saved.auth);
    Object.assign(portalTokens, saved.tokens);
    if (saved.findByIdOwn) PortalUser.findById = saved.findById;
    else delete PortalUser.findById;
    h.resetRateLimits();
    h.resetWindows();
    contractSetup._resetThrottles();
  };
  return w;
}

async function inWorld(fn) {
  const w = world();
  try {
    return await fn(w);
  } finally {
    w.restore();
  }
}

// The server's own error lines for a case that is meant to fail.
async function quietly(fn) {
  const { error, warn } = console;
  console.error = () => {};
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    console.error = error;
    console.warn = warn;
  }
}

let server;
let base;
async function startServer() {
  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use('/api/portal', portalRouter);
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api/portal`;
}

const tokenFor = (user, scope = 'full') => portalAuth.signPortalToken(user, { scope });
const cookieOf = (r) => (/psid=([^;]*)/.exec(r.headers.get('set-cookie') || '') || [])[1] || '';

async function call(method, path, { body, token } = {}) {
  const headers = { 'user-agent': UA };
  if (token) headers.cookie = `${portalAuth.PORTAL_COOKIE}=${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const out = { status: res.status, headers: res.headers };
  if ((res.headers.get('content-type') || '').includes('application/json')) out.json = await res.json();
  else out.body = Buffer.from(await res.arrayBuffer());
  return out;
}

const revealContacts = (token, password) =>
  call('POST', `/contracts/${ID.mine}/setup/contacts/reveal`, { token, body: password === undefined ? {} : { password } });

// Every route this track added under /contracts/:id, with a body that passes
// its own validation (so a 403/404 comes from the wall, not the body).
const NEW_ROUTES = (id) => [
  ['GET', `/contracts/${id}/documents/proof_of_monitoring`],
  ['POST', `/contracts/${id}/documents/code_sheet`, { password: WRONG }],
  ['GET', `/contracts/${id}/activity`],
  ['POST', `/contracts/${id}/requests`, { type: 'question', message: 'When is the installation?' }],
  ['POST', `/contracts/${id}/cancel`, { effective: 'today', password: WRONG }],
  ['POST', `/contracts/${id}/sign-link`],
  ['GET', `/contracts/${id}/setup`],
  ['POST', `/contracts/${id}/setup/contacts/reveal`, { password: WRONG }],
  ['PUT', `/contracts/${id}/setup/contacts`, { consent: true, contacts: contactsIn() }],
  ['PUT', `/contracts/${id}/setup/codes`, { currentPassword: WRONG, codes: codesIn() }],
  ['POST', `/contracts/${id}/setup/reveal`, { password: WRONG }],
  ['PUT', `/contracts/${id}/setup/notes`, { notes: 'Cat inside' }],
  ['POST', `/contracts/${id}/setup/submit`, { consent: true }],
];

// ---------------------------------------------------------------------------

group('sessions');
t('start test server', startServer);

t('logout revokes that token until it would have expired; other sessions live on', () =>
  inWorld(async (w) => {
    const token = tokenFor(w.user());
    const other = tokenFor(w.user());
    assert.strictEqual((await call('GET', '/me', { token })).status, 200);
    const out = await call('POST', '/auth/logout', { token });
    assert.strictEqual(out.status, 200);
    assert.match(out.headers.get('set-cookie') || '', /psid=;/);
    const claims = portalAuth.verifyPortalToken(token);
    assert.deepStrictEqual(w.revoked.map((r) => r.jti), [claims.jti]);
    assert.strictEqual(w.revoked[0].expiresAt.getTime(), claims.exp * 1000);
    const after = await call('GET', '/me', { token });
    assert.strictEqual(after.status, 401);
    assert.deepStrictEqual(after.json, { error: 'invalid_token' });
    assert.match(after.headers.get('set-cookie') || '', /psid=;/, 'the dead cookie is cleared');
    assert.strictEqual((await call('GET', '/me', { token: other })).status, 200);
  }));

t('a failing revocation lookup refuses the session; tampered or disabled is invalid; an old token version has expired', () =>
  inWorld(async (w) => {
    const token = tokenFor(w.user());
    portalAuth._deps.isRevoked = async () => {
      throw new Error('database unavailable');
    };
    let r = await call('GET', '/me', { token });
    assert.deepStrictEqual([r.status, r.json.error], [401, 'invalid_token']);
    portalAuth._deps.isRevoked = async () => false;
    r = await call('GET', '/me', { token: `${token.slice(0, -4)}${token.endsWith('AAAA') ? 'BBBB' : 'AAAA'}` });
    assert.deepStrictEqual([r.status, r.json.error], [401, 'invalid_token']);
    w.user().disabled = true;
    r = await call('GET', '/me', { token });
    assert.deepStrictEqual([r.status, r.json.error], [401, 'invalid_token']);
    w.user().disabled = false;
    w.user().tokenVersion += 1; // a password change or "sign out of all devices" elsewhere
    r = await call('GET', '/me', { token });
    assert.deepStrictEqual([r.status, r.json.error], [401, 'session_expired']);
    assert.strictEqual((await call('GET', '/me', { token: tokenFor(w.user()) })).status, 200);
  }));

t('logout needs no valid session and stores nothing without a token id', () =>
  inWorld(async (w) => {
    assert.strictEqual((await call('POST', '/auth/logout')).status, 200);
    assert.strictEqual((await call('POST', '/auth/logout', { token: 'not-a-token' })).status, 200);
    assert.deepStrictEqual(w.revoked, []);
  }));

t('each session token has its own id; the cookie is Secure by COOKIE_SECURE, else by an https APP_URL', () => {
  const u = { _id: JANE, tokenVersion: 3 };
  const a = portalAuth.verifyPortalToken(tokenFor(u));
  const b = portalAuth.verifyPortalToken(tokenFor(u));
  assert.ok(a.jti && b.jti && a.jti !== b.jti);
  const secure = portalAuth.portalCookieSecure;
  assert.strictEqual(secure({ cookieSecureSet: true, cookieSecure: false, appUrl: 'https://portal.example.test' }), false);
  assert.strictEqual(secure({ cookieSecureSet: true, cookieSecure: true, appUrl: 'http://localhost:5173' }), true);
  assert.strictEqual(secure({ cookieSecureSet: false, appUrl: 'https://portal.example.test' }), true);
  assert.strictEqual(secure({ cookieSecureSet: false, appUrl: 'http://localhost:5173' }), false);
  assert.strictEqual(secure({ cookieSecureSet: false, appUrl: '' }), false);
});

t('login: only failures count (10 per email, then 429), successes never; next stays inside the portal', () =>
  inWorld(async (w) => {
    for (let i = 0; i < 12; i += 1) {
      const r = await call('POST', '/auth/login', { body: { email: 'jane@example.com', password: RIGHT } });
      assert.strictEqual(r.status, 200, `success ${i + 1}`);
    }
    const ok = await call('POST', '/auth/login', { body: { email: 'Jane@Example.com', password: RIGHT, next: `/setup?contract=${ID.mine}` } });
    assert.strictEqual(ok.json.next, `/portal/setup?contract=${ID.mine}`);
    const cookie = ok.headers.get('set-cookie') || '';
    for (const part of [/psid=[^;]+;/, /Path=\/api\/portal/, /HttpOnly/, /SameSite=Lax/]) assert.match(cookie, part);
    const away = await call('POST', '/auth/login', { body: { email: 'jane@example.com', password: RIGHT, next: 'https://evil.example/portal' } });
    assert.strictEqual(away.json.next, '/portal');
    for (let i = 0; i < 10; i += 1) {
      const r = await call('POST', '/auth/login', { body: { email: 'jane@example.com', password: WRONG } });
      assert.strictEqual(r.status, 401, `failure ${i + 1}`);
      assert.deepStrictEqual(r.json, { error: 'invalid_credentials', message: 'The email or password is incorrect.' });
    }
    const blocked = await call('POST', '/auth/login', { body: { email: 'jane@example.com', password: RIGHT } });
    assert.deepStrictEqual([blocked.status, blocked.json.error], [429, 'rate_limited']);
    assert.ok(new Date(w.user().lockedUntil).getTime() > Date.now(), 'the 10th failure also locked the account');
    // another address from the same IP is still answered
    assert.strictEqual((await call('POST', '/auth/login', { body: { email: 'sam@example.com', password: WRONG } })).status, 401);
  }));

group('password checks inside the portal (§4.3)');
t('a wrong password is 400 wrong_password (never 401) and counts in failedLogins; the right one clears the count', () =>
  inWorld(async (w) => {
    const token = tokenFor(w.user());
    let r = await revealContacts(token);
    assert.deepStrictEqual([r.status, r.json.error, r.json.field], [400, 'validation_failed', 'password']);
    assert.strictEqual(w.user().failedLogins, 0, 'an empty field is not a guess');
    r = await revealContacts(token, WRONG);
    assert.strictEqual(r.status, 400);
    assert.deepStrictEqual(r.json, { error: 'wrong_password', message: 'That password is not right', field: 'password' });
    assert.strictEqual(w.user().failedLogins, 1);
    assert.strictEqual((await revealContacts(token, RIGHT)).status, 200);
    assert.strictEqual(w.user().failedLogins, 0);
  }));

t('the 10th wrong password, logins included, locks the account for 15 minutes (423 account_locked)', () =>
  inWorld(async (w) => {
    // The real clock here: the login route reads Date.now() for the lock.
    w.now = new Date(Math.floor(Date.now() / 1000) * 1000);
    w.user().failedLogins = 9; // nine wrong logins earlier
    const token = tokenFor(w.user());
    let r = await revealContacts(token, WRONG);
    assert.strictEqual(r.status, 423);
    assert.deepStrictEqual(r.json, { error: 'account_locked', message: 'Too many wrong passwords. Please try again in 15 minutes.', retryAfter: 900 });
    assert.strictEqual(new Date(w.user().lockedUntil).getTime(), w.now.getTime() + 15 * MIN);
    assert.strictEqual(w.user().failedLogins, 0);
    r = await revealContacts(token, RIGHT);
    assert.deepStrictEqual([r.status, r.json.error, r.json.retryAfter], [423, 'account_locked', 900], 'even the right password waits');
    const login = await call('POST', '/auth/login', { body: { email: 'jane@example.com', password: RIGHT } });
    assert.deepStrictEqual([login.status, login.json.error], [401, 'invalid_credentials'], 'the login page refuses too, without saying why');
    w.now = new Date(w.now.getTime() + 15 * MIN + 1000);
    assert.strictEqual((await revealContacts(token, RIGHT)).status, 200);
  }));

t('per-user limit: 5 wrong passwords in 15 minutes, then even the right one is 429; right ones never count', () =>
  inWorld(async (w) => {
    const jane = tokenFor(w.user());
    for (let i = 0; i < 7; i += 1) assert.strictEqual((await revealContacts(jane, RIGHT)).status, 200, `right ${i + 1}`);
    for (let i = 0; i < 5; i += 1) assert.strictEqual((await revealContacts(jane, WRONG)).status, 400, `wrong ${i + 1}`);
    const r = await revealContacts(jane, RIGHT);
    assert.strictEqual(r.status, 429);
    assert.deepStrictEqual(r.json, { error: 'rate_limited', message: 'Too many attempts. Please wait a few minutes and try again.' });
    assert.strictEqual(w.user().failedLogins, 5, 'the refused attempt never reached the password check');
    // the other homeowner of the agreement, same address, is not held up
    assert.strictEqual((await revealContacts(tokenFor(w.user(SAM)), 'sam-password-123')).status, 200);
  }));

t('IP limit: 10 wrong passwords from one address, whatever the account, then 429 there', () =>
  inWorld(async (w) => {
    w.users.push(w.newPat());
    for (const id of [JANE, SAM]) {
      const token = tokenFor(w.user(id));
      for (let i = 0; i < 5; i += 1) assert.strictEqual((await revealContacts(token, WRONG)).status, 400);
    }
    const r = await revealContacts(tokenFor(w.user(PAT)), 'pat-password-123');
    assert.deepStrictEqual([r.status, r.json.error], [429, 'rate_limited']);
  }));

t('every password-checking route checks the same way and shares one budget', () =>
  inWorld(async (w) => {
    const token = tokenFor(w.user());
    const c = `/contracts/${ID.mine}`;
    for (const [m, p, body, field] of [
      ['POST', `${c}/setup/contacts/reveal`, { password: WRONG }, 'password'],
      ['POST', `${c}/setup/reveal`, { password: WRONG }, 'password'],
      ['PUT', `${c}/setup/codes`, { currentPassword: WRONG, codes: codesIn() }, 'currentPassword'],
      ['POST', `${c}/documents/code_sheet`, { password: WRONG }, 'password'],
      ['POST', `${c}/cancel`, { effective: 'today', password: WRONG }, 'password'],
    ]) {
      const r = await call(m, p, { token, body });
      assert.deepStrictEqual([r.status, r.json.error, r.json.field], [400, 'wrong_password', field], `${m} ${p}`);
    }
    assert.strictEqual(w.user().failedLogins, 5);
    const sixth = await call('POST', '/me/password', { token, body: { currentPassword: WRONG, newPassword: 'another-password-456' } });
    assert.deepStrictEqual([sixth.status, sixth.json.error], [429, 'rate_limited'], 'the sixth guess, on another route, is refused');
    assert.deepStrictEqual([w.cancels, w.codeReveals, w.sheets, w.replaced], [[], [], [], []], 'nothing ran behind a wrong password');
  }));

group('sign out of all devices, password change');
t('sign out of all devices: every session ends (tokenVersion + 1), the cookie is cleared, one notice to the account owner', () =>
  inWorld(async (w) => {
    const a = tokenFor(w.user());
    const b = tokenFor(w.user());
    const pay = tokenFor(w.user(), 'pay');
    const refused = await call('POST', '/auth/logout-all', { token: pay });
    assert.deepStrictEqual([refused.status, refused.json.error], [403, 'password_required']);
    assert.deepStrictEqual(w.userUpdates, []);
    const r = await call('POST', '/auth/logout-all', { token: a });
    assert.deepStrictEqual([r.status, r.json], [200, { ok: true }]);
    assert.match(r.headers.get('set-cookie') || '', /psid=;/);
    assert.deepStrictEqual(w.userUpdates, [{ filter: { _id: JANE }, update: { $inc: { tokenVersion: 1 } } }]);
    assert.strictEqual(w.user().tokenVersion, 4);
    for (const token of [a, b, pay]) {
      const after = await call('GET', '/me', { token });
      assert.deepStrictEqual([after.status, after.json.error], [401, 'session_expired']);
    }
    assert.strictEqual(w.emails.length, 1);
    const [mail] = w.emails;
    assert.deepStrictEqual([mail.kind, mail.to, mail.actor], ['security_notice', 'jane@example.com', 'homeowner']);
    assert.deepStrictEqual(mail.data, { what: 'sign_out_all', at: NOW, recipientName: 'Jane Example' });
    assert.ok([ID.mine, ID.sent, ID.canceled].includes(idOf(mail.contract)), 'logged against one of her own agreements');
  }));

t('password change: the current password first, then other sessions end and this browser gets a new cookie', () =>
  inWorld(async (w) => {
    const token = tokenFor(w.user());
    const other = tokenFor(w.user());
    const change = (body) => call('POST', '/me/password', { token, body });
    let r = await change({ currentPassword: WRONG, newPassword: 'a-brand-new-password-9' });
    assert.deepStrictEqual([r.status, r.json.error, r.json.field], [400, 'wrong_password', 'currentPassword']);
    r = await change({ currentPassword: RIGHT, newPassword: 'short' });
    assert.deepStrictEqual([r.status, r.json.error, r.json.field], [400, 'weak_password', 'newPassword']);
    r = await change({ currentPassword: RIGHT, newPassword: RIGHT });
    assert.deepStrictEqual([r.status, r.json.error, r.json.field], [400, 'validation_failed', 'newPassword']);
    Object.assign(w.user(), { tokenHash: 'pending-reset-hash', tokenPurpose: 'reset', tokenExpiresAt: new Date(NOW.getTime() + HOUR) });
    r = await change({ currentPassword: RIGHT, newPassword: 'a-brand-new-password-9' });
    assert.deepStrictEqual([r.status, r.json], [200, { ok: true }]);
    const u = w.user();
    assert.strictEqual(u.passwordHash, hashOf('a-brand-new-password-9'));
    assert.strictEqual(u.tokenVersion, 4);
    assert.deepStrictEqual([u.tokenHash, u.tokenPurpose, u.tokenExpiresAt], [null, null, null], 'a pending reset link cannot undo the change');
    assert.deepStrictEqual(u.passwordSetAt, NOW);
    const fresh = cookieOf(r);
    assert.strictEqual(portalAuth.verifyPortalToken(fresh).pv, 4);
    assert.strictEqual((await call('GET', '/me', { token: fresh })).status, 200);
    for (const old of [token, other]) assert.strictEqual((await call('GET', '/me', { token: old })).json.error, 'session_expired');
    const changed = w.events.filter((e) => e.type === 'password_changed');
    assert.deepStrictEqual(changed.map((e) => idOf(e.contract)).sort(), [ID.mine, ID.sent].sort(), 'current agreements only');
    assert.deepStrictEqual(w.emails.map((m) => [m.kind, m.to, m.data.what]), [['security_notice', 'jane@example.com', 'password']]);
  }));

t('password change: the new password may not be the email address or the part before the @ (same rule as the set-password link)', () =>
  inWorld(async (w) => {
    const token = tokenFor(w.user());
    const change = (newPassword) => call('POST', '/me/password', { token, body: { currentPassword: RIGHT, newPassword } });
    for (const pw of ['jane@example.com', 'jane@example.com-2026', 'Jane-Example-Home', 'my house jane 4821']) {
      const r = await change(pw);
      assert.deepStrictEqual(
        [r.status, r.json.error, r.json.field, r.json.message],
        [400, 'weak_password', 'newPassword', 'Choose a password that does not contain your email address'],
        pw
      );
    }
    assert.strictEqual(w.user().passwordHash, hashOf(RIGHT), 'unchanged');
    assert.strictEqual(w.user().tokenVersion, 3, 'no session ended');
    assert.deepStrictEqual([w.userUpdates, w.emails], [[], []]);
    // The rule is about this account only: another address in the password is fine.
    const r = await change('sam@example.com is my neighbour');
    assert.deepStrictEqual([r.status, r.json], [200, { ok: true }]);
  }));

t('password change: a sign-out-all that lands meanwhile wins (409, the old password stays)', () =>
  inWorld(async (w) => {
    const token = tokenFor(w.user());
    portalTokens.hashPassword = async (pw) => {
      w.user().tokenVersion += 1; // another device signs out everywhere while the hash is computed
      return hashOf(pw);
    };
    const r = await call('POST', '/me/password', { token, body: { currentPassword: RIGHT, newPassword: 'a-brand-new-password-9' } });
    assert.deepStrictEqual([r.status, r.json.error], [409, 'invalid_state']);
    assert.strictEqual(w.user().passwordHash, hashOf(RIGHT));
    assert.strictEqual(r.headers.get('set-cookie'), null, 'no new session');
    assert.deepStrictEqual(w.emails, []);
  }));

group('scope and ownership walls');
t('a pay-link session gets 403 password_required on every new route, before any lookup', () =>
  inWorld(async (w) => {
    const pay = tokenFor(w.user(), 'pay');
    const routes = [
      ['POST', '/auth/logout-all'],
      ['PATCH', '/me', { name: 'Jane Example' }],
      ['POST', '/me/password', { currentPassword: WRONG, newPassword: 'another-password-456' }],
      ...NEW_ROUTES(ID.mine),
    ];
    for (const [m, p, body] of routes) {
      const r = await call(m, p, { token: pay, body });
      assert.strictEqual(r.status, 403, `${m} ${p}`);
      assert.deepStrictEqual(r.json, { error: 'password_required', message: 'Create a password to open this part of your account' });
    }
    assert.deepStrictEqual([w.events, w.userUpdates, w.contractUpdates, w.emails, w.alerts], [[], [], [], [], []]);
    assert.strictEqual(w.user().failedLogins, 0);
    const me = await call('GET', '/me', { token: pay });
    assert.deepStrictEqual([me.status, me.json.scope, me.json.phone], [200, 'pay', ''], 'a pay session sees no phone');
    assert.strictEqual((await call('GET', '/me', { token: tokenFor(w.user()) })).json.phone, '416-555-0100');
  }));

t("another homeowner's agreement, or a malformed id, is 404 on every new route, before any password check", () =>
  inWorld(async (w) => {
    const token = tokenFor(w.user());
    for (const id of [ID.foreign, 'zzz', `${ID.mine}0`]) {
      for (const [m, p, body] of NEW_ROUTES(id)) {
        const r = await call(m, p, { token, body });
        assert.strictEqual(r.status, 404, `${m} ${p}`);
        assert.strictEqual(r.json.error, 'not_found');
      }
    }
    assert.strictEqual(w.user().failedLogins, 0, 'no password was checked');
    assert.deepStrictEqual([w.events, w.requests, w.contractUpdates, w.cancels, w.emails, w.alerts], [[], [], [], [], [], []]);
  }));

t('drafts, declined, voided and replaced unsigned agreements are 404 even when linked; a cancelled one stays readable', () =>
  inWorld(async (w) => {
    const token = tokenFor(w.user());
    for (const id of [ID.draft, ID.declined, ID.voided, ID.oldSent]) {
      for (const [m, p, body] of [['GET', `/contracts/${id}`], ...NEW_ROUTES(id)]) {
        const r = await call(m, p, { token, body });
        assert.strictEqual(r.status, 404, `${m} ${p}`);
      }
    }
    const me = await call('GET', '/me', { token });
    assert.deepStrictEqual(me.json.contracts.map((c) => c.id).sort(), [ID.mine, ID.sent, ID.canceled].sort());
    const cancelled = await call('GET', `/contracts/${ID.canceled}`, { token });
    assert.deepStrictEqual([cancelled.status, cancelled.json.status, cancelled.json.cancelService.available], [200, 'canceled', false]);
    assert.strictEqual((await call('GET', `/contracts/${ID.canceled}/activity`, { token })).status, 200);
  }));

t('the agreement view offers the on-demand documents, the cancel options and setup flags, never a value', () =>
  inWorld(async (w) => {
    const r = await call('GET', `/contracts/${ID.mine}`, { token: tokenFor(w.user()) });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.json.onDemand, {
      codeSheet: { available: true, reason: '', needsPassword: true, verbalOption: true },
      proofOfMonitoring: { available: true },
    });
    const cs = r.json.cancelService;
    assert.deepStrictEqual([cs.available, cs.options, cs.periodEndAt, cs.request], [true, ['period_end', 'today'], PERIOD_END.toISOString(), null]);
    const s = r.json.setup;
    assert.deepStrictEqual([s.status, s.contactsCount, s.codesSet, s.hasNotes, s.purged], ['submitted', 1, true, true, false]);
    const json = JSON.stringify(r.json);
    for (const secret of SECRETS) assert.ok(!json.includes(secret), `leaked ${secret}`);
  }));

t('the code sheet offers "leave out the spoken words" only when the sheet has keypad PINs', () =>
  inWorld(async (w) => {
    const verbalOption = (c, setting) => h.publicContract(c, { setting }).onDemand.codeSheet.verbalOption;
    const lot = w.contracts[ID.mine];
    const custom = { ...lot, clientType: 'custom' };
    const panels = { ...w.setting, alarm: { ...w.setting.alarm, programCustomPanels: true } };
    // A monitoring-only client has no keypad PINs: the spoken words are the sheet.
    assert.deepStrictEqual(
      [verbalOption(lot, w.setting), verbalOption(custom, w.setting), verbalOption(custom, panels)],
      [true, false, true]
    );
  }));

t('Update card only when this household alone uses the Stripe customer; another household, or a failed check, hides it', () =>
  inWorld(async (w) => {
    const env = require('../../config/env');
    const saved = env.stripe.configured;
    env.stripe.configured = true;
    try {
      const token = tokenFor(w.user());
      w.contracts[ID.mine].billing.customerId = 'cus_test_71';
      const asked = [];
      let answer = { others: [], inherited: false, otherBilling: false };
      portalRouter._deps.billing = () => ({
        customerShare: async (c) => {
          asked.push(idOf(c));
          if (answer instanceof Error) throw answer;
          return answer;
        },
      });
      const manageCard = async () => {
        const r = await call('GET', `/contracts/${ID.mine}`, { token });
        assert.strictEqual(r.status, 200);
        return r.json.actions.manageCard;
      };
      assert.strictEqual(await manageCard(), true, 'this household only');
      answer = { others: [{ _id: ID.foreign }], inherited: true, otherBilling: false };
      assert.strictEqual(await manageCard(), false, 'an older agreement of another household owns the customer');
      answer = { others: [{ _id: ID.foreign }], inherited: false, otherBilling: true };
      assert.strictEqual(await manageCard(), false, 'another household is billed on it');
      answer = new Error('database timeout');
      assert.strictEqual(await quietly(manageCard), false, 'a failed check hides the button, the page still loads');
      assert.deepStrictEqual(asked, [ID.mine, ID.mine, ID.mine, ID.mine]);
      // No customer, or no Stripe: no button and nothing to look up.
      answer = { others: [], inherited: false, otherBilling: false };
      env.stripe.configured = false;
      assert.strictEqual(await manageCard(), false);
      env.stripe.configured = true;
      w.contracts[ID.mine].billing.customerId = '';
      assert.strictEqual(await manageCard(), false);
      assert.strictEqual(asked.length, 4);
      // The pure view: cardShared turns the button off.
      const c = { ...w.contracts[ID.mine], billing: { ...w.contracts[ID.mine].billing, customerId: 'cus_test_71' } };
      assert.deepStrictEqual(
        [h.publicContract(c, { setting: w.setting }).actions.manageCard, h.publicContract(c, { setting: w.setting, cardShared: true }).actions.manageCard],
        [true, false]
      );
    } finally {
      env.stripe.configured = saved;
    }
  }));

group('monitoring setup in the portal (§4.3)');
t('after submission the page is masked; the password opens a 10-minute window for this session only', () =>
  inWorld(async (w) => {
    const token = tokenFor(w.user());
    const setupPath = `/contracts/${ID.mine}/setup`;
    let r = await call('GET', setupPath, { token });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual([r.json.status, r.json.masked, r.json.notes, r.json.hasNotes, r.json.editableUntil], ['submitted', true, null, true, null]);
    assert.deepStrictEqual(r.json.contacts, [{ name: 'Alex Example', relationship: 'Neighbour', phone: '••• ••• 0142', email: 'a•••@…', hasKeys: true }]);
    for (const s of ['416-555-0142', 'alex@example.com', 'Dog in the yard', 'blue harbour', '7351']) {
      assert.ok(!JSON.stringify(r.json).includes(s), `the masked page shows ${s}`);
    }
    assert.deepStrictEqual(w.events, [], 'a masked read is not a contacts view');
    r = await call('PUT', `${setupPath}/contacts`, { token, body: { consent: true, contacts: contactsIn() } });
    assert.deepStrictEqual(r.json, { error: 'reauth_required', message: 'Enter your password to change your contacts', field: 'password' });
    assert.strictEqual(r.status, 403);
    r = await call('PUT', `${setupPath}/notes`, { token, body: { notes: 'Cat inside' } });
    assert.deepStrictEqual([r.status, r.json.error], [403, 'reauth_required']);
    assert.deepStrictEqual(w.contractUpdates, []);

    r = await call('POST', `${setupPath}/contacts/reveal`, { token, body: { password: RIGHT } });
    const until = new Date(NOW.getTime() + 10 * MIN).toISOString();
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.json, { contacts: contactsIn(), notes: 'Dog in the yard', editableUntil: until });
    const revealed = w.events.find((e) => e.type === 'contacts_viewed');
    assert.deepStrictEqual([revealed.actor, revealed.actorName], ['homeowner', 'jane@example.com']);
    assert.deepStrictEqual(revealed.meta, { via: 'portal_reveal', reveal: true, contacts: 1, ip: revealed.meta.ip, userAgent: UA });
    assert.match(revealed.meta.ip, /^(::ffff:)?127\.0\.0\.1$/);

    // the same session now reads and edits in full; the read is logged once per 15 minutes
    r = await call('GET', setupPath, { token });
    assert.deepStrictEqual([r.json.masked, r.json.notes, r.json.editableUntil, r.json.contacts[0].phone], [false, 'Dog in the yard', until, '416-555-0142']);
    await call('GET', setupPath, { token });
    const reads = w.events.filter((e) => e.type === 'contacts_viewed' && e.meta.via === 'portal');
    assert.strictEqual(reads.length, 1);
    assert.deepStrictEqual(reads[0].meta, { via: 'portal', contacts: 1, ip: reads[0].meta.ip, userAgent: UA });

    // another session of the same account is still masked
    const other = tokenFor(w.user());
    assert.strictEqual((await call('GET', setupPath, { token: other })).json.masked, true);
    assert.strictEqual((await call('PUT', `${setupPath}/notes`, { token: other, body: { notes: 'Cat inside' } })).status, 403);

    const two = [...contactsIn(), { name: 'Robin Example', relationship: 'Friend', phone: '(416) 555-0177', email: '', hasKeys: false }];
    r = await call('PUT', `${setupPath}/contacts`, { token, body: { consent: true, contacts: two } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.deepStrictEqual([r.json.saved, r.json.replaced, r.json.masked, r.json.contactsCount, r.json.status], ['contacts', true, false, 2, 'submitted']);
    assert.strictEqual(w.contracts[ID.mine].alarm.callList.length, 2);
    assert.strictEqual(w.contracts[ID.mine].alarm.setup.pendingSync, true, 'the monitoring centre must hear about it');
    // every portal account of the agreement is told (no values); staff get one minimal alert
    assert.deepStrictEqual(w.emails.map((m) => [m.kind, m.to, m.data.what]), [
      ['security_notice', 'jane@example.com', 'contacts'],
      ['security_notice', 'sam@example.com', 'contacts'],
    ]);
    assert.deepStrictEqual(w.alerts.map((a) => [a.alertKind, a.minimal]), [['setup_changed', true]]);

    // ten minutes later the window has closed
    w.now = new Date(NOW.getTime() + 10 * MIN + 1000);
    r = await call('PUT', `${setupPath}/contacts`, { token, body: { consent: true, contacts: two } });
    assert.deepStrictEqual([r.status, r.json.error], [403, 'reauth_required']);
    assert.strictEqual((await call('GET', setupPath, { token })).json.masked, true);
    // no value reached an event, an email or an alert
    const outbound = JSON.stringify([
      w.events.map(({ contract: _c, ...e }) => e),
      w.emails.map(({ contract: _c, ...m }) => m),
      w.alerts.map(({ contract: _c, ...a }) => a),
    ]);
    for (const s of [...SECRETS, '416-555-0177', 'Robin Example']) assert.ok(!outbound.includes(s), `leaked ${s}`);
  }));

t('changing codes that exist asks for the current password; the reveal shows the values once, audited', () =>
  inWorld(async (w) => {
    const token = tokenFor(w.user());
    const codesPath = `/contracts/${ID.mine}/setup/codes`;
    let r = await call('PUT', codesPath, { token, body: { codes: codesIn() } });
    assert.deepStrictEqual([r.status, r.json.error, r.json.field], [400, 'validation_failed', 'currentPassword']);
    r = await call('PUT', codesPath, { token, body: { currentPassword: WRONG, codes: codesIn() } });
    assert.deepStrictEqual([r.status, r.json.error, r.json.field], [400, 'wrong_password', 'currentPassword']);
    assert.deepStrictEqual(w.replaced, []);
    r = await call('PUT', codesPath, { token, body: { currentPassword: RIGHT, codes: codesIn() } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.deepStrictEqual([r.json.saved, r.json.version, r.json.replaced], ['codes', 2, true]);
    assert.strictEqual(w.replaced[0].opts.source, 'homeowner');
    assert.ok(!JSON.stringify(r.json).includes('blue harbour'), 'the save answers flags, never values');
    assert.deepStrictEqual(w.emails.map((m) => [m.kind, m.to, m.data.what]), [
      ['security_notice', 'jane@example.com', 'codes'],
      ['security_notice', 'sam@example.com', 'codes'],
    ]);

    r = await call('POST', `/contracts/${ID.mine}/setup/reveal`, { token, body: { password: RIGHT } });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.json, { codes: codesIn(), version: 2, hideAfterSeconds: 60 });
    assert.deepStrictEqual(w.codeReveals, [{ actor: 'homeowner', actorName: 'jane@example.com', audit: false }]);
    const audit = w.events.find((e) => e.type === 'codes_viewed');
    assert.deepStrictEqual(
      [audit.actor, audit.actorName, audit.meta.via, audit.meta.version, audit.meta.reveal, audit.meta.userAgent],
      ['homeowner', 'jane@example.com', 'portal', 2, true, UA]
    );
    assert.ok(audit.meta.ip);

    // no codes: nothing to reveal (refused before the password); a first choice needs no password
    w.contracts[ID.mine].alarm.codesVersion = 0;
    r = await call('POST', `/contracts/${ID.mine}/setup/reveal`, { token, body: { password: WRONG } });
    assert.deepStrictEqual([r.status, r.json.error, r.json.message], [409, 'invalid_state', 'No codes are saved for this agreement']);
    assert.strictEqual(w.user().failedLogins, 0, 'refused before the password');
    r = await call('PUT', codesPath, { token, body: { codes: codesIn() } });
    assert.deepStrictEqual([r.status, r.json.version, r.json.replaced], [200, 1, false]);
    assert.strictEqual(w.emails.length, 2, 'first codes are no security notice');
  }));

t('3 reveals in 24 hours (contacts, codes or code sheet) alert staff, minimal; again at 6; older ones drop out', () =>
  inWorld(async (w) => {
    const token = tokenFor(w.user());
    const c = `/contracts/${ID.mine}`;
    const contacts = () => call('POST', `${c}/setup/contacts/reveal`, { token, body: { password: RIGHT } });
    const codes = () => call('POST', `${c}/setup/reveal`, { token, body: { password: RIGHT } });
    const sheet = () => call('POST', `${c}/documents/code_sheet`, { token, body: { password: RIGHT } });
    for (const step of [contacts, codes]) assert.strictEqual((await step()).status, 200);
    assert.deepStrictEqual(w.alerts, []);
    assert.strictEqual((await sheet()).status, 200);
    assert.strictEqual(w.alerts.length, 1);
    const [first] = w.alerts;
    assert.deepStrictEqual([first.alertKind, first.minimal, first.title], [
      'setup_reveals',
      true,
      'GA-2026-00071: codes or contacts were revealed 3 times in the portal in 24 hours',
    ]);
    for (const step of [contacts, codes]) await step();
    assert.strictEqual(w.alerts.length, 1, 'not on every reveal');
    await contacts();
    assert.strictEqual(w.alerts.length, 2);
    assert.match(w.alerts[1].title, /revealed 6 times/);
    // a page read is not a reveal, and yesterday's reveals drop out
    await call('GET', `${c}/setup`, { token });
    w.now = new Date(NOW.getTime() + 25 * HOUR);
    for (const step of [contacts, codes]) await step();
    assert.strictEqual(w.alerts.length, 2);
  }));

t('a closed setup answers its own invalid_state; an unsubmitted one needs no window but does need consent', () =>
  inWorld(async (w) => {
    const token = tokenFor(w.user());
    let r = await call('PUT', `/contracts/${ID.canceled}/setup/contacts`, { token, body: { consent: true, contacts: contactsIn() } });
    assert.deepStrictEqual([r.status, r.json.error], [409, 'invalid_state']);
    w.contracts[ID.mine].alarm.setup.status = 'in_progress';
    r = await call('PUT', `/contracts/${ID.mine}/setup/notes`, { token, body: { notes: 'Cat inside' } });
    assert.deepStrictEqual([r.status, r.json.saved, r.json.notes, r.json.masked], [200, 'notes', 'Cat inside', false]);
    r = await call('PUT', `/contracts/${ID.mine}/setup/contacts`, { token, body: { contacts: contactsIn() } });
    assert.deepStrictEqual([r.status, r.json.error, r.json.field], [400, 'consent_required', 'consent']);
  }));

group('messages, cancel, activity (§3.5, §5.2)');
t('a message: validated, written to the history, counted, staff alerted without the text, the sender confirmed', () =>
  inWorld(async (w) => {
    const token = tokenFor(w.user());
    const path = `/contracts/${ID.mine}/requests`;
    for (const [body, field] of [
      [{ type: 'complaint', message: 'Hello' }, 'type'],
      [{ type: 'question', message: '   ' }, 'message'],
      [{ type: 'question', message: 'x'.repeat(2001) }, 'message'],
    ]) {
      const r = await call('POST', path, { token, body });
      assert.deepStrictEqual([r.status, r.json.error, r.json.field], [400, 'validation_failed', field], JSON.stringify(body).slice(0, 60));
    }
    const text = 'Please put my system on test on Friday; the side gate code is 4410.';
    const r = await call('POST', path, { token, body: { type: 'system_test', message: `  ${text}\r\n` } });
    assert.strictEqual(r.status, 201);
    const ev = w.requests[0];
    assert.deepStrictEqual(r.json, { ok: true, request: { id: ev._id, type: 'system_test', label: 'Put my system on test', at: NOW.toISOString() } });
    assert.deepStrictEqual(
      [ev.contract, ev.lot, ev.project, ev.type, ev.actor, ev.actorName, ev.message],
      [ID.mine, 'l1', 'p1', 'portal_request', 'homeowner', 'jane@example.com', text]
    );
    assert.deepStrictEqual(ev.meta, {
      requestType: 'system_test',
      requestLabel: 'Put my system on test',
      handledAt: null,
      handledBy: '',
      via: 'portal',
      ip: ev.meta.ip,
      userAgent: UA,
    });
    assert.deepStrictEqual(w.contractUpdates.map((u) => u.update), [{ $inc: { 'portal.openRequests': 1 }, $set: { 'portal.lastRequestAt': NOW } }]);
    assert.strictEqual(w.contracts[ID.mine].portal.openRequests, 1);
    assert.deepStrictEqual(w.alerts.map((a) => [a.alertKind, a.minimal, a.title, a.lines]), [
      ['portal_request', true, 'GA-2026-00071: a message from the client in the portal (Put my system on test)', ['Open the contract to read the message.']],
    ]);
    assert.deepStrictEqual(w.emails.map((m) => [m.kind, m.to, m.data]), [
      ['request_received', 'jane@example.com', { requestType: 'system_test', requestLabel: 'Put my system on test', requestedAt: NOW }],
    ]);
    const outbound = JSON.stringify([w.alerts.map(({ contract: _c, ...a }) => a), w.emails.map(({ contract: _c, ...m }) => m)]);
    assert.ok(!outbound.includes('4410') && !outbound.includes('Friday'), 'the text stays in the history');
  }));

t('messages: 5 per agreement per 24 hours, then 429 rate_limited; a day later they are accepted again', () =>
  inWorld(async (w) => {
    const token = tokenFor(w.user());
    const send = () => call('POST', `/contracts/${ID.mine}/requests`, { token, body: { type: 'question', message: 'When is the installation?' } });
    for (let i = 0; i < 5; i += 1) assert.strictEqual((await send()).status, 201, `message ${i + 1}`);
    const r = await send();
    assert.strictEqual(r.status, 429);
    assert.deepStrictEqual(r.json, { error: 'rate_limited', message: 'You have sent the most messages we accept in a day. Please call us if it is urgent.' });
    assert.strictEqual(w.requests.length, 5);
    w.now = new Date(NOW.getTime() + 24 * HOUR + MIN);
    assert.strictEqual((await send()).status, 201);
  }));

t('a message that cannot be saved is a 500 request_failed: nothing counted, no alert, no confirmation', () =>
  inWorld(async (w) => {
    w.failCreate = true;
    const r = await quietly(() =>
      call('POST', `/contracts/${ID.mine}/requests`, { token: tokenFor(w.user()), body: { type: 'question', message: 'Hello' } })
    );
    assert.deepStrictEqual([r.status, r.json], [500, { error: 'request_failed', message: 'Your message could not be saved. Please try again, or call us.' }]);
    assert.deepStrictEqual([w.contractUpdates, w.alerts, w.emails], [[], [], []]);
  }));

t('cancel: when, then the password, then billing schedules it; every portal user emailed once, staff alerted once', () =>
  inWorld(async (w) => {
    const token = tokenFor(w.user());
    const path = `/contracts/${ID.mine}/cancel`;
    let r = await call('POST', path, { token, body: { effective: 'tomorrow', password: RIGHT } });
    assert.deepStrictEqual([r.status, r.json.error, r.json.field], [400, 'validation_failed', 'effective']);
    r = await call('POST', path, { token, body: { effective: 'period_end', password: WRONG } });
    assert.deepStrictEqual([r.status, r.json.error], [400, 'wrong_password']);
    assert.deepStrictEqual(w.cancels, []);
    r = await call('POST', path, { token, body: { effective: 'period_end', password: RIGHT } });
    assert.strictEqual(r.status, 200);
    // The answer and the email carry the terms billing recorded (R1-04, R6-06).
    assert.deepStrictEqual(r.json, {
      ok: true,
      alreadyRequested: false,
      cancelRequest: { requestedAt: NOW.toISOString(), effectiveAt: PERIOD_END.toISOString(), effective: 'period_end' },
      refundRule: 'none',
      refundCents: 0,
      refundText: 'Nothing is refunded',
      openCents: 0,
      chargeText: 'You are not charged again.',
      monitored: true,
      status: 'active',
    });
    assert.deepStrictEqual(w.cancels, [{ id: ID.mine, effective: 'period_end', requestedAt: NOW, by: 'jane@example.com' }]);
    assert.deepStrictEqual(w.emails.map((m) => [m.kind, m.to, m.data]), [
      ['cancel_requested', 'jane@example.com,sam@example.com', { requestedAt: NOW, effectiveAt: PERIOD_END, effective: 'period_end', refundRule: 'none', refundCents: 0, openCents: 0 }],
    ]);
    assert.deepStrictEqual(w.alerts.map((a) => [a.alertKind, a.minimal, a.title]), [
      ['cancel_requested', true, 'GA-2026-00071: the client cancelled from the portal, effective at the end of the paid period (2026-07-01)'],
    ]);
    // asking again (the other homeowner, another choice) returns the open request; nothing is sent twice
    r = await call('POST', path, { token: tokenFor(w.user(SAM)), body: { effective: 'today', password: 'sam-password-123' } });
    assert.deepStrictEqual([r.status, r.json.alreadyRequested, r.json.cancelRequest.effective], [200, true, 'period_end']);
    assert.deepStrictEqual([w.emails.length, w.alerts.length], [1, 1]);
  }));

t('activity: homeowner-safe types only, as text the server writes (no messages, names or emails)', () =>
  inWorld(async (w) => {
    const at = (m) => new Date(NOW.getTime() - m * MIN);
    w.activity = [
      { type: 'portal_request', createdAt: at(1), message: 'The side gate code is 4410', actorName: 'jane@example.com', meta: { requestType: 'system_test', ip: '203.0.113.9' } },
      { type: 'portal_request_handled', createdAt: at(2), actorName: 'office@example.com', meta: { requestType: 'question', handledBy: 'Office Example' } },
      { type: 'refund_issued', createdAt: at(3), meta: { cents: 3728 } },
      { type: 'setup_submitted', createdAt: at(4), meta: { by: 'staff' } },
      { type: 'payment_succeeded', createdAt: at(5), meta: {} },
      { type: 'codes_viewed', createdAt: at(6), meta: { via: 'portal' } },
    ];
    const r = await call('GET', `/contracts/${ID.mine}/activity`, { token: tokenFor(w.user()) });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.json.events.map((e) => [e.type, e.text]), [
      ['portal_request', 'Message sent: Put my system on test'],
      ['portal_request_handled', 'Your message was answered (Question)'],
      ['refund_issued', 'Refund issued: $37.28'],
      ['setup_submitted', 'Contacts and codes entered by our team'],
      ['payment_succeeded', 'Payment received'],
    ]);
    for (const e of r.json.events) assert.deepStrictEqual(Object.keys(e).sort(), ['at', 'text', 'type']);
    const [q] = w.activityQueries;
    assert.strictEqual(q.contract, ID.mine);
    assert.ok(!q.type.$in.includes('codes_viewed') && !q.type.$in.includes('contacts_viewed'), 'audit lines stay staff-side');
    const json = JSON.stringify(r.json);
    for (const s of ['4410', 'jane@example.com', 'office@example.com', 'Office Example', '203.0.113.9']) assert.ok(!json.includes(s), `leaked ${s}`);
  }));

group('documents, sign-link, profile (§5.1, §5.2)');
t('code sheet: the password every time, generated and never stored, logged with IP and browser; verbal=0 leaves out the words', () =>
  inWorld(async (w) => {
    const token = tokenFor(w.user());
    const path = `/contracts/${ID.mine}/documents/code_sheet`;
    let r = await call('POST', path, { token, body: {} });
    assert.deepStrictEqual([r.status, r.json.error, r.json.field], [400, 'validation_failed', 'password']);
    r = await call('POST', path, { token, body: { password: RIGHT } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.headers.get('content-type'), 'application/pdf');
    assert.strictEqual(r.headers.get('content-disposition'), 'attachment; filename="GA-2026-00071-code-sheet.pdf"');
    assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');
    assert.strictEqual(r.body.toString(), '%PDF-1.4 code sheet');
    assert.strictEqual((await call('POST', path, { token, body: { password: RIGHT, verbal: false } })).status, 200);
    assert.strictEqual((await call('POST', `${path}?verbal=0`, { token, body: { password: RIGHT } })).status, 200);
    const by = { actor: 'homeowner', actorName: 'jane@example.com', log: false };
    assert.deepStrictEqual(w.sheets.map(({ meta: _m, ...o }) => o), [{ ...by, verbal: true }, { ...by, verbal: false }, { ...by, verbal: false }]);
    // W1: the render gets where the request came from, for its codes_viewed.
    assert.deepStrictEqual(w.sheets.map((o) => [o.meta.userAgent, Boolean(o.meta.ip)]), [[UA, true], [UA, true], [UA, true]]);
    const generated = w.events.filter((e) => e.type === 'document_generated');
    assert.deepStrictEqual(generated.map((e) => ({ ...e.meta, ip: Boolean(e.meta.ip) })), [
      { kind: 'code_sheet', stored: false, via: 'portal', ip: true, userAgent: UA },
      { kind: 'code_sheet', stored: false, via: 'portal', verbal: false, ip: true, userAgent: UA },
      { kind: 'code_sheet', stored: false, via: 'portal', verbal: false, ip: true, userAgent: UA },
    ]);
    assert.match(generated[1].message, /without the spoken words/);
    // codes made by staff: only when Settings put the sheet in the portal; refused before the password
    w.contracts[ID.mine].alarm.codesSource = 'generated';
    r = await call('POST', path, { token, body: { password: WRONG } });
    assert.deepStrictEqual([r.status, r.json.error, r.json.message], [409, 'invalid_state', 'Ask us for your code sheet']);
    assert.strictEqual(w.user().failedLogins, 0);
    w.setting.alarm.codeSheetInPortal = true;
    assert.strictEqual((await call('POST', path, { token, body: { password: RIGHT } })).status, 200);
  }));

t('proof of monitoring: generated on demand for an active agreement whose monitoring started', () =>
  inWorld(async (w) => {
    const token = tokenFor(w.user());
    let r = await call('GET', `/contracts/${ID.mine}/documents/proof_of_monitoring`, { token });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.headers.get('content-disposition'), 'attachment; filename="GA-2026-00071-proof-of-monitoring.pdf"');
    assert.strictEqual(r.body.toString(), '%PDF-1.4 proof');
    assert.deepStrictEqual(w.proofs.map(({ meta: _m, ...o }) => o), [{ actor: 'homeowner', actorName: 'jane@example.com' }]);
    assert.deepStrictEqual([w.proofs[0].meta.userAgent, Boolean(w.proofs[0].meta.ip)], [UA, true], 'W1: the letter is logged with the IP and browser');
    r = await call('GET', `/contracts/${ID.canceled}/documents/proof_of_monitoring`, { token });
    assert.deepStrictEqual([r.status, r.json.error], [409, 'invalid_state']);
    w.contracts[ID.mine].monitoringStartedAt = null;
    r = await call('GET', `/contracts/${ID.mine}/documents/proof_of_monitoring`, { token });
    assert.deepStrictEqual([r.status, r.json.message], [409, 'Your proof of monitoring letter is available once monitoring is live']);
    assert.strictEqual(w.proofs.length, 1);
  }));

// W1: the real render (contractDocuments) behind the portal routes, with only
// the templates and the codes box stubbed. The reveal is audited by the real
// codes.auditCodesViewed, so these are the events staff read.
t('activity (W9): a custom client reads "System connected", older events included; a builder lot still reads "System installed"', () => {
  const at = new Date('2026-12-16T15:00:00Z');
  const ev = { type: 'installed', createdAt: at, meta: { installedBy: 'Sam Example' } };
  assert.deepStrictEqual(h.activityItem(ev), { at, type: 'installed', text: 'System installed' });
  assert.strictEqual(h.activityItem(ev, { custom: true }).text, 'System connected');
  assert.strictEqual(h.activityItem({ ...ev, meta: { connected: true } }).text, 'System connected', 'the server marked it');
  assert.ok(!JSON.stringify(h.activityItem(ev, { custom: true })).includes('Sam Example'), 'staff names never reach the portal');
});

t('W1: a code sheet opened by the homeowner records the IP and browser in codes_viewed; the proof letter logs them too; no code value in any event', () =>
  inWorld(async (w) => {
    const docs = require('../contracts/contractDocuments');
    const codesLib = require('../contracts/codes');
    const saved = { docs: { ...docs._deps }, codes: { ...codesLib._deps } };
    try {
      const log = async (ev) => {
        w.events.push({ ...ev, at: w.now });
        return ev;
      };
      Object.assign(codesLib._deps, { AlarmContract: () => ({ updateOne: async () => ({ matchedCount: 1, modifiedCount: 1 }) }), logContractEvent: log, now: () => w.now });
      Object.assign(docs._deps, {
        getSetting: async () => w.setting,
        codes: () => ({ revealCodes: async (id) => ({ ...codesIn(), version: Number(w.contracts[String(id)].alarm.codesVersion) }), auditCodesViewed: codesLib.auditCodesViewed }),
        templates: () => ({ renderDocument: async (key) => Buffer.from(`%PDF-1.4 ${key}`) }),
        logo: async () => null,
        logContractEvent: log,
        now: () => w.now,
      });
      portalRouter._deps.contractDocuments = () => docs;
      const token = tokenFor(w.user());
      for (const body of [{ password: RIGHT }, { password: RIGHT, verbal: false }]) {
        const before = w.events.length;
        const r = await call('POST', `/contracts/${ID.mine}/documents/code_sheet`, { token, body });
        assert.strictEqual(r.status, 200, JSON.stringify(r.json));
        assert.strictEqual(r.body.toString(), '%PDF-1.4 code_sheet');
        const mine = w.events.slice(before);
        const viewed = mine.filter((e) => e.type === 'codes_viewed');
        assert.strictEqual(viewed.length, 1, 'one codes_viewed per sheet');
        assert.deepStrictEqual([viewed[0].actor, viewed[0].actorName, viewed[0].meta.via, viewed[0].meta.version], ['homeowner', 'jane@example.com', 'code_sheet', 1]);
        assert.deepStrictEqual([viewed[0].meta.userAgent, Boolean(viewed[0].meta.ip)], [UA, true], 'codes_viewed carries the IP and browser');
        const generated = mine.filter((e) => e.type === 'document_generated');
        assert.deepStrictEqual(generated.map((e) => [e.meta.kind, e.meta.stored, e.meta.via, e.meta.userAgent, Boolean(e.meta.ip)]), [['code_sheet', false, 'portal', UA, true]]);
      }
      const before = w.events.length;
      const proof = await call('GET', `/contracts/${ID.mine}/documents/proof_of_monitoring`, { token });
      assert.strictEqual(proof.status, 200);
      const letter = w.events.slice(before).filter((e) => e.type === 'document_generated');
      assert.deepStrictEqual(letter.map((e) => [e.meta.kind, e.meta.stored, e.meta.userAgent, Boolean(e.meta.ip)]), [['proof_of_monitoring', false, UA, true]]);
      const outbound = JSON.stringify(w.events.map(({ contract: _c, ...e }) => e));
      for (const s of SECRETS) assert.ok(!outbound.includes(s), `leaked ${s}`);
    } finally {
      Object.assign(docs._deps, saved.docs);
      Object.assign(codesLib._deps, saved.codes);
    }
  }));

t('sign-link: a fresh personal link only for a signer of a current agreement the app delivers', () =>
  inWorld(async (w) => {
    const token = tokenFor(w.user());
    const path = (id) => `/contracts/${id}/sign-link`;
    let r = await call('POST', path(ID.sent), { token });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.json, {
      delivery: 'app',
      signed: false,
      url: 'https://portal.example.test/portal/sign#t=sign-token-72',
      expiresAt: new Date(NOW.getTime() + 72 * HOUR).toISOString(),
    });
    assert.deepStrictEqual(w.signTokens, [{ contractId: ID.sent, recipientId: '1', envelopeId: 'env-test-72', version: 2 }]);
    r = await call('POST', path(ID.mine), { token });
    assert.deepStrictEqual([r.status, r.json.message], [409, 'This agreement is not waiting for a signature']);
    const sent = w.contracts[ID.sent];
    sent.purchasers[0].signedAt = NOW;
    assert.deepStrictEqual((await call('POST', path(ID.sent), { token })).json, { delivery: 'app', signed: true, url: null });
    sent.purchasers = sent.purchasers.slice(1);
    r = await call('POST', path(ID.sent), { token });
    assert.deepStrictEqual([r.status, r.json.message], [409, 'You are not a signer of this agreement']);
    sent.envelope.delivery = 'docusign';
    r = await call('POST', path(ID.sent), { token });
    assert.deepStrictEqual(r.json, { delivery: 'docusign', signed: false, url: null, message: 'DocuSign emailed your signing link. Check your inbox and spam folder.' });
    assert.strictEqual(w.signTokens.length, 1);
  }));

t('profile: name and phone; a new phone reaches the running agreements (pending sync, staff alert); a notice to the owner', () =>
  inWorld(async (w) => {
    const token = tokenFor(w.user());
    for (const [body, field, message] of [
      [{}, 'name', 'Send a name or a phone number'],
      [{ name: '   ' }, 'name', 'Enter your name'],
      [{ phone: '12' }, 'phone', 'Enter a 10-digit phone number'],
      [{ phone: 4165550100 }, 'phone', null],
    ]) {
      const r = await call('PATCH', '/me', { token, body });
      assert.deepStrictEqual([r.status, r.json.error, r.json.field], [400, 'validation_failed', field], JSON.stringify(body));
      if (message) assert.strictEqual(r.json.message, message);
    }
    let r = await call('PATCH', '/me', { token, body: { name: 'Jane Example', phone: '416-555-0100' } });
    assert.deepStrictEqual(r.json, { ok: true, changed: [], email: 'jane@example.com', name: 'Jane Example', phone: '416-555-0100' });
    assert.deepStrictEqual([w.userUpdates, w.events, w.emails], [[], [], []]);

    r = await call('PATCH', '/me', { token, body: { phone: '(416) 555-0142' } });
    assert.deepStrictEqual(r.json, { ok: true, changed: ['phone'], email: 'jane@example.com', name: 'Jane Example', phone: '(416) 555-0142' });
    assert.deepStrictEqual(w.userUpdates, [{ filter: { _id: JANE }, update: { $set: { phone: '(416) 555-0142' } } }]);
    assert.deepStrictEqual(w.contractUpdates, [
      {
        filter: { _id: { $in: [ID.mine] }, 'purchasers.email': 'jane@example.com' },
        update: { $set: { 'purchasers.$[p].phone': '(416) 555-0142', 'alarm.setup.pendingSync': true } },
        opts: { arrayFilters: [{ 'p.email': 'jane@example.com' }] },
      },
    ]);
    assert.deepStrictEqual(w.events.map((e) => [e.type, idOf(e.contract), e.meta]), [['profile_updated', ID.mine, { fields: ['phone'], purchaserPhoneUpdated: true }]]);
    assert.deepStrictEqual(w.alerts.map((a) => [a.alertKind, a.minimal, idOf(a.contract)]), [['profile_updated', true, ID.mine]]);
    assert.deepStrictEqual(w.emails.map((m) => [m.kind, m.to, m.data.what, m.data.recipientName]), [['security_notice', 'jane@example.com', 'profile', 'Jane Example']]);

    r = await call('PATCH', '/me', { token, body: { name: '  Jane   Q. Example ' } });
    assert.deepStrictEqual([r.json.changed, r.json.name], [['name'], 'Jane Q. Example']);
    assert.strictEqual(w.contractUpdates.length, 1, 'a name change touches no agreement');
    assert.strictEqual(w.alerts.length, 1, 'staff only hear about phone changes');
    assert.deepStrictEqual(w.events[1].meta, { fields: ['name'], purchaserPhoneUpdated: false });
    assert.strictEqual(w.emails[1].data.recipientName, 'Jane Q. Example');
  }));

group('next paths');
t('safeNext keeps only plain portal paths', () => {
  const n = h.safeNext;
  assert.strictEqual(n(`/setup?contract=${ID.mine}`), `/portal/setup?contract=${ID.mine}`);
  assert.strictEqual(n('/portal/setup'), '/portal/setup');
  assert.strictEqual(n('/portal'), '/portal');
  assert.strictEqual(n('/'), '/portal');
  assert.strictEqual(n('/portal?contract=abc'), '/portal?contract=abc');
  assert.strictEqual(n('/?contract=abc'), '/portal?contract=abc');
  for (const bad of [
    '',
    'setup',
    '//evil.example/x',
    '/portal//evil.example',
    'https://evil.example/portal',
    'javascript:alert(1)',
    '/../admin',
    '/portal/../api/settings',
    '/%2e%2e/admin',
    '/portal/%2E%2e/admin',
    '/setup#t=x',
    '/a b',
    '\\\\evil.example',
    null,
    undefined,
    42,
    { toString: () => '//x' },
  ]) {
    assert.strictEqual(n(bad), '', String(bad));
  }
});

t('stop test server', () => new Promise((r) => server.close(r)));

group('staff Activity: stored contract emails (R2-02)');
t('a contract email stored with a token in any form is scrubbed on the way out; other messages are served as stored', async () => {
  const MessageLog = require('../../models/MessageLog');
  const LotEvent = require('../../models/LotEvent');
  const jwtTok = 'eyJhbGciOiJIUzI1NiJ9.eyJjaWQiOiI2NGMwIiwicmlkIjoiMSJ9.c2lnbmF0dXJlLWFjdGl2aXR5';
  const rows = [
    { _id: 'm1', type: 'email', direction: 'out', to: 'jane@example.com', subject: `Sign ${jwtTok}`, body: `<a href="https://x/portal/sign#t&#x3D;${jwtTok}">Sign</a>`, sendGroup: 'contract:64c0:sign_request', createdAt: NOW },
    { _id: 'm2', type: 'email', direction: 'out', to: 'pat@example.com', subject: 'Visit', body: 'https://x/book?t=keep-this-value', sendGroup: '', createdAt: NOW },
  ];
  const q = (v) => {
    const p = Promise.resolve(v);
    const c = { populate: () => c, sort: () => c, limit: () => c, lean: () => p, then: (a, b) => p.then(a, b) };
    return c;
  };
  const saved = { mf: MessageLog.find, mc: MessageLog.countDocuments, ef: LotEvent.find, ec: LotEvent.countDocuments };
  MessageLog.find = () => q(structuredClone(rows));
  MessageLog.countDocuments = async () => rows.length;
  LotEvent.find = () => q([]);
  LotEvent.countDocuments = async () => 0;
  let srv = null;
  try {
    const app = express();
    app.use((req, res, next) => {
      req.user = { id: 'u-1', username: 'sam', role: 'admin', modules: { appointments: 'manager', monitoring: 'manager' } };
      next();
    });
    app.use('/api/activity', require('../../routes/activity'));
    srv = http.createServer(app);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/api/activity?kind=messages`);
    const json = await res.json();
    assert.strictEqual(res.status, 200);
    const [contractMsg, other] = json.items;
    assert.ok(!JSON.stringify(json).includes(jwtTok), 'no token in the page');
    assert.strictEqual(contractMsg.body, '<a href="https://x/portal/sign#t&#x3D;redacted">Sign</a>');
    assert.strictEqual(contractMsg.subject, 'Sign redacted');
    assert.strictEqual(other.body, 'https://x/book?t=keep-this-value');
  } finally {
    Object.assign(MessageLog, { find: saved.mf, countDocuments: saved.mc });
    Object.assign(LotEvent, { find: saved.ef, countDocuments: saved.ec });
    if (srv) await new Promise((r) => srv.close(r));
  }
});

module.exports = done();
