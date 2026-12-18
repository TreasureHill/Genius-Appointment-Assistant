const assert = require('assert');
const { t, group, done } = require('./contractHarness')(__filename);
const pt = require('../contracts/portalTokens');

// Portal accounts and their single-use links. No database: a tiny in-memory
// PortalUser stands in, supporting exactly the query shapes portalTokens uses
// (equality, $in, $gt, $ne; $set, $inc, $setOnInsert, $addToSet, upsert).

function matches(doc, filter) {
  return Object.entries(filter).every(([k, cond]) => {
    const v = doc[k];
    if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
      if ('$in' in cond && !cond.$in.some((x) => String(x) === String(v))) return false;
      if ('$gt' in cond && !(v != null && v > cond.$gt)) return false;
      if ('$ne' in cond && v === cond.$ne) return false;
      return true;
    }
    return String(v) === String(cond);
  });
}

function fakePortalUser() {
  const rows = [];
  let seq = 0;
  const apply = (doc, update, inserting) => {
    if (inserting && update.$setOnInsert) Object.assign(doc, update.$setOnInsert);
    if (update.$set) Object.assign(doc, update.$set);
    for (const [k, n] of Object.entries(update.$inc || {})) doc[k] = (doc[k] || 0) + n;
    for (const [k, v] of Object.entries(update.$addToSet || {})) {
      doc[k] = doc[k] || [];
      if (!doc[k].some((x) => String(x) === String(v))) doc[k].push(v);
    }
  };
  return {
    rows,
    add(fields) {
      const doc = { _id: `u${++seq}`, email: '', name: '', passwordHash: '', contracts: [], tokenHash: null, tokenPurpose: null, tokenExpiresAt: null, tokenVersion: 0, disabled: false, ...fields };
      rows.push(doc);
      return doc;
    },
    async findOne(filter) {
      const d = rows.find((r) => matches(r, filter));
      return d ? { ...d } : null;
    },
    async updateOne(filter, update) {
      const d = rows.find((r) => matches(r, filter));
      if (d) apply(d, update, false);
      return { modifiedCount: d ? 1 : 0 };
    },
    async updateMany(filter, update) {
      const hit = rows.filter((r) => matches(r, filter));
      let modified = 0;
      for (const d of hit) {
        const before = JSON.stringify(d);
        apply(d, update, false);
        if (JSON.stringify(d) !== before) modified += 1;
      }
      return { matchedCount: hit.length, modifiedCount: modified };
    },
    async findOneAndUpdate(filter, update, opts = {}) {
      let d = rows.find((r) => matches(r, filter));
      if (!d && opts.upsert) {
        d = this.add({});
        apply(d, update, true);
        return { ...d };
      }
      if (!d) return null;
      apply(d, update, false);
      return { ...d };
    },
  };
}

let clock = new Date('2026-11-02T15:00:00Z');
let PU = fakePortalUser();
pt._deps.PortalUser = () => PU;
pt._deps.now = () => clock;
const reset = () => {
  PU = fakePortalUser();
  clock = new Date('2026-11-02T15:00:00Z');
};

group('pure helpers');
t('generateToken is 43-char base64url and unique', () => {
  const a = pt.generateToken();
  const b = pt.generateToken();
  assert.match(a, /^[A-Za-z0-9_-]{43}$/);
  assert.notStrictEqual(a, b);
});
t('hashToken is sha256 hex and deterministic', () => {
  assert.match(pt.hashToken('abc'), /^[0-9a-f]{64}$/);
  assert.strictEqual(pt.hashToken('abc'), pt.hashToken('abc'));
  assert.notStrictEqual(pt.hashToken('abc'), pt.hashToken('abd'));
});
t('maskEmail keeps the first letter and the domain', () => {
  assert.strictEqual(pt.maskEmail('jane.doe@example.com'), 'j***@example.com');
  assert.strictEqual(pt.maskEmail('nope'), '');
});
t('TTLs: invite 7 days, reset 1 hour', () => {
  assert.strictEqual(pt.INVITE_TTL_MS, 7 * 86400000);
  assert.strictEqual(pt.RESET_TTL_MS, 3600000);
});
t('assertPasswordOk: < 10 chars is weak_password, > 200 validation_failed', () => {
  assert.throws(() => pt.assertPasswordOk('short'), (e) => e.code === 'weak_password' && e.status === 400);
  assert.throws(() => pt.assertPasswordOk(undefined), (e) => e.code === 'weak_password');
  assert.throws(() => pt.assertPasswordOk('x'.repeat(201)), (e) => e.code === 'validation_failed');
  assert.strictEqual(pt.assertPasswordOk('long enough!'), 'long enough!');
});
t('assertPasswordOk (R2-05): repeats, runs, common passwords and "password" with digits are weak_password with a plain message', () => {
  const weak = (pw, re) => assert.throws(() => pt.assertPasswordOk(pw), (e) => e.code === 'weak_password' && e.status === 400 && e.field === 'password' && re.test(e.message) && !/!/.test(e.message), pw);
  for (const pw of ['aaaaaaaaaa', '          ', '1212121212', 'abcabcabcabc', 'passpasspass', 'zzzzzzzzzz!!']) weak(pw, /not one character or a short pattern repeated/);
  for (const pw of ['1234567890', '0123456789', '9876543210', '0987654321', 'abcdefghij', 'ABCDEFGHIJK', 'qwertyuiop', 'poiuytrewq', 'qwertyuiop!', 'asdfghjkl;', '1234567890!!', '12345678901234567890']) {
    weak(pw, /not a simple run of letters, numbers or keys/);
  }
  for (const pw of ['password12', 'Password123', 'Password123!', 'P@ssw0rd2027', 'passw0rd!!!', 'qwerty1234', 'Qwerty12345', 'iloveyou12', 'Welcome123', '1q2w3e4r5t', 'letmein123!']) {
    weak(pw, /one of the most common passwords/);
  }
  // Good passwords (including every one the other suites use) still pass.
  for (const pw of ['long enough!', 'a strong password', 'passwords are fun', 'correct horse battery', 'a-long-temp-pass', 'another-password-456', 'right-password-123', 'été à Montréal 2027']) {
    assert.strictEqual(pt.assertPasswordOk(pw), pw);
  }
});
t('assertPasswordOk (R2-05): not the account\'s email address, nor the part before the @ when it has 4+ letters and digits', () => {
  const email = (pw, address) => assert.throws(() => pt.assertPasswordOk(pw, { email: address }), (e) => e.code === 'weak_password' && e.field === 'password' && /does not contain your email address/.test(e.message), pw);
  email('robin@example.com', 'robin@example.com');
  email('Robin@Example.com!!', ' ROBIN@example.com ');
  email('robin-2027-x', 'robin@example.com');
  email('Jane.Doe.2027', 'jane.doe@example.com');
  email('janedoe2027!', 'jane.doe@example.com');
  email('my jo@example.com pw', 'jo@example.com');
  // A short local part only counts as the whole address; no email = no rule.
  assert.strictEqual(pt.assertPasswordOk('jolly good fellow', { email: 'jo@example.com' }), 'jolly good fellow');
  assert.strictEqual(pt.assertPasswordOk('robin-2027-x'), 'robin-2027-x');
  assert.strictEqual(pt.assertPasswordOk('a strong password', { email: 'robin@example.com' }), 'a strong password');
});
t('portalAccountsFor: one account per unique email, shared inbox joins names', () => {
  const accounts = pt.portalAccountsFor({
    purchasers: [
      { name: 'Jane Doe', email: 'Home@Example.com' },
      { name: 'John Doe', email: 'home@example.com' },
      { name: 'Third', email: '' },
      { name: 'Kim Lee', email: 'kim@example.com' },
    ],
  });
  assert.deepStrictEqual(accounts, [
    { email: 'home@example.com', name: 'Jane Doe and John Doe' },
    { email: 'kim@example.com', name: 'Kim Lee' },
  ]);
});
t('portalAccountsFor skips non-signers unless nobody signs', () => {
  assert.deepStrictEqual(
    pt.portalAccountsFor({ purchasers: [{ name: 'A', email: 'a@example.com' }, { name: 'B', email: 'b@example.com', signs: false }] }).map((a) => a.email),
    ['a@example.com']
  );
  assert.deepStrictEqual(pt.portalAccountsFor({ purchasers: [{ name: 'B', email: 'b@example.com', signs: false }] }).map((a) => a.email), ['b@example.com']);
});

group('passwords');
t('hashPassword / verifyPassword round trip; no password → false', async () => {
  const h = await pt.hashPassword('correct horse battery');
  assert.ok(h.startsWith('$2'));
  assert.strictEqual(await pt.verifyPassword({ passwordHash: h }, 'correct horse battery'), true);
  assert.strictEqual(await pt.verifyPassword({ passwordHash: h }, 'wrong password!!'), false);
  assert.strictEqual(await pt.verifyPassword({ passwordHash: '' }, 'anything at all'), false);
  assert.strictEqual(await pt.verifyPassword(null, 'anything at all'), false);
});

group('tokens');
t('issueToken stores only the hash, with the right purpose and expiry', async () => {
  reset();
  const u = PU.add({ email: 'a@example.com' });
  const raw = await pt.issueToken(u, 'invite');
  const row = PU.rows[0];
  assert.strictEqual(row.tokenHash, pt.hashToken(raw));
  assert.ok(!JSON.stringify(row).includes(raw), 'raw token must not be stored');
  assert.strictEqual(row.tokenPurpose, 'invite');
  assert.strictEqual(row.tokenExpiresAt.getTime(), clock.getTime() + pt.INVITE_TTL_MS);
  const r2 = await pt.issueToken(u, 'reset');
  assert.strictEqual(PU.rows[0].tokenExpiresAt.getTime(), clock.getTime() + pt.RESET_TTL_MS);
  // the new token replaces the old one
  assert.strictEqual((await pt.peekToken(raw)).valid, false);
  assert.strictEqual((await pt.peekToken(r2)).valid, true);
});
t('issueToken rejects an unknown purpose', async () => {
  reset();
  const u = PU.add({ email: 'a@example.com' });
  await assert.rejects(() => pt.issueToken(u, 'admin'), (e) => e.code === 'validation_failed');
});
t('peekToken reports purpose + masked email without consuming', async () => {
  reset();
  const u = PU.add({ email: 'jane@example.com' });
  const raw = await pt.issueToken(u, 'invite');
  const r = await pt.peekToken(raw);
  assert.strictEqual(r.valid, true);
  assert.strictEqual(r.purpose, 'invite');
  assert.strictEqual(r.emailMasked, 'j***@example.com');
  assert.strictEqual((await pt.peekToken(raw, 'reset')).valid, false, 'wrong purpose');
  assert.strictEqual((await pt.peekToken(raw)).valid, true, 'still valid after peeking');
  assert.strictEqual((await pt.peekToken('')).valid, false);
  assert.strictEqual((await pt.peekToken({ $ne: null })).valid, false, 'non-string token');
});
t('consumeToken sets the password, clears the token, bumps tokenVersion — single use', async () => {
  reset();
  const u = PU.add({ email: 'a@example.com', failedLogins: 4 });
  const raw = await pt.issueToken(u, 'invite');
  const after = await pt.consumeToken(raw, 'invite', 'a strong password');
  assert.strictEqual(after.tokenVersion, 1);
  assert.strictEqual(after.tokenHash, null);
  assert.strictEqual(after.failedLogins, 0);
  assert.strictEqual(await pt.verifyPassword(after, 'a strong password'), true);
  await assert.rejects(() => pt.consumeToken(raw, 'invite', 'another password'), (e) => e.code === 'invalid_token');
});
t('consumeToken: expired link is invalid_token', async () => {
  reset();
  const u = PU.add({ email: 'a@example.com' });
  const raw = await pt.issueToken(u, 'reset');
  clock = new Date(clock.getTime() + pt.RESET_TTL_MS + 1000);
  await assert.rejects(() => pt.consumeToken(raw, 'reset', 'a strong password'), (e) => e.code === 'invalid_token');
});
t('consumeToken: wrong purpose rejected, list of purposes accepted', async () => {
  reset();
  const u = PU.add({ email: 'a@example.com' });
  const raw = await pt.issueToken(u, 'invite');
  await assert.rejects(() => pt.consumeToken(raw, 'reset', 'a strong password'), (e) => e.code === 'invalid_token');
  const ok = await pt.consumeToken(raw, ['reset', 'invite'], 'a strong password');
  assert.strictEqual(ok.email, 'a@example.com');
});
t('consumeToken records HOW the password was set (passwordSetVia = the consumed link\'s purpose), also when several purposes are accepted', async () => {
  reset();
  // Invite link, consumed from the set-password page (accepts invite then reset).
  const a = PU.add({ email: 'a@example.com' });
  const inviteRaw = await pt.issueToken(a, 'invite');
  const viaInvite = await pt.consumeToken(inviteRaw, ['invite', 'reset'], 'a strong password');
  assert.strictEqual(viaInvite.passwordSetVia, 'invite');
  assert.strictEqual(viaInvite.tokenVersion, 1, 'exactly one bump');
  // Reset link, consumed from the reset page (accepts reset then invite): the
  // record says reset even though invite is in the accepted list.
  const b = PU.add({ email: 'b@example.com', passwordHash: '$2a$12$old', passwordSetVia: 'invite', tokenVersion: 1 });
  const resetRaw = await pt.issueToken(b, 'reset');
  const viaReset = await pt.consumeToken(resetRaw, ['reset', 'invite'], 'a strong password');
  assert.strictEqual(viaReset.passwordSetVia, 'reset');
  assert.strictEqual(viaReset.tokenVersion, 2, 'exactly one bump, whatever the list order');
  // A no-password user who uses "Forgot password" gets a reset link (routes/
  // portal sendResetEmail) — consuming it is recorded as reset, so the pay
  // link tolerance (paylink.verifyPayLink) does not apply.
  const c = PU.add({ email: 'c@example.com' });
  const firstReset = await pt.issueToken(c, 'reset');
  const viaFirstReset = await pt.consumeToken(firstReset, ['invite', 'reset'], 'a strong password');
  assert.strictEqual(viaFirstReset.passwordSetVia, 'reset');
  assert.strictEqual(viaFirstReset.tokenVersion, 1);
  // The write is still one atomic update per matching purpose: the token is gone afterwards.
  await assert.rejects(() => pt.consumeToken(firstReset, ['invite', 'reset'], 'another password'), (e) => e.code === 'invalid_token');
  assert.strictEqual(viaFirstReset.tokenHash, null);
  assert.strictEqual(viaFirstReset.tokenPurpose, null);
});
t('consumeToken: weak password is refused before the token is touched', async () => {
  reset();
  const u = PU.add({ email: 'a@example.com' });
  const raw = await pt.issueToken(u, 'invite');
  await assert.rejects(() => pt.consumeToken(raw, 'invite', 'short'), (e) => e.code === 'weak_password');
  assert.strictEqual((await pt.peekToken(raw)).valid, true);
});
t('consumeToken (R2-05): a set-password link refuses a password with the account\'s email in it before the token is touched', async () => {
  reset();
  const u = PU.add({ email: 'robin@example.com' });
  const raw = await pt.issueToken(u, 'invite');
  await assert.rejects(() => pt.consumeToken(raw, ['invite', 'reset'], 'robin-2027-x'), (e) => e.code === 'weak_password' && /email address/.test(e.message));
  await assert.rejects(() => pt.consumeToken(raw, 'invite', '1234567890'), (e) => e.code === 'weak_password');
  assert.strictEqual((await pt.peekToken(raw)).valid, true, 'the link still works');
  assert.strictEqual(PU.rows[0].tokenVersion, 0);
  const after = await pt.consumeToken(raw, ['invite', 'reset'], 'a strong password');
  assert.strictEqual(after.passwordSetVia, 'invite');
  // An unknown link is still invalid_token (no owner to compare with), and a
  // used one too.
  await assert.rejects(() => pt.consumeToken(raw, 'invite', 'a strong password'), (e) => e.code === 'invalid_token');
  await assert.rejects(() => pt.consumeToken('x'.repeat(43), 'invite', 'robin-2027-x'), (e) => e.code === 'invalid_token');
});
t('existing passwords keep working (R2-05): the rules apply to new passwords only, never at log-in', async () => {
  const hash = await pt.hashPassword('1234567890');
  assert.strictEqual(await pt.verifyPassword({ passwordHash: hash }, '1234567890'), true);
});
t('consumeToken: disabled users cannot use a link', async () => {
  reset();
  const u = PU.add({ email: 'a@example.com' });
  const raw = await pt.issueToken(u, 'invite');
  PU.rows[0].disabled = true;
  await assert.rejects(() => pt.consumeToken(raw, 'invite', 'a strong password'), (e) => e.code === 'invalid_token');
});

group('portal users');
t('upsertPortalUsersForContract: one user per email, contract linked once', async () => {
  reset();
  PU.add({ email: 'kim@example.com', name: 'Kim', contracts: ['c0'] });
  const contract = {
    _id: 'c1',
    purchasers: [
      { name: 'Jane Doe', email: 'home@example.com' },
      { name: 'John Doe', email: 'HOME@example.com' },
      { name: 'Kim Lee', email: 'kim@example.com' },
    ],
  };
  const users = await pt.upsertPortalUsersForContract(contract);
  assert.strictEqual(users.length, 2);
  await pt.upsertPortalUsersForContract(contract); // replay
  assert.strictEqual(PU.rows.length, 2);
  const kim = PU.rows.find((r) => r.email === 'kim@example.com');
  assert.deepStrictEqual(kim.contracts, ['c0', 'c1']);
  assert.strictEqual(kim.name, 'Kim', 'existing name kept');
  const home = PU.rows.find((r) => r.email === 'home@example.com');
  assert.strictEqual(home.name, 'Jane Doe and John Doe');
  assert.deepStrictEqual(home.contracts, ['c1']);
});

group('inviteContractUsers');
function fakeContracts(contract) {
  const doc = JSON.parse(JSON.stringify(contract));
  const q = (v) => ({ lean: async () => v, sort() { return this; } });
  return {
    doc,
    findById: () => q(doc),
    findOneAndUpdate(filter, update) {
      const ok = filter['portal.invitedAt'] === null ? !doc.portal.invitedAt : true;
      if (ok) Object.assign(doc.portal, { invitedAt: update.$set['portal.invitedAt'] });
      return q(ok ? { _id: doc._id } : null);
    },
    async updateOne(filter, update) {
      for (const [k, v] of Object.entries(update.$inc || {})) doc.portal[k.replace('portal.', '')] = (doc.portal[k.replace('portal.', '')] || 0) + v;
      for (const [k, v] of Object.entries(update.$set || {})) if (k.startsWith('portal.')) doc.portal[k.replace('portal.', '')] = v;
      return { modifiedCount: 1 };
    },
  };
}
function setupInvite({ sendOk = true, sendResult = null, contract: over = {} } = {}) {
  reset();
  const contract = {
    _id: 'c9',
    number: 'GA-2026-00009',
    status: 'awaiting_payment',
    package: 'smart',
    needsAttention: '',
    documents: { signed: 'd1' },
    portal: { invitedAt: null, inviteCount: 0 },
    purchasers: [
      { name: 'Jane Doe', email: 'jane@example.com' },
      { name: 'Kim Lee', email: 'kim@example.com' },
    ],
    ...over,
  };
  PU.add({ email: 'kim@example.com', name: 'Kim Lee', passwordHash: '$2a$12$existing', contracts: ['c1'] });
  const AC = fakeContracts(contract);
  const sent = [];
  pt._deps.AlarmContract = () => AC;
  pt._deps.ContractDocument = () => ({
    findOne: () => ({ sort() { return this; }, lean: async () => ({ data: Buffer.from('%PDF-1.7 signed'), contentType: 'application/pdf' }) }),
  });
  pt._deps.logContractEvent = async () => null;
  const realEmails = require('../contracts/emails');
  pt._deps.emails = () => ({
    portalUrl: realEmails.portalUrl,
    setPasswordUrl: realEmails.setPasswordUrl,
    sendContractEmail: async (a) => {
      sent.push(a);
      if (sendResult) return typeof sendResult === 'function' ? sendResult(a) : sendResult;
      return sendOk ? { ok: true, messageId: 'm' } : { ok: false, error: 'smtp down' };
    },
  });
  return { AC, sent };
}
t('one personal welcome per user, PDF attached, claimed once', async () => {
  const { AC, sent } = setupInvite();
  const r = await pt.inviteContractUsers({ _id: 'c9' }, { actor: 'docusign' });
  assert.strictEqual(r.sent, 2);
  assert.strictEqual(sent.length, 2);
  const jane = sent.find((s) => s.to === 'jane@example.com');
  const kim = sent.find((s) => s.to === 'kim@example.com');
  assert.strictEqual(jane.kind, 'welcome');
  assert.strictEqual(jane.data.hasPassword, false);
  assert.match(jane.data.actionUrl, /\/portal\/set-password#t=[A-Za-z0-9_-]{43}$/);
  assert.strictEqual(kim.data.hasPassword, true, 'existing account gets the log-in variant');
  assert.ok(!/#t=/.test(kim.data.actionUrl));
  assert.match(kim.data.actionUrl, /\/portal\/pay\?contract=c9$/);
  assert.strictEqual(jane.attachments[0].filename, 'GA-2026-00009-signed.pdf');
  assert.ok(Buffer.isBuffer(jane.attachments[0].content));
  assert.ok(AC.doc.portal.invitedAt);
  assert.strictEqual(AC.doc.portal.inviteCount, 1);
  const again = await pt.inviteContractUsers({ _id: 'c9' });
  assert.deepStrictEqual(again, { sent: 0, skipped: 'already_invited', results: [] });
  assert.strictEqual(sent.length, 2);
});
t('force resends with a fresh token', async () => {
  const { sent } = setupInvite();
  await pt.inviteContractUsers({ _id: 'c9' });
  const firstLink = sent[0].data.actionUrl;
  const r = await pt.inviteContractUsers({ _id: 'c9' }, { force: true, user: 'admin' });
  assert.strictEqual(r.sent, 2);
  const second = sent.filter((s) => s.to === sent[0].to)[1];
  assert.notStrictEqual(second.data.actionUrl, firstLink);
  const oldRaw = decodeURIComponent(firstLink.split('#t=')[1]);
  assert.strictEqual((await pt.peekToken(oldRaw)).valid, false, 'old invite link no longer works');
});
t('each result says whether the signed PDF went with it, and its message id (documents.copies, §7.5)', async () => {
  setupInvite();
  const r = await pt.inviteContractUsers({ _id: 'c9' });
  assert.deepStrictEqual(
    r.results.map((x) => [x.email, x.ok, x.attached, x.messageId]).sort(),
    [['jane@example.com', true, true, 'm'], ['kim@example.com', true, true, 'm']]
  );
});
t('a stored signed PDF that cannot be loaded holds every welcome (never without the copy): claim released, counted for the back-off', async () => {
  const { AC, sent } = setupInvite();
  pt._deps.ContractDocument = () => ({ findOne: () => ({ sort() { return this; }, lean: async () => null }) });
  const r = await pt.inviteContractUsers({ _id: 'c9' });
  assert.strictEqual(r.sent, 0);
  assert.strictEqual(sent.length, 0, 'no welcome without the copy');
  assert.ok(r.results.length === 2 && r.results.every((x) => !x.ok && x.error === 'no_signed_pdf'));
  assert.strictEqual(AC.doc.portal.invitedAt, null, 'claim released for the tail worker');
  assert.strictEqual(AC.doc.portal.inviteFailures, 1);
  // An agreement with no stored PDF at all (older ones) still gets its welcome.
  const older = setupInvite({ contract: { documents: {} } });
  pt._deps.ContractDocument = () => ({ findOne: () => ({ sort() { return this; }, lean: async () => null }) });
  const r2 = await pt.inviteContractUsers({ _id: 'c9' });
  assert.strictEqual(r2.sent, 2);
  assert.ok(r2.results.every((x) => x.ok && x.attached === false));
  assert.ok(older.sent.every((m) => !m.attachments));
});
t('package missing → nothing sent, no claim', async () => {
  const { AC, sent } = setupInvite({ contract: { package: null, needsAttention: 'package_missing' } });
  const r = await pt.inviteContractUsers({ _id: 'c9' });
  assert.strictEqual(r.skipped, 'package_missing');
  assert.strictEqual(sent.length, 0);
  assert.strictEqual(AC.doc.portal.invitedAt, null);
});
t('every send failing releases the claim so a retry can send', async () => {
  const { AC } = setupInvite({ sendOk: false });
  const r = await pt.inviteContractUsers({ _id: 'c9' });
  assert.strictEqual(r.sent, 0);
  assert.ok(r.results.every((x) => !x.ok && x.error === 'smtp down'));
  assert.strictEqual(AC.doc.portal.invitedAt, null);
  assert.strictEqual(AC.doc.portal.inviteFailures, 1, 'counted for the retry backoff');
});
t('Resend not configured: the claim goes back without counting a failure (the tail worker sends it once Resend is set up)', async () => {
  const { AC } = setupInvite({ sendResult: { ok: false, skipped: 'resend_not_configured' } });
  const w = require('../../workers/contractTailWorker');
  for (let i = 0; i < w.MAX_INVITE_FAILURES + 1; i += 1) {
    const r = await pt.inviteContractUsers({ _id: 'c9' });
    assert.strictEqual(r.sent, 0);
    assert.ok(r.results.length === 2 && r.results.every((x) => !x.ok && x.error === 'resend_not_configured'));
    assert.strictEqual(AC.doc.portal.invitedAt, null, 'claim released');
    assert.ok(!AC.doc.portal.inviteFailures, `run ${i + 1}: not counted`);
    assert.ok(!AC.doc.portal.lastInviteFailureAt);
  }
  assert.strictEqual(w.inviteRetryDue(AC.doc), true, 'still due for the tail worker');
});
t('Resend not configured on a forced resend: invitedAt goes back to what it was', async () => {
  const before = new Date('2026-11-01T10:00:00Z');
  for (const invitedAt of [null, before]) {
    const { AC } = setupInvite({ sendResult: { ok: false, skipped: 'resend_not_configured' }, contract: { portal: { invitedAt, inviteCount: invitedAt ? 1 : 0 } } });
    const r = await pt.inviteContractUsers({ _id: 'c9' }, { force: true, user: 'admin' });
    assert.strictEqual(r.sent, 0);
    assert.strictEqual(AC.doc.portal.invitedAt ? new Date(AC.doc.portal.invitedAt).toISOString() : null, invitedAt ? before.toISOString() : null);
    assert.ok(!AC.doc.portal.inviteFailures);
  }
});
t('a real failure next to a Resend skip still counts', async () => {
  const { AC } = setupInvite({ sendResult: (a) => (a.to === 'jane@example.com' ? { ok: false, skipped: 'resend_not_configured' } : { ok: false, error: 'Resend is unavailable right now (HTTP 500)' }) });
  await pt.inviteContractUsers({ _id: 'c9' });
  assert.strictEqual(AC.doc.portal.inviteFailures, 1);
});
t('a later successful send resets the failure count', async () => {
  const { AC } = setupInvite({ contract: { portal: { invitedAt: null, inviteCount: 0, inviteFailures: 2 } } });
  const r = await pt.inviteContractUsers({ _id: 'c9' });
  assert.strictEqual(r.sent, 2);
  assert.strictEqual(AC.doc.portal.inviteFailures, 0);
  assert.strictEqual(AC.doc.portal.lastInviteFailureAt, null);
});

t('a custom c_ plan (frozen price table row) counts as a signed plan; an unknown key still waits (offer.hasSignedPackage)', async () => {
  const { sent } = setupInvite({
    contract: { package: 'c_ab12cd', priceTable: [{ package: 'c_ab12cd', label: 'Monitoring only', unitCents: 2500 }] },
  });
  const r = await pt.inviteContractUsers({ _id: 'c9' });
  assert.strictEqual(r.sent, 2);
  assert.strictEqual(sent.length, 2);
  const unknown = setupInvite({ contract: { package: 'c_zz99zz', priceTable: [] } });
  const r2 = await pt.inviteContractUsers({ _id: 'c9' });
  assert.strictEqual(r2.skipped, 'package_missing');
  assert.strictEqual(unknown.sent.length, 0);
});

group('linkExistingUsers / inviteUrlFor (S4, §3.6 and §4.5)');
t('linkExistingUsers adds the new contract to existing signer accounts only (no account is created)', async () => {
  reset();
  PU.add({ email: 'jane@example.com', name: 'Jane Example', passwordHash: '$2a$12$x', contracts: ['old1'] });
  PU.add({ email: 'other@example.com', name: 'Other', contracts: ['old2'] });
  const r = await pt.linkExistingUsers({
    _id: 'new1',
    purchasers: [
      { name: 'Jane Example', email: 'Jane@Example.com', signs: true },
      { name: 'Sam Example', email: 'sam@example.com', signs: true },
      { name: 'Listed Only', email: 'other@example.com', signs: false },
    ],
  });
  assert.deepStrictEqual(r.emails, ['jane@example.com', 'sam@example.com']);
  assert.strictEqual(r.matched, 1);
  assert.strictEqual(PU.rows.length, 2, 'sam@example.com gets no account before signing');
  assert.deepStrictEqual(PU.rows[0].contracts, ['old1', 'new1']);
  assert.deepStrictEqual(PU.rows[1].contracts, ['old2'], 'a non-signer is not linked');
  // Idempotent: a second send does not duplicate the link.
  await pt.linkExistingUsers({ _id: 'new1', purchasers: [{ name: 'Jane Example', email: 'jane@example.com' }] });
  assert.deepStrictEqual(PU.rows[0].contracts, ['old1', 'new1']);
});
t('linkExistingUsers loads the purchasers when given an id, and is a no-op for a missing contract', async () => {
  reset();
  PU.add({ email: 'jane@example.com', contracts: [] });
  pt._deps.AlarmContract = () => ({
    findById: (id) => ({ select: () => ({ lean: async () => (id === 'new2' ? { _id: 'new2', purchasers: [{ email: 'jane@example.com' }] } : null) }) }),
  });
  const r = await pt.linkExistingUsers('new2');
  assert.strictEqual(r.matched, 1);
  assert.deepStrictEqual(PU.rows[0].contracts, ['new2']);
  assert.deepStrictEqual(await pt.linkExistingUsers('missing'), { emails: [], matched: 0, modified: 0 });
});
t('inviteUrlFor issues a fresh invite token and keeps a portal next path (anything else is dropped)', async () => {
  reset();
  const u = PU.add({ email: 'jane@example.com' });
  const realEmails = require('../contracts/emails');
  pt._deps.emails = () => realEmails;
  const url = await pt.inviteUrlFor(u, { next: '/setup?contract=c9' });
  assert.match(url, /\/portal\/set-password\?next=%2Fsetup%3Fcontract%3Dc9#t=[A-Za-z0-9_-]{43}$/);
  const raw = decodeURIComponent(url.split('#t=')[1]);
  const peek = await pt.peekToken(raw, 'invite');
  assert.strictEqual(peek.valid, true);
  const evil = await pt.inviteUrlFor(u, { next: '//evil.example.com' });
  assert.ok(!/next=/.test(evil), 'an off-portal next is dropped');
  assert.strictEqual((await pt.peekToken(raw, 'invite')).valid, false, 'the earlier link is replaced');
});

group('contract tail worker: welcome retry backoff (pure)');
t('due at once without failures, then backs off 15 min doubling to 6 h, stops at the cap', () => {
  const w = require('../../workers/contractTailWorker');
  const now = new Date('2026-10-01T12:00:00Z');
  const ago = (min) => new Date(now.getTime() - min * 60 * 1000);
  assert.strictEqual(w.inviteRetryDue({ portal: { invitedAt: null } }, now), true);
  assert.strictEqual(w.inviteRetryDue({ portal: { invitedAt: now } }, now), false, 'already invited');
  assert.strictEqual(w.inviteRetryDue({ portal: { inviteFailures: 1, lastInviteFailureAt: ago(10) } }, now), false);
  assert.strictEqual(w.inviteRetryDue({ portal: { inviteFailures: 1, lastInviteFailureAt: ago(15) } }, now), true);
  assert.strictEqual(w.inviteRetryDue({ portal: { inviteFailures: 3, lastInviteFailureAt: ago(59) } }, now), false);
  assert.strictEqual(w.inviteRetryDue({ portal: { inviteFailures: 3, lastInviteFailureAt: ago(60) } }, now), true);
  assert.strictEqual(w.inviteBackoffMs(9), 6 * 60 * 60 * 1000);
  assert.strictEqual(w.inviteRetryDue({ portal: { inviteFailures: w.MAX_INVITE_FAILURES, lastInviteFailureAt: ago(9999) } }, now), false);
});

module.exports = done();
