const cron = require('node-cron');
const AlarmContract = require('../models/AlarmContract');
const Setting = require('../models/Setting');
const envelopeSync = require('../services/contracts/envelopeSync');
const contractDocuments = require('../services/contracts/contractDocuments');
const clientLabel = require('../services/contracts/clientLabel');
// Module objects, not destructured: the tests stub eventLogger.logContractEvent
// and emails.sendAdminAlert.
const eventLogger = require('../services/contracts/eventLogger');
const emails = require('../services/contracts/emails');
const mailer = require('../services/mailer');

// Signed-contract follow-through that must not depend on DocuSign or Stripe
// being configured (every 15 min, at :07/:22/:37/:52):
//  1. Welcome emails that never went out. completeEnvelope /
//     completePaperSigning / setPackageManually call
//     envelopeSync.inviteWithCopy (portalTokens.inviteContractUsers, which
//     never throws for a failed send: it gives the portal.invitedAt claim
//     back and counts portal.inviteFailures). Without this pass an outage at
//     the moment of signing left the homeowner with no login, no payment
//     link, no signed copy and (since the nudge needs invitedAt) no reminder
//     either, until staff noticed. Retries back off (15 min doubling, capped
//     at 6 h) and stop after MAX_INVITE_FAILURES; staff "Resend invite"
//     always works. Only once the signed PDF is stored: the welcome never
//     goes without the copy (§7.5), and every welcome that went out is
//     recorded in documents.copies.
//  2. Paper-contract completion tails that threw (a DB error while creating
//     portal users …), past their completionRetryAt back-off. The DocuSign
//     poller retries envelope tails, but it is a no-op on a paper-only
//     install, so paper tails are retried here.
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
//  4. The signed copy that never reached the client (§7.5): no copy recorded
//     (documents.copySentAt) or handed over (documents.copyReceivedAt) 24 h
//     after signing. A contract whose plan needs attention first gets its
//     agreement_copy again; if there is still no copy, the admin alert
//     copy_not_delivered goes out, at most once a day per contract
//     (documents.copyAlertAt), with one 'alert' history line the first time.
//     Only agreements signed since this check shipped
//     (Setting.alarm.setupFeatureStartedAt): older ones never recorded their
//     copies.
//
// Steps 1, 3 and 4 send Alarm Monitoring email, which goes through Resend
// only: while Resend is not configured they do not run (summary.emailSkipped
// = 'resend_not_configured'), so nothing is claimed, counted or logged every
// 15 minutes. The first pass after Resend is set up sends what the steps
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
const COPY_ALERT_AFTER_MS = 24 * 60 * MS_MIN;
const COPY_ALERT_EVERY_MS = 24 * 60 * MS_MIN;

// Swapped by tests (no database, no email).
const deps = {
  AlarmContract,
  Setting,
  envelopeSync,
  contractDocuments,
  emailConfigured: () => mailer.isConfiguredFor('monitoring'),
};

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
async function welcomePacketsEnabled(setting) {
  try {
    const s = setting || (await deps.Setting.getSingleton());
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
 * Mongo filter for step 4 (pure): current, signed at least COPY_ALERT_AFTER_MS
 * ago but not before `since` (Setting.alarm.setupFeatureStartedAt), no copy
 * sent or handed over, last copy alert at least a day ago (or never).
 * @param {Date} now
 * @param {Date} since
 * @returns {object}
 */
function copyAlertFilter(now, since) {
  return {
    isCurrent: true,
    status: { $in: ['awaiting_payment', 'active', 'past_due', 'unpaid'] },
    signedAt: { $gte: new Date(since), $lte: new Date(now.getTime() - COPY_ALERT_AFTER_MS) },
    'documents.copySentAt': null,
    'documents.copyReceivedAt': null,
    $or: [{ 'documents.copyAlertAt': null }, { 'documents.copyAlertAt': { $lte: new Date(now.getTime() - COPY_ALERT_EVERY_MS) } }],
  };
}

// Step 4 for one contract. Returns 'copied' | 'alerted' | 'claimed'.
async function checkCopy(c, now) {
  // The plan needs attention: the welcome (which carries the copy) waits for
  // staff, so the copy goes on its own again first (§7.5).
  if (c.needsAttention && c.documents && c.documents.signed) {
    const r = await deps.envelopeSync.sendAgreementCopies(c, { actor: 'system' });
    if (r && r.sent > 0) return 'copied';
  }
  const prev = (c.documents && c.documents.copyAlertAt) || null;
  const claim = await deps.AlarmContract.updateOne(
    { _id: c._id, 'documents.copyAlertAt': prev, 'documents.copySentAt': null },
    { $set: { 'documents.copyAlertAt': now } }
  );
  if (!claim || !claim.modifiedCount) return 'claimed';
  if (!prev) {
    await eventLogger.logContractEvent({
      contract: c,
      type: 'alert',
      actor: 'system',
      message: 'The client has not been sent a copy of the signed agreement',
      meta: { kind: 'copy_not_delivered' },
    });
  }
  await emails.sendAdminAlert({
    contract: c,
    alertKind: 'copy_not_delivered',
    title: `${c.number}: the client has no copy of the signed agreement`,
    lines: [
      clientLabel.propertyLabel(c),
      `Signed ${emails.fmtDate(c.signedAt)}. No email with the signed agreement has reached the client.`,
      c.needsAttention
        ? 'Set the plan on the contract page: the welcome email carries the signed copy.'
        : 'Check the email address, then use Resend invite on the contract page, or record that a copy was handed to the client.',
    ].filter(Boolean),
  });
  return 'alerted';
}

/**
 * @param {{now?: Date}} [opts]
 * @returns {Promise<{skipped?: 'running', emailSkipped?: 'resend_not_configured', invited: number, inviteFailed: number,
 *   tailsRetried: number, packetsSent: number, packetsFailed: number, copiesSent: number, copyAlerts: number, failed: number}>}
 */
async function runOnce({ now = new Date() } = {}) {
  if (running) return { skipped: 'running' };
  running = true;
  const summary = { invited: 0, inviteFailed: 0, tailsRetried: 0, packetsSent: 0, packetsFailed: 0, copiesSent: 0, copyAlerts: 0, failed: 0 };
  try {
    const canEmail = deps.emailConfigured();
    if (!canEmail) summary.emailSkipped = 'resend_not_configured';
    // ---- 1. Signed, plan known, signed PDF stored, but nobody invited -------
    // Any plan counts (catalog or a custom c_ plan): the welcome itself
    // (portalTokens.inviteContractUsers) checks it is one the agreement offered.
    const pending = !canEmail ? [] : await deps.AlarmContract.find({
      isCurrent: true,
      status: { $in: ['awaiting_payment', 'active', 'past_due', 'unpaid'] },
      'envelope.status': 'completed',
      'envelope.completionDoneAt': { $ne: null },
      package: { $nin: [null, ''] },
      needsAttention: { $in: ['', null] },
      'documents.signed': { $ne: null },
      'portal.invitedAt': null,
      'portal.inviteFailures': { $not: { $gte: MAX_INVITE_FAILURES } },
      // No email on file can't fix itself; staff add one (update contact).
      purchasers: { $elemMatch: { email: { $nin: ['', null] } } },
    })
      .select('_id portal documents.signed')
      .limit(BATCH_LIMIT)
      .lean();
    for (const c of pending) {
      if (!inviteRetryDue(c, now)) continue;
      try {
        const r = await deps.envelopeSync.inviteWithCopy(c, { actor: 'system' });
        if (r.sent > 0) summary.invited += 1;
        else if (!r.skipped) summary.inviteFailed += 1;
      } catch (err) {
        summary.failed += 1;
        console.warn('[contract-tail] welcome retry failed', String(c._id), err.code || '', err.message);
      }
    }

    // ---- 2. Paper completion tails that never finished ----------------------
    const staleClaim = new Date(now.getTime() - deps.envelopeSync.CLAIM_STALE_MS);
    const tails = await deps.AlarmContract.find({
      'envelope.status': 'completed',
      'envelope.completionDoneAt': null,
      $and: [
        { $or: [{ signingMode: 'paper' }, { 'envelope.id': { $in: [null, ''] } }] },
        { $or: [{ 'envelope.completionClaimedAt': null }, { 'envelope.completionClaimedAt': { $lt: staleClaim } }] },
        { $or: [{ 'envelope.completionRetryAt': null }, { 'envelope.completionRetryAt': { $lte: now } }] },
      ],
    })
      .select('_id')
      .limit(BATCH_LIMIT)
      .lean();
    for (const c of tails) {
      try {
        const r = await deps.envelopeSync.completeEnvelope(c._id, { actor: 'system' });
        if (r && r.done) summary.tailsRetried += 1;
      } catch (err) {
        summary.failed += 1;
        console.warn('[contract-tail] paper completion retry failed', String(c._id), err.code || '', err.message);
      }
    }

    // ---- 3. Activated, but the welcome packet never went out ----------------
    let setting = null;
    if (canEmail) {
      try {
        setting = await deps.Setting.getSingleton();
      } catch (err) {
        console.warn('[contract-tail] settings unavailable', err.message);
      }
    }
    if (canEmail && (await welcomePacketsEnabled(setting))) {
      const unsent = await deps.AlarmContract.find(welcomePacketRetryFilter(now)).select('_id number lot project alarm.documents').limit(BATCH_LIMIT).lean();
      for (const c of unsent) {
        try {
          const r = await deps.contractDocuments.sendWelcomePacket(c._id, { actor: 'system' });
          if (r.ok) summary.packetsSent += 1;
          else if (!['claimed', 'already_sent'].includes(r.skipped)) {
            summary.packetsFailed += 1;
            console.warn('[contract-tail] welcome packet retry failed', String(c._id), r.skipped || '', r.error || '', `attempt ${r.attempts || '?'}`);
            // The try that used up the last attempt: one history line, then
            // the claim filter leaves the contract alone (staff can force-send).
            if (r.attempts >= deps.contractDocuments.MAX_WELCOME_PACKET_ATTEMPTS) {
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

    // ---- 4. No copy of the signed agreement 24 h after signing (§7.5) -------
    const since = setting && setting.alarm && setting.alarm.setupFeatureStartedAt;
    if (canEmail && since) {
      const noCopy = await deps.AlarmContract.find(copyAlertFilter(now, since))
        .select('_id number lot project clientType property purchasers signedAt needsAttention documents')
        .sort({ signedAt: 1 })
        .limit(BATCH_LIMIT)
        .lean();
      for (const c of noCopy) {
        try {
          const r = await checkCopy(c, now);
          if (r === 'copied') summary.copiesSent += 1;
          else if (r === 'alerted') summary.copyAlerts += 1;
        } catch (err) {
          summary.failed += 1;
          console.warn('[contract-tail] signed copy check failed', String(c._id), err.code || '', err.message);
        }
      }
    }

    if (
      summary.invited || summary.inviteFailed || summary.tailsRetried || summary.packetsSent || summary.packetsFailed ||
      summary.copiesSent || summary.copyAlerts || summary.failed
    ) {
      console.log(
        `[contract-tail] welcome emails sent ${summary.invited}, still failing ${summary.inviteFailed}, paper tails finished ${summary.tailsRetried}, welcome packets sent ${summary.packetsSent}, still failing ${summary.packetsFailed}, signed copies sent ${summary.copiesSent}, copy alerts ${summary.copyAlerts}, errors ${summary.failed}`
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
  console.log('[contract-tail] worker started (every 15 min: welcome email retries, paper completion retries, welcome packet retries, signed copy checks)');
}

module.exports = {
  start,
  runOnce,
  inviteRetryDue,
  inviteBackoffMs,
  welcomePacketRetryFilter,
  copyAlertFilter,
  MAX_INVITE_FAILURES,
  WELCOME_PACKET_RETRY_WINDOW_MS,
  COPY_ALERT_AFTER_MS,
  _deps: deps,
};
