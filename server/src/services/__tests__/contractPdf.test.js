/**
 * The generated agreement PDF (pdfkit): pure agreementData shape, and the
 * rendered file — real PDF, the addendum equipment text, both package lines
 * priced from pricing.js, the terms + version, and the DocuSign anchors
 * (white, 6pt, one text run each) present only for signers that exist.
 * Rendered with compress:false so the content streams can be read. No DB.
 */
const assert = require('assert');
const { t, group, done } = require('./contractHarness')(__filename);
const pdf = require('../contracts/agreementPdf');
const { ANCHORS } = require('../contracts/signers');

const contract = (purchasers) => ({
  _id: '6560a0000000000000000001',
  number: 'GA-2026-00006',
  signingMode: 'remote',
  termsVersion: '',
  property: {
    projectName: 'SERENO BUILDING CORP',
    model: 'A3END A',
    lotNumber: '0006',
    address: '12 Example Street, Vaughan ON',
    closingDate: new Date('2026-11-14T12:00:00Z'),
  },
  purchasers,
});
const two = [
  { role: 'buyer', name: 'Esmat Shafiee', email: 'home@example.com', signs: true },
  { role: 'coBuyer', name: 'Orang Cheshmehkhezr', email: 'home@example.com', signs: true },
];

// Read every text run out of an uncompressed pdfkit file: the hex strings of
// each TJ, decoded (WinAnsi = latin1 plus the dashes we print), with the fill
// colour and font size in force when it was drawn.
const WIN_ANSI = { '\x96': '–', '\x97': '—' };
const decode = (hex) => Buffer.from(hex, 'hex').toString('latin1').replace(/[\x96\x97]/g, (c) => WIN_ANSI[c]);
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
const allText = (runs) => runs.map((r) => r.text).join(' ').replace(/\s+/g, ' ');

group('agreementData (pure)');

t('shape: number, property, names, both packages, signers, terms', () => {
  const d = pdf.agreementData(contract(two), { termsVersion: '2026-11', generatedAt: new Date('2026-11-01T12:00:00Z') });
  assert.strictEqual(d.number, 'GA-2026-00006');
  assert.strictEqual(d.termsVersion, '2026-11');
  assert.strictEqual(d.property.model, 'A3END A');
  assert.strictEqual(d.purchaserNames, 'Esmat Shafiee and Orang Cheshmehkhezr');
  assert.deepStrictEqual(d.packages.map((p) => [p.package, p.unitCents, p.taxCents, p.totalCents]), [
    ['basic', 2499, 325, 2824],
    ['smart', 3299, 429, 3728],
  ]);
  assert.strictEqual(d.signers.length, 2);
  assert.deepStrictEqual(d.terms, pdf.TERMS);
  assert.ok(d.generatedAt instanceof Date);
});

t('signers can be passed in; default build throws no_signer_email when nobody can sign', () => {
  const d = pdf.agreementData(contract(two), { signers: [] });
  assert.deepStrictEqual(d.signers, []);
  assert.throws(() => pdf.agreementData(contract([{ name: 'No Email', email: '' }])), (e) => e.code === 'no_signer_email');
});

t('closing dates print in UTC (no day shift)', () => {
  assert.strictEqual(pdf.fmtDate(new Date('2026-11-14T12:00:00Z')), 'November 14, 2026');
  assert.strictEqual(pdf.fmtDate(null), '');
});

group('buildAgreementPdf');

let twoBuf;
let twoRuns;
t('renders a real PDF (compressed and not)', async () => {
  const data = pdf.agreementData(contract(two), { termsVersion: '2026-11' });
  const zipped = await pdf.buildAgreementPdf(data);
  assert.strictEqual(zipped.subarray(0, 4).toString(), '%PDF');
  twoBuf = await pdf.buildAgreementPdf(data, { compress: false });
  assert.strictEqual(twoBuf.subarray(0, 4).toString(), '%PDF');
  assert.ok(twoBuf.toString('latin1').trimEnd().endsWith('%%EOF'));
  twoRuns = textRuns(twoBuf);
  assert.ok(twoRuns.length > 20);
});

t('contents: title, number, property, purchasers, equipment verbatim, $980 not billed', () => {
  const text = allText(twoRuns);
  for (const s of [
    'Alarm Monitoring Agreement',
    'GA-2026-00006',
    'Terms version 2026-11',
    'SERENO BUILDING CORP',
    'A3END A',
    '0006',
    '12 Example Street, Vaughan ON',
    'November 14, 2026',
    'Esmat Shafiee',
    'Orang Cheshmehkhezr',
    '$980.00',
  ]) {
    assert.ok(text.includes(s), `missing "${s}"`);
  }
  // pdfkit wraps lines, so compare word streams.
  const words = (s) => s.replace(/\s+/g, ' ').trim();
  assert.ok(words(text).includes(words(pdf.EQUIPMENT_TEXT)), 'equipment text not verbatim');
  // the package choice and prices in the wording come from pricing.js, not a constant
  assert.ok(words(text).includes('Choose between Basic Monitoring (Monitoring, no app functionality) or Smart Monitoring (Monitoring + mobile app control & notifications).'), text);
  assert.ok(words(text).includes('$24.99/month for Basic Monitoring or $32.99/month for Smart Monitoring, plus HST.'));
  assert.ok(!/\$\d+\.\d\d\/month/.test(pdf.EQUIPMENT_TEXT), 'no price literal in the equipment constant');
});

t('packageChoiceText / builtinTerms follow the configured packages, tax and legal name', () => {
  const pricing = require('../contracts/pricing');
  assert.strictEqual(
    pdf.packageChoiceText(),
    'Choose between Basic Monitoring (Monitoring, no app functionality) or Smart Monitoring (Monitoring + mobile app control & notifications). Monitoring is billed monthly under this agreement at $24.99/month for Basic Monitoring or $32.99/month for Smart Monitoring, plus HST.'
  );
  assert.strictEqual(pdf.packageChoiceText([]), '');
  assert.strictEqual(pdf.packageChoiceText([{ label: 'Only', desc: '', unitCents: 1000, taxLabel: 'GST' }]), 'Choose between Only. Monitoring is billed monthly under this agreement at $10.00/month for Only, plus GST.');
  assert.deepStrictEqual(pdf.builtinTerms(null), pdf.TERMS);
  const t2 = pdf.builtinTerms({ pricing: { taxRate: '5%', taxLabel: 'GST' }, brand: { legalName: 'Acme Alarms Ltd.' } });
  assert.strictEqual(t2[2], 'Prices are shown before 5% GST, which is added to each charge.');
  assert.strictEqual(t2[5], 'Monitoring may be cancelled by written notice to Acme Alarms Ltd.');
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
    const templates = require('../contracts/templates');
    const ctx = templates.buildContext({ contract: contract(two), setting: {} });
    assert.strictEqual(ctx.pricing.packagesLine, '$19.99/month for Essential or $29.99/month for Plus');
    assert.deepStrictEqual(ctx.packages.map((p) => p.key), ['essential', 'plus'], 'disabled packages are not offered');
    const d = pdf.agreementData(contract(two), { template: require('../contracts/templateDefaults').DEFAULTS.agreement, ctx });
    assert.ok(d.sections[0].paragraphs[0].text.includes('$19.99/month for Essential or $29.99/month for Plus, plus GST.'), d.sections[0].paragraphs[0].text);
    assert.ok(!d.sections[0].paragraphs[0].text.includes('Basic Monitoring'));
    assert.deepStrictEqual(d.packages.map((q) => q.package), ['essential', 'plus']);
  } finally {
    pricing.resetToDefaults();
  }
});

t('package lines carry price + 13% HST = total from pricing.js', () => {
  const text = allText(twoRuns);
  assert.ok(text.includes('Basic Monitoring – $24.99/month + 13% HST ($3.25) = $28.24/month'));
  assert.ok(text.includes('Smart Monitoring – $32.99/month + 13% HST ($4.29) = $37.28/month'));
  assert.ok(text.includes('Basic Monitoring') && text.includes('$24.99/month') && text.includes('$3.25') && text.includes('$28.24/month'));
  assert.ok(text.includes('Smart Monitoring') && text.includes('$32.99/month') && text.includes('$4.29') && text.includes('$37.28/month'));
});

t('billing terms are printed', () => {
  const text = allText(twoRuns);
  for (const line of pdf.TERMS) {
    assert.ok(text.includes(line.slice(0, 40)), `missing term "${line.slice(0, 40)}"`);
  }
});

t('every anchor is one white 6pt run; signer anchors only for existing signers', () => {
  const expected = [ANCHORS.packageBasic, ANCHORS.packageSmart];
  for (const n of [1, 2]) expected.push(ANCHORS.signHere(n), ANCHORS.fullName(n), ANCHORS.dateSigned(n));
  for (const a of expected) {
    const run = twoRuns.find((r) => r.text === a);
    assert.ok(run, `anchor ${a} missing`);
    assert.strictEqual(run.fill, '1 1 1', `anchor ${a} is not white`);
    assert.strictEqual(run.size, 6, `anchor ${a} is not 6pt`);
  }
  for (const a of [ANCHORS.signHere(3), ANCHORS.fullName(3), ANCHORS.dateSigned(3)]) {
    assert.ok(!twoRuns.some((r) => r.text.includes(a)), `unexpected ${a}`);
  }
  // Visible text is never white.
  assert.ok(twoRuns.filter((r) => r.fill === '1 1 1').every((r) => r.text.startsWith('\\g')));
});

t('one signer → only \\gsig1\\ (non-signing and email-less purchasers get no block)', async () => {
  const buf = await pdf.buildAgreementPdf(
    pdf.agreementData(
      contract([
        { name: 'Solo Buyer', email: 'solo@example.com' },
        { name: 'Listed Only', email: 'listed@example.com', signs: false },
        { name: 'No Email', email: '' },
      ])
    ),
    { compress: false }
  );
  const runs = textRuns(buf);
  assert.ok(runs.some((r) => r.text === ANCHORS.signHere(1)));
  assert.ok(!runs.some((r) => r.text === ANCHORS.signHere(2)));
  assert.ok(allText(runs).includes('Listed Only')); // still listed as a purchaser
});

t('renderAgreementForContract uses the contract termsVersion without a DB', async () => {
  const buf = await pdf.renderAgreementForContract({ ...contract(two), termsVersion: '2027-01' });
  assert.strictEqual(buf.subarray(0, 4).toString(), '%PDF');
});

group('agreementTextFromTemplate (template-driven wording)');

const templates = require('../contracts/templates');
const { DEFAULTS } = require('../contracts/templateDefaults');
const sampleCtx = () => templates.buildContext({ contract: { ...contract(two), package: 'smart' }, setting: { alarm: { brand: { legalName: 'Acme Alarms Ltd.' }, taxLabel: 'HST', taxBps: 1300 } } });

t('parses title, sections, muted notes and numbered terms; ignores tags and page breaks', () => {
  const body = [
    '# {{brand.legalName}} — Monitoring Agreement',
    'Intro line one',
    'joins with line two.',
    '[[property]]',
    '---',
    '## Equipment',
    'Para A.',
    '',
    'Para B.',
    '> Small note about {{pricing.taxLabel}}.',
    '## Terms of billing',
    '1. First term.',
    '2) Second term.',
    '[[signatures]]',
  ].join('\n');
  const t1 = pdf.agreementTextFromTemplate({ body }, sampleCtx());
  assert.strictEqual(t1.title, 'Acme Alarms Ltd. — Monitoring Agreement');
  assert.deepStrictEqual(t1.intro, [{ text: 'Intro line one joins with line two.', muted: false }]);
  assert.deepStrictEqual(t1.sections, [
    { heading: 'Equipment', paragraphs: [{ text: 'Para A.', muted: false }, { text: 'Para B.', muted: false }, { text: 'Small note about HST.', muted: true }] },
  ]);
  assert.deepStrictEqual(t1.terms, ['First term.', 'Second term.']);
  assert.strictEqual(t1.termsHeading, 'Terms of billing');
  assert.deepStrictEqual(t1.paragraphs, ['Para A.', 'Para B.', 'Small note about HST.']);
  assert.deepStrictEqual(pdf.agreementTextFromTemplate({ body: '' }, {}), { title: '', intro: [], sections: [], paragraphs: [], terms: [], termsHeading: '' });
});

t('the default agreement template carries the brand, the equipment wording and five terms', () => {
  const t1 = pdf.agreementTextFromTemplate(DEFAULTS.agreement, sampleCtx());
  assert.strictEqual(t1.title, 'Acme Alarms Ltd. — Alarm Monitoring Agreement');
  assert.strictEqual(t1.sections.length, 1);
  assert.strictEqual(t1.sections[0].heading, 'Alarm system');
  const equipment = t1.sections[0].paragraphs[0].text;
  assert.ok(equipment.startsWith(pdf.EQUIPMENT_TEXT), 'addendum wording verbatim');
  assert.strictEqual(equipment, `${pdf.EQUIPMENT_TEXT} ${pdf.packageChoiceText()}`, 'template and built-in wording agree: configured packages and prices');
  assert.ok(equipment.includes('$24.99/month for Basic Monitoring or $32.99/month for Smart Monitoring, plus HST.'));
  assert.ok(!/24\.99|32\.99|Basic Monitoring/.test(DEFAULTS.agreement.body), 'no literal price or package name in the template source');
  assert.strictEqual(t1.sections[0].paragraphs[1].text, pdf.EQUIPMENT_PRICE_NOTE);
  assert.strictEqual(t1.sections[0].paragraphs[1].muted, true);
  assert.strictEqual(t1.terms.length, 5);
  assert.ok(!t1.terms.some((x) => /PLACEHOLDER/.test(x)));
  assert.ok(t1.terms[4].includes('Acme Alarms Ltd.'));
  assert.ok(t1.terms[1].includes('13% HST'));
});

t('a broken template throws template_invalid; agreementData then falls back to the constants', () => {
  assert.throws(() => pdf.agreementTextFromTemplate({ body: '{{#if}}' }, {}), (e) => e.code === 'template_invalid');
  const d = pdf.agreementData(contract(two), { template: { body: '{{#each' }, ctx: sampleCtx() });
  assert.strictEqual(d.title, pdf.TITLE);
  assert.deepStrictEqual(d.terms, pdf.builtinTerms(sampleCtx()), 'built-in terms with the configured tax + legal name');
  assert.ok(d.terms[5].includes('Acme Alarms Ltd.') && d.terms[2].includes('13% HST'));
  assert.ok(d.sections[0].paragraphs[0].text.startsWith(pdf.EQUIPMENT_TEXT));
  assert.ok(d.sections[0].paragraphs[0].text.includes('$32.99/month for Smart Monitoring, plus HST.'), 'built-in wording prints the configured prices');
  assert.ok(d.brandLine.startsWith('Acme Alarms Ltd.'), 'brand line still comes from the context');
  // a template that renders but fails at run time (unknown helper) also falls back
  const d2 = pdf.agreementData(contract(two), { template: { body: '# T\n{{foo bar}}' }, ctx: sampleCtx() });
  assert.strictEqual(d2.title, pdf.TITLE);
});

t('agreementData with the template uses its title and terms; the PDF keeps every anchor', async () => {
  const d = pdf.agreementData(contract(two), { termsVersion: '2026-11', template: DEFAULTS.agreement, ctx: sampleCtx() });
  assert.strictEqual(d.title, 'Acme Alarms Ltd. — Alarm Monitoring Agreement');
  assert.strictEqual(d.terms.length, 5);
  assert.strictEqual(d.termsHeading, 'Billing terms');
  const buf = await pdf.buildAgreementPdf(d, { compress: false });
  const runs = textRuns(buf);
  const text = allText(runs);
  assert.ok(text.includes('Acme Alarms Ltd.'));
  assert.ok(text.includes('written notice to Acme Alarms Ltd.'));
  assert.ok(!text.includes('PLACEHOLDER'));
  assert.ok(text.includes('$980.00'));
  for (const a of [ANCHORS.packageBasic, ANCHORS.packageSmart, ANCHORS.signHere(1), ANCHORS.signHere(2), ANCHORS.fullName(2), ANCHORS.dateSigned(2)]) {
    const run = runs.find((r) => r.text === a);
    assert.ok(run && run.fill === '1 1 1' && run.size === 6, `anchor ${a}`);
  }
});

t('renderAgreementForContract renders the default template without a DB (no Genius wording)', async () => {
  const buf = await pdf.renderAgreementForContract({ ...contract(two), termsVersion: '2027-01' }, { setting: {} });
  assert.strictEqual(buf.subarray(0, 4).toString(), '%PDF');
  const plain = await pdf.renderAgreementForContract({ ...contract(two), termsVersion: '2027-01' }, { setting: {}, template: null });
  assert.strictEqual(plain.subarray(0, 4).toString(), '%PDF');
});

module.exports = done();
