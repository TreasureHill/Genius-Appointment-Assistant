import { fmtClock } from '../../../time';
import { HHMM_RE, HOURS_DAYS } from './emailHours.js';

// Monitoring → Settings → Reminders & emails → Email hours: the days and
// times the payment reminder worker may send its scheduled emails
// (alarm.sendWindows, PATCH /api/settings/alarm). Same look as the appointment
// send windows in Genius Appointments settings (pages/Settings.jsx, .schedule-*
// in styles.css), plus a label on every input, the error next to its row and
// a layout that stacks in a narrow card (.cts-hours in ct-settings.css). The
// form that owns the values (RemindersForm) does the checks and the saving,
// with the helpers in emailHours.js.

// 'HH:MM' strings compare in time order. A day whose times do not make a
// window (one is missing or not a time, or the end is not after the start)
// gets a dash: its error says what is wrong.
const summary = (w) => {
  if (!w.enabled) return 'no emails';
  if (!HHMM_RE.test(w.start) || !HHMM_RE.test(w.end) || w.start >= w.end) return '—';
  return `${fmtClock(w.start)} – ${fmtClock(w.end)}`;
};

/**
 * @param {object} props
 * @param {object} props.value the seven days (hoursFrom)
 * @param {(day: string, patch: object) => void} props.onChange
 * @param {object} [props.errors] by day: { enabled?, start?, end?, row? } messages
 * @param {string} [props.weekError] a problem with the week as a whole
 * @param {boolean} [props.readOnly]
 * @param {string} [props.idPrefix]
 */
export default function EmailHoursEditor({ value, onChange, errors = {}, weekError = '', readOnly = false, idPrefix = 'hours' }) {
  const weekId = `${idPrefix}-week-error`;
  return (
    <div className="cts-hours" role="group" aria-label="Email hours by day" aria-describedby={weekError ? weekId : undefined}>
      <div className="schedule-grid">
        {HOURS_DAYS.map(({ key, label }) => {
          const w = value[key];
          const e = errors[key] || {};
          const messages = [...new Set([e.row, e.enabled, e.start, e.end].filter(Boolean))];
          const errId = `${idPrefix}-${key}-error`;
          const describedBy = messages.length ? errId : undefined;
          return (
            <div key={key} className={`schedule-row${w.enabled ? '' : ' is-off'}${messages.length ? ' has-error' : ''}`}>
              <label className="schedule-day" htmlFor={`${idPrefix}-${key}-on`}>
                <input
                  id={`${idPrefix}-${key}-on`}
                  type="checkbox"
                  checked={w.enabled}
                  disabled={readOnly}
                  aria-invalid={e.enabled || e.row ? true : undefined}
                  aria-describedby={describedBy}
                  onChange={(ev) => onChange(key, { enabled: ev.target.checked })}
                />
                <span>{label}</span>
              </label>
              <input
                id={`${idPrefix}-${key}-start`}
                className="cts-hours-start"
                type="time"
                value={w.start}
                disabled={readOnly || !w.enabled}
                aria-label={`${label} start time`}
                aria-invalid={e.start ? true : undefined}
                aria-describedby={describedBy}
                onChange={(ev) => onChange(key, { start: ev.target.value })}
              />
              <span className="muted cts-hours-to" aria-hidden="true">
                to
              </span>
              <input
                id={`${idPrefix}-${key}-end`}
                className="cts-hours-end"
                type="time"
                value={w.end}
                disabled={readOnly || !w.enabled}
                aria-label={`${label} end time`}
                aria-invalid={e.end ? true : undefined}
                aria-describedby={describedBy}
                onChange={(ev) => onChange(key, { end: ev.target.value })}
              />
              <span className="muted schedule-summary">{summary(w)}</span>
              {messages.length > 0 && (
                <div className="cts-hours-error" id={errId}>
                  {messages.join(' ')}
                </div>
              )}
            </div>
          );
        })}
      </div>
      {weekError && (
        <div className="cts-hours-week-error" id={weekId} role="alert">
          {weekError}
        </div>
      )}
    </div>
  );
}
