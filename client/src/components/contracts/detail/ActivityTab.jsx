import { useState } from 'react';
import { Link } from 'react-router-dom';
import { EventList } from '../LotContractCard.jsx';
import { ContractStatusChip } from '../bits.jsx';
import { dayText } from '../fmt.js';
import { CardHead, Empty } from './parts.jsx';

// Activity tab: everything that happened to this agreement, newest first,
// 25 at a time, and the other agreements of the same household or lot.

const PAGE = 25;

export default function ActivityTab({ d, tz }) {
  const [shown, setShown] = useState(PAGE);
  const events = d.events || [];
  const history = (d.history || []).filter((h) => String(h._id) !== String(d.contract._id));
  return (
    <div className="cd-stack">
      <section className="card" aria-labelledby="cd-activity-title">
        <CardHead icon="activity" title="Activity" id="cd-activity-title" sub={events.length ? `${events.length} ${events.length === 1 ? 'entry' : 'entries'}, newest first` : ''} />
        {events.length === 0 ? (
          <Empty icon="activity" title="Nothing recorded yet" />
        ) : (
          <>
            <EventList events={events.slice(0, shown)} tz={tz} custom={Boolean(d.client && d.client.type === 'custom')} />
            {events.length > shown && (
              <div className="cd-actions">
                <button type="button" className="secondary small" onClick={() => setShown((n) => n + PAGE)}>
                  Show {Math.min(PAGE, events.length - shown)} more ({events.length - shown} older)
                </button>
              </div>
            )}
          </>
        )}
      </section>
      {history.length > 0 && (
        <section className="card" aria-labelledby="cd-related-title">
          <CardHead icon="restart" title="Other agreements" id="cd-related-title" sub="Same household or lot" />
          <ul className="cd-related">
            {history.map((h) => (
              <li key={h._id}>
                <Link to={`/contracts/${h._id}`} className="cd-mono">
                  {h.number}
                </Link>
                <ContractStatusChip status={h.status} />
                <span className="cd-quiet">
                  {h.isCurrent ? 'Current · ' : ''}
                  Created {dayText(h.createdAt, tz)}
                  {String(h._id) === String(d.contract.replacedBy) ? ' · replaced this one' : ''}
                  {String(h._id) === String(d.contract.regeneratedFrom) ? ' · this one replaced it' : ''}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
