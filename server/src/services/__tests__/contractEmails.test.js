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
  owner: { name: 'Genius', email: 'genius@treasurehill.com', phone: '416 561 4327' },
  alarm: { paymentRemindersEnabled: true, autoSendInvoices: true, sendFailedPaymentEmails: true, contractsCcEmail: 'contracts@treasurehill.com' },
};
const contract = {
  _id: '64b000000000000000000001',
  lot: '64b0000000000000000000aa',
  project: '64b0000000000000000000bb',
  number: 'GA-2026-00042',
  status: 'awaiting_payment',
  package: 'smart',
  pricing: { unitCents: 3299, taxBps: 1300, taxCents: 429, totalCents: 3728, currency: 'cad' },
  property: { projectName: 'Sereno', lotNumber: '0006', address: '12 Main St, Vaughan', model: 'A3END A' },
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
  assert.ok(txt.includes('Apex Surveillance · 1-844-420-APEX (2739) · Info@apexsurveillance.com · apexsurveillance.com'), 'brand footer');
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
t('brandLayout: header line, contact line, regards and footer from the brand; minimal for alerts', () => {
  const brand = emails.resolveBrand({ alarm: { brand: { companyName: 'Acme Alarms', phone: '555-0100', email: 'hi@acme.test', website: 'acme.test', primaryColor: 'nope' } } });
  assert.strictEqual(brand.primaryColor, '#F5A800', 'bad colour falls back');
  assert.strictEqual(brand.monitoringCentreName, 'Apex Monitoring', 'blank fields keep the defaults');
  const html = emails.brandLayout('<p>body</p>', { brand, contract });
  const txt = textOf(html);
  assert.ok(txt.startsWith(' Acme Alarms body'), txt);
  assert.ok(txt.includes('contact us at 555-0100 or hi@acme.test'));
  assert.ok(txt.includes('Regards, Acme Alarms'));
  assert.ok(txt.includes('Agreement GA-2026-00042 · Acme Alarms · 555-0100 · hi@acme.test · acme.test'));
  const min = textOf(emails.brandLayout('<p>alert</p>', { brand, minimal: true }));
  assert.ok(!min.includes('Regards') && min.includes('Acme Alarms · 555-0100'));
  // buttons use the brand colour with a readable text colour
  assert.ok(emails.buttonHtml('https://x', 'Go', brand).includes('background:#F5A800;color:#111111;'));
  assert.ok(emails.buttonHtml('https://x', 'Go', { ...brand, primaryColor: '#1F4E79' }).includes('color:#FFFFFF;'));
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
  assert.ok(txt.includes('Dear Jane Doe and John Doe,'), 'defaults to every purchaser name');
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
  assert.strictEqual(r.bcc, 'contracts@treasurehill.com');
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
  assert.strictEqual(emails.resolveRecipients({ contract, kind: 'admin_alert', setting }).to, 'contracts@treasurehill.com');
  const noCc = { ...setting, alarm: { ...setting.alarm, contractsCcEmail: '' } };
  const r = emails.resolveRecipients({ contract, kind: 'admin_alert', setting: noCc });
  assert.strictEqual(r.to, 'genius@treasurehill.com');
  assert.strictEqual(r.bcc, '');
});
t('adminAlertRecipient names the address and where it comes from (the alarm settings view shows it)', () => {
  assert.deepStrictEqual(emails.adminAlertRecipient(setting), { address: 'contracts@treasurehill.com', source: 'contracts_inbox' });
  assert.deepStrictEqual(emails.adminAlertRecipient({ ...setting, alarm: { contractsCcEmail: '  Ops@Apex.Test ' } }), { address: 'ops@apex.test', source: 'contracts_inbox' });
  const noCc = { ...setting, alarm: { ...setting.alarm, contractsCcEmail: '' } };
  assert.deepStrictEqual(emails.adminAlertRecipient(noCc), { address: 'genius@treasurehill.com', source: 'owner' });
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
  assert.strictEqual(calls.sent[0].bcc, 'contracts@treasurehill.com');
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
  assert.strictEqual(calls.sent[1].bcc, 'contracts@treasurehill.com');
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
  assert.strictEqual(calls.sent[2].bcc, 'contracts@treasurehill.com');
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
    Object.assign(env.smtp, { host: 'smtp.treasurehill.test', from: 'mariyama@treasurehill.test', configured: true });
    Object.assign(env.resend, { apiKey: '', from: '', configured: false });
    mailer._deps.smtpTransport = () => {
      smtpAsked += 1;
      return { sendMail: async (m) => smtpSent.push(m) && { messageId: '<smtp@x>' }, verify: async () => true };
    };
    mailer._deps.getSetting = async () => ({ ...setting, emailFromName: 'Mariyam Amir - Treasure Hill' });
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
  const mailbox = 'Mariyam Amir - Treasure Hill <mariyama@treasurehill.test>';
  const savedEnv = { smtp: { ...env.smtp }, resend: { ...env.resend } };
  const savedProcessEnv = { RESEND_FROM: process.env.RESEND_FROM, SMTP_FROM: process.env.SMTP_FROM };
  const savedMailer = { ...mailer._deps };
  const savedRequest = resend._deps.request;
  const resendRequests = [];
  let smtpAsked = 0;
  try {
    delete process.env.RESEND_FROM;
    process.env.SMTP_FROM = mailbox;
    Object.assign(env.smtp, { host: 'smtp.treasurehill.test', from: mailbox, configured: true });
    Object.assign(env.resend, { apiKey: 're_test_key', from: mailbox, configured: true });
    mailer._deps.smtpTransport = () => {
      smtpAsked += 1;
      return null;
    };
    mailer._deps.getSetting = async () => ({ ...setting, emailFromName: 'Mariyam Amir - Treasure Hill' });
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
  assert.strictEqual(calls.sent[0].to, 'contracts@treasurehill.com');
  assert.strictEqual(calls.logs[0].sendGroup, 'contract:none:admin_alert');
  assert.strictEqual(calls.events.length, 0);
});

module.exports = done();
