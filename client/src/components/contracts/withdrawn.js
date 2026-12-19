import { emailProblemText } from './emailProblem.js';

// Withdrawing an agreement out for signature (A3, R4-04): what the clients
// are told depends on how it reached them.
//   signing in our app (envelope.delivery 'app'): DocuSign emails nobody, so
//     the server sends our agreement_withdrawn email;
//   DocuSign email delivery: DocuSign emails its own notice, with the void
//     reason, to each client it already sent the agreement to;
//   in-person signing: nobody is emailed.
// The server's answer to a void or a withdraw says what happened:
// {withdrawn: {delivery, email: null | {ok, reason?}}}.

const NOTICE_REASONS = ['resend_not_configured', 'disabled', 'template_error', 'not_available'];

/**
 * The sentence before it happens.
 * @param {object} c contract
 * @param {string} company the company name
 * @param {{restart?: boolean, emailReady?: boolean}} [o] restart: withdrawn to
 *   start again (DocuSign's reason is "Replaced by a new agreement");
 *   emailReady: false when the page knows email sending is not set up
 *   (GET /api/contracts/:id config.monitoringEmail === false)
 */
export function withdrawNotice(c, company, { restart = false, emailReady = true } = {}) {
  if (c && c.signingMode === 'in_person') return 'Nobody is emailed: the clients were signing in person.';
  const e = (c && c.envelope) || {};
  if (e.delivery === 'app') {
    return emailReady
      ? 'We email the clients that it was withdrawn and that their signing link no longer works.'
      : 'Email sending is not set up yet, so we cannot email the clients about it. Call them to let them know.';
  }
  const reason = restart ? 'Replaced by a new agreement' : `${company || 'We'} withdrew this agreement`;
  return `DocuSign emails each client it already sent it to: “${reason}”.`;
}

/**
 * What happened, from the server's `withdrawn` (one or two sentences, no
 * "nobody can sign it" lead: the caller says what was withdrawn).
 * @returns {{tone: 'ok'|'warn', text: string}}
 */
export function withdrawnText(withdrawn, { canManage = false } = {}) {
  const w = withdrawn || {};
  if (w.delivery === 'in_person') return { tone: 'ok', text: 'Nobody was emailed: the clients were signing in person.' };
  if (w.delivery === 'docusign') return { tone: 'ok', text: 'DocuSign emails each client it already sent it to.' };
  if (w.delivery !== 'app') return { tone: 'ok', text: '' };
  const e = w.email || {};
  if (e.ok) return { tone: 'ok', text: 'The clients were emailed that it was withdrawn.' };
  const reason = e.reason || '';
  const why = NOTICE_REASONS.includes(reason)
    ? emailProblemText(reason, { canManage, what: 'The email telling the clients' })
    : reason === 'no_recipient'
      ? 'Nobody was emailed: no client on this agreement has an email address.'
      : 'The email telling the clients did not go out: the email service did not accept it.';
  return { tone: 'warn', text: `${why} Call the clients to let them know.` };
}
