import { useState } from 'react';
import { api } from '../../api';
import { SIGNING_MODE_LABEL, fmtMoney } from './bits.jsx';
import { agoText, copyText, errText, whenText } from './fmt.js';
import { StatusChip } from './bits.jsx';
import { ShieldIcon } from './LotContractCard.jsx';
import './ct-admin.css';

// Alarm Monitoring settings → Integrations: the Stripe connection and the
// DocuSign connection (plus the older billing switches card). Secrets live
// in .env only; GET /api/settings reports them as booleans and these cards
// never ask for them.

function Dot({ ok, label, title }) {
  return (
    <span style={{ marginRight: 12, whiteSpace: 'nowrap' }} title={title}>
      <span className={`badge ${ok ? 'ok' : 'err'}`}>{ok ? 'yes' : 'no'}</span>{' '}
      <span className="muted" style={{ fontSize: 12 }}>
        {label}
      </span>
    </span>
  );
}

function HealthLine({ h }) {
  if (!h || !h.checkedAt) return <span className="muted">not tested yet</span>;
  return (
    <>
      <span className={`badge ${h.ok ? 'ok' : 'err'}`}>{h.ok ? 'ok' : 'error'}</span>{' '}
      <span className="muted" style={{ fontSize: 12 }}>
        {h.message} · {whenText(h.checkedAt)}
      </span>
    </>
  );
}

function CopyField({ label, value }) {
  const [copied, setCopied] = useState(false);
  return (
    <div style={{ marginTop: 8 }}>
      <label>{label}</label>
      <div style={{ display: 'flex', gap: 8 }}>
        <input readOnly value={value || ''} onFocus={(e) => e.target.select()} className="ct-mono" />
        <button
          type="button"
          className="secondary small"
          onClick={async () => {
            setCopied(await copyText(value || ''));
            setTimeout(() => setCopied(false), 1500);
          }}
          disabled={!value}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
    </div>
  );
}

const STRIPE_EVENTS = [
  'checkout.session.completed',
  'checkout.session.expired',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'customer.subscription.paused',
  'customer.subscription.resumed',
  'invoice.finalized',
  'invoice.paid',
  'invoice.payment_failed',
  'invoice.payment_action_required',
  'invoice.voided',
  'invoice.marked_uncollectible',
  'charge.refunded',
  'refund.updated',
  'refund.failed',
];

export function MonitoringBillingCard({ alarm = {}, onSaved }) {
  const [form, setForm] = useState({
    paymentRemindersEnabled: alarm.paymentRemindersEnabled !== false,
    reminderDaysBefore: alarm.reminderDaysBefore ?? 3,
    autoSendInvoices: alarm.autoSendInvoices !== false,
    sendFailedPaymentEmails: alarm.sendFailedPaymentEmails !== false,
    contractsCcEmail: alarm.contractsCcEmail || '',
    defaultSigningMode: alarm.defaultSigningMode || 'remote',
  });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  async function save() {
    setBusy(true);
    setMsg('');
    try {
      await api.patch('/api/settings/alarm', { ...form, reminderDaysBefore: Number(form.reminderDaysBefore) });
      setMsg('Saved.');
      onSaved && onSaved();
    } catch (e) {
      setMsg(`Error: ${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  const check = (key, label, hint) => (
    <div style={{ marginBottom: 6 }}>
      <label className="ct-check" style={{ margin: 0 }}>
        <input type="checkbox" checked={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.checked })} /> {label}
      </label>
      {hint && (
        <div className="muted" style={{ fontSize: 12, marginLeft: 24 }}>
          {hint}
        </div>
      )}
    </div>
  );

  return (
    <div className="card" id="monitoring-billing">
      <div className="ct-head">
        <h2>
          <ShieldIcon /> Alarm monitoring billing
        </h2>
      </div>
      <p className="muted" style={{ marginTop: 0 }}>
        Emails the homeowner gets about their monitoring subscription. Each contract can also turn reminders and receipts off on its
        own; these switches apply to all of them. Welcome, password and cancellation emails always go out.
      </p>
      {check(
        'paymentRemindersEnabled',
        'Upcoming payment reminders',
        'The amount with the HST breakdown, the charge date and the card on file, sent before each monthly charge.'
      )}
      <div className="row" style={{ marginLeft: 24, marginBottom: 8, maxWidth: 420 }}>
        <div>
          <label>Days before the charge (1–14)</label>
          <input
            type="number"
            min={1}
            max={14}
            value={form.reminderDaysBefore}
            disabled={!form.paymentRemindersEnabled}
            onChange={(e) => setForm({ ...form, reminderDaysBefore: e.target.value })}
          />
        </div>
      </div>
      {check('autoSendInvoices', 'Email a receipt after each payment', 'Invoice number, period, subtotal, HST and total, with links to the Stripe invoice and PDF.')}
      {check('sendFailedPaymentEmails', 'Email the homeowner when a payment fails', 'Staff get an internal alert either way.')}

      <div className="row" style={{ marginTop: 8 }}>
        <div>
          <label>Default signing mode for new agreements</label>
          <select value={form.defaultSigningMode} onChange={(e) => setForm({ ...form, defaultSigningMode: e.target.value })}>
            {Object.entries(SIGNING_MODE_LABEL).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label>Internal copy (BCC on every contract email)</label>
          <input
            type="email"
            value={form.contractsCcEmail}
            placeholder="contracts@genius.example"
            onChange={(e) => setForm({ ...form, contractsCcEmail: e.target.value })}
          />
        </div>
      </div>

      <div style={{ marginTop: 12, display: 'flex', gap: 10, alignItems: 'center' }}>
        <button onClick={save} disabled={busy}>
          {busy ? 'Saving…' : 'Save monitoring settings'}
        </button>
        {msg && <span className={msg.startsWith('Error') ? 'error' : 'success'}>{msg}</span>}
      </div>

      <h3 style={{ marginBottom: 4 }}>Packages</h3>
      <div className="muted" style={{ fontSize: 12, marginBottom: 6 }}>
        Set in code and checked against Stripe before every checkout. 13% HST is added on top.
        {alarm.hstRegistrationNumber ? ` HST # ${alarm.hstRegistrationNumber}.` : ' HST registration number not set (HST_REGISTRATION_NUMBER).'}
        {alarm.termsVersion ? ` Agreement terms version ${alarm.termsVersion}.` : ''}
      </div>
      <table className="compact-table" style={{ maxWidth: 560 }}>
        <thead>
          <tr>
            <th>Package</th>
            <th>Monthly</th>
            <th>HST</th>
            <th>Charged</th>
          </tr>
        </thead>
        <tbody>
          {(alarm.packages || []).map((q) => (
            <tr key={q.package}>
              <td>
                <strong>{q.label}</strong>
                {q.desc && (
                  <div className="muted" style={{ fontSize: 11 }}>
                    {q.desc}
                  </div>
                )}
              </td>
              <td>{fmtMoney(q.unitCents)}</td>
              <td>{fmtMoney(q.taxCents)}</td>
              <td>
                <strong>{fmtMoney(q.totalCents)}</strong>/month
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// The Test connection answer (POST /api/settings/test/stripe) as lists of
// plain strings: problems fail the test (the catalog, and the webhook
// endpoint: none for our address, turned off, events missing); warnings do
// not (the endpoint list could not be read, APP_URL is not https, two
// endpoints for one address).
const textsOf = (list) => (Array.isArray(list) ? list.map((p) => (typeof p === 'string' ? p : p.message || JSON.stringify(p))) : []);

export function StripeCard({ stripe = {}, onSaved }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [copied, setCopied] = useState(false);
  const [copiedMissing, setCopiedMissing] = useState(false);
  // The server's list is the truth (routes/settings.js stripe.webhookEvents);
  // the local copy only covers an older server.
  const events = Array.isArray(stripe.webhookEvents) && stripe.webhookEvents.length ? stripe.webhookEvents.map(String) : STRIPE_EVENTS;
  const problems = textsOf(result && result.problems);
  const warnings = textsOf(result && result.warnings);
  const missing = result && result.webhook && Array.isArray(result.webhook.missing) ? result.webhook.missing.map(String) : [];

  async function test() {
    setBusy(true);
    setResult(null);
    try {
      setResult(await api.post('/api/settings/test/stripe', {}));
    } catch (e) {
      setResult({ ok: false, message: errText(e) });
    } finally {
      setBusy(false);
      onSaved && onSaved();
    }
  }

  return (
    <div className="card" id="stripe">
      <div className="ct-head">
        <h2>Payments (Stripe)</h2>
        <div style={{ flex: 1 }} />
        {!stripe.configured ? (
          <StatusChip tone="warn">Not set up</StatusChip>
        ) : stripe.mode === 'live' ? (
          <StatusChip tone="ok">Live</StatusChip>
        ) : (
          <span className="ct-test-mode">TEST MODE</span>
        )}
      </div>
      <div className="muted" style={{ marginBottom: 8, fontSize: 13 }}>
        {stripe.configured ? `The secret key is set in .env (${stripe.mode || 'unknown'} mode).` : 'Not set up yet. Add STRIPE_SECRET_KEY to .env and restart the server.'}
        {stripe.apiVersion ? ` API version ${stripe.apiVersion}.` : ''}
      </div>
      <div style={{ marginBottom: 10 }}>
        <Dot ok={stripe.configured} label="Secret key" />
        <Dot ok={stripe.webhookSecretSet} label="Webhook secret" />
        <Dot ok={stripe.taxRateSet} label="Tax rate" title="STRIPE_TAX_RATE_ID (npm run stripe:bootstrap creates it)" />
        <Dot ok={stripe.catalogOk} label="Prices match" title="The last check found a Stripe price for every plan at its usual amount" />
      </div>
      <div style={{ fontSize: 13 }}>
        Last check: <HealthLine h={stripe.health} />
      </div>
      <div aria-live="polite">
        {result && (
          <div className={result.ok ? 'success' : 'error'} style={{ marginTop: 6 }}>
            {result.ok ? result.message : problems.length ? 'Stripe is connected, but something needs fixing:' : result.message}
            {problems.length > 0 && (
              <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                {problems.map((p, i) => (
                  <li key={i}>{p}</li>
                ))}
              </ul>
            )}
          </div>
        )}
        {missing.length > 0 && (
          <div style={{ marginTop: 6 }}>
            <button
              type="button"
              className="secondary small"
              onClick={async () => {
                setCopiedMissing(await copyText(missing.join('\n')));
                setTimeout(() => setCopiedMissing(false), 1500);
              }}
            >
              {copiedMissing ? 'Copied' : `Copy the ${missing.length === 1 ? 'missing event' : `${missing.length} missing events`}`}
            </button>
            <span className="muted" style={{ fontSize: 12.5, marginLeft: 8 }}>
              Add {missing.length === 1 ? 'it' : 'them'} to the endpoint in Stripe, then test again.
            </span>
          </div>
        )}
        {warnings.length > 0 && (
          <div className="cts-note warn" style={{ marginTop: 8 }}>
            {warnings.length === 1 ? (
              warnings[0]
            ) : (
              <ul style={{ margin: 0, paddingLeft: 18 }}>
                {warnings.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
      <div style={{ marginTop: 10, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <button type="button" onClick={test} disabled={busy || !stripe.configured}>
          {busy ? 'Testing…' : 'Test connection'}
        </button>
        {!stripe.configured && (
          <span className="muted" style={{ fontSize: 12.5 }}>
            Available once the secret key is set.
          </span>
        )}
      </div>

      <h3 style={{ margin: '18px 0 4px' }}>Set up the webhook</h3>
      <div className="muted" style={{ fontSize: 13 }}>
        Stripe tells the app about payments and refunds through a webhook. Without it, payments show up late (the app checks Stripe itself every hour
        and every night), refund updates never arrive and no “confirm your payment” email goes out.
      </div>
      <ol className="cts-steps">
        <li>
          In the Stripe Dashboard, open <strong>Developers → Webhooks</strong> and choose <strong>Add destination</strong>.
        </li>
        <li>
          Choose <strong>Your account</strong> and the <strong>Snapshot</strong> payload style.
        </li>
        <li>
          Select these {events.length} events:
          <ul className="cts-event-list" aria-label="Webhook events">
            {events.map((ev) => (
              <li key={ev}>{ev}</li>
            ))}
          </ul>
          <button
            type="button"
            className="secondary small"
            style={{ marginTop: 6 }}
            onClick={async () => {
              setCopied(await copyText(events.join('\n')));
              setTimeout(() => setCopied(false), 1500);
            }}
          >
            {copied ? 'Copied' : 'Copy the event list'}
          </button>
        </li>
        <li>
          Use this endpoint URL:
          <CopyField label="Webhook endpoint URL" value={stripe.webhookUrl} />
        </li>
        <li>
          Copy the signing secret (it starts with whsec_) into <strong>STRIPE_WEBHOOK_SECRET</strong> in .env and restart the server.
        </li>
        <li>
          Press <strong>Test connection</strong> above. It checks that the endpoint is there and sends every event in this list.
        </li>
      </ol>
      <div className="cts-note" style={{ marginTop: 10 }}>
        <strong>Already set up before this update?</strong> Keep your endpoint. Open it in Stripe (Developers → Webhooks), add any event from this list it
        does not send yet, and press Test connection. The test names any event that is still missing.
      </div>
      <div className="muted" style={{ fontSize: 12.5, marginTop: 10 }}>
        Also in Stripe: turn off Stripe’s own receipt and upcoming-renewal emails (this app sends them), and set Smart Retries to end with “mark the
        subscription unpaid”. Stripe’s customer portal needs no setup: the app makes its own, with card updates and invoices only.
      </div>
    </div>
  );
}

export function DocuSignCard({ docusign = {}, poll: pollProp, onSaved }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);

  async function test() {
    setBusy(true);
    setResult(null);
    try {
      setResult(await api.post('/api/settings/test/docusign', {}));
    } catch (e) {
      setResult({ ok: false, message: errText(e), consentUrl: e.data && e.data.consentUrl });
    } finally {
      setBusy(false);
      onSaved && onSaved();
    }
  }

  const consentUrl = (result && result.consentUrl) || docusign.consentUrl;
  const needsConsent = Boolean(result && result.consentUrl);
  const poll = pollProp || docusign.poll || {};
  const lastRun = poll.lastRunAt || docusign.lastPollAt || null;
  const errorIsLatest = Boolean(poll.lastError) && (!poll.lastOkAt || (poll.lastErrorAt && new Date(poll.lastErrorAt) >= new Date(poll.lastOkAt)));

  return (
    <div className="card" id="docusign">
      <div className="ct-head">
        <h2>Agreements (DocuSign)</h2>
        <div style={{ flex: 1 }} />
        {!docusign.configured ? (
          <StatusChip tone="warn">Not set up</StatusChip>
        ) : (
          <StatusChip tone={docusign.env === 'prod' ? 'ok' : 'info'}>{docusign.env === 'prod' ? 'Production' : 'Demo account'}</StatusChip>
        )}
      </div>
      <div className="muted" style={{ marginBottom: 8, fontSize: 13 }}>
        {docusign.configured
          ? `The keys are set in .env.${docusign.accountId ? ` Account ${docusign.accountId}.` : ''}`
          : 'Not set up yet. Add DOCUSIGN_INTEGRATION_KEY, DOCUSIGN_USER_ID and the private key to .env and restart the server.'}
      </div>
      <div style={{ marginBottom: 10 }}>
        <Dot ok={docusign.integrationKeySet} label="Integration key" />
        <Dot ok={docusign.userIdSet} label="User id" />
        <Dot ok={docusign.privateKeySet} label="Private key" />
        <Dot ok={docusign.connectKeySet} label="Connect key" />
      </div>

      <div className="cts-note" style={{ margin: '4px 0 10px' }}>
        <div>
          <strong>Status checks:</strong> every 5 minutes (each agreement at most every 15 minutes — DocuSign’s limit).
        </div>
        <div style={{ marginTop: 4 }}>
          <strong>Instant updates (Connect):</strong>{' '}
          {docusign.connectEnabled ? <StatusChip tone="ok">On</StatusChip> : <StatusChip tone="neutral">Off</StatusChip>}{' '}
          <span className="muted">{docusign.connectEnabled ? 'DocuSign tells the app as soon as someone signs.' : 'Changes show up at the next check.'}</span>
        </div>
        <div style={{ marginTop: 4 }}>
          <strong>Last check:</strong>{' '}
          {lastRun ? (
            <>
              {whenText(lastRun)} ({agoText(lastRun)})
              {Number.isFinite(Number(poll.checked)) && poll.lastRunAt ? ` · ${Number(poll.checked)} checked, ${Number(poll.changed) || 0} changed` : ''}
            </>
          ) : (
            <span className="muted">Not run yet{docusign.configured ? '' : ' (DocuSign is not set up)'}</span>
          )}
        </div>
        {poll.lastError && (
          <div style={{ marginTop: 4 }} className={errorIsLatest ? 'error' : 'muted'}>
            <strong>{errorIsLatest ? 'Last error' : 'Earlier error'}:</strong> {poll.lastError}
            {poll.lastErrorAt ? ` (${whenText(poll.lastErrorAt)})` : ''}
          </div>
        )}
      </div>

      <div style={{ fontSize: 13 }}>
        Connection test: <HealthLine h={docusign.health} />
      </div>
      <div aria-live="polite">
        {result && (
          <div className={result.ok ? 'success' : 'error'} style={{ marginTop: 6 }}>
            {result.message}
            {result.ok && result.baseUri ? ` (${result.baseUri})` : ''}
          </div>
        )}
      </div>
      {(needsConsent || (docusign.configured && docusign.health && !docusign.health.ok)) && consentUrl && (
        <div className="card alert alert-warn" style={{ marginTop: 8, padding: '10px 14px' }}>
          <strong>Consent.</strong> DocuSign must be allowed once to act for the sending user. Open the link while signed in to DocuSign as that user, click
          Accept, then test the connection again.{' '}
          <a href={consentUrl} target="_blank" rel="noreferrer">
            Grant consent
          </a>
        </div>
      )}
      <div style={{ marginTop: 10, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <button type="button" onClick={test} disabled={busy || !docusign.configured}>
          {busy ? 'Testing…' : 'Test connection'}
        </button>
        {!docusign.configured && (
          <span className="muted" style={{ fontSize: 12.5 }}>
            Available once the keys are set.
          </span>
        )}
        {consentUrl && !needsConsent && (
          <a href={consentUrl} target="_blank" rel="noreferrer" className="btn-link">
            Grant consent
          </a>
        )}
      </div>

      <h3 style={{ margin: '18px 0 4px' }}>Turn on instant updates (Connect)</h3>
      <div className="muted" style={{ fontSize: 13 }}>Optional. The 5-minute checks keep working without it.</div>
      <ol className="cts-steps">
        <li>
          In DocuSign Admin, open <strong>Connect</strong>, turn on HMAC signatures and add a key.
        </li>
        <li>
          Put the key in <strong>DOCUSIGN_CONNECT_HMAC_KEYS</strong> in .env.
        </li>
        <li>Allow envelope-level Connect for the account.</li>
        <li>
          Make sure APP_URL in .env starts with https (DocuSign only calls secure addresses), then restart the server. Each agreement then carries this
          listener URL:
          <CopyField label="Connect listener URL" value={docusign.webhookUrl} />
        </li>
      </ol>
      {docusign.redirectUri && (
        <div className="muted" style={{ fontSize: 12.5, marginTop: 8 }}>
          Consent redirect URI for the DocuSign app: <span className="ct-mono">{docusign.redirectUri}</span>
        </div>
      )}
    </div>
  );
}
