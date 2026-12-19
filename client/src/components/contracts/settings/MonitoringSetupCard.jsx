import { useState } from 'react';
import { api } from '../../../api';
import { errText } from '../fmt.js';
import { Choice, FieldError, Help, SaveBar, Switch, problemsByField, useReportDirty, useSeededForm } from './shared.jsx';

// Monitoring → Settings → Monitoring setup (docs/clients-portal-design.md §4,
// §1.4): who sets the alarm codes of contracts sent from now on, the setup
// reminder emails, and whether custom clients are asked for keypad PINs.
// PATCH /api/settings/alarm {codesSource, setupRemindersEnabled,
// programCustomPanels}.

const CODE_OPTIONS = [
  {
    value: 'homeowner',
    label: 'The homeowner chooses them in the portal',
    help: 'After signing, the homeowner adds their emergency contacts and picks their disarm phrase, duress word and PINs on the setup page.',
  },
  {
    value: 'generated',
    label: 'The app creates them',
    help: 'Codes are created when the agreement is signed. The homeowner still adds their emergency contacts on the setup page.',
  },
];

function setupOf(alarm) {
  return {
    codesSource: alarm.codesSource === 'generated' ? 'generated' : 'homeowner',
    setupRemindersEnabled: alarm.setupRemindersEnabled !== false,
    programCustomPanels: Boolean(alarm.programCustomPanels),
  };
}

export default function MonitoringSetupCard({ alarm = {}, onSaved, onDirty }) {
  const { form, set, dirty, reset, markSaved } = useSeededForm(alarm, setupOf);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [fieldErr, setFieldErr] = useState({});
  useReportDirty(onDirty, dirty);

  async function save() {
    const before = setupOf(alarm);
    const patch = Object.fromEntries(Object.entries(form).filter(([k, v]) => v !== before[k]));
    if (!Object.keys(patch).length) return;
    setBusy(true);
    setMsg('');
    setFieldErr({});
    try {
      await api.patch('/api/settings/alarm', patch);
      markSaved();
      setMsg(patch.codesSource ? 'Saved. Contracts sent from now on use this choice. Contracts already sent keep theirs.' : 'Saved.');
      onSaved && (await onSaved());
    } catch (e) {
      setFieldErr(problemsByField(e));
      setMsg(`Error: ${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card">
      <div className="ct-head">
        <h2>Monitoring setup</h2>
      </div>
      <p className="muted" style={{ margin: '0 0 4px', fontSize: 13 }}>
        After signing, each homeowner fills in a short setup page in the portal: who to call when the alarm goes off, and the words and codes that prove it is
        them.
      </p>

      <Choice
        name="ms-codes"
        legend="Who sets the alarm codes"
        help="Applies to contracts sent from now on. Each contract keeps the choice it was sent with."
        value={form.codesSource}
        onChange={(v) => set('codesSource', v)}
        options={CODE_OPTIONS}
      />
      <FieldError id="ms-codes-err">{fieldErr.codesSource}</FieldError>

      <div className="cts-subhead">Reminders and custom clients</div>
      <Switch
        id="ms-reminders"
        checked={form.setupRemindersEnabled}
        onChange={(v) => set('setupRemindersEnabled', v)}
        label="Send setup reminders"
        help="Emails the homeowner 2 and 5 days after their first payment (or after signing, if they paid first) while their setup is not finished. At most 2 reminders, sent during your email hours."
      />
      <FieldError id="ms-reminders-err">{fieldErr.setupRemindersEnabled}</FieldError>
      <Switch
        id="ms-panels"
        checked={form.programCustomPanels}
        onChange={(v) => set('programCustomPanels', v)}
        label="Ask custom clients for keypad PINs"
        help="Custom clients are monitoring only, so by default their setup page asks only for contacts, the disarm phrase and the duress word. Turn this on if you also program their keypads."
      />
      <FieldError id="ms-panels-err">{fieldErr.programCustomPanels}</FieldError>
      <Help style={{ marginTop: 8 }}>Staff can always see each contract’s setup on its Monitoring setup section. Codes are shown only when someone reveals them, and every reveal is logged.</Help>

      <SaveBar busy={busy} dirty={dirty} msg={msg} onSave={save} saveLabel="Save monitoring setup">
        {dirty && (
          <button type="button" className="secondary" onClick={() => { reset(); setMsg(''); setFieldErr({}); }} disabled={busy}>
            Discard changes
          </button>
        )}
      </SaveBar>
    </div>
  );
}
