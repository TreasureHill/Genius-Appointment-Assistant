/**
 * Signing track (docs/clients-portal-design.md §7, §9): the signing-link
 * token, app delivery (embedded signers, sequential turns, sign_request with
 * the token in the URL fragment, no CC/BCC, a MessageLog copy without the
 * token, fallback to DocuSign delivery without Resend), staff Resend (new link
 * versions), the review step's actions, the /api/portal/sign pages over HTTP,
 * the return-check budget, the sign reminder worker, the 5-minute poller, the
 * quick refresh plan and the company countersignature. No DB, no network:
 * models are stubbed (an in-memory contract where writes matter) and the
 * email provider is the emails._deps seam.
 */
const assert = require('assert');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const { t, group, done } = require('./contractHarness')(__filename);

const env = require('../../config/env');
const signers = require('../contracts/signers');
const docusign = require('../contracts/docusign');
const envelopeSync = require('../contracts/envelopeSync');
const eventLogger = require('../contracts/eventLogger');
const emails = require('../contracts/emails');
const AlarmContract = require('../../models/AlarmContract');
const signRouter = require('../../routes/portalSign');
const contractsRouter = require('../../routes/contracts');
const signReminderWorker = require('../../workers/signReminderWorker');
const docusignPoller = require('../../workers/docusignPoller');
const contractTailWorker = require('../../workers/contractTailWorker');

// ---------------------------------------------------------------------------
// Stubs (undone after each test) and a tiny in-memory contract
// ---------------------------------------------------------------------------
const originals = [];
function stub(obj, key, fn) {
  originals.push([obj, key, Object.prototype.hasOwnProperty.call(obj, key), obj[key]]);
  obj[key] = fn;
}
function restoreAll() {
  while (originals.length) {
    const [obj, key, had, val] = originals.pop();
    if (had) obj[key] = val;
    else delete obj[key];
  }
}
async function withStubs(fn) {
  try {
    await fn();
  } finally {
    restoreAll();
  }
}
// A mongoose-query look-alike: chainable and awaitable, .lean() resolves.
function q(value) {
  const p = Promise.resolve(value);
  const chain = { select: () => chain, sort: () => chain, limit: () => chain, lean: () => p, then: (a, b) => p.then(a, b) };
  return chain;
}

const getPath = (obj, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
function setPath(obj, path, value) {
  const keys = path.split('.');
  let o = obj;
  for (const k of keys.slice(0, -1)) {
    if (o[k] == null || typeof o[k] !== 'object') o[k] = {};
    o = o[k];
  }
  o[keys[keys.length - 1]] = value;
}
function sameVal(a, b) {
  if (a instanceof Date || b instanceof Date) return a != null && b != null && new Date(a).getTime() === new Date(b).getTime();
  return String(a) === String(b);
}
// Enough of Mongo's filter language for the writes under test: equality (null
// matches a missing field), $in, $nin, $ne; other operators are not checked.
function matches(doc, filter) {
  return Object.entries(filter || {}).every(([k, cond]) => {
    if (k.startsWith('$')) return true;
    const v = getPath(doc, k);
    if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
      if ('$in' in cond) return cond.$in.some((x) => (x == null ? v == null : sameVal(v, x)));
      if ('$nin' in cond) return !cond.$nin.some((x) => (x == null ? v == null : sameVal(v, x)));
      if ('$ne' in cond) return cond.$ne == null ? v != null : !sameVal(v, cond.$ne);
      return true;
    }
    if (cond == null) return v == null;
    return sameVal(v, cond);
  });
}
function applyUpdate(doc, update) {
  for (const [k, v] of Object.entries(update.$set || {})) setPath(doc, k, v);
  for (const [k, v] of Object.entries(update.$inc || {})) setPath(doc, k, (Number(getPath(doc, k)) || 0) + v);
  for (const [k, v] of Object.entries(update.$push || {})) {
    const list = getPath(doc, k) || [];
    setPath(doc, k, [...list, ...(v && v.$each ? v.$each : [v])]);
  }
}

// AlarmContract backed by one in-memory contract: reads return a copy,
// updateOne applies the update when its filter matches.
function memoryContract(state, rec) {
  stub(AlarmContract, 'findById', () => q(structuredClone(state)));
  stub(AlarmContract, 'updateOne', async (filter, update) => {
    rec.updates.push({ filter, update });
    if (!matches(state, filter)) return { modifiedCount: 0 };
    applyUpdate(state, update);
    return { modifiedCount: 1 };
  });
  stub(AlarmContract, 'refreshStatus', async () => ({ from: state.status, to: state.status, changed: false }));
}

// The email provider, the stored copy and the history, recorded. The email
// builders themselves are the real ones.
const SETTING = {
  alarm: { contractsCcEmail: 'contracts@example.com', brand: { companyName: 'Acme Alarms', email: 'hello@example.com', phone: '416-555-0100' } },
  schedule: { timezone: 'America/Toronto' },
};
function mailStubs(rec, mail = { configured: true }, setting = SETTING) {
  const d = emails._deps;
  stub(d, 'emailConfigured', () => mail.configured);
  stub(d, 'sendEmail', async (msg) => {
    rec.mails.push(msg);
    return { messageId: `msg-${rec.mails.length}` };
  });
  stub(d, 'getSetting', async () => setting);
  stub(d, 'logMessage', async (row) => {
    rec.logs.push(row);
    return row;
  });
  stub(d, 'logContractEvent', async (ev) => {
    rec.events.push(ev);
    return ev;
  });
  stub(d, 'renderEmail', async () => null);
  stub(d, 'emailLogo', async () => null);
  stub(eventLogger, 'logContractEvent', async (ev) => {
    rec.events.push(ev);
    return ev;
  });
}
const newRec = () => ({ updates: [], mails: [], logs: [], events: [], alerts: [], calls: [] });

// The signing token in an email's HTML (…/portal/sign#t=<token>).
function tokenIn(html) {
  const m = /\/portal\/sign#t=([^"'<>\s&]+)/.exec(String(html || ''));
  return m ? decodeURIComponent(m[1]) : null;
}

// ---------------------------------------------------------------------------
// Fixtures (fictional)
// ---------------------------------------------------------------------------
const CID = '6560a0000000000000000a01';
const NOW = new Date('2026-12-02T16:00:00Z'); // 11:00 in Toronto
const PRICE_ROWS = [
  { package: 'basic', label: 'Basic monitoring', unitCents: 2500, taxBps: 1300, taxCents: 325, totalCents: 2825, taxLabel: 'HST', currency: 'cad' },
  { package: 'smart', label: 'Smart monitoring', unitCents: 3500, taxBps: 1300, taxCents: 455, totalCents: 3955, taxLabel: 'HST', currency: 'cad' },
];
const signer = (n, name, email, extra = {}) => ({
  role: n === 1 ? 'buyer' : 'coBuyer',
  name,
  email,
  phone: `416-555-010${n}`,
  signs: true,
  recipientId: String(n),
  routingOrder: n,
  clientUserId: `r${n}-${CID}`,
  signStatus: n === 1 ? 'sent' : 'created',
  signLinkVersion: 0,
  signRequestSentAt: null,
  signReminderCount: 0,
  lastSignReminderAt: null,
  ...extra,
});
// An app-delivered agreement out for signature: Jane signs first, then John.
const appContract = (o = {}) => ({
  _id: CID,
  number: 'GA-2026-00010',
  clientType: 'lot',
  lot: '6560a0000000000000000b01',
  project: '6560a0000000000000000c01',
  status: 'sent',
  isCurrent: true,
  signingMode: 'remote',
  property: { projectName: 'Example Heights', lotNumber: '0010' },
  priceTable: PRICE_ROWS,
  cancelPolicy: 'end_of_month',
  envelope: {
    id: 'env-app-1',
    status: 'sent',
    delivery: 'app',
    sentAt: new Date('2026-12-01T15:00:00Z'),
    reviews: [],
    signEmailProblem: { at: null, message: '' },
  },
  purchasers: [signer(1, 'Jane Example', 'jane@example.com'), signer(2, 'John Example', 'john@example.com')],
  portal: { openRequests: 0 },
  ...o,
});
const claimsFor = (c, i, extra = {}) => ({ cid: String(c._id), rid: c.purchasers[i].recipientId, eid: c.envelope.id, v: c.purchasers[i].signLinkVersion || 0, ...extra });
const tokenFor = (c, i, { now = NOW, version } = {}) =>
  signers.issueSignToken(
    { contractId: c._id, recipientId: c.purchasers[i].recipientId, envelopeId: c.envelope.id, version: version == null ? c.purchasers[i].signLinkVersion : version },
    { now }
  ).token;

// ===========================================================================
group('signing link token and embedded signers');

t('issue → verify: aud "sign", claims cid/rid/eid/v, 45 days; expired, forged, staff or portal tokens never verify', () => {
  const { token, expiresAt } = signers.issueSignToken({ contractId: CID, recipientId: '1', envelopeId: 'env-app-1', version: 2 }, { now: NOW });
  assert.strictEqual(expiresAt.getTime() - NOW.getTime(), 45 * 24 * 60 * 60 * 1000);
  assert.strictEqual(signers.SIGN_LINK_TTL_DAYS, 45);
  assert.deepStrictEqual(signers.verifySignToken(token, { now: NOW }), { ok: true, claims: { cid: CID, rid: '1', eid: 'env-app-1', v: 2 } });
  assert.strictEqual(jwt.decode(token).aud, 'sign');
  const later = new Date(NOW.getTime() + 46 * 24 * 60 * 60 * 1000);
  assert.deepStrictEqual(signers.verifySignToken(token, { now: later }), { ok: false, reason: 'expired' });
  assert.deepStrictEqual(signers.verifySignToken(token, { now: NOW, secret: 'another-secret' }), { ok: false, reason: 'invalid' });
  // Its own secret, derived from JWT_SECRET and different from the staff and portal ones.
  assert.ok(env.sign.jwtSecret && env.sign.jwtSecret !== env.jwtSecret && env.sign.jwtSecret !== env.portal.jwtSecret);
  const claims = { cid: CID, rid: '1', eid: 'env-app-1', v: 0 };
  for (const forged of [
    jwt.sign({ id: 'u-1', username: 'staff.example' }, env.jwtSecret),
    jwt.sign(claims, env.jwtSecret, { audience: 'sign' }),
    jwt.sign(claims, env.portal.jwtSecret, { audience: 'sign' }),
    jwt.sign(claims, env.sign.jwtSecret), // no audience
    jwt.sign({ rid: '1', eid: 'env-app-1' }, env.sign.jwtSecret, { audience: 'sign' }), // no contract
  ]) {
    assert.strictEqual(signers.verifySignToken(forged, { now: NOW }).ok, false);
  }
  for (const junk of ['', 'abc', 'x'.repeat(2001), null, 42]) assert.deepStrictEqual(signers.verifySignToken(junk), { ok: false, reason: 'invalid' });
});

t('app delivery makes remote signers embedded (r<n>-<contractId>); in person is decided by the signing mode; DocuSign delivery has none', () => {
  const people = [
    { role: 'buyer', name: 'Jane Example', email: 'jane@example.com', signs: true },
    { role: 'coBuyer', name: 'John Example', email: 'john@example.com', signs: true },
  ];
  assert.deepStrictEqual(signers.buildSigners(people, { contractId: CID, embedded: true }).map((s) => s.clientUserId), [`r1-${CID}`, `r2-${CID}`]);
  assert.deepStrictEqual(signers.buildSigners(people, { contractId: CID }).map((s) => s.clientUserId), [null, null]);
  assert.deepStrictEqual(
    signers.buildSigners(people, { mode: 'in_person', contractId: CID, embedded: true }).map((s) => s.clientUserId),
    [`${CID}-1`, `${CID}-2`]
  );
});

t('signerName / signerEmail (R3-02): one value for the envelope, the company signer and every recipient view', () => {
  assert.strictEqual(signers.signerName({ name: '  Jane\u00A0 \tExample ', email: 'J@Example.com' }), 'Jane Example');
  assert.strictEqual(signers.signerName({ name: '   ', email: ' J@Example.com ' }), 'j@example.com');
  assert.strictEqual(signers.signerEmail({ email: ' Jane@Example.COM ' }), 'jane@example.com');
  assert.strictEqual(signers.signerEmail(null), '');
  const built = signers.buildSigners([{ name: 'Jane\u00A0 Example', email: 'Jane@Example.com' }], { contractId: CID, embedded: true });
  assert.deepStrictEqual([built[0].name, built[0].email], ['Jane Example', 'jane@example.com']);
  const company = signers.companySignerSpec({ name: 'Sam  Staff', email: 'Sam@Example.com' }, { after: 1, contractId: CID });
  assert.deepStrictEqual([company.name, company.email], ['Sam Staff', 'sam@example.com']);
});

// ===========================================================================
group('delivery, turns and link states (pure)');

t('effective delivery: app only while Resend is configured (else DocuSign, with the reason); Settings "docusign"; none in person', async () => {
  await withStubs(async () => {
    let resend = true;
    stub(envelopeSync._deps, 'monitoringEmailConfigured', () => resend);
    const remote = { signingMode: 'remote' };
    assert.deepStrictEqual(envelopeSync.effectiveDelivery(remote, { signingEmail: 'app' }), { delivery: 'app', reason: '' });
    assert.deepStrictEqual(envelopeSync.effectiveDelivery(remote, {}), { delivery: 'app', reason: '' }); // 'app' is the default
    const viaDocusign = envelopeSync.effectiveDelivery(remote, { signingEmail: 'docusign' });
    assert.strictEqual(viaDocusign.delivery, 'docusign');
    assert.ok(/Settings/.test(viaDocusign.reason));
    resend = false;
    const fallback = envelopeSync.effectiveDelivery(remote, { signingEmail: 'app' });
    assert.strictEqual(fallback.delivery, 'docusign');
    assert.ok(/Resend/.test(fallback.reason));
    assert.deepStrictEqual(envelopeSync.effectiveDelivery({ signingMode: 'in_person' }, { signingEmail: 'app' }), { delivery: '', reason: '' });
    assert.strictEqual(envelopeSync.isAppDelivery(appContract()), true);
    assert.strictEqual(envelopeSync.isAppDelivery(appContract({ envelope: { ...appContract().envelope, delivery: 'docusign' } })), false);
    assert.strictEqual(envelopeSync.isAppDelivery(appContract({ signingMode: 'in_person' })), false);
  });
});

t('sequential turns: the lowest unsigned routing order, then the next signer, then the company; nobody once declined or not out', () => {
  const c = appContract();
  assert.deepStrictEqual(envelopeSync.currentTurn(c), { indexes: [0], company: false });
  assert.strictEqual(envelopeSync.waitingFor(c, 1), 'Jane');
  assert.strictEqual(envelopeSync.waitingFor(c, 0), '');
  c.purchasers[0].signStatus = 'completed';
  assert.deepStrictEqual(envelopeSync.currentTurn(c), { indexes: [1], company: false });
  assert.strictEqual(envelopeSync.waitingFor(c, 0), 'John');
  c.purchasers[1].signStatus = 'signed';
  assert.deepStrictEqual(envelopeSync.currentTurn(c), { indexes: [], company: false });
  c.companySigner = { name: 'Sam Staff', recipientId: '3', clientUserId: `c3-${CID}`, signStatus: 'sent' };
  assert.deepStrictEqual(envelopeSync.currentTurn(c), { indexes: [], company: true });
  const declined = appContract();
  declined.purchasers[0].signStatus = 'declined';
  assert.deepStrictEqual(envelopeSync.currentTurn(declined), { indexes: [], company: false });
  assert.deepStrictEqual(envelopeSync.currentTurn(appContract({ envelope: { id: 'env-app-1', status: 'completed', delivery: 'app' } })), { indexes: [], company: false });
});

t('signLinkState: ok; agreement_changed; link_replaced; already_signed; not_available', () => {
  const c = appContract();
  assert.deepStrictEqual(envelopeSync.signLinkState(c, claimsFor(c, 0)).ok, true);
  assert.strictEqual(envelopeSync.signLinkState(c, claimsFor(c, 1)).index, 1); // a waiting signer's link is valid
  assert.strictEqual(envelopeSync.signLinkState(c, claimsFor(c, 0, { eid: 'env-older' })).error, 'agreement_changed');
  assert.strictEqual(envelopeSync.signLinkState(c, claimsFor(c, 0, { rid: '9' })).error, 'agreement_changed');
  const replaced = appContract({ envelope: { ...c.envelope, status: 'voided' }, isCurrent: false, replacedBy: '6560a0000000000000000a99' });
  assert.strictEqual(envelopeSync.signLinkState(replaced, claimsFor(replaced, 0)).error, 'agreement_changed');
  assert.strictEqual(envelopeSync.signLinkState(c, claimsFor(c, 0, { v: 1 })).error, 'link_replaced');
  const bumped = appContract();
  bumped.purchasers[0].signLinkVersion = 1;
  assert.strictEqual(envelopeSync.signLinkState(bumped, claimsFor(bumped, 0, { v: 0 })).error, 'link_replaced');
  const signed = appContract();
  signed.purchasers[0].signStatus = 'completed';
  assert.strictEqual(envelopeSync.signLinkState(signed, claimsFor(signed, 0)).error, 'already_signed');
  assert.strictEqual(envelopeSync.signLinkState(appContract({ envelope: { ...c.envelope, status: 'completed' } }), claimsFor(c, 1)).error, 'already_signed');
  const voided = appContract({ envelope: { ...c.envelope, status: 'voided' } });
  assert.strictEqual(envelopeSync.signLinkState(voided, claimsFor(voided, 0)).error, 'not_available');
  const viaDocusign = appContract({ envelope: { ...c.envelope, delivery: 'docusign' } });
  assert.strictEqual(envelopeSync.signLinkState(viaDocusign, claimsFor(viaDocusign, 0)).error, 'not_available');
  assert.strictEqual(envelopeSync.signLinkState(null, claimsFor(c, 0)).error, 'not_available');
});

t('the return URL names the contract and the recipient, never the token', () => {
  const u = envelopeSync.signReturnUrl(CID, '2');
  assert.strictEqual(u, `${env.appUrl}/portal/sign/done?c=${CID}&r=2`);
  assert.ok(!/[#?&]t=|token/.test(u));
});

// ===========================================================================
group('signing emails (envelopeSync, real email builders)');

t('sign_request goes to the signer whose turn it is, once; the token rides in the URL fragment; no CC, no BCC; the stored copy has no token', async () => {
  await withStubs(async () => {
    const rec = newRec();
    const state = appContract();
    memoryContract(state, rec);
    mailStubs(rec);
    stub(envelopeSync._deps, 'now', () => NOW);

    const r = await envelopeSync.sendSignRequests(CID, { actor: 'system' });
    assert.deepStrictEqual(r, { sent: 1, failed: 0, reasons: [] });
    assert.strictEqual(rec.mails.length, 1);
    const mail = rec.mails[0];
    assert.strictEqual(mail.to, 'jane@example.com');
    assert.strictEqual(mail.cc, undefined);
    assert.strictEqual(mail.bcc, undefined); // contractsCcEmail is set, but a personal link never goes to a shared inbox
    const token = tokenIn(mail.html);
    assert.ok(token, 'signing link in the email');
    assert.deepStrictEqual(signers.verifySignToken(token, { now: NOW }), { ok: true, claims: { cid: CID, rid: '1', eid: 'env-app-1', v: 0 } });
    assert.ok(!/[?&](t|token)=/.test(mail.html), 'never in a query string');
    // The stored copy (MessageLog) is redacted.
    assert.strictEqual(rec.logs.length, 1);
    assert.ok(rec.logs[0].body.includes('#t=redacted'));
    assert.ok(!rec.logs[0].body.includes(token));
    assert.strictEqual(rec.logs[0].sendGroup, `contract:${CID}:sign_request`);
    const ev = rec.events.find((e) => e.type === 'sign_request_sent');
    assert.ok(ev && ev.meta.to === 'jane@example.com' && !JSON.stringify(ev).includes(token));
    // Claimed before the send: once per signer.
    const claim = rec.updates[0];
    assert.strictEqual(claim.filter['purchasers.0.signRequestSentAt'], null);
    assert.strictEqual(state.purchasers[0].signRequestSentAt.getTime(), NOW.getTime());
    assert.strictEqual(state.purchasers[1].signRequestSentAt, null);

    assert.deepStrictEqual(await envelopeSync.sendSignRequests(CID), { sent: 0, failed: 0, reasons: [], skipped: 'nothing_due' });
    assert.strictEqual(rec.mails.length, 1);

    // Jane signed (Connect, the return page or the poller): John's turn.
    state.purchasers[0].signStatus = 'completed';
    assert.strictEqual((await envelopeSync.sendSignRequests(CID)).sent, 1);
    assert.strictEqual(rec.mails[1].to, 'john@example.com');
    assert.strictEqual(signers.verifySignToken(tokenIn(rec.mails[1].html), { now: NOW }).claims.rid, '2');
  });
});

t('a signing email that cannot go out gives the claim back, records "Signing email not delivered", logs email_failed; a later success clears it', async () => {
  await withStubs(async () => {
    const rec = newRec();
    const state = appContract();
    const mail = { configured: false };
    memoryContract(state, rec);
    mailStubs(rec, mail);
    let now = NOW;
    stub(envelopeSync._deps, 'now', () => now);

    const r = await envelopeSync.sendSignRequests(CID);
    assert.deepStrictEqual(r, { sent: 0, failed: 1, reasons: ['resend_not_configured'] });
    assert.strictEqual(rec.mails.length, 0);
    assert.strictEqual(state.purchasers[0].signRequestSentAt, null); // retried later
    assert.strictEqual(state.envelope.signEmailProblem.at.getTime(), NOW.getTime());
    assert.ok(/Signing email not delivered/.test(state.envelope.signEmailProblem.message));
    assert.ok(state.envelope.signEmailProblem.message.includes('Jane Example'));
    const failed = rec.events.find((e) => e.type === 'email_failed');
    assert.ok(failed && failed.meta.kind === 'sign_request' && failed.meta.skipped === 'resend_not_configured');

    // The first failure's time is kept (the 1-hour alert counts from it).
    now = new Date(NOW.getTime() + 30 * 60 * 1000);
    await envelopeSync.sendSignRequests(CID);
    assert.strictEqual(state.envelope.signEmailProblem.at.getTime(), NOW.getTime());

    mail.configured = true;
    assert.strictEqual((await envelopeSync.sendSignRequests(CID)).sent, 1);
    assert.deepStrictEqual(state.envelope.signEmailProblem, { at: null, message: '' });
  });
});

t('DocuSign delivery: the app sends no signing email', async () => {
  await withStubs(async () => {
    const rec = newRec();
    const state = appContract({ envelope: { ...appContract().envelope, delivery: 'docusign' } });
    memoryContract(state, rec);
    mailStubs(rec);
    assert.deepStrictEqual(await envelopeSync.sendSignRequests(CID), { sent: 0, failed: 0, reasons: [], skipped: 'not_app_delivery' });
    assert.strictEqual(rec.mails.length, 0);
    assert.deepStrictEqual(await envelopeSync.sendSignReminder(state, 0, { reminderNumber: 1 }), { ok: false, skipped: 'not_app_delivery' });
  });
});

t('staff Resend (app delivery): a new link version for every unsigned signer, a fresh sign_request now, older links answer link_replaced', async () => {
  await withStubs(async () => {
    const rec = newRec();
    const state = appContract();
    state.purchasers[0].signRequestSentAt = new Date('2026-12-01T15:00:05Z');
    const oldToken = tokenFor(state, 0);
    memoryContract(state, rec);
    mailStubs(rec);
    stub(envelopeSync._deps, 'now', () => NOW);
    stub(docusign, 'resendEnvelope', async () => {
      throw new Error('DocuSign must not be asked to resend an app-delivered envelope');
    });

    await envelopeSync.resendContract(CID, { user: 'staff.example' });
    assert.deepStrictEqual(state.purchasers.map((p) => p.signLinkVersion), [1, 1]);
    assert.strictEqual(rec.mails.length, 1);
    assert.strictEqual(rec.mails[0].to, 'jane@example.com');
    const fresh = signers.verifySignToken(tokenIn(rec.mails[0].html), { now: NOW });
    assert.strictEqual(fresh.claims.v, 1);
    assert.strictEqual(envelopeSync.signLinkState(state, fresh.claims).ok, true);
    assert.strictEqual(envelopeSync.signLinkState(state, signers.verifySignToken(oldToken, { now: NOW }).claims).error, 'link_replaced');
    const resent = rec.events.find((e) => e.type === 'resent');
    assert.strictEqual(resent.meta.delivery, 'app');
    assert.strictEqual(resent.actorName, 'staff.example');
  });
  // Without Resend the new links cannot go out: the staff user is told.
  await withStubs(async () => {
    const rec = newRec();
    const state = appContract();
    memoryContract(state, rec);
    mailStubs(rec, { configured: false });
    await assert.rejects(envelopeSync.resendContract(CID, { user: 'staff.example' }), (e) => e.code === 'not_configured' && e.status === 503);
  });
});

t('staff Resend (DocuSign delivery): DocuSign re-sends its own emails', async () => {
  await withStubs(async () => {
    const rec = newRec();
    const state = appContract({ envelope: { ...appContract().envelope, delivery: 'docusign' } });
    memoryContract(state, rec);
    mailStubs(rec);
    const asked = [];
    stub(docusign, 'resendEnvelope', async (id) => asked.push(id));
    await envelopeSync.resendContract(CID, { user: 'staff.example' });
    assert.deepStrictEqual(asked, ['env-app-1']);
    assert.strictEqual(rec.mails.length, 0);
    assert.strictEqual(rec.events.find((e) => e.type === 'resent').meta.delivery, 'docusign');
  });
});

t('sign reminder: claimed on the count (once), the count given back when the send fails', async () => {
  await withStubs(async () => {
    const rec = newRec();
    const state = appContract();
    state.purchasers[0].signRequestSentAt = new Date('2026-11-29T15:00:00Z');
    const mail = { configured: true };
    memoryContract(state, rec);
    mailStubs(rec, mail);
    stub(envelopeSync._deps, 'now', () => NOW);

    const ok = await envelopeSync.sendSignReminder(structuredClone(state), 0, { reminderNumber: 1 });
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(state.purchasers[0].signReminderCount, 1);
    assert.strictEqual(state.purchasers[0].lastSignReminderAt.getTime(), NOW.getTime());
    assert.ok(/Reminder/.test(rec.mails[0].subject));
    assert.strictEqual(rec.mails[0].bcc, undefined);
    assert.ok(tokenIn(rec.mails[0].html));
    // The same reminder again (another worker run racing): claimed, not sent.
    assert.deepStrictEqual(await envelopeSync.sendSignReminder(appContract(), 0, { reminderNumber: 1 }), { ok: false, skipped: 'claimed' });
    assert.strictEqual(rec.mails.length, 1);

    mail.configured = false;
    const before = state.purchasers[0].lastSignReminderAt;
    const failed = await envelopeSync.sendSignReminder(structuredClone(state), 0, { reminderNumber: 2 });
    assert.strictEqual(failed.ok, false);
    assert.strictEqual(state.purchasers[0].signReminderCount, 1);
    assert.strictEqual(state.purchasers[0].lastSignReminderAt.getTime(), before.getTime());
  });
});

// ===========================================================================
group('review step actions');

t('recordReview: which PDF this signer reviewed, once per recipient and PDF', async () => {
  await withStubs(async () => {
    const rec = newRec();
    const state = appContract();
    memoryContract(state, rec);
    mailStubs(rec);
    stub(envelopeSync._deps, 'now', () => NOW);
    assert.strictEqual(await envelopeSync.recordReview(structuredClone(state), 0, { pdfSha256: 'abc123' }), true);
    assert.deepStrictEqual(state.envelope.reviews, [{ recipientId: '1', reviewedAt: NOW, pdfSha256: 'abc123' }]);
    const ev = rec.events.find((e) => e.type === 'sign_reviewed');
    assert.strictEqual(ev.meta.pdfSha256, 'abc123');
    assert.strictEqual(ev.actor, 'homeowner');
    assert.strictEqual(await envelopeSync.recordReview(structuredClone(state), 0, { pdfSha256: 'abc123' }), false);
    assert.strictEqual(state.envelope.reviews.length, 1);
  });
});

t('requestCorrection: a portal request with the text, a minimal staff alert without it, a confirmation to this signer only', async () => {
  await withStubs(async () => {
    const rec = newRec();
    const state = appContract();
    memoryContract(state, rec);
    mailStubs(rec);
    stub(emails, 'sendAdminAlert', async (a) => {
      rec.alerts.push(a);
      return { ok: true };
    });
    await assert.rejects(envelopeSync.requestCorrection(state, 0, { message: '   ' }), (e) => e.code === 'validation_failed');
    const text = 'The lot number is wrong: it should be 0011.';
    assert.deepStrictEqual(await envelopeSync.requestCorrection(state, 0, { message: text }), { ok: true });
    const ev = rec.events.find((e) => e.type === 'portal_request');
    assert.strictEqual(ev.message, text);
    assert.deepStrictEqual(ev.meta, { requestType: 'agreement_correction', recipientId: '1', via: 'sign' });
    assert.strictEqual(state.portal.openRequests, 1);
    assert.strictEqual(rec.alerts.length, 1);
    assert.strictEqual(rec.alerts[0].minimal, true);
    assert.ok(!JSON.stringify(rec.alerts[0]).includes('0011'), 'the client text stays out of the alert');
    // The request_received confirmation goes to this signer only (not the co-signer).
    assert.strictEqual(rec.mails.length, 1);
    assert.strictEqual(rec.mails[0].to, 'jane@example.com');
    assert.strictEqual(rec.mails[0].cc, undefined);
    assert.ok(!rec.mails[0].html.includes(text), 'the confirmation does not echo the text');
  });
});

t('declineBySigner: voids with the fixed "Declined by the client", marks the agreement and the signer declined, alerts staff', async () => {
  await withStubs(async () => {
    const rec = newRec();
    const state = appContract();
    memoryContract(state, rec);
    mailStubs(rec);
    stub(envelopeSync._deps, 'now', () => NOW);
    stub(emails, 'sendAdminAlert', async (a) => {
      rec.alerts.push(a);
      return { ok: true };
    });
    const voids = [];
    stub(docusign, 'voidEnvelope', async (id, reason) => voids.push([id, reason]));
    await envelopeSync.declineBySigner(CID, { recipientId: '1', reason: 'We bought a different\nsystem' });
    assert.deepStrictEqual(voids, [['env-app-1', 'Declined by the client']]); // never the signer's own words
    assert.strictEqual(state.envelope.status, 'declined');
    assert.strictEqual(state.envelope.declinedReason, 'We bought a different system');
    assert.strictEqual(state.purchasers[0].signStatus, 'declined');
    const ev = rec.events.find((e) => e.type === 'declined');
    assert.strictEqual(ev.meta.via, 'sign');
    assert.strictEqual(rec.alerts[0].alertKind, 'declined');
  });
  await withStubs(async () => {
    const rec = newRec();
    memoryContract(appContract({ envelope: { ...appContract().envelope, status: 'completed' } }), rec);
    stub(docusign, 'voidEnvelope', async () => {
      throw new Error('must not void');
    });
    await assert.rejects(envelopeSync.declineBySigner(CID, { recipientId: '1' }), (e) => e.code === 'invalid_state');
  });
});

// ===========================================================================
group('/api/portal/sign over HTTP (stubbed collaborators)');

const SIGN_DEPS = { ...signRouter._deps };
let signServer = null;
let signBase = '';
const signState = { contract: null, calls: [], now: NOW, configured: true };
async function signCall(path, body, { contentType = 'application/json' } = {}) {
  const res = await fetch(`${signBase}${path}`, {
    method: 'POST',
    headers: { 'content-type': contentType },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const buf = Buffer.from(await res.arrayBuffer());
  let json = null;
  try {
    json = JSON.parse(buf.toString());
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, json, buf };
}
const record = (name) => async (...args) => {
  signState.calls.push([name, ...args]);
  return { ok: true };
};

t('setup', async () => {
  Object.assign(signRouter._deps, {
    now: () => signState.now,
    docusignConfigured: () => signState.configured,
    loadContract: async () => (signState.contract ? structuredClone(signState.contract) : null),
    unsignedMeta: async () => ({ sha256: 'f'.repeat(64), size: 1234 }),
    loadUnsigned: async () => ({ data: Buffer.from('%PDF-1.4 unsigned agreement') }),
    getSetting: async () => SETTING,
    createRecipientView: async (envelopeId, a) => {
      signState.calls.push(['createRecipientView', envelopeId, a]);
      return { url: 'https://demo.docusign.net/Signing/StartInSession.aspx?t=one-time' };
    },
    applyEnvelopeStatus: record('applyEnvelopeStatus'),
    // In memory, the rule statusCheckFilter gives the database: nothing
    // (Connect, poller, refresh, an earlier return) in the last 15 minutes.
    claimStatusCheck: async (c, now) => {
      const e = signState.contract.envelope;
      const quietBefore = now.getTime() - signRouter.helpers.STATUS_CHECK_GAP_MS;
      const due = String(e.id) === String(c.envelope.id) && [e.lastConnectAt, e.lastSyncedAt].every((d) => !d || new Date(d).getTime() < quietBefore);
      signState.calls.push(['claimStatusCheck', due]);
      if (due) e.lastSyncedAt = now;
      return due;
    },
    recordReview: record('recordReview'),
    requestCorrection: record('requestCorrection'),
    declineBySigner: record('declineBySigner'),
    logContractEvent: record('logContractEvent'),
    countRecentCorrections: async () => signState.corrections || 0,
  });
  const app = express();
  app.use(express.json());
  app.use('/api/portal/sign', signRouter);
  signServer = http.createServer(app);
  await new Promise((r) => signServer.listen(0, '127.0.0.1', r));
  signBase = `http://127.0.0.1:${signServer.address().port}/api/portal/sign`;
});

function resetSign(contract = appContract()) {
  signState.contract = contract;
  signState.calls = [];
  signState.now = NOW;
  signState.configured = true;
  signState.corrections = 0;
  signRouter.helpers.resetReturnChecks();
}
const callsOf = (name) => signState.calls.filter((c) => c[0] === name);

t('no-store on every answer; JSON only; a missing, forged or expired token answers 400 / 410', async () => {
  resetSign();
  const missing = await signCall('/review', {});
  assert.strictEqual(missing.status, 400);
  assert.strictEqual(missing.json.error, 'invalid_token');
  assert.strictEqual(missing.headers.get('cache-control'), 'private, no-store');
  const forged = await signCall('/review', { token: jwt.sign(claimsFor(appContract(), 0), env.jwtSecret, { audience: 'sign' }) });
  assert.strictEqual(forged.status, 400);
  const old = tokenFor(appContract(), 0, { now: new Date(NOW.getTime() - 46 * 24 * 60 * 60 * 1000) });
  const expired = await signCall('/review', { token: old });
  assert.strictEqual(expired.status, 410);
  assert.strictEqual(expired.json.error, 'link_expired');
  const form = await signCall('/review', `token=${tokenFor(appContract(), 0)}`, { contentType: 'application/x-www-form-urlencoded' });
  assert.strictEqual(form.status, 415);
  signState.contract = null;
  const gone = await signCall('/review', { token: tokenFor(appContract(), 0) });
  assert.strictEqual(gone.status, 409);
  assert.strictEqual(gone.json.error, 'not_available');
});

t('a withdrawn agreement (R4-04): the link says the company withdrew it and how to reach us; other ended agreements keep the plain sentence plus the phone', async () => {
  resetSign();
  const c = appContract();
  signState.contract = { ...appContract(), status: 'voided', envelope: { ...appContract().envelope, status: 'voided', voidedAt: NOW } };
  for (const path of ['/review', '/view', '/document']) {
    const r = await signCall(path, { token: tokenFor(c, 0) });
    assert.deepStrictEqual([r.status, r.json.error], [409, 'not_available'], path);
    assert.strictEqual(r.json.message, 'Acme Alarms withdrew this agreement, so it can no longer be signed. If you have a question, call us at 416-555-0100.', path);
  }
  const H = signRouter.helpers;
  assert.strictEqual(H.unavailableMessage({ envelope: { status: 'declined' } }, { companyName: 'Acme Alarms', phone: '416-555-0100' }), 'This agreement can no longer be signed online. If you have a question, call us at 416-555-0100.');
  assert.strictEqual(H.unavailableMessage({ envelope: { status: 'voided' } }, { email: 'hello@example.com' }), 'This agreement was withdrawn, so it can no longer be signed. If you have a question, email us at hello@example.com.');
  assert.strictEqual(H.unavailableMessage({ envelope: { status: 'voided' } }, {}), 'This agreement was withdrawn, so it can no longer be signed.');
  assert.ok(!/!/.test(H.unavailableMessage({ envelope: { status: 'voided' } }, { companyName: 'Acme Alarms', phone: '1' })));
});

t('/review: plans with price + HST = total, the plan choice for recipient 1 only, whose turn; never another signer\'s email or DocuSign ids', async () => {
  resetSign();
  const c = appContract();
  const first = await signCall('/review', { token: tokenFor(c, 0) });
  assert.strictEqual(first.status, 200, JSON.stringify(first.json));
  assert.deepStrictEqual(first.json.contract, { number: 'GA-2026-00010', property: 'Lot 0010, Example Heights' });
  assert.deepStrictEqual(first.json.signer, { name: 'Jane Example', firstName: 'Jane', recipientId: '1' });
  assert.deepStrictEqual(first.json.plans.map((p) => p.line), [
    'Basic monitoring: $25.00 + HST $3.25 = $28.25 a month',
    'Smart monitoring: $35.00 + HST $4.55 = $39.55 a month',
  ]);
  assert.strictEqual(first.json.choosesPlan, true);
  assert.deepStrictEqual(first.json.turn, { yours: true, waitingFor: '' });
  assert.strictEqual(first.json.cancel.policy, 'end_of_month');
  assert.ok(first.json.start);
  assert.strictEqual(first.json.company.name, 'Acme Alarms');
  assert.deepStrictEqual(first.json.document, { available: true, sha256: 'f'.repeat(64), size: 1234, filename: 'GA-2026-00010-agreement.pdf' });
  const second = await signCall('/review', { token: tokenFor(c, 1) });
  assert.strictEqual(second.json.choosesPlan, false);
  assert.deepStrictEqual(second.json.turn, { yours: false, waitingFor: 'Jane' });
  const raw = JSON.stringify(second.json);
  for (const hidden of ['jane@example.com', 'env-app-1', `r1-${CID}`, `r2-${CID}`, '416-555-0101', 'Jane Example']) {
    assert.ok(!raw.includes(hidden), `${hidden} must not reach the signing page`);
  }
});

t('/review: a later signer hears who chooses the plan and whether they already chose (first name only, never which plan); nothing for the chooser or a one-plan agreement (V-12)', async () => {
  const c = appContract();
  // Jane (recipient 1) has not signed: John hears that Jane chooses.
  resetSign();
  const before = await signCall('/review', { token: tokenFor(c, 1) });
  assert.strictEqual(before.status, 200, JSON.stringify(before.json));
  assert.strictEqual(before.json.choosesPlan, false);
  assert.deepStrictEqual(before.json.planChooser, { firstName: 'Jane', signed: false });
  // Jane signed (DocuSign says completed for her): John's turn, the plan is chosen.
  resetSign(appContract({ purchasers: [signer(1, 'Jane Example', 'jane@example.com', { signStatus: 'completed' }), signer(2, 'John Example', 'john@example.com', { signStatus: 'sent' })] }));
  const after = await signCall('/review', { token: tokenFor(c, 1) });
  assert.strictEqual(after.status, 200, JSON.stringify(after.json));
  assert.deepStrictEqual(after.json.turn, { yours: true, waitingFor: '' });
  assert.strictEqual(after.json.choosesPlan, false);
  assert.deepStrictEqual(after.json.planChooser, { firstName: 'Jane', signed: true });
  assert.strictEqual(after.json.plans.length, 2, 'both plans still listed: the choice is read when the envelope completes');
  const raw = JSON.stringify(after.json);
  for (const hidden of ['Jane Example', 'jane@example.com', 'env-app-1', `r1-${CID}`]) assert.ok(!raw.includes(hidden), `${hidden} must not reach the signing page`);
  // The chooser herself, and an agreement with one plan: nothing to say.
  resetSign();
  const own = await signCall('/review', { token: tokenFor(c, 0) });
  assert.strictEqual(own.json.choosesPlan, true);
  assert.strictEqual(own.json.planChooser, null);
  resetSign(appContract({ priceTable: [PRICE_ROWS[1]] }));
  const one = await signCall('/review', { token: tokenFor(c, 1) });
  assert.strictEqual(one.status, 200, JSON.stringify(one.json));
  assert.strictEqual(one.json.plans.length, 1);
  assert.strictEqual(one.json.choosesPlan, false);
  assert.strictEqual(one.json.planChooser, null);
  // No recipient 1 on file (an older agreement): no name to give.
  const H = signRouter.helpers;
  const odd = appContract({ purchasers: [signer(2, 'John Example', 'john@example.com'), signer(3, 'Jo Example', 'jo@example.com')] });
  assert.strictEqual(H.reviewData(odd, 1, { setting: SETTING }).planChooser, null);
});

t('/review answers 409 for a replaced link, a changed agreement and a signer who already signed', async () => {
  const c = appContract();
  resetSign(appContract({ purchasers: [signer(1, 'Jane Example', 'jane@example.com', { signLinkVersion: 1 }), c.purchasers[1]] }));
  const replaced = await signCall('/review', { token: tokenFor(c, 0, { version: 0 }) });
  assert.deepStrictEqual([replaced.status, replaced.json.error], [409, 'link_replaced']);
  resetSign(appContract({ envelope: { ...c.envelope, id: 'env-app-2' } }));
  const changed = await signCall('/review', { token: tokenFor(c, 0) });
  assert.deepStrictEqual([changed.status, changed.json.error], [409, 'agreement_changed']);
  resetSign(appContract({ purchasers: [signer(1, 'Jane Example', 'jane@example.com', { signStatus: 'completed' }), c.purchasers[1]] }));
  const signed = await signCall('/review', { token: tokenFor(c, 0) });
  assert.deepStrictEqual([signed.status, signed.json.error], [409, 'already_signed']);
});

t('/view: a waiting signer hears who signs first; the signer whose turn it is gets the ceremony (email authentication, return URL without the token); review recorded; sign_link_opened', async () => {
  resetSign();
  const c = appContract();
  const waiting = await signCall('/view', { token: tokenFor(c, 1) });
  assert.strictEqual(waiting.status, 409);
  assert.deepStrictEqual(waiting.json, { error: 'waiting', message: "Jane signs first — we'll email you when it's your turn.", waitingFor: 'Jane' });
  assert.strictEqual(callsOf('createRecipientView').length, 0);

  const token = tokenFor(c, 0);
  const ok = await signCall('/view', { token });
  assert.strictEqual(ok.status, 200, JSON.stringify(ok.json));
  assert.deepStrictEqual(ok.json, { url: 'https://demo.docusign.net/Signing/StartInSession.aspx?t=one-time' });
  const [, envelopeId, a] = callsOf('createRecipientView')[0];
  assert.strictEqual(envelopeId, 'env-app-1');
  assert.deepStrictEqual(
    { recipientId: a.recipientId, clientUserId: a.clientUserId, email: a.email, authenticationMethod: a.authenticationMethod },
    { recipientId: '1', clientUserId: `r1-${CID}`, email: 'jane@example.com', authenticationMethod: 'email' }
  );
  assert.strictEqual(a.returnUrl, `${env.appUrl}/portal/sign/done?c=${CID}&r=1`);
  assert.ok(!a.returnUrl.includes(token));
  const [, , index, reviewOpts] = callsOf('recordReview')[0];
  assert.strictEqual(index, 0);
  assert.deepStrictEqual(reviewOpts, { pdfSha256: 'f'.repeat(64) });
  const ev = callsOf('logContractEvent')[0][1];
  assert.strictEqual(ev.type, 'sign_link_opened');
  assert.deepStrictEqual(ev.meta, { recipientId: '1', envelopeId: 'env-app-1' });
});

t('/view: DocuSign says out of sequence → waiting; DocuSign not configured → 503; an upstream failure is not shown to the signer', async () => {
  const c = appContract();
  resetSign();
  signRouter._deps.createRecipientView = async () => {
    throw Object.assign(new Error('RECIPIENT_NOT_IN_SEQUENCE'), { code: 'not_your_turn' });
  };
  const seq = await signCall('/view', { token: tokenFor(c, 0) });
  assert.deepStrictEqual([seq.status, seq.json.error], [409, 'waiting']);
  signRouter._deps.createRecipientView = async () => {
    throw Object.assign(new Error('DocuSign said: INTERNAL_SERVER_ERROR at node 7'), { code: 'envelope_failed' });
  };
  const upstream = await signCall('/view', { token: tokenFor(c, 0) });
  assert.ok(upstream.status >= 500);
  assert.ok(!upstream.json.message.includes('node 7'));
  signState.configured = false;
  const off = await signCall('/view', { token: tokenFor(c, 0) });
  assert.deepStrictEqual([off.status, off.json.error], [503, 'not_configured']);
  // Back to the recording stub for the next tests.
  signRouter._deps.createRecipientView = async (envelopeId, a) => {
    signState.calls.push(['createRecipientView', envelopeId, a]);
    return { url: 'https://demo.docusign.net/Signing/StartInSession.aspx?t=one-time' };
  };
});

t('/view (R3-02): DocuSign gets exactly the name and email the envelope was created with, also for an envelope sent before the fix', async () => {
  // Stored as typed: a non-breaking and a double space, a capitalised email
  // with a stray space. The envelope has buildSigners' values.
  const stored = appContract({ purchasers: [signer(1, 'Jane\u00A0 Example', ' Jane@Example.com'), signer(2, 'John\tExample', 'john@example.com')] });
  const onEnvelope = signers.buildSigners(stored.purchasers, { contractId: CID, embedded: true });
  resetSign(stored);
  const ok = await signCall('/view', { token: tokenFor(stored, 0) });
  assert.strictEqual(ok.status, 200, JSON.stringify(ok.json));
  const [, , a] = callsOf('createRecipientView')[0];
  assert.deepStrictEqual({ name: a.name, email: a.email, clientUserId: a.clientUserId }, { name: onEnvelope[0].name, email: onEnvelope[0].email, clientUserId: onEnvelope[0].clientUserId });
  assert.deepStrictEqual([a.name, a.email], ['Jane Example', 'jane@example.com']);
});

t('/return: not finished; signed_pending re-read within the page budget (+0, +10, +30 s); DocuSign asked once at most; then waiting_for_others / signed / declined', async () => {
  const c = appContract();
  resetSign();
  const token = tokenFor(c, 0);
  const cancel = await signCall('/return', { token, event: 'cancel' });
  assert.deepStrictEqual(cancel.json, { state: 'not_finished' });
  assert.strictEqual(callsOf('applyEnvelopeStatus').length, 0);

  // Signed in DocuSign, not in our copy yet, nothing has checked this
  // envelope for 15 minutes: one check now, the page re-reads in 10 s.
  const first = await signCall('/return', { token, event: 'signing_complete' });
  assert.deepStrictEqual(first.json, { state: 'signed_pending', checksLeft: 2, retryAfter: 10 });
  assert.strictEqual(callsOf('applyEnvelopeStatus').length, 1);
  assert.deepStrictEqual(callsOf('applyEnvelopeStatus')[0].slice(1), ['env-app-1', { actor: 'homeowner', actorName: 'jane@example.com' }]);
  // Asking again too soon does not ask DocuSign.
  signState.now = new Date(NOW.getTime() + 2000);
  const early = await signCall('/return', { token, event: 'signing_complete' });
  assert.deepStrictEqual(early.json, { state: 'signed_pending', checksLeft: 2, retryAfter: 8 });
  assert.strictEqual(callsOf('applyEnvelopeStatus').length, 1);
  // Connect brings Jane's signature; the re-read at +10 s finds it (DocuSign
  // is not asked again): John is next.
  signState.now = new Date(NOW.getTime() + 10000);
  signState.contract.purchasers[0].signStatus = 'completed';
  signState.contract.envelope.lastConnectAt = new Date(NOW.getTime() + 6000);
  const later = await signCall('/return', { token, event: 'signing_complete' });
  assert.deepStrictEqual(later.json, { state: 'waiting_for_others', waitingFor: 'John' });
  assert.strictEqual(callsOf('applyEnvelopeStatus').length, 1);

  // The whole envelope completed: signed, without asking DocuSign.
  resetSign(appContract({ envelope: { ...c.envelope, status: 'completed' } }));
  assert.deepStrictEqual((await signCall('/return', { token, event: 'signing_complete' })).json, { state: 'signed' });
  assert.strictEqual(callsOf('applyEnvelopeStatus').length, 0);
  // The last homeowner signed a direct agreement: waiting for the company.
  const direct = appContract({
    purchasers: [signer(1, 'Jane Example', 'jane@example.com', { signStatus: 'completed' }), signer(2, 'John Example', 'john@example.com', { signStatus: 'completed' })],
    companySigner: { name: 'Sam Staff', recipientId: '3', clientUserId: `c3-${CID}`, signStatus: 'sent' },
  });
  resetSign(direct);
  assert.deepStrictEqual((await signCall('/return', { token: tokenFor(direct, 1), event: 'signing_complete' })).json, { state: 'waiting_for_others', waitingFor: 'Acme Alarms' });
  // Declined in DocuSign and already mirrored.
  resetSign(appContract({ envelope: { ...c.envelope, status: 'declined' } }));
  assert.deepStrictEqual((await signCall('/return', { token, event: 'decline' })).json, { state: 'declined' });
  // A decline DocuSign has not confirmed yet (R5-05): declined_pending, never
  // not_finished (the page must not offer "Return to signing"). DocuSign is
  // asked once, like a signature.
  resetSign();
  assert.deepStrictEqual((await signCall('/return', { token, event: 'decline' })).json, { state: 'declined_pending' });
  assert.strictEqual(callsOf('applyEnvelopeStatus').length, 1);
  // The same without DocuSign set up: nothing to ask, still declined_pending.
  resetSign();
  signState.configured = false;
  assert.deepStrictEqual((await signCall('/return', { token, event: 'decline' })).json, { state: 'declined_pending' });
  assert.strictEqual(callsOf('applyEnvelopeStatus').length, 0);
  // Any other return event without a signature is still not finished.
  assert.deepStrictEqual((await signCall('/return', { token, event: 'viewing_complete' })).json, { state: 'not_finished' });
});

t('/return (R3-03): one DocuSign status request per envelope per 15 minutes, shared with Connect, the poller and the other signer; the page still re-reads our copy', async () => {
  const c = appContract();
  const at = (s) => new Date(NOW.getTime() + s * 1000);
  const ask = async (i, s) => {
    signState.now = at(s);
    return (await signCall('/return', { token: tokenFor(c, i), event: 'signing_complete' })).json;
  };
  // Three returns within 40 s (+0, +10, +30 s), Connect quiet: DocuSign once.
  resetSign();
  for (const [s, left] of [[0, 2], [10, 1], [30, 0]]) assert.strictEqual((await ask(0, s)).checksLeft, left);
  assert.strictEqual(callsOf('applyEnvelopeStatus').length, 1);
  // A reload after the page budget's 10-minute window: a new re-read budget,
  // still no DocuSign request inside the 15 minutes.
  assert.strictEqual((await ask(0, 11 * 60)).checksLeft, 2);
  assert.strictEqual(callsOf('applyEnvelopeStatus').length, 1);
  // The other signer's return is the same envelope: no request either.
  assert.strictEqual((await ask(1, 11 * 60 + 5)).state, 'signed_pending');
  assert.strictEqual(callsOf('applyEnvelopeStatus').length, 1);
  // 15 quiet minutes after the check: one more.
  await ask(0, 15 * 60 + 1);
  assert.strictEqual(callsOf('applyEnvelopeStatus').length, 2);

  // Connect heard from DocuSign 2 minutes ago: never asked.
  resetSign(appContract({ envelope: { ...c.envelope, lastConnectAt: at(-120) } }));
  for (const s of [0, 10, 30]) assert.strictEqual((await ask(0, s)).state, 'signed_pending');
  assert.strictEqual(callsOf('applyEnvelopeStatus').length, 0);
  // The poller (or a staff refresh) checked 14 minutes ago: never asked.
  resetSign(appContract({ envelope: { ...c.envelope, lastSyncedAt: at(-14 * 60) } }));
  await ask(0, 0);
  assert.strictEqual(callsOf('applyEnvelopeStatus').length, 0);
  // Checked 16 minutes ago, Connect quiet as long: asked once.
  resetSign(appContract({ envelope: { ...c.envelope, lastSyncedAt: at(-16 * 60), lastConnectAt: at(-20 * 60) } }));
  await ask(0, 0);
  await ask(0, 10);
  assert.strictEqual(callsOf('applyEnvelopeStatus').length, 1);
  // DocuSign not configured: never asked, never claimed.
  resetSign();
  signState.configured = false;
  assert.strictEqual((await ask(0, 0)).state, 'signed_pending');
  assert.strictEqual(callsOf('claimStatusCheck').length, 0);
});

t('statusCheckFilter: the poller\'s quiet rule as one compare-and-set on this envelope (15 minutes since Connect and since any check)', () => {
  const f = signRouter.helpers.statusCheckFilter(appContract(), NOW);
  const quietBefore = new Date(NOW.getTime() - 15 * 60 * 1000);
  assert.deepStrictEqual(f, {
    _id: CID,
    'envelope.id': 'env-app-1',
    $and: [
      { $or: [{ 'envelope.lastConnectAt': null }, { 'envelope.lastConnectAt': { $lt: quietBefore } }] },
      { $or: [{ 'envelope.lastSyncedAt': null }, { 'envelope.lastSyncedAt': { $lt: quietBefore } }] },
    ],
  });
  assert.strictEqual(signRouter.helpers.STATUS_CHECK_GAP_MS, docusignPoller.QUIET_MS);
});

t('/correction: the text is required; 5 a day per agreement; otherwise a portal request', async () => {
  const c = appContract();
  resetSign();
  const empty = await signCall('/correction', { token: tokenFor(c, 0), message: '  ' });
  assert.deepStrictEqual([empty.status, empty.json.error], [400, 'validation_failed']);
  const ok = await signCall('/correction', { token: tokenFor(c, 0), message: 'Wrong lot number' });
  assert.deepStrictEqual([ok.status, ok.json], [200, { ok: true }]);
  const [, contract, index, opts] = callsOf('requestCorrection')[0];
  assert.strictEqual(String(contract._id), CID);
  assert.strictEqual(index, 0);
  assert.deepStrictEqual(opts, { message: 'Wrong lot number' });
  signState.corrections = signRouter.helpers.MAX_CORRECTIONS_PER_DAY;
  const many = await signCall('/correction', { token: tokenFor(c, 0), message: 'Again' });
  assert.deepStrictEqual([many.status, many.json.error], [429, 'rate_limited']);
});

t('/decline → declined (the reason passed on); needs DocuSign', async () => {
  const c = appContract();
  resetSign();
  const r = await signCall('/decline', { token: tokenFor(c, 0), reason: 'Changed our mind' });
  assert.deepStrictEqual([r.status, r.json], [200, { state: 'declined' }]);
  assert.deepStrictEqual(callsOf('declineBySigner')[0].slice(1), [CID, { recipientId: '1', reason: 'Changed our mind' }]);
  signState.configured = false;
  const off = await signCall('/decline', { token: tokenFor(c, 0) });
  assert.strictEqual(off.status, 503);
});

t('/document: the exact unsigned PDF as an attachment, still available after signing', async () => {
  const c = appContract();
  resetSign();
  const r = await signCall('/document', { token: tokenFor(c, 1) });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.headers.get('content-type'), 'application/pdf');
  assert.strictEqual(r.headers.get('content-disposition'), 'attachment; filename="GA-2026-00010-agreement.pdf"');
  assert.strictEqual(r.buf.toString(), '%PDF-1.4 unsigned agreement');
  resetSign(appContract({ purchasers: [signer(1, 'Jane Example', 'jane@example.com', { signStatus: 'completed' }), c.purchasers[1]] }));
  assert.strictEqual((await signCall('/document', { token: tokenFor(c, 0) })).status, 200);
});

t('teardown', async () => {
  Object.assign(signRouter._deps, SIGN_DEPS);
  await new Promise((r) => signServer.close(r));
});

// ===========================================================================
group('return check budget');

t('at most 3 DocuSign checks per return: +0, +10, +30 s, at least 5 s apart; a new window after 10 minutes', () => {
  const { takeReturnCheck, resetReturnChecks } = signRouter.helpers;
  resetReturnChecks();
  const at = (s) => new Date(NOW.getTime() + s * 1000);
  assert.deepStrictEqual(takeReturnCheck('env:1', at(0)), { ok: true, checksLeft: 2, retryAfter: 10 });
  assert.deepStrictEqual(takeReturnCheck('env:1', at(2)), { ok: false, checksLeft: 2, retryAfter: 8 });
  assert.deepStrictEqual(takeReturnCheck('env:1', at(10)), { ok: true, checksLeft: 1, retryAfter: 20 });
  assert.deepStrictEqual(takeReturnCheck('env:1', at(30)), { ok: true, checksLeft: 0 });
  assert.deepStrictEqual(takeReturnCheck('env:1', at(40)), { ok: false, checksLeft: 0 });
  assert.deepStrictEqual(takeReturnCheck('env:2', at(40)), { ok: true, checksLeft: 2, retryAfter: 10 }); // per signer
  assert.strictEqual(takeReturnCheck('env:1', at(11 * 60)).ok, true);
  resetReturnChecks();
});

// ===========================================================================
group('signReminderWorker');

t('reminders 2 and 5 days after the signing email, at least 20 h apart; retries for 24 h after the first failure', () => {
  const day = 24 * 60 * 60 * 1000;
  const sent = new Date('2026-12-01T15:00:00Z');
  const at = (ms) => new Date(sent.getTime() + ms);
  const p = (o = {}) => ({ signRequestSentAt: sent, signReminderCount: 0, lastSignReminderAt: null, ...o });
  assert.strictEqual(signReminderWorker.reminderDue(p(), at(2 * day - 1)), 0);
  assert.strictEqual(signReminderWorker.reminderDue(p(), at(2 * day)), 1);
  assert.strictEqual(signReminderWorker.reminderDue(p({ signReminderCount: 1, lastSignReminderAt: at(2 * day) }), at(4 * day)), 0);
  assert.strictEqual(signReminderWorker.reminderDue(p({ signReminderCount: 1, lastSignReminderAt: at(2 * day) }), at(5 * day)), 2);
  // A late first reminder pushes the second: at least 20 h after it.
  assert.strictEqual(signReminderWorker.reminderDue(p({ signReminderCount: 1, lastSignReminderAt: at(5 * day - 60 * 60 * 1000) }), at(5 * day)), 0);
  assert.strictEqual(signReminderWorker.reminderDue(p({ signReminderCount: 2, lastSignReminderAt: at(5 * day) }), at(30 * day)), 0);
  assert.strictEqual(signReminderWorker.reminderDue(p({ signRequestSentAt: null }), at(30 * day)), 0);
  assert.deepStrictEqual(signReminderWorker.REMINDER_DAYS, [2, 5]);
  assert.strictEqual(signReminderWorker.CRON, '41 * * * *'); // hourly
  const problem = (at2) => ({ envelope: { signEmailProblem: { at: at2, message: 'x' } } });
  assert.strictEqual(signReminderWorker.signRetryDue({ envelope: {} }, NOW), true);
  assert.strictEqual(signReminderWorker.signRetryDue(problem(new Date(NOW.getTime() - 23 * 60 * 60 * 1000)), NOW), true);
  assert.strictEqual(signReminderWorker.signRetryDue(problem(new Date(NOW.getTime() - 25 * 60 * 60 * 1000)), NOW), false);
});

t('runOnce: nothing without Resend; retries a signing email that did not go out; one staff alert per problem after 1 h; reminders only in email hours and when enabled', async () => {
  const d = signReminderWorker._deps;
  const saved = { ...d };
  const rec = { requests: [], reminders: [], alerts: [], events: [], exists: [] };
  try {
    let resend = false;
    let setting = { alarm: {}, schedule: { timezone: 'America/Toronto' } };
    let problem = { at: new Date(NOW.getTime() - 2 * 60 * 60 * 1000), message: 'Signing email not delivered (Jane Example: resend not configured)' };
    const failing = appContract({ _id: '6560a0000000000000000a11', number: 'GA-2026-00011' });
    const waiting = appContract({ _id: '6560a0000000000000000a12', number: 'GA-2026-00012' });
    waiting.purchasers[0].signRequestSentAt = new Date(NOW.getTime() - 3 * 24 * 60 * 60 * 1000);
    let alerted = false;
    Object.assign(d, {
      emailConfigured: () => resend,
      Setting: { getSingleton: async () => setting },
      AlarmContract: {
        find: () => q([structuredClone(failing), structuredClone(waiting)]),
        findById: () => q({ envelope: { signEmailProblem: problem } }),
      },
      ContractEvent: {
        exists: async (f) => {
          rec.exists.push(f);
          return alerted;
        },
      },
      envelopeSync: {
        currentTurn: envelopeSync.currentTurn,
        sendSignRequests: async (id, o) => {
          rec.requests.push([String(id), o]);
          return { sent: 0, failed: 1, reasons: ['send_failed'] };
        },
        sendSignReminder: async (c, i, o) => {
          rec.reminders.push([String(c._id), i, o]);
          return { ok: true };
        },
      },
      emails: {
        sendAdminAlert: async (a) => {
          rec.alerts.push(a);
          alerted = true;
          return { ok: true };
        },
      },
      eventLogger: {
        logContractEvent: async (ev) => {
          rec.events.push(ev);
          return ev;
        },
      },
    });
    assert.deepStrictEqual(await signReminderWorker.runOnce({ now: NOW }), { skipped: 'resend_not_configured' });
    assert.strictEqual(rec.requests.length, 0);

    resend = true;
    const s1 = await signReminderWorker.runOnce({ now: NOW });
    assert.deepStrictEqual(rec.requests, [['6560a0000000000000000a11', { actor: 'reminder_worker' }]]); // only the one never sent
    assert.strictEqual(s1.requestsFailed, 1);
    assert.strictEqual(s1.alerts, 1);
    assert.strictEqual(rec.alerts[0].alertKind, 'sign_email_failed');
    assert.strictEqual(rec.events[0].type, 'alert');
    assert.strictEqual(rec.events[0].meta.kind, 'sign_email_failed');
    assert.strictEqual(rec.exists[0].type, 'alert');
    assert.strictEqual(rec.exists[0]['meta.kind'], 'sign_email_failed');
    // Day 3 for the waiting one: its first reminder.
    assert.deepStrictEqual(rec.reminders, [['6560a0000000000000000a12', 0, { reminderNumber: 1, actor: 'reminder_worker' }]]);
    assert.strictEqual(s1.reminders, 1);

    // Next hour: the alert is not repeated.
    const s2 = await signReminderWorker.runOnce({ now: new Date(NOW.getTime() + 60 * 60 * 1000) });
    assert.strictEqual(s2.alerts, 0);
    assert.strictEqual(rec.alerts.length, 1);

    // A problem younger than an hour: no alert yet. Outside email hours or
    // with reminders off: no reminders.
    alerted = false;
    rec.reminders.length = 0;
    const night = new Date('2026-12-03T03:00:00Z'); // 22:00 in Toronto
    problem = { at: new Date(night.getTime() - 10 * 60 * 1000), message: 'x' };
    assert.strictEqual((await signReminderWorker.runOnce({ now: night })).alerts, 0);
    assert.strictEqual(rec.reminders.length, 0);
    setting = { alarm: { signRemindersEnabled: false }, schedule: { timezone: 'America/Toronto' } };
    await signReminderWorker.runOnce({ now: NOW });
    assert.strictEqual(rec.reminders.length, 0);
  } finally {
    Object.assign(d, saved);
  }
});

// ===========================================================================
group('docusignPoller');

t('rowChanged: a new envelope status, or (app envelopes) a signer further along; nothing new → false', () => {
  const c = appContract();
  assert.strictEqual(docusignPoller.rowChanged(c, { status: 'delivered' }), true);
  assert.strictEqual(docusignPoller.rowChanged(c, { status: 'sent' }), false);
  const signedRow = { status: 'sent', recipients: { signers: [{ recipientId: '1', status: 'completed', signedDateTime: '2026-12-02T15:00:00Z' }, { recipientId: '2', status: 'created' }] } };
  assert.strictEqual(docusignPoller.rowChanged(c, signedRow), true);
  const same = { status: 'sent', recipients: { signers: [{ recipientId: '1', status: 'sent' }, { recipientId: '2', status: 'created' }] } };
  assert.strictEqual(docusignPoller.rowChanged(c, same), false);
  assert.strictEqual(docusignPoller.rowChanged(c, null), false);
});

t('runOnce: quiet envelopes only, one list for DocuSign-delivered and one with include=recipients for app ones; every run recorded in docusignPoll', async () => {
  const d = docusignPoller._deps;
  const saved = { ...d };
  const rec = { finds: [], lists: [], stamps: [], applied: [], settings: [] };
  try {
    const app = appContract();
    const legacy = appContract({ _id: '6560a0000000000000000a21', envelope: { ...appContract().envelope, id: 'env-ds-1', delivery: '' } });
    let finds = 0;
    let listFails = false;
    Object.assign(d, {
      configured: () => true,
      AlarmContract: {
        find: (f) => {
          rec.finds.push(f);
          finds += 1;
          return q(finds % 2 === 1 ? [structuredClone(app), structuredClone(legacy)] : []);
        },
        updateMany: async (f, u) => rec.stamps.push([f, u]),
      },
      Setting: { updateOne: async (f, u) => rec.settings.push([f, u]) },
      docusign: {
        listStatusChanges: async (a) => {
          rec.lists.push(a);
          if (listFails) throw new Error('DocuSign unreachable');
          if (a.include === 'recipients') {
            return [{ envelopeId: 'env-app-1', status: 'sent', recipients: { signers: [{ recipientId: '1', status: 'completed' }, { recipientId: '2', status: 'sent' }] } }];
          }
          return [{ envelopeId: 'env-ds-1', status: 'sent' }];
        },
      },
      envelopeSync: {
        planEnvelopeSync: envelopeSync.planEnvelopeSync,
        CLAIM_STALE_MS: envelopeSync.CLAIM_STALE_MS,
        applyEnvelopeStatus: async (id, o) => {
          rec.applied.push([id, o]);
          return { ok: true, changed: false, signersChanged: true };
        },
        completeEnvelope: async () => ({ done: true }),
      },
    });
    const s = await docusignPoller.runOnce({ now: NOW });
    assert.deepStrictEqual(s, { checked: 2, changed: 1, retried: 0, failed: 0 });
    // Quiet = no Connect message and no check in 15 minutes.
    const quiet = new Date(NOW.getTime() - 15 * 60 * 1000);
    assert.deepStrictEqual(rec.finds[0].$and[1].$or[1], { 'envelope.lastSyncedAt': { $lt: quiet } });
    assert.deepStrictEqual(rec.finds[0]['envelope.status'], { $in: ['sent', 'delivered'] });
    assert.deepStrictEqual(rec.lists.map((l) => [l.envelopeIds, l.include]), [
      [['env-ds-1'], undefined],
      [['env-app-1'], 'recipients'],
    ]);
    assert.deepStrictEqual(rec.stamps[0][1], { $set: { 'envelope.lastSyncedAt': NOW } });
    // Only the app envelope moved (Jane signed): John's turn is synced.
    assert.deepStrictEqual(rec.applied, [['env-app-1', { actor: 'docusign_poller' }]]);
    // Stuck completions wait for their completionRetryAt back-off.
    assert.deepStrictEqual(rec.finds[1].$and[1], { $or: [{ 'envelope.completionRetryAt': null }, { 'envelope.completionRetryAt': { $lte: NOW } }] });
    const set = rec.settings[0][1].$set;
    assert.deepStrictEqual(
      [set['alarm.docusignPoll.lastRunAt'], set['alarm.docusignPoll.lastOkAt'], set['alarm.docusignPoll.checked'], set['alarm.docusignPoll.changed']],
      [NOW, NOW, 2, 1]
    );
    assert.strictEqual(set['alarm.lastDocusignPollAt'], NOW);

    listFails = true;
    finds = 0;
    await assert.rejects(docusignPoller.runOnce({ now: NOW }), /DocuSign unreachable/);
    const failed = rec.settings[1][1].$set;
    assert.strictEqual(failed['alarm.docusignPoll.lastError'], 'DocuSign unreachable');
    assert.strictEqual(failed['alarm.docusignPoll.lastErrorAt'], NOW);
    assert.strictEqual(failed['alarm.docusignPoll.lastOkAt'], undefined);
    assert.strictEqual(docusignPoller.CRON, '*/5 * * * *');
    assert.strictEqual(docusignPoller.QUIET_MS, 15 * 60 * 1000);
  } finally {
    Object.assign(d, saved);
  }
});

// ===========================================================================
group('quick refresh plan (routes/contracts)');

t('refreshPlan: no envelope; final envelopes are never checked; 15 min between checks (5 s while signing in person); due → checked', () => {
  const { refreshPlan } = contractsRouter;
  assert.deepStrictEqual(refreshPlan({ envelope: {} }, NOW), { check: false, reason: 'no_envelope', lastCheckedAt: null, nextCheckAt: null });
  const last = new Date(NOW.getTime() - 4 * 60 * 1000);
  const final = refreshPlan({ envelope: { id: 'e', status: 'completed', lastSyncedAt: last } }, NOW);
  assert.deepStrictEqual(final, { check: false, reason: 'final', lastCheckedAt: last, nextCheckAt: null });
  assert.strictEqual(refreshPlan({ envelope: { id: 'e', status: 'voided' } }, NOW).reason, 'final');
  // The latest of the poller's check and Connect's message counts.
  const soon = refreshPlan({ signingMode: 'remote', envelope: { id: 'e', status: 'sent', lastSyncedAt: new Date(NOW.getTime() - 60 * 60 * 1000), lastConnectAt: last } }, NOW);
  assert.deepStrictEqual(soon, { check: false, reason: 'too_soon', retryAfter: 11 * 60, lastCheckedAt: last, nextCheckAt: new Date(last.getTime() + 15 * 60 * 1000) });
  const due = refreshPlan({ signingMode: 'remote', envelope: { id: 'e', status: 'delivered', lastSyncedAt: new Date(NOW.getTime() - 16 * 60 * 1000) } }, NOW);
  assert.strictEqual(due.check, true);
  assert.strictEqual(due.reason, 'checked');
  const never = refreshPlan({ signingMode: 'remote', envelope: { id: 'e', status: 'sent' } }, NOW);
  assert.deepStrictEqual(never, { check: true, reason: 'checked', lastCheckedAt: null, nextCheckAt: NOW });
  const table = { signingMode: 'in_person', envelope: { id: 'e', status: 'sent', lastSyncedAt: new Date(NOW.getTime() - 3000) } };
  assert.deepStrictEqual(refreshPlan(table, NOW).retryAfter, 2);
  assert.strictEqual(refreshPlan(table, new Date(NOW.getTime() + 2000)).check, true);
});

t('staffOf: the signed-in user as the countersigner (name, email, id)', () => {
  assert.deepStrictEqual(contractsRouter.staffOf({ user: { id: 'u-1', username: 'sam', name: 'Sam Staff' }, authUser: { email: 'Sam@Example.com' } }), {
    name: 'Sam Staff',
    email: 'sam@example.com',
    userId: 'u-1',
  });
  assert.deepStrictEqual(contractsRouter.staffOf({}), { name: '', email: '', userId: '' });
});

// ===========================================================================
group('company countersignature over HTTP (routes/contracts)');

const DIRECT_ID = '6560a0000000000000000a31';
const directContract = (o = {}) =>
  appContract({
    _id: DIRECT_ID,
    signingDetails: { negotiatedInPerson: true },
    purchasers: [signer(1, 'Jane Example', 'jane@example.com', { signStatus: 'completed' }), signer(2, 'John Example', 'john@example.com', { signStatus: 'completed' })],
    companySigner: { name: 'Sam Staff', title: 'Sales', email: 'sam@example.com', userId: 'u-1', recipientId: '3', clientUserId: `c3-${DIRECT_ID}`, signStatus: 'sent', signedAt: null },
    ...o,
  });

t('countersign: only once every client has signed, only by the representative recorded at send; embedded view with password authentication', async () => {
  const d = contractsRouter._deps;
  const saved = { ...d };
  const views = [];
  const events = [];
  let current = directContract();
  let user = { id: 'u-1', username: 'sam', name: 'Sam Staff', role: 'admin' };
  const savedView = docusign.createRecipientView;
  let server = null;
  try {
    Object.assign(d, {
      AlarmContract: () => ({ findById: () => q(structuredClone(current)) }),
      logContractEvent: async (ev) => events.push(ev),
    });
    docusign.createRecipientView = async (envelopeId, a) => {
      views.push([envelopeId, a]);
      return { url: 'https://demo.docusign.net/Signing/countersign' };
    };
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.user = user;
      req.authUser = { email: 'sam@example.com' };
      next();
    });
    app.use('/api/contracts', contractsRouter);
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}/api/contracts/${DIRECT_ID}/countersign`;
    const post = async () => {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      return { status: res.status, json: await res.json() };
    };

    const ok = await post();
    assert.deepStrictEqual(ok, { status: 200, json: { url: 'https://demo.docusign.net/Signing/countersign', recipientId: '3', name: 'Sam Staff' } });
    const [envelopeId, a] = views[0];
    assert.strictEqual(envelopeId, 'env-app-1');
    assert.strictEqual(a.authenticationMethod, 'password');
    assert.strictEqual(a.clientUserId, `c3-${DIRECT_ID}`);
    assert.strictEqual(a.returnUrl, `${env.appUrl}/contracts/${DIRECT_ID}/signing-return?recipientId=3`);
    assert.deepStrictEqual(events[0].meta, { recipientId: '3', kind: 'countersign' });

    user = { id: 'u-2', username: 'alex', name: 'Alex Staff', role: 'admin' };
    const other = await post();
    assert.strictEqual(other.status, 409);
    assert.ok(/Only Sam Staff can countersign/.test(other.json.message));

    user = { id: 'u-1', username: 'sam', name: 'Sam Staff', role: 'admin' };
    current = directContract({
      purchasers: [signer(1, 'Jane Example', 'jane@example.com', { signStatus: 'completed' }), signer(2, 'John Example', 'john@example.com', { signStatus: 'sent' })],
    });
    const early = await post();
    assert.deepStrictEqual([early.status, early.json.error], [409, 'not_your_turn']);
    current = directContract({ companySigner: { ...directContract().companySigner, signStatus: 'completed' } });
    assert.strictEqual((await post()).status, 409);
    current = directContract({ companySigner: undefined });
    assert.strictEqual((await post()).status, 409);
    assert.strictEqual(views.length, 1);
  } finally {
    docusign.createRecipientView = savedView;
    Object.assign(d, saved);
    if (server) await new Promise((r) => server.close(r));
  }
});

t('change who countersigns (R3-04): administrators only; the service corrects DocuSign, then only the new representative can open the countersignature', async () => {
  const d = contractsRouter._deps;
  const saved = { ...d };
  const changes = [];
  const views = [];
  let current = directContract();
  let user = { id: 'u-1', username: 'sam', name: 'Sam Staff', role: 'member', admin: false };
  const savedView = docusign.createRecipientView;
  let server = null;
  try {
    Object.assign(d, {
      AlarmContract: () => ({ findById: () => q(structuredClone(current)) }),
      logContractEvent: async () => {},
      detail: async () => ({ contract: structuredClone(current) }),
      envelopeSync: () => ({
        changeCompanySigner: async (id, o) => {
          changes.push([String(id), o]);
          current = directContract({ companySigner: { ...current.companySigner, name: 'Robin Example', email: 'robin@example.com', userId: 'u-9', title: o.title } });
          return {};
        },
      }),
    });
    docusign.createRecipientView = async (envelopeId, a) => {
      views.push([envelopeId, a]);
      return { url: 'https://demo.docusign.net/Signing/countersign' };
    };
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.user = user;
      next();
    });
    app.use('/api/contracts', contractsRouter);
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}/api/contracts/${DIRECT_ID}`;
    const post = async (path, body = {}) => {
      const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, json: await res.json() };
    };

    const staff = await post('/countersigner', { userId: 'u-9' });
    assert.deepStrictEqual([staff.status, staff.json.error], [403, 'forbidden']);
    assert.strictEqual(changes.length, 0);

    user = { id: 'u-7', username: 'admin.example', name: 'Avery Admin', role: 'admin', admin: true };
    const missing = await post('/countersigner', {});
    assert.deepStrictEqual([missing.status, missing.json.error, missing.json.field], [400, 'validation_failed', 'userId']);
    const changed = await post('/countersigner', { userId: 'u-9', title: 'Office manager' });
    assert.strictEqual(changed.status, 200, JSON.stringify(changed.json));
    assert.deepStrictEqual(changes, [[DIRECT_ID, { userId: 'u-9', title: 'Office manager', by: 'admin.example' }]]);
    assert.strictEqual(changed.json.contract.companySigner.name, 'Robin Example');

    // The identity rule is unchanged: the first representative is now refused,
    // the new one opens the embedded signing.
    user = { id: 'u-1', username: 'sam', name: 'Sam Staff', role: 'member', admin: false };
    const old = await post('/countersign');
    assert.strictEqual(old.status, 409);
    assert.ok(/Only Robin Example can countersign/.test(old.json.message), old.json.message);
    user = { id: 'u-9', username: 'robin', name: 'Robin Example', role: 'member', admin: false };
    const now = await post('/countersign');
    assert.strictEqual(now.status, 200, JSON.stringify(now.json));
    assert.deepStrictEqual([views.length, views[0][1].name, views[0][1].email], [1, 'Robin Example', 'robin@example.com']);
  } finally {
    docusign.createRecipientView = savedView;
    Object.assign(d, saved);
    if (server) await new Promise((r) => server.close(r));
  }
});

t('in-person signing view (R3-02): the staff screen opens DocuSign with the name and email on the envelope, also for one sent before the fix', async () => {
  const d = contractsRouter._deps;
  const saved = { ...d };
  const views = [];
  const savedView = docusign.createRecipientView;
  const table = appContract({
    _id: DIRECT_ID,
    signingMode: 'in_person',
    purchasers: [
      signer(1, 'Jane\u00A0 Example', 'Jane@Example.com', { clientUserId: `${DIRECT_ID}-1` }),
      signer(2, 'John Example', 'john@example.com', { clientUserId: `${DIRECT_ID}-2` }),
    ],
  });
  let server = null;
  try {
    Object.assign(d, {
      AlarmContract: () => ({ findById: () => q(structuredClone(table)) }),
      logContractEvent: async () => {},
    });
    docusign.createRecipientView = async (envelopeId, a) => {
      views.push([envelopeId, a]);
      return { url: 'https://demo.docusign.net/Signing/table' };
    };
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.user = { id: 'u-1', username: 'sam', name: 'Sam Staff', role: 'admin' };
      next();
    });
    app.use('/api/contracts', contractsRouter);
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/contracts/${DIRECT_ID}/signing-view`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const json = await res.json();
    assert.strictEqual(res.status, 200, JSON.stringify(json));
    const onEnvelope = signers.buildSigners(table.purchasers, { mode: 'in_person', contractId: DIRECT_ID });
    const [, a] = views[0];
    assert.deepStrictEqual({ name: a.name, email: a.email }, { name: onEnvelope[0].name, email: onEnvelope[0].email });
    assert.deepStrictEqual([a.name, a.email, a.authenticationMethod], ['Jane Example', 'jane@example.com', 'none']);
  } finally {
    docusign.createRecipientView = savedView;
    Object.assign(d, saved);
    if (server) await new Promise((r) => server.close(r));
  }
});

// ===========================================================================
group('signed copy check (contractTailWorker)');

t('copyAlertFilter: signed 24 h ago or more (since the feature started), no copy sent or handed over, at most one alert a day', () => {
  const since = new Date('2026-12-01T00:00:00Z');
  const f = contractTailWorker.copyAlertFilter(NOW, since);
  assert.deepStrictEqual(f.signedAt, { $gte: since, $lte: new Date(NOW.getTime() - 24 * 60 * 60 * 1000) });
  assert.strictEqual(f['documents.copySentAt'], null);
  assert.strictEqual(f['documents.copyReceivedAt'], null);
  assert.deepStrictEqual(f.$or, [{ 'documents.copyAlertAt': null }, { 'documents.copyAlertAt': { $lte: new Date(NOW.getTime() - 24 * 60 * 60 * 1000) } }]);
  assert.strictEqual(f.isCurrent, true);
});

t('runOnce step 4: the copy goes again when the plan needs attention; otherwise one claimed daily copy_not_delivered alert (history line the first time)', async () => {
  const d = contractTailWorker._deps;
  const saved = { ...d };
  const rec = { copies: [], claims: [], alerts: [], events: [] };
  try {
    await withStubs(async () => {
      const attention = { _id: '6560a0000000000000000a41', number: 'GA-2026-00041', clientType: 'lot', property: { lotNumber: '0041', projectName: 'Example Heights' }, signedAt: new Date('2026-12-01T10:00:00Z'), needsAttention: 'package_missing', documents: { signed: 'doc-1' } };
      const plain = { _id: '6560a0000000000000000a42', number: 'GA-2026-00042', clientType: 'lot', property: { lotNumber: '0042', projectName: 'Example Heights' }, signedAt: new Date('2026-12-01T10:00:00Z'), needsAttention: '', documents: { signed: 'doc-2', copyAlertAt: null } };
      let call = 0;
      Object.assign(d, {
        emailConfigured: () => true,
        Setting: { getSingleton: async () => ({ alarm: { setupFeatureStartedAt: new Date('2026-11-30T00:00:00Z'), sendWelcomePacketOnActivation: false } }) },
        AlarmContract: {
          // 1: welcome retries, 2: paper tails, 3: the copy check.
          find: () => {
            call += 1;
            return q(call === 3 ? [attention, plain] : []);
          },
          updateOne: async (f, u) => {
            rec.claims.push([f, u]);
            return { modifiedCount: 1 };
          },
        },
        envelopeSync: {
          CLAIM_STALE_MS: envelopeSync.CLAIM_STALE_MS,
          inviteWithCopy: async () => ({ sent: 0 }),
          completeEnvelope: async () => ({ done: false }),
          sendAgreementCopies: async (c) => {
            rec.copies.push(String(c._id));
            return { sent: 1 };
          },
        },
      });
      stub(emails, 'sendAdminAlert', async (a) => {
        rec.alerts.push(a);
        return { ok: true };
      });
      stub(eventLogger, 'logContractEvent', async (ev) => {
        rec.events.push(ev);
        return ev;
      });
      const s = await contractTailWorker.runOnce({ now: NOW });
      assert.strictEqual(s.copiesSent, 1);
      assert.strictEqual(s.copyAlerts, 1);
      assert.deepStrictEqual(rec.copies, ['6560a0000000000000000a41']);
      assert.deepStrictEqual(rec.claims[0][0], { _id: '6560a0000000000000000a42', 'documents.copyAlertAt': null, 'documents.copySentAt': null });
      assert.deepStrictEqual(rec.claims[0][1], { $set: { 'documents.copyAlertAt': NOW } });
      assert.strictEqual(rec.alerts[0].alertKind, 'copy_not_delivered');
      assert.deepStrictEqual(rec.events.map((e) => [e.type, e.meta.kind]), [['alert', 'copy_not_delivered']]);

      // The next day's alert: no second history line.
      call = 0;
      rec.events.length = 0;
      plain.documents.copyAlertAt = NOW;
      attention.needsAttention = '';
      await contractTailWorker.runOnce({ now: new Date(NOW.getTime() + 24 * 60 * 60 * 1000) });
      assert.strictEqual(rec.alerts.length, 3);
      assert.deepStrictEqual(rec.events, [{ contract: attention, type: 'alert', actor: 'system', message: 'The client has not been sent a copy of the signed agreement', meta: { kind: 'copy_not_delivered' } }]);
    });
  } finally {
    Object.assign(d, saved);
  }
});

module.exports = done();
