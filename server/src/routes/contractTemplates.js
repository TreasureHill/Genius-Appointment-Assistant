const express = require('express');
const mongoose = require('mongoose');
const { contractError, sendError } = require('../services/contracts/errors');
const templates = require('../services/contracts/templates');
const templateDefaults = require('../services/contracts/templateDefaults');
const emails = require('../services/contracts/emails');
const agreementPdf = require('../services/contracts/agreementPdf');
const { requireModule } = require('../middleware/auth');

// Admin API for the document + email templates (design §4.7), mounted at
// /api/contracts/templates AFTER the requireAuth wall and BEFORE
// routes/contracts.js (whose /:id routes would otherwise swallow
// "templates"). req.user.username is recorded as the editor.
//
//   GET    /                 list (key, kind, name, enabled, version, updatedAt, isDefault)
//   GET    /placeholders     context keys with sample values, block tags, helpers, markup
//   GET    /:key             full template + `default` (the code copy)
//   PUT    /:key             { subject?, title?, subtitle?, headerNote?, cover?, body?, enabled?, version? } → template
//                            version = the version the editor loaded; 409 invalid_state when the stored
//                            template moved on since (reload), so two editors never overwrite each other
//   POST   /:key/reset       { version? } → default restored (previous version kept in history)
//   POST   /:key/preview     { body?, subject?, title?, subtitle?, headerNote?, cover?, contractId? }
//                            email kinds → { subject, html }; PDF kinds → application/pdf when
//                            ?pdf=1 or Accept: application/pdf, else { text } (the rendered markup)
//   POST   /:key/test        { to, contractId? } → sends the email kind to `to` as a TEST: force (no
//                            gates), "[Test]" subject, no internal BCC, logged as a test (never the
//                            kind's milestone event); welcome_packet tests carry the packet PDF
//
// Previews render the unsaved fields sent in the body over the stored
// template, with a real contract when contractId is given (sample codes —
// real codes are only revealed through the audited codes endpoints), else
// the fictional sample household (templates.sampleContract: the Example
// family at 1 Example Lane, account AK00042, made-up codes). A template that
// does not compile or render answers 400 template_invalid with the Handlebars
// message. Dormant-safe: without a database the defaults are served and
// contractId lookups answer 503 not_configured instead of hanging.
//
// Access (docs/users-modules-design.md §2): reading templates and rendering
// previews is daily monitoring work (staff); saving, resetting and test sends
// are a monitoring manager's. index.js mounts the monitoring-staff guard and
// router.requireTemplateEditor IN FRONT of this router — the router itself
// stays mountable on its own (the tests mount it bare). Test sends go out
// through Resend only: no Resend → 503 not_configured.

const router = express.Router();

const dbReady = () => Boolean(mongoose.connection && mongoose.connection.readyState === 1);

const { DEFAULTS, isTemplateKey, emailKindOf, defaultTemplate } = templateDefaults;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_TEST_RECIPIENTS = 3;
// sendContractEmail's "no route" answers: resend_not_configured (Alarm
// Monitoring mail is Resend only), smtp_not_configured (its older name).
const NOT_CONFIGURED_SKIPS = new Set(['resend_not_configured', 'smtp_not_configured']);
// One sentence for every route (services/mailer.js NOT_CONFIGURED).
const RESEND_NOT_CONFIGURED = require('../services/mailer').NOT_CONFIGURED.monitoring;

const who = (req) => (req.user && req.user.username) || '';

// Wrap a handler so every throw becomes a mapped JSON error. template_invalid
// is this router's own code (400); everything else goes through sendError.
const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (res.headersSent) return res.destroy();
    if (err && err.code === 'template_invalid') return res.status(400).json({ error: 'template_invalid', message: err.message });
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

// Preview blocks: S2b's builders when they exist, else the context-based
// defaults (templates.defaultBlocks fills any missing tag at render time).
function previewBlocks(key, { contract, setting, codes }) {
  try {
    const docs = require('../services/contracts/contractDocuments');
    if (key === 'code_sheet' && typeof docs.buildCodeSheetBlocks === 'function') return docs.buildCodeSheetBlocks({ contract, setting, codes }) || {};
    if (key === 'welcome_packet' && typeof docs.buildWelcomePacketBlocks === 'function') return docs.buildWelcomePacketBlocks({ contract, setting }) || {};
  } catch (err) {
    if (err && err.code !== 'MODULE_NOT_FOUND') console.warn('[contracts] template preview: block builder failed', err.message);
  }
  return {};
}

function wantsPdf(req) {
  if (String(req.query.pdf || '') === '1') return true;
  const accept = String(req.headers.accept || '');
  return accept.includes('application/pdf');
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
    res.json(templates.placeholderCatalog());
  })
);

router.get(
  '/:key',
  handle(async (req, res) => {
    const key = requireKey(req);
    const t = await templates.getTemplate(key);
    const d = defaultTemplate(key);
    res.json({ ...t, default: { subject: d.subject, title: d.title, subtitle: d.subtitle, headerNote: d.headerNote, cover: d.cover, body: d.body } });
  })
);

router.put(
  '/:key',
  handle(async (req, res) => {
    const key = requireKey(req);
    const body = requireBody(req);
    const t = await templates.saveTemplate(key, body, { user: who(req) });
    res.json(t);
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
  '/:key/preview',
  handle(async (req, res) => {
    const key = requireKey(req);
    const body = bodyOf(req);
    const tpl = await previewTemplate(key, body);
    const real = await loadContract(body.contractId);
    const contract = real || templates.sampleContract();
    const setting = real ? await currentSetting() : templates.sampleSetting();
    const kind = emailKindOf(key);

    if (kind) {
      const data = templates.sampleData(kind, { contract });
      const payment = real && (kind === 'receipt' || kind === 'payment_failed') ? (await latestPayment(real)) || data.payment : data.payment || null;
      if (payment) data.payment = payment;
      const r = templates.renderEmailTemplate({ ...tpl, key }, { contract, setting, data, payment });
      return res.json({ subject: r.subject, html: r.html, sample: !real });
    }

    // PDF kinds
    const codes = templates.sampleCodes(); // never the real codes here
    const data = {};
    if (!wantsPdf(req)) {
      const ctx = templates.buildContext({ contract, setting, data, codes });
      const text = templates.renderText(tpl.body, ctx);
      return res.json({
        text,
        title: templates.renderText(tpl.title, ctx),
        subtitle: templates.renderText(tpl.subtitle, ctx),
        headerNote: templates.renderText(tpl.headerNote, ctx),
        sample: !real,
      });
    }
    let pdf;
    if (key === 'agreement') {
      const ctx = templates.buildContext({ contract, setting, data });
      pdf = await agreementPdf.buildAgreementPdf(agreementPdf.agreementData(contract, { termsVersion: contract.termsVersion || (setting.alarm && setting.alarm.termsVersion) || '', template: tpl, ctx }));
    } else {
      const blocks = previewBlocks(key, { contract, setting, codes });
      pdf = await templates.renderDocumentTemplate({ ...tpl, key }, { contract, setting, codes, blocks, data, meta: { preview: true } });
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${key}-preview.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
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
    const real = await loadContract(body.contractId);
    // A sample send has no contract id: it is logged like an admin alert
    // (sendGroup contract:none:<kind>:test) and writes no contract event. A
    // real contract gets a plain 'email_sent' event flagged as a test.
    const contract = real || { ...templates.sampleContract(), _id: undefined };
    const data = templates.sampleData(kind, { contract });
    if (real && (kind === 'receipt' || kind === 'payment_failed')) {
      const p = await latestPayment(real);
      if (p) data.payment = p;
    }
    // The welcome packet email talks about its attachment, so a test carries
    // the packet (sample or the chosen contract's, codes never involved).
    let attachments;
    if (kind === 'welcome_packet') {
      try {
        const setting = real ? await currentSetting() : templates.sampleSetting();
        const blocks = previewBlocks('welcome_packet', { contract, setting, codes: null });
        const pdf = await templates.renderDocument('welcome_packet', { contract, setting, blocks, meta: { preview: !real } });
        attachments = [{ filename: real ? 'welcome-packet.pdf' : 'welcome-packet-sample.pdf', content: pdf, contentType: 'application/pdf' }];
      } catch (err) {
        console.warn('[contracts] template test: welcome packet could not be rendered, sending without it:', err.message);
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
      actor: 'user',
      actorName: who(req),
    });
    if (!r.ok) {
      if (NOT_CONFIGURED_SKIPS.has(r.skipped)) throw contractError('not_configured', RESEND_NOT_CONFIGURED);
      if (r.skipped) throw contractError('invalid_state', `Email skipped: ${r.skipped}`);
      throw contractError('email_failed', r.error || 'Send failed');
    }
    res.json({ ok: true, to: list, messageId: r.messageId || '', sample: !real, test: true, attachments: (attachments || []).map((a) => a.filename) });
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

// Staff requests pass; every other one (PUT, reset, test sends) needs a
// monitoring manager.
function requireTemplateEditor(req, res, next) {
  if (isStaffTemplateRequest(req.method, req.path)) return next();
  return requireMonitoringManager(req, res, next);
}

router.requireTemplateEditor = requireTemplateEditor;
router.helpers = { isStaffTemplateRequest };

module.exports = router;
