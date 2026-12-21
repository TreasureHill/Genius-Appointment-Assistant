const assert = require('assert');
const { t, group, done } = require('./contractHarness')(__filename);
const env = require('../../config/env');
const emails = require('../contracts/emails');

// Contract email builders (pure) and sendContractEmail with its I/O stubbed
// through emails._deps — no mail provider, no database. Alarm Monitoring email
// goes through Resend only: the skip reason is resend_not_configured and the
// real seams are checked against the mailer with fake transports. v2: the brand layout (Apex
// Surveillance defaults), the pay_link / welcome_packet kinds, the pay button
// in the welcome email and the template-first rendering seam (_deps.renderEmail).

const TZ = 'America/Toronto';
const setting = {
  owner: { name: 'Genius', email: 'owner@example.com', phone: '416-555-0100' },
  alarm: { paymentRemindersEnabled: true, autoSendInvoices: true, sendFailedPaymentEmails: true, contractsCcEmail: 'contracts@example.com' },
};
const contract = {
  _id: '64b000000000000000000001',
  lot: '64b0000000000000000000aa',
  project: '64b0000000000000000000bb',
  number: 'GA-2026-00042',
  status: 'awaiting_payment',
  package: 'smart',
  pricing: { unitCents: 3299, taxBps: 1300, taxCents: 429, totalCents: 3728, currency: 'cad' },
  property: { projectName: 'Example Heights', lotNumber: '0006', address: '12 Main St, Anytown', model: 'The Maple' },
  purchasers: [
    { role: 'buyer', name: 'Jane Doe', email: 'jane@example.com' },
    { role: 'coBuyer', name: 'John Doe', email: 'john@example.com' },
    { role: 'thirdBuyer', name: 'No Mail', email: '' },
  ],
  billing: { status: 'active', currentPeriodEnd: new Date('2026-12-03T14:05:00Z'), pmLast4: '4242', pmExpMonth: 11, pmExpYear: 2026 },
  reminders: { enabled: true },
  invoiceEmails: { enabled: true },
};
const ctx = (data, over = {}) => ({ contract: { ...contract, ...over }, setting, tz: TZ, data });
const textOf = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
// The real seams, captured before any stub replaces them.
const defaultEmailConfigured = emails._deps.emailConfigured;
const defaultSendEmail = emails._deps.sendEmail;
const defaultGetSetting = emails._deps.getSetting;

group('links');
t('setPasswordUrl puts the token in the fragment, never the query', () => {
  const u = emails.setPasswordUrl('tok_ABC-123', 'invite');
  assert.strictEqual(u, `${env.appUrl}/portal/set-password#t=tok_ABC-123`);
  assert.ok(!u.includes('?'));
  assert.strictEqual(emails.setPasswordUrl('x', 'reset'), `${env.appUrl}/portal/reset#t=x`);
});
t('payUrl / portalUrl use APP_URL', () => {
  assert.strictEqual(emails.payUrl('abc'), `${env.appUrl}/portal/pay?contract=abc`);
  assert.strictEqual(emails.portalUrl('/'), `${env.appUrl}/portal/`);
});
t('redactTokens strips one-time tokens from stored copies', () => {
  const html = '<a href="https://x/portal/set-password#t=SECRETtoken_1">go</a> https://x/portal/reset#t=abc';
  const out = emails.redactTokens(html);
  assert.ok(!out.includes('SECRETtoken_1'));
  assert.ok(!out.includes('#t=abc'));
  assert.ok(out.includes('#t=redacted'));
});

group('builders');
t('every kind has a builder that returns subject + html', () => {
  for (const k of emails.EMAIL_KINDS) {
    const r = emails.BUILDERS[k](ctx({ actionUrl: 'https://x/a', title: 'T', lines: [] }));
    assert.ok(r.subject && typeof r.subject === 'string', k);
    assert.ok(r.html.startsWith('<div'), k);
  }
});
t('welcome: package, HST breakdown, create-password button with fragment link', () => {
  const link = emails.setPasswordUrl('RAWTOKEN', 'invite');
  const r = emails.welcomeSignedEmail(ctx({ actionUrl: link, hasPassword: false, recipientName: 'Jane Doe' }));
  const txt = textOf(r.html);
  assert.match(r.subject, /signed/);
  assert.ok(txt.includes('Dear Jane Doe,'));
  assert.ok(txt.includes('Smart Monitoring'));
  assert.ok(txt.includes('$32.99') && txt.includes('$4.29') && txt.includes('$37.28'));
  assert.ok(txt.includes('Create your password'));
  assert.ok(r.html.includes('/portal/set-password#t=RAWTOKEN'));
  assert.ok(txt.includes('7 days'));
  assert.ok(txt.includes('attached'));
  assert.ok(txt.includes('Apex Surveillance 1-844-420-APEX (2739) · Info@apexsurveillance.com · apexsurveillance.com'), 'brand footer');
  assert.ok(txt.includes('You are receiving this email about your alarm monitoring agreement with Apex Surveillance. Agreement GA-2026-00042'), 'locked footer line');
  assert.ok(txt.includes('Regards, Apex Surveillance'));
  assert.ok(!txt.includes('Genius'), 'no Genius wording in a homeowner email');
});
t('welcome with a pay link: pay button first, password link second', () => {
  const r = emails.welcomeSignedEmail(ctx({ actionUrl: 'https://x/portal/set-password#t=RAW', hasPassword: false, payLinkUrl: 'https://x/portal/pay?contract=1#t=MAGIC' }));
  const html = r.html;
  const pay = html.indexOf('Set up your monthly payment');
  const pw = html.indexOf('Create your password');
  assert.ok(pay > -1 && pw > -1 && pay < pw, 'pay button before the password button');
  assert.ok(html.includes('https://x/portal/pay?contract=1#t=MAGIC'));
  assert.ok(textOf(html).includes('no password is needed'));
  const loggedIn = emails.welcomeSignedEmail(ctx({ actionUrl: 'https://x/portal/', hasPassword: true, payLinkUrl: 'https://x/pay#t=M' }));
  assert.ok(textOf(loggedIn.html).includes('Log in to your account'));
  assert.ok(!textOf(loggedIn.html).includes('Create your password'));
});
t('pay_link: magic link button, what happens next, TTL from settings', () => {
  const s = { ...setting, alarm: { ...setting.alarm, payLinkTtlDays: 14 } };
  const r = emails.payLinkEmail({ contract, setting: s, tz: TZ, data: { payLinkUrl: 'https://x/portal/pay?contract=1#t=MAGIC', recipientName: 'Jane Doe' } });
  const txt = textOf(r.html);
  assert.match(r.subject, /Set up your Apex Surveillance monitoring payment/);
  assert.ok(r.html.includes('https://x/portal/pay?contract=1#t=MAGIC'));
  assert.ok(txt.includes('Dear Jane Doe,'));
  assert.ok(txt.includes('$37.28') && txt.includes('What happens next') && txt.includes('expires in 14 days'));
  assert.ok(txt.includes('Apex Monitoring'));
  // without a magic link it still works (portal pay page)
  const fallback = emails.payLinkEmail(ctx({}));
  assert.ok(fallback.html.includes(`/portal/pay?contract=${contract._id}`));
});
t('welcome_packet: attachment wording, account number, brand support line', () => {
  const c = { ...contract, alarm: { accountNumber: 'AK00042' } };
  const r = emails.welcomePacketEmail({ contract: c, setting, tz: TZ, data: {} });
  const txt = textOf(r.html);
  assert.match(r.subject, /welcome packet/);
  assert.ok(txt.includes('welcome packet is attached'));
  assert.ok(txt.includes('AK00042'));
  assert.ok(txt.includes('1-844-420-APEX (2739)') && txt.includes('Info@apexsurveillance.com'));
  assert.ok(!textOf(emails.welcomePacketEmail(ctx({})).html).includes('account number is'));
});
t('brandLayout (§6.1): preheader, header name, contact line, regards, footer with legal name, address and the locked line; minimal for alerts', () => {
  const brand = emails.resolveBrand({
    alarm: { brand: { companyName: 'Acme Alarms', legalName: 'Acme Alarms Inc.', address: '1 Example Road, Anytown, ON A1A 1A1', phone: '555-0100', email: 'hi@acme.test', website: 'acme.test', primaryColor: 'nope' } },
  });
  assert.strictEqual(brand.primaryColor, '#F5A800', 'bad colour falls back');
  assert.strictEqual(brand.monitoringCentreName, 'Apex Monitoring', 'blank fields keep the defaults');
  const html = emails.brandLayout('<p>body</p>', { brand, contract });
  assert.ok(/^<div[^>]*><div style="display:none;[^"]*">body<\/div>/.test(html), 'hidden preheader from the body');
  assert.ok(html.includes('width="600"'), '600 px table layout');
  const txt = textOf(html);
  assert.ok(txt.startsWith(' body Acme Alarms body'), txt);
  assert.ok(txt.includes('contact us at 555-0100 or hi@acme.test'));
  assert.ok(txt.includes('Regards, Acme Alarms'));
  assert.ok(
    txt.includes('Acme Alarms Inc. 1 Example Road, Anytown, ON A1A 1A1 555-0100 · hi@acme.test · acme.test You are receiving this email about your alarm monitoring agreement with Acme Alarms Inc. Agreement GA-2026-00042'),
    txt
  );
  assert.ok(!txt.includes('Inc..'), 'no double period after a legal name ending in one');
  const text = emails.textLayout('<p>body</p>', { brand, contract });
  assert.ok(text.includes('--\nAcme Alarms Inc.\n1 Example Road, Anytown, ON A1A 1A1\n555-0100 · hi@acme.test · acme.test\nYou are receiving this email about your alarm monitoring agreement with Acme Alarms Inc.\nAgreement GA-2026-00042'), text);
  const min = textOf(emails.brandLayout('<p>alert</p>', { brand, minimal: true }));
  assert.ok(!min.includes('Regards') && min.includes('Internal alert from the Acme Alarms alarm monitoring system.'));
  assert.ok(!min.includes('You are receiving this email'), 'staff alerts are not about the reader\'s agreement');
  // a header logo only from an https URL; otherwise the company name
  const withLogo = emails.brandLayout('<p>x</p>', { brand, logo: { url: 'https://portal.example.com/api/brand/logo', width: 160, height: 40 } });
  assert.ok(withLogo.includes('<img src="https://portal.example.com/api/brand/logo"') && withLogo.includes('alt="Acme Alarms"'));
  assert.ok(!emails.brandLayout('<p>x</p>', { brand, logo: { url: 'http://portal.example.com/logo.png', width: 1, height: 1 } }).includes('<img'));
  // buttons use the brand colour with a readable text colour
  assert.ok(emails.buttonHtml('https://x', 'Go', brand).includes('background:#F5A800;color:#111111;'));
  assert.ok(emails.buttonHtml('https://x', 'Go', { ...brand, primaryColor: '#1F4E79' }).includes('color:#FFFFFF;'));
});
t('layout details: phone numbers never break at a hyphen; fact labels never wrap; a long fact value reads left-aligned', () => {
  const brand = emails.resolveBrand({ alarm: { brand: { companyName: 'Acme Alarms', phone: '1-844-555-0100', email: 'hi@acme.test' } } });
  const html = emails.brandLayout('<p>body</p>', { brand, contract });
  const phoneLinks = [...html.matchAll(/<a href="tel:[^"]*"[^>]*style="([^"]*)"/g)].map((m) => m[1]);
  assert.strictEqual(phoneLinks.length, 2, 'the contact line and the footer');
  assert.ok(phoneLinks.every((s) => s.includes('white-space:nowrap;')));
  // without a usable tel: link the number is still kept whole
  assert.ok(emails.brandLayout('<p>x</p>', { brand: { ...brand, phoneHref: 'javascript:alert(1)', phoneDigits: '' }, contract }).includes('<span style="white-space:nowrap;">1-844-555-0100</span>'));
  const short = emails.factHtml('Monitoring ends', 'January 13, 2027', { bold: true });
  assert.ok(short.includes('white-space:nowrap;">Monitoring ends</td>'));
  assert.ok(short.includes('align="right"') && short.includes('text-align:right;'));
  const long = emails.factHtml('Refund', 'The month you already paid for is not refunded; you are not charged again');
  assert.ok(long.includes('align="left"') && long.includes('text-align:left;'));
  assert.strictEqual(emails.factHtml('Refund', 'x'.repeat(60), { text: true }), `Refund: ${'x'.repeat(60)}<br>`, 'the text part is unchanged');
  // the default emails keep the number on one line in running text too
  const { DEFAULTS } = require('../contracts/templateDefaults');
  for (const key of ['email_sign_reminder', 'email_request_received', 'email_cancel_requested', 'email_security_notice']) {
    assert.ok(DEFAULTS[key].body.includes('<span style="white-space:nowrap;">{{brand.phone}}</span>'), key);
  }
});
t('tax label and rate follow the contract snapshot, then Settings', () => {
  assert.deepStrictEqual(emails.taxInfo(contract, setting), { label: 'HST', rate: '13%' });
  assert.deepStrictEqual(emails.taxInfo({ pricing: { taxBps: 1350 } }, { alarm: { taxLabel: 'GST' } }), { label: 'GST', rate: '13.5%' });
  assert.deepStrictEqual(emails.taxInfo({}, { alarm: { taxBps: 500, taxLabel: 'GST' } }), { label: 'GST', rate: '5%' });
});
t('kind bookkeeping: pay_link is a personal-link kind with its own event type', () => {
  assert.ok(emails.EMAIL_KINDS.includes('pay_link') && emails.EMAIL_KINDS.includes('welcome_packet'));
  assert.ok(emails.PERSONAL_LINK_KINDS.has('pay_link'));
  assert.strictEqual(emails.EVENT_TYPE_FOR_KIND.pay_link, 'paylink_sent');
  assert.strictEqual(emails.EVENT_TYPE_FOR_KIND.welcome_packet, 'welcome_packet_sent');
  assert.ok(emails.KIND_LABEL.pay_link && emails.KIND_LABEL.welcome_packet);
  assert.strictEqual(emails.resolveRecipients({ contract, kind: 'pay_link', to: 'john@example.com', setting }).bcc, '');
});
t('welcome log-in variant has no password wording', () => {
  const r = emails.welcomeSignedEmail(ctx({ actionUrl: 'https://x/portal/', hasPassword: true }));
  const txt = textOf(r.html);
  assert.ok(txt.includes('Log in and set up payment'));
  assert.ok(!txt.includes('Create your password'));
  // defaults to the purchasers the email goes to (No Mail has no address), a shared surname once
  assert.ok(txt.includes('Dear Jane and John Doe,'), txt);
});
t('nudge links to the portal pay page, never Checkout', () => {
  const r = emails.paymentSetupNudgeEmail(ctx({}));
  assert.ok(r.html.includes(`/portal/pay?contract=${contract._id}`));
  assert.ok(!/checkout\.stripe\.com/.test(r.html));
  assert.ok(textOf(r.html).includes('$37.28'));
});
t('upcoming payment: amount with HST breakdown, card last4, local date', () => {
  const r = emails.upcomingPaymentEmail(ctx({}));
  const txt = textOf(r.html);
  assert.ok(txt.includes("we'll charge $37.28 (Smart Monitoring $32.99 + HST $4.29) to your card ending in 4242 on December 3, 2026"), txt);
  assert.ok(txt.includes('HST (13%)'));
  assert.match(r.subject, /December 3, 2026.*\$37\.28/);
});
t('upcoming payment uses the schedule timezone for the date', () => {
  // 03:30 UTC on Dec 3 is still Dec 2 in Toronto.
  const r = emails.upcomingPaymentEmail(ctx({ chargeDate: new Date('2026-12-03T03:30:00Z'), last4: '1111' }));
  assert.ok(textOf(r.html).includes('on December 2, 2026'));
  assert.ok(textOf(r.html).includes('ending in 1111'));
});
t('receipt: number, period, subtotal, HST, total, links, HST registration #', () => {
  const payment = {
    number: 'ABCD-0001',
    periodStart: new Date('2026-11-03T15:00:00Z'),
    periodEnd: new Date('2026-12-03T15:00:00Z'),
    paidAt: new Date('2026-11-03T15:01:00Z'),
    subtotalCents: 3299,
    taxCents: 429,
    totalCents: 3728,
    amountPaidCents: 3728,
    hostedInvoiceUrl: 'https://invoice.stripe.com/i/abc',
    invoicePdfUrl: 'https://pay.stripe.com/invoice/abc/pdf',
  };
  const r = emails.invoiceReceiptEmail(ctx({ payment, hstRegistrationNumber: '123456789 RT0001' }));
  const txt = textOf(r.html);
  assert.ok(r.subject.includes('ABCD-0001'));
  for (const s of ['ABCD-0001', 'November 3, 2026 to December 3, 2026', '$32.99', '$4.29', '$37.28', 'HST registration number: 123456789 RT0001', 'View invoice', 'Download PDF']) {
    assert.ok(txt.includes(s), s);
  }
  assert.ok(r.html.includes('https://invoice.stripe.com/i/abc'));
  assert.ok(r.html.includes('https://pay.stripe.com/invoice/abc/pdf'));
});
t('payment failed: amount, reason, next retry, update-card link', () => {
  const r = emails.paymentFailedEmail(
    ctx({ payment: { amountDueCents: 3728, amountRemainingCents: 3728, number: 'N-2' }, failureMessage: 'Your card was declined.', nextAttemptAt: new Date('2026-12-06T15:00:00Z') })
  );
  const txt = textOf(r.html);
  assert.ok(txt.includes('$37.28') && txt.includes('N-2'));
  assert.ok(txt.includes('Your card was declined.'));
  assert.ok(txt.includes('December 6, 2026'));
  assert.ok(txt.includes('Update your card'));
});
t('card expiring names the expiry and the next charge', () => {
  const txt = textOf(emails.cardExpiringEmail(ctx({ expMonth: 11, expYear: 2026, chargeDate: contract.billing.currentPeriodEnd })).html);
  assert.ok(txt.includes('card ending in 4242'));
  assert.ok(txt.includes('11/2026'));
  assert.ok(txt.includes('December 3, 2026'));
});
t('W7: the upcoming, failed and expiring card emails say to call when the Billing page shows no Update card; the branded layout stays', () => {
  const branded = { ...setting, alarm: { ...setting.alarm, brand: { companyName: 'Acme Alarms', legalName: 'Acme Alarms Inc.', phone: '416-555-0100', email: 'hi@acme.test' } } };
  const c = (data) => ({ contract, setting: branded, tz: TZ, data });
  const cases = [
    ['upcoming', emails.upcomingPaymentEmail(c({})), 'To change it, log in to your account and choose Update card on the Billing page. If you do not see Update card, call us at 416-555-0100'],
    ['failed', emails.paymentFailedEmail(c({ payment: { amountDueCents: 3728, amountRemainingCents: 3728, number: 'N-2' } })), 'If you do not see Update card on the Billing page, call us at 416-555-0100'],
    ['expiring', emails.cardExpiringEmail(c({ expMonth: 11, expYear: 2026, chargeDate: contract.billing.currentPeriodEnd })), 'If you do not see Update card on the Billing page, call us at 416-555-0100'],
  ];
  for (const [name, r, line] of cases) {
    const txt = textOf(r.html);
    assert.ok(txt.includes(line), `${name}: ${txt}`);
    assert.ok(txt.indexOf('Update your card') < 0 || txt.indexOf('Update your card') < txt.indexOf(line), `${name}: under the button`);
    assert.ok(r.html.includes('call us at <span style="white-space:nowrap;">416-555-0100</span>.'), `${name}: the number never wraps`);
    assert.ok(r.text.includes('call us at 416-555-0100.'), `${name} text part: ${r.text}`);
    // The branded layout: 600 px table, header name, regards and the footer.
    assert.ok(r.html.includes('width="600"') && txt.includes('Regards, Acme Alarms') && txt.includes('Acme Alarms Inc.'), name);
    assert.ok(!/undefined|\[object|{{/.test(r.subject + r.html + r.text), `${name} leaks`);
  }
});
t('password reset: 1 hour wording and fragment link', () => {
  const r = emails.passwordResetEmail({ contract: null, setting, tz: TZ, data: { actionUrl: emails.setPasswordUrl('R', 'reset') } });
  assert.ok(r.html.includes('/portal/reset#t=R'));
  assert.ok(textOf(r.html).includes('1 hour'));
});
t('canceled: end date, and the staff reason is not quoted', () => {
  const r = emails.canceledEmail(ctx({ atPeriodEnd: true, endsAt: new Date('2026-12-03T15:00:00Z'), reason: 'internal remark xyz' }));
  const txt = textOf(r.html);
  assert.ok(txt.includes('December 3, 2026'));
  assert.ok(!txt.includes('internal remark xyz'));
});
t('admin alert: title, lines, link to the admin contract page; HTML escaped', () => {
  const r = emails.adminAlertEmail(ctx({ title: 'Envelope declined', lines: ['Reason: <b>no</b>'], alertKind: 'declined' }));
  assert.match(r.subject, /Envelope declined/);
  assert.ok(r.html.includes(`${env.appUrl}/contracts/${contract._id}`));
  assert.ok(r.html.includes('Reason: &lt;b&gt;no&lt;/b&gt;'));
});
t('user-supplied names are escaped', () => {
  const r = emails.welcomeSignedEmail(ctx({ actionUrl: 'https://x', hasPassword: false, recipientName: '<script>x</script>' }));
  assert.ok(!r.html.includes('<script>'));
});

group('§6.3 kinds');
const templatesMod = require('../contracts/templates');
const sampleFor = (kind) => templatesMod.sampleData(kind, { contract });
const NEW_KINDS = ['sign_request', 'sign_reminder', 'agreement_withdrawn', 'agreement_copy', 'setup_reminder', 'setup_received', 'request_received', 'cancel_requested', 'monitoring_started', 'payment_action', 'security_notice'];
t('every kind (old and new) renders with https / mailto / tel links only, a plain text part, under 100 KB', () => {
  const saved = env.appUrl;
  env.appUrl = 'https://portal.example.com';
  try {
    for (const k of emails.EMAIL_KINDS) {
      const r = emails.BUILDERS[k]({ contract: { ...contract, alarm: { accountNumber: 'AK00042' } }, setting, tz: TZ, data: sampleFor(k) });
      const hrefs = [...r.html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
      for (const h of hrefs) assert.match(h, /^(https:\/\/|mailto:|tel:)/, `${k}: ${h}`);
      assert.ok(r.text && !/<[a-z][^>]*>/i.test(r.text), `${k} text part`);
      assert.ok(!/undefined|\[object|{{/.test(r.subject + r.html + r.text), `${k} leaks`);
      assert.ok(Buffer.byteLength(r.html) < 100 * 1024, `${k} size`);
    }
  } finally {
    env.appUrl = saved;
  }
});
t('W8: times print in house style ("10:05 a.m.", office time, no zone name); the shared formatInTimezone keeps its "AM EST" for logs', () => {
  const templates = require('../contracts/templates');
  const { formatInTimezone } = require('../sendWindow');
  const at = (iso) => templates.fmtDateTime(new Date(iso), TZ);
  assert.strictEqual(at('2026-12-14T15:05:00Z'), 'December 14, 2026 at 10:05\u00a0a.m.');
  assert.strictEqual(at('2026-12-14T17:30:00Z'), 'December 14, 2026 at 12:30\u00a0p.m.', 'noon is p.m.');
  assert.strictEqual(at('2026-12-14T05:05:00Z'), 'December 14, 2026 at 12:05\u00a0a.m.', 'midnight is 12 a.m.');
  assert.strictEqual(at('2026-12-15T04:59:00Z'), 'December 14, 2026 at 11:59\u00a0p.m.', 'the office day');
  assert.strictEqual(at('2026-07-14T16:05:00Z'), 'July 14, 2026 at 12:05\u00a0p.m.', 'summer time');
  assert.strictEqual(templates.fmtDateTime(new Date('2026-12-14T15:05:00Z'), 'Not/AZone'), 'December 14, 2026 at 10:05\u00a0a.m.', 'a bad zone falls back to the office');
  assert.strictEqual(templates.fmtDateTime('nope', TZ), '');
  const r = emails.BUILDERS.security_notice({ contract, setting, tz: TZ, data: { what: 'codes', at: new Date('2026-12-14T15:05:00Z') } });
  const txt = textOf(r.html);
  assert.ok(/changed on December 14, 2026 at 10:05\sa\.m\. If this was you/.test(txt), txt);
  assert.ok(txt.includes('Your disarm phrase, duress word or keypad PINs were changed'), 'the homeowner\'s words (V-09)');
  assert.ok(!/passcode/i.test(txt + r.text), 'no "passcode"');
  assert.ok(r.html.includes('on December 14, 2026 at 10:05\u00a0a.m.</'), 'a.m. stays on the line of its time; one period');
  assert.ok(/changed on December 14, 2026 at 10:05\sa\.m\.\n/.test(r.text), r.text);
  assert.ok(!/\b(AM|PM)\b|\bES?T\b|EDT/.test(r.subject + txt + r.text), 'no "AM EST"');
  assert.match(formatInTimezone(new Date('2026-12-14T15:05:00Z'), TZ), /10:05 AM EST/, 'the shared formatter is unchanged');
});
t('bookkeeping for the new kinds: builders, labels, personal (one recipient), toggles, milestone events', () => {
  for (const k of NEW_KINDS) {
    assert.ok(emails.EMAIL_KINDS.includes(k) && typeof emails.BUILDERS[k] === 'function', k);
    assert.ok(emails.KIND_LABEL[k], `${k} label`);
  }
  for (const k of ['sign_request', 'sign_reminder', 'agreement_copy', 'setup_reminder', 'security_notice']) assert.ok(emails.PERSONAL_LINK_KINDS.has(k), `${k} is personal`);
  for (const k of ['agreement_withdrawn', 'setup_received', 'request_received', 'cancel_requested', 'monitoring_started', 'payment_action']) assert.ok(!emails.PERSONAL_LINK_KINDS.has(k), `${k} goes to the household`);
  const off = (k) => ({ alarm: { ...setting.alarm, [k]: false } });
  assert.strictEqual(emails.isKindEnabled('sign_reminder', off('signRemindersEnabled'), contract), false);
  assert.strictEqual(emails.isKindEnabled('setup_reminder', off('setupRemindersEnabled'), contract), false);
  assert.strictEqual(emails.isKindEnabled('payment_action', off('sendFailedPaymentEmails'), contract), false);
  const allOff = { alarm: { signRemindersEnabled: false, setupRemindersEnabled: false, sendFailedPaymentEmails: false, paymentRemindersEnabled: false, autoSendInvoices: false } };
  for (const k of ['sign_request', 'agreement_withdrawn', 'agreement_copy', 'setup_received', 'request_received', 'cancel_requested', 'monitoring_started', 'security_notice']) {
    assert.strictEqual(emails.isKindEnabled(k, allOff, contract), true, `${k} always sends`);
  }
  assert.deepStrictEqual(
    ['sign_request', 'sign_reminder', 'agreement_copy', 'security_notice', 'monitoring_started', 'agreement_withdrawn'].map((k) => emails.EVENT_TYPE_FOR_KIND[k]),
    ['sign_request_sent', 'sign_request_sent', 'copy_sent', 'security_notice_sent', undefined, undefined]
  );
  // a personal kind goes to one address, no CC, no internal BCC
  const r = emails.resolveRecipients({ contract, kind: 'security_notice', setting });
  assert.deepStrictEqual([r.to, r.cc, r.bcc], ['jane@example.com', '', '']);
  const household = emails.resolveRecipients({ contract, kind: 'cancel_requested', setting });
  assert.deepStrictEqual([household.to, household.cc, household.bcc], ['jane@example.com', 'john@example.com', 'contracts@example.com']);
});
t('sign_request / sign_reminder: the signer by name, the personal sign link, the expiry, no forwarding', () => {
  const data = { signUrl: 'https://portal.example.com/portal/sign#t=SIGNTOKEN', signerName: 'John Doe', expiresAt: new Date('2027-01-15T15:00:00Z') };
  const r = emails.signRequestEmail(ctx(data));
  const txt = textOf(r.html);
  assert.match(r.subject, /review and sign/);
  assert.ok(txt.includes('Dear John Doe,'), txt);
  assert.ok(r.html.includes('href="https://portal.example.com/portal/sign#t=SIGNTOKEN"'));
  assert.ok(txt.includes('January 15, 2027') && /do not forward/i.test(txt));
  assert.ok(txt.includes('$37.28 a month including HST'));
  const again = emails.signReminderEmail(ctx({ ...data, reminderNumber: 2 }));
  assert.match(again.subject, /^Reminder: /);
  assert.ok(again.html.includes('#t=SIGNTOKEN'));
  // the stored copy never keeps the token
  assert.ok(!emails.redactTokens(r.html).includes('SIGNTOKEN') && !emails.redactTokens(again.html).includes('SIGNTOKEN'));
});
t('E4 agreement_withdrawn: the old link no longer works, nothing to do; dates from the envelope or the first signing email; "replaced" says a new one follows', () => {
  const sent = { ...contract, status: 'draft', envelope: { status: 'voided', sentAt: new Date('2026-12-01T15:00:00Z'), voidedAt: new Date('2026-12-04T15:00:00Z') } };
  const r = emails.agreementWithdrawnEmail({ contract: sent, setting, tz: TZ, data: {} });
  const txt = textOf(r.html);
  assert.strictEqual(r.subject, 'The Apex Surveillance agreement we sent you for signing has been withdrawn');
  assert.ok(txt.includes('The Apex Surveillance alarm monitoring agreement we sent you on December 1, 2026 for 12 Main St, Anytown has been withdrawn. The signing link in our earlier email no longer works.'), txt);
  assert.ok(txt.includes('You do not need to do anything.'));
  assert.ok(txt.includes('If we send you a new agreement, it comes in a separate email with its own signing link.'));
  assert.ok(!txt.includes('We are sending you a new agreement'));
  assert.ok(!/\$\d|Blue Kettle|passcode|PIN/.test(txt + r.text), 'no prices, no codes');
  assert.ok(r.text.includes('no longer works') && !/<[a-z]/i.test(r.text));
  const replaced = textOf(emails.agreementWithdrawnEmail({ contract: sent, setting, tz: TZ, data: { replaced: true, sentAt: new Date('2026-11-28T15:00:00Z') } }).html);
  assert.ok(replaced.includes('we sent you on November 28, 2026 for'), 'data.sentAt wins');
  assert.ok(replaced.includes('We are sending you a new agreement in a separate email. Please use the link in that email instead.'));
  assert.ok(!replaced.includes('If we send you a new agreement'));
  // No envelope date: the first app signing email; none at all: no date.
  const viaApp = { ...contract, purchasers: [{ ...contract.purchasers[0], signRequestSentAt: new Date('2026-12-03T15:00:00Z') }, { ...contract.purchasers[1], signRequestSentAt: new Date('2026-12-02T15:00:00Z') }] };
  assert.ok(textOf(emails.agreementWithdrawnEmail({ contract: viaApp, setting, tz: TZ, data: {} }).html).includes('we sent you on December 2, 2026 for'));
  const bare = textOf(emails.agreementWithdrawnEmail({ contract: { ...contract, property: {} }, setting, tz: TZ, data: {} }).html);
  assert.ok(bare.includes('The Apex Surveillance alarm monitoring agreement we sent you has been withdrawn.'), bare);
});
t('R6-09: the upcoming payment, failed payment and expiring card emails point to the Billing page of this contract with the words the portal uses', () => {
  const billing = `${env.appUrl}/portal/billing?contract=${contract._id}`;
  const upcoming = emails.BUILDERS.upcoming_payment(ctx(sampleFor('upcoming_payment'), { status: 'active' }));
  const txt = textOf(upcoming.html);
  assert.ok(txt.includes('choose Update card on the Billing page') && txt.includes('turn off Payment reminders on the Billing page'), txt);
  assert.ok(!/Manage card|account preferences/.test(txt + upcoming.text));
  // Handlebars writes "=" in {{…}} as &#x3D;, which every mail client decodes.
  const hrefs = (html) => [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1].replace(/&#x3D;/g, '='));
  assert.strictEqual(hrefs(upcoming.html).filter((h) => h === billing).length, 2, 'both links');
  assert.ok(upcoming.text.includes(`(${billing})`), 'the text part has the plain link');
  for (const k of ['payment_failed', 'card_expiring']) {
    const r = emails.BUILDERS[k](ctx(sampleFor(k), { status: k === 'payment_failed' ? 'past_due' : 'active' }));
    assert.ok(hrefs(r.html).includes(billing), `${k}: the button goes to the Billing page`);
  }
  assert.strictEqual(templatesMod.buildContext({ contract, setting }).links.portalBilling, billing);
  assert.strictEqual(templatesMod.buildContext({}).links.portalBilling, `${env.appUrl}/portal/billing`);
});
t('R6-03: the pay link and the payment nudge never say that paying starts monitoring; the pay link says we connect and test first', () => {
  const pay = textOf(emails.BUILDERS.pay_link(ctx(sampleFor('pay_link'))).html);
  assert.ok(!/is activated|monitoring is active|now monitored/i.test(pay), pay);
  assert.ok(pay.includes('We connect your system to Apex Monitoring, test it and email you when monitoring starts. You get a receipt by email for each payment.'), pay);
  const started = textOf(emails.BUILDERS.pay_link(ctx(sampleFor('pay_link'), { monitoringStartedAt: new Date('2026-12-13T15:00:00Z') })).html);
  assert.ok(!started.includes('We connect your system') && started.includes('You get a receipt by email for each payment.'));
  const nudge = textOf(emails.BUILDERS.payment_nudge(ctx(sampleFor('payment_nudge'))).html);
  assert.ok(!/so monitoring has not started/.test(nudge), nudge);
  const packet = textOf(emails.BUILDERS.welcome_packet(ctx(sampleFor('welcome_packet'), { status: 'active' })).html);
  assert.ok(packet.includes('Welcome to Apex Surveillance. Your welcome packet is attached'), packet);
});
t('setup_reminder points to the portal setup page (never codes in the email); setup_received never lists what was sent', () => {
  const link = emails.setPasswordUrl('SETUPTOKEN', 'invite', { next: `/setup?contract=${contract._id}` });
  assert.ok(link.includes('/portal/set-password?next=') && link.endsWith('#t=SETUPTOKEN'), link);
  const r = emails.setupReminderEmail(ctx({ reminderNumber: 1, hasPassword: false, actionUrl: link, recipientName: 'Jane Doe' }));
  const txt = textOf(r.html);
  assert.ok(txt.includes('emergency contacts') && txt.includes('Create your password'));
  assert.ok(!emails.redactTokens(r.html).includes('SETUPTOKEN'));
  const loggedIn = emails.setupReminderEmail(ctx({ reminderNumber: 2, hasPassword: true, recipientName: 'Jane Doe' }));
  assert.ok(loggedIn.html.includes(`/portal/setup?contract=${contract._id}`), 'with a password: straight to the setup page');
  const got = emails.setupReceivedEmail(ctx({ submittedAt: new Date('2026-12-12T15:00:00Z'), confirmed: false }));
  const gotTxt = textOf(got.html);
  assert.ok(gotTxt.includes('December 12, 2026') && gotTxt.includes('never send codes or contact details by email'));
});
t('request_received, cancel_requested, monitoring_started, payment_action, security_notice carry their data', () => {
  const req = textOf(emails.requestReceivedEmail(ctx({ requestType: 'question', requestLabel: 'A question about my account' })).html);
  assert.ok(req.includes('A question about my account') && req.includes('911'));
  const cancel = emails.cancelRequestedEmail(ctx({ requestedAt: new Date('2026-12-14T15:00:00Z'), effectiveAt: new Date('2027-01-13T15:00:00Z'), refundRule: 'end_of_month' }));
  const cTxt = textOf(cancel.html);
  assert.ok(cTxt.includes('December 14, 2026') && cTxt.includes('January 13, 2027') && cTxt.includes('will not call police or fire services'));
  const live = textOf(emails.monitoringStartedEmail({ contract: { ...contract, alarm: { accountNumber: 'AK00042' } }, setting, tz: TZ, data: { startedAt: new Date('2026-12-13T15:00:00Z') } }).html);
  assert.ok(live.includes('December 13, 2026') && live.includes('AK00042') && live.includes('Apex Monitoring'));
  const action = emails.paymentActionEmail(ctx({ amountCents: 3728, dueAt: new Date('2026-12-20T15:00:00Z'), invoiceUrl: 'https://invoice.stripe.com/i/abc' }));
  assert.ok(action.html.includes('href="https://invoice.stripe.com/i/abc"') && textOf(action.html).includes('$37.28') && textOf(action.html).includes('December 20, 2026'));
  for (const [what, words] of [['codes', 'codes'], ['contacts', 'emergency contacts'], ['password', 'password'], ['sign_out_all', 'signed out']]) {
    const n = textOf(emails.securityNoticeEmail(ctx({ what, at: new Date('2026-12-14T15:05:00Z'), recipientName: 'Jane Doe' })).html);
    assert.ok(n.toLowerCase().includes(words) && n.includes('December 14, 2026'), `${what}: ${n.slice(0, 200)}`);
    assert.ok(!/Blue Kettle|\b\d{4}\b PIN/.test(n));
  }
});
t('§6.2 minimal alerts: title, account number and link only (no property, names or phones)', () => {
  const c = { ...contract, alarm: { accountNumber: 'AK00042' }, purchasers: [{ name: 'Jane Doe', email: 'jane@example.com', phone: '416-555-0101' }] };
  const full = textOf(emails.adminAlertEmail({ contract: c, setting, tz: TZ, data: { title: 'Setup submitted', lines: ['Jane Doe, 416-555-0101'], alertKind: 'setup' } }).html);
  assert.ok(full.includes('12 Main St, Anytown'), 'a normal alert names the property');
  const r = emails.adminAlertEmail({ contract: c, setting, tz: TZ, data: { title: 'Setup submitted', lines: ['Jane Doe, 416-555-0101'], alertKind: 'setup', minimal: true } });
  const txt = textOf(r.html);
  assert.ok(txt.includes('Setup submitted') && txt.includes('AK00042'), txt);
  assert.ok(r.html.includes(`/contracts/${contract._id}`), 'the link to the contract');
  for (const s of ['12 Main St', 'Jane Doe', '416-555-0101', 'jane@example.com']) assert.ok(!txt.includes(s) && !r.text.includes(s), `minimal alert leaks "${s}"`);
});
t('redactTokens scrubs every link token kind (set-password, reset, pay, sign, setup) and token queries', () => {
  const html = [
    emails.setPasswordUrl('A1', 'invite'),
    emails.setPasswordUrl('B2', 'reset'),
    `${emails.payUrl('c')}#t=C3`,
    emails.signUrl('D4'),
    emails.setPasswordUrl('E5', 'invite', { next: '/setup?contract=c' }),
    'https://x/y?token=F6&z=1',
    'https://x/y?t=G7',
  ].join(' ');
  const out = emails.redactTokens(html);
  for (const tok of ['A1', 'B2', 'C3', 'D4', 'E5', 'F6', 'G7']) assert.ok(!out.includes(tok), tok);
  assert.ok(out.includes('next=%2Fsetup%3Fcontract%3Dc'), 'the next path stays');
});

group('gates + recipients (pure)');
t('isKindEnabled honours the global and per-contract toggles', () => {
  const off = (k, v) => ({ alarm: { ...setting.alarm, [k]: v } });
  assert.strictEqual(emails.isKindEnabled('upcoming_payment', setting, contract), true);
  assert.strictEqual(emails.isKindEnabled('upcoming_payment', off('paymentRemindersEnabled', false), contract), false);
  assert.strictEqual(emails.isKindEnabled('card_expiring', setting, { ...contract, reminders: { enabled: false } }), false);
  assert.strictEqual(emails.isKindEnabled('receipt', off('autoSendInvoices', false), contract), false);
  assert.strictEqual(emails.isKindEnabled('receipt', setting, { ...contract, invoiceEmails: { enabled: false } }), false);
  assert.strictEqual(emails.isKindEnabled('payment_failed', off('sendFailedPaymentEmails', false), contract), false);
  assert.strictEqual(emails.isKindEnabled('welcome', off('paymentRemindersEnabled', false), contract), true);
  assert.strictEqual(emails.isKindEnabled('upcoming_payment', {}, {}), true, 'missing toggles count as on');
});
t('default recipients: primary To, co-buyers CC, internal BCC', () => {
  const r = emails.resolveRecipients({ contract, kind: 'receipt', setting });
  assert.strictEqual(r.to, 'jane@example.com');
  assert.strictEqual(r.cc, 'john@example.com');
  assert.strictEqual(r.bcc, 'contracts@example.com');
  assert.deepStrictEqual(r.recipients.map((x) => x.role), ['buyer', 'coBuyer']);
});
t('shared inbox gets one copy', () => {
  const c = { ...contract, purchasers: [{ name: 'A', email: 'home@x.com' }, { name: 'B', email: 'HOME@x.com' }] };
  const r = emails.resolveRecipients({ contract: c, kind: 'receipt', setting });
  assert.strictEqual(r.to, 'home@x.com');
  assert.strictEqual(r.cc, '');
});
t('personal-link kinds go to one person with no BCC', () => {
  const r = emails.resolveRecipients({ contract, kind: 'welcome', to: 'john@example.com', setting });
  assert.strictEqual(r.to, 'john@example.com');
  assert.strictEqual(r.cc, '');
  assert.strictEqual(r.bcc, '');
  assert.strictEqual(emails.resolveRecipients({ contract: null, kind: 'password_reset', to: 'a@x.com', setting }).bcc, '');
});
t('admin alerts go to contractsCcEmail, falling back to the owner', () => {
  assert.strictEqual(emails.resolveRecipients({ contract, kind: 'admin_alert', setting }).to, 'contracts@example.com');
  const noCc = { ...setting, alarm: { ...setting.alarm, contractsCcEmail: '' } };
  const r = emails.resolveRecipients({ contract, kind: 'admin_alert', setting: noCc });
  assert.strictEqual(r.to, 'owner@example.com');
  assert.strictEqual(r.bcc, '');
});
t('adminAlertRecipient names the address and where it comes from (the alarm settings view shows it)', () => {
  assert.deepStrictEqual(emails.adminAlertRecipient(setting), { address: 'contracts@example.com', source: 'contracts_inbox' });
  assert.deepStrictEqual(emails.adminAlertRecipient({ ...setting, alarm: { contractsCcEmail: '  Ops@Apex.Test ' } }), { address: 'ops@apex.test', source: 'contracts_inbox' });
  const noCc = { ...setting, alarm: { ...setting.alarm, contractsCcEmail: '' } };
  assert.deepStrictEqual(emails.adminAlertRecipient(noCc), { address: 'owner@example.com', source: 'owner' });
  assert.deepStrictEqual(emails.adminAlertRecipient({ alarm: {}, owner: { email: '' } }), { address: '', source: 'none' });
  assert.deepStrictEqual(emails.adminAlertRecipient(null), { address: '', source: 'none' });
  // resolveRecipients uses exactly that address; an explicit `to` still wins.
  assert.strictEqual(emails.resolveRecipients({ contract, kind: 'admin_alert', setting: noCc }).to, emails.adminAlertRecipient(noCc).address);
  assert.strictEqual(emails.resolveRecipients({ contract, kind: 'admin_alert', to: 'x@y.test', setting: noCc }).to, 'x@y.test');
  assert.strictEqual(emails.resolveRecipients({ contract, kind: 'admin_alert', setting: { alarm: {}, owner: {} } }).to, '');
});

group('Alarm Monitoring email route (the real seams, env-driven)');
t('emailConfigured is Resend only: SMTP never counts and the old provider setting is ignored', () => {
  const saved = { smtp: env.smtp.configured, resend: env.resend.configured };
  try {
    env.smtp.configured = true;
    env.resend.configured = false;
    assert.strictEqual(defaultEmailConfigured({}), false, 'SMTP alone cannot send Alarm Monitoring email');
    assert.strictEqual(defaultEmailConfigured({ email: { provider: 'smtp' } }), false, 'the deprecated switch is ignored');
    env.resend.configured = true;
    assert.strictEqual(defaultEmailConfigured({}), true);
    assert.strictEqual(defaultEmailConfigured(null), true);
    env.smtp.configured = false;
    assert.strictEqual(defaultEmailConfigured({ email: { provider: 'smtp' } }), true, 'Resend only, whatever the old switch says');
    env.resend.configured = false;
    assert.strictEqual(defaultEmailConfigured({}), false, 'nothing configured');
  } finally {
    env.smtp.configured = saved.smtp;
    env.resend.configured = saved.resend;
  }
});
t('the default send seam always asks the mailer for the monitoring route', async () => {
  const mailer = require('../mailer');
  const real = mailer.sendEmail;
  const seen = [];
  mailer.sendEmail = async (m) => {
    seen.push(m);
    return { messageId: 'x' };
  };
  try {
    await defaultSendEmail({ to: 'jane@example.com', subject: 's', html: '<p>x</p>' });
    await defaultSendEmail({ module: 'appointments', to: 'jane@example.com', subject: 's', html: '<p>x</p>' });
    assert.deepStrictEqual(seen.map((m) => m.module), ['monitoring', 'monitoring'], 'even a caller asking for appointments');
  } finally {
    mailer.sendEmail = real;
  }
});
t('the settings read answers null at once without a database (no mongoose buffering wait)', async () => {
  const started = Date.now();
  assert.strictEqual(await defaultGetSetting(), null);
  assert.ok(Date.now() - started < 500);
});

group('sendContractEmail (stubbed I/O)');
function stub({ smtp = true, fail = false, setting: s = setting, renderEmail = async () => null } = {}) {
  const calls = { sent: [], logs: [], events: [] };
  Object.assign(emails._deps, {
    emailConfigured: () => smtp,
    getSetting: async () => s,
    renderEmail,
    sendEmail: async (m) => {
      if (fail) throw new Error('SMTP 550 rejected');
      calls.sent.push(m);
      return { messageId: '<m1@x>' };
    },
    logMessage: async (row) => calls.logs.push(row),
    logContractEvent: async (ev) => calls.events.push(ev),
  });
  return calls;
}
t('sends, logs MessageLog with sendGroup and a ContractEvent', async () => {
  const calls = stub();
  const r = await emails.sendContractEmail({ contract, kind: 'receipt', data: { payment: { totalCents: 3728, subtotalCents: 3299, taxCents: 429 } }, actor: 'stripe' });
  assert.deepStrictEqual(r, { ok: true, messageId: '<m1@x>' });
  assert.strictEqual(calls.sent[0].to, 'jane@example.com');
  assert.strictEqual(calls.sent[0].cc, 'john@example.com');
  assert.strictEqual(calls.sent[0].bcc, 'contracts@example.com');
  const log = calls.logs[0];
  assert.strictEqual(log.sendGroup, `contract:${contract._id}:receipt`);
  assert.strictEqual(log.type, 'email');
  assert.strictEqual(log.status, 'sent');
  assert.strictEqual(String(log.lot), contract.lot);
  assert.strictEqual(calls.events[0].type, 'invoice_emailed');
  assert.strictEqual(calls.events[0].actor, 'stripe');
});
t('stored copy has the token redacted; the sent email keeps it', async () => {
  const calls = stub();
  const link = emails.setPasswordUrl('LIVE_TOKEN_123', 'invite');
  await emails.sendContractEmail({ contract, kind: 'welcome', to: 'jane@example.com', data: { actionUrl: link, hasPassword: false } });
  assert.ok(calls.sent[0].html.includes('LIVE_TOKEN_123'));
  assert.ok(!calls.logs[0].body.includes('LIVE_TOKEN_123'));
  assert.ok(!JSON.stringify(calls.events).includes('LIVE_TOKEN_123'));
  assert.strictEqual(calls.events[0].type, 'invite_sent');
  assert.strictEqual(calls.sent[0].bcc, undefined);
});
t('R2-02: redactTokens finds a token in every form it can take (HTML-escaped "=", URL-encoded, inside href, &amp;t=, exact values, signed-token shape)', () => {
  const jwtTok = 'eyJhbGciOiJIUzI1NiJ9.eyJjaWQiOiI2NGIwMDAwMSIsInJpZCI6IjEifQ.c2lnbmF0dXJlLXBhcnQtZXhhbXBsZQ';
  const raw = 'Rnd0mBase64urlToken_abcdefghijklmnop';
  const forms = [
    `${env.appUrl}/portal/sign#t=${jwtTok}`,
    `${env.appUrl}/portal/sign#t&#x3D;${jwtTok}`,
    `${env.appUrl}/portal/sign#t&#X3d;${jwtTok}`,
    `${env.appUrl}/portal/sign#t&#61;${jwtTok}`,
    `${env.appUrl}/portal/sign#t&equals;${jwtTok}`,
    `${env.appUrl}/portal/sign#t%3D${jwtTok}`,
    encodeURIComponent(`${env.appUrl}/portal/sign#t=${jwtTok}`),
    `<a href="${env.appUrl}/portal/pay?contract&#x3D;1#t&#x3D;${jwtTok}">Pay</a>`,
    `https://x/y?a=1&amp;t=${jwtTok}`,
    `https://x/y?a=1&amp;token&#x3D;${jwtTok}`,
    `see ${jwtTok} here`,
  ];
  for (const f of forms) {
    const out = emails.redactTokens(f);
    assert.ok(!out.includes(jwtTok) && !out.includes('c2lnbmF0dXJl'), `left a token in ${f} → ${out}`);
  }
  // A random token (set-password, reset) with no "#t" in front: its exact
  // value from the email's data, raw, URL-encoded or HTML-escaped.
  for (const f of [`Code: ${raw}.`, `x=${encodeURIComponent(raw)}`, `<b>${raw}</b>`]) {
    assert.ok(!emails.redactTokens(f, [raw]).includes(raw), f);
  }
  assert.deepStrictEqual(
    emails.linkSecrets({ signUrl: emails.signUrl(jwtTok), actionUrl: emails.setPasswordUrl(raw, 'invite', { next: '/setup?contract=1' }), payLinkUrl: `${emails.payUrl('1')}#t=PAYTOKEN-abcdefghijk`, signToken: 'short', other: 3 }).sort(),
    [jwtTok, raw, 'PAYTOKEN-abcdefghijk'].sort()
  );
  // Nothing else is touched.
  const plain = `<a href="${emails.payUrl('1')}">Pay</a> lot=5 &amp; contract=6 https://x/?next=%2Fsetup%3Fcontract%3Dc`;
  assert.strictEqual(emails.redactTokens(plain), plain);
});

t('R2-02: a template using {{links.sign}}, {{links.payNow}}, {{links.action}} and the button helper sends working links; the stored copy keeps none of them', async () => {
  const templates = require('../contracts/templates');
  const { defaultTemplate } = require('../contracts/templateDefaults');
  const signTok = 'eyJhbGciOiJIUzI1NiJ9.eyJjaWQiOiI2NGIwMDAwMSIsInJpZCI6IjEifQ.c2lnbmF0dXJlLXNpZ24tbGluaw';
  const payTok = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1LTEiLCJjaWQiOiI2NGIwIn0.c2lnbmF0dXJlLXBheS1saW5r';
  const actionTok = 'Rnd0mBase64urlToken_abcdefghijklmnop';
  const body = [
    'Sign here: {{links.sign}}',
    'Pay here: {{links.payNow}}',
    'Your link: {{links.action}}',
    '<a href="{{links.sign}}">Sign</a>',
    '{{{button links.payNow "Set up your payment"}}}',
  ].join('\n\n');
  const calls = stub({
    renderEmail: async (kind, args) => templates.renderEmailTemplate({ ...defaultTemplate(`email_${kind}`), subject: 'Your agreement {{links.sign}}', body, version: 0 }, args),
  });
  const data = {
    signUrl: emails.signUrl(signTok),
    payLinkUrl: `${emails.payUrl(contract._id)}#t=${payTok}`,
    actionUrl: emails.setPasswordUrl(actionTok, 'invite'),
    signerName: 'Jane Doe',
    recipientName: 'Jane Doe',
  };
  const r = await emails.sendContractEmail({ contract, kind: 'sign_request', to: 'jane@example.com', data });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  const sent = calls.sent[0].html;
  // The email itself works: Handlebars wrote "=" as &#x3D;, which a mail
  // client reads back as "=".
  for (const tok of [signTok, payTok, actionTok]) assert.ok(sent.includes(tok), `the sent email has ${tok.slice(0, 12)}`);
  assert.ok(/#t&#x3D;/.test(sent), 'the {{…}} form is HTML-escaped');
  const stored = `${calls.logs[0].subject} ${calls.logs[0].body}`;
  for (const tok of [signTok, payTok, actionTok, 'c2lnbmF0dXJl']) assert.ok(!stored.includes(tok), `stored copy keeps ${tok.slice(0, 12)}`);
  assert.ok(!JSON.stringify(calls.events).includes(signTok));
});

t('gated kinds are skipped unless force', async () => {
  const calls = stub();
  const c = { ...contract, reminders: { enabled: false } };
  assert.deepStrictEqual(await emails.sendContractEmail({ contract: c, kind: 'upcoming_payment' }), { ok: false, skipped: 'disabled' });
  assert.strictEqual(calls.sent.length, 0);
  const forced = await emails.sendContractEmail({ contract: c, kind: 'upcoming_payment', force: true });
  assert.strictEqual(forced.ok, true);
});
t('never throws: SMTP failure → ok:false, failed log + email_failed event', async () => {
  const calls = stub({ fail: true });
  const r = await emails.sendContractEmail({ contract, kind: 'canceled', data: { atPeriodEnd: false } });
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /550/);
  assert.strictEqual(calls.logs[0].status, 'failed');
  assert.strictEqual(calls.events[0].type, 'email_failed');
});
t('Resend not configured / no recipient / unknown kind are reported, not thrown', async () => {
  const calls = stub({ smtp: false });
  assert.deepStrictEqual(await emails.sendContractEmail({ contract, kind: 'canceled' }), { ok: false, skipped: 'resend_not_configured' });
  assert.strictEqual(calls.logs.length, 0, 'nothing logged when Resend cannot send');
  assert.strictEqual(calls.sent.length, 0);
  stub();
  assert.deepStrictEqual(await emails.sendContractEmail({ contract: { ...contract, purchasers: [] }, kind: 'canceled' }), { ok: false, skipped: 'no_recipient' });
  const r = await emails.sendContractEmail({ contract, kind: 'nope' });
  assert.strictEqual(r.ok, false);
});
t('template-first: a stored template is used when it renders, the builder when it fails', async () => {
  const calls = stub({ renderEmail: async (kind) => (kind === 'canceled' ? { subject: 'Template subject', html: '<div>from template</div>' } : null) });
  const r = await emails.sendContractEmail({ contract, kind: 'canceled', data: { atPeriodEnd: false } });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(calls.sent[0].subject, 'Template subject');
  assert.strictEqual(calls.sent[0].html, '<div>from template</div>');
  assert.strictEqual(calls.events[0].meta.template, true);
  const broken = stub({
    renderEmail: async () => {
      const e = new Error('Parse error on line 1');
      e.code = 'template_invalid';
      throw e;
    },
  });
  const r2 = await emails.sendContractEmail({ contract, kind: 'canceled', data: { atPeriodEnd: false } });
  assert.strictEqual(r2.ok, true, 'falls back to the builder');
  assert.match(broken.sent[0].subject, /cancelled/);
  assert.strictEqual(broken.events[0].meta.template, undefined);
});
t('the default template seam answers null without a database (no delay)', async () => {
  const templates = require('../contracts/templates');
  const prev = templates._deps.dbReady;
  templates._deps.dbReady = () => false;
  try {
    const started = Date.now();
    const r = await templates.renderEmail('welcome', { contract, setting, data: {} });
    assert.strictEqual(r, null);
    assert.ok(Date.now() - started < 1000);
  } finally {
    templates._deps.dbReady = prev;
  }
});
t('sender name comes from the brand when set', async () => {
  const branded = stub({ setting: { ...setting, alarm: { ...setting.alarm, brand: { emailFromName: 'Apex Team' } } } });
  await emails.sendContractEmail({ contract, kind: 'canceled', data: {} });
  assert.strictEqual(branded.sent[0].fromName, 'Apex Team');
  const plain = stub();
  await emails.sendContractEmail({ contract, kind: 'canceled', data: {} });
  assert.strictEqual(plain.sent[0].fromName, undefined);
});
t('pay_link and welcome_packet send through the same path with their event types', async () => {
  const calls = stub();
  const r = await emails.sendContractEmail({ contract, kind: 'pay_link', to: 'jane@example.com', data: { payLinkUrl: 'https://x/portal/pay?contract=1#t=MAGIC' } });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(calls.sent[0].bcc, undefined, 'personal link: no internal copy');
  assert.strictEqual(calls.events[0].type, 'paylink_sent');
  assert.ok(!calls.logs[0].body.includes('#t=MAGIC'), 'stored copy redacted');
  const r2 = await emails.sendContractEmail({ contract, kind: 'welcome_packet', attachments: [{ filename: 'packet.pdf', content: Buffer.from('%PDF'), contentType: 'application/pdf' }] });
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(calls.sent[1].attachments[0].filename, 'packet.pdf');
  assert.strictEqual(calls.sent[1].bcc, 'contracts@example.com');
  assert.strictEqual(calls.events[1].type, 'welcome_packet_sent');
});
t('test sends: [Test] subject, no internal BCC, test sendGroup, plain email_sent event flagged as a test', async () => {
  const calls = stub();
  const r = await emails.sendContractEmail({ contract, kind: 'welcome', to: 'jane@example.com', data: { actionUrl: 'https://x/a', hasPassword: false }, force: true, test: true, actor: 'user', actorName: 'sara' });
  assert.deepStrictEqual(r, { ok: true, messageId: '<m1@x>' });
  assert.ok(calls.sent[0].subject.startsWith('[Test] Your Apex Surveillance alarm monitoring agreement is signed'), calls.sent[0].subject);
  assert.strictEqual(calls.sent[0].bcc, undefined);
  const r2 = await emails.sendContractEmail({ contract, kind: 'upcoming_payment', force: true, test: true });
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(calls.sent[1].bcc, undefined, 'even a kind that normally BCCs the contracts inbox');
  assert.strictEqual(calls.sent[1].to, 'jane@example.com');
  assert.strictEqual(calls.logs[0].sendGroup, `contract:${contract._id}:welcome:test`);
  assert.strictEqual(calls.logs[1].sendGroup, `contract:${contract._id}:upcoming_payment:test`);
  assert.strictEqual(calls.logs[1].isReminder, false);
  assert.ok(calls.logs[0].subject.startsWith('[Test] '));
  assert.strictEqual(calls.events[0].type, 'email_sent', 'never invite_sent');
  assert.strictEqual(calls.events[1].type, 'email_sent', 'never reminder_sent');
  assert.deepStrictEqual([calls.events[0].meta.test, calls.events[0].meta.forced, calls.events[0].meta.kind], [true, true, 'welcome']);
  assert.match(calls.events[0].message, /^Test: Welcome email sent to jane@example\.com$/);
  assert.strictEqual(calls.events[0].actorName, 'sara');
  // a real send is unchanged
  await emails.sendContractEmail({ contract, kind: 'upcoming_payment' });
  assert.strictEqual(calls.sent[2].bcc, 'contracts@example.com');
  assert.ok(!calls.sent[2].subject.startsWith('[Test]'));
  assert.strictEqual(calls.logs[2].sendGroup, `contract:${contract._id}:upcoming_payment`);
  assert.strictEqual(calls.logs[2].isReminder, true);
  assert.strictEqual(calls.events[2].type, 'reminder_sent');
  assert.strictEqual(calls.events[2].meta.test, undefined);
  // a failed test send is still an email_failed event, labelled as a test
  const failing = stub({ fail: true });
  await emails.sendContractEmail({ contract, kind: 'canceled', data: {}, force: true, test: true });
  assert.strictEqual(failing.events[0].type, 'email_failed');
  assert.match(failing.events[0].message, /^Test: Cancellation email to .* failed: /);
});
t('every contract email asks for the monitoring route (Resend), never the appointments one', async () => {
  const calls = stub();
  await emails.sendContractEmail({ contract, kind: 'receipt', data: { payment: { totalCents: 3728 } } });
  await emails.sendContractEmail({ contract, kind: 'welcome', to: 'jane@example.com', data: { actionUrl: 'https://x/a', hasPassword: false }, test: true, force: true });
  await emails.sendAdminAlert({ alertKind: 'declined', title: 'Declined' });
  assert.strictEqual(calls.sent.length, 3);
  assert.deepStrictEqual(calls.sent.map((m) => m.module), ['monitoring', 'monitoring', 'monitoring']);
});
t('through the real mailer: SMTP configured + Resend unset → skipped, SMTP never touched; both configured → Resend only', async () => {
  const mailer = require('../mailer');
  const resend = require('../resend');
  const savedEnv = { smtp: { ...env.smtp }, resend: { ...env.resend } };
  const savedMailer = { ...mailer._deps };
  const savedRequest = resend._deps.request;
  const smtpSent = [];
  let smtpAsked = 0;
  const resendRequests = [];
  try {
    Object.assign(env.smtp, { host: 'smtp.example.test', from: 'office@example.test', configured: true });
    Object.assign(env.resend, { apiKey: '', from: '', configured: false });
    mailer._deps.smtpTransport = () => {
      smtpAsked += 1;
      return { sendMail: async (m) => smtpSent.push(m) && { messageId: '<smtp@x>' }, verify: async () => true };
    };
    mailer._deps.getSetting = async () => ({ ...setting, emailFromName: 'Office Example' });
    resend._deps.request = async (opts) => {
      resendRequests.push(opts);
      return { status: 200, data: { id: 'em_contract' } };
    };
    const calls = stub();
    emails._deps.emailConfigured = defaultEmailConfigured;
    emails._deps.sendEmail = defaultSendEmail;
    // Resend unset: skipped before anything is sent or logged, SMTP never asked.
    assert.deepStrictEqual(await emails.sendContractEmail({ contract, kind: 'canceled', data: {} }), { ok: false, skipped: 'resend_not_configured' });
    assert.deepStrictEqual([smtpAsked, smtpSent.length, resendRequests.length, calls.logs.length], [0, 0, 0, 0]);
    // Both configured: the contract email goes to Resend; SMTP still untouched.
    Object.assign(env.resend, { apiKey: 're_test_key', from: 'no-reply@apex.test', configured: true });
    const r = await emails.sendContractEmail({ contract, kind: 'canceled', data: {} });
    assert.deepStrictEqual(r, { ok: true, messageId: 'em_contract' });
    assert.strictEqual(resendRequests.length, 1);
    assert.strictEqual(resendRequests[0].url, 'https://api.resend.com/emails');
    assert.strictEqual(resendRequests[0].data.from, 'Apex Surveillance <no-reply@apex.test>', 'the brand, never the appointments sender name');
    assert.deepStrictEqual(resendRequests[0].data.to, ['jane@example.com']);
    assert.deepStrictEqual([smtpAsked, smtpSent.length], [0, 0]);
  } finally {
    Object.assign(env.smtp, savedEnv.smtp);
    Object.assign(env.resend, savedEnv.resend);
    Object.assign(mailer._deps, savedMailer);
    resend._deps.request = savedRequest;
  }
});
t('RESEND_API_KEY set but RESEND_FROM blank, env.resend.from built the old way (SMTP_FROM standing in): skipped, never posted to Resend as the appointments mailbox', async () => {
  const mailer = require('../mailer');
  const resend = require('../resend');
  const mailbox = 'Office Example <office@example.test>';
  const savedEnv = { smtp: { ...env.smtp }, resend: { ...env.resend } };
  const savedProcessEnv = { RESEND_FROM: process.env.RESEND_FROM, SMTP_FROM: process.env.SMTP_FROM };
  const savedMailer = { ...mailer._deps };
  const savedRequest = resend._deps.request;
  const resendRequests = [];
  let smtpAsked = 0;
  try {
    delete process.env.RESEND_FROM;
    process.env.SMTP_FROM = mailbox;
    Object.assign(env.smtp, { host: 'smtp.example.test', from: mailbox, configured: true });
    Object.assign(env.resend, { apiKey: 're_test_key', from: mailbox, configured: true });
    mailer._deps.smtpTransport = () => {
      smtpAsked += 1;
      return null;
    };
    mailer._deps.getSetting = async () => ({ ...setting, emailFromName: 'Office Example' });
    resend._deps.request = async (opts) => {
      resendRequests.push(opts);
      return { status: 200, data: { id: 'em_wrong_sender' } };
    };
    const calls = stub();
    emails._deps.emailConfigured = defaultEmailConfigured;
    emails._deps.sendEmail = defaultSendEmail;
    for (const kind of ['welcome', 'pay_link', 'receipt', 'canceled']) {
      const r = await emails.sendContractEmail({ contract, kind, to: kind === 'welcome' || kind === 'pay_link' ? 'jane@example.com' : undefined, data: { actionUrl: 'https://x/portal/', payLinkUrl: 'https://x/portal/pay', payment: { totalCents: 3728, subtotalCents: 3299, taxCents: 429 } } });
      assert.deepStrictEqual(r, { ok: false, skipped: 'resend_not_configured' }, kind);
    }
    assert.deepStrictEqual([resendRequests.length, smtpAsked, calls.logs.length, calls.events.length], [0, 0, 0, 0]);
  } finally {
    for (const [k, v] of Object.entries(savedProcessEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    Object.assign(env.smtp, savedEnv.smtp);
    Object.assign(env.resend, savedEnv.resend);
    Object.assign(mailer._deps, savedMailer);
    resend._deps.request = savedRequest;
  }
});
t('sendAdminAlert works without a contract', async () => {
  const calls = stub();
  const r = await emails.sendAdminAlert({ alertKind: 'catalog_mismatch', title: 'Stripe catalog mismatch', lines: ['basic price differs'] });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(calls.sent[0].to, 'contracts@example.com');
  assert.strictEqual(calls.logs[0].sendGroup, 'contract:none:admin_alert');
  assert.strictEqual(calls.events.length, 0);
});

t('agreement_copy without the signed copy attached is skipped (the email says it is attached); a test send is not', async () => {
  const calls = stub();
  const none = await emails.sendContractEmail({ contract, kind: 'agreement_copy', data: { recipientName: 'Jane Doe' } });
  assert.deepStrictEqual(none, { ok: false, skipped: 'no_attachment' });
  assert.strictEqual(calls.sent.length, 0);
  const pdf = Buffer.from('%PDF-1.4 copy');
  const ok = await emails.sendContractEmail({ contract, kind: 'agreement_copy', data: { recipientName: 'Jane Doe' }, attachments: [{ filename: 'agreement.pdf', content: pdf }] });
  assert.strictEqual(ok.ok, true);
  assert.deepStrictEqual([calls.sent[0].to, calls.sent[0].cc, calls.sent[0].bcc], ['jane@example.com', undefined, undefined], 'one person, no copies');
  assert.strictEqual(calls.events[0].type, 'copy_sent');
  const test = await emails.sendContractEmail({ contract, kind: 'agreement_copy', to: 'me@example.com', test: true, force: true });
  assert.strictEqual(test.ok, true);
});
t('a test send of an unsaved draft renders the draft in the shell and flags the event', async () => {
  const calls = stub();
  const r = await emails.sendContractEmail({
    contract,
    kind: 'payment_nudge',
    to: 'me@example.com',
    test: true,
    force: true,
    draft: { subject: 'Draft {{recipient.firstName}}', body: '<p>Draft {{account.number}}</p>' },
  });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(calls.sent[0].subject, '[Test] Draft Jane and John');
  assert.ok(textOf(calls.sent[0].html).includes('Regards, Apex Surveillance'));
  assert.deepStrictEqual([calls.events[0].type, calls.events[0].meta.test, calls.events[0].meta.draft], ['email_sent', true, true]);
  // a draft is only ever a test
  const real = await emails.sendContractEmail({ contract, kind: 'payment_nudge', force: true, draft: { subject: 'Draft', body: '<p>x</p>' } });
  assert.strictEqual(real.ok, true);
  assert.ok(!calls.sent[1].subject.startsWith('Draft'), 'the draft is ignored outside a test');
});

t('E4 sendContractEmail agreement_withdrawn: the household (To, CC, internal BCC), an email_sent event by the staff member, no data needed', async () => {
  const calls = stub();
  const sent = { ...contract, status: 'draft', envelope: { status: 'voided', sentAt: new Date('2026-12-01T15:00:00Z') } };
  const r = await emails.sendContractEmail({ contract: sent, kind: 'agreement_withdrawn', actor: 'user', actorName: 'office.example' });
  assert.deepStrictEqual(r, { ok: true, messageId: '<m1@x>' });
  assert.deepStrictEqual([calls.sent[0].to, calls.sent[0].cc, calls.sent[0].bcc], ['jane@example.com', 'john@example.com', 'contracts@example.com']);
  assert.match(calls.sent[0].subject, /has been withdrawn$/);
  assert.strictEqual(calls.logs[0].sendGroup, `contract:${contract._id}:agreement_withdrawn`);
  assert.deepStrictEqual([calls.events[0].type, calls.events[0].actor, calls.events[0].actorName], ['email_sent', 'user', 'office.example']);
  assert.match(calls.events[0].message, /Agreement withdrawn email/);
  // The toggles that silence reminders never silence it.
  const quiet = stub({ setting: { ...setting, alarm: { ...setting.alarm, signRemindersEnabled: false, paymentRemindersEnabled: false } } });
  assert.strictEqual((await emails.sendContractEmail({ contract: sent, kind: 'agreement_withdrawn', actor: 'user' })).ok, true);
  assert.strictEqual(quiet.sent.length, 1);
});

module.exports = done();
