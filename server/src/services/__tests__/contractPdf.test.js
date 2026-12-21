/**
 * The agreement PDF (pdfkit, design §8.3–§8.4): the pure agreementData shape,
 * the markup parser, the template fallbacks, and the rendered file — the
 * details card, the plan box and plan table printed from ONE table of rows,
 * the statutory statement whole on page 2 of a direct agreement (with one and
 * with six plans), statement_overflow, the footer, and the DocuSign anchors
 * (white, 6pt, one text run each; plan anchors only through planAnchor,
 * signer anchors only for signers that exist, the company's only on direct
 * agreements). Then the price table frozen on a draft. Rendered with
 * compress:false so the content streams can be read. No DB, no network.
 */
const assert = require('assert');
const { t, group, done } = require('./contractHarness')(__filename);
const pdf = require('../contracts/agreementPdf');
const { ANCHORS } = require('../contracts/signers');
const templates = require('../contracts/templates');
const templateDefaults = require('../contracts/templateDefaults');

const { DEFAULTS, STATUTORY_STATEMENT, CUSTOM_EQUIPMENT_TEXT } = templateDefaults;

// Fictional company and household (the repository is public).
const BRAND = {
  companyName: 'Acme Alarms',
  legalName: 'Acme Alarms Ltd.',
  phone: '416-555-0100',
  email: 'office@example.com',
  website: 'www.example.com',
  address: '1 Example Road, Anytown ON A1A 1A1',
  monitoringCentreName: 'Example Monitoring Centre',
};
const SETTING = { alarm: { brand: BRAND, taxLabel: 'HST', taxBps: 1300 } };

const contract = (purchasers, extra = {}) => ({
  _id: '6560a0000000000000000001',
  number: 'GA-2026-00006',
  clientType: 'lot',
  lot: '6560a00000000000000000aa',
  signingMode: 'remote',
  termsVersion: '',
  property: {
    projectName: 'Example Heights',
    model: 'The Maple',
    lotNumber: '0006',
    address: '12 Example Street, Anytown ON',
    closingDate: new Date('2026-11-14T12:00:00Z'),
  },
  purchasers,
  ...extra,
});
// Two people sharing one mailbox both sign (same email, different names).
const two = [
  { role: 'buyer', name: 'Jane Example', email: 'home@example.com', signs: true },
  { role: 'coBuyer', name: 'John Example', email: 'home@example.com', signs: true },
];
const sampleCtx = () => templates.buildContext({ contract: { ...contract(two), package: 'smart' }, setting: SETTING });

// A sent contract prints its frozen table: the way to print a chosen set of rows.
const sentWith = (rows, extra = {}) => contract(two, { status: 'sent', envelope: { status: 'sent' }, priceTable: pdf.buildPriceTable(rows), ...extra });
const ONE_ROW = [{ package: 'smart', label: 'Smart Monitoring', desc: 'Monitoring + mobile app control & notifications', unitCents: 3299, taxBps: 1300 }];
const SIX_ROWS = [1, 2, 3, 4, 5, 6].map((i) => ({
  package: i === 1 ? 'basic' : i === 2 ? 'smart' : `custom_${i}`,
  label: i === 1 ? 'Basic Monitoring' : i === 2 ? 'Smart Monitoring' : `Custom plan ${i} with a longer descriptive name for the lot`,
  desc: i % 2 ? 'Monitoring, no app functionality' : 'Monitoring + mobile app control & notifications, video verification and more',
  unitCents: 2000 + i * 500,
  taxBps: 1300,
}));

// Read every text run out of an uncompressed pdfkit file: the hex strings of
// each TJ, decoded (WinAnsi = latin1 plus the dashes, quotes and bullet we
// print), with the fill colour and font size in force when it was drawn.
const WIN_ANSI = { '\x85': '…', '\x91': '‘', '\x92': '’', '\x93': '“', '\x94': '”', '\x95': '•', '\x96': '–', '\x97': '—' };
const decode = (hex) => Buffer.from(hex, 'hex').toString('latin1').replace(/[\x85\x91-\x97]/g, (c) => WIN_ANSI[c]);
function textRuns(buf) {
  const runs = [];
  let fill = '';
  let size = 0;
  for (const line of buf.toString('latin1').split('\n')) {
    if (/ scn$/.test(line)) fill = line.replace(/ scn$/, '');
    const tf = line.match(/^\/F\d+ ([\d.]+) Tf$/);
    if (tf) size = Number(tf[1]);
    if (/\] TJ$/.test(line)) {
      const text = [...line.matchAll(/<([0-9a-f]*)>/g)].map((m) => decode(m[1])).join('');
      runs.push({ text, fill, size });
    }
  }
  return runs;
}
// The runs of each page: pdfkit writes one content stream per page, in page
// order, and the footer drawn last (drawChrome) goes into the same stream.
function pageRuns(buf) {
  const pages = [];
  for (const m of buf.toString('latin1').matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    const runs = textRuns(Buffer.from(m[1], 'latin1'));
    if (runs.length) pages.push(runs);
  }
  return pages;
}
const allText = (runs) => runs.map((r) => r.text).join(' ').replace(/\s+/g, ' ');
// Wrapped lines become separate runs: compare without any whitespace.
const squash = (s) => String(s).replace(/\s+/g, '');
const has = (runs, s) => squash(allText(runs)).includes(squash(s));
const WHITE = '1 1 1';
const anchorRuns = (runs) => runs.filter((r) => r.text.startsWith('\\g'));

const render = async (data) => {
  const buf = await pdf.buildAgreementPdf(data, { compress: false });
  return { buf, runs: textRuns(buf), pages: pageRuns(buf) };
};

// console.warn captured (the fallbacks warn once per render).
async function quiet(fn) {
  const real = console.warn;
  const lines = [];
  console.warn = (...a) => lines.push(a.join(' '));
  try {
    await fn();
  } finally {
    console.warn = real;
  }
  return lines.join('\n');
}

// The plan box rows of agreementData blocks as [term, text].
const boxRows = (d) => {
  const box = d.blocks.find((b) => b.type === 'box');
  return box ? box.blocks.filter((b) => b.type === 'rows').flatMap((b) => b.rows.map((r) => [r.term, r.text])) : [];
};

// ===========================================================================
group('agreementData (pure)');

t('shape: number, title and blocks from the default agreement, property, client, names, both plans, signers, mode', () => {
  const d = pdf.agreementData(contract(two), { termsVersion: '2026-11', generatedAt: new Date('2026-11-01T12:00:00Z'), setting: SETTING });
  assert.strictEqual(d.number, 'GA-2026-00006');
  assert.strictEqual(d.termsVersion, '2026-11');
  assert.strictEqual(d.title, 'Alarm Monitoring Agreement');
  assert.strictEqual(d.source, 'default');
  assert.ok(Array.isArray(d.blocks) && d.blocks.length > 50);
  assert.strictEqual(d.blocks[0].type, 'box', 'the plan box comes first');
  assert.strictEqual(d.property.model, 'The Maple');
  assert.strictEqual(pdf.fmtDate(d.property.closingDate), 'November 14, 2026');
  assert.deepStrictEqual(d.client, { label: 'Lot 0006, Example Heights', addressLines: ['12 Example Street, Anytown ON'], isCustom: false });
  assert.strictEqual(d.purchaserNames, 'Jane Example and John Example');
  assert.deepStrictEqual(d.purchasers, [
    { name: 'Jane Example', email: 'home@example.com' },
    { name: 'John Example', email: 'home@example.com' },
  ]);
  assert.deepStrictEqual(d.packages.map((p) => [p.package, p.unitCents, p.taxCents, p.totalCents]), [
    ['basic', 2499, 325, 2824],
    ['smart', 3299, 429, 3728],
  ]);
  assert.strictEqual(d.packages[0].line, 'Basic Monitoring – $24.99/month + 13% HST ($3.25) = $28.24/month');
  assert.deepStrictEqual(d.priceTable.map((r) => r.package), ['basic', 'smart']);
  assert.deepStrictEqual(d.signers.map((s) => [s.n, s.name, s.anchors.signHere]), [
    [1, 'Jane Example', ANCHORS.signHere(1)],
    [2, 'John Example', ANCHORS.signHere(2)],
  ]);
  assert.strictEqual(d.signingMode, 'remote');
  assert.strictEqual(d.isDirect, false);
  assert.strictEqual(d.preparedText, 'November 1, 2026');
  assert.strictEqual(d.brand.legalName, 'Acme Alarms Ltd.');
  assert.strictEqual(d.brand.companyName, 'Acme Alarms');
  assert.ok(d.brandLine.startsWith('Acme Alarms Ltd., 1 Example Road'), d.brandLine);
  assert.strictEqual(d.taxLabel, 'HST');
  assert.strictEqual(d.taxRate, '13%');
  assert.strictEqual(d.logo, null);
  assert.ok(d.generatedAt instanceof Date);
  for (const gone of ['terms', 'sections', 'intro', 'paragraphs', 'termsHeading']) assert.ok(!(gone in d), `old field ${gone}`);
});
t('signers: passed in, remote needs an email (no_signer_email), in person gets embedded ids, paper signs by hand (email or not)', () => {
  assert.deepStrictEqual(pdf.agreementData(contract(two), { signers: [], setting: SETTING }).signers, []);
  assert.throws(() => pdf.agreementData(contract([{ name: 'No Email', email: '' }]), { setting: SETTING }), (e) => e.code === 'no_signer_email');
  const inPerson = pdf.agreementData(contract(two, { signingMode: 'in_person' }), { setting: SETTING });
  assert.strictEqual(inPerson.signingMode, 'in_person');
  assert.strictEqual(inPerson.isDirect, true);
  assert.deepStrictEqual(inPerson.signers.map((s) => s.clientUserId), ['6560a0000000000000000001-1', '6560a0000000000000000001-2']);
  const paper = pdf.agreementData(
    contract(
      [
        { name: 'Jane Example', email: 'jane@example.com' },
        { name: 'Pat Example', email: '' },
        { name: 'Listed Only', email: 'listed@example.com', signs: false },
        { name: 'Jane Example', email: 'JANE@example.com' },
      ],
      { signingMode: 'paper' }
    ),
    { setting: SETTING }
  );
  assert.strictEqual(paper.isDirect, true);
  assert.deepStrictEqual(paper.signers.map((s) => [s.n, s.name, s.email, s.anchors.signHere]), [
    [1, 'Jane Example', 'jane@example.com', ANCHORS.signHere(1)],
    [2, 'Pat Example', '', ANCHORS.signHere(2)],
  ]);
  // an odd mode is printed as online
  assert.strictEqual(pdf.agreementData(contract(two, { signingMode: 'fax' }), { setting: SETTING }).signingMode, 'remote');
});

t('closing dates print in UTC (no day shift)', () => {
  assert.strictEqual(pdf.fmtDate(new Date('2026-11-14T12:00:00Z')), 'November 14, 2026');
  assert.strictEqual(pdf.fmtDate(null), '');
  assert.strictEqual(pdf.fmtDate('not a date'), '');
});

t('planAnchor: the one place plan anchors come from — row n gets ANCHORS.packageFor(n), catalog and custom plans alike; a one-row table has none', () => {
  assert.strictEqual(pdf.planAnchor({ package: 'basic' }, 0), ANCHORS.packageFor(1));
  assert.strictEqual(pdf.planAnchor({ package: 'smart' }, 1), ANCHORS.packageFor(2));
  assert.strictEqual(pdf.planAnchor({ key: 'smart' }, 0), ANCHORS.packageFor(1), 'the anchor follows the row position, not the key');
  assert.strictEqual(pdf.planAnchor({ package: 'c_ab12cd' }, 2, 3), ANCHORS.packageFor(3), 'a custom plan row gets its own anchor');
  assert.strictEqual(ANCHORS.packageFor(3), '\\gpk3\\');
  assert.strictEqual(pdf.planAnchor({ package: 'smart' }, 0, 1), null, 'one row: a fixed plan, no radio');
  assert.strictEqual(pdf.planAnchor(null, 0), null);
  assert.strictEqual(pdf.planAnchor({ package: 'basic' }, -1), null);
});

// ===========================================================================
group('parseAgreementText (markup → blocks)');

t('every block type; adjacent lines join; containers nest; tags and breaks only at the top level', () => {
  const text = [
    '# Title here',
    'Intro line one',
    'joins with line two.',
    '## Section',
    '**Bold paragraph**',
    '> A muted note',
    '- bullet one',
    '* bullet two',
    '• bullet three',
    '1. step one',
    '2) step two',
    'Term :: text',
    'Empty ::',
    'Second :: row',
    '[[box]]',
    '### Inside',
    'Plan :: Basic',
    '[[packages]]',
    '---',
    '[[/box]]',
    '[[statement]]',
    'Statement paragraph.',
    '[[/statement]]',
    '[[/box]]',
    '---',
    '# A second level-one heading',
    '[[ Packages ]]',
    '[[signatures]]',
  ].join('\n');
  const out = pdf.parseAgreementText(text);
  assert.strictEqual(out.title, 'Title here');
  assert.deepStrictEqual(out.blocks, [
    { type: 'para', text: 'Intro line one joins with line two.' },
    { type: 'heading', level: 2, text: 'Section' },
    { type: 'para', text: 'Bold paragraph', bold: true },
    { type: 'note', text: 'A muted note' },
    { type: 'bullets', items: ['bullet one', 'bullet two', 'bullet three'] },
    { type: 'steps', items: [{ n: '1', text: 'step one' }, { n: '2', text: 'step two' }] },
    { type: 'rows', rows: [{ term: 'Term', text: 'text' }, { term: 'Second', text: 'row' }] },
    { type: 'box', blocks: [{ type: 'heading', level: 3, text: 'Inside' }, { type: 'rows', rows: [{ term: 'Plan', text: 'Basic' }] }] },
    { type: 'statement', blocks: [{ type: 'para', text: 'Statement paragraph.' }] },
    { type: 'pagebreak' },
    { type: 'heading', level: 1, text: 'A second level-one heading' },
    { type: 'tag', name: 'packages' },
    { type: 'tag', name: 'signatures' },
  ]);
});

t('empty containers are dropped; blank and missing input give no blocks; CRLF is fine', () => {
  assert.deepStrictEqual(pdf.parseAgreementText('[[box]]\nBlank ::\n[[/box]]\nAfter.').blocks, [{ type: 'para', text: 'After.' }]);
  assert.deepStrictEqual(pdf.parseAgreementText(''), { title: '', blocks: [] });
  assert.deepStrictEqual(pdf.parseAgreementText(null), { title: '', blocks: [] });
  assert.deepStrictEqual(pdf.parseAgreementText('# T\r\nLine\r\n\r\nNext').blocks, [{ type: 'para', text: 'Line' }, { type: 'para', text: 'Next' }]);
});

t('agreementTextFromTemplate renders Handlebars (locked partials included) before parsing; a broken body is template_invalid', () => {
  const out = pdf.agreementTextFromTemplate({ body: '# {{brand.legalName}} agreement\n## Tax\n1. Prices are before {{pricing.taxRate}} {{pricing.taxLabel}}.' }, sampleCtx());
  assert.deepStrictEqual(out, {
    title: 'Acme Alarms Ltd. agreement',
    blocks: [
      { type: 'heading', level: 2, text: 'Tax' },
      { type: 'steps', items: [{ n: '1', text: 'Prices are before 13% HST.' }] },
    ],
  });
  const partial = pdf.agreementTextFromTemplate({ body: '{{> planAtAGlance}}' }, sampleCtx());
  assert.strictEqual(partial.blocks[0].type, 'box');
  assert.deepStrictEqual(pdf.agreementTextFromTemplate({ body: '' }, {}), { title: '', blocks: [] });
  assert.deepStrictEqual(pdf.agreementTextFromTemplate(null, {}), { title: '', blocks: [] });
  assert.throws(() => pdf.agreementTextFromTemplate({ body: '{{#if}}' }, {}), (e) => e.code === 'template_invalid');
});

// ===========================================================================
group('the default agreement, the built-in wording and the fallbacks');

t('default agreement, online (lot client): plan box with every plan row, online-signing rights, no statement, equipment wording verbatim, fixed parts once', () => {
  const d = pdf.agreementData(contract(two), { setting: SETTING });
  assert.deepStrictEqual(boxRows(d).slice(0, 4), [
    ['Plans offered', '2 plans. You choose one when you sign (see "Your plan choice").'],
    ['Basic Monitoring', '$28.24 a month ($24.99 + HST $3.25)'],
    ['Smart Monitoring', '$37.28 a month ($32.99 + HST $4.29)'],
    ['One-time fees', 'None under this agreement'],
  ]);
  assert.ok(boxRows(d).some(([term, text]) => term === 'Monitoring centre' && text === 'Example Monitoring Centre'));
  assert.ok(!d.blocks.some((b) => b.type === 'statement'), 'online agreements carry no statutory statement');
  const headings = d.blocks.filter((b) => b.type === 'heading').map((b) => b.text);
  assert.ok(headings.includes('Signing online: your review, your copy and your rights'));
  assert.ok(headings.includes('Your plan choice') && headings.includes('Signatures'));
  const paras = d.blocks.filter((b) => b.type === 'para').map((b) => b.text);
  assert.ok(paras.includes(pdf.EQUIPMENT_TEXT), 'the addendum wording verbatim');
  assert.ok(d.blocks.some((b) => b.type === 'note' && b.text === pdf.EQUIPMENT_PRICE_NOTE));
  assert.ok(!paras.includes(CUSTOM_EQUIPMENT_TEXT));
  assert.strictEqual(d.blocks.filter((b) => b.type === 'tag' && b.name === 'packages').length, 1);
  assert.strictEqual(d.blocks.filter((b) => b.type === 'tag' && b.name === 'signatures').length, 1);
  assert.ok(!/24\.99|32\.99|Basic Monitoring/.test(DEFAULTS.agreement.body), 'no literal price or plan name in the template source');
  assert.ok(!JSON.stringify(d.blocks).includes('{{'), 'every placeholder rendered');
});

t('default agreement, in person: the box points to page 2, the statement is a block, no online-signing section; custom client: own-equipment wording', () => {
  const d = pdf.agreementData(contract(two, { signingMode: 'in_person' }), { setting: SETTING });
  const box = d.blocks.find((b) => b.type === 'box');
  assert.deepStrictEqual(box.blocks[box.blocks.length - 1], { type: 'heading', level: 3, text: 'Your rights under the Consumer Protection Act, 2002 are on page 2 of this agreement.' });
  const statement = d.blocks.find((b) => b.type === 'statement');
  assert.deepStrictEqual(statement.blocks, pdf.parseAgreementText(STATUTORY_STATEMENT).blocks, 'the statement word for word');
  assert.ok(d.blocks.indexOf(statement) === d.blocks.indexOf(box) + 1, 'right after the plan box');
  assert.ok(!d.blocks.some((b) => b.type === 'heading' && /Signing online/.test(b.text)));

  const custom = pdf.agreementData(
    contract(two, { clientType: 'custom', lot: null, property: { address: '14 Example Avenue', city: 'Anytown', province: 'ON', postalCode: 'A1A 1A1' } }),
    { setting: SETTING }
  );
  const paras = custom.blocks.filter((b) => b.type === 'para').map((b) => b.text);
  assert.ok(paras.includes(CUSTOM_EQUIPMENT_TEXT));
  assert.ok(!paras.includes(pdf.EQUIPMENT_TEXT));
  assert.ok(!custom.blocks.some((b) => b.type === 'note' && b.text === pdf.EQUIPMENT_PRICE_NOTE));
  assert.deepStrictEqual(custom.client, { label: '14 Example Avenue, Anytown', addressLines: ['14 Example Avenue', 'Anytown, ON A1A 1A1'], isCustom: true });
});

t('packageChoiceText / builtinTerms follow the configured plans, tax and legal name; the plan box quotes the configured catalog', () => {
  const pricing = require('../contracts/pricing');
  assert.strictEqual(
    pdf.packageChoiceText(),
    'Choose between Basic Monitoring (Monitoring, no app functionality) or Smart Monitoring (Monitoring + mobile app control & notifications). Monitoring is billed monthly under this agreement at $24.99/month for Basic Monitoring or $32.99/month for Smart Monitoring, plus HST.'
  );
  assert.strictEqual(pdf.packageChoiceText([]), '');
  assert.strictEqual(pdf.packageChoiceText([{ label: 'Only', desc: '', unitCents: 1000, taxLabel: 'GST' }]), 'Choose between Only. Monitoring is billed monthly under this agreement at $10.00/month for Only, plus GST.');
  assert.deepStrictEqual(pdf.builtinTerms(null), [...pdf.TERMS]);
  assert.strictEqual(pdf.TERMS.length, 5);
  const t2 = pdf.builtinTerms({ pricing: { taxRate: '5%', taxLabel: 'GST' }, brand: { legalName: 'Acme Alarms Ltd.' } });
  assert.strictEqual(t2[1], 'Prices are shown before 5% GST, which is added to each charge.');
  assert.strictEqual(t2[4], 'You can cancel at any time by contacting Acme Alarms Ltd.', 'one period after a legal name ending in one');
  assert.strictEqual(pdf.builtinTerms({ brand: { legalName: 'Acme Alarms' } })[4], 'You can cancel at any time by contacting Acme Alarms.');
  try {
    pricing.configure({
      packages: [
        { key: 'essential', label: 'Essential', desc: 'Monitoring only', unitCents: 1999, lookupKey: 'essential_monthly', enabled: true },
        { key: 'plus', label: 'Plus', desc: 'App and alerts', unitCents: 2999, lookupKey: 'plus_monthly', enabled: true },
        { key: 'legacy', label: 'Legacy', desc: '', unitCents: 999, lookupKey: 'legacy_monthly', enabled: false },
      ],
      taxBps: 500,
      taxLabel: 'GST',
    });
    assert.strictEqual(pdf.packageChoiceText(), 'Choose between Essential (Monitoring only) or Plus (App and alerts). Monitoring is billed monthly under this agreement at $19.99/month for Essential or $29.99/month for Plus, plus GST.');
    const ctx = templates.buildContext({ contract: contract(two), setting: {} });
    assert.strictEqual(ctx.pricing.packagesLine, '$19.99/month for Essential or $29.99/month for Plus');
    assert.deepStrictEqual(ctx.packages.map((p) => p.key), ['essential', 'plus'], 'disabled plans are not offered');
    const d = pdf.agreementData(contract(two), { setting: SETTING });
    assert.deepStrictEqual(d.packages.map((q) => q.package), ['essential', 'plus']);
    assert.deepStrictEqual(boxRows(d).slice(1, 3), [
      ['Essential', `${d.packages[0].line.match(/= (\$[\d.]+)\/month/)[1]} a month ($19.99 + GST $1.00)`],
      ['Plus', `${d.packages[1].line.match(/= (\$[\d.]+)\/month/)[1]} a month ($29.99 + GST $1.50)`],
    ]);
    assert.strictEqual(d.taxLabel, 'GST');
    assert.strictEqual(d.taxRate, '5%');
    assert.ok(!JSON.stringify(d.blocks).includes('Basic Monitoring'));
  } finally {
    pricing.resetToDefaults();
  }
});

t('a broken stored template falls back to the default agreement; with the default unusable too, the built-in wording (configured prices, tax, legal name)', async () => {
  let d;
  let warned = await quiet(() => {
    d = pdf.agreementData(contract(two), { template: { body: '{{#each' }, setting: SETTING });
  });
  assert.strictEqual(d.source, 'default');
  assert.strictEqual(d.title, 'Alarm Monitoring Agreement');
  assert.match(warned, /\[contracts\] agreement template unusable, using the default agreement/);
  // renders but fails at run time (unknown helper): the same fallback
  await quiet(() => {
    d = pdf.agreementData(contract(two), { template: { body: '# T\n{{foo bar}}' }, setting: SETTING });
  });
  assert.strictEqual(d.source, 'default');
  // renders to nothing: the default too
  assert.strictEqual(pdf.agreementData(contract(two), { template: { body: '{{#if nothing}}x{{/if}}' }, setting: SETTING }).source, 'default');
  // a stored template that renders is used as it is
  assert.strictEqual(pdf.agreementData(contract(two), { template: { body: '# Mine\nText.' }, setting: SETTING }).source, 'template');

  const realDefault = templateDefaults.defaultTemplate;
  templateDefaults.defaultTemplate = (key) => (key === 'agreement' ? { body: '{{#if}}' } : realDefault(key));
  try {
    warned = await quiet(() => {
      d = pdf.agreementData(contract(two, { status: 'sent', envelope: { status: 'sent' }, priceTable: pdf.buildPriceTable() }), { template: { body: '{{#each' }, ctx: sampleCtx() });
    });
    assert.match(warned, /default agreement unusable, using the built-in wording/);
    assert.strictEqual(d.source, 'builtin');
    assert.strictEqual(d.title, pdf.TITLE);
    assert.deepStrictEqual(d.blocks[0], { type: 'heading', level: 2, text: 'Your equipment' });
    assert.strictEqual(d.blocks[1].text, `${pdf.EQUIPMENT_TEXT} ${pdf.packageChoiceText(d.priceTable)}`);
    assert.ok(d.blocks[1].text.includes('$24.99/month for Basic Monitoring or $32.99/month for Smart Monitoring, plus HST.'));
    assert.deepStrictEqual(d.blocks[2], { type: 'note', text: pdf.EQUIPMENT_PRICE_NOTE });
    assert.deepStrictEqual(d.blocks[3], { type: 'heading', level: 2, text: 'Billing terms' });
    const steps = d.blocks[4].items.map((i) => i.text);
    assert.deepStrictEqual(steps, pdf.builtinTerms(sampleCtx()));
    assert.ok(steps[4].endsWith('contacting Acme Alarms Ltd.') && steps[1].includes('13% HST'));
    assert.ok(d.brandLine.startsWith('Acme Alarms Ltd.'), 'the brand line still comes from the context');
    // the built-in wording still prints, with the fixed parts appended
    const { runs } = await render(d);
    assert.ok(has(runs, 'Your plan choice') && has(runs, 'Signatures'));
    assert.ok(runs.some((r) => r.text === ANCHORS.signHere(2)));
    // a custom client: no addendum wording
    await quiet(() => {
      d = pdf.agreementData(contract(two, { clientType: 'custom', lot: null }), { template: null, setting: SETTING });
    });
    assert.strictEqual(d.source, 'builtin');
    assert.strictEqual(d.blocks[1].text, CUSTOM_EQUIPMENT_TEXT);
    assert.ok(!d.blocks.some((b) => b.type === 'note'));
  } finally {
    templateDefaults.defaultTemplate = realDefault;
  }
});

// ===========================================================================
group('buildAgreementPdf: the rendered file');

let remote; // the two-plan online agreement, rendered once
t('renders a real PDF (compressed and not)', async () => {
  const data = pdf.agreementData(contract(two), { termsVersion: '2026-11', generatedAt: new Date('2026-11-01T12:00:00Z'), setting: SETTING });
  const zipped = await pdf.buildAgreementPdf(data);
  assert.strictEqual(zipped.subarray(0, 4).toString(), '%PDF');
  remote = await render(data);
  assert.strictEqual(remote.buf.subarray(0, 4).toString(), '%PDF');
  assert.ok(remote.buf.toString('latin1').trimEnd().endsWith('%%EOF'));
  assert.ok(remote.runs.length > 100);
  assert.ok(remote.pages.length >= 4, `${remote.pages.length} pages`);
});

t('page 1: brand band, title, the parties, the details card, then the plan box', () => {
  const p1 = remote.pages[0];
  const text = allText(p1);
  for (const s of [
    'Acme Alarms',
    '416-555-0100',
    'office@example.com',
    'Alarm Monitoring Agreement',
    'Between you and Acme Alarms Ltd.',
    'AGREEMENT NO. GA-2026-00006',
    'PREPARED November 1, 2026',
    'TERMS VERSION 2026-11',
    'SIGNING Online',
    'PROPERTY Lot 0006, Example Heights 12 Example Street, Anytown ON',
    'HOMEOWNERS Jane Example and John Example',
    'Your plan at a glance',
    'Basic Monitoring $28.24 a month ($24.99 + HST $3.25)',
    'Smart Monitoring $37.28 a month ($32.99 + HST $4.29)',
  ]) {
    assert.ok(text.includes(s), `page 1 is missing "${s}"`);
  }
  const title = p1.find((r) => r.text === 'Alarm Monitoring Agreement');
  assert.strictEqual(title.size, 20);
  assert.ok(text.indexOf('HOMEOWNERS') < text.indexOf('Your plan at a glance'), 'the box follows the details card');
});

t('body: numbered sections, equipment wording verbatim, the $980 note, the plan table from the price rows, two signer cards, no company card', () => {
  const { runs } = remote;
  const text = allText(runs);
  assert.ok(text.includes('1. Signing online: your review, your copy and your rights'), 'sections are numbered');
  assert.ok(text.includes('2. Who this agreement is between'));
  assert.ok(has(runs, pdf.EQUIPMENT_TEXT), 'equipment text not verbatim');
  assert.ok(has(runs, pdf.EQUIPMENT_PRICE_NOTE));
  assert.ok(text.includes('$980.00'));
  assert.ok(!/\$\d+\.\d\d\/month/.test(pdf.EQUIPMENT_TEXT), 'no price literal in the equipment constant');
  // the plan table: one row per price row, the tax column named after the rows
  assert.ok(has(runs, 'Signer 1 (Jane Example) chooses one plan when signing. Prices are per month, in Canadian dollars.'));
  assert.ok(text.includes('PLAN MONTHLY FEE HST (13%) TOTAL A MONTH'));
  // each row: radio anchor, plan name, description, fee, tax, total
  assert.ok(text.includes('\\gpk1\\ Basic Monitoring Monitoring, no app functionality $24.99 $3.25 $28.24'), 'basic row');
  assert.ok(text.includes('\\gpk2\\ Smart Monitoring Monitoring + mobile app control & notifications $32.99 $4.29 $37.28'), 'smart row');
  assert.ok(has(runs, 'By signing, each person below agrees to this agreement and to the plan chosen above.'));
  assert.ok(text.includes('Signer 1: Jane Example') && text.includes('Signer 2: John Example'));
  assert.ok(!text.includes('Authorized representative'), 'online agreements have no company card');
  assert.ok(!text.includes('{{') && !text.includes('PLACEHOLDER'));
  assert.ok(!has(runs, 'Your Rights under the Consumer Protection Act, 2002'), 'no statement online');
});

t('every anchor is one white 6pt run; plan anchors once each; signer anchors only for existing signers; no company anchors online', () => {
  const { runs } = remote;
  const expected = [ANCHORS.packageFor(1), ANCHORS.packageFor(2)];
  for (const n of [1, 2]) expected.push(ANCHORS.signHere(n), ANCHORS.fullName(n), ANCHORS.dateSigned(n));
  for (const a of expected) {
    const found = runs.filter((r) => r.text === a);
    assert.strictEqual(found.length, 1, `anchor ${a} printed ${found.length} times`);
    assert.strictEqual(found[0].fill, WHITE, `anchor ${a} is not white`);
    assert.strictEqual(found[0].size, 6, `anchor ${a} is not 6pt`);
  }
  for (const a of [ANCHORS.signHere(3), ANCHORS.fullName(3), ANCHORS.dateSigned(3), ANCHORS.companySignHere, ANCHORS.companyName, ANCHORS.companyDate]) {
    assert.ok(!runs.some((r) => r.text.includes(a)), `unexpected ${a}`);
  }
  assert.deepStrictEqual(anchorRuns(runs).map((r) => r.text).sort(), expected.slice().sort(), 'no other anchor');
  // Visible text is never pure white.
  assert.ok(runs.filter((r) => r.fill === WHITE).every((r) => r.text.startsWith('\\g')));
});

t('footer on every page: the legal name and "Agreement GA-… · page x of y", drawn last; a draft without a number says so', async () => {
  const n = remote.pages.length;
  remote.pages.forEach((runs, i) => {
    const last = runs[runs.length - 1];
    assert.strictEqual(last.text, `Agreement GA-2026-00006 · page ${i + 1} of ${n}`);
    assert.strictEqual(runs[runs.length - 2].text, 'Acme Alarms Ltd.');
    assert.strictEqual(runs.filter((r) => / · page \d+ of \d+$/.test(r.text)).length, 1);
  });
  const draft = await render(pdf.agreementData(contract(two, { number: '' }), { setting: SETTING }));
  assert.ok(allText(draft.pages[0]).includes('AGREEMENT NO. Draft'));
  assert.strictEqual(draft.pages[0][draft.pages[0].length - 1].text, `Draft agreement · page 1 of ${draft.pages.length}`);
});

t('one signer → only signer 1 anchors; a purchaser who does not sign is still listed', async () => {
  const { runs } = await render(
    pdf.agreementData(
      contract([
        { name: 'Jane Example', email: 'jane@example.com' },
        { name: 'Listed Only', email: 'listed@example.com', signs: false },
        { name: 'No Email', email: '' },
      ]),
      { setting: SETTING }
    )
  );
  assert.ok(runs.some((r) => r.text === ANCHORS.signHere(1)));
  assert.ok(!runs.some((r) => r.text === ANCHORS.signHere(2)));
  assert.ok(allText(runs).includes('Jane Example, Listed Only and No Email'), 'every purchaser is listed on page 1');
});

t('one plan: a "Your plan" box with the amounts, no choice and no plan anchor', async () => {
  const d = pdf.agreementData(sentWith(ONE_ROW), { setting: SETTING });
  assert.deepStrictEqual(boxRows(d).slice(0, 2), [
    ['Plan', 'Smart Monitoring'],
    ['Monthly total', '$37.28 ($32.99 + HST $4.29), charged to your card each month'],
  ]);
  const { runs } = await render(d);
  const text = allText(runs);
  assert.ok(text.includes('YOUR PLAN Smart Monitoring'));
  assert.ok(!text.includes('Smart Monitoring, monitoring only'), 'R6-12: the plan name once, without "monitoring only" after it');
  assert.ok(text.includes('Monthly fee $32.99 HST (13%) $4.29 Total each month $37.28'));
  assert.ok(text.includes('Your plan') && !text.includes('Your plan choice'));
  assert.ok(!text.includes('chooses one plan'));
  assert.ok(has(runs, 'agrees to this agreement and to the plan above.'));
  assert.ok(!runs.some((r) => r.text.startsWith('\\gpk')), 'no radio for a plan that is not a choice');
});

t('a custom plan row gets a plan anchor like a catalog row: one per row, by position (the radio values are the row keys)', async () => {
  const { runs } = await render(
    pdf.agreementData(sentWith([ONE_ROW[0], { package: 'c_gold01', label: 'Gold Plan', desc: '', unitCents: 4500, taxBps: 1300 }]), { setting: SETTING })
  );
  assert.deepStrictEqual(anchorRuns(runs).filter((r) => r.text.startsWith('\\gpk')).map((r) => r.text), [ANCHORS.packageFor(1), ANCHORS.packageFor(2)]);
  assert.ok(allText(runs).includes('Gold Plan $45.00 $5.85 $50.85'));
});

t('in person: "In person", radios, signer anchors and the company countersignature (\\gcsig\\ \\gcnam\\ \\gcdat\\)', async () => {
  const { runs } = await render(pdf.agreementData(contract(two, { signingMode: 'in_person' }), { setting: SETTING }));
  const text = allText(runs);
  assert.ok(text.includes('SIGNING In person'));
  assert.ok(text.includes('For Acme Alarms Ltd.') && text.includes('Authorized representative'));
  for (const a of [ANCHORS.packageFor(1), ANCHORS.packageFor(2), ANCHORS.signHere(1), ANCHORS.signHere(2), ANCHORS.companySignHere, ANCHORS.companyName, ANCHORS.companyDate]) {
    const found = runs.filter((r) => r.text === a);
    assert.strictEqual(found.length, 1, `anchor ${a}`);
    assert.ok(found[0].fill === WHITE && found[0].size === 6, `anchor ${a} is not white 6pt`);
  }
});

t('paper: "On paper", circles instead of radios, a card for every signer (email or not), signed and dated by hand, countersigned', async () => {
  const { runs } = await render(
    pdf.agreementData(
      contract(
        [
          { name: 'Jane Example', email: 'jane@example.com' },
          { name: 'Pat Example', email: '' },
        ],
        { signingMode: 'paper' }
      ),
      { setting: SETTING }
    )
  );
  const text = allText(runs);
  assert.ok(text.includes('SIGNING On paper'));
  assert.ok(has(runs, 'Signer 1 (Jane Example) ticks one plan below.'));
  assert.ok(!runs.some((r) => r.text.startsWith('\\gpk')), 'no DocuSign radio on paper');
  assert.ok(text.includes('Signer 1: Jane Example') && text.includes('Signer 2: Pat Example'));
  assert.ok(has(runs, 'agrees to this agreement and to the plan chosen above. Sign and date by hand.'));
  assert.ok(text.includes('For Acme Alarms Ltd.'));
  assert.ok(runs.some((r) => r.text === ANCHORS.companySignHere));
});

// The "Agreement details" rows of agreementData blocks as {term: text}.
const detailRows = (d) => {
  const out = {};
  for (const b of d.blocks) for (const r of b.rows || []) out[r.term] = r.text;
  return out;
};

t('R6-02: a direct agreement never prints "Not recorded": a paper copy printed before its details are known gets lines to fill in by hand (also in the PDF)', async () => {
  const blank = { place: '', solicitedBy: '', negotiatedBy: '', concludedBy: '', representativeTitle: '', negotiatedInPerson: false };
  const d = pdf.agreementData(contract(two, { status: 'draft', signingMode: 'paper', signingDetails: blank }), { setting: SETTING });
  const rows = detailRows(d);
  for (const term of ['Place signed', 'First contacted you about this service', 'Explained this agreement to you', 'Completed this agreement with you for us']) {
    assert.strictEqual(rows[term], pdf.FILL_IN, term);
  }
  assert.ok(!/Not recorded/.test(JSON.stringify(d.blocks)));
  const { runs } = await render(d);
  assert.ok(!/Not recorded/.test(allText(runs)));
  assert.ok(allText(runs).includes('Place signed'));
  // An internet agreement prints no details at all.
  const online = pdf.agreementData(contract(two, { signingDetails: blank }), { setting: SETTING });
  assert.strictEqual(detailRows(online)['Place signed'], undefined);
});

t('R6-02: the person who completes it for us carries the job title; empty "completed by" = the countersigner; the person who explained it gets the title only when it is the same person', () => {
  const sd = { place: 'Example Heights sales centre', solicitedBy: 'Pat Builder', negotiatedBy: 'Lee Example', concludedBy: '', representativeTitle: 'Sales representative', negotiatedInPerson: false };
  const withSigner = contract(two, { status: 'draft', signingMode: 'in_person', signingDetails: sd, companySigner: { name: 'Sam Staff', title: '' } });
  let rows = detailRows(pdf.agreementData(withSigner, { setting: SETTING }));
  assert.strictEqual(rows['Place signed'], 'Example Heights sales centre');
  assert.strictEqual(rows['First contacted you about this service'], 'Pat Builder');
  assert.strictEqual(rows['Explained this agreement to you'], 'Lee Example');
  assert.strictEqual(rows['Completed this agreement with you for us'], 'Sam Staff, Sales representative');
  // Named explicitly, and the same person explained it.
  rows = detailRows(pdf.agreementData({ ...withSigner, signingDetails: { ...sd, negotiatedBy: 'Sam  Staff', concludedBy: 'sam staff' } }, { setting: SETTING }));
  assert.strictEqual(rows['Explained this agreement to you'], 'Sam Staff, Sales representative');
  assert.strictEqual(rows['Completed this agreement with you for us'], 'sam staff, Sales representative');
  // The pure helper leaves an internet agreement alone.
  const sg = { isDirect: '', placeText: 'x' };
  assert.strictEqual(pdf.printedSigning(sg, {}), sg);
});

t('R6-02: a paper copy printed with the people named but no job title yet gets a line for the title, never just the name', () => {
  const sd = { place: 'The client’s home', solicitedBy: '', negotiatedBy: 'Morgan Example', concludedBy: 'Morgan Example', representativeTitle: '', negotiatedInPerson: false };
  const paper = contract(two, { status: 'draft', signingMode: 'paper', signingDetails: sd });
  let rows = detailRows(pdf.agreementData(paper, { setting: SETTING }));
  assert.strictEqual(pdf.TITLE_FILL_IN, '______________ (job title)');
  assert.strictEqual(rows['Explained this agreement to you'], `Morgan Example, ${pdf.TITLE_FILL_IN}`);
  assert.strictEqual(rows['Completed this agreement with you for us'], `Morgan Example, ${pdf.TITLE_FILL_IN}`);
  assert.strictEqual(rows['First contacted you about this service'], pdf.FILL_IN);
  // Someone else explained it: the title stays with the person who completes it.
  rows = detailRows(pdf.agreementData({ ...paper, signingDetails: { ...sd, negotiatedBy: 'Lee Example' } }, { setting: SETTING }));
  assert.strictEqual(rows['Explained this agreement to you'], 'Lee Example');
  assert.strictEqual(rows['Completed this agreement with you for us'], `Morgan Example, ${pdf.TITLE_FILL_IN}`);
  // The countersigner's title fills it once known.
  rows = detailRows(pdf.agreementData({ ...paper, companySigner: { name: 'Morgan Example', title: 'Sales representative' } }, { setting: SETTING }));
  assert.strictEqual(rows['Completed this agreement with you for us'], 'Morgan Example, Sales representative');
});

// The statement must start page 2 and be printed whole there (§8.3), at 10pt
// or more, with page 1 holding the details and the plan box.
async function assertStatementOnPage2(rows) {
  const d = pdf.agreementData(rows ? sentWith(rows, { signingMode: 'in_person' }) : contract(two, { signingMode: 'in_person' }), { setting: SETTING });
  const { pages } = await render(d);
  const p1 = allText(pages[0]);
  assert.ok(p1.includes('Your plan at a glance'));
  for (const r of d.priceTable) assert.ok(squash(p1).includes(squash(r.label)), `page 1 lists ${r.label}`);
  assert.ok(p1.includes('Your rights under the Consumer Protection Act, 2002 are on page 2 of this agreement.'));
  const pointer = pages[0].find((r) => r.text.startsWith('Your rights under the Consumer Protection Act'));
  assert.ok(pointer.size >= 12, 'the pointer is 12 pt');
  const p2 = pages[1];
  const body = p2.filter((r) => !/ · page \d+ of \d+$/.test(r.text) && r.text !== 'Acme Alarms Ltd.');
  assert.strictEqual(body[0].text, 'Your Rights under the Consumer Protection Act, 2002', 'page 2 starts with the statement');
  const paras = pdf.parseAgreementText(STATUTORY_STATEMENT).blocks.filter((b) => b.type === 'para');
  assert.strictEqual(paras.length, 7);
  for (const para of paras) {
    assert.ok(has(p2, para.text), `page 2 is missing "${para.text.slice(0, 50)}…"`);
    for (const other of [pages[0], pages[2]]) assert.ok(!has(other, para.text.slice(0, 80)), 'the statement is never split');
  }
  const end = body.findIndex((r) => r.text.trim().endsWith('returned to the supplier.'));
  assert.ok(end > 0);
  assert.ok(body.slice(0, end + 1).every((r) => r.size >= 10), 'the statement is printed at 10 pt or more');
  return pages;
}

t('in person, two plans: the statement is whole on page 2', () => assertStatementOnPage2(null));
t('in person, one plan: the statement is whole on page 2', () => assertStatementOnPage2(ONE_ROW));
t('in person, six plans with long names: the plan box stays on page 1 and the statement is whole on page 2', () => assertStatementOnPage2(SIX_ROWS));

t('statement_overflow (409) when page 1 runs over before the statement, or the statement is taller than a page', async () => {
  const base = pdf.agreementData(contract(two, { signingMode: 'in_person' }), { setting: SETTING });
  const statement = pdf.parseAgreementText(`[[statement]]\n${STATUTORY_STATEMENT}\n[[/statement]]`).blocks[0];
  const filler = { type: 'para', text: 'A sentence that makes page one far too long for the statement. '.repeat(90) };
  await assert.rejects(pdf.buildAgreementPdf({ ...base, blocks: [filler, statement] }), (e) => {
    assert.strictEqual(e.code, 'statement_overflow');
    assert.strictEqual(e.status, 409);
    assert.match(e.message, /must start on page 2/);
    return true;
  });
  const tall = { type: 'statement', blocks: [{ type: 'para', text: 'A statement far longer than any page. '.repeat(400) }] };
  await assert.rejects(pdf.buildAgreementPdf({ ...base, blocks: [tall] }), (e) => e.code === 'statement_overflow' && /does not fit on one page/.test(e.message));
  // the same through a stored template and renderAgreementForContract
  const body = `# Agreement\n${filler.text}\n{{> statutoryStatement}}`;
  await assert.rejects(
    pdf.renderAgreementForContract(contract(two, { signingMode: 'in_person' }), { setting: SETTING, template: { body }, freeze: false, logo: null }),
    (e) => e.code === 'statement_overflow'
  );
  // the statement partial prints nothing online, so the same template renders
  const buf = await pdf.renderAgreementForContract(contract(two), { setting: SETTING, template: { body }, freeze: false, logo: null });
  assert.strictEqual(buf.subarray(0, 4).toString(), '%PDF');
});

t('a template written before this layout ([[property]], [[purchasers]], no [[signatures]]) still renders with the fixed parts appended', async () => {
  const LEGACY_BODY = [
    '# {{brand.legalName}} — Alarm Monitoring Agreement',
    '',
    '[[property]]',
    '[[purchasers]]',
    '',
    '## Alarm system',
    'Choose between {{#each packages}}{{label}}{{#unless @last}} or {{/unless}}{{/each}}. Monitoring is billed monthly under this agreement at {{pricing.packagesLine}}, plus {{pricing.taxLabel}}.',
    '',
    '[[packages]]',
    '',
    '## Billing terms',
    '1. Prices are shown before {{pricing.taxRate}} {{pricing.taxLabel}}, which is added to each charge.',
    '2. Monitoring may be cancelled by written notice to {{brand.legalName}}.',
  ].join('\n');
  const d = pdf.agreementData(contract(two), { template: { body: LEGACY_BODY }, setting: SETTING });
  assert.strictEqual(d.source, 'template');
  assert.strictEqual(d.title, 'Acme Alarms Ltd. — Alarm Monitoring Agreement');
  const { runs } = await render(d);
  const text = allText(runs);
  for (const s of ['Project Example Heights', 'Model The Maple', 'Lot 0006', 'Address 12 Example Street, Anytown ON', 'Closing date November 14, 2026']) {
    assert.ok(text.includes(s), `property row "${s}"`);
  }
  assert.ok(text.includes('Jane Example (home@example.com)') && text.includes('John Example (home@example.com)'));
  assert.ok(has(runs, 'Monitoring is billed monthly under this agreement at $24.99/month for Basic Monitoring or $32.99/month for Smart Monitoring, plus HST.'));
  assert.ok(text.includes('1. Alarm system') && text.includes('2. Billing terms') && text.includes('3. Signatures'), 'the signatures are appended as a numbered section');
  assert.ok(has(runs, 'Monitoring may be cancelled by written notice to Acme Alarms Ltd.'));
  for (const a of [ANCHORS.packageFor(1), ANCHORS.packageFor(2), ANCHORS.signHere(1), ANCHORS.signHere(2)]) assert.ok(runs.some((r) => r.text === a), `anchor ${a}`);
});

t('renderAgreementForContract without a database: the contract terms version, the default agreement, and the built-in wording (template null)', async () => {
  const buf = await pdf.renderAgreementForContract({ ...contract(two), termsVersion: '2027-01' }, { setting: SETTING, freeze: false, logo: null });
  assert.strictEqual(buf.subarray(0, 4).toString(), '%PDF');
  const plain = await pdf.renderAgreementForContract({ ...contract(two), termsVersion: '2027-01' }, { setting: SETTING, template: null, freeze: false, logo: null });
  assert.strictEqual(plain.subarray(0, 4).toString(), '%PDF');
});

t('a draft prints the version it will be sent with (R4-10): the published agreement once Settings publish it; unpublished, its own; a sent contract keeps its own; the send\'s explicit version wins', async () => {
  const zlib = require('zlib');
  // renderAgreementForContract writes compressed streams: inflate each one.
  const text = (buf) => {
    const out = [];
    for (const m of buf.toString('latin1').matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
      let raw = Buffer.from(m[1], 'latin1');
      try {
        raw = zlib.inflateSync(raw);
      } catch {
        /* not compressed */
      }
      out.push(...textRuns(raw));
    }
    return allText(out);
  };
  const published = {
    alarm: { ...SETTING.alarm, termsVersion: '2026-11', agreementApproval: { publishedAt: new Date('2026-12-01T15:00:00Z'), termsVersion: '2026-12' } },
  };
  const opts = (setting) => ({ setting, freeze: false, logo: null });
  const draft = text(await pdf.renderAgreementForContract({ ...contract(two), status: 'draft', termsVersion: '2026-11' }, opts(published)));
  assert.ok(draft.includes('TERMS VERSION 2026-12') && !draft.includes('2026-11'), 'the published version, as the send will stamp');
  const unpublished = text(await pdf.renderAgreementForContract({ ...contract(two), status: 'draft', termsVersion: '2026-11' }, opts({ alarm: { ...SETTING.alarm, termsVersion: '2026-10' } })));
  assert.ok(unpublished.includes('TERMS VERSION 2026-11'), 'before publishing: the draft\'s own version');
  const sent = text(await pdf.renderAgreementForContract(sentWith(ONE_ROW, { termsVersion: '2026-11' }), opts(published)));
  assert.ok(sent.includes('TERMS VERSION 2026-11') && !sent.includes('2026-12'), 'a sent agreement prints what it was sent with');
  const explicit = text(await pdf.renderAgreementForContract({ ...contract(two), status: 'draft', termsVersion: '2026-11' }, { ...opts(published), termsVersion: '2027-01' }));
  assert.ok(explicit.includes('TERMS VERSION 2027-01'));
  // The send freezes the same version (one rule: envelopeSync.sendSnapshot).
  assert.strictEqual(require('../contracts/envelopeSync').sendSnapshot({ termsVersion: '2026-11' }, published.alarm).termsVersion, '2026-12');
});

// ===========================================================================
group('wording and layout fixes (R6-08, R6-11, R6-12, lead-ins)');

// Every text of agreementData blocks, boxes and lists included, one per line.
const blockText = (blocks) =>
  blocks
    .map((b) =>
      [b.text || '', (b.items || []).map((i) => (typeof i === 'string' ? i : i.text || '')).join('\n'), b.blocks ? blockText(b.blocks) : '', (b.rows || []).map((r) => `${r.term} :: ${r.text}`).join('\n')]
        .filter(Boolean)
        .join('\n')
    )
    .join('\n');
const withBrand = (brand) => ({ alarm: { brand: { ...BRAND, ...brand }, taxLabel: 'HST', taxBps: 1300 } });

t('R6-11 / R4-07: office hours ending in "p.m." print one period; so does a website ending in one; no office hours, no label', () => {
  const text = blockText(pdf.agreementData(contract(two), { setting: withBrand({ officeHours: 'Monday to Friday, 9 a.m. to 5 p.m.' }) }).blocks);
  assert.ok(text.includes('Website: www.example.com. Office hours: Monday to Friday, 9 a.m. to 5 p.m.'), text.match(/How to reach us[^\n]*/)[0]);
  assert.ok(!/\.\./.test(text.replace(/\.{3}|…/g, '')), 'no double period anywhere');
  const dotted = blockText(pdf.agreementData(contract(two), { setting: withBrand({ website: 'www.example.com.', officeHours: 'weekdays 9 to 5' }) }).blocks);
  assert.ok(dotted.includes('Website: www.example.com. Office hours: weekdays 9 to 5.'), 'a period is added only when missing');
  const none = blockText(pdf.agreementData(contract(two), { setting: SETTING }).blocks);
  assert.ok(none.includes('Website: www.example.com.') && !none.includes('Office hours'));
});

t('R6-08: the agreement says nothing about a certification unless the owner sets one; then the listing and the disclaimer, one period each', () => {
  const body = DEFAULTS.agreement.body;
  assert.ok(!body.includes('A monitoring centre certification'), 'the old unconditional sentence is gone');
  const at = body.indexOf('This listing is a private certification');
  const open = body.lastIndexOf('{{#if brand.monitoringCentreCertification}}', at);
  assert.ok(at > 0 && open >= 0 && !body.slice(open, at).includes('{{/if}}'), 'the disclaimer only follows a listing the owner entered');
  for (const c of [contract(two), contract(two, { signingMode: 'in_person' }), contract(two, { clientType: 'custom', lot: null })]) {
    const none = blockText(pdf.agreementData(c, { setting: SETTING }).blocks);
    assert.ok(!/certif|ULC/i.test(none), 'no certification wording without the setting');
    const set = blockText(pdf.agreementData(c, { setting: withBrand({ monitoringCentreCertification: 'listed by ULC for residential intrusion alarm monitoring under CAN/ULC-S301.' }) }).blocks);
    assert.ok(
      set.includes(
        'Your alarm signals are received and handled for us by Example Monitoring Centre. The monitoring centre is listed by ULC for residential intrusion alarm monitoring under CAN/ULC-S301. This listing is a private certification: it is not a government or police approval, and it does not guarantee that police or fire services will respond.'
      ),
      set.match(/Your alarm signals[^\n]*/)[0]
    );
  }
});

t('R6-12: the one-plan line of the locked page-1 box is the plan name alone', () => {
  const box = templateDefaults.AGREEMENT_PARTIALS.planAtAGlance;
  assert.ok(box.split('\n').includes('Plan :: {{plan.label}}'), 'the plan line');
  assert.ok(!/plan\.label\}\}, monitoring only/.test(box));
});

t('a lead-in paragraph ending in ":" moves to the next page with the start of its list instead of ending a page', async () => {
  const LEAD = 'Charges that may apply later, only if they happen:';
  let moved = 0;
  for (let n = 20; n <= 45; n += 1) {
    const d = pdf.agreementData(contract(two), { setting: SETTING });
    const fixed = d.blocks.filter((b) => b.type === 'box' || b.type === 'tag');
    d.blocks = [
      { type: 'pagebreak' },
      ...Array.from({ length: n }, (_, i) => ({ type: 'para', text: `Filler line ${i + 1}.` })),
      { type: 'para', text: LEAD },
      { type: 'bullets', items: ['First charge', 'Second charge'] },
      ...fixed,
    ];
    const { pages } = await render(d);
    const at = pages.findIndex((runs) => runs.some((r) => r.text === LEAD));
    assert.ok(at > 0, `${n}: lead-in printed`);
    assert.ok(pages[at].some((r) => r.text.includes('First charge')), `${n} filler lines: the lead-in ends page ${at + 1} without its list`);
    if (pages[at][0].text === LEAD) moved += 1;
  }
  assert.ok(moved >= 1, 'the sweep reaches the bottom of a page');
});

group('price table (frozen on the contract when the agreement is rendered)');

const FROZEN_LOW = [
  { package: 'basic', label: 'Basic Monitoring', desc: 'Monitoring, no app functionality', unitCents: 2199, taxBps: 1300, taxCents: 286, totalCents: 2485, taxLabel: 'HST', currency: 'cad' },
  { package: 'smart', label: 'Smart Monitoring', desc: 'Monitoring + mobile app control & notifications', unitCents: 2999, taxBps: 1300, taxCents: 390, totalCents: 3389, taxLabel: 'HST', currency: 'cad' },
];

t('buildPriceTable: one row per quote with the tax per row; describeRow prints the package line; junk rows are dropped and derived fields completed', () => {
  const rows = pdf.buildPriceTable();
  assert.deepStrictEqual(
    rows.map((r) => [r.package, r.label, r.desc, r.unitCents, r.taxBps, r.taxCents, r.totalCents, r.taxLabel, r.currency]),
    [
      ['basic', 'Basic Monitoring', 'Monitoring, no app functionality', 2499, 1300, 325, 2824, 'HST', 'cad'],
      ['smart', 'Smart Monitoring', 'Monitoring + mobile app control & notifications', 3299, 1300, 429, 3728, 'HST', 'cad'],
    ]
  );
  assert.strictEqual(pdf.describeRow(rows[1]), 'Smart Monitoring – $32.99/month + 13% HST ($4.29) = $37.28/month');
  assert.deepStrictEqual(
    pdf.buildPriceTable([{ package: 'x', label: 'X', unitCents: 1000, taxBps: 500 }, null, { package: 'nounit' }, { key: 'k', label: 'K', unitCents: 100, taxBps: 0 }]).map((r) => [r.package, r.taxCents, r.totalCents, r.taxLabel]),
    [['x', 50, 1050, 'HST'], ['k', 0, 100, 'HST']]
  );
  assert.deepStrictEqual(pdf.buildPriceTable([]), []);
});

t("priceTableFor: a draft prints today's prices (fresh); a sent contract prints its frozen table; legacy without a table prints today's", () => {
  const draft = pdf.priceTableFor({ ...contract(two), status: 'draft', priceTable: FROZEN_LOW });
  assert.strictEqual(draft.fresh, true);
  assert.strictEqual(draft.rows[0].unitCents, 2499, 'a draft ignores an older frozen table: the latest render wins');
  const sent = pdf.priceTableFor({ ...contract(two), status: 'sent', priceTable: FROZEN_LOW });
  assert.strictEqual(sent.fresh, false);
  assert.deepStrictEqual(sent.rows.map((r) => r.unitCents), [2199, 2999]);
  const legacy = pdf.priceTableFor({ ...contract(two), status: 'awaiting_payment', priceTable: [] });
  assert.strictEqual(legacy.fresh, false);
  assert.strictEqual(legacy.rows[0].unitCents, 2499);
  // no status (unsaved / fixtures): draft rules; an envelope status counts as sent
  assert.strictEqual(pdf.priceTableFor(contract(two)).fresh, true);
  assert.strictEqual(pdf.priceTableFor({ ...contract(two), envelope: { status: 'sent' }, priceTable: FROZEN_LOW }).rows[0].unitCents, 2199);
  // an explicit table always wins
  assert.strictEqual(pdf.priceTableFor({ ...contract(two), status: 'draft' }, { priceTable: FROZEN_LOW }).rows[1].unitCents, 2999);
  assert.strictEqual(pdf.storedPriceTable({ priceTable: [] }), null);
  assert.strictEqual(pdf.storedPriceTable({}), null);
  assert.strictEqual(pdf.storedPriceTable({ priceTable: FROZEN_LOW }).length, 2);
});

t('a sent contract renders its FROZEN prices after the configured prices change: plan box, plan table, template context and the PDF', async () => {
  const pricing = require('../contracts/pricing');
  const frozen = pdf.buildPriceTable(); // today: 2499 / 3299
  const sent = { ...contract(two), status: 'sent', envelope: { status: 'sent' }, priceTable: frozen };
  try {
    pricing.configure({
      packages: [
        { key: 'basic', label: 'Basic Monitoring', desc: 'Monitoring, no app functionality', unitCents: 2999 },
        { key: 'smart', label: 'Smart Monitoring', desc: 'Monitoring + mobile app control & notifications', unitCents: 3499 },
      ],
    });
    const d = pdf.agreementData(sent, { termsVersion: '2026-11', setting: SETTING });
    assert.deepStrictEqual(d.packages.map((p) => p.unitCents), [2499, 3299], 'frozen, not the new 2999 / 3499');
    assert.deepStrictEqual(d.priceTable, frozen);
    assert.deepStrictEqual(boxRows(d).slice(1, 3), [
      ['Basic Monitoring', '$28.24 a month ($24.99 + HST $3.25)'],
      ['Smart Monitoring', '$37.28 a month ($32.99 + HST $4.29)'],
    ]);
    assert.ok(!JSON.stringify(d).includes('$29.99') && !JSON.stringify(d).includes('$34.99'));
    // the template context on its own quotes today; applyPriceTableToContext pins it to the table
    const ctx = templates.buildContext({ contract: sent, setting: {} });
    assert.strictEqual(ctx.pricing.packagesLine, '$29.99/month for Basic Monitoring or $34.99/month for Smart Monitoring');
    const fixed = pdf.applyPriceTableToContext(ctx, frozen);
    assert.strictEqual(fixed.pricing.packagesLine, '$24.99/month for Basic Monitoring or $32.99/month for Smart Monitoring');
    assert.deepStrictEqual(fixed.packages.map((p) => [p.key, p.unit, p.total, p.line]), [
      ['basic', '$24.99', '$28.24', 'Basic Monitoring – $24.99/month + 13% HST ($3.25) = $28.24/month'],
      ['smart', '$32.99', '$37.28', 'Smart Monitoring – $32.99/month + 13% HST ($4.29) = $37.28/month'],
    ]);
    assert.strictEqual(fixed.pricing.taxRate, '13%');
    assert.strictEqual(fixed.brand, ctx.brand, 'everything else untouched');
    assert.strictEqual(pdf.applyPriceTableToContext(ctx, []), ctx);
    // a caller's own context is pinned too (an older template quoting pricing.packagesLine)
    const dt = pdf.agreementData(sent, { template: { body: '# T\nAt {{pricing.packagesLine}}, plus {{pricing.taxLabel}}.\n[[packages]]' }, ctx });
    assert.deepStrictEqual(dt.blocks[0], { type: 'para', text: 'At $24.99/month for Basic Monitoring or $32.99/month for Smart Monitoring, plus HST.' });
    const { runs } = await render(d);
    const text = allText(runs);
    assert.ok(text.includes('Basic Monitoring Monitoring, no app functionality $24.99 $3.25 $28.24'));
    assert.ok(text.includes('Smart Monitoring Monitoring + mobile app control & notifications $32.99 $4.29 $37.28'));
    assert.ok(!text.includes('$29.99') && !text.includes('$34.99'));
    // whereas a DRAFT rendered now prints (and will freeze) the new prices
    const draft = pdf.agreementData({ ...contract(two), status: 'draft', priceTable: frozen }, { setting: SETTING });
    assert.deepStrictEqual(draft.packages.map((p) => p.unitCents), [2999, 3499]);
  } finally {
    pricing.resetToDefaults();
  }
});

t('renderAgreementForContract freezes the table on a DRAFT (compare-and-set on status draft), never on a sent contract, and skips without a database', async () => {
  const writes = [];
  const saved = { ...pdf._deps };
  pdf._deps.dbReady = () => true;
  pdf._deps.now = () => new Date('2026-12-14T15:00:00Z');
  pdf._deps.AlarmContract = () => ({
    updateOne: async (filter, update) => {
      writes.push({ filter, update });
      return { matchedCount: 1, modifiedCount: 1 };
    },
  });
  try {
    let seen = null;
    let info = null;
    const buf = await pdf.renderAgreementForContract(
      { ...contract(two), status: 'draft' },
      {
        setting: SETTING,
        logo: null,
        onPriceTable: (rows, i) => {
          seen = rows;
          info = i;
        },
      }
    );
    assert.strictEqual(buf.subarray(0, 4).toString(), '%PDF');
    assert.strictEqual(writes.length, 1);
    assert.deepStrictEqual(writes[0].filter, { _id: '6560a0000000000000000001', status: 'draft' });
    assert.deepStrictEqual(writes[0].update.$set.priceTable.map((r) => [r.package, r.unitCents, r.totalCents]), [['basic', 2499, 2824], ['smart', 3299, 3728]]);
    assert.strictEqual(writes[0].update.$set.priceTableAt.toISOString(), '2026-12-14T15:00:00.000Z');
    assert.deepStrictEqual(seen, writes[0].update.$set.priceTable);
    assert.deepStrictEqual(info, { fresh: true, frozen: true });
    // sent: no write, the frozen table is what prints
    writes.length = 0;
    let rows = null;
    await pdf.renderAgreementForContract(
      { ...contract(two), status: 'sent', envelope: { status: 'sent' }, priceTable: FROZEN_LOW },
      {
        setting: SETTING,
        logo: null,
        onPriceTable: (r, i) => {
          rows = r;
          info = i;
        },
      }
    );
    assert.strictEqual(writes.length, 0);
    assert.deepStrictEqual(rows.map((r) => r.unitCents), [2199, 2999]);
    assert.deepStrictEqual(info, { fresh: false, frozen: false });
    // freeze:false for callers that store the rows themselves
    await pdf.renderAgreementForContract({ ...contract(two), status: 'draft' }, { setting: SETTING, freeze: false, logo: null, onPriceTable: (r, i) => (info = i) });
    assert.strictEqual(writes.length, 0);
    assert.deepStrictEqual(info, { fresh: true, frozen: false });
    // no database: no write, still a PDF
    pdf._deps.dbReady = () => false;
    assert.strictEqual((await pdf.renderAgreementForContract({ ...contract(two), status: 'draft' }, { setting: SETTING, logo: null })).subarray(0, 4).toString(), '%PDF');
    assert.strictEqual(writes.length, 0);
    // a failing write is a warning, never a failed render
    pdf._deps.dbReady = () => true;
    pdf._deps.AlarmContract = () => ({
      updateOne: async () => {
        throw new Error('db down');
      },
    });
    const warned = await quiet(async () => {
      assert.strictEqual((await pdf.renderAgreementForContract({ ...contract(two), status: 'draft' }, { setting: SETTING, logo: null })).subarray(0, 4).toString(), '%PDF');
    });
    assert.match(warned, /freeze the agreement price table/);
    assert.strictEqual(await pdf.freezePriceTable('x', []), false, 'nothing to freeze');
  } finally {
    Object.assign(pdf._deps, saved);
  }
});

module.exports = done();
