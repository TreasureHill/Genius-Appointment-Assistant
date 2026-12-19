/**
 * Settings split by module (docs/users-modules-design.md §2, §4.4, §4.5):
 * GET /api/settings sections per module access, the manager guard on every
 * write / test endpoint (403 for the wrong module or level), the removed
 * provider switch, and the two test endpoints sending through their own
 * provider only. The router runs over HTTP with stubbed models (no DB) behind
 * a fake session that sets req.user the way middleware/auth does; the access
 * rules and the guard are the real ones (services/access.accessFor,
 * middleware/auth.requireModule). No network: fake SMTP / Resend transports.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { t, group, done } = require('./contractHarness')(__filename);
const env = require('../../config/env');
const mailer = require('../mailer');
const resend = require('../resend');
const auth = require('../../middleware/auth');
const settingsRouter = require('../../routes/settings');
const Setting = require('../../models/Setting');
const BrandAsset = require('../../models/BrandAsset');
const AlarmContract = require('../../models/AlarmContract');

// ---- fixtures ---------------------------------------------------------------------

// req.user as middleware/auth builds it (§4.2): `modules` is the effective
// access, so an admin is manager on both.
function sessionUser(key, role, appointments, monitoring) {
  const admin = role === 'admin';
  return {
    id: `u-${key}`,
    sub: `u-${key}`,
    username: key.toLowerCase(),
    name: key,
    role,
    admin,
    modules: admin ? { appointments: 'manager', monitoring: 'manager' } : { appointments, monitoring },
    mustChangePassword: false,
  };
}
const USERS = {
  admin: sessionUser('admin', 'admin', 'none', 'none'),
  apptManager: sessionUser('apptManager', 'member', 'manager', 'none'),
  apptStaff: sessionUser('apptStaff', 'member', 'staff', 'none'),
  monManager: sessionUser('monManager', 'member', 'none', 'manager'),
  monStaff: sessionUser('monStaff', 'member', 'none', 'staff'),
  bothStaff: sessionUser('bothStaff', 'member', 'staff', 'staff'),
  nobody: sessionUser('nobody', 'member', 'none', 'none'),
};

// §2 restated independently of routes/settings.js: which module's manager
// owns each write / test endpoint.
const EXPECTED_OWNER = [
  [/^\/email-importance$/, 'appointments'],
  [/^\/email-from$/, 'appointments'],
  [/^\/owner$/, 'appointments'],
  [/^\/schedule$/, 'appointments'],
  [/^\/pause$/, 'appointments'],
  [/^\/reminders\/pause$/, 'appointments'],
  [/^\/test\/smtp$/, 'appointments'],
  [/^\/test\/twilio$/, 'appointments'],
  [/^\/test\/calendly$/, 'appointments'],
  [/^\/calendly\/sync$/, 'appointments'],
  [/^\/aria(\/|$)/, 'appointments'],
  [/^\/alarm(\/|$)/, 'monitoring'],
  [/^\/test\/resend$/, 'monitoring'],
  [/^\/test\/stripe$/, 'monitoring'],
  [/^\/test\/docusign$/, 'monitoring'],
];
const ownerOf = (path) => (EXPECTED_OWNER.find(([re]) => re.test(path)) || [])[1] || null;
const other = (module) => (module === 'appointments' ? 'monitoring' : 'appointments');
const managerKey = { appointments: 'apptManager', monitoring: 'monManager' };
const staffKey = { appointments: 'apptStaff', monitoring: 'monStaff' };

// Every (method, path) the router serves.
const ROUTES = settingsRouter.stack
  .filter((layer) => layer.route)
  .flatMap((layer) => Object.keys(layer.route.methods).filter((m) => m !== '_all').map((m) => [m.toUpperCase(), layer.route.path]));

const APPOINTMENT_KEYS = ['owner', 'smtp', 'twilio', 'calendly', 'aria', 'senderPaused', 'remindersPaused', 'emailHighImportance', 'defaults'];
const MONITORING_KEYS = ['resend', 'stripe', 'docusign', 'alarm'];
const FULL_SCHEDULE_KEYS = ['timezone', 'timezoneSource', 'window', 'emailPerLot', 'reminderIntervalDays', 'maxReminders', 'pacing', 'sendWindows', 'defaultEmailTemplate', 'defaultSmsTemplate'];

// ---- stubbed models + server ----------------------------------------------------------

const state = { doc: null };
const savedStatics = {
  getSingleton: Setting.getSingleton,
  findOne: Setting.findOne,
  assetFindOne: BrandAsset.findOne,
  distinct: AlarmContract.distinct,
  exists: AlarmContract.exists,
};
const savedEnv = { smtp: { ...env.smtp }, resend: { ...env.resend }, twilio: { ...env.twilio } };
const savedMailerDeps = { ...mailer._deps };
const savedResendRequest = resend._deps.request;
const savedRouterDeps = { ...settingsRouter._deps };

function freshDoc() {
  const doc = new Setting({});
  doc.alarm.brand.companyName = 'Acme Security';
  doc.save = async () => doc; // never touches Mongo
  return doc;
}
function restoreEnv() {
  Object.assign(env.smtp, savedEnv.smtp);
  Object.assign(env.resend, savedEnv.resend);
  Object.assign(env.twilio, savedEnv.twilio);
}
// Nothing configured: no test can reach a real provider.
function noProviders() {
  Object.assign(env.smtp, { host: '', from: '', user: '', pass: '', configured: false });
  Object.assign(env.resend, { apiKey: '', from: '', configured: false });
  Object.assign(env.twilio, { sid: '', token: '', from: '', configured: false });
}

// Fake transports that record whether the mailer reached for them at all.
function fakeProviders() {
  const rec = { smtpAsked: 0, smtpSent: [], smtpVerified: 0, resendRequests: [] };
  mailer._deps.smtpTransport = () => {
    rec.smtpAsked += 1;
    return {
      sendMail: async (m) => {
        rec.smtpSent.push(m);
        return { messageId: '<smtp-test@treasurehill.test>' };
      },
      verify: async () => {
        rec.smtpVerified += 1;
        return true;
      },
    };
  };
  mailer._deps.getSetting = async () => state.doc;
  resend._deps.request = async (opts) => {
    rec.resendRequests.push(opts);
    if (opts.method === 'GET') return { status: 200, data: { data: [{ name: 'apex.test', status: 'verified' }] } };
    return { status: 200, data: { id: 'em_test_resend' } };
  };
  return rec;
}

let server = null;
function request(method, path, { as, json } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (as) headers['x-test-user'] = as;
    let body = null;
    if (json !== undefined) {
      body = Buffer.from(JSON.stringify(json));
      headers['content-type'] = 'application/json';
      headers['content-length'] = body.length;
    }
    const req = http.request({ port: server.address().port, path: `/api/settings${path}`, method, headers }, (res) => {
      let data = '';
      res.on('data', (d) => (data += d));
      res.on('end', () => {
        let parsed = data;
        try {
          parsed = JSON.parse(data);
        } catch {
          // not JSON (Express' own 404 page)
        }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
const quiet = async (fn) => {
  const { log, warn } = console;
  console.log = () => {};
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    console.warn = warn;
  }
};

t('setup: stubbed models, the settings router behind a fake session (req.user from x-test-user)', async () => {
  state.doc = freshDoc();
  Setting.getSingleton = async () => state.doc;
  Setting.findOne = () => ({ select: () => ({ lean: async () => state.doc.toObject() }) });
  BrandAsset.findOne = () => ({ select: () => ({ lean: async () => null }) });
  AlarmContract.distinct = async () => [];
  AlarmContract.exists = async () => null;
  noProviders();
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const key = req.headers['x-test-user'];
    if (key) req.user = USERS[key];
    next();
  });
  app.use('/api/settings', settingsRouter);
  server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  assert.strictEqual(typeof auth.requireModule, 'function', 'the real guard is installed');
  const has = (method, path) => ROUTES.some(([m, p]) => m === method && p === path);
  for (const [m, p] of [['GET', '/'], ['PATCH', '/alarm'], ['POST', '/alarm/brand/logo'], ['POST', '/test/resend'], ['POST', '/test/smtp'], ['GET', '/aria/event-types']]) {
    assert.ok(has(m, p), `${m} ${p} is served`);
  }
  assert.ok(!has('PATCH', '/email-provider'), 'the provider switch is gone');
});

group('GET /api/settings: sections per module');
t('admin sees both modules, every section, and an email entry per module', async () => {
  const r = await request('GET', '', { as: 'admin' });
  assert.strictEqual(r.status, 200);
  for (const k of [...APPOINTMENT_KEYS, ...MONITORING_KEYS, 'timezone', 'schedule', 'email']) assert.ok(k in r.body, `admin has ${k}`);
  assert.deepStrictEqual(Object.keys(r.body.schedule).sort(), [...FULL_SCHEDULE_KEYS].sort());
  assert.deepStrictEqual(Object.keys(r.body.email), ['appointments', 'monitoring']);
  assert.deepStrictEqual(Object.keys(r.body.email.appointments).sort(), ['configured', 'from', 'fromName', 'health', 'provider']);
  assert.deepStrictEqual(Object.keys(r.body.email.monitoring).sort(), ['configured', 'from', 'fromName', 'health', 'provider']);
  assert.strictEqual(r.body.email.appointments.provider, 'smtp');
  assert.strictEqual(r.body.email.monitoring.provider, 'resend');
  assert.strictEqual(r.body.email.appointments.fromName, 'Mariyam Amir - Treasure Hill');
  assert.strictEqual(r.body.email.monitoring.fromName, 'Acme Security', 'Alarm Monitoring never borrows the appointments sender name');
  assert.strictEqual(r.body.timezone, r.body.schedule.timezone);
  assert.strictEqual(r.body.alarm.brand.companyName, 'Acme Security');
});
t('Genius Appointments staff: the appointments sections only, no alarm / stripe / docusign / resend', async () => {
  for (const as of ['apptStaff', 'apptManager']) {
    const r = await request('GET', '', { as });
    assert.strictEqual(r.status, 200);
    for (const k of APPOINTMENT_KEYS) assert.ok(k in r.body, `${as} has ${k}`);
    for (const k of MONITORING_KEYS) assert.ok(!(k in r.body), `${as} must not see ${k}`);
    assert.deepStrictEqual(Object.keys(r.body.schedule).sort(), [...FULL_SCHEDULE_KEYS].sort());
    assert.deepStrictEqual(Object.keys(r.body.email), ['appointments']);
  }
});
t('Alarm Monitoring staff: the monitoring sections, and of the schedule only its timezone', async () => {
  for (const as of ['monStaff', 'monManager']) {
    const r = await request('GET', '', { as });
    assert.strictEqual(r.status, 200);
    for (const k of MONITORING_KEYS) assert.ok(k in r.body, `${as} has ${k}`);
    for (const k of APPOINTMENT_KEYS) assert.ok(!(k in r.body), `${as} must not see ${k}`);
    assert.deepStrictEqual(Object.keys(r.body.schedule).sort(), ['timezone', 'timezoneSource']);
    assert.ok(r.body.timezone && r.body.schedule.timezone === r.body.timezone, 'dates still format in the schedule zone');
    assert.deepStrictEqual(Object.keys(r.body.email), ['monitoring']);
    assert.strictEqual(r.body.resend.fromName, 'Acme Security');
  }
});
t('a user with no module access gets the timezone and nothing else', async () => {
  const r = await request('GET', '', { as: 'nobody' });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(Object.keys(r.body).sort(), ['email', 'schedule', 'timezone']);
  assert.deepStrictEqual(r.body.email, {});
  assert.deepStrictEqual(Object.keys(r.body.schedule).sort(), ['timezone', 'timezoneSource']);
});
t('both modules as staff: both sets of sections (reading needs staff, not manager)', async () => {
  const r = await request('GET', '', { as: 'bothStaff' });
  for (const k of [...APPOINTMENT_KEYS, ...MONITORING_KEYS]) assert.ok(k in r.body, `bothStaff has ${k}`);
  assert.deepStrictEqual(Object.keys(r.body.email), ['appointments', 'monitoring']);
});
t('no secret from .env is ever echoed, whoever asks', async () => {
  const secrets = { smtpPass: 'smtp-pass-SECRET-1', resendKey: 're_SECRET_resend_key_2', twilioToken: 'twilio-SECRET-token-3' };
  try {
    Object.assign(env.smtp, { host: 'smtp.treasurehill.test', from: 'mariyama@treasurehill.test', user: 'mariyama', pass: secrets.smtpPass, configured: true });
    Object.assign(env.resend, { apiKey: secrets.resendKey, from: 'no-reply@apex.test', configured: true });
    Object.assign(env.twilio, { sid: 'AC1', token: secrets.twilioToken, from: '+15550000000', configured: true });
    for (const as of Object.keys(USERS)) {
      const body = JSON.stringify((await request('GET', '', { as })).body);
      for (const v of Object.values(secrets)) assert.ok(!body.includes(v), `${as}: a secret leaked`);
    }
  } finally {
    noProviders();
  }
});
t('RESEND_FROM blank with SMTP_FROM set (env.resend.from built the old way, SMTP_FROM standing in): no monitoring user sees the appointments mailbox or name; Test Resend is 503', async () => {
  const mailbox = 'Mariyam Amir - Treasure Hill <mariyama@treasurehill.test>';
  const savedProcessEnv = { RESEND_FROM: process.env.RESEND_FROM, SMTP_FROM: process.env.SMTP_FROM };
  const rec = fakeProviders();
  try {
    delete process.env.RESEND_FROM;
    process.env.SMTP_FROM = mailbox;
    Object.assign(env.smtp, { host: 'smtp.treasurehill.test', from: mailbox, configured: true });
    // What config/env.js built from that .env with a RESEND_API_KEY before the
    // modules were split (it now reads RESEND_FROM only; see contractResend).
    Object.assign(env.resend, { apiKey: 're_test_key', from: mailbox, configured: true });
    for (const as of ['monStaff', 'monManager']) {
      const r = await request('GET', '', { as });
      assert.strictEqual(r.status, 200);
      const m = r.body.email.monitoring;
      assert.deepStrictEqual([m.provider, m.configured, m.from, m.fromName], ['resend', false, '', 'Acme Security'], as);
      assert.deepStrictEqual([r.body.resend.configured, r.body.resend.from, r.body.resend.fromName, r.body.resend.fromDisplay], [false, '', 'Acme Security', ''], as);
      assert.ok(!/mariyam/i.test(JSON.stringify(r.body)), `${as}: neither the appointments mailbox nor its sender name`);
    }
    const admin = await request('GET', '', { as: 'admin' });
    assert.strictEqual(admin.body.email.appointments.from, mailbox, 'the SMTP card still shows its own mailbox');
    assert.deepStrictEqual([admin.body.email.monitoring.configured, admin.body.email.monitoring.from], [false, '']);
    const test = await request('POST', '/test/resend', { as: 'monManager', json: { to: 'ops@apex.test' } });
    assert.strictEqual(test.status, 503);
    assert.deepStrictEqual(test.body, { ok: false, message: mailer.NOT_CONFIGURED.monitoring, provider: 'resend', error: 'not_configured' });
    assert.deepStrictEqual([rec.resendRequests.length, rec.smtpAsked], [0, 0], 'no domain check of the SMTP mailbox, and never SMTP');
  } finally {
    for (const [k, v] of Object.entries(savedProcessEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    noProviders();
    Object.assign(mailer._deps, savedMailerDeps);
    resend._deps.request = savedResendRequest;
  }
});

t('alarm.alertEmail: where internal alerts go; the Genius Appointments owner fallback is named but masked', async () => {
  const saved = { owner: state.doc.owner.email, inbox: state.doc.alarm.contractsCcEmail };
  try {
    state.doc.owner.email = 'genius.owner@treasurehill.test';
    state.doc.alarm.contractsCcEmail = '';
    for (const as of ['monStaff', 'monManager', 'admin']) {
      const r = await request('GET', '', { as });
      assert.deepStrictEqual(r.body.alarm.alertEmail, { source: 'owner', address: 'g***@treasurehill.test' }, as);
      if (as !== 'admin') assert.ok(!JSON.stringify(r.body).includes('genius.owner@'), `${as} never gets the appointments owner address`);
    }
    // Setting the contracts inbox (a monitoring manager's PATCH /alarm) takes the alerts back.
    const patched = await quiet(() => request('PATCH', '/alarm', { as: 'monManager', json: { contractsCcEmail: 'Ops@Apex.Test' } }));
    assert.strictEqual(patched.status, 200);
    assert.deepStrictEqual(patched.body.alertEmail, { source: 'contracts_inbox', address: 'ops@apex.test' });
    assert.deepStrictEqual((await request('GET', '', { as: 'monStaff' })).body.alarm.alertEmail, { source: 'contracts_inbox', address: 'ops@apex.test' });
    state.doc.alarm.contractsCcEmail = '';
    state.doc.owner.email = '';
    assert.deepStrictEqual((await request('GET', '', { as: 'monStaff' })).body.alarm.alertEmail, { source: 'none', address: '' });
  } finally {
    state.doc.owner.email = saved.owner;
    state.doc.alarm.contractsCcEmail = saved.inbox;
  }
});

group('every write / test endpoint is a module manager’s (§2)');
t('the guard table matches §2 and covers every route but GET /', () => {
  const owners = {};
  for (const [method, path] of ROUTES) {
    if (method === 'GET' && path === '/') continue;
    const module = ownerOf(path);
    assert.ok(module, `${method} ${path} is not in the §2 table: guard it (routes/settings.js MANAGER_PATHS) and add it here`);
    owners[module] = (owners[module] || 0) + 1;
  }
  assert.strictEqual(owners.appointments + owners.monitoring, ROUTES.length - 1, JSON.stringify(owners));
  assert.ok(owners.appointments > 0 && owners.monitoring > 0, JSON.stringify(owners));
  for (const [module, paths] of Object.entries(settingsRouter.MANAGER_PATHS)) {
    for (const p of paths) assert.strictEqual(ownerOf(p), module, `MANAGER_PATHS ${p} → ${module}`);
  }
});
t('403 forbidden for no access, for the other module’s manager and for the same module’s staff — on every endpoint', async () => {
  let checked = 0;
  for (const [method, path] of ROUTES) {
    if (method === 'GET' && path === '/') continue;
    const module = ownerOf(path);
    for (const as of ['nobody', managerKey[other(module)], staffKey[module], 'bothStaff']) {
      const r = await request(method, path, { as, json: method === 'GET' ? undefined : {} });
      assert.strictEqual(r.status, 403, `${as} → ${method} ${path} answered ${r.status}`);
      assert.strictEqual(r.body.error, 'forbidden', `${as} → ${method} ${path}`);
      checked += 1;
    }
  }
  assert.strictEqual(checked, 4 * (ROUTES.length - 1), 'four refusals for every route but GET /');
});
t('no session at all → 401 before anything runs', async () => {
  for (const [method, path] of [['PATCH', '/alarm'], ['POST', '/test/smtp'], ['PATCH', '/schedule'], ['POST', '/alarm/brand/logo']]) {
    const r = await request(method, path, { json: {} });
    assert.strictEqual(r.status, 401, `${method} ${path}`);
  }
});
t('the module’s manager (and an admin) get through', async () => {
  for (const as of ['apptManager', 'admin']) {
    assert.strictEqual((await request('POST', '/email-importance', { as, json: { enabled: true } })).status, 200, as);
    assert.strictEqual((await request('PATCH', '/owner', { as, json: { name: 'Mariyam' } })).status, 200, as);
    assert.strictEqual((await request('PATCH', '/email-from', { as, json: { name: 'Mariyam Amir - Treasure Hill' } })).status, 200, as);
    assert.strictEqual((await request('POST', '/pause', { as, json: { paused: false } })).status, 200, as);
    assert.strictEqual((await request('POST', '/reminders/pause', { as, json: { paused: false } })).status, 200, as);
    const smtp = await request('POST', '/test/smtp', { as, json: {} });
    assert.strictEqual(smtp.status, 400, `${as}: past the guard, SMTP not configured`);
    assert.strictEqual(smtp.body.message, mailer.NOT_CONFIGURED.appointments);
  }
  for (const as of ['monManager', 'admin']) {
    assert.strictEqual((await quiet(() => request('POST', '/alarm/reminders', { as, json: { enabled: true } }))).status, 200, as);
    assert.strictEqual((await quiet(() => request('PATCH', '/alarm', { as, json: { requireClosedLot: true } }))).status, 200, as);
    const r = await request('POST', '/test/resend', { as, json: {} });
    assert.strictEqual(r.status, 503, `${as}: past the guard, Resend not configured`);
    assert.strictEqual(r.body.error, 'not_configured');
    assert.strictEqual((await request('POST', '/test/stripe', { as, json: {} })).status, 200, as);
  }
});
t('PATCH /email-provider is gone (404), even for an admin', async () => {
  for (const as of ['admin', 'monManager', 'apptManager']) {
    const r = await request('PATCH', '/email-provider', { as, json: { provider: 'smtp' } });
    assert.strictEqual(r.status, 404, as);
  }
  assert.strictEqual(state.doc.email.provider, 'auto', 'the deprecated field is never written');
});

group('test endpoints use their own module’s provider only');
t('POST /test/resend with SMTP configured and Resend not: 503 not_configured, the §4.5 sentence, SMTP never touched', async () => {
  const rec = fakeProviders();
  try {
    Object.assign(env.smtp, { host: 'smtp.treasurehill.test', from: 'mariyama@treasurehill.test', configured: true });
    const r = await request('POST', '/test/resend', { as: 'monManager', json: { to: 'ops@apex.test' } });
    assert.strictEqual(r.status, 503);
    assert.deepStrictEqual(r.body, { ok: false, message: mailer.NOT_CONFIGURED.monitoring, provider: 'resend', error: 'not_configured' });
    assert.deepStrictEqual([rec.smtpAsked, rec.smtpSent.length, rec.resendRequests.length], [0, 0, 0]);
    assert.strictEqual(state.doc.resendHealth.ok, false);
    assert.strictEqual(state.doc.resendHealth.message, mailer.NOT_CONFIGURED.monitoring);
  } finally {
    noProviders();
    Object.assign(mailer._deps, savedMailerDeps);
    resend._deps.request = savedResendRequest;
  }
});
t('POST /test/resend with both configured: checked and sent through Resend, SMTP never touched', async () => {
  const rec = fakeProviders();
  try {
    Object.assign(env.smtp, { host: 'smtp.treasurehill.test', from: 'mariyama@treasurehill.test', configured: true });
    Object.assign(env.resend, { apiKey: 're_test_key', from: 'no-reply@apex.test', configured: true });
    const r = await request('POST', '/test/resend', { as: 'monManager', json: { to: 'ops@apex.test' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual([r.body.ok, r.body.provider, r.body.messageId], [true, 'resend', 'em_test_resend']);
    assert.deepStrictEqual(rec.resendRequests.map((q) => `${q.method} ${q.url}`), ['GET https://api.resend.com/domains', 'POST https://api.resend.com/emails']);
    assert.strictEqual(rec.resendRequests[1].data.from, 'Acme Security <no-reply@apex.test>');
    assert.deepStrictEqual(rec.resendRequests[1].data.to, ['ops@apex.test']);
    assert.deepStrictEqual([rec.smtpAsked, rec.smtpSent.length], [0, 0]);
    assert.strictEqual(state.doc.resendHealth.ok, true);
  } finally {
    noProviders();
    Object.assign(mailer._deps, savedMailerDeps);
    resend._deps.request = savedResendRequest;
  }
});
t('POST /test/smtp with Resend configured and SMTP not: 400 with the SMTP sentence, Resend never touched', async () => {
  const rec = fakeProviders();
  try {
    Object.assign(env.resend, { apiKey: 're_test_key', from: 'no-reply@apex.test', configured: true });
    const r = await request('POST', '/test/smtp', { as: 'apptManager', json: { to: 'mariyama@treasurehill.test' } });
    assert.strictEqual(r.status, 400);
    assert.deepStrictEqual(r.body, { ok: false, message: mailer.NOT_CONFIGURED.appointments, provider: 'smtp' });
    assert.deepStrictEqual([rec.resendRequests.length, rec.smtpAsked], [0, 0]);
    assert.strictEqual(state.doc.smtpHealth.message, mailer.NOT_CONFIGURED.appointments);
  } finally {
    noProviders();
    Object.assign(mailer._deps, savedMailerDeps);
    resend._deps.request = savedResendRequest;
  }
});
t('POST /test/smtp with both configured: verified and sent through SMTP as before (sender name, importance), Resend never touched', async () => {
  const rec = fakeProviders();
  try {
    Object.assign(env.smtp, { host: 'smtp.treasurehill.test', from: 'mariyama@treasurehill.test', configured: true });
    Object.assign(env.resend, { apiKey: 're_test_key', from: 'no-reply@apex.test', configured: true });
    state.doc.emailHighImportance = true;
    state.doc.emailFromName = 'Mariyam Amir - Treasure Hill';
    const r = await request('POST', '/test/smtp', { as: 'apptManager', json: { to: 'mariyama@treasurehill.test' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body, { ok: true, message: 'SMTP connection OK', messageId: '<smtp-test@treasurehill.test>' });
    assert.strictEqual(rec.smtpVerified, 1);
    assert.strictEqual(rec.smtpSent.length, 1);
    const m = rec.smtpSent[0];
    assert.deepStrictEqual(m.from, { name: 'Mariyam Amir - Treasure Hill', address: 'mariyama@treasurehill.test' });
    assert.strictEqual(m.subject, 'Genius test email');
    assert.strictEqual(m.priority, 'high');
    assert.strictEqual(rec.resendRequests.length, 0);
    assert.strictEqual(state.doc.smtpHealth.ok, true);
  } finally {
    state.doc.emailHighImportance = false;
    noProviders();
    Object.assign(mailer._deps, savedMailerDeps);
    resend._deps.request = savedResendRequest;
  }
});

group('Alarm Monitoring email hours (alarm.sendWindows): read by monitoring users, changed by its manager');

// The contract restated: the shape and defaults of schedule.sendWindows.
const WEEK = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const DEFAULT_HOURS = {
  monday: { enabled: true, start: '09:00', end: '21:00' },
  tuesday: { enabled: true, start: '09:00', end: '21:00' },
  wednesday: { enabled: true, start: '09:00', end: '21:00' },
  thursday: { enabled: true, start: '09:00', end: '21:00' },
  friday: { enabled: true, start: '09:00', end: '21:00' },
  saturday: { enabled: true, start: '10:00', end: '18:00' },
  sunday: { enabled: false, start: '10:00', end: '18:00' },
};
// Stored by a monitoring manager earlier: unlike the defaults and unlike the
// appointment send windows (07:15 / 16:45 appear nowhere else in the answer).
const MON_HOURS = {
  monday: { enabled: true, start: '07:15', end: '16:45' },
  tuesday: { enabled: true, start: '07:15', end: '16:45' },
  wednesday: { enabled: true, start: '07:15', end: '16:45' },
  thursday: { enabled: true, start: '07:15', end: '16:45' },
  friday: { enabled: true, start: '07:15', end: '15:30' },
  saturday: { enabled: false, start: '10:00', end: '14:00' },
  sunday: { enabled: false, start: '10:00', end: '18:00' },
};
const APPT_HOURS = { ...DEFAULT_HOURS, monday: { enabled: true, start: '11:00', end: '13:00' }, sunday: { enabled: true, start: '12:00', end: '20:00' } };
const clone = (v) => JSON.parse(JSON.stringify(v));
// `base` with some days / fields changed.
function week(changes = {}, base = MON_HOURS) {
  const out = clone(base);
  for (const [day, fields] of Object.entries(changes)) out[day] = { ...out[day], ...fields };
  return out;
}
const storedHours = () => clone(state.doc.toObject().alarm.sendWindows);
const storedAppointmentHours = () => clone(state.doc.toObject().schedule.sendWindows);
const HOURS_MSG = {
  shape: 'Send the email hours as an object of days (monday to sunday)',
  order: 'End must be after start',
  allOff: 'Turn on at least one day for Alarm Monitoring emails',
  day: (key) => `"${key}" is not a day of the week (monday to sunday)`,
  dayShape: (Day) => `${Day} must be an object with enabled, start and end`,
  enabled: (Day) => `${Day} on / off must be true or false`,
  time: (Day, field) => `${Day} ${field} must be a 24-hour time from 00:00 to 23:59 (HH:MM)`,
};

// Runs fn against a singleton holding `alarm` / `schedule` hours whose saves
// are counted; the shared doc is put back afterwards.
async function withHours(fn, { alarm = MON_HOURS, schedule = APPT_HOURS } = {}) {
  const shared = state.doc;
  const doc = freshDoc();
  doc.alarm.sendWindows = clone(alarm);
  doc.schedule.sendWindows = clone(schedule);
  const saves = { count: 0 };
  doc.save = async () => {
    saves.count += 1;
    return doc;
  };
  state.doc = doc;
  try {
    return await fn({ doc, saves });
  } finally {
    state.doc = shared;
  }
}

t('the schema: alarm.sendWindows has exactly the shape and defaults of schedule.sendWindows (Mon–Fri 09:00–21:00, Sat 10:00–18:00, Sun off)', () => {
  const fresh = new Setting({}).toObject();
  assert.deepStrictEqual(clone(fresh.alarm.sendWindows), DEFAULT_HOURS);
  assert.deepStrictEqual(clone(fresh.schedule.sendWindows), DEFAULT_HOURS);
  const shape = (prefix) =>
    Object.entries(Setting.schema.paths)
      .filter(([p]) => p.startsWith(prefix))
      .map(([p, type]) => [p.slice(prefix.length), type.instance, type.defaultValue])
      .sort((a, b) => a[0].localeCompare(b[0]));
  assert.strictEqual(shape('alarm.sendWindows.').length, 21, 'seven days × enabled / start / end');
  assert.deepStrictEqual(shape('alarm.sendWindows.'), shape('schedule.sendWindows.'));
  assert.deepStrictEqual(Setting.SEND_WINDOW_DAYS, WEEK);
  assert.deepStrictEqual(clone(Setting.SEND_WINDOW_DEFAULTS), DEFAULT_HOURS);
  assert.ok(Object.isFrozen(Setting.SEND_WINDOW_DEFAULTS) && Object.isFrozen(Setting.SEND_WINDOW_DEFAULTS.monday), 'the defaults cannot be changed in place');
});
t('GET /api/settings: alarm.sendWindows, all seven days, for Alarm Monitoring users only; never the appointment send windows', () =>
  withHours(async () => {
    for (const as of ['monStaff', 'monManager', 'bothStaff', 'admin']) {
      const r = await request('GET', '', { as });
      assert.strictEqual(r.status, 200, as);
      assert.deepStrictEqual(r.body.alarm.sendWindows, MON_HOURS, as);
    }
    for (const as of ['monStaff', 'monManager']) {
      const r = await request('GET', '', { as });
      assert.ok(!('sendWindows' in r.body.schedule), `${as} never gets the appointment send windows`);
    }
    for (const as of ['apptStaff', 'apptManager', 'nobody']) {
      const r = await request('GET', '', { as });
      assert.strictEqual(r.status, 200, as);
      assert.ok(!('alarm' in r.body), `${as} gets no alarm group`);
      assert.ok(!JSON.stringify(r.body).includes('07:15'), `${as} never sees the Alarm Monitoring email hours`);
    }
    const appt = await request('GET', '', { as: 'apptManager' });
    assert.deepStrictEqual(appt.body.schedule.sendWindows, APPT_HOURS, 'Genius Appointments still sees its own send windows');
  }));
t('a stored value missing a day or a field is shown with the defaults (seven full days)', () => {
  const v = settingsRouter.alarmView({ alarm: { sendWindows: { monday: { enabled: false }, sunday: { enabled: true, start: '11:00', end: '16:00' } } } });
  assert.deepStrictEqual(v.sendWindows, { ...DEFAULT_HOURS, monday: { enabled: false, start: '09:00', end: '21:00' }, sunday: { enabled: true, start: '11:00', end: '16:00' } });
  assert.deepStrictEqual(settingsRouter.alarmView({ alarm: {} }).sendWindows, DEFAULT_HOURS);
});
t('PATCH /alarm with one field of one day: merged over the stored hours; the answer and the store hold the whole week; the appointment windows untouched', () =>
  withHours(async ({ saves }) => {
    const r = await quiet(() => request('PATCH', '/alarm', { as: 'monManager', json: { sendWindows: { tuesday: { end: '19:30' } } } }));
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const one = week({ tuesday: { end: '19:30' } });
    assert.deepStrictEqual(r.body.sendWindows, one);
    assert.deepStrictEqual(storedHours(), one);
    assert.deepStrictEqual(storedAppointmentHours(), APPT_HOURS);
    assert.strictEqual(saves.count, 1);
    // Several days at once, with another alarm field (an admin this time).
    const json = { reminderDaysBefore: 5, sendWindows: { saturday: { enabled: true }, sunday: { enabled: true, start: '11:00', end: '15:00' }, monday: { enabled: false } } };
    const r2 = await quiet(() => request('PATCH', '/alarm', { as: 'admin', json }));
    assert.strictEqual(r2.status, 200, JSON.stringify(r2.body));
    const several = week({ tuesday: { end: '19:30' }, saturday: { enabled: true }, sunday: { enabled: true, start: '11:00', end: '15:00' }, monday: { enabled: false } });
    assert.deepStrictEqual(r2.body.sendWindows, several);
    assert.deepStrictEqual(storedHours(), several);
    assert.strictEqual(r2.body.reminderDaysBefore, 5);
    // A disabled day may keep times that would be wrong for an enabled one.
    const r3 = await quiet(() => request('PATCH', '/alarm', { as: 'monManager', json: { sendWindows: { monday: { start: '20:00', end: '08:00' } } } }));
    assert.strictEqual(r3.status, 200, JSON.stringify(r3.body));
    const inverted = week({ monday: { start: '20:00', end: '08:00' } }, several);
    assert.deepStrictEqual(storedHours(), inverted);
    // No hours sent (absent, null or no days): the stored week stays as it is.
    for (const body of [{ requireClosedLot: true }, { sendWindows: null }, { sendWindows: {} }]) {
      const r4 = await quiet(() => request('PATCH', '/alarm', { as: 'monManager', json: body }));
      assert.strictEqual(r4.status, 200, JSON.stringify(body));
      assert.deepStrictEqual(storedHours(), inverted, JSON.stringify(body));
    }
    assert.deepStrictEqual((await request('GET', '', { as: 'monStaff' })).body.alarm.sendWindows, inverted);
    assert.deepStrictEqual(storedAppointmentHours(), APPT_HOURS);
    assert.strictEqual(saves.count, 6);
  }));

// [what, body.sendWindows, expected problems as [field, message]]
const HOURS_PROBLEMS = [
  ['an unknown day', { funday: { enabled: true } }, [['sendWindows', HOURS_MSG.day('funday')]]],
  ['a day in another case', { Monday: { start: '08:00' } }, [['sendWindows', HOURS_MSG.day('Monday')]]],
  ['on / off as a string', { monday: { enabled: 'true' } }, [['sendWindows.monday.enabled', HOURS_MSG.enabled('Monday')]]],
  ['on / off as a number', { saturday: { enabled: 1 } }, [['sendWindows.saturday.enabled', HOURS_MSG.enabled('Saturday')]]],
  ['on / off null', { sunday: { enabled: null } }, [['sendWindows.sunday.enabled', HOURS_MSG.enabled('Sunday')]]],
  ['a start without its leading zero', { tuesday: { start: '7:15' } }, [['sendWindows.tuesday.start', HOURS_MSG.time('Tuesday', 'start')]]],
  ['an end of 24:00', { tuesday: { end: '24:00' } }, [['sendWindows.tuesday.end', HOURS_MSG.time('Tuesday', 'end')]]],
  ['minutes past 59', { wednesday: { start: '12:60' } }, [['sendWindows.wednesday.start', HOURS_MSG.time('Wednesday', 'start')]]],
  ['a 12-hour time', { thursday: { end: '5pm' } }, [['sendWindows.thursday.end', HOURS_MSG.time('Thursday', 'end')]]],
  ['seconds', { friday: { start: '07:15:00' } }, [['sendWindows.friday.start', HOURS_MSG.time('Friday', 'start')]]],
  ['a number', { friday: { end: 1530 } }, [['sendWindows.friday.end', HOURS_MSG.time('Friday', 'end')]]],
  ['a blank time', { sunday: { start: '' } }, [['sendWindows.sunday.start', HOURS_MSG.time('Sunday', 'start')]]],
  ['an enabled day whose start equals its end after the merge', { monday: { start: '16:45' } }, [['sendWindows.monday.end', HOURS_MSG.order]]],
  ['an enabled day whose end is before its start', { thursday: { start: '18:00', end: '09:00' } }, [['sendWindows.thursday.end', HOURS_MSG.order]]],
  ['turning on a day with its end before its start', { saturday: { enabled: true, start: '14:00', end: '10:00' } }, [['sendWindows.saturday.end', HOURS_MSG.order]]],
  [
    'every day off after the merge',
    { monday: { enabled: false }, tuesday: { enabled: false }, wednesday: { enabled: false }, thursday: { enabled: false }, friday: { enabled: false } },
    [['sendWindows', HOURS_MSG.allOff]],
  ],
  ['not an object', 'weekdays', [['sendWindows', HOURS_MSG.shape]]],
  ['a list', [MON_HOURS.monday], [['sendWindows', HOURS_MSG.shape]]],
  ['a day that is not an object', { monday: 'on' }, [['sendWindows.monday', HOURS_MSG.dayShape('Monday')]]],
  [
    'several problems: all reported, the first on top',
    { funday: {}, monday: { enabled: 'no', start: '7:00' } },
    [['sendWindows', HOURS_MSG.day('funday')], ['sendWindows.monday.enabled', HOURS_MSG.enabled('Monday')], ['sendWindows.monday.start', HOURS_MSG.time('Monday', 'start')]],
  ],
];
t('every validation rule: 400 validation_failed with field, message and problems; nothing stored (not even the valid fields sent alongside)', () =>
  withHours(async ({ doc, saves }) => {
    const before = JSON.stringify(doc.toObject());
    for (const [what, sendWindows, expected] of HOURS_PROBLEMS) {
      const r = await quiet(() => request('PATCH', '/alarm', { as: 'monManager', json: { reminderDaysBefore: 9, requireClosedLot: true, sendWindows } }));
      assert.strictEqual(r.status, 400, `${what}: ${JSON.stringify(r.body)}`);
      const problems = expected.map(([field, message]) => ({ field, message }));
      assert.deepStrictEqual(r.body, { error: 'validation_failed', field: problems[0].field, message: problems[0].message, problems }, what);
      assert.deepStrictEqual(storedHours(), MON_HOURS, what);
      assert.strictEqual(JSON.stringify(doc.toObject()), before, `${what}: nothing stored`);
    }
    assert.strictEqual(saves.count, 0);
  }));
t('the week is checked as it would be stored: an enabled day stored with its end before its start (an overnight window copied from the appointments) blocks any change of the hours until fixed, never a PATCH without hours', () =>
  withHours(
    async ({ saves }) => {
      const r = await quiet(() => request('PATCH', '/alarm', { as: 'monManager', json: { sendWindows: { tuesday: { end: '20:00' } } } }));
      assert.strictEqual(r.status, 400);
      assert.deepStrictEqual(r.body.problems, [{ field: 'sendWindows.monday.end', message: HOURS_MSG.order }]);
      assert.strictEqual(saves.count, 0);
      assert.strictEqual((await quiet(() => request('PATCH', '/alarm', { as: 'monManager', json: { requireClosedLot: true } }))).status, 200, 'other alarm settings still save');
      const fixed = await quiet(() => request('PATCH', '/alarm', { as: 'monManager', json: { sendWindows: { monday: { end: '23:30' }, tuesday: { end: '20:00' } } } }));
      assert.strictEqual(fixed.status, 200, JSON.stringify(fixed.body));
      assert.deepStrictEqual(storedHours(), week({ monday: { start: '21:00', end: '23:30' }, tuesday: { end: '20:00' } }));
      assert.strictEqual(saves.count, 2);
    },
    { alarm: week({ monday: { start: '21:00', end: '07:00' } }) }
  ));
// [what, body.sendWindows, expected problems as [field, message]] against stored hours
// whose times do not parse (blank, as the upgrade copies a cleared appointment time).
async function expectRefused(cases, { saves }) {
  const before = storedHours();
  for (const [what, sendWindows, expected] of cases) {
    const r = await quiet(() => request('PATCH', '/alarm', { as: 'monManager', json: { requireClosedLot: true, sendWindows } }));
    assert.strictEqual(r.status, 400, `${what}: ${JSON.stringify(r.body)}`);
    const problems = expected.map(([field, message]) => ({ field, message }));
    assert.deepStrictEqual(r.body, { error: 'validation_failed', field: problems[0].field, message: problems[0].message, problems }, what);
    assert.deepStrictEqual(storedHours(), before, `${what}: nothing stored`);
  }
  assert.strictEqual(saves.count, 0);
}
t('an enabled day needs two valid times after the merge too: switching on a day whose stored times do not parse is refused (it would be open all day), with the same field and message as such a time sent; a day that stays off keeps them', () =>
  withHours(
    async ({ saves }) => {
      await expectRefused(
        [
          ['switching on a day with blank stored times', { sunday: { enabled: true } }, [['sendWindows.sunday.start', HOURS_MSG.time('Sunday', 'start')], ['sendWindows.sunday.end', HOURS_MSG.time('Sunday', 'end')]]],
          ['switching it on with a start only', { sunday: { enabled: true, start: '11:00' } }, [['sendWindows.sunday.end', HOURS_MSG.time('Sunday', 'end')]]],
        ],
        { saves }
      );
      // Sunday stays off: its blank times are not checked, other days change.
      const other = await quiet(() => request('PATCH', '/alarm', { as: 'monManager', json: { sendWindows: { monday: { end: '18:00' } } } }));
      assert.strictEqual(other.status, 200, JSON.stringify(other.body));
      const on = await quiet(() => request('PATCH', '/alarm', { as: 'monManager', json: { sendWindows: { sunday: { enabled: true, start: '11:00', end: '15:00' } } } }));
      assert.strictEqual(on.status, 200, JSON.stringify(on.body));
      assert.deepStrictEqual(storedHours(), week({ monday: { end: '18:00' }, sunday: { enabled: true, start: '11:00', end: '15:00' } }));
      assert.strictEqual(saves.count, 2);
    },
    { alarm: week({ sunday: { enabled: false, start: '', end: '' } }) }
  ));
t('an enabled day stored with a time that does not parse blocks any change of the hours until it is fixed or switched off, never a PATCH without hours', () =>
  withHours(
    async ({ saves }) => {
      await expectRefused(
        [
          ['another field of that day', { saturday: { start: '11:00' } }, [['sendWindows.saturday.end', HOURS_MSG.time('Saturday', 'end')]]],
          ['another day', { monday: { end: '18:00' } }, [['sendWindows.saturday.end', HOURS_MSG.time('Saturday', 'end')]]],
        ],
        { saves }
      );
      assert.strictEqual((await quiet(() => request('PATCH', '/alarm', { as: 'monManager', json: { requireClosedLot: true } }))).status, 200, 'other alarm settings still save');
      const off = await quiet(() => request('PATCH', '/alarm', { as: 'monManager', json: { sendWindows: { saturday: { enabled: false } } } }));
      assert.strictEqual(off.status, 200, JSON.stringify(off.body));
      assert.deepStrictEqual(storedHours(), week({ saturday: { enabled: false, start: '10:00', end: '' } }));
      const fixed = await quiet(() => request('PATCH', '/alarm', { as: 'monManager', json: { sendWindows: { saturday: { enabled: true, end: '17:00' } } } }));
      assert.strictEqual(fixed.status, 200, JSON.stringify(fixed.body));
      assert.deepStrictEqual(storedHours(), week({ saturday: { enabled: true, start: '10:00', end: '17:00' } }));
      assert.strictEqual(saves.count, 3);
    },
    { alarm: week({ saturday: { enabled: true, start: '10:00', end: '' } }) }
  ));
t('only an Alarm Monitoring manager (or an admin) changes the hours: 403 for its staff, the other module’s manager and staff, both-modules staff and no access; 401 without a session; nothing stored', () =>
  withHours(async ({ saves }) => {
    const json = { sendWindows: { monday: { start: '06:00' } } };
    for (const as of ['monStaff', 'apptManager', 'apptStaff', 'bothStaff', 'nobody']) {
      const r = await request('PATCH', '/alarm', { as, json });
      assert.strictEqual(r.status, 403, as);
      assert.strictEqual(r.body.error, 'forbidden', as);
    }
    assert.strictEqual((await request('PATCH', '/alarm', { json })).status, 401);
    assert.deepStrictEqual(storedHours(), MON_HOURS);
    assert.strictEqual(saves.count, 0);
  }));
t('validateAlarmInput (pure): the hours sent are merged over the stored ones, over the defaults when none are stored; a new week every time', () => {
  const { validateAlarmInput } = settingsRouter;
  const fromDefaults = validateAlarmInput({ sendWindows: { monday: { start: '08:00' } } });
  assert.deepStrictEqual(fromDefaults.problems, []);
  assert.deepStrictEqual(fromDefaults.patch.sendWindows, week({ monday: { start: '08:00' } }, DEFAULT_HOURS));
  const stored = new Setting({ alarm: { sendWindows: clone(MON_HOURS) } }).alarm.sendWindows; // a Mongoose subdocument
  const merged = validateAlarmInput({ sendWindows: { friday: { enabled: false } } }, { sendWindows: stored });
  assert.deepStrictEqual(merged.patch.sendWindows, week({ friday: { enabled: false } }));
  merged.patch.sendWindows.monday.start = '00:00';
  assert.strictEqual(stored.monday.start, '07:15', 'the stored hours are never changed in place');
  assert.strictEqual(Setting.SEND_WINDOW_DEFAULTS.monday.start, '09:00');
  assert.ok(!('sendWindows' in validateAlarmInput({ requireClosedLot: true }).patch), 'no hours sent, none patched');
  assert.ok(!('sendWindows' in validateAlarmInput({ sendWindows: null }).patch));
  const bad = validateAlarmInput({ reminderDaysBefore: 5, sendWindows: { funday: {} } }, { sendWindows: stored });
  assert.deepStrictEqual(bad.problems, [{ field: 'sendWindows', message: HOURS_MSG.day('funday') }]);
  assert.ok(!('sendWindows' in bad.patch));
});

group('scripts/seedBoot.migrateAlarmSendWindows: existing installs keep their hours (stubbed Setting.collection, no DB)');
const seedBoot = require('../../scripts/seedBoot');

const HOURS_COPIED_LOG = '[migration] alarm email hours: copied from the appointment send windows';
// A production install's own appointment send windows.
const PROD_APPT_HOURS = {
  monday: { enabled: true, start: '08:30', end: '20:00' },
  tuesday: { enabled: true, start: '08:30', end: '20:00' },
  wednesday: { enabled: false, start: '09:00', end: '21:00' },
  thursday: { enabled: true, start: '08:30', end: '20:00' },
  friday: { enabled: true, start: '08:30', end: '17:00' },
  saturday: { enabled: true, start: '11:00', end: '15:00' },
  sunday: { enabled: true, start: '12:00', end: '16:00' },
};
// The stored singleton as production has it today: an alarm group (PR #52
// and later) without email hours.
const productionSingleton = (id = 'settings-1') => ({
  _id: id,
  key: 'singleton',
  emailFromName: 'Mariyam Amir - Treasure Hill',
  schedule: { timezone: 'America/Toronto', reminderIntervalDays: 4, sendWindows: clone(PROD_APPT_HOURS) },
  alarm: { paymentRemindersEnabled: true, reminderDaysBefore: 3, contractSeq: 41, accountSeq: 84517, accountPrefix: 'AK', accountDigits: 5, brand: { companyName: 'Acme Security' } },
});
// A tiny stand-in for the stored settings collection: equality and
// {$exists} filters on dotted paths, a projection, a $set of dotted paths.
const getPath = (doc, p) => p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), doc);
function setPath(doc, p, value) {
  const keys = p.split('.');
  let o = doc;
  for (const k of keys.slice(0, -1)) {
    if (o[k] == null || typeof o[k] !== 'object') o[k] = {};
    o = o[k];
  }
  o[keys[keys.length - 1]] = value;
}
function storedMatches(doc, filter) {
  return Object.entries(filter).every(([k, v]) => {
    if (v && typeof v === 'object' && '$exists' in v) return (getPath(doc, k) !== undefined) === v.$exists;
    return getPath(doc, k) === v;
  });
}
// Runs the migration over `docs` with the console captured. `failFind`:
// 'sync' throws from find(), any other string rejects toArray(); `failWrite`
// makes the n-th updateOne reject; `between` runs after the read (a
// concurrent writer). Returns { result, finds, writes, logs, errors }.
async function runHoursMigration(docs, { failFind = null, failWrite = -1, between = null } = {}) {
  const finds = [];
  const writes = [];
  const logs = [];
  const errors = [];
  const coll = Setting.collection;
  const saved = { find: coll.find, updateOne: coll.updateOne, ownFind: Object.prototype.hasOwnProperty.call(coll, 'find'), ownUpdate: Object.prototype.hasOwnProperty.call(coll, 'updateOne'), log: console.log, error: console.error };
  coll.find = (filter, options) => {
    finds.push({ filter, options });
    if (failFind === 'sync') throw new Error('not connected');
    return {
      toArray: async () => {
        if (failFind) throw new Error(failFind);
        // Mongo answers copies, with the projection applied.
        const rows = docs.filter((d) => storedMatches(d, filter)).map((d) => {
          const row = { _id: d._id };
          for (const p of Object.keys((options && options.projection) || {})) {
            const v = getPath(d, p);
            if (v !== undefined) setPath(row, p, clone(v));
          }
          return row;
        });
        if (between) between();
        return rows;
      },
    };
  };
  coll.updateOne = async (filter, update) => {
    writes.push({ filter, update });
    if (writes.length - 1 === failWrite) throw new Error('connection reset');
    const doc = docs.find((d) => storedMatches(d, filter));
    if (!doc) return { matchedCount: 0, modifiedCount: 0 };
    for (const [k, v] of Object.entries(update.$set)) setPath(doc, k, clone(v));
    return { matchedCount: 1, modifiedCount: 1 };
  };
  console.log = (...args) => logs.push(args.join(' '));
  console.error = (...args) => errors.push(args.join(' '));
  try {
    return { result: await seedBoot.migrateAlarmSendWindows(), finds, writes, logs, errors };
  } finally {
    if (saved.ownFind) coll.find = saved.find;
    else delete coll.find;
    if (saved.ownUpdate) coll.updateOne = saved.updateOne;
    else delete coll.updateOne;
    console.log = saved.log;
    console.error = saved.error;
  }
}

t('a production-shaped singleton (its own appointment send windows, an alarm group without hours) gets an exact copy; the boot log says so', async () => {
  const doc = productionSingleton();
  const before = clone(doc);
  const { result, finds, writes, logs, errors } = await runHoursMigration([doc]);
  assert.deepStrictEqual(result, { copied: 1, failed: 0 });
  assert.deepStrictEqual(finds.map((f) => f.filter), [{ 'alarm.sendWindows': { $exists: false } }], 'every stored doc without hours, read raw');
  assert.deepStrictEqual(writes, [{ filter: { _id: 'settings-1', 'alarm.sendWindows': { $exists: false } }, update: { $set: { 'alarm.sendWindows': PROD_APPT_HOURS } } }]);
  assert.deepStrictEqual(doc.alarm.sendWindows, PROD_APPT_HOURS);
  const { sendWindows, ...alarmRest } = doc.alarm;
  assert.deepStrictEqual({ ...doc, alarm: alarmRest }, before, 'nothing else changed');
  assert.deepStrictEqual(logs, [HOURS_COPIED_LOG]);
  assert.deepStrictEqual(errors, []);
  assert.deepStrictEqual(seedBoot.ALARM_SEND_WINDOWS_MISSING, { 'alarm.sendWindows': { $exists: false } });
});
t('a second boot changes nothing and logs nothing', async () => {
  const doc = productionSingleton();
  await runHoursMigration([doc]);
  const after = clone(doc);
  const again = await runHoursMigration([doc]);
  assert.deepStrictEqual(again.result, { copied: 0, failed: 0 });
  assert.deepStrictEqual([again.writes.length, again.logs.length, again.errors.length], [0, 0, 0]);
  assert.deepStrictEqual(doc, after);
});
t('afterwards the two settings are independent: a later edit to either never reaches the other, and no boot copies again', async () => {
  const doc = productionSingleton();
  await runHoursMigration([doc]);
  // A Genius Appointments manager narrows Monday: the monitoring hours keep the copy.
  doc.schedule.sendWindows.monday = { enabled: true, start: '10:00', end: '12:00' };
  assert.deepStrictEqual(doc.alarm.sendWindows.monday, PROD_APPT_HOURS.monday);
  // A monitoring manager closes Sunday: the appointment windows keep theirs.
  doc.alarm.sendWindows.sunday.enabled = false;
  assert.strictEqual(doc.schedule.sendWindows.sunday.enabled, true);
  const again = await runHoursMigration([doc]);
  assert.strictEqual(again.writes.length, 0);
  assert.deepStrictEqual(doc.alarm.sendWindows, week({ sunday: { enabled: false } }, PROD_APPT_HOURS));
  assert.deepStrictEqual(doc.schedule.sendWindows, week({ monday: { start: '10:00', end: '12:00' } }, PROD_APPT_HOURS));
});
t('a day or a field missing from the stored appointment windows is filled with its default (seven full days); nothing else is copied', async () => {
  const doc = {
    _id: 'settings-2',
    key: 'singleton',
    schedule: { sendWindows: { monday: { enabled: false, start: '08:00' }, saturday: { enabled: true, start: '09:00', end: '13:00' }, holiday: { enabled: true, start: '00:00', end: '23:59' } } },
    alarm: { contractSeq: 3 },
  };
  const { result } = await runHoursMigration([doc]);
  assert.deepStrictEqual(result, { copied: 1, failed: 0 });
  assert.deepStrictEqual(doc.alarm.sendWindows, week({ monday: { enabled: false, start: '08:00' }, saturday: { start: '09:00', end: '13:00' } }, DEFAULT_HOURS));
  assert.strictEqual(doc.alarm.contractSeq, 3);
});
t('alarm.sendWindows already stored (even part of it) is never overwritten, also when it appears between the read and the write', async () => {
  const partial = { _id: 'settings-3', key: 'singleton', schedule: { sendWindows: clone(PROD_APPT_HOURS) }, alarm: { sendWindows: { monday: { enabled: false } } } };
  const r1 = await runHoursMigration([partial]);
  assert.deepStrictEqual([r1.result, r1.writes.length, r1.logs.length], [{ copied: 0, failed: 0 }, 0, 0]);
  assert.deepStrictEqual(partial.alarm.sendWindows, { monday: { enabled: false } });
  const raced = productionSingleton();
  const r2 = await runHoursMigration([raced], {
    between: () => {
      raced.alarm.sendWindows = clone(MON_HOURS); // another process saved the hours meanwhile
    },
  });
  assert.strictEqual(r2.writes.length, 1, 'one guarded update');
  assert.deepStrictEqual(r2.result, { copied: 0, failed: 0 });
  assert.deepStrictEqual(raced.alarm.sendWindows, MON_HOURS);
  assert.deepStrictEqual(r2.logs, []);
});
t('nothing stored to copy (no appointment windows, or not an object): the doc is left alone; no settings at all: nothing happens', async () => {
  const docs = [
    { _id: 'a', key: 'singleton', alarm: { contractSeq: 1 } },
    { _id: 'b', key: 'second', schedule: { timezone: 'America/Toronto' } },
    { _id: 'c', key: 'third', schedule: { sendWindows: null } },
    { _id: 'd', key: 'fourth', schedule: { sendWindows: [] } },
  ];
  const before = clone(docs);
  const r = await runHoursMigration(docs);
  assert.deepStrictEqual(r.result, { copied: 0, failed: 0 });
  assert.deepStrictEqual([r.writes.length, r.logs.length, r.errors.length], [0, 0, 0]);
  assert.deepStrictEqual(docs, before);
  const empty = await runHoursMigration([]);
  assert.deepStrictEqual([empty.result, empty.writes.length, empty.logs.length], [{ copied: 0, failed: 0 }, 0, 0]);
});
t('every stored settings doc is handled, one without any alarm group too (a dotted $set, nothing else added); one log line', async () => {
  const main = productionSingleton();
  const old = { _id: 'settings-old', key: 'singleton-2025', schedule: { sendWindows: clone(DEFAULT_HOURS) } };
  const r = await runHoursMigration([main, old]);
  assert.deepStrictEqual(r.result, { copied: 2, failed: 0 });
  assert.deepStrictEqual(main.alarm.sendWindows, PROD_APPT_HOURS);
  assert.deepStrictEqual(old.alarm, { sendWindows: DEFAULT_HOURS });
  for (const w of r.writes) assert.deepStrictEqual(Object.keys(w.update), ['$set']);
  for (const w of r.writes) assert.deepStrictEqual(Object.keys(w.update.$set), ['alarm.sendWindows']);
  assert.deepStrictEqual(r.logs, [HOURS_COPIED_LOG]);
});
t('a failure is logged and never stops the boot: the read failing, or one write failing (the others still copied, the failed one next boot)', async () => {
  for (const failFind of ['sync', 'cursor killed']) {
    const doc = productionSingleton();
    const r = await runHoursMigration([doc], { failFind });
    assert.deepStrictEqual(r.result, { copied: 0, failed: 1 }, failFind);
    assert.deepStrictEqual([r.writes.length, r.logs.length, r.errors.length], [0, 0, 1], failFind);
    assert.ok(r.errors[0].startsWith('[migration] alarm email hours: could not read the settings:'), r.errors[0]);
    assert.strictEqual(doc.alarm.sendWindows, undefined);
  }
  const first = productionSingleton('settings-1');
  const second = productionSingleton('settings-9');
  const r = await runHoursMigration([first, second], { failWrite: 0 });
  assert.deepStrictEqual(r.result, { copied: 1, failed: 1 });
  assert.strictEqual(first.alarm.sendWindows, undefined, 'left for the next boot');
  assert.deepStrictEqual(second.alarm.sendWindows, PROD_APPT_HOURS);
  assert.strictEqual(r.errors.length, 1);
  assert.ok(r.errors[0].startsWith('[migration] alarm email hours: could not copy the appointment send windows (settings settings-1):') && r.errors[0].endsWith('connection reset'), r.errors[0]);
  assert.deepStrictEqual(r.logs, [HOURS_COPIED_LOG]);
  const next = await runHoursMigration([first, second]);
  assert.deepStrictEqual(next.result, { copied: 1, failed: 0 });
  assert.deepStrictEqual(first.alarm.sendWindows, PROD_APPT_HOURS);
});
t('index.js runs it right after connecting, before anything can save the Setting singleton (a Mongoose save would store the default hours first)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'index.js'), 'utf8');
  const start = src.indexOf('async function main()');
  assert.ok(start > 0, 'index.js has main()');
  const body = src.slice(start, src.indexOf('\n}\n', start));
  const awaited = [...body.matchAll(/await\s+([\w.]+)\(/g)].map((m) => m[1]);
  assert.deepStrictEqual(awaited.slice(0, 2), ['connectDb', 'migrateAlarmSendWindows'], awaited.join(', '));
  for (const later of ['migrateUsers', 'seedAdmin', 'migrateScheduleTimezone', 'migrateAlarmDefaults']) assert.ok(awaited.indexOf(later) > 1, `${later} runs after it`);
  assert.ok(/migrateAlarmSendWindows[\s\S]*require\('\.\/scripts\/seedBoot'\)/.test(src.slice(0, start)), 'imported from scripts/seedBoot');
});
t('appointment windows with every day off: stored as the hours the worker really used (its 09:00–18:00 fallback, every day on), so the page shows what is sent and the week passes the PATCH rules', async () => {
  const schedule = require('../contracts/schedule');
  const allOff = Object.fromEntries(WEEK.map((day) => [day, { enabled: false, start: '08:00', end: '20:00' }]));
  const doc = { _id: 'settings-off', key: 'singleton', schedule: { timezone: 'America/Toronto', sendWindows: clone(allOff) }, alarm: { contractSeq: 2 } };
  const { result, writes, logs } = await runHoursMigration([doc]);
  assert.deepStrictEqual(result, { copied: 1, failed: 0 });
  const FALLBACK_WEEK = Object.fromEntries(WEEK.map((day) => [day, { enabled: true, start: '09:00', end: '18:00' }]));
  assert.deepStrictEqual(schedule.REMINDER_FALLBACK_HOURS, { start: '09:00', end: '18:00' }, 'the worker’s own fallback hours');
  assert.deepStrictEqual(doc.alarm.sendWindows, FALLBACK_WEEK);
  assert.deepStrictEqual(writes.map((w) => w.filter), [{ _id: 'settings-off', 'alarm.sendWindows': { $exists: false } }], 'the same guarded write');
  assert.deepStrictEqual(doc.schedule.sendWindows, allOff, 'the appointment windows are untouched');
  assert.strictEqual(doc.alarm.contractSeq, 2);
  assert.deepStrictEqual(logs, [HOURS_COPIED_LOG]);
  // Every 5 minutes of a week in the shared timezone: the same answer as the
  // worker gave on the appointment windows before the upgrade.
  const from = Date.parse('2026-12-14T05:00:00Z'); // Monday 00:00 in Toronto
  for (let m = 0; m < 7 * 24 * 60; m += 5) {
    const now = new Date(from + m * 60000);
    const before = schedule.isWithinReminderHours({ sendWindows: allOff, now, tz: 'America/Toronto' });
    assert.strictEqual(schedule.isWithinReminderHours({ sendWindows: doc.alarm.sendWindows, now, tz: 'America/Toronto' }), before, now.toISOString());
  }
  assert.deepStrictEqual(settingsRouter.alarmView({ alarm: { sendWindows: doc.alarm.sendWindows } }).sendWindows, FALLBACK_WEEK, 'the page shows every day on');
  const edit = settingsRouter.validateAlarmInput({ sendWindows: { sunday: { enabled: false } } }, { sendWindows: doc.alarm.sendWindows });
  assert.deepStrictEqual(edit.problems, [], 'a later edit is accepted');
  // One day on is a real week: copied as it is.
  const oneDay = { _id: 'settings-one', key: 'singleton', schedule: { sendWindows: { ...clone(allOff), sunday: { enabled: true, start: '12:00', end: '16:00' } } } };
  await runHoursMigration([oneDay]);
  assert.deepStrictEqual(oneDay.alarm.sendWindows, { ...allOff, sunday: { enabled: true, start: '12:00', end: '16:00' } });
});
t('scripts/reconcileCalendly.js, which saves the Setting singleton, runs the copy right after connecting too (before it loads the singleton); a dry run writes nothing', () => {
  const scripts = path.join(__dirname, '..', '..', 'scripts');
  const src = fs.readFileSync(path.join(scripts, 'reconcileCalendly.js'), 'utf8');
  const start = src.indexOf('async function main()');
  assert.ok(start > 0, 'reconcileCalendly.js has main()');
  const body = src.slice(start, src.indexOf('\n}\n', start));
  const at = (needle) => body.indexOf(needle);
  const order = ['await connect();', 'if (!opts.dryRun) await migrateAlarmSendWindows();', 'await Setting.getSingleton()', 'await setting.save()'].map(at);
  assert.ok(order.every((i, n) => i > 0 && (n === 0 || i > order[n - 1])), `connect → copy (not on a dry run) → load → save: ${order.join(', ')}`);
  assert.ok(!/\bawait\b/.test(body.slice(order[0] + 'await connect();'.length, order[1])), 'nothing runs between connecting and the copy');
  assert.ok(/const \{ migrateAlarmSendWindows \} = require\('\.\/seedBoot'\);/.test(src.slice(0, start)), 'imported from scripts/seedBoot');
  // Any other script that loads and saves the singleton needs the same step.
  for (const file of fs.readdirSync(scripts).filter((f) => f.endsWith('.js') && f !== 'seedBoot.js')) {
    const s = fs.readFileSync(path.join(scripts, file), 'utf8');
    if (/Setting\.getSingleton\(\)/.test(s) && /\.save\(\)/.test(s)) assert.ok(/await migrateAlarmSendWindows\(\)/.test(s), `${file} saves the Setting singleton: run seedBoot.migrateAlarmSendWindows() first`);
  }
});

group('agreement & legal and the other v3 alarm settings (docs/clients-portal-design.md §8.1, §7.1, §2.2, §3.3)');

// Fictional company details the new agreement prints.
const LEGAL_DETAILS = { address: '100 Example Street, Toronto, ON M5V 0A1', monitoringCentrePhone: '416-555-0100' };
const PRIVACY_CONTACT = 'Privacy Officer, privacy@example.com';
const POLL_IDLE = { lastRunAt: null, lastOkAt: null, lastError: '', lastErrorAt: null, checked: 0, changed: 0 };
function legalReadyDoc({ confirmed = false } = {}) {
  const doc = freshDoc();
  Object.assign(doc.alarm.brand, LEGAL_DETAILS);
  doc.alarm.privacyContact = PRIVACY_CONTACT;
  if (confirmed) {
    doc.alarm.legalDetailsConfirmedAt = new Date('2026-12-15T15:00:00Z');
    doc.alarm.legalDetailsConfirmedBy = 'monmanager';
  }
  return doc;
}
const pick = (obj, keys) => Object.fromEntries(keys.map((k) => [k, obj[k]]));

t('GET /api/settings: the v3 alarm settings with their defaults, the legal checklist, the agreement record and the DocuSign checker; Stripe lists the webhook events to tick', async () => {
  state.doc = freshDoc();
  try {
    const r = await request('GET', '', { as: 'monStaff' });
    assert.strictEqual(r.status, 200);
    const a = r.body.alarm;
    assert.deepStrictEqual(
      pick(a, ['codesSource', 'setupRemindersEnabled', 'programCustomPanels', 'signingEmail', 'signingEmailEffective', 'signRemindersEnabled', 'docusignSubject', 'docusignBlurb', 'offerDefaults', 'cancelRefundPolicy', 'privacyContact', 'numberPrefix', 'agreementTermsVersion']),
      {
        codesSource: 'homeowner',
        setupRemindersEnabled: true,
        programCustomPanels: false,
        signingEmail: 'app',
        // Resend is not configured: DocuSign emails the signing links.
        signingEmailEffective: 'docusign',
        signRemindersEnabled: true,
        docusignSubject: '',
        docusignBlurb: '',
        offerDefaults: [],
        cancelRefundPolicy: 'end_of_month',
        privacyContact: '',
        numberPrefix: 'GA',
        agreementTermsVersion: '2026-12',
      }
    );
    assert.strictEqual(settingsRouter.AGREEMENT_TERMS_VERSION, '2026-12');
    assert.strictEqual(a.signingEmailNote, 'Alarm Monitoring email (Resend) is not configured, so DocuSign emails the signing links.');
    assert.ok(a.falseAlarmFeeText.length > 0, 'the fee clause text starts from the schema default');
    assert.deepStrictEqual(a.agreementApproval, { published: false, termsVersion: '', publishedAt: null, publishedBy: '', lawyerReviewed: false, reviewedOn: null, note: '' });
    assert.deepStrictEqual(a.legal, {
      missing: ['address', 'monitoringCentrePhone', 'privacyContact'],
      labels: ['Business address', 'Monitoring centre phone', 'Privacy contact'],
      confirmed: false,
      confirmedAt: null,
      confirmedBy: '',
      canPublish: false,
    });
    assert.deepStrictEqual(a.docusignPoll, POLL_IDLE);
    assert.deepStrictEqual(r.body.docusign.poll, POLL_IDLE);
    for (const type of ['refund.updated', 'refund.failed', 'invoice.payment_action_required', 'charge.refunded', 'customer.subscription.deleted', 'checkout.session.completed']) {
      assert.ok(r.body.stripe.webhookEvents.includes(type), `${type} is listed for the Stripe webhook endpoint`);
    }
    // Resend configured: the app emails the signing links itself, unless DocuSign was chosen.
    Object.assign(env.resend, { apiKey: 're_test_key', from: 'no-reply@example.com', configured: true });
    const on = (await request('GET', '', { as: 'monStaff' })).body.alarm;
    assert.deepStrictEqual([on.signingEmail, on.signingEmailEffective, on.signingEmailNote], ['app', 'app', '']);
    state.doc.alarm.signingEmail = 'docusign';
    const chosen = (await request('GET', '', { as: 'monStaff' })).body.alarm;
    assert.deepStrictEqual([chosen.signingEmail, chosen.signingEmailEffective, chosen.signingEmailNote], ['docusign', 'docusign', '']);
  } finally {
    noProviders();
  }
});

t('PATCH /alarm: the v3 fields are checked (400 validation_failed with every problem, nothing stored) and saved as sent', async () => {
  const pricing = require('../contracts/pricing');
  state.doc = freshDoc();
  const enabled = pricing.getPackages({ includeDisabled: false }).map((p) => p.key);
  assert.ok(enabled.length > 0, 'the default catalog has enabled plans');
  const bad = await quiet(() =>
    request('PATCH', '/alarm', {
      as: 'monManager',
      json: {
        codesSource: 'installer',
        signingEmail: 'fax',
        cancelRefundPolicy: 'never',
        docusignSubject: 'Agreement for {{name}}',
        falseAlarmFeeText: '   ',
        privacyContact: 42,
        offerDefaults: ['not_a_plan'],
        setupRemindersEnabled: 'maybe',
        numberPrefix: '9X',
      },
    })
  );
  assert.strictEqual(bad.status, 400);
  assert.strictEqual(bad.body.error, 'validation_failed');
  assert.deepStrictEqual(bad.body.problems.map((p) => p.field).sort(), ['cancelRefundPolicy', 'codesSource', 'docusignSubject', 'falseAlarmFeeText', 'numberPrefix', 'offerDefaults', 'privacyContact', 'setupRemindersEnabled', 'signingEmail']);
  const message = (field) => bad.body.problems.find((p) => p.field === field).message;
  assert.strictEqual(message('docusignSubject'), 'DocuSign email subject: unknown placeholder {{name}}. Use {{company}} or {{property}}.');
  assert.strictEqual(message('falseAlarmFeeText'), 'False-alarm fee text is required.');
  assert.strictEqual(message('privacyContact'), 'Privacy contact must be text.');
  assert.strictEqual(message('offerDefaults'), 'Not an enabled plan: not_a_plan.');
  assert.strictEqual(message('signingEmail'), 'Signing emails are sent by the app (app) or by DocuSign (docusign).');
  assert.deepStrictEqual([state.doc.alarm.codesSource, state.doc.alarm.signingEmail, state.doc.alarm.numberPrefix], ['homeowner', 'app', 'GA'], 'nothing stored');

  const ok = await quiet(() =>
    request('PATCH', '/alarm', {
      as: 'monManager',
      json: {
        codesSource: 'generated',
        signingEmail: 'docusign',
        cancelRefundPolicy: 'unused_days',
        docusignSubject: '{{company}}: your monitoring agreement for {{ property }}',
        docusignBlurb: 'Hello,\r\nPlease review and sign.',
        falseAlarmFeeText: 'False-alarm fees are passed on at cost.',
        privacyContact: PRIVACY_CONTACT,
        offerDefaults: [enabled[0], ` ${enabled[0]} `],
        setupRemindersEnabled: false,
        signRemindersEnabled: 'false',
        programCustomPanels: true,
        numberPrefix: 'ex',
      },
    })
  );
  assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
  assert.deepStrictEqual(
    pick(ok.body, ['codesSource', 'signingEmail', 'signingEmailEffective', 'cancelRefundPolicy', 'docusignSubject', 'docusignBlurb', 'falseAlarmFeeText', 'privacyContact', 'offerDefaults', 'setupRemindersEnabled', 'signRemindersEnabled', 'programCustomPanels', 'numberPrefix']),
    {
      codesSource: 'generated',
      signingEmail: 'docusign',
      signingEmailEffective: 'docusign',
      cancelRefundPolicy: 'unused_days',
      docusignSubject: '{{company}}: your monitoring agreement for {{ property }}',
      docusignBlurb: 'Hello,\nPlease review and sign.',
      falseAlarmFeeText: 'False-alarm fees are passed on at cost.',
      privacyContact: PRIVACY_CONTACT,
      offerDefaults: [enabled[0]],
      setupRemindersEnabled: false,
      signRemindersEnabled: false,
      programCustomPanels: true,
      numberPrefix: 'EX',
    }
  );
  assert.ok(ok.body.nextContractNumber.startsWith('EX-'), ok.body.nextContractNumber);
  assert.deepStrictEqual([state.doc.alarm.cancelRefundPolicy, state.doc.alarm.docusignBlurb, [...state.doc.alarm.offerDefaults]], ['unused_days', 'Hello,\nPlease review and sign.', [enabled[0]]]);
  assert.strictEqual((await request('PATCH', '/alarm', { as: 'monStaff', json: { codesSource: 'homeowner' } })).status, 403, 'a manager’s change');
});

t('POST /alarm/legal/confirm: every printed detail is needed (409 brand_incomplete with the fields); records who confirmed; a change to a printed detail or the privacy contact clears it, other brand changes do not', async () => {
  state.doc = freshDoc();
  const confirm = (confirmed, as = 'monManager') => quiet(() => request('POST', '/alarm/legal/confirm', { as, json: { confirmed } }));
  const bad = await confirm('yes');
  assert.deepStrictEqual([bad.status, bad.body.error, bad.body.field], [400, 'validation_failed', 'confirmed']);
  const missing = await confirm(true);
  assert.strictEqual(missing.status, 409);
  assert.deepStrictEqual(missing.body, {
    error: 'brand_incomplete',
    message: "Complete the company's legal details first: Business address, Monitoring centre phone, Privacy contact.",
    fields: ['address', 'monitoringCentrePhone', 'privacyContact'],
  });
  assert.strictEqual(state.doc.alarm.legalDetailsConfirmedAt, null, 'nothing recorded');

  state.doc = legalReadyDoc();
  assert.strictEqual((await confirm(true, 'monStaff')).status, 403, 'a manager’s action');
  const ok = await confirm(true);
  assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
  assert.deepStrictEqual(pick(ok.body.legal, ['missing', 'confirmed', 'confirmedBy', 'canPublish']), { missing: [], confirmed: true, confirmedBy: 'monmanager', canPublish: true });
  assert.ok(state.doc.alarm.legalDetailsConfirmedAt instanceof Date);

  // The same privacy contact again is no change; a new one needs a new confirmation.
  const same = await quiet(() => request('PATCH', '/alarm', { as: 'monManager', json: { privacyContact: PRIVACY_CONTACT } }));
  assert.deepStrictEqual([same.status, same.body.legal.confirmed], [200, true]);
  const changed = await quiet(() => request('PATCH', '/alarm', { as: 'monManager', json: { privacyContact: 'Privacy Desk, privacy-desk@example.com' } }));
  assert.deepStrictEqual(pick(changed.body.legal, ['confirmed', 'confirmedAt', 'confirmedBy', 'canPublish']), { confirmed: false, confirmedAt: null, confirmedBy: '', canPublish: false });

  // Branding: a printed legal detail clears it; the display name does not.
  assert.strictEqual((await confirm(true)).status, 200);
  const display = await quiet(() => request('PATCH', '/alarm/brand', { as: 'monManager', json: { companyName: 'Example Alarm Co' } }));
  assert.deepStrictEqual([display.status, display.body.legal.confirmed], [200, true]);
  const moved = await quiet(() => request('PATCH', '/alarm/brand', { as: 'monManager', json: { address: '200 Example Avenue, Toronto, ON M5V 0A2' } }));
  assert.deepStrictEqual([moved.status, moved.body.legal.confirmed], [200, false]);

  // {confirmed: false} withdraws it.
  assert.strictEqual((await confirm(true)).status, 200);
  const off = await confirm(false);
  assert.deepStrictEqual([off.status, off.body.legal.confirmed, off.body.legal.confirmedBy], [200, false, '']);
});

t('POST /alarm/agreement/publish: 409 brand_incomplete until the details are confirmed, 501 not_ready while the templates module cannot publish, then published once with the review record; later calls only update the record', async () => {
  const calls = [];
  const publish = (json, as = 'monManager') => quiet(() => request('POST', '/alarm/agreement/publish', { as, json }));
  try {
    state.doc = legalReadyDoc();
    const unconfirmed = await publish({});
    assert.strictEqual(unconfirmed.status, 409);
    assert.deepStrictEqual(unconfirmed.body, {
      error: 'brand_incomplete',
      message: "Complete the company's legal details first: These details are correct.",
      fields: ['legalDetailsConfirmed'],
    });
    const bad = await publish({ lawyerReviewed: 'yes', reviewedOn: '2026-02-30', note: 7 });
    assert.strictEqual(bad.status, 400);
    assert.deepStrictEqual(bad.body.problems.map((p) => p.field), ['lawyerReviewed', 'reviewedOn', 'note']);

    state.doc = legalReadyDoc({ confirmed: true });
    settingsRouter._deps.templates = () => ({});
    const notReady = await publish({ lawyerReviewed: true });
    assert.deepStrictEqual([notReady.status, notReady.body.error], [501, 'not_ready']);
    assert.strictEqual(state.doc.alarm.agreementApproval.publishedAt, null, 'nothing recorded');

    settingsRouter._deps.templates = () => ({
      publishNewAgreement: async (opts) => {
        calls.push(opts);
        return { termsVersion: '2026-12' };
      },
    });
    assert.strictEqual((await publish({}, 'monStaff')).status, 403, 'a manager’s action');
    assert.strictEqual(calls.length, 0);
    const ok = await publish({ lawyerReviewed: true, reviewedOn: '2026-11-30', note: 'Reviewed by outside counsel.' });
    assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
    assert.deepStrictEqual(calls, [{ by: 'monmanager' }]);
    const record = ok.body.agreementApproval;
    assert.deepStrictEqual(
      { ...record, publishedAt: typeof record.publishedAt },
      { published: true, termsVersion: '2026-12', publishedAt: 'string', publishedBy: 'monmanager', lawyerReviewed: true, reviewedOn: '2026-11-30T12:00:00.000Z', note: 'Reviewed by outside counsel.' }
    );
    assert.strictEqual(ok.body.termsVersion, '2026-12', 'contracts sent from now on carry the new terms version');

    // Published: the same call never re-installs the agreement over later edits.
    const again = await publish({ lawyerReviewed: false, note: 'Second review pending.' });
    assert.strictEqual(again.status, 200);
    assert.strictEqual(calls.length, 1, 'publishNewAgreement ran once');
    assert.deepStrictEqual(again.body.agreementApproval, { ...record, lawyerReviewed: false, reviewedOn: null, note: 'Second review pending.' });
  } finally {
    settingsRouter._deps.templates = savedRouterDeps.templates;
    state.doc = freshDoc();
  }
});

t('approvalInput, legalDetailsStatus, offerDefaultsInput, alarmText (pure)', () => {
  const now = new Date('2026-12-17T15:00:00Z');
  const { approvalInput, legalDetailsStatus, offerDefaultsInput, alarmText } = settingsRouter;
  assert.deepStrictEqual(approvalInput({}, now), { value: { lawyerReviewed: false, reviewedOn: null, note: '' }, problems: [] });
  assert.deepStrictEqual(approvalInput({ reviewedOn: '2026-12-18' }, now).problems, [], 'a day ahead is allowed (time zones)');
  assert.deepStrictEqual(approvalInput({ reviewedOn: '2026-12-20' }, now).problems, [{ field: 'reviewedOn', message: 'The review date cannot be in the future.' }]);
  assert.deepStrictEqual(approvalInput({ reviewedOn: '17/12/2026' }, now).problems, [{ field: 'reviewedOn', message: 'The review date must be a date (YYYY-MM-DD).' }]);
  assert.deepStrictEqual(approvalInput({ note: 'x'.repeat(1001) }, now).problems, [{ field: 'note', message: 'The note must be at most 1000 characters.' }]);

  const ready = legalReadyDoc({ confirmed: true });
  assert.deepStrictEqual(pick(legalDetailsStatus(ready), ['missing', 'confirmed', 'canPublish']), { missing: [], confirmed: true, canPublish: true });
  ready.alarm.privacyContact = '   ';
  assert.deepStrictEqual(pick(legalDetailsStatus(ready), ['missing', 'labels', 'canPublish']), { missing: ['privacyContact'], labels: ['Privacy contact'], canPublish: false });
  assert.deepStrictEqual(Object.keys(settingsRouter.LEGAL_BRAND_FIELDS), ['legalName', 'address', 'phone', 'email', 'monitoringCentreName', 'monitoringCentrePhone']);

  assert.deepStrictEqual(offerDefaultsInput([]), { value: [] }, '[] = every enabled plan pre-ticked');
  assert.deepStrictEqual(offerDefaultsInput('basic'), { problem: 'Default plans must be a list of plan keys.' });
  assert.deepStrictEqual(offerDefaultsInput([1]), { problem: 'Default plans must be a list of plan keys.' });

  const subject = { label: 'DocuSign email subject', max: 100, placeholders: true };
  assert.deepStrictEqual(alarmText('Sign\nnow', subject), { value: 'Sign now' }, 'one line');
  assert.deepStrictEqual(alarmText('x'.repeat(101), subject), { problem: 'DocuSign email subject must be at most 100 characters.' });
  assert.deepStrictEqual(alarmText(null, subject), { value: '' });
  assert.deepStrictEqual(alarmText('', { label: 'False-alarm fee text', max: 600, required: true }), { problem: 'False-alarm fee text is required.' });
});

t('POST /test/resend: a sending-only Resend key (the check answers restricted) is reported as restricted, not as a failure (§11)', async () => {
  const realVerify = mailer.verifyFor;
  fakeProviders();
  try {
    Object.assign(env.resend, { apiKey: 're_test_key', from: 'no-reply@example.com', configured: true });
    mailer.verifyFor = async (module) => ({ ok: true, restricted: module === 'monitoring', message: 'This key can only send emails, so the domain check was skipped.' });
    const r = await request('POST', '/test/resend', { as: 'monManager', json: {} });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body, { ok: true, restricted: true, message: 'This key can only send emails, so the domain check was skipped.', provider: 'resend' });
    assert.strictEqual(state.doc.resendHealth.ok, true);
    mailer.verifyFor = async () => ({ ok: true, message: 'Resend is ready.' });
    assert.strictEqual((await request('POST', '/test/resend', { as: 'monManager', json: {} })).body.restricted, false, 'a full-access key');
  } finally {
    mailer.verifyFor = realVerify;
    noProviders();
    Object.assign(mailer._deps, savedMailerDeps);
    resend._deps.request = savedResendRequest;
  }
});

group('access fallbacks (track A modules missing)');
t('isMissingModule: only "this very module is missing", never a failure inside it', () => {
  const { isMissingModule } = settingsRouter;
  const missing = Object.assign(new Error("Cannot find module '../services/access'\nRequire stack:\n- /srv/server/src/routes/settings.js"), { code: 'MODULE_NOT_FOUND' });
  const nested = Object.assign(new Error("Cannot find module '../models/User'\nRequire stack:\n- /srv/server/src/services/access.js\n- /srv/server/src/routes/settings.js"), { code: 'MODULE_NOT_FOUND' });
  assert.strictEqual(isMissingModule(missing, '../services/access'), true);
  assert.strictEqual(isMissingModule(nested, '../services/access'), false, 'a broken access module is an error, not "everyone is an admin"');
  assert.strictEqual(isMissingModule(new SyntaxError('Unexpected token'), '../services/access'), false);
  assert.strictEqual(isMissingModule(null, '../services/access'), false);
  assert.deepStrictEqual(settingsRouter.FULL_ACCESS, { admin: true, modules: { appointments: 'manager', monitoring: 'manager' } });
});
t('the default accessFor is services/access.accessFor (inactive or unknown → nothing)', () => {
  const { accessFor } = savedRouterDeps;
  assert.deepStrictEqual(accessFor(USERS.admin), { admin: true, modules: { appointments: 'manager', monitoring: 'manager' } });
  assert.deepStrictEqual(accessFor(USERS.monStaff).modules, { appointments: 'none', monitoring: 'staff' });
  assert.deepStrictEqual(accessFor({ ...USERS.apptManager, active: false }).modules, { appointments: 'none', monitoring: 'none' });
  assert.deepStrictEqual(accessFor(undefined).modules, { appointments: 'none', monitoring: 'none' });
});
t('without middleware/auth.requireModule the guard lets the request through (and warns once)', async () => {
  const real = auth.requireModule;
  const warnings = [];
  const warn = console.warn;
  auth.requireModule = undefined;
  console.warn = (...a) => warnings.push(a.join(' '));
  try {
    const r = await request('POST', '/pause', { as: 'monStaff', json: { paused: false } });
    assert.strictEqual(r.status, 200, 'pass-through while the guard is not installed');
    await request('POST', '/reminders/pause', { as: 'monStaff', json: { paused: false } });
    assert.ok(warnings.filter((w) => /requireModule is missing/.test(w)).length <= 1, 'one warning at most');
  } finally {
    auth.requireModule = real;
    console.warn = warn;
  }
  assert.strictEqual((await request('POST', '/pause', { as: 'monStaff', json: { paused: false } })).status, 403, 'guarded again once installed');
});

t('teardown', async () => {
  Setting.getSingleton = savedStatics.getSingleton;
  Setting.findOne = savedStatics.findOne;
  BrandAsset.findOne = savedStatics.assetFindOne;
  AlarmContract.distinct = savedStatics.distinct;
  AlarmContract.exists = savedStatics.exists;
  Object.assign(settingsRouter._deps, savedRouterDeps);
  Object.assign(mailer._deps, savedMailerDeps);
  resend._deps.request = savedResendRequest;
  restoreEnv();
  await new Promise((resolve) => server.close(resolve));
});

module.exports = done();
