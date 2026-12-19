import { GuardedLink } from '../../Access.jsx';
import Tile from '../../Tile.jsx';
import AlarmAccountCard from '../AlarmAccountCard.jsx';
import { BILLING_META, PAYMENT_META, StatusChip } from '../bits.jsx';
import { dayText, dollars, plural, sentence, sentences, whenText } from '../fmt.js';
import { CardHead, Empty, Icon, KV } from './parts.jsx';

// Keeps "1:25 p.m." together when a narrow table cell wraps.
const keepTime = (text) => String(text).replace(/ (?=[ap]\.m\.)/g, '\u00a0');

// Billing tab: the Stripe subscription mirror, the payment set-up link while
// the first payment is outstanding, every payment, and the client portal
// accounts. Amounts are the server's cents; nothing is recomputed here.

const BADGE_TONE = { ok: 'ok', err: 'err', contacted: 'info', completed: 'muted', pending: 'neutral', opted_out: 'err' };
const REFUND_TEXT = {
  none: 'No refund',
  last_payment: 'Refund of the last payment',
  unused_days: 'Refund of the unused days',
  all_payments: 'Refund of every payment',
};
const REFUND_STATUS = { succeeded: 'refunded', pending: 'refund pending', failed: 'refund failed' };

function metaChip(meta, value) {
  const m = meta[value] || { label: value || 'Unknown', badge: 'pending' };
  return <StatusChip tone={BADGE_TONE[m.badge] || 'neutral'}>{m.label}</StatusChip>;
}

function BillingCard({ d, tz, busy, onAction }) {
  const c = d.contract;
  const a = d.actions || {};
  const b = c.billing || {};
  const g = d.globals || {};
  const cfg = d.config || {};
  const cancel = c.cancel || {};
  // The reminder is about the next charge: none is coming once the service
  // ends at the period end.
  const remindable = Boolean(a.send_reminder) && !b.cancelAtPeriodEnd;
  const tl = (c.pricing && c.pricing.taxLabel) || d.taxLabel || 'HST';
  const problem = c.status === 'past_due' || c.status === 'unpaid';
  return (
    <section className="card" aria-labelledby="cd-billing-title">
      <CardHead icon="card" title="Billing" id="cd-billing-title">
        {metaChip(BILLING_META, b.status || 'none')}
        {b.cancelAtPeriodEnd && <StatusChip tone="warn">Ends {dayText(b.currentPeriodEnd, tz)}</StatusChip>}
      </CardHead>
      {problem && (
        <div className="cd-notice is-err" role="note" style={{ marginBottom: 16 }}>
          <Icon name="alert" />
          <div className="cd-notice-body">
            <strong>{c.status === 'unpaid' ? 'Unpaid: Stripe stopped trying the card.' : 'A payment failed. Stripe is trying again.'}</strong>
            {b.lastFailureMessage ? ` Reason: ${sentence(b.lastFailureMessage)}` : ''}
            {b.lastFailureAt ? ` ${sentence(`Last attempt ${whenText(b.lastFailureAt, tz)}`)}` : ''}
          </div>
        </div>
      )}
      <div className="tiles ct-mini ct-pair-tiles">
        <Tile
          label="Next charge"
          value={b.cancelAtPeriodEnd || c.status === 'canceled' ? 'None' : d.nextChargeAt ? dayText(d.nextChargeAt, tz) : '—'}
          hint={!b.cancelAtPeriodEnd && c.status !== 'canceled' && c.pricing ? dollars(c.pricing.totalCents) : undefined}
        />
        <Tile
          label="Paid"
          value={dollars(b.totalPaidCents || 0)}
          hint={`${plural(b.paidCount || 0, 'payment')}${b.totalTaxCents ? ` · ${dollars(b.totalTaxCents)}\u00a0${tl}` : ''}`}
          accent={b.paidCount ? 'ok' : ''}
        />
        <Tile
          label="Missed"
          value={b.missedCount || 0}
          hint={b.missedCount ? `${dollars(b.missedOpenCents)}\u00a0open${b.consecutiveMissed ? ` · ${b.consecutiveMissed}\u00a0in\u00a0a\u00a0row` : ''}` : 'None'}
          accent={b.missedCount ? 'err' : ''}
        />
        <Tile label="Months active" value={d.monthsActive ?? 0} hint={b.startedAt ? `Since ${dayText(b.startedAt, tz)}` : undefined} />
      </div>
      <KV
        items={[
          {
            label: 'Card',
            value: b.pmLast4 ? `${(b.pmBrand || 'Card').replace(/^\w/, (m) => m.toUpperCase())} ending ${b.pmLast4}${b.pmExpMonth ? `, expires ${String(b.pmExpMonth).padStart(2, '0')}/${String(b.pmExpYear).slice(-2)}` : ''}` : '',
          },
          { label: 'Current period', value: b.currentPeriodStart ? `${dayText(b.currentPeriodStart, tz)} to ${dayText(b.currentPeriodEnd, tz)}` : '' },
          { label: 'First paid', value: dayText(b.firstPaidAt, tz) },
          { label: 'Last paid', value: dayText(b.lastPaidAt, tz) },
          { label: 'Failed attempts', value: String(b.failedCount || 0), hide: !b.failedCount },
          { label: 'Checkout open until', value: whenText(b.checkoutExpiresAt, tz), hide: b.status !== 'checkout_open' },
          { label: 'Last synced with Stripe', value: whenText(b.lastReconciledAt, tz), hide: !b.lastReconciledAt },
        ]}
      />
      {(cancel.at || b.canceledAt || c.cancelReason) && (
        <div className="cd-section-gap">
          <h3 className="cd-h3" style={{ marginTop: 0 }}>
            Cancellation
          </h3>
          <KV
            items={[
              { label: 'Cancelled', value: `${whenText(cancel.at || b.canceledAt, tz)}${c.canceledBy || cancel.by ? ` by ${c.canceledBy || cancel.by}` : ''}`, hide: !(cancel.at || b.canceledAt) },
              { label: 'When', value: cancel.when === 'period_end' ? 'At the end of the paid period' : cancel.when === 'now' ? 'Right away' : '', hide: !cancel.when },
              { label: 'Asked by', value: cancel.initiatedBy === 'company' ? 'Us (the company)' : cancel.initiatedBy === 'customer' ? 'The client' : '', hide: !cancel.initiatedBy },
              {
                label: 'Refund',
                value: cancel.refundKind
                  ? `${REFUND_TEXT[cancel.refundKind] || cancel.refundKind}${cancel.refundCents ? `, ${dollars(cancel.refundCents)}` : ''}${cancel.refundStatus ? ` (${REFUND_STATUS[cancel.refundStatus] || cancel.refundStatus})` : ''}`
                  : '',
                hide: !cancel.refundKind,
              },
              { label: 'Refund problem', value: cancel.refundError, hide: !cancel.refundError, wide: true },
              { label: 'Recorded exception', value: cancel.override && cancel.override.note ? `${cancel.override.note}${cancel.override.by ? ` (${cancel.override.by})` : ''}` : '', hide: !(cancel.override && cancel.override.note), wide: true },
              { label: 'Internal reason', value: c.cancelReason, hide: !c.cancelReason, wide: true },
            ]}
          />
        </div>
      )}
      {['active', 'past_due', 'unpaid', 'awaiting_payment'].includes(c.status) && (
        <div className="cd-section-gap">
          <label className="cd-check">
            <input type="checkbox" checked={!(c.reminders && c.reminders.enabled === false)} disabled={Boolean(busy)} onChange={(ev) => onAction('toggle', { field: 'reminders', enabled: ev.target.checked })} />
            <span className="cd-check-text">
              Email a reminder before each charge
              <span className="cd-hint">
                {c.reminders && c.reminders.lastRemindedAt ? `${sentence(`Last sent ${whenText(c.reminders.lastRemindedAt, tz)}`)} ` : ''}
                {g.paymentRemindersEnabled === false && (
                  <>
                    Reminders are off for everyone in{' '}
                    <GuardedLink module="monitoring" level="manager" to="/contracts/settings?tab=reminders">
                      Settings
                    </GuardedLink>
                    .
                  </>
                )}
              </span>
            </span>
          </label>
          <label className="cd-check">
            <input type="checkbox" checked={!(c.invoiceEmails && c.invoiceEmails.enabled === false)} disabled={Boolean(busy)} onChange={(ev) => onAction('toggle', { field: 'invoiceEmails', enabled: ev.target.checked })} />
            <span className="cd-check-text">
              Email a receipt after each payment
              {g.autoSendInvoices === false && (
                <span className="cd-hint">
                  Automatic receipts are off for everyone in{' '}
                  <GuardedLink module="monitoring" level="manager" to="/contracts/settings?tab=reminders">
                    Settings
                  </GuardedLink>
                  .
                </span>
              )}
            </span>
          </label>
        </div>
      )}
      {(a.sync_stripe || remindable || (d.links && (d.links.stripeCustomer || d.links.stripeSubscription))) && (
        <div className="cd-actions">
          {remindable && (
            <button type="button" className="secondary" onClick={() => onAction('reminder')} disabled={Boolean(busy)}>
              Send payment reminder now
            </button>
          )}
          {a.sync_stripe && (
            <button
              type="button"
              className="secondary"
              onClick={() => onAction('sync_stripe')}
              disabled={Boolean(busy) || !cfg.stripe}
              title={cfg.stripe ? 'Compare this agreement with Stripe and fix any difference' : 'Stripe is not set up on this server'}
            >
              {busy === 'sync_stripe' ? 'Syncing…' : 'Sync with Stripe'}
            </button>
          )}
          {!cfg.stripe && a.sync_stripe && <span className="cd-quiet">Stripe is not set up, so it cannot be synced.</span>}
          <span className="cd-spacer" />
          {d.links && d.links.stripeCustomer && (
            <a className="btn-link" href={d.links.stripeCustomer} target="_blank" rel="noreferrer">
              Stripe customer <Icon name="external" size={13} />
              <span className="sr-only">(opens in a new tab)</span>
            </a>
          )}
          {d.links && d.links.stripeSubscription && (
            <a className="btn-link" href={d.links.stripeSubscription} target="_blank" rel="noreferrer">
              Subscription <Icon name="external" size={13} />
              <span className="sr-only">(opens in a new tab)</span>
            </a>
          )}
        </div>
      )}
    </section>
  );
}

function PaymentsCard({ d, tz, busy, onAction }) {
  const payments = d.payments || [];
  const c = d.contract;
  const tl = (c.pricing && c.pricing.taxLabel) || d.taxLabel || 'HST';
  return (
    <section className="card" aria-labelledby="cd-payments-title">
      <CardHead icon="list" title="Payments" id="cd-payments-title" sub={payments.length ? plural(payments.length, 'invoice') : ''} />
      {payments.length === 0 ? (
        <Empty icon="card" title="No payments yet">
          Invoices show here once Stripe charges the card.
        </Empty>
      ) : (
        <div className="cd-table-wrap">
          <table className="cd-table is-stack">
            <thead>
              <tr>
                <th scope="col">Date</th>
                <th scope="col">Invoice</th>
                <th scope="col">Period</th>
                <th scope="col" className="is-num">
                  Total
                </th>
                <th scope="col">Status</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {payments.map((pay) => (
                <tr key={pay._id}>
                  <td data-label="Date" className="nowrap">
                    {dayText(pay.paidAt || pay.invoiceCreatedAt, tz)}
                  </td>
                  <td data-label="Invoice">
                    <span className="cd-mono nowrap">{pay.number || '—'}</span>
                    {(pay.hostedInvoiceUrl || pay.invoicePdfUrl) && (
                      <div className="cd-cell-sub">
                        {pay.hostedInvoiceUrl && (
                          <a href={pay.hostedInvoiceUrl} target="_blank" rel="noreferrer">
                            Invoice<span className="sr-only"> (opens in a new tab)</span>
                          </a>
                        )}
                        {pay.hostedInvoiceUrl && pay.invoicePdfUrl ? ' · ' : ''}
                        {pay.invoicePdfUrl && (
                          <a href={pay.invoicePdfUrl} target="_blank" rel="noreferrer">
                            PDF<span className="sr-only"> (opens in a new tab)</span>
                          </a>
                        )}
                      </div>
                    )}
                  </td>
                  <td data-label="Period">{pay.periodStart ? `${dayText(pay.periodStart, tz)} to ${dayText(pay.periodEnd, tz)}` : '—'}</td>
                  <td data-label="Total" className="is-num">
                    <strong>{dollars(pay.totalCents)}</strong>
                    <div className="cd-cell-sub">
                      {dollars(pay.subtotalCents)} + {tl} {dollars(pay.taxCents)}
                    </div>
                    {pay.amountRefundedCents > 0 && <div className="cd-cell-sub">{dollars(pay.amountRefundedCents)} refunded</div>}
                    {pay.status === 'open' && pay.amountRemainingCents > 0 && <div className="cd-cell-sub is-err">{dollars(pay.amountRemainingCents)} due</div>}
                  </td>
                  <td data-label="Status">
                    {metaChip(PAYMENT_META, pay.status)}
                    {pay.missed && <div className="cd-cell-sub is-err">Missed</div>}
                    {pay.amountMismatch && <div className="cd-cell-sub is-err">Amount differs from the plan</div>}
                    {pay.failureMessage && <div className="cd-cell-sub">{pay.failureMessage}</div>}
                    {pay.attemptCount > 1 && <div className="cd-cell-sub">{plural(pay.attemptCount, 'attempt')}</div>}
                    {pay.nextPaymentAttempt && pay.status === 'open' && <div className="cd-cell-sub">Next try {keepTime(whenText(pay.nextPaymentAttempt, tz))}</div>}
                  </td>
                  <td data-label="" className={pay.status === 'paid' || pay.status === 'open' ? '' : 'is-empty'}>
                    {(pay.status === 'paid' || pay.status === 'open') && (
                      <button type="button" className="secondary small" onClick={() => onAction('payment_email', pay)} disabled={Boolean(busy)}>
                        {pay.status === 'paid' ? 'Email receipt' : 'Email notice'}
                      </button>
                    )}
                    {pay.receiptEmail && pay.receiptEmail.sentAt && <div className="cd-cell-sub">Receipt sent {keepTime(whenText(pay.receiptEmail.sentAt, tz))}</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function PortalCard({ d, tz, busy, onAction }) {
  const c = d.contract;
  const a = d.actions || {};
  const portal = c.portal || {};
  const users = d.portalUsers || [];
  const payPage = a.payment_link && ['awaiting_payment', 'past_due', 'unpaid'].includes(c.status);
  return (
    <section className="card" aria-labelledby="cd-portal-title">
      <CardHead icon="users" title="Client portal" id="cd-portal-title" />
      <p className="cd-quiet" style={{ marginTop: 0 }}>
        {portal.invitedAt
          ? sentences(
              `Invited ${whenText(portal.invitedAt, tz)}${portal.inviteCount > 1 ? ` (${portal.inviteCount} times)` : ''}`,
              portal.firstLoginAt ? `First sign-in ${whenText(portal.firstLoginAt, tz)}` : 'Nobody has signed in yet'
            )
          : c.needsAttention
            ? 'The invitation goes out once the plan is set.'
            : 'No invitation sent yet.'}
      </p>
      {users.length > 0 && (
        <ul className="cd-related">
          {users.map((u) => (
            <li key={u._id}>
              <span style={{ flex: '1 1 200px', minWidth: 0, overflowWrap: 'anywhere' }}>
                <strong>{u.email}</strong>
                {u.name ? <span className="muted"> · {u.name}</span> : null}
              </span>
              {u.disabled ? (
                <StatusChip tone="err">Turned off</StatusChip>
              ) : u.locked ? (
                <StatusChip tone="err">Locked</StatusChip>
              ) : u.hasPassword ? (
                <StatusChip tone="ok">Password set</StatusChip>
              ) : u.invitePending ? (
                <StatusChip tone="info">Invitation open</StatusChip>
              ) : (
                <StatusChip tone="neutral">Invitation expired</StatusChip>
              )}
              <span className="cd-quiet">
                {u.lastLoginAt ? `Last sign-in ${whenText(u.lastLoginAt, tz)}` : 'Never signed in'}
                {!u.hasPassword && u.inviteExpiresAt ? ` · link ${u.invitePending ? 'expires' : 'expired'} ${whenText(u.inviteExpiresAt, tz)}` : ''}
              </span>
            </li>
          ))}
        </ul>
      )}
      {(a.resend_invite || payPage) && (
        <div className="cd-actions">
          {a.resend_invite && (
            <button type="button" className="secondary" onClick={() => onAction('resend_invite')} disabled={Boolean(busy)}>
              {busy === 'resend_invite' ? 'Sending…' : 'Resend welcome email'}
            </button>
          )}
          {payPage && (
            <button type="button" className="secondary" onClick={() => onAction('copy_pay_page')} disabled={Boolean(busy)} title="The portal payment page. The client signs in first.">
              Copy payment page link
            </button>
          )}
        </div>
      )}
    </section>
  );
}

export default function BillingTab({ d, tz, busy, onAction, onUpdated }) {
  const c = d.contract;
  const signed = ['awaiting_payment', 'active', 'past_due', 'unpaid', 'canceled'].includes(c.status);
  if (!signed) {
    return (
      <section className="card">
        <Empty icon="card" title="Billing starts after signing">
          Once the agreement is signed, the client sets up payment and every charge shows here.
          {c.status === 'declined' || c.status === 'voided' ? ' This agreement was not signed, so nothing was charged.' : ''}
        </Empty>
      </section>
    );
  }
  return (
    <div className="cd-stack">
      <BillingCard d={d} tz={tz} busy={busy} onAction={onAction} />
      {c.status === 'awaiting_payment' && <AlarmAccountCard detail={d} tz={tz} onUpdated={onUpdated} sections={['paylink']} />}
      <PaymentsCard d={d} tz={tz} busy={busy} onAction={onAction} />
      <PortalCard d={d} tz={tz} busy={busy} onAction={onAction} />
    </div>
  );
}
