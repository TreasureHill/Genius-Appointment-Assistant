/**
 * Custom clients and the foundation of the clients / setup work
 * (docs/clients-portal-design.md §1, §4.1, §12): services/contracts/clientLabel,
 * the AlarmContract client fields (pre('validate') household key, optional
 * project / lot, the one-current-per-client index swap, the new fields and
 * their enums, the number prefix), the Setting / ContractEvent / PortalUser /
 * PortalRevokedToken additions, the boot migrations in scripts/seedBoot.js
 * (stub collections; the pipeline update is evaluated in memory), index.js's
 * migration order and the worker registrations. No DB or network. Fictional
 * people and addresses only.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const mongoose = require('mongoose');
const express = require('express');
const { t, group, done } = require('./contractHarness')(__filename);
const clientLabel = require('../contracts/clientLabel');
const AlarmContract = require('../../models/AlarmContract');
const Setting = require('../../models/Setting');
const ContractEvent = require('../../models/ContractEvent');
const PortalUser = require('../../models/PortalUser');
const PortalRevokedToken = require('../../models/PortalRevokedToken');
const seedBoot = require('../../scripts/seedBoot');

const SRC = path.join(__dirname, '..', '..');
const oid = (n) => new mongoose.Types.ObjectId(String(n).padStart(24, '0'));
const LOT = oid('a1');
const PROJECT = oid('b2');
const JANE = { name: 'Jane Example', email: 'jane@example.com', phone: '416-555-0100' };
const CASEY = { name: 'Casey Example', email: 'casey@example.com' };

// Console output of the migrations, captured (and silenced) per call.
async function quiet(fn) {
  const logs = [];
  const errors = [];
  const { log, error } = console;
  console.log = (...a) => logs.push(a.join(' '));
  console.error = (...a) => errors.push(a.join(' '));
  try {
    return { result: await fn(), logs, errors };
  } finally {
    console.log = log;
    console.error = error;
  }
}

// ---------------------------------------------------------------------------
group('clientLabel: client type');
t('isCustomClient: an explicit clientType decides; without one, no lot = custom', () => {
  assert.strictEqual(clientLabel.isCustomClient({ clientType: 'custom', lot: LOT }), true);
  assert.strictEqual(clientLabel.isCustomClient({ clientType: 'custom' }), true);
  assert.strictEqual(clientLabel.isCustomClient({ clientType: 'lot', lot: null }), false, 'a lot client whose lot reference is gone stays a lot client');
  assert.strictEqual(clientLabel.isCustomClient({ lot: LOT }), false, 'stored before clientType existed');
  assert.strictEqual(clientLabel.isCustomClient({}), true);
  assert.strictEqual(clientLabel.isCustomClient(null), false);
  assert.strictEqual(clientLabel.clientTypeOf({ lot: LOT }), 'lot');
  assert.strictEqual(clientLabel.clientTypeOf({ clientType: 'custom' }), 'custom');
});
t('clientTypeFilter: lot clients are "not custom", so contracts without clientType are included', () => {
  assert.deepStrictEqual(clientLabel.clientTypeFilter('lot'), { clientType: { $ne: 'custom' } });
  assert.deepStrictEqual(clientLabel.clientTypeFilter('custom'), { clientType: 'custom' });
  assert.deepStrictEqual(clientLabel.clientTypeFilter('anything'), { clientType: { $ne: 'custom' } });
});
t('household keys: lot:<lotId> and client:<id>', () => {
  assert.strictEqual(clientLabel.lotClientKey(LOT), `lot:${LOT}`);
  assert.strictEqual(clientLabel.lotClientKey({ _id: LOT, lotNumber: '12' }), `lot:${LOT}`);
  assert.strictEqual(clientLabel.lotClientKey(null), '');
  assert.strictEqual(clientLabel.customClientKey(oid(5)), `client:${oid(5)}`);
  assert.ok(clientLabel.CLIENT_KEY_RE.test(`lot:${LOT}`) && clientLabel.CLIENT_KEY_RE.test(`client:${oid(5)}`));
  assert.ok(!clientLabel.CLIENT_KEY_RE.test('lot:12') && !clientLabel.CLIENT_KEY_RE.test(`house:${LOT}`));
});

group('clientLabel: where and who');
const LOT_CLIENT = { lot: LOT, project: PROJECT, property: { projectName: 'Maple Grove', lotNumber: '12', address: '12 Example Crescent', city: 'Vaughan', province: 'ON' } };
const CUSTOM_CLIENT = { clientType: 'custom', property: { address: '14 Example Street', city: 'Toronto', province: 'ON', postalCode: 'A1B 2C3' } };
t('propertyLabel: "Lot 12, Maple Grove" for a lot client; "14 Example Street, Toronto" for a custom one', () => {
  assert.strictEqual(clientLabel.propertyLabel(LOT_CLIENT), 'Lot 12, Maple Grove');
  assert.strictEqual(clientLabel.propertyLabel(CUSTOM_CLIENT), '14 Example Street, Toronto');
  assert.strictEqual(
    clientLabel.propertyLabel({ lot: { _id: LOT, lotNumber: '7', address: '7 Example Lane' }, project: { _id: PROJECT, name: 'Cedar Park' }, property: {} }),
    'Lot 7, Cedar Park',
    'populated lot / project when the snapshot is empty'
  );
  assert.strictEqual(clientLabel.propertyLabel({ lot: LOT, property: { address: '9 Example Road' } }), '9 Example Road');
  assert.strictEqual(clientLabel.propertyLabel({ lot: LOT, property: { lotNumber: '3' } }), 'Lot 3');
  assert.strictEqual(clientLabel.propertyLabel({ clientType: 'custom', property: { address: '  14   Example Street ' } }), '14 Example Street');
  assert.strictEqual(clientLabel.propertyLabel(null), '');
  assert.strictEqual(clientLabel.propertyLabel({ lot: LOT }), '');
});
t('propertyAddressLines: street, then "City, ON A1B 2C3"; a lot with no address on file gets its label', () => {
  assert.deepStrictEqual(clientLabel.propertyAddressLines(CUSTOM_CLIENT), ['14 Example Street', 'Toronto, ON A1B 2C3']);
  assert.deepStrictEqual(clientLabel.propertyAddressLines(LOT_CLIENT), ['12 Example Crescent', 'Vaughan, ON']);
  assert.deepStrictEqual(clientLabel.propertyAddressLines({ lot: LOT, property: { lotNumber: '12', projectName: 'Maple Grove' } }), ['Lot 12, Maple Grove']);
  assert.deepStrictEqual(clientLabel.propertyAddressLines({ clientType: 'custom', property: { postalCode: 'A1B 2C3' } }), ['A1B 2C3']);
  assert.deepStrictEqual(clientLabel.propertyAddressLines({ clientType: 'custom', property: {} }), []);
  assert.deepStrictEqual(clientLabel.propertyAddressLines(undefined), []);
});
t('householdName: names with a shared surname once; else the first email; else blank', () => {
  assert.strictEqual(clientLabel.householdName({ purchasers: [JANE, CASEY] }), 'Jane and Casey Example');
  assert.strictEqual(clientLabel.householdName({ purchasers: [JANE, { name: 'Sam Sample' }] }), 'Jane Example and Sam Sample');
  assert.strictEqual(clientLabel.householdName({ purchasers: [JANE, { name: 'jane example' }] }), 'Jane Example');
  assert.strictEqual(clientLabel.householdName({ purchasers: [{ name: '', email: 'Robin@Example.com' }] }), 'robin@example.com');
  assert.strictEqual(clientLabel.householdName({ purchasers: [] }), '');
  assert.strictEqual(clientLabel.householdName(null), '');
});
t('historyFilter: {clientKey}, else {lot} for a legacy lot contract, else the contract itself; never {lot: null}', () => {
  assert.deepStrictEqual(clientLabel.historyFilter({ clientKey: `lot:${LOT}`, lot: LOT }), { clientKey: `lot:${LOT}` });
  assert.deepStrictEqual(clientLabel.historyFilter({ lot: LOT }), { lot: LOT });
  assert.deepStrictEqual(clientLabel.historyFilter({ lot: { _id: LOT, lotNumber: '12' } }), { lot: LOT });
  assert.deepStrictEqual(clientLabel.historyFilter({ _id: oid(9), lot: null }), { _id: oid(9) });
  assert.deepStrictEqual(clientLabel.historyFilter({ lot: null }), { _id: { $in: [] } });
  assert.deepStrictEqual(clientLabel.historyFilter(null), { _id: { $in: [] } });
});

// ---------------------------------------------------------------------------
group('AlarmContract: clients');
const minimal = (extra = {}) => ({ number: 'GA-2026-00001', purchasers: [JANE], ...extra });
t('project and lot are optional (null by default)', () => {
  const doc = new AlarmContract(minimal({ clientType: 'custom' }));
  assert.strictEqual(doc.validateSync(), undefined);
  assert.strictEqual(doc.project, null);
  assert.strictEqual(doc.lot, null);
});
t('pre(validate) fills the household key of a NEW lot contract: lot:<lotId>, clientType lot', async () => {
  const doc = new AlarmContract(minimal({ project: PROJECT, lot: LOT }));
  assert.strictEqual(doc.clientKey, undefined, 'nothing before validation');
  await doc.validate();
  assert.strictEqual(doc.clientKey, `lot:${LOT}`);
  assert.strictEqual(doc.clientType, 'lot');
});
t('a new custom client gets client:<its own id>; a new contract with no lot is a custom client', async () => {
  const custom = new AlarmContract(minimal({ clientType: 'custom' }));
  await custom.validate();
  assert.strictEqual(custom.clientKey, `client:${custom._id}`);
  const lotless = new AlarmContract(minimal());
  await lotless.validate();
  assert.deepStrictEqual([lotless.clientType, lotless.clientKey], ['custom', `client:${lotless._id}`]);
});
t('a key given explicitly (regenerate / start again) is kept', async () => {
  const doc = new AlarmContract(minimal({ project: PROJECT, lot: LOT, clientKey: `client:${oid(77)}`, clientType: 'custom' }));
  await doc.validate();
  assert.strictEqual(doc.clientKey, `client:${oid(77)}`);
});
t('a stored contract (not new) is never given a key by the hook', async () => {
  const stored = AlarmContract.hydrate({ _id: oid(3), number: 'GA-2025-00003', purchasers: [], status: 'active' });
  assert.strictEqual(stored.isNew, false);
  await stored.validate();
  assert.strictEqual(stored.clientKey, undefined);
});
t('createKey: no default value (a partial unique index, so an unset key never collides)', () => {
  const doc = new AlarmContract(minimal({ clientType: 'custom' }));
  assert.strictEqual(doc.createKey, undefined);
  assert.ok(!Object.prototype.hasOwnProperty.call(doc.toObject(), 'createKey'));
});
t('indexes: one current contract per client (partial on string keys), history by client, unique createKey; one_current_per_lot is gone', () => {
  const indexes = AlarmContract.schema.indexes();
  const named = (name) => indexes.find(([, o]) => o && o.name === name);
  assert.ok(!named('one_current_per_lot'), 'the old per-lot index is not in the schema any more');
  const perClient = named('one_current_per_client');
  assert.ok(perClient, 'one_current_per_client');
  assert.deepStrictEqual(perClient[0], { clientKey: 1 });
  assert.strictEqual(perClient[1].unique, true);
  assert.deepStrictEqual(perClient[1].partialFilterExpression, { isCurrent: true, clientKey: { $type: 'string' } });
  assert.ok(indexes.some(([f]) => JSON.stringify(f) === JSON.stringify({ clientKey: 1, createdAt: -1 })), 'history by client, newest first');
  const create = named('unique_create_key');
  assert.deepStrictEqual(create[0], { createKey: 1 });
  assert.strictEqual(create[1].unique, true);
  assert.deepStrictEqual(create[1].partialFilterExpression, { createKey: { $type: 'string' } });
  for (const kept of ['unique_account_number']) assert.ok(named(kept), kept);
  assert.ok(indexes.some(([f]) => JSON.stringify(f) === JSON.stringify({ lot: 1, createdAt: -1 })), 'lot history kept');
});
t('property: city, province and postal code', () => {
  const doc = new AlarmContract(minimal({ clientType: 'custom', property: { address: '14 Example Street', city: ' Toronto ', province: 'ON', postalCode: 'A1B 2C3' } }));
  assert.deepStrictEqual([doc.property.city, doc.property.province, doc.property.postalCode], ['Toronto', 'ON', 'A1B 2C3']);
});

group('AlarmContract: new fields and defaults');
t('defaults of a new contract (lean reads of older contracts simply lack them)', () => {
  const o = new AlarmContract(minimal({ project: PROJECT, lot: LOT })).toObject();
  assert.strictEqual(o.clientType, 'lot');
  assert.deepStrictEqual(o.offer, []);
  assert.strictEqual(o.envelope.delivery, '');
  assert.deepStrictEqual(o.envelope.reviews, []);
  assert.deepStrictEqual(o.envelope.signEmailProblem, { at: null, message: '' });
  assert.strictEqual(o.envelope.completionRetryAt, null);
  assert.deepStrictEqual(o.documents.copies, []);
  assert.deepStrictEqual([o.documents.copySentAt, o.documents.copyReceivedAt, o.documents.copyAlertAt], [null, null, null]);
  assert.deepStrictEqual(o.signingDetails, { place: '', solicitedBy: '', negotiatedBy: '', concludedBy: '', representativeTitle: '', negotiatedInPerson: false });
  assert.deepStrictEqual(o.companySigner, { name: '', title: '', email: '', userId: '', recipientId: '', clientUserId: '', signStatus: '', signedAt: null });
  assert.strictEqual(o.cancel.when, '');
  assert.strictEqual(o.cancel.refundCents, 0);
  assert.deepStrictEqual(o.cancel.refundIds, []);
  assert.deepStrictEqual([o.cancel.emailPending, o.cancel.notified], [false, false]);
  assert.deepStrictEqual(o.cancel.override, { kind: '', note: '', by: '', at: null });
  assert.deepStrictEqual(o.cancelRequest, { requestedAt: null, effectiveAt: null, effective: '', by: '', handledAt: null, handledBy: '' });
  assert.deepStrictEqual([o.cancelPolicy, o.legalRules, o.replacedBy, o.monitoringStartedAt, o.monitoringStartedBy], ['', 0, null, null, '']);
  assert.deepStrictEqual([o.portal.openRequests, o.portal.lastRequestAt], [0, null]);
  assert.deepStrictEqual([o.alarm.previousAccountNumber, o.alarm.codesSource, o.alarm.codesMode], ['', '', '']);
  assert.deepStrictEqual(o.alarm.setup, {
    status: '',
    contactsUpdatedAt: null,
    codesUpdatedAt: null,
    submittedAt: null,
    submittedBy: '',
    pendingSync: false,
    syncedAt: null,
    syncedBy: '',
    contactsConsentAt: null,
    contactsConsentBy: '',
    notes: '',
    reminderCount: 0,
    lastReminderAt: null,
    purgedAt: null,
  });
  const p = new AlarmContract(minimal({ project: PROJECT, lot: LOT })).toObject().purchasers[0];
  assert.deepStrictEqual([p.signRequestSentAt, p.signLinkVersion, p.signReminderCount, p.lastSignReminderAt], [null, 0, 0, null]);
});
t('call list rows carry email (lower case) and hasKeys', () => {
  const doc = new AlarmContract(minimal({ clientType: 'custom', alarm: { callList: [{ name: 'Sam Sample', phone: '905-555-0199', email: ' Sam@Example.com ', hasKeys: true }, { name: 'Robin Example', phone: '416-555-0123' }] } }));
  assert.deepStrictEqual(doc.toObject().alarm.callList, [
    { name: 'Sam Sample', relationship: '', phone: '905-555-0199', email: 'sam@example.com', hasKeys: true },
    { name: 'Robin Example', relationship: '', phone: '416-555-0123', email: '', hasKeys: false },
  ]);
});
t('enums refuse unknown values', () => {
  const bad = {
    clientType: 'house',
    'envelope.delivery': 'fax',
    'cancel.when': 'later',
    'cancel.initiatedBy': 'bank',
    'cancel.refundKind': 'half',
    'cancel.refundStatus': 'lost',
    'cancelRequest.effective': 'tomorrow',
    cancelPolicy: 'never',
    'alarm.codesSource': 'guess',
    'alarm.codesMode': 'staff',
    'alarm.setup.status': 'done',
    'companySigner.signStatus': 'maybe',
    'purchasers.0.signStatus': 'maybe',
  };
  for (const [p, v] of Object.entries(bad)) {
    const doc = new AlarmContract(minimal({ clientType: 'custom' }));
    doc.set(p, v);
    const err = doc.validateSync();
    assert.ok(err && err.errors[p], `${p} = ${v} is refused`);
  }
  for (const [p, v] of [
    ['envelope.delivery', 'app'],
    ['cancel.refundKind', 'all_payments'],
    ['alarm.setup.status', 'needs_confirmation'],
    ['alarm.codesSource', 'homeowner'],
    ['cancelRequest.effective', 'period_end'],
  ]) {
    const doc = new AlarmContract(minimal({ clientType: 'custom' }));
    doc.set(p, v);
    assert.strictEqual(doc.validateSync(), undefined, `${p} = ${v}`);
  }
  assert.deepStrictEqual(AlarmContract.SETUP_STATUSES, ['', 'legacy', 'not_started', 'in_progress', 'submitted', 'needs_confirmation']);
  assert.deepStrictEqual(AlarmContract.CLIENT_TYPES, ['lot', 'custom']);
});
t('setup notes: 500 characters at most', () => {
  const ok = new AlarmContract(minimal({ clientType: 'custom', alarm: { setup: { notes: 'x'.repeat(500) } } }));
  assert.strictEqual(ok.validateSync(), undefined);
  const long = new AlarmContract(minimal({ clientType: 'custom', alarm: { setup: { notes: 'x'.repeat(501) } } }));
  assert.ok(long.validateSync().errors['alarm.setup.notes']);
  assert.strictEqual(AlarmContract.SETUP_NOTES_MAX, 500);
});

group('AlarmContract: number prefix');
t('formatNumber: GA by default; Setting.alarm.numberPrefix for new numbers; a bad prefix falls back to GA', () => {
  const d = new Date('2026-12-17T12:00:00Z');
  assert.strictEqual(AlarmContract.formatNumber(42, d), 'GA-2026-00042');
  assert.strictEqual(AlarmContract.formatNumber(42, d, 'TH'), 'TH-2026-00042');
  assert.strictEqual(AlarmContract.formatNumber(7, d, ' ab1 '), 'AB1-2026-00007');
  for (const bad of ['', null, undefined, 'T-H', '1AB', 'ABCDEFGHI', 'É']) assert.strictEqual(AlarmContract.formatNumber(1, d, bad), 'GA-2026-00001', String(bad));
  assert.strictEqual(AlarmContract.normalizeNumberPrefix('demo'), 'DEMO');
  assert.ok(AlarmContract.NUMBER_PREFIX_RE.test('GA') && !AlarmContract.NUMBER_PREFIX_RE.test('ga'));
});
t('allocateNumber: one atomic $inc that also reads the prefix', async () => {
  const saved = { getSingleton: Setting.getSingleton, findOneAndUpdate: Setting.findOneAndUpdate };
  const calls = [];
  let stored = { alarm: { contractSeq: 7, numberPrefix: 'TH' } };
  Setting.getSingleton = async () => ({});
  Setting.findOneAndUpdate = (filter, update, opts) => {
    calls.push({ filter, update, opts });
    return { lean: async () => stored };
  };
  try {
    const d = new Date('2026-03-01T12:00:00Z');
    assert.strictEqual(await AlarmContract.allocateNumber(d), 'TH-2026-00007');
    assert.deepStrictEqual(calls[0].filter, { key: 'singleton' });
    assert.deepStrictEqual(calls[0].update, { $inc: { 'alarm.contractSeq': 1 } });
    assert.deepStrictEqual(calls[0].opts, { new: true, projection: { 'alarm.contractSeq': 1, 'alarm.numberPrefix': 1 } });
    stored = { alarm: { contractSeq: 8 } };
    assert.strictEqual(await AlarmContract.allocateNumber(d), 'GA-2026-00008', 'no prefix stored');
  } finally {
    Object.assign(Setting, saved);
  }
});

// ---------------------------------------------------------------------------
group('Setting, ContractEvent, PortalUser, PortalRevokedToken');
t('Setting.alarm additions and their defaults', () => {
  const a = new Setting().toObject().alarm;
  assert.strictEqual(a.codesSource, 'homeowner');
  assert.strictEqual(a.setupRemindersEnabled, true);
  assert.strictEqual(a.programCustomPanels, false);
  assert.strictEqual(a.setupFeatureStartedAt, null);
  assert.strictEqual(a.signingEmail, 'app');
  assert.strictEqual(a.signRemindersEnabled, true);
  assert.deepStrictEqual([a.docusignSubject, a.docusignBlurb], ['', '']);
  assert.deepStrictEqual(a.offerDefaults, []);
  assert.strictEqual(a.cancelRefundPolicy, 'end_of_month');
  assert.strictEqual(
    a.falseAlarmFeeText,
    'If police or fire services charge a false-alarm fee for your alarm, we pass it on at cost after sending you an invoice. GTA police services currently charge about $130 to $240 plus HST per false alarm.'
  );
  assert.strictEqual(a.privacyContact, '');
  assert.strictEqual(a.numberPrefix, 'GA');
  assert.deepStrictEqual(a.agreementApproval, { termsVersion: '', publishedAt: null, publishedBy: '', lawyerReviewed: false, reviewedOn: null, note: '' });
  assert.deepStrictEqual([a.legalDetailsConfirmedAt, a.legalDetailsConfirmedBy], [null, '']);
  assert.deepStrictEqual(a.docusignPoll, { lastRunAt: null, lastOkAt: null, lastError: '', lastErrorAt: null, checked: 0, changed: 0 });
  assert.deepStrictEqual(a.stripe, { customProduct: { test: '', live: '' } });
  assert.deepStrictEqual([a.brand.monitoringCentrePhone, a.brand.monitoringCentrePhoneDigits, a.brand.officeHours], ['', '', '']);
  assert.strictEqual(a.termsVersion, '2026-11', 'existing defaults unchanged');
});
t('Setting.alarm enums', () => {
  for (const [p, v] of [['alarm.codesSource', 'staff'], ['alarm.signingEmail', 'fax'], ['alarm.cancelRefundPolicy', 'none']]) {
    const s = new Setting();
    s.set(p, v);
    assert.ok(s.validateSync().errors[p], p);
  }
  const s = new Setting();
  s.set('alarm.signingEmail', 'docusign');
  s.set('alarm.cancelRefundPolicy', 'unused_days');
  s.set('alarm.codesSource', 'generated');
  assert.strictEqual(s.validateSync(), undefined);
});
t('ContractEvent: the new types, every older one kept', () => {
  const added = [
    'refund_issued', 'refund_failed', 'restarted', 'account_number_moved', 'offer_updated',
    'setup_contacts_saved', 'setup_codes_saved', 'setup_notes_saved', 'setup_submitted', 'setup_confirmed',
    'setup_synced', 'setup_dropped_new_household', 'contacts_viewed', 'code_sheet_generated', 'portal_request',
    'portal_request_handled', 'cancel_requested', 'sign_link_opened', 'sign_request_sent', 'sign_reviewed',
    'sign_correction_requested', 'countersigned', 'copy_sent', 'copy_failed', 'copy_received',
    'monitoring_started', 'profile_updated', 'password_changed', 'security_notice_sent', 'secrets_purged',
  ];
  for (const type of added) assert.ok(ContractEvent.TYPES.includes(type), type);
  for (const type of ['created', 'sent', 'completed', 'canceled', 'codes_viewed', 'paylink_sent', 'settings_changed', 'alert', 'note']) {
    assert.ok(ContractEvent.TYPES.includes(type), type);
  }
  assert.strictEqual(new Set(ContractEvent.TYPES).size, ContractEvent.TYPES.length, 'no duplicates');
  const ev = new ContractEvent({ contract: oid(1), type: 'setup_submitted', actor: 'homeowner' });
  assert.strictEqual(ev.validateSync(), undefined);
  assert.ok(ContractEvent.ACTORS.includes('stripe'));
});
t('PortalUser.phone: trimmed, blank by default', () => {
  assert.strictEqual(new PortalUser({ email: 'jane@example.com' }).phone, '');
  assert.strictEqual(new PortalUser({ email: 'jane@example.com', phone: ' 416-555-0100 ' }).phone, '416-555-0100');
});
t('PortalRevokedToken: unique jti, expiresAt with a TTL index that deletes at that time', () => {
  const idx = PortalRevokedToken.schema.indexes();
  assert.ok(idx.some(([f, o]) => JSON.stringify(f) === JSON.stringify({ expiresAt: 1 }) && o.expireAfterSeconds === 0));
  assert.strictEqual(PortalRevokedToken.schema.path('jti').options.unique, true);
  const err = new PortalRevokedToken({}).validateSync();
  assert.ok(err.errors.jti && err.errors.expiresAt);
  assert.strictEqual(new PortalRevokedToken({ jti: 'j1', expiresAt: new Date() }).validateSync(), undefined);
});

// ---------------------------------------------------------------------------
// A small evaluator for the aggregation operators the migration pipeline uses,
// so the update is checked on documents without a database.
const isOid = (v) => v instanceof mongoose.Types.ObjectId;
function getPath(doc, p) {
  return p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), doc);
}
function typeOf(v) {
  if (v === undefined) return 'missing';
  if (v === null) return 'null';
  if (isOid(v)) return 'objectId';
  if (v instanceof Date) return 'date';
  if (Array.isArray(v)) return 'array';
  return typeof v === 'string' ? 'string' : typeof v === 'boolean' ? 'bool' : typeof v === 'number' ? 'double' : 'object';
}
function evalExpr(e, doc) {
  if (typeof e === 'string') return e.startsWith('$') ? getPath(doc, e.slice(1)) : e;
  if (Array.isArray(e)) return e.map((x) => evalExpr(x, doc));
  if (!e || typeof e !== 'object' || isOid(e) || e instanceof Date) return e;
  const [op] = Object.keys(e);
  const a = e[op];
  const args = () => a.map((x) => evalExpr(x, doc));
  switch (op) {
    case '$cond':
      return evalExpr(a[0], doc) ? evalExpr(a[1], doc) : evalExpr(a[2], doc);
    case '$and':
      return a.every((x) => Boolean(evalExpr(x, doc)));
    case '$eq': {
      const [x, y] = args();
      return x === y;
    }
    case '$ne': {
      const [x, y] = args();
      return x !== y;
    }
    case '$in': {
      const [x, list] = args();
      return list.includes(x);
    }
    case '$type':
      return typeOf(evalExpr(a, doc));
    case '$concat':
      return args().join('');
    case '$toString':
      return String(evalExpr(a, doc));
    case '$ifNull': {
      const [x, y] = args();
      return x == null ? y : x;
    }
    default:
      throw new Error(`operator ${op} not supported by the test evaluator`);
  }
}
function applyPipeline(doc, pipeline) {
  let d = { ...doc };
  for (const stage of pipeline) {
    const next = { ...d };
    for (const [k, v] of Object.entries(stage.$set)) next[k] = evalExpr(v, d);
    d = next;
  }
  return d;
}
// The query filter of migration 1 ({$or: [{f: {$in: [null, '']}}]}; null matches missing).
function matchesMissing(doc, filter) {
  return filter.$or.some((cond) => {
    const [field] = Object.keys(cond);
    const v = getPath(doc, field);
    return cond[field].$in.some((x) => (x === null ? v == null : v === x));
  });
}

group('migration 1: seedBoot.migrateContractClients');
t('the filter picks contracts missing a key or a type; the pipeline gives lot:<lot> / client:<id> and keeps stored values', () => {
  const docs = {
    legacyLot: { _id: oid(1), lot: LOT },
    legacyLotless: { _id: oid(2), lot: null },
    customNoKey: { _id: oid(3), clientType: 'custom', lot: null },
    keyNoType: { _id: oid(4), lot: LOT, clientKey: `lot:${LOT}` },
    emptyKey: { _id: oid(5), lot: LOT, clientType: 'lot', clientKey: '' },
    done: { _id: oid(6), lot: LOT, clientType: 'lot', clientKey: `lot:${LOT}` },
  };
  const F = seedBoot.CONTRACT_CLIENTS_MISSING;
  assert.deepStrictEqual(
    Object.keys(docs).filter((k) => matchesMissing(docs[k], F)),
    ['legacyLot', 'legacyLotless', 'customNoKey', 'keyNoType', 'emptyKey']
  );
  const P = seedBoot.CONTRACT_CLIENTS_FILL;
  const out = (k) => {
    const d = applyPipeline(docs[k], P);
    return [d.clientType, d.clientKey];
  };
  assert.deepStrictEqual(out('legacyLot'), ['lot', `lot:${LOT}`]);
  assert.deepStrictEqual(out('legacyLotless'), ['custom', `client:${oid(2)}`]);
  assert.deepStrictEqual(out('customNoKey'), ['custom', `client:${oid(3)}`]);
  assert.deepStrictEqual(out('keyNoType'), ['lot', `lot:${LOT}`]);
  assert.deepStrictEqual(out('emptyKey'), ['lot', `lot:${LOT}`]);
  assert.deepStrictEqual(out('done'), ['lot', `lot:${LOT}`], 'idempotent');
  // The hook and the migration agree on the shape of a custom key.
  assert.ok(clientLabel.CLIENT_KEY_RE.test(out('legacyLotless')[1]));
});
function contractStub({ updateMany, dropIndex, createIndexes } = {}) {
  const calls = { updateMany: [], dropIndex: [], createIndexes: 0 };
  return {
    calls,
    AlarmContract: {
      collection: {
        updateMany: async (filter, update) => {
          calls.updateMany.push({ filter, update });
          return updateMany ? updateMany(filter, update, calls.updateMany.length) : { modifiedCount: 0 };
        },
        dropIndex: async (name) => {
          calls.dropIndex.push(name);
          if (dropIndex) return dropIndex(name);
          return { ok: 1 };
        },
      },
      createIndexes: async () => {
        calls.createIndexes += 1;
        if (createIndexes) return createIndexes();
        return undefined;
      },
    },
  };
}
t('fills, drops one_current_per_lot, builds the indexes; logs what it did', async () => {
  const s = contractStub({ updateMany: () => ({ modifiedCount: 3 }) });
  const { result, logs, errors } = await quiet(() => seedBoot.migrateContractClients({ AlarmContract: s.AlarmContract }));
  assert.deepStrictEqual(result, { filled: 3, droppedLotIndex: true, indexesBuilt: true, failed: 0 });
  assert.deepStrictEqual(s.calls.updateMany[0].filter, seedBoot.CONTRACT_CLIENTS_MISSING);
  assert.deepStrictEqual(s.calls.updateMany[0].update, seedBoot.CONTRACT_CLIENTS_FILL);
  assert.deepStrictEqual(s.calls.dropIndex, ['one_current_per_lot']);
  assert.strictEqual(s.calls.createIndexes, 1);
  assert.ok(logs.every((l) => l.startsWith('[migration]')) && logs.length === 2, logs.join(' | '));
  assert.deepStrictEqual(errors, []);
});
t('a second boot: nothing to fill, the index already gone (code 27, or no collection: 26) — silent', async () => {
  for (const code of [27, 26]) {
    const s = contractStub({ dropIndex: () => Promise.reject(Object.assign(new Error('index not found with name [one_current_per_lot]'), { code })) });
    const { result, logs, errors } = await quiet(() => seedBoot.migrateContractClients({ AlarmContract: s.AlarmContract }));
    assert.deepStrictEqual(result, { filled: 0, droppedLotIndex: false, indexesBuilt: true, failed: 0 }, String(code));
    assert.deepStrictEqual([logs, errors], [[], []]);
  }
});
t('failures are logged, counted and never thrown; the later steps still run', async () => {
  const s = contractStub({
    updateMany: () => Promise.reject(new Error('write conflict')),
    dropIndex: () => Promise.reject(Object.assign(new Error('not authorized'), { code: 13 })),
    createIndexes: () => Promise.reject(new Error('E11000 duplicate key')),
  });
  const { result, errors } = await quiet(() => seedBoot.migrateContractClients({ AlarmContract: s.AlarmContract }));
  assert.deepStrictEqual(result, { filled: 0, droppedLotIndex: false, indexesBuilt: false, failed: 3 });
  assert.strictEqual(errors.length, 3);
  assert.ok(errors.every((e) => e.startsWith('[migration]')));
  assert.strictEqual(s.calls.createIndexes, 1);
});

group('migration 3: seedBoot.ensureSetupFeatureStart');
function settingStub({ modifiedCount = 0, stored, fail } = {}) {
  const calls = [];
  return {
    calls,
    Setting: {
      collection: {
        updateOne: async (filter, update) => {
          calls.push({ filter, update });
          if (fail) throw new Error(fail);
          return { modifiedCount };
        },
        findOne: async () => stored,
      },
    },
  };
}
t('first boot records now; later boots keep the stored date', async () => {
  const now = new Date('2026-12-17T15:00:00Z');
  const first = settingStub({ modifiedCount: 1, stored: { alarm: { setupFeatureStartedAt: now } } });
  const r1 = await quiet(() => seedBoot.ensureSetupFeatureStart({ Setting: first.Setting, now }));
  assert.deepStrictEqual(r1.result, { set: true, startedAt: now });
  assert.deepStrictEqual(first.calls[0], {
    filter: { key: 'singleton', 'alarm.setupFeatureStartedAt': { $in: [null] } },
    update: { $set: { 'alarm.setupFeatureStartedAt': now } },
  });
  assert.strictEqual(r1.logs.length, 1);
  const earlier = new Date('2026-12-01T10:00:00Z');
  const later = settingStub({ modifiedCount: 0, stored: { alarm: { setupFeatureStartedAt: earlier } } });
  const r2 = await quiet(() => seedBoot.ensureSetupFeatureStart({ Setting: later.Setting, now }));
  assert.deepStrictEqual(r2.result, { set: false, startedAt: earlier });
  assert.deepStrictEqual(r2.logs, []);
});
t('no settings document, or a failing write: no date, never thrown', async () => {
  const none = await quiet(() => seedBoot.ensureSetupFeatureStart({ Setting: settingStub({ stored: null }).Setting }));
  assert.deepStrictEqual(none.result, { set: false, startedAt: null });
  assert.strictEqual(none.logs.length, 1);
  const failing = await quiet(() => seedBoot.ensureSetupFeatureStart({ Setting: settingStub({ fail: 'not primary' }).Setting }));
  assert.deepStrictEqual(failing.result, { set: false, startedAt: null });
  assert.strictEqual(failing.errors.length, 1);
});

group('migration 2: seedBoot.migrateLegacySetup');
const T0 = new Date('2026-12-17T15:00:00Z');
t('contracts signed before the release: submitted when they have codes or contacts, else legacy; monitoring start for active ones', async () => {
  const counts = [2, 5, 4];
  const s = contractStub({ updateMany: (f, u, n) => ({ modifiedCount: counts[n - 1] }) });
  const { result, logs } = await quiet(() => seedBoot.migrateLegacySetup({ AlarmContract: s.AlarmContract, startedAt: T0 }));
  assert.deepStrictEqual(result, { submitted: 2, legacy: 5, monitoringStarted: 4, skipped: false, failed: 0 });
  const base = { signedAt: { $type: 'date', $lt: T0 }, 'alarm.setup.status': { $in: [null, ''] } };
  const [submitted, legacy, started] = s.calls.updateMany;
  assert.deepStrictEqual(submitted.filter, { $and: [base, { $or: [{ 'alarm.codesVersion': { $gt: 0 } }, { 'alarm.callList.0': { $exists: true } }] }] });
  assert.deepStrictEqual(submitted.update, { $set: { 'alarm.setup.status': 'submitted' } });
  assert.deepStrictEqual(legacy.filter, base, 'runs after the first: what is left has no setup data');
  assert.deepStrictEqual(legacy.update, { $set: { 'alarm.setup.status': 'legacy' } });
  assert.deepStrictEqual(started.filter, {
    signedAt: { $type: 'date', $lt: T0 },
    status: { $in: ['active', 'past_due', 'unpaid'] },
    monitoringStartedAt: { $in: [null] },
    $or: [{ 'alarm.installedOn': { $type: 'date' } }, { 'billing.firstPaidAt': { $type: 'date' } }],
  });
  const installed = new Date('2026-05-02T12:00:00Z');
  const firstPaid = new Date('2026-05-09T15:00:00Z');
  const apply = (doc) => applyPipeline(doc, started.update);
  assert.deepStrictEqual(
    [apply({ alarm: { installedOn: installed }, billing: { firstPaidAt: firstPaid } }).monitoringStartedAt, apply({ alarm: {}, billing: { firstPaidAt: firstPaid } }).monitoringStartedAt],
    [installed, firstPaid],
    'installedOn, else the first payment'
  );
  assert.strictEqual(apply({ alarm: {}, billing: { firstPaidAt: firstPaid } }).monitoringStartedBy, 'migration');
  assert.strictEqual(logs.length, 1);
  assert.ok(logs[0].startsWith('[migration]'));
});
t('without a feature start date nothing is touched (contracts signed later must never become legacy)', async () => {
  for (const startedAt of [null, undefined, new Date('nope'), '2026-12-17']) {
    const s = contractStub();
    const { result } = await quiet(() => seedBoot.migrateLegacySetup({ AlarmContract: s.AlarmContract, startedAt }));
    assert.strictEqual(result.skipped, true, String(startedAt));
    assert.strictEqual(s.calls.updateMany.length, 0);
  }
});
t('one failing statement is logged and counted; the others still run; a quiet boot logs nothing', async () => {
  const s = contractStub({ updateMany: (f, u, n) => (n === 2 ? Promise.reject(new Error('timeout')) : { modifiedCount: 0 }) });
  const { result, logs, errors } = await quiet(() => seedBoot.migrateLegacySetup({ AlarmContract: s.AlarmContract, startedAt: T0 }));
  assert.deepStrictEqual(result, { submitted: 0, legacy: 0, monitoringStarted: 0, skipped: false, failed: 1 });
  assert.strictEqual(s.calls.updateMany.length, 3);
  assert.deepStrictEqual(logs, []);
  assert.strictEqual(errors.length, 1);
});

group('migration 5: seedBoot.migrateCustomConnected (V-03)');
// The query filter of migration 5 (equality, $type, $ne), on plain documents.
function matchesFilter(doc, filter) {
  return Object.entries(filter).every(([field, cond]) => {
    const v = getPath(doc, field);
    if (cond && typeof cond === 'object' && '$type' in cond) return typeOf(v) === cond.$type;
    if (cond && typeof cond === 'object' && '$ne' in cond) return v !== cond.$ne;
    return v === cond;
  });
}
function connectStub({ rows = [], find, update, setting = { schedule: { timezone: 'America/Toronto' } }, settingFail } = {}) {
  const calls = { find: [], updateOne: [], findOne: 0 };
  return {
    calls,
    AlarmContract: {
      collection: {
        find: (filter, opts) => {
          calls.find.push({ filter, opts });
          return { toArray: async () => (find ? find() : rows) };
        },
        updateOne: async (filter, upd) => {
          calls.updateOne.push({ filter, update: upd });
          return update ? update(filter, upd, calls.updateOne.length) : { modifiedCount: 1 };
        },
      },
    },
    Setting: {
      collection: {
        findOne: async () => {
          calls.findOne += 1;
          if (settingFail) throw new Error(settingFail);
          return setting;
        },
      },
    },
  };
}
// 01:30 UTC on October 2 is still October 1 in Toronto (and New York).
const LATE_EVENING = new Date('2026-10-02T01:30:00Z');
const OCT_1 = new Date('2026-10-01T12:00:00Z');
const updatesOf = (s) => s.calls.updateOne.map(({ filter, update }) => {
  const { _id, ...rest } = filter;
  return [String(_id), rest, update];
});
t('the filter picks custom clients whose monitoring started and whose system is not marked connected; lot clients never', () => {
  const docs = {
    customPending: { clientType: 'custom', monitoringStartedAt: LATE_EVENING, alarm: { installationStatus: 'pending' } },
    customScheduled: { clientType: 'custom', monitoringStartedAt: LATE_EVENING, alarm: { installationStatus: 'scheduled' } },
    customNoStatus: { clientType: 'custom', monitoringStartedAt: LATE_EVENING, alarm: {} },
    customConnected: { clientType: 'custom', monitoringStartedAt: LATE_EVENING, alarm: { installationStatus: 'installed' } },
    customNotLive: { clientType: 'custom', monitoringStartedAt: null, alarm: { installationStatus: 'pending' } },
    lotLivePending: { clientType: 'lot', monitoringStartedAt: LATE_EVENING, alarm: { installationStatus: 'pending' } },
  };
  assert.deepStrictEqual(
    Object.keys(docs).filter((k) => matchesFilter(docs[k], seedBoot.CUSTOM_LIVE_NOT_CONNECTED)),
    ['customPending', 'customScheduled', 'customNoStatus']
  );
});
t('marks each one connected; installedOn = the monitoring start day where the business is, a stored day is kept; one log line', async () => {
  const kept = new Date('2026-09-20T12:00:00Z');
  const s = connectStub({
    rows: [
      { _id: oid('c1'), monitoringStartedAt: LATE_EVENING, alarm: { installedOn: null } },
      { _id: oid('c2'), monitoringStartedAt: new Date('2026-10-05T15:00:00Z'), alarm: { installedOn: kept } },
    ],
  });
  const { result, logs, errors } = await quiet(() => seedBoot.migrateCustomConnected({ AlarmContract: s.AlarmContract, Setting: s.Setting }));
  assert.deepStrictEqual(result, { connected: 2, failed: 0 });
  assert.deepStrictEqual(s.calls.find, [{ filter: { ...seedBoot.CUSTOM_LIVE_NOT_CONNECTED }, opts: { projection: { monitoringStartedAt: 1, 'alarm.installedOn': 1 } } }]);
  // Each write repeats the filter: a system marked connected meanwhile is left as it is.
  assert.deepStrictEqual(updatesOf(s), [
    [String(oid('c1')), { ...seedBoot.CUSTOM_LIVE_NOT_CONNECTED }, { $set: { 'alarm.installationStatus': 'installed', 'alarm.installedOn': OCT_1 } }],
    [String(oid('c2')), { ...seedBoot.CUSTOM_LIVE_NOT_CONNECTED }, { $set: { 'alarm.installationStatus': 'installed' } }],
  ]);
  assert.strictEqual(s.calls.findOne, 1);
  assert.strictEqual(logs.length, 1);
  assert.ok(logs[0].startsWith('[migration] custom clients: 2 system(s) marked connected'), logs[0]);
  assert.deepStrictEqual(errors, []);
});
t('nothing to mark (a second boot): no time zone read, no write, nothing logged', async () => {
  const s = connectStub({ rows: [] });
  const { result, logs, errors } = await quiet(() => seedBoot.migrateCustomConnected({ AlarmContract: s.AlarmContract, Setting: s.Setting }));
  assert.deepStrictEqual(result, { connected: 0, failed: 0 });
  assert.strictEqual(s.calls.findOne, 0);
  assert.strictEqual(s.calls.updateOne.length, 0);
  assert.deepStrictEqual([logs, errors], [[], []]);
});
t('failures are logged and counted, never thrown: a failing write (the others still run), a failing list, an unreadable time zone (the default zone)', async () => {
  const rows = [1, 2, 3].map((n) => ({ _id: oid(`d${n}`), monitoringStartedAt: LATE_EVENING, alarm: {} }));
  // Write 2 fails; write 3 finds the system already connected (0 modified).
  const s = connectStub({ rows, update: (f, u, n) => (n === 2 ? Promise.reject(new Error('timeout')) : { modifiedCount: n === 3 ? 0 : 1 }) });
  const r1 = await quiet(() => seedBoot.migrateCustomConnected({ AlarmContract: s.AlarmContract, Setting: s.Setting }));
  assert.deepStrictEqual(r1.result, { connected: 1, failed: 1 });
  assert.strictEqual(s.calls.updateOne.length, 3);
  assert.strictEqual(r1.errors.length, 1);
  assert.strictEqual(r1.logs.length, 1);

  const listing = connectStub({ find: () => { throw new Error('not primary'); } });
  const r2 = await quiet(() => seedBoot.migrateCustomConnected({ AlarmContract: listing.AlarmContract, Setting: listing.Setting }));
  assert.deepStrictEqual(r2.result, { connected: 0, failed: 1 });
  assert.strictEqual(listing.calls.updateOne.length, 0);
  assert.deepStrictEqual([r2.logs.length, r2.errors.length], [0, 1]);

  const noZone = connectStub({ rows: [rows[0]], settingFail: 'timeout' });
  const r3 = await quiet(() => seedBoot.migrateCustomConnected({ AlarmContract: noZone.AlarmContract, Setting: noZone.Setting }));
  assert.deepStrictEqual(r3.result, { connected: 1, failed: 0 });
  assert.deepStrictEqual(noZone.calls.updateOne[0].update.$set['alarm.installedOn'], OCT_1, 'October 1 in the default zone too');
  assert.strictEqual(r3.errors.length, 1);
});

group('migration 4 (optional): seedBoot.upgradeTemplateDefaults');
t('calls templates.upgradeDefaults only when this build has it; failures are logged, never thrown', async () => {
  assert.deepStrictEqual(await seedBoot.upgradeTemplateDefaults({ templates: {} }), { skipped: true, reason: 'not_available' });
  assert.deepStrictEqual(await seedBoot.upgradeTemplateDefaults({ templates: { upgradeDefaults: async () => ({ upgraded: 2 }) } }), { upgraded: 2 });
  const { result, errors } = await quiet(() => seedBoot.upgradeTemplateDefaults({ templates: { upgradeDefaults: async () => { throw new Error('render failed'); } } }));
  assert.deepStrictEqual(result, { skipped: true, error: 'render failed' });
  assert.strictEqual(errors.length, 1);
});

group('boot wiring');
t('index.js main(): client keys → feature start → legacy labels → custom clients connected, after migrateAlarmDefaults; template upgrade after the seed', () => {
  const src = fs.readFileSync(path.join(SRC, 'index.js'), 'utf8');
  const main = src.slice(src.indexOf('async function main()'));
  const at = (s) => {
    const i = main.indexOf(s);
    assert.ok(i !== -1, `${s} is called in main()`);
    return i;
  };
  const order = [
    'await migrateAlarmSendWindows()',
    'await migrateAlarmDefaults()',
    'await migrateContractClients()',
    'await ensureSetupFeatureStart()',
    'await migrateLegacySetup({ startedAt: setupStart.startedAt })',
    'await migrateCustomConnected()',
    'await seedDocumentTemplates()',
    'await upgradeTemplateDefaults()',
    'await pricing.loadConfiguredPricing()',
  ].map(at);
  assert.deepStrictEqual([...order].sort((a, b) => a - b), order);
});
t('workers/index.js starts the signing-reminder and retention workers with the others', () => {
  const file = path.join(SRC, 'workers', 'index.js');
  const names = [...fs.readFileSync(file, 'utf8').matchAll(/require\('\.\/(\w+)'\)/g)].map((m) => m[1]);
  assert.ok(names.includes('signReminderWorker') && names.includes('retentionWorker'), names.join(','));
  const started = [];
  const saved = new Map();
  for (const name of names) {
    const f = path.join(SRC, 'workers', `${name}.js`);
    saved.set(f, require.cache[f]);
    const m = new Module(f, module);
    m.filename = f;
    m.loaded = true;
    m.exports = { start: () => started.push(name) };
    require.cache[f] = m;
  }
  delete require.cache[file];
  try {
    require(file).startWorkers();
  } finally {
    delete require.cache[file];
    for (const [f, prev] of saved) {
      if (prev) require.cache[f] = prev;
      else delete require.cache[f];
    }
  }
  assert.deepStrictEqual(started, names, 'every worker started once, in order');
});
// Only the shape is pinned: the signing and setup tracks fill these files, and
// calling a real start() here would leave a timer running in the test process.
t('the new routers and workers load: express routers, workers with start() and runOnce()', () => {
  for (const name of ['portalSign', 'contractSetup']) {
    const router = require(`../../routes/${name}`);
    assert.strictEqual(Object.getPrototypeOf(router), Object.getPrototypeOf(express.Router()), name);
    assert.ok(Array.isArray(router.stack), name);
  }
  for (const name of ['signReminderWorker', 'retentionWorker']) {
    const w = require(`../../workers/${name}`);
    assert.strictEqual(typeof w.start, 'function', `${name}.start`);
    assert.strictEqual(typeof w.runOnce, 'function', `${name}.runOnce`);
  }
});

module.exports = done();
