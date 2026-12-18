import { Link } from 'react-router-dom';
import { GuardedLink } from '../../Access.jsx';
import { dayText, plural, sentence, whenText } from '../fmt.js';
import { Banner } from './parts.jsx';
import { openCancelRequest, signingState } from './nextAction.js';
import { startDateDue } from '../lateStart.js';

// What needs attention on this agreement, above the tabs (§10): the signing
// email that bounced, the countersignature, a customer's cancel request,
// open portal requests, the signed copy that never reached the client, a
// setup the monitoring centre does not have yet, an agreement that cannot be
// sent until the new one is published, a signed agreement with no plan, a
// cancellation email that did not go out, a monitoring start date still
// missing from day 21 after signing, and a replaced agreement. Each banner has a title in words (never colour
// alone) and at most two actions; an action that is already the page's
// primary action is not repeated here.
//
// Props: d, tz, requests ({requests, open} | null), primaryKey, busy,
// onAction(key, arg).

const TEN_DAYS = 10 * 24 * 60 * 60 * 1000;

function excerpt(text, max = 140) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export default function ContractBanners({ d, tz, requests, primaryKey, busy, onAction, company }) {
  const c = d.contract;
  const a = d.actions || {};
  const e = c.envelope || {};
  const g = d.globals || {};
  const docs = c.documents || {};
  const setup = (c.alarm && c.alarm.setup) || {};
  const out = [];
  const btn = (key, label, { secondary = true, arg, disabled = false } = {}) => (
    <button key={key} type="button" className={`${secondary ? 'secondary ' : ''}small`} onClick={() => onAction(key, arg)} disabled={Boolean(busy) || disabled}>
      {busy === key ? 'Working…' : label}
    </button>
  );

  // Signing email not delivered (app delivery bounce / DocuSign autoreply).
  if (c.status === 'sent' && e.signEmailProblem && e.signEmailProblem.at) {
    out.push(
      <Banner
        key="sign-email"
        tone="err"
        icon="mail"
        title="The signing email was not delivered"
        actions={a.resend && primaryKey !== 'resend' ? btn('resend', 'Resend signing email', { secondary: false }) : null}
      >
        {sentence(e.signEmailProblem.message) || 'The email with the signing link could not be delivered.'} Check the address with the client. If it was wrong,
        withdraw this agreement and start again with the right one.
      </Banner>
    );
  }

  // Countersignature (remote direct agreement, the company signs last).
  if (c.status === 'sent' && a.countersign) {
    const s = signingState(c);
    const who = (c.companySigner && c.companySigner.name) || 'the company representative';
    out.push(
      <Banner key="countersign" tone="info" icon="pen" title={`${who} needs to countersign`}>
        {s.signers.length > 1 ? 'Every client has signed.' : 'The client has signed.'} The agreement is complete once {who} signs for {company || 'the company'}.
        DocuSign opens in this window and comes back here afterwards.
      </Banner>
    );
  }

  // A customer asked to cancel from the portal.
  const req = openCancelRequest(c);
  if (req) {
    const effective = req.effective === 'today' ? 'today' : req.effectiveAt ? `on ${dayText(req.effectiveAt, tz)}` : 'at the end of the paid period';
    out.push(
      <Banner
        key="cancel-request"
        tone="warn"
        icon="stop"
        title="The client asked to cancel"
        actions={a.cancel && primaryKey !== 'finish_cancel' ? btn('finish_cancel', 'Finish cancellation', { secondary: false }) : null}
      >
        {req.by ? `${req.by} asked` : 'Asked'} on {whenText(req.requestedAt, tz)} for the service to end {effective}.{' '}
        {req.effective === 'today'
          ? 'The subscription already stopped. Finish here to choose the refund and send the one confirmation email.'
          : 'Stripe already has the end date, so nothing more is charged. Finish here to confirm and send the confirmation email.'}
      </Banner>
    );
  }

  // The cancellation email did not go out (A1): the server's flag, so the
  // page never guesses (no email held by a cancel still to finish).
  if (a.cancel_email) {
    const noEmail = d.config && d.config.monitoringEmail === false;
    out.push(
      <Banner key="cancel-email" tone="warn" icon="mail" title="The cancellation email did not go out" actions={btn('cancel_email', 'Send the cancellation email again')}>
        {noEmail
          ? 'The client has no written confirmation of the cancellation. Email sending is not set up yet: tell the client yourself, then send the email once it is set up.'
          : 'The client has no written confirmation of the cancellation yet. Send the email again.'}
      </Banner>
    );
  }

  // No monitoring start date from day 21 after signing (A5, §3.3): without
  // it the client's right to cancel for a late start cannot be ruled out.
  const startDue = a.monitoring_live ? startDateDue(c) : null;
  if (startDue) {
    out.push(
      <Banner
        key="start-date"
        tone={startDue.late ? 'err' : 'warn'}
        icon="pulse"
        title="No monitoring start date recorded"
        actions={primaryKey !== 'monitoring_live' ? btn('monitoring_live', 'Mark monitoring live…', { secondary: false }) : null}
      >
        Signed on {dayText(c.signedAt, tz)}. If monitoring {startDue.late ? 'did not start' : 'does not start'} by {dayText(startDue.by, tz)}, the client may cancel
        with a full refund. Record the day it started: without it, that right cannot be ruled out.
      </Banner>
    );
  }

  // Open portal requests (contact changes, messages).
  const openCount = Number((c.portal && c.portal.openRequests) || 0);
  if (openCount > 0) {
    const list = (requests && requests.requests) || [];
    const latest = list.find((r) => !r.handledAt) || null;
    out.push(
      <Banner
        key="requests"
        tone="warn"
        icon="message"
        title={`${plural(openCount, 'open request')} from the client portal`}
        actions={
          <>
            {latest && btn('mark_handled', 'Mark handled', { arg: latest.id })}
            {btn('open_requests', openCount > 1 ? 'See all requests' : 'Open setup')}
          </>
        }
      >
        {latest ? (
          <>
            <strong>{latest.label}</strong>
            {latest.message ? `: “${excerpt(latest.message)}”` : ''} <span className="muted">· {[latest.from, whenText(latest.at, tz)].filter(Boolean).join(', ')}</span>
          </>
        ) : requests ? (
          'Open the setup to read and handle them.'
        ) : (
          'Loading the requests…'
        )}
      </Banner>
    );
  }

  // The signed copy never reached the client (§7.5): red after 10 days.
  const noCopy = docs.copyAlertAt && !(docs.copies && docs.copies.length) && !docs.copyReceivedAt;
  if (noCopy && c.status !== 'draft' && c.status !== 'sent') {
    const late = c.signedAt && Date.now() - new Date(c.signedAt).getTime() > TEN_DAYS;
    out.push(
      <Banner
        key="copy"
        tone={late ? 'err' : 'warn'}
        icon="file"
        title={late ? 'The client still has no copy of the signed agreement' : 'The signed copy was not delivered'}
        actions={
          <>
            {a.resend_invite && btn('resend_invite', 'Resend welcome email')}
            {a.copy_received && btn('copy_given', 'Copy given…')}
          </>
        }
      >
        No email with the signed agreement has gone through since it was signed{c.signedAt ? ` on ${dayText(c.signedAt, tz)}` : ''}. Send it again, or record
        that a copy was handed to the client.
      </Banner>
    );
  }

  // The monitoring centre does not have the latest contacts and codes.
  if (setup.pendingSync && !setup.purgedAt) {
    out.push(
      <Banner
        key="sync"
        tone="warn"
        icon="sync"
        title="Setup changed since it was copied to the monitoring centre"
        actions={
          <>
            {btn('mark_synced', 'Mark synced')}
            {btn('open_setup', 'Open setup')}
          </>
        }
      >
        Copy the current contacts and codes to the monitoring centre, then mark the setup synced.
      </Banner>
    );
  }

  // Custom clients sign the new agreement: it has to be published first.
  if ((c.clientType === 'custom' || (d.client && d.client.type === 'custom')) && c.status === 'draft' && g.agreementPublished === false) {
    out.push(
      <Banner
        key="publish"
        tone="warn"
        icon="file"
        title="Publish the new agreement before sending"
        actions={
          <GuardedLink module="monitoring" level="manager" to="/contracts/settings?tab=agreement" className="btn-link">
            Agreement & legal
          </GuardedLink>
        }
      >
        Agreements for custom clients use the new agreement. A manager publishes it in Settings, under Agreement & legal.
      </Banner>
    );
  }

  // Signed without a plan choice: payment waits until staff set it.
  if (c.needsAttention === 'package_missing') {
    out.push(
      <Banner
        key="package"
        tone="err"
        icon="list"
        title="Signed without a plan"
        actions={a.set_package && primaryKey !== 'set_package' ? btn('set_package', 'Set the plan', { secondary: false }) : null}
      >
        DocuSign returned no plan choice, so payment is on hold. Confirm the plan with the client, then set it. The welcome email goes out right after.
      </Banner>
    );
  }

  // A replaced agreement points at its successor.
  if (c.isCurrent === false) {
    const next = (d.history || []).find((h) => String(h._id) === String(c.replacedBy)) || (d.history || []).find((h) => h.isCurrent);
    out.push(
      <Banner
        key="replaced"
        tone="info"
        icon="restart"
        title={next ? `Replaced by ${next.number}` : 'Replaced by a newer agreement'}
        actions={
          next ? (
            <Link to={`/contracts/${next._id}`} className="btn-link">
              Open {next.number}
            </Link>
          ) : null
        }
      >
        This agreement is kept for the record. Changes and new documents go on the current one.
      </Banner>
    );
  }

  if (!out.length) return null;
  return (
    <div className="cd-banners" aria-label="Needs attention">
      {out}
    </div>
  );
}
