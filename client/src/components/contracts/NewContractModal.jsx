import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api';
import { fmtDateTime } from '../../time';
import { ContractStatusBadge } from './bits.jsx';
import ContractSendModal from './ContractSendModal.jsx';
import { useDialogFocus } from './dialog.jsx';
import { errText, fmtDay } from './fmt.js';
import './ct-admin.css';
import './ct-monitoring.css';

// "New contract" from the Contracts page: pick a lot, then the same dialog as
// the lot page's "Prepare agreement".
//
// Lots come from GET /api/contracts/candidate-lots?filter=all|closed|
// appointment&q= (design §4.7): every lot with buyers, filtered by closing
// flag or booked appointment, each with its current contract so a lot that
// already has one is listed but cannot be picked. The answer repeats the
// Settings switch `requireClosedLot`: when it is on, the picker starts on
// "Closed" and says so; off (the default) it starts on "All lots".
//
// Older servers without that route answer 404: the picker then falls back to
// the original closed-lots query (GET /api/lots?closed=1) with a hint.
//
// With `requireClosedLot` on, the other filters still list unclosed lots (so
// staff can see what is coming) but those rows cannot be picked: the server
// would refuse with lot_not_closed anyway.
const FILTERS = [
  { value: 'all', label: 'All lots' },
  { value: 'closed', label: 'Closed' },
  { value: 'appointment', label: 'Appointment booked' },
];
const LOT_STATUS_LABEL = { scheduled: 'appointment booked', completed: 'appointment done', contacted: 'contacted', pending: 'pending' };

// The picker's dialog card (dialog.jsx useDialogFocus): Tab and Shift+Tab
// stay inside it, Escape closes it (not while a lot is opening), and the
// focus goes back to the button that opened it. The search box starts with
// the focus. Once a lot is picked the send dialog replaces it with its own.
function PickerDialog({ onClose, busy, initialFocus, children }) {
  const cardRef = useRef(null);
  useDialogFocus(cardRef, onClose, { closeDisabled: busy });
  useEffect(() => {
    if (initialFocus && initialFocus.current) initialFocus.current.focus({ preventScroll: true });
  }, [initialFocus]);
  return (
    <div className="modal-overlay" onClick={onClose}>
      <div ref={cardRef} tabIndex={-1} className="card" role="dialog" aria-modal="true" aria-labelledby="ct-newc-title" onClick={(e) => e.stopPropagation()}>
        {children}
      </div>
    </div>
  );
}

// The old /api/lots rows → the candidate-lots row shape.
function fromLegacyLot(l) {
  return {
    _id: l._id,
    lotNumber: l.lotNumber || '',
    address: l.address || '',
    model: l.model || '',
    project: { _id: l.project && l.project._id, name: (l.project && l.project.name) || '' },
    buyers: l.buyers || [],
    closing: { closed: Boolean(l.closing && l.closing.closed), closingDate: (l.closing && l.closing.closingDate) || null },
    calendlyEvent: { startTime: (l.calendlyEvent && l.calendlyEvent.startTime) || null },
    status: l.status || 'pending',
    contract: l.contract ? { _id: l.contract._id, number: l.contract.number, status: l.contract.status } : null,
  };
}

export default function NewContractModal({ onClose, onCreated }) {
  // Lots are marked closed with Mark closed in the Alarm Monitoring card of
  // their lot page, which Alarm Monitoring staff open too (everyone here has
  // Alarm Monitoring): a lot that still has to close links to its lot page.
  const [q, setQ] = useState('');
  // null = not chosen yet: 'all' until the server says closed lots are required.
  const [filter, setFilter] = useState(null);
  const [requireClosedLot, setRequireClosedLot] = useState(null);
  const [legacy, setLegacy] = useState(false);
  const [lots, setLots] = useState(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [lot, setLot] = useState(null);
  const [opening, setOpening] = useState('');
  const searchRef = useRef(null);

  const effectiveFilter = filter || (requireClosedLot ? 'closed' : 'all');

  useEffect(() => {
    let live = true;
    setLoading(true);
    const t = setTimeout(async () => {
      const qs = q.trim() ? `&q=${encodeURIComponent(q.trim())}` : '';
      try {
        if (legacy) {
          const r = await api.get(`/api/lots?closed=1&limit=100${qs}`);
          if (!live) return;
          setLots((Array.isArray(r) ? r : []).map(fromLegacyLot));
          setErr('');
        } else {
          const r = await api.get(`/api/contracts/candidate-lots?filter=${effectiveFilter}&limit=150${qs}`);
          if (!live) return;
          const items = (r && Array.isArray(r.items) ? r.items : []).filter((l) => l && l._id);
          const required = Boolean(r && r.requireClosedLot);
          setRequireClosedLot(required);
          // First answer with the switch on: start on "Closed" (one more
          // request) unless the user already picked a filter.
          if (required && filter == null && effectiveFilter !== 'closed') return;
          setLots(items);
          setErr('');
        }
      } catch (e) {
        if (!live) return;
        if (!legacy && e.status === 404) {
          // Server without the v2 route: use the original closed-lots list.
          setLegacy(true);
          return;
        }
        setErr(errText(e));
        setLots([]);
      } finally {
        if (live) setLoading(false);
      }
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q, effectiveFilter, legacy]); // eslint-disable-line react-hooks/exhaustive-deps

  async function pick(l) {
    setOpening(l._id);
    setErr('');
    try {
      // Full lot (buyers, model, closing, project) for the prefill.
      const d = await api.get(`/api/lots/${l._id}`);
      setLot(d.lot);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setOpening('');
    }
  }

  if (lot) {
    return (
      <ContractSendModal
        lot={lot}
        contract={null}
        onClose={onClose}
        onSaved={(detail, { close } = {}) => {
          if (close) onCreated(detail);
        }}
      />
    );
  }

  const closedOnly = legacy || requireClosedLot === true;
  const emptyText = (() => {
    const what = closedOnly || effectiveFilter === 'closed' ? 'closed lots' : effectiveFilter === 'appointment' ? 'lots with a booked appointment' : 'lots with buyers';
    return q.trim() ? `No ${what} match “${q.trim()}”.` : `No ${what} yet.`;
  })();

  return (
    <PickerDialog onClose={onClose} busy={Boolean(opening)} initialFocus={searchRef}>
      <div className="ct-head">
        <h2 id="ct-newc-title">New monitoring contract</h2>
        <div style={{ flex: 1 }} />
        <button type="button" className="secondary small" onClick={onClose}>
          Close
        </button>
      </div>
      <p className="muted" style={{ fontSize: 13, marginTop: 0 }}>
        {closedOnly ? (
          <>
            Choose a closed lot{legacy ? '' : ' (Alarm Monitoring settings require the home to have closed; a lot that has not closed links to its lot page instead)'}.{' '}
            To close a lot, open its lot page (from the list below or the <Link to="/board">Board</Link>) and use <em>Mark closed</em> in its
            Alarm Monitoring card.
          </>
        ) : (
          <>
            Choose any lot with buyers: a closed home, a booked appointment, or any lot at all. The buyers, address, project and model prefill
            the agreement. Lots that already have a contract are listed but cannot be picked.
          </>
        )}
      </p>
      <input ref={searchRef} placeholder="Search lot #, address, buyer, email or phone…" value={q} onChange={(e) => setQ(e.target.value)} style={{ marginBottom: 8 }} aria-label="Search lots" />
      {!legacy && (
        <div className="toolbar" style={{ marginBottom: 8, padding: '8px 10px' }}>
          <div className="chip-group" role="group" aria-label="Which lots">
            {FILTERS.map((f) => (
              <button key={f.value} type="button" className={`chip${effectiveFilter === f.value ? ' active' : ''}`} onClick={() => setFilter(f.value)} aria-pressed={effectiveFilter === f.value}>
                {f.label}
              </button>
            ))}
          </div>
          <div style={{ flex: 1 }} />
          <span className="muted" style={{ fontSize: 12 }}>
            {loading ? 'Loading…' : lots ? `${lots.length} ${lots.length === 1 ? 'lot' : 'lots'}` : ''}
          </span>
        </div>
      )}
      {legacy && (
        <div className="muted" style={{ fontSize: 12, marginBottom: 8 }}>
          This server does not have the lot picker filters yet (closed lots only). Deploy the monitoring v2 server build to start agreements from
          appointment-booked lots too.
        </div>
      )}
      {err && (
        <div className="error" role="alert">
          {err}
        </div>
      )}
      {lots == null ? (
        <div className="muted" style={{ padding: 12 }}>
          Loading…
        </div>
      ) : lots.length === 0 ? (
        <div className="muted" style={{ padding: 12 }}>
          {emptyText}
        </div>
      ) : (
        <div className="ct-lot-pick" style={loading ? { opacity: 0.6 } : undefined}>
          {lots.map((l) => {
            const has = Boolean(l.contract);
            const needsClosing = requireClosedLot === true && !(l.closing && l.closing.closed);
            const buyers = (l.buyers || [])
              .map((b) => b.name)
              .filter(Boolean)
              .join(', ');
            const when = l.closing && l.closing.closed
              ? `closed ${fmtDay(l.closing.closingDate) || ''}`.trim()
              : l.calendlyEvent && l.calendlyEvent.startTime
                ? `appointment ${fmtDateTime(l.calendlyEvent.startTime)}`
                : LOT_STATUS_LABEL[l.status] || '';
            const projectName = (l.project && (l.project.marketingName || l.project.name)) || '';
            const summary = (
              <div className="ct-lot-pick-sum">
                <strong>Lot {l.lotNumber}</strong>
                {projectName ? <span className="muted"> · {projectName}</span> : null}
                {l.address ? <span className="muted"> · {l.address}</span> : null}
                <div className="muted" style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {buyers || 'no buyers'}
                  {when ? ` · ${when}` : ''}
                </div>
              </div>
            );
            // Not closed yet (and closed lots are required): its lot page,
            // where Mark closed is, instead of a row that cannot be picked.
            if (needsClosing && !has) {
              return (
                <Link key={l._id} to={`/lots/${l._id}`} className="ct-lot-pick-close ct-lot-pick-row" title="Open the lot page to mark it closed">
                  {summary}
                  <span className="ct-lot-pick-meta">
                    <span className="badge pending">not closed</span>
                    <span className="ct-lot-pick-go">Open lot to close it →</span>
                  </span>
                </Link>
              );
            }
            return (
              <button
                key={l._id}
                type="button"
                className="ct-lot-pick-row"
                disabled={has || needsClosing || !!opening}
                onClick={() => pick(l)}
                title={has ? 'This lot already has a contract' : needsClosing ? 'Mark the lot closed first (Alarm Monitoring settings require it)' : 'Prepare its agreement'}
              >
                {summary}
                <span className="ct-lot-pick-meta">
                  {l.closing && l.closing.closed ? <span className="badge closed">Closed</span> : needsClosing ? <span className="badge pending">not closed</span> : null}
                  {has ? (
                    <>
                      <span className="muted" style={{ fontSize: 12 }}>
                        {l.contract.number}
                      </span>
                      <ContractStatusBadge status={l.contract.status} />
                    </>
                  ) : opening === l._id ? (
                    <span className="muted">Opening…</span>
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </PickerDialog>
  );
}
