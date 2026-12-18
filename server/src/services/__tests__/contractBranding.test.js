/**
 * Branding + monitoring settings (S1): brandFor defaults / overrides /
 * phoneDigits, validateBrandInput, the pure settings validators and view
 * (validateAlarmInput, alarmView, emailView, logo sniffing), the public logo
 * route over HTTP (bundled PNG, ETag / 304), the Stripe catalog gate against
 * CONFIGURED packages, and stripeBootstrap.syncCatalog against a fake Stripe
 * client. No DB (mongoose is never connected → the bundled logo), no network.
 */
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const express = require('express');
const { t, group, done } = require('./contractHarness')(__filename);
const branding = require('../contracts/branding');
const pricing = require('../contracts/pricing');
const stripeClient = require('../contracts/stripeClient');
const env = require('../../config/env');
const settingsRouter = require('../../routes/settings');
const brandRouter = require('../../routes/brand');
const bootstrap = require('../../scripts/stripeBootstrap');
const { Binary } = require('mongoose').mongo;
const zlib = require('zlib');
const templateDefaults = require('../contracts/templateDefaults');
const documentPdf = require('../contracts/documentPdf');
const agreementPdf = require('../contracts/agreementPdf');
const templates = require('../contracts/templates');
const emails = require('../contracts/emails');

const { validateAlarmInput, alarmView, emailView, sniffImage, svgProblems } = settingsRouter;
// The signing-form capability is read from signers.js; pin it per test so the
// assertions hold whether or not that module has grown ANCHORS.packageFor yet.
const withSignable = async (keys, fn) => {
  const saved = settingsRouter._deps.signableKeys;
  settingsRouter._deps.signableKeys = () => keys;
  try {
    return await fn();
  } finally {
    settingsRouter._deps.signableKeys = saved;
  }
};

group('brandFor');
t('no setting → the Apex defaults, complete, with derived phoneHref / websiteUrl', () => {
  for (const input of [null, undefined, {}, { alarm: {} }, { alarm: { brand: {} } }]) {
    const b = branding.brandFor(input);
    assert.strictEqual(b.companyName, 'Apex Surveillance');
    assert.strictEqual(b.phone, '1-844-420-APEX (2739)');
    assert.strictEqual(b.phoneDigits, '18444202739');
    assert.strictEqual(b.phoneHref, 'tel:+18444202739');
    assert.strictEqual(b.email, 'Info@apexsurveillance.com');
    assert.strictEqual(b.websiteUrl, 'https://apexsurveillance.com');
    assert.strictEqual(b.primaryColor, '#F5A800');
    assert.strictEqual(b.emergencyNumber, '911');
    assert.strictEqual(b.portalTitle, 'Homeowner portal');
    assert.strictEqual(b.address, '');
    for (const k of Object.keys(branding.DEFAULT_BRAND)) assert.ok(typeof b[k] === 'string', `${k} is a string`);
  }
});
t('stored fields override, blanks fall back, whitespace is trimmed; works for a Setting-like doc and a bare brand', () => {
  const stored = { companyName: '  Acme Security ', tagline: '', phone: '(416) 555-0100', email: 'hi@acme.ca', primaryColor: '#123456', website: 'https://acme.ca/' };
  const fromSetting = branding.brandFor({ alarm: { brand: stored } });
  const fromDoc = branding.brandFor({ alarm: { toObject: () => ({ brand: stored }) } });
  const bare = branding.brandFor(stored);
  for (const b of [fromSetting, fromDoc, bare]) {
    assert.strictEqual(b.companyName, 'Acme Security');
    assert.strictEqual(b.tagline, 'Professional alarm monitoring', 'blank = default');
    assert.strictEqual(b.phone, '(416) 555-0100');
    assert.strictEqual(b.phoneDigits, '4165550100', 'digits follow a custom phone');
    assert.strictEqual(b.email, 'hi@acme.ca');
    assert.strictEqual(b.websiteUrl, 'https://acme.ca/');
    assert.strictEqual(b.monitoringCentreName, 'Apex Monitoring');
  }
});
t('explicit phoneDigits win; vanity letters are mapped when the digits alone are too short', () => {
  assert.strictEqual(branding.brandFor({ alarm: { brand: { phone: '1-800-FLOWERS', phoneDigits: '+1 (800) 356-9377' } } }).phoneDigits, '18003569377');
  // A hydrated Setting carries the schema-default digits: a custom phone must still win over them.
  const Setting = require('../../models/Setting');
  const hydrated = new Setting({ alarm: { brand: { phone: '(416) 555-0100' } } });
  assert.strictEqual(hydrated.alarm.brand.phoneDigits, '18444202739', 'the schema default is present');
  assert.strictEqual(branding.brandFor(hydrated).phoneDigits, '4165550100');
  assert.strictEqual(branding.brandFor(new Setting({})).phoneDigits, '18444202739');
  assert.strictEqual(branding.brandFor(new Setting({ alarm: { brand: { phone: '(416) 555-0100', phoneDigits: '14165550100' } } })).phoneDigits, '14165550100');
  assert.strictEqual(branding.brandFor({ alarm: { brand: { phone: 'call us', phoneDigits: '' } } }).phoneDigits, '18444202739', 'nothing dialable → default digits');
  assert.strictEqual(branding.phoneDigitsFrom('1-844-420-APEX'), '18444202739');
  assert.strictEqual(branding.phoneDigitsFrom('1-844-420-APEX (2739)'), '18444202739');
  assert.strictEqual(branding.phoneDigitsFrom('+1 647 555 0199'), '16475550199');
  assert.strictEqual(branding.phoneDigitsFrom(''), '');
  assert.strictEqual(branding.websiteUrl('example.com'), 'https://example.com');
  assert.strictEqual(branding.websiteUrl('http://example.com'), 'http://example.com');
  assert.strictEqual(branding.websiteUrl(''), '');
});

group('validateBrandInput');
t('cleans known fields only; colours normalised; blanks allowed (= default)', () => {
  const { brand, problems } = branding.validateBrandInput({
    companyName: ' Acme ',
    primaryColor: '#abc',
    darkColor: '#0b0b0b',
    email: 'Hi@Acme.ca',
    tagline: '',
    logoAsset: 'evil',
    bogus: 'x',
    phoneDigits: '+1 (416) 555-0100',
    emergencyNumber: '911',
  });
  assert.deepStrictEqual(problems, []);
  assert.deepStrictEqual(brand, {
    companyName: 'Acme',
    primaryColor: '#AABBCC',
    darkColor: '#0B0B0B',
    email: 'Hi@Acme.ca',
    tagline: '',
    phoneDigits: '14165550100',
    emergencyNumber: '911',
  });
  assert.ok(!('logoAsset' in brand), 'logoAsset is only set by the upload');
});
t('rejects bad colours, emails, long values, spaces in the website, non-text', () => {
  const { brand, problems } = branding.validateBrandInput({
    primaryColor: 'orange',
    darkColor: '#12345',
    email: 'not-an-email',
    companyName: 'x'.repeat(121),
    address: 'y'.repeat(201),
    website: 'apex surveillance.com',
    phoneDigits: '123',
    emergencyNumber: 'call us',
    tagline: ['a'],
    legalName: 'Fine Inc.',
  });
  assert.deepStrictEqual(brand, { legalName: 'Fine Inc.' });
  assert.deepStrictEqual(problems.map((p) => p.field).sort(), ['address', 'companyName', 'darkColor', 'email', 'emergencyNumber', 'phoneDigits', 'primaryColor', 'tagline', 'website']);
  assert.strictEqual(branding.validateBrandInput(null).problems[0].field, 'brand');
  assert.strictEqual(branding.validateBrandInput([]).problems[0].field, 'brand');
});
t('newlines are flattened (header injection), address allows 200 chars', () => {
  const { brand } = branding.validateBrandInput({ companyName: 'Acme\r\nSecurity', address: 'a'.repeat(200) });
  assert.strictEqual(brand.companyName, 'Acme Security');
  assert.strictEqual(brand.address.length, 200);
});

group('logo');
t('logoUrl is the public path, with an optional sanitised cache-busting version', () => {
  assert.strictEqual(branding.logoUrl(), '/api/brand/logo');
  assert.strictEqual(branding.logoUrl({ version: 'abc123' }), '/api/brand/logo?v=abc123');
  assert.strictEqual(branding.logoUrl({ version: '<script>' }), '/api/brand/logo?v=script');
  assert.strictEqual(branding.logoUrl({ version: '' }), '/api/brand/logo');
});
t('getLogo falls back to the bundled PNG without a DB; getLogoBuffer is its bytes', async () => {
  branding.invalidateLogoCache();
  const logo = await branding.getLogo();
  assert.strictEqual(logo.source, 'bundled');
  assert.strictEqual(logo.contentType, 'image/png');
  assert.ok(/^[0-9a-f]{64}$/.test(logo.sha256));
  assert.ok(Buffer.isBuffer(logo.buffer) && logo.buffer.length > 1000);
  assert.strictEqual(sniffImage(logo.buffer), 'image/png');
  const buf = await branding.getLogoBuffer();
  assert.strictEqual(buf, logo.buffer, 'cached');
  assert.ok(fs.existsSync(branding.LOGO_PATH));
});
t('toBuffer returns exactly the stored bytes from a Buffer, a Uint8Array view or a bson Binary view — never the whole backing store', () => {
  const backing = new Uint8Array(64).fill(0xaa);
  const view = new Uint8Array(backing.buffer, 8, 4);
  view.set([1, 2, 3, 4]);
  const buf = Buffer.from([9, 8, 7]);
  assert.strictEqual(branding.toBuffer(buf), buf, 'a Buffer is returned as is');
  assert.deepStrictEqual([...branding.toBuffer(view)], [1, 2, 3, 4]);
  const bin = new Binary(view);
  assert.ok(bin.buffer.byteOffset === 8 && bin.buffer.buffer.byteLength === 64, 'the driver keeps a view over the larger buffer');
  const out = branding.toBuffer(bin);
  assert.ok(Buffer.isBuffer(out));
  assert.deepStrictEqual([...out], [1, 2, 3, 4], 'offset + length honoured');
  assert.strictEqual(Buffer.from(bin.buffer.buffer).length, 64, '(the old Buffer.from(d.buffer.buffer) returned all 64 bytes)');
  const grown = new Binary();
  grown.put(5);
  grown.put(6);
  assert.deepStrictEqual([...branding.toBuffer(grown)], [5, 6], 'position (written length) wins over the capacity');
  const BrandAsset = require('../../models/BrandAsset');
  const row = new BrandAsset({ key: 'logo', data: Buffer.from([1, 2]), size: 2 });
  assert.deepStrictEqual([...branding.toBuffer(row.data)], [1, 2], 'MongooseBuffer');
  for (const bad of [null, undefined, '', 'bytes', 7, {}, { buffer: 'x' }]) assert.strictEqual(branding.toBuffer(bad), null);
});
t('sniffImage trusts bytes, not the client; svgProblems rejects active content', () => {
  assert.strictEqual(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1])), 'image/jpeg');
  assert.strictEqual(sniffImage(Buffer.from('<?xml version="1.0"?>\n<!-- logo -->\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect/></svg>')), 'image/svg+xml');
  assert.strictEqual(sniffImage(Buffer.from('﻿<svg xmlns="http://www.w3.org/2000/svg"></svg>')), 'image/svg+xml');
  assert.strictEqual(sniffImage(Buffer.from('GIF89a' + 'x'.repeat(20))), null, 'gif is not accepted');
  assert.strictEqual(sniffImage(Buffer.from('<html><svg></svg></html>')), null);
  assert.strictEqual(sniffImage(Buffer.from('short')), null);
  assert.strictEqual(sniffImage('not a buffer'), null);
  assert.strictEqual(svgProblems(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect fill="#fff" fill-opacity="0.5" font-family="Inter"/><use href="#a"/><image href="data:image/png;base64,AAAA"/></svg>')), '');
  assert.ok(svgProblems(Buffer.from('<svg><script>alert(1)</script></svg>')));
  assert.ok(svgProblems(Buffer.from('<svg onload="alert(1)"></svg>')));
  assert.ok(svgProblems(Buffer.from('<svg><a href="javascript:alert(1)">x</a></svg>')));
  assert.ok(svgProblems(Buffer.from('<svg><image xlink:href="https://evil.example/x.png"/></svg>')));
  assert.ok(svgProblems(Buffer.from('<svg><foreignObject><body/></foreignObject></svg>')));
});
t('GET /api/brand/logo serves the bundled PNG publicly with cache headers; If-None-Match → 304', async () => {
  const app = express();
  app.use('/api/brand', brandRouter);
  const srv = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const get = (headers = {}) =>
    new Promise((resolve, reject) => {
      http
        .get({ port: srv.address().port, path: '/api/brand/logo', headers }, (res) => {
          let bytes = 0;
          res.on('data', (d) => (bytes += d.length));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, bytes }));
        })
        .on('error', reject);
    });
  try {
    const a = await get();
    assert.strictEqual(a.status, 200);
    assert.strictEqual(a.headers['content-type'], 'image/png');
    assert.strictEqual(a.headers['cache-control'], 'public, max-age=3600');
    assert.strictEqual(a.headers['x-content-type-options'], 'nosniff');
    assert.ok(/^"[0-9a-f]{64}"$/.test(a.headers.etag));
    assert.strictEqual(a.bytes, fs.statSync(branding.LOGO_PATH).size);
    const b = await get({ 'if-none-match': a.headers.etag });
    assert.strictEqual(b.status, 304);
    assert.strictEqual(b.bytes, 0);
    const c = await get({ 'if-none-match': `W/${a.headers.etag}, "other"` });
    assert.strictEqual(c.status, 304);
    const d = await get({ 'if-none-match': '"stale"' });
    assert.strictEqual(d.status, 200);
  } finally {
    srv.close();
  }
  assert.strictEqual(brandRouter.etagMatches('"a", W/"b"', '"b"'), true);
  assert.strictEqual(brandRouter.etagMatches(undefined, '"b"'), false);
});

group('validateAlarmInput');
t('cleans every knob: ints in range, booleans (also "true"/"false"), lists sorted + unique, prefix uppercased, install merged', () => {
  const { patch, problems } = validateAlarmInput({
    reminderDaysBefore: '5',
    maxFailedPaymentReminders: 4,
    paymentSetupNudgeDays: 2,
    paymentSetupNudgeRepeatDays: 5,
    maxPaymentSetupNudges: 0,
    payLinkTtlDays: 30,
    accountDigits: 6,
    failedPaymentReminderDays: '7, 3,1,3',
    paymentRemindersEnabled: 'false',
    requireClosedLot: true,
    payLinkOnSign: 0,
    codeSheetInPortal: '1',
    contractsCcEmail: ' Contracts@Example.com ',
    defaultSigningMode: 'in_person',
    termsVersion: ' 2026-12 ',
    accountPrefix: 'ap',
    accountSeq: '100',
    install: { panelModel: ' IQ Panel 4 ', sensors: null, bogus: 'x' },
    unknownField: 'ignored',
  });
  assert.deepStrictEqual(problems, []);
  assert.deepStrictEqual(patch, {
    reminderDaysBefore: 5,
    maxFailedPaymentReminders: 4,
    paymentSetupNudgeDays: 2,
    paymentSetupNudgeRepeatDays: 5,
    maxPaymentSetupNudges: 0,
    payLinkTtlDays: 30,
    accountDigits: 6,
    paymentRemindersEnabled: false,
    requireClosedLot: true,
    payLinkOnSign: false,
    codeSheetInPortal: true,
    contractsCcEmail: 'contracts@example.com',
    defaultSigningMode: 'in_person',
    termsVersion: '2026-12',
    failedPaymentReminderDays: [1, 3, 7],
    accountPrefix: 'AP',
    accountSeq: 100,
    install: { panelModel: 'IQ Panel 4', sensors: '' },
  });
});
t('an array list and an empty list are accepted; blank contractsCcEmail clears it', () => {
  assert.deepStrictEqual(validateAlarmInput({ failedPaymentReminderDays: [3, '1'] }).patch.failedPaymentReminderDays, [1, 3]);
  assert.deepStrictEqual(validateAlarmInput({ failedPaymentReminderDays: [] }).patch.failedPaymentReminderDays, []);
  assert.strictEqual(validateAlarmInput({ contractsCcEmail: '' }).patch.contractsCcEmail, '');
  assert.deepStrictEqual(validateAlarmInput({}).patch, {});
  assert.deepStrictEqual(validateAlarmInput({ reminderDaysBefore: '' , payLinkTtlDays: null }).patch, {});
});
t('every out-of-range / malformed field is a problem with its field name', () => {
  const { patch, problems } = validateAlarmInput({
    reminderDaysBefore: 15,
    maxFailedPaymentReminders: 21,
    paymentSetupNudgeDays: 0,
    paymentSetupNudgeRepeatDays: 61,
    maxPaymentSetupNudges: -1,
    payLinkTtlDays: 91,
    accountDigits: 2,
    failedPaymentReminderDays: [1, 61],
    paymentRemindersEnabled: 'yes',
    contractsCcEmail: 'nope',
    defaultSigningMode: 'fax',
    termsVersion: '',
    accountPrefix: 'TOOLONG1',
    accountSeq: 1e9,
    install: { panelModel: 'x'.repeat(121), keypads: { a: 1 } },
  });
  assert.deepStrictEqual(patch, {});
  assert.deepStrictEqual(
    problems.map((p) => p.field).sort(),
    [
      'accountDigits',
      'accountPrefix',
      'accountSeq',
      'contractsCcEmail',
      'defaultSigningMode',
      'failedPaymentReminderDays',
      'install.keypads',
      'install.panelModel',
      'maxFailedPaymentReminders',
      'maxPaymentSetupNudges',
      'payLinkTtlDays',
      'paymentRemindersEnabled',
      'paymentSetupNudgeDays',
      'paymentSetupNudgeRepeatDays',
      'reminderDaysBefore',
      'termsVersion',
    ]
  );
  assert.ok(problems.every((p) => /\.$/.test(p.message)), 'messages are sentences');
  assert.ok(validateAlarmInput({ failedPaymentReminderDays: Array.from({ length: 11 }, (_, i) => i + 1) }).problems.length === 1);
  assert.ok(validateAlarmInput({ failedPaymentReminderDays: 7 }).problems.length === 1);
  // Day 0 is the failure email itself; the worker drops it silently, so refuse it here.
  const zero = validateAlarmInput({ failedPaymentReminderDays: [0, 3, 7] });
  assert.strictEqual(zero.problems.length, 1);
  assert.strictEqual(zero.problems[0].field, 'failedPaymentReminderDays');
  assert.ok(/from 1 to 60/.test(zero.problems[0].message) && /day 0/.test(zero.problems[0].message), zero.problems[0].message);
  assert.ok(!('failedPaymentReminderDays' in zero.patch));
  assert.strictEqual(validateAlarmInput({ failedPaymentReminderDays: '0' }).problems.length, 1);
  // The next number (seq + 1) must fit the digits when both are sent together.
  const room = validateAlarmInput({ accountSeq: 999, accountDigits: 3 });
  assert.deepStrictEqual(room.problems.map((p) => p.field), ['accountDigits']);
  assert.ok(/1000\) does not fit in 3 digits/.test(room.problems[0].message), room.problems[0].message);
  assert.deepStrictEqual(room.patch, {});
  assert.deepStrictEqual(validateAlarmInput({ accountSeq: 998, accountDigits: 3 }).patch, { accountSeq: 998, accountDigits: 3 });
  assert.ok(validateAlarmInput({ install: 'nope' }).problems.length === 1);
  assert.ok(validateAlarmInput(null).problems.length === 1);
  assert.ok(validateAlarmInput([1]).problems.length === 1);
});

group('alarmView / emailView');
t('alarmView fills defaults, derives the next account number, carries brand + configured packages + tax + the signing capability', async () => {
  const v = await withSignable(['basic', 'smart'], () => alarmView({ alarm: {} }));
  assert.deepStrictEqual(v.signing, { customPackages: false, signableKeys: ['basic', 'smart'] });
  assert.deepStrictEqual(v.warnings, [], 'the two default packages fit the static signing form');
  const dynamic = await withSignable(null, () => alarmView({ alarm: {} }));
  assert.deepStrictEqual(dynamic.signing, { customPackages: true, signableKeys: [] });
  assert.strictEqual(v.requireClosedLot, false);
  assert.deepStrictEqual(v.failedPaymentReminderDays, [1, 3, 7]);
  assert.strictEqual(v.payLinkTtlDays, 14);
  assert.strictEqual(v.nextAccountNumber, 'AK84501');
  assert.strictEqual(v.install.panelModel, 'Qolsys IQ Panel 4');
  assert.strictEqual(v.brand.companyName, 'Apex Surveillance');
  assert.strictEqual(v.brandDefaults.companyName, 'Apex Surveillance');
  assert.strictEqual(v.logoUrl, '/api/brand/logo');
  assert.strictEqual(v.logoCustom, false);
  assert.deepStrictEqual(v.packages.map((p) => [p.package, p.key, p.totalCents, p.enabled]), [['basic', 'basic', 2824, true], ['smart', 'smart', 3728, true]]);
  assert.deepStrictEqual(v.tax, { taxBps: 1300, taxLabel: 'HST', rate: '13%' });
  assert.strictEqual(v.pricingSource, 'default');
  assert.strictEqual(v.pricingLimits.unitMax, 100000);
  assert.strictEqual(v.pricingUpdatedAt, null);
});
t('alarmView reflects stored values, a configured price list and the logo version; shows the reminder days the worker runs and warns about an unsignable list', async () => {
  try {
    pricing.configure({ packages: [{ key: 'basic', label: 'B', unitCents: 2599 }, { key: 'old', label: 'Old', unitCents: 999, enabled: false, stripePriceId: 'price_old' }], taxBps: 1500, taxLabel: 'Tax' });
    const v = await withSignable(['basic', 'smart'], () => alarmView(
      {
        alarm: {
          toObject: () => ({
            requireClosedLot: true,
            accountPrefix: 'ZZ',
            accountDigits: 6,
            accountSeq: 41,
            // A list saved before the minimum existed: 0 is dropped like the worker does, duplicates folded, sorted.
            failedPaymentReminderDays: [9, 0, 2, 2],
            install: { installerName: 'Sam' },
            brand: { companyName: 'Acme', logoAsset: 'logo' },
            pricingUpdatedBy: 'admin',
          }),
        },
      },
      { logoVersion: 'abc' }
    ));
    assert.strictEqual(v.requireClosedLot, true);
    assert.strictEqual(v.nextAccountNumber, 'ZZ000042');
    assert.deepStrictEqual(v.failedPaymentReminderDays, [2, 9]);
    assert.strictEqual(v.warnings.length, 1, v.warnings.join(' | '));
    assert.ok(/"smart" package must stay in the list/.test(v.warnings[0]), v.warnings[0]);
    assert.strictEqual(v.install.installerName, 'Sam');
    assert.strictEqual(v.install.panelModel, 'Qolsys IQ Panel 4', 'unset install fields show the default');
    assert.strictEqual(v.brand.companyName, 'Acme');
    assert.strictEqual(v.logoCustom, true);
    assert.strictEqual(v.logoUrl, '/api/brand/logo?v=abc');
    assert.deepStrictEqual(v.packages.map((p) => [p.key, p.unitCents, p.taxCents, p.enabled, p.stripePriceId]), [['basic', 2599, 390, true, ''], ['old', 999, 150, false, 'price_old']]);
    assert.deepStrictEqual(v.tax, { taxBps: 1500, taxLabel: 'Tax', rate: '15%' });
    assert.strictEqual(v.pricingSource, 'settings');
    assert.strictEqual(v.pricingUpdatedBy, 'admin');
  } finally {
    pricing.resetToDefaults();
  }
});
t('signableKeys reads signers.ANCHORS: null (any plan) while ANCHORS.packageFor(n) places the row radios, else the two original keys', () => {
  const keys = settingsRouter.signableKeys();
  const { ANCHORS } = require('../contracts/signers');
  if (typeof ANCHORS.packageFor === 'function') assert.strictEqual(keys, null);
  else assert.deepStrictEqual(keys, ['basic', 'smart']);
  const info = settingsRouter.signingInfo([{ key: 'basic', enabled: true }, { key: 'smart', enabled: true }]);
  assert.deepStrictEqual(info.problems, []);
  assert.strictEqual(info.customPackages, keys === null);
  assert.deepStrictEqual(info.signableKeys, keys || []);
});
t('emailView: one entry per visible module, exactly provider / configured / from / fromName / health', () => {
  const saved = { resend: { ...env.resend }, smtp: { ...env.smtp } };
  try {
    Object.assign(env.smtp, { configured: true, from: 'ops@example.com' });
    Object.assign(env.resend, { configured: false, from: 'hello@resend.example' });
    const checked = new Date('2026-12-15T10:00:00Z');
    const s = {
      email: { provider: 'resend' }, // deprecated: ignored
      emailFromName: 'Office Example',
      smtpHealth: { ok: true, checkedAt: checked, message: 'SMTP connection OK' },
      resendHealth: { ok: false, checkedAt: null, message: '' },
      alarm: { brand: { companyName: 'Acme Security' } },
    };
    const both = emailView(s, { appointments: true, monitoring: true });
    assert.deepStrictEqual(Object.keys(both), ['appointments', 'monitoring']);
    assert.deepStrictEqual(both.appointments, {
      provider: 'smtp',
      configured: true,
      from: 'ops@example.com',
      fromName: 'Office Example',
      health: { ok: true, checkedAt: checked, message: 'SMTP connection OK' },
    });
    assert.deepStrictEqual(both.monitoring, {
      provider: 'resend',
      configured: false,
      from: 'hello@resend.example',
      fromName: 'Acme Security',
      health: { ok: false, checkedAt: null, message: '' },
    });
    assert.deepStrictEqual(Object.keys(emailView(s, { appointments: true })), ['appointments']);
    assert.deepStrictEqual(Object.keys(emailView(s, { monitoring: true })), ['monitoring']);
    assert.deepStrictEqual(emailView(s, {}), {});
    assert.strictEqual(settingsRouter.emailInfo, undefined, 'the provider-switch view is gone');
  } finally {
    Object.assign(env.resend, saved.resend);
    Object.assign(env.smtp, saved.smtp);
  }
});

group('catalog gate against configured packages');
const goodPrice = (key, cents, extra = {}) => ({
  id: `price_${key}`,
  active: true,
  unit_amount: cents,
  currency: 'cad',
  type: 'recurring',
  recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
  tax_behavior: 'exclusive',
  livemode: false,
  lookup_key: `genius_monitoring_${key}_monthly`,
  ...extra,
});
const goodRate = (extra = {}) => ({ id: 'txr_1', percentage: 13, inclusive: false, active: true, livemode: false, ...extra });
t('catalogProblems compares against the configured amounts, tax rate and label; disabled packages may be missing but not wrong', () => {
  try {
    pricing.configure({
      packages: [
        { key: 'basic', label: 'Basic', unitCents: 2999 },
        { key: 'elite', label: 'Elite', unitCents: 5999 },
        { key: 'old', label: 'Old', unitCents: 1999, enabled: false },
      ],
      taxBps: 1500,
      taxLabel: 'Tax',
    });
    const ok = stripeClient.catalogProblems({ prices: { basic: goodPrice('basic', 2999), elite: goodPrice('elite', 5999) }, taxRate: goodRate({ percentage: 15 }), taxRateId: 'txr_1', mode: 'test' });
    assert.deepStrictEqual(ok, [], 'missing disabled price is fine');
    const stale = stripeClient.catalogProblems({ prices: { basic: goodPrice('basic', 2499), elite: goodPrice('elite', 5999), old: goodPrice('old', 1899) }, taxRate: goodRate(), taxRateId: 'txr_1', mode: 'test' });
    assert.deepStrictEqual(stale, [
      'Basic (price_basic): amount is 2499 cents, expected 2999',
      'Old (price_old): amount is 1899 cents, expected 1999',
      'Tax rate txr_1: 13%, expected 15%',
    ]);
    const missing = stripeClient.catalogProblems({ prices: { basic: goodPrice('basic', 2999) }, taxRate: goodRate({ percentage: 15 }), taxRateId: 'txr_1', mode: 'test' });
    assert.deepStrictEqual(missing, ['Elite: price not found']);
    // Explicit packages / tax make it fully pure.
    const pure = stripeClient.catalogProblems({
      prices: { x: goodPrice('x', 100, { tax_behavior: 'inclusive' }) },
      taxRate: goodRate({ percentage: 5 }),
      taxRateId: 'txr_1',
      mode: 'test',
      packages: [{ key: 'x', label: 'X', unitCents: 100, enabled: true }],
      tax: { taxBps: 500, taxLabel: 'GST' },
    });
    assert.deepStrictEqual(pure, ['X (price_x): tax_behavior is inclusive, expected exclusive (GST is added on top)']);
  } finally {
    pricing.resetToDefaults();
  }
});

// A fake Stripe client recording calls; handlers are overridable per test.
function fakeStripe(handlers = {}, calls = []) {
  const call = (name, fallback) => async (...args) => {
    calls.push({ name, args });
    if (handlers[name]) return handlers[name](...args);
    if (fallback) return fallback(...args);
    throw Object.assign(new Error(`unexpected ${name}`), { type: 'unexpected' });
  };
  const asyncList = (name, items) => ({
    async *[Symbol.asyncIterator]() {
      calls.push({ name });
      for (const it of handlers[name] ? await handlers[name]() : items) yield it;
    },
  });
  return {
    prices: { list: call('prices.list'), retrieve: call('prices.retrieve'), create: call('prices.create') },
    products: { list: () => asyncList('products.list', []), create: call('products.create') },
    taxRates: { list: () => asyncList('taxRates.list', []), retrieve: call('taxRates.retrieve'), create: call('taxRates.create') },
  };
}
const savedStripeEnv = { ...env.stripe };
const restoreStripe = () => {
  Object.assign(env.stripe, savedStripeEnv);
  stripeClient._setClientForTests(null);
};

t('resolvePrices: env override → Settings stripePriceId → lookup_key; a stale Settings id falls back to the lookup key', async () => {
  const calls = [];
  try {
    pricing.configure({
      packages: [
        { key: 'basic', label: 'Basic', unitCents: 2499 },
        { key: 'smart', label: 'Smart', unitCents: 3299, stripePriceId: 'price_fromSettings' },
        { key: 'elite', label: 'Elite', unitCents: 5999, stripePriceId: 'price_gone' },
      ],
    });
    Object.assign(env.stripe, { configured: true, mode: 'test', priceBasic: 'price_env_basic', priceSmart: '', taxRateId: 'txr_1' });
    stripeClient._setClientForTests(
      fakeStripe(
        {
          'prices.retrieve': async (id) => {
            if (id === 'price_gone') throw Object.assign(new Error('No such price'), { code: 'resource_missing', statusCode: 404 });
            return goodPrice(id === 'price_env_basic' ? 'basic' : 'smart', id === 'price_env_basic' ? 2499 : 3299, { id });
          },
          'prices.list': async ({ lookup_keys }) => ({ data: lookup_keys.map((k) => goodPrice(k.replace('genius_monitoring_', '').replace('_monthly', ''), 5999, { lookup_key: k })) }),
          'taxRates.retrieve': async () => goodRate(),
        },
        calls
      )
    );
    const prices = await stripeClient.resolvePrices({ force: true });
    assert.deepStrictEqual(Object.keys(prices).sort(), ['basic', 'elite', 'smart']);
    assert.strictEqual(prices.basic.id, 'price_env_basic');
    assert.strictEqual(prices.smart.id, 'price_fromSettings');
    assert.strictEqual(prices.elite.lookup_key, 'genius_monitoring_elite_monthly');
    const listed = calls.find((c) => c.name === 'prices.list');
    assert.deepStrictEqual(listed.args[0].lookup_keys, ['genius_monitoring_elite_monthly'], 'only the unresolved package is listed');
    const r = await stripeClient.verifyCatalog({ force: true });
    assert.strictEqual(r.ok, true, r.problems.join('; '));
    assert.deepStrictEqual(r.prices, { basic: 'price_env_basic', smart: 'price_fromSettings', elite: 'price_elite' });
    assert.ok(r.notes.some((n) => /price_gone/.test(n)), 'stale id is a note');
    const gate = await stripeClient.assertCatalog();
    assert.strictEqual(gate.prices.elite, 'price_elite');
  } finally {
    restoreStripe();
    pricing.resetToDefaults();
  }
});
t('a missing price for an enabled package blocks; for a disabled one it is only a note', async () => {
  try {
    pricing.configure({ packages: [{ key: 'basic', label: 'Basic', unitCents: 2499 }, { key: 'old', label: 'Old', unitCents: 999, enabled: false }] });
    Object.assign(env.stripe, { configured: true, mode: 'test', priceBasic: '', priceSmart: '', taxRateId: 'txr_1' });
    stripeClient._setClientForTests(fakeStripe({ 'prices.list': async () => ({ data: [goodPrice('basic', 2499)] }), 'taxRates.retrieve': async () => goodRate() }));
    const r = await stripeClient.verifyCatalog({ force: true });
    assert.strictEqual(r.ok, true, r.problems.join('; '));
    assert.deepStrictEqual(r.prices, { basic: 'price_basic' });
    assert.ok(r.notes.some((n) => /Old \(disabled\)/.test(n)));
    stripeClient._setClientForTests(fakeStripe({ 'prices.list': async () => ({ data: [] }), 'taxRates.retrieve': async () => goodRate() }));
    const bad = await stripeClient.verifyCatalog({ force: true });
    assert.strictEqual(bad.ok, false);
    assert.ok(/Basic: no active price/.test(bad.problems[0]));
    assert.ok(!bad.prices);
    await assert.rejects(stripeClient.assertCatalog(), { code: 'stripe_catalog_mismatch' });
    stripeClient.invalidateCatalogCache();
  } finally {
    restoreStripe();
    pricing.resetToDefaults();
  }
});
t('a missing STRIPE_PRICE_* override blocks an enabled package but is only a note for a disabled one, which falls back to its lookup key', async () => {
  try {
    pricing.configure({ packages: [{ key: 'basic', label: 'Basic', unitCents: 2499 }, { key: 'smart', label: 'Smart', unitCents: 3299, enabled: false }] });
    Object.assign(env.stripe, { configured: true, mode: 'test', priceBasic: '', priceSmart: 'price_gone_env', taxRateId: 'txr_1' });
    const handlers = {
      'prices.retrieve': async () => {
        throw Object.assign(new Error('No such price'), { code: 'resource_missing', statusCode: 404 });
      },
      'prices.list': async ({ lookup_keys }) => ({
        data: lookup_keys.map((k) => {
          const key = k.replace('genius_monitoring_', '').replace('_monthly', '');
          return goodPrice(key, key === 'basic' ? 2499 : 3299, { lookup_key: k });
        }),
      }),
      'taxRates.retrieve': async () => goodRate(),
    };
    stripeClient._setClientForTests(fakeStripe(handlers));
    const r = await stripeClient.verifyCatalog({ force: true });
    assert.strictEqual(r.ok, true, r.problems.join('; '));
    assert.deepStrictEqual(r.prices, { basic: 'price_basic', smart: 'price_smart' }, 'the disabled package resolved through its lookup key');
    assert.ok(r.notes.some((n) => /STRIPE_PRICE_SMART/.test(n) && /lookup_key genius_monitoring_smart_monthly/.test(n)), r.notes.join('; '));
    assert.ok(!r.notes.some((n) => /price_gone_env.*\n/.test(n)));
    // Enabled: the stale override is a hard problem (an admin typo must not charge a different price).
    pricing.configure({ packages: [{ key: 'basic', label: 'Basic', unitCents: 2499 }, { key: 'smart', label: 'Smart', unitCents: 3299 }] });
    stripeClient._setClientForTests(fakeStripe(handlers));
    const bad = await stripeClient.verifyCatalog({ force: true });
    assert.strictEqual(bad.ok, false);
    assert.ok(/^Smart: price price_gone_env \(STRIPE_PRICE_SMART\) does not exist/.test(bad.problems[0]), bad.problems.join('; '));
    assert.ok(!bad.prices);
  } finally {
    restoreStripe();
    pricing.resetToDefaults();
  }
});
t('assertCatalog({ package }) refuses a disabled package that has no Stripe price with a clear message; enabled ones and the plain call pass', async () => {
  try {
    pricing.configure({ packages: [{ key: 'basic', label: 'Basic', unitCents: 2499 }, { key: 'old', label: 'Old', unitCents: 999, enabled: false }] });
    Object.assign(env.stripe, { configured: true, mode: 'test', priceBasic: '', priceSmart: '', taxRateId: 'txr_1' });
    stripeClient._setClientForTests(fakeStripe({ 'prices.list': async () => ({ data: [goodPrice('basic', 2499)] }), 'taxRates.retrieve': async () => goodRate() }));
    const ok = await stripeClient.assertCatalog({ package: 'basic' });
    assert.strictEqual(ok.prices.basic, 'price_basic');
    assert.strictEqual(ok.taxRateId, 'txr_1');
    assert.deepStrictEqual((await stripeClient.assertCatalog()).prices, { basic: 'price_basic' }, 'no package: the gate alone');
    await assert.rejects(
      stripeClient.assertCatalog({ package: 'old' }),
      (e) => e.code === 'stripe_catalog_mismatch' && e.status === 503 && /^Old: Stripe has no active price/.test(e.problems[0]) && /Sync prices to Stripe/.test(e.problems[0])
    );
    await assert.rejects(stripeClient.assertCatalog({ package: 'gone' }), (e) => e.code === 'stripe_catalog_mismatch' && /^gone: this package is no longer configured/.test(e.problems[0]));
  } finally {
    restoreStripe();
    pricing.resetToDefaults();
  }
});
t('the price / catalog caches go stale as soon as the price list is reconfigured (no force, no restart)', async () => {
  const calls = [];
  try {
    pricing.configure({ packages: [{ key: 'basic', label: 'Basic', unitCents: 2499 }] });
    Object.assign(env.stripe, { configured: true, mode: 'test', priceBasic: '', priceSmart: '', taxRateId: 'txr_1' });
    stripeClient._setClientForTests(fakeStripe({ 'prices.list': async () => ({ data: [goodPrice('basic', 2499)] }), 'taxRates.retrieve': async () => goodRate() }, calls));
    const a = await stripeClient.verifyCatalog();
    assert.strictEqual(a.ok, true, a.problems.join('; '));
    const n = calls.length;
    assert.strictEqual(await stripeClient.verifyCatalog(), a, 'served from the cache');
    assert.strictEqual(calls.length, n, 'no Stripe call for a cache hit');
    pricing.configure({ packages: [{ key: 'basic', label: 'Basic', unitCents: 2999 }] });
    const c = await stripeClient.verifyCatalog();
    assert.ok(calls.length > n, 'a reconfigured list re-checks Stripe');
    assert.strictEqual(c.ok, false);
    assert.ok(/amount is 2499 cents, expected 2999/.test(c.problems[0]), c.problems.join('; '));
    await assert.rejects(stripeClient.assertCatalog(), { code: 'stripe_catalog_mismatch' });
    pricing.configure({ packages: [{ key: 'basic', label: 'Basic', unitCents: 2999 }] });
    assert.strictEqual(await stripeClient.verifyCatalog(), c, 'the same configuration again keeps the cache');
  } finally {
    restoreStripe();
    pricing.resetToDefaults();
  }
});

group('stripeBootstrap.syncCatalog (fake Stripe)');
t('not_configured without a key', async () => {
  try {
    Object.assign(env.stripe, { configured: false });
    stripeClient._setClientForTests(null);
    await assert.rejects(bootstrap.syncCatalog({ log: () => {}, persist: false }), { code: 'not_configured', status: 503 });
  } finally {
    restoreStripe();
  }
});
t('creates missing products / prices / tax rate for ENABLED packages, skips disabled, notes the .env change', async () => {
  const calls = [];
  const log = [];
  try {
    pricing.configure({
      packages: [
        { key: 'basic', label: 'Basic Monitoring', desc: 'd', unitCents: 2499 },
        { key: 'elite', label: 'Elite', unitCents: 5999 },
        { key: 'old', label: 'Old', unitCents: 999, enabled: false },
      ],
      taxBps: 1300,
      taxLabel: 'HST',
    });
    Object.assign(env.stripe, { configured: true, mode: 'test', taxRateId: '', priceBasic: '', priceSmart: '' });
    const made = {};
    stripeClient._setClientForTests(
      fakeStripe(
        {
          'prices.list': async () => ({ data: [] }),
          'products.create': async (params) => ({ id: `prod_${params.metadata.package}` }),
          'prices.create': async (params) => {
            made[params.lookup_key] = params;
            return { id: `price_${params.metadata.package}_new`, ...params };
          },
          'prices.retrieve': async (id) => goodPrice(id.replace(/^price_|_new$/g, ''), made[`genius_monitoring_${id.replace(/^price_|_new$/g, '')}_monthly`].unit_amount, { id }),
          'taxRates.create': async (params) => ({ id: 'txr_new', ...params }),
          'taxRates.retrieve': async () => goodRate({ id: 'txr_new' }),
        },
        calls
      )
    );
    const r = await bootstrap.syncCatalog({ log: (l) => log.push(l), persist: false });
    assert.deepStrictEqual(r.products, { basic: 'prod_basic', elite: 'prod_elite' });
    assert.deepStrictEqual(r.prices, { basic: 'price_basic_new', elite: 'price_elite_new' });
    assert.strictEqual(r.taxRateId, 'txr_new');
    assert.deepStrictEqual(r.skipped, ['old']);
    assert.deepStrictEqual(r.problems, []);
    assert.strictEqual(r.updated.length, 0);
    assert.ok(r.created.some((c) => /product basic/.test(c)) && r.created.some((c) => /price genius_monitoring_elite_monthly/.test(c)) && r.created.some((c) => /tax rate hst_on_1300/.test(c)));
    assert.ok(r.notes.some((n) => /STRIPE_TAX_RATE_ID=txr_new/.test(n)), 'tells the admin to set the id');
    const p = made.genius_monitoring_basic_monthly;
    assert.deepStrictEqual([p.unit_amount, p.currency, p.recurring.interval, p.tax_behavior, p.transfer_lookup_key, p.product, p.metadata.package], [2499, 'cad', 'month', 'exclusive', false, 'prod_basic', 'basic']);
    const tax = calls.find((c) => c.name === 'taxRates.create').args[0];
    assert.deepStrictEqual([tax.percentage, tax.inclusive, tax.display_name, tax.tax_type, tax.metadata.genius_key, tax.country], [13, false, 'HST', 'hst', 'hst_on_1300', 'CA']);
    const prod = calls.find((c) => c.name === 'products.create');
    assert.strictEqual(prod.args[0].name, 'Alarm Monitoring – Basic Monitoring');
    assert.strictEqual(prod.args[1].idempotencyKey, 'genius-product-basic-test');
    assert.ok(log.some((l) => /package old: disabled, skipped/.test(l)));
    assert.ok(!JSON.stringify(r).includes('sk_'), 'never a key');
  } finally {
    restoreStripe();
    pricing.resetToDefaults();
  }
});
t('a price with the wrong amount behind the lookup key is replaced (transfer_lookup_key); good ones and the env tax rate are kept', async () => {
  const calls = [];
  try {
    pricing.configure({ packages: [{ key: 'basic', label: 'Basic', unitCents: 2999 }, { key: 'smart', label: 'Smart', unitCents: 3299 }], taxBps: 1300, taxLabel: 'HST' });
    Object.assign(env.stripe, { configured: true, mode: 'test', taxRateId: 'txr_env', priceBasic: '', priceSmart: '' });
    stripeClient._setClientForTests(
      fakeStripe(
        {
          'prices.list': async ({ lookup_keys }) =>
            lookup_keys[0] === 'genius_monitoring_basic_monthly'
              ? { data: [goodPrice('basic', 2499, { id: 'price_basic_old', product: { id: 'prod_basic' } })] }
              : { data: [goodPrice('smart', 3299, { id: 'price_smart_ok', product: 'prod_smart' })] },
          'prices.create': async (params) => ({ id: 'price_basic_new', ...params }),
          'prices.retrieve': async (id) => (id === 'price_basic_new' ? goodPrice('basic', 2999, { id }) : goodPrice('smart', 3299, { id })),
          'taxRates.retrieve': async () => goodRate({ id: 'txr_env' }),
        },
        calls
      )
    );
    const r = await bootstrap.syncCatalog({ log: () => {}, persist: false });
    assert.deepStrictEqual(r.prices, { basic: 'price_basic_new', smart: 'price_smart_ok' });
    assert.deepStrictEqual(r.products, { basic: 'prod_basic', smart: 'prod_smart' });
    assert.strictEqual(r.taxRateId, 'txr_env');
    assert.deepStrictEqual(r.updated, ['price genius_monitoring_basic_monthly price_basic_old → price_basic_new']);
    assert.deepStrictEqual(r.created, []);
    assert.deepStrictEqual(r.problems, []);
    assert.ok(!r.notes.some((n) => /STRIPE_TAX_RATE_ID/.test(n)), 'env tax rate id is fine');
    const create = calls.find((c) => c.name === 'prices.create').args[0];
    assert.strictEqual(create.transfer_lookup_key, true);
    assert.strictEqual(create.unit_amount, 2999);
    assert.strictEqual(create.product, 'prod_basic', 'reuses the product behind the old price');
    assert.ok(!calls.some((c) => c.name === 'products.create'));
    assert.ok(!calls.some((c) => c.name === 'taxRates.create'));
  } finally {
    restoreStripe();
    pricing.resetToDefaults();
  }
});
t('tax rate: the pre-v2 "hst_on_13" rate is still accepted for 13%; a different bps gets its own key', async () => {
  try {
    pricing.configure({ packages: [{ key: 'basic', label: 'Basic', unitCents: 2499 }], taxBps: 1300, taxLabel: 'HST' });
    Object.assign(env.stripe, { configured: true, mode: 'test', taxRateId: '', priceBasic: '', priceSmart: '' });
    const base = {
      'prices.list': async () => ({ data: [goodPrice('basic', 2499, { product: 'prod_basic' })] }),
      'prices.retrieve': async (id) => goodPrice('basic', 2499, { id }),
      'taxRates.retrieve': async (id) => goodRate({ id, percentage: id === 'txr_legacy' ? 13 : 15 }),
    };
    stripeClient._setClientForTests(fakeStripe({ ...base, 'taxRates.list': async () => [goodRate({ id: 'txr_legacy', metadata: { genius_key: 'hst_on_13' } })] }));
    let r = await bootstrap.syncCatalog({ log: () => {}, persist: false });
    assert.strictEqual(r.taxRateId, 'txr_legacy');
    assert.deepStrictEqual(r.created, []);
    // 15% must not reuse the 13% rate.
    pricing.configure({ packages: [{ key: 'basic', label: 'Basic', unitCents: 2499 }], taxBps: 1500, taxLabel: 'HST' });
    const calls = [];
    stripeClient._setClientForTests(
      fakeStripe(
        {
          ...base,
          'taxRates.list': async () => [goodRate({ id: 'txr_legacy', metadata: { genius_key: 'hst_on_13' } })],
          'taxRates.create': async (params) => ({ id: 'txr_15', ...params }),
        },
        calls
      )
    );
    r = await bootstrap.syncCatalog({ log: () => {}, persist: false });
    assert.strictEqual(r.taxRateId, 'txr_15');
    const created = calls.find((c) => c.name === 'taxRates.create').args[0];
    assert.strictEqual(created.percentage, 15);
    assert.strictEqual(created.metadata.genius_key, 'hst_on_1500');
    assert.strictEqual(bootstrap.taxRateKeyFor(1300), 'hst_on_1300');
    assert.ok(r.notes.some((n) => /Price ids were not saved/.test(n)) === false, 'persist:false adds no DB note');
  } finally {
    restoreStripe();
    pricing.resetToDefaults();
  }
});
t('a price with an inclusive tax_behavior behind the lookup key is replaced too (tax_behavior is write-once; the gate would report it forever)', async () => {
  const calls = [];
  try {
    pricing.configure({ packages: [{ key: 'basic', label: 'Basic', unitCents: 2499 }], taxBps: 1300, taxLabel: 'HST' });
    Object.assign(env.stripe, { configured: true, mode: 'test', taxRateId: 'txr_env', priceBasic: '', priceSmart: '' });
    stripeClient._setClientForTests(
      fakeStripe(
        {
          'prices.list': async () => ({ data: [goodPrice('basic', 2499, { id: 'price_basic_incl', tax_behavior: 'inclusive', product: 'prod_basic' })] }),
          'prices.create': async (params) => ({ id: 'price_basic_excl', ...params }),
          'prices.retrieve': async (id) => goodPrice('basic', 2499, { id }),
          'taxRates.retrieve': async () => goodRate({ id: 'txr_env' }),
        },
        calls
      )
    );
    const r = await bootstrap.syncCatalog({ log: () => {}, persist: false });
    assert.deepStrictEqual(r.prices, { basic: 'price_basic_excl' });
    assert.deepStrictEqual(r.updated, ['price genius_monitoring_basic_monthly price_basic_incl → price_basic_excl']);
    assert.deepStrictEqual(r.problems, []);
    const create = calls.find((c) => c.name === 'prices.create').args[0];
    assert.deepStrictEqual([create.transfer_lookup_key, create.tax_behavior, create.product, create.unit_amount], [true, 'exclusive', 'prod_basic', 2499]);
    // A metered price is replaced as well; an 'unspecified' one is kept.
    stripeClient._setClientForTests(fakeStripe({ 'prices.list': async () => ({ data: [goodPrice('basic', 2499, { id: 'price_basic_unspec', tax_behavior: 'unspecified', product: 'prod_basic' })] }), 'prices.retrieve': async (id) => goodPrice('basic', 2499, { id }), 'taxRates.retrieve': async () => goodRate({ id: 'txr_env' }) }));
    const kept = await bootstrap.syncCatalog({ log: () => {}, persist: false });
    assert.deepStrictEqual(kept.prices, { basic: 'price_basic_unspec' });
    assert.deepStrictEqual(kept.updated, []);
  } finally {
    restoreStripe();
    pricing.resetToDefaults();
  }
});
t('persistPriceIds (via _deps): no DB → note; stored rows → one positional update per key + the sync stamp + a pricing reload; an empty list → the defaults materialised with their ids; a DB error is a note', async () => {
  const saved = { ...bootstrap._deps };
  const calls = [];
  const fakeSetting = (stored) => ({
    findOne: () => ({ select: () => ({ lean: async () => stored }) }),
    updateOne: async (q, u) => {
      calls.push([q, u]);
      return { matchedCount: 1 };
    },
  });
  let reloads = 0;
  const now = new Date('2026-12-14T12:00:00Z');
  try {
    pricing.resetToDefaults();
    Object.assign(bootstrap._deps, {
      isConnected: () => false,
      reloadPricing: async () => {
        reloads += 1;
      },
      now: () => now,
    });
    let ctx = { log: () => {}, notes: [] };
    assert.strictEqual(await bootstrap.persistPriceIds({ basic: 'price_b' }, ctx), false);
    assert.ok(/no database connection/.test(ctx.notes[0]), ctx.notes.join('; '));
    assert.strictEqual(reloads, 0);
    // Stored rows: positional updates, then the stamp, then the reload.
    bootstrap._deps.isConnected = () => true;
    bootstrap._deps.Setting = () => fakeSetting({ alarm: { packages: [{ key: 'basic' }, { key: 'smart' }] } });
    ctx = { log: () => {}, notes: [] };
    assert.strictEqual(await bootstrap.persistPriceIds({ basic: 'price_b', smart: 'price_s' }, ctx), true);
    assert.deepStrictEqual(calls, [
      [{ key: 'singleton', 'alarm.packages.key': 'basic' }, { $set: { 'alarm.packages.$.stripePriceId': 'price_b' } }],
      [{ key: 'singleton', 'alarm.packages.key': 'smart' }, { $set: { 'alarm.packages.$.stripePriceId': 'price_s' } }],
      [{ key: 'singleton' }, { $set: { 'alarm.lastStripeCatalogSyncAt': now } }],
    ]);
    assert.strictEqual(reloads, 1);
    assert.deepStrictEqual(ctx.notes, []);
    // Empty list (the code defaults are in use): materialise them so the ids have a home.
    calls.length = 0;
    bootstrap._deps.Setting = () => fakeSetting({ alarm: { packages: [] } });
    ctx = { log: () => {}, notes: [] };
    assert.strictEqual(await bootstrap.persistPriceIds({ basic: 'price_b' }, ctx), true);
    assert.strictEqual(calls.length, 2);
    assert.deepStrictEqual(calls[0][0], { key: 'singleton' });
    const list = calls[0][1].$set['alarm.packages'];
    assert.deepStrictEqual(
      list.map((p) => [p.key, p.label, p.unitCents, p.stripePriceId, p.enabled, p.lookupKey]),
      [
        ['basic', 'Basic Monitoring', 2499, 'price_b', true, 'genius_monitoring_basic_monthly'],
        ['smart', 'Smart Monitoring', 3299, '', true, 'genius_monitoring_smart_monthly'],
      ]
    );
    assert.deepStrictEqual(calls[1], [{ key: 'singleton' }, { $set: { 'alarm.lastStripeCatalogSyncAt': now } }]);
    assert.strictEqual(reloads, 2);
    // A failing read is a note, never a throw (the sync result is still returned).
    bootstrap._deps.Setting = () => ({
      findOne: () => ({
        select: () => ({
          lean: async () => {
            throw new Error('db down');
          },
        }),
      }),
    });
    ctx = { log: () => {}, notes: [] };
    assert.strictEqual(await bootstrap.persistPriceIds({ basic: 'price_b' }, ctx), false);
    assert.ok(/Price ids were not saved to Settings: db down/.test(ctx.notes[0]), ctx.notes.join('; '));
    // syncCatalog({ persist: true }) goes through the same path.
    calls.length = 0;
    bootstrap._deps.Setting = () => fakeSetting({ alarm: { packages: [{ key: 'basic' }, { key: 'smart' }] } });
    Object.assign(env.stripe, { configured: true, mode: 'test', taxRateId: 'txr_env', priceBasic: '', priceSmart: '' });
    stripeClient._setClientForTests(
      fakeStripe({
        'prices.list': async ({ lookup_keys }) => ({ data: [goodPrice(lookup_keys[0].includes('basic') ? 'basic' : 'smart', lookup_keys[0].includes('basic') ? 2499 : 3299, { product: 'prod_x' })] }),
        'prices.retrieve': async (id) => goodPrice(id.replace('price_', ''), id === 'price_basic' ? 2499 : 3299, { id }),
        'taxRates.retrieve': async () => goodRate({ id: 'txr_env' }),
      })
    );
    const r = await bootstrap.syncCatalog({ log: () => {} });
    assert.deepStrictEqual(r.prices, { basic: 'price_basic', smart: 'price_smart' });
    assert.ok(calls.some(([q, u]) => q['alarm.packages.key'] === 'smart' && u.$set['alarm.packages.$.stripePriceId'] === 'price_smart'));
    assert.strictEqual(reloads, 3);
  } finally {
    Object.assign(bootstrap._deps, saved);
    restoreStripe();
    pricing.resetToDefaults();
  }
});


group('monitoring centre certification (R6-08)');
t('cleanCertification: one line, at most 200 characters, no final period; anything but text is blank', () => {
  const { cleanCertification } = templateDefaults;
  assert.strictEqual(cleanCertification('  listed by ULC for residential\n intrusion   alarm monitoring under CAN/ULC-S301.  '), 'listed by ULC for residential intrusion alarm monitoring under CAN/ULC-S301');
  assert.strictEqual(cleanCertification('listed by ULC...'), 'listed by ULC');
  assert.strictEqual(cleanCertification('x'.repeat(250)).length, 200);
  for (const v of [undefined, null, 42, {}, ['a'], '', '   ', '.']) assert.strictEqual(cleanCertification(v), '', String(v));
});
t('resolveBrand carries it cleaned, blank by default (the agreement then says nothing about certification)', () => {
  assert.strictEqual(templateDefaults.resolveBrand(null).monitoringCentreCertification, '');
  assert.strictEqual(templateDefaults.resolveBrand({ alarm: { brand: { monitoringCentreCertification: 42 } } }).monitoringCentreCertification, '');
  const b = templateDefaults.resolveBrand({ alarm: { brand: { monitoringCentreCertification: ' listed by ULC under CAN/ULC-S301. ' } } });
  assert.strictEqual(b.monitoringCentreCertification, 'listed by ULC under CAN/ULC-S301');
});

// A small RGBA PNG (8-bit, colour type 6) written with one scanline filter,
// so the decoder behind logoInk is checked against every filter type.
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body) >>> 0);
  return Buffer.concat([len, body, crc]);
}
function makePng(w, h, pixel, filter = 0) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = w * 4;
  const rows = [];
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y += 1) {
    const line = Buffer.alloc(stride);
    for (let x = 0; x < w; x += 1) Buffer.from(pixel(x, y)).copy(line, x * 4);
    const out = Buffer.alloc(stride + 1);
    out[0] = filter;
    for (let i = 0; i < stride; i += 1) {
      const a = i >= 4 ? line[i - 4] : 0;
      const b = prev[i];
      const c = i >= 4 ? prev[i - 4] : 0;
      let p = 0;
      if (filter === 1) p = a;
      else if (filter === 2) p = b;
      else if (filter === 3) p = (a + b) >> 1;
      else if (filter === 4) {
        const q = a + b - c;
        const [pa, pb, pc] = [Math.abs(q - a), Math.abs(q - b), Math.abs(q - c)];
        p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[i + 1] = (line[i] - p) & 0xff;
    }
    rows.push(out);
    prev = line;
  }
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), pngChunk('IEND', Buffer.alloc(0))]);
}
// A wordmark: a bar of ink in the middle of a see-through (or opaque) canvas.
const inBar = (x, y) => y > 10 && y < 30 && x > 10 && x < 110;
const DARK_LOGO = makePng(120, 40, (x, y) => (inBar(x, y) ? [20, 30, 40, 255] : [0, 0, 0, 0]));
const LIGHT_LOGO = makePng(120, 40, (x, y) => (inBar(x, y) ? [250, 250, 250, 255] : [0, 0, 0, 0]));
const OPAQUE_LOGO = makePng(120, 40, (x, y) => (inBar(x, y) ? [20, 30, 40, 255] : [255, 255, 255, 255]));
const NAVY = '#0F1E2E';

group('the logo on the dark band (R4-08, R6-10)');
t('logoInk: see-through share and an ink histogram for a PNG; the same for every scanline filter; null for a JPEG, junk or nothing', () => {
  const p = templateDefaults.logoInk(DARK_LOGO);
  assert.ok(p.clear > 0.5 && p.clear < 0.7, `clear ${p.clear}`);
  assert.strictEqual(p.ink.length, 64);
  assert.ok(Math.abs(p.ink.reduce((a, b) => a + b, 0) - 1) < 1e-9, 'shares add up to 1');
  const gradient = (filter) => makePng(120, 40, (x, y) => (inBar(x, y) ? [20 + x, 30 + y, 40, 255] : [0, 0, 0, 0]), filter);
  const base = JSON.stringify(templateDefaults.logoInk(gradient(0)));
  for (const f of [1, 2, 3, 4]) assert.strictEqual(JSON.stringify(templateDefaults.logoInk(gradient(f))), base, `filter ${f}`);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
  for (const v of [jpeg, Buffer.from('not an image'), Buffer.alloc(0), null, 'x', DARK_LOGO.subarray(0, 40)]) assert.strictEqual(templateDefaults.logoInk(v), null);
});
t('logoNeedsPlate: a see-through logo with dark lettering gets the white plate on a dark band; a light, opaque or unreadable logo does not; nor on a light band', () => {
  const { logoNeedsPlate, logoInk, PLATE_COLOR } = templateDefaults;
  assert.strictEqual(PLATE_COLOR, '#FFFFFF');
  assert.strictEqual(logoNeedsPlate(DARK_LOGO, '#0B0B0B'), true);
  assert.strictEqual(logoNeedsPlate(DARK_LOGO, NAVY), true);
  assert.strictEqual(logoNeedsPlate(logoInk(DARK_LOGO), NAVY), true, 'a logoInk profile works too (emails)');
  assert.strictEqual(logoNeedsPlate(DARK_LOGO, '#E8EEF5'), false, 'dark lettering reads on a light band');
  assert.strictEqual(logoNeedsPlate(LIGHT_LOGO, NAVY), false);
  assert.strictEqual(logoNeedsPlate(OPAQUE_LOGO, NAVY), false, 'an opaque logo brings its own background');
  for (const v of [null, undefined, Buffer.from('junk'), { clear: 0.5 }, { clear: 0.5, ink: [1] }]) assert.strictEqual(logoNeedsPlate(v, NAVY), false);
  assert.strictEqual(logoNeedsPlate(DARK_LOGO, 'not a colour'), true, 'a bad band colour falls back to the default dark');
});
t('the bundled logo is light: it stays on the band without a plate', async () => {
  const bundled = await branding.getLogoBuffer();
  assert.ok(templateDefaults.logoInk(bundled), 'the bundled PNG can be read');
  assert.strictEqual(templateDefaults.logoNeedsPlate(bundled, '#0B0B0B'), false);
});
t('accentOn: the brand colour when it reads on the background, else mixed toward white (dark backgrounds) or black (light ones) until it does', () => {
  const { accentOn, contrastRatio } = templateDefaults;
  assert.strictEqual(accentOn('#F5A800', '#0B0B0B'), '#F5A800', 'amber on near-black stays amber');
  const blue = accentOn('#1F6FB2', NAVY);
  assert.notStrictEqual(blue, '#1F6FB2');
  assert.ok(contrastRatio(blue, NAVY) >= 4.5, `${blue} on navy`);
  assert.ok(contrastRatio('#1F6FB2', NAVY) < 4.5, 'the plain blue would not read');
  const onWhite = accentOn('#F5A800', '#FFFFFF');
  assert.ok(contrastRatio(onWhite, '#FFFFFF') >= 4.5 && onWhite !== '#F5A800', `${onWhite} on white`);
  const same = accentOn('#0B0B0B', '#0B0B0B');
  assert.ok(contrastRatio(same, '#0B0B0B') >= 4.5 && templateDefaults.luminance(same) > templateDefaults.luminance('#0B0B0B'), `the band colour itself becomes a lighter grey (${same})`);
  assert.ok(contrastRatio(accentOn('bad', 'worse'), '#0B0B0B') >= 4.5, 'bad input falls back to the defaults');
  assert.ok(contrastRatio(accentOn('#1F6FB2', NAVY, 3), NAVY) >= 3);
});
t('makeTheme: primaryOnDark is the primary readable on the dark colour', () => {
  assert.strictEqual(documentPdf.makeTheme({ primaryColor: '#F5A800', darkColor: '#0B0B0B' }).primaryOnDark, '#F5A800');
  const th = documentPdf.makeTheme({ primaryColor: '#1F6FB2', darkColor: NAVY });
  assert.strictEqual(th.primary, '#1F6FB2');
  assert.ok(templateDefaults.contrastRatio(th.primaryOnDark, NAVY) >= 4.5);
});
t('logoPlacement: the logo fits its box (centred or left); with a plate the padding stays inside the box and the plate surrounds the logo', () => {
  const box = { x: 40, y: 20, w: 200, h: 50 };
  const img = { width: 400, height: 100 };
  const bare = documentPdf.logoPlacement(img, box);
  assert.deepStrictEqual([bare.w, bare.h, bare.x, bare.y, bare.plate], [200, 50, 40, 20, null]);
  const tall = documentPdf.logoPlacement({ width: 100, height: 100 }, box);
  assert.deepStrictEqual([tall.w, tall.h, tall.x, tall.y], [50, 50, 115, 20], 'centred');
  assert.strictEqual(documentPdf.logoPlacement({ width: 100, height: 100 }, box, { align: 'left' }).x, 40);
  const plated = documentPdf.logoPlacement(img, box, { plate: true });
  const pad = 7; // 14% of the 50 pt box, kept between 4 and 8
  assert.deepStrictEqual([plated.w, plated.h], [144, 50 - pad * 2], 'the padding comes out of the box');
  const { plate } = plated;
  assert.deepStrictEqual([plate.x, plate.w, plate.h, plate.r], [plated.x - pad, plated.w + pad * 2, plated.h + pad * 2, 6]);
  assert.strictEqual(plate.y, plated.y - pad);
  assert.ok(plate.x >= box.x && plate.y >= box.y && plate.x + plate.w <= box.x + box.w + 1e-9 && plate.y + plate.h <= box.y + box.h + 1e-9, 'inside the box');
  assert.deepStrictEqual(documentPdf.logoPlacement(null, box).w, 200, 'no size → the box');
});

// pdfkit writes the plate as a filled white path right before the image.
const PLATE_BEFORE_IMAGE = /1 1 1 scn\nf\nq\n[^\n]+ cm\n\/I\d+ Do/;
const firstStream = (buf) => buf.toString('latin1').match(/stream\r?\n([\s\S]*?)\r?\nendstream/)[1];
const SETTING_NAVY = { alarm: { brand: { companyName: 'Acme Alarms', legalName: 'Acme Alarms Ltd.', primaryColor: '#1F6FB2', darkColor: NAVY }, taxLabel: 'HST', taxBps: 1300 } };
const AGREEMENT = {
  _id: '6560a0000000000000000001',
  number: 'GA-2026-00006',
  clientType: 'lot',
  signingMode: 'remote',
  property: { address: '12 Example Street, Anytown ON' },
  purchasers: [{ role: 'buyer', name: 'Jane Example', email: 'jane@example.com', signs: true }],
};
t('the agreement band: a dark see-through logo is drawn on the white plate, a light one straight on the band', async () => {
  const draw = async (logo) => firstStream(await agreementPdf.buildAgreementPdf(agreementPdf.agreementData(AGREEMENT, { setting: SETTING_NAVY, logo }), { compress: false }));
  const dark = await draw(DARK_LOGO);
  assert.match(dark, PLATE_BEFORE_IMAGE);
  const light = await draw(LIGHT_LOGO);
  assert.match(light, /\/I\d+ Do/, 'the logo is drawn');
  assert.doesNotMatch(light, PLATE_BEFORE_IMAGE);
});
t('document headers (code sheet, welcome packet cover): the same plate rule', async () => {
  const contract = templates.sampleContract();
  const codes = templates.sampleCodes();
  for (const key of ['code_sheet', 'welcome_packet']) {
    const tpl = templateDefaults.defaultTemplate(key);
    const draw = async (logo) => firstStream(await templates.renderDocumentTemplate(tpl, { contract, setting: SETTING_NAVY, codes, logo, meta: { compress: false } }));
    assert.match(await draw(DARK_LOGO), PLATE_BEFORE_IMAGE, key);
    const light = await draw(LIGHT_LOGO);
    assert.match(light, /\/I\d+ Do/, `${key}: the logo is drawn`);
    assert.doesNotMatch(light, PLATE_BEFORE_IMAGE, key);
  }
});
t('emails: emailLogoFrom carries the ink profile; brandLayout puts a dark logo in a white cell, a light one straight on the header', () => {
  const dark = emails.emailLogoFrom({ buffer: DARK_LOGO, sha256: 'a'.repeat(64) }, { appUrl: 'https://portal.example.com' });
  assert.deepStrictEqual([dark.width, dark.height], [144, 48]);
  assert.deepStrictEqual(dark.ink, templateDefaults.logoInk(DARK_LOGO));
  const light = emails.emailLogoFrom({ buffer: LIGHT_LOGO, sha256: 'b'.repeat(64) }, { appUrl: 'https://portal.example.com' });
  const brand = templateDefaults.resolveBrand(SETTING_NAVY);
  const plated = emails.brandLayout('<p>Hello</p>', { brand, logo: dark });
  assert.ok(plated.includes('<td bgcolor="#FFFFFF" style="background:#FFFFFF;padding:8px 12px;border-radius:6px;"><img src="https://portal.example.com/'), 'white cell around the logo');
  assert.ok(plated.includes(`<td bgcolor="${NAVY}" style="background:${NAVY};padding:12px 32px;`), 'a slimmer header around the plate');
  const bare = emails.brandLayout('<p>Hello</p>', { brand, logo: light });
  assert.ok(!bare.includes('padding:8px 12px;border-radius:6px;'), 'no plate for a light logo');
  assert.ok(bare.includes(`<td bgcolor="${NAVY}" style="background:${NAVY};padding:20px 32px;`) && bare.includes('<img src="https://portal.example.com/'));
  const legacy = emails.brandLayout('<p>Hello</p>', { brand, logo: { url: dark.url, width: 144, height: 48 } });
  assert.ok(!legacy.includes('padding:8px 12px;border-radius:6px;'), 'no ink profile (older caller) → as before');
});

group('settings routes over HTTP (stubbed models)');
const Setting = require('../../models/Setting');
const BrandAsset = require('../../models/BrandAsset');
const AlarmContract = require('../../models/AlarmContract');
const routeState = { doc: null, asset: null, inUse: [], assigned: false };
const savedStatics = {
  getSingleton: Setting.getSingleton,
  findOne: Setting.findOne,
  assetFindOneAndUpdate: BrandAsset.findOneAndUpdate,
  assetDeleteOne: BrandAsset.deleteOne,
  assetFindOne: BrandAsset.findOne,
  distinct: AlarmContract.distinct,
  exists: AlarmContract.exists,
};
function freshDoc() {
  const doc = new Setting({});
  doc.save = async () => doc; // never touches Mongo
  return doc;
}
function stubModels() {
  routeState.doc = freshDoc();
  routeState.asset = null;
  routeState.inUse = [];
  routeState.assigned = false;
  Setting.getSingleton = async () => routeState.doc;
  Setting.findOne = () => ({ select: () => ({ lean: async () => (routeState.doc ? routeState.doc.toObject() : null) }) });
  BrandAsset.findOneAndUpdate = async (q, u) => {
    routeState.asset = { key: q.key, ...u.$set };
    return routeState.asset;
  };
  BrandAsset.deleteOne = async () => {
    routeState.asset = null;
    return { deletedCount: 1 };
  };
  BrandAsset.findOne = () => ({ select: () => ({ lean: async () => (routeState.asset ? { sha256: routeState.asset.sha256 } : null) }) });
  // inUse: the same list for every distinct() call, or (field, filter) => list.
  AlarmContract.distinct = async (field, filter) => (typeof routeState.inUse === 'function' ? routeState.inUse(field, filter) : routeState.inUse);
  AlarmContract.exists = async () => (routeState.assigned ? { _id: 'x' } : null);
}
function restoreModels() {
  Setting.getSingleton = savedStatics.getSingleton;
  Setting.findOne = savedStatics.findOne;
  BrandAsset.findOneAndUpdate = savedStatics.assetFindOneAndUpdate;
  BrandAsset.deleteOne = savedStatics.assetDeleteOne;
  BrandAsset.findOne = savedStatics.assetFindOne;
  AlarmContract.distinct = savedStatics.distinct;
  AlarmContract.exists = savedStatics.exists;
}
let settingsServer = null;
function request(method, path, { json, multipart } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    let body = null;
    if (json !== undefined) {
      body = Buffer.from(JSON.stringify(json));
      headers['content-type'] = 'application/json';
    } else if (multipart) {
      const boundary = 'xxBOUNDARYxx';
      const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${multipart.field || 'file'}"; filename="${multipart.filename}"\r\nContent-Type: ${multipart.type}\r\n\r\n`);
      body = Buffer.concat([head, multipart.data, Buffer.from(`\r\n--${boundary}--\r\n`)]);
      headers['content-type'] = `multipart/form-data; boundary=${boundary}`;
    }
    if (body) headers['content-length'] = body.length;
    const req = http.request({ port: settingsServer.address().port, path, method, headers }, (res) => {
      let data = '';
      res.on('data', (d) => (data += d));
      res.on('end', () => {
        let parsed = null;
        try {
          parsed = JSON.parse(data);
        } catch {
          parsed = data;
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
  const log = console.log;
  const warn = console.warn;
  console.log = () => {};
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    console.warn = warn;
  }
};

t('setup: stubbed models, router behind a fake admin session', async () => {
  stubModels();
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  // The req.user middleware/auth sets for an admin (§4.2): manager on both modules.
  app.use((req, res, next) => {
    req.user = {
      id: 'u-admin',
      sub: 'u-admin',
      username: 'tester',
      name: 'Tester',
      role: 'admin',
      admin: true,
      active: true,
      modules: { appointments: 'manager', monitoring: 'manager' },
      mustChangePassword: false,
    };
    next();
  });
  app.use('/api/settings', settingsRouter);
  settingsServer = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
});
t('PATCH /alarm: 400 with field + problems on bad input, 200 + view on good input', async () => {
  const bad = await request('PATCH', '/api/settings/alarm', { json: { payLinkTtlDays: 500, accountPrefix: '!' } });
  assert.strictEqual(bad.status, 400);
  assert.strictEqual(bad.body.error, 'validation_failed');
  assert.strictEqual(bad.body.field, 'payLinkTtlDays');
  assert.strictEqual(bad.body.problems.length, 2);
  const ok = await quiet(() => request('PATCH', '/api/settings/alarm', { json: { requireClosedLot: true, failedPaymentReminderDays: [5, 1], install: { installerName: 'Sam' }, accountPrefix: 'ap' } }));
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.body.requireClosedLot, true);
  assert.deepStrictEqual(ok.body.failedPaymentReminderDays, [1, 5]);
  assert.strictEqual(ok.body.install.installerName, 'Sam');
  assert.strictEqual(ok.body.install.panelModel, 'Qolsys IQ Panel 4');
  assert.strictEqual(ok.body.accountPrefix, 'AP');
  assert.strictEqual(ok.body.nextAccountNumber, 'AP84501');
  assert.strictEqual(routeState.doc.alarm.requireClosedLot, true);
  assert.strictEqual(routeState.doc.alarm.install.installerName, 'Sam');
});
t('PATCH /alarm: the account counter can only move before numbers exist (409 after)', async () => {
  const ok = await quiet(() => request('PATCH', '/api/settings/alarm', { json: { accountSeq: 1000 } }));
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.body.nextAccountNumber, 'AP01001');
  const tooBig = await request('PATCH', '/api/settings/alarm', { json: { accountSeq: 100000 } });
  assert.strictEqual(tooBig.status, 400);
  assert.strictEqual(tooBig.body.field, 'accountSeq');
  routeState.assigned = true;
  const locked = await request('PATCH', '/api/settings/alarm', { json: { accountSeq: 5 } });
  assert.strictEqual(locked.status, 409);
  assert.strictEqual(locked.body.error, 'invalid_state');
  assert.strictEqual(locked.body.field, 'accountSeq');
  assert.ok(/account counter can no longer be changed/.test(locked.body.message));
  routeState.assigned = false;
});
t('PATCH /alarm: the prefix and the digits are locked too once numbers exist; re-sending the current values is fine; the next number must fit the digits', async () => {
  // State from the previous tests: prefix AP, 5 digits, counter 1000.
  const noRoom = await request('PATCH', '/api/settings/alarm', { json: { accountDigits: 3 } });
  assert.strictEqual(noRoom.status, 400);
  assert.strictEqual(noRoom.body.field, 'accountDigits');
  assert.ok(/\(1001\) does not fit in 3 digits/.test(noRoom.body.message), noRoom.body.message);
  const bothBad = await request('PATCH', '/api/settings/alarm', { json: { accountSeq: 999, accountDigits: 3 } });
  assert.strictEqual(bothBad.status, 400);
  assert.strictEqual(bothBad.body.field, 'accountDigits');
  routeState.assigned = true;
  const digits = await request('PATCH', '/api/settings/alarm', { json: { accountDigits: 6 } });
  assert.strictEqual(digits.status, 409);
  assert.strictEqual(digits.body.error, 'invalid_state');
  assert.strictEqual(digits.body.field, 'accountDigits');
  assert.ok(/number of digits can no longer be changed/.test(digits.body.message), digits.body.message);
  const prefix = await request('PATCH', '/api/settings/alarm', { json: { accountPrefix: 'zz' } });
  assert.strictEqual(prefix.status, 409);
  assert.strictEqual(prefix.body.field, 'accountPrefix');
  const same = await quiet(() => request('PATCH', '/api/settings/alarm', { json: { accountPrefix: 'ap', accountDigits: 5, accountSeq: 1000, payLinkTtlDays: 21 } }));
  assert.strictEqual(same.status, 200, JSON.stringify(same.body));
  assert.strictEqual(same.body.payLinkTtlDays, 21);
  assert.strictEqual(same.body.nextAccountNumber, 'AP01001');
  assert.strictEqual(routeState.doc.alarm.accountDigits, 5);
  routeState.assigned = false;
});
t('PATCH /alarm/brand: validation 400, otherwise merged brand in the view', async () => {
  const bad = await request('PATCH', '/api/settings/alarm/brand', { json: { primaryColor: 'orange' } });
  assert.strictEqual(bad.status, 400);
  assert.strictEqual(bad.body.field, 'primaryColor');
  const empty = await request('PATCH', '/api/settings/alarm/brand', { json: { bogus: 1 } });
  assert.strictEqual(empty.status, 400);
  const ok = await quiet(() => request('PATCH', '/api/settings/alarm/brand', { json: { companyName: 'Acme Security', phone: '(416) 555-0100', tagline: '' } }));
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.body.brand.companyName, 'Acme Security');
  assert.strictEqual(ok.body.brand.phoneDigits, '4165550100');
  assert.strictEqual(routeState.doc.alarm.brand.phoneDigits, '4165550100', 'derived digits are stored with the phone');
  assert.strictEqual(ok.body.brand.tagline, 'Professional alarm monitoring');
  assert.strictEqual(ok.body.logoCustom, false);
  assert.strictEqual(routeState.doc.alarm.brand.companyName, 'Acme Security');
});
t('PATCH /alarm/brand: the monitoring centre certification (R6-08) is checked, cleaned, shown in the view and clears the legal confirmation when it changes', async () => {
  const notText = await request('PATCH', '/api/settings/alarm/brand', { json: { monitoringCentreCertification: 42 } });
  assert.strictEqual(notText.status, 400);
  assert.strictEqual(notText.body.field, 'monitoringCentreCertification');
  const long = await request('PATCH', '/api/settings/alarm/brand', { json: { monitoringCentreCertification: 'x'.repeat(201) } });
  assert.strictEqual(long.status, 400);
  assert.strictEqual(long.body.field, 'monitoringCentreCertification');
  assert.ok(!routeState.doc.alarm.brand.monitoringCentreCertification, 'nothing stored on a 400');
  routeState.doc.alarm.legalDetailsConfirmedAt = new Date('2026-12-01T12:00:00Z');
  routeState.doc.alarm.legalDetailsConfirmedBy = 'Tester';
  const ok = await quiet(() => request('PATCH', '/api/settings/alarm/brand', { json: { monitoringCentreCertification: '  listed by ULC for residential intrusion\nalarm monitoring under CAN/ULC-S301.  ' } }));
  assert.strictEqual(ok.status, 200, JSON.stringify(ok.body).slice(0, 300));
  const cleaned = 'listed by ULC for residential intrusion alarm monitoring under CAN/ULC-S301';
  assert.strictEqual(routeState.doc.alarm.brand.monitoringCentreCertification, cleaned);
  assert.strictEqual(ok.body.brand.monitoringCentreCertification, cleaned);
  assert.strictEqual(ok.body.brandDefaults.monitoringCentreCertification, '');
  assert.strictEqual(ok.body.legal.confirmed, false, 'the agreement wording changed: confirm again');
  // The same value again is no change: the confirmation stays.
  routeState.doc.alarm.legalDetailsConfirmedAt = new Date('2026-12-02T12:00:00Z');
  const same = await quiet(() => request('PATCH', '/api/settings/alarm/brand', { json: { monitoringCentreCertification: `${cleaned}.` } }));
  assert.strictEqual(same.status, 200);
  assert.strictEqual(same.body.legal.confirmed, true);
  // Blank (or null) clears it, and that is a change again.
  const cleared = await quiet(() => request('PATCH', '/api/settings/alarm/brand', { json: { monitoringCentreCertification: null } }));
  assert.strictEqual(cleared.status, 200);
  assert.strictEqual(routeState.doc.alarm.brand.monitoringCentreCertification, '');
  assert.strictEqual(cleared.body.brand.monitoringCentreCertification, '');
  assert.strictEqual(cleared.body.legal.confirmed, false);
  const get = await request('GET', '/api/settings');
  assert.strictEqual(get.body.alarm.brand.monitoringCentreCertification, '');
});
t('POST /alarm/brand/logo: sniffed types only, inert SVG only, 2 MB cap, stored + logoAsset set; DELETE resets', async () => {
  const png = fs.readFileSync(branding.LOGO_PATH);
  const gif = await request('POST', '/api/settings/alarm/brand/logo', { multipart: { filename: 'logo.png', type: 'image/png', data: Buffer.from('GIF89a' + 'x'.repeat(100)) } });
  assert.strictEqual(gif.status, 400);
  assert.strictEqual(gif.body.error, 'invalid_document');
  const evil = await request('POST', '/api/settings/alarm/brand/logo', { multipart: { filename: 'logo.svg', type: 'image/svg+xml', data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>') } });
  assert.strictEqual(evil.status, 400);
  assert.ok(/scripts/.test(evil.body.message));
  const missing = await request('POST', '/api/settings/alarm/brand/logo', { json: {} });
  assert.strictEqual(missing.status, 400);
  const huge = await request('POST', '/api/settings/alarm/brand/logo', { multipart: { filename: 'big.png', type: 'image/png', data: Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024)]) } });
  assert.strictEqual(huge.status, 413);
  assert.strictEqual(huge.body.error, 'document_too_large');
  const wrongField = await request('POST', '/api/settings/alarm/brand/logo', { multipart: { field: 'other', filename: 'logo.png', type: 'image/png', data: png } });
  assert.strictEqual(wrongField.status, 400, 'unexpected field is a multer error → 400');
  const ok = await quiet(() => request('POST', '/api/settings/alarm/brand/logo', { multipart: { filename: 'anything.bin', type: 'application/octet-stream', data: png } }));
  assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
  assert.strictEqual(ok.body.contentType, 'image/png', 'type from the bytes, not the client');
  assert.strictEqual(ok.body.size, png.length);
  assert.ok(/^\/api\/brand\/logo\?v=[0-9a-f]{12}$/.test(ok.body.logoUrl));
  assert.strictEqual(ok.body.alarm.logoCustom, true);
  assert.strictEqual(routeState.asset.key, 'logo');
  assert.strictEqual(routeState.asset.sha256, ok.body.sha256);
  assert.strictEqual(routeState.asset.uploadedBy, 'tester');
  assert.strictEqual(routeState.doc.alarm.brand.logoAsset, 'logo');
  const svg = await quiet(() => request('POST', '/api/settings/alarm/brand/logo', { multipart: { filename: 'logo.svg', type: 'image/svg+xml', data: Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#F5A800"/></svg>') } }));
  assert.strictEqual(svg.status, 200);
  assert.strictEqual(svg.body.contentType, 'image/svg+xml');
  const del = await quiet(() => request('DELETE', '/api/settings/alarm/brand/logo'));
  assert.strictEqual(del.status, 200);
  assert.strictEqual(del.body.logoUrl, '/api/brand/logo');
  assert.strictEqual(routeState.asset, null);
  assert.strictEqual(routeState.doc.alarm.brand.logoAsset, '');
  assert.strictEqual(del.body.alarm.logoCustom, false);
});
t('POST /alarm/brand/logo: when the Settings save fails after a FIRST upload the asset is removed again, so the flag and the bytes stay consistent', async () => {
  const png = fs.readFileSync(branding.LOGO_PATH);
  const realSave = routeState.doc.save;
  routeState.doc.save = async () => {
    throw new Error('db down');
  };
  try {
    const r = await quiet(() => request('POST', '/api/settings/alarm/brand/logo', { multipart: { filename: 'logo.png', type: 'image/png', data: png } }));
    assert.strictEqual(r.status, 502);
    assert.strictEqual(r.body.error, 'upstream_error');
    assert.strictEqual(routeState.asset, null, 'the just-stored asset was removed again');
    assert.strictEqual(routeState.doc.alarm.brand.logoAsset, '', 'the in-memory flag is rolled back too');
  } finally {
    routeState.doc.save = realSave;
  }
  // A replacement upload whose save fails keeps the (replaced) asset: the flag was already 'logo'.
  const first = await quiet(() => request('POST', '/api/settings/alarm/brand/logo', { multipart: { filename: 'logo.png', type: 'image/png', data: png } }));
  assert.strictEqual(first.status, 200);
  routeState.doc.save = async () => {
    throw new Error('db down');
  };
  try {
    const again = await quiet(() => request('POST', '/api/settings/alarm/brand/logo', { multipart: { filename: 'logo.png', type: 'image/png', data: png } }));
    assert.strictEqual(again.status, 502);
    assert.ok(routeState.asset && routeState.asset.key === 'logo', 'the asset stays');
    assert.strictEqual(routeState.doc.alarm.brand.logoAsset, 'logo');
  } finally {
    routeState.doc.save = realSave;
  }
  const del = await quiet(() => request('DELETE', '/api/settings/alarm/brand/logo'));
  assert.strictEqual(del.status, 200);
  assert.strictEqual(routeState.asset, null);
});
t('PATCH /alarm/packages: 400 on bad rows, 400 when the signing form cannot offer the list, 409 when a removed package is in use, 200 reconfigures live pricing', async () => {
  const savedSignable = settingsRouter._deps.signableKeys;
  try {
    const bad = await request('PATCH', '/api/settings/alarm/packages', { json: { packages: [{ key: 'basic', label: 'B', unitCents: 5 }] } });
    assert.strictEqual(bad.status, 400);
    assert.strictEqual(bad.body.field, 'packages.0.unitCents');
    // While the DocuSign radio group / PDF anchors are static (basic / smart),
    // both must stay enabled and nothing else may be enabled.
    settingsRouter._deps.signableKeys = () => ['basic', 'smart'];
    const basicSmart = [{ key: 'basic', label: 'B', unitCents: 2499 }, { key: 'smart', label: 'S', unitCents: 3299 }];
    const disabled = await request('PATCH', '/api/settings/alarm/packages', { json: { packages: [basicSmart[0], { ...basicSmart[1], enabled: false }] } });
    assert.strictEqual(disabled.status, 400);
    assert.strictEqual(disabled.body.error, 'validation_failed');
    assert.strictEqual(disabled.body.field, 'packages.1.enabled');
    assert.ok(/"S" must stay enabled/.test(disabled.body.message), disabled.body.message);
    const extra = await request('PATCH', '/api/settings/alarm/packages', { json: { packages: [...basicSmart, { key: 'premium', label: 'Premium', unitCents: 4999 }] } });
    assert.strictEqual(extra.status, 400);
    assert.strictEqual(extra.body.field, 'packages.2.enabled');
    assert.ok(/"Premium" cannot be offered yet/.test(extra.body.message), extra.body.message);
    const removed = await request('PATCH', '/api/settings/alarm/packages', { json: { packages: [basicSmart[1]] } });
    assert.strictEqual(removed.status, 400);
    assert.strictEqual(removed.body.field, 'packages');
    assert.strictEqual(pricing.quote('basic').unitCents, 2499, 'nothing was saved');
    assert.strictEqual(routeState.doc.alarm.packages.length, 0);
    // A disabled extra package (kept for old contracts) is fine.
    const legacy = await quiet(() => request('PATCH', '/api/settings/alarm/packages', { json: { packages: [...basicSmart, { key: 'legacy', label: 'Legacy', unitCents: 999, enabled: false }] } }));
    assert.strictEqual(legacy.status, 200, JSON.stringify(legacy.body));
    assert.deepStrictEqual(legacy.body.packages.map((p) => [p.key, p.enabled]), [['basic', true], ['smart', true], ['legacy', false]]);
    assert.deepStrictEqual(legacy.body.signing, { customPackages: false, signableKeys: ['basic', 'smart'] });
    assert.deepStrictEqual(legacy.body.warnings, []);
    // Once the signing flow builds its radios from the list (signers.ANCHORS.packageFor), any list goes.
    settingsRouter._deps.signableKeys = () => null;
    routeState.inUse = ['smart'];
    const used = await quiet(() => request('PATCH', '/api/settings/alarm/packages', { json: { packages: [{ key: 'basic', label: 'B', unitCents: 2499 }] } }));
    assert.strictEqual(used.status, 409);
    assert.strictEqual(used.body.error, 'invalid_state');
    assert.deepStrictEqual(used.body.inUse, ['smart']);
    // Named by its label, with advice the owner can follow (the plan is in the list).
    assert.deepStrictEqual(used.body.inUseLabels, ['S']);
    assert.ok(/^“S” is still used by existing contracts, so it cannot be removed\. Switch it off instead/.test(used.body.message), used.body.message);
    assert.ok(!/[!—]/.test(used.body.message), used.body.message);
    routeState.inUse = [];
    const ok = await quiet(() =>
      request('PATCH', '/api/settings/alarm/packages', {
        json: { packages: [{ key: 'basic', label: 'Basic Plus', unitCents: 2599 }, { key: 'smart', label: 'Smart', unitCents: 3299, enabled: false }], taxBps: 1300, taxLabel: 'HST' },
      })
    );
    assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
    assert.deepStrictEqual(ok.body.packages.map((p) => [p.key, p.label, p.unitCents, p.totalCents, p.enabled, p.lookupKey]), [
      ['basic', 'Basic Plus', 2599, 2937, true, 'genius_monitoring_basic_monthly'],
      ['smart', 'Smart', 3299, 3728, false, 'genius_monitoring_smart_monthly'],
    ]);
    assert.strictEqual(ok.body.pricingSource, 'settings');
    assert.strictEqual(ok.body.pricingUpdatedBy, 'tester');
    assert.ok(ok.body.pricingUpdatedAt);
    assert.strictEqual(pricing.quote('basic').unitCents, 2599, 'live pricing follows the save');
    assert.strictEqual(pricing.isPackageEnabled('smart'), false);
    assert.strictEqual(routeState.doc.alarm.packages.length, 2);
    assert.strictEqual(routeState.doc.alarm.packages[0].stripePriceId, '');
    assert.strictEqual(ok.body.signing.customPackages, true);
    assert.deepStrictEqual(ok.body.warnings, []);
    // The view warns when a stored list no longer fits a static signing form.
    settingsRouter._deps.signableKeys = () => ['basic', 'smart'];
    const view = await request('GET', '/api/settings');
    assert.strictEqual(view.status, 200);
    assert.deepStrictEqual(view.body.alarm.signing, { customPackages: false, signableKeys: ['basic', 'smart'] });
    assert.strictEqual(view.body.alarm.warnings.length, 1, view.body.alarm.warnings.join(' | '));
    assert.ok(/"Smart" must stay enabled/.test(view.body.alarm.warnings[0]), view.body.alarm.warnings[0]);
  } finally {
    settingsRouter._deps.signableKeys = savedSignable;
    pricing.resetToDefaults();
  }
});
t('PATCH /alarm/packages: custom plans on contracts never block a save (R4-01); plans an open agreement still offers cannot be removed', async () => {
  const savedSignable = settingsRouter._deps.signableKeys;
  try {
    settingsRouter._deps.signableKeys = () => null;
    const catalog = [{ key: 'basic', label: 'Basic monitoring', unitCents: 2499 }, { key: 'smart', label: 'Smart home monitoring', unitCents: 3299 }];
    // A client signed a custom plan (c_ key, no Settings entry): it shows up
    // as a contract package, in open offers and in a sent price table.
    const calls = [];
    routeState.inUse = (field, filter) => {
      calls.push({ field, filter });
      if (field === 'package') return ['c_abc123'];
      if (field === 'offer.key') return ['basic', 'c_abc123', 'c_def456'];
      if (field === 'priceTable.package') return ['basic', 'c_zzz999'];
      return [];
    };
    const same = await quiet(() => request('PATCH', '/api/settings/alarm/packages', { json: { packages: catalog, taxBps: 1300, taxLabel: 'HST' } }));
    assert.strictEqual(same.status, 200, JSON.stringify(same.body));
    // A tax-only change is saved too.
    const tax = await quiet(() => request('PATCH', '/api/settings/alarm/packages', { json: { packages: catalog, taxBps: 1500, taxLabel: 'HST' } }));
    assert.strictEqual(tax.status, 200, JSON.stringify(tax.body));
    assert.strictEqual(routeState.doc.alarm.taxBps, 1500);
    assert.strictEqual(pricing.getTax().taxBps, 1500);
    // Adding a plan is saved too.
    const added = await quiet(() => request('PATCH', '/api/settings/alarm/packages', { json: { packages: [...catalog, { key: 'seasonal', label: 'Cottage seasonal', unitCents: 1999 }], taxBps: 1500, taxLabel: 'HST' } }));
    assert.strictEqual(added.status, 200, JSON.stringify(added.body));
    assert.deepStrictEqual(added.body.packages.map((p) => p.key), ['basic', 'smart', 'seasonal']);
    // The offer and price-table checks only look at open agreements.
    const offerCall = calls.find((c) => c.field === 'offer.key');
    assert.deepStrictEqual(offerCall.filter.status, { $in: ['draft', 'sent'] });
    assert.strictEqual(offerCall.filter.offer.$elemMatch.source, 'catalog');
    assert.deepStrictEqual(calls.find((c) => c.field === 'priceTable.package').filter, { status: 'sent' });
    // Removing a catalog plan a sent agreement still offers is refused, by name.
    routeState.inUse = (field) => (field === 'priceTable.package' ? ['c_zzz999', 'seasonal'] : field === 'package' ? ['c_abc123'] : []);
    const removed = await quiet(() => request('PATCH', '/api/settings/alarm/packages', { json: { packages: catalog, taxBps: 1500, taxLabel: 'HST' } }));
    assert.strictEqual(removed.status, 409, JSON.stringify(removed.body));
    assert.deepStrictEqual(removed.body.inUse, ['seasonal']);
    assert.deepStrictEqual(removed.body.inUseLabels, ['Cottage seasonal']);
    assert.ok(/^“Cottage seasonal” is still used by existing contracts/.test(removed.body.message), removed.body.message);
    assert.deepStrictEqual(routeState.doc.alarm.packages.map((p) => p.key), ['basic', 'smart', 'seasonal'], 'nothing was saved');
    // Switching it off instead is saved.
    const off = await quiet(() => request('PATCH', '/api/settings/alarm/packages', { json: { packages: [...catalog, { key: 'seasonal', label: 'Cottage seasonal', unitCents: 1999, enabled: false }], taxBps: 1500, taxLabel: 'HST' } }));
    assert.strictEqual(off.status, 200, JSON.stringify(off.body));
    // Two plans in use are listed together.
    routeState.inUse = (field) => (field === 'package' ? ['smart', 'basic'] : []);
    const both = await quiet(() => request('PATCH', '/api/settings/alarm/packages', { json: { packages: [{ key: 'other', label: 'Other', unitCents: 1000 }] } }));
    assert.strictEqual(both.status, 409);
    assert.deepStrictEqual(both.body.inUse, ['basic', 'smart']);
    assert.ok(/^“Basic monitoring” and “Smart home monitoring” are still used by existing contracts, so they cannot be removed\. Switch them off instead/.test(both.body.message), both.body.message);
  } finally {
    routeState.inUse = [];
    settingsRouter._deps.signableKeys = savedSignable;
    pricing.resetToDefaults();
  }
});
t('PATCH /alarm/packages: a new tax rate waits while sent or signed unpaid agreements show the current one (R4-01); the label and an unchanged rate always save', async () => {
  const savedSignable = settingsRouter._deps.signableKeys;
  try {
    settingsRouter._deps.signableKeys = () => null;
    const catalog = [{ key: 'basic', label: 'Basic monitoring', unitCents: 2499 }, { key: 'smart', label: 'Smart home monitoring', unitCents: 3299 }];
    const calls = [];
    let held = { sent: ['NW-2026-00013'], unpaid: ['NW-2026-00021', 'NW-2026-00017'] };
    routeState.inUse = (field, filter) => {
      calls.push({ field, filter });
      if (field === 'package') return ['c_abc123']; // a custom plan never blocks
      if (field !== 'number') return [];
      if (filter.status === 'sent') return held.sent;
      if (filter.status === 'awaiting_payment') return held.unpaid;
      return [];
    };
    // The same rate with a new label: saved, and no agreement is looked up.
    const label = await quiet(() => request('PATCH', '/api/settings/alarm/packages', { json: { packages: catalog, taxBps: 1300, taxLabel: 'Sales tax' } }));
    assert.strictEqual(label.status, 200, JSON.stringify(label.body));
    assert.strictEqual(routeState.doc.alarm.taxLabel, 'Sales tax');
    assert.ok(!calls.some((c) => c.field === 'number'), 'an unchanged rate checks nothing');
    // A new rate: refused with the agreements that show the current one, nothing saved.
    const r = await quiet(() => request('PATCH', '/api/settings/alarm/packages', { json: { packages: catalog, taxBps: 1500, taxLabel: 'HST' } }));
    assert.strictEqual(r.status, 409, JSON.stringify(r.body));
    assert.strictEqual(r.body.error, 'invalid_state');
    assert.strictEqual(r.body.field, 'taxBps');
    assert.strictEqual(r.body.inUse, undefined, 'not a plan refusal: the form shows this message as it is');
    assert.deepStrictEqual(r.body.agreements, ['NW-2026-00013', 'NW-2026-00017', 'NW-2026-00021']);
    assert.deepStrictEqual(r.body.taxBps, { from: 1300, to: 1500 });
    assert.strictEqual(
      r.body.message,
      'The tax rate cannot change from 13% to 15% yet: 1 sent agreement waiting for signature and 2 signed agreements waiting for payment show 13% (NW-2026-00013, NW-2026-00017 and NW-2026-00021), and their clients could not pay at 15%. Change the rate after they are paid, or cancel them first.'
    );
    assert.ok(!/[!—]/.test(r.body.message), r.body.message);
    assert.strictEqual(routeState.doc.alarm.taxBps, 1300, 'nothing was saved');
    assert.strictEqual(routeState.doc.alarm.taxLabel, 'Sales tax');
    assert.strictEqual(pricing.getTax().taxBps, 1300);
    // Sent agreements count by their printed rows, signed ones by the price
    // they will be charged; live subscriptions and legacy rows without a price never count.
    const sentCall = calls.find((c) => c.field === 'number' && c.filter.status === 'sent');
    assert.deepStrictEqual(sentCall.filter.priceTable, { $elemMatch: { unitCents: { $gt: 0 }, taxBps: { $ne: 1500 } } });
    const unpaidCall = calls.find((c) => c.field === 'number' && c.filter.status === 'awaiting_payment');
    assert.deepStrictEqual(unpaidCall.filter['pricing.taxBps'], { $ne: 1500 });
    assert.deepStrictEqual(unpaidCall.filter['pricing.unitCents'], { $gt: 0 });
    assert.deepStrictEqual(unpaidCall.filter['billing.subscriptionId'], { $in: [null, ''] });
    assert.ok(!calls.some((c) => c.field === 'number' && /active|past_due|unpaid/.test(JSON.stringify(c.filter.status))), 'live subscriptions are not checked');
    // One agreement: the words follow.
    held = { sent: [], unpaid: ['NW-2026-00021'] };
    const one = await quiet(() => request('PATCH', '/api/settings/alarm/packages', { json: { packages: catalog, taxBps: 1350, taxLabel: 'HST' } }));
    assert.strictEqual(one.status, 409);
    assert.strictEqual(
      one.body.message,
      'The tax rate cannot change from 13% to 13.5% yet: 1 signed agreement waiting for payment shows 13% (NW-2026-00021), and that client could not pay at 13.5%. Change the rate after it is paid, or cancel it first.'
    );
    // Many: five numbers and a count.
    held = { sent: ['NW-2026-00001', 'NW-2026-00002', 'NW-2026-00003', 'NW-2026-00004'], unpaid: ['NW-2026-00005', 'NW-2026-00006', 'NW-2026-00007'] };
    const many = await quiet(() => request('PATCH', '/api/settings/alarm/packages', { json: { packages: catalog, taxBps: 1500, taxLabel: 'HST' } }));
    assert.strictEqual(many.status, 409);
    assert.ok(/show 13% \(NW-2026-00001, NW-2026-00002, NW-2026-00003, NW-2026-00004, NW-2026-00005 and 2 more\)/.test(many.body.message), many.body.message);
    assert.strictEqual(many.body.agreements.length, 7);
    // Once they are paid or cancelled, the new rate is saved and goes live.
    held = { sent: [], unpaid: [] };
    const saved = await quiet(() => request('PATCH', '/api/settings/alarm/packages', { json: { packages: catalog, taxBps: 1500, taxLabel: 'HST' } }));
    assert.strictEqual(saved.status, 200, JSON.stringify(saved.body));
    assert.strictEqual(routeState.doc.alarm.taxBps, 1500);
    assert.strictEqual(pricing.getTax().taxBps, 1500);
    // A form without the rate keeps it and checks nothing.
    calls.length = 0;
    held = { sent: ['NW-2026-00013'], unpaid: [] };
    const noRate = await quiet(() => request('PATCH', '/api/settings/alarm/packages', { json: { packages: catalog, taxLabel: 'HST' } }));
    assert.strictEqual(noRate.status, 200, JSON.stringify(noRate.body));
    assert.strictEqual(routeState.doc.alarm.taxBps, 1500);
    assert.ok(!calls.some((c) => c.field === 'number'));
  } finally {
    routeState.inUse = [];
    settingsRouter._deps.signableKeys = savedSignable;
    pricing.resetToDefaults();
  }
});
t('POST /alarm/packages/sync-stripe: 503 not_configured without Stripe', async () => {
  const saved = env.stripe.configured;
  try {
    env.stripe.configured = false;
    const r = await request('POST', '/api/settings/alarm/packages/sync-stripe');
    assert.strictEqual(r.status, 503);
    assert.strictEqual(r.body.error, 'not_configured');
  } finally {
    env.stripe.configured = saved;
  }
});
t('PATCH /email-provider is gone (404): routing is fixed per module, the deprecated setting is never written', async () => {
  for (const provider of ['resend', 'smtp', 'auto']) {
    const r = await request('PATCH', '/api/settings/email-provider', { json: { provider } });
    assert.strictEqual(r.status, 404);
  }
  assert.strictEqual(routeState.doc.email.provider, 'auto', 'untouched schema default');
});
t('POST /test/resend: 503 not_configured without the key (health stored; same status as errors.js / sync-stripe), 400 on a bad address', async () => {
  const saved = { ...env.resend };
  try {
    Object.assign(env.resend, { configured: false });
    const r = await request('POST', '/api/settings/test/resend', { json: {} });
    assert.strictEqual(r.status, 503);
    assert.strictEqual(r.body.ok, false);
    assert.strictEqual(r.body.error, 'not_configured');
    assert.strictEqual(routeState.doc.resendHealth.ok, false);
    assert.ok(routeState.doc.resendHealth.checkedAt instanceof Date);
    assert.ok(/RESEND_API_KEY/.test(routeState.doc.resendHealth.message));
    const bad = await request('POST', '/api/settings/test/resend', { json: { to: 'nope' } });
    assert.strictEqual(bad.status, 400);
    assert.strictEqual(bad.body.field, 'to');
  } finally {
    Object.assign(env.resend, saved);
  }
});
t('GET /api/settings answers with the alarm view and the per-module email block (stubbed Setting)', async () => {
  const r = await request('GET', '/api/settings');
  assert.strictEqual(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.strictEqual(r.body.alarm.brand.companyName, 'Acme Security');
  assert.strictEqual(r.body.email.appointments.provider, 'smtp');
  assert.strictEqual(r.body.email.monitoring.provider, 'resend');
  assert.strictEqual(r.body.email.monitoring.fromName, 'Acme Security', 'the brand, not the appointments sender name');
  assert.strictEqual(r.body.email.options, undefined, 'no provider choice any more');
  assert.strictEqual(typeof r.body.resend.configured, 'boolean');
  assert.ok(Array.isArray(r.body.alarm.packages));
  assert.ok(!JSON.stringify(r.body).includes('RESEND_API_KEY='), 'no secrets');
});
t('teardown', async () => {
  restoreModels();
  await new Promise((resolve) => settingsServer.close(resolve));
});

module.exports = done();
