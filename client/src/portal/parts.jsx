import { useState } from 'react';
import { Link } from 'react-router-dom';
import Icon from './icons.jsx';
import { papi } from './portalApi.js';
import { errText, useBrand } from './portalAuth.jsx';
import { useContract } from './PortalData.jsx';
import { keepTimesTogether, telHref } from './format.js';
import { Card, EmptyState, LoadingCard, Notice } from './ui.jsx';

// Pieces several portal pages share: the emergency numbers, the "update my
// card" action, and the loading / error / no-agreement states of a page that
// shows one agreement.

/** The emergency block: the contract's (routes/portal emergencyFor) or the brand's. */
export function emergencyOf(contract, brand) {
  const e = (contract && contract.emergency) || {};
  return {
    emergencyNumber: e.emergencyNumber || brand.emergencyNumber || '911',
    monitoringCentreName: e.monitoringCentreName || brand.monitoringCentreName || '',
    monitoringCentrePhone: e.monitoringCentrePhone || brand.monitoringCentrePhone || '',
    monitoringCentrePhoneDigits: e.monitoringCentrePhoneDigits || brand.monitoringCentrePhoneDigits || '',
    officeHours: e.officeHours || brand.officeHours || '',
    phone: e.phone || brand.phone || '',
    phoneDigits: e.phoneDigits || brand.phoneDigits || '',
  };
}

/**
 * Three tap-to-call tiles: emergency services, the monitoring centre (24/7)
 * and the office.
 */
export function EmergencyNumbers({ contract, compact = false }) {
  const brand = useBrand();
  const e = emergencyOf(contract, brand);
  return (
    <ul className={`pt-emergency-grid${compact ? ' is-compact' : ''}`}>
      <li>
        <a className="pt-emergency-item is-urgent" href={telHref(e.emergencyNumber)}>
          <span className="pt-emergency-icon" aria-hidden="true">
            <Icon name="siren" size={20} />
          </span>
          <span className="pt-emergency-label">Emergency services</span>
          <span className="pt-emergency-number">{e.emergencyNumber}</span>
          <span className="pt-emergency-note">Police, fire or ambulance</span>
        </a>
      </li>
      {e.monitoringCentrePhone && (
        <li>
          <a className="pt-emergency-item" href={telHref(e.monitoringCentrePhoneDigits || e.monitoringCentrePhone)}>
            <span className="pt-emergency-icon" aria-hidden="true">
              <Icon name="bell" size={20} />
            </span>
            <span className="pt-emergency-label">Monitoring centre, 24/7</span>
            <span className="pt-emergency-number">{e.monitoringCentrePhone}</span>
            <span className="pt-emergency-note">{e.monitoringCentreName || 'Open every day, all day'}</span>
          </a>
        </li>
      )}
      {e.phone && (
        <li>
          <a className="pt-emergency-item" href={telHref(e.phoneDigits || e.phone)}>
            <span className="pt-emergency-icon" aria-hidden="true">
              <Icon name="phone" size={20} />
            </span>
            <span className="pt-emergency-label">{brand.companyName} office</span>
            <span className="pt-emergency-number">{e.phone}</span>
            <span className="pt-emergency-note">{e.officeHours ? keepTimesTogether(e.officeHours) : 'Billing and account questions'}</span>
          </a>
        </li>
      )}
    </ul>
  );
}

/**
 * Stripe's billing portal (change the card, see invoices), opened for this
 * session only: the link is never stored or emailed.
 * @returns {{open: Function, busy: boolean, error: string, clear: Function}}
 */
export function useBillingPortal(contractId) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function open() {
    setError('');
    setBusy(true);
    try {
      const r = await papi.post(`/api/portal/contracts/${encodeURIComponent(contractId)}/billing-portal`);
      if (r && r.url) {
        window.location.assign(r.url);
        return; // leave busy on: the browser is leaving for Stripe
      }
      setError('The card page could not be opened. Please try again.');
    } catch (err) {
      setError(err.message === 'not_configured' ? 'Card changes are not available online right now. Please call us to update your card.' : errText(err));
    }
    setBusy(false);
  }
  return { open, busy, error, clear: () => setError('') };
}

/**
 * The frame every one-agreement page shares: no agreement on the account,
 * loading, a load error (with Try again). Renders children(contract) when the
 * agreement is in.
 */
export function ContractGate({ children, loadingLines = 4 }) {
  const brand = useBrand();
  const { summary, contract, loading, error, reload } = useContract();
  if (!summary) {
    return (
      <Card>
        <EmptyState icon="file" title="No agreement yet">
          <p>
            There is no monitoring agreement on this account yet. If you think this is a mistake, call {brand.companyName}
            {brand.phone ? (
              <>
                {' '}
                at <a href={telHref(brand.phoneDigits || brand.phone)}>{brand.phone}</a>
              </>
            ) : null}
            .
          </p>
        </EmptyState>
      </Card>
    );
  }
  if (error && !contract) {
    return (
      <Notice
        tone="danger"
        title="We could not load your agreement"
        actions={
          <button type="button" className="pt-btn pt-btn-secondary" onClick={reload}>
            <Icon name="refresh" size={18} />
            <span>Try again</span>
          </button>
        }
      >
        <p>{errText(error)}</p>
      </Notice>
    );
  }
  if (loading || !contract) return <LoadingCard lines={loadingLines} label="Loading your agreement" tall />;
  return children(contract);
}

/** "Call 416-555-0100" as a quiet button-styled link (or nothing without a phone). */
export function CallUsLink({ label, variant = 'secondary' }) {
  const brand = useBrand();
  if (!brand.phone) return null;
  return (
    <a className={`pt-btn pt-btn-${variant}`} href={telHref(brand.phoneDigits || brand.phone)}>
      <Icon name="phone" size={18} />
      <span>{label || `Call ${brand.phone}`}</span>
    </a>
  );
}

/** A link to another portal page that keeps the agreement choice. */
export function PortalLink({ to, children, className = 'pt-link' }) {
  const { link } = useContract();
  return (
    <Link to={link(to)} className={className}>
      {children}
    </Link>
  );
}
