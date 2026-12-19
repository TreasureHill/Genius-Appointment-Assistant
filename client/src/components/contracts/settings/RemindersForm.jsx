import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../../api';
import { useAuth } from '../../../auth.jsx';
import { tzAbbrev } from '../../../time';
import { GuardedLink } from '../../Access.jsx';
import { SIGNING_MODE_LABEL } from '../bits.jsx';
import { ShieldIcon } from '../LotContractCard.jsx';
import EmailHoursEditor from './EmailHoursEditor.jsx';
import { hoursChanges, hoursFrom, hoursProblemLines, hoursProblems, hoursServerProblems, sameHours } from './emailHours.js';
import { EMAIL_RE, Field, Help, IntChips, Problems, SaveBar, Section, Switch, errDetail as errText, useReportDirty } from './shared.jsx';

// Monitoring → Settings → Reminders & emails. Every cadence knob the payment
// reminder worker and the completion tail read, with help text, the email
// hours of its scheduled emails (alarm.sendWindows, EmailHoursEditor), plus
// the agreement defaults (require closed lot, signing mode, internal copy and
// where internal alerts go). PATCH /api/settings/alarm; only a monitoring
// manager can save (anyone else sees the form read-only).
//
// Saving sends only what this screen changed (fields, and email hours by day,
// see emailHours.hoursChanges), so a change another manager saved meanwhile
// to something this screen did not touch is kept, not undone.

const LIMITS = {
  reminderDaysBefore: [1, 14],
  maxFailedPaymentReminders: [0, 20],
  paymentSetupNudgeDays: [1, 60],
  paymentSetupNudgeRepeatDays: [1, 60],
  maxPaymentSetupNudges: [0, 20],
  payLinkTtlDays: [1, 90],
};

function fromAlarm(a) {
  return {
    paymentRemindersEnabled: a.paymentRemindersEnabled !== false,
    reminderDaysBefore: String(a.reminderDaysBefore ?? 3),
    autoSendInvoices: a.autoSendInvoices !== false,
    sendFailedPaymentEmails: a.sendFailedPaymentEmails !== false,
    failedPaymentReminderDays: Array.isArray(a.failedPaymentReminderDays) ? [...new Set(a.failedPaymentReminderDays.map(Number).filter(Number.isInteger))].sort((x, y) => x - y) : [1, 3, 7],
    maxFailedPaymentReminders: String(a.maxFailedPaymentReminders ?? 3),
    paymentSetupNudgeDays: String(a.paymentSetupNudgeDays ?? 3),
    paymentSetupNudgeRepeatDays: String(a.paymentSetupNudgeRepeatDays ?? 4),
    maxPaymentSetupNudges: String(a.maxPaymentSetupNudges ?? 3),
    payLinkOnSign: a.payLinkOnSign !== false,
    payLinkTtlDays: String(a.payLinkTtlDays ?? 14),
    sendWelcomePacketOnActivation: a.sendWelcomePacketOnActivation !== false,
    codeSheetInPortal: Boolean(a.codeSheetInPortal),
    requireClosedLot: Boolean(a.requireClosedLot),
    defaultSigningMode: a.defaultSigningMode || 'remote',
    contractsCcEmail: a.contractsCcEmail || '',
    // null when the server does not report the email hours (older build).
    sendWindows: hoursFrom(a.sendWindows),
  };
}

const NO_SERVER_HOURS = { days: {}, week: '' };

// A form field as PATCH /api/settings/alarm takes it (and stores it).
function sendable(k, v) {
  if (k in LIMITS) return Number(v);
  if (k === 'contractsCcEmail') return String(v || '').trim().toLowerCase();
  return v;
}

// The fields (all but the email hours) whose value differs from `base`, the
// settings this screen loaded.
function changedFields(form, base) {
  const out = {};
  for (const k of Object.keys(form)) {
    if (k === 'sendWindows') continue;
    const v = sendable(k, form[k]);
    if (JSON.stringify(v) !== JSON.stringify(sendable(k, base[k]))) out[k] = v;
  }
  return out;
}

const hoursRefusedText = (sp) => `Error: Nothing was saved. ${sp.other.length ? `${sp.other.join(' ')} ` : ''}Check the email hours marked above.`;

// Where internal alerts go right now (alarm.alertEmail, as saved): the
// contracts inbox, else the Genius Appointments owner email (masked by the
// server), else nobody.
function AlertTarget({ alertEmail }) {
  if (!alertEmail || typeof alertEmail !== 'object') return null;
  const { source, address } = alertEmail;
  let text = null;
  if (source === 'contracts_inbox' && address) {
    text = (
      <>
        Alerts currently go to <strong>{address}</strong>.
      </>
    );
  } else if (source === 'owner') {
    text = address ? (
      <>
        Alerts currently go to <strong>{address}</strong> (Genius Appointments owner email).
      </>
    ) : (
      'Alerts currently go to the Genius Appointments owner email.'
    );
  } else if (source === 'none') {
    text = 'Alerts currently go to nobody — set an address above.';
  }
  if (!text) return null;
  return (
    <div className={`cts-help cts-alert-target${source === 'none' ? ' is-warn' : ''}`} data-testid="alert-target">
      {text}
    </div>
  );
}

// "Times are in America/Toronto (EST)…" under the email hours: the shared
// business timezone, read-only here.
function HoursTimezone({ timezone, timezoneSource }) {
  const abbr = timezone ? tzAbbrev(timezone) : '';
  return (
    <Help style={{ margin: '0 0 8px' }}>
      {timezone ? (
        <>
          Times are in <strong>{timezone}</strong>
          {abbr && abbr !== timezone ? ` (${abbr})` : ''}
          {timezoneSource === 'default' ? ', the default zone (none has been chosen yet)' : ''} — the business timezone, shared with Genius Appointments.
        </>
      ) : (
        'Times are in the business timezone, shared with Genius Appointments.'
      )}{' '}
      It is changed only in{' '}
      <GuardedLink module="appointments" level="manager" to="/settings">
        Genius Appointments settings → Sending schedule
      </GuardedLink>
      .
    </Help>
  );
}

const plural = (n, w) => `${n} ${w}${Number(n) === 1 ? '' : 's'}`;
const addDays = (d, n) => new Date(d.getTime() + n * 86400000);
const day = (d) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

function NumField({ id, label, help, form, set, k, suffix }) {
  const [min, max] = LIMITS[k];
  const n = Number(form[k]);
  const bad = form[k] === '' || !Number.isInteger(n) || n < min || n > max;
  return (
    <Field label={label} htmlFor={id} help={help}>
      <div className="cts-inline" style={{ flexWrap: 'nowrap' }}>
        <input id={id} type="number" min={min} max={max} step={1} value={form[k]} onChange={(e) => set(k, e.target.value)} className="cts-small-input" aria-invalid={bad || undefined} style={{ borderColor: bad ? 'var(--danger)' : undefined }} />
        {suffix && <span className="muted" style={{ fontSize: 13, whiteSpace: 'nowrap' }}>{suffix}</span>}
      </div>
    </Field>
  );
}

/**
 * @param {object} props
 * @param {object} props.alarm the `alarm` block of GET /api/settings
 * @param {() => Promise<boolean>|void} [props.onSaved] read the settings again after a save
 * @param {() => Promise<boolean>|void} [props.onReload] read the settings again (resolves false when that failed)
 * @param {(dirty: boolean) => void} [props.onDirty]
 * @param {string} [props.timezone]
 * @param {string} [props.timezoneSource]
 */
export default function RemindersForm({ alarm = {}, onSaved, onReload, onDirty, timezone, timezoneSource }) {
  const { can } = useAuth();
  // The page is for monitoring managers; render read-only for anyone else.
  const readOnly = !can('monitoring', 'manager');
  const [form, setForm] = useState(() => fromAlarm(alarm));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  // Email-hours problems from the server's last 400, by day; a day's clear
  // when it is edited.
  const [serverHours, setServerHours] = useState(NO_SERVER_HOURS);
  // What to take from the next settings answer (the `alarm` prop changes when
  // the page has read them again):
  //   { kind: 'saved' }            the whole form (after a save)
  //   { kind: 'discard', snap }    the whole form, unless it was edited since the discard
  //   { kind: 'stale', base, sp }  the email hours, after the server refused hours this form found nothing wrong with
  const resync = useRef(null);
  const reload = onReload || onSaved;

  const baseline = useMemo(() => JSON.stringify(fromAlarm(alarm)), [alarm]);
  const baseHours = useMemo(() => hoursFrom(alarm.sendWindows), [alarm]);
  const dirty = !readOnly && JSON.stringify(form) !== baseline;
  useReportDirty(onDirty, dirty);
  useEffect(() => {
    const r = resync.current;
    if (!r) return;
    resync.current = null;
    const fresh = fromAlarm(alarm);
    if (r.kind === 'saved') setForm(fresh);
    else if (r.kind === 'discard') setForm((f) => (JSON.stringify(f) === r.snap ? fresh : f));
    else if (r.kind === 'stale') {
      if (!sameHours(fresh.sendWindows, r.base)) {
        // Someone saved other hours after this page opened: show them, keep
        // this screen's other edits.
        setForm((f) => ({ ...f, sendWindows: fresh.sendWindows }));
        setServerHours(NO_SERVER_HOURS);
        setMsg('Error: Nothing was saved. The email hours were changed by someone else after this page opened, so the form now shows the saved hours. Make your change again, then save.');
      } else {
        // Same hours as loaded: the server's own verdict, on the rows.
        setServerHours({ days: r.sp.days, week: r.sp.week });
        setMsg(hoursRefusedText(r.sp));
      }
    }
  }, [alarm]);

  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  function setHours(day, patch) {
    setForm((f) => ({ ...f, sendWindows: { ...f.sendWindows, [day]: { ...f.sendWindows[day], ...patch } } }));
    setServerHours((s) => (s.days[day] || s.week ? { days: { ...s.days, [day]: undefined }, week: '' } : s));
  }
  function discard() {
    const fresh = fromAlarm(alarm);
    setForm(fresh);
    setServerHours(NO_SERVER_HOURS);
    setMsg('');
    // Back to the saved values: read them again, since another manager may
    // have saved newer ones after this page opened (taken only if nothing is
    // typed meanwhile).
    resync.current = { kind: 'discard', snap: JSON.stringify(fresh) };
    if (reload) reload();
  }

  const hoursCheck = useMemo(() => hoursProblems(form.sendWindows), [form.sendWindows]);
  // What each row shows: this form's checks, then what the server said.
  const hoursErrors = useMemo(() => {
    const out = {};
    for (const day of new Set([...Object.keys(hoursCheck.days), ...Object.keys(serverHours.days)])) {
      const c = hoursCheck.days[day] || {};
      const s = serverHours.days[day] || {};
      const e = { row: s.row, enabled: s.enabled, start: c.start || s.start, end: c.end || s.end };
      if (Object.values(e).some(Boolean)) out[day] = e;
    }
    return out;
  }, [hoursCheck, serverHours]);

  const problems = useMemo(() => {
    const out = [];
    for (const [k, [min, max]] of Object.entries(LIMITS)) {
      const n = Number(form[k]);
      if (form[k] === '' || !Number.isInteger(n) || n < min || n > max) out.push(`${k.replace(/([A-Z])/g, ' $1').toLowerCase()} must be a whole number from ${min} to ${max}.`);
    }
    if (form.failedPaymentReminderDays.length === 0 && form.sendFailedPaymentEmails) out.push('Add at least one failed-payment reminder day, or turn failed-payment emails off.');
    if (form.failedPaymentReminderDays.length > 10) out.push('At most 10 failed-payment reminder days.');
    out.push(...hoursProblemLines(hoursCheck.days, hoursCheck.week));
    if (form.contractsCcEmail && !EMAIL_RE.test(form.contractsCcEmail.trim())) out.push('The internal copy address is not a valid email.');
    return out;
  }, [form, hoursCheck]);

  async function save() {
    if (readOnly) return;
    if (problems.length) return setMsg(`Error: ${problems[0]}`);
    setBusy(true);
    setMsg('');
    try {
      // Only what this screen changed: the fields that differ from the
      // settings it loaded, and the email hours by day (hoursChanges).
      const body = changedFields(form, fromAlarm(alarm));
      const hours = hoursChanges(form.sendWindows, baseHours);
      if (hours) body.sendWindows = hours;
      await api.patch('/api/settings/alarm', body);
      resync.current = { kind: 'saved' };
      setServerHours(NO_SERVER_HOURS);
      setMsg('Saved. The reminder worker picks the new cadence and email hours up on its next run.');
      onSaved && onSaved();
    } catch (e) {
      const sp = hoursServerProblems(e);
      if (sp.any) {
        // Save is off while this form finds anything wrong with the hours, so
        // the server merged them over stored hours that differ from the ones
        // this page loaded (saved since by someone else). Read them again
        // before saying what to do (the effect above).
        resync.current = { kind: 'stale', base: baseHours, sp };
        setMsg('Error: Nothing was saved. Reading the saved email hours again…');
        const ok = reload ? await reload() : false;
        if (ok === false && resync.current && resync.current.kind === 'stale') {
          resync.current = null;
          setServerHours({ days: sp.days, week: sp.week });
          setMsg(hoursRefusedText(sp));
        }
      } else {
        setMsg(`Error: ${errText(e)}`);
      }
    } finally {
      setBusy(false);
    }
  }

  // Worked examples under each cadence, from a sample date.
  const sample = useMemo(() => {
    const signed = new Date();
    signed.setHours(12, 0, 0, 0);
    const first = Number(form.paymentSetupNudgeDays) || 0;
    const every = Number(form.paymentSetupNudgeRepeatDays) || 0;
    const maxN = Number(form.maxPaymentSetupNudges) || 0;
    const nudges = [];
    for (let i = 0; i < maxN && i < 6; i++) nudges.push(day(addDays(signed, first + i * every)));
    const maxF = Number(form.maxFailedPaymentReminders) || 0;
    const failed = form.failedPaymentReminderDays.slice(0, maxF).map((n) => day(addDays(signed, n)));
    return { signed: day(signed), nudges, failed, maxN, maxF };
  }, [form]);

  const sections = (
    <>
      <Section title="Global switches">
        <Switch id="rm-reminders" checked={form.paymentRemindersEnabled} onChange={(v) => set('paymentRemindersEnabled', v)} label="Upcoming payment reminders" help="The amount with the tax breakdown, the charge date and the card on file, sent before each monthly charge." />
        <Switch id="rm-invoices" checked={form.autoSendInvoices} onChange={(v) => set('autoSendInvoices', v)} label="Email a receipt after each payment" help="Invoice number, period, subtotal, tax and total, with links to the Stripe invoice and PDF." />
        <Switch id="rm-failed" checked={form.sendFailedPaymentEmails} onChange={(v) => set('sendFailedPaymentEmails', v)} label="Email the homeowner when a payment fails" help="Staff get an internal alert either way; this is the homeowner-facing notice and the follow-ups below." />
      </Section>

      <Section
        title="Email hours"
        id="rm-hours"
        hint="Scheduled reminder emails (upcoming payment, card expiring, payment set-up nudges and failed-payment reminders) only go out on the days and between the times below. The reminder worker checks every hour at :23; an email that falls due outside these hours waits for the first check inside them, and an upcoming-payment reminder whose charge comes first is skipped. Emails a person or an event triggers (portal invites, pay links, receipts, welcome packets, staff alerts) are not held by these hours. Signing emails and their reminders follow the Signing tab."
      >
        <HoursTimezone timezone={timezone} timezoneSource={timezoneSource} />
        {form.sendWindows ? (
          <EmailHoursEditor value={form.sendWindows} onChange={setHours} errors={hoursErrors} weekError={hoursCheck.week || serverHours.week} readOnly={readOnly} idPrefix="rm-hours" />
        ) : (
          <div className="cts-note warn">This server does not report the Alarm Monitoring email hours yet. Deploy the latest server build to set them here.</div>
        )}
      </Section>

      <Section title="Upcoming payment reminder">
        <div className="cts-grid">
          <NumField id="rm-daysBefore" k="reminderDaysBefore" label="Days before the charge" form={form} set={set} suffix="days" help="1 to 14. Stripe charges on the subscription anniversary; the reminder goes out this many days earlier, at the first check inside the email hours above (skipped if the charge comes first)." />
        </div>
      </Section>

      <Section title="Failed payments" hint="After a charge fails Stripe retries on its own schedule. These are the homeowner reminders in between, asking them to update their card in the portal.">
        <div className="cts-grid">
          <Field label="Reminder days after the failure" htmlFor="rm-failedDays" help="Day offsets from the failed charge. Enter a number and press Enter; 1, 3, 7 means a reminder one, three and seven days after the failure. Counters reset when a payment succeeds.">
            <IntChips id="rm-failedDays" value={form.failedPaymentReminderDays} onChange={(v) => set('failedPaymentReminderDays', v)} min={0} max={60} ariaLabel="Failed payment reminder day offsets" />
          </Field>
          <NumField id="rm-maxFailed" k="maxFailedPaymentReminders" label="Maximum reminders per failure" form={form} set={set} suffix="emails" help="0 turns the follow-ups off (the first failure notice still goes out when the switch above is on)." />
        </div>
        <Help>
          Example: a charge fails on {sample.signed} →{' '}
          {sample.failed.length ? `reminders on ${sample.failed.join(', ')}${form.failedPaymentReminderDays.length > sample.maxF ? ` (capped at ${sample.maxF})` : ''}.` : 'no follow-up reminders.'}
        </Help>
      </Section>

      <Section title="Payment set-up nudges" hint="A signed agreement whose homeowner has not set up payment yet. Each nudge repeats the pay link.">
        <div className="cts-grid">
          <NumField id="rm-nudgeFirst" k="paymentSetupNudgeDays" label="First nudge after" form={form} set={set} suffix="days" help="Days after signing (or after the welcome email) before the first nudge." />
          <NumField id="rm-nudgeRepeat" k="paymentSetupNudgeRepeatDays" label="Then every" form={form} set={set} suffix="days" />
          <NumField id="rm-nudgeMax" k="maxPaymentSetupNudges" label="Maximum nudges" form={form} set={set} suffix="emails" help="0 turns nudges off; staff can still resend the pay link by hand." />
        </div>
        <Help>
          Example: signed {sample.signed} → {sample.nudges.length ? `nudges on ${sample.nudges.join(', ')}${sample.maxN > 6 ? '…' : ''}.` : 'no automatic nudges.'}
        </Help>
      </Section>

      <Section title="Pay link" hint="A signed one-click link that logs the homeowner in and opens Stripe Checkout for their package — no password needed.">
        <Switch id="rm-paylink" checked={form.payLinkOnSign} onChange={(v) => set('payLinkOnSign', v)} label="Include the pay link in the welcome email when the agreement is signed" help="Off = the welcome email only has the “create your password” link; payment is set up from the portal." />
        <div className="cts-grid">
          <NumField id="rm-ttl" k="payLinkTtlDays" label="Link valid for" form={form} set={set} suffix="days" help="1 to 90. Expired links show a friendly message and offer the login page; resending from the contract issues a fresh one." />
        </div>
      </Section>

      <Section title="Documents">
        <Switch id="rm-packet" checked={form.sendWelcomePacketOnActivation} onChange={(v) => set('sendWelcomePacketOnActivation', v)} label="Email the welcome packet when the first payment lands" help="Generates the PDF from the Welcome packet template and attaches it. Off = staff send it from the contract page." />
        <Switch id="rm-codesheet" checked={form.codeSheetInPortal} onChange={(v) => set('codeSheetInPortal', v)} label="Let homeowners download their code sheet in the portal" help="The code sheet carries the panel PINs and the duress word. Off (default) = staff hand it over in person or by secure means." />
      </Section>

      <Section title="Agreements">
        <Switch id="rm-closed" checked={form.requireClosedLot} onChange={(v) => set('requireClosedLot', v)} label="Only closed lots can get a monitoring agreement" help="Off = any lot with buyers qualifies (for example one with a booked appointment), so agreements can be prepared before closing." />
        <div className="cts-grid">
          <Field label="Default signing mode for new agreements" htmlFor="rm-mode">
            <select id="rm-mode" value={form.defaultSigningMode} onChange={(e) => set('defaultSigningMode', e.target.value)}>
              {Object.entries(SIGNING_MODE_LABEL).map(([k, label]) => (
                <option key={k} value={k}>
                  {label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Internal copy (BCC on every contract email)" htmlFor="rm-cc">
            <input id="rm-cc" type="email" value={form.contractsCcEmail} onChange={(e) => set('contractsCcEmail', e.target.value)} placeholder="contracts@example.com" />
            <Help>Also the DocuSign carbon copy and the inbox for internal alerts. Blank = alerts go to the Genius Appointments owner email.</Help>
            <AlertTarget alertEmail={alarm.alertEmail} />
          </Field>
        </div>
      </Section>
    </>
  );

  return (
    <div className="card">
      <div className="ct-head">
        <h2>
          <ShieldIcon /> Reminders &amp; emails
        </h2>
      </div>
      <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
        When the monitoring side emails homeowners, and how often. Each contract can also turn its own reminders and receipts off; the switches here
        apply to all of them. Welcome, password, pay-link and cancellation emails always go out. Wording lives under Emails and documents.
      </p>

      {readOnly ? (
        <fieldset className="cts-fieldset" disabled>
          {sections}
        </fieldset>
      ) : (
        sections
      )}

      {readOnly ? (
        <div className="cts-note" role="note">
          Only Alarm Monitoring managers can change these settings.
        </div>
      ) : (
        <>
          <Problems list={problems} dirty={dirty} />
          <SaveBar busy={busy} dirty={dirty} msg={msg} onSave={save} saveLabel="Save reminder settings" disabled={problems.length > 0}>
            {dirty && (
              <button type="button" className="secondary" onClick={discard} disabled={busy}>
                Discard changes
              </button>
            )}
          </SaveBar>
        </>
      )}
    </div>
  );
}
