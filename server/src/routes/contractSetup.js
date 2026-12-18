// Monitoring setup: emergency contacts, codes and notes for responders
// (docs/clients-portal-design.md §4). Two things live here:
//
//  1. The staff routes (§4.4), mounted by index.js under /api/contracts,
//     before routes/contracts.js and behind the same monitoring guards as
//     every /api/contracts path. Route-level paths only (/:id/setup…,
//     /:id/requests…, two PDFs): a router-level middleware or a catch-all
//     here would shadow routes/contracts.js (contractAccess.test.js mirrors
//     this route table).
//  2. The setup rules both sides share, exported as `router.setup`: the
//     effective status, what is open and masked, the saves (contacts, codes,
//     notes), the homeowner's submit, security notices and setup reminders.
//     routes/portal.js (the homeowner's side, §4.3) and
//     workers/paymentReminderWorker (§4.5) call them, so the portal, staff
//     screens and reminders can never disagree about a contract's setup.
//
// Rules worth knowing:
//  - The status is stored explicitly once anyone saves. A contract that never
//    had one reads as 'not_started' when it was signed after the feature went
//    live (Setting.alarm.setupFeatureStartedAt), else 'legacy'
//    (effectiveSetupStatus). Reminders only ever go to explicit statuses.
//  - Setup is open on a current, signed, running agreement (awaiting_payment
//    | active | past_due | unpaid) whose secrets were not purged (§4.7).
//  - Validation is setupRules (the same rules the screens run). Errors answer
//    400 validation_failed with `field` (the first) and `problems` (all).
//  - Codes are written by codes.replaceCodes (encrypted box, never logged);
//    staff saves record codesSource 'staff', the homeowner's 'homeowner'.
//  - A staff save of contacts or codes that leaves the setup complete (codes
//    set and at least one contact) submits it for the homeowner (submittedBy
//    'staff:<name>') and emails setup_received (variant entered_by_staff,
//    asking them to review). Any change after a submission sets pendingSync
//    until staff mark it synced with the monitoring centre; homeowner changes
//    after a submission also send a minimal admin alert.
//  - Nothing here ever puts a code value, a contact's details or the notes in
//    an event, an email or an error message: events carry counts and kinds.
//
// Collaborators are reached through `deps` (models, services, clock) so the
// routes and helpers run in tests with no database (contractSetupRoutes.test.js).
const express = require('express');
const mongoose = require('mongoose');
const { contractError, httpErrorFor } = require('../services/contracts/errors');
const setupRules = require('../services/contracts/setupRules');
const { isCustomClient } = require('../services/contracts/clientLabel');

const router = express.Router();

const deps = {
  AlarmContract: () => require('../models/AlarmContract'),
  ContractEvent: () => require('../models/ContractEvent'),
  PortalUser: () => require('../models/PortalUser'),
  getSetting: () => require('../models/Setting').getSingleton(),
  codes: () => require('../services/contracts/codes'),
  emails: () => require('../services/contracts/emails'),
  portalTokens: () => require('../services/contracts/portalTokens'),
  contractDocuments: () => require('../services/contracts/contractDocuments'),
  logContractEvent: (ev) => require('../services/contracts/eventLogger').logContractEvent(ev),
  now: () => new Date(),
};

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

// Signed and running: the statuses under which setup is open (§4.3).
const SIGNED_LIVE = Object.freeze(['awaiting_payment', 'active', 'past_due', 'unpaid']);
const SETUP_STATUS_LABEL = Object.freeze({
  not_started: 'Not started',
  in_progress: 'In progress',
  submitted: 'Submitted',
  needs_confirmation: 'Needs confirmation',
  legacy: 'Set up before the portal',
});
// After a submission the homeowner sees contacts (and notes: a gate code is
// as sensitive as a phone number) masked until they enter their password.
const MASKED_STATUSES = Object.freeze(['submitted', 'needs_confirmation']);
// The statuses a setup reminder may go to (§4.5).
const REMINDER_STATUSES = Object.freeze(['not_started', 'in_progress', 'needs_confirmation']);
// "Send us a message" (§5.2). agreement_correction is written by the signing
// page (routes/portalSign.js); it is listed so staff see a proper label.
const REQUEST_TYPES = Object.freeze({
  question: 'Question',
  update_details: 'Update my details',
  service_visit: 'Service visit',
  system_test: 'Put my system on test',
});
const REQUEST_LABELS = Object.freeze({ ...REQUEST_TYPES, agreement_correction: 'Agreement correction' });
// A security notice per contract and kind at most this often (a homeowner
// fixing three contacts in a row gets one email, not three).
const NOTICE_THROTTLE_MS = 10 * 60 * 1000;
// Opening the staff setup view logs contacts_viewed at most this often per
// staff user and contract.
const VIEW_AUDIT_MS = 15 * 60 * 1000;

const S = (v) => (v == null ? '' : String(v));
const idOf = (v) => String((v && v._id) || v || '');
const isObjectId = (v) => /^[a-f0-9]{24}$/i.test(S(v)) && mongoose.Types.ObjectId.isValid(S(v));
const plainOf = (v) => (v && typeof v.toObject === 'function' ? v.toObject() : v);
const alarmOf = (c) => (c && c.alarm) || {};
const setupOf = (c) => alarmOf(c).setup || {};
const who = (req) => (req.user && req.user.username) || '';
const clientMeta = (req) => ({ ip: S(req.ip).slice(0, 64), userAgent: S(req.get && req.get('user-agent')).slice(0, 200) });

// Bounded "last time" map (audit throttles): the oldest key goes first.
function rememberAt(map, key, at, max = 5000) {
  map.delete(key);
  map.set(key, at);
  while (map.size > max) map.delete(map.keys().next().value);
}

// ---------------------------------------------------------------------------
// Pure rules
// ---------------------------------------------------------------------------

/**
 * The setup status a contract is in (pure): the stored one, else
 * 'not_started' for a contract signed after Setting.alarm.setupFeatureStartedAt,
 * 'legacy' for one signed before it (or with no start recorded), '' when it
 * is not signed at all.
 * @param {object} c lean contract
 * @param {object} [setting]
 * @returns {''|'legacy'|'not_started'|'in_progress'|'submitted'|'needs_confirmation'}
 */
function effectiveSetupStatus(c, setting) {
  const stored = S(setupOf(c).status);
  if (stored) return stored;
  if (!c || !c.signedAt) return '';
  const started = setting && setting.alarm && setting.alarm.setupFeatureStartedAt;
  if (started && new Date(c.signedAt).getTime() >= new Date(started).getTime()) return 'not_started';
  return 'legacy';
}

/**
 * Codes Start again carried over from the previous agreement and nobody has
 * changed since (pure; R4-14): still the copied version 1, drawn no later
 * than this agreement was made (a fresh draw on the draft is newer, and any
 * save moves the version on). copiedAt = when this agreement was made (the
 * copy happens with it); setAt = when they were set on the previous one.
 * @param {object} c lean contract
 * @returns {null|{copiedAt: Date, setAt: Date|null}}
 */
function codesCopy(c) {
  const a = alarmOf(c);
  const day = (v) => {
    const d = v ? new Date(v) : null;
    return d && !Number.isNaN(d.getTime()) ? d : null;
  };
  const drawn = day(a.codesGeneratedAt);
  const made = day(c && c.createdAt);
  if (!c || !c.regeneratedFrom || Number(a.codesVersion) !== 1 || !drawn || !made || drawn.getTime() > made.getTime()) return null;
  return { copiedAt: made, setAt: day(setupOf(c).codesUpdatedAt) || drawn };
}

/** Can contacts, codes and notes be changed? (pure) Current, signed, running, not purged. */
function isSetupOpen(c) {
  return Boolean(c) && c.isCurrent !== false && SIGNED_LIVE.includes(c.status) && !setupOf(c).purgedAt;
}

/**
 * Keypad PINs are part of the setup unless this is a custom (monitoring-only)
 * client whose panel we do not program (Setting.alarm.programCustomPanels).
 * @returns {boolean}
 */
function pinsRequiredFor(c, setting) {
  return !isCustomClient(c) || Boolean(setting && setting.alarm && setting.alarm.programCustomPanels === true);
}

/**
 * The status after a save (pure). A homeowner save moves a setup that was
 * not started (or never recorded, or legacy) to in_progress and leaves the
 * others alone: a submitted setup stays submitted (and pends a sync); a
 * needs_confirmation one waits for the homeowner's submit. A staff save of
 * contacts or codes that leaves the setup complete submits it.
 * @param {string} current effective status
 * @param {{by: 'homeowner'|'staff', complete?: boolean, kind?: 'contacts'|'codes'|'notes'}} o
 * @returns {string}
 */
function statusAfterSave(current, { by, complete = false, kind = 'contacts' } = {}) {
  const now = S(current);
  if (by === 'staff') {
    if (kind !== 'notes' && complete && now !== 'submitted') return 'submitted';
    if (kind === 'notes') return now;
  }
  if (['', 'legacy', 'not_started'].includes(now)) return 'in_progress';
  return now;
}

/** Are contacts (and notes) masked for the homeowner in this status? (pure) */
function isMaskedStatus(status) {
  return MASKED_STATUSES.includes(S(status));
}

/** Contacts as the screens show them (pure); masked = phone / email reduced to their last digits / first letter. */
function contactsFor(c, { masked = false } = {}) {
  const list = Array.isArray(alarmOf(c).callList) ? alarmOf(c).callList : [];
  return list.map((r) => {
    const row = r || {};
    return {
      name: S(row.name),
      relationship: S(row.relationship),
      phone: masked ? setupRules.maskPhone(row.phone) : S(row.phone),
      email: masked ? setupRules.maskEmail(row.email) : S(row.email),
      hasKeys: row.hasKeys === true,
    };
  });
}

/**
 * Is the code sheet on offer to the homeowner? (pure, §4.6) Codes set and
 * readable territory (not purged), an account number, a running current
 * agreement, and: homeowner codes once the setup is submitted (whatever
 * codeSheetInPortal says), generated or staff codes only when
 * Setting.alarm.codeSheetInPortal is on.
 * @returns {{available: boolean, reason: string}}
 */
function codeSheetOffer(c, setting) {
  const alarm = alarmOf(c);
  const status = effectiveSetupStatus(c, setting);
  if (!(Number(alarm.codesVersion) > 0) || setupOf(c).purgedAt) return { available: false, reason: 'no_codes' };
  if (!S(alarm.accountNumber).trim()) return { available: false, reason: 'no_account_number' };
  if (c.isCurrent === false || !SIGNED_LIVE.includes(c.status)) return { available: false, reason: 'not_running' };
  if (alarm.codesSource === 'homeowner') {
    return status === 'submitted' ? { available: true, reason: '' } : { available: false, reason: 'not_submitted' };
  }
  const on = Boolean(setting && setting.alarm && setting.alarm.codeSheetInPortal === true);
  return on ? { available: true, reason: '' } : { available: false, reason: 'staff_only' };
}

// validation_failed with every problem (first field on top for old clients).
function validationError(errors, fallback = 'Check the highlighted fields') {
  const problems = setupRules.problemsOf(errors);
  const first = problems[0] || { field: '', message: fallback };
  return contractError('validation_failed', first.message || fallback, { field: first.field, problems });
}

const closedError = () =>
  contractError('invalid_state', 'Contacts and codes can only be changed while the agreement is signed and running');

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

async function loadSetting() {
  try {
    return plainOf(await deps.getSetting());
  } catch (err) {
    console.warn('[contracts] setup: settings unavailable', err.message);
    return null;
  }
}

async function loadContract(id) {
  if (!isObjectId(id)) throw contractError('not_found', 'Contract not found');
  const c = await deps.AlarmContract().findById(String(id)).lean();
  if (!c) throw contractError('not_found', 'Contract not found');
  return c;
}

// The portal accounts linked to a contract (disabled ones left out).
async function portalUsersOf(c) {
  const list = await deps.PortalUser().find({ contracts: c._id, disabled: { $ne: true } }).lean();
  return Array.isArray(list) ? list : [];
}

/**
 * Everything the setup screens show (§4.3 GET …/setup; the staff view adds
 * the bookkeeping). Reads the code flags (never the values).
 * @param {object} c lean contract
 * @param {{setting?: object, audience?: 'homeowner'|'staff', revealedUntil?: Date|null}} [o]
 *   revealedUntil: the homeowner's 10-minute window after entering their
 *   password (contacts and notes shown in full until then)
 * @returns {Promise<object>}
 */
async function setupView(c, { setting = null, audience = 'homeowner', revealedUntil = null } = {}) {
  const alarm = alarmOf(c);
  const setup = setupOf(c);
  const status = effectiveSetupStatus(c, setting);
  const open = isSetupOpen(c);
  const purged = Boolean(setup.purgedAt);
  const now = deps.now();
  const windowOpen = Boolean(revealedUntil && new Date(revealedUntil).getTime() > now.getTime());
  const masked = audience === 'homeowner' && isMaskedStatus(status) && !windowOpen;
  const noCodes = { set: false, version: 0, updatedAt: null, hasPasscode: false, hasDuressPhrase: false, hasDuressPin: false, pins: [], unreadable: false };
  const flags = purged || !(Number(alarm.codesVersion) > 0) ? noCodes : await deps.codes().codesFlags(c);
  const notes = S(setup.notes);
  const view = {
    contractId: idOf(c),
    number: S(c.number),
    status,
    statusLabel: SETUP_STATUS_LABEL[status] || '',
    open,
    canEdit: open,
    masked,
    editableUntil: audience === 'homeowner' && windowOpen ? new Date(revealedUntil) : null,
    pinsRequired: pinsRequiredFor(c, setting),
    limits: setupRules.LIMITS,
    contacts: purged ? [] : contactsFor(c, { masked }),
    contactsCount: purged ? 0 : (Array.isArray(alarm.callList) ? alarm.callList.length : 0),
    consent: { given: Boolean(setup.contactsConsentAt), at: setup.contactsConsentAt || null },
    notes: masked || purged ? null : notes,
    hasNotes: Boolean(notes.trim()),
    codes: {
      ...flags,
      source: S(alarm.codesSource),
      // Changing codes that exist asks for the current password (§4.3).
      changeNeedsPassword: Boolean(flags.set),
    },
    codeSheet: { ...codeSheetOffer(c, setting), verbalOption: true },
    contactsUpdatedAt: setup.contactsUpdatedAt || null,
    codesUpdatedAt: setup.codesUpdatedAt || null,
    submittedAt: setup.submittedAt || null,
    pendingSync: Boolean(setup.pendingSync),
    syncedAt: setup.syncedAt || null,
    purged,
    purgedAt: setup.purgedAt || null,
    // What the client-side copy of setupRules needs for the live PIN rules:
    // the names a code word may not be and the PINs that are excluded. The
    // homeowner gets the street number and their contacts' phone endings
    // (already on their screen), not a co-buyer's: the server's own check on
    // save still refuses those.
    ruleContext: {
      purchaserNames: (c.purchasers || []).map((p) => S(p && p.name)).filter(Boolean),
      exclude: [
        ...setupRules.excludeSetFor(audience === 'staff' ? c : { alarm: { callList: purged ? [] : alarm.callList }, property: c.property }),
      ].sort(),
    },
  };
  if (audience === 'staff') {
    const copy = flags.set ? codesCopy(c) : null;
    if (copy) view.codes = { ...view.codes, copiedAt: copy.copiedAt, setAt: copy.setAt };
    Object.assign(view, {
      submittedBy: S(setup.submittedBy),
      syncedBy: S(setup.syncedBy),
      consent: { ...view.consent, by: S(setup.contactsConsentBy) },
      reminderCount: Number(setup.reminderCount) || 0,
      lastReminderAt: setup.lastReminderAt || null,
      codesViewedAt: alarm.codesViewedAt || null,
      codesViewedBy: S(alarm.codesViewedBy),
      openRequests: Number((c.portal && c.portal.openRequests) || 0),
    });
  }
  return view;
}

// ---------------------------------------------------------------------------
// Writes shared by the portal and the staff routes
// ---------------------------------------------------------------------------

// The $set for a status move (plus the bookkeeping that goes with it).
function statusSet(set, { from, to, by, actorName, now }) {
  if (to && to !== from) set['alarm.setup.status'] = to;
  if (to === 'submitted') {
    // Anything that changes a submitted setup has to reach the monitoring
    // centre again; a staff submission is new to them too.
    set['alarm.setup.pendingSync'] = true;
    if (from !== 'submitted') {
      set['alarm.setup.submittedAt'] = now;
      set['alarm.setup.submittedBy'] = by === 'staff' ? `staff:${actorName || 'staff'}` : actorName;
    }
  }
  return set;
}

async function adminAlert(c, { alertKind, title }) {
  try {
    await deps.emails().sendAdminAlert({ contract: c, alertKind, title, minimal: true });
  } catch (err) {
    console.warn('[contracts] setup alert not sent', String(c && c._id), err.message);
  }
}

// After a homeowner change to a submitted setup: one minimal alert.
async function afterSubmittedChange(c, { by, what }) {
  if (by !== 'homeowner') return;
  await adminAlert(c, { alertKind: 'setup_changed', title: `Monitoring setup changed after submission (${what}) — sync it with the monitoring centre` });
}

// A staff save just completed the setup: history line + the review email.
async function afterStaffSubmit(c, { actorName, now }) {
  const contacts = Array.isArray(alarmOf(c).callList) ? alarmOf(c).callList.length : 0;
  await deps.logContractEvent({
    contract: c,
    type: 'setup_submitted',
    actor: 'user',
    actorName,
    message: 'Monitoring setup entered by staff; the homeowner is asked to review it',
    meta: { by: 'staff', contacts },
  });
  try {
    await deps.emails().sendContractEmail({
      contract: c,
      kind: 'setup_received',
      data: { submittedAt: now, confirmed: false, variant: 'entered_by_staff', enteredByStaff: true },
      actor: 'user',
      actorName,
    });
  } catch (err) {
    console.warn('[contracts] setup_received (staff) not sent', String(c._id), err.message);
  }
}

const noticeSentAt = new Map();

/**
 * security_notice (personal, never a value) to every portal account of the
 * contract: codes or contacts changed by the homeowner (§5.2). At most one
 * per contract and kind every 10 minutes. Never throws.
 * @param {object} c lean contract
 * @param {'codes'|'contacts'} what
 * @returns {Promise<number>} emails sent
 */
async function notifySecurity(c, what, { actorName = '' } = {}) {
  const key = `${idOf(c)}:${what}`;
  const now = deps.now();
  const last = noticeSentAt.get(key);
  if (last && now.getTime() - last < NOTICE_THROTTLE_MS) return 0;
  rememberAt(noticeSentAt, key, now.getTime());
  let sent = 0;
  try {
    const users = await portalUsersOf(c);
    for (const u of users) {
      if (!S(u.email).trim()) continue;
      const r = await deps.emails().sendContractEmail({
        contract: c,
        kind: 'security_notice',
        to: u.email,
        data: { what, at: now, recipientName: S(u.name) },
        actor: 'homeowner',
        actorName,
      });
      if (r && r.ok) sent += 1;
    }
  } catch (err) {
    console.warn('[contracts] security notice not sent', idOf(c), what, err.message);
  }
  return sent;
}

/**
 * Save the emergency contacts (homeowner or staff). The homeowner must
 * confirm their contacts agreed to be called (consent: true, stored with
 * who and when); staff may record it. Logs setup_contacts_saved with counts.
 * @param {object} c lean contract
 * @param {Array<object>} list contacts in call order
 * @param {{by: 'homeowner'|'staff', actorName?: string, consent?: boolean, setting?: object, meta?: object}} o
 * @returns {Promise<{status: string, submittedNow: boolean, replaced: boolean}>}
 * @throws invalid_state (setup closed) | consent_required | validation_failed
 */
async function saveContacts(c, list, { by, actorName = '', consent, setting = null, meta = {} } = {}) {
  if (!isSetupOpen(c)) throw closedError();
  const r = setupRules.validateContacts(list);
  if (!r.ok) throw validationError(r.errors);
  if (by === 'homeowner' && consent !== true) {
    throw contractError('consent_required', setupRules.MESSAGES.consent, { field: 'consent' });
  }
  const now = deps.now();
  const before = Array.isArray(alarmOf(c).callList) ? alarmOf(c).callList : [];
  const from = effectiveSetupStatus(c, setting);
  const complete = Number(alarmOf(c).codesVersion) > 0 && r.value.length >= setupRules.MIN_CONTACTS;
  const to = statusAfterSave(from, { by, complete, kind: 'contacts' });
  const set = { 'alarm.callList': r.value, 'alarm.setup.contactsUpdatedAt': now };
  if (consent === true) {
    set['alarm.setup.contactsConsentAt'] = now;
    set['alarm.setup.contactsConsentBy'] = by === 'staff' ? `staff:${actorName || 'staff'}` : actorName;
  }
  statusSet(set, { from, to, by, actorName, now });
  await deps.AlarmContract().updateOne({ _id: c._id }, { $set: set });
  const fresh = { ...c, alarm: { ...alarmOf(c), callList: r.value, setup: { ...setupOf(c), status: to } } };
  await deps.logContractEvent({
    contract: c,
    type: 'setup_contacts_saved',
    actor: by === 'staff' ? 'user' : 'homeowner',
    actorName,
    message: `Emergency contacts ${before.length ? 'updated' : 'added'} ${by === 'staff' ? 'by staff' : 'by the homeowner'} (${r.value.length} contact${r.value.length === 1 ? '' : 's'})`,
    meta: { ...(meta || {}), by, contacts: r.value.length, previous: before.length, consent: consent === true },
  });
  const submittedNow = by === 'staff' && to === 'submitted' && from !== 'submitted';
  if (submittedNow) await afterStaffSubmit(fresh, { actorName, now });
  if (from === 'submitted') await afterSubmittedChange(c, { by, what: 'contacts' });
  if (by === 'homeowner' && before.length) await notifySecurity(c, 'contacts', { actorName });
  return { status: to, submittedNow, replaced: before.length > 0 };
}

/**
 * Save codes typed in by the homeowner or staff: setupRules.validateCodes
 * (names, exclusions, weak PINs; no PINs for monitoring-only custom clients),
 * then codes.replaceCodes (version + 1, stored sheet withdrawn,
 * setup_codes_saved logged without values).
 * @param {object} c lean contract
 * @param {object} input {passcode, duressPhrase, duressPin, pins}
 * @param {{by: 'homeowner'|'staff', actorName?: string, setting?: object, meta?: object}} o
 * @returns {Promise<{status: string, version: number, submittedNow: boolean, replaced: boolean}>}
 * @throws invalid_state | validation_failed
 */
async function saveCodes(c, input, { by, actorName = '', setting = null, meta = {} } = {}) {
  if (!isSetupOpen(c)) throw closedError();
  const pinsRequired = pinsRequiredFor(c, setting);
  const alarm = alarmOf(c);
  const r = setupRules.validateCodes(input, { purchasers: c.purchasers, contacts: alarm.callList, property: c.property, pinsRequired });
  if (!r.ok) throw validationError(r.errors);
  const had = Number(alarm.codesVersion) > 0;
  const saved = await deps.codes().replaceCodes(c, r.value, {
    actor: by === 'staff' ? 'user' : 'homeowner',
    actorName,
    source: by === 'staff' ? 'staff' : 'homeowner',
    pinsRequired,
    meta,
  });
  const now = deps.now();
  const from = effectiveSetupStatus(c, setting);
  const contacts = Array.isArray(alarm.callList) ? alarm.callList.length : 0;
  const to = statusAfterSave(from, { by, complete: contacts >= setupRules.MIN_CONTACTS, kind: 'codes' });
  const set = statusSet({}, { from, to, by, actorName, now });
  if (Object.keys(set).length) await deps.AlarmContract().updateOne({ _id: c._id }, { $set: set });
  const fresh = { ...c, alarm: { ...alarm, codesVersion: saved.version, setup: { ...setupOf(c), status: to } } };
  const submittedNow = by === 'staff' && to === 'submitted' && from !== 'submitted';
  if (submittedNow) await afterStaffSubmit(fresh, { actorName, now });
  if (from === 'submitted') await afterSubmittedChange(c, { by, what: 'codes' });
  if (by === 'homeowner' && had) await notifySecurity(c, 'codes', { actorName });
  return { status: to, version: saved.version, submittedNow, replaced: had };
}

/**
 * Save the notes for responders (pets, gate code …, ≤ 500 characters).
 * Staff notes never move the status; the homeowner's start the setup.
 * @returns {Promise<{status: string}>}
 * @throws invalid_state | validation_failed
 */
async function saveNotes(c, notes, { by, actorName = '', setting = null, meta = {} } = {}) {
  if (!isSetupOpen(c)) throw closedError();
  if (notes != null && typeof notes !== 'string') throw validationError({ notes: 'Notes must be text' });
  const r = setupRules.validateNotes(notes);
  if (!r.ok) throw validationError(r.errors);
  const now = deps.now();
  const from = effectiveSetupStatus(c, setting);
  const to = statusAfterSave(from, { by, kind: 'notes' });
  const set = statusSet({ 'alarm.setup.notes': r.value }, { from, to, by, actorName, now });
  await deps.AlarmContract().updateOne({ _id: c._id }, { $set: set });
  await deps.logContractEvent({
    contract: c,
    type: 'setup_notes_saved',
    actor: by === 'staff' ? 'user' : 'homeowner',
    actorName,
    message: `Notes for responders ${r.value ? 'updated' : 'cleared'} ${by === 'staff' ? 'by staff' : 'by the homeowner'}`,
    meta: { ...(meta || {}), by, length: r.value.length },
  });
  if (from === 'submitted') await afterSubmittedChange(c, { by, what: 'notes' });
  return { status: to };
}

/**
 * The homeowner's "Submit" (§4.3): at least one contact, codes, and the
 * contacts' consent (recorded now when `consent` is true and none is on
 * file). From needs_confirmation (a restart that kept the setup) it confirms.
 * Sets submitted + pendingSync, emails setup_received to the signers and
 * sends a minimal admin alert. Submitting again is a no-op.
 * @param {object} c lean contract
 * @param {{actorName: string, consent?: boolean, setting?: object, meta?: object}} o
 * @returns {Promise<{status: 'submitted', confirmed: boolean, alreadySubmitted: boolean, submittedAt: Date}>}
 * @throws invalid_state | validation_failed | consent_required
 */
async function submitSetup(c, { actorName = '', consent, setting = null, meta = {} } = {}) {
  if (!isSetupOpen(c)) throw closedError();
  const alarm = alarmOf(c);
  const setup = setupOf(c);
  const from = effectiveSetupStatus(c, setting);
  if (from === 'submitted') return { status: 'submitted', confirmed: false, alreadySubmitted: true, submittedAt: setup.submittedAt || null };
  const errors = {};
  const contacts = Array.isArray(alarm.callList) ? alarm.callList.length : 0;
  if (contacts < setupRules.MIN_CONTACTS) errors.contacts = setupRules.MESSAGES.contactsMin;
  if (!(Number(alarm.codesVersion) > 0)) errors.codes = 'Choose your passcode and duress word first';
  if (Object.keys(errors).length) throw validationError(errors);
  const now = deps.now();
  const set = {
    'alarm.setup.status': 'submitted',
    'alarm.setup.submittedAt': now,
    'alarm.setup.submittedBy': actorName,
    'alarm.setup.pendingSync': true,
  };
  if (!setup.contactsConsentAt) {
    if (consent !== true) throw contractError('consent_required', setupRules.MESSAGES.consent, { field: 'consent' });
    set['alarm.setup.contactsConsentAt'] = now;
    set['alarm.setup.contactsConsentBy'] = actorName;
  }
  // One submission wins a double click: the filter refuses a second flip.
  const r = await deps.AlarmContract().updateOne({ _id: c._id, 'alarm.setup.status': { $ne: 'submitted' } }, { $set: set });
  if (!(r && (r.modifiedCount || r.matchedCount))) {
    return { status: 'submitted', confirmed: false, alreadySubmitted: true, submittedAt: setup.submittedAt || now };
  }
  const confirmed = from === 'needs_confirmation';
  await deps.logContractEvent({
    contract: c,
    type: confirmed ? 'setup_confirmed' : 'setup_submitted',
    actor: 'homeowner',
    actorName,
    message: confirmed ? 'Monitoring setup confirmed by the homeowner' : `Monitoring setup submitted by the homeowner (${contacts} contact${contacts === 1 ? '' : 's'})`,
    meta: { ...(meta || {}), contacts },
  });
  try {
    await deps.emails().sendContractEmail({
      contract: c,
      kind: 'setup_received',
      data: { submittedAt: now, confirmed },
      actor: 'homeowner',
      actorName,
    });
  } catch (err) {
    console.warn('[contracts] setup_received not sent', idOf(c), err.message);
  }
  await adminAlert(c, {
    alertKind: 'setup_submitted',
    title: confirmed ? 'Monitoring setup confirmed by the homeowner — sync it with the monitoring centre' : 'Monitoring setup submitted by the homeowner — sync it with the monitoring centre',
  });
  return { status: 'submitted', confirmed, alreadySubmitted: false, submittedAt: now };
}

/**
 * setup_reminder (personal) to every portal account of the contract (§4.5):
 * an account with a password gets the setup link, one without gets a fresh
 * set-password link that continues to /portal/setup?contract=<id>
 * (portalTokens.inviteUrlFor). Creates the portal accounts when none exist
 * yet. Never throws for a failed send.
 * @param {object} c lean contract
 * @param {{reminderNumber?: number, force?: boolean, actor?: string, actorName?: string, only?: object}} [o]
 *   only: one PortalUser (the portal's "email me a link")
 * @returns {Promise<{sent: number, results: Array<{email: string, ok: boolean, error?: string, skipped?: string}>}>}
 */
async function sendSetupReminders(c, { reminderNumber = 1, force = false, actor = 'reminder_worker', actorName = '', only = null } = {}) {
  let users = only ? [only] : await portalUsersOf(c);
  if (!only && !users.length) {
    try {
      users = (await deps.portalTokens().upsertPortalUsersForContract(c)).map(plainOf).filter((u) => u && !u.disabled);
    } catch (err) {
      console.warn('[contracts] setup reminder: portal accounts not created', idOf(c), err.message);
    }
  }
  const results = [];
  const emails = deps.emails();
  for (const u of users) {
    if (!u || !S(u.email).trim()) continue;
    try {
      const hasPassword = Boolean(u.passwordHash);
      const data = { reminderNumber, hasPassword, recipientName: S(u.name) };
      if (!hasPassword) data.actionUrl = await deps.portalTokens().inviteUrlFor(u, { next: `/setup?contract=${idOf(c)}` });
      const r = await emails.sendContractEmail({ contract: c, kind: 'setup_reminder', to: u.email, data, force, actor, actorName });
      // `skipped` (switched off, mailer not configured …) is kept apart from
      // a real failure: the reminder worker gives its slot back on either,
      // but reports them differently.
      results.push(
        r && r.ok
          ? { email: u.email, ok: true }
          : { email: u.email, ok: false, error: (r && (r.error || r.skipped)) || 'send_failed', ...(r && r.skipped ? { skipped: S(r.skipped) } : {}) }
      );
    } catch (err) {
      results.push({ email: u.email, ok: false, error: err.message });
    }
  }
  return { sent: results.filter((r) => r.ok).length, results };
}

// ---------------------------------------------------------------------------
// Staff routes
// ---------------------------------------------------------------------------

// Codes this router answers that services/contracts/errors.js does not know.
// (routes/portal.js answers through the same map.)
const LOCAL_ERROR_HTTP = Object.freeze({
  consent_required: 400,
  wrong_password: 400,
  password_required: 403,
  reauth_required: 403,
  link_not_needed: 409,
  rate_limited: 429,
  request_failed: 500,
});
const ERROR_EXTRA_FIELDS = Object.freeze(['field', 'problems', 'retryAfter', 'next']);

/**
 * { status, body } for any error (pure): this module's codes with their
 * extra fields, else errors.httpErrorFor.
 */
function errorResponse(err) {
  const code = err && err.code;
  if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(LOCAL_ERROR_HTTP, code)) {
    const body = { error: code, message: err.message || code };
    for (const k of ERROR_EXTRA_FIELDS) if (err[k] !== undefined) body[k] = err[k];
    return { status: LOCAL_ERROR_HTTP[code], body };
  }
  return httpErrorFor(err);
}

const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (res.headersSent) return res.destroy();
    const { status, body } = errorResponse(err);
    if (status >= 500) console.error('[contracts]', body.error, err && err.message);
    // A 429 (the staff reveal budget) says when to come back in the header
    // too, in seconds (A7).
    if (status === 429 && Number(body.retryAfter) > 0) res.set('Retry-After', String(Math.ceil(Number(body.retryAfter))));
    return res.status(status).json(body);
  }
};

const viewAuditAt = new Map();

// Requests another site started in a staff member's browser (a link or a
// redirect: the staff cookie is SameSite=Lax, so it rides along on a
// top-level GET) never reach a read that shows contacts or codes and writes
// an audit entry in that person's name. Browsers say where a request came
// from in Sec-Fetch-Site; same-origin, same-site, none (typed, bookmarked)
// and an absent header (older browsers, scripts) pass.
function noCrossSite(req, res, next) {
  const site = S(req.get && req.get('sec-fetch-site')).toLowerCase();
  if (site === 'cross-site') {
    return res.status(403).json({ error: 'forbidden', message: 'Open this page from the app itself, not from a link on another site.' });
  }
  return next();
}

// Staff reveals of codes (the reveal and both staff code sheets) share one
// budget per staff user: STAFF_REVEAL_MAX an hour, then 429 before anything
// is decrypted. One user reaching the codes of more than
// STAFF_REVEAL_ALERT_AFTER different agreements within the hour alerts the
// admins (minimal, at most once an hour per user). In memory: one process.
const STAFF_REVEAL_WINDOW_MS = 60 * 60 * 1000;
const STAFF_REVEAL_MAX = 30;
const STAFF_REVEAL_ALERT_AFTER = 5;
const staffReveals = new Map();
const staffRevealAlertAt = new Map();

/**
 * Take one staff reveal from the user's hourly budget.
 * @param {string} user staff user id (else username)
 * @param {string} contractId
 * @param {Date} now
 * @returns {{ok: boolean, retryAfter?: number, contracts: number, alert: boolean}}
 */
function takeStaffReveal(user, contractId, now) {
  const t = now.getTime();
  const key = S(user) || 'unknown';
  const recent = (staffReveals.get(key) || []).filter((r) => t - r.at < STAFF_REVEAL_WINDOW_MS);
  if (recent.length >= STAFF_REVEAL_MAX) {
    rememberAt(staffReveals, key, recent);
    const retryAfter = Math.max(1, Math.ceil((recent[0].at + STAFF_REVEAL_WINDOW_MS - t) / 1000));
    return { ok: false, retryAfter, contracts: new Set(recent.map((r) => r.contract)).size, alert: false };
  }
  recent.push({ at: t, contract: S(contractId) });
  rememberAt(staffReveals, key, recent);
  const contracts = new Set(recent.map((r) => r.contract)).size;
  const lastAlert = staffRevealAlertAt.get(key);
  const alert = contracts > STAFF_REVEAL_ALERT_AFTER && !(lastAlert && t - lastAlert < STAFF_REVEAL_WINDOW_MS);
  if (alert) rememberAt(staffRevealAlertAt, key, t);
  return { ok: true, contracts, alert };
}

/**
 * Before a staff reveal or code sheet: one from the user's hourly budget
 * (rate_limited 429 with retryAfter once it is spent), and the admin alert
 * when this user has now reached the codes of more than 5 agreements in the
 * hour. Exported (router.setup) for the reveal in routes/contracts.js.
 * @param {object} req
 * @param {object} c the contract about to be revealed
 */
async function guardStaffReveal(req, c) {
  const u = req.user || {};
  const take = takeStaffReveal(S(u.id || u._id || u.username), idOf(c), deps.now());
  if (!take.ok) {
    const minutes = Math.max(1, Math.ceil(take.retryAfter / 60));
    throw contractError('rate_limited', `You have opened alarm codes many times in the last hour. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`, {
      retryAfter: take.retryAfter,
    });
  }
  if (take.alert) {
    await adminAlert(c, { alertKind: 'staff_code_reveals', title: `${who(req) || 'A staff user'} opened the alarm codes of ${take.contracts} agreements in the last hour` });
  }
}

// Staff saw the full contacts: contacts_viewed (who, IP, browser), at most
// every 15 minutes per staff user and contract. Also called by
// routes/contracts.js when the contract page carries the full call list.
async function auditStaffView(c, req) {
  const n = Array.isArray(alarmOf(c).callList) ? alarmOf(c).callList.length : 0;
  if (!n) return;
  const key = `${who(req)}:${idOf(c)}`;
  const now = deps.now().getTime();
  const last = viewAuditAt.get(key);
  if (last && now - last < VIEW_AUDIT_MS) return;
  rememberAt(viewAuditAt, key, now);
  await deps.logContractEvent({
    contract: c,
    type: 'contacts_viewed',
    actor: 'user',
    actorName: who(req),
    message: `Emergency contacts viewed by staff (${n})`,
    meta: { via: 'staff', contacts: n, ...clientMeta(req) },
  });
}

async function respondView(req, res, id) {
  const [c, setting] = await Promise.all([loadContract(id), loadSetting()]);
  res.json(await setupView(c, { setting, audience: 'staff' }));
}

// GET /:id/setup — full values (codes as flags; the reveal stays the audited
// POST /:id/alarm/codes/reveal). Audited.
router.get(
  '/:id/setup',
  noCrossSite,
  handle(async (req, res) => {
    const [c, setting] = await Promise.all([loadContract(req.params.id), loadSetting()]);
    const view = await setupView(c, { setting, audience: 'staff' });
    await auditStaffView(c, req);
    res.json(view);
  })
);

router.put(
  '/:id/setup/contacts',
  handle(async (req, res) => {
    const body = req.body || {};
    const [c, setting] = await Promise.all([loadContract(req.params.id), loadSetting()]);
    const r = await saveContacts(c, body.contacts, { by: 'staff', actorName: who(req), consent: body.consent === true ? true : undefined, setting, meta: clientMeta(req) });
    res.json({ ok: true, submitted: r.submittedNow, ...(await setupView(await loadContract(c._id), { setting, audience: 'staff' })) });
  })
);

router.put(
  '/:id/setup/codes',
  handle(async (req, res) => {
    const body = req.body || {};
    const [c, setting] = await Promise.all([loadContract(req.params.id), loadSetting()]);
    const r = await saveCodes(c, body.codes, { by: 'staff', actorName: who(req), setting, meta: clientMeta(req) });
    res.json({ ok: true, version: r.version, submitted: r.submittedNow, ...(await setupView(await loadContract(c._id), { setting, audience: 'staff' })) });
  })
);

router.put(
  '/:id/setup/notes',
  handle(async (req, res) => {
    const body = req.body || {};
    const [c, setting] = await Promise.all([loadContract(req.params.id), loadSetting()]);
    await saveNotes(c, body.notes == null ? '' : body.notes, { by: 'staff', actorName: who(req), setting, meta: clientMeta(req) });
    res.json({ ok: true, ...(await setupView(await loadContract(c._id), { setting, audience: 'staff' })) });
  })
);

// The monitoring centre has the current contacts and codes.
router.post(
  '/:id/setup/mark-synced',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    if (setupOf(c).purgedAt) throw contractError('invalid_state', 'The setup of this agreement was deleted after it ended');
    const now = deps.now();
    await deps.AlarmContract().updateOne(
      { _id: c._id },
      { $set: { 'alarm.setup.pendingSync': false, 'alarm.setup.syncedAt': now, 'alarm.setup.syncedBy': who(req) } }
    );
    await deps.logContractEvent({
      contract: c,
      type: 'setup_synced',
      actor: 'user',
      actorName: who(req),
      message: 'Monitoring setup copied to the monitoring centre',
      meta: { wasPending: Boolean(setupOf(c).pendingSync) },
    });
    await respondView(req, res, c._id);
  })
);

// A setup reminder now (staff asked: ignores the Settings switch). Not for a
// submitted setup.
router.post(
  '/:id/setup/remind',
  handle(async (req, res) => {
    const [c, setting] = await Promise.all([loadContract(req.params.id), loadSetting()]);
    if (!isSetupOpen(c)) throw closedError();
    const status = effectiveSetupStatus(c, setting);
    if (status === 'submitted') throw contractError('invalid_state', 'The homeowner already submitted their contacts and codes');
    const r = await sendSetupReminders(c, {
      reminderNumber: (Number(setupOf(c).reminderCount) || 0) + 1,
      force: true,
      actor: 'user',
      actorName: who(req),
    });
    if (r.sent) await deps.AlarmContract().updateOne({ _id: c._id }, { $set: { 'alarm.setup.lastReminderAt': deps.now() } });
    res.json({ ok: r.sent > 0, sent: r.sent, results: r.results, reason: remindReason(r) });
  })
);

// Why a staff reminder reached nobody (R4-05): the first failure's reason
// code (services/mailer emailFailureReason), 'no_recipient' when no portal
// account has an email address; '' once one went out.
function remindReason(r) {
  if (r.sent > 0) return '';
  const failed = (r.results || []).find((x) => x && !x.ok);
  if (!failed) return 'no_recipient';
  const mailer = require('../services/mailer');
  const reason = mailer.emailFailureReason({ ok: false, skipped: failed.skipped, error: failed.error });
  if (reason === 'resend_not_configured') console.warn(`[contracts] setup reminder not sent: ${mailer.NOT_CONFIGURED.monitoring}`);
  return reason;
}

function sendPdf(res, pdf, filename) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Length', pdf.length);
  res.setHeader('Content-Disposition', `inline; filename="${filename.replace(/[^A-Za-z0-9._-]/g, '_')}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(pdf);
}

// The code sheet on demand (§4.6): never stored; the render audits the
// reveal (codes_viewed via code_sheet, with IP and browser) and this route
// logs who, from where, and whether the spoken words were left out (?verbal=0).
router.get(
  '/:id/setup/code-sheet.pdf',
  noCrossSite,
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    if (setupOf(c).purgedAt) throw contractError('invalid_state', 'The codes of this agreement were deleted after it ended');
    await guardStaffReveal(req, c);
    const verbal = !['0', 'false', 'no'].includes(S(req.query.verbal).toLowerCase());
    const pdf = await deps.contractDocuments().renderCodeSheet(c, { actor: 'user', actorName: who(req), verbal, log: false, meta: clientMeta(req) });
    await deps.logContractEvent({
      contract: c,
      type: 'document_generated',
      actor: 'user',
      actorName: who(req),
      message: `Code sheet generated for staff (not stored${verbal ? '' : ', without the spoken words'})`,
      meta: { kind: 'code_sheet', stored: false, via: 'staff', ...(verbal ? {} : { verbal: false }), ...clientMeta(req) },
    });
    sendPdf(res, pdf, `${S(c.number) || 'agreement'}-code-sheet.pdf`);
  })
);

// Proof of monitoring letter on demand (§8.5; the renderer checks it is an
// active, current contract with an account number and a start date).
router.get(
  '/:id/proof-of-monitoring.pdf',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    const pdf = await deps.contractDocuments().renderProofOfMonitoring(c, { actor: 'user', actorName: who(req), meta: clientMeta(req) });
    sendPdf(res, pdf, `${S(c.number) || 'agreement'}-proof-of-monitoring.pdf`);
  })
);

/**
 * One portal request as the staff list shows it (pure): the event's message
 * is the client's own text (portal "Send us a message", or the signing
 * page's correction request).
 * @param {object} ev lean ContractEvent of type portal_request
 * @returns {{id: string, at: Date|null, type: string, label: string, message: string, from: string, handledAt: Date|null, handledBy: string}}
 */
function requestRow(ev) {
  const meta = ev.meta || {};
  const type = S(meta.requestType);
  return {
    id: idOf(ev),
    at: ev.createdAt || null,
    type,
    label: REQUEST_LABELS[type] || S(meta.requestLabel) || 'Message',
    message: S(ev.message),
    from: S(ev.actorName),
    handledAt: meta.handledAt || null,
    handledBy: S(meta.handledBy),
  };
}

router.get(
  '/:id/requests',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    const rows = await deps.ContractEvent().find({ contract: c._id, type: 'portal_request' }).sort({ createdAt: -1 }).limit(200).lean();
    const requests = (rows || []).map(requestRow);
    res.json({ requests, open: requests.filter((r) => !r.handledAt).length });
  })
);

// Mark one portal request handled (idempotent): the request event keeps the
// stamp, portal.openRequests goes down once, and the history says who.
router.post(
  '/:id/requests/:eventId/handled',
  handle(async (req, res) => {
    const c = await loadContract(req.params.id);
    if (!isObjectId(req.params.eventId)) throw contractError('not_found', 'Request not found');
    const ContractEvent = deps.ContractEvent();
    const ev = await ContractEvent.findOne({ _id: req.params.eventId, contract: c._id, type: 'portal_request' }).lean();
    if (!ev) throw contractError('not_found', 'Request not found');
    if (ev.meta && ev.meta.handledAt) {
      return res.json({ ok: true, alreadyHandled: true, request: requestRow(ev) });
    }
    const now = deps.now();
    const r = await ContractEvent.updateOne(
      { _id: ev._id, contract: c._id, type: 'portal_request', 'meta.handledAt': null },
      { $set: { 'meta.handledAt': now, 'meta.handledBy': who(req) } }
    );
    if (!(r && r.modifiedCount)) {
      const again = await ContractEvent.findOne({ _id: ev._id }).lean();
      return res.json({ ok: true, alreadyHandled: true, request: requestRow(again || ev) });
    }
    await deps.AlarmContract().updateOne({ _id: c._id, 'portal.openRequests': { $gt: 0 } }, { $inc: { 'portal.openRequests': -1 } });
    const row = requestRow({ ...ev, meta: { ...(ev.meta || {}), handledAt: now, handledBy: who(req) } });
    await deps.logContractEvent({
      contract: c,
      type: 'portal_request_handled',
      actor: 'user',
      actorName: who(req),
      message: `Portal request handled: ${row.label}`,
      meta: { requestId: idOf(ev), requestType: row.type },
    });
    res.json({ ok: true, alreadyHandled: false, request: row });
  })
);

router.setup = {
  SIGNED_LIVE,
  STAFF_REVEAL_MAX,
  STAFF_REVEAL_ALERT_AFTER,
  noCrossSite,
  takeStaffReveal,
  guardStaffReveal,
  auditStaffView,
  SETUP_STATUS_LABEL,
  MASKED_STATUSES,
  REMINDER_STATUSES,
  REQUEST_TYPES,
  REQUEST_LABELS,
  NOTICE_THROTTLE_MS,
  effectiveSetupStatus,
  isSetupOpen,
  codesCopy,
  pinsRequiredFor,
  statusAfterSave,
  isMaskedStatus,
  contactsFor,
  codeSheetOffer,
  setupView,
  saveContacts,
  saveCodes,
  saveNotes,
  submitSetup,
  sendSetupReminders,
  notifySecurity,
  portalUsersOf,
  requestRow,
};
router.LOCAL_ERROR_HTTP = LOCAL_ERROR_HTTP;
router.errorResponse = errorResponse;
router._deps = deps;
// Test seam: forget the in-memory throttles.
router._resetThrottles = () => {
  noticeSentAt.clear();
  viewAuditAt.clear();
  staffReveals.clear();
  staffRevealAlertAt.clear();
};

module.exports = router;
