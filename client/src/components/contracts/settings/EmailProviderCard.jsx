import { useEffect, useState } from 'react';
import { api } from '../../../api';
import { errDetail as errText } from './shared.jsx';
import { Dot, HealthLine, Help, Msg } from './shared.jsx';

// Settings → Email provider: Auto / SMTP / Resend for every email the app
// sends (appointments and monitoring alike). Secrets stay in .env; GET
// /api/settings reports them as booleans. PATCH /api/settings/email-provider
// { provider }; POST /api/settings/test/resend | /test/smtp { to? }.

const OPTIONS = [
  { value: 'auto', label: 'Automatic', hint: 'Resend when RESEND_API_KEY and RESEND_FROM are set in .env, otherwise SMTP. Recommended.' },
  { value: 'smtp', label: 'SMTP', hint: 'The mail server in .env (SMTP_HOST, SMTP_USER, SMTP_FROM). What the appointment emails have always used.' },
  { value: 'resend', label: 'Resend', hint: 'Resend’s HTTP API (resend.com): better deliverability and delivery logs. Needs RESEND_API_KEY and a verified RESEND_FROM domain.' },
];

function MailIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="M3 7l9 6 9-6" />
    </svg>
  );
}

export default function EmailProviderCard({ email = {}, resend = {}, smtp = {}, onSaved, tz }) {
  const saved = email.provider || 'auto';
  const [provider, setProvider] = useState(saved);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [testTo, setTestTo] = useState('');
  const [testMsg, setTestMsg] = useState('');

  useEffect(() => setProvider(saved), [saved]);

  const effectiveFor = (p) => (p === 'auto' ? (resend.configured || email.resendConfigured ? 'resend' : 'smtp') : p);
  const effective = email.effective || email.effectiveProvider || effectiveFor(saved);
  const chosenEffective = effectiveFor(provider);
  const configured = { smtp: Boolean(smtp.configured ?? email.smtpConfigured), resend: Boolean(resend.configured ?? email.resendConfigured) };
  const dirty = provider !== saved;

  async function save() {
    setBusy('save');
    setMsg('');
    try {
      await api.patch('/api/settings/email-provider', { provider });
      setMsg(`Saved. Emails now go through ${chosenEffective === 'resend' ? 'Resend' : 'SMTP'}.`);
      onSaved && onSaved();
    } catch (e) {
      setMsg(`Error: ${errText(e)}`);
    } finally {
      setBusy('');
    }
  }

  async function test(which) {
    setBusy(which);
    setTestMsg('');
    try {
      const r = await api.post(`/api/settings/test/${which}`, testTo.trim() ? { to: testTo.trim() } : {});
      const name = which === 'resend' ? 'Resend' : 'SMTP';
      setTestMsg(r && r.ok === false ? `Test failed (${name}): ${r.message || 'unknown error'}` : `${name} ok: ${(r && r.message) || 'connection verified'}${r && r.messageId ? ` (message ${r.messageId})` : ''}${testTo.trim() && r && r.ok !== false ? ` · test email sent to ${testTo.trim()}` : ''}`);
    } catch (e) {
      setTestMsg(`Test failed (${which === 'resend' ? 'Resend' : 'SMTP'}): ${errText(e)}`);
    } finally {
      setBusy('');
      onSaved && onSaved();
    }
  }

  return (
    <div className="card" id="email-provider">
      <div className="ct-head">
        <h2>
          <MailIcon /> Email provider
        </h2>
        <span className={`badge ${configured[effective] ? 'ok' : 'err'}`}>{effective === 'resend' ? 'Resend' : 'SMTP'} in use</span>
      </div>
      <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
        How every email leaves the app: appointment requests, reminders and all monitoring emails. Keys live in <span className="kbd">.env</span>; this
        only chooses which configured provider is used.
      </p>

      <div className="ct-radio-group" role="radiogroup" aria-label="Email provider">
        {OPTIONS.map((o) => {
          const eff = effectiveFor(o.value);
          return (
            <label key={o.value}>
              <input type="radio" name="email-provider" value={o.value} checked={provider === o.value} onChange={() => setProvider(o.value)} />
              <span>
                {o.label}
                {o.value !== 'auto' && (
                  <span className={`badge ${configured[o.value] ? 'ok' : 'err'}`} style={{ marginLeft: 8 }}>
                    {configured[o.value] ? 'configured' : 'not configured'}
                  </span>
                )}
                {o.value === 'auto' && (
                  <span className="badge pending" style={{ marginLeft: 8 }}>
                    → {eff === 'resend' ? 'Resend' : 'SMTP'}
                  </span>
                )}
                <div className="muted" style={{ fontSize: 12, fontWeight: 400 }}>
                  {o.hint}
                </div>
              </span>
            </label>
          );
        })}
      </div>
      {dirty && !configured[chosenEffective] && (
        <div className="cts-note warn">
          {chosenEffective === 'resend' ? 'Resend' : 'SMTP'} is not configured in .env. Emails will fail until it is.
        </div>
      )}
      <div className="cts-inline" style={{ marginTop: 6 }}>
        <button type="button" onClick={save} disabled={!!busy || !dirty}>
          {busy === 'save' ? 'Saving…' : 'Save provider'}
        </button>
        {dirty && <span className="cts-dirty">Unsaved</span>}
        <Msg msg={msg} />
      </div>

      <div className="cts-section">
        <h3>Status</h3>
        <div className="cts-grid">
          <div>
            <div className="ct-label">SMTP</div>
            <div style={{ margin: '4px 0' }}>
              <Dot ok={configured.smtp} label={smtp.host ? `host ${smtp.host}` : 'configured'} />
            </div>
            <div className="muted" style={{ fontSize: 12 }}>
              {smtp.fromDisplay || smtp.from || 'SMTP_FROM not set'}
            </div>
            <div style={{ fontSize: 13, marginTop: 4 }}>
              Last check: <HealthLine h={smtp.health} tz={tz} />
            </div>
          </div>
          <div>
            <div className="ct-label">Resend</div>
            <div style={{ margin: '4px 0' }}>
              <Dot ok={configured.resend} label="API key + from address" title="RESEND_API_KEY and RESEND_FROM in .env" />
            </div>
            <div className="muted" style={{ fontSize: 12 }}>
              {resend.from || 'RESEND_FROM not set'}
            </div>
            <div style={{ fontSize: 13, marginTop: 4 }}>
              Last check: <HealthLine h={resend.health} tz={tz} />
            </div>
          </div>
        </div>
      </div>

      <div className="cts-section">
        <h3>Test</h3>
        <Help>Verifies the connection; with an address, also sends a short test email through that provider.</Help>
        <div className="cts-inline" style={{ marginTop: 8 }}>
          <input type="email" value={testTo} onChange={(e) => setTestTo(e.target.value)} placeholder="you@example.com (optional)" style={{ maxWidth: 300 }} aria-label="Send the test email to" />
          <button type="button" className="secondary" onClick={() => test('smtp')} disabled={!!busy || !configured.smtp} title={configured.smtp ? '' : 'SMTP is not configured'}>
            {busy === 'smtp' ? 'Testing…' : 'Test SMTP'}
          </button>
          <button type="button" className="secondary" onClick={() => test('resend')} disabled={!!busy || !configured.resend} title={configured.resend ? '' : 'Set RESEND_API_KEY and RESEND_FROM in .env'}>
            {busy === 'resend' ? 'Testing…' : 'Test Resend'}
          </button>
        </div>
        <Msg msg={testMsg} style={{ marginTop: 8 }} />
        {!configured.resend && (
          <Help style={{ marginTop: 8 }}>
            To enable Resend: create an API key at resend.com, verify your sending domain there, then add <span className="kbd">RESEND_API_KEY=re_…</span>{' '}
            and <span className="kbd">RESEND_FROM=&quot;Apex Surveillance &lt;info@yourdomain&gt;&quot;</span> to .env and restart the server.
          </Help>
        )}
      </div>
    </div>
  );
}
