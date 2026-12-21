import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { papi } from '../portalApi.js';
import { usePortalTitle } from '../portalAuth.jsx';
import { forgetSignToken } from './signToken.js';
import { CallLine, CenterCard, SignProblem } from './SignParts.jsx';
import SignOutcome from './SignOutcome.jsx';

// /portal/sign/done?c=<contractId>&r=<recipientId>&event=<DocuSign event> —
// where DocuSign sends the signer back (§7.2). With the tab's token it asks
// POST /api/portal/sign/return; while DocuSign is still confirming
// (signed_pending) it asks again when the server's retryAfter says, within
// the server's budget of checks, then shows Signed, Waiting for the other
// signer, or Processing with a Check again button. A decline DocuSign has not
// confirmed yet (declined_pending) says it is being recorded, with no way
// back to signing. The URL carries no token.

// Answers after which the token has nothing more to do in this tab. While
// waiting for the other signer it is kept, so a reload shows the news.
const FINAL = ['signed', 'declined', 'declined_pending', 'not_available'];
const MAX_WAIT_S = 60;

function Checking() {
  usePortalTitle('Checking your signature');
  return (
    <CenterCard icon="clock" title="Checking your signature">
      <p className="pt-lead" role="status">
        One moment while we check with DocuSign.
      </p>
      <span className="pt-progress" aria-hidden="true">
        <span />
      </span>
    </CenterCard>
  );
}

function NoToken({ event }) {
  usePortalTitle(event === 'signing_complete' ? 'Thank you for signing' : 'Signing');
  if (event === 'signing_complete') {
    return (
      <CenterCard icon="checkCircle" tone="ok" title="Thank you for signing">
        <p className="pt-lead">We are confirming your signature with DocuSign. We will email you once it is done, with what happens next.</p>
        <p className="pt-muted">You can close this page.</p>
        <CallLine />
      </CenterCard>
    );
  }
  // Not confirmed by us yet: worded as being recorded.
  if (event === 'decline') return <SignOutcome outcome={{ state: 'declined_pending' }} />;
  return <SignOutcome outcome={{ state: 'not_finished' }} event={event} />;
}

/**
 * @param {{link: {token: string, cid: string, rid: string}}} p
 */
export default function SignDone({ link }) {
  const [params] = useSearchParams();
  const cid = params.get('c') || '';
  const rid = params.get('r') || '';
  const event = String(params.get('event') || '').toLowerCase();
  // The token this tab holds, if it is for this agreement and signer.
  const token = link.token && (!cid || !link.cid || link.cid === cid) && (!rid || !link.rid || link.rid === rid) ? link.token : '';

  const [round, setRound] = useState(0);
  const [st, setSt] = useState({ outcome: null, checking: Boolean(token), error: null });

  useEffect(() => {
    if (!token) return undefined;
    let cancelled = false;
    let timer = null;
    async function check() {
      setSt((s) => ({ ...s, checking: true, error: null }));
      try {
        const out = await papi.post('/api/portal/sign/return', { token, event });
        if (cancelled) return;
        if (out && out.state === 'signed_pending' && Number(out.checksLeft) > 0 && Number(out.retryAfter) > 0) {
          setSt({ outcome: out, checking: true, error: null });
          timer = setTimeout(check, Math.min(Number(out.retryAfter), MAX_WAIT_S) * 1000);
          return;
        }
        if (out && FINAL.includes(out.state)) forgetSignToken();
        setSt({ outcome: out || { state: 'not_finished' }, checking: false, error: null });
      } catch (err) {
        if (cancelled) return;
        setSt({ outcome: null, checking: false, error: err });
      }
    }
    check();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [token, event, round]);

  if (!token) return <NoToken event={event} />;
  if (st.error) return <SignProblem error={st.error} onRetry={() => setRound((n) => n + 1)} />;
  if (!st.outcome) return <Checking />;
  return (
    <SignOutcome
      outcome={st.outcome}
      event={event}
      checking={st.checking}
      onCheckAgain={() => setRound((n) => n + 1)}
      canReturn={st.outcome.state === 'not_finished'}
    />
  );
}
