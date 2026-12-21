import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import Icon from './icons.jsx';
import { savePdf } from './portalApi.js';
import { errField, errText, usePortalAuth, usePortalTitle, welcomePacketFollowsPayment } from './portalAuth.jsx';
import { useContract } from './PortalData.jsx';
import { dateShort, fileSize, isoOf, sentence } from './format.js';
import { Card, Dialog, EmptyState, Field, LiveMessage, Notice, PageHeader, PasswordInput, Pill, Spinner, describedBy, updateThenFocus } from './ui.jsx';
import { ContractGate } from './parts.jsx';

// /portal/documents (§5.1, §4.6, §8.5): the signed agreement, the DocuSign
// certificate and the welcome packet (stored), the code sheet (made on demand
// behind the password, never stored) and the proof-of-monitoring letter (on
// demand, once monitoring is live). Every row says whether it is ready and,
// when it is not, why and when it will be.

export default function PortalDocuments() {
  usePortalTitle('Documents');
  return (
    <>
      <PageHeader title="Documents" subtitle="Your agreement and the papers that go with it." />
      <ContractGate loadingLines={5}>{(c) => <DocumentsBody c={c} />}</ContractGate>
    </>
  );
}

const CODE_SHEET_REASON = {
  no_codes: 'Choose your codes on the Setup page first.',
  not_submitted: 'Send your contacts and codes on the Setup page first.',
  no_account_number: 'Ready once your monitoring account is set up.',
  not_running: 'Only available while this agreement is running.',
  staff_only: 'Ask us for your code sheet.',
};

function DocumentsBody({ c }) {
  const { me } = usePortalAuth();
  const { link } = useContract();
  const tz = me && me.timezone;
  const [live, setLive] = useState({ tone: 'ok', text: '' });
  const [busy, setBusy] = useState('');
  const [sheetOpen, setSheetOpen] = useState(false);

  if (c.status === 'sent') {
    return (
      <Card>
        <EmptyState
          icon="file"
          title="Your documents appear after signing"
          action={
            <Link to={link('/portal')} className="pt-btn pt-btn-primary">
              <span>Go to your agreement</span>
              <Icon name="arrowRight" size={18} />
            </Link>
          }
        >
          <p>Once everyone has signed, your signed agreement and the papers that go with it show up here.</p>
        </EmptyState>
      </Card>
    );
  }

  const docs = Array.isArray(c.documents) ? c.documents : [];
  const byKind = (k) => docs.find((d) => d.kind === k);
  const onDemand = c.onDemand || {};
  const sheet = onDemand.codeSheet || {};
  const proof = onDemand.proofOfMonitoring || {};
  const base = `/api/portal/contracts/${encodeURIComponent(c.id)}/documents`;

  async function download(kind, label, fallbackName) {
    setBusy(kind);
    setLive({ tone: 'ok', text: '' });
    try {
      await savePdf(`${base}/${kind}`, { fallbackName });
      setLive({ tone: 'ok', text: `${label} downloaded.` });
    } catch (err) {
      setLive({ tone: 'danger', text: `${label}: ${errText(err, 'The file could not be downloaded. Please try again.')}` });
    }
    setBusy('');
  }

  const signed = byKind('agreement_signed');
  const cert = byKind('certificate');
  const packet = byKind('welcome_packet');
  const running = ['awaiting_payment', 'active', 'past_due', 'unpaid'].includes(c.status);
  // Made when the first payment goes through (or sent by our team when that is
  // turned off), so a running agreement without one is "not added yet".
  const packetLater =
    c.status === 'awaiting_payment' && welcomePacketFollowsPayment(c, me)
      ? 'Emailed to you and added here after your first payment.'
      : running
        ? 'Not added yet. Ask us if you would like a copy.'
        : 'Not available for this agreement.';

  const rows = [
    {
      key: 'agreement_signed',
      icon: 'pen',
      title: 'Signed agreement',
      text: c.copy && c.copy.sentAt ? `Your monitoring agreement with every signature. A copy was emailed to you on ${dateShort(c.copy.sentAt, tz)}.` : 'Your monitoring agreement with every signature.',
      doc: signed,
      later: 'Ready once everyone has signed.',
    },
    {
      key: 'certificate',
      icon: 'checkCircle',
      title: 'Certificate of completion',
      text: 'DocuSign’s record of who signed and when.',
      doc: cert,
      later: c.signedAt ? 'Not available for this agreement. Ask us if you need it.' : 'Ready once everyone has signed.',
      // A paper agreement has no DocuSign record.
      hideWhenMissing: c.signingMode === 'paper',
    },
    {
      key: 'welcome_packet',
      icon: 'sparkle',
      title: 'Welcome packet',
      text: 'Your guide to the alarm, the monitoring centre and what to do in an emergency.',
      doc: packet,
      later: packetLater,
    },
  ].filter((r) => r.doc || !r.hideWhenMissing);

  return (
    <div className="pt-stack">
      <Card title="Your documents" icon="file" flush>
        <ul className="pt-doclist">
          {rows.map((r) => (
            <DocRow
              key={r.key}
              icon={r.icon}
              title={r.title}
              text={r.text}
              meta={
                r.doc ? (
                  <>
                    <time dateTime={isoOf(r.doc.createdAt)}>{dateShort(r.doc.createdAt, tz)}</time>
                    {r.doc.size ? ` · ${fileSize(r.doc.size)}` : ''} · PDF
                  </>
                ) : null
              }
              state={r.doc ? null : r.later}
              action={
                r.doc ? (
                  <button type="button" className="pt-btn pt-btn-secondary" onClick={() => download(r.key, r.title, r.doc.filename || `${r.key}.pdf`)} disabled={busy === r.key} aria-label={`Download ${r.title}`}>
                    {busy === r.key ? <Spinner /> : <Icon name="download" size={18} />}
                    <span>{busy === r.key ? 'Downloading…' : 'Download'}</span>
                  </button>
                ) : null
              }
            />
          ))}
        </ul>
      </Card>

      <Card title="Made when you ask" icon="lock" subtitle="We create these on the spot from your current details. They are never stored." flush>
        <ul className="pt-doclist">
          <DocRow
            icon="key"
            title="Code sheet"
            text="Your account number, codes and emergency contacts in call order, on one page. Your password is needed every time."
            badge={
              <Pill tone="neutral" icon="lock">
                Confidential
              </Pill>
            }
            state={sheet.available ? null : CODE_SHEET_REASON[sheet.reason] || 'Not available right now.'}
            stateAction={
              !sheet.available && ['no_codes', 'not_submitted'].includes(sheet.reason) ? (
                <Link to={link('/portal/setup')} className="pt-link pt-link-strong">
                  Go to Setup
                  <Icon name="arrowRight" size={16} />
                </Link>
              ) : null
            }
            action={
              sheet.available ? (
                <button type="button" className="pt-btn pt-btn-secondary" onClick={() => setSheetOpen(true)}>
                  <Icon name="lock" size={18} />
                  <span>Get code sheet</span>
                </button>
              ) : null
            }
          />
          <DocRow
            icon="shield"
            title="Proof of monitoring"
            text="A letter for your home insurance that confirms your home is monitored, and since when."
            state={proof.available ? null : c.status === 'active' ? 'Ready once your monitoring is live.' : c.status === 'canceled' ? 'Only available while monitoring is active.' : 'Ready once your payments are up to date and monitoring is live.'}
            action={
              proof.available ? (
                <button type="button" className="pt-btn pt-btn-secondary" onClick={() => download('proof_of_monitoring', 'Proof of monitoring', `${c.number || 'agreement'}-proof-of-monitoring.pdf`)} disabled={busy === 'proof_of_monitoring'} aria-label="Download proof of monitoring">
                  {busy === 'proof_of_monitoring' ? <Spinner /> : <Icon name="download" size={18} />}
                  <span>{busy === 'proof_of_monitoring' ? 'Preparing…' : 'Download'}</span>
                </button>
              ) : null
            }
          />
        </ul>
      </Card>
      <LiveMessage tone={live.tone}>{live.text}</LiveMessage>

      {sheetOpen && (
        <CodeSheetDialog
          c={c}
          onClose={() => setSheetOpen(false)}
          onDone={(name) => {
            setSheetOpen(false);
            setLive({ tone: 'ok', text: `Your code sheet was downloaded${name ? ` as ${name}` : ''}. We did not keep a copy.` });
          }}
        />
      )}
    </div>
  );
}

function DocRow({ icon, title, text, meta, badge, state, stateAction, action }) {
  return (
    <li className={`pt-docrow${state ? ' is-unavailable' : ''}`}>
      <span className="pt-docrow-icon" aria-hidden="true">
        <Icon name={icon} size={22} />
      </span>
      <div className="pt-docrow-body">
        <p className="pt-docrow-title">
          <span>{title}</span>
          {badge}
        </p>
        <p className="pt-docrow-text">{text}</p>
        {meta && <p className="pt-docrow-meta">{meta}</p>}
        {state && (
          <p className="pt-docrow-state">
            <Icon name="clock" size={16} />
            <span>{state}</span>
          </p>
        )}
        {stateAction}
      </div>
      {action && <div className="pt-docrow-action">{action}</div>}
    </li>
  );
}

// ---------------------------------------------------------------------------
// Code sheet: the password every time, the spoken words optional
// ---------------------------------------------------------------------------

function CodeSheetDialog({ c, onClose, onDone }) {
  // Without keypad PINs the spoken words are the whole sheet, so the choice
  // to leave them out is only offered when the server says it applies.
  const verbalOption = !(c.onDemand && c.onDemand.codeSheet && c.onDemand.codeSheet.verbalOption === false);
  const [password, setPassword] = useState('');
  const [verbal, setVerbal] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState({ field: '', text: '' });
  const pwRef = useRef(null);

  async function submit() {
    if (!password) {
      setError({ field: 'password', text: 'Enter your password.' });
      if (pwRef.current) pwRef.current.focus();
      return;
    }
    setBusy(true);
    setError({ field: '', text: '' });
    try {
      const name = await savePdf(`/api/portal/contracts/${encodeURIComponent(c.id)}/documents/code_sheet`, {
        method: 'POST',
        body: { password, verbal: verbalOption ? verbal : true },
        fallbackName: `${c.number || 'agreement'}-code-sheet.pdf`,
      });
      setPassword('');
      setBusy(false);
      onDone(name);
      return;
    } catch (err) {
      const field = err.message === 'wrong_password' || errField(err) === 'password' ? 'password' : '';
      // The password is asked again, so focus goes back to it.
      updateThenFocus(() => {
        setError({ field, text: errText(err, 'The code sheet could not be made. Please try again.') });
        setPassword('');
        setBusy(false);
      }, pwRef);
    }
  }

  const pwError = error.field === 'password' ? error.text : '';
  const formError = !error.field && error.text;
  return (
    <Dialog
      title="Get your code sheet"
      description="We make the sheet now from your current codes and contacts and send it straight to you. We do not keep a copy."
      onClose={onClose}
      busy={busy}
      onSubmit={submit}
      initialFocus={pwRef}
      footer={
        <>
          <button type="button" className="pt-btn pt-btn-secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="pt-btn pt-btn-primary" disabled={busy}>
            {busy ? <Spinner /> : <Icon name="download" size={18} />}
            <span>{busy ? 'Preparing…' : 'Download code sheet'}</span>
          </button>
        </>
      }
    >
      <Notice tone="warn" icon="lock" quiet>
        <p>Anyone with this sheet can turn off your alarm. Print it or save it somewhere private, and do not email it.</p>
      </Notice>
      {verbalOption && (
        <label className="pt-check">
          <input type="checkbox" checked={verbal} onChange={(e) => setVerbal(e.target.checked)} disabled={busy} aria-describedby="pt-sheet-verbal-hint" />
          <span className="pt-check-text">
            <span className="pt-check-label">Include my disarm phrase and duress word</span>
            <span className="pt-hint" id="pt-sheet-verbal-hint">
              These are the words you say to the monitoring centre on the phone. Leave this off if the sheet stays near your alarm panel.
            </span>
          </span>
        </label>
      )}
      <Field id="pt-sheet-password" label="Your portal password" hint="We ask every time, to keep your codes safe." error={pwError}>
        <PasswordInput
          id="pt-sheet-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          invalid={Boolean(pwError)}
          describedById={describedBy('pt-sheet-password', { hint: true, error: Boolean(pwError) })}
          inputRef={pwRef}
          disabled={busy}
        />
      </Field>
      {formError && (
        <p className="pt-inline-error" role="alert">
          <Icon name="alert" size={16} />
          <span>{sentence(formError)}</span>
        </p>
      )}
    </Dialog>
  );
}
