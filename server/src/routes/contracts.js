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
const signersLib = require('../services/contracts/signers');
const billing = require('../services/contracts/billing');
const stripeClient = require('../services/contracts/stripeClient');
const portalTokens = require('../services/contracts/portalTokens');
const emails = require('../services/contracts/emails');
// Alarm Monitoring email goes through Resend only (mailer routes by module).
// Staff answers say it is not set up without naming .env variables (R4-05);
// the variable names go to the server log only. emailFailureReason turns a
// send result into the reason code the staff screens read.
const mailer = require('../services/mailer');
const RESEND_NOT_CONFIGURED = mailer.NOT_CONFIGURED.monitoring;
const EMAIL_NOT_SET_UP = mailer.NOT_SET_UP.monitoring;
const { emailFailureReason } = mailer;
function monitoringEmailReady() {
  try {
    return Boolean(mailer.isConfiguredFor('monitoring'));
  } catch {
    return false;
  }
}
function logEmailNotSetUp(what) {
  console.warn(`[contracts] ${what}: ${RESEND_NOT_CONFIGURED}`);
}
// The reason code of a per-recipient result string (paylink / setup reminder
// results carry r.error || r.skipped in one `error` field).
const sendErrorReason = (e) => emailFailureReason({ ok: false, error: String(e || '') });
// A send result as the staff page gets it: plus `reason` when it did not go
// out (the page words it; R4-05). null stays null (nothing was tried).
function withEmailReason(r) {
  if (!r || typeof r !== 'object') return r || null;
  if (r.ok) return r;
  const reason = emailFailureReason(r);
  if (reason === 'resend_not_configured') logEmailNotSetUp(`email not sent`);
  return { ...r, reason };
}
const codes = require('../services/contracts/codes');
const setupRules = require('../services/contracts/setupRules');
const alarmAccount = require('../services/contracts/alarmAccount');
const contractDocuments = require('../services/contracts/contractDocuments');
const pricing = require('../services/contracts/pricing');
const offerLib = require('../services/contracts/offer');
const clientLabel = require('../services/contracts/clientLabel');
const statutory = require('../services/contracts/statutory');
const branding = require('../services/contracts/branding');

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
//
// v3 (docs/clients-portal-design.md, track S1): custom clients (POST / with
// `client`, createKey idempotency, possible_duplicate), plan offers and
// signing details on create / PATCH, history per household
// (clientLabel.historyFilter), the Cancel dialog (GET /:id/cancel-preview,
// POST /:id/cancel through billing.cancelContract: refunds, legal minimums,
// one cancel email), Start again (POST /:id/regenerate and the cancel
// `restart` option: account number and setup carried over), DELETE of a
// restart draft giving the number back, POST /:id/monitoring-live, and the
// paper copy fields (manual-signed, POST /:id/copy-received).
const router = express.Router();

// Collaborators of the v3 handlers, swappable through router._deps so
// contractClientRoutes.test.js / contractCancel.test.js run the real handlers
// against stubs (no database, no Stripe, no DocuSign). Production never
// touches _deps.
const deps = {
  AlarmContract: () => AlarmContract,
  AlarmSecret: () => require('../models/AlarmSecret'),
  ContractDocument: () => ContractDocument,
  ContractEvent: () => ContractEvent,
  Lot: () => Lot,
  Setting: () => Setting,
  billing: () => billing,
  envelopeSync: () => envelopeSync,
  codes: () => codes,
  emails: () => emails,
  logContractEvent: (ev) => logContractEvent(ev),
  // A new contract (the schema hooks fill clientKey and the status).
  saveContract: (fields) => new AlarmContract(fields).save(),
  allocateNumber: () => AlarmContract.allocateNumber(),
  detail: (id) => detail(id),
  now: () => new Date(),
};

const MAX_BYTES = ContractDocument.MAX_BYTES; // 15 MB
// Memory storage: the file goes straight into a Mongo Buffer (never to disk —
// deploy.ps1 resets the repo dir).
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_BYTES, files: 1 } });

// Extra files staff may attach (kind 'other'): scans and PDFs only, so the
// download route never serves anything a browser would execute.
const OTHER_TYPES = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg' };

// §9: DocuSign allows one status check per envelope per 15 minutes (none
// after a final state). An embedded signing this server opened (in person,
// or a countersignature) earns one check right after DocuSign brings the
// signer back, at least 5 seconds after the one before (§7.6, A6:
// refreshDecision); every other check, in person included, follows the 15
// minutes. A completed envelope whose completion steps never finished may be
// re-run from the page at most every 2 minutes.
const REFRESH_THROTTLE_MS = 15 * 60 * 1000;
const IN_PERSON_REFRESH_THROTTLE_MS = 5 * 1000;
const STUCK_REFRESH_GAP_MS = 2 * 60 * 1000;
// How long an opened embedded signing session counts for its return, and how
// many sessions the process remembers.
const EMBEDDED_SESSION_MS = 60 * 60 * 1000;
const EMBEDDED_SESSIONS_MAX = 5000;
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
// Where a staff request came from, for the audit of contacts and codes.
const clientMeta = (req) => ({ ip: String(req.ip || '').slice(0, 64), userAgent: String((req.get && req.get('user-agent')) || '').slice(0, 200) });
// The setup routes' shared guards and audit (routes/contractSetup.js
// router.setup), loaded lazily: that router is mounted next to this one.
const setupRoutes = () => require('./contractSetup');
const str = (v, max = 200) => String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim().slice(0, max);
// Own-key lookup for request-controlled keys ('constructor', 'toString' must not resolve).
const own = (obj, key) => (typeof key === 'string' && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined);
const plainOf = (v) => (v && typeof v.toObject === 'function' ? v.toObject() : v);

// Error codes this router answers that services/contracts/errors.js does not
// map (that file belongs to another track): their HTTP status. Their extra
// fields (the duplicate list, the statutory rule, the minimum) are passed
// through, which sendError would drop.
const LOCAL_ERROR_HTTP = Object.freeze({
  possible_duplicate: 409,
  statutory_refund_required: 409,
  refund_below_agreement: 409,
  agreement_not_published: 409,
  statement_overflow: 409,
  not_ready: 501,
});
const ERROR_EXTRA_FIELDS = Object.freeze(['consentUrl', 'problems', 'retryAfter', 'field', 'contracts', 'statutory', 'required', 'minimum']);

/**
 * { status, body } for any error (pure; exported for tests): this router's
 * own codes (LOCAL_ERROR_HTTP) with their extra fields, else the shared
 * mapping (errors.httpErrorFor).
 * @param {Error} err
 * @returns {{status: number, body: object}}
 */
function errorResponse(err) {
  const code = err && err.code;
  if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(LOCAL_ERROR_HTTP, code)) {
    const body = { error: code, message: err.message || code };
    for (const k of ERROR_EXTRA_FIELDS) {
      if (err[k] !== undefined) body[k] = err[k];
    }
    return { status: LOCAL_ERROR_HTTP[code], body };
  }
  return httpErrorFor(err);
}

// A 429 (the staff code reveal budget) also says when to come back in the
// Retry-After header, in seconds, not only in the body's retryAfter (A7).
function withRetryAfter(res, status, body) {
  const wait = Number(body && body.retryAfter);
  if (status === 429 && wait > 0) res.set('Retry-After', String(Math.ceil(wait)));
  return res;
}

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
    if (err && Object.prototype.hasOwnProperty.call(LOCAL_ERROR_HTTP, err.code)) {
      const { status, body } = errorResponse(err);
      return withRetryAfter(res, status, body).status(status).json(body);
    }
    // As errors.sendError, plus the Retry-After header.
    const { status, body } = httpErrorFor(err);
    if (status >= 500) console.error('[contracts]', body.error, err && err.message);
    return withRetryAfter(res, status, body).status(status).json(body);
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
  const c = await deps.AlarmContract().findById(id).lean();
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

// Canadian postal code: "m5h1a1" / "M5H-1A1" → "M5H 1A1".
const POSTAL_RE = /^([A-Z]\d[A-Z])\s*-?\s*(\d[A-Z]\d)$/;
function normalizePostalCode(v) {
  const s = str(v, 20).toUpperCase();
  const m = POSTAL_RE.exec(s);
  return m ? `${m[1]} ${m[2]}` : s;
}

// Property snapshot fields present in `input` → { field: value }. Closing date
// is date-only (12:00 UTC). city / province / postalCode are the custom
// clients' address (§1.1); a 2-letter province is upper-cased and a Canadian
// postal code normalised ("M5H 1A1").
function cleanProperty(input = {}) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const k of ['projectName', 'model', 'lotNumber', 'address', 'city']) {
    if (k in input) out[k] = str(input[k]);
  }
  if ('province' in input) {
    const p = str(input.province, 40);
    out.province = /^[a-z]{2}$/i.test(p) ? p.toUpperCase() : p;
  }
  if ('postalCode' in input) out.postalCode = normalizePostalCode(input.postalCode);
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

// Direct agreements (§7.4): where it was signed and who solicited,
// negotiated and concluded it for us, printed on the agreement.
const SIGNING_DETAIL_LIMITS = Object.freeze({ place: 120, solicitedBy: 80, negotiatedBy: 80, concludedBy: 80, representativeTitle: 80 });
const EMPTY_SIGNING_DETAILS = Object.freeze({
  place: '',
  solicitedBy: '',
  negotiatedBy: '',
  concludedBy: '',
  representativeTitle: '',
  negotiatedInPerson: false,
});

/**
 * signingDetails from a body → only the fields given, cleaned (pure; exported
 * for tests). null when absent. Text fields must be strings (one line,
 * capped); negotiatedInPerson must be a boolean.
 * @throws validation_failed (with `field`)
 */
function cleanSigningDetails(input) {
  if (input == null) return null;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw contractError('validation_failed', 'Signing details must be an object', { field: 'signingDetails' });
  }
  const out = {};
  for (const [k, max] of Object.entries(SIGNING_DETAIL_LIMITS)) {
    if (!(k in input)) continue;
    const v = input[k];
    if (v != null && typeof v !== 'string') throw contractError('validation_failed', `${k} must be text`, { field: `signingDetails.${k}` });
    out[k] = str(v, max);
  }
  if ('negotiatedInPerson' in input) {
    if (typeof input.negotiatedInPerson !== 'boolean') {
      throw contractError('validation_failed', 'negotiatedInPerson must be true or false', { field: 'signingDetails.negotiatedInPerson' });
    }
    out.negotiatedInPerson = input.negotiatedInPerson;
  }
  return out;
}

/**
 * An offer from a body (§2.2): [] or null = legacy (every enabled catalog
 * plan), else offer.normalizeOffer (validation_failed with `problems`).
 */
function cleanOffer(input) {
  if (input == null || (Array.isArray(input) && input.length === 0)) return [];
  return offerLib.normalizeOffer(input);
}

// The custom-client wizard's idempotency key (§1.3): a UUID or similar.
const CREATE_KEY_RE = /^[A-Za-z0-9_-]{8,100}$/;
function cleanCreateKey(v) {
  const k = typeof v === 'string' ? v.trim() : '';
  if (!CREATE_KEY_RE.test(k)) {
    throw contractError('validation_failed', 'createKey is required (8–100 letters, digits, - or _)', { field: 'createKey' });
  }
  return k;
}

// Street words people write both ways ("Street" / "St.").
const STREET_WORDS = Object.freeze({
  street: 'st',
  avenue: 'ave',
  av: 'ave',
  road: 'rd',
  drive: 'dr',
  boulevard: 'blvd',
  crescent: 'cres',
  court: 'crt',
  ct: 'crt',
  place: 'pl',
  lane: 'ln',
  circle: 'cir',
  terrace: 'terr',
  highway: 'hwy',
  parkway: 'pkwy',
  square: 'sq',
  trail: 'trl',
  north: 'n',
  south: 's',
  east: 'e',
  west: 'w',
});

/** "14 King Street West, Unit 2" → "14 king st w unit 2" (pure). */
function normalizeStreet(v) {
  return String(v == null ? '' : v)
    .toLowerCase()
    .replace(/[.,#'’]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => STREET_WORDS[w] || w)
    .join(' ');
}
const postalKey = (v) => String(v == null ? '' : v).toUpperCase().replace(/[^A-Z0-9]/g, '');

/**
 * Pure: is `c` (a stored contract) possibly the same household as the new
 * client? Same primary signer email (any purchaser email of `c`), or the
 * same normalised street with the same postal code (the same city when the
 * new client has no postal code).
 * @param {object} c stored contract (purchasers.email, property)
 * @param {{email: string, street: string, postal: string, city: string}} probe
 */
function isPossibleDuplicate(c, { email, street, postal, city }) {
  const emails = (c.purchasers || []).map((p) => String((p && p.email) || '').toLowerCase()).filter(Boolean);
  if (email && emails.includes(email)) return true;
  const pr = c.property || {};
  if (!street || normalizeStreet(pr.address) !== street) return false;
  if (postal) return postalKey(pr.postalCode) === postal;
  return Boolean(city) && str(pr.city).toLowerCase() === city;
}

// Current contracts that may be this household already (§1.3), newest first:
// [{id, number, status, clientType, propertyLabel}] (at most 5).
async function findPossibleDuplicates({ purchasers, property }) {
  const signer = purchasers.find((p) => p.signs !== false && p.email) || purchasers.find((p) => p.email);
  const probe = {
    email: signer ? String(signer.email).toLowerCase() : '',
    street: normalizeStreet(property.address),
    postal: postalKey(property.postalCode),
    city: str(property.city).toLowerCase(),
  };
  const or = [];
  if (probe.email) or.push({ 'purchasers.email': probe.email });
  if (probe.street && probe.postal.length === 6) {
    // Stored as typed: "M5H 1A1", "m5h1a1", "M5H-1A1".
    or.push({ 'property.postalCode': new RegExp(`^${probe.postal.slice(0, 3)}[\\s-]*${probe.postal.slice(3)}$`, 'i') });
  } else if (probe.street && probe.postal) {
    or.push({ 'property.postalCode': probe.postal });
  } else if (probe.street && probe.city) {
    or.push({ 'property.city': new RegExp(`^${probe.city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') });
  }
  if (!or.length) return [];
  const rows = await deps
    .AlarmContract()
    .find({ isCurrent: true, $or: or })
    .select('number status clientType lot project purchasers.email property')
    .sort({ createdAt: -1 })
    .limit(20)
    .lean();
  return rows
    .filter((c) => isPossibleDuplicate(c, probe))
    .slice(0, 5)
    .map((c) => ({ id: String(c._id), number: c.number || '', status: c.status || 'draft', clientType: clientLabel.clientTypeOf(c), propertyLabel: clientLabel.propertyLabel(c) }));
}

// Signer emails (lower case, sorted): the household test of §3.6.
function signerEmails(purchasers) {
  return (purchasers || [])
    .filter((p) => p && p.signs !== false)
    .map((p) => String(p.email || '').trim().toLowerCase())
    .filter(Boolean)
    .sort();
}
const sameSignerEmails = (a, b) => {
  const x = signerEmails(a);
  const y = signerEmails(b);
  return x.length === y.length && x.every((e, i) => e === y[i]);
};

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

/**
 * Why POST /:id/cancel-email refuses right now, or '' (pure; exported for
 * tests). It needs a cancellation on the books (scheduled or done) or a
 * service that ended, and no cancel left to finish: the Cancel dialog sends
 * the email with the refund then.
 */
function cancelEmailBlocker(c) {
  const k = (c && c.cancel) || {};
  const b = (c && c.billing) || {};
  const status = c && c.status;
  const revoked = k.when === 'period_end' && !b.cancelAtPeriodEnd && status !== 'canceled';
  if (!(status === 'canceled' || (k.at && k.when && !revoked))) return 'This agreement has no cancellation to confirm';
  if (k.emailPending || (c.cancelRequest && c.cancelRequest.requestedAt && !c.cancelRequest.handledAt)) {
    return 'Finish the cancellation first: the email goes out with it';
  }
  return '';
}

/**
 * Whether the company's countersigner can be changed now (pure; the rule of
 * envelopeSync.changeCompanySigner): out for signature, with a company
 * signer who has not signed or declined. Admins only (the route checks).
 */
function countersignerChangeOpen(c) {
  const e = (c && c.envelope) || {};
  const cs = (c && c.companySigner) || {};
  return (
    Boolean(c) &&
    c.status === 'sent' &&
    Boolean(e.id) &&
    ['sent', 'delivered'].includes(e.status) &&
    Boolean(cs.recipientId && cs.clientUserId) &&
    !['signed', 'completed', 'declined'].includes(cs.signStatus)
  );
}

/**
 * Whether this cancellation is one this release could email (pure; exported
 * for tests): recorded (cancel.at, else the day Stripe ended the service:
 * billing.endedAt, as retryCancelEmails reads it) on or after
 * Setting.alarm.setupFeatureStartedAt, the first boot of this release
 * (seedBoot.ensureSetupFeatureStart). Older cancellations never had the
 * email, so their cancel.notified (false by default once a save writes the
 * defaults) says nothing. Unknown dates, or no start recorded: false.
 * Read only: stored data is never changed for it.
 */
function cancelEmailTracked(c, featureStartedAt) {
  const k = (c && c.cancel) || {};
  const b = (c && c.billing) || {};
  const at = toDate(k.at) || toDate(b.endedAt);
  const since = toDate(featureStartedAt);
  return Boolean(at && since && at.getTime() >= since.getTime());
}

// Page actions that are not status guards (detail().actions):
//  cancel_email: the cancellation email did not go out (cancel.notified is
//    false once a cancel tried and failed) and it may be sent again now (A1),
//    for a cancellation recorded since this release (cancelEmailTracked;
//    POST /:id/cancel-email itself still sends for any);
//  change_countersigner: the company's signature is still open (A2).
function pageActionsFor(c, { featureStartedAt = null } = {}) {
  const k = (c && c.cancel) || {};
  return {
    cancel_email: k.notified === false && !k.emailPending && !cancelEmailBlocker(c) && cancelEmailTracked(c, featureStartedAt),
    change_countersigner: countersignerChangeOpen(c),
  };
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

// Emergency contacts and responder notes on the contract page (§4.4): full
// values come from the audited GET /:id/setup. The page edits the call list
// of a draft or of an agreement out for signature on this payload
// (AlarmAccountCard), so there the list stays whole and GET /:id audits the
// read like /setup (contactsShownInFull); otherwise each contact is masked as
// in the portal (name, relationship, last 4 digits, first letter of the
// email, keys). The notes never come here: hasNotes says whether there are
// any and notesMark (a keyed hash) changes when they do.
function contactsShownInFull(c) {
  const a = (c && c.alarm) || {};
  const setup = a.setup || {};
  return ['draft', 'sent'].includes(c && c.status) && !setup.purgedAt && Array.isArray(a.callList) && a.callList.length > 0;
}

/** The contract as the staff page gets it (pure): contacts masked unless editable here, no notes. */
function staffAlarmView(contract) {
  const a = contract && contract.alarm;
  if (!a || typeof a !== 'object') return contract;
  const setup = a.setup || {};
  const list = Array.isArray(a.callList) ? a.callList : [];
  const full = ['draft', 'sent'].includes(contract.status) && !setup.purgedAt;
  const callList = full
    ? list
    : list.map((row) => {
        const r = row || {};
        return {
          ...(r._id ? { _id: r._id } : {}),
          name: String(r.name || ''),
          relationship: String(r.relationship || ''),
          phone: setupRules.maskPhone(r.phone),
          email: setupRules.maskEmail(r.email),
          hasKeys: r.hasKeys === true,
          masked: true,
        };
      });
  const notes = String(setup.notes || '');
  const { notes: _hidden, ...setupRest } = setup;
  const notesMark = notes ? crypto.createHmac('sha256', String(env.jwtSecret || 'notes')).update(notes).digest('hex').slice(0, 16) : '';
  return { ...contract, alarm: { ...a, callList, setup: { ...setupRest, hasNotes: Boolean(notes.trim()), notesMark } } };
}

async function detail(id) {
  const now = new Date();
  const contract = await AlarmContract.findById(id)
    .populate('project', 'name marketingName')
    .populate('lot', 'lotNumber address model closing status')
    .lean();
  if (!contract) throw contractError('not_found', 'Contract not found');
  const [events, payments, documents, portalUsers, history, setting] = await Promise.all([
    ContractEvent.find({ contract: contract._id }).sort({ createdAt: -1 }).limit(300).lean(),
    ContractPayment.find({ contract: contract._id }).sort({ periodStart: -1, createdAt: -1 }).lean(),
    ContractDocument.find({ contract: contract._id }).select('-data').sort({ createdAt: -1 }).lean(),
    // Explicit field list: never tokenHash / passwordHash.
    PortalUser.find({ contracts: contract._id })
      .select('email name passwordSetAt lastLoginAt tokenPurpose tokenExpiresAt lockedUntil disabled')
      .sort({ email: 1 })
      .lean(),
    // Every other contract of this household (clientKey; lot for older
    // rows), never {lot: null}, which would list every custom client.
    // monitoringStartedAt: the mark-live dialog of a restarted agreement
    // shows when the previous one went live (a hint, never copied: R1-07).
    AlarmContract.find({ $and: [clientLabel.historyFilter(contract), { _id: { $ne: contract._id } }] })
      .select('number status isCurrent createdAt regeneratedFrom replacedBy monitoringStartedAt')
      .sort({ createdAt: -1 })
      .lean(),
    Setting.getSingleton(),
  ]);
  const b = contract.billing || {};
  const alarm = (setting && setting.alarm) || {};
  const statutoryNow = statutory.statutoryStatus(contract, { now });
  return {
    contract: staffAlarmView(contract),
    // Words from the pricing snapshot (what the homeowner signed; configured
    // labels for legacy snapshots; a custom plan's own name) so the page
    // never hard-codes package names or "HST".
    ...offerLib.labelsFor(contract),
    // Who and where (§1.2): 'lot' | 'custom', "Lot 12, Maple Grove" /
    // "14 King St W, Toronto", the postal lines and the household's names.
    client: {
      type: clientLabel.clientTypeOf(contract),
      propertyLabel: clientLabel.propertyLabel(contract),
      addressLines: clientLabel.propertyAddressLines(contract),
      householdName: clientLabel.householdName(contract),
    },
    // The offered plans as quotes (offer order; the catalog for a legacy
    // offer) for the send dialog and the plan summary.
    offerQuotes: safeOfferQuotes(contract),
    // Cancel rules in force (§3.3): the frozen refund policy and whether a
    // statutory window is open right now (the dialog asks the preview for
    // the numbers).
    cancelRules: {
      policy: statutory.effectivePolicy(contract),
      enforced: statutoryNow.enforced,
      statutory: { open: statutoryNow.open, rule: statutoryNow.rule, label: statutoryNow.label, endsAt: statutoryNow.endsAt },
      direct: statutory.isDirect(contract),
    },
    events,
    payments,
    documents,
    portalUsers: portalUsers.map((u) => portalUserView(u, now)),
    history,
    actions: { ...actionsFor(contract), ...alarmActionsFor(contract), ...pageActionsFor(contract, { featureStartedAt: alarm.setupFeatureStartedAt }) },
    // How the signing links would go out if this were sent now (§7.1:
    // {delivery: ''|'app'|'docusign', reason}; a sent agreement keeps what it
    // used in envelope.delivery) and the DocuSign check times (§9).
    signing: {
      delivery: envelopeSync.effectiveDelivery(contract, alarm),
      ...metrics.envelopeCheckTimes(contract, now),
      // A draft goes out with this agreement version (R4-10: the published
      // one once Settings publish it, whatever the draft was stamped with);
      // '' once sent (contract.termsVersion is then the version sent).
      termsVersionAtSend: contract.status === 'draft' ? envelopeSync.sendSnapshot(contract, alarm).termsVersion || '' : '',
    },
    nextChargeAt: metrics.nextChargeFor(contract),
    monthsActive: metrics.monthsActiveFor(contract, now),
    links: {
      stripeCustomer: b.customerId ? stripeClient.dashboardUrl(`customers/${b.customerId}`) : '',
      stripeSubscription: b.subscriptionId ? stripeClient.dashboardUrl(`subscriptions/${b.subscriptionId}`) : '',
    },
    config: {
      docusign: env.docusign.dispatchable,
      docusignConnect: env.docusign.connectEnabled,
      // Whether Alarm Monitoring email (Resend) can go out at all, so the
      // Cancel dialog does not promise an email (R4-05). No .env names.
      monitoringEmail: monitoringEmailReady(),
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
      // v3
      cancelRefundPolicy: alarm.cancelRefundPolicy || 'end_of_month',
      agreementPublished: Boolean(alarm.agreementApproval && alarm.agreementApproval.publishedAt),
      programCustomPanels: Boolean(alarm.programCustomPanels),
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

// offerQuotes never breaks the detail page: a stored row whose catalog plan
// was since removed is left out rather than failing the whole payload.
function safeOfferQuotes(contract) {
  try {
    return offerLib.offerQuotes(contract);
  } catch (err) {
    console.warn('[contracts] offer quotes unavailable', String(contract && contract._id), err.message);
    return [];
  }
}

// Map a non-ok email result ({ok:false, skipped|error}) to a thrown error.
function emailResultError(r) {
  if (r.skipped === 'resend_not_configured') {
    logEmailNotSetUp('email not sent');
    return contractError('not_configured', EMAIL_NOT_SET_UP);
  }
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

// §10 Contracts list: every row also carries `updatedAt` (the newest history
// event; the contract's own updatedAt moves with each DocuSign poll, so it
// says nothing to staff) and the facts behind the "Next step" column that
// metrics.toRow leaves out. Names only: no emails, codes or links.
const LIST_EXTRA_FIELDS =
  'status createdAt purchasers.name purchasers.email purchasers.signs purchasers.signStatus purchasers.routingOrder ' +
  'companySigner.recipientId companySigner.signStatus envelope.status envelope.signEmailProblem.at ' +
  'documents.copySentAt documents.copyReceivedAt documents.copyAlertAt alarm.setup.pendingSync alarm.setup.purgedAt ' +
  'portal.openRequests cancelRequest.requestedAt cancelRequest.handledAt monitoringStartedAt offer.key offer.label';
const SIGNER_DONE = new Set(['signed', 'completed']);
const SIGNED_STATUSES = ['awaiting_payment', 'active', 'past_due', 'unpaid'];

/**
 * One list row's extra facts (pure; exported for tests). `c` is a lean
 * contract with LIST_EXTRA_FIELDS, `last` its newest ContractEvent
 * ({type, createdAt}) or null.
 * waitingFor: the name of the purchaser whose turn it is to sign (sent
 * contracts, routing order); countersignWaiting: every purchaser signed and
 * the company's countersignature is still open (direct agreements).
 * offerPlans: before signing (draft / sent), the plans offered, in order
 * ({key, label}; label '' = the Settings name of a catalog plan), so the
 * "Plan" column can say "Choice of 2 plans" before the client picks one.
 */
function listRowExtras(c, last) {
  const x = c || {};
  const envelope = x.envelope || {};
  const docs = x.documents || {};
  const setup = (x.alarm && x.alarm.setup) || {};
  const cancelRequest = x.cancelRequest || {};
  const company = x.companySigner || {};
  let waitingFor = '';
  let countersignWaiting = false;
  if (x.status === 'sent' && envelope.status !== 'completed') {
    const next = (x.purchasers || [])
      .filter((p) => p && p.signs !== false && (p.name || p.email))
      .map((p, i) => ({ p, i, order: Number.isFinite(p.routingOrder) ? p.routingOrder : i + 1 }))
      .sort((a, b) => a.order - b.order || a.i - b.i)
      .find(({ p }) => !SIGNER_DONE.has(p.signStatus));
    if (next) waitingFor = next.p.name || '';
    else countersignWaiting = Boolean(company.recipientId) && !SIGNER_DONE.has(company.signStatus);
  }
  return {
    updatedAt: (last && last.createdAt) || x.createdAt || null,
    lastEventType: (last && last.type) || '',
    waitingFor,
    countersignWaiting,
    signEmailProblem: x.status === 'sent' && Boolean(envelope.signEmailProblem && envelope.signEmailProblem.at),
    copyMissing: SIGNED_STATUSES.includes(x.status) && Boolean(docs.copyAlertAt) && !docs.copySentAt && !docs.copyReceivedAt,
    setupPendingSync: Boolean(setup.pendingSync),
    setupPurged: Boolean(setup.purgedAt),
    openRequests: Math.max(0, Math.floor(Number(x.portal && x.portal.openRequests) || 0)),
    cancelRequested: Boolean(cancelRequest.requestedAt) && !cancelRequest.handledAt,
    monitoringLive: Boolean(x.monitoringStartedAt),
    offerPlans:
      (x.status === 'draft' || x.status === 'sent') && Array.isArray(x.offer)
        ? x.offer.filter((o) => o && o.key).map((o) => ({ key: String(o.key), label: String(o.label || '') }))
        : [],
  };
}

// Reads kept for the audit change nothing on the agreement: staff opening
// the emergency contacts or revealing the codes, a PDF made on demand and
// never stored (code sheet, welcome packet or proof letter preview), a
// homeowner signing in to the portal. The list's "Updated" line skips them
// (V-05); the Activity tab still shows every one.
const READ_ONLY_EVENT_TYPES = Object.freeze(['codes_viewed', 'contacts_viewed', 'portal_login']);
const LIST_EVENT_NOT_READS = Object.freeze([{ type: { $in: READ_ONLY_EVENT_TYPES } }, { type: 'document_generated', 'meta.stored': false }]);

/**
 * metrics.listRows output → the same with listRowExtras merged into each
 * row (two small reads for the page's ids). The newest event is the newest
 * change: read-only audit events (READ_ONLY_EVENT_TYPES, on-demand PDFs) are
 * left out. A failed read leaves the rows as they are: the list still loads,
 * without the extra facts.
 */
async function withListExtras(out) {
  const items = out && Array.isArray(out.items) ? out.items : [];
  if (!items.length) return out;
  const ids = items.map((r) => r._id).filter(Boolean);
  try {
    const [docs, lasts] = await Promise.all([
      deps.AlarmContract().find({ _id: { $in: ids } }).select(LIST_EXTRA_FIELDS).lean(),
      deps.ContractEvent().aggregate([
        { $match: { contract: { $in: ids }, $nor: LIST_EVENT_NOT_READS } },
        { $sort: { contract: 1, createdAt: -1 } },
        { $group: { _id: '$contract', type: { $first: '$type' }, createdAt: { $first: '$createdAt' } } },
      ]),
    ]);
    const byId = new Map((docs || []).map((d) => [String(d._id), d]));
    const lastById = new Map((lasts || []).map((e) => [String(e._id), e]));
    return {
      ...out,
      items: items.map((r) => ({
        ...r,
        ...listRowExtras(byId.get(String(r._id)) || { status: r.status, createdAt: r.createdAt }, lastById.get(String(r._id)) || null),
      })),
    };
  } catch (err) {
    console.warn('[contracts] list row extras failed:', err && err.message ? err.message : err);
    return out;
  }
}

router.get(
  '/',
  handle(async (req, res) => {
    res.json(await withListExtras(await metrics.listRows(req.query || {})));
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

// Send right after creating: the draft stands whatever happens; the answer
// says whether the send worked ({ok:true} | {ok:false, error, message}). The
// signed-in staff user is the company's countersigner of a direct agreement
// (§7.4), as on POST /:id/send.
async function sendAfterCreate(contractId, req) {
  try {
    await deps.envelopeSync().sendContract(contractId, { user: who(req), staff: staffOf(req) });
    return { ok: true };
  } catch (err) {
    const { status, body } = errorResponse(err);
    if (status >= 500) console.error('[contracts] send after create failed', body.error, err.message);
    return { ok: false, status, ...body };
  }
}

// POST / with `lotId`: a builder lot client (the v2 form).
async function createLotClient(req, res, body) {
  if (!mongoose.isValidObjectId(body.lotId)) throw contractError('validation_failed', 'Choose a lot', { field: 'lotId' });
  const AC = deps.AlarmContract();
  const lot = await deps.Lot().findById(body.lotId).populate('project', 'name marketingName');
  if (!lot) throw contractError('not_found', 'Lot not found');
  const setting = await deps.Setting().getSingleton();
  const alarm = setting.alarm || {};
  // v2: a closed lot is only a prerequisite when Settings say so
  // (requireClosedLot, default off) — a lot with a booked appointment can
  // start its agreement. Buyers are still required (cleanPurchasers).
  if (alarm.requireClosedLot && !(lot.closing && lot.closing.closed)) {
    throw contractError('lot_not_closed', 'Mark the lot closed before preparing its monitoring agreement (Monitoring settings require it)');
  }
  const existing = await AC.findOne({ lot: lot._id, isCurrent: true }).select('number status').lean();
  if (existing) {
    throw contractError('contract_exists', `This lot already has contract ${existing.number} (${existing.status.replace(/_/g, ' ')})`);
  }

  const signingMode = cleanSigningMode(body.signingMode, alarm.defaultSigningMode || 'remote');
  // Purchasers default to the lot's buyers (the dialog prefills them too).
  const rawPurchasers = Array.isArray(body.purchasers) && body.purchasers.length ? body.purchasers : (lot.buyers || []).map(plainOf);
  const purchasers = cleanPurchasers(rawPurchasers, { signingMode });
  // §2.2: the plans offered (default = Settings offerDefaults; [] = every enabled plan).
  const offer = 'offer' in body ? cleanOffer(body.offer) : offerLib.defaultOffer(alarm.offerDefaults);
  const signingDetails = cleanSigningDetails(body.signingDetails) || {};
  const project = lot.project || {};
  const property = {
    projectName: project.marketingName || project.name || '',
    model: lot.model || '',
    lotNumber: lot.lotNumber || '',
    address: lot.address || '',
    closingDate: (lot.closing && lot.closing.closingDate) || null,
    ...cleanProperty(body.property),
  };

  const number = await deps.allocateNumber();
  const contract = await deps.saveContract({
    number,
    clientType: 'lot',
    project: project._id || lot.project,
    lot: lot._id,
    property,
    purchasers,
    signingMode,
    signingDetails: { ...EMPTY_SIGNING_DETAILS, ...signingDetails },
    offer,
    termsVersion: alarm.termsVersion || '',
    notes: str(body.notes, 5000),
    createdBy: who(req),
  }); // E11000 on the one-current-per-household index → 409 contract_exists

  // "Save to the lot" rewrites the lot's buyers and model, which are Genius
  // Appointments data (its reminders, texts and calls go to those buyers):
  // like every lot write but closing, it needs Genius Appointments access
  // (docs/users-modules-design.md §2). Without it the flag is ignored; the
  // contract keeps its own purchasers and property either way.
  const saveToLot = Boolean(body.saveToLot) && can(req.user, 'appointments');
  const lotSet = { alarmContract: contract._id };
  if (saveToLot) {
    lotSet.buyers = purchasersToBuyers(purchasers, (lot.buyers || []).map(plainOf));
    if (property.model) lotSet.model = property.model;
  }
  await deps.Lot().updateOne({ _id: lot._id }, { $set: lotSet });
  await deps.logContractEvent({
    contract,
    type: 'created',
    actor: 'user',
    actorName: who(req),
    message: `Agreement ${number} prepared (${signingMode.replace('_', ' ')} signing)${saveToLot ? '; purchasers saved to the lot' : ''}`,
    toStatus: 'draft',
  });

  if (body.send && signingMode !== 'paper') {
    const sent = await sendAfterCreate(contract._id, req);
    if (!sent.ok) {
      // The draft stands; tell the client why sending failed (v2 shape).
      const { status, ...errBody } = sent;
      return res.status(status).json({ ...errBody, created: true, ...(await deps.detail(contract._id)) });
    }
  }
  res.status(201).json(await deps.detail(contract._id));
}

// POST / with `client`: a custom client (no builder lot, §1.3).
async function createCustomClient(req, res, body) {
  const client = body.client;
  if (!client || typeof client !== 'object' || Array.isArray(client)) {
    throw contractError('validation_failed', 'Enter the client', { field: 'client' });
  }
  const createKey = cleanCreateKey(body.createKey);
  const AC = deps.AlarmContract();
  // A replay of the same wizard submit (double click, retry after a timeout)
  // answers the contract it already made, and never sends it twice.
  const replay = await AC.findOne({ createKey }).select('_id').lean();
  if (replay) return res.status(200).json({ replayed: true, ...(await deps.detail(replay._id)) });

  const setting = await deps.Setting().getSingleton();
  const alarm = setting.alarm || {};
  const signingMode = cleanSigningMode(body.signingMode, alarm.defaultSigningMode || 'remote');
  const purchasers = cleanPurchasers(client.purchasers, { signingMode });
  if (!purchasers.some((p) => p.signs !== false)) {
    throw contractError('validation_failed', 'At least one purchaser must sign', { field: 'client.purchasers' });
  }
  const property = cleanProperty(client.property || {});
  if (!property.address) throw contractError('validation_failed', 'Enter the street address', { field: 'client.property.address' });
  if (!property.city) throw contractError('validation_failed', 'Enter the city', { field: 'client.property.city' });
  const offer = 'offer' in body ? cleanOffer(body.offer) : offerLib.defaultOffer(alarm.offerDefaults);
  const signingDetails = cleanSigningDetails(body.signingDetails) || {};

  if (body.confirmDuplicate !== true) {
    const contracts = await findPossibleDuplicates({ purchasers, property });
    if (contracts.length) {
      throw contractError('possible_duplicate', 'This client may already have an agreement. Open it, or confirm this is a different client.', { contracts });
    }
  }

  const number = await deps.allocateNumber();
  let contract;
  try {
    contract = await deps.saveContract({
      number,
      clientType: 'custom',
      project: null,
      lot: null,
      createKey,
      property: { projectName: '', model: '', lotNumber: '', closingDate: null, province: '', postalCode: '', ...property },
      purchasers,
      signingMode,
      signingDetails: { ...EMPTY_SIGNING_DETAILS, ...signingDetails },
      offer,
      termsVersion: alarm.termsVersion || '',
      notes: str(body.notes, 5000),
      createdBy: who(req),
    });
  } catch (err) {
    // Two submits raced past the lookup: the unique createKey index stopped
    // the second one, which answers the first one's contract.
    const keyPattern = (err && err.keyPattern) || {};
    if (err && err.code === 11000 && (keyPattern.createKey || /createKey|unique_create_key/.test(String(err.message)))) {
      const again = await AC.findOne({ createKey }).select('_id').lean();
      if (again) return res.status(200).json({ replayed: true, ...(await deps.detail(again._id)) });
    }
    throw err;
  }
  await deps.logContractEvent({
    contract,
    type: 'created',
    actor: 'user',
    actorName: who(req),
    message: `Agreement ${number} prepared for ${clientLabel.householdName(contract) || 'a new client'}, ${clientLabel.propertyLabel(contract)} (custom client, ${signingMode.replace('_', ' ')} signing)`,
    toStatus: 'draft',
    meta: { clientType: 'custom', duplicateConfirmed: body.confirmDuplicate === true },
  });

  let send = null;
  if (body.send && signingMode !== 'paper') {
    const sent = await sendAfterCreate(contract._id, req);
    const { status, ...rest } = sent;
    send = rest;
  }
  res.status(201).json({ ...(send ? { send } : {}), ...(await deps.detail(contract._id)) });
}

// A builder lot (`lotId`) or a custom client (`client`), §1.3.
router.post(
  '/',
  handle(async (req, res) => {
    const body = req.body || {};
    if (body.client != null) return createCustomClient(req, res, body);
    return createLotClient(req, res, body);
  })
);

router.get(
  '/:id',
  (req, res, next) => setupRoutes().setup.noCrossSite(req, res, next),
  handle(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) throw contractError('not_found', 'Contract not found');
    const out = await deps.detail(req.params.id);
    // The full call list of a draft or a sent agreement (editable here) is a
    // contacts view like GET /:id/setup: audited the same way (who, IP,
    // browser; at most every 15 minutes per user and contract).
    if (contactsShownInFull(out.contract)) await setupRoutes().setup.auditStaffView(out.contract, req);
    res.json(out);
  })
);

// A restart draft carrying the previous agreement's household data (§3.6):
// PIN holders, emergency contacts or codes copied over.
function hasCopiedSetup(c) {
  const a = (c && c.alarm) || {};
  return Boolean(
    c &&
      c.regeneratedFrom &&
      ((Array.isArray(a.callList) && a.callList.length) || (Array.isArray(a.users) && a.users.length) || Number(a.codesVersion) > 0)
  );
}

// What a new household must not inherit from the old one (§3.6): contacts,
// PIN holders and the codes' bookkeeping (the AlarmSecret is deleted too).
const DROPPED_SETUP_SET = Object.freeze({
  'alarm.callList': [],
  'alarm.users': [],
  'alarm.codesVersion': 0,
  'alarm.codesGeneratedAt': null,
  'alarm.codesSource': '',
  'alarm.codesViewedAt': null,
  'alarm.codesViewedBy': '',
  'alarm.setup.status': '',
});

// Draft only: purchasers, property, signingMode, signingDetails, offer
// (§1.3; a new offer drops the frozen price table so the next render / send
// freezes the new plans). Any status: reminders, invoice emails, notes.
// On a restart draft that kept the old household's setup, new signers (a
// different set of signer emails) remove the copied contacts, PIN holders
// and codes (event setup_dropped_new_household) and the previous household's
// Stripe customer (admin_action customer_not_shared).
router.patch(
  '/:id',
  handle(async (req, res) => {
    const body = req.body || {};
    const c = await loadContract(req.params.id);
    const custom = clientLabel.isCustomClient(c);
    const draftSet = {};
    const draftUnset = {};
    const anySet = {};
    const changes = [];
    let offerChanged = false;
    let dropSetup = false;
    let dropCustomer = '';

    const signingMode = 'signingMode' in body ? cleanSigningMode(body.signingMode, c.signingMode) : c.signingMode;
    if ('signingMode' in body && signingMode !== c.signingMode) {
      draftSet.signingMode = signingMode;
      changes.push(`signing mode ${signingMode.replace('_', ' ')}`);
    }
    if ('purchasers' in body) {
      draftSet.purchasers = cleanPurchasers(body.purchasers, { signingMode });
      if (!draftSet.purchasers.some((p) => p.signs !== false)) {
        throw contractError('validation_failed', 'At least one purchaser must sign', { field: 'purchasers' });
      }
      changes.push('purchasers');
      const newSigners = !sameSignerEmails(c.purchasers, draftSet.purchasers);
      if (hasCopiedSetup(c) && newSigners) dropSetup = true;
      // The Stripe customer a restart draft kept is the previous household's
      // (§3.6): new signers get their own at checkout (saved card, invoices).
      if (c.regeneratedFrom && newSigners && c.billing && c.billing.customerId && !c.billing.subscriptionId) {
        dropCustomer = String(c.billing.customerId);
      }
    } else if (draftSet.signingMode) {
      // A switch away from paper makes emails required again.
      cleanPurchasers(c.purchasers, { signingMode });
    }
    if ('property' in body) {
      const p = cleanProperty(body.property);
      for (const [k, v] of Object.entries(p)) draftSet[`property.${k}`] = v;
      if (custom) {
        // A custom client is found by its street and city.
        const merged = { ...(c.property || {}), ...p };
        if (!str(merged.address)) throw contractError('validation_failed', 'Enter the street address', { field: 'property.address' });
        if (!str(merged.city)) throw contractError('validation_failed', 'Enter the city', { field: 'property.city' });
      }
      if (Object.keys(p).length) changes.push('property');
    }
    if ('offer' in body) {
      draftSet.offer = cleanOffer(body.offer);
      draftUnset.priceTable = '';
      draftUnset.priceTableAt = '';
      offerChanged = true;
    }
    if ('signingDetails' in body) {
      const d = cleanSigningDetails(body.signingDetails) || {};
      for (const [k, v] of Object.entries(d)) draftSet[`signingDetails.${k}`] = v;
      if (Object.keys(d).length) changes.push('signing details');
    }
    if (dropSetup) Object.assign(draftSet, DROPPED_SETUP_SET);
    if (dropCustomer) draftSet['billing.customerId'] = '';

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

    const hasDraft = Object.keys(draftSet).length > 0 || Object.keys(draftUnset).length > 0;
    if (!hasDraft && !Object.keys(anySet).length) return res.json(await deps.detail(c._id));
    if (hasDraft) assertCan('edit', c);

    // Draft edits are a compare-and-set on "still a draft nobody is sending",
    // so an edit can't slip in between the send claim and the envelope.
    const filter = hasDraft ? { _id: c._id, status: 'draft', 'envelope.sendClaimedAt': null } : { _id: c._id };
    const update = { $set: { ...draftSet, ...anySet } };
    if (Object.keys(draftUnset).length) update.$unset = draftUnset;
    const r = await deps.AlarmContract().updateOne(filter, update, { runValidators: true });
    if (!r.matchedCount) throw contractError('invalid_state', 'The agreement is being sent and can no longer be edited');

    if (dropSetup) {
      const a = c.alarm || {};
      await deps
        .AlarmSecret()
        .deleteOne({ contract: c._id })
        .catch((err) => console.warn('[contracts] copied codes not deleted', String(c._id), err.message));
      await deps.logContractEvent({
        contract: c,
        type: 'setup_dropped_new_household',
        actor: 'user',
        actorName: who(req),
        message: 'New signers: the emergency contacts, PIN holders and codes copied from the previous agreement were removed',
        meta: { contacts: Array.isArray(a.callList) ? a.callList.length : 0, users: Array.isArray(a.users) ? a.users.length : 0, codes: Number(a.codesVersion) > 0 },
      });
    }
    if (dropCustomer) {
      await deps.logContractEvent({
        contract: c,
        type: 'admin_action',
        actor: 'user',
        actorName: who(req),
        message: "New signers: the previous agreement's saved payment details are not used; the new signers set up their own",
        meta: { kind: 'customer_not_shared', previousCustomerId: dropCustomer },
      });
    }
    if (offerChanged) {
      const rows = draftSet.offer;
      const names = rows.map((o) => o.label || (pricing.getPackage(o.key) || {}).label || o.key);
      await deps.logContractEvent({
        contract: c,
        type: 'offer_updated',
        actor: 'user',
        actorName: who(req),
        message: rows.length ? `Plans offered: ${names.join(', ')}` : 'Plans offered: every enabled plan',
        meta: { keys: rows.map((o) => o.key), custom: rows.filter((o) => o.source === 'custom').length },
      });
    }
    if (changes.length) {
      await deps.logContractEvent({
        contract: c,
        type: 'updated',
        actor: 'user',
        actorName: who(req),
        message: `Updated ${changes.join(', ')}`,
        meta: { fields: [...Object.keys(draftSet), ...Object.keys(anySet)].filter((f) => f !== 'offer' && !f.startsWith('alarm.') && !f.startsWith('billing.')) },
      });
    }
    res.json(await deps.detail(c._id));
  })
);

// Draft only. A restart draft (§3.6) gives everything back: the previous
// agreement is current again (replacedBy cleared), gets its account number
// back (when it is still free and is the number that moved), the codes
// copied to the draft are deleted, and any payment rows on the draft go back
// to the previous agreement.
router.delete(
  '/:id',
  handle(async (req, res) => {
    const AC = deps.AlarmContract();
    const c = await loadContract(req.params.id);
    assertCan('delete', c);
    const r = await AC.deleteOne({ _id: c._id, status: 'draft', 'envelope.sendClaimedAt': null });
    if (!r.deletedCount) throw contractError('invalid_state', 'Only an unsent draft can be deleted');
    await Promise.all([deps.ContractDocument().deleteMany({ contract: c._id }), deps.ContractEvent().deleteMany({ contract: c._id })]);
    // Codes copied by a restart (or drawn on the draft) go with it.
    await deps
      .AlarmSecret()
      .deleteOne({ contract: c._id })
      .catch((err) => console.warn('[contracts] draft codes not deleted', String(c._id), err.message));

    // If this draft replaced a declined / voided / cancelled contract, that
    // one becomes the household's current contract again (so it can be
    // restarted later).
    let restored = null;
    let numberRestored = '';
    if (c.regeneratedFrom) {
      try {
        const u = await AC.updateOne({ _id: c.regeneratedFrom, isCurrent: false }, { $set: { isCurrent: true, replacedBy: null } });
        if (u.modifiedCount) restored = c.regeneratedFrom;
      } catch (err) {
        // Another current contract exists (unique index): leave it.
        console.warn('[contracts] could not restore previous contract', err.message);
      }
      const moved = (c.alarm && c.alarm.accountNumber) || '';
      if (restored && moved) {
        // The number is free again now that the draft is gone.
        try {
          const back = await AC.updateOne(
            { _id: restored, 'alarm.accountNumber': { $in: ['', null] }, 'alarm.previousAccountNumber': moved },
            { $set: { 'alarm.accountNumber': moved, 'alarm.previousAccountNumber': '' } }
          );
          if (back.modifiedCount) numberRestored = moved;
        } catch (err) {
          console.warn('[contracts] account number not given back', moved, err.message);
        }
      }
      if (restored) {
        await deps.logContractEvent({
          contract: { _id: restored, lot: c.lot, project: c.project },
          type: 'admin_action',
          actor: 'user',
          actorName: who(req),
          message: `Restart draft ${c.number} deleted: this agreement is current again${numberRestored ? ` and keeps monitoring account ${numberRestored}` : ''}`,
          meta: { kind: 'restart_deleted', draft: String(c._id), accountNumber: numberRestored },
        });
      }
    }
    // Payment rows the customer fallback attached to the draft (before this
    // release) go back to the agreement it replaced, never orphaned (R1-06).
    let paymentsMoved = 0;
    if (c.regeneratedFrom) {
      try {
        paymentsMoved = await deps.billing().movePaymentsToReplaced(c, { user: who(req) });
      } catch (err) {
        console.warn('[contracts] payments of the deleted draft not moved', String(c._id), err.message);
      }
    }
    if (c.lot) await deps.Lot().updateOne({ _id: c.lot, alarmContract: c._id }, { $set: { alarmContract: restored } });
    res.json({
      ok: true,
      deleted: String(c._id),
      restored: restored ? String(restored) : null,
      accountNumberRestored: numberRestored || null,
      ...(paymentsMoved ? { paymentsMoved } : {}),
    });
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

// The signed-in staff user, as the company's countersigner of a direct
// agreement (§7.4): name, email and id from the auth cache.
function staffOf(req) {
  const u = req.user || {};
  const a = req.authUser || {};
  return { name: String(u.name || a.name || u.username || '').trim(), email: String(a.email || '').trim().toLowerCase(), userId: String(u.id || '') };
}

router.post(
  '/:id/send',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    assertCan('send', c);
    // Claim (draft + sendClaimedAt) → PDF → envelope → sent, rolled back on
    // failure, all inside envelopeSync.
    await deps.envelopeSync().sendContract(c._id, { user: who(req), staff: staffOf(req) });
    res.json(await deps.detail(c._id));
  })
);

// The company's countersigner may open its embedded signing only as the
// staff user recorded at send (an agreement sent before users had ids has
// none recorded: any staff user then).
function assertCompanySigner(c, req) {
  const cs = c.companySigner || {};
  if (cs.userId && String(cs.userId) !== String((req.user && req.user.id) || '')) {
    throw contractError('invalid_state', `Only ${cs.name || 'the representative named on this agreement'} can countersign it`);
  }
}

// §7.6 / A6: the embedded signing sessions this server opened (in person,
// and every countersignature), by contract, envelope and recipient. DocuSign's
// return from one of them earns ONE status check right away (the return
// page's POST /refresh {returnFor, event}); a signing_complete return also
// lets the next step open before that check lands (DocuSign itself still
// refuses a signer out of turn: not_your_turn). In memory, as the portal's
// return checks: after a restart the page falls back to the 15-minute rule,
// and the Connect webhook and the poller still bring the signatures in.
const embeddedSessions = new Map();
const RETURN_EVENTS = new Set(['signing_complete', 'decline', 'cancel', 'viewing_complete', 'session_timeout', 'ttl_expired', 'exception', 'id_check_failed']);
const sessionKey = (c, recipientId) => `${String(c._id)}:${String((c.envelope && c.envelope.id) || '')}:${String(recipientId)}`;

function openedEmbeddedSession(c, recipientId, now = deps.now()) {
  const key = sessionKey(c, recipientId);
  embeddedSessions.delete(key);
  embeddedSessions.set(key, { openedAt: now.getTime(), returnedAt: 0, event: '', checked: false });
  while (embeddedSessions.size > EMBEDDED_SESSIONS_MAX) embeddedSessions.delete(embeddedSessions.keys().next().value);
}

// The session a return names while it is fresh, else null.
function embeddedSession(c, recipientId, now) {
  const s = recipientId ? embeddedSessions.get(sessionKey(c, recipientId)) : null;
  return s && now.getTime() - s.openedAt <= EMBEDDED_SESSION_MS ? s : null;
}

// The return page says DocuSign brought `recipientId` back with `event`
// (display-only, from the address bar: it only buys a status check and an
// early next step, never a status). → the session, or null.
function noteEmbeddedReturn(c, recipientId, event, now) {
  const s = embeddedSession(c, recipientId, now);
  if (s && !s.returnedAt) {
    s.returnedAt = now.getTime();
    s.event = RETURN_EVENTS.has(event) ? event : '';
  }
  return s;
}

// Every client the mirror still shows unsigned came back from a session this
// server opened with signing_complete: the company's turn may open now.
function clientsReturnedSigned(c, now) {
  const left = (c.purchasers || []).filter((p) => p && p.signs !== false && p.recipientId && !['signed', 'completed'].includes(p.signStatus));
  return (
    left.length > 0 &&
    left.every((p) => {
      const s = embeddedSession(c, p.recipientId, now);
      return Boolean(s && s.event === 'signing_complete');
    })
  );
}

// One embedded signing view (single use, ~5 min; the client opens it
// top-level). In person the people at the table were identified by staff
// ('none'); the company's representative is signed in to this app
// ('password'). The session is remembered for its return (A6).
async function signingViewFor(c, person, { company = false } = {}) {
  const returnUrl = `${env.appUrl}/contracts/${c._id}/signing-return?recipientId=${encodeURIComponent(person.recipientId)}`;
  // Exactly the name and email the envelope was created with (R3-02).
  const view = await docusign.createRecipientView(c.envelope.id, {
    recipientId: person.recipientId,
    name: signersLib.signerName(person),
    email: signersLib.signerEmail(person),
    clientUserId: person.clientUserId,
    returnUrl,
    authenticationMethod: company ? 'password' : 'none',
  });
  openedEmbeddedSession(c, person.recipientId);
  return view;
}

// In-person signing on a tablet (decided by signingMode, never by
// clientUserId — §7.2): a single-use embedded signing URL for the next
// purchaser, or the one asked for; once every homeowner has signed, the
// company's countersigner on the same device (§7.4). DocuSign answers
// not_your_turn until the previous signer is done.
router.post(
  '/:id/signing-view',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    assertCan('signing_view', c);
    const wanted = req.body && req.body.recipientId ? String(req.body.recipientId) : '';
    const cs = c.companySigner || {};
    const signers = (c.purchasers || []).filter((p) => p.signs !== false && p.recipientId && p.clientUserId);
    const waiting = signers
      .filter((s) => !['signed', 'completed', 'declined'].includes(s.signStatus))
      .sort((a, b) => (a.routingOrder || 0) - (b.routingOrder || 0));
    const companyNext = Boolean(cs.recipientId && cs.clientUserId) && !['signed', 'completed', 'declined'].includes(cs.signStatus);
    const isCompany = wanted ? Boolean(cs.recipientId) && wanted === String(cs.recipientId) : !waiting.length && companyNext;
    if (isCompany) {
      if (!companyNext) throw contractError('invalid_state', 'The agreement is already countersigned');
      if (waiting.length && !clientsReturnedSigned(c, deps.now())) throw contractError('not_your_turn', 'The company countersigns once every client has signed');
      assertCompanySigner(c, req);
      const { url } = await signingViewFor(c, cs, { company: true });
      await deps.logContractEvent({
        contract: c,
        type: 'admin_action',
        actor: 'user',
        actorName: who(req),
        message: `Opened the countersignature for ${cs.name || 'the company'} (in person)`,
        meta: { recipientId: String(cs.recipientId), kind: 'countersign' },
      });
      return res.json({ url, recipientId: String(cs.recipientId), name: cs.name, company: true });
    }
    const p = wanted ? signers.find((s) => s.recipientId === wanted) : waiting[0];
    if (!p) throw contractError('invalid_state', 'No purchaser is waiting to sign in person');
    if (['signed', 'completed'].includes(p.signStatus)) throw contractError('invalid_state', `${p.name} has already signed`);
    const { url } = await signingViewFor(c, p);
    await deps.logContractEvent({
      contract: c,
      type: 'admin_action',
      actor: 'user',
      actorName: who(req),
      message: `Opened in-person signing for ${p.name}`,
      meta: { recipientId: p.recipientId },
    });
    return res.json({ url, recipientId: p.recipientId, name: p.name, company: false });
  })
);

// Remote direct agreement (negotiated in person, signed at home, §7.4): once
// every client has signed it is the company's turn; the representative
// recorded at send opens their embedded signing here → {url, recipientId,
// name}. The return page refreshes as for in-person signing.
router.post(
  '/:id/countersign',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    const cs = c.companySigner || {};
    const e = c.envelope || {};
    if (!e.id || !['sent', 'delivered'].includes(e.status) || c.status !== 'sent') {
      throw contractError('invalid_state', 'Only an agreement out for signature can be countersigned');
    }
    if (!cs.recipientId || !cs.clientUserId) throw contractError('invalid_state', 'This agreement has no company countersignature');
    if (['signed', 'completed'].includes(cs.signStatus)) throw contractError('invalid_state', 'The agreement is already countersigned');
    // The mirror may not have the last client's signature yet when they just
    // came back from signing on this device (A6): DocuSign decides then.
    const turn = envelopeSync.currentTurn(c);
    const declined = (c.purchasers || []).some((p) => p && p.signStatus === 'declined');
    if (!turn.company && (declined || !clientsReturnedSigned(c, deps.now()))) {
      throw contractError('not_your_turn', 'The company countersigns once every client has signed');
    }
    assertCompanySigner(c, req);
    const { url } = await signingViewFor(c, cs, { company: true });
    await deps.logContractEvent({
      contract: c,
      type: 'admin_action',
      actor: 'user',
      actorName: who(req),
      message: `Opened the countersignature for ${cs.name || 'the company'}`,
      meta: { recipientId: String(cs.recipientId), kind: 'countersign' },
    });
    res.json({ url, recipientId: String(cs.recipientId), name: cs.name });
  })
);

// Hand the company's countersignature to another staff user (R3-04), for
// when the representative recorded at send has left or is away. Admins only;
// body {userId, title?} → the contract detail. DocuSign is corrected first
// (envelopeSync.changeCompanySigner); assertCompanySigner then lets the new
// representative, and only them, open the countersignature.
router.post(
  '/:id/countersigner',
  handle(async (req, res) => {
    if (!(req.user && req.user.admin === true)) {
      return res.status(403).json({ error: 'forbidden', message: 'Only an administrator can change who countersigns an agreement' });
    }
    const c = await loadContract(req.params.id);
    const body = req.body || {};
    const userId = str(body.userId, 64);
    if (!userId) throw contractError('validation_failed', 'Choose who countersigns for the company', { field: 'userId' });
    await deps.envelopeSync().changeCompanySigner(c._id, { userId, title: str(body.title, 120), by: who(req) });
    res.json(await deps.detail(c._id));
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

/**
 * Tell the signers that an agreement out for signature was withdrawn (A3),
 * once the void went through. DocuSign emails its own "voided" notice (with
 * the fixed reason) only to the recipients it emailed the agreement to, which
 * happens with DocuSign delivery. Signers in our app (§7.2: embedded
 * recipients) get nothing from DocuSign, so they get the agreement_withdrawn
 * email; at an in-person signing nobody is emailed. Never throws and never
 * undoes the void. replaced: a new agreement for the same household went out.
 * @returns {Promise<{delivery: 'app'|'docusign'|'in_person', email: null|{ok: boolean, reason?: string}}>}
 */
async function tellWithdrawn(c, { replaced = false, by = '' } = {}) {
  if (c.signingMode === 'in_person') return { delivery: 'in_person', email: null };
  if (!envelopeSync.isAppDelivery(c)) return { delivery: 'docusign', email: null };
  let r;
  try {
    const fresh = (await deps.AlarmContract().findById(c._id).lean()) || c;
    r = await deps.emails().sendContractEmail({
      contract: fresh,
      kind: 'agreement_withdrawn',
      data: { replaced: Boolean(replaced), sentAt: (c.envelope && c.envelope.sentAt) || null },
      actor: 'user',
      actorName: by,
    });
  } catch (err) {
    r = { ok: false, error: (err && err.message) || 'send_failed' };
  }
  r = r || { ok: false, error: 'send_failed' };
  if (r.ok) return { delivery: 'app', email: { ok: true } };
  const reason = emailFailureReason(r);
  console.warn('[contracts] withdrawn email not sent', String(c._id), r.skipped || r.error || '');
  if (reason === 'resend_not_configured') logEmailNotSetUp('withdrawn email not sent');
  return { delivery: 'app', email: { ok: false, reason } };
}

// Withdraw an agreement out for signature (the older route; the Cancel
// dialog does the same for a sent one). DocuSign and the signers' "voided"
// email get a fixed reason; the staff text stays on the contract and in its
// history only (§3.1), as on POST /:id/cancel. → {withdrawn, ...detail}:
// how the signers hear of it (tellWithdrawn).
router.post(
  '/:id/void',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    assertCan('void', c);
    const reason = str(req.body && req.body.reason, 200);
    if (!reason) throw contractError('validation_failed', 'A reason is required to void', { field: 'reason' });
    const by = who(req);
    const setting = await deps.Setting().getSingleton();
    const company = branding.brandFor(setting).companyName;
    await deps.envelopeSync().voidContract(c._id, { reason: `${company} withdrew this agreement`, user: by });
    await deps.AlarmContract().updateOne({ _id: c._id }, { $set: { canceledBy: by, cancelReason: reason } });
    await deps.logContractEvent({
      contract: c,
      type: 'admin_action',
      actor: 'user',
      actorName: by,
      message: `Agreement withdrawn before it was signed: ${reason}`,
      meta: { kind: 'withdrawn' },
    });
    const withdrawn = await tellWithdrawn(c, { by });
    res.json({ withdrawn, ...(await deps.detail(c._id)) });
  })
);

// ---------------------------------------------------------------------------
// Start again (§3.6): POST /:id/regenerate and the Cancel dialog's restart
// ---------------------------------------------------------------------------

const RESTART_FLAGS = Object.freeze({ keepAccountNumber: true, keepSetup: true, sameHousehold: true });

/**
 * Start-again options from a body (§3.6; pure, exported for tests). The three
 * flags default to true and take booleans only (anything else = the default).
 * offer / signingMode / signingDetails are cleaned when given; `purchasers`
 * (optional) are the new household's signers. Sending a new household's
 * agreement to the previous purchasers is refused.
 * @param {object} body {keepAccountNumber, keepSetup, sameHousehold, offer?, signingMode?, signingDetails?, purchasers?, send?}
 * @param {object} old the contract being replaced (signing mode default)
 * @returns {{keepAccountNumber: boolean, keepSetup: boolean, sameHousehold: boolean, send: boolean, signingMode: string,
 *   offer: Array|undefined, signingDetails: object, purchasers: Array|undefined}}
 * @throws validation_failed (with `field`)
 */
function cleanRestartOptions(body, old) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const flag = (k) => (typeof b[k] === 'boolean' ? b[k] : RESTART_FLAGS[k]);
  const signingMode = cleanSigningMode(b.signingMode, (old && old.signingMode) || 'remote');
  const out = {
    keepAccountNumber: flag('keepAccountNumber'),
    keepSetup: flag('keepSetup'),
    sameHousehold: flag('sameHousehold'),
    send: Boolean(b.send),
    signingMode,
    offer: 'offer' in b ? cleanOffer(b.offer) : undefined,
    signingDetails: cleanSigningDetails(b.signingDetails) || {},
    purchasers: b.purchasers != null ? cleanPurchasers(b.purchasers, { signingMode }) : undefined,
  };
  if (out.purchasers && !out.purchasers.some((p) => p.signs !== false)) {
    throw contractError('validation_failed', 'At least one purchaser must sign', { field: 'purchasers' });
  }
  if (out.send && !out.sameHousehold && !out.purchasers) {
    throw contractError('validation_failed', "Enter the new household's purchasers before sending", { field: 'purchasers' });
  }
  return out;
}

const copyRows = (rows, pick) => (Array.isArray(rows) ? rows.map((r) => pick(plainOf(r) || {})) : []);

/**
 * What the new draft copies from the replaced contract (§3.6; pure, exported
 * for tests): property, purchasers (signing fields reset), notes, signing
 * mode, offer, the alarm system and installation; for the SAME household
 * (asked for, and the same signer emails) also the PIN holders and the
 * Stripe customer (a new household never sees the previous one's names,
 * saved card or invoices). keepSetup (emergency contacts;
 * the codes are copied by the caller) is honoured only for the same household
 * whose signer emails match, and never once the old contract's secrets were
 * purged (§4.7). The account number moves when keepAccountNumber and the old
 * contract has one.
 * @param {object} old the replaced contract (lean)
 * @param {object} opts cleanRestartOptions()
 * @param {{termsVersion?: string, by?: string, now?: Date}} [ctx]
 * @returns {{fields: object, keepSetup: boolean, moveNumber: string, household: boolean, warnings: string[]}} fields lack `number`;
 *   household = the same household (asked for, and the same signer emails)
 */
function restartPlan(old, opts, { termsVersion = '', by = '', now = new Date() } = {}) {
  const a = (old && old.alarm) || {};
  const warnings = [];
  const purchasers =
    opts.purchasers ||
    copyRows(old.purchasers, (p) => ({
      role: p.role,
      name: p.name || '',
      email: String(p.email || '').toLowerCase(),
      phone: p.phone || '',
      signs: p.signs !== false,
    }));
  // The same household is the same signers (§3.6): new signer emails are a
  // new household whatever the option said, so nothing of the previous one's
  // is carried over (contacts, codes, PIN holders, the Stripe customer with
  // its saved card and invoices).
  const sameSigners = sameSignerEmails(old.purchasers, purchasers);
  const household = Boolean(opts.sameHousehold) && sameSigners;
  let keepSetup = Boolean(opts.keepSetup) && household;
  if (opts.sameHousehold && !sameSigners) {
    const notCopied = [
      ...(opts.keepSetup ? ['the emergency contacts', 'codes'] : []),
      ...(Array.isArray(a.users) && a.users.length ? ['PIN holders'] : []),
      ...(old.billing && old.billing.customerId ? ['saved payment details'] : []),
    ];
    if (notCopied.length) {
      const list = notCopied.length > 1 ? `${notCopied.slice(0, -1).join(', ')} and ${notCopied[notCopied.length - 1]}` : notCopied[0];
      warnings.push(`The signers changed, so ${list.startsWith('the ') ? list : `the ${list}`} were not copied`);
    }
  } else if (keepSetup && a.setup && a.setup.purgedAt) {
    keepSetup = false;
    warnings.push("The previous agreement's contacts and codes were deleted after it ended, so there was nothing to copy");
  }
  const callList = keepSetup
    ? copyRows(a.callList, (r) => ({ name: r.name || '', relationship: r.relationship || '', phone: r.phone || '', email: r.email || '', hasKeys: Boolean(r.hasKeys) }))
    : [];
  const moveNumber = opts.keepAccountNumber && a.accountNumber ? String(a.accountNumber) : '';
  const lotId = old.lot && old.lot._id ? old.lot._id : old.lot || null;
  const projectId = old.project && old.project._id ? old.project._id : old.project || null;
  const fields = {
    clientType: clientLabel.clientTypeOf(old),
    // The household key ties the restart chain together (history, the
    // one-current index); a contract stored before keys existed gets the
    // key its migration would have given it.
    clientKey: old.clientKey || (lotId ? clientLabel.lotClientKey(lotId) : clientLabel.customClientKey(old._id)),
    project: projectId,
    lot: lotId,
    regeneratedFrom: old._id,
    property: { ...(plainOf(old.property) || {}) },
    purchasers,
    signingMode: opts.signingMode,
    signingDetails: { ...EMPTY_SIGNING_DETAILS, ...(opts.signingDetails || {}) },
    offer:
      opts.offer !== undefined
        ? opts.offer
        : copyRows(old.offer, (o) => ({ key: o.key, source: o.source, label: o.label || '', desc: o.desc || '', unitCents: o.unitCents == null ? null : o.unitCents })),
    termsVersion,
    notes: old.notes || '',
    createdBy: by,
    alarm: {
      system: { ...(plainOf(a.system) || {}) },
      installationStatus: a.installationStatus || 'pending',
      installedOn: a.installedOn || null,
      installedBy: a.installedBy || '',
      installNotes: a.installNotes || '',
      users: household
        ? copyRows(a.users, (u) => ({ name: u.name || '', type: u.type || 'user', purchaserIndex: u.purchaserIndex == null ? null : u.purchaserIndex }))
        : [],
      callList,
      accountNumber: moveNumber,
      accountAssignedAt: moveNumber ? now : null,
    },
  };
  // The homeowner confirms what was carried over (§4.1).
  if (callList.length) fields.alarm.setup = { status: 'needs_confirmation' };
  if (household && old.billing && old.billing.customerId) fields.billing = { customerId: old.billing.customerId };
  return { fields, keepSetup, moveNumber, household, warnings };
}

/**
 * Start again (§3.6): retire `old` (isCurrent false, replacedBy), create the
 * new draft (restartPlan), move the account number and copy the codes when
 * asked, log `restarted` on both (and account_number_moved), then send the
 * new draft when asked. If the new draft cannot be created the old contract
 * is current again with its number back. The caller checks the action guard
 * (regenerate, or the Cancel dialog right after cancelling).
 * @param {object} old the dead contract (lean: declined | voided | canceled, current)
 * @param {object} opts cleanRestartOptions()
 * @param {object} req the request (staff name)
 * @returns {Promise<{fresh: object, send: object|null, restart: {contractId: string, number: string, replaced: string,
 *   keepAccountNumber: boolean, accountNumber: string, sameHousehold: boolean, keepSetup: boolean,
 *   setupCopied: {contacts: number, users: number, codes: boolean}, warnings: string[]}}>}
 * @throws invalid_state | contract_exists (another current contract for the household)
 */
async function startAgain(old, opts, req) {
  const AC = deps.AlarmContract();
  if (!DEAD_STATUSES.includes(old.status)) {
    throw contractError('invalid_state', `Cannot start again from a contract that is ${String(old.status || 'draft').replace(/_/g, ' ')}`);
  }
  if (old.isCurrent === false) throw contractError('invalid_state', 'This contract has already been replaced');
  const setting = await deps.Setting().getSingleton();
  const alarm = (setting && setting.alarm) || {};
  const by = who(req);
  const now = deps.now();
  const plan = restartPlan(old, opts, { termsVersion: alarm.termsVersion || old.termsVersion || '', by, now });
  const moved = plan.moveNumber;

  // Retire the old contract first (compare-and-set) so the one-current-per-
  // household index lets the new draft in, freeing its account number in the
  // same write (numbers are unique). Both are undone if the create fails.
  const retireFilter = { _id: old._id, isCurrent: true, status: { $in: DEAD_STATUSES } };
  const retireSet = { isCurrent: false };
  if (moved) {
    retireFilter['alarm.accountNumber'] = moved;
    Object.assign(retireSet, { 'alarm.accountNumber': '', 'alarm.previousAccountNumber': moved });
  }
  const retire = await AC.updateOne(retireFilter, { $set: retireSet });
  if (!retire.modifiedCount) throw contractError('invalid_state', 'This contract changed; reload and try again');

  let fresh;
  try {
    const number = await deps.allocateNumber();
    fresh = await deps.saveContract({ number, ...plan.fields });
  } catch (err) {
    const back = { isCurrent: true, replacedBy: null };
    if (moved) Object.assign(back, { 'alarm.accountNumber': moved, 'alarm.previousAccountNumber': '' });
    await AC.updateOne({ _id: old._id, isCurrent: false }, { $set: back }).catch((e) =>
      console.warn('[contracts] start again: previous contract not restored', String(old._id), e.message)
    );
    throw err;
  }
  await AC.updateOne({ _id: old._id }, { $set: { replacedBy: fresh._id } });

  // Codes: a byte copy of the old AlarmSecret (never the code sheet), for the
  // household to confirm (setup.status needs_confirmation). Who set them and
  // when stay those of the previous agreement (R4-14): the setup view tells
  // the copy apart (codesCopy in contractSetup) and shows both dates.
  const warnings = [...plan.warnings];
  let codesCopied = false;
  if (plan.keepSetup) {
    try {
      const r = await deps.codes().copySecret(old._id, fresh._id, { createdBy: by });
      if (r && r.copied) {
        codesCopied = true;
        const a = old.alarm || {};
        await AC.updateOne(
          { _id: fresh._id },
          {
            $set: {
              'alarm.codesVersion': 1,
              'alarm.codesGeneratedAt': a.codesGeneratedAt || now,
              'alarm.codesSource': a.codesSource || '',
              'alarm.setup.codesUpdatedAt': (a.setup && a.setup.codesUpdatedAt) || null,
              'alarm.setup.status': 'needs_confirmation',
            },
          }
        );
      }
    } catch (err) {
      console.warn('[contracts] start again: codes not copied', String(old._id), err.message);
      warnings.push('The panel codes could not be copied; set them on the new agreement');
    }
  }
  const setupCopied = {
    contacts: plan.fields.alarm.callList.length,
    users: plan.fields.alarm.users.length,
    codes: codesCopied,
  };
  const kept = { keepAccountNumber: Boolean(moved), keepSetup: plan.keepSetup, sameHousehold: plan.household };

  if (old.lot) await deps.Lot().updateOne({ _id: plan.fields.lot }, { $set: { alarmContract: fresh._id } });
  await deps.logContractEvent({
    contract: old,
    type: 'restarted',
    actor: 'user',
    actorName: by,
    message: `Started again as ${fresh.number}${moved ? `; monitoring account ${moved} moved to it` : ''}`,
    meta: { contractId: String(fresh._id), number: fresh.number, ...kept },
  });
  await deps.logContractEvent({
    contract: fresh,
    type: 'restarted',
    actor: 'user',
    actorName: by,
    message: `Agreement ${fresh.number} prepared to replace ${old.number} (${String(old.status).replace(/_/g, ' ')})${
      plan.household ? '' : ' for a new household'
    }`,
    toStatus: 'draft',
    meta: { regeneratedFrom: String(old._id), number: old.number, ...kept, contacts: setupCopied.contacts, codes: codesCopied },
  });
  if (moved) {
    const meta = { accountNumber: moved, from: String(old._id), to: String(fresh._id) };
    await deps.logContractEvent({ contract: fresh, type: 'account_number_moved', actor: 'user', actorName: by, message: `Monitoring account ${moved} moved from ${old.number}`, meta });
    await deps.logContractEvent({ contract: old, type: 'account_number_moved', actor: 'user', actorName: by, message: `Monitoring account ${moved} moved to ${fresh.number}`, meta });
  }

  let send = null;
  if (opts.send) {
    if (opts.signingMode === 'paper') {
      send = { ok: false, error: 'invalid_state', message: 'A paper agreement is not sent: print it from the new draft' };
    } else {
      const { status, ...rest } = await sendAfterCreate(fresh._id, req);
      send = rest;
    }
  }
  return {
    fresh,
    send,
    restart: {
      contractId: String(fresh._id),
      number: fresh.number,
      replaced: String(old._id),
      ...kept,
      accountNumber: moved,
      setupCopied,
      warnings,
    },
  };
}

// From declined | voided | canceled (§3.6). Body: {keepAccountNumber = true,
// keepSetup = true, sameHousehold = true, offer?, signingMode?,
// signingDetails?, purchasers?, send?} → 201 {restart, send?, ...detail(new)}.
router.post(
  '/:id/regenerate',
  handle(async (req, res) => {
    const old = await loadContract(req.params.id);
    if (old.isCurrent === false) throw contractError('invalid_state', 'This contract has already been replaced');
    assertCan('regenerate', old);
    const opts = cleanRestartOptions(req.body, old);
    const { fresh, restart, send } = await startAgain(old, opts, req);
    res.status(201).json({ restart, ...(send ? { send } : {}), ...(await deps.detail(fresh._id)) });
  })
);

// When each contract's stuck completion was last re-run from the page (one
// process serves the app).
const stuckRefreshAt = new Map();

/**
 * The DocuSign side of a refresh (§9; pure): ask DocuSign now, or why not.
 * Final envelopes (completed / declined / voided) are never asked about; the
 * throttle runs from max(lastSyncedAt, lastConnectAt): 15 min, 5 s while an
 * in-person signing is live. The route decides with refreshDecision (A6):
 * the 5 seconds now apply only to the one check a DocuSign return earns.
 * @param {object} c contract (envelope.*, signingMode)
 * @param {Date} now
 * @returns {{check: boolean, reason: 'checked'|'too_soon'|'final'|'no_envelope', retryAfter?: number,
 *   lastCheckedAt: Date|null, nextCheckAt: Date|null}}
 */
function refreshPlan(c, now) {
  const e = (c && c.envelope) || {};
  const inPersonLive = Boolean(c) && c.signingMode === 'in_person' && (e.status === 'sent' || e.status === 'delivered');
  return planWithGap(c, now, inPersonLive ? IN_PERSON_REFRESH_THROTTLE_MS : REFRESH_THROTTLE_MS);
}

function planWithGap(c, now, gap) {
  const e = (c && c.envelope) || {};
  if (!e.id) return { check: false, reason: 'no_envelope', lastCheckedAt: null, nextCheckAt: null };
  const times = metrics.envelopeCheckTimes(c, now);
  if (['completed', 'declined', 'voided'].includes(e.status)) return { check: false, reason: 'final', ...times, nextCheckAt: null };
  const last = times.lastCheckedAt ? times.lastCheckedAt.getTime() : 0;
  const nextCheckAt = last ? new Date(last + gap) : new Date(now.getTime());
  const wait = last + gap - now.getTime();
  if (last && wait > 0) return { check: false, reason: 'too_soon', retryAfter: Math.ceil(wait / 1000), lastCheckedAt: times.lastCheckedAt, nextCheckAt };
  return { check: true, reason: 'checked', lastCheckedAt: times.lastCheckedAt, nextCheckAt };
}

/**
 * What POST /:id/refresh may ask DocuSign now (pure; §7.6 / §9, A6): the
 * shared 15-minute rule for every manual or timed check, in person included.
 * The one exception is returnCheck, the single check a DocuSign return from
 * an embedded signing this server opened earns: due once 5 seconds have
 * passed since the last check (refreshPlan's in-person spacing).
 * @param {object} c contract
 * @param {Date} now
 * @param {{returnCheck?: boolean}} [o]
 * @returns {ReturnType<typeof refreshPlan>}
 */
function refreshDecision(c, now, { returnCheck = false } = {}) {
  return planWithGap(c, now, returnCheck ? IN_PERSON_REFRESH_THROTTLE_MS : REFRESH_THROTTLE_MS);
}

// Pull the latest from DocuSign (and Stripe when billing exists), §9.
// refresh = {envelope, stripe, warnings, checked, reason (checked |
// too_soon | final | no_envelope | not_configured), lastCheckedAt,
// nextCheckAt[, completion]}. Too soon: envelope = {throttled, retryAfter}.
// A completed envelope whose completion steps never finished (no signed PDF
// stored, tail not done) has them re-run — completion only, DocuSign is not
// asked about its status — at most every 2 minutes.
router.post(
  '/:id/refresh',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    const hasEnvelope = Boolean(c.envelope && c.envelope.id);
    const hasBilling = Boolean(c.billing && (c.billing.customerId || c.billing.checkoutSessionId));
    if (!hasEnvelope && !hasBilling) throw contractError('invalid_state', 'Nothing to refresh yet: the agreement has not been sent');
    const now = deps.now();
    // {returnFor, event}: the return page after DocuSign brought a signer
    // back (A6). One check per return of a session this server opened.
    const body = req.body || {};
    const session = hasEnvelope && body.returnFor ? noteEmbeddedReturn(c, str(body.returnFor, 40), str(body.event, 40), now) : null;
    const returnCheck = Boolean(session && !session.checked);
    const plan = refreshDecision(c, now, { returnCheck });
    if (plan.check && returnCheck) session.checked = true;
    const result = { envelope: null, stripe: null, warnings: [], checked: false, reason: plan.reason, lastCheckedAt: plan.lastCheckedAt, nextCheckAt: plan.nextCheckAt };

    if (hasEnvelope) {
      const e = c.envelope;
      const stuck = e.status === 'completed' && (!e.completionDoneAt || !(c.documents && c.documents.signed));
      if (plan.reason === 'too_soon') {
        result.envelope = { throttled: true, retryAfter: plan.retryAfter };
      } else if (plan.check && !env.docusign.configured) {
        result.reason = 'not_configured';
        result.warnings.push('DocuSign is not configured');
      } else if (plan.check) {
        result.envelope = await deps.envelopeSync().applyEnvelopeStatus(e.id, { actor: 'user', actorName: who(req) });
        result.checked = true;
      } else if (stuck) {
        const key = String(c._id);
        const lastRun = stuckRefreshAt.get(key) || 0;
        if (now.getTime() - lastRun < STUCK_REFRESH_GAP_MS) {
          result.completion = { throttled: true, retryAfter: Math.ceil((lastRun + STUCK_REFRESH_GAP_MS - now.getTime()) / 1000) };
        } else if (!env.docusign.configured && c.signingMode !== 'paper') {
          result.warnings.push('DocuSign is not configured');
        } else {
          stuckRefreshAt.set(key, now.getTime());
          if (stuckRefreshAt.size > 1000) for (const [k, t] of stuckRefreshAt) if (now.getTime() - t > STUCK_REFRESH_GAP_MS) stuckRefreshAt.delete(k);
          try {
            result.completion = await deps.envelopeSync().completeEnvelope(c._id, { actor: 'user', actorName: who(req) });
          } catch (err) {
            result.warnings.push(`Completion steps failed: ${httpErrorFor(err).body.message}`);
          }
        }
      }
      if (result.checked) {
        // A completed envelope whose tail never finished: run it now.
        const after = await deps.AlarmContract().findById(c._id).select('signingMode envelope').lean();
        if (after && after.envelope && after.envelope.status === 'completed' && !after.envelope.completionDoneAt) {
          try {
            result.completion = await deps.envelopeSync().completeEnvelope(c._id, { actor: 'user', actorName: who(req) });
          } catch (err) {
            result.warnings.push(`Completion steps failed: ${httpErrorFor(err).body.message}`);
          }
        }
        const times = refreshDecision(after || c, now);
        result.lastCheckedAt = times.lastCheckedAt;
        result.nextCheckAt = times.nextCheckAt;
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
    res.json({ refresh: result, ...(await deps.detail(c._id)) });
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

const TRUE_FORM_VALUES = Object.freeze([true, 'true', '1', 'on', 'yes']);

// Paper contract: upload the signed PDF, then the same tail as a DocuSign
// completion (portal users, welcome email, payment). §7.4: two required
// confirmations, recorded BEFORE the completion runs so the tail (statutory
// rules, copy and welcome emails) sees them: representativeSigned (our
// representative signed: companySigner, name from representativeName, else
// signingDetails.concludedBy, else the staff user) and copyReceivedOn (the
// day the copy was handed to the client: documents.copyReceivedAt). Both are
// put back if the upload fails.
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
    if (!TRUE_FORM_VALUES.includes(body.representativeSigned)) {
      throw contractError('validation_failed', 'Confirm that our representative signed the agreement', { field: 'representativeSigned' });
    }
    const copyReceivedAt = staffDay(body.copyReceivedOn, {
      signedAt,
      now: deps.now(),
      field: 'copyReceivedOn',
      label: 'The day the copy was handed to the client',
      required: true,
    });
    const sd = c.signingDetails || {};
    // Who signed the paper copy for us: the person named here, else the
    // agreement's "completed by" (never guessed from the signed-in user). A
    // paper agreement is a direct agreement: refuse it while a detail it
    // must state is missing (400 naming the field), before anything is written.
    const repName = str(body.representativeName, 120) || str(sd.concludedBy, 120);
    const repTitle = str(body.representativeTitle, 80) || str(sd.representativeTitle, 80);
    const missing = envelopeSync.directDetailsProblems({ ...plainOf(c), signingMode: 'paper' }, { representative: { name: repName, title: repTitle } });
    if (missing.length) throw contractError('validation_failed', missing[0].message, { field: missing[0].field, problems: missing });
    const AC = deps.AlarmContract();
    const before = { companySigner: plainOf(c.companySigner) || null, copyReceivedAt: (c.documents && c.documents.copyReceivedAt) || null };
    const recorded = await AC.updateOne(
      { _id: c._id, status: 'draft', 'envelope.sendClaimedAt': null },
      {
        $set: {
          'companySigner.name': repName,
          'companySigner.title': repTitle,
          'companySigner.signStatus': 'signed',
          'companySigner.signedAt': signedAt,
          'documents.copyReceivedAt': copyReceivedAt,
        },
      }
    );
    if (!recorded.matchedCount) throw contractError('invalid_state', 'This agreement is being sent; void it before uploading a paper copy');
    try {
      await deps.envelopeSync().completeManualSigned(c._id, {
        pdfBuffer: req.file.buffer,
        filename: str(req.file.originalname, 200),
        package: body.package,
        signedAt,
        note: String(body.note || '').slice(0, 2000),
        actor: who(req),
      });
    } catch (err) {
      // Still a draft (the upload undid its own claim): put the fields back.
      const back = { 'documents.copyReceivedAt': before.copyReceivedAt };
      if (before.companySigner) back.companySigner = before.companySigner;
      else Object.assign(back, { 'companySigner.name': '', 'companySigner.title': '', 'companySigner.signStatus': '', 'companySigner.signedAt': null });
      await AC.updateOne({ _id: c._id, status: 'draft' }, { $set: back }).catch(() => {});
      throw err;
    }
    res.json(await deps.detail(c._id));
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
// The setup screens' limit (§4.2): one call list, one rule.
const MAX_CALL_LIST = setupRules.MAX_CONTACTS;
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
 * ≤ 8 checked by the setup screens' rules (setupRules.validateContacts, no
 * minimum here: name, a 10–15 digit phone, relationship ≤ 40, optional
 * email, hasKeys), installationStatus enum, installedOn a YYYY-MM-DD string
 * (date-only), installedBy ≤ 80. A call list row without `email` / `hasKeys`
 * (an older screen) keeps those of the stored contact with the same name. A
 * call list change on a submitted setup pends a sync with the monitoring
 * centre (§4.3); after the contacts were deleted (§4.7) none can be added.
 * A `users` list identical to the stored one is not a change (so the codes'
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
    const setup = cur.setup || {};
    if (setup.purgedAt && b.callList.length) throw bad('The contacts were deleted after this agreement ended; none can be added', 'callList');
    // Stored rows by name: an older screen sends only name / relationship /
    // phone, which must not wipe a contact's email or "has keys".
    const stored = new Map();
    for (const row of Array.isArray(cur.callList) ? cur.callList : []) {
      const k = str(row && row.name).toLowerCase();
      if (k && !stored.has(k)) stored.set(k, row);
    }
    const rows = b.callList.map((e, i) => {
      if (!e || typeof e !== 'object' || Array.isArray(e)) throw bad(`Call list entry ${i + 1} is invalid`, `callList.${i}`);
      for (const f of ['name', 'relationship', 'phone', 'email']) {
        if (e[f] != null && typeof e[f] !== 'string') throw bad(`Call list entry ${i + 1}: ${f} must be text`, `callList.${i}.${f}`);
      }
      if (e.hasKeys != null && typeof e.hasKeys !== 'boolean') throw bad(`Call list entry ${i + 1}: hasKeys must be true or false`, `callList.${i}.hasKeys`);
      const prev = (typeof e.name === 'string' && stored.get(str(e.name).toLowerCase())) || {};
      return {
        name: e.name,
        relationship: e.relationship,
        phone: e.phone,
        email: 'email' in e ? e.email : prev.email,
        hasKeys: 'hasKeys' in e ? e.hasKeys : prev.hasKeys === true,
      };
    });
    // §4.2: the setup screens' rules (no minimum: staff may clear the list).
    const checked = setupRules.validateContacts(rows, { min: 0 });
    if (!checked.ok) {
      const [key, message] = Object.entries(checked.errors)[0];
      const m = /^contacts\.(\d+)\.(\w+)$/.exec(key);
      throw m ? bad(`Call list entry ${Number(m[1]) + 1}: ${message}`, `callList.${m[1]}.${m[2]}`) : bad(message, 'callList');
    }
    set['alarm.callList'] = checked.value;
    // What the monitoring centre has is out of date again (as a staff save
    // on the setup panel does).
    if (setup.status === 'submitted') set['alarm.setup.pendingSync'] = true;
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
// A call list saved here moves alarm.setup.contactsUpdatedAt, as a save on
// the setup panel does, so the setup tab (and the portal's "Updated" date)
// read the new list (R4-03).
router.patch(
  '/:id/alarm',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    const setting = await deps.Setting().getSingleton();
    const now = deps.now();
    const { set, changes, becameInstalled } = cleanAlarmInput(req.body, c, { today: now, timezone: resolveScheduleTimezone(setting) });
    if (!Object.keys(set).length) return res.json(await deps.detail(c._id));
    const fields = Object.keys(set).map((k) => k.replace(/^alarm\./, ''));
    if ('alarm.callList' in set) set['alarm.setup.contactsUpdatedAt'] = now;
    await deps.AlarmContract().updateOne({ _id: c._id }, { $set: set }, { runValidators: true });
    await deps.logContractEvent({
      contract: c,
      type: 'system_updated',
      actor: 'user',
      actorName: who(req),
      message: `Alarm account updated: ${changes.join(', ')}`,
      meta: { fields },
    });
    if (becameInstalled) {
      // Now that the system IS installed, a blank installer takes the
      // Settings default (install.installerName); staff values are kept.
      await alarmAccount.ensureAlarmDefaults(c._id, setting).catch((err) => console.warn('[contracts] install defaults not filled', err.message));
      const fresh = await deps.AlarmContract().findById(c._id).select('alarm.installedOn alarm.installedBy').lean();
      const a = (fresh && fresh.alarm) || {};
      const on = contractDocuments.fmtDateOnly(a.installedOn);
      // A custom client's own system is connected and tested, not installed (W9).
      const connected = clientLabel.isCustomClient(c);
      await deps.logContractEvent({
        contract: c,
        type: 'installed',
        actor: 'user',
        actorName: who(req),
        message: `System ${connected ? 'connected' : 'installed'}${on ? ` on ${on}` : ''}${a.installedBy ? ` by ${a.installedBy}` : ''}`,
        meta: { installedOn: a.installedOn || null, installedBy: a.installedBy || '', ...(connected ? { connected: true } : {}) },
        mirror: true,
      });
    }
    res.json(await deps.detail(c._id));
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
// the audited reveal shows them. A client with no keypad PINs
// (clientLabel.pinsRequiredFor: a custom client whose panel we do not
// program) gets the disarm phrase and duress word only: pins [] and
// duressPin '', with pinsRequired false in the answer.
router.post(
  '/:id/alarm/codes/generate',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    assertAlarmCan('generate_codes', c);
    const regenerate = Boolean(req.body && req.body.regenerate === true);
    const setting = await deps.Setting().getSingleton();
    const { codes: generated, version, pinsRequired } = await deps.codes().generateAndSave(c._id, { regenerate, actor: 'user', actorName: who(req), setting });
    res.json({
      codes: { passcode: generated.passcode, duressPhrase: generated.duressPhrase, duressPin: generated.duressPin, pins: generated.pins },
      version,
      pinsRequired: pinsRequired !== false,
      ...(await deps.detail(c._id)),
    });
  })
);

// Audited (codes_viewed { version, via: 'reveal' } + alarm.codesViewedAt/By).
router.post(
  '/:id/alarm/codes/reveal',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    // One from this user's hourly budget (shared with the code sheets; 429
    // before anything is decrypted), then the audit with where from.
    await setupRoutes().setup.guardStaffReveal(req, c);
    const r = await deps.codes().revealCodes(c._id, { actor: 'user', actorName: who(req), via: 'reveal', audit: false });
    await deps.codes().auditCodesViewed(c._id, { actor: 'user', actorName: who(req), via: 'reveal', version: r.version, meta: clientMeta(req) });
    res.json({
      codes: { passcode: r.passcode, duressPhrase: r.duressPhrase, duressPin: r.duressPin, pins: r.pins },
      version: r.version,
      generatedAt: r.generatedAt,
    });
  })
);

// What POST /:id/documents/generate may make: the welcome packet. The code
// sheet is made on demand and never stored (docs/clients-portal-design.md
// §4.6): staff open it from GET /:id/setup/code-sheet.pdf, which spends the
// reveal budget and records who opened it. 'both' (older pages) = the packet.
const GENERATE_ORDER = ['welcome_packet'];

/** body.kind → the kinds to render, in order, or null when invalid (pure; exported for tests). */
function generateKindsFor(kind) {
  if (kind === 'both') return GENERATE_ORDER.slice();
  return kind !== 'code_sheet' && own(contractDocuments.GENERATED_KINDS, kind) ? [kind] : null;
}

// { kind: 'welcome_packet' | 'both', store: true } → renders (and stores
// unless store === false) → { generated: [...] } + detail. Each kind is
// reported on its own ({ kind, ok, stored, documentId, size }); a single
// kind keeps its error status. kind 'code_sheet' is refused (400, H-3): the
// code sheet is opened on demand, never generated here.
router.post(
  '/:id/documents/generate',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    const body = req.body || {};
    if (body.kind === 'code_sheet') {
      throw contractError(
        'validation_failed',
        `The code sheet is made on demand and never stored. Open it with Code sheet on the Monitoring setup tab (GET /api/contracts/${c._id}/setup/code-sheet.pdf). Each opening is recorded.`,
        { field: 'kind' }
      );
    }
    const kinds = generateKindsFor(body.kind);
    if (!kinds) throw contractError('validation_failed', 'kind must be welcome_packet (or both)', { field: 'kind' });
    const store = body.store !== false;
    const generated = [];
    let firstError = null;
    for (const kind of kinds) {
      try {
        const r = await contractDocuments.generateDocument(c._id, kind, { actor: 'user', actorName: who(req), store, meta: clientMeta(req) });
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
    res.json({ generated, ...(await deps.detail(c._id)) });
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

// Fresh renders for the browser (nothing stored unless ?store=1). The code
// sheet shows the codes: never from another site's link, one from the
// user's hourly reveal budget, and the render is logged with where from
// (codes_viewed and document_generated both carry the IP and browser).
function previewRoute(kind) {
  const spec = contractDocuments.GENERATED_KINDS[kind];
  return handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    const store = req.query.store === '1' || req.query.store === 'true';
    const actor = { actor: 'user', actorName: who(req) };
    const meta = clientMeta(req);
    if (kind === 'code_sheet') await setupRoutes().setup.guardStaffReveal(req, c);
    let pdf;
    if (store) {
      pdf = (await contractDocuments.generateDocument(c._id, kind, { ...actor, store: true, meta })).buffer;
    } else if (kind === 'code_sheet') {
      pdf = await contractDocuments.renderCodeSheet(c._id, { ...actor, log: false, meta });
      await deps.logContractEvent({
        contract: c,
        type: 'document_generated',
        ...actor,
        message: 'Code sheet generated (not stored)',
        meta: { kind, stored: false, via: 'staff', ...clientMeta(req) },
      });
    } else {
      pdf = await contractDocuments.renderWelcomePacket(c._id, { ...actor, meta });
    }
    sendPdfInline(res, pdf, `${c.number}-${spec.suffix}.pdf`);
  });
}
router.get('/:id/documents/code-sheet.pdf', (req, res, next) => setupRoutes().setup.noCrossSite(req, res, next), previewRoute('code_sheet'));
router.get('/:id/documents/welcome-packet.pdf', previewRoute('welcome_packet'));

// Email the welcome packet now (staff asked: ignores the once-only claim).
// Signed agreements only (awaiting payment or billing): never a draft, a
// voided or a cancelled one.
router.post(
  '/:id/send-welcome-packet',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    assertAlarmCan('send_welcome_packet', c);
    const r = await contractDocuments.sendWelcomePacket(c._id, { actor: 'user', actorName: who(req), force: true, meta: clientMeta(req) });
    if (!r.ok) {
      if (r.skipped === 'not_available') {
        throw contractError('not_available', 'The welcome packet email is not available yet (document templates are not installed)', { status: 503 });
      }
      if (r.error === 'not_found') throw contractError('not_found', 'Contract not found');
      throw emailResultError(r);
    }
    res.json({ sent: true, messageId: r.messageId || '', ...(await deps.detail(c._id)) });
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
    // emailReason: the first failure's reason code (R4-05), for the page's
    // sentence; the warning never names .env variables.
    const failed = (r && Array.isArray(r.results) ? r.results : []).filter((x) => x && x.error);
    const emailReason = failed.length ? sendErrorReason(failed[0].error) : '';
    if (emailReason === 'resend_not_configured') logEmailNotSetUp('pay link not emailed');
    const warning =
      r && r.sent === 0 && failed.length
        ? emailReason === 'resend_not_configured'
          ? `${EMAIL_NOT_SET_UP}. The link was created but not emailed.`
          : `The payment link email failed: ${failed[0].error}`
        : failed.length
          ? `${failed.length} of ${r.results.length} emails failed: ${failed[0].error}`
          : '';
    const urls = ((r && r.urls) || []).map((u) => ({ email: (u && u.email) || '', url: reveal ? (u && u.url) || '' : stripLinkToken(u && u.url) }));
    if (reveal && urls.length) {
      await deps.logContractEvent({
        contract: c,
        type: 'admin_action',
        actor: 'user',
        actorName: who(req),
        message: `Pay link${urls.length === 1 ? '' : 's'} shown to staff for phone support`,
        meta: { revealed: true, count: urls.length },
      });
    }
    res.json({ urls, sent: (r && r.sent) || 0, revealed: reveal, ...(warning ? { warning, emailReason } : {}), ...(await deps.detail(c._id)) });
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
// predates the current codes. This release never stores one, but older
// versions did: such a sheet is opened like the other two code sheets, never
// from another site's link and one from the user's hourly reveal budget.
router.get(
  '/:id/documents/:kind',
  (req, res, next) => setupRoutes().setup.noCrossSite(req, res, next),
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
      await setupRoutes().setup.guardStaffReveal(req, c);
      await codes.auditCodesViewed(c, {
        actor: 'user',
        actorName: who(req),
        via: 'download',
        version: (c.alarm && c.alarm.codesVersion) || 1,
        meta: { documentId: String(doc._id), ...clientMeta(req) },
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
    // inviteWithCopy: the welcome carries the signed PDF and each send that
    // went out is recorded in documents.copies / copySentAt (§7.5).
    const invite = await deps.envelopeSync().inviteWithCopy(c, { actor: 'user', user: who(req), force: true });
    if (!invite.sent && invite.results && invite.results.length && invite.results.every((r) => !r.ok)) {
      if (invite.results.every((r) => r.error === 'resend_not_configured')) {
        logEmailNotSetUp('invite not sent');
        throw contractError('not_configured', `${EMAIL_NOT_SET_UP}. The invite could not be sent.`);
      }
      if (invite.results.every((r) => r.error === 'no_signed_pdf')) {
        throw contractError('not_available', 'The signed agreement could not be loaded, so the welcome email was not sent. Try again in a few minutes.');
      }
      throw contractError('email_failed', `Invite email failed: ${invite.results.map((r) => `${r.email}: ${r.error || 'failed'}`).join('; ')}`);
    }
    res.json({ invite, ...(await deps.detail(c._id)) });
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

// The client's notice by phone or email (§3.3): the day staff enter
// (YYYY-MM-DD, `noticeOn`), never in the future or before the signing.
// Empty → null (the portal request, the recorded cancellation, else today).
function noticeAtOf(value, c) {
  if (value == null || value === '') return null;
  return staffDay(value, { signedAt: c.signedAt, now: deps.now(), field: 'noticeOn', label: 'The day the client gave notice' });
}

// The Cancel dialog's numbers (§3.2): what each refund would pay, the
// statutory windows at the client's notice, the least the server accepts and
// the pre-selected choice. ?initiatedBy=customer (default) | company,
// ?noticeOn=YYYY-MM-DD (a phone or email notice).
router.get(
  '/:id/cancel-preview',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    const q = req.query || {};
    const initiatedBy = q.initiatedBy === 'company' ? 'company' : 'customer';
    const noticeAt = noticeAtOf(typeof q.noticeOn === 'string' ? q.noticeOn : '', c);
    res.json(await deps.billing().cancelPreview(c._id, { initiatedBy, ...(noticeAt ? { noticeAt } : {}) }));
  })
);

// The Cancel dialog (§3.1). A sent agreement is withdrawn: the envelope is
// voided with a fixed reason (the staff reason never goes to DocuSign; it is
// kept on the contract and in its history). A signed one goes through
// billing.cancelContract: when, refunds, legal minimums judged at the
// client's notice (noticeOn for a phone or email notice; 409
// statutory_refund_required / refund_below_agreement), voidArrears (also
// void unpaid invoices for service before the notice), includeOtherPayments
// (also refund one-off charges), the one cancel email.
// `restart` (true or the Start again options) prepares the household's new
// agreement in the same step; the old one then ends now, and the single
// cancel email says a new agreement is on its way when it was sent.
router.post(
  '/:id/cancel',
  handle(async (req, res) => {
    const body = req.body || {};
    if (body.confirm !== 'CANCEL') throw contractError('validation_failed', 'Type CANCEL to confirm', { field: 'confirm' });
    const c = await loadContract(req.params.id);
    assertCan('cancel', c);
    const reason = str(body.reason, 500);
    if (!reason) throw contractError('validation_failed', 'Enter the reason for cancelling (staff only, never sent to the client)', { field: 'reason' });
    const restartOpts = body.restart ? cleanRestartOptions(body.restart === true ? {} : body.restart, c) : null;
    if (restartOpts && c.isCurrent === false) throw contractError('invalid_state', 'This contract has already been replaced');
    const noticeAt = noticeAtOf(body.noticeOn, c);
    const by = who(req);
    const out = { ok: true, voided: false, refund: null, email: null, voidedInvoices: [], warnings: [] };

    if (c.status === 'sent') {
      const setting = await deps.Setting().getSingleton();
      const company = branding.brandFor(setting).companyName;
      await deps.envelopeSync().voidContract(c._id, {
        reason: restartOpts ? 'Replaced by a new agreement' : `${company} withdrew this agreement`,
        user: by,
      });
      await deps.AlarmContract().updateOne({ _id: c._id }, { $set: { canceledBy: by, cancelReason: reason } });
      await deps.logContractEvent({
        contract: c,
        type: 'admin_action',
        actor: 'user',
        actorName: by,
        message: `Agreement withdrawn before it was signed: ${reason}`,
        meta: { kind: 'withdrawn', restart: Boolean(restartOpts) },
      });
      out.voided = true;
    } else {
      if (restartOpts && body.when === 'period_end') {
        throw contractError('validation_failed', 'Starting again ends this agreement now: choose "now"', { field: 'when' });
      }
      const input = restartOpts ? { ...body, when: 'now' } : body;
      const r = await deps.billing().cancelContract(c._id, input, { user: by, sendEmail: !restartOpts, ...(noticeAt ? { noticeAt } : {}) });
      Object.assign(out, { refund: r.refund, email: withEmailReason(r.email), voidedInvoices: r.voidedInvoices || [], warnings: [...(r.warnings || [])] });
    }

    if (restartOpts) {
      try {
        const old = await loadContract(c._id);
        const started = await startAgain(old, restartOpts, req);
        out.restart = { ok: true, ...started.restart, send: started.send };
      } catch (err) {
        const { status, body: eb } = errorResponse(err);
        if (status >= 500) console.error('[contracts] start again after cancel failed', eb.error, err && err.message);
        out.restart = { ok: false, error: eb.error, message: eb.message };
        out.warnings.push(`The agreement was cancelled, but the new one could not be prepared: ${eb.message}`);
      }
      // A signed agreement: the one cancel email, now that we know whether
      // the new agreement went out.
      if (!out.voided) {
        const variant = out.restart.ok && out.restart.send && out.restart.send.ok ? 'restart' : '';
        out.email = withEmailReason(await deps.billing().sendCancelEmail(c._id, { variant, actor: 'user', actorName: by }));
      }
    }
    // A withdrawn agreement: how its signers hear of it (A3), once we know
    // whether a new agreement went to the same household.
    if (out.voided) {
      const r = out.restart || {};
      const replaced = Boolean(restartOpts && restartOpts.sameHousehold !== false && r.ok && r.send && r.send.ok);
      out.withdrawn = await tellWithdrawn(c, { replaced, by });
    }
    res.json({ ...out, ...(await deps.detail(c._id)) });
  })
);

// Send the cancellation email again (§3.4, R1-08): it failed, or the client
// lost it. Once a cancellation is recorded (scheduled or done) or the
// service ended; not while the Cancel dialog still has it to send with the
// refund (finish the cancellation first). Re-sent even when it went out
// before (force). → {email, ...detail}
router.post(
  '/:id/cancel-email',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    const blocked = cancelEmailBlocker(c);
    if (blocked) throw contractError('invalid_state', blocked);
    const by = who(req);
    const email = await deps.billing().sendCancelEmail(c._id, { force: true, variant: c.replacedBy ? 'restart' : '', actor: 'user', actorName: by });
    res.json({ email: withEmailReason(email), ...(await deps.detail(c._id)) });
  })
);

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A day staff enter (YYYY-MM-DD) → Date (pure; exported for tests): never in
 * the future, never before the signing day (a day of slack for time zones).
 * Today → `now` (the exact time); another day → that day at 12:00 UTC.
 * Empty → `now` unless required.
 * @param {*} value
 * @param {{signedAt?: Date|null, now?: Date, field: string, label: string, required?: boolean}} opts
 * @returns {Date}
 * @throws validation_failed (with `field`)
 */
function staffDay(value, { signedAt = null, now = new Date(), field, label, required = false }) {
  if (value == null || value === '') {
    if (required) throw contractError('validation_failed', `Enter ${label.toLowerCase()}`, { field });
    return now;
  }
  const d = metrics.parseDateOnly(value);
  if (!d) throw contractError('validation_failed', `${label} is not a valid date`, { field });
  if (d.getTime() > now.getTime() + DAY_MS) throw contractError('validation_failed', `${label} cannot be in the future`, { field });
  const signed = toDate(signedAt);
  if (signed && d.getTime() < signed.getTime() - DAY_MS) {
    throw contractError('validation_failed', `${label} cannot be before the agreement was signed`, { field });
  }
  return d.toISOString().slice(0, 10) === now.toISOString().slice(0, 10) ? now : d;
}

// When the service of a cancelled agreement ended (pure): Stripe's end, else
// the recorded cancellation, else the client's portal request.
function serviceEndOf(c) {
  const b = (c && c.billing) || {};
  const k = (c && c.cancel) || {};
  const q = (c && c.cancelRequest) || {};
  return toDate(b.endedAt) || toDate(b.canceledAt) || toDate(k.at) || toDate(q.effectiveAt) || toDate(q.requestedAt) || null;
}

// §8.6: staff mark the monitoring live, once, on a signed current agreement.
// startedOn (YYYY-MM-DD, optional, default now) records an earlier start.
// Emails monitoring_started {startedAt}; the plan box, the statutory
// late_start rule and the proof letter read monitoringStartedAt.
// A cancelled agreement whose cancellation staff still have to finish may
// get its real start date too (R1-07: the late-start check of that cancel
// reads it): a day is then required, it cannot be after the service ended,
// and no email goes out (email: null).
// A custom client's own system is connected by the time monitoring starts
// (V-03): when it is not marked connected yet, the same once-only write marks
// it (alarm.installationStatus installed, installedOn = the start day when
// blank) and one `installed` event says so. A lot client is left alone: its
// installation is a separate job whose real date and installer print on its
// documents, so staff record it on the Alarm account card.
// → {email, ...detail}; email.reason when it did not go out (R4-05)
router.post(
  '/:id/monitoring-live',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    assertCan('monitoring_live', c);
    const body = req.body || {};
    const by = who(req);
    const now = deps.now();
    const ended = c.status === 'canceled';
    const startedAt = staffDay(body.startedOn, {
      signedAt: c.signedAt,
      now,
      field: 'startedOn',
      label: 'The start date',
      required: ended,
    });
    const end = ended ? serviceEndOf(c) : null;
    if (end && startedAt.getTime() > end.getTime() + DAY_MS) {
      throw contractError('validation_failed', `The start date cannot be after the service ended (${end.toISOString().slice(0, 10)})`, { field: 'startedOn' });
    }
    const cur = c.alarm || {};
    const connect = clientLabel.isCustomClient(c) && cur.installationStatus !== 'installed';
    const set = { monitoringStartedAt: startedAt, monitoringStartedBy: by };
    let connectedOn = cur.installedOn || null;
    if (connect) {
      set['alarm.installationStatus'] = 'installed';
      if (!connectedOn) {
        // The start day as staff entered it, else that day where the business is.
        const typed = typeof body.startedOn === 'string' ? body.startedOn.trim() : '';
        const dayText = /^\d{4}-\d{2}-\d{2}$/.test(typed) ? typed : dayKeyIn(startedAt, resolveScheduleTimezone(await deps.Setting().getSingleton()));
        connectedOn = metrics.parseDateOnly(dayText);
        set['alarm.installedOn'] = connectedOn;
      }
    }
    const r = await deps.AlarmContract().updateOne({ _id: c._id, monitoringStartedAt: null }, { $set: set });
    if (!r.modifiedCount) throw contractError('invalid_state', 'Monitoring is already marked live for this agreement');
    if (connect) {
      const on = contractDocuments.fmtDateOnly(connectedOn);
      await deps.logContractEvent({
        contract: c,
        type: 'installed',
        actor: 'user',
        actorName: by,
        message: `System connected${on ? ` on ${on}` : ''} (recorded with the monitoring start)`,
        meta: { installedOn: connectedOn, installedBy: cur.installedBy || '', connected: true, via: 'monitoring_live' },
        mirror: true,
      });
    }
    const day = startedAt.toISOString().slice(0, 10);
    await deps.logContractEvent({
      contract: c,
      type: 'monitoring_started',
      actor: 'user',
      actorName: by,
      message: ended ? `Monitoring start recorded after the service ended: live from ${day}` : `Monitoring live since ${day}`,
      meta: { startedAt, ...(ended ? { afterEnd: true } : {}) },
      mirror: true,
    });
    if (ended) return res.json({ email: null, ...(await deps.detail(c._id)) });
    let email;
    try {
      const fresh = await deps.AlarmContract().findById(c._id).lean();
      email = await deps.emails().sendContractEmail({ contract: fresh || c, kind: 'monitoring_started', data: { startedAt }, actor: 'user', actorName: by });
    } catch (err) {
      email = { ok: false, error: err.message };
    }
    res.json({ email: withEmailReason(email || { ok: false, error: 'send_failed' }), ...(await deps.detail(c._id)) });
  })
);

// §7.4: "Copy given to the client?" after an in-person or paper signing.
// {receivedOn: 'YYYY-MM-DD'} (default today; not before the signing date,
// not in the future) → documents.copyReceivedAt. Starts the direct-agreement
// cooling-off period (statutory.js). → detail
router.post(
  '/:id/copy-received',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    assertCan('copy_received', c);
    const body = req.body || {};
    const at = staffDay(body.receivedOn, { signedAt: c.signedAt, now: deps.now(), field: 'receivedOn', label: 'The day the copy was given' });
    const before = (c.documents && c.documents.copyReceivedAt) || null;
    await deps.AlarmContract().updateOne({ _id: c._id }, { $set: { 'documents.copyReceivedAt': at } });
    const day = at.toISOString().slice(0, 10);
    await deps.logContractEvent({
      contract: c,
      type: 'copy_received',
      actor: 'user',
      actorName: who(req),
      message: before ? `Copy of the signed agreement given to the client: date changed to ${day}` : `Copy of the signed agreement given to the client on ${day}`,
      meta: { receivedOn: day, previous: before ? toDate(before).toISOString().slice(0, 10) : '' },
    });
    res.json(await deps.detail(c._id));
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
        invite = await deps.envelopeSync().inviteWithCopy(fresh, {
          actor: 'user',
          user: who(req),
          force: Boolean(fresh.portal && fresh.portal.invitedAt),
        });
      }
    }
    res.json({ invite, ...(await deps.detail(c._id)) });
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
// v3 (clients-portal-design): the error mapping, input cleaners and the
// Start again planner, plus the collaborators the HTTP tests swap
// (contractClientRoutes / contractCancel tests).
module.exports.errorResponse = errorResponse;
module.exports.LOCAL_ERROR_HTTP = LOCAL_ERROR_HTTP;
module.exports.normalizePostalCode = normalizePostalCode;
module.exports.cleanSigningDetails = cleanSigningDetails;
module.exports.cleanOffer = cleanOffer;
module.exports.cleanCreateKey = cleanCreateKey;
module.exports.normalizeStreet = normalizeStreet;
module.exports.isPossibleDuplicate = isPossibleDuplicate;
module.exports.sameSignerEmails = sameSignerEmails;
module.exports.hasCopiedSetup = hasCopiedSetup;
module.exports.DROPPED_SETUP_SET = DROPPED_SETUP_SET;
module.exports.cleanRestartOptions = cleanRestartOptions;
module.exports.restartPlan = restartPlan;
module.exports.staffDay = staffDay;
module.exports.EMPTY_SIGNING_DETAILS = EMPTY_SIGNING_DETAILS;
module.exports.staffAlarmView = staffAlarmView;
module.exports.contactsShownInFull = contactsShownInFull;
module.exports._deps = deps;
// S2 (§7.4, §9): the refresh planner and the countersigner of a send.
module.exports.refreshPlan = refreshPlan;
module.exports.refreshDecision = refreshDecision;
// F4a: page actions, the withdrawn notice, email reasons, embedded returns.
module.exports.cancelEmailBlocker = cancelEmailBlocker;
module.exports.countersignerChangeOpen = countersignerChangeOpen;
module.exports.pageActionsFor = pageActionsFor;
module.exports.cancelEmailTracked = cancelEmailTracked;
module.exports.serviceEndOf = serviceEndOf;
module.exports.withEmailReason = withEmailReason;
module.exports._embeddedSessions = embeddedSessions;
module.exports.staffOf = staffOf;
// §10 Contracts list: the extra facts of each row ("Updated", "Next step").
module.exports.listRowExtras = listRowExtras;
module.exports.withListExtras = withListExtras;
module.exports.READ_ONLY_EVENT_TYPES = READ_ONLY_EVENT_TYPES;
module.exports.LIST_EXTRA_FIELDS = LIST_EXTRA_FIELDS;
