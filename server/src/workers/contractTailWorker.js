const cron = require('node-cron');
const AlarmContract = require('../models/AlarmContract');
const Setting = require('../models/Setting');
const { PACKAGES } = require('../services/contracts/pricing');
const envelopeSync = require('../services/contracts/envelopeSync');
const portalTokens = require('../services/contracts/portalTokens');
const contractDocuments = require('../services/contracts/contractDocuments');
// Module object, not destructured: the tests stub eventLogger.logContractEvent.
const eventLogger = require('../services/contracts/eventLogger');
const mailer = require('../services/mailer');

// Signed-contract follow-through that must not depend on DocuSign or Stripe
// being configured (every 15 min, at :07/:22/:37/:52):
//  1. Welcome emails that never went out. completeEnvelope /
//     completePaperSigning / setPackageManually call
//     portalTokens.inviteContractUsers, which never throws for a failed send:
//     it gives the portal.invitedAt claim back and counts portal.inviteFailures.
//     Without this pass an SMTP outage at the moment of signing left the
//     homeowner with no login, no payment link and (since the nudge needs
//     invitedAt) no reminder either, until staff noticed. Retries back off
//     (15 min doubling, capped at 6 h) and stop after MAX_INVITE_FAILURES;
//     staff "Resend invite" always works.
//  2. Paper-contract completion tails that threw (a DB error while creating
//     portal users …). The DocuSign poller retries envelope tails, but it is a
//     no-op on a paper-only install, so paper tails are retried here.
//  3. Welcome packets that never went out. billing's activation hook fires
//     contractDocuments.sendWelcomePacket once, fire-and-forget, after the
//     webhook answered: a restart during the PDF render or the email call
//     leaves alarm.documents.welcomePacketSentAt null (the send is
//     claim-then-confirm) and nothing else would ever resend it. This pass
//     retries recently activated contracts (billing started within
//     WELCOME_PACKET_RETRY_WINDOW_MS — never a backfill of every old account
//     on the day this ships) while Setting.alarm.sendWelcomePacketOnActivation
//     is on; sendWelcomePacket itself bounds the attempts
//     (MAX_WELCOME_PACKET_ATTEMPTS) and the run that hits the cap logs one
//     'alert' so staff see it on the contract page and the Clients list.
//
// Steps 1 and 3 send Alarm Monitoring email, which goes through Resend only:
// while Resend is not configured they do not run (summary.emailSkipped =
// 'resend_not_configured'), so nothing is claimed, counted or logged every
// 15 minutes. The first pass after Resend is set up sends what the two steps
// select: every welcome email still pending, and the welcome packets of
// contracts activated within WELCOME_PACKET_RETRY_WINDOW_MS (7 days; an
// older contract's held packet is not retried, staff send it with "Send to
// homeowner" on the contract page). inviteContractUsers / sendWelcomePacket
// do not count a 'resend_not_configured' run as a failed attempt either.
//
// Same worker pattern as docusignPoller: `running` re-entrancy flag, boot run
// after 45 s, runOnce() returns a summary and logs only when it did work.

const MS_MIN = 60 * 1000;
const FIRST_BACKOFF_MS = 15 * MS_MIN;
const MAX_BACKOFF_MS = 6 * 60 * MS_MIN;
const MAX_INVITE_FAILURES = 10;
const BATCH_LIMIT = 50;
const WELCOME_PACKET_RETRY_WINDOW_MS = 7 * 24 * 60 * MS_MIN;

let running = false;

/**
 * Mongo filter for step 3 (pure): current, billing live, activated within the
 * retry window, packet never sent, attempts under the cap, no fresh claim.
 */
function welcomePacketRetryFilter(now = new Date()) {
  return {
    isCurrent: true,
    status: { $in: ['active', 'past_due', 'unpaid'] },
    'billing.startedAt': { $gte: new Date(now.getTime() - WELCOME_PACKET_RETRY_WINDOW_MS) },
    ...contractDocuments.welcomePacketClaimFilter(now),
  };
}

// Only an explicit "off" disables the retry (same reading as billing's hook);
// an unreadable Setting means the default, which is on.
async function welcomePacketsEnabled() {
  try {
    const s = await Setting.getSingleton();
    return !(s && s.alarm && s.alarm.sendWelcomePacketOnActivation === false);
  } catch (err) {
    console.warn('[contract-tail] settings unavailable, assuming welcome packets are on', err.message);
    return true;
  }
}

/** How long to wait after the n-th failed automatic invite (pure). */
function inviteBackoffMs(failures) {
  if (!failures || failures < 1) return 0;
  return Math.min(FIRST_BACKOFF_MS * 2 ** (failures - 1), MAX_BACKOFF_MS);
}

/** Is an automatic welcome retry due for this contract now? (pure) */
function inviteRetryDue(c, now = new Date()) {
  const p = (c && c.portal) || {};
  if (p.invitedAt) return false;
  const failures = p.inviteFailures || 0;
  if (failures >= MAX_INVITE_FAILURES) return false;
  if (!failures || !p.lastInviteFailureAt) return true;
  return now.getTime() - new Date(p.lastInviteFailureAt).getTime() >= inviteBackoffMs(failures);
}

/**
 * @param {{now?: Date}} [opts]
 * @returns {Promise<{skipped?: 'running', emailSkipped?: 'resend_not_configured', invited: number, inviteFailed: number,
 *   tailsRetried: number, packetsSent: number, packetsFailed: number, failed: number}>}
 */
async function runOnce({ now = new Date() } = {}) {
  if (running) return { skipped: 'running' };
  running = true;
  const summary = { invited: 0, inviteFailed: 0, tailsRetried: 0, packetsSent: 0, packetsFailed: 0, failed: 0 };
  try {
    const canEmail = mailer.isConfiguredFor('monitoring');
    if (!canEmail) summary.emailSkipped = 'resend_not_configured';
    // ---- 1. Signed, package known, completion done, but nobody invited ------
    const pending = !canEmail ? [] : await AlarmContract.find({
      isCurrent: true,
      status: { $in: ['awaiting_payment', 'active', 'past_due', 'unpaid'] },
      'envelope.status': 'completed',
      'envelope.completionDoneAt': { $ne: null },
      package: { $in: Object.keys(PACKAGES) },
      needsAttention: { $in: ['', null] },
      'portal.invitedAt': null,
      'portal.inviteFailures': { $not: { $gte: MAX_INVITE_FAILURES } },
      // No email on file can't fix itself; staff add one (update contact).
      purchasers: { $elemMatch: { email: { $nin: ['', null] } } },
    })
      .select('_id portal')
      .limit(BATCH_LIMIT)
      .lean();
    for (const c of pending) {
      if (!inviteRetryDue(c, now)) continue;
      try {
        const r = await portalTokens.inviteContractUsers(c, { actor: 'system' });
        if (r.sent > 0) summary.invited += 1;
        else if (!r.skipped) summary.inviteFailed += 1;
      } catch (err) {
        summary.failed += 1;
        console.warn('[contract-tail] welcome retry failed', String(c._id), err.code || '', err.message);
      }
    }

    // ---- 2. Paper completion tails that never finished ----------------------
    const staleClaim = new Date(now.getTime() - envelopeSync.CLAIM_STALE_MS);
    const tails = await AlarmContract.find({
      'envelope.status': 'completed',
      'envelope.completionDoneAt': null,
      $and: [
        { $or: [{ signingMode: 'paper' }, { 'envelope.id': { $in: [null, ''] } }] },
        { $or: [{ 'envelope.completionClaimedAt': null }, { 'envelope.completionClaimedAt': { $lt: staleClaim } }] },
      ],
    })
      .select('_id')
      .limit(BATCH_LIMIT)
      .lean();
    for (const c of tails) {
      try {
        const r = await envelopeSync.completeEnvelope(c._id, { actor: 'system' });
        if (r && r.done) summary.tailsRetried += 1;
      } catch (err) {
        summary.failed += 1;
        console.warn('[contract-tail] paper completion retry failed', String(c._id), err.code || '', err.message);
      }
    }

    // ---- 3. Activated, but the welcome packet never went out ----------------
    if (canEmail && (await welcomePacketsEnabled())) {
      const unsent = await AlarmContract.find(welcomePacketRetryFilter(now)).select('_id number lot project alarm.documents').limit(BATCH_LIMIT).lean();
      for (const c of unsent) {
        try {
          const r = await contractDocuments.sendWelcomePacket(c._id, { actor: 'system' });
          if (r.ok) summary.packetsSent += 1;
          else if (!['claimed', 'already_sent'].includes(r.skipped)) {
            summary.packetsFailed += 1;
            console.warn('[contract-tail] welcome packet retry failed', String(c._id), r.skipped || '', r.error || '', `attempt ${r.attempts || '?'}`);
            // The try that used up the last attempt: one history line, then
            // the claim filter leaves the contract alone (staff can force-send).
            if (r.attempts >= contractDocuments.MAX_WELCOME_PACKET_ATTEMPTS) {
              await eventLogger.logContractEvent({
                contract: c,
                type: 'alert',
                actor: 'system',
                message: `Welcome packet could not be emailed after ${r.attempts} attempts (${r.error || r.skipped || 'send failed'}); send it from the contract page`,
                meta: { kind: 'welcome_packet_failed', attempts: r.attempts, error: String(r.error || r.skipped || '').slice(0, 200) },
              });
            }
          }
        } catch (err) {
          summary.failed += 1;
          console.warn('[contract-tail] welcome packet retry failed', String(c._id), err.code || '', err.message);
        }
      }
    }

    if (summary.invited || summary.inviteFailed || summary.tailsRetried || summary.packetsSent || summary.packetsFailed || summary.failed) {
      console.log(
        `[contract-tail] welcome emails sent ${summary.invited}, still failing ${summary.inviteFailed}, paper tails finished ${summary.tailsRetried}, welcome packets sent ${summary.packetsSent}, still failing ${summary.packetsFailed}, errors ${summary.failed}`
      );
    }
    return summary;
  } finally {
    running = false;
  }
}

function start() {
  const tick = () => runOnce().catch((e) => console.error('[contract-tail]', e.message));
  cron.schedule('7,22,37,52 * * * *', tick);
  setTimeout(tick, 45_000).unref();
  console.log('[contract-tail] worker started (every 15 min: welcome email retries, paper completion retries, welcome packet retries)');
}

module.exports = {
  start,
  runOnce,
  inviteRetryDue,
  inviteBackoffMs,
  welcomePacketRetryFilter,
  MAX_INVITE_FAILURES,
  WELCOME_PACKET_RETRY_WINDOW_MS,
};
