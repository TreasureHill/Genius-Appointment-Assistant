const assert = require('assert');
const jwt = require('jsonwebtoken');
const { t, group, done } = require('./contractHarness')(__filename);
const env = require('../../config/env');
const paylink = require('../contracts/paylink');
const { signPortalToken, verifyPortalToken } = require('../../middleware/portalAuth');

// The magic "set up your payment" link: signing, verification (expiry,
// tampering, audience, tokenVersion revocation, the contract still awaiting
// payment) and issuing links for a contract. No database: the PortalUser
// lookup, the contract status lookup, the contract model, the portal-user
// upsert and the email sender are injected through paylink._deps.
// Every file of the suite shares one process (runContracts.js), so the real
// deps are snapshotted here and put back by the last test of this file.
const savedDeps = { ...paylink._deps };

const MS_DAY = 24 * 60 * 60 * 1000;
let clock = new Date('2026-12-01T15:00:00Z');
paylink._deps.now = () => clock;

const USER_ID = '64b0000000000000000000a1';
const CONTRACT_ID = '64b000000000000000000001';
const OTHER_CONTRACT = '64b000000000000000000002';
let users = {};
paylink._deps.loadPortalUser = async (id) => users[String(id)] || null;
// A pay link is only accepted while its contract awaits payment (§5.4).
const freshContracts = () => ({
  [CONTRACT_ID]: { _id: CONTRACT_ID, status: 'awaiting_payment' },
  [OTHER_CONTRACT]: { _id: OTHER_CONTRACT, status: 'awaiting_payment' },
});
let contracts = freshContracts();
paylink._deps.loadContract = async (id) => contracts[String(id)] || null;

function reset() {
  clock = new Date('2026-12-01T15:00:00Z');
  users = {
    [USER_ID]: { _id: USER_ID, email: 'jane@example.com', name: 'Jane', tokenVersion: 0, passwordHash: '', passwordSetAt: null, disabled: false, contracts: [CONTRACT_ID] },
  };
  contracts = freshContracts();
}
const user = () => users[USER_ID];
const decode = (token) => jwt.decode(token);

group('sign');
t('signPayLink: HS256 with aud paylink / iss genius, sub + cid + tv + jti, TTL in days', () => {
  reset();
  const token = paylink.signPayLink({ userId: USER_ID, contractId: CONTRACT_ID, tokenVersion: 3, ttlDays: 7 });
  const d = decode(token);
  assert.strictEqual(d.aud, 'paylink');
  assert.strictEqual(d.iss, 'genius');
  assert.strictEqual(d.sub, USER_ID);
  assert.strictEqual(d.cid, CONTRACT_ID);
  assert.strictEqual(d.tv, 3);
  assert.strictEqual(d.pw, 0);
  assert.match(d.jti, /^[0-9a-f]{16}$/);
  assert.strictEqual(d.exp - d.iat, 7 * 24 * 60 * 60);
  assert.strictEqual(d.iat, Math.floor(clock.getTime() / 1000));
  assert.strictEqual(jwt.decode(token, { complete: true }).header.alg, 'HS256');
  assert.ok(jwt.verify(token, env.portal.jwtSecret, { audience: 'paylink', issuer: 'genius', clockTimestamp: Math.floor(clock.getTime() / 1000) }));
});
t('two tokens for the same user differ (jti) and need both ids', () => {
  reset();
  const a = paylink.signPayLink({ userId: USER_ID, contractId: CONTRACT_ID });
  const b = paylink.signPayLink({ userId: USER_ID, contractId: CONTRACT_ID });
  assert.notStrictEqual(a, b);
  assert.throws(() => paylink.signPayLink({ userId: '', contractId: CONTRACT_ID }), (e) => e.code === 'validation_failed');
  assert.throws(() => paylink.signPayLink({ userId: USER_ID, contractId: null }), (e) => e.code === 'validation_failed');
});
t('clampTtlDays: 1..90, default 14', () => {
  assert.strictEqual(paylink.clampTtlDays(undefined), 14);
  assert.strictEqual(paylink.clampTtlDays('abc'), 14);
  assert.strictEqual(paylink.clampTtlDays(0), 14);
  assert.strictEqual(paylink.clampTtlDays(-3), 14);
  assert.strictEqual(paylink.clampTtlDays(0.4), 1);
  assert.strictEqual(paylink.clampTtlDays(365), 90);
  assert.strictEqual(paylink.clampTtlDays('30'), 30);
});
t('payNowUrl: pay page with the token in the fragment, never the query string', () => {
  reset();
  const url = paylink.payNowUrl({ _id: CONTRACT_ID }, user(), { ttlDays: 3 });
  assert.ok(url.startsWith(`${env.appUrl}/portal/pay?contract=${CONTRACT_ID}#t=`), url);
  const token = decodeURIComponent(url.split('#t=')[1]);
  assert.ok(!url.split('#')[0].includes(token));
  const d = decode(token);
  assert.strictEqual(d.cid, CONTRACT_ID);
  assert.strictEqual(d.sub, USER_ID);
  assert.strictEqual(d.exp - d.iat, 3 * 24 * 60 * 60);
});

group('verify');
t('round trip: a fresh link resolves to the user and the contract', async () => {
  reset();
  const url = paylink.payNowUrl({ _id: CONTRACT_ID }, user());
  const token = decodeURIComponent(url.split('#t=')[1]);
  const r = await paylink.verifyPayLink(token);
  assert.strictEqual(r.userId, USER_ID);
  assert.strictEqual(r.contractId, CONTRACT_ID);
  assert.strictEqual(r.tokenVersion, 0);
  assert.strictEqual(r.user.email, 'jane@example.com');
});
t('expired → invalid_token (valid one minute before, dead one minute after)', async () => {
  reset();
  const token = paylink.signPayLink({ userId: USER_ID, contractId: CONTRACT_ID, ttlDays: 14 });
  clock = new Date(clock.getTime() + 14 * MS_DAY - 60 * 1000);
  assert.ok(await paylink.verifyPayLink(token));
  clock = new Date(clock.getTime() + 2 * 60 * 1000);
  await assert.rejects(() => paylink.verifyPayLink(token), (e) => e.code === 'invalid_token' && e.status === 400 && /expired/.test(e.message));
});
t('tampered payload or signature → invalid_token', async () => {
  reset();
  const token = paylink.signPayLink({ userId: USER_ID, contractId: CONTRACT_ID });
  const [h, p, s] = token.split('.');
  // Change the contract id inside the payload, keep the original signature.
  const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
  payload.cid = OTHER_CONTRACT;
  const forged = `${h}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${s}`;
  await assert.rejects(() => paylink.verifyPayLink(forged), (e) => e.code === 'invalid_token');
  const flipped = `${h}.${p}.${s.slice(0, -2)}${s.slice(-1) === 'A' ? 'BB' : 'AA'}`;
  await assert.rejects(() => paylink.verifyPayLink(flipped), (e) => e.code === 'invalid_token');
  for (const bad of ['', 'x', null, 42, { $ne: null }, 'a'.repeat(5000)]) {
    await assert.rejects(() => paylink.verifyPayLink(bad), (e) => e.code === 'invalid_token');
  }
});
t('wrong audience: a portal session token is not a pay link, and vice versa', async () => {
  reset();
  const session = signPortalToken({ _id: USER_ID, tokenVersion: 0 });
  await assert.rejects(() => paylink.verifyPayLink(session), (e) => e.code === 'invalid_token');
  const otherAud = jwt.sign({ sub: USER_ID, cid: CONTRACT_ID, tv: 0 }, env.portal.jwtSecret, { algorithm: 'HS256', audience: 'portal', issuer: 'genius', expiresIn: '1d' });
  await assert.rejects(() => paylink.verifyPayLink(otherAud), (e) => e.code === 'invalid_token');
  const otherIss = jwt.sign({ sub: USER_ID, cid: CONTRACT_ID, tv: 0 }, env.portal.jwtSecret, { algorithm: 'HS256', audience: 'paylink', issuer: 'someone', expiresIn: '1d' });
  await assert.rejects(() => paylink.verifyPayLink(otherIss), (e) => e.code === 'invalid_token');
  const adminSecret = jwt.sign({ sub: USER_ID, cid: CONTRACT_ID, tv: 0 }, env.jwtSecret, { algorithm: 'HS256', audience: 'paylink', issuer: 'genius', expiresIn: '1d' });
  await assert.rejects(() => paylink.verifyPayLink(adminSecret), (e) => e.code === 'invalid_token');
  // A pay link must never open an admin or portal session by itself.
  const link = paylink.signPayLink({ userId: USER_ID, contractId: CONTRACT_ID });
  assert.throws(() => verifyPortalToken(link));
});
t('unknown, disabled, or not their contract → invalid_token', async () => {
  reset();
  const token = paylink.signPayLink({ userId: USER_ID, contractId: CONTRACT_ID });
  users[USER_ID].disabled = true;
  await assert.rejects(() => paylink.verifyPayLink(token), (e) => e.code === 'invalid_token');
  users[USER_ID].disabled = false;
  users[USER_ID].contracts = [OTHER_CONTRACT];
  await assert.rejects(() => paylink.verifyPayLink(token), (e) => e.code === 'invalid_token');
  delete users[USER_ID];
  await assert.rejects(() => paylink.verifyPayLink(token), (e) => e.code === 'invalid_token');
});
t('a database error is rethrown (5xx), only a malformed id reads as an invalid link', async () => {
  reset();
  const token = paylink.signPayLink({ userId: USER_ID, contractId: CONTRACT_ID });
  const realLoad = paylink._deps.loadPortalUser;
  try {
    paylink._deps.loadPortalUser = async () => {
      throw new Error('connection closed');
    };
    await assert.rejects(() => paylink.verifyPayLink(token), (e) => e.message === 'connection closed' && e.code !== 'invalid_token', 'a Mongo blip must not look like an expired link');
    paylink._deps.loadPortalUser = async () => {
      const err = new Error('Cast to ObjectId failed');
      err.name = 'CastError';
      throw err;
    };
    await assert.rejects(() => paylink.verifyPayLink(token), (e) => e.code === 'invalid_token');
  } finally {
    paylink._deps.loadPortalUser = realLoad;
  }
});
t('a contract that no longer awaits payment answers link_not_needed (409), after every other check', async () => {
  reset();
  const token = paylink.signPayLink({ userId: USER_ID, contractId: CONTRACT_ID });
  assert.strictEqual((await paylink.verifyPayLink(token)).contractStatus, 'awaiting_payment');
  for (const status of ['active', 'past_due', 'canceled', 'voided', 'sent']) {
    contracts[CONTRACT_ID].status = status;
    await assert.rejects(
      () => paylink.verifyPayLink(token),
      (e) => e.code === 'link_not_needed' && e.status === 409 && e.contractStatus === status && /no longer needed/.test(e.message),
      status
    );
  }
  // A revoked link stays "invalid": only a genuine link learns that its contract moved on.
  user().tokenVersion = 5;
  await assert.rejects(() => paylink.verifyPayLink(token), (e) => e.code === 'invalid_token');
  // Gone, or a malformed id at the lookup → invalid; a database error → rethrown.
  reset();
  delete contracts[CONTRACT_ID];
  await assert.rejects(() => paylink.verifyPayLink(token), (e) => e.code === 'invalid_token');
  const realLoad = paylink._deps.loadContract;
  try {
    paylink._deps.loadContract = async () => {
      throw Object.assign(new Error('Cast to ObjectId failed'), { name: 'CastError' });
    };
    await assert.rejects(() => paylink.verifyPayLink(token), (e) => e.code === 'invalid_token');
    paylink._deps.loadContract = async () => {
      throw new Error('connection closed');
    };
    await assert.rejects(() => paylink.verifyPayLink(token), (e) => e.message === 'connection closed');
  } finally {
    paylink._deps.loadContract = realLoad;
  }
});
t('tokenVersion: a reset revokes the link; the password set with the INVITE link does not', async () => {
  reset();
  // Issued before any password existed (the welcome email case).
  const beforePassword = paylink.payNowUrl({ _id: CONTRACT_ID }, user());
  const t0 = decodeURIComponent(beforePassword.split('#t=')[1]);
  assert.strictEqual(decode(t0).pw, 0);
  // Homeowner clicks "create your password" first: consumeToken bumps
  // tokenVersion and records that the INVITE link did it.
  clock = new Date(clock.getTime() + 60 * 60 * 1000);
  Object.assign(user(), { tokenVersion: 1, passwordHash: '$2a$12$hash', passwordSetAt: clock, passwordSetVia: 'invite' });
  const r = await paylink.verifyPayLink(t0);
  assert.strictEqual(r.tokenVersion, 1, 'survives the invite-link password set');
  // A password reset (second bump) kills it.
  Object.assign(user(), { tokenVersion: 2, passwordSetAt: new Date(clock.getTime() + 1000), passwordSetVia: 'reset' });
  await assert.rejects(() => paylink.verifyPayLink(t0), (e) => e.code === 'invalid_token' && /replaced/.test(e.message));
  // A link issued to a user who already had a password is tied to that exact version.
  const afterPassword = paylink.payNowUrl({ _id: CONTRACT_ID }, user());
  const t2 = decodeURIComponent(afterPassword.split('#t=')[1]);
  assert.strictEqual(decode(t2).pw, 1);
  assert.strictEqual(decode(t2).tv, 2);
  assert.ok(await paylink.verifyPayLink(t2));
  user().tokenVersion = 3;
  await assert.rejects(() => paylink.verifyPayLink(t2), (e) => e.code === 'invalid_token');
  // Version went UP by one but no password was ever set: not the tolerated case.
  reset();
  const t3 = paylink.signPayLink({ userId: USER_ID, contractId: CONTRACT_ID, tokenVersion: 0 });
  user().tokenVersion = 1;
  await assert.rejects(() => paylink.verifyPayLink(t3), (e) => e.code === 'invalid_token');
});
t('a "Forgot password" reset by a no-password user (one bump, passwordSetVia reset) REVOKES an outstanding link; legacy users without the field are revoked too', async () => {
  reset();
  const url = paylink.payNowUrl({ _id: CONTRACT_ID }, user());
  const t0 = decodeURIComponent(url.split('#t=')[1]);
  clock = new Date(clock.getTime() + 60 * 60 * 1000);
  // Same bump, same password fields as the invite case — only the way it was set differs.
  Object.assign(user(), { tokenVersion: 1, passwordHash: '$2a$12$hash', passwordSetAt: clock, passwordSetVia: 'reset' });
  await assert.rejects(() => paylink.verifyPayLink(t0), (e) => e.code === 'invalid_token' && /replaced/.test(e.message));
  // Not recorded at all (password set before the field existed): fail closed.
  Object.assign(user(), { passwordSetVia: '' });
  await assert.rejects(() => paylink.verifyPayLink(t0), (e) => e.code === 'invalid_token');
  delete user().passwordSetVia;
  await assert.rejects(() => paylink.verifyPayLink(t0), (e) => e.code === 'invalid_token');
  // And the exact same state with 'invite' is the one tolerated case.
  Object.assign(user(), { passwordSetVia: 'invite' });
  assert.strictEqual((await paylink.verifyPayLink(t0)).tokenVersion, 1);
});

group('issuePayLinksForContract');
function setupIssue({ contract: over = {}, setting = { alarm: { payLinkTtlDays: 7 } }, sendResult } = {}) {
  reset();
  const contract = {
    _id: CONTRACT_ID,
    number: 'GA-2026-00009',
    status: 'awaiting_payment',
    needsAttention: '',
    package: 'smart',
    lot: 'l1',
    project: 'p1',
    payLink: { sentCount: 0, lastSentAt: null },
    purchasers: [
      { name: 'Jane Doe', email: 'jane@example.com' },
      { name: 'Kim Lee', email: 'kim@example.com' },
    ],
    ...over,
  };
  const updates = [];
  const sent = [];
  const events = [];
  const portalUsers = [
    { _id: USER_ID, email: 'jane@example.com', name: 'Jane Doe', tokenVersion: 0, passwordHash: '', contracts: [CONTRACT_ID] },
    { _id: '64b0000000000000000000a2', email: 'kim@example.com', name: 'Kim Lee', tokenVersion: 4, passwordHash: '$2a$12$x', contracts: [CONTRACT_ID] },
  ];
  paylink._deps.AlarmContract = () => ({
    findById: () => ({ lean: async () => contract }),
    updateOne: async (filter, update) => {
      updates.push({ filter, update });
      return { modifiedCount: 1 };
    },
  });
  paylink._deps.getSetting = async () => setting;
  paylink._deps.portalTokens = () => ({ upsertPortalUsersForContract: async () => portalUsers });
  paylink._deps.emails = () => ({
    sendContractEmail: async (a) => {
      sent.push(a);
      return sendResult ? sendResult(a) : { ok: true, messageId: 'm' };
    },
  });
  paylink._deps.logContractEvent = async (ev) => {
    events.push(ev);
    return ev;
  };
  return { contract, updates, sent, events, portalUsers };
}
t('one personal pay_link email per portal user, stats bumped, event carries emails only', async () => {
  const { updates, sent, events } = setupIssue();
  const r = await paylink.issuePayLinksForContract(CONTRACT_ID, { actor: 'user', actorName: 'admin' });
  assert.strictEqual(r.sent, 2);
  assert.strictEqual(r.urls.length, 2);
  assert.deepStrictEqual(sent.map((s) => s.kind), ['pay_link', 'pay_link']);
  assert.deepStrictEqual(sent.map((s) => s.to), ['jane@example.com', 'kim@example.com']);
  for (const s of sent) {
    assert.ok(s.data.payLinkUrl.startsWith(`${env.appUrl}/portal/pay?contract=${CONTRACT_ID}#t=`));
    assert.strictEqual(s.data.ttlDays, 7);
    assert.strictEqual(s.actorName, 'admin');
  }
  // TTL comes from Settings; each token is bound to its own user + version.
  const tokens = sent.map((s) => decode(decodeURIComponent(s.data.payLinkUrl.split('#t=')[1])));
  assert.strictEqual(tokens[0].exp - tokens[0].iat, 7 * 24 * 60 * 60);
  assert.strictEqual(tokens[0].sub, USER_ID);
  assert.strictEqual(tokens[1].tv, 4);
  assert.strictEqual(tokens[1].pw, 1);
  assert.strictEqual(updates.length, 1);
  assert.deepStrictEqual(updates[0].update.$inc, { 'payLink.sentCount': 1 });
  assert.ok(updates[0].update.$set['payLink.lastSentAt'] instanceof Date);
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].type, 'paylink_sent');
  assert.deepStrictEqual(events[0].meta.emails, ['jane@example.com', 'kim@example.com']);
  const json = JSON.stringify(events[0]);
  for (const s of sent) assert.ok(!json.includes(s.data.payLinkUrl.split('#t=')[1].slice(0, 30)), 'token must not be logged');
});
t('the token only ever travels in the personal pay_link kind: an unknown kind is a failure, never a fallback', async () => {
  const emails = require('../contracts/emails');
  assert.ok(emails.PERSONAL_LINK_KINDS.has('pay_link'), 'emails.js must keep pay_link personal (no BCC to the internal inbox)');
  const { sent, updates } = setupIssue({ sendResult: () => ({ ok: false, error: 'unknown_email_kind:pay_link' }) });
  const r = await paylink.issuePayLinksForContract(CONTRACT_ID);
  assert.strictEqual(r.sent, 0);
  assert.deepStrictEqual([...new Set(sent.map((s) => s.kind))], ['pay_link']);
  assert.ok(r.results.every((x) => !x.ok && x.error === 'unknown_email_kind:pay_link'));
  assert.strictEqual(updates.length, 0);
  // And every email the issuer sends is BCC-free with the real recipient rules.
  for (const s of sent) {
    assert.ok(/#t=/.test(s.data.payLinkUrl));
    const rcpt = emails.resolveRecipients({ contract: s.contract, kind: s.kind, to: s.to, setting: { alarm: { contractsCcEmail: 'contracts@apex.test' } } });
    assert.strictEqual(rcpt.bcc, '', 'a magic link is never copied to the internal inbox');
    assert.strictEqual(rcpt.to, s.to);
  }
});
t('no portal user with an email (or all disabled) → skipped no_recipient, nothing sent or counted', async () => {
  const a = setupIssue();
  paylink._deps.portalTokens = () => ({ upsertPortalUsersForContract: async () => [] });
  assert.deepStrictEqual(await paylink.issuePayLinksForContract(CONTRACT_ID), { urls: [], sent: 0, skipped: 'no_recipient', results: [] });
  assert.strictEqual(a.sent.length, 0);
  assert.strictEqual(a.updates.length, 0);
  assert.strictEqual(a.events.length, 0);
  const b = setupIssue();
  paylink._deps.portalTokens = () => ({
    upsertPortalUsersForContract: async () => [
      { _id: USER_ID, email: 'jane@example.com', disabled: true, tokenVersion: 0, contracts: [CONTRACT_ID] },
      { _id: '64b0000000000000000000a3', email: '', tokenVersion: 0, contracts: [CONTRACT_ID] },
    ],
  });
  const r = await paylink.issuePayLinksForContract(CONTRACT_ID, { send: false });
  assert.strictEqual(r.skipped, 'no_recipient');
  assert.deepStrictEqual(r.results, [{ email: 'jane@example.com', ok: false, error: 'disabled' }]);
  assert.strictEqual(b.events.length, 0, 'nothing to audit when no link was issued');
});
t('send:false returns the urls without emailing (audit event, no counter)', async () => {
  const { updates, sent, events } = setupIssue();
  const r = await paylink.issuePayLinksForContract(CONTRACT_ID, { send: false });
  assert.strictEqual(r.sent, 0);
  assert.strictEqual(r.urls.length, 2);
  assert.strictEqual(sent.length, 0);
  assert.strictEqual(updates.length, 0);
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].meta.sent, 0);
});
t('not awaiting payment / package missing → nothing issued', async () => {
  const a = setupIssue({ contract: { status: 'active' } });
  assert.deepStrictEqual(await paylink.issuePayLinksForContract(CONTRACT_ID), { urls: [], sent: 0, skipped: 'not_awaiting_payment', results: [] });
  assert.strictEqual(a.sent.length, 0);
  const b = setupIssue({ contract: { needsAttention: 'package_missing' } });
  assert.strictEqual((await paylink.issuePayLinksForContract(CONTRACT_ID)).skipped, 'package_missing');
  assert.strictEqual(b.sent.length, 0);
});
t('a failed send keeps the counter and reports per user', async () => {
  const { updates, events } = setupIssue({ sendResult: () => ({ ok: false, error: 'smtp down' }) });
  const r = await paylink.issuePayLinksForContract(CONTRACT_ID);
  assert.strictEqual(r.sent, 0);
  assert.ok(r.results.every((x) => !x.ok && x.error === 'smtp down'));
  assert.strictEqual(updates.length, 0);
  assert.strictEqual(events.length, 0);
});
t('unknown contract → not_found', async () => {
  setupIssue();
  paylink._deps.AlarmContract = () => ({ findById: () => ({ lean: async () => null }) });
  await assert.rejects(() => paylink.issuePayLinksForContract(OTHER_CONTRACT), (e) => e.code === 'not_found');
});

group('welcome email carries the pay link (portalTokens.inviteContractUsers)');
const pt = require('../contracts/portalTokens');
function setupInvite({ status = 'awaiting_payment', setting = { alarm: { payLinkOnSign: true, payLinkTtlDays: 10 } } } = {}) {
  const contract = {
    _id: CONTRACT_ID,
    number: 'GA-2026-00009',
    status,
    package: 'smart',
    needsAttention: '',
    documents: {},
    portal: { invitedAt: null, inviteCount: 0 },
    purchasers: [{ name: 'Jane Doe', email: 'jane@example.com' }],
  };
  const rows = [{ _id: USER_ID, email: 'jane@example.com', name: 'Jane Doe', passwordHash: '', contracts: [CONTRACT_ID], tokenVersion: 0, disabled: false }];
  const updates = [];
  const sent = [];
  const events = [];
  const saved = { ...pt._deps };
  pt._deps.PortalUser = () => ({
    findOneAndUpdate: async () => ({ ...rows[0] }),
    updateOne: async (filter, update) => {
      Object.assign(rows[0], update.$set || {});
      return { modifiedCount: 1 };
    },
    findOne: async () => ({ ...rows[0] }),
  });
  pt._deps.AlarmContract = () => ({
    findById: () => ({ lean: async () => contract }),
    findOneAndUpdate: () => ({ lean: async () => ({ _id: contract._id }) }),
    updateOne: async (filter, update) => {
      updates.push(update);
      return { modifiedCount: 1 };
    },
  });
  pt._deps.ContractDocument = () => ({ findOne: () => ({ sort() { return this; }, lean: async () => null }) });
  pt._deps.getSetting = async () => setting;
  pt._deps.logContractEvent = async (ev) => {
    events.push(ev);
    return ev;
  };
  pt._deps.emails = () => ({
    portalUrl: require('../contracts/emails').portalUrl,
    setPasswordUrl: require('../contracts/emails').setPasswordUrl,
    sendContractEmail: async (a) => {
      sent.push(a);
      return { ok: true, messageId: 'm' };
    },
  });
  const restore = () => Object.assign(pt._deps, saved);
  return { sent, updates, events, restore };
}
t('awaiting payment + payLinkOnSign → data.payLinkUrl with the Settings TTL, stats + event', async () => {
  reset();
  const { sent, updates, events, restore } = setupInvite();
  try {
    const r = await pt.inviteContractUsers({ _id: CONTRACT_ID }, { actor: 'docusign' });
    assert.strictEqual(r.sent, 1);
    assert.strictEqual(sent[0].kind, 'welcome');
    assert.match(sent[0].data.actionUrl, /\/portal\/set-password#t=/);
    assert.ok(sent[0].data.payLinkUrl.startsWith(`${env.appUrl}/portal/pay?contract=${CONTRACT_ID}#t=`));
    const tok = decode(decodeURIComponent(sent[0].data.payLinkUrl.split('#t=')[1]));
    assert.strictEqual(tok.exp - tok.iat, 10 * 24 * 60 * 60);
    assert.strictEqual(tok.pw, 0);
    assert.ok(updates.some((u) => u.$inc && u.$inc['payLink.sentCount'] === 1 && u.$set['payLink.lastSentAt'] instanceof Date));
    const ev = events.find((e) => e.type === 'paylink_sent');
    assert.ok(ev);
    assert.deepStrictEqual(ev.meta.emails, ['jane@example.com']);
    assert.ok(!JSON.stringify(ev).includes('#t='));
  } finally {
    restore();
  }
});
t('no pay link when the setting is off, or the contract is already paying', async () => {
  reset();
  const a = setupInvite({ setting: { alarm: { payLinkOnSign: false } } });
  try {
    await pt.inviteContractUsers({ _id: CONTRACT_ID });
    assert.strictEqual(a.sent[0].data.payLinkUrl, undefined);
    assert.ok(!a.updates.some((u) => u.$inc && u.$inc['payLink.sentCount']));
    assert.ok(!a.events.some((e) => e.type === 'paylink_sent'));
  } finally {
    a.restore();
  }
  const b = setupInvite({ status: 'active' });
  try {
    await pt.inviteContractUsers({ _id: CONTRACT_ID });
    assert.strictEqual(b.sent[0].data.payLinkUrl, undefined);
  } finally {
    b.restore();
  }
});
t('settings unavailable (no DB) → defaults still add the link', async () => {
  reset();
  const { sent, restore } = setupInvite({ setting: null });
  try {
    await pt.inviteContractUsers({ _id: CONTRACT_ID });
    assert.ok(sent[0].data.payLinkUrl);
    const tok = decode(decodeURIComponent(sent[0].data.payLinkUrl.split('#t=')[1]));
    assert.strictEqual(tok.exp - tok.iat, 14 * 24 * 60 * 60, 'default TTL');
  } finally {
    restore();
  }
});

group('portal routes: brand, documents, POST /auth/paylink (HTTP, no DB)');
const http = require('http');
const express = require('express');
const cookieParser = require('cookie-parser');
const PortalUserModel = require('../../models/PortalUser');
const AlarmContractModel = require('../../models/AlarmContract');
const ContractEventModel = require('../../models/ContractEvent');
const SettingModel = require('../../models/Setting');
const portalRouter = require('../../routes/portal');
const h = portalRouter.helpers;

t('helpers: stored document kinds (never a code sheet), summary account fields, brand defaults', () => {
  assert.strictEqual(h.isPortalDocumentKind('welcome_packet'), true);
  // The code sheet is generated on demand behind the password (§4.6): a
  // stored one is never served, whatever codeSheetInPortal says.
  assert.strictEqual(h.isPortalDocumentKind('code_sheet'), false);
  assert.strictEqual(h.isPortalDocumentKind('code_sheet', { alarm: { codeSheetInPortal: true } }), false);
  assert.deepStrictEqual(h.portalDocumentKinds(null), ['agreement_signed', 'certificate', 'welcome_packet']);
  assert.deepStrictEqual(h.portalDocumentKinds({ alarm: { codeSheetInPortal: true } }), ['agreement_signed', 'certificate', 'welcome_packet']);
  const c = {
    _id: CONTRACT_ID,
    number: 'GA-1',
    status: 'active',
    billing: {},
    alarm: { accountNumber: 'AK84501', installationStatus: 'installed', installedOn: new Date('2026-12-01T12:00:00Z'), codesVersion: 2, system: { panelModel: 'IQ4', appName: 'Alarm.com app' } },
  };
  const s = h.contractSummary(c);
  assert.strictEqual(s.accountNumber, 'AK84501');
  assert.strictEqual(s.installationStatus, 'installed');
  assert.strictEqual(h.contractSummary({ _id: CONTRACT_ID, status: 'draft' }).installationStatus, 'pending');
  const docs = [
    { kind: 'welcome_packet', filename: 'w.pdf', size: 1 },
    { kind: 'code_sheet', filename: 'c.pdf', size: 1 },
    { kind: 'agreement_unsigned', filename: 'u.pdf', size: 1 },
  ];
  assert.deepStrictEqual(h.publicContract(c, { documents: docs }).documents.map((d) => d.kind), ['welcome_packet']);
  assert.deepStrictEqual(h.publicContract(c, { documents: docs, setting: { alarm: { codeSheetInPortal: true } } }).documents.map((d) => d.kind), ['welcome_packet']);
  assert.strictEqual(h.publicContract(c, { documents: docs }).documents[0].label, 'Welcome packet');
  assert.strictEqual(h.publicContract(c, { documents: docs }).system.panelModel, 'IQ4');
  assert.ok(!('codesVersion' in h.publicContract(c, {})), 'code bookkeeping stays admin-side');
  const brand = h.publicBrand(null);
  assert.strictEqual(brand.companyName, 'Apex Surveillance');
  assert.strictEqual(brand.primaryColor, '#F5A800');
  assert.strictEqual(brand.logoUrl, '/api/brand/logo');
  assert.deepStrictEqual(Object.keys(brand).sort(), [
    'address',
    'companyName',
    'darkColor',
    'email',
    'emergencyNumber',
    'legalName',
    'logoUrl',
    'monitoringCentreName',
    'monitoringCentrePhone',
    'monitoringCentrePhoneDigits',
    'officeHours',
    'phone',
    'phoneDigits',
    'portalTitle',
    'primaryColor',
    'tagline',
    'website',
  ]);
  // §5.3 fields: schema defaults, digits only for dialling, never an empty emergency number.
  assert.strictEqual(brand.emergencyNumber, '911');
  assert.strictEqual(brand.monitoringCentreName, 'Apex Monitoring');
  assert.strictEqual(brand.phoneDigits, '18444202739');
  const centre = h.publicBrand({ alarm: { brand: { monitoringCentrePhone: '1-800-555-0100', monitoringCentrePhoneDigits: '1 (800) 555-0100', emergencyNumber: ' ', legalName: '' } } });
  assert.strictEqual(centre.monitoringCentrePhoneDigits, '18005550100');
  assert.strictEqual(centre.monitoringCentrePhone, '1-800-555-0100');
  assert.strictEqual(centre.emergencyNumber, '911');
  assert.strictEqual(centre.legalName, 'Apex Surveillance', 'a blank legal name reads as the company name');
  const custom = h.publicBrand({ alarm: { brand: { companyName: 'Acme Alarms', tagline: '', primaryColor: 'red', emailFromName: 'secret', logoAsset: 'logo' } } });
  assert.strictEqual(custom.companyName, 'Acme Alarms');
  assert.strictEqual(custom.tagline, '', 'a deliberately blank tagline stays blank');
  assert.strictEqual(custom.primaryColor, '#F5A800', 'bad colour → default');
  assert.ok(!('emailFromName' in custom) && !('logoAsset' in custom));
  assert.strictEqual(h.publicBrand({ alarm: { brand: { companyName: '  ' } } }).companyName, 'Apex Surveillance');
});

let server;
let base;
const realStatics = {
  findById: PortalUserModel.findById,
  updateOne: PortalUserModel.updateOne,
  acFind: AlarmContractModel.find,
  acFindById: AlarmContractModel.findById,
  acUpdateOne: AlarmContractModel.updateOne,
  ceCreate: ContractEventModel.create,
  getSingleton: SettingModel.getSingleton,
};
const events = [];
async function call(method, path, body) {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json, headers: res.headers };
}
t('start test server', async () => {
  reset();
  SettingModel.getSingleton = async () => ({ alarm: { brand: { companyName: 'Apex Test', phone: '555' }, codeSheetInPortal: false }, owner: {} });
  PortalUserModel.findById = async () => null;
  PortalUserModel.updateOne = async () => ({ modifiedCount: 1 });
  AlarmContractModel.find = () => ({ select: () => ({ lean: async () => [{ _id: CONTRACT_ID, lot: 'l1', project: 'p1', number: 'GA-9' }] }) });
  AlarmContractModel.findById = () => ({ select: () => ({ lean: async () => ({ _id: CONTRACT_ID, lot: 'l1', project: 'p1', number: 'GA-9' }) }) });
  AlarmContractModel.updateOne = async () => ({ modifiedCount: 1 });
  ContractEventModel.create = async (ev) => {
    events.push(ev);
    return ev;
  };
  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use('/api/portal', portalRouter);
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api/portal`;
});
t('GET /brand is public, cacheable and uses the Settings brand over the defaults', async () => {
  const r = await call('GET', '/brand');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.companyName, 'Apex Test');
  assert.strictEqual(r.json.phone, '555');
  assert.strictEqual(r.json.website, 'apexsurveillance.com');
  assert.strictEqual(r.json.logoUrl, '/api/brand/logo');
  assert.match(r.headers.get('cache-control') || '', /public/);
});
t('POST /auth/paylink: missing token 400, bad token 401 with a way forward', async () => {
  const missing = await call('POST', '/auth/paylink', {});
  assert.strictEqual(missing.status, 400);
  assert.strictEqual(missing.json.field, 'token');
  const bad = await call('POST', '/auth/paylink', { token: 'x'.repeat(60) });
  assert.strictEqual(bad.status, 401);
  assert.strictEqual(bad.json.error, 'invalid_token');
  assert.strictEqual(bad.json.next, '/portal/login');
  assert.strictEqual(bad.headers.get('set-cookie'), null, 'no session on a bad link');
  const expired = paylink.signPayLink({ userId: USER_ID, contractId: CONTRACT_ID, ttlDays: 1 });
  clock = new Date(clock.getTime() + 2 * MS_DAY);
  const r = await call('POST', '/auth/paylink', { token: expired });
  assert.strictEqual(r.status, 401);
  assert.match(r.json.message, /expired/);
  reset();
});
t('POST /auth/paylink: a valid link starts a PAY-scoped portal session and points at the pay page', async () => {
  reset();
  events.length = 0;
  const url = paylink.payNowUrl({ _id: CONTRACT_ID }, user());
  const token = decodeURIComponent(url.split('#t=')[1]);
  const r = await call('POST', '/auth/paylink', { token });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.deepStrictEqual(r.json, { ok: true, email: 'jane@example.com', name: 'Jane', scope: 'pay', next: `/portal/pay?contract=${CONTRACT_ID}` });
  assert.match(r.headers.get('set-cookie') || '', /psid=[^;]+;.*Path=\/api\/portal/);
  assert.match(r.headers.get('set-cookie') || '', /HttpOnly/);
  const login = events.filter((e) => e.type === 'portal_login');
  assert.strictEqual(login.length, 1, 'first login: one event, not two');
  assert.strictEqual(login[0].meta.via, 'paylink');
  assert.ok(!JSON.stringify(events).includes(token.slice(0, 40)), 'the token is never logged');
  // The session cookie is a portal session (aud portal) with the pay scope,
  // not the pay link itself; a password login's session carries no scope claim.
  const cookieToken = /psid=([^;]+)/.exec(r.headers.get('set-cookie'))[1];
  const claims = verifyPortalToken(cookieToken);
  assert.strictEqual(claims.sub, USER_ID);
  assert.strictEqual(claims.scope, 'pay');
  assert.strictEqual(jwt.decode(cookieToken).scope, 'pay');
  assert.strictEqual(verifyPortalToken(signPortalToken(user())).scope, 'full');
  assert.strictEqual(jwt.decode(signPortalToken(user())).scope, undefined);
  assert.notStrictEqual(cookieToken, token);
});
t('POST /auth/paylink: a link whose agreement no longer awaits payment is 409 link_not_needed, no session', async () => {
  reset();
  events.length = 0;
  const url = paylink.payNowUrl({ _id: CONTRACT_ID }, user());
  const token = decodeURIComponent(url.split('#t=')[1]);
  contracts[CONTRACT_ID].status = 'active';
  const r = await call('POST', '/auth/paylink', { token });
  assert.strictEqual(r.status, 409);
  assert.deepStrictEqual(r.json, { error: 'link_not_needed', message: 'This payment link is no longer needed. Sign in to see your account.', next: '/portal/login' });
  assert.strictEqual(r.headers.get('set-cookie'), null, 'no session for a link that is not needed');
  assert.strictEqual(events.length, 0, 'nothing logged as a login');
  reset();
});
t('stop test server + restore models', async () => {
  PortalUserModel.findById = realStatics.findById;
  PortalUserModel.updateOne = realStatics.updateOne;
  AlarmContractModel.find = realStatics.acFind;
  AlarmContractModel.findById = realStatics.acFindById;
  AlarmContractModel.updateOne = realStatics.acUpdateOne;
  ContractEventModel.create = realStatics.ceCreate;
  SettingModel.getSingleton = realStatics.getSingleton;
  await new Promise((r) => server.close(r));
});
t('restore paylink deps (real clock, models and senders for the files that follow)', () => {
  Object.assign(paylink._deps, savedDeps);
  assert.notStrictEqual(paylink._deps.now().getTime(), clock.getTime(), 'the frozen clock is gone');
  assert.strictEqual(paylink._deps.loadPortalUser, savedDeps.loadPortalUser);
});

module.exports = done();
