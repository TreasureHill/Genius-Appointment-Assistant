import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { GuardedLink } from '../components/Access.jsx';
import { api } from '../api';
import { useTimezone } from '../timezone.jsx';
import Tile from '../components/Tile.jsx';
import MultiSelect from '../components/MultiSelect.jsx';
import MonitoringNav, { MonIcon, UnavailableCard, apiUnavailable } from '../components/contracts/MonitoringNav.jsx';
import { ActivationsChurnChart, CollectedFailedChart, MrrLineChart, PackageMixBars, monthLong } from '../components/contracts/AnalyticsCharts.jsx';
import { downloadFile, fmtMoney } from '../components/contracts/bits.jsx';
import { errText, fmtDayIn, plural, whenText } from '../components/contracts/fmt.js';
import '../components/contracts/ct-admin.css';
import '../components/contracts/ct-monitoring.css';

// Revenue & analytics for alarm monitoring (design §5 Revenue, payload §4.8
// from GET /api/contracts/analytics?months=&project=). KPI tiles, the
// 12/24-month charts, package mix, by-project table, upcoming charges, past
// due aging and the payments CSV export. Filters (range, projects) live in
// the URL. All money comes in cents → fmtMoney; the client never computes
// tax.

const RANGES = [12, 24];
const CUSTOM_PROJECT = 'custom'; // the server's bucket for clients without a lot
const AGING = [
  { key: 'd0_30', label: '0–30 days', level: 1 },
  { key: 'd31_60', label: '31–60 days', level: 2 },
  { key: 'd61_90', label: '61–90 days', level: 3 },
  { key: 'd90p', label: 'Over 90 days', level: 4 },
];

const money = (c) => fmtMoney(Number(c) || 0) || '$0.00';

// "+$120.00" / "−$40.00" / "$0.00"
function signedMoney(c) {
  const n = Number(c) || 0;
  return `${n > 0 ? '+' : n < 0 ? '−' : ''}${fmtMoney(Math.abs(n))}`;
}

// failedRate30d: a 0..1 ratio (or an already-percent number above 1).
function fmtRate(v) {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  const n = Number(v);
  const pct = n <= 1 ? n * 100 : n;
  return `${pct.toFixed(pct >= 10 || pct === 0 ? 0 : 1)}%`;
}
function ratePct(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return n <= 1 ? n * 100 : n;
}

function pctChange(cur, prev) {
  const c = Number(cur) || 0;
  const p = Number(prev) || 0;
  if (!p) return null;
  return ((c - p) / p) * 100;
}

// aging.<bucket> is {cents, count} in the contract; tolerate a bare number
// plus <bucket>Count / <bucket>Cents siblings.
function agingBucket(aging, key) {
  if (!aging) return { cents: 0, count: 0 };
  const b = aging[key];
  if (b && typeof b === 'object') return { cents: Number(b.cents != null ? b.cents : b.amountCents) || 0, count: Number(b.count) || 0 };
  return { cents: Number(aging[`${key}Cents`] != null ? aging[`${key}Cents`] : typeof b === 'number' ? b : 0) || 0, count: Number(aging[`${key}Count`]) || 0 };
}

function todayIso() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function DeltaHint({ pct, label }) {
  if (pct == null) return <span>{label}</span>;
  const up = pct > 0;
  const flat = Math.abs(pct) < 0.5;
  return (
    <span className={flat ? '' : `ct-delta ${up ? 'up' : 'down'}`}>
      {!flat && <MonIcon name={up ? 'trendUp' : 'trendDown'} size={12} />}
      {flat ? 'same as' : `${up ? '+' : '−'}${Math.abs(pct).toFixed(Math.abs(pct) >= 10 ? 0 : 1)}% vs`} last month
    </span>
  );
}

export default function Revenue() {
  const [searchParams, setSearchParams] = useSearchParams();
  const { timezone: tz } = useTimezone();
  const [projects, setProjects] = useState([]);
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  const [loading, setLoading] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [exporting, setExporting] = useState(false);
  const [msg, setMsg] = useState('');
  const [taxLabel, setTaxLabel] = useState('Tax'); // Setting.alarm.taxLabel ('HST' by default), editable in Monitoring settings

  const months = Number(searchParams.get('months')) === 24 ? 24 : 12;
  const project = searchParams.get('project') || '';

  function setParam(k, v) {
    const next = new URLSearchParams(searchParams);
    if (v == null || v === '') next.delete(k);
    else next.set(k, String(v));
    setSearchParams(next, { replace: true });
  }

  useEffect(() => {
    api
      .get('/api/projects')
      .then((r) => setProjects(Array.isArray(r) ? r : []))
      .catch(() => {});
  }, []);

  // The tax label is configurable (GET /api/settings → alarm.tax.taxLabel);
  // keep the generic "Tax" when the settings cannot be read.
  useEffect(() => {
    let live = true;
    api
      .get('/api/settings')
      .then((s) => {
        const a = (s && s.alarm) || {};
        const label = (a.tax && a.tax.taxLabel) || a.taxLabel || '';
        if (live && label) setTaxLabel(String(label).slice(0, 20));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    let live = true;
    setLoading(true);
    const p = new URLSearchParams({ months: String(months) });
    if (project) p.set('project', project);
    api
      .get(`/api/contracts/analytics?${p.toString()}`)
      .then((d) => {
        if (!live) return;
        setData(d && typeof d === 'object' ? d : null);
        setErr(null);
      })
      .catch((e) => live && setErr(e))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [months, project, refreshKey]);

  const refresh = () => setRefreshKey((k) => k + 1);

  const series = useMemo(() => (data && Array.isArray(data.months) ? data.months : []), [data]);
  const k = (data && data.kpis) || {};
  // Accounts per project = billing accounts (active, past due, unpaid), the
  // statuses the MRR column and the "Billing accounts" tile count. An older
  // server without `accounts` sends active only.
  const accountsOf = (p) => Number(p.accounts != null ? p.accounts : p.active) || 0;
  const byProject = (data && Array.isArray(data.byProject) ? data.byProject : []).slice().sort((a, b) => (b.mrrCents || 0) - (a.mrrCents || 0) || accountsOf(b) - accountsOf(a));
  const upcoming = (data && Array.isArray(data.upcoming30d) ? data.upcoming30d : []).slice().sort((a, b) => new Date(a.chargeDate) - new Date(b.chargeDate));
  const upcomingTotal = upcoming.reduce((n, u) => n + (Number(u.totalCents) || 0), 0);
  const aging = AGING.map((b) => ({ ...b, ...agingBucket(data && data.aging, b.key) }));
  const agingTotal = aging.reduce((n, b) => n + b.cents, 0);
  const agingCount = aging.reduce((n, b) => n + b.count, 0);
  const collectedDelta = pctChange(k.collectedThisMonthCents, k.collectedLastMonthCents);
  const thisMonth = series.length ? series[series.length - 1].month : '';
  const failedPct = ratePct(k.failedRate30d);
  // Custom clients have no project: the server groups them in one bucket
  // (project value 'custom') for the filter, the CSV and the table below.
  const projectOptions = [...projects.map((p) => ({ value: p._id, label: p.name })), { value: CUSTOM_PROJECT, label: 'Custom clients' }];
  const selectedProjects = project ? project.split(',') : [];
  const unavailable = err && apiUnavailable(err);
  const projectTotals = byProject.reduce(
    (t, p) => ({ accounts: t.accounts + accountsOf(p), mrr: t.mrr + (Number(p.mrrCents) || 0), collected: t.collected + (Number(p.collectedCents) || 0) }),
    { accounts: 0, mrr: 0, collected: 0 }
  );

  async function exportCsv() {
    setExporting(true);
    setMsg('');
    try {
      const first = series.length ? series[0].month : '';
      const from = first ? `${first}-01` : '';
      const to = todayIso();
      const p = new URLSearchParams();
      if (from) p.set('from', from);
      p.set('to', to);
      if (project) p.set('project', project);
      await downloadFile(`/api/contracts/payments.csv?${p.toString()}`, `monitoring-payments-${from || 'all'}-to-${to}.csv`);
    } catch (e) {
      setMsg(`Error: ${errText(e)}`);
    } finally {
      setExporting(false);
    }
  }

  return (
    <div>
      <MonitoringNav
        actions={
          <>
            <button type="button" className="secondary" onClick={refresh} disabled={loading} title="Recompute the numbers">
              <MonIcon name="refresh" /> {loading ? 'Loading…' : 'Refresh'}
            </button>
            <button type="button" className="secondary" onClick={exportCsv} disabled={exporting || !data} title="Every payment in the selected range and projects, as CSV">
              <MonIcon name="download" /> {exporting ? 'Exporting…' : 'Export payments CSV'}
            </button>
          </>
        }
      />

      <div className="page-head">
        <div>
          <h1 className="ct-title">
            Revenue &amp; analytics
            {data && data.testMode && (
              <span className="ct-test-mode" title="Stripe is using a test key: no real money moves">
                TEST MODE
              </span>
            )}
          </h1>
          <div className="ct-sub">
            Monthly recurring revenue, collections, churn and what is coming up for alarm monitoring. MRR and ARR are before tax; collected amounts include it.
          </div>
        </div>
      </div>

      <div className="toolbar">
        <div className="chip-group" role="group" aria-label="Range">
          {RANGES.map((n) => (
            <button key={n} type="button" className={`chip${months === n ? ' active' : ''}`} aria-pressed={months === n} onClick={() => setParam('months', n === 12 ? '' : String(n))}>
              {n} months
            </button>
          ))}
        </div>
        <div style={{ minWidth: 220 }}>
          <MultiSelect value={selectedProjects} onChange={(v) => setParam('project', v.join(','))} options={projectOptions} placeholder="All projects" allLabel="All projects" label="Projects" showSingle />
        </div>
        <div style={{ flex: 1 }} />
        <div className="muted" style={{ fontSize: 12 }} aria-live="polite">
          {loading ? 'Updating…' : data && data.generatedAt ? `Generated ${whenText(data.generatedAt, tz)}` : ''}
        </div>
      </div>

      {msg && <div className={msg.startsWith('Error') ? 'error' : 'success'}>{msg}</div>}

      {err && unavailable && <UnavailableCard what="Revenue analytics" error={err} onRetry={refresh} busy={loading} />}
      {err && !unavailable && (
        <div className="card alert alert-err" role="alert" style={{ padding: '12px 16px' }}>
          <strong>The analytics could not be loaded.</strong>
          <div className="muted" style={{ fontSize: 13 }}>
            {errText(err)}
          </div>
          <button type="button" className="secondary small" style={{ marginTop: 8 }} onClick={refresh} disabled={loading}>
            {loading ? 'Retrying…' : 'Try again'}
          </button>
        </div>
      )}
      {!data && !err && <div className="muted">Loading…</div>}

      {data && (
        <>
          <div className="tiles ct-kpis">
            <Tile label="MRR" value={money(k.mrrCents)} hint={`${money(k.arrCents)} ARR · before tax`} title="Monthly recurring revenue before tax: active, past due and unpaid subscriptions" />
            <Tile label="ARR" value={money(k.arrCents)} hint="MRR × 12" />
            <Tile
              label="Billing accounts"
              value={k.activeCount || 0}
              accent={k.activeCount ? 'ok' : ''}
              hint={k.pastDueCount ? `incl. ${plural(k.pastDueCount, 'account')} past due` : 'active, past due and unpaid'}
              title="Subscriptions being billed: active, past due and unpaid"
            />
            <Tile label="New this month" value={k.newThisMonth || 0} accent={k.newThisMonth ? 'ok' : ''} hint={thisMonth ? `activations in ${monthLong(thisMonth)}` : 'activations'} />
            <Tile label="Churned this month" value={k.churnedThisMonth || 0} accent={k.churnedThisMonth ? 'err' : ''} hint="subscriptions that ended" />
            <Tile
              label="Net new MRR"
              value={signedMoney(k.netNewMrrCents)}
              accent={Number(k.netNewMrrCents) > 0 ? 'ok' : Number(k.netNewMrrCents) < 0 ? 'err' : ''}
              hint="this month, before tax"
              title="MRR gained from activations minus MRR lost to churn this month"
            />
            <Tile
              label="Collected this month"
              value={money(k.collectedThisMonthCents)}
              hint={<DeltaHint pct={collectedDelta} label={`last month ${money(k.collectedLastMonthCents)}`} />}
              title="Payments that went through this month, including tax"
            />
            <Tile label="Collected YTD" value={money(k.collectedYtdCents)} hint="this calendar year, incl. tax" />
            <Tile
              label="Outstanding"
              value={money(k.outstandingCents)}
              accent={k.pastDueCount ? 'err' : ''}
              hint={k.pastDueCount ? `${plural(k.pastDueCount, 'contract')} past due` : 'nothing past due'}
              title="Open and failed invoices not yet collected"
            />
            <Tile label="Refunded YTD" value={money(k.refundedYtdCents)} />
            <Tile
              label="Failed rate (30 d)"
              value={fmtRate(k.failedRate30d)}
              accent={failedPct >= 10 ? 'err' : failedPct >= 3 ? 'warn' : ''}
              hint="failed charges ÷ charges attempted"
            />
            <Tile label="ARPA" value={money(k.arpaCents)} hint="average revenue per account / month" />
            <Tile label={`${taxLabel} collected YTD`} value={money(k.taxCollectedYtdCents)} hint="tax collected on payments this calendar year" />
            <Tile label="Avg months active" value={Number(k.avgMonthsActive || 0).toFixed(1)} hint="per account" />
          </div>

          <div className="ct-two-col">
            <div className="card">
              <div className="ct-card-head">
                <h3>MRR by month</h3>
                <span className="ct-sub">Last {months} months · before tax</span>
              </div>
              <MrrLineChart months={series} />
            </div>
            <div className="card">
              <div className="ct-card-head">
                <h3>Collected vs failed</h3>
                <span className="ct-sub">Incl. tax · failed = charges that did not go through</span>
              </div>
              <CollectedFailedChart months={series} />
            </div>
          </div>

          <div className="ct-two-col">
            <div className="card">
              <div className="ct-card-head">
                <h3>Activations vs churn</h3>
                <span className="ct-sub">Subscriptions started and ended per month</span>
              </div>
              <ActivationsChurnChart months={series} />
            </div>
            <div className="card">
              <div className="ct-card-head">
                <h3>Package mix</h3>
                <span className="ct-sub">Billing accounts (active, past due, unpaid) by package</span>
              </div>
              <PackageMixBars packageMix={data.packageMix} />
            </div>
          </div>

          <div className="ct-two-col">
            <div className="card" style={{ padding: 0 }}>
              <div className="ct-card-head" style={{ padding: '16px 18px 6px' }}>
                <h3>By project</h3>
                <span className="ct-sub">Billing accounts, MRR and all-time collected</span>
              </div>
              {byProject.length === 0 ? (
                <div className="ct-chart-empty">No contracts yet.</div>
              ) : (
                <div className="ct-table-wrap">
                  <table className="compact-table" style={{ minWidth: 420 }}>
                    <thead>
                      <tr>
                        <th>Project</th>
                        <th className="ct-num" title="Billing accounts: active, past due and unpaid">
                          Accounts
                        </th>
                        <th className="ct-num">MRR</th>
                        <th className="ct-num">Collected</th>
                      </tr>
                    </thead>
                    <tbody>
                      {byProject.map((p, i) => (
                        <tr key={p.projectId || p.name || i}>
                          <td>
                            {p.projectId === CUSTOM_PROJECT ? (
                              <Link to="/contracts/clients?clientType=custom" title="Clients without a builder lot">
                                {p.name || 'Custom clients'}
                              </Link>
                            ) : p.projectId ? (
                              <GuardedLink module="appointments" to={`/projects/${p.projectId}`}>
                                {p.name || 'Unnamed project'}
                              </GuardedLink>
                            ) : (
                              p.name || <span className="muted">No project</span>
                            )}
                          </td>
                          <td className="ct-num">{accountsOf(p)}</td>
                          <td className="ct-num">{money(p.mrrCents)}</td>
                          <td className="ct-num">{money(p.collectedCents)}</td>
                        </tr>
                      ))}
                      {byProject.length > 1 && (
                        <tr className="ct-total">
                          <td>Total</td>
                          <td className="ct-num">{projectTotals.accounts}</td>
                          <td className="ct-num">{money(projectTotals.mrr)}</td>
                          <td className="ct-num">{money(projectTotals.collected)}</td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
            <div className="card">
              <div className="ct-card-head">
                <h3>Past-due aging</h3>
                <span className="ct-sub">Unpaid invoices by days overdue</span>
              </div>
              <div className="ct-aging" role="list" aria-label="Past-due aging">
                {aging.map((b) => (
                  <div key={b.key} className={`ct-aging-tile age-${b.level}${b.cents || b.count ? ' has-amount' : ''}`} role="listitem">
                    <div className="ct-label">{b.label}</div>
                    <div className="ct-aging-value">{money(b.cents)}</div>
                    <div className="muted" style={{ fontSize: 11.5 }}>
                      {plural(b.count, 'invoice')}
                    </div>
                  </div>
                ))}
              </div>
              <div className="muted" style={{ fontSize: 12.5, marginTop: 10 }}>
                {agingTotal || agingCount ? (
                  <>
                    <strong style={{ color: 'var(--text)' }}>{money(agingTotal)}</strong> overdue across {plural(agingCount, 'invoice')}. Past-due clients are listed under{' '}
                    <Link to="/contracts/clients?status=past_due,unpaid">Clients</Link>.
                  </>
                ) : (
                  'Nothing is overdue.'
                )}
              </div>
            </div>
          </div>

          <div className="card" style={{ padding: 0 }}>
            <div className="ct-card-head" style={{ padding: '16px 18px 6px' }}>
              <h3>Upcoming charges · next 30 days</h3>
              <span className="ct-sub">
                {upcoming.length ? `${plural(upcoming.length, 'charge')} · ${money(upcomingTotal)} incl. tax` : 'What Stripe will charge next'}
              </span>
            </div>
            {upcoming.length === 0 ? (
              <div className="ct-chart-empty">No charges due in the next 30 days.</div>
            ) : (
              <div className="ct-table-wrap">
                <table className="compact-table" style={{ minWidth: 560 }}>
                  <thead>
                    <tr>
                      <th>Charge date</th>
                      <th>Homeowner</th>
                      <th>Contract</th>
                      <th className="ct-num">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {upcoming.map((u, i) => (
                      <tr key={`${u.contractId || u.number || i}-${u.chargeDate || i}`}>
                        <td className="nowrap">{fmtDayIn(u.chargeDate, tz) || <span className="muted">—</span>}</td>
                        <td>{u.homeowner || <span className="muted">—</span>}</td>
                        <td className="nowrap">{u.contractId ? <Link to={`/contracts/${u.contractId}`}>{u.number || 'Open'}</Link> : u.number || '—'}</td>
                        <td className="ct-num">{money(u.totalCents)}</td>
                      </tr>
                    ))}
                    <tr className="ct-total">
                      <td colSpan={3}>Total ({plural(upcoming.length, 'charge')})</td>
                      <td className="ct-num">{money(upcomingTotal)}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
            MRR history counts each contract whose billing had started by the end of the month and had not ended before it began, at its contracted price before
            tax. Per-contract detail is on the <Link to="/contracts">Contracts</Link> tab; prices and tax settings are in{' '}
            <Link to="/contracts/settings">Alarm Monitoring settings</Link>.
          </div>
        </>
      )}
    </div>
  );
}
