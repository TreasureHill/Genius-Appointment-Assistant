const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mongoose = require('mongoose');
const { contractError } = require('./errors');
const { joinNames } = require('../templateRender');
const { alarmDefaultsFor } = require('./alarmAccount');
const { PERSON_ACTORS, secretBox } = require('./codes');

// The generated homeowner documents of an alarm monitoring contract — the
// customer CODE SHEET (one confidential page: account, code words, panel PINs,
// emergency call list), the WELCOME PACKET (cover, next steps, alarms, care,
// who to call) and the PROOF OF MONITORING letter (on demand, never stored) —
// plus the completion tail that gives a signed contract its account number,
// defaults and codes.
// Design: docs/alarm-monitoring-v2-design.md §1 C, §4.3, §4.6;
// docs/clients-portal-design.md §4.6, §8.5.
//
// Owners: S3 (block builders, logo, rendering: renderGenerated,
// renderCodeSheet, renderWelcomePacket, renderProofOfMonitoring), S2 (the
// completion tail, stored copies and the welcome packet send).
// Tests: contractDocuments.test.js.
//
// How a document is made: this module builds the BLOCK DATA (the label/value
// rows, the code-word callouts, the PIN table …) through
// templates.defaultBlocks, from the contract with the completion-time defaults
// filled in, the settings brand and the decrypted codes; templates.renderDocument
// loads the editable DocumentTemplate (placeholders + [[block]] tags), renders
// the text and hands both to documentPdf. The block builders are pure.
//
// Invariants:
//  - codes reach a PDF only through the code sheet; the welcome packet never
//    sees them (buildWelcomePacketBlocks has no codewords / usercodes)
//  - rendering a code sheet for a PERSON (actor 'user' / 'homeowner') is an
//    audited reveal: codes_viewed { version, via: 'code_sheet' } +
//    alarm.codesViewedAt/By, on top of document_generated { kind, stored };
//    only an unattended system render passes audit:false. Values are never
//    in any event
//  - a code sheet needs the account number AND the codes (invalid_state
//    otherwise): a sheet printed with blanks is not a deliverable
//  - label/value grids drop blank rows (no "Monitoring account —" on a
//    customer-facing page); the welcome packet shows what is known
//  - the logo is the uploaded brand asset when it is a PNG/JPEG; an uploaded
//    asset pdfkit cannot draw (SVG) means NO logo (documentPdf prints the
//    company name) — never another company's bundled shield; the bundled
//    Apex PNG is used only when no custom asset is configured
//  - stored copies are ContractDocument singletons (kind code_sheet /
//    welcome_packet, envelopeId '') upserted like envelopeSync's DocuSign
//    documents; alarm.documents.* points at them
//  - the stored CODE SHEET is encrypted at rest (ContractDocument.encrypted:
//    data = codes.secretBox box of the base64 PDF; size / sha256 describe the
//    plaintext), so a Mongo dump is as useless as the AlarmSecret box without
//    APP_ENCRYPTION_KEY; readers (admin + portal downloads, the packet email)
//    go through openDocumentData(), which decrypts only when `encrypted`
//  - sendWelcomePacket is CLAIM-THEN-CONFIRM: it claims
//    alarm.documents.welcomePacketClaimedAt (stale after 10 min, the same rule
//    as envelope.completionClaimedAt; attempts counted, bounded by
//    MAX_WELCOME_PACKET_ATTEMPTS) and writes welcomePacketSentAt only once the
//    email really went out; a failure or a crash mid-send leaves SentAt null
//    (the claim is released / goes stale) and workers/contractTailWorker
//    retries, so an activation webhook replay never emails twice and a
//    restart during the render never loses the packet for good
//  - onContractCompleted never throws: every step is try/catch + warn, and it
//    steps aside (skipped 'db_not_connected') when mongoose is not connected,
//    which is how the stubbed-model tests of envelopeSync keep running
//  - templates / documentPdf / emails are OTHER tracks' modules: required
//    lazily; a missing module answers contractError('not_available') or
//    { ok:false, skipped:'not_available' }, never a crash

const GENERATED_KINDS = Object.freeze({
  code_sheet: Object.freeze({
    kind: 'code_sheet',
    templateKey: 'code_sheet',
    ref: 'codeSheet',
    generatedAtField: 'codeSheetGeneratedAt',
    suffix: 'code-sheet',
    label: 'Code sheet',
    needsCodes: true,
    encrypt: true, // the PINs and code phrases are on it
  }),
  welcome_packet: Object.freeze({
    kind: 'welcome_packet',
    templateKey: 'welcome_packet',
    ref: 'welcomePacket',
    generatedAtField: 'welcomePacketGeneratedAt',
    suffix: 'welcome-packet',
    label: 'Welcome packet',
    needsCodes: false,
    encrypt: false,
  }),
});

// Welcome packet send claim (see the header).
const WELCOME_PACKET_CLAIM_STALE_MS = 10 * 60 * 1000;
const MAX_WELCOME_PACKET_ATTEMPTS = 5;
const DOCS = 'alarm.documents';

// Same defaults as Setting.alarm.brand; a blank brand field falls back here.
const DEFAULT_BRAND = Object.freeze({
  companyName: 'Apex Surveillance',
  legalName: 'Apex Surveillance',
  tagline: 'Professional alarm monitoring',
  monitoringCentreName: 'Apex Monitoring',
  phone: '1-844-420-APEX (2739)',
  phoneDigits: '18444202739',
  email: 'Info@apexsurveillance.com',
  website: 'apexsurveillance.com',
  address: '',
  emergencyNumber: '911',
  primaryColor: '#F5A800',
  darkColor: '#0B0B0B',
  emailFromName: '',
  logoAsset: '',
  portalTitle: 'Homeowner portal',
});

const BUNDLED_LOGO = path.join(__dirname, '../../assets/apex-logo.png');

const deps = {
  AlarmContract: () => require('../../models/AlarmContract'),
  ContractDocument: () => require('../../models/ContractDocument'),
  BrandAsset: () => require('../../models/BrandAsset'),
  getSetting: () => require('../../models/Setting').getSingleton(),
  logContractEvent: (ev) => require('./eventLogger').logContractEvent(ev),
  codes: () => require('./codes'),
  alarmAccount: () => require('./alarmAccount'),
  // The PINs generated codes avoid (completion tail, §4.2).
  excludeSetFor: (c) => require('./setupRules').excludeSetFor(c),
  emails: () => require('./emails'),
  templates: () => require('./templates'), // S2a
  branding: () => require('./branding'), // S1 (optional)
  logo: (setting) => loadLogo(setting),
  dbReady: () => mongoose.connection.readyState === 1,
  now: () => new Date(),
};

const plainObj = (doc) => (doc && typeof doc.toObject === 'function' ? doc.toObject() : doc);
const idOf = (c) => (c && c._id ? c._id : c);
const blank = (v) => v == null || String(v).trim() === '';
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const toBuffer = (d) => (Buffer.isBuffer(d) ? d : Buffer.from(d.buffer || d));
const looksLikePdf = (buf) => Buffer.isBuffer(buf) && buf.length > 4 && buf.subarray(0, 5).toString('latin1') === '%PDF-';
const isMissingModule = (err, name) => Boolean(err && err.code === 'MODULE_NOT_FOUND' && new RegExp(name).test(String(err.message)));

function notAvailable(message) {
  return contractError('not_available', message, { status: 503 });
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Setting → the brand with blanks filled from DEFAULT_BRAND (pure). */
function brandOf(setting) {
  const s = plainObj(setting) || {};
  const b = (s.alarm && s.alarm.brand) || {};
  const out = { ...DEFAULT_BRAND };
  for (const k of Object.keys(DEFAULT_BRAND)) if (!blank(b[k])) out[k] = String(b[k]).trim();
  return out;
}

// "Apex Surveillance" → "Apex" for the emergency bar ("Apex 1-844-…").
function shortBrandName(companyName) {
  return String(companyName || '').trim().split(/\s+/)[0] || '';
}

// Date-only values are stored at 12:00 UTC; print the day in UTC so it never
// shifts ("December 13, 2026", like the agreement PDF).
function fmtDateOnly(d) {
  if (!d) return '';
  const date = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-CA', { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' });
}

/**
 * "Jordan Example", "Jordan and Casey Example" (shared surname collapsed) or
 * "Jordan Example and Sam Lee" (pure). Mirrors the homeowner.name rule of the
 * placeholder context (§4.2).
 */
function homeownerName(purchasers) {
  const names = (purchasers || []).map((p) => String((p && p.name) || '').trim()).filter(Boolean);
  if (names.length <= 1) return names[0] || '';
  // One rule for the PDF blocks and the placeholder context: defer to
  // templates.familyNames when S2a's module is present (same surname only
  // when everything after the first name matches, duplicates listed once).
  try {
    const { familyNames } = require('./templates');
    if (typeof familyNames === 'function') return familyNames(names);
  } catch {
    /* templates module missing: fall through to the local rule */
  }
  const parts = names.map((n) => n.split(/\s+/));
  const last = parts[0].length > 1 ? parts[0][parts[0].length - 1] : '';
  const shared = Boolean(last) && parts.every((p) => p.length > 1 && p[p.length - 1].toLowerCase() === last.toLowerCase());
  if (shared) return `${joinNames(parts.map((p) => p.slice(0, -1).join(' ')))} ${last}`;
  return joinNames(names);
}

// Apply a dotted $set onto a plain clone (so the builders can show the
// completion-time defaults in a preview made before completion).
function applySet(obj, set) {
  const out = JSON.parse(JSON.stringify(obj || {}));
  for (const [p, v] of Object.entries(set || {})) {
    const keys = p.split('.');
    let cur = out;
    for (const k of keys.slice(0, -1)) {
      if (!cur[k] || typeof cur[k] !== 'object') cur[k] = {};
      cur = cur[k];
    }
    cur[keys[keys.length - 1]] = v;
  }
  return out;
}

/**
 * The contract as the completion tail will leave it (pure): blank call list,
 * system and installer filled from the purchasers and the Settings install
 * defaults (alarmAccount.alarmDefaultsFor), so a preview made before
 * completion shows what will print. A plain JSON clone.
 */
function withCompletionDefaults(contract, setting) {
  const raw = plainObj(contract) || {};
  return applySet(raw, alarmDefaultsFor(raw, plainObj(setting) || {}));
}

/**
 * All block data for a contract (pure; §8.5). The shapes come from
 * templates.defaultBlocks over the placeholder context, so a [[block]] and a
 * {{placeholder}} of the same document never disagree. `codes` adds the
 * codewords (only when a passcode is set) and usercodes blocks; without it
 * those tags render "[block not available]". Label/value grids drop blank
 * rows (no "Monitoring account —" on a customer-facing page).
 * @param {{contract: object, setting?: object, codes?: object|null}} a
 * @returns {{[tag: string]: object}} cover, account, kv, system, calllist,
 *   confidential, emergencybar, whotocall, contactcard, signoff, letterhead,
 *   proof (+ codewords, usercodes with codes)
 */
function buildBlocks({ contract, setting, codes = null }) {
  // Required directly rather than through deps.templates: the builders stay
  // pure whatever renderer a caller (or a test) injects, and the lazy require
  // keeps templates.js → contractDocuments.js load order free of cycles.
  const { buildContext, defaultBlocks } = require('./templates');
  const ctx = buildContext({ contract: withCompletionDefaults(contract, setting), setting: plainObj(setting) || {}, codes: codes || null });
  return defaultBlocks('', ctx);
}

/** Code sheet blocks (pure): confidential, account, codewords, usercodes, calllist, emergencybar (+ the shared ones). */
function buildCodeSheetBlocks({ contract, setting, codes }) {
  return buildBlocks({ contract, setting, codes: codes || null });
}

/** Welcome packet blocks (pure): cover, kv, system, contactcard, signoff … and NEVER codes. */
function buildWelcomePacketBlocks({ contract, setting }) {
  return buildBlocks({ contract, setting, codes: null });
}

// ---------------------------------------------------------------------------
// Logo
// ---------------------------------------------------------------------------

let bundledLogo; // Buffer | null, read once

function bundledLogoBuffer() {
  if (bundledLogo !== undefined) return bundledLogo;
  try {
    bundledLogo = fs.readFileSync(BUNDLED_LOGO);
  } catch (err) {
    console.warn('[contracts] bundled logo missing', err.message);
    bundledLogo = null;
  }
  return bundledLogo;
}

// pdfkit draws PNG and JPEG only.
function isPdfImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return false;
  const png = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const jpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  return png || jpeg;
}

// "Draw no logo" sentinel. templates.renderDocument treats a null logo as
// "load the default yourself" (which would bring the bundled shield back), while
// documentPdf treats an empty Buffer as nothing to draw and prints the company
// name instead — exactly what a brand with an undrawable (SVG) upload needs.
const NO_LOGO = Buffer.alloc(0);

const warned = new Set();
function warnOnce(key, ...args) {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn('[contracts]', ...args);
}

// An uploaded asset pdfkit cannot draw: the documents go out without a logo
// (never with the bundled Apex one — that would be another company's brand).
function undrawableAsset(contentType) {
  warnOnce(
    `logo-type:${contentType || 'unknown'}`,
    `the uploaded logo (${contentType || 'unknown type'}) cannot be drawn in a PDF; the code sheet and welcome packet print the company name instead — upload a PNG or JPEG to show the logo`
  );
  return NO_LOGO;
}

/**
 * The logo for the PDFs:
 *  1. S1's branding.getLogo() → { buffer, contentType, source: 'asset'|'bundled' }:
 *     a custom asset is used when it is PNG/JPEG, else NO_LOGO (no wrong-brand
 *     fallback); 'bundled' = the Apex PNG;
 *  2. without S1's module: the BrandAsset named by brand.logoAsset, same rule;
 *  3. the bundled PNG only when no custom asset is configured.
 * Never throws; null only when even the bundled file is missing.
 * @returns {Promise<Buffer|null>}
 */
async function loadLogo(setting) {
  const s = plainObj(setting) || {};
  const brand = (s.alarm && s.alarm.brand) || {};
  try {
    const branding = deps.branding();
    if (branding && typeof branding.getLogo === 'function') {
      const logo = await branding.getLogo();
      if (logo && logo.source === 'asset') {
        const b = toBuffer(logo.buffer);
        return isPdfImage(b) ? b : undrawableAsset(logo.contentType);
      }
      if (logo && isPdfImage(logo.buffer)) return logo.buffer; // the bundled PNG
    } else if (branding && typeof branding.getLogoBuffer === 'function') {
      // Older loader shape: bytes only, so the source is unknown — a drawable
      // buffer is used, anything else falls through to the asset lookup.
      const b = await branding.getLogoBuffer();
      if (isPdfImage(b)) return b;
    }
  } catch (err) {
    if (!isMissingModule(err, 'branding')) console.warn('[contracts] branding logo loader failed', err.message);
  }
  if (brand.logoAsset) {
    try {
      const asset = await deps.BrandAsset().findOne({ key: brand.logoAsset }).lean();
      if (asset && asset.data) {
        const b = toBuffer(asset.data);
        return isPdfImage(b) ? b : undrawableAsset(asset.contentType);
      }
    } catch (err) {
      console.warn('[contracts] brand logo unavailable, using the bundled one', err.message);
    }
  }
  return bundledLogoBuffer();
}

// ---------------------------------------------------------------------------
// Rendering (through S2a's templates)
// ---------------------------------------------------------------------------

function templatesModule() {
  let mod;
  try {
    mod = deps.templates();
  } catch (err) {
    if (isMissingModule(err, 'templates')) throw notAvailable('Document templates are not installed yet');
    throw err;
  }
  if (!mod || typeof mod.renderDocument !== 'function') throw notAvailable('Document templates are not installed yet');
  return mod;
}

function specFor(kind) {
  // Own keys only: 'constructor' / 'toString' are not document kinds.
  const spec = typeof kind === 'string' && Object.prototype.hasOwnProperty.call(GENERATED_KINDS, kind) ? GENERATED_KINDS[kind] : null;
  if (!spec) throw contractError('validation_failed', `Unknown document kind "${String(kind).slice(0, 40)}"`, { field: 'kind' });
  return spec;
}

async function loadContract(contract) {
  if (contract && typeof contract === 'object' && contract._id && contract.purchasers) return plainObj(contract);
  const c = await deps.AlarmContract().findById(idOf(contract)).lean();
  if (!c) throw contractError('not_found', 'Contract not found');
  return c;
}

// The request details an audit event may carry (the routes' clientMeta(req):
// IP and browser), cut to the same lengths; anything else is dropped.
function requestMeta(meta) {
  const m = meta && typeof meta === 'object' ? meta : {};
  const out = {};
  if (m.ip) out.ip = String(m.ip).slice(0, 64);
  if (m.userAgent) out.userAgent = String(m.userAgent).slice(0, 200);
  return out;
}

/**
 * Render one generated document to a PDF Buffer. Nothing is stored.
 * A code sheet needs the codes and the account number; when a person asks for
 * it the reveal is audited (codes_viewed via 'code_sheet', with the request's
 * IP and browser from `meta`).
 * @param {'code_sheet'|'welcome_packet'} kind
 * @param {string|object} contract id or lean contract
 * @param {{actor?: string, actorName?: string, log?: boolean, verbal?: boolean, meta?: {ip?: string, userAgent?: string}}} [opts]
 *   log:false when the caller stores (and logs) it; verbal:false leaves the
 *   spoken words (passcode, duress word) off a code sheet (§4.6 `?verbal=0`);
 *   meta = the routes' clientMeta(req), for the audit events
 * @throws not_found | invalid_state (code sheet without codes / account) | not_available (templates missing)
 */
async function renderGenerated(kind, contract, { actor = 'system', actorName = '', log = true, verbal = true, meta = null } = {}) {
  const spec = specFor(kind);
  const c = await loadContract(contract);
  const setting = plainObj(await deps.getSetting());
  let codes = null;
  if (spec.needsCodes) {
    // Gate before the reveal: a refused render must not log a codes_viewed
    // the person never got.
    if (blank(c.alarm && c.alarm.accountNumber)) {
      throw contractError('invalid_state', 'Assign the monitoring account number before printing the code sheet');
    }
    try {
      codes = await deps.codes().revealCodes(c._id, { actor, actorName, audit: false, via: 'code_sheet' });
    } catch (err) {
      if (err && err.code === 'not_found') throw contractError('invalid_state', 'Generate the panel codes before printing the code sheet');
      throw err;
    }
    // A person asked for it: the reveal is audited with who, how and from
    // where (the IP and browser of the request, as the reveal route does).
    if (PERSON_ACTORS.has(actor)) {
      await deps.codes().auditCodesViewed(c._id, { actor, actorName, via: 'code_sheet', version: codes && codes.version, meta: requestMeta(meta) });
    }
    // Without the spoken words the sheet can be kept by the panel: the PINs
    // stay, the passcode and duress word are never drawn (the template's
    // {{#if codes.passcode}} section and the codewords block both go).
    if (codes && verbal === false) codes = { ...codes, passcode: '', duressPhrase: '' };
  }
  const templates = templatesModule();
  // The placeholders and the blocks both see the completion-time defaults.
  const filled = withCompletionDefaults(c, setting);
  const blocks = buildBlocks({ contract: filled, setting, codes });
  const logo = await deps.logo(setting);
  const pdf = await templates.renderDocument(spec.templateKey, { contract: filled, setting, codes, blocks, logo, data: {} });
  if (!Buffer.isBuffer(pdf) || !pdf.length) throw contractError('invalid_document', `${spec.label} came back empty`);
  if (log) {
    await deps.logContractEvent({
      contract: c,
      type: 'document_generated',
      actor,
      actorName,
      message: `${spec.label} generated (not stored)`,
      // The audit says whether the spoken words were printed.
      meta: { kind, stored: false, ...(spec.needsCodes && verbal === false ? { verbal: false } : {}), ...requestMeta(meta) },
    });
  }
  return pdf;
}

/**
 * Code sheet PDF (audited reveal for a person actor; logs document_generated).
 * @param {string|object} contract id or lean contract
 * @param {{actor?: string, actorName?: string, log?: boolean, verbal?: boolean, meta?: object}} [opts]
 *   verbal:false = no spoken words; meta = clientMeta(req) (IP, browser) for the audit
 * @returns {Promise<Buffer>}
 */
function renderCodeSheet(contract, opts = {}) {
  return renderGenerated('code_sheet', contract, opts);
}

/**
 * Welcome packet PDF (no codes).
 * @returns {Promise<Buffer>}
 */
function renderWelcomePacket(contract, opts = {}) {
  return renderGenerated('welcome_packet', contract, opts);
}

// Statuses under which the monitoring centre is watching the property (a past
// due account is still monitored; the letter never mentions billing).
const MONITORED_STATUSES = new Set(['active', 'past_due']);

/**
 * Proof of monitoring letter (§8.5; template `proof_of_monitoring`): made on
 * demand, never stored. Only for a current, monitored contract with an
 * account number and a monitoring start date: anything else would be a letter
 * an insurer could rely on wrongly.
 * @param {string|object} contract id or lean contract
 * @param {{actor?: string, actorName?: string, log?: boolean, meta?: object}} [opts] meta = clientMeta(req) for the event
 * @returns {Promise<Buffer>}
 * @throws not_found | invalid_state | not_available (templates missing)
 */
async function renderProofOfMonitoring(contract, { actor = 'system', actorName = '', log = true, meta = null } = {}) {
  const c = await loadContract(contract);
  if (!MONITORED_STATUSES.has(c.status) || c.isCurrent === false) {
    throw contractError('invalid_state', 'A proof of monitoring letter is only available for an active, monitored contract');
  }
  if (blank(c.alarm && c.alarm.accountNumber)) {
    throw contractError('invalid_state', 'Assign the monitoring account number before printing a proof of monitoring letter');
  }
  if (!c.monitoringStartedAt) {
    throw contractError('invalid_state', 'Mark monitoring live before printing a proof of monitoring letter');
  }
  const setting = plainObj(await deps.getSetting());
  const templates = templatesModule();
  const filled = withCompletionDefaults(c, setting);
  const blocks = buildBlocks({ contract: filled, setting, codes: null });
  const logo = await deps.logo(setting);
  const pdf = await templates.renderDocument('proof_of_monitoring', { contract: filled, setting, codes: null, blocks, logo, data: {} });
  if (!Buffer.isBuffer(pdf) || !pdf.length) throw contractError('invalid_document', 'Proof of monitoring came back empty');
  if (log) {
    await deps.logContractEvent({
      contract: c,
      type: 'document_generated',
      actor,
      actorName,
      message: 'Proof of monitoring generated (not stored)',
      meta: { kind: 'proof_of_monitoring', stored: false, ...requestMeta(meta) },
    });
  }
  return pdf;
}

/**
 * The bytes to store for a generated document (pure given the key): the PDF
 * itself, or for an encrypting kind (code sheet) the secretBox ciphertext of
 * its base64 — `encrypted` tells readers which.
 * @returns {{data: Buffer, encrypted: boolean}}
 */
function sealDocumentData(kind, buffer) {
  const spec = specFor(kind);
  if (!spec.encrypt) return { data: buffer, encrypted: false };
  // The same box (and key) as AlarmSecret: codes.secretBox, AES-256-GCM.
  const box = secretBox.encrypt(buffer.toString('base64'));
  return { data: Buffer.from(box, 'utf8'), encrypted: true };
}

/**
 * The PLAINTEXT bytes of a stored ContractDocument (lean row with `data`):
 * decrypts when the row says `encrypted`, passes anything else through. The
 * one way to read document bytes — the download routes and the packet email
 * use it, so a plain row and an encrypted one are the same to them.
 * @returns {Buffer|null} null for a row without data
 * @throws not_available (503) when the box cannot be opened (another
 *   APP_ENCRYPTION_KEY, or a tampered row) — never the raw crypto error
 */
function openDocumentData(doc) {
  if (!doc || !doc.data) return null;
  const raw = toBuffer(doc.data);
  if (!doc.encrypted) return raw;
  let plain;
  try {
    plain = secretBox.decrypt(raw.toString('utf8'));
  } catch (err) {
    throw contractError('not_available', 'This document cannot be opened: it was encrypted with a different APP_ENCRYPTION_KEY (or the stored copy is damaged). Generate it again.', { status: 503, cause: err.message });
  }
  return Buffer.from(plain, 'base64');
}

/**
 * Upsert the stored copy (ContractDocument singleton, source 'generated') and
 * point alarm.documents.<ref> at it. Logs document_generated {kind, documentId,
 * sha256, size, stored:true}, plus the request's IP and browser when `meta`
 * (the routes' clientMeta(req)) carries them. The code sheet is stored encrypted
 * (sealDocumentData); size / sha256 always describe the plaintext PDF.
 * @returns {Promise<object>} the ContractDocument without `data`
 * @throws not_found | invalid_document | document_too_large
 */
async function storeGeneratedDocument(contract, kind, buffer, { actor = 'system', actorName = '', log = true, meta = null } = {}) {
  const spec = specFor(kind);
  const ContractDocument = deps.ContractDocument();
  const AlarmContract = deps.AlarmContract();
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw contractError('invalid_document', `${spec.label} is empty`);
  if (buffer.length > ContractDocument.MAX_BYTES) throw contractError('document_too_large', `${spec.label} is larger than 15 MB`);
  if (!looksLikePdf(buffer)) throw contractError('invalid_document', `${spec.label} is not a PDF`);
  const c = await AlarmContract.findById(idOf(contract)).select('number lot project').lean();
  if (!c) throw contractError('not_found', 'Contract not found');
  const now = deps.now();
  const sealed = sealDocumentData(kind, buffer);
  const doc = await ContractDocument.findOneAndUpdate(
    { contract: c._id, envelopeId: '', kind, singleton: true },
    {
      $set: {
        source: 'generated',
        filename: `${c.number || c._id}-${spec.suffix}.pdf`,
        contentType: 'application/pdf',
        data: sealed.data,
        encrypted: sealed.encrypted,
        size: buffer.length,
        sha256: sha256(buffer),
        uploadedBy: actorName || '',
      },
      $setOnInsert: { contract: c._id, envelopeId: '', kind, singleton: true },
    },
    { upsert: true, new: true, projection: { data: 0 } }
  ).lean();
  await AlarmContract.updateOne(
    { _id: c._id },
    { $set: { [`alarm.documents.${spec.ref}`]: doc._id, [`alarm.documents.${spec.generatedAtField}`]: now } }
  );
  if (log) {
    await deps.logContractEvent({
      contract: c,
      type: 'document_generated',
      actor,
      actorName,
      message: `${spec.label} generated and stored`,
      meta: { kind, documentId: String(doc._id), sha256: doc.sha256, size: doc.size, stored: true, ...requestMeta(meta) },
    });
  }
  return doc;
}

/**
 * Render (+ store unless store:false) one document. One document_generated
 * event either way. A code sheet is never stored (§4.6: generated on demand,
 * each generation audited), whatever `store` says. meta = clientMeta(req)
 * (IP, browser) for the code sheet's codes_viewed and the event.
 * @returns {Promise<{buffer: Buffer, document: object|null}>}
 */
async function generateDocument(contract, kind, { actor = 'system', actorName = '', store = true, meta = null } = {}) {
  const keep = Boolean(store) && kind !== 'code_sheet';
  const buffer = await renderGenerated(kind, contract, { actor, actorName, log: !keep, meta });
  const document = keep ? await storeGeneratedDocument(contract, kind, buffer, { actor, actorName, meta }) : null;
  return { buffer, document };
}

// ---------------------------------------------------------------------------
// Welcome packet email
// ---------------------------------------------------------------------------

/**
 * Pure: the claim filter for an automatic welcome packet send at `now` —
 * never sent, and not claimed (or claimed longer than the stale window ago by
 * a run that must have crashed). Shared with the tail worker's retry query.
 */
function welcomePacketClaimFilter(now, { maxAttempts = MAX_WELCOME_PACKET_ATTEMPTS } = {}) {
  const stale = new Date(now.getTime() - WELCOME_PACKET_CLAIM_STALE_MS);
  return {
    [`${DOCS}.welcomePacketSentAt`]: null,
    [`${DOCS}.welcomePacketAttempts`]: { $not: { $gte: maxAttempts } },
    $or: [{ [`${DOCS}.welcomePacketClaimedAt`]: null }, { [`${DOCS}.welcomePacketClaimedAt`]: { $lt: stale } }],
  };
}

/**
 * Email the welcome packet (kind 'welcome_packet', PDF attached). Uses the
 * stored packet when there is one, else generates and stores it.
 *
 * Claim-then-confirm (see the header): unless force (staff resend), the send
 * first claims alarm.documents.welcomePacketClaimedAt (+1 attempt; refused
 * once SentAt is set, while a fresh claim is held, or after
 * MAX_WELCOME_PACKET_ATTEMPTS); welcomePacketSentAt is written only after the
 * email went out; a failure releases the claim (and records LastError) so the
 * tail worker can try again. 'resend_not_configured' (Alarm Monitoring email
 * goes through Resend only) is not a failed try: the attempt is given back
 * before the claim is released, so the cap is kept for real failures and the
 * packet goes out once Resend is set up. Never throws.
 * @param {string|object} contract id or lean contract
 * @param {{actor?: string, actorName?: string, force?: boolean, meta?: object}} [opts]
 *   meta = the staff route's clientMeta(req): a packet generated for the send
 *   logs its document_generated with the IP and browser
 * @returns {Promise<{ok: boolean, skipped?: 'already_sent'|'claimed'|'too_many_attempts'|'not_available'|string,
 *   error?: string, messageId?: string, attempts?: number}>}
 */
async function sendWelcomePacket(contract, { actor = 'system', actorName = '', force = false, meta = null } = {}) {
  const AlarmContract = deps.AlarmContract();
  const c = await AlarmContract.findById(idOf(contract)).lean();
  if (!c) return { ok: false, error: 'not_found' };
  const now = deps.now();
  const docs = (c.alarm && c.alarm.documents) || {};
  let attempts = (docs.welcomePacketAttempts || 0) + 1;
  if (!force) {
    const claimed = await AlarmContract.findOneAndUpdate(
      { _id: c._id, ...welcomePacketClaimFilter(now) },
      { $set: { [`${DOCS}.welcomePacketClaimedAt`]: now }, $inc: { [`${DOCS}.welcomePacketAttempts`]: 1 } },
      { new: true, projection: { _id: 1, [DOCS]: 1 } }
    ).lean();
    if (!claimed) {
      if (docs.welcomePacketSentAt) return { ok: false, skipped: 'already_sent' };
      if ((docs.welcomePacketAttempts || 0) >= MAX_WELCOME_PACKET_ATTEMPTS) return { ok: false, skipped: 'too_many_attempts', attempts: docs.welcomePacketAttempts };
      return { ok: false, skipped: 'claimed' };
    }
    const after = (claimed.alarm && claimed.alarm.documents) || {};
    if (after.welcomePacketAttempts != null) attempts = after.welcomePacketAttempts;
  }
  // Only OUR claim is released (compare-and-set on the claim time); a staff
  // resend holds no claim and just records why it failed.
  const release = (why) =>
    AlarmContract.updateOne(
      force ? { _id: c._id } : { _id: c._id, [`${DOCS}.welcomePacketClaimedAt`]: now },
      { $set: { ...(force ? {} : { [`${DOCS}.welcomePacketClaimedAt`]: null }), [`${DOCS}.welcomePacketLastError`]: String(why || 'send_failed').slice(0, 300) } }
    ).catch(() => {});
  const failed = (out, why) => release(why).then(() => (force ? out : { ...out, attempts }));

  try {
    let buffer = null;
    const ref = docs.welcomePacket;
    if (ref) {
      const doc = await deps.ContractDocument().findOne({ _id: ref, contract: c._id }).lean();
      if (doc && doc.data) buffer = openDocumentData(doc);
    }
    if (!buffer) ({ buffer } = await generateDocument(c, 'welcome_packet', { actor, actorName, store: true, meta }));
    const r = await deps.emails().sendContractEmail({
      contract: c,
      kind: 'welcome_packet',
      data: { accountNumber: (c.alarm && c.alarm.accountNumber) || '' },
      attachments: [{ filename: `${c.number || 'welcome'}-welcome-packet.pdf`, content: buffer, contentType: 'application/pdf' }],
      force: Boolean(force),
      actor,
      actorName,
    });
    if (r && r.ok) {
      // Confirm: the packet is out. (A staff resend refreshes the time too.)
      await AlarmContract.updateOne(
        { _id: c._id },
        { $set: { [`${DOCS}.welcomePacketSentAt`]: now, [`${DOCS}.welcomePacketClaimedAt`]: null, [`${DOCS}.welcomePacketLastError`]: '' } }
      );
      return { ok: true, messageId: r.messageId || '' };
    }
    if (r && typeof r.error === 'string' && r.error.startsWith('unknown_email_kind')) return failed({ ok: false, skipped: 'not_available' }, r.error);
    const out = { ok: false };
    if (r && r.skipped) out.skipped = r.skipped;
    if (r && r.error) out.error = r.error;
    if (!out.skipped && !out.error) out.error = 'send_failed';
    if (!force && out.skipped === 'resend_not_configured') {
      // Still ours (compare-and-set on the claim time): un-count this try.
      const back = await AlarmContract.updateOne(
        { _id: c._id, [`${DOCS}.welcomePacketClaimedAt`]: now },
        { $inc: { [`${DOCS}.welcomePacketAttempts`]: -1 } }
      ).catch(() => null);
      if (back && back.modifiedCount) attempts = Math.max(0, attempts - 1);
    }
    return failed(out, out.error || out.skipped);
  } catch (err) {
    if (err && err.code === 'not_available') return failed({ ok: false, skipped: 'not_available', error: err.message }, err.message);
    console.warn('[contracts] welcome packet failed', String(c._id), err.message);
    return failed({ ok: false, error: (err && err.message) || 'welcome_packet_failed' }, err && err.message);
  }
}

// ---------------------------------------------------------------------------
// Completion tail
// ---------------------------------------------------------------------------

/**
 * After an agreement completes (envelopeSync.completeEnvelope, after the
 * package step): assign the account number, fill the alarm defaults, generate
 * the codes when there are none — unless the homeowner sets them
 * (alarm.codesMode 'homeowner', the send snapshot of Setting.alarm.codesSource,
 * §4.1) — avoiding the PINs a stranger could guess (setupRules.excludeSetFor),
 * and start the monitoring setup: alarm.setup.status 'not_started' when it
 * has none yet (a restart that copied the codes already set
 * 'needs_confirmation', which stays). Each step is independent; failures are
 * warned about and reported, never thrown.
 * @param {string|object} contract id or lean contract
 * @returns {Promise<{ok: boolean, skipped?: string, accountNumber?: string, filled?: string[], codesGenerated?: boolean,
 *   codesSkipped?: 'homeowner', setupStarted?: boolean}>}
 */
async function onContractCompleted(contract, { actor = 'system', actorName = '' } = {}) {
  const id = idOf(contract);
  const result = { ok: true, accountNumber: '', filled: [], codesGenerated: false, setupStarted: false };
  try {
    if (!deps.dbReady()) {
      console.warn('[contracts] alarm account tail skipped: database not connected');
      return { ok: false, skipped: 'db_not_connected' };
    }
    let setting = null;
    try {
      setting = await deps.getSetting();
    } catch (err) {
      console.warn('[contracts] alarm tail: settings unavailable', err.message);
    }
    const alarmAccount = deps.alarmAccount();
    try {
      const r = await alarmAccount.assignAccountNumber(id, { actor, actorName });
      result.accountNumber = r.accountNumber || '';
    } catch (err) {
      result.ok = false;
      console.warn('[contracts] alarm tail: account number not assigned', String(id), err.message);
    }
    try {
      const r = await alarmAccount.ensureAlarmDefaults(id, setting || undefined);
      result.filled = r.filled || [];
    } catch (err) {
      result.ok = false;
      console.warn('[contracts] alarm tail: defaults not filled', String(id), err.message);
    }
    try {
      const fresh = await deps
        .AlarmContract()
        .findById(id)
        .select('purchasers property alarm.users alarm.codesVersion alarm.codesMode alarm.callList')
        .lean();
      if (fresh && fresh.alarm && fresh.alarm.codesMode === 'homeowner') {
        // The homeowner chooses their own codes in the portal (§4.1).
        result.codesSkipped = 'homeowner';
      } else if (fresh && !((fresh.alarm && fresh.alarm.codesVersion) || 0)) {
        const codesMod = deps.codes();
        const generated = codesMod.generateCodes({
          purchasers: fresh.purchasers || [],
          users: (fresh.alarm && fresh.alarm.users) || [],
          exclude: deps.excludeSetFor(fresh),
        });
        await codesMod.saveCodes(id, generated, { actor, actorName });
        result.codesGenerated = true;
      }
    } catch (err) {
      // invalid_state = a concurrent run generated them first: fine.
      if (!(err && err.code === 'invalid_state')) {
        result.ok = false;
        console.warn('[contracts] alarm tail: codes not generated', String(id), err.message);
      }
    }
    try {
      // Only a contract with no setup status yet: never moves a status the
      // homeowner or a restart already set.
      const r = await deps.AlarmContract().updateOne(
        { _id: id, 'alarm.setup.status': { $in: ['', null] } },
        { $set: { 'alarm.setup.status': 'not_started' } }
      );
      result.setupStarted = Boolean(r && r.modifiedCount);
    } catch (err) {
      result.ok = false;
      console.warn('[contracts] alarm tail: setup status not set', String(id), err.message);
    }
  } catch (err) {
    console.warn('[contracts] alarm tail failed', String(id), err && err.message);
    return { ok: false, error: (err && err.message) || 'failed' };
  }
  return result;
}

module.exports = {
  GENERATED_KINDS,
  DEFAULT_BRAND,
  MAX_WELCOME_PACKET_ATTEMPTS,
  WELCOME_PACKET_CLAIM_STALE_MS,
  buildCodeSheetBlocks,
  buildWelcomePacketBlocks,
  renderCodeSheet,
  renderWelcomePacket,
  renderProofOfMonitoring,
  storeGeneratedDocument,
  generateDocument,
  sendWelcomePacket,
  welcomePacketClaimFilter,
  onContractCompleted,
  loadLogo,
  NO_LOGO,
  // stored-document bytes (code sheet encrypted at rest)
  sealDocumentData,
  openDocumentData,
  // pure, exported for tests
  buildBlocks,
  withCompletionDefaults,
  brandOf,
  homeownerName,
  fmtDateOnly,
  shortBrandName,
  isPdfImage,
  _deps: deps,
};
