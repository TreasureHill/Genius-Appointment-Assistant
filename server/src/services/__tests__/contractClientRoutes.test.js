/**
 * The staff contract routes of the clients design (routes/contracts.js):
 * custom-client create (createKey replay, possible duplicates, send after
 * create), PATCH (a new offer drops the frozen price table; new signers on a
 * restart draft drop the copied setup), DELETE of a restart draft (the old
 * agreement and its account number come back), Start again (number moved,
 * codes copied, rollback), the Cancel dialog route (withdraw a sent agreement,
 * cancel a signed one, restart in the same step, the one cancel email),
 * monitoring live, copy received and the paper upload's required fields.
 * Plus the pure helpers those routes export.
 *
 * The real handlers run over HTTP against stubs swapped in through
 * router._deps: no database, no Stripe, no DocuSign, no email. Fictional data.
 *
 * Run: node server/src/services/__tests__/contractClientRoutes.test.js
 * (also part of npm run test:contracts).
 */
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const mongoose = require('mongoose');
const { t, group, done } = require('./contractHarness')(__filename);
const router = require('../../routes/contracts');
const pricing = require('../contracts/pricing');
const alarmAccount = require('../contracts/alarmAccount');
const { contractError } = require('../contracts/errors');

const D = (iso) => new Date(iso);
const NOW = D('2026-12-17T15:00:00Z');
const oid = () => new mongoose.Types.ObjectId();
const key = () => crypto.randomUUID();

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

group('input cleaning and planning (pure)');
t('postal codes, street names and the possible-duplicate test', () => {
  assert.strictEqual(router.normalizePostalCode('m4c1b5'), 'M4C 1B5');
  assert.strictEqual(router.normalizePostalCode(' M4C-1B5 '), 'M4C 1B5');
  assert.strictEqual(router.normalizePostalCode('90210'), '90210');
  assert.strictEqual(router.normalizeStreet('14 King Street West, Unit 2'), '14 king st w unit 2');
  assert.strictEqual(router.normalizeStreet('14 King St. W.'), '14 king st w');
  const stored = { purchasers: [{ email: 'jane@example.com' }], property: { address: '14 King St. W.', city: 'Toronto', postalCode: 'M5H1A1' } };
  const probe = (o) => ({ email: '', street: router.normalizeStreet('14 King Street West'), postal: 'M5H1A1', city: 'toronto', ...o });
  assert.strictEqual(router.isPossibleDuplicate(stored, probe({ email: 'jane@example.com', street: '' })), true, 'same signer email');
  assert.strictEqual(router.isPossibleDuplicate(stored, probe()), true, 'same street + postal code');
  assert.strictEqual(router.isPossibleDuplicate(stored, probe({ postal: 'M5H2B2' })), false);
  assert.strictEqual(router.isPossibleDuplicate(stored, probe({ postal: '' })), true, 'no postal code: the same city');
  assert.strictEqual(router.isPossibleDuplicate(stored, probe({ postal: '', city: 'ottawa' })), false);
  assert.strictEqual(router.isPossibleDuplicate(stored, probe({ street: router.normalizeStreet('16 King Street West') })), false);
});
t('createKey: 8-100 letters, digits, - or _', () => {
  assert.strictEqual(router.cleanCreateKey(' 3f1c9a52-6b7e-4f7d-9a51-0d6c2e4b8a10 '), '3f1c9a52-6b7e-4f7d-9a51-0d6c2e4b8a10');
  for (const bad of [undefined, '', 'short', 'has space in it', 'x'.repeat(101), 12345678]) {
    assert.throws(() => router.cleanCreateKey(bad), (e) => e.code === 'validation_failed' && e.field === 'createKey', String(bad));
  }
});
t('signing details: only the fields given, one line, capped; negotiatedInPerson a boolean', () => {
  assert.strictEqual(router.cleanSigningDetails(null), null);
  assert.deepStrictEqual(
    router.cleanSigningDetails({ place: ' Example sales office\nfloor 2 ', concludedBy: 'Sam Example', negotiatedInPerson: true, other: 'ignored' }),
    { place: 'Example sales office floor 2', concludedBy: 'Sam Example', negotiatedInPerson: true }
  );
  assert.strictEqual(router.cleanSigningDetails({ place: 'x'.repeat(300) }).place.length, 120);
  const field = (input) => {
    try {
      router.cleanSigningDetails(input);
    } catch (e) {
      assert.strictEqual(e.code, 'validation_failed');
      return e.field;
    }
    return null;
  };
  assert.strictEqual(field([]), 'signingDetails');
  assert.strictEqual(field({ place: 5 }), 'signingDetails.place');
  assert.strictEqual(field({ negotiatedInPerson: 'yes' }), 'signingDetails.negotiatedInPerson');
  assert.deepStrictEqual(router.EMPTY_SIGNING_DETAILS, { place: '', solicitedBy: '', negotiatedBy: '', concludedBy: '', representativeTitle: '', negotiatedInPerson: false });
});
t('offers: empty = every enabled plan; otherwise normalised (problems listed)', () => {
  pricing.resetToDefaults();
  assert.deepStrictEqual(router.cleanOffer(null), []);
  assert.deepStrictEqual(router.cleanOffer([]), []);
  assert.deepStrictEqual(router.cleanOffer([{ key: 'smart' }]), [{ key: 'smart', source: 'catalog', label: '', desc: '', unitCents: null }]);
  assert.throws(() => router.cleanOffer([{ source: 'custom', label: '' }]), (e) => e.code === 'validation_failed' && Array.isArray(e.problems) && e.problems.length === 2);
});
t('this router’s own error codes keep their HTTP status and extra fields', () => {
  assert.deepStrictEqual(router.errorResponse(contractError('possible_duplicate', 'Maybe', { contracts: [{ id: 'x' }] })), {
    status: 409,
    body: { error: 'possible_duplicate', message: 'Maybe', contracts: [{ id: 'x' }] },
  });
  const legal = router.errorResponse(contractError('statutory_refund_required', 'Law', { statutory: { rule: 'direct_cooling_off' }, required: { when: 'now', refund: 'all_payments' } }));
  assert.strictEqual(legal.status, 409);
  assert.deepStrictEqual(legal.body.required, { when: 'now', refund: 'all_payments' });
  assert.strictEqual(router.errorResponse(contractError('refund_below_agreement', 'Less', { minimum: { refund: 'unused_days' } })).body.minimum.refund, 'unused_days');
  assert.strictEqual(router.errorResponse(contractError('not_ready', 'Soon')).status, 501);
  assert.deepStrictEqual(router.errorResponse(contractError('validation_failed', 'Bad', { field: 'reason' })), { status: 400, body: { error: 'validation_failed', message: 'Bad', field: 'reason' } });
  assert.deepStrictEqual(Object.keys(router.LOCAL_ERROR_HTTP).sort(), [
    'agreement_not_published',
    'not_ready',
    'possible_duplicate',
    'refund_below_agreement',
    'statement_overflow',
    'statutory_refund_required',
  ]);
});
t('Start again options: the three flags default on (booleans only); a new household needs its purchasers to send', () => {
  const old = { signingMode: 'in_person', purchasers: [] };
  assert.deepStrictEqual(router.cleanRestartOptions({}, old), {
    keepAccountNumber: true,
    keepSetup: true,
    sameHousehold: true,
    send: false,
    signingMode: 'in_person',
    offer: undefined,
    signingDetails: {},
    purchasers: undefined,
  });
  assert.strictEqual(router.cleanRestartOptions({ keepSetup: 'no' }, old).keepSetup, true);
  assert.strictEqual(router.cleanRestartOptions({ keepAccountNumber: false }, old).keepAccountNumber, false);
  assert.strictEqual(router.cleanRestartOptions(null, old).sameHousehold, true);
  assert.throws(() => router.cleanRestartOptions({ signingMode: 'fax' }, old), (e) => e.field === 'signingMode');
  assert.throws(() => router.cleanRestartOptions({ sameHousehold: false, send: true }, old), (e) => e.code === 'validation_failed' && e.field === 'purchasers');
  const ok = router.cleanRestartOptions({ sameHousehold: false, send: true, signingMode: 'remote', purchasers: [{ name: 'Alex Sample', email: 'ALEX@example.com' }] }, old);
  assert.deepStrictEqual(ok.purchasers, [{ role: 'buyer', name: 'Alex Sample', email: 'alex@example.com', phone: '', signs: true }]);
  assert.throws(() => router.cleanRestartOptions({ purchasers: [{ name: 'Alex Sample', email: 'alex@example.com', signs: false }] }, old), (e) => e.field === 'purchasers');
  assert.deepStrictEqual(router.cleanRestartOptions({ offer: [] }, old).offer, []);
});

// A dead contract with everything Start again may carry over.
function deadFields(extra = {}) {
  return {
    status: 'voided',
    isCurrent: true,
    envelope: { status: 'voided', id: 'env-old' },
    clientType: 'custom',
    clientKey: 'client:example-household',
    lot: null,
    project: null,
    property: { address: '14 King Street West', city: 'Toronto', province: 'ON', postalCode: 'M5H 1A1' },
    purchasers: [{ role: 'buyer', name: 'Jane Example', email: 'jane@example.com', phone: '416-555-0100', signs: true, recipientId: '1', signStatus: 'declined' }],
    signingMode: 'remote',
    signingDetails: { place: 'Old office', concludedBy: 'Sam Example' },
    offer: [
      { key: 'basic', source: 'catalog', label: '', desc: '', unitCents: null },
      { key: 'c_ab12cd', source: 'custom', label: 'Cottage plan', desc: 'Seasonal', unitCents: 2750 },
    ],
    notes: 'Side door',
    termsVersion: '2026-06',
    billing: { status: 'none', customerId: 'cus_old' },
    alarm: {
      accountNumber: 'GA-1001',
      system: { panelModel: 'Panel X', keypads: 2 },
      installationStatus: 'installed',
      installedOn: D('2026-11-01T12:00:00Z'),
      installedBy: 'Installer Example',
      installNotes: 'Basement panel',
      users: [{ name: 'Jane Example', type: 'master', purchaserIndex: 0 }],
      callList: [{ name: 'Sam Neighbour', relationship: 'Neighbour', phone: '416-555-0101', email: 'sam@example.com', hasKeys: true }],
      codesVersion: 2,
      codesGeneratedAt: D('2026-11-01T12:00:00Z'),
      codesSource: 'homeowner',
      setup: { status: 'submitted' },
    },
    ...extra,
  };
}

t('restartPlan: the same household keeps its PIN holders, contacts (to confirm), saved card customer and number; signing details start blank', () => {
  const old = { _id: oid(), number: 'GA-2026-00050', ...deadFields() };
  const opts = router.cleanRestartOptions({}, old);
  const p = router.restartPlan(old, opts, { termsVersion: '2026-12', by: 'staff.example', now: NOW });
  assert.strictEqual(p.keepSetup, true);
  assert.strictEqual(p.moveNumber, 'GA-1001');
  assert.deepStrictEqual(p.warnings, []);
  const f = p.fields;
  assert.strictEqual(f.clientType, 'custom');
  assert.strictEqual(f.clientKey, 'client:example-household');
  assert.strictEqual(f.regeneratedFrom, old._id);
  assert.deepStrictEqual(f.purchasers, [{ role: 'buyer', name: 'Jane Example', email: 'jane@example.com', phone: '416-555-0100', signs: true }]);
  assert.deepStrictEqual(f.signingDetails, router.EMPTY_SIGNING_DETAILS);
  assert.deepStrictEqual(f.offer, old.offer);
  assert.strictEqual(f.termsVersion, '2026-12');
  assert.strictEqual(f.notes, 'Side door');
  assert.strictEqual(f.createdBy, 'staff.example');
  assert.deepStrictEqual(f.alarm.system, { panelModel: 'Panel X', keypads: 2 });
  assert.strictEqual(f.alarm.installedBy, 'Installer Example');
  assert.deepStrictEqual(f.alarm.users, [{ name: 'Jane Example', type: 'master', purchaserIndex: 0 }]);
  assert.deepStrictEqual(f.alarm.callList, old.alarm.callList);
  assert.strictEqual(f.alarm.accountNumber, 'GA-1001');
  assert.strictEqual(f.alarm.accountAssignedAt, NOW);
  assert.deepStrictEqual(f.alarm.setup, { status: 'needs_confirmation' });
  assert.deepStrictEqual(f.billing, { customerId: 'cus_old' });
  assert.ok(!('number' in f));
});
t('restartPlan: changed signers, purged secrets or a new household copy no setup; no number when not kept', () => {
  const old = { _id: oid(), number: 'GA-2026-00051', ...deadFields() };
  const changed = router.restartPlan(old, router.cleanRestartOptions({ purchasers: [{ name: 'Jane Example', email: 'jane.new@example.com' }] }, old));
  assert.strictEqual(changed.keepSetup, false);
  assert.deepStrictEqual(changed.fields.alarm.callList, []);
  // R1-02 / R2-01: new signers are a new household, whatever the option said:
  // no PIN holders and never the previous household's Stripe customer.
  assert.strictEqual(changed.household, false);
  assert.deepStrictEqual(changed.fields.alarm.users, []);
  assert.ok(!('billing' in changed.fields), 'new signers never inherit the saved card customer');
  assert.deepStrictEqual(changed.warnings, ['The signers changed, so the emergency contacts, codes, PIN holders and saved payment details were not copied']);
  // Nothing of theirs to lose: no warning.
  const bare = router.restartPlan({ ...old, billing: { status: 'none' }, alarm: { ...old.alarm, users: [] } }, router.cleanRestartOptions({ keepSetup: false, purchasers: [{ name: 'Jane Example', email: 'jane.new@example.com' }] }, old));
  assert.deepStrictEqual(bare.warnings, []);
  const purged = router.restartPlan({ ...old, alarm: { ...old.alarm, setup: { status: '', purgedAt: D('2026-12-01T00:00:00Z') } } }, router.cleanRestartOptions({}, old));
  assert.strictEqual(purged.keepSetup, false);
  assert.match(purged.warnings[0], /deleted after it ended/);
  const stranger = router.restartPlan(old, router.cleanRestartOptions({ sameHousehold: false, keepAccountNumber: false, purchasers: [{ name: 'Alex Sample', email: 'alex@example.com' }] }, old));
  assert.strictEqual(stranger.keepSetup, false);
  assert.deepStrictEqual(stranger.warnings, []);
  assert.deepStrictEqual(stranger.fields.alarm.users, []);
  assert.deepStrictEqual(stranger.fields.alarm.callList, []);
  assert.ok(!('billing' in stranger.fields), 'a new household never inherits the saved card customer');
  assert.ok(!stranger.fields.alarm.setup);
  assert.strictEqual(stranger.moveNumber, '');
  assert.strictEqual(stranger.fields.alarm.accountNumber, '');
  assert.strictEqual(stranger.fields.alarm.accountAssignedAt, null);
  // A lot contract stored before household keys existed gets its lot key.
  const lot = oid();
  const legacy = router.restartPlan({ ...old, clientType: undefined, clientKey: undefined, lot }, router.cleanRestartOptions({ offer: [] }, old));
  assert.strictEqual(legacy.fields.clientKey, `lot:${lot}`);
  assert.strictEqual(legacy.fields.clientType, 'lot');
  assert.deepStrictEqual(legacy.fields.offer, []);
});
t('staffDay: a day staff enter, never in the future or before the signing day (a day of slack)', () => {
  const o = { now: NOW, field: 'receivedOn', label: 'The day the copy was given', signedAt: D('2026-12-10T12:00:00Z') };
  assert.strictEqual(router.staffDay('', o), NOW);
  assert.strictEqual(router.staffDay('2026-12-17', o), NOW, 'today: the exact time');
  assert.strictEqual(router.staffDay('2026-12-15', o).toISOString(), '2026-12-15T12:00:00.000Z');
  assert.strictEqual(router.staffDay('2026-12-18', o).toISOString(), '2026-12-18T12:00:00.000Z', 'time zones: tomorrow in UTC is allowed');
  assert.strictEqual(router.staffDay('2026-12-09', o).toISOString(), '2026-12-09T12:00:00.000Z');
  const fail = (v, extra = {}) => {
    try {
      router.staffDay(v, { ...o, ...extra });
    } catch (e) {
      assert.strictEqual(e.code, 'validation_failed');
      assert.strictEqual(e.field, 'receivedOn');
      return e.message;
    }
    return null;
  };
  assert.match(fail('', { required: true }), /Enter the day the copy was given/);
  assert.match(fail('2026-12-19'), /cannot be in the future/);
  assert.match(fail('2026-12-08'), /before the agreement was signed/);
  assert.match(fail('2026-02-31'), /not a valid date/);
  assert.match(fail('soon'), /not a valid date/);
});
t('a restart draft carrying the old household setup, and what new signers lose', () => {
  assert.strictEqual(router.hasCopiedSetup({ regeneratedFrom: oid(), alarm: { callList: [{ name: 'Sam Neighbour' }] } }), true);
  assert.strictEqual(router.hasCopiedSetup({ regeneratedFrom: oid(), alarm: { users: [{ name: 'Jane Example' }] } }), true);
  assert.strictEqual(router.hasCopiedSetup({ regeneratedFrom: oid(), alarm: { codesVersion: 1 } }), true);
  assert.strictEqual(router.hasCopiedSetup({ alarm: { callList: [{ name: 'Sam Neighbour' }] } }), false, 'not a restart');
  assert.strictEqual(router.hasCopiedSetup({ regeneratedFrom: oid(), alarm: {} }), false);
  assert.strictEqual(router.sameSignerEmails([{ email: 'A@example.com' }, { email: 'b@example.com', signs: false }], [{ email: 'a@example.com' }]), true);
  assert.strictEqual(router.sameSignerEmails([{ email: 'a@example.com' }], [{ email: 'c@example.com' }]), false);
  assert.deepStrictEqual(router.DROPPED_SETUP_SET, {
    'alarm.callList': [],
    'alarm.users': [],
    'alarm.codesVersion': 0,
    'alarm.codesGeneratedAt': null,
    'alarm.codesSource': '',
    'alarm.codesViewedAt': null,
    'alarm.codesViewedBy': '',
    'alarm.setup.status': '',
  });
});
t('alarm defaults: a custom client gets PIN holders and contacts from its purchasers, never the builder install defaults (§1.4)', () => {
  const setting = { alarm: { install: { panelModel: 'Builder Panel', connection: 'cellular', installerName: 'Builder Installer' } } };
  const purchasers = [{ name: 'Jane Example', phone: '416-555-0100' }];
  const lotSet = alarmAccount.alarmDefaultsFor({ clientType: 'lot', purchasers, alarm: { installationStatus: 'installed' } }, setting);
  assert.strictEqual(lotSet['alarm.system.panelModel'], 'Builder Panel');
  assert.strictEqual(lotSet['alarm.installedBy'], 'Builder Installer');
  const customSet = alarmAccount.alarmDefaultsFor({ clientType: 'custom', purchasers, alarm: { installationStatus: 'installed' } }, setting);
  assert.ok(!Object.keys(customSet).some((k) => k.startsWith('alarm.system.') || k === 'alarm.installedBy'), Object.keys(customSet).join(', '));
  assert.strictEqual(customSet['alarm.users'].length, 1);
  assert.deepStrictEqual(customSet['alarm.callList'], [{ name: 'Jane Example', relationship: '', phone: '416-555-0100' }]);
});

group('codes: the two helpers Start again and setup use (services/contracts/codes.js)');
t('generateCodes({exclude}): a PIN the household could guess (phone ending, street number) is drawn again; junk entries are ignored', () => {
  const codes = require('../contracts/codes');
  // PIN draws (max 10000) come from the queue; phrase picks count up.
  const rngFrom = (pins) => {
    const queue = [...pins];
    let n = 0;
    return (max) => (max === 10000 ? queue.shift() : (n += 1) % max);
  };
  for (const pin of ['2581', '4702', '3691']) assert.strictEqual(codes.isWeakPin(pin), false, `${pin} is a strong PIN`);
  const purchasers = [{ name: 'Jane Example', phone: '416-555-3691' }];
  const plain = codes.generateCodes({ purchasers, rng: rngFrom([3691, 2581]) });
  assert.deepStrictEqual([plain.pins[0].pin, plain.duressPin], ['3691', '2581'], 'without exclude the first draw is kept');
  const guarded = codes.generateCodes({ purchasers, rng: rngFrom([3691, 2581, 3691, 4702]), exclude: new Set(['3691', 'abcd', '12345']) });
  assert.deepStrictEqual([guarded.pins[0].pin, guarded.duressPin], ['2581', '4702'], 'the excluded PIN is redrawn for the user and the duress PIN');
  assert.notStrictEqual(guarded.passcode, guarded.duressPhrase);
  for (const exclude of [null, 42, ['3691x']]) {
    assert.strictEqual(codes.generateCodes({ purchasers, rng: rngFrom([3691, 2581]), exclude }).pins[0].pin, '3691', `exclude ${JSON.stringify(exclude)} bans nothing`);
  }
});
t('copySecret: a byte copy of the sealed codes into {contract: new, version: 1} that opens like the original; nothing when the source has no codes', async () => {
  const codes = require('../contracts/codes');
  const saved = codes._deps.AlarmSecret;
  const store = new Map();
  const writes = [];
  codes._deps.AlarmSecret = () => ({
    findOne: (q) => ({ lean: async () => store.get(String(q.contract)) || null }),
    findOneAndUpdate: async (filter, update, opts) => {
      writes.push({ filter, update, opts });
      const row = { ...(store.get(String(filter.contract)) || {}), ...update.$setOnInsert, ...update.$set };
      store.set(String(filter.contract), row);
      return row;
    },
  });
  try {
    const testKey = 'example-test-key-not-a-secret';
    const sealed = codes.secretBox.encrypt(JSON.stringify({ passcode: 'blue harbour', duressPin: '2581' }), testKey);
    const from = oid();
    const to = oid();
    store.set(String(from), { contract: from, box: sealed, version: 3, createdBy: 'staff.example' });
    assert.deepStrictEqual(await codes.copySecret(from, { _id: to }, { createdBy: 'manager.example' }), { copied: true, version: 1 });
    const copy = store.get(String(to));
    assert.strictEqual(copy.box, sealed, 'the same sealed box, byte for byte');
    assert.deepStrictEqual([String(copy.contract), copy.version, copy.createdBy], [String(to), 1, 'manager.example']);
    assert.deepStrictEqual(JSON.parse(codes.secretBox.decrypt(copy.box, testKey)), { passcode: 'blue harbour', duressPin: '2581' }, 'no associated data binds it to the old contract');
    assert.deepStrictEqual(writes[0].opts, { upsert: true, new: true });
    assert.strictEqual(store.get(String(from)).version, 3, 'the source is untouched');
    // No codes on the source (never drawn, or purged): nothing is written.
    assert.deepStrictEqual(await codes.copySecret(oid(), to), { copied: false });
    assert.strictEqual(writes.length, 1);
  } finally {
    codes._deps.AlarmSecret = saved;
  }
});

// ---------------------------------------------------------------------------
// HTTP: the real handlers over stubs
// ---------------------------------------------------------------------------

// Tiny Mongo-ish matcher: dotted paths through arrays, $in / $ne / $or,
// RegExp values, null = missing.
function getPath(o, p) {
  return p.split('.').reduce((v, k) => {
    if (v == null) return undefined;
    if (Array.isArray(v) && !/^\d+$/.test(k)) return v.map((x) => (x == null ? undefined : x[k]));
    return v[k];
  }, o);
}
const norm = (v) => (v instanceof mongoose.Types.ObjectId ? String(v) : v instanceof Date ? v.getTime() : v);
const eq = (a, b) => (b === null ? a == null : norm(a) === norm(b));
function matchCond(val, cond) {
  if (cond instanceof RegExp) return (Array.isArray(val) ? val : [val]).some((x) => typeof x === 'string' && cond.test(x));
  if (cond && typeof cond === 'object' && !(cond instanceof Date) && !(cond instanceof mongoose.Types.ObjectId)) {
    return Object.entries(cond).every(([op, arg]) => {
      switch (op) {
        case '$in': return arg.some((x) => matchCond(val, x));
        case '$ne': return !matchCond(val, arg);
        case '$exists': return arg ? val !== undefined : val === undefined;
        default: throw new Error(`fake: unsupported operator ${op}`);
      }
    });
  }
  if (Array.isArray(val)) return val.some((x) => eq(x, cond));
  return eq(val, cond);
}
function matches(doc, filter) {
  return Object.entries(filter).every(([k, cond]) => {
    if (k === '$or') return cond.some((f) => matches(doc, f));
    return matchCond(getPath(doc, k), cond);
  });
}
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
function unsetPath(o, p) {
  const ks = p.split('.');
  const parent = ks.slice(0, -1).reduce((v, k) => (v == null ? undefined : v[k]), o);
  if (parent && typeof parent === 'object') delete parent[ks[ks.length - 1]];
}

const db = { contracts: [] };
const rec = {};
const hooks = {};
let seq = 100;
const nextNumber = () => `GA-2026-${String((seq += 1)).padStart(5, '0')}`;
function reset() {
  db.contracts.length = 0;
  for (const k of ['saves', 'updates', 'events', 'sends', 'voids', 'cancels', 'cancelEmails', 'copies', 'emails', 'manual', 'lotUpdates', 'secretDeletes', 'eventDeletes', 'previews', 'invites', 'paymentMoves']) rec[k] = [];
  for (const k of Object.keys(hooks)) delete hooks[k];
}
const rowOf = (c) => db.contracts.find((x) => String(x._id) === String(c._id || c));
const eventsOf = (type) => rec.events.filter((e) => e.type === type);

function addContract(extra = {}) {
  const c = {
    _id: oid(),
    number: nextNumber(),
    clientType: 'custom',
    clientKey: '',
    lot: null,
    project: null,
    isCurrent: true,
    status: 'draft',
    envelope: {},
    billing: { status: 'none' },
    purchasers: [{ role: 'buyer', name: 'Jane Example', email: 'jane@example.com', phone: '416-555-0100', signs: true }],
    property: { address: '14 King Street West', city: 'Toronto', postalCode: 'M5H 1A1' },
    signingMode: 'remote',
    createdAt: new Date(),
    ...extra,
  };
  if (!c.clientKey) c.clientKey = c.lot ? `lot:${c.lot}` : `client:${c._id}`;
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
    for (const k of Object.keys(u.$unset || {})) unsetPath(d, k);
    return { matchedCount: 1, modifiedCount: 1 };
  },
  deleteOne: async (f) => {
    const i = db.contracts.findIndex((r) => matches(r, f));
    if (i < 0) return { deletedCount: 0 };
    db.contracts.splice(i, 1);
    return { deletedCount: 1 };
  },
};
const SETTING = {
  alarm: {
    offerDefaults: ['basic'],
    defaultSigningMode: 'remote',
    termsVersion: '2026-12',
    brand: { companyName: 'Example Alarm Co' },
  },
};
const stubs = {
  AlarmContract: () => fakeContracts,
  AlarmSecret: () => ({
    deleteOne: async (f) => {
      rec.secretDeletes.push(String(f.contract));
      return { deletedCount: 1 };
    },
  }),
  ContractDocument: () => ({ deleteMany: async () => ({ deletedCount: 0 }) }),
  ContractEvent: () => ({
    deleteMany: async (f) => {
      rec.eventDeletes.push(String(f.contract));
      return { deletedCount: 0 };
    },
  }),
  Lot: () => ({
    updateOne: async (f, u) => {
      rec.lotUpdates.push({ filter: clone(f), update: clone(u) });
      return { matchedCount: 1, modifiedCount: 1 };
    },
  }),
  Setting: () => ({ getSingleton: async () => clone(SETTING) }),
  billing: () => ({
    cancelPreview: async (id, opts) => {
      rec.previews.push({ id: String(id), opts });
      return { status: rowOf(id).status, initiatedBy: opts.initiatedBy };
    },
    cancelContract: async (id, input, opts) => {
      rec.cancels.push({ id: String(id), input: clone(input), opts });
      if (hooks.cancelError) throw hooks.cancelError;
      const d = rowOf(id);
      d.status = 'canceled';
      d.billing = { ...d.billing, status: 'canceled' };
      return {
        contract: clone(d),
        refund: { ok: true, kind: input.refund || 'none', cents: 0, status: '', ids: [], message: '' },
        email: opts.sendEmail ? { ok: true } : null,
        voidedInvoices: [],
        warnings: ['Stripe sync failed (the webhook will catch up): test'],
      };
    },
    sendCancelEmail: async (id, opts) => {
      rec.cancelEmails.push({ id: String(id), opts });
      return hooks.cancelEmailResult || { ok: true };
    },
    movePaymentsToReplaced: async (draft, opts) => {
      rec.paymentMoves.push({ id: String(draft._id), from: String(draft.regeneratedFrom), opts });
      return hooks.paymentsMoved || 0;
    },
  }),
  envelopeSync: () => ({
    sendContract: async (id, opts) => {
      rec.sends.push({ id: String(id), opts });
      if (hooks.sendError) throw hooks.sendError;
      const d = rowOf(id);
      d.status = 'sent';
      d.envelope = { ...d.envelope, status: 'sent' };
    },
    voidContract: async (id, opts) => {
      rec.voids.push({ id: String(id), ...opts });
      const d = rowOf(id);
      d.status = 'voided';
      d.envelope = { ...d.envelope, status: 'voided' };
    },
    inviteWithCopy: async (contract, opts) => {
      rec.invites.push({ id: String(contract._id), opts });
      return hooks.inviteResult || { sent: 1, results: [{ email: 'jane@example.com', ok: true, attached: true, messageId: 'msg-1' }] };
    },
    completeManualSigned: async (id, opts) => {
      const d = rowOf(id);
      rec.manual.push({ id: String(id), opts, seen: clone({ companySigner: d.companySigner, copyReceivedAt: d.documents && d.documents.copyReceivedAt }) });
      if (hooks.manualError) throw hooks.manualError;
      d.status = 'awaiting_payment';
      d.envelope = { ...d.envelope, status: 'completed' };
    },
  }),
  codes: () => ({
    copySecret: async (from, to, opts) => {
      rec.copies.push({ from: String(from), to: String(to), opts });
      return hooks.copyResult || { copied: true, version: 1 };
    },
  }),
  emails: () => ({
    sendContractEmail: async (a) => {
      rec.emails.push({ kind: a.kind, data: a.data, contractId: String(a.contract._id) });
      if (hooks.emailError) throw hooks.emailError;
      return { ok: true };
    },
  }),
  logContractEvent: async (ev) => {
    const c = ev.contract;
    rec.events.push({
      type: ev.type,
      contract: String((c && c._id) || c),
      meta: clone(ev.meta),
      message: ev.message,
      mirror: ev.mirror,
      actorName: ev.actorName,
      toStatus: ev.toStatus,
    });
    return ev;
  },
  saveContract: async (fields) => {
    rec.saves.push(clone(fields));
    if (hooks.saveError) {
      const e = hooks.saveError;
      delete hooks.saveError;
      if (typeof e === 'function') return e(fields);
      throw e;
    }
    const doc = { status: 'draft', isCurrent: true, envelope: {}, billing: { status: 'none' }, ...clone(fields), _id: oid(), createdAt: new Date() };
    if (!doc.clientKey) doc.clientKey = doc.lot ? `lot:${doc.lot}` : `client:${doc._id}`;
    db.contracts.push(doc);
    return clone(doc);
  },
  allocateNumber: async () => nextNumber(),
  detail: async (id) => ({ contract: clone(rowOf(id)) || null }),
  now: () => NOW,
};

const savedDeps = { ...router._deps };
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
  return { status: res.status, json };
}
const clientBody = (o = {}) => ({
  createKey: key(),
  client: {
    purchasers: [{ name: 'Jane Example', email: 'jane.custom@example.com', phone: '416-555-0100' }],
    property: { address: '22 Example Road', city: 'Kingston', province: 'on', postalCode: 'k7l3n6' },
  },
  ...o,
});

group('routes over HTTP (stubbed collaborators)');
t('setup', async () => {
  pricing.resetToDefaults();
  Object.assign(router._deps, stubs);
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = { username: 'staff.example', role: 'admin' };
    next();
  });
  app.use('/api/contracts', router);
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api/contracts`;
});

t('POST / custom client: the client, its address, a signer and the createKey are required', async () => {
  reset();
  const field = async (body) => {
    const r = await call('POST', '', body);
    assert.strictEqual(r.status, 400, JSON.stringify(r.json));
    return r.json.field;
  };
  assert.strictEqual(await field(clientBody({ client: 'Jane Example' })), 'client');
  assert.strictEqual(await field(clientBody({ createKey: 'x' })), 'createKey');
  assert.strictEqual(await field(clientBody({ client: { ...clientBody().client, property: { address: '22 Example Road' } } })), 'client.property.city');
  assert.strictEqual(await field(clientBody({ client: { ...clientBody().client, property: { city: 'Kingston' } } })), 'client.property.address');
  assert.strictEqual(
    await field(clientBody({ client: { ...clientBody().client, purchasers: [{ name: 'Jane Example', email: 'jane.custom@example.com', signs: false }] } })),
    'client.purchasers'
  );
  assert.strictEqual(await field(clientBody({ offer: [{ key: 'nope' }] })), 'offer.0.key');
  assert.strictEqual(rec.saves.length, 0);
});

t('POST / custom client: created once per createKey (a replay answers the same contract), the address cleaned, plans from the Settings defaults', async () => {
  reset();
  const body = clientBody({ signingDetails: { place: 'Client home', negotiatedInPerson: true }, notes: 'Dog on site' });
  const r = await call('POST', '', body);
  assert.strictEqual(r.status, 201, JSON.stringify(r.json));
  assert.strictEqual(rec.saves.length, 1);
  const saved = rec.saves[0];
  assert.strictEqual(saved.clientType, 'custom');
  assert.strictEqual(saved.lot, null);
  assert.strictEqual(saved.project, null);
  assert.strictEqual(saved.createKey, body.createKey);
  assert.deepStrictEqual(saved.property, { projectName: '', model: '', lotNumber: '', closingDate: null, province: 'ON', postalCode: 'K7L 3N6', address: '22 Example Road', city: 'Kingston' });
  assert.deepStrictEqual(saved.purchasers, [{ role: 'buyer', name: 'Jane Example', email: 'jane.custom@example.com', phone: '416-555-0100', signs: true }]);
  assert.deepStrictEqual(saved.offer, [{ key: 'basic', source: 'catalog', label: '', desc: '', unitCents: null }]);
  assert.deepStrictEqual(saved.signingDetails, { ...router.EMPTY_SIGNING_DETAILS, place: 'Client home', negotiatedInPerson: true });
  assert.strictEqual(saved.termsVersion, '2026-12');
  assert.strictEqual(saved.createdBy, 'staff.example');
  assert.strictEqual(saved.notes, 'Dog on site');
  const created = eventsOf('created')[0];
  assert.deepStrictEqual(created.meta, { clientType: 'custom', duplicateConfirmed: false });
  assert.strictEqual(created.toStatus, 'draft');
  assert.match(created.message, /22 Example Road, Kingston \(custom client, remote signing\)/);
  assert.strictEqual(r.json.contract.number, saved.number);
  assert.ok(!('send' in r.json));
  const again = await call('POST', '', body);
  assert.strictEqual(again.status, 200);
  assert.strictEqual(again.json.replayed, true);
  assert.strictEqual(again.json.contract._id, r.json.contract._id);
  assert.strictEqual(rec.saves.length, 1, 'never created twice');
  assert.strictEqual(eventsOf('created').length, 1);
});

t('POST / custom client: a possible duplicate (same signer email, or the same street and postal code) → 409 with the contracts; confirmDuplicate goes ahead', async () => {
  reset();
  const existing = addContract({ status: 'active', purchasers: [{ role: 'buyer', name: 'Jane Example', email: 'jane@example.com' }], property: { address: '14 King St. W.', city: 'Toronto', postalCode: 'M5H1A1' } });
  addContract({ status: 'voided', isCurrent: false, purchasers: [{ role: 'buyer', name: 'Jane Example', email: 'jane@example.com' }] });
  const janeAgain = (o = {}) => ({ createKey: key(), client: { purchasers: [{ name: 'Jane Example', email: 'Jane@Example.com' }], property: { address: '99 Other Avenue', city: 'Ottawa' } }, ...o });
  let r = await call('POST', '', janeAgain());
  assert.strictEqual(r.status, 409);
  assert.strictEqual(r.json.error, 'possible_duplicate');
  assert.deepStrictEqual(r.json.contracts, [{ id: String(existing._id), number: existing.number, status: 'active', clientType: 'custom', propertyLabel: '14 King St. W., Toronto' }]);
  r = await call('POST', '', { createKey: key(), client: { purchasers: [{ name: 'Alex Sample', email: 'alex@example.com' }], property: { address: '14 King Street West', city: 'Toronto', postalCode: 'm5h 1a1' } } });
  assert.strictEqual(r.status, 409, 'the same street written another way, same postal code');
  assert.strictEqual(r.json.contracts[0].id, String(existing._id));
  r = await call('POST', '', { createKey: key(), client: { purchasers: [{ name: 'Alex Sample', email: 'alex@example.com' }], property: { address: '16 King Street West', city: 'Toronto', postalCode: 'M5H 1A1' } } });
  assert.strictEqual(r.status, 201, 'a neighbour with the same postal code is not a duplicate');
  assert.strictEqual(rec.saves.length, 1);
  r = await call('POST', '', janeAgain({ confirmDuplicate: true }));
  assert.strictEqual(r.status, 201);
  assert.strictEqual(eventsOf('created').pop().meta.duplicateConfirmed, true);
});

t('POST / custom client with send: the draft stands whatever happens; send {ok} or {ok:false, error, message}; paper is never sent', async () => {
  reset();
  let r = await call('POST', '', clientBody({ send: true }));
  assert.strictEqual(r.status, 201);
  assert.deepStrictEqual(r.json.send, { ok: true });
  assert.deepStrictEqual(rec.sends.map((s) => s.id), [r.json.contract._id]);
  // The signed-in staff user goes with the send (the countersigner of a direct agreement, §7.4).
  assert.deepStrictEqual(rec.sends[0].opts, { user: 'staff.example', staff: { name: 'staff.example', email: '', userId: '' } });
  hooks.sendError = contractError('agreement_not_published', 'Publish the new agreement in Settings before sending to a custom client');
  r = await call('POST', '', clientBody({ send: true, client: { purchasers: [{ name: 'Alex Sample', email: 'alex@example.com' }], property: { address: '5 Sample Lane', city: 'Guelph' } } }));
  assert.strictEqual(r.status, 201);
  assert.deepStrictEqual(r.json.send, { ok: false, error: 'agreement_not_published', message: 'Publish the new agreement in Settings before sending to a custom client' });
  assert.strictEqual(r.json.contract.status, 'draft');
  delete hooks.sendError;
  r = await call('POST', '', clientBody({ send: true, signingMode: 'paper', client: { purchasers: [{ name: 'Riley Example' }], property: { address: '7 Paper Street', city: 'Barrie' } } }));
  assert.strictEqual(r.status, 201);
  assert.ok(!('send' in r.json));
  assert.strictEqual(rec.sends.length, 2);
});

t('POST / custom client: two submits racing past the lookup → the unique createKey index answers the first one’s contract', async () => {
  reset();
  const body = clientBody();
  let winner = null;
  hooks.saveError = (fields) => {
    winner = addContract({ createKey: fields.createKey, number: 'GA-2026-09999' });
    throw Object.assign(new Error('E11000 duplicate key error collection: alarmcontracts index: unique_create_key'), { code: 11000, keyPattern: { createKey: 1 } });
  };
  const r = await call('POST', '', body);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.replayed, true);
  assert.strictEqual(r.json.contract._id, String(winner._id));
  assert.strictEqual(eventsOf('created').length, 0);
});

t('PATCH a draft offer: plans cleaned, the frozen price table dropped, offer_updated logged; a sent agreement keeps its plans', async () => {
  reset();
  const c = addContract({ priceTable: [{ package: 'basic', unitCents: 2499 }], priceTableAt: NOW });
  const r = await call('PATCH', `/${c._id}`, { offer: [{ key: 'basic' }, { source: 'custom', label: 'Cottage plan', unitCents: 2750 }] });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  const u = rec.updates.find((x) => String(x.filter._id) === String(c._id));
  assert.strictEqual(u.filter.status, 'draft');
  assert.strictEqual(u.filter['envelope.sendClaimedAt'], null);
  assert.deepStrictEqual(u.update.$unset, { priceTable: '', priceTableAt: '' });
  const row = rowOf(c);
  assert.ok(!('priceTable' in row) && !('priceTableAt' in row));
  assert.strictEqual(row.offer.length, 2);
  assert.match(row.offer[1].key, /^c_[a-z0-9]{6}$/);
  const ev = eventsOf('offer_updated')[0];
  assert.deepStrictEqual(ev.meta, { keys: ['basic', row.offer[1].key], custom: 1 });
  assert.match(ev.message, /^Plans offered: Basic Monitoring, Cottage plan$/);
  // An invalid offer is refused with the problems listed.
  const bad = await call('PATCH', `/${c._id}`, { offer: [{ source: 'custom', label: '' }] });
  assert.strictEqual(bad.status, 400);
  assert.strictEqual(bad.json.error, 'validation_failed');
  assert.ok(Array.isArray(bad.json.problems));
  // Sent: no plan changes, but notes still save.
  const sentOne = addContract({ status: 'sent', envelope: { status: 'sent' } });
  assert.strictEqual((await call('PATCH', `/${sentOne._id}`, { offer: [{ key: 'basic' }] })).status, 409);
  const notes = await call('PATCH', `/${sentOne._id}`, { notes: 'Call after 5' });
  assert.strictEqual(notes.status, 200);
  assert.strictEqual(rowOf(sentOne).notes, 'Call after 5');
  // A custom client keeps a street and a city.
  const noCity = await call('PATCH', `/${c._id}`, { property: { city: '' } });
  assert.strictEqual(noCity.status, 400);
  assert.strictEqual(noCity.json.field, 'property.city');
});

t('PATCH new signers on a restart draft drop the copied contacts, PIN holders and codes (and the copied AlarmSecret)', async () => {
  reset();
  const draft = addContract({
    regeneratedFrom: oid(),
    alarm: {
      callList: [{ name: 'Sam Neighbour', phone: '416-555-0101' }],
      users: [{ name: 'Jane Example', type: 'master' }],
      codesVersion: 1,
      codesSource: 'homeowner',
      setup: { status: 'needs_confirmation' },
    },
  });
  // The same signer (email in another case), a new phone: nothing dropped.
  let r = await call('PATCH', `/${draft._id}`, { purchasers: [{ name: 'Jane Example', email: 'JANE@example.com', phone: '416-555-0199' }] });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(rowOf(draft).alarm.callList.length, 1);
  assert.deepStrictEqual(rec.secretDeletes, []);
  // A different household.
  r = await call('PATCH', `/${draft._id}`, { purchasers: [{ name: 'Alex Sample', email: 'alex@example.com' }] });
  assert.strictEqual(r.status, 200);
  const row = rowOf(draft);
  assert.deepStrictEqual(row.alarm.callList, []);
  assert.deepStrictEqual(row.alarm.users, []);
  assert.strictEqual(row.alarm.codesVersion, 0);
  assert.strictEqual(row.alarm.codesSource, '');
  assert.strictEqual(row.alarm.setup.status, '');
  assert.deepStrictEqual(rec.secretDeletes, [String(draft._id)]);
  assert.deepStrictEqual(eventsOf('setup_dropped_new_household')[0].meta, { contacts: 1, users: 1, codes: true });
  assert.ok(!eventsOf('updated').pop().meta.fields.some((f) => f.startsWith('alarm.')));
});

t('PATCH new signers on a restart draft: the previous household\'s Stripe customer is not kept (R1-02, R2-01)', async () => {
  reset();
  const draft = addContract({ regeneratedFrom: oid(), billing: { status: 'none', customerId: 'cus_previous' } });
  // The same signers: the customer stays (their saved card).
  let r = await call('PATCH', `/${draft._id}`, { purchasers: [{ name: 'Jane Example', email: 'jane@example.com', phone: '416-555-0199' }] });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(rowOf(draft).billing.customerId, 'cus_previous');
  assert.strictEqual(eventsOf('admin_action').length, 0);
  // New signers: dropped, and the history says so.
  r = await call('PATCH', `/${draft._id}`, { purchasers: [{ name: 'Alex Sample', email: 'alex@example.com' }] });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(rowOf(draft).billing.customerId, '');
  const ev = eventsOf('admin_action');
  assert.strictEqual(ev.length, 1);
  assert.deepStrictEqual(ev[0].meta, { kind: 'customer_not_shared', previousCustomerId: 'cus_previous' });
  assert.match(ev[0].message, /saved payment details are not used/);
  assert.ok(!eventsOf('updated').pop().meta.fields.some((f) => f.startsWith('billing.')));
  // Not a restart (the customer is this draft's own), or a subscription
  // already running on it: left alone.
  const own = addContract({ billing: { status: 'none', customerId: 'cus_own' } });
  await call('PATCH', `/${own._id}`, { purchasers: [{ name: 'Alex Sample', email: 'alex@example.com' }] });
  assert.strictEqual(rowOf(own).billing.customerId, 'cus_own');
});

t('DELETE a restart draft: the previous agreement is current again with its account number; the copied codes go too', async () => {
  reset();
  const lot = oid();
  const old = addContract({ clientType: 'lot', lot, status: 'voided', isCurrent: false, alarm: { accountNumber: '', previousAccountNumber: 'GA-1001' } });
  const draft = addContract({ clientType: 'lot', lot, regeneratedFrom: old._id, alarm: { accountNumber: 'GA-1001' } });
  rowOf(old).replacedBy = draft._id;
  const r = await call('DELETE', `/${draft._id}`);
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.deepStrictEqual(r.json, { ok: true, deleted: String(draft._id), restored: String(old._id), accountNumberRestored: 'GA-1001' });
  assert.strictEqual(rowOf(draft), undefined);
  const back = rowOf(old);
  assert.strictEqual(back.isCurrent, true);
  assert.strictEqual(back.replacedBy, null);
  assert.strictEqual(back.alarm.accountNumber, 'GA-1001');
  assert.strictEqual(back.alarm.previousAccountNumber, '');
  assert.deepStrictEqual(rec.secretDeletes, [String(draft._id)]);
  assert.deepStrictEqual(rec.eventDeletes, [String(draft._id)]);
  const ev = eventsOf('admin_action')[0];
  assert.strictEqual(ev.contract, String(old._id));
  assert.deepStrictEqual(ev.meta, { kind: 'restart_deleted', draft: String(draft._id), accountNumber: 'GA-1001' });
  assert.strictEqual(String(rec.lotUpdates[0].filter._id), String(lot));
  assert.strictEqual(String(rec.lotUpdates[0].update.$set.alarmContract), String(old._id));
  // Payment rows the customer fallback attached to the draft go back to the
  // agreement it replaced (R1-06).
  assert.deepStrictEqual(rec.paymentMoves, [{ id: String(draft._id), from: String(old._id), opts: { user: 'staff.example' } }]);
  const old2 = addContract({ clientType: 'lot', lot, status: 'canceled', isCurrent: false });
  const draft2 = addContract({ clientType: 'lot', lot, regeneratedFrom: old2._id });
  rowOf(old2).replacedBy = draft2._id;
  hooks.paymentsMoved = 2;
  const moved = await call('DELETE', `/${draft2._id}`);
  assert.strictEqual(moved.status, 200);
  assert.strictEqual(moved.json.paymentsMoved, 2);
  delete hooks.paymentsMoved;
  // Only an unsent draft can be deleted.
  const sentOne = addContract({ status: 'sent', envelope: { status: 'sent' } });
  assert.strictEqual((await call('DELETE', `/${sentOne._id}`)).status, 409);
  // A custom client's draft that replaced nothing: no lot write.
  rec.lotUpdates.length = 0;
  const plain = addContract();
  const r2 = await call('DELETE', `/${plain._id}`);
  assert.deepStrictEqual(r2.json, { ok: true, deleted: String(plain._id), restored: null, accountNumberRestored: null });
  assert.strictEqual(rec.lotUpdates.length, 0);
  assert.strictEqual(rec.paymentMoves.length, 2, 'a draft that replaced nothing has no payments to move');
});

t('POST /:id/regenerate, same household: number moved, contacts + codes copied for confirmation, both contracts linked and logged; once only', async () => {
  reset();
  const lot = oid();
  const project = oid();
  const old = addContract(deadFields({ clientType: 'lot', clientKey: `lot:${lot}`, lot, project }));
  const r = await call('POST', `/${old._id}/regenerate`, {});
  assert.strictEqual(r.status, 201, JSON.stringify(r.json));
  const fresh = db.contracts.find((x) => String(x.regeneratedFrom) === String(old._id));
  assert.deepStrictEqual(r.json.restart, {
    contractId: String(fresh._id),
    number: fresh.number,
    replaced: String(old._id),
    keepAccountNumber: true,
    keepSetup: true,
    sameHousehold: true,
    accountNumber: 'GA-1001',
    setupCopied: { contacts: 1, users: 1, codes: true },
    warnings: [],
  });
  assert.strictEqual(r.json.contract._id, String(fresh._id));
  assert.ok(!('send' in r.json));
  const was = rowOf(old);
  assert.strictEqual(was.isCurrent, false);
  assert.strictEqual(String(was.replacedBy), String(fresh._id));
  assert.strictEqual(was.alarm.accountNumber, '');
  assert.strictEqual(was.alarm.previousAccountNumber, 'GA-1001');
  assert.strictEqual(fresh.alarm.accountNumber, 'GA-1001');
  assert.strictEqual(fresh.alarm.accountAssignedAt.getTime(), NOW.getTime());
  assert.strictEqual(fresh.alarm.callList.length, 1);
  assert.strictEqual(fresh.alarm.codesVersion, 1);
  assert.strictEqual(fresh.alarm.codesSource, 'homeowner');
  assert.strictEqual(fresh.alarm.codesGeneratedAt.getTime(), old.alarm.codesGeneratedAt.getTime());
  assert.strictEqual(fresh.alarm.setup.status, 'needs_confirmation');
  assert.strictEqual(fresh.billing.customerId, 'cus_old');
  assert.strictEqual(fresh.clientKey, `lot:${lot}`);
  assert.strictEqual(fresh.termsVersion, '2026-12');
  assert.deepStrictEqual(fresh.signingDetails, router.EMPTY_SIGNING_DETAILS);
  assert.deepStrictEqual(rec.copies, [{ from: String(old._id), to: String(fresh._id), opts: { createdBy: 'staff.example' } }]);
  const restarted = eventsOf('restarted');
  assert.deepStrictEqual(restarted.map((e) => e.contract), [String(old._id), String(fresh._id)]);
  assert.deepStrictEqual(restarted[0].meta, { contractId: String(fresh._id), number: fresh.number, keepAccountNumber: true, keepSetup: true, sameHousehold: true });
  assert.deepStrictEqual(restarted[1].meta, { regeneratedFrom: String(old._id), number: old.number, keepAccountNumber: true, keepSetup: true, sameHousehold: true, contacts: 1, codes: true });
  assert.strictEqual(restarted[1].toStatus, 'draft');
  const moved = eventsOf('account_number_moved');
  assert.deepStrictEqual(moved.map((e) => e.contract), [String(fresh._id), String(old._id)]);
  assert.deepStrictEqual(moved[0].meta, { accountNumber: 'GA-1001', from: String(old._id), to: String(fresh._id) });
  assert.strictEqual(String(rec.lotUpdates[0].update.$set.alarmContract), String(fresh._id));
  const again = await call('POST', `/${old._id}/regenerate`, {});
  assert.strictEqual(again.status, 409);
  assert.match(again.json.message, /already been replaced/);
});

t('regenerate: when the new draft cannot be created, the old agreement is current again with its number', async () => {
  reset();
  const old = addContract(deadFields());
  hooks.saveError = Object.assign(new Error('E11000 duplicate key error index: one_current_per_client'), { code: 11000 });
  const r = await call('POST', `/${old._id}/regenerate`, {});
  assert.strictEqual(r.status, 409);
  assert.strictEqual(r.json.error, 'contract_exists');
  const back = rowOf(old);
  assert.strictEqual(back.isCurrent, true);
  assert.strictEqual(back.replacedBy, null);
  assert.strictEqual(back.alarm.accountNumber, 'GA-1001');
  assert.strictEqual(back.alarm.previousAccountNumber, '');
  assert.strictEqual(rec.copies.length, 0);
  assert.strictEqual(eventsOf('restarted').length, 0);
});

t('regenerate for a new household: purchasers needed to send; no PIN holders, contacts, codes, number or saved card carried over', async () => {
  reset();
  const old = addContract(deadFields({ status: 'canceled', billing: { status: 'canceled', customerId: 'cus_old' } }));
  let r = await call('POST', `/${old._id}/regenerate`, { sameHousehold: false, send: true });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.json.field, 'purchasers');
  r = await call('POST', `/${old._id}/regenerate`, { sameHousehold: false, keepAccountNumber: false, send: true, purchasers: [{ name: 'Alex Sample', email: 'alex@example.com' }] });
  assert.strictEqual(r.status, 201, JSON.stringify(r.json));
  const fresh = db.contracts.find((x) => String(x.regeneratedFrom) === String(old._id));
  assert.deepStrictEqual(fresh.purchasers, [{ role: 'buyer', name: 'Alex Sample', email: 'alex@example.com', phone: '', signs: true }]);
  assert.deepStrictEqual(fresh.alarm.users, []);
  assert.deepStrictEqual(fresh.alarm.callList, []);
  assert.strictEqual(fresh.alarm.accountNumber, '');
  assert.strictEqual(fresh.billing.customerId, undefined);
  assert.strictEqual(rec.copies.length, 0);
  assert.strictEqual(rowOf(old).alarm.accountNumber, 'GA-1001', 'the number stays with the old agreement');
  assert.deepStrictEqual(r.json.send, { ok: true });
  assert.deepStrictEqual(rec.sends.map((s) => s.id), [String(fresh._id)]);
  assert.strictEqual(r.json.restart.sameHousehold, false);
  assert.strictEqual(r.json.restart.keepSetup, false);
  assert.strictEqual(r.json.restart.keepAccountNumber, false);
  assert.match(eventsOf('restarted')[1].message, /for a new household$/);
  assert.strictEqual(eventsOf('account_number_moved').length, 0);
});

t('regenerate is refused while a cancellation is still to finish and on a live agreement; changed signers copy nothing; paper is not sent', async () => {
  reset();
  const pending = addContract(deadFields({ status: 'canceled', cancelRequest: { requestedAt: NOW, effective: 'today' } }));
  let r = await call('POST', `/${pending._id}/regenerate`, {});
  assert.strictEqual(r.status, 409);
  assert.match(r.json.message, /Finish the cancellation first/);
  const live = addContract({ status: 'active', envelope: { status: 'completed' }, billing: { status: 'active' } });
  assert.strictEqual((await call('POST', `/${live._id}/regenerate`, {})).status, 409);
  const old = addContract(deadFields());
  r = await call('POST', `/${old._id}/regenerate`, { purchasers: [{ name: 'Jane Example', email: 'jane.new@example.com' }] });
  assert.strictEqual(r.status, 201);
  assert.strictEqual(r.json.restart.keepSetup, false);
  assert.strictEqual(r.json.restart.sameHousehold, false, 'new signers are a new household (R1-02)');
  assert.deepStrictEqual(r.json.restart.warnings, ['The signers changed, so the emergency contacts, codes, PIN holders and saved payment details were not copied']);
  const changedDraft = db.contracts.find((x) => String(x.regeneratedFrom) === String(old._id));
  assert.strictEqual(changedDraft.billing.customerId, undefined, 'no Stripe customer of the previous household (R2-01)');
  assert.deepStrictEqual(changedDraft.alarm.users, []);
  assert.strictEqual(rec.copies.length, 0);
  const paper = addContract(deadFields({ status: 'declined', clientKey: 'client:paper-household', alarm: {} }));
  r = await call('POST', `/${paper._id}/regenerate`, { signingMode: 'paper', send: true });
  assert.strictEqual(r.status, 201);
  assert.deepStrictEqual(r.json.send, { ok: false, error: 'invalid_state', message: 'A paper agreement is not sent: print it from the new draft' });
  assert.strictEqual(rec.sends.length, 0);
  // The codes could not be copied: a warning, the draft stands.
  const failing = addContract(deadFields({ clientKey: 'client:codes-household' }));
  hooks.copyResult = { copied: false };
  r = await call('POST', `/${failing._id}/regenerate`, {});
  assert.strictEqual(r.status, 201);
  assert.strictEqual(r.json.restart.setupCopied.codes, false);
});

t('POST /:id/cancel on a sent agreement: CANCEL typed, a staff reason; the envelope voided with a fixed reason, the staff reason kept on the contract', async () => {
  reset();
  let r = await call('POST', `/${oid()}/cancel`, { reason: 'x' });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.json.field, 'confirm');
  const c = addContract({ status: 'sent', envelope: { status: 'sent', id: 'env-1' } });
  r = await call('POST', `/${c._id}/cancel`, { confirm: 'CANCEL', reason: '  ' });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.json.field, 'reason');
  r = await call('POST', `/${c._id}/cancel`, { confirm: 'CANCEL', reason: 'Client changed their mind' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.deepStrictEqual(rec.voids, [{ id: String(c._id), reason: 'Example Alarm Co withdrew this agreement', user: 'staff.example' }]);
  assert.strictEqual(rowOf(c).cancelReason, 'Client changed their mind');
  assert.strictEqual(rowOf(c).canceledBy, 'staff.example');
  assert.strictEqual(r.json.ok, true);
  assert.strictEqual(r.json.voided, true);
  assert.strictEqual(r.json.refund, null);
  assert.strictEqual(r.json.email, null);
  assert.deepStrictEqual(r.json.voidedInvoices, []);
  assert.deepStrictEqual(r.json.warnings, []);
  assert.ok(!('restart' in r.json));
  assert.deepStrictEqual(eventsOf('admin_action')[0].meta, { kind: 'withdrawn', restart: false });
  assert.strictEqual(rec.cancels.length, 0);
  assert.strictEqual(rec.cancelEmails.length, 0, 'never signed: no cancel email');
  // A draft cannot be cancelled (delete it).
  const draft = addContract();
  assert.strictEqual((await call('POST', `/${draft._id}/cancel`, { confirm: 'CANCEL', reason: 'x' })).status, 409);
});

t('POST /:id/void: DocuSign gets a fixed reason; the staff text stays on the contract and in its history (§3.1)', async () => {
  reset();
  const c = addContract({ status: 'sent', envelope: { status: 'sent', id: 'env-9' } });
  let r = await call('POST', `/${c._id}/void`, { reason: ' ' });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.json.field, 'reason');
  r = await call('POST', `/${c._id}/void`, { reason: 'Typo in the address' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.deepStrictEqual(rec.voids, [{ id: String(c._id), reason: 'Example Alarm Co withdrew this agreement', user: 'staff.example' }]);
  assert.strictEqual(rowOf(c).cancelReason, 'Typo in the address');
  const ev = eventsOf('admin_action')[0];
  assert.deepStrictEqual(ev.meta, { kind: 'withdrawn' });
  assert.match(ev.message, /Typo in the address/);
  // Only an agreement out for signature.
  assert.strictEqual((await call('POST', `/${addContract()._id}/void`, { reason: 'x' })).status, 409);
});

t('POST /:id/resend-invite goes through inviteWithCopy (the signed PDF and documents.copies, §7.5); a PDF that cannot be loaded is a 503', async () => {
  reset();
  const c = addContract({ status: 'awaiting_payment', envelope: { status: 'completed', id: 'env-10' }, package: 'basic' });
  let r = await call('POST', `/${c._id}/resend-invite`);
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.deepStrictEqual(rec.invites, [{ id: String(c._id), opts: { actor: 'user', user: 'staff.example', force: true } }]);
  assert.strictEqual(r.json.invite.results[0].attached, true);
  hooks.inviteResult = { sent: 0, results: [{ email: 'jane@example.com', ok: false, error: 'no_signed_pdf' }] };
  r = await call('POST', `/${c._id}/resend-invite`);
  assert.strictEqual(r.status, 503);
  assert.strictEqual(r.json.error, 'not_available');
  // A draft has no portal yet.
  assert.strictEqual((await call('POST', `/${addContract()._id}/resend-invite`)).status, 409);
});

t('cancel a sent agreement with Start again: voided as replaced, the new draft prepared with the new plans and sent', async () => {
  reset();
  const c = addContract({ status: 'sent', envelope: { status: 'sent', id: 'env-2' }, alarm: { accountNumber: 'GA-2002' } });
  const r = await call('POST', `/${c._id}/cancel`, { confirm: 'CANCEL', reason: 'Wrong plan offered', restart: { send: true, offer: [{ key: 'smart' }] } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(rec.voids[0].reason, 'Replaced by a new agreement');
  const fresh = db.contracts.find((x) => String(x.regeneratedFrom) === String(c._id));
  assert.strictEqual(r.json.restart.ok, true);
  assert.strictEqual(r.json.restart.contractId, String(fresh._id));
  assert.strictEqual(r.json.restart.accountNumber, 'GA-2002');
  assert.deepStrictEqual(r.json.restart.send, { ok: true });
  assert.deepStrictEqual(fresh.offer, [{ key: 'smart', source: 'catalog', label: '', desc: '', unitCents: null }]);
  assert.deepStrictEqual(eventsOf('admin_action')[0].meta, { kind: 'withdrawn', restart: true });
  assert.strictEqual(rec.cancelEmails.length, 0);
  assert.strictEqual(r.json.contract._id, String(c._id), 'the answer is the old contract');
});

t('cancel a signed agreement with Start again: ended now without its own email; the one cancel email says a new agreement is coming only when it went out', async () => {
  reset();
  const signed = (o = {}) =>
    addContract({ status: 'active', envelope: { status: 'completed' }, signedAt: D('2026-10-01T12:00:00Z'), billing: { status: 'active', subscriptionId: 'sub_1', customerId: 'cus_1' }, ...o });
  const c = signed();
  let r = await call('POST', `/${c._id}/cancel`, { confirm: 'CANCEL', reason: 'House sold', when: 'period_end', restart: true });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.json.field, 'when');
  assert.strictEqual(rec.cancels.length, 0);
  r = await call('POST', `/${c._id}/cancel`, {
    confirm: 'CANCEL',
    reason: 'House sold',
    refund: 'unused_days',
    restart: { sameHousehold: false, send: true, purchasers: [{ name: 'Alex Sample', email: 'alex@example.com' }] },
  });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(rec.cancels.length, 1);
  assert.strictEqual(rec.cancels[0].input.when, 'now');
  assert.strictEqual(rec.cancels[0].input.refund, 'unused_days');
  assert.strictEqual(rec.cancels[0].input.reason, 'House sold');
  assert.deepStrictEqual(rec.cancels[0].opts, { user: 'staff.example', sendEmail: false });
  assert.strictEqual(r.json.restart.ok, true);
  assert.deepStrictEqual(r.json.restart.send, { ok: true });
  assert.deepStrictEqual(rec.cancelEmails, [{ id: String(c._id), opts: { variant: 'restart', actor: 'user', actorName: 'staff.example' } }]);
  assert.deepStrictEqual(r.json.email, { ok: true });
  assert.strictEqual(r.json.refund.kind, 'unused_days');
  assert.deepStrictEqual(r.json.warnings, ['Stripe sync failed (the webhook will catch up): test']);
  // The new agreement could not be sent: the email is the plain one.
  const c2 = signed({ clientKey: 'client:second-household' });
  hooks.sendError = contractError('agreement_not_published', 'Publish the new agreement first');
  r = await call('POST', `/${c2._id}/cancel`, { confirm: 'CANCEL', reason: 'Plan change', restart: { send: true } });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.json.restart.send, { ok: false, error: 'agreement_not_published', message: 'Publish the new agreement first' });
  assert.strictEqual(rec.cancelEmails.pop().opts.variant, '');
  delete hooks.sendError;
  // Without Start again, billing sends the email itself.
  const c3 = signed({ clientKey: 'client:third-household' });
  const emailsBefore = rec.cancelEmails.length;
  r = await call('POST', `/${c3._id}/cancel`, { confirm: 'CANCEL', reason: 'Moving', when: 'period_end', refund: 'none' });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(rec.cancels.pop().opts, { user: 'staff.example', sendEmail: true });
  assert.strictEqual(rec.cancelEmails.length, emailsBefore, 'the route sends no second email');
  assert.deepStrictEqual(r.json.email, { ok: true });
  assert.ok(!('restart' in r.json));
});

t('cancel: the legal minimum refusals answer 409 with what is required; the preview passes who is ending it', async () => {
  reset();
  const c = addContract({ status: 'active', envelope: { status: 'completed' }, billing: { status: 'active', subscriptionId: 'sub_2' } });
  hooks.cancelError = contractError('statutory_refund_required', 'Cooling-off period: refund every payment', {
    statutory: { open: true, rule: 'direct_cooling_off', rules: ['direct_cooling_off'], label: 'x', endsAt: null, enforced: true },
    required: { when: 'now', refund: 'all_payments' },
  });
  let r = await call('POST', `/${c._id}/cancel`, { confirm: 'CANCEL', reason: 'Changed mind', when: 'now', refund: 'none' });
  assert.strictEqual(r.status, 409);
  assert.strictEqual(r.json.error, 'statutory_refund_required');
  assert.strictEqual(r.json.statutory.rule, 'direct_cooling_off');
  assert.deepStrictEqual(r.json.required, { when: 'now', refund: 'all_payments' });
  hooks.cancelError = contractError('refund_below_agreement', 'At least the unused days', { minimum: { when: 'now', refund: 'unused_days', reason: 'The agreement refunds the unused days' } });
  r = await call('POST', `/${c._id}/cancel`, { confirm: 'CANCEL', reason: 'Changed mind', when: 'now', refund: 'none' });
  assert.strictEqual(r.status, 409);
  assert.strictEqual(r.json.minimum.refund, 'unused_days');
  delete hooks.cancelError;
  r = await call('GET', `/${c._id}/cancel-preview?initiatedBy=company`);
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.json, { status: 'active', initiatedBy: 'company' });
  r = await call('GET', `/${c._id}/cancel-preview?initiatedBy=somebody`);
  assert.strictEqual(r.json.initiatedBy, 'customer');
  assert.strictEqual((await call('GET', `/${oid()}/cancel-preview`)).status, 404);
});

t('cancel: the day the client gave notice by phone or email (noticeOn) goes to the preview and the cancellation; never in the future or before signing (R1-01)', async () => {
  reset();
  const c = addContract({ status: 'active', envelope: { status: 'completed' }, billing: { status: 'active', subscriptionId: 'sub_3' }, signedAt: D('2026-12-01T12:00:00Z') });
  let r = await call('GET', `/${c._id}/cancel-preview?noticeOn=2026-12-10`);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(rec.previews[0].opts.initiatedBy, 'customer');
  assert.strictEqual(rec.previews[0].opts.noticeAt.toISOString(), '2026-12-10T12:00:00.000Z');
  r = await call('GET', `/${c._id}/cancel-preview`);
  assert.deepStrictEqual(rec.previews[1].opts, { initiatedBy: 'customer' }, 'no notice day: the portal request or today');
  r = await call('GET', `/${c._id}/cancel-preview?noticeOn=2026-12-20`);
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.json.field, 'noticeOn');
  assert.match(r.json.message, /cannot be in the future/);
  r = await call('POST', `/${c._id}/cancel`, { confirm: 'CANCEL', reason: 'Moving', when: 'now', refund: 'none', noticeOn: '2026-11-20' });
  assert.strictEqual(r.status, 400);
  assert.match(r.json.message, /before the agreement was signed/);
  assert.strictEqual(rec.cancels.length, 0);
  r = await call('POST', `/${c._id}/cancel`, { confirm: 'CANCEL', reason: 'Moving', when: 'now', refund: 'none', noticeOn: '2026-12-10' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(rec.cancels[0].opts.noticeAt.toISOString(), '2026-12-10T12:00:00.000Z');
  assert.strictEqual(rec.cancels[0].opts.sendEmail, true);
  const today = addContract({ status: 'active', envelope: { status: 'completed' }, billing: { status: 'active' }, signedAt: D('2026-12-01T12:00:00Z') });
  await call('POST', `/${today._id}/cancel`, { confirm: 'CANCEL', reason: 'Moving', when: 'now', refund: 'none', noticeOn: '2026-12-17' });
  assert.strictEqual(rec.cancels[1].opts.noticeAt.getTime(), NOW.getTime(), 'today: the exact time');
  const plain = addContract({ status: 'active', envelope: { status: 'completed' }, billing: { status: 'active' } });
  await call('POST', `/${plain._id}/cancel`, { confirm: 'CANCEL', reason: 'Moving', when: 'now', refund: 'none' });
  assert.ok(!('noticeAt' in rec.cancels[2].opts));
});

t('POST /:id/cancel-email: staff send the cancellation email again (forced) once a cancellation is recorded; never before it is finished (R1-08)', async () => {
  reset();
  const live = addContract({ status: 'active', envelope: { status: 'completed' }, billing: { status: 'active' } });
  let r = await call('POST', `/${live._id}/cancel-email`, {});
  assert.strictEqual(r.status, 409);
  assert.match(r.json.message, /no cancellation to confirm/);
  // A portal request staff have not finished: the email goes out with it.
  const asked = addContract({ status: 'active', envelope: { status: 'completed' }, billing: { status: 'active' }, cancel: { at: NOW, when: 'now', emailPending: true }, cancelRequest: { requestedAt: NOW, effective: 'today' } });
  r = await call('POST', `/${asked._id}/cancel-email`, {});
  assert.strictEqual(r.status, 409);
  assert.match(r.json.message, /Finish the cancellation first/);
  const held = addContract({ status: 'canceled', envelope: { status: 'completed' }, billing: { status: 'canceled' }, cancel: { at: NOW, when: 'now', emailPending: true } });
  assert.strictEqual((await call('POST', `/${held._id}/cancel-email`, {})).status, 409);
  assert.strictEqual(rec.cancelEmails.length, 0);
  // Ended, the email failed: sent again (forced).
  const ended = addContract({ status: 'canceled', envelope: { status: 'completed' }, billing: { status: 'canceled' }, cancel: { at: NOW, when: 'now', notified: false } });
  r = await call('POST', `/${ended._id}/cancel-email`, {});
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.deepStrictEqual(r.json.email, { ok: true });
  assert.strictEqual(r.json.contract._id, String(ended._id));
  assert.deepStrictEqual(rec.cancelEmails[0], { id: String(ended._id), opts: { force: true, variant: '', actor: 'user', actorName: 'staff.example' } });
  // Replaced by a new agreement: the restart wording.
  const replaced = addContract({ status: 'canceled', isCurrent: false, replacedBy: oid(), envelope: { status: 'completed' }, billing: { status: 'canceled' }, cancel: { at: NOW, when: 'now' } });
  await call('POST', `/${replaced._id}/cancel-email`, {});
  assert.strictEqual(rec.cancelEmails[1].opts.variant, 'restart');
  // Scheduled for the period end: confirmed again; once Stripe no longer
  // ends it (the cancellation was taken back), nothing to confirm.
  const scheduled = addContract({ status: 'active', envelope: { status: 'completed' }, billing: { status: 'active', cancelAtPeriodEnd: true }, cancel: { at: NOW, when: 'period_end', notified: true } });
  assert.strictEqual((await call('POST', `/${scheduled._id}/cancel-email`, {})).status, 200);
  const revoked = addContract({ status: 'active', envelope: { status: 'completed' }, billing: { status: 'active', cancelAtPeriodEnd: false }, cancel: { at: NOW, when: 'period_end' } });
  assert.strictEqual((await call('POST', `/${revoked._id}/cancel-email`, {})).status, 409);
  // A send that fails is reported, not thrown.
  hooks.cancelEmailResult = { ok: false, error: 'resend_not_configured' };
  r = await call('POST', `/${ended._id}/cancel-email`, {});
  assert.strictEqual(r.status, 200);
  // With the reason code the page words (R4-05).
  assert.deepStrictEqual(r.json.email, { ok: false, error: 'resend_not_configured', reason: 'resend_not_configured' });
  assert.strictEqual(rec.cancelEmails.length, 4);
});

t('POST /:id/monitoring-live: once, on a signed current agreement; the monitoring_started email; an earlier start day allowed', async () => {
  reset();
  const signed = (o = {}) => addContract({ status: 'active', envelope: { status: 'completed' }, billing: { status: 'active' }, signedAt: D('2026-12-01T12:00:00Z'), ...o });
  const c = signed();
  let r = await call('POST', `/${c._id}/monitoring-live`, { startedOn: '2026-12-25' });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.json.field, 'startedOn');
  r = await call('POST', `/${c._id}/monitoring-live`, { startedOn: '2026-11-20' });
  assert.strictEqual(r.status, 400);
  r = await call('POST', `/${c._id}/monitoring-live`, {});
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(rowOf(c).monitoringStartedAt.getTime(), NOW.getTime());
  assert.strictEqual(rowOf(c).monitoringStartedBy, 'staff.example');
  const ev = eventsOf('monitoring_started')[0];
  assert.strictEqual(ev.mirror, true);
  assert.strictEqual(ev.meta.startedAt.getTime(), NOW.getTime());
  assert.deepStrictEqual(rec.emails.map((e) => [e.kind, e.contractId, e.data.startedAt.getTime()]), [['monitoring_started', String(c._id), NOW.getTime()]]);
  assert.deepStrictEqual(r.json.email, { ok: true });
  const again = await call('POST', `/${c._id}/monitoring-live`, {});
  assert.strictEqual(again.status, 409);
  assert.match(again.json.message, /already marked live/);
  // An earlier start; the email failing does not undo it.
  const other = signed();
  hooks.emailError = new Error('Email provider unavailable');
  r = await call('POST', `/${other._id}/monitoring-live`, { startedOn: '2026-12-05' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(rowOf(other).monitoringStartedAt.toISOString(), '2026-12-05T12:00:00.000Z');
  assert.deepStrictEqual(r.json.email, { ok: false, error: 'Email provider unavailable', reason: 'provider_error' });
  delete hooks.emailError;
  // Not signed / replaced: refused.
  assert.strictEqual((await call('POST', `/${addContract()._id}/monitoring-live`, {})).status, 409);
  assert.strictEqual((await call('POST', `/${signed({ isCurrent: false })._id}/monitoring-live`, {})).status, 409);
});

t('POST /:id/monitoring-live (V-03): a custom client not marked connected is marked connected once (the start day, one installed event); a connected one and lot clients are left alone', async () => {
  reset();
  const signed = (o = {}) => addContract({ status: 'active', envelope: { status: 'completed' }, billing: { status: 'active' }, signedAt: D('2026-12-01T12:00:00Z'), ...o });
  // Custom, still pending: connected on the start day, before the live event.
  const c = signed({ alarm: { installationStatus: 'pending', installedOn: null, installedBy: '' } });
  let r = await call('POST', `/${c._id}/monitoring-live`, { startedOn: '2026-12-05' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(rowOf(c).alarm.installationStatus, 'installed');
  assert.strictEqual(rowOf(c).alarm.installedOn.toISOString(), '2026-12-05T12:00:00.000Z');
  const write = rec.updates.find((u) => String(u.filter._id) === String(c._id));
  assert.deepStrictEqual(Object.keys(write.update.$set).sort(), ['alarm.installationStatus', 'alarm.installedOn', 'monitoringStartedAt', 'monitoringStartedBy'], 'one once-only write');
  assert.strictEqual(write.filter.monitoringStartedAt, null);
  const installed = eventsOf('installed');
  assert.strictEqual(installed.length, 1);
  assert.strictEqual(installed[0].message, 'System connected on December 5, 2026 (recorded with the monitoring start)');
  assert.deepStrictEqual({ ...installed[0].meta, installedOn: installed[0].meta.installedOn.toISOString() }, {
    installedOn: '2026-12-05T12:00:00.000Z',
    installedBy: '',
    connected: true,
    via: 'monitoring_live',
  });
  assert.strictEqual(installed[0].mirror, true);
  assert.deepStrictEqual(rec.events.map((e) => e.type), ['installed', 'monitoring_started'], 'connected, then live');
  assert.strictEqual(r.json.contract.alarm.installationStatus, 'installed', 'the page reads Connected');
  // A second call is refused and logs nothing more.
  assert.strictEqual((await call('POST', `/${c._id}/monitoring-live`, {})).status, 409);
  assert.strictEqual(eventsOf('installed').length, 1);

  // No alarm block at all (older rows), today: today's date; a connection
  // date already recorded is kept.
  const bare = signed();
  r = await call('POST', `/${bare._id}/monitoring-live`, {});
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(rowOf(bare).alarm.installationStatus, 'installed');
  assert.strictEqual(rowOf(bare).alarm.installedOn.toISOString(), '2026-12-17T12:00:00.000Z', 'today in Toronto');
  const dated = signed({ alarm: { installationStatus: 'scheduled', installedOn: D('2026-12-03T12:00:00Z') } });
  await call('POST', `/${dated._id}/monitoring-live`, { startedOn: '2026-12-06' });
  assert.strictEqual(rowOf(dated).alarm.installedOn.toISOString(), '2026-12-03T12:00:00.000Z');
  assert.strictEqual(eventsOf('installed').at(-1).message, 'System connected on December 3, 2026 (recorded with the monitoring start)');

  // Already connected: nothing about the connection.
  const before = eventsOf('installed').length;
  const done = signed({ alarm: { installationStatus: 'installed', installedOn: D('2026-12-02T12:00:00Z') } });
  r = await call('POST', `/${done._id}/monitoring-live`, { startedOn: '2026-12-04' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(eventsOf('installed').length, before);
  assert.ok(!('alarm.installationStatus' in rec.updates.at(-1).update.$set));

  // A lot client: its installation is its own job (date, installer); left as it is.
  const lot = signed({ clientType: 'lot', lot: oid(), alarm: { installationStatus: 'pending' } });
  r = await call('POST', `/${lot._id}/monitoring-live`, { startedOn: '2026-12-04' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(rowOf(lot).alarm.installationStatus, 'pending');
  assert.strictEqual(eventsOf('installed').length, before);

  // A cancelled custom client given its real start: connected too, no email.
  const ended = signed({ status: 'canceled', billing: { status: 'canceled', endedAt: D('2026-12-15T12:00:00Z') }, cancel: { at: D('2026-12-15T12:00:00Z'), emailPending: true }, alarm: { installationStatus: 'pending' } });
  const mails = rec.emails.length;
  r = await call('POST', `/${ended._id}/monitoring-live`, { startedOn: '2026-12-02' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(r.json.email, null);
  assert.strictEqual(rowOf(ended).alarm.installationStatus, 'installed');
  assert.strictEqual(eventsOf('installed').length, before + 1);
  assert.strictEqual(rec.emails.length, mails);
});

t('POST /:id/alarm/codes/generate (V-01): a custom client gets the disarm phrase and duress word only (no PINs, no PIN holders); a lot client, or a custom client whose panel we program, gets PINs', async () => {
  reset();
  // The real generator, over the same fake contracts.
  const codesMod = require('../contracts/codes');
  const secrets = new Map();
  const savedCodesDeps = { ...codesMod._deps };
  Object.assign(codesMod._deps, {
    AlarmContract: () => fakeContracts,
    AlarmSecret: () => ({
      findOneAndUpdate: async (f, u) => {
        const row = { contract: f.contract, ...u.$set };
        secrets.set(String(f.contract), row);
        return row;
      },
    }),
    ContractDocument: () => ({ deleteOne: async () => ({ deletedCount: 0 }) }),
    // The route reads the Setting once and passes it on.
    getSetting: async () => {
      throw new Error('the route passes its Setting to the generator');
    },
    logContractEvent: stubs.logContractEvent,
    now: () => NOW,
  });
  router._deps.codes = () => codesMod;
  const live = (o = {}) => addContract({ status: 'active', envelope: { status: 'completed' }, billing: { status: 'active' }, alarm: { codesVersion: 0, users: [], callList: [] }, ...o });
  const boxOf = (c) => JSON.parse(codesMod.secretBox.decrypt(secrets.get(String(c._id)).box));
  try {
    const custom = live();
    let r = await call('POST', `/${custom._id}/alarm/codes/generate`, {});
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.strictEqual(r.json.pinsRequired, false);
    assert.deepStrictEqual(r.json.codes.pins, [], 'no keypad PINs in the New codes dialog');
    assert.strictEqual(r.json.codes.duressPin, '');
    assert.ok(r.json.codes.passcode && r.json.codes.duressPhrase);
    assert.strictEqual(r.json.version, 1);
    assert.deepStrictEqual(boxOf(custom), { passcode: r.json.codes.passcode, duressPhrase: r.json.codes.duressPhrase, duressPin: '', pins: [] });
    assert.deepStrictEqual(rowOf(custom).alarm.users, [], 'no PIN holders saved');
    assert.strictEqual(rowOf(custom).alarm.codesVersion, 1);
    assert.strictEqual(r.json.contract.alarm.codesVersion, 1, 'the page gets the fresh detail');
    const ev = eventsOf('codes_generated')[0];
    assert.deepStrictEqual(ev.meta, { version: 1, users: 0 });
    assert.ok(!JSON.stringify(rec.events).includes(r.json.codes.passcode), 'no code in the history');
    // Again without regenerate: refused; with it, phrases only again.
    assert.strictEqual((await call('POST', `/${custom._id}/alarm/codes/generate`, {})).status, 409);
    r = await call('POST', `/${custom._id}/alarm/codes/generate`, { regenerate: true });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual([r.json.version, r.json.codes.pins.length, r.json.codes.duressPin], [2, 0, '']);

    // We program this custom client's panel: PINs, holders from the purchasers.
    SETTING.alarm.programCustomPanels = true;
    const programmed = live();
    r = await call('POST', `/${programmed._id}/alarm/codes/generate`, {});
    delete SETTING.alarm.programCustomPanels;
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.strictEqual(r.json.pinsRequired, true);
    assert.deepStrictEqual(r.json.codes.pins.map((p) => [p.name, p.type]), [['Jane Example', 'main']]);
    assert.match(r.json.codes.duressPin, /^\d{4}$/);
    assert.deepStrictEqual(rowOf(programmed).alarm.users, [{ name: 'Jane Example', type: 'main', purchaserIndex: 0 }]);

    // A lot client: PINs whatever the setting.
    const lot = live({ clientType: 'lot', lot: oid() });
    r = await call('POST', `/${lot._id}/alarm/codes/generate`, {});
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.strictEqual(r.json.pinsRequired, true);
    assert.strictEqual(r.json.codes.pins.length, 1);
    assert.strictEqual(boxOf(lot).pins.length, 1);
    assert.strictEqual(rowOf(lot).alarm.users.length, 1);

    // A dead agreement gets no codes.
    assert.strictEqual((await call('POST', `/${live({ status: 'canceled' })._id}/alarm/codes/generate`, {})).status, 409);
  } finally {
    delete SETTING.alarm.programCustomPanels;
    Object.assign(codesMod._deps, savedCodesDeps);
    router._deps.codes = stubs.codes;
  }
});

t('POST /:id/copy-received: the day the copy was handed over (default today), re-dated with the previous day noted', async () => {
  reset();
  const c = addContract({ status: 'active', envelope: { status: 'completed' }, billing: { status: 'active' }, signingMode: 'paper', signedAt: D('2026-12-10T12:00:00Z') });
  let r = await call('POST', `/${c._id}/copy-received`, { receivedOn: '2026-12-11' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(rowOf(c).documents.copyReceivedAt.toISOString(), '2026-12-11T12:00:00.000Z');
  assert.deepStrictEqual(eventsOf('copy_received')[0].meta, { receivedOn: '2026-12-11', previous: '' });
  r = await call('POST', `/${c._id}/copy-received`, {});
  assert.strictEqual(r.status, 200);
  assert.strictEqual(rowOf(c).documents.copyReceivedAt.getTime(), NOW.getTime());
  const second = eventsOf('copy_received')[1];
  assert.deepStrictEqual(second.meta, { receivedOn: '2026-12-17', previous: '2026-12-11' });
  assert.match(second.message, /date changed to 2026-12-17/);
  r = await call('POST', `/${c._id}/copy-received`, { receivedOn: '2026-12-01' });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.json.field, 'receivedOn');
  assert.strictEqual((await call('POST', `/${addContract()._id}/copy-received`, {})).status, 409, 'not signed');
});

t('POST /:id/manual-signed: our signature and the copy date are required and recorded before the paper completion runs; put back when it fails', async () => {
  reset();
  // A paper agreement is recorded with the details it states (R6-02).
  const details = { place: 'Client home, Anytown', solicitedBy: 'No one (you contacted us first)', negotiatedBy: 'Sam Example' };
  const c = addContract({ signingMode: 'paper', signingDetails: { ...details, concludedBy: 'Sam Example', representativeTitle: 'Sales manager' } });
  const form = (fields, withFile = true) => {
    const fd = new FormData();
    if (withFile) fd.append('file', new Blob([Buffer.from('%PDF-1.4\n%fictional\n')], { type: 'application/pdf' }), 'signed.pdf');
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    return fd;
  };
  const post = async (fd) => {
    const res = await fetch(`${base}/${c._id}/manual-signed`, { method: 'POST', body: fd });
    return { status: res.status, json: await res.json() };
  };
  const base3 = { package: 'basic', signedAt: '2026-12-16' };
  let r = await post(form({ ...base3, copyReceivedOn: '2026-12-16' }));
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.json.field, 'representativeSigned');
  r = await post(form({ ...base3, representativeSigned: 'true' }));
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.json.field, 'copyReceivedOn');
  r = await post(form({ ...base3, representativeSigned: 'true', copyReceivedOn: '2026-12-14' }));
  assert.strictEqual(r.status, 400, 'a copy cannot be handed over before the signing');
  r = await post(form({ ...base3, representativeSigned: 'true', copyReceivedOn: '2026-12-16' }, false));
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.json.field, 'file');
  assert.strictEqual(rec.manual.length, 0);
  // The completion fails (a plan the agreement did not offer): fields put back.
  hooks.manualError = contractError('invalid_package', 'Choose a plan the agreement offered');
  r = await post(form({ ...base3, package: 'gold', representativeSigned: 'on', copyReceivedOn: '2026-12-16' }));
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.json.error, 'invalid_package');
  assert.strictEqual(rec.manual[0].seen.companySigner.signStatus, 'signed', 'recorded before the completion ran');
  const undone = rowOf(c);
  assert.deepStrictEqual(
    { name: undone.companySigner.name, title: undone.companySigner.title, signStatus: undone.companySigner.signStatus, signedAt: undone.companySigner.signedAt },
    { name: '', title: '', signStatus: '', signedAt: null }
  );
  assert.strictEqual(undone.documents.copyReceivedAt, null);
  delete hooks.manualError;
  r = await post(form({ ...base3, representativeSigned: 'true', copyReceivedOn: '2026-12-17', representativeName: 'Riley Example', note: 'Signed at the kitchen table' }));
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  const call2 = rec.manual[1];
  assert.deepStrictEqual(
    { ...call2.seen.companySigner, signedAt: call2.seen.companySigner.signedAt.toISOString() },
    { name: 'Riley Example', title: 'Sales manager', signStatus: 'signed', signedAt: '2026-12-16T12:00:00.000Z' }
  );
  assert.strictEqual(call2.seen.copyReceivedAt.getTime(), NOW.getTime(), 'today: the exact time');
  assert.strictEqual(call2.opts.package, 'basic');
  assert.strictEqual(call2.opts.filename, 'signed.pdf');
  assert.strictEqual(call2.opts.actor, 'staff.example');
  assert.strictEqual(call2.opts.note, 'Signed at the kitchen table');
  assert.ok(Buffer.isBuffer(call2.opts.pdfBuffer));
  // Without a name: the person who concluded the agreement.
  const d2 = addContract({ signingMode: 'paper', signingDetails: { ...details, concludedBy: 'Sam Example', representativeTitle: 'Sales manager' } });
  const res = await fetch(`${base}/${d2._id}/manual-signed`, { method: 'POST', body: form({ ...base3, representativeSigned: 'yes', copyReceivedOn: '2026-12-16' }) });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(rec.manual[2].seen.companySigner.name, 'Sam Example');
  // A detail the agreement must state is missing: 400 naming it, nothing recorded.
  const d3 = addContract({ signingMode: 'paper', signingDetails: { concludedBy: 'Sam Example' } });
  const res3 = await fetch(`${base}/${d3._id}/manual-signed`, { method: 'POST', body: form({ ...base3, representativeSigned: 'yes', copyReceivedOn: '2026-12-16', representativeTitle: 'Sales manager' }) });
  const body3 = await res3.json();
  assert.strictEqual(res3.status, 400);
  assert.deepStrictEqual([body3.error, body3.field], ['validation_failed', 'signingDetails.place']);
  assert.strictEqual(rec.manual.length, 3, 'the completion never ran');
  assert.strictEqual(((rowOf(d3).companySigner || {}).signStatus) || '', '', 'nothing recorded');
});

t('teardown', async () => {
  if (server) await new Promise((r) => server.close(r));
  for (const k of Object.keys(router._deps)) delete router._deps[k];
  Object.assign(router._deps, savedDeps);
  pricing.resetToDefaults();
});

module.exports = done();
