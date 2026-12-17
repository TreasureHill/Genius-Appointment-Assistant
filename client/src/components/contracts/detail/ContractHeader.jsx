import { useId } from 'react';
import { Link } from 'react-router-dom';
import RefreshButton from '../RefreshButton.jsx';
import { ContractStatusChip, StatusChip } from '../bits.jsx';
import { Icon, MoreMenu } from './parts.jsx';
import { statusLine } from './nextAction.js';

// The contract page header (§10): household, property, client type, status,
// agreement and account numbers, one sentence on where things stand, the
// DocuSign / Stripe check, the More menu and ONE primary next action.
//
// Props:
//   d            detail payload
//   tz           office time zone
//   primary      {key, label, icon, disabledReason?} | null (nextAction.js)
//   onPrimary(key)
//   busy         the key of the running action ('' when idle)
//   menuItems    MoreMenu items
//   onRefreshed  RefreshButton answer (a detail payload with `refresh`)
export default function ContractHeader({ d, tz, primary, onPrimary, busy, menuItems, onRefreshed }) {
  const whyId = useId();
  const c = d.contract;
  const a = d.actions || {};
  const e = c.envelope || {};
  const client = d.client || {};
  const cfg = d.config || {};
  const alarm = c.alarm || {};
  const lot = c.lot && typeof c.lot === 'object' ? c.lot : null;
  const names = (c.purchasers || []).map((p) => p.name).filter(Boolean);
  const title = client.householdName || names.join(' and ') || c.number;
  const property = client.propertyLabel || (c.property && c.property.address) || '';
  const isCustom = (client.type || c.clientType) === 'custom';
  const sent = c.status === 'sent';
  const signing = d.signing || {};
  const showRefresh = Boolean(a.refresh);
  const line = statusLine(d, tz);

  return (
    <header className="cd-header">
      <Link to="/contracts" className="cd-back">
        <Icon name="back" size={14} /> All contracts
      </Link>
      <div className="cd-title-row">
        <h1 className="cd-h1">{title}</h1>
        <ContractStatusChip status={c.status} />
        <span className="cd-mini-tag is-neutral" title={isCustom ? 'A client with no builder lot' : 'A home on a builder lot'}>
          {isCustom ? 'Custom client' : 'Builder lot'}
        </span>
        {c.isCurrent === false && <StatusChip tone="muted">Replaced</StatusChip>}
        {cfg.stripeMode === 'test' && (
          <span className="cd-test-mode" title="Stripe is in test mode: no real charges">
            TEST MODE
          </span>
        )}
      </div>
      <div className="cd-sub">
        {property && (
          <span className="cd-sub-item">
            <Icon name="home" size={14} />
            {lot ? <Link to={`/lots/${lot._id}`}>{property}</Link> : <span>{property}</span>}
          </span>
        )}
        <span className="cd-sub-item">
          <Icon name="file" size={14} />
          <span>
            Agreement <span className="cd-mono">{c.number}</span>
          </span>
        </span>
        <span className="cd-sub-item">
          <Icon name="shield" size={14} />
          {alarm.accountNumber ? (
            <span>
              Account <span className="cd-mono">{alarm.accountNumber}</span>
            </span>
          ) : (
            <span className="muted">No account number yet</span>
          )}
        </span>
      </div>
      {line && <p className="cd-status-line">{line}</p>}
      <div className="cd-head-actions">
        {showRefresh && (
          <RefreshButton
            contractId={c._id}
            lastCheckedAt={signing.lastCheckedAt || e.lastSyncedAt || null}
            nextCheckAt={signing.nextCheckAt || null}
            envelopeStatus={e.status || ''}
            variant={sent ? 'labelled' : 'compact'}
            label={sent ? 'Check DocuSign' : 'Check for updates'}
            tz={tz}
            onRefreshed={onRefreshed}
          />
        )}
        <MoreMenu items={menuItems} label="More" />
        {primary && (
          <button
            type="button"
            className={`cd-primary${primary.danger ? ' danger' : ''}`}
            onClick={() => onPrimary(primary.key)}
            disabled={Boolean(primary.disabledReason) || Boolean(busy)}
            aria-describedby={primary.disabledReason ? whyId : undefined}
          >
            <Icon name={primary.icon} size={16} />
            {busy === primary.key ? 'Working…' : primary.label}
          </button>
        )}
        {primary && primary.disabledReason && (
          <div id={whyId} className="cd-head-why">
            {primary.disabledReason}
          </div>
        )}
      </div>
    </header>
  );
}
