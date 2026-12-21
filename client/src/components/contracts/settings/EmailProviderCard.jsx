import { useState } from 'react';
import { api } from '../../../api';
import { GuardedLink } from '../../Access.jsx';
import { EMAIL_RE, errDetail as errText } from './shared.jsx';
import { Dot, HealthLine, Help, Msg } from './shared.jsx';
import { sentence } from '../fmt.js';

// Alarm Monitoring settings → Email (Resend). Every Alarm Monitoring email
// goes out through Resend only: there is no provider choice and no fallback
// to SMTP (Genius Appointments email uses SMTP, in Genius Appointments
// settings). When Resend is not configured nothing is sent
// (resend_not_configured), and the card says what happens to each kind: the
// automatic welcome emails, welcome packets (contracts activated in the last
// 7 days), receipts and failed-payment notices are held and go out once
// Resend is set up (workers/contractTailWorker, billing.retryPendingEmails);
// scheduled reminders go out when next due; cancellations, password resets,
// internal alerts, test sends and pay links sent by hand are not sent (the
// person sending is told). Keys live in .env
// (RESEND_API_KEY, RESEND_FROM); GET /api/settings reports
// email.monitoring { provider, configured, from, fromName, health } and
// resend { configured, from, fromName, fromDisplay, health }.
// POST /api/settings/test/resend { to? } checks the key and, with an
// address, sends a short test email.

const WHAT_GOES = [
  'Contract emails: signed-agreement confirmations and cancellation notices',
  'Homeowner portal invites and password resets',
  'Pay links, welcome packets and receipts',
  'Payment reminders and failed-payment notices',
  'Contract admin alerts and template test sends',
];

function MailIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="M3 7l9 6 9-6" />
    </svg>
  );
}

export default function EmailProviderCard({ email = {}, resend = {}, onSaved, tz }) {
  const status = email.monitoring || {};
  const configured = Boolean(status.configured ?? resend.configured);
  const from = status.from || resend.from || '';
  const fromName = status.fromName || resend.fromName || '';
  const sender = resend.fromDisplay || (fromName && from && !from.includes('<') ? `${fromName} <${from}>` : from);
  const health = status.health || resend.health || null;
  const [testTo, setTestTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [testMsg, setTestMsg] = useState('');

  const to = testTo.trim();
  const badTo = Boolean(to) && !EMAIL_RE.test(to);

  async function test() {
    if (badTo) return;
    setBusy(true);
    setTestMsg('');
    try {
      const r = await api.post('/api/settings/test/resend', to ? { to } : {});
      if (r && r.ok === false) setTestMsg(`Test failed: ${r.message || 'Resend did not accept the request.'}`);
      else {
        // A sending-only key cannot read the domain list, so Resend skips that
        // check (restricted: true) but the key works and the test email goes out.
        const head = r && r.restricted ? 'Resend accepted the key. The domain check was skipped because this is a sending-only key.' : `Resend accepted the key.${r && r.message ? ` ${sentence(r.message)}` : ''}`;
        setTestMsg(`${head}${to ? ` A test email was sent to ${to}.` : ''}`);
      }
    } catch (e) {
      setTestMsg(`Test failed: ${errText(e)}`);
    } finally {
      setBusy(false);
      if (onSaved) onSaved();
    }
  }

  return (
    <div className="card" id="email-resend">
      <div className="ct-head">
        <h2>
          <MailIcon /> Email (Resend)
        </h2>
        <span className={`badge ${configured ? 'ok' : 'err'}`}>{configured ? 'Configured' : 'Not configured'}</span>
      </div>
      <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
        Every Alarm Monitoring email is sent through Resend, and only through Resend. Genius Appointments emails go out separately through the SMTP mailbox
        {' ('}
        <GuardedLink module="appointments" level="manager" to="/settings">
          Genius Appointments settings
        </GuardedLink>
        ), so a problem here never affects them.
      </p>

      {!configured && (
        <div className="cts-note warn" role="alert">
          <strong>Alarm Monitoring emails are not being sent:</strong> Resend is not configured and there is no fallback to SMTP. Welcome emails, welcome
          packets (contracts activated in the last 7 days), receipts and failed-payment notices wait and go out once Resend is set up and the server
          restarted; scheduled reminders go out when next due. Cancellation notices, password resets, internal alerts, test sends and pay links sent by
          hand are not sent. To turn it on: create an API key at resend.com, verify your sending domain there, then add{' '}
          <span className="kbd">RESEND_API_KEY=re_…</span> and <span className="kbd">RESEND_FROM=&quot;Example Home Security &lt;info@example.com&gt;&quot;</span> to
          .env and restart the server.
        </div>
      )}

      <div className="cts-section">
        <h3>Status</h3>
        <div className="cts-grid" style={{ gap: '10px 18px' }}>
          <div>
            <div className="ct-label">Connection</div>
            <div style={{ marginTop: 4 }}>
              <Dot ok={configured} label="API key and sender" title="RESEND_API_KEY and RESEND_FROM in .env" />
            </div>
          </div>
          <div>
            <div className="ct-label">Sender</div>
            <div style={{ marginTop: 4, fontSize: 13.5, overflowWrap: 'anywhere' }}>{sender || <span className="muted">RESEND_FROM not set</span>}</div>
          </div>
          <div>
            <div className="ct-label">Last check</div>
            <div style={{ marginTop: 4, fontSize: 13 }}>
              <HealthLine h={health} tz={tz} />
            </div>
          </div>
        </div>
      </div>

      <div className="cts-section">
        <h3>Sent through Resend</h3>
        <ul style={{ margin: '4px 0 0', paddingLeft: 18, fontSize: 13 }}>
          {WHAT_GOES.map((t) => (
            <li key={t}>{t}</li>
          ))}
        </ul>
      </div>

      <div className="cts-section">
        <h3>Test Resend</h3>
        <Help>Checks the API key with Resend; with an address, also sends a short test email through Resend.</Help>
        <div className="cts-inline" style={{ marginTop: 8 }}>
          <input
            type="email"
            value={testTo}
            onChange={(e) => setTestTo(e.target.value)}
            placeholder="you@example.com (optional)"
            style={{ maxWidth: 300 }}
            aria-label="Send the test email to"
            aria-invalid={badTo || undefined}
          />
          <button type="button" className="secondary" onClick={test} disabled={busy || !configured || badTo} title={configured ? '' : 'Set RESEND_API_KEY and RESEND_FROM in .env first'}>
            {busy ? 'Testing…' : 'Test Resend'}
          </button>
        </div>
        {badTo && <div className="error">“{to}” is not a valid email address.</div>}
        <Msg msg={testMsg} style={{ marginTop: 8 }} />
      </div>
    </div>
  );
}
