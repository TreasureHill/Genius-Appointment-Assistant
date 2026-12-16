import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { ActivityRow } from './Activity.jsx';
import { useTimezone } from '../timezone.jsx';
import { fmtDateTime, fmtDayLabel, fmtTime, relativeTime } from '../time';
import { usePricingConfig } from '../components/contracts/bits.jsx';
import { useAuth } from '../auth.jsx';
import { authErrorText } from '../access.js';
import { GuardedLink } from '../components/Access.jsx';

function RecentActivity() {
  const [items, setItems] = useState([]);
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const pageSize = 10;

  useEffect(() => {
    let live = true;
    setLoading(true);
    api
      .get(`/api/activity?page=${page}&pageSize=${pageSize}`)
      .then((r) => {
        if (!live) return;
        setItems(r.items || []);
        setPages(r.pages || 1);
        setTotal(r.total || 0);
      })
      .catch(() => {})
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [page]);

  return (
    <>
      <h2 style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        Recent activity
        <Link to="/activity" style={{ fontSize: 13, fontWeight: 400 }}>
          full log →
        </Link>
      </h2>
      <div className="card" style={{ padding: 0 }}>
        <table className="compact-table">
          <thead>
            <tr>
              <th>When</th>
              <th>Type</th>
              <th>Project</th>
              <th>Lot</th>
              <th>To</th>
              <th>Detail</th>
            </tr>
          </thead>
          <tbody>
            {items.map((it) => (
              <ActivityRow key={it._id} item={it} />
            ))}
            {!loading && items.length === 0 && (
              <tr>
                <td colSpan={6} className="muted" style={{ textAlign: 'center', padding: 16 }}>
                  No activity yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="pagination">
        <div className="muted" style={{ fontSize: 12 }}>
          {total.toLocaleString()} total
        </div>
        <div style={{ flex: 1 }} />
        <button className="secondary" disabled={page <= 1 || loading} onClick={() => setPage(page - 1)}>
          ‹ Prev
        </button>
        <span className="muted" style={{ fontSize: 12, padding: '0 6px' }}>
          Page {page} of {pages}
        </span>
        <button className="secondary" disabled={page >= pages || loading} onClick={() => setPage(page + 1)}>
          Next ›
        </button>
      </div>
    </>
  );
}

function Tile({ label, value, hint, accent, to, title }) {
  const inner = (
    <div className={`tile ${accent ? `tile-${accent}` : ''}`} style={to ? { cursor: 'pointer' } : undefined}>
      <div className="label">{label}</div>
      <div className="value">{value ?? 0}</div>
      {hint && <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>{hint}</div>}
    </div>
  );
  if (!to) return inner;
  return (
    <Link to={to} style={{ textDecoration: 'none', color: 'inherit' }} title={title || 'Open'}>
      {inner}
    </Link>
  );
}

function Health({ name, h }) {
  if (!h) return null;
  const cls = h.ok ? 'badge ok' : 'badge err';
  return (
    <div className="health-cell">
      <div className="muted" style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.4 }}>
        {name}
      </div>
      <span className={cls}>{h.ok ? 'connected' : 'disconnected'}</span>
      {h.message && (
        <div className="muted" style={{ fontSize: 11, marginTop: 2, maxWidth: 240 }}>
          {h.message}
        </div>
      )}
    </div>
  );
}

// Stripe / DocuSign cells: same look as Health, plus "not set up" when the
// integration has no keys yet (that is not an outage).
function IntegrationHealth({ name, h, extra }) {
  if (!h) return null;
  if (!h.configured) {
    return (
      <div className="health-cell">
        <div className="muted" style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.4 }}>
          {name}
        </div>
        <span className="badge pending">not set up</span>
        <div className="muted" style={{ fontSize: 11, marginTop: 2, maxWidth: 240 }}>
          {/* Stripe / DocuSign live under Alarm Monitoring settings › Integrations. */}
          <GuardedLink module="monitoring" level="manager" to="/contracts/settings?tab=integrations" fallback="set up in Alarm Monitoring settings">
            configure in Alarm Monitoring settings
          </GuardedLink>
        </div>
      </div>
    );
  }
  const untested = !h.checkedAt;
  return (
    <div className="health-cell">
      <div className="muted" style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.4 }}>
        {name}
        {extra}
      </div>
      <span className={`badge ${untested ? 'pending' : h.ok ? 'ok' : 'err'}`}>{untested ? 'not tested' : h.ok ? 'connected' : 'disconnected'}</span>
      {h.message && (
        <div className="muted" style={{ fontSize: 11, marginTop: 2, maxWidth: 240 }}>
          {h.message}
        </div>
      )}
    </div>
  );
}

const cad = new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD' });

export default function Dashboard() {
  const [d, setD] = useState(null);
  const [err, setErr] = useState('');
  const { timezone: ctxTz } = useTimezone();
  // Alarm tiles and the Stripe / DocuSign health need Alarm Monitoring access
  // (the server leaves the alarm block out without it, too).
  const monitoring = useAuth().can('monitoring');
  // The tax label is configurable (Alarm Monitoring settings › Packages & pricing).
  const pricing = usePricingConfig();

  useEffect(() => {
    api
      .get('/api/dashboard')
      .then(setD)
      .catch((e) => setErr(authErrorText(e, 'The dashboard could not be loaded.')));
  }, []);

  if (err) return <div className="card alert alert-err">{err}</div>;
  if (!d) return <div className="muted">Loading…</div>;

  const tz = d.timezone || ctxTz;
  const messages = d.messages || {};
  const zero = { email: { out: 0 }, sms: { out: 0, in: 0 }, calendly: { in: 0 }, call: { out: 0 } };
  const m24 = { ...zero, ...(messages.last24h || {}) };
  const m7 = { ...zero, ...(messages.last7d || {}) };
  const outbox = d.outboxByStatus || {};
  const health = d.health || {};
  const queued = outbox.pending || 0;
  const callsWaiting = (d.callQueue?.queued || 0) + (d.callQueue?.calling || 0);
  const sched = d.schedule || {};
  const windowHint = sched.open
    ? `send window open until ${fmtTime(sched.closesAt, tz)}`
    : sched.nextOpening
      ? `send window closed · opens ${fmtDayLabel(sched.nextOpening, tz)} ${fmtTime(sched.nextOpening, tz)}`
      : 'send window: no days enabled';

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 style={{ margin: 0 }}>Dashboard</h1>
          <div className="muted" style={{ fontSize: 13 }}>
            Live status of your campaigns, providers, and Calendly sync.
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <Link to="/board" className="btn-link">
            Board →
          </Link>
          <Link to="/queue" className="btn-link">
            Queue{queued + callsWaiting > 0 ? ` (${queued + callsWaiting})` : ''} →
          </Link>
        </div>
      </div>

      <div className="card health-card">
        <div className="health-row">
          <Health name="Email (SMTP)" h={health.smtp} />
          <Health name="SMS (Twilio)" h={health.twilio} />
          <Health name="Aria calls" h={health.aria} />
          <Health name="Calendly" h={health.calendly} />
          {monitoring && <IntegrationHealth name="Payments (Stripe)" h={health.stripe} extra={health.stripe?.mode === 'test' ? ' · test mode' : ''} />}
          {monitoring && <IntegrationHealth name="DocuSign" h={health.docusign} />}
          <div className="health-cell">
            <div className="muted" style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.4 }}>
              Sending
            </div>
            <span className={`badge ${health.senderPaused ? 'err' : 'ok'}`}>
              {health.senderPaused ? 'paused' : 'running'}
            </span>
            <div className="muted" style={{ fontSize: 11, marginTop: 2, maxWidth: 260 }}>
              {windowHint}
              {health.remindersPaused ? ' · reminders paused' : ''}
            </div>
            {health.lastCalendlySync && (
              <div className="muted" style={{ fontSize: 11, marginTop: 2 }}>
                Last Calendly sync: {fmtDateTime(health.lastCalendlySync, tz)}
              </div>
            )}
          </div>
        </div>
      </div>

      <h2>Lots by status</h2>
      <div className="tiles">
        {['pending', 'contacted', 'scheduled', 'completed', 'opted_out'].map((s) => (
          <Tile
            key={s}
            label={s.replace('_', ' ')}
            value={(d.lotsByStatus || {})[s] || 0}
            accent={s === 'scheduled' ? 'ok' : s === 'opted_out' ? 'err' : ''}
          />
        ))}
      </div>

      {monitoring && d.alarm === null && (
        // The server could not work the numbers out (its alarm block failed);
        // the rest of the dashboard is fine.
        <>
          <h2 style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            Alarm Monitoring
            <Link to="/contracts" style={{ fontSize: 13, fontWeight: 400 }}>
              contracts →
            </Link>
          </h2>
          <div className="muted" role="status" style={{ fontSize: 13, marginBottom: 12 }}>
            Alarm Monitoring numbers are unavailable right now. Reload the page in a moment; the Contracts page has the details.
          </div>
        </>
      )}
      {monitoring && d.alarm && (
        <>
          <h2 style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            Alarm Monitoring
            <Link to="/contracts" style={{ fontSize: 13, fontWeight: 400 }}>
              contracts →
            </Link>
          </h2>
          <div className="tiles">
            <Tile label="Active subscriptions" value={d.alarm.active || 0} accent={d.alarm.active ? 'ok' : ''} to="/contracts?status=active" title="Active monitoring contracts" />
            <Tile label={`MRR (before ${pricing.taxLabel})`} value={cad.format((d.alarm.mrrCents || 0) / 100)} to="/contracts" title="Monthly recurring monitoring revenue" />
            <Tile
              label="Past due"
              value={d.alarm.pastDue || 0}
              accent={d.alarm.pastDue ? 'err' : ''}
              to="/contracts?status=past_due%2Cunpaid"
              title="Contracts with a failed payment"
              hint={d.alarm.pastDue ? 'click to follow up' : undefined}
            />
          </div>
        </>
      )}

      <h2>Waiting to go out</h2>
      <div className="tiles">
        <Tile
          label="Emails & texts queued"
          value={queued}
          to="/queue"
          title="Open the queue"
          hint={
            d.nextSendAt
              ? `next: ${fmtDayLabel(d.nextSendAt, tz)} ${fmtTime(d.nextSendAt, tz)} (${relativeTime(d.nextSendAt)})`
              : 'nothing queued'
          }
        />
        <Tile
          label="Calls queued"
          value={callsWaiting}
          to="/queue"
          title="Open the queue"
          hint={d.callQueue?.calling ? 'one call in progress' : callsWaiting ? 'Aria dials one at a time' : 'no calls waiting'}
        />
        <Tile
          label="Failed sends"
          value={outbox.failed || 0}
          accent={(outbox.failed || 0) > 0 ? 'err' : ''}
          to="/activity?status=failed"
          title="Open the activity log filtered to failed sends"
          hint={(outbox.failed || 0) > 0 ? 'click to see which lots' : undefined}
        />
      </div>

      <h2>Sent</h2>
      <div className="tiles">
        <Tile label="Emails (24h)" value={m24.email.out} to="/activity?type=email" title="Emails in the activity log" />
        <Tile label="Texts (24h)" value={m24.sms.out} to="/activity?type=sms" title="Texts in the activity log" />
        <Tile label="Aria calls (24h)" value={m24.call?.out || 0} to="/activity?type=call" title="Calls in the activity log" />
        <Tile label="Replies received (24h)" value={m24.sms.in} to="/activity?direction=in" title="Inbound texts" />
        <Tile label="Calendly matches (24h)" value={m24.calendly.in} to="/activity?type=calendly" title="Calendly activity" />
        <Tile label="Emails (7d)" value={m7.email.out} />
        <Tile label="Texts (7d)" value={m7.sms.out} />
        <Tile label="Aria calls (7d)" value={m7.call?.out || 0} />
      </div>

      {d.recentFailures && d.recentFailures.length > 0 && (
        <>
          <h2>
            Failed sends ({d.recentFailures.length}
            {d.recentFailures.length >= 15 ? '+' : ''})
            <Link to="/activity?status=failed" style={{ fontSize: 13, fontWeight: 400, marginLeft: 10 }}>
              all failed →
            </Link>
            <span className="muted" style={{ fontWeight: 400, fontSize: 12, marginLeft: 8 }}>
              click a row for the error and message
            </span>
          </h2>
          <div className="card" style={{ padding: 0 }}>
            <table className="compact-table">
              <thead>
                <tr>
                  <th>When</th>
                  <th>Type</th>
                  <th>Project</th>
                  <th>Lot</th>
                  <th>To</th>
                  <th>Detail</th>
                </tr>
              </thead>
              <tbody>
                {d.recentFailures.map((f) => (
                  <ActivityRow key={f._id} item={{ ...f, _id: `f-${f._id}`, kind: 'message' }} />
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {d.bouncedLots && d.bouncedLots.length > 0 && (
        <>
          <h2>
            Bad recipient addresses ({d.bouncedLots.length})
            <span className="muted" style={{ fontWeight: 400, fontSize: 12, marginLeft: 8 }}>
              recipient was rejected — fix or update the email/phone
            </span>
          </h2>
          <div className="card" style={{ padding: 0 }}>
            <table>
              <thead>
                <tr>
                  <th>Lot</th>
                  <th>Project</th>
                  <th>Bounces</th>
                  <th>Last error</th>
                  <th>When</th>
                </tr>
              </thead>
              <tbody>
                {d.bouncedLots.map((b) => (
                  <tr key={b._id}>
                    <td>
                      <Link to={`/lots/${b._id}`}>Lot {b.lotNumber}</Link>
                    </td>
                    <td>{b.project?.name}</td>
                    <td>{b.bounceCount}</td>
                    <td className="error" style={{ fontSize: 12 }}>{b.lastBounceError}</td>
                    <td className="nowrap">{fmtDateTime(b.lastBounceAt, tz)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {d.unmatchedCalendly && d.unmatchedCalendly.count > 0 && (
        <>
          <h2>
            Unmatched Calendly events ({d.unmatchedCalendly.count}){' '}
            <Link to="/calendly" style={{ fontSize: 13 }}>
              manage →
            </Link>
          </h2>
          <div className="card" style={{ padding: 0 }}>
            <table>
              <thead>
                <tr>
                  <th>Event time</th>
                  <th>Invitee</th>
                  <th>Event</th>
                </tr>
              </thead>
              <tbody>
                {d.unmatchedCalendly.recent.map((e) => (
                  <tr key={e._id}>
                    <td className="nowrap">{fmtDateTime(e.eventStartTime, tz)}</td>
                    <td>
                      <div>
                        <strong>{e.inviteeName || '—'}</strong>
                      </div>
                      <div className="muted" style={{ fontSize: 12 }}>
                        {e.inviteeEmail}
                      </div>
                    </td>
                    <td>{e.eventName}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {d.warnings && d.warnings.length > 0 && (
        <>
          <h2>
            Warnings
            <span className="muted" style={{ fontWeight: 400, fontSize: 12, marginLeft: 8 }}>
              upcoming appointments only — cleared automatically once the date passes
            </span>
          </h2>
          <div className="card">
            {d.warnings.map((w) => (
              <div key={w._id} style={{ padding: '6px 0', borderBottom: '1px dashed var(--border)' }}>
                <Link to={`/lots/${w._id}`}>
                  Lot {w.lotNumber} ({w.project?.name})
                </Link>
                {w.calendlyEvent?.startTime && (
                  <span className="muted" style={{ fontSize: 12, marginLeft: 6 }}>
                    booked {fmtDateTime(w.calendlyEvent.startTime, tz)}
                  </span>
                )}{' '}
                — <span className="muted">{w.calendlyWarning}</span>
              </div>
            ))}
          </div>
        </>
      )}

      <h2>Per project</h2>
      <div className="card" style={{ padding: 0 }}>
        <table>
          <thead>
            <tr>
              <th>Project</th>
              <th>Total</th>
              <th>Pending</th>
              <th>Contacted</th>
              <th>Scheduled</th>
              <th>Completed</th>
              <th>Opted out</th>
              <th style={{ minWidth: 120 }}>Mix</th>
            </tr>
          </thead>
          <tbody>
            {(d.perProject || []).map((p) => {
              const total = p.totalLots || 0;
              const seg = (k) => (total ? ((p.byStatus[k] || 0) / total) * 100 : 0);
              return (
                <tr key={p._id}>
                  <td>
                    <Link to={`/projects/${p._id}`}>{p.name}</Link>
                  </td>
                  <td>{total}</td>
                  <td>{p.byStatus.pending}</td>
                  <td>{p.byStatus.contacted}</td>
                  <td>{p.byStatus.scheduled}</td>
                  <td>{p.byStatus.completed || 0}</td>
                  <td>{p.byStatus.opted_out}</td>
                  <td>
                    <div className="mini-bar">
                      <span className="seg-pending" style={{ width: `${seg('pending')}%` }} />
                      <span className="seg-contacted" style={{ width: `${seg('contacted')}%` }} />
                      <span className="seg-scheduled" style={{ width: `${seg('scheduled')}%` }} />
                      <span className="seg-completed" style={{ width: `${seg('completed')}%` }} />
                      <span className="seg-opted_out" style={{ width: `${seg('opted_out')}%` }} />
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <RecentActivity />
    </div>
  );
}
