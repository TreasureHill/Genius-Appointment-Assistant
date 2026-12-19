import { useState } from 'react';
import { Link } from 'react-router-dom';
import Icon from './icons.jsx';
import { papi } from './portalApi.js';
import { errText, useBrand, usePortalAuth, usePortalTitle } from './portalAuth.jsx';
import { useActivity, useContract } from './PortalData.jsx';
import { addressLine, cardBrand, dateLong, dateShort, dayOnly, firstName, isoOf, money, sentence } from './format.js';
import { AgreementLine, Card, CopyButton, ExternalLink, KeepTogether, LiveMessage, PageHeader, Skeleton, Spinner, StatusPill } from './ui.jsx';
import { CallUsLink, ContractGate, EmergencyNumbers, emergencyOf, useBillingPortal } from './parts.jsx';

// /portal — the Overview (§5.1): what is going on with this agreement and the
// one thing to do next, the steps from signing to monitoring, the plan and
// next payment, the account number, the emergency numbers and recent activity.

export default function PortalOverview() {
  const { me } = usePortalAuth();
  const { summary, contracts } = useContract();
  usePortalTitle('Overview');
  const name = firstName(me && me.name);
  const subtitle = summary ? <AgreementLine c={summary} /> : '';
  // A new agreement waiting for this homeowner's signature (a restart), when
  // another agreement is on screen.
  const toSign = contracts.find((x) => x.needsSigning && (!summary || x.id !== summary.id));

  return (
    <>
      <PageHeader title={name ? `Hello, ${name}` : 'Your account'} subtitle={subtitle} />
      <ContractGate loadingLines={5}>{(c) => <OverviewBody c={c} toSign={toSign} />}</ContractGate>
    </>
  );
}

function OverviewBody({ c, toSign }) {
  const showToSign = toSign && c.replacedBy !== toSign.id;
  const steps = Array.isArray(c.nextSteps) ? c.nextSteps : [];
  // The checklist is for getting started: once monitoring is live it has done
  // its job (even if a step before it was never ticked off by staff).
  const live = steps.some((s) => s.key === 'monitoring_live' && s.state === 'done');
  const showSteps = steps.length > 0 && !live && steps.some((s) => s.state !== 'done');
  return (
    <div className="pt-stack">
      {showToSign && <NewAgreementCard contract={toSign} />}
      <Hero c={c} />
      {showSteps && <NextSteps c={c} steps={steps} />}
      {c.status !== 'sent' && <SummaryRow c={c} />}
      <EmergencyCard c={c} />
      <ActivityCard id={c.id} />
    </div>
  );
}

const ENDED = ['canceled', 'voided', 'declined'];

/**
 * The emergency numbers, with a line that fits the agreement: monitored,
 * not live yet, or ended (then the monitoring centre no longer gets alarms).
 */
function EmergencyCard({ c }) {
  const brand = useBrand();
  const emergency = emergencyOf(c, brand).emergencyNumber;
  let text = 'When your alarm goes off, the monitoring centre calls you first. Answer, and give your disarm phrase if it was a false alarm.';
  let help = true;
  if (ENDED.includes(c.status)) {
    text = `This agreement has ended, so alarms from your home no longer go to the monitoring centre. In an emergency, call ${emergency}.`;
    help = false;
  } else if (!c.monitoringStartedAt) {
    text = `Your monitoring is not live yet. Until it is, call ${emergency} yourself in an emergency.`;
  }
  return (
    <Card title="In an emergency" icon="siren" className="pt-emergency-card">
      <EmergencyNumbers contract={c} />
      <p className="pt-fine">
        {text}
        {help && (
          <>
            {' '}
            <HelpLink />
          </>
        )}
      </p>
    </Card>
  );
}

function HelpLink() {
  const { link } = useContract();
  return (
    <Link to={link('/portal/help')} className="pt-link">
      What to do when the alarm goes off
    </Link>
  );
}

// ---------------------------------------------------------------------------
// New agreement to sign (restarts)
// ---------------------------------------------------------------------------

function NewAgreementCard({ contract }) {
  const { select } = useContract();
  return (
    <section className="pt-callout" aria-labelledby="pt-new-agreement">
      <span className="pt-callout-icon" aria-hidden="true">
        <Icon name="pen" size={22} />
      </span>
      <div className="pt-callout-body">
        <h2 className="pt-h3" id="pt-new-agreement">
          New agreement to sign
        </h2>
        <p>
          Agreement {contract.number}
          {addressLine(contract) ? ` for ${addressLine(contract)}` : ''} is waiting for your signature.
        </p>
      </div>
      <button type="button" className="pt-btn pt-btn-primary" onClick={() => select(contract.id, { path: '/portal' })}>
        <span>Open agreement</span>
        <Icon name="arrowRight" size={18} />
      </button>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Status hero: the state in one sentence and the one next step
// ---------------------------------------------------------------------------

function Hero({ c }) {
  const { me } = usePortalAuth();
  const brand = useBrand();
  const { contracts, link, select } = useContract();
  const tz = me && me.timezone;
  const billingPortal = useBillingPortal(c.id);
  const replacement = c.replacedBy ? (contracts || []).find((x) => x.id === c.replacedBy) || null : null;
  const [signBusy, setSignBusy] = useState(false);
  const [signMsg, setSignMsg] = useState({ tone: 'ok', text: '' });

  async function openSigning() {
    setSignBusy(true);
    setSignMsg({ tone: 'ok', text: '' });
    try {
      const r = await papi.post(`/api/portal/contracts/${encodeURIComponent(c.id)}/sign-link`);
      if (r && r.url) {
        window.location.assign(r.url);
        return; // the browser is leaving for the signing page
      }
      if (r && r.signed) setSignMsg({ tone: 'ok', text: 'You have already signed this agreement.' });
      else setSignMsg({ tone: 'warn', text: sentence((r && r.message) || 'Check your email for the signing link') });
    } catch (err) {
      setSignMsg({ tone: 'danger', text: errText(err) });
    }
    setSignBusy(false);
  }

  const h = heroFor(c, { tz, brand, replacement });
  let action = null;
  let secondary = null;
  switch (h.action) {
    case 'sign':
      action = (
        <button type="button" className="pt-btn pt-btn-primary pt-btn-lg" onClick={openSigning} disabled={signBusy}>
          {signBusy ? <Spinner /> : <Icon name="pen" size={18} />}
          <span>{signBusy ? 'Opening your agreement…' : 'Review and sign'}</span>
        </button>
      );
      break;
    case 'pay':
      action = (
        <Link to={`/portal/pay?contract=${encodeURIComponent(c.id)}`} className="pt-btn pt-btn-primary pt-btn-lg">
          <Icon name="card" size={18} />
          <span>Set up payment</span>
        </Link>
      );
      break;
    case 'pay_now':
      action = c.payNow && c.payNow.url ? <ExternalLink href={c.payNow.url} variant="primary" className="pt-btn-lg" icon="card">{`Pay ${money(c.payNow.amountCents)} now`}</ExternalLink> : null;
      secondary =
        c.actions && c.actions.manageCard ? (
          <button type="button" className="pt-btn pt-btn-secondary pt-btn-lg" onClick={billingPortal.open} disabled={billingPortal.busy}>
            {billingPortal.busy ? <Spinner /> : <Icon name="card" size={18} />}
            <span>{billingPortal.busy ? 'Opening…' : 'Update card'}</span>
          </button>
        ) : (
          <Link to={link('/portal/billing')} className="pt-btn pt-btn-secondary pt-btn-lg">
            <span>See billing</span>
          </Link>
        );
      break;
    case 'setup':
      action = (
        <Link to={link('/portal/setup')} className="pt-btn pt-btn-primary pt-btn-lg">
          <Icon name="shield" size={18} />
          <span>{h.actionLabel || 'Start setup'}</span>
        </Link>
      );
      break;
    case 'new_agreement':
      action = (
        <button type="button" className="pt-btn pt-btn-primary pt-btn-lg" onClick={() => select(c.replacedBy, { path: '/portal' })}>
          <span>Open your new agreement</span>
          <Icon name="arrowRight" size={18} />
        </button>
      );
      break;
    case 'call':
      secondary = <CallUsLink />;
      break;
    case 'billing':
      secondary = (
        <Link to={link('/portal/billing')} className="pt-btn pt-btn-secondary">
          <span>See billing and receipts</span>
        </Link>
      );
      break;
    default:
      break;
  }

  return (
    <section className={`pt-hero pt-tone-${h.tone}`} aria-labelledby="pt-hero-title">
      <span className="pt-hero-icon" aria-hidden="true">
        <Icon name={h.icon} size={26} />
      </span>
      <div className="pt-hero-body">
        <p className="pt-hero-kicker">
          <StatusPill status={c.status} />
          {h.kicker && <span className="pt-hero-kicker-text">{h.kicker}</span>}
        </p>
        <h2 className="pt-hero-title" id="pt-hero-title">
          {h.title}
        </h2>
        {h.body && (
          <p className="pt-hero-text">
            <KeepTogether text={h.body} />
          </p>
        )}
        {h.signers && h.signers.length > 1 && (
          <ul className="pt-signers" aria-label="Signatures">
            {h.signers.map((s) => (
              <li key={`${s.role}-${s.name}`}>
                <Icon name={s.signed ? 'checkCircle' : 'clock'} size={18} className={s.signed ? 'pt-text-ok' : 'pt-text-muted'} />
                <span>{s.name}</span>
                <span className="pt-signer-state">{s.signed ? 'Signed' : 'Not signed yet'}</span>
              </li>
            ))}
          </ul>
        )}
        {(action || secondary) && (
          <div className="pt-hero-actions">
            {action}
            {secondary}
          </div>
        )}
        {h.note && (
          <p className="pt-hero-note">
            <KeepTogether text={h.note} />
          </p>
        )}
        <LiveMessage tone={signMsg.tone}>{signMsg.text}</LiveMessage>
        {billingPortal.error && (
          <p className="pt-inline-error" role="alert">
            <Icon name="alert" size={16} />
            <span>{billingPortal.error}</span>
          </p>
        )}
      </div>
    </section>
  );
}

/**
 * What the hero says for an agreement (pure): {tone, icon, kicker, title,
 * body, action, actionLabel, note, signers}. Order: signing, ended, overdue,
 * first payment, cancellation on its way, setup, installation, monitoring.
 */
export function heroFor(c, { tz, brand, replacement = null }) {
  const b = c.billing || {};
  const steps = Array.isArray(c.nextSteps) ? c.nextSteps : [];
  const current = steps.find((s) => s.state === 'current');
  const total = c.pricing ? money(c.pricing.totalCents) : '';
  const phone = brand.phone ? ` at ${brand.phone}` : '';

  if (c.status === 'sent') {
    const s = c.signing || {};
    const signers = (c.purchasers || []).filter((p) => p.signs !== false);
    const waiting = signers.filter((p) => !p.signed).map((p) => p.name).filter(Boolean);
    if (s.mySignStatus === 'signed') {
      return {
        tone: 'brand',
        icon: 'checkCircle',
        kicker: 'Waiting for others',
        title: 'You have signed',
        body: waiting.length ? `Thank you. We are waiting for ${waiting.join(' and ')} to sign. We will email you once everyone has signed.` : 'Thank you. We will email you once the agreement is complete.',
        signers,
      };
    }
    const app = s.delivery === 'app';
    return {
      tone: 'brand',
      icon: 'pen',
      kicker: 'Next step',
      title: 'Your new agreement is ready to sign',
      body: app ? 'Review the agreement, choose your plan if you are offered more than one, and sign online.' : 'DocuSign sent you an email with a link to review and sign the agreement. Check your inbox and spam folder.',
      action: app && s.canRequestLink ? 'sign' : 'call',
      note: app ? '' : `No email from DocuSign? Call us${phone} and we will send it again.`,
      signers,
    };
  }

  if (c.status === 'canceled') {
    const ended = b.endedAt || b.canceledAt;
    // A home never monitored (cancelled before the start) has an agreement
    // that ended, not monitoring (R5-04). An overdue payment left due by the
    // cancellation is still owed (it is never written off silently).
    const monitored = Boolean(c.monitoringStartedAt);
    const owed = Number((c.cancelService && c.cancelService.openCents) || 0);
    return {
      tone: 'neutral',
      icon: 'minus',
      kicker: '',
      title: monitored ? 'Your monitoring has ended' : 'Your agreement has ended',
      body: `${ended ? `${monitored ? 'Your service' : 'Your agreement'} ended on ${dateLong(ended, tz)}. ` : ''}${owed > 0 ? `Your overdue payment of ${money(owed)} is still due. ` : ''}${
        replacement
          ? replacement.status === 'sent'
            ? 'Your new agreement is ready for you to review and sign.'
            : `Agreement ${replacement.number} replaces it.`
          : c.replacedBy
            ? 'A new agreement replaces it.'
            : `To start again, call us${phone}.`
      }`,
      action: replacement ? 'new_agreement' : c.replacedBy ? '' : 'call',
    };
  }

  if (c.status === 'past_due' || c.status === 'unpaid') {
    const owed = (c.payNow && c.payNow.amountCents) || b.missedOpenCents || (c.pricing && c.pricing.totalCents) || 0;
    const retry = c.payNow && c.payNow.nextAttemptAt;
    const parts = [];
    if (b.lastFailureMessage) parts.push(sentence(b.lastFailureMessage));
    if (retry) parts.push(`We will try your card again on ${dateLong(retry, tz)}.`);
    // When the card cannot be changed online (Stripe off, or the customer is
    // shared with another household), it is updated by phone: say so.
    const update = c.actions && c.actions.manageCard ? 'update your card' : `call us${phone} to update your card`;
    parts.push(c.payNow && c.payNow.url ? `Pay now, or ${update} so the next try goes through.` : `${update.charAt(0).toUpperCase()}${update.slice(1)} and we will try the payment again.`);
    return {
      tone: 'danger',
      icon: 'alert',
      kicker: 'Action needed',
      title: owed ? `Your payment of ${money(owed)} did not go through` : 'Your last payment did not go through',
      body: parts.join(' '),
      action: 'pay_now',
    };
  }

  if (c.status === 'awaiting_payment') {
    if (c.needsAttention === 'package_missing') {
      return {
        tone: 'warn',
        icon: 'clock',
        kicker: 'Being checked',
        title: 'We are confirming your plan',
        body: `Your agreement is signed. We need to confirm which plan you chose before payment can be set up. ${brand.companyName} will contact you; there is nothing to do yet.`,
      };
    }
    const canPay = Boolean(c.actions && c.actions.checkout);
    return {
      tone: 'warn',
      icon: 'card',
      kicker: 'Next step',
      title: 'Set up your monthly payment',
      body: `Your agreement is signed. Add a card to start your monitoring${total ? `: the first payment of ${total} is charged today, then every month` : ''}.`,
      action: canPay ? 'pay' : 'call',
      // The Call button right above shows the number, so the note does not repeat it.
      note: canPay ? '' : 'Online payment is not available right now. We will contact you, or you can call us.',
    };
  }

  const cs = c.cancelService || {};
  const request = cs.request;
  const endsAt = (request && request.effectiveAt) || cs.scheduledEndAt || (b.cancelAtPeriodEnd ? b.currentPeriodEnd : null);
  if (request || cs.scheduledEndAt || b.cancelAtPeriodEnd) {
    return {
      tone: 'neutral',
      icon: 'calendar',
      kicker: 'Cancellation requested',
      title: endsAt ? `Your service ends on ${dateLong(endsAt, tz)}` : 'Your cancellation is being processed',
      // What is still charged, as the server words it (an overdue payment stays due).
      body: `${request && request.requestedAt ? `You asked to cancel on ${dateLong(request.requestedAt, tz)}. ` : ''}${c.monitoringStartedAt ? 'Your home stays monitored until then. ' : ''}${sentence(
        (cs.terms && cs.terms.period_end && cs.terms.period_end.chargeText) || 'You will not be charged again'
      )} Changed your mind? Call us${phone}.`,
      action: 'call',
    };
  }

  const setup = c.setup || {};
  const setupStep = steps.find((s) => s.key === 'setup');
  if (setup.open && setup.needsConfirmation) {
    return {
      tone: 'brand',
      icon: 'shield',
      kicker: 'Next step',
      title: 'Confirm your contacts and codes',
      body: 'We copied them from your previous agreement. Check that they are still right, then confirm them for the monitoring centre.',
      action: 'setup',
      actionLabel: 'Review and confirm',
    };
  }
  if (setup.open && setupStep && setupStep.state !== 'done') {
    const started = setup.status === 'in_progress';
    return {
      tone: 'brand',
      icon: 'shield',
      kicker: 'Next step',
      title: 'Add your emergency contacts and codes',
      body: 'When your alarm goes off, the monitoring centre needs to know who to call and the words that prove it is really you.',
      action: 'setup',
      actionLabel: started ? 'Continue setup' : 'Start setup',
    };
  }

  if (!c.monitoringStartedAt && current && (current.key === 'installation' || current.key === 'connect')) {
    const connect = current.key === 'connect';
    const scheduled = c.installationStatus === 'scheduled';
    return {
      tone: 'brand',
      icon: 'tool',
      kicker: 'Next step',
      title: connect ? 'Next: connect and test your system' : scheduled ? 'Your installation is scheduled' : 'Next: your installation',
      body: connect
        ? 'We will contact you to connect your system to the monitoring centre and test the signals together.'
        : scheduled
          ? 'We will contact you before the visit with the details.'
          : 'We will contact you to book a time for the installation.',
      action: 'billing',
    };
  }

  if (!c.monitoringStartedAt) {
    return {
      tone: 'brand',
      icon: 'clock',
      kicker: 'Almost there',
      title: 'Your monitoring starts soon',
      body: 'We will email you as soon as the monitoring centre is watching your home.',
      action: 'billing',
    };
  }

  const next = c.nextChargeAt ? ` Your next payment${total ? ` of ${total}` : ''} is on ${dateLong(c.nextChargeAt, tz)}.` : '';
  return {
    tone: 'ok',
    icon: 'shield',
    kicker: 'All set',
    title: 'Your home is monitored',
    body: `Monitoring has been live since ${dateLong(c.monitoringStartedAt, tz)}.${next}`,
    action: 'billing',
  };
}

// ---------------------------------------------------------------------------
// Next steps
// ---------------------------------------------------------------------------

const STEP_HELP = {
  payment: 'Add a card to start your monitoring.',
  setup: 'Tell us who to call and choose your codes.',
  installation: 'We will contact you to book a time.',
  connect: 'We will contact you to connect your system and test it.',
  monitoring_live: 'The monitoring centre starts watching your home.',
};

function NextSteps({ c, steps }) {
  const { me } = usePortalAuth();
  const { link } = useContract();
  const tz = me && me.timezone;
  const doneCount = steps.filter((s) => s.state === 'done').length;
  function when(s) {
    if (!s.at) return '';
    return s.key === 'installation' || s.key === 'connect' ? dayOnly(s.at) : dateShort(s.at, tz);
  }
  function stepAction(s) {
    if (s.key === 'payment' && c.actions && c.actions.checkout) {
      return (
        <Link to={`/portal/pay?contract=${encodeURIComponent(c.id)}`} className="pt-link pt-link-strong">
          Set up payment
          <Icon name="arrowRight" size={16} />
        </Link>
      );
    }
    if (s.key === 'setup' && c.setup && c.setup.open) {
      return (
        <Link to={link('/portal/setup')} className="pt-link pt-link-strong">
          {c.setup.needsConfirmation ? 'Review and confirm' : c.setup.status === 'in_progress' ? 'Continue setup' : 'Start setup'}
          <Icon name="arrowRight" size={16} />
        </Link>
      );
    }
    return null;
  }
  // Copied from the previous agreement: there is nothing to choose, only to check.
  const helpFor = (s) => (s.key === 'setup' && c.setup && c.setup.needsConfirmation ? 'Check the contacts and codes we copied, then confirm them.' : STEP_HELP[s.key]);
  return (
    <Card title="Your next steps" subtitle={`${doneCount} of ${steps.length} done`} icon="checkCircle">
      <ol className="pt-steps" style={{ '--pt-steps': steps.length }}>
        {steps.map((s, i) => (
          <li key={s.key} className={`pt-step is-${s.state}`} aria-current={s.state === 'current' ? 'step' : undefined}>
            <span className="pt-step-mark" aria-hidden="true">
              {s.state === 'done' ? <Icon name="check" size={16} strokeWidth={2.5} /> : <span>{i + 1}</span>}
            </span>
            <div className="pt-step-body">
              <p className="pt-step-title">{s.label}</p>
              <p className="pt-step-meta">
                {s.state === 'done' ? (
                  <>
                    <span>Done</span>
                    {when(s) && (
                      <>
                        {' · '}
                        <time dateTime={isoOf(s.at)}>{when(s)}</time>
                      </>
                    )}
                  </>
                ) : s.state === 'current' ? (
                  <span className="pt-step-now">Next step</span>
                ) : (
                  <span>Coming up</span>
                )}
              </p>
              {s.state === 'current' && helpFor(s) && <p className="pt-step-help">{helpFor(s)}</p>}
              {s.state === 'current' && stepAction(s)}
            </div>
          </li>
        ))}
      </ol>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Plan, next payment, account number
// ---------------------------------------------------------------------------

function SummaryRow({ c }) {
  const { me } = usePortalAuth();
  const tz = me && me.timezone;
  const p = c.pricing;
  const b = c.billing || {};
  const card = b.card;
  const tax = (p && p.taxLabel) || c.taxLabel || 'HST';
  const cs = c.cancelService || {};
  const ending = Boolean(cs.request || cs.scheduledEndAt || b.cancelAtPeriodEnd);

  let next = { value: '', sub: '' };
  if (c.status === 'canceled') next = { value: 'None', sub: 'This agreement has ended' };
  else if (c.status === 'awaiting_payment') next = { value: 'Not set up yet', sub: p ? `First payment of ${money(p.totalCents)} when you add a card` : 'Starts when you add a card' };
  else if (c.status === 'past_due' || c.status === 'unpaid') next = { value: 'Overdue', sub: c.payNow ? `${money(c.payNow.amountCents)} to pay now` : c.actions && c.actions.manageCard ? 'Please update your card' : 'Call us to update your card' };
  else if (ending) next = { value: 'None', sub: 'You will not be charged again' };
  else if (c.nextChargeAt) next = { value: dateShort(c.nextChargeAt, tz), sub: [p ? money(p.totalCents) : '', card ? `${cardBrand(card.brand)} ending ${card.last4}` : ''].filter(Boolean).join(' · ') };
  else next = { value: 'Not scheduled', sub: '' };

  return (
    <div className="pt-stats">
      <div className="pt-stat">
        <p className="pt-stat-label">Your plan</p>
        <p className="pt-stat-value pt-stat-value-text">{c.packageLabel || (p && p.label) || 'To be confirmed'}</p>
        {p ? (
          <p className="pt-stat-sub">
            {money(p.unitCents)} + {money(p.taxCents)} {tax} = <strong>{money(p.totalCents)}</strong> a month
          </p>
        ) : (
          <p className="pt-stat-sub">The price is confirmed when your plan is.</p>
        )}
      </div>
      <div className="pt-stat">
        <p className="pt-stat-label">Next payment</p>
        <p className="pt-stat-value">{next.value}</p>
        {next.sub && <p className="pt-stat-sub">{next.sub}</p>}
      </div>
      <div className="pt-stat">
        <p className="pt-stat-label">Account number</p>
        {c.accountNumber ? (
          <>
            <p className="pt-stat-value pt-mono">
              {c.accountNumber}
              <CopyButton text={c.accountNumber} label="Copy" />
            </p>
            <p className="pt-stat-sub">
              {c.status === 'canceled' ? 'For your records. This agreement has ended.' : 'Give this number when you call the monitoring centre.'}
            </p>
          </>
        ) : (
          <>
            <p className="pt-stat-value pt-stat-value-text">{c.status === 'canceled' ? 'Not in use' : 'Not assigned yet'}</p>
            <p className="pt-stat-sub">{c.status === 'canceled' ? 'This agreement has ended.' : 'We assign it before your monitoring starts.'}</p>
          </>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Recent activity
// ---------------------------------------------------------------------------

const ACTIVITY_ICON = {
  sent: 'mail',
  completed: 'pen',
  paper_signed: 'pen',
  countersigned: 'pen',
  copy_sent: 'file',
  activated: 'card',
  payment_succeeded: 'card',
  payment_failed: 'alert',
  payment_refunded: 'receipt',
  refund_issued: 'receipt',
  cancel_requested: 'calendar',
  canceled: 'minus',
  installed: 'tool',
  welcome_packet_sent: 'mail',
  monitoring_started: 'shield',
  setup_contacts_saved: 'user',
  setup_codes_saved: 'key',
  setup_notes_saved: 'file',
  setup_submitted: 'checkCircle',
  setup_confirmed: 'checkCircle',
  setup_synced: 'bell',
  portal_request: 'message',
  portal_request_handled: 'message',
};
const SHOW_FIRST = 6;

function ActivityCard({ id }) {
  const { me } = usePortalAuth();
  const tz = me && me.timezone;
  const { events, error, reload } = useActivity(id);
  const [all, setAll] = useState(false);
  const shown = events ? (all ? events : events.slice(0, SHOW_FIRST)) : [];
  return (
    <Card title="Recent activity" icon="pulse">
      {error ? (
        <div className="pt-inline-row">
          <p className="pt-inline-error" role="alert">
            <Icon name="alert" size={16} />
            <span>{errText(error, 'Recent activity could not be loaded.')}</span>
          </p>
          <button type="button" className="pt-btn pt-btn-secondary pt-btn-sm" onClick={reload}>
            Try again
          </button>
        </div>
      ) : !events ? (
        <ul className="pt-activity" aria-busy="true" aria-label="Loading recent activity">
          {[0, 1, 2].map((i) => (
            <li key={i}>
              <Skeleton width={32} height={32} className="pt-skeleton-round" />
              <Skeleton width="55%" height={14} />
              <Skeleton width={80} height={14} />
            </li>
          ))}
        </ul>
      ) : events.length === 0 ? (
        <p className="pt-muted">Nothing yet. Payments, signatures and messages show up here.</p>
      ) : (
        <>
          <ul className="pt-activity">
            {shown.map((e, i) => (
              <li key={`${e.type}-${e.at}-${i}`}>
                <span className="pt-activity-icon" aria-hidden="true">
                  <Icon name={ACTIVITY_ICON[e.type] || 'pulse'} size={16} />
                </span>
                <span className="pt-activity-text">{e.text}</span>
                <time className="pt-activity-date" dateTime={isoOf(e.at)}>
                  {dateShort(e.at, tz)}
                </time>
              </li>
            ))}
          </ul>
          {events.length > SHOW_FIRST && (
            <button type="button" className="pt-btn pt-btn-ghost pt-btn-sm pt-activity-more" onClick={() => setAll((v) => !v)} aria-expanded={all}>
              <span>{all ? 'Show less' : `Show all ${events.length}`}</span>
              <Icon name="chevronDown" size={16} className={all ? 'pt-rotate-180' : ''} />
            </button>
          )}
        </>
      )}
    </Card>
  );
}

