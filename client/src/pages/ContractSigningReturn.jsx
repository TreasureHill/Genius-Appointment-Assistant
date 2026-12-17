import { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../auth.jsx';
import { useTimezone } from '../timezone.jsx';
import { ContractStatusChip, SignerChip, StatusChip } from '../components/contracts/bits.jsx';
import { Dialog, Icon, Notice } from '../components/contracts/detail/parts.jsx';
import { signingState } from '../components/contracts/detail/nextAction.js';
import { OFFICE_TZ, ROLE_LABEL, sentence, whenText } from '../components/contracts/fmt.js';
import { staffErr } from '../components/contracts/detail/errors.js';
import '../components/contracts/ct-admin.css';

// DocuSign brings a signer back here after signing on this device
// (?recipientId=…&event=signing_complete|cancel|decline|…): the clients of
// an in-person agreement, one after the other, then the company
// representative who countersigns (docs/clients-portal-design.md §7.4), or a
// staff member back from a remote agreement's countersignature. The event
// is display-only (anyone can type it into the address bar), so the real
// status comes from the server: POST /refresh up to 12 times in 60 s
// (§7.6), falling back to a plain read. Rendered outside the staff layout
// (App.jsx): a client may be holding the device, so leaving for the staff
// app goes through a "Staff only" confirmation.
//
// When every signature is in, a direct agreement asks whether the client
// was given a copy (POST /:id/copy-received). Signing links and codes are
// never shown or logged here; DocuSign's page opens top-level.

const EVENT_TEXT = {
  signing_complete: { tone: 'ok', title: 'Signed', text: 'Thank you. DocuSign has the signature.' },
  viewing_complete: { tone: 'ok', title: 'Viewed', text: 'The agreement was viewed.' },
  cancel: { tone: 'warn', title: 'Not signed yet', text: 'Signing was paused. It can continue from this page.' },
  decline: { tone: 'err', title: 'Declined', text: 'The client declined to sign, so this agreement can no longer be signed. Start again from the contract page if needed.' },
  session_timeout: { tone: 'warn', title: 'Session timed out', text: 'The signing session expired. Open it again with Sign now.' },
  ttl_expired: { tone: 'warn', title: 'Link expired', text: 'The signing link expired. Open it again with Sign now.' },
  exception: { tone: 'err', title: 'DocuSign error', text: 'DocuSign reported a problem. Try Sign now again in a moment.' },
  id_check_failed: { tone: 'err', title: 'ID check failed', text: 'DocuSign could not confirm who is signing.' },
};
const POLL_MS = 5_000;
const POLLS = 12;
const DONE = new Set(['signed', 'completed']);

function officeDay(d = new Date()) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: OFFICE_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

export default function ContractSigningReturn() {
  const { id } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const { timezone: tz } = useTimezone();
  const event = params.get('event') || '';
  const back = params.get('recipientId') || '';
  const [d, setD] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const [checking, setChecking] = useState(true);
  const [leave, setLeave] = useState(null); // the staff page to open after the confirmation
  const [copy, setCopy] = useState({ day: officeDay(), done: false, err: '' });
  const timer = useRef(null);

  useEffect(() => {
    let live = true;
    let n = 0;
    async function tick() {
      try {
        // In-person envelopes out for signature have a short refresh
        // throttle, so each poll asks DocuSign; a refused refresh (DocuSign
        // down) falls back to a plain read.
        const detail = await api.post(`/api/contracts/${id}/refresh`, {}).catch(() => api.get(`/api/contracts/${id}`));
        if (!live) return;
        setD(detail);
        const c = detail.contract;
        // Keep asking only while DocuSign has not caught up with what the
        // signer just did (a signature, or a decline).
        const behind = c.status === 'sent' && ((event === 'signing_complete' && !isConfirmed(c, back)) || event === 'decline');
        if (behind && ++n < POLLS) timer.current = setTimeout(tick, POLL_MS);
        else setChecking(false);
      } catch (e) {
        if (live) {
          setErr(staffErr(e));
          setChecking(false);
        }
      }
    }
    tick();
    return () => {
      live = false;
      clearTimeout(timer.current);
    };
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  async function open(kind, recipientId) {
    setBusy(kind === 'company' ? 'company' : recipientId);
    setErr('');
    try {
      const r = kind === 'company' ? await api.post(`/api/contracts/${id}/countersign`, {}) : await api.post(`/api/contracts/${id}/signing-view`, { recipientId });
      // DocuSign's page opens top-level, never in a frame.
      if (r && r.url) window.location.assign(r.url);
    } catch (e) {
      setErr(e.message === 'not_your_turn' ? 'DocuSign says it is not this person’s turn yet. Wait a moment and try again.' : staffErr(e));
    } finally {
      setBusy('');
    }
  }

  async function recordCopy() {
    setBusy('copy');
    setCopy((c) => ({ ...c, err: '' }));
    try {
      const out = await api.post(`/api/contracts/${id}/copy-received`, { receivedOn: copy.day });
      if (out && out.contract) setD(out);
      setCopy((c) => ({ ...c, done: true }));
    } catch (e) {
      setCopy((c) => ({ ...c, err: staffErr(e) }));
    } finally {
      setBusy('');
    }
  }

  const c = d && d.contract;
  const cs = (c && c.companySigner) || {};
  const companyBack = Boolean(back && cs.recipientId && String(cs.recipientId) === back);
  const inPerson = Boolean(c && c.signingMode === 'in_person');
  const delivery = (c && c.envelope && c.envelope.delivery) || '';
  const st = c ? signingState(c) : null;
  const justSigned = event === 'signing_complete' ? back : '';
  const shownStatus = (p) => (String(p.recipientId) === justSigned && !DONE.has(p.signStatus) ? 'signed' : p.signStatus);
  const waiting = c
    ? (c.purchasers || []).filter((p) => p.signs !== false && p.clientUserId && String(p.recipientId) !== justSigned && !DONE.has(p.signStatus) && p.signStatus !== 'declined')
    : [];
  const companyNext = Boolean(c && c.status === 'sent' && st && st.companyTurn && !(companyBack && justSigned));
  const mine = Boolean(user && cs.userId && String(cs.userId) === String(user.id));
  const a = (d && d.actions) || {};
  const signedNow = c && ['awaiting_payment', 'active', 'past_due', 'unpaid'].includes(c.status);
  const askCopy = signedNow && a.copy_received && !(c.documents && c.documents.copyReceivedAt);

  let ev = EVENT_TEXT[event] || (event ? { tone: 'warn', title: 'Back from DocuSign', text: 'Check the status below.' } : null);
  if (ev && companyBack && event === 'signing_complete') ev = { tone: 'ok', title: 'Countersigned', text: 'Thank you. DocuSign has the company’s signature.' };

  const title = companyBack ? 'Countersignature' : inPerson ? 'Signing on this device' : 'Back from DocuSign';

  return (
    <div className="cd-return">
      <h1 className="cd-return-title">{title}</h1>
      <div aria-live="polite">
        {ev && (
          <Notice tone={ev.tone}>
            <strong>{sentence(ev.title)}</strong> {sentence(ev.text)}
          </Notice>
        )}
        {err && <Notice tone="err">{sentence(err)}</Notice>}
      </div>

      {!c ? (
        !err && (
          <p className="muted" role="status">
            Checking with DocuSign…
          </p>
        )
      ) : (
        <section className="card cd-return-card" aria-labelledby="cd-return-number">
          <div className="cd-return-head">
            <h2 id="cd-return-number">{c.number}</h2>
            <ContractStatusChip status={c.status} />
            {checking && c.status === 'sent' && (
              <span className="cd-return-checking" role="status">
                Checking with DocuSign…
              </span>
            )}
          </div>
          <ol className="cd-signers">
            {(c.purchasers || []).map((p, i) => (
              <li key={`${p.role}-${i}`} className="cd-signer">
                <span className="cd-signer-num" aria-hidden="true">
                  {i + 1}
                </span>
                <div style={{ minWidth: 0 }}>
                  <div className="cd-signer-name">
                    {p.name || 'No name'} <span className="cd-signer-role">· {ROLE_LABEL[p.role] || p.role}</span>
                  </div>
                  {p.signedAt && <div className="cd-signer-meta">Signed {whenText(p.signedAt, tz)}</div>}
                </div>
                <div className="cd-signer-side">
                  {p.signs !== false ? <SignerChip status={shownStatus(p)} inPerson={inPerson} delivery={delivery} /> : <StatusChip tone="muted">Does not sign</StatusChip>}
                </div>
              </li>
            ))}
            {cs.name && (
              <li className="cd-signer">
                <span className="cd-signer-num is-company" aria-hidden="true">
                  <Icon name="shield" size={13} />
                </span>
                <div style={{ minWidth: 0 }}>
                  <div className="cd-signer-name">
                    {cs.name} <span className="cd-signer-role">· {cs.title || 'Company representative'}, countersigns</span>
                  </div>
                  {cs.signedAt && <div className="cd-signer-meta">Signed {whenText(cs.signedAt, tz)}</div>}
                </div>
                <div className="cd-signer-side">
                  {DONE.has(cs.signStatus) || (companyBack && justSigned) ? (
                    <SignerChip status="signed" />
                  ) : st && st.companyTurn && c.status === 'sent' ? (
                    <StatusChip tone="warn">Needs to countersign</StatusChip>
                  ) : (
                    <StatusChip tone="neutral">Signs last</StatusChip>
                  )}
                </div>
              </li>
            )}
          </ol>

          {c.status === 'sent' && waiting.length > 0 && (
            <div className="cd-return-next">
              <p>
                {inPerson ? (
                  <>
                    Hand the device to <strong>{waiting[0].name}</strong>, then:
                  </>
                ) : (
                  <>Waiting for {waiting.map((p) => p.name).join(' and ')} to sign.</>
                )}
              </p>
              {inPerson && (
                <div className="cd-return-actions">
                  {waiting.map((p, i) => (
                    <button key={p.recipientId} type="button" className={i === 0 ? '' : 'secondary'} onClick={() => open('client', p.recipientId)} disabled={Boolean(busy)}>
                      {busy === p.recipientId ? 'Opening…' : `Sign now: ${p.name}`}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {companyNext && waiting.length === 0 && (
            <div className="cd-return-next">
              <p>
                {inPerson ? 'Every client has signed. Take the device back and sign for the company.' : 'Every client has signed. The company countersigns now.'}
              </p>
              <div className="cd-return-actions">
                <button type="button" onClick={() => open('company')} disabled={Boolean(busy) || !mine} aria-describedby={mine ? undefined : 'cd-return-why'}>
                  {busy === 'company' ? 'Opening…' : `Countersign as ${cs.name || 'the company'}`}
                </button>
                {!mine && (
                  <span className="cd-return-why" id="cd-return-why">
                    Only {cs.name || 'the company representative'} can countersign. Ask them to sign in on this device.
                  </span>
                )}
              </div>
            </div>
          )}

          {c.status === 'sent' && waiting.length === 0 && !companyNext && (
            <p className="muted cd-return-next" role="status">
              {event === 'decline'
                ? checking
                  ? 'Waiting for DocuSign to confirm that the client declined…'
                  : 'DocuSign has not confirmed the decline yet. The contract page shows it as soon as it does.'
                : checking
                  ? 'Waiting for DocuSign to confirm the last signature…'
                  : 'DocuSign has not confirmed the last signature yet. The contract page shows it as soon as it does.'}
            </p>
          )}

          {signedNow && (
            <div className="cd-return-next">
              <p>All signatures are in. The client gets an email to set their portal password and set up payment.</p>
              {askCopy && !copy.done && (
                <div className="cd-return-copy">
                  <div>
                    <label htmlFor="cd-return-copy-day">Copy of the signed agreement given to the client on</label>
                    <input id="cd-return-copy-day" type="date" value={copy.day} max={officeDay()} onChange={(e) => setCopy((x) => ({ ...x, day: e.target.value, err: '' }))} />
                  </div>
                  <button type="button" onClick={recordCopy} disabled={Boolean(busy) || !copy.day}>
                    {busy === 'copy' ? 'Saving…' : 'Copy given'}
                  </button>
                  <span className="cd-hint">If not, record it later on the contract page.</span>
                </div>
              )}
              {copy.err && <Notice tone="err">{sentence(copy.err)}</Notice>}
              {copy.done && <Notice tone="ok">Recorded that the client has a copy.</Notice>}
            </div>
          )}
        </section>
      )}

      <p className="cd-return-staff">
        Staff:{' '}
        <button type="button" className="cd-send-preview" onClick={() => setLeave(`/contracts/${id}`)}>
          open the contract
        </button>
        {c && c.lot && c.lot._id ? (
          <>
            {' · '}
            <button type="button" className="cd-send-preview" onClick={() => setLeave(`/lots/${c.lot._id}`)}>
              back to the lot
            </button>
          </>
        ) : null}
      </p>

      {leave && (
        <Dialog title="Staff only" titleId="cd-return-leave" onClose={() => setLeave(null)}>
          <div className="cd-dialog-body">
            <p className="cd-dialog-intro">Take the device back from the client before you continue. The next page is for staff.</p>
          </div>
          <div className="cd-dialog-foot">
            <button type="button" className="secondary" onClick={() => setLeave(null)}>
              Stay here
            </button>
            <button type="button" onClick={() => navigate(leave)}>
              Continue
            </button>
          </div>
        </Dialog>
      )}
    </div>
  );
}

// The returning recipient's signature is on the server already.
function isConfirmed(c, recipientId) {
  if (!recipientId) return true;
  const cs = c.companySigner || {};
  if (cs.recipientId && String(cs.recipientId) === recipientId) return DONE.has(cs.signStatus);
  const p = (c.purchasers || []).find((x) => String(x.recipientId) === recipientId);
  return p ? DONE.has(p.signStatus) || p.signStatus === 'declined' : true;
}
