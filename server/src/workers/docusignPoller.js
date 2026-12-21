const cron = require('node-cron');
const env = require('../config/env');
const AlarmContract = require('../models/AlarmContract');
const Setting = require('../models/Setting');
const docusign = require('../services/contracts/docusign');
const envelopeSync = require('../services/contracts/envelopeSync');

// DocuSign status poller (§9, every 5 min, `*/5 * * * *`).
//
// 1. Envelopes still out for signature that have not heard from Connect or a
//    check in 15 minutes: one batched docusign.listStatusChanges, then
//    envelopeSync.applyEnvelopeStatus(id, {actor:'docusign_poller'}) for each
//    that moved. App-delivery envelopes (§7.2) are listed with
//    include=recipients: their envelope status stays 'sent' while the
//    signers take turns, so a recipient that signed is the change that hands
//    the next signer their sign_request.
// 2. Completed envelopes whose completion tail never finished (crashed run,
//    DocuSign download error), past their completionRetryAt back-off.
// 3. Setting.alarm.docusignPoll {lastRunAt, lastOkAt, lastError, lastErrorAt,
//    checked, changed} on every run, failed ones included, for Settings.
//
// Connect is the fast path; this is what keeps local dev (no public https
// URL, so no eventNotification at all) and missed Connect deliveries working.
// DocuSign allows one status check per envelope per 15 minutes and none after
// a final state: hence the quiet period, the single batched list call, and
// listing only sent/delivered envelopes. Running every 5 minutes only means a
// quiet envelope is picked up sooner after its 15 minutes are over.
//
// Pattern: start() is a logged no-op when DocuSign isn't configured;
// `running` re-entrancy flag; boot run after 30 s via setTimeout(...).unref();
// runOnce() returns a summary and logs only when it did work.

const QUIET_MS = 15 * 60 * 1000;
const STUCK_LIMIT = 25;
const MAX_LOOKBACK_MS = 90 * 24 * 60 * 60 * 1000;
const CRON = '*/5 * * * *';

// Swapped by tests (no database, no DocuSign).
const deps = {
  AlarmContract,
  Setting,
  docusign,
  envelopeSync,
  configured: () => Boolean(env.docusign.configured),
};

let running = false;

function minDate(list) {
  let min = null;
  for (const d of list) {
    if (!d) continue;
    const t = new Date(d).getTime();
    if (!Number.isNaN(t) && (min === null || t < min)) min = t;
  }
  return min === null ? null : new Date(min);
}

/**
 * Whether one listStatusChanges row says something the mirror does not know
 * yet: a new envelope status, or (rows listed with include=recipients) a
 * signer or the company countersigner further along. Reuses the sync planner,
 * so "further along" means exactly what applyEnvelopeStatus would write.
 * @param {object} contract lean mirror (envelope, purchasers, companySigner)
 * @param {{status: string, recipients?: {signers: object[]}}} row
 * @returns {boolean}
 */
function rowChanged(contract, row) {
  if (!row || !row.status) return false;
  const cur = (contract.envelope && contract.envelope.status) || null;
  if (row.status !== cur) return true;
  if (!row.recipients) return false;
  const plan = deps.envelopeSync.planEnvelopeSync(contract, { status: row.status }, row.recipients);
  return Object.keys(plan.purchaserSet).length > 0 || Object.keys(plan.companySet).length > 0;
}

async function recordRun(now, summary, err) {
  const set = {
    'alarm.lastDocusignPollAt': now,
    'alarm.docusignPoll.lastRunAt': now,
    'alarm.docusignPoll.checked': summary.checked,
    'alarm.docusignPoll.changed': summary.changed,
  };
  if (err) {
    set['alarm.docusignPoll.lastError'] = String((err && err.message) || err).slice(0, 300);
    set['alarm.docusignPoll.lastErrorAt'] = now;
  } else {
    set['alarm.docusignPoll.lastOkAt'] = now;
  }
  await deps.Setting.updateOne({ key: 'singleton' }, { $set: set }).catch(() => {});
}

/**
 * One poll. Throws only what the whole run failed on (DocuSign unreachable,
 * database error), after recording it in Setting.alarm.docusignPoll; one
 * envelope's failure is counted and the run goes on.
 * @param {{now?: Date}} [opts]
 * @returns {Promise<{skipped?: 'running'|'not_configured', checked?: number, changed?: number, retried?: number, failed?: number}>}
 */
async function runOnce({ now = new Date() } = {}) {
  if (running) return { skipped: 'running' };
  if (!deps.configured()) return { skipped: 'not_configured' };
  running = true;
  const summary = { checked: 0, changed: 0, retried: 0, failed: 0 };
  try {
    // ---- 1. Envelopes still out for signature that have gone quiet --------
    const quietBefore = new Date(now.getTime() - QUIET_MS);
    const out = await deps.AlarmContract.find({
      'envelope.status': { $in: ['sent', 'delivered'] },
      'envelope.id': { $nin: [null, ''] },
      $and: [
        { $or: [{ 'envelope.lastConnectAt': null }, { 'envelope.lastConnectAt': { $lt: quietBefore } }] },
        { $or: [{ 'envelope.lastSyncedAt': null }, { 'envelope.lastSyncedAt': { $lt: quietBefore } }] },
      ],
    })
      .select(
        '_id envelope.id envelope.status envelope.sentAt envelope.delivery ' +
          'purchasers.recipientId purchasers.name purchasers.email purchasers.signStatus purchasers.deliveredAt purchasers.signedAt purchasers.declinedReason ' +
          'companySigner.recipientId companySigner.signStatus companySigner.signedAt'
      )
      .lean();

    if (out.length) {
      summary.checked = out.length;
      const byId = new Map(out.map((c) => [String(c.envelope.id), c]));
      const oldest = minDate(out.map((c) => c.envelope.sentAt));
      const fromDate = new Date(Math.max((oldest || now).getTime() - 60 * 60 * 1000, now.getTime() - MAX_LOOKBACK_MS));
      const app = out.filter((c) => c.envelope.delivery === 'app').map((c) => String(c.envelope.id));
      const rest = out.filter((c) => c.envelope.delivery !== 'app').map((c) => String(c.envelope.id));
      const changes = [];
      if (rest.length) changes.push(...(await deps.docusign.listStatusChanges({ envelopeIds: rest, fromDate })));
      if (app.length) {
        changes.push(...(await deps.docusign.listStatusChanges({ envelopeIds: app, fromDate, include: 'recipients' })));
      }
      // Stamp every envelope we asked about, changed or not, so the next run
      // leaves it alone for another quiet period.
      await deps.AlarmContract.updateMany(
        { _id: { $in: out.map((c) => c._id) } },
        { $set: { 'envelope.lastSyncedAt': now } }
      );
      for (const ch of changes) {
        const mine = byId.get(String(ch.envelopeId));
        if (!mine || !rowChanged(mine, ch)) continue;
        try {
          const r = await deps.envelopeSync.applyEnvelopeStatus(ch.envelopeId, { actor: 'docusign_poller' });
          if (r && (r.changed || r.signersChanged)) summary.changed += 1;
        } catch (err) {
          summary.failed += 1;
          console.warn('[docusign] poller sync failed for an envelope', err.code || '', err.message);
        }
      }
    }

    // ---- 2. Completion tails that never finished ----------------------------
    // Claims older than envelopeSync.CLAIM_STALE_MS are free to take again; a
    // failed run set completionRetryAt (≥ 20 min) and is left alone until
    // then. A welcome email that failed to SEND does not leave the tail
    // unfinished; those are retried by workers/contractTailWorker (which also
    // covers paper tails and missing copies).
    const staleClaim = new Date(now.getTime() - deps.envelopeSync.CLAIM_STALE_MS);
    const stuck = await deps.AlarmContract.find({
      'envelope.status': 'completed',
      'envelope.completionDoneAt': null,
      $and: [
        { $or: [{ 'envelope.completionClaimedAt': null }, { 'envelope.completionClaimedAt': { $lt: staleClaim } }] },
        { $or: [{ 'envelope.completionRetryAt': null }, { 'envelope.completionRetryAt': { $lte: now } }] },
      ],
    })
      .select('_id')
      .sort({ 'envelope.completedAt': 1 })
      .limit(STUCK_LIMIT)
      .lean();
    for (const c of stuck) {
      try {
        const r = await deps.envelopeSync.completeEnvelope(c._id, { actor: 'docusign_poller' });
        if (r && r.done) summary.retried += 1;
      } catch (err) {
        summary.failed += 1;
        console.warn('[docusign] completion retry failed', String(c._id), err.code || '', err.message);
      }
    }

    await recordRun(now, summary, null);
    if (summary.changed || summary.retried || summary.failed) {
      console.log(
        `[docusign] poll: checked ${summary.checked}, changed ${summary.changed}, completions retried ${summary.retried}, failed ${summary.failed}`
      );
    }
    return summary;
  } catch (err) {
    await recordRun(now, summary, err);
    throw err;
  } finally {
    running = false;
  }
}

function start() {
  if (!deps.configured()) {
    console.log('[docusign] poller not starting — DocuSign not configured');
    return;
  }
  const tick = () =>
    runOnce().catch((e) => console.error('[docusign] poller error', e.code || '', e.message));
  cron.schedule(CRON, tick);
  setTimeout(tick, 30_000).unref();
  console.log(
    `[docusign] poller started (every 5 min, each agreement at most every 15 min${env.docusign.connectEnabled ? '; Connect is the primary path' : '; Connect off, polling only'})`
  );
}

module.exports = { start, runOnce, rowChanged, QUIET_MS, CRON, _deps: deps };
