import { useMemo, useState } from 'react';
import { fmtMoney } from './bits.jsx';
import './ct-monitoring.css';

// Charts for the Revenue page (GET /api/contracts/analytics, design §4.8).
// Pure SVG, responsive through the viewBox, same build as reviews/TrendChart
// and ContractsChart: hairline grid, 1/2/5 ticks, a hover/focus tooltip on
// every month, a legend and a "Show as table" twin so no value depends on
// hover alone. All money is cents → fmtMoney.
//
//   <MrrLineChart months={payload.months} />            MRR line + area
//   <CollectedFailedChart months={payload.months} />    collected (+ failed stacked on top)
//   <ActivationsChurnChart months={payload.months} />   activations vs churn, side by side
//   <PackageMixBars packageMix={payload.packageMix} />  horizontal bars (count + MRR)

const W = 640;
const H = 230;
const PAD = { top: 18, right: 12, bottom: 30, left: 52 };
const RADIUS = 3;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MIX_COLORS = ['var(--ct-mix-1)', 'var(--ct-mix-2)', 'var(--ct-mix-3)', 'var(--ct-mix-4)'];

// 'YYYY-MM' → "Nov" (and "Jan ’27" at the first slot and at a year boundary).
export function monthLabel(m, i = 1) {
  const [y, mo] = String(m || '').split('-').map(Number);
  const name = MONTHS[(mo || 1) - 1] || String(m || '');
  return i === 0 || mo === 1 ? `${name} ’${String(y || '').slice(2)}` : name;
}

// 'YYYY-MM' → "November 2026"
export function monthLong(m) {
  const [y, mo] = String(m || '').split('-').map(Number);
  const name = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][(mo || 1) - 1];
  return name ? `${name} ${y}` : String(m || '');
}

function fmtTick(cents) {
  const d = cents / 100;
  return d >= 1000 ? `$${(d / 1000).toLocaleString()}k` : `$${d.toLocaleString()}`;
}

// Dollar ticks: a 1/2/5 step giving at most 5 lines.
function ticksForCents(maxCents) {
  const maxD = Math.max(1, maxCents / 100);
  const steps = [5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000, 200000, 500000];
  const step = steps.find((s) => maxD / s <= 5) || steps[steps.length - 1];
  const top = Math.max(step, Math.ceil(maxD / step) * step);
  const out = [];
  for (let v = 0; v <= top; v += step) out.push(v * 100);
  return { top: top * 100, ticks: out };
}

function ticksForCount(max) {
  const steps = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000];
  const step = steps.find((s) => max / s <= 5) || steps[steps.length - 1];
  const top = Math.max(step, Math.ceil(max / step) * step);
  const out = [];
  for (let v = 0; v <= top; v += step) out.push(v);
  return { top, ticks: out };
}

// Rect with rounded top corners and a square bottom.
function roundedTop(x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, w / 2, h));
  if (rr === 0) return `M${x},${y} h${w} v${h} h${-w} z`;
  return `M${x},${y + rr} a${rr},${rr} 0 0 1 ${rr},${-rr} h${w - 2 * rr} a${rr},${rr} 0 0 1 ${rr},${rr} v${h - rr} h${-w} z`;
}

function Grid({ ticks, scale, baseline, fmt }) {
  return ticks.map((v) => {
    const y = baseline - scale(v);
    return (
      <g key={v}>
        <line x1={PAD.left} x2={W - PAD.right} y1={y} y2={y} className={v === 0 ? 'rv-axis' : 'rv-grid'} />
        <text x={PAD.left - 6} y={y + 3.5} textAnchor="end" className="rv-tick">
          {fmt(v)}
        </text>
      </g>
    );
  });
}

function Legend({ items }) {
  return (
    <div className="rv-legend" aria-hidden="true">
      {items.map((l) => (
        <span key={l.label}>
          {l.line ? <i className="ct-legend-line" style={{ borderTopColor: l.color }} /> : <i style={{ background: l.color }} />}
          {l.label}
        </span>
      ))}
    </div>
  );
}

function Frame({ legend, showTable, onToggle, table, children }) {
  return (
    <div className="rv-chart ct-achart">
      <div className="rv-chart-head">
        <Legend items={legend} />
        <button type="button" className="secondary small" onClick={onToggle} aria-pressed={showTable}>
          {showTable ? 'Show chart' : 'Show as table'}
        </button>
      </div>
      {showTable ? table : children}
    </div>
  );
}

function Tooltip({ x, y, children }) {
  return (
    <div className="rv-tooltip" style={{ left: `${(x / W) * 100}%`, top: `${(y / H) * 100}%` }}>
      {children}
    </div>
  );
}

const layout = (n) => {
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  const slot = n ? plotW / n : plotW;
  return { plotW, plotH, slot, baseline: PAD.top + plotH };
};

// ---------------------------------------------------------------------------
// MRR by month (line + soft area)
// ---------------------------------------------------------------------------
export function MrrLineChart({ months = [] }) {
  const [hover, setHover] = useState(null);
  const [table, setTable] = useState(false);

  const model = useMemo(() => {
    const max = Math.max(1, ...months.map((m) => m.mrrCents || 0));
    const { top, ticks } = ticksForCents(max);
    const { plotH, slot, baseline } = layout(months.length);
    const scale = (v) => (v / top) * plotH;
    const pts = months.map((m, i) => {
      const slotX = PAD.left + i * slot;
      return { ...m, i, slotX, slot, x: slotX + slot / 2, y: baseline - scale(m.mrrCents || 0), label: monthLabel(m.month, i) };
    });
    const line = pts.map((p, i) => `${i ? 'L' : 'M'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
    const area = pts.length ? `${line} L${pts[pts.length - 1].x.toFixed(1)},${baseline} L${pts[0].x.toFixed(1)},${baseline} Z` : '';
    return { ticks, scale, baseline, plotH, pts, line, area };
  }, [months]);

  if (!months.length) return <div className="ct-chart-empty">No months to show yet.</div>;
  const { ticks, scale, baseline, plotH, pts, line, area } = model;
  const hovered = hover != null ? pts[hover] : null;
  const last = pts.length - 1;

  return (
    <Frame
      legend={[{ label: 'MRR (before tax)', color: 'var(--ct-mrr)', line: true }]}
      showTable={table}
      onToggle={() => setTable((t) => !t)}
      table={
        <table className="compact-table rv-trend-table">
          <thead>
            <tr>
              <th>Month</th>
              <th className="ct-num">MRR</th>
              <th className="ct-num">Billing accounts</th>
              <th className="ct-num">Change</th>
            </tr>
          </thead>
          <tbody>
            {months.map((m, i) => {
              const prev = i ? months[i - 1].mrrCents || 0 : null;
              const diff = prev == null ? null : (m.mrrCents || 0) - prev;
              return (
                <tr key={m.month}>
                  <td>{monthLong(m.month)}</td>
                  <td className="ct-num">{fmtMoney(m.mrrCents || 0)}</td>
                  <td className="ct-num">{m.activeCount || 0}</td>
                  <td className="ct-num">
                    {diff == null ? (
                      '—'
                    ) : (
                      <span className={diff > 0 ? 'ct-delta up' : diff < 0 ? 'ct-delta down' : undefined}>{`${diff > 0 ? '+' : ''}${fmtMoney(diff)}`}</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      }
    >
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Monthly recurring revenue by month">
        <Grid ticks={ticks} scale={scale} baseline={baseline} fmt={fmtTick} />
        {area && <path className="ct-area" d={area} />}
        {pts.length > 1 && <path className="ct-line" d={line} />}
        {hovered && <line className="ct-hover-line" x1={hovered.x} x2={hovered.x} y1={PAD.top} y2={baseline} />}
        {pts.map((p) => (
          <g key={p.month} className={`rv-slot${hover === p.i ? ' is-hover' : ''}`}>
            <circle className="ct-dot" cx={p.x} cy={p.y} r={hover === p.i ? 4.5 : 3} />
            <text x={p.x} y={H - 10} textAnchor="middle" className={`rv-xlabel${p.i === last ? ' is-strong' : ''}`}>
              {p.label}
            </text>
            <rect
              className="bar-hit"
              x={p.slotX}
              y={PAD.top}
              width={p.slot}
              height={plotH}
              tabIndex={0}
              aria-label={`${monthLong(p.month)}: MRR ${fmtMoney(p.mrrCents || 0)}, ${p.activeCount || 0} active`}
              onMouseEnter={() => setHover(p.i)}
              onMouseLeave={() => setHover(null)}
              onFocus={() => setHover(p.i)}
              onBlur={() => setHover(null)}
            />
          </g>
        ))}
      </svg>
      {hovered && (
        <Tooltip x={hovered.x} y={Math.min(hovered.y, baseline - 8)}>
          <div className="rv-tooltip-title">{monthLong(hovered.month)}</div>
          <div>
            <b>{fmtMoney(hovered.mrrCents || 0)}</b> MRR
          </div>
          <div className="muted-inverse">{hovered.activeCount || 0} billing accounts</div>
        </Tooltip>
      )}
    </Frame>
  );
}

// ---------------------------------------------------------------------------
// Collected vs failed (collected on the baseline, failed stacked on top)
// ---------------------------------------------------------------------------
export function CollectedFailedChart({ months = [] }) {
  const [hover, setHover] = useState(null);
  const [table, setTable] = useState(false);

  const model = useMemo(() => {
    const max = Math.max(1, ...months.map((m) => (m.collectedCents || 0) + (m.failedCents || 0)));
    const { top, ticks } = ticksForCents(max);
    const { plotH, slot, baseline } = layout(months.length);
    const scale = (v) => (v / top) * plotH;
    const barW = Math.min(26, Math.max(8, slot * 0.58));
    const bars = months.map((m, i) => {
      const slotX = PAD.left + i * slot;
      const ch = scale(m.collectedCents || 0);
      const fh = scale(m.failedCents || 0);
      const gap = ch > 0 && fh > 0 ? 2 : 0;
      return { ...m, i, slotX, slot, x: slotX + (slot - barW) / 2, cx: slotX + slot / 2, barW, ch, fh, gap, top: baseline - ch - gap - fh, label: monthLabel(m.month, i) };
    });
    return { ticks, scale, baseline, plotH, bars };
  }, [months]);

  if (!months.length) return <div className="ct-chart-empty">No payments yet.</div>;
  const { ticks, scale, baseline, plotH, bars } = model;
  const hovered = hover != null ? bars[hover] : null;
  const last = bars.length - 1;

  return (
    <Frame
      legend={[
        { label: 'Collected (incl. tax)', color: 'var(--ct-collected)' },
        { label: 'Failed charges', color: 'var(--ct-failed)' },
      ]}
      showTable={table}
      onToggle={() => setTable((t) => !t)}
      table={
        <table className="compact-table rv-trend-table">
          <thead>
            <tr>
              <th>Month</th>
              <th className="ct-num">Collected</th>
              <th className="ct-num">of which tax</th>
              <th className="ct-num">Failed</th>
              <th className="ct-num">Refunded</th>
            </tr>
          </thead>
          <tbody>
            {months.map((m) => (
              <tr key={m.month}>
                <td>{monthLong(m.month)}</td>
                <td className="ct-num">{fmtMoney(m.collectedCents || 0)}</td>
                <td className="ct-num">{fmtMoney(m.collectedTaxCents || 0)}</td>
                <td className="ct-num">{fmtMoney(m.failedCents || 0)}</td>
                <td className="ct-num">{fmtMoney(m.refundedCents || 0)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      }
    >
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Payments collected versus failed charges, by month">
        <Grid ticks={ticks} scale={scale} baseline={baseline} fmt={fmtTick} />
        {bars.map((b) => (
          <g key={b.month} className={`rv-slot${hover === b.i ? ' is-hover' : ''}`}>
            {b.ch > 0 && (
              <path
                className="seg-collected"
                d={b.fh > 0 ? `M${b.x},${baseline - b.ch} h${b.barW} v${b.ch} h${-b.barW} z` : roundedTop(b.x, baseline - b.ch, b.barW, b.ch, RADIUS)}
              />
            )}
            {b.fh > 0 && <path className="seg-failed" d={roundedTop(b.x, b.top, b.barW, b.fh, RADIUS)} />}
            <text x={b.cx} y={H - 10} textAnchor="middle" className={`rv-xlabel${b.i === last ? ' is-strong' : ''}`}>
              {b.label}
            </text>
            <rect
              className="bar-hit"
              x={b.slotX}
              y={PAD.top}
              width={b.slot}
              height={plotH}
              tabIndex={0}
              aria-label={`${monthLong(b.month)}: collected ${fmtMoney(b.collectedCents || 0)}, failed ${fmtMoney(b.failedCents || 0)}`}
              onMouseEnter={() => setHover(b.i)}
              onMouseLeave={() => setHover(null)}
              onFocus={() => setHover(b.i)}
              onBlur={() => setHover(null)}
            />
          </g>
        ))}
      </svg>
      {hovered && (
        <Tooltip x={hovered.cx} y={Math.min(hovered.top, baseline - 8)}>
          <div className="rv-tooltip-title">{monthLong(hovered.month)}</div>
          <div>
            <b>{fmtMoney(hovered.collectedCents || 0)}</b> <span style={{ borderBottom: '2px solid var(--ct-collected)' }}>collected</span>
            {hovered.collectedTaxCents ? <span className="muted-inverse"> (tax {fmtMoney(hovered.collectedTaxCents)})</span> : null}
          </div>
          <div>
            <b>{fmtMoney(hovered.failedCents || 0)}</b> <span style={{ borderBottom: '2px solid var(--ct-failed)' }}>failed</span>
          </div>
          {hovered.refundedCents > 0 && <div className="muted-inverse">{fmtMoney(hovered.refundedCents)} refunded</div>}
        </Tooltip>
      )}
    </Frame>
  );
}

// ---------------------------------------------------------------------------
// Activations vs churn (side by side: a lost account is not part of the gains)
// ---------------------------------------------------------------------------
export function ActivationsChurnChart({ months = [] }) {
  const [hover, setHover] = useState(null);
  const [table, setTable] = useState(false);

  const model = useMemo(() => {
    const max = Math.max(1, ...months.map((m) => Math.max(m.newActivations || 0, m.churned || 0)));
    const { top, ticks } = ticksForCount(max);
    const { plotH, slot, baseline } = layout(months.length);
    const scale = (v) => (v / top) * plotH;
    const pairGap = 2;
    const barW = Math.min(14, Math.max(5, (slot * 0.62 - pairGap) / 2));
    const bars = months.map((m, i) => {
      const slotX = PAD.left + i * slot;
      const x = slotX + (slot - (barW * 2 + pairGap)) / 2;
      const ah = scale(m.newActivations || 0);
      const chh = scale(m.churned || 0);
      return { ...m, i, slotX, slot, x, x2: x + barW + pairGap, cx: slotX + slot / 2, barW, ah, chh, top: baseline - Math.max(ah, chh), label: monthLabel(m.month, i) };
    });
    return { ticks, scale, baseline, plotH, bars };
  }, [months]);

  if (!months.length) return <div className="ct-chart-empty">No activity yet.</div>;
  const { ticks, scale, baseline, plotH, bars } = model;
  const hovered = hover != null ? bars[hover] : null;
  const last = bars.length - 1;

  return (
    <Frame
      legend={[
        { label: 'Activations', color: 'var(--ct-act)' },
        { label: 'Churned', color: 'var(--ct-churn)' },
      ]}
      showTable={table}
      onToggle={() => setTable((t) => !t)}
      table={
        <table className="compact-table rv-trend-table">
          <thead>
            <tr>
              <th>Month</th>
              <th className="ct-num">Activations</th>
              <th className="ct-num">Churned</th>
              <th className="ct-num">Net</th>
              <th className="ct-num">Accounts at month end</th>
            </tr>
          </thead>
          <tbody>
            {months.map((m) => {
              const net = (m.newActivations || 0) - (m.churned || 0);
              return (
                <tr key={m.month}>
                  <td>{monthLong(m.month)}</td>
                  <td className="ct-num">{m.newActivations || 0}</td>
                  <td className="ct-num">{m.churned || 0}</td>
                  <td className="ct-num" style={{ color: net > 0 ? 'var(--ok)' : net < 0 ? 'var(--danger)' : undefined, fontWeight: net ? 600 : 400 }}>
                    {net > 0 ? `+${net}` : net}
                  </td>
                  <td className="ct-num">{m.activeCount || 0}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      }
    >
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Account activations versus churn, by month">
        <Grid ticks={ticks} scale={scale} baseline={baseline} fmt={(v) => v.toLocaleString()} />
        {bars.map((b) => (
          <g key={b.month} className={`rv-slot${hover === b.i ? ' is-hover' : ''}`}>
            {b.ah > 0 && <path className="seg-act" d={roundedTop(b.x, baseline - b.ah, b.barW, b.ah, RADIUS)} />}
            {b.chh > 0 && <path className="seg-churn" d={roundedTop(b.x2, baseline - b.chh, b.barW, b.chh, RADIUS)} />}
            <text x={b.cx} y={H - 10} textAnchor="middle" className={`rv-xlabel${b.i === last ? ' is-strong' : ''}`}>
              {b.label}
            </text>
            <rect
              className="bar-hit"
              x={b.slotX}
              y={PAD.top}
              width={b.slot}
              height={plotH}
              tabIndex={0}
              aria-label={`${monthLong(b.month)}: ${b.newActivations || 0} activations, ${b.churned || 0} churned`}
              onMouseEnter={() => setHover(b.i)}
              onMouseLeave={() => setHover(null)}
              onFocus={() => setHover(b.i)}
              onBlur={() => setHover(null)}
            />
          </g>
        ))}
      </svg>
      {hovered && (
        <Tooltip x={hovered.cx} y={Math.min(hovered.top, baseline - 8)}>
          <div className="rv-tooltip-title">{monthLong(hovered.month)}</div>
          <div>
            <b>{hovered.newActivations || 0}</b> <span style={{ borderBottom: '2px solid var(--ct-act)' }}>activations</span>
          </div>
          <div>
            <b>{hovered.churned || 0}</b> <span style={{ borderBottom: '2px solid var(--ct-churn)' }}>churned</span>
          </div>
          <div className="muted-inverse">{hovered.activeCount || 0} accounts at month end</div>
        </Tooltip>
      )}
    </Frame>
  );
}

// ---------------------------------------------------------------------------
// Package mix: horizontal bars, one per package (count, share, MRR)
// ---------------------------------------------------------------------------
export function PackageMixBars({ packageMix = [] }) {
  const rows = (packageMix || []).filter(Boolean);
  const total = rows.reduce((n, r) => n + (r.count || 0), 0);
  const max = Math.max(1, ...rows.map((r) => r.count || 0));
  if (!rows.length || !total) return <div className="ct-chart-empty">No billing accounts yet.</div>;
  return (
    <div role="list" aria-label="Package mix" className="rv-mix">
      {rows.map((r, i) => {
        const pct = total ? Math.round((100 * (r.count || 0)) / total) : 0;
        const color = MIX_COLORS[i % MIX_COLORS.length];
        // Label and numbers on one line, the bar under them, so a long plan
        // name stays readable on a phone instead of being cut off.
        return (
          <div key={r.key || r.label || i} className="rv-mix-row" role="listitem">
            <div className="rv-mix-head">
              <span className="rv-mix-label">
                <span className="ct-swatch" style={{ background: color }} aria-hidden="true" />
                {r.label || r.key || '—'}
              </span>
              <span className="rv-mix-hint">
                {r.count || 0} · {pct}% · {fmtMoney(r.mrrCents || 0)}/mo
              </span>
            </div>
            <div className="rv-bar" aria-hidden="true">
              <span style={{ width: `${(100 * (r.count || 0)) / max}%`, background: color }} />
            </div>
          </div>
        );
      })}
    </div>
  );
}
