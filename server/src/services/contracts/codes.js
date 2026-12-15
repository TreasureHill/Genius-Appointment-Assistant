const crypto = require('crypto');
const env = require('../../config/env');
const { contractError } = require('./errors');
const { pickPhrase } = require('./wordlist');

// Panel codes for an alarm monitoring contract: the passcode phrase and duress
// phrase the homeowner gives the monitoring centre, one 4-digit PIN per panel
// user and a duress PIN. Design: docs/alarm-monitoring-v2-design.md §4.1/§4.6.
//
// Owner: S2b (tests: contractCodes.test.js).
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

/**
 * Pure given rng: a passcode phrase, a distinct duress phrase, one strong PIN
 * per user and a duress PIN, all PINs distinct.
 * @param {{purchasers?: object[], users?: object[], rng?: (max: number) => number}} [a]
 * @returns {{passcode: string, duressPhrase: string, duressPin: string,
 *   pins: Array<{name: string, type: 'main'|'user', pin: string, purchaserIndex: number|null}>}}
 */
function generateCodes({ purchasers = [], users = [], rng = crypto.randomInt } = {}) {
  const holders = usersFor({ purchasers, users });
  const taken = new Set();
  const nextPin = () => {
    for (let i = 0; i < MAX_PIN_TRIES; i += 1) {
      const pin = randomPin(rng);
      if (isWeakPin(pin) || taken.has(pin)) continue;
      taken.add(pin);
      return pin;
    }
    throw new Error('could not draw a distinct PIN');
  };
  const pins = holders.map((u) => ({ ...u, pin: nextPin() }));
  const duressPin = nextPin();
  const passcode = pickPhrase(rng);
  let duressPhrase = pickPhrase(rng);
  let guard = 0;
  while (duressPhrase === passcode && guard < 100) {
    duressPhrase = pickPhrase(rng);
    guard += 1;
  }
  return { passcode, duressPhrase, duressPin, pins };
}

// Shape check before anything is encrypted: a caller bug must not store junk.
function assertCodesShape(codes) {
  const bad = (f) => contractError('validation_failed', `codes.${f} is invalid`, { field: f });
  if (!codes || typeof codes !== 'object') throw contractError('validation_failed', 'codes are required');
  for (const f of ['passcode', 'duressPhrase']) {
    if (typeof codes[f] !== 'string' || !codes[f].trim() || codes[f].length > 60) throw bad(f);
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
  duressPin: String(codes.duressPin),
  pins: codes.pins.map((p) => ({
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
  'number lot project alarm.codesVersion alarm.codesGeneratedAt alarm.codesViewedAt alarm.codesViewedBy alarm.documents.codeSheet alarm.documents.codeSheetGeneratedAt';

/**
 * Encrypt `codes` into AlarmSecret (version = contract.alarm.codesVersion + 1,
 * compare-and-set on the old version so two regenerates can't interleave) and
 * stamp the contract. A regenerate also invalidates the stored code sheet
 * (alarm.documents.codeSheet* cleared in the same CAS, the ContractDocument
 * row deleted after the box is written). Logs codes_generated (first version)
 * or codes_regenerated — never the values.
 * @param {string|object} contract id or lean contract
 * @returns {Promise<{version: number}>}
 * @throws not_found | validation_failed | invalid_state (lost the version race)
 */
async function saveCodes(contract, codes, { actor = 'system', actorName = '', regenerate = false } = {}) {
  assertCodesShape(codes);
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

  const set = { 'alarm.codesVersion': version, 'alarm.codesGeneratedAt': now, 'alarm.codesViewedAt': null, 'alarm.codesViewedBy': '' };
  const restore = {
    'alarm.codesVersion': current,
    'alarm.codesGeneratedAt': alarm.codesGeneratedAt || null,
    'alarm.codesViewedAt': alarm.codesViewedAt || null,
    'alarm.codesViewedBy': alarm.codesViewedBy || '',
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

  const meta = { version, users: codes.pins.length };
  if (invalidatesSheet) meta.codeSheetInvalidated = Boolean(docs.codeSheet) || sheetDeleted;
  await deps.logContractEvent({
    contract: c,
    type: version > 1 ? 'codes_regenerated' : 'codes_generated',
    actor,
    actorName,
    message: `Panel codes ${version > 1 ? 'regenerated' : 'generated'} (${codes.pins.length} user PIN${codes.pins.length === 1 ? '' : 's'} + duress)${
      meta.codeSheetInvalidated ? '; the stored code sheet was withdrawn' : ''
    }`,
    meta,
  });
  return { version };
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
 * @param {string|object} contract id or lean contract
 * @param {{regenerate?: boolean, actor?: string, actorName?: string, rng?: Function}} [opts]
 * @returns {Promise<{codes: object, version: number}>}
 * @throws not_found | invalid_state
 */
async function generateAndSave(contract, { regenerate = false, actor = 'system', actorName = '', rng } = {}) {
  const AlarmContract = deps.AlarmContract();
  const c = await AlarmContract.findById(idOf(contract)).select('number lot project purchasers alarm.users alarm.codesVersion').lean();
  if (!c) throw contractError('not_found', 'Contract not found');
  const version = (c.alarm && c.alarm.codesVersion) || 0;
  if (version > 0 && !regenerate) {
    throw contractError('invalid_state', 'This contract already has panel codes. Confirm regenerate to replace them (the printed code sheet becomes invalid).');
  }
  const users = c.alarm && Array.isArray(c.alarm.users) && c.alarm.users.length ? c.alarm.users : [];
  const generated = generateCodes({ purchasers: c.purchasers || [], users, ...(rng ? { rng } : {}) });
  const saved = await saveCodes(c, generated, { actor, actorName, regenerate: Boolean(regenerate) });
  if (!users.length) {
    await AlarmContract.updateOne(
      { _id: c._id, 'alarm.users.0': { $exists: false } },
      { $set: { 'alarm.users': generated.pins.map((p) => ({ name: p.name, type: p.type, purchaserIndex: p.purchaserIndex })) } }
    );
  }
  return { codes: generated, version: saved.version };
}

module.exports = {
  secretBox,
  isWeakPin,
  usersFor,
  generateCodes,
  saveCodes,
  revealCodes,
  auditCodesViewed,
  generateAndSave,
  // pure, exported for tests
  assertCodesShape,
  USER_TYPES,
  PERSON_ACTORS,
  VIA_LABEL,
  CONTRACT_CODE_FIELDS,
  _deps: deps,
};
