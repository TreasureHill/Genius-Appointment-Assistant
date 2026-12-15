// Alarm Monitoring email hours (alarm.sendWindows): the pure helpers behind
// EmailHoursEditor and RemindersForm (no React, so they can be checked
// outside the browser). The server is the authority: PATCH
// /api/settings/alarm checks the same rules again (routes/settings.js
// sendWindowsInput).

export const HOURS_DAYS = [
  { key: 'monday', label: 'Monday' },
  { key: 'tuesday', label: 'Tuesday' },
  { key: 'wednesday', label: 'Wednesday' },
  { key: 'thursday', label: 'Thursday' },
  { key: 'friday', label: 'Friday' },
  { key: 'saturday', label: 'Saturday' },
  { key: 'sunday', label: 'Sunday' },
];
export const DAY_LABEL = Object.fromEntries(HOURS_DAYS.map((d) => [d.key, d.label]));

// The server's defaults for a day or field it does not report
// (models/Setting.js SEND_WINDOW_DEFAULTS): Mon–Fri 09:00–21:00, Sat
// 10:00–18:00, Sun off.
const WEEKDAY = { enabled: true, start: '09:00', end: '21:00' };
const HOURS_DEFAULTS = {
  monday: WEEKDAY,
  tuesday: WEEKDAY,
  wednesday: WEEKDAY,
  thursday: WEEKDAY,
  friday: WEEKDAY,
  saturday: { enabled: true, start: '10:00', end: '18:00' },
  sunday: { enabled: false, start: '10:00', end: '18:00' },
};

// 24-hour 'HH:MM', 00:00–23:59 (the server's check).
export const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const minutesOf = (hm) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3));

/**
 * The hours the server reported as the full seven-day shape (like
 * Setting.fullSendWindows): a missing day or field takes its default; a stored
 * string is kept as it is, even one that is not a valid time, so the form shows
 * what is really saved. null when the answer has no email hours (older server).
 */
export function hoursFrom(sw) {
  if (!sw || typeof sw !== 'object' || Array.isArray(sw)) return null;
  const out = {};
  for (const { key } of HOURS_DAYS) {
    const d = sw[key] && typeof sw[key] === 'object' ? sw[key] : {};
    const def = HOURS_DEFAULTS[key];
    out[key] = {
      enabled: typeof d.enabled === 'boolean' ? d.enabled : def.enabled,
      start: typeof d.start === 'string' ? d.start : def.start,
      end: typeof d.end === 'string' ? d.end : def.end,
    };
  }
  return out;
}

/**
 * The checks PATCH /api/settings/alarm makes, on the whole week: an enabled
 * day needs two valid times with the end after the start, and at least one day
 * must be on. → { days: { monday: { start?, end? } }, week: '' }
 */
export function hoursProblems(hours) {
  const days = {};
  let week = '';
  if (!hours) return { days, week };
  for (const { key } of HOURS_DAYS) {
    const w = hours[key];
    if (!w.enabled) continue;
    const e = {};
    if (!HHMM_RE.test(w.start)) e.start = w.start ? 'Start must be a time from 00:00 to 23:59.' : 'Enter a start time.';
    if (!HHMM_RE.test(w.end)) e.end = w.end ? 'End must be a time from 00:00 to 23:59.' : 'Enter an end time.';
    if (!e.start && !e.end && minutesOf(w.start) >= minutesOf(w.end)) e.end = 'End must be after start.';
    if (Object.keys(e).length) days[key] = e;
  }
  if (!HOURS_DAYS.some(({ key }) => hours[key].enabled)) week = 'Turn on at least one day for Alarm Monitoring emails.';
  return { days, week };
}

const rowChanged = (a, b) => a.enabled !== b.enabled || a.start !== b.start || a.end !== b.end;

/**
 * The days to send for PATCH { sendWindows }, from the hours on screen and
 * `base`, the hours this screen loaded. The server merges what is sent over
 * the hours stored now, which another manager may have changed since, and
 * then checks the merged week; so what is sent must make the days this screen
 * changed come out exactly as shown:
 * - a day that changed is sent whole (on / off, start and end as shown);
 * - when any day was switched on or off, every day's on / off is sent, so
 *   "at least one day on" is checked on the week this screen shows.
 * Days that did not change keep their stored times (another manager's edit
 * there stays). A time that is not 'HH:MM' on a day that is off is left out:
 * the day's inputs are locked while it is off, so it could not be corrected
 * there, and the server ignores the times of a day that is off.
 * null when nothing changed.
 */
export function hoursChanges(hours, base) {
  if (!hours || !base) return null;
  const out = {};
  const onOffChanged = HOURS_DAYS.some(({ key }) => hours[key].enabled !== base[key].enabled);
  for (const { key } of HOURS_DAYS) {
    const a = hours[key];
    const changed = rowChanged(a, base[key]);
    if (!changed && !onOffChanged) continue;
    const d = { enabled: a.enabled };
    if (changed) {
      for (const f of ['start', 'end']) {
        if (a.enabled || HHMM_RE.test(a[f])) d[f] = a[f];
      }
    }
    out[key] = d;
  }
  return Object.keys(out).length ? out : null;
}

/** True when two seven-day weeks (hoursFrom) hold the same hours. */
export function sameHours(a, b) {
  if (!a || !b) return a === b;
  return HOURS_DAYS.every(({ key }) => !rowChanged(a[key], b[key]));
}

/**
 * A 400 validation_failed answer's email-hours problems (fields
 * 'sendWindows', 'sendWindows.<day>', 'sendWindows.<day>.<enabled|start|end>')
 * by day and field; every other problem's message in `other`.
 * → { days: { monday: { start?, end?, enabled?, row? } }, week, other: [], any }
 */
export function hoursServerProblems(e) {
  const data = e && e.data;
  const list = data && Array.isArray(data.problems) ? data.problems : data && data.field ? [{ field: data.field, message: data.message }] : [];
  const days = {};
  let week = '';
  const other = [];
  for (const p of list) {
    if (!p) continue;
    const message = typeof p.message === 'string' ? p.message : '';
    const m = /^sendWindows(?:\.([a-z]+)(?:\.([a-z]+))?)?$/.exec(typeof p.field === 'string' ? p.field : '');
    if (!m) {
      if (message) other.push(message);
      continue;
    }
    const day = m[1];
    if (!day || !DAY_LABEL[day]) {
      week = week || message || 'Check the email hours.';
      continue;
    }
    const f = ['enabled', 'start', 'end'].includes(m[2]) ? m[2] : 'row';
    days[day] = { ...days[day], [f]: (days[day] && days[day][f]) || message || 'Check this day.' };
  }
  return { days, week, other, any: Boolean(week || Object.keys(days).length) };
}

// One line per problem, for the list under the form.
export function hoursProblemLines(days, week) {
  const out = [];
  for (const { key, label } of HOURS_DAYS) {
    for (const m of new Set(Object.values(days[key] || {}).filter(Boolean))) out.push(`Email hours, ${label}: ${m}`);
  }
  if (week) out.push(`Email hours: ${week}`);
  return out;
}
