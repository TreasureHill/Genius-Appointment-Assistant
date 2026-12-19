// The alarm monitoring agreement PDF (pdfkit, US Letter, Helvetica; no extra
// dependency). No DocuSign template: DocuSign places its tabs on the anchor
// strings we draw.
//
// Owner: S3 (templates / emails / PDFs); the plan-anchor switch belongs to S2
// (planAnchor below). Tests: contractPdf.test.js, contractDocusign.test.js.
//
// Layout (design §8.4):
//  - page 1: the brand band (logo or company name, contact details), the
//    title and the details card (agreement number, date prepared, terms
//    version, property, homeowners, how it is signed), then the body
//  - the body is the 'agreement' template rendered by templates.renderText
//    (locked partials included) and parsed by parseAgreementText: '#' title,
//    '##' numbered section headings, '###' 12 pt bold headings, paragraphs,
//    '- ' bullets, '1. ' numbered lines, '> ' muted notes, 'Term :: text'
//    rows, [[box]]…[[/box]], [[statement]]…[[/statement]], '---' page break,
//    and the fixed parts [[packages]] (plan) and [[signatures]] (appended when
//    a stored template lacks them) plus [[property]] / [[purchasers]] for
//    templates written before this layout
//  - the statutory statement (direct agreements) always starts on page 2,
//    boxed and never split; contractError('statement_overflow', …, {status:
//    409}) when it cannot (page 1 too long, or the statement taller than a page)
//  - footer on every page: "Agreement GA-… · page x of y"
//
// Anchors: white, 6 pt Helvetica, one text() call, lineBreak:false. Plan
// anchors only through planAnchor(row, i); signer anchors only for signers
// that exist; the company's (ANCHORS.companySignHere / companyName /
// companyDate) only on direct agreements. A signature block is never split.
//
// PRICE TABLE INVARIANT: the plan table (and the prices quoted in the text)
// are printed from ONE table of rows — buildPriceTable(). Rendering a DRAFT
// builds it from the contract's offer priced today (offer.offerQuotes; an
// empty offer = every enabled catalog plan) and FREEZES it on the contract
// (AlarmContract.priceTable / priceTableAt, CAS on status 'draft': the latest
// draft render wins, a sent or signed contract never changes it). Every later
// render of that contract reads the frozen table, and envelopeSync's
// completion takes the pricing snapshot from the row of the chosen plan. So
// the document the homeowner signed, the snapshot behind every receipt /
// portal page and the Stripe charge always quote the same number.

const PDFDocument = require('pdfkit');
const env = require('../../config/env');
const { ANCHORS, buildSigners, signerKey } = require('./signers');
const { allQuotes, fmtCad, formatTaxRate, getCurrency } = require('./pricing');
const { joinNames } = require('../templateRender');
const { contractError } = require('./errors');
const { makeTheme, mix, clean, fitLine, logoPlacement } = require('./documentPdf');
const { logoNeedsPlate, PLATE_COLOR } = require('./templateDefaults');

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

const plain = (doc) => (doc && typeof doc.toObject === 'function' ? doc.toObject() : doc);
const S = (v) => (v == null ? '' : String(v));
const toInt = (v) => (Number.isInteger(Number(v)) ? Number(v) : null);

// ---------------------------------------------------------------------------
// Price table
// ---------------------------------------------------------------------------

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
  const c = plain(contract);
  const rows = c && Array.isArray(c.priceTable) ? buildPriceTable(c.priceTable.map(plain)) : [];
  return rows.length ? rows : null;
}

// A draft (never sent, never signed) prints — and freezes — today's prices;
// anything else prints the table it was sent with.
function isDraft(contract) {
  const c = contract || {};
  if (c.status) return c.status === 'draft';
  return !(c.envelope && c.envelope.status);
}

// The offer priced today (offer.offerQuotes: an empty offer = every enabled
// catalog plan). An offer row that can no longer be priced must stop the
// render (invalid_package), never print a different plan.
function offerTable(contract) {
  let quotes;
  try {
    quotes = require('./offer').offerQuotes(contract);
  } catch (err) {
    if (err && err.code === 'invalid_package') throw err;
    console.warn('[contracts] offer unavailable for the price table, using the catalog:', err.message);
    quotes = undefined;
  }
  return buildPriceTable(quotes);
}

/**
 * Which table a render of `contract` must use (pure apart from the price
 * state): an explicit opts.priceTable; else the offer priced today for a
 * draft; else the frozen table; else today's offer (legacy). `fresh` says
 * whether it is a new table (one a draft render should freeze).
 * @returns {{rows: Array<object>, fresh: boolean}}
 * @throws invalid_package when a draft's offer row can no longer be priced
 */
function priceTableFor(contract, opts = {}) {
  if (Array.isArray(opts.priceTable)) return { rows: buildPriceTable(opts.priceTable.map(plain)), fresh: false };
  const c = plain(contract) || {};
  if (isDraft(c)) return { rows: offerTable(c), fresh: true };
  const stored = storedPriceTable(c);
  if (stored) return { rows: stored, fresh: false };
  return { rows: offerTable(c), fresh: false };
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
    const r = await deps.AlarmContract().updateOne({ _id: contractId, status: 'draft' }, { $set: { priceTable: rows, priceTableAt: now || deps.now() } });
    return Boolean(r && (r.modifiedCount || r.matchedCount));
  } catch (err) {
    console.warn('[contracts] could not freeze the agreement price table', String(contractId), err.message);
    return false;
  }
}

/**
 * Make the template context quote the SAME table the plan table prints
 * (pure; returns a shallow copy): `packages`, `pricing.packagesLine`, the tax
 * label and rate. templates.buildContext fills them from today's catalog; for
 * a sent contract rendered again, or a draft rendered right after a price
 * edit, that could differ from the frozen rows.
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
  pricing.taxHeading = `${pricing.taxLabel} (${pricing.taxRate})`;
  return { ...ctx, packages, pricing };
}

/**
 * The DocuSign radio anchor for row `i` (0-based) of the plan table, or null
 * (pure). Every plan anchor the PDF prints comes from here, and
 * docusign.packageRadioGroup puts radio n (value = that row's package key) on
 * the same ANCHORS.packageFor(n), n = i + 1 — for catalog and custom plans
 * alike. A table of one row is a fixed plan ("Your plan", no radio): no
 * anchor (drawPackages only asks for tables of two or more rows; `count`
 * lets other callers say how many rows there are).
 * @param {{package?: string, key?: string}} row
 * @param {number} i
 * @param {number} [count] rows in the table
 * @returns {string|null}
 */
function planAnchor(row, i, count) {
  if (!row || !Number.isInteger(i) || i < 0) return null;
  if (count !== undefined && !(Number(count) >= 2)) return null;
  return ANCHORS.packageFor(i + 1);
}

// ---------------------------------------------------------------------------
// Wording kept for the last-resort fallback and for older callers
// ---------------------------------------------------------------------------

const TITLE = 'Alarm Monitoring Agreement';

// Last-resort billing terms (only when neither the stored nor the default
// agreement template renders). builtinTerms(ctx) adds the configured tax and
// the company's legal name.
const TERMS = Object.freeze([
  'Monitoring is month to month. Your first monthly charge is made when you set up payment after signing, then on the same day each month.',
  'Prices are shown before tax, which is added to each charge.',
  'Your card is kept on file with our payment processor (Stripe). Failed payments are retried automatically.',
  'We email you a receipt after every charge.',
  'You can cancel at any time by contacting us.',
]);

/** TERMS with the configured tax rate / label and legal name (pure). */
function builtinTerms(ctx) {
  const terms = TERMS.slice();
  const p = (ctx && ctx.pricing) || {};
  const b = (ctx && ctx.brand) || {};
  if (p.taxRate && p.taxLabel) terms[1] = `Prices are shown before ${p.taxRate} ${p.taxLabel}, which is added to each charge.`;
  if (b.legalName) terms[4] = `You can cancel at any time by contacting ${String(b.legalName).replace(/\.$/, '')}.`;
  return terms;
}

// Word for word from the builder's addendum (lot clients). Kept equal to
// templateDefaults.EQUIPMENT_TEXT / EQUIPMENT_PRICE_NOTE.
const { EQUIPMENT_TEXT, EQUIPMENT_PRICE_NOTE } = require('./templateDefaults');

// "A or B", "A, B or C".
const joinOr = (items) => (items.length <= 1 ? items[0] || '' : `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}`);

/**
 * "Choose between Basic Monitoring (…) or Smart Monitoring (…). Monitoring is
 * billed monthly under this agreement at $24.99/month for Basic Monitoring or
 * $32.99/month for Smart Monitoring, plus HST." from the given rows (pure
 * given the quotes; '' when there are none). Older stored templates print it.
 * @param {Array<ReturnType<import('./pricing').quote>>} [quotes] default today's catalog
 * @param {string} [taxLabel] default the quotes' tax label
 */
function packageChoiceText(quotes, taxLabel) {
  const list = (Array.isArray(quotes) ? quotes : buildPriceTable()).filter(Boolean);
  if (!list.length) return '';
  const choice = joinOr(list.map((q) => `${q.label}${q.desc ? ` (${q.desc})` : ''}`));
  const prices = joinOr(list.map((q) => `${fmtCad(q.unitCents)}/month for ${q.label}`));
  const tax = String(taxLabel || list[0].taxLabel || 'HST').trim();
  return `Choose between ${choice}. Monitoring is billed monthly under this agreement at ${prices}, plus ${tax}.`;
}

// ---------------------------------------------------------------------------
// Markup → blocks (pure)
// ---------------------------------------------------------------------------

const OPEN_RE = /^\[\[\s*(box|statement)\s*\]\]$/i;
const CLOSE_RE = /^\[\[\s*\/\s*(box|statement)\s*\]\]$/i;
const TAG_RE = /^\[\[\s*([a-z][\w-]*)\s*\]\]$/i;
const ROW_RE = /^(.+?)\s+::(?:\s+(.*))?$/;

/**
 * Parse rendered agreement text into blocks (pure, never throws).
 *   {type:'heading', level: 1|2|3, text}   '#' after the title, '##', '###'
 *   {type:'para', text, bold?}             adjacent lines join; '**text**' = bold
 *   {type:'note', text}                    '> text' (muted)
 *   {type:'bullets', items: string[]}      '- ', '* ', '• '
 *   {type:'steps', items: [{n, text}]}     '1. ' / '1) '
 *   {type:'rows', rows: [{term, text}]}    'Term :: text' (rows without text are dropped)
 *   {type:'box'|'statement', blocks}       [[box]]…[[/box]], [[statement]]…[[/statement]]
 *   {type:'pagebreak'}                     '---'
 *   {type:'tag', name}                     [[packages]], [[signatures]], [[property]], [[purchasers]]
 * @param {string} text
 * @returns {{title: string, blocks: Array<object>}}
 */
function parseAgreementText(text) {
  const root = { type: 'root', blocks: [] };
  const stack = [root];
  let title = '';
  let para = [];
  const cur = () => stack[stack.length - 1];
  const push = (block) => {
    const list = cur().blocks;
    const last = list[list.length - 1];
    if (block.type === 'bullets' && last && last.type === 'bullets') last.items.push(...block.items);
    else if (block.type === 'steps' && last && last.type === 'steps') last.items.push(...block.items);
    else if (block.type === 'rows' && last && last.type === 'rows') last.rows.push(...block.rows);
    else list.push(block);
  };
  const flush = () => {
    if (!para.length) return;
    const t = para.join(' ').replace(/\s+/g, ' ').trim();
    para = [];
    if (!t) return;
    const bold = /^\*\*(.+)\*\*$/.exec(t);
    push(bold ? { type: 'para', text: bold[1].trim(), bold: true } : { type: 'para', text: t });
  };
  for (const raw of String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!line) {
      flush();
      continue;
    }
    let m;
    if ((m = OPEN_RE.exec(line))) {
      flush();
      const block = { type: m[1].toLowerCase(), blocks: [] };
      cur().blocks.push(block);
      stack.push(block);
      continue;
    }
    if ((m = CLOSE_RE.exec(line))) {
      flush();
      const kind = m[1].toLowerCase();
      // Close the innermost matching container (an unmatched close is ignored).
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].type === kind) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    if ((m = /^(#{1,3})\s+(.+)$/.exec(line))) {
      flush();
      const level = m[1].length;
      const t = m[2].trim();
      if (level === 1 && !title && stack.length === 1) title = t;
      else push({ type: 'heading', level, text: t });
      continue;
    }
    if (/^-{3,}$/.test(line)) {
      flush();
      if (stack.length === 1) push({ type: 'pagebreak' });
      continue;
    }
    if ((m = TAG_RE.exec(line))) {
      flush();
      if (stack.length === 1) push({ type: 'tag', name: m[1].toLowerCase() });
      continue;
    }
    if ((m = /^[-*•]\s+(.+)$/.exec(line))) {
      flush();
      push({ type: 'bullets', items: [m[1].trim()] });
      continue;
    }
    if ((m = /^(\d{1,3})[.)]\s+(.+)$/.exec(line))) {
      flush();
      push({ type: 'steps', items: [{ n: m[1], text: m[2].trim() }] });
      continue;
    }
    if ((m = /^>\s?(.*)$/.exec(line))) {
      flush();
      const t = m[1].trim();
      if (t) push({ type: 'note', text: t });
      continue;
    }
    if ((m = ROW_RE.exec(line))) {
      flush();
      const t = S(m[2]).trim();
      if (t) push({ type: 'rows', rows: [{ term: m[1].trim(), text: t }] });
      continue;
    }
    para.push(line);
  }
  flush();
  // Empty containers (a box whose rows were all blank) print nothing.
  const prune = (blocks) =>
    blocks.filter((b) => {
      if (b.blocks) b.blocks = prune(b.blocks);
      return !(b.blocks && !b.blocks.length);
    });
  return { title, blocks: prune(root.blocks) };
}

/**
 * The agreement wording from a template (pure apart from Handlebars).
 * @param {{body?: string}} template
 * @param {object} ctx  templates.buildContext output
 * @returns {{title: string, blocks: Array<object>}}
 * @throws contractError('template_invalid') when the body does not render
 */
function agreementTextFromTemplate(template, ctx) {
  const body = template && template.body;
  if (!body) return { title: '', blocks: [] };
  return parseAgreementText(require('./templates').renderText(body, ctx || {}));
}

// Last resort (stored and default templates both unusable): the equipment
// wording, the billing terms and the fixed parts.
function builtinText(ctx, rows) {
  const isLot = !(ctx && ctx.client && ctx.client.isCustom);
  const blocks = [{ type: 'heading', level: 2, text: 'Your equipment' }];
  if (isLot) {
    blocks.push({ type: 'para', text: `${EQUIPMENT_TEXT} ${packageChoiceText(rows, ctx && ctx.pricing && ctx.pricing.taxLabel)}`.trim() });
    blocks.push({ type: 'note', text: EQUIPMENT_PRICE_NOTE });
  } else {
    blocks.push({ type: 'para', text: 'You own your equipment; this agreement covers monitoring only.' });
  }
  blocks.push({ type: 'heading', level: 2, text: 'Billing terms' });
  blocks.push({ type: 'steps', items: builtinTerms(ctx).map((text, i) => ({ n: String(i + 1), text })) });
  return { title: TITLE, blocks };
}

const defaultAgreementTemplate = () => require('./templateDefaults').defaultTemplate('agreement');

// Stored template → the code default → the built-in wording.
function agreementTextFor(template, ctx, rows) {
  const tries = [];
  if (template && template.body) tries.push(['template', template]);
  tries.push(['default', defaultAgreementTemplate()]);
  for (const [source, t] of tries) {
    try {
      const out = agreementTextFromTemplate(t, ctx);
      if (out.blocks.length) return { ...out, source };
    } catch (err) {
      const next = source === 'template' ? 'the default agreement' : 'the built-in wording';
      console.warn(`[contracts] ${source === 'template' ? 'agreement template' : 'default agreement'} unusable, using ${next}:`, err.message);
    }
  }
  return { ...builtinText(ctx, rows), source: 'builtin' };
}

// ---------------------------------------------------------------------------
// Data (pure)
// ---------------------------------------------------------------------------

// A paper agreement is signed by hand: every purchaser who signs gets a
// block, email or not (buildSigners needs an email for DocuSign).
function paperSigners(purchasers) {
  const out = [];
  const seen = new Set();
  (purchasers || []).forEach((p, purchaserIndex) => {
    if (!p || p.signs === false) return;
    const name = S(p.name).trim().replace(/\s+/g, ' ');
    const email = S(p.email).trim().toLowerCase();
    if (!name && !email) return;
    const key = signerKey({ email, name });
    if (seen.has(key)) return;
    seen.add(key);
    const n = out.length + 1;
    out.push({
      recipientId: String(n),
      routingOrder: n,
      n,
      name: name || email,
      email,
      role: p.role || (n === 1 ? 'buyer' : 'coBuyer'),
      purchaserIndex,
      clientUserId: null,
      ownsPackage: n === 1,
      anchors: { signHere: ANCHORS.signHere(n), fullName: ANCHORS.fullName(n), dateSigned: ANCHORS.dateSigned(n) },
    });
  });
  return out;
}

// A line to write on: a direct agreement printed before one of its details
// is known (a draft preview, a paper copy to fill in by hand) never says
// "Not recorded".
const FILL_IN = '______________________________';
// The same for the job title of a person who is already named.
const TITLE_FILL_IN = '______________ (job title)';

/**
 * The agreement details a direct agreement prints (§7.4; CPA s. 42, O. Reg.
 * 17/05 s. 35(1)) from the context's raw signing fields (pure). The company's
 * representative (companySigner: the staff user who countersigns, set for the
 * render at send, or who signed a paper copy for us) completes the agreement
 * when "completed by" is empty, and the job title goes with the person who
 * completes it (also with the person who explained it when that is the same
 * person). A detail still unknown prints a line to fill in, the job title of
 * a person already named included.
 * @param {object} signing ctx.signing (templates.buildContext)
 * @param {object} contract
 * @returns {object} signing with placeText, solicitedByText, negotiatedByText, concludedByText
 */
function printedSigning(signing, contract) {
  const sg = signing || {};
  if (!sg.isDirect) return sg;
  const cs = (contract && contract.companySigner) || {};
  const text = (v) => S(v).replace(/\s+/g, ' ').trim();
  const withTitle = (name, title) => [text(name), text(title)].filter(Boolean).join(', ');
  const concluder = text(sg.concludedBy) || text(cs.name);
  const title = text(sg.representativeTitle) || text(cs.title) || TITLE_FILL_IN;
  const negotiator = text(sg.negotiatedBy);
  const same = negotiator && concluder && negotiator.toLowerCase() === concluder.toLowerCase();
  return {
    ...sg,
    placeText: text(sg.place) || FILL_IN,
    solicitedByText: text(sg.solicitedBy) || FILL_IN,
    negotiatedByText: (same ? withTitle(negotiator, title) : negotiator) || FILL_IN,
    concludedByText: concluder ? withTitle(concluder, title) : FILL_IN,
  };
}

// The template context quoting exactly the rows printed.
function contextFor(c, rows, opts) {
  const templates = require('./templates');
  const base = templates.buildContext({ contract: c, setting: opts.setting || {}, extra: { priceTable: rows, now: opts.generatedAt } });
  const ctx = opts.ctx ? { ...applyPriceTableToContext(opts.ctx, rows), plan: base.plan } : applyPriceTableToContext(base, rows);
  return ctx && ctx.signing ? { ...ctx, signing: printedSigning(ctx.signing, c) } : ctx;
}

const SIGNING_TEXT = { remote: 'Online', in_person: 'In person', paper: 'On paper' };

/**
 * Plain data for the PDF (pure apart from the template rendering).
 * @param {object} contract  AlarmContract (doc or lean)
 * @param {{termsVersion?: string, signers?: import('./signers').SignerSpec[], template?: {body?: string}|null,
 *   ctx?: object, setting?: object, generatedAt?: Date, priceTable?: Array<object>, logo?: Buffer|null}} [opts]
 *   signers default to buildSigners(contract.purchasers, {mode}) (paper: every
 *   purchaser who signs); template = the stored 'agreement' template (null /
 *   missing / broken → the code default); ctx (templates.buildContext) or
 *   setting supply the context; priceTable = the rows to print (default
 *   priceTableFor(contract))
 * @returns {{number: string, termsVersion: string, title: string, blocks: Array<object>, source: string,
 *   property: object, client: {label: string, addressLines: string[], isCustom: boolean}, purchaserNames: string,
 *   purchasers: Array<{name, email}>, packages: Array<object>, priceTable: Array<object>,
 *   signers: import('./signers').SignerSpec[], signingMode: string, isDirect: boolean, brand: object,
 *   brandLine: string, preparedText: string, taxLabel: string, taxRate: string, hstNumber: string,
 *   generatedAt: Date, logo: Buffer|null}}
 * @throws no_signer_email (via buildSigners) when no purchaser can sign
 */
function agreementData(contract, opts = {}) {
  const c = plain(contract) || {};
  const rows = priceTableFor(c, opts).rows;
  const generatedAt = opts.generatedAt || new Date();
  const ctx = contextFor(c, rows, { ...opts, generatedAt });
  const text = agreementTextFor(opts.template, ctx, rows);
  const mode = ['remote', 'in_person', 'paper'].includes(c.signingMode) ? c.signingMode : 'remote';
  const signers =
    opts.signers ||
    (mode === 'paper'
      ? paperSigners(c.purchasers)
      : buildSigners(c.purchasers || [], { mode: mode === 'in_person' ? 'in_person' : 'remote', contractId: c._id ? String(c._id) : '' }));
  const prop = c.property || {};
  const purchasers = (c.purchasers || [])
    .filter((p) => p && (p.name || p.email))
    .map((p) => ({ name: S(p.name).trim(), email: S(p.email).trim().toLowerCase() }));
  const brand = ctx.brand || {};
  const cl = ctx.client || {};
  const tz = (ctx.dates && ctx.dates.timezone) || undefined;
  return {
    number: S(c.number),
    termsVersion: S(opts.termsVersion || c.termsVersion),
    title: text.title || TITLE,
    blocks: text.blocks,
    source: text.source,
    property: {
      projectName: S(prop.projectName),
      model: S(prop.model),
      lotNumber: S(prop.lotNumber),
      address: S(prop.address),
      closingDate: prop.closingDate ? new Date(prop.closingDate) : null,
    },
    client: { label: S(cl.propertyLabel), addressLines: Array.isArray(cl.addressLines) ? cl.addressLines.map(S) : [], isCustom: cl.isCustom === 'yes' },
    purchaserNames: joinNames(purchasers.map((p) => p.name || p.email)),
    purchasers,
    packages: rows.map((r) => ({ ...r, line: describeRow(r) })),
    priceTable: rows,
    signers,
    signingMode: mode,
    isDirect: Boolean(ctx.signing && ctx.signing.isDirect),
    brand: {
      companyName: S(brand.companyName),
      legalName: S(brand.legalName) || S(brand.companyName),
      phone: S(brand.phone),
      email: S(brand.email),
      website: S(brand.website),
      address: S(brand.address),
      primaryColor: S(brand.primaryColor),
      darkColor: S(brand.darkColor),
    },
    brandLine: [S(brand.legalName) + (brand.address ? `, ${brand.address}` : ''), brand.phone, brand.email].filter(Boolean).join('  ·  '),
    preparedText: require('./templates').fmtDate(generatedAt, tz),
    taxLabel: rows.length ? rows[0].taxLabel : S(ctx.pricing && ctx.pricing.taxLabel),
    taxRate: rows.length ? formatTaxRate(rows[0].taxBps) : S(ctx.pricing && ctx.pricing.taxRate),
    hstNumber: S(env.hst && env.hst.registrationNumber),
    generatedAt,
    logo: Buffer.isBuffer(opts.logo) && opts.logo.length ? opts.logo : null,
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

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

const MARGIN = 54;
const TOP = 54; // content top on pages 2+
const BOTTOM = 60; // footer area below the content
const BAND_H = 80; // page-1 brand band
const INK = '#1A1A1A';
const MUTED = '#5F5F5F';
const RULE = '#D9D9D9';
const BODY = 10; // body text size (the statement must be ≥ 10 pt)
const LINE_GAP = 2.2;
const SIGNATURE_BLOCK_HEIGHT = 150; // card + gap; a block is never split
const ROW_PAD = 4;

const F = { regular: 'Helvetica', bold: 'Helvetica-Bold', italic: 'Helvetica-Oblique' };

function bottomOf(R) {
  return R.doc.page.height - BOTTOM;
}
function pageBody() {
  return 792 - TOP - BOTTOM;
}
function newPage(R) {
  R.doc.addPage();
  R.page += 1;
  R.y = TOP;
  R.doc.x = MARGIN;
  R.doc.y = TOP;
}
function ensure(R, h) {
  if (R.y + h > bottomOf(R) && R.y > TOP + 0.5) newPage(R);
}
const atTop = (R) => R.y <= TOP + 0.5;

function heightOf(R, str, { font = F.regular, size = BODY, width, lineGap = LINE_GAP } = {}) {
  const s = clean(str);
  if (!s) return 0;
  R.doc.font(font).fontSize(size);
  return R.doc.heightOfString(s, { width, lineGap });
}

// Draw text at (x, y) (no page break may happen: callers measured first).
function put(R, str, { x, y, width, font = F.regular, size = BODY, color = INK, lineGap = LINE_GAP, align = 'left', characterSpacing } = {}) {
  const s = clean(str);
  if (!s) return 0;
  const { doc } = R;
  doc.font(font).fontSize(size).fillColor(color);
  const opts = { width, lineGap, align };
  if (characterSpacing) opts.characterSpacing = characterSpacing;
  doc.text(s, x, y, opts);
  return doc.y - y;
}

// One line, shortened with an ellipsis to fit.
function putLine(R, str, { x, y, width, font = F.regular, size = BODY, color = INK, align = 'left', characterSpacing } = {}) {
  const s = fitLine(R.doc, str, { width, font, size });
  if (!s) return;
  const opts = { width, align, lineBreak: false };
  if (characterSpacing) opts.characterSpacing = characterSpacing;
  R.doc.font(font).fontSize(size).fillColor(color).text(s, x, y, opts);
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

function drawLogo(R, { x, y, w, h }) {
  const { doc } = R;
  if (!R.data.logo) return false;
  const { x: cx, y: cy } = doc;
  try {
    // Left-aligned in its box; a dark logo gets a light plate on the band
    // (R4-08: a dark wordmark would vanish on brand.darkColor).
    const img = doc.openImage(R.data.logo);
    const at = logoPlacement(img, { x, y, w, h }, { plate: logoNeedsPlate(R.data.logo, R.theme.dark), align: 'left' });
    if (at.plate) doc.roundedRect(at.plate.x, at.plate.y, at.plate.w, at.plate.h, at.plate.r).fill(PLATE_COLOR);
    doc.image(img, at.x, at.y, { width: at.w, height: at.h });
    return true;
  } catch (err) {
    if (!drawLogo.warned) {
      drawLogo.warned = true;
      console.warn('[contracts] agreement logo could not be drawn (PNG or JPEG expected):', err.message);
    }
    return false;
  } finally {
    doc.x = cx;
    doc.y = cy;
  }
}

// ---- Page 1: brand band, title, details card ------------------------------

function detailsCells(data) {
  // A lot shows its label over the address; a custom client's label is the
  // street itself, so only the address lines print.
  const lines = data.client.addressLines.filter(Boolean);
  const label = data.client.label;
  const showLabel = label && !lines.some((l) => label.startsWith(l) || l.startsWith(label));
  const property = (showLabel ? [label, ...lines] : lines.length ? lines : [label]).filter(Boolean).join('\n');
  return [
    [
      { label: 'Agreement no.', value: data.number || 'Draft' },
      { label: 'Prepared', value: data.preparedText },
      { label: 'Terms version', value: data.termsVersion || '—' },
      { label: 'Signing', value: SIGNING_TEXT[data.signingMode] || 'Online' },
    ],
    [
      { label: 'Property', value: property || '—', span: 2 },
      { label: data.purchasers.length > 1 ? 'Homeowners' : 'Homeowner', value: data.purchaserNames || '—', span: 2 },
    ],
  ];
}

function drawFirstPage(R) {
  const { doc, theme, data } = R;
  const W = doc.page.width;
  doc.rect(0, 0, W, BAND_H).fill(theme.dark);
  doc.rect(0, BAND_H, W, 4).fill(theme.primary);
  const nameColor = mix(theme.onDark, theme.dark, 0.04); // off-white: pure white is reserved for anchors
  const subColor = mix(theme.onDark, theme.dark, 0.3);
  if (!drawLogo(R, { x: MARGIN, y: 14, w: 190, h: BAND_H - 28 })) {
    putLine(R, data.brand.companyName || data.brand.legalName, { x: MARGIN, y: BAND_H / 2 - 12, width: 300, font: F.bold, size: 20, color: nameColor });
  }
  const contact = [data.brand.phone, data.brand.email, data.brand.website].filter(Boolean);
  const cw = 200;
  let cy = BAND_H / 2 - (contact.length * 11) / 2;
  for (const line of contact) {
    putLine(R, line, { x: W - MARGIN - cw, y: cy, width: cw, size: 8.5, color: subColor, align: 'right' });
    cy += 11;
  }

  let y = BAND_H + 4 + 22;
  y += put(R, data.title, { x: MARGIN, y, width: R.w, font: F.bold, size: 20, color: theme.dark, lineGap: 1 });
  const by = data.brand.legalName ? `Between you and ${data.brand.legalName}` : '';
  if (by) y += 2 + put(R, by, { x: MARGIN, y: y + 2, width: R.w, size: 10, color: MUTED });
  y += 12;

  // Details card: a 4-column grid on a light panel.
  const grid = detailsCells(data);
  const pad = 12;
  const colW = (R.w - pad * 2) / 4;
  const measureRow = (cells) =>
    Math.max(...cells.map((cell) => 11 + heightOf(R, cell.value, { font: F.bold, size: 9.5, width: colW * (cell.span || 1) - 10, lineGap: 1.2 })));
  const heights = grid.map(measureRow);
  const cardH = pad * 2 + heights.reduce((a, b) => a + b, 0) + (grid.length - 1) * 9;
  doc.rect(MARGIN, y, R.w, cardH).fill('#F4F4F2');
  let ry = y + pad;
  grid.forEach((cells, i) => {
    let cx = MARGIN + pad;
    for (const cell of cells) {
      const cwid = colW * (cell.span || 1) - 10;
      putLine(R, cell.label.toUpperCase(), { x: cx, y: ry, width: cwid, font: F.bold, size: 7, color: MUTED, characterSpacing: 0.6 });
      put(R, cell.value, { x: cx, y: ry + 11, width: cwid, font: F.bold, size: 9.5, color: INK, lineGap: 1.2 });
      cx += colW * (cell.span || 1);
    }
    ry += heights[i] + 9;
  });
  R.y = y + cardH + 16;
}

// ---- Inner blocks (measured, never split) ---------------------------------

// Draw (or only measure with draw:false) one block at (x, y); returns its
// height including the space after it. `scale` shrinks the text (not the
// headings) of a box that must stay on page 1.
function innerBlock(R, b, { x, y, w, draw = true, inBox = false, scale = 1 }) {
  const theme = R.theme;
  const body = BODY * scale;
  switch (b.type) {
    case 'heading': {
      const size = b.level === 1 ? 15 : 12;
      const h = heightOf(R, b.text, { font: F.bold, size, width: w, lineGap: 1 });
      if (draw) put(R, b.text, { x, y, width: w, font: F.bold, size, color: theme.dark, lineGap: 1 });
      return h + (b.level === 3 ? 4 : 5);
    }
    case 'para': {
      const font = b.bold ? F.bold : F.regular;
      const h = heightOf(R, b.text, { font, size: body, width: w });
      if (draw) put(R, b.text, { x, y, width: w, font, size: body });
      return h + 7 * scale;
    }
    case 'note': {
      const size = 9 * scale;
      const h = heightOf(R, b.text, { size, width: w - 12, lineGap: 1.8 });
      if (draw) {
        R.doc.rect(x, y, 2.2, h).fill(inBox ? mix(theme.primary, '#FFFFFF', 0.4) : RULE);
        put(R, b.text, { x: x + 12, y, width: w - 12, size, color: MUTED, lineGap: 1.8 });
      }
      return h + 8 * scale;
    }
    case 'bullets': {
      let total = 0;
      b.items.forEach((item, i) => {
        const h = heightOf(R, item, { size: body, width: w - 16 });
        if (draw) {
          R.doc.rect(x + 3, y + total + 4.2 * scale, 3.6, 3.6).fill(theme.primary);
          put(R, item, { x: x + 16, y: y + total, width: w - 16, size: body });
        }
        total += h + (i === b.items.length - 1 ? 7 : 3.5) * scale;
      });
      return total;
    }
    case 'steps': {
      let total = 0;
      b.items.forEach((item, i) => {
        const h = heightOf(R, item.text, { size: body, width: w - 22 });
        if (draw) {
          put(R, `${item.n}.`, { x, y: y + total, width: 20, font: F.bold, size: body, color: theme.dark });
          put(R, item.text, { x: x + 22, y: y + total, width: w - 22, size: body });
        }
        total += h + (i === b.items.length - 1 ? 7 : 4) * scale;
      });
      return total;
    }
    case 'rows': {
      const termW = termWidth(w);
      let total = 0;
      b.rows.forEach((row, i) => {
        const h = rowHeight(R, row, w, termW, scale);
        if (draw) drawRow(R, row, { x, y: y + total, w, termW, first: i === 0, inBox, scale });
        total += h;
      });
      return total + 8 * scale;
    }
    default:
      return 0;
  }
}

const termWidth = (w) => Math.min(170, Math.round(w * 0.34));

function rowHeight(R, row, w, termW, scale = 1) {
  const size = 9.5 * scale;
  const th = heightOf(R, row.term, { font: F.bold, size, width: termW - 10, lineGap: 1.6 });
  const vh = heightOf(R, row.text, { size, width: w - termW, lineGap: 1.6 });
  return Math.max(th, vh) + ROW_PAD * 2 * scale;
}

function drawRow(R, row, { x, y, w, termW, first, inBox, scale = 1 }) {
  const size = 9.5 * scale;
  const pad = ROW_PAD * scale;
  if (!first) R.doc.rect(x, y, w, 0.6).fill(inBox ? mix(R.theme.primary, '#FFFFFF', 0.55) : RULE);
  put(R, row.term, { x, y: y + pad, width: termW - 10, font: F.bold, size, color: R.theme.dark, lineGap: 1.6 });
  put(R, row.text, { x: x + termW, y: y + pad, width: w - termW, size, lineGap: 1.6 });
}

const headingGap = (b, scale = 1) => (b.level === 3 ? 6 : 8) * scale;

function blocksHeight(R, blocks, w, opts = {}) {
  let total = 0;
  blocks.forEach((b, i) => {
    if (b.type === 'heading' && i > 0) total += headingGap(b, opts.scale);
    total += innerBlock(R, b, { x: 0, y: 0, w, draw: false, ...opts });
  });
  return total;
}

function drawBlocks(R, blocks, { x, y, w, inBox = false, scale = 1 }) {
  let cy = y;
  blocks.forEach((b, i) => {
    if (b.type === 'heading' && i > 0) cy += headingGap(b, scale);
    cy += innerBlock(R, b, { x, y: cy, w, inBox, scale });
  });
  return cy - y;
}

// ---- Boxes ---------------------------------------------------------------

const BOX_PAD = 14;
const BOX_SCALES = [1, 0.95, 0.9]; // page 1 only: the plan box must not leave page 1

function boxHeight(R, b, scale = 1) {
  // The last block's space-after is replaced by the bottom padding.
  return blocksHeight(R, b.blocks, R.w - BOX_PAD * 2 - 4, { inBox: true, scale }) - 7 * scale + BOX_PAD * 2;
}

function drawBox(R, b) {
  const { doc, theme } = R;
  let scale = 1;
  let h = boxHeight(R, b);
  if (R.page === 0 && R.y + h > bottomOf(R)) {
    for (const s of BOX_SCALES.slice(1)) {
      const hs = boxHeight(R, b, s);
      if (R.y + hs <= bottomOf(R)) {
        scale = s;
        h = hs;
        break;
      }
    }
  }
  if (h > pageBody()) {
    // Taller than a page (an edited template): print it unboxed between rules.
    ensure(R, 40);
    doc.rect(MARGIN, R.y, R.w, 1.5).fill(theme.primary);
    R.y += 10;
    for (const inner of b.blocks) rootBlock(R, inner, null, { numbered: false });
    doc.rect(MARGIN, R.y, R.w, 1.5).fill(theme.primary);
    R.y += 12;
    return;
  }
  ensure(R, h);
  const y = R.y;
  doc.rect(MARGIN, y, R.w, h).fill(theme.tint);
  doc.rect(MARGIN, y, 4, h).fill(theme.primary);
  doc.lineWidth(0.6).strokeColor(mix(theme.primary, '#FFFFFF', 0.45)).rect(MARGIN, y, R.w, h).stroke();
  drawBlocks(R, b.blocks, { x: MARGIN + 4 + BOX_PAD, y: y + BOX_PAD, w: R.w - BOX_PAD * 2 - 4, inBox: true, scale });
  R.y = y + h + 14;
}

// The statutory statement: page 2, boxed, never split (§8.3, §8.4).
function drawStatement(R, b) {
  const { doc, theme } = R;
  if (R.page === 0) newPage(R);
  else if (!(R.page === 1 && atTop(R))) {
    throw contractError(
      'statement_overflow',
      'The statement of your rights must start on page 2, but page 1 of this agreement is too long. Shorten the text before the statement (the plan box and anything above it).',
      { status: 409 }
    );
  }
  const w = R.w - BOX_PAD * 2;
  const h = blocksHeight(R, b.blocks, w) - 7 + BOX_PAD * 2;
  if (R.y + h > bottomOf(R)) {
    throw contractError('statement_overflow', 'The statement of your rights does not fit on one page.', { status: 409 });
  }
  const y = R.y;
  doc.lineWidth(1.2).strokeColor(theme.dark).rect(MARGIN, y, R.w, h).stroke();
  drawBlocks(R, b.blocks, { x: MARGIN + BOX_PAD, y: y + BOX_PAD, w });
  R.y = y + h + 16;
}

// ---- Fixed parts ------------------------------------------------------------

function amountsOf(row) {
  return { unit: fmtCad(row.unitCents), tax: fmtCad(row.taxCents), total: fmtCad(row.totalCents) };
}

function planIntro(R) {
  const { data } = R;
  if (data.packages.length <= 1) return '';
  const first = data.signers[0];
  const who = first ? `Signer 1 (${first.name})` : 'Signer 1';
  const how = data.signingMode === 'paper' ? `${who} ticks one plan below.` : `${who} chooses one plan when signing.`;
  return `${how} Prices are per month, in Canadian dollars.`;
}

const PLAN_COLS = { radio: 30, amount: 78 };

function planRowHeight(R, row, labelW) {
  return Math.max(16, heightOf(R, row.label, { font: F.bold, size: 10, width: labelW, lineGap: 1 }) + (row.desc ? 2 + heightOf(R, row.desc, { size: 8.5, width: labelW, lineGap: 1 }) : 0)) + 14;
}

function packagesHeight(R) {
  const { data } = R;
  if (!data.packages.length) return 30;
  if (data.packages.length === 1) return fixedPlanHeight(R, data.packages[0]) + 12;
  const labelW = R.w - PLAN_COLS.radio - PLAN_COLS.amount * 3;
  const intro = heightOf(R, planIntro(R), { size: 9.5, width: R.w }) + 8;
  return intro + 22 + data.packages.reduce((a, row) => a + planRowHeight(R, row, labelW), 0) + 12;
}

function fixedPlanHeight(R, row) {
  const w = R.w - BOX_PAD * 2 - 4;
  return BOX_PAD * 2 + 12 + heightOf(R, row.label, { font: F.bold, size: 13, width: w, lineGap: 1 }) + (row.desc ? 3 + heightOf(R, row.desc, { size: 9, width: w }) : 0) + 34;
}

function drawPackages(R) {
  const { doc, theme, data } = R;
  const rows = data.packages;
  if (!rows.length) {
    ensure(R, 30);
    R.y += put(R, 'No plan could be priced for this agreement. Contact us before signing.', { x: MARGIN, y: R.y, width: R.w, color: MUTED }) + 10;
    return;
  }
  const tax = `${data.taxLabel}${data.taxRate ? ` (${data.taxRate})` : ''}`;
  if (rows.length === 1) {
    // One plan: no choice, no radio (§2.2).
    const row = rows[0];
    const a = amountsOf(row);
    const h = fixedPlanHeight(R, row);
    ensure(R, h);
    const y = R.y;
    const w = R.w - BOX_PAD * 2 - 4;
    const x = MARGIN + 4 + BOX_PAD;
    doc.rect(MARGIN, y, R.w, h).fill(theme.tint);
    doc.rect(MARGIN, y, 4, h).fill(theme.primary);
    putLine(R, 'YOUR PLAN', { x, y: y + BOX_PAD, width: w, font: F.bold, size: 7.5, color: theme.labelOnTint, characterSpacing: 0.8 });
    let cy = y + BOX_PAD + 12;
    cy += put(R, row.label, { x, y: cy, width: w, font: F.bold, size: 13, color: theme.dark, lineGap: 1 });
    if (row.desc) cy += 3 + put(R, row.desc, { x, y: cy + 3, width: w, size: 9, color: MUTED });
    cy += 10;
    const cells = [
      ['Monthly fee', a.unit],
      [tax, a.tax],
      ['Total each month', a.total],
    ];
    const cw = w / 3;
    cells.forEach(([label, value], i) => {
      putLine(R, label, { x: x + cw * i, y: cy, width: cw - 8, size: 8, color: MUTED });
      putLine(R, value, { x: x + cw * i, y: cy + 10, width: cw - 8, font: F.bold, size: i === 2 ? 11.5 : 10.5, color: theme.dark });
    });
    R.y = y + h + 12;
    return;
  }

  // Several plans: one row each, the radio (DocuSign) or a circle (paper) at the left.
  const labelW = R.w - PLAN_COLS.radio - PLAN_COLS.amount * 3;
  const intro = planIntro(R);
  const introH = heightOf(R, intro, { size: 9.5, width: R.w });
  ensure(R, introH + 8 + 22 + planRowHeight(R, rows[0], labelW));
  R.y += put(R, intro, { x: MARGIN, y: R.y, width: R.w, size: 9.5, color: MUTED }) + 8;
  const header = (y) => {
    const xs = MARGIN + PLAN_COLS.radio;
    putLine(R, 'PLAN', { x: xs, y, width: labelW - 8, font: F.bold, size: 7.5, color: MUTED, characterSpacing: 0.6 });
    ['MONTHLY FEE', tax.toUpperCase(), 'TOTAL A MONTH'].forEach((label, i) => {
      putLine(R, label, { x: xs + labelW + PLAN_COLS.amount * i, y, width: PLAN_COLS.amount - 4, font: F.bold, size: 7.5, color: MUTED, align: 'right', characterSpacing: 0.4 });
    });
    doc.rect(MARGIN, y + 13, R.w, 1).fill(theme.dark);
    return 22;
  };
  R.y += header(R.y);
  rows.forEach((row, i) => {
    const h = planRowHeight(R, row, labelW);
    if (R.y + h > bottomOf(R)) {
      newPage(R);
      R.y += header(R.y);
    }
    const y = R.y;
    const a = amountsOf(row);
    const anchor = planAnchor(row, i);
    if (data.signingMode === 'paper') {
      doc.lineWidth(1).strokeColor(theme.dark).circle(MARGIN + 11, y + 13, 6).stroke();
    } else if (anchor) {
      drawAnchor(doc, anchor, MARGIN + 6, y + 8);
    }
    const xs = MARGIN + PLAN_COLS.radio;
    let ly = y + 7;
    ly += put(R, row.label, { x: xs, y: ly, width: labelW - 8, font: F.bold, size: 10, color: theme.dark, lineGap: 1 });
    if (row.desc) put(R, row.desc, { x: xs, y: ly + 2, width: labelW - 8, size: 8.5, color: MUTED, lineGap: 1 });
    [a.unit, a.tax, a.total].forEach((value, j) => {
      putLine(R, value, { x: xs + labelW + PLAN_COLS.amount * j, y: y + 7, width: PLAN_COLS.amount - 4, font: j === 2 ? F.bold : F.regular, size: 10, color: INK, align: 'right' });
    });
    doc.rect(MARGIN, y + h - 0.6, R.w, 0.6).fill(RULE);
    R.y = y + h;
  });
  R.y += 12;
}

// One signature card: title line, then signature / printed name / date lines
// with the anchors just above the left end of each line.
function signatureBlock(R, { title, note, anchors }) {
  const { doc, theme } = R;
  const top = R.y;
  const cardH = SIGNATURE_BLOCK_HEIGHT - 10;
  doc.lineWidth(0.6).strokeColor(RULE).rect(MARGIN, top, R.w, cardH).stroke();
  doc.rect(MARGIN, top, 4, cardH).fill(theme.primary);
  putLine(R, title, { x: MARGIN + 16, y: top + 11, width: R.w - 32, font: F.bold, size: 10.5, color: theme.dark });
  if (note) putLine(R, note, { x: MARGIN + 16, y: top + 25, width: R.w - 32, size: 8.5, color: MUTED });
  const fields = [
    ['Signature', anchors && anchors.signHere, 300],
    ['Printed name', anchors && anchors.fullName, 300],
    ['Date', anchors && anchors.dateSigned, 180],
  ];
  let y = top + 58;
  for (const [label, anchor, len] of fields) {
    if (anchor) drawAnchor(doc, anchor, MARGIN + 104, y - 10);
    doc.lineWidth(0.75).strokeColor(INK).moveTo(MARGIN + 102, y).lineTo(MARGIN + 102 + len, y).stroke();
    putLine(R, label, { x: MARGIN + 16, y: y - 9, width: 80, size: 8.5, color: MUTED });
    y += 30;
  }
  doc.fillColor(INK);
  R.y = top + SIGNATURE_BLOCK_HEIGHT;
}

function signaturesIntro(R) {
  const { data } = R;
  const plan = data.packages.length > 1 ? 'and to the plan chosen above' : 'and to the plan above';
  const hand = data.signingMode === 'paper' ? ' Sign and date by hand.' : '';
  return `By signing, each person below agrees to this agreement ${plan}.${hand}`;
}

function drawSignatures(R) {
  const { data } = R;
  const intro = signaturesIntro(R);
  const introH = heightOf(R, intro, { size: 9.5, width: R.w }) + 10;
  ensure(R, introH + SIGNATURE_BLOCK_HEIGHT);
  R.y += put(R, intro, { x: MARGIN, y: R.y, width: R.w, size: 9.5, color: MUTED }) + 10;
  const signers = data.signers.length ? data.signers : [{ n: 1, name: '', anchors: null }];
  for (const s of signers) {
    ensure(R, SIGNATURE_BLOCK_HEIGHT);
    signatureBlock(R, { title: s.name ? `Signer ${s.n}: ${s.name}` : `Signer ${s.n}`, note: s.email || '', anchors: data.signers.length ? s.anchors : null });
  }
  if (data.isDirect) {
    // Direct agreements are countersigned by the company (§7.4).
    ensure(R, SIGNATURE_BLOCK_HEIGHT);
    signatureBlock(R, {
      title: `For ${data.brand.legalName || data.brand.companyName || 'the company'}`,
      note: 'Authorized representative',
      anchors: { signHere: ANCHORS.companySignHere, fullName: ANCHORS.companyName, dateSigned: ANCHORS.companyDate },
    });
  }
}

// Older templates: the property box and the purchaser list.
function drawProperty(R) {
  const p = R.data.property;
  const rows = [
    ['Project', p.projectName],
    ['Model', p.model],
    ['Lot', p.lotNumber],
    ['Address', p.address],
    ['Closing date', fmtDate(p.closingDate)],
  ]
    .filter(([, v]) => S(v).trim())
    .map(([term, text]) => ({ term, text }));
  if (!rows.length) return;
  rootBlock(R, { type: 'rows', rows }, null);
}

function drawPurchasers(R) {
  const items = R.data.purchasers.map((p) => (p.email ? `${p.name || p.email} (${p.email})` : p.name)).filter(Boolean);
  if (items.length) rootBlock(R, { type: 'bullets', items }, null);
}

// ---- Root flow ----------------------------------------------------------------

// The height a heading must keep with it (the start of what follows).
function leadOf(R, next) {
  if (!next) return 0;
  switch (next.type) {
    case 'para':
      return Math.min(innerBlock(R, next, { x: 0, y: 0, w: R.w, draw: false }), 34);
    case 'rows':
      return rowHeight(R, next.rows[0], R.w, termWidth(R.w));
    case 'bullets':
    case 'steps':
    case 'note':
      return Math.min(innerBlock(R, next, { x: 0, y: 0, w: R.w, draw: false }), 60);
    case 'box': {
      const h = boxHeight(R, next);
      return h <= pageBody() ? h : 40;
    }
    case 'tag':
      if (next.name === 'packages') return Math.min(packagesHeight(R), pageBody() - 40);
      if (next.name === 'signatures') return heightOf(R, signaturesIntro(R), { size: 9.5, width: R.w }) + 10 + SIGNATURE_BLOCK_HEIGHT;
      return 30;
    default:
      return 0;
  }
}

function rootBlock(R, b, next, { numbered = true } = {}) {
  const { doc } = R;
  switch (b.type) {
    case 'heading': {
      let text = b.text;
      if (b.level === 2 && numbered && !/^\d+[.)]?\s/.test(text)) {
        R.section += 1;
        text = `${R.section}.  ${text}`;
      }
      const before = atTop(R) ? 0 : b.level === 2 ? 14 : b.level === 1 ? 16 : 10;
      const h = innerBlock(R, { ...b, text }, { x: 0, y: 0, w: R.w, draw: false });
      ensure(R, before + h + leadOf(R, next));
      R.y += atTop(R) ? 0 : before;
      R.y += innerBlock(R, { ...b, text }, { x: MARGIN, y: R.y, w: R.w });
      return;
    }
    case 'para': {
      // Paragraphs flow across pages; never leave a lone first line at the bottom.
      const font = b.bold ? F.bold : F.regular;
      const lineH = BODY * 1.16 + LINE_GAP;
      const own = heightOf(R, b.text, { font, width: R.w });
      // A lead-in ("Charges that may apply later…:") stays on the page with
      // the start of what it introduces, like a heading.
      const lead = next && /:\s*$/.test(clean(b.text)) ? leadOf(R, next) : 0;
      if (lead && own + 7 + lead <= pageBody() && R.y + own + 7 + lead > bottomOf(R)) newPage(R);
      else if (R.y + Math.min(own, lineH * 2) > bottomOf(R)) newPage(R);
      doc.font(font).fontSize(BODY).fillColor(INK).text(clean(b.text), MARGIN, R.y, { width: R.w, lineGap: LINE_GAP });
      R.page = doc.bufferedPageRange().count - 1;
      R.y = doc.y + 7;
      return;
    }
    case 'rows': {
      const termW = termWidth(R.w);
      b.rows.forEach((row, i) => {
        const h = rowHeight(R, row, R.w, termW);
        const fresh = R.y + h > bottomOf(R);
        ensure(R, h);
        drawRow(R, row, { x: MARGIN, y: R.y, w: R.w, termW, first: i === 0 || fresh });
        R.y += h;
      });
      R.y += 8;
      return;
    }
    case 'bullets':
    case 'steps': {
      // One item at a time so a long list can break between items.
      b.items.forEach((item, i) => {
        const one = { type: b.type, items: [item] };
        const h = innerBlock(R, one, { x: 0, y: 0, w: R.w, draw: false });
        if (h > pageBody()) {
          rootBlock(R, { type: 'para', text: b.type === 'steps' ? `${item.n}. ${item.text}` : `• ${item}` }, null);
          return;
        }
        ensure(R, h);
        R.y += innerBlock(R, one, { x: MARGIN, y: R.y, w: R.w }) - (i === b.items.length - 1 ? 0 : 3.5);
      });
      return;
    }
    case 'note': {
      const h = innerBlock(R, b, { x: 0, y: 0, w: R.w, draw: false });
      if (h > pageBody()) return rootBlock(R, { type: 'para', text: b.text }, null);
      ensure(R, h);
      R.y += innerBlock(R, b, { x: MARGIN, y: R.y, w: R.w });
      return;
    }
    case 'box':
      return drawBox(R, b);
    case 'statement':
      return drawStatement(R, b);
    case 'pagebreak':
      if (!atTop(R)) newPage(R);
      return;
    case 'tag':
      if (b.name === 'packages') return drawPackages(R);
      if (b.name === 'signatures') return drawSignatures(R);
      if (b.name === 'property') return drawProperty(R);
      if (b.name === 'purchasers') return drawPurchasers(R);
      return; // unknown tags print nothing
    default:
  }
}

// The plan table and the signatures are fixed parts: a template that lost
// them still gets them, at the end.
function withFixedParts(blocks, data) {
  const out = blocks.slice();
  const has = (name) => out.some((b) => b.type === 'tag' && b.name === name);
  if (!has('packages')) {
    out.push({ type: 'heading', level: 2, text: data.packages.length > 1 ? 'Your plan choice' : 'Your plan' });
    out.push({ type: 'tag', name: 'packages' });
  }
  if (!has('signatures')) {
    out.push({ type: 'heading', level: 2, text: 'Signatures' });
    out.push({ type: 'tag', name: 'signatures' });
  }
  return out;
}

function drawChrome(R) {
  const { doc, theme, data } = R;
  const range = doc.bufferedPageRange();
  const left = data.brand.legalName || data.brand.companyName || '';
  for (let i = range.start; i < range.start + range.count; i += 1) {
    doc.switchToPage(i);
    // Writing inside the bottom margin would make pdfkit add a page.
    const bottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    if (i > range.start) doc.rect(0, 0, doc.page.width, 4).fill(theme.primary);
    const y = doc.page.height - 40;
    doc.rect(MARGIN, y - 8, R.w, 0.6).fill(RULE);
    const right = `${data.number ? `Agreement ${data.number}` : 'Draft agreement'} · page ${i - range.start + 1} of ${range.count}`;
    putLine(R, left, { x: MARGIN, y, width: R.w / 2, size: 8, color: MUTED });
    putLine(R, right, { x: MARGIN + R.w / 2, y, width: R.w / 2, size: 8, color: MUTED, align: 'right' });
    doc.page.margins.bottom = bottom;
  }
}

/**
 * Render the PDF.
 * @param {ReturnType<typeof agreementData>} data
 * @param {{compress?: boolean}} [opts] compress:false keeps text streams readable (tests grep anchors)
 * @returns {Promise<Buffer>} starts with "%PDF"
 * @throws contractError('statement_overflow', …, {status: 409}) (rejects) when
 *   the statutory statement cannot be printed whole on page 2
 */
function buildAgreementPdf(data, { compress = true } = {}) {
  return new Promise((resolve, reject) => {
    const d = { brand: {}, client: { label: '', addressLines: [] }, purchasers: [], packages: [], signers: [], blocks: [], ...data };
    const doc = new PDFDocument({
      size: 'LETTER',
      margins: { top: TOP, bottom: BOTTOM, left: MARGIN, right: MARGIN },
      compress,
      bufferPages: true,
      info: {
        Title: `${d.title || TITLE}${d.number ? ` ${d.number}` : ''}`,
        Author: d.brand.legalName || d.brand.companyName || '',
        Subject: d.number || '',
      },
    });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    try {
      const R = {
        doc,
        data: d,
        theme: makeTheme(d.brand),
        page: 0,
        y: TOP,
        w: doc.page.width - MARGIN * 2,
        section: 0,
      };
      drawFirstPage(R);
      const blocks = withFixedParts(d.blocks || [], d);
      blocks.forEach((b, i) => rootBlock(R, b, blocks[i + 1]));
      drawChrome(R);
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

// ---------------------------------------------------------------------------
// Convenience: contract → PDF
// ---------------------------------------------------------------------------

// Lazy requires keep this module (and its tests) free of Mongo; nothing here
// touches the database unless it is connected.
function dbReady() {
  const mongoose = require('mongoose');
  return Boolean(mongoose.connection && mongoose.connection.readyState === 1);
}

async function loadSetting() {
  if (!dbReady()) return null;
  try {
    return plain(await require('../../models/Setting').getSingleton());
  } catch (err) {
    console.warn('[contracts] settings unavailable for the agreement PDF:', err.message);
    return null;
  }
}

// The 'agreement' template (stored or default); null when disabled or the
// template store fails → the code default.
async function loadAgreementTemplate() {
  try {
    const t = await require('./templates').getTemplate('agreement');
    return t && t.enabled ? t : null;
  } catch (err) {
    console.warn('[contracts] agreement template unavailable, using the default agreement:', err.message);
    return null;
  }
}

async function loadLogo(setting) {
  try {
    return await require('./templates').loadLogo(setting);
  } catch (err) {
    console.warn('[contracts] logo unavailable for the agreement PDF:', err.message);
    return null;
  }
}

/**
 * Convenience: agreementData(contract, {termsVersion: opts.termsVersion, else
 * for a draft the version it will be sent with (envelopeSync.sendSnapshot),
 * else contract.termsVersion || Setting.alarm.termsVersion, template: the
 * 'agreement' template, setting, priceTable, logo}) → buildAgreementPdf. Used
 * by the preview routes and envelopeSync.sendContract.
 *
 * Price table (see the header): a DRAFT prints its offer at today's prices
 * and freezes the rows on the contract (freezePriceTable, skipped with
 * freeze:false or without a database); any other contract prints its frozen
 * table. The rows are also handed to opts.onPriceTable(rows, {fresh, frozen})
 * — frozen = this render wrote them on the draft — for callers that must not
 * go on without them (the send).
 * @param {object} contract
 * @param {{signers?: import('./signers').SignerSpec[], termsVersion?: string, setting?: object,
 *   template?: object|null, priceTable?: Array<object>, freeze?: boolean, logo?: Buffer|null,
 *   onPriceTable?: (rows: Array<object>, info: {fresh: boolean, frozen: boolean}) => void}} [opts]
 *   template:null = the code default agreement
 * @returns {Promise<Buffer>}
 * @throws statement_overflow (409), invalid_package, no_signer_email
 */
async function renderAgreementForContract(contract, opts = {}) {
  let c = plain(contract) || {};
  let setting = opts.setting || null;
  if (!setting) setting = (await loadSetting()) || {};
  let termsVersion = opts.termsVersion || '';
  if (!termsVersion && (!c.status || c.status === 'draft')) {
    // A draft prints the version it will be sent with (R4-10): once the new
    // agreement is published that is the published version, whatever the
    // draft was stamped with when it was created (envelopeSync.sendSnapshot,
    // the same rule the send and a recorded paper copy apply).
    termsVersion = require('./envelopeSync').sendSnapshot(c, setting.alarm || {}).termsVersion || '';
    if (termsVersion) c = { ...c, termsVersion };
  }
  if (!termsVersion) termsVersion = c.termsVersion || '';
  if (!termsVersion) termsVersion = (setting.alarm && setting.alarm.termsVersion) || '';
  const template = opts.template === undefined ? await loadAgreementTemplate() : opts.template;
  const table = priceTableFor(c, opts);
  let frozen = false;
  if (table.fresh && opts.freeze !== false && c._id) frozen = await freezePriceTable(c._id, table.rows);
  if (typeof opts.onPriceTable === 'function') opts.onPriceTable(table.rows, { fresh: table.fresh, frozen });
  const logo = opts.logo !== undefined ? opts.logo : await loadLogo(setting);
  return buildAgreementPdf(agreementData(c, { termsVersion, signers: opts.signers, template, setting, priceTable: table.rows, logo }));
}

module.exports = {
  ANCHORS,
  TERMS,
  TITLE,
  EQUIPMENT_TEXT,
  EQUIPMENT_PRICE_NOTE,
  SIGNATURE_BLOCK_HEIGHT,
  planAnchor,
  packageChoiceText,
  builtinTerms,
  parseAgreementText,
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
  // direct agreements: the details as printed (pure)
  printedSigning,
  FILL_IN,
  TITLE_FILL_IN,
  _deps: deps,
};
