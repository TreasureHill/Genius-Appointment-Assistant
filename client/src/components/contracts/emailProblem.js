// Why an email from the staff contract screens did not go out, in one plain
// sentence (R4-05). The server answers a stable reason code with every send
// that failed (services/mailer emailFailureReason) and never names .env
// variables; this turns the code into words staff can act on.
//
//   resend_not_configured  email sending (Resend) is not set up
//   no_recipient           nobody on the agreement has an email address
//   disabled               this email is switched off in Settings
//   in_progress            another send of it is running right now
//   already_sent           it went out before
//   template_error         its email template cannot be used
//   not_available          this server cannot send that email yet
//   provider_error         the email service refused it or did not answer
//
// canManage: the user may open Alarm Monitoring settings (managers), so the
// sentence says where to look; everyone else is told whom to ask. Email
// sending itself is set up on the server (the steps are in the Email
// (Resend) card), so even a manager is only pointed at the steps.
// what: the email, as the start of a sentence ("The pay link email").

const WHERE = {
  email: 'Alarm Monitoring settings, under Email (Resend)',
  templates: 'Alarm Monitoring settings, under Emails and documents',
};

const FIX = {
  email: (canManage) => (canManage ? `See how to set it up in ${WHERE.email}.` : 'Ask an Alarm Monitoring manager to have it set up.'),
  templates: (canManage) => (canManage ? `Check it in ${WHERE.templates}.` : 'Ask an Alarm Monitoring manager to check it.'),
};

/**
 * @param {string} reason the server's reason code ('' or missing: unknown)
 * @param {{canManage?: boolean, what?: string}} [o]
 * @returns {string} one or two short sentences
 */
export function emailProblemText(reason, { canManage = false, what = 'The email' } = {}) {
  switch (reason) {
    case 'resend_not_configured':
      return `${what} did not go out: email sending is not set up yet. ${FIX.email(canManage)}`;
    case 'no_recipient':
      return `${what} did not go out: no client on this agreement has an email address. Add one, then send it again.`;
    case 'disabled':
      return `${what} did not go out: this email is switched off in Alarm Monitoring settings.`;
    case 'in_progress':
      return `${what} is being sent right now. Reload the page in a minute.`;
    case 'already_sent':
      return `${what} was already sent.`;
    case 'template_error':
      return `${what} did not go out: its email template has a problem. ${FIX.templates(canManage)}`;
    case 'not_available':
      return `${what} cannot be sent from this server yet.`;
    default:
      return `${what} did not go out: the email service did not accept it. Try again in a few minutes.`;
  }
}

/** True when the reason means no email can go out at all until Settings change. */
export function emailNotSetUp(reason) {
  return reason === 'resend_not_configured';
}

/**
 * The same "not set up" fact where no particular email is named (a template
 * test send): "Email sending is not set up yet." and where to look.
 * @param {{canManage?: boolean}} [o]
 */
export function emailNotSetUpText({ canManage = false } = {}) {
  return `Email sending is not set up yet. ${FIX.email(canManage)}`;
}
