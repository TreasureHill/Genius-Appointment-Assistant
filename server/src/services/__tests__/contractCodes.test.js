/**
 * S2b: panel codes (secret box, PIN rules, seeded generator, word list),
 * monitoring account numbers and the alarm defaults, plus the save / reveal /
 * assign flows against fake models. No DB, no network.
 */
const assert = require('assert');
const { t, group, done } = require('./contractHarness')(__filename);
const codes = require('../contracts/codes');
const wordlist = require('../contracts/wordlist');
const alarmAccount = require('../contracts/alarmAccount');

// Deterministic crypto.randomInt look-alike (LCG) so generator tests are stable.
function seededRng(seed = 1) {
  let s = seed >>> 0;
  return (max) => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s % max;
  };
}

// A mongoose-query look-alike: chainable and awaitable, .lean() resolves.
function q(value) {
  const p = Promise.resolve(value);
  const chain = { select: () => chain, sort: () => chain, limit: () => chain, populate: () => chain, lean: () => p, then: (a, b) => p.then(a, b) };
  return chain;
}

// Swap entries of a module's _deps for the duration of fn (always restored).
async function withDeps(mod, overrides, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = mod._deps[k];
    mod._deps[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) mod._deps[k] = v;
  }
}

// Text runs of an uncompressed pdfkit file (as contractTemplates.test.js).
function pdfText(buf) {
  const out = [];
  for (const line of buf.toString('latin1').split('\n')) {
    if (/\] TJ$/.test(line)) out.push([...line.matchAll(/<([0-9a-f]*)>/g)].map((m) => Buffer.from(m[1], 'hex').toString('latin1')).join(''));
  }
  return out.join(' ').replace(/\s+/g, ' ');
}

const PURCHASERS = [
  { role: 'buyer', name: 'Jordan Rivera', email: 'jordan@example.com', phone: '555-0100', signs: true },
  { role: 'coBuyer', name: 'Sam Rivera', email: 'sam@example.com', phone: '555-0101', signs: true },
];

// ===========================================================================
group('secretBox');

t('round trip, fresh iv every time, v1 format', () => {
  const box = codes.secretBox.encrypt('{"passcode":"Blue Kettle"}');
  assert.ok(box.startsWith('v1:'));
  assert.strictEqual(box.split(':').length, 4);
  assert.strictEqual(codes.secretBox.decrypt(box), '{"passcode":"Blue Kettle"}');
  assert.notStrictEqual(codes.secretBox.encrypt('same'), codes.secretBox.encrypt('same'));
  assert.strictEqual(codes.secretBox.decrypt(codes.secretBox.encrypt('héllo — ünïcode')), 'héllo — ünïcode');
});
t('tampered ciphertext or tag is rejected', () => {
  const box = codes.secretBox.encrypt('secret');
  const parts = box.split(':');
  const flip = (b64) => {
    const buf = Buffer.from(b64, 'base64');
    buf[0] ^= 0x01;
    return buf.toString('base64');
  };
  assert.throws(() => codes.secretBox.decrypt([parts[0], parts[1], parts[2], flip(parts[3])].join(':')), /authentication failed/);
  assert.throws(() => codes.secretBox.decrypt([parts[0], parts[1], flip(parts[2]), parts[3]].join(':')), /authentication failed/);
});
t('wrong key is rejected, unknown formats too', () => {
  const box = codes.secretBox.encrypt('secret', 'key-a');
  assert.strictEqual(codes.secretBox.decrypt(box, 'key-a'), 'secret');
  assert.throws(() => codes.secretBox.decrypt(box, 'key-b'), /authentication failed/);
  assert.throws(() => codes.secretBox.decrypt('v2:a:b:c'), /unsupported format/);
  assert.throws(() => codes.secretBox.decrypt('plain text'), /unsupported format/);
  assert.throws(() => codes.secretBox.decrypt(''), /unsupported format/);
  assert.throws(() => codes.secretBox.decrypt('v1:AAAA:BBBB:CCCC'), /malformed/);
});

// ===========================================================================
group('isWeakPin');

t('rejects repeats, runs (incl. the 9→0 wrap), 0000 and anything but 4 digits', () => {
  for (const weak of ['0000', '1111', '9999', '1234', '4321', '0123', '3210', '7890', '0987', '9012', '1112', '2111', '123', '12345', '12a4', '', null, undefined, 1234]) {
    assert.strictEqual(codes.isWeakPin(weak), true, `${weak} should be weak`);
  }
});
t('accepts the PINs the business hands out (repeated pairs are fine)', () => {
  for (const ok of ['2580', '1593', '7391', '4826', '1357', '8080', '0101']) {
    assert.strictEqual(codes.isWeakPin(ok), false, `${ok} should be fine`);
  }
});

// ===========================================================================
group('wordlist');

t('at least 250 distinct, simple, lowercase words across the categories', () => {
  assert.ok(wordlist.WORDS.length >= 250, `only ${wordlist.WORDS.length} words`);
  assert.strictEqual(new Set(wordlist.WORDS).size, wordlist.WORDS.length, 'duplicate words');
  for (const w of wordlist.WORDS) assert.ok(/^[a-z]{3,10}$/.test(w), `bad word "${w}"`);
  for (const cat of ['sports', 'animals', 'colours', 'foods', 'weather', 'objects', 'places']) {
    assert.ok(Array.isArray(wordlist.CATEGORIES[cat]) && wordlist.CATEGORIES[cat].length >= 20, `category ${cat}`);
  }
});
t('pickPhrase: two distinct capitalised words from the list', () => {
  const rng = seededRng(42);
  for (let i = 0; i < 200; i += 1) {
    const phrase = wordlist.pickPhrase(rng);
    const words = phrase.split(' ');
    assert.strictEqual(words.length, 2, phrase);
    assert.notStrictEqual(words[0], words[1], phrase);
    for (const w of words) {
      assert.ok(/^[A-Z][a-z]+$/.test(w), `not capitalised: ${w}`);
      assert.ok(wordlist.WORDS.includes(w.toLowerCase()), `not in list: ${w}`);
    }
  }
});

// ===========================================================================
group('generateCodes');

t('deterministic with a seeded rng; distinct strong PINs; distinct two-word phrases', () => {
  const a = codes.generateCodes({ purchasers: PURCHASERS, rng: seededRng(7) });
  const b = codes.generateCodes({ purchasers: PURCHASERS, rng: seededRng(7) });
  assert.deepStrictEqual(a, b);
  const pins = [...a.pins.map((p) => p.pin), a.duressPin];
  assert.strictEqual(pins.length, 3);
  assert.strictEqual(new Set(pins).size, pins.length, 'PINs must be distinct');
  for (const p of pins) {
    assert.ok(/^\d{4}$/.test(p), p);
    assert.strictEqual(codes.isWeakPin(p), false, `weak PIN ${p}`);
  }
  assert.notStrictEqual(a.passcode, a.duressPhrase);
  for (const ph of [a.passcode, a.duressPhrase]) assert.ok(/^[A-Z][a-z]+ [A-Z][a-z]+$/.test(ph), ph);
});
t('users derive from purchasers: first = main, others = user, purchaserIndex kept', () => {
  const g = codes.generateCodes({ purchasers: PURCHASERS, rng: seededRng(3) });
  assert.deepStrictEqual(
    g.pins.map(({ name, type, purchaserIndex }) => ({ name, type, purchaserIndex })),
    [
      { name: 'Jordan Rivera', type: 'main', purchaserIndex: 0 },
      { name: 'Sam Rivera', type: 'user', purchaserIndex: 1 },
    ]
  );
});
t('explicit users win over purchasers; exactly one main is enforced', () => {
  const g = codes.generateCodes({
    purchasers: PURCHASERS,
    users: [{ name: 'Nanny' }, { name: 'Jordan Rivera', type: 'main' }, { name: 'Sam Rivera', type: 'main' }],
    rng: seededRng(5),
  });
  assert.deepStrictEqual(
    g.pins.map((p) => `${p.name}:${p.type}`),
    ['Nanny:user', 'Jordan Rivera:main', 'Sam Rivera:user']
  );
  const none = codes.usersFor({ users: [{ name: 'A', type: 'user' }, { name: 'B', type: 'user' }] });
  assert.deepStrictEqual(none.map((u) => u.type), ['main', 'user']);
});
t('no names at all → a single "Main user"', () => {
  const g = codes.generateCodes({ purchasers: [{ email: 'x@y.com' }], rng: seededRng(9) });
  assert.deepStrictEqual(g.pins.map((p) => `${p.name}:${p.type}`), ['Main user:main']);
});
t('many users still get distinct PINs (1000 seeds)', () => {
  const users = ['A', 'B', 'C', 'D', 'E', 'F'].map((n) => ({ name: n }));
  for (let seed = 1; seed <= 1000; seed += 1) {
    const g = codes.generateCodes({ users, rng: seededRng(seed) });
    const pins = [...g.pins.map((p) => p.pin), g.duressPin];
    assert.strictEqual(new Set(pins).size, 7, `seed ${seed}`);
    assert.ok(pins.every((p) => !codes.isWeakPin(p)), `seed ${seed}`);
  }
});
t('pinsRequired false (a custom client whose panel we do not program): the disarm phrase and duress word only, no PIN holders drawn', () => {
  const g = codes.generateCodes({ purchasers: PURCHASERS, rng: seededRng(7), pinsRequired: false });
  assert.deepStrictEqual(Object.keys(g).sort(), ['duressPhrase', 'duressPin', 'passcode', 'pins']);
  assert.deepStrictEqual(g.pins, []);
  assert.strictEqual(g.duressPin, '');
  assert.notStrictEqual(g.passcode, g.duressPhrase);
  for (const ph of [g.passcode, g.duressPhrase]) assert.ok(/^[A-Z][a-z]+ [A-Z][a-z]+$/.test(ph), ph);
  assert.deepStrictEqual(g, codes.generateCodes({ users: [{ name: 'Nanny' }], rng: seededRng(7), pinsRequired: false }), 'the holders do not matter');
  assert.doesNotThrow(() => codes.assertCodesShape(g, { pinsRequired: false }));
  assert.throws(() => codes.assertCodesShape(g), (e) => e.code === 'validation_failed', 'a lot client still needs PINs');
  // Only an explicit false drops the PINs.
  assert.strictEqual(codes.generateCodes({ purchasers: PURCHASERS, rng: seededRng(7), pinsRequired: undefined }).pins.length, 2);
});
t('assertCodesShape rejects weak or duplicate PINs and bad shapes', () => {
  const good = codes.generateCodes({ purchasers: PURCHASERS, rng: seededRng(11) });
  assert.doesNotThrow(() => codes.assertCodesShape(good));
  const dup = { ...good, duressPin: good.pins[0].pin };
  assert.throws(() => codes.assertCodesShape(dup), (e) => e.code === 'validation_failed' && /distinct/.test(e.message));
  assert.throws(() => codes.assertCodesShape({ ...good, duressPin: '1234' }), (e) => e.code === 'validation_failed' && e.field === 'duressPin');
  assert.throws(() => codes.assertCodesShape({ ...good, passcode: '' }), (e) => e.field === 'passcode');
  assert.throws(() => codes.assertCodesShape({ ...good, pins: [] }), (e) => e.field === 'pins');
  assert.throws(() => codes.assertCodesShape({ ...good, pins: [{ name: 'A', type: 'boss', pin: '2580' }] }), (e) => e.field === 'pins.0.type');
  assert.throws(() => codes.assertCodesShape(null), (e) => e.code === 'validation_failed');
});

// ===========================================================================
group('saveCodes / revealCodes (fake models)');

// Dotted $set applied onto the fake contract (alarm.codesVersion, alarm.documents.codeSheet …).
function applySet(obj, set) {
  for (const [p, v] of Object.entries(set || {})) {
    const keys = p.split('.');
    let cur = obj;
    for (const k of keys.slice(0, -1)) {
      if (!cur[k] || typeof cur[k] !== 'object') cur[k] = {};
      cur = cur[k];
    }
    cur[keys[keys.length - 1]] = v;
  }
}
function fakeContractModel(contract, rec) {
  return {
    findById: () => q(contract),
    updateOne: async (filter, update) => {
      rec.updates.push({ filter, update });
      // CAS on the version: only matches when the stored version is the expected one.
      const expectVersion = filter.$or ? filter.$or.map((o) => o['alarm.codesVersion']).filter((v) => typeof v === 'number')[0] : undefined;
      const stored = (contract.alarm && contract.alarm.codesVersion) || 0;
      if (expectVersion !== undefined && expectVersion !== stored) return { matchedCount: 0, modifiedCount: 0 };
      if (typeof filter['alarm.codesVersion'] === 'number' && filter['alarm.codesVersion'] !== stored) return { matchedCount: 0, modifiedCount: 0 };
      // The alarm.users CAS of generateAndSave: only when the list is empty.
      if (filter['alarm.users.0'] && filter['alarm.users.0'].$exists === false && Array.isArray(contract.alarm.users) && contract.alarm.users.length) {
        return { matchedCount: 0, modifiedCount: 0 };
      }
      applySet(contract, update.$set);
      return { matchedCount: 1, modifiedCount: 1 };
    },
  };
}
function fakeSecretModel(store, rec) {
  return {
    findOneAndUpdate: async (filter, update) => {
      rec.secretWrites.push({ filter, update });
      store.doc = { contract: filter.contract, ...update.$set, createdAt: new Date('2026-12-01T00:00:00Z'), updatedAt: new Date('2026-12-02T00:00:00Z') };
      return store.doc;
    },
    findOne: () => q(store.doc || null),
  };
}
function fakeDocumentModel(rec, { deletedCount = 1 } = {}) {
  return {
    deleteOne: async (filter) => {
      rec.docDeletes.push(filter);
      return { deletedCount };
    },
  };
}
function makeRec() {
  return { updates: [], secretWrites: [], events: [], docDeletes: [] };
}
const SAMPLE_CODES = () => codes.generateCodes({ purchasers: PURCHASERS, rng: seededRng(21) });
const noSecretsIn = (obj, gen) => {
  const s = JSON.stringify(obj);
  for (const v of [gen.passcode, gen.duressPhrase, gen.duressPin, ...gen.pins.map((p) => p.pin)]) {
    assert.ok(!s.includes(v), `secret "${v}" leaked into ${s.slice(0, 120)}`);
  }
};

t('first save: version 1, encrypted box, codes_generated with { version, users } and no values', async () => {
  const rec = makeRec();
  const store = {};
  const contract = { _id: 'c1', number: 'GA-2026-00001', lot: 'l1', project: 'p1', alarm: { codesVersion: 0 } };
  const gen = SAMPLE_CODES();
  await withDeps(
    codes,
    {
      AlarmContract: () => fakeContractModel(contract, rec),
      AlarmSecret: () => fakeSecretModel(store, rec),
      ContractDocument: () => fakeDocumentModel(rec),
      logContractEvent: async (ev) => rec.events.push(ev),
      now: () => new Date('2026-12-14T12:00:00Z'),
    },
    async () => {
      const r = await codes.saveCodes('c1', gen, { actor: 'user', actorName: 'Jane Example' });
      assert.deepStrictEqual(r, { version: 1 });
      assert.strictEqual(rec.docDeletes.length, 0, 'a first generation withdraws no code sheet');
      assert.strictEqual(rec.secretWrites.length, 1);
      const w = rec.secretWrites[0];
      assert.deepStrictEqual(w.filter, { contract: 'c1' });
      assert.strictEqual(w.update.$set.version, 1);
      assert.strictEqual(w.update.$set.createdBy, 'Jane Example');
      assert.ok(w.update.$set.box.startsWith('v1:'));
      assert.deepStrictEqual(JSON.parse(codes.secretBox.decrypt(w.update.$set.box)).pins.map((p) => p.pin), gen.pins.map((p) => p.pin));
      noSecretsIn(w.update.$set.box, gen);
      const stamp = rec.updates.find((u) => u.update.$set && 'alarm.codesVersion' in u.update.$set);
      assert.strictEqual(stamp.update.$set['alarm.codesVersion'], 1);
      assert.strictEqual(stamp.update.$set['alarm.codesViewedAt'], null);
      assert.ok(!('alarm.documents.codeSheet' in stamp.update.$set), 'no sheet pointer touched on a first generation');
      assert.strictEqual(rec.events.length, 1);
      assert.strictEqual(rec.events[0].type, 'codes_generated');
      assert.deepStrictEqual(rec.events[0].meta, { version: 1, users: 2 });
      noSecretsIn(rec.events, gen);
      noSecretsIn(rec.updates, gen);
    }
  );
});
t('second save needs regenerate:true, logs codes_regenerated version 2 and withdraws the stored code sheet', async () => {
  const rec = makeRec();
  const store = {};
  const contract = {
    _id: 'c1',
    number: 'GA-2026-00001',
    lot: 'l1',
    project: 'p1',
    alarm: {
      codesVersion: 1,
      codesGeneratedAt: new Date('2026-12-01T00:00:00Z'),
      codesViewedAt: new Date('2026-12-02T00:00:00Z'),
      codesViewedBy: 'Jane Example',
      documents: { codeSheet: 'doc-cs', codeSheetGeneratedAt: new Date('2026-12-03T00:00:00Z') },
    },
  };
  const gen = SAMPLE_CODES();
  await withDeps(
    codes,
    {
      AlarmContract: () => fakeContractModel(contract, rec),
      AlarmSecret: () => fakeSecretModel(store, rec),
      ContractDocument: () => fakeDocumentModel(rec),
      logContractEvent: async (ev) => rec.events.push(ev),
      now: () => new Date('2026-12-14T12:00:00Z'),
    },
    async () => {
      await assert.rejects(codes.saveCodes('c1', gen, { actor: 'user' }), (e) => e.code === 'invalid_state');
      assert.strictEqual(rec.docDeletes.length, 0, 'the refused save touches nothing');
      const r = await codes.saveCodes('c1', gen, { actor: 'user', regenerate: true });
      assert.deepStrictEqual(r, { version: 2 });
      // The CAS that bumps the version also drops the pointer to the old sheet…
      const bump = rec.updates.find((u) => u.update.$set && u.update.$set['alarm.codesVersion'] === 2);
      assert.strictEqual(bump.update.$set['alarm.documents.codeSheet'], null);
      assert.strictEqual(bump.update.$set['alarm.documents.codeSheetGeneratedAt'], null);
      assert.strictEqual(contract.alarm.documents.codeSheet, null);
      // …and the stored row goes once the new box is written.
      assert.deepStrictEqual(rec.docDeletes, [{ contract: 'c1', kind: 'code_sheet' }]);
      assert.strictEqual(rec.events.at(-1).type, 'codes_regenerated');
      assert.deepStrictEqual(rec.events.at(-1).meta, { version: 2, users: 2, codeSheetInvalidated: true });
      assert.ok(/code sheet was withdrawn/.test(rec.events.at(-1).message));
      noSecretsIn(rec.events, gen);
    }
  );
  // A failed row delete is warned about, never thrown (the pointer is gone and
  // the download route refuses a stale sheet anyway).
  const rec2 = makeRec();
  const contract2 = { _id: 'c1', alarm: { codesVersion: 1, documents: { codeSheet: 'doc-cs' } } };
  const warn = console.warn;
  const warnings = [];
  console.warn = (...a) => warnings.push(a.join(' '));
  try {
    await withDeps(
      codes,
      {
        AlarmContract: () => fakeContractModel(contract2, rec2),
        AlarmSecret: () => fakeSecretModel({}, rec2),
        ContractDocument: () => ({
          deleteOne: async () => {
            throw new Error('mongo hiccup');
          },
        }),
        logContractEvent: async (ev) => rec2.events.push(ev),
      },
      async () => {
        assert.deepStrictEqual(await codes.saveCodes('c1', SAMPLE_CODES(), { regenerate: true }), { version: 2 });
        assert.ok(warnings.some((w) => /stale code sheet not deleted/.test(w)));
        assert.strictEqual(rec2.events.at(-1).type, 'codes_regenerated');
      }
    );
  } finally {
    console.warn = warn;
  }
});
t('losing the version race → invalid_state, nothing written to AlarmSecret', async () => {
  const rec = makeRec();
  const store = {};
  const contract = { _id: 'c1', alarm: { codesVersion: 0 } };
  const model = fakeContractModel(contract, rec);
  // Someone bumps the version between the read and the CAS.
  model.findById = () => q({ ...contract, alarm: { codesVersion: 0 } });
  contract.alarm.codesVersion = 1;
  await withDeps(
    codes,
    { AlarmContract: () => model, AlarmSecret: () => fakeSecretModel(store, rec), logContractEvent: async (ev) => rec.events.push(ev) },
    async () => {
      await assert.rejects(codes.saveCodes('c1', SAMPLE_CODES(), { actor: 'user' }), (e) => e.code === 'invalid_state');
      assert.strictEqual(rec.secretWrites.length, 0);
      assert.strictEqual(rec.events.length, 0);
    }
  );
});
t('a failed box write rolls back every field it changed (version, generatedAt, view audit, code sheet pointer) and rethrows', async () => {
  const rec = makeRec();
  const contract = { _id: 'c1', alarm: { codesVersion: 0 } };
  const broken = () => ({
    findOneAndUpdate: async () => {
      throw new Error('mongo down');
    },
  });
  await withDeps(
    codes,
    { AlarmContract: () => fakeContractModel(contract, rec), AlarmSecret: broken, ContractDocument: () => fakeDocumentModel(rec), logContractEvent: async (ev) => rec.events.push(ev) },
    async () => {
      await assert.rejects(codes.saveCodes('c1', SAMPLE_CODES(), { actor: 'user' }), /mongo down/);
      const rollback = rec.updates.at(-1);
      assert.deepStrictEqual(rollback.filter, { _id: 'c1', 'alarm.codesVersion': 1 });
      assert.deepStrictEqual(rollback.update.$set, {
        'alarm.codesVersion': 0,
        'alarm.codesGeneratedAt': null,
        'alarm.codesViewedAt': null,
        'alarm.codesViewedBy': '',
        'alarm.codesSource': '',
      });
      assert.strictEqual(rec.events.length, 0);
    }
  );
  // Regenerate: the previous audit trail and the code sheet pointer come back
  // too, and the stored row is NOT deleted.
  const rec2 = makeRec();
  const generatedAt = new Date('2026-12-01T00:00:00Z');
  const viewedAt = new Date('2026-12-02T00:00:00Z');
  const sheetAt = new Date('2026-12-03T00:00:00Z');
  const contract2 = {
    _id: 'c1',
    alarm: {
      codesVersion: 1,
      codesGeneratedAt: generatedAt,
      codesViewedAt: viewedAt,
      codesViewedBy: 'Jane Example',
      codesSource: 'staff',
      documents: { codeSheet: 'doc-cs', codeSheetGeneratedAt: sheetAt },
    },
  };
  await withDeps(
    codes,
    { AlarmContract: () => fakeContractModel(contract2, rec2), AlarmSecret: broken, ContractDocument: () => fakeDocumentModel(rec2), logContractEvent: async (ev) => rec2.events.push(ev) },
    async () => {
      await assert.rejects(codes.saveCodes('c1', SAMPLE_CODES(), { actor: 'user', regenerate: true }), /mongo down/);
      const rollback = rec2.updates.at(-1);
      assert.deepStrictEqual(rollback.update.$set, {
        'alarm.codesVersion': 1,
        'alarm.codesGeneratedAt': generatedAt,
        'alarm.codesViewedAt': viewedAt,
        'alarm.codesViewedBy': 'Jane Example',
        'alarm.codesSource': 'staff',
        'alarm.documents.codeSheet': 'doc-cs',
        'alarm.documents.codeSheetGeneratedAt': sheetAt,
      });
      assert.deepStrictEqual(contract2.alarm, {
        codesVersion: 1,
        codesGeneratedAt: generatedAt,
        codesViewedAt: viewedAt,
        codesViewedBy: 'Jane Example',
        codesSource: 'staff',
        documents: { codeSheet: 'doc-cs', codeSheetGeneratedAt: sheetAt },
      });
      assert.strictEqual(rec2.docDeletes.length, 0, 'the old sheet is still valid: not deleted');
      assert.strictEqual(rec2.events.length, 0);
    }
  );
});
t('reveal decrypts, audits codes_viewed { version } and stamps the viewer; audit:false is silent', async () => {
  const rec = makeRec();
  const store = {};
  const contract = { _id: 'c1', alarm: { codesVersion: 0 } };
  const gen = SAMPLE_CODES();
  await withDeps(
    codes,
    {
      AlarmContract: () => fakeContractModel(contract, rec),
      AlarmSecret: () => fakeSecretModel(store, rec),
      logContractEvent: async (ev) => rec.events.push(ev),
      now: () => new Date('2026-12-14T12:00:00Z'),
    },
    async () => {
      await codes.saveCodes('c1', gen, { actor: 'user', actorName: 'Jane Example' });
      const r = await codes.revealCodes('c1', { actor: 'user', actorName: 'Jane Example' });
      assert.strictEqual(r.passcode, gen.passcode);
      assert.strictEqual(r.duressPhrase, gen.duressPhrase);
      assert.strictEqual(r.duressPin, gen.duressPin);
      assert.deepStrictEqual(r.pins.map((p) => p.pin), gen.pins.map((p) => p.pin));
      assert.strictEqual(r.version, 1);
      assert.ok(r.generatedAt instanceof Date);
      const viewed = rec.events.find((e) => e.type === 'codes_viewed');
      assert.ok(viewed);
      assert.deepStrictEqual(viewed.meta, { version: 1 });
      assert.strictEqual(viewed.actorName, 'Jane Example');
      noSecretsIn(rec.events, gen);
      const stamp = rec.updates.find((u) => u.update.$set && u.update.$set['alarm.codesViewedBy'] === 'Jane Example');
      assert.ok(stamp && stamp.update.$set['alarm.codesViewedAt'] instanceof Date);

      const before = rec.events.length;
      await codes.revealCodes('c1', { actor: 'system', audit: false });
      assert.strictEqual(rec.events.length, before, 'audit:false logs nothing');

      // `via` names how the values were shown (meta.via + a message suffix).
      await codes.revealCodes('c1', { actor: 'user', actorName: 'Jane Example', via: 'code_sheet' });
      const viaEv = rec.events.at(-1);
      assert.strictEqual(viaEv.type, 'codes_viewed');
      assert.deepStrictEqual(viaEv.meta, { version: 1, via: 'code_sheet' });
      assert.strictEqual(viaEv.message, 'Panel codes revealed (code sheet rendered)');
      await codes.revealCodes('c1', { actor: 'user', via: 'reveal' });
      assert.strictEqual(rec.events.at(-1).message, 'Panel codes revealed');
      assert.deepStrictEqual(rec.events.at(-1).meta, { version: 1, via: 'reveal' });
      noSecretsIn(rec.events, gen);
    }
  );
});
t('auditCodesViewed stamps the viewer and logs codes_viewed { version, via, …meta } (the stored-sheet download path)', async () => {
  const rec = makeRec();
  const contract = { _id: 'c1', number: 'GA-2026-00001', lot: 'l1', project: 'p1', alarm: { codesVersion: 3 } };
  await withDeps(
    codes,
    { AlarmContract: () => fakeContractModel(contract, rec), logContractEvent: async (ev) => rec.events.push(ev), now: () => new Date('2026-12-14T12:00:00Z') },
    async () => {
      await codes.auditCodesViewed(contract, { actor: 'user', actorName: 'Jane Example', via: 'download', version: 3, meta: { documentId: 'doc-cs' } });
      assert.deepStrictEqual(rec.updates[0].filter, { _id: 'c1' });
      assert.deepStrictEqual(rec.updates[0].update.$set, { 'alarm.codesViewedAt': new Date('2026-12-14T12:00:00Z'), 'alarm.codesViewedBy': 'Jane Example' });
      assert.strictEqual(rec.events.length, 1);
      assert.strictEqual(rec.events[0].type, 'codes_viewed');
      assert.strictEqual(rec.events[0].contract, contract);
      assert.strictEqual(rec.events[0].message, 'Panel codes revealed (stored code sheet downloaded)');
      assert.deepStrictEqual(rec.events[0].meta, { version: 3, via: 'download', documentId: 'doc-cs' });
      // Unknown via values are kept (trimmed) as the label; a missing version reads 1.
      await codes.auditCodesViewed('c1', { actor: 'homeowner', via: 'x'.repeat(50) });
      assert.strictEqual(rec.events[1].meta.via.length, 40);
      assert.strictEqual(rec.events[1].meta.version, 1);
      assert.strictEqual(rec.updates[1].update.$set['alarm.codesViewedBy'], 'homeowner');
    }
  );
  assert.deepStrictEqual([...codes.PERSON_ACTORS].sort(), ['homeowner', 'user']);
});

// ===========================================================================
group('generateAndSave (the codes/generate route flow)');

t('first generation: draws for the purchasers, saves version 1, keeps the derived PIN holders as alarm.users, returns the values once', async () => {
  const rec = makeRec();
  const store = {};
  const contract = { _id: 'c1', number: 'GA-2026-00001', lot: 'l1', project: 'p1', purchasers: PURCHASERS, alarm: { codesVersion: 0, users: [] } };
  await withDeps(
    codes,
    {
      AlarmContract: () => fakeContractModel(contract, rec),
      AlarmSecret: () => fakeSecretModel(store, rec),
      ContractDocument: () => fakeDocumentModel(rec),
      logContractEvent: async (ev) => rec.events.push(ev),
    },
    async () => {
      const r = await codes.generateAndSave('c1', { actor: 'user', actorName: 'Jane Example', rng: seededRng(7) });
      assert.strictEqual(r.version, 1);
      assert.deepStrictEqual(r.codes, codes.generateCodes({ purchasers: PURCHASERS, rng: seededRng(7) }));
      const usersWrite = rec.updates.find((u) => u.update.$set && 'alarm.users' in u.update.$set);
      assert.deepStrictEqual(usersWrite.filter, { _id: 'c1', 'alarm.users.0': { $exists: false } });
      assert.deepStrictEqual(usersWrite.update.$set['alarm.users'], [
        { name: 'Jordan Rivera', type: 'main', purchaserIndex: 0 },
        { name: 'Sam Rivera', type: 'user', purchaserIndex: 1 },
      ]);
      assert.strictEqual(contract.alarm.codesVersion, 1);
      assert.strictEqual(rec.events.at(-1).type, 'codes_generated');
      noSecretsIn(rec.events, r.codes);
      noSecretsIn(rec.updates, r.codes);
    }
  );
});
t('existing codes need regenerate:true (nothing written otherwise); regenerate draws for the recorded PIN holders and leaves alarm.users alone', async () => {
  const rec = makeRec();
  const store = {};
  const contract = {
    _id: 'c1',
    clientType: 'lot',
    lot: 'l1',
    purchasers: PURCHASERS,
    alarm: { codesVersion: 1, users: [{ name: 'Nanny', type: 'user', purchaserIndex: null }, { name: 'Jordan Rivera', type: 'main', purchaserIndex: 0 }], documents: {} },
  };
  await withDeps(
    codes,
    {
      AlarmContract: () => fakeContractModel(contract, rec),
      AlarmSecret: () => fakeSecretModel(store, rec),
      ContractDocument: () => fakeDocumentModel(rec),
      logContractEvent: async (ev) => rec.events.push(ev),
    },
    async () => {
      await assert.rejects(codes.generateAndSave('c1', { actor: 'user' }), (e) => e.code === 'invalid_state' && /regenerate/.test(e.message));
      assert.strictEqual(rec.updates.length, 0);
      assert.strictEqual(rec.secretWrites.length, 0);
      const r = await codes.generateAndSave('c1', { actor: 'user', regenerate: true, rng: seededRng(3) });
      assert.strictEqual(r.version, 2);
      assert.deepStrictEqual(r.codes.pins.map((p) => `${p.name}:${p.type}`), ['Nanny:user', 'Jordan Rivera:main']);
      assert.ok(!rec.updates.some((u) => u.update.$set && 'alarm.users' in u.update.$set), 'recorded PIN holders are kept');
      assert.strictEqual(rec.events.at(-1).type, 'codes_regenerated');
    }
  );
  await withDeps(codes, { AlarmContract: () => ({ findById: () => q(null) }) }, async () => {
    await assert.rejects(codes.generateAndSave('nope', {}), (e) => e.code === 'not_found');
  });
});
// A custom (monitoring-only) client, like contract #8 of the harness.
const customContract = (alarm = {}) => ({
  _id: 'c8',
  number: 'GA-2026-00008',
  clientType: 'custom',
  lot: null,
  project: null,
  purchasers: [{ role: 'buyer', name: 'Jane Example', email: 'jane@example.com', phone: '416-555-0100', signs: true }],
  property: { address: '14 King Street West', city: 'Toronto' },
  alarm: { codesVersion: 0, users: [], callList: [], documents: {}, ...alarm },
});
const phrasesOnly = (r) => {
  assert.deepStrictEqual(r.codes.pins, [], 'no keypad PINs');
  assert.strictEqual(r.codes.duressPin, '', 'no duress PIN');
  assert.ok(r.codes.passcode && r.codes.duressPhrase && r.codes.passcode !== r.codes.duressPhrase);
};
t('V-01: a custom client whose panel we do not program gets the disarm phrase and duress word only; no PINs or PIN holders are saved', async () => {
  const rec = makeRec();
  const store = {};
  const contract = customContract();
  let settingReads = 0;
  await withDeps(
    codes,
    {
      AlarmContract: () => fakeContractModel(contract, rec),
      AlarmSecret: () => fakeSecretModel(store, rec),
      ContractDocument: () => fakeDocumentModel(rec),
      getSetting: async () => {
        settingReads += 1;
        return { alarm: { programCustomPanels: false } };
      },
      logContractEvent: async (ev) => rec.events.push(ev),
      now: () => new Date('2026-12-14T12:00:00Z'),
    },
    async () => {
      const r = await codes.generateAndSave('c8', { actor: 'user', actorName: 'Sam Example', rng: seededRng(7) });
      assert.strictEqual(settingReads, 1, 'a custom client reads the Setting');
      assert.strictEqual(r.pinsRequired, false);
      assert.strictEqual(r.version, 1);
      phrasesOnly(r);
      assert.deepStrictEqual(r.codes, codes.generateCodes({ rng: seededRng(7), pinsRequired: false }));
      // The box holds the two phrases and nothing else.
      const box = JSON.parse(codes.secretBox.decrypt(store.doc.box));
      assert.deepStrictEqual(box, { passcode: r.codes.passcode, duressPhrase: r.codes.duressPhrase, duressPin: '', pins: [] });
      assert.ok(!rec.updates.some((u) => u.update.$set && 'alarm.users' in u.update.$set), 'no PIN holders written');
      assert.deepStrictEqual(contract.alarm.users, []);
      const ev = rec.events.at(-1);
      assert.strictEqual(ev.type, 'codes_generated');
      assert.deepStrictEqual(ev.meta, { version: 1, users: 0 });
      assert.match(ev.message, /no keypad PINs/);
      const logged = JSON.stringify([rec.events, rec.updates]);
      for (const v of [r.codes.passcode, r.codes.duressPhrase]) assert.ok(!logged.includes(v), `"${v}" leaked`);
      // The code sheet made from these codes has no keypad section.
      const templates = require('../contracts/templates');
      const setting = { ...templates.sampleSetting(), alarm: { ...templates.sampleSetting().alarm, programCustomPanels: false } };
      assert.strictEqual(templates.buildContext({ contract, setting, codes: box }).codes.pinsRequired, '');
      const tpl = require('../contracts/templateDefaults').defaultTemplate('code_sheet');
      const text = pdfText(await templates.renderDocumentTemplate(tpl, { contract, setting, codes: box, logo: null, meta: { compress: false } }));
      assert.ok(text.includes(r.codes.passcode) && text.includes(r.codes.duressPhrase), 'the two phrases are printed');
      for (const no of ['Keypad codes', 'Duress PIN', 'duress PIN']) assert.ok(!text.includes(no), `the custom code sheet prints "${no}"`);
    }
  );
});
t('V-01: regenerating a custom client without PINs keeps PIN holders already on file and stores the phrases only; with programCustomPanels on it draws PINs', async () => {
  const rec = makeRec();
  const store = {};
  const holders = [{ name: 'Jane Example', type: 'main', purchaserIndex: 0 }];
  const contract = customContract({ codesVersion: 1, users: holders.map((h) => ({ ...h })) });
  await withDeps(
    codes,
    {
      AlarmContract: () => fakeContractModel(contract, rec),
      AlarmSecret: () => fakeSecretModel(store, rec),
      ContractDocument: () => fakeDocumentModel(rec),
      getSetting: async () => ({ alarm: {} }),
      logContractEvent: async (ev) => rec.events.push(ev),
    },
    async () => {
      const r = await codes.generateAndSave('c8', { actor: 'user', regenerate: true, rng: seededRng(3) });
      assert.strictEqual(r.version, 2);
      phrasesOnly(r);
      assert.deepStrictEqual(contract.alarm.users, holders, 'stored PIN holders are not deleted');
      assert.strictEqual(rec.events.at(-1).type, 'codes_regenerated');
      assert.match(rec.events.at(-1).message, /^Panel codes regenerated \(disarm phrase and duress word only, no keypad PINs\)/);
    }
  );
  // We program this client's panel: PINs like a lot client, holders from the purchasers.
  const rec2 = makeRec();
  const programmed = customContract();
  await withDeps(
    codes,
    {
      AlarmContract: () => fakeContractModel(programmed, rec2),
      AlarmSecret: () => fakeSecretModel({}, rec2),
      ContractDocument: () => fakeDocumentModel(rec2),
      logContractEvent: async (ev) => rec2.events.push(ev),
    },
    async () => {
      // The caller's setting is used as given (no second read).
      const r = await codes.generateAndSave('c8', { actor: 'user', rng: seededRng(5), setting: { alarm: { programCustomPanels: true } } });
      assert.strictEqual(r.pinsRequired, true);
      assert.strictEqual(r.codes.pins.length, 1);
      assert.ok(/^\d{4}$/.test(r.codes.duressPin));
      assert.deepStrictEqual(programmed.alarm.users, [{ name: 'Jane Example', type: 'main', purchaserIndex: 0 }]);
    }
  );
});
t('V-01: a lot client always gets PINs and never reads the Setting', async () => {
  const rec = makeRec();
  const contract = { _id: 'c1', number: 'GA-2026-00001', clientType: 'lot', lot: 'l1', project: 'p1', purchasers: PURCHASERS, alarm: { codesVersion: 0, users: [] } };
  await withDeps(
    codes,
    {
      AlarmContract: () => fakeContractModel(contract, rec),
      AlarmSecret: () => fakeSecretModel({}, rec),
      ContractDocument: () => fakeDocumentModel(rec),
      getSetting: async () => {
        throw new Error('a lot client must not read the Setting');
      },
      logContractEvent: async (ev) => rec.events.push(ev),
    },
    async () => {
      const r = await codes.generateAndSave('c1', { actor: 'user', rng: seededRng(9) });
      assert.strictEqual(r.pinsRequired, true);
      assert.strictEqual(r.codes.pins.length, 2);
      assert.match(rec.events.at(-1).message, /\(2 user PINs \+ duress\)/);
    }
  );
});
t('saveCodes({pinsRequired: false}) accepts the two phrases; without it phrases-only codes are refused before anything is written', async () => {
  const rec = makeRec();
  const contract = customContract();
  const phrases = codes.generateCodes({ rng: seededRng(4), pinsRequired: false });
  await withDeps(
    codes,
    {
      AlarmContract: () => fakeContractModel(contract, rec),
      AlarmSecret: () => fakeSecretModel({}, rec),
      ContractDocument: () => fakeDocumentModel(rec),
      logContractEvent: async (ev) => rec.events.push(ev),
    },
    async () => {
      await assert.rejects(codes.saveCodes('c8', phrases, { actor: 'user' }), (e) => e.code === 'validation_failed' && e.field === 'duressPin');
      assert.strictEqual(rec.updates.length + rec.secretWrites.length, 0);
      const withPins = codes.generateCodes({ purchasers: PURCHASERS, rng: seededRng(4) });
      await assert.rejects(codes.saveCodes('c8', withPins, { actor: 'user', pinsRequired: false }), (e) => e.field === 'pins');
      assert.deepStrictEqual(await codes.saveCodes('c8', phrases, { actor: 'user', pinsRequired: false }), { version: 1 });
    }
  );
});
t('reveal without codes → not_found; an unreadable box → invalid_state', async () => {
  await withDeps(codes, { AlarmSecret: () => ({ findOne: () => q(null) }) }, async () => {
    await assert.rejects(codes.revealCodes('c1'), (e) => e.code === 'not_found');
  });
  await withDeps(
    codes,
    { AlarmSecret: () => ({ findOne: () => q({ box: codes.secretBox.encrypt('{}', 'another-key'), version: 1 }) }), AlarmContract: () => ({ updateOne: async () => ({}) }) },
    async () => {
      await assert.rejects(codes.revealCodes('c1', { audit: false }), (e) => e.code === 'invalid_state' && /APP_ENCRYPTION_KEY/.test(e.message));
    }
  );
});

// ===========================================================================
group('monitoring setup: replaceCodes / codesFlags / exclude (S4, §4.2-§4.6)');

const TYPED_CODES = () => ({
  passcode: 'Maple Harbour',
  duressPhrase: 'Blue Lantern',
  duressPin: '2580',
  pins: [
    { name: 'Jordan Rivera', type: 'main', pin: '7391', purchaserIndex: 0 },
    { name: 'Sam Rivera', type: 'user', pin: '4826', purchaserIndex: 1 },
  ],
});

t('assertCodesShape pinsRequired:false accepts code words only and refuses PINs', () => {
  const words = { passcode: 'Maple Harbour', duressPhrase: 'Blue Lantern', duressPin: '', pins: [] };
  assert.doesNotThrow(() => codes.assertCodesShape(words, { pinsRequired: false }));
  assert.doesNotThrow(() => codes.assertCodesShape({ passcode: 'Maple Harbour', duressPhrase: 'Blue Lantern' }, { pinsRequired: false }));
  assert.throws(() => codes.assertCodesShape({ ...words, pins: [{ name: 'A', type: 'main', pin: '7391' }] }, { pinsRequired: false }), (e) => e.field === 'pins');
  assert.throws(() => codes.assertCodesShape({ ...words, duressPin: '2580' }, { pinsRequired: false }), (e) => e.field === 'duressPin');
  // The default still requires PINs.
  assert.throws(() => codes.assertCodesShape(words), (e) => e.field === 'duressPin' || e.field === 'pins');
});

t('saveCodes records codesSource generated (and restores the previous source on failure, see above)', async () => {
  const rec = makeRec();
  const store = {};
  const contract = { _id: 'c1', alarm: { codesVersion: 0 } };
  await withDeps(
    codes,
    {
      AlarmContract: () => fakeContractModel(contract, rec),
      AlarmSecret: () => fakeSecretModel(store, rec),
      ContractDocument: () => fakeDocumentModel(rec),
      logContractEvent: async (ev) => rec.events.push(ev),
    },
    async () => {
      await codes.saveCodes('c1', SAMPLE_CODES(), { actor: 'system' });
      assert.strictEqual(contract.alarm.codesSource, 'generated');
    }
  );
});

t('replaceCodes (homeowner, first time): version 1, source, setup.codesUpdatedAt, PIN holders kept, sheet withdrawn, setup_codes_saved without values', async () => {
  const rec = makeRec();
  const store = {};
  const contract = { _id: 'c1', number: 'GA-2026-00001', alarm: { codesVersion: 0, users: [], documents: {} } };
  const typed = TYPED_CODES();
  await withDeps(
    codes,
    {
      AlarmContract: () => fakeContractModel(contract, rec),
      AlarmSecret: () => fakeSecretModel(store, rec),
      ContractDocument: () => fakeDocumentModel(rec, { deletedCount: 0 }),
      logContractEvent: async (ev) => rec.events.push(ev),
      now: () => new Date('2026-12-14T12:00:00Z'),
    },
    async () => {
      const r = await codes.replaceCodes('c1', typed, { actor: 'homeowner', actorName: 'jane@example.com', source: 'homeowner', meta: { ip: '203.0.113.7' } });
      assert.deepStrictEqual(r, { version: 1, codeSheetWithdrawn: false });
      assert.strictEqual(contract.alarm.codesVersion, 1);
      assert.strictEqual(contract.alarm.codesSource, 'homeowner');
      assert.strictEqual(contract.alarm.setup.codesUpdatedAt.toISOString(), '2026-12-14T12:00:00.000Z');
      assert.deepStrictEqual(contract.alarm.users, [
        { name: 'Jordan Rivera', type: 'main', purchaserIndex: 0 },
        { name: 'Sam Rivera', type: 'user', purchaserIndex: 1 },
      ]);
      // The stored legacy sheet is always looked for and deleted.
      assert.deepStrictEqual(rec.docDeletes, [{ contract: 'c1', kind: 'code_sheet' }]);
      const box = JSON.parse(codes.secretBox.decrypt(store.doc.box));
      assert.strictEqual(box.passcode, 'Maple Harbour');
      assert.strictEqual(store.doc.version, 1);
      const ev = rec.events.at(-1);
      assert.strictEqual(ev.type, 'setup_codes_saved');
      assert.strictEqual(ev.actor, 'homeowner');
      assert.deepStrictEqual(ev.meta, { ip: '203.0.113.7', version: 1, source: 'homeowner', users: 2, replaced: false });
      noSecretsIn(rec.events, typed);
      noSecretsIn(rec.updates, typed);
    }
  );
});

t('replaceCodes replaces existing codes without a regenerate flag (version + 1) and withdraws a stored code sheet', async () => {
  const rec = makeRec();
  const store = {};
  const contract = { _id: 'c1', alarm: { codesVersion: 2, codesSource: 'generated', users: [{ name: 'Old', type: 'main', purchaserIndex: null }], documents: { codeSheet: 'doc-cs' } } };
  await withDeps(
    codes,
    {
      AlarmContract: () => fakeContractModel(contract, rec),
      AlarmSecret: () => fakeSecretModel(store, rec),
      ContractDocument: () => fakeDocumentModel(rec),
      logContractEvent: async (ev) => rec.events.push(ev),
    },
    async () => {
      const r = await codes.replaceCodes('c1', TYPED_CODES(), { actor: 'user', actorName: 'Jane Example', source: 'staff' });
      assert.deepStrictEqual(r, { version: 3, codeSheetWithdrawn: true });
      assert.strictEqual(contract.alarm.codesSource, 'staff');
      assert.strictEqual(contract.alarm.documents.codeSheet, null);
      const cas = rec.updates[0].filter;
      assert.deepStrictEqual(cas.$or, [{ 'alarm.codesVersion': 2 }]);
      assert.ok(/changed by staff/.test(rec.events.at(-1).message));
      assert.strictEqual(rec.events.at(-1).meta.codeSheetInvalidated, true);
    }
  );
});

t('replaceCodes with pinsRequired:false stores code words only and leaves alarm.users alone; bad source / PINs are refused', async () => {
  const rec = makeRec();
  const store = {};
  const users = [{ name: 'Jordan Rivera', type: 'main', purchaserIndex: 0 }];
  const contract = { _id: 'c1', alarm: { codesVersion: 0, users, documents: {} } };
  await withDeps(
    codes,
    {
      AlarmContract: () => fakeContractModel(contract, rec),
      AlarmSecret: () => fakeSecretModel(store, rec),
      ContractDocument: () => fakeDocumentModel(rec, { deletedCount: 0 }),
      logContractEvent: async (ev) => rec.events.push(ev),
    },
    async () => {
      await assert.rejects(codes.replaceCodes('c1', TYPED_CODES(), { source: 'homeowner', pinsRequired: false }), (e) => e.code === 'validation_failed' && e.field === 'pins');
      await assert.rejects(codes.replaceCodes('c1', TYPED_CODES(), { source: 'generated' }), (e) => e.code === 'validation_failed' && e.field === 'source');
      assert.strictEqual(rec.updates.length, 0);
      const words = { passcode: 'Maple Harbour', duressPhrase: 'Blue Lantern', duressPin: '', pins: [] };
      const r = await codes.replaceCodes('c1', words, { actor: 'homeowner', source: 'homeowner', pinsRequired: false });
      assert.strictEqual(r.version, 1);
      assert.strictEqual(contract.alarm.users, users, 'PIN holders untouched');
      const box = JSON.parse(codes.secretBox.decrypt(store.doc.box));
      assert.deepStrictEqual(box, { passcode: 'Maple Harbour', duressPhrase: 'Blue Lantern', duressPin: '', pins: [] });
      assert.ok(/code words only/.test(rec.events.at(-1).message));
    }
  );
});

t('replaceCodes: a failed box write restores every field (incl. source, setup.codesUpdatedAt, users, sheet pointer); a lost race writes nothing', async () => {
  const rec = makeRec();
  const updatedAt = new Date('2026-12-01T00:00:00Z');
  const contract = {
    _id: 'c1',
    alarm: { codesVersion: 1, codesSource: 'homeowner', users: [{ name: 'Old', type: 'main', purchaserIndex: null }], setup: { codesUpdatedAt: updatedAt }, documents: { codeSheet: 'doc-cs' } },
  };
  const broken = () => ({
    findOneAndUpdate: async () => {
      throw new Error('mongo down');
    },
  });
  await withDeps(
    codes,
    { AlarmContract: () => fakeContractModel(contract, rec), AlarmSecret: broken, ContractDocument: () => fakeDocumentModel(rec), logContractEvent: async (ev) => rec.events.push(ev) },
    async () => {
      await assert.rejects(codes.replaceCodes('c1', TYPED_CODES(), { actor: 'homeowner', source: 'homeowner' }), /mongo down/);
      const rollback = rec.updates.at(-1);
      assert.deepStrictEqual(rollback.filter, { _id: 'c1', 'alarm.codesVersion': 2 });
      assert.strictEqual(rollback.update.$set['alarm.codesVersion'], 1);
      assert.strictEqual(rollback.update.$set['alarm.codesSource'], 'homeowner');
      assert.strictEqual(rollback.update.$set['alarm.setup.codesUpdatedAt'], updatedAt);
      assert.strictEqual(rollback.update.$set['alarm.documents.codeSheet'], 'doc-cs');
      assert.deepStrictEqual(rollback.update.$set['alarm.users'], [{ name: 'Old', type: 'main', purchaserIndex: null }]);
      assert.strictEqual(rec.docDeletes.length, 0, 'the stored sheet survives a failed save');
      assert.strictEqual(rec.events.length, 0);
    }
  );
  const rec2 = makeRec();
  const raced = {
    findById: () => q({ _id: 'c1', alarm: { codesVersion: 1 } }),
    updateOne: async (filter, update) => {
      rec2.updates.push({ filter, update });
      return { matchedCount: 0, modifiedCount: 0 };
    },
  };
  await withDeps(codes, { AlarmContract: () => raced, AlarmSecret: () => fakeSecretModel({}, rec2), logContractEvent: async (ev) => rec2.events.push(ev) }, async () => {
    await assert.rejects(codes.replaceCodes('c1', TYPED_CODES(), { source: 'staff' }), (e) => e.code === 'invalid_state');
    assert.strictEqual(rec2.secretWrites.length, 0);
  });
});

t('codesFlags: nothing stored / what is set (names and types only, no values) / an unreadable box', async () => {
  await withDeps(codes, { AlarmSecret: () => ({ findOne: () => q(null) }) }, async () => {
    const f = await codes.codesFlags('c1');
    assert.deepStrictEqual(f, { set: false, version: 0, updatedAt: null, hasPasscode: false, hasDuressPhrase: false, hasDuressPin: false, pins: [], unreadable: false });
  });
  const typed = TYPED_CODES();
  const at = new Date('2026-12-02T00:00:00Z');
  await withDeps(codes, { AlarmSecret: () => ({ findOne: () => q({ box: codes.secretBox.encrypt(JSON.stringify(typed)), version: 4, updatedAt: at }) }) }, async () => {
    const f = await codes.codesFlags('c1');
    assert.deepStrictEqual(f, {
      set: true,
      version: 4,
      updatedAt: at,
      hasPasscode: true,
      hasDuressPhrase: true,
      hasDuressPin: true,
      pins: [
        { name: 'Jordan Rivera', type: 'main' },
        { name: 'Sam Rivera', type: 'user' },
      ],
      unreadable: false,
    });
    noSecretsIn(f, typed);
  });
  await withDeps(codes, { AlarmSecret: () => ({ findOne: () => q({ box: codes.secretBox.encrypt('{}', 'another-key'), version: 1 }) }) }, async () => {
    const f = await codes.codesFlags('c1');
    assert.strictEqual(f.set, true);
    assert.strictEqual(f.unreadable, true);
    assert.strictEqual(f.hasPasscode, false);
  });
});

t('generateAndSave passes the household exclusion set (phone endings, street number) to generateCodes', async () => {
  // The first PIN this seed would draw becomes a purchaser's phone ending.
  const plain = codes.generateCodes({ purchasers: PURCHASERS, rng: seededRng(11) });
  const first = plain.pins[0].pin;
  const purchasers = [{ ...PURCHASERS[0], phone: `416-555-${first}` }, PURCHASERS[1]];
  const rec = makeRec();
  const contract = { _id: 'c1', clientType: 'lot', lot: 'l1', purchasers, property: { address: '12 Example Street' }, alarm: { codesVersion: 0, users: [], callList: [] } };
  await withDeps(
    codes,
    {
      AlarmContract: () => fakeContractModel(contract, rec),
      AlarmSecret: () => fakeSecretModel({}, rec),
      ContractDocument: () => fakeDocumentModel(rec),
      logContractEvent: async (ev) => rec.events.push(ev),
    },
    async () => {
      const r = await codes.generateAndSave('c1', { actor: 'user', rng: seededRng(11) });
      const all = [r.codes.duressPin, ...r.codes.pins.map((p) => p.pin)];
      assert.ok(!all.includes(first), `${first} is a purchaser's phone ending and must be redrawn`);
      assert.ok(!all.includes('0101'), 'the other purchaser phone ending is excluded too');
    }
  );
});

// ===========================================================================
group('formatAccountNumber / assignAccountNumber');

t('formatAccountNumber pads to the configured digits and never truncates', () => {
  assert.strictEqual(alarmAccount.formatAccountNumber('AK', 84501, 5), 'AK84501');
  assert.strictEqual(alarmAccount.formatAccountNumber('AK', 7, 5), 'AK00007');
  assert.strictEqual(alarmAccount.formatAccountNumber(' ak ', 7, 5), 'AK00007');
  assert.strictEqual(alarmAccount.formatAccountNumber('AK', 123456789, 5), 'AK123456789');
  assert.strictEqual(alarmAccount.formatAccountNumber('', 1, 3), 'AK001');
  assert.strictEqual(alarmAccount.formatAccountNumber('APX', 42), 'APX00042');
  assert.throws(() => alarmAccount.formatAccountNumber('AK', -1, 5), (e) => e.code === 'validation_failed');
  assert.throws(() => alarmAccount.formatAccountNumber('AK', 'x', 5), (e) => e.code === 'validation_failed');
});

function fakeSetting(seq0, rec) {
  const state = { seq: seq0 };
  return {
    getSingleton: async () => ({ alarm: {} }),
    findOneAndUpdate: (filter, update) => {
      rec.settingUpdates.push({ filter, update });
      state.seq += update.$inc['alarm.accountSeq'];
      return q({ alarm: { accountSeq: state.seq, accountPrefix: 'AK', accountDigits: 5 } });
    },
  };
}

t('assigns the next number ($inc on the singleton), CAS on an empty field, logs account_assigned', async () => {
  const rec = { settingUpdates: [], updates: [], events: [] };
  const contract = { _id: 'c1', number: 'GA-2026-00001', lot: 'l1', project: 'p1', alarm: { accountNumber: '' } };
  const setting = fakeSetting(84500, rec); // one singleton, like the real model
  await withDeps(
    alarmAccount,
    {
      Setting: () => setting,
      AlarmContract: () => ({
        findById: () => q(contract),
        updateOne: async (filter, update) => {
          rec.updates.push({ filter, update });
          contract.alarm.accountNumber = update.$set['alarm.accountNumber'];
          return { matchedCount: 1, modifiedCount: 1 };
        },
      }),
      logContractEvent: async (ev) => rec.events.push(ev),
      now: () => new Date('2026-12-14T12:00:00Z'),
    },
    async () => {
      const r = await alarmAccount.assignAccountNumber('c1', { actor: 'user', actorName: 'Jane Example' });
      assert.deepStrictEqual(r, { accountNumber: 'AK84501', assigned: true });
      assert.deepStrictEqual(rec.settingUpdates[0].filter, { key: 'singleton' });
      assert.deepStrictEqual(rec.settingUpdates[0].update, { $inc: { 'alarm.accountSeq': 1 } });
      assert.deepStrictEqual(rec.updates[0].filter, { _id: 'c1', 'alarm.accountNumber': { $in: ['', null] } });
      assert.strictEqual(rec.updates[0].update.$set['alarm.accountNumber'], 'AK84501');
      assert.strictEqual(rec.events.length, 1);
      assert.strictEqual(rec.events[0].type, 'account_assigned');
      assert.deepStrictEqual(rec.events[0].meta, { accountNumber: 'AK84501' });
      // Second call: idempotent, no new draw.
      const again = await alarmAccount.assignAccountNumber('c1', { actor: 'user' });
      assert.deepStrictEqual(again, { accountNumber: 'AK84501', assigned: false });
      assert.strictEqual(rec.settingUpdates.length, 1);
    }
  );
});
t('a duplicate number (E11000) is skipped once; a CAS miss reports the other run\'s number', async () => {
  const rec = { settingUpdates: [], updates: [], events: [] };
  let calls = 0;
  const setting = fakeSetting(84500, rec);
  await withDeps(
    alarmAccount,
    {
      Setting: () => setting,
      AlarmContract: () => ({
        findById: () => q({ _id: 'c1', alarm: { accountNumber: '' } }),
        updateOne: async (filter, update) => {
          rec.updates.push({ filter, update });
          calls += 1;
          if (calls === 1) {
            const err = new Error('dup');
            err.code = 11000;
            throw err;
          }
          return { matchedCount: 1, modifiedCount: 1 };
        },
      }),
      logContractEvent: async (ev) => rec.events.push(ev),
    },
    async () => {
      const r = await alarmAccount.assignAccountNumber('c1');
      assert.deepStrictEqual(r, { accountNumber: 'AK84502', assigned: true });
      assert.strictEqual(rec.settingUpdates.length, 2);
    }
  );
  const setting2 = fakeSetting(84500, rec);
  await withDeps(
    alarmAccount,
    {
      Setting: () => setting2,
      AlarmContract: () => ({
        findById: (() => {
          let n = 0;
          return () => q(n++ === 0 ? { _id: 'c1', alarm: { accountNumber: '' } } : { _id: 'c1', alarm: { accountNumber: 'AK99999' } });
        })(),
        updateOne: async () => ({ matchedCount: 0, modifiedCount: 0 }),
      }),
      logContractEvent: async (ev) => rec.events.push(ev),
    },
    async () => {
      const r = await alarmAccount.assignAccountNumber('c1');
      assert.deepStrictEqual(r, { accountNumber: 'AK99999', assigned: false });
    }
  );
});

// ===========================================================================
group('alarmDefaultsFor / ensureAlarmDefaults');

const INSTALL = { alarm: { install: { installerName: 'Taylor Tech', panelModel: 'Qolsys IQ Panel 4', keypads: '1 IQ Remote', sensors: '', connection: 'Wi-Fi and cellular', appName: 'Alarm.com app' } } };

t('fills users, call list, system and installer from blanks only', () => {
  const set = alarmAccount.alarmDefaultsFor({ purchasers: PURCHASERS, alarm: { users: [], callList: [], system: { panelModel: 'Custom panel' } } }, INSTALL);
  assert.deepStrictEqual(set['alarm.users'], [
    { name: 'Jordan Rivera', type: 'main', purchaserIndex: 0 },
    { name: 'Sam Rivera', type: 'user', purchaserIndex: 1 },
  ]);
  assert.deepStrictEqual(set['alarm.callList'], [
    { name: 'Jordan Rivera', relationship: '', phone: '555-0100' },
    { name: 'Sam Rivera', relationship: '', phone: '555-0101' },
  ]);
  assert.strictEqual(set['alarm.system.panelModel'], undefined, 'a staff value is kept');
  assert.strictEqual(set['alarm.system.keypads'], '1 IQ Remote');
  assert.strictEqual(set['alarm.system.sensors'], undefined, 'blank defaults are not written');
  assert.strictEqual(set['alarm.system.connection'], 'Wi-Fi and cellular');
  assert.strictEqual(set['alarm.system.appName'], 'Alarm.com app');
  // A pending install names no installer; once installed the default applies.
  assert.strictEqual(set['alarm.installedBy'], undefined);
  const installed = alarmAccount.alarmDefaultsFor({ purchasers: [], alarm: { installationStatus: 'installed', installedBy: '' } }, INSTALL);
  assert.strictEqual(installed['alarm.installedBy'], 'Taylor Tech');
  const named = alarmAccount.alarmDefaultsFor({ purchasers: [], alarm: { installationStatus: 'installed', installedBy: 'Me' } }, INSTALL);
  assert.strictEqual(named['alarm.installedBy'], undefined, 'a staff value is kept');
});
t('nothing to fill → empty set; purchasers without phones give no call list', () => {
  const full = { purchasers: PURCHASERS, alarm: { users: [{ name: 'X', type: 'main' }], callList: [{ name: 'X', phone: '1' }], system: INSTALL.alarm.install, installedBy: 'Me' } };
  assert.deepStrictEqual(alarmAccount.alarmDefaultsFor(full, INSTALL), {});
  const set = alarmAccount.alarmDefaultsFor({ purchasers: [{ name: 'Only Name' }], alarm: {} }, { alarm: {} });
  assert.deepStrictEqual(set, { 'alarm.users': [{ name: 'Only Name', type: 'main', purchaserIndex: 0 }] });
});
t('ensureAlarmDefaults writes the set once and reports the filled paths', async () => {
  const rec = { updates: [] };
  await withDeps(
    alarmAccount,
    {
      AlarmContract: () => ({
        findById: () => q({ _id: 'c1', purchasers: PURCHASERS, alarm: { users: [], callList: [], system: {} } }),
        updateOne: async (filter, update) => {
          rec.updates.push({ filter, update });
          return { matchedCount: 1, modifiedCount: 1 };
        },
      }),
    },
    async () => {
      const r = await alarmAccount.ensureAlarmDefaults('c1', INSTALL);
      assert.deepStrictEqual(r.filled.sort(), [
        'alarm.callList',
        'alarm.system.appName',
        'alarm.system.connection',
        'alarm.system.keypads',
        'alarm.system.panelModel',
        'alarm.users',
      ]);
      assert.strictEqual(rec.updates.length, 1);
      assert.deepStrictEqual(rec.updates[0].filter, { _id: 'c1' });
    }
  );
});

module.exports = done();
