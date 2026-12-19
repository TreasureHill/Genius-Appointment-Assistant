/**
 * Monitoring setup rules (docs/clients-portal-design.md §4.2): emergency
 * contacts, code words, PINs, notes and the display helpers in
 * services/contracts/setupRules.js, and the client mirror
 * client/src/lib/setupRules.js (loaded with a dynamic import, it is an ES
 * module) giving the same answers for a shared case table. No DB or network.
 * Fictional people and numbers only.
 */
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { t, group, done } = require('./contractHarness')(__filename);
const rules = require('../contracts/setupRules');
const codes = require('../contracts/codes');

const M = rules.MESSAGES;
const CLIENT_FILE = path.join(__dirname, '..', '..', '..', '..', 'client', 'src', 'lib', 'setupRules.js');

const JANE = { name: 'Jane Example', email: 'jane@example.com', phone: '416-555-0100' };
const SAM = { name: 'Sam Sample', relationship: 'Neighbour', phone: '905-555-0199', email: 'sam@example.com', hasKeys: true };
const GOOD_CODES = {
  passcode: 'Blue Kettle',
  duressPhrase: 'Paper Lantern',
  duressPin: '2580',
  pins: [
    { name: 'Jane Example', type: 'main', pin: '3691' },
    { name: 'Casey Example', type: 'user', pin: '1357' },
  ],
};

group('constants');
t('limits from the design: 1..8 contacts, 6 PIN users, 30 retention days, 500-character notes', () => {
  assert.strictEqual(rules.MAX_CONTACTS, 8);
  assert.strictEqual(rules.MIN_CONTACTS, 1);
  assert.strictEqual(rules.MAX_PIN_USERS, 6);
  assert.strictEqual(rules.SECRET_RETENTION_DAYS, 30);
  assert.strictEqual(rules.NOTES_MAX, 500);
  assert.strictEqual(rules.LIMITS.retentionDays, 30);
  assert.strictEqual(rules.LIMITS.phraseMin, 3);
  assert.strictEqual(rules.LIMITS.phraseMax, 40);
  assert.strictEqual(rules.LIMITS.nameMax, 80);
  assert.strictEqual(rules.LIMITS.relationshipMax, 40);
  assert.ok(Object.isFrozen(rules.LIMITS) && Object.isFrozen(rules.MESSAGES));
});

group('validateContacts');
t('a valid list is cleaned: spaces folded, email lower case, hasKeys only when exactly true', () => {
  const r = rules.validateContacts([
    { name: '  Sam   Sample ', relationship: ' Neighbour ', phone: ' 905-555-0199 ', email: ' Sam@Example.COM ', hasKeys: true },
    { name: 'Robin Example', phone: '+1 (416) 555-0123', hasKeys: 'yes' },
  ]);
  assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
  assert.deepStrictEqual(r.errors, {});
  assert.deepStrictEqual(r.value, [
    { name: 'Sam Sample', relationship: 'Neighbour', phone: '905-555-0199', email: 'sam@example.com', hasKeys: true },
    { name: 'Robin Example', relationship: '', phone: '+1 (416) 555-0123', email: '', hasKeys: false },
  ]);
});
t('phones: 10 to 15 digits, +1 and an extension allowed, letters refused', () => {
  const phoneError = (phone) => rules.validateContacts([{ name: 'Sam Sample', phone }]).errors['contacts.0.phone'];
  for (const ok of ['4165550100', '416-555-0100', '+1 416 555 0100', '(416) 555-0100', '416.555.0100', '416-555-0100 ext. 12', '416-555-0100 x12', '+44 20 7946 0958']) {
    assert.strictEqual(phoneError(ok), undefined, ok);
  }
  assert.strictEqual(phoneError(''), M.phone);
  assert.strictEqual(phoneError('555-0100'), M.phoneShort);
  assert.strictEqual(phoneError('555-0100 ext. 123'), M.phoneShort, 'the extension does not count');
  assert.strictEqual(phoneError('1234567890123456'), M.phoneLong);
  assert.strictEqual(phoneError('416-555-CALL'), M.phoneChars);
  assert.strictEqual(phoneError(`416-555-0100${' '.repeat(10)}0${'1'.repeat(30)}`), M.phoneChars, 'longer than 40 characters');
  assert.strictEqual(M.phoneShort, 'Enter a 10-digit phone number');
});
t('every field rule, keyed contacts.<i>.<field>', () => {
  const r = rules.validateContacts([
    { name: '', phone: '416-555-0100' },
    { name: 'x'.repeat(81), relationship: 'y'.repeat(41), phone: '416-555-0100', email: 'not-an-email' },
    'not an object',
  ]);
  assert.strictEqual(r.ok, false);
  assert.deepStrictEqual(r.errors, {
    'contacts.0.name': M.name,
    'contacts.1.name': M.nameLong,
    'contacts.1.relationship': M.relationshipLong,
    'contacts.1.email': M.email,
    'contacts.2.name': M.name,
    'contacts.2.phone': M.phone,
  });
  assert.strictEqual(r.value.length, 3);
});
t('list size: at least one (or `min`), at most 8; not a list', () => {
  assert.deepStrictEqual(rules.validateContacts([]).errors, { contacts: M.contactsMin });
  assert.deepStrictEqual(rules.validateContacts([], { min: 0 }), { value: [], errors: {}, ok: true });
  const nine = Array.from({ length: 9 }, (_, i) => ({ name: `Contact ${i}`, phone: '416-555-0100' }));
  const r = rules.validateContacts(nine);
  assert.strictEqual(r.errors.contacts, M.contactsMax);
  assert.strictEqual(r.value.length, 8, 'only the first 8 are kept');
  assert.deepStrictEqual(rules.validateContacts('Sam').errors, { contacts: M.contactsList });
  assert.deepStrictEqual(rules.validateContacts(null).errors, { contacts: M.contactsList });
});
t('consent: required only when asked for, and only `true` counts', () => {
  assert.strictEqual(rules.validateContacts([SAM]).ok, true);
  assert.deepStrictEqual(rules.validateContacts([SAM], { requireConsent: true }).errors, { consent: M.consent });
  assert.deepStrictEqual(rules.validateContacts([SAM], { requireConsent: true, consent: 'true' }).errors, { consent: M.consent });
  assert.strictEqual(rules.validateContacts([SAM], { requireConsent: true, consent: true }).ok, true);
});

group('validateCodes');
t('valid codes: cleaned values, purchaserIndex kept when given', () => {
  const r = rules.validateCodes(
    { ...GOOD_CODES, passcode: '  Blue   Kettle ', pins: [{ ...GOOD_CODES.pins[0], purchaserIndex: 0 }, GOOD_CODES.pins[1]] },
    { purchasers: [JANE], contacts: [SAM], property: { address: '14 Example Crescent' } }
  );
  assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
  assert.deepStrictEqual(r.value, {
    passcode: 'Blue Kettle',
    duressPhrase: 'Paper Lantern',
    duressPin: '2580',
    pins: [
      { name: 'Jane Example', type: 'main', pin: '3691', purchaserIndex: 0 },
      { name: 'Casey Example', type: 'user', pin: '1357', purchaserIndex: null },
    ],
  });
});
t('code words: 3..40 letters, digits, spaces, apostrophes, hyphens; accents allowed; typographic apostrophes made plain', () => {
  const words = (passcode, duressPhrase = 'Paper Lantern') => rules.validateCodes({ ...GOOD_CODES, passcode, duressPhrase });
  for (const ok of ['Owl', 'Blue Kettle', 'Crème Brûlée', "Night's Watch", 'Forty-Two', 'Route 66', 'x'.repeat(40)]) {
    assert.strictEqual(words(ok).errors.passcode, undefined, ok);
  }
  assert.strictEqual(words('Night\u2019s Watch').value.passcode, "Night's Watch");
  assert.strictEqual(words('').errors.passcode, M.phraseRequired);
  assert.strictEqual(words('   ').errors.passcode, M.phraseRequired);
  assert.strictEqual(words('ox').errors.passcode, M.phrase);
  assert.strictEqual(words('x'.repeat(41)).errors.passcode, M.phrase);
  assert.strictEqual(words('Blue Kettle!').errors.passcode, M.phrase);
  assert.strictEqual(words('blue_kettle').errors.passcode, M.phrase);
  assert.strictEqual(words("'--'").errors.passcode, M.phrase, 'needs a letter or digit');
});
t('the duress word differs from the disarm phrase, ignoring case, spaces, hyphens, apostrophes and accents', () => {
  for (const same of ['blue kettle', 'BLUEKETTLE', 'Blue-Kettle', "Blue' Kettle", 'Blüe Kettle']) {
    assert.strictEqual(rules.validateCodes({ ...GOOD_CODES, duressPhrase: same }).errors.duressPhrase, M.phraseSame, same);
  }
});
t('a code word is not the name (or one word of the name) of a person on the agreement', () => {
  const opts = { purchasers: [JANE, { name: 'Casey De La Cruz' }] };
  for (const bad of ['Jane', 'jane example', 'Example', 'JANE-EXAMPLE', 'Cruz', 'Casey De La Cruz']) {
    assert.strictEqual(rules.validateCodes({ ...GOOD_CODES, passcode: bad }, opts).errors.passcode, M.phraseName, bad);
  }
  assert.strictEqual(rules.validateCodes({ ...GOOD_CODES, passcode: 'Jane Kettle' }, opts).errors.passcode, undefined, 'a name inside a longer phrase is fine');
  assert.strictEqual(rules.validateCodes({ ...GOOD_CODES, passcode: 'De La' }, opts).errors.passcode, undefined, 'two-letter name parts are not names on their own');
});
t('PINs: 4 digits, not weak, not a phone or street number, all different (the duress PIN too), checked in that order', () => {
  const opts = { purchasers: [JANE], contacts: [SAM], property: { address: '2468 Example Road' } };
  const pinError = (pin) => rules.validateCodes({ ...GOOD_CODES, pins: [{ name: 'Jane Example', pin }] }, opts).errors['pins.0.pin'];
  assert.strictEqual(pinError(''), M.pinRequired);
  assert.strictEqual(pinError('123'), M.pinDigits);
  assert.strictEqual(pinError('12345'), M.pinDigits);
  assert.strictEqual(pinError('12a4'), M.pinDigits);
  for (const weak of ['1111', '1112', '1234', '4321', '7890', '0987', '9012']) assert.strictEqual(pinError(weak), M.pinWeak, weak);
  assert.strictEqual(pinError('0100'), M.pinExcluded, 'last 4 of the purchaser phone');
  assert.strictEqual(pinError('0199'), M.pinExcluded, 'last 4 of a contact phone');
  assert.strictEqual(pinError('2468'), M.pinExcluded, 'the street number');
  const sameAsDuress = rules.validateCodes({ ...GOOD_CODES, pins: [{ name: 'Jane Example', pin: '2580' }] }, opts);
  assert.deepStrictEqual(sameAsDuress.errors, { duressPin: M.pinTaken }, 'the duress PIN is checked last, so it carries the clash');
  const dup = rules.validateCodes(
    { ...GOOD_CODES, duressPin: '3691', pins: [{ name: 'A', pin: '1357' }, { name: 'B', pin: '1357' }, { name: 'C', pin: '3691' }] },
    opts
  );
  assert.deepStrictEqual(dup.errors, { 'pins.1.pin': M.pinTaken, duressPin: M.pinTaken });
  assert.strictEqual(rules.validateCodes({ ...GOOD_CODES, duressPin: '' }).errors.duressPin, M.pinRequired);
});
t('the exclusion set also takes an explicit `exclude`', () => {
  const r = rules.validateCodes(GOOD_CODES, { exclude: new Set(['3691', 'junk']) });
  assert.deepStrictEqual(r.errors, { 'pins.0.pin': M.pinExcluded });
});
t('PIN users: 1..6, one main (the first when none is marked), each with a name', () => {
  assert.strictEqual(rules.validateCodes({ ...GOOD_CODES, pins: [] }).errors.pins, M.pinsMin);
  assert.strictEqual(rules.validateCodes({ ...GOOD_CODES, pins: undefined }).errors.pins, M.pinsMin);
  assert.strictEqual(rules.validateCodes({ ...GOOD_CODES, pins: 'Jane 3691' }).errors.pins, M.pinsList);
  const seven = ['1357', '1470', '1593', '2604', '2715', '2826', '2937'].map((pin, i) => ({ name: `User ${i}`, pin }));
  const r7 = rules.validateCodes({ ...GOOD_CODES, pins: seven });
  assert.strictEqual(r7.errors.pins, M.pinsMax);
  assert.strictEqual(r7.value.pins.length, 6);
  const none = rules.validateCodes({ ...GOOD_CODES, pins: [{ name: 'A', pin: '1357' }, { name: 'B', pin: '3691', type: 'admin' }] });
  assert.strictEqual(none.ok, true, JSON.stringify(none.errors));
  assert.deepStrictEqual(none.value.pins.map((p) => p.type), ['main', 'user']);
  const two = rules.validateCodes({ ...GOOD_CODES, pins: [{ name: 'A', pin: '1357', type: 'main' }, { name: 'B', pin: '3691', type: 'main' }] });
  assert.strictEqual(two.errors.pins, M.pinsMain);
  const unnamed = rules.validateCodes({ ...GOOD_CODES, pins: [{ name: ' ', pin: '1357' }, { name: 'z'.repeat(81), pin: '3691' }] });
  assert.deepStrictEqual(unnamed.errors, { 'pins.0.name': M.pinName, 'pins.1.name': M.nameLong });
});
t('pinsRequired false (monitoring-only custom client): code words only, PINs refused when sent', () => {
  const wordsOnly = rules.validateCodes({ passcode: 'Blue Kettle', duressPhrase: 'Paper Lantern' }, { pinsRequired: false });
  assert.deepStrictEqual(wordsOnly, { value: { passcode: 'Blue Kettle', duressPhrase: 'Paper Lantern', duressPin: '', pins: [] }, errors: {}, ok: true });
  assert.strictEqual(rules.validateCodes({ passcode: 'Blue Kettle', duressPhrase: 'Paper Lantern', pins: [] }, { pinsRequired: false }).ok, true);
  assert.strictEqual(rules.validateCodes({ passcode: 'Blue Kettle', duressPhrase: 'Paper Lantern', pins: [{ name: '', pin: '' }] }, { pinsRequired: false }).ok, true, 'an empty row is no PIN');
  const sent = rules.validateCodes(GOOD_CODES, { pinsRequired: false });
  assert.deepStrictEqual(sent.errors, { pins: M.pinsNotUsed, duressPin: M.pinsNotUsed });
  assert.deepStrictEqual([sent.value.pins, sent.value.duressPin], [[], '']);
});
t('nothing throws on junk input', () => {
  for (const junk of [null, undefined, 'x', 42, [], { pins: [null, 7] }]) {
    const r = rules.validateCodes(junk);
    assert.strictEqual(r.ok, false);
    assert.ok(r.errors.passcode && r.errors.duressPhrase);
  }
});

group('helpers');
t('phoneDigits / phoneLast4 drop the extension', () => {
  assert.strictEqual(rules.phoneDigits('+1 (416) 555-0100 ext. 12'), '14165550100');
  assert.strictEqual(rules.phoneLast4('416-555-0100 #77'), '0100');
  assert.strictEqual(rules.phoneLast4('555'), '');
  assert.strictEqual(rules.phoneLast4(null), '');
});
t('addressNumbers: standalone 4-digit numbers only', () => {
  assert.deepStrictEqual(rules.addressNumbers('2468 Example Road'), ['2468']);
  assert.deepStrictEqual(rules.addressNumbers('1234-5678 Example Rd'), ['1234', '5678']);
  assert.deepStrictEqual(rules.addressNumbers('Unit 5, 2468 Example Rd, 2468'), ['2468']);
  assert.deepStrictEqual(rules.addressNumbers('12345 Example Rd'), []);
  assert.deepStrictEqual(rules.addressNumbers('14 Example Street, Toronto, ON A1B 2C3'), []);
  assert.deepStrictEqual(rules.addressNumbers(undefined), []);
});
t('excludeSetFor(contract): purchaser and emergency contact phones, street numbers', () => {
  const set = rules.excludeSetFor({
    purchasers: [JANE, { name: 'Casey Example', phone: '' }],
    alarm: { callList: [SAM, { name: 'Robin Example', phone: '416-555-0123 x9' }] },
    property: { address: '2468 Example Road' },
  });
  assert.ok(set instanceof Set);
  assert.deepStrictEqual([...set].sort(), ['0100', '0123', '0199', '2468']);
  assert.deepStrictEqual([...rules.excludeSetFor(null)], []);
  assert.deepStrictEqual([...rules.excludeSetFor({})], []);
});
t('pinProblem: the order 4 digits → weak → excluded → taken; "" when fine', () => {
  assert.strictEqual(rules.pinProblem('1357'), '');
  assert.strictEqual(rules.pinProblem('1357', { exclude: ['1357'], taken: ['1357'] }), M.pinExcluded);
  assert.strictEqual(rules.pinProblem('1357', { taken: new Set(['1357']) }), M.pinTaken);
  assert.strictEqual(rules.pinProblem('1111', { exclude: ['1111'] }), M.pinWeak);
  assert.strictEqual(rules.pinProblem('11'), M.pinDigits);
  assert.strictEqual(rules.pinProblem(undefined), M.pinRequired);
});
t('isWeakPin agrees with codes.isWeakPin for every 4-digit PIN', () => {
  for (let i = 0; i < 10000; i += 1) {
    const pin = String(i).padStart(4, '0');
    assert.strictEqual(rules.isWeakPin(pin), codes.isWeakPin(pin), pin);
  }
});
t('masks: only the last 4 phone digits and the first email character show', () => {
  assert.strictEqual(rules.maskPhone('416-555-0100'), '\u2022\u2022\u2022 \u2022\u2022\u2022 0100');
  assert.strictEqual(rules.maskPhone('12'), '\u2022\u2022\u2022');
  assert.strictEqual(rules.maskPhone(''), '');
  assert.strictEqual(rules.maskEmail('Jane@example.com'), 'j\u2022\u2022\u2022@\u2026');
  assert.strictEqual(rules.maskEmail(''), '');
  for (const masked of [rules.maskPhone(SAM.phone), rules.maskEmail(SAM.email)]) {
    assert.ok(!masked.includes('905') && !masked.includes('sample') && !masked.includes('example'), masked);
  }
});
t('validateNotes: up to 500 characters, line breaks kept (CRLF folded)', () => {
  assert.deepStrictEqual(rules.validateNotes('  Dog: Rex\r\nGate code at the office  '), { value: 'Dog: Rex\nGate code at the office', errors: {}, ok: true });
  assert.strictEqual(rules.validateNotes('x'.repeat(500)).ok, true);
  assert.deepStrictEqual(rules.validateNotes('x'.repeat(501)).errors, { notes: M.notesLong });
  assert.deepStrictEqual(rules.validateNotes(null), { value: '', errors: {}, ok: true });
});
t('problemsOf: the errors as {field, message} in checking order', () => {
  assert.deepStrictEqual(rules.problemsOf({ 'contacts.0.name': 'a', consent: 'b' }), [
    { field: 'contacts.0.name', message: 'a' },
    { field: 'consent', message: 'b' },
  ]);
  assert.deepStrictEqual(rules.problemsOf(undefined), []);
});

group('client mirror (client/src/lib/setupRules.js)');
let client = null;
t('loads as an ES module with exactly the server exports, constants and messages', async () => {
  client = await import(pathToFileURL(CLIENT_FILE).href);
  assert.deepStrictEqual(Object.keys(client).sort(), Object.keys(rules).sort());
  for (const k of ['MAX_CONTACTS', 'MIN_CONTACTS', 'MAX_PIN_USERS', 'SECRET_RETENTION_DAYS', 'NOTES_MAX', 'LIMITS', 'MESSAGES']) {
    assert.deepStrictEqual(client[k], rules[k], k);
  }
});
t('no Node APIs in the client copy', () => {
  const src = fs.readFileSync(CLIENT_FILE, 'utf8');
  for (const bad of ['require(', 'module.exports', 'process.', 'Buffer', '__dirname']) assert.ok(!src.includes(bad), bad);
});
t('client isWeakPin agrees with the server for every 4-digit PIN', () => {
  for (let i = 0; i < 10000; i += 1) {
    const pin = String(i).padStart(4, '0');
    assert.strictEqual(client.isWeakPin(pin), rules.isWeakPin(pin), pin);
  }
  for (const junk of ['', '123', '12345', 'abcd', null, undefined, 1234]) assert.strictEqual(client.isWeakPin(junk), rules.isWeakPin(junk), String(junk));
});
// [function, ...args] run through both copies; results must be identical.
const OPTS = { purchasers: [JANE, { name: 'Casey De La Cruz', phone: '647-555-0142' }], contacts: [SAM], property: { address: '2468 Example Road' } };
const CASES = [
  ['validateContacts', [SAM, { name: 'Robin Example', phone: '+1 (416) 555-0123' }]],
  ['validateContacts', [SAM], { requireConsent: true }],
  ['validateContacts', [SAM], { requireConsent: true, consent: true }],
  ['validateContacts', []],
  ['validateContacts', [], { min: 0 }],
  ['validateContacts', 'x'],
  ['validateContacts', [{ name: '', phone: '555-0100', email: 'bad' }, { name: 'x'.repeat(81), relationship: 'y'.repeat(41), phone: '416-555-CALL' }, null]],
  ['validateContacts', Array.from({ length: 9 }, (_, i) => ({ name: `C${i}`, phone: '416-555-0100 ext. 4' }))],
  ['validateCodes', GOOD_CODES, OPTS],
  ['validateCodes', { ...GOOD_CODES, passcode: 'Crème Brûlée', duressPhrase: 'Night\u2019s Watch' }, OPTS],
  ['validateCodes', { ...GOOD_CODES, duressPhrase: 'blue-kettle' }, OPTS],
  ['validateCodes', { ...GOOD_CODES, passcode: 'Cruz', duressPhrase: 'jane example' }, OPTS],
  ['validateCodes', { ...GOOD_CODES, passcode: 'ox', duressPhrase: 'Blue Kettle!' }, OPTS],
  ['validateCodes', { ...GOOD_CODES, duressPin: '0142', pins: [{ name: 'A', pin: '0100' }, { name: 'B', pin: '0199' }, { name: '', pin: '2468' }, { name: 'D', pin: '1234' }, { name: 'E', pin: '12' }] }, OPTS],
  ['validateCodes', { ...GOOD_CODES, duressPin: '1357', pins: [{ name: 'A', pin: '1357', type: 'main' }, { name: 'B', pin: '1357', type: 'main' }] }, OPTS],
  ['validateCodes', { ...GOOD_CODES, pins: Array.from({ length: 7 }, (_, i) => ({ name: `U${i}`, pin: String(1357 + i * 111) })) }, OPTS],
  ['validateCodes', GOOD_CODES, { ...OPTS, pinsRequired: false }],
  ['validateCodes', { passcode: 'Blue Kettle', duressPhrase: 'Paper Lantern' }, { pinsRequired: false }],
  ['validateCodes', GOOD_CODES, { exclude: ['3691'] }],
  ['validateCodes', null],
  ['validateNotes', 'Dog: Rex\r\nGate code at the office'],
  ['validateNotes', 'x'.repeat(501)],
  ['phoneDigits', '+1 (416) 555-0100 ext. 12'],
  ['phoneLast4', '905-555-0199'],
  ['addressNumbers', '1234-5678 Example Rd, Unit 12345'],
  ['excludeSetFor', { purchasers: [JANE], alarm: { callList: [SAM] }, property: { address: '2468 Example Road' } }],
  ['pinProblem', '1357', { exclude: ['1357'] }],
  ['pinProblem', '1357', { taken: ['1357'] }],
  ['pinProblem', '9012'],
  ['maskPhone', '416-555-0100'],
  ['maskEmail', 'Sam@example.com'],
  ['problemsOf', { 'contacts.0.name': 'a', consent: 'b' }],
];
const comparable = (v) => (v instanceof Set ? [...v].sort() : v);
t('a shared case table gives the same answers from both copies', () => {
  for (const [fn, ...args] of CASES) {
    const server = comparable(rules[fn](...args));
    const browser = comparable(client[fn](...args));
    assert.deepStrictEqual(browser, server, `${fn}(${JSON.stringify(args).slice(0, 120)})`);
  }
});

module.exports = done();
