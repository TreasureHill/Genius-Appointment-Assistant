import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { canAccess } from '../access.js';
import { useAuth } from '../auth.jsx';
import { useTimezone } from '../timezone.jsx';
import MonitoringNav from '../components/contracts/MonitoringNav.jsx';
import ContractSendModal from '../components/contracts/ContractSendModal.jsx';
import AlarmAccountCard, { downloadDocument } from '../components/contracts/AlarmAccountCard.jsx';
import useAutoRefresh from '../components/contracts/useAutoRefresh.js';
import { copyText, dayText, dollars, plural, sentence, todayInput } from '../components/contracts/fmt.js';
import { staffErr } from '../components/contracts/detail/errors.js';
import ContractHeader from '../components/contracts/detail/ContractHeader.jsx';
import ContractBanners from '../components/contracts/detail/ContractBanners.jsx';
import OverviewTab from '../components/contracts/detail/OverviewTab.jsx';
import BillingTab from '../components/contracts/detail/BillingTab.jsx';
import SetupPanel from '../components/contracts/detail/SetupPanel.jsx';
import DocumentsTab from '../components/contracts/detail/DocumentsTab.jsx';
import ActivityTab from '../components/contracts/detail/ActivityTab.jsx';
import CancelDialog, { emailState } from '../components/contracts/detail/CancelDialog.jsx';
import { emailProblemText } from '../components/contracts/emailProblem.js';
import { withdrawNotice, withdrawnText } from '../components/contracts/withdrawn.js';
import StartAgainDialog from '../components/contracts/detail/StartAgainDialog.jsx';
import { FormDialog, Notice, TabBar, fieldErrors, pdfOpener, useCompanyName } from '../components/contracts/detail/parts.jsx';
import { openCancelRequest, primaryAction } from '../components/contracts/detail/nextAction.js';

// One monitoring agreement (docs/clients-portal-design.md §10): a header with
// the household, the property, the status and ONE primary next action (plus
// a More menu and the DocuSign / Stripe check), banners for what needs
// attention, then five sections as tabs: Overview, Billing, Monitoring
// setup, Documents, Activity. Every action endpoint answers with the same
// payload as GET /:id, so the page replaces its state with the answer; the
// setup endpoints answer with the setup view, so the page re-reads.
//
// The page re-reads every 60 s while it is on screen (and when the tab gets
// the focus back), except while a dialog or the send form is open. Only the
// open tab is mounted: the audited setup read (GET /:id/setup) happens only
// when the Monitoring setup tab is opened. ?tab= keeps the open tab in the
// address, so a reload or a shared link opens the same section.
//
// Never shown, logged or put in a URL here: codes, PINs, phrases, tokens.

// Dialogs another page may ask for on arrival (router state `open`).
const OPEN_ON_ARRIVAL = ['start_again', 'send_pay_link', 'monitoring_live'];

const TABS = [
  { key: 'overview', label: 'Overview' },
  { key: 'billing', label: 'Billing' },
  { key: 'setup', label: 'Monitoring setup' },
  { key: 'documents', label: 'Documents' },
  { key: 'activity', label: 'Activity' },
];
const TAB_KEYS = TABS.map((t) => t.key);

// "YYYY-MM-DD" of a moment in the office time zone (a date field's value).
function dayInputIn(d, tz) {
  const date = d ? new Date(d) : null;
  if (!date || Number.isNaN(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

// The setup facts that change what the setup tab shows: when one moves, the
// setup view is read again (the read is audited, so not on every re-read).
// The page never gets the notes themselves (R2-03): notesMark changes with
// them. A call list saved in the alarm card moves contactsUpdatedAt (R4-03).
function setupVersion(c) {
  const alarm = (c && c.alarm) || {};
  const s = alarm.setup || {};
  return JSON.stringify([s.status, s.contactsUpdatedAt, s.codesUpdatedAt, s.pendingSync, s.purgedAt, alarm.codesVersion, s.submittedAt, s.syncedAt, s.hasNotes, s.notesMark]);
}

// "jane@example.com gets" / "jane@example.com and sam@example.com each get" (R4-14).
function emailsGet(emails, fallback) {
  if (!emails.length) return fallback;
  return emails.length === 1 ? `${emails[0]} gets` : `${emails.join(' and ')} each get`;
}

// The More menu: agreement-level actions only (billing, setup and document
// actions live in their tabs). The primary action is never repeated here.
function menuItems(d, primaryKey, onAction, { isAdmin = false } = {}) {
  const c = d.contract;
  const a = d.actions || {};
  const st = c.status;
  const signedLike = ['awaiting_payment', 'active', 'past_due', 'unpaid'].includes(st);
  const items = [];
  const add = (key, label, icon, extra = {}) => {
    if (key === primaryKey) return;
    items.push({ key, label, icon, onSelect: () => onAction(key), ...extra });
  };
  const divider = () => {
    if (items.length && !items[items.length - 1].divider) items.push({ key: `div-${items.length}`, divider: true });
  };

  if (st === 'draft' || st === 'sent') add('preview', 'Preview the agreement', 'eye', { hint: 'Opens the PDF in a new tab' });
  if (st === 'draft' && a.edit) add('edit', 'Edit the draft', 'pen');
  if (st === 'sent') {
    if (a.signing_view) add('sign_now', 'Continue signing on this device', 'pen');
    if (a.resend) add('resend', 'Resend the signing email', 'mail', { hint: 'To the person whose turn it is' });
    // A2: admins hand the company's signature to another staff user.
    if (a.change_countersigner && isAdmin && (d.config || {}).docusign !== false) {
      add('change_countersigner', 'Change who countersigns…', 'users', { hint: `Now: ${(c.companySigner && c.companySigner.name) || 'the representative named at sending'}` });
    }
  }
  if (signedLike || st === 'canceled') {
    if (a.monitoring_live) {
      if (st === 'canceled') add('monitoring_live', 'Record when monitoring started…', 'pulse', { hint: 'The real start date, for the late-start rule' });
      else add('monitoring_live', 'Mark monitoring live…', 'pulse');
    }
    if (a.cancel_email) add('cancel_email', 'Send the cancellation email again', 'mail');
    if (a.copy_received) add('copy_given', 'Copy given to the client…', 'file', { hint: 'Record the day they got the signed copy' });
    if (st === 'awaiting_payment' && a.payment_link && (d.modules || {}).paylink !== false) add('send_pay_link', 'Send the pay link…', 'send');
    if (a.resend_invite) add('resend_invite', 'Resend the welcome email', 'mail', { hint: 'Portal sign-in and the signed copy' });
  }

  divider();
  if (st === 'draft' && a.delete) add('delete', 'Delete the draft…', 'trash', { danger: true });
  if (st === 'sent') {
    if (a.void) add('void', 'Void the agreement…', 'stop', { danger: true, hint: 'Nobody can sign it any more' });
    if (a.cancel) add('withdraw_restart', 'Void and start again…', 'restart', { hint: 'Fix a wrong email, name or plan' });
  }
  if (signedLike && a.cancel) {
    const closeOut = st === 'awaiting_payment';
    if (primaryKey !== 'finish_cancel') add('cancel', closeOut ? 'Close out the agreement…' : 'Cancel the service…', 'stop', { danger: true });
    add('cancel_restart', closeOut ? 'Close out and start again…' : 'Cancel and start again…', 'restart', { hint: 'A new agreement for the same home' });
  }
  if (st === 'canceled' && a.cancel) add('finish_cancel', 'Finish the cancellation…', 'stop');
  if (a.regenerate) add('start_again', 'Start again…', 'restart', { hint: 'A new draft from this agreement' });
  if (items.length && items[items.length - 1].divider) items.pop();
  return items;
}

export default function ContractDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const openRef = useRef('');
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const { timezone: tz } = useTimezone();
  const { user, can, isAdmin } = useAuth();
  const canManage = can('monitoring', 'manager');
  const company = useCompanyName();

  const [d, setD] = useState(null);
  const [loadErr, setLoadErr] = useState('');
  const [reloadErr, setReloadErr] = useState('');
  const [busy, setBusy] = useState('');
  const [flash, setFlash] = useState(null); // {tone, text, consentUrl?, copyUrl?}
  const [dialog, setDialog] = useState(null); // {kind, ...}
  const [dlgErr, setDlgErr] = useState('');
  const [dlgFields, setDlgFields] = useState({});
  const [sendOpen, setSendOpen] = useState(false);
  const [requests, setRequests] = useState(null);
  const [notes, setNotes] = useState('');
  const [notesDirty, setNotesDirty] = useState(false);

  const tab = TAB_KEYS.includes(params.get('tab')) ? params.get('tab') : 'overview';
  const idRef = useRef(id);
  idRef.current = id;
  // Unsaved notes survive the re-reads that every action and the 60-second
  // refresh trigger.
  const notesDirtyRef = useRef(false);
  notesDirtyRef.current = notesDirty;
  // Each applied answer bumps the sequence; a re-read that started before an
  // action finished is dropped instead of putting older data back.
  const seqRef = useRef(0);

  const apply = useCallback((detail) => {
    if (!detail || !detail.contract || String(detail.contract._id) !== String(idRef.current)) return;
    seqRef.current += 1;
    setD(detail);
    setNotes((prev) => (notesDirtyRef.current ? prev : detail.contract.notes || ''));
  }, []);

  const load = useCallback(async () => {
    const seq = seqRef.current;
    const detail = await api.get(`/api/contracts/${id}`);
    if (seq === seqRef.current) apply(detail);
    return detail;
  }, [id, apply]);

  useEffect(() => {
    setD(null);
    setLoadErr('');
    setReloadErr('');
    setRequests(null);
    setDialog(null);
    setSendOpen(false);
    setNotesDirty(false);
    notesDirtyRef.current = false;
    setNotes('');
    load().catch((e) => setLoadErr(staffErr(e)));
  }, [load]);

  // A message handed over by the page we came from (Start again).
  useEffect(() => {
    const st = location.state || {};
    if (!st.flash && !st.open) return;
    if (st.flash) setFlash(st.flash);
    // The lot card's "Start again", "Send pay link" and "Mark monitoring
    // live" open their dialog here once the agreement is loaded.
    if (OPEN_ON_ARRIVAL.includes(st.open)) openRef.current = st.open;
    navigate(`${location.pathname}${location.search}`, { replace: true, state: null });
  }, [location.key]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!d || !openRef.current) return;
    const key = openRef.current;
    openRef.current = '';
    const a = d.actions || {};
    const allowed = {
      start_again: a.regenerate,
      send_pay_link: a.payment_link && d.contract.status === 'awaiting_payment',
      monitoring_live: a.monitoring_live,
    };
    if (allowed[key]) onAction(key);
  }, [d]); // eslint-disable-line react-hooks/exhaustive-deps

  useAutoRefresh(
    () =>
      load().then(
        () => setReloadErr(''),
        (e) => setReloadErr(staffErr(e))
      ),
    60000,
    { enabled: Boolean(d) && !dialog && !sendOpen }
  );

  // Portal requests: read when there are open ones (the banner quotes the
  // latest) or the setup tab is open (its list). Not audited.
  const c0 = d && d.contract;
  const openReq = c0 ? Number((c0.portal && c0.portal.openRequests) || 0) : 0;
  const lastReqAt = c0 ? String((c0.portal && c0.portal.lastRequestAt) || '') : '';
  const wantRequests = Boolean(d) && (openReq > 0 || tab === 'setup');
  const loadRequests = useCallback(async () => {
    try {
      const r = await api.get(`/api/contracts/${id}/requests`);
      if (String(idRef.current) === String(id)) setRequests(r);
    } catch {
      setRequests((prev) => prev || { requests: [], open: 0, failed: true });
    }
  }, [id]);
  useEffect(() => {
    if (wantRequests) loadRequests();
  }, [wantRequests, openReq, lastReqAt, loadRequests]);

  const say = (tone, text, extra = {}) => setFlash(text ? { tone, text: sentence(text), ...extra } : null);

  // An action without a dialog: the answer replaces the page (or the page
  // re-reads), a sentence says what happened.
  async function act(kind, fn, okText) {
    setBusy(kind);
    setFlash(null);
    try {
      const r = await fn();
      if (r && r.contract) apply(r);
      const text = typeof okText === 'function' ? okText(r) : okText;
      if (text) say('ok', text);
      return r || {};
    } catch (e) {
      const data = (e && e.data) || {};
      say('err', staffErr(e), data.consentUrl ? { consentUrl: data.consentUrl } : {});
      return null;
    } finally {
      setBusy('');
    }
  }

  // A dialog's request: errors stay in the dialog (on their field when the
  // server names one), success closes it and says what happened.
  async function runDialog(fn, okText, fieldKeys = []) {
    setBusy('dialog');
    setDlgErr('');
    setDlgFields({});
    try {
      const r = await fn();
      if (r && r.contract) apply(r);
      setDialog(null);
      const out = typeof okText === 'function' ? okText(r) : okText;
      if (out && typeof out === 'object') say(out.tone, out.text, out.extra || {});
      else if (out) say('ok', out);
      return r || {};
    } catch (e) {
      const all = e && e.status === 400 ? fieldErrors(e) : {};
      const mine = Object.fromEntries(Object.entries(all).filter(([k]) => fieldKeys.includes(k)));
      setDlgFields(mine);
      setDlgErr(Object.keys(mine).length ? '' : sentence(staffErr(e)));
      return null;
    } finally {
      setBusy('');
    }
  }

  const post = (path, body) => api.post(`/api/contracts/${id}/${path}`, body || {});

  function openDialog(next) {
    setDlgErr('');
    setDlgFields({});
    setDialog(next);
  }
  function closeDialog() {
    if (busy === 'dialog') return;
    setDialog(null);
    setDlgErr('');
    setDlgFields({});
  }
  function goTab(key, focusId) {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (key === 'overview') next.delete('tab');
        else next.set('tab', key);
        return next;
      },
      { replace: true }
    );
    if (focusId) {
      // After the panel renders: bring the part asked for into view.
      setTimeout(() => {
        const el = document.getElementById(focusId);
        if (el) {
          el.scrollIntoView({ block: 'start', behavior: 'smooth' });
          if (typeof el.focus === 'function') el.focus({ preventScroll: true });
        }
      }, 120);
    }
  }

  if (loadErr && !d) {
    return (
      <div className="cd-page">
        <MonitoringNav />
        <div className="cd-load-error">
          <Notice tone="err">
            This agreement could not be loaded: {sentence(loadErr)}{' '}
            <button type="button" className="secondary small" onClick={() => load().then(() => setLoadErr(''), (e) => setLoadErr(staffErr(e)))}>
              Try again
            </button>
          </Notice>
          <Link to="/contracts" className="btn-link">
            All contracts
          </Link>
        </div>
      </div>
    );
  }
  if (!d) {
    return (
      <div className="cd-page" aria-busy="true">
        <MonitoringNav />
        <div className="cd-skeleton" role="status">
          <span className="sr-only">Loading the agreement…</span>
          <div className="cd-skel-line is-short" />
          <div className="cd-skel-line is-title" />
          <div className="cd-skel-line" />
          <div className="cd-skel-block" />
        </div>
      </div>
    );
  }

  const c = d.contract;
  const lot = c.lot && typeof c.lot === 'object' ? c.lot : null;
  const project = c.project && typeof c.project === 'object' ? c.project : null;
  const primary = primaryAction(d, user);
  const primaryKey = primary ? primary.key : '';
  const setup = (c.alarm && c.alarm.setup) || {};

  // ---- actions ------------------------------------------------------------
  const preview = async () => {
    setFlash(null);
    try {
      await pdfOpener(`/api/contracts/${id}/agreement-preview.pdf`);
    } catch (e) {
      say('err', `The preview could not be opened: ${staffErr(e)}`);
    }
  };
  // DocuSign's signing pages open top-level (never in a frame) and come back
  // to /contracts/:id/signing-return.
  const openSigning = (kind, path, body) =>
    act(kind, () => post(path, body), null).then((r) => {
      if (r && r.url) window.location.assign(r.url);
    });
  const resend = () =>
    act('resend', () => post('resend'), (r) => {
      const delivery = (r && r.contract && r.contract.envelope && r.contract.envelope.delivery) || '';
      return delivery === 'app' ? 'The signing email went out again to the person whose turn it is' : 'DocuSign emailed the person whose turn it is again';
    });
  // A1: the cancellation email again (forced), worded as the Cancel dialog's result.
  const cancelEmail = () =>
    act('cancel_email', () => post('cancel-email'), null).then((r) => {
      if (!r || !r.email) return;
      const m = emailState(r.email, { canManage }) || { tone: 'is-warn', text: 'The confirmation email was not sent.' };
      say(m.tone === 'is-ok' ? 'ok' : 'warn', m.text);
    });
  // A2: the users the server accepts (active, working in Alarm Monitoring,
  // not the one who countersigns now), then the dialog.
  async function changeCountersigner() {
    setBusy('change_countersigner');
    setFlash(null);
    try {
      const r = await api.get('/api/users');
      const current = String((c.companySigner && c.companySigner.userId) || '');
      const users = ((r && r.items) || []).filter((u) => u && u.active !== false && canAccess(u, 'monitoring') && String(u.id) !== current);
      if (!users.length) {
        say('warn', 'No other active user works in Alarm Monitoring. Add one under Users first');
        return;
      }
      openDialog({ kind: 'countersigner', users });
    } catch (e) {
      say('err', staffErr(e));
    } finally {
      setBusy('');
    }
  }
  const resendInvite = () =>
    act('resend_invite', () => post('resend-invite'), (r) => {
      const n = r && r.invite ? Number(r.invite.sent) || 0 : 0;
      return n ? `Welcome email sent to ${plural(n, 'person', 'people')}, with the signed agreement attached` : 'Welcome email sent';
    });
  async function copyPayPage() {
    const r = await act('copy_pay_page', () => post('payment-link'), null);
    if (!r || !r.url) return;
    const ok = await copyText(r.url);
    if (ok) say('ok', 'Payment page link copied. The client signs in to the portal first, so it is safe to send');
    else say('info', 'Copy the payment page link below. The client signs in to the portal first', { copyUrl: r.url });
  }
  const toggle = ({ field, enabled }) => act('toggle', () => api.patch(`/api/contracts/${id}`, { [field]: { enabled } }), null);
  const syncStripe = () =>
    act('sync_stripe', () => post('sync-stripe'), (r) => {
      const fixes = r && r.sync && Array.isArray(r.sync.fixes) ? r.sync.fixes.length : 0;
      return fixes ? `Checked with Stripe: ${plural(fixes, 'correction')} made` : 'Checked with Stripe: everything matched';
    });
  async function markHandled(eventId) {
    if (!eventId) return;
    await act(
      'mark_handled',
      async () => {
        await api.post(`/api/contracts/${id}/requests/${eventId}/handled`, {});
        await Promise.all([load(), loadRequests()]);
        return null;
      },
      'Request marked handled'
    );
  }
  const markSynced = () =>
    act(
      'mark_synced',
      async () => {
        await api.post(`/api/contracts/${id}/setup/mark-synced`, {});
        await load();
        return null;
      },
      'Marked as copied to the monitoring centre'
    );
  async function download(doc) {
    await act(
      `download-${doc._id}`,
      async () => {
        await downloadDocument(`/api/contracts/${id}/documents/${doc._id}`, doc.filename || `${c.number}-${doc.kind}.pdf`);
        return null;
      },
      null
    );
  }
  async function upload({ file, note, done }) {
    const fd = new FormData();
    fd.append('file', file);
    if (note) fd.append('note', note);
    const r = await act('upload', () => api.upload(`/api/contracts/${id}/documents`, fd), 'Document stored');
    if (r && done) done();
  }
  const saveNotes = () =>
    act('notes', () => api.patch(`/api/contracts/${id}`, { notes }), 'Notes saved').then((r) => {
      if (r) setNotesDirty(false);
    });

  function onAction(key, arg) {
    switch (key) {
      case 'edit':
        setFlash(null);
        setSendOpen(true);
        break;
      case 'preview':
        preview();
        break;
      case 'countersign':
        openSigning('countersign', 'countersign');
        break;
      case 'sign_now':
        openSigning('sign_now', 'signing-view', arg ? { recipientId: arg } : {});
        break;
      case 'resend':
        resend();
        break;
      case 'start_again':
        openDialog({ kind: 'start_again', mode: 'regenerate' });
        break;
      case 'withdraw_restart':
        openDialog({ kind: 'start_again', mode: 'withdraw' });
        break;
      case 'finish_cancel': {
        const by = (c.cancel && c.cancel.initiatedBy) || 'customer';
        openDialog({ kind: 'cancel', preset: { initiatedBy: openCancelRequest(c) ? 'customer' : by } });
        break;
      }
      case 'cancel':
        openDialog({ kind: 'cancel', preset: null });
        break;
      case 'cancel_restart':
        openDialog({ kind: 'cancel', preset: { restart: true } });
        break;
      case 'send_pay_link':
      case 'monitoring_live':
      case 'copy_given':
      case 'set_package':
      case 'void':
      case 'delete':
      case 'reminder':
        openDialog({ kind: key });
        break;
      case 'contact':
        openDialog({ kind: 'contact', index: arg });
        break;
      case 'payment_email':
        openDialog({ kind: 'payment', pay: arg });
        break;
      case 'resend_invite':
        resendInvite();
        break;
      case 'cancel_email':
        cancelEmail();
        break;
      case 'change_countersigner':
        changeCountersigner();
        break;
      case 'copy_pay_page':
        copyPayPage();
        break;
      case 'toggle':
        toggle(arg);
        break;
      case 'sync_stripe':
        syncStripe();
        break;
      case 'mark_handled':
        markHandled(arg);
        break;
      case 'open_requests':
        goTab('setup', 'cd-requests-title');
        break;
      case 'open_setup':
        goTab('setup', 'cd-setup-title');
        break;
      case 'mark_synced':
        markSynced();
        break;
      case 'download':
        download(arg);
        break;
      case 'upload':
        upload(arg);
        break;
      default:
        break;
    }
  }

  // ---- small dialogs (FormDialog) ------------------------------------------
  function formDialog(dlg) {
    const emails = (c.purchasers || []).filter((p) => p.email).map((p) => p.email);
    switch (dlg.kind) {
      case 'void':
        return {
          title: `Void ${c.number}?`,
          intro: `The clients can no longer sign it. ${withdrawNotice(c, company, { emailReady: !(d.config && d.config.monitoringEmail === false) })} The reason you type here stays internal.`,
          fields: [
            {
              key: 'reason',
              label: 'Reason (staff only)',
              type: 'textarea',
              required: true,
              requiredText: 'Enter the reason. It stays internal.',
              maxLength: 200,
              placeholder: 'For example: wrong plan, a corrected agreement follows',
            },
          ],
          confirmLabel: 'Void the agreement',
          busyLabel: 'Voiding…',
          danger: true,
          run: (v) =>
            runDialog(
              () => post('void', { reason: v.reason }),
              (r) => {
                const w = withdrawnText(r && r.withdrawn, { canManage });
                return { tone: w.tone, text: `Agreement voided. Nobody can sign it now. ${w.text}`.trim() };
              },
              ['reason']
            ),
        };
      case 'delete':
        return {
          title: `Delete draft ${c.number}?`,
          intro: c.regeneratedFrom
            ? 'The draft is removed for good. The agreement it replaced becomes the current one again, and gets its account number back if this draft took it.'
            : 'The draft is removed for good. It was never sent, so nobody is told.',
          fields: [],
          confirmLabel: 'Delete the draft',
          busyLabel: 'Deleting…',
          danger: true,
          run: async () => {
            const r = await runDialog(() => api.del(`/api/contracts/${id}`), null);
            if (!r) return;
            const flashState = { flash: { tone: 'ok', text: `Draft ${c.number} deleted.` } };
            if (r.restored) navigate(`/contracts/${r.restored}`, { state: flashState });
            else if (lot) navigate(`/lots/${lot._id}`);
            else navigate('/contracts');
          },
        };
      case 'reminder':
        return {
          title: 'Send the payment reminder now?',
          intro: `${emailsGet(emails, 'The clients get')} the reminder about the next charge now. The scheduled reminder still goes out as usual.`,
          fields: [],
          confirmLabel: 'Send the reminder',
          busyLabel: 'Sending…',
          run: () => runDialog(() => post('send-reminder'), 'Payment reminder sent'),
        };
      case 'contact': {
        const pu = (c.purchasers || [])[dlg.index] || {};
        const who = pu.name || 'this client';
        return {
          title: `${pu.email ? 'Update the contact' : 'Add an email'} for ${who}`,
          intro: 'A new email gets its own portal sign-in and a welcome email. The old address loses access to this agreement.',
          fields: [
            { key: 'email', label: 'Email', type: 'email', initial: pu.email || '', required: true, requiredText: 'Enter the email address.', maxLength: 254, placeholder: 'name@example.com' },
            { key: 'phone', label: 'Phone', type: 'tel', initial: pu.phone || '', maxLength: 40, placeholder: '416-555-0100' },
          ],
          confirmLabel: 'Save the contact',
          busyLabel: 'Saving…',
          run: (v) =>
            runDialog(
              () => post(`purchasers/${dlg.index}/contact`, { email: v.email, phone: v.phone }),
              (r) => {
                const n = r && r.invite ? Number(r.invite.sent) || 0 : 0;
                return n ? `Contact saved. Welcome email sent to ${v.email}` : 'Contact saved';
              },
              ['email', 'phone']
            ),
        };
      }
      case 'payment': {
        const pay = dlg.pay || {};
        const receipt = pay.status === 'paid';
        const amount = Number.isFinite(pay.amountCents) ? dollars(pay.amountCents) : '';
        return {
          title: receipt ? 'Email the receipt again?' : 'Email the failed payment notice again?',
          intro: receipt
            ? `The clients get the receipt${pay.number ? ` for ${pay.number}` : ''}${amount ? ` (${amount})` : ''} again.`
            : `The clients get the notice about the failed charge${amount ? ` of ${amount}` : ''} again, with the link to update their card.`,
          fields: [],
          confirmLabel: receipt ? 'Email the receipt' : 'Email the notice',
          busyLabel: 'Sending…',
          run: () => runDialog(() => post(`payments/${pay._id}/email`, { kind: receipt ? 'receipt' : 'failure' }), receipt ? 'Receipt emailed' : 'Notice emailed'),
        };
      }
      case 'set_package': {
        const quotes = d.offerQuotes || [];
        return {
          title: 'Set the plan',
          intro: 'DocuSign returned no plan choice. Confirm with the client which plan they chose. Payment set-up and the welcome email go out right after.',
          fields: [
            {
              key: 'package',
              label: 'Plan the client chose',
              type: 'select',
              required: true,
              requiredText: 'Choose the plan.',
              initial: quotes.length === 1 ? quotes[0].package : '',
              options: [
                { value: '', label: 'Choose a plan' },
                ...quotes.map((q) => ({ value: q.package, label: `${q.label}: ${dollars(q.totalCents)} a month (${dollars(q.unitCents)} + ${q.taxLabel || 'HST'})` })),
              ],
            },
            { key: 'note', label: 'How it was confirmed', type: 'textarea', required: true, requiredText: 'Say how the client confirmed the plan.', maxLength: 2000, placeholder: 'For example: Jane Example confirmed by phone on Dec 3' },
          ],
          confirmLabel: 'Set the plan',
          busyLabel: 'Saving…',
          run: (v) => runDialog(() => post('set-package', { package: v.package, note: v.note }), 'Plan set. The welcome email goes out now', ['package', 'note']),
        };
      }
      case 'monitoring_live': {
        const signedDay = c.signedAt ? dayInputIn(c.signedAt, tz) : '';
        // A cancelled agreement still to finish (R1-07): the real start day,
        // for the late-start rule of its cancellation; nobody is emailed.
        const ended = c.status === 'canceled';
        const endAt = ended ? (c.billing && (c.billing.endedAt || c.billing.canceledAt)) || (c.cancel && c.cancel.at) || (c.cancelRequest && c.cancelRequest.requestedAt) || null : null;
        const maxDay = endAt && dayInputIn(endAt, tz) < todayInput() ? dayInputIn(endAt, tz) : todayInput();
        // Start again for the same household (A5): the new agreement's service
        // starts under it, so the old start date is only a hint.
        const prev = c.regeneratedFrom ? (d.history || []).find((h) => String(h._id) === String(c.regeneratedFrom)) : null;
        const prevHint = prev && prev.monitoringStartedAt ? ` The previous agreement ${prev.number} was live from ${dayText(prev.monitoringStartedAt, tz)}; enter the day this agreement’s monitoring started.` : '';
        const range = signedDay ? `Between the signing day (${dayText(c.signedAt, tz)}) and ${ended && endAt ? `the end of the service (${dayText(endAt, tz)})` : 'today'}.` : 'Today or earlier.';
        // A monitoring-only client's system counts as connected from that day
        // too (the server marks it, ended or not).
        const connectNote = ((d.client && d.client.type === 'custom') || c.clientType === 'custom') && (c.alarm || {}).installationStatus !== 'installed' ? ' The system is also marked connected on that day.' : '';
        return {
          title: ended ? 'Record when monitoring started' : 'Mark monitoring live',
          intro:
            (ended
              ? 'Record the day the monitoring centre started watching this home. The cancellation checks it against the 30-day start rule. No email is sent: the service has ended.'
              : 'Record the day the monitoring centre started watching this home. The clients get an email saying monitoring is live.') + connectNote,
          fields: [
            {
              key: 'startedOn',
              label: ended ? 'Monitoring started on' : 'Live since',
              type: 'date',
              required: true,
              requiredText: 'Choose the day monitoring started.',
              initial: ended ? '' : todayInput(),
              max: maxDay,
              min: signedDay || undefined,
              hint: `${range}${prevHint}`,
            },
          ],
          confirmLabel: ended ? 'Record the start' : 'Mark live',
          busyLabel: 'Saving…',
          run: (v) =>
            runDialog(
              () => post('monitoring-live', { startedOn: v.startedOn }),
              (r) => {
                if (ended) return 'Start date recorded. No email was sent: the service has ended';
                if (r && r.email && r.email.ok) return 'Monitoring marked live. The clients were emailed';
                const why = emailProblemText((r && r.email && (r.email.reason || r.email.skipped || r.email.error)) || '', { canManage, what: 'The email to the clients' });
                return { tone: 'warn', text: `Monitoring marked live. ${why}` };
              },
              ['startedOn']
            ),
        };
      }
      case 'copy_given': {
        const signedDay = c.signedAt ? dayInputIn(c.signedAt, tz) : '';
        const before = c.documents && c.documents.copyReceivedAt;
        return {
          title: 'Copy given to the client',
          intro: `Record the day the client got a copy of the signed agreement, by hand or by an email you sent yourself.${
            c.signingMode !== 'remote' || (c.signingDetails && c.signingDetails.negotiatedInPerson) ? ' For an agreement made in person, the cooling-off period counts from this day.' : ''
          }${before ? ` Recorded now: ${dayText(before, tz)}.` : ''}`,
          fields: [
            {
              key: 'receivedOn',
              label: 'Day the copy was given',
              type: 'date',
              required: true,
              requiredText: 'Choose the day.',
              initial: before ? dayInputIn(before, tz) : todayInput(),
              max: todayInput(),
              min: signedDay || undefined,
              hint: signedDay ? `Between the signing day (${dayText(c.signedAt, tz)}) and today.` : 'Today or earlier.',
            },
          ],
          confirmLabel: 'Record it',
          busyLabel: 'Saving…',
          run: (v) => runDialog(() => post('copy-received', { receivedOn: v.receivedOn }), 'Recorded that the client has a copy', ['receivedOn']),
        };
      }
      case 'send_pay_link': {
        const pl = c.payLink || {};
        return {
          title: 'Send the pay link?',
          intro: `${emailsGet(emails, 'Each client gets')} an email with a personal link to set up payment. The link opens the payment page without a password.${
            pl.lastSentAt ? ` Last sent ${dayText(pl.lastSentAt, tz)}.` : ''
          }`,
          fields: [],
          confirmLabel: pl.sentCount ? 'Send it again' : 'Send the pay link',
          busyLabel: 'Sending…',
          run: () =>
            runDialog(
              () => post('send-pay-link', {}),
              (r) => {
                const n = r ? Number(r.sent) || 0 : 0;
                const why = r && r.emailReason ? emailProblemText(r.emailReason, { canManage, what: n ? 'One of the emails' : 'The pay link email' }) : '';
                if (n) return why ? { tone: 'warn', text: `Pay link emailed to ${plural(n, 'person', 'people')}. ${why}` } : `Pay link emailed to ${plural(n, 'person', 'people')}`;
                return {
                  tone: 'warn',
                  text: `${why || emailProblemText('', { canManage, what: 'The pay link email' })} The link was created: copy the payment page link from Billing.`,
                };
              }
            ),
        };
      }
      case 'countersigner': {
        const cs = c.companySigner || {};
        return {
          title: 'Change who countersigns?',
          intro: `${cs.name || 'The representative named at sending'} countersigns for ${company || 'the company'} now. The person you choose signs instead, from this page, once every client has signed. DocuSign is updated right away; the clients are not told.`,
          fields: [
            {
              key: 'userId',
              label: 'Countersigns for the company',
              type: 'select',
              required: true,
              requiredText: 'Choose who countersigns.',
              initial: dlg.users.length === 1 ? dlg.users[0].id : '',
              options: [{ value: '', label: 'Choose a person' }, ...dlg.users.map((u) => ({ value: u.id, label: u.name ? `${u.name} (${u.username})` : u.username }))],
            },
            { key: 'title', label: 'Their title', type: 'text', maxLength: 120, placeholder: 'For example: Sales manager' },
          ],
          confirmLabel: 'Change it',
          busyLabel: 'Saving…',
          run: (v) =>
            runDialog(
              () => post('countersigner', { userId: v.userId, ...(v.title ? { title: v.title } : {}) }),
              (r) => `${(r && r.contract && r.contract.companySigner && r.contract.companySigner.name) || 'The new representative'} countersigns this agreement now`,
              ['userId', 'title']
            ),
        };
      }
      default:
        return null;
    }
  }

  const formCfg = dialog && !['cancel', 'start_again'].includes(dialog.kind) ? formDialog(dialog) : null;

  // ---- tabs ---------------------------------------------------------------
  const tabs = TABS.map((t) => {
    if (t.key === 'setup') {
      if (openReq > 0) return { ...t, flag: { tone: 'warn', count: openReq, text: plural(openReq, 'open request') } };
      if (setup.pendingSync && !setup.purgedAt) return { ...t, flag: { tone: 'warn', text: 'changed since the last copy to the monitoring centre' } };
    }
    if (t.key === 'billing' && (c.status === 'past_due' || c.status === 'unpaid')) return { ...t, flag: { tone: 'err', text: 'a payment failed' } };
    return t;
  });

  const accountSections = ['account', 'install', 'system'];
  if ((c.status === 'draft' || c.status === 'sent') && !setup.purgedAt) accountSections.push('callList');

  return (
    <div className="cd-page">
      <MonitoringNav />
      <ContractHeader
        d={d}
        tz={tz}
        primary={primary}
        onPrimary={(key) => onAction(key)}
        busy={busy}
        menuItems={menuItems(d, primaryKey, onAction, { isAdmin })}
        onRefreshed={(r) => {
          apply(r);
          setReloadErr('');
        }}
      />

      <div className="cd-flash-area" aria-live="polite">
        {flash && (
          <Notice tone={flash.tone} onDismiss={() => setFlash(null)} className="cd-flash">
            {flash.text}
            {flash.consentUrl && (
              <>
                {' '}
                <a href={flash.consentUrl} target="_blank" rel="noreferrer">
                  Grant DocuSign consent
                </a>
              </>
            )}
            {flash.copyUrl && (
              <input
                className="cd-copy-input"
                readOnly
                value={flash.copyUrl}
                onFocus={(ev) => ev.target.select()}
                aria-label="Payment page link"
              />
            )}
          </Notice>
        )}
        {reloadErr && !flash && (
          <Notice tone="warn" onDismiss={() => setReloadErr('')} className="cd-flash">
            The page could not be refreshed ({reloadErr}). What you see may be out of date.
          </Notice>
        )}
      </div>

      <ContractBanners d={d} tz={tz} requests={requests} primaryKey={primaryKey} busy={busy} onAction={onAction} company={company} />

      <TabBar tabs={tabs} current={tab} onChange={(k) => goTab(k)} idBase="cd" label="Agreement sections" />

      <div className="cd-panel" role="tabpanel" id={`cd-panel-${tab}`} aria-labelledby={`cd-tab-${tab}`} tabIndex={-1}>
        {tab === 'overview' && (
          <OverviewTab
            d={d}
            tz={tz}
            busy={busy}
            onAction={onAction}
            notes={{
              notes,
              dirty: notesDirty,
              onChange: (v) => {
                setNotes(v);
                setNotesDirty(true);
              },
              onSave: saveNotes,
            }}
          />
        )}
        {tab === 'billing' && <BillingTab d={d} tz={tz} busy={busy} onAction={onAction} onUpdated={apply} />}
        {tab === 'setup' && (
          <SetupPanel
            d={d}
            tz={tz}
            version={setupVersion(c)}
            requests={requests}
            contactsElsewhere={accountSections.includes('callList')}
            onChanged={() => {
              load().catch(() => {});
              loadRequests();
            }}
          >
            <AlarmAccountCard detail={d} tz={tz} onUpdated={apply} sections={accountSections} />
          </SetupPanel>
        )}
        {tab === 'documents' && <DocumentsTab d={d} tz={tz} busy={busy} onAction={onAction} onUpdated={apply} />}
        {tab === 'activity' && <ActivityTab d={d} tz={tz} />}
      </div>

      {sendOpen && (
        <ContractSendModal
          lot={lot ? { ...lot, project: project || undefined } : null}
          contract={c}
          detail={d}
          onClose={() => setSendOpen(false)}
          onSaved={(detail, { close, sent } = {}) => {
            if (detail && detail.contract) apply(detail);
            else load().catch(() => {});
            if (close) setSendOpen(false);
            const st = detail && detail.contract && detail.contract.status;
            if (sent) say('ok', st === 'sent' ? 'Sent for signature. DocuSign is checked every 5 minutes; use Check DocuSign for news sooner' : 'Signed agreement recorded');
            else if (close) say('ok', 'Draft saved');
          }}
        />
      )}

      {dialog && dialog.kind === 'cancel' && (
        <CancelDialog
          key={`cancel-${dialog.preset ? JSON.stringify(dialog.preset) : ''}`}
          d={d}
          preset={dialog.preset}
          onClose={() => setDialog(null)}
          onDone={(r) => {
            apply(r);
            if (r && r.restart && r.restart.ok) loadRequests();
          }}
        />
      )}
      {dialog && dialog.kind === 'start_again' && (
        <StartAgainDialog
          d={d}
          mode={dialog.mode}
          onClose={() => setDialog(null)}
          onDone={(newId, r, message) => {
            setDialog(null);
            if (newId) {
              const rs = (r && r.restart) || {};
              const warn = Array.isArray(rs.warnings) && rs.warnings.length ? ` ${rs.warnings.map(sentence).join(' ')}` : '';
              // Withdrawn to start again (A3): how the old one's signers heard.
              const w = r && r.withdrawn ? withdrawnText(r.withdrawn, { canManage }) : null;
              const told = w && w.text ? ` ${c.number} was withdrawn. ${w.text}` : '';
              const tone = warn || (w && w.tone === 'warn') ? 'warn' : 'ok';
              navigate(`/contracts/${newId}`, {
                state: { flash: { tone, text: `New draft ${rs.number || ''} is ready. Check it, then send it.${told}${warn}`.replace('  ', ' ') } },
              });
            } else {
              apply(r);
              say('warn', message || 'The new draft was not prepared');
            }
          }}
        />
      )}
      {formCfg && (
        <FormDialog
          key={`${dialog.kind}-${dialog.index ?? ''}-${(dialog.pay && dialog.pay._id) || ''}`}
          title={formCfg.title}
          intro={formCfg.intro}
          fields={formCfg.fields}
          confirmLabel={formCfg.confirmLabel}
          busyLabel={formCfg.busyLabel}
          danger={formCfg.danger}
          busy={busy === 'dialog'}
          error={dlgErr}
          fieldErrors={dlgFields}
          onConfirm={(values) => formCfg.run(values)}
          onClose={closeDialog}
        />
      )}
    </div>
  );
}
