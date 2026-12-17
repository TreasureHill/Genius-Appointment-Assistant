import { useState } from 'react';
import { api } from '../../../api';
import { StatusChip } from '../bits.jsx';
import { errText } from '../fmt.js';
import { Choice, Counter, FieldError, Help, SaveBar, Switch, problemsByField, useReportDirty, useSeededForm } from './shared.jsx';

// Monitoring → Settings → Signing (docs/clients-portal-design.md §7.1–7.3):
// who emails the signing links (signingEmail app | docusign, with the mode
// actually used: app needs Alarm Monitoring email), the signing reminders,
// and the DocuSign email subject and message (placeholders {{company}} and
// {{property}}; blank = the built-in wording). PATCH /api/settings/alarm.

const LIMITS = { docusignSubject: 100, docusignBlurb: 2000 };
const ALLOWED = ['company', 'property'];
// Mirrors services/contracts/docusign.js (DEFAULT_SUBJECT, DEFAULT_BLURB,
// BLURB_WRONG_LINE): what DocuSign sends while the fields are blank.
const BUILT_IN_SUBJECT = '{{company}} alarm monitoring agreement – {{property}}';
const BUILT_IN_BLURB = 'Please review your {{company}} alarm monitoring agreement and sign it.';
const WRONG_LINE = 'If anything is wrong, do not sign — reply to this email.';
const SAMPLE_PROPERTY = '12 Example Street, Toronto';

const DELIVERY_OPTIONS = [
  {
    value: 'app',
    label: 'This app emails the signing link',
    help: 'Each signer gets a branded email when it is their turn. The link opens a review page first, then they sign with DocuSign on that page.',
  },
  {
    value: 'docusign',
    label: 'DocuSign emails the signing link',
    help: 'DocuSign sends its own email from its address, with the subject and message below.',
  },
];

function signingOf(alarm) {
  return {
    signingEmail: alarm.signingEmail === 'docusign' ? 'docusign' : 'app',
    signRemindersEnabled: alarm.signRemindersEnabled !== false,
    docusignSubject: alarm.docusignSubject || '',
    docusignBlurb: alarm.docusignBlurb || '',
  };
}

// The first placeholder that is not {{company}} or {{property}}, if any.
function unknownPlaceholder(text) {
  for (const m of String(text || '').matchAll(/\{\{\s*([^{}]*?)\s*\}\}/g)) if (!ALLOWED.includes(m[1])) return m[1];
  return null;
}
// Same filling as the server: known placeholders replaced, a dangling dash removed.
function fill(text, values) {
  return String(text || '')
    .replace(/\{\{\s*(company|property)\s*\}\}/gi, (_m, k) => values[k.toLowerCase()] || '')
    .replace(/\{\{[^}]*\}\}/g, '')
    .replace(/\s+[–—-]\s*$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
function textProblem(k, value) {
  const v = String(value || '').trim();
  if (v.length > LIMITS[k]) return `Keep it to ${LIMITS[k]} characters.`;
  const bad = unknownPlaceholder(v);
  if (bad != null) return `{{${bad}}} is not available here. Use {{company}} or {{property}}.`;
  return '';
}

export default function SigningCard({ alarm = {}, onSaved, onDirty, onNavigate }) {
  const { form, set, dirty, reset, markSaved } = useSeededForm(alarm, signingOf);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [fieldErr, setFieldErr] = useState({});
  useReportDirty(onDirty, dirty);

  const company = (alarm.brand && (alarm.brand.companyName || alarm.brand.legalName)) || 'Your company';
  const values = { company, property: SAMPLE_PROPERTY };
  const subjectProblem = textProblem('docusignSubject', form.docusignSubject) || fieldErr.docusignSubject || '';
  const blurbProblem = textProblem('docusignBlurb', form.docusignBlurb) || fieldErr.docusignBlurb || '';
  const exampleSubject = fill(form.docusignSubject.trim() || BUILT_IN_SUBJECT, values);
  let exampleBlurb = fill(form.docusignBlurb.trim() || BUILT_IN_BLURB, values);
  if (!exampleBlurb.includes(WRONG_LINE)) exampleBlurb = `${exampleBlurb}${exampleBlurb ? ' ' : ''}${WRONG_LINE}`;

  // What is in force right now (the server's answer, for the saved choice).
  const savedChoice = alarm.signingEmail === 'docusign' ? 'docusign' : 'app';
  const effective = alarm.signingEmailEffective === 'app' ? 'app' : 'docusign';
  const fallsBack = savedChoice === 'app' && effective !== 'app';

  async function save() {
    if (textProblem('docusignSubject', form.docusignSubject) || textProblem('docusignBlurb', form.docusignBlurb)) {
      setMsg('Error: Fix the highlighted fields first.');
      return;
    }
    const before = signingOf(alarm);
    const patch = {};
    for (const [k, v] of Object.entries(form)) {
      const next = typeof v === 'string' ? v.trim() : v;
      if (next !== before[k]) patch[k] = next;
    }
    if (!Object.keys(patch).length) return;
    setBusy(true);
    setMsg('');
    setFieldErr({});
    try {
      await api.patch('/api/settings/alarm', patch);
      markSaved();
      setMsg('Saved. Agreements sent from now on use these settings.');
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
        <h2>Signing</h2>
        <div style={{ flex: 1 }} />
        <StatusChip tone={fallsBack ? 'warn' : 'ok'}>{effective === 'app' ? 'Links sent by this app' : 'Links sent by DocuSign'}</StatusChip>
      </div>
      <p className="muted" style={{ margin: '0 0 4px', fontSize: 13 }}>
        How clients receive the agreement to sign when you send it to them. Agreements signed in person or on paper do not use these emails.
      </p>

      <Choice name="sg-delivery" legend="Who emails the signing link" value={form.signingEmail} onChange={(v) => set('signingEmail', v)} options={DELIVERY_OPTIONS} />
      <FieldError id="sg-delivery-err">{fieldErr.signingEmail}</FieldError>
      {fallsBack ? (
        <div className="cts-note warn" role="note" style={{ marginTop: 8 }}>
          <strong>DocuSign sends the links for now.</strong> {alarm.signingEmailNote || 'Alarm Monitoring email is not set up yet.'}{' '}
          <button type="button" className="ct-link-btn" onClick={() => onNavigate && onNavigate('email')}>
            Set up email
          </button>
        </div>
      ) : (
        <Help style={{ marginTop: 8 }}>
          {effective === 'app' ? 'Signing links are emailed by this app.' : 'Signing links are emailed by DocuSign.'} The choice is saved on each agreement when it is
          sent.
        </Help>
      )}

      <div className="cts-subhead">Reminders</div>
      <Switch
        id="sg-reminders"
        checked={form.signRemindersEnabled}
        onChange={(v) => set('signRemindersEnabled', v)}
        label="Send signing reminders"
        help="When this app emails the signing links, the signer whose turn it is gets a reminder 2 and 5 days later if they have not signed."
      />
      <FieldError id="sg-reminders-err">{fieldErr.signRemindersEnabled}</FieldError>

      <div className="cts-subhead">DocuSign email</div>
      <Help>
        Used when DocuSign emails the link. Leave a field blank to use the built-in wording. You can use <code>{'{{company}}'}</code> for your company name and{' '}
        <code>{'{{property}}'}</code> for the client’s address.
      </Help>
      <label htmlFor="sg-subject">Subject</label>
      <input
        id="sg-subject"
        value={form.docusignSubject}
        onChange={(e) => set('docusignSubject', e.target.value)}
        placeholder={BUILT_IN_SUBJECT}
        aria-invalid={subjectProblem ? 'true' : undefined}
        aria-describedby={`sg-subject-count${subjectProblem ? ' sg-subject-err' : ''}`}
      />
      <div className="cts-field-foot">
        <span />
        <Counter value={form.docusignSubject.trim()} max={LIMITS.docusignSubject} id="sg-subject-count" />
      </div>
      <FieldError id="sg-subject-err">{subjectProblem}</FieldError>

      <label htmlFor="sg-blurb">Message</label>
      <textarea
        id="sg-blurb"
        rows={4}
        value={form.docusignBlurb}
        onChange={(e) => set('docusignBlurb', e.target.value)}
        placeholder={BUILT_IN_BLURB}
        aria-invalid={blurbProblem ? 'true' : undefined}
        aria-describedby={`sg-blurb-help sg-blurb-count${blurbProblem ? ' sg-blurb-err' : ''}`}
      />
      <div className="cts-field-foot">
        <div className="cts-help" id="sg-blurb-help">
          The line “{WRONG_LINE}” is always added at the end.
        </div>
        <Counter value={form.docusignBlurb.trim()} max={LIMITS.docusignBlurb} id="sg-blurb-count" />
      </div>
      <FieldError id="sg-blurb-err">{blurbProblem}</FieldError>

      <div className="cts-example" aria-label="Example DocuSign email">
        <span className="cts-example-label">Example</span>
        <div>
          <strong>{exampleSubject}</strong>
        </div>
        <div style={{ marginTop: 4, whiteSpace: 'pre-line' }}>{exampleBlurb}</div>
        <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
          Shown with a sample address. Each email uses the client’s property.
        </div>
      </div>

      <SaveBar busy={busy} dirty={dirty} msg={msg} onSave={save} saveLabel="Save signing settings" disabled={Boolean(subjectProblem || blurbProblem)}>
        {dirty && (
          <button type="button" className="secondary" onClick={() => { reset(); setMsg(''); setFieldErr({}); }} disabled={busy}>
            Discard changes
          </button>
        )}
      </SaveBar>
    </div>
  );
}
