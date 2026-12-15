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
t('RESEND_FROM blank with SMTP_FROM set (config/env.js stands it in): no monitoring user sees the appointments mailbox or name; Test Resend is 503', async () => {
  const mailbox = 'Mariyam Amir - Treasure Hill <mariyama@treasurehill.test>';
  const savedProcessEnv = { RESEND_FROM: process.env.RESEND_FROM, SMTP_FROM: process.env.SMTP_FROM };
  const rec = fakeProviders();
  try {
    delete process.env.RESEND_FROM;
    process.env.SMTP_FROM = mailbox;
    Object.assign(env.smtp, { host: 'smtp.treasurehill.test', from: mailbox, configured: true });
    // What config/env.js builds from that .env with a RESEND_API_KEY.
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
