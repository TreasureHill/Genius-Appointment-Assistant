import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../../api';
import { ShieldIcon } from '../LotContractCard.jsx';
import { Field, Help, Problems, SaveBar, Section, errDetail as errText, useReportDirty } from './shared.jsx';

// Monitoring → Settings → Installation defaults. What a new contract's
// alarm.system starts with (panel, keypads, sensors, connection, app) and
// the installer name, plus the account-number format (prefix + zero-padded
// counter → AK84501). PATCH /api/settings/alarm { install, accountPrefix,
// accountDigits }.

const INSTALL_FIELDS = ['installerName', 'panelModel', 'keypads', 'sensors', 'connection', 'appName'];
const PREFIX_RE = /^[A-Z0-9]{1,6}$/;

function fromAlarm(a) {
  const inst = (a && a.install) || {};
  return {
    ...Object.fromEntries(INSTALL_FIELDS.map((k) => [k, inst[k] == null ? '' : String(inst[k])])),
    accountPrefix: a.accountPrefix == null ? 'AK' : String(a.accountPrefix),
    accountDigits: String(a.accountDigits ?? 5),
    accountSeq: String(a.accountSeq ?? 84500),
  };
}

export function formatAccountNumber(prefix, seq, digits) {
  return `${prefix}${String(Math.max(0, Number(seq) || 0)).padStart(Number(digits) || 0, '0')}`;
}

export default function InstallDefaultsForm({ alarm = {}, onSaved, onDirty }) {
  const [form, setForm] = useState(() => fromAlarm(alarm));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const justSaved = useRef(false);

  const baseline = useMemo(() => JSON.stringify(fromAlarm(alarm)), [alarm]);
  const dirty = JSON.stringify(form) !== baseline;
  useReportDirty(onDirty, dirty);
  useEffect(() => {
    if (justSaved.current) {
      justSaved.current = false;
      setForm(fromAlarm(alarm));
    }
  }, [alarm]);

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const digits = Number(form.accountDigits);
  const digitsOk = Number.isInteger(digits) && digits >= 3 && digits <= 8;
  const prefixOk = PREFIX_RE.test(form.accountPrefix);
  const savedSeq = Number(alarm.accountSeq ?? 84500) || 0;
  const seqNum = Number(form.accountSeq);
  const seqOk = form.accountSeq !== '' && Number.isInteger(seqNum) && seqNum >= 0;
  const seq = seqOk ? seqNum : savedSeq;
  const seqChanged = seqOk && seqNum !== savedSeq;
  const nextNumber = formatAccountNumber(prefixOk ? form.accountPrefix : '?', seq + 1, digitsOk ? digits : 5);
  const overflow = digitsOk && String(seq + 1).length > digits;

  const problems = [];
  if (!prefixOk) problems.push('Prefix must be 1 to 6 uppercase letters or digits (e.g. AK).');
  if (!digitsOk) problems.push('Digits must be a whole number from 3 to 8.');
  if (!seqOk) problems.push('The counter must be a whole number (0 or more).');
  else if (digitsOk && seqChanged && seqNum + 1 >= 10 ** digits) problems.push(`The counter must fit in ${digits} digits.`);

  async function save() {
    if (problems.length) return setMsg(`Error: ${problems[0]}`);
    setBusy(true);
    setMsg('');
    try {
      await api.patch('/api/settings/alarm', {
        install: Object.fromEntries(INSTALL_FIELDS.map((k) => [k, String(form[k] || '').trim()])),
        accountPrefix: form.accountPrefix,
        accountDigits: digits,
        ...(seqChanged ? { accountSeq: seqNum } : {}),
      });
      justSaved.current = true;
      setMsg('Saved. New contracts start with these system details.');
      onSaved && onSaved();
    } catch (e) {
      setMsg(`Error: ${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card">
      <div className="ct-head">
        <h2>
          <ShieldIcon /> Installation defaults
        </h2>
      </div>
      <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
        Filled into each new contract’s Alarm account card when the agreement completes (only blanks are filled, never overwriting what staff typed).
        The code sheet and welcome packet print these as the system details. Edit a specific home on its contract page.
      </p>

      <Section title="System">
        <div className="cts-grid">
          <Field label="Installer name" htmlFor="in-installer" help="Who installs by default; shown as “installed by” until changed per contract.">
            <input id="in-installer" value={form.installerName} onChange={set('installerName')} placeholder="Genius Smart Home" maxLength={120} />
          </Field>
          <Field label="Panel model" htmlFor="in-panel">
            <input id="in-panel" value={form.panelModel} onChange={set('panelModel')} placeholder="Qolsys IQ Panel 4" maxLength={120} />
          </Field>
          <Field label="Keypads" htmlFor="in-keypads">
            <input id="in-keypads" value={form.keypads} onChange={set('keypads')} placeholder="1 IQ Remote" maxLength={120} />
          </Field>
          <Field label="Sensors" htmlFor="in-sensors" help="Free text, e.g. “3 door contacts, 1 motion, 1 glass-break”. Blank = filled in per home.">
            <input id="in-sensors" value={form.sensors} onChange={set('sensors')} placeholder="Door contacts, motion detector" maxLength={120} />
          </Field>
          <Field label="Connection" htmlFor="in-connection">
            <input id="in-connection" value={form.connection} onChange={set('connection')} placeholder="Wi-Fi and cellular" maxLength={120} />
          </Field>
          <Field label="App name" htmlFor="in-app" help="The phone app named in the welcome packet (“download the Alarm.com app”).">
            <input id="in-app" value={form.appName} onChange={set('appName')} placeholder="Alarm.com app" maxLength={120} />
          </Field>
        </div>
      </Section>

      <Section title="Account numbers" hint="Every completed agreement gets a monitoring account number: the prefix plus a zero-padded counter that only ever goes up. Changing the format affects numbers assigned from now on; existing accounts keep theirs.">
        <div className="cts-grid" style={{ maxWidth: 560 }}>
          <Field label="Prefix" htmlFor="in-prefix" help="1 to 6 uppercase letters or digits.">
            <input id="in-prefix" value={form.accountPrefix} onChange={(e) => setForm((f) => ({ ...f, accountPrefix: e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) }))} className="cts-small-input ct-mono" maxLength={6} aria-invalid={!prefixOk || undefined} style={{ borderColor: prefixOk ? undefined : 'var(--danger)' }} />
          </Field>
          <Field label="Digits" htmlFor="in-digits" help="3 to 8. The counter is padded with zeros to this width.">
            <input id="in-digits" type="number" min={3} max={8} value={form.accountDigits} onChange={set('accountDigits')} className="cts-small-input" aria-invalid={!digitsOk || undefined} style={{ borderColor: digitsOk ? undefined : 'var(--danger)' }} />
          </Field>
          <Field label="Counter (last number used)" htmlFor="in-seq" help="Only changeable until the first account number is assigned; the server refuses afterwards. Default 84500 continues the existing Apex numbering.">
            <input id="in-seq" type="number" min={0} step={1} value={form.accountSeq} onChange={set('accountSeq')} className="cts-small-input ct-mono" aria-invalid={!seqOk || undefined} style={{ borderColor: seqOk ? undefined : 'var(--danger)' }} />
          </Field>
        </div>
        <div className="cts-note" style={{ display: 'flex', gap: 18, flexWrap: 'wrap', alignItems: 'center' }}>
          <div>
            <div className="ct-label">Next account number</div>
            <div className="ct-mono" style={{ fontSize: 20, fontWeight: 700, letterSpacing: 1 }} aria-live="polite">
              {!dirty && alarm.nextAccountNumber ? alarm.nextAccountNumber : nextNumber}
            </div>
          </div>
          <div>
            <div className="ct-label">Last issued</div>
            <div className="ct-mono" style={{ fontSize: 14 }}>
              {savedSeq ? formatAccountNumber(alarm.accountPrefix || form.accountPrefix, savedSeq, alarm.accountDigits || digits) : '—'}
            </div>
          </div>
          <div className="muted" style={{ fontSize: 12, flex: 1, minWidth: 200 }}>
            Counter at {savedSeq.toLocaleString()}{seqChanged ? ` → ${seqNum.toLocaleString()} after save` : ''}. Numbers already issued never change.
          </div>
        </div>
        {overflow && <Help style={{ color: 'var(--warn)' }}>The counter already has more digits than the width above; numbers will simply be longer. Increase the digits to keep them aligned.</Help>}
      </Section>

      <Problems list={problems} dirty={dirty} />
      <SaveBar busy={busy} dirty={dirty} msg={msg} onSave={save} saveLabel="Save installation defaults" disabled={problems.length > 0}>
        {dirty && (
          <button type="button" className="secondary" onClick={() => setForm(fromAlarm(alarm))} disabled={busy}>
            Discard changes
          </button>
        )}
      </SaveBar>
    </div>
  );
}
