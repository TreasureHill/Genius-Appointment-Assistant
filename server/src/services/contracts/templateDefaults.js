// Default document + email templates for the alarm monitoring product, and
// the brand defaults they are rendered with. Pure data: no DB, no network,
// safe to require from tests, models and the client-facing routes.
//
// Owner: S2a (templates / PDF renderer / emails track). Tests:
// contractTemplates.test.js.
//
// Every key here is a DocumentTemplate row after seedDocumentTemplates()
// (templates.js inserts the missing ones at boot); "Reset to default" copies
// this text back. Bodies use Handlebars placeholders from the §4.2 context
// ({{homeowner.name}}, {{brand.phone}} …):
//   - PDF bodies (kind 'pdf') are plain-text markup (documentPdf.parseMarkup):
//     "# Heading", "- bullet", "1. step", "> callout", "Term :: text", "---"
//     and [[block]] tags that position generated content (account grid,
//     codes, tables …). " :: " inside bullets / steps / callouts splits a bold
//     title from the description.
//   - Email bodies (kind 'email') are HTML with the same inline-style
//     conventions as the builders in emails.js (mail clients drop <style>);
//     {{{button url "Label"}}} draws the branded button. The brand layout
//     (header line, contact line, regards, footer) is added around the body
//     by emails.brandLayout, so templates hold only the message itself.
//
// Invariants (tested): no default contains a real person's name, address or
// account number — those come from the context only; no default contains a
// literal monthly price or package name — they come from {{pricing.*}},
// {{package.*}} and the {{packages}} list (Settings → Packages & pricing), so
// a price change never leaves a stale number in a signed agreement.

// Brand defaults = Setting.alarm.brand schema defaults (models/Setting.js).
// Kept here as well so rendering never depends on a database read: a blank
// or missing Setting.alarm.brand field falls back to these.
const BRAND_DEFAULTS = Object.freeze({
  companyName: 'Apex Surveillance',
  legalName: 'Apex Surveillance',
  tagline: 'Professional alarm monitoring',
  monitoringCentreName: 'Apex Monitoring',
  phone: '1-844-420-APEX (2739)',
  phoneDigits: '18444202739',
  email: 'Info@apexsurveillance.com',
  website: 'apexsurveillance.com',
  address: '',
  emergencyNumber: '911',
  primaryColor: '#F5A800',
  darkColor: '#0B0B0B',
  emailFromName: '',
  logoAsset: '',
  portalTitle: 'Homeowner portal',
});

// '#abc' / '#AABBCC' → '#AABBCC'; anything else → fallback. pdfkit throws on
// malformed colour strings, so every brand colour goes through here.
function normalizeColor(value, fallback) {
  const s = String(value == null ? '' : value).trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) return s.toUpperCase();
  if (/^#[0-9a-f]{3}$/i.test(s)) return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`.toUpperCase();
  return fallback;
}

function hexToRgb(hex) {
  const h = normalizeColor(hex, '#000000').slice(1);
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function rgbToHex([r, g, b]) {
  const c = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`.toUpperCase();
}

// mix(a, b, t): t of the way from colour a to colour b.
// mix(primary, '#FFFFFF', 0.85) = the pale tint (15% brand colour over white).
function mix(a, b, t) {
  const x = hexToRgb(a);
  const y = hexToRgb(b);
  return rgbToHex(x.map((v, i) => v * (1 - t) + y[i] * t));
}

// Black or white, whichever reads better on the colour (WCAG luminance).
function textOn(hex) {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return lum > 0.4 ? '#111111' : '#FFFFFF';
}

/**
 * Brand for rendering (pure): Setting.alarm.brand merged over the defaults.
 * Blank strings count as missing (so clearing a field in Settings restores
 * the default rather than printing nothing); colours are validated.
 * @param {object} [setting] Setting doc / lean / plain object (or nothing)
 */
function resolveBrand(setting) {
  const b = (setting && setting.alarm && setting.alarm.brand) || {};
  const out = {};
  for (const k of Object.keys(BRAND_DEFAULTS)) {
    const v = b[k];
    out[k] = v == null || String(v).trim() === '' ? BRAND_DEFAULTS[k] : String(v).trim();
  }
  out.primaryColor = normalizeColor(out.primaryColor, BRAND_DEFAULTS.primaryColor);
  out.darkColor = normalizeColor(out.darkColor, BRAND_DEFAULTS.darkColor);
  return out;
}

// ---------------------------------------------------------------------------
// Email building blocks (inline styles only, same values as emails.js)
// ---------------------------------------------------------------------------

const P = 'margin:0 0 14px;';
const MUTED = 'color:#555555;font-size:12px;';
const LINK = 'color:#0000EE;text-decoration:underline;';
const TD = 'padding:4px 16px 4px 0;vertical-align:top;';
const TD_NUM = 'padding:4px 0;text-align:right;vertical-align:top;white-space:nowrap;';
const TABLE = 'border-collapse:collapse;margin:0 0 14px;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#000000;';

const p = (inner) => `<p style="${P}">${inner}</p>`;
const pm = (inner) => `<p style="${P}${MUTED}">${inner}</p>`;
const a = (href, label) => `<a href="${href}" target="_blank" style="${LINK}">${label}</a>`;
const GREETING = `<p style="${P}">{{#if recipient.name}}Dear {{recipient.name}},{{else}}Hello,{{/if}}</p>`;
const row = (label, value, bold = false) =>
  `  <tr><td style="${TD}${bold ? 'font-weight:bold;' : ''}">${label}</td><td style="${TD_NUM}${bold ? 'font-weight:bold;' : ''}">${value}</td></tr>`;

// Monthly amount breakdown (package, tax, total) — hidden when the contract
// has no price yet.
const AMOUNTS = [
  '{{#if pricing.total}}',
  `<table role="presentation" cellpadding="0" cellspacing="0" style="${TABLE}">`,
  row('{{package.label}}, monthly', '{{pricing.unit}}'),
  row('{{pricing.taxLabel}} ({{pricing.taxRate}})', '{{pricing.tax}}'),
  row('Total per month', '{{pricing.total}}', true),
  '</table>',
  '{{/if}}',
].join('\n');

const ONE_TIME_LINK_NOTE = pm(
  'This link is personal to you and can be used once. It expires in 7 days; after that, use "Forgot password" on the log-in page to get a new one.'
);

// ---------------------------------------------------------------------------
// The defaults
// ---------------------------------------------------------------------------

const DEFAULTS = Object.freeze({
  // ---- PDF: agreement text ------------------------------------------------
  // Drawn by agreementPdf.js: "# " = title, "## " = section heading,
  // paragraphs = section text ("> " = small muted note), "1. " = billing
  // terms. [[property]] [[purchasers]] [[packages]] [[signatures]] mark where
  // the fixed parts (property box, purchasers, package lines with the
  // DocuSign anchors, signature blocks) are printed — they cannot move.
  agreement: {
    kind: 'pdf',
    name: 'Agreement text',
    description:
      'Title, equipment wording and the numbered billing terms of the monitoring agreement. The property box, package choices (DocuSign anchors) and signature blocks are fixed.',
    title: '',
    subtitle: '',
    headerNote: '',
    cover: false,
    body: [
      '# {{brand.legalName}} — Alarm Monitoring Agreement',
      '',
      '[[property]]',
      '[[purchasers]]',
      '',
      '## Alarm system',
      // The equipment sentence is word for word from the Treasure Hill Sales
      // Contract Addendum; the package names and prices are the configured
      // ones (agreementPdf.packageChoiceText prints the same for the built-in
      // fallback). The $980 one-time price is the addendum's own figure, not
      // monitoring pricing: edit this template if the addendum changes.
      'Alarm System - Includes 1 keypad (standard or smart touchscreen), alarm control panel, 3 door contacts, and 2 interior motion sensors. System includes professional rough-in, installation, and training. Choose between {{#each packages}}{{label}}{{#if desc}} ({{desc}}){{/if}}{{#unless @last}} or {{/unless}}{{/each}}. Monitoring is billed monthly under this agreement at {{pricing.packagesLine}}, plus {{pricing.taxLabel}}.',
      '',
      '> The one-time alarm system price ($980.00) is included in your Agreement of Purchase and Sale addendum and is not billed under this agreement. This agreement covers the monthly monitoring only.',
      '',
      '[[packages]]',
      '',
      '## Billing terms',
      '1. Monitoring is month-to-month. Your first monthly charge is made when you set up payment after signing, then on the same day each month.',
      '2. Prices are shown before {{pricing.taxRate}} {{pricing.taxLabel}}, which is added to each charge.',
      '3. Your card is kept on file with our payment processor (Stripe). Failed payments are retried automatically.',
      '4. We email a reminder before each charge and a receipt after it, unless you turn these off.',
      '5. Monitoring may be cancelled by written notice to {{brand.legalName}}.',
      '',
      '[[signatures]]',
    ].join('\n'),
  },

  // ---- PDF: customer code sheet (1 page) ----------------------------------
  code_sheet: {
    kind: 'pdf',
    name: 'Customer code sheet',
    description:
      'One confidential page with the account details, the passcode and duress phrase, every panel PIN and the emergency call list. Handed to the homeowner at installation.',
    title: 'Customer code sheet',
    subtitle: 'Confidential. Keep this page private.',
    headerNote: 'Code sheet for {{homeowner.name}}',
    cover: false,
    body: [
      '# Account',
      '[[account]]',
      '',
      '# Code words for the monitoring centre',
      '[[codewords]]',
      '',
      '# Panel user codes',
      '[[usercodes]]',
      '',
      '# Emergency call list',
      '[[calllist]]',
      '',
      '[[emergencybar]]',
    ].join('\n'),
  },

  // ---- PDF: welcome packet (4 pages) --------------------------------------
  welcome_packet: {
    kind: 'pdf',
    name: 'Welcome packet',
    description:
      'The homeowner guide: cover letter with the account summary, your system, everyday use, what happens when an alarm goes off, avoiding false alarms, taking care of the system and who to call.',
    title: 'Welcome to {{brand.companyName}}',
    subtitle: 'Prepared for {{homeowner.name}}',
    headerNote: 'Welcome packet for {{homeowner.name}}',
    cover: true,
    body: [
      '[[cover]]',
      'Dear {{homeowner.name}},',
      '',
      'Thank you for choosing {{brand.companyName}}. Your security system is installed, connected and monitored 24 hours a day by {{brand.monitoringCentreName}}.',
      '',
      'This packet shows you how to use your system, what happens when an alarm goes off, and who to call.',
      '',
      'Your codes are on a separate code sheet. Keep it somewhere private and share your codes only with people you trust.',
      '',
      '[[kv]]',
      '',
      '[[signoff]]',
      '---',
      '# Your system',
      '[[system]]',
      '',
      '# Everyday use',
      'Arm Stay :: Use it when someone is home. Doors and windows are armed, and indoor motion sensors stay off so you can move around.',
      'Arm Away :: Use it when everyone has left. Every sensor is armed, including motion sensors. Leave before the exit countdown ends.',
      'Disarm :: Enter your PIN on the panel, a secondary keypad or in the {{system.appName}}. When you come in through an entry door, the panel counts down so you have time to disarm.',
      'Chime :: While the system is disarmed, the panel can chime or announce when a door or window opens.',
      'Emergency button :: Tap the emergency button on the panel screen for police, fire or auxiliary help. It goes to the monitoring centre right away.',
      '{{system.appName}} :: Download the {{system.appName}} and log in with the username and password from your welcome email. Arm and disarm from anywhere, check activity and get alerts.',
      '---',
      '# When an alarm goes off',
      '1. The siren sounds :: If it was a mistake, disarm right away with your PIN.',
      '2. The alarm is sent :: After a short delay, the panel sends the alarm to the monitoring centre. If you disarm during that delay, the alarm is cancelled before it is sent.',
      '3. The monitoring centre calls :: An operator calls you, then the people on your call list, to check whether the alarm is real.',
      '4. Give your passcode :: If it is a false alarm, give your passcode and the operator cancels it.',
      '5. Help is sent :: If no one answers or the passcode is wrong, the operator sends police. Fire and carbon monoxide alarms may go straight to the fire department.',
      '',
      '> If someone forces you to disarm :: Disarm with your duress PIN instead of your own PIN, or give your duress phrase when the monitoring centre calls. The system will look normal, and the operator will quietly send police.',
      '',
      '# Avoid false alarms',
      '- Close every door and window before you arm.',
      '- Give everyone who uses the system their own PIN, and show them how the entry countdown works.',
      '- Use Arm Stay when anyone is home, so motion sensors stay off.',
      '- If you set off the alarm by mistake, disarm right away and answer when the monitoring centre calls.',
      '- Tell {{brand.companyName}} before renovations, or if you get a new pet.',
      '---',
      '# Taking care of your system',
      'Test it monthly :: Call {{brand.companyName}} and we will put your system on test. Arm it, open a door and let the alarm sound for about a minute, then disarm. Call back to confirm the alarm was received and to take the system off test.',
      'Power or internet outage :: Your panel has a backup battery and a cellular connection, so it keeps protecting your home and can still send alarms.',
      'Trouble or low battery :: If the panel shows a trouble or low battery message, call {{brand.companyName}} and we will help you sort it out.',
      'New router or Wi-Fi password :: Call {{brand.companyName}} so we can reconnect your panel and keypads to Wi-Fi.',
      'Changes to your account :: Moving, a new phone number, or someone new who needs a code? Call {{brand.companyName}} and we will update your account and call list.',
      '',
      '# Who to call',
      '[[whotocall]]',
      '',
      '**Your monitoring account number is {{account.number}}. Have it ready when you call.**',
    ].join('\n'),
  },

  // ---- Emails ---------------------------------------------------------------
  email_welcome: {
    kind: 'email',
    name: 'Welcome (agreement signed)',
    description:
      'Sent to each homeowner when the agreement is signed, with the signed PDF attached. Shows the pay button first when a payment link is included, then the create-password / log-in link.',
    subject: 'Your {{brand.companyName}} alarm monitoring agreement is signed — set up your account',
    body: [
      GREETING,
      p(
        'Thank you for signing your {{brand.companyName}} alarm monitoring agreement{{#if property.address}} for {{property.address}}{{/if}}. A copy of the signed agreement is attached to this email for your records.'
      ),
      '<p style="margin:0 0 6px;"><strong>Your package: {{package.label}}</strong></p>',
      AMOUNTS,
      '{{#if links.payNow}}',
      p(
        'Set up your monthly payment now. It takes a minute and no password is needed. Your first payment of <strong>{{pricing.total}}</strong> (including {{pricing.taxLabel}}) is charged when you complete it, then automatically on the same day each month.'
      ),
      '{{{button links.payNow "Set up your monthly payment"}}}',
      '{{#if flags.hasPassword}}',
      p('You can also log in to your homeowner account at any time to see your agreement, payments and receipts.'),
      '{{{button links.action "Log in to your account"}}}',
      '{{else}}',
      p('Then create a password for your homeowner account, where you can see your agreement, payments and receipts.'),
      '{{{button links.action "Create your password"}}}',
      ONE_TIME_LINK_NOTE,
      '{{/if}}',
      '{{else}}',
      '{{#if flags.hasPassword}}',
      p(
        'You already have a homeowner account. Log in with your email and password to see your agreement{{#if flags.awaitingPayment}} and set up your monthly payment{{/if}}.'
      ),
      '{{#if flags.awaitingPayment}}{{{button links.action "Log in and set up payment"}}}{{else}}{{{button links.action "Log in to your account"}}}{{/if}}',
      '{{else}}',
      p('Next, create a password for your homeowner account. You will use it to see your agreement, payments and receipts.'),
      '{{{button links.action "Create your password"}}}',
      ONE_TIME_LINK_NOTE,
      '{{/if}}',
      '{{#if flags.awaitingPayment}}{{#if pricing.total}}',
      p(
        'Once your password is set you will be taken to our secure payment page. Your first payment of <strong>{{pricing.total}}</strong> (including {{pricing.taxLabel}}) is charged when you complete it, and then automatically on the same day each month.'
      ),
      '{{/if}}{{/if}}',
      '{{/if}}',
    ].join('\n'),
  },

  email_pay_link: {
    kind: 'email',
    name: 'Payment link',
    description: 'The one-click "set up your payment" email (magic link, no password needed). Sent on signing and whenever staff resend the link.',
    subject: 'Set up your {{brand.companyName}} monitoring payment',
    body: [
      GREETING,
      p(
        'Your {{brand.companyName}} alarm monitoring agreement{{#if property.address}} for {{property.address}}{{/if}} is signed. The last step is to set up your monthly payment. No password is needed: the button below opens our secure payment page.'
      ),
      AMOUNTS,
      '{{{button links.payNow "Set up your monthly payment"}}}',
      '<p style="margin:0 0 6px;"><strong>What happens next</strong></p>',
      '<ul style="margin:0 0 14px;padding-left:24px;">',
      '  <li>Your first payment of {{pricing.total}} (including {{pricing.taxLabel}}) is charged when you complete the page, then automatically on the same day each month.</li>',
      '  <li>Monitoring by {{brand.monitoringCentreName}} is activated and you receive a receipt by email.</li>',
      '  <li>Your welcome packet follows by email, and your codes are on the code sheet handed over at installation.</li>',
      '</ul>',
      pm('This link is personal to you{{#if settings.payLinkTtlDays}} and expires in {{settings.payLinkTtlDays}} days{{/if}}. If it has expired, reply to this email and we will send a new one.'),
    ].join('\n'),
  },

  email_welcome_packet: {
    kind: 'email',
    name: 'Welcome packet',
    description: 'Sent when monitoring is activated (first payment received), with the welcome packet PDF attached.',
    subject: 'Your {{brand.companyName}} welcome packet',
    body: [
      GREETING,
      p(
        'Welcome to {{brand.companyName}}. Your welcome packet is attached to this email: it explains how to use your system, what happens when an alarm goes off, how to avoid false alarms and who to call.'
      ),
      '{{#if account.number}}',
      p('Your monitoring account number is <strong>{{account.number}}</strong>. Have it ready when you call us.'),
      '{{/if}}',
      p('Your codes are on your customer code sheet, which we hand over separately. Keep it somewhere private and share your codes only with people you trust.'),
      p(`Questions about your system? Call ${'{{brand.phone}}'} or email ${a('mailto:{{brand.email}}', '{{brand.email}}')}. We are happy to help.`),
    ].join('\n'),
  },

  email_payment_nudge: {
    kind: 'email',
    name: 'Payment setup reminder',
    description: 'Reminder sent while a signed agreement is still waiting for the monthly payment to be set up.',
    subject: 'One last step: set up your {{brand.companyName}} monitoring payment',
    body: [
      GREETING,
      p("Your {{brand.companyName}} alarm monitoring agreement is signed, but your monthly payment hasn't been set up yet, so monitoring has not started."),
      AMOUNTS,
      p('It only takes a minute. Your first payment is charged when you finish, then monthly on the same day.'),
      '{{#if links.payNow}}{{{button links.payNow "Set up your payment"}}}{{else}}{{{button links.pay "Set up your payment"}}}{{/if}}',
      pm('Haven\'t created your password yet? Use "Forgot password" on the log-in page and we\'ll email you a new link.'),
    ].join('\n'),
  },

  email_upcoming_payment: {
    kind: 'email',
    name: 'Upcoming payment reminder',
    description: 'Sent a few days before each monthly charge (Settings → reminder days before).',
    subject: 'Upcoming {{brand.companyName}} monitoring payment{{#if billing.nextChargeDate}} on {{billing.nextChargeDate}}{{/if}}: {{pricing.total}}',
    body: [
      GREETING,
      p(
        "This is a reminder that we'll charge <strong>{{pricing.total}}</strong> ({{package.label}} {{pricing.unit}} + {{pricing.taxLabel}} {{pricing.tax}}) to {{#if billing.cardLast4}}your card ending in {{billing.cardLast4}}{{else}}your card on file{{/if}}{{#if billing.nextChargeDate}} on <strong>{{billing.nextChargeDate}}</strong>{{/if}}."
      ),
      `<table role="presentation" cellpadding="0" cellspacing="0" style="${TABLE}">`,
      row('{{package.label}}', '{{pricing.unit}}'),
      row('{{pricing.taxLabel}} ({{pricing.taxRate}})', '{{pricing.tax}}'),
      row('Total per month', '{{pricing.total}}', true),
      '{{#if billing.nextChargeDate}}' + row('Charge date', '{{billing.nextChargeDate}}') + '{{/if}}',
      '{{#if billing.cardLast4}}' + row('Card', 'ending in {{billing.cardLast4}}') + '{{/if}}',
      '</table>',
      p(`Nothing to do if your card is up to date. To change it, ${a('{{links.portal}}', 'log in to your account')} and choose Manage card.`),
      pm(`You can turn these reminders off in your ${a('{{links.portal}}', 'account preferences')}.`),
    ].join('\n'),
  },

  email_receipt: {
    kind: 'email',
    name: 'Receipt',
    description: 'Receipt for every paid monthly invoice.',
    subject: 'Receipt for your {{brand.companyName}} monitoring payment{{#if payment.number}} ({{payment.number}}){{/if}}',
    body: [
      GREETING,
      p('Thank you. We received your payment of <strong>{{payment.amountPaid}}</strong> for {{brand.companyName}} alarm monitoring.'),
      `<table role="presentation" cellpadding="0" cellspacing="0" style="${TABLE}">`,
      '{{#if payment.number}}' + row('Invoice number', '{{payment.number}}') + '{{/if}}',
      '{{#if payment.paidOn}}' + row('Paid on', '{{payment.paidOn}}') + '{{/if}}',
      '{{#if payment.periodStart}}' + row('Service period', '{{payment.periodStart}} to {{payment.periodEnd}}') + '{{/if}}',
      row('{{package.label}}', '{{payment.subtotal}}'),
      row('{{pricing.taxLabel}} ({{pricing.taxRate}})', '{{payment.tax}}'),
      row('Total', '{{payment.total}}', true),
      '{{#if flags.partialPayment}}' + row('Amount paid', '{{payment.amountPaid}}') + '{{/if}}',
      '{{#if billing.cardLast4}}' + row('Card', 'ending in {{billing.cardLast4}}') + '{{/if}}',
      '</table>',
      '{{#if payment.invoiceUrl}}',
      p(`${a('{{payment.invoiceUrl}}', 'View invoice')}{{#if payment.pdfUrl}} &nbsp;|&nbsp; ${a('{{payment.pdfUrl}}', 'Download PDF')}{{/if}}`),
      '{{/if}}',
      '{{#if pricing.taxNumber}}',
      pm('{{pricing.taxLabel}} registration number: {{pricing.taxNumber}}'),
      '{{/if}}',
      pm(`All your receipts are also in your ${a('{{links.portal}}', 'homeowner account')}.`),
    ].join('\n'),
  },

  email_payment_failed: {
    kind: 'email',
    name: 'Payment failed',
    description: 'Sent when a monthly charge fails, and again on the failed-payment reminder cadence while it stays unpaid.',
    subject: 'Action needed: your {{brand.companyName}} monitoring payment did not go through',
    body: [
      GREETING,
      p(
        "We couldn't process your {{brand.companyName}} alarm monitoring payment of <strong>{{payment.amountDue}}</strong>{{#if payment.number}} (invoice {{payment.number}}){{/if}}."
      ),
      '{{#if payment.failureReason}}',
      p('Reason given by the card issuer: {{payment.failureReason}}'),
      '{{/if}}',
      '{{#if payment.nextAttempt}}',
      p("We'll try again automatically on <strong>{{payment.nextAttempt}}</strong>. Updating your card before then avoids any interruption."),
      '{{else}}',
      p('Please update your card so we can collect the payment and keep your monitoring active.'),
      '{{/if}}',
      '{{{button links.portal "Update your card"}}}',
      '{{#if payment.invoiceUrl}}',
      p(`You can also ${a('{{payment.invoiceUrl}}', 'pay this invoice online')}.`),
      '{{/if}}',
    ].join('\n'),
  },

  email_card_expiring: {
    kind: 'email',
    name: 'Card expiring',
    description: 'Sent when the card on file expires before the next monthly charge.',
    subject: 'Your card on file expires before your next {{brand.companyName}} monitoring payment',
    body: [
      GREETING,
      p(
        'The {{#if billing.cardLast4}}card ending in {{billing.cardLast4}}{{else}}card on file{{/if}} for your {{brand.companyName}} alarm monitoring expires {{billing.cardExpiry}}{{#if billing.nextChargeDate}}, before your next payment on <strong>{{billing.nextChargeDate}}</strong>{{/if}}.'
      ),
      p("Please add your new card so your monitoring isn't interrupted."),
      '{{{button links.portal "Update your card"}}}',
    ].join('\n'),
  },

  email_password_reset: {
    kind: 'email',
    name: 'Password reset',
    description: 'Forgot-password email (1-hour link), also used to re-send a 7-day set-password link to an account that never had one.',
    subject: 'Reset your {{brand.companyName}} homeowner account password',
    body: [
      GREETING,
      p('We received a request to reset the password for your {{brand.companyName}} homeowner account.'),
      '{{{button links.action "Choose a new password"}}}',
      pm(
        "This link can be used once and expires in {{#if flags.isInvite}}7 days{{else}}1 hour{{/if}}. If you didn't ask for this, you can ignore this email; your password won't change."
      ),
    ].join('\n'),
  },

  email_canceled: {
    kind: 'email',
    name: 'Cancellation',
    description: 'Sent when monitoring is cancelled (now, or at the end of the billing period). The internal reason is never included.',
    subject: 'Your {{brand.companyName}} alarm monitoring has been cancelled',
    body: [
      GREETING,
      '{{#if flags.atPeriodEnd}}',
      p(
        'As requested, your {{brand.companyName}} alarm monitoring will end{{#if billing.endsAt}} on <strong>{{billing.endsAt}}</strong>{{else}} at the end of the current billing period{{/if}}. You will not be charged again.'
      ),
      '{{else}}',
      p('Your {{brand.companyName}} alarm monitoring has been cancelled{{#if billing.endsAt}} as of <strong>{{billing.endsAt}}</strong>{{/if}}. You will not be charged again.'),
      '{{/if}}',
      p(`Your signed agreement and past receipts stay available in your ${a('{{links.portal}}', 'homeowner account')}.`),
      p("If this is a mistake, or you'd like to restart monitoring, just reply to this email."),
    ].join('\n'),
  },

  email_admin_alert: {
    kind: 'email',
    name: 'Internal alert',
    description: 'Staff-only alert (declined envelope, missing package, failed payment, catalog mismatch …). Sent to the contracts inbox.',
    subject: '[{{brand.companyName}} monitoring] {{alert.title}}',
    body: [
      `<p style="${P}"><strong>{{alert.title}}</strong></p>`,
      '{{#if contract.number}}',
      p('Agreement {{contract.number}}{{#if property.address}}, {{property.address}}{{/if}}{{#if homeowner.name}}, {{homeowner.name}}{{/if}}'),
      '{{/if}}',
      '{{#if alert.lines}}',
      '<ul style="margin:0 0 14px;padding-left:24px;">{{#each alert.lines}}<li>{{this}}</li>{{/each}}</ul>',
      '{{/if}}',
      '{{#if links.contractAdmin}}',
      p(a('{{links.contractAdmin}}', 'Open the contract')),
      '{{/if}}',
      `<p style="margin:18px 0 0;${MUTED}">Automatic alert ({{alert.kind}}) from the Genius appointment assistant.</p>`,
    ].join('\n'),
  },
});

const TEMPLATE_KEYS = Object.freeze(Object.keys(DEFAULTS));
const PDF_TEMPLATE_KEYS = Object.freeze(TEMPLATE_KEYS.filter((k) => DEFAULTS[k].kind === 'pdf'));
const EMAIL_TEMPLATE_KEYS = Object.freeze(TEMPLATE_KEYS.filter((k) => DEFAULTS[k].kind === 'email'));

function isTemplateKey(key) {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(DEFAULTS, key);
}

// 'email_welcome' → 'welcome' (the emails.js kind); null for PDF keys.
function emailKindOf(key) {
  return isTemplateKey(key) && DEFAULTS[key].kind === 'email' ? key.replace(/^email_/, '') : null;
}

// The editable fields of a template (what PUT accepts, what history keeps).
const EDITABLE_FIELDS = Object.freeze(['subject', 'title', 'subtitle', 'headerNote', 'cover', 'body']);

// A full template object for a key, straight from the defaults (pure).
function defaultTemplate(key) {
  if (!isTemplateKey(key)) return null;
  const d = DEFAULTS[key];
  return {
    key,
    kind: d.kind,
    name: d.name,
    description: d.description || '',
    subject: d.subject || '',
    title: d.title || '',
    subtitle: d.subtitle || '',
    headerNote: d.headerNote || '',
    cover: Boolean(d.cover),
    body: d.body || '',
    enabled: true,
    version: 1,
    updatedAt: null,
    updatedBy: '',
    isDefault: true,
    stored: false,
    history: [],
  };
}

module.exports = {
  BRAND_DEFAULTS,
  DEFAULTS,
  TEMPLATE_KEYS,
  PDF_TEMPLATE_KEYS,
  EMAIL_TEMPLATE_KEYS,
  EDITABLE_FIELDS,
  normalizeColor,
  hexToRgb,
  rgbToHex,
  mix,
  textOn,
  resolveBrand,
  isTemplateKey,
  emailKindOf,
  defaultTemplate,
};
