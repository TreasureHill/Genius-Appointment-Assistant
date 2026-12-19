const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const env = require('../../config/env');
const { contractError } = require('./errors');

// The magic "set up your payment" link (design §4.5). A signed, time-limited
// JWT that logs the homeowner straight in to the portal pay page — no
// password needed — so paying can be one click from the welcome email.
//
//   token  = HS256 JWT, env.portal.jwtSecret, aud 'paylink', iss 'genius',
//            sub = PortalUser id, cid = contract id, tv = user.tokenVersion,
//            pw = 1 when the user already had a password when the link was
//            issued, jti random. Expires after Setting.alarm.payLinkTtlDays.
//   url    = `${appUrl}/portal/pay?contract=<id>#t=<token>` — the token rides
//            in the FRAGMENT, so it never reaches server or proxy logs (same
//            rule as the set-password links in portalTokens).
//   verify = aud / iss / exp, the PortalUser exists and is not disabled, the
//            contract is one of theirs and still awaiting its first payment
//            (anything else answers link_not_needed: the page offers sign-in,
//            §5.4 of docs/clients-portal-design.md), and the tokenVersion
//            matches. The one
//            tolerated difference: a link issued BEFORE the user had any
//            password stays valid across the password set made with the
//            INVITE link (tokenVersion +1 and PortalUser.passwordSetVia ===
//            'invite', written by portalTokens.consumeToken), so clicking
//            "create your password" first does not kill the payment button in
//            the same welcome email. A password set through "Forgot password"
//            (passwordSetVia 'reset') is the homeowner locking the account
//            down, so it revokes every outstanding link at once — as does any
//            further bump.
//   session = POST /auth/paylink starts a PAY-scoped portal session
//            (middleware/portalAuth): checkout and its status only, no billing
//            portal, documents or settings until a password exists.
//
// emails.payUrl(contractId) stays the password-protected pay page; this
// module's payNowUrl is the magic one. Tokens are never logged or stored:
// events carry the recipient emails only. A token travels in exactly one
// email kind, 'pay_link', which emails.js lists as personal (To one user, no
// BCC to the internal contracts inbox) — it is never put into any other kind.
//
// Owner: S3 (tests: contractPaylink.test.js). Models and the sibling modules
// are required lazily (and swappable through _deps) so the pure parts load
// without mongoose models and without portalTokens ↔ paylink cycles.

const AUDIENCE = 'paylink';
const ISSUER = 'genius';
const DEFAULT_TTL_DAYS = 14;
const MIN_TTL_DAYS = 1;
const MAX_TTL_DAYS = 90;
// A JWT for this payload is ~250 chars; anything far outside that is noise.
const MIN_TOKEN_LENGTH = 40;
const MAX_TOKEN_LENGTH = 2000;

const deps = {
  loadPortalUser: (id) => require('../../models/PortalUser').findById(id).lean(),
  // Only the status: a pay link is accepted while awaiting_payment alone.
  loadContract: (id) => require('../../models/AlarmContract').findById(id).select('status').lean(),
  AlarmContract: () => require('../../models/AlarmContract'),
  getSetting: () => require('../../models/Setting').getSingleton(),
  portalTokens: () => require('./portalTokens'),
  emails: () => require('./emails'),
  logContractEvent: (ev) => require('./eventLogger').logContractEvent(ev),
  now: () => new Date(),
};

const idStr = (v) => (v == null ? '' : String((v && v._id) || v));
const plainObj = (doc) => (doc && typeof doc.toObject === 'function' ? doc.toObject() : doc);

/** TTL in whole days, clamped to 1..90; anything unusable → 14 (pure). */
function clampTtlDays(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TTL_DAYS;
  return Math.min(MAX_TTL_DAYS, Math.max(MIN_TTL_DAYS, Math.round(n)));
}

const invalid = (message = 'This payment link is invalid or has expired') => contractError('invalid_token', message);

/**
 * Sign a pay link token (pure apart from the clock and the random jti).
 * @param {{userId: string|object, contractId: string|object, tokenVersion?: number, ttlDays?: number, hadPassword?: boolean}} a
 * @returns {string} JWT
 */
function signPayLink({ userId, contractId, tokenVersion = 0, ttlDays = DEFAULT_TTL_DAYS, hadPassword = false }) {
  const sub = idStr(userId);
  const cid = idStr(contractId);
  if (!sub || !cid) throw contractError('validation_failed', 'userId and contractId are required');
  const days = clampTtlDays(ttlDays);
  const iat = Math.floor(deps.now().getTime() / 1000);
  return jwt.sign(
    { sub, cid, tv: Number(tokenVersion) || 0, pw: hadPassword ? 1 : 0, jti: crypto.randomBytes(8).toString('hex'), iat },
    env.portal.jwtSecret,
    { algorithm: 'HS256', audience: AUDIENCE, issuer: ISSUER, expiresIn: days * 24 * 60 * 60 }
  );
}

/**
 * Decode + check the signature, audience, issuer and expiry (no DB).
 * @returns {{sub: string, cid: string, tv: number, pw: number, iat: number, exp: number}}
 * @throws invalid_token
 */
function decodePayLink(token) {
  if (typeof token !== 'string' || token.length < MIN_TOKEN_LENGTH || token.length > MAX_TOKEN_LENGTH) throw invalid();
  let claims;
  try {
    claims = jwt.verify(token, env.portal.jwtSecret, {
      algorithms: ['HS256'],
      audience: AUDIENCE,
      issuer: ISSUER,
      clockTimestamp: Math.floor(deps.now().getTime() / 1000),
    });
  } catch (err) {
    throw invalid(err && err.name === 'TokenExpiredError' ? 'This payment link has expired' : undefined);
  }
  if (!claims || typeof claims.sub !== 'string' || typeof claims.cid !== 'string' || !claims.sub || !claims.cid) throw invalid();
  return { sub: claims.sub, cid: claims.cid, tv: Number(claims.tv) || 0, pw: claims.pw ? 1 : 0, iat: Number(claims.iat) || 0, exp: Number(claims.exp) || 0 };
}

/**
 * Verify a pay link end to end: token, then the PortalUser behind it, then
 * the contract's status. The status check comes last on purpose: only a
 * genuine, unrevoked link of this user learns that its contract moved on.
 * @param {string} token
 * @returns {Promise<{userId: string, contractId: string, tokenVersion: number, user: object, contractStatus: string}>}
 * @throws invalid_token (bad signature / aud / iss, expired, unknown or disabled
 *   user, contract not theirs or gone, tokenVersion revoked) |
 *   link_not_needed {status: 409, contractStatus} (the contract is no longer
 *   awaiting its first payment: paid, cancelled, replaced …)
 */
async function verifyPayLink(token) {
  const claims = decodePayLink(token);
  let user = null;
  try {
    user = plainObj(await deps.loadPortalUser(claims.sub));
  } catch (err) {
    // A malformed id inside the claim is a bad token. Anything else (the
    // database is down) is our problem and must surface as a 5xx the page
    // can retry — never as "this link has expired".
    if (err && err.name === 'CastError') throw invalid();
    throw err;
  }
  if (!user || user.disabled) throw invalid();
  const current = Number(user.tokenVersion) || 0;
  // The single tolerated bump: the password set with the INVITE link after
  // this pay link went out (the two links of one welcome email). A reset is
  // never tolerated — see the header.
  const invitePasswordSet =
    claims.pw === 0 &&
    current === claims.tv + 1 &&
    user.passwordSetVia === 'invite' &&
    Boolean(user.passwordHash) &&
    user.passwordSetAt &&
    new Date(user.passwordSetAt).getTime() >= claims.iat * 1000 - 1000;
  if (current !== claims.tv && !invitePasswordSet) throw invalid('This payment link was replaced. Please log in to continue.');
  if (!(user.contracts || []).some((c) => idStr(c) === claims.cid)) throw invalid();
  let contract = null;
  try {
    contract = plainObj(await deps.loadContract(claims.cid));
  } catch (err) {
    if (err && err.name === 'CastError') throw invalid();
    throw err;
  }
  if (!contract) throw invalid();
  if (contract.status !== 'awaiting_payment') {
    // errors.js does not know this code (portal-only): the HTTP status is
    // set here, the contract's own status travels as contractStatus.
    throw contractError('link_not_needed', 'This payment link is no longer needed. Sign in to see your account.', {
      status: 409,
      contractStatus: String(contract.status || ''),
    });
  }
  return { userId: String(user._id), contractId: claims.cid, tokenVersion: current, user, contractStatus: contract.status };
}

/**
 * The magic pay URL for one portal user of a contract (pure apart from the token).
 * @param {object} contract  needs _id
 * @param {object} portalUser needs _id, tokenVersion, passwordHash
 * @param {{ttlDays?: number}} [opts]
 * @returns {string}
 */
function payNowUrl(contract, portalUser, { ttlDays = DEFAULT_TTL_DAYS } = {}) {
  const token = signPayLink({
    userId: idStr(portalUser),
    contractId: idStr(contract),
    tokenVersion: portalUser && portalUser.tokenVersion,
    hadPassword: Boolean(portalUser && portalUser.passwordHash),
    ttlDays,
  });
  return `${env.appUrl}/portal/pay?contract=${encodeURIComponent(idStr(contract))}#t=${encodeURIComponent(token)}`;
}

/** Setting.alarm.payLinkTtlDays (default 14); a settings hiccup falls back to the default. */
async function configuredTtlDays() {
  try {
    const s = plainObj(await deps.getSetting());
    return clampTtlDays(s && s.alarm && s.alarm.payLinkTtlDays);
  } catch {
    return DEFAULT_TTL_DAYS;
  }
}

/**
 * Issue (and by default email) a personal pay link to every portal user of a
 * contract that is awaiting its first payment. Upserts the portal users
 * first, so a purchaser added after signing gets one too. Emails kind
 * 'pay_link' only (one per user, personal link — see the header), then bumps
 * payLink.sentCount / lastSentAt and logs one 'paylink_sent' event (emails
 * only, never the token). Never throws for an email failure.
 * `skipped`: 'package_missing' | 'not_awaiting_payment' | 'no_recipient' (no
 * portal user with an email, or every one of them disabled).
 * @param {string|object} contractId
 * @param {{actor?: string, actorName?: string, send?: boolean}} [opts]
 * @returns {Promise<{urls: Array<{email: string, url: string}>, sent: number, skipped?: string,
 *   results: Array<{email: string, ok: boolean, error?: string}>}>}
 * @throws not_found
 */
async function issuePayLinksForContract(contractId, { actor = 'user', actorName = '', send = true } = {}) {
  const AlarmContract = deps.AlarmContract();
  const c = await AlarmContract.findById(idStr(contractId)).lean();
  if (!c) throw contractError('not_found', 'Contract not found');
  if (c.needsAttention) return { urls: [], sent: 0, skipped: 'package_missing', results: [] };
  if (c.status !== 'awaiting_payment') return { urls: [], sent: 0, skipped: 'not_awaiting_payment', results: [] };

  const ttlDays = await configuredTtlDays();
  const users = await deps.portalTokens().upsertPortalUsersForContract(c);
  const urls = [];
  const results = [];
  const emails = send ? deps.emails() : null;
  for (const u of users) {
    if (!u) continue;
    if (u.disabled) {
      results.push({ email: u.email, ok: false, error: 'disabled' });
      continue;
    }
    if (!String(u.email || '').trim()) continue;
    const url = payNowUrl(c, u, { ttlDays });
    urls.push({ email: u.email, url });
    if (!send) continue;
    try {
      // 'pay_link' and nothing else: it is the one kind emails.js keeps
      // personal. An unknown kind is reported as a failure, never worked
      // around by putting the token into another email.
      const r = await emails.sendContractEmail({
        contract: c,
        kind: 'pay_link',
        to: u.email,
        data: { payLinkUrl: url, recipientName: u.name || '', ttlDays },
        actor,
        actorName,
      });
      results.push(r && r.ok ? { email: u.email, ok: true } : { email: u.email, ok: false, error: (r && (r.error || r.skipped)) || 'send_failed' });
    } catch (err) {
      results.push({ email: u.email, ok: false, error: err.message });
    }
  }
  // Nobody to send to: say so, instead of a silent "sent 0".
  if (!urls.length) return { urls, sent: 0, skipped: 'no_recipient', results };

  const sent = results.filter((r) => r.ok).length;
  const now = deps.now();
  if (sent > 0) {
    await AlarmContract.updateOne({ _id: c._id }, { $inc: { 'payLink.sentCount': 1 }, $set: { 'payLink.lastSentAt': now } });
  }
  // emails.js logs one 'paylink_sent' per pay_link email it sends (its
  // EVENT_TYPE_FOR_KIND map); the summary line below is only for the path it
  // does not see: links handed to staff (send:false).
  const mapped = Boolean(emails && emails.EVENT_TYPE_FOR_KIND && emails.EVENT_TYPE_FOR_KIND.pay_link === 'paylink_sent');
  const alreadyLogged = send && mapped;
  if (!alreadyLogged && (sent > 0 || (!send && urls.length))) {
    const who = (send ? results.filter((r) => r.ok) : urls).map((r) => r.email);
    await deps.logContractEvent({
      contract: c,
      type: 'paylink_sent',
      actor,
      actorName,
      message: send
        ? `Payment set-up link sent to ${who.join(', ')} (valid ${ttlDays} day${ttlDays === 1 ? '' : 's'})`
        : `Payment set-up link generated for ${who.join(', ')} (valid ${ttlDays} day${ttlDays === 1 ? '' : 's'})`,
      meta: { emails: who, sent: send ? sent : 0, ttlDays },
    });
  }
  return { urls, sent, results };
}

module.exports = {
  AUDIENCE,
  ISSUER,
  DEFAULT_TTL_DAYS,
  MIN_TTL_DAYS,
  MAX_TTL_DAYS,
  clampTtlDays,
  signPayLink,
  decodePayLink,
  verifyPayLink,
  payNowUrl,
  issuePayLinksForContract,
  _deps: deps,
};
