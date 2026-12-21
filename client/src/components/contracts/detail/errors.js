import { errText } from '../fmt.js';

// Which connection a "not configured" answer is about, and where in Alarm
// Monitoring settings an administrator sets it up (MonitoringSettings tabs).
const SERVICES = [
  [/stripe/i, 'Stripe', 'Stripe and DocuSign'],
  [/docusign/i, 'DocuSign', 'Stripe and DocuSign'],
  [/resend|smtp|e-?mail/i, 'Email sending', 'Email (Resend)'],
];

// Error text for the staff contract screens. A "not configured" answer names
// the service in plain words: the server's own text points at server files
// that staff cannot act on. Everything else is errText's sentence.
export function staffErr(e) {
  const d = (e && e.data) || {};
  const code = d.error || (e && e.message) || '';
  if (code === 'not_configured') {
    const m = String(d.message || '');
    const hit = SERVICES.find(([re]) => re.test(m));
    if (hit) return `${hit[1]} is not set up yet, so this cannot be done now. An administrator can set it up in Alarm Monitoring settings, under ${hit[2]}.`;
    return 'A connected service is not set up yet, so this cannot be done now. An administrator can check the connections in Alarm Monitoring settings.';
  }
  return errText(e);
}
