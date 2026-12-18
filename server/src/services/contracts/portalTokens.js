const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { contractError } = require('./errors');
const { hasSignedPackage } = require('./offer');

// Homeowner portal accounts and their single-use links.
//  - tokens: randomBytes(32) base64url; only sha256 hex is stored
//  - invite (set password) lasts 7 days, reset 1 hour; issuing a new one
//    replaces the old
//  - consuming is one findOneAndUpdate({tokenHash, tokenPurpose,
//    tokenExpiresAt > now}) that sets the password, clears the token and
//    bumps tokenVersion (logs out every other session)
//  - links carry the token in the URL FRAGMENT (#t=…), never a query string,
//    so it never reaches server or proxy logs (emails.setPasswordUrl)
//
// Owner: emails/portal-accounts track (tests: contractPortalTokens.test.js). The pure
// helpers were shipped by the foundation. Monitoring v3 (S4): the welcome
// waits for a signed plan of any kind (offer.hasSignedPackage: catalog,
// frozen price table or a custom c_ plan), a restart links existing accounts
// to the new agreement (linkExistingUsers) and inviteUrlFor hands out a fresh
// set-password link that continues to a portal page (setup reminders).

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RESET_TTL_MS = 60 * 60 * 1000;
const MIN_PASSWORD_LENGTH = 10;
const BCRYPT_COST = 12;

/** @returns {string} 43-char base64url */
function generateToken() {
  return crypto.randomBytes(32).toString('base64url');
}

/** @returns {string} sha256 hex */
function hashToken(raw) {
  return crypto.createHash('sha256').update(String(raw || '')).digest('hex');
}

/** "jane.doe@example.com" → "j***@example.com" (token-info, logs). */
function maskEmail(email) {
  const [user, domain] = String(email || '').split('@');
  if (!domain) return '';
  return `${user.slice(0, 1)}***@${domain}`;
}

// Longest password we accept. bcrypt only looks at the first 72 bytes; the
// cap just stops someone posting megabytes into a deliberately slow hash.
const MAX_PASSWORD_LENGTH = 200;
const PURPOSES = ['invite', 'reset'];

// Models are required lazily (and can be swapped by tests through _deps) so the
// pure helpers load without mongoose models being registered.
const deps = {
  PortalUser: () => require('../../models/PortalUser'),
  AlarmContract: () => require('../../models/AlarmContract'),
  ContractDocument: () => require('../../models/ContractDocument'),
  emails: () => require('./emails'),
  logContractEvent: (ev) => require('./eventLogger').logContractEvent(ev),
  // Settings for the welcome email's pay link (payLinkOnSign, payLinkTtlDays).
  // Only read over a live connection: without one (tests, a blip) the
  // defaults apply instead of a 10 s mongoose buffering wait.
  getSetting: async () => {
    const mongoose = require('mongoose');
    if (mongoose.connection.readyState !== 1) return null;
    return require('../../models/Setting').getSingleton();
  },
  // The magic "set up your payment" link (services/contracts/paylink.js).
  payNowUrl: (contract, user, opts) => require('./paylink').payNowUrl(contract, user, opts),
  now: () => new Date(),
};

const ttlFor = (purpose) => (purpose === 'reset' ? RESET_TTL_MS : INVITE_TTL_MS);
const normEmail = (e) => String(e || '').trim().toLowerCase();
const idStr = (v) => String((v && v._id) || v || '');

// The portal password also unlocks the alarm codes (§4.3), so besides the
// length it may not be one of the first things an attacker tries. Compared in
// lower case, with and without trailing symbols ("qwertyuiop!"). Short on
// purpose: the 10-character minimum already rules out most published lists;
// runs (1234567890, abcdefghij, keyboard rows), repeats and "password" with
// digits are caught by rule below rather than listed.
const COMMON_PASSWORDS = new Set([
  '123456789a', 'a123456789', '12345678910', '1q2w3e4r5t', 'q1w2e3r4t5', '1qaz2wsx3edc', 'qazwsxedc123',
  'qwerty1234', 'qwerty12345', 'qwerty123456', 'asdf123456', 'asdfgh1234', 'zxcvbnm123', 'abcd123456',
  'abc1234567', 'abcdefg123', 'iloveyou12', 'iloveyou123', 'welcome123', 'welcome1234', 'letmein123',
  'changeme123', 'trustno1234', 'football123', 'baseball123', 'princess123', 'sunshine123', 'superman123',
  'starwars123', 'monkey12345', 'dragon12345', 'master12345', 'shadow12345', 'computer123', 'whatever123',
  'mypassword', 'mypassword1', 'mypassword123', 'secret1234', 'secret12345', 'helloworld', 'helloworld1',
  'helloworld123', 'administrator', 'alarmsystem', 'alarmsystem1', 'homesecurity', 'securityalarm',
]);
const KEY_ROWS = ['`1234567890-=', 'qwertyuiop[]\\', "asdfghjkl;'", 'zxcvbnm,./'];
const PASSWORD_WORD_RE = /^p[a@4][s$5]{2}(?:w|vv)[o0]rd[\d\W_]*$/u; // "password", "P@ssw0rd2027!"

// One block of 1-4 characters over and over ("aaaaaaaaaa", "1212121212").
function isRepeat(s) {
  const chars = Array.from(s);
  for (let k = 1; k <= 4 && k < chars.length; k += 1) {
    if (chars.every((ch, i) => ch === chars[i % k])) return true;
  }
  return false;
}

// Consecutive letters or digits up or down (9 wraps to 0), or a stretch of
// one keyboard row either way.
function isRun(s) {
  const codes = Array.from(s).map((ch) => ch.codePointAt(0));
  if (codes.length < 3) return false;
  if (KEY_ROWS.some((row) => row.includes(s) || Array.from(row).reverse().join('').includes(s))) return true;
  const isDigit = (c) => c >= 48 && c <= 57;
  const step = (a, b) => {
    if (isDigit(a) && isDigit(b) && Math.abs(b - a) === 9) return b < a ? 1 : -1; // 9→0, 0→9
    return b - a;
  };
  const first = step(codes[0], codes[1]);
  if (first !== 1 && first !== -1) return false;
  for (let i = 1; i < codes.length - 1; i += 1) if (step(codes[i], codes[i + 1]) !== first) return false;
  return true;
}

const lettersAndDigits = (s) => s.replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * Password rules (pure), for NEW passwords only (logging in never checks
 * them, so nobody is forced to change an existing password):
 *  - MIN_PASSWORD_LENGTH to MAX_PASSWORD_LENGTH characters
 *  - not one character or a short block repeated
 *  - not a simple run (1234567890, abcdefghij, qwertyuiop)
 *  - not a common password, nor "password" with digits or symbols
 *  - not containing the account's email address, or the part before the @
 *    when that has 4 or more letters and digits (pass `email`)
 * Throws weak_password (validation_failed when too long), field 'password'.
 * @param {string} password
 * @param {{email?: string}} [opts]
 * @returns {string}
 */
function assertPasswordOk(password, { email = '' } = {}) {
  const pw = typeof password === 'string' ? password : '';
  const weak = (message) => contractError('weak_password', message, { field: 'password' });
  if (pw.length < MIN_PASSWORD_LENGTH) throw weak(`Use at least ${MIN_PASSWORD_LENGTH} characters`);
  if (pw.length > MAX_PASSWORD_LENGTH) {
    throw contractError('validation_failed', `Use at most ${MAX_PASSWORD_LENGTH} characters`, { field: 'password' });
  }
  const lower = pw.trim().toLowerCase();
  const core = lower.replace(/[^\p{L}\p{N}]+$/u, '');
  if (isRepeat(pw.toLowerCase()) || isRepeat(lower) || isRepeat(core)) {
    throw weak('Choose a password that is not one character or a short pattern repeated');
  }
  if (isRun(lower) || (core.length >= MIN_PASSWORD_LENGTH - 2 && isRun(core))) {
    throw weak('Choose a password that is not a simple run of letters, numbers or keys');
  }
  if (COMMON_PASSWORDS.has(lower) || COMMON_PASSWORDS.has(core) || PASSWORD_WORD_RE.test(lower)) {
    throw weak('That is one of the most common passwords. Choose one that is harder to guess');
  }
  const address = normEmail(email);
  if (address) {
    const squashed = lettersAndDigits(lower);
    const whole = lettersAndDigits(address);
    const local = lettersAndDigits(address.split('@')[0] || '');
    if (lower.includes(address) || (whole.length >= 4 && squashed.includes(whole)) || (local.length >= 4 && squashed.includes(local))) {
      throw weak('Choose a password that does not contain your email address');
    }
  }
  return pw;
}

/**
 * Store a fresh token on the user (replacing any previous one) and return the
 * RAW token for the email link.
 * @param {object} user PortalUser doc
 * @param {'invite'|'reset'} purpose
 * @returns {Promise<string>}
 */
async function issueToken(user, purpose) {
  if (!PURPOSES.includes(purpose)) throw contractError('validation_failed', `Unknown token purpose ${purpose}`);
  if (!user || !user._id) throw contractError('not_found', 'Portal user not found');
  const raw = generateToken();
  const fields = {
    tokenHash: hashToken(raw),
    tokenPurpose: purpose,
    tokenExpiresAt: new Date(deps.now().getTime() + ttlFor(purpose)),
  };
  await deps.PortalUser().updateOne({ _id: user._id }, { $set: fields });
  Object.assign(user, fields); // keep the caller's copy in step
  return raw;
}

// The live-token filter. `purpose` may be one purpose, a list, or omitted.
function tokenFilter(raw, purpose, now) {
  const purposes = purpose == null ? PURPOSES : (Array.isArray(purpose) ? purpose : [purpose]).filter((p) => PURPOSES.includes(p));
  return {
    tokenHash: hashToken(raw),
    tokenPurpose: { $in: purposes },
    tokenExpiresAt: { $gt: now },
    disabled: { $ne: true },
  };
}

const plausibleToken = (raw) => typeof raw === 'string' && raw.length >= 20 && raw.length <= 200;

/**
 * Look a token up without consuming it (POST /api/portal/auth/token-info).
 * @param {string} raw
 * @param {'invite'|'reset'} [purpose] any when omitted
 * @returns {Promise<{valid: boolean, purpose?: 'invite'|'reset', emailMasked?: string, user?: object}>}
 */
async function peekToken(raw, purpose) {
  if (!plausibleToken(raw)) return { valid: false };
  const user = await deps.PortalUser().findOne(tokenFilter(raw, purpose, deps.now()));
  if (!user) return { valid: false };
  return { valid: true, purpose: user.tokenPurpose, emailMasked: maskEmail(user.email), user };
}

/**
 * Consume a token and set the password (atomic, single use). Records HOW the
 * password was set (passwordSetVia = the consumed token's purpose): paylink.
 * verifyPayLink tolerates the tokenVersion bump of an 'invite' set only, so a
 * "Forgot password" reset always revokes outstanding pay links.
 * @param {string} raw
 * @param {'invite'|'reset'|Array<'invite'|'reset'>} purpose
 * @param {string} password  must pass assertPasswordOk, including the rule
 *   against the account's own email address
 * @returns {Promise<object>} the updated PortalUser doc (tokenVersion bumped)
 * @throws weak_password | invalid_token (unknown, expired, used, wrong purpose)
 */
async function consumeToken(raw, purpose, password) {
  assertPasswordOk(password);
  if (!plausibleToken(raw)) throw contractError('invalid_token', 'This link is invalid or has expired');
  const purposes = (purpose == null ? PURPOSES : Array.isArray(purpose) ? purpose : [purpose]).filter((p) => PURPOSES.includes(p));
  // Read the link's owner once so the password can be checked against their
  // email. This is not the claim: the compare-and-set below still decides
  // whether the link is used, so a link used in between fails there.
  const owner = await deps.PortalUser().findOne(tokenFilter(raw, purposes, deps.now()));
  if (!owner) throw contractError('invalid_token', 'This link is invalid or has expired');
  const pw = assertPasswordOk(password, { email: owner.email });
  // Hash first: the findOneAndUpdate below is what makes the token
  // single-use, so nothing slow may sit between "token valid" and "consumed".
  const passwordHash = await hashPassword(pw);
  const now = deps.now();
  // One compare-and-set per accepted purpose (the filter pins the purpose, so
  // the write that wins knows which link it consumed and can record it in
  // the same atomic update). A token has exactly one purpose, so at most one
  // of these matches; the usual case needs one query.
  let user = null;
  for (const p of purposes) {
    user = await deps.PortalUser().findOneAndUpdate(
      tokenFilter(raw, p, now),
      {
        $set: {
          passwordHash,
          passwordSetAt: now,
          passwordSetVia: p,
          tokenHash: null,
          tokenPurpose: null,
          tokenExpiresAt: null,
          // Proving control of the inbox clears a lockout too.
          failedLogins: 0,
          lockedUntil: null,
        },
        $inc: { tokenVersion: 1 },
      },
      { new: true }
    );
    if (user) break;
  }
  if (!user) throw contractError('invalid_token', 'This link is invalid or has expired');
  return user;
}

/** bcryptjs hash (cost 12). @returns {Promise<string>} */
async function hashPassword(password) {
  return bcrypt.hash(String(password), BCRYPT_COST);
}

/** @returns {Promise<boolean>} false for users with no password yet */
async function verifyPassword(user, password) {
  if (!user || !user.passwordHash || typeof password !== 'string' || !password) return false;
  if (password.length > MAX_PASSWORD_LENGTH) return false;
  try {
    return await bcrypt.compare(password, user.passwordHash);
  } catch {
    return false;
  }
}

/**
 * Unique signer emails of a contract with the name(s) that go with each
 * (pure). Couples sharing an inbox share one account: "Jane Doe and John Doe".
 * Purchasers marked signs:false are left out unless nobody signs.
 * @returns {Array<{email: string, name: string}>}
 */
function portalAccountsFor(contract) {
  const withEmail = ((contract && contract.purchasers) || []).filter((p) => p && normEmail(p.email));
  const signers = withEmail.filter((p) => p.signs !== false);
  const byEmail = new Map();
  for (const p of signers.length ? signers : withEmail) {
    const email = normEmail(p.email);
    if (!byEmail.has(email)) byEmail.set(email, []);
    const name = String(p.name || '').trim();
    if (name && !byEmail.get(email).includes(name)) byEmail.get(email).push(name);
  }
  return [...byEmail].map(([email, names]) => ({ email, name: names.join(' and ') }));
}

/**
 * One PortalUser per unique signer email on the contract (upsert by email,
 * $addToSet the contract). Purchasers with no email are skipped.
 * @param {object} contract
 * @returns {Promise<object[]>} PortalUser docs
 */
async function upsertPortalUsersForContract(contract) {
  const PortalUser = deps.PortalUser();
  const users = [];
  for (const { email, name } of portalAccountsFor(contract)) {
    const op = () =>
      PortalUser.findOneAndUpdate(
        { email },
        { $setOnInsert: { email, name }, $addToSet: { contracts: contract._id } },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
    let u;
    try {
      u = await op();
    } catch (err) {
      // Two completions racing on a brand-new email: one upsert wins the
      // unique index, the other retries as a plain update.
      if (err && err.code === 11000) u = await op();
      else throw err;
    }
    if (u && !u.name && name) {
      await PortalUser.updateOne({ _id: u._id, name: '' }, { $set: { name } });
      u.name = name;
    }
    users.push(u);
  }
  return users;
}

/**
 * Start again (§3.6): when a new agreement goes out to the same household,
 * every EXISTING portal account whose email is a signer's gets the contract
 * added, so the portal shows "New agreement to sign". Nobody gets a new
 * account here (upsertPortalUsersForContract does that at completion), so a
 * changed signer email never opens a stranger's account early.
 * @param {object|string} contract lean contract with purchasers, or its id
 * @returns {Promise<{emails: string[], matched: number, modified: number}>}
 */
async function linkExistingUsers(contract) {
  let c = contract && typeof contract === 'object' && Array.isArray(contract.purchasers) ? contract : null;
  if (!c) c = await deps.AlarmContract().findById(idStr(contract)).select('purchasers').lean();
  if (!c || !c._id) return { emails: [], matched: 0, modified: 0 };
  const emails = portalAccountsFor(c).map((a) => a.email);
  if (!emails.length) return { emails, matched: 0, modified: 0 };
  const r = await deps.PortalUser().updateMany({ email: { $in: emails } }, { $addToSet: { contracts: c._id } });
  return {
    emails,
    matched: Number((r && (r.matchedCount != null ? r.matchedCount : r.n)) || 0),
    modified: Number((r && (r.modifiedCount != null ? r.modifiedCount : r.nModified)) || 0),
  };
}

/**
 * A fresh set-password link for a portal user who has no password yet (setup
 * reminders, the pay page's "email me a link to my account"): issues an
 * invite token (replacing any earlier one, 7 days) and returns the fragment
 * URL. `next` is the portal path to open once the password is set
 * ('/setup?contract=<id>'); anything that is not a portal path is dropped by
 * emails.setPasswordUrl.
 * @param {object} user PortalUser doc
 * @param {{next?: string}} [opts]
 * @returns {Promise<string>}
 */
async function inviteUrlFor(user, { next = '' } = {}) {
  const raw = await issueToken(user, 'invite');
  return deps.emails().setPasswordUrl(raw, 'invite', { next });
}

// The signed agreement as an email attachment (null when not stored yet).
async function signedAttachment(c) {
  const ContractDocument = deps.ContractDocument();
  const q = c.documents && c.documents.signed ? { _id: c.documents.signed } : { contract: c._id, kind: 'agreement_signed' };
  const doc = await ContractDocument.findOne(q).sort({ createdAt: -1 }).lean();
  if (!doc || !doc.data) return null;
  const content = Buffer.isBuffer(doc.data) ? doc.data : Buffer.from(doc.data.buffer || doc.data);
  return {
    filename: `${c.number || 'agreement'}-signed.pdf`,
    content,
    contentType: doc.contentType || 'application/pdf',
  };
}

/**
 * Welcome email(s) after signing. Claims contract.portal.invitedAt (unless
 * force), upserts portal users, and sends one 'welcome' email PER USER (each
 * link is personal): users without a password get an invite token link
 * (emails.setPasswordUrl), users with one get a log-in link. While the
 * contract is awaiting its first payment and Setting.alarm.payLinkOnSign is
 * on, every user's email also carries data.payLinkUrl — the personal magic
 * pay link (paylink.payNowUrl, TTL Setting.alarm.payLinkTtlDays) — and the
 * contract's payLink.sentCount / lastSentAt + one 'paylink_sent' event record
 * that it went out. The signed agreement PDF (ContractDocument
 * agreement_signed) is attached. Bumps portal.inviteCount. Never throws for
 * email failures (reported per user). When nothing could go out only because
 * Resend is not configured (every result 'resend_not_configured': Alarm
 * Monitoring email has no other route) the run is not counted as a failure
 * (portal.inviteFailures drives the tail worker's backoff and its give-up),
 * and a forced run gives invitedAt back too, so the welcome goes out on the
 * tail worker's first pass once Resend is set up.
 * @param {object} contract
 * @param {{actor?: string, user?: string, force?: boolean}} [opts]
 *        force:true = admin "Resend invite" (ignores the invitedAt claim, new tokens)
 * A stored signed PDF that cannot be loaded holds every welcome (error
 * 'no_signed_pdf' per user, counted as a failed run): the welcome never goes
 * without the copy (§7.5).
 * @returns {Promise<{sent: number, skipped?: 'already_invited'|'package_missing',
 *   results: Array<{email: string, ok: boolean, messageId?: string, attached?: boolean, error?: string}>}>}
 */
async function inviteContractUsers(contract, { actor = 'system', user = '', force = false } = {}) {
  const AlarmContract = deps.AlarmContract();
  const c = await AlarmContract.findById(idStr(contract)).lean();
  if (!c) throw contractError('not_found', 'Contract not found');
  // Any signed plan counts (a custom c_ plan or a catalog plan removed from
  // Settings since): the catalog alone would hold their welcome forever.
  if (!hasSignedPackage(c) || c.needsAttention) return { sent: 0, skipped: 'package_missing', results: [] };

  let alarm = {};
  try {
    const setting = await deps.getSetting();
    alarm = (setting && setting.alarm) || {};
  } catch (err) {
    console.warn('[contracts] settings unavailable for the welcome email, using defaults', err.message);
  }
  const withPayLink = alarm.payLinkOnSign !== false && c.status === 'awaiting_payment';
  const payLinkSentTo = [];

  const now = deps.now();
  const priorInvitedAt = (c.portal && c.portal.invitedAt) || null;
  if (force) {
    await AlarmContract.updateOne({ _id: c._id }, { $set: { 'portal.invitedAt': now } });
  } else {
    // The claim: whoever flips invitedAt from null sends; replays and the
    // poller's completion retries see it set and stop here.
    const claimed = await AlarmContract.findOneAndUpdate(
      { _id: c._id, 'portal.invitedAt': null },
      { $set: { 'portal.invitedAt': now } },
      { new: true, projection: { _id: 1 } }
    ).lean();
    if (!claimed) return { sent: 0, skipped: 'already_invited', results: [] };
  }

  const results = [];
  try {
    const users = await upsertPortalUsersForContract(c);
    let attachment = null;
    try {
      attachment = await signedAttachment(c);
    } catch (err) {
      console.warn('[contracts] signed agreement not attached', String(c._id), err.message);
    }
    // §7.5: the welcome never goes without the signed copy. A stored PDF that
    // cannot be loaded right now fails this run for every user (the claim is
    // given back below and the tail worker retries with its back-off); an
    // agreement with no stored PDF at all (older ones) still gets its welcome.
    const copyMissing = Boolean(c.documents && c.documents.signed) && !attachment;
    if (copyMissing) console.warn('[contracts] welcome email held: the signed agreement could not be loaded', String(c._id));
    const emails = deps.emails();
    for (const u of users) {
      if (!u || u.disabled) {
        if (u) results.push({ email: u.email, ok: false, error: 'disabled' });
        continue;
      }
      if (copyMissing) {
        results.push({ email: u.email, ok: false, error: 'no_signed_pdf' });
        continue;
      }
      try {
        const hasPassword = Boolean(u.passwordHash);
        const actionUrl = hasPassword
          ? emails.portalUrl(c.status === 'awaiting_payment' ? `/pay?contract=${encodeURIComponent(String(c._id))}` : '/')
          : emails.setPasswordUrl(await issueToken(u, 'invite'), 'invite');
        const data = { actionUrl, hasPassword, recipientName: u.name || '' };
        if (withPayLink) {
          try {
            data.payLinkUrl = deps.payNowUrl(c, u, { ttlDays: alarm.payLinkTtlDays });
          } catch (err) {
            console.warn('[contracts] pay link not added to the welcome email', String(c._id), err.message);
          }
        }
        const r = await emails.sendContractEmail({
          contract: c,
          kind: 'welcome',
          to: u.email,
          data,
          attachments: attachment ? [attachment] : undefined,
          actor,
          actorName: user,
        });
        if (r.ok && data.payLinkUrl) payLinkSentTo.push(u.email);
        // messageId and attached feed documents.copies (envelopeSync.recordCopies).
        results.push(
          r.ok
            ? { email: u.email, ok: true, messageId: String(r.messageId || ''), attached: Boolean(attachment) }
            : { email: u.email, ok: false, error: r.error || r.skipped || 'send_failed' }
        );
      } catch (err) {
        results.push({ email: u.email, ok: false, error: err.message });
      }
    }
  } catch (err) {
    // Couldn't even get as far as sending: release the claim so a retry or
    // the admin button can try again, then report.
    if (!force) await AlarmContract.updateOne({ _id: c._id, 'portal.invitedAt': now }, { $set: { 'portal.invitedAt': null } });
    throw err;
  }

  const sent = results.filter((r) => r.ok).length;
  const priorFailures = (c.portal && c.portal.inviteFailures) || 0;
  const resendMissing = !sent && results.length > 0 && results.every((r) => r.error === 'resend_not_configured');
  if (sent > 0) {
    await AlarmContract.updateOne(
      { _id: c._id },
      { $inc: { 'portal.inviteCount': 1 }, $set: { 'portal.inviteFailures': 0, 'portal.lastInviteFailureAt': null } }
    );
    if (payLinkSentTo.length) {
      // Once per invite run, emails only — never the token.
      await AlarmContract.updateOne({ _id: c._id }, { $inc: { 'payLink.sentCount': 1 }, $set: { 'payLink.lastSentAt': now } });
      await deps.logContractEvent({
        contract: c,
        type: 'paylink_sent',
        actor,
        actorName: user,
        message: `Payment set-up link included in the welcome email to ${payLinkSentTo.join(', ')}`,
        meta: { emails: payLinkSentTo, sent: payLinkSentTo.length, via: 'welcome' },
      });
    }
  } else if (!force) {
    // Nothing went out (no email on file, Resend down …): give the claim back
    // so the contract shows "not invited" and Resend invite / a retry works.
    // The failure count drives the contract tail worker's backoff; Resend not
    // being configured is not a failure of this contract (see the doc).
    await AlarmContract.updateOne({ _id: c._id, 'portal.invitedAt': now }, { $set: { 'portal.invitedAt': null } });
    if (!resendMissing) {
      await AlarmContract.updateOne(
        { _id: c._id },
        { $inc: { 'portal.inviteFailures': 1 }, $set: { 'portal.lastInviteFailureAt': now } }
      );
    }
  } else if (resendMissing) {
    // A forced run that could not send at all: back to what invitedAt was.
    await AlarmContract.updateOne({ _id: c._id, 'portal.invitedAt': now }, { $set: { 'portal.invitedAt': priorInvitedAt } });
  }
  // One history line per outage, not one per automatic retry.
  if (!sent && (force || priorFailures === 0)) {
    await deps.logContractEvent({
      contract: c,
      type: 'alert',
      actor,
      actorName: user,
      message: results.length ? 'Welcome email could not be sent' : 'No purchaser email on file for the portal invite',
      meta: { results: results.map((r) => ({ email: r.email, ok: r.ok, error: r.error || '' })) },
    });
  }
  return { sent, results };
}

module.exports = {
  INVITE_TTL_MS,
  RESET_TTL_MS,
  MIN_PASSWORD_LENGTH,
  BCRYPT_COST,
  MAX_PASSWORD_LENGTH,
  generateToken,
  hashToken,
  maskEmail,
  issueToken,
  peekToken,
  consumeToken,
  hashPassword,
  verifyPassword,
  upsertPortalUsersForContract,
  linkExistingUsers,
  inviteUrlFor,
  inviteContractUsers,
  // helpers (pure) + test seam
  assertPasswordOk,
  portalAccountsFor,
  _deps: deps,
};
