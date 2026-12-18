/**
 * Settings → Stripe → Test connection also checks the Stripe webhook
 * endpoint (review R3-01): the endpoint for `${APP_URL}/api/webhooks/stripe`
 * must send every event in billing.HANDLED_EVENTS, unless it sends '*'.
 * Missing events, no endpoint for the address or a turned-off endpoint are
 * problems (the test fails); a list that fails is a warning, never a failed
 * test. Covered: the pure check (stripeClient.webhookEndpointProblems), the
 * Stripe call (checkWebhookEndpoint) and POST /api/settings/test/stripe over
 * HTTP, all against a fake Stripe client. No database, no network.
 */
const assert = require('assert');
const http = require('http');
const express = require('express');
const { t, group, done } = require('./contractHarness')(__filename);
const env = require('../../config/env');
const billing = require('../contracts/billing');
const pricing = require('../contracts/pricing');
const stripeClient = require('../contracts/stripeClient');
const settingsRouter = require('../../routes/settings');
const Setting = require('../../models/Setting');

const URL_OK = 'https://alarm.example.com/api/webhooks/stripe';
const ALL = [...billing.HANDLED_EVENTS];
// The 13 events the README and the runbook listed before this release.
const OLD_13 = ALL.filter((e) => !['invoice.payment_action_required', 'refund.updated', 'refund.failed'].includes(e));
const endpoint = (extra = {}) => ({ id: 'we_1', object: 'webhook_endpoint', url: URL_OK, status: 'enabled', enabled_events: [...ALL], api_version: null, ...extra });

// ---- the pure check ---------------------------------------------------------------

group('webhookEndpointProblems (pure)');
t('an endpoint made from the old 13-event list: the 3 new events are named as one problem, with what to do', () => {
  assert.strictEqual(OLD_13.length, 13);
  const r = stripeClient.webhookEndpointProblems({ endpoints: [endpoint({ enabled_events: OLD_13 })], url: URL_OK, events: ALL, mode: 'live' });
  assert.deepStrictEqual(r.missing, ['invoice.payment_action_required', 'refund.updated', 'refund.failed']);
  assert.deepStrictEqual(r.matched, ['we_1']);
  assert.strictEqual(r.problems.length, 1);
  assert.ok(r.problems[0].includes('does not send these 3 events the app needs: invoice.payment_action_required, refund.updated, refund.failed'), r.problems[0]);
  assert.ok(/Developers → Webhooks, open this endpoint and add them/.test(r.problems[0]), 'says what to do in Stripe');
  assert.ok(r.summary.includes('3 events'), r.summary);
  assert.deepStrictEqual(r.warnings, []);
});
t('one missing event reads in the singular', () => {
  const r = stripeClient.webhookEndpointProblems({ endpoints: [endpoint({ enabled_events: ALL.filter((e) => e !== 'refund.failed') })], url: URL_OK, events: ALL });
  assert.deepStrictEqual(r.missing, ['refund.failed']);
  assert.ok(r.problems[0].includes('does not send this event the app needs: refund.failed') && r.problems[0].includes('add it to its events'), r.problems[0]);
  assert.ok(r.summary.includes('1 event the app needs'), r.summary);
});
t("an endpoint that sends '*' (every event) misses nothing", () => {
  const r = stripeClient.webhookEndpointProblems({ endpoints: [endpoint({ enabled_events: ['*'] })], url: URL_OK, events: ALL });
  assert.deepStrictEqual([r.missing, r.problems, r.warnings, r.summary], [[], [], [], '']);
});
t('every event sent: no problem; extra events are fine', () => {
  const r = stripeClient.webhookEndpointProblems({ endpoints: [endpoint({ enabled_events: [...ALL, 'customer.created'] })], url: URL_OK, events: ALL });
  assert.deepStrictEqual([r.missing, r.problems, r.warnings], [[], [], []]);
});
t('no endpoint for our address (other addresses ignored): a problem that names the address and the mode', () => {
  const r = stripeClient.webhookEndpointProblems({
    endpoints: [endpoint({ id: 'we_other', url: 'https://other.example.com/api/webhooks/stripe' })],
    url: URL_OK,
    events: ALL,
    mode: 'test',
  });
  assert.deepStrictEqual([r.matched, r.missing], [[], []]);
  assert.strictEqual(r.problems.length, 1);
  assert.ok(r.problems[0].startsWith(`Stripe has no webhook endpoint for ${URL_OK} in test mode.`), r.problems[0]);
  assert.ok(r.problems[0].includes('STRIPE_WEBHOOK_SECRET'), 'says where the signing secret goes');
  const none = stripeClient.webhookEndpointProblems({ endpoints: [], url: URL_OK, events: ALL });
  assert.ok(none.problems[0].startsWith(`Stripe has no webhook endpoint for ${URL_OK}.`), 'no mode words without a mode');
});
t('the address matches with a trailing slash or other letter case, never a different path', () => {
  for (const url of [`${URL_OK}/`, 'HTTPS://Alarm.Example.com/api/webhooks/stripe', 'https://alarm.example.com/API/Webhooks/Stripe//']) {
    const r = stripeClient.webhookEndpointProblems({ endpoints: [endpoint({ url, enabled_events: OLD_13 })], url: URL_OK, events: ALL });
    assert.strictEqual(r.missing.length, 3, url);
  }
  for (const url of ['https://alarm.example.com/api/webhooks/stripe2', 'http://alarm.example.com/api/webhooks/stripe', 'https://alarm.example.com:8443/api/webhooks/stripe', 'not a url']) {
    const r = stripeClient.webhookEndpointProblems({ endpoints: [endpoint({ url })], url: URL_OK, events: ALL });
    assert.deepStrictEqual(r.matched, [], url);
    assert.ok(/has no webhook endpoint/.test(r.problems[0]), url);
  }
});
t('a turned-off endpoint is a problem (its events do not count)', () => {
  const r = stripeClient.webhookEndpointProblems({ endpoints: [endpoint({ status: 'disabled' })], url: URL_OK, events: ALL });
  assert.strictEqual(r.problems.length, 1);
  assert.ok(/is turned off/.test(r.problems[0]) && /turn it back on/.test(r.problems[0]), r.problems[0]);
  assert.deepStrictEqual(r.missing, []);
});
t('two endpoints for the address: a warning (only one secret works); their events add up', () => {
  const r = stripeClient.webhookEndpointProblems({
    endpoints: [endpoint({ id: 'we_a', enabled_events: OLD_13 }), endpoint({ id: 'we_b', enabled_events: ['refund.updated', 'refund.failed'] }), endpoint({ id: 'we_off', status: 'disabled' })],
    url: URL_OK,
    events: ALL,
  });
  assert.deepStrictEqual(r.matched, ['we_a', 'we_b', 'we_off']);
  assert.deepStrictEqual(r.missing, ['invoice.payment_action_required']);
  assert.strictEqual(r.warnings.length, 1);
  assert.ok(/^2 webhook endpoints in Stripe use /.test(r.warnings[0]) && r.warnings[0].includes('STRIPE_WEBHOOK_SECRET'), r.warnings[0]);
});

// ---- the Stripe call ---------------------------------------------------------------

const calls = [];
function fakeStripe({ endpoints = [], listError = null, prices = null, rate = null } = {}) {
  const rec = (name, fn) => async (...args) => {
    calls.push({ name, args });
    return fn(...args);
  };
  return {
    webhookEndpoints: {
      list: rec('webhookEndpoints.list', async () => {
        if (listError) throw listError;
        return { object: 'list', data: endpoints, has_more: false };
      }),
    },
    prices: {
      list: rec('prices.list', async () => ({ data: prices || [goodPrice('basic'), goodPrice('smart')] })),
      retrieve: rec('prices.retrieve', async () => {
        throw Object.assign(new Error('No such price'), { code: 'resource_missing' });
      }),
    },
    taxRates: { retrieve: rec('taxRates.retrieve', async () => rate || goodRate()) },
  };
}
const goodPrice = (key) => ({
  id: `price_${key}`,
  active: true,
  unit_amount: key === 'basic' ? 2499 : 3299,
  currency: 'cad',
  type: 'recurring',
  recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
  tax_behavior: 'exclusive',
  livemode: false,
  lookup_key: `genius_monitoring_${key}_monthly`,
});
const goodRate = (extra = {}) => ({ id: 'txr_hst', percentage: 13, inclusive: false, active: true, livemode: false, ...extra });
const listCalls = () => calls.filter((c) => c.name === 'webhookEndpoints.list');

const savedStripe = { ...env.stripe };
const savedAppUrl = env.appUrl;
function stripeOn() {
  Object.assign(env.stripe, { configured: true, billable: true, secretKey: 'sk_test_example', taxRateId: 'txr_hst', mode: 'test', priceBasic: '', priceSmart: '', webhookSecret: 'whsec_example' });
}

group('checkWebhookEndpoint (fake Stripe client)');
t('setup: default plans, Stripe on in test mode', () => {
  pricing.resetToDefaults();
  stripeOn();
});
t('lists the endpoints once ({limit: 100}) and runs the check', async () => {
  calls.length = 0;
  stripeClient._setClientForTests(fakeStripe({ endpoints: [endpoint({ enabled_events: OLD_13 })] }));
  const r = await stripeClient.checkWebhookEndpoint({ url: URL_OK, events: ALL });
  assert.strictEqual(listCalls().length, 1);
  assert.deepStrictEqual(listCalls()[0].args, [{ limit: 100 }]);
  assert.strictEqual(r.checked, true);
  assert.deepStrictEqual(r.missing, ['invoice.payment_action_required', 'refund.updated', 'refund.failed']);
  assert.strictEqual(r.problems.length, 1);
});
t('a list that fails is a warning, never a problem; a key that may not read endpoints says so', async () => {
  stripeClient._setClientForTests(fakeStripe({ listError: Object.assign(new Error('Could not connect'), { type: 'StripeConnectionError' }) }));
  const r = await stripeClient.checkWebhookEndpoint({ url: URL_OK, events: ALL });
  assert.deepStrictEqual([r.checked, r.problems, r.missing], [false, [], []]);
  assert.strictEqual(r.warnings.length, 1);
  assert.ok(r.warnings[0].startsWith('Could not check the webhook endpoint (Could not reach Stripe).'), r.warnings[0]);
  stripeClient._setClientForTests(fakeStripe({ listError: Object.assign(new Error('The provided key does not have the required permissions'), { type: 'StripePermissionError' }) }));
  const p = await stripeClient.checkWebhookEndpoint({ url: URL_OK, events: ALL });
  assert.ok(p.warnings[0].includes('this Stripe key may not read webhook endpoints'), p.warnings[0]);
  stripeClient._setClientForTests(fakeStripe({ listError: new Error('boom sk_live_abcdef123456') }));
  const k = await stripeClient.checkWebhookEndpoint({ url: URL_OK, events: ALL });
  assert.ok(!/sk_live_/.test(k.warnings[0]) && k.warnings[0].includes('[redacted]'), 'a key-shaped string is never shown');
});
t('an APP_URL that is not https is not checked (Stripe cannot reach it): a warning, no Stripe call', async () => {
  calls.length = 0;
  stripeClient._setClientForTests(fakeStripe({ endpoints: [] }));
  const r = await stripeClient.checkWebhookEndpoint({ url: 'http://localhost:4000/api/webhooks/stripe', events: ALL });
  assert.deepStrictEqual([r.checked, r.problems, listCalls().length], [false, [], 0]);
  assert.ok(/not a public https address/.test(r.warnings[0]) && /stripe listen --forward-to/.test(r.warnings[0]), r.warnings[0]);
});

// ---- the route ---------------------------------------------------------------------

group('POST /api/settings/test/stripe');
const state = { doc: null, saves: 0 };
const savedGetSingleton = Setting.getSingleton;
let server = null;
function post(path) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from('{}');
    const req = http.request(
      { port: server.address().port, path: `/api/settings${path}`, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': body.length } },
      (res) => {
        let data = '';
        res.on('data', (d) => (data += d));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

t('setup: the settings router as an admin, a stubbed Setting, APP_URL https', async () => {
  env.appUrl = 'https://alarm.example.com';
  state.doc = new Setting({});
  state.doc.save = async () => {
    state.saves += 1;
    return state.doc;
  };
  Setting.getSingleton = async () => state.doc;
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = { id: 'u-admin', username: 'admin', role: 'admin', admin: true, modules: { appointments: 'manager', monitoring: 'manager' } };
    next();
  });
  app.use('/api/settings', settingsRouter);
  server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
});
t('the old 13-event endpoint fails the test: the 3 missing events are a problem, the catalog still matches', async () => {
  stripeClient._setClientForTests(fakeStripe({ endpoints: [endpoint({ enabled_events: OLD_13 })] }));
  const r = await post('/test/stripe');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.ok, false);
  assert.strictEqual(r.body.catalogOk, true, 'the prices matched');
  assert.deepStrictEqual(r.body.webhook.missing, ['invoice.payment_action_required', 'refund.updated', 'refund.failed']);
  assert.strictEqual(r.body.problems.length, 1);
  assert.ok(r.body.problems[0].includes('invoice.payment_action_required, refund.updated, refund.failed'));
  assert.ok(r.body.message.startsWith('Connected (test mode); catalog matches; the webhook endpoint does not send 3 events'), r.body.message);
  assert.deepStrictEqual(r.body.warnings, []);
  const h = state.doc.stripeHealth;
  assert.strictEqual(h.ok, false, 'Last check and the Dashboard show the problem');
  assert.strictEqual(h.message, r.body.message);
  assert.ok(h.checkedAt instanceof Date);
  // The real Setting document, with whatever its schema keeps: "Prices match"
  // stays on when only the webhook endpoint failed.
  assert.strictEqual(settingsRouter.lastCatalogOk(h), true, '"Prices match" after a webhook-only failure');
});
t("an endpoint with '*' or every event passes, and says the endpoint was checked", async () => {
  for (const events of [['*'], ALL]) {
    stripeClient._setClientForTests(fakeStripe({ endpoints: [endpoint({ enabled_events: events })] }));
    const r = await post('/test/stripe');
    assert.deepStrictEqual([r.status, r.body.ok, r.body.problems, r.body.warnings], [200, true, [], []], String(events));
    assert.strictEqual(r.body.message, 'Connected (test mode); catalog matches; the webhook endpoint sends every event the app needs');
    assert.strictEqual(state.doc.stripeHealth.ok, true);
    assert.strictEqual(settingsRouter.lastCatalogOk(state.doc.stripeHealth), true);
  }
});
t('no endpoint for APP_URL: the test fails and says so', async () => {
  stripeClient._setClientForTests(fakeStripe({ endpoints: [endpoint({ url: 'https://old.example.com/api/webhooks/stripe' })] }));
  const r = await post('/test/stripe');
  assert.strictEqual(r.body.ok, false);
  assert.ok(r.body.problems[0].startsWith(`Stripe has no webhook endpoint for ${URL_OK} in test mode.`), r.body.problems[0]);
  assert.ok(r.body.message.endsWith(`Stripe has no webhook endpoint for ${URL_OK} in test mode`), r.body.message);
});
t('a list failure is a warning only: the test passes on the key and the catalog', async () => {
  stripeClient._setClientForTests(fakeStripe({ listError: Object.assign(new Error('timeout'), { type: 'StripeConnectionError' }) }));
  const r = await post('/test/stripe');
  assert.deepStrictEqual([r.body.ok, r.body.problems], [true, []]);
  assert.strictEqual(r.body.warnings.length, 1);
  assert.ok(r.body.warnings[0].startsWith('Could not check the webhook endpoint'), r.body.warnings[0]);
  assert.strictEqual(r.body.message, 'Connected (test mode); catalog matches', 'nothing claimed about the endpoint');
  assert.strictEqual(state.doc.stripeHealth.ok, true);
});
t('a catalog problem and a webhook problem are both listed', async () => {
  stripeClient._setClientForTests(fakeStripe({ endpoints: [endpoint({ enabled_events: OLD_13 })], rate: goodRate({ percentage: 15 }) }));
  const r = await post('/test/stripe');
  assert.deepStrictEqual([r.body.ok, r.body.catalogOk], [false, false]);
  assert.strictEqual(r.body.problems.length, 2);
  assert.ok(/expected 13%/.test(r.body.problems[0]), r.body.problems[0]);
  assert.ok(/refund\.failed/.test(r.body.problems[1]), r.body.problems[1]);
  assert.strictEqual(settingsRouter.lastCatalogOk(state.doc.stripeHealth), false, '"Prices match" is off: the catalog failed');
});
t('a refused key: the endpoints are not listed (the key would be refused again)', async () => {
  calls.length = 0;
  const refused = Object.assign(new Error('Invalid API Key provided'), { type: 'StripeAuthenticationError' });
  stripeClient._setClientForTests({
    ...fakeStripe({ endpoints: [] }),
    prices: { list: async () => { throw refused; }, retrieve: async () => { throw refused; } },
  });
  const r = await post('/test/stripe');
  assert.deepStrictEqual([r.status, r.body.ok, r.body.webhook, listCalls().length], [200, false, null, 0]);
  assert.strictEqual(r.body.message, 'Stripe rejected the API key (check STRIPE_SECRET_KEY)');
  assert.strictEqual(settingsRouter.lastCatalogOk(state.doc.stripeHealth), false);
});
t('Stripe not configured: 200, nothing listed', async () => {
  calls.length = 0;
  env.stripe.configured = false;
  try {
    const r = await post('/test/stripe');
    assert.deepStrictEqual([r.status, r.body.ok, r.body.message, r.body.webhook, listCalls().length], [200, false, 'Stripe not configured', null, 0]);
  } finally {
    env.stripe.configured = true;
  }
});

group('the stored result and "Prices match"');
t('lastCatalogOk: the catalog result when stored, else the whole answer or the message', () => {
  assert.strictEqual(settingsRouter.lastCatalogOk(null), false);
  assert.strictEqual(settingsRouter.lastCatalogOk({ ok: true }), true, 'a record from before, or from Sync prices');
  assert.strictEqual(settingsRouter.lastCatalogOk({ ok: false }), false);
  assert.strictEqual(settingsRouter.lastCatalogOk({ ok: false, catalogOk: true }), true, 'failed for the webhook alone: the prices still match');
  assert.strictEqual(settingsRouter.lastCatalogOk({ ok: false, catalogOk: false }), false);
  assert.strictEqual(settingsRouter.lastCatalogOk({ ok: false, catalogOk: null }), false, 'the schema default');
  // No stored field (the schema drops it, or an older record): the message
  // tells, since both writers say "catalog matches" exactly when it matched.
  const webhookOnly = 'Connected (live mode); catalog matches; the webhook endpoint does not send 3 events the app needs (refund.failed)';
  assert.strictEqual(settingsRouter.lastCatalogOk({ ok: false, message: webhookOnly }), true, 'failed for the webhook alone');
  assert.strictEqual(settingsRouter.lastCatalogOk({ ok: false, catalogOk: null, message: webhookOnly }), true, 'schema default with that message');
  for (const message of [
    'Connected (live mode) but the catalog does not match: Basic plan: no Stripe price',
    'Catalog does not match: tax rate 15%',
    'Stripe rejected the API key (check STRIPE_SECRET_KEY)',
    'Stripe not configured',
    '',
  ]) {
    assert.strictEqual(settingsRouter.lastCatalogOk({ ok: false, message }), false, message);
  }
});
t('stripeTestResult: no webhook check leaves the answer as it was', () => {
  const v = { ok: true, message: 'Connected (live mode); catalog matches', mode: 'live', catalogOk: true, problems: [] };
  assert.deepStrictEqual(settingsRouter.stripeTestResult(v, null), { ...v, warnings: [], webhook: null });
});

t('teardown', async () => {
  Setting.getSingleton = savedGetSingleton;
  stripeClient._setClientForTests(null);
  Object.assign(env.stripe, savedStripe);
  env.appUrl = savedAppUrl;
  pricing.resetToDefaults();
  await new Promise((resolve) => server.close(resolve));
});

module.exports = done();
