const crypto = require('crypto');
const express = require('express');
const mongoose = require('mongoose');
const multer = require('multer');
const AlarmContract = require('../models/AlarmContract');
const ContractDocument = require('../models/ContractDocument');
const ContractEvent = require('../models/ContractEvent');
const ContractPayment = require('../models/ContractPayment');
const PortalUser = require('../models/PortalUser');
const Lot = require('../models/Lot');
const Setting = require('../models/Setting');
const env = require('../config/env');
const { contractError, sendError, httpErrorFor } = require('../services/contracts/errors');
const { assertCan, ACTION_GUARDS } = require('../services/contracts/status');
const { logContractEvent } = require('../services/contracts/eventLogger');
const { resolveScheduleTimezone, DEFAULT_TIMEZONE } = require('../services/sendWindow');
const { can } = require('../services/access');
const metrics = require('../services/contracts/metrics');
const envelopeSync = require('../services/contracts/envelopeSync');
const agreementPdf = require('../services/contracts/agreementPdf');
const docusign = require('../services/contracts/docusign');
const billing = require('../services/contracts/billing');
const stripeClient = require('../services/contracts/stripeClient');
const portalTokens = require('../services/contracts/portalTokens');
const emails = require('../services/contracts/emails');
// Alarm Monitoring email goes through Resend only (mailer routes by module);
// the sentence staff see when it is not configured.
const RESEND_NOT_CONFIGURED = require('../services/mailer').NOT_CONFIGURED.monitoring;
const codes = require('../services/contracts/codes');
const alarmAccount = require('../services/contracts/alarmAccount');
const contractDocuments = require('../services/contracts/contractDocuments');
const pricing = require('../services/contracts/pricing');

// Admin API for alarm monitoring contracts, mounted at /api/contracts AFTER
// the requireAuth wall (req.user = admin claims; req.user.username for logs).
//
// Endpoints (plan "Routes"): GET /summary, GET /, GET /export.csv, POST /,
// GET/PATCH/DELETE /:id, GET /:id/agreement-preview.pdf, POST /:id/send,
// /:id/signing-view, /:id/resend, /:id/void, /:id/regenerate, /:id/refresh,
// /:id/manual-signed (multipart), /:id/documents (multipart, kind 'other'),
// /:id/set-package, /:id/resend-invite, /:id/send-reminder,
// /:id/payment-link, /:id/purchasers/:index/contact, /:id/cancel, /:id/sync-stripe,
// /:id/payments/:paymentId/email, GET /:id/documents/:kind.
//
// v2 (docs/alarm-monitoring-v2-design.md §4.7, track S2b): GET /candidate-lots
// (lot picker: closed | appointment | all), PATCH /:id/alarm (system, users,
// call list, installation), POST /:id/alarm/assign-account,
// POST /:id/alarm/codes/generate, POST /:id/alarm/codes/reveal (audited),
// POST /:id/documents/generate, GET /:id/documents/code-sheet.pdf and
// welcome-packet.pdf (inline previews, ?store=1 keeps a copy),
// POST /:id/send-welcome-packet, POST /:id/send-pay-link. Panel codes are
// returned ONLY by the generate / reveal endpoints, never in detail() or lists;
// every time a person sees them (reveal, code sheet preview, stored code sheet
// download) a codes_viewed event is logged. A stored code sheet older than the
// current codes is refused (and a regenerate withdraws it, see codes.saveCodes).
// Pay-link answers carry the magic token only with an explicit, audited
// { reveal: true }. The alarm actions have their own status guards
// (ALARM_ACTION_GUARDS, merged into detail().actions): no account numbers or
// welcome packets for dead / replaced / unsigned agreements.
// Modules shipped by other tracks (templates, paylink) are required lazily:
// while they are missing the routes answer 503 not_available.
//
// Every error goes through services/contracts/errors.sendError, which maps
// err.code → HTTP status (CONTRACT_ERROR_HTTP, the same idea as
// CALL_ERROR_HTTP in routes/lots.js) and passes consentUrl / problems through
// for the client. The state machine lives in the services: this file checks
// the action guard up front for a clear 409, then hands the work over.
//
// Mutating endpoints answer with the same payload as GET /:id (plus any
// extra result fields) so the page can replace its state in one go.
const router = express.Router();

const MAX_BYTES = ContractDocument.MAX_BYTES; // 15 MB
// Memory storage: the file goes straight into a Mongo Buffer (never to disk —
// deploy.ps1 resets the repo dir).
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_BYTES, files: 1 } });

// Extra files staff may attach (kind 'other'): scans and PDFs only, so the
// download route never serves anything a browser would execute.
const OTHER_TYPES = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg' };

const REFRESH_THROTTLE_MS = 15 * 60 * 1000;
const IN_PERSON_REFRESH_THROTTLE_MS = 5 * 1000;
const PURCHASER_ROLES = ['buyer', 'coBuyer', 'thirdBuyer'];
const SIGNING_MODES = ['remote', 'in_person', 'paper'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Short names for the stored PDFs (also accepted: the full kind names).
const DOCUMENT_ALIASES = {
  unsigned: 'agreement_unsigned',
  signed: 'agreement_signed',
  certificate: 'certificate',
  agreement_unsigned: 'agreement_unsigned',
  agreement_signed: 'agreement_signed',
};
const DOCUMENT_REF = { agreement_unsigned: 'unsigned', agreement_signed: 'signed', certificate: 'certificate' };
const DOCUMENT_SUFFIX = {
  agreement_unsigned: 'unsigned',
  agreement_signed: 'signed',
  certificate: 'certificate',
  code_sheet: 'code-sheet',
  welcome_packet: 'welcome-packet',
};
// v2 generated homeowner documents: stored copies are referenced from
// alarm.documents.* (contractDocuments.storeGeneratedDocument).
const ALARM_DOCUMENT_ALIASES = {
  code_sheet: 'code_sheet',
  'code-sheet': 'code_sheet',
  welcome_packet: 'welcome_packet',
  'welcome-packet': 'welcome_packet',
};
const ALARM_DOCUMENT_REF = { code_sheet: 'codeSheet', welcome_packet: 'welcomePacket' };

const who = (req) => (req.user && req.user.username) || '';
const str = (v, max = 200) => String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim().slice(0, max);
// Own-key lookup for request-controlled keys ('constructor', 'toString' must not resolve).
const own = (obj, key) => (typeof key === 'string' && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined);

// Wrap a handler so every throw becomes a mapped JSON error.
const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (res.headersSent) return res.destroy();
    // v2: a module another track ships (document templates, pay links) is not
    // installed yet — a clear 503 rather than the generic upstream_error.
    if (err && err.code === 'not_available') {
      return res.status(503).json({ error: 'not_available', message: err.message || 'This feature is not available yet' });
    }
    return sendError(res, err);
  }
};

// Other tracks' optional modules: the page shows "setup needed" instead of a
// dead button while one is missing.
function moduleAvailable(name) {
  try {
    require.resolve(`../services/contracts/${name}`);
    return true;
  } catch {
    return false;
  }
}

async function loadContract(id) {
  if (!mongoose.isValidObjectId(id)) throw contractError('not_found', 'Contract not found');
  const c = await AlarmContract.findById(id).lean();
  if (!c) throw contractError('not_found', 'Contract not found');
  return c;
}

// ---------------------------------------------------------------------------
// Input cleaning
// ---------------------------------------------------------------------------

/**
 * Purchasers from the send dialog → stored shape. Up to 3 (one per lot buyer
 * role). Couples sharing one inbox are fine (signers are deduped on
 * email+name, not email). Each signer needs a valid email unless the
 * contract is a paper one.
 */
function cleanPurchasers(list, { signingMode } = {}) {
  if (!Array.isArray(list)) throw contractError('validation_failed', 'Purchasers are required', { field: 'purchasers' });
  const rows = list.filter((p) => p && (str(p.name) || str(p.email)));
  if (!rows.length) throw contractError('validation_failed', 'Add at least one purchaser', { field: 'purchasers' });
  if (rows.length > PURCHASER_ROLES.length) {
    throw contractError('validation_failed', `At most ${PURCHASER_ROLES.length} purchasers`, { field: 'purchasers' });
  }
  const usedRoles = new Set();
  return rows.map((p, i) => {
    const role = PURCHASER_ROLES.includes(p.role) && !usedRoles.has(p.role) ? p.role : PURCHASER_ROLES.find((r) => !usedRoles.has(r));
    usedRoles.add(role);
    const email = str(p.email, 254).toLowerCase();
    const signs = p.signs !== false;
    if (!str(p.name)) throw contractError('validation_failed', `Purchaser ${i + 1} needs a name`, { field: `purchasers.${i}.name` });
    if (email && !EMAIL_RE.test(email)) {
      throw contractError('validation_failed', `"${email}" is not a valid email`, { field: `purchasers.${i}.email` });
    }
    if (signs && !email && signingMode !== 'paper') {
      throw contractError('validation_failed', 'Each purchaser who signs needs a valid email', { field: `purchasers.${i}.email` });
    }
    return { role, name: str(p.name), email, phone: str(p.phone, 40), signs };
  });
}

// Property snapshot fields present in `input` → { field: value }. Closing date
// is date-only (12:00 UTC).
function cleanProperty(input = {}) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const k of ['projectName', 'model', 'lotNumber', 'address']) {
    if (k in input) out[k] = str(input[k]);
  }
  if ('closingDate' in input) {
    const d = metrics.parseDateOnly(input.closingDate);
    if (d === undefined) throw contractError('validation_failed', 'Closing date is invalid', { field: 'property.closingDate' });
    out.closingDate = d;
  }
  return out;
}

function cleanSigningMode(v, fallback) {
  if (v == null || v === '') return fallback;
  if (!SIGNING_MODES.includes(v)) throw contractError('validation_failed', 'Signing mode must be remote, in_person or paper', { field: 'signingMode' });
  return v;
}

// Purchasers → lot buyers for "save to lot", keeping each buyer's marketing
// opt-out (matched by role, then email).
function purchasersToBuyers(purchasers, existing = []) {
  return purchasers.map((p) => {
    const prev = existing.find((b) => b.role === p.role) || existing.find((b) => p.email && b.email === p.email);
    return { role: p.role, name: p.name, email: p.email, phone: p.phone, optedOut: Boolean(prev && prev.optedOut) };
  });
}

// ---------------------------------------------------------------------------
// The detail payload (GET /:id and every action's answer)
// ---------------------------------------------------------------------------

function canPerformSafe(name, c) {
  try {
    return Boolean(ACTION_GUARDS[name](c));
  } catch {
    return false;
  }
}

function actionsFor(c) {
  const out = {};
  for (const [name, guard] of Object.entries(ACTION_GUARDS)) {
    try {
      out[name] = Boolean(guard(c));
    } catch {
      out[name] = false;
    }
  }
  return out;
}

// v2 alarm actions and their status guards (same idea as status.ACTION_GUARDS,
// kept here until they move into the shared module). A dead (declined /
// voided / cancelled) or replaced agreement gets no account number or codes
// (that would burn the sequence for nothing); the welcome packet ("your
// system is installed, connected and monitored") goes only to a signed
// agreement that is paying or about to.
const DEAD_STATUSES = ['declined', 'voided', 'canceled'];
const liveContract = (c) => Boolean(c) && c.isCurrent !== false && !DEAD_STATUSES.includes(c.status);
const ALARM_ACTION_GUARDS = Object.freeze({
  assign_account: (c) => liveContract(c),
  generate_codes: (c) => liveContract(c),
  send_welcome_packet: (c) => Boolean(c) && ['awaiting_payment', 'active', 'past_due', 'unpaid'].includes(c.status),
});

function alarmActionsFor(c) {
  const out = {};
  for (const [name, guard] of Object.entries(ALARM_ACTION_GUARDS)) out[name] = Boolean(guard(c));
  return out;
}

// Throws invalid_state (409) when the alarm action is not allowed right now.
function assertAlarmCan(action, c) {
  const guard = ALARM_ACTION_GUARDS[action];
  if (!guard) throw new Error(`Unknown alarm action "${action}"`);
  if (guard(c)) return;
  const why = !c || c.isCurrent === false ? 'has been replaced' : `is ${String(c.status || 'draft').replace(/_/g, ' ')}`;
  throw contractError('invalid_state', `Cannot ${action.replace(/_/g, ' ')}: this agreement ${why}`);
}

const toDate = (v) => {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

/**
 * A stored code sheet is stale when it was made before the current codes
 * (alarm.documents.codeSheetGeneratedAt, else the row's own timestamp, is
 * older than alarm.codesGeneratedAt). Pure; exported for tests.
 */
function codeSheetIsStale(doc, contract) {
  const a = (contract && contract.alarm) || {};
  const codesAt = toDate(a.codesGeneratedAt);
  if (!doc || !codesAt) return false;
  const madeAt = toDate((a.documents && a.documents.codeSheetGeneratedAt) || doc.updatedAt || doc.createdAt);
  return Boolean(madeAt) && madeAt < codesAt;
}

/**
 * Alarm bookkeeping flags for the detail payload (pure; exported for tests):
 *  - codesSet: codes exist (version > 0)
 *  - codesStale: the PIN holders (alarm.users) were edited after the codes
 *    were drawn — the PINs no longer match the people; regenerate
 *  - codeSheetStale: the stored code sheet predates the current codes
 * `events` are the contract's ContractEvents (newest first, as detail loads
 * them): a system_updated event whose meta.fields includes 'users' after
 * codesGeneratedAt marks the codes stale.
 */
function alarmFlags(contract, documents = [], events = []) {
  const a = (contract && contract.alarm) || {};
  const codesSet = Boolean(a.codesVersion > 0);
  const codesAt = toDate(a.codesGeneratedAt);
  const sheet = (documents || []).find((d) => d && d.kind === 'code_sheet') || null;
  const codesStale =
    codesSet &&
    Boolean(codesAt) &&
    (events || []).some((e) => {
      if (!e || e.type !== 'system_updated' || !e.meta || !Array.isArray(e.meta.fields) || !e.meta.fields.includes('users')) return false;
      const at = toDate(e.createdAt);
      return Boolean(at) && at > codesAt;
    });
  return { codesSet, codesStale, codeSheetStale: Boolean(sheet && codeSheetIsStale(sheet, contract)) };
}

function portalUserView(u, now) {
  return {
    _id: u._id,
    email: u.email,
    name: u.name || '',
    hasPassword: Boolean(u.passwordSetAt),
    passwordSetAt: u.passwordSetAt || null,
    invitePending: u.tokenPurpose === 'invite' && Boolean(u.tokenExpiresAt) && new Date(u.tokenExpiresAt) > now,
    inviteExpiresAt: u.tokenPurpose === 'invite' ? u.tokenExpiresAt || null : null,
    lastLoginAt: u.lastLoginAt || null,
    locked: Boolean(u.lockedUntil && new Date(u.lockedUntil) > now),
    disabled: Boolean(u.disabled),
  };
}

async function detail(id) {
  const now = new Date();
  const contract = await AlarmContract.findById(id)
    .populate('project', 'name marketingName')
    .populate('lot', 'lotNumber address model closing status')
    .lean();
  if (!contract) throw contractError('not_found', 'Contract not found');
  const lotId = (contract.lot && contract.lot._id) || contract.lot;
  const [events, payments, documents, portalUsers, history, setting] = await Promise.all([
    ContractEvent.find({ contract: contract._id }).sort({ createdAt: -1 }).limit(300).lean(),
    ContractPayment.find({ contract: contract._id }).sort({ periodStart: -1, createdAt: -1 }).lean(),
    ContractDocument.find({ contract: contract._id }).select('-data').sort({ createdAt: -1 }).lean(),
    // Explicit field list: never tokenHash / passwordHash.
    PortalUser.find({ contracts: contract._id })
      .select('email name passwordSetAt lastLoginAt tokenPurpose tokenExpiresAt lockedUntil disabled')
      .sort({ email: 1 })
      .lean(),
    AlarmContract.find({ lot: lotId, _id: { $ne: contract._id } })
      .select('number status isCurrent createdAt regeneratedFrom')
      .sort({ createdAt: -1 })
      .lean(),
    Setting.getSingleton(),
  ]);
  const b = contract.billing || {};
  const alarm = (setting && setting.alarm) || {};
  return {
    contract,
    // Words from the pricing snapshot (what the homeowner signed; configured
    // labels for legacy snapshots) so the page never hard-codes package names
    // or "HST".
    ...pricing.labelsFor(contract),
    events,
    payments,
    documents,
    portalUsers: portalUsers.map((u) => portalUserView(u, now)),
    history,
    actions: { ...actionsFor(contract), ...alarmActionsFor(contract) },
    nextChargeAt: metrics.nextChargeFor(contract),
    monthsActive: metrics.monthsActiveFor(contract, now),
    links: {
      stripeCustomer: b.customerId ? stripeClient.dashboardUrl(`customers/${b.customerId}`) : '',
      stripeSubscription: b.subscriptionId ? stripeClient.dashboardUrl(`subscriptions/${b.subscriptionId}`) : '',
    },
    config: {
      docusign: env.docusign.dispatchable,
      docusignConnect: env.docusign.connectEnabled,
      stripe: env.stripe.configured,
      stripeBillable: env.stripe.billable,
      stripeMode: env.stripe.mode,
    },
    // Global switches, so the page can say "reminders are off in Settings".
    globals: {
      paymentRemindersEnabled: alarm.paymentRemindersEnabled !== false,
      autoSendInvoices: alarm.autoSendInvoices !== false,
      sendFailedPaymentEmails: alarm.sendFailedPaymentEmails !== false,
      // v2
      requireClosedLot: Boolean(alarm.requireClosedLot),
      payLinkOnSign: alarm.payLinkOnSign !== false,
      sendWelcomePacketOnActivation: alarm.sendWelcomePacketOnActivation !== false,
      codeSheetInPortal: Boolean(alarm.codeSheetInPortal),
    },
    // v2: alarm account bookkeeping for the Alarm account card. The codes
    // themselves are NEVER here (POST /:id/alarm/codes/reveal, audited).
    // codesSet / codesStale (PIN holders edited after the draw) /
    // codeSheetStale (stored sheet older than the codes).
    ...alarmFlags(contract, documents, events),
    generatedDocuments: {
      codeSheet: documents.find((d) => d.kind === 'code_sheet') || null,
      welcomePacket: documents.find((d) => d.kind === 'welcome_packet') || null,
    },
    modules: { templates: moduleAvailable('templates'), paylink: moduleAvailable('paylink') },
  };
}

// Map a non-ok email result ({ok:false, skipped|error}) to a thrown error.
function emailResultError(r) {
  if (r.skipped === 'resend_not_configured') return contractError('not_configured', RESEND_NOT_CONFIGURED);
  if (r.skipped === 'not_implemented') return contractError('not_implemented', 'Contract emails are not available yet');
  if (r.skipped === 'no_recipient') return contractError('no_signer_email', 'The primary purchaser has no email address');
  if (r.skipped === 'disabled') return contractError('invalid_state', 'This email is turned off');
  if (r.skipped === 'not_paid' || r.skipped === 'not_open') return contractError('invalid_state', `This payment is ${r.skipped.replace('not_', 'not ')}`);
  if (r.skipped === 'claimed') return contractError('invalid_state', 'This email is being sent right now');
  if (r.error === 'not_found') return contractError('not_found', 'Payment not found');
  return contractError('email_failed', `Email failed: ${r.error || r.skipped || 'unknown error'}`);
}

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

router.get(
  '/summary',
  handle(async (req, res) => {
    const { project, projects, from, to } = req.query;
    const fromD = from ? metrics.parseDateOnly(from) : null;
    const toD = to ? metrics.parseDateOnly(to) : null;
    if (fromD === undefined || toD === undefined) throw contractError('validation_failed', 'Invalid date range');
    // `to` is inclusive of the whole day.
    const toEnd = toD ? new Date(toD.getTime() + 12 * 60 * 60 * 1000 - 1) : null;
    const fromStart = fromD ? new Date(fromD.getTime() - 12 * 60 * 60 * 1000) : null;
    res.json(await metrics.summary({ projectIds: metrics.toList(projects || project), from: fromStart, to: toEnd }));
  })
);

router.get(
  '/',
  handle(async (req, res) => {
    res.json(await metrics.listRows(req.query || {}));
  })
);

router.get(
  '/export.csv',
  handle(async (req, res) => {
    const csv = await metrics.exportCsv(req.query || {});
    const day = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="monitoring-contracts-${day}.csv"`);
    res.setHeader('Cache-Control', 'private, no-store');
    // BOM so Excel reads the accents in names as UTF-8.
    res.send(`﻿${csv}`);
  })
);

// ---------------------------------------------------------------------------
// v2: lot picker for new contracts (before /:id)
// ---------------------------------------------------------------------------

const CANDIDATE_FILTERS = ['closed', 'appointment', 'all'];
const CANDIDATE_LIMIT = { def: 100, max: 300 };
const escapeRegex = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * GET /candidate-lots query → { filter, q, limit, mongo } (pure; exported for
 * tests). Unknown filter → 'closed'; q must be a string (≤ 100, regex-escaped,
 * case-insensitive over lot, address and buyers); limit clamped to 1–300.
 */
function buildCandidateLotQuery(query = {}) {
  const qry = query && typeof query === 'object' ? query : {};
  const filter = CANDIDATE_FILTERS.includes(qry.filter) ? qry.filter : 'closed';
  const q = typeof qry.q === 'string' ? str(qry.q, 100) : '';
  const limit = Math.min(Math.max(Number.parseInt(qry.limit, 10) || CANDIDATE_LIMIT.def, 1), CANDIDATE_LIMIT.max);
  const mongo = { 'buyers.0': { $exists: true } };
  if (filter === 'closed') mongo['closing.closed'] = true;
  else if (filter === 'appointment') {
    mongo.$or = [{ status: { $in: ['scheduled', 'completed'] } }, { calendlyEventUri: { $nin: ['', null] } }];
  }
  if (q) {
    const r = new RegExp(escapeRegex(q), 'i');
    mongo.$and = [{ $or: [{ lotNumber: r }, { address: r }, { 'buyers.name': r }, { 'buyers.email': r }, { 'buyers.phone': r }] }];
  }
  return { filter, q, limit, mongo };
}

// Lots a contract can start from (at least one buyer). filter: closed
// (closing.closed) | appointment (scheduled / completed, or a Calendly event)
// | all; q searches lot, address and buyers. Each row carries the lot's
// current contract (number, status) so the picker can grey it out, and the
// answer repeats Setting.alarm.requireClosedLot for the hint text.
router.get(
  '/candidate-lots',
  handle(async (req, res) => {
    const { filter, limit, mongo } = buildCandidateLotQuery(req.query || {});
    const setting = await Setting.getSingleton();
    const requireClosedLot = Boolean(setting.alarm && setting.alarm.requireClosedLot);
    const lots = await Lot.find(mongo)
      .select('lotNumber address model buyers closing calendlyEvent.startTime calendlyEventUri status project updatedAt')
      .populate('project', 'name marketingName')
      .sort({ updatedAt: -1 })
      .limit(limit)
      .lean();
    const contracts = lots.length
      ? await AlarmContract.find({ lot: { $in: lots.map((l) => l._id) }, isCurrent: true })
          .select('lot number status needsAttention')
          .lean()
      : [];
    const byLot = new Map(contracts.map((c) => [String(c.lot), c]));
    const items = lots.map((l) => {
      const p = l.project && l.project._id ? l.project : { _id: l.project || null, name: '' };
      const c = byLot.get(String(l._id));
      return {
        _id: l._id,
        lotNumber: l.lotNumber || '',
        address: l.address || '',
        model: l.model || '',
        project: { _id: p._id, name: p.name || '', marketingName: p.marketingName || '' },
        buyers: (l.buyers || []).map((b) => ({ role: b.role, name: b.name || '', email: b.email || '', phone: b.phone || '' })),
        closing: { closed: Boolean(l.closing && l.closing.closed), closingDate: (l.closing && l.closing.closingDate) || null },
        calendlyEvent: { startTime: (l.calendlyEvent && l.calendlyEvent.startTime) || null },
        status: l.status || 'pending',
        contract: c ? { _id: c._id, number: c.number, status: c.status, needsAttention: c.needsAttention || '' } : null,
      };
    });
    res.json({ items, filter, requireClosedLot });
  })
);

// ---------------------------------------------------------------------------
// Create / read / edit / delete
// ---------------------------------------------------------------------------

router.post(
  '/',
  handle(async (req, res) => {
    const body = req.body || {};
    if (!mongoose.isValidObjectId(body.lotId)) throw contractError('validation_failed', 'Choose a lot', { field: 'lotId' });
    const lot = await Lot.findById(body.lotId).populate('project', 'name marketingName');
    if (!lot) throw contractError('not_found', 'Lot not found');
    const setting = await Setting.getSingleton();
    const alarm = setting.alarm || {};
    // v2: a closed lot is only a prerequisite when Settings say so
    // (requireClosedLot, default off) — a lot with a booked appointment can
    // start its agreement. Buyers are still required (cleanPurchasers).
    if (alarm.requireClosedLot && !(lot.closing && lot.closing.closed)) {
      throw contractError('lot_not_closed', 'Mark the lot closed before preparing its monitoring agreement (Monitoring settings require it)');
    }
    const existing = await AlarmContract.findOne({ lot: lot._id, isCurrent: true }).select('number status').lean();
    if (existing) {
      throw contractError('contract_exists', `This lot already has contract ${existing.number} (${existing.status.replace(/_/g, ' ')})`);
    }

    const signingMode = cleanSigningMode(body.signingMode, alarm.defaultSigningMode || 'remote');
    // Purchasers default to the lot's buyers (the dialog prefills them too).
    const rawPurchasers = Array.isArray(body.purchasers) && body.purchasers.length ? body.purchasers : (lot.buyers || []).map((b) => b.toObject());
    const purchasers = cleanPurchasers(rawPurchasers, { signingMode });
    const project = lot.project || {};
    const property = {
      projectName: project.marketingName || project.name || '',
      model: lot.model || '',
      lotNumber: lot.lotNumber || '',
      address: lot.address || '',
      closingDate: (lot.closing && lot.closing.closingDate) || null,
      ...cleanProperty(body.property),
    };

    const number = await AlarmContract.allocateNumber();
    const contract = await new AlarmContract({
      number,
      project: project._id || lot.project,
      lot: lot._id,
      property,
      purchasers,
      signingMode,
      termsVersion: alarm.termsVersion || '',
      notes: str(body.notes, 5000),
      createdBy: who(req),
    }).save(); // E11000 on the one-current-per-lot index → 409 contract_exists

    // "Save to the lot" rewrites the lot's buyers and model, which are Genius
    // Appointments data (its reminders, texts and calls go to those buyers):
    // like every lot write but closing, it needs Genius Appointments access
    // (docs/users-modules-design.md §2). Without it the flag is ignored; the
    // contract keeps its own purchasers and property either way.
    const saveToLot = Boolean(body.saveToLot) && can(req.user, 'appointments');
    const lotSet = { alarmContract: contract._id };
    if (saveToLot) {
      lotSet.buyers = purchasersToBuyers(purchasers, lot.buyers || []);
      if (property.model) lotSet.model = property.model;
    }
    await Lot.updateOne({ _id: lot._id }, { $set: lotSet });
    await logContractEvent({
      contract,
      type: 'created',
      actor: 'user',
      actorName: who(req),
      message: `Agreement ${number} prepared (${signingMode.replace('_', ' ')} signing)${saveToLot ? '; purchasers saved to the lot' : ''}`,
      toStatus: 'draft',
    });

    if (body.send && signingMode !== 'paper') {
      try {
        await envelopeSync.sendContract(contract._id, { user: who(req) });
      } catch (err) {
        // The draft stands; tell the client why sending failed.
        const { status, body: errBody } = httpErrorFor(err);
        if (status >= 500) console.error('[contracts] send after create failed', errBody.error, err.message);
        return res.status(status).json({ ...errBody, created: true, ...(await detail(contract._id)) });
      }
    }
    res.status(201).json(await detail(contract._id));
  })
);

router.get(
  '/:id',
  handle(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) throw contractError('not_found', 'Contract not found');
    res.json(await detail(req.params.id));
  })
);

// Draft only: purchasers, property, signingMode. Any status: reminders,
// invoice emails, notes.
router.patch(
  '/:id',
  handle(async (req, res) => {
    const body = req.body || {};
    const c = await loadContract(req.params.id);
    const draftSet = {};
    const anySet = {};
    const changes = [];

    const signingMode = 'signingMode' in body ? cleanSigningMode(body.signingMode, c.signingMode) : c.signingMode;
    if ('signingMode' in body && signingMode !== c.signingMode) {
      draftSet.signingMode = signingMode;
      changes.push(`signing mode ${signingMode.replace('_', ' ')}`);
    }
    if ('purchasers' in body) {
      draftSet.purchasers = cleanPurchasers(body.purchasers, { signingMode });
      changes.push('purchasers');
    } else if (draftSet.signingMode) {
      // A switch away from paper makes emails required again.
      cleanPurchasers(c.purchasers, { signingMode });
    }
    if ('property' in body) {
      const p = cleanProperty(body.property);
      for (const [k, v] of Object.entries(p)) draftSet[`property.${k}`] = v;
      if (Object.keys(p).length) changes.push('property');
    }

    const remindersEnabled = body.reminders && 'enabled' in body.reminders ? body.reminders.enabled : body.remindersEnabled;
    if (remindersEnabled != null) {
      anySet['reminders.enabled'] = Boolean(remindersEnabled);
      changes.push(`payment reminders ${remindersEnabled ? 'on' : 'off'}`);
    }
    const invoiceEnabled = body.invoiceEmails && 'enabled' in body.invoiceEmails ? body.invoiceEmails.enabled : body.invoiceEmailsEnabled;
    if (invoiceEnabled != null) {
      anySet['invoiceEmails.enabled'] = Boolean(invoiceEnabled);
      changes.push(`invoice emails ${invoiceEnabled ? 'on' : 'off'}`);
    }
    if ('notes' in body) {
      anySet.notes = String(body.notes == null ? '' : body.notes).slice(0, 5000);
      changes.push('notes');
    }

    const hasDraft = Object.keys(draftSet).length > 0;
    if (!hasDraft && !Object.keys(anySet).length) return res.json(await detail(c._id));
    if (hasDraft) assertCan('edit', c);

    // Draft edits are a compare-and-set on "still a draft nobody is sending",
    // so an edit can't slip in between the send claim and the envelope.
    const filter = hasDraft ? { _id: c._id, status: 'draft', 'envelope.sendClaimedAt': null } : { _id: c._id };
    const r = await AlarmContract.updateOne(filter, { $set: { ...draftSet, ...anySet } }, { runValidators: true });
    if (!r.matchedCount) throw contractError('invalid_state', 'The agreement is being sent and can no longer be edited');
    await logContractEvent({
      contract: c,
      type: 'updated',
      actor: 'user',
      actorName: who(req),
      message: `Updated ${changes.join(', ')}`,
      meta: { fields: [...Object.keys(draftSet), ...Object.keys(anySet)] },
    });
    res.json(await detail(c._id));
  })
);

router.delete(
  '/:id',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    assertCan('delete', c);
    const r = await AlarmContract.deleteOne({ _id: c._id, status: 'draft', 'envelope.sendClaimedAt': null });
    if (!r.deletedCount) throw contractError('invalid_state', 'Only an unsent draft can be deleted');
    await Promise.all([ContractDocument.deleteMany({ contract: c._id }), ContractEvent.deleteMany({ contract: c._id })]);

    // If this draft replaced a declined / voided contract, that one becomes
    // the lot's current contract again (so it can be regenerated later).
    let restored = null;
    if (c.regeneratedFrom) {
      try {
        const u = await AlarmContract.updateOne({ _id: c.regeneratedFrom, isCurrent: false }, { $set: { isCurrent: true } });
        if (u.modifiedCount) restored = c.regeneratedFrom;
      } catch (err) {
        // Another current contract exists (unique index): leave it.
        console.warn('[contracts] could not restore previous contract', err.message);
      }
    }
    await Lot.updateOne({ _id: c.lot, alarmContract: c._id }, { $set: { alarmContract: restored } });
    res.json({ ok: true, deleted: String(c._id), restored: restored ? String(restored) : null });
  })
);

// ---------------------------------------------------------------------------
// Agreement + signing
// ---------------------------------------------------------------------------

router.get(
  '/:id/agreement-preview.pdf',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    // Rendered on the fly, nothing stored — except the price table: a DRAFT
    // render freezes today's prices on the contract (agreementPdf
    // freezePriceTable), which is how a paper agreement printed from here
    // gets its pricing snapshot at upload time (envelopeSync.completePaperSigning)
    // even if Settings prices move in between. Sent contracts print their
    // frozen table; staff download the stored copy (documents/unsigned) to
    // see exactly what was signed.
    const pdf = await agreementPdf.renderAgreementForContract(c);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${c.number}-preview.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(pdf);
  })
);

router.post(
  '/:id/send',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    assertCan('send', c);
    // Claim (draft + sendClaimedAt) → PDF → envelope → sent, rolled back on
    // failure, all inside envelopeSync.
    await envelopeSync.sendContract(c._id, { user: who(req) });
    res.json(await detail(c._id));
  })
);

// In-person signing on a tablet: a single-use embedded signing URL for one
// purchaser. DocuSign answers not_your_turn until the previous signer is done.
router.post(
  '/:id/signing-view',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    assertCan('signing_view', c);
    const wanted = req.body && req.body.recipientId ? String(req.body.recipientId) : '';
    const signers = (c.purchasers || []).filter((p) => p.signs !== false && p.recipientId && p.clientUserId);
    const p = wanted
      ? signers.find((s) => s.recipientId === wanted)
      : signers
          .filter((s) => !['signed', 'completed', 'declined'].includes(s.signStatus))
          .sort((a, b) => (a.routingOrder || 0) - (b.routingOrder || 0))[0];
    if (!p) throw contractError('invalid_state', 'No purchaser is waiting to sign in person');
    if (['signed', 'completed'].includes(p.signStatus)) throw contractError('invalid_state', `${p.name} has already signed`);
    const returnUrl = `${env.appUrl}/contracts/${c._id}/signing-return?recipientId=${encodeURIComponent(p.recipientId)}`;
    const { url } = await docusign.createRecipientView(c.envelope.id, {
      recipientId: p.recipientId,
      name: p.name,
      email: p.email,
      clientUserId: p.clientUserId,
      returnUrl,
    });
    await logContractEvent({
      contract: c,
      type: 'admin_action',
      actor: 'user',
      actorName: who(req),
      message: `Opened in-person signing for ${p.name}`,
      meta: { recipientId: p.recipientId },
    });
    res.json({ url, recipientId: p.recipientId, name: p.name });
  })
);

router.post(
  '/:id/resend',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    assertCan('resend', c);
    await envelopeSync.resendContract(c._id, { user: who(req) });
    res.json(await detail(c._id));
  })
);

router.post(
  '/:id/void',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    assertCan('void', c);
    const reason = str(req.body && req.body.reason, 200);
    if (!reason) throw contractError('validation_failed', 'A reason is required to void', { field: 'reason' });
    await envelopeSync.voidContract(c._id, { reason, user: who(req) });
    res.json(await detail(c._id));
  })
);

// After a decline, a void or a cancellation: a fresh draft with the same
// purchasers and property (staff edit them for a new owner). The old contract keeps its documents and history (isCurrent
// false) for audit.
router.post(
  '/:id/regenerate',
  handle(async (req, res) => {
    const old = await loadContract(req.params.id);
    assertCan('regenerate', old);
    if (!old.isCurrent) throw contractError('invalid_state', 'This contract has already been replaced');
    const setting = await Setting.getSingleton();
    const signingMode = cleanSigningMode(req.body && req.body.signingMode, old.signingMode === 'paper' ? 'remote' : old.signingMode);

    // Retire the old one first (compare-and-set) so the partial unique index
    // lets the new draft in; undone below if the create fails.
    const retire = await AlarmContract.updateOne(
      { _id: old._id, isCurrent: true, status: { $in: ['declined', 'voided', 'canceled'] } },
      { $set: { isCurrent: false } }
    );
    if (!retire.modifiedCount) throw contractError('invalid_state', 'This contract changed; reload and try again');

    let fresh;
    try {
      const number = await AlarmContract.allocateNumber();
      fresh = await new AlarmContract({
        number,
        project: old.project,
        lot: old.lot,
        regeneratedFrom: old._id,
        property: old.property,
        purchasers: (old.purchasers || []).map((p) => ({ role: p.role, name: p.name, email: p.email, phone: p.phone, signs: p.signs !== false })),
        signingMode,
        termsVersion: (setting.alarm && setting.alarm.termsVersion) || old.termsVersion || '',
        notes: old.notes || '',
        createdBy: who(req),
      }).save();
    } catch (err) {
      await AlarmContract.updateOne({ _id: old._id, isCurrent: false }, { $set: { isCurrent: true } }).catch(() => {});
      throw err;
    }
    await Lot.updateOne({ _id: old.lot }, { $set: { alarmContract: fresh._id } });
    await logContractEvent({
      contract: old,
      type: 'regenerated',
      actor: 'user',
      actorName: who(req),
      message: `Replaced by ${fresh.number}`,
      meta: { contractId: String(fresh._id) },
    });
    await logContractEvent({
      contract: fresh,
      type: 'created',
      actor: 'user',
      actorName: who(req),
      message: `Agreement ${fresh.number} prepared to replace ${old.number} (${old.status})`,
      toStatus: 'draft',
      meta: { regeneratedFrom: String(old._id) },
    });
    res.status(201).json(await detail(fresh._id));
  })
);

// Pull the latest from DocuSign (and Stripe when billing exists). Throttled
// to once per 15 minutes per envelope, except when a completed envelope is
// still missing its documents (the completion tail needs a nudge).
router.post(
  '/:id/refresh',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    const hasEnvelope = Boolean(c.envelope && c.envelope.id);
    const hasBilling = Boolean(c.billing && (c.billing.customerId || c.billing.checkoutSessionId));
    if (!hasEnvelope && !hasBilling) throw contractError('invalid_state', 'Nothing to refresh yet: the agreement has not been sent');
    const result = { envelope: null, stripe: null, warnings: [] };

    if (hasEnvelope) {
      const e = c.envelope;
      const stuck = e.status === 'completed' && (!e.completionDoneAt || !(c.documents && c.documents.signed));
      const last = e.lastSyncedAt ? new Date(e.lastSyncedAt).getTime() : 0;
      // In-person signing at a closing table: the return page refreshes right
      // after each signer finishes, so only a short throttle applies while the
      // envelope is still out for signature.
      const inPersonLive = c.signingMode === 'in_person' && (e.status === 'sent' || e.status === 'delivered');
      const wait = last + (inPersonLive ? IN_PERSON_REFRESH_THROTTLE_MS : REFRESH_THROTTLE_MS) - Date.now();
      if (!stuck && wait > 0) {
        result.envelope = { throttled: true, retryAfter: Math.ceil(wait / 1000) };
      } else if (!env.docusign.configured) {
        result.warnings.push('DocuSign is not configured');
      } else {
        result.envelope = await envelopeSync.applyEnvelopeStatus(e.id, { actor: 'user', actorName: who(req) });
        // A completed envelope whose tail never finished: run it now.
        const now = await AlarmContract.findById(c._id).select('envelope.status envelope.completionDoneAt').lean();
        if (now && now.envelope && now.envelope.status === 'completed' && !now.envelope.completionDoneAt) {
          try {
            result.completion = await envelopeSync.completeEnvelope(c._id, { actor: 'user', actorName: who(req) });
          } catch (err) {
            result.warnings.push(`Completion steps failed: ${err.message}`);
          }
        }
      }
    }
    if (hasBilling) {
      if (!env.stripe.configured) {
        result.warnings.push('Stripe is not configured');
      } else {
        try {
          result.stripe = await billing.reconcileContract(c._id, { actor: 'user' });
        } catch (err) {
          result.warnings.push(`Stripe sync failed: ${httpErrorFor(err).body.message}`);
        }
      }
    }
    res.json({ refresh: result, ...(await detail(c._id)) });
  })
);

// Multer errors (file too big, wrong field) → our error codes.
function singleFile(field) {
  return (req, res, next) =>
    upload.single(field)(req, res, (err) => {
      if (!err) return next();
      if (err.code === 'LIMIT_FILE_SIZE') return sendError(res, contractError('document_too_large', 'The file is larger than 15 MB'));
      return sendError(res, contractError('invalid_document', err.message || 'Upload failed'));
    });
}

// Paper contract: upload the signed PDF, then the same tail as a DocuSign
// completion (portal users, welcome email, payment).
router.post(
  '/:id/manual-signed',
  singleFile('file'),
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    assertCan('manual_signed', c);
    if (!req.file) throw contractError('invalid_document', 'Attach the signed agreement PDF', { field: 'file' });
    const body = req.body || {};
    const signedAt = body.signedAt ? metrics.parseDateOnly(body.signedAt) : new Date();
    if (signedAt === undefined || signedAt === null) throw contractError('validation_failed', 'Signed date is invalid', { field: 'signedAt' });
    await envelopeSync.completeManualSigned(c._id, {
      pdfBuffer: req.file.buffer,
      filename: str(req.file.originalname, 200),
      package: body.package,
      signedAt,
      note: String(body.note || '').slice(0, 2000),
      actor: who(req),
    });
    res.json(await detail(c._id));
  })
);

// Extra documents (kind 'other'): scans, amendments. Any status.
router.post(
  '/:id/documents',
  singleFile('file'),
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    const f = req.file;
    if (!f || !f.buffer || !f.buffer.length) throw contractError('invalid_document', 'Choose a file to upload', { field: 'file' });
    const ext = OTHER_TYPES[f.mimetype];
    if (!ext) throw contractError('invalid_document', 'Upload a PDF, PNG or JPEG file', { field: 'file' });
    if (ext === 'pdf' && f.buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
      throw contractError('invalid_document', 'The uploaded file is not a PDF', { field: 'file' });
    }
    const sha256 = crypto.createHash('sha256').update(f.buffer).digest('hex');
    const note = String((req.body && req.body.note) || '').slice(0, 2000);
    const doc = await ContractDocument.create({
      contract: c._id,
      envelopeId: '',
      kind: 'other',
      source: 'upload',
      filename: str(f.originalname, 200) || `${c.number}-document.${ext}`,
      contentType: f.mimetype,
      data: f.buffer,
      size: f.buffer.length,
      sha256,
      note,
      uploadedBy: who(req),
    });
    await logContractEvent({
      contract: c,
      type: 'document_uploaded',
      actor: 'user',
      actorName: who(req),
      message: `Uploaded ${doc.filename}${note ? ` (${note.slice(0, 200)})` : ''}`,
      meta: { documentId: String(doc._id), sha256, size: doc.size },
    });
    res.status(201).json(await detail(c._id));
  })
);

// ---------------------------------------------------------------------------
// v2: alarm account, panel codes, generated documents, pay link
// (registered BEFORE GET /:id/documents/:kind so the .pdf paths match first)
// ---------------------------------------------------------------------------

const INSTALLATION_STATUSES = ['pending', 'scheduled', 'installed'];
const ALARM_SYSTEM_FIELDS = ['panelModel', 'keypads', 'sensors', 'connection', 'appName'];
const MAX_ALARM_USERS = 6;
const MAX_CALL_LIST = 8;
// Multi-line text (notes): trimmed, capped, newlines kept.
const text = (v, max) => String(v == null ? '' : v).trim().slice(0, max);

// "2026-12-13" for `date` in the business timezone: an installer marking the
// system installed at 21:00 Toronto time on the 13th must not get the 14th
// (the UTC calendar day).
function dayKeyIn(date, timeZone = DEFAULT_TIMEZONE) {
  const d = date instanceof Date ? date : new Date(date);
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

// Stored PIN holder → the comparable shape cleanAlarmInput produces.
const normalizeUser = (u) => ({
  name: String((u && u.name) || '').trim(),
  type: u && u.type === 'main' ? 'main' : 'user',
  purchaserIndex: u && Number.isInteger(u.purchaserIndex) ? u.purchaserIndex : null,
});
const sameUsers = (a, b) =>
  a.length === b.length && a.every((u, i) => u.name === b[i].name && u.type === b[i].type && u.purchaserIndex === b[i].purchaserIndex);

/**
 * PATCH /:id/alarm body → { set, changes, becameInstalled } (pure; exported
 * for tests). Only keys present in `body` are touched; every text field must
 * be a string (objects, arrays, numbers and booleans are rejected, never
 * coerced). Limits: system fields ≤ 120, notes ≤ 2000, users ≤ 6 (name ≤ 80,
 * type main|user, exactly one main, purchaserIndex an integer 0–2), callList
 * ≤ 8 (name ≤ 80 + phone ≤ 40 required, relationship ≤ 80), installationStatus
 * enum, installedOn a YYYY-MM-DD string (date-only), installedBy ≤ 80. A
 * `users` list identical to the stored one is not a change (so the codes'
 * staleness flag only reacts to real edits). Flipping the status to installed
 * without a date stamps today — in `timezone` (Settings schedule timezone).
 * @throws validation_failed (with `field`)
 */
function cleanAlarmInput(body, current = {}, { today = new Date(), timezone = DEFAULT_TIMEZONE } = {}) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const cur = (current && current.alarm) || {};
  const set = {};
  const changes = [];
  const bad = (msg, field) => contractError('validation_failed', msg, { field });
  const limited = (v, max, label, field, { multiline = false, required = false } = {}) => {
    if (v != null && typeof v !== 'string') throw bad(`${label} must be text`, field);
    const out = multiline ? text(v, max + 1) : str(v, max + 1);
    if (required && !out) throw bad(`${label} is required`, field);
    if (out.length > max) throw bad(`${label} is longer than ${max} characters`, field);
    return out;
  };

  if ('system' in b) {
    const sys = b.system;
    if (!sys || typeof sys !== 'object' || Array.isArray(sys)) throw bad('System details must be an object', 'system');
    for (const k of ALARM_SYSTEM_FIELDS) {
      if (k in sys) set[`alarm.system.${k}`] = limited(sys[k], 120, `System ${k}`, `system.${k}`);
    }
    if ('notes' in sys) set['alarm.system.notes'] = limited(sys.notes, 2000, 'System notes', 'system.notes', { multiline: true });
    changes.push('system details');
  }

  if ('users' in b) {
    if (!Array.isArray(b.users)) throw bad('Panel users must be a list', 'users');
    if (b.users.length > MAX_ALARM_USERS) throw bad(`At most ${MAX_ALARM_USERS} panel users`, 'users');
    const users = b.users.map((u, i) => {
      if (!u || typeof u !== 'object') throw bad(`User ${i + 1} is invalid`, `users.${i}`);
      const name = limited(u.name, 80, `User ${i + 1}'s name`, `users.${i}.name`, { required: true });
      const type = u.type == null || u.type === '' ? 'user' : u.type;
      if (!codes.USER_TYPES.includes(type)) throw bad(`User ${i + 1}: type must be main or user`, `users.${i}.type`);
      const raw = u.purchaserIndex;
      let purchaserIndex = null;
      if (raw != null && raw !== '') {
        // An integer, or a string of digits; true/1.5/'1e1'/{} are rejected.
        const ok = (typeof raw === 'number' && Number.isInteger(raw)) || (typeof raw === 'string' && /^\d{1,2}$/.test(raw));
        purchaserIndex = ok ? Number(raw) : -1;
        if (!(purchaserIndex >= 0 && purchaserIndex < PURCHASER_ROLES.length)) {
          throw bad(`User ${i + 1}: purchaserIndex must be 0–${PURCHASER_ROLES.length - 1}`, `users.${i}.purchaserIndex`);
        }
      }
      return { name, type, purchaserIndex };
    });
    if (users.length && users.filter((u) => u.type === 'main').length !== 1) throw bad('Choose exactly one main user', 'users');
    if (!sameUsers(users, (Array.isArray(cur.users) ? cur.users : []).map(normalizeUser))) {
      set['alarm.users'] = users;
      changes.push('panel users');
    }
  }

  if ('callList' in b) {
    if (!Array.isArray(b.callList)) throw bad('The call list must be a list', 'callList');
    if (b.callList.length > MAX_CALL_LIST) throw bad(`At most ${MAX_CALL_LIST} people on the call list`, 'callList');
    set['alarm.callList'] = b.callList.map((e, i) => {
      if (!e || typeof e !== 'object') throw bad(`Call list entry ${i + 1} is invalid`, `callList.${i}`);
      return {
        name: limited(e.name, 80, `Call list entry ${i + 1}: name`, `callList.${i}.name`, { required: true }),
        relationship: limited(e.relationship, 80, `Call list entry ${i + 1}: relationship`, `callList.${i}.relationship`),
        phone: limited(e.phone, 40, `Call list entry ${i + 1}: phone`, `callList.${i}.phone`, { required: true }),
      };
    });
    changes.push('call list');
  }

  let becameInstalled = false;
  if ('installationStatus' in b) {
    const st = b.installationStatus;
    if (!INSTALLATION_STATUSES.includes(st)) throw bad('Installation status must be pending, scheduled or installed', 'installationStatus');
    set['alarm.installationStatus'] = st;
    if (st !== (cur.installationStatus || 'pending')) changes.push(`installation ${st}`);
    if (st === 'installed' && cur.installationStatus !== 'installed') {
      becameInstalled = true;
      if (!('installedOn' in b) && !cur.installedOn) set['alarm.installedOn'] = metrics.parseDateOnly(dayKeyIn(today, timezone));
    }
  }
  if ('installedOn' in b) {
    if (b.installedOn != null && typeof b.installedOn !== 'string') throw bad('Installed-on date must be a YYYY-MM-DD string', 'installedOn');
    const d = metrics.parseDateOnly(b.installedOn);
    if (d === undefined) throw bad('Installed-on date is invalid', 'installedOn');
    set['alarm.installedOn'] = d;
    changes.push('installation date');
  }
  if ('installedBy' in b) {
    set['alarm.installedBy'] = limited(b.installedBy, 80, 'Installer', 'installedBy');
    changes.push('installer');
  }
  if ('installNotes' in b) {
    set['alarm.installNotes'] = limited(b.installNotes, 2000, 'Installation notes', 'installNotes', { multiline: true });
    changes.push('installation notes');
  }
  return { set, changes, becameInstalled };
}

// System details, PIN holders, emergency call list, installation. Any status.
router.patch(
  '/:id/alarm',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    const setting = await Setting.getSingleton();
    const { set, changes, becameInstalled } = cleanAlarmInput(req.body, c, { timezone: resolveScheduleTimezone(setting) });
    if (!Object.keys(set).length) return res.json(await detail(c._id));
    await AlarmContract.updateOne({ _id: c._id }, { $set: set }, { runValidators: true });
    await logContractEvent({
      contract: c,
      type: 'system_updated',
      actor: 'user',
      actorName: who(req),
      message: `Alarm account updated: ${changes.join(', ')}`,
      meta: { fields: Object.keys(set).map((k) => k.replace(/^alarm\./, '')) },
    });
    if (becameInstalled) {
      // Now that the system IS installed, a blank installer takes the
      // Settings default (install.installerName); staff values are kept.
      await alarmAccount.ensureAlarmDefaults(c._id, setting).catch((err) => console.warn('[contracts] install defaults not filled', err.message));
      const fresh = await AlarmContract.findById(c._id).select('alarm.installedOn alarm.installedBy').lean();
      const a = (fresh && fresh.alarm) || {};
      const on = contractDocuments.fmtDateOnly(a.installedOn);
      await logContractEvent({
        contract: c,
        type: 'installed',
        actor: 'user',
        actorName: who(req),
        message: `System installed${on ? ` on ${on}` : ''}${a.installedBy ? ` by ${a.installedBy}` : ''}`,
        meta: { installedOn: a.installedOn || null, installedBy: a.installedBy || '' },
        mirror: true,
      });
    }
    res.json(await detail(c._id));
  })
);

// Idempotent: a contract that already has a number keeps it (assigned:false).
// Refused for dead / replaced agreements (the sequence is never burnt for them).
router.post(
  '/:id/alarm/assign-account',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    assertAlarmCan('assign_account', c);
    const account = await alarmAccount.assignAccountNumber(c._id, { actor: 'user', actorName: who(req) });
    res.json({ account, ...(await detail(c._id)) });
  })
);

// Generate (or, with { regenerate: true }, replace) the panel codes
// (codes.generateAndSave: the regenerate gate, the PIN holders, the stale
// code sheet withdrawn). The values are returned ONCE here; afterwards only
// the audited reveal shows them.
router.post(
  '/:id/alarm/codes/generate',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    assertAlarmCan('generate_codes', c);
    const regenerate = Boolean(req.body && req.body.regenerate === true);
    const { codes: generated, version } = await codes.generateAndSave(c._id, { regenerate, actor: 'user', actorName: who(req) });
    res.json({
      codes: { passcode: generated.passcode, duressPhrase: generated.duressPhrase, duressPin: generated.duressPin, pins: generated.pins },
      version,
      ...(await detail(c._id)),
    });
  })
);

// Audited (codes_viewed { version, via: 'reveal' } + alarm.codesViewedAt/By).
router.post(
  '/:id/alarm/codes/reveal',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    const r = await codes.revealCodes(c._id, { actor: 'user', actorName: who(req), via: 'reveal' });
    res.json({
      codes: { passcode: r.passcode, duressPhrase: r.duressPhrase, duressPin: r.duressPin, pins: r.pins },
      version: r.version,
      generatedAt: r.generatedAt,
    });
  })
);

// 'both' renders the welcome packet FIRST (it needs no codes), then the code
// sheet, so a contract without codes yet still gets its packet.
const GENERATE_ORDER = ['welcome_packet', 'code_sheet'];

/** body.kind → the kinds to render, in order, or null when invalid (pure; exported for tests). */
function generateKindsFor(kind) {
  if (kind === 'both') return GENERATE_ORDER.slice();
  return own(contractDocuments.GENERATED_KINDS, kind) ? [kind] : null;
}

// { kind: 'code_sheet' | 'welcome_packet' | 'both', store: true } → renders
// (and stores unless store === false) → { generated: [...] } + detail. For
// 'both' each kind is reported on its own ({ kind, ok, stored, documentId,
// size } or { kind, ok:false, error, message }) and the answer is 200 as long
// as one of them worked; a single kind keeps its error status.
router.post(
  '/:id/documents/generate',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    const body = req.body || {};
    const kinds = generateKindsFor(body.kind);
    if (!kinds) throw contractError('validation_failed', 'kind must be code_sheet, welcome_packet or both', { field: 'kind' });
    const store = body.store !== false;
    const generated = [];
    let firstError = null;
    for (const kind of kinds) {
      try {
        const r = await contractDocuments.generateDocument(c._id, kind, { actor: 'user', actorName: who(req), store });
        generated.push({ kind, ok: true, stored: Boolean(r.document), documentId: r.document ? String(r.document._id) : null, size: r.buffer.length });
      } catch (err) {
        if (kinds.length === 1) throw err;
        const { status, body: eb } = httpErrorFor(err);
        if (status >= 500) console.error('[contracts]', eb.error, err && err.message);
        generated.push({ kind, ok: false, error: eb.error, message: eb.message });
        firstError = firstError || err;
      }
    }
    if (firstError && !generated.some((g) => g.ok)) throw firstError;
    res.json({ generated, ...(await detail(c._id)) });
  })
);

function sendPdfInline(res, pdf, filename) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Length', pdf.length);
  res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(pdf);
}

// Fresh renders for the browser (nothing stored unless ?store=1).
function previewRoute(kind) {
  const spec = contractDocuments.GENERATED_KINDS[kind];
  return handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    const store = req.query.store === '1' || req.query.store === 'true';
    const actor = { actor: 'user', actorName: who(req) };
    const pdf = store
      ? (await contractDocuments.generateDocument(c._id, kind, { ...actor, store: true })).buffer
      : await (kind === 'code_sheet' ? contractDocuments.renderCodeSheet(c._id, actor) : contractDocuments.renderWelcomePacket(c._id, actor));
    sendPdfInline(res, pdf, `${c.number}-${spec.suffix}.pdf`);
  });
}
router.get('/:id/documents/code-sheet.pdf', previewRoute('code_sheet'));
router.get('/:id/documents/welcome-packet.pdf', previewRoute('welcome_packet'));

// Email the welcome packet now (staff asked: ignores the once-only claim).
// Signed agreements only (awaiting payment or billing): never a draft, a
// voided or a cancelled one.
router.post(
  '/:id/send-welcome-packet',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    assertAlarmCan('send_welcome_packet', c);
    const r = await contractDocuments.sendWelcomePacket(c._id, { actor: 'user', actorName: who(req), force: true });
    if (!r.ok) {
      if (r.skipped === 'not_available') {
        throw contractError('not_available', 'The welcome packet email is not available yet (document templates are not installed)', { status: 503 });
      }
      if (r.error === 'not_found') throw contractError('not_found', 'Contract not found');
      throw emailResultError(r);
    }
    res.json({ sent: true, messageId: r.messageId || '', ...(await detail(c._id)) });
  })
);

// A pay link without its magic token (the '#t=…' fragment): what the admin
// answer carries by default. The token logs the homeowner in without a
// password, so staff only get it on an explicit, audited { reveal: true }.
const stripLinkToken = (url) => String(url || '').split('#')[0];

// Magic "set up your payment" link(s), emailed to the signers (S3 paylink).
// Answer: { urls: [{ email, url }], sent, revealed } + detail; `url` is the
// password-protected pay page unless body.reveal === true (phone support:
// logged as admin_action { revealed: true }).
router.post(
  '/:id/send-pay-link',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    assertCan('payment_link', c);
    const reveal = Boolean(req.body && req.body.reveal === true);
    let paylink;
    try {
      paylink = require('../services/contracts/paylink');
    } catch (err) {
      if (err && err.code === 'MODULE_NOT_FOUND' && /paylink/.test(String(err.message))) {
        throw contractError('not_available', 'Pay links are not available yet', { status: 503 });
      }
      throw err;
    }
    if (typeof paylink.issuePayLinksForContract !== 'function') throw contractError('not_available', 'Pay links are not available yet', { status: 503 });
    const r = await paylink.issuePayLinksForContract(c._id, { actor: 'user', actorName: who(req), send: true });
    if (r && r.skipped === 'no_recipient') throw contractError('no_signer_email', 'No purchaser has an email address to send the payment link to');
    if (r && r.skipped === 'not_awaiting_payment') throw contractError('invalid_state', 'This contract is not awaiting its first payment');
    if (r && r.skipped === 'package_missing') throw contractError('package_missing', 'Choose a package before sending the payment link');
    if (r && r.skipped) throw contractError('invalid_state', `The payment link could not be sent (${String(r.skipped).replace(/_/g, ' ')})`);
    // Links are minted even when the email cannot go out (Resend not set up
    // yet, or down): the staff member can still copy them, so answer 200 with
    // a warning instead of hiding the links behind a 502.
    const failed = (r && Array.isArray(r.results) ? r.results : []).filter((x) => x && x.error);
    const warning =
      r && r.sent === 0 && failed.length
        ? /not_configured/.test(failed[0].error)
          ? `${RESEND_NOT_CONFIGURED}. The link was created but not emailed.`
          : `The payment link email failed: ${failed[0].error}`
        : failed.length
          ? `${failed.length} of ${r.results.length} emails failed: ${failed[0].error}`
          : '';
    const urls = ((r && r.urls) || []).map((u) => ({ email: (u && u.email) || '', url: reveal ? (u && u.url) || '' : stripLinkToken(u && u.url) }));
    if (reveal && urls.length) {
      await logContractEvent({
        contract: c,
        type: 'admin_action',
        actor: 'user',
        actorName: who(req),
        message: `Pay link${urls.length === 1 ? '' : 's'} shown to staff for phone support`,
        meta: { revealed: true, count: urls.length },
      });
    }
    res.json({ urls, sent: (r && r.sent) || 0, revealed: reveal, ...(warning ? { warning } : {}), ...(await detail(c._id)) });
  })
);

/**
 * The :kind param of GET /:id/documents/:kind → { kind, ref } for a named
 * kind (ref = the ContractDocument id the contract points at, or null → newest
 * row of the kind), { id } for a document id, null for anything else (pure;
 * exported for tests).
 */
function resolveStoredDocumentRef(c, param) {
  const kind = own(DOCUMENT_ALIASES, param) || own(ALARM_DOCUMENT_ALIASES, param) || null;
  if (kind) {
    const ref = ALARM_DOCUMENT_REF[kind]
      ? c && c.alarm && c.alarm.documents && c.alarm.documents[ALARM_DOCUMENT_REF[kind]]
      : c && c.documents && c.documents[DOCUMENT_REF[kind]];
    return { kind, ref: ref || null, id: null };
  }
  if (typeof param === 'string' && mongoose.isValidObjectId(param)) return { kind: null, ref: null, id: param };
  return null;
}

// Stream a stored document: unsigned | signed | certificate (or the full
// kind names), code_sheet | welcome_packet (v2 generated copies), or a
// document id for 'other' uploads. Never cached. A code sheet is a reveal of
// the panel codes: audited (codes_viewed via 'download') and refused when it
// predates the current codes.
router.get(
  '/:id/documents/:kind',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    const target = resolveStoredDocumentRef(c, req.params.kind);
    let doc = null;
    if (target && target.kind) {
      if (target.ref) doc = await ContractDocument.findOne({ _id: target.ref, contract: c._id }).lean();
      if (!doc) doc = await ContractDocument.findOne({ contract: c._id, kind: target.kind }).sort({ createdAt: -1 }).lean();
    } else if (target && target.id) {
      doc = await ContractDocument.findOne({ _id: target.id, contract: c._id }).lean();
    }
    if (!doc || !doc.data) throw contractError('not_found', 'Document not found');
    if (doc.kind === 'code_sheet') {
      if (codeSheetIsStale(doc, c)) {
        throw contractError('invalid_state', 'The stored code sheet predates the current panel codes; generate a new one');
      }
      await codes.auditCodesViewed(c, {
        actor: 'user',
        actorName: who(req),
        via: 'download',
        version: (c.alarm && c.alarm.codesVersion) || 1,
        meta: { documentId: String(doc._id) },
      });
    }
    // Stored code sheets are encrypted at rest (ContractDocument.encrypted);
    // openDocumentData decrypts those and passes every other row through.
    const data = contractDocuments.openDocumentData(doc);
    const filename =
      doc.kind === 'other'
        ? (doc.filename || `${c.number}-document`).replace(/["\\\r\n]/g, '_')
        : `${c.number}-${DOCUMENT_SUFFIX[doc.kind]}.pdf`;
    res.setHeader('Content-Type', doc.contentType || 'application/pdf');
    res.setHeader('Content-Length', data.length);
    res.setHeader('Content-Disposition', `${req.query.inline === '1' ? 'inline' : 'attachment'}; filename="${filename}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(data);
  })
);

// ---------------------------------------------------------------------------
// After signing
// ---------------------------------------------------------------------------

router.post(
  '/:id/set-package',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    assertCan('set_package', c);
    const note = String((req.body && req.body.note) || '').trim();
    if (!note) throw contractError('validation_failed', 'Add a note saying how the package was confirmed', { field: 'note' });
    await envelopeSync.setPackageManually(c._id, { package: req.body.package, note: note.slice(0, 2000), user: who(req) });
    res.json(await detail(c._id));
  })
);

router.post(
  '/:id/resend-invite',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    assertCan('resend_invite', c);
    const invite = await portalTokens.inviteContractUsers(c, { actor: 'user', user: who(req), force: true });
    if (!invite.sent && invite.results && invite.results.length && invite.results.every((r) => !r.ok)) {
      if (invite.results.every((r) => r.error === 'resend_not_configured')) {
        throw contractError('not_configured', `${RESEND_NOT_CONFIGURED}. The invite could not be sent.`);
      }
      throw contractError('email_failed', `Invite email failed: ${invite.results.map((r) => `${r.email}: ${r.error || 'failed'}`).join('; ')}`);
    }
    res.json({ invite, ...(await detail(c._id)) });
  })
);

// Manual "upcoming invoice" email now (ignores the toggles: staff asked).
router.post(
  '/:id/send-reminder',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    assertCan('send_reminder', c);
    const r = await emails.sendContractEmail({ contract: c, kind: 'upcoming_payment', data: {}, force: true, actor: 'user', actorName: who(req) });
    if (!r.ok) throw emailResultError(r);
    // lastRemindedAt only: the per-period claim (lastRemindedPeriodEnd) stays
    // with the worker so the scheduled reminder still goes out.
    await AlarmContract.updateOne({ _id: c._id }, { $set: { 'reminders.lastRemindedAt': new Date() } });
    res.json(await detail(c._id));
  })
);

// The portal pay page (never a Checkout URL: those expire). For phone support.
router.post(
  '/:id/payment-link',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    assertCan('payment_link', c);
    res.json({ url: emails.payUrl(c._id) });
  })
);

// ---------------------------------------------------------------------------
// Billing
// ---------------------------------------------------------------------------

router.post(
  '/:id/cancel',
  handle(async (req, res) => {
    const body = req.body || {};
    if (body.confirm !== 'CANCEL') throw contractError('validation_failed', 'Type CANCEL to confirm', { field: 'confirm' });
    const c = await loadContract(req.params.id);
    assertCan('cancel', c);
    if (!(c.billing && c.billing.subscriptionId)) {
      // Signed but payment never set up: nothing to stop in Stripe.
      await billing.cancelWithoutSubscription(c._id, { reason: str(body.reason, 500), user: who(req) });
    } else {
      await billing.cancelSubscription(c._id, {
        // A first payment still pending (awaiting_payment) has no paid
        // period to run out: end it now.
        atPeriodEnd: c.status === 'awaiting_payment' ? false : body.atPeriodEnd !== false,
        reason: str(body.reason, 500),
        user: who(req),
      });
    }
    res.json(await detail(c._id));
  })
);

// Correct one purchaser's email / phone after signing (a paper contract
// recorded without an email, a typo). The portal account follows the email:
// the new address gets an account and a welcome email, and an address no
// longer on the contract loses access to it.
router.post(
  '/:id/purchasers/:index/contact',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    assertCan('update_contact', c);
    const i = Number(req.params.index);
    const p = Number.isInteger(i) && (c.purchasers || [])[i];
    if (!p) throw contractError('not_found', 'Purchaser not found');
    const body = req.body || {};
    const email = str(body.email, 254).toLowerCase();
    const phone = str(body.phone, 40);
    if (!EMAIL_RE.test(email)) throw contractError('validation_failed', 'Enter a valid email', { field: 'email' });
    const emailChanged = email !== String(p.email || '').toLowerCase();
    if (!emailChanged && phone === String(p.phone || '')) return res.json(await detail(c._id));

    await AlarmContract.updateOne(
      { _id: c._id },
      { $set: { [`purchasers.${i}.email`]: email, [`purchasers.${i}.phone`]: phone } }
    );
    const fresh = await AlarmContract.findById(c._id).lean();
    await logContractEvent({
      contract: fresh,
      type: 'updated',
      actor: 'user',
      actorName: who(req),
      message: `${p.name || 'Purchaser'}'s contact updated${emailChanged ? ` (email ${p.email || 'none'} → ${email})` : ' (phone)'}`,
      meta: { purchaser: i, field: emailChanged ? 'email' : 'phone' },
    });

    let invite = null;
    if (emailChanged) {
      const keep = portalTokens.portalAccountsFor(fresh).map((a) => a.email);
      await PortalUser.updateMany({ contracts: c._id, email: { $nin: keep } }, { $pull: { contracts: c._id } });
      await portalTokens.upsertPortalUsersForContract(fresh);
      // Never invited (no email before): the normal claim. Already invited:
      // a forced resend, so the new address gets its own personal link.
      if (canPerformSafe('resend_invite', fresh)) {
        invite = await portalTokens.inviteContractUsers(fresh, {
          actor: 'user',
          user: who(req),
          force: Boolean(fresh.portal && fresh.portal.invitedAt),
        });
      }
    }
    res.json({ invite, ...(await detail(c._id)) });
  })
);

router.post(
  '/:id/sync-stripe',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    assertCan('sync_stripe', c);
    const sync = await billing.reconcileContract(c._id, { actor: 'user' });
    res.json({ sync, ...(await detail(c._id)) });
  })
);

// Re-send one payment's email by hand (ignores the toggles and an earlier
// send). body.kind: 'receipt' (default, paid invoices) | 'failure' (open).
router.post(
  '/:id/payments/:paymentId/email',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    if (!mongoose.isValidObjectId(req.params.paymentId)) throw contractError('not_found', 'Payment not found');
    const p = await ContractPayment.findOne({ _id: req.params.paymentId, contract: c._id }).select('_id status').lean();
    if (!p) throw contractError('not_found', 'Payment not found');
    const kind = (req.body && req.body.kind) === 'failure' ? 'failure' : 'receipt';
    const send = kind === 'failure' ? billing.sendFailureForPayment : billing.sendReceiptForPayment;
    const r = await send(p._id, { force: true, actor: 'user', user: who(req) });
    if (!r.ok) throw emailResultError(r);
    res.json(await detail(c._id));
  })
);

module.exports = router;
// Pure helpers, exported for tests.
module.exports.cleanPurchasers = cleanPurchasers;
module.exports.cleanProperty = cleanProperty;
module.exports.purchasersToBuyers = purchasersToBuyers;
module.exports.cleanAlarmInput = cleanAlarmInput;
module.exports.dayKeyIn = dayKeyIn;
module.exports.buildCandidateLotQuery = buildCandidateLotQuery;
module.exports.resolveStoredDocumentRef = resolveStoredDocumentRef;
module.exports.generateKindsFor = generateKindsFor;
module.exports.codeSheetIsStale = codeSheetIsStale;
module.exports.alarmFlags = alarmFlags;
module.exports.alarmActionsFor = alarmActionsFor;
module.exports.assertAlarmCan = assertAlarmCan;
module.exports.stripLinkToken = stripLinkToken;
module.exports.sendPdfInline = sendPdfInline;
// NOT `module.exports.handle`: that is Express Router's own dispatch method and
// overwriting it swallows every request into this router.
module.exports.wrapRoute = handle;
module.exports.ALARM_ACTION_GUARDS = ALARM_ACTION_GUARDS;
module.exports.GENERATE_ORDER = GENERATE_ORDER;
module.exports.CANDIDATE_FILTERS = CANDIDATE_FILTERS;
module.exports.INSTALLATION_STATUSES = INSTALLATION_STATUSES;
