import { useEffect, useRef, useState } from 'react';
import { Link, Navigate, useLocation, useSearchParams } from 'react-router-dom';
import Icon from './icons.jsx';
import { papi } from './portalApi.js';
import PortalShell, { PortalLoadingScreen, PublicShell } from './PortalShell.jsx';
import { PortalDataProvider } from './PortalData.jsx';
import { errText, isPayScope, loginPathFor, readHashToken, stripHash, unlockAction, useBrand, usePortalAuth, usePortalTitle, welcomePacketFollowsPayment } from './portalAuth.jsx';
import { cardBrand, dateLong, dayOrdinalOf, money, taxRate } from './format.js';
import { AgreementLine, Card, KeepTogether, LoadingCard, Notice, PageHeader, Spinner } from './ui.jsx';

const POLL_EVERY_MS = 2000;
const POLL_FOR_MS = 30000;

// /portal/pay?contract=<id> — the target of every "set up your payment" email,
// and of the pay link /portal/pay?contract=<id>#t=<token> (§4.5, §5.4).
// Checkout sessions are made fresh on each click (their URLs expire), and the
// page never takes "?checkout=success" at its word: only the server's view of
// the contract, which the Stripe webhook updates, counts.
//
// Routed outside the signed-in pages so the token can be exchanged first:
//   #t= and no full session for this agreement → POST /auth/paylink → a pay
//     session (this page only) → the pay page, with the way to a full account
//   #t= refused → "this link has expired" (sign in, or get a new link), or
//     link_not_needed → "this link is no longer needed" (sign in)
//   no token, no session → the sign-in page, which comes back here
//   a full session → the pay page inside the normal portal frame

export default function PortalPay() {
  const { me, loading, loginWithPayLink } = usePortalAuth();
  const location = useLocation();
  const [params] = useSearchParams();
  const requested = params.get('contract') || '';
  // Read once, before it is taken out of the address bar.
  const [token] = useState(() => readHashToken());
  // waiting | exchanging | ok | failed | skipped | none
  const [phase, setPhase] = useState(token ? 'waiting' : 'none');
  const [exchangeErr, setExchangeErr] = useState(null);
  const [linkedId, setLinkedId] = useState('');
  // One exchange per page load. StrictMode (dev) runs effects twice: the POST
  // lives in this ref so it is sent once, and every run listens to the same
  // promise.
  const exchangeRef = useRef(null);

  useEffect(() => {
    stripHash();
  }, []);

  useEffect(() => {
    if (!token || loading) return undefined;
    // Already signed in with a password for this very agreement: keep that
    // session (the exchange would replace it with a pay-only one).
    if (!exchangeRef.current && me && !isPayScope(me) && requested && (me.contracts || []).some((c) => c.id === requested)) {
      setPhase('skipped');
      return undefined;
    }
    if (!exchangeRef.current) {
      setPhase('exchanging');
      exchangeRef.current = loginWithPayLink(token);
    }
    let cancelled = false;
    exchangeRef.current
      .then((r) => {
        if (cancelled) return;
        const m = /contract=([^&#]+)/.exec((r && r.next) || '');
        if (m) setLinkedId(decodeURIComponent(m[1]));
        setPhase('ok');
      })
      .catch((err) => {
        if (cancelled) return;
        setExchangeErr(err);
        setPhase('failed');
      });
    return () => {
      cancelled = true;
    };
  }, [token, loading]); // eslint-disable-line react-hooks/exhaustive-deps

  if (loading || phase === 'waiting' || phase === 'exchanging') {
    return <PortalLoadingScreen label={phase === 'exchanging' || phase === 'waiting' ? 'Opening your payment page' : 'Loading your account'} />;
  }
  if (phase === 'failed') {
    return (
      <PublicShell aside={<HeaderSignIn />}>
        <PayLinkProblem error={exchangeErr} contractId={requested} />
      </PublicShell>
    );
  }
  if (!me) return <Navigate to={loginPathFor(location)} replace />;
  const id = requested || linkedId;
  if (isPayScope(me)) {
    return (
      <PublicShell aside={<HeaderSignIn />}>
        <PayPage preferredId={id} />
      </PublicShell>
    );
  }
  return (
    <PortalDataProvider>
      <PortalShell>
        <PayPage preferredId={id} />
      </PortalShell>
    </PortalDataProvider>
  );
}

function HeaderSignIn() {
  const { me } = usePortalAuth();
  const unlock = unlockAction(me);
  const to = me && me.hasPassword === false ? unlock.to : '/portal/login';
  return (
    <Link to={to} className="pt-btn pt-btn-secondary pt-btn-sm">
      <Icon name="user" size={16} />
      <span>{me && me.hasPassword === false ? 'Create a password' : 'Sign in'}</span>
    </Link>
  );
}

// The exchange was refused: expired, replaced or incomplete (sign in, or get
// a new link), or no longer needed because the payment is already set up.
function PayLinkProblem({ error, contractId }) {
  const brand = useBrand();
  const notNeeded = error && error.message === 'link_not_needed';
  usePortalTitle(notNeeded ? 'Payment link no longer needed' : 'Payment link expired');
  const back = contractId ? `/portal/login?next=${encodeURIComponent(`/portal/pay?contract=${contractId}`)}` : '/portal/login';
  if (notNeeded) {
    return (
      <Card className="pt-center-card">
        <span className="pt-auth-badge" aria-hidden="true">
          <Icon name="checkCircle" size={26} />
        </span>
        <h1 className="pt-h1">This payment link is no longer needed</h1>
        {/* The server's message repeats the heading, so the page says what it means. */}
        <p className="pt-lead">The agreement this link was for no longer needs a payment set up. Sign in to see your account and billing.</p>
        <div className="pt-center-actions">
          <Link to="/portal/login" className="pt-btn pt-btn-primary pt-btn-lg">
            Sign in to your account
          </Link>
        </div>
      </Card>
    );
  }
  const serverText = error && [400, 401].includes(Number(error.status)) ? errText(error, '') : '';
  return (
    <Card className="pt-center-card">
      <span className="pt-auth-badge is-warn" aria-hidden="true">
        <Icon name="clock" size={26} />
      </span>
      <h1 className="pt-h1">This payment link has expired</h1>
      <p className="pt-lead">
        {serverText ? `${serverText} ` : ''}
        Payment links work for a limited time. Sign in with your email and password to continue, or ask for a new link.
      </p>
      <div className="pt-center-actions">
        <Link to={back} className="pt-btn pt-btn-primary pt-btn-lg">
          Sign in
        </Link>
        <Link to="/portal/forgot" className="pt-btn pt-btn-secondary pt-btn-lg">
          Get a new link
        </Link>
      </div>
      {brand.phone && (
        <p className="pt-fine">
          Questions? Call {brand.companyName} at <span className="pt-nowrap">{brand.phone}</span>.
        </p>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// The pay page itself
// ---------------------------------------------------------------------------

function PayPage({ preferredId }) {
  const { me, refresh } = usePortalAuth();
  const brand = useBrand();
  const [params] = useSearchParams();
  const contracts = (me && me.contracts) || [];
  const tz = me && me.timezone;
  const checkoutResult = params.get('checkout'); // success | cancel | null
  const sessionId = params.get('session_id') || '';
  const payScope = isPayScope(me);
  const unlock = unlockAction(me);
  const summary = contracts.find((x) => x.id === preferredId) || contracts.find((x) => x.status === 'awaiting_payment') || contracts[0] || null;
  const id = summary ? summary.id : '';
  const [c, setC] = useState(null);
  const [loadErr, setLoadErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  usePortalTitle('Set up payment');

  useEffect(() => {
    if (!id) return undefined;
    let cancelled = false;
    setC(null);
    setLoadErr(null);
    papi
      .get(`/api/portal/contracts/${encodeURIComponent(id)}`)
      .then((r) => !cancelled && setC(r))
      .catch((e) => !cancelled && setLoadErr(e));
    return () => {
      cancelled = true;
    };
  }, [id]);

  const home = payScope ? unlock.to : `/portal?contract=${encodeURIComponent(id)}`;
  const homeLabel = payScope ? unlock.label : 'Go to my account';

  if (!id) {
    return (
      <>
        <PageHeader title="Set up payment" />
        <Card>
          <p>There is no monitoring agreement on this account yet.</p>
        </Card>
      </>
    );
  }

  if (checkoutResult === 'success') {
    return <CheckoutConfirm id={id} sessionId={sessionId} tz={tz} contract={c} packetFollows={c ? welcomePacketFollowsPayment(c, me) : null} home={home} homeLabel={homeLabel} payScope={payScope} onSettled={refresh} />;
  }

  async function startCheckout() {
    setErr('');
    setBusy(true);
    try {
      const r = await papi.post(`/api/portal/contracts/${encodeURIComponent(id)}/checkout`);
      if (r && r.url) {
        // Busy stays on: the browser is leaving for Stripe.
        window.location.assign(r.url);
        return;
      }
      setErr('Payment could not be started. Please try again.');
    } catch (e) {
      setErr(e.message === 'not_configured' ? `Online payment is not available right now. Please call us${brand.phone ? ` at ${brand.phone}` : ''}.` : errText(e));
    }
    setBusy(false);
  }

  const p = c && c.pricing;
  const tax = (p && p.taxLabel) || (c && c.taxLabel) || 'HST';
  const today = dayOrdinalOf(new Date(), tz);
  const lateMonth = Number.parseInt(today, 10) > 28;
  const subtitle = c ? <AgreementLine c={c} /> : '';

  return (
    <>
      <PageHeader title="Set up your monthly payment" subtitle={subtitle} />
      <div className="pt-stack pt-pay">
        {payScope && (
          <Notice
            tone="info"
            title="You opened this page from your payment link"
            quiet
            actions={
              <Link to={unlock.to} className="pt-btn pt-btn-secondary pt-btn-sm">
                {unlock.label}
              </Link>
            }
          >
            <p>This link only opens the payment page. {me && me.hasPassword ? 'Sign in with your password' : 'Create a password'} to see receipts, documents and your card later.</p>
          </Notice>
        )}

        {checkoutResult === 'cancel' && (
          <Notice tone="warn" title="Payment not completed" quiet>
            <p>No charge was made. You can try again whenever you are ready.</p>
          </Notice>
        )}

        {loadErr && (
          <Notice
            tone="danger"
            title="We could not load your agreement"
            actions={
              <button type="button" className="pt-btn pt-btn-secondary" onClick={() => window.location.reload()}>
                <Icon name="refresh" size={18} />
                <span>Try again</span>
              </button>
            }
          >
            <p>{errText(loadErr)}</p>
          </Notice>
        )}
        {!c && !loadErr && <LoadingCard lines={5} label="Loading your payment details" tall />}

        {c && c.status !== 'awaiting_payment' && (
          <Card>
            <div className="pt-success is-neutral">
              <span className="pt-success-icon" aria-hidden="true">
                <Icon name={['active', 'past_due', 'unpaid'].includes(c.status) ? 'checkCircle' : 'info'} size={28} />
              </span>
              <div>
                <h2 className="pt-success-title">{['active', 'past_due', 'unpaid'].includes(c.status) ? 'Your monthly payment is already set up' : 'There is no payment to set up'}</h2>
                <p>{['active', 'past_due', 'unpaid'].includes(c.status) ? 'You can see your payments and update your card in your account.' : 'This agreement has no payment waiting.'}</p>
              </div>
            </div>
            <div className="pt-form-actions">
              <Link to={home} className="pt-btn pt-btn-primary">
                {homeLabel}
              </Link>
            </div>
          </Card>
        )}

        {c && c.status === 'awaiting_payment' && c.needsAttention === 'package_missing' && (
          <Notice tone="warn" title="We are confirming your plan" quiet>
            <p>We need to confirm which plan you chose before payment can be set up. {brand.companyName} will contact you; there is nothing to do yet.</p>
          </Notice>
        )}

        {c && c.status === 'awaiting_payment' && !c.needsAttention && (
          <Card className="pt-pay-card" title={c.packageLabel || (p && p.label) || 'Home monitoring'} icon="shield" subtitle="Monthly monitoring by our 24/7 monitoring centre">
            {p && (
              <>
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
                    <dt>First payment today</dt>
                    <dd>{money(p.totalCents)}</dd>
                  </div>
                </dl>
                <p className="pt-pay-then">
                  <Icon name="calendar" size={18} />
                  <span>
                    Then {money(p.totalCents)} (including {tax}) every month on the {today}
                    {lateMonth ? ', or the last day of shorter months' : ''}. You can update your card or cancel from your account.
                  </span>
                </p>
              </>
            )}

            {c.actions && c.actions.checkout ? (
              <button type="button" className="pt-btn pt-btn-primary pt-btn-lg pt-btn-block" onClick={startCheckout} disabled={busy}>
                {busy ? <Spinner /> : <Icon name="lock" size={18} />}
                <span>{busy ? 'Opening secure payment…' : 'Continue to secure payment'}</span>
              </button>
            ) : (
              <>
                <button type="button" className="pt-btn pt-btn-primary pt-btn-lg pt-btn-block" disabled aria-describedby="pt-pay-why">
                  <Icon name="lock" size={18} />
                  <span>Continue to secure payment</span>
                </button>
                <p className="pt-hint" id="pt-pay-why">
                  Online payment is not available right now. We will contact you{brand.phone && <>, or you can call us at <span className="pt-nowrap">{brand.phone}</span></>}.
                </p>
              </>
            )}
            {err && (
              <p className="pt-inline-error" role="alert">
                <Icon name="alert" size={16} />
                <span>
                  <KeepTogether text={err} />
                </span>
              </p>
            )}
            <p className="pt-secure-note">
              <Icon name="lock" size={16} />
              <span>You enter your card on a secure page run by Stripe, our payment processor. {brand.companyName} never sees your full card number.</span>
            </p>
          </Card>
        )}
      </div>
    </>
  );
}

// After Stripe sends the homeowner back: ask the server (checkout-status,
// which may nudge a reconcile for a genuine session of this contract) until
// the monthly payment is live, for up to 30 seconds.
function CheckoutConfirm({ id, sessionId, tz, contract, packetFollows = true, home, homeLabel, payScope, onSettled }) {
  const brand = useBrand();
  const { me } = usePortalAuth();
  // polling | active | settled_other | timeout | error
  const [phase, setPhase] = useState('polling');
  const [status, setStatus] = useState(null);
  const settledRef = useRef(onSettled);
  settledRef.current = onSettled;
  const headRef = useRef(null);

  useEffect(() => {
    let cancelled = false;
    let timer = null;
    const started = Date.now();
    const qs = sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : '';
    async function tick() {
      let r = null;
      try {
        r = await papi.get(`/api/portal/contracts/${encodeURIComponent(id)}/checkout-status${qs}`);
      } catch (e) {
        // 404 and 401 will not fix themselves; anything else is worth another try.
        if (!cancelled && (e.status === 404 || e.status === 401)) {
          setPhase('error');
          return;
        }
      }
      if (cancelled) return;
      if (r) {
        setStatus(r);
        if (r.active) {
          setPhase('active');
          if (settledRef.current) settledRef.current();
          return;
        }
        if (['past_due', 'unpaid', 'canceled'].includes(r.status)) {
          setPhase('settled_other');
          if (settledRef.current) settledRef.current();
          return;
        }
      }
      if (Date.now() - started >= POLL_FOR_MS) {
        setPhase('timeout');
        return;
      }
      timer = setTimeout(tick, POLL_EVERY_MS);
    }
    tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [id, sessionId]);

  useEffect(() => {
    if (phase !== 'polling' && headRef.current) headRef.current.focus();
  }, [phase]);

  const total = contract && contract.pricing ? money(contract.pricing.totalCents) : '';
  const unlock = unlockAction(me);

  let body;
  if (phase === 'polling') {
    body = (
      <div className="pt-success is-neutral" role="status">
        <span className="pt-success-icon" aria-hidden="true">
          <Spinner size={26} />
        </span>
        <div>
          <h2 className="pt-success-title">Confirming your payment…</h2>
          <p>This usually takes a few seconds. Please keep this page open.</p>
          <div className="pt-progress" aria-hidden="true">
            <span />
          </div>
        </div>
      </div>
    );
  } else if (phase === 'active') {
    const card = status && status.card;
    body = (
      <div className="pt-success" role="status">
        <span className="pt-success-icon" aria-hidden="true">
          <Icon name="checkCircle" size={28} />
        </span>
        <div>
          <h2 className="pt-success-title" tabIndex={-1} ref={headRef}>
            Your monthly payment is set up
          </h2>
          <p>
            Thank you. {card ? `Your ${cardBrand(card.brand)} ending ${card.last4} is on file. ` : ''}
            {status && status.nextChargeAt ? `Your next payment${total ? ` of ${total}` : ''} is on ${dateLong(status.nextChargeAt, tz)}. ` : ''}
          </p>
          <p>{packetFollows === false ? `A receipt is on its way by email. ${brand.companyName} will give you your welcome packet.` : packetFollows ? 'A receipt is on its way by email, and your welcome packet follows.' : 'A receipt is on its way by email.'}</p>
          {payScope && <p>{unlock.to === '/portal/login' ? 'Sign in with your password' : 'Create a password'} to come back for receipts, documents and your card.</p>}
        </div>
      </div>
    );
  } else if (phase === 'settled_other') {
    body = (
      <div className="pt-success is-warn" role="status">
        <span className="pt-success-icon" aria-hidden="true">
          <Icon name="warning" size={28} />
        </span>
        <div>
          <h2 className="pt-success-title" tabIndex={-1} ref={headRef}>
            Your payment needs attention
          </h2>
          <p>Your card was saved, but the first payment did not go through. Please check your account.</p>
        </div>
      </div>
    );
  } else if (phase === 'timeout') {
    body = (
      <div className="pt-success is-neutral" role="status">
        <span className="pt-success-icon" aria-hidden="true">
          <Icon name="clock" size={28} />
        </span>
        <div>
          <h2 className="pt-success-title" tabIndex={-1} ref={headRef}>
            Confirmation is on its way
          </h2>
          <p>Our payment processor has not confirmed it yet. There is no need to pay again: we will email you as soon as it is confirmed, and your account will update.</p>
        </div>
      </div>
    );
  } else {
    body = (
      <div className="pt-success is-danger" role="alert">
        <span className="pt-success-icon" aria-hidden="true">
          <Icon name="alert" size={28} />
        </span>
        <div>
          <h2 className="pt-success-title" tabIndex={-1} ref={headRef}>
            We could not check your payment
          </h2>
          <p>Please sign in again and open your account to see its status. Do not pay a second time.</p>
        </div>
      </div>
    );
  }

  return (
    <>
      <PageHeader title="Set up your monthly payment" />
      <Card>
        {body}
        {phase !== 'polling' && (
          <div className="pt-form-actions">
            <Link to={phase === 'error' ? '/portal/login' : home} className="pt-btn pt-btn-primary">
              {phase === 'error' ? 'Sign in' : homeLabel}
            </Link>
          </div>
        )}
      </Card>
    </>
  );
}
