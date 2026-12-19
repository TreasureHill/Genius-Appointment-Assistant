/**
 * What the staff contract page reads from routes/contracts.js (fix track
 * F4a): the email reason codes (R4-05), the page actions for the
 * cancellation email again and the countersigner change (A1, A2), the call
 * list saved from the alarm card moving the setup's contacts date (R4-03),
 * how withdrawn signers hear of it (A3), the monitoring start recorded on a
 * cancelled agreement (R1-07 / A5), the in-person return check (A6) and the
 * Retry-After header (A7). Then the page's own pure helpers in client/src
 * (email reason sentences, withdrawn notices, the 30-day start rule and the
 * Contracts list's next step).
 *
 * The real handlers run over HTTP against stubs swapped in through
 * router._deps: no database, no DocuSign, no email. Fictional data.
 *
 * Run: node server/src/services/__tests__/contractStaffScreens.test.js
 * (also part of npm run test:contracts).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const http = require('http');
const express = require('express');
const mongoose = require('mongoose');
const { t, group, done } = require('./contractHarness')(__filename);
const router = require('../../routes/contracts');
const mailer = require('../mailer');
const docusign = require('../contracts/docusign');
const env = require('../../config/env');
const { contractError } = require('../contracts/errors');

const D = (iso) => new Date(iso);
const NOW = D('2026-12-17T15:00:00Z');
// Setting.alarm.setupFeatureStartedAt: the first boot of this release.
const FEATURE_START = D('2026-12-01T12:00:00Z');
const MIN = 60 * 1000;
const oid = () => new mongoose.Types.ObjectId();

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

group('reason codes and page actions (pure)');
t('emailFailureReason: the stable reason code of any send result (R4-05)', () => {
  const r = mailer.emailFailureReason;
  assert.strictEqual(r({ ok: true }), '');
  assert.strictEqual(r(null), '');
  assert.strictEqual(r({ ok: false, skipped: 'resend_not_configured' }), 'resend_not_configured');
  assert.strictEqual(r({ ok: false, error: 'resend_not_configured' }), 'resend_not_configured', 'per-recipient results carry it in error');
  assert.strictEqual(r({ ok: false, skipped: 'no_recipient' }), 'no_recipient');
  assert.strictEqual(r({ ok: false, skipped: 'disabled' }), 'disabled');
  assert.strictEqual(r({ ok: false, skipped: 'already_sent' }), 'already_sent');
  assert.strictEqual(r({ ok: false, skipped: 'in_progress' }), 'in_progress');
  assert.strictEqual(r({ ok: false, skipped: 'no_attachment' }), 'not_available');
  assert.strictEqual(r({ ok: false, error: 'unknown_email_kind:agreement_withdrawn' }), 'not_available', 'a kind the emails module does not have yet');
  assert.strictEqual(r({ ok: false, error: 'template_invalid: missing block' }), 'template_error');
  assert.strictEqual(r({ ok: false, error: 'Resend answered 500' }), 'provider_error');
  assert.strictEqual(r({ ok: false }), 'provider_error');
  assert.ok(!/RESEND_|\.env/.test(mailer.NOT_SET_UP.monitoring), 'the staff sentence names no .env variable');
  assert.ok(/RESEND_API_KEY/.test(mailer.NOT_CONFIGURED.monitoring), 'the log line does');
});
t('withEmailReason: a failed result gains its reason; ok and null pass through', () => {
  assert.strictEqual(router.withEmailReason(null), null);
  assert.deepStrictEqual(router.withEmailReason({ ok: true, messageId: 'm1' }), { ok: true, messageId: 'm1' });
  assert.deepStrictEqual(router.withEmailReason({ ok: false, error: 'boom' }), { ok: false, error: 'boom', reason: 'provider_error' });
});
t('cancel email again (A1): offered when the email did not go out and the cancellation is on the books, never while the dialog still has it to send', () => {
  const canceled = (o = {}) => ({ status: 'canceled', cancel: { notified: false, at: NOW, when: 'now' }, billing: { status: 'canceled' }, ...o });
  const since = { featureStartedAt: FEATURE_START };
  assert.strictEqual(router.cancelEmailBlocker(canceled()), '');
  assert.deepStrictEqual(router.pageActionsFor(canceled(), since), { cancel_email: true, change_countersigner: false });
  assert.strictEqual(router.pageActionsFor(canceled({ cancel: { notified: true, at: NOW, when: 'now' } }), since).cancel_email, false, 'it went out');
  assert.strictEqual(router.pageActionsFor(canceled({ cancel: { at: NOW, when: 'now' } }), since).cancel_email, false, 'never tried');
  assert.strictEqual(router.pageActionsFor(canceled({ cancel: { notified: false, emailPending: true, at: NOW, when: 'now' } }), since).cancel_email, false, 'the dialog sends it');
  const portal = canceled({ cancelRequest: { requestedAt: NOW } });
  assert.match(router.cancelEmailBlocker(portal), /Finish the cancellation first/);
  assert.strictEqual(router.pageActionsFor(portal, since).cancel_email, false);
  // A cancel at the period end, in force.
  const scheduled = { status: 'active', cancel: { notified: false, at: NOW, when: 'period_end' }, billing: { status: 'active', cancelAtPeriodEnd: true } };
  assert.strictEqual(router.pageActionsFor(scheduled, since).cancel_email, true);
  // Revoked since (Stripe no longer ends it): nothing to confirm.
  const revoked = { ...scheduled, billing: { status: 'active', cancelAtPeriodEnd: false } };
  assert.match(router.cancelEmailBlocker(revoked), /no cancellation to confirm/);
  assert.strictEqual(router.pageActionsFor(revoked, since).cancel_email, false);
  assert.strictEqual(router.pageActionsFor({ status: 'active', cancel: { notified: false } }, since).cancel_email, false);
});
t('cancel email again (W6): only for a cancellation recorded on or after the feature start; older ones never had the email', () => {
  const since = { featureStartedAt: FEATURE_START };
  const before = D('2026-11-20T15:00:00Z');
  // An agreement cancelled before this release: a later save stored the
  // schema defaults (cancel.notified false) but no cancel.at.
  const old = { status: 'canceled', cancel: { notified: false, emailPending: false }, billing: { status: 'canceled', endedAt: before } };
  assert.strictEqual(router.cancelEmailBlocker(old), '', 'the route itself would still send it');
  assert.strictEqual(router.pageActionsFor(old, since).cancel_email, false);
  assert.strictEqual(router.pageActionsFor({ ...old, billing: { status: 'canceled' } }, since).cancel_email, false, 'no date at all');
  assert.strictEqual(router.pageActionsFor({ ...old, cancel: { notified: false, at: before, when: 'now' } }, since).cancel_email, false, 'recorded before the start');
  // Recorded on or after the start: by the cancel paths, or Stripe ended it.
  assert.strictEqual(router.pageActionsFor({ ...old, cancel: { notified: false, at: FEATURE_START, when: 'now' } }, since).cancel_email, true, 'the start itself counts');
  assert.strictEqual(router.pageActionsFor({ ...old, billing: { status: 'canceled', endedAt: NOW } }, since).cancel_email, true, 'a service Stripe ended');
  // No start recorded (the boot step failed): never claimed.
  assert.strictEqual(router.pageActionsFor({ ...old, cancel: { notified: false, at: NOW, when: 'now' } }).cancel_email, false);
  assert.strictEqual(router.cancelEmailTracked({ cancel: { at: 'not a date' } }, FEATURE_START), false);
  assert.strictEqual(router.cancelEmailTracked({ cancel: { at: NOW.toISOString() } }, FEATURE_START.toISOString()), true, 'stored strings read as dates');
});
t('change who countersigns (A2): out for signature with an open company signature only (changeCompanySigner’s rule)', () => {
  const sent = (o = {}) => ({
    status: 'sent',
    envelope: { id: 'env-1', status: 'sent' },
    companySigner: { recipientId: '3', clientUserId: 'cu-3', name: 'Sam Example', signStatus: 'sent' },
    ...o,
  });
  assert.strictEqual(router.countersignerChangeOpen(sent()), true);
  assert.strictEqual(router.pageActionsFor(sent()).change_countersigner, true);
  assert.strictEqual(router.countersignerChangeOpen(sent({ envelope: { id: 'env-1', status: 'delivered' } })), true);
  for (const signStatus of ['signed', 'completed', 'declined']) {
    assert.strictEqual(router.countersignerChangeOpen(sent({ companySigner: { recipientId: '3', clientUserId: 'cu-3', signStatus } })), false, signStatus);
  }
  assert.strictEqual(router.countersignerChangeOpen(sent({ companySigner: {} })), false, 'a builder agreement: no company signature');
  assert.strictEqual(router.countersignerChangeOpen(sent({ status: 'active' })), false);
  assert.strictEqual(router.countersignerChangeOpen(sent({ envelope: { id: 'env-1', status: 'completed' } })), false);
  assert.strictEqual(router.countersignerChangeOpen(sent({ envelope: { status: 'sent' } })), false, 'no envelope id');
  assert.strictEqual(router.countersignerChangeOpen(null), false);
});
t('refreshDecision (A6): 15 minutes for every manual or timed check, in person included; 5 seconds for the one return check', () => {
  const live = { signingMode: 'in_person', envelope: { id: 'env-1', status: 'sent', lastSyncedAt: new Date(NOW.getTime() - MIN) } };
  const manual = router.refreshDecision(live, NOW);
  assert.deepStrictEqual([manual.check, manual.reason, manual.retryAfter], [false, 'too_soon', 14 * 60]);
  const back = router.refreshDecision(live, NOW, { returnCheck: true });
  assert.deepStrictEqual([back.check, back.reason], [true, 'checked']);
  const justChecked = { ...live, envelope: { ...live.envelope, lastSyncedAt: new Date(NOW.getTime() - 2000) } };
  assert.deepStrictEqual([router.refreshDecision(justChecked, NOW, { returnCheck: true }).reason, router.refreshDecision(justChecked, NOW, { returnCheck: true }).retryAfter], ['too_soon', 3]);
  assert.strictEqual(router.refreshDecision({ ...live, envelope: { ...live.envelope, status: 'completed' } }, NOW, { returnCheck: true }).reason, 'final');
  assert.strictEqual(router.refreshDecision({ envelope: {} }, NOW).reason, 'no_envelope');
  // refreshPlan keeps its documented spacing for other callers.
  assert.strictEqual(router.refreshPlan(live, NOW).check, true);
});
t('serviceEndOf: Stripe’s end, else the recorded cancellation, else the portal request', () => {
  assert.strictEqual(router.serviceEndOf({ billing: { endedAt: D('2026-12-01T00:00:00Z') }, cancel: { at: D('2026-11-01T00:00:00Z') } }).toISOString(), '2026-12-01T00:00:00.000Z');
  assert.strictEqual(router.serviceEndOf({ cancel: { at: D('2026-11-01T00:00:00Z') } }).toISOString(), '2026-11-01T00:00:00.000Z');
  assert.strictEqual(router.serviceEndOf({ cancelRequest: { requestedAt: D('2026-10-01T00:00:00Z') } }).toISOString(), '2026-10-01T00:00:00.000Z');
  assert.strictEqual(router.serviceEndOf({}), null);
});

// ---------------------------------------------------------------------------
// HTTP: the real handlers over stubs
// ---------------------------------------------------------------------------

function getPath(o, p) {
  return p.split('.').reduce((v, k) => (v == null ? undefined : v[k]), o);
}
const norm = (v) => (v instanceof mongoose.Types.ObjectId ? String(v) : v instanceof Date ? v.getTime() : v);
function matchCond(val, cond) {
  if (cond && typeof cond === 'object' && !(cond instanceof Date) && !(cond instanceof mongoose.Types.ObjectId)) {
    return Object.entries(cond).every(([op, arg]) => {
      if (op === '$in') return arg.some((x) => norm(x) === norm(val));
      if (op === '$nin') return !arg.some((x) => norm(x) === norm(val));
      if (op === '$ne') return norm(val) !== norm(arg);
      throw new Error(`fake: unsupported operator ${op}`);
    });
  }
  return cond === null ? val == null : norm(val) === norm(cond);
}
const matches = (doc, filter) => Object.entries(filter).every(([k, cond]) => matchCond(getPath(doc, k), cond));
const clone = (o) => {
  if (o == null || typeof o !== 'object' || o instanceof Date || o instanceof mongoose.Types.ObjectId) return o;
  if (Array.isArray(o)) return o.map(clone);
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, clone(v)]));
};
function setPath(o, p, val) {
  const ks = p.split('.');
  let cur = o;
  for (const k of ks.slice(0, -1)) cur = cur[k] = cur[k] && typeof cur[k] === 'object' ? cur[k] : {};
  cur[ks[ks.length - 1]] = val;
}

const db = { contracts: [] };
const rec = {};
const hooks = {};
let seq = 300;
const nextNumber = () => `GA-2026-${String((seq += 1)).padStart(5, '0')}`;
function reset() {
  db.contracts.length = 0;
  for (const k of ['updates', 'events', 'emails', 'voids', 'sends', 'cancelEmails', 'checks', 'views']) rec[k] = [];
  for (const k of Object.keys(hooks)) delete hooks[k];
  router._embeddedSessions.clear();
}
const rowOf = (c) => db.contracts.find((x) => String(x._id) === String(c._id || c));
const eventsOf = (type) => rec.events.filter((e) => e.type === type);

function addContract(extra = {}) {
  const c = {
    _id: oid(),
    number: nextNumber(),
    clientType: 'custom',
    clientKey: '',
    isCurrent: true,
    status: 'sent',
    envelope: { id: 'env-1', status: 'sent', sentAt: D('2026-12-10T15:00:00Z'), delivery: 'app' },
    billing: { status: 'none' },
    purchasers: [{ role: 'buyer', name: 'Jane Example', email: 'jane@example.com', phone: '416-555-0100', signs: true, recipientId: '1', routingOrder: 1, signStatus: 'sent' }],
    property: { address: '14 Example Street', city: 'Toronto', postalCode: 'M5H 1A1' },
    signingMode: 'remote',
    createdAt: D('2026-12-01T15:00:00Z'),
    alarm: { callList: [], setup: {} },
    ...extra,
  };
  if (!c.clientKey) c.clientKey = `client:${c._id}`;
  db.contracts.push(c);
  return c;
}

const chain = (v) => {
  const p = Promise.resolve(clone(v));
  const c = { lean: () => p, select: () => c, sort: () => c, limit: () => c, populate: () => c, then: (a, b) => p.then(a, b) };
  return c;
};
const fakeContracts = {
  findById: (id) => chain(db.contracts.find((r) => String(r._id) === String(id)) || null),
  findOne: (f) => chain(db.contracts.find((r) => matches(r, f)) || null),
  find: (f) => chain(db.contracts.filter((r) => matches(r, f))),
  updateOne: async (f, u) => {
    rec.updates.push({ filter: clone(f), update: clone(u) });
    const d = db.contracts.find((r) => matches(r, f));
    if (!d) return { matchedCount: 0, modifiedCount: 0 };
    for (const [k, v] of Object.entries(u.$set || {})) setPath(d, k, clone(v));
    return { matchedCount: 1, modifiedCount: 1 };
  },
};
const stubs = {
  AlarmContract: () => fakeContracts,
  AlarmSecret: () => ({ deleteOne: async () => ({ deletedCount: 0 }) }),
  ContractDocument: () => ({ deleteMany: async () => ({ deletedCount: 0 }) }),
  ContractEvent: () => ({ deleteMany: async () => ({ deletedCount: 0 }) }),
  Lot: () => ({ updateOne: async () => ({ matchedCount: 1, modifiedCount: 1 }) }),
  Setting: () => ({ getSingleton: async () => ({ alarm: { termsVersion: '2026-12', brand: { companyName: 'Example Alarm Co' } } }) }),
  billing: () => ({
    sendCancelEmail: async (id, opts) => {
      rec.cancelEmails.push({ id: String(id), opts });
      return hooks.cancelEmailResult || { ok: true };
    },
  }),
  envelopeSync: () => ({
    voidContract: async (id, opts) => {
      rec.voids.push({ id: String(id), ...opts });
      const d = rowOf(id);
      d.status = 'voided';
      d.envelope = { ...d.envelope, status: 'voided' };
    },
    sendContract: async (id) => {
      rec.sends.push(String(id));
      if (hooks.sendError) throw hooks.sendError;
      const d = rowOf(id);
      d.status = 'sent';
      d.envelope = { ...d.envelope, status: 'sent' };
    },
    applyEnvelopeStatus: async (envelopeId) => {
      rec.checks.push(envelopeId);
      return { status: 'sent' };
    },
    inviteWithCopy: async () => hooks.inviteResult || { sent: 1, results: [{ email: 'jane@example.com', ok: true }] },
  }),
  codes: () => ({ copySecret: async () => ({ copied: false }) }),
  emails: () => ({
    sendContractEmail: async (a) => {
      rec.emails.push({ kind: a.kind, data: clone(a.data), contractId: String(a.contract._id), actorName: a.actorName });
      if (hooks.emailError) throw hooks.emailError;
      return hooks.emailResult ? hooks.emailResult(a) : { ok: true };
    },
  }),
  logContractEvent: async (ev) => {
    const c = ev.contract;
    rec.events.push({ type: ev.type, contract: String((c && c._id) || c), meta: clone(ev.meta), message: ev.message });
    return ev;
  },
  saveContract: async (fields) => {
    const doc = { status: 'draft', isCurrent: true, envelope: {}, billing: { status: 'none' }, ...clone(fields), _id: oid(), createdAt: NOW };
    if (!doc.clientKey) doc.clientKey = `client:${doc._id}`;
    db.contracts.push(doc);
    return clone(doc);
  },
  allocateNumber: async () => nextNumber(),
  detail: async (id) => ({ contract: clone(rowOf(id)) || null }),
  now: () => NOW,
};

const savedDeps = { ...router._deps };
const savedView = docusign.createRecipientView;
const savedConfigured = env.docusign.configured;
let user = { id: 'u-1', username: 'staff.example', role: 'admin', admin: true };
let server;
let base;
async function call(method, path, body) {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, headers: res.headers };
}
// The staff answers never name .env variables (R4-05).
const noEnvNames = (json) => assert.ok(!/RESEND_|DOCUSIGN_|SMTP_|\.env\b/.test(JSON.stringify(json)), JSON.stringify(json));

group('routes over HTTP (stubbed collaborators)');
t('setup', async () => {
  Object.assign(router._deps, stubs);
  docusign.createRecipientView = async (envelopeId, o) => {
    rec.views.push({ envelopeId, recipientId: o.recipientId, auth: o.authenticationMethod });
    if (hooks.viewError) throw hooks.viewError;
    return { url: `https://docusign.example.test/signing/${o.recipientId}` };
  };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = user;
    next();
  });
  app.use('/api/contracts', router);
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api/contracts`;
});

t('PATCH /:id/alarm: a call list saved from the alarm card moves the setup’s contactsUpdatedAt (R4-03); other sections do not', async () => {
  reset();
  const c = addContract({ status: 'draft', envelope: {}, alarm: { callList: [], setup: { contactsUpdatedAt: D('2026-12-01T00:00:00Z') } } });
  const list = [{ name: 'Sam Example', relationship: 'Neighbour', phone: '416-555-0101', email: '', hasKeys: true }];
  let r = await call('PATCH', `/${c._id}/alarm`, { callList: list });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(new Date(rowOf(c).alarm.setup.contactsUpdatedAt).getTime(), NOW.getTime());
  assert.strictEqual(rowOf(c).alarm.callList[0].name, 'Sam Example');
  assert.deepStrictEqual(eventsOf('system_updated')[0].meta, { fields: ['callList'] }, 'the history names the list, not the date');
  rowOf(c).alarm.setup.contactsUpdatedAt = D('2026-12-02T00:00:00Z');
  r = await call('PATCH', `/${c._id}/alarm`, { system: { panelModel: 'Panel X' } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(new Date(rowOf(c).alarm.setup.contactsUpdatedAt).toISOString(), '2026-12-02T00:00:00.000Z');
  assert.ok(!('alarm.setup.contactsUpdatedAt' in rec.updates.at(-1).update.$set));
});

t('PATCH /:id/alarm (W9): marking the system installed writes "System connected" for a custom client, "System installed" for a builder lot', async () => {
  const alarmAccount = require('../contracts/alarmAccount');
  const savedDefaults = alarmAccount.ensureAlarmDefaults;
  alarmAccount.ensureAlarmDefaults = async () => ({ filled: [] });
  try {
    const body = { installationStatus: 'installed', installedOn: '2026-12-16', installedBy: 'Sam Example' };
    reset();
    const custom = addContract({ status: 'active', clientType: 'custom', alarm: { callList: [], setup: {}, installationStatus: 'scheduled' } });
    let r = await call('PATCH', `/${custom._id}/alarm`, body);
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    let ev = eventsOf('installed');
    assert.strictEqual(ev.length, 1);
    assert.strictEqual(ev[0].message, 'System connected on December 16, 2026 by Sam Example');
    assert.strictEqual(ev[0].meta.connected, true);
    reset();
    const lot = addContract({ status: 'active', clientType: 'lot', lot: oid(), alarm: { callList: [], setup: {}, installationStatus: 'pending' } });
    r = await call('PATCH', `/${lot._id}/alarm`, body);
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    ev = eventsOf('installed');
    assert.strictEqual(ev[0].message, 'System installed on December 16, 2026 by Sam Example');
    assert.ok(!('connected' in ev[0].meta), 'a lot event keeps its old shape');
  } finally {
    alarmAccount.ensureAlarmDefaults = savedDefaults;
  }
});

t('POST /:id/void, app delivery: the agreement_withdrawn email after the void; how it went comes back as withdrawn (A3)', async () => {
  reset();
  const c = addContract();
  const r = await call('POST', `/${c._id}/void`, { reason: 'Wrong plan' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.deepStrictEqual(r.json.withdrawn, { delivery: 'app', email: { ok: true } });
  assert.deepStrictEqual(rec.emails.map((e) => [e.kind, e.data.replaced, e.actorName]), [['agreement_withdrawn', false, 'staff.example']]);
  assert.strictEqual(new Date(rec.emails[0].data.sentAt).toISOString(), '2026-12-10T15:00:00.000Z');
  assert.strictEqual(rowOf(c).status, 'voided');
  assert.strictEqual(rec.voids[0].reason, 'Example Alarm Co withdrew this agreement', 'DocuSign never gets the staff reason');
});
t('POST /:id/void: DocuSign delivery and in-person signing send no email of ours; a failed or missing email never undoes the void', async () => {
  reset();
  let c = addContract({ envelope: { id: 'env-2', status: 'sent', delivery: 'docusign' } });
  let r = await call('POST', `/${c._id}/void`, { reason: 'Wrong plan' });
  assert.deepStrictEqual([r.status, r.json.withdrawn], [200, { delivery: 'docusign', email: null }]);
  c = addContract({ signingMode: 'in_person', envelope: { id: 'env-3', status: 'sent', delivery: '' } });
  r = await call('POST', `/${c._id}/void`, { reason: 'Wrong plan' });
  assert.deepStrictEqual([r.status, r.json.withdrawn], [200, { delivery: 'in_person', email: null }]);
  assert.strictEqual(rec.emails.length, 0);

  const cases = [
    [() => ({ ok: false, skipped: 'resend_not_configured' }), 'resend_not_configured'],
    [() => ({ ok: false, skipped: 'no_recipient' }), 'no_recipient'],
    [() => ({ ok: false, error: 'unknown_email_kind:agreement_withdrawn' }), 'not_available'],
    [() => ({ ok: false, error: 'Resend answered 500' }), 'provider_error'],
  ];
  for (const [result, reason] of cases) {
    hooks.emailResult = result;
    c = addContract({ envelope: { id: `env-${reason}`, status: 'sent', delivery: 'app' } });
    r = await call('POST', `/${c._id}/void`, { reason: 'Wrong plan' });
    assert.strictEqual(r.status, 200, reason);
    assert.deepStrictEqual(r.json.withdrawn, { delivery: 'app', email: { ok: false, reason } }, reason);
    assert.strictEqual(rowOf(c).status, 'voided', reason);
    noEnvNames(r.json.withdrawn);
  }
  delete hooks.emailResult;
  hooks.emailError = new Error('socket hang up');
  c = addContract({ envelope: { id: 'env-throw', status: 'sent', delivery: 'app' } });
  r = await call('POST', `/${c._id}/void`, { reason: 'Wrong plan' });
  assert.deepStrictEqual([r.status, r.json.withdrawn.email], [200, { ok: false, reason: 'provider_error' }]);
});
t('POST /:id/cancel on a sent agreement: withdrawn says how the signers hear of it; replaced only when a new agreement went to the same household', async () => {
  reset();
  // Plain withdraw.
  let c = addContract();
  let r = await call('POST', `/${c._id}/cancel`, { confirm: 'CANCEL', reason: 'Client changed their mind' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.deepStrictEqual([r.json.voided, r.json.withdrawn], [true, { delivery: 'app', email: { ok: true } }]);
  assert.strictEqual(rec.emails.at(-1).data.replaced, false);
  // Start again, sent: the same household is told a new agreement is coming.
  c = addContract({ envelope: { id: 'env-r1', status: 'sent', delivery: 'app' } });
  r = await call('POST', `/${c._id}/cancel`, { confirm: 'CANCEL', reason: 'New plan', restart: { send: true } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.deepStrictEqual([r.json.restart.ok, r.json.restart.send.ok], [true, true]);
  assert.strictEqual(rec.emails.at(-1).kind, 'agreement_withdrawn');
  assert.strictEqual(rec.emails.at(-1).data.replaced, true);
  // Start again, not sent: replaced stays false.
  c = addContract({ envelope: { id: 'env-r2', status: 'sent', delivery: 'app' } });
  r = await call('POST', `/${c._id}/cancel`, { confirm: 'CANCEL', reason: 'New plan', restart: true });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(rec.emails.at(-1).data.replaced, false);
  // The send failed.
  hooks.sendError = contractError('not_configured', 'DocuSign is not configured');
  c = addContract({ envelope: { id: 'env-r3', status: 'sent', delivery: 'app' } });
  r = await call('POST', `/${c._id}/cancel`, { confirm: 'CANCEL', reason: 'New plan', restart: { send: true } });
  assert.strictEqual(r.json.restart.send.ok, false);
  assert.strictEqual(rec.emails.at(-1).data.replaced, false);
});

t('POST /:id/cancel-email: the outcome carries its reason code (R4-05)', async () => {
  reset();
  const c = addContract({ status: 'canceled', envelope: { id: 'env-c', status: 'completed' }, signedAt: D('2026-11-01T15:00:00Z'), cancel: { notified: false, at: NOW, when: 'now' } });
  hooks.cancelEmailResult = { ok: false, skipped: 'resend_not_configured' };
  let r = await call('POST', `/${c._id}/cancel-email`);
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.deepStrictEqual(r.json.email, { ok: false, skipped: 'resend_not_configured', reason: 'resend_not_configured' });
  noEnvNames(r.json.email);
  hooks.cancelEmailResult = { ok: true, messageId: 'm-1' };
  r = await call('POST', `/${c._id}/cancel-email`);
  assert.deepStrictEqual(r.json.email, { ok: true, messageId: 'm-1' });
  assert.deepStrictEqual(rec.cancelEmails.map((x) => x.opts.force), [true, true]);
});

t('POST /:id/monitoring-live on a cancelled agreement still to finish: the real start day is required, not after the service ended, and no email goes out (R1-07)', async () => {
  reset();
  const c = addContract({
    status: 'canceled',
    envelope: { id: 'env-m', status: 'completed' },
    signedAt: D('2026-10-01T15:00:00Z'),
    cancelRequest: { requestedAt: D('2026-12-01T15:00:00Z') },
    billing: { status: 'canceled', canceledAt: D('2026-12-01T15:00:00Z') },
  });
  let r = await call('POST', `/${c._id}/monitoring-live`, {});
  assert.deepStrictEqual([r.status, r.json.field], [400, 'startedOn']);
  r = await call('POST', `/${c._id}/monitoring-live`, { startedOn: '2026-12-10' });
  assert.deepStrictEqual([r.status, r.json.field], [400, 'startedOn']);
  assert.match(r.json.message, /cannot be after the service ended \(2026-12-01\)/);
  r = await call('POST', `/${c._id}/monitoring-live`, { startedOn: '2026-11-25' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(r.json.email, null);
  assert.strictEqual(rec.emails.length, 0);
  assert.strictEqual(new Date(rowOf(c).monitoringStartedAt).toISOString().slice(0, 10), '2026-11-25');
  const ev = eventsOf('monitoring_started')[0];
  assert.strictEqual(ev.meta.afterEnd, true);
  assert.match(ev.message, /recorded after the service ended: live from 2026-11-25/);
  // Finished cancellations are history: refused.
  const finished = addContract({ status: 'canceled', envelope: { id: 'env-f', status: 'completed' }, signedAt: D('2026-10-01T15:00:00Z'), billing: { status: 'canceled' } });
  assert.strictEqual((await call('POST', `/${finished._id}/monitoring-live`, { startedOn: '2026-11-25' })).status, 409);
});
t('POST /:id/monitoring-live on a running agreement: the email outcome carries its reason code', async () => {
  reset();
  const c = addContract({ status: 'active', envelope: { id: 'env-a', status: 'completed' }, signedAt: D('2026-10-01T15:00:00Z'), billing: { status: 'active' } });
  hooks.emailResult = () => ({ ok: false, skipped: 'resend_not_configured' });
  const r = await call('POST', `/${c._id}/monitoring-live`, {});
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.deepStrictEqual(r.json.email, { ok: false, skipped: 'resend_not_configured', reason: 'resend_not_configured' });
  assert.strictEqual(rec.emails[0].kind, 'monitoring_started');
});

t('POST /:id/send-pay-link: the links are created when the email cannot go out; the warning and emailReason name no .env variable', async () => {
  reset();
  const paylink = require('../contracts/paylink');
  const saved = paylink.issuePayLinksForContract;
  try {
    paylink.issuePayLinksForContract = async () => ({
      sent: 0,
      urls: [{ email: 'jane@example.com', url: 'https://portal.example.test/pay#t=secret-token' }],
      results: [{ email: 'jane@example.com', error: 'resend_not_configured' }],
    });
    const c = addContract({ status: 'awaiting_payment', envelope: { id: 'env-p', status: 'completed' }, signedAt: D('2026-12-01T15:00:00Z'), billing: { status: 'none' } });
    let r = await call('POST', `/${c._id}/send-pay-link`, {});
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.strictEqual(r.json.emailReason, 'resend_not_configured');
    assert.match(r.json.warning, /Email sending is not set up yet.*The link was created but not emailed\./);
    noEnvNames({ warning: r.json.warning });
    assert.deepStrictEqual(r.json.urls, [{ email: 'jane@example.com', url: 'https://portal.example.test/pay' }]);
    paylink.issuePayLinksForContract = async () => ({ sent: 0, urls: [], results: [{ email: 'jane@example.com', error: 'Resend answered 500' }] });
    r = await call('POST', `/${c._id}/send-pay-link`, {});
    assert.deepStrictEqual([r.status, r.json.emailReason], [200, 'provider_error']);
    paylink.issuePayLinksForContract = async () => ({ sent: 1, urls: [], results: [{ email: 'jane@example.com', ok: true }] });
    r = await call('POST', `/${c._id}/send-pay-link`, {});
    assert.ok(!('emailReason' in r.json) && !('warning' in r.json), JSON.stringify(r.json));
  } finally {
    paylink.issuePayLinksForContract = saved;
  }
});
t('POST /:id/resend-invite with email not set up: 503 not_configured in plain words, no .env names', async () => {
  reset();
  const c = addContract({ status: 'active', envelope: { id: 'env-i', status: 'completed' }, signedAt: D('2026-12-01T15:00:00Z'), billing: { status: 'active' } });
  hooks.inviteResult = { sent: 0, results: [{ email: 'jane@example.com', ok: false, error: 'resend_not_configured' }] };
  const r = await call('POST', `/${c._id}/resend-invite`);
  assert.deepStrictEqual([r.status, r.json.error], [503, 'not_configured']);
  assert.match(r.json.message, /^Email sending is not set up yet\. .*The invite could not be sent\.$/);
  noEnvNames(r.json);
});

// In person (A6): DocuSign brings the signer back to the return page, which
// asks for one check right away; manual checks keep the 15 minutes.
function inPerson(extra = {}) {
  return addContract({
    signingMode: 'in_person',
    envelope: { id: 'env-ip', status: 'sent', delivery: '', lastSyncedAt: new Date(NOW.getTime() - MIN) },
    purchasers: [{ role: 'buyer', name: 'Jane Example', email: 'jane@example.com', signs: true, recipientId: '1', clientUserId: 'cu-1', routingOrder: 1, signStatus: 'sent' }],
    companySigner: { recipientId: '2', clientUserId: 'cu-2', name: 'Sam Example', userId: 'u-1', signStatus: 'created' },
    ...extra,
  });
}
t('POST /:id/refresh in person: manual and timed checks wait 15 minutes; the return from a session this server opened earns one check, once', async () => {
  reset();
  env.docusign.configured = true;
  const c = inPerson();
  let r = await call('POST', `/${c._id}/refresh`, {});
  assert.deepStrictEqual([r.json.refresh.reason, r.json.refresh.envelope.retryAfter], ['too_soon', 14 * 60]);
  // A return for a session nobody opened buys nothing.
  r = await call('POST', `/${c._id}/refresh`, { returnFor: '1', event: 'signing_complete' });
  assert.strictEqual(r.json.refresh.reason, 'too_soon');
  // Staff open the signing; DocuSign brings Jane back.
  r = await call('POST', `/${c._id}/signing-view`, {});
  assert.deepStrictEqual([r.status, r.json.recipientId], [200, '1']);
  r = await call('POST', `/${c._id}/refresh`, { returnFor: '1', event: 'signing_complete' });
  assert.deepStrictEqual([r.json.refresh.reason, r.json.refresh.checked], ['checked', true]);
  assert.deepStrictEqual(rec.checks, ['env-ip']);
  // The same return again (a reload, a second tick): the 15 minutes again.
  r = await call('POST', `/${c._id}/refresh`, { returnFor: '1', event: 'signing_complete' });
  assert.strictEqual(r.json.refresh.reason, 'too_soon');
  r = await call('POST', `/${c._id}/refresh`, {});
  assert.strictEqual(r.json.refresh.reason, 'too_soon');
  assert.strictEqual(rec.checks.length, 1);
  // DocuSign not configured: the check is due but not made.
  env.docusign.configured = false;
  const d = inPerson({ envelope: { id: 'env-ip2', status: 'sent', delivery: '', lastSyncedAt: new Date(NOW.getTime() - MIN) } });
  await call('POST', `/${d._id}/signing-view`, {});
  r = await call('POST', `/${d._id}/refresh`, { returnFor: '1', event: 'signing_complete' });
  assert.strictEqual(r.json.refresh.reason, 'not_configured');
  env.docusign.configured = savedConfigured;
});
t('in person, the countersignature opens on the return (signing_complete) before the check lands; never after a decline or another return event', async () => {
  reset();
  // Before anyone came back: not the company's turn.
  let c = inPerson();
  let r = await call('POST', `/${c._id}/countersign`, {});
  assert.deepStrictEqual([r.status, r.json.error], [409, 'not_your_turn']);
  await call('POST', `/${c._id}/signing-view`, {});
  await call('POST', `/${c._id}/refresh`, { returnFor: '1', event: 'signing_complete' });
  r = await call('POST', `/${c._id}/countersign`, {});
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(r.json.recipientId, '2');
  assert.deepStrictEqual(rec.views.map((v) => [v.recipientId, v.auth]), [['1', 'none'], ['2', 'password']]);
  // The in-person route offers it as well.
  r = await call('POST', `/${c._id}/signing-view`, { recipientId: '2' });
  assert.deepStrictEqual([r.status, r.json.company], [200, true]);
  // The signer left without signing.
  c = inPerson({ envelope: { id: 'env-ip3', status: 'sent', delivery: '', lastSyncedAt: new Date(NOW.getTime() - MIN) } });
  await call('POST', `/${c._id}/signing-view`, {});
  await call('POST', `/${c._id}/refresh`, { returnFor: '1', event: 'cancel' });
  assert.strictEqual((await call('POST', `/${c._id}/countersign`, {})).status, 409);
  // A decline on the mirror: never.
  c = inPerson({ envelope: { id: 'env-ip4', status: 'sent', delivery: '', lastSyncedAt: new Date(NOW.getTime() - MIN) } });
  await call('POST', `/${c._id}/signing-view`, {});
  await call('POST', `/${c._id}/refresh`, { returnFor: '1', event: 'signing_complete' });
  rowOf(c).purchasers[0].signStatus = 'declined';
  assert.strictEqual((await call('POST', `/${c._id}/countersign`, {})).status, 409);
  // Another staff user than the representative: refused.
  c = inPerson({ envelope: { id: 'env-ip5', status: 'sent', delivery: '', lastSyncedAt: new Date(NOW.getTime() - MIN) } });
  await call('POST', `/${c._id}/signing-view`, {});
  await call('POST', `/${c._id}/refresh`, { returnFor: '1', event: 'signing_complete' });
  user = { id: 'u-2', username: 'staff.two', role: 'admin', admin: true };
  try {
    r = await call('POST', `/${c._id}/countersign`, {});
    assert.deepStrictEqual([r.status, r.json.error], [409, 'invalid_state']);
  } finally {
    user = { id: 'u-1', username: 'staff.example', role: 'admin', admin: true };
  }
});

t('A7: a 429 says when to come back in the Retry-After header (seconds) as well as in the body', async () => {
  const app = express();
  app.get('/limited', router.wrapRoute(async () => {
    throw contractError('rate_limited', 'Too many code views; try again later', { retryAfter: 90.2 });
  }));
  app.get('/other', router.wrapRoute(async () => {
    throw contractError('invalid_state', 'No');
  }));
  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${srv.address().port}`;
    let res = await fetch(`${url}/limited`);
    assert.strictEqual(res.status, 429);
    assert.strictEqual(res.headers.get('retry-after'), '91');
    assert.strictEqual((await res.json()).retryAfter, 90.2);
    res = await fetch(`${url}/other`);
    assert.deepStrictEqual([res.status, res.headers.get('retry-after')], [409, null]);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

// ---------------------------------------------------------------------------
// The staff page's own helpers (client/src, plain ES modules without React,
// loaded with a dynamic import as contractSetupRules does for setupRules.js)
// ---------------------------------------------------------------------------

group('client helpers: email reasons, withdrawn notices, the 30-day start rule');
const CLIENT_DIR = path.join(__dirname, '..', '..', '..', '..', 'client', 'src', 'components', 'contracts');
const load = (rel) => import(pathToFileURL(path.join(CLIENT_DIR, rel)).href);
const ENV_NAMES = /RESEND_|SMTP_|DOCUSIGN_|STRIPE_|\.env/;

t('emailProblemText: one plain sentence per reason code; where to fix it for managers, whom to ask for others; never a .env name (R4-05)', async () => {
  const { emailProblemText, emailNotSetUp } = await load('emailProblem.js');
  const codes = ['resend_not_configured', 'no_recipient', 'disabled', 'in_progress', 'already_sent', 'template_error', 'not_available', 'provider_error', '', undefined];
  for (const code of codes) {
    for (const canManage of [true, false]) {
      const text = emailProblemText(code, { canManage, what: 'The reminder' });
      assert.ok(/^The reminder /.test(text), `${code}: starts with what`);
      assert.ok(/\.$/.test(text), `${code}: ends a sentence`);
      assert.ok(!ENV_NAMES.test(text), `${code}: ${text}`);
    }
  }
  assert.ok(emailProblemText('resend_not_configured', { canManage: true }).endsWith('See how to set it up in Alarm Monitoring settings, under Email (Resend).'));
  assert.ok(emailProblemText('resend_not_configured').endsWith('Ask an Alarm Monitoring manager to have it set up.'));
  assert.ok(emailProblemText('template_error', { canManage: true }).endsWith('Check it in Alarm Monitoring settings, under Emails and documents.'));
  assert.ok(emailProblemText('no_recipient').includes('no client on this agreement has an email address'));
  assert.ok(emailProblemText('provider_error').includes('did not accept it'));
  assert.strictEqual(emailProblemText('provider_error'), emailProblemText('something_new'), 'an unknown code reads as a provider failure');
  assert.strictEqual(emailNotSetUp('resend_not_configured'), true);
  assert.strictEqual(emailNotSetUp('provider_error'), false);
});
t('emailNotSetUpText: the template test send says it in the same words, never the old "Add the Resend key in Settings" (W3)', async () => {
  const { emailNotSetUpText } = await load('emailProblem.js');
  assert.strictEqual(emailNotSetUpText({ canManage: true }), 'Email sending is not set up yet. See how to set it up in Alarm Monitoring settings, under Email (Resend).');
  assert.strictEqual(emailNotSetUpText(), 'Email sending is not set up yet. Ask an Alarm Monitoring manager to have it set up.');
  const editor = fs.readFileSync(path.join(CLIENT_DIR, 'settings', 'TemplateEditor.jsx'), 'utf8');
  assert.ok(editor.includes('emailNotSetUpText({ canManage: true })'), 'the editor uses the shared sentence');
  assert.ok(!/Add the Resend key/.test(editor), 'the key goes in the server .env, not in Settings');
});

t('Cancel dialog result (W5): the headline uses what submit recorded, never the agreement onDone already replaced', () => {
  const src = fs.readFileSync(path.join(CLIENT_DIR, 'detail', 'CancelDialog.jsx'), 'utf8');
  const view = src.slice(src.indexOf('function ResultView('), src.indexOf('export default function CancelDialog('));
  assert.ok(view.length > 200, 'ResultView found');
  assert.ok(!/d\.contract\.(status|billing|cancel|signedAt)/.test(view), 'no contract state read after onDone');
  assert.ok(view.includes('outcome.closedOut'), 'closed out: as recorded at submit');
  assert.ok(/setOutcome\(\{[^}]*closedOut: unpaidYet[^}]*\}\)/.test(src), 'recorded from the agreement as it was');
  assert.ok(src.indexOf('setOutcome({') < src.indexOf('onDone(r);', src.indexOf('async function submit(')), 'recorded before onDone');
});
t('installWords (W9): the Clients tiles and filter say installed for builder lots, connected for custom clients, both when both are listed', async () => {
  const { installWords } = await load('clients/installWords.js');
  const lot = installWords('lot');
  const custom = installWords('custom');
  const both = installWords('');
  assert.deepStrictEqual([lot.done, lot.waiting, lot.filterLabel], ['Installed', 'Awaiting install', 'Installation']);
  assert.deepStrictEqual([custom.done, custom.waiting, custom.filterLabel], ['Connected', 'Awaiting connection', 'Connection']);
  assert.deepStrictEqual([both.done, both.waiting, both.filterLabel], ['Installed or connected', 'Awaiting install or connection', 'Installation or connection']);
  assert.strictEqual(installWords('something else'), both);
  for (const w of [lot, custom, both]) assert.deepStrictEqual(w.options.map(([v]) => v), ['', 'pending', 'scheduled', 'installed'], 'the same statuses');
  assert.ok(!custom.options.some(([, l]) => /install/i.test(l)) && !/install/i.test(custom.doneTitle + custom.waitingTitle), 'no install words for custom clients');
  assert.ok(both.options.slice(1).every(([, l]) => /install/i.test(l) && /connect|test/i.test(l)), 'both words when both are listed');
  assert.deepStrictEqual([lot.scheduled(1), lot.scheduled(2), custom.scheduled(1), custom.scheduled(3), both.scheduled(2)], ['+ 1 install scheduled', '+ 2 installs scheduled', '+ 1 test scheduled', '+ 3 tests scheduled', '+ 2 scheduled']);
});
t('eventMeta / eventMessage (W9): the history says "System connected" for a custom client, older events included; a lot still says installed', async () => {
  const { eventMeta, eventMessage, eventTitle } = await load('fmt.js');
  const old = { type: 'installed', message: 'System installed on Dec 16, 2026 by Sam Example', meta: { installedBy: 'Sam Example' } };
  const fresh = { type: 'installed', message: 'System connected on Dec 16, 2026 by Sam Example', meta: { connected: true } };
  assert.strictEqual(eventMeta(old).label, 'System installed');
  assert.strictEqual(eventMeta(old, { custom: true }).label, 'System connected');
  assert.strictEqual(eventMeta(fresh).label, 'System connected', 'the server marked it');
  assert.strictEqual(eventTitle({ type: 'installed' }, { custom: true }), 'System connected');
  assert.strictEqual(eventMessage(old), 'System installed on Dec 16, 2026 by Sam Example.');
  assert.strictEqual(eventMessage(old, { custom: true }), 'System connected on Dec 16, 2026 by Sam Example.');
  assert.strictEqual(eventMessage({ type: 'system_updated', message: 'System installed note' }, { custom: true }), 'System installed note.', 'other events are left alone');
  assert.strictEqual(eventMeta(old, { custom: true }).icon, eventMeta(old).icon);
});
t('withdrawNotice / withdrawnText: in-app signers get our email, DocuSign delivery gets DocuSign\'s notice, in person nobody is emailed (A3)', async () => {
  const { withdrawNotice, withdrawnText } = await load('withdrawn.js');
  const app = { signingMode: 'remote', envelope: { delivery: 'app' } };
  const ds = { signingMode: 'remote', envelope: { delivery: 'docusign' } };
  const inPerson = { signingMode: 'in_person', envelope: {} };
  assert.ok(withdrawNotice(app, 'Example Alarms').startsWith('We email the clients'));
  // The page knows email sending is not set up (config.monitoringEmail false):
  // no promise of an email; DocuSign's own notice does not depend on it.
  assert.strictEqual(withdrawNotice(app, 'Example Alarms', { emailReady: false }), 'Email sending is not set up yet, so we cannot email the clients about it. Call them to let them know.');
  assert.strictEqual(withdrawNotice(ds, 'Example Alarms', { emailReady: false }), withdrawNotice(ds, 'Example Alarms'));
  assert.ok(withdrawNotice(inPerson, 'Example Alarms', { emailReady: false }).startsWith('Nobody is emailed'));
  assert.strictEqual(withdrawNotice(ds, 'Example Alarms'), 'DocuSign emails each client it already sent it to: “Example Alarms withdrew this agreement”.');
  assert.strictEqual(withdrawNotice(ds, 'Example Alarms', { restart: true }), 'DocuSign emails each client it already sent it to: “Replaced by a new agreement”.');
  assert.ok(withdrawNotice({ envelope: {} }, '').includes('“We withdrew this agreement”'), 'an older envelope without delivery is DocuSign email');
  assert.ok(withdrawNotice(inPerson, 'Example Alarms').startsWith('Nobody is emailed'));

  assert.deepStrictEqual(withdrawnText({ delivery: 'app', email: { ok: true } }), { tone: 'ok', text: 'The clients were emailed that it was withdrawn.' });
  const notSetUp = withdrawnText({ delivery: 'app', email: { ok: false, reason: 'resend_not_configured' } }, { canManage: true });
  assert.strictEqual(notSetUp.tone, 'warn');
  assert.ok(notSetUp.text.includes('email sending is not set up yet') && notSetUp.text.endsWith('Call the clients to let them know.'), notSetUp.text);
  const failed = withdrawnText({ delivery: 'app', email: { ok: false, reason: 'provider_error' } });
  assert.ok(!/Try again/.test(failed.text) && failed.text.endsWith('Call the clients to let them know.'), 'no resend exists for this email: call instead');
  assert.ok(withdrawnText({ delivery: 'app', email: { ok: false, reason: 'no_recipient' } }).text.startsWith('Nobody was emailed'));
  assert.strictEqual(withdrawnText({ delivery: 'docusign', email: null }).tone, 'ok');
  assert.ok(withdrawnText({ delivery: 'in_person', email: null }).text.startsWith('Nobody was emailed'));
  assert.deepStrictEqual(withdrawnText(undefined), { tone: 'ok', text: '' }, 'an older server says nothing');
  for (const r of ['resend_not_configured', 'template_error', 'disabled', '']) {
    assert.ok(!ENV_NAMES.test(withdrawnText({ delivery: 'app', email: { ok: false, reason: r } }).text), r);
  }
});

t('startDateDue: from day 21 after signing a signed agreement with no monitoring start asks for it; late after day 30 (A5)', async () => {
  const { startDateDue, LATE_START_DAYS, START_DATE_ASK_DAYS } = await load('lateStart.js');
  assert.deepStrictEqual([LATE_START_DAYS, START_DATE_ASK_DAYS], [30, 21]);
  const DAY = 24 * 60 * MIN;
  const signedAt = D('2026-11-01T15:00:00Z');
  const at = (days) => new Date(signedAt.getTime() + days * DAY);
  const c = { status: 'active', signedAt, monitoringStartedAt: null };
  assert.strictEqual(startDateDue(c, at(20.9)), null, 'not before day 21');
  assert.deepStrictEqual(startDateDue(c, at(21)), { by: at(30), late: false });
  assert.deepStrictEqual(startDateDue(c, at(31)), { by: at(30), late: true });
  for (const status of ['awaiting_payment', 'past_due', 'unpaid']) assert.ok(startDateDue({ ...c, status }, at(25)), status);
  for (const status of ['draft', 'sent', 'canceled', 'declined', 'voided']) assert.strictEqual(startDateDue({ ...c, status }, at(25)), null, status);
  assert.strictEqual(startDateDue({ ...c, monitoringStartedAt: at(3) }, at(25)), null, 'a recorded start rules it out');
  assert.strictEqual(startDateDue({ ...c, monitoringLive: true }, at(25)), null, 'a list row says monitoringLive');
  assert.strictEqual(startDateDue({ ...c, isCurrent: false }, at(25)), null, 'a replaced agreement');
  assert.strictEqual(startDateDue({ ...c, signedAt: null }, at(25)), null);
});

t('nextStep: the Contracts list asks for the monitoring start date from day 21, with the rule in words (A5)', async () => {
  const { nextStep } = await load('clients/nextStep.js');
  const DAY = 24 * 60 * MIN;
  const signedAt = D('2026-11-01T15:00:00Z');
  const row = { status: 'active', signedAt, monitoringLive: false, setupStatus: 'submitted' };
  assert.deepStrictEqual(nextStep(row, new Date(signedAt.getTime() + 10 * DAY)), { text: 'Mark monitoring live', tone: 'action' });
  assert.deepStrictEqual(nextStep(row, new Date(signedAt.getTime() + 22 * DAY)), { text: 'Record when monitoring started (30-day start rule)', tone: 'warn' });
  assert.deepStrictEqual(nextStep(row, new Date(signedAt.getTime() + 35 * DAY)), { text: 'Record when monitoring started (30-day start rule)', tone: 'err' });
  assert.strictEqual(nextStep({ ...row, monitoringLive: true }, new Date(signedAt.getTime() + 35 * DAY)).text, 'Nothing to do');
  // More urgent steps still come first.
  assert.strictEqual(nextStep({ ...row, cancelRequested: true }, new Date(signedAt.getTime() + 35 * DAY)).text, 'Finish the cancel request');
  assert.strictEqual(nextStep({ ...row, status: 'past_due' }, new Date(signedAt.getTime() + 35 * DAY)).text, 'Follow up on the missed payment');
});

t('no Node APIs in the client helpers', () => {
  for (const rel of ['emailProblem.js', 'withdrawn.js', 'lateStart.js', 'clients/nextStep.js', 'clients/installWords.js']) {
    const src = fs.readFileSync(path.join(CLIENT_DIR, rel), 'utf8');
    for (const bad of ['require(', 'module.exports', 'process.', 'Buffer', '__dirname']) assert.ok(!src.includes(bad), `${rel}: ${bad}`);
  }
});

t('GET /:id (W6): the cancellation email banner shows for a cancellation recorded since the feature start, not for an older one; nothing is written', async () => {
  // The real detail() over patched model statics (no database).
  const AlarmContract = require('../../models/AlarmContract');
  const ContractEvent = require('../../models/ContractEvent');
  const ContractPayment = require('../../models/ContractPayment');
  const ContractDocument = require('../../models/ContractDocument');
  const PortalUser = require('../../models/PortalUser');
  const Setting = require('../../models/Setting');
  const q = (value) => {
    const chain = { populate: () => chain, select: () => chain, sort: () => chain, limit: () => chain, lean: async () => clone(value) };
    return chain;
  };
  const base = (o) => ({
    _id: oid(),
    number: 'NWHS-0101',
    status: 'canceled',
    isCurrent: true,
    clientType: 'custom',
    clientKey: 'client:example',
    property: { street: '14 Example St', city: 'Toronto', province: 'ON', postalCode: 'M5V 0A1' },
    purchasers: [{ role: 'buyer', name: 'Jane Example', email: 'jane@example.com', phone: '416-555-0100' }],
    signedAt: D('2026-06-01T12:00:00Z'),
    createdAt: D('2026-05-30T12:00:00Z'),
    envelope: {},
    alarm: {},
    ...o,
  });
  // Cancelled before this release; a later save stored the defaults.
  const old = base({ number: 'NWHS-0101', cancel: { notified: false, emailPending: false }, billing: { status: 'canceled', endedAt: D('2026-11-20T15:00:00Z') } });
  // Cancelled since, and the email failed.
  const fresh = base({ number: 'NWHS-0102', cancel: { notified: false, emailPending: false, at: D('2026-12-15T15:00:00Z'), when: 'now', initiatedBy: 'customer' }, billing: { status: 'canceled', endedAt: D('2026-12-15T15:00:00Z') } });
  const rows = { [String(old._id)]: old, [String(fresh._id)]: fresh };
  const writes = [];
  const write = (name) => async () => {
    writes.push(name);
    throw new Error(`${name} must not run`);
  };
  const saved = {
    findById: AlarmContract.findById,
    find: AlarmContract.find,
    updateOne: AlarmContract.updateOne,
    updateMany: AlarmContract.updateMany,
    findOneAndUpdate: AlarmContract.findOneAndUpdate,
    events: ContractEvent.find,
    payments: ContractPayment.find,
    documents: ContractDocument.find,
    portalUsers: PortalUser.find,
    getSingleton: Setting.getSingleton,
    detail: router._deps.detail,
  };
  let setting = { alarm: { setupFeatureStartedAt: FEATURE_START } };
  try {
    AlarmContract.findById = (id) => q(rows[String(id)] || null);
    AlarmContract.find = () => q([]);
    AlarmContract.updateOne = write('updateOne');
    AlarmContract.updateMany = write('updateMany');
    AlarmContract.findOneAndUpdate = write('findOneAndUpdate');
    ContractEvent.find = () => q([]);
    ContractPayment.find = () => q([]);
    ContractDocument.find = () => q([]);
    PortalUser.find = () => q([]);
    Setting.getSingleton = async () => setting;
    router._deps.detail = savedDeps.detail;

    let r = await call('GET', `/${old._id}`);
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.strictEqual(r.json.actions.cancel_email, false, 'cancelled before the feature start: no banner, no menu item');
    assert.strictEqual(r.json.contract.cancel.notified, false, 'the stored flag is shown as it is');
    r = await call('GET', `/${fresh._id}`);
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.strictEqual(r.json.actions.cancel_email, true, 'cancelled since: the banner offers to send it again');
    // No start recorded yet (the boot step failed): no banner either.
    setting = { alarm: {} };
    r = await call('GET', `/${fresh._id}`);
    assert.strictEqual(r.json.actions.cancel_email, false);
    assert.deepStrictEqual(writes, [], 'stored data is never changed');
  } finally {
    AlarmContract.findById = saved.findById;
    AlarmContract.find = saved.find;
    AlarmContract.updateOne = saved.updateOne;
    AlarmContract.updateMany = saved.updateMany;
    AlarmContract.findOneAndUpdate = saved.findOneAndUpdate;
    ContractEvent.find = saved.events;
    ContractPayment.find = saved.payments;
    ContractDocument.find = saved.documents;
    PortalUser.find = saved.portalUsers;
    Setting.getSingleton = saved.getSingleton;
    router._deps.detail = saved.detail;
  }
});

t('teardown', async () => {
  await new Promise((r) => server.close(r));
  for (const k of Object.keys(router._deps)) delete router._deps[k];
  Object.assign(router._deps, savedDeps);
  docusign.createRecipientView = savedView;
  env.docusign.configured = savedConfigured;
  router._embeddedSessions.clear();
});

module.exports = done();
