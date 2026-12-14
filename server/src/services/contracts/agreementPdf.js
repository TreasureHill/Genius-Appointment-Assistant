// The alarm monitoring agreement PDF (pdfkit, US Letter, Helvetica). No
// DocuSign template: DocuSign places its tabs on the anchor strings we draw.
//
// Owner: DocuSign track (tests: contractPdf.test.js); v2 text templating:
// S2a.
//
// Content: title + contract number + terms version + brand line; property
// box (Project / Model / Lot / Address / Closing); purchasers
// (templateRender.joinNames); the text sections (equipment wording verbatim
// from the addendum, $980 "included in your APS addendum", not billed); the
// two package lines each with its radio anchor at the left and
// pricing.describeQuote(); the numbered billing terms; one signature block
// per signer with \gsigN\ \gnamN\ \gdatN\. Anchors: white, 6pt Helvetica,
// one text() call, lineBreak:false, and only for signers that exist.
//
// v2: the title, the text sections and the terms come from the 'agreement'
// DocumentTemplate (templates.getTemplate → agreementTextFromTemplate) with
// the constants below as the fallback when the template is missing, disabled
// or broken. The property box, package lines (anchors), signature blocks and
// footer are fixed — a template cannot move or remove a DocuSign anchor.
//
// PRICE TABLE INVARIANT: the package lines (and the prices quoted in the text)
// are printed from ONE table of rows — buildPriceTable(). Rendering for a
// DRAFT builds it from today's configured prices and FREEZES it on the
// contract (AlarmContract.priceTable / priceTableAt, CAS on status 'draft':
// the latest draft render wins, a sent or signed contract never changes it).
// Every later render of that contract — the stored unsigned copy aside — reads
// the frozen table, and envelopeSync's completion takes the pricing snapshot
// from the row of the chosen package. So the document the homeowner signed,
// the snapshot behind every receipt / portal page and the Stripe charge
// (billing.buildCheckoutSessionParams) always quote the same number, even when
// Settings prices moved between send and signature.

const PDFDocument = require('pdfkit');
const env = require('../../config/env');
const { ANCHORS, buildSigners } = require('./signers');
const { allQuotes, fmtCad, formatTaxRate, getCurrency } = require('./pricing');
const { joinNames } = require('../templateRender');

// Lazy model / clock access so the renderer stays usable (and testable) with
// no database; the DocuSign-track tests swap these.
const deps = {
  dbReady: () => {
    const mongoose = require('mongoose');
    return Boolean(mongoose.connection && mongoose.connection.readyState === 1);
  },
  AlarmContract: () => require('../../models/AlarmContract'),
  now: () => new Date(),
};

const toInt = (v) => (Number.isInteger(Number(v)) ? Number(v) : null);

/**
 * The price table printed on an agreement (pure): one row per quote, in
 * display order, with the tax worked out per row the way Stripe rounds it.
 * Default input = today's enabled packages (pricing.allQuotes()).
 * @param {Array<ReturnType<import('./pricing').quote>>} [quotes]
 * @returns {Array<{package: string, label: string, desc: string, unitCents: number, taxBps: number,
 *   taxCents: number, totalCents: number, taxLabel: string, currency: string}>}
 */
function buildPriceTable(quotes) {
  let list = quotes;
  if (!Array.isArray(list)) {
    try {
      list = allQuotes();
    } catch (err) {
      console.warn('[contracts] package list unavailable for the price table:', err.message);
      list = [];
    }
  }
  return list
    .filter((q) => q && typeof q === 'object' && (q.package || q.key) && toInt(q.unitCents) != null)
    .map((q) => {
      const unitCents = toInt(q.unitCents);
      const taxBps = toInt(q.taxBps) == null ? 1300 : toInt(q.taxBps);
      const taxCents = toInt(q.taxCents) == null ? Math.round((unitCents * taxBps) / 10000) : toInt(q.taxCents);
      return {
        package: String(q.package || q.key),
        label: String(q.label || q.package || q.key).trim(),
        desc: String(q.desc || '').trim(),
        unitCents,
        taxBps,
        taxCents,
        totalCents: toInt(q.totalCents) == null ? unitCents + taxCents : toInt(q.totalCents),
        taxLabel: String(q.taxLabel || 'HST').trim(),
        currency: String(q.currency || getCurrency() || 'cad').toLowerCase(),
      };
    });
}

/** "Smart Monitoring – $32.99/month + 13% HST ($4.29) = $37.28/month" for one table row (pure). */
function describeRow(row) {
  return `${row.label} – ${fmtCad(row.unitCents)}/month + ${formatTaxRate(row.taxBps)} ${row.taxLabel} (${fmtCad(row.taxCents)}) = ${fmtCad(
    row.totalCents
  )}/month`;
}

/**
 * The contract's frozen table (pure): a copy of AlarmContract.priceTable
 * when it holds at least one usable row, else null (legacy contract, or a
 * draft that was never rendered).
 */
function storedPriceTable(contract) {
  const c = contract && typeof contract.toObject === 'function' ? contract.toObject() : contract;
  const rows = c && Array.isArray(c.priceTable) ? buildPriceTable(c.priceTable.map((r) => (r && typeof r.toObject === 'function' ? r.toObject() : r))) : [];
  return rows.length ? rows : null;
}

// A draft (never sent, never signed) prints — and freezes — today's prices;
// anything else prints the table it was sent with.
function isDraft(contract) {
  const c = contract || {};
  if (c.status) return c.status === 'draft';
  return !(c.envelope && c.envelope.status);
}

/**
 * Which table a render of `contract` must use (pure): an explicit
 * opts.priceTable; else today's prices for a draft; else the frozen table;
 * else today's prices (legacy). `fresh` says whether it is a new table (one a
 * draft render should freeze).
 * @returns {{rows: Array<object>, fresh: boolean}}
 */
function priceTableFor(contract, opts = {}) {
  if (Array.isArray(opts.priceTable)) return { rows: buildPriceTable(opts.priceTable), fresh: false };
  if (isDraft(contract)) return { rows: buildPriceTable(), fresh: true };
  const stored = storedPriceTable(contract);
  if (stored) return { rows: stored, fresh: false };
  return { rows: buildPriceTable(), fresh: false };
}

/**
 * Freeze a table on a DRAFT contract (compare-and-set on status 'draft', so a
 * late preview can never rewrite what a sent or signed agreement printed).
 * Skipped without a database; never throws.
 * @returns {Promise<boolean>} true when the table was written
 */
async function freezePriceTable(contractId, rows, { now } = {}) {
  if (!contractId || !Array.isArray(rows) || !rows.length) return false;
  if (!deps.dbReady()) return false;
  try {
    const r = await deps.AlarmContract().updateOne(
      { _id: contractId, status: 'draft' },
      { $set: { priceTable: rows, priceTableAt: now || deps.now() } }
    );
    return Boolean(r && (r.modifiedCount || r.matchedCount));
  } catch (err) {
    console.warn('[contracts] could not freeze the agreement price table', String(contractId), err.message);
    return false;
  }
}

/**
 * Make the template context quote the SAME table the package lines print
 * (pure; returns a shallow copy). templates.buildContext fills `packages` and
 * `pricing.packagesLine` from today's catalog; for a sent contract rendered
 * again, or a draft rendered right after a price edit, that could differ from
 * the frozen rows.
 */
function applyPriceTableToContext(ctx, rows) {
  if (!ctx || typeof ctx !== 'object' || !Array.isArray(rows) || !rows.length) return ctx;
  const packages = rows.map((r) => ({
    key: r.package,
    label: r.label,
    desc: r.desc,
    unit: fmtCad(r.unitCents),
    tax: fmtCad(r.taxCents),
    total: fmtCad(r.totalCents),
    unitCents: String(r.unitCents),
    taxCents: String(r.taxCents),
    totalCents: String(r.totalCents),
    line: describeRow(r),
  }));
  const pricing = { ...(ctx.pricing || {}) };
  pricing.packagesLine = joinOr(packages.map((p) => `${p.unit}/month for ${p.label}`));
  pricing.taxLabel = rows[0].taxLabel;
  pricing.taxRate = formatTaxRate(rows[0].taxBps);
  return { ...ctx, packages, pricing };
}

// Placeholder billing terms — Treasure Hill legal must approve before go-live.
// Bump Setting.alarm.termsVersion whenever this changes. Built-in fallback
// only (the 'agreement' template is what normally prints); builtinTerms(ctx)
// swaps the tax and company wording for the configured values.
const TERMS = [
  'PLACEHOLDER — pending legal review.',
  'Monitoring is month-to-month. Your first monthly charge is made when you set up payment after signing, then on the same day each month.',
  'Prices are shown before 13% HST, which is added to each charge.',
  'Your card is kept on file with our payment processor (Stripe). Failed payments are retried automatically.',
  'We email a reminder before each charge and a receipt after it, unless you turn these off.',
  'Monitoring may be cancelled by written notice to Genius Smart Home.',
];

// TERMS with the configured tax rate / label and legal name (pure).
function builtinTerms(ctx) {
  const terms = TERMS.slice();
  const p = (ctx && ctx.pricing) || {};
  const b = (ctx && ctx.brand) || {};
  if (p.taxRate && p.taxLabel) terms[2] = `Prices are shown before ${p.taxRate} ${p.taxLabel}, which is added to each charge.`;
  if (b.legalName) terms[5] = `Monitoring may be cancelled by written notice to ${String(b.legalName).replace(/\.$/, '')}.`;
  return terms;
}

// Word for word from the "Security / ALARMMON" line of the Treasure Hill
// Sales Contract Addendum (the equipment part), so the purchaser recognises
// what they already bought. The package choice and the monthly prices are
// NOT hard-coded: packageChoiceText() prints the CONFIGURED packages
// (Settings → Packages & pricing), the same way the default template's
// {{packages}} / {{pricing.packagesLine}} do, so a price change never leaves
// a stale number in the agreement. The one-time price is NOT billed here (see
// EQUIPMENT_PRICE_NOTE).
const EQUIPMENT_TEXT =
  'Alarm System - Includes 1 keypad (standard or smart touchscreen), alarm control panel, 3 door contacts, and 2 interior motion sensors. System includes professional rough-in, installation, and training.';
const EQUIPMENT_PRICE_NOTE =
  'The one-time alarm system price ($980.00) is included in your Agreement of Purchase and Sale addendum and is not billed under this agreement. This agreement covers the monthly monitoring only.';

// "A or B", "A, B or C".
const joinOr = (items) => (items.length <= 1 ? items[0] || '' : `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}`);

/**
 * "Choose between Basic Monitoring (…) or Smart Monitoring (…). Monitoring is
 * billed monthly under this agreement at $24.99/month for Basic Monitoring or
 * $32.99/month for Smart Monitoring, plus HST." from the configured packages
 * (pure given the quotes; '' when there are none).
 * @param {Array<ReturnType<import('./pricing').quote>>} [quotes] default pricing.allQuotes()
 * @param {string} [taxLabel] default the quotes' tax label
 */
function packageChoiceText(quotes, taxLabel) {
  // Quotes or frozen table rows (same fields); default = today's prices.
  const list = (Array.isArray(quotes) ? quotes : buildPriceTable()).filter(Boolean);
  if (!list.length) return '';
  const choice = joinOr(list.map((q) => `${q.label}${q.desc ? ` (${q.desc})` : ''}`));
  const prices = joinOr(list.map((q) => `${fmtCad(q.unitCents)}/month for ${q.label}`));
  const tax = String(taxLabel || list[0].taxLabel || 'HST').trim();
  return `Choose between ${choice}. Monitoring is billed monthly under this agreement at ${prices}, plus ${tax}.`;
}

const TITLE = 'Genius Smart Home — Alarm Monitoring Agreement';
const BRAND_LINE = 'Genius Smart Home, a Treasure Hill company';
const TAX_LINE = 'HST is 13% and is added to each monthly charge.';
const MARGIN = 54;
const INK = '#111111';
const MUTED = '#555555';
const RULE = '#BBBBBB';
// Heading + three 34pt lines; a block is never split across pages.
const SIGNATURE_BLOCK_HEIGHT = 150;

/**
 * The agreement wording from a template (pure apart from Handlebars):
 *   "# Title"        → title (first one wins)
 *   "## Heading"     → starts a text section (heading + paragraphs)
 *   plain lines      → paragraphs of the current section (adjacent lines join;
 *                      before any "##" they are intro paragraphs under the title)
 *   "> text"         → small muted note paragraph
 *   "1. text"        → numbered billing term (the "##" heading above the first
 *                      term becomes termsHeading)
 *   [[tags]], "---"  → ignored (position markers for the fixed parts)
 * @param {{body?: string}} template
 * @param {object} ctx  templates.buildContext output
 * @returns {{title: string, intro: Array<{text, muted}>, sections: Array<{heading, paragraphs: Array<{text, muted}>}>,
 *   paragraphs: string[], terms: string[], termsHeading: string}}
 * @throws contractError('template_invalid') when the body does not compile
 */
function agreementTextFromTemplate(template, ctx) {
  const out = { title: '', intro: [], sections: [], paragraphs: [], terms: [], termsHeading: '' };
  const body = template && template.body;
  if (!body) return out;
  const text = require('./templates').renderText(body, ctx || {});
  let section = null;
  let para = [];
  const target = () => (section ? section.paragraphs : out.intro);
  const flush = () => {
    if (!para.length) return;
    const t = para.join(' ').replace(/\s+/g, ' ').trim();
    para = [];
    if (t) target().push({ text: t, muted: false });
  };
  for (const raw of String(text).replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!line) {
      flush();
      continue;
    }
    let m;
    if ((m = /^##\s+(.+)$/.exec(line))) {
      flush();
      section = { heading: m[1].trim(), paragraphs: [] };
      out.sections.push(section);
      continue;
    }
    if ((m = /^#\s+(.+)$/.exec(line))) {
      flush();
      if (!out.title) out.title = m[1].trim();
      continue;
    }
    if (/^\[\[.+\]\]$/.test(line) || /^-{3,}$/.test(line)) {
      flush();
      continue;
    }
    if ((m = /^\d{1,3}[.)]\s+(.+)$/.exec(line))) {
      flush();
      out.terms.push(m[1].trim());
      if (section && !out.termsHeading) out.termsHeading = section.heading;
      continue;
    }
    if ((m = /^>\s?(.*)$/.exec(line))) {
      flush();
      const t = m[1].trim();
      if (t) target().push({ text: t, muted: true });
      continue;
    }
    para.push(line);
  }
  flush();
  out.sections = out.sections.filter((sec) => sec.paragraphs.length);
  out.paragraphs = out.sections.flatMap((sec) => sec.paragraphs.map((p) => p.text));
  return out;
}

// Built-in fallback wording: the addendum sentence, the package choice and
// prices from the table being printed, then the muted one-time-price note.
const DEFAULT_SECTIONS = (ctx, rows) => [
  {
    heading: 'Alarm system',
    paragraphs: [
      { text: `${EQUIPMENT_TEXT} ${packageChoiceText(rows, ctx && ctx.pricing && ctx.pricing.taxLabel)}`.trim(), muted: false },
      { text: EQUIPMENT_PRICE_NOTE, muted: true },
    ],
  },
];

function brandLineFor(brand) {
  if (!brand || !brand.legalName) return BRAND_LINE;
  return [brand.legalName + (brand.address ? `, ${brand.address}` : ''), brand.phone, brand.email].filter(Boolean).join('  ·  ');
}

/**
 * Plain data for the PDF (pure).
 * @param {object} contract  AlarmContract (doc or lean)
 * @param {{termsVersion?: string, signers?: import('./signers').SignerSpec[], template?: {body?: string}|null,
 *   ctx?: object, generatedAt?: Date, priceTable?: Array<object>}} [opts]
 *        signers default to buildSigners(contract.purchasers, {mode: contract.signingMode});
 *        template + ctx (templates.buildContext) supply the wording — without
 *        them (or when the template is broken) the constants are used;
 *        priceTable = the rows to print (default priceTableFor(contract):
 *        today's prices for a draft, the frozen table otherwise)
 * @returns {{number, termsVersion, property:{projectName,model,lotNumber,address,closingDate},
 *   purchaserNames: string, purchasers: Array<{name,email}>, packages: Array<object>  (price-table rows + `line`),
 *   priceTable: Array<object>, signers: import('./signers').SignerSpec[], title: string, brandLine: string, taxLine: string,
 *   intro: Array<{text, muted}>, sections: Array<{heading, paragraphs}>, terms: string[], termsHeading: string, generatedAt: Date}}
 * @throws no_signer_email (via buildSigners) when no purchaser can sign
 */
function agreementData(contract, opts = {}) {
  const c = contract || {};
  const rows = priceTableFor(c, opts).rows;
  const ctx = applyPriceTableToContext(opts.ctx || {}, rows);
  let text = null;
  if (opts.template && opts.template.body) {
    try {
      text = agreementTextFromTemplate(opts.template, ctx);
    } catch (err) {
      console.warn('[contracts] agreement template unusable, using the built-in wording:', err.message);
    }
  }
  const taxLine = ctx.pricing && ctx.pricing.taxLabel && ctx.pricing.taxRate ? `${ctx.pricing.taxLabel} is ${ctx.pricing.taxRate} and is added to each monthly charge.` : TAX_LINE;
  const signers =
    opts.signers ||
    buildSigners(c.purchasers || [], {
      mode: c.signingMode === 'in_person' ? 'in_person' : 'remote',
      contractId: c._id ? String(c._id) : '',
    });
  const prop = c.property || {};
  const purchasers = (c.purchasers || [])
    .filter((p) => p && (p.name || p.email))
    .map((p) => ({ name: String(p.name || '').trim(), email: String(p.email || '').trim().toLowerCase() }));
  return {
    number: c.number || '',
    termsVersion: opts.termsVersion || c.termsVersion || '',
    property: {
      projectName: prop.projectName || '',
      model: prop.model || '',
      lotNumber: prop.lotNumber || '',
      address: prop.address || '',
      closingDate: prop.closingDate ? new Date(prop.closingDate) : null,
    },
    purchaserNames: joinNames(purchasers.map((p) => p.name || p.email)),
    purchasers,
    packages: rows.map((r) => ({ ...r, line: describeRow(r) })),
    priceTable: rows,
    signers,
    title: (text && text.title) || TITLE,
    brandLine: brandLineFor(ctx.brand),
    taxLine,
    intro: text ? text.intro : [],
    sections: text && text.sections.length ? text.sections : DEFAULT_SECTIONS(ctx, rows),
    terms: text && text.terms.length ? text.terms : builtinTerms(ctx),
    termsHeading: (text && text.termsHeading) || 'Billing terms',
    terms_source: text && text.terms.length ? 'template' : 'builtin',
    hstNumber: (env.hst && env.hst.registrationNumber) || '',
    generatedAt: opts.generatedAt || new Date(),
  };
}

// Closing dates are date-only values stored at 12:00 UTC; print them in UTC
// so the day never shifts.
function fmtDate(d) {
  if (!d) return '';
  const date = new Date(d);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-CA', { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' });
}

// Hidden anchor for a DocuSign tab: white 6pt Helvetica in ONE text() call
// with lineBreak:false, so the string is never split or wrapped (DocuSign
// searches the text layer). Leaves the cursor and fill colour as they were.
function drawAnchor(doc, anchor, x, y) {
  const { x: cx, y: cy } = doc;
  doc.font('Helvetica').fontSize(6).fillColor('#FFFFFF').text(anchor, x, y, { lineBreak: false });
  doc.fillColor(INK);
  doc.x = cx;
  doc.y = cy;
}

function contentWidth(doc) {
  return doc.page.width - doc.page.margins.left - doc.page.margins.right;
}

function ensureSpace(doc, height) {
  if (doc.y + height > doc.page.height - doc.page.margins.bottom) doc.addPage();
}

function heading(doc, text) {
  ensureSpace(doc, 40);
  doc.moveDown(0.8);
  doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text(text, MARGIN, doc.y);
  doc.moveDown(0.3);
}

function para(doc, text, opts = {}) {
  doc
    .font(opts.bold ? 'Helvetica-Bold' : 'Helvetica')
    .fontSize(opts.size || 9.5)
    .fillColor(opts.color || INK)
    .text(text, opts.x || MARGIN, doc.y, { width: opts.width || contentWidth(doc), align: 'left' });
}

function propertyBox(doc, property) {
  const rows = [
    ['Project', property.projectName],
    ['Model', property.model],
    ['Lot', property.lotNumber],
    ['Address', property.address],
    ['Closing date', fmtDate(property.closingDate)],
  ];
  const top = doc.y;
  const w = contentWidth(doc);
  const labelW = 90;
  let y = top + 8;
  for (const [label, value] of rows) {
    doc.font('Helvetica-Bold').fontSize(9).fillColor(MUTED).text(label, MARGIN + 10, y, { width: labelW });
    doc
      .font('Helvetica')
      .fontSize(9.5)
      .fillColor(INK)
      .text(value || '—', MARGIN + 10 + labelW, y, { width: w - labelW - 20 });
    y = Math.max(doc.y, y + 12) + 4;
  }
  doc.lineWidth(0.75).strokeColor(RULE).rect(MARGIN, top, w, y - top + 4).stroke();
  doc.x = MARGIN;
  doc.y = y + 10;
}

// One package line: the radio anchor sits in the left gutter where DocuSign
// draws the radio button, the price text to its right.
function packageLine(doc, q, anchor) {
  ensureSpace(doc, 40);
  const y = doc.y;
  drawAnchor(doc, anchor, MARGIN + 4, y + 1);
  doc
    .font('Helvetica-Bold')
    .fontSize(10)
    .fillColor(INK)
    .text(q.line, MARGIN + 26, y, { width: contentWidth(doc) - 26 });
  doc.font('Helvetica').fontSize(9).fillColor(MUTED).text(q.desc, MARGIN + 26, doc.y + 1, { width: contentWidth(doc) - 26 });
  doc.fillColor(INK);
  doc.y += 8;
}

// Signature block for signer n: signature line, printed-name line, date line.
// Anchors sit just above the left end of each line.
function signatureBlock(doc, signer) {
  ensureSpace(doc, SIGNATURE_BLOCK_HEIGHT);
  const top = doc.y + 6;
  const w = contentWidth(doc);
  doc
    .font('Helvetica-Bold')
    .fontSize(10)
    .fillColor(INK)
    .text(`Purchaser ${signer.n}: ${signer.name}`, MARGIN, top, { width: w });
  const fields = [
    ['Signature', signer.anchors.signHere, 300],
    ['Printed name', signer.anchors.fullName, 300],
    ['Date', signer.anchors.dateSigned, 180],
  ];
  let y = top + 34;
  for (const [label, anchor, len] of fields) {
    drawAnchor(doc, anchor, MARGIN + 80, y - 10);
    doc.lineWidth(0.75).strokeColor(INK).moveTo(MARGIN + 78, y).lineTo(MARGIN + 78 + len, y).stroke();
    doc.font('Helvetica').fontSize(8.5).fillColor(MUTED).text(label, MARGIN, y - 9, { width: 75, lineBreak: false });
    y += 34;
  }
  doc.fillColor(INK);
  doc.x = MARGIN;
  doc.y = y;
}

/**
 * Render the PDF.
 * @param {ReturnType<typeof agreementData>} data
 * @param {{compress?: boolean}} [opts] compress:false keeps text streams readable (tests grep anchors)
 * @returns {Promise<Buffer>} starts with "%PDF"
 */
function buildAgreementPdf(data, { compress = true } = {}) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'LETTER',
      margin: MARGIN,
      compress,
      bufferPages: true,
      info: { Title: data.title || TITLE, Author: (data.brandLine || BRAND_LINE).split(/[,·]/)[0].trim(), Subject: data.number || '' },
    });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    try {
      // ---- Title -------------------------------------------------------------
      doc.font('Helvetica-Bold').fontSize(16).fillColor(INK).text(data.title || TITLE, MARGIN, MARGIN, { width: contentWidth(doc) });
      doc.moveDown(0.2);
      const meta = [
        data.number ? `Agreement no. ${data.number}` : 'Draft agreement',
        data.termsVersion ? `Terms version ${data.termsVersion}` : '',
        `Prepared ${fmtDate(data.generatedAt)}`,
      ].filter(Boolean);
      para(doc, meta.join('   ·   '), { size: 9, color: MUTED });
      para(doc, data.brandLine || BRAND_LINE, { size: 9, color: MUTED });
      doc.moveDown(0.6);
      for (const p of data.intro || []) {
        para(doc, p.text, p.muted ? { size: 9, color: MUTED } : {});
        doc.moveDown(0.4);
      }

      // ---- Property -----------------------------------------------------------
      heading(doc, 'Property');
      propertyBox(doc, data.property || {});

      // ---- Purchasers ---------------------------------------------------------
      heading(doc, 'Purchasers');
      for (const p of data.purchasers || []) {
        para(doc, p.email ? `${p.name || p.email}  (${p.email})` : p.name);
      }
      if (!(data.purchasers || []).length) para(doc, '—');

      // ---- Text sections (equipment wording …) --------------------------------
      for (const section of data.sections || DEFAULT_SECTIONS(null, data.priceTable)) {
        heading(doc, section.heading);
        for (const p of section.paragraphs || []) {
          ensureSpace(doc, 30);
          para(doc, p.text, p.muted ? { size: 9, color: MUTED } : {});
          doc.moveDown(0.4);
        }
      }

      // ---- Package choice -----------------------------------------------------
      heading(doc, 'Choose your monitoring package');
      const primary = (data.signers || [])[0];
      para(
        doc,
        `${primary ? `${primary.name} (Purchaser 1)` : 'Purchaser 1'} selects one package when signing. ${data.taxLine || TAX_LINE}`,
        { size: 9, color: MUTED }
      );
      doc.moveDown(0.5);
      const anchorFor = { basic: ANCHORS.packageBasic, smart: ANCHORS.packageSmart };
      for (const q of data.packages || []) packageLine(doc, q, anchorFor[q.package]);

      // ---- Billing terms ------------------------------------------------------
      heading(doc, data.termsHeading || 'Billing terms');
      (data.terms || []).forEach((line, i) => {
        ensureSpace(doc, 24);
        para(doc, `${i + 1}.  ${line}`);
        doc.moveDown(0.25);
      });
      if (data.hstNumber) para(doc, `HST registration no. ${data.hstNumber}`, { size: 9, color: MUTED });

      // ---- Signatures ---------------------------------------------------------
      // Keep the heading with the first signature block.
      ensureSpace(doc, 60 + SIGNATURE_BLOCK_HEIGHT);
      heading(doc, 'Signatures');
      para(doc, 'By signing, each purchaser agrees to this agreement and the package selected above.', {
        size: 9,
        color: MUTED,
      });
      for (const s of data.signers || []) signatureBlock(doc, s);

      // ---- Footer on every page ----------------------------------------------
      const range = doc.bufferedPageRange();
      for (let i = range.start; i < range.start + range.count; i += 1) {
        doc.switchToPage(i);
        // Writing inside the bottom margin would make pdfkit add a page.
        const bottom = doc.page.margins.bottom;
        doc.page.margins.bottom = 0;
        doc
          .font('Helvetica')
          .fontSize(8)
          .fillColor(MUTED)
          .text(
            `${data.number || 'Draft'}  ·  Page ${i - range.start + 1} of ${range.count}`,
            MARGIN,
            doc.page.height - 36,
            { width: contentWidth(doc), align: 'center', lineBreak: false }
          );
        doc.page.margins.bottom = bottom;
      }
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

// Lazy requires keep this module (and its tests) free of Mongo; nothing here
// touches the database unless it is connected.
function dbReady() {
  const mongoose = require('mongoose');
  return Boolean(mongoose.connection && mongoose.connection.readyState === 1);
}

async function loadSetting() {
  if (!dbReady()) return null;
  try {
    const s = await require('../../models/Setting').getSingleton();
    return s && typeof s.toObject === 'function' ? s.toObject() : s;
  } catch (err) {
    console.warn('[contracts] settings unavailable for the agreement PDF:', err.message);
    return null;
  }
}

// The 'agreement' template (stored or default); null when disabled or the
// template store fails → the built-in wording.
async function loadAgreementTemplate() {
  try {
    const t = await require('./templates').getTemplate('agreement');
    return t && t.enabled ? t : null;
  } catch (err) {
    console.warn('[contracts] agreement template unavailable, using the built-in wording:', err.message);
    return null;
  }
}

/**
 * Convenience: agreementData(contract, {termsVersion: contract.termsVersion ||
 * Setting.alarm.termsVersion, template: the 'agreement' template, ctx,
 * priceTable}) → buildAgreementPdf. Used by the preview route and
 * envelopeSync.sendContract.
 *
 * Price table (see the header): a DRAFT prints today's prices and freezes
 * them on the contract (freezePriceTable, skipped with freeze:false or without
 * a database); any other contract prints its frozen table. The rows used are
 * also returned through opts.onPriceTable(rows) for callers that store them
 * elsewhere.
 * @param {object} contract
 * @param {{signers?: import('./signers').SignerSpec[], termsVersion?: string, setting?: object,
 *   template?: object|null, priceTable?: Array<object>, freeze?: boolean, onPriceTable?: (rows: Array<object>) => void}} [opts]
 *   template:null forces the built-in wording
 * @returns {Promise<Buffer>}
 */
async function renderAgreementForContract(contract, opts = {}) {
  const c = contract && typeof contract.toObject === 'function' ? contract.toObject() : contract || {};
  let termsVersion = opts.termsVersion || c.termsVersion || '';
  let setting = opts.setting || null;
  if (!setting && !termsVersion) setting = await loadSetting();
  if (!termsVersion) termsVersion = (setting && setting.alarm && setting.alarm.termsVersion) || '';
  if (!setting) setting = (await loadSetting()) || {};
  const template = opts.template === undefined ? await loadAgreementTemplate() : opts.template;
  let ctx = null;
  try {
    ctx = require('./templates').buildContext({ contract: c, setting });
  } catch (err) {
    console.warn('[contracts] agreement context failed, using the built-in wording:', err.message);
  }
  const table = priceTableFor(c, opts);
  if (table.fresh && opts.freeze !== false && c._id) await freezePriceTable(c._id, table.rows);
  if (typeof opts.onPriceTable === 'function') opts.onPriceTable(table.rows);
  return buildAgreementPdf(agreementData(c, { termsVersion, signers: opts.signers, template, ctx, priceTable: table.rows }));
}

module.exports = {
  ANCHORS,
  TERMS,
  TITLE,
  EQUIPMENT_TEXT,
  EQUIPMENT_PRICE_NOTE,
  packageChoiceText,
  builtinTerms,
  agreementTextFromTemplate,
  agreementData,
  buildAgreementPdf,
  renderAgreementForContract,
  fmtDate,
  // price table (pure + the freeze write)
  buildPriceTable,
  describeRow,
  storedPriceTable,
  priceTableFor,
  applyPriceTableToContext,
  freezePriceTable,
  _deps: deps,
};
