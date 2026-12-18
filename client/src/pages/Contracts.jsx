import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { useTimezone } from '../timezone.jsx';
import { useAuth } from '../auth.jsx';
import { GuardedLink } from '../components/Access.jsx';
import Tile from '../components/Tile.jsx';
import MultiSelect from '../components/MultiSelect.jsx';
import ContractsChart from '../components/contracts/ContractsChart.jsx';
import NewContractModal from '../components/contracts/NewContractModal.jsx';
import RefreshButton from '../components/contracts/RefreshButton.jsx';
import useAutoRefresh from '../components/contracts/useAutoRefresh.js';
import MonitoringNav, { MonIcon } from '../components/contracts/MonitoringNav.jsx';
import NewContractMenu from '../components/contracts/clients/NewContractMenu.jsx';
import useMediaQuery from '../components/contracts/clients/useMediaQuery.js';
import { householdOf, nextStep, signingOrSetup } from '../components/contracts/clients/nextStep.js';
import { ContractStatusChip, SetupStatusChip, StatusChip, downloadFile, fmtMoney } from '../components/contracts/bits.jsx';
import { agoText, dayText, errText, eventTitle, packageLabelFor, plural, pricingFromAlarm, sentence, whenText } from '../components/contracts/fmt.js';
import '../components/contracts/ct-admin.css';
import '../components/contracts/ct-monitoring.css';
import '../components/contracts/clients/clients.css';

// Monitoring contracts (docs/clients-portal-design.md §10 Contracts): every
// alarm monitoring agreement — signing, monitoring setup and billing — with
// the money tiles and charts on top and a server-paged list below.
//
// * Filters live in the URL (useSearchParams): status chips (with "In
//   progress" = draft + sent), client type (builder lot / custom), project,
//   search, reminders, sort, page. Tiles apply a filter and list exactly
//   what they count.
// * The list has eight columns: Client, Property, Plan, Status, Signing /
//   setup, Next step, Updated and the quick DocuSign check (↻) on rows
//   awaiting signatures. "Next step" and "Updated" come from the facts the
//   list route adds to each row (routes/contracts.js listRowExtras), read by
//   clients/nextStep.js. Below 760 px each contract is a card instead.
// * New contract is a menu: Builder lot (the lot picker) or Custom client
//   (the New client wizard).
// * The page re-reads the summary and the list every 60 s while visible and
//   on focus, quietly: no loading state, and what is on screen stays when a
//   re-read fails (§9).
// Package names, the tax label and rate come from Settings (alarm.packages,
// alarm.tax via pricingFromAlarm) and each row's own label; money is shown
// as the server computed it (cents, tax included where it says so).

const PAGE_SIZE = 50;
// Cards instead of the table below this width (§10: "mobile cards < 760 px").
const NARROW_QUERY = '(max-width: 760px)';
// Package-mix bars, in the configured display order.
const MIX_COLORS = ['#94a3b8', 'var(--primary)', '#f59e0b', '#10b981', '#8b5cf6', '#ec4899'];
// Status chips, in lifecycle order. "In progress" = not signed yet; "Past
// due" covers unpaid too (both need a call).
const STATUS_CHIPS = [
  { value: '', label: 'All' },
  { value: 'draft,sent', label: 'In progress', title: 'Drafts and agreements waiting for signatures' },
  { value: 'draft', label: 'Draft' },
  { value: 'sent', label: 'Awaiting signature' },
  { value: 'awaiting_payment', label: 'Awaiting payment' },
  { value: 'active', label: 'Active' },
  { value: 'past_due,unpaid', label: 'Past due' },
  { value: 'canceled', label: 'Cancelled' },
  { value: 'declined,voided', label: 'Declined or voided' },
];
const CLIENT_TYPE_OPTIONS = [
  ['', 'All clients'],
  ['lot', 'Builder lots'],
  ['custom', 'Custom clients'],
];
// The API's sort keys (metrics SORTS; '-' = descending, '' = newest first).
const SORT_OPTIONS = [
  ['', 'Sort: newest first'],
  ['createdAt', 'Oldest first'],
  ['number', 'Contract number ↑'],
  ['-number', 'Contract number ↓'],
  ['status', 'Status ↑'],
  ['-status', 'Status ↓'],
  ['lot', 'Property ↑'],
  ['-lot', 'Property ↓'],
  ['package', 'Plan ↑'],
  ['-package', 'Plan ↓'],
  ['-signedAt', 'Signed most recently'],
  ['nextCharge', 'Next charge soonest'],
  ['-missed', 'Most missed payments'],
  ['-paid', 'Most paid'],
];
// Filters cleared when a tile is picked, so a tile shows exactly what it counts.
const TILE_KEYS = ['status', 'due', 'missed', 'needsAttention', 'page'];
// The list's filter keys, in the order they are sent (list and CSV alike).
const LIST_KEYS = ['status', 'project', 'clientType', 'q', 'due', 'reminders', 'missed', 'needsAttention', 'sort'];
const PRE_SIGNING = new Set(['draft', 'sent']);
const DAY_MS = 24 * 60 * 60 * 1000;
// needsAttention codes (AlarmContract.needsAttention) in plain words.
const ATTENTION_TEXT = { package_missing: 'Plan not set' };

const stop = (e) => e.stopPropagation();

function SortTh({ label, k, sort, onSort, title }) {
  const active = sort === k || sort === `-${k}`;
  const desc = sort === `-${k}`;
  return (
    <th title={title} aria-sort={active ? (desc ? 'descending' : 'ascending') : undefined}>
      <button
        type="button"
        className="ct-sort-btn"
        onClick={() => onSort(active && !desc ? `-${k}` : k)}
        aria-label={active ? `${label}, sorted ${desc ? 'high to low' : 'low to high'}` : `Sort by ${label.toLowerCase()}`}
      >
        {label}
        <span aria-hidden="true">{active ? (desc ? ' ↓' : ' ↑') : ''}</span>
      </button>
    </th>
  );
}

// Package mix / By project: label and number on one line, the bar under it
// (long plan and project names never squeeze the bar or get cut short).
function MixBars({ rows, empty }) {
  if (!rows.length) return <div className="muted ct-mix-empty">{empty}</div>;
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <ul className="ct-mix">
      {rows.map((r) => (
        <li key={r.key}>
          <div className="ct-mix-head">
            <span className="ct-mix-label">{r.label}</span>
            <span className="ct-mix-hint">{r.hint}</span>
          </div>
          <div className="rv-bar" aria-hidden="true">
            <span style={{ width: `${(100 * r.value) / max}%`, background: r.color || 'var(--primary)' }} />
          </div>
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------------------
// One contract's cells (shared by the table row and the phone card).
// ---------------------------------------------------------------------------
function clientName(r) {
  return householdOf(r) || ((r.purchasers || []).find((p) => p && p.email) || {}).email || 'No name yet';
}

function propertyText(r) {
  if (r.propertyLabel) return r.propertyLabel;
  if (r.lot && r.lot.lotNumber) return `Lot ${r.lot.lotNumber}${r.project && r.project.name ? `, ${r.project.name}` : ''}`;
  return '';
}

function PropertyCell({ r }) {
  const text = propertyText(r);
  if (!text) return <span className="muted">No address yet</span>;
  // A builder lot links to its lot page (Genius Appointments users only).
  if (r.clientType !== 'custom' && r.lot && r.lot._id) {
    return (
      <GuardedLink module="appointments" to={`/lots/${r.lot._id}`} onClick={stop} className="ct-wrap">
        {text}
      </GuardedLink>
    );
  }
  return <span className="ct-wrap">{text}</span>;
}

function PlanCell({ r, pricing }) {
  if (r.package) {
    const taxLabel = r.taxLabel || pricing.taxLabel;
    return (
      <>
        <div className="ct-wrap">{packageLabelFor(r, pricing)}</div>
        {r.totalCents != null && (
          <div className="ct-cell-sub">
            {fmtMoney(r.totalCents)}/mo <span className="nowrap">incl. {taxLabel}</span>
          </div>
        )}
      </>
    );
  }
  if (r.needsAttention === 'package_missing') return <span className="ct-plan-missing">Not set</span>;
  if (PRE_SIGNING.has(r.status)) {
    const plans = Array.isArray(r.offerPlans) ? r.offerPlans : [];
    const names = plans.map((p) => p.label || pricing.labels[p.key] || p.key);
    if (names.length === 1) return <div className="ct-wrap">{names[0]}</div>;
    // The client picks one when signing; the names are in the tooltip.
    return <div title={names.length ? `The client picks one when signing: ${names.join(', ')}` : 'The client picks one when signing'}>{names.length ? `Choice of ${names.length} plans` : 'Choice of plans'}</div>;
  }
  return <span className="muted">—</span>;
}

function StatusCell({ r }) {
  return (
    <div className="ct-status-cell">
      <ContractStatusChip status={r.status} />
      {r.needsAttention && <StatusChip tone="err">{ATTENTION_TEXT[r.needsAttention] || String(r.needsAttention).replace(/_/g, ' ')}</StatusChip>}
      {r.cancelAtPeriodEnd && <div className="ct-cell-sub">Ends at period end</div>}
    </div>
  );
}

function SigningCell({ r }) {
  const s = signingOrSetup(r);
  if (s.kind === 'signing') {
    if (s.total) {
      return (
        <>
          <div className="ct-signed-count">
            <MonIcon name="fileSigned" size={14} />
            <span>
              {s.signed} of {s.total} signed
            </span>
          </div>
          <div className="ct-cell-sub">{s.text}</div>
        </>
      );
    }
    return <span className="ct-quiet">{s.text}</span>;
  }
  if (s.kind === 'setup') {
    // Changes the client made that staff have not copied to the monitoring
    // centre yet (the same rule as SetupStatusChip's pendingSync).
    const pending = Boolean(r.setupPendingSync) && !r.setupPurged && ['submitted', 'needs_confirmation', 'in_progress'].includes(r.setupStatus);
    return (
      <>
        <SetupStatusChip status={r.setupStatus || ''} purged={Boolean(r.setupPurged)} short />
        <div className={`ct-cell-sub${pending ? ' ct-sub-warn' : ''}`}>{pending ? 'Changes not copied to the centre' : 'Monitoring setup'}</div>
      </>
    );
  }
  return <span className="muted">—</span>;
}

function NextIcon({ tone }) {
  if (tone === 'err' || tone === 'warn') return <MonIcon name="alert" size={14} />;
  if (tone === 'wait') return <MonIcon name="clock" size={14} />;
  if (tone === 'action') {
    return (
      <svg className="ct-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M5 12h14M13 6l6 6-6 6" />
      </svg>
    );
  }
  return null;
}

function NextStepCell({ step }) {
  if (!step || !step.text) return <span className="muted">—</span>;
  return (
    <span className={`ct-next is-${step.tone}`}>
      <NextIcon tone={step.tone} />
      <span>{step.text}</span>
    </span>
  );
}

function UpdatedCell({ r, tz, now, inline = false }) {
  if (!r.updatedAt) return <span className="muted">—</span>;
  const when = new Date(r.updatedAt);
  const recent = now.getTime() - when.getTime() < 7 * DAY_MS;
  const text = recent ? agoText(when, now) : dayText(when, tz, now);
  const what = r.lastEventType ? eventTitle({ type: r.lastEventType }, { custom: r.clientType === 'custom' }) : '';
  const title = `${what ? `${what} · ` : ''}${whenText(when, tz, now)}`;
  if (inline) {
    return (
      <span title={title}>
        Updated {text}
        {what ? ` · ${what}` : ''}
      </span>
    );
  }
  return (
    <span className="nowrap" title={title}>
      {text}
    </span>
  );
}

function CheckCell({ r, tz, onRefreshed }) {
  if (r.status !== 'sent') return null;
  return <RefreshButton contractId={r._id} lastCheckedAt={r.lastCheckedAt} nextCheckAt={r.nextCheckAt} envelopeStatus={r.envelopeStatus} variant="compact" tz={tz} onRefreshed={onRefreshed} />;
}

function ContractRow({ r, pricing, tz, now, onOpen, onRefreshed }) {
  return (
    <tr onClick={() => onOpen(r)} className="ct-click-row">
      <td className="ct-col-client">
        <Link to={`/contracts/${r._id}`} onClick={stop} className="ct-row-name">
          {clientName(r)}
        </Link>
        <div className="ct-cell-sub ct-num-line">
          {r.number}
          {r.clientType === 'custom' && <span className="ct-tag">Custom</span>}
        </div>
      </td>
      <td className="ct-col-prop">
        <PropertyCell r={r} />
      </td>
      <td className="ct-col-plan">
        <PlanCell r={r} pricing={pricing} />
      </td>
      <td className="ct-col-status">
        <StatusCell r={r} />
      </td>
      <td className="ct-col-signing">
        <SigningCell r={r} />
      </td>
      <td className="ct-col-next">
        <NextStepCell step={nextStep(r, now)} />
      </td>
      <td className="ct-col-updated">
        <UpdatedCell r={r} tz={tz} now={now} />
      </td>
      <td className="ct-col-check" onClick={stop}>
        <CheckCell r={r} tz={tz} onRefreshed={onRefreshed} />
      </td>
    </tr>
  );
}

function ContractCard({ r, pricing, tz, now, onOpen, onRefreshed }) {
  const signing = signingOrSetup(r);
  return (
    <article className="ct-ccard" onClick={() => onOpen(r)} aria-label={`${clientName(r)}, ${r.number}`}>
      <div className="ct-ccard-head">
        <div className="ct-ccard-who">
          <Link to={`/contracts/${r._id}`} onClick={stop} className="ct-row-name">
            {clientName(r)}
          </Link>
          <div className="ct-cell-sub ct-num-line">
            {r.number}
            {r.clientType === 'custom' && <span className="ct-tag">Custom</span>}
          </div>
        </div>
        <div className="ct-ccard-status">
          <StatusCell r={r} />
        </div>
      </div>
      <div className="ct-ccard-line">
        <MonIcon name="home" size={14} />
        <PropertyCell r={r} />
      </div>
      <dl className="ct-ccard-grid">
        <div>
          <dt>Plan</dt>
          <dd>
            <PlanCell r={r} pricing={pricing} />
          </dd>
        </div>
        <div>
          <dt>{signing.kind === 'setup' ? 'Monitoring setup' : 'Signing'}</dt>
          <dd>
            <SigningCell r={r} />
          </dd>
        </div>
      </dl>
      <div className="ct-ccard-next">
        <NextStepCell step={nextStep(r, now)} />
      </div>
      <div className="ct-ccard-foot">
        <span className="ct-cell-sub">
          <UpdatedCell r={r} tz={tz} now={now} inline />
        </span>
        <div onClick={stop}>
          <CheckCell r={r} tz={tz} onRefreshed={onRefreshed} />
        </div>
      </div>
    </article>
  );
}

export default function Contracts() {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const { timezone: tz } = useTimezone();
  // The billing email switches change Alarm Monitoring settings: managers only.
  const manager = useAuth().can('monitoring', 'manager');
  const [settings, setSettings] = useState(null);
  const [summary, setSummary] = useState(null);
  const [rows, setRows] = useState(null);
  const [projects, setProjects] = useState([]);
  // The summary's load failure (the page renders from the summary and settings).
  const [err, setErr] = useState('');
  // The list's own load failure, shown above it.
  const [rowsErr, setRowsErr] = useState('');
  const [msg, setMsg] = useState(null); // { kind: 'ok' | 'err', text }
  const [loadingRows, setLoadingRows] = useState(false);
  // Bumped to re-read; `quiet` (the 60 s re-read, a ↻ check) shows no
  // loading state and keeps what is on screen when the request fails.
  const [reload, setReload] = useState({ n: 0, quiet: false });
  const [now, setNow] = useState(() => new Date());
  const [newOpen, setNewOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [toggling, setToggling] = useState('');
  const [qDraft, setQDraft] = useState(searchParams.get('q') || '');
  const narrow = useMediaQuery(NARROW_QUERY);

  const f = useMemo(
    () => ({
      status: searchParams.get('status') || '',
      project: searchParams.get('project') || '',
      clientType: searchParams.get('clientType') || '',
      q: searchParams.get('q') || '',
      due: searchParams.get('due') || '',
      reminders: searchParams.get('reminders') || '',
      missed: searchParams.get('missed') || '',
      needsAttention: searchParams.get('needsAttention') || '',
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

  // A tile replaces the tile-type filters (status / due / missed / needs
  // attention) and keeps project, client type, search and reminders.
  function applyTile(patch) {
    const clear = Object.fromEntries(TILE_KEYS.map((k) => [k, '']));
    const isSame = Object.entries(patch).every(([k, v]) => String(f[k] || '') === String(v));
    setParams(isSame ? clear : { ...clear, ...patch });
  }

  const listQs = useMemo(() => {
    const p = new URLSearchParams();
    for (const k of LIST_KEYS) if (f[k]) p.set(k, f[k]);
    return p;
  }, [f]);
  const hasFilters = LIST_KEYS.some((k) => k !== 'sort' && f[k]);

  useEffect(() => {
    api.get('/api/settings').then(setSettings).catch(() => setSettings({}));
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
      .then((s) => {
        if (!live) return;
        setSummary(s);
        setErr('');
      })
      .catch((e) => live && !reload.quiet && setErr(errText(e)));
    return () => {
      live = false;
    };
  }, [f.project, reload]);

  useEffect(() => {
    let live = true;
    if (!reload.quiet) setLoadingRows(true);
    const p = new URLSearchParams(listQs);
    p.set('page', String(f.page));
    p.set('limit', String(PAGE_SIZE));
    api
      .get(`/api/contracts?${p.toString()}`)
      .then((r) => {
        if (!live) return;
        setRows(r && Array.isArray(r.items) ? r : { items: [], total: 0, page: 1, pages: 1 });
        setRowsErr('');
        setNow(new Date());
      })
      .catch((e) => {
        if (!live || reload.quiet) return;
        setRows(null);
        setRowsErr(errText(e));
      })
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
  const quietRefresh = () => setReload((r) => ({ n: r.n + 1, quiet: true }));
  // §9: re-read every 60 s while visible and on focus; paused while the lot
  // picker is open or an action runs.
  useAutoRefresh(quietRefresh, 60000, { enabled: !newOpen && !exporting && !toggling });

  function clearFilters() {
    setQDraft('');
    setParams(Object.fromEntries(LIST_KEYS.filter((k) => k !== 'sort').map((k) => [k, ''])));
  }

  async function toggleGlobal(path, field, words) {
    const alarm = (settings && settings.alarm) || {};
    const enabled = !(alarm[field] !== false);
    setToggling(path);
    setMsg(null);
    try {
      const next = await api.post(`/api/settings/alarm/${path}`, { enabled });
      setSettings((s) => ({ ...(s || {}), alarm: { ...((s && s.alarm) || {}), ...next } }));
      setMsg({ kind: 'ok', text: `${words} ${enabled ? 'turned on' : 'turned off'} for every contract.` });
    } catch (e) {
      setMsg({ kind: 'err', text: sentence(errText(e)) });
    } finally {
      setToggling('');
    }
  }

  async function exportCsv() {
    setExporting(true);
    setMsg(null);
    try {
      await downloadFile(`/api/contracts/export.csv?${listQs.toString()}`, 'monitoring-contracts.csv');
    } catch (e) {
      setMsg({ kind: 'err', text: sentence(errText(e)) });
    } finally {
      setExporting(false);
    }
  }

  function chooseNew(kind) {
    if (kind === 'custom') navigate('/contracts/clients/new');
    else setNewOpen(true);
  }

  const alarm = (settings && settings.alarm) || {};
  const pricing = pricingFromAlarm(alarm);
  const { taxLabel, taxRate } = pricing;
  const testMode = Boolean(summary && (summary.testMode || (settings && settings.stripe && settings.stripe.mode === 'test')));

  const head = (
    <div className="page-head ct-list-head">
      <div>
        <h1 className="ct-title">
          Monitoring contracts
          {testMode && (
            <span className="ct-test-mode" title="Stripe is using a test key: no real money moves">
              TEST MODE
            </span>
          )}
        </h1>
        <div className="ct-sub">
          Every monitoring agreement: signing, setup, the monthly subscription and payments.{settings ? ` Amounts include ${taxRate} ${taxLabel} unless marked before tax.` : ''}
        </div>
      </div>
      <div className="ct-list-actions">
        <button type="button" className="secondary" onClick={exportCsv} disabled={exporting} title="The list below with its filters, every page">
          <MonIcon name="download" /> {exporting ? 'Exporting…' : 'Export CSV'}
        </button>
        <NewContractMenu onChoose={chooseNew} />
      </div>
    </div>
  );

  const newModal = newOpen && (
    <NewContractModal
      onClose={() => setNewOpen(false)}
      onCreated={(detail) => {
        setNewOpen(false);
        refresh();
        if (detail && detail.contract) navigate(`/contracts/${detail.contract._id}`);
      }}
    />
  );

  // The page needs the summary and settings to render at all, so a failure is
  // shown with a way to try again (not an endless "Loading").
  if (!summary || !settings) {
    return (
      <div>
        <MonitoringNav />
        {head}
        {err ? (
          <div className="card alert alert-err" role="alert">
            <strong>The contracts could not be loaded.</strong> {sentence(err)}
            <div className="ct-actions">
              <button type="button" className="secondary" onClick={refresh}>
                Try again
              </button>
            </div>
          </div>
        ) : (
          <div className="card muted" role="status">
            Loading the contracts…
          </div>
        )}
        {newModal}
      </div>
    );
  }

  const s = summary;
  const counts = s.counts || {};
  const stripe = settings.stripe || {};
  const docusign = settings.docusign || {};

  // Setup strip: anything that stops agreements going out or payments coming in.
  const setup = [];
  if (!docusign.configured) setup.push('DocuSign is not set up, so agreements can only be recorded as signed paper copies.');
  else if (docusign.health && docusign.health.checkedAt && !docusign.health.ok) setup.push(`The DocuSign check failed: ${docusign.health.message}`);
  if (!stripe.configured) setup.push('Stripe is not set up, so clients cannot set up payment yet.');
  else if (!stripe.billable) setup.push(`Stripe has no ${taxLabel} tax rate (STRIPE_TAX_RATE_ID), so checkout is blocked.`);
  else if (stripe.health && stripe.health.checkedAt && !stripe.health.ok) setup.push(`The Stripe check failed: ${stripe.health.message}`);
  if (stripe.configured && !stripe.webhookSecretSet) setup.push('The Stripe webhook secret is not set, so payments only sync on the nightly check.');
  // Every Alarm Monitoring email goes through Resend only (no SMTP fallback).
  const resendMissing = !(settings.resend || {}).configured;
  if (resendMissing) setup.push('Resend is not set up, so Alarm Monitoring emails (welcome emails with the payment link, receipts, reminders) are not sent.');
  const setupTab = resendMissing && setup.length === 1 ? 'email' : 'integrations';

  const pastDue = (counts.past_due || 0) + (counts.unpaid || 0);
  const items = (rows && rows.items) || [];
  // Clients without a builder lot have no project: the server's 'custom'
  // bucket (the same rows as the Custom clients type filter).
  const projectOptions = [...projects.map((p) => ({ value: p._id, label: p.name })), { value: 'custom', label: 'Custom clients' }];
  const selectedProjects = f.project ? f.project.split(',') : [];
  const mix = s.packageMix || {};
  // One bar per configured package (plus any key the summary counts that is
  // no longer configured, and custom plans); a switched-off package with no
  // contracts is left out.
  const mixKeys = [...pricing.packages.map((p) => p.key), ...Object.keys(mix).filter((k) => !pricing.labels[k])];
  const mixRows = mixKeys
    .filter((k) => (mix[k] || 0) > 0 || (pricing.packages.find((p) => p.key === k) || {}).enabled !== false)
    .map((k, i) => ({
      key: k,
      label: k === 'custom' ? 'Custom plans' : pricing.labels[k] || k,
      value: mix[k] || 0,
      hint: plural(mix[k] || 0, 'contract'),
      color: MIX_COLORS[i % MIX_COLORS.length],
    }));
  const projectRows = (s.byProject || []).map((p) => ({
    key: String(p.projectId),
    label: p.name || (p.projectId === 'custom' ? 'Custom clients' : 'No project'),
    value: p.active || 0,
    hint: `${p.active || 0} active of ${p.total || 0} · ${fmtMoney(p.mrrCents) || '$0.00'}/mo`,
  }));
  const rowProps = {
    pricing,
    tz,
    now,
    onOpen: (r) => navigate(`/contracts/${r._id}`),
    onRefreshed: quietRefresh,
  };
  const remindersOn = alarm.paymentRemindersEnabled !== false;
  const receiptsOn = alarm.autoSendInvoices !== false;

  const emptyState =
    rows && items.length === 0 ? (
      hasFilters ? (
        <>
          <strong>No contracts match these filters.</strong>
          <div className="ct-actions" style={{ justifyContent: 'center' }}>
            <button type="button" className="secondary small" onClick={clearFilters}>
              Clear filters
            </button>
          </div>
        </>
      ) : (
        <>
          <strong>No monitoring contracts yet.</strong>
          <div className="muted" style={{ marginTop: 4 }}>
            Start one with New contract: pick a builder lot, or add a custom client.
          </div>
        </>
      )
    ) : null;

  return (
    <div>
      <MonitoringNav />
      {head}

      {setup.length > 0 && (
        <div className="card alert alert-warn ct-setup-strip">
          <strong>Setup needed.</strong>
          <ul>
            {setup.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ul>
          <div>
            {manager ? (
              <Link to={`/contracts/settings?tab=${setupTab}`}>Open Alarm Monitoring settings</Link>
            ) : (
              <span className="muted">An Alarm Monitoring manager can finish the setup in Alarm Monitoring settings.</span>
            )}
          </div>
        </div>
      )}
      {msg && (
        <div className={`ct-msg ${msg.kind}`} role={msg.kind === 'err' ? 'alert' : 'status'}>
          <MonIcon name={msg.kind === 'ok' ? 'check' : 'alert'} />
          <span>{msg.text}</span>
          <button type="button" className="secondary small" onClick={() => setMsg(null)}>
            Dismiss
          </button>
        </div>
      )}

      <div className="tiles">
        <Tile label="Active" value={counts.active || 0} accent={counts.active ? 'ok' : ''} active={f.status === 'active'} onClick={() => applyTile({ status: 'active' })} title="Show active subscriptions" />
        <Tile label="MRR" value={fmtMoney(s.mrrCents) || '$0.00'} hint={`${fmtMoney(s.mrrInclTaxCents) || '$0.00'} incl. ${taxLabel}`} title={`Monthly recurring revenue before ${taxLabel}: active, past due and unpaid`} />
        <Tile label="Collected" value={fmtMoney(s.collectedCents) || '$0.00'} hint={s.collectedTaxCents ? `${fmtMoney(s.collectedTaxCents)} of it ${taxLabel}` : 'all time'} />
        <Tile
          label="Missed payments"
          value={(s.missed && s.missed.count) || 0}
          hint={s.missed && s.missed.count ? `${fmtMoney(s.missed.cents)} outstanding` : 'none'}
          accent={s.missed && s.missed.count ? 'err' : ''}
          active={f.missed === '1'}
          onClick={() => applyTile({ missed: '1' })}
          title="Contracts with a failed or uncollectible charge"
        />
        <Tile label="Past due" value={pastDue} accent={pastDue ? 'err' : ''} hint={counts.unpaid ? `${counts.unpaid} unpaid` : undefined} active={f.status === 'past_due,unpaid'} onClick={() => applyTile({ status: 'past_due,unpaid' })} />
        <Tile
          label="Awaiting signature"
          value={(s.awaitingSignature && s.awaitingSignature.count) || 0}
          hint={s.awaitingSignature && s.awaitingSignature.count ? `oldest ${plural(s.awaitingSignature.oldestDays, 'day')}` : undefined}
          active={f.status === 'sent'}
          onClick={() => applyTile({ status: 'sent' })}
        />
        <Tile
          label="Awaiting payment setup"
          value={(s.awaitingPayment && s.awaitingPayment.count) || 0}
          hint={s.awaitingPayment && s.awaitingPayment.staleCount ? `${s.awaitingPayment.staleCount} signed over 7 days ago` : undefined}
          accent={s.awaitingPayment && s.awaitingPayment.staleCount ? 'warn' : ''}
          active={f.status === 'awaiting_payment'}
          onClick={() => applyTile({ status: 'awaiting_payment' })}
        />
        <Tile label="Avg months active" value={Number(s.avgMonthsActive || 0).toFixed(1)} />
        <Tile
          label="Charges next 7 days"
          value={(s.upcoming7d && s.upcoming7d.count) || 0}
          hint={s.upcoming7d && s.upcoming7d.count ? fmtMoney(s.upcoming7d.cents) : undefined}
          active={f.due === '7d'}
          onClick={() => applyTile({ due: '7d' })}
        />
        {counts.needsAttention > 0 && (
          <Tile label="Needs attention" value={counts.needsAttention} accent="err" active={f.needsAttention === '1'} onClick={() => applyTile({ needsAttention: '1' })} hint="plan not set" />
        )}
      </div>

      <div className="rv-grid">
        <div className="card" style={{ marginBottom: 0 }}>
          <div className="ct-head">
            <h3>Payments per month</h3>
          </div>
          <div className="muted ct-card-note">Last 12 months, incl. {taxLabel}. Failed = charges that did not go through.</div>
          <ContractsChart chart={s.chart || []} />
        </div>
        <div className="card" style={{ marginBottom: 0 }}>
          <div className="ct-head">
            <h3>Plan mix</h3>
          </div>
          <MixBars rows={mixRows} empty="No plans yet." />
          <div className="ct-head" style={{ marginTop: 16 }}>
            <h3>By project</h3>
          </div>
          <MixBars rows={projectRows} empty="No contracts yet." />
        </div>
      </div>

      {(s.alerts || []).length > 0 && (
        <div className="card alert alert-err" style={{ marginTop: 16 }}>
          <strong>Needs a look ({s.alerts.length})</strong>
          <ul style={{ margin: '8px 0 0', paddingLeft: 18 }}>
            {s.alerts.map((a, i) => (
              <li key={`${a.kind}-${a.contractId || i}`} style={{ fontSize: 13 }}>
                {a.contractId ? <Link to={`/contracts/${a.contractId}`}>{a.message}</Link> : a.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="toolbar ct-list-filters" style={{ marginTop: 16 }}>
        <input
          type="search"
          placeholder="Search name, email…"
          value={qDraft}
          onChange={(e) => setQDraft(e.target.value)}
          className="ct-list-search"
          aria-label="Search by name, email, phone, contract number or address"
          title="Name, email, phone, contract number, lot or address"
        />
        <div className="ct-list-projects">
          <MultiSelect value={selectedProjects} onChange={(v) => setParams({ project: v.join(',') })} options={projectOptions} placeholder="All projects" allLabel="All projects" label="Projects" showSingle />
        </div>
        <select value={f.clientType} onChange={(e) => setParams({ clientType: e.target.value })} aria-label="Client type">
          {CLIENT_TYPE_OPTIONS.map(([v, l]) => (
            <option key={v || 'any'} value={v}>
              {l}
            </option>
          ))}
        </select>
        <select value={f.reminders} onChange={(e) => setParams({ reminders: e.target.value })} aria-label="Payment reminders">
          <option value="">Reminders: any</option>
          <option value="on">Reminders on</option>
          <option value="off">Reminders off</option>
        </select>
        <select value={f.sort} onChange={(e) => setParams({ sort: e.target.value })} aria-label="Sort">
          {SORT_OPTIONS.map(([v, l]) => (
            <option key={v || 'default'} value={v}>
              {l}
            </option>
          ))}
        </select>
      </div>
      <div className="toolbar ct-list-chips" style={{ marginTop: 0 }}>
        <div className="chip-group ct-chips" role="group" aria-label="Status">
          {STATUS_CHIPS.map((c) => (
            <button key={c.value || 'all'} type="button" className={`chip${f.status === c.value ? ' active' : ''}`} aria-pressed={f.status === c.value} onClick={() => setParams({ status: c.value })} title={c.title}>
              {c.label}
            </button>
          ))}
        </div>
        <button type="button" className={`chip ct-chip-solo${f.due === '7d' ? ' active' : ''}`} aria-pressed={f.due === '7d'} onClick={() => setParams({ due: f.due === '7d' ? '' : '7d' })}>
          Due in 7 days
        </button>
        {f.missed && (
          <button type="button" className="chip ct-chip-solo active" aria-pressed="true" onClick={() => setParams({ missed: '' })} title="Remove this filter">
            Missed payments <MonIcon name="x" size={12} />
          </button>
        )}
        {f.needsAttention && (
          <button type="button" className="chip ct-chip-solo active" aria-pressed="true" onClick={() => setParams({ needsAttention: '' })} title="Remove this filter">
            Needs attention <MonIcon name="x" size={12} />
          </button>
        )}
        {hasFilters && (
          <button type="button" className="secondary small" onClick={clearFilters}>
            Clear filters
          </button>
        )}
        <div style={{ flex: 1 }} />
        <div className="muted ct-list-count" aria-live="polite">
          {rows ? plural(rows.total, 'contract') : ''}
          {loadingRows ? ' · loading…' : ''}
        </div>
      </div>

      {rowsErr && (
        <div className="card alert alert-err" role="alert" style={{ padding: '12px 16px' }}>
          <strong>The contract list could not be loaded.</strong> {sentence(rowsErr)}
          <div className="ct-actions">
            <button type="button" className="secondary small" onClick={refresh} disabled={loadingRows}>
              {loadingRows ? 'Trying again…' : 'Try again'}
            </button>
          </div>
        </div>
      )}

      {!rowsErr && narrow && (
        <div className="ct-ccards" aria-busy={loadingRows || undefined}>
          {items.map((r) => (
            <ContractCard key={r._id} r={r} {...rowProps} />
          ))}
          {rows == null && loadingRows && <div className="card muted ct-empty">Loading contracts…</div>}
          {emptyState && <div className="card ct-empty">{emptyState}</div>}
        </div>
      )}

      {!rowsErr && !narrow && (
        <div className="card ct-table-wrap" style={{ padding: 0 }} aria-busy={loadingRows || undefined}>
          <table className="compact-table ct-contracts-table">
            <thead>
              <tr>
                <th>Client</th>
                <SortTh label="Property" k="lot" sort={f.sort} onSort={(v) => setParams({ sort: v })} />
                <SortTh label="Plan" k="package" sort={f.sort} onSort={(v) => setParams({ sort: v })} />
                <SortTh label="Status" k="status" sort={f.sort} onSort={(v) => setParams({ sort: v })} />
                <th>Signing / setup</th>
                <th>Next step</th>
                <th title="When something last happened, and what">Updated</th>
                <th>
                  <span className="ct-sr-only">Check DocuSign</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map((r) => (
                <ContractRow key={r._id} r={r} {...rowProps} />
              ))}
              {rows == null && loadingRows && (
                <tr>
                  <td colSpan={8} className="muted ct-empty">
                    Loading contracts…
                  </td>
                </tr>
              )}
              {emptyState && (
                <tr>
                  <td colSpan={8} className="ct-empty">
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
            {plural(rows.total, 'contract')}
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

      {manager && (
        <div className="card ct-billing-emails">
          <div className="ct-head">
            <h3>Billing emails for every contract</h3>
          </div>
          <div className="ct-switch-row">
            <div>
              <div className="ct-switch-name">Payment reminders</div>
              <div className="ct-cell-sub">An email before each monthly charge. Each contract can also turn its own off.</div>
            </div>
            <span className={`ct-switch-state${remindersOn ? ' is-on' : ''}`}>{remindersOn ? 'On' : 'Off'}</span>
            <button type="button" className="secondary small" onClick={() => toggleGlobal('reminders', 'paymentRemindersEnabled', 'Payment reminders')} disabled={Boolean(toggling)}>
              {toggling === 'reminders' ? 'Saving…' : remindersOn ? 'Turn off' : 'Turn on'}
            </button>
          </div>
          <div className="ct-switch-row">
            <div>
              <div className="ct-switch-name">Receipts</div>
              <div className="ct-cell-sub">An email with the receipt after every payment.</div>
            </div>
            <span className={`ct-switch-state${receiptsOn ? ' is-on' : ''}`}>{receiptsOn ? 'On' : 'Off'}</span>
            <button type="button" className="secondary small" onClick={() => toggleGlobal('auto-invoices', 'autoSendInvoices', 'Receipts')} disabled={Boolean(toggling)}>
              {toggling === 'auto-invoices' ? 'Saving…' : receiptsOn ? 'Turn off' : 'Turn on'}
            </button>
          </div>
          <div className="muted ct-card-note" style={{ marginTop: 8 }}>
            Branding, plan prices, reminder timing, templates and the Stripe and DocuSign connections are in <Link to="/contracts/settings">Alarm Monitoring settings</Link>.
          </div>
        </div>
      )}

      {newModal}
    </div>
  );
}
