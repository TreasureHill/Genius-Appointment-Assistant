/**
 * S2b: the generated homeowner documents (code sheet / welcome packet block
 * data, rendering through a stubbed templates module, stored copies), the
 * welcome packet send claim, the completion tail hook and the PATCH /:id/alarm
 * validator (routes/contracts.js cleanAlarmInput). No DB, no network: models
 * and other tracks' modules are injected through contractDocuments._deps.
 */
const assert = require('assert');
const crypto = require('crypto');
const { t, group, done } = require('./contractHarness')(__filename);
const contractDocuments = require('../contracts/contractDocuments');
const envelopeSync = require('../contracts/envelopeSync');
const routes = require('../../routes/contracts');

function q(value) {
  const p = Promise.resolve(value);
  const chain = { select: () => chain, sort: () => chain, limit: () => chain, populate: () => chain, lean: () => p, then: (a, b) => p.then(a, b) };
  return chain;
}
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

const DAY = (iso) => new Date(`${iso}T12:00:00Z`);
const PDF = Buffer.from('%PDF-1.4 fake welcome packet');

// Fictional homeowner (never real customer data in fixtures).
function sampleContract(extra = {}) {
  return {
    _id: 'c1',
    number: 'GA-2026-00042',
    lot: 'l1',
    project: 'p1',
    status: 'active',
    purchasers: [
      { role: 'buyer', name: 'Jordan Rivera', email: 'jordan@example.com', phone: '555-0100', signs: true },
      { role: 'coBuyer', name: 'Sam Rivera', email: 'sam@example.com', phone: '555-0101', signs: true },
    ],
    property: { projectName: 'Maple Grove', lotNumber: '0012', address: '12 Maple Lane, King City, ON L7B 0S6', model: 'A3' },
    alarm: {
      accountNumber: 'AK84501',
      codesVersion: 1,
      users: [
        { name: 'Jordan Rivera', type: 'main', purchaserIndex: 0 },
        { name: 'Sam Rivera', type: 'user', purchaserIndex: 1 },
      ],
      system: { panelModel: 'Qolsys IQ Panel 4', keypads: '1 IQ Remote', sensors: '30 sensors', connection: 'Wi-Fi and cellular', appName: 'Alarm.com app', notes: '' },
      installationStatus: 'installed',
      installedOn: DAY('2026-12-13'),
      installedBy: 'Taylor Tech',
      callList: [
        { name: 'Jordan Rivera', relationship: '', phone: '555-0100' },
        { name: 'Pat Rivera', relationship: 'Parent', phone: '555-0199' },
      ],
      documents: {
        codeSheet: null,
        welcomePacket: null,
        codeSheetGeneratedAt: null,
        welcomePacketGeneratedAt: null,
        welcomePacketClaimedAt: null,
        welcomePacketSentAt: null,
        welcomePacketAttempts: 0,
        welcomePacketLastError: '',
      },
    },
    ...extra,
  };
}

// Dotted-path $set / $inc onto a plain object (what the fake models below
// do with an update), and a filter check for the welcome packet claim.
const getPath = (o, p) => p.split('.').reduce((v, k) => (v == null ? undefined : v[k]), o);
const setPath = (o, p, val) => {
  const ks = p.split('.');
  let cur = o;
  for (const k of ks.slice(0, -1)) cur = cur[k] = cur[k] && typeof cur[k] === 'object' ? cur[k] : {};
  cur[ks[ks.length - 1]] = val;
};
function applyUpdate(doc, update) {
  for (const [k, v] of Object.entries((update && update.$set) || {})) setPath(doc, k, v);
  for (const [k, v] of Object.entries((update && update.$inc) || {})) setPath(doc, k, (getPath(doc, k) || 0) + v);
}
const sameTime = (a, b) => (a instanceof Date ? a.getTime() : a) === (b instanceof Date ? b.getTime() : b);
// Enough of Mongo's matching for the filters sendWelcomePacket writes.
function matchesFilter(doc, filter) {
  return Object.entries(filter || {}).every(([k, cond]) => {
    if (k === '_id') return String(doc._id) === String(cond);
    if (k === '$or') return cond.some((f) => matchesFilter(doc, f));
    const val = getPath(doc, k);
    if (cond === null) return val == null;
    if (cond instanceof Date) return sameTime(val, cond);
    if (cond && typeof cond === 'object') {
      return Object.entries(cond).every(([op, arg]) => {
        if (op === '$lt') return val != null && new Date(val).getTime() < new Date(arg).getTime();
        if (op === '$gte') return val != null && Number(val) >= Number(arg);
        if (op === '$not') return !matchesFilter({ v: val }, { v: arg });
        if (op === '$in') return arg.some((x) => x === val);
        throw new Error(`fake: unsupported operator ${op}`);
      });
    }
    return val === cond;
  });
}
const CODES = {
  passcode: 'Blue Kettle',
  duressPhrase: 'Paper Lantern',
  duressPin: '7391',
  pins: [
    { name: 'Jordan Rivera', type: 'main', pin: '2580' },
    { name: 'Sam Rivera', type: 'user', pin: '1593' },
  ],
  version: 1,
};
const SETTING = { alarm: { brand: {}, install: { installerName: 'Taylor Tech', panelModel: 'Qolsys IQ Panel 4', keypads: '1 IQ Remote', connection: 'Wi-Fi and cellular', appName: 'Alarm.com app' } } };

// ===========================================================================
group('block builders (pure)');

t('code sheet: account rows exactly as the printed sheet (two grid rows: who, which account, where, whom to call)', () => {
  const b = contractDocuments.buildCodeSheetBlocks({ contract: sampleContract(), setting: SETTING, codes: CODES });
  assert.deepStrictEqual(b.account.rows, [
    ['Account holder', 'Jordan and Sam Rivera'],
    ['Monitoring account', 'AK84501'],
    ['Property', '12 Maple Lane, King City, ON L7B 0S6'],
    ['Monitoring centre phone', '1-844-420-APEX (2739)'],
  ]);
  assert.deepStrictEqual(b.confidential, {
    text: 'CONFIDENTIAL — keep in a safe place',
    note: 'Do not email, text or photograph this sheet. Shred old copies when your codes change.',
  });
});
t('code sheet: code words, user codes with the duress row, numbered call list with keys, emergency bar', () => {
  const b = contractDocuments.buildCodeSheetBlocks({ contract: sampleContract(), setting: SETTING, codes: CODES });
  assert.deepStrictEqual(b.codewords.items, [
    { label: 'Disarm phrase', value: 'Blue Kettle', note: 'Give this when the monitoring centre calls you.' },
    { label: 'Duress word', value: 'Paper Lantern', note: 'Say this instead only if you are being forced.' },
  ]);
  assert.deepStrictEqual(b.usercodes.columns, ['User', 'PIN', 'Type']);
  assert.deepStrictEqual(b.usercodes.rows, [
    ['Jordan Rivera', '2580', 'Main user'],
    ['Sam Rivera', '1593', 'User'],
    ['Duress PIN', '7391', 'Disarms and silently alerts the monitoring centre'],
  ]);
  assert.strictEqual(b.usercodes.empty, 'No keypad codes are on file with us.');
  assert.deepStrictEqual(b.calllist.columns, ['#', 'Name', 'Relationship', 'Phone', 'Has a key']);
  assert.strictEqual(b.calllist.widths.length, 5);
  assert.deepStrictEqual(b.calllist.rows, [
    ['1', 'Jordan Rivera', '', '555-0100', ''],
    ['2', 'Pat Rivera', 'Parent', '555-0199', ''],
  ]);
  assert.strictEqual(b.emergencybar.text, 'Emergency 911   |   Apex Surveillance 1-844-420-APEX (2739)');
  // keyholders say so; without a passcode the spoken words block goes
  const c = sampleContract();
  c.alarm.callList[1].hasKeys = true;
  const keyed = contractDocuments.buildCodeSheetBlocks({ contract: c, setting: SETTING, codes: { ...CODES, passcode: '', duressPhrase: '' } });
  assert.strictEqual(keyed.calllist.rows[1][4], 'Yes');
  assert.strictEqual(keyed.codewords, undefined);
  assert.strictEqual(keyed.usercodes.rows.length, 3, 'PINs stay');
});
t('welcome packet: cover with the summary card, kv, system, contact cards, sign-off — and never the codes', () => {
  const b = contractDocuments.buildWelcomePacketBlocks({ contract: sampleContract(), setting: SETTING });
  assert.deepStrictEqual(b.cover, {
    title: 'Welcome to Apex Surveillance',
    subtitle: 'Prepared for Jordan and Sam Rivera',
    rows: [
      ['Household', 'Jordan and Sam Rivera'],
      ['Property', '12 Maple Lane, King City, ON L7B 0S6'],
      ['Monitoring account', 'AK84501'],
      ['Monitoring starts', 'Once your system is connected and tested'],
    ],
  });
  assert.deepStrictEqual(b.kv.rows, [
    ['Service address', '12 Maple Lane, King City, ON L7B 0S6'],
    ['Monitoring account', 'AK84501'],
    ['Installed on', 'December 13, 2026'],
    ['Installed by', 'Taylor Tech'],
    ['Monitored by', 'Apex Monitoring'],
  ]);
  assert.deepStrictEqual(b.system.rows, [
    ['Main panel', 'Qolsys IQ Panel 4'],
    ['Secondary keypads', '1 IQ Remote'],
    ['Sensors', '30 sensors'],
    ['Connection', 'Wi-Fi and cellular'],
  ]);
  // no monitoring centre phone on file: emergency + the company
  assert.deepStrictEqual(b.contactcard.cards, [
    { label: 'Emergency', value: '911', note: 'Police, fire or ambulance. Call first in any emergency.', emphasis: true },
    { label: 'Apex Surveillance', value: '1-844-420-APEX (2739)', note: 'About an alarm, a system test, service, billing or changes to your account.\nInfo@apexsurveillance.com' },
  ]);
  // the older who-to-call block still feeds stored templates that use it
  assert.deepStrictEqual(b.whotocall.cards[0], { label: 'Emergency', value: '911', note: 'Fire, medical or a crime in progress' });
  assert.deepStrictEqual(b.signoff.lines, ['Welcome aboard,', 'The Apex Surveillance team']);
  assert.strictEqual(b.codewords, undefined);
  assert.strictEqual(b.usercodes, undefined);
  assert.ok(!JSON.stringify(b).includes('2580'));
  assert.ok(!JSON.stringify(b).includes('Blue Kettle'));
});
t('brand overrides flow into the contact cards, emergency bar, cover and sign-off; a centre phone adds its own card', () => {
  const setting = {
    alarm: { brand: { companyName: 'Northstar Security', phone: '1-800-555-0100', email: 'help@northstar.example', emergencyNumber: '112', monitoringCentreName: 'Northstar Centre' } },
  };
  const b = contractDocuments.buildWelcomePacketBlocks({ contract: sampleContract(), setting });
  assert.strictEqual(b.cover.title, 'Welcome to Northstar Security');
  assert.strictEqual(b.contactcard.cards[0].value, '112');
  assert.deepStrictEqual(b.contactcard.cards[1], {
    label: 'Northstar Security',
    value: '1-800-555-0100',
    note: 'About an alarm, a system test, service, billing or changes to your account.\nhelp@northstar.example',
  });
  assert.strictEqual(b.emergencybar.text, 'Emergency 112   |   Northstar Security 1-800-555-0100');
  assert.deepStrictEqual(b.signoff.lines, ['Welcome aboard,', 'The Northstar Security team']);
  assert.strictEqual(b.kv.rows[4][1], 'Northstar Centre');
  const centre = { alarm: { brand: { ...setting.alarm.brand, monitoringCentrePhone: '1-800-555-0123', officeHours: 'Mon-Fri 9 a.m. to 5 p.m.' } } };
  const withCentre = contractDocuments.buildWelcomePacketBlocks({ contract: sampleContract(), setting: centre });
  assert.deepStrictEqual(withCentre.contactcard.cards.map((x) => [x.label, x.value]), [
    ['Emergency', '112'],
    ['Northstar Centre', '1-800-555-0123'],
    ['Northstar Security', '1-800-555-0100'],
  ]);
  assert.ok(withCentre.contactcard.cards[2].note.startsWith('Service, billing and changes to your account.'));
  assert.ok(withCentre.contactcard.cards[2].note.endsWith('Office hours: Mon-Fri 9 a.m. to 5 p.m.'));
  assert.strictEqual(withCentre.emergencybar.text, 'Emergency 112   |   Northstar Centre 1-800-555-0123   |   Northstar Security 1-800-555-0100');
  const sheet = contractDocuments.buildCodeSheetBlocks({ contract: sampleContract(), setting: centre, codes: CODES });
  assert.deepStrictEqual(sheet.account.rows[3], ['Monitoring centre phone', '1-800-555-0123']);
  // Blank brand fields fall back to the Apex defaults (same as the schema).
  assert.strictEqual(contractDocuments.brandOf({ alarm: { brand: { phone: '  ' } } }).phone, '1-844-420-APEX (2739)');
  assert.strictEqual(contractDocuments.brandOf(null).companyName, 'Apex Surveillance');
});
t('blanks preview the completion-time defaults: call list from purchasers, system from install defaults; blank rows are dropped', () => {
  const c = sampleContract();
  c.alarm.callList = [];
  c.alarm.system = { panelModel: '', keypads: '', sensors: '', connection: '', appName: '' };
  c.alarm.installedBy = '';
  c.alarm.accountNumber = '';
  c.alarm.installedOn = null;
  const b = contractDocuments.buildCodeSheetBlocks({ contract: c, setting: SETTING, codes: CODES });
  assert.deepStrictEqual(b.calllist.rows, [
    ['1', 'Jordan Rivera', '', '555-0100', ''],
    ['2', 'Sam Rivera', '', '555-0101', ''],
  ]);
  assert.deepStrictEqual(b.system.rows, [
    ['Main panel', 'Qolsys IQ Panel 4'],
    ['Secondary keypads', '1 IQ Remote'],
    ['Connection', 'Wi-Fi and cellular'],
  ]);
  // No "Monitoring account —" on a customer-facing sheet: unknown values
  // vanish; the installer default applies (status installed).
  assert.deepStrictEqual(b.account.rows, [
    ['Account holder', 'Jordan and Sam Rivera'],
    ['Property', '12 Maple Lane, King City, ON L7B 0S6'],
    ['Monitoring centre phone', '1-844-420-APEX (2739)'],
  ]);
  assert.deepStrictEqual(b.kv.rows, [
    ['Service address', '12 Maple Lane, King City, ON L7B 0S6'],
    ['Installed by', 'Taylor Tech'],
    ['Monitored by', 'Apex Monitoring'],
  ]);
  // A pending install claims no installer.
  c.alarm.installationStatus = 'pending';
  const pending = contractDocuments.buildWelcomePacketBlocks({ contract: c, setting: SETTING });
  assert.deepStrictEqual(pending.kv.rows, [
    ['Service address', '12 Maple Lane, King City, ON L7B 0S6'],
    ['Monitored by', 'Apex Monitoring'],
  ]);
  assert.ok(!pending.kv.rows.some(([k]) => k === 'Installed by'));
  // A custom client brings its own system: the builder install defaults stay out.
  const custom = sampleContract({ lot: null, clientType: 'custom' });
  custom.alarm.system = { panelModel: '', keypads: '', sensors: '', connection: '', appName: '' };
  custom.alarm.installedBy = '';
  const own = contractDocuments.buildWelcomePacketBlocks({ contract: custom, setting: SETTING });
  assert.deepStrictEqual(own.system.rows, []);
  assert.ok(!own.kv.rows.some(([k]) => k === 'Installed by'));
});
t('homeownerName, fmtDateOnly, shortBrandName, isPdfImage', () => {
  assert.strictEqual(contractDocuments.homeownerName([{ name: 'Jordan Example' }]), 'Jordan Example');
  assert.strictEqual(contractDocuments.homeownerName([{ name: 'Jordan Example' }, { name: 'Casey Example' }]), 'Jordan and Casey Example');
  assert.strictEqual(contractDocuments.homeownerName([{ name: 'Jordan Example' }, { name: 'Sam Lee' }]), 'Jordan Example and Sam Lee');
  assert.strictEqual(contractDocuments.homeownerName([{ name: 'A B' }, { name: 'C B' }, { name: 'D B' }]), 'A, C and D B');
  assert.strictEqual(contractDocuments.homeownerName([{ name: 'Cher' }, { name: 'Prince' }]), 'Cher and Prince');
  assert.strictEqual(contractDocuments.homeownerName([]), '');
  assert.strictEqual(contractDocuments.fmtDateOnly(DAY('2026-12-13')), 'December 13, 2026');
  assert.strictEqual(contractDocuments.fmtDateOnly('2026-01-02T12:00:00Z'), 'January 2, 2026');
  assert.strictEqual(contractDocuments.fmtDateOnly(null), '');
  assert.strictEqual(contractDocuments.fmtDateOnly('nope'), '');
  assert.strictEqual(contractDocuments.shortBrandName('Apex Surveillance'), 'Apex');
  assert.strictEqual(contractDocuments.isPdfImage(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0])), true);
  assert.strictEqual(contractDocuments.isPdfImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0])), true);
  assert.strictEqual(contractDocuments.isPdfImage(Buffer.from('<svg xmlns="x"></svg>')), false);
  assert.strictEqual(contractDocuments.isPdfImage(null), false);
});
t('the bundled Apex logo loads as a PNG when no asset is configured', async () => {
  const logo = await contractDocuments.loadLogo({ alarm: { brand: {} } });
  assert.ok(Buffer.isBuffer(logo) && contractDocuments.isPdfImage(logo));
});
t('logo: a custom PNG/JPEG asset is drawn; a custom asset pdfkit cannot draw (SVG) means NO logo, never the Apex shield', async () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
  const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  const warn = console.warn;
  const warnings = [];
  console.warn = (...a) => warnings.push(a.join(' '));
  try {
    // S1's branding.getLogo() shape: { buffer, contentType, source }.
    const viaBranding = (logo) => ({ branding: () => ({ getLogo: async () => logo }) });
    await withDeps(contractDocuments, viaBranding({ buffer: PNG, contentType: 'image/png', source: 'asset' }), async () => {
      assert.strictEqual(await contractDocuments.loadLogo(SETTING), PNG);
    });
    await withDeps(contractDocuments, viaBranding({ buffer: SVG, contentType: 'image/svg+xml', source: 'asset' }), async () => {
      const l = await contractDocuments.loadLogo(SETTING);
      assert.ok(Buffer.isBuffer(l) && l.length === 0, 'the no-logo sentinel');
      assert.strictEqual(l, contractDocuments.NO_LOGO);
      await contractDocuments.loadLogo(SETTING);
    });
    assert.strictEqual(warnings.filter((w) => /svg\+xml/.test(w)).length, 1, 'warned once');
    await withDeps(contractDocuments, viaBranding({ buffer: await contractDocuments.loadLogo({}), contentType: 'image/png', source: 'bundled' }), async () => {
      assert.ok(contractDocuments.isPdfImage(await contractDocuments.loadLogo(SETTING)));
    });
    // Without S1's module: brand.logoAsset → BrandAsset row, same rule.
    const missing = () => {
      const err = new Error("Cannot find module './branding'");
      err.code = 'MODULE_NOT_FOUND';
      throw err;
    };
    const withAsset = { alarm: { brand: { logoAsset: 'logo' } } };
    const rows = (asset) => ({ branding: missing, BrandAsset: () => ({ findOne: () => q(asset) }) });
    await withDeps(contractDocuments, rows({ key: 'logo', contentType: 'image/svg+xml', data: SVG }), async () => {
      assert.strictEqual(await contractDocuments.loadLogo(withAsset), contractDocuments.NO_LOGO);
    });
    await withDeps(contractDocuments, rows({ key: 'logo', contentType: 'image/png', data: PNG }), async () => {
      assert.strictEqual(await contractDocuments.loadLogo(withAsset), PNG);
    });
    await withDeps(contractDocuments, rows(null), async () => {
      assert.ok(contractDocuments.isPdfImage(await contractDocuments.loadLogo(withAsset)), 'a dangling key = nothing configured → bundled');
    });
  } finally {
    console.warn = warn;
  }
});

// ===========================================================================
group('rendering through templates (stubbed) + stored copies');

function renderDeps(rec, { contract = sampleContract(), templates, codesMod, docs = {} } = {}) {
  const AlarmContract = {
    findById: () => q(contract),
    // A mongoose Query look-alike (sync, chainable .lean()), like the real
    // model: the one-document store honours the filter (the welcome packet
    // claim is a compare-and-set) and applies $set / $inc.
    findOneAndUpdate: (filter, update, opts = {}) => {
      rec.updates.push({ op: 'findOneAndUpdate', filter, update });
      if (!matchesFilter(contract, filter)) return q(null);
      applyUpdate(contract, update);
      return q(opts.new ? JSON.parse(JSON.stringify(contract)) : { _id: contract._id });
    },
    updateOne: async (filter, update) => {
      rec.updates.push({ op: 'updateOne', filter, update });
      if (!matchesFilter(contract, filter)) return { matchedCount: 0, modifiedCount: 0 };
      applyUpdate(contract, update);
      return { matchedCount: 1, modifiedCount: 1 };
    },
  };
  const ContractDocument = {
    MAX_BYTES: 15 * 1024 * 1024,
    findOneAndUpdate: (filter, update) => {
      rec.docs.push({ filter, update });
      return q({ _id: `doc-${filter.kind}`, kind: filter.kind, sha256: update.$set.sha256, size: update.$set.size, filename: update.$set.filename });
    },
    findOne: (filter) => q(docs[String(filter._id)] || null),
  };
  return {
    AlarmContract: () => AlarmContract,
    ContractDocument: () => ContractDocument,
    getSetting: async () => SETTING,
    logContractEvent: async (ev) => rec.events.push(ev),
    codes: () => codesMod || { revealCodes: async (id, o) => ({ ...CODES, audit: o.audit }), auditCodesViewed: async (id, o) => rec.audits && rec.audits.push({ id, ...o }) },
    templates:
      templates ||
      (() => ({
        renderDocument: async (key, args) => {
          rec.renders.push({ key, args });
          return PDF;
        },
      })),
    logo: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]),
    now: () => new Date('2026-12-14T15:00:00Z'),
    dbReady: () => true,
  };
}
const makeRec = () => ({ updates: [], docs: [], events: [], renders: [], emails: [], audits: [] });
const noCodeValuesIn = (obj) => {
  const s = JSON.stringify(obj);
  for (const v of ['Blue Kettle', 'Paper Lantern', '7391', '2580', '1593']) assert.ok(!s.includes(v), `code value ${v} leaked: ${s.slice(0, 160)}`);
};

t('renderCodeSheet for a person is an audited reveal (via code_sheet); passes blocks + logo to templates; logs document_generated {kind} only', async () => {
  const rec = makeRec();
  const revealCalls = [];
  const audits = [];
  const codesMod = {
    revealCodes: async (id, o) => {
      revealCalls.push(o);
      return CODES;
    },
    auditCodesViewed: async (id, o) => audits.push({ id, ...o }),
  };
  await withDeps(contractDocuments, renderDeps(rec, { codesMod }), async () => {
    const pdf = await contractDocuments.renderCodeSheet('c1', { actor: 'user', actorName: 'office.example' });
    assert.strictEqual(pdf, PDF);
    // The values are read without an audit of their own; the reveal is then
    // audited once, by who asked (E2: with the request's IP and browser).
    assert.deepStrictEqual(revealCalls, [{ actor: 'user', actorName: 'office.example', audit: false, via: 'code_sheet' }]);
    assert.deepStrictEqual(audits, [{ id: 'c1', actor: 'user', actorName: 'office.example', via: 'code_sheet', version: 1, meta: {} }]);
    // An unattended system render is not a reveal to anyone.
    await contractDocuments.renderCodeSheet('c1', { actor: 'system' });
    assert.deepStrictEqual(revealCalls[1], { actor: 'system', actorName: '', audit: false, via: 'code_sheet' });
    assert.strictEqual(audits.length, 1, 'no codes_viewed for the system');
    await contractDocuments.renderCodeSheet('c1', { actor: 'homeowner', actorName: 'jordan@example.com' });
    assert.strictEqual(audits.length, 2);
    assert.strictEqual(audits[1].actor, 'homeowner');
    revealCalls.length = 0;
    audits.length = 0;
    rec.events.length = 0;
    rec.renders.length = 0;
    await contractDocuments.renderCodeSheet('c1', { actor: 'user', actorName: 'office.example' });
    assert.strictEqual(rec.renders.length, 1);
    assert.strictEqual(rec.renders[0].key, 'code_sheet');
    const args = rec.renders[0].args;
    assert.strictEqual(args.contract.number, 'GA-2026-00042');
    assert.strictEqual(args.codes, CODES);
    assert.ok(Buffer.isBuffer(args.logo));
    assert.deepStrictEqual(args.blocks.usercodes.rows[2][0], 'Duress PIN');
    assert.strictEqual(args.blocks.codewords.items[0].value, 'Blue Kettle');
    assert.strictEqual(rec.events.length, 1);
    assert.strictEqual(rec.events[0].type, 'document_generated');
    assert.deepStrictEqual(rec.events[0].meta, { kind: 'code_sheet', stored: false });
    noCodeValuesIn(rec.events);
    noCodeValuesIn(rec.updates);
  });
});
t('renderCodeSheet verbal:false (§4.6 ?verbal=0): the PINs stay, the passcode and duress word are never drawn; the audit says so', async () => {
  const rec = makeRec();
  const revealCalls = [];
  const codesMod = {
    revealCodes: async (id, o) => {
      revealCalls.push(o);
      return CODES;
    },
    auditCodesViewed: async () => {},
  };
  await withDeps(contractDocuments, renderDeps(rec, { codesMod }), async () => {
    await contractDocuments.renderCodeSheet('c1', { actor: 'homeowner', actorName: 'jordan@example.com', verbal: false });
    assert.strictEqual(revealCalls.length, 1, 'still an audited reveal (the PINs are printed)');
    const args = rec.renders[0].args;
    assert.strictEqual(args.codes.passcode, '');
    assert.strictEqual(args.codes.duressPhrase, '');
    assert.strictEqual(args.codes.duressPin, '7391');
    assert.deepStrictEqual(args.codes.pins, CODES.pins);
    assert.strictEqual(CODES.passcode, 'Blue Kettle', 'the revealed object is not changed in place');
    assert.strictEqual(args.blocks.codewords, undefined);
    assert.strictEqual(args.blocks.usercodes.rows[2][1], '7391');
    assert.ok(!JSON.stringify(args.blocks).includes('Blue Kettle') && !JSON.stringify(args.blocks).includes('Paper Lantern'));
    assert.deepStrictEqual(rec.events[0].meta, { kind: 'code_sheet', stored: false, verbal: false });
    // the welcome packet has no spoken words to leave out
    await contractDocuments.renderWelcomePacket('c1', { verbal: false });
    assert.deepStrictEqual(rec.events[1].meta, { kind: 'welcome_packet', stored: false });
  });
});
t('E2: the code sheet reveal and the generated-document events carry the request IP and browser (clientMeta), cut to length; nothing else from meta', async () => {
  const rec = makeRec();
  const audits = [];
  const codesMod = {
    revealCodes: async () => CODES,
    auditCodesViewed: async (id, o) => audits.push({ id, ...o }),
  };
  const meta = { ip: '203.0.113.7', userAgent: `Mozilla/5.0 (Example) ${'x'.repeat(300)}`, cookie: 'secret', passcode: 'Blue Kettle' };
  await withDeps(contractDocuments, renderDeps(rec, { codesMod }), async () => {
    await contractDocuments.renderCodeSheet('c1', { actor: 'user', actorName: 'office.example', meta });
    assert.strictEqual(audits.length, 1);
    assert.deepStrictEqual(Object.keys(audits[0].meta), ['ip', 'userAgent']);
    assert.strictEqual(audits[0].meta.ip, '203.0.113.7');
    assert.strictEqual(audits[0].meta.userAgent.length, 200);
    assert.ok(audits[0].meta.userAgent.startsWith('Mozilla/5.0 (Example)'));
    const ev = rec.events.find((e) => e.type === 'document_generated');
    assert.deepStrictEqual(ev.meta, { kind: 'code_sheet', stored: false, ip: '203.0.113.7', userAgent: audits[0].meta.userAgent });
    noCodeValuesIn(rec.events);
    noCodeValuesIn(audits.map((a) => a.meta));
    // generateDocument passes it through; a stored welcome packet logs as before.
    rec.events.length = 0;
    await contractDocuments.generateDocument('c1', 'code_sheet', { actor: 'user', actorName: 'office.example', meta: { ip: '198.51.100.2' } });
    assert.deepStrictEqual(audits[1].meta, { ip: '198.51.100.2' });
    assert.deepStrictEqual(rec.events[0].meta, { kind: 'code_sheet', stored: false, ip: '198.51.100.2' });
    rec.events.length = 0;
    await contractDocuments.generateDocument('c1', 'welcome_packet', { actor: 'user', store: false, meta: { ip: '198.51.100.3', userAgent: 'Example/1.0' } });
    assert.deepStrictEqual(rec.events[0].meta, { kind: 'welcome_packet', stored: false, ip: '198.51.100.3', userAgent: 'Example/1.0' });
    // No meta, or junk: nothing extra.
    rec.events.length = 0;
    await contractDocuments.renderCodeSheet('c1', { actor: 'user', meta: 'not an object' });
    assert.deepStrictEqual(audits[2].meta, {});
    assert.deepStrictEqual(rec.events[0].meta, { kind: 'code_sheet', stored: false });
  });
});
t('E2: a failed audit write fails the code sheet: no PDF without its codes_viewed event', async () => {
  const rec = makeRec();
  const codesMod = {
    revealCodes: async () => CODES,
    auditCodesViewed: async () => {
      throw new Error('db down');
    },
  };
  await withDeps(contractDocuments, renderDeps(rec, { codesMod }), async () => {
    await assert.rejects(contractDocuments.renderCodeSheet('c1', { actor: 'user', actorName: 'office.example' }), /db down/);
    assert.strictEqual(rec.renders.length, 0, 'nothing rendered');
    // An unattended render does not audit, so it is not affected.
    assert.strictEqual(await contractDocuments.renderCodeSheet('c1', { actor: 'system' }), PDF);
  });
});
t('the rendered documents see the completion-time defaults (call list from purchasers, install defaults) without changing the contract', async () => {
  const rec = makeRec();
  const contract = sampleContract();
  contract.alarm.callList = [];
  contract.alarm.system = { panelModel: '', keypads: '', sensors: '', connection: '', appName: '' };
  await withDeps(contractDocuments, renderDeps(rec, { contract }), async () => {
    await contractDocuments.renderWelcomePacket('c1');
    const args = rec.renders[0].args;
    assert.deepStrictEqual(args.contract.alarm.callList.map((r) => r.name), ['Jordan Rivera', 'Sam Rivera']);
    assert.strictEqual(args.contract.alarm.system.panelModel, 'Qolsys IQ Panel 4');
    assert.deepStrictEqual(args.blocks.system.rows[0], ['Main panel', 'Qolsys IQ Panel 4']);
    assert.deepStrictEqual(contract.alarm.callList, [], 'the stored contract is untouched');
    assert.strictEqual(contract.alarm.system.panelModel, '');
  });
  const filled = contractDocuments.withCompletionDefaults(sampleContract({ alarm: { ...sampleContract().alarm, callList: [] } }), SETTING);
  assert.strictEqual(filled.alarm.callList.length, 2);
});
t('renderProofOfMonitoring: only for a current, monitored contract with an account and a start date; never stored; logged', async () => {
  const live = () => sampleContract({ monitoringStartedAt: DAY('2026-12-13'), isCurrent: true });
  const rec = makeRec();
  await withDeps(contractDocuments, renderDeps(rec, { contract: live() }), async () => {
    const pdf = await contractDocuments.renderProofOfMonitoring('c1', { actor: 'user', actorName: 'office.example' });
    assert.strictEqual(pdf, PDF);
    assert.strictEqual(rec.renders[0].key, 'proof_of_monitoring');
    const args = rec.renders[0].args;
    assert.strictEqual(args.codes, null);
    assert.ok(Buffer.isBuffer(args.logo));
    assert.deepStrictEqual(args.blocks.proof.rows, [
      ['Account holder', 'Jordan and Sam Rivera'],
      ['Property monitored', '12 Maple Lane, King City, ON L7B 0S6'],
      ['Monitoring account', 'AK84501'],
      ['Monitored since', 'December 13, 2026'],
      ['Status today', 'Active: monitored 24 hours a day, 7 days a week'],
      ['Monitoring centre', 'Apex Monitoring'],
    ]);
    noCodeValuesIn(args.blocks);
    assert.deepStrictEqual(rec.events.map((e) => [e.type, e.actorName, e.meta]), [['document_generated', 'office.example', { kind: 'proof_of_monitoring', stored: false }]]);
    assert.strictEqual(rec.docs.length, 0, 'never stored');
    await contractDocuments.renderProofOfMonitoring('c1', { log: false });
    assert.strictEqual(rec.events.length, 1);
    // E2: the request's IP and browser go on the event when the route passes them.
    await contractDocuments.renderProofOfMonitoring('c1', { actor: 'homeowner', actorName: 'jordan@example.com', meta: { ip: '203.0.113.9', userAgent: 'Example/2.0', other: 'x' } });
    assert.deepStrictEqual(rec.events[1].meta, { kind: 'proof_of_monitoring', stored: false, ip: '203.0.113.9', userAgent: 'Example/2.0' });
  });
  // past due is still monitored, and the letter never says so
  const late = live();
  late.status = 'past_due';
  const lateRec = makeRec();
  await withDeps(contractDocuments, renderDeps(lateRec, { contract: late }), async () => {
    await contractDocuments.renderProofOfMonitoring('c1');
    assert.deepStrictEqual(lateRec.renders[0].args.blocks.proof.rows[4], ['Status today', 'Active: monitored 24 hours a day, 7 days a week']);
  });
  const refused = [
    [{ status: 'canceled' }, /only available for an active, monitored contract/],
    [{ status: 'awaiting_payment' }, /only available for an active, monitored contract/],
    [{ isCurrent: false }, /only available for an active, monitored contract/],
    [{ monitoringStartedAt: null }, /Mark monitoring live/],
    [{ alarm: { ...sampleContract().alarm, accountNumber: '' } }, /Assign the monitoring account number/],
  ];
  for (const [patch, re] of refused) {
    const r = makeRec();
    await withDeps(contractDocuments, renderDeps(r, { contract: { ...live(), ...patch } }), async () => {
      await assert.rejects(contractDocuments.renderProofOfMonitoring('c1'), (e) => e.code === 'invalid_state' && re.test(e.message), JSON.stringify(patch));
      assert.strictEqual(r.renders.length + r.events.length, 0, 'nothing rendered or logged');
    });
  }
});
t('renderWelcomePacket passes codes:null; code sheet without codes or without an account number → invalid_state', async () => {
  const rec = makeRec();
  await withDeps(contractDocuments, renderDeps(rec), async () => {
    await contractDocuments.renderWelcomePacket('c1');
    assert.strictEqual(rec.renders[0].key, 'welcome_packet');
    assert.strictEqual(rec.renders[0].args.codes, null);
    assert.strictEqual(rec.renders[0].args.blocks.codewords, undefined);
  });
  // No account number yet: refused BEFORE the reveal (no codes_viewed for a sheet nobody got).
  const noAccount = sampleContract();
  noAccount.alarm.accountNumber = '';
  let revealed = 0;
  await withDeps(
    contractDocuments,
    renderDeps(makeRec(), {
      contract: noAccount,
      codesMod: {
        revealCodes: async () => {
          revealed += 1;
          return CODES;
        },
      },
    }),
    async () => {
      await assert.rejects(contractDocuments.renderCodeSheet('c1', { actor: 'user' }), (e) => e.code === 'invalid_state' && /Assign the monitoring account number/.test(e.message));
      assert.strictEqual(revealed, 0);
      // The welcome packet does not need it.
      await contractDocuments.renderWelcomePacket('c1');
    }
  );
  const notFound = Object.assign(new Error('none'), { code: 'not_found' });
  await withDeps(
    contractDocuments,
    renderDeps(makeRec(), {
      codesMod: {
        revealCodes: async () => {
          throw notFound;
        },
      },
    }),
    async () => {
      await assert.rejects(contractDocuments.renderCodeSheet('c1'), (e) => e.code === 'invalid_state' && /Generate the panel codes/.test(e.message));
    }
  );
});
t('templates module missing or incomplete → not_available (503), nothing logged', async () => {
  const rec = makeRec();
  const missing = () => {
    const err = new Error("Cannot find module './templates'");
    err.code = 'MODULE_NOT_FOUND';
    throw err;
  };
  await withDeps(contractDocuments, renderDeps(rec, { templates: missing }), async () => {
    await assert.rejects(contractDocuments.renderWelcomePacket('c1'), (e) => e.code === 'not_available' && e.status === 503);
    assert.strictEqual(rec.events.length, 0);
  });
  await withDeps(contractDocuments, renderDeps(rec, { templates: () => ({}) }), async () => {
    await assert.rejects(contractDocuments.renderWelcomePacket('c1'), (e) => e.code === 'not_available');
  });
  // A broken dependency INSIDE templates is not "missing": it surfaces.
  const broken = () => {
    const err = new Error("Cannot find module 'handlebars-extra'");
    err.code = 'MODULE_NOT_FOUND';
    throw err;
  };
  await withDeps(contractDocuments, renderDeps(rec, { templates: broken }), async () => {
    await assert.rejects(contractDocuments.renderWelcomePacket('c1'), (e) => e.code === 'MODULE_NOT_FOUND');
  });
});
t('storeGeneratedDocument upserts the singleton, points alarm.documents at it, one event; rejects non-PDFs', async () => {
  const rec = makeRec();
  await withDeps(contractDocuments, renderDeps(rec), async () => {
    const doc = await contractDocuments.storeGeneratedDocument('c1', 'welcome_packet', PDF, { actor: 'user', actorName: 'staff.example' });
    assert.strictEqual(doc._id, 'doc-welcome_packet');
    assert.deepStrictEqual(rec.docs[0].filter, { contract: 'c1', envelopeId: '', kind: 'welcome_packet', singleton: true });
    const set = rec.docs[0].update.$set;
    assert.strictEqual(set.source, 'generated');
    assert.strictEqual(set.filename, 'GA-2026-00042-welcome-packet.pdf');
    assert.strictEqual(set.sha256, crypto.createHash('sha256').update(PDF).digest('hex'));
    assert.strictEqual(set.size, PDF.length);
    assert.strictEqual(set.uploadedBy, 'staff.example');
    const ptr = rec.updates.find((u) => u.update.$set && u.update.$set['alarm.documents.welcomePacket']);
    assert.strictEqual(ptr.update.$set['alarm.documents.welcomePacket'], 'doc-welcome_packet');
    assert.ok(ptr.update.$set['alarm.documents.welcomePacketGeneratedAt'] instanceof Date);
    assert.strictEqual(rec.events.length, 1);
    assert.deepStrictEqual(rec.events[0].meta, { kind: 'welcome_packet', documentId: 'doc-welcome_packet', sha256: set.sha256, size: PDF.length, stored: true });
    await assert.rejects(contractDocuments.storeGeneratedDocument('c1', 'code_sheet', Buffer.from('not a pdf'), {}), (e) => e.code === 'invalid_document');
    await assert.rejects(contractDocuments.storeGeneratedDocument('c1', 'code_sheet', Buffer.alloc(0), {}), (e) => e.code === 'invalid_document');
    await assert.rejects(contractDocuments.storeGeneratedDocument('c1', 'poster', PDF, {}), (e) => e.code === 'validation_failed' && e.field === 'kind');
    await assert.rejects(contractDocuments.storeGeneratedDocument('c1', 'constructor', PDF, {}), (e) => e.code === 'validation_failed' && e.field === 'kind');
    await assert.rejects(contractDocuments.generateDocument('c1', 'toString', {}), (e) => e.code === 'validation_failed' && e.field === 'kind');
  });
});
t('generateDocument store:true → exactly one document_generated (stored:true); store:false → preview event only', async () => {
  const rec = makeRec();
  await withDeps(contractDocuments, renderDeps(rec), async () => {
    const r = await contractDocuments.generateDocument('c1', 'welcome_packet', { actor: 'user', store: true });
    assert.strictEqual(r.buffer, PDF);
    assert.strictEqual(r.document._id, 'doc-welcome_packet');
    assert.deepStrictEqual(rec.events.map((e) => e.meta.stored), [true]);
    const r2 = await contractDocuments.generateDocument('c1', 'welcome_packet', { actor: 'user', store: false });
    assert.strictEqual(r2.document, null);
    assert.deepStrictEqual(rec.events.map((e) => e.meta.stored), [true, false]);
  });
});
t('a code sheet is generated on demand and never stored, even when asked to store it (§4.6); each generation is still logged', async () => {
  const rec = makeRec();
  await withDeps(contractDocuments, renderDeps(rec), async () => {
    const r = await contractDocuments.generateDocument('c1', 'code_sheet', { actor: 'user', store: true });
    assert.strictEqual(r.buffer, PDF);
    assert.strictEqual(r.document, null);
    assert.strictEqual(rec.docs.length, 0, 'no ContractDocument written');
    assert.deepStrictEqual(rec.events.map((e) => e.meta.stored), [false]);
  });
});

group('code sheet encrypted at rest (ContractDocument.encrypted)');
const { secretBox } = require('../contracts/codes');
t('a stored code sheet is a secretBox of the PDF: no PDF bytes in `data`, plaintext size + sha256, encrypted:true; the welcome packet stays plain', async () => {
  const rec = makeRec();
  await withDeps(contractDocuments, renderDeps(rec), async () => {
    await contractDocuments.storeGeneratedDocument('c1', 'code_sheet', PDF, { actor: 'user', actorName: 'staff.example' });
    const set = rec.docs[0].update.$set;
    assert.strictEqual(set.encrypted, true);
    assert.ok(Buffer.isBuffer(set.data));
    assert.ok(!set.data.equals(PDF), 'ciphertext is not the PDF');
    assert.ok(!set.data.toString('latin1').includes('%PDF'), 'no PDF magic in the stored bytes');
    assert.ok(!set.data.toString('latin1').includes('fake welcome packet'), 'no plaintext in the stored bytes');
    assert.match(set.data.toString('utf8'), /^v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/, 'secretBox v1 format');
    assert.strictEqual(set.size, PDF.length, 'size is the plaintext size');
    assert.strictEqual(set.sha256, crypto.createHash('sha256').update(PDF).digest('hex'), 'sha256 of the plaintext');
    // the box opens back to the same PDF with the process key, and never with another
    assert.ok(Buffer.from(secretBox.decrypt(set.data.toString('utf8')), 'base64').equals(PDF));
    assert.throws(() => secretBox.decrypt(set.data.toString('utf8'), 'some-other-key'));
    // event meta describes the plaintext too
    assert.strictEqual(rec.events[0].meta.size, PDF.length);
    // welcome packet: plain, explicitly marked so an upsert over an old row resets the flag
    await contractDocuments.storeGeneratedDocument('c1', 'welcome_packet', PDF, { actor: 'user' });
    assert.strictEqual(rec.docs[1].update.$set.encrypted, false);
    assert.ok(rec.docs[1].update.$set.data.equals(PDF));
  });
});
t('sealDocumentData / openDocumentData round-trip; plain rows pass through; a foreign key or a damaged box → not_available (503), never a crypto error', () => {
  const sealed = contractDocuments.sealDocumentData('code_sheet', PDF);
  assert.strictEqual(sealed.encrypted, true);
  assert.ok(contractDocuments.openDocumentData({ data: sealed.data, encrypted: true }).equals(PDF));
  // the way a lean row comes back from Mongo (Binary-ish object with .buffer)
  assert.ok(contractDocuments.openDocumentData({ data: { buffer: sealed.data }, encrypted: true }).equals(PDF));
  const plain = contractDocuments.sealDocumentData('welcome_packet', PDF);
  assert.deepStrictEqual(plain, { data: PDF, encrypted: false });
  assert.strictEqual(contractDocuments.openDocumentData({ data: PDF }), PDF, 'plain rows (and legacy rows without the flag) are returned as they are');
  assert.strictEqual(contractDocuments.openDocumentData({ data: PDF, encrypted: false }), PDF);
  assert.strictEqual(contractDocuments.openDocumentData(null), null);
  assert.strictEqual(contractDocuments.openDocumentData({ data: null, encrypted: true }), null);
  const other = Buffer.from(secretBox.encrypt(PDF.toString('base64'), 'another-key'), 'utf8');
  assert.throws(() => contractDocuments.openDocumentData({ data: other, encrypted: true }), (e) => e.code === 'not_available' && e.status === 503 && /APP_ENCRYPTION_KEY/.test(e.message));
  // flip a character in the middle of the ciphertext segment (the last char
  // may only carry base64 padding bits, which decode to the same bytes)
  const parts = sealed.data.toString('utf8').split(':');
  const mid = Math.floor(parts[3].length / 2);
  parts[3] = `${parts[3].slice(0, mid)}${parts[3][mid] === 'A' ? 'B' : 'A'}${parts[3].slice(mid + 1)}`;
  const damaged = Buffer.from(parts.join(':'), 'utf8');
  assert.throws(() => contractDocuments.openDocumentData({ data: damaged, encrypted: true }), (e) => e.code === 'not_available');
  assert.throws(() => contractDocuments.openDocumentData({ data: Buffer.from('not a box'), encrypted: true }), (e) => e.code === 'not_available');
});

// ===========================================================================
group('sendWelcomePacket (claim logic)');

function emailsStub(rec, result) {
  return () => ({
    sendContractEmail: async (a) => {
      rec.emails.push(a);
      return typeof result === 'function' ? result(a) : result;
    },
  });
}

const NOW = new Date('2026-12-14T15:00:00Z');
const D = 'alarm.documents';

t('first send: claims welcomePacketClaimedAt (+1 attempt), generates + stores the packet, emails it, then confirms welcomePacketSentAt', async () => {
  const rec = makeRec();
  const contract = sampleContract();
  const deps = renderDeps(rec, { contract });
  let duringSend = null;
  deps.emails = emailsStub(rec, () => {
    // While the email is going out: claimed, not yet confirmed as sent.
    duringSend = { ...contract.alarm.documents };
    return { ok: true, messageId: 'm1' };
  });
  await withDeps(contractDocuments, deps, async () => {
    const r = await contractDocuments.sendWelcomePacket('c1', { actor: 'stripe', actorName: '' });
    assert.deepStrictEqual(r, { ok: true, messageId: 'm1' });
    const claim = rec.updates.find((u) => u.op === 'findOneAndUpdate');
    assert.deepStrictEqual(claim.filter, {
      _id: 'c1',
      [`${D}.welcomePacketSentAt`]: null,
      [`${D}.welcomePacketAttempts`]: { $not: { $gte: contractDocuments.MAX_WELCOME_PACKET_ATTEMPTS } },
      $or: [{ [`${D}.welcomePacketClaimedAt`]: null }, { [`${D}.welcomePacketClaimedAt`]: { $lt: new Date(NOW.getTime() - contractDocuments.WELCOME_PACKET_CLAIM_STALE_MS) } }],
    });
    assert.deepStrictEqual(claim.update, { $set: { [`${D}.welcomePacketClaimedAt`]: NOW }, $inc: { [`${D}.welcomePacketAttempts`]: 1 } });
    assert.strictEqual(duringSend.welcomePacketClaimedAt.toISOString(), NOW.toISOString(), 'claimed while sending');
    assert.strictEqual(duringSend.welcomePacketSentAt, null, 'NOT marked sent before the email went out');
    assert.strictEqual(duringSend.welcomePacketAttempts, 1);
    assert.strictEqual(rec.renders.length, 1, 'generated once');
    assert.strictEqual(rec.docs.length, 1, 'stored once');
    assert.strictEqual(rec.emails.length, 1);
    const sent = rec.emails[0];
    assert.strictEqual(sent.kind, 'welcome_packet');
    assert.strictEqual(sent.contract._id, 'c1');
    assert.strictEqual(sent.force, false);
    assert.deepStrictEqual(sent.attachments.map((a) => [a.filename, a.contentType, a.content]), [['GA-2026-00042-welcome-packet.pdf', 'application/pdf', PDF]]);
    // confirmed after the send: sentAt set, claim cleared, no error
    assert.strictEqual(contract.alarm.documents.welcomePacketSentAt.toISOString(), NOW.toISOString());
    assert.strictEqual(contract.alarm.documents.welcomePacketClaimedAt, null);
    assert.strictEqual(contract.alarm.documents.welcomePacketLastError, '');
    noCodeValuesIn(sent.data);
    // a replay (the activation webhook delivered twice) is refused
    assert.deepStrictEqual(await contractDocuments.sendWelcomePacket('c1', {}), { ok: false, skipped: 'already_sent' });
    assert.strictEqual(rec.emails.length, 1);
  });
});
t('a crash mid-send leaves the claim (not sentAt): a second run inside 10 min is refused as claimed, after 10 min it retries', async () => {
  const rec = makeRec();
  const contract = sampleContract();
  const deps = renderDeps(rec, { contract });
  deps.emails = emailsStub(rec, { ok: true, messageId: 'm9' });
  // Simulate the restart: the claim is written, the process dies before the send.
  contract.alarm.documents.welcomePacketClaimedAt = new Date(NOW.getTime() - 2 * 60 * 1000);
  contract.alarm.documents.welcomePacketAttempts = 1;
  await withDeps(contractDocuments, deps, async () => {
    assert.deepStrictEqual(await contractDocuments.sendWelcomePacket('c1', {}), { ok: false, skipped: 'claimed' });
    assert.strictEqual(rec.emails.length, 0);
    assert.strictEqual(contract.alarm.documents.welcomePacketSentAt, null, 'still not sent — the worker will retry');
  });
  deps.now = () => new Date(NOW.getTime() + 11 * 60 * 1000);
  await withDeps(contractDocuments, deps, async () => {
    const r = await contractDocuments.sendWelcomePacket('c1', { actor: 'system' });
    assert.deepStrictEqual(r, { ok: true, messageId: 'm9' });
    assert.strictEqual(contract.alarm.documents.welcomePacketAttempts, 2);
    assert.ok(contract.alarm.documents.welcomePacketSentAt instanceof Date);
  });
});
t('attempts are bounded: at the cap nothing is sent and the caller learns why', async () => {
  const rec = makeRec();
  const contract = sampleContract();
  contract.alarm.documents.welcomePacketAttempts = contractDocuments.MAX_WELCOME_PACKET_ATTEMPTS;
  const deps = renderDeps(rec, { contract });
  deps.emails = emailsStub(rec, { ok: true });
  await withDeps(contractDocuments, deps, async () => {
    assert.deepStrictEqual(await contractDocuments.sendWelcomePacket('c1', {}), { ok: false, skipped: 'too_many_attempts', attempts: contractDocuments.MAX_WELCOME_PACKET_ATTEMPTS });
    assert.strictEqual(rec.emails.length, 0);
    // staff force-send still works and confirms
    const r = await contractDocuments.sendWelcomePacket('c1', { actor: 'user', actorName: 'staff.example', force: true });
    assert.strictEqual(r.ok, true);
    assert.ok(contract.alarm.documents.welcomePacketSentAt instanceof Date);
  });
});
t('already sent → skipped already_sent and no email; force re-sends and refreshes the timestamp', async () => {
  const rec = makeRec();
  const contract = sampleContract();
  contract.alarm.documents.welcomePacketSentAt = new Date('2026-12-01T00:00:00Z');
  const deps = renderDeps(rec, { contract });
  deps.emails = emailsStub(rec, { ok: true, messageId: 'm2' });
  await withDeps(contractDocuments, deps, async () => {
    assert.deepStrictEqual(await contractDocuments.sendWelcomePacket('c1', {}), { ok: false, skipped: 'already_sent' });
    assert.strictEqual(rec.emails.length, 0);
    const r = await contractDocuments.sendWelcomePacket('c1', { actor: 'user', actorName: 'staff.example', force: true });
    assert.deepStrictEqual(r, { ok: true, messageId: 'm2' });
    assert.strictEqual(rec.emails.length, 1);
    assert.strictEqual(rec.emails[0].force, true);
    assert.strictEqual(contract.alarm.documents.welcomePacketSentAt.toISOString(), '2026-12-14T15:00:00.000Z');
  });
});
t('Resend not configured: the claim is released and the attempt given back, so the cap is kept for real failures; it goes out once Resend is set up', async () => {
  const rec = makeRec();
  const contract = sampleContract();
  const deps = renderDeps(rec, { contract });
  let configured = false;
  deps.emails = emailsStub(rec, () => (configured ? { ok: true, messageId: 'm-late' } : { ok: false, skipped: 'resend_not_configured' }));
  await withDeps(contractDocuments, deps, async () => {
    for (let i = 0; i < contractDocuments.MAX_WELCOME_PACKET_ATTEMPTS + 2; i += 1) {
      assert.deepStrictEqual(await contractDocuments.sendWelcomePacket('c1', {}), { ok: false, skipped: 'resend_not_configured', attempts: 0 });
      assert.strictEqual(contract.alarm.documents.welcomePacketAttempts, 0, `run ${i + 1}: not counted`);
      assert.strictEqual(contract.alarm.documents.welcomePacketClaimedAt, null, 'claim released');
      assert.strictEqual(contract.alarm.documents.welcomePacketSentAt, null);
      assert.strictEqual(contract.alarm.documents.welcomePacketLastError, 'resend_not_configured');
    }
    // A staff resend (force) holds no claim and counts nothing either.
    assert.deepStrictEqual(await contractDocuments.sendWelcomePacket('c1', { force: true }), { ok: false, skipped: 'resend_not_configured' });
    assert.strictEqual(contract.alarm.documents.welcomePacketAttempts, 0);
    configured = true;
    assert.deepStrictEqual(await contractDocuments.sendWelcomePacket('c1', {}), { ok: true, messageId: 'm-late' });
    assert.strictEqual(contract.alarm.documents.welcomePacketAttempts, 1);
    assert.ok(contract.alarm.documents.welcomePacketSentAt instanceof Date);
  });
});
t('uses the stored packet when there is one (no re-render)', async () => {
  const rec = makeRec();
  const contract = sampleContract();
  contract.alarm.documents.welcomePacket = 'doc-wp';
  const stored = Buffer.from('%PDF-1.4 stored copy');
  const deps = renderDeps(rec, { contract, docs: { 'doc-wp': { _id: 'doc-wp', data: stored } } });
  deps.emails = emailsStub(rec, { ok: true });
  await withDeps(contractDocuments, deps, async () => {
    const r = await contractDocuments.sendWelcomePacket('c1', {});
    assert.strictEqual(r.ok, true);
    assert.strictEqual(rec.renders.length, 0);
    assert.strictEqual(rec.emails[0].attachments[0].content, stored);
  });
});
t('email failure or an unknown kind releases the claim (sentAt stays null, the error is recorded); templates missing → skipped not_available', async () => {
  for (const [result, expect, lastError] of [
    [{ ok: false, error: 'unknown_email_kind:welcome_packet' }, { ok: false, skipped: 'not_available', attempts: 1 }, 'unknown_email_kind:welcome_packet'],
    [{ ok: false, skipped: 'smtp_not_configured' }, { ok: false, skipped: 'smtp_not_configured', attempts: 1 }, 'smtp_not_configured'],
    [{ ok: false, skipped: 'no_recipient' }, { ok: false, skipped: 'no_recipient', attempts: 1 }, 'no_recipient'],
    [{ ok: false, error: 'ECONNREFUSED' }, { ok: false, error: 'ECONNREFUSED', attempts: 1 }, 'ECONNREFUSED'],
    [{ ok: false }, { ok: false, error: 'send_failed', attempts: 1 }, 'send_failed'],
  ]) {
    const rec = makeRec();
    const contract = sampleContract();
    const deps = renderDeps(rec, { contract });
    deps.emails = emailsStub(rec, result);
    await withDeps(contractDocuments, deps, async () => {
      assert.deepStrictEqual(await contractDocuments.sendWelcomePacket('c1', {}), expect);
      assert.strictEqual(contract.alarm.documents.welcomePacketSentAt, null, `never marked sent for ${JSON.stringify(result)}`);
      assert.strictEqual(contract.alarm.documents.welcomePacketClaimedAt, null, `claim released for ${JSON.stringify(result)}`);
      assert.strictEqual(contract.alarm.documents.welcomePacketAttempts, 1);
      assert.strictEqual(contract.alarm.documents.welcomePacketLastError, lastError);
      const release = rec.updates.find((u) => u.op === 'updateOne' && u.update.$set && u.update.$set[`${D}.welcomePacketClaimedAt`] === null);
      assert.ok(release, 'release write');
      assert.strictEqual(release.filter[`${D}.welcomePacketClaimedAt`].toISOString(), '2026-12-14T15:00:00.000Z', 'only our own claim is released');
      assert.ok(!rec.updates.some((u) => u.update.$set && u.update.$set[`${D}.welcomePacketSentAt`]), 'sentAt never written');
    });
  }
  const rec = makeRec();
  const contract = sampleContract();
  const deps = renderDeps(rec, {
    contract,
    templates: () => {
      const err = new Error("Cannot find module './templates'");
      err.code = 'MODULE_NOT_FOUND';
      throw err;
    },
  });
  deps.emails = emailsStub(rec, { ok: true });
  await withDeps(contractDocuments, deps, async () => {
    const r = await contractDocuments.sendWelcomePacket('c1', {});
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.skipped, 'not_available');
    assert.strictEqual(rec.emails.length, 0);
    assert.strictEqual(contract.alarm.documents.welcomePacketSentAt, null);
    assert.strictEqual(contract.alarm.documents.welcomePacketClaimedAt, null);
  });
  await withDeps(contractDocuments, { AlarmContract: () => ({ findById: () => q(null) }) }, async () => {
    assert.deepStrictEqual(await contractDocuments.sendWelcomePacket('nope', {}), { ok: false, error: 'not_found' });
  });
});

// ===========================================================================
group('contract tail worker: welcome packet retries (workers/contractTailWorker step 3)');

t('welcomePacketRetryFilter: current, billing live, activated in the last 7 days, never sent, under the cap, no fresh claim', () => {
  const w = require('../../workers/contractTailWorker');
  const now = new Date('2026-12-14T15:00:00Z');
  const f = w.welcomePacketRetryFilter(now);
  assert.strictEqual(f.isCurrent, true);
  assert.deepStrictEqual(f.status, { $in: ['active', 'past_due', 'unpaid'] });
  assert.strictEqual(f['billing.startedAt'].$gte.toISOString(), '2026-12-07T15:00:00.000Z');
  assert.strictEqual(f[`${D}.welcomePacketSentAt`], null);
  assert.deepStrictEqual(f[`${D}.welcomePacketAttempts`], { $not: { $gte: contractDocuments.MAX_WELCOME_PACKET_ATTEMPTS } });
  assert.deepStrictEqual(f.$or, [{ [`${D}.welcomePacketClaimedAt`]: null }, { [`${D}.welcomePacketClaimedAt`]: { $lt: new Date('2026-12-14T14:50:00Z') } }]);
  assert.strictEqual(w.WELCOME_PACKET_RETRY_WINDOW_MS, 7 * 24 * 60 * 60 * 1000);
});
t('a packet held while Resend was not configured follows the same 7-day window (as documented): activated 6 days ago it is retried, 8 days ago it is left for "Send to homeowner"', () => {
  const w = require('../../workers/contractTailWorker');
  const now = new Date('2026-12-14T15:00:00Z');
  const f = w.welcomePacketRetryFilter(now);
  // Nothing else in the filter could let an older contract through.
  assert.deepStrictEqual(Object.keys(f).sort(), ['$or', `${D}.welcomePacketAttempts`, `${D}.welcomePacketSentAt`, 'billing.startedAt', 'isCurrent', 'status'].sort());
  // Just enough of Mongo's matching for this filter.
  const get = (doc, p) => p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), doc);
  const cond = (v, c) => {
    if (c === null) return v == null;
    if (c instanceof Date || typeof c !== 'object') return v instanceof Date ? v.getTime() === c.getTime() : v === c;
    return Object.entries(c).every(([op, arg]) => {
      if (op === '$in') return arg.includes(v);
      if (op === '$gte') return v != null && v >= arg;
      if (op === '$lt') return v != null && v < arg;
      if (op === '$not') return !cond(v, arg);
      throw new Error(`unsupported ${op}`);
    });
  };
  const matches = (doc) => Object.entries(f).every(([k, c]) => (k === '$or' ? c.some((alt) => Object.entries(alt).every(([k2, c2]) => cond(get(doc, k2), c2))) : cond(get(doc, k), c)));
  const held = (daysAgo) => ({
    isCurrent: true,
    status: 'active',
    billing: { startedAt: new Date(now.getTime() - daysAgo * 24 * 60 * 60 * 1000) },
    alarm: { documents: { welcomePacketSentAt: null, welcomePacketClaimedAt: null, welcomePacketAttempts: 0, welcomePacketLastError: 'resend_not_configured' } },
  });
  assert.strictEqual(matches(held(6)), true, 'activated 6 days ago: retried');
  assert.strictEqual(matches(held(8)), false, 'activated 8 days ago: not retried');
  assert.strictEqual(matches({ ...held(6), status: 'canceled' }), false);
});

t('runOnce step 3: resends unsent packets of recently activated contracts, honours the Settings switch, logs one alert when the cap is hit', async () => {
  const w = require('../../workers/contractTailWorker');
  const AlarmContract = require('../../models/AlarmContract');
  const Setting = require('../../models/Setting');
  const eventLogger = require('../contracts/eventLogger');
  const mailer = require('../mailer');
  const saved = { find: AlarmContract.find, getSingleton: Setting.getSingleton, send: contractDocuments.sendWelcomePacket, log: eventLogger.logContractEvent, isConfiguredFor: mailer.isConfiguredFor };
  // Resend configured (the worker's email gate is tested on its own below).
  mailer.isConfiguredFor = (m) => m === 'monitoring' || saved.isConfiguredFor(m);
  const sends = [];
  const events = [];
  const queries = [];
  let setting = { alarm: { sendWelcomePacketOnActivation: true } };
  const unsent = [
    { _id: 'c-new', number: 'GA-1', lot: 'l1', project: 'p1' },
    { _id: 'c-cap', number: 'GA-2', lot: 'l1', project: 'p1' },
  ];
  // Steps 1 and 2 query other things (invites, paper tails): empty here.
  AlarmContract.find = (filter) => {
    queries.push(filter);
    const rows = filter[`${D}.welcomePacketSentAt`] === null ? unsent : [];
    return { select: () => ({ limit: () => ({ lean: async () => rows }) }) };
  };
  Setting.getSingleton = async () => setting;
  contractDocuments.sendWelcomePacket = async (id, opts) => {
    sends.push({ id: String(id), opts });
    return String(id) === 'c-new' ? { ok: true, messageId: 'm' } : { ok: false, error: 'ECONNREFUSED', attempts: contractDocuments.MAX_WELCOME_PACKET_ATTEMPTS };
  };
  eventLogger.logContractEvent = async (ev) => {
    events.push(ev);
    return ev;
  };
  const realWarn = console.warn;
  const realLog = console.log;
  console.warn = () => {};
  console.log = () => {};
  try {
    const now = new Date('2026-12-14T15:00:00Z');
    const s = await w.runOnce({ now });
    assert.strictEqual(s.packetsSent, 1);
    assert.strictEqual(s.packetsFailed, 1);
    assert.strictEqual(s.failed, 0);
    assert.deepStrictEqual(sends.map((x) => [x.id, x.opts.actor, x.opts.force]), [['c-new', 'system', undefined], ['c-cap', 'system', undefined]]);
    const q3 = queries.find((f) => f[`${D}.welcomePacketSentAt`] === null);
    assert.deepStrictEqual(q3, w.welcomePacketRetryFilter(now), 'the retry filter is what runs');
    assert.strictEqual(events.length, 1, 'one alert, for the contract that hit the cap');
    assert.strictEqual(events[0].type, 'alert');
    assert.strictEqual(events[0].contract._id, 'c-cap');
    assert.deepStrictEqual(events[0].meta, { kind: 'welcome_packet_failed', attempts: contractDocuments.MAX_WELCOME_PACKET_ATTEMPTS, error: 'ECONNREFUSED' });
    assert.match(events[0].message, /after 5 attempts/);
    // switched off in Settings → the step does not run at all
    sends.length = 0;
    queries.length = 0;
    setting = { alarm: { sendWelcomePacketOnActivation: false } };
    const s2 = await w.runOnce({ now });
    assert.strictEqual(s2.packetsSent + s2.packetsFailed, 0);
    assert.strictEqual(sends.length, 0);
    assert.ok(!queries.some((f) => f[`${D}.welcomePacketSentAt`] === null), 'no packet query when off');
    // a failure below the cap is counted but logs no alert; claimed / already_sent are not failures
    setting = { alarm: {} };
    events.length = 0;
    contractDocuments.sendWelcomePacket = async (id) => (String(id) === 'c-new' ? { ok: false, skipped: 'claimed' } : { ok: false, error: 'smtp down', attempts: 2 });
    const s3 = await w.runOnce({ now });
    assert.strictEqual(s3.packetsFailed, 1);
    assert.strictEqual(events.length, 0);
    // settings unreadable → assume on (the same reading as billing's activation hook)
    Setting.getSingleton = async () => {
      throw new Error('db down');
    };
    sends.length = 0;
    contractDocuments.sendWelcomePacket = async (id, opts) => {
      sends.push({ id: String(id), opts });
      return { ok: true };
    };
    const s4 = await w.runOnce({ now });
    assert.strictEqual(sends.length, 2);
    assert.strictEqual(s4.packetsSent, 2);
  } finally {
    console.warn = realWarn;
    console.log = realLog;
    AlarmContract.find = saved.find;
    Setting.getSingleton = saved.getSingleton;
    contractDocuments.sendWelcomePacket = saved.send;
    eventLogger.logContractEvent = saved.log;
    mailer.isConfiguredFor = saved.isConfiguredFor;
  }
});
t('runOnce without Resend: no welcome email or packet pass at all (nothing claimed, counted or logged); paper tails still run', async () => {
  const w = require('../../workers/contractTailWorker');
  const AlarmContract = require('../../models/AlarmContract');
  const Setting = require('../../models/Setting');
  const mailer = require('../mailer');
  const portalTokens = require('../contracts/portalTokens');
  const saved = { find: AlarmContract.find, getSingleton: Setting.getSingleton, send: contractDocuments.sendWelcomePacket, invite: portalTokens.inviteContractUsers, isConfiguredFor: mailer.isConfiguredFor };
  const queries = [];
  const calls = [];
  AlarmContract.find = (filter) => {
    queries.push(filter);
    return { select: () => ({ limit: () => ({ lean: async () => [] }) }) };
  };
  Setting.getSingleton = async () => ({ alarm: {} });
  contractDocuments.sendWelcomePacket = async (id) => calls.push(['packet', id]);
  portalTokens.inviteContractUsers = async (c) => calls.push(['invite', c._id]);
  mailer.isConfiguredFor = (m) => (m === 'monitoring' ? false : saved.isConfiguredFor(m));
  try {
    const s = await w.runOnce({ now: new Date('2026-12-14T15:00:00Z') });
    assert.deepStrictEqual(s, {
      invited: 0,
      inviteFailed: 0,
      tailsRetried: 0,
      packetsSent: 0,
      packetsFailed: 0,
      copiesSent: 0,
      copyAlerts: 0,
      failed: 0,
      emailSkipped: 'resend_not_configured',
    });
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(queries.length, 1, 'only the paper-tail query (step 2)');
    assert.deepStrictEqual(queries[0]['envelope.completionDoneAt'], null);
  } finally {
    AlarmContract.find = saved.find;
    Setting.getSingleton = saved.getSingleton;
    contractDocuments.sendWelcomePacket = saved.send;
    portalTokens.inviteContractUsers = saved.invite;
    mailer.isConfiguredFor = saved.isConfiguredFor;
  }
});

// ===========================================================================
group('onContractCompleted (completion tail)');

// The completion tail's model stub: findById + the setup-status write.
const tailModel = (contract, writes = []) => ({
  findById: () => q(contract),
  updateOne: async (filter, update) => {
    writes.push({ filter, update });
    return { matchedCount: 1, modifiedCount: 1 };
  },
});
t('runs assign → defaults → codes (version 0) in order, never throws, reports what it did', async () => {
  const calls = [];
  const writes = [];
  const contract = sampleContract({ alarm: { ...sampleContract().alarm, codesVersion: 0 } });
  await withDeps(
    contractDocuments,
    {
      dbReady: () => true,
      getSetting: async () => SETTING,
      AlarmContract: () => tailModel(contract, writes),
      excludeSetFor: (c) => {
        calls.push(['exclude', String(c._id)]);
        return new Set(['0100', '12']);
      },
      alarmAccount: () => ({
        assignAccountNumber: async (id, o) => {
          calls.push(['assign', id, o.actor]);
          return { accountNumber: 'AK84501', assigned: true };
        },
        ensureAlarmDefaults: async (id, s) => {
          calls.push(['defaults', id, s === SETTING]);
          return { filled: ['alarm.users'] };
        },
      }),
      codes: () => ({
        generateCodes: (a) => {
          calls.push(['generate', a.purchasers.length, a.users.length, [...a.exclude].join(',')]);
          return CODES;
        },
        saveCodes: async (id, c, o) => {
          calls.push(['save', id, c === CODES, o.actor]);
          return { version: 1 };
        },
      }),
    },
    async () => {
      const r = await contractDocuments.onContractCompleted('c1', { actor: 'docusign', actorName: '' });
      assert.deepStrictEqual(r, { ok: true, accountNumber: 'AK84501', filled: ['alarm.users'], codesGenerated: true, setupStarted: true });
      assert.deepStrictEqual(calls, [
        ['assign', 'c1', 'docusign'],
        ['defaults', 'c1', true],
        ['exclude', String(contract._id)],
        ['generate', 2, 2, '0100,12'],
        ['save', 'c1', true, 'docusign'],
      ]);
      // §4.1: setup starts as not_started, only when no status was set yet
      // (a restart's copied setup or needs_confirmation is never moved back).
      assert.deepStrictEqual(writes, [
        { filter: { _id: 'c1', 'alarm.setup.status': { $in: ['', null] } }, update: { $set: { 'alarm.setup.status': 'not_started' } } },
      ]);
    }
  );
});
t("codesMode 'homeowner' (snapshot of Settings at send): no codes are generated, the homeowner chooses them in the portal", async () => {
  const calls = [];
  const contract = sampleContract({ alarm: { ...sampleContract().alarm, codesVersion: 0, codesMode: 'homeowner' } });
  await withDeps(
    contractDocuments,
    {
      dbReady: () => true,
      getSetting: async () => SETTING,
      AlarmContract: () => tailModel(contract),
      alarmAccount: () => ({
        assignAccountNumber: async () => ({ accountNumber: 'AK84501' }),
        ensureAlarmDefaults: async () => ({ filled: [] }),
      }),
      codes: () => ({
        generateCodes: () => calls.push('generate'),
        saveCodes: async () => calls.push('save'),
      }),
    },
    async () => {
      const r = await contractDocuments.onContractCompleted('c1', { actor: 'docusign' });
      assert.strictEqual(r.ok, true);
      assert.strictEqual(r.codesGenerated, false);
      assert.strictEqual(r.codesSkipped, 'homeowner');
      assert.strictEqual(r.setupStarted, true);
      assert.deepStrictEqual(calls, []);
    }
  );
});
t('existing codes are kept; a failing step is warned about and reported, the others still run', async () => {
  const calls = [];
  const warn = console.warn;
  const warnings = [];
  console.warn = (...a) => warnings.push(a.join(' '));
  try {
    await withDeps(
      contractDocuments,
      {
        dbReady: () => true,
        getSetting: async () => SETTING,
        AlarmContract: () => tailModel(sampleContract()), // codesVersion 1
        alarmAccount: () => ({
          assignAccountNumber: async () => {
            throw new Error('counter broken');
          },
          ensureAlarmDefaults: async () => {
            calls.push('defaults');
            return { filled: [] };
          },
        }),
        codes: () => ({
          generateCodes: () => {
            calls.push('generate');
            return CODES;
          },
          saveCodes: async () => {
            calls.push('save');
            return { version: 2 };
          },
        }),
      },
      async () => {
        const r = await contractDocuments.onContractCompleted('c1', {});
        assert.deepStrictEqual(r, { ok: false, accountNumber: '', filled: [], codesGenerated: false, setupStarted: true });
        assert.deepStrictEqual(calls, ['defaults']);
        assert.ok(warnings.some((w) => /counter broken/.test(w)));
      }
    );
  } finally {
    console.warn = warn;
  }
});
t('without a database connection it steps aside (how the stubbed envelopeSync tests stay quiet)', async () => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    await withDeps(contractDocuments, { dbReady: () => false }, async () => {
      assert.deepStrictEqual(await contractDocuments.onContractCompleted('c1', {}), { ok: false, skipped: 'db_not_connected' });
    });
    // envelopeSync reaches it through an injectable seam that defaults to this module.
    assert.strictEqual(typeof envelopeSync._deps.onContractCompleted, 'function');
    assert.deepStrictEqual(await envelopeSync._deps.onContractCompleted('c1', {}), { ok: false, skipped: 'db_not_connected' });
  } finally {
    console.warn = warn;
  }
});

// ===========================================================================
group('routes: cleanAlarmInput (PATCH /:id/alarm validator)');

const clean = routes.cleanAlarmInput;
const TODAY = new Date('2026-12-14T15:00:00Z');

t('full body → dotted $set, change list; status → installed stamps today when no date is known', () => {
  const r = clean(
    {
      system: { panelModel: ' Qolsys IQ Panel 4 ', keypads: '1 IQ Remote', sensors: '30 sensors', connection: 'Wi-Fi and cellular', appName: 'Alarm.com app', notes: 'Line 1\nLine 2' },
      users: [{ name: 'Jordan Rivera', type: 'main', purchaserIndex: 0 }, { name: 'Sam Rivera' }],
      callList: [{ name: 'Pat Rivera', relationship: 'Parent', phone: '416-555-0199' }],
      installationStatus: 'installed',
      installedBy: 'Taylor Tech',
      installNotes: 'Garage keypad',
      ignored: 'x',
    },
    { alarm: { installationStatus: 'scheduled', installedOn: null } },
    { today: TODAY }
  );
  assert.deepStrictEqual(r.set, {
    'alarm.system.panelModel': 'Qolsys IQ Panel 4',
    'alarm.system.keypads': '1 IQ Remote',
    'alarm.system.sensors': '30 sensors',
    'alarm.system.connection': 'Wi-Fi and cellular',
    'alarm.system.appName': 'Alarm.com app',
    'alarm.system.notes': 'Line 1\nLine 2',
    'alarm.users': [
      { name: 'Jordan Rivera', type: 'main', purchaserIndex: 0 },
      { name: 'Sam Rivera', type: 'user', purchaserIndex: null },
    ],
    'alarm.callList': [{ name: 'Pat Rivera', relationship: 'Parent', phone: '416-555-0199', email: '', hasKeys: false }],
    'alarm.installationStatus': 'installed',
    'alarm.installedOn': DAY('2026-12-14'),
    'alarm.installedBy': 'Taylor Tech',
    'alarm.installNotes': 'Garage keypad',
  });
  assert.deepStrictEqual(r.changes, ['system details', 'panel users', 'call list', 'installation installed', 'installer', 'installation notes']);
  assert.strictEqual(r.becameInstalled, true);
});
t('only the keys present are touched; an explicit installedOn wins; empty lists are allowed', () => {
  const r = clean({ installationStatus: 'installed', installedOn: '2026-12-13' }, { alarm: { installationStatus: 'pending' } }, { today: TODAY });
  assert.deepStrictEqual(r.set, { 'alarm.installationStatus': 'installed', 'alarm.installedOn': DAY('2026-12-13') });
  assert.strictEqual(r.becameInstalled, true);
  const same = clean({ installationStatus: 'installed' }, { alarm: { installationStatus: 'installed', installedOn: DAY('2026-12-01') } }, { today: TODAY });
  assert.deepStrictEqual(same.set, { 'alarm.installationStatus': 'installed' });
  assert.strictEqual(same.becameInstalled, false);
  // An unchanged PIN-holder list is no change (so codesStale reacts to real edits only).
  assert.deepStrictEqual(clean({ users: [], callList: [] }).set, { 'alarm.callList': [] });
  const holders = [{ name: 'Jordan Rivera', type: 'main', purchaserIndex: 0 }, { name: 'Sam Rivera', type: 'user', purchaserIndex: null }];
  const withHolders = { alarm: { users: holders } };
  assert.deepStrictEqual(clean({ users: [], callList: [] }, withHolders).set, { 'alarm.users': [], 'alarm.callList': [] });
  const unchanged = clean({ users: [{ name: ' Jordan Rivera ', type: 'main', purchaserIndex: '0' }, { name: 'Sam Rivera' }] }, withHolders);
  assert.deepStrictEqual(unchanged.set, {});
  assert.deepStrictEqual(unchanged.changes, []);
  const edited = clean({ users: [{ name: 'Jordan Rivera', type: 'main', purchaserIndex: 0 }, { name: 'Nanny' }] }, withHolders);
  assert.deepStrictEqual(edited.set['alarm.users'], [
    { name: 'Jordan Rivera', type: 'main', purchaserIndex: 0 },
    { name: 'Nanny', type: 'user', purchaserIndex: null },
  ]);
  assert.deepStrictEqual(edited.changes, ['panel users']);
  assert.deepStrictEqual(clean({}).set, {});
  assert.deepStrictEqual(clean(null).set, {});
  assert.deepStrictEqual(clean([1, 2]).set, {});
  assert.deepStrictEqual(clean({ installedOn: '' }).set, { 'alarm.installedOn': null });
});
t('call list: the setup rules (§4.2), email / hasKeys kept from the stored contact, a submitted setup pends a sync', () => {
  const stored = { alarm: { callList: [{ name: 'Pat Rivera', relationship: 'Parent', phone: '416-555-0199', email: 'pat@example.com', hasKeys: true }] } };
  // An older screen sends name / relationship / phone only: nothing is lost.
  const kept = clean({ callList: [{ name: ' pat rivera ', relationship: 'Parent', phone: '416-555-0199' }, { name: 'Jane Example', phone: '+1 416 555 0100' }] }, stored);
  assert.deepStrictEqual(kept.set, {
    'alarm.callList': [
      { name: 'pat rivera', relationship: 'Parent', phone: '416-555-0199', email: 'pat@example.com', hasKeys: true },
      { name: 'Jane Example', relationship: '', phone: '+1 416 555 0100', email: '', hasKeys: false },
    ],
  });
  // Sent explicitly, they win (emails are stored lower-case).
  const explicit = clean({ callList: [{ name: 'Pat Rivera', phone: '4165550199', email: 'Pat@Example.com', hasKeys: false }] }, stored);
  assert.deepStrictEqual(explicit.set['alarm.callList'], [{ name: 'Pat Rivera', relationship: '', phone: '4165550199', email: 'pat@example.com', hasKeys: false }]);
  const submitted = clean({ callList: [{ name: 'Pat Rivera', phone: '416-555-0199' }] }, { alarm: { ...stored.alarm, setup: { status: 'submitted' } } });
  assert.strictEqual(submitted.set['alarm.setup.pendingSync'], true);
  assert.strictEqual(clean({ callList: [] }, { alarm: { setup: { status: 'in_progress' } } }).set['alarm.setup.pendingSync'], undefined);
  // After the retention purge (§4.7) the list can only stay empty.
  const purged = { alarm: { setup: { purgedAt: new Date('2026-12-01T00:00:00Z') } } };
  assert.throws(() => clean({ callList: [{ name: 'Pat Rivera', phone: '416-555-0199' }] }, purged), (e) => e.code === 'validation_failed' && e.field === 'callList');
  assert.deepStrictEqual(clean({ callList: [] }, purged).set, { 'alarm.callList': [] });
  // The setup screens' messages, numbered by row.
  assert.throws(() => clean({ callList: [{ name: 'A', phone: '555-0199' }] }), (e) => e.field === 'callList.0.phone' && e.message === 'Call list entry 1: Enter a 10-digit phone number');
});
t('rejects bad shapes with the offending field', () => {
  const cases = [
    [{ system: 'x' }, 'system'],
    [{ system: { panelModel: 'p'.repeat(121) } }, 'system.panelModel'],
    [{ system: { notes: 'n'.repeat(2001) } }, 'system.notes'],
    [{ users: 'x' }, 'users'],
    [{ users: new Array(7).fill({ name: 'A' }) }, 'users'],
    [{ users: [{ name: '' }] }, 'users.0.name'],
    [{ users: [{ name: 'A'.repeat(81), type: 'main' }] }, 'users.0.name'],
    [{ users: [{ name: 'A', type: 'boss' }] }, 'users.0.type'],
    [{ users: [{ name: 'A', type: 'main', purchaserIndex: 5 }] }, 'users.0.purchaserIndex'],
    // Types are never coerced: objects, arrays, numbers and booleans are rejected.
    [{ system: { panelModel: { a: 1 } } }, 'system.panelModel'],
    [{ system: { keypads: 12 } }, 'system.keypads'],
    [{ system: { sensors: ['x', 'y'] } }, 'system.sensors'],
    [{ system: { notes: true } }, 'system.notes'],
    [{ users: [{ name: ['A'], type: 'main' }] }, 'users.0.name'],
    [{ users: [{ name: 'A', type: 'main', purchaserIndex: true }] }, 'users.0.purchaserIndex'],
    [{ users: [{ name: 'A', type: 'main', purchaserIndex: 1.5 }] }, 'users.0.purchaserIndex'],
    [{ users: [{ name: 'A', type: 'main', purchaserIndex: '1e1' }] }, 'users.0.purchaserIndex'],
    [{ users: [{ name: 'A', type: 'main', purchaserIndex: {} }] }, 'users.0.purchaserIndex'],
    [{ callList: [{ name: 'A', phone: 5550100 }] }, 'callList.0.phone'],
    [{ callList: [{ name: { first: 'A' }, phone: '1' }] }, 'callList.0.name'],
    [{ installationStatus: ['installed'] }, 'installationStatus'],
    [{ installedOn: 1765000000000 }, 'installedOn'],
    [{ installedOn: { y: 2026 } }, 'installedOn'],
    [{ installedBy: 123 }, 'installedBy'],
    [{ installNotes: false }, 'installNotes'],
    [{ users: [{ name: 'A', type: 'main' }, { name: 'B', type: 'main' }] }, 'users'],
    [{ users: [{ name: 'A' }, { name: 'B' }] }, 'users'],
    [{ callList: 'x' }, 'callList'],
    [{ callList: new Array(9).fill({ name: 'A', phone: '1' }) }, 'callList'],
    [{ callList: [{ name: '', phone: '1' }] }, 'callList.0.name'],
    [{ callList: [{ name: 'A', phone: '' }] }, 'callList.0.phone'],
    [{ callList: [{ name: 'A', phone: '1'.repeat(41) }] }, 'callList.0.phone'],
    [{ callList: [{ name: 'A', phone: '1', relationship: 'r'.repeat(81) }] }, 'callList.0.relationship'],
    [{ callList: [{ name: 'A', phone: '416-555-0199', relationship: 'r'.repeat(41) }] }, 'callList.0.relationship'],
    [{ callList: [{ name: 'A', phone: '555-0199' }] }, 'callList.0.phone'],
    [{ callList: [{ name: 'A', phone: '416-555-0199', email: 'not-an-email' }] }, 'callList.0.email'],
    [{ callList: [{ name: 'A', phone: '416-555-0199', email: 5 }] }, 'callList.0.email'],
    [{ callList: [{ name: 'A', phone: '416-555-0199', hasKeys: 'yes' }] }, 'callList.0.hasKeys'],
    [{ callList: [['A', '416-555-0199']] }, 'callList.0'],
    [{ installationStatus: 'done' }, 'installationStatus'],
    [{ installedOn: '2026-02-31' }, 'installedOn'],
    [{ installedOn: 'yesterday' }, 'installedOn'],
    [{ installedBy: 'x'.repeat(81) }, 'installedBy'],
    [{ installNotes: 'x'.repeat(2001) }, 'installNotes'],
  ];
  for (const [body, field] of cases) {
    assert.throws(() => clean(body), (e) => e.code === 'validation_failed' && e.status === 400 && e.field === field, `expected ${field} for ${JSON.stringify(body).slice(0, 60)}`);
  }
});
t('"today" for an install marked done is the business day, not the UTC day', () => {
  // 21:00 Toronto on Dec 13 = 02:00 UTC Dec 14.
  const late = new Date('2026-12-14T02:00:00Z');
  assert.strictEqual(routes.dayKeyIn(late, 'America/Toronto'), '2026-12-13');
  assert.strictEqual(routes.dayKeyIn(late, 'UTC'), '2026-12-14');
  assert.strictEqual(routes.dayKeyIn(late, 'Asia/Tokyo'), '2026-12-14');
  assert.strictEqual(routes.dayKeyIn(late, 'Not/AZone'), '2026-12-14', 'an unknown zone falls back to UTC');
  const r = clean({ installationStatus: 'installed' }, { alarm: { installationStatus: 'pending' } }, { today: late, timezone: 'America/Toronto' });
  assert.deepStrictEqual(r.set['alarm.installedOn'], DAY('2026-12-13'));
  const utc = clean({ installationStatus: 'installed' }, { alarm: {} }, { today: late, timezone: 'UTC' });
  assert.deepStrictEqual(utc.set['alarm.installedOn'], DAY('2026-12-14'));
  // Default timezone = sendWindow.DEFAULT_TIMEZONE (America/New_York).
  assert.deepStrictEqual(clean({ installationStatus: 'installed' }, { alarm: {} }, { today: late }).set['alarm.installedOn'], DAY('2026-12-13'));
});
t('route constants exported for the client', () => {
  assert.deepStrictEqual(routes.CANDIDATE_FILTERS, ['closed', 'appointment', 'all']);
  assert.deepStrictEqual(routes.INSTALLATION_STATUSES, ['pending', 'scheduled', 'installed']);
  assert.deepStrictEqual(routes.GENERATE_ORDER, ['welcome_packet'], 'the code sheet is made on demand, never here (H-3)');
});

// ===========================================================================
group('routes: pure helpers (candidate lots, document refs, staleness, guards, pay links, handle, PDF headers)');

t('buildCandidateLotQuery: filter default + shapes, q escaped and string-only, limit clamped', () => {
  const d = routes.buildCandidateLotQuery({});
  assert.deepStrictEqual(d, { filter: 'closed', q: '', limit: 100, mongo: { 'buyers.0': { $exists: true }, 'closing.closed': true } });
  assert.deepStrictEqual(routes.buildCandidateLotQuery(undefined).filter, 'closed');
  assert.deepStrictEqual(routes.buildCandidateLotQuery({ filter: 'bogus' }).filter, 'closed');
  const appt = routes.buildCandidateLotQuery({ filter: 'appointment' });
  assert.deepStrictEqual(appt.mongo, {
    'buyers.0': { $exists: true },
    $or: [{ status: { $in: ['scheduled', 'completed'] } }, { calendlyEventUri: { $nin: ['', null] } }],
  });
  assert.deepStrictEqual(routes.buildCandidateLotQuery({ filter: 'all' }).mongo, { 'buyers.0': { $exists: true } });
  const q = routes.buildCandidateLotQuery({ filter: 'all', q: ' a.b(c)+ ' });
  assert.strictEqual(q.q, 'a.b(c)+');
  const r = q.mongo.$and[0].$or[0].lotNumber;
  assert.ok(r instanceof RegExp);
  assert.strictEqual(r.source, 'a\\.b\\(c\\)\\+');
  assert.strictEqual(r.flags, 'i');
  assert.deepStrictEqual(q.mongo.$and[0].$or.map((o) => Object.keys(o)[0]), ['lotNumber', 'address', 'buyers.name', 'buyers.email', 'buyers.phone']);
  assert.ok(r.test('xA.B(C)+y') && !r.test('aXb(c)+'));
  assert.strictEqual(routes.buildCandidateLotQuery({ q: ['a', 'b'] }).q, '', 'q must be a string');
  assert.strictEqual(routes.buildCandidateLotQuery({ q: { $ne: '' } }).q, '');
  assert.strictEqual(routes.buildCandidateLotQuery({ q: 'x'.repeat(500) }).q.length, 100);
  for (const [limit, expect] of [[undefined, 100], ['abc', 100], ['0', 100], ['-5', 1], ['7', 7], ['999', 300], [['50'], 50]]) {
    assert.strictEqual(routes.buildCandidateLotQuery({ limit }).limit, expect, `limit ${JSON.stringify(limit)}`);
  }
});
t('resolveStoredDocumentRef: aliases → kind + the contract\'s pointer; ids pass through; junk → null', () => {
  const c = { documents: { unsigned: 'u1', signed: 's1', certificate: 'x1' }, alarm: { documents: { codeSheet: 'cs1', welcomePacket: null } } };
  assert.deepStrictEqual(routes.resolveStoredDocumentRef(c, 'signed'), { kind: 'agreement_signed', ref: 's1', id: null });
  assert.deepStrictEqual(routes.resolveStoredDocumentRef(c, 'agreement_unsigned'), { kind: 'agreement_unsigned', ref: 'u1', id: null });
  assert.deepStrictEqual(routes.resolveStoredDocumentRef(c, 'certificate'), { kind: 'certificate', ref: 'x1', id: null });
  assert.deepStrictEqual(routes.resolveStoredDocumentRef(c, 'code-sheet'), { kind: 'code_sheet', ref: 'cs1', id: null });
  assert.deepStrictEqual(routes.resolveStoredDocumentRef(c, 'code_sheet'), { kind: 'code_sheet', ref: 'cs1', id: null });
  assert.deepStrictEqual(routes.resolveStoredDocumentRef(c, 'welcome-packet'), { kind: 'welcome_packet', ref: null, id: null });
  assert.deepStrictEqual(routes.resolveStoredDocumentRef({}, 'welcome_packet'), { kind: 'welcome_packet', ref: null, id: null });
  assert.deepStrictEqual(routes.resolveStoredDocumentRef(c, '6560a0000000000000000abc'), { kind: null, ref: null, id: '6560a0000000000000000abc' });
  assert.strictEqual(routes.resolveStoredDocumentRef(c, 'poster'), null);
  assert.strictEqual(routes.resolveStoredDocumentRef(c, 'constructor'), null);
  assert.strictEqual(routes.resolveStoredDocumentRef(c, ''), null);
});
t('generateKindsFor: both = the welcome packet only; the code sheet is never generated here (H-3); junk → null', () => {
  assert.deepStrictEqual(routes.generateKindsFor('both'), ['welcome_packet']);
  assert.strictEqual(routes.generateKindsFor('code_sheet'), null);
  assert.deepStrictEqual(routes.generateKindsFor('welcome_packet'), ['welcome_packet']);
  for (const bad of ['poster', '', undefined, null, 1, ['code_sheet'], 'toString']) assert.strictEqual(routes.generateKindsFor(bad), null, String(bad));
});
t('codeSheetIsStale + alarmFlags: a sheet older than the codes is stale; users edited after the draw make the codes stale', () => {
  const codesAt = new Date('2026-12-10T12:00:00Z');
  const before = new Date('2026-12-09T12:00:00Z');
  const after = new Date('2026-12-11T12:00:00Z');
  const sheet = (updatedAt) => ({ _id: 'cs', kind: 'code_sheet', updatedAt, createdAt: updatedAt });
  const contract = (extra = {}) => ({ alarm: { codesVersion: 2, codesGeneratedAt: codesAt, documents: { codeSheet: 'cs', codeSheetGeneratedAt: null }, ...extra } });
  assert.strictEqual(routes.codeSheetIsStale(sheet(before), contract()), true);
  assert.strictEqual(routes.codeSheetIsStale(sheet(after), contract()), false);
  // The contract's own pointer timestamp wins over the row's.
  assert.strictEqual(routes.codeSheetIsStale(sheet(after), contract({ documents: { codeSheet: 'cs', codeSheetGeneratedAt: before } })), true);
  assert.strictEqual(routes.codeSheetIsStale(sheet(before), { alarm: { codesVersion: 0, codesGeneratedAt: null } }), false, 'no codes → nothing to be stale against');
  assert.strictEqual(routes.codeSheetIsStale(null, contract()), false);

  const docs = [{ kind: 'welcome_packet', updatedAt: before }, sheet(before)];
  const usersEdit = (at) => ({ type: 'system_updated', createdAt: at, meta: { fields: ['users', 'callList'] } });
  assert.deepStrictEqual(routes.alarmFlags(contract(), docs, [usersEdit(after)]), { codesSet: true, codesStale: true, codeSheetStale: true });
  assert.deepStrictEqual(routes.alarmFlags(contract(), [sheet(after)], [usersEdit(before)]), { codesSet: true, codesStale: false, codeSheetStale: false });
  assert.deepStrictEqual(routes.alarmFlags(contract(), [], [{ type: 'system_updated', createdAt: after, meta: { fields: ['callList'] } }]), { codesSet: true, codesStale: false, codeSheetStale: false });
  assert.deepStrictEqual(routes.alarmFlags(contract(), [], [{ type: 'installed', createdAt: after, meta: { fields: ['users'] } }]), { codesSet: true, codesStale: false, codeSheetStale: false });
  assert.deepStrictEqual(routes.alarmFlags({ alarm: { codesVersion: 0 } }, docs, [usersEdit(after)]), { codesSet: false, codesStale: false, codeSheetStale: false });
  assert.deepStrictEqual(routes.alarmFlags({}, undefined, undefined), { codesSet: false, codesStale: false, codeSheetStale: false });
});
t('alarm action guards: no account / codes for dead or replaced agreements; welcome packet only for signed, paying ones', () => {
  const live = ['draft', 'sent', 'awaiting_payment', 'active', 'past_due', 'unpaid'];
  const dead = ['declined', 'voided', 'canceled'];
  for (const status of live) {
    assert.strictEqual(routes.ALARM_ACTION_GUARDS.assign_account({ status }), true, status);
    assert.strictEqual(routes.ALARM_ACTION_GUARDS.generate_codes({ status }), true, status);
  }
  for (const status of dead) {
    assert.strictEqual(routes.ALARM_ACTION_GUARDS.assign_account({ status }), false, status);
    assert.strictEqual(routes.ALARM_ACTION_GUARDS.generate_codes({ status }), false, status);
    assert.strictEqual(routes.ALARM_ACTION_GUARDS.send_welcome_packet({ status }), false, status);
  }
  assert.strictEqual(routes.ALARM_ACTION_GUARDS.assign_account({ status: 'active', isCurrent: false }), false, 'replaced');
  for (const status of ['awaiting_payment', 'active', 'past_due', 'unpaid']) assert.strictEqual(routes.ALARM_ACTION_GUARDS.send_welcome_packet({ status }), true, status);
  for (const status of ['draft', 'sent']) assert.strictEqual(routes.ALARM_ACTION_GUARDS.send_welcome_packet({ status }), false, status);
  assert.deepStrictEqual(routes.alarmActionsFor({ status: 'draft' }), { assign_account: true, generate_codes: true, send_welcome_packet: false });
  assert.deepStrictEqual(routes.alarmActionsFor(null), { assign_account: false, generate_codes: false, send_welcome_packet: false });
  assert.doesNotThrow(() => routes.assertAlarmCan('send_welcome_packet', { status: 'active' }));
  assert.throws(() => routes.assertAlarmCan('send_welcome_packet', { status: 'draft' }), (e) => e.code === 'invalid_state' && e.status === 409 && /Cannot send welcome packet: this agreement is draft/.test(e.message));
  assert.throws(() => routes.assertAlarmCan('assign_account', { status: 'voided' }), (e) => e.code === 'invalid_state' && /is voided/.test(e.message));
  assert.throws(() => routes.assertAlarmCan('generate_codes', { status: 'active', isCurrent: false }), (e) => e.code === 'invalid_state' && /has been replaced/.test(e.message));
  assert.throws(() => routes.assertAlarmCan('fly', { status: 'active' }), /Unknown alarm action/);
});
t('stripLinkToken drops the magic token fragment and nothing else', () => {
  assert.strictEqual(routes.stripLinkToken('https://app.example/portal/pay?contract=abc#t=eyJhbGciOi.secret.sig'), 'https://app.example/portal/pay?contract=abc');
  assert.strictEqual(routes.stripLinkToken('https://app.example/portal/pay?contract=abc'), 'https://app.example/portal/pay?contract=abc');
  assert.strictEqual(routes.stripLinkToken(''), '');
  assert.strictEqual(routes.stripLinkToken(undefined), '');
});
function fakeRes() {
  const res = { statusCode: 200, headers: {}, body: undefined, ended: null, destroyed: false, headersSent: false };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => {
    res.body = body;
    return res;
  };
  res.setHeader = (k, v) => {
    res.headers[k] = v;
  };
  res.end = (data) => {
    res.ended = data;
  };
  res.destroy = () => {
    res.destroyed = true;
  };
  return res;
}
t('handle(): not_available → 503, contract errors keep their status, unknown errors → 502 without a stack, after headers → destroy', async () => {
  const err = console.error;
  console.error = () => {};
  try {
    const { contractError } = require('../contracts/errors');
    let res = fakeRes();
    await routes.wrapRoute(async () => {
      throw contractError('not_available', 'Pay links are not available yet', { status: 503 });
    })({}, res);
    assert.strictEqual(res.statusCode, 503);
    assert.deepStrictEqual(res.body, { error: 'not_available', message: 'Pay links are not available yet' });
    res = fakeRes();
    await routes.wrapRoute(async () => {
      throw contractError('not_available');
    })({}, res);
    assert.deepStrictEqual(res.body, { error: 'not_available', message: 'not_available' });
    res = fakeRes();
    await routes.wrapRoute(async () => {
      throw contractError('invalid_state', 'nope', { field: 'kind' });
    })({}, res);
    assert.strictEqual(res.statusCode, 409);
    assert.deepStrictEqual(res.body, { error: 'invalid_state', message: 'nope', field: 'kind' });
    res = fakeRes();
    await routes.wrapRoute(async () => {
      throw new TypeError('boom');
    })({}, res);
    assert.strictEqual(res.statusCode, 502);
    assert.deepStrictEqual(res.body, { error: 'upstream_error', message: 'boom' });
    res = fakeRes();
    res.headersSent = true;
    await routes.wrapRoute(async () => {
      throw new Error('late');
    })({}, res);
    assert.strictEqual(res.destroyed, true);
    assert.strictEqual(res.body, undefined);
    res = fakeRes();
    await routes.wrapRoute(async (req, r) => r.json({ ok: true }))({}, res);
    assert.deepStrictEqual(res.body, { ok: true });
  } finally {
    console.error = err;
  }
});
t('sendPdfInline: inline PDF headers, exact length, never cached, nosniff', () => {
  const res = fakeRes();
  routes.sendPdfInline(res, PDF, 'GA-2026-00042-code-sheet.pdf');
  assert.deepStrictEqual(res.headers, {
    'Content-Type': 'application/pdf',
    'Content-Length': PDF.length,
    'Content-Disposition': 'inline; filename="GA-2026-00042-code-sheet.pdf"',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  assert.strictEqual(res.ended, PDF);
});

module.exports = done();
