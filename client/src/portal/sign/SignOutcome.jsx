import { useEffect } from 'react';
import { Link } from 'react-router-dom';
import Icon from '../icons.jsx';
import { useBrand, usePortalAuth, usePortalTitle } from '../portalAuth.jsx';
import { Spinner } from '../ui.jsx';
import { CallLine, CenterCard, SignedNextSteps } from './SignParts.jsx';

// Where a signer stands after signing (POST /api/portal/sign/return, §7.2):
// signed, waiting for the other signer (or the company's countersignature),
// signed but DocuSign still confirming, declined (or declined and still being
// recorded), not finished, or no longer available. Shared by the review page
// (a link that was already used) and the page DocuSign returns to.

// DocuSign's return events that are not a signature.
const NOT_FINISHED_TEXT = {
  cancel: 'You left the signing page before you finished. Nothing was signed.',
  session_timeout: 'The signing page closed because it was open too long without activity. Nothing was signed.',
  ttl_expired: 'The signing page expired before you finished. Nothing was signed.',
  viewing_complete: 'You viewed the agreement without signing it.',
  exception: 'Something went wrong on the signing page. Nothing was signed.',
  id_check_failed: 'The identity check did not go through. Nothing was signed.',
  access_code_failed: 'The access code was not accepted. Nothing was signed.',
  fax_pending: 'Signing by fax is not used for this agreement. Nothing was signed.',
  decline: 'You chose not to sign. Nothing was signed.',
};

function AccountLink({ variant = 'primary' }) {
  const { me } = usePortalAuth();
  return (
    <Link to="/portal" className={`pt-btn pt-btn-${variant} pt-btn-lg`}>
      <Icon name="user" size={18} />
      <span>{me ? 'Go to my account' : 'Sign in to my account'}</span>
    </Link>
  );
}

/**
 * @param {{outcome: {state: string, waitingFor?: string, checksLeft?: number},
 *   event?: string, checking?: boolean, onCheckAgain?: Function, canReturn?: boolean}} p
 */
export default function SignOutcome({ outcome, event = '', checking = false, onCheckAgain, canReturn = false }) {
  const brand = useBrand();
  const state = (outcome && outcome.state) || '';
  const titles = {
    signed: 'Agreement signed',
    waiting_for_others: 'Waiting for the other signer',
    signed_pending: 'Confirming your signature',
    declined: 'Agreement declined',
    declined_pending: 'Agreement declined',
    not_finished: 'Not signed yet',
    not_available: 'Agreement not available',
  };
  usePortalTitle(titles[state] || 'Signing');

  // The heading takes focus so screen readers hear the result.
  useEffect(() => {
    const h = document.getElementById('pt-sign-title');
    if (h) h.focus({ preventScroll: true });
  }, [state]);

  if (state === 'signed') {
    return (
      <CenterCard icon="checkCircle" tone="ok" title="Your agreement is signed" actions={<AccountLink />}>
        <p className="pt-lead">Thank you. Everyone has signed. Here is what happens next.</p>
        <SignedNextSteps />
        <CallLine />
      </CenterCard>
    );
  }

  if (state === 'waiting_for_others') {
    const who = String((outcome && outcome.waitingFor) || '').trim();
    return (
      <CenterCard icon="checkCircle" tone="ok" title="You have signed">
        <p className="pt-lead">
          Thank you. {who ? `We are waiting for ${who} to sign.` : 'We are waiting for the other signer.'} We will email you a copy of the signed agreement once everyone has signed.
        </p>
        <p className="pt-muted">That email also explains how to set up your monthly payment and your account. You can close this page.</p>
        <CallLine />
      </CenterCard>
    );
  }

  if (state === 'signed_pending') {
    return (
      <CenterCard
        icon="clock"
        title="Signed — confirming with DocuSign"
        actions={
          onCheckAgain ? (
            <button type="button" className="pt-btn pt-btn-secondary pt-btn-lg" onClick={onCheckAgain} disabled={checking}>
              {checking ? <Spinner /> : <Icon name="refresh" size={18} />}
              <span>{checking ? 'Checking…' : 'Check again'}</span>
            </button>
          ) : null
        }
      >
        <p className="pt-lead">Thank you. DocuSign is still confirming your signature. This usually takes a minute or two.</p>
        {checking && (
          <span className="pt-progress" aria-hidden="true">
            <span />
          </span>
        )}
        <p className="pt-muted">You do not need to sign again. We will email you once it is confirmed. You can close this page.</p>
        <CallLine />
      </CenterCard>
    );
  }

  if (state === 'declined') {
    return (
      <CenterCard icon="info" title="You declined the agreement">
        <p className="pt-lead">We let {brand.companyName} know. If this was a mistake, or you would like a different agreement, call us.</p>
        <CallLine prefix="" />
      </CenterCard>
    );
  }

  // Declined in DocuSign; our copy catches up within minutes. Nothing to
  // return to.
  if (state === 'declined_pending') {
    return (
      <CenterCard icon="info" title="You chose not to sign">
        <p className="pt-lead">We are recording your answer and will let {brand.companyName} know. Nothing was signed.</p>
        <p className="pt-muted">You can close this page.</p>
        <CallLine prefix="Was this a mistake, or would you like a different agreement?" />
      </CenterCard>
    );
  }

  if (state === 'not_available') {
    return (
      <CenterCard icon="info" title="This agreement can no longer be signed online">
        <p className="pt-lead">It was withdrawn or replaced. If you have questions about it, call us.</p>
        <CallLine prefix="" />
      </CenterCard>
    );
  }

  // not_finished (or anything unknown): nothing was signed.
  return (
    <CenterCard
      icon="pen"
      tone="warn"
      title="You have not signed yet"
      actions={
        canReturn ? (
          <Link to="/portal/sign" className="pt-btn pt-btn-primary pt-btn-lg">
            <span>Return to signing</span>
            <Icon name="arrowRight" size={18} />
          </Link>
        ) : null
      }
    >
      <p className="pt-lead">{NOT_FINISHED_TEXT[event] || 'Your agreement is not signed yet.'}</p>
      {!canReturn && <p className="pt-muted">To continue, open the signing link in the most recent email we sent you.</p>}
      <CallLine />
    </CenterCard>
  );
}
