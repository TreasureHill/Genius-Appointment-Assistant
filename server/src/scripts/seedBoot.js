const bcrypt = require('bcryptjs');
const User = require('../models/User');
const Template = require('../models/Template');
const Lot = require('../models/Lot');
const Setting = require('../models/Setting');
const Rep = require('../models/Rep');
const env = require('../config/env');
const { resolveScheduleTimezone } = require('../services/sendWindow');
const { REMINDER_FALLBACK_HOURS } = require('../services/contracts/schedule');
const { replanPendingOutbox } = require('../services/outboxPlanner');
const { rerenderPending } = require('../services/enqueue');
const { geniusAppointmentHtml, isLegacyGeniusEmail, extractCalendlyUrl } = require('../services/emailPresets');

async function migrateBookedToScheduled() {
  // 'booked' was an early redundant status; it now collapses into 'scheduled'.
  const result = await Lot.collection.updateMany(
    { status: 'booked' },
    { $set: { status: 'scheduled' } }
  );
  if (result.modifiedCount > 0) {
    console.log(`[migration] flipped ${result.modifiedCount} 'booked' lots to 'scheduled'`);
  }
}

// Retire stale Calendly warnings on lots:
//   - the "Auto-matched by <method> — verify" notice is no longer raised at all
//   - a duplicate-booking warning is moot once the lot is completed / opted out
//     or its appointment has already passed
async function migrateCalendlyWarnings() {
  const now = new Date();
  const autoMatch = await Lot.collection.updateMany(
    { calendlyWarning: /^Auto-matched by/ },
    { $set: { calendlyWarning: '' } }
  );
  const stale = await Lot.collection.updateMany(
    {
      calendlyWarning: { $ne: '' },
      $or: [
        { status: { $in: ['completed', 'opted_out'] } },
        { 'calendlyEvent.endTime': { $ne: null, $lte: now } },
        { 'calendlyEvent.endTime': null, 'calendlyEvent.startTime': { $ne: null, $lte: now } },
      ],
    },
    { $set: { calendlyWarning: '' } }
  );
  const n = (autoMatch.modifiedCount || 0) + (stale.modifiedCount || 0);
  if (n > 0) console.log(`[migration] cleared ${n} stale Calendly warning(s)`);
}

// Send windows used to be evaluated on the server's clock. They now live in an
// explicit timezone (Settings → Sending schedule). The first boot after that
// change pins the zone (Aria's zone, else Eastern) and re-plans anything still
// queued so a "9 AM" window really means 9 AM for the owner. Runs once: the
// timezone field is non-empty afterwards.
async function migrateScheduleTimezone() {
  const setting = await Setting.getSingleton();
  if (setting.schedule && setting.schedule.timezone) return;
  const timezone = resolveScheduleTimezone(setting);
  setting.schedule = setting.schedule || {};
  setting.schedule.timezone = timezone;
  await setting.save();
  const r = await replanPendingOutbox();
  console.log(
    `[migration] send windows are now evaluated in ${timezone}; re-planned ${r.moved} of ${r.total} queued message(s)`
  );
}

// The Genius appointment email was built in the rich-text editor, which
// turned every paragraph into a cell of one bordered table row. Replace that
// copy with the same letter laid out as plain paragraphs and lists (window
// security films dropped, EV chargers added), keeping its Calendly link, and
// re-render anything already queued from it. Runs once per template: the new
// body no longer matches.
async function migrateGeniusEmailTemplate() {
  try {
    const candidates = await Template.find({ type: 'email', bodyHtml: /security(\s|&nbsp;|&#160;)+films/i });
    for (const tpl of candidates) {
      if (!isLegacyGeniusEmail(tpl.bodyHtml)) continue;
      tpl.bodyHtml = geniusAppointmentHtml({ calendlyUrl: extractCalendlyUrl(tpl.bodyHtml) });
      // A hand-written plain-text part of the old letter would still list the
      // films; blank means it is built from the HTML at send time.
      if (/security\s+films?/i.test(tpl.bodyText || '')) tpl.bodyText = '';
      await tpl.save();
      const r = await rerenderPending(tpl);
      console.log(
        `[migration] reformatted email template "${tpl.name}" (EV chargers in, window security films out); re-rendered ${r.updated} queued email(s)`
      );
    }
  } catch (err) {
    // Never block startup over a template rewrite.
    console.error('[migration] Genius email template update failed:', err.message);
  }
}

// The first account, from ADMIN_USER / ADMIN_PASS, only while there is none.
// Always an admin (the User schema's default role is 'member').
async function seedAdmin() {
  const count = await User.countDocuments();
  if (count > 0) return;
  const passwordHash = await bcrypt.hash(env.admin.pass, 10);
  await User.create({ username: env.admin.user.toLowerCase(), passwordHash, role: 'admin', createdBy: 'seed', updatedBy: 'seed' });
  console.log(`[seed] created admin user "${env.admin.user}"`);
}

// Users and roles (docs/users-modules-design.md §3). Accounts from before
// roles hold only username / passwordHash / role and were all admins (the old
// schema knew no other role), so every missing field gets its default and a
// missing role becomes 'admin': nobody loses access or is logged out by the
// deploy (tokenVersion 0 = the old tokens' missing `tv`). A stored role —
// 'admin' included — is never touched. One raw statement per field, each
// matching only documents that lack it, so a re-run writes nothing. Runs on
// every boot; never blocks startup.
const USER_FIELD_DEFAULTS = Object.freeze({
  role: 'admin',
  name: '',
  email: '',
  'modules.appointments': 'none',
  'modules.monitoring': 'none',
  active: true,
  mustChangePassword: false,
  tokenVersion: 0,
  lastLoginAt: null,
  createdBy: '',
  updatedBy: '',
});

/**
 * @returns {Promise<{filled: Object<string, number>, failed: string[]}>}
 *   documents updated per field (only non-zero counts) and fields whose write failed
 */
async function migrateUsers() {
  const result = { filled: {}, failed: [] };
  for (const [field, value] of Object.entries(USER_FIELD_DEFAULTS)) {
    try {
      const r = await User.collection.updateMany({ [field]: { $exists: false } }, { $set: { [field]: value } });
      if (r && r.modifiedCount) result.filled[field] = r.modifiedCount;
    } catch (err) {
      result.failed.push(field);
      console.error(`[migration] users: could not default ${field}:`, err.message);
    }
  }
  if (result.filled.role) console.log(`[migration] users: ${result.filled.role} account(s) from before roles kept as admin`);
  const others = Object.entries(result.filled).filter(([f]) => f !== 'role');
  if (others.length) console.log(`[migration] users: filled defaults (${others.map(([f, n]) => `${f} ×${n}`).join(', ')})`);
  return result;
}

async function seedStarterTemplates() {
  if ((await Template.countDocuments()) > 0) return;
  await Template.create([
    {
      name: 'Default reminder (email)',
      type: 'email',
      subject: 'Reminder: schedule your appointment at {{lot.address}}',
      bodyHtml: `<p>Hi {{buyer.firstName}},</p>
<p>This is a friendly reminder to book your appointment for <strong>Lot {{lot.number}}</strong>
at {{lot.address}}. You can pick a time here:
{{#if owner.calendlyUrl}}<a href="{{owner.calendlyUrl}}">{{owner.calendlyUrl}}</a>{{else}}please reply to this email{{/if}}.</p>
<p>Thanks,<br/>{{owner.name}}</p>`,
      bodyText: 'Hi {{buyer.firstName}}, reminder to book your appointment for Lot {{lot.number}} at {{lot.address}}.',
      isDefaultReminder: true,
    },
    {
      name: 'Default reminder (sms)',
      type: 'sms',
      subject: '',
      bodyText: 'Hi {{buyer.firstName}}, this is {{owner.name}} — reminder to schedule your appointment for Lot {{lot.number}}. {{owner.calendlyUrl}}',
      bodyHtml: '',
      isDefaultReminder: true,
    },
  ]);
  console.log('[seed] inserted starter templates');
}

// The Reviews tab credits Google reviews to our reps by the names / nicknames
// reviewers use. Start with the Genius technicians the weekly deck tracked;
// everything is editable in the Reviews tab (Reps & matching).
const DEFAULT_REPS = [
  { name: 'Jason', aliases: ['jason', 'jeson'] },
  { name: 'Salman', aliases: ['salman', 'solman', 'syed', 'syed salman', 'syedsalman'] },
  { name: 'Alvee', aliases: ['alvee', 'alvi', 'alvy'] },
];

async function seedReviewReps() {
  if ((await Rep.countDocuments()) > 0) return;
  await Rep.create(
    DEFAULT_REPS.map((r, i) => ({
      name: r.name,
      aliases: Rep.normalizeAliases(r.name, r.aliases),
      color: Rep.COLORS[i % Rep.COLORS.length],
      sortOrder: i,
    }))
  );
  console.log(`[seed] inserted ${DEFAULT_REPS.length} reps for the Reviews tab`);
}

// Alarm monitoring contracts added the `alarm` settings group. Mongoose fills
// defaults on read, but `$inc alarm.contractSeq` and dotted-path queries work on
// the stored document, so write the group once onto an older singleton. Never
// blocks startup.
//
// Monitoring v2 added the account-number counter (AK84501 = prefix + ++seq).
// alarmAccount.drawAccountNumber does a raw `$inc alarm.accountSeq` with no
// fallback, so a singleton that never STORED the field would start the
// sequence at AK00001 — and the Installation defaults form then refuses to
// change it ("Account numbers have already been assigned"). The schema default
// (84500) only reaches the database through a Mongoose save() of some
// Settings form, which first boot cannot count on. So the counter is armed
// here, on every boot, wherever `alarm.accountSeq` is missing — whether the
// `alarm` group existed or not — and a stored counter is never touched: the
// filter is on the counter itself. Prefix and digits only ever reach the
// database together with the counter (routes/settings.js saves the whole
// group), so "no counter" means "none of the three".
const ACCOUNT_COUNTER_DEFAULTS = Object.freeze({
  'alarm.accountSeq': 84500,
  'alarm.accountPrefix': 'AK',
  'alarm.accountDigits': 5,
});
const ACCOUNT_COUNTER_FILTER = Object.freeze({ key: 'singleton', 'alarm.accountSeq': { $exists: false } });

// The number the armed counter hands out first ("AK84501"), for the log line.
function firstAccountNumber(defaults = ACCOUNT_COUNTER_DEFAULTS) {
  const seq = defaults['alarm.accountSeq'] + 1;
  return `${defaults['alarm.accountPrefix']}${String(seq).padStart(defaults['alarm.accountDigits'], '0')}`;
}

/**
 * @returns {Promise<{alarmGroupAdded: boolean, accountCounterArmed: boolean}>}
 *   what was written (both false on every boot but the first after each upgrade)
 */
async function migrateAlarmDefaults() {
  const result = { alarmGroupAdded: false, accountCounterArmed: false };
  try {
    const r = await Setting.collection.updateOne(
      { key: 'singleton', alarm: { $exists: false } },
      {
        $set: {
          alarm: {
            paymentRemindersEnabled: true,
            reminderDaysBefore: 3,
            autoSendInvoices: true,
            sendFailedPaymentEmails: true,
            contractsCcEmail: '',
            defaultSigningMode: 'remote',
            termsVersion: '2026-11',
            contractSeq: 0,
            lastDocusignPollAt: null,
            lastStripeReconcileAt: null,
          },
        },
      }
    );
    result.alarmGroupAdded = (r && r.modifiedCount) > 0;
    if (result.alarmGroupAdded) console.log('[migration] added alarm monitoring settings defaults');
  } catch (err) {
    console.error('[migration] alarm settings defaults failed:', err.message);
  }
  // Separate statement and separate try: the counter must be armed even when
  // the group already existed (PR #52 databases) or the write above failed.
  try {
    const r = await Setting.collection.updateOne({ ...ACCOUNT_COUNTER_FILTER }, { $set: { ...ACCOUNT_COUNTER_DEFAULTS } });
    result.accountCounterArmed = (r && r.modifiedCount) > 0;
    if (result.accountCounterArmed) {
      console.log(
        `[migration] armed the monitoring account counter at ${ACCOUNT_COUNTER_DEFAULTS['alarm.accountSeq']} (next number ${firstAccountNumber()}); change it in Alarm Monitoring → Settings → Installation defaults before the first agreement completes`
      );
    }
  } catch (err) {
    console.error('[migration] monitoring account counter default failed:', err.message);
  }
  return result;
}

// Alarm Monitoring email hours (Setting.alarm.sendWindows) became their own
// setting when the modules were split. Before, the payment reminder worker
// sent its scheduled emails inside the Genius Appointments send windows
// (schedule.sendWindows), so every stored Setting document whose RAW data has
// no alarm.sendWindows gets a copy of its own stored schedule.sendWindows
// (all seven days; a missing day or field takes the default) and keeps
// exactly the hours it has today. A week with no day on is the one
// exception: the worker did not stop then, it fell back to 09:00–18:00 every
// day (schedule.isWithinReminderHours), so that is what is stored, as seven
// days on (REMINDER_FALLBACK_HOURS): the settings page shows what is sent and
// the week passes the PATCH /settings/alarm rules. A document with no send
// windows stored is left alone: the schema defaults, the same as the
// appointment defaults it was using, apply. Raw collection only; the write
// re-checks that nothing is stored (a stored alarm.sendWindows is never
// overwritten), so a re-run writes nothing. index.js (and
// scripts/reconcileCalendly.js) run this before anything can save the
// singleton: any Mongoose save of it stores the schema defaults of every
// missing path, alarm.sendWindows included, and the copy would never happen.
// Runs on every boot; a failure is logged and never blocks startup.
const ALARM_SEND_WINDOWS_MISSING = Object.freeze({ 'alarm.sendWindows': { $exists: false } });

/**
 * The email hours to store for one raw Setting document (pure): its
 * schedule.sendWindows as the full seven days (with no day on: every day
 * REMINDER_FALLBACK_HOURS, the hours the worker used), or null when it has
 * none stored (nothing to copy).
 * @param {object} raw a raw Setting document
 * @returns {object|null}
 */
function alarmSendWindowsCopy(raw) {
  const stored = raw && raw.schedule ? raw.schedule.sendWindows : undefined;
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return null;
  const copy = Setting.fullSendWindows(stored);
  if (Setting.SEND_WINDOW_DAYS.some((day) => copy[day].enabled)) return copy;
  return Object.fromEntries(Setting.SEND_WINDOW_DAYS.map((day) => [day, { enabled: true, ...REMINDER_FALLBACK_HOURS }]));
}

/**
 * @returns {Promise<{copied: number, failed: number}>} documents written and
 *   failures (a failed read counts as one)
 */
async function migrateAlarmSendWindows() {
  const result = { copied: 0, failed: 0 };
  let docs;
  try {
    docs = await Setting.collection.find({ ...ALARM_SEND_WINDOWS_MISSING }, { projection: { 'schedule.sendWindows': 1 } }).toArray();
  } catch (err) {
    result.failed += 1;
    console.error('[migration] alarm email hours: could not read the settings:', err.message);
    return result;
  }
  for (const raw of docs) {
    const copy = alarmSendWindowsCopy(raw);
    if (!copy) continue;
    try {
      const r = await Setting.collection.updateOne({ _id: raw._id, ...ALARM_SEND_WINDOWS_MISSING }, { $set: { 'alarm.sendWindows': copy } });
      if (r && r.modifiedCount) result.copied += 1;
    } catch (err) {
      result.failed += 1;
      console.error(`[migration] alarm email hours: could not copy the appointment send windows (settings ${raw._id}):`, err.message);
    }
  }
  if (result.copied) console.log('[migration] alarm email hours: copied from the appointment send windows');
  return result;
}

// Monitoring v2: the editable document / email templates. Inserts only the
// keys that are missing, so an admin's edits are never overwritten; without a
// DB connection it logs and returns { inserted: 0, skipped: true }.
async function seedDocumentTemplates() {
  try {
    const r = await require('../services/contracts/templates').seedDocumentTemplates();
    if (r && r.inserted) console.log(`[seed] document templates: ${r.inserted} inserted`);
    return r;
  } catch (err) {
    console.error('[seed] document templates failed:', err.message);
    return { inserted: 0, skipped: true, error: err.message };
  }
}

module.exports = {
  seedDocumentTemplates,
  migrateAlarmDefaults,
  migrateAlarmSendWindows,
  // exported for the tests (contractSettingsModules.test.js)
  alarmSendWindowsCopy,
  ALARM_SEND_WINDOWS_MISSING,
  // exported for the tests (contractAnalytics.test.js)
  ACCOUNT_COUNTER_DEFAULTS,
  ACCOUNT_COUNTER_FILTER,
  firstAccountNumber,
  seedAdmin,
  migrateUsers,
  // exported for the tests (contractAccess.test.js)
  USER_FIELD_DEFAULTS,
  seedStarterTemplates,
  seedReviewReps,
  migrateBookedToScheduled,
  migrateCalendlyWarnings,
  migrateScheduleTimezone,
  migrateGeniusEmailTemplate,
};
