import { useEffect, useState } from 'react';
import { api } from '../../api';
import { DEFAULT_PRICING, PACKAGE_LABEL, packageLabelFor, pricingFromAlarm, taxLabelFor } from './fmt.js';
import './contracts.css';

// Small pieces shared by every alarm-monitoring contract screen (lot card,
// Contracts page, contract detail, Settings cards) and the homeowner portal.
// Prices and amounts always come from the API in cents — the client never
// computes tax itself.

export { downloadFile } from '../../download.js';
// The built-in package names live in fmt.js (pure, testable); re-exported so
// the pages and the portal keep importing them from here.
export { PACKAGE_LABEL };

const cad = new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD' });

// 2824 → "$28.24". Blank for missing values so tables can print it unguarded.
export function fmtMoney(cents) {
  if (cents == null || cents === '' || !Number.isFinite(Number(cents))) return '';
  return cad.format(Number(cents) / 100);
}

// Mirror of server/src/services/contracts/status.js CONTRACT_STATUS_META.
// `badge` is an existing .badge.* class in styles.css.
export const CONTRACT_STATUS_META = {
  draft: { label: 'Draft', badge: 'pending' },
  sent: { label: 'Awaiting signature', badge: 'contacted' },
  declined: { label: 'Declined', badge: 'opted_out' },
  voided: { label: 'Voided', badge: 'completed' },
  awaiting_payment: { label: 'Awaiting payment setup', badge: 'scheduled' },
  active: { label: 'Active', badge: 'ok' },
  past_due: { label: 'Past due', badge: 'err' },
  unpaid: { label: 'Unpaid', badge: 'err' },
  canceled: { label: 'Cancelled', badge: 'completed' },
};

export const CONTRACT_STATUSES = Object.keys(CONTRACT_STATUS_META);

// DocuSign envelope mirror (contract.envelope.status).
export const ENVELOPE_META = {
  created: { label: 'Created', badge: 'pending' },
  sent: { label: 'Sent', badge: 'contacted' },
  delivered: { label: 'Opened', badge: 'contacted' },
  completed: { label: 'Completed', badge: 'ok' },
  declined: { label: 'Declined', badge: 'opted_out' },
  voided: { label: 'Voided', badge: 'completed' },
};

// Per-signer status (contract.purchasers[].signStatus).
export const SIGNER_META = {
  '': { label: 'Not sent', badge: 'pending' },
  created: { label: 'Waiting', badge: 'pending' },
  sent: { label: 'Email sent', badge: 'contacted' },
  delivered: { label: 'Opened', badge: 'contacted' },
  signed: { label: 'Signed', badge: 'ok' },
  completed: { label: 'Signed', badge: 'ok' },
  declined: { label: 'Declined', badge: 'opted_out' },
  autoresponded: { label: 'Bounced', badge: 'err' },
};

// Stripe subscription mirror (contract.billing.status).
export const BILLING_META = {
  none: { label: 'Not set up', badge: 'pending' },
  checkout_open: { label: 'Checkout started', badge: 'contacted' },
  incomplete: { label: 'Incomplete', badge: 'contacted' },
  active: { label: 'Active', badge: 'ok' },
  past_due: { label: 'Past due', badge: 'err' },
  unpaid: { label: 'Unpaid', badge: 'err' },
  canceled: { label: 'Cancelled', badge: 'completed' },
  incomplete_expired: { label: 'Expired', badge: 'completed' },
  paused: { label: 'Paused', badge: 'contacted' },
};

// ContractPayment.status (Stripe invoice).
export const PAYMENT_META = {
  draft: { label: 'Draft', badge: 'pending' },
  open: { label: 'Open', badge: 'contacted' },
  paid: { label: 'Paid', badge: 'ok' },
  uncollectible: { label: 'Uncollectible', badge: 'err' },
  void: { label: 'Void', badge: 'completed' },
};

export const SIGNING_MODE_LABEL = {
  remote: 'Email to sign (DocuSign)',
  in_person: 'Sign now on this device',
  paper: 'Signed on paper (upload)',
};

export const DOCUMENT_KIND_LABEL = {
  agreement_unsigned: 'Agreement (unsigned)',
  agreement_signed: 'Signed agreement',
  certificate: 'Certificate of completion',
  other: 'Other document',
};

function MetaBadge({ meta, value }) {
  const m = meta[value] || { label: value || '—', badge: 'pending' };
  return <span className={`badge ${m.badge}`}>{m.label}</span>;
}

export function ContractStatusBadge({ status }) {
  return <MetaBadge meta={CONTRACT_STATUS_META} value={status} />;
}

export function EnvelopeBadge({ status }) {
  return <MetaBadge meta={ENVELOPE_META} value={status} />;
}

export function SignerBadge({ status }) {
  return <MetaBadge meta={SIGNER_META} value={status || ''} />;
}

export function BillingBadge({ status }) {
  return <MetaBadge meta={BILLING_META} value={status} />;
}

export function PaymentBadge({ status }) {
  return <MetaBadge meta={PAYMENT_META} value={status} />;
}

// ---------------------------------------------------------------------------
// Configured packages + tax for the admin screens (design §1 F)
// ---------------------------------------------------------------------------
// One read of GET /api/settings (alarm.packages, alarm.tax) per page, shared
// by every component that renders a package name or the tax label, so the
// admin UI agrees with Clients, Revenue, the portal and the PDFs after the
// owner edits Packages & pricing. Until the answer arrives (or when the read
// fails: older server, network) the screens render DEFAULT_PRICING — only
// words change when it lands, never amounts (those come from each contract's
// snapshot). The Packages & pricing form calls invalidatePricingConfig()
// after a save so the next screen re-reads; otherwise the copy is reused for
// a few minutes. Admin only: the portal never calls this.
const PRICING_TTL_MS = 5 * 60_000;
const pricingStore = { config: null, at: 0, promise: null, listeners: new Set() };

export function loadPricingConfig({ force = false } = {}) {
  if (pricingStore.config && !force && Date.now() - pricingStore.at < PRICING_TTL_MS) return Promise.resolve(pricingStore.config);
  if (!pricingStore.promise) {
    pricingStore.promise = api
      .get('/api/settings')
      .then((s) => {
        const cfg = pricingFromAlarm(s && s.alarm);
        pricingStore.config = cfg;
        pricingStore.at = Date.now();
        for (const fn of pricingStore.listeners) fn(cfg);
        return cfg;
      })
      .catch(() => pricingStore.config || DEFAULT_PRICING)
      .finally(() => {
        pricingStore.promise = null;
      });
  }
  return pricingStore.promise;
}

// Packages & pricing saved: the next usePricingConfig() mount re-reads.
export function invalidatePricingConfig() {
  pricingStore.at = 0;
}

export function usePricingConfig() {
  const [cfg, setCfg] = useState(() => pricingStore.config || DEFAULT_PRICING);
  useEffect(() => {
    pricingStore.listeners.add(setCfg);
    loadPricingConfig().then((c) => {
      if (pricingStore.listeners.has(setCfg)) setCfg(c);
    });
    return () => {
      pricingStore.listeners.delete(setCfg);
    };
  }, []);
  return cfg;
}

// "Smart Monitoring — $32.99 + HST = $37.28/month" for a contract (detail
// payload, list row or the lot's summary: `package`, `pricing`, optional
// `packageLabel`). The name and the tax label come from the contract's own
// snapshot first, then the configured packages (`config` from
// usePricingConfig), then the built-in names — see fmt.js packageLabelFor.
export function packageLine(contract, config) {
  const c = contract || {};
  if (!c.package) return 'Package not chosen yet';
  const label = packageLabelFor(c, config);
  const pricing = c.pricing;
  if (!pricing || pricing.totalCents == null) return label;
  return `${label} — ${fmtMoney(pricing.unitCents)} + ${taxLabelFor(c, config)} = ${fmtMoney(pricing.totalCents)}/month`;
}
