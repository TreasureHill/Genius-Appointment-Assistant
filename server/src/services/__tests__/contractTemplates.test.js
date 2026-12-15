/**
 * Document / email templates (S2a): the placeholder context, the Handlebars
 * renderers and helpers, the markup parser and the pdfkit document renderer,
 * the DocumentTemplate store (save / reset / history / seed) over an
 * in-memory fake model, template-first email rendering, the defaults and the
 * placeholder catalog. No DB, no network.
 */
const assert = require('assert');
const { t, group, done } = require('./contractHarness')(__filename);
const templates = require('../contracts/templates');
const defaults = require('../contracts/templateDefaults');
const documentPdf = require('../contracts/documentPdf');
const env = require('../../config/env');

const { DEFAULTS, TEMPLATE_KEYS, EMAIL_TEMPLATE_KEYS, PDF_TEMPLATE_KEYS } = defaults;

// 1x1 transparent PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

// Text runs of an uncompressed pdfkit file (same trick as contractPdf.test.js).
const WIN_ANSI = { '\x96': '–', '\x97': '—', '\x85': '…' };
const decode = (hex) => Buffer.from(hex, 'hex').toString('latin1').replace(/[\x96\x97\x85]/g, (c) => WIN_ANSI[c]);
function pdfText(buf) {
  const out = [];
  for (const line of buf.toString('latin1').split('\n')) {
    if (/\] TJ$/.test(line)) out.push([...line.matchAll(/<([0-9a-f]*)>/g)].map((m) => decode(m[1])).join(''));
  }
  return out.join(' ').replace(/\s+/g, ' ');
}
const pageCount = (buf) => (buf.toString('latin1').match(/\/Type \/Page\b(?!s)/g) || []).length;
const textOf = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');

const contract = templates.sampleContract();
const setting = templates.sampleSetting();
const codes = templates.sampleCodes();
const NOW = new Date('2026-12-14T15:00:00Z');

// ---------------------------------------------------------------------------
group('buildContext (pure)');

const isStringy = (o, path = '') => {
  for (const [k, v] of Object.entries(o)) {
    if (Array.isArray(v)) v.forEach((x, i) => (x && typeof x === 'object' ? isStringy(x, `${path}${k}[${i}].`) : assert.strictEqual(typeof x, 'string', `${path}${k}[${i}]`)));
    else if (v && typeof v === 'object') isStringy(v, `${path}${k}.`);
    else assert.strictEqual(typeof v, 'string', `${path}${k} is ${typeof v}`);
  }
};

t('every §4.2 key exists with string values, even for an empty contract', () => {
  const ctx = templates.buildContext({});
  for (const k of ['brand', 'homeowner', 'purchasers', 'property', 'account', 'system', 'package', 'pricing', 'contract', 'billing', 'payment', 'links', 'callList', 'dates', 'owner', 'recipient', 'flags', 'settings', 'alert']) {
    assert.ok(k in ctx, k);
  }
  isStringy(ctx);
  assert.strictEqual(ctx.codes, undefined, 'no codes unless passed');
  assert.strictEqual(ctx.homeowner.name, '');
  assert.strictEqual(ctx.pricing.total, '');
  assert.strictEqual(ctx.brand.companyName, 'Apex Surveillance');
  assert.strictEqual(ctx.account.monitoredBy, 'Apex Monitoring');
  assert.strictEqual(ctx.system.appName, 'Alarm.com app');
  assert.strictEqual(ctx.links.portal, `${env.appUrl}/portal/`);
  assert.strictEqual(ctx.links.pay, '', 'no contract id → no pay link');
  assert.strictEqual(ctx.flags.awaitingPayment, 'yes', 'no status counts as awaiting payment');
});

t('sample contract: names, address, account, pricing, billing, links, call list', () => {
  const ctx = templates.buildContext({ contract, setting, codes, payment: templates.samplePayment(), extra: { now: NOW } });
  isStringy(ctx);
  assert.strictEqual(ctx.homeowner.name, 'Jordan and Casey Example');
  assert.strictEqual(ctx.homeowner.firstName, 'Jordan and Casey');
  assert.deepStrictEqual(ctx.homeowner.names, ['Jordan Example', 'Casey Example']);
  assert.strictEqual(ctx.homeowner.primary.email, 'jordan@example.com');
  assert.strictEqual(ctx.purchasers[1].roleLabel, 'Co-purchaser');
  assert.strictEqual(ctx.property.address, '1 Example Lane, Anytown, ON A1A 1A1');
  assert.strictEqual(ctx.property.closingDate, 'November 14, 2026');
  assert.strictEqual(ctx.account.number, 'AK00042');
  assert.strictEqual(ctx.account.installedOn, 'December 13, 2026');
  assert.strictEqual(ctx.account.installationStatusLabel, 'Installed');
  assert.strictEqual(ctx.system.panelModel, 'Qolsys IQ Panel 4');
  assert.deepStrictEqual([ctx.package.key, ctx.package.label], ['smart', 'Smart Monitoring']);
  assert.deepStrictEqual([ctx.pricing.unit, ctx.pricing.tax, ctx.pricing.total, ctx.pricing.taxLabel, ctx.pricing.taxRate, ctx.pricing.unitCents], ['$32.99', '$4.29', '$37.28', 'HST', '13%', '3299']);
  // every package on offer, at the configured prices (agreement text)
  assert.strictEqual(ctx.pricing.packagesLine, '$24.99/month for Basic Monitoring or $32.99/month for Smart Monitoring');
  assert.deepStrictEqual(
    ctx.packages.map((p) => [p.key, p.label, p.unit, p.tax, p.total, p.unitCents]),
    [
      ['basic', 'Basic Monitoring', '$24.99', '$3.25', '$28.24', '2499'],
      ['smart', 'Smart Monitoring', '$32.99', '$4.29', '$37.28', '3299'],
    ]
  );
  assert.ok(ctx.packages[0].line.startsWith('Basic Monitoring – $24.99/month'));
  assert.strictEqual(ctx.contract.statusLabel, 'Active');
  assert.strictEqual(ctx.contract.signedAt, 'December 1, 2026');
  assert.deepStrictEqual([ctx.billing.nextChargeDate, ctx.billing.cardBrand, ctx.billing.cardLast4, ctx.billing.cardExpiry], ['January 13, 2027', 'Visa', '4242', '11/2028']);
  assert.deepStrictEqual([ctx.payment.number, ctx.payment.paidOn, ctx.payment.subtotal, ctx.payment.total, ctx.payment.amountPaid], ['APEX-0001', 'December 13, 2026', '$32.99', '$37.28', '$37.28']);
  assert.strictEqual(ctx.payment.periodStart, 'December 13, 2026');
  assert.strictEqual(ctx.links.pay, `${env.appUrl}/portal/pay?contract=${contract._id}`);
  assert.strictEqual(ctx.links.contractAdmin, `${env.appUrl}/contracts/${contract._id}`);
  assert.deepStrictEqual(ctx.callList[1], { n: '2', name: 'Casey Example', relationship: 'Spouse', phone: '416-555-0102' });
  assert.deepStrictEqual(ctx.dates, { today: 'December 14, 2026', year: '2026', timezone: 'America/Toronto' });
  assert.strictEqual(ctx.codes.passcode, 'Blue Kettle');
  assert.deepStrictEqual(ctx.codes.pins[0], { name: 'Jordan Example', pin: '2580', type: 'main', typeLabel: 'Main user' });
  assert.strictEqual(ctx.flags.active, 'yes');
  assert.strictEqual(ctx.flags.awaitingPayment, '');
  assert.strictEqual(ctx.settings.payLinkTtlDays, '14');
});

t('data drives links, flags and reminder overrides; email context never gets codes', () => {
  const ctx = templates.buildContext({
    contract,
    setting,
    data: { actionUrl: 'https://x/portal/set-password#t=A', payLinkUrl: 'https://x/portal/pay#t=B', hasPassword: true, recipientName: 'Jordan Example', chargeDate: new Date('2026-12-03T03:30:00Z'), last4: '1111', totalCents: 1000 },
  });
  assert.strictEqual(ctx.links.setPassword, 'https://x/portal/set-password#t=A');
  assert.strictEqual(ctx.links.action, 'https://x/portal/set-password#t=A');
  assert.strictEqual(ctx.links.reset, '');
  assert.strictEqual(ctx.links.payNow, 'https://x/portal/pay#t=B');
  assert.strictEqual(ctx.flags.hasPassword, 'yes');
  assert.strictEqual(ctx.flags.hasPayLink, 'yes');
  assert.strictEqual(ctx.recipient.name, 'Jordan Example');
  assert.strictEqual(ctx.recipient.firstName, 'Jordan');
  assert.strictEqual(ctx.billing.nextChargeDate, 'December 2, 2026', 'schedule timezone (Toronto)');
  assert.strictEqual(ctx.billing.cardLast4, '1111');
  assert.strictEqual(ctx.pricing.total, '$10.00');
  assert.strictEqual(ctx.codes, undefined);
  const reset = templates.buildContext({ contract, setting, data: { actionUrl: 'https://x/portal/reset#t=R', purpose: 'reset' } });
  assert.strictEqual(reset.links.reset, 'https://x/portal/reset#t=R');
  assert.strictEqual(reset.links.setPassword, '');
  const failed = templates.buildContext({ contract, setting, data: templates.sampleData('payment_failed') });
  assert.strictEqual(failed.payment.amountDue, '$37.28');
  assert.strictEqual(failed.payment.failureReason, 'Your card was declined.');
  assert.strictEqual(failed.payment.nextAttempt, 'December 16, 2026');
  const alert = templates.buildContext({ contract, setting, data: { title: 'T', alertKind: 'declined', lines: ['a', '', 'b'] } });
  assert.deepStrictEqual(alert.alert, { title: 'T', kind: 'declined', lines: ['a', 'b'] });
  const canceled = templates.buildContext({ contract, setting, data: { atPeriodEnd: true, endsAt: new Date('2027-01-13T15:00:00Z') } });
  assert.strictEqual(canceled.flags.atPeriodEnd, 'yes');
  assert.strictEqual(canceled.billing.endsAt, 'January 13, 2027');
});

t('brand from Setting.alarm.brand with schema defaults for blanks; install defaults fill blank system fields', () => {
  const s = { alarm: { brand: { companyName: 'Acme', phone: '', primaryColor: '#abc' }, install: { panelModel: 'IQ4', sensors: '12 sensors' } } };
  const ctx = templates.buildContext({ contract: { alarm: { system: { panelModel: '', sensors: '' } } }, setting: s });
  assert.strictEqual(ctx.brand.companyName, 'Acme');
  assert.strictEqual(ctx.brand.phone, '1-844-420-APEX (2739)');
  assert.strictEqual(ctx.brand.primaryColor, '#AABBCC');
  assert.strictEqual(ctx.system.panelModel, 'IQ4');
  assert.strictEqual(ctx.system.sensors, '12 sensors');
  assert.strictEqual(ctx.account.monitoredBy, 'Apex Monitoring');
});

t('familyNames joins a shared surname once (multi-word surnames whole, repeats dropped); otherwise like joinNames', () => {
  assert.strictEqual(templates.familyNames(['Jordan Example', 'Casey Example']), 'Jordan and Casey Example');
  assert.strictEqual(templates.familyNames(['Jane Doe', 'John Smith']), 'Jane Doe and John Smith');
  assert.strictEqual(templates.familyNames(['A Smith', 'B Smith', 'C Smith']), 'A, B and C Smith');
  assert.strictEqual(templates.familyNames(['Alex De La Cruz', 'Chris De La Cruz']), 'Alex and Chris De La Cruz', 'a multi-word surname stays whole');
  assert.strictEqual(templates.familyNames(['Alex De La Cruz', 'Chris Cruz']), 'Alex De La Cruz and Chris Cruz', 'only the last word shared: not collapsed');
  assert.strictEqual(templates.familyNames(['Mary Ann Smith', 'John Smith']), 'Mary Ann Smith and John Smith', 'a middle name is not a surname');
  assert.strictEqual(templates.familyNames(['Jordan Example', 'jordan   example']), 'Jordan Example', 'the same name in another casing is listed once');
  assert.strictEqual(templates.familyNames(['Madonna', 'Cher']), 'Madonna and Cher');
  assert.strictEqual(templates.familyNames(['Solo']), 'Solo');
  assert.strictEqual(templates.familyNames([]), '');
  assert.strictEqual(templates.joinOr(['A', 'B', 'C']), 'A, B or C');
  assert.strictEqual(templates.joinOr(['A']), 'A');
});

// ---------------------------------------------------------------------------
group('renderText / renderHtml + helpers');

const ctx = templates.buildContext({ contract, setting, codes, payment: templates.samplePayment(), extra: { now: NOW } });

t('placeholders, escaping and helper output', () => {
  assert.strictEqual(templates.renderText('Hi {{homeowner.firstName}} ({{account.number}})', ctx), 'Hi Jordan and Casey (AK00042)');
  assert.strictEqual(templates.renderHtml('{{money pricing.unitCents}} {{money "1000"}} {{money pricing.unit}}', ctx), '$32.99 $10.00 $32.99');
  assert.strictEqual(templates.renderHtml('{{date "2026-12-03T03:30:00Z"}}|{{date billing.nextChargeDate}}|{{date ""}}', ctx), 'December 2, 2026|January 13, 2027|');
  assert.strictEqual(templates.renderHtml('{{upper account.number}} {{lower homeowner.primary.email}}', ctx), 'AK00042 jordan@example.com');
  assert.strictEqual(
    templates.renderText('{{#each packages}}{{label}} ({{unit}}/month){{#unless @last}} or {{/unless}}{{/each}}', ctx),
    'Basic Monitoring ($24.99/month) or Smart Monitoring ($32.99/month)'
  );
  assert.strictEqual(templates.renderHtml('{{default system.notes "none"}}', ctx), 'none');
  assert.strictEqual(templates.renderHtml('{{#if (eq package.key "smart")}}S{{else}}B{{/if}}', ctx), 'S');
  const html = templates.renderHtml('{{{button links.pay "Pay now"}}}', ctx);
  assert.ok(html.includes('>Pay now</a>') && html.includes('background:#F5A800'));
  assert.ok(templates.renderHtml('{{button links.pay "Pay now"}}', ctx).includes('<a href='), 'SafeString: also fine with two braces');
  assert.strictEqual(templates.renderText('{{button links.pay "Pay now"}}', ctx), `Pay now: ${ctx.links.pay}`);
  const escaped = templates.renderHtml('{{recipient.name}}', templates.buildContext({ data: { recipientName: '<b>x</b>' } }));
  assert.strictEqual(escaped, '&lt;b&gt;x&lt;/b&gt;');
  assert.strictEqual(templates.renderText('{{recipient.name}}', templates.buildContext({ data: { recipientName: '<b>x</b>' } })), '<b>x</b>');
});

t('unknown placeholders render empty, never throw', () => {
  assert.strictEqual(templates.renderText('[{{nope}}][{{brand.nope}}][{{nope.deeper.still}}]', ctx), '[][][]');
  assert.strictEqual(templates.renderHtml('{{#each nothing}}x{{/each}}{{#if nothing.at.all}}y{{/if}}', ctx), '');
  assert.strictEqual(templates.renderHtml('{{#each callList}}{{n}}:{{name}};{{/each}}', ctx), '1:Jordan Example;2:Casey Example;');
  assert.strictEqual(templates.renderText('', ctx), '');
  assert.strictEqual(templates.renderText(null, ctx), '');
});

t('a compile error throws template_invalid (both renderers and validateTemplate)', () => {
  for (const bad of ['{{#if}}', '{{#each', '{{/if}}', '{{foo bar baz']) {
    assert.throws(() => templates.renderHtml(bad, ctx), (e) => e.code === 'template_invalid' && /Template error/.test(e.message), bad);
    assert.throws(() => templates.renderText(bad, ctx), (e) => e.code === 'template_invalid', bad);
  }
  assert.throws(() => templates.validateTemplate('email', { body: 'ok', subject: '{{#if}}' }), (e) => e.code === 'template_invalid' && /^Subject:/.test(e.message));
  assert.doesNotThrow(() => templates.validateTemplate('pdf', DEFAULTS.welcome_packet));
  for (const key of TEMPLATE_KEYS) assert.doesNotThrow(() => templates.validateTemplate(DEFAULTS[key].kind, DEFAULTS[key]), key);
});

t('a template that compiles but fails at render time (unknown helper) is refused by validateTemplate', () => {
  // precompile accepts {{foo bar}} (a helper call); only rendering finds the helper missing
  assert.throws(() => templates.validateTemplate('pdf', { body: '# Codes\n{{foo bar}}' }), (e) => e.code === 'template_invalid' && /^Body: .*Missing helper: "foo"/.test(e.message));
  assert.throws(() => templates.validateTemplate('email', { body: '<p>ok</p>', title: '{{nope.x y}}' }), (e) => e.code === 'template_invalid' && /^Title:/.test(e.message));
  assert.doesNotThrow(() => templates.validateTemplate('email', { body: '{{#each callList}}{{name}}{{/each}}', subject: '{{money pricing.unitCents}}' }));
});

// ---------------------------------------------------------------------------
group('parseMarkup (pure)');

t('every line type, title splits, grouping and page breaks', () => {
  const body = [
    '[[cover]]',
    '# Heading one',
    'Para line one',
    'line two',
    '',
    '**Bold paragraph**',
    '## Sub',
    '- plain bullet',
    '- Titled :: bullet text',
    '1. The siren sounds :: If it was a mistake, disarm.',
    '2. Step two',
    '> Forced :: first line',
    '> continues here',
    '',
    '> Second callout',
    'Arm Stay :: Use it when someone is home.',
    'Arm Away :: Everyone left.',
    '---',
    '[[ usercodes ]]',
    '[[nope]]',
    'tail',
  ].join('\n');
  const items = documentPdf.parseMarkup(body);
  assert.deepStrictEqual(
    items.map((i) => i.type),
    ['block', 'heading', 'paragraph', 'paragraph', 'subheading', 'bullets', 'steps', 'callout', 'callout', 'definitions', 'pagebreak', 'block', 'block', 'paragraph']
  );
  assert.deepStrictEqual(items[0], { type: 'block', tag: 'cover' });
  assert.deepStrictEqual(items[1], { type: 'heading', text: 'Heading one' });
  assert.deepStrictEqual(items[2], { type: 'paragraph', text: 'Para line one line two', bold: false });
  assert.deepStrictEqual(items[3], { type: 'paragraph', text: 'Bold paragraph', bold: true });
  assert.deepStrictEqual(items[4], { type: 'subheading', text: 'Sub' });
  assert.deepStrictEqual(items[5].items, [
    { title: '', text: 'plain bullet' },
    { title: 'Titled', text: 'bullet text' },
  ]);
  assert.deepStrictEqual(items[6].items, [
    { title: 'The siren sounds', text: 'If it was a mistake, disarm.' },
    { title: '', text: 'Step two' },
  ]);
  assert.deepStrictEqual(items[7], { type: 'callout', title: 'Forced', text: 'first line continues here' });
  assert.deepStrictEqual(items[8], { type: 'callout', title: '', text: 'Second callout' });
  assert.deepStrictEqual(items[9].rows, [
    { term: 'Arm Stay', text: 'Use it when someone is home.' },
    { term: 'Arm Away', text: 'Everyone left.' },
  ]);
  assert.deepStrictEqual(items[11], { type: 'block', tag: 'usercodes' });
  assert.deepStrictEqual(items[12], { type: 'block', tag: 'nope' });
  assert.deepStrictEqual(documentPdf.parseMarkup(''), []);
  assert.deepStrictEqual(documentPdf.parseMarkup(null), []);
  assert.deepStrictEqual(documentPdf.parseMarkup('\r\nA\r\nB\r\n'), [{ type: 'paragraph', text: 'A B', bold: false }]);
});

t('the default documents parse into the expected blocks', () => {
  const cs = documentPdf.parseMarkup(DEFAULTS.code_sheet.body);
  assert.deepStrictEqual(cs.filter((i) => i.type === 'block').map((i) => i.tag), ['account', 'codewords', 'usercodes', 'calllist', 'emergencybar']);
  assert.strictEqual(cs.filter((i) => i.type === 'heading').length, 4);
  const wp = documentPdf.parseMarkup(DEFAULTS.welcome_packet.body);
  assert.strictEqual(wp[0].tag, 'cover');
  assert.deepStrictEqual(wp.filter((i) => i.type === 'block').map((i) => i.tag), ['cover', 'kv', 'signoff', 'system', 'whotocall']);
  assert.strictEqual(wp.filter((i) => i.type === 'pagebreak').length, 3);
  assert.strictEqual(wp.find((i) => i.type === 'steps').items.length, 5);
  assert.strictEqual(wp.find((i) => i.type === 'callout').title, 'If someone forces you to disarm');
  assert.strictEqual(wp.filter((i) => i.type === 'definitions').length, 2);
  assert.strictEqual(wp.find((i) => i.type === 'bullets').items.length, 5);
  assert.ok(wp[wp.length - 1].bold);
});

// ---------------------------------------------------------------------------
group('renderDocumentPdf');

t('theme and colour helpers', () => {
  const th = documentPdf.makeTheme({ primaryColor: '#F5A800', darkColor: '#0B0B0B' });
  assert.strictEqual(th.tint, '#FEF2D9');
  assert.strictEqual(th.onPrimary, '#111111');
  assert.strictEqual(th.onDark, '#FFFFFF');
  assert.strictEqual(documentPdf.makeTheme({ primaryColor: 'red', darkColor: '' }).primary, '#F5A800', 'bad colours fall back');
  assert.strictEqual(defaults.textOn('#1F4E79'), '#FFFFFF');
  assert.strictEqual(defaults.mix('#000000', '#FFFFFF', 0.5), '#808080');
  assert.strictEqual(documentPdf.clean('A→B \u{1F600} café — ok'), 'A->B  café — ok');
});

t('code sheet: one page, placeholders filled, blocks positioned, logo drawn', async () => {
  const tpl = defaults.defaultTemplate('code_sheet');
  const buf = await templates.renderDocumentTemplate(tpl, { contract, setting, codes, logo: PNG, meta: { compress: false } });
  assert.strictEqual(buf.subarray(0, 4).toString(), '%PDF');
  assert.strictEqual(pageCount(buf), 1);
  const text = pdfText(buf);
  for (const s of ['Customer code sheet', 'Confidential. Keep this page private.', 'Account', 'Jordan and Casey Example', 'AK00042', '1 Example Lane', 'Blue Kettle', 'Paper Lantern', '2580', '1593', '7391', 'Main user', 'Emergency call list', 'Casey Example', 'Emergency 911', 'Apex 1-844-420-APEX (2739)', 'Page 1 of 1', 'Info@apexsurveillance.com']) {
    assert.ok(text.includes(s), `missing "${s}"`);
  }
  assert.ok(!/undefined|\[object/.test(text));
  assert.ok(buf.toString('latin1').includes('/Subtype /Image'), 'logo embedded');
});

t('welcome packet: cover + 3 more pages, header note, every section', async () => {
  const tpl = defaults.defaultTemplate('welcome_packet');
  const buf = await templates.renderDocumentTemplate(tpl, { contract, setting, logo: PNG, meta: { compress: false } });
  assert.strictEqual(pageCount(buf), 4);
  const text = pdfText(buf);
  for (const s of ['Welcome to Apex Surveillance', 'Prepared for Jordan and Casey Example', 'Dear Jordan and Casey Example,', 'Apex Monitoring', 'Welcome aboard,', 'The Apex Surveillance team', 'Welcome packet for Jordan and Casey Example', 'Your system', 'Qolsys IQ Panel 4', 'Everyday use', 'Arm Stay', 'When an alarm goes off', 'The siren sounds', 'If someone forces you to disarm', 'Avoid false alarms', 'Taking care of your system', 'Who to call', '911', 'AK00042', 'Page 4 of 4']) {
    assert.ok(text.includes(s), `missing "${s}"`);
  }
  assert.ok(!text.includes('Page 1 of 1'));
});

t('unknown blocks, missing data, no logo and an empty body never throw', async () => {
  const brand = defaults.resolveBrand({});
  const buf = await documentPdf.renderDocumentPdf({
    template: { title: 'T', subtitle: 'S', headerNote: 'N', cover: false },
    bodyText: '# H\n[[nope]]\n[[usercodes]]\n[[codewords]]\ntext\n- a\n1. b\n> c\nX :: y\n---\n[[cover]]\n[[emergencybar]]\n[[whotocall]]\n[[signoff]]\n[[kv]]',
    brand,
    logo: Buffer.from('not an image'),
    blocks: { usercodes: { columns: ['User', 'PIN', 'Type'], rows: [] }, emergencybar: { text: 'Call 911' }, kv: { rows: [{ label: 'A', value: 'B' }] } },
    meta: { compress: false },
  });
  assert.strictEqual(buf.subarray(0, 4).toString(), '%PDF');
  const text = pdfText(buf);
  assert.ok(text.includes('nope: block not available'));
  assert.ok(text.includes('codewords: no data'));
  assert.ok(text.includes('Apex Surveillance'), 'company name printed instead of the broken logo');
  assert.strictEqual(pageCount(buf), 2);
  const empty = await documentPdf.renderDocumentPdf({ template: {}, bodyText: '', brand: {}, logo: null, blocks: {} });
  assert.strictEqual(empty.subarray(0, 4).toString(), '%PDF');
  assert.strictEqual(pageCount(empty), 1);
});

t('single-line fitting: labels, header note and footer never wrap; long titles shrink; the footer drops parts', () => {
  const PDFDocument = require('pdfkit');
  const doc = new PDFDocument({ size: 'LETTER', margin: 54 });
  const long = 'Northern Lights Residential Security Monitoring Services Incorporated and Associates';
  assert.strictEqual(documentPdf.fitLine(doc, 'short label', { width: 300, size: 8.5 }), 'short label');
  const fitted = documentPdf.fitLine(doc, long, { width: 120, size: 8.5 });
  assert.ok(fitted.endsWith('…') && fitted.length < long.length, fitted);
  doc.font('Helvetica').fontSize(8.5);
  assert.ok(doc.widthOfString(fitted) <= 120, 'fits the width');
  assert.strictEqual(documentPdf.fitLine(doc, '', { width: 120 }), '');
  assert.strictEqual(documentPdf.fitSize(doc, 'Code sheet', { width: 300, font: 'Helvetica-Bold', sizes: [17, 15, 13] }), 17);
  assert.strictEqual(documentPdf.fitSize(doc, long, { width: 300, font: 'Helvetica-Bold', sizes: [17, 15, 13] }), 13, 'smallest size when nothing fits');
  assert.strictEqual(documentPdf.fitLines(doc, 'Welcome to Apex Surveillance', { width: 504, font: 'Helvetica-Bold' }), 28);
  assert.ok(documentPdf.fitLines(doc, `Welcome to ${long}`, { width: 504, font: 'Helvetica-Bold' }) < 28, 'a long cover title shrinks');
  const brand = { companyName: long, phone: '1-800-555-0199', email: 'hello@northernlights.example', website: 'northernlights.example' };
  assert.strictEqual(documentPdf.footerLine(doc, brand, 600), `${long}   |   1-800-555-0199   |   hello@northernlights.example   |   northernlights.example`);
  assert.strictEqual(documentPdf.footerLine(doc, brand, 420), `${long}   |   1-800-555-0199`, 'drops the trailing parts first');
  assert.ok(documentPdf.footerLine(doc, brand, 100).endsWith('…'), 'then ellipsises the name');
  doc.end();
});

t('long brand and household names render without overprinting (cover grows, labels ellipsised)', async () => {
  const long = templates.sampleContract();
  long.purchasers[0].name = 'Maximiliana Alexandrina Featherstonehaugh-Worthington';
  long.purchasers[1].name = 'Bartholomew Montgomery Featherstonehaugh-Worthington';
  long.alarm.callList = long.purchasers.map((p) => ({ name: p.name, relationship: 'Account holder', phone: '647-555-0101' }));
  const s = { alarm: { brand: { companyName: 'Northern Lights Residential Security Monitoring Services Incorporated', monitoringCentreName: 'Northern Lights Central Station Monitoring', phone: '1-800-555-0199', email: 'hello@northernlights.example', website: 'northernlights.example' } } };
  const packet = await templates.renderDocumentTemplate(defaults.defaultTemplate('welcome_packet'), { contract: long, setting: s, logo: PNG, meta: { compress: false } });
  assert.strictEqual(pageCount(packet), 4);
  const text = pdfText(packet);
  assert.ok(text.includes('Welcome to Northern Lights Residential Security Monitoring Services Incorporated'));
  assert.ok(text.includes('Prepared for Maximiliana Alexandrina Featherstonehaugh-Worthington and Bartholomew Montgomery Featherstonehaugh-Worthington'));
  assert.ok(text.includes('…'), 'something was ellipsised (header note / card label / footer)');
  const sheet = await templates.renderDocumentTemplate(defaults.defaultTemplate('code_sheet'), { contract: long, setting: s, codes, logo: null, meta: { compress: false } });
  assert.ok(pdfText(sheet).includes('Blue Kettle'));
});

t('a callout taller than a page is split into per-page boxes; oversize cards never pass the bottom margin', async () => {
  const brand = defaults.resolveBrand({});
  const body = `# Heading\nShort intro.\n\n> Long one :: ${'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. '.repeat(90)}\n\nAfter the callout.\n[[whotocall]]`;
  const trace = [];
  const buf = await documentPdf.renderDocumentPdf({ template: { title: 'T' }, bodyText: body, brand, logo: null, blocks: templates.defaultBlocks('welcome_packet', ctx), meta: { compress: false, trace } });
  assert.ok(pageCount(buf) >= 3, 'spans several pages');
  const text = pdfText(buf);
  assert.ok(text.includes('Long one') && text.includes('After the callout.') && text.includes('Emergency'));
  // every tinted box (one per page the callout spans) ends above the bottom margin
  const boxes = trace.filter((b) => b.type === 'callout');
  assert.ok(boxes.length >= 3, `expected one callout box per page, found ${boxes.length}`);
  assert.deepStrictEqual(boxes.map((b) => b.page), boxes.map((_, i) => i + 1), 'one piece per consecutive page');
  for (const b of boxes) assert.ok(b.y + b.h <= b.maxY + 0.01, `box on page ${b.page} ends at ${b.y + b.h}, below the content bottom ${b.maxY}`);
  assert.ok(boxes[0].y > 100 && boxes[0].h > 300, 'the first piece starts under the intro and fills the page');
  const cards = trace.filter((b) => b.type === 'whotocall');
  assert.strictEqual(cards.length, 1);
  assert.ok(cards[0].y + cards[0].h <= cards[0].maxY + 0.01);
  const tallTrace = [];
  const tall = await documentPdf.renderDocumentPdf({
    template: { title: 'Codes' },
    bodyText: `# Codes\n${'Filler paragraph line to push the cards down the page. '.repeat(40)}\n\n[[codewords]]\n[[whotocall]]`,
    brand,
    blocks: { codewords: { items: [{ label: 'Passcode', value: 'Extremely Long Passcode Phrase That Wraps Across Many Lines In The Card '.repeat(3), note: 'n' }, { label: 'Duress phrase', value: 'Paper Lantern' }] }, whotocall: { cards: [{ label: 'Emergency', value: '911' }] } },
    meta: { compress: false, trace: tallTrace },
  });
  assert.strictEqual(pageCount(tall), 2);
  assert.ok(pdfText(tall).includes('Paper Lantern'));
  assert.strictEqual(tallTrace.length, 2);
  for (const b of tallTrace) assert.ok(b.y + b.h <= b.maxY + 0.01, `${b.type} on page ${b.page} passes the bottom margin`);
  assert.strictEqual(tallTrace[0].page, 2, 'the tall card moved to a fresh page instead of overflowing');
});

t('long tables break across pages without throwing', async () => {
  const rows = Array.from({ length: 80 }, (_, i) => [String(i + 1), `Person ${i + 1}`, 'Friend', '416-555-0000']);
  const buf = await documentPdf.renderDocumentPdf({
    template: { title: 'Call list' },
    bodyText: '# List\n[[calllist]]\n# After\nDone.',
    brand: defaults.resolveBrand({}),
    blocks: { calllist: { columns: ['#', 'Name', 'Relationship', 'Phone'], rows } },
    meta: { compress: false },
  });
  assert.ok(pageCount(buf) >= 3);
  assert.ok(pdfText(buf).includes('Person 80'));
});

// ---------------------------------------------------------------------------
group('defaults');

t('every key has the right shape; nothing personal in the defaults', () => {
  assert.deepStrictEqual(TEMPLATE_KEYS, [
    'agreement', 'code_sheet', 'welcome_packet',
    'email_welcome', 'email_pay_link', 'email_welcome_packet', 'email_payment_nudge', 'email_upcoming_payment', 'email_receipt',
    'email_payment_failed', 'email_card_expiring', 'email_password_reset', 'email_canceled', 'email_admin_alert',
  ]);
  // Names, addresses, account numbers and codes only ever come from the
  // context: the sample household must not leak into a default, nothing may
  // point at the appointment side, and no price or package name is literal
  // (Settings → Packages & pricing owns them).
  const personal = /Example Lane|Jordan|Casey|AK0{2}\d{3}|Blue Kettle|Paper Lantern|\b(2580|1593|7391)\b|Zaidi|treasurehill\.com|example\.com/;
  const literalPricing = /\$\s?\d+\.\d{2}\s*\/\s*month|24\.99|32\.99|Basic Monitoring|Smart Monitoring/;
  for (const key of TEMPLATE_KEYS) {
    const d = DEFAULTS[key];
    assert.ok(['pdf', 'email'].includes(d.kind), key);
    assert.ok(d.name && d.description && d.body, key);
    for (const f of ['name', 'description', 'subject', 'title', 'subtitle', 'headerNote', 'body']) {
      assert.ok(!personal.test(String(d[f] || '')), `${key}.${f} contains sample data`);
      assert.ok(!literalPricing.test(String(d[f] || '')), `${key}.${f} hard-codes a price or package name`);
    }
    if (d.kind === 'email') assert.ok(d.subject, `${key} subject`);
  }
  assert.ok(DEFAULTS.agreement.body.includes('{{pricing.packagesLine}}') && DEFAULTS.agreement.body.includes('{{#each packages}}'), 'agreement prices come from the configured packages');
  assert.ok(DEFAULTS.agreement.body.includes('$980.00'), 'the addendum one-time price note stays verbatim');
  assert.ok(DEFAULTS.welcome_packet.cover === true && DEFAULTS.code_sheet.cover === false);
  assert.ok(DEFAULTS.code_sheet.body.includes('[[usercodes]]') && DEFAULTS.welcome_packet.body.startsWith('[[cover]]'));
  assert.ok(DEFAULTS.email_welcome.body.includes('{{#if links.payNow}}'));
  assert.ok(DEFAULTS.email_welcome.body.indexOf('links.payNow') < DEFAULTS.email_welcome.body.indexOf('links.action'), 'pay button first');
  assert.strictEqual(defaults.emailKindOf('email_pay_link'), 'pay_link');
  assert.strictEqual(defaults.emailKindOf('code_sheet'), null);
  assert.strictEqual(defaults.isTemplateKey('__proto__'), false);
});

t('the sample household is visibly fictional: example.com, 555 numbers, Example surname, made-up account and codes', () => {
  const c = templates.sampleContract();
  for (const p of c.purchasers) {
    assert.match(p.email, /@example\.com$/, p.email);
    assert.match(p.phone, /-555-/, p.phone);
    assert.match(p.name, / Example$/, p.name);
  }
  for (const r of c.alarm.callList) assert.match(r.phone, /-555-/);
  for (const u of c.alarm.users) assert.match(u.name, / Example$/);
  assert.match(c.property.address, /^1 Example Lane, Anytown/);
  assert.match(c.property.projectName, /Example/);
  assert.strictEqual(c.alarm.accountNumber, templates.SAMPLE_ACCOUNT);
  assert.match(templates.SAMPLE_ACCOUNT, /^AK000\d\d$/, 'far below the live account sequence');
  const sc = templates.sampleCodes();
  assert.deepStrictEqual([sc.passcode, sc.duressPhrase, sc.duressPin, sc.pins.map((p) => p.pin)], ['Blue Kettle', 'Paper Lantern', '7391', ['2580', '1593']]);
  let isWeakPin = null;
  try {
    ({ isWeakPin } = require('../contracts/codes')); // S2b; skip quietly if not in this tree
  } catch {
    /* not available */
  }
  if (isWeakPin) for (const pin of [sc.duressPin, ...sc.pins.map((p) => p.pin)]) assert.strictEqual(isWeakPin(pin), false, `sample PIN ${pin} would be rejected by the generator`);
  assert.ok(new Set([sc.duressPin, ...sc.pins.map((p) => p.pin)]).size === 3, 'distinct PINs');
  // Everything served to the editor / previews carries only these values.
  const sample = templates.sampleSetting();
  assert.match(sample.owner.email, /@example\.com$/);
  const blob = JSON.stringify([templates.sampleContext(), templates.placeholderCatalog(), templates.samplePayment(), sample]);
  // (the brand's own contact address is the business, not a customer)
  const brandEmail = defaults.BRAND_DEFAULTS.email.toLowerCase();
  const emailsIn = (blob.match(/[\w.+-]+@[\w.-]+\.\w+/g) || []).filter((e) => e.toLowerCase() !== brandEmail);
  assert.ok(emailsIn.length > 0 && emailsIn.every((e) => /@example\.com$/.test(e)), `non-example email in the samples: ${emailsIn.filter((e) => !/@example\.com$/.test(e)).join(', ')}`);
  const phones = blob.match(/\b\d{3}-\d{3}-\d{4}\b/g) || [];
  assert.ok(phones.length > 0 && phones.every((p) => /-555-/.test(p)), 'every sample phone is a 555 number');
  const codesGroup = templates.placeholderCatalog().groups.find((g) => g.key === 'codes');
  assert.deepStrictEqual(
    codesGroup.items.filter((i) => !i.list).map((i) => [i.path, i.sample]),
    [
      ['codes.passcode', 'Blue Kettle'],
      ['codes.duressPhrase', 'Paper Lantern'],
      ['codes.duressPin', '7391'],
    ]
  );
});

t('every default email renders with sample data through the brand layout', () => {
  for (const key of EMAIL_TEMPLATE_KEYS) {
    const kind = defaults.emailKindOf(key);
    const data = templates.sampleData(kind, { contract });
    const r = templates.renderEmailTemplate(defaults.defaultTemplate(key), { contract, setting, data, payment: data.payment || null });
    assert.ok(r.subject && r.html.startsWith('<div'), key);
    assert.ok(!/undefined|\[object|{{|}}/.test(r.subject + r.html), `${key} leaks`);
    const txt = textOf(r.html);
    assert.ok(txt.includes('Apex Surveillance'), key);
    if (kind !== 'admin_alert') {
      assert.ok(txt.includes('Dear Jordan and Casey Example,'), `${key} greeting`);
      assert.ok(txt.includes('Regards, Apex Surveillance'), `${key} regards`);
    } else {
      assert.ok(!txt.includes('Regards'), 'alerts are minimal');
      assert.ok(txt.includes('Sample alert'));
    }
  }
  const welcome = templates.renderEmailTemplate(defaults.defaultTemplate('email_welcome'), { contract, setting, data: templates.sampleData('welcome', { contract }) });
  assert.ok(welcome.html.indexOf('Set up your monthly payment') < welcome.html.indexOf('Create your password'));
  const noLink = templates.renderEmailTemplate(defaults.defaultTemplate('email_welcome'), { contract: { ...contract, status: 'awaiting_payment' }, setting, data: { actionUrl: 'https://x/l', hasPassword: true } });
  assert.ok(textOf(noLink.html).includes('Log in and set up payment'));
  const receipt = templates.renderEmailTemplate(defaults.defaultTemplate('email_receipt'), { contract, setting, data: { payment: templates.samplePayment(), hstRegistrationNumber: '123456789 RT0001' } });
  assert.ok(textOf(receipt.html).includes('HST registration number: 123456789 RT0001'));
  assert.ok(receipt.subject.includes('(APEX-0001)'));
});

t('placeholderCatalog lists groups, samples, blocks, helpers and markup', () => {
  const cat = templates.placeholderCatalog();
  const paths = cat.groups.flatMap((g) => g.items.map((i) => i.path));
  for (const p of ['brand.companyName', 'homeowner.name', 'account.number', 'pricing.total', 'pricing.packagesLine', 'packages', 'links.payNow', 'codes.passcode', 'codes.pins', 'callList', 'purchasers', 'flags.hasPassword', 'dates.today']) {
    assert.ok(paths.includes(p), p);
  }
  const item = cat.groups.find((g) => g.key === 'account').items.find((i) => i.path === 'account.number');
  assert.deepStrictEqual(item, { path: 'account.number', sample: 'AK00042', description: 'Monitoring account number (prefix + counter from Settings, e.g. AK00042)' });
  const pk = cat.groups.find((g) => g.key === 'packages');
  assert.ok(pk && pk.items[0].list && /key, label, desc, unit, tax, total, line/.test(pk.items[0].description));
  assert.ok(cat.blocks.find((b) => b.tag === 'usercodes').documents.includes('code_sheet'));
  assert.ok(cat.blocks.find((b) => b.tag === 'signatures').documents.includes('agreement'));
  assert.ok(cat.helpers.some((h) => h.name === 'button') && cat.markup.some((m) => m.syntax === '---'));
});

// ---------------------------------------------------------------------------
group('store (fake DocumentTemplate model)');

const clone = (o) => JSON.parse(JSON.stringify(o), (k, v) => (k === 'updatedAt' && v ? new Date(v) : v));
function fakeModel(rows = []) {
  const store = rows.map(clone);
  const chain = (value) => ({ lean: async () => value, select() { return this; }, sort() { return this; } });
  const match = (f) => store.filter((r) => Object.entries(f || {}).every(([k, v]) => r[k] === v));
  const dup = (key) => Object.assign(new Error(`E11000 duplicate key ${key}`), { code: 11000 });
  return {
    store,
    findOne: (f) => chain(match(f)[0] ? clone(match(f)[0]) : null),
    find: (f) => chain(match(f).map(clone)),
    create: async (doc) => {
      if (store.some((r) => r.key === doc.key)) throw dup(doc.key);
      store.push({ ...clone(doc), updatedAt: new Date() });
      return doc;
    },
    insertMany: async (docs) => {
      for (const d of docs) {
        if (store.some((r) => r.key === d.key)) throw dup(d.key);
        store.push({ ...clone(d), updatedAt: new Date() });
      }
    },
    updateOne: async (f, update) => {
      const hit = match(f)[0];
      if (!hit) return { matchedCount: 0, modifiedCount: 0 };
      Object.assign(hit, update.$set || {});
      for (const [k, v] of Object.entries(update.$push || {})) {
        hit[k] = (hit[k] || []).concat(v.$each || [v]);
        if (v.$slice != null) hit[k] = v.$slice < 0 ? hit[k].slice(v.$slice) : hit[k].slice(0, v.$slice);
      }
      hit.updatedAt = new Date();
      return { matchedCount: 1, modifiedCount: 1 };
    },
  };
}
function useStore(rows) {
  const model = fakeModel(rows);
  Object.assign(templates._deps, { model: () => model, dbReady: () => true, getSetting: async () => setting, brandAsset: () => fakeModel([]) });
  return model;
}
const restoreDeps = () => Object.assign(templates._deps, { dbReady: () => false });

t('getTemplate / listTemplates answer the defaults when nothing is stored or the DB is down', async () => {
  restoreDeps();
  const t1 = await templates.getTemplate('code_sheet');
  assert.strictEqual(t1.isDefault, true);
  assert.strictEqual(t1.stored, false);
  assert.strictEqual(t1.version, 1);
  assert.strictEqual(t1.body, DEFAULTS.code_sheet.body);
  await assert.rejects(templates.getTemplate('nope'), (e) => e.code === 'not_found');
  const list = await templates.listTemplates();
  assert.strictEqual(list.length, TEMPLATE_KEYS.length);
  assert.ok(list.every((x) => x.isDefault && !x.stored && x.enabled && !('body' in x)));
  useStore([]);
  assert.strictEqual((await templates.getTemplate('email_welcome')).stored, false);
  await assert.rejects(templates.saveTemplate('nope', { body: 'x' }), (e) => e.code === 'not_found');
  restoreDeps();
  await assert.rejects(templates.saveTemplate('code_sheet', { body: 'x' }), (e) => e.code === 'not_configured');
});

t('saveTemplate validates, keeps history, bumps the version; reset restores the default', async () => {
  const model = useStore([]);
  await assert.rejects(templates.saveTemplate('email_welcome', { body: '{{#if}}' }), (e) => e.code === 'template_invalid' && /^Body:/.test(e.message));
  assert.strictEqual(model.store.length, 0, 'nothing saved');
  await assert.rejects(templates.saveTemplate('email_welcome', { body: 'x'.repeat(60001) }), (e) => e.code === 'validation_failed');
  await assert.rejects(templates.saveTemplate('email_welcome', { cover: 'yes' }), (e) => e.code === 'validation_failed');
  await assert.rejects(templates.saveTemplate('email_welcome', 'nope'), (e) => e.code === 'validation_failed');

  const saved = await templates.saveTemplate('email_welcome', { subject: 'Hi {{recipient.name}}', body: '<p>Custom {{brand.companyName}}</p>' }, { user: 'sara' });
  assert.strictEqual(saved.version, 2);
  assert.strictEqual(saved.stored, true);
  assert.strictEqual(saved.isDefault, false);
  assert.strictEqual(saved.updatedBy, 'sara');
  assert.strictEqual(saved.history.length, 1);
  assert.strictEqual(saved.history[0].version, 1);
  assert.strictEqual(saved.history[0].body, DEFAULTS.email_welcome.body);
  assert.strictEqual(saved.title, '', 'untouched fields keep their default');

  // enabled-only change: no new version, no history entry
  const toggled = await templates.saveTemplate('email_welcome', { enabled: false }, { user: 'sara' });
  assert.strictEqual(toggled.enabled, false);
  assert.strictEqual(toggled.version, 2);
  assert.strictEqual(toggled.history.length, 1);

  const again = await templates.saveTemplate('email_welcome', { body: '<p>v3</p>', enabled: true }, { user: 'bob' });
  assert.strictEqual(again.version, 3);
  assert.deepStrictEqual(again.history.map((h) => h.version), [2, 1]);
  assert.strictEqual(again.history[0].updatedBy, 'sara');
  assert.strictEqual(again.history[0].body, '<p>Custom {{brand.companyName}}</p>');

  // lost-update guard: editor A loaded v2, bob saved v3 → A's save and reset are refused
  await assert.rejects(templates.saveTemplate('email_welcome', { body: '<p>stale</p>', version: 2 }), (e) => e.code === 'invalid_state' && /loaded version 2/.test(e.message) && /current version is 3/.test(e.message));
  await assert.rejects(templates.resetTemplate('email_welcome', { version: 2 }), (e) => e.code === 'invalid_state');
  await assert.rejects(templates.saveTemplate('email_welcome', { body: '<p>x</p>', version: 0 }), (e) => e.code === 'validation_failed' && e.field === 'version');
  await assert.rejects(templates.saveTemplate('email_welcome', { body: '<p>x</p>', version: 'three' }), (e) => e.code === 'validation_failed');
  await assert.rejects(templates.resetTemplate('email_welcome', { version: -1 }), (e) => e.code === 'validation_failed');
  assert.strictEqual(model.store[0].version, 3, 'nothing written by the stale editors');
  const fresh = await templates.saveTemplate('email_welcome', { body: '<p>v4 saved from the current version</p>', version: '3' }, { user: 'ann' });
  assert.strictEqual(fresh.version, 4);
  // a never-stored template is at version 1 for the guard
  await assert.rejects(templates.saveTemplate('email_receipt', { body: '<p>x</p>', version: 2 }), (e) => e.code === 'invalid_state');
  await assert.rejects(templates.resetTemplate('email_receipt', { version: 2 }), (e) => e.code === 'invalid_state');
  assert.strictEqual((await templates.resetTemplate('email_receipt', { version: 1 })).stored, false);

  // compare-and-set: a read that is stale by the time of the write loses
  const realFindOne = model.findOne;
  model.findOne = (f) => ({
    lean: async () => {
      const r = await realFindOne(f).lean();
      return r ? { ...r, version: r.version - 1 } : r;
    },
  });
  await assert.rejects(templates.saveTemplate('email_welcome', { body: '<p>v5</p>' }), (e) => e.code === 'invalid_state');
  await assert.rejects(templates.resetTemplate('email_welcome'), (e) => e.code === 'invalid_state');
  model.findOne = realFindOne;
  assert.strictEqual(model.store[0].version, 4, 'nothing written');

  const reset = await templates.resetTemplate('email_welcome', { user: 'bob', version: 4 });
  assert.strictEqual(reset.isDefault, true);
  assert.strictEqual(reset.stored, true);
  assert.strictEqual(reset.version, 5);
  assert.strictEqual(reset.body, DEFAULTS.email_welcome.body);
  assert.strictEqual(reset.history[0].version, 4);
  assert.strictEqual((await templates.resetTemplate('email_receipt')).stored, false, 'nothing stored: default returned');

  // an untouched default is not stored by an empty / enabled:true save
  for (const patch of [{}, { enabled: true }, { subject: DEFAULTS.email_card_expiring.subject }]) {
    const same = await templates.saveTemplate('email_card_expiring', patch);
    assert.strictEqual(same.stored, false, JSON.stringify(patch));
    assert.ok(!model.store.some((r) => r.key === 'email_card_expiring'), 'no row created');
  }
  const off = await templates.saveTemplate('email_card_expiring', { enabled: false });
  assert.strictEqual(off.stored, true);
  assert.strictEqual(off.enabled, false);
  assert.strictEqual(off.version, 1);

  // history is capped at HISTORY_LIMIT
  for (let i = 0; i < templates.HISTORY_LIMIT + 3; i += 1) await templates.saveTemplate('email_welcome', { body: `<p>v${i}</p>` });
  assert.strictEqual((await templates.getTemplate('email_welcome')).history.length, templates.HISTORY_LIMIT);
  const list = await templates.listTemplates();
  assert.strictEqual(list.find((x) => x.key === 'email_welcome').stored, true);
  assert.strictEqual(list.find((x) => x.key === 'email_receipt').stored, false);
  restoreDeps();
});

t('seedDocumentTemplates inserts only the missing keys', async () => {
  const model = useStore([{ key: 'code_sheet', kind: 'pdf', body: 'custom', version: 5, enabled: true, history: [] }]);
  const r = await templates.seedDocumentTemplates();
  assert.strictEqual(r.inserted, TEMPLATE_KEYS.length - 1);
  assert.strictEqual(model.store.length, TEMPLATE_KEYS.length);
  assert.strictEqual(model.store.find((x) => x.key === 'code_sheet').body, 'custom', 'existing row untouched');
  const welcome = model.store.find((x) => x.key === 'email_welcome');
  assert.strictEqual(welcome.body, DEFAULTS.email_welcome.body);
  assert.strictEqual(welcome.version, 1);
  const again = await templates.seedDocumentTemplates();
  assert.strictEqual(again.inserted, 0);
  restoreDeps();
  assert.deepStrictEqual(await templates.seedDocumentTemplates(), { inserted: 0, skipped: true });
});

t('renderEmail: null without a stored enabled template, otherwise the stored template in the brand layout', async () => {
  restoreDeps();
  assert.strictEqual(await templates.renderEmail('welcome', { contract, setting, data: {} }), null);
  assert.strictEqual(await templates.renderEmail('nope', { contract, setting }), null);
  const model = useStore([]);
  assert.strictEqual(await templates.renderEmail('canceled', { contract, setting, data: {} }), null, 'no row → builder');
  await templates.seedDocumentTemplates();
  const r = await templates.renderEmail('canceled', { contract, setting, data: { atPeriodEnd: true, endsAt: new Date('2027-01-13T15:00:00Z') } });
  assert.ok(r && r.subject.includes('cancelled'));
  assert.ok(textOf(r.html).includes('will end on January 13, 2027'));
  assert.ok(textOf(r.html).includes('Regards, Apex Surveillance'));
  assert.deepStrictEqual(r.template, { key: 'email_canceled', version: 1 });
  await templates.saveTemplate('email_canceled', { enabled: false });
  assert.strictEqual(await templates.renderEmail('canceled', { contract, setting, data: {} }), null, 'disabled → builder');
  await templates.saveTemplate('email_canceled', { enabled: true, body: '<p>{{homeowner.name}}' });
  model.store.find((x) => x.key === 'email_canceled').body = '{{#if broken}}';
  await assert.rejects(templates.renderEmail('canceled', { contract, setting, data: {} }), (e) => e.code === 'template_invalid');
  assert.strictEqual(await templates.renderEmail('canceled', { contract, setting, data: {} }).then(() => 'ok', (e) => e.code), 'template_invalid');
  restoreDeps();
});

t('renderDocument: stored template, disabled → default, injected logo, agreement delegates', async () => {
  const model = useStore([]);
  await templates.seedDocumentTemplates();
  await templates.saveTemplate('code_sheet', { title: 'Codes for {{homeowner.firstName}}', body: '# Only codes\n[[usercodes]]' });
  const buf = await templates.renderDocument('code_sheet', { contract, setting, codes, logo: PNG, meta: { compress: false } });
  const text = pdfText(buf);
  assert.ok(text.includes('Codes for Jordan and Casey') && text.includes('Only codes') && text.includes('2580'));
  assert.ok(!text.includes('Emergency call list'));
  await templates.saveTemplate('code_sheet', { enabled: false });
  const dflt = pdfText(await templates.renderDocument('code_sheet', { contract, setting, codes, logo: PNG, meta: { compress: false } }));
  assert.ok(dflt.includes('Emergency call list'), 'disabled stored template → default document');
  // a stored template that breaks at render time never stops the document:
  // the save path refuses it, and a row that got in anyway falls back to the default
  await assert.rejects(templates.saveTemplate('code_sheet', { enabled: true, body: '# Broken\n{{foo bar}}' }), (e) => e.code === 'template_invalid' && /Missing helper/.test(e.message));
  Object.assign(
    model.store.find((x) => x.key === 'code_sheet'),
    { enabled: true, body: '# Broken\n{{foo bar}}', version: 9 }
  );
  await assert.rejects(templates.renderDocumentTemplate(await templates.getTemplate('code_sheet'), { contract, setting, codes, logo: PNG }), (e) => e.code === 'template_invalid', 'the raw renderer still reports it (previews)');
  const fallback = pdfText(await templates.renderDocument('code_sheet', { contract, setting, codes, logo: PNG, meta: { compress: false } }));
  assert.ok(fallback.includes('Emergency call list') && fallback.includes('2580') && !fallback.includes('Broken'), 'broken stored template → default document');
  const packet = await templates.renderDocument('welcome_packet', { contract, setting, logo: PNG, meta: { compress: false } });
  assert.ok(pdfText(packet).includes('Welcome aboard,'));
  await templates.resetTemplate('code_sheet');
  // caller-supplied blocks win over the context-based defaults
  const custom = await templates.renderDocument('welcome_packet', { contract, setting, logo: PNG, blocks: { signoff: { lines: ['Bye,', 'Team X'] } }, meta: { compress: false } });
  assert.ok(pdfText(custom).includes('Team X'));
  await assert.rejects(templates.renderDocument('email_welcome', { contract, setting }), (e) => e.code === 'not_found');
  const agreement = await templates.renderDocument('agreement', { contract, setting });
  assert.strictEqual(agreement.subarray(0, 4).toString(), '%PDF');
  assert.ok(model.store.length === TEMPLATE_KEYS.length);
  restoreDeps();
});

t('loadLogo: bundled PNG by default, uploaded PNG when set, SVG ignored', async () => {
  const bundled = await templates.loadLogo({});
  assert.ok(Buffer.isBuffer(bundled) && bundled.subarray(1, 4).toString() === 'PNG');
  const assets = fakeModel([{ key: 'logo', contentType: 'image/png', data: PNG.toString('base64') }]);
  assets.findOne = (f) => ({ lean: async () => (f.key === 'logo' ? { key: 'logo', contentType: 'image/png', data: PNG } : null) });
  Object.assign(templates._deps, { dbReady: () => true, brandAsset: () => assets });
  assert.strictEqual((await templates.loadLogo({ alarm: { brand: { logoAsset: 'logo' } } })).length, PNG.length);
  assets.findOne = () => ({ lean: async () => ({ key: 'logo', contentType: 'image/svg+xml', data: Buffer.from('<svg/>') }) });
  assert.strictEqual((await templates.loadLogo({ alarm: { brand: { logoAsset: 'logo' } } })).length, bundled.length, 'SVG → bundled');
  restoreDeps();
});

// ---------------------------------------------------------------------------
group('routes/contractTemplates (bare express app, injected store + email seams)');

const emailsMod = require('../contracts/emails');
const http = require('http');
let server;
let base;
const emailCalls = { sent: [], logs: [], events: [] };
const savedEmailDeps = { ...emailsMod._deps };
function stubEmails({ configured = true } = {}) {
  emailCalls.sent.length = 0;
  emailCalls.logs.length = 0;
  emailCalls.events.length = 0;
  Object.assign(emailsMod._deps, {
    emailConfigured: () => configured,
    getSetting: async () => setting,
    renderEmail: async () => null,
    sendEmail: async (m) => {
      emailCalls.sent.push(m);
      return { messageId: '<t1@x>' };
    },
    logMessage: async (row) => emailCalls.logs.push(row),
    logContractEvent: async (ev) => emailCalls.events.push(ev),
  });
}
async function call(method, path, body, { raw = false } = {}) {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const type = res.headers.get('content-type') || '';
  const out = { status: res.status, type, headers: res.headers };
  if (raw || !type.includes('application/json')) out.buf = Buffer.from(await res.arrayBuffer());
  else out.json = await res.json();
  return out;
}

t('router mounts without a database; list / placeholders / unknown key / empty PUT', async () => {
  const express = require('express');
  const router = require('../../routes/contractTemplates');
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use((req, res, next) => {
    req.user = { username: 'tester' };
    next();
  });
  app.use('/api/contracts/templates', router);
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api/contracts/templates`;

  restoreDeps();
  const list = await call('GET', '/');
  assert.strictEqual(list.status, 200);
  assert.strictEqual(list.json.items.length, TEMPLATE_KEYS.length);
  const ph = await call('GET', '/placeholders');
  assert.strictEqual(ph.status, 200);
  assert.ok(ph.json.groups.some((g) => g.key === 'codes'));
  assert.ok(JSON.stringify(ph.json).includes(templates.sampleCodes().passcode));
  for (const bad of ['nope', '__proto__', 'constructor']) {
    const r = await call('GET', `/${bad}`);
    assert.strictEqual(r.status, 404, bad);
    assert.strictEqual(r.json.error, 'not_found');
  }
  const noDb = await call('PUT', '/email_welcome', { subject: 'x' });
  assert.strictEqual(noDb.status, 503, 'no store without a database');
  assert.strictEqual(noDb.json.error, 'not_configured');
  const badBody = await call('PUT', '/email_welcome', [1, 2]);
  assert.strictEqual(badBody.status, 400);
});

t('PUT validates by rendering and guards the editor version (409 on a stale save)', async () => {
  const model = useStore([]);
  const broken = await call('PUT', '/email_welcome', { body: '<p>{{foo bar}}</p>' });
  assert.strictEqual(broken.status, 400);
  assert.strictEqual(broken.json.error, 'template_invalid');
  assert.match(broken.json.message, /Missing helper: "foo"/);
  assert.strictEqual(model.store.length, 0);
  const badVersion = await call('PUT', '/email_welcome', { body: '<p>ok</p>', version: 'x' });
  assert.strictEqual(badVersion.status, 400);
  assert.strictEqual(badVersion.json.field, 'version');
  const first = await call('PUT', '/email_welcome', { subject: 'Hello {{recipient.name}}', version: 1 });
  assert.strictEqual(first.status, 200);
  assert.strictEqual(first.json.version, 2);
  assert.strictEqual(first.json.updatedBy, 'tester');
  const stale = await call('PUT', '/email_welcome', { subject: 'From a stale editor', version: 1 });
  assert.strictEqual(stale.status, 409);
  assert.strictEqual(stale.json.error, 'invalid_state');
  assert.match(stale.json.message, /Reload/);
  assert.strictEqual((await templates.getTemplate('email_welcome')).subject, 'Hello {{recipient.name}}', 'the stale save changed nothing');
  const staleReset = await call('POST', '/email_welcome/reset', { version: 1 });
  assert.strictEqual(staleReset.status, 409);
  const reset = await call('POST', '/email_welcome/reset', { version: 2 });
  assert.strictEqual(reset.status, 200);
  assert.strictEqual(reset.json.isDefault, true);
  assert.strictEqual(reset.json.version, 3);
  const untouched = await call('PUT', '/email_receipt', {});
  assert.strictEqual(untouched.status, 200);
  assert.strictEqual(untouched.json.stored, false, 'an empty save stores nothing');
  restoreDeps();
});

t('preview: email JSON, PDF bytes for ?pdf=1 (the version field is ignored), contractId guarded', async () => {
  restoreDeps();
  const email = await call('POST', '/email_pay_link/preview', { subject: 'S {{homeowner.firstName}}', version: 7 });
  assert.strictEqual(email.status, 200);
  assert.strictEqual(email.json.subject, 'S Jordan and Casey');
  assert.strictEqual(email.json.sample, true);
  assert.ok(email.json.html.includes('Regards,'));
  const text = await call('POST', '/code_sheet/preview', { body: '# Only {{account.number}}\n[[usercodes]]' });
  assert.strictEqual(text.status, 200);
  assert.strictEqual(text.json.text, '# Only AK00042\n[[usercodes]]');
  const pdf = await call('POST', '/welcome_packet/preview?pdf=1', { title: 'Welcome {{homeowner.firstName}}' });
  assert.strictEqual(pdf.status, 200);
  assert.ok(pdf.type.includes('application/pdf'));
  assert.strictEqual(pdf.buf.subarray(0, 4).toString(), '%PDF');
  assert.strictEqual(pdf.headers.get('cache-control'), 'private, no-store');
  const agreement = await call('POST', '/agreement/preview?pdf=1', {});
  assert.strictEqual(agreement.status, 200);
  assert.strictEqual(agreement.buf.subarray(0, 4).toString(), '%PDF');
  const broken = await call('POST', '/code_sheet/preview', { body: '{{#if}}' });
  assert.strictEqual(broken.status, 400);
  assert.strictEqual(broken.json.error, 'template_invalid');
  const badId = await call('POST', '/code_sheet/preview', { contractId: 'not-an-id' });
  assert.strictEqual(badId.status, 400);
  assert.strictEqual(badId.json.field, 'contractId');
  const started = Date.now();
  const noDb = await call('POST', '/code_sheet/preview', { contractId: '6560a0000000000000000001' });
  assert.strictEqual(noDb.status, 503, 'a contract lookup without a database answers at once');
  assert.strictEqual(noDb.json.error, 'not_configured');
  assert.ok(Date.now() - started < 2000);
});

t('test sends are marked as tests, carry the sample welcome packet, and answer 503 without a provider', async () => {
  restoreDeps();
  stubEmails({ configured: false });
  const none = await call('POST', '/email_welcome_packet/test', { to: 'me@example.com' });
  assert.strictEqual(none.status, 503);
  assert.strictEqual(none.json.error, 'not_configured');
  stubEmails({ configured: true });
  for (const to of ['', 'nope', 'a@b.c,d@e.f,g@h.i,j@k.l', ['x']]) {
    const r = await call('POST', '/email_welcome_packet/test', { to });
    assert.strictEqual(r.status, 400, JSON.stringify(to));
    assert.strictEqual(r.json.field, 'to');
  }
  assert.strictEqual((await call('POST', '/code_sheet/test', { to: 'me@example.com' })).status, 400, 'PDF kinds cannot be test-sent');
  const r = await call('POST', '/email_welcome_packet/test', { to: 'Me@Example.com' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.deepStrictEqual(r.json, { ok: true, to: ['me@example.com'], messageId: '<t1@x>', sample: true, test: true, attachments: ['welcome-packet-sample.pdf'] });
  const sent = emailCalls.sent[0];
  assert.strictEqual(sent.to, 'me@example.com');
  assert.ok(sent.subject.startsWith('[Test] Your Apex Surveillance welcome packet'), sent.subject);
  assert.strictEqual(sent.bcc, undefined, 'no copy to the contracts inbox');
  assert.strictEqual(sent.attachments[0].filename, 'welcome-packet-sample.pdf');
  assert.strictEqual(sent.attachments[0].content.subarray(0, 4).toString(), '%PDF');
  assert.ok(sent.html.includes('AK00042'));
  assert.strictEqual(emailCalls.logs[0].sendGroup, 'contract:none:welcome_packet:test');
  assert.strictEqual(emailCalls.events.length, 0, 'no contract event for a sample send');
  const welcome = await call('POST', '/email_welcome/test', { to: 'me@example.com' });
  assert.strictEqual(welcome.status, 200);
  assert.deepStrictEqual(welcome.json.attachments, []);
  assert.ok(emailCalls.sent[1].subject.startsWith('[Test] '));
  Object.assign(emailsMod._deps, savedEmailDeps);
  await new Promise((r) => server.close(r));
});

module.exports = done();
