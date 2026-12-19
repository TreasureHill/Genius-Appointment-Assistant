import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../../../api';
import { errText } from '../fmt.js';
import { Help, Msg, Unavailable, fmtWhen, isUnavailable, listOf } from './shared.jsx';

// Monitoring → Settings → Webhook log: the incoming Stripe / DocuSign events
// (GET /api/contracts/webhooks?status=&limit= → { items, counts, byProvider,
// providers }) with a Retry for failed ones (POST /api/contracts/webhooks/
// :id/retry → { ok, result, row }; a handler failure is HTTP 200 with
// ok:false, a claim held by another worker is 409). Payloads are never shown.

const STATUS_CHIPS = [
  { value: '', label: 'All' },
  { value: 'failed', label: 'Failed' },
  { value: 'processing', label: 'Processing' },
  { value: 'processed', label: 'Processed' },
  { value: 'ignored', label: 'Ignored' },
];
const STATUS_META = {
  processing: { label: 'Processing', badge: 'contacted' },
  processed: { label: 'Processed', badge: 'ok' },
  failed: { label: 'Failed', badge: 'err' },
  ignored: { label: 'Ignored', badge: 'completed' },
};
const PROVIDER_LABEL = { stripe: 'Stripe', docusign: 'DocuSign' };
const STALE_MS = 5 * 60 * 1000;
const LIMIT = 100;

function ActivityIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 12h4l3 8 4-16 3 8h4" />
    </svg>
  );
}

export default function WebhookLog({ tz }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const status = searchParams.get('status') || '';
  const [rows, setRows] = useState(null);
  const [meta, setMeta] = useState(null); // { counts, providers } from the server (totals across every page)
  const [err, setErr] = useState(null);
  const [loading, setLoading] = useState(false);
  const [retrying, setRetrying] = useState('');
  const [msg, setMsg] = useState('');
  const [refreshKey, setRefreshKey] = useState(0);
  const [loadedAt, setLoadedAt] = useState(null);

  function setStatus(v) {
    const p = new URLSearchParams(searchParams);
    if (v) p.set('status', v);
    else p.delete('status');
    setSearchParams(p, { replace: true });
  }

  useEffect(() => {
    let live = true;
    setLoading(true);
    setErr(null);
    const qs = new URLSearchParams({ limit: String(LIMIT) });
    if (status) qs.set('status', status);
    api
      .get(`/api/contracts/webhooks?${qs.toString()}`)
      .then((r) => {
        if (!live) return;
        setRows(listOf(r, 'webhooks'));
        const env = r && typeof r === 'object' && !Array.isArray(r) ? r : {};
        setMeta({ counts: env.counts && typeof env.counts === 'object' ? env.counts : null, providers: env.providers && typeof env.providers === 'object' ? env.providers : null });
        setLoadedAt(new Date());
      })
      .catch((e) => live && setErr(e))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [status, refreshKey]);

  async function retry(row) {
    setRetrying(row._id);
    setMsg('');
    const name = row.type || row.eventId;
    try {
      const r = await api.post(`/api/contracts/webhooks/${row._id}/retry`, {});
      const fresh = r && r.row && typeof r.row === 'object' ? r.row : null;
      const st = fresh ? fresh.status : '';
      const label = STATUS_META[st] ? STATUS_META[st].label.toLowerCase() : st || 'unknown';
      if (r && r.ok === false) {
        // The handler ran and threw: the row is back to 'failed' with the error recorded.
        const why = (r.result && (r.result.message || r.result.error)) || (fresh && fresh.lastError) || 'processing_failed';
        setMsg(`Error: Retry of ${name} failed (${why}); the event is ${label}. See the Error column for details.`);
      } else {
        setMsg(`Retried ${name}: now ${label}.`);
      }
      setRefreshKey((k) => k + 1);
    } catch (e) {
      if (Number(e.status) === 409) setMsg(`Error: ${name} is being processed by another worker right now; try again in a minute.`);
      else setMsg(`Error: ${errText(e)}`);
    } finally {
      setRetrying('');
    }
  }

  const now = Date.now();
  const isStale = (r) => r.status === 'processing' && r.startedAt && now - new Date(r.startedAt).getTime() > STALE_MS;
  // Stale detection is client-side (needs startedAt); the per-status totals
  // come from the server so the chips count every event, not only the ≤ LIMIT
  // rows of the current filter.
  const stuck = (rows || []).filter(isStale).length;
  const counts = meta && meta.counts;
  const countFor = (v) => (counts ? Number(v ? counts[v] : counts.total) : NaN);
  const localFailed = (rows || []).filter((r) => r.status === 'failed').length;
  const providers = meta && meta.providers;
  const noneConfigured = Boolean(providers) && !(providers.stripe && providers.stripe.configured) && !(providers.docusign && providers.docusign.configured);
  const shownTotal = rows ? countFor(status) : NaN;
  const kindWord = status ? `${status} ` : '';
  const summary = !rows
    ? ''
    : Number.isFinite(shownTotal) && shownTotal > rows.length
      ? `${rows.length.toLocaleString()} of ${shownTotal.toLocaleString()} ${kindWord}events shown`
      : `${rows.length}${!Number.isFinite(shownTotal) && rows.length >= LIMIT ? '+' : ''} ${kindWord}event${rows.length === 1 ? '' : 's'}`;

  return (
    <div className="card">
      <div className="ct-head">
        <h2>
          <ActivityIcon /> Webhook log
        </h2>
        <div style={{ flex: 1 }} />
        <span className="muted" style={{ fontSize: 12 }}>
          {loadedAt ? `Updated ${loadedAt.toLocaleTimeString()}` : ''}
          {loading ? ' · loading…' : ''}
        </span>
        <button type="button" className="secondary small" onClick={() => setRefreshKey((k) => k + 1)} disabled={loading}>
          Refresh
        </button>
      </div>
      <p className="muted" style={{ marginTop: 0, fontSize: 13 }}
      >
        Every Stripe and DocuSign event the server received (last 90 days, newest first, up to {LIMIT}). A failed event did not update the contract: fix the
        cause (see the error) and retry; the handler re-reads the object from the provider, so a retry is always safe. Payloads are not shown here.
      </p>

      <div className="toolbar" style={{ marginBottom: 10 }}>
        <div className="chip-group" role="group" aria-label="Status">
          {STATUS_CHIPS.map((c) => {
            const n = countFor(c.value);
            const shown = Number.isFinite(n) ? n : c.value === 'failed' && localFailed ? localFailed : null;
            return (
              <button key={c.value || 'all'} type="button" className={`chip${status === c.value ? ' active' : ''}`} onClick={() => setStatus(c.value)} aria-pressed={status === c.value}>
                {c.label}
                {shown != null && shown > 0 ? ` (${shown.toLocaleString()})` : ''}
              </button>
            );
          })}
        </div>
        <div style={{ flex: 1 }} />
        <span className="muted" style={{ fontSize: 12 }}>
          {summary}
          {stuck ? ` · ${stuck} stuck in processing` : ''}
        </span>
      </div>
      <Msg msg={msg} style={{ marginBottom: 8 }} />

      {err && isUnavailable(err) && <Unavailable err={err} what="The webhook log" />}
      {err && !isUnavailable(err) && <div className="error">{errText(err)}</div>}
      {!err && rows == null && <div className="muted">Loading events…</div>}
      {!err && rows != null && rows.length === 0 && (
        <div className="muted" style={{ padding: '14px 0' }}>
          {status
            ? `No ${status} events.`
            : noneConfigured
              ? 'No webhook events yet: neither Stripe nor DocuSign is configured on this server (see Stripe and DocuSign). Events arrive once their keys and webhook endpoints are set up.'
              : 'No webhook events received yet. Stripe and DocuSign post here once the endpoints under Stripe and DocuSign are set up.'}
        </div>
      )}
      {!err && rows && rows.length > 0 && (
        <div className="ct-table-wrap">
          <table className="compact-table cts-wh-table">
            <thead>
              <tr>
                <th>Received</th>
                <th>Provider</th>
                <th>Event</th>
                <th>Object</th>
                <th>Status</th>
                <th className="cts-num">Attempts</th>
                <th>Error</th>
                <th>Processed</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const meta = STATUS_META[r.status] || { label: r.status || '—', badge: 'pending' };
                const stale = isStale(r);
                const canRetry = r.status === 'failed' || stale;
                const error = r.lastError || r.error || '';
                return (
                  <tr key={r._id}>
                    <td className="nowrap">{fmtWhen(r.receivedAt || r.createdAt, tz) || '—'}</td>
                    <td>
                      <span className={`badge ${r.provider === 'stripe' ? 'scheduled' : 'contacted'}`}>{PROVIDER_LABEL[r.provider] || r.provider}</span>
                    </td>
                    <td className="ct-mono" title={r.eventId}>
                      {r.type || <span className="muted">—</span>}
                    </td>
                    <td className="ct-mono" style={{ maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={r.objectId}>
                      {r.objectId || <span className="muted">—</span>}
                    </td>
                    <td>
                      <span className={`badge ${meta.badge}`}>{meta.label}</span>
                      {stale && (
                        <span className="badge err" style={{ marginLeft: 4 }} title="Started over 5 minutes ago and never finished (server restart?)">
                          stuck
                        </span>
                      )}
                    </td>
                    <td className="cts-num">{r.attempts ?? 0}</td>
                    <td className="cts-err-cell" title={error}>
                      {error || <span className="muted">—</span>}
                    </td>
                    <td className="nowrap muted" style={{ fontSize: 12 }}>
                      {r.processedAt ? fmtWhen(r.processedAt, tz) : '—'}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      {canRetry && (
                        <button type="button" className="secondary small" onClick={() => retry(r)} disabled={!!retrying}>
                          {retrying === r._id ? 'Retrying…' : 'Retry'}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <Help style={{ marginTop: 10 }}>
        “Ignored” = an event type the app does not act on (expected). Repeated failures usually mean a contract the event refers to is missing, or Stripe /
        DocuSign is not configured on this server.
      </Help>
    </div>
  );
}
