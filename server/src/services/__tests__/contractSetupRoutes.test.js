const assert = require('assert');
const http = require('http');
const express = require('express');
const { t, group, done } = require('./contractHarness')(__filename);
const contractSetup = require('../../routes/contractSetup');
const setupRules = require('../contracts/setupRules');

// Monitoring setup (docs/clients-portal-design.md §4): the shared rules and
// saves in routes/contractSetup.js (used by the portal, the staff routes and
// the reminder worker), and the staff routes over HTTP. No database: every
// collaborator is swapped through contractSetup._deps by world() below.

const X = contractSetup.setup;
const D = (iso) => new Date(iso);
const NOW = D('2026-06-10T14:00:00Z');
const ID = '64b000000000000000000051';
const FEATURE_AT = D('2026-05-01T12:00:00Z');

const contactsIn = () => [
  { name: 'Jane Example', relationship: 'Neighbour', phone: '416-555-0100', email: 'jane@example.com', hasKeys: true },
  { name: 'Sam Example', relationship: 'Friend', phone: '(416) 555-0101', email: '', hasKeys: false },
];
const codesIn = () => ({ passcode: 'blue harbour', duressPhrase: 'red canyon', duressPin: '7351', pins: [{ name: 'Pat Example', type: 'main', pin: '8264' }] });
// Values that must never reach an event, an email, an alert or a log line.
const SECRETS = ['Jane Example', 'Sam Example', '416-555-0100', '555-0101', 'jane@example.com', 'blue harbour', 'red canyon', '7351', '8264', 'Dog in the yard', 'gate 4410'];

function contract({ alarm = {}, setup = {}, ...over } = {}) {
  return {
    _id: ID,
    number: 'GA-2026-00051',
    status: 'active',
    isCurrent: true,
    clientType: 'lot',
    lot: 'l1',
    project: 'p1',
    signedAt: D('2026-06-01T15:00:00Z'),
    purchasers: [
      { role: 'buyer', name: 'Pat Example', email: 'pat@example.com', phone: '416-555-0199', signs: true },
      { role: 'co_buyer', name: 'Lee Example', email: 'lee@example.com', phone: '416-555-0188', signs: true },
    ],
    property: { address: '4821 Example Road', city: 'Toronto', province: 'ON', lotNumber: '12' },
    portal: { openRequests: 0 },
    ...over,
    alarm: {
      accountNumber: 'AK10051',
      codesVersion: 0,
      codesSource: '',
      callList: [],
      ...alarm,
      setup: { status: 'not_started', reminderCount: 0, notes: '', ...setup },
    },
  };
}

// Dotted-path $set / $inc onto a plain object.
function applyUpdate(obj, update) {
  const walk = (path, fn) => {
    const keys = path.split('.');
    let o = obj;
    for (const k of keys.slice(0, -1)) {
      if (o[k] == null || typeof o[k] !== 'object') o[k] = {};
      o = o[k];
    }
    fn(o, keys[keys.length - 1]);
  };
  for (const [p, v] of Object.entries(update.$set || {})) walk(p, (o, k) => (o[k] = structuredClone(v)));
  for (const [p, v] of Object.entries(update.$inc || {})) walk(p, (o, k) => (o[k] = (Number(o[k]) || 0) + v));
}
const getPath = (obj, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);

function world({ c = contract(), users, requests = [], setting } = {}) {
  const saved = { ...contractSetup._deps };
  contractSetup._resetThrottles();
  const w = {
    c,
    now: NOW,
    setting: setting || { alarm: { setupFeatureStartedAt: FEATURE_AT } },
    users: users || [
      { _id: 'u1', email: 'pat@example.com', name: 'Pat Example', passwordHash: '$2a$12$x' },
      { _id: 'u2', email: 'lee@example.com', name: 'Lee Example', passwordHash: '' },
    ],
    upsertUsers: [],
    requests,
    updates: [],
    events: [],
    emails: [],
    alerts: [],
    replaced: [],
    eventUpdates: [],
    invites: [],
    sheets: [],
    proofs: [],
    upserts: 0,
    flags: null,
    emailResult: () => ({ ok: true }),
  };
  const d = contractSetup._deps;
  d.now = () => w.now;
  d.getSetting = async () => w.setting;
  d.logContractEvent = async (ev) => {
    w.events.push(ev);
    return ev;
  };
  d.AlarmContract = () => ({
    findById: (id) => ({ lean: async () => (String(id) === String(w.c._id) ? structuredClone(w.c) : null) }),
    updateOne: async (filter, update) => {
      w.updates.push({ filter, update });
      for (const [k, v] of Object.entries(filter)) {
        if (k === '_id') continue;
        const cur = getPath(w.c, k);
        if (v && typeof v === 'object' && '$ne' in v && cur === v.$ne) return { matchedCount: 0, modifiedCount: 0 };
        if (v && typeof v === 'object' && '$gt' in v && !(Number(cur) > v.$gt)) return { matchedCount: 0, modifiedCount: 0 };
      }
      applyUpdate(w.c, update);
      return { matchedCount: 1, modifiedCount: 1 };
    },
  });
  d.ContractEvent = () => ({
    find: (q) => ({ sort: () => ({ limit: () => ({ lean: async () => structuredClone(w.requests.filter((e) => e.type === q.type)) }) }) }),
    findOne: (q) => ({ lean: async () => structuredClone(w.requests.find((e) => String(e._id) === String(q._id) && (!q.type || e.type === q.type)) || null) }),
    updateOne: async (filter, update) => {
      w.eventUpdates.push({ filter, update });
      const ev = w.requests.find((e) => String(e._id) === String(filter._id));
      if (!ev || (ev.meta && ev.meta.handledAt)) return { matchedCount: 0, modifiedCount: 0 };
      applyUpdate(ev, update);
      return { matchedCount: 1, modifiedCount: 1 };
    },
  });
  d.PortalUser = () => ({ find: () => ({ lean: async () => structuredClone(w.users) }) });
  d.codes = () => ({
    codesFlags: async () =>
      w.flags || { set: true, version: w.c.alarm.codesVersion, updatedAt: NOW, hasPasscode: true, hasDuressPhrase: true, hasDuressPin: true, pins: [{ name: 'Pat Example', type: 'main' }], unreadable: false },
    replaceCodes: async (c, value, opts) => {
      w.replaced.push({ value, opts });
      w.c.alarm.codesVersion = (Number(w.c.alarm.codesVersion) || 0) + 1;
      w.c.alarm.codesSource = opts.source;
      return { version: w.c.alarm.codesVersion, codeSheetWithdrawn: false };
    },
  });
  d.emails = () => ({
    sendContractEmail: async (a) => {
      w.emails.push(a);
      return w.emailResult(a);
    },
    sendAdminAlert: async (a) => {
      w.alerts.push(a);
      return { ok: true };
    },
  });
  d.portalTokens = () => ({
    upsertPortalUsersForContract: async () => {
      w.upserts += 1;
      return w.upsertUsers;
    },
    inviteUrlFor: async (u, { next }) => {
      w.invites.push({ email: u.email, next });
      return `https://portal.example.test/portal/set-password?next=${encodeURIComponent(next)}#t=invite-token`;
    },
  });
  d.contractDocuments = () => ({
    renderCodeSheet: async (c, o) => {
      w.sheets.push(o);
      return Buffer.from('%PDF-1.4 code sheet');
    },
    renderProofOfMonitoring: async (c, o) => {
      w.proofs.push(o);
      return Buffer.from('%PDF-1.4 proof');
    },
  });
  w.restore = () => {
    Object.assign(contractSetup._deps, saved);
    contractSetup._resetThrottles();
  };
  // What left the module: events, emails (without the contract object) and alerts.
  w.outbound = () =>
    JSON.stringify([w.events.map(({ contract: _c, ...e }) => e), w.emails.map(({ contract: _c, ...e }) => e), w.alerts.map(({ contract: _c, ...e }) => e)]);
  return w;
}

async function inWorld(opts, fn) {
  const w = world(opts);
  try {
    return await fn(w);
  } finally {
    w.restore();
  }
}

async function rejects(p, code, check = () => {}) {
  try {
    await p;
  } catch (err) {
    assert.strictEqual(err.code, code, `${err.code}: ${err.message}`);
    check(err);
    return err;
  }
  throw new Error(`expected ${code}`);
}

group('pure rules');
t('effectiveSetupStatus: the stored status, else not_started after setup went live, legacy before, "" unsigned', () => {
  const setting = { alarm: { setupFeatureStartedAt: FEATURE_AT } };
  assert.strictEqual(X.effectiveSetupStatus(contract({ setup: { status: 'in_progress' } }), setting), 'in_progress');
  assert.strictEqual(X.effectiveSetupStatus(contract({ setup: { status: '' } }), setting), 'not_started');
  assert.strictEqual(X.effectiveSetupStatus(contract({ setup: { status: '' }, signedAt: D('2026-04-01T00:00:00Z') }), setting), 'legacy');
  assert.strictEqual(X.effectiveSetupStatus(contract({ setup: { status: '' } }), { alarm: {} }), 'legacy', 'no start recorded');
  assert.strictEqual(X.effectiveSetupStatus(contract({ setup: { status: '' }, signedAt: null }), setting), '');
});
t('isSetupOpen: current, signed and running, not purged', () => {
  for (const status of ['awaiting_payment', 'active', 'past_due', 'unpaid']) assert.strictEqual(X.isSetupOpen(contract({ status })), true, status);
  for (const status of ['draft', 'sent', 'canceled', 'voided', 'declined']) assert.strictEqual(X.isSetupOpen(contract({ status })), false, status);
  assert.strictEqual(X.isSetupOpen(contract({ isCurrent: false })), false);
  assert.strictEqual(X.isSetupOpen(contract({ setup: { purgedAt: NOW } })), false);
  assert.strictEqual(X.isSetupOpen(null), false);
});
t('pinsRequiredFor: always for lot clients; custom clients only when their panels are programmed', () => {
  assert.strictEqual(X.pinsRequiredFor(contract(), {}), true);
  assert.strictEqual(X.pinsRequiredFor(contract({ clientType: 'custom' }), { alarm: {} }), false);
  assert.strictEqual(X.pinsRequiredFor(contract({ clientType: 'custom' }), { alarm: { programCustomPanels: true } }), true);
});
t('statusAfterSave: homeowner saves start the setup; staff complete saves submit; staff notes change nothing', () => {
  const h = (s, kind = 'contacts') => X.statusAfterSave(s, { by: 'homeowner', complete: true, kind });
  assert.strictEqual(h(''), 'in_progress');
  assert.strictEqual(h('legacy'), 'in_progress');
  assert.strictEqual(h('not_started'), 'in_progress');
  assert.strictEqual(h('in_progress'), 'in_progress');
  assert.strictEqual(h('submitted'), 'submitted');
  assert.strictEqual(h('needs_confirmation'), 'needs_confirmation', 'waits for the homeowner submit');
  assert.strictEqual(X.statusAfterSave('in_progress', { by: 'staff', complete: true, kind: 'codes' }), 'submitted');
  assert.strictEqual(X.statusAfterSave('needs_confirmation', { by: 'staff', complete: true, kind: 'contacts' }), 'submitted');
  assert.strictEqual(X.statusAfterSave('not_started', { by: 'staff', complete: false, kind: 'contacts' }), 'in_progress');
  assert.strictEqual(X.statusAfterSave('not_started', { by: 'staff', complete: true, kind: 'notes' }), 'not_started');
  assert.strictEqual(X.statusAfterSave('submitted', { by: 'staff', complete: true, kind: 'codes' }), 'submitted');
});
t('contactsFor: masked phones and emails show the last digits / first letter only', () => {
  const c = contract({ alarm: { callList: contactsIn() } });
  const open = X.contactsFor(c);
  assert.strictEqual(open[0].phone, '416-555-0100');
  const masked = X.contactsFor(c, { masked: true });
  assert.deepStrictEqual(masked[0], { name: 'Jane Example', relationship: 'Neighbour', phone: '\u2022\u2022\u2022 \u2022\u2022\u2022 0100', email: 'j\u2022\u2022\u2022@\u2026', hasKeys: true });
  assert.strictEqual(masked[1].email, '');
  assert.ok(X.isMaskedStatus('submitted') && X.isMaskedStatus('needs_confirmation') && !X.isMaskedStatus('in_progress'));
});
t('codeSheetOffer: homeowner codes once submitted; generated or staff codes only with codeSheetInPortal', () => {
  const ready = (over = {}, setup = {}) => contract({ alarm: { codesVersion: 2, codesSource: 'homeowner', ...over }, setup: { status: 'submitted', ...setup } });
  assert.deepStrictEqual(X.codeSheetOffer(ready(), {}), { available: true, reason: '' });
  assert.deepStrictEqual(X.codeSheetOffer(ready({}, { status: 'in_progress' }), {}), { available: false, reason: 'not_submitted' });
  assert.deepStrictEqual(X.codeSheetOffer(ready({ codesSource: 'generated' }), { alarm: {} }), { available: false, reason: 'staff_only' });
  assert.deepStrictEqual(X.codeSheetOffer(ready({ codesSource: 'staff' }), { alarm: { codeSheetInPortal: true } }), { available: true, reason: '' });
  assert.deepStrictEqual(X.codeSheetOffer(ready({ codesVersion: 0 }), {}), { available: false, reason: 'no_codes' });
  assert.deepStrictEqual(X.codeSheetOffer(ready({}, { purgedAt: NOW }), {}), { available: false, reason: 'no_codes' });
  assert.deepStrictEqual(X.codeSheetOffer(ready({ accountNumber: ' ' }), {}), { available: false, reason: 'no_account_number' });
  assert.deepStrictEqual(X.codeSheetOffer({ ...ready(), status: 'canceled' }, {}), { available: false, reason: 'not_running' });
});
t('requestRow: the label for every request type, the client text, who handled it', () => {
  const row = X.requestRow({ _id: 'e1', createdAt: NOW, message: 'Please call me', actorName: 'pat@example.com', meta: { requestType: 'service_visit', handledAt: null } });
  assert.deepStrictEqual(row, { id: 'e1', at: NOW, type: 'service_visit', label: 'Service visit', message: 'Please call me', from: 'pat@example.com', handledAt: null, handledBy: '' });
  assert.strictEqual(X.requestRow({ _id: 'e2', meta: { requestType: 'agreement_correction' } }).label, 'Agreement correction');
  assert.strictEqual(X.requestRow({ _id: 'e3', meta: { requestType: 'other', requestLabel: 'Custom' } }).label, 'Custom');
  assert.strictEqual(X.requestRow({ _id: 'e4' }).label, 'Message');
});
t('errorResponse: the portal and setup codes with their fields; everything else through errors.httpErrorFor', () => {
  const { contractError } = require('../contracts/errors');
  const map = contractSetup.LOCAL_ERROR_HTTP;
  assert.deepStrictEqual({ ...map }, { consent_required: 400, wrong_password: 400, password_required: 403, reauth_required: 403, link_not_needed: 409, rate_limited: 429, request_failed: 500 });
  const r = contractSetup.errorResponse(contractError('consent_required', 'Confirm that your contacts agreed to be called', { field: 'consent' }));
  assert.deepStrictEqual(r, { status: 400, body: { error: 'consent_required', message: 'Confirm that your contacts agreed to be called', field: 'consent' } });
  assert.strictEqual(contractSetup.errorResponse(contractError('rate_limited', 'Slow down', { retryAfter: 60 })).body.retryAfter, 60);
  const v = contractSetup.errorResponse(contractError('validation_failed', 'Enter a name', { field: 'contacts.0.name', problems: [{ field: 'contacts.0.name', message: 'Enter a name' }] }));
  assert.strictEqual(v.status, 400);
  assert.deepStrictEqual(v.body.problems, [{ field: 'contacts.0.name', message: 'Enter a name' }]);
  assert.strictEqual(contractSetup.errorResponse(contractError('invalid_state', 'No')).status, 409);
  assert.strictEqual(contractSetup.errorResponse(contractError('not_found', 'No')).status, 404);
});

group('setupView');
t('homeowner: contacts and notes masked after submit until the password window; codes as flags; co-buyer phones not in the PIN rule context', async () => {
  const c = contract({ alarm: { codesVersion: 2, codesSource: 'homeowner', callList: contactsIn() }, setup: { status: 'submitted', notes: 'Dog in the yard', contactsConsentAt: NOW } });
  await inWorld({ c }, async () => {
    const v = await X.setupView(c, { setting: { alarm: { setupFeatureStartedAt: FEATURE_AT } } });
    assert.strictEqual(v.masked, true);
    assert.strictEqual(v.notes, null);
    assert.strictEqual(v.hasNotes, true);
    assert.strictEqual(v.contacts[0].phone, '\u2022\u2022\u2022 \u2022\u2022\u2022 0100');
    assert.strictEqual(v.editableUntil, null);
    assert.strictEqual(v.codes.set, true);
    assert.strictEqual(v.codes.changeNeedsPassword, true);
    assert.ok(!('passcode' in v.codes), 'flags only');
    assert.deepStrictEqual(v.codeSheet, { available: true, reason: '', verbalOption: true });
    assert.ok(!('submittedBy' in v) && !('reminderCount' in v), 'no staff bookkeeping');
    assert.deepStrictEqual(v.ruleContext.exclude, ['0100', '0101', '4821'], 'contacts + street number, not the co-buyers');
    const until = new Date(NOW.getTime() + 10 * 60 * 1000);
    const open = await X.setupView(c, { setting: {}, revealedUntil: until });
    assert.strictEqual(open.masked, false);
    assert.strictEqual(open.notes, 'Dog in the yard');
    assert.strictEqual(open.contacts[0].phone, '416-555-0100');
    assert.deepStrictEqual(open.editableUntil, until);
    const expired = await X.setupView(c, { setting: {}, revealedUntil: new Date(NOW.getTime() - 1) });
    assert.strictEqual(expired.masked, true);
  });
});
t('staff: full values, bookkeeping, the full PIN exclusion set; purged: nothing left', async () => {
  const c = contract({ alarm: { codesVersion: 1, callList: contactsIn(), codesViewedBy: 'staff.two' }, setup: { status: 'submitted', submittedBy: 'pat@example.com', reminderCount: 1, notes: 'Dog in the yard' }, portal: { openRequests: 2 } });
  await inWorld({ c }, async () => {
    const v = await X.setupView(c, { setting: {}, audience: 'staff' });
    assert.strictEqual(v.masked, false);
    assert.strictEqual(v.notes, 'Dog in the yard');
    assert.strictEqual(v.submittedBy, 'pat@example.com');
    assert.strictEqual(v.reminderCount, 1);
    assert.strictEqual(v.openRequests, 2);
    assert.strictEqual(v.codesViewedBy, 'staff.two');
    assert.deepStrictEqual(v.ruleContext.exclude, ['0100', '0101', '0188', '0199', '4821']);
    const purged = contract({ status: 'canceled', alarm: { codesVersion: 1, callList: contactsIn() }, setup: { status: 'submitted', notes: 'Dog in the yard', purgedAt: NOW } });
    const p = await X.setupView(purged, { setting: {}, audience: 'staff' });
    assert.deepStrictEqual([p.purged, p.open, p.contacts, p.contactsCount, p.notes, p.codes.set], [true, false, [], 0, null, false]);
  });
});

group('saves (shared by the portal and staff)');
t('saveContacts (homeowner): consent required, then stored with who and when; status → in_progress; counts in the event, never a value', async () => {
  await inWorld({}, async (w) => {
    await rejects(X.saveContacts(w.c, contactsIn(), { by: 'homeowner', actorName: 'pat@example.com', setting: w.setting }), 'consent_required', (e) => assert.strictEqual(e.field, 'consent'));
    const bad = [{ name: '', phone: '12' }];
    await rejects(X.saveContacts(w.c, bad, { by: 'homeowner', consent: true, setting: w.setting }), 'validation_failed', (e) => {
      assert.strictEqual(e.field, 'contacts.0.name');
      assert.deepStrictEqual(e.problems.map((p) => p.field), ['contacts.0.name', 'contacts.0.phone']);
    });
    assert.strictEqual(w.updates.length, 0, 'nothing written for a refused save');
    const r = await X.saveContacts(w.c, contactsIn(), { by: 'homeowner', actorName: 'pat@example.com', consent: true, setting: w.setting, meta: { ip: '203.0.113.9' } });
    assert.deepStrictEqual(r, { status: 'in_progress', submittedNow: false, replaced: false });
    const set = w.updates[0].update.$set;
    assert.strictEqual(set['alarm.setup.status'], 'in_progress');
    assert.strictEqual(set['alarm.callList'].length, 2);
    assert.deepStrictEqual(set['alarm.setup.contactsConsentAt'], NOW);
    assert.strictEqual(set['alarm.setup.contactsConsentBy'], 'pat@example.com');
    assert.ok(!('alarm.setup.pendingSync' in set));
    assert.deepStrictEqual(w.events.map((e) => [e.type, e.actor]), [['setup_contacts_saved', 'homeowner']]);
    assert.deepStrictEqual(w.events[0].meta, { ip: '203.0.113.9', by: 'homeowner', contacts: 2, previous: 0, consent: true });
    assert.strictEqual(w.emails.length, 0, 'a first save is no security event');
    for (const s of SECRETS) assert.ok(!w.outbound().includes(s), `leaked ${s}`);
  });
});
t('saveContacts: replacing contacts sends one security notice per portal account, at most every 10 minutes', async () => {
  await inWorld({ c: contract({ alarm: { callList: contactsIn() }, setup: { status: 'in_progress' } }) }, async (w) => {
    const r = await X.saveContacts(w.c, contactsIn().slice(0, 1), { by: 'homeowner', actorName: 'pat@example.com', consent: true, setting: w.setting });
    assert.strictEqual(r.replaced, true);
    assert.deepStrictEqual(w.emails.map((e) => [e.kind, e.to, e.data.what]), [
      ['security_notice', 'pat@example.com', 'contacts'],
      ['security_notice', 'lee@example.com', 'contacts'],
    ]);
    assert.deepStrictEqual(w.emails[0].data, { what: 'contacts', at: NOW, recipientName: 'Pat Example' });
    await X.saveContacts(w.c, contactsIn(), { by: 'homeowner', actorName: 'pat@example.com', consent: true, setting: w.setting });
    assert.strictEqual(w.emails.length, 2, 'throttled');
    w.now = new Date(NOW.getTime() + X.NOTICE_THROTTLE_MS + 1);
    await X.saveContacts(w.c, contactsIn(), { by: 'homeowner', actorName: 'pat@example.com', consent: true, setting: w.setting });
    assert.strictEqual(w.emails.length, 4);
    // Staff edits are not the homeowner's security event.
    w.now = new Date(NOW.getTime() + 2 * X.NOTICE_THROTTLE_MS + 2);
    await X.saveContacts(w.c, contactsIn(), { by: 'staff', actorName: 'staff.one', setting: w.setting });
    assert.strictEqual(w.emails.length, 4);
  });
});
t('saveContacts after a submission: pending sync for the monitoring centre and one minimal admin alert', async () => {
  await inWorld({ c: contract({ alarm: { codesVersion: 1, callList: contactsIn() }, setup: { status: 'submitted', submittedAt: D('2026-06-05T10:00:00Z'), contactsConsentAt: NOW } }) }, async (w) => {
    const r = await X.saveContacts(w.c, contactsIn(), { by: 'homeowner', actorName: 'pat@example.com', consent: true, setting: w.setting });
    assert.strictEqual(r.status, 'submitted');
    const set = w.updates[0].update.$set;
    assert.strictEqual(set['alarm.setup.pendingSync'], true);
    assert.ok(!('alarm.setup.submittedAt' in set), 'the original submission time stays');
    assert.deepStrictEqual(w.alerts.map((a) => [a.alertKind, a.minimal]), [['setup_changed', true]]);
    assert.ok(!/Jane|416/.test(w.alerts[0].title));
  });
});
t('saveContacts (staff) completing the setup submits it for the homeowner and emails setup_received (entered by staff)', async () => {
  await inWorld({ c: contract({ alarm: { codesVersion: 1, codesSource: 'staff' } }) }, async (w) => {
    const r = await X.saveContacts(w.c, contactsIn(), { by: 'staff', actorName: 'staff.one', setting: w.setting });
    assert.deepStrictEqual(r, { status: 'submitted', submittedNow: true, replaced: false });
    const set = w.updates[0].update.$set;
    assert.strictEqual(set['alarm.setup.status'], 'submitted');
    assert.strictEqual(set['alarm.setup.submittedBy'], 'staff:staff.one');
    assert.strictEqual(set['alarm.setup.pendingSync'], true);
    assert.ok(!('alarm.setup.contactsConsentAt' in set), 'staff did not record consent');
    assert.deepStrictEqual(w.events.map((e) => [e.type, e.actor, e.meta.by]), [
      ['setup_contacts_saved', 'user', 'staff'],
      ['setup_submitted', 'user', 'staff'],
    ]);
    assert.deepStrictEqual(w.emails.map((e) => [e.kind, e.to, e.data.variant, e.data.enteredByStaff]), [['setup_received', undefined, 'entered_by_staff', true]]);
  });
});
t('saveCodes: validated with the household rules, written by codes.replaceCodes with the source; staff completing submits; homeowner replacing codes gets a security notice', async () => {
  await inWorld({ c: contract({ alarm: { callList: contactsIn() }, setup: { status: 'in_progress' } }) }, async (w) => {
    await rejects(X.saveCodes(w.c, { ...codesIn(), passcode: 'Pat Example' }, { by: 'homeowner', setting: w.setting }), 'validation_failed', (e) => assert.strictEqual(e.field, 'passcode'));
    await rejects(X.saveCodes(w.c, { ...codesIn(), duressPin: '0100' }, { by: 'homeowner', setting: w.setting }), 'validation_failed', (e) => assert.strictEqual(e.field, 'duressPin'));
    const first = await X.saveCodes(w.c, codesIn(), { by: 'homeowner', actorName: 'pat@example.com', setting: w.setting });
    assert.deepStrictEqual(first, { status: 'in_progress', version: 1, submittedNow: false, replaced: false });
    assert.strictEqual(w.replaced[0].opts.source, 'homeowner');
    assert.strictEqual(w.replaced[0].opts.actor, 'homeowner');
    assert.strictEqual(w.replaced[0].opts.pinsRequired, true);
    assert.strictEqual(w.emails.length, 0);
    const again = await X.saveCodes(structuredClone(w.c), codesIn(), { by: 'homeowner', actorName: 'pat@example.com', setting: w.setting });
    assert.strictEqual(again.replaced, true);
    assert.deepStrictEqual(w.emails.map((e) => [e.kind, e.data.what]), [
      ['security_notice', 'codes'],
      ['security_notice', 'codes'],
    ]);
    const staff = await X.saveCodes(structuredClone(w.c), codesIn(), { by: 'staff', actorName: 'staff.one', setting: w.setting });
    assert.deepStrictEqual([staff.status, staff.submittedNow], ['submitted', true]);
    assert.strictEqual(w.replaced[2].opts.source, 'staff');
    assert.ok(w.events.some((e) => e.type === 'setup_submitted'));
    for (const s of SECRETS) assert.ok(!w.outbound().includes(s), `leaked ${s}`);
  });
});
t('saveCodes: a monitoring-only custom client gives no PINs (unless its panels are programmed)', async () => {
  const custom = contract({ clientType: 'custom', lot: null, alarm: { callList: contactsIn() } });
  await inWorld({ c: custom }, async (w) => {
    const r = await X.saveCodes(w.c, { passcode: 'blue harbour', duressPhrase: 'red canyon' }, { by: 'homeowner', setting: w.setting });
    assert.strictEqual(r.version, 1);
    assert.strictEqual(w.replaced[0].opts.pinsRequired, false);
    await rejects(X.saveCodes(w.c, codesIn(), { by: 'homeowner', setting: w.setting }), 'validation_failed', (e) => assert.ok(['pins', 'duressPin'].includes(e.field)));
    w.setting = { alarm: { setupFeatureStartedAt: FEATURE_AT, programCustomPanels: true } };
    await rejects(X.saveCodes(w.c, { passcode: 'blue harbour', duressPhrase: 'red canyon' }, { by: 'homeowner', setting: w.setting }), 'validation_failed', (e) => assert.strictEqual(e.field, 'pins'));
  });
});
t('saveNotes: text only, staff notes never move the status, homeowner notes start the setup', async () => {
  await inWorld({}, async (w) => {
    await rejects(X.saveNotes(w.c, { evil: true }, { by: 'homeowner', setting: w.setting }), 'validation_failed', (e) => assert.strictEqual(e.field, 'notes'));
    await rejects(X.saveNotes(w.c, 'x'.repeat(setupRules.NOTES_MAX + 1), { by: 'homeowner', setting: w.setting }), 'validation_failed');
    assert.deepStrictEqual(await X.saveNotes(w.c, 'Dog in the yard', { by: 'staff', actorName: 'staff.one', setting: w.setting }), { status: 'not_started' });
    assert.ok(!('alarm.setup.status' in w.updates[0].update.$set));
    assert.deepStrictEqual(await X.saveNotes(w.c, '  gate 4410 \r\n', { by: 'homeowner', setting: w.setting }), { status: 'in_progress' });
    assert.strictEqual(w.updates[1].update.$set['alarm.setup.notes'], 'gate 4410');
    assert.deepStrictEqual(w.events.map((e) => e.meta.length), [15, 9]);
    for (const s of SECRETS) assert.ok(!w.outbound().includes(s), `leaked ${s}`);
  });
});
t('every save refuses a closed setup (ended, replaced, purged)', async () => {
  for (const c of [contract({ status: 'canceled' }), contract({ isCurrent: false }), contract({ setup: { purgedAt: NOW } }), contract({ status: 'sent' })]) {
    await inWorld({ c }, async (w) => {
      const msg = 'Contacts and codes can only be changed while the agreement is signed and running';
      await rejects(X.saveContacts(w.c, contactsIn(), { by: 'staff', setting: w.setting }), 'invalid_state', (e) => assert.strictEqual(e.message, msg));
      await rejects(X.saveCodes(w.c, codesIn(), { by: 'staff', setting: w.setting }), 'invalid_state');
      await rejects(X.saveNotes(w.c, 'x', { by: 'staff', setting: w.setting }), 'invalid_state');
      await rejects(X.submitSetup(w.c, { setting: w.setting }), 'invalid_state');
      assert.strictEqual(w.updates.length + w.replaced.length, 0);
    });
  }
});

group('submitSetup (the homeowner)');
t('needs a contact and codes; consent once; then submitted, pending sync, setup_received and one minimal alert', async () => {
  await inWorld({}, async (w) => {
    await rejects(X.submitSetup(w.c, { actorName: 'pat@example.com', setting: w.setting }), 'validation_failed', (e) => {
      assert.deepStrictEqual(e.problems, [
        { field: 'contacts', message: 'Add at least one emergency contact' },
        { field: 'codes', message: 'Choose your disarm phrase and duress word first' },
      ]);
    });
    w.c.alarm.callList = contactsIn();
    w.c.alarm.codesVersion = 1;
    await rejects(X.submitSetup(structuredClone(w.c), { actorName: 'pat@example.com', setting: w.setting }), 'consent_required');
    const r = await X.submitSetup(structuredClone(w.c), { actorName: 'pat@example.com', consent: true, setting: w.setting });
    assert.deepStrictEqual(r, { status: 'submitted', confirmed: false, alreadySubmitted: false, submittedAt: NOW });
    const u = w.updates[0];
    assert.deepStrictEqual(u.filter, { _id: ID, 'alarm.setup.status': { $ne: 'submitted' } }, 'a double click cannot submit twice');
    assert.deepStrictEqual(u.update.$set, {
      'alarm.setup.status': 'submitted',
      'alarm.setup.submittedAt': NOW,
      'alarm.setup.submittedBy': 'pat@example.com',
      'alarm.setup.pendingSync': true,
      'alarm.setup.contactsConsentAt': NOW,
      'alarm.setup.contactsConsentBy': 'pat@example.com',
    });
    assert.deepStrictEqual(w.events.map((e) => e.type), ['setup_submitted']);
    assert.deepStrictEqual(w.emails.map((e) => [e.kind, e.to, e.data]), [['setup_received', undefined, { submittedAt: NOW, confirmed: false }]]);
    assert.deepStrictEqual(w.alerts.map((a) => [a.alertKind, a.minimal]), [['setup_submitted', true]]);
    // Again: nothing happens.
    const again = await X.submitSetup(structuredClone(w.c), { actorName: 'pat@example.com', setting: w.setting });
    assert.strictEqual(again.alreadySubmitted, true);
    assert.strictEqual(w.events.length, 1);
    for (const s of SECRETS) assert.ok(!w.outbound().includes(s), `leaked ${s}`);
  });
});
t('from needs_confirmation (a restart that kept the setup) the submit confirms; a lost race reads as already submitted', async () => {
  await inWorld({ c: contract({ alarm: { codesVersion: 1, callList: contactsIn() }, setup: { status: 'needs_confirmation', contactsConsentAt: NOW } }) }, async (w) => {
    const stale = structuredClone(w.c);
    const r = await X.submitSetup(stale, { actorName: 'pat@example.com', setting: w.setting });
    assert.deepStrictEqual([r.confirmed, r.alreadySubmitted], [true, false]);
    assert.deepStrictEqual(w.events.map((e) => e.type), ['setup_confirmed']);
    assert.ok(!('alarm.setup.contactsConsentAt' in w.updates[0].update.$set), 'consent already on file');
    // A second tab that read the old state loses the compare-and-set.
    const lost = await X.submitSetup(stale, { actorName: 'pat@example.com', setting: w.setting });
    assert.strictEqual(lost.alreadySubmitted, true);
    assert.strictEqual(w.events.length, 1);
  });
});

group('sendSetupReminders');
t('one personal email per portal account; an account without a password gets a set-password link that continues to the setup page', async () => {
  await inWorld({}, async (w) => {
    const r = await X.sendSetupReminders(w.c, { reminderNumber: 2, actor: 'reminder_worker' });
    assert.deepStrictEqual(r, { sent: 2, results: [{ email: 'pat@example.com', ok: true }, { email: 'lee@example.com', ok: true }] });
    assert.deepStrictEqual(w.emails.map((e) => [e.kind, e.to, e.force, e.actor]), [
      ['setup_reminder', 'pat@example.com', false, 'reminder_worker'],
      ['setup_reminder', 'lee@example.com', false, 'reminder_worker'],
    ]);
    assert.deepStrictEqual(w.emails[0].data, { reminderNumber: 2, hasPassword: true, recipientName: 'Pat Example' });
    assert.strictEqual(w.emails[1].data.hasPassword, false);
    assert.ok(w.emails[1].data.actionUrl.includes('#t=invite-token'));
    assert.deepStrictEqual(w.invites, [{ email: 'lee@example.com', next: `/setup?contract=${ID}` }]);
  });
});
t('no accounts yet: they are created first; skips and failures are reported per account', async () => {
  await inWorld({ users: [] }, async (w) => {
    w.upsertUsers = [{ _id: 'u3', email: 'pat@example.com', name: 'Pat Example', passwordHash: '' }, { _id: 'u4', email: 'off@example.com', disabled: true }];
    w.emailResult = () => ({ ok: false, skipped: 'disabled' });
    const r = await X.sendSetupReminders(w.c, {});
    assert.strictEqual(w.upserts, 1);
    assert.deepStrictEqual(r, { sent: 0, results: [{ email: 'pat@example.com', ok: false, error: 'disabled', skipped: 'disabled' }] }, 'disabled accounts left out; the skip reason kept');
    w.emailResult = () => ({ ok: false, error: 'provider down' });
    const f = await X.sendSetupReminders(w.c, {});
    assert.deepStrictEqual(f.results, [{ email: 'pat@example.com', ok: false, error: 'provider down' }]);
  });
});

group('staff routes (HTTP, no DB)');
let server;
let base;
async function startServer() {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = { username: 'staff.one' };
    next();
  });
  app.use('/api/contracts', contractSetup);
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api/contracts`;
}
async function call(method, path, body, headers = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', 'user-agent': 'setup-test-agent', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const type = res.headers.get('content-type') || '';
  const out = { status: res.status, headers: res.headers };
  if (type.includes('json')) out.json = await res.json();
  else out.buffer = Buffer.from(await res.arrayBuffer());
  return out;
}
t('start test server', startServer);
t('GET /:id/setup: the staff view, audited (contacts_viewed with IP and browser) at most every 15 minutes per staff user', async () => {
  await inWorld({ c: contract({ alarm: { codesVersion: 1, callList: contactsIn() }, setup: { status: 'submitted' } }) }, async (w) => {
    const r = await call('GET', `/${ID}/setup`);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.contacts[0].phone, '416-555-0100');
    assert.strictEqual(r.json.masked, false);
    assert.deepStrictEqual(w.events.map((e) => [e.type, e.actor, e.actorName, e.meta.via, e.meta.contacts, e.meta.userAgent]), [['contacts_viewed', 'user', 'staff.one', 'staff', 2, 'setup-test-agent']]);
    assert.ok(w.events[0].meta.ip);
    await call('GET', `/${ID}/setup`);
    assert.strictEqual(w.events.length, 1, 'throttled');
    w.now = new Date(NOW.getTime() + 15 * 60 * 1000 + 1);
    await call('GET', `/${ID}/setup`);
    assert.strictEqual(w.events.length, 2);
    assert.strictEqual((await call('GET', '/zzz/setup')).status, 404);
    assert.strictEqual((await call('GET', '/64b0000000000000000000ff/setup')).status, 404);
  });
});
t('PUT contacts / codes / notes: 400 with every problem, 409 once the agreement ended, the fresh view on success', async () => {
  await inWorld({}, async (w) => {
    const bad = await call('PUT', `/${ID}/setup/contacts`, { contacts: [{ name: '', phone: '1' }] });
    assert.strictEqual(bad.status, 400);
    assert.strictEqual(bad.json.error, 'validation_failed');
    assert.strictEqual(bad.json.field, 'contacts.0.name');
    assert.strictEqual(bad.json.problems.length, 2);
    const ok = await call('PUT', `/${ID}/setup/contacts`, { contacts: contactsIn(), consent: true });
    assert.strictEqual(ok.status, 200);
    assert.deepStrictEqual([ok.json.ok, ok.json.submitted, ok.json.status, ok.json.contactsCount], [true, false, 'in_progress', 2]);
    assert.strictEqual(ok.json.consent.by, 'staff:staff.one');
    const codes = await call('PUT', `/${ID}/setup/codes`, { codes: codesIn() });
    assert.strictEqual(codes.status, 200);
    assert.deepStrictEqual([codes.json.version, codes.json.submitted, codes.json.status, codes.json.pendingSync], [1, true, 'submitted', true]);
    const notes = await call('PUT', `/${ID}/setup/notes`, { notes: 'Dog in the yard' });
    assert.deepStrictEqual([notes.status, notes.json.notes], [200, 'Dog in the yard']);
    w.c.status = 'canceled';
    for (const [p, body] of [
      ['contacts', { contacts: contactsIn() }],
      ['codes', { codes: codesIn() }],
      ['notes', { notes: 'x' }],
    ]) {
      const closed = await call('PUT', `/${ID}/setup/${p}`, body);
      assert.strictEqual(closed.status, 409, p);
      assert.strictEqual(closed.json.error, 'invalid_state');
    }
  });
});
t('POST mark-synced clears the pending flag and logs who; refused once purged', async () => {
  await inWorld({ c: contract({ alarm: { codesVersion: 1, callList: contactsIn() }, setup: { status: 'submitted', pendingSync: true } }) }, async (w) => {
    const r = await call('POST', `/${ID}/setup/mark-synced`);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual([r.json.pendingSync, r.json.syncedBy], [false, 'staff.one']);
    assert.deepStrictEqual(w.events.map((e) => [e.type, e.meta.wasPending]), [['setup_synced', true]]);
    w.c.alarm.setup.purgedAt = NOW;
    assert.strictEqual((await call('POST', `/${ID}/setup/mark-synced`)).status, 409);
  });
});
t('POST remind: sends now (ignoring the Settings switch), records the time; refused once submitted or closed', async () => {
  await inWorld({ c: contract({ setup: { status: 'in_progress', reminderCount: 1 } }) }, async (w) => {
    const r = await call('POST', `/${ID}/setup/remind`);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual([r.json.ok, r.json.sent], [true, 2]);
    assert.deepStrictEqual(w.emails.map((e) => [e.kind, e.force, e.actor, e.actorName, e.data.reminderNumber]), [
      ['setup_reminder', true, 'user', 'staff.one', 2],
      ['setup_reminder', true, 'user', 'staff.one', 2],
    ]);
    assert.deepStrictEqual(w.updates.at(-1).update, { $set: { 'alarm.setup.lastReminderAt': NOW } });
    assert.strictEqual(w.c.alarm.setup.reminderCount, 1, 'the automatic counter is the worker’s');
    w.c.alarm.setup.status = 'submitted';
    assert.strictEqual((await call('POST', `/${ID}/setup/remind`)).status, 409);
    w.c.alarm.setup.status = 'in_progress';
    w.c.status = 'canceled';
    assert.strictEqual((await call('POST', `/${ID}/setup/remind`)).status, 409);
  });
});
t('POST remind: when nobody got it, a reason code the page words (R4-05); never a .env name', async () => {
  const cases = [
    [() => ({ ok: false, skipped: 'resend_not_configured' }), 'resend_not_configured'],
    [() => ({ ok: false, error: 'Resend answered 500' }), 'provider_error'],
    [() => ({ ok: false, skipped: 'disabled' }), 'disabled'],
    [() => ({ ok: true }), ''],
  ];
  for (const [emailResult, reason] of cases) {
    await inWorld({ c: contract({ setup: { status: 'in_progress' } }) }, async (w) => {
      w.emailResult = emailResult;
      const r = await call('POST', `/${ID}/setup/remind`);
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.json.reason, reason, String(reason));
      assert.ok(!/RESEND_|API_KEY|\.env/.test(JSON.stringify(r.json)), JSON.stringify(r.json));
    });
  }
  // No portal account with an email address: nobody to remind.
  await inWorld({ c: contract({ setup: { status: 'in_progress' } }), users: [{ _id: 'u3', email: '', name: 'Pat Example' }] }, async () => {
    const r = await call('POST', `/${ID}/setup/remind`);
    assert.deepStrictEqual([r.status, r.json.ok, r.json.sent, r.json.reason], [200, false, 0, 'no_recipient']);
  });
});
t('GET /:id/setup: codes Start again copied say when they were copied and when the client set them (R4-14); a new version drops that', async () => {
  const made = D('2026-11-20T15:00:00Z');
  const setOn = D('2026-08-02T15:00:00Z');
  const copied = () =>
    contract({ regeneratedFrom: '64b0000000000000000000aa', createdAt: made, alarm: { codesVersion: 1, codesGeneratedAt: D('2026-08-01T15:00:00Z') }, setup: { status: 'needs_confirmation', codesUpdatedAt: setOn } });
  await inWorld({ c: copied() }, async () => {
    const r = await call('GET', `/${ID}/setup`);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual([r.json.codes.copiedAt, r.json.codes.setAt], [made.toISOString(), setOn.toISOString()]);
  });
  const c = copied();
  assert.deepStrictEqual(X.codesCopy(c), { copiedAt: made, setAt: setOn });
  c.alarm.setup.codesUpdatedAt = null;
  assert.deepStrictEqual(X.codesCopy(c), { copiedAt: made, setAt: D('2026-08-01T15:00:00Z') }, 'set on the old agreement: its draw date');
  assert.strictEqual(X.codesCopy({ ...c, alarm: { ...c.alarm, codesVersion: 2 } }), null, 'saved since');
  assert.strictEqual(X.codesCopy({ ...c, alarm: { ...c.alarm, codesGeneratedAt: D('2026-11-21T15:00:00Z') } }), null, 'drawn on this agreement');
  assert.strictEqual(X.codesCopy({ ...c, regeneratedFrom: null }), null, 'not a restart');
  await inWorld({ c: contract({ alarm: { codesVersion: 1 } }) }, async () => {
    const r = await call('GET', `/${ID}/setup`);
    assert.ok(!('copiedAt' in r.json.codes));
  });
});
t('GET code-sheet.pdf: rendered on demand (never stored), logged with ?verbal=0; refused once purged', async () => {
  await inWorld({ c: contract({ alarm: { codesVersion: 1 } }) }, async (w) => {
    const r = await call('GET', `/${ID}/setup/code-sheet.pdf?verbal=0`);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.headers.get('content-type'), 'application/pdf');
    assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');
    assert.match(r.headers.get('content-disposition'), /^inline; filename="GA-2026-00051-code-sheet\.pdf"$/);
    assert.ok(r.buffer.toString().startsWith('%PDF'));
    assert.deepStrictEqual(w.sheets.map(({ meta: _m, ...o }) => o), [{ actor: 'user', actorName: 'staff.one', verbal: false, log: false }]);
    // W1: the render gets where the request came from, for its codes_viewed.
    assert.deepStrictEqual([w.sheets[0].meta.userAgent, Boolean(w.sheets[0].meta.ip)], ['setup-test-agent', true]);
    assert.deepStrictEqual(w.events.map((e) => [e.type, e.meta.kind, e.meta.stored, e.meta.via, e.meta.verbal]), [['document_generated', 'code_sheet', false, 'staff', false]]);
    await call('GET', `/${ID}/setup/code-sheet.pdf`);
    assert.strictEqual(w.sheets[1].verbal, true);
    assert.ok(!('verbal' in w.events[1].meta));
    w.c.alarm.setup.purgedAt = NOW;
    assert.strictEqual((await call('GET', `/${ID}/setup/code-sheet.pdf`)).status, 409);
  });
});
t('GET proof-of-monitoring.pdf', async () => {
  await inWorld({}, async (w) => {
    const r = await call('GET', `/${ID}/proof-of-monitoring.pdf`);
    assert.strictEqual(r.status, 200);
    assert.match(r.headers.get('content-disposition'), /GA-2026-00051-proof-of-monitoring\.pdf/);
    assert.deepStrictEqual(w.proofs.map(({ meta: _m, ...o }) => o), [{ actor: 'user', actorName: 'staff.one' }]);
    assert.deepStrictEqual([w.proofs[0].meta.userAgent, Boolean(w.proofs[0].meta.ip)], ['setup-test-agent', true], 'W1: the letter is logged with the IP and browser');
  });
});
t('requests: listed newest first with labels; marking one handled is idempotent and counts down once', async () => {
  const E1 = '64b0000000000000000000e1';
  const E2 = '64b0000000000000000000e2';
  const requests = [
    { _id: E1, contract: ID, type: 'portal_request', createdAt: D('2026-06-09T10:00:00Z'), actorName: 'pat@example.com', message: 'Can someone test my system?', meta: { requestType: 'system_test', handledAt: null, handledBy: '' } },
    { _id: E2, contract: ID, type: 'portal_request', createdAt: D('2026-06-08T10:00:00Z'), actorName: 'lee@example.com', message: 'The address is wrong', meta: { requestType: 'agreement_correction', via: 'sign' } },
  ];
  await inWorld({ c: contract({ portal: { openRequests: 2 } }), requests }, async (w) => {
    const list = await call('GET', `/${ID}/requests`);
    assert.strictEqual(list.status, 200);
    assert.strictEqual(list.json.open, 2);
    assert.deepStrictEqual(list.json.requests.map((r) => [r.id, r.label, r.from]), [
      [E1, 'Put my system on test', 'pat@example.com'],
      [E2, 'Agreement correction', 'lee@example.com'],
    ]);
    const h1 = await call('POST', `/${ID}/requests/${E2}/handled`);
    assert.strictEqual(h1.status, 200);
    assert.deepStrictEqual([h1.json.ok, h1.json.alreadyHandled, h1.json.request.handledBy], [true, false, 'staff.one']);
    assert.deepStrictEqual(w.eventUpdates[0].filter, { _id: E2, contract: ID, type: 'portal_request', 'meta.handledAt': null });
    assert.strictEqual(w.c.portal.openRequests, 1);
    assert.deepStrictEqual(w.events.map((e) => [e.type, e.meta.requestId, e.meta.requestType]), [['portal_request_handled', E2, 'agreement_correction']]);
    const h2 = await call('POST', `/${ID}/requests/${E2}/handled`);
    assert.deepStrictEqual([h2.status, h2.json.alreadyHandled], [200, true]);
    assert.strictEqual(w.c.portal.openRequests, 1, 'not counted down twice');
    assert.strictEqual(w.events.length, 1);
    assert.strictEqual((await call('POST', `/${ID}/requests/zzz/handled`)).status, 404);
    assert.strictEqual((await call('POST', `/${ID}/requests/64b0000000000000000000e9/handled`)).status, 404);
    // The counter never goes below zero.
    w.c.portal.openRequests = 0;
    const h3 = await call('POST', `/${ID}/requests/${E1}/handled`);
    assert.strictEqual(h3.json.alreadyHandled, false);
    assert.strictEqual(w.c.portal.openRequests, 0);
  });
});
t('R2-06: a link on another site never opens the setup view or a code sheet (403, nothing logged or rendered); same-origin, same-site and typed addresses pass', async () => {
  await inWorld({ c: contract({ alarm: { codesVersion: 1, callList: contactsIn() }, setup: { status: 'submitted' } }) }, async (w) => {
    for (const path of [`/${ID}/setup`, `/${ID}/setup/code-sheet.pdf`]) {
      const r = await call('GET', path, undefined, { 'sec-fetch-site': 'cross-site' });
      assert.deepStrictEqual([r.status, r.json.error], [403, 'forbidden'], path);
      assert.ok(!/!/.test(r.json.message));
    }
    assert.deepStrictEqual([w.events.length, w.sheets.length], [0, 0], 'nothing logged, nothing rendered');
    for (const site of ['same-origin', 'same-site', 'none']) {
      contractSetup._resetThrottles();
      assert.strictEqual((await call('GET', `/${ID}/setup`, undefined, { 'sec-fetch-site': site })).status, 200, site);
    }
    assert.strictEqual((await call('GET', `/${ID}/setup/code-sheet.pdf`, undefined, { 'sec-fetch-site': 'same-origin' })).status, 200);
  });
});

t('R2-04: staff code sheets and reveals share 30 an hour per user (then 429, nothing rendered); reaching the codes of a 6th agreement within the hour alerts the admins once', async () => {
  await inWorld({ c: contract({ alarm: { codesVersion: 1 } }) }, async (w) => {
    for (let i = 0; i < X.STAFF_REVEAL_MAX; i += 1) assert.strictEqual((await call('GET', `/${ID}/setup/code-sheet.pdf`)).status, 200, `sheet ${i + 1}`);
    const over = await call('GET', `/${ID}/setup/code-sheet.pdf`);
    assert.deepStrictEqual([over.status, over.json.error], [429, 'rate_limited']);
    assert.ok(over.json.retryAfter > 0 && over.json.retryAfter <= 3600, String(over.json.retryAfter));
    assert.strictEqual(over.headers.get('retry-after'), String(Math.ceil(over.json.retryAfter)), 'A7: the Retry-After header in seconds');
    assert.ok(!/!/.test(over.json.message));
    assert.strictEqual(w.sheets.length, X.STAFF_REVEAL_MAX, 'nothing rendered past the budget');
    // An hour later the budget is back; one agreement never alerts.
    w.now = new Date(NOW.getTime() + 60 * 60 * 1000 + 1);
    assert.strictEqual((await call('GET', `/${ID}/setup/code-sheet.pdf`)).status, 200);
    assert.strictEqual(w.alerts.length, 0);
    // Seven different agreements within the hour: one minimal alert, on the 6th.
    const req = { user: { id: 'u-7', username: 'staff.two' }, ip: '203.0.113.9', get: () => 'agent' };
    for (let i = 1; i <= 7; i += 1) {
      await X.guardStaffReveal(req, { ...contract(), _id: `64b0000000000000000001${String(i).padStart(2, '0')}` });
      assert.strictEqual(w.alerts.length, i >= 6 ? 1 : 0, `after agreement ${i}`);
    }
    assert.deepStrictEqual([w.alerts[0].alertKind, w.alerts[0].minimal], ['staff_code_reveals', true]);
    assert.strictEqual(w.alerts[0].title, 'staff.two opened the alarm codes of 6 agreements in the last hour');
    // Budgets are per user.
    assert.strictEqual(X.takeStaffReveal('someone-else', ID, w.now).ok, true);
  });
});

t('R2-03 / R2-04 / R2-06 on the contract routes: the page shows contacts masked (full only where it edits them, audited), never the notes; the reveal is budgeted and logged with IP and browser', async () => {
  const contractsRouter = require('../../routes/contracts');
  const d = contractsRouter._deps;
  const saved = { ...d };
  const phone = '416-555-0100';
  const notes = 'Dog in the yard, gate 4410';
  const raw = (status) => contract({ status, alarm: { codesVersion: 1, callList: contactsIn() }, setup: { status: status === 'active' ? 'submitted' : '', notes } });
  // Pure: masked for a running agreement, whole for a draft or sent one, notes never.
  for (const status of ['active', 'awaiting_payment', 'canceled']) {
    const v = contractsRouter.staffAlarmView(raw(status));
    assert.deepStrictEqual(v.alarm.callList[0], { name: 'Jane Example', relationship: 'Neighbour', phone: setupRules.maskPhone(phone), email: setupRules.maskEmail('jane@example.com'), hasKeys: true, masked: true });
    assert.ok(!JSON.stringify(v).includes(phone) && !JSON.stringify(v).includes('jane@example.com') && !JSON.stringify(v).includes('Dog in the yard'), status);
    assert.strictEqual(contractsRouter.contactsShownInFull(v), false);
  }
  const draftView = contractsRouter.staffAlarmView(raw('draft'));
  assert.strictEqual(draftView.alarm.callList[0].phone, phone);
  assert.ok(!('notes' in draftView.alarm.setup));
  assert.strictEqual(draftView.alarm.setup.hasNotes, true);
  assert.match(draftView.alarm.setup.notesMark, /^[0-9a-f]{16}$/);
  assert.notStrictEqual(contractsRouter.staffAlarmView(contract({ setup: { notes: 'Cat inside' } })).alarm.setup.notesMark, draftView.alarm.setup.notesMark);
  assert.strictEqual(contractsRouter.contactsShownInFull(draftView), true);
  assert.strictEqual(contractsRouter.contactsShownInFull(contractsRouter.staffAlarmView(contract({ status: 'sent' }))), false, 'no contacts, nothing to audit');

  await inWorld({ c: raw('draft') }, async (w) => {
    const revealed = [];
    let srv = null;
    try {
      Object.assign(d, {
        AlarmContract: () => ({ findById: () => ({ lean: async () => structuredClone(w.c) }) }),
        detail: async () => ({ contract: contractsRouter.staffAlarmView(structuredClone(w.c)) }),
        codes: () => ({
          revealCodes: async (id, o) => {
            revealed.push(o);
            return { ...codesIn(), version: 3, generatedAt: NOW };
          },
          auditCodesViewed: async (id, o) => w.events.push({ type: 'codes_viewed', actorName: o.actorName, meta: { version: o.version, via: o.via, ...o.meta } }),
        }),
      });
      const app = express();
      app.use(express.json());
      app.use((req, res, next) => {
        req.user = { id: 'u-1', username: 'staff.one' };
        next();
      });
      app.use('/api/contracts', contractSetup, contractsRouter);
      srv = http.createServer(app);
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const url = (p) => `http://127.0.0.1:${srv.address().port}/api/contracts${p}`;
      const get = (p, headers = {}) => fetch(url(p), { headers: { 'user-agent': 'setup-test-agent', ...headers } });

      // A draft: the full list (the page edits it), audited once per 15 minutes.
      let r = await get(`/${ID}`);
      let body = await r.json();
      assert.strictEqual(r.status, 200);
      assert.strictEqual(body.contract.alarm.callList[0].phone, phone);
      assert.ok(!JSON.stringify(body).includes('Dog in the yard'));
      assert.deepStrictEqual(w.events.map((e) => [e.type, e.actorName, e.meta.via, e.meta.contacts, e.meta.userAgent]), [['contacts_viewed', 'staff.one', 'staff', 2, 'setup-test-agent']]);
      await get(`/${ID}`);
      assert.strictEqual(w.events.length, 1, 'throttled with the setup view');
      // A link on another site: 403, nothing logged.
      r = await get(`/${ID}`, { 'sec-fetch-site': 'cross-site' });
      assert.strictEqual(r.status, 403);
      r = await get(`/${ID}/documents/code-sheet.pdf`, { 'sec-fetch-site': 'cross-site' });
      assert.strictEqual(r.status, 403);
      assert.strictEqual(w.events.length, 1);
      // A running agreement: masked, no audit needed.
      w.c = raw('active');
      contractSetup._resetThrottles();
      body = await (await get(`/${ID}`)).json();
      assert.ok(!JSON.stringify(body).includes(phone) && !JSON.stringify(body).includes('jane@example.com'));
      assert.strictEqual(w.events.length, 1);

      // The reveal: audited with IP and browser, from the shared hourly budget.
      const post = () => fetch(url(`/${ID}/alarm/codes/reveal`), { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'setup-test-agent' }, body: '{}' });
      r = await post();
      body = await r.json();
      assert.strictEqual(r.status, 200, JSON.stringify(body));
      assert.strictEqual(body.codes.passcode, 'blue harbour');
      assert.strictEqual(revealed[0].audit, false, 'audited by the route, with where from');
      const ev = w.events.find((e) => e.type === 'codes_viewed');
      assert.deepStrictEqual([ev.meta.via, ev.meta.version, ev.meta.userAgent, Boolean(ev.meta.ip)], ['reveal', 3, 'setup-test-agent', true]);
      for (let i = 1; i < X.STAFF_REVEAL_MAX; i += 1) assert.strictEqual((await post()).status, 200);
      r = await post();
      assert.strictEqual(r.status, 429);
      const wait = (await r.json()).retryAfter;
      assert.ok(wait > 0 && r.headers.get('retry-after') === String(Math.ceil(wait)), `A7: Retry-After ${r.headers.get('retry-after')} for ${wait}`);
      assert.strictEqual(revealed.length, X.STAFF_REVEAL_MAX, 'nothing decrypted past the budget');
    } finally {
      Object.assign(d, saved);
      if (srv) await new Promise((r) => srv.close(r));
    }
  });
});

// A code sheet an older version stored (GET /:id/documents/code_sheet, or by
// its document id): opened like the other two code sheets.
t('a stored code sheet from an older version: never from another site (403), one from the hourly reveal budget (then 429, nothing audited or sent); other documents still open', async () => {
  const contractsRouter = require('../../routes/contracts');
  const ContractDocument = require('../../models/ContractDocument');
  const codesLib = require('../contracts/codes');
  const d = contractsRouter._deps;
  const saved = { deps: { ...d }, findOne: ContractDocument.findOne, audit: codesLib.auditCodesViewed };
  const SHEET_ID = '64b0000000000000000000e1';
  const rows = {
    code_sheet: { _id: SHEET_ID, kind: 'code_sheet', contentType: 'application/pdf', data: Buffer.from('%PDF-sheet'), encrypted: false, createdAt: D('2026-06-10T15:00:00Z') },
    agreement_signed: { _id: '64b0000000000000000000e2', kind: 'agreement_signed', contentType: 'application/pdf', data: Buffer.from('%PDF-signed'), encrypted: false, createdAt: D('2026-06-01T15:00:00Z') },
  };
  await inWorld({ c: contract({ alarm: { codesVersion: 1, codesGeneratedAt: D('2026-06-01T15:00:00Z') } }) }, async (w) => {
    let srv = null;
    try {
      const audits = [];
      d.AlarmContract = () => ({ findById: () => ({ lean: async () => structuredClone(w.c) }) });
      ContractDocument.findOne = (f) => {
        const row = f._id ? Object.values(rows).find((r) => r._id === String(f._id)) : rows[f.kind];
        const q = { sort: () => q, lean: async () => (row ? { ...row } : null) };
        return q;
      };
      codesLib.auditCodesViewed = async (id, o) => audits.push({ via: o.via, actorName: o.actorName });
      const app = express();
      app.use((req, res, next) => {
        req.user = { id: 'u-9', username: 'staff.nine' };
        next();
      });
      app.use('/api/contracts', contractSetup, contractsRouter);
      srv = http.createServer(app);
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const get = (p, headers = {}) => fetch(`http://127.0.0.1:${srv.address().port}/api/contracts${p}`, { headers });
      for (const p of [`/${ID}/documents/code_sheet`, `/${ID}/documents/code-sheet`, `/${ID}/documents/${SHEET_ID}`]) {
        const r = await get(p, { 'sec-fetch-site': 'cross-site' });
        assert.deepStrictEqual([r.status, (await r.json()).error], [403, 'forbidden'], p);
      }
      assert.strictEqual(audits.length, 0, 'nothing audited for a link on another site');
      let r = await get(`/${ID}/documents/code_sheet`, { 'sec-fetch-site': 'same-origin' });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(Buffer.from(await r.arrayBuffer()).toString(), '%PDF-sheet');
      assert.deepStrictEqual(audits, [{ via: 'download', actorName: 'staff.nine' }]);
      for (let i = 1; i < X.STAFF_REVEAL_MAX; i += 1) assert.strictEqual((await get(`/${ID}/documents/${SHEET_ID}`)).status, 200, `sheet ${i + 1}`);
      r = await get(`/${ID}/documents/code_sheet`);
      const body = await r.json();
      assert.deepStrictEqual([r.status, body.error], [429, 'rate_limited']);
      assert.strictEqual(r.headers.get('retry-after'), String(Math.ceil(body.retryAfter)));
      assert.strictEqual(audits.length, X.STAFF_REVEAL_MAX, 'nothing audited or sent past the budget');
      r = await get(`/${ID}/documents/signed`);
      assert.strictEqual(r.status, 200, 'other documents are not code reveals');
      assert.strictEqual(Buffer.from(await r.arrayBuffer()).toString(), '%PDF-signed');
    } finally {
      Object.assign(d, saved.deps);
      ContractDocument.findOne = saved.findOne;
      codesLib.auditCodesViewed = saved.audit;
      if (srv) await new Promise((r) => srv.close(r));
    }
  });
});

// W1: the real render (contractDocuments) behind the staff routes, with only
// its storage, templates and the codes box stubbed. The reveal is audited by
// the real codes.auditCodesViewed, so these events are the ones staff read.
t('W1: a code sheet opened by staff records the IP and browser in codes_viewed (setup page, contract page preview, ?store=1); POST generate refuses it (H-3); the other documents log them too; no code value in any event', async () => {
  const contractsRouter = require('../../routes/contracts');
  const docs = require('../contracts/contractDocuments');
  const codesLib = require('../contracts/codes');
  const d = contractsRouter._deps;
  const saved = { routes: { ...d }, docs: { ...docs._deps }, codes: { ...codesLib._deps } };
  const c0 = contract({ monitoringStartedAt: D('2026-06-05T15:00:00Z'), alarm: { codesVersion: 3 } });
  await inWorld({ c: c0 }, async (w) => {
    let srv = null;
    try {
      const log = async (ev) => {
        w.events.push(ev);
        return ev;
      };
      const contractModel = () => ({
        findById: () => {
          const q = { select: () => q, lean: async () => structuredClone(w.c) };
          return q;
        },
        updateOne: async () => ({ matchedCount: 1, modifiedCount: 1 }),
      });
      Object.assign(codesLib._deps, { AlarmContract: contractModel, logContractEvent: log, now: () => w.now });
      Object.assign(docs._deps, {
        AlarmContract: contractModel,
        ContractDocument: () => ({
          MAX_BYTES: 15 * 1024 * 1024,
          findOneAndUpdate: (filter, update) => ({ lean: async () => ({ _id: '64b0000000000000000000d1', sha256: update.$set.sha256, size: update.$set.size }) }),
          findOne: () => ({ lean: async () => null }),
        }),
        getSetting: async () => w.setting,
        codes: () => ({ revealCodes: async () => ({ ...codesIn(), version: 3, generatedAt: NOW }), auditCodesViewed: codesLib.auditCodesViewed }),
        templates: () => ({ renderDocument: async (key) => Buffer.from(`%PDF-1.4 ${key}`) }),
        emails: () => ({ sendContractEmail: async () => ({ ok: true, messageId: 'msg-w1' }) }),
        logo: async () => null,
        logContractEvent: log,
        now: () => w.now,
      });
      contractSetup._deps.contractDocuments = () => docs;
      Object.assign(d, { AlarmContract: contractModel, detail: async () => ({ contract: { _id: ID } }), logContractEvent: log });
      const app = express();
      app.use(express.json());
      app.use((req, res, next) => {
        req.user = { id: 'u-1', username: 'staff.one' };
        next();
      });
      app.use('/api/contracts', contractSetup, contractsRouter);
      srv = http.createServer(app);
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const url = (p) => `http://127.0.0.1:${srv.address().port}/api/contracts${p}`;
      const UA = 'staff-browser/2.0';
      const send = async (method, p, body) => {
        const r = await fetch(url(p), { method, headers: { 'content-type': 'application/json', 'user-agent': UA }, body: body ? JSON.stringify(body) : undefined });
        assert.strictEqual(r.status, 200, `${method} ${p}: ${r.status} ${r.headers.get('content-type') && r.headers.get('content-type').includes('json') ? JSON.stringify(await r.json()) : ''}`);
        return r;
      };
      const where = (e) => [e.meta.userAgent, Boolean(e.meta.ip)];

      // The three ways staff open a code sheet: one codes_viewed each, via the
      // code sheet render, with who, the version and where from.
      for (const [method, p, body] of [
        ['GET', `/${ID}/setup/code-sheet.pdf`],
        ['GET', `/${ID}/documents/code-sheet.pdf`],
        ['GET', `/${ID}/documents/code-sheet.pdf?store=1`],
      ]) {
        const before = w.events.length;
        await send(method, p, body);
        const mine = w.events.slice(before);
        const viewed = mine.filter((e) => e.type === 'codes_viewed');
        assert.strictEqual(viewed.length, 1, `${method} ${p}: one codes_viewed`);
        assert.deepStrictEqual([viewed[0].actor, viewed[0].actorName, viewed[0].meta.via, viewed[0].meta.version], ['user', 'staff.one', 'code_sheet', 3], p);
        assert.deepStrictEqual(where(viewed[0]), [UA, true], `${method} ${p}: codes_viewed carries the IP and browser`);
        const generated = mine.filter((e) => e.type === 'document_generated');
        assert.strictEqual(generated.length, 1, `${method} ${p}: one document_generated`);
        assert.deepStrictEqual([generated[0].meta.kind, generated[0].meta.stored], ['code_sheet', false], `${p}: never stored`);
        assert.deepStrictEqual(where(generated[0]), [UA, true], `${method} ${p}: document_generated carries the IP and browser`);
      }

      // H-3: POST /documents/generate makes no code sheet: 400 pointing to the
      // on-demand one, nothing rendered or recorded. 'both' = the packet only.
      {
        const before = w.events.length;
        const r = await fetch(url(`/${ID}/documents/generate`), { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': UA }, body: JSON.stringify({ kind: 'code_sheet' }) });
        const j = await r.json();
        assert.strictEqual(r.status, 400);
        assert.deepStrictEqual([j.error, j.field], ['validation_failed', 'kind']);
        assert.ok(j.message.includes(`/api/contracts/${ID}/setup/code-sheet.pdf`) && /on demand/.test(j.message), j.message);
        assert.strictEqual(w.events.length, before, 'nothing rendered, nothing recorded');
        const both = await fetch(url(`/${ID}/documents/generate`), { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': UA }, body: JSON.stringify({ kind: 'both' }) });
        const bj = await both.json();
        assert.strictEqual(both.status, 200, JSON.stringify(bj));
        assert.deepStrictEqual(bj.generated.map((g) => [g.kind, g.ok, g.stored]), [['welcome_packet', true, true]]);
        const mine = w.events.slice(before);
        assert.ok(!mine.some((e) => e.type === 'codes_viewed'), 'both: no code sheet, no codes viewed');
        assert.deepStrictEqual(mine.filter((e) => e.type === 'document_generated').map((e) => e.meta.kind), ['welcome_packet']);
      }

      // The welcome packet (stored, previewed, sent) and the proof letter.
      for (const [method, p, body, stored] of [
        ['POST', `/${ID}/documents/generate`, { kind: 'welcome_packet' }, true],
        ['GET', `/${ID}/documents/welcome-packet.pdf`, undefined, false],
        ['POST', `/${ID}/send-welcome-packet`, undefined, true],
        ['GET', `/${ID}/proof-of-monitoring.pdf`, undefined, false],
      ]) {
        const before = w.events.length;
        await send(method, p, body);
        const generated = w.events.slice(before).filter((e) => e.type === 'document_generated');
        assert.strictEqual(generated.length, 1, `${method} ${p}`);
        assert.strictEqual(generated[0].meta.stored, stored, p);
        assert.deepStrictEqual(where(generated[0]), [UA, true], `${method} ${p}: document_generated carries the IP and browser`);
        assert.ok(!w.events.slice(before).some((e) => e.type === 'codes_viewed'), `${p}: no codes on it`);
      }

      // Codes and contacts never reach an event (the contract object aside).
      const outbound = JSON.stringify(w.events.map(({ contract: _c, ...e }) => e));
      for (const s of SECRETS) assert.ok(!outbound.includes(s), `leaked ${s}`);
    } finally {
      Object.assign(d, saved.routes);
      Object.assign(docs._deps, saved.docs);
      Object.assign(codesLib._deps, saved.codes);
      if (srv) await new Promise((r) => srv.close(r));
    }
  });
});

t('stop test server', () => new Promise((r) => server.close(r)));

module.exports = done();
