import { useState } from 'react';
import { Link } from 'react-router-dom';
import Icon from './icons.jsx';
import { useContract } from './PortalData.jsx';
import { errText, useBrand, usePortalAuth, usePortalTitle } from './portalAuth.jsx';
import { dateLong, telHref } from './format.js';
import { AgreementLine, Card, EmptyState, LoadingCard, Notice, PageHeader } from './ui.jsx';
import { ContractGate } from './parts.jsx';
import { useSetup } from './setup/useSetup.js';
import SetupSummary from './setup/SetupSummary.jsx';
import SetupWizard from './setup/SetupWizard.jsx';
import './setup/setup.css';

// /portal/setup — emergency contacts, codes and notes for responders (§4,
// §5.1 Setup). Emailed setup links land here (/portal/setup?contract=<id>).
//
//   sent                       sign first (a restart's copied setup is
//                              confirmed after signing)
//   running, not started       the guided steps (while the first payment is
//                              due: "Next: your monthly payment" first)
//   submitted / legacy         the masked view: Show and Change behind the
//                              password
//   needs_confirmation         the same, with Confirm (a restart)
//   ended                      read only; deleted after the retention days
//   purged                     deleted
export default function PortalSetup() {
  usePortalTitle('Setup');
  const { summary } = useContract();
  return (
    <>
      <PageHeader title="Contacts and codes" subtitle={summary ? <AgreementLine c={summary} /> : ''} />
      <ContractGate loadingLines={5}>{(c) => <SetupBody key={c.id} c={c} />}</ContractGate>
    </>
  );
}

function SetupBody({ c }) {
  const { reload: reloadContract } = useContract();
  const { view, error, loading, reload, api } = useSetup(c.id);
  const [started, setStarted] = useState(false);
  const [justSubmitted, setJustSubmitted] = useState(false);

  if (c.status === 'sent') return <SignFirst view={view} />;
  if (loading && !view) return <LoadingCard lines={5} label="Loading your contacts and codes" tall />;
  if (!view) {
    return (
      <Notice
        tone="danger"
        title="We could not load your contacts and codes"
        actions={
          <button type="button" className="pt-btn pt-btn-secondary" onClick={() => reload()}>
            <Icon name="refresh" size={18} />
            <span>Try again</span>
          </button>
        }
      >
        <p>{errText(error)}</p>
      </Notice>
    );
  }
  if (view.purged) return <Purged c={c} view={view} />;
  if (!view.open) return <Ended c={c} view={view} api={api} />;

  const st = view.status;
  if (st === 'submitted' || st === 'needs_confirmation' || st === 'legacy') {
    return <SetupSummary c={c} view={view} api={api} banner={justSubmitted ? 'submitted' : ''} onChanged={reloadContract} />;
  }
  if (c.status === 'awaiting_payment' && st !== 'in_progress' && !started) {
    return <PayFirst c={c} onStart={() => setStarted(true)} />;
  }
  return <SetupWizard view={view} api={api} onSubmitted={() => setJustSubmitted(true)} onChanged={reloadContract} />;
}

function SignFirst({ view }) {
  const { link } = useContract();
  return (
    <Card>
      <EmptyState
        icon="pen"
        title="Sign your agreement first"
        action={
          <Link to={link('/portal')} className="pt-btn pt-btn-primary">
            <span>Go to your agreement</span>
            <Icon name="arrowRight" size={18} />
          </Link>
        }
      >
        <p>Once everyone has signed, you add your emergency contacts and choose your codes here.</p>
        {view && view.status === 'needs_confirmation' && <p>We copied your contacts and codes from your previous agreement. After signing, you only need to check and confirm them.</p>}
      </EmptyState>
    </Card>
  );
}

function PayFirst({ c, onStart }) {
  const brand = useBrand();
  const canPay = Boolean(c.actions && c.actions.checkout);
  return (
    <Card className="pt-setup-intro" aria-labelledby="pt-setup-intro-title">
      <span className="pt-setup-intro-icon" aria-hidden="true">
        <Icon name="card" size={24} />
      </span>
      <h2 className="pt-h2" id="pt-setup-intro-title">
        Next: your monthly payment
      </h2>
      <p>Your agreement is signed. The next step is your monthly payment. You can add your emergency contacts and choose your codes before or after you pay. It takes about 5 minutes.</p>
      <div className="pt-setup-actions pt-setup-intro-actions">
        {canPay && (
          <Link to={`/portal/pay?contract=${encodeURIComponent(c.id)}`} className="pt-btn pt-btn-primary">
            <Icon name="card" size={18} />
            <span>Set up payment</span>
          </Link>
        )}
        <button type="button" className={`pt-btn ${canPay ? 'pt-btn-secondary' : 'pt-btn-primary'}`} onClick={onStart}>
          <span>Start setup now</span>
          <Icon name="arrowRight" size={18} />
        </button>
      </div>
      {!canPay && (
        <p className="pt-fine">
          Online payment is not available right now. We will contact you about it
          {brand.phone ? (
            <>
              , or you can call us at <a href={telHref(brand.phoneDigits || brand.phone)} className="pt-nowrap">{brand.phone}</a>
            </>
          ) : null}
          .
        </p>
      )}
    </Card>
  );
}

function NewAgreementButton({ c }) {
  const { select } = useContract();
  if (!c.replacedBy) return null;
  return (
    <button type="button" className="pt-btn pt-btn-primary" onClick={() => select(c.replacedBy, { path: '/portal/setup' })}>
      <span>Go to your new agreement</span>
      <Icon name="arrowRight" size={18} />
    </button>
  );
}

function Ended({ c, view, api }) {
  const days = (view.limits && view.limits.retentionDays) || 30;
  const replaced = c.isCurrent === false;
  return (
    <div className="pt-stack">
      <Notice tone="neutral" icon="info" title={replaced ? 'This agreement was replaced' : 'This agreement has ended'} actions={<NewAgreementButton c={c} />}>
        <p>
          Contacts and codes can only be changed while an agreement is running. To protect your privacy, we delete them {days} days after the agreement ends.
        </p>
      </Notice>
      <SetupSummary c={c} view={view} api={api} readOnly />
    </div>
  );
}

function Purged({ c, view }) {
  const { me } = usePortalAuth();
  const tz = me && me.timezone;
  return (
    <Card>
      <EmptyState icon="shield" title="Your contacts and codes were deleted" action={<NewAgreementButton c={c} />}>
        <p>
          This agreement has ended. To protect your privacy, we deleted its emergency contacts and codes
          {view.purgedAt ? ` on ${dateLong(view.purgedAt, tz)}` : ''}.
        </p>
      </EmptyState>
    </Card>
  );
}
