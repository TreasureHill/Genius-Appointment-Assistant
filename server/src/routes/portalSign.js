const express = require('express');
const rateLimit = require('express-rate-limit');
const env = require('../config/env');
const AlarmContract = require('../models/AlarmContract');
const ContractDocument = require('../models/ContractDocument');
const ContractEvent = require('../models/ContractEvent');
const Setting = require('../models/Setting');
const signers = require('../services/contracts/signers');
const envelopeSync = require('../services/contracts/envelopeSync');
const docusign = require('../services/contracts/docusign');
const templates = require('../services/contracts/templates');
const clientLabel = require('../services/contracts/clientLabel');
const contractDocuments = require('../services/contracts/contractDocuments');
const eventLogger = require('../services/contracts/eventLogger');
const { httpErrorFor, contractError } = require('../services/contracts/errors');
const { resolveBrand } = require('../services/contracts/templateDefaults');

// Signing pages of an app-delivered agreement (docs/clients-portal-design.md
// §7.2), mounted by index.js at /api/portal/sign, BEFORE /api/portal and
// outside the staff auth wall: a signer arrives from the sign_request email
// with a token in the URL fragment (${APP_URL}/portal/sign#t=<token>) and no
// portal session. The page keeps the token in sessionStorage and sends it in
// the JSON body of every call below — never in a URL, so it stays out of
// server and proxy logs.
//
// The token (signers.issueSignToken: aud 'sign', claims cid, rid, eid, v,
// 45 days) names one signer of one envelope; envelopeSync.signLinkState says
// what it may do now. Every endpoint is POST {token, ...}:
//   /review      the review step's data (plans, price + HST = total, start,
//                how to cancel, whose turn it is, the PDF's sha256)
//   /document    the exact unsigned PDF of this envelope (attachment)
//   /view        → {url} of the DocuSign signing ceremony (single use, open
//                it top-level: the app sends X-Frame-Options DENY); records
//                the review (envelope.reviews) and logs sign_link_opened
//   /return      after the ceremony: {state: 'signed' | 'waiting_for_others'
//                | 'declined' | 'not_finished' | 'not_available' |
//                'signed_pending'}; at most 3 DocuSign checks per return
//   /correction  "Something is wrong": a portal request + staff alert
//   /decline     voids the envelope ("Declined by the client")
// Errors: {error, message} with invalid_token 400, link_expired 410,
// link_replaced / agreement_changed / already_signed / not_available /
// waiting (+ waitingFor) 409, rate_limited 429, not_configured 503.
//
// What a signer never sees: other signers' emails or phone numbers, DocuSign
// ids, staff notes, history.
const router = express.Router();

const MS_MIN = 60 * 1000;
const WINDOW_MS = 15 * MS_MIN;
// "At most 3 DocuSign checks per return (+0, +10, +30 s)" (§7.2, §7.6).
const RETURN_CHECKS = 3;
const RETURN_SCHEDULE_S = Object.freeze([0, 10, 30]);
const RETURN_WINDOW_MS = 10 * MS_MIN;
const RETURN_MIN_GAP_MS = 5 * 1000;
const MAX_CORRECTIONS_PER_DAY = 5;
const MESSAGE_MAX = 1000;
const SIGNED = new Set(['signed', 'completed']);

// Swapped by tests (no database, no DocuSign, no email).
const deps = {
  now: () => new Date(),
  docusignConfigured: () => Boolean(env.docusign.configured),
  loadContract: (id) => AlarmContract.findById(id).lean(),
  unsignedMeta: (c) =>
    ContractDocument.findOne({ contract: c._id, envelopeId: String(c.envelope.id), kind: 'agreement_unsigned' }).select('-data').lean(),
  loadUnsigned: (c) => ContractDocument.findOne({ contract: c._id, envelopeId: String(c.envelope.id), kind: 'agreement_unsigned' }).lean(),
  getSetting: () => Setting.getSingleton(),
  createRecipientView: (envelopeId, a) => docusign.createRecipientView(envelopeId, a),
  applyEnvelopeStatus: (envelopeId, opts) => envelopeSync.applyEnvelopeStatus(envelopeId, opts),
  recordReview: (c, index, opts) => envelopeSync.recordReview(c, index, opts),
  requestCorrection: (c, index, opts) => envelopeSync.requestCorrection(c, index, opts),
  declineBySigner: (contractId, opts) => envelopeSync.declineBySigner(contractId, opts),
  logContractEvent: (ev) => eventLogger.logContractEvent(ev),
  countRecentCorrections: (c, since) =>
    ContractEvent.countDocuments({
      contract: c._id,
      type: 'portal_request',
      'meta.requestType': 'agreement_correction',
      createdAt: { $gte: since },
    }),
};

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

// This router's own answers. not_available is a 409 here (the agreement is
// past signing), not the module-missing 503 of services/contracts/errors.
const SIGN_ERRORS = Object.freeze({
  invalid_token: [400, 'This signing link is not valid. Use the link in the most recent email we sent you.'],
  link_expired: [410, 'This signing link has expired. Contact us and we will send you a new one.'],
  link_replaced: [409, 'We sent you a newer signing link. Use the link in the most recent email we sent you.'],
  agreement_changed: [409, 'This agreement was replaced by a new one. Use the link in the most recent email we sent you.'],
  already_signed: [409, 'You have already signed this agreement.'],
  not_available: [409, 'This agreement can no longer be signed online.'],
  waiting: [409, 'It is not your turn to sign yet. We will email you when it is.'],
});

function signError(code, extra = {}) {
  const [, message] = SIGN_ERRORS[code] || SIGN_ERRORS.not_available;
  return contractError(code, extra.message || message, extra);
}

// "Jane signs first — we'll email you when it's your turn."
function waitingError(waitingFor) {
  const who = String(waitingFor || '').trim();
  return signError('waiting', {
    waitingFor: who,
    message: who ? `${who} signs first — we'll email you when it's your turn.` : SIGN_ERRORS.waiting[1],
  });
}

// Signers get our wording, never an upstream one (a DocuSign error text, a
// raw Mongo error); the full text still reaches the server log.
function sendSignError(res, err) {
  const code = err && err.code;
  if (code && SIGN_ERRORS[code]) {
    const body = { error: code, message: err.message || SIGN_ERRORS[code][1] };
    if (err.waitingFor !== undefined) body.waitingFor = err.waitingFor;
    return res.status(SIGN_ERRORS[code][0]).json(body);
  }
  if (code === 'rate_limited') return res.status(429).json({ error: 'rate_limited', message: err.message });
  const { status, body } = httpErrorFor(err);
  if (status >= 500) {
    console.error('[portal-sign]', body.error, err && err.message);
    if (body.error !== 'not_configured') {
      body.message = 'Something went wrong on our side. Please try again in a few minutes.';
    }
  }
  return res.status(status).json(body);
}

// ---------------------------------------------------------------------------
// Guards + rate limits
// ---------------------------------------------------------------------------

// Same login-CSRF guard as routes/portal.js: our page only sends JSON.
router.use((req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.headers['content-type'] && !req.is('application/json')) {
    return res.status(415).json({ error: 'unsupported_media_type', message: 'Send the request as JSON.' });
  }
  return next();
});

const tooMany = (req, res) => res.status(429).json({ error: 'rate_limited', message: 'Too many attempts. Please wait a few minutes and try again.' });

// Per client IP (trust proxy 1 → the real client behind Caddy).
const ipLimiter = (max) => rateLimit({ windowMs: WINDOW_MS, max, standardHeaders: true, legacyHeaders: false, handler: tooMany });

const reviewLimits = [ipLimiter(60)];
const documentLimits = [ipLimiter(30)];
const viewLimits = [ipLimiter(20)];
const returnLimits = [ipLimiter(60)];
const correctionLimits = [ipLimiter(10)];
const declineLimits = [ipLimiter(10)];

// ---------------------------------------------------------------------------
// Pure helpers (exported as router.helpers for tests)
// ---------------------------------------------------------------------------

/**
 * The review step's data for one signer (pure). Built field by field: other
 * signers appear by first name only.
 * @param {object} c contract (lean)
 * @param {number} index purchaser index
 * @param {{setting?: object, document?: object|null}} [opts]
 * @returns {object}
 */
function reviewData(c, index, { setting = null, document = null } = {}) {
  const p = c.purchasers[index];
  const ctx = templates.buildContext({ contract: c, setting: setting || {} });
  const rows = (ctx.plan && ctx.plan.rows) || [];
  const turn = envelopeSync.currentTurn(c);
  const brand = ctx.brand || {};
  return {
    contract: { number: c.number || '', property: clientLabel.propertyLabel(c) },
    signer: { name: p.name || '', firstName: String(p.name || '').trim().split(/\s+/)[0] || '', recipientId: String(p.recipientId) },
    plans: rows.map((r) => ({
      key: r.key,
      label: r.label,
      desc: r.desc,
      unit: r.unit,
      tax: r.tax,
      total: r.total,
      taxLabel: r.taxLabel,
      taxRate: r.taxRate,
      line: r.line,
    })),
    // The radio group belongs to the first signer (recipient 1); a one-plan
    // agreement has no choice to make.
    choosesPlan: rows.length > 1 && String(p.recipientId) === '1',
    start: (ctx.monitoring && ctx.monitoring.startText) || '',
    cancel: { policy: (ctx.cancel && ctx.cancel.policy) || '', text: (ctx.cancel && ctx.cancel.policyText) || '' },
    company: { name: brand.companyName || '', email: brand.email || '', phone: brand.phone || '' },
    turn: { yours: turn.indexes.includes(index), waitingFor: envelopeSync.waitingFor(c, index) },
    signed: SIGNED.has(p.signStatus),
    document: document
      ? { available: true, sha256: document.sha256 || '', size: Number(document.size) || 0, filename: `${c.number || 'agreement'}-agreement.pdf` }
      : { available: false, sha256: '', size: 0, filename: '' },
  };
}

/**
 * Where this signer stands after the ceremony, from the mirror (pure); null
 * while their signature is not known yet.
 * @param {object} c contract (lean)
 * @param {number} index purchaser index
 * @param {string} [companyName] who countersigns, for "waiting for"
 * @returns {{state: string, waitingFor?: string}|null}
 */
function returnState(c, index, companyName = '') {
  const e = (c && c.envelope) || {};
  const p = (c && c.purchasers && c.purchasers[index]) || {};
  if (e.status === 'completed') return { state: 'signed' };
  if (SIGNED.has(p.signStatus)) {
    const turn = envelopeSync.currentTurn(c);
    let waitingFor = '';
    if (turn.indexes.length) {
      const next = c.purchasers[turn.indexes[0]] || {};
      waitingFor = String(next.name || '').trim().split(/\s+/)[0] || '';
    } else if (turn.company) {
      waitingFor = companyName || '';
    }
    return { state: 'waiting_for_others', waitingFor };
  }
  if (e.status === 'declined' || p.signStatus === 'declined') return { state: 'declined' };
  if (e.status === 'voided') return { state: 'not_available' };
  return null;
}

// In-memory budget of DocuSign checks per return (one process serves the
// app). Key: `${envelopeId}:${recipientId}`.
const returnChecks = new Map();

/**
 * Take one DocuSign check for a return, if the budget allows: at most
 * RETURN_CHECKS within RETURN_WINDOW_MS, at least RETURN_MIN_GAP_MS apart.
 * retryAfter (seconds) follows the +0, +10, +30 s schedule.
 * @param {string} key
 * @param {Date} now
 * @returns {{ok: boolean, checksLeft: number, retryAfter?: number}}
 */
function takeReturnCheck(key, now) {
  const t = now.getTime();
  if (returnChecks.size > 500) {
    for (const [k, v] of returnChecks) if (t - v.first > RETURN_WINDOW_MS) returnChecks.delete(k);
  }
  let cur = returnChecks.get(key);
  if (!cur || t - cur.first > RETURN_WINDOW_MS) {
    cur = { count: 0, first: t, last: 0 };
    returnChecks.set(key, cur);
  }
  const nextAfter = () => {
    if (cur.count >= RETURN_CHECKS) return undefined;
    const due = cur.first + RETURN_SCHEDULE_S[cur.count] * 1000;
    return Math.max(Math.ceil((due - t) / 1000), Math.ceil((cur.last + RETURN_MIN_GAP_MS - t) / 1000), 1);
  };
  if (cur.count >= RETURN_CHECKS) return { ok: false, checksLeft: 0 };
  if (cur.last && t - cur.last < RETURN_MIN_GAP_MS) return { ok: false, checksLeft: RETURN_CHECKS - cur.count, retryAfter: nextAfter() };
  cur.count += 1;
  cur.last = t;
  const left = RETURN_CHECKS - cur.count;
  const out = { ok: true, checksLeft: left };
  if (left > 0) out.retryAfter = nextAfter();
  return out;
}

// ---------------------------------------------------------------------------
// The signing link
// ---------------------------------------------------------------------------

/**
 * Token → contract → what the link may do (envelopeSync.signLinkState).
 * Throws invalid_token / link_expired / not_available (no such contract).
 */
async function openLink(req) {
  const token = req.body && typeof req.body.token === 'string' ? req.body.token.trim() : '';
  if (!token) throw signError('invalid_token');
  const v = signers.verifySignToken(token, { now: deps.now() });
  if (!v.ok) throw signError(v.reason === 'expired' ? 'link_expired' : 'invalid_token');
  let c = null;
  try {
    c = await deps.loadContract(v.claims.cid);
  } catch (err) {
    if (err && err.name === 'CastError') throw signError('invalid_token');
    throw err;
  }
  if (!c) throw signError('not_available');
  return { c, claims: v.claims, state: envelopeSync.signLinkState(c, v.claims) };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

router.post('/review', reviewLimits, async (req, res) => {
  try {
    const { c, state } = await openLink(req);
    if (!state.ok) throw signError(state.error);
    const [setting, document] = await Promise.all([
      deps.getSetting().catch(() => null),
      deps.unsignedMeta(c).catch(() => null),
    ]);
    return res.json(reviewData(c, state.index, { setting, document }));
  } catch (err) {
    return sendSignError(res, err);
  }
});

router.post('/document', documentLimits, async (req, res) => {
  try {
    const { c, state } = await openLink(req);
    // The unsigned PDF stays downloadable once this signer has signed.
    if (!state.ok && state.error !== 'already_signed') throw signError(state.error);
    const doc = await deps.loadUnsigned(c);
    const buf = doc && doc.data ? contractDocuments.openDocumentData(doc) : null;
    if (!buf || !buf.length) throw contractError('not_found', 'The agreement document is not available yet');
    const filename = `${c.number || 'agreement'}-agreement.pdf`.replace(/[^A-Za-z0-9._-]/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', buf.length);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.end(buf);
  } catch (err) {
    return sendSignError(res, err);
  }
});

router.post('/view', viewLimits, async (req, res) => {
  try {
    const { c, state } = await openLink(req);
    if (!state.ok) throw signError(state.error);
    const index = state.index;
    const p = state.purchaser;
    if (!envelopeSync.currentTurn(c).indexes.includes(index)) throw waitingError(envelopeSync.waitingFor(c, index));
    if (!p.clientUserId) throw signError('not_available');
    if (!deps.docusignConfigured()) throw contractError('not_configured', 'Signing is not available right now. Please try again later.');
    // The review step they just passed, and which exact PDF it showed.
    try {
      const meta = await deps.unsignedMeta(c);
      await deps.recordReview(c, index, { pdfSha256: (meta && meta.sha256) || '' });
    } catch (err) {
      console.warn('[portal-sign] review not recorded', String(c._id), err.message);
    }
    let view;
    try {
      view = await deps.createRecipientView(c.envelope.id, {
        recipientId: p.recipientId,
        name: p.name || p.email,
        email: p.email,
        clientUserId: p.clientUserId,
        returnUrl: envelopeSync.signReturnUrl(c._id, p.recipientId),
        // We identified them by the personal link we emailed them.
        authenticationMethod: 'email',
      });
    } catch (err) {
      // DocuSign's RECIPIENT_NOT_IN_SEQUENCE: our mirror is behind.
      if (err && err.code === 'not_your_turn') throw waitingError(envelopeSync.waitingFor(c, index));
      throw err;
    }
    await deps.logContractEvent({
      contract: c,
      type: 'sign_link_opened',
      actor: 'homeowner',
      actorName: p.email || '',
      message: `${p.name || p.email} opened the agreement to sign`,
      meta: { recipientId: String(p.recipientId), envelopeId: String(c.envelope.id) },
    });
    return res.json({ url: view.url });
  } catch (err) {
    return sendSignError(res, err);
  }
});

router.post('/return', returnLimits, async (req, res) => {
  try {
    const { c, claims, state } = await openLink(req);
    // A newer link or a finished envelope still has an answer for the page
    // that comes back from DocuSign; another agreement has none.
    if (!state.ok && !['already_signed', 'not_available', 'link_replaced'].includes(state.error)) throw signError(state.error);
    const index = state.index;
    if (index == null || index < 0) throw signError('not_available');
    const p = c.purchasers[index];
    const event = String((req.body && req.body.event) || '').toLowerCase();
    // "Waiting for" names the company only when it is the company's turn
    // (the countersignature of a direct agreement).
    const answerFor = async (x) => {
      const a = returnState(x, index);
      if (a && a.state === 'waiting_for_others' && !a.waitingFor && envelopeSync.currentTurn(x).company) {
        try {
          a.waitingFor = resolveBrand(await deps.getSetting()).companyName || '';
        } catch {
          /* no name: the page says "the others" */
        }
      }
      return a;
    };

    let answer = await answerFor(c);
    if (answer) return res.json(answer);
    if (event !== 'signing_complete' && event !== 'decline') return res.json({ state: 'not_finished' });

    // Signed (or declined) in DocuSign, not in our mirror yet: ask DocuSign,
    // within the per-return budget.
    const take = takeReturnCheck(`${claims.eid}:${claims.rid}`, deps.now());
    if (take.ok && deps.docusignConfigured()) {
      try {
        await deps.applyEnvelopeStatus(c.envelope.id, { actor: 'homeowner', actorName: p.email || '' });
      } catch (err) {
        console.warn('[portal-sign] status check after signing failed', String(c._id), err.code || '', err.message);
      }
      const fresh = await deps.loadContract(c._id);
      answer = fresh ? await answerFor(fresh) : null;
      if (answer) return res.json(answer);
    }
    if (event === 'decline') return res.json({ state: 'not_finished' });
    const out = { state: 'signed_pending', checksLeft: take.checksLeft };
    if (take.retryAfter) out.retryAfter = take.retryAfter;
    return res.json(out);
  } catch (err) {
    return sendSignError(res, err);
  }
});

router.post('/correction', correctionLimits, async (req, res) => {
  try {
    const { c, state } = await openLink(req);
    if (!state.ok) throw signError(state.error);
    const message = req.body && typeof req.body.message === 'string' ? req.body.message : '';
    if (!message.trim()) throw contractError('validation_failed', 'Tell us what is wrong', { field: 'message' });
    if (message.length > MESSAGE_MAX * 4) throw contractError('validation_failed', `Keep it under ${MESSAGE_MAX} characters`, { field: 'message' });
    const since = new Date(deps.now().getTime() - 24 * 60 * MS_MIN);
    if ((await deps.countRecentCorrections(c, since)) >= MAX_CORRECTIONS_PER_DAY) {
      throw contractError('rate_limited', 'We already have several messages from you today. We will be in touch soon.');
    }
    await deps.requestCorrection(c, state.index, { message });
    return res.json({ ok: true });
  } catch (err) {
    return sendSignError(res, err);
  }
});

router.post('/decline', declineLimits, async (req, res) => {
  try {
    const { c, state } = await openLink(req);
    if (!state.ok) throw signError(state.error);
    if (!deps.docusignConfigured()) throw contractError('not_configured', 'Signing is not available right now. Please try again later.');
    const reason = req.body && typeof req.body.reason === 'string' ? req.body.reason : '';
    await deps.declineBySigner(c._id, { recipientId: state.purchaser.recipientId, reason });
    return res.json({ state: 'declined' });
  } catch (err) {
    return sendSignError(res, err);
  }
});

router._deps = deps;
router.helpers = {
  reviewData,
  returnState,
  takeReturnCheck,
  resetReturnChecks: () => returnChecks.clear(),
  SIGN_ERRORS,
  RETURN_CHECKS,
  MAX_CORRECTIONS_PER_DAY,
};

module.exports = router;
