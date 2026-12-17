import { useEffect, useState } from 'react';
import { api } from '../../api';
import { DEFAULT_PRICING, PACKAGE_LABEL, packageLabelFor, pricingFromAlarm, taxLabelFor } from './fmt.js';
import './contracts.css';
import './ct-widgets.css';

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
// `tone` drives the sentence-case StatusChip (v3 screens): neutral | info |
// warn | ok | err | muted, each with its own glyph so colour is never the
// only signal.
export const CONTRACT_STATUS_META = {
  draft: { label: 'Draft', badge: 'pending', tone: 'neutral' },
  sent: { label: 'Awaiting signature', badge: 'contacted', tone: 'info' },
  declined: { label: 'Declined', badge: 'opted_out', tone: 'err' },
  voided: { label: 'Voided', badge: 'completed', tone: 'muted' },
  awaiting_payment: { label: 'Awaiting payment setup', badge: 'scheduled', tone: 'warn' },
  active: { label: 'Active', badge: 'ok', tone: 'ok' },
  past_due: { label: 'Past due', badge: 'err', tone: 'err' },
  unpaid: { label: 'Unpaid', badge: 'err', tone: 'err' },
  canceled: { label: 'Cancelled', badge: 'completed', tone: 'muted' },
};

// Monitoring setup (contract.alarm.setup.status, §4.1). Labels follow
// routes/contractSetup.js SETUP_STATUS_LABEL; `short` fits a table cell.
export const SETUP_STATUS_META = {
  '': { label: 'Setup not started', short: 'Not started', badge: 'pending', tone: 'neutral' },
  not_started: { label: 'Setup not started', short: 'Not started', badge: 'pending', tone: 'neutral' },
  in_progress: { label: 'Setup in progress', short: 'In progress', badge: 'contacted', tone: 'info' },
  submitted: { label: 'Setup submitted', short: 'Submitted', badge: 'ok', tone: 'ok' },
  needs_confirmation: { label: 'Setup needs confirmation', short: 'Needs confirmation', badge: 'contacted', tone: 'warn' },
  legacy: { label: 'Set up before the portal', short: 'Before the portal', badge: 'completed', tone: 'muted' },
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

/**
 * A signer's status in words. In-person signers never read "Email sent"
 * (they sign on this device); app-delivered links read "Signing link sent".
 * @param {string} status purchasers[].signStatus
 * @param {{inPerson?: boolean, delivery?: ''|'app'|'docusign'}} [opts]
 */
export function signerMeta(status, { inPerson = false, delivery = '' } = {}) {
  const s = status || '';
  if (inPerson && ['', 'created', 'sent', 'delivered'].includes(s)) return { label: s === 'delivered' ? 'Signing now' : 'Signs in person', badge: 'contacted', tone: 'info' };
  if (delivery === 'app' && s === 'sent') return { label: 'Signing link sent', badge: 'contacted', tone: 'info' };
  const m = SIGNER_META[s] || { label: s || 'Not sent', badge: 'pending' };
  const tone = { ok: 'ok', err: 'err', opted_out: 'err', contacted: 'info' }[m.badge] || 'neutral';
  return { ...m, tone };
}

export function SignerBadge({ status, inPerson = false, delivery = '' }) {
  const m = signerMeta(status, { inPerson, delivery });
  return <span className={`badge ${m.badge}`}>{m.label}</span>;
}

/** A signer's status as a chip (v3 screens); same words as SignerBadge. */
export function SignerChip({ status, inPerson = false, delivery = '', title }) {
  const m = signerMeta(status, { inPerson, delivery });
  return (
    <StatusChip tone={m.tone} title={title}>
      {m.label}
    </StatusChip>
  );
}

export function BillingBadge({ status }) {
  return <MetaBadge meta={BILLING_META} value={status} />;
}

export function PaymentBadge({ status }) {
  return <MetaBadge meta={PAYMENT_META} value={status} />;
}

// ---------------------------------------------------------------------------
// Status chips (v3 staff screens): sentence case, a glyph per tone, never
// wrapping. Use these in tables, headers and cards; the uppercase .badge
// helpers above stay for the older screens.
// ---------------------------------------------------------------------------

const TONE_GLYPH = {
  ok: <path d="M3.5 8.2l2.8 2.8 6.2-6.4" />,
  err: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 4.8v3.6M8 11.1h.01" />
    </>
  ),
  warn: (
    <>
      <path d="M8 2.2l6.2 11H1.8z" />
      <path d="M8 6.4v3M8 11.4h.01" />
    </>
  ),
  info: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 4.8V8l2.2 1.4" />
    </>
  ),
  neutral: <circle cx="8" cy="8" r="5.2" />,
  muted: <path d="M3.5 8h9" />,
};

/** A status chip: tone ok | err | warn | info | neutral | muted; the text is always shown. */
export function StatusChip({ tone = 'neutral', children, title, className = '' }) {
  const t = TONE_GLYPH[tone] ? tone : 'neutral';
  return (
    <span className={`ct-chip is-${t}${className ? ` ${className}` : ''}`} title={title}>
      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {TONE_GLYPH[t]}
      </svg>
      <span>{children}</span>
    </span>
  );
}

/** Contract status (contract.status) as a chip. */
export function ContractStatusChip({ status, title }) {
  const m = CONTRACT_STATUS_META[status] || { label: status ? String(status).replace(/_/g, ' ') : 'Unknown', tone: 'neutral' };
  return (
    <StatusChip tone={m.tone} title={title}>
      {m.label}
    </StatusChip>
  );
}

/**
 * Monitoring setup status as a chip. pendingSync adds "· copy to the
 * centre" (changed since staff last copied it); purged = the details were
 * deleted after the agreement ended. short = the table-cell wording.
 */
export function SetupStatusChip({ status, pendingSync = false, purged = false, short = false }) {
  if (purged) return <StatusChip tone="muted">{short ? 'Deleted' : 'Setup details deleted'}</StatusChip>;
  const m = SETUP_STATUS_META[status || ''] || SETUP_STATUS_META[''];
  const text = short ? m.short : m.label;
  if (pendingSync && (status === 'submitted' || status === 'needs_confirmation' || status === 'in_progress')) {
    return (
      <StatusChip tone="warn" title="Changed since it was last copied to the monitoring centre">
        {text} · not copied yet
      </StatusChip>
    );
  }
  return <StatusChip tone={m.tone}>{text}</StatusChip>;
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
