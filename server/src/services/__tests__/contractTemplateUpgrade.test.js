/**
 * New defaults reaching stored templates (design §6.4, §6.5, §8.1).
 * templates.upgradeDefaults() runs at boot after the seed:
 *  - a stored template still equal to a default this code shipped before
 *    (LEGACY_FINGERPRINTS) was never edited, so today's default replaces it
 *    as a new version by 'system-upgrade', the old text kept in history
 *  - an edited template is only flagged (upgradeAvailable), its text kept
 *  - the agreement is never replaced automatically, edited or not
 *  - a stored template equal to today's default clears a stale banner
 *  - a dismissed banner stays dismissed until the next default ships
 *  - without a database it is skipped
 * Plus the editor's "Use the new default" (useDefault), "Keep my version"
 * (dismissUpgrade) and Settings' publishNewAgreement. A fake DocumentTemplate
 * model stands in for MongoDB: no database, no network.
 */
const assert = require('assert');
const { t, group, done } = require('./contractHarness')(__filename);
const templates = require('../contracts/templates');
const { DEFAULTS, TEMPLATE_KEYS, LEGACY_FINGERPRINTS, EQUIPMENT_TEXT, EQUIPMENT_PRICE_NOTE, templateFingerprint, defaultTemplate } = require('../contracts/templateDefaults');

// ---------------------------------------------------------------------------
// The defaults shipped before this version (design v2), as stored rows held
// them. The first test proves they are the ones LEGACY_FINGERPRINTS lists.
const LEGACY = {
  code_sheet: {
    subject: '',
    title: 'Customer code sheet',
    subtitle: 'Confidential. Keep this page private.',
    headerNote: 'Code sheet for {{homeowner.name}}',
    cover: false,
    body: '# Account\n[[account]]\n\n# Code words for the monitoring centre\n[[codewords]]\n\n# Panel user codes\n[[usercodes]]\n\n# Emergency call list\n[[calllist]]\n\n[[emergencybar]]',
  },
  email_card_expiring: {
    subject: 'Your card on file expires before your next {{brand.companyName}} monitoring payment',
    title: '',
    subtitle: '',
    headerNote: '',
    cover: false,
    body: [
      '<p style="margin:0 0 14px;">{{#if recipient.name}}Dear {{recipient.name}},{{else}}Hello,{{/if}}</p>',
      '<p style="margin:0 0 14px;">The {{#if billing.cardLast4}}card ending in {{billing.cardLast4}}{{else}}card on file{{/if}} for your {{brand.companyName}} alarm monitoring expires {{billing.cardExpiry}}{{#if billing.nextChargeDate}}, before your next payment on <strong>{{billing.nextChargeDate}}</strong>{{/if}}.</p>',
      '<p style="margin:0 0 14px;">Please add your new card so your monitoring isn\'t interrupted.</p>',
      '{{{button links.portal "Update your card"}}}',
    ].join('\n'),
  },
  agreement: {
    subject: '',
    title: '',
    subtitle: '',
    headerNote: '',
    cover: false,
    body: [
      '# {{brand.legalName}} — Alarm Monitoring Agreement',
      '',
      '[[property]]',
      '[[purchasers]]',
      '',
      '## Alarm system',
      `${EQUIPMENT_TEXT} Choose between {{#each packages}}{{label}}{{#if desc}} ({{desc}}){{/if}}{{#unless @last}} or {{/unless}}{{/each}}. Monitoring is billed monthly under this agreement at {{pricing.packagesLine}}, plus {{pricing.taxLabel}}.`,
      '',
      `> ${EQUIPMENT_PRICE_NOTE}`,
      '',
      '[[packages]]',
      '',
      '## Billing terms',
      '1. Monitoring is month-to-month. Your first monthly charge is made when you set up payment after signing, then on the same day each month.',
      '2. Prices are shown before {{pricing.taxRate}} {{pricing.taxLabel}}, which is added to each charge.',
      '3. Your card is kept on file with our payment processor (Stripe). Failed payments are retried automatically.',
      '4. We email a reminder before each charge and a receipt after it, unless you turn these off.',
      '5. Monitoring may be cancelled by written notice to {{brand.legalName}}.',
      '',
      '[[signatures]]',
    ].join('\n'),
  },
};
const FIELDS = ['subject', 'title', 'subtitle', 'headerNote', 'cover', 'body'];
const fieldsOf = (tpl) => Object.fromEntries(FIELDS.map((f) => [f, f === 'cover' ? Boolean(tpl[f]) : tpl[f] || '']));
const CURRENT = (key) => templateFingerprint(defaultTemplate(key));

// A stored row as the seed / an editor leaves it.
function row(key, fields, extra = {}) {
  const def = defaultTemplate(key);
  return {
    key,
    kind: def.kind,
    name: def.name,
    description: def.description,
    ...fieldsOf(fields),
    enabled: true,
    version: 1,
    updatedBy: '',
    updatedAt: new Date('2026-12-01T15:00:00Z'),
    upgradeAvailable: false,
    defaultFingerprint: templateFingerprint(fields),
    history: [],
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Fake DocumentTemplate model: the query shapes templates.js uses, the
// compare-and-set on version, $set / $push with $each + $slice, E11000 on a
// duplicate key. `hooks.beforeUpdate(filter, update)` may throw or change a
// row (a write racing ours).
const clone = (o) => JSON.parse(JSON.stringify(o), (k, v) => (k === 'updatedAt' && v ? new Date(v) : v));
function fakeModel(rows = [], hooks = {}) {
  const store = rows.map(clone);
  const writes = [];
  const chain = (value) => ({ lean: async () => value, select() { return this; }, sort() { return this; } });
  const match = (f) => store.filter((r) => Object.entries(f || {}).every(([k, v]) => r[k] === v));
  const dup = (key) => Object.assign(new Error(`E11000 duplicate key ${key}`), { code: 11000 });
  return {
    store,
    writes,
    byKey: (key) => store.find((r) => r.key === key),
    findOne: (f) => chain(match(f)[0] ? clone(match(f)[0]) : null),
    find: (f) => chain(match(f).map(clone)),
    create: async (doc) => {
      if (store.some((r) => r.key === doc.key)) throw dup(doc.key);
      store.push({ ...clone(doc), updatedAt: new Date('2026-12-17T15:00:00Z') });
      writes.push({ op: 'create', key: doc.key });
      return doc;
    },
    insertMany: async (docs) => {
      for (const d of docs) {
        if (store.some((r) => r.key === d.key)) throw dup(d.key);
        store.push({ ...clone(d), updatedAt: new Date('2026-12-17T15:00:00Z') });
      }
      writes.push({ op: 'insertMany', keys: docs.map((d) => d.key) });
    },
    updateOne: async (f, update) => {
      if (hooks.beforeUpdate) await hooks.beforeUpdate(f, update, store);
      writes.push({ op: 'updateOne', filter: f, update });
      const hit = match(f)[0];
      if (!hit) return { matchedCount: 0, modifiedCount: 0 };
      Object.assign(hit, clone(update.$set || {}));
      for (const [k, v] of Object.entries(update.$push || {})) {
        hit[k] = (hit[k] || []).concat(clone(v.$each || [v]));
        if (v.$slice != null) hit[k] = v.$slice < 0 ? hit[k].slice(v.$slice) : hit[k].slice(0, v.$slice);
      }
      hit.updatedAt = new Date('2026-12-17T15:00:00Z');
      return { matchedCount: 1, modifiedCount: 1 };
    },
  };
}

const savedDeps = { ...templates._deps };
function useStore(rows, hooks) {
  const model = fakeModel(rows, hooks);
  Object.assign(templates._deps, { model: () => model, dbReady: () => true, now: () => new Date('2026-12-17T15:00:00Z') });
  return model;
}
const noDb = () => Object.assign(templates._deps, { dbReady: () => false });

// console.log / console.warn captured: the upgrade reports what it did.
async function captured(fn) {
  const real = { log: console.log, warn: console.warn };
  const lines = [];
  console.log = (...a) => lines.push(a.join(' '));
  console.warn = (...a) => lines.push(a.join(' '));
  let value;
  try {
    value = await fn();
  } finally {
    Object.assign(console, real);
  }
  return { value, out: lines.join('\n') };
}

// ===========================================================================
group('the fingerprints');

t('the fixtures are the defaults this code shipped before; no current default is listed as old (no upgrade loop)', () => {
  for (const [key, fields] of Object.entries(LEGACY)) {
    assert.ok(LEGACY_FINGERPRINTS[key].includes(templateFingerprint(fields)), `${key} fixture is not a shipped default`);
  }
  for (const key of Object.keys(LEGACY_FINGERPRINTS)) {
    assert.ok(TEMPLATE_KEYS.includes(key), `unknown key ${key}`);
    assert.ok(!LEGACY_FINGERPRINTS[key].includes(CURRENT(key)), `today's ${key} default is listed as an old one`);
    assert.ok(LEGACY_FINGERPRINTS[key].every((fp) => /^[0-9a-f]{64}$/.test(fp)));
  }
  // what the fingerprint covers: the editable fields only, line endings and outer blanks ignored
  const base = fieldsOf(DEFAULTS.email_receipt);
  assert.strictEqual(templateFingerprint({ ...base, name: 'Another name', enabled: false, version: 9 }), templateFingerprint(base));
  assert.strictEqual(templateFingerprint({ ...base, body: `  ${base.body.replace(/\n/g, '\r\n')}\n` }), templateFingerprint(base));
  assert.notStrictEqual(templateFingerprint({ ...base, body: `${base.body}.` }), templateFingerprint(base));
  assert.notStrictEqual(templateFingerprint({ ...base, cover: true }), templateFingerprint(base));
});

// ===========================================================================
group('upgradeDefaults (boot)');

t('skipped without a database', async () => {
  noDb();
  assert.deepStrictEqual(await templates.upgradeDefaults(), { skipped: true, reason: 'db_not_connected' });
});

t("an unedited old default is replaced by today's: a new version by 'system-upgrade', the old text in history, no banner", async () => {
  const model = useStore([
    row('code_sheet', LEGACY.code_sheet),
    row('email_card_expiring', LEGACY.email_card_expiring, {
      version: 3,
      updatedBy: 'Office Example',
      history: [1, 2].map((v) => ({ version: v, ...fieldsOf(LEGACY.email_card_expiring), updatedAt: new Date('2026-11-01T12:00:00Z'), updatedBy: '' })),
    }),
  ]);
  const { value, out } = await captured(() => templates.upgradeDefaults());
  assert.deepStrictEqual(value, { upgraded: ['code_sheet', 'email_card_expiring'], flagged: [], cleared: [], unchanged: [], failed: [] });
  assert.match(out, /\[templates\] upgraded 2 template\(s\) to the new defaults: code_sheet, email_card_expiring/);
  for (const [key, oldVersion] of [['code_sheet', 1], ['email_card_expiring', 3]]) {
    const r = model.byKey(key);
    assert.deepStrictEqual(fieldsOf(r), fieldsOf(DEFAULTS[key]), `${key} now holds today's default`);
    assert.strictEqual(r.version, oldVersion + 1);
    assert.strictEqual(r.updatedBy, 'system-upgrade');
    assert.strictEqual(r.upgradeAvailable, false);
    assert.strictEqual(r.defaultFingerprint, CURRENT(key));
    const last = r.history[r.history.length - 1];
    assert.strictEqual(last.version, oldVersion);
    assert.strictEqual(last.body, LEGACY[key].body, 'the old text is kept');
    const tpl = await templates.getTemplate(key);
    assert.strictEqual(tpl.isDefault, true);
    assert.strictEqual(tpl.upgradeAvailable, false);
  }
  assert.strictEqual(model.byKey('email_card_expiring').updatedBy, 'system-upgrade');
  // each write is a compare-and-set on the version read
  assert.deepStrictEqual(model.writes.map((w) => w.filter), [{ key: 'code_sheet', version: 1 }, { key: 'email_card_expiring', version: 3 }]);
  // idempotent: nothing left to do
  const again = await captured(() => templates.upgradeDefaults());
  assert.deepStrictEqual(again.value, { upgraded: [], flagged: [], cleared: [], unchanged: ['code_sheet', 'email_card_expiring'], failed: [] });
  assert.strictEqual(again.out, '', 'a run with nothing to do is silent');
});

t('an edited template is flagged (text, version and author kept); the agreement is flagged even when unedited, never replaced', async () => {
  const custom = { ...fieldsOf(DEFAULTS.email_receipt), body: '<p>Thank you, {{recipient.name}}. Your receipt from {{brand.companyName}}.</p>' };
  const model = useStore([
    row('email_receipt', custom, { version: 4, updatedBy: 'Office Example', defaultFingerprint: 'an-older-default' }),
    row('agreement', LEGACY.agreement, { version: 2 }),
  ]);
  const { value, out } = await captured(() => templates.upgradeDefaults());
  assert.deepStrictEqual(value, { upgraded: [], flagged: ['email_receipt', 'agreement'], cleared: [], unchanged: [], failed: [] });
  assert.match(out, /\[templates\] new defaults available \(edited templates kept\): email_receipt, agreement/);
  const receipt = model.byKey('email_receipt');
  assert.strictEqual(receipt.body, custom.body);
  assert.strictEqual(receipt.version, 4);
  assert.strictEqual(receipt.updatedBy, 'Office Example');
  assert.strictEqual(receipt.upgradeAvailable, true);
  assert.strictEqual(receipt.defaultFingerprint, CURRENT('email_receipt'));
  const agreement = model.byKey('agreement');
  assert.strictEqual(agreement.body, LEGACY.agreement.body, 'the agreement is never replaced automatically (§8.1)');
  assert.strictEqual(agreement.version, 2);
  assert.strictEqual(agreement.upgradeAvailable, true);
  assert.strictEqual((await templates.getTemplate('agreement')).upgradeAvailable, true);
  const list = await templates.listTemplates();
  assert.deepStrictEqual(list.filter((x) => x.upgradeAvailable).map((x) => x.key), ['agreement', 'email_receipt'].sort((a, b) => TEMPLATE_KEYS.indexOf(a) - TEMPLATE_KEYS.indexOf(b)));
  // flagged once per new default: the next boot leaves them alone
  const again = await captured(() => templates.upgradeDefaults());
  assert.deepStrictEqual(again.value, { upgraded: [], flagged: [], cleared: [], unchanged: ['email_receipt', 'agreement'], failed: [] });
});

t('a dismissed banner stays dismissed on the next boot, and comes back when another default ships', async () => {
  const custom = { ...fieldsOf(DEFAULTS.email_receipt), body: '<p>Our own receipt for {{recipient.name}}.</p>' };
  const model = useStore([row('email_receipt', custom, { version: 4, defaultFingerprint: 'an-older-default' })]);
  await captured(() => templates.upgradeDefaults());
  assert.strictEqual(model.byKey('email_receipt').upgradeAvailable, true);
  const kept = await templates.dismissUpgrade('email_receipt', { version: 4 });
  assert.strictEqual(kept.upgradeAvailable, false);
  assert.strictEqual(kept.version, 4, 'keeping my version is not a new version');
  assert.strictEqual(kept.body, custom.body);
  assert.deepStrictEqual((await captured(() => templates.upgradeDefaults())).value.unchanged, ['email_receipt']);
  assert.strictEqual(model.byKey('email_receipt').upgradeAvailable, false);
  // the row was last offered an older default (the code shipped a new one since)
  model.byKey('email_receipt').defaultFingerprint = 'the-default-before-today';
  assert.deepStrictEqual((await captured(() => templates.upgradeDefaults())).value.flagged, ['email_receipt']);
  assert.strictEqual(model.byKey('email_receipt').upgradeAvailable, true);
});

t("a stored template equal to today's default: a stale banner or fingerprint is cleared, otherwise nothing is written", async () => {
  const model = useStore([
    row('email_welcome', DEFAULTS.email_welcome, { upgradeAvailable: true, defaultFingerprint: 'an-older-default', version: 5 }),
    row('email_pay_link', DEFAULTS.email_pay_link),
    row('welcome_packet', DEFAULTS.welcome_packet, { defaultFingerprint: '' }),
  ]);
  const { value } = await captured(() => templates.upgradeDefaults());
  assert.deepStrictEqual(value, { upgraded: [], flagged: [], cleared: ['email_welcome', 'welcome_packet'], unchanged: ['email_pay_link'], failed: [] });
  assert.strictEqual(model.byKey('email_welcome').upgradeAvailable, false);
  assert.strictEqual(model.byKey('email_welcome').defaultFingerprint, CURRENT('email_welcome'));
  assert.strictEqual(model.byKey('email_welcome').version, 5, 'clearing a banner is not a new version');
  assert.strictEqual(model.byKey('welcome_packet').defaultFingerprint, CURRENT('welcome_packet'));
  assert.deepStrictEqual(model.writes.map((w) => w.filter.key), ['email_welcome', 'welcome_packet']);
});

t('a row this code no longer knows is left alone; a failed write is logged and counted while the rest still run; a lost race is never overwritten', async () => {
  const model = useStore(
    [
      { key: 'retired_template', kind: 'email', body: 'old', version: 1 },
      row('code_sheet', LEGACY.code_sheet),
      row('email_card_expiring', LEGACY.email_card_expiring),
      row('email_admin_alert', { ...fieldsOf(DEFAULTS.email_admin_alert), body: '<p>Edited alert</p>' }, { defaultFingerprint: 'old' }),
    ],
    {
      beforeUpdate: (f, update, store) => {
        if (f.key === 'code_sheet') throw new Error('write refused');
        // someone saved email_card_expiring between our read and our write
        if (f.key === 'email_card_expiring') store.find((r) => r.key === 'email_card_expiring').version = 2;
      },
    }
  );
  const { value, out } = await captured(() => templates.upgradeDefaults());
  assert.deepStrictEqual(value, { upgraded: [], flagged: ['email_admin_alert'], cleared: [], unchanged: ['email_card_expiring'], failed: ['code_sheet'] });
  assert.match(out, /\[templates\] default upgrade of code_sheet failed: write refused/);
  assert.strictEqual(model.byKey('email_card_expiring').body, LEGACY.email_card_expiring.body, 'the racing edit wins');
  assert.strictEqual(model.byKey('retired_template').body, 'old');
  assert.ok(!model.writes.some((w) => w.filter && w.filter.key === 'retired_template'));
});

t('seed then upgrade: the seeded rows carry today\'s fingerprint, so the upgrade has nothing to do', async () => {
  const model = useStore([row('email_receipt', DEFAULTS.email_receipt)]);
  const seeded = await captured(() => templates.seedDocumentTemplates());
  assert.strictEqual(seeded.value.inserted, TEMPLATE_KEYS.length - 1);
  assert.ok(model.store.every((r) => r.defaultFingerprint === CURRENT(r.key) && r.version === 1 && !r.upgradeAvailable));
  const { value } = await captured(() => templates.upgradeDefaults());
  assert.deepStrictEqual(value.unchanged.slice().sort(), TEMPLATE_KEYS.slice().sort());
  assert.deepStrictEqual([value.upgraded, value.flagged, value.cleared, value.failed], [[], [], [], []]);
});

// ===========================================================================
group('the emails-and-documents fixes reach stored copies');

// The v3 defaults just before these fixes, rebuilt from today's by undoing
// each change (R6-03, R6-08, R6-09, R6-11, R4-09). The fingerprint check
// proves each one is exactly what that code seeded.
function undo(key, pairs) {
  const f = fieldsOf(DEFAULTS[key]);
  for (const [now, before] of pairs) {
    assert.ok(f.body.includes(now), `${key}: "${now.slice(0, 60)}" not in today's default`);
    f.body = f.body.split(now).join(before);
  }
  return f;
}
const CARD_BUTTON = ['{{{button links.portalBilling "Update your card"}}}', '{{{button links.portal "Update your card"}}}'];
// The "call us" line for clients who see no Update card button (W7): a
// sentence in the upcoming reminder, its own line under the button in the
// other two. Taking it out gives the text shipped before it.
const CALL_US_KEYS = ['email_upcoming_payment', 'email_payment_failed', 'email_card_expiring'];
function callUsPair(key) {
  const re = key === 'email_upcoming_payment' ? / If you do not see Update card, call us at <span[^>]*>\{\{brand\.phone\}\}<\/span>\./ : /\n<p [^>]*>If you do not see Update card on the Billing page, call us at <span[^>]*>\{\{brand\.phone\}\}<\/span>\.<\/p>/;
  const m = DEFAULTS[key].body.match(re);
  assert.ok(m, `${key}: the call-us line`);
  return [m[0], ''];
}
const BEFORE_CALL_US = Object.fromEntries(CALL_US_KEYS.map((key) => [key, undo(key, [callUsPair(key)])]));
// "Disarm phrase" for homeowners, the operator's "passcode" named once in
// the packet, and the keypad PINs where we hold them (V-08, V-09). Undoing
// these gives the v3 texts from just before.
const DISARM_PAIRS = {
  welcome_packet: [
    ['and choose your disarm phrase and duress word{{#if client.pinsRequired}}, the keypad PINs and a duress PIN{{/if}}.', 'and choose your passcode (disarm phrase) and duress word.'],
    ['give your disarm phrase and the operator cancels it. The operator may call it your passcode.', 'give your passcode and the operator cancels it.'],
    ['If no one answers or the disarm phrase is wrong,', 'If no one answers or the passcode is wrong,'],
    ["answer the monitoring centre's call with your disarm phrase.", "answer the monitoring centre's call with your passcode."],
  ],
  email_pay_link: [['You set up your emergency contacts, disarm phrase and duress word', 'You set up your emergency contacts, passcode and duress word']],
  email_welcome_packet: [['Your disarm phrase, duress word and emergency contacts', 'Your passcode, duress word and emergency contacts']],
  email_payment_nudge: [['choose your disarm phrase and duress word in your homeowner account.', 'choose your passcode and duress word in your homeowner account.']],
  email_setup_reminder: [
    ['choose your codes in your homeowner account.', 'choose your passcode and duress word in your homeowner account.'],
    ['A disarm phrase that you give', 'A passcode (disarm phrase) that you give'],
    ['{{#if client.pinsRequired}}<li style="margin:0 0 6px;">A 4-digit keypad PIN for each person who uses the alarm, and a duress PIN</li>{{/if}}', ''],
  ],
  email_request_received: [['Never send your disarm phrase or codes', 'Never send your passcode or codes']],
};
const BEFORE_DISARM = Object.fromEntries(Object.entries(DISARM_PAIRS).map(([key, pairs]) => [key, undo(key, pairs)]));
const BEFORE_FIXES = {
  email_upcoming_payment: undo('email_upcoming_payment', [
    callUsPair('email_upcoming_payment'),
    ['<a href="{{links.portalBilling}}">log in to your account</a> and choose Update card on the Billing page.', '<a href="{{links.portal}}">log in to your account</a> and choose Manage card.'],
    ['To stop these reminders, turn off Payment reminders on the <a href="{{links.portalBilling}}">Billing page</a> of your homeowner account.', 'You can turn these reminders off in your <a href="{{links.portal}}">account preferences</a>.'],
  ]),
  email_payment_nudge: undo('email_payment_nudge', [...DISARM_PAIRS.email_payment_nudge, ["hasn't been set up yet.</p>", "hasn't been set up yet, so monitoring has not started.</p>"]]),
  email_payment_failed: undo('email_payment_failed', [callUsPair('email_payment_failed'), CARD_BUTTON]),
  email_card_expiring: undo('email_card_expiring', [callUsPair('email_card_expiring'), CARD_BUTTON]),
  email_pay_link: undo('email_pay_link', [
    ...DISARM_PAIRS.email_pay_link,
    [
      '{{#if monitoring.started}}You get a receipt by email for each payment.{{else}}We connect your system to {{brand.monitoringCentreName}}, test it and email you when monitoring starts. You get a receipt by email for each payment.{{/if}}',
      'Monitoring by {{brand.monitoringCentreName}} is activated and you receive a receipt by email.',
    ],
  ]),
  email_welcome_packet: undo('email_welcome_packet', [...DISARM_PAIRS.email_welcome_packet, ['Welcome to {{sentence brand.companyName}} Your', 'Welcome to {{brand.companyName}}. Your']]),
  welcome_packet: undo('welcome_packet', [
    ...DISARM_PAIRS.welcome_packet,
    [
      'Thank you for choosing {{sentence brand.companyName}} {{#if monitoring.started}}Your alarm system has been monitored 24 hours a day by {{brand.monitoringCentreName}} since {{monitoring.startedAt}}.{{else}}Once your system is connected and tested, it is monitored 24 hours a day by {{sentence brand.monitoringCentreName}} We email you when monitoring starts.{{/if}}',
      '{{#if client.isCustom}}Thank you for choosing {{brand.companyName}}. Once your system is connected and tested, it is monitored 24 hours a day by {{brand.monitoringCentreName}}.{{else}}Thank you for choosing {{brand.companyName}}. Your alarm system is monitored 24 hours a day by {{brand.monitoringCentreName}}.{{/if}}',
    ],
    ['{{#if client.pinsRequired}}use your duress PIN, or {{/if}}give your duress word', 'use your duress PIN, or give your duress word'],
  ]),
  code_sheet: undo('code_sheet', [
    ['{{#if codes.pinsRequired}}\n## [icon:lock] Keypad codes\n[[usercodes]]\n{{/if}}', '## [icon:lock] Keypad codes\n[[usercodes]]'],
    [
      '{{#if codes.pinsRequired}}\n- Say your duress word, or disarm with the duress PIN, only if someone is forcing you. Help is sent quietly.\n{{else}}\n- Say your duress word only if someone is forcing you. Help is sent quietly.\n{{/if}}',
      '- Say your duress word, or disarm with the duress PIN, only if someone is forcing you. Help is sent quietly.',
    ],
  ]),
  agreement: undo('agreement', [
    ['Website: {{sentence brand.website}}{{#if brand.officeHours}} Office hours: {{sentence brand.officeHours}}{{/if}}', 'Website: {{brand.website}}.{{#if brand.officeHours}} Office hours: {{brand.officeHours}}.{{/if}}'],
    [
      '{{/if}}.{{#if brand.monitoringCentreCertification}} The monitoring centre is {{sentence brand.monitoringCentreCertification}} This listing is a private certification: it is not a government or police approval, and it does not guarantee that police or fire services will respond.{{/if}}',
      '{{/if}}. A monitoring centre certification is a private certification: it is not a government or police approval, and it does not guarantee that police or fire services will respond.',
    ],
  ]),
};

t('the v3 texts before the fixes are listed as shipped defaults (so they upgrade); the new withdrawn email has no history', () => {
  for (const [key, fields] of Object.entries(BEFORE_FIXES)) {
    const fp = templateFingerprint(fields);
    assert.notStrictEqual(fp, CURRENT(key), `${key} changed`);
    assert.ok(LEGACY_FINGERPRINTS[key].includes(fp), `${key}: the text before the fixes is not listed`);
  }
  assert.strictEqual(LEGACY_FINGERPRINTS.email_agreement_withdrawn, undefined);
  // The older defaults are still listed: a copy seeded before v3 upgrades straight to today's.
  for (const [key, fields] of Object.entries(LEGACY)) assert.ok(LEGACY_FINGERPRINTS[key].includes(templateFingerprint(fields)), key);
});

t('W7: the payment emails tell a client who sees no Update card to call; the texts before that line are listed, so unedited copies upgrade', async () => {
  for (const key of CALL_US_KEYS) {
    assert.ok(DEFAULTS[key].body.includes('call us at <span style="white-space:nowrap;">{{brand.phone}}</span>.'), key);
    const fp = templateFingerprint(BEFORE_CALL_US[key]);
    assert.notStrictEqual(fp, CURRENT(key), `${key} changed`);
    assert.ok(LEGACY_FINGERPRINTS[key].includes(fp), `${key}: the text before the line is not listed`);
  }
  const model = useStore(CALL_US_KEYS.map((key) => row(key, BEFORE_CALL_US[key], { version: 3 })));
  const { value } = await captured(() => templates.upgradeDefaults());
  assert.deepStrictEqual(value.upgraded.slice().sort(), CALL_US_KEYS.slice().sort());
  assert.deepStrictEqual([value.flagged, value.failed], [[], []]);
  for (const key of CALL_US_KEYS) assert.deepStrictEqual(fieldsOf(model.byKey(key)), fieldsOf(DEFAULTS[key]), `${key} holds today's default`);
});

t('V-08, V-09: homeowners read "disarm phrase" (the packet names the operator\'s "passcode" once); the texts just before are listed, so unedited copies upgrade', async () => {
  for (const [key, fields] of Object.entries(BEFORE_DISARM)) {
    const fp = templateFingerprint(fields);
    assert.notStrictEqual(fp, CURRENT(key), `${key} changed`);
    assert.ok(LEGACY_FINGERPRINTS[key].includes(fp), `${key}: the text before is not listed`);
  }
  // Outside the agreement (changed only by Publish new agreement), only the
  // packet says "passcode", once, as the operator's word. Placeholders such
  // as {{codes.passcode}} are not words.
  for (const key of TEMPLATE_KEYS.filter((k) => k !== 'agreement')) {
    const words = FIELDS.filter((f) => f !== 'cover')
      .map((f) => DEFAULTS[key][f] || '')
      .join('\n')
      .replace(/\{\{[^}]*\}\}/g, '');
    const n = (words.match(/passcode/gi) || []).length;
    assert.strictEqual(n, key === 'welcome_packet' ? 1 : 0, `${key} says "passcode" ${n} time(s)`);
  }
  assert.match(DEFAULTS.welcome_packet.body, /The operator may call it your passcode\./);
  const model = useStore(Object.entries(BEFORE_DISARM).map(([key, fields]) => row(key, fields, { version: 2 })));
  const { value } = await captured(() => templates.upgradeDefaults());
  assert.deepStrictEqual(value.upgraded.slice().sort(), Object.keys(BEFORE_DISARM).sort());
  assert.deepStrictEqual([value.flagged, value.failed], [[], []]);
  for (const key of Object.keys(BEFORE_DISARM)) {
    assert.deepStrictEqual(fieldsOf(model.byKey(key)), fieldsOf(DEFAULTS[key]), `${key} holds today's default`);
    assert.strictEqual(model.byKey(key).updatedBy, 'system-upgrade');
  }
});

t('upgradeDefaults: unedited copies of those texts become today\'s defaults; the agreement is only flagged, so the owner publishes the fixed one', async () => {
  const rows = Object.entries(BEFORE_FIXES).map(([key, fields]) => row(key, fields, { version: 2 }));
  const model = useStore(rows);
  const { value } = await captured(() => templates.upgradeDefaults());
  const others = Object.keys(BEFORE_FIXES).filter((k) => k !== 'agreement');
  assert.deepStrictEqual(value.upgraded.slice().sort(), others.slice().sort());
  assert.deepStrictEqual(value.flagged, ['agreement']);
  assert.deepStrictEqual(value.failed, []);
  for (const key of others) {
    const r = model.byKey(key);
    assert.deepStrictEqual(fieldsOf(r), fieldsOf(DEFAULTS[key]), `${key} holds today's default`);
    assert.strictEqual(r.version, 3);
    assert.strictEqual(r.updatedBy, 'system-upgrade');
  }
  const agreement = model.byKey('agreement');
  assert.strictEqual(agreement.body, BEFORE_FIXES.agreement.body, 'never replaced automatically');
  assert.strictEqual(agreement.upgradeAvailable, true, 'the banner offers the fixed default');
  // Publishing it (Settings) brings the fixed wording in.
  await templates.publishNewAgreement({ by: 'Owner Example' });
  const published = model.byKey('agreement');
  assert.ok(published.body.includes('{{#if brand.monitoringCentreCertification}}') && published.body.includes('Office hours: {{sentence brand.officeHours}}'));
});

// ===========================================================================
group('the editor: Use the new default / Keep my version (§6.5)');

t('useDefault: the edited text goes to history and the default becomes the next version; a stale version is refused; unknown keys and no database are errors', async () => {
  const custom = { ...fieldsOf(DEFAULTS.email_receipt), subject: 'Your receipt', body: '<p>Edited</p>' };
  const model = useStore([row('email_receipt', custom, { version: 4, updatedBy: 'Office Example', upgradeAvailable: true, defaultFingerprint: CURRENT('email_receipt') })]);
  await assert.rejects(templates.useDefault('email_receipt', { user: 'Admin Example', version: 3 }), (e) => e.code === 'invalid_state' && /version 3/.test(e.message));
  assert.strictEqual(model.byKey('email_receipt').body, '<p>Edited</p>', 'nothing written on a stale version');
  const tpl = await templates.useDefault('email_receipt', { user: 'Admin Example', version: 4 });
  assert.strictEqual(tpl.isDefault, true);
  assert.strictEqual(tpl.version, 5);
  assert.strictEqual(tpl.upgradeAvailable, false);
  assert.strictEqual(tpl.updatedBy, 'Admin Example');
  assert.deepStrictEqual(fieldsOf(tpl), fieldsOf(DEFAULTS.email_receipt));
  assert.deepStrictEqual(
    tpl.history.map((h) => [h.version, h.subject, h.body, h.updatedBy]),
    [[4, 'Your receipt', '<p>Edited</p>', 'Office Example']]
  );
  assert.strictEqual(model.byKey('email_receipt').defaultFingerprint, CURRENT('email_receipt'));
  await assert.rejects(templates.useDefault('no_such_template'), (e) => e.code === 'not_found');
  // nothing stored: the default as it is
  const fresh = await templates.useDefault('email_canceled');
  assert.strictEqual(fresh.isDefault, true);
  assert.strictEqual(fresh.stored, false);
  noDb();
  await assert.rejects(templates.useDefault('email_receipt'), (e) => e.code === 'not_configured');
});

t('dismissUpgrade: the banner goes, the text and version stay; a stale version is refused; no row answers the default', async () => {
  const custom = { ...fieldsOf(DEFAULTS.email_card_expiring), body: '<p>Card note</p>' };
  const model = useStore([row('email_card_expiring', custom, { version: 2, upgradeAvailable: true, defaultFingerprint: 'old' })]);
  await assert.rejects(templates.dismissUpgrade('email_card_expiring', { version: 1 }), (e) => e.code === 'invalid_state');
  const tpl = await templates.dismissUpgrade('email_card_expiring', { version: '2' });
  assert.strictEqual(tpl.upgradeAvailable, false);
  assert.strictEqual(tpl.version, 2);
  assert.strictEqual(tpl.body, '<p>Card note</p>');
  assert.strictEqual(model.byKey('email_card_expiring').defaultFingerprint, CURRENT('email_card_expiring'));
  assert.strictEqual(model.byKey('email_card_expiring').history.length, 0, 'no history entry: nothing changed');
  await assert.rejects(templates.dismissUpgrade('email_card_expiring', { version: 'x' }), (e) => e.code === 'validation_failed');
  const none = await templates.dismissUpgrade('email_canceled');
  assert.strictEqual(none.isDefault, true);
  await assert.rejects(templates.dismissUpgrade('nope'), (e) => e.code === 'not_found');
});

// ===========================================================================
group('publishNewAgreement (Settings → Agreement & legal → Publish, §8.1)');

t('replaces the stored agreement with the default as a new version by the publisher; the old text stays in history; publishing again only clears the banner', async () => {
  const model = useStore([row('agreement', LEGACY.agreement, { version: 2, updatedBy: 'system', upgradeAvailable: true, defaultFingerprint: CURRENT('agreement') })]);
  const tpl = await templates.publishNewAgreement({ by: 'Admin Example' });
  assert.strictEqual(tpl.key, 'agreement');
  assert.strictEqual(tpl.isDefault, true);
  assert.strictEqual(tpl.version, 3);
  assert.strictEqual(tpl.updatedBy, 'Admin Example');
  assert.strictEqual(tpl.upgradeAvailable, false);
  assert.strictEqual(tpl.body, DEFAULTS.agreement.body);
  assert.deepStrictEqual(tpl.history.map((h) => [h.version, h.updatedBy]), [[2, 'system']]);
  assert.strictEqual(tpl.history[0].body, LEGACY.agreement.body);
  const again = await templates.publishNewAgreement({ by: 'Someone Else' });
  assert.strictEqual(again.version, 3, 'already the default: no new version');
  assert.strictEqual(again.updatedBy, 'Admin Example');
  assert.strictEqual(again.history.length, 1);
  // a disabled default agreement is switched back on as a new version
  model.byKey('agreement').enabled = false;
  const enabled = await templates.publishNewAgreement({ by: 'Admin Example' });
  assert.strictEqual(enabled.enabled, true);
  assert.strictEqual(enabled.version, 4);
});

t('creates the agreement row when none is stored; a racing change or a missing database is refused', async () => {
  const model = useStore([]);
  const tpl = await templates.publishNewAgreement({ by: 'Admin Example' });
  assert.strictEqual(tpl.version, 1);
  assert.strictEqual(tpl.updatedBy, 'Admin Example');
  assert.strictEqual(model.byKey('agreement').defaultFingerprint, CURRENT('agreement'));
  assert.deepStrictEqual(model.writes.map((w) => w.op), ['create']);
  useStore([row('agreement', LEGACY.agreement, { version: 2 })], {
    beforeUpdate: (f, update, store) => {
      store.find((r) => r.key === 'agreement').version = 3;
    },
  });
  await assert.rejects(templates.publishNewAgreement({ by: 'Admin Example' }), (e) => e.code === 'invalid_state');
  noDb();
  await assert.rejects(templates.publishNewAgreement({ by: 'Admin Example' }), (e) => e.code === 'not_configured');
});

t('restore the template store seams', () => {
  Object.assign(templates._deps, savedDeps);
  assert.strictEqual(templates._deps.dbReady, savedDeps.dbReady);
});

module.exports = done();
