import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { GuardedLink } from '../Access.jsx';
import { api } from '../../api';
import { useAuth } from '../../auth.jsx';
import Tile from '../Tile.jsx';
import ContractSendModal from './ContractSendModal.jsx';
import RefreshButton from './RefreshButton.jsx';
import useAutoRefresh from './useAutoRefresh.js';
import { ActionDialog } from './dialog.jsx';
import { ContractStatusChip, ENVELOPE_META, SignerChip, StatusChip, downloadFile, fmtMoney, packageLine, usePricingConfig } from './bits.jsx';
import {
  EVENT_ACTOR_LABEL,
  ROLE_LABEL,
  copyText,
  dayText,
  eventMessage,
  eventMeta,
  fmtDay,
  fmtDayIn,
  packageOptions,
  packagesPhrase,
  plural,
  pricingFromAlarm,
  sentence,
  toDateInput,
  todayInput,
  whenText,
} from './fmt.js';
import { staffErr } from './detail/errors.js';
import { statusLine } from './detail/nextAction.js';
import { pdfOpener, useCompanyName } from './detail/parts.jsx';
import { InstallBadge } from './AlarmAccountCard.jsx';
import { withdrawNotice, withdrawnText } from './withdrawn.js';
import './ct-admin.css';
import './ct-account.css';

// "Alarm monitoring" card on the lot page. What it shows follows the lot's
// closing flag and its current contract (GET /api/lots/:id → `contract`, the
// summary from metrics.contractSummary, with `actions` saying which buttons
// the server will accept):
//   not closed → closing date + Mark closed (& prepare agreement)
//   closed, no contract → Prepare agreement, Change date, Reopen lot
//   draft → Edit / Preview / Send / Delete
//   sent → per-signer status, Resend / Refresh / Void (+ Sign now in person)
//   declined / voided → reason + Prepare a new agreement
//   package missing → set the package by hand
//   awaiting payment → documents, invite status, Resend invite, payment link
//   active / past due / unpaid → numbers, reminder + invoice toggles
//   cancelled → documents + Prepare a new agreement (restart / new owner)
//   with a contract → "Lot closing": Mark closed (an agreement prepared
//     before closing) or Change date, and Reopen lot while the agreement is
//     a draft or its envelope was declined / voided (the server refuses it
//     once one is out for signing or signed)
//   always → last 5 events and a link to the full contract
//
// Status words, the one-line summary and the next steps use the contract
// page's language (bits.jsx CONTRACT_STATUS_META, detail/nextAction.js
// statusLine); the steps that need the contract page (start again, the pay
// link, monitoring live, countersigning) link to it and open there. While an
// agreement is out for signature or waiting for payment the card re-reads
// the lot every 60 s while the page is visible (useAutoRefresh); the
// refresh icon asks DocuSign directly (RefreshButton, §9).
//
// Package names, today's prices and the tax label come from the configured
// packages (the `alarm` settings block the lot page passes, else the shared
// usePricingConfig read) and from the contract's own pricing snapshot — never
// from the code defaults. Confirmations (reopen, void, delete, send reminder)
// are ActionDialog instances, not window.confirm / prompt.
// Contract states in which the server lets a lot be reopened
// (services/contracts/status.js canReopenLot; with no contract it always can).
const REOPENABLE = ['draft', 'declined', 'voided'];

export function ShieldIcon({ size = 18 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z" />
    </svg>
  );
}

function Field({ label, children }) {
  return (
    <div>
      <div className="ct-label">{label}</div>
      <div>{children}</div>
    </div>
  );
}

// DocuSign envelope status as a chip tone (the label comes from ENVELOPE_META).
const ENVELOPE_TONE = { created: 'neutral', sent: 'info', delivered: 'info', completed: 'ok', declined: 'err', voided: 'muted' };

// How the clients sign, in the contract page's words (OverviewTab). The lot
// summary does not say who emails the links (the app or DocuSign), so the
// remote wording names neither.
const MODE_TEXT = { remote: 'Remote, from a link', in_person: 'In person, on this device', paper: 'On paper' };

// ContractEvent.type → [label, icon, tone]. The label is the fallback when an
// event carries no message and the small tag under each line; the tone
// colours the icon (ok / err / warn / primary). Mirrors
// server/src/models/ContractEvent.js CONTRACT_EVENT_TYPES, v2 types included.
export const EVENT_META = {
  created: ['Agreement prepared', 'file'],
  updated: ['Updated', 'edit'],
  sent: ['Sent for signature', 'send'],
  resent: ['Signing email resent', 'send'],
  delivered: ['Opened by a signer', 'mail'],
  recipient_signed: ['Signer signed', 'pen'],
  completed: ['Agreement completed', 'check', 'ok'],
  declined: ['Declined', 'x', 'err'],
  voided: ['Envelope voided', 'x', 'warn'],
  regenerated: ['New agreement prepared', 'file'],
  paper_signed: ['Paper copy recorded', 'pen', 'ok'],
  documents_stored: ['Documents stored', 'file'],
  document_uploaded: ['Document uploaded', 'upload'],
  package_set: ['Package set', 'tag'],
  package_missing: ['Package missing', 'alert', 'err'],
  invite_sent: ['Portal invite sent', 'mail'],
  portal_login: ['Portal login', 'user'],
  password_set: ['Portal password set', 'lock'],
  checkout_started: ['Checkout started', 'card'],
  checkout_completed: ['Checkout completed', 'card', 'ok'],
  checkout_expired: ['Checkout expired', 'card', 'warn'],
  subscription_status: ['Subscription status changed', 'card'],
  activated: ['Monitoring activated', 'check', 'ok'],
  payment_succeeded: ['Payment received', 'card', 'ok'],
  payment_failed: ['Payment failed', 'card', 'err'],
  payment_refunded: ['Payment refunded', 'card', 'warn'],
  reminder_sent: ['Payment reminder sent', 'bell'],
  card_expiry_notice: ['Card expiry notice sent', 'card', 'warn'],
  nudge_sent: ['Payment set-up nudge sent', 'bell'],
  invoice_emailed: ['Receipt emailed', 'mail'],
  email_sent: ['Email sent', 'mail'],
  email_failed: ['Email failed', 'mail', 'err'],
  canceled: ['Monitoring cancelled', 'x', 'err'],
  reconcile_fix: ['Stripe sync correction', 'refresh', 'warn'],
  admin_action: ['Staff action', 'user'],
  alert: ['Alert', 'alert', 'err'],
  note: ['Note', 'edit'],
  // v2: alarm account, codes, documents, pay link
  account_assigned: ['Account number assigned', 'hash', 'primary'],
  codes_generated: ['Panel codes generated', 'key', 'primary'],
  codes_regenerated: ['Panel codes regenerated', 'key', 'warn'],
  codes_viewed: ['Panel codes revealed', 'eye', 'warn'],
  document_generated: ['Document generated', 'file', 'primary'],
  paylink_sent: ['Payment link sent', 'link', 'primary'],
  system_updated: ['Alarm account updated', 'sliders'],
  installed: ['System installed', 'tool', 'ok'],
  welcome_packet_sent: ['Welcome packet sent', 'packet', 'ok'],
  settings_changed: ['Monitoring settings changed', 'sliders'],
};

const EVENT_ICONS = {
  file: (
    <>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5" />
    </>
  ),
  edit: <path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" />,
  send: (
    <>
      <path d="M22 2L11 13" />
      <path d="M22 2l-7 20-4-9-9-4z" />
    </>
  ),
  mail: (
    <>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="M3 7l9 6 9-6" />
    </>
  ),
  pen: <path d="M3 21l3.5-.9L19 7.6a2 2 0 0 0 0-2.8l-.8-.8a2 2 0 0 0-2.8 0L3.9 16.5z" />,
  check: <path d="M20 6L9 17l-5-5" />,
  x: <path d="M18 6L6 18M6 6l12 12" />,
  upload: (
    <>
      <path d="M12 15V3" />
      <path d="M7 8l5-5 5 5" />
      <path d="M4 21h16" />
    </>
  ),
  tag: (
    <>
      <path d="M20.6 13.4L13.4 20.6a2 2 0 0 1-2.8 0L2 12V2h10l8.6 8.6a2 2 0 0 1 0 2.8z" />
      <circle cx="7" cy="7" r="1.5" />
    </>
  ),
  alert: (
    <>
      <path d="M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
      <path d="M12 9v4M12 17h.01" />
    </>
  ),
  user: (
    <>
      <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
      <circle cx="12" cy="7" r="4" />
    </>
  ),
  lock: (
    <>
      <rect x="4" y="11" width="16" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </>
  ),
  card: (
    <>
      <rect x="2" y="5" width="20" height="14" rx="2" />
      <path d="M2 10h20M6 15h4" />
    </>
  ),
  bell: (
    <>
      <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
      <path d="M13.7 21a2 2 0 0 1-3.4 0" />
    </>
  ),
  refresh: (
    <>
      <path d="M21 12a9 9 0 1 1-2.6-6.4" />
      <path d="M21 3v6h-6" />
    </>
  ),
  hash: <path d="M4 9h16M4 15h16M10 3L8 21M16 3l-2 18" />,
  key: (
    <>
      <circle cx="7.5" cy="15.5" r="4.5" />
      <path d="M10.7 12.3L21 2M16 7l3 3M13 10l3 3" />
    </>
  ),
  eye: (
    <>
      <path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  link: (
    <>
      <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" />
      <path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" />
    </>
  ),
  sliders: (
    <>
      <path d="M4 6h8M16 6h4M4 12h2M10 12h10M4 18h10M18 18h2" />
      <circle cx="14" cy="6" r="2" />
      <circle cx="8" cy="12" r="2" />
      <circle cx="16" cy="18" r="2" />
    </>
  ),
  tool: <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />,
  packet: (
    <>
      <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
      <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
    </>
  ),
};

export function EventIcon({ name, size = 14 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {EVENT_ICONS[name] || EVENT_ICONS.file}
    </svg>
  );
}

export const eventLabel = (type) => (EVENT_META[type] ? EVENT_META[type][0] : String(type || '').replace(/_/g, ' '));

// custom: the agreement is a custom client's (fmt.js eventMeta words).
export function EventList({ events, tz, limit, custom = false }) {
  const list = limit ? (events || []).slice(0, limit) : events || [];
  if (!list.length) return <div className="muted" style={{ fontSize: 13 }}>No history yet.</div>;
  return (
    <div className="ct-events">
      {list.map((e) => {
        // fmt.js eventMeta: the label, icon and tone of every event type
        // (and of the kinds inside email_sent / admin_action / portal_request).
        const { label, icon, tone } = eventMeta(e, { custom });
        return (
          <div key={e._id} className="timeline-item">
            <span className={`ct-event-icon${tone ? ` is-${tone}` : ''}`} aria-hidden="true">
              <EventIcon name={icon} />
            </span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div className="ct-event-msg">{eventMessage(e, { custom }) || label}</div>
              <div className="ct-event-meta">
                {whenText(e.createdAt, tz)} · {EVENT_ACTOR_LABEL[e.actor] || e.actor}
                {e.actorName ? ` (${e.actorName})` : ''} · <span className="ct-event-type">{label}</span>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export default function LotContractCard({ lot, contract, alarm, tz, onChanged }) {
  const c = contract;
  const navigate = useNavigate();
  // Steps that live on the contract page open there (its dialogs).
  const openOnPage = (open) => navigate(`/contracts/${c._id}`, { state: { open } });
  const closing = lot.closing || {};
  const [closingDate, setClosingDate] = useState(todayInput());
  // 'YYYY-MM-DD' while the closing date is being changed, else null.
  const [newDate, setNewDate] = useState(null);
  // Change date gets the focus back when its editor closes.
  const changeBtnRef = useRef(null);
  const focusChange = useRef(false);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  // The message is a warning, not a success (a void whose email did not go out).
  const [msgWarn, setMsgWarn] = useState(false);
  const canManage = useAuth().can('monitoring', 'manager');
  const [consentUrl, setConsentUrl] = useState('');
  const [modal, setModal] = useState(false);
  const [pkg, setPkg] = useState({ package: '', note: '' });
  const [payLink, setPayLink] = useState('');
  const company = useCompanyName();
  // The confirm dialog that is open: { kind: 'reopen' | 'void' | 'delete' | 'reminder' }.
  const [dialog, setDialog] = useState(null);
  // Configured packages + tax: the lot page's settings block when it has
  // them, else the shared (cached) read; defaults until either answers.
  const sharedPricing = usePricingConfig();
  const ownPricing = useMemo(() => (alarm && Array.isArray(alarm.packages) && alarm.packages.length ? pricingFromAlarm(alarm) : null), [alarm]);
  const pricing = ownPricing || sharedPricing;

  useEffect(() => {
    if (newDate == null && focusChange.current) {
      focusChange.current = false;
      if (changeBtnRef.current) changeBtnRef.current.focus();
    }
  }, [newDate]);
  // Re-read while something can change without a click here (a signer, a
  // payment), and never while a dialog is open.
  useAutoRefresh(() => onChanged(), 60000, { enabled: Boolean(c) && ['sent', 'awaiting_payment'].includes(c.status) && !modal && !dialog });

  async function act(kind, fn, okMsg) {
    setBusy(kind);
    setMsg('');
    setMsgWarn(false);
    setConsentUrl('');
    try {
      const r = await fn();
      const text = typeof okMsg === 'function' ? okMsg(r) : okMsg;
      if (text) setMsg(text);
      await onChanged();
      return r;
    } catch (e) {
      setMsg(`Error: ${staffErr(e)}`);
      setConsentUrl((e.data && e.data.consentUrl) || '');
      return null;
    } finally {
      setBusy('');
    }
  }

  const post = (path, body) => api.post(`/api/contracts/${c._id}/${path}`, body || {});

  // --- closing -------------------------------------------------------------
  async function markClosed(prepare) {
    const r = await act('close', () => api.post(`/api/lots/${lot._id}/closing`, { closed: true, closingDate }), 'Lot marked closed.');
    if (r && prepare) setModal(true);
  }
  const reopen = () => setDialog({ kind: 'reopen' });
  // A closed lot's closing date (POST /closing with closed: true again).
  const savedDate = toDateInput(closing.closingDate);
  const startChangeDate = () => setNewDate(savedDate || todayInput());
  function closeDateEditor() {
    focusChange.current = true;
    setNewDate(null);
  }
  async function changeDate() {
    if (!newDate || newDate === savedDate) return;
    const r = await act('date', () => api.post(`/api/lots/${lot._id}/closing`, { closed: true, closingDate: newDate }), 'Closing date changed.');
    if (r) closeDateEditor();
  }

  // --- envelope ------------------------------------------------------------
  function resend() {
    act('resend', () => post('resend'), c.envelope && c.envelope.delivery === 'app' ? 'The signing email was sent again.' : 'DocuSign emailed the current signer again.');
  }
  const voidIt = () => setDialog({ kind: 'void' });
  const del = () => setDialog({ kind: 'delete' });
  // The open ActionDialog's request (same calls and messages as the old
  // window.confirm / prompt flow); the dialog closes whatever the outcome and
  // the card's message line shows the result.
  async function confirmDialog(values) {
    const dlg = dialog;
    if (!dlg) return;
    if (dlg.kind === 'reopen') await act('reopen', () => api.post(`/api/lots/${lot._id}/closing`, { closed: false }), 'Lot reopened.');
    else if (dlg.kind === 'void') {
      if (!values.reason) return setMsg('Error: Enter the reason. It stays internal.');
      // How the clients hear of it depends on the delivery (A3, withdrawn.js).
      await act('void', () => post('void', { reason: values.reason.slice(0, 200) }), (r) => {
        const w = withdrawnText(r && r.withdrawn, { canManage });
        setMsgWarn(w.tone === 'warn');
        return `Agreement voided. The clients can no longer sign it. ${w.text}`.trim();
      });
    } else if (dlg.kind === 'delete') await act('delete', () => api.del(`/api/contracts/${c._id}`), 'Draft deleted.');
    else if (dlg.kind === 'reminder') await act('reminder', () => post('send-reminder'), 'Reminder sent.');
    setDialog(null);
  }
  function dialogProps(dlg) {
    if (dlg.kind === 'reopen') return { title: 'Reopen this lot?', intro: 'The closing date is cleared.', confirmLabel: 'Reopen lot', busyLabel: 'Reopening…' };
    if (dlg.kind === 'void') {
      return {
        title: `Void ${c.number}?`,
        intro: `The clients can no longer sign it. ${withdrawNotice(c, company)} The reason you type here stays internal.`,
        fields: [{ key: 'reason', label: 'Reason (staff only, up to 200 characters)', type: 'textarea', required: true, placeholder: 'For example: wrong plan, a corrected agreement follows' }],
        confirmLabel: 'Void the agreement',
        busyLabel: 'Voiding…',
        danger: true,
      };
    }
    if (dlg.kind === 'delete') return { title: `Delete draft ${c.number}?`, intro: 'This cannot be undone.', confirmLabel: 'Delete draft', busyLabel: 'Deleting…', danger: true };
    return { title: 'Send the payment reminder now?', intro: 'Email the purchasers their upcoming payment reminder now?', confirmLabel: 'Send reminder', busyLabel: 'Sending…' };
  }
  function signNow(recipientId) {
    act('sign', () => post('signing-view', { recipientId }), null).then((r) => {
      // DocuSign brings the signer back to /contracts/:id/signing-return.
      if (r && r.url) window.location.href = r.url;
    });
  }
  function preview() {
    setMsg('');
    pdfOpener(`/api/contracts/${c._id}/agreement-preview.pdf`).catch((e) => setMsg(`Error: ${staffErr(e)}`));
  }

  // --- after signing -------------------------------------------------------
  function setPackage(e) {
    e.preventDefault();
    if (!pkg.package) return setMsg('Error: Choose a package.');
    if (!pkg.note.trim()) return setMsg('Error: Add a note saying how the package was confirmed.');
    act('package', () => post('set-package', { package: pkg.package, note: pkg.note.trim() }), 'Package set. The welcome email goes out now.').then(
      (r) => r && setPkg({ package: '', note: '' })
    );
  }
  function resendInvite() {
    act('invite', () => post('resend-invite'), (r) => {
      const n = r && r.invite ? r.invite.sent : 0;
      return n ? `Invite sent to ${plural(n, 'purchaser')}.` : 'Invite sent.';
    });
  }
  async function copyPayLink() {
    const r = await act('link', () => post('payment-link'), null);
    if (!r || !r.url) return;
    const ok = await copyText(r.url);
    setPayLink(ok ? '' : r.url);
    setMsg(ok ? 'Payment page link copied. The client signs in to the portal to pay.' : 'Copy the payment page link below.');
  }
  function toggle(field, enabled) {
    act(field, () => api.patch(`/api/contracts/${c._id}`, { [field]: { enabled } }), null);
  }
  const sendReminder = () => setDialog({ kind: 'reminder' });
  async function download(kind, name) {
    setMsg('');
    try {
      await downloadFile(`/api/contracts/${c._id}/documents/${kind}`, name);
    } catch (e) {
      setMsg(`Error: ${staffErr(e)}`);
    }
  }

  // --- render --------------------------------------------------------------
  const modalEl = modal && (
    <ContractSendModal
      lot={lot}
      contract={c && c.status === 'draft' ? c : null}
      alarm={alarm}
      onClose={() => setModal(false)}
      onSaved={(detail, { close, sent } = {}) => {
        // Full reload: the dialog may have saved purchasers / model to the lot.
        onChanged({ full: true });
        if (close) setModal(false);
        if (sent) {
          setMsg(detail && detail.contract && detail.contract.status === 'sent' ? 'Sent for signature. DocuSign is checked every 5 minutes.' : 'Signed agreement recorded.');
        } else if (close) setMsg('Draft saved.');
      }}
    />
  );

  const closedLine = closing.closed && (
    <div className="muted" style={{ fontSize: 13 }}>
      Closed {fmtDay(closing.closingDate)}
      {closing.closedBy ? ` · marked by ${closing.closedBy}` : ''}
    </div>
  );

  const message = (msg || consentUrl) && (
    <div className={msg.startsWith('Error') ? 'error' : msgWarn ? 'ct-strip warn' : 'success'} style={{ marginTop: 8 }}>
      {msg}
      {consentUrl && (
        <>
          {' '}
          <a href={consentUrl} target="_blank" rel="noreferrer">
            Grant DocuSign consent
          </a>
          .
        </>
      )}
      {payLink && (
        <input readOnly value={payLink} onFocus={(e) => e.target.select()} style={{ marginTop: 6 }} aria-label="Payment page link" />
      )}
    </div>
  );

  // Today's configured prices, e.g. "Basic Monitoring $24.99 or Smart
  // Monitoring $32.99 a month + HST"; blank until Settings has answered.
  const pricesPhrase = packagesPhrase(pricing);

  // A closed lot's new closing date. Escape cancels; the focus goes to the
  // date when it opens and back to Change date when it closes.
  const dateEditor = newDate != null && (
    <div
      className="ct-actions"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !busy) {
          e.stopPropagation();
          closeDateEditor();
        }
      }}
    >
      <div style={{ minWidth: 170 }}>
        <label htmlFor="ct-closing-date-new">New closing date</label>
        <input id="ct-closing-date-new" type="date" value={newDate} autoFocus onChange={(e) => setNewDate(e.target.value)} />
      </div>
      <div style={{ alignSelf: 'flex-end', display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button className="secondary" onClick={changeDate} disabled={!!busy || !newDate || newDate === savedDate} title={newDate === savedDate ? 'Pick a different date to save' : undefined}>
          {busy === 'date' ? 'Saving…' : 'Save date'}
        </button>
        <button className="secondary small" onClick={closeDateEditor} disabled={!!busy}>
          Cancel
        </button>
      </div>
    </div>
  );
  const changeDateButton = (
    <button ref={changeBtnRef} className="secondary small" onClick={startChangeDate} disabled={!!busy}>
      Change date
    </button>
  );

  // With a contract: the lot's closing under it (the server takes Mark
  // closed and a new date whatever the contract). Reopen only where the
  // server allows it (REOPENABLE), so a lot marked closed under a draft can
  // be reopened without deleting the draft.
  const closingSection = c && (
    <div className="ct-section">
      <div className="ct-label">Lot closing</div>
      {closing.closed ? (
        newDate != null ? (
          dateEditor
        ) : (
          <div className="ct-actions" style={{ marginTop: 4 }}>
            {closedLine}
            {changeDateButton}
            {REOPENABLE.includes(c.status) && (
              <button className="secondary small" onClick={reopen} disabled={!!busy}>
                Reopen lot
              </button>
            )}
          </div>
        )
      ) : (
        <>
          <div className="muted" style={{ fontSize: 13 }}>
            Not closed yet. Mark the lot closed when the home closes.
          </div>
          <div className="ct-actions">
            <div style={{ minWidth: 170 }}>
              <label htmlFor="ct-closing-date">Closing date</label>
              <input id="ct-closing-date" type="date" value={closingDate} onChange={(e) => setClosingDate(e.target.value)} />
            </div>
            <div style={{ alignSelf: 'flex-end' }}>
              <button className="secondary" onClick={() => markClosed(false)} disabled={!!busy || !closingDate}>
                {busy === 'close' ? 'Saving…' : 'Mark closed'}
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );

  let body;
  if (!c) {
    body = !closing.closed ? (
      <>
        <p className="muted" style={{ fontSize: 13, margin: '4px 0 8px' }}>
          When the home closes, mark the lot closed to prepare the purchasers’ alarm monitoring agreement{pricesPhrase ? ` (${pricesPhrase})` : ''}.
        </p>
        <div className="ct-actions">
          <div style={{ minWidth: 170 }}>
            <label htmlFor="ct-closing-date">Closing date</label>
            <input id="ct-closing-date" type="date" value={closingDate} onChange={(e) => setClosingDate(e.target.value)} />
          </div>
          <div style={{ alignSelf: 'flex-end', display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button className="secondary" onClick={() => markClosed(false)} disabled={!!busy || !closingDate}>
              {busy === 'close' ? 'Saving…' : 'Mark closed'}
            </button>
            <button onClick={() => markClosed(true)} disabled={!!busy || !closingDate}>
              Mark closed &amp; prepare agreement
            </button>
            {alarm && alarm.requireClosedLot === false && (lot.buyers || []).some((b) => b && b.name) && (
              <button
                className="secondary"
                onClick={() => setModal(true)}
                disabled={!!busy}
                title="Monitoring settings do not require a closed lot: start the agreement now, e.g. after a booked appointment"
              >
                Prepare agreement without closing
              </button>
            )}
          </div>
        </div>
      </>
    ) : (
      <>
        {closedLine}
        <p className="muted" style={{ fontSize: 13, margin: '6px 0 0' }}>
          No monitoring agreement yet.
        </p>
        {newDate != null ? (
          dateEditor
        ) : (
          <div className="ct-actions">
            <button onClick={() => setModal(true)} disabled={!!busy}>
              Prepare agreement
            </button>
            {changeDateButton}
            <button className="secondary small" onClick={reopen} disabled={!!busy}>
              Reopen lot
            </button>
          </div>
        )}
      </>
    );
  } else {
    const a = c.actions || {};
    const b = c.billing || {};
    const g = c.globals || {};
    const signers = (c.purchasers || []).filter((p) => p.signs !== false);
    const status = c.status;

    const head = (
      <div className="ct-kv">
        <Field label="Agreement">
          <Link to={`/contracts/${c._id}`}>{c.number}</Link>
        </Field>
        <Field label="Signing">{MODE_TEXT[c.signingMode] || c.signingMode}</Field>
        <Field label="Package">{c.package ? packageLine(c, pricing) : <span className="muted">chosen when signing</span>}</Field>
        {c.alarm && (c.alarm.accountNumber || c.alarm.installationStatus) && (
          <Field label="Monitoring account">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {c.alarm.accountNumber ? <span className="ct-acct-chip">{c.alarm.accountNumber}</span> : <span className="muted">not assigned yet</span>}
              {/* The install state matters once there is an account to install. */}
              {(c.alarm.accountNumber || (c.alarm.installationStatus && c.alarm.installationStatus !== 'pending')) && (
                <InstallBadge status={c.alarm.installationStatus} />
              )}
              {c.alarm.installedOn ? <span className="muted" style={{ fontSize: 12 }}>{fmtDay(c.alarm.installedOn)}</span> : null}
            </span>
          </Field>
        )}
        {closing.closed && <Field label="Closing">{fmtDay(closing.closingDate)}</Field>}
        {c.signedAt && <Field label="Signed">{dayText(c.signedAt, tz)}</Field>}
      </div>
    );

    const signerList = (
      <div>
        {(c.purchasers || []).map((p, i) => (
          <div key={`${p.role}-${i}`} className="ct-signer">
            <span className="ct-step">{i + 1}</span>
            <div style={{ flex: 1, minWidth: 160 }}>
              <strong>{p.name || '—'}</strong> <span className="muted">· {ROLE_LABEL[p.role] || p.role}</span>
              <div className="muted" style={{ fontSize: 12 }}>
                {p.email || 'no email'}
                {p.signs === false ? ' · does not sign' : ''}
              </div>
              {p.signedAt && p.signStatus !== 'declined' && (
                <div className="muted" style={{ fontSize: 12 }}>
                  Signed {c.signingMode === 'paper' ? dayText(p.signedAt, tz) : whenText(p.signedAt, tz)}
                </div>
              )}
            </div>
            {p.signs !== false && (
              <SignerChip status={p.signStatus} inPerson={c.signingMode === 'in_person' || Boolean(p.inPerson)} delivery={(c.envelope && c.envelope.delivery) || ''} />
            )}
            {status === 'sent' && a.signing_view && p.inPerson && !['signed', 'completed', 'declined'].includes(p.signStatus) && (
              <button className="small" onClick={() => signNow(p.recipientId)} disabled={!!busy}>
                {busy === 'sign' ? 'Opening…' : 'Sign now'}
              </button>
            )}
          </div>
        ))}
      </div>
    );

    if (status === 'draft') {
      body = (
        <>
          {head}
          {signerList}
          <div className="ct-actions">
            {(a.edit || a.send || a.manual_signed) && (
              <button onClick={() => setModal(true)} disabled={!!busy}>
                {c.signingMode === 'paper' ? 'Record signed copy' : 'Review and send'}
              </button>
            )}
            {c.signingMode !== 'paper' && (
              <button className="secondary" onClick={preview} disabled={!!busy}>
                Preview the agreement
              </button>
            )}
            <div style={{ flex: 1 }} />
            {a.delete && (
              <button className="secondary small ct-quiet-danger" onClick={del} disabled={!!busy}>
                Delete draft
              </button>
            )}
          </div>
        </>
      );
    } else if (status === 'sent') {
      const e = c.envelope || {};
      body = (
        <>
          {head}
          <div style={{ display: 'flex', columnGap: 16, rowGap: 4, alignItems: 'center', fontSize: 13, flexWrap: 'wrap' }}>
            <span style={{ display: 'inline-flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <span>DocuSign</span>
              {e.status && <StatusChip tone={ENVELOPE_TONE[e.status] || 'neutral'}>{(ENVELOPE_META[e.status] || {}).label || e.status}</StatusChip>}
              {e.sentAt && <span className="muted">{e.status === 'sent' ? '' : 'sent '}{whenText(e.sentAt, tz)}</span>}
            </span>
            {e.lastSyncedAt && (
              <span className="muted" style={{ whiteSpace: 'nowrap' }}>
                Last checked {whenText(e.lastSyncedAt, tz)}
              </span>
            )}
          </div>
          {signerList}
          <div className="ct-actions">
            {a.countersign && (
              <button onClick={() => navigate(`/contracts/${c._id}`)} disabled={!!busy} title="Countersigning opens from the contract page">
                Countersign on the contract page
              </button>
            )}
            {a.resend && c.signingMode !== 'in_person' && (
              <button className="secondary" onClick={resend} disabled={!!busy}>
                {busy === 'resend' ? 'Sending…' : 'Resend the signing email'}
              </button>
            )}
            <div style={{ flex: 1 }} />
            {a.void && (
              <button className="secondary small ct-quiet-danger" onClick={voidIt} disabled={!!busy}>
                Void…
              </button>
            )}
          </div>
        </>
      );
    } else if (status === 'declined' || status === 'voided') {
      const e = c.envelope || {};
      const reason = status === 'declined' ? e.declinedReason : e.voidedReason;
      body = (
        <>
          {head}
          <div className="ct-strip">
            <strong>{status === 'declined' ? 'Declined.' : 'Voided.'}</strong>
            {reason ? ` Reason: ${sentence(reason)}` : ''}
          </div>
          {signerList}
          {a.regenerate && (
            <div className="ct-actions">
              <button onClick={() => openOnPage('start_again')} disabled={!!busy}>
                Start again
              </button>
            </div>
          )}
        </>
      );
    } else {
      // Signed: awaiting payment, billing, or cancelled.
      const docs = c.documents || [];
      const has = (kind) => docs.some((d) => d.kind === kind);
      const portal = c.portal || {};
      const inviteLine = portal.invitedAt
        ? `Invited ${whenText(portal.invitedAt, tz)}${portal.inviteCount > 1 ? ` (${portal.inviteCount} times)` : ''} · ${
            portal.firstLoginAt ? `first login ${whenText(portal.firstLoginAt, tz)}` : 'not logged in yet'
          }`
        : 'Portal invite not sent yet';
      const billingLive = ['active', 'past_due', 'unpaid'].includes(status);

      body = (
        <>
          {head}
          {c.needsAttention === 'package_missing' && (
            <form className="ct-strip" onSubmit={setPackage}>
              <strong>Signed without a package.</strong> DocuSign returned no package choice, so payment is on hold. Confirm the package
              with the homeowner, then set it here.
              <div className="row" style={{ marginTop: 8, alignItems: 'flex-end' }}>
                <div style={{ maxWidth: 220 }}>
                  <label htmlFor="ct-lot-set-package">Package</label>
                  <select id="ct-lot-set-package" value={pkg.package} onChange={(e) => setPkg({ ...pkg, package: e.target.value })}>
                    <option value="">Choose…</option>
                    {packageOptions(pricing, c.package).map((o) => (
                      <option key={o.key} value={o.key}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div style={{ flex: 2 }}>
                  <label>Note (required)</label>
                  <input value={pkg.note} placeholder="e.g. confirmed Smart by phone with the buyer" onChange={(e) => setPkg({ ...pkg, note: e.target.value })} />
                </div>
                <div style={{ flex: '0 0 auto', minWidth: 0 }}>
                  <button type="submit" disabled={!!busy || !a.set_package}>
                    {busy === 'package' ? 'Saving…' : 'Set package'}
                  </button>
                </div>
              </div>
            </form>
          )}

          {status === 'past_due' || status === 'unpaid' ? (
            <div className="ct-strip">
              <strong>{status === 'unpaid' ? 'Unpaid: Stripe stopped retrying.' : 'Payment failed.'}</strong>{' '}
              {b.lastFailureMessage ? `${sentence(b.lastFailureMessage)} ` : ''}
              {b.missedCount ? `${plural(b.missedCount, 'missed payment')}, ${fmtMoney(b.missedOpenCents)} outstanding.` : ''}
              {b.nextPaymentAttempt ? ` ${sentence(`Next retry ${whenText(b.nextPaymentAttempt, tz)}`)}` : ''}
            </div>
          ) : null}

          {billingLive && (
            <div className="tiles ct-mini ct-pair-tiles">
              <Tile
                label="Next charge"
                value={b.cancelAtPeriodEnd ? 'Ends' : c.nextChargeAt ? fmtDayIn(c.nextChargeAt, tz) : '—'}
                hint={b.cancelAtPeriodEnd ? `cancels ${fmtDayIn(b.currentPeriodEnd, tz)}` : c.pricing ? fmtMoney(c.pricing.totalCents) : undefined}
              />
              <Tile label="Paid" value={fmtMoney(b.totalPaidCents) || '$0.00'} hint={plural(b.paidCount, 'payment')} accent={b.paidCount ? 'ok' : ''} />
              <Tile
                label="Missed"
                value={b.missedCount || 0}
                hint={b.missedCount ? `${fmtMoney(b.missedOpenCents)} open${b.consecutiveMissed > 1 ? ` · ${b.consecutiveMissed} in a row` : ''}` : 'none'}
                accent={b.missedCount ? 'err' : ''}
              />
              <Tile label="Months active" value={c.monthsActive ?? 0} hint={b.startedAt ? `since ${fmtDayIn(b.startedAt, tz)}` : undefined} />
            </div>
          )}

          {status === 'canceled' && (
            <div className="ct-strip">
              <strong>Monitoring cancelled.</strong> To restart it, or for a new owner, start again from this agreement (you can change the people
              before sending).
            </div>
          )}

          <div className="muted" style={{ fontSize: 13 }}>
            {inviteLine}
          </div>

          <div className="ct-actions">
            {status === 'awaiting_payment' && a.payment_link && !c.needsAttention && (
              <button onClick={() => openOnPage('send_pay_link')} disabled={!!busy}>
                Send pay link
              </button>
            )}
            {billingLive && a.monitoring_live && (
              <button onClick={() => openOnPage('monitoring_live')} disabled={!!busy}>
                Mark monitoring live
              </button>
            )}
            {status === 'canceled' && a.regenerate && (
              <button onClick={() => openOnPage('start_again')} disabled={!!busy}>
                Start again
              </button>
            )}
            {has('agreement_signed') && (
              <button className="secondary small" onClick={() => download('signed', `${c.number}-signed.pdf`)}>
                Signed agreement
              </button>
            )}
            {has('certificate') && (
              <button className="secondary small" onClick={() => download('certificate', `${c.number}-certificate.pdf`)}>
                Certificate
              </button>
            )}
            {a.resend_invite && (
              <button className="secondary small" onClick={resendInvite} disabled={!!busy}>
                {busy === 'invite' ? 'Sending…' : 'Resend invite'}
              </button>
            )}
            {a.payment_link && ['awaiting_payment', 'past_due', 'unpaid'].includes(status) && (
              <button className="secondary small" onClick={copyPayLink} disabled={!!busy} title="The portal payment page. The client signs in first.">
                Copy payment page link
              </button>
            )}
            {a.send_reminder && !b.cancelAtPeriodEnd && (
              <button className="secondary small" onClick={sendReminder} disabled={!!busy}>
                {busy === 'reminder' ? 'Sending…' : 'Send reminder now'}
              </button>
            )}
          </div>

          {(billingLive || status === 'awaiting_payment') && (
            <div className="ct-section">
              <label className="ct-check">
                <input
                  type="checkbox"
                  checked={c.reminders ? c.reminders.enabled !== false : true}
                  disabled={!!busy}
                  onChange={(e) => toggle('reminders', e.target.checked)}
                />
                Payment reminders before each charge
                {g.paymentRemindersEnabled === false && (
                  <span className="muted" style={{ fontWeight: 400, fontSize: 12 }}>
                    (global reminders are off in{' '}
                    <GuardedLink module="monitoring" level="manager" to="/contracts/settings?tab=reminders">
                      Alarm Monitoring settings
                    </GuardedLink>
                    )
                  </span>
                )}
              </label>
              <label className="ct-check">
                <input
                  type="checkbox"
                  checked={c.invoiceEmails ? c.invoiceEmails.enabled !== false : true}
                  disabled={!!busy}
                  onChange={(e) => toggle('invoiceEmails', e.target.checked)}
                />
                Email a receipt after each payment
                {g.autoSendInvoices === false && (
                  <span className="muted" style={{ fontWeight: 400, fontSize: 12 }}>
                    (automatic receipts are off in{' '}
                    <GuardedLink module="monitoring" level="manager" to="/contracts/settings?tab=reminders">
                      Alarm Monitoring settings
                    </GuardedLink>
                    )
                  </span>
                )}
              </label>
            </div>
          )}
        </>
      );
    }
    body = (
      <>
        {body}
        {closingSection}
      </>
    );
  }

  return (
    <div className="card">
      <div className="ct-head">
        <h2>
          <ShieldIcon /> Alarm monitoring
        </h2>
        {c && <ContractStatusChip status={c.status} />}
        {c && c.needsAttention === 'package_missing' && <StatusChip tone="err">Plan not set</StatusChip>}
        {/* The account number and install state show once, in the
            "Monitoring account" field below. */}
        {!c && closing.closed && <StatusChip tone="muted">Lot closed</StatusChip>}
        <div style={{ flex: 1 }} />
        {c && (c.actions || {}).refresh && (
          <RefreshButton
            contractId={c._id}
            lastCheckedAt={(c.envelope && c.envelope.lastSyncedAt) || null}
            envelopeStatus={(c.envelope && c.envelope.status) || ''}
            tz={tz}
            variant="compact"
            onRefreshed={() => onChanged()}
          />
        )}
        {c && (
          <Link to={`/contracts/${c._id}`} className="btn-link">
            View full contract
          </Link>
        )}
      </div>
      {c && <p className="ct-lot-status-line">{statusLine({ contract: c, history: [], nextChargeAt: c.nextChargeAt }, tz)}</p>}
      {body}
      {message}
      {c && (
        <div className="ct-section">
          <div className="ct-label" style={{ marginBottom: 4 }}>
            Recent contract activity
          </div>
          <EventList events={c.events} tz={tz} limit={5} />
        </div>
      )}
      {modalEl}
      {dialog && <ActionDialog key={dialog.kind} {...dialogProps(dialog)} busy={!!busy} onConfirm={confirmDialog} onClose={() => !busy && setDialog(null)} />}
    </div>
  );
}
