const express = require('express');
const MessageLog = require('../models/MessageLog');
const LotEvent = require('../models/LotEvent');
const { can } = require('../services/access');
const { redactTokens } = require('../services/contracts/emails');

const router = express.Router();

const ACTOR_LABELS = {
  user: 'User',
  sender_worker: 'Sender',
  completion_worker: 'Auto-complete',
  calendly_sync: 'Calendly',
  calendly_map: 'Calendly mapping',
  aria_call: 'Aria',
  docusign: 'DocuSign',
  stripe: 'Stripe',
  contracts: 'Monitoring contracts',
  system: 'System',
};

// Unified activity feed: MessageLog (email / SMS / calendly / call) merged with
// LotEvent (status changes, lot closings, contract milestones), newest first,
// paginated. Genius Appointments staff only (index.js); users without Alarm
// Monitoring access get none of its traces (docs/users-modules-design.md §2):
// no contract milestones (LotEvent type 'contract', mirrored onto the lot by
// services/contracts/eventLogger) and no contract emails (MessageLog
// sendGroup 'contract:<id>:<kind>', services/contracts/emails) — left out in
// the queries, so totals and pages count only what the user can see.
//
// Pagination across two collections without loading everything: the top
// page*pageSize of the merged set is guaranteed to be within the top
// page*pageSize of EACH source, so we fetch that many from each, merge, and
// slice. Fine at this scale; deep pages just fetch a bit more.
router.get('/', async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const pageSize = Math.min(200, Math.max(5, Number(req.query.pageSize) || 25));
  const { project, kind, q, status, type, direction } = req.query;

  const msgFilter = {};
  const evFilter = {};
  if (!can(req.user, 'monitoring')) {
    msgFilter.sendGroup = { $not: /^contract:/ };
    evFilter.type = { $ne: 'contract' };
  }
  if (project) {
    msgFilter.project = project;
    evFilter.project = project;
  }
  if (q) {
    const r = new RegExp(String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    msgFilter.$or = [{ to: r }, { subject: r }, { body: r }, { error: r }];
    evFilter.message = r;
  }

  // status=failed (etc.) narrows to messages only — status changes have no
  // delivery status to filter on.
  if (status) msgFilter.status = status;
  // type=email|sms|call|calendly and direction=in|out likewise narrow to
  // messages only.
  if (type) msgFilter.type = type;
  if (direction) msgFilter.direction = direction;
  const messagesOnly = Boolean(status || type || direction);
  const wantMessages = !kind || kind === 'all' || kind === 'messages';
  const wantEvents = !messagesOnly && (!kind || kind === 'all' || kind === 'events');
  const limitN = page * pageSize;

  const [msgs, events, msgCount, evCount] = await Promise.all([
    wantMessages
      ? MessageLog.find(msgFilter)
          .populate('project', 'name')
          .populate('lot', 'lotNumber address')
          .sort({ createdAt: -1 })
          .limit(limitN)
          .lean()
      : [],
    wantEvents
      ? LotEvent.find(evFilter)
          .populate('project', 'name')
          .populate('lot', 'lotNumber')
          .sort({ createdAt: -1 })
          .limit(limitN)
          .lean()
      : [],
    wantMessages ? MessageLog.countDocuments(msgFilter) : 0,
    wantEvents ? LotEvent.countDocuments(evFilter) : 0,
  ]);

  const isContractMsg = (m) => /^contract:/.test(String(m.sendGroup || ''));
  const normMsg = (m) => ({
    _id: `m-${m._id}`,
    kind: 'message',
    createdAt: m.createdAt,
    type: m.type,
    direction: m.direction,
    project: m.project,
    lot: m.lot,
    to: m.to,
    // A contract email stored before every token form was redacted at send
    // (a template with {{links.sign}} kept "#t&#x3D;<token>") is scrubbed on
    // the way out too.
    subject: isContractMsg(m) ? redactTokens(m.subject) : m.subject,
    body: isContractMsg(m) ? redactTokens(m.body) : m.body,
    status: m.status,
    error: m.error,
    buyerIndex: m.buyerIndex,
    recipients: Array.isArray(m.recipients) ? m.recipients : [],
    sendGroup: m.sendGroup || '',
    providerId: m.providerId,
    scheduledFor: m.scheduledFor,
    sentAt: m.sentAt,
    isReminder: m.isReminder,
    reminderIndex: m.reminderIndex,
  });
  const normEv = (e) => ({
    _id: `e-${e._id}`,
    kind: 'event',
    createdAt: e.createdAt,
    // status_change | closing | contract (older rows predate the field's enum
    // growing and are all status changes).
    type: e.type || 'status_change',
    project: e.project,
    lot: e.lot,
    fromStatus: e.fromStatus,
    toStatus: e.toStatus,
    actor: e.actor,
    actorLabel: ACTOR_LABELS[e.actor] || e.actor,
    message: e.message,
  });

  const merged = [...msgs.map(normMsg), ...events.map(normEv)].sort(
    (a, b) => new Date(b.createdAt) - new Date(a.createdAt)
  );
  const total = msgCount + evCount;
  const start = (page - 1) * pageSize;
  const items = merged.slice(start, start + pageSize);

  res.json({ items, total, page, pageSize, pages: Math.max(1, Math.ceil(total / pageSize)) });
});

module.exports = router;
