const express = require('express');
const mongoose = require('mongoose');
const env = require('../config/env');
const { contractError, sendError } = require('../services/contracts/errors');
const { requireModule } = require('../middleware/auth');

// Admin API extras for the monitoring product (design §4.7, S3), mounted at
// /api/contracts BEFORE routes/contracts.js so these fixed paths never fall
// into its GET /:id:
//   GET  /analytics?months=12|24&project=…    revenue + analytics payload (§4.8)
//   GET  /clients?…                            Clients dashboard rows (+ summary tiles)
//   GET  /clients.csv?…                        the same rows, same filters, as CSV
//   GET  /payments.csv?from&to&project         payments export
//   GET  /webhooks?provider=&status=&limit=    WebhookEvent log (no payloads)
//   POST /webhooks/:id/retry                   replay one failed / stale event
// Sits behind the requireAuth wall (req.user) and the Alarm Monitoring guards
// that index.js mounts in front of it (docs/users-modules-design.md §2):
// monitoring staff for /clients and /clients.csv; monitoring managers for
// /analytics, /payments.csv and /webhooks* (router.requireManagerPaths, see
// "Access guard" at the end). Errors go through
// services/contracts/errors.sendError like the main contracts router. Every
// query value is validated here; nothing is forwarded to Mongo as-is.
const router = express.Router();

// Models and sibling services are resolved lazily and swappable through
// router._deps, so the HTTP tests (contractAnalytics.test.js) run the real
// handlers against stubs — no database. Production never touches _deps.
const deps = {
  WebhookEvent: () => require('../models/WebhookEvent'),
  analytics: () => require('../services/contracts/analytics'),
  webhookEvents: () => require('../services/contracts/webhookEvents'),
  logContractEvent: (ev) => require('../services/contracts/eventLogger').logContractEvent(ev),
  stripeClient: () => require('../services/contracts/stripeClient'),
  billing: () => require('../services/contracts/billing'),
  envelopeSync: () => require('../services/contracts/envelopeSync'),
};

const who = (req) => (req.user && req.user.username) || '';

// Wrap a handler so every throw becomes a mapped JSON error.
const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (!res.headersSent) sendError(res, err);
    else res.destroy();
  }
};

const WEBHOOK_STATUSES = ['processing', 'processed', 'failed', 'ignored'];
const WEBHOOK_PROVIDERS = ['stripe', 'docusign'];
const WEBHOOK_FIELDS = 'provider eventId type objectId status attempts error receivedAt startedAt processedAt';
const MAX_WEBHOOK_ROWS = 500;

// The log row as the client sees it: bookkeeping only, never a payload.
function publicWebhookRow(w) {
  return {
    _id: w._id,
    provider: w.provider,
    eventId: w.eventId,
    type: w.type || '',
    objectId: w.objectId || '',
    status: w.status,
    attempts: w.attempts || 0,
    lastError: w.error || '',
    createdAt: w.receivedAt || null,
    startedAt: w.startedAt || null,
    processedAt: w.processedAt || null,
    updatedAt: w.processedAt || w.startedAt || w.receivedAt || null,
    retryable: ['failed', 'processing'].includes(w.status),
  };
}

// One of the allowed strings, or '' when absent (pure). A single string only:
// arrays (repeated keys), objects and numbers are refused rather than coerced.
function oneOf(value, allowed, field) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw contractError('validation_failed', `${field} must be one of ${allowed.join(', ')}`, { field });
  }
  return value;
}

/**
 * A whole-number query value in [min, max] (pure). Absent / blank → dflt.
 * Only a single decimal string counts: arrays (repeated keys), objects and
 * anything non-numeric are refused, so Number(['12']) can never slip through.
 * @throws validation_failed
 */
function intParam(value, { min, max, field, dflt }) {
  if (value == null || value === '') return dflt;
  const n = typeof value === 'string' && /^\s*\d+\s*$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(n) || n < min || n > max) {
    throw contractError('validation_failed', `${field} must be a whole number between ${min} and ${max}`, { field });
  }
  return n;
}

// ---------------------------------------------------------------------------
// Analytics
// ---------------------------------------------------------------------------

router.get(
  '/analytics',
  handle(async (req, res) => {
    const analytics = deps.analytics();
    const months = intParam(req.query.months, { min: analytics.MIN_MONTHS, max: analytics.MAX_MONTHS, field: 'months', dflt: analytics.DEFAULT_MONTHS });
    const projectIds = analytics.validProjectIds(req.query.project || req.query.projects);
    res.set('Cache-Control', 'private, no-store');
    res.json(await analytics.analytics({ projectIds, months }));
  })
);

// ---------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------

// The validated Clients query (shared by the JSON list and its CSV).
// String-only inputs; arrays from repeated keys are fine for status/project.
function clientsQuery(req) {
  const q = req.query || {};
  for (const k of ['q', 'installation', 'account', 'docs', 'sort', 'page', 'limit', 'due', 'reminders', 'needsAttention', 'missed', 'current', 'clientType']) {
    if (q[k] != null && typeof q[k] !== 'string') throw contractError('validation_failed', `${k} must be a single value`, { field: k });
  }
  if (q.q && q.q.length > 200) throw contractError('validation_failed', 'Search text is too long', { field: 'q' });
  return q;
}

router.get(
  '/clients',
  handle(async (req, res) => {
    const q = clientsQuery(req);
    res.set('Cache-Control', 'private, no-store');
    res.json(await deps.analytics().clientsRows(q));
  })
);

// UTF-8 byte-order mark: Excel then opens the CSVs as UTF-8 (accents in names).
const BOM = '\uFEFF';

// Same filters as GET /clients, every page, as a spreadsheet (the contracts
// export at routes/contracts.js /export.csv has none of the alarm columns).
// Rows come from analytics.toClientRow: bookkeeping only, never a code value.
router.get(
  '/clients.csv',
  handle(async (req, res) => {
    const q = clientsQuery(req);
    const csv = await deps.analytics().clientsCsv(q);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="monitoring-clients-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(`${BOM}${csv}`);
  })
);

// ---------------------------------------------------------------------------
// Payments CSV
// ---------------------------------------------------------------------------

router.get(
  '/payments.csv',
  handle(async (req, res) => {
    const q = req.query || {};
    for (const k of ['from', 'to']) {
      if (q[k] != null && typeof q[k] !== 'string') throw contractError('validation_failed', `${k} must be a date`, { field: k });
    }
    const csv = await deps.analytics().paymentsCsv({ from: q.from, to: q.to, project: q.project || q.projects });
    const stamp = new Date().toISOString().slice(0, 10);
    const range = [q.from, q.to].filter(Boolean).map((d) => String(d).slice(0, 10).replace(/[^0-9-]/g, '')).join('_to_');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="monitoring-payments-${range || stamp}.csv"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(`${BOM}${csv}`);
  })
);

// ---------------------------------------------------------------------------
// Webhook log + retry
// ---------------------------------------------------------------------------

router.get(
  '/webhooks',
  handle(async (req, res) => {
    const q = req.query || {};
    const status = oneOf(q.status, WEBHOOK_STATUSES, 'status');
    const provider = oneOf(q.provider, WEBHOOK_PROVIDERS, 'provider');
    const limit = intParam(q.limit, { min: 1, max: MAX_WEBHOOK_ROWS, field: 'limit', dflt: 100 });
    const filter = {};
    if (status) filter.status = status;
    if (provider) filter.provider = provider;
    const WebhookEvent = deps.WebhookEvent();
    const [rows, countRows] = await Promise.all([
      WebhookEvent.find(filter).select(WEBHOOK_FIELDS).sort({ receivedAt: -1 }).limit(limit).lean(),
      WebhookEvent.aggregate([{ $group: { _id: { provider: '$provider', status: '$status' }, n: { $sum: 1 } } }]),
    ]);
    const counts = { total: 0 };
    for (const s of WEBHOOK_STATUSES) counts[s] = 0;
    const byProvider = {};
    for (const r of countRows) {
      const p = r._id.provider || 'unknown';
      const s = r._id.status || 'unknown';
      counts.total += r.n;
      if (counts[s] != null) counts[s] += r.n;
      byProvider[p] = byProvider[p] || { total: 0 };
      byProvider[p].total += r.n;
      byProvider[p][s] = (byProvider[p][s] || 0) + r.n;
    }
    res.set('Cache-Control', 'private, no-store');
    res.json({
      items: rows.map(publicWebhookRow),
      counts,
      byProvider,
      providers: { stripe: { configured: Boolean(env.stripe.configured) }, docusign: { configured: Boolean(env.docusign.configured) } },
    });
  })
);

// Replay one event with the same claim semantics as a live delivery. Stripe
// events are re-fetched from Stripe (the row holds no payload); DocuSign rows
// re-sync their envelope. 'processed' / 'ignored' rows are final.
router.post(
  '/webhooks/:id/retry',
  handle(async (req, res) => {
    const id = String(req.params.id || '');
    if (!mongoose.isValidObjectId(id)) throw contractError('not_found', 'Webhook event not found');
    const WebhookEvent = deps.WebhookEvent();
    const webhookEvents = deps.webhookEvents();
    const row = await WebhookEvent.findById(id).select(WEBHOOK_FIELDS).lean();
    if (!row) throw contractError('not_found', 'Webhook event not found');
    if (row.status === 'processed' || row.status === 'ignored') {
      throw contractError('invalid_state', `This event was already ${row.status}; nothing to retry`);
    }
    if (row.attempts >= webhookEvents.MAX_ATTEMPTS) {
      throw contractError('invalid_state', `This event has already been attempted ${row.attempts} times; investigate before retrying`);
    }
    let handler;
    if (row.provider === 'stripe') {
      const s = deps.stripeClient().requireStripe(); // not_configured when blank
      handler = async () => {
        const event = await s.events.retrieve(row.eventId);
        return deps.billing().applyStripeEvent(event);
      };
    } else if (row.provider === 'docusign') {
      if (!env.docusign.configured) throw contractError('not_configured', 'DocuSign is not configured');
      if (!row.objectId) throw contractError('invalid_state', 'This event has no envelope id to re-sync');
      handler = () => deps.envelopeSync().applyEnvelopeStatus(row.objectId, { actor: 'user', actorName: who(req) });
    } else {
      throw contractError('invalid_state', `Unknown webhook provider "${row.provider}"`);
    }
    const r = await webhookEvents.retryWebhookEvent(row, handler);
    const fresh = await WebhookEvent.findById(id).select(WEBHOOK_FIELDS).lean();
    if (r.status === 200 && r.body && r.body.contractId) {
      await deps.logContractEvent({
        contract: r.body.contractId,
        type: 'admin_action',
        actor: 'user',
        actorName: who(req),
        message: `${row.provider} webhook ${row.type || row.eventId} replayed by staff`,
        meta: { provider: row.provider, eventId: row.eventId, type: row.type || '' },
      });
    }
    res.status(r.status === 409 ? 409 : 200).json({
      ok: r.status === 200 && !(r.body && r.body.error),
      result: r.body || {},
      row: fresh ? publicWebhookRow(fresh) : publicWebhookRow(row),
    });
  })
);

// ---------------------------------------------------------------------------
// Access guard (docs/users-modules-design.md §2)
// ---------------------------------------------------------------------------
//
// Revenue analytics, the payments export and the webhook log (with its
// retries) are a monitoring manager's; /clients and /clients.csv are staff
// work. index.js mounts this guard on the SAME `/api/contracts` path as the
// routers that answer there (app.use('/api/contracts', monitoringStaff,
// router.requireManagerPaths)), so it sees exactly the path they match.
// Never guard these paths with an exact-path layer of their own
// (app.get('/api/contracts/analytics', …)): Express's prefix mount swallows
// one extra slash, so /api/contracts//analytics reached this router as
// /analytics while such a guard never matched it. The check is therefore as
// wide as any spelling a router could match: the first non-empty path
// segment, percent-decoded and lowercased (trailing, doubled or encoded
// slashes and upper case included), for every method. The router itself
// stays mountable on its own (contractAnalytics.test.js mounts it bare).

const MANAGER_SEGMENTS = new Set(['analytics', 'payments.csv', 'webhooks']);

/** Does this path (relative to /api/contracts) need a monitoring manager? Pure. */
function isManagerPath(path) {
  let p = String(path || '');
  try {
    p = decodeURIComponent(p);
  } catch {
    // A malformed escape: judge the raw path (no router decodes it either).
  }
  const first = p.toLowerCase().split('/').find((s) => s && s !== '.') || '';
  return MANAGER_SEGMENTS.has(first);
}

const requireMonitoringManager = requireModule('monitoring', 'manager');

// Manager paths need a monitoring manager; everything else passes through to
// the next guard / router.
function requireManagerPaths(req, res, next) {
  if (!isManagerPath(req.path)) return next();
  return requireMonitoringManager(req, res, next);
}

router.requireManagerPaths = requireManagerPaths;
router.helpers = { publicWebhookRow, oneOf, intParam, isManagerPath, WEBHOOK_STATUSES, WEBHOOK_PROVIDERS, MAX_WEBHOOK_ROWS };
router._deps = deps;

module.exports = router;
