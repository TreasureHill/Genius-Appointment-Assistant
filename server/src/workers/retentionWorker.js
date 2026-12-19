const cron = require('node-cron');
const mongoose = require('mongoose');
const setupRules = require('../services/contracts/setupRules');

// Daily retention pass (docs/clients-portal-design.md §4.7). Once an
// agreement has ended, its secrets are kept setupRules.SECRET_RETENTION_DAYS
// (30; the agreement prints the same number) and then deleted:
//  - the encrypted codes (AlarmSecret) and any stored code sheet
//    (ContractDocument kind code_sheet, and the alarm.documents pointers);
//  - the emergency contacts (alarm.callList) and the notes for responders
//    (alarm.setup.notes: pets, gate codes and the like);
// then alarm.setup.purgedAt is set and one secrets_purged event records the
// counts, never a value. purgedAt is what the portal and the staff screens
// read (setup closed, "deleted after the agreement ended"), and a restart
// copies nothing from a purged contract (§3.6).
//
// "Ended" (endedAtOf): cancelled → the latest of billing.endedAt,
// billing.canceledAt and cancel.at; voided → envelope.voidedAt; declined →
// envelope.declinedAt; with none of those, the contract's last update. A
// replaced contract (isCurrent false after a restart) is always one of those
// three; a contract that is signed and running, out for signature or a draft
// is never purged, whatever isCurrent says.
//
// Candidates are the contracts not purged yet that are no longer current or
// are cancelled / voided / declined, read in _id order a page at a time. The
// deletes come first and the purgedAt mark last (compare-and-set), so a crash
// in between repeats the deletes at the next run rather than leaving secrets
// behind a "purged" mark. Portal accounts are left alone: they may hold
// other agreements. Daily at 04:29 (server time) and once a few minutes
// after boot; without a database a run does nothing.
//
// Restart drafts (second pass, purgeRestartCopy). Start again (§3.6) can copy
// the codes, contacts and notes of the agreement that ended into a new draft
// for the same household. If that draft is never signed, the copy would
// outlive the deletion the old agreement promised. So a restart draft (draft
// or sent, regeneratedFrom set) still holding any of it is cleared once BOTH
// the agreement it was copied from ended, and the draft itself was last
// changed, more than SECRET_RETENTION_DAYS + RESTART_GRACE_DAYS (60) days
// ago. Cleared, not marked purged: the draft stays usable, and if it is
// signed later it starts the setup afresh like any new agreement (codes
// version 0, setup status '' which completion turns into not_started). An
// envelope that is still out keeps the draft fresh (the poller writes to it);
// DocuSign expires it as voided, and the first pass deletes that later.
//
// Collaborators are reached through `deps` so tests run without a database
// (contractRetention.test.js).

const MS_DAY = 24 * 60 * 60 * 1000;
const ENDED_STATUSES = Object.freeze(['canceled', 'voided', 'declined']);
// Restart drafts: not signed yet, and the extra time they get on top of the
// retention days before a copied setup is cleared.
const UNSIGNED_STATUSES = Object.freeze(['draft', 'sent']);
const RESTART_GRACE_DAYS = 30;
const PAGE_SIZE = 200;
const CRON = '29 4 * * *';
// Only what the decision, the counts and the event logger need.
const FIELDS = [
  '_id',
  'number',
  'lot',
  'project',
  'status',
  'isCurrent',
  'updatedAt',
  'billing.endedAt',
  'billing.canceledAt',
  'cancel.at',
  'envelope.voidedAt',
  'envelope.declinedAt',
  'alarm.callList',
  'alarm.setup.notes',
  'alarm.setup.purgedAt',
].join(' ');
// Restart drafts and the agreements they were copied from.
const DRAFT_FIELDS = [
  '_id',
  'number',
  'lot',
  'project',
  'status',
  'regeneratedFrom',
  'createdAt',
  'updatedAt',
  'alarm.callList',
  'alarm.codesVersion',
  'alarm.documents.codeSheet',
  'alarm.setup.notes',
  'alarm.setup.purgedAt',
].join(' ');
const SOURCE_FIELDS = '_id number status updatedAt billing.endedAt billing.canceledAt cancel.at envelope.voidedAt envelope.declinedAt';

const deps = {
  AlarmContract: () => require('../models/AlarmContract'),
  AlarmSecret: () => require('../models/AlarmSecret'),
  ContractDocument: () => require('../models/ContractDocument'),
  logContractEvent: (ev) => require('../services/contracts/eventLogger').logContractEvent(ev),
  dbReady: () => mongoose.connection.readyState === 1,
  now: () => new Date(),
};

let running = false;

// Milliseconds of a date-ish value, or null when missing / invalid.
const timeOf = (d) => {
  if (d == null || d === '') return null;
  const ms = new Date(d).getTime();
  return Number.isNaN(ms) ? null : ms;
};

/**
 * When the agreement ended, for the retention clock (pure). null for a
 * contract that has not ended (signed and running, out for signature, a
 * draft) or that carries no date at all.
 * @param {object} c lean AlarmContract
 * @returns {Date|null}
 */
function endedAtOf(c) {
  if (!c || !ENDED_STATUSES.includes(c.status)) return null;
  const b = c.billing || {};
  const env = c.envelope || {};
  let dates;
  if (c.status === 'canceled') dates = [b.endedAt, b.canceledAt, c.cancel && c.cancel.at];
  else if (c.status === 'voided') dates = [env.voidedAt];
  else dates = [env.declinedAt];
  const times = dates.map(timeOf).filter((t) => t != null);
  const t = times.length ? Math.max(...times) : timeOf(c.updatedAt);
  return t == null ? null : new Date(t);
}

/**
 * Are this contract's secrets due for deletion? (pure) Ended more than `days`
 * days before `now` and not purged yet.
 * @param {object} c lean AlarmContract
 * @param {Date} now
 * @param {number} [days] setupRules.SECRET_RETENTION_DAYS
 * @returns {boolean}
 */
function isPurgeDue(c, now, days = setupRules.SECRET_RETENTION_DAYS) {
  const setup = (c && c.alarm && c.alarm.setup) || {};
  if (!c || setup.purgedAt) return false;
  const ended = endedAtOf(c);
  return Boolean(ended) && now.getTime() - ended.getTime() > days * MS_DAY;
}

/**
 * Delete one ended contract's secrets (§4.7) and mark it purged. Logs
 * secrets_purged (counts only) when anything was there to delete; a contract
 * that never had codes or contacts is only marked.
 * @param {object} c lean AlarmContract (FIELDS)
 * @param {{now: Date, days?: number}} o
 * @returns {Promise<{purged: boolean, counts: {secrets: number, codeSheets: number, contacts: number, notes: number}}>}
 *   purged false = another run marked it first
 */
async function purgeContract(c, { now, days = setupRules.SECRET_RETENTION_DAYS }) {
  const alarm = c.alarm || {};
  const [secrets, sheets] = await Promise.all([
    deps.AlarmSecret().deleteMany({ contract: c._id }),
    deps.ContractDocument().deleteMany({ contract: c._id, kind: 'code_sheet' }),
  ]);
  const counts = {
    secrets: Number((secrets && secrets.deletedCount) || 0),
    codeSheets: Number((sheets && sheets.deletedCount) || 0),
    contacts: Array.isArray(alarm.callList) ? alarm.callList.length : 0,
    notes: alarm.setup && String(alarm.setup.notes || '').trim() ? 1 : 0,
  };
  const r = await deps.AlarmContract().updateOne(
    { _id: c._id, 'alarm.setup.purgedAt': null },
    {
      $set: {
        'alarm.callList': [],
        'alarm.setup.notes': '',
        // Nothing is left to pass on to the monitoring centre.
        'alarm.setup.pendingSync': false,
        'alarm.setup.purgedAt': now,
        'alarm.documents.codeSheet': null,
        'alarm.documents.codeSheetGeneratedAt': null,
      },
    }
  );
  const purged = Number((r && (r.modifiedCount != null ? r.modifiedCount : r.nModified)) || 0) > 0;
  if (purged && (counts.secrets || counts.codeSheets || counts.contacts || counts.notes)) {
    const ended = endedAtOf(c);
    await deps.logContractEvent({
      // Only what the logger needs: the contacts never travel further.
      contract: { _id: c._id, lot: c.lot, project: c.project, number: c.number },
      type: 'secrets_purged',
      actor: 'system',
      message: `Codes, code sheets, emergency contacts and notes deleted ${days} days after the agreement ended`,
      meta: { ...counts, retentionDays: days, endedAt: ended },
    });
  }
  return { purged, counts };
}

// Days a restart draft and its source must both be quiet before the copy goes.
const restartLimitDays = (days) => days + RESTART_GRACE_DAYS;

/**
 * Is the setup copied into this restart draft due for deletion? (pure) A
 * draft or sent contract with regeneratedFrom, not purged, last changed more
 * than `days` + RESTART_GRACE_DAYS days before `now`, whose source agreement
 * ended (endedAtOf) more than that long ago too. Without a readable source
 * (deleted, or no end recorded) the draft's own creation date stands in for
 * the end: a restart is only ever made after the source ended.
 * @param {object} draft lean AlarmContract (DRAFT_FIELDS)
 * @param {object|null} source lean AlarmContract (SOURCE_FIELDS)
 * @param {Date} now
 * @param {number} [days] setupRules.SECRET_RETENTION_DAYS
 * @returns {boolean}
 */
function isRestartCopyDue(draft, source, now, days = setupRules.SECRET_RETENTION_DAYS) {
  if (!draft || !draft.regeneratedFrom || !UNSIGNED_STATUSES.includes(draft.status)) return false;
  const setup = (draft.alarm && draft.alarm.setup) || {};
  if (setup.purgedAt) return false;
  const limit = restartLimitDays(days) * MS_DAY;
  const changed = timeOf(draft.updatedAt);
  if (changed == null || now.getTime() - changed <= limit) return false;
  const ended = endedAtOf(source);
  const start = ended ? ended.getTime() : timeOf(draft.createdAt);
  return start != null && now.getTime() - start > limit;
}

/**
 * Clear the setup copied into an abandoned restart draft (second pass). The
 * deletes come first, as in purgeContract; the contacts, notes and the codes
 * markers are then emptied in one compare-and-set that only matches while
 * the draft is still unsigned and untouched, so staff working on it in the
 * meantime keep what they entered. The draft is not marked purged: it can
 * still be sent, and a signed agreement starts its setup afresh. Logs
 * secrets_purged (counts only) when anything was there.
 * @param {object} c lean AlarmContract (DRAFT_FIELDS)
 * @param {{now: Date, days?: number, source?: object|null}} o
 * @returns {Promise<{purged: boolean, counts: {secrets: number, codeSheets: number, contacts: number, notes: number}}>}
 */
async function purgeRestartCopy(c, { now, days = setupRules.SECRET_RETENTION_DAYS, source = null }) {
  const alarm = c.alarm || {};
  const [secrets, sheets] = await Promise.all([
    deps.AlarmSecret().deleteMany({ contract: c._id }),
    deps.ContractDocument().deleteMany({ contract: c._id, kind: 'code_sheet' }),
  ]);
  const counts = {
    secrets: Number((secrets && secrets.deletedCount) || 0),
    codeSheets: Number((sheets && sheets.deletedCount) || 0),
    contacts: Array.isArray(alarm.callList) ? alarm.callList.length : 0,
    notes: alarm.setup && String(alarm.setup.notes || '').trim() ? 1 : 0,
  };
  const limitDays = restartLimitDays(days);
  const r = await deps.AlarmContract().updateOne(
    {
      _id: c._id,
      status: { $in: [...UNSIGNED_STATUSES] },
      'alarm.setup.purgedAt': null,
      updatedAt: { $lt: new Date(now.getTime() - limitDays * MS_DAY) },
    },
    {
      $set: {
        'alarm.callList': [],
        'alarm.setup.notes': '',
        'alarm.setup.pendingSync': false,
        // As a new draft: completion starts the setup (not_started) and
        // makes or asks for codes again.
        'alarm.setup.status': '',
        'alarm.codesVersion': 0,
        'alarm.codesGeneratedAt': null,
        'alarm.codesSource': '',
        'alarm.documents.codeSheet': null,
        'alarm.documents.codeSheetGeneratedAt': null,
      },
    }
  );
  const purged = Number((r && (r.modifiedCount != null ? r.modifiedCount : r.nModified)) || 0) > 0;
  if (purged && (counts.secrets || counts.codeSheets || counts.contacts || counts.notes)) {
    const from = (source && source.number) || 'the previous agreement';
    await deps.logContractEvent({
      contract: { _id: c._id, lot: c.lot, project: c.project, number: c.number },
      type: 'secrets_purged',
      actor: 'system',
      message: `Codes, code sheets, emergency contacts and notes copied from ${from} deleted: this agreement was not signed or changed for ${limitDays} days, and ${from} ended more than ${limitDays} days ago`,
      meta: {
        ...counts,
        retentionDays: days,
        graceDays: RESTART_GRACE_DAYS,
        restartCopy: true,
        copiedFrom: String(c.regeneratedFrom || ''),
        copiedFromNumber: (source && source.number) || '',
        endedAt: endedAtOf(source),
      },
    });
  }
  return { purged, counts };
}

/**
 * One retention pass over every ended contract not purged yet, then over the
 * unsigned restart drafts still holding a copied setup. `purged` counts ended
 * agreements, `drafts` restart drafts cleared; the other counts cover both.
 * @param {{now?: Date}} [opts]
 * @returns {Promise<{skipped?: 'running'|'no_db', checked?: number, purged?: number, drafts?: number, secrets?: number,
 *   codeSheets?: number, contacts?: number, notes?: number, failed?: number}>}
 */
async function runOnce({ now = deps.now() } = {}) {
  if (running) return { skipped: 'running' };
  if (!deps.dbReady()) return { skipped: 'no_db' };
  running = true;
  const summary = { checked: 0, purged: 0, drafts: 0, secrets: 0, codeSheets: 0, contacts: 0, notes: 0, failed: 0 };
  try {
    const days = setupRules.SECRET_RETENTION_DAYS;
    const AlarmContract = deps.AlarmContract();
    let after = null;
    for (;;) {
      const filter = { 'alarm.setup.purgedAt': null, $or: [{ isCurrent: false }, { status: { $in: ENDED_STATUSES } }] };
      if (after) filter._id = { $gt: after };
      const page = await AlarmContract.find(filter).select(FIELDS).sort({ _id: 1 }).limit(PAGE_SIZE).lean();
      for (const c of page) {
        summary.checked += 1;
        if (!isPurgeDue(c, now, days)) continue;
        try {
          const r = await purgeContract(c, { now, days });
          if (!r.purged) continue;
          summary.purged += 1;
          for (const k of ['secrets', 'codeSheets', 'contacts', 'notes']) summary[k] += r.counts[k];
        } catch (err) {
          summary.failed += 1;
          console.warn('[retention] purge failed', String(c._id), err.message);
        }
      }
      if (page.length < PAGE_SIZE) break;
      after = page[page.length - 1]._id;
    }
    // Second pass: restart drafts still holding a copied setup (see top).
    const quietBefore = new Date(now.getTime() - restartLimitDays(days) * MS_DAY);
    after = null;
    for (;;) {
      const filter = {
        regeneratedFrom: { $ne: null },
        status: { $in: [...UNSIGNED_STATUSES] },
        'alarm.setup.purgedAt': null,
        updatedAt: { $lt: quietBefore },
        $or: [
          { 'alarm.callList.0': { $exists: true } },
          { 'alarm.codesVersion': { $gt: 0 } },
          { 'alarm.documents.codeSheet': { $ne: null } },
          { 'alarm.setup.notes': { $nin: ['', null] } },
        ],
      };
      if (after) filter._id = { $gt: after };
      const page = await AlarmContract.find(filter).select(DRAFT_FIELDS).sort({ _id: 1 }).limit(PAGE_SIZE).lean();
      const sourceIds = [...new Set(page.map((c) => String(c.regeneratedFrom || '')).filter(Boolean))];
      const sources = new Map();
      if (sourceIds.length) {
        const rows = await AlarmContract.find({ _id: { $in: sourceIds } }).select(SOURCE_FIELDS).lean();
        for (const s of rows || []) sources.set(String(s._id), s);
      }
      for (const c of page) {
        summary.checked += 1;
        const source = sources.get(String(c.regeneratedFrom)) || null;
        if (!isRestartCopyDue(c, source, now, days)) continue;
        try {
          const r = await purgeRestartCopy(c, { now, days, source });
          if (!r.purged) continue;
          summary.drafts += 1;
          for (const k of ['secrets', 'codeSheets', 'contacts', 'notes']) summary[k] += r.counts[k];
        } catch (err) {
          summary.failed += 1;
          console.warn('[retention] restart draft not cleared', String(c._id), err.message);
        }
      }
      if (page.length < PAGE_SIZE) break;
      after = page[page.length - 1]._id;
    }
    if (summary.purged || summary.drafts || summary.failed) {
      console.log(
        `[retention] ${summary.purged} agreement(s) purged, ${summary.drafts} unsigned restart draft(s) cleared (${summary.secrets} code sets, ${summary.codeSheets} code sheets, ${summary.contacts} contacts), ${summary.failed} failed`
      );
    }
    return summary;
  } finally {
    running = false;
  }
}

/** Schedule the daily pass (and one a few minutes after boot). */
function start() {
  const tick = () => runOnce().catch((e) => console.error('[retention]', e.message));
  cron.schedule(CRON, tick);
  setTimeout(tick, 5 * 60 * 1000).unref();
  console.log(`[retention] worker started (daily at 04:29: codes and contacts deleted ${setupRules.SECRET_RETENTION_DAYS} days after an agreement ends)`);
}

module.exports = {
  start,
  runOnce,
  endedAtOf,
  isPurgeDue,
  purgeContract,
  isRestartCopyDue,
  purgeRestartCopy,
  ENDED_STATUSES,
  UNSIGNED_STATUSES,
  RESTART_GRACE_DAYS,
  _deps: deps,
};
