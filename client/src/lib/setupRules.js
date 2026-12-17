// Monitoring setup rules for the portal and staff screens: the client-side
// mirror of server/src/services/contracts/setupRules.js, which stays the
// authority (docs/clients-portal-design.md §4.2). Same exports, same messages,
// same answers: contractSetupRules.test.js runs a shared case table through
// both. Change one, change the other.
//
// Every validator returns {value, errors, ok}: value is the cleaned input,
// errors maps a field path ('contacts.0.phone', 'pins.1.pin', 'duressPhrase'
// …) to a sentence a homeowner can act on, and ok is true when errors is
// empty. Nothing here throws on bad input.
//
// Pure (no React, no DOM, no Node APIs). Never log code values.

const MAX_CONTACTS = 8;
const MIN_CONTACTS = 1;
const MAX_PIN_USERS = 6;
// Codes and contacts are deleted this many days after the agreement ends
// (retentionWorker); the agreement prints the same number.
const SECRET_RETENTION_DAYS = 30;
const NOTES_MAX = 500;

const LIMITS = Object.freeze({
  maxContacts: MAX_CONTACTS,
  minContacts: MIN_CONTACTS,
  maxPinUsers: MAX_PIN_USERS,
  nameMax: 80,
  relationshipMax: 40,
  emailMax: 254,
  phoneMax: 40,
  phoneDigitsMin: 10,
  phoneDigitsMax: 15,
  phraseMin: 3,
  phraseMax: 40,
  notesMax: NOTES_MAX,
  retentionDays: SECRET_RETENTION_DAYS,
});

const MESSAGES = Object.freeze({
  contactsMin: 'Add at least one emergency contact',
  contactsMax: `Add at most ${MAX_CONTACTS} emergency contacts`,
  contactsList: 'Contacts must be a list',
  consent: 'Confirm that your contacts agreed to be called',
  name: 'Enter a name',
  nameLong: `Names can be at most ${LIMITS.nameMax} characters`,
  relationshipLong: `Relationship can be at most ${LIMITS.relationshipMax} characters`,
  phone: 'Enter a phone number',
  phoneChars: 'Enter a valid phone number',
  phoneShort: 'Enter a 10-digit phone number',
  phoneLong: `Phone numbers can have at most ${LIMITS.phoneDigitsMax} digits`,
  email: 'Enter a valid email address, or leave it blank',
  phrase: `Use ${LIMITS.phraseMin} to ${LIMITS.phraseMax} letters, digits, spaces, apostrophes or hyphens`,
  phraseRequired: 'Enter a word or phrase',
  phraseSame: 'The duress word must be different from the disarm phrase',
  phraseName: 'Do not use the name of a person on the agreement',
  pinsList: 'PINs must be a list',
  pinsMin: 'Add a PIN for at least one user',
  pinsMax: `Add at most ${MAX_PIN_USERS} PIN users`,
  pinsMain: 'Only one PIN user can be the main user',
  pinsNotUsed: 'Keypad PINs are not used for this service',
  pinName: 'Enter the name of the person who uses this PIN',
  pinRequired: 'Enter a 4-digit PIN',
  pinDigits: 'PINs are exactly 4 digits',
  pinWeak: 'Choose a less predictable PIN (no repeated digits or runs like 1234)',
  pinExcluded: 'Do not use the last 4 digits of a phone number or the street number',
  pinTaken: 'Each PIN must be different (the duress PIN too)',
  notesLong: `Notes can be at most ${NOTES_MAX} characters`,
});

const S = (v) => (v == null ? '' : String(v));
// One line: whitespace runs folded to one space, trimmed.
const oneLine = (v) => S(v).replace(/\s+/g, ' ').trim();
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

// ---------------------------------------------------------------------------
// Phones and the PIN exclusion set
// ---------------------------------------------------------------------------

// A trailing extension ("ext. 12", "x12", "#12") is not part of the number.
const EXTENSION_RE = /\s*(?:ext\.?|extension|x|#)\s*\d{1,6}\s*$/i;
const PHONE_CHARS_RE = /^[+\d\s().-]+$/;

/** The digits of a phone number, without any extension ('' for none). */
function phoneDigits(phone) {
  return S(phone).replace(EXTENSION_RE, '').replace(/\D/g, '');
}

/** The last 4 digits of a phone number ('' when it has fewer than 4). */
function phoneLast4(phone) {
  const d = phoneDigits(phone);
  return d.length >= 4 ? d.slice(-4) : '';
}

/** Every standalone 4-digit number in a street address ("1234 Example Rd" → ['1234']). */
function addressNumbers(address) {
  const out = [];
  const re = /(^|\D)(\d{4})(?=\D|$)/g;
  let m;
  while ((m = re.exec(S(address))) !== null) {
    if (!out.includes(m[2])) out.push(m[2]);
  }
  return out;
}

// The 4-digit strings a PIN must not be: the last 4 digits of every phone and
// any 4-digit street number.
function buildExclude({ purchasers, contacts, property, exclude } = {}) {
  const set = new Set();
  const addPhone = (p) => {
    const last = phoneLast4(p);
    if (last) set.add(last);
  };
  for (const p of Array.isArray(purchasers) ? purchasers : []) if (p) addPhone(p.phone);
  for (const c of Array.isArray(contacts) ? contacts : []) if (c) addPhone(c.phone);
  for (const n of addressNumbers(property && property.address)) set.add(n);
  if (exclude && typeof exclude[Symbol.iterator] === 'function') {
    for (const v of exclude) if (/^\d{4}$/.test(S(v))) set.add(S(v));
  }
  return set;
}

/**
 * The PINs a contract's codes must avoid (purchaser phones, emergency
 * contact phones, the street number), as a Set of 4-digit strings. Pass it
 * to generateCodes / the Suggest buttons, which redraw on a hit.
 * @param {object} contract {purchasers, alarm: {callList}, property}
 * @returns {Set<string>}
 */
function excludeSetFor(contract) {
  const c = contract || {};
  return buildExclude({
    purchasers: c.purchasers,
    contacts: c.alarm && c.alarm.callList,
    property: c.property,
  });
}

// ---------------------------------------------------------------------------
// PINs
// ---------------------------------------------------------------------------

/**
 * Weak PIN (the server's codes.isWeakPin rule): not exactly 4 digits, all
 * the same, three the same in a row, or a straight run up or down (wrapping
 * 9 → 0).
 */
function isWeakPin(pin) {
  const s = S(pin);
  if (!/^\d{4}$/.test(s)) return true;
  const d = s.split('').map(Number);
  if (d.every((x) => x === d[0])) return true;
  if (/(\d)\1\1/.test(s)) return true;
  const up = d.every((x, i) => i === 0 || (x - d[i - 1] + 10) % 10 === 1);
  const down = d.every((x, i) => i === 0 || (d[i - 1] - x + 10) % 10 === 1);
  return up || down;
}

/**
 * Why `pin` cannot be used ('' when it can), checked in this order: 4
 * digits, not weak, not excluded, not already taken.
 * @param {string} pin
 * @param {{exclude?: Iterable<string>, taken?: Iterable<string>}} [opts]
 * @returns {string}
 */
function pinProblem(pin, { exclude, taken } = {}) {
  const p = S(pin).trim();
  if (!p) return MESSAGES.pinRequired;
  if (!/^\d{4}$/.test(p)) return MESSAGES.pinDigits;
  if (isWeakPin(p)) return MESSAGES.pinWeak;
  if (exclude && new Set(exclude).has(p)) return MESSAGES.pinExcluded;
  if (taken && new Set(taken).has(p)) return MESSAGES.pinTaken;
  return '';
}

// ---------------------------------------------------------------------------
// Contacts
// ---------------------------------------------------------------------------

function phoneProblem(phone) {
  if (!phone) return MESSAGES.phone;
  if (phone.length > LIMITS.phoneMax || !PHONE_CHARS_RE.test(phone.replace(EXTENSION_RE, ''))) return MESSAGES.phoneChars;
  const n = phoneDigits(phone).length;
  if (n < LIMITS.phoneDigitsMin) return MESSAGES.phoneShort;
  if (n > LIMITS.phoneDigitsMax) return MESSAGES.phoneLong;
  return '';
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Emergency contacts in call order.
 * @param {Array<{name, relationship, phone, email, hasKeys}>} list
 * @param {{requireConsent?: boolean, consent?: boolean, min?: number}} [opts]
 *   requireConsent: the homeowner must confirm the contacts agreed (consent
 *   === true); min: fewest contacts accepted (default MIN_CONTACTS)
 * @returns {{value: Array<{name: string, relationship: string, phone: string, email: string, hasKeys: boolean}>,
 *   errors: Object<string, string>, ok: boolean}}
 */
function validateContacts(list, { requireConsent = false, consent, min = MIN_CONTACTS } = {}) {
  const errors = {};
  const value = [];
  if (!Array.isArray(list)) {
    errors.contacts = MESSAGES.contactsList;
    return { value, errors, ok: false };
  }
  if (list.length < min) errors.contacts = MESSAGES.contactsMin;
  if (list.length > MAX_CONTACTS) errors.contacts = MESSAGES.contactsMax;
  list.slice(0, MAX_CONTACTS).forEach((raw, i) => {
    const c = isObject(raw) ? raw : {};
    const row = {
      name: oneLine(c.name),
      relationship: oneLine(c.relationship),
      phone: oneLine(c.phone),
      email: oneLine(c.email).toLowerCase(),
      hasKeys: c.hasKeys === true,
    };
    const at = (f) => `contacts.${i}.${f}`;
    if (!row.name) errors[at('name')] = MESSAGES.name;
    else if (row.name.length > LIMITS.nameMax) errors[at('name')] = MESSAGES.nameLong;
    if (row.relationship.length > LIMITS.relationshipMax) errors[at('relationship')] = MESSAGES.relationshipLong;
    const phone = phoneProblem(row.phone);
    if (phone) errors[at('phone')] = phone;
    if (row.email && (row.email.length > LIMITS.emailMax || !EMAIL_RE.test(row.email))) errors[at('email')] = MESSAGES.email;
    value.push(row);
  });
  if (requireConsent && consent !== true) errors.consent = MESSAGES.consent;
  return { value, errors, ok: Object.keys(errors).length === 0 };
}

// ---------------------------------------------------------------------------
// Code words and PINs
// ---------------------------------------------------------------------------

// Letters (any language, with accents), digits, spaces, apostrophes, hyphens.
const PHRASE_RE = /^[\p{L}\p{M}0-9 '-]+$/u;
const HAS_WORD_CHAR_RE = /[\p{L}0-9]/u;

// A code word as stored: one line, typographic apostrophes made plain.
function cleanPhrase(v) {
  return oneLine(v).replace(/[\u2018\u2019\u02bc]/g, "'");
}

// Comparison key: case, spaces, apostrophes, hyphens and accents ignored.
function phraseKey(v) {
  return cleanPhrase(v)
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[\s'-]/g, '');
}

function phraseProblem(phrase) {
  if (!phrase) return MESSAGES.phraseRequired;
  if (phrase.length < LIMITS.phraseMin || phrase.length > LIMITS.phraseMax) return MESSAGES.phrase;
  if (!PHRASE_RE.test(phrase) || !HAS_WORD_CHAR_RE.test(phrase)) return MESSAGES.phrase;
  return '';
}

// Comparison keys of the purchasers' names: each full name and each word of
// it that is long enough to be a code word.
function nameKeys(purchasers) {
  const keys = new Set();
  for (const p of Array.isArray(purchasers) ? purchasers : []) {
    const name = cleanPhrase(p && p.name);
    if (!name) continue;
    keys.add(phraseKey(name));
    for (const word of name.split(' ')) {
      const k = phraseKey(word);
      if (k.length >= LIMITS.phraseMin) keys.add(k);
    }
  }
  keys.delete('');
  return keys;
}

/**
 * The spoken code words and keypad PINs.
 * @param {{passcode, duressPhrase, duressPin, pins: Array<{name, type, pin, purchaserIndex?}>}} codes
 * @param {{purchasers?: object[], contacts?: object[], property?: object,
 *   pinsRequired?: boolean, exclude?: Iterable<string>}} [opts]
 *   purchasers / contacts / property feed the name rule and the PIN
 *   exclusion set (plus any `exclude` given); pinsRequired false (a custom
 *   client without panel programming) rejects PINs instead of requiring them
 * @returns {{value: {passcode: string, duressPhrase: string, duressPin: string,
 *   pins: Array<{name: string, type: 'main'|'user', pin: string, purchaserIndex: (number|null)}>},
 *   errors: Object<string, string>, ok: boolean}}
 */
function validateCodes(codes, { purchasers, contacts, property, pinsRequired = true, exclude } = {}) {
  const c = isObject(codes) ? codes : {};
  const errors = {};
  const value = {
    passcode: cleanPhrase(c.passcode),
    duressPhrase: cleanPhrase(c.duressPhrase),
    duressPin: S(c.duressPin).trim(),
    pins: [],
  };

  // Spoken words.
  const names = nameKeys(purchasers);
  for (const f of ['passcode', 'duressPhrase']) {
    const problem = phraseProblem(value[f]);
    if (problem) errors[f] = problem;
    else if (names.has(phraseKey(value[f]))) errors[f] = MESSAGES.phraseName;
  }
  if (!errors.passcode && !errors.duressPhrase && phraseKey(value.passcode) === phraseKey(value.duressPhrase)) {
    errors.duressPhrase = MESSAGES.phraseSame;
  }

  // PINs.
  const rawPins = c.pins;
  if (!pinsRequired) {
    const given = Array.isArray(rawPins) ? rawPins.filter((p) => isObject(p) && (S(p.pin).trim() || oneLine(p.name))) : [];
    if (given.length || (rawPins != null && !Array.isArray(rawPins))) errors.pins = MESSAGES.pinsNotUsed;
    if (value.duressPin) errors.duressPin = MESSAGES.pinsNotUsed;
    value.duressPin = '';
    return { value, errors, ok: Object.keys(errors).length === 0 };
  }

  if (!Array.isArray(rawPins)) {
    errors.pins = rawPins == null ? MESSAGES.pinsMin : MESSAGES.pinsList;
  } else if (rawPins.length === 0) {
    errors.pins = MESSAGES.pinsMin;
  } else if (rawPins.length > MAX_PIN_USERS) {
    errors.pins = MESSAGES.pinsMax;
  }
  const list = Array.isArray(rawPins) ? rawPins.slice(0, MAX_PIN_USERS) : [];
  value.pins = list.map((raw) => {
    const p = isObject(raw) ? raw : {};
    return {
      name: oneLine(p.name),
      type: p.type === 'main' ? 'main' : 'user',
      pin: S(p.pin).trim(),
      purchaserIndex: Number.isInteger(p.purchaserIndex) ? p.purchaserIndex : null,
    };
  });
  // Exactly one main user: the first one when none is marked.
  const mains = value.pins.filter((p) => p.type === 'main').length;
  if (value.pins.length && mains === 0) value.pins[0].type = 'main';
  if (mains > 1 && !errors.pins) errors.pins = MESSAGES.pinsMain;

  const excluded = buildExclude({ purchasers, contacts, property, exclude });
  const taken = new Set();
  value.pins.forEach((p, i) => {
    if (!p.name) errors[`pins.${i}.name`] = MESSAGES.pinName;
    else if (p.name.length > LIMITS.nameMax) errors[`pins.${i}.name`] = MESSAGES.nameLong;
    const problem = pinProblem(p.pin, { exclude: excluded, taken });
    if (problem) errors[`pins.${i}.pin`] = problem;
    if (/^\d{4}$/.test(p.pin)) taken.add(p.pin);
  });
  const duress = pinProblem(value.duressPin, { exclude: excluded, taken });
  if (duress) errors.duressPin = duress;

  return { value, errors, ok: Object.keys(errors).length === 0 };
}

/**
 * Notes for responders (pets, gate code …): free text up to 500 characters,
 * line breaks kept.
 * @param {string} notes
 * @returns {{value: string, errors: Object<string, string>, ok: boolean}}
 */
function validateNotes(notes) {
  const value = S(notes).replace(/\r\n?/g, '\n').trim();
  const errors = value.length > NOTES_MAX ? { notes: MESSAGES.notesLong } : {};
  return { value, errors, ok: Object.keys(errors).length === 0 };
}

// ---------------------------------------------------------------------------
// Display helpers (masked contacts after submit)
// ---------------------------------------------------------------------------

/** "••• ••• 1234" (only the last 4 digits shown). */
function maskPhone(phone) {
  const last = phoneLast4(phone);
  return last ? `\u2022\u2022\u2022 \u2022\u2022\u2022 ${last}` : phoneDigits(phone) ? '\u2022\u2022\u2022' : '';
}

/** "j•••@…" (only the first character shown). */
function maskEmail(email) {
  const e = oneLine(email);
  if (!e) return '';
  return `${e[0].toLowerCase()}\u2022\u2022\u2022@\u2026`;
}

/**
 * The errors object as a list for an API error body ({field, message}), in
 * the order the fields were checked.
 * @param {Object<string, string>} errors
 * @returns {Array<{field: string, message: string}>}
 */
function problemsOf(errors) {
  return Object.keys(errors || {}).map((field) => ({ field, message: errors[field] }));
}

export {
  MAX_CONTACTS,
  MIN_CONTACTS,
  MAX_PIN_USERS,
  SECRET_RETENTION_DAYS,
  NOTES_MAX,
  LIMITS,
  MESSAGES,
  validateContacts,
  validateCodes,
  validateNotes,
  phoneDigits,
  phoneLast4,
  addressNumbers,
  excludeSetFor,
  isWeakPin,
  pinProblem,
  maskPhone,
  maskEmail,
  problemsOf,
};
