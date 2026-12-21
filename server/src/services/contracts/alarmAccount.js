const { contractError } = require('./errors');
const { usersFor } = require('./codes');

// Monitoring account numbers ("AK84501") and the per-contract alarm defaults
// (PIN holders, emergency call list, system details) that are filled in when
// an agreement completes. Design: docs/alarm-monitoring-v2-design.md §4.6.
//
// Owner: S2b (tests: contractCodes.test.js, contractDocuments.test.js).
//
// Invariants:
//  - the number comes from Setting.alarm.accountSeq, which is only ever $inc'd
//    (the same findOneAndUpdate pattern as AlarmContract.allocateNumber), so
//    two completions can never draw the same number
//  - assigning is a compare-and-set on an EMPTY alarm.accountNumber; a second
//    run returns the existing number with assigned:false
//  - the unique partial index on alarm.accountNumber is the last line of
//    defence (numbers imported by hand): one E11000 retry with the next
//    sequence value, then a clear error
//  - ensureAlarmDefaults only ever fills blanks: staff edits are never undone
//
// Collaborators via `deps` so the flows run in tests with no database.

const DEFAULT_PREFIX = 'AK';
const DEFAULT_DIGITS = 5;
const SYSTEM_FIELDS = ['panelModel', 'keypads', 'sensors', 'connection', 'appName'];

const deps = {
  AlarmContract: () => require('../../models/AlarmContract'),
  Setting: () => require('../../models/Setting'),
  logContractEvent: (ev) => require('./eventLogger').logContractEvent(ev),
  now: () => new Date(),
};

const plainObj = (doc) => (doc && typeof doc.toObject === 'function' ? doc.toObject() : doc);
const idOf = (c) => (c && c._id ? c._id : c);
const blank = (v) => v == null || String(v).trim() === '';

/**
 * Pure: 'AK' + zero-padded sequence → "AK84501". A sequence longer than
 * `digits` is never truncated. Prefix is trimmed and upper-cased.
 * @param {string} prefix
 * @param {number} seq
 * @param {number} [digits]
 */
function formatAccountNumber(prefix, seq, digits = DEFAULT_DIGITS) {
  const p = String(prefix == null ? DEFAULT_PREFIX : prefix).trim().toUpperCase() || DEFAULT_PREFIX;
  const n = Number(seq);
  if (!Number.isInteger(n) || n < 0) throw contractError('validation_failed', 'Account sequence must be a non-negative integer');
  const d = Number.isInteger(Number(digits)) && Number(digits) >= 1 ? Math.min(Number(digits), 12) : DEFAULT_DIGITS;
  return `${p}${String(n).padStart(d, '0')}`;
}

// Next number from the Setting counter (atomic $inc on the singleton).
async function drawAccountNumber() {
  const Setting = deps.Setting();
  await Setting.getSingleton(); // make sure the singleton exists
  const s = await Setting.findOneAndUpdate(
    { key: 'singleton' },
    { $inc: { 'alarm.accountSeq': 1 } },
    { new: true, projection: { 'alarm.accountSeq': 1, 'alarm.accountPrefix': 1, 'alarm.accountDigits': 1 } }
  ).lean();
  const alarm = (s && s.alarm) || {};
  return formatAccountNumber(alarm.accountPrefix || DEFAULT_PREFIX, alarm.accountSeq, alarm.accountDigits || DEFAULT_DIGITS);
}

/**
 * Give the contract its monitoring account number (idempotent).
 * @param {string|object} contract id or lean contract
 * @returns {Promise<{accountNumber: string, assigned: boolean}>}
 * @throws not_found | invalid_state (two consecutive duplicate numbers)
 */
async function assignAccountNumber(contract, { actor = 'system', actorName = '' } = {}) {
  const AlarmContract = deps.AlarmContract();
  const c = await AlarmContract.findById(idOf(contract)).select('number lot project alarm.accountNumber').lean();
  if (!c) throw contractError('not_found', 'Contract not found');
  const existing = c.alarm && c.alarm.accountNumber;
  if (existing) return { accountNumber: existing, assigned: false };

  let accountNumber = '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    accountNumber = await drawAccountNumber();
    try {
      const r = await AlarmContract.updateOne(
        { _id: c._id, 'alarm.accountNumber': { $in: ['', null] } },
        { $set: { 'alarm.accountNumber': accountNumber, 'alarm.accountAssignedAt': deps.now() } }
      );
      if (!r.matchedCount && !r.modifiedCount) {
        // Someone else got there first: report theirs.
        const now = await AlarmContract.findById(c._id).select('alarm.accountNumber').lean();
        return { accountNumber: (now && now.alarm && now.alarm.accountNumber) || '', assigned: false };
      }
      break;
    } catch (err) {
      // Duplicate (a hand-entered number ahead of the counter): skip it once.
      if (err && err.code === 11000 && attempt === 0) continue;
      throw err && err.code === 11000
        ? contractError('invalid_state', `Account number ${accountNumber} is already in use; check Settings → account counter`)
        : err;
    }
  }

  await deps.logContractEvent({
    contract: c,
    type: 'account_assigned',
    actor,
    actorName,
    message: `Monitoring account ${accountNumber} assigned`,
    meta: { accountNumber },
  });
  return { accountNumber, assigned: true };
}

/**
 * Pure: the $set that fills the blank alarm fields of `contract` from its
 * purchasers and Setting.alarm.install. Empty object = nothing to do.
 *  - users (PIN holders): purchasers with a name, first = main
 *  - callList: purchasers with a phone (relationship '')
 *  - system.*: install defaults (only blank fields)
 *  - installedBy: install.installerName, but only once the system IS installed
 *    (installationStatus 'installed'): a pending install must not print an
 *    installer on the code sheet / welcome packet
 *  - custom clients (clientType 'custom') get neither system.* nor
 *    installedBy: we only monitor their own panel, so the builder's install
 *    defaults would describe equipment they do not have (design v3 §1.4).
 *    The explicit clientType decides (not "no lot"): a lean read without it is
 *    a lot client (§1.1), and some callers project only purchasers + alarm.
 * @param {object} contract lean
 * @param {object} setting lean / doc
 * @returns {object}
 */
function alarmDefaultsFor(contract, setting) {
  const c = plainObj(contract) || {};
  const s = plainObj(setting) || {};
  const alarm = c.alarm || {};
  const install = (s.alarm && s.alarm.install) || {};
  const purchasers = Array.isArray(c.purchasers) ? c.purchasers : [];
  const set = {};

  if (!Array.isArray(alarm.users) || !alarm.users.length) {
    if (purchasers.some((p) => p && !blank(p.name))) {
      set['alarm.users'] = usersFor({ purchasers }).map((u) => ({ name: u.name, type: u.type, purchaserIndex: u.purchaserIndex }));
    }
  }
  if (!Array.isArray(alarm.callList) || !alarm.callList.length) {
    const list = purchasers
      .filter((p) => p && !blank(p.name) && !blank(p.phone))
      .map((p) => ({ name: String(p.name).trim().slice(0, 80), relationship: '', phone: String(p.phone).trim().slice(0, 40) }));
    if (list.length) set['alarm.callList'] = list;
  }
  if (c.clientType === 'custom') return set;
  const system = alarm.system || {};
  for (const k of SYSTEM_FIELDS) {
    if (blank(system[k]) && !blank(install[k])) set[`alarm.system.${k}`] = String(install[k]).trim().slice(0, 120);
  }
  if (alarm.installationStatus === 'installed' && blank(alarm.installedBy) && !blank(install.installerName)) {
    set['alarm.installedBy'] = String(install.installerName).trim().slice(0, 80);
  }
  return set;
}

/**
 * Fill the blank alarm fields of a contract (see alarmDefaultsFor).
 * @param {string|object} contract id or lean contract
 * @param {object} [setting] Setting doc / lean (loaded when omitted)
 * @returns {Promise<{filled: string[]}>}
 */
async function ensureAlarmDefaults(contract, setting) {
  const AlarmContract = deps.AlarmContract();
  // clientType: alarmDefaultsFor skips the install defaults for custom clients.
  const c = await AlarmContract.findById(idOf(contract)).select('purchasers alarm clientType').lean();
  if (!c) throw contractError('not_found', 'Contract not found');
  const s = setting || (await deps.Setting().getSingleton());
  const set = alarmDefaultsFor(c, s);
  const filled = Object.keys(set);
  if (filled.length) await AlarmContract.updateOne({ _id: c._id }, { $set: set });
  return { filled };
}

module.exports = {
  formatAccountNumber,
  assignAccountNumber,
  ensureAlarmDefaults,
  // pure, exported for tests
  alarmDefaultsFor,
  SYSTEM_FIELDS,
  _deps: deps,
};
