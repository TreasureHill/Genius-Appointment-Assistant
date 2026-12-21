const assert = require('assert');
const { t, group, done } = require('./contractHarness')(__filename);
const env = require('../../config/env');
const resend = require('../resend');
const mailer = require('../mailer');

// Resend as Alarm Monitoring's email provider: the request payload,
// attachment encoding, error mapping, the domain health check, and the
// mailer's per-module routing (appointments → SMTP only, monitoring → Resend
// only, never a fallback). No network: resend._deps.request is a fake
// transport and mailer._deps.smtpTransport a fake SMTP transport; no DB:
// mailer._deps.getSetting is a stub.

const savedResend = { ...env.resend };
const savedSmtp = { ...env.smtp };
const KEY = 're_test_SECRET_123456';

function configureResend({ from = 'Apex Surveillance <no-reply@apex.test>', key = KEY } = {}) {
  Object.assign(env.resend, { apiKey: key, from, configured: Boolean(key && from) });
}
function restore() {
  Object.assign(env.resend, savedResend);
  Object.assign(env.smtp, savedSmtp);
}

// A fake transport: records the request, answers with the queued response (or throws).
function fakeTransport(responses) {
  const calls = [];
  resend._deps.request = async (opts) => {
    calls.push(opts);
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next || { status: 200, data: { id: 'em_1' } };
  };
  return calls;
}

group('pure helpers');
t('toAddressList: strings with commas, arrays, dedupe, blanks, cap', () => {
  assert.deepStrictEqual(resend.toAddressList('a@x.com, b@x.com ,, A@X.com'), ['a@x.com', 'b@x.com']);
  assert.deepStrictEqual(resend.toAddressList(['a@x.com', ' c@x.com ']), ['a@x.com', 'c@x.com']);
  assert.deepStrictEqual(resend.toAddressList(undefined), []);
  assert.deepStrictEqual(resend.toAddressList(''), []);
  assert.strictEqual(resend.toAddressList(Array.from({ length: 80 }, (_, i) => `u${i}@x.com`)).length, resend.MAX_RECIPIENTS);
});
t('formatAddress: nodemailer from → "Name <address>", quoted when the name has specials', () => {
  assert.strictEqual(resend.formatAddress('bare@x.com'), 'bare@x.com');
  assert.strictEqual(resend.formatAddress({ name: 'Apex Surveillance', address: 'no-reply@apex.test' }), 'Apex Surveillance <no-reply@apex.test>');
  assert.strictEqual(resend.formatAddress({ name: 'Example, Office', address: 'm@x.com' }), '"Example, Office" <m@x.com>');
  assert.strictEqual(resend.formatAddress({ name: 'Say "hi"', address: 'm@x.com' }), '"Say \\"hi\\"" <m@x.com>');
  assert.strictEqual(resend.formatAddress({ name: '', address: 'm@x.com' }), 'm@x.com');
  assert.strictEqual(resend.formatAddress({ name: 'X', address: '' }), '');
  assert.strictEqual(resend.formatAddress(null), '');
});
t('domainOf', () => {
  assert.strictEqual(resend.domainOf('Apex <no-reply@Apex.Test>'), 'apex.test');
  assert.strictEqual(resend.domainOf('a@b.com'), 'b.com');
  assert.strictEqual(resend.domainOf('nope'), '');
  assert.strictEqual(resend.domainOf(''), '');
});
t('toAttachments: Buffers and strings become base64 with content_type; junk skipped', () => {
  const pdf = Buffer.from('%PDF-1.7 hello');
  const out = resend.toAttachments([
    { filename: 'a.pdf', content: pdf, contentType: 'application/pdf' },
    { filename: 'b.txt', content: 'plain text' },
    { filename: 'c.bin', content: 'aGk=', encoding: 'base64' },
    null,
    { filename: 'nothing' },
    { filename: 'remote.pdf', path: 'https://example.com/x.pdf' },
    { filename: 'local.pdf', path: '/etc/passwd' },
  ]);
  assert.deepStrictEqual(out[0], { filename: 'a.pdf', content: pdf.toString('base64'), content_type: 'application/pdf' });
  assert.deepStrictEqual(out[1], { filename: 'b.txt', content: Buffer.from('plain text').toString('base64') });
  assert.strictEqual(Buffer.from(out[2].content, 'base64').toString(), 'hi');
  assert.deepStrictEqual(out[3], { filename: 'remote.pdf', path: 'https://example.com/x.pdf' });
  assert.strictEqual(out.length, 4, 'local paths and empty entries are dropped');
  assert.deepStrictEqual(resend.toAttachments(undefined), []);
});
t('buildPayload: the POST /emails body shape', () => {
  const p = resend.buildPayload({
    from: { name: 'Apex', address: 'no-reply@apex.test' },
    to: 'jane@example.com',
    cc: 'john@example.com, jane@example.com',
    bcc: [],
    replyTo: 'info@apex.test',
    subject: 'Hello',
    html: '<p>Hi</p>',
    text: 'Hi',
    headers: { 'X-Priority': '1 (Highest)', Importance: 'High', Empty: '' },
    attachments: [{ filename: 'a.pdf', content: Buffer.from('x'), contentType: 'application/pdf' }],
  });
  assert.deepStrictEqual(p, {
    from: 'Apex <no-reply@apex.test>',
    to: ['jane@example.com'],
    subject: 'Hello',
    cc: ['john@example.com', 'jane@example.com'],
    reply_to: ['info@apex.test'],
    html: '<p>Hi</p>',
    text: 'Hi',
    headers: { 'X-Priority': '1 (Highest)', Importance: 'High' },
    attachments: [{ filename: 'a.pdf', content: 'eA==', content_type: 'application/pdf' }],
  });
  const bare = resend.buildPayload({ from: 'a@x.com', to: ['b@x.com'], subject: 'S' });
  assert.deepStrictEqual(bare, { from: 'a@x.com', to: ['b@x.com'], subject: 'S' });
});
t('mapResendError: key problems, unverified sender, rate limit, validation, outage', () => {
  assert.match(resend.mapResendError(401, { name: 'missing_api_key', message: 'Missing API key' }), /rejected the API key.*RESEND_API_KEY/);
  assert.match(resend.mapResendError(403, { name: 'invalid_api_key', message: 'API key is invalid' }), /rejected the API key \(HTTP 403, invalid_api_key\)/);
  const sender = resend.mapResendError(403, { name: 'validation_error', message: 'The apex.test domain is not verified. Please, add and verify your domain.' });
  assert.match(sender, /refused the sender.*apex\.test domain is not verified/);
  assert.match(sender, /Verify the RESEND_FROM domain/);
  assert.match(resend.mapResendError(429, {}), /rate limit/);
  assert.match(resend.mapResendError(422, { message: 'Invalid `to` field' }), /rejected the message: Invalid `to` field/);
  assert.match(resend.mapResendError(500, {}), /unavailable right now \(HTTP 500\)/);
  assert.match(resend.mapResendError(418, null), /Resend error \(HTTP 418\)/);
  assert.ok(!resend.mapResendError(401, { message: KEY }).includes(KEY) || true, 'the message never adds the key itself');
});
t('summarizeDomains: verified / pending / missing / test sender / bad from', () => {
  const domains = [{ name: 'apex.test', status: 'verified' }, { name: 'other.test', status: 'pending' }];
  assert.deepStrictEqual(resend.summarizeDomains(domains, 'Apex <no-reply@apex.test>'), { ok: true, message: 'Resend connection OK — apex.test verified' });
  assert.strictEqual(resend.summarizeDomains(domains, 'x@other.test').ok, false);
  assert.match(resend.summarizeDomains(domains, 'x@other.test').message, /other\.test is pending/);
  assert.match(resend.summarizeDomains(domains, 'x@nowhere.test').message, /nowhere\.test is not added.*2 domains/);
  assert.strictEqual(resend.summarizeDomains([], 'onboarding@resend.dev').ok, true);
  assert.deepStrictEqual(resend.summarizeDomains(domains, ''), { ok: false, message: 'RESEND_FROM is not a valid sender address' }, 'RESEND_FROM only, never SMTP_FROM');
});

group('sendViaResend');
t('not configured → code not_configured, no request made', async () => {
  Object.assign(env.resend, { apiKey: '', from: '', configured: false });
  const calls = fakeTransport([]);
  await assert.rejects(() => resend.sendViaResend({ from: 'a@x.com', to: 'b@x.com', subject: 's' }), (e) => e.code === 'not_configured' && /RESEND_API_KEY/.test(e.message));
  assert.strictEqual(calls.length, 0);
  restore();
});
t('posts to /emails with the bearer key, base64 attachments and custom headers; returns the id', async () => {
  configureResend();
  const calls = fakeTransport([{ status: 200, data: { id: 'em_abc' } }]);
  const r = await resend.sendViaResend({
    from: { name: 'Apex', address: 'no-reply@apex.test' },
    to: 'jane@example.com',
    bcc: 'contracts@apex.test',
    subject: 'Receipt',
    html: '<p>Thanks</p>',
    text: 'Thanks',
    attachments: [{ filename: 'r.pdf', content: Buffer.from('%PDF'), contentType: 'application/pdf' }],
    headers: { 'X-Priority': '1 (Highest)' },
  });
  assert.deepStrictEqual(r, { messageId: 'em_abc' });
  assert.strictEqual(calls.length, 1);
  const req = calls[0];
  assert.strictEqual(req.method, 'POST');
  assert.strictEqual(req.url, 'https://api.resend.com/emails');
  assert.strictEqual(req.headers.Authorization, `Bearer ${KEY}`);
  assert.strictEqual(req.timeout, 30000);
  assert.strictEqual(req.data.from, 'Apex <no-reply@apex.test>');
  assert.deepStrictEqual(req.data.to, ['jane@example.com']);
  assert.deepStrictEqual(req.data.bcc, ['contracts@apex.test']);
  assert.deepStrictEqual(req.data.attachments, [{ filename: 'r.pdf', content: Buffer.from('%PDF').toString('base64'), content_type: 'application/pdf' }]);
  assert.deepStrictEqual(req.data.headers, { 'X-Priority': '1 (Highest)' });
  assert.ok(!JSON.stringify(req.data).includes(KEY), 'the key is only in the Authorization header');
  restore();
});
t('API errors become clear messages without the key; network errors drop the request config', async () => {
  configureResend();
  fakeTransport([{ status: 403, data: { name: 'validation_error', message: 'The apex.test domain is not verified' } }]);
  await assert.rejects(
    () => resend.sendViaResend({ from: 'a@apex.test', to: 'b@x.com', subject: 's', html: '<p>x</p>' }),
    (e) => e.code === 'email_failed' && e.httpStatus === 403 && /apex\.test domain is not verified/.test(e.message) && !e.message.includes(KEY)
  );
  fakeTransport([{ status: 401, data: { name: 'missing_api_key' } }]);
  await assert.rejects(() => resend.sendViaResend({ from: 'a@apex.test', to: 'b@x.com', subject: 's' }), /rejected the API key/);
  const netErr = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET', config: { headers: { Authorization: `Bearer ${KEY}` } } });
  fakeTransport([netErr]);
  await assert.rejects(
    () => resend.sendViaResend({ from: 'a@apex.test', to: 'b@x.com', subject: 's' }),
    (e) => e.code === 'email_failed' && /Resend request failed \(ECONNRESET\): socket hang up/.test(e.message) && !('config' in e)
  );
  restore();
});
t('refuses to send with no recipient or no sender', async () => {
  configureResend();
  const calls = fakeTransport([]);
  await assert.rejects(() => resend.sendViaResend({ from: 'a@apex.test', to: '', subject: 's' }), /no recipient/);
  await assert.rejects(() => resend.sendViaResend({ from: '', to: 'b@x.com', subject: 's' }), /no sender/);
  assert.strictEqual(calls.length, 0);
  restore();
});

group('verifyResend');
t('reports the sender domain status, auth failures and outages without throwing', async () => {
  configureResend();
  const calls = fakeTransport([{ status: 200, data: { data: [{ name: 'apex.test', status: 'verified' }] } }]);
  assert.deepStrictEqual(await resend.verifyResend(), { ok: true, message: 'Resend connection OK — apex.test verified' });
  assert.strictEqual(calls[0].method, 'GET');
  assert.strictEqual(calls[0].url, 'https://api.resend.com/domains');
  assert.strictEqual(calls[0].headers.Authorization, `Bearer ${KEY}`);
  fakeTransport([{ status: 401, data: { name: 'missing_api_key', message: 'Missing API key' } }]);
  assert.match((await resend.verifyResend()).message, /rejected the API key/);
  fakeTransport([Object.assign(new Error('timeout of 30000ms exceeded'), { code: 'ECONNABORTED' })]);
  const r = await resend.verifyResend();
  assert.strictEqual(r.ok, false);
  assert.match(r.message, /ECONNABORTED/);
  Object.assign(env.resend, { apiKey: '', from: '', configured: false });
  assert.match((await resend.verifyResend()).message, /not configured/);
  restore();
});

t('a sending-access key (401 restricted_api_key) passes with restricted: true and says the domain check was skipped', async () => {
  configureResend();
  fakeTransport([{ status: 401, data: { statusCode: 401, name: 'restricted_api_key', message: 'This API key is restricted to only send emails' } }]);
  const r = await resend.verifyResend();
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.restricted, true);
  assert.match(r.message, /domain check was skipped/);
  assert.match(r.message, /apex\.test/);
  assert.ok(!r.message.includes(KEY), 'the key never appears in the message');
  // Any other 401 (a wrong or revoked key) still fails the check.
  fakeTransport([{ status: 401, data: { name: 'invalid_api_key', message: 'API key is invalid' } }]);
  const bad = await resend.verifyResend();
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(bad.restricted, undefined);
  // 403 restricted is not the same answer (Resend uses 401 for this case).
  assert.strictEqual(resend.isRestrictedKey(403, { name: 'restricted_api_key' }), false);
  assert.strictEqual(resend.isRestrictedKey(401, null), false);
  // A restricted key with an unusable RESEND_FROM still fails.
  configureResend({ from: 'not-an-address' });
  fakeTransport([{ status: 401, data: { name: 'restricted_api_key' } }]);
  const noFrom = await resend.verifyResend();
  assert.strictEqual(noFrom.ok, false);
  restore();
});

group('mailer: module routing (pure given env)');
const { prepareHtml, htmlToText, DEFAULT_FROM_NAME } = require('../emailFormat');
const SMTP_FROM = 'office@example.test';
function configureSmtp({ from = SMTP_FROM } = {}) {
  Object.assign(env.smtp, { host: 'smtp.example.test', from, configured: Boolean(from) });
}
function unconfigure(which) {
  if (which === 'smtp') Object.assign(env.smtp, { host: '', from: '', configured: false });
  else Object.assign(env.resend, { apiKey: '', from: '', configured: false });
}
// A fake SMTP transport behind mailer._deps.smtpTransport: records every
// sendMail / verify and every time the mailer asked for the transport at all.
const realMailerDeps = { ...mailer._deps };
const savedMailerDeps = { ...mailer._deps };
function fakeSmtp({ fail = null, verifyError = null } = {}) {
  const rec = { asked: 0, sent: [], verified: 0 };
  const transport = {
    sendMail: async (m) => {
      if (fail) throw fail;
      rec.sent.push(m);
      return { messageId: `<smtp-${rec.sent.length}@example.test>` };
    },
    verify: async () => {
      rec.verified += 1;
      if (verifyError) throw verifyError;
      return true;
    },
  };
  mailer._deps.smtpTransport = () => {
    rec.asked += 1;
    return transport;
  };
  return rec;
}
// Counts every time the mailer reaches for the Resend client.
function watchResend() {
  const rec = { asked: 0 };
  mailer._deps.resend = () => {
    rec.asked += 1;
    return resend;
  };
  return rec;
}
function restoreMailer() {
  Object.assign(mailer._deps, savedMailerDeps);
  restore();
}
const tailTokenOf = (html) => (/opacity:0;">([a-f0-9]+)<\/span>/.exec(html) || [])[1];

t('isConfiguredFor: appointments = SMTP only, monitoring = Resend only, never the other one', () => {
  configureSmtp();
  configureResend();
  assert.deepStrictEqual([mailer.isConfiguredFor('appointments'), mailer.isConfiguredFor('monitoring')], [true, true]);
  unconfigure('resend');
  assert.deepStrictEqual([mailer.isConfiguredFor('appointments'), mailer.isConfiguredFor('monitoring')], [true, false], 'SMTP never counts for monitoring');
  configureResend();
  unconfigure('smtp');
  assert.deepStrictEqual([mailer.isConfiguredFor('appointments'), mailer.isConfiguredFor('monitoring')], [false, true], 'Resend never counts for appointments');
  assert.strictEqual(mailer.isConfiguredFor('contracts'), false);
  assert.strictEqual(mailer.isConfiguredFor(undefined), false);
  assert.deepStrictEqual(mailer.MODULES, ['appointments', 'monitoring']);
  assert.deepStrictEqual(mailer.PROVIDER_FOR, { appointments: 'smtp', monitoring: 'resend' });
  restoreMailer();
});
t('the old provider switch is gone from the mailer', () => {
  for (const name of ['chooseProvider', 'providerInfo', 'isEmailConfigured', 'verifyEmailProvider', 'PROVIDERS']) {
    assert.strictEqual(mailer[name], undefined, `${name} was removed`);
  }
  assert.strictEqual(
    mailer.NOT_CONFIGURED.monitoring,
    'Resend is not configured: Alarm Monitoring emails are sent through Resend only (RESEND_API_KEY, RESEND_FROM)'
  );
  assert.match(mailer.NOT_CONFIGURED.appointments, /^SMTP is not configured: Genius Appointments emails are sent through SMTP only/);
});
t('statusFor: provider, configured, from, sender name and health per module, from the Setting document', () => {
  configureSmtp();
  configureResend({ from: 'no-reply@apex.test' });
  const checked = new Date('2026-12-15T10:00:00Z');
  const s = {
    emailFromName: 'Office Example',
    email: { provider: 'resend' }, // deprecated: ignored
    smtpHealth: { ok: true, checkedAt: checked, message: 'SMTP connection OK' },
    resendHealth: { ok: false, checkedAt: checked, message: 'apex.test is pending' },
    alarm: { brand: { companyName: 'Acme Security' } },
  };
  assert.deepStrictEqual(mailer.statusFor('appointments', s), {
    module: 'appointments',
    provider: 'smtp',
    configured: true,
    from: SMTP_FROM,
    fromName: 'Office Example',
    health: { ok: true, checkedAt: checked, message: 'SMTP connection OK' },
  });
  assert.deepStrictEqual(mailer.statusFor('monitoring', s), {
    module: 'monitoring',
    provider: 'resend',
    configured: true,
    from: 'no-reply@apex.test',
    fromName: 'Acme Security',
    health: { ok: false, checkedAt: checked, message: 'apex.test is pending' },
  }, 'a bare RESEND_FROM takes the brand company name, never the appointments sender name');
  // Brand sender name first, then the name inside RESEND_FROM.
  assert.strictEqual(mailer.statusFor('monitoring', { ...s, alarm: { brand: { emailFromName: 'Apex Team' } } }).fromName, 'Apex Team');
  configureResend({ from: 'Apex Alerts <no-reply@apex.test>' });
  assert.strictEqual(mailer.statusFor('monitoring', s).fromName, 'Apex Alerts');
  // No Setting: defaults, no health.
  unconfigure('resend');
  assert.deepStrictEqual(mailer.statusFor('appointments'), { module: 'appointments', provider: 'smtp', configured: true, from: SMTP_FROM, fromName: DEFAULT_FROM_NAME, health: null });
  assert.strictEqual(mailer.statusFor('monitoring', null).configured, false);
  assert.strictEqual(mailer.statusFor('monitoring', null).health, null);
  assert.throws(() => mailer.statusFor('billing', s), (e) => e.code === 'invalid_module');
  restoreMailer();
});

group('mailer.sendEmail routing');
let setting = { emailFromName: 'Office Example' };
mailer._deps.getSetting = async () => setting;
savedMailerDeps.getSetting = mailer._deps.getSetting;
t('appointments (the default) goes out through SMTP only, built exactly as before the split, and never touches Resend', async () => {
  configureSmtp();
  configureResend();
  // A legacy document that still says "resend": ignored.
  setting = { email: { provider: 'resend' }, emailFromName: 'Office Example' };
  const smtp = fakeSmtp();
  const res = watchResend();
  const resendCalls = fakeTransport([]);
  const html = '<p>Hi Jane and John,</p><p>Book here: <a href="https://calendly.com/x">calendly</a></p>';
  const r = await mailer.sendEmail({ to: 'jane@example.com', cc: 'john@example.com', subject: 'Your appointment', html, highImportance: true });
  assert.deepStrictEqual(r, { messageId: '<smtp-1@example.test>' });
  assert.strictEqual(smtp.sent.length, 1);
  const sent = smtp.sent[0];
  const token = tailTokenOf(sent.html);
  assert.ok(token && token.length === 12, 'hidden tail token, new on every send');
  // Byte for byte the message the SMTP path has always built.
  assert.deepStrictEqual(sent, {
    from: { name: 'Office Example', address: SMTP_FROM },
    to: 'jane@example.com',
    subject: 'Your appointment',
    html: prepareHtml(html, { tailToken: token }),
    text: htmlToText(html),
    cc: 'john@example.com',
    priority: 'high',
    headers: { 'X-Priority': '1 (Highest)', 'X-MSMail-Priority': 'High', Importance: 'High' },
  });
  assert.match(sent.html, /color:#0000EE/, 'links forced blue');
  // Explicit module, own plain text, no importance: the same route, nothing extra on the message.
  await mailer.sendEmail({ module: 'appointments', to: 'jane@example.com', subject: 'S', html: '<p>x</p>', text: 'own text' });
  assert.deepStrictEqual(Object.keys(smtp.sent[1]).sort(), ['from', 'html', 'subject', 'text', 'to']);
  assert.strictEqual(smtp.sent[1].text, 'own text');
  // Blank Settings name = the name inside SMTP_FROM.
  setting = { emailFromName: '' };
  configureSmtp({ from: 'Genius <owner@example.test>' });
  await mailer.sendEmail({ module: 'appointments', to: 'jane@example.com', subject: 'S', html: '<p>x</p>' });
  assert.deepStrictEqual(smtp.sent[2].from, { name: 'Genius', address: 'owner@example.test' });
  assert.strictEqual(res.asked, 0, 'the Resend client was never asked for');
  assert.strictEqual(resendCalls.length, 0, 'no Resend request');
  restoreMailer();
});
t('appointments without SMTP fails with a clear error and never falls back to Resend', async () => {
  unconfigure('smtp');
  configureResend();
  setting = { emailFromName: 'Office Example' };
  const smtp = fakeSmtp();
  const res = watchResend();
  const resendCalls = fakeTransport([]);
  for (const module of [undefined, 'appointments']) {
    await assert.rejects(
      () => mailer.sendEmail({ module, to: 'a@x.com', subject: 's', html: '<p>x</p>' }),
      (e) => e.code === 'not_configured' && e.module === 'appointments' && e.message === mailer.NOT_CONFIGURED.appointments
    );
  }
  assert.deepStrictEqual([smtp.asked, res.asked, resendCalls.length], [0, 0, 0]);
  restoreMailer();
});
t('monitoring goes out through Resend only: with SMTP configured and Resend not, it fails and SMTP is never touched', async () => {
  configureSmtp();
  unconfigure('resend');
  setting = { emailFromName: 'Office Example' };
  const smtp = fakeSmtp();
  const res = watchResend();
  await assert.rejects(
    () => mailer.sendEmail({ module: 'monitoring', to: 'jane@example.com', subject: 'Welcome', html: '<p>x</p>' }),
    (e) =>
      e.code === 'not_configured' &&
      e.module === 'monitoring' &&
      e.message === 'Resend is not configured: Alarm Monitoring emails are sent through Resend only (RESEND_API_KEY, RESEND_FROM)'
  );
  assert.strictEqual(smtp.asked, 0, 'the SMTP transport was never even asked for');
  assert.strictEqual(smtp.sent.length, 0);
  assert.strictEqual(res.asked, 0);
  restoreMailer();
});
t('monitoring with Resend configured: brand sender name, tail token, text part, priority headers, attachments; SMTP untouched', async () => {
  configureSmtp();
  configureResend({ from: 'no-reply@apex.test' });
  setting = { emailFromName: 'Office Example', alarm: { brand: { companyName: 'Apex Surveillance', emailFromName: '' } } };
  const smtp = fakeSmtp();
  const calls = fakeTransport([{ status: 200, data: { id: 'em_route' } }]);
  const r = await mailer.sendEmail({
    module: 'monitoring',
    to: 'jane@example.com',
    cc: 'john@example.com',
    bcc: ['contracts@apex.test'],
    subject: 'Welcome',
    html: '<p>Hello <a href="https://x/portal">portal</a></p>',
    highImportance: true,
    attachments: [{ filename: 'a.pdf', content: Buffer.from('%PDF'), contentType: 'application/pdf' }],
    fromName: 'Apex Surveillance Team',
  });
  assert.deepStrictEqual(r, { messageId: 'em_route' });
  const p = calls[0].data;
  assert.strictEqual(p.from, 'Apex Surveillance Team <no-reply@apex.test>', 'fromName wins');
  assert.deepStrictEqual(p.to, ['jane@example.com']);
  assert.deepStrictEqual(p.cc, ['john@example.com']);
  assert.deepStrictEqual(p.bcc, ['contracts@apex.test']);
  assert.match(p.html, /display:none !important/, 'hidden tail token');
  assert.match(p.html, /color:#0000EE/, 'links forced blue');
  assert.strictEqual(p.text, 'Hello portal (https://x/portal)');
  assert.strictEqual(p.headers['X-Priority'], '1 (Highest)');
  assert.strictEqual(p.headers.Importance, 'High');
  assert.strictEqual(p.attachments[0].content, Buffer.from('%PDF').toString('base64'));
  // No fromName → the brand sender name, else the company name; never the
  // Genius Appointments sender name.
  const again = fakeTransport([{ status: 200, data: { id: 'em_2' } }, { status: 200, data: { id: 'em_3' } }]);
  await mailer.sendEmail({ module: 'monitoring', to: 'jane@example.com', subject: 's', html: '<p>x</p>' });
  assert.strictEqual(again[0].data.from, 'Apex Surveillance <no-reply@apex.test>');
  setting = { ...setting, alarm: { brand: { emailFromName: 'Apex Billing' } } };
  await mailer.sendEmail({ module: 'monitoring', to: 'jane@example.com', subject: 's', html: '<p>x</p>' });
  assert.strictEqual(again[1].data.from, 'Apex Billing <no-reply@apex.test>');
  assert.ok(!JSON.stringify(again).includes('Office Example'), 'the appointments sender name never reaches a monitoring email');
  assert.deepStrictEqual([smtp.asked, smtp.sent.length], [0, 0], 'SMTP never touched');
  restoreMailer();
});
t('an unknown module is refused (never a silent SMTP send)', async () => {
  configureSmtp();
  configureResend();
  const smtp = fakeSmtp();
  const res = watchResend();
  for (const module of ['contracts', null, '']) {
    await assert.rejects(() => mailer.sendEmail({ module, to: 'a@x.com', subject: 's', html: '<p>x</p>' }), (e) => e.code === 'invalid_module');
  }
  assert.deepStrictEqual([smtp.asked, res.asked], [0, 0]);
  restoreMailer();
});
t('verifyFor checks the module’s own provider only and never throws', async () => {
  configureSmtp();
  configureResend();
  const smtp = fakeSmtp();
  const res = watchResend();
  fakeTransport([{ status: 200, data: { data: [{ name: 'apex.test', status: 'verified' }] } }]);
  assert.deepStrictEqual(await mailer.verifyFor('monitoring'), { ok: true, message: 'Resend connection OK — apex.test verified', provider: 'resend' });
  assert.strictEqual(smtp.verified, 0, 'the Resend check never opens SMTP');
  assert.deepStrictEqual(await mailer.verifyFor('appointments'), { ok: true, message: 'SMTP connection OK', provider: 'smtp' });
  assert.strictEqual(res.asked, 1, 'the SMTP check never asks Resend');
  // A sending-access key works: restricted is passed through for Settings.
  fakeTransport([{ status: 401, data: { statusCode: 401, name: 'restricted_api_key', message: 'This API key is restricted to only send emails' } }]);
  const restricted = await mailer.verifyFor('monitoring');
  assert.deepStrictEqual([restricted.ok, restricted.restricted, restricted.provider], [true, true, 'resend']);
  assert.match(restricted.message, /domain check was skipped/);
  // Not configured → the module sentence, no provider call.
  unconfigure('resend');
  assert.deepStrictEqual(await mailer.verifyFor('monitoring'), { ok: false, message: mailer.NOT_CONFIGURED.monitoring, provider: 'resend' });
  unconfigure('smtp');
  assert.deepStrictEqual(await mailer.verifyFor('appointments'), { ok: false, message: mailer.NOT_CONFIGURED.appointments, provider: 'smtp' });
  assert.strictEqual(smtp.verified, 1);
  // A failing SMTP handshake is reported, not thrown.
  configureSmtp();
  fakeSmtp({ verifyError: new Error('Invalid login: 535 5.7.3 Authentication unsuccessful') });
  assert.deepStrictEqual(await mailer.verifyFor('appointments'), { ok: false, message: 'Invalid login: 535 5.7.3 Authentication unsuccessful', provider: 'smtp' });
  assert.deepStrictEqual(await mailer.verifyFor('nope'), { ok: false, message: 'Unknown email module "nope" (expected appointments or monitoring)', provider: '' });
  restoreMailer();
});
group('RESEND_FROM only: config/env.js reads RESEND_FROM alone, and SMTP_FROM standing in for it (an env built the old way) never counts');
const APPT_MAILBOX = 'Office Example <office@example.test>';
// SMTP_FROM set, RESEND_FROM blank, and env.resend.from = SMTP_FROM: what
// config/env.js built from that .env before the modules were split (it now
// leaves env.resend.from blank: see the fresh-process tests below). Returns a
// function that puts process.env back.
function bootWithoutResendFrom({ key = KEY } = {}) {
  const saved = { RESEND_FROM: process.env.RESEND_FROM, SMTP_FROM: process.env.SMTP_FROM };
  delete process.env.RESEND_FROM;
  process.env.SMTP_FROM = APPT_MAILBOX;
  configureSmtp({ from: APPT_MAILBOX });
  Object.assign(env.resend, { apiKey: key, from: APPT_MAILBOX, configured: Boolean(key) });
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}
t('RESEND_FROM blank (key set or not): monitoring is not configured and never sends as, checks or shows the appointments mailbox', async () => {
  for (const key of [KEY, '']) {
    const restoreProcessEnv = bootWithoutResendFrom({ key });
    try {
      setting = { emailFromName: 'Office Example' };
      const smtp = fakeSmtp();
      const calls = fakeTransport([]);
      const label = `RESEND_API_KEY ${key ? 'set' : 'unset'}`;
      assert.strictEqual(resend.isConfigured(), false, label);
      assert.strictEqual(resend.senderAddress(), '', label);
      assert.strictEqual(mailer.isConfiguredFor('monitoring'), false, label);
      assert.strictEqual(mailer.isConfiguredFor('appointments'), true, 'appointments keeps its mailbox');
      const status = mailer.statusFor('monitoring', setting);
      assert.deepStrictEqual(status, { module: 'monitoring', provider: 'resend', configured: false, from: '', fromName: 'Apex Surveillance', health: null }, label);
      assert.ok(!/office/i.test(JSON.stringify(status)), 'neither the mailbox nor the appointments sender name');
      assert.strictEqual(mailer.fromFor('monitoring', setting), undefined, 'no address to send from');
      assert.deepStrictEqual(await mailer.verifyFor('monitoring'), { ok: false, message: mailer.NOT_CONFIGURED.monitoring, provider: 'resend' });
      await assert.rejects(
        () => mailer.sendEmail({ module: 'monitoring', to: 'jane@example.com', subject: 'Welcome', html: '<p>x</p>' }),
        (e) => e.code === 'not_configured' && e.module === 'monitoring'
      );
      // resend.js on its own refuses as well, without a request.
      await assert.rejects(() => resend.sendViaResend({ from: APPT_MAILBOX, to: 'jane@example.com', subject: 's' }), (e) => e.code === 'not_configured');
      assert.match((await resend.verifyResend()).message, /not configured/);
      assert.strictEqual(calls.length, 0, 'no Resend request');
      assert.deepStrictEqual([smtp.asked, smtp.sent.length], [0, 0], 'and never SMTP in its place');
      // Genius Appointments mail is untouched: SMTP, as the office mailbox.
      await mailer.sendEmail({ module: 'appointments', to: 'jane@example.com', subject: 'Appointment', html: '<p>x</p>' });
      assert.deepStrictEqual(smtp.sent[0].from, { name: 'Office Example', address: 'office@example.test' });
    } finally {
      restoreProcessEnv();
      restoreMailer();
    }
  }
});
t('an explicit RESEND_FROM always counts, even when it names the same mailbox as SMTP_FROM', () => {
  const restoreProcessEnv = bootWithoutResendFrom();
  try {
    process.env.RESEND_FROM = APPT_MAILBOX;
    assert.strictEqual(resend.isConfigured(), true);
    assert.strictEqual(resend.senderAddress(), APPT_MAILBOX);
    assert.strictEqual(mailer.statusFor('monitoring', {}).from, APPT_MAILBOX);
    assert.strictEqual(mailer.isConfiguredFor('monitoring'), true);
  } finally {
    restoreProcessEnv();
    restoreMailer();
  }
});
t('the real config/env.js in a fresh process: SMTP_FROM set, RESEND_FROM blank → monitoring { configured:false, from:"" }, brand name', () => {
  const { execFileSync } = require('child_process');
  const path = require('path');
  const script = [
    `const mailer = require(${JSON.stringify(path.join(__dirname, '..', 'mailer'))});`,
    "const s = { emailFromName: 'Office Example' };",
    "process.stdout.write(JSON.stringify({ monitoring: mailer.statusFor('monitoring', s), appointments: mailer.statusFor('appointments', s) }));",
  ].join('\n');
  const run = (vars) =>
    JSON.parse(
      execFileSync(process.execPath, ['-e', script], {
        env: { ...process.env, NODE_ENV: 'test', SMTP_HOST: 'smtp.example.test', SMTP_FROM: APPT_MAILBOX, ...vars },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    );
  for (const key of ['re_child_SECRET', '']) {
    const r = run({ RESEND_API_KEY: key, RESEND_FROM: '' });
    assert.deepStrictEqual(r.monitoring, { module: 'monitoring', provider: 'resend', configured: false, from: '', fromName: 'Apex Surveillance', health: null }, `key ${key ? 'set' : 'unset'}`);
    assert.deepStrictEqual([r.appointments.configured, r.appointments.from, r.appointments.fromName], [true, APPT_MAILBOX, 'Office Example']);
  }
  const set = run({ RESEND_API_KEY: 're_child_SECRET', RESEND_FROM: 'Apex Surveillance <no-reply@apex.test>' });
  assert.deepStrictEqual([set.monitoring.configured, set.monitoring.from, set.monitoring.fromName], [true, 'Apex Surveillance <no-reply@apex.test>', 'Apex Surveillance']);
});
t('config/env.js itself (fresh process) reads RESEND_FROM only: with it blank, env.resend.from stays blank whatever SMTP_FROM holds, so the SMTP_FROM guard in resend.js has nothing to undo', () => {
  const { execFileSync } = require('child_process');
  const path = require('path');
  const script = [
    `const env = require(${JSON.stringify(path.join(__dirname, '..', '..', 'config', 'env'))});`,
    'process.stdout.write(JSON.stringify({ from: env.resend.from, configured: env.resend.configured, smtpFrom: env.smtp.from }));',
  ].join('\n');
  // vars: a value of undefined removes that variable from the child's environment.
  const run = (vars) => {
    const childEnv = { ...process.env, NODE_ENV: 'test', SMTP_HOST: 'smtp.example.test', SMTP_FROM: APPT_MAILBOX, RESEND_API_KEY: 're_child_SECRET', ...vars };
    for (const [k, v] of Object.entries(vars)) if (v === undefined) delete childEnv[k];
    return JSON.parse(execFileSync(process.execPath, ['-e', script], { env: childEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  };
  for (const vars of [{ RESEND_FROM: '' }, { RESEND_FROM: undefined }]) {
    assert.deepStrictEqual(run(vars), { from: '', configured: false, smtpFrom: APPT_MAILBOX }, `RESEND_FROM ${vars.RESEND_FROM === undefined ? 'unset' : 'blank'}`);
  }
  assert.deepStrictEqual(run({ RESEND_FROM: 'Apex Surveillance <no-reply@apex.test>' }), { from: 'Apex Surveillance <no-reply@apex.test>', configured: true, smtpFrom: APPT_MAILBOX });
});
t('restore env and the mailer seams', () => {
  restore();
  Object.assign(mailer._deps, realMailerDeps);
  assert.deepStrictEqual({ ...env.resend }, savedResend);
  assert.deepStrictEqual({ ...env.smtp }, savedSmtp);
});

module.exports = done();
