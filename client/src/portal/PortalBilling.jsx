import { useState } from 'react';
import { Link } from 'react-router-dom';
import Icon from './icons.jsx';
import { papi } from './portalApi.js';
import { errText, useBrand, usePortalAuth, usePortalTitle } from './portalAuth.jsx';
import { useContract } from './PortalData.jsx';
import { cardBrand, cardExpiry, dateLong, dateShort, isOverdue, isoOf, money, sentence, taxRate, telHref } from './format.js';
import { Card, EmptyState, ExternalLink, LiveMessage, Notice, PageHeader, Pill, Spinner, Switch } from './ui.jsx';
import { CallUsLink, ContractGate, useBillingPortal } from './parts.jsx';

// /portal/billing (§5.1): the plan (price + HST = total, as the server
// computed it), the card on file and "Update card" (Stripe's billing portal),
// the next payment, the payment history with receipts, "Pay now" while a
// payment is due or overdue, and the payment reminder switch.

export default function PortalBilling() {
  usePortalTitle('Billing');
  return (
    <>
      <PageHeader title="Billing" subtitle="Your plan, card and payments." />
      <ContractGate loadingLines={6}>{(c) => <BillingBody c={c} />}</ContractGate>
    </>
  );
}

function BillingBody({ c }) {
  const { link } = useContract();
  if (c.status === 'sent') {
    return (
      <Card>
        <EmptyState
          icon="pen"
          title="Billing starts after you sign"
          action={
            <Link to={link('/portal')} className="pt-btn pt-btn-primary">
              <span>Go to your agreement</span>
              <Icon name="arrowRight" size={18} />
            </Link>
          }
        >
          <p>Once this agreement is signed, you add a card here and your payments and receipts show up on this page.</p>
        </EmptyState>
      </Card>
    );
  }
  const running = ['awaiting_payment', 'active', 'past_due', 'unpaid'].includes(c.status);
  return (
    <div className="pt-stack">
      <BillingNotices c={c} />
      <div className="pt-grid-2">
        <PlanCard c={c} />
        <CardOnFile c={c} />
      </div>
      <History c={c} />
      {running && c.reminders && <Reminders c={c} />}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Notices: overdue, first payment, cancellation, ended
// ---------------------------------------------------------------------------

function BillingNotices({ c }) {
  const { me } = usePortalAuth();
  const brand = useBrand();
  const tz = me && me.timezone;
  const b = c.billing || {};
  const portal = useBillingPortal(c.id);

  if (isOverdue(c)) {
    const owed = (c.payNow && c.payNow.amountCents) || b.missedOpenCents || 0;
    const retry = c.payNow && c.payNow.nextAttemptAt;
    return (
      <Notice
        tone="danger"
        title={owed ? `Payment overdue: ${money(owed)}` : 'Payment overdue'}
        actions={
          <>
            {c.payNow && c.payNow.url && (
              <ExternalLink href={c.payNow.url} variant="primary" icon="card">
                Pay now
              </ExternalLink>
            )}
            {c.actions && c.actions.manageCard && (
              <button type="button" className="pt-btn pt-btn-secondary" onClick={portal.open} disabled={portal.busy}>
                {portal.busy ? <Spinner /> : <Icon name="refresh" size={18} />}
                <span>{portal.busy ? 'Opening…' : 'Update card'}</span>
              </button>
            )}
          </>
        }
      >
        <p>
          {b.lastFailureMessage ? `${sentence(b.lastFailureMessage)} ` : 'Your last payment did not go through. '}
          {retry ? `We will try your card again on ${dateLong(retry, tz)}. ` : ''}
          Please pay as soon as you can so your monitoring is not interrupted.
        </p>
        {!c.payNow &&
          (c.actions && c.actions.manageCard ? (
            <p>
              Update your card and we will try the payment again{brand.phone && <>, or call us at <span className="pt-nowrap">{brand.phone}</span></>}.
            </p>
          ) : (
            <p>
              Call us{brand.phone && <> at <span className="pt-nowrap">{brand.phone}</span></>} to update your card, and we will try the payment again.
            </p>
          ))}
        {portal.error && (
          <p className="pt-inline-error" role="alert">
            <Icon name="alert" size={16} />
            <span>{portal.error}</span>
          </p>
        )}
      </Notice>
    );
  }

  if (c.status === 'awaiting_payment') {
    if (c.needsAttention === 'package_missing') {
      return (
        <Notice tone="warn" title="We are confirming your plan" quiet>
          <p>Payment can be set up once your plan is confirmed. We will contact you; there is nothing to do yet.</p>
        </Notice>
      );
    }
    const canPay = Boolean(c.actions && c.actions.checkout);
    return (
      <Notice
        tone="warn"
        title="Set up your monthly payment"
        quiet
        actions={
          canPay ? (
            <Link to={`/portal/pay?contract=${encodeURIComponent(c.id)}`} className="pt-btn pt-btn-primary">
              <Icon name="card" size={18} />
              <span>Pay now</span>
            </Link>
          ) : (
            <CallUsLink />
          )
        }
      >
        <p>
          Your agreement is signed. Add a card to start your monitoring
          {c.pricing ? `: ${money(c.pricing.totalCents)} today, then the same amount every month` : ''}.
        </p>
        {!canPay && <p>Online payment is not available right now. We will contact you, or you can call us.</p>}
      </Notice>
    );
  }

  const cs = c.cancelService || {};
  const endsAt = (cs.request && cs.request.effectiveAt) || cs.scheduledEndAt || (b.cancelAtPeriodEnd ? b.currentPeriodEnd : null);
  if (c.status === 'active' && (cs.request || cs.scheduledEndAt || b.cancelAtPeriodEnd)) {
    return (
      <Notice tone="neutral" icon="calendar" title={endsAt ? `Your service ends on ${dateLong(endsAt, tz)}` : 'Your cancellation is being processed'}>
        <p>You will not be charged again. Your receipts stay here.</p>
      </Notice>
    );
  }

  if (c.status === 'canceled') {
    const ended = b.endedAt || b.canceledAt;
    return (
      <Notice tone="neutral" icon="minus" title="This agreement has ended">
        <p>{ended ? `Monitoring and payments ended on ${dateLong(ended, tz)}. ` : ''}Your payment history and receipts stay here.</p>
      </Notice>
    );
  }
  return null;
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

function PlanCard({ c }) {
  const { me } = usePortalAuth();
  const tz = me && me.timezone;
  const p = c.pricing;
  const b = c.billing || {};
  const tax = (p && p.taxLabel) || c.taxLabel || 'HST';
  const cs = c.cancelService || {};
  const ending = Boolean(cs.request || cs.scheduledEndAt || b.cancelAtPeriodEnd);

  let next = '';
  if (c.status === 'active' && !ending && c.nextChargeAt) next = dateLong(c.nextChargeAt, tz);
  else if (c.status === 'awaiting_payment') next = 'When you add a card';
  else if (isOverdue(c)) next = 'Overdue';
  else if (ending || c.status === 'canceled') next = 'None';

  return (
    <Card title="Your plan" icon="shield" subtitle={c.packageLabel || (p && p.label) || 'Plan to be confirmed'}>
      {p ? (
        <dl className="pt-price">
          <div>
            <dt>Monitoring</dt>
            <dd>{money(p.unitCents)}</dd>
          </div>
          <div>
            <dt>
              {tax} ({taxRate(p.taxBps)})
            </dt>
            <dd>{money(p.taxCents)}</dd>
          </div>
          <div className="pt-price-total">
            <dt>Total per month</dt>
            <dd>{money(p.totalCents)}</dd>
          </div>
        </dl>
      ) : (
        <p className="pt-muted">The price shows here once your plan is confirmed.</p>
      )}
      <dl className="pt-facts">
        {next && (
          <div>
            <dt>Next payment</dt>
            <dd>{next}</dd>
          </div>
        )}
        {b.startedAt && (
          <div>
            <dt>Paying since</dt>
            <dd>{dateLong(b.startedAt, tz)}</dd>
          </div>
        )}
        {b.paidCount > 0 && (
          <div>
            <dt>Paid so far</dt>
            <dd>
              {money(b.totalPaidCents)} in {b.paidCount} {b.paidCount === 1 ? 'payment' : 'payments'}
            </dd>
          </div>
        )}
      </dl>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Card on file
// ---------------------------------------------------------------------------

function cardState(card) {
  if (!card || !card.expMonth || !card.expYear) return '';
  const now = new Date();
  const months = (Number(card.expYear) - now.getFullYear()) * 12 + (Number(card.expMonth) - (now.getMonth() + 1));
  if (months < 0) return 'expired';
  if (months <= 1) return 'soon';
  return '';
}

function CardOnFile({ c }) {
  const brand = useBrand();
  const b = c.billing || {};
  const card = b.card;
  const portal = useBillingPortal(c.id);
  const canManage = Boolean(c.actions && c.actions.manageCard);
  const running = ['active', 'past_due', 'unpaid'].includes(c.status);
  const state = cardState(card);
  return (
    <Card title="Payment method" icon="card">
      {card ? (
        <div className="pt-cardrow">
          <span className="pt-cardrow-art" aria-hidden="true">
            <Icon name="card" size={22} />
          </span>
          <div className="pt-cardrow-text">
            <p className="pt-cardrow-name">
              {cardBrand(card.brand)} ending {card.last4}
            </p>
            <p className="pt-cardrow-sub">Expires {cardExpiry(card)}</p>
          </div>
          {state === 'expired' && (
            <Pill tone="danger" icon="alert">
              Expired
            </Pill>
          )}
          {state === 'soon' && (
            <Pill tone="warn" icon="clock">
              Expires soon
            </Pill>
          )}
        </div>
      ) : (
        <p className="pt-muted">{c.status === 'awaiting_payment' ? 'No card yet. You add one when you set up your monthly payment.' : 'No card on file.'}</p>
      )}
      {running && (
        <div className="pt-card-foot">
          {canManage ? (
            <>
              <button type="button" className="pt-btn pt-btn-secondary" onClick={portal.open} disabled={portal.busy}>
                {portal.busy ? <Spinner /> : <Icon name="refresh" size={18} />}
                <span>{portal.busy ? 'Opening…' : card ? 'Update card' : 'Add a card'}</span>
              </button>
              <p className="pt-hint">Opens our secure payment page from Stripe. You come back here when you are done.</p>
            </>
          ) : (
            // Not online for this agreement (or not right now): how to reach us
            // instead, and the new card is taken by phone, never by email.
            <p className="pt-card-help">
              <CardHelp brand={brand} />
            </p>
          )}
          {portal.error && (
            <p className="pt-inline-error" role="alert">
              <Icon name="alert" size={16} />
              <span>{portal.error}</span>
            </p>
          )}
        </div>
      )}
    </Card>
  );
}

/** "To update your card, call us at … or email …" (B3: no Update card button). */
function CardHelp({ brand }) {
  const phone = brand.phone ? (
    <a href={telHref(brand.phoneDigits || brand.phone)} className="pt-nowrap">
      {brand.phone}
    </a>
  ) : null;
  const email = brand.email ? <a href={`mailto:${brand.email}`}>{brand.email}</a> : null;
  return (
    <>
      To update your card, {phone ? <>call us at {phone}</> : 'call us'}
      {email ? <> or email {email}</> : null}. We take the new card by phone. Never email your card number.
    </>
  );
}

// ---------------------------------------------------------------------------
// Payment history
// ---------------------------------------------------------------------------

/** {label, tone, icon} for one invoice, in homeowner words (never colour alone). */
export function paymentStatus(p) {
  const refunded = Number(p.amountRefundedCents) || 0;
  if (p.status === 'paid') {
    if (refunded > 0 && refunded >= Number(p.totalCents)) return { label: 'Refunded', tone: 'neutral', icon: 'receipt' };
    if (refunded > 0) return { label: 'Partly refunded', tone: 'neutral', icon: 'receipt' };
    return { label: 'Paid', tone: 'ok', icon: 'check' };
  }
  if (p.status === 'open') {
    if (p.missed) return { label: 'Overdue', tone: 'danger', icon: 'alert' };
    return { label: 'Due', tone: 'warn', icon: 'clock' };
  }
  if (p.status === 'uncollectible') return { label: 'Not paid', tone: 'danger', icon: 'alert' };
  if (p.status === 'void') return { label: 'Cancelled', tone: 'neutral', icon: 'minus' };
  return { label: 'Upcoming', tone: 'neutral', icon: 'clock' };
}

function periodOf(p, tz) {
  if (!p.periodStart || !p.periodEnd) return '';
  return `${dateShort(p.periodStart, tz)} to ${dateShort(p.periodEnd, tz)}`;
}

function ReceiptLinks({ p }) {
  const open = ['open', 'uncollectible'].includes(p.status);
  const links = [];
  if (p.hostedInvoiceUrl) {
    links.push(
      <ExternalLink key="h" href={p.hostedInvoiceUrl}>
        {open ? 'Pay or view' : 'Receipt'}
      </ExternalLink>
    );
  }
  if (p.invoicePdfUrl) {
    links.push(
      <ExternalLink key="p" href={p.invoicePdfUrl}>
        PDF
      </ExternalLink>
    );
  }
  if (!links.length) return <span className="pt-muted">Not available</span>;
  return <span className="pt-receipt-links">{links}</span>;
}

function History({ c }) {
  const { me } = usePortalAuth();
  const tz = me && me.timezone;
  const payments = Array.isArray(c.payments) ? c.payments : [];
  return (
    <Card title="Payment history" icon="receipt" subtitle={payments.length ? 'Newest first. Receipts open on our secure payment page.' : ''} flush>
      {payments.length === 0 ? (
        <div className="pt-card-pad">
          <EmptyState icon="receipt" title="No payments yet">
            <p>Your payments and receipts show up here after your first payment.</p>
          </EmptyState>
        </div>
      ) : (
        <>
          <table className="pt-table pt-only-wide">
            <caption className="pt-sr-only">Payments for agreement {c.number}</caption>
            <thead>
              <tr>
                <th scope="col">Date</th>
                <th scope="col">Service period</th>
                <th scope="col" className="pt-num">
                  Amount
                </th>
                <th scope="col">Status</th>
                <th scope="col">Receipt</th>
              </tr>
            </thead>
            <tbody>
              {payments.map((p) => {
                const s = paymentStatus(p);
                const when = p.paidAt || p.createdAt || p.periodStart;
                return (
                  <tr key={p.id}>
                    <td>
                      <time dateTime={isoOf(when)}>{dateShort(when, tz)}</time>
                    </td>
                    <td className="pt-muted">{periodOf(p, tz)}</td>
                    <td className="pt-num">
                      <span className="pt-amount">{money(p.totalCents)}</span>
                      {p.amountRefundedCents > 0 && <span className="pt-amount-note">{money(p.amountRefundedCents)} refunded</span>}
                    </td>
                    <td>
                      <Pill tone={s.tone} icon={s.icon}>
                        {s.label}
                      </Pill>
                    </td>
                    <td>
                      <ReceiptLinks p={p} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <ul className="pt-paylist pt-only-narrow" aria-label={`Payments for agreement ${c.number}`}>
            {payments.map((p) => {
              const s = paymentStatus(p);
              const when = p.paidAt || p.createdAt || p.periodStart;
              return (
                <li key={p.id}>
                  <div className="pt-paylist-top">
                    <time dateTime={isoOf(when)} className="pt-paylist-date">
                      {dateShort(when, tz)}
                    </time>
                    <span className="pt-amount">{money(p.totalCents)}</span>
                  </div>
                  {periodOf(p, tz) && <p className="pt-paylist-period">Service {periodOf(p, tz)}</p>}
                  {p.amountRefundedCents > 0 && <p className="pt-paylist-period">{money(p.amountRefundedCents)} refunded</p>}
                  <div className="pt-paylist-bottom">
                    <Pill tone={s.tone} icon={s.icon}>
                      {s.label}
                    </Pill>
                    <ReceiptLinks p={p} />
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Payment reminders
// ---------------------------------------------------------------------------

function Reminders({ c }) {
  const { update } = useContract();
  const r = c.reminders || {};
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState({ tone: 'ok', text: '' });
  const days = Number(r.daysBefore) || 3;
  const off = r.globalEnabled === false;
  async function toggle(next) {
    setBusy(true);
    setMsg({ tone: 'ok', text: '' });
    try {
      const res = await papi.patch(`/api/portal/contracts/${encodeURIComponent(c.id)}/reminders`, { enabled: next });
      const enabled = res && typeof res.enabled === 'boolean' ? res.enabled : next;
      update((d) => ({ ...d, reminders: { ...(d.reminders || {}), enabled } }));
      setMsg({ tone: 'ok', text: enabled ? 'Saved. We will email you before each payment.' : 'Saved. We will not email you before payments.' });
    } catch (err) {
      setMsg({ tone: 'danger', text: errText(err, 'Your choice could not be saved. Please try again.') });
    }
    setBusy(false);
  }
  return (
    <Card title="Payment reminders" icon="bell">
      <Switch
        id={`pt-reminders-${c.id}`}
        checked={Boolean(r.enabled) && !off}
        onChange={toggle}
        disabled={busy || off}
        label="Email me before each payment"
        description={off ? 'Payment reminders are turned off for everyone right now, so this choice cannot be changed.' : `A short email ${days} ${days === 1 ? 'day' : 'days'} before each monthly payment, so it is never a surprise.`}
      />
      <LiveMessage tone={msg.tone}>{msg.text}</LiveMessage>
    </Card>
  );
}
