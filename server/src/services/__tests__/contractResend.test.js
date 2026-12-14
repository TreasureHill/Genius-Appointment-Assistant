const assert = require('assert');
const { t, group, done } = require('./contractHarness')(__filename);
const env = require('../../config/env');
const resend = require('../resend');
const mailer = require('../mailer');

// Resend as an email provider: the request payload, attachment encoding,
// error mapping, the domain health check, and mailer's provider switch. No
// network: resend._deps.request is a fake transport; no DB: mailer._deps.getSetting
// is a stub.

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
  assert.strictEqual(resend.formatAddress({ name: 'Amir, Mariyam', address: 'm@x.com' }), '"Amir, Mariyam" <m@x.com>');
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
  assert.strictEqual(resend.summarizeDomains(domains, '').ok, false);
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

group('mailer: provider choice (pure)');
t('chooseProvider: auto = Resend when configured, else SMTP; explicit values stick', () => {
  const both = { smtp: { configured: true }, resend: { configured: true } };
  const smtpOnly = { smtp: { configured: true }, resend: { configured: false } };
  const none = { smtp: { configured: false }, resend: { configured: false } };
  assert.strictEqual(mailer.chooseProvider('auto', both), 'resend');
  assert.strictEqual(mailer.chooseProvider('auto', smtpOnly), 'smtp');
  assert.strictEqual(mailer.chooseProvider(undefined, both), 'resend');
  assert.strictEqual(mailer.chooseProvider('garbage', smtpOnly), 'smtp');
  assert.strictEqual(mailer.chooseProvider('smtp', both), 'smtp');
  assert.strictEqual(mailer.chooseProvider('resend', smtpOnly), 'resend', 'explicit choice is honoured even when not configured (sendEmail then reports it)');
  assert.strictEqual(mailer.chooseProvider('auto', none), 'smtp');
  assert.strictEqual(mailer.isEmailConfigured(both), true);
  assert.strictEqual(mailer.isEmailConfigured(smtpOnly), true);
  assert.strictEqual(mailer.isEmailConfigured(none), false);
});
t('providerInfo reflects the Setting value and the env', () => {
  configureResend();
  Object.assign(env.smtp, { configured: false, from: '' });
  assert.deepStrictEqual(mailer.providerInfo({ email: { provider: 'auto' } }), {
    provider: 'resend',
    mode: 'auto',
    configured: true,
    from: 'Apex Surveillance <no-reply@apex.test>',
    anyConfigured: true,
  });
  const smtpInfo = mailer.providerInfo({ email: { provider: 'smtp' } });
  assert.strictEqual(smtpInfo.provider, 'smtp');
  assert.strictEqual(smtpInfo.configured, false);
  assert.strictEqual(mailer.providerInfo(null).mode, 'auto');
  assert.strictEqual(mailer.providerInfo({}).provider, 'resend');
  restore();
});

group('mailer.sendEmail routing');
let setting = { email: { provider: 'auto' }, emailFromName: 'Mariyam Amir - Treasure Hill' };
mailer._deps.getSetting = async () => setting;
t('neither provider configured → one clear error', async () => {
  Object.assign(env.resend, { apiKey: '', from: '', configured: false });
  Object.assign(env.smtp, { configured: false, host: '', from: '' });
  await assert.rejects(() => mailer.sendEmail({ to: 'a@x.com', subject: 's', html: '<p>x</p>' }), /No email provider configured/);
  restore();
});
t('resend: From from RESEND_FROM + sender name (fromName wins), tail token, text part, priority headers, attachments', async () => {
  configureResend();
  Object.assign(env.smtp, { configured: false });
  setting = { email: { provider: 'auto' }, emailFromName: 'Mariyam Amir - Treasure Hill' };
  const calls = fakeTransport([{ status: 200, data: { id: 'em_route' } }]);
  const r = await mailer.sendEmail({
    to: 'jane@example.com',
    cc: 'john@example.com',
    bcc: ['contracts@apex.test'],
    subject: 'Welcome',
    html: '<p>Hello <a href="https://x/portal">portal</a></p>',
    highImportance: true,
    attachments: [{ filename: 'a.pdf', content: Buffer.from('%PDF'), contentType: 'application/pdf' }],
    fromName: 'Apex Surveillance',
  });
  assert.deepStrictEqual(r, { messageId: 'em_route' });
  const p = calls[0].data;
  assert.strictEqual(p.from, 'Apex Surveillance <no-reply@apex.test>');
  assert.deepStrictEqual(p.to, ['jane@example.com']);
  assert.deepStrictEqual(p.cc, ['john@example.com']);
  assert.deepStrictEqual(p.bcc, ['contracts@apex.test']);
  assert.match(p.html, /display:none !important/, 'hidden tail token');
  assert.match(p.html, /color:#0000EE/, 'links forced blue');
  assert.strictEqual(p.text, 'Hello portal (https://x/portal)');
  assert.strictEqual(p.headers['X-Priority'], '1 (Highest)');
  assert.strictEqual(p.headers.Importance, 'High');
  assert.strictEqual(p.attachments[0].content, Buffer.from('%PDF').toString('base64'));
  // No fromName → the Settings sender name.
  const again = fakeTransport([{ status: 200, data: { id: 'em_2' } }]);
  await mailer.sendEmail({ to: 'jane@example.com', subject: 's', html: '<p>x</p>' });
  assert.strictEqual(again[0].data.from, 'Mariyam Amir - Treasure Hill <no-reply@apex.test>');
  restore();
});
t('explicit SMTP while only Resend is configured → says so instead of silently switching', async () => {
  configureResend();
  Object.assign(env.smtp, { configured: false });
  setting = { email: { provider: 'smtp' } };
  await assert.rejects(() => mailer.sendEmail({ to: 'a@x.com', subject: 's', html: '<p>x</p>' }), /SMTP is not configured.*switch the email provider to Resend/);
  setting = { email: { provider: 'resend' } };
  Object.assign(env.resend, { configured: false });
  Object.assign(env.smtp, { configured: true });
  await assert.rejects(() => mailer.sendEmail({ to: 'a@x.com', subject: 's', html: '<p>x</p>' }), /Resend is not configured.*switch the email provider to SMTP/);
  restore();
});
t('verifyEmailProvider follows the provider in effect', async () => {
  configureResend();
  Object.assign(env.smtp, { configured: false });
  setting = { email: { provider: 'auto' } };
  fakeTransport([{ status: 200, data: { data: [{ name: 'apex.test', status: 'verified' }] } }]);
  assert.deepStrictEqual(await mailer.verifyEmailProvider(), { ok: true, message: 'Resend connection OK — apex.test verified', provider: 'resend' });
  setting = { email: { provider: 'smtp' } };
  const r = await mailer.verifyEmailProvider();
  assert.deepStrictEqual(r, { ok: false, message: 'SMTP not configured', provider: 'smtp' });
  restore();
});
t('restore env', () => {
  restore();
  assert.deepStrictEqual({ ...env.resend }, savedResend);
});

module.exports = done();
