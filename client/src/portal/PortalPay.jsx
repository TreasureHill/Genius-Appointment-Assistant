import { useEffect, useRef, useState } from 'react';
import { Link, Navigate, useLocation, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { fmtMoney } from '../components/contracts/bits.jsx';
import PortalShell from './PortalShell.jsx';
import { usePortalAuth, useBrand, usePortalTitle, errText, fmtDate, dayOrdinal, readHashToken, stripHash, isPayScope, unlockAction, welcomePacketFollowsPayment } from './portalAuth.jsx';

const POLL_EVERY_MS = 2000;
const POLL_FOR_MS = 30000;

// /portal/pay?contract=<id> — the target of every "set up your payment"
// email, and of the magic pay link /portal/pay?contract=<id>#t=<token>
// (design §4.5). Checkout sessions are created fresh on each click (their
// URLs expire), and the page never takes "?checkout=success" at its word:
// only the server's view of the contract, which the Stripe webhook updates,
// counts.
//
// This page is routed OUTSIDE PortalProtected (PortalApp) so the token can
// be exchanged before any redirect to the login page:
//   #t= present → POST /api/portal/auth/paylink { token } → session cookie →
//   refresh /me → the pay page, with a note suggesting a password for later
//   #t= present but refused (expired, replaced, tampered) → a friendly
//   "this link has expired" card with the login / forgot links
//   no token, no session → the login page, remembering this address
export default function PortalPay() {
  const { me, loading, loginWithPayLink } = usePortalAuth();
  const location = useLocation();
  // Read once, before the effect below strips it from the address bar.
  const [token] = useState(() => readHashToken());
  // exchanging | ok | failed | none
  const [phase, setPhase] = useState(token ? 'exchanging' : 'none');
  const [exchangeErr, setExchangeErr] = useState(null);
  const [linkedId, setLinkedId] = useState('');
  // The one exchange per page load. StrictMode (dev) runs the effect, its
  // cleanup and the effect again: the POST lives in this ref so it is sent
  // once (the audit trail stays honest), and every run of the effect
  // subscribes to the same promise, so the run that survives is the one that
  // sees the answer; the page never waits on a discarded result.
  const exchangeRef = useRef(null);

  useEffect(() => {
    stripHash();
    if (!token) return undefined;
    if (!exchangeRef.current) exchangeRef.current = loginWithPayLink(token);
    let cancelled = false;
    exchangeRef.current
      .then((r) => {
        if (cancelled) return;
        const m = /contract=([^&#]+)/.exec((r && r.next) || '');
        if (m) setLinkedId(decodeURIComponent(m[1]));
        setPhase('ok');
      })
      .catch((e) => {
        if (cancelled) return;
        setExchangeErr(e);
        setPhase('failed');
      });
    return () => {
      cancelled = true;
    };
  }, [token]); // eslint-disable-line react-hooks/exhaustive-deps

  if (loading || phase === 'exchanging') {
    // Branded from the first paint: the emailed link lands here.
    return (
      <PortalShell plain>
        <h1>Set up payment</h1>
        <div className="card portal-banner" role="status">
          <h3>{phase === 'exchanging' ? 'Opening your payment page…' : 'Loading…'}</h3>
          <p className="muted">{phase === 'exchanging' ? 'Checking your payment link. This only takes a moment.' : 'One moment, please.'}</p>
          <div className="portal-progress" aria-hidden="true">
            <span />
          </div>
        </div>
      </PortalShell>
    );
  }
  if (!me) {
    if (phase === 'failed') {
      return (
        <PortalShell>
          <PayLinkExpired error={exchangeErr} returnTo={location.pathname + location.search} />
        </PortalShell>
      );
    }
    return <Navigate to="/portal/login" replace state={{ from: location }} />;
  }
  return (
    <PortalShell>
      <PayPage viaPayLink={phase === 'ok'} preferredId={linkedId} />
    </PortalShell>
  );
}

// 401 / 400 from the token exchange: the link is expired, replaced or
// incomplete. Password login and "Forgot password" (which emails a fresh
// link) are the ways forward.
function PayLinkExpired({ error, returnTo }) {
  const brand = useBrand();
  usePortalTitle('Payment link expired');
  const status = Number(error && error.status);
  const serverText = status === 401 || status === 400 ? errText(error, '') : '';
  return (
    <>
      <h1>Set up payment</h1>
      <div className="card alert alert-warn portal-banner" role="alert">
        <h3>This payment link has expired</h3>
        <p className="muted">
          {serverText ? `${serverText} ` : ''}
          Payment links work for a limited time. Log in with your email and password to continue, or use <em>Forgot password</em> to get a new
          link by email.
        </p>
        <div className="portal-actions">
          <Link to="/portal/login" state={{ from: { pathname: '/portal/pay', search: returnTo.includes('?') ? returnTo.slice(returnTo.indexOf('?')) : '' } }} className="btn-link portal-cta">
            Log in
          </Link>
          <Link to="/portal/forgot" className="btn-link">
            Forgot password / get a new link
          </Link>
        </div>
      </div>
      <p className="muted portal-fine">
        Questions? Contact {brand.companyName}
        {brand.phone ? ` at ${brand.phone}` : ''}.
      </p>
    </>
  );
}

function PayPage({ viaPayLink, preferredId }) {
  const { me, refresh } = usePortalAuth();
  const brand = useBrand();
  const [params] = useSearchParams();
  const contracts = (me && me.contracts) || [];
  const tz = me && me.timezone;
  const requested = params.get('contract') || preferredId;
  const checkoutResult = params.get('checkout'); // success | cancel | null
  const sessionId = params.get('session_id') || '';
  // A magic-link session (GET /me scope 'pay'): the password note shows on
  // every visit, not only right after the exchange.
  const payScope = isPayScope(me);
  const summary =
    contracts.find((x) => x.id === requested) ||
    contracts.find((x) => x.id === preferredId) ||
    contracts.find((x) => x.status === 'awaiting_payment') ||
    contracts[0] ||
    null;
  const id = summary ? summary.id : '';

  const [c, setC] = useState(null);
  const [loadErr, setLoadErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  usePortalTitle('Set up payment');

  useEffect(() => {
    if (!id) return undefined;
    let cancelled = false;
    setC(null);
    setLoadErr('');
    api
      .get(`/api/portal/contracts/${id}`)
      .then((r) => !cancelled && setC(r))
      .catch((ex) => !cancelled && setLoadErr(errText(ex)));
    return () => {
      cancelled = true;
    };
  }, [id]);

  if (!id) {
    return (
      <>
        <h1>Set up payment</h1>
        <div className="card">
          <p className="muted" style={{ margin: 0 }}>
            There's no monitoring agreement on this account yet. <Link to="/portal">Back to my account</Link>
          </p>
        </div>
      </>
    );
  }

  if (checkoutResult === 'success') {
    // packetFollows stays null until the contract payload is in, so the
    // confirmation never promises an emailed packet that the setting turned off.
    return <CheckoutConfirm id={id} sessionId={sessionId} tz={tz} contract={c} packetFollows={c ? welcomePacketFollowsPayment(c, me) : null} payScope={payScope} unlock={unlockAction(me)} onSettled={refresh} />;
  }

  async function startCheckout() {
    setErr('');
    setBusy(true);
    try {
      const r = await api.post(`/api/portal/contracts/${id}/checkout`);
      if (r && r.url) {
        // Leave busy on: the browser is navigating to Stripe.
        window.location.assign(r.url);
        return;
      }
      setErr('Payment could not be started. Please try again.');
    } catch (ex) {
      setErr(errText(ex));
    }
    setBusy(false);
  }

  const pricing = c && c.pricing;
  const taxLabel = (c && c.taxLabel) || 'HST';

  return (
    <>
      <div className="portal-head">
        <h1>Set up payment</h1>
        <Link to={`/portal?contract=${id}`} className="portal-back">
          Back to my account
        </Link>
      </div>

      {(viaPayLink || payScope) && (
        <div className="portal-note" role="note">
          <div>
            <strong>You're in through your payment link.</strong>
            <div className="muted portal-fine" style={{ margin: 0 }}>
              {unlockAction(me).verb} to come back later for receipts, your documents and your card details.
            </div>
          </div>
          <Link to={unlockAction(me).to} className="btn-link">
            {unlockAction(me).label}
          </Link>
        </div>
      )}

      {checkoutResult === 'cancel' && (
        <div className="card alert alert-warn portal-banner">
          <h3>Payment not completed</h3>
          <p className="muted">No charge was made. You can try again whenever you're ready.</p>
        </div>
      )}

      {loadErr && <div className="card alert alert-err">{loadErr}</div>}
      {!c && !loadErr && <div className="muted portal-loading">Loading…</div>}

      {c && c.status !== 'awaiting_payment' && (
        <div className="card">
          {['active', 'past_due', 'unpaid'].includes(c.status) ? (
            <p style={{ margin: 0 }}>
              Your monthly payment is already set up. <Link to={`/portal?contract=${id}`}>View your account</Link> to see payments or update your
              card.
            </p>
          ) : (
            <p className="muted" style={{ margin: 0 }}>
              There's no payment to set up for this agreement right now. <Link to={`/portal?contract=${id}`}>Back to my account</Link>
            </p>
          )}
        </div>
      )}

      {c && c.status === 'awaiting_payment' && c.needsAttention === 'package_missing' && (
        <div className="card alert alert-warn portal-banner">
          <h3>We're confirming your package</h3>
          <p className="muted">
            We need to confirm which monitoring package you chose before payment can be set up. {brand.companyName} will contact you shortly.
          </p>
        </div>
      )}

      {c && c.status === 'awaiting_payment' && !c.needsAttention && (
        <section className="card portal-pay">
          <div className="portal-pay-pkg">{c.packageLabel || 'Alarm monitoring'}</div>
          <div className="muted portal-pay-prop">
            {[c.property.address, c.property.lotNumber ? `Lot ${c.property.lotNumber}` : '', c.accountNumber ? `Account ${c.accountNumber}` : '']
              .filter(Boolean)
              .join(' · ')}
          </div>

          {pricing && (
            <>
              <dl className="portal-pay-lines">
                <div>
                  <dt>Monitoring</dt>
                  <dd>{fmtMoney(pricing.unitCents)}</dd>
                </div>
                <div>
                  <dt>
                    {taxLabel} ({(pricing.taxBps || 1300) / 100}%)
                  </dt>
                  <dd>{fmtMoney(pricing.taxCents)}</dd>
                </div>
                <div className="portal-pay-total">
                  <dt>First payment today</dt>
                  <dd>{fmtMoney(pricing.totalCents)}</dd>
                </div>
              </dl>
              <p className="portal-pay-then">
                Then {fmtMoney(pricing.totalCents)} (including {taxLabel}) on the {dayOrdinal(new Date(), tz)} of each month. You can update your
                card at any time from your account.
              </p>
            </>
          )}

          {c.actions.checkout ? (
            <button className="portal-wide portal-pay-btn" onClick={startCheckout} disabled={busy}>
              {busy ? 'Opening secure payment…' : 'Continue to secure payment'}
            </button>
          ) : (
            <p className="muted">Online payment setup isn't available right now. Please check back later.</p>
          )}
          {err && (
            <div className="error" role="alert">
              {err}
            </div>
          )}
          <p className="muted portal-fine">
            You'll enter your card on a secure page run by Stripe, our payment processor. {brand.companyName} never sees your full card number.
          </p>
        </section>
      )}
    </>
  );
}

// After Stripe redirects back: ask the server (checkout-status, which may
// nudge a reconcile for a genuine session of this contract) until it says
// the subscription is live, for up to 30 seconds. `packetFollows` says
// whether the welcome packet is emailed on activation (the owner can switch
// that off in Monitoring settings; then the company hands it over instead),
// `payScope` that this is a magic-link session, which still needs a password
// for receipts, documents and card settings.
function CheckoutConfirm({ id, sessionId, tz, contract, packetFollows = true, payScope = false, unlock = null, onSettled }) {
  const brand = useBrand();
  // polling | active | settled_other | timeout | error
  const [phase, setPhase] = useState('polling');
  const [status, setStatus] = useState(null);
  const settledRef = useRef(onSettled);
  settledRef.current = onSettled;

  useEffect(() => {
    let cancelled = false;
    let timer = null;
    const started = Date.now();
    const qs = sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : '';

    async function tick() {
      let r = null;
      try {
        r = await api.get(`/api/portal/contracts/${id}/checkout-status${qs}`);
      } catch (ex) {
        // 404 / 401 won't fix themselves; anything else is worth another try.
        if (!cancelled && (ex.status === 404 || ex.status === 401)) {
          setPhase('error');
          return;
        }
      }
      if (cancelled) return;
      if (r) {
        setStatus(r);
        if (r.active) {
          setPhase('active');
          settledRef.current && settledRef.current();
          return;
        }
        if (['past_due', 'unpaid', 'canceled'].includes(r.status)) {
          setPhase('settled_other');
          settledRef.current && settledRef.current();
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

  const home = `/portal?contract=${id}`;
  const total = contract && contract.pricing ? fmtMoney(contract.pricing.totalCents) : '';

  return (
    <>
      <h1>Set up payment</h1>
      {phase === 'polling' && (
        <div className="card portal-banner" role="status">
          <h3>Confirming your payment…</h3>
          <p className="muted">This usually takes a few seconds. Please keep this page open.</p>
          <div className="portal-progress" aria-hidden="true">
            <span />
          </div>
        </div>
      )}
      {phase === 'active' && (
        <div className="card alert alert-ok portal-banner" role="status">
          <h3>Payment set up</h3>
          <p className="muted">
            Thank you. Your monitoring is active
            {status && status.card ? ` and your card ending ${status.card.last4} is on file` : ''}.
            {status && status.nextChargeAt ? ` Your next payment${total ? ` of ${total}` : ''} is on ${fmtDate(status.nextChargeAt, tz)}.` : ''}
            {packetFollows === null ? ' A receipt is on its way by email.' : packetFollows ? ' A receipt is on its way by email, and your welcome packet follows.' : ` A receipt is on its way by email. ${brand.companyName} will provide your welcome packet.`}
          </p>
          {payScope && <p className="muted">{(unlock || unlockAction(null)).verb} to come back for receipts, your documents and your card settings.</p>}
          <div className="portal-actions">
            <Link to={home} className="btn-link portal-cta">
              Go to my account
            </Link>
            {payScope && (
              <Link to={(unlock || unlockAction(null)).to} className="btn-link">
                {(unlock || unlockAction(null)).label}
              </Link>
            )}
          </div>
        </div>
      )}
      {phase === 'settled_other' && (
        <div className="card alert alert-warn portal-banner" role="status">
          <h3>Your payment needs attention</h3>
          <p className="muted">Your card was saved, but the first payment didn't go through. Please check your account.</p>
          <Link to={home} className="btn-link portal-cta">
            Go to my account
          </Link>
        </div>
      )}
      {phase === 'timeout' && (
        <div className="card alert portal-banner" role="status">
          <h3>Confirmation is on its way</h3>
          <p className="muted">
            We haven't received confirmation from our payment processor yet. There's no need to pay again: we'll email you as soon as it's
            confirmed, and your account will update.
          </p>
          <Link to={home} className="btn-link portal-cta">
            Go to my account
          </Link>
        </div>
      )}
      {phase === 'error' && (
        <div className="card alert alert-err portal-banner" role="alert">
          <h3>We couldn't check your payment</h3>
          <p className="muted">Please log in again and open your account to see its status. Don't pay a second time.</p>
          <Link to="/portal" className="btn-link portal-cta">
            Go to my account
          </Link>
        </div>
      )}
    </>
  );
}
