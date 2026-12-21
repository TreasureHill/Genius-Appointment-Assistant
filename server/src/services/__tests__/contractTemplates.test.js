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
  assert.strictEqual(ctx.links.setup, `${env.appUrl}/portal/setup?contract=${contract._id}`);
  assert.deepStrictEqual(ctx.callList[1], { n: '2', name: 'Casey Example', relationship: 'Spouse', phone: '416-555-0102', email: 'casey@example.com', hasKeys: 'yes', keys: 'Yes' });
  assert.deepStrictEqual(ctx.callList[2], { n: '3', name: 'Robin Example', relationship: 'Neighbour', phone: '905-555-0103', email: '', hasKeys: '', keys: '' });
  // §8.3 fields the agreement prints: the split address, the client label, signing and the plan
  assert.deepStrictEqual(
    [ctx.property.street, ctx.property.city, ctx.property.province, ctx.property.postalCode, ctx.property.label],
    ['1 Example Lane', 'Anytown', 'ON', 'A1A 1A1', 'Lot 0042, Example Heights']
  );
  assert.deepStrictEqual([ctx.client.type, ctx.client.isLot, ctx.client.isCustom], ['lot', 'yes', '']);
  assert.deepStrictEqual([ctx.signing.mode, ctx.signing.isDirect, ctx.signing.isInternet], ['remote', '', 'yes']);
  assert.deepStrictEqual([ctx.plan.count, ctx.plan.isChoice, ctx.plan.key, ctx.plan.total], ['2', 'yes', 'smart', '$37.28']);
  assert.strictEqual(ctx.pricing.taxHeading, 'HST (13%)');
  assert.strictEqual(ctx.billing.cardText, 'Visa ending in 4242');
  assert.strictEqual(ctx.payment.period, 'December 13, 2026 to January 13, 2027');
  assert.deepStrictEqual(ctx.dates, { today: 'December 14, 2026', year: '2026', timezone: 'America/Toronto' });
  assert.strictEqual(ctx.codes.passcode, 'Blue Kettle');
  assert.deepStrictEqual(ctx.codes.pins[0], { name: 'Jordan Example', pin: '2580', type: 'main', typeLabel: 'Main user' });
  assert.strictEqual(ctx.flags.active, 'yes');
  assert.strictEqual(ctx.flags.awaitingPayment, '');
  assert.strictEqual(ctx.settings.payLinkTtlDays, '14');
});

t('account.installationStatusLabel: install words for a lot, connection words for a custom client', () => {
  const label = (c) => templates.buildContext({ contract: c, setting, extra: { now: NOW } }).account.installationStatusLabel;
  const withStatus = (c, st) => ({ ...c, alarm: { ...c.alarm, installationStatus: st } });
  const lot = templates.sampleContract();
  const custom = templates.sampleContract({ clientType: 'custom' });
  assert.deepStrictEqual(['pending', 'scheduled', 'installed', undefined].map((st) => label(withStatus(lot, st))), ['Pending', 'Scheduled', 'Installed', 'Pending']);
  assert.deepStrictEqual(['pending', 'scheduled', 'installed', undefined].map((st) => label(withStatus(custom, st))), ['Not connected', 'Test scheduled', 'Connected', 'Not connected']);
  // What an owner-edited template prints for a custom client.
  const ctx = templates.buildContext({ contract: custom, setting, extra: { now: NOW } });
  assert.strictEqual(templates.renderText('System: {{account.installationStatusLabel}}', ctx), 'System: Connected');
  // The editor's field list names both sets of words.
  const item = templates.placeholderCatalog().groups.flatMap((g) => g.items).find((i) => i.path === 'account.installationStatusLabel');
  assert.ok(item && /Installed/.test(item.description) && /Connected/.test(item.description), item && item.description);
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
  assert.deepStrictEqual(alert.alert, { title: 'T', kind: 'declined', minimal: '', lines: ['a', 'b'] });
  // §6.2 minimal alerts: title, account number and link only, whatever the template asks for
  const minimal = templates.buildContext({ contract, setting, data: { title: 'Setup received', minimal: true, lines: ['Casey Example, 416-555-0102'] } });
  assert.strictEqual(minimal.alert.minimal, 'yes');
  assert.deepStrictEqual(minimal.alert.lines, []);
  assert.deepStrictEqual([minimal.homeowner.name, minimal.recipient.name, minimal.property.address, minimal.client.address], ['', '', '', '']);
  assert.deepStrictEqual(minimal.purchasers, []);
  assert.strictEqual(minimal.account.number, 'AK00042', 'the account number stays');
  // §6.2: an email context never has the call list or the setup values
  const forEmail = templates.buildContext({ contract, setting, codes, forEmail: true });
  assert.strictEqual(forEmail.callList, undefined);
  assert.strictEqual(forEmail.setup, undefined);
  assert.strictEqual(forEmail.codes, undefined, 'codes are never in an email context, even when passed');
  const canceled = templates.buildContext({ contract, setting, data: { atPeriodEnd: true, endsAt: new Date('2027-01-13T15:00:00Z') } });
  assert.strictEqual(canceled.flags.atPeriodEnd, 'yes');
  assert.strictEqual(canceled.billing.endsAt, 'January 13, 2027');
});

t('brand from Setting.alarm.brand with schema defaults for blanks; install defaults fill blank system fields of lot clients only', () => {
  const s = {
    alarm: { brand: { companyName: 'Acme', phone: '', primaryColor: '#abc' }, install: { panelModel: 'IQ4', sensors: '12 sensors', installerName: 'Taylor Tech' } },
  };
  const lotClient = { lot: 'l1', alarm: { system: { panelModel: '', sensors: '' }, installationStatus: 'installed' } };
  const ctx = templates.buildContext({ contract: lotClient, setting: s });
  assert.strictEqual(ctx.brand.companyName, 'Acme');
  assert.strictEqual(ctx.brand.phone, '1-844-420-APEX (2739)');
  assert.strictEqual(ctx.brand.primaryColor, '#AABBCC');
  assert.strictEqual(ctx.brand.operatingAs, 'Acme', 'a trade name different from the legal name');
  assert.strictEqual(ctx.system.panelModel, 'IQ4');
  assert.strictEqual(ctx.system.sensors, '12 sensors');
  assert.strictEqual(ctx.account.installedBy, 'Taylor Tech');
  assert.strictEqual(ctx.account.monitoredBy, 'Apex Monitoring');
  // A pending install names no installer (alarmAccount's rule).
  const pending = templates.buildContext({ contract: { ...lotClient, alarm: { ...lotClient.alarm, installationStatus: 'pending' } }, setting: s });
  assert.strictEqual(pending.account.installedBy, '');
  // A custom client brings its own system: the builder package never fills it.
  const custom = templates.buildContext({ contract: { clientType: 'custom', alarm: { system: {}, installationStatus: 'installed' } }, setting: s });
  assert.deepStrictEqual([custom.system.panelModel, custom.system.sensors, custom.account.installedBy, custom.client.isCustom], ['', '', '', 'yes']);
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
  assert.strictEqual(templates.renderHtml('{{#each callList}}{{n}}:{{name}};{{/each}}', ctx), '1:Jordan Example;2:Casey Example;3:Robin Example;');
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
  assert.doesNotThrow(() => templates.validateTemplate('email', { body: '{{#each purchasers}}{{name}}{{/each}}', subject: '{{money pricing.unitCents}}' }));
  assert.doesNotThrow(() => templates.validateTemplate('pdf', { body: '{{#each callList}}{{name}}{{/each}} {{codes.passcode}}' }), 'documents may use them');
});

t('§6.2: an email naming the call list, codes, setup values or panel users is refused (not_allowed_in_email, 400)', () => {
  const cases = [
    ['{{#each callList}}{{name}}{{/each}}', 'callList'],
    ['<p>{{codes.passcode}}</p>', 'codes.passcode'],
    ['{{#if setup.notes}}x{{/if}}', 'setup.notes'],
    ['{{alarm.users}}', 'alarm.users'],
    ['{{#with codes}}{{duressPin}}{{/with}}', 'codes'],
    ['{{@root.callList.length}}', 'callList'],
  ];
  for (const [body, path] of cases) {
    assert.throws(
      () => templates.validateTemplate('email', { body, subject: 'S' }),
      (e) => e.code === 'not_allowed_in_email' && e.status === 400 && e.field === 'body' && e.message.includes(path),
      body
    );
  }
  assert.throws(() => templates.validateTemplate('email', { body: '<p>ok</p>', subject: 'Code {{codes.duressPin}}' }), (e) => e.code === 'not_allowed_in_email' && e.field === 'subject');
  // the editor hides those groups for emails
  const emailCatalog = templates.placeholderCatalog({ kind: 'email' });
  for (const hidden of ['callList', 'codes', 'setup']) assert.ok(!emailCatalog.groups.some((g) => g.key === hidden), hidden);
  assert.ok(templates.placeholderCatalog().groups.find((g) => g.key === 'codes').emailAllowed === false);
});

t('§8.2: the agreement keeps every locked block exactly once (missing_required_block), and only the agreement may use them', () => {
  const def = defaults.defaultTemplate('agreement');
  assert.doesNotThrow(() => templates.validateTemplate('pdf', def, { key: 'agreement' }));
  const names = defaults.REQUIRED_AGREEMENT_BLOCKS;
  assert.ok(names.includes('statutoryStatement') && names.includes('cancellationRights') && names.includes('planAtAGlance'), names.join());
  // missing
  const without = def.body.replace('{{> statutoryStatement}}', '');
  assert.throws(
    () => templates.validateTemplate('pdf', { ...def, body: without }, { key: 'agreement' }),
    (e) => e.code === 'missing_required_block' && e.status === 400 && e.field === 'body' && e.missing.includes('statutoryStatement') && /statutoryStatement/.test(e.message)
  );
  // repeated
  const twice = `${def.body}\n{{> feesDisclosure}}`;
  assert.throws(() => templates.validateTemplate('pdf', { ...def, body: twice }, { key: 'agreement' }), (e) => e.code === 'missing_required_block' && e.repeated.includes('feesDisclosure'));
  // hidden behind a condition
  const nested = def.body.replace('{{> cancellationRights}}', '{{#if flags.active}}\n{{> cancellationRights}}\n{{/if}}');
  assert.throws(() => templates.validateTemplate('pdf', { ...def, body: nested }, { key: 'agreement' }), (e) => e.code === 'missing_required_block' && e.nested.includes('cancellationRights'));
  // an unknown partial is a template error, not a silent blank
  assert.throws(() => templates.validateTemplate('pdf', { ...def, body: `${def.body}\n{{> madeUp}}` }, { key: 'agreement' }), (e) => e.code === 'template_invalid' && /madeUp/.test(e.message));
  // locked blocks belong to the agreement body only
  assert.throws(() => templates.validateTemplate('pdf', { body: '{{> statutoryStatement}}' }, { key: 'welcome_packet' }), (e) => e.code === 'template_invalid' && e.field === 'body');
  assert.throws(() => templates.validateTemplate('email', { body: '{{> feesDisclosure}}', subject: 'S' }, { key: 'email_welcome' }), (e) => e.code === 'template_invalid');
  assert.throws(() => templates.validateTemplate('pdf', { ...def, title: '{{> planAtAGlance}}' }, { key: 'agreement' }), (e) => e.code === 'template_invalid' && e.field === 'title');
  // the editor's locked chips
  const chips = templates.lockedBlocks();
  assert.deepStrictEqual(chips.map((c) => c.name), names);
  assert.ok(chips.every((c) => c.chip === `{{> ${c.name}}}` && c.label && c.description));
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

t('the default documents parse into the expected blocks (icons on the headings)', () => {
  const sample = templates.sampleContext({ codes: true });
  const parse = (key) => documentPdf.parseMarkup(templates.renderText(DEFAULTS[key].body, sample));
  const cs = parse('code_sheet');
  assert.deepStrictEqual(cs.filter((i) => i.type === 'block').map((i) => i.tag), ['confidential', 'account', 'codewords', 'usercodes', 'calllist', 'emergencybar']);
  assert.deepStrictEqual(
    cs.filter((i) => i.type === 'subheading').map((i) => i.icon),
    ['key', 'lock', 'people', 'info']
  );
  assert.strictEqual(cs.find((i) => i.type === 'bullets').items.length, 4);
  // without a passcode the spoken-words section goes (verbal=0 code sheet)
  const noWords = documentPdf.parseMarkup(templates.renderText(DEFAULTS.code_sheet.body, { ...sample, codes: { ...sample.codes, passcode: '' } }));
  assert.ok(!noWords.some((i) => i.type === 'block' && i.tag === 'codewords'));
  const wp = parse('welcome_packet');
  assert.strictEqual(wp[0].tag, 'cover');
  assert.deepStrictEqual(wp.filter((i) => i.type === 'block').map((i) => i.tag), ['cover', 'signoff', 'contactcard']);
  assert.strictEqual(wp.filter((i) => i.type === 'pagebreak').length, 1);
  assert.deepStrictEqual(
    wp.filter((i) => i.type === 'heading').map((i) => i.icon),
    ['check', 'bell', 'alert', 'shield', 'calendar', 'flame', 'house', 'key', 'user', 'cancel', 'lock', 'phone']
  );
  assert.deepStrictEqual(wp.filter((i) => i.type === 'steps').map((i) => i.items.length), [4, 5]);
  assert.strictEqual(wp.find((i) => i.type === 'bullets').items.length, 4);
  assert.deepStrictEqual(wp.find((i) => i.type === 'definitions').rows.map((r) => r.term), ['Panic button', 'Duress']);
  assert.ok(wp[wp.length - 1].bold);
  assert.ok(wp[wp.length - 1].text.includes('AK00042'));
  const proof = parse('proof_of_monitoring');
  assert.deepStrictEqual(proof.filter((i) => i.type === 'block').map((i) => i.tag), ['letterhead', 'proof']);
  assert.strictEqual(proof.find((i) => i.type === 'callout').text, 'This letter is not a ULC certificate.');
  // every icon a default names exists
  for (const key of PDF_TEMPLATE_KEYS.filter((k) => k !== 'agreement')) {
    for (const i of parse(key)) if (i.icon) assert.ok(documentPdf.ICON_NAMES.includes(i.icon), `${key}: ${i.icon}`);
  }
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

t('code sheet: one compact page, placeholders filled, blocks positioned, logo drawn, print date in the header', async () => {
  const tpl = defaults.defaultTemplate('code_sheet');
  const buf = await templates.renderDocumentTemplate(tpl, { contract, setting, codes, logo: PNG, meta: { compress: false }, extra: { now: NOW } });
  assert.strictEqual(buf.subarray(0, 4).toString(), '%PDF');
  assert.strictEqual(pageCount(buf), 1);
  const text = pdfText(buf);
  for (const s of [
    'Code sheet',
    'Printed December 14, 2026',
    'CONFIDENTIAL — keep in a safe place',
    'Account holder',
    'Jordan and Casey Example',
    'AK00042',
    '1 Example Lane',
    'Monitoring centre phone',
    'Spoken words for the monitoring centre',
    'Blue Kettle',
    'Paper Lantern',
    '2580',
    '1593',
    'Main user',
    'Duress PIN',
    '7391',
    'Emergency contacts, in call order',
    'Has a key',
    'Robin Example',
    'Neighbour',
    'We never ask for your codes by email or text.',
    'Emergency 911',
    'Apex Surveillance 1-844-420-APEX (2739)',
    'Page 1 of 1',
    'Info@apexsurveillance.com',
  ]) {
    assert.ok(text.includes(s), `missing "${s}"`);
  }
  assert.ok(!/undefined|\[object/.test(text));
  assert.ok(buf.toString('latin1').includes('/Subtype /Image'), 'logo embedded');
});

t('code sheet variants: without the spoken words (verbal=0) and with a monitoring centre phone, still one page', async () => {
  const tpl = defaults.defaultTemplate('code_sheet');
  const noWords = { ...codes, passcode: '', duressPhrase: '' };
  const quiet = pdfText(await templates.renderDocumentTemplate(tpl, { contract, setting, codes: noWords, logo: PNG, meta: { compress: false } }));
  for (const s of ['Blue Kettle', 'Paper Lantern', 'Spoken words']) assert.ok(!quiet.includes(s), `"${s}" printed without verbal codes`);
  for (const s of ['2580', '7391', 'Duress PIN', 'Robin Example']) assert.ok(quiet.includes(s), `missing "${s}"`);
  const centre = {
    ...setting,
    alarm: { ...setting.alarm, brand: { monitoringCentreName: 'Example Monitoring Centre', monitoringCentrePhone: '1-800-555-0123', officeHours: 'Mon-Fri 9 a.m. to 5 p.m.' } },
  };
  const buf = await templates.renderDocumentTemplate(tpl, { contract, setting: centre, codes, logo: PNG, meta: { compress: false } });
  assert.strictEqual(pageCount(buf), 1);
  const text = pdfText(buf);
  assert.ok(text.includes('Emergency 911 | Example Monitoring Centre 1-800-555-0123 | Apex Surveillance 1-844-420-APEX (2739)'), text);
  assert.ok(/Monitoring centre phone 1-800-555-0123/.test(text));
});

t('welcome packet: cover + 3 more pages, header note, every section', async () => {
  const tpl = defaults.defaultTemplate('welcome_packet');
  const buf = await templates.renderDocumentTemplate(tpl, { contract, setting, logo: PNG, meta: { compress: false } });
  assert.strictEqual(pageCount(buf), 4);
  const text = pdfText(buf);
  for (const s of [
    'Welcome to Apex Surveillance',
    'Prepared for Jordan and Casey Example',
    'MONITORING ACCOUNT',
    'Smart Monitoring, $37.28 a month including HST',
    'Dear Jordan and Casey Example,',
    'Apex Monitoring',
    'Welcome aboard,',
    'The Apex Surveillance team',
    'Welcome packet · Jordan and Casey Example',
    'Your next steps',
    'add up to 8 emergency contacts',
    'Save our numbers',
    'When your alarm goes off',
    'The siren sounds',
    'Give your disarm phrase',
    'False alarms',
    '$130 to $240 plus HST',
    'Panic and duress',
    'A duress alarm cannot be cancelled.',
    'Test your system every month',
    'Ontario Fire Code',
    'Keep your house number visible',
    'Keyholders',
    'Keep your details current',
    'How to cancel the service',
    'There is no cancellation fee.',
    'Your privacy',
    'Who to call',
    'EMERGENCY',
    '911',
    'Your monitoring account number is AK00042.',
    'Page 4 of 4',
  ]) {
    assert.ok(text.includes(s), `missing "${s}"`);
  }
  assert.ok(!text.includes('Page 1 of 1'));
  // no centre phone on file: one company number, printed once per card
  assert.ok(text.includes('Add Apex Surveillance at 1-844-420-APEX (2739) to your phone contacts, so you recognise our calls.'));
  assert.ok(!/undefined|\[object/.test(text));
});

t('welcome packet with a monitoring centre phone: both numbers to save, a centre card, office hours', async () => {
  const tpl = defaults.defaultTemplate('welcome_packet');
  const centre = {
    ...setting,
    alarm: { ...setting.alarm, brand: { monitoringCentreName: 'Example Monitoring Centre', monitoringCentrePhone: '1-800-555-0123', officeHours: 'Mon-Fri 9 a.m. to 5 p.m.' } },
  };
  const text = pdfText(await templates.renderDocumentTemplate(tpl, { contract, setting: centre, logo: PNG, meta: { compress: false } }));
  assert.ok(text.includes('Add Example Monitoring Centre at 1-800-555-0123 and Apex Surveillance at 1-844-420-APEX (2739) to your phone contacts'), text);
  assert.ok(text.includes('EXAMPLE MONITORING CENTRE'));
  assert.ok(text.includes('Service, billing and changes to your account.'));
  assert.ok(text.includes('Office hours: Mon-Fri 9 a.m. to 5 p.m.'));
});

t('proof of monitoring: one-page letter for insurers, never states billing', async () => {
  const tpl = defaults.defaultTemplate('proof_of_monitoring');
  const buf = await templates.renderDocumentTemplate(tpl, { contract, setting, logo: PNG, meta: { compress: false }, extra: { now: NOW } });
  assert.strictEqual(pageCount(buf), 1);
  const text = pdfText(buf);
  for (const s of [
    'To whom it may concern,',
    'Proof of alarm monitoring',
    'monitoring account AK00042',
    'Property monitored 1 Example Lane, Anytown, ON A1A 1A1',
    'Status today Active: monitored 24 hours a day, 7 days a week',
    'Monitoring centre Apex Monitoring',
    'This letter is not a ULC certificate.',
    'December 14, 2026',
    'Sincerely,',
  ]) {
    assert.ok(text.includes(s), `missing "${s}"`);
  }
  for (const s of ['$', 'past due', 'Past due', 'payment']) assert.ok(!text.includes(s), `billing detail "${s}" in the letter`);
  // a late payment is between us and the homeowner, not the insurer
  const late = pdfText(await templates.renderDocumentTemplate(tpl, { contract: { ...contract, status: 'past_due' }, setting, logo: PNG, meta: { compress: false } }));
  assert.ok(late.includes('Status today Active: monitored 24 hours a day, 7 days a week'));
  assert.ok(!/past due/i.test(late));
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
  // The letter runs a few lines onto page 2: what follows the page break
  // continues there instead of leaving that page nearly empty.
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

t('a page break never leaves a nearly empty page: a part that ran a few lines onto a page continues there; a page started by a break, and page 1, still break', async () => {
  const brand = defaults.resolveBrand({});
  const filler = (n) => Array.from({ length: n }, (_, i) => `Line ${i + 1} of a part that fills the page.`).join('\n\n');
  const render = (body) => documentPdf.renderDocumentPdf({ template: { title: 'T' }, bodyText: body, brand, logo: null, blocks: {}, meta: { compress: false } });
  // A break at the top of a page adds nothing.
  assert.strictEqual(pageCount(await render('# One\nText.\n---\n---\n# Two\nMore.')), 2, 'two breaks in a row = one');
  // Page 1 always breaks, however little it holds.
  assert.strictEqual(pageCount(await render('# One\nShort.\n---\n# Two\nMore.')), 2);
  // About 27 of these lines fill page 1. A part that runs a few lines onto
  // page 2: the next part follows on page 2 instead of a third page.
  assert.strictEqual(pageCount(await render(`# One\n${filler(30)}`)), 2, 'the first part alone runs onto page 2');
  const ran = await render(`# One\n${filler(30)}\n---\n# Two\nSecond part.`);
  assert.strictEqual(pageCount(ran), 2, 'no page for "Second part." alone');
  assert.ok(pdfText(ran).includes('Line 30 of a part') && pdfText(ran).includes('Second part.'), 'everything printed');
  // A part that fills a good part of its page still ends it at the break.
  assert.strictEqual(pageCount(await render(`# One\n${filler(45)}\n---\n# Two\nSecond part.`)), 3, 'page 2 is well used: break');
  const full = await render(`# One\n${filler(30)}\n---\n# Two\n${filler(20)}\n---\n# Three\nThird part.`);
  assert.strictEqual(pageCount(full), 3, 'the second part filled page 2: the third starts page 3');
  // A page that a break started keeps the next break, even when short.
  assert.strictEqual(pageCount(await render('# One\nA.\n---\n# Two\nB.\n---\n# Three\nC.')), 3);
});

group('emails-and-documents fixes (R6-03, R6-07, R4-09, R4-07)');

t('sentence helper: one final period, kept when the value already ends a sentence; blank stays blank; escaped in HTML', () => {
  const ctx = { v: 'Monday to Friday, 9 a.m. to 5 p.m.', w: 'apexsurveillance.com', q: 'Really?', x: '  two   spaces  ', e: '', tag: '<b>Bold</b> & co', quoted: 'He said "stop."' };
  assert.strictEqual(templates.renderText('{{sentence v}}|{{sentence w}}|{{sentence q}}|{{sentence x}}|{{sentence e}}|{{sentence missing}}', ctx), 'Monday to Friday, 9 a.m. to 5 p.m.|apexsurveillance.com.|Really?|two spaces.||');
  assert.strictEqual(templates.renderText('{{sentence quoted}}', ctx), 'He said "stop."');
  assert.strictEqual(templates.renderHtml('{{sentence tag}}', ctx), '&lt;b&gt;Bold&lt;/b&gt; &amp; co.');
});

t('R6-03: the welcome packet says monitoring has started only when it has; the duress line mentions a PIN only where we hold PINs', async () => {
  const tpl = defaults.defaultTemplate('welcome_packet');
  const started = pdfText(await templates.renderDocumentTemplate(tpl, { contract, setting, logo: null, meta: { compress: false } }));
  assert.ok(started.includes('Your alarm system has been monitored 24 hours a day by Apex Monitoring since December 13, 2026.'), 'started: since when');
  for (const clientType of ['lot', 'custom']) {
    const c = { ...templates.sampleContract({ clientType }), monitoringStartedAt: null };
    const text = pdfText(await templates.renderDocumentTemplate(tpl, { contract: c, setting, logo: null, meta: { compress: false } }));
    assert.ok(text.includes('Once your system is connected and tested, it is monitored 24 hours a day by Apex Monitoring. We email you when monitoring starts.'), `${clientType}: not started yet`);
    assert.ok(!/is monitored 24 hours a day by Apex Monitoring\.(?! We email)|has been monitored|is activated/.test(text), `${clientType}: no claim that monitoring runs`);
  }
  const lotDuress = pdfText(await templates.renderDocumentTemplate(tpl, { contract, setting, logo: null, meta: { compress: false } }));
  assert.ok(lotDuress.includes('If someone forces you to disarm, use your duress PIN, or give your duress word when the monitoring centre calls.'));
  const custom = templates.sampleContract({ clientType: 'custom' });
  const customDuress = pdfText(await templates.renderDocumentTemplate(tpl, { contract: custom, setting, logo: null, meta: { compress: false } }));
  assert.ok(customDuress.includes('If someone forces you to disarm, give your duress word when the monitoring centre calls.'));
  assert.ok(!customDuress.includes('duress PIN'));
});

t('R4-09: pinsRequiredFor — lot clients always, custom clients only when we program their panels; the code sheet hides the keypad section otherwise', async () => {
  const lot = templates.sampleContract();
  const custom = templates.sampleContract({ clientType: 'custom' });
  assert.strictEqual(templates.pinsRequiredFor(lot, setting), true);
  assert.strictEqual(templates.pinsRequiredFor(custom, setting), false);
  assert.strictEqual(templates.pinsRequiredFor(custom, { alarm: { programCustomPanels: true } }), true);
  assert.strictEqual(templates.pinsRequiredFor(custom, { alarm: { programCustomPanels: 'true' } }), false, 'only a real true');
  assert.strictEqual(templates.pinsRequiredFor(null, null), true, 'unknown = lot');
  const tpl = defaults.defaultTemplate('code_sheet');
  const noPins = templates.sampleCodes({ pins: false });
  const sheet = pdfText(await templates.renderDocumentTemplate(tpl, { contract: custom, setting, codes: noPins, logo: null, meta: { compress: false } }));
  for (const s of ['Keypad codes', 'Duress PIN', 'duress PIN', 'No keypad codes']) assert.ok(!sheet.includes(s), `custom code sheet prints "${s}"`);
  assert.ok(sheet.includes('Say your duress word only if someone is forcing you. Help is sent quietly.'));
  assert.ok(sheet.includes('Blue Kettle') && sheet.includes('Paper Lantern'), 'the spoken words stay');
  // PINs on file anyway (entered before the client type or the setting changed) are still printed.
  const kept = pdfText(await templates.renderDocumentTemplate(tpl, { contract: custom, setting, codes, logo: null, meta: { compress: false } }));
  assert.ok(kept.includes('Keypad codes') && kept.includes('7391'));
  const programmed = pdfText(await templates.renderDocumentTemplate(tpl, { contract: custom, setting: { ...setting, alarm: { ...setting.alarm, programCustomPanels: true } }, codes: noPins, logo: null, meta: { compress: false } }));
  assert.ok(programmed.includes('Keypad codes') && programmed.includes('or disarm with the duress PIN'));
  const ctx = templates.buildContext({ contract: custom, setting, codes: noPins });
  assert.deepStrictEqual([ctx.client.pinsRequired, ctx.codes.pinsRequired], ['', '']);
  assert.deepStrictEqual([templates.buildContext({ contract: lot, setting, codes: noPins }).codes.pinsRequired], ['yes']);
});

t('V-13: previews use the owner\'s agreement and account number formats and the brand\'s name on the sample invoice', async () => {
  // Without Settings (or with none of the fields): the fixed samples.
  assert.deepStrictEqual(templates.sampleNumbers(null), { number: 'GA-2026-00042', account: 'AK00042' });
  assert.deepStrictEqual(templates.sampleNumbers(templates.sampleSetting()), { number: 'GA-2026-00042', account: 'AK00042' });
  assert.strictEqual(templates.sampleContract().number, templates.SAMPLE_NUMBER);
  assert.strictEqual(templates.samplePayment().number, 'APEX-0001');
  // The harness's formats: NW agreements, NM accounts of 6 digits.
  const owner = { ...setting, alarm: { ...setting.alarm, numberPrefix: 'nw', accountPrefix: 'NM', accountDigits: 6, brand: { companyName: 'Northwind Alarms' } } };
  assert.deepStrictEqual(templates.sampleNumbers(owner), { number: 'NW-2026-00042', account: 'NM000042' });
  const c = templates.sampleContract({ clientType: 'custom', setting: owner });
  assert.deepStrictEqual([c.number, c.alarm.accountNumber, c.clientType], ['NW-2026-00042', 'NM000042', 'custom']);
  const ctx = templates.buildContext({ contract: c, setting: owner, payment: templates.samplePayment({ setting: owner }) });
  assert.deepStrictEqual([ctx.contract.number, ctx.account.number, ctx.payment.number], ['NW-2026-00042', 'NM000042', 'NORTHWIND-0001']);
  assert.strictEqual(templates.sampleData('receipt', { contract: c, setting: owner }).payment.number, 'NORTHWIND-0001');
  // A prefix the formatters refuse falls back like a real number would.
  assert.strictEqual(templates.sampleNumbers({ alarm: { numberPrefix: 'n w!' } }).number, 'GA-2026-00042');
  // The editor's preview route builds its sample from the preview Settings.
  const { sampleContractFor } = require('../../routes/contractTemplates').helpers;
  const fromRoute = sampleContractFor({ clientType: 'custom', signingMode: 'paper' }, owner);
  assert.deepStrictEqual([fromRoute.number, fromRoute.alarm.accountNumber, fromRoute.signingMode], ['NW-2026-00042', 'NM000042', 'paper']);
  assert.strictEqual(sampleContractFor({}).number, 'GA-2026-00042', 'no Settings: the fixed sample');
  // The PDF prints them.
  const text = pdfText(await templates.renderDocumentTemplate(defaults.defaultTemplate('welcome_packet'), { contract: c, setting: owner, logo: null, meta: { compress: false } }));
  assert.ok(text.includes('NM000042'), 'the account number on the packet');
});

t('R6-07: a cancellation already scheduled is part of the proof letter status: "Active until <date> (cancellation scheduled)"', async () => {
  const tpl = defaults.defaultTemplate('proof_of_monitoring');
  const statusOf = async (c) => {
    const text = pdfText(await templates.renderDocumentTemplate(tpl, { contract: c, setting, logo: null, meta: { compress: false }, extra: { now: NOW } }));
    return text.match(/Status today (.*?(?:week|scheduled\)))/)[1];
  };
  assert.strictEqual(await statusOf(contract), 'Active: monitored 24 hours a day, 7 days a week');
  const atPeriodEnd = { ...contract, billing: { ...contract.billing, cancelAtPeriodEnd: true, currentPeriodEnd: new Date('2027-01-13T05:00:00Z') } };
  assert.strictEqual(await statusOf(atPeriodEnd), 'Active until January 13, 2027 (cancellation scheduled)');
  const requested = { ...contract, cancelRequest: { requestedAt: new Date('2026-12-10T15:00:00Z'), effectiveAt: new Date('2027-01-01T01:30:00Z') } };
  assert.strictEqual(await statusOf(requested), 'Active until December 31, 2026 (cancellation scheduled)', 'the request date, in Toronto time');
  const handled = { ...requested, cancelRequest: { ...requested.cancelRequest, handledAt: new Date('2026-12-11T15:00:00Z') } };
  assert.strictEqual(await statusOf(handled), 'Active: monitored 24 hours a day, 7 days a week', 'a handled request no longer counts');
  const ctx = templates.buildContext({ contract: atPeriodEnd, setting });
  assert.deepStrictEqual([ctx.monitoring.ending, ctx.monitoring.endsAt], ['yes', 'January 13, 2027']);
  assert.deepStrictEqual([templates.buildContext({ contract, setting }).monitoring.ending], ['']);
});

// ---------------------------------------------------------------------------
group('defaults');

t('every key has the right shape; nothing personal in the defaults', () => {
  assert.deepStrictEqual(TEMPLATE_KEYS, [
    'agreement', 'code_sheet', 'welcome_packet', 'proof_of_monitoring',
    'email_welcome', 'email_pay_link', 'email_welcome_packet', 'email_payment_nudge', 'email_upcoming_payment', 'email_receipt',
    'email_payment_failed', 'email_card_expiring', 'email_password_reset', 'email_canceled', 'email_admin_alert',
    // §6.3 kinds
    'email_sign_request', 'email_sign_reminder', 'email_agreement_withdrawn', 'email_agreement_copy', 'email_setup_reminder', 'email_setup_received',
    'email_request_received', 'email_cancel_requested', 'email_monitoring_started', 'email_payment_action', 'email_security_notice',
  ]);
  assert.deepStrictEqual(PDF_TEMPLATE_KEYS, ['agreement', 'code_sheet', 'welcome_packet', 'proof_of_monitoring']);
  assert.strictEqual(EMAIL_TEMPLATE_KEYS.length, 22);
  // Names, addresses, account numbers and codes only ever come from the
  // context: the sample household must not leak into a default, nothing may
  // point at the appointment side, and no price or package name is literal
  // (Settings → Packages & pricing owns them).
  // No literal email address either, except the regulator's public one that
  // the agreement prints (Consumer Protection Ontario).
  const personal = /Example Lane|Jordan|Casey|AK0{2}\d{3}|Blue Kettle|Paper Lantern|\b(2580|1593|7391)\b|example\.com|@(?!ontario\.ca\b)[a-z0-9-]+\.(com|ca|net|org)\b/;
  const literalPricing = /\$\s?\d+\.\d{2}\s*\/\s*month|24\.99|32\.99|Basic Monitoring|Smart Monitoring/;
  for (const [name, text] of Object.entries(defaults.AGREEMENT_PARTIALS)) {
    assert.ok(!personal.test(text), `locked block ${name} contains sample data`);
    assert.ok(!literalPricing.test(text), `locked block ${name} hard-codes a price or package name`);
  }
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
  // prices come from the offer's plan rows, inside the locked blocks
  for (const name of ['planAtAGlance', 'feesDisclosure']) assert.ok(DEFAULTS.agreement.body.includes(`{{> ${name}}}`), name);
  assert.ok(defaults.AGREEMENT_PARTIALS.planAtAGlance.includes('{{#each plan.rows}}') && defaults.AGREEMENT_PARTIALS.feesDisclosure.includes('{{plan.total}}'));
  assert.ok(DEFAULTS.agreement.body.includes('$980.00'), 'the addendum one-time price note stays verbatim');
  assert.ok(DEFAULTS.welcome_packet.cover === true && DEFAULTS.code_sheet.cover === false && DEFAULTS.proof_of_monitoring.cover === false);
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
  assert.deepStrictEqual([c.property.address, c.property.city, c.property.province, c.property.postalCode], ['1 Example Lane', 'Anytown', 'ON', 'A1A 1A1']);
  for (const r of c.alarm.callList) if (r.email) assert.match(r.email, /@example\.com$/);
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
      ['codes.pinsRequired', 'yes'],
    ]
  );
  // A client whose keypad PINs we do not hold: the spoken words only.
  const noPins = templates.sampleCodes({ pins: false });
  assert.deepStrictEqual([noPins.passcode, noPins.duressPhrase, noPins.duressPin, noPins.pins], ['Blue Kettle', 'Paper Lantern', '', []]);
});

t('every default email renders with sample data through the brand layout (https/mailto/tel links, text part, locked footer)', () => {
  // §6.3: these go to one person (the signer, the portal user), by name
  const PERSONAL = new Set(['sign_request', 'sign_reminder', 'agreement_copy', 'setup_reminder', 'security_notice']);
  const savedAppUrl = env.appUrl;
  env.appUrl = 'https://portal.example.com'; // production runs on https (§6.1)
  try {
    for (const key of EMAIL_TEMPLATE_KEYS) {
      const kind = defaults.emailKindOf(key);
      const data = templates.sampleData(kind, { contract });
      const r = templates.renderEmailTemplate(defaults.defaultTemplate(key), { contract, setting, data, payment: data.payment || null });
      assert.ok(r.subject && r.html.startsWith('<div'), key);
      assert.ok(!/undefined|\[object|{{|}}/.test(r.subject + r.html + r.text), `${key} leaks`);
      const hrefs = [...r.html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
      assert.ok(hrefs.length > 0, `${key} has links`);
      for (const h of hrefs) assert.match(h, /^(https:\/\/|mailto:|tel:)/, `${key}: ${h}`);
      assert.ok(Buffer.byteLength(r.html) < 100 * 1024, `${key} under 100 KB`);
      assert.ok(r.text && !/<[a-z][^>]*>/i.test(r.text), `${key} plain text part`);
      const txt = textOf(r.html);
      assert.ok(txt.includes('Apex Surveillance'), key);
      if (kind !== 'admin_alert') {
        const greeting = PERSONAL.has(kind) ? 'Dear Jordan Example,' : 'Dear Jordan and Casey Example,';
        assert.ok(txt.includes(greeting), `${key} greeting`);
        assert.ok(txt.includes('Regards, Apex Surveillance'), `${key} regards`);
        assert.ok(txt.includes('You are receiving this email about your alarm monitoring agreement with Apex Surveillance.'), `${key} locked footer`);
        assert.ok(r.text.includes('You are receiving this email about your alarm monitoring agreement with Apex Surveillance.'), `${key} text footer`);
      } else {
        assert.ok(!txt.includes('Regards'), 'alerts are minimal');
        assert.ok(!txt.includes('You are receiving this email about your alarm monitoring agreement'), 'staff alerts are not about the reader\'s agreement');
        assert.ok(txt.includes('Sample alert'));
      }
    }
  } finally {
    env.appUrl = savedAppUrl;
  }
  const welcome = templates.renderEmailTemplate(defaults.defaultTemplate('email_welcome'), { contract, setting, data: templates.sampleData('welcome', { contract }) });
  assert.ok(welcome.html.indexOf('Set up your monthly payment') < welcome.html.indexOf('Create your password'));
  const noLink = templates.renderEmailTemplate(defaults.defaultTemplate('email_welcome'), { contract: { ...contract, status: 'awaiting_payment' }, setting, data: { actionUrl: 'https://x/l', hasPassword: true } });
  assert.ok(textOf(noLink.html).includes('Log in and set up payment'));
  assert.ok(textOf(noLink.html).includes('After you log in you will be taken to our secure payment page.'));
  assert.ok(!textOf(noLink.html).includes('Once your password is set'), 'no password talk for a homeowner who has one');
  const receipt = templates.renderEmailTemplate(defaults.defaultTemplate('email_receipt'), { contract, setting, data: { payment: templates.samplePayment(), hstRegistrationNumber: '123456789 RT0001' } });
  assert.ok(textOf(receipt.html).includes('HST registration number: 123456789 RT0001'));
  assert.ok(receipt.subject.includes('(APEX-0001)'));
  // §6.3: the welcome packet email's codes copy points to the portal, once
  const packet = textOf(templates.renderEmailTemplate(defaults.defaultTemplate('email_welcome_packet'), { contract, setting, data: templates.sampleData('welcome_packet', { contract }) }).html);
  assert.strictEqual((packet.match(/Questions\?/g) || []).length, 1, 'one "Questions?" paragraph');
  assert.ok(!/code sheet at (your )?installation/i.test(packet));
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
  assert.ok(r && r.subject.includes('will end on January 13, 2027'), r && r.subject);
  assert.ok(textOf(r.html).includes('January 13, 2027'));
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
  assert.ok(!text.includes('Emergency contacts, in call order'));
  await templates.saveTemplate('code_sheet', { enabled: false });
  const dflt = pdfText(await templates.renderDocument('code_sheet', { contract, setting, codes, logo: PNG, meta: { compress: false } }));
  assert.ok(dflt.includes('Emergency contacts, in call order'), 'disabled stored template → default document');
  // a stored template that breaks at render time never stops the document:
  // the save path refuses it, and a row that got in anyway falls back to the default
  await assert.rejects(templates.saveTemplate('code_sheet', { enabled: true, body: '# Broken\n{{foo bar}}' }), (e) => e.code === 'template_invalid' && /Missing helper/.test(e.message));
  Object.assign(
    model.store.find((x) => x.key === 'code_sheet'),
    { enabled: true, body: '# Broken\n{{foo bar}}', version: 9 }
  );
  await assert.rejects(templates.renderDocumentTemplate(await templates.getTemplate('code_sheet'), { contract, setting, codes, logo: PNG }), (e) => e.code === 'template_invalid', 'the raw renderer still reports it (previews)');
  const fallback = pdfText(await templates.renderDocument('code_sheet', { contract, setting, codes, logo: PNG, meta: { compress: false } }));
  assert.ok(fallback.includes('Emergency contacts, in call order') && fallback.includes('2580') && !fallback.includes('Broken'), 'broken stored template → default document');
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

t('test sends are marked as tests, carry the sample welcome packet / agreement, and answer 503 without a provider', async () => {
  restoreDeps();
  stubEmails({ configured: false });
  const none = await call('POST', '/email_welcome_packet/test', { to: 'me@example.com' });
  assert.strictEqual(none.status, 503);
  assert.strictEqual(none.json.error, 'not_configured');
  // W3 / R4-05: the editor is told where the steps are, never a .env name.
  assert.ok(/^Email sending is not set up yet\./.test(none.json.message) && !/RESEND_|SMTP_|\.env/.test(none.json.message), none.json.message);
  stubEmails({ configured: true });
  for (const to of ['', 'nope', 'a@b.c,d@e.f,g@h.i,j@k.l', ['x']]) {
    const r = await call('POST', '/email_welcome_packet/test', { to });
    assert.strictEqual(r.status, 400, JSON.stringify(to));
    assert.strictEqual(r.json.field, 'to');
  }
  assert.strictEqual((await call('POST', '/code_sheet/test', { to: 'me@example.com' })).status, 400, 'PDF kinds cannot be test-sent');
  const r = await call('POST', '/email_welcome_packet/test', { to: 'Me@Example.com' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.deepStrictEqual(r.json, { ok: true, to: ['me@example.com'], messageId: '<t1@x>', sample: true, test: true, draft: false, attachments: ['welcome-packet-sample.pdf'] });
  const sent = emailCalls.sent[0];
  assert.strictEqual(sent.to, 'me@example.com');
  assert.ok(sent.subject.startsWith('[Test] Your Apex Surveillance welcome packet'), sent.subject);
  assert.strictEqual(sent.bcc, undefined, 'no copy to the contracts inbox');
  assert.strictEqual(sent.attachments[0].filename, 'welcome-packet-sample.pdf');
  assert.strictEqual(sent.attachments[0].content.subarray(0, 4).toString(), '%PDF');
  assert.ok(sent.html.includes('AK00042'));
  assert.strictEqual(emailCalls.logs[0].sendGroup, 'contract:none:welcome_packet:test');
  assert.strictEqual(emailCalls.events.length, 0, 'no contract event for a sample send');
  // the copy says the signed agreement is attached: a test carries a sample one
  const welcome = await call('POST', '/email_welcome/test', { to: 'me@example.com' });
  assert.strictEqual(welcome.status, 200);
  assert.deepStrictEqual(welcome.json.attachments, ['agreement-sample.pdf']);
  assert.strictEqual(emailCalls.sent[1].attachments[0].content.subarray(0, 4).toString(), '%PDF');
  assert.ok(emailCalls.sent[1].subject.startsWith('[Test] '));
  const copy = await call('POST', '/email_agreement_copy/test', { to: 'me@example.com' });
  assert.strictEqual(copy.status, 200, JSON.stringify(copy.json));
  assert.deepStrictEqual(copy.json.attachments, ['agreement-sample.pdf']);
  const plain = await call('POST', '/email_receipt/test', { to: 'me@example.com' });
  assert.deepStrictEqual(plain.json.attachments, []);
});

t('§6.5 Send test of the unsaved draft: checked like a save first, only the sent fields replace the stored ones', async () => {
  restoreDeps();
  stubEmails({ configured: true });
  const r = await call('POST', '/email_payment_nudge/test', { to: 'me@example.com', subject: 'Draft for {{homeowner.firstName}}', body: '<p>Draft body {{account.number}}</p>' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(r.json.draft, true);
  assert.strictEqual(emailCalls.sent[0].subject, '[Test] Draft for Jordan and Casey');
  assert.ok(textOf(emailCalls.sent[0].html).includes('Draft body AK00042'));
  assert.ok(textOf(emailCalls.sent[0].html).includes('You are receiving this email about your alarm monitoring agreement'), 'the draft goes out in the brand shell');
  // body only: the stored (default) subject stays
  const bodyOnly = await call('POST', '/email_payment_nudge/test', { to: 'me@example.com', body: '<p>Only the body changed</p>' });
  assert.strictEqual(bodyOnly.status, 200);
  assert.strictEqual(emailCalls.sent[1].subject, '[Test] One last step: set up your Apex Surveillance monitoring payment');
  assert.ok(textOf(emailCalls.sent[1].html).includes('Only the body changed'));
  // a draft that could not be saved is never sent
  const before = emailCalls.sent.length;
  const leak = await call('POST', '/email_payment_nudge/test', { to: 'me@example.com', body: '<p>{{#each callList}}{{name}} {{phone}}{{/each}}</p>' });
  assert.strictEqual(leak.status, 400);
  assert.strictEqual(leak.json.error, 'not_allowed_in_email');
  assert.strictEqual(leak.json.field, 'body');
  const broken = await call('POST', '/email_payment_nudge/test', { to: 'me@example.com', subject: '{{#if}}' });
  assert.strictEqual(broken.status, 400);
  assert.strictEqual(broken.json.error, 'template_invalid');
  assert.strictEqual(broken.json.field, 'subject');
  assert.strictEqual(emailCalls.sent.length, before, 'nothing sent for a refused draft');
});

t('GET /:key carries the default (Compare with default) and the upgrade flag; the agreement lists its locked blocks', async () => {
  restoreDeps();
  const email = await call('GET', '/email_welcome');
  assert.strictEqual(email.status, 200);
  assert.strictEqual(email.json.upgradeAvailable, false);
  assert.strictEqual(email.json.default.subject, DEFAULTS.email_welcome.subject);
  assert.strictEqual(email.json.default.body, DEFAULTS.email_welcome.body);
  assert.strictEqual(email.json.lockedBlocks, undefined);
  const agreement = await call('GET', '/agreement');
  assert.deepStrictEqual(agreement.json.lockedBlocks.map((b) => b.name), defaults.REQUIRED_AGREEMENT_BLOCKS);
  assert.ok(agreement.json.lockedBlocks.every((b) => b.chip.startsWith('{{> ')));
  const model = useStore([]);
  await templates.seedDocumentTemplates();
  Object.assign(model.store.find((x) => x.key === 'email_receipt'), { body: '<p>My own receipt</p>', upgradeAvailable: true, version: 4 });
  const flagged = await call('GET', '/email_receipt');
  assert.strictEqual(flagged.json.upgradeAvailable, true);
  assert.strictEqual(flagged.json.body, '<p>My own receipt</p>');
  assert.strictEqual(flagged.json.default.body, DEFAULTS.email_receipt.body);
  const list = await call('GET', '/');
  assert.strictEqual(list.json.items.find((i) => i.key === 'email_receipt').upgradeAvailable, true);
  restoreDeps();
});

t('placeholders: ?kind=email (or an email ?key) leaves out the call list, codes and setup groups', async () => {
  restoreDeps();
  for (const q of ['?kind=email', '?key=email_welcome']) {
    const r = await call('GET', `/placeholders${q}`);
    assert.strictEqual(r.status, 200);
    const keys = r.json.groups.map((g) => g.key);
    for (const hidden of ['callList', 'codes', 'setup']) assert.ok(!keys.includes(hidden), `${q}: ${hidden}`);
    assert.ok(keys.includes('links') && keys.includes('brand'));
    assert.ok(!JSON.stringify(r.json.groups).includes(templates.sampleCodes().passcode), 'no sample codes for emails');
    assert.deepStrictEqual(r.json.emailHiddenGroups.sort(), ['callList', 'codes', 'setup']);
  }
  const pdf = await call('GET', '/placeholders?key=code_sheet');
  assert.ok(pdf.json.groups.some((g) => g.key === 'codes' && g.emailAllowed === false));
  assert.strictEqual(pdf.json.lockedBlocks.length, defaults.REQUIRED_AGREEMENT_BLOCKS.length);
  const all = await call('GET', '/placeholders?kind=nope');
  assert.ok(all.json.groups.some((g) => g.key === 'callList'), 'an unknown kind lists everything');
});

t('PUT answers the editor codes: not_allowed_in_email 400, missing_required_block 400 with the block lists', async () => {
  const model = useStore([]);
  const leak = await call('PUT', '/email_welcome', { body: '<p>{{codes.passcode}}</p>' });
  assert.strictEqual(leak.status, 400);
  assert.deepStrictEqual(leak.json, { error: 'not_allowed_in_email', message: leak.json.message, field: 'body' });
  assert.match(leak.json.message, /codes\.passcode/);
  const body = DEFAULTS.agreement.body.replace('{{> refundsUnderLaw}}', '');
  const missing = await call('PUT', '/agreement', { body });
  assert.strictEqual(missing.status, 400);
  assert.strictEqual(missing.json.error, 'missing_required_block');
  assert.deepStrictEqual([missing.json.missing, missing.json.repeated, missing.json.nested], [['refundsUnderLaw'], [], []]);
  assert.strictEqual(missing.json.field, 'body');
  const outside = await call('PUT', '/welcome_packet', { body: '# Hi\n{{> feesDisclosure}}' });
  assert.strictEqual(outside.status, 400);
  assert.strictEqual(outside.json.error, 'template_invalid');
  assert.strictEqual(model.store.length, 0, 'nothing saved');
  // the shared table does not know these codes: the router maps them itself
  const router = require('../../routes/contractTemplates');
  assert.deepStrictEqual(router.helpers.LOCAL_ERROR_HTTP, { template_invalid: 400, not_allowed_in_email: 400, missing_required_block: 400, statement_overflow: 409 });
  restoreDeps();
});

t('§6.5 upgrade banner: use-default saves the new default as a version, dismiss-upgrade keeps the text and hides the banner', async () => {
  const model = useStore([]);
  await templates.seedDocumentTemplates();
  const row = model.store.find((x) => x.key === 'email_receipt');
  Object.assign(row, { body: '<p>My own receipt</p>', upgradeAvailable: true, defaultFingerprint: 'old', version: 4 });
  const stale = await call('POST', '/email_receipt/use-default', { version: 3 });
  assert.strictEqual(stale.status, 409);
  const used = await call('POST', '/email_receipt/use-default', { version: 4 });
  assert.strictEqual(used.status, 200, JSON.stringify(used.json));
  assert.strictEqual(used.json.version, 5);
  assert.strictEqual(used.json.isDefault, true);
  assert.strictEqual(used.json.upgradeAvailable, false);
  assert.strictEqual(used.json.body, DEFAULTS.email_receipt.body);
  assert.ok(row.history.some((h) => h.body === '<p>My own receipt</p>'), 'the edited text is kept in history');

  const nudge = model.store.find((x) => x.key === 'email_payment_nudge');
  Object.assign(nudge, { body: '<p>Pay please</p>', upgradeAvailable: true, defaultFingerprint: 'old', version: 2 });
  const dismissed = await call('POST', '/email_payment_nudge/dismiss-upgrade', { version: 2 });
  assert.strictEqual(dismissed.status, 200, JSON.stringify(dismissed.json));
  assert.strictEqual(dismissed.json.upgradeAvailable, false);
  assert.strictEqual(dismissed.json.version, 2, 'no new version');
  assert.strictEqual(dismissed.json.body, '<p>Pay please</p>', 'the text is unchanged');
  assert.strictEqual(nudge.defaultFingerprint, defaults.templateFingerprint(DEFAULTS.email_payment_nudge), 'stays dismissed until the next default');
  assert.strictEqual((await call('POST', '/nope/use-default', {})).status, 404);
  restoreDeps();
  assert.strictEqual((await call('POST', '/email_receipt/use-default', {})).status, 503, 'no store without a database');
});

t('preview: the sample household as a direct (in person) agreement or a custom client', async () => {
  restoreDeps();
  const direct = await call('POST', '/agreement/preview', { signingMode: 'in_person' });
  assert.strictEqual(direct.status, 200);
  assert.ok(direct.json.text.includes('Your Rights under the Consumer Protection Act, 2002'), 'the statutory statement for a direct agreement');
  const remote = await call('POST', '/agreement/preview', {});
  assert.ok(!remote.json.text.includes('Your Rights under the Consumer Protection Act, 2002'));
  assert.ok(remote.json.text.includes('Signing online'));
  const pdf = await call('POST', '/agreement/preview?pdf=1', { signingMode: 'paper', clientType: 'custom' });
  assert.strictEqual(pdf.status, 200);
  assert.strictEqual(pdf.buf.subarray(0, 4).toString(), '%PDF');
  const odd = await call('POST', '/agreement/preview', { signingMode: 'carrier pigeon', clientType: 42 });
  assert.strictEqual(odd.status, 200, 'unknown sample options fall back to the defaults');
  const statement = await call('POST', '/agreement/preview?pdf=1', { signingMode: 'in_person', body: DEFAULTS.agreement.body.replace('{{> planAtAGlance}}', `${'Long paragraph. '.repeat(400)}\n\n{{> planAtAGlance}}`) });
  assert.strictEqual(statement.status, 409, 'a first page that pushes the statement off page 2');
  assert.strictEqual(statement.json.error, 'statement_overflow');
});

t('R4-13: unknown placeholders are listed (paths and fields), never helpers, block params, @root or partials', () => {
  // Every default is clean.
  for (const key of TEMPLATE_KEYS) assert.deepStrictEqual(templates.unknownPaths(DEFAULTS[key].kind, DEFAULTS[key]), [], key);
  const found = templates.unknownPaths('email', {
    subject: 'Hello {{recipient.nam}}',
    body: [
      '<p>{{nope.field}} {{brand.companyName}} {{upper brand.companyName}} {{default homeowner.firstName "there"}}</p>',
      '{{#each purchasers as |p|}}{{p.name}} {{name}} {{brand.phone}} {{@root.brand.nope}} {{@index}}{{/each}}',
      '{{#if monitoring.started}}{{monitoring.startedAt}}{{else}}{{monitoring.nope}}{{/if}}',
      '{{{button links.portalBilling "Update card"}}} {{this}}',
    ].join('\n'),
  });
  assert.deepStrictEqual(
    found.map((w) => [w.path, w.field]).sort(),
    [
      ['@root.brand.nope', 'body'],
      ['brand.phone', 'body'],
      ['monitoring.nope', 'body'],
      ['nope.field', 'body'],
      ['recipient.nam', 'subject'],
    ].sort()
  );
  // PDF kinds know the code sheet's codes (an email never does).
  assert.deepStrictEqual(templates.unknownPaths('pdf', { body: '{{codes.passcode}} {{codes.pinsRequired}} {{#each codes.pins}}{{pin}}{{/each}}' }), []);
  assert.deepStrictEqual(templates.unknownPaths('pdf', { title: '{{account.nubmer}}' }).map((w) => [w.path, w.field]), [['account.nubmer', 'title']]);
  // A template that does not parse is the validator's business, not a warning.
  assert.deepStrictEqual(templates.unknownPaths('email', { body: '{{#if}}' }), []);
});

t('R4-13: a save with an unknown placeholder still saves and answers the warning; previews carry it too', async () => {
  const model = useStore([]);
  const saved = await call('PUT', '/email_monitoring_started', { body: `${DEFAULTS.email_monitoring_started.body}\n<p>Thanks again for choosing us, {{nope.field}}.</p>` });
  assert.strictEqual(saved.status, 200, JSON.stringify(saved.json));
  assert.deepStrictEqual(saved.json.warnings, [{ path: 'nope.field', field: 'body' }]);
  assert.ok(model.store.find((x) => x.key === 'email_monitoring_started').body.includes('{{nope.field}}'), 'stored anyway');
  const clean = await call('PUT', '/email_monitoring_started', { body: DEFAULTS.email_monitoring_started.body });
  assert.deepStrictEqual(clean.json.warnings, []);
  restoreDeps();
  const email = await call('POST', '/email_receipt/preview', { subject: 'Receipt {{payment.nubmer}}' });
  assert.strictEqual(email.status, 200);
  assert.deepStrictEqual(email.json.warnings, [{ path: 'payment.nubmer', field: 'subject' }]);
  const text = await call('POST', '/code_sheet/preview', { body: '# {{account.number}} {{acount.number}}\n[[usercodes]]' });
  assert.deepStrictEqual(text.json.warnings, [{ path: 'acount.number', field: 'body' }]);
  const pdf = await call('POST', '/welcome_packet/preview?pdf=1', { title: 'Welcome {{homeowner.frist}}' });
  assert.strictEqual(pdf.status, 200);
  assert.strictEqual(pdf.headers.get('x-template-warnings'), encodeURIComponent('homeowner.frist'));
  const plain = await call('POST', '/welcome_packet/preview?pdf=1', {});
  assert.strictEqual(plain.headers.get('x-template-warnings'), null, 'no header without warnings');
});

t('H-2: an email body\'s {{{x}}} or {{& x}} on a data path is a warning, before saving and after; the escaping email helpers the defaults use are not; PDFs and subjects never escape', async () => {
  for (const key of TEMPLATE_KEYS) assert.deepStrictEqual(templates.unescapedPaths(DEFAULTS[key].kind, DEFAULTS[key]), [], `${key}: the defaults print nothing without HTML protection`);
  const found = templates.unescapedPaths('email', {
    subject: 'Hello {{{homeowner.firstName}}}',
    body: [
      '<p>{{{homeowner.name}}} {{& brand.companyName}} {{{upper brand.companyName}}} {{homeowner.name}}</p>',
      '{{{button links.portal "Open"}}} {{#facts}}{{{fact "Plan" package.label}}}{{/facts}} {{{divider}}} {{{"a literal"}}}',
      '{{#each purchasers}}{{{name}}}{{/each}} {{{homeowner.name}}} {{~{brand.phone}~}}',
    ].join('\n'),
  });
  assert.deepStrictEqual(
    found.map((w) => [w.text, w.path, w.field, w.type]),
    [
      ['{{{homeowner.name}}}', 'homeowner.name', 'body', 'raw'],
      ['{{& brand.companyName}}', 'brand.companyName', 'body', 'raw'],
      ['{{{upper brand.companyName}}}', 'upper', 'body', 'raw'],
      ['{{{name}}}', 'name', 'body', 'raw'],
      ['{{~{brand.phone}~}}', 'brand.phone', 'body', 'raw'],
    ],
    'each written form once, in order; button, fact, divider and literals are left alone'
  );
  assert.strictEqual(found[0].message, '{{{homeowner.name}}} prints the text without HTML protection: use {{homeowner.name}}.');
  assert.strictEqual(found[1].message, '{{& brand.companyName}} prints the text without HTML protection: use {{brand.companyName}}.');
  assert.strictEqual(found[2].message, '{{{upper brand.companyName}}} prints the text without HTML protection: use {{upper brand.companyName}}.');
  assert.strictEqual(found[4].message, '{{~{brand.phone}~}} prints the text without HTML protection: use {{~brand.phone~}}.');
  assert.deepStrictEqual(templates.unescapedPaths('pdf', { body: '{{{homeowner.name}}}', title: '{{{homeowner.name}}}' }), [], 'a PDF never escapes: the braces change nothing');
  assert.deepStrictEqual(templates.unescapedPaths('email', { body: '{{{#if}}' }), [], 'a body that does not parse is the validator\'s business');
  // The difference is real: a "<" in the value is HTML with three braces.
  const ctx = { homeowner: { name: 'Jane <b>Example</b>' } };
  assert.strictEqual(templates.renderHtml('{{homeowner.name}}', ctx), 'Jane &lt;b&gt;Example&lt;/b&gt;');
  assert.strictEqual(templates.renderHtml('{{{homeowner.name}}}', ctx), 'Jane <b>Example</b>');

  // The routes: the save still goes through and answers the warning; the
  // preview the editor runs before Save carries it too, after the unknown
  // placeholders. A PDF preview header never lists a raw warning.
  const model = useStore([]);
  const body = `${DEFAULTS.email_monitoring_started.body}\n<p>Thanks again, {{{homeowner.firstName}}}.</p>`;
  const saved = await call('PUT', '/email_monitoring_started', { body });
  assert.strictEqual(saved.status, 200, JSON.stringify(saved.json));
  assert.deepStrictEqual(saved.json.warnings, [
    {
      path: 'homeowner.firstName',
      field: 'body',
      type: 'raw',
      text: '{{{homeowner.firstName}}}',
      message: '{{{homeowner.firstName}}} prints the text without HTML protection: use {{homeowner.firstName}}.',
    },
  ]);
  assert.ok(model.store.find((x) => x.key === 'email_monitoring_started').body.includes('{{{homeowner.firstName}}}'), 'stored anyway');
  restoreDeps();
  const preview = await call('POST', '/email_monitoring_started/preview', { body: `${body}\n<p>{{nope.field}}</p>` });
  assert.strictEqual(preview.status, 200, JSON.stringify(preview.json));
  assert.deepStrictEqual(
    preview.json.warnings.map((w) => [w.type || 'unknown', w.path]),
    [
      ['unknown', 'nope.field'],
      ['raw', 'homeowner.firstName'],
    ]
  );
  const pdf = await call('POST', '/welcome_packet/preview?pdf=1', { title: 'Welcome {{{homeowner.firstName}}}' });
  assert.strictEqual(pdf.status, 200);
  assert.strictEqual(pdf.headers.get('x-template-warnings'), null, 'a PDF title never escapes: no warning');
});

t('V-08, V-09: the setup reminder lists the keypad PINs only for a client whose PINs we hold; the packet says "disarm phrase" and names the operator\'s "passcode" once', async () => {
  restoreDeps();
  const pinLine = 'A 4-digit keypad PIN for each person who uses the alarm, and a duress PIN';
  const lot = await call('POST', '/email_setup_reminder/preview', { clientType: 'lot' });
  const custom = await call('POST', '/email_setup_reminder/preview', { clientType: 'custom' });
  assert.strictEqual(lot.status, 200, JSON.stringify(lot.json));
  assert.strictEqual(custom.status, 200, JSON.stringify(custom.json));
  for (const r of [lot, custom]) {
    assert.match(r.json.html, /A disarm phrase that you give the monitoring centre when they call/);
    assert.match(r.json.html, /choose your codes in your homeowner account/);
    assert.ok(!/passcode/i.test(r.json.html) && !/passcode/i.test(r.json.text), 'no "passcode" in the reminder');
    assert.ok(!/<li[^>]*>\s*<\/li>/.test(r.json.html), 'no empty list item');
  }
  assert.ok(lot.json.html.includes(pinLine) && lot.json.text.includes(pinLine), 'a lot client chooses keypad PINs too');
  assert.ok(!custom.json.html.includes(pinLine) && !custom.json.text.includes(pinLine), 'a custom client whose panel we do not program has no PINs to choose');
  // With Settings programming custom panels, the custom client chooses PINs as well.
  const programmed = templates.sampleContract({ clientType: 'custom' });
  const ctx = templates.buildContext({ contract: programmed, setting: { ...setting, alarm: { ...(setting.alarm || {}), programCustomPanels: true } }, now: NOW });
  assert.strictEqual(Boolean(ctx.client.pinsRequired), true);
  assert.ok(templates.renderHtml(DEFAULTS.email_setup_reminder.body, ctx).includes(pinLine));

  const packetLot = await call('POST', '/welcome_packet/preview', { clientType: 'lot' });
  const packetCustom = await call('POST', '/welcome_packet/preview', { clientType: 'custom' });
  assert.strictEqual(packetLot.status, 200, JSON.stringify(packetLot.json));
  for (const r of [packetLot, packetCustom]) {
    assert.match(r.json.text, /4\. Give your disarm phrase :: If it is a false alarm, give your disarm phrase and the operator cancels it\. The operator may call it your passcode\./);
    assert.match(r.json.text, /If no one answers or the disarm phrase is wrong/);
    assert.match(r.json.text, /answer the monitoring centre's call with your disarm phrase\./);
    assert.strictEqual((r.json.text.match(/passcode/gi) || []).length, 1, 'the operator\'s word, once');
  }
  assert.match(packetLot.json.text, /choose your disarm phrase and duress word, the keypad PINs and a duress PIN\./);
  assert.match(packetCustom.json.text, /choose your disarm phrase and duress word\./);
});

t('E1: an agreement preview of a draft prints the terms version it will be sent with', () => {
  const { previewTermsVersion } = require('../../routes/contractTemplates').helpers;
  const published = { alarm: { termsVersion: '2026-11', agreementApproval: { publishedAt: new Date('2026-12-08T15:00:00Z'), termsVersion: '2026-12' } } };
  const unpublished = { alarm: { termsVersion: '2026-11' } };
  assert.strictEqual(previewTermsVersion({ status: 'draft', termsVersion: '2026-10' }, published), '2026-12', 'a draft goes out under the published agreement');
  assert.strictEqual(previewTermsVersion({ status: 'draft' }, unpublished), '2026-11');
  assert.strictEqual(previewTermsVersion({ status: 'draft', termsVersion: '2026-10' }, unpublished), '2026-10');
  assert.strictEqual(previewTermsVersion({ status: 'sent', termsVersion: '2026-10' }, published), '2026-10', 'a sent agreement keeps the version it was sent with');
  assert.strictEqual(previewTermsVersion({ status: 'active' }, published), '2026-11');
});

t('E3: an unknown signing place or negotiator is blank in the context; the agreement prints lines to fill in', async () => {
  const direct = { ...templates.sampleContract(), signingMode: 'in_person', signingDetails: {} };
  const ctx = templates.buildContext({ contract: direct, setting, now: NOW });
  assert.strictEqual(ctx.signing.placeText, '');
  assert.strictEqual(ctx.signing.negotiatedByText, '');
  restoreDeps();
  const r = await call('POST', '/agreement/preview', { signingMode: 'in_person' });
  assert.strictEqual(r.status, 200);
  assert.ok(!r.json.text.includes('Not recorded'), 'never "Not recorded"');
  assert.match(r.json.text, /Place signed :: Anytown, Ontario/);
  assert.match(r.json.text, /First contacted you about this service :: _{10,}/, 'a line to fill in, never an empty label');
  assert.ok(!/ :: *\n/.test(r.json.text), 'no label without a value');
});

t('agreement: reset and "Use the new default" answer 409 agreement_not_published until the new agreement is published', async () => {
  // An upgraded install: the stored agreement is the one in use today, flagged
  // "Update available"; Settings has no published agreement yet.
  const inUse = { ...DEFAULTS.agreement, key: 'agreement', body: '# Monitoring agreement\n\nThe wording used today.', enabled: true, version: 1, updatedBy: '', upgradeAvailable: true, defaultFingerprint: 'an-older-default', history: [] };
  const model = useStore([inUse]);
  templates._deps.getSetting = async () => ({ alarm: { termsVersion: '2026-11', agreementApproval: { publishedAt: null } } });
  // H-1: the editor learns it from GET /:key, so it can say so instead of
  // offering the two buttons; other templates carry no flag.
  const shown = await call('GET', '/agreement');
  assert.strictEqual(shown.status, 200);
  assert.strictEqual(shown.json.agreementPublished, false);
  assert.strictEqual(shown.json.upgradeAvailable, true);
  assert.ok(!('agreementPublished' in (await call('GET', '/email_welcome')).json));
  for (const action of ['reset', 'use-default']) {
    const r = await call('POST', `/agreement/${action}`, { version: 1 });
    assert.strictEqual(r.status, 409, action);
    assert.strictEqual(r.json.error, 'agreement_not_published', action);
    assert.match(r.json.message, /Settings → Agreement & legal → Publish new agreement/, action);
  }
  await assert.rejects(templates.useDefault('agreement', { version: 1 }), (e) => e.code === 'agreement_not_published');
  assert.strictEqual(model.store[0].version, 1, 'nothing written');
  assert.strictEqual(model.store[0].body, inUse.body, 'lot clients keep the agreement in use');
  assert.strictEqual(model.store[0].upgradeAvailable, true, 'the notice stays until Publish');
  const email = await call('POST', '/email_welcome/reset', {});
  assert.strictEqual(email.status, 200, 'other templates reset as before');
  // Settings unreadable: refused, nothing written.
  templates._deps.getSetting = async () => {
    throw new Error('settings read failed');
  };
  const down = await call('POST', '/agreement/reset', { version: 1 });
  assert.strictEqual(down.status, 503);
  assert.strictEqual(model.store[0].version, 1);
  assert.strictEqual((await call('GET', '/agreement')).json.agreementPublished, null, 'unknown: the editor leaves the server to decide');
  // Published: the default is the published agreement, so both work again.
  templates._deps.getSetting = async () => ({ alarm: { termsVersion: '2026-12', agreementApproval: { publishedAt: new Date('2026-12-15T15:00:00Z'), termsVersion: '2026-12' } } });
  assert.strictEqual((await call('GET', '/agreement')).json.agreementPublished, true);
  const used = await call('POST', '/agreement/use-default', { version: 1 });
  assert.strictEqual(used.status, 200);
  assert.strictEqual(used.json.isDefault, true);
  assert.strictEqual(used.json.version, 2);
  const reset = await call('POST', '/agreement/reset', { version: 2 });
  assert.strictEqual(reset.status, 200);
  assert.strictEqual(reset.json.version, 3);
  restoreDeps();
});

t('close the test server and restore the email seams', async () => {
  Object.assign(emailsMod._deps, savedEmailDeps);
  restoreDeps();
  if (server) await new Promise((r) => server.close(r));
});

module.exports = done();
