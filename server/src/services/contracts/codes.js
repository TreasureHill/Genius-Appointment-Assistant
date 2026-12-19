const crypto = require('crypto');
const env = require('../../config/env');
const { contractError } = require('./errors');
const { pickPhrase } = require('./wordlist');
const clientLabel = require('./clientLabel');

// Panel codes for an alarm monitoring contract: the passcode phrase and duress
// phrase the homeowner gives the monitoring centre, one 4-digit PIN per panel
// user and a duress PIN. Design: docs/alarm-monitoring-v2-design.md §4.1/§4.6.
//
// Owner: S2b (tests: contractCodes.test.js). Monitoring setup (S4,
// docs/clients-portal-design.md §4): codes the homeowner or staff type in are
// stored by replaceCodes (same box, same invariants); codesFlags tells the
// portal what is set without revealing anything.
//
// Invariants:
//  - the values live ONLY in AlarmSecret.box, encrypted with secretBox
//    (AES-256-GCM, key = sha256('alarm-codes:' + env.encryptionKey)); the
//    contract keeps bookkeeping (alarm.codesVersion / codesGeneratedAt /
//    codesViewedAt) and nothing else
//  - no code value is ever logged, put in a ContractEvent, a MessageLog row or
//    an error message; events carry { version } at most
//  - revealing is an explicit, audited action (codes_viewed + codesViewedAt/By,
//    see auditCodesViewed) whenever a PERSON sees the values: the reveal
//    endpoint, a code sheet rendered for staff (via 'code_sheet') and a stored
//    code sheet downloaded (via 'download'); only an unattended system render
//    passes audit:false
//  - regenerating invalidates the printed code sheet: the CAS that bumps the
//    version also clears alarm.documents.codeSheet*, and the stale
//    ContractDocument row is deleted once the new box is written, so no
//    download route (admin, Clients page, portal) can hand out old PINs
//  - a failed box write restores EVERY bookkeeping field it changed (version,
//    generatedAt, viewedAt/By, the code sheet pointer), never just the version
//  - generateCodes is pure given rng, so the tests pin a seeded generator
//
// Collaborators are reached through `deps` (models, event logger, clock) so
// the save / reveal flows run in tests with no database.

const BOX_VERSION = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;

function keyFor(secret) {
  return crypto.createHash('sha256').update(`alarm-codes:${secret}`).digest();
}

// `key` is only passed explicitly by tests (wrong-key case); production always
// uses env.encryptionKey.
const secretBox = {
  /** @returns {string} 'v1:<iv b64>:<tag b64>:<ciphertext b64>' */
  encrypt(plaintext, key = env.encryptionKey) {
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv('aes-256-gcm', keyFor(key), iv);
    const ct = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [BOX_VERSION, iv.toString('base64'), tag.toString('base64'), ct.toString('base64')].join(':');
  },
  /** @throws Error on an unknown format, a tampered box or the wrong key */
  decrypt(box, key = env.encryptionKey) {
    const parts = String(box || '').split(':');
    if (parts.length !== 4 || parts[0] !== BOX_VERSION) throw new Error('secret box: unsupported format');
    const iv = Buffer.from(parts[1], 'base64');
    const tag = Buffer.from(parts[2], 'base64');
    const ct = Buffer.from(parts[3], 'base64');
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new Error('secret box: malformed');
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyFor(key), iv);
    decipher.setAuthTag(tag);
    try {
      return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    } catch {
      throw new Error('secret box: authentication failed (tampered or wrong key)');
    }
  },
};

// ---------------------------------------------------------------------------
// Pure generation
// ---------------------------------------------------------------------------

/**
 * Weak = not exactly 4 digits, all the same digit (0000, 1111), three of the
 * same digit in a row (1112), or an ascending / descending run of consecutive
 * digits including the 9→0 wrap (1234, 4321, 7890, 0987). Repeated pairs like
 * Repeated pairs such as 1212 or 4343 are allowed (panels accept them and homeowners remember them).
 * @param {string|number} pin
 * @returns {boolean}
 */
function isWeakPin(pin) {
  const s = String(pin == null ? '' : pin);
  if (!/^\d{4}$/.test(s)) return true;
  const d = s.split('').map(Number);
  if (d.every((x) => x === d[0])) return true;
  if (/(\d)\1\1/.test(s)) return true;
  const up = d.every((x, i) => i === 0 || (x - d[i - 1] + 10) % 10 === 1);
  const down = d.every((x, i) => i === 0 || (d[i - 1] - x + 10) % 10 === 1);
  return up || down;
}

const USER_TYPES = ['main', 'user'];
const MAX_PIN_TRIES = 10000;

/**
 * The PIN holders for a contract (pure): the explicit `users` list (names
 * trimmed, types normalised, exactly one main — the first one when none is
 * marked) or, when it is empty, the purchasers with a name (first = main,
 * others = user, purchaserIndex kept). With no names at all: one "Main user".
 * @returns {Array<{name: string, type: 'main'|'user', purchaserIndex: number|null}>}
 */
function usersFor({ purchasers = [], users = [] } = {}) {
  let list = (Array.isArray(users) ? users : [])
    .filter((u) => u && String(u.name || '').trim())
    .map((u) => ({
      name: String(u.name).trim().slice(0, 80),
      type: u.type === 'main' ? 'main' : 'user',
      purchaserIndex: Number.isInteger(u.purchaserIndex) ? u.purchaserIndex : null,
    }));
  if (!list.length) {
    list = (Array.isArray(purchasers) ? purchasers : [])
      .map((p, i) => ({ p, i }))
      .filter(({ p }) => p && String(p.name || '').trim())
      .map(({ p, i }, n) => ({ name: String(p.name).trim().slice(0, 80), type: n === 0 ? 'main' : 'user', purchaserIndex: i }));
  }
  if (!list.length) list = [{ name: 'Main user', type: 'main', purchaserIndex: null }];
  if (!list.some((u) => u.type === 'main')) list[0].type = 'main';
  let seenMain = false;
  for (const u of list) {
    if (u.type !== 'main') continue;
    if (seenMain) u.type = 'user';
    seenMain = true;
  }
  return list;
}

function randomPin(rng) {
  return String(rng(10000)).padStart(4, '0');
}

// A passcode phrase and a different duress phrase.
function drawPhrases(rng) {
  const passcode = pickPhrase(rng);
  let duressPhrase = pickPhrase(rng);
  let guard = 0;
  while (duressPhrase === passcode && guard < 100) {
    duressPhrase = pickPhrase(rng);
    guard += 1;
  }
  return { passcode, duressPhrase };
}

/**
 * Pure given rng: a passcode phrase (the disarm phrase), a distinct duress
 * phrase, one strong PIN per user and a duress PIN, all PINs distinct.
 * `exclude` (any iterable of 4-digit strings, e.g. setupRules.excludeSetFor(c))
 * lists PINs a stranger could guess from the household — the last 4 digits
 * of a purchaser's or contact's phone, the street number — and a draw that
 * hits one is redrawn (docs/clients-portal-design.md §4.2).
 * pinsRequired false (a custom monitoring-only client whose panel we do not
 * program, clientLabel.pinsRequiredFor): the two phrases only, pins [] and
 * duressPin ''.
 * @param {{purchasers?: object[], users?: object[], rng?: (max: number) => number, exclude?: Iterable<string>, pinsRequired?: boolean}} [a]
 * @returns {{passcode: string, duressPhrase: string, duressPin: string,
 *   pins: Array<{name: string, type: 'main'|'user', pin: string, purchaserIndex: number|null}>}}
 */
function generateCodes({ purchasers = [], users = [], rng = crypto.randomInt, exclude = [], pinsRequired = true } = {}) {
  if (pinsRequired === false) return { ...drawPhrases(rng), duressPin: '', pins: [] };
  const holders = usersFor({ purchasers, users });
  const banned = new Set(
    (exclude && typeof exclude[Symbol.iterator] === 'function' ? [...exclude] : []).map(String).filter((p) => /^\d{4}$/.test(p))
  );
  const taken = new Set();
  const nextPin = () => {
    for (let i = 0; i < MAX_PIN_TRIES; i += 1) {
      const pin = randomPin(rng);
      if (isWeakPin(pin) || taken.has(pin) || banned.has(pin)) continue;
      taken.add(pin);
      return pin;
    }
    throw new Error('could not draw a distinct PIN');
  };
  const pins = holders.map((u) => ({ ...u, pin: nextPin() }));
  const duressPin = nextPin();
  const { passcode, duressPhrase } = drawPhrases(rng);
  return { passcode, duressPhrase, duressPin, pins };
}

/**
 * Shape check before anything is encrypted: a caller bug must not store junk.
 * The user-facing rules (phrase length, excluded PINs …) are
 * setupRules.validateCodes; this is the last line of defence.
 * pinsRequired false = a custom monitoring-only client whose panel is not
 * programmed by us (setupRules: no PINs, no duress PIN): pins must be empty.
 * @param {object} codes
 * @param {{pinsRequired?: boolean}} [opts]
 * @throws validation_failed {field}
 */
function assertCodesShape(codes, { pinsRequired = true } = {}) {
  const bad = (f) => contractError('validation_failed', `codes.${f} is invalid`, { field: f });
  if (!codes || typeof codes !== 'object') throw contractError('validation_failed', 'codes are required');
  for (const f of ['passcode', 'duressPhrase']) {
    if (typeof codes[f] !== 'string' || !codes[f].trim() || codes[f].length > 60) throw bad(f);
  }
  if (!pinsRequired) {
    if (codes.pins != null && (!Array.isArray(codes.pins) || codes.pins.length)) throw bad('pins');
    if (codes.duressPin != null && String(codes.duressPin) !== '') throw bad('duressPin');
    return;
  }
  if (isWeakPin(codes.duressPin)) throw bad('duressPin');
  if (!Array.isArray(codes.pins) || !codes.pins.length || codes.pins.length > 10) throw bad('pins');
  codes.pins.forEach((p, i) => {
    if (!p || typeof p.name !== 'string' || !p.name.trim()) throw bad(`pins.${i}.name`);
    if (!USER_TYPES.includes(p.type)) throw bad(`pins.${i}.type`);
    if (isWeakPin(p.pin)) throw bad(`pins.${i}.pin`);
  });
  const all = [codes.duressPin, ...codes.pins.map((p) => p.pin)];
  if (new Set(all).size !== all.length) throw contractError('validation_failed', 'PINs must be distinct', { field: 'pins' });
}

// Only what the contract stores about its codes (never the values).
const stored = (codes) => ({
  passcode: codes.passcode.trim(),
  duressPhrase: codes.duressPhrase.trim(),
  duressPin: codes.duressPin == null ? '' : String(codes.duressPin),
  pins: (Array.isArray(codes.pins) ? codes.pins : []).map((p) => ({
    name: p.name.trim(),
    type: p.type,
    pin: String(p.pin),
    purchaserIndex: Number.isInteger(p.purchaserIndex) ? p.purchaserIndex : null,
  })),
});

// ---------------------------------------------------------------------------
// Persistence (injectable)
// ---------------------------------------------------------------------------

const deps = {
  AlarmContract: () => require('../../models/AlarmContract'),
  AlarmSecret: () => require('../../models/AlarmSecret'),
  ContractDocument: () => require('../../models/ContractDocument'),
  // The Setting singleton (lean is enough): alarm.programCustomPanels decides
  // whether a custom client's codes include keypad PINs.
  getSetting: () => require('../../models/Setting').getSingleton(),
  logContractEvent: (ev) => require('./eventLogger').logContractEvent(ev),
  now: () => new Date(),
};

const idOf = (c) => (c && c._id ? c._id : c);

// Actors that are people looking at a screen (their reveals are audited);
// everything else ('system', 'stripe', 'docusign', workers) is unattended.
const PERSON_ACTORS = Object.freeze(new Set(['user', 'homeowner']));

// How the codes were seen, for the codes_viewed message (meta.via keeps the key).
const VIA_LABEL = Object.freeze({
  reveal: '',
  code_sheet: 'code sheet rendered',
  download: 'stored code sheet downloaded',
  portal: 'homeowner portal',
});

// The bookkeeping fields saveCodes touches: read before, restored on failure.
const CONTRACT_CODE_FIELDS =
  'number lot project alarm.codesVersion alarm.codesGeneratedAt alarm.codesViewedAt alarm.codesViewedBy alarm.codesSource alarm.documents.codeSheet alarm.documents.codeSheetGeneratedAt';

// Who may set the current codes (alarm.codesSource, §4.1).
const CODES_SOURCES = Object.freeze(['generated', 'homeowner', 'staff']);

/**
 * Encrypt `codes` into AlarmSecret (version = contract.alarm.codesVersion + 1,
 * compare-and-set on the old version so two regenerates can't interleave) and
 * stamp the contract, including alarm.codesSource (`source`, default
 * 'generated': every caller of saveCodes stores drawn codes; typed-in codes go
 * through replaceCodes). A regenerate also invalidates the stored code sheet
 * (alarm.documents.codeSheet* cleared in the same CAS, the ContractDocument
 * row deleted after the box is written). Logs codes_generated (first version)
 * or codes_regenerated — never the values. pinsRequired false (a client with
 * no keypad PINs, clientLabel.pinsRequiredFor) accepts and stores the two
 * phrases only.
 * @param {string|object} contract id or lean contract
 * @param {object} codes
 * @param {{actor?: string, actorName?: string, regenerate?: boolean, source?: 'generated'|'homeowner'|'staff', pinsRequired?: boolean}} [opts]
 * @returns {Promise<{version: number}>}
 * @throws not_found | validation_failed | invalid_state (lost the version race)
 */
async function saveCodes(contract, codes, { actor = 'system', actorName = '', regenerate = false, source = 'generated', pinsRequired = true } = {}) {
  assertCodesShape(codes, { pinsRequired });
  const AlarmContract = deps.AlarmContract();
  const AlarmSecret = deps.AlarmSecret();
  const c = await AlarmContract.findById(idOf(contract)).select(CONTRACT_CODE_FIELDS).lean();
  if (!c) throw contractError('not_found', 'Contract not found');
  const alarm = c.alarm || {};
  const current = alarm.codesVersion || 0;
  if (current > 0 && !regenerate) throw contractError('invalid_state', 'Codes already exist for this contract; regenerate them instead');
  const version = current + 1;
  const now = deps.now();
  const docs = alarm.documents || {};
  const invalidatesSheet = current > 0; // a sheet can only exist once codes do

  const set = {
    'alarm.codesVersion': version,
    'alarm.codesGeneratedAt': now,
    'alarm.codesViewedAt': null,
    'alarm.codesViewedBy': '',
    'alarm.codesSource': CODES_SOURCES.includes(source) ? source : 'generated',
  };
  const restore = {
    'alarm.codesVersion': current,
    'alarm.codesGeneratedAt': alarm.codesGeneratedAt || null,
    'alarm.codesViewedAt': alarm.codesViewedAt || null,
    'alarm.codesViewedBy': alarm.codesViewedBy || '',
    'alarm.codesSource': alarm.codesSource || '',
  };
  if (invalidatesSheet) {
    set['alarm.documents.codeSheet'] = null;
    set['alarm.documents.codeSheetGeneratedAt'] = null;
    restore['alarm.documents.codeSheet'] = docs.codeSheet || null;
    restore['alarm.documents.codeSheetGeneratedAt'] = docs.codeSheetGeneratedAt || null;
  }

  // Winner of the CAS writes the box; a loser sees invalid_state.
  const r = await AlarmContract.updateOne(
    { _id: c._id, $or: [{ 'alarm.codesVersion': current }, ...(current === 0 ? [{ 'alarm.codesVersion': null }, { 'alarm.codesVersion': { $exists: false } }] : [])] },
    { $set: set }
  );
  if (!r.matchedCount && !r.modifiedCount) throw contractError('invalid_state', 'The codes changed meanwhile; reload and try again');

  try {
    const box = secretBox.encrypt(JSON.stringify(stored(codes)));
    await AlarmSecret.findOneAndUpdate(
      { contract: c._id },
      { $set: { box, version, createdBy: actorName || actor }, $setOnInsert: { contract: c._id } },
      { upsert: true, new: true }
    );
  } catch (err) {
    // Put everything back so the contract never claims codes (or a wiped view
    // audit, or a missing code sheet) it has not got.
    await AlarmContract.updateOne({ _id: c._id, 'alarm.codesVersion': version }, { $set: restore }).catch(() => {});
    throw err;
  }

  // The printed sheet carries the OLD codes: drop the stored copy so every
  // download path (admin, Clients, portal; all fall back to the newest row of
  // the kind) answers "not generated" until a new one is made. Best effort:
  // the pointer is already gone and the download route refuses a sheet older
  // than codesGeneratedAt anyway.
  let sheetDeleted = false;
  if (invalidatesSheet) {
    try {
      const d = await deps.ContractDocument().deleteOne({ contract: c._id, kind: 'code_sheet' });
      sheetDeleted = Boolean(d && d.deletedCount);
    } catch (err) {
      console.warn('[contracts] stale code sheet not deleted', String(c._id), err.message);
    }
  }

  const n = Array.isArray(codes.pins) ? codes.pins.length : 0;
  const meta = { version, users: n };
  if (invalidatesSheet) meta.codeSheetInvalidated = Boolean(docs.codeSheet) || sheetDeleted;
  const what = n ? `${n} user PIN${n === 1 ? '' : 's'} + duress` : 'disarm phrase and duress word only, no keypad PINs';
  await deps.logContractEvent({
    contract: c,
    type: version > 1 ? 'codes_regenerated' : 'codes_generated',
    actor,
    actorName,
    message: `Panel codes ${version > 1 ? 'regenerated' : 'generated'} (${what})${meta.codeSheetInvalidated ? '; the stored code sheet was withdrawn' : ''}`,
    meta,
  });
  return { version };
}

/**
 * Store codes a person typed in (monitoring setup, §4.3 / §4.4): the
 * homeowner in the portal or staff on the contract page. Same box and
 * bookkeeping rules as saveCodes, except that it always replaces (version + 1,
 * compare-and-set on the version it read), records who set them
 * (alarm.codesSource) and when (alarm.setup.codesUpdatedAt), keeps the PIN
 * holders as alarm.users, and always withdraws a stored code sheet: sheets are
 * generated on demand now (§4.6), so any stored one is a legacy copy of older
 * codes. The caller runs setupRules.validateCodes first; this only checks the
 * shape. A failed box write restores every field it changed. Logs
 * setup_codes_saved { version, source, users, ...meta } — never a value.
 * @param {string|object} contract id or lean contract
 * @param {{passcode: string, duressPhrase: string, duressPin?: string, pins?: object[]}} codes
 * @param {{actor?: string, actorName?: string, source: 'homeowner'|'staff', pinsRequired?: boolean, meta?: object}} opts
 *   pinsRequired false = no keypad PINs for this client (custom monitoring-only)
 * @returns {Promise<{version: number, codeSheetWithdrawn: boolean}>}
 * @throws not_found | validation_failed | invalid_state (lost the version race)
 */
async function replaceCodes(contract, codes, { actor = 'system', actorName = '', source, pinsRequired = true, meta = {} } = {}) {
  if (!['homeowner', 'staff'].includes(source)) throw contractError('validation_failed', 'source must be homeowner or staff', { field: 'source' });
  assertCodesShape(codes, { pinsRequired });
  const AlarmContract = deps.AlarmContract();
  const AlarmSecret = deps.AlarmSecret();
  const c = await AlarmContract.findById(idOf(contract))
    .select(`${CONTRACT_CODE_FIELDS} alarm.users alarm.setup.codesUpdatedAt`)
    .lean();
  if (!c) throw contractError('not_found', 'Contract not found');
  const alarm = c.alarm || {};
  const docs = alarm.documents || {};
  const current = alarm.codesVersion || 0;
  const version = current + 1;
  const now = deps.now();
  const value = stored(codes);
  const holders = value.pins.map((p) => ({ name: p.name, type: p.type, purchaserIndex: p.purchaserIndex }));

  const set = {
    'alarm.codesVersion': version,
    'alarm.codesGeneratedAt': now,
    'alarm.codesViewedAt': null,
    'alarm.codesViewedBy': '',
    'alarm.codesSource': source,
    'alarm.setup.codesUpdatedAt': now,
    'alarm.documents.codeSheet': null,
    'alarm.documents.codeSheetGeneratedAt': null,
  };
  const restore = {
    'alarm.codesVersion': current,
    'alarm.codesGeneratedAt': alarm.codesGeneratedAt || null,
    'alarm.codesViewedAt': alarm.codesViewedAt || null,
    'alarm.codesViewedBy': alarm.codesViewedBy || '',
    'alarm.codesSource': alarm.codesSource || '',
    'alarm.setup.codesUpdatedAt': (alarm.setup && alarm.setup.codesUpdatedAt) || null,
    'alarm.documents.codeSheet': docs.codeSheet || null,
    'alarm.documents.codeSheetGeneratedAt': docs.codeSheetGeneratedAt || null,
  };
  // The PIN holders follow the PINs, so a later staff regenerate draws for
  // the same people. Monitoring-only codes have no PINs: the list stays.
  if (holders.length) {
    set['alarm.users'] = holders;
    restore['alarm.users'] = Array.isArray(alarm.users) ? alarm.users : [];
  }

  const r = await AlarmContract.updateOne(
    { _id: c._id, $or: [{ 'alarm.codesVersion': current }, ...(current === 0 ? [{ 'alarm.codesVersion': null }, { 'alarm.codesVersion': { $exists: false } }] : [])] },
    { $set: set }
  );
  if (!r.matchedCount && !r.modifiedCount) throw contractError('invalid_state', 'The codes changed meanwhile; reload and try again');

  try {
    const box = secretBox.encrypt(JSON.stringify(value));
    await AlarmSecret.findOneAndUpdate(
      { contract: c._id },
      { $set: { box, version, createdBy: actorName || actor }, $setOnInsert: { contract: c._id } },
      { upsert: true, new: true }
    );
  } catch (err) {
    await AlarmContract.updateOne({ _id: c._id, 'alarm.codesVersion': version }, { $set: restore }).catch(() => {});
    throw err;
  }

  // A stored sheet (legacy, or made before this change) prints the old codes.
  let sheetDeleted = false;
  try {
    const d = await deps.ContractDocument().deleteOne({ contract: c._id, kind: 'code_sheet' });
    sheetDeleted = Boolean(d && d.deletedCount);
  } catch (err) {
    console.warn('[contracts] stale code sheet not deleted', String(c._id), err.message);
  }
  const codeSheetWithdrawn = Boolean(docs.codeSheet) || sheetDeleted;

  const n = value.pins.length;
  const what = n ? `${n} keypad PIN${n === 1 ? '' : 's'} + duress PIN` : 'code words only, no keypad PINs';
  const who = source === 'homeowner' ? 'by the homeowner' : 'by staff';
  await deps.logContractEvent({
    contract: c,
    type: 'setup_codes_saved',
    actor,
    actorName,
    message: `Monitoring codes ${current > 0 ? 'changed' : 'set'} ${who} (${what})${codeSheetWithdrawn ? '; the stored code sheet was withdrawn' : ''}`,
    meta: { ...(meta || {}), version, source, users: n, replaced: current > 0, ...(codeSheetWithdrawn ? { codeSheetInvalidated: true } : {}) },
  });
  return { version, codeSheetWithdrawn };
}

/**
 * What may be said about the stored codes without revealing them (§4.3
 * GET …/setup, the staff setup view): which parts are set and the PIN
 * holders' names and types. Not audited, because no value leaves this
 * function. An unreadable box (APP_ENCRYPTION_KEY changed) reports set with
 * unreadable: true so the screens ask for new codes.
 * @param {string|object} contract id or lean contract
 * @returns {Promise<{set: boolean, version: number, updatedAt: (Date|null), hasPasscode: boolean,
 *   hasDuressPhrase: boolean, hasDuressPin: boolean, pins: Array<{name: string, type: 'main'|'user'}>, unreadable: boolean}>}
 */
async function codesFlags(contract) {
  const none = { set: false, version: 0, updatedAt: null, hasPasscode: false, hasDuressPhrase: false, hasDuressPin: false, pins: [], unreadable: false };
  const secret = await deps.AlarmSecret().findOne({ contract: idOf(contract) }).lean();
  if (!secret || !secret.box) return none;
  const base = { ...none, set: true, version: secret.version || 1, updatedAt: secret.updatedAt || secret.createdAt || null };
  let codes;
  try {
    codes = JSON.parse(secretBox.decrypt(secret.box));
  } catch {
    return { ...base, unreadable: true };
  }
  const pins = Array.isArray(codes && codes.pins) ? codes.pins : [];
  return {
    ...base,
    hasPasscode: Boolean(codes && codes.passcode),
    hasDuressPhrase: Boolean(codes && codes.duressPhrase),
    hasDuressPin: Boolean(codes && codes.duressPin),
    pins: pins.map((p) => ({ name: String((p && p.name) || ''), type: p && p.type === 'main' ? 'main' : 'user' })),
  };
}

/**
 * Record that a person saw the codes: alarm.codesViewedAt/By + a codes_viewed
 * event { version, via?, ...meta }. `meta` must never carry a code value
 * (callers pass ids and kinds only).
 * @param {string|object} contract id or lean contract
 * @param {{actor?: string, actorName?: string, via?: string, version?: number, meta?: object}} [opts]
 */
async function auditCodesViewed(contract, { actor = 'system', actorName = '', via = '', version = null, meta = {} } = {}) {
  const AlarmContract = deps.AlarmContract();
  const id = idOf(contract);
  const now = deps.now();
  const key = String(via || '').slice(0, 40);
  await AlarmContract.updateOne({ _id: id }, { $set: { 'alarm.codesViewedAt': now, 'alarm.codesViewedBy': actorName || actor } });
  const label = Object.prototype.hasOwnProperty.call(VIA_LABEL, key) ? VIA_LABEL[key] : key;
  await deps.logContractEvent({
    contract,
    type: 'codes_viewed',
    actor,
    actorName,
    message: `Panel codes revealed${label ? ` (${label})` : ''}`,
    meta: { version: Number.isInteger(version) && version > 0 ? version : 1, ...(key ? { via: key } : {}), ...(meta || {}) },
  });
}

/**
 * Decrypt the stored codes. Audited (codes_viewed + alarm.codesViewedAt/By)
 * unless audit:false — only for unattended renders nobody is looking at.
 * `via` names how the values are shown ('code_sheet', 'download', …).
 * @param {string|object} contract id or lean contract
 * @returns {Promise<{passcode, duressPhrase, duressPin, pins, version: number, generatedAt: Date|null}>}
 * @throws not_found (no codes yet) | invalid_state (box unreadable: key changed)
 */
async function revealCodes(contract, { actor = 'system', actorName = '', audit = true, via = '' } = {}) {
  const AlarmSecret = deps.AlarmSecret();
  const id = idOf(contract);
  const secret = await AlarmSecret.findOne({ contract: id }).lean();
  if (!secret || !secret.box) throw contractError('not_found', 'No panel codes have been generated for this contract yet');
  let codes;
  try {
    codes = JSON.parse(secretBox.decrypt(secret.box));
  } catch (err) {
    throw contractError(
      'invalid_state',
      'The stored codes cannot be read (APP_ENCRYPTION_KEY changed?). Regenerate them and issue a new code sheet.'
    );
  }
  if (audit) await auditCodesViewed(id, { actor, actorName, via, version: secret.version || 1 });
  return {
    passcode: codes.passcode,
    duressPhrase: codes.duressPhrase,
    duressPin: codes.duressPin,
    pins: Array.isArray(codes.pins) ? codes.pins : [],
    version: secret.version || 1,
    generatedAt: secret.updatedAt || secret.createdAt || null,
  };
}

/**
 * The generate flow behind POST /:id/alarm/codes/generate: draw codes for the
 * contract's PIN holders (alarm.users, else the purchasers) and save them.
 * Without regenerate a contract that already has codes gets invalid_state. On
 * a first generation with no PIN holders recorded, the derived list is kept
 * as alarm.users (compare-and-set on an empty list). The values are returned
 * ONCE here; afterwards only the audited reveal shows them.
 * A client with no keypad PINs (clientLabel.pinsRequiredFor over the Setting:
 * a custom client whose panel we do not program) gets the disarm phrase and
 * the duress word only: no PINs, no duress PIN, and no PIN holders are
 * written. PIN holders already on file are left as they are.
 * @param {string|object} contract id or lean contract
 * @param {{regenerate?: boolean, actor?: string, actorName?: string, rng?: Function, setting?: object}} [opts]
 *   setting = the Setting singleton when the caller already has it (else read here)
 * @returns {Promise<{codes: object, version: number, pinsRequired: boolean}>}
 * @throws not_found | invalid_state
 */
async function generateAndSave(contract, { regenerate = false, actor = 'system', actorName = '', rng, setting } = {}) {
  const AlarmContract = deps.AlarmContract();
  const c = await AlarmContract.findById(idOf(contract))
    .select('number clientType lot project property purchasers alarm.users alarm.codesVersion alarm.callList')
    .lean();
  if (!c) throw contractError('not_found', 'Contract not found');
  const version = (c.alarm && c.alarm.codesVersion) || 0;
  if (version > 0 && !regenerate) {
    throw contractError('invalid_state', 'This contract already has panel codes. Confirm regenerate to replace them (the printed code sheet becomes invalid).');
  }
  // Only a custom client's answer depends on the Setting (lot clients always
  // have PINs), so a lot client never reads it.
  const custom = clientLabel.isCustomClient(c);
  const s = custom && setting === undefined ? await deps.getSetting() : setting;
  const pinsRequired = clientLabel.pinsRequiredFor(c, custom ? s : null);
  const users = c.alarm && Array.isArray(c.alarm.users) && c.alarm.users.length ? c.alarm.users : [];
  // No PIN a stranger could guess from the household (phone endings, the
  // street number): §4.2. Lazy: setupRules reaches back here for isWeakPin.
  const exclude = pinsRequired ? require('./setupRules').excludeSetFor(c) : [];
  const generated = generateCodes({ purchasers: c.purchasers || [], users, exclude, pinsRequired, ...(rng ? { rng } : {}) });
  const saved = await saveCodes(c, generated, { actor, actorName, regenerate: Boolean(regenerate), pinsRequired });
  if (pinsRequired && !users.length) {
    await AlarmContract.updateOne(
      { _id: c._id, 'alarm.users.0': { $exists: false } },
      { $set: { 'alarm.users': generated.pins.map((p) => ({ name: p.name, type: p.type, purchaserIndex: p.purchaserIndex })) } }
    );
  }
  return { codes: generated, version: saved.version, pinsRequired };
}

/**
 * Copy one contract's encrypted codes to another — a restart for the same
 * household that keeps its setup (docs/clients-portal-design.md §3.6). The
 * sealed box is copied byte for byte (secretBox binds no associated data, so
 * it opens under any contract) into AlarmSecret {contract: toId, version: 1}.
 * Never touches the code sheet or either contract: the caller sets the new
 * contract's alarm.codesVersion = 1, codesGeneratedAt and codesSource, and
 * deletes the copy again if it gives up (AlarmSecret.deleteOne({contract: toId})).
 * @param {string|object} fromId source contract (id or doc)
 * @param {string|object} toId destination contract (id or doc)
 * @param {{createdBy?: string}} [opts]
 * @returns {Promise<{copied: boolean, version?: number}>} copied false when the source has no codes
 */
async function copySecret(fromId, toId, { createdBy = '' } = {}) {
  const AlarmSecret = deps.AlarmSecret();
  const from = await AlarmSecret.findOne({ contract: idOf(fromId) }).lean();
  if (!from || !from.box) return { copied: false };
  await AlarmSecret.findOneAndUpdate(
    { contract: idOf(toId) },
    { $set: { box: from.box, version: 1, createdBy: createdBy || from.createdBy || '' }, $setOnInsert: { contract: idOf(toId) } },
    { upsert: true, new: true }
  );
  return { copied: true, version: 1 };
}

module.exports = {
  secretBox,
  isWeakPin,
  usersFor,
  generateCodes,
  copySecret,
  saveCodes,
  replaceCodes,
  codesFlags,
  revealCodes,
  auditCodesViewed,
  generateAndSave,
  // pure, exported for tests
  assertCodesShape,
  USER_TYPES,
  CODES_SOURCES,
  PERSON_ACTORS,
  VIA_LABEL,
  CONTRACT_CODE_FIELDS,
  _deps: deps,
};
