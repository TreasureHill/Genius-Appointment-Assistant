const express = require('express');
const mongoose = require('mongoose');
const { contractError, sendError } = require('../services/contracts/errors');
const templates = require('../services/contracts/templates');
const templateDefaults = require('../services/contracts/templateDefaults');
const emails = require('../services/contracts/emails');
const agreementPdf = require('../services/contracts/agreementPdf');
const { requireModule } = require('../middleware/auth');

// Admin API for the document + email templates (design §4.7; editor
// docs/clients-portal-design.md §6.5), mounted at /api/contracts/templates
// AFTER the requireAuth wall and BEFORE routes/contracts.js (whose /:id routes
// would otherwise swallow "templates"). req.user.username is recorded as the
// editor.
//
//   GET    /                      list (key, kind, name, enabled, version, updatedAt, isDefault, upgradeAvailable)
//   GET    /placeholders          ?kind=email|pdf or ?key=<template key>: context keys with sample
//                                 values (each group says whether emails may use it; kind=email
//                                 leaves those groups out), block tags, lockedBlocks (the
//                                 agreement's required {{> block}} chips, §8.2), helpers, markup
//   GET    /:key                  full template + upgradeAvailable + `default` (the code copy, for
//                                 Compare with default) (+ lockedBlocks and agreementPublished, true /
//                                 false / null when unknown, for the agreement)
//   PUT    /:key                  { subject?, title?, subtitle?, headerNote?, cover?, body?, enabled?, version? } → template
//                                 + warnings (saved anyway): [{ path, field }] placeholders that print blank,
//                                 then [{ path, field, type: 'raw', text, message }] for an email body's
//                                 {{{x}}} / {{& x}}, which prints the value without HTML protection
//                                 version = the version the editor loaded; 409 invalid_state when the stored
//                                 template moved on since (reload), so two editors never overwrite each other
//   POST   /:key/reset            { version? } → default restored (previous version kept in history)
//   POST   /:key/use-default      { version? } → the upgrade banner's "Use the new default" (same as reset)
//                                 agreement: both 409 agreement_not_published until Settings → Agreement &
//                                 legal publishes the new agreement (§8.1; Publish is the way to it)
//   POST   /:key/dismiss-upgrade  { version? } → "Keep my version": hides the banner, text unchanged
//   POST   /:key/preview          { body?, subject?, title?, subtitle?, headerNote?, cover?, contractId?,
//                                 signingMode?, clientType? }
//                                 email kinds → { subject, html, text, warnings }; PDF kinds → application/pdf
//                                 when ?pdf=1 or Accept: application/pdf (warnings in X-Template-Warnings),
//                                 else { text, warnings } (the rendered markup).
//                                 signingMode (remote | in_person | paper) and clientType (lot | custom)
//                                 pick the sample household when no contractId is given
//   POST   /:key/test             { to, contractId?, subject?, body? } → sends the email kind to `to` as a
//                                 TEST: force (no gates), "[Test]" subject, no internal BCC, logged as a
//                                 test (never the kind's milestone event). subject/body = the editor's
//                                 UNSAVED draft over the stored template (checked like a save first);
//                                 welcome_packet tests carry the packet PDF, welcome / agreement_copy
//                                 tests a sample agreement PDF (the real kinds attach the signed copy)
//
// Previews render the unsaved fields sent in the body over the stored
// template, with a real contract when contractId is given (sample codes —
// real codes are only revealed through the audited codes endpoints), else
// the fictional sample household (templates.sampleContract: the Example
// family at 1 Example Lane, account AK00042, made-up codes). With a database
// the previews use the real Settings (brand, logo, colours) even for the
// sample household, so the editor shows what customers will get.
//
// Errors: a template that does not compile or render answers 400
// template_invalid with the Handlebars message; an email naming the call
// list, codes or setup values 400 not_allowed_in_email (§6.2); an agreement
// without its locked blocks 400 missing_required_block { missing, repeated,
// nested } (§8.2); an agreement whose first page pushes the statutory
// statement off page 2 409 statement_overflow (§8.4). Dormant-safe: without a
// database the defaults are served and contractId lookups answer 503
// not_configured instead of hanging.
//
// Access (docs/users-modules-design.md §2): reading templates and rendering
// previews is daily monitoring work (staff); saving, resetting, the upgrade
// banner and test sends are a monitoring manager's. index.js mounts the
// monitoring-staff guard and router.requireTemplateEditor IN FRONT of this
// router — the router itself stays mountable on its own (the tests mount it
// bare). Test sends go out through Resend only: no Resend → 503
// not_configured.

const router = express.Router();

const dbReady = () => Boolean(mongoose.connection && mongoose.connection.readyState === 1);

const { DEFAULTS, isTemplateKey, emailKindOf, defaultTemplate } = templateDefaults;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_TEST_RECIPIENTS = 3;
// sendContractEmail's "no route" answers: resend_not_configured (Alarm
// Monitoring mail is Resend only), smtp_not_configured (its older name).
const NOT_CONFIGURED_SKIPS = new Set(['resend_not_configured', 'smtp_not_configured']);
// services/mailer.js: the log line names the .env settings; the answer to the
// editor does not (R4-05), it says where the setup steps are.
const RESEND_NOT_CONFIGURED = require('../services/mailer').NOT_CONFIGURED.monitoring;
const EMAIL_NOT_SET_UP = require('../services/mailer').NOT_SET_UP.monitoring;
// Sample households the editor can preview (§7.4: the agreement differs for
// direct agreements; §1: custom clients have no builder lot).
const SAMPLE_MODES = new Set(['remote', 'in_person', 'paper']);
const SAMPLE_CLIENT_TYPES = new Set(['lot', 'custom']);
// Email kinds whose real sends attach the signed agreement: a test carries a
// sample agreement so the copy ("attached to this email") is true.
const AGREEMENT_ATTACHMENT_KINDS = new Set(['welcome', 'agreement_copy']);

// The editor's codes, answered here: the shared table (errors.js) does not map
// them, and an unmapped code would come back as a 502.
const LOCAL_ERROR_HTTP = Object.freeze({
  template_invalid: 400,
  not_allowed_in_email: 400,
  missing_required_block: 400,
  statement_overflow: 409,
});
const LOCAL_ERROR_FIELDS = ['field', 'missing', 'repeated', 'nested'];

const who = (req) => (req.user && req.user.username) || '';

// Wrap a handler so every throw becomes a mapped JSON error: the editor's own
// codes (above) here, everything else through sendError.
const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (res.headersSent) return res.destroy();
    const status = err && Object.prototype.hasOwnProperty.call(LOCAL_ERROR_HTTP, err.code) ? LOCAL_ERROR_HTTP[err.code] : 0;
    if (status) {
      const body = { error: err.code, message: err.message };
      for (const k of LOCAL_ERROR_FIELDS) if (err[k] !== undefined) body[k] = err[k];
      return res.status(status).json(body);
    }
    return sendError(res, err);
  }
};

function requireKey(req) {
  const key = String(req.params.key || '');
  if (!isTemplateKey(key)) throw contractError('not_found', `Unknown template "${key.slice(0, 40)}"`);
  return key;
}

function requireBody(req) {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    throw contractError('validation_failed', 'A JSON object body is required');
  }
  return req.body;
}

// Optional contractId → the real contract (lean), else null (sample).
async function loadContract(id) {
  if (id == null || id === '') return null;
  if (typeof id !== 'string' || !mongoose.isValidObjectId(id)) throw contractError('validation_failed', 'contractId is invalid', { field: 'contractId' });
  if (!dbReady()) throw contractError('not_configured', 'The database is not connected, so the contract cannot be loaded');
  const AlarmContract = require('../models/AlarmContract');
  const c = await AlarmContract.findById(id).lean();
  if (!c) throw contractError('not_found', 'Contract not found');
  return c;
}

// Latest invoice of a real contract (receipt / failed previews), never throws.
async function latestPayment(contract) {
  if (!contract || !contract._id) return null;
  try {
    const ContractPayment = require('../models/ContractPayment');
    return await ContractPayment.findOne({ contract: contract._id }).sort({ periodStart: -1, createdAt: -1 }).lean();
  } catch (err) {
    console.warn('[contracts] template preview: payment lookup failed', err.message);
    return null;
  }
}

async function currentSetting() {
  try {
    const Setting = require('../models/Setting');
    const s = await Setting.getSingleton();
    return s && typeof s.toObject === 'function' ? s.toObject() : s;
  } catch (err) {
    console.warn('[contracts] template preview: settings unavailable', err.message);
    return templates.sampleSetting();
  }
}

// The Settings a preview renders with: the real ones (brand, logo, colours)
// whenever the database is there, else the fictional sample.
async function previewSetting() {
  return dbReady() ? currentSetting() : templates.sampleSetting();
}

// The sample household, optionally as a direct (in person / paper) agreement
// or a custom client. Unknown values fall back to the defaults. With the
// preview's Settings, its agreement and account numbers follow the owner's
// formats (V-13: numberPrefix, accountPrefix, accountDigits).
function sampleContractFor(body, setting = null) {
  const b = body || {};
  const opts = {};
  if (SAMPLE_MODES.has(b.signingMode)) opts.signingMode = b.signingMode;
  if (SAMPLE_CLIENT_TYPES.has(b.clientType)) opts.clientType = b.clientType;
  if (setting) opts.setting = setting;
  return templates.sampleContract(opts);
}

// The template to render: stored (or default) fields with the request's
// unsaved edits on top (validated like PUT).
async function previewTemplate(key, body) {
  const stored = await templates.getTemplate(key);
  const patch = templates.cleanPatch(body || {});
  delete patch.enabled;
  delete patch.version; // the editor's loaded version is a save-time guard, not a field
  return { ...stored, ...patch };
}

// Optional JSON object body ({} when absent or not an object).
const bodyOf = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

// Preview blocks through the same builders as the real documents
// (contractDocuments: the completion-time defaults filled in). The code sheet
// gets the sample codes; nothing else ever sees codes.
function previewBlocks(key, { contract, setting, codes }) {
  try {
    const docs = require('../services/contracts/contractDocuments');
    if (key === 'code_sheet' && typeof docs.buildCodeSheetBlocks === 'function') return docs.buildCodeSheetBlocks({ contract, setting, codes }) || {};
    if (key === 'welcome_packet' && typeof docs.buildWelcomePacketBlocks === 'function') return docs.buildWelcomePacketBlocks({ contract, setting }) || {};
    if (typeof docs.buildBlocks === 'function') return docs.buildBlocks({ contract, setting, codes: null }) || {};
  } catch (err) {
    if (err && err.code !== 'MODULE_NOT_FOUND') console.warn('[contracts] template preview: block builder failed', err.message);
  }
  return {};
}

// The email header logo as a real send would show it (emails.emailLogoFrom:
// the uploaded or bundled PNG/JPEG, only on an https APP_URL), else null and
// the shell prints the company name. Never throws.
async function previewEmailLogo() {
  try {
    return emails.emailLogoFrom(await require('../services/contracts/branding').getLogo()) || null;
  } catch (err) {
    console.warn('[contracts] template preview: email logo unavailable', err.message);
    return null;
  }
}

// The terms version an agreement preview prints: for a draft, the version
// it will be sent with (envelopeSync.sendSnapshot: the published agreement's
// once one is published, R4-10), as agreementPdf.renderAgreementForContract
// and the send do; else the version the contract was sent with.
function previewTermsVersion(contract, setting) {
  const alarm = (setting && setting.alarm) || {};
  if (!contract.status || contract.status === 'draft') {
    const v = require('../services/contracts/envelopeSync').sendSnapshot(contract, alarm).termsVersion;
    if (v) return v;
  }
  return contract.termsVersion || alarm.termsVersion || '';
}

// The agreement PDF for a preview or a test attachment: never frozen, never
// stored (agreementData prices the rows without writing them).
async function agreementPreviewPdf(contract, setting, template) {
  const termsVersion = previewTermsVersion(contract, setting);
  const c = termsVersion && termsVersion !== contract.termsVersion ? { ...contract, termsVersion } : contract;
  const logo = await templates.loadLogo(setting);
  return agreementPdf.buildAgreementPdf(agreementPdf.agreementData(c, { termsVersion, template, setting, logo }));
}

// What the editor warns about; the save still goes through. Placeholders
// the edited fields name that print nothing (R4-13: { path, field }), then
// the values an email body prints without HTML protection, {{{x}}} or
// {{& x}} ({ path, field, type: 'raw', text, message }).
function warningsFor(key, fields) {
  const kind = DEFAULTS[key].kind;
  let out = [];
  try {
    out = templates.unknownPaths(kind, fields || {});
  } catch (err) {
    console.warn('[contracts] template check: unknown placeholders not checked', err.message);
  }
  try {
    out = out.concat(templates.unescapedPaths(kind, fields || {}));
  } catch (err) {
    console.warn('[contracts] template check: unescaped placeholders not checked', err.message);
  }
  return out;
}

function wantsPdf(req) {
  if (String(req.query.pdf || '') === '1') return true;
  const accept = String(req.headers.accept || '');
  return accept.includes('application/pdf');
}

// ?kind=email|pdf, or the kind of ?key=<template key>; '' = every group.
function catalogKind(query) {
  const kind = String((query && query.kind) || '');
  if (kind === 'email' || kind === 'pdf') return kind;
  const key = String((query && query.key) || '');
  return isTemplateKey(key) ? DEFAULTS[key].kind : '';
}

// ---------------------------------------------------------------------------

router.get(
  '/',
  handle(async (req, res) => {
    res.json({ items: await templates.listTemplates() });
  })
);

router.get(
  '/placeholders',
  handle(async (req, res) => {
    const kind = catalogKind(req.query);
    res.json(templates.placeholderCatalog(kind ? { kind } : {}));
  })
);

router.get(
  '/:key',
  handle(async (req, res) => {
    const key = requireKey(req);
    const t = await templates.getTemplate(key);
    const d = defaultTemplate(key);
    const out = {
      ...t,
      upgradeAvailable: Boolean(t.upgradeAvailable),
      default: { subject: d.subject, title: d.title, subtitle: d.subtitle, headerNote: d.headerNote, cover: d.cover, body: d.body },
    };
    if (key === 'agreement') {
      out.lockedBlocks = templates.lockedBlocks();
      // The new agreement text comes in with Publish new agreement (Settings,
      // Agreement & legal); until then the editor offers no reset (H-1).
      out.agreementPublished = await templates.agreementPublishedState();
    }
    res.json(out);
  })
);

router.put(
  '/:key',
  handle(async (req, res) => {
    const key = requireKey(req);
    const body = requireBody(req);
    const t = await templates.saveTemplate(key, body, { user: who(req) });
    // Saved either way; warnings = placeholders that print blank.
    res.json({ ...t, warnings: warningsFor(key, t) });
  })
);

router.post(
  '/:key/reset',
  handle(async (req, res) => {
    const key = requireKey(req);
    const t = await templates.resetTemplate(key, { user: who(req), version: bodyOf(req).version });
    res.json(t);
  })
);

router.post(
  '/:key/use-default',
  handle(async (req, res) => {
    const key = requireKey(req);
    const t = await templates.useDefault(key, { user: who(req), version: bodyOf(req).version });
    res.json(t);
  })
);

router.post(
  '/:key/dismiss-upgrade',
  handle(async (req, res) => {
    const key = requireKey(req);
    const t = await templates.dismissUpgrade(key, { version: bodyOf(req).version });
    res.json(t);
  })
);

router.post(
  '/:key/preview',
  handle(async (req, res) => {
    const key = requireKey(req);
    const body = bodyOf(req);
    const tpl = await previewTemplate(key, body);
    const real = await loadContract(body.contractId);
    const setting = await previewSetting();
    const contract = real || sampleContractFor(body, setting);
    const kind = emailKindOf(key);

    if (kind) {
      const data = templates.sampleData(kind, { contract, setting });
      const payment = real && (kind === 'receipt' || kind === 'payment_failed') ? (await latestPayment(real)) || data.payment : data.payment || null;
      if (payment) data.payment = payment;
      const logo = await previewEmailLogo();
      const r = templates.renderEmailTemplate({ ...tpl, key }, { contract, setting, data, payment, logo });
      return res.json({ subject: r.subject, html: r.html, text: r.text, sample: !real, warnings: warningsFor(key, tpl) });
    }

    // PDF kinds
    // Never the real codes here; no PINs for a client whose PINs we do not hold.
    const codes = templates.sampleCodes({ pins: templates.pinsRequiredFor(contract, setting) });
    const data = {};
    const warnings = warningsFor(key, tpl);
    if (!wantsPdf(req)) {
      let ctx = templates.buildContext({ contract, setting, data, codes: key === 'code_sheet' ? codes : null });
      if (key === 'agreement') {
        // As the PDF prints it: the send's terms version, and a direct
        // agreement's unknown details as lines to fill in (printedSigning).
        ctx = { ...ctx, contract: { ...ctx.contract, termsVersion: previewTermsVersion(contract, setting) } };
        if (ctx.signing) ctx = { ...ctx, signing: agreementPdf.printedSigning(ctx.signing, contract) };
      }
      const text = templates.renderText(tpl.body, ctx);
      return res.json({
        text,
        title: templates.renderText(tpl.title, ctx),
        subtitle: templates.renderText(tpl.subtitle, ctx),
        headerNote: templates.renderText(tpl.headerNote, ctx),
        sample: !real,
        warnings,
      });
    }
    let pdf;
    if (key === 'agreement') {
      pdf = await agreementPreviewPdf(contract, setting, tpl);
    } else {
      const docCodes = key === 'code_sheet' ? codes : null;
      const blocks = previewBlocks(key, { contract, setting, codes: docCodes });
      pdf = await templates.renderDocumentTemplate({ ...tpl, key }, { contract, setting, codes: docCodes, blocks, data, meta: { preview: true } });
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${key}-preview.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // The same warnings as the JSON previews, for a PDF answer: the unknown
    // paths, URI-encoded and comma-separated (a PDF never escapes, so it has
    // no 'raw' warnings).
    const unknown = warnings.filter((w) => w.type !== 'raw');
    if (unknown.length) res.setHeader('X-Template-Warnings', unknown.map((w) => encodeURIComponent(w.path)).join(','));
    res.send(pdf);
  })
);

router.post(
  '/:key/test',
  handle(async (req, res) => {
    const key = requireKey(req);
    const kind = emailKindOf(key);
    if (!kind) throw contractError('validation_failed', 'Only email templates can be test-sent');
    const body = requireBody(req);
    const raw = typeof body.to === 'string' ? body.to : Array.isArray(body.to) ? body.to.join(',') : '';
    const list = raw
      .split(',')
      .map((a) => a.trim().toLowerCase())
      .filter(Boolean);
    if (!list.length || list.length > MAX_TEST_RECIPIENTS || list.some((a) => a.length > 254 || !EMAIL_RE.test(a))) {
      throw contractError('validation_failed', `"to" must be 1–${MAX_TEST_RECIPIENTS} valid email addresses`, { field: 'to' });
    }
    // The unsaved draft (Send test from the editor): the edited fields over
    // the stored template, checked exactly like a save before anything goes out.
    let draft = null;
    if (typeof body.subject === 'string' || typeof body.body === 'string') {
      // Only the fields the editor sent: a missing subject keeps the stored one.
      const edits = {};
      if (typeof body.subject === 'string') edits.subject = body.subject;
      if (typeof body.body === 'string') edits.body = body.body;
      const tpl = await previewTemplate(key, edits);
      templates.validateTemplate('email', tpl, { key });
      draft = { subject: tpl.subject, body: tpl.body };
    }
    const real = await loadContract(body.contractId);
    const sampleSettings = real ? null : await previewSetting();
    // A sample send has no contract id: it is logged like an admin alert
    // (sendGroup contract:none:<kind>:test) and writes no contract event. A
    // real contract gets a plain 'email_sent' event flagged as a test.
    const contract = real || { ...sampleContractFor(body, sampleSettings), _id: undefined };
    const data = templates.sampleData(kind, { contract, setting: sampleSettings });
    if (real && (kind === 'receipt' || kind === 'payment_failed')) {
      const p = await latestPayment(real);
      if (p) data.payment = p;
    }
    // Emails that talk about their attachment carry one in a test too: the
    // packet (sample or the chosen contract's, codes never involved), or a
    // sample of the agreement (never frozen, never stored).
    let attachments;
    if (kind === 'welcome_packet' || AGREEMENT_ATTACHMENT_KINDS.has(kind)) {
      try {
        const setting = await previewSetting();
        if (kind === 'welcome_packet') {
          const blocks = previewBlocks('welcome_packet', { contract, setting, codes: null });
          const pdf = await templates.renderDocument('welcome_packet', { contract, setting, blocks, meta: { preview: !real } });
          attachments = [{ filename: real ? 'welcome-packet.pdf' : 'welcome-packet-sample.pdf', content: pdf, contentType: 'application/pdf' }];
        } else {
          const pdf = await agreementPreviewPdf(contract, setting, undefined);
          attachments = [{ filename: 'agreement-sample.pdf', content: pdf, contentType: 'application/pdf' }];
        }
      } catch (err) {
        console.warn(`[contracts] template test: the ${kind} attachment could not be rendered, sending without it:`, err.message);
      }
    }
    const r = await emails.sendContractEmail({
      contract,
      kind,
      data,
      to: list.join(', '),
      attachments,
      force: true,
      test: true,
      draft,
      actor: 'user',
      actorName: who(req),
    });
    if (!r.ok) {
      if (NOT_CONFIGURED_SKIPS.has(r.skipped)) {
        console.warn(`[contracts] template test email not sent: ${RESEND_NOT_CONFIGURED}`);
        throw contractError('not_configured', EMAIL_NOT_SET_UP);
      }
      if (r.skipped) throw contractError('invalid_state', `Email skipped: ${r.skipped}`);
      throw contractError('email_failed', r.error || 'Send failed');
    }
    res.json({ ok: true, to: list, messageId: r.messageId || '', sample: !real, test: true, draft: Boolean(draft), attachments: (attachments || []).map((a) => a.filename) });
  })
);

// ---------------------------------------------------------------------------
// Access guard (see the header): mounted by index.js in front of the router.

// POST /:key/preview, as the router would match it (case-insensitive, an
// optional trailing slash).
const PREVIEW_PATH = /^\/[^/]+\/preview\/?$/i;

/** Is this a staff-level request (read or preview)? Pure. */
function isStaffTemplateRequest(method, path) {
  if (method === 'GET' || method === 'HEAD') return true;
  return method === 'POST' && PREVIEW_PATH.test(String(path || ''));
}

const requireMonitoringManager = requireModule('monitoring', 'manager');

// Staff requests pass; every other one (PUT, reset, use-default,
// dismiss-upgrade, test sends) needs a monitoring manager.
function requireTemplateEditor(req, res, next) {
  if (isStaffTemplateRequest(req.method, req.path)) return next();
  return requireMonitoringManager(req, res, next);
}

router.requireTemplateEditor = requireTemplateEditor;
router.helpers = { isStaffTemplateRequest, catalogKind, LOCAL_ERROR_HTTP, previewTermsVersion, warningsFor, sampleContractFor };

module.exports = router;
