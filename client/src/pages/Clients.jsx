import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { GuardedLink } from '../components/Access.jsx';
import { api } from '../api';
import { useTimezone } from '../timezone.jsx';
import Tile from '../components/Tile.jsx';
import MultiSelect from '../components/MultiSelect.jsx';
import MonitoringNav, { MonIcon, UnavailableCard, apiUnavailable } from '../components/contracts/MonitoringNav.jsx';
import { ContractStatusChip, PACKAGE_LABEL, StatusChip, downloadFile, fmtMoney } from '../components/contracts/bits.jsx';
import { copyText, errText, fmtDay, fmtDayIn, plural, whenText } from '../components/contracts/fmt.js';
import '../components/contracts/ct-admin.css';
import '../components/contracts/ct-monitoring.css';
import useAutoRefresh from '../components/contracts/useAutoRefresh.js';
import NewClientWizard from '../components/contracts/clients/NewClientWizard.jsx';
import useMediaQuery from '../components/contracts/clients/useMediaQuery.js';
import { installWords } from '../components/contracts/clients/installWords.js';
import '../components/contracts/clients/clients.css';

// Clients: every homeowner monitoring account in one place (design §5
// Clients, API §4.7 GET /api/contracts/clients). A client is a contract whose
// agreement has been signed: it has (or is getting) an account number, codes
// and documents. Same conventions as Contracts.jsx — filters live in the URL,
// tiles apply a filter (and list exactly what they count), `reload`
// reloads after an action — plus per-row document slots (download /
// generate), a codes Reveal modal (confirm → audited reveal → values dropped
// after 60 s) and an actions menu (Open · Send pay link · Send welcome
// packet). Tile numbers come from the server's `summary` over the whole
// filter; the loaded page is only a fallback for an older server.
//
// Layout: above 700 px the list is the wide table (sortable headers, inside
// a sideways-scrolling card); below it every client is a stacked card with
// the same cells (ClientCard) and a sort select in the toolbar, so a phone
// never has to scroll the table sideways to reach Documents or Actions.
//
// Export: GET /api/contracts/clients.csv takes the list's filters (status,
// project, q, installation, docs, sort) and carries the client columns
// (account, installation, documents, codes version). A server without it
// (404) gets the contracts CSV from /export.csv instead, with a note: that
// file has none of those columns and knows only status / project / search.
//
// Custom clients (§1, §10): a "Custom" tag on rows without a builder lot, a
// client-type filter, an "In progress" chip (status=in_progress: drafts and
// agreements out for signature, counted in summary.inProgress) and a New
// client button that opens the wizard (/contracts/clients/new, rendered by
// this module's default export with `wizard`). The list re-reads itself every
// 60 s while visible, quietly (no loading state, old rows stay on a failure).

const PAGE_SIZE = 50;
const REVEAL_SECONDS = 60;
// Below this width the list renders as cards (matches the CSS breakpoints
// in ct-monitoring.css / styles.css).
const NARROW_QUERY = '(max-width: 700px)';

// Same status codes as the Contracts page, limited to the post-signature
// lifecycle (a client exists once the agreement is signed).
const STATUS_CHIPS = [
  { value: '', label: 'All signed' },
  { value: 'awaiting_payment', label: 'Awaiting payment' },
  { value: 'active', label: 'Active' },
  { value: 'past_due,unpaid', label: 'Past due' },
  { value: 'canceled', label: 'Cancelled' },
  { value: 'in_progress', label: 'In progress', title: 'Drafts and agreements waiting for signatures' },
];
const CLIENT_TYPE_OPTIONS = [
  ['', 'All clients'],
  ['lot', 'Builder lots'],
  ['custom', 'Custom clients'],
];
// needsAttention codes (AlarmContract.needsAttention) in plain words.
const ATTENTION_TEXT = { package_missing: 'Plan not set' };
const INSTALL_META = {
  pending: { label: 'Not installed', badge: 'pending' },
  scheduled: { label: 'Install scheduled', badge: 'contacted' },
  installed: { label: 'Installed', badge: 'ok' },
};
// A custom client's own system is connected and tested, not installed
// (R4-09): same statuses, the words of the contract page's "Connect & test".
const CONNECT_META = {
  pending: { label: 'Not connected', badge: 'pending' },
  scheduled: { label: 'Test scheduled', badge: 'contacted' },
  installed: { label: 'Connected', badge: 'ok' },
};
// The four document slots per client, in the order they are produced.
// `alias` is the kind the download route accepts when the row carries no id;
// `generate` is the kind POST /documents/generate takes. The code sheet is
// made on demand and never stored (design §4.6): its slot opens the
// contract's Monitoring setup tab, where it is made; only an old stored copy
// (from before v2) still downloads here.
const DOC_KINDS = [
  { key: 'signed', label: 'Signed agreement', icon: 'fileSigned', alias: 'signed', file: 'signed', generate: '' },
  { key: 'certificate', label: 'Signing certificate', icon: 'certificate', alias: 'certificate', file: 'certificate', generate: '' },
  { key: 'codeSheet', label: 'Code sheet', icon: 'key', alias: 'code_sheet', file: 'code-sheet', generate: '', onDemand: true },
  { key: 'welcomePacket', label: 'Welcome packet', icon: 'packet', alias: 'welcome_packet', file: 'welcome-packet', generate: 'welcome_packet' },
];
// Signed statuses (a client): the server's default list for GET /clients
// (analytics.DEFAULT_CLIENT_STATUSES). Sent explicitly to the contracts CSV
// fallback export, which otherwise exports drafts and unsigned agreements too.
const CLIENT_STATUSES = 'awaiting_payment,active,past_due,unpaid,canceled';
const LIVE_STATUSES = ['awaiting_payment', 'active', 'past_due', 'unpaid'];
// Statuses with a Stripe subscription (server BILLING_LIVE): the "Documents
// missing" tile counts these only (the server's summary.documentsMissing does
// the same), since the welcome packet is generated when the first payment
// lands. Its label, hint, title and filter all say so, because a client still
// awaiting payment can show Generate slots in the list without being counted.
const BILLING_LIVE = ['active', 'past_due', 'unpaid'];
// Drafts and agreements out for signature (the "In progress" chip): no
// account, plan, documents or codes yet.
const UNSIGNED = ['draft', 'sent'];
const isUnsigned = (r) => UNSIGNED.includes(r.status);
// Filters a tile replaces (so a tile always shows exactly what it counts).
const TILE_KEYS = ['status', 'installation', 'docs', 'page'];
// The list's filter keys, in the order they are sent (list and CSV alike).
const LIST_KEYS = ['status', 'project', 'clientType', 'q', 'installation', 'docs', 'sort'];
// Sort choices in card mode (the table has SortTh headers for the same keys;
// '' = the server default, newest first).
const SORT_OPTIONS = [
  ['', 'Sort: newest first'],
  ['lot', 'Property ↑'],
  ['-lot', 'Property ↓'],
  ['package', 'Package ↑'],
  ['-package', 'Package ↓'],
  ['status', 'Status ↑'],
  ['-status', 'Status ↓'],
  ['nextCharge', 'Next charge ↑'],
  ['-nextCharge', 'Next charge ↓'],
];

const stop = (e) => e.stopPropagation();

// Query string for GET /api/contracts/clients.csv: exactly the list's filters
// (pure). The clients CSV applies the same default statuses as the list.
export function clientsCsvQuery(f) {
  const p = new URLSearchParams();
  for (const k of LIST_KEYS) if (f && f[k]) p.set(k, f[k]);
  return p;
}
// Query string for the contracts CSV (/export.csv), the fallback for a server
// without the clients CSV (pure). That export knows status / project / search
// / sort only and has no default status filter, so the signed statuses are
// sent unless a chip is chosen. `ignored` names the list filters it cannot
// apply, for the note shown with the download.
export function contractsCsvQuery(f) {
  const p = new URLSearchParams();
  for (const k of ['status', 'project', 'clientType', 'q', 'sort']) if (f && f[k]) p.set(k, f[k]);
  if (!p.get('status')) p.set('status', CLIENT_STATUSES);
  else if (p.get('status') === 'in_progress') p.set('status', UNSIGNED.join(',')); // that export knows plain statuses only
  const ignored = [];
  if (f && f.installation) ignored.push('installation');
  if (f && f.docs) ignored.push('documents');
  return { params: p, ignored };
}
// The note shown when the contracts CSV stood in for the clients CSV (pure).
export function csvFallbackNote(ignored = []) {
  const base = 'This server has no clients CSV yet, so the contracts CSV was downloaded instead: it has no account number, installation, document or codes columns';
  if (!ignored.length) return `${base}.`;
  return `${base}, and the ${ignored.join(' and ')} filter${ignored.length > 1 ? 's were' : ' was'} not applied.`;
}

// downloadFile (download.js) throws on any error without the HTTP status;
// the export needs the status to tell "no such endpoint" (older server, fall
// back) from a real failure, so this variant answers { ok, status, error }
// and otherwise saves the file the same way.
async function fetchDownload(url, fallbackName) {
  const res = await api.raw(url);
  if (!res.ok) {
    let error = res.statusText;
    try {
      const data = await res.json();
      error = data.error || data.message || error;
    } catch {
      /* not json */
    }
    return { ok: false, status: res.status, error: error || 'Download failed' };
  }
  const m = /filename="?([^";]+)"?/i.exec(res.headers.get('content-disposition') || '');
  const href = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = href;
  a.download = (m && m[1]) || fallbackName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
  return { ok: true, status: res.status, error: '' };
}

function homeowners(r) {
  return (r.purchasers || []).filter((p) => p && (p.name || p.email));
}
function homeownerNames(r) {
  const names = homeowners(r)
    .map((p) => p.name)
    .filter(Boolean);
  if (names.length) return names.join(' and ');
  const first = homeowners(r)[0];
  return (first && first.email) || r.number || '—';
}
function recipients(r) {
  return homeowners(r).filter((p) => p.email);
}
function packageLabel(r) {
  return r.packageLabel || (r.package && PACKAGE_LABEL[r.package]) || r.package || '';
}
// documents.<key> is {id, createdAt} | null in the contract; tolerate a bare
// id string or `true` from an older server.
function docOf(r, key) {
  const d = r.documents && r.documents[key];
  if (!d) return null;
  if (typeof d === 'object') return d;
  return typeof d === 'string' ? { id: d } : {};
}
function docUrl(r, kind, doc) {
  const id = doc && (doc.id || doc._id);
  return `/api/contracts/${r._id}/documents/${id || kind.alias}`;
}
// Pay links in a send-pay-link answer. The server sends `urls: [{ email, url }]`
// (one per signer with an email); design §4.7 wrote `url`, so a single `url`
// is accepted as well.
function payLinksOf(res) {
  if (!res) return [];
  if (Array.isArray(res.urls)) return res.urls.filter((u) => u && u.url).map((u) => ({ email: u.email || '', url: String(u.url) }));
  return res.url ? [{ email: '', url: String(res.url) }] : [];
}
const num = (v) => Number(v) || 0;

// Tile numbers from client rows (pure), in the shape of the server's
// `summary` (analytics.clientsSummary) so both paths render the same tiles.
// Used only when the server sends no summary (an older build).
function computeTiles(items) {
  const s = { total: 0, withAccount: 0, installed: 0, installedRunning: 0, scheduled: 0, awaitingInstall: 0, pendingInstall: 0, scheduledInstall: 0, awaitingPayment: 0, active: 0, pastDue: 0, documentsMissing: 0 };
  for (const r of items || []) {
    const a = r.alarm || {};
    s.total += 1;
    if (a.accountNumber) s.withAccount += 1;
    const st = a.installationStatus || 'pending';
    if (st === 'installed') {
      s.installed += 1;
      if (LIVE_STATUSES.includes(r.status)) s.installedRunning += 1;
    } else {
      if (st === 'scheduled') s.scheduled += 1;
      // A cancelled client never waits for an install or a connection.
      if (LIVE_STATUSES.includes(r.status)) {
        s.awaitingInstall += 1;
        if (st === 'scheduled') s.scheduledInstall += 1;
        else s.pendingInstall += 1;
      }
    }
    if (r.status === 'awaiting_payment') s.awaitingPayment += 1;
    if (r.status === 'active') s.active += 1;
    if (r.status === 'past_due' || r.status === 'unpaid') s.pastDue += 1;
    if (BILLING_LIVE.includes(r.status) && !docOf(r, 'welcomePacket')) s.documentsMissing += 1;
  }
  return s;
}

function SortTh({ label, k, sort, onSort, title, className }) {
  const active = sort === k || sort === `-${k}`;
  const desc = sort === `-${k}`;
  return (
    <th title={title} className={className} aria-sort={active ? (desc ? 'descending' : 'ascending') : undefined}>
      <button
        type="button"
        className="btn-link"
        style={{ padding: 0, border: 'none', background: 'none', font: 'inherit', color: 'inherit', textTransform: 'inherit', letterSpacing: 'inherit', boxShadow: 'none' }}
        onClick={() => onSort(active && !desc ? `-${k}` : k)}
      >
        {label}
        {active ? (desc ? ' ↓' : ' ↑') : ''}
      </button>
    </th>
  );
}

function CopyButton({ text, label = 'Copy' }) {
  const [state, setState] = useState('');
  async function go() {
    const ok = await copyText(String(text == null ? '' : text));
    setState(ok ? 'done' : 'fail');
    setTimeout(() => setState(''), 1600);
  }
  return (
    <button type="button" className={`ct-copy${state === 'done' ? ' is-done' : ''}`} onClick={go} aria-label={label}>
      <MonIcon name={state === 'done' ? 'check' : 'copy'} />
      {state === 'done' ? 'Copied' : state === 'fail' ? 'Copy failed' : label}
    </button>
  );
}

// Dialog focus (both modals): remember what was focused, focus the card so
// its title is announced, keep Tab inside the card, close on Escape and give
// focus back on close. The latest onClose is read through a ref, so a handler
// the parent creates inline does not re-run the effect (and re-focus the card
// on every parent render).
const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';
function useDialogFocus(cardRef, onClose, { closeDisabled = false } = {}) {
  const latest = useRef({ onClose, closeDisabled });
  latest.current = { onClose, closeDisabled };
  useEffect(() => {
    const opener = document.activeElement;
    const card = cardRef.current;
    if (card) card.focus({ preventScroll: true });
    function onKey(e) {
      if (e.key === 'Escape') {
        if (!latest.current.closeDisabled) {
          e.preventDefault();
          latest.current.onClose();
        }
        return;
      }
      if (e.key !== 'Tab' || !card) return;
      const els = [...card.querySelectorAll(FOCUSABLE)];
      if (!els.length) {
        e.preventDefault();
        card.focus();
        return;
      }
      const first = els[0];
      const last = els[els.length - 1];
      const active = document.activeElement;
      if (!card.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && (active === first || active === card)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    }
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      if (opener && opener !== document.body && document.contains(opener) && typeof opener.focus === 'function') opener.focus({ preventScroll: true });
    };
  }, [cardRef]);
}

// Per-row actions. The menu renders in a portal (fixed position) so the
// table's horizontal scroll box never clips it; clicks inside it must not
// reach the row's onClick (React events bubble through portals).
function RowMenu({ row, busy, onAction }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ top: 0, right: 0 });
  const btnRef = useRef(null);
  const popRef = useRef(null);
  const anchorRef = useRef(null); // the button's rect when the menu opened
  const canPay = row.status === 'awaiting_payment';
  const canPacket = LIVE_STATUSES.includes(row.status);
  const unsigned = isUnsigned(row);

  useEffect(() => {
    if (!open) return undefined;
    function onDown(e) {
      if ((popRef.current && popRef.current.contains(e.target)) || (btnRef.current && btnRef.current.contains(e.target))) return;
      setOpen(false);
    }
    function onKey(e) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
        if (btnRef.current) btnRef.current.focus();
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const items = popRef.current ? [...popRef.current.querySelectorAll('[role="menuitem"]:not(:disabled)')] : [];
        if (!items.length) return;
        e.preventDefault();
        const i = items.indexOf(document.activeElement);
        const next = e.key === 'ArrowDown' ? (i + 1) % items.length : (i - 1 + items.length) % items.length;
        items[next].focus();
      }
    }
    // Scroll or resize: the fixed-position menu would detach from its
    // button, so close — but only when the button really moved. Scroll
    // events are delivered asynchronously, so the scroll that brought an
    // off-screen button into view just before the tap (a phone, or an
    // automated click) can arrive after the menu opened; the button is then
    // still where it was measured, and the menu must not flash shut.
    const onMove = () => {
      const b = btnRef.current;
      const a = anchorRef.current;
      if (b && a) {
        const r = b.getBoundingClientRect();
        if (Math.abs(r.top - a.top) < 1 && Math.abs(r.left - a.left) < 1) return;
      }
      setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onMove);
    window.addEventListener('scroll', onMove, true);
    const first = popRef.current && popRef.current.querySelector('[role="menuitem"]:not(:disabled)');
    if (first) first.focus({ preventScroll: true }); // a focus scroll would move the button and close the menu
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onMove);
      window.removeEventListener('scroll', onMove, true);
    };
  }, [open]);

  // Place the menu once it has a height: below the button, or above it when
  // it would run past the bottom of the viewport (rows near the end of the
  // page), and never off the top. Runs before paint, so nothing jumps.
  useLayoutEffect(() => {
    if (!open || !popRef.current || !anchorRef.current) return;
    const r = anchorRef.current;
    const h = popRef.current.offsetHeight;
    const margin = 8;
    let top = r.bottom + 4;
    if (top + h > window.innerHeight - margin) top = r.top - 4 - h;
    if (top < margin) top = Math.max(margin, window.innerHeight - h - margin);
    setPos({ top, right: Math.max(margin, window.innerWidth - r.right) });
  }, [open]);

  function toggle() {
    if (!open && btnRef.current) {
      const r = btnRef.current.getBoundingClientRect();
      anchorRef.current = r;
      setPos({ top: r.bottom + 4, right: Math.max(8, window.innerWidth - r.right) });
    }
    setOpen((o) => !o);
  }
  // Focus goes back to the Actions button before an action opens a dialog,
  // so the dialog can return it there on close (the menu item unmounts).
  function pick(action) {
    setOpen(false);
    if (btnRef.current) btnRef.current.focus({ preventScroll: true });
    onAction(action, row);
  }

  const items = [
    { key: 'open', icon: 'external', label: 'Open contract' },
    { key: 'sep' },
    { key: 'paylink', icon: 'send', label: 'Send pay link', disabled: !canPay, hint: canPay ? (row.payLink && row.payLink.sentCount ? `sent ${row.payLink.sentCount}×` : '') : unsigned ? 'not signed' : 'payment set up' },
    { key: 'packet', icon: 'mail', label: 'Send welcome packet', disabled: !canPacket, hint: canPacket ? (docOf(row, 'welcomePacket') ? 'stored copy' : 'generates first') : 'not signed' },
  ];

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className="secondary ct-iconbtn"
        onClick={toggle}
        disabled={!!busy}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Actions for ${row.number}`}
        title="Actions"
      >
        <MonIcon name="more" /> Actions
      </button>
      {open &&
        createPortal(
          <div ref={popRef} className="ct-menu-pop" role="menu" aria-label={`Actions for ${row.number}`} style={{ top: pos.top, right: pos.right }} onClick={stop}>
            {items.map((it) =>
              it.key === 'sep' ? (
                <div key="sep" className="ct-menu-sep" role="separator" />
              ) : (
                <button key={it.key} type="button" role="menuitem" className="ct-menu-item" disabled={it.disabled} onClick={() => pick(it.key)}>
                  <MonIcon name={it.icon} />
                  {it.label}
                  {it.hint ? <span className="ct-menu-hint">{it.hint}</span> : null}
                </button>
              )
            )}
          </div>,
          document.body
        )}
    </>
  );
}

// "Send pay link" / "Send welcome packet": who gets the email and what it
// does, then one click. Errors stay in the dialog so the user can retry.
// (Exported, like RevealCodesModal, so other monitoring screens can reuse it.)
export function ConfirmSendModal({ row, action, busy, error, tz, onConfirm, onClose }) {
  const isPay = action === 'paylink';
  const to = recipients(row);
  const packet = docOf(row, 'welcomePacket');
  const cardRef = useRef(null);
  useDialogFocus(cardRef, onClose, { closeDisabled: busy });
  return (
    <div className="modal-overlay" onClick={() => !busy && onClose()}>
      <div
        className="card ct-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ct-confirm-title"
        aria-describedby="ct-confirm-desc"
        tabIndex={-1}
        ref={cardRef}
        onClick={stop}
        style={{ maxWidth: 520 }}
      >
        <div className="ct-head">
          <h2 id="ct-confirm-title">
            <MonIcon name={isPay ? 'send' : 'mail'} size={18} /> {isPay ? 'Send pay link' : 'Send welcome packet'}
          </h2>
          <div style={{ flex: 1 }} />
          <button type="button" className="secondary small" onClick={onClose} disabled={busy} aria-label="Close">
            Close
          </button>
        </div>
        <p id="ct-confirm-desc" className="muted" style={{ fontSize: 13, marginTop: 0 }}>
          {isPay
            ? `Emails a one-click “Set up your payment” link for ${row.number}${packageLabel(row) ? ` (${packageLabel(row)})` : ''}. The link opens the payment page without a password and expires after the period set in Monitoring settings.`
            : `Emails the welcome packet PDF for ${row.number}. ${packet ? 'The stored packet is attached.' : 'The packet is generated and stored first, then attached.'}`}
        </p>
        <div className="ct-label">Recipients</div>
        {to.length ? (
          <ul className="ct-confirm-list">
            {to.map((p) => (
              <li key={p.email}>
                {p.name ? <strong>{p.name}</strong> : null}
                {p.name ? ' · ' : ''}
                {p.email}
              </li>
            ))}
          </ul>
        ) : (
          <div className="error">No purchaser has an email address. Add one on the contract first.</div>
        )}
        {isPay && row.payLink && row.payLink.lastSentAt && (
          <div className="muted" style={{ fontSize: 12 }}>
            Last sent {whenText(row.payLink.lastSentAt, tz)}
            {row.payLink.sentCount ? ` · ${plural(row.payLink.sentCount, 'time')} so far` : ''}
          </div>
        )}
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        <div className="ct-actions" style={{ marginTop: 12 }}>
          <button type="button" onClick={onConfirm} disabled={busy || !to.length}>
            {busy ? 'Sending…' : isPay ? 'Send pay link' : 'Send packet'}
          </button>
          <button type="button" className="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

// Reveal the alarm codes for one client. Opens masked; the "Reveal codes"
// click performs the audited POST /alarm/codes/reveal (codes_viewed on the
// server) and shows the values for 60 s. When the countdown ends the values
// are dropped from component state, not just masked (Show again = another
// audited reveal). `row` needs _id, number, purchasers and (optionally)
// alarm.accountNumber / alarm.usersCount / codesVersion / clientType /
// pinsRequired. The names are the portal's (R4-09): disarm phrase, duress
// word. row.pinsRequired (the server's rule, W4: lot clients always, custom
// clients when Settings program their panel) says before any reveal whether
// this client has keypad PINs; without it (an older server) a custom client
// shows none until a reveal. A reveal always shows the PINs stored.
export function RevealCodesModal({ row, onClose }) {
  const [codes, setCodes] = useState(null);
  const [shown, setShown] = useState(false); // revealed at least once while open
  // Which PINs the last reveal had (names and types, never the values).
  const [shape, setShape] = useState(null);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(false);
  const [left, setLeft] = useState(REVEAL_SECONDS);
  const boxRef = useRef(null);
  const account = (row.alarm && row.alarm.accountNumber) || '';
  const usersCount = Math.max(1, num(row.alarm && row.alarm.usersCount));

  useDialogFocus(boxRef, onClose);

  const load = useCallback(async () => {
    setLoading(true);
    setErr('');
    try {
      const r = await api.post(`/api/contracts/${row._id}/alarm/codes/reveal`);
      const c = (r && r.codes) || r || null;
      const ok = Boolean(c && (c.passcode || c.pins || c.duressPhrase));
      setCodes(ok ? c : null);
      if (ok) {
        setShown(true);
        setShape({ pins: (c.pins || []).map((p) => ({ name: p.name, type: p.type })), duressPin: Boolean(c.duressPin) });
      }
      else setErr('The server returned no codes.');
      setLeft(REVEAL_SECONDS);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setLoading(false);
    }
  }, [row._id]);

  // One tick per second while the codes are visible; at zero the plaintext
  // leaves component state.
  useEffect(() => {
    if (!codes) return undefined;
    if (left <= 0) {
      setCodes(null);
      return undefined;
    }
    const t = setTimeout(() => setLeft((l) => l - 1), 1000);
    return () => clearTimeout(t);
  }, [codes, left]);

  const visible = Boolean(codes);
  const pins = (codes && codes.pins) || [];
  const pinsKnown = typeof row.pinsRequired === 'boolean';
  const hasPins = pinsKnown ? row.pinsRequired : row.clientType !== 'custom';
  // Rows while hidden: what the last reveal had. Before one, the row carries
  // only a count of PIN holders, so the masked table shows the main user plus
  // one line per additional user; a client without keypad PINs shows none.
  const masked = shape
    ? shape.pins
    : hasPins
      ? Array.from({ length: usersCount }, (_, i) => ({ name: i === 0 ? 'Main user' : `User ${i + 1}`, type: i === 0 ? 'main' : 'user' }))
      : [];
  const pinRows = visible ? pins : masked;
  const duressRow = hasPins || (visible ? Boolean(codes.duressPin) : Boolean(shape && shape.duressPin));
  const pinTable = pinRows.length > 0 || duressRow;
  const allText = visible
    ? [
        `${account || row.number} — ${homeownerNames(row)}`,
        `Disarm phrase: ${codes.passcode || ''}`,
        `Duress word: ${codes.duressPhrase || ''}`,
        ...(duressRow ? [`Duress PIN: ${codes.duressPin || ''}`] : []),
        ...pins.map((p, i) => `${p.name || `User ${i + 1}`} (${p.type === 'main' ? 'main' : 'user'}): ${p.pin || ''}`),
      ].join('\n')
    : '';
  const show = (v) => (visible ? v || '—' : '••••');
  const cta = loading ? 'Decrypting…' : err ? 'Try again' : shown ? 'Show again' : 'Reveal codes';

  return (
    <div className="modal-overlay ct-reveal" onClick={onClose}>
      <div className="card ct-dialog" role="dialog" aria-modal="true" aria-labelledby="ct-reveal-title" tabIndex={-1} ref={boxRef} onClick={stop}>
        <div className="ct-head">
          <h2 id="ct-reveal-title">
            <MonIcon name="key" size={18} /> Alarm codes{account ? ` · ${account}` : ''}
          </h2>
          <div style={{ flex: 1 }} />
          <button type="button" className="secondary small" onClick={onClose} aria-label="Close">
            Close
          </button>
        </div>
        <div className="muted" style={{ fontSize: 13 }}>
          {homeownerNames(row)} · {row.number}
          {row.codesVersion ? ` · codes version ${row.codesVersion}` : ''}
        </div>

        <div className="ct-reveal-grid">
          <div className="ct-code-box">
            <div className="ct-label">Disarm phrase</div>
            <div className="ct-code-row">
              <div className={`ct-code-value${visible ? '' : ' is-hidden'}`}>{show(codes && codes.passcode)}</div>
              {visible && <CopyButton text={codes.passcode} />}
            </div>
            <div className="muted" style={{ fontSize: 11.5 }}>
              Proves it is really the client, so the operator can cancel a false alarm.
            </div>
          </div>
          <div className="ct-code-box is-duress">
            <div className="ct-label">Duress word</div>
            <div className="ct-code-row">
              <div className={`ct-code-value${visible ? '' : ' is-hidden'}`}>{show(codes && codes.duressPhrase)}</div>
              {visible && <CopyButton text={codes.duressPhrase} />}
            </div>
            <div className="muted" style={{ fontSize: 11.5 }}>
              Said instead of the disarm phrase if someone is forcing the client. The operator sounds normal and sends help.
            </div>
          </div>
        </div>

        {!pinTable && (
          <div className="muted" style={{ fontSize: 12.5, margin: '10px 0' }}>
            {/* Before a reveal nothing says whether PINs are stored (some were
                saved while the panel was programmed), so only a reveal that
                returned none may say there are none. */}
            {visible || shape
              ? 'No keypad PINs on file: we monitor this system but do not program its keypad.'
              : pinsKnown
                ? 'We do not program this system’s keypad. Keypad PINs show with the codes if any are on file.'
                : 'Keypad PINs, if this client has any, show with the codes.'}
          </div>
        )}
        {pinTable && (
        <table className="compact-table ct-pins">
          <thead>
            <tr>
              <th>User</th>
              <th>Type</th>
              <th className="ct-num">PIN</th>
              <th>
                <span className="ct-sr-only">Copy</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {pinRows.map((p, i) => (
              <tr key={`${p.name || ''}-${i}`}>
                <td>{p.name || `User ${i + 1}`}</td>
                <td>
                  <span className={`badge ${p.type === 'main' ? 'scheduled' : 'pending'}`}>{p.type === 'main' ? 'Main' : 'User'}</span>
                </td>
                <td className="ct-num ct-pin">{show(p.pin)}</td>
                <td className="ct-num">{visible && <CopyButton text={p.pin} />}</td>
              </tr>
            ))}
            {duressRow && (
              <tr>
                <td>Duress PIN</td>
                <td>
                  <span className="badge err">Duress</span>
                </td>
                <td className="ct-num ct-pin">{show(codes && codes.duressPin)}</td>
                <td className="ct-num">{visible && <CopyButton text={codes.duressPin} />}</td>
              </tr>
            )}
          </tbody>
        </table>
        )}

        {err && (
          <div className="error" role="alert">
            {err}
          </div>
        )}

        {visible ? (
          <>
            <div className={`ct-countdown${left <= 10 ? ' is-low' : ''}`} aria-hidden="true">
              <span style={{ width: `${(100 * left) / REVEAL_SECONDS}%` }} />
            </div>
            <div className="ct-actions" style={{ marginTop: 8 }}>
              <div className="muted" style={{ fontSize: 12, flex: 1 }} role="status">
                Hidden again in {left} s. This reveal is recorded in the contract history.
              </div>
              <CopyButton text={allText} label="Copy all" />
            </div>
          </>
        ) : (
          <div className="ct-actions" style={{ marginTop: 12 }}>
            <div className="muted" style={{ fontSize: 12, flex: 1 }} role="status">
              {shown
                ? 'Hidden again. Showing the codes once more is recorded in the contract history.'
                : 'The codes are stored encrypted. Revealing them is recorded in the contract history under your name, and they hide again after 60 seconds.'}
            </div>
            <button type="button" className={shown ? 'secondary' : ''} onClick={load} disabled={loading}>
              <MonIcon name="eye" /> {cta}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// One client, as a table row (wide) or a stacked card (narrow). The cells
// are shared so both layouts show exactly the same data and controls.
// `busy` is the page's busy key; `onOpen` navigates to the contract.
// ---------------------------------------------------------------------------
function rowFacts(r) {
  const a = r.alarm || {};
  const installMeta = r.clientType === 'custom' ? CONNECT_META : INSTALL_META;
  return {
    a,
    im: installMeta[a.installationStatus] || installMeta.pending,
    address: r.clientType === 'custom' ? r.propertyLabel || (r.property && r.property.address) || '' : (r.property && r.property.address) || r.address || '',
    lotNumber: (r.lot && r.lot.lotNumber) || (r.property && r.property.lotNumber) || '',
    emails: homeowners(r).filter((p) => p.email),
    codesVersion: Number(r.codesVersion || (a.codesVersion != null ? a.codesVersion : 0)) || 0,
  };
}

function ProjectLotLine({ r, lotNumber }) {
  const name = (r.project && r.project.name) || '';
  return (
    <div className="ct-cell-sub">
      {name}
      {name && lotNumber ? ' · ' : ''}
      {r.lot && r.lot._id ? (
        <Link to={`/lots/${r.lot._id}`} onClick={stop}>
          Lot {r.lot.lotNumber}
        </Link>
      ) : lotNumber ? (
        `Lot ${lotNumber}`
      ) : (
        ''
      )}
    </div>
  );
}

function AccountCell({ a, im, unsigned }) {
  if (unsigned) return <span className="muted">After signing</span>;
  return (
    <>
      {a.accountNumber ? <span className="ct-mono ct-account">{a.accountNumber}</span> : <span className="muted">not assigned</span>}
      <div style={{ marginTop: 3 }}>
        <span className={`badge ${im.badge}`}>{im.label}</span>
      </div>
      {a.installedOn && <div className="ct-cell-sub">since {fmtDay(a.installedOn)}</div>}
    </>
  );
}

function PackageCell({ r }) {
  return (
    <>
      {packageLabel(r) || <span className="muted">{isUnsigned(r) ? 'Chosen when signing' : '—'}</span>}
      {r.totalCents != null && <div className="ct-cell-sub nowrap">{fmtMoney(r.totalCents)}/mo incl. tax</div>}
    </>
  );
}

function StatusCell({ r }) {
  return (
    <>
      <ContractStatusChip status={r.status} />
      {r.status === 'sent' && Number(r.signersTotal) > 0 && (
        <div className="ct-cell-sub">
          {Number(r.signersSigned) || 0} of {Number(r.signersTotal)} signed
        </div>
      )}
      {r.needsAttention && (
        <div style={{ marginTop: 4 }}>
          <StatusChip tone="err">{ATTENTION_TEXT[r.needsAttention] || String(r.needsAttention).replace(/_/g, ' ')}</StatusChip>
        </div>
      )}
      {r.cancelAtPeriodEnd && <div className="ct-cell-sub">Ends at period end</div>}
    </>
  );
}

function NextChargeCell({ r, tz }) {
  return r.nextChargeAt ? fmtDayIn(r.nextChargeAt, tz) : <span className="muted">{r.status === 'awaiting_payment' ? 'after setup' : '—'}</span>;
}

// The four document slots: download (stored), Generate (not stored yet but
// can be) or not available.
function DocSlots({ r, tz, busy, onDownload, onGenerate }) {
  if (isUnsigned(r)) {
    return (
      <span className="muted" style={{ fontSize: 12 }}>
        After signing
      </span>
    );
  }
  return (
    <div className="ct-docs">
      {DOC_KINDS.map((k) => {
        const doc = docOf(r, k.key);
        if (doc) {
          const key = `doc-${r._id}-${k.key}`;
          return (
            <button
              key={k.key}
              type="button"
              className="ct-doc"
              title={`${k.label}${k.onDemand ? ' (old stored copy)' : ''}${doc.createdAt ? ` · stored ${fmtDayIn(doc.createdAt, tz)}` : ''} · download`}
              aria-label={`Download ${k.onDemand ? 'the old stored ' : ''}${k.label.toLowerCase()} for ${r.number}`}
              disabled={busy === key}
              onClick={() => onDownload(r, k, doc)}
            >
              <MonIcon name={k.icon} />
            </button>
          );
        }
        if (k.onDemand) {
          return (
            <Link
              key={k.key}
              to={`/contracts/${r._id}?tab=setup`}
              className="ct-doc is-generate"
              title={`${k.label}: made on demand from the Monitoring setup tab, never stored`}
              aria-label={`Open the monitoring setup of ${r.number} to make a ${k.label.toLowerCase()}`}
            >
              <MonIcon name={k.icon} />
              <span>Open</span>
            </Link>
          );
        }
        if (k.generate) {
          const key = `gen-${r._id}-${k.key}`;
          return (
            <button
              key={k.key}
              type="button"
              className="ct-doc is-generate"
              title={`${k.label} not generated yet — generate and store it`}
              aria-label={`Generate ${k.label.toLowerCase()} for ${r.number}`}
              disabled={busy === key}
              onClick={() => onGenerate(r, k)}
            >
              <MonIcon name={k.icon} />
              <span>{busy === key ? 'Generating…' : 'Generate'}</span>
            </button>
          );
        }
        return (
          <span key={k.key} className="ct-doc is-missing" title={`${k.label}: not available`} role="img" aria-label={`${k.label} not available`}>
            <MonIcon name={k.icon} />
          </span>
        );
      })}
    </div>
  );
}

function CodesCell({ r, codesVersion, onReveal }) {
  if (!(codesVersion > 0)) {
    return (
      <span className="muted" style={{ fontSize: 12 }}>
        {isUnsigned(r) ? 'After signing' : 'not generated'}
      </span>
    );
  }
  return (
    <div className="ct-codes">
      <button type="button" className="secondary ct-iconbtn" onClick={() => onReveal(r)} title="Open the alarm codes for this client (revealing them is recorded in the contract history)">
        <MonIcon name="eye" /> Reveal
      </button>
      <span className="ct-version" title="Codes version">
        v{codesVersion}
      </span>
    </div>
  );
}

function ClientRow({ r, tz, busy, onDownload, onGenerate, onReveal, onAction, onOpen }) {
  const { a, im, address, lotNumber, emails, codesVersion } = rowFacts(r);
  return (
    <tr onClick={() => onOpen(r)} style={{ cursor: 'pointer' }}>
      <td style={{ maxWidth: 240 }}>
        <Link to={`/contracts/${r._id}`} onClick={stop} style={{ fontWeight: 600 }}>
          {homeownerNames(r)}
        </Link>
        {emails.map((p) => (
          <div key={p.email} className="ct-cell-sub ct-ellipsis" title={p.email}>
            {p.email}
          </div>
        ))}
        <div className="ct-cell-sub ct-num-line">
          {r.number}
          {r.clientType === 'custom' && <span className="ct-tag">Custom</span>}
        </div>
      </td>
      <td style={{ maxWidth: 240 }}>
        {address ? (
          <div className="ct-ellipsis" title={address}>
            {address}
          </div>
        ) : (
          <span className="muted">—</span>
        )}
        <ProjectLotLine r={r} lotNumber={lotNumber} />
      </td>
      <td className="nowrap">
        <AccountCell a={a} im={im} unsigned={isUnsigned(r)} />
      </td>
      <td>
        <PackageCell r={r} />
      </td>
      <td>
        <StatusCell r={r} />
      </td>
      <td className="nowrap">
        <NextChargeCell r={r} tz={tz} />
      </td>
      <td onClick={stop}>
        <DocSlots r={r} tz={tz} busy={busy} onDownload={onDownload} onGenerate={onGenerate} />
      </td>
      <td onClick={stop}>
        <CodesCell r={r} codesVersion={codesVersion} onReveal={onReveal} />
      </td>
      <td onClick={stop} className="nowrap">
        <RowMenu row={r} busy={busy.endsWith(`-${r._id}`) ? busy : ''} onAction={onAction} />
      </td>
    </tr>
  );
}

// Narrow layout (below NARROW_QUERY): the same client as a stacked card.
// Text wraps instead of truncating (a phone has no hover tooltips) and the
// controls get their own rows, so nothing needs a sideways scroll.
function ClientCard({ r, tz, busy, onDownload, onGenerate, onReveal, onAction, onOpen }) {
  const { a, im, address, lotNumber, emails, codesVersion } = rowFacts(r);
  return (
    <article className="ct-client-card" onClick={() => onOpen(r)} aria-label={`${homeownerNames(r)} · ${r.number}`}>
      <div className="ct-client-card-head">
        <div className="ct-client-card-who">
          <Link to={`/contracts/${r._id}`} onClick={stop}>
            {homeownerNames(r)}
          </Link>
          {emails.map((p) => (
            <div key={p.email} className="ct-cell-sub ct-wrap">
              {p.email}
            </div>
          ))}
          <div className="ct-cell-sub ct-num-line">
            {r.number}
            {r.clientType === 'custom' && <span className="ct-tag">Custom</span>}
          </div>
        </div>
        <div className="ct-client-card-status">
          <StatusCell r={r} />
        </div>
      </div>
      <div className="ct-client-card-prop">
        {address || <span className="muted">No address</span>}
        <ProjectLotLine r={r} lotNumber={lotNumber} />
      </div>
      <dl className="ct-client-card-grid">
        <div>
          <dt>Account</dt>
          <dd>
            <AccountCell a={a} im={im} unsigned={isUnsigned(r)} />
          </dd>
        </div>
        <div>
          <dt>Package</dt>
          <dd>
            <PackageCell r={r} />
          </dd>
        </div>
        <div>
          <dt>Next charge</dt>
          <dd>
            <NextChargeCell r={r} tz={tz} />
          </dd>
        </div>
        <div onClick={stop}>
          <dt>Codes</dt>
          <dd>
            <CodesCell r={r} codesVersion={codesVersion} onReveal={onReveal} />
          </dd>
        </div>
      </dl>
      <div className="ct-client-card-docs" onClick={stop}>
        <div className="ct-client-card-dt" title="Signed agreement · signing certificate · code sheet · welcome packet">
          Documents
        </div>
        <DocSlots r={r} tz={tz} busy={busy} onDownload={onDownload} onGenerate={onGenerate} />
      </div>
      <div className="ct-client-card-actions" onClick={stop}>
        <RowMenu row={r} busy={busy.endsWith(`-${r._id}`) ? busy : ''} onAction={onAction} />
      </div>
    </article>
  );
}

// /contracts/clients and /contracts/clients/new (App.jsx): the list, or the
// New client wizard.
export default function Clients({ wizard = false }) {
  return wizard ? <NewClientWizard /> : <ClientsList />;
}

function ClientsList() {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const { timezone: tz } = useTimezone();
  const [projects, setProjects] = useState([]);
  const [summary, setSummary] = useState(null); // GET /api/contracts/summary (counts, testMode)
  const [pop, setPop] = useState(null); // GET /clients?limit=1 for the chosen projects: its `summary` feeds the tiles
  const [rows, setRows] = useState(null);
  const [listErr, setListErr] = useState(null);
  const [loadingRows, setLoadingRows] = useState(false);
  // Bumped to re-read; `quiet` (the 60 s re-read) shows no loading state
  // and keeps what is on screen when the request fails.
  const [reload, setReload] = useState({ n: 0, quiet: false });
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState(null); // { kind: 'ok'|'err', text, links?: [{ email, url }] }
  const [reveal, setReveal] = useState(null);
  const [confirm, setConfirm] = useState(null); // { row, action: 'paylink'|'packet' }
  const [confirmErr, setConfirmErr] = useState('');
  const [exporting, setExporting] = useState(false);
  const [qDraft, setQDraft] = useState(searchParams.get('q') || '');

  const f = useMemo(
    () => ({
      status: searchParams.get('status') || '',
      project: searchParams.get('project') || '',
      clientType: searchParams.get('clientType') || '',
      q: searchParams.get('q') || '',
      installation: searchParams.get('installation') || '',
      docs: searchParams.get('docs') || '',
      sort: searchParams.get('sort') || '',
      page: Number(searchParams.get('page')) || 1,
    }),
    [searchParams]
  );

  const setParams = useCallback(
    (patch, { keepPage = false } = {}) => {
      const next = new URLSearchParams(searchParams);
      for (const [k, v] of Object.entries(patch)) {
        if (v == null || v === '' || (k === 'page' && Number(v) <= 1)) next.delete(k);
        else next.set(k, String(v));
      }
      if (!keepPage && !('page' in patch)) next.delete('page');
      setSearchParams(next, { replace: true });
    },
    [searchParams, setSearchParams]
  );

  function applyTile(patch) {
    const clear = Object.fromEntries(TILE_KEYS.map((k) => [k, '']));
    const isSame = Object.keys(patch).length > 0 && Object.entries(patch).every(([k, v]) => String(f[k] || '') === String(v));
    setParams(isSame ? clear : { ...clear, ...patch });
  }

  const listQs = useMemo(() => clientsCsvQuery(f), [f]);
  const hasFilters = Boolean(f.status || f.q || f.installation || f.docs || f.project || f.clientType);
  const narrow = useMediaQuery(NARROW_QUERY);

  useEffect(() => {
    api
      .get('/api/projects')
      .then((r) => setProjects(Array.isArray(r) ? r : []))
      .catch(() => {});
  }, []);

  useEffect(() => {
    let live = true;
    const qs = f.project ? `?projects=${encodeURIComponent(f.project)}` : '';
    api
      .get(`/api/contracts/summary${qs}`)
      .then((s) => live && setSummary(s))
      .catch(() => live && !reload.quiet && setSummary(null));
    return () => {
      live = false;
    };
  }, [f.project, reload]);

  // Tile numbers: the server's `summary` over every client of the chosen
  // projects (one row requested; only the summary is used). An older server
  // without a summary falls back to the loaded page.
  useEffect(() => {
    let live = true;
    const p = new URLSearchParams({ limit: '1', page: '1' });
    if (f.project) p.set('project', f.project);
    if (f.clientType) p.set('clientType', f.clientType);
    api
      .get(`/api/contracts/clients?${p.toString()}`)
      .then((r) => live && setPop(r && Array.isArray(r.items) ? r : null))
      .catch(() => live && !reload.quiet && setPop(null));
    return () => {
      live = false;
    };
  }, [f.project, f.clientType, reload]);

  useEffect(() => {
    let live = true;
    if (!reload.quiet) setLoadingRows(true);
    const p = new URLSearchParams(listQs);
    p.set('page', String(f.page));
    p.set('limit', String(PAGE_SIZE));
    api
      .get(`/api/contracts/clients?${p.toString()}`)
      .then((r) => {
        if (!live) return;
        setRows(r && Array.isArray(r.items) ? r : { items: [], total: 0, page: 1, pages: 1 });
        setListErr(null);
      })
      .catch((e) => live && !reload.quiet && setListErr(e))
      .finally(() => live && setLoadingRows(false));
    return () => {
      live = false;
    };
  }, [listQs, f.page, reload]);

  // Debounced search box → URL.
  useEffect(() => {
    if (qDraft === f.q) return undefined;
    const t = setTimeout(() => setParams({ q: qDraft.trim() }), 350);
    return () => clearTimeout(t);
  }, [qDraft]); // eslint-disable-line react-hooks/exhaustive-deps

  const refresh = () => setReload((r) => ({ n: r.n + 1, quiet: false }));
  // §9: re-read every 60 s while the page is visible and on focus, quietly;
  // paused while a dialog is open or an action runs.
  useAutoRefresh(() => setReload((r) => ({ n: r.n + 1, quiet: true })), 60000, { enabled: !reveal && !confirm && !busy && !exporting });
  function clearFilters() {
    setQDraft('');
    setParams({ status: '', q: '', installation: '', docs: '', project: '', clientType: '' });
  }

  // Run one action with a busy key; success messages may carry a URL (pay link).
  async function run(key, fn, okText, { reload = true } = {}) {
    setBusy(key);
    setMsg(null);
    try {
      const r = await fn();
      if (okText) setMsg({ kind: 'ok', text: typeof okText === 'function' ? okText(r) : okText, links: payLinksOf(r) });
      if (reload) refresh();
      return r;
    } catch (e) {
      setMsg({ kind: 'err', text: errText(e) });
      return null;
    } finally {
      setBusy('');
    }
  }

  const download = (r, kind, doc) => run(`doc-${r._id}-${kind.key}`, () => downloadFile(docUrl(r, kind, doc), `${r.number}-${kind.file}.pdf`), null, { reload: false });
  const generate = (r, kind) =>
    run(`gen-${r._id}-${kind.key}`, () => api.post(`/api/contracts/${r._id}/documents/generate`, { kind: kind.generate, store: true }), `${kind.label} generated and stored for ${r.number}.`);

  // The clients CSV: the list's filters, every page. A 404 means the server
  // predates GET /clients.csv (its /:id route answers not_found for the
  // path), so the contracts CSV is downloaded instead and a note says what
  // that file lacks. Any other failure is shown as is.
  async function exportCsv() {
    setExporting(true);
    setMsg(null);
    try {
      const r = await fetchDownload(`/api/contracts/clients.csv?${clientsCsvQuery(f).toString()}`, 'monitoring-clients.csv');
      if (r.ok) return;
      if (r.status !== 404) throw new Error(r.error);
      const { params, ignored } = contractsCsvQuery(f);
      const legacy = await fetchDownload(`/api/contracts/export.csv?${params.toString()}`, 'monitoring-contracts.csv');
      if (!legacy.ok) throw new Error(legacy.error);
      setMsg({ kind: 'warn', text: csvFallbackNote(ignored) });
    } catch (e) {
      setMsg({ kind: 'err', text: errText(e) });
    } finally {
      setExporting(false);
    }
  }

  function onRowAction(action, r) {
    if (action === 'open') navigate(`/contracts/${r._id}`);
    else {
      setConfirmErr('');
      setConfirm({ row: r, action });
    }
  }

  async function confirmSend() {
    if (!confirm) return;
    const { row: r, action } = confirm;
    const key = `${action}-${r._id}`;
    setBusy(key);
    setConfirmErr('');
    setMsg(null);
    try {
      if (action === 'paylink') {
        const res = await api.post(`/api/contracts/${r._id}/send-pay-link`, {});
        const links = payLinksOf(res);
        const sent = res && typeof res.sent === 'number' ? res.sent : null;
        const to = links.map((l) => l.email).filter(Boolean).join(', ') || recipients(r).map((p) => p.email).join(', ');
        if (!links.length) {
          const why = res && res.skipped ? String(res.skipped).replace(/_/g, ' ') : 'no signer with an email address';
          setMsg({ kind: 'err', text: `No pay link was issued for ${r.number} (${why}).` });
        } else if (sent === 0) {
          setMsg({ kind: 'err', text: `The pay link for ${r.number} was created but the email could not be sent — copy the link and send it yourself.`, links });
        } else {
          setMsg({ kind: 'ok', text: `Pay link sent for ${r.number} (${to}).`, links });
        }
      } else {
        await api.post(`/api/contracts/${r._id}/send-welcome-packet`, {});
        setMsg({ kind: 'ok', text: `Welcome packet sent for ${r.number}.` });
      }
      setConfirm(null);
      refresh();
    } catch (e) {
      setConfirmErr(errText(e));
    } finally {
      setBusy('');
    }
  }

  // Tiles: the server's summary over every client of the chosen projects; an
  // older server without one gets numbers from the loaded page instead.
  const tileSummary = pop && pop.summary && typeof pop.summary === 'object' ? pop.summary : null;
  const pageItems = rows ? rows.items : [];
  const pageTiles = useMemo(() => computeTiles(pageItems), [pageItems]);
  const tiles = tileSummary || pageTiles;
  const scopeHint = tileSummary ? '' : 'on this page';
  // Running agreements (not cancelled) not installed or connected, with
  // nothing scheduled: exactly what the tile's list shows (installation=pending
  // over LIVE_STATUSES). A server without pendingInstall: the old arithmetic.
  const notInstalled =
    tiles.pendingInstall != null ? num(tiles.pendingInstall) : Math.max(0, num(tiles.total) - num(tiles.installed) - num(tiles.scheduled));
  const scheduledWaiting = tiles.scheduledInstall != null ? num(tiles.scheduledInstall) : num(tiles.scheduled);
  const waitingTile = { status: LIVE_STATUSES.join(','), installation: 'pending' };
  // Running agreements installed or connected, so the installation tiles add
  // up to Accounts (a cancelled client's system no longer counts). A server
  // without installedRunning: every installed client, as before.
  const installedCount = tiles.installedRunning != null ? num(tiles.installedRunning) : num(tiles.installed);
  const doneTile = { status: LIVE_STATUSES.join(','), installation: 'installed' };
  // Installed (builder lots) / connected (custom clients), for the types on screen.
  const words = installWords(f.clientType);
  const counts = (summary && summary.counts) || {};
  // GET /summary counts every client type of the chosen projects. With a
  // client type chosen, Accounts and Awaiting payment come from the clients
  // summary instead, which is scoped by project and type (its pastDue holds
  // past due and unpaid); the hints only /summary knows are left out.
  const byStatus = summary && !(f.clientType && tileSummary) ? counts : null;
  const accounts = byStatus
    ? (counts.awaiting_payment || 0) + (counts.active || 0) + (counts.past_due || 0) + (counts.unpaid || 0)
    : num(tiles.awaitingPayment) + num(tiles.active) + num(tiles.pastDue);
  const awaitingPayment = byStatus ? counts.awaiting_payment || 0 : num(tiles.awaitingPayment);
  const stale = (byStatus && summary.awaitingPayment && summary.awaitingPayment.staleCount) || 0;
  const testMode = Boolean(summary && summary.testMode);

  const items = (rows && rows.items) || [];
  // Clients without a builder lot have no project: the server's 'custom'
  // bucket (the same rows as the Custom clients type filter).
  const projectOptions = [...projects.map((p) => ({ value: p._id, label: p.name })), { value: 'custom', label: 'Custom clients' }];
  const selectedProjects = f.project ? f.project.split(',') : [];
  const unavailable = listErr && apiUnavailable(listErr);
  // Both layouts render the same rows with the same handlers.
  const rowProps = { tz, busy, onDownload: download, onGenerate: generate, onReveal: setReveal, onAction: onRowAction, onOpen: (r) => navigate(`/contracts/${r._id}`) };
  // What the list says when it holds no rows (shared by both layouts).
  const inProgressOnly = f.status === 'in_progress';
  const emptyState =
    rows && items.length === 0 ? (
      inProgressOnly && !f.q && !f.project && !f.clientType && !f.installation && !f.docs ? (
        <>
          <strong>No agreements in progress.</strong>
          <div className="muted" style={{ marginTop: 4 }}>
            Drafts and agreements waiting for signatures show here.
          </div>
        </>
      ) : hasFilters ? (
        <span className="muted">No clients match these filters.</span>
      ) : (
        <>
          <strong>No clients yet.</strong>
          <div className="muted" style={{ marginTop: 4, maxWidth: 560, marginLeft: 'auto', marginRight: 'auto' }}>
            A client appears here once their monitoring agreement is signed. They then get an account number, alarm codes and documents. Start with{' '}
            <Link to="/contracts/clients/new">New client</Link>, or prepare a builder lot’s agreement on the <Link to="/contracts">Contracts</Link> tab.
          </div>
        </>
      )
    ) : null;
  const inProgressCount = tileSummary && tileSummary.inProgress != null ? num(tileSummary.inProgress) : null;

  return (
    <div>
      <MonitoringNav
        actions={
          <>
            <button type="button" className="secondary" onClick={refresh} disabled={loadingRows} title="Reload the list">
              <MonIcon name="refresh" /> {loadingRows ? 'Loading…' : 'Refresh'}
            </button>
            <button
              type="button"
              className="secondary"
              onClick={exportCsv}
              disabled={exporting || !!unavailable}
              title="Every client in the list below with its filters (status, project, search, installation, documents), every page: account number, installation, package, status, next charge, documents and codes version"
            >
              <MonIcon name="download" /> {exporting ? 'Exporting…' : 'Export CSV'}
            </button>
          </>
        }
      />

      <div className="page-head ct-list-head">
        <div>
          <h1 className="ct-title">
            Clients
            {testMode && (
              <span className="ct-test-mode" title="Stripe is using a test key: no real money moves">
                TEST MODE
              </span>
            )}
          </h1>
          <div className="ct-sub">
            {inProgressOnly
              ? 'Agreements not signed yet: drafts and agreements waiting for signatures. Open one to send it or check its signing.'
              : 'Everyone with a signed monitoring agreement: system status, subscription, documents and alarm codes. Open a client for the full account.'}
          </div>
        </div>
        <div className="ct-list-actions">
          <button type="button" onClick={() => navigate('/contracts/clients/new')}>
            <MonIcon name="plus" size={14} /> New client
          </button>
        </div>
      </div>

      {msg && (
        <div className={`ct-msg ${msg.kind}`} role={msg.kind === 'err' ? 'alert' : 'status'}>
          <MonIcon name={msg.kind === 'ok' ? 'check' : 'alert'} />
          <span>{msg.text}</span>
          {Array.isArray(msg.links) &&
            msg.links.map((l) => <CopyButton key={l.url} text={l.url} label={msg.links.length > 1 && l.email ? `Copy link · ${l.email}` : 'Copy link'} />)}
          <button type="button" className="secondary small" onClick={() => setMsg(null)}>
            Dismiss
          </button>
        </div>
      )}

      <div className="tiles ct-kpis">
        <Tile
          label="Accounts"
          value={accounts}
          hint={byStatus ? `${counts.canceled || 0} cancelled` : scopeHint || undefined}
          active={!f.status && !f.installation && !f.docs}
          onClick={() => applyTile({})}
          title="Signed agreements that are awaiting payment, active or past due"
        />
        <Tile
          label={words.done}
          value={installedCount}
          hint={scopeHint || undefined}
          accent={installedCount ? 'ok' : ''}
          active={f.installation === 'installed' && f.status === doneTile.status}
          onClick={() => applyTile(doneTile)}
          title={`${words.doneTitle} Cancelled clients are not counted.`}
        />
        <Tile
          label={words.waiting}
          value={notInstalled}
          hint={scheduledWaiting ? words.scheduled(scheduledWaiting) : scopeHint || 'none scheduled'}
          accent={notInstalled ? 'warn' : ''}
          active={f.installation === 'pending' && f.status === waitingTile.status}
          onClick={() => applyTile(waitingTile)}
          title={`${words.waitingTitle} Cancelled clients are not counted.`}
        />
        <Tile
          label="Awaiting payment"
          value={awaitingPayment}
          hint={stale ? `${stale} signed over 7 days ago` : undefined}
          accent={stale ? 'warn' : ''}
          active={f.status === 'awaiting_payment'}
          onClick={() => applyTile({ status: 'awaiting_payment' })}
          title="Signed, payment not set up: send the pay link"
        />
        <Tile
          label="Documents missing"
          value={num(tiles.documentsMissing)}
          hint={tiles.documentsMissing ? 'billing accounts without a welcome packet' : scopeHint ? `billing accounts ${scopeHint}` : 'none missing on billing accounts'}
          accent={tiles.documentsMissing ? 'warn' : ''}
          active={f.docs === 'missing'}
          onClick={() => applyTile({ status: BILLING_LIVE.join(','), docs: 'missing' })}
          title="Billing accounts only (active, past due, unpaid) without a stored welcome packet — click to list them. Clients still awaiting payment are not counted: their welcome packet is generated when the first payment lands; the Generate buttons in the list prepare it early. Code sheets are made on demand and never stored, so they are never missing."
        />
      </div>

      <div className="toolbar">
        <input
          type="search"
          placeholder="Search name, email…"
          value={qDraft}
          onChange={(e) => setQDraft(e.target.value)}
          style={{ flex: 1, minWidth: 220 }}
          aria-label="Search clients by name, email, phone, contract number, lot or address"
          title="Name, email, phone, contract number, lot or address"
        />
        <div style={{ minWidth: 200 }}>
          <MultiSelect value={selectedProjects} onChange={(v) => setParams({ project: v.join(',') })} options={projectOptions} placeholder="All projects" allLabel="All projects" label="Projects" showSingle />
        </div>
        <select value={f.clientType} onChange={(e) => setParams({ clientType: e.target.value })} style={{ width: 'auto' }} aria-label="Client type">
          {CLIENT_TYPE_OPTIONS.map(([v, l]) => (
            <option key={v || 'any'} value={v}>
              {l}
            </option>
          ))}
        </select>
        <select value={f.installation} onChange={(e) => setParams({ installation: e.target.value })} style={{ width: 'auto' }} aria-label={words.filterLabel}>
          {words.options.map(([v, l]) => (
            <option key={v || 'any'} value={v}>
              {l}
            </option>
          ))}
        </select>
      </div>
      <div className="toolbar" style={{ marginTop: 0 }}>
        <div className="chip-group ct-chips" role="group" aria-label="Status">
          {STATUS_CHIPS.map((c) => (
            <button
              key={c.value || 'all'}
              type="button"
              className={`chip${f.status === c.value ? ' active' : ''}`}
              aria-pressed={f.status === c.value}
              onClick={() => setParams({ status: c.value })}
              title={c.title}
            >
              {c.label}
              {c.value === 'in_progress' && inProgressCount != null && <span className="ct-chip-count">{inProgressCount}</span>}
            </button>
          ))}
        </div>
        {f.docs === 'missing' && (
          <button type="button" className="chip active" aria-pressed="true" onClick={() => applyTile({})} title="Billing accounts without a stored welcome packet — click to remove the documents filter">
            Documents missing <MonIcon name="x" size={12} />
          </button>
        )}
        {narrow && (
          <select value={f.sort} onChange={(e) => setParams({ sort: e.target.value })} style={{ width: 'auto', minWidth: 0 }} aria-label="Sort">
            {SORT_OPTIONS.map(([v, l]) => (
              <option key={v || 'default'} value={v}>
                {l}
              </option>
            ))}
          </select>
        )}
        {hasFilters && (
          <button type="button" className="secondary small" onClick={clearFilters}>
            Clear filters
          </button>
        )}
        <div style={{ flex: 1 }} />
        <div className="muted" style={{ fontSize: 12 }} aria-live="polite">
          {rows ? plural(rows.total, 'client') : ''}
          {loadingRows ? ' · loading…' : ''}
        </div>
      </div>

      {listErr && unavailable && <UnavailableCard what="The clients list" error={listErr} onRetry={refresh} busy={loadingRows} />}
      {listErr && !unavailable && (
        <div className="card alert alert-err" role="alert" style={{ padding: '12px 16px' }}>
          <strong>The clients list could not be loaded.</strong>
          <div className="muted" style={{ fontSize: 13 }}>
            {errText(listErr)}
          </div>
          <button type="button" className="secondary small" style={{ marginTop: 8 }} onClick={refresh} disabled={loadingRows}>
            {loadingRows ? 'Retrying…' : 'Try again'}
          </button>
        </div>
      )}

      {!listErr && narrow && (
        <div className="ct-client-cards" aria-busy={loadingRows || undefined}>
          {items.map((r) => (
            <ClientCard key={r._id} r={r} {...rowProps} />
          ))}
          {rows == null && loadingRows && <div className="card ct-client-empty muted">Loading clients…</div>}
          {emptyState && <div className="card ct-client-empty">{emptyState}</div>}
        </div>
      )}

      {!listErr && !narrow && (
        <div className="card ct-table-wrap" style={{ padding: 0 }}>
          <table className="compact-table ct-clients-table">
            <thead>
              <tr>
                <th>Homeowner</th>
                <SortTh label="Property" k="lot" sort={f.sort} onSort={(v) => setParams({ sort: v })} />
                <th>Account</th>
                <SortTh label="Package" k="package" sort={f.sort} onSort={(v) => setParams({ sort: v })} />
                <SortTh label="Status" k="status" sort={f.sort} onSort={(v) => setParams({ sort: v })} />
                <SortTh label="Next charge" k="nextCharge" sort={f.sort} onSort={(v) => setParams({ sort: v })} />
                <th title="Signed agreement · signing certificate · code sheet · welcome packet">Documents</th>
                <th>Codes</th>
                <th>
                  <span className="ct-sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map((r) => (
                <ClientRow key={r._id} r={r} {...rowProps} />
              ))}
              {rows == null && loadingRows && (
                <tr>
                  <td colSpan={9} className="muted" style={{ textAlign: 'center', padding: 18 }}>
                    Loading clients…
                  </td>
                </tr>
              )}
              {emptyState && (
                <tr>
                  <td colSpan={9} style={{ textAlign: 'center', padding: '22px 18px' }}>
                    {emptyState}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {rows && rows.pages > 1 && (
        <div className="pagination">
          <div className="muted" style={{ fontSize: 12 }}>
            {plural(rows.total, 'client')}
          </div>
          <div style={{ flex: 1 }} />
          <button type="button" className="secondary" disabled={f.page <= 1 || loadingRows} onClick={() => setParams({ page: f.page - 1 })}>
            ‹ Prev
          </button>
          <span className="muted" style={{ fontSize: 12, padding: '0 6px' }}>
            Page {rows.page} of {rows.pages}
          </span>
          <button type="button" className="secondary" disabled={f.page >= rows.pages || loadingRows} onClick={() => setParams({ page: f.page + 1 })}>
            Next ›
          </button>
        </div>
      )}

      <div className="muted" style={{ fontSize: 12, marginTop: 10 }}>
        Account numbers, codes and documents are created when an agreement completes. Open a client to edit installation details, PIN holders and the call
        list; branding, pricing, reminders and document templates are in{' '}
        <GuardedLink module="monitoring" level="manager" to="/contracts/settings">
          Alarm Monitoring settings
        </GuardedLink>
        .
      </div>

      {reveal && <RevealCodesModal row={reveal} onClose={() => setReveal(null)} />}
      {confirm && (
        <ConfirmSendModal
          row={confirm.row}
          action={confirm.action}
          tz={tz}
          busy={busy === `${confirm.action}-${confirm.row._id}`}
          error={confirmErr}
          onConfirm={confirmSend}
          onClose={() => {
            if (busy) return;
            setConfirm(null);
            setConfirmErr('');
          }}
        />
      )}
    </div>
  );
}
