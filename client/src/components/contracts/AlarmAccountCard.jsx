import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api';
import { useAuth } from '../../auth.jsx';
import { emailProblemText } from './emailProblem.js';
import { LIMITS as SETUP_LIMITS, MAX_CONTACTS, validateContacts } from '../../lib/setupRules.js';
import { CONTRACT_STATUS_META, StatusChip } from './bits.jsx';
import { copyText, fmtBytes, fmtDay, openAfter, plural, sentence, sentences, toDateInput, todayInput, whenText } from './fmt.js';
import { staffErr } from './detail/errors.js';
import './ct-admin.css';
import './ct-account.css';
import './detail/cd.css';

// "Alarm account" card on the contract page (design §5 Contract detail, API
// §4.7): the monitoring account number, installation, the installed system,
// the PIN holders, the emergency call list, the panel codes (generate /
// reveal / regenerate — every reveal is audited by the server), the generated
// homeowner documents (code sheet, welcome packet) and the magic pay link.
//
// Props:
//   detail      — the GET /api/contracts/:id payload (contract, actions,
//                 generatedDocuments, modules, globals)
//   tz          — schedule timezone for timestamps
//   onUpdated(detail) — every mutating endpoint answers with a fresh detail
//                 payload; the page replaces its state with it
//   sections    — which parts to show (default: all): 'account' (header,
//                 account number), 'install', 'system', 'users' (PIN
//                 holders), 'callList', 'codes', 'docs', 'paylink'. The
//                 contract page shows the account, installation and system
//                 under Monitoring setup (plus the call list before signing,
//                 when the setup screens cannot be used yet), the documents
//                 under Documents and the pay link under Billing.
//
// The call list follows the setup rules (lib/setupRules.js: a phone with 10
// to 15 digits, relationship up to 40 characters, an optional email, "has a
// key"); the server's field errors (callList.<i>.<field>) land on the field.
// The code sheet is made on demand (GET /:id/setup/code-sheet.pdf) and never
// stored; an older stored copy can still be downloaded while it matches the
// current codes. The pay link is only offered while the first payment is
// outstanding (awaiting payment).
//
// The four editable sections (installation, system, PIN holders, call list)
// each keep their own draft and save on their own (PATCH /:id/alarm with only
// that section's fields). When another action reloads the contract, only the
// sections that are NOT being edited are refreshed from the server. A section
// that was just saved is no longer "being edited": its draft is reset from
// the server's answer, which may hold more than was sent (the installer name
// filled from the Settings default when the status becomes Installed), so it
// reads clean, shows the server's values and a second Save has nothing to
// send.
//
// detail.actions carries the server's guards for the alarm actions
// (assign_account, generate_codes, send_welcome_packet, payment_link): false
// means the route answers 409, so the button is disabled and says why.
// detail.codesStale (PIN holders edited after the draw) and
// detail.codeSheetStale (the stored sheet predates the codes) drive the
// warnings; a stale stored sheet cannot be downloaded (the server refuses
// it) and must be regenerated.
//
// Pay links: POST /:id/send-pay-link emails each signer their magic link
// (logs them in without a password). The answer lists the password-protected
// payment pages unless { reveal: true } was sent from the separate, confirmed
// "Send & show magic links" action, which the server records in the history.

const MAX_USERS = 6;
const MAX_CALL_LIST = MAX_CONTACTS;
const ALL_SECTIONS = ['account', 'install', 'system', 'users', 'callList', 'codes', 'docs', 'paylink'];
const SIGNED_LIVE = ['awaiting_payment', 'active', 'past_due', 'unpaid'];
const EMPTY_CALL = { name: '', relationship: '', phone: '', email: '', hasKeys: false };
const REVEAL_SECONDS = 60;
const SYSTEM_FIELDS = [
  ['panelModel', 'Panel model', 'e.g. Qolsys IQ Panel 4'],
  ['keypads', 'Keypads', 'e.g. 1 IQ Remote'],
  ['sensors', 'Sensors', 'e.g. 3 door contacts, 1 motion, 1 glass break'],
  ['connection', 'Connection', 'e.g. Wi-Fi and cellular'],
  ['appName', 'Mobile app', 'e.g. Alarm.com app'],
];
const SECTION_KEYS = {
  install: ['installationStatus', 'installedOn', 'installedBy', 'installNotes'],
  system: ['system'],
  users: ['users'],
  callList: ['callList'],
};

export const INSTALL_META = {
  pending: { label: 'Not installed', badge: 'pending', tone: 'neutral' },
  scheduled: { label: 'Install scheduled', badge: 'contacted', tone: 'info' },
  installed: { label: 'Installed', badge: 'ok', tone: 'ok' },
};
// A custom client keeps its own system: we connect it to the monitoring
// centre and test it (R4-09). Same stored statuses, other words.
export const CONNECT_META = {
  pending: { label: 'Not connected', badge: 'pending', tone: 'neutral' },
  scheduled: { label: 'Test scheduled', badge: 'contacted', tone: 'info' },
  installed: { label: 'Connected', badge: 'ok', tone: 'ok' },
};

export function InstallBadge({ status, custom = false }) {
  const meta = custom ? CONNECT_META : INSTALL_META;
  const m = meta[status] || meta.pending;
  return <StatusChip tone={m.tone}>{m.label}</StatusChip>;
}

// ---------------------------------------------------------------------------
// Small pieces
// ---------------------------------------------------------------------------

const ICONS = {
  hash: <path d="M4 9h16M4 15h16M10 3L8 21M16 3l-2 18" />,
  tool: <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />,
  cpu: (
    <>
      <rect x="5" y="5" width="14" height="14" rx="2" />
      <rect x="9" y="9" width="6" height="6" />
      <path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3" />
    </>
  ),
  users: (
    <>
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
    </>
  ),
  phone: (
    <path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8.1 9.8a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.8 2z" />
  ),
  key: (
    <>
      <circle cx="7.5" cy="15.5" r="4.5" />
      <path d="M10.7 12.3L21 2M16 7l3 3M13 10l3 3" />
    </>
  ),
  file: (
    <>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5" />
    </>
  ),
  packet: (
    <>
      <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
      <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
    </>
  ),
  link: (
    <>
      <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" />
      <path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" />
    </>
  ),
  eye: (
    <>
      <path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  refresh: (
    <>
      <path d="M21 12a9 9 0 1 1-2.6-6.4" />
      <path d="M21 3v6h-6" />
    </>
  ),
  copy: (
    <>
      <rect x="9" y="9" width="12" height="12" rx="2" />
      <path d="M5 15V5a2 2 0 0 1 2-2h10" />
    </>
  ),
  up: <path d="M12 19V5M5 12l7-7 7 7" />,
  down: <path d="M12 5v14M19 12l-7 7-7-7" />,
  x: <path d="M18 6L6 18M6 6l12 12" />,
  plus: <path d="M12 5v14M5 12h14" />,
  download: (
    <>
      <path d="M12 3v12" />
      <path d="M7 10l5 5 5-5" />
      <path d="M4 21h16" />
    </>
  ),
  external: (
    <>
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
      <path d="M15 3h6v6M10 14L21 3" />
    </>
  ),
  check: <path d="M20 6L9 17l-5-5" />,
  send: (
    <>
      <path d="M22 2L11 13" />
      <path d="M22 2l-7 20-4-9-9-4z" />
    </>
  ),
};

function Icon({ name, size = 16 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {ICONS[name] || null}
    </svg>
  );
}

// Copy a value; "Copied" for a moment, "Select & copy" when the browser refuses.
function CopyButton({ text, label = 'Copy', className = 'secondary' }) {
  const [state, setState] = useState('');
  useEffect(() => {
    if (!state) return undefined;
    const t = setTimeout(() => setState(''), 1600);
    return () => clearTimeout(t);
  }, [state]);
  return (
    <button
      type="button"
      className={`${className} small ct-acct-ib`}
      disabled={!text}
      onClick={async () => setState((await copyText(text)) ? 'ok' : 'fail')}
      aria-label={state === 'ok' ? `${label}: copied` : label}
    >
      <Icon name={state === 'ok' ? 'check' : 'copy'} size={13} /> {state === 'ok' ? 'Copied' : state === 'fail' ? 'Select & copy' : label}
    </button>
  );
}

// A short success / error sentence next to the control that produced it.
function Note({ text }) {
  if (!text) return null;
  const isError = text.startsWith('Error');
  return (
    <div className={isError ? 'error' : 'success'} role={isError ? 'alert' : 'status'} style={{ margin: '0 0 8px' }}>
      {text}
    </div>
  );
}

function Section({ icon, title, sub, dirty, busy, message, onSave, onDiscard, children }) {
  return (
    <div className="ct-acct-sec">
      <div className="ct-acct-sec-head">
        <h3>
          <Icon name={icon} /> {title}
        </h3>
        {sub && <span className="ct-acct-sub">{sub}</span>}
        {dirty && <span className="ct-acct-dirty">unsaved</span>}
        <div style={{ flex: 1 }} />
        {onSave && (
          <>
            {dirty && (
              <button type="button" className="secondary small" onClick={onDiscard} disabled={busy}>
                Discard
              </button>
            )}
            <button type="button" className="small" onClick={onSave} disabled={busy || !dirty}>
              {busy ? 'Saving…' : 'Save'}
            </button>
          </>
        )}
      </div>
      <Note text={message} />
      {children}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const pick = (obj, keys) => Object.fromEntries(keys.map((k) => [k, obj[k]]));
const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
const homeownerNames = (c) =>
  (c.purchasers || [])
    .map((p) => p.name)
    .filter(Boolean)
    .join(' & ');

function formFrom(alarm = {}) {
  const sys = alarm.system || {};
  return {
    installationStatus: INSTALL_META[alarm.installationStatus] ? alarm.installationStatus : 'pending',
    installedOn: toDateInput(alarm.installedOn),
    installedBy: alarm.installedBy || '',
    installNotes: alarm.installNotes || '',
    system: {
      panelModel: sys.panelModel || '',
      keypads: sys.keypads || '',
      sensors: sys.sensors || '',
      connection: sys.connection || '',
      appName: sys.appName || '',
      notes: sys.notes || '',
    },
    users: (alarm.users || []).map((u) => ({
      name: u.name || '',
      type: u.type === 'main' ? 'main' : 'user',
      purchaserIndex: Number.isInteger(u.purchaserIndex) ? u.purchaserIndex : null,
    })),
    callList: (alarm.callList || []).map((e) => ({ name: e.name || '', relationship: e.relationship || '', phone: e.phone || '', email: e.email || '', hasKeys: e.hasKeys === true })),
  };
}

// The PATCH body for one section (mirrors routes/contracts.js cleanAlarmInput).
// Installation sends only the fields that changed: the server treats absent
// keys as untouched and records each present one in the history.
function bodyFor(section, form, base) {
  if (section === 'install') {
    const out = {};
    if (form.installationStatus !== base.installationStatus) out.installationStatus = form.installationStatus;
    if (form.installedOn !== base.installedOn) out.installedOn = form.installedOn || '';
    if (form.installedBy.trim() !== base.installedBy.trim()) out.installedBy = form.installedBy.trim();
    if (form.installNotes.trim() !== base.installNotes.trim()) out.installNotes = form.installNotes.trim();
    return out;
  }
  if (section === 'system') return { system: Object.fromEntries(Object.entries(form.system).map(([k, v]) => [k, String(v).trim()])) };
  if (section === 'users') return { users: form.users.map((u) => ({ name: u.name.trim(), type: u.type, purchaserIndex: u.purchaserIndex })) };
  return {
    callList: form.callList.map((e) => ({
      name: e.name.trim(),
      relationship: e.relationship.trim(),
      phone: e.phone.trim(),
      email: e.email.trim().toLowerCase(),
      hasKeys: Boolean(e.hasKeys),
    })),
  };
}

// Client-side version of the server's rules, so the message is instant.
function problemFor(section, form) {
  if (section === 'users') {
    if (form.users.length > MAX_USERS) return `At most ${MAX_USERS} PIN holders.`;
    if (form.users.some((u) => !u.name.trim())) return 'Every PIN holder needs a name.';
    if (form.users.length && form.users.filter((u) => u.type === 'main').length !== 1) return 'Choose exactly one main user.';
  }
  return '';
}

// The call list checked with the setup rules: {'<i>.<field>' | 'list': message}.
function callListErrors(rows) {
  const r = validateContacts(rows, { min: 0 });
  const out = {};
  for (const [key, message] of Object.entries(r.errors)) {
    const m = /^contacts\.(\d+)\.(\w+)$/.exec(key);
    out[m ? `${m[1]}.${m[2]}` : 'list'] = message;
  }
  if (rows.length > MAX_CALL_LIST) out.list = `At most ${MAX_CALL_LIST} people on the call list.`;
  return out;
}

// A clearer sentence when the server is an older build without the v2 routes
// (plain 404 with no JSON body, 501, 503 not_available).
function hint(e) {
  const base = staffErr(e);
  const status = Number(e && e.status);
  const code = String((e && e.data && e.data.error) || (e && e.message) || '');
  const missing = status === 501 || status === 503 || (status === 404 && !(e && e.data)) || ['not_available', 'not_implemented'].includes(code);
  return missing ? `${base} This needs the monitoring v2 server build; deploy the latest server and try again.` : base;
}

async function httpError(res) {
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* not json */
  }
  const err = new Error((data && (data.error || data.message)) || res.statusText || 'request_failed');
  err.status = res.status;
  err.data = data;
  return err;
}

// Download a stored contract document (cookie auth) and keep the server's JSON
// body on the error (status + data), so errText shows its sentence ("The
// stored code sheet predates the current panel codes…") instead of the bare
// code. Also used by the contract page's Documents table.
export async function downloadDocument(url, fallbackName) {
  const res = await api.raw(url);
  if (!res.ok) throw await httpError(res);
  const disposition = res.headers.get('content-disposition') || '';
  const m = /filename="?([^";]+)"?/i.exec(disposition);
  const href = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = href;
  a.download = (m && m[1]) || fallbackName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

// ---------------------------------------------------------------------------
// Codes modal (generate shows the values once; reveal is audited each time)
// ---------------------------------------------------------------------------

// The names the client sees in the portal setup (R4-09): the disarm phrase
// (the passcode) and the duress word. pinsRequired false (a monitoring-only
// custom client whose panel we do not program): no keypad PIN rows, unless
// PINs were stored anyway.
export function CodesModal({ title, intro, codes, holders, version, account, number, homeowner, error, onClose, onHidden, onShowAgain, showAgainBusy, onOpenSheet, sheetBusy, pinsRequired = true }) {
  const [left, setLeft] = useState(REVEAL_SECONDS);
  // A duress PIN seen once keeps its row while the values are hidden.
  const [hadDuressPin, setHadDuressPin] = useState(false);
  const boxRef = useRef(null);
  const visible = Boolean(codes) && left > 0;
  // Latest callbacks for the effects below, so a parent re-render (a busy
  // flip) never re-runs them and steals the focus from the button just used.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const hiddenRef = useRef(onHidden);
  hiddenRef.current = onHidden;

  // A new set of codes (Show again / regenerate) restarts the countdown.
  useEffect(() => {
    setLeft(REVEAL_SECONDS);
    if (codes && codes.duressPin) setHadDuressPin(true);
  }, [codes]);
  useEffect(() => {
    if (!visible) return undefined;
    const t = setInterval(() => setLeft((l) => Math.max(0, l - 1)), 1000);
    return () => clearInterval(t);
  }, [visible]);
  // At zero the values leave memory too (the parent drops them; "Show again"
  // fetches a fresh, audited copy). Only the holders' names stay.
  useEffect(() => {
    if (left === 0 && codes && hiddenRef.current) hiddenRef.current();
  }, [left, codes]);
  useEffect(() => {
    if (boxRef.current) boxRef.current.focus();
  }, []);
  useEffect(() => {
    function onKey(e) {
      if (e.key === 'Escape') closeRef.current();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const show = (v) => (visible ? v || '—' : '••••');
  const pins = (codes && codes.pins) || holders || [];
  const duressRow = pinsRequired || hadDuressPin || Boolean(codes && codes.duressPin);
  const pinTable = pins.length > 0 || duressRow;
  const allText = codes
    ? [
        `${account || number}${homeowner ? ` — ${homeowner}` : ''}`,
        `Disarm phrase: ${codes.passcode || ''}`,
        `Duress word: ${codes.duressPhrase || ''}`,
        ...(duressRow ? [`Duress PIN: ${codes.duressPin || ''}`] : []),
        ...pins.map((p, i) => `${p.name || `User ${i + 1}`} (${p.type === 'main' ? 'main' : 'user'}): ${p.pin || ''}`),
      ].join('\n')
    : '';

  return (
    <div className="modal-overlay ct-acct-modal" onClick={onClose}>
      <div className="card" role="dialog" aria-modal="true" aria-labelledby="ct-acct-codes-title" tabIndex={-1} ref={boxRef} onClick={(e) => e.stopPropagation()}>
        <div className="ct-head">
          <h2 id="ct-acct-codes-title">
            <Icon name="key" size={18} /> {title}
          </h2>
          <div style={{ flex: 1 }} />
          <button type="button" className="secondary small" onClick={onClose}>
            Close
          </button>
        </div>
        <div className="muted" style={{ fontSize: 13 }}>
          {[account, number, homeowner].filter(Boolean).join(' · ')}
          {version ? ` · codes v${version}` : ''}
        </div>
        {intro && (
          <div className="ct-strip warn" style={{ marginTop: 10 }}>
            {intro}
          </div>
        )}

        <div className="ct-acct-codes">
          <div className="ct-acct-code">
            <div className="ct-label">Disarm phrase</div>
            <div className="ct-acct-code-row">
              <div className={`ct-acct-code-value${visible ? '' : ' is-hidden'}`}>{show(codes && codes.passcode)}</div>
              {visible && <CopyButton text={codes.passcode} />}
            </div>
            <div className="muted" style={{ fontSize: 11.5 }}>
              Proves it is really the client, so the operator can cancel a false alarm.
            </div>
          </div>
          <div className="ct-acct-code is-duress">
            <div className="ct-label">Duress word</div>
            <div className="ct-acct-code-row">
              <div className={`ct-acct-code-value${visible ? '' : ' is-hidden'}`}>{show(codes && codes.duressPhrase)}</div>
              {visible && <CopyButton text={codes.duressPhrase} />}
            </div>
            <div className="muted" style={{ fontSize: 11.5 }}>
              Said instead of the disarm phrase if someone is forcing the client. The operator sounds normal and sends help.
            </div>
          </div>
        </div>

        {!pinTable && <div className="muted" style={{ fontSize: 12.5, margin: '10px 0' }}>No keypad PINs: we monitor this system but do not program its keypad.</div>}
        {pinTable && (
        <table className="compact-table ct-acct-pins">
          <thead>
            <tr>
              <th>User</th>
              <th>Type</th>
              <th className="num">PIN</th>
              <th aria-label="Copy" />
            </tr>
          </thead>
          <tbody>
            {pins.map((p, i) => (
              <tr key={`${p.name || ''}-${i}`}>
                <td>{p.name || `User ${i + 1}`}</td>
                <td>
                  <StatusChip tone={p.type === 'main' ? 'info' : 'neutral'}>{p.type === 'main' ? 'Main' : 'User'}</StatusChip>
                </td>
                <td className={`num ct-acct-pin${visible ? '' : ' is-hidden'}`}>{show(p.pin)}</td>
                <td className="num">{visible && <CopyButton text={p.pin} />}</td>
              </tr>
            ))}
            {duressRow && (
              <tr>
                <td>Duress PIN</td>
                <td>
                  <StatusChip tone="err">Duress</StatusChip>
                </td>
                <td className={`num ct-acct-pin${visible ? '' : ' is-hidden'}`}>{show(codes && codes.duressPin)}</td>
                <td className="num">{visible && <CopyButton text={codes.duressPin} />}</td>
              </tr>
            )}
          </tbody>
        </table>
        )}

        <div className={`ct-acct-countdown${visible && left <= 10 ? ' is-low' : ''}`} aria-hidden="true">
          <span style={{ width: `${visible ? (100 * left) / REVEAL_SECONDS : 0}%` }} />
        </div>
        <div className="ct-actions" style={{ marginTop: 8 }}>
          <div className="muted" style={{ fontSize: 12, flex: 1, minWidth: 180 }}>
            {/* The ticking number is decoration for assistive tech; only shown → hidden is announced. */}
            {visible && <span aria-hidden="true">Hidden again in {left} s. </span>}
            <span role="status">{visible ? 'Every reveal is recorded in the contract history.' : 'Hidden. Showing the codes again is recorded in the history.'}</span>
          </div>
          {onOpenSheet && (
            <button type="button" className="secondary small ct-acct-ib" onClick={onOpenSheet} disabled={sheetBusy}>
              <Icon name="external" size={13} /> {sheetBusy ? 'Opening…' : 'Open code sheet (PDF)'}
            </button>
          )}
          {visible ? (
            <CopyButton text={allText} label="Copy all" />
          ) : (
            <button type="button" className="secondary small ct-acct-ib" onClick={onShowAgain} disabled={showAgainBusy}>
              <Icon name="eye" size={13} /> {showAgainBusy ? 'Decrypting…' : 'Show again'}
            </button>
          )}
        </div>
        {error && (
          <div className="error" role="alert" style={{ marginBottom: 0 }}>
            {error}
          </div>
        )}
      </div>
    </div>
  );
}

// The account number, or why there is none, in the same words as the page
// header: a replaced agreement's number moved to the new agreement, an ended
// one has none, anything else has none yet.
const ENDED_STATUSES = new Set(['declined', 'voided', 'canceled']);

function AccountNumber({ detail }) {
  const c = detail.contract;
  const alarm = c.alarm || {};
  if (alarm.accountNumber) return <div className="ct-acct-number">{alarm.accountNumber}</div>;
  const nextId = c.replacedBy ? String(c.replacedBy._id || c.replacedBy) : '';
  if (nextId && alarm.previousAccountNumber) {
    const next = (detail.history || []).find((h) => String(h._id) === nextId);
    return (
      <div className="ct-acct-number is-empty">
        <span className="cd-mono">{alarm.previousAccountNumber}</span> moved to{' '}
        <Link to={`/contracts/${nextId}`}>{next && next.number ? next.number : 'the new agreement'}</Link>
      </div>
    );
  }
  return <div className="ct-acct-number is-empty">{ENDED_STATUSES.has(c.status) ? 'No account number' : 'No account number yet'}</div>;
}

// ---------------------------------------------------------------------------
// The card
// ---------------------------------------------------------------------------

export default function AlarmAccountCard({ detail, tz, onUpdated, sections = ALL_SECTIONS }) {
  const show = new Set(sections);
  const uid = useId();
  const c = detail.contract;
  const id = c._id;
  const alarm = c.alarm || {};
  const a = detail.actions || {};
  const g = detail.globals || {};
  const modules = detail.modules || {};
  const gen = detail.generatedDocuments || {};
  const docs = alarm.documents || {};
  const payLink = c.payLink || {};
  const codesVersion = Number(alarm.codesVersion) || 0;
  const hasEmail = (c.purchasers || []).some((p) => p.email);
  const templatesMissing = modules.templates === false;
  const paylinkMissing = modules.paylink === false;
  const codesStale = detail.codesStale === true;
  const codeSheetStale = detail.codeSheetStale === true;
  // A custom client's own system is connected and tested, not installed,
  // and has keypad PINs only when we program its panel (R4-09).
  const custom = (detail.client && detail.client.type === 'custom') || c.clientType === 'custom';
  const pinsRequired = !custom || Boolean(g.programCustomPanels);
  const installMeta = custom ? CONNECT_META : INSTALL_META;

  // Server guards (§4.7): false → the route answers 409 invalid_state, so the
  // button is disabled and says why. Older servers omit them: the buttons
  // stay on and the server still decides.
  const can = (action) => a[action] !== false;
  const replaced = c.isCurrent === false;
  const statusLabel = ((CONTRACT_STATUS_META[c.status] || {}).label || String(c.status || 'draft').replace(/_/g, ' ')).toLowerCase();
  const whyNot = (action) =>
    can(action) ? '' : replaced ? 'This agreement has been replaced by a newer one' : `Not available for ${/^[aeiou]/.test(statusLabel) ? 'an' : 'a'} ${statusLabel} agreement`;
  const live = can('assign_account') && can('generate_codes');

  // Drafts for the editable sections (see the header comment).
  const alarmJson = JSON.stringify(alarm);
  const base = useMemo(() => formFrom(alarm), [alarmJson]); // eslint-disable-line react-hooks/exhaustive-deps
  const [form, setForm] = useState(base);
  const prevBase = useRef(base);
  useEffect(() => {
    const prev = prevBase.current;
    prevBase.current = base;
    if (prev === base) return;
    setForm((f) => {
      const next = { ...f };
      for (const keys of Object.values(SECTION_KEYS)) {
        if (same(pick(f, keys), pick(prev, keys))) for (const k of keys) next[k] = base[k];
      }
      return next;
    });
  }, [base]);
  const dirty = useMemo(
    () => Object.fromEntries(Object.entries(SECTION_KEYS).map(([s, keys]) => [s, !same(pick(form, keys), pick(base, keys))])),
    [form, base]
  );

  const [busy, setBusy] = useState('');
  // One message per place (card, each section, the codes dialog), rendered
  // next to the control that produced it.
  const [msgs, setMsgs] = useState({});
  const [modal, setModal] = useState(null); // { title, intro, codes, holders, version }
  const [confirmRegen, setConfirmRegen] = useState(false);
  const [confirmReveal, setConfirmReveal] = useState(false);
  const [sentLinks, setSentLinks] = useState(null); // { urls: [{ email, url }], revealed, sent, count } shown once
  // Call list field errors: {'<i>.<field>' | 'list': message} (setup rules, then the server's).
  const [callErrors, setCallErrors] = useState({});
  // A pay link email that did not go out, in words from the server's reason
  // code (R4-05). Email (Resend) is in Alarm Monitoring settings, a managers'
  // page, so other staff are told to ask one.
  const canManage = useAuth().can('monitoring', 'manager');
  // The line above the links: what was emailed, what was not and why.
  function linksText(sl) {
    if (!sl.urls.length) return 'No portal account could be linked. Does each client have an email address?';
    const missed = sl.sent > 0 && !sl.emailReason ? '' : `${emailProblemText(sl.emailReason, { canManage, what: sl.sent > 0 ? 'One of the emails' : 'The email' })} `;
    const emailed = sl.sent > 0 ? (missed ? `Emailed to ${plural(sl.sent, 'person', 'people')}. ` : sl.revealed ? 'Emailed. ' : 'Emailed: each person got their own link. ') : '';
    if (sl.revealed) return `${emailed}${missed}The personal links are shown here for phone support. This is recorded in the history.`;
    return `${emailed}${missed}${sl.sent > 0 ? 'Below are the payment pages without the personal part, safe to read out: the client signs in first.' : 'Below are the payment pages; the client signs in first.'}`;
  }

  const say = (place, text) => setMsgs((m) => (m[place] === text ? m : { ...m, [place]: text }));
  // An edit updates the draft; "Saved." goes away as soon as the section is
  // edited again (errors stay until the next save or discard). Done here, on
  // the edit itself, rather than by watching `dirty`: a reload that lands
  // between a save and the draft reset must not wipe the fresh "Saved.".
  const patch = (p) => {
    setForm((f) => ({ ...f, ...p }));
    const touched = Object.keys(SECTION_KEYS).filter((s) => SECTION_KEYS[s].some((k) => k in p));
    setMsgs((m) => {
      let next = m;
      for (const s of touched) {
        if (m[s] && !m[s].startsWith('Error')) next = { ...next, [s]: '' };
      }
      return next;
    });
  };
  const discard = (section) => {
    setForm((f) => ({ ...f, ...pick(base, SECTION_KEYS[section]) }));
    say(section, '');
    if (section === 'callList') setCallErrors({});
  };

  async function run(kind, fn, okMsg, place = 'card', onError = null) {
    setBusy(kind);
    say(place, '');
    try {
      const r = await fn();
      if (r && r.contract) onUpdated(r);
      const text = typeof okMsg === 'function' ? okMsg(r) : okMsg;
      if (text) say(place, text);
      return r || {};
    } catch (e) {
      const handled = onError ? onError(e) : '';
      say(place, `Error: ${handled || hint(e)}`);
      return null;
    } finally {
      setBusy('');
    }
  }
  const post = (path, body) => api.post(`/api/contracts/${id}/${path}`, body || {});
  // Endpoints that answer without a detail payload (reveal) → re-read the page.
  async function refreshDetail() {
    try {
      const d = await api.get(`/api/contracts/${id}`);
      if (d && d.contract) onUpdated(d);
    } catch {
      /* the next action reloads anyway */
    }
  }

  // --- sections ------------------------------------------------------------
  async function saveSection(section) {
    if (section === 'callList') {
      const errs = callListErrors(form.callList);
      setCallErrors(errs);
      if (Object.keys(errs).length) {
        say('callList', 'Error: Nothing was saved. Check the fields marked below.');
        const first = Object.keys(errs).find((k) => k !== 'list');
        const el = first && document.getElementById(`${uid}-call-${first.replace('.', '-')}`);
        if (el) el.focus();
        return null;
      }
    }
    const problem = problemFor(section, form);
    if (problem) return say(section, `Error: ${problem}`);
    // The server names the call list field it refused (callList.<i>.<field>).
    const onError =
      section === 'callList'
        ? (e) => {
            const data = (e && e.data) || {};
            const m = /^callList\.(\d+)\.(\w+)$/.exec(String(data.field || ''));
            if (!m) return '';
            setCallErrors({ [`${m[1]}.${m[2]}`]: sentence(String(data.message || '').replace(/^Call list entry \d+: /, '')) });
            return 'Nothing was saved. Check the field marked below.';
          }
        : null;
    const r = await run(`save-${section}`, () => api.patch(`/api/contracts/${id}/alarm`, bodyFor(section, form, base)), 'Saved.', section, onError);
    if (r && section === 'callList') setCallErrors({});
    // The answer is the truth for this section now (see the header comment):
    // reset its draft from it, whatever the base-refresh effect decides for
    // the sections still being edited. Server-filled fields (installedBy from
    // the install default) show up, the section reads clean and a second
    // Save has nothing to send.
    if (r && r.contract) setForm((f) => ({ ...f, ...pick(formFrom(r.contract.alarm || {}), SECTION_KEYS[section]) }));
    return r;
  }
  function setInstallStatus(status) {
    // Marking installed without a date = today (the server would stamp it too).
    patch({ installationStatus: status, installedOn: status === 'installed' && !form.installedOn ? todayInput() : form.installedOn });
  }
  function setUser(i, p) {
    patch({ users: form.users.map((u, j) => (j === i ? { ...u, ...p } : u)) });
  }
  function setMain(i) {
    patch({ users: form.users.map((u, j) => ({ ...u, type: j === i ? 'main' : 'user' })) });
  }
  function addUser() {
    if (form.users.length >= MAX_USERS) return;
    patch({ users: [...form.users, { name: '', type: form.users.length ? 'user' : 'main', purchaserIndex: null }] });
  }
  function removeUser(i) {
    const next = form.users.filter((_, j) => j !== i);
    if (next.length && !next.some((u) => u.type === 'main')) next[0] = { ...next[0], type: 'main' };
    patch({ users: next });
  }
  function usersFromPurchasers() {
    const list = (c.purchasers || [])
      .map((p, i) => ({ p, i }))
      .filter(({ p }) => p && p.name)
      .slice(0, MAX_USERS)
      .map(({ p, i }, n) => ({ name: p.name, type: n === 0 ? 'main' : 'user', purchaserIndex: i }));
    patch({ users: list });
  }
  function setCall(i, p) {
    patch({ callList: form.callList.map((e, j) => (j === i ? { ...e, ...p } : e)) });
    setCallErrors((errs) => {
      const keys = Object.keys(p).map((f) => `${i}.${f}`);
      if (!keys.some((k) => errs[k])) return errs;
      const next = { ...errs };
      for (const k of keys) delete next[k];
      return next;
    });
  }
  function addCall() {
    if (form.callList.length >= MAX_CALL_LIST) return;
    patch({ callList: [...form.callList, { ...EMPTY_CALL }] });
  }
  function removeCall(i) {
    patch({ callList: form.callList.filter((_, j) => j !== i) });
    setCallErrors({});
  }
  function moveCall(i, dir) {
    const j = i + dir;
    if (j < 0 || j >= form.callList.length) return;
    const next = [...form.callList];
    [next[i], next[j]] = [next[j], next[i]];
    patch({ callList: next });
    setCallErrors({});
  }
  function callListFromPurchasers() {
    const list = (c.purchasers || [])
      .filter((p) => p && p.name && p.phone)
      .slice(0, MAX_CALL_LIST)
      .map((p) => ({ ...EMPTY_CALL, name: p.name, relationship: 'Client', phone: p.phone, email: p.email || '' }));
    patch({ callList: list });
    setCallErrors({});
  }

  // --- account + codes -----------------------------------------------------
  const assignAccount = () =>
    run('assign', () => post('alarm/assign-account'), (r) =>
      r && r.account ? (r.account.assigned ? `Account ${r.account.accountNumber} assigned.` : `This contract already has account ${r.account.accountNumber}.`) : 'Account number assigned.'
    );
  const codesModalBase = () => ({ account: alarm.accountNumber, number: c.number, homeowner: homeownerNames(c) });
  // Who holds a PIN (names and types only): the dialog keeps these after the
  // values themselves are dropped at the end of the countdown.
  const holdersOf = (codes) => ((codes && codes.pins) || []).map((p) => ({ name: p.name, type: p.type }));
  async function generateCodes(regenerate) {
    const r = await run(
      'codes',
      () => post('alarm/codes/generate', regenerate ? { regenerate: true } : {}),
      regenerate ? 'New codes generated. The old ones no longer apply.' : 'Codes generated.',
      'codes'
    );
    if (!r) return;
    setConfirmRegen(false);
    if (r.codes) {
      setModal({
        ...codesModalBase(),
        title: regenerate ? 'New panel codes' : 'Panel codes',
        intro: 'Write these down or open the code sheet now. Afterwards they are only shown through Reveal, which is recorded in the history.',
        codes: r.codes,
        holders: holdersOf(r.codes),
        version: r.version,
        // The server's answer for this client (no keypad PINs for a custom
        // client whose panel we do not program).
        ...(typeof r.pinsRequired === 'boolean' ? { pinsRequired: r.pinsRequired } : {}),
      });
    }
  }
  async function reveal(intoModal) {
    const r = await run('reveal', () => post('alarm/codes/reveal'), null, intoModal ? 'modal' : 'codes');
    if (!r || !r.codes) return;
    setModal((m) => ({ ...codesModalBase(), ...(intoModal && m ? m : { title: 'Panel codes', intro: '' }), codes: r.codes, holders: holdersOf(r.codes), version: r.version }));
    refreshDetail();
  }
  function closeModal() {
    setModal(null);
    say('modal', '');
  }

  // --- documents -----------------------------------------------------------
  // The code sheet is the staff on-demand route (never stored, audited); the
  // welcome packet preview renders without storing.
  const pdfPath = (kind) => (kind === 'code_sheet' ? `/api/contracts/${id}/setup/code-sheet.pdf` : `/api/contracts/${id}/documents/welcome-packet.pdf`);
  async function previewPdf(kind, place = 'docs') {
    setBusy(`preview-${kind}`);
    say(place, '');
    try {
      // Fetched first so a server error shows here instead of as JSON in the
      // new tab (the tab itself is opened synchronously by the click).
      await openAfter(async () => {
        const res = await api.raw(pdfPath(kind));
        if (!res.ok) throw await httpError(res);
        const url = URL.createObjectURL(await res.blob());
        setTimeout(() => URL.revokeObjectURL(url), 120_000);
        return url;
      });
    } catch (e) {
      say(place, `Error: ${hint(e)}`);
    } finally {
      setBusy('');
    }
  }
  const generateDoc = (kind, label) => run(`gen-${kind}`, () => post('documents/generate', { kind, store: true }), `${label} generated and stored.`, 'docs');
  const downloadStored = (kind, stored) =>
    run(
      `dl-${kind}`,
      async () => {
        await downloadDocument(`/api/contracts/${id}/documents/${kind}`, (stored && stored.filename) || `${c.number}-${kind.replace('_', '-')}.pdf`);
        return null;
      },
      null,
      'docs'
    );
  const sendPacket = () => run('packet', () => post('send-welcome-packet'), 'Welcome packet emailed to the homeowner.', 'docs');

  // --- pay link ------------------------------------------------------------
  // reveal=false: the answer lists the password-protected payment pages (the
  // server strips the magic token). reveal=true (the confirmed "Send & show
  // magic links"): the real links, which the server records in the history.
  async function sendPayLink(reveal) {
    setSentLinks(null);
    const r = await run(
      'paylink',
      () => post('send-pay-link', reveal ? { reveal: true } : {}),
      (res) => {
        const n = res ? Number(res.sent) || 0 : 0;
        return n ? `Payment link emailed to ${plural(n, 'homeowner')}.` : 'Payment link generated.';
      },
      'paylink'
    );
    if (!r) return;
    setConfirmReveal(false);
    const all = Array.isArray(r.urls) ? r.urls : [];
    const urls = all.filter((u) => u && u.url);
    // Magic links carry their token in the fragment; the server says so too.
    const revealed = r.revealed === true || urls.some((u) => /#t=/.test(String(u.url)));
    setSentLinks({ urls, revealed, sent: Number(r.sent) || 0, count: all.length, emailReason: r.emailReason || '' });
  }

  // --- render --------------------------------------------------------------
  const hasAccountNumber = Boolean(alarm.accountNumber);
  const running = SIGNED_LIVE.includes(c.status) && !replaced;
  const sheetBlocked =
    codesVersion === 0
      ? 'Add the codes first (Monitoring setup)'
      : !hasAccountNumber
        ? 'Assign an account number first'
        : (alarm.setup && alarm.setup.purgedAt)
          ? 'The codes were deleted after the agreement ended'
          : '';
  const docRows = [
    {
      kind: 'code_sheet',
      label: 'Code sheet',
      icon: 'key',
      stored: gen.codeSheet,
      stale: codeSheetStale,
      audited: true,
      onDemand: true,
      desc: 'The account number, code words and PINs, for the client to keep somewhere safe. Made from the current codes each time and never stored.',
      blocked: sheetBlocked,
    },
    {
      kind: 'welcome_packet',
      label: 'Welcome packet',
      icon: 'packet',
      stored: gen.welcomePacket,
      stale: false,
      audited: false,
      onDemand: false,
      desc: 'What is installed, how monitoring works and who to call. Contains no codes.',
      blocked: '',
    },
  ];
  const awaitingPayment = c.status === 'awaiting_payment';
  const callField = (i, f, label, input = {}) => {
    const key = `${i}.${f}`;
    const fid = `${uid}-call-${i}-${f}`;
    const err = callErrors[key];
    return (
      <div className={input.wide ? 'is-wide' : ''}>
        <label htmlFor={fid}>{label}</label>
        <input
          id={fid}
          value={form.callList[i][f]}
          onChange={(ev) => setCall(i, { [f]: ev.target.value })}
          aria-invalid={err ? 'true' : undefined}
          aria-describedby={err ? `${fid}-err` : undefined}
          disabled={!!busy}
          autoComplete="off"
          type={input.type || 'text'}
          maxLength={input.maxLength}
          placeholder={input.placeholder}
        />
        {err && (
          <div id={`${fid}-err`} className="cd-field-error">
            {err}
          </div>
        )}
      </div>
    );
  };

  const body = (
    <>
      {show.has('account') && (
        <>
          <div className="ct-head">
            <h2>
              <Icon name="hash" size={18} /> Alarm account
            </h2>
            <InstallBadge status={alarm.installationStatus} custom={custom} />
          </div>

          <div className="ct-acct-hero">
            <div style={{ minWidth: 0 }}>
              <div className="ct-label">Monitoring account</div>
              <AccountNumber detail={detail} />
              <div className="ct-acct-hero-meta">
                {alarm.accountAssignedAt && <span>Assigned {whenText(alarm.accountAssignedAt, tz)}</span>}
                {alarm.installedOn && (
                  <span>
                    {custom ? 'Connected' : 'Installed'} {fmtDay(alarm.installedOn)}
                  </span>
                )}
                {alarm.previousAccountNumber && <span>Previously {alarm.previousAccountNumber}</span>}
              </div>
            </div>
            <div style={{ flex: 1 }} />
            {!alarm.accountNumber && (
              <button
                type="button"
                className="ct-acct-ib"
                onClick={assignAccount}
                disabled={!!busy || !can('assign_account')}
                aria-describedby={!can('assign_account') ? `${uid}-assign-why` : undefined}
              >
                <Icon name="hash" size={14} /> {busy === 'assign' ? 'Assigning…' : 'Assign account number'}
              </button>
            )}
          </div>
          {!alarm.accountNumber && live && (
            <div className="ct-acct-meta-note">
              Numbers come from the counter in Monitoring settings and are assigned automatically when an agreement is signed.
            </div>
          )}
          {!alarm.accountNumber && !can('assign_account') && (
            <div id={`${uid}-assign-why`} className="ct-acct-meta-note">
              {whyNot('assign_account')}.
            </div>
          )}
          {!live && (
            <div className="ct-acct-note" role="note">
              {replaced ? 'This agreement was replaced by a newer one' : `This agreement is ${statusLabel}`}: no account number or new codes are issued for it
              {can('send_welcome_packet') ? '' : ', and the welcome packet is not sent'}. The details below stay on record.
            </div>
          )}
          {msgs.card && (
            <div style={{ marginTop: 8 }}>
              <Note text={msgs.card} />
            </div>
          )}
        </>
      )}

      {show.has('install') && (
        <Section icon="tool" title={custom ? 'Connect & test' : 'Installation'} dirty={dirty.install} busy={busy === 'save-install'} message={msgs.install} onSave={() => saveSection('install')} onDiscard={() => discard('install')}>
          <div className="ct-acct-grid">
            <div>
              <label htmlFor={`${uid}-install-status`}>Status</label>
              <select id={`${uid}-install-status`} value={form.installationStatus} onChange={(e) => setInstallStatus(e.target.value)} disabled={!!busy}>
                {Object.entries(installMeta).map(([k, m]) => (
                  <option key={k} value={k}>
                    {m.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor={`${uid}-installed-on`}>{custom ? 'Connected on' : 'Installed on'}</label>
              <input id={`${uid}-installed-on`} type="date" value={form.installedOn} onChange={(e) => patch({ installedOn: e.target.value })} disabled={!!busy} />
            </div>
            <div>
              <label htmlFor={`${uid}-installed-by`}>{custom ? 'Connected by' : 'Installed by'}</label>
              <input id={`${uid}-installed-by`} value={form.installedBy} placeholder={custom ? 'Technician' : 'Installer or technician'} maxLength={80} onChange={(e) => patch({ installedBy: e.target.value })} disabled={!!busy} />
            </div>
            <div className="span-all">
              <label htmlFor={`${uid}-install-notes`}>{custom ? 'Connection notes (staff only)' : 'Installation notes (staff only)'}</label>
              <textarea
                id={`${uid}-install-notes`}
                rows={2}
                value={form.installNotes}
                maxLength={2000}
                placeholder={custom ? 'Panel make, test results, follow-ups' : 'Access notes, panel location, follow-ups'}
                onChange={(e) => patch({ installNotes: e.target.value })}
                disabled={!!busy}
              />
            </div>
          </div>
        </Section>
      )}

      {show.has('system') && (
        <Section icon="cpu" title="System" sub="Printed in the welcome packet" dirty={dirty.system} busy={busy === 'save-system'} message={msgs.system} onSave={() => saveSection('system')} onDiscard={() => discard('system')}>
          <div className="ct-acct-grid">
            {SYSTEM_FIELDS.map(([k, label, placeholder]) => (
              <div key={k}>
                <label htmlFor={`${uid}-sys-${k}`}>{label}</label>
                <input id={`${uid}-sys-${k}`} value={form.system[k]} placeholder={placeholder} maxLength={120} onChange={(e) => patch({ system: { ...form.system, [k]: e.target.value } })} disabled={!!busy} />
              </div>
            ))}
            <div className="span-all">
              <label htmlFor={`${uid}-sys-notes`}>System notes</label>
              <textarea id={`${uid}-sys-notes`} rows={2} value={form.system.notes} maxLength={2000} placeholder="Zones, special instructions for the client" onChange={(e) => patch({ system: { ...form.system, notes: e.target.value } })} disabled={!!busy} />
            </div>
          </div>
        </Section>
      )}

      {show.has('users') && (
        <Section
          icon="users"
          title="PIN holders"
          sub={`Up to ${MAX_USERS}, exactly one main user`}
          dirty={dirty.users}
          busy={busy === 'save-users'}
          message={msgs.users}
          onSave={() => saveSection('users')}
          onDiscard={() => discard('users')}
        >
          {form.users.length === 0 ? (
            <div className="ct-acct-empty">
              No PIN holders yet. The clients are added when the agreement is signed
              {(c.purchasers || []).some((p) => p.name) ? (
                <>
                  , or{' '}
                  <button type="button" className="btn-link" style={{ padding: '2px 8px' }} onClick={usersFromPurchasers} disabled={!!busy}>
                    use the clients
                  </button>
                </>
              ) : null}
              .
            </div>
          ) : (
            <div className="ct-acct-rows">
              {form.users.map((u, i) => (
                <div key={i} className="ct-acct-row is-users">
                  <span className="ct-acct-n c-n">{i + 1}</span>
                  <input className="c-name" aria-label={`PIN holder ${i + 1} name`} value={u.name} placeholder="Name" maxLength={80} onChange={(e) => setUser(i, { name: e.target.value })} disabled={!!busy} />
                  <label className="ct-acct-main-toggle c-main">
                    <input type="radio" name={`${uid}-main`} checked={u.type === 'main'} onChange={() => setMain(i)} disabled={!!busy} /> Main user
                  </label>
                  <div className="ct-acct-row-actions c-actions">
                    <button type="button" className="ct-acct-iconbtn is-danger" title="Remove" aria-label={`Remove PIN holder ${i + 1}`} onClick={() => removeUser(i)} disabled={!!busy}>
                      <Icon name="x" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
          <div className="ct-actions" style={{ marginTop: 8 }}>
            {form.users.length < MAX_USERS && (
              <button type="button" className="secondary small ct-acct-ib" onClick={addUser} disabled={!!busy}>
                <Icon name="plus" size={13} /> Add PIN holder
              </button>
            )}
            <span className="muted" style={{ fontSize: 12 }}>
              Each PIN holder gets a 4-digit panel PIN when the codes are generated.
              {codesStale ? ' The list changed after the current codes were drawn: generate new codes.' : ''}
            </span>
          </div>
        </Section>
      )}

      {show.has('callList') && (
        <Section
          icon="phone"
          title="Emergency contacts"
          sub={`Who the monitoring centre calls, in order (up to ${MAX_CALL_LIST})`}
          dirty={dirty.callList}
          busy={busy === 'save-callList'}
          message={msgs.callList}
          onSave={() => saveSection('callList')}
          onDiscard={() => discard('callList')}
        >
          {form.callList.length === 0 ? (
            <div className="ct-acct-empty">
              Nobody on the list yet. After signing, the client adds their contacts in the portal
              {(c.purchasers || []).some((p) => p.name && p.phone) ? (
                <>
                  , or you can{' '}
                  <button type="button" className="btn-link" style={{ padding: '2px 8px' }} onClick={callListFromPurchasers} disabled={!!busy}>
                    start with the clients
                  </button>
                </>
              ) : null}
              .
            </div>
          ) : (
            <div className="cd-edit-list">
              {form.callList.map((e, i) => (
                <div key={i} className="cd-edit-row" role="group" aria-labelledby={`${uid}-call-${i}-title`}>
                  <div className="cd-edit-row-head">
                    <span id={`${uid}-call-${i}-title`} className="cd-edit-row-title">
                      Contact {i + 1}
                      {e.name ? `: ${e.name}` : ''}
                    </span>
                    <button type="button" className="ct-acct-iconbtn" title="Move up" aria-label={`Move contact ${i + 1} up`} onClick={() => moveCall(i, -1)} disabled={!!busy || i === 0}>
                      <Icon name="up" />
                    </button>
                    <button type="button" className="ct-acct-iconbtn" title="Move down" aria-label={`Move contact ${i + 1} down`} onClick={() => moveCall(i, 1)} disabled={!!busy || i === form.callList.length - 1}>
                      <Icon name="down" />
                    </button>
                    <button type="button" className="ct-acct-iconbtn is-danger" title="Remove" aria-label={`Remove contact ${i + 1}`} onClick={() => removeCall(i)} disabled={!!busy}>
                      <Icon name="x" />
                    </button>
                  </div>
                  <div className="cd-edit-fields">
                    {callField(i, 'name', 'Name', { maxLength: SETUP_LIMITS.nameMax })}
                    {callField(i, 'relationship', 'Relationship (optional)', { maxLength: SETUP_LIMITS.relationshipMax, placeholder: 'e.g. Neighbour' })}
                    {callField(i, 'phone', 'Phone', { type: 'tel', maxLength: SETUP_LIMITS.phoneMax, placeholder: '416-555-0100' })}
                    {callField(i, 'email', 'Email (optional)', { type: 'email', maxLength: SETUP_LIMITS.emailMax, placeholder: 'name@example.com' })}
                    <div className="is-wide">
                      <label className="cd-check" style={{ marginTop: 4 }}>
                        <input type="checkbox" checked={Boolean(e.hasKeys)} onChange={(ev) => setCall(i, { hasKeys: ev.target.checked })} disabled={!!busy} />
                        <span className="cd-check-text">Has a key and can let responders in</span>
                      </label>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
          {callErrors.list && <div className="cd-field-error">{callErrors.list}</div>}
          <div className="ct-actions" style={{ marginTop: 8 }}>
            {form.callList.length < MAX_CALL_LIST ? (
              <button type="button" className="secondary small ct-acct-ib" onClick={addCall} disabled={!!busy}>
                <Icon name="plus" size={13} /> Add contact
              </button>
            ) : (
              <span className="muted" style={{ fontSize: 12 }}>
                At most {MAX_CALL_LIST} contacts.
              </span>
            )}
            <span className="muted" style={{ fontSize: 12 }}>
              A phone number needs 10 to 15 digits.
            </span>
          </div>
        </Section>
      )}

      {show.has('codes') && (
        <Section icon="key" title="Panel codes" sub="Stored encrypted; every reveal is recorded" message={msgs.codes}>
          <div className="ct-acct-line">
            <div className="ct-acct-line-main">
              <div className="ct-acct-line-title">
                {codesVersion > 0 ? (
                  <>
                    Codes version {codesVersion}
                    <span className="ct-acct-mask" aria-hidden="true">
                      •••• •••• ••••
                    </span>
                  </>
                ) : (
                  'No codes yet'
                )}
              </div>
              <div className="ct-acct-line-meta">
                {codesVersion > 0 ? (
                  <>
                    {sentences(
                      `Generated ${whenText(alarm.codesGeneratedAt, tz)}`,
                      alarm.codesViewedAt ? `Last viewed ${alarm.codesViewedBy ? `by ${alarm.codesViewedBy} ` : ''}${whenText(alarm.codesViewedAt, tz)}` : 'Never viewed'
                    )}
                  </>
                ) : pinsRequired ? (
                  'A disarm phrase, a duress word, one 4-digit PIN per holder and a duress PIN.'
                ) : (
                  'A disarm phrase and a duress word. No keypad PINs: we monitor this system but do not program its keypad.'
                )}
              </div>
            </div>
            <div className="ct-acct-line-actions">
              {codesVersion === 0 ? (
                <button type="button" className="small ct-acct-ib" onClick={() => generateCodes(false)} disabled={!!busy || !can('generate_codes')} title={whyNot('generate_codes') || 'Draw random codes now'}>
                  <Icon name="key" size={13} /> {busy === 'codes' ? 'Generating…' : 'Generate codes'}
                </button>
              ) : (
                <>
                  <button type="button" className="secondary small ct-acct-ib" onClick={() => reveal(false)} disabled={!!busy} title="Shows the values for 60 seconds; recorded in the history">
                    <Icon name="eye" size={13} /> {busy === 'reveal' ? 'Opening…' : 'Reveal'}
                  </button>
                  <button
                    type="button"
                    className={`${codesStale ? '' : 'secondary '}small ct-acct-ib`}
                    onClick={() => setConfirmRegen((v) => !v)}
                    disabled={!!busy || !can('generate_codes')}
                    aria-expanded={confirmRegen}
                    title={whyNot('generate_codes') || 'Replace every code with a new set'}
                  >
                    <Icon name="refresh" size={13} /> New codes…
                  </button>
                </>
              )}
            </div>
          </div>
          {codesStale && (
            <div className="ct-strip warn" role="note">
              The PIN holders changed after codes version {codesVersion} were drawn, so the PINs no longer match the people
              {can('generate_codes') ? ': generate new codes, then hand out a new code sheet.' : '.'}
            </div>
          )}
          {confirmRegen && (
            <div className="ct-acct-confirm" role="group" aria-label="Confirm new codes">
              <strong>Replace the codes?</strong>
              <ul>
                <li>
                  {pinsRequired
                    ? 'The current disarm phrase, duress word and every PIN stop being valid. The client and the monitoring centre need the new set.'
                    : 'The current disarm phrase and duress word stop being valid. The new set has no keypad PINs. The client and the monitoring centre need the new set.'}
                </li>
                <li>Recorded in the history as codes version {codesVersion + 1}.</li>
              </ul>
              <div className="ct-actions" style={{ marginTop: 6 }}>
                <button type="button" className="danger small" onClick={() => generateCodes(true)} disabled={!!busy}>
                  {busy === 'codes' ? 'Generating…' : 'Replace the codes'}
                </button>
                <button type="button" className="secondary small" onClick={() => setConfirmRegen(false)} disabled={!!busy}>
                  Keep the current codes
                </button>
              </div>
            </div>
          )}
        </Section>
      )}

      {show.has('docs') && (
        <Section icon="file" title="Documents for the client" sub="Made from the document templates in Settings" message={msgs.docs}>
          {templatesMissing && (
            <div className="ct-strip warn">
              Document templates are not installed on this server yet, so the previews and the welcome packet answer “not available” until the server is updated.
            </div>
          )}
          {docRows.map((row) => {
            const whyId = `${uid}-${row.kind}-why`;
            return (
              <div key={row.kind} className="ct-acct-line">
                <div className="ct-acct-line-main">
                  <div className="ct-acct-line-title">
                    <Icon name={row.icon} /> {row.label}
                    {row.onDemand ? (
                      <StatusChip tone="neutral">Made on demand</StatusChip>
                    ) : row.stored ? (
                      <StatusChip tone="ok">Stored</StatusChip>
                    ) : (
                      <StatusChip tone="neutral">Not stored</StatusChip>
                    )}
                    {row.kind === 'welcome_packet' && docs.welcomePacketSentAt && <StatusChip tone="info">Sent</StatusChip>}
                  </div>
                  <div className="ct-acct-line-meta">
                    {row.desc}
                    {row.audited ? ' Opening it shows the codes and is recorded in the history.' : ''}
                    {!row.onDemand && row.stored ? ` ${sentence(`Stored copy ${whenText(row.stored.createdAt, tz)}${row.stored.size ? `, ${fmtBytes(row.stored.size)}` : ''}`)}` : ''}
                    {row.onDemand && row.stored && !row.stale ? ` An older stored copy from ${whenText(row.stored.createdAt, tz)} matches the current codes.` : ''}
                    {row.onDemand && row.stored && row.stale ? ' An older stored copy no longer matches the codes and cannot be downloaded.' : ''}
                    {row.kind === 'welcome_packet'
                      ? docs.welcomePacketSentAt
                        ? ` ${sentence(`Emailed to the client ${whenText(docs.welcomePacketSentAt, tz)}`)}`
                        : g.sendWelcomePacketOnActivation !== false
                          ? ' Emailed automatically when the first payment arrives.'
                          : ' Not emailed yet.'
                      : ''}
                    {row.blocked && (
                      <span id={whyId} className="ct-acct-why">
                        {' '}
                        {row.blocked}.
                      </span>
                    )}
                  </div>
                </div>
                <div className="ct-acct-line-actions">
                  <button
                    type="button"
                    className="secondary small ct-acct-ib"
                    onClick={() => previewPdf(row.kind)}
                    disabled={!!busy || Boolean(row.blocked)}
                    aria-describedby={row.blocked ? whyId : undefined}
                    title={row.onDemand ? 'Opens a fresh PDF in a new tab. Recorded in the history.' : 'Opens a fresh PDF in a new tab (nothing is stored)'}
                  >
                    <Icon name="external" size={13} /> {busy === `preview-${row.kind}` ? 'Opening…' : row.onDemand ? 'Open code sheet' : 'Preview'}
                  </button>
                  {!row.onDemand && (
                    <button
                      type="button"
                      className="secondary small ct-acct-ib"
                      onClick={() => generateDoc(row.kind, row.label)}
                      disabled={!!busy || Boolean(row.blocked)}
                      title="Make the PDF and keep a copy on the agreement"
                    >
                      <Icon name="refresh" size={13} /> {busy === `gen-${row.kind}` ? 'Making…' : row.stored ? 'Make a new copy' : 'Make and store'}
                    </button>
                  )}
                  {row.stored && !row.stale && (
                    <button
                      type="button"
                      className="secondary small ct-acct-ib"
                      onClick={() => downloadStored(row.kind, row.stored)}
                      disabled={!!busy}
                      title={row.audited ? 'Contains the codes; the download is recorded in the history' : 'Download the stored PDF'}
                    >
                      <Icon name="download" size={13} /> {busy === `dl-${row.kind}` ? 'Downloading…' : row.onDemand ? 'Download older copy' : 'Download'}
                    </button>
                  )}
                  {row.kind === 'welcome_packet' && (
                    <button
                      type="button"
                      className="small ct-acct-ib"
                      onClick={sendPacket}
                      disabled={!!busy || !hasEmail || !can('send_welcome_packet')}
                      aria-describedby={!hasEmail || !can('send_welcome_packet') ? `${uid}-packet-why` : undefined}
                    >
                      <Icon name="send" size={13} /> {busy === 'packet' ? 'Sending…' : docs.welcomePacketSentAt ? 'Send again' : 'Email to the client'}
                    </button>
                  )}
                  {row.kind === 'welcome_packet' && (!hasEmail || !can('send_welcome_packet')) && (
                    <span id={`${uid}-packet-why`} className="ct-acct-why">
                      {!can('send_welcome_packet') ? `${whyNot('send_welcome_packet')}.` : 'No client has an email address.'}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </Section>
      )}

      {show.has('paylink') && (
        <Section icon="link" title="Payment set-up link" sub="Opens the payment page without a password" message={msgs.paylink}>
          {paylinkMissing && <div className="ct-strip warn">Pay links are not available on this server yet. Update the server to use them.</div>}
          <div className="ct-acct-line">
            <div className="ct-acct-line-main">
              <div className="ct-acct-line-title">{payLink.sentCount ? `Sent ${plural(payLink.sentCount, 'time')}` : 'Not sent yet'}</div>
              <div className="ct-acct-line-meta">
                {payLink.lastSentAt ? `${sentence(`Last sent ${whenText(payLink.lastSentAt, tz)}`)} ` : ''}
                {awaitingPayment
                  ? `${g.payLinkOnSign !== false ? 'The welcome email already included it. ' : ''}Each client gets a personal link by email that opens the payment page directly.`
                  : 'Only used while the first payment is outstanding.'}
              </div>
            </div>
            {awaitingPayment && (
              <div className="ct-acct-line-actions">
                <button
                  type="button"
                  className="small ct-acct-ib"
                  onClick={() => sendPayLink(false)}
                  disabled={!!busy || !a.payment_link || paylinkMissing}
                  title={a.payment_link ? 'Email each client their personal link' : 'Available once the plan is set'}
                >
                  <Icon name="send" size={13} /> {busy === 'paylink' ? 'Sending…' : payLink.sentCount ? 'Send it again' : 'Send pay link'}
                </button>
                <button
                  type="button"
                  className="secondary small ct-acct-ib"
                  onClick={() => setConfirmReveal((v) => !v)}
                  disabled={!!busy || !a.payment_link || paylinkMissing}
                  aria-expanded={confirmReveal}
                  title="For phone support: emails the links and shows them here (recorded in the history)"
                >
                  <Icon name="eye" size={13} /> Send and show the links…
                </button>
              </div>
            )}
          </div>
          {confirmReveal && awaitingPayment && (
            <div className="ct-acct-confirm" role="group" aria-label="Confirm showing the personal links">
              <strong>Show the personal links here?</strong>
              <ul>
                <li>A personal link opens the payment page without a password. Read or paste a link only to the person it belongs to.</li>
                <li>The clients are emailed their links at the same time, as with “Send pay link”.</li>
                <li>Recorded in the history as links shown to staff.</li>
              </ul>
              <div className="ct-actions" style={{ marginTop: 6 }}>
                <button type="button" className="small" onClick={() => sendPayLink(true)} disabled={!!busy}>
                  {busy === 'paylink' ? 'Sending…' : 'Send and show the links'}
                </button>
                <button type="button" className="secondary small" onClick={() => setConfirmReveal(false)} disabled={!!busy}>
                  Cancel
                </button>
              </div>
            </div>
          )}
          {sentLinks && (
            <div className={`ct-acct-links${sentLinks.revealed ? ' is-secret' : ''}`}>
              <div className="muted" style={{ fontSize: 12 }}>
                {linksText(sentLinks)}
              </div>
              {sentLinks.urls.map((u) => (
                <div key={u.email || u.url} className="ct-acct-link">
                  <span title={u.email}>{u.email || 'Portal account'}</span>
                  <input readOnly value={u.url} onFocus={(e) => e.target.select()} aria-label={`${sentLinks.revealed ? 'Personal payment link' : 'Payment page'} for ${u.email || 'the client'}`} />
                  <CopyButton text={u.url} />
                </div>
              ))}
              {sentLinks.urls.length > 0 && (
                <div className="muted" style={{ fontSize: 11.5 }}>
                  {sentLinks.revealed ? 'Shown once. Share a personal link only with its owner, never in a shared note.' : 'Shown once. These pages ask for the client’s portal password.'}
                </div>
              )}
            </div>
          )}
        </Section>
      )}
    </>
  );

  return (
    <div className={`card ct-acct-card${show.has('account') ? '' : ' is-part'}`}>
      {body}
      {modal && (
        <CodesModal
          {...modal}
          pinsRequired={typeof modal.pinsRequired === 'boolean' ? modal.pinsRequired : pinsRequired}
          error={msgs.modal}
          onClose={closeModal}
          onHidden={() => setModal((m) => (m ? { ...m, codes: null } : m))}
          onShowAgain={() => reveal(true)}
          showAgainBusy={busy === 'reveal'}
          onOpenSheet={sheetBlocked ? undefined : () => previewPdf('code_sheet', 'modal')}
          sheetBusy={busy === 'preview-code_sheet'}
        />
      )}
    </div>
  );
}
