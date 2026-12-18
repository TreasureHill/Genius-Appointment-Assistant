/**
 * DocuSign track: signer list, envelope definition (tabs, radio group,
 * Connect eventNotification), the REST client (JWT grant, token cache,
 * consent / anchor error mapping, batching, downloads) with a fake HTTP
 * transport, the envelope sync planner and the sync / completion flows with
 * stubbed models. The foundation's pure helpers (HMAC, payload, package
 * extraction) get extra fixture-based cases here. No DB, no network.
 */
const assert = require('assert');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const jwt = require('jsonwebtoken');
const { t, group, done } = require('./contractHarness')(__filename);

const env = require('../../config/env');
const signers = require('../contracts/signers');
const docusign = require('../contracts/docusign');
const envelopeSync = require('../contracts/envelopeSync');
const eventLogger = require('../contracts/eventLogger');
const portalTokens = require('../contracts/portalTokens');
const emails = require('../contracts/emails');
const AlarmContract = require('../../models/AlarmContract');
const ContractDocument = require('../../models/ContractDocument');
const Setting = require('../../models/Setting');

const fixture = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'docusign', name), 'utf8'));

// ---------------------------------------------------------------------------
// Stub helpers: every stub is undone after its test, so the other contract
// test files (same process) see the real modules.
// ---------------------------------------------------------------------------
const originals = [];
function stub(obj, key, fn) {
  originals.push([obj, key, Object.prototype.hasOwnProperty.call(obj, key), obj[key]]);
  obj[key] = fn;
}
function restoreAll() {
  while (originals.length) {
    const [obj, key, had, val] = originals.pop();
    if (had) obj[key] = val;
    else delete obj[key];
  }
}
// A mongoose-query look-alike: chainable and awaitable, .lean() resolves.
function q(value) {
  const p = Promise.resolve(value);
  const chain = {
    select: () => chain,
    sort: () => chain,
    limit: () => chain,
    lean: () => p,
    then: (a, b) => p.then(a, b),
  };
  return chain;
}
async function withStubs(fn) {
  try {
    await fn();
  } finally {
    restoreAll();
    docusign.__setHttp(null);
  }
}

const P = (name, email, extra = {}) => ({ role: 'buyer', name, email, signs: true, ...extra });

// ===========================================================================
group('buildSigners');

t('one buyer → recipient 1 owns the package group, remote has no clientUserId', () => {
  const s = signers.buildSigners([P('Jane Doe', 'Jane@Example.com')]);
  assert.strictEqual(s.length, 1);
  assert.strictEqual(s[0].recipientId, '1');
  assert.strictEqual(s[0].routingOrder, 1);
  assert.strictEqual(s[0].email, 'jane@example.com');
  assert.strictEqual(s[0].ownsPackage, true);
  assert.strictEqual(s[0].clientUserId, null);
  assert.deepStrictEqual(s[0].anchors, { signHere: '\\gsig1\\', fullName: '\\gnam1\\', dateSigned: '\\gdat1\\' });
});

t('three buyers → sequential routing 1..3, only the first owns the package', () => {
  const s = signers.buildSigners([P('A', 'a@x.com'), P('B', 'b@x.com', { role: 'coBuyer' }), P('C', 'c@x.com', { role: 'thirdBuyer' })]);
  assert.deepStrictEqual(s.map((x) => x.routingOrder), [1, 2, 3]);
  assert.deepStrictEqual(s.map((x) => x.recipientId), ['1', '2', '3']);
  assert.deepStrictEqual(s.map((x) => x.ownsPackage), [true, false, false]);
  assert.strictEqual(s[2].anchors.signHere, '\\gsig3\\');
  assert.strictEqual(s[2].role, 'thirdBuyer');
});

t('a couple sharing one inbox both sign; the same person twice is deduped', () => {
  const s = signers.buildSigners([
    P('Jane Example', 'home@x.com'),
    P('John Example', 'HOME@x.com'),
    P('  jane   example ', 'home@x.com'),
  ]);
  assert.strictEqual(s.length, 2);
  assert.deepStrictEqual(s.map((x) => x.name), ['Jane Example', 'John Example']);
  assert.strictEqual(s[1].email, 'home@x.com');
});

t('primary buyer without an email → the next buyer becomes recipient 1', () => {
  const s = signers.buildSigners([P('No Email', ''), P('Second', 'second@x.com')]);
  assert.strictEqual(s.length, 1);
  assert.strictEqual(s[0].recipientId, '1');
  assert.strictEqual(s[0].purchaserIndex, 1);
  assert.strictEqual(s[0].ownsPackage, true);
});

t('opted-out (marketing) buyers still sign; signs:false buyers do not', () => {
  const s = signers.buildSigners([P('A', 'a@x.com', { optedOut: true }), P('B', 'b@x.com', { signs: false })]);
  assert.deepStrictEqual(s.map((x) => x.name), ['A']);
});

t('in_person → clientUserId "<contractId>-<n>"', () => {
  const s = signers.buildSigners([P('A', 'a@x.com'), P('B', 'b@x.com')], { mode: 'in_person', contractId: 'c123' });
  assert.deepStrictEqual(s.map((x) => x.clientUserId), ['c123-1', 'c123-2']);
});

t('nobody can sign → no_signer_email', () => {
  for (const list of [[], [P('A', '')], [P('A', 'not-an-email')], [P('A', 'a@x.com', { signs: false })], null]) {
    assert.throws(() => signers.buildSigners(list), (e) => e.code === 'no_signer_email' && e.status === 400);
  }
});

t('signerKey: case and whitespace insensitive', () => {
  assert.strictEqual(signers.signerKey({ email: ' A@X.com ', name: 'Jane  DOE' }), 'a@x.com|jane doe');
});

// ===========================================================================
group('buildEventNotification / buildEnvelopeDefinition');

// A lot client with the two-row price table the agreement PDF printed: two
// rows = a plan to choose, so recipient 1 gets one radio per row.
const PRICE_ROWS = [
  { package: 'basic', label: 'Basic monitoring', unitCents: 2500, taxBps: 1300, taxCents: 325, totalCents: 2825 },
  { package: 'smart', label: 'Smart monitoring', unitCents: 3500, taxBps: 1300, taxCents: 455, totalCents: 3955 },
];
const contract = {
  _id: '6560a0000000000000000001',
  number: 'GA-2026-00006',
  clientType: 'lot',
  property: { projectName: 'Example Heights', lotNumber: '0006' },
  priceTable: PRICE_ROWS,
};
// A fictional brand: the subject and the carbon copy are named after it.
const BRAND = { alarm: { brand: { companyName: 'Acme Alarms' } } };

t('eventNotification is JSON SIM with includeData inside eventData and no legacy arrays', () => {
  const n = docusign.buildEventNotification('https://app.example.com/api/webhooks/docusign');
  assert.strictEqual(n.url, 'https://app.example.com/api/webhooks/docusign');
  assert.strictEqual(n.deliveryMode, 'SIM');
  assert.strictEqual(n.includeHMAC, 'true');
  assert.strictEqual(n.requireAcknowledgment, 'true');
  assert.deepStrictEqual(n.eventData, { version: 'restv2.1', format: 'json', includeData: ['recipients', 'tabs', 'custom_fields'] });
  assert.ok(n.events.includes('envelope-completed') && n.events.includes('recipient-completed'));
  assert.strictEqual(n.includeData, undefined);
  assert.strictEqual(n.envelopeEvents, undefined);
  assert.strictEqual(n.recipientEvents, undefined);
});

t('default URL is APP_URL + /api/webhooks/docusign', () => {
  assert.strictEqual(docusign.buildEventNotification().url, `${env.appUrl}/api/webhooks/docusign`);
});

function definition(opts = {}) {
  const list = signers.buildSigners([P('Jane Example', 'home@x.com'), P('John Example', 'home@x.com')], opts);
  return docusign.buildEnvelopeDefinition({
    contract: opts.contract || contract,
    pdf: Buffer.from('%PDF-1.3 test'),
    signers: list,
    ccEmail: opts.cc,
    priceTable: opts.priceTable,
    setting: 'setting' in opts ? opts.setting : BRAND,
  });
}

t('envelope: sent, one PDF document, contractId custom field, subject ≤ 100', () => {
  const d = definition();
  assert.strictEqual(d.status, 'sent');
  assert.strictEqual(d.documents.length, 1);
  assert.strictEqual(d.documents[0].documentId, '1');
  assert.strictEqual(Buffer.from(d.documents[0].documentBase64, 'base64').toString(), '%PDF-1.3 test');
  assert.strictEqual(d.emailSubject, 'Acme Alarms alarm monitoring agreement – Lot 0006, Example Heights');
  assert.ok(d.emailBlurb.startsWith('Please review your Acme Alarms alarm monitoring agreement, choose your monitoring plan and sign it.'));
  assert.ok(d.emailBlurb.endsWith('If anything is wrong, do not sign — reply to this email.'));
  const f = d.customFields.textCustomFields.find((x) => x.name === 'contractId');
  assert.strictEqual(f.value, contract._id);
  assert.strictEqual(f.show, 'false');
  const long = docusign.buildEnvelopeDefinition({
    contract: { ...contract, property: { projectName: 'X'.repeat(200), lotNumber: '1' } },
    pdf: Buffer.alloc(1),
    signers: signers.buildSigners([P('A', 'a@x.com')]),
  });
  assert.ok(long.emailSubject.length <= 100);
});

t('signers: sequential string routing, anchors fail loudly, radio group on recipient 1 only', () => {
  const d = definition();
  const [s1, s2] = d.recipients.signers;
  assert.strictEqual(s1.routingOrder, '1');
  assert.strictEqual(s2.routingOrder, '2');
  assert.strictEqual(s1.email, s2.email); // shared inbox, two signers
  for (const s of [s1, s2]) {
    for (const k of ['signHereTabs', 'fullNameTabs', 'dateSignedTabs']) {
      const tab = s.tabs[k][0];
      assert.strictEqual(tab.anchorIgnoreIfNotPresent, 'false');
      assert.strictEqual(tab.anchorUnits, 'pixels');
      assert.strictEqual(tab.anchorMatchWholeWord, 'true');
      assert.ok('anchorXOffset' in tab && 'anchorYOffset' in tab);
    }
  }
  assert.strictEqual(s1.tabs.signHereTabs[0].anchorString, '\\gsig1\\');
  assert.strictEqual(s2.tabs.dateSignedTabs[0].anchorString, '\\gdat2\\');
  assert.strictEqual(s2.tabs.radioGroupTabs, undefined);
  assert.strictEqual(s1.clientUserId, undefined);

  const g = s1.tabs.radioGroupTabs;
  assert.strictEqual(g.length, 1);
  assert.strictEqual(g[0].groupName, 'monitoringPackage');
  assert.strictEqual(g[0].shared, 'false');
  assert.strictEqual(g[0].required, undefined); // required lives on each radio
  assert.deepStrictEqual(g[0].radios.map((r) => r.value), ['basic', 'smart']);
  for (const r of g[0].radios) {
    assert.strictEqual(r.required, 'true');
    assert.strictEqual(r.anchorIgnoreIfNotPresent, 'false');
    assert.strictEqual(r.anchorUnits, 'pixels');
    assert.strictEqual(r.selected, undefined); // nothing preselected
  }
  // Radio n sits on the PDF's plan anchor n (agreementPdf.planAnchor).
  assert.deepStrictEqual(g[0].radios.map((r) => r.anchorString), ['\\gpk1\\', '\\gpk2\\']);
  assert.deepStrictEqual(g[0].radios.map((r) => r.anchorString), [signers.ANCHORS.packageFor(1), signers.ANCHORS.packageFor(2)]);
});

t('a custom plan row gets a radio like a catalog row; one row (a fixed plan) gets no radios', () => {
  const custom = definition({ priceTable: [PRICE_ROWS[0], { ...PRICE_ROWS[1], package: 'c_gold01', label: 'Gold' }] });
  const radios = custom.recipients.signers[0].tabs.radioGroupTabs[0].radios;
  assert.deepStrictEqual(radios.map((r) => [r.value, r.anchorString]), [
    ['basic', '\\gpk1\\'],
    ['c_gold01', '\\gpk2\\'],
  ]);
  const fixed = definition({ priceTable: [PRICE_ROWS[0]] });
  for (const s of fixed.recipients.signers) assert.strictEqual(s.tabs.radioGroupTabs, undefined);
  // No plan to choose → the blurb does not ask for one.
  assert.ok(fixed.emailBlurb.startsWith('Please review your Acme Alarms alarm monitoring agreement and sign it.'));
});

t('subject and blurb from Settings with {{company}} / {{property}}; a custom client is named by its address', () => {
  const setting = {
    alarm: {
      brand: { companyName: 'Acme Alarms' },
      docusignSubject: '{{company}}: your agreement for {{property}} {{unknown}}',
      docusignBlurb: 'Hello from {{company}}.',
    },
  };
  const d = definition({ setting });
  assert.strictEqual(d.emailSubject, 'Acme Alarms: your agreement for Lot 0006, Example Heights');
  assert.strictEqual(d.emailBlurb, 'Hello from Acme Alarms. If anything is wrong, do not sign — reply to this email.');
  const customClient = { ...contract, clientType: 'custom', property: { address: '1 Example Street', city: 'Toronto' } };
  assert.strictEqual(definition({ contract: customClient }).emailSubject, 'Acme Alarms alarm monitoring agreement – 1 Example Street, Toronto');
});

t('in_person signers carry clientUserId', () => {
  const d = definition({ mode: 'in_person', contractId: contract._id });
  assert.deepStrictEqual(d.recipients.signers.map((s) => s.clientUserId), [`${contract._id}-1`, `${contract._id}-2`]);
});

t('ccEmail → one carbon copy routed last; none without it', () => {
  const d = definition({ cc: 'Contracts@Example.com' });
  assert.deepStrictEqual(d.recipients.carbonCopies, [
    { email: 'contracts@example.com', name: 'Acme Alarms', recipientId: '100', routingOrder: '3' },
  ]);
  assert.deepStrictEqual(definition().recipients.carbonCopies, []);
});

t('eventNotification only when Connect is enabled', async () => {
  const was = env.docusign.connectEnabled;
  try {
    env.docusign.connectEnabled = false;
    assert.strictEqual(definition().eventNotification, undefined);
    env.docusign.connectEnabled = true;
    assert.strictEqual(definition().eventNotification.deliveryMode, 'SIM');
  } finally {
    env.docusign.connectEnabled = was;
  }
});

// ===========================================================================
group('REST client (fake transport)');

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

// Configure env.docusign for one test; restored by withStubs via stub().
function configure(extra = {}) {
  const d = env.docusign;
  const set = {
    configured: true,
    dispatchable: true,
    integrationKey: 'ik-1',
    userId: 'user-0000',
    accountId: '',
    privateKey,
    authHost: 'account-d.docusign.com',
    consentUrl: 'https://account-d.docusign.com/oauth/auth?client_id=ik-1',
    ...extra,
  };
  for (const [k, v] of Object.entries(set)) stub(d, k, v);
}

// A tiny router over (method url) → handler(config). Records every call.
function fakeHttp(routes) {
  const calls = [];
  const fn = async (config) => {
    calls.push(config);
    const key = `${config.method.toUpperCase()} ${config.url}`;
    const h = routes[key] || Object.entries(routes).find(([k]) => k.endsWith('*') && key.startsWith(k.slice(0, -1)))?.[1];
    if (!h) throw Object.assign(new Error(`no route ${key}`), { response: { status: 404, data: { errorCode: 'NOT_FOUND' } } });
    return h(config, calls);
  };
  docusign.__setHttp(fn);
  return calls;
}
const ok = (data) => async () => ({ status: 200, data });
const fail = (status, data) => async () => {
  const e = new Error(`Request failed with status code ${status}`);
  e.isAxiosError = true;
  e.code = 'ERR_BAD_REQUEST';
  e.status = status;
  e.response = { status, data };
  throw e;
};
const TOKEN = 'POST https://account-d.docusign.com/oauth/token';
const USERINFO = 'GET https://account-d.docusign.com/oauth/userinfo';
const BASE = 'https://ca.docusign.net/restapi/v2.1/accounts/acc-0000';

t('not configured → not_configured, verifyDocusign never throws', async () => {
  await withStubs(async () => {
    stub(env.docusign, 'configured', false);
    await assert.rejects(docusign.getAccessToken(), (e) => e.code === 'not_configured' && e.status === 503);
    await assert.rejects(docusign.getEnvelope('x'), (e) => e.code === 'not_configured');
    const v = await docusign.verifyDocusign();
    assert.strictEqual(v.ok, false);
  });
});

t('JWT grant: RS256 assertion with iss/sub/aud/scope; token cached across calls', async () => {
  await withStubs(async () => {
    configure();
    const calls = fakeHttp({
      [TOKEN]: async (config) => {
        const assertion = new URLSearchParams(config.data).get('assertion');
        const claims = jwt.verify(assertion, publicKey, { algorithms: ['RS256'] });
        assert.strictEqual(claims.iss, 'ik-1');
        assert.strictEqual(claims.sub, 'user-0000');
        assert.strictEqual(claims.aud, 'account-d.docusign.com');
        assert.strictEqual(claims.scope, 'signature impersonation');
        assert.strictEqual(new URLSearchParams(config.data).get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
        return { data: { access_token: 'tok-1', expires_in: 3600 } };
      },
      [USERINFO]: ok(fixture('userinfo.json')),
      [`GET ${BASE}/envelopes/env-0001`]: ok(fixture('envelope-completed.json')),
    });
    const [a, b] = await Promise.all([docusign.getAccessToken(), docusign.getAccessToken()]);
    assert.strictEqual(a, 'tok-1');
    assert.strictEqual(b, 'tok-1');
    await docusign.getEnvelope('env-0001');
    await docusign.getEnvelope('env-0001');
    assert.strictEqual(calls.filter((c) => c.url.endsWith('/oauth/token')).length, 1);
    assert.strictEqual(calls.filter((c) => c.url.endsWith('/oauth/userinfo')).length, 1);
    const api = calls.find((c) => c.url.startsWith(BASE));
    assert.strictEqual(api.headers.Authorization, 'Bearer tok-1');
  });
});

t('userinfo: default account and its regional base_uri; DOCUSIGN_ACCOUNT_ID honoured or rejected', async () => {
  await withStubs(async () => {
    configure();
    fakeHttp({ [TOKEN]: ok({ access_token: 't', expires_in: 3600 }), [USERINFO]: ok(fixture('userinfo.json')) });
    const a = await docusign.getAccount();
    assert.deepStrictEqual(a, {
      accountId: 'acc-0000',
      accountName: 'Acme Alarms Ltd.',
      baseUri: 'https://ca.docusign.net',
      basePath: BASE,
    });
  });
  await withStubs(async () => {
    configure({ accountId: 'acc-other' });
    fakeHttp({ [TOKEN]: ok({ access_token: 't', expires_in: 3600 }), [USERINFO]: ok(fixture('userinfo.json')) });
    assert.strictEqual((await docusign.getAccount()).baseUri, 'https://na3.docusign.net');
  });
  await withStubs(async () => {
    configure({ accountId: 'acc-missing' });
    fakeHttp({ [TOKEN]: ok({ access_token: 't', expires_in: 3600 }), [USERINFO]: ok(fixture('userinfo.json')) });
    await assert.rejects(docusign.getAccount(), (e) => e.code === 'docusign_auth_failed');
  });
});

t('consent_required → docusign_consent_required with consentUrl; verifyDocusign reports it', async () => {
  await withStubs(async () => {
    configure();
    fakeHttp({ [TOKEN]: fail(400, { error: 'consent_required' }) });
    await assert.rejects(
      docusign.getAccessToken(),
      (e) => e.code === 'docusign_consent_required' && e.consentUrl === env.docusign.consentUrl && e.status === 409
    );
    const v = await docusign.verifyDocusign();
    assert.strictEqual(v.ok, false);
    assert.strictEqual(v.consentUrl, env.docusign.consentUrl);
  });
});

t('other grant failures → docusign_auth_failed without leaking the key', async () => {
  await withStubs(async () => {
    configure();
    fakeHttp({ [TOKEN]: fail(400, { error: 'invalid_grant', error_description: 'no_valid_keys_or_signatures' }) });
    await assert.rejects(docusign.getAccessToken(), (e) => e.code === 'docusign_auth_failed' && /invalid_grant/.test(e.message));
  });
  await withStubs(async () => {
    configure({ privateKey: 'not a pem' });
    fakeHttp({});
    await assert.rejects(
      docusign.getAccessToken(),
      (e) => e.code === 'docusign_auth_failed' && !e.message.includes('not a pem')
    );
  });
});

t('verifyDocusign ok → account name and base URI', async () => {
  await withStubs(async () => {
    configure();
    fakeHttp({ [TOKEN]: ok({ access_token: 't', expires_in: 3600 }), [USERINFO]: ok(fixture('userinfo.json')) });
    const v = await docusign.verifyDocusign();
    assert.strictEqual(v.ok, true);
    assert.strictEqual(v.accountId, 'acc-0000');
    assert.ok(v.message.includes('Acme Alarms Ltd.'));
  });
});

t('a 401 on an API call refreshes the token once', async () => {
  await withStubs(async () => {
    configure();
    let n = 0;
    let first = true;
    const calls = fakeHttp({
      [TOKEN]: async () => ({ data: { access_token: `tok-${++n}`, expires_in: 3600 } }),
      [USERINFO]: ok(fixture('userinfo.json')),
      [`GET ${BASE}/envelopes/env-0001`]: async (config) => {
        if (first) {
          first = false;
          return fail(401, { errorCode: 'AUTHORIZATION_INVALID_TOKEN' })();
        }
        assert.strictEqual(config.headers.Authorization, 'Bearer tok-2');
        return { data: { status: 'sent' } };
      },
    });
    const e = await docusign.getEnvelope('env-0001');
    assert.strictEqual(e.status, 'sent');
    assert.strictEqual(calls.filter((c) => c.url.endsWith('/oauth/token')).length, 2);
  });
});

function apiRoutes(extra) {
  return { [TOKEN]: ok({ access_token: 't', expires_in: 3600 }), [USERINFO]: ok(fixture('userinfo.json')), ...extra };
}

t('createEnvelope posts the definition; anchor errors → anchor_missing; others → envelope_failed', async () => {
  const list = signers.buildSigners([P('A', 'a@x.com')]);
  await withStubs(async () => {
    configure();
    const calls = fakeHttp(
      apiRoutes({ [`POST ${BASE}/envelopes`]: ok({ envelopeId: 'env-9', status: 'sent', statusDateTime: '2026-11-01T14:00:00Z' }) })
    );
    const r = await docusign.createEnvelope({ contract, pdf: Buffer.from('%PDF'), signers: list });
    assert.deepStrictEqual(r, { envelopeId: 'env-9', status: 'sent', statusDateTime: '2026-11-01T14:00:00Z' });
    const post = calls.find((c) => c.method === 'post' && c.url === `${BASE}/envelopes`);
    assert.strictEqual(post.data.status, 'sent');
    assert.strictEqual(post.data.recipients.signers[0].tabs.radioGroupTabs[0].groupName, 'monitoringPackage');
  });
  await withStubs(async () => {
    configure();
    fakeHttp(apiRoutes({ [`POST ${BASE}/envelopes`]: fail(400, { errorCode: 'ANCHOR_TAB_STRING_NOT_FOUND', message: 'x' }) }));
    await assert.rejects(docusign.createEnvelope({ contract, pdf: Buffer.from('%PDF'), signers: list }), (e) => e.code === 'anchor_missing');
  });
  await withStubs(async () => {
    configure();
    fakeHttp(apiRoutes({ [`POST ${BASE}/envelopes`]: fail(400, { errorCode: 'INVALID_EMAIL_ADDRESS_FOR_RECIPIENT', message: 'bad' }) }));
    await assert.rejects(
      docusign.createEnvelope({ contract, pdf: Buffer.from('%PDF'), signers: list }),
      (e) => e.code === 'envelope_failed' && /INVALID_EMAIL/.test(e.message)
    );
  });
});

t('recipients include tabs; form data; documents as Buffers with certificate=false on combined', async () => {
  await withStubs(async () => {
    configure();
    const calls = fakeHttp(
      apiRoutes({
        [`GET ${BASE}/envelopes/env-0001/recipients`]: ok(fixture('recipients-completed-smart.json')),
        [`GET ${BASE}/envelopes/env-0001/form_data`]: ok(fixture('form-data-basic.json')),
        [`GET ${BASE}/envelopes/env-0001/documents/combined`]: async () => ({ data: Buffer.from('%PDF-signed').buffer }),
        [`GET ${BASE}/envelopes/env-0001/documents/certificate`]: async () => ({ data: Buffer.from('%PDF-cert') }),
      })
    );
    const r = await docusign.getRecipientsWithTabs('env-0001');
    assert.strictEqual(r.signers.length, 2);
    assert.strictEqual(r.carbonCopies.length, 1);
    assert.strictEqual(calls.at(-1).params.include_tabs, 'true');
    const f = await docusign.getFormData('env-0001');
    assert.strictEqual(f.recipientFormData[0].formData[0].value, 'basic');
    const combined = await docusign.downloadCombined('env-0001');
    assert.ok(Buffer.isBuffer(combined));
    assert.strictEqual(calls.at(-1).params.certificate, 'false');
    assert.strictEqual(calls.at(-1).responseType, 'arraybuffer');
    const cert = await docusign.downloadCertificate('env-0001');
    assert.strictEqual(cert.toString(), '%PDF-cert');
  });
});

t('listStatusChanges batches 100 ids per call and normalises status', async () => {
  await withStubs(async () => {
    configure();
    const ids = Array.from({ length: 150 }, (_, i) => `env-${i}`);
    const calls = fakeHttp(
      apiRoutes({
        [`GET ${BASE}/envelopes`]: async (config) => ({
          data: {
            envelopes: config.params.envelope_ids
              .split(',')
              .slice(0, 1)
              .map((id) => ({ envelopeId: id, status: 'Completed', statusChangedDateTime: '2026-11-03T00:00:00Z' })),
          },
        }),
      })
    );
    const from = new Date('2026-10-01T00:00:00Z');
    const r = await docusign.listStatusChanges({ envelopeIds: [...ids, 'env-0'], fromDate: from });
    const list = calls.filter((c) => c.url === `${BASE}/envelopes`);
    assert.strictEqual(list.length, 2);
    assert.strictEqual(list[0].params.envelope_ids.split(',').length, 100);
    assert.strictEqual(list[1].params.envelope_ids.split(',').length, 50);
    assert.strictEqual(list[0].params.from_date, from.toISOString());
    assert.deepStrictEqual(r.map((x) => x.status), ['completed', 'completed']);
    assert.deepStrictEqual(await docusign.listStatusChanges({ envelopeIds: [] }), []);
  });
});

t('void, resend (only unfinished signers) and the recipient view', async () => {
  await withStubs(async () => {
    configure();
    const calls = fakeHttp(
      apiRoutes({
        [`PUT ${BASE}/envelopes/env-0001`]: ok({}),
        [`GET ${BASE}/envelopes/env-0001/recipients`]: ok(fixture('recipients-delivered.json')),
        [`PUT ${BASE}/envelopes/env-0001/recipients`]: ok({}),
        [`POST ${BASE}/envelopes/env-0001/views/recipient`]: ok({ url: 'https://demo.docusign.net/Signing/x' }),
      })
    );
    await docusign.voidEnvelope('env-0001', 'Wrong lot');
    assert.deepStrictEqual(calls.at(-1).data, { status: 'voided', voidedReason: 'Wrong lot' });
    await docusign.resendEnvelope('env-0001');
    const put = calls.at(-1);
    assert.strictEqual(put.params.resend_envelope, 'true');
    assert.deepStrictEqual(put.data.signers.map((s) => s.recipientId), ['2']);
    const v = await docusign.createRecipientView('env-0001', {
      recipientId: '1',
      name: 'Jane Example',
      email: 'home@example.com',
      clientUserId: 'c-1',
      returnUrl: 'https://app/contracts/c/signing-return',
    });
    assert.strictEqual(v.url, 'https://demo.docusign.net/Signing/x');
    assert.strictEqual(calls.at(-1).data.authenticationMethod, 'none');
    assert.strictEqual(calls.at(-1).data.userName, 'Jane Example');
    // An app-sent link proves the email ("email"); a staff countersignature
    // is behind the app login ("password"); anything else is "none".
    const view = (authenticationMethod) =>
      docusign.createRecipientView('env-0001', {
        recipientId: '1',
        name: 'Jane Example',
        email: 'home@example.com',
        clientUserId: 'c-1',
        returnUrl: 'x',
        authenticationMethod,
      });
    await view('email');
    assert.strictEqual(calls.at(-1).data.authenticationMethod, 'email');
    await view('password');
    assert.strictEqual(calls.at(-1).data.authenticationMethod, 'password');
    await view('sms');
    assert.strictEqual(calls.at(-1).data.authenticationMethod, 'none');
  });
});

t('updateSigner (R3-04): PUT /recipients with the same recipientId and clientUserId; a refusal in a 200 answer or an error status throws envelope_failed', async () => {
  await withStubs(async () => {
    configure();
    let answer = ok({ recipientUpdateResults: [{ recipientId: '3', errorDetails: { errorCode: 'SUCCESS', message: '' } }] });
    const calls = fakeHttp(apiRoutes({ [`PUT ${BASE}/envelopes/env-0001/recipients`]: (cfg, all) => answer(cfg, all) }));
    await docusign.updateSigner('env-0001', { recipientId: 3, name: 'Robin Example', email: 'robin@example.com', clientUserId: 'r3-c1' });
    const put = calls.at(-1);
    assert.strictEqual(put.method.toUpperCase(), 'PUT');
    assert.deepStrictEqual(put.data, { signers: [{ recipientId: '3', name: 'Robin Example', email: 'robin@example.com', clientUserId: 'r3-c1' }] });
    assert.strictEqual(put.params, undefined, 'no resend: an embedded signer is never emailed');
    answer = ok({ recipientUpdateResults: [{ recipientId: '3', errorDetails: { errorCode: 'RECIPIENT_UPDATE_FAILED', message: 'Recipient has already signed' } }] });
    await assert.rejects(
      docusign.updateSigner('env-0001', { recipientId: '3', name: 'R', email: 'r@x.com', clientUserId: 'r3-c1' }),
      (e) => e.code === 'envelope_failed' && /RECIPIENT_UPDATE_FAILED/.test(e.message) && e.docusignErrorCode === 'RECIPIENT_UPDATE_FAILED'
    );
    answer = fail(400, { errorCode: 'INVALID_REQUEST_PARAMETER', message: 'bad' });
    await assert.rejects(docusign.updateSigner('env-0001', { recipientId: '3', name: 'R', email: 'r@x.com', clientUserId: 'r3-c1' }), (e) => e.code === 'envelope_failed');
  });
});

t('recipient view out of sequence → not_your_turn', async () => {
  await withStubs(async () => {
    configure();
    fakeHttp(apiRoutes({ [`POST ${BASE}/envelopes/env-0001/views/recipient`]: fail(400, { errorCode: 'RECIPIENT_NOT_IN_SEQUENCE' }) }));
    await assert.rejects(
      docusign.createRecipientView('env-0001', { recipientId: '2', name: 'B', email: 'b@x.com', clientUserId: 'c-2', returnUrl: 'x' }),
      (e) => e.code === 'not_your_turn'
    );
  });
});

// ===========================================================================
group('Connect helpers with fixtures');

t('real-shaped Connect payload: HMAC over the raw bytes, stable eventId', () => {
  const raw = fs.readFileSync(path.join(__dirname, 'fixtures', 'docusign', 'connect-envelope-completed.json'));
  const sig = crypto.createHmac('sha256', 'secret-2').update(raw).digest('base64');
  const v = docusign.verifyConnectHmac({ rawBody: raw, headers: { 'X-DocuSign-Signature-1': sig }, keys: ['secret-1', 'secret-2'] });
  assert.deepStrictEqual(v, { ok: true, keyIndex: 1, header: 'X-DocuSign-Signature-1' });
  // A re-serialised body (different whitespace) must not verify.
  const reserialised = Buffer.from(JSON.stringify(JSON.parse(raw.toString())));
  assert.strictEqual(docusign.verifyConnectHmac({ rawBody: reserialised, headers: { 'X-DocuSign-Signature-1': sig }, keys: ['secret-2'] }).ok, false);
  const n = docusign.normaliseConnectPayload(JSON.parse(raw.toString()));
  assert.strictEqual(n.envelopeId, 'env-0001');
  assert.strictEqual(n.contractId, '6560a0000000000000000001');
  assert.strictEqual(n.status, 'completed');
  assert.strictEqual(n.eventId, docusign.normaliseConnectPayload(JSON.parse(raw.toString())).eventId);
});

t('extractPackageChoice on recipient fixtures', () => {
  assert.strictEqual(docusign.extractPackageChoice({ recipients: fixture('recipients-completed-smart.json') }).package, 'smart');
  const none = docusign.extractPackageChoice({ recipients: fixture('recipients-completed-none.json') });
  assert.deepStrictEqual(none, { package: null, source: null, raw: null });
  const fb = docusign.extractPackageChoice({
    recipients: fixture('recipients-completed-none.json'),
    formData: fixture('form-data-basic.json'),
  });
  assert.deepStrictEqual(fb, { package: 'basic', source: 'form_data', raw: 'basic' });
});

// ===========================================================================
group('planEnvelopeSync (pure)');

// A paper agreement is recorded with the details a direct agreement states
// (R6-02); the manual-signed route records who signed it for us as
// companySigner before the upload runs.
const PAPER_RECORDED = () => ({
  signingDetails: {
    place: 'Client home, Anytown',
    solicitedBy: 'No one (you contacted us first)',
    negotiatedBy: 'Sam Staff',
    concludedBy: '',
    representativeTitle: 'Sales representative',
    negotiatedInPerson: false,
  },
  companySigner: { name: 'Sam Staff', title: 'Sales representative', signStatus: 'signed', signedAt: new Date('2026-10-20T12:00:00Z') },
});

const sentContract = () => ({
  _id: 'c1',
  number: 'GA-2026-00006',
  lot: 'l1',
  project: 'p1',
  status: 'sent',
  signedAt: null,
  envelope: { id: 'env-0001', status: 'sent', sentAt: new Date('2026-11-01T14:00:00Z') },
  purchasers: [
    { name: 'Jane Example', email: 'home@example.com', recipientId: '1', signStatus: 'sent' },
    { name: 'John Example', email: 'home@example.com', recipientId: '2', signStatus: 'created' },
  ],
});

t('completed: advances, stamps completedAt + signedAt, both signers signed', () => {
  const p = envelopeSync.planEnvelopeSync(sentContract(), fixture('envelope-completed.json'), fixture('recipients-completed-smart.json'));
  assert.strictEqual(p.to, 'completed');
  assert.strictEqual(p.advance, true);
  assert.strictEqual(p.envelopeSet['envelope.status'], 'completed');
  assert.strictEqual(p.envelopeSet['envelope.completedAt'].toISOString(), '2026-11-03T15:04:00.000Z');
  assert.strictEqual(p.envelopeSet.signedAt.toISOString(), '2026-11-03T15:04:00.000Z');
  assert.strictEqual(p.envelopeSet['envelope.sentAt'], undefined); // already known
  assert.strictEqual(p.purchaserSet['purchasers.0.signStatus'], 'completed');
  assert.strictEqual(p.purchaserSet['purchasers.1.signStatus'], 'completed');
  assert.strictEqual(p.purchaserSet['purchasers.1.signedAt'].toISOString(), '2026-11-03T15:04:00.000Z');
  assert.deepStrictEqual(p.signerEvents.map((e) => e.index), [0, 1]);
});

t('never moves backwards: a stale "sent" read after completion changes nothing', () => {
  const c = sentContract();
  c.envelope.status = 'completed';
  c.purchasers.forEach((p) => {
    p.signStatus = 'completed';
  });
  const p = envelopeSync.planEnvelopeSync(c, { status: 'sent' }, fixture('recipients-delivered.json'));
  assert.strictEqual(p.advance, false);
  assert.deepStrictEqual(p.envelopeSet, {});
  assert.strictEqual(p.purchaserSet['purchasers.1.signStatus'], undefined);
  assert.deepStrictEqual(p.signerEvents, []);
});

t('declined: reason from the declining recipient; unknown statuses ignored', () => {
  const p = envelopeSync.planEnvelopeSync(
    sentContract(),
    { status: 'declined', declinedDateTime: '2026-11-02T10:00:00Z' },
    { signers: [{ recipientId: '1', status: 'declined', declinedReason: 'Wrong address' }] }
  );
  assert.strictEqual(p.envelopeSet['envelope.status'], 'declined');
  assert.strictEqual(p.envelopeSet['envelope.declinedReason'], 'Wrong address');
  assert.strictEqual(p.purchaserSet['purchasers.0.declinedReason'], 'Wrong address');
  const odd = envelopeSync.planEnvelopeSync(sentContract(), { status: 'processing' }, { signers: [] });
  assert.strictEqual(odd.to, null);
  assert.strictEqual(odd.advance, false);
});

t('signers matched by email+name when recipientId is missing', () => {
  const c = sentContract();
  c.purchasers.forEach((p) => {
    p.recipientId = '';
  });
  const p = envelopeSync.planEnvelopeSync(c, { status: 'delivered' }, fixture('recipients-delivered.json'));
  assert.strictEqual(p.purchaserSet['purchasers.0.signStatus'], 'completed');
  assert.strictEqual(p.purchaserSet['purchasers.1.signStatus'], 'sent');
});

// ===========================================================================
group('applyEnvelopeStatus / completeEnvelope (stubbed models)');

// Shared stub set for the flow tests. Returns the recorded calls.
function flowStubs({ contract: c, recipients = fixture('recipients-completed-smart.json'), claim = true, inviteResults = null }) {
  const rec = { updates: [], events: [], alerts: [], docs: [], invites: [], upserts: [], sends: [], tails: [], linked: [] };
  // documents.* written by the flow show up in the later re-read, as they
  // would in the database (the welcome waits for the stored signed PDF).
  const documents = { ...(c.documents || {}) };
  stub(AlarmContract, 'findOne', () => q(c));
  stub(AlarmContract, 'findById', () => q({ ...c, envelope: { ...c.envelope, status: 'completed' }, documents: { ...documents } }));
  stub(AlarmContract, 'findOneAndUpdate', (filter, update) => {
    rec.updates.push({ filter, update, op: 'findOneAndUpdate' });
    return q(claim ? { ...c, envelope: { ...c.envelope, status: 'completed' } } : null);
  });
  stub(AlarmContract, 'updateOne', async (filter, update) => {
    rec.updates.push({ filter, update, op: 'updateOne' });
    for (const [k, v] of Object.entries((update && update.$set) || {})) {
      if (k.startsWith('documents.')) documents[k.slice('documents.'.length)] = v;
    }
    return { modifiedCount: 1 };
  });
  stub(ContractDocument, 'findById', () => q({ data: Buffer.from('%PDF-signed'), contentType: 'application/pdf' }));
  // The alarm-account tail (contractDocuments, tested there), whether Alarm
  // Monitoring email can go out (DocuSign delivery unless a test says so)
  // and the portal re-link after a send.
  stub(envelopeSync._deps, 'onContractCompleted', async (id) => {
    rec.tails.push(String(id));
    return { ok: true };
  });
  stub(envelopeSync._deps, 'monitoringEmailConfigured', () => false);
  // Settings as on a fresh install (nothing published); a test that needs
  // others stubs getSingleton again after this.
  stub(Setting, 'getSingleton', async () => ({ alarm: {} }));
  stub(portalTokens, 'linkExistingUsers', async (x) => {
    rec.linked.push(x);
    return { linked: 0 };
  });
  stub(emails, 'sendContractEmail', async (a) => {
    rec.sends.push(a);
    return { ok: true, messageId: `msg-${rec.sends.length}` };
  });
  stub(AlarmContract, 'refreshStatus', async () => ({ from: 'sent', to: 'awaiting_payment', changed: true }));
  stub(ContractDocument, 'findOneAndUpdate', (filter, update) => {
    rec.docs.push({ filter, update });
    return q({ _id: `doc-${filter.kind}`, sha256: update.$set.sha256, size: update.$set.size });
  });
  stub(eventLogger, 'logContractEvent', async (ev) => {
    rec.events.push(ev);
    return {};
  });
  stub(emails, 'sendAdminAlert', async (a) => {
    rec.alerts.push(a);
    return { ok: true };
  });
  stub(portalTokens, 'upsertPortalUsersForContract', async (x) => {
    rec.upserts.push(x);
    return [];
  });
  stub(portalTokens, 'inviteContractUsers', async (x, o) => {
    rec.invites.push({ x, o });
    return { sent: 1, results: inviteResults || [] };
  });
  stub(docusign, 'getEnvelope', async () => fixture('envelope-completed.json'));
  stub(docusign, 'getRecipientsWithTabs', async () => recipients);
  stub(docusign, 'getFormData', async () => ({ formData: [], recipientFormData: [] }));
  stub(docusign, 'downloadCombined', async () => Buffer.from('%PDF-signed'));
  stub(docusign, 'downloadCertificate', async () => Buffer.from('%PDF-certificate'));
  return rec;
}

t('unknown envelope → ignored (Connect still gets a 200)', async () => {
  await withStubs(async () => {
    stub(AlarmContract, 'findOne', () => q(null));
    stub(docusign, 'getEnvelope', async () => {
      throw new Error('must not be called');
    });
    assert.deepStrictEqual(await envelopeSync.applyEnvelopeStatus('env-x', { actor: 'docusign' }), {
      ok: true,
      ignored: 'unknown_envelope',
    });
  });
});

t('completed envelope: CAS write, signer events, package smart, documents with sha256, portal users + welcome, milestone once', async () => {
  await withStubs(async () => {
    const rec = flowStubs({ contract: sentContract(), inviteResults: [{ email: 'home@example.com', ok: true, messageId: 'msg-w1' }] });
    const r = await envelopeSync.applyEnvelopeStatus('env-0001', { actor: 'docusign' });
    assert.deepStrictEqual(r, {
      ok: true,
      contractId: 'c1',
      envelopeStatus: 'completed',
      status: 'awaiting_payment',
      changed: true,
      signersChanged: true,
      completed: true,
    });
    const cas = rec.updates.find((u) => u.update.$set && u.update.$set['envelope.status'] === 'completed');
    assert.deepStrictEqual(cas.filter['envelope.status'], { $in: [null, 'created', 'sent', 'delivered'] });
    const claim = rec.updates.find((u) => u.op === 'findOneAndUpdate');
    assert.strictEqual(claim.filter['envelope.completionDoneAt'], null);
    assert.ok(claim.update.$set['envelope.completionClaimedAt'] instanceof Date);
    const pkg = rec.updates.find((u) => u.update.$set && u.update.$set.package);
    assert.strictEqual(pkg.update.$set.package, 'smart');
    assert.strictEqual(pkg.update.$set.pricing.totalCents, 3728);
    assert.strictEqual(pkg.update.$set.packageSource, 'docusign');
    assert.deepStrictEqual(rec.docs.map((d) => d.filter.kind), ['agreement_signed', 'certificate']);
    const signed = rec.docs[0].update.$set;
    assert.strictEqual(signed.sha256, crypto.createHash('sha256').update('%PDF-signed').digest('hex'));
    assert.strictEqual(rec.docs[0].filter.singleton, true);
    assert.strictEqual(rec.upserts.length, 1);
    // The welcome goes once the signed PDF is stored (it carries the copy),
    // and every welcome that went out is recorded as a copy (§7.5).
    assert.strictEqual(rec.invites.length, 1);
    assert.strictEqual(rec.invites[0].x.documents.signed, 'doc-agreement_signed');
    const copies = rec.updates.find((u) => u.update.$push && u.update.$push['documents.copies']);
    assert.deepStrictEqual(
      copies.update.$push['documents.copies'].$each.map((x) => [x.email, x.kind, x.messageId]),
      [['home@example.com', 'welcome', 'msg-w1']]
    );
    const copySent = rec.updates.find((u) => u.update.$set && u.update.$set['documents.copySentAt']);
    assert.strictEqual(copySent.filter['documents.copySentAt'], null);
    assert.deepStrictEqual(rec.sends, []); // no separate agreement_copy
    const done = rec.updates.find((u) => u.update.$set && u.update.$set['envelope.completionDoneAt']);
    assert.strictEqual(done.filter['envelope.completionDoneAt'], null);
    const types = rec.events.map((e) => e.type);
    assert.deepStrictEqual(types.filter((x) => x === 'completed'), ['completed']);
    assert.strictEqual(types.filter((x) => x === 'recipient_signed').length, 2);
    assert.ok(types.includes('documents_stored'));
    assert.ok(rec.events.find((e) => e.type === 'completed').message.includes('Smart Monitoring'));
    assert.deepStrictEqual(rec.alerts, []);
  });
});

t('no package chosen → package_missing + admin alert, no welcome email, but the signed copy still goes out', async () => {
  await withStubs(async () => {
    const rec = flowStubs({ contract: sentContract(), recipients: fixture('recipients-completed-none.json') });
    const r = await envelopeSync.completeEnvelope('c1', { actor: 'docusign_poller' });
    assert.deepStrictEqual(r, { done: true, package: null, needsAttention: 'package_missing' });
    assert.ok(rec.updates.some((u) => u.update.$set && u.update.$set.needsAttention === 'package_missing'));
    assert.strictEqual(rec.alerts.length, 1);
    assert.strictEqual(rec.alerts[0].alertKind, 'package_missing');
    assert.strictEqual(rec.invites.length, 0);
    assert.strictEqual(rec.upserts.length, 1);
    assert.ok(rec.events.some((e) => e.type === 'package_missing'));
    // needsAttention never blocks the copy (§7.5): one agreement_copy per
    // signer inbox, the PDF attached, recorded in documents.copies.
    assert.deepStrictEqual(rec.sends.map((x) => [x.kind, x.to]), [['agreement_copy', 'home@example.com']]);
    assert.strictEqual(rec.sends[0].attachments[0].content.toString(), '%PDF-signed');
    assert.strictEqual(rec.sends[0].attachments[0].filename, 'GA-2026-00006-signed.pdf');
    const copies = rec.updates.find((u) => u.update.$push && u.update.$push['documents.copies']);
    assert.deepStrictEqual(copies.update.$push['documents.copies'].$each.map((x) => [x.email, x.kind]), [['home@example.com', 'agreement_copy']]);
  });
});

t('one plan offered (a fixed plan): signing the agreement chooses it, DocuSign tabs are not read', async () => {
  await withStubs(async () => {
    const c = { ...sentContract(), priceTable: [PRICE_ROWS[1]] };
    const rec = flowStubs({ contract: c });
    stub(docusign, 'getRecipientsWithTabs', async () => {
      throw new Error('a fixed plan needs no radio read');
    });
    stub(docusign, 'getFormData', async () => {
      throw new Error('a fixed plan needs no form data');
    });
    const r = await envelopeSync.completeEnvelope('c1', { actor: 'docusign' });
    assert.deepStrictEqual(r, { done: true, package: 'smart', needsAttention: '' });
    const pkg = rec.updates.find((u) => u.update.$set && u.update.$set.package);
    assert.strictEqual(pkg.update.$set.packageSource, 'docusign');
    assert.strictEqual(pkg.update.$set.pricing.totalCents, 3955);
    assert.strictEqual(rec.invites.length, 1);
  });
});

t('a custom c_ plan chosen in DocuSign completes like a catalog one: snapshot from its printed row, labelled from it', async () => {
  await withStubs(async () => {
    const table = [PRICE_ROWS[0], { ...PRICE_ROWS[1], package: 'c_gold01', label: 'Gold', unitCents: 4000, taxCents: 520, totalCents: 4520 }];
    const c = { ...sentContract(), priceTable: table };
    const recipients = {
      signers: [
        {
          recipientId: '1',
          status: 'completed',
          signedDateTime: '2026-11-02T09:41:00Z',
          tabs: { radioGroupTabs: [{ groupName: 'monitoringPackage', radios: [{ value: 'basic', selected: 'false' }, { value: 'c_gold01', selected: 'true' }] }] },
        },
      ],
    };
    const rec = flowStubs({ contract: c, recipients });
    const r = await envelopeSync.completeEnvelope('c1', { actor: 'docusign' });
    assert.strictEqual(r.package, 'c_gold01');
    const pkg = rec.updates.find((u) => u.update.$set && u.update.$set.package);
    assert.deepStrictEqual([pkg.update.$set.pricing.totalCents, pkg.update.$set.pricing.label], [4520, 'Gold']);
    assert.ok(rec.events.find((e) => e.type === 'completed').message.includes('Gold'));
    assert.deepStrictEqual(rec.alerts, []);
  });
});

t('completion already claimed / already done → skipped, nothing downloaded', async () => {
  await withStubs(async () => {
    const rec = flowStubs({ contract: sentContract(), claim: false });
    stub(AlarmContract, 'findById', () => q({ envelope: { status: 'completed', completionDoneAt: new Date() } }));
    assert.deepStrictEqual(await envelopeSync.completeEnvelope('c1'), { done: false, skipped: 'already_done' });
    assert.strictEqual(rec.docs.length, 0);
  });
  await withStubs(async () => {
    flowStubs({ contract: sentContract(), claim: false });
    stub(AlarmContract, 'findById', () => q({ envelope: { status: 'completed', completionDoneAt: null } }));
    assert.deepStrictEqual(await envelopeSync.completeEnvelope('c1'), { done: false, skipped: 'claimed' });
  });
});

t('a failing step releases the claim and rethrows (poller / Connect retry)', async () => {
  await withStubs(async () => {
    const rec = flowStubs({ contract: sentContract() });
    stub(docusign, 'downloadCertificate', async () => {
      throw Object.assign(new Error('DocuSign certificate download failed'), { code: 'envelope_failed' });
    });
    await assert.rejects(envelopeSync.completeEnvelope('c1'), (e) => e.code === 'envelope_failed');
    const release = rec.updates.at(-1);
    assert.strictEqual(release.update.$set['envelope.completionClaimedAt'], null);
    assert.ok(release.filter['envelope.completionClaimedAt'] instanceof Date);
    assert.ok(!rec.updates.some((u) => u.update.$set && u.update.$set['envelope.completionDoneAt']));
  });
});

t('declined envelope → declined event + admin alert, no completion', async () => {
  await withStubs(async () => {
    const rec = flowStubs({
      contract: sentContract(),
      recipients: { signers: [{ recipientId: '1', status: 'declined', declinedReason: 'Not buying monitoring' }] },
    });
    stub(docusign, 'getEnvelope', async () => ({ status: 'declined', declinedDateTime: '2026-11-02T10:00:00Z' }));
    stub(AlarmContract, 'refreshStatus', async () => ({ from: 'sent', to: 'declined', changed: true }));
    const r = await envelopeSync.applyEnvelopeStatus('env-0001', { actor: 'docusign' });
    assert.strictEqual(r.envelopeStatus, 'declined');
    assert.strictEqual(r.completed, false);
    assert.deepStrictEqual(rec.events.map((e) => e.type), ['declined']);
    assert.ok(rec.events[0].message.includes('Not buying monitoring'));
    assert.strictEqual(rec.alerts[0].alertKind, 'declined');
  });
});

t('a duplicate delivery that loses the CAS logs nothing', async () => {
  await withStubs(async () => {
    const c = sentContract();
    c.envelope.status = 'delivered';
    const rec = flowStubs({ contract: c, recipients: fixture('recipients-delivered.json') });
    stub(docusign, 'getEnvelope', async () => ({ status: 'delivered' }));
    stub(AlarmContract, 'updateOne', async (filter, update) => {
      rec.updates.push({ filter, update });
      return { modifiedCount: 0 };
    });
    c.purchasers[0].signStatus = 'completed';
    c.purchasers[1].signStatus = 'sent';
    const r = await envelopeSync.applyEnvelopeStatus('env-0001');
    assert.strictEqual(r.changed, false);
    assert.deepStrictEqual(rec.events, []);
  });
});

group('changeCompanySigner (R3-04)');

const SENT_DIRECT = () => ({
  _id: 'c-r304',
  number: 'GA-2026-00304',
  status: 'sent',
  signingMode: 'remote',
  signingDetails: { negotiatedInPerson: true, place: 'Toronto', solicitedBy: 'Sam Staff', negotiatedBy: 'Sam Staff', concludedBy: '', representativeTitle: '' },
  envelope: { id: 'env-304', status: 'delivered' },
  purchasers: [P('Jane Example', 'home@example.com', { recipientId: '1', signStatus: 'completed' })],
  companySigner: { name: 'Sam Staff', title: 'Sales representative', email: 'sam@example.com', userId: '64b0000000000000000000aa', recipientId: '2', clientUserId: 'r2-c-r304', signStatus: 'sent' },
});
const ROBIN = { _id: '64b0000000000000000000bb', username: 'robin', name: 'Robin  Example', email: 'Robin@Example.com', role: 'member', modules: { monitoring: 'staff' }, active: true };

function signerStubs(contract, { modified = 1 } = {}) {
  const rec = { updates: [], events: [], docusign: [] };
  stub(AlarmContract, 'findById', () => q(contract));
  stub(AlarmContract, 'updateOne', async (filter, update) => {
    rec.updates.push({ filter, update, at: rec.docusign.length });
    return { modifiedCount: modified };
  });
  stub(Setting, 'getSingleton', async () => ({ alarm: { brand: { email: 'office@example.com' } } }));
  stub(eventLogger, 'logContractEvent', async (ev) => {
    rec.events.push(ev);
    return ev;
  });
  stub(env.docusign, 'dispatchable', true);
  stub(envelopeSync._deps, 'findUserById', async (id) => (String(id) === ROBIN._id ? { ...ROBIN } : null));
  stub(docusign, 'updateSigner', async (envelopeId, r) => {
    rec.docusign.push({ envelopeId, ...r });
  });
  return rec;
}

t('DocuSign first, then the mirror (compare-and-set while the company has not signed); the printed "completed by" and title stay the first representative\'s; one admin_action event', async () => {
  await withStubs(async () => {
    const c = SENT_DIRECT();
    const rec = signerStubs(c);
    const r = await envelopeSync.changeCompanySigner('c-r304', { userId: ROBIN._id, title: 'Office manager', by: 'admin.example' });
    assert.deepStrictEqual(rec.docusign, [{ envelopeId: 'env-304', recipientId: '2', name: 'Robin Example', email: 'robin@example.com', clientUserId: 'r2-c-r304' }]);
    assert.strictEqual(rec.updates.length, 1);
    assert.strictEqual(rec.updates[0].at, 1, 'the contract changes only after DocuSign accepted');
    assert.deepStrictEqual(rec.updates[0].filter, {
      _id: 'c-r304',
      status: 'sent',
      'envelope.id': 'env-304',
      'companySigner.recipientId': '2',
      'companySigner.signStatus': { $nin: ['signed', 'completed', 'declined'] },
    });
    assert.deepStrictEqual(rec.updates[0].update.$set, {
      'companySigner.name': 'Robin Example',
      'companySigner.email': 'robin@example.com',
      'companySigner.userId': ROBIN._id,
      'companySigner.title': 'Office manager',
      'signingDetails.concludedBy': 'Sam Staff',
      'signingDetails.representativeTitle': 'Sales representative',
    });
    assert.deepStrictEqual(r, { from: { name: 'Sam Staff', userId: '64b0000000000000000000aa' }, to: { name: 'Robin Example', email: 'robin@example.com', userId: ROBIN._id, title: 'Office manager' } });
    assert.strictEqual(rec.events.length, 1);
    assert.strictEqual(rec.events[0].type, 'admin_action');
    assert.strictEqual(rec.events[0].actorName, 'admin.example');
    assert.strictEqual(rec.events[0].message, 'Robin Example now countersigns for the company instead of Sam Staff');
    assert.strictEqual(rec.events[0].meta.kind, 'countersigner_changed');
  });
  // Details typed at send stay as typed; an account without an email signs
  // with the brand's address (as at send).
  await withStubs(async () => {
    const c = SENT_DIRECT();
    c.signingDetails.concludedBy = 'Sam Staff';
    c.signingDetails.representativeTitle = 'Sales lead';
    const rec = signerStubs(c);
    stub(envelopeSync._deps, 'findUserById', async () => ({ ...ROBIN, email: '' }));
    await envelopeSync.changeCompanySigner('c-r304', { userId: ROBIN._id });
    assert.strictEqual(rec.docusign[0].email, 'office@example.com');
    assert.ok(!('signingDetails.concludedBy' in rec.updates[0].update.$set));
    assert.ok(!('signingDetails.representativeTitle' in rec.updates[0].update.$set));
  });
});

t('refusals: company already signed (409), not out for signature, no countersignature, DocuSign not configured, unknown or inactive user, a user without Alarm Monitoring, the same user; DocuSign refusing leaves the contract alone', async () => {
  const refuse = async (mutate, check, opts = {}) => {
    await withStubs(async () => {
      const c = SENT_DIRECT();
      mutate(c);
      const rec = signerStubs(c);
      if (opts.user !== undefined) stub(envelopeSync._deps, 'findUserById', async () => opts.user);
      if (opts.dispatchable === false) stub(env.docusign, 'dispatchable', false);
      if (opts.docusignFails) {
        stub(docusign, 'updateSigner', async () => {
          throw Object.assign(new Error('DocuSign recipient update failed (RECIPIENT_UPDATE_FAILED)'), { code: 'envelope_failed', status: 502 });
        });
      }
      await assert.rejects(envelopeSync.changeCompanySigner('c-r304', { userId: opts.userId || ROBIN._id }), check);
      assert.strictEqual(rec.updates.length + rec.events.length, 0, 'nothing written');
      if (!opts.docusignFails) assert.strictEqual(rec.docusign.length, 0, 'DocuSign not asked');
    });
  };
  await refuse((c) => (c.companySigner.signStatus = 'completed'), (e) => e.code === 'invalid_state' && e.status === 409 && /already countersigned/.test(e.message));
  await refuse((c) => (c.status = 'awaiting_payment'), (e) => e.code === 'invalid_state');
  await refuse((c) => (c.envelope.status = 'completed'), (e) => e.code === 'invalid_state');
  await refuse((c) => (c.companySigner = {}), (e) => e.code === 'invalid_state' && /no company countersignature/.test(e.message));
  await refuse(() => {}, (e) => e.code === 'not_configured', { dispatchable: false });
  await refuse(() => {}, (e) => e.code === 'validation_failed' && e.field === 'userId', { user: null });
  await refuse(() => {}, (e) => e.code === 'validation_failed' && e.field === 'userId', { user: { ...ROBIN, active: false } });
  await refuse(() => {}, (e) => e.code === 'validation_failed' && /Alarm Monitoring/.test(e.message), { user: { ...ROBIN, modules: { appointments: 'manager', monitoring: 'none' } } });
  await refuse((c) => (c.companySigner.userId = ROBIN._id), (e) => e.code === 'validation_failed' && /already countersigns/.test(e.message));
  await refuse(() => {}, (e) => e.code === 'envelope_failed', { docusignFails: true });
});

group('send / paper / set package guards');

t('paper upload validates the plan, PDF magic and size before touching the DB; a plan the agreement did not offer is refused before any claim', async () => {
  await withStubs(async () => {
    stub(AlarmContract, 'findById', () => {
      throw new Error('must not query');
    });
    const pdf = Buffer.from('%PDF-1.4 signed');
    await assert.rejects(envelopeSync.completePaperSigning('c1', { pdf, package: '' }), (e) => e.code === 'invalid_package');
    await assert.rejects(envelopeSync.completePaperSigning('c1', { pdf, package: 5 }), (e) => e.code === 'invalid_package');
    await assert.rejects(
      envelopeSync.completePaperSigning('c1', { pdf: Buffer.from('GIF89a'), package: 'basic' }),
      (e) => e.code === 'invalid_document'
    );
    await assert.rejects(
      envelopeSync.completePaperSigning('c1', { pdf: Buffer.alloc(ContractDocument.MAX_BYTES + 1, 0x25), package: 'basic' }),
      (e) => e.code === 'document_too_large'
    );
    await assert.rejects(
      envelopeSync.completePaperSigning('c1', { pdf, package: 'basic', signedAt: 'not a date' }),
      (e) => e.code === 'validation_failed'
    );
  });
  // Which plans are valid depends on the agreement (offer.isOfferedKey: its
  // frozen table, custom c_… rows included), so that check needs the contract
  // — but it runs before the send claim is taken.
  await withStubs(async () => {
    const draft = { ...sentContract(), status: 'draft', signingMode: 'remote', envelope: { status: null }, priceTable: PRICE_ROWS };
    stub(AlarmContract, 'findById', () => q(draft));
    stub(AlarmContract, 'findOneAndUpdate', () => {
      throw new Error('must not claim');
    });
    const pdf = Buffer.from('%PDF-1.4 signed');
    await assert.rejects(envelopeSync.completePaperSigning('c1', { pdf, package: 'gold' }), (e) => e.code === 'invalid_package');
  });
});

t('paper upload on a draft: stores the upload, completes the mirror, runs the tail', async () => {
  await withStubs(async () => {
    const draft = { ...sentContract(), ...PAPER_RECORDED(), status: 'draft', signingMode: 'remote', envelope: { status: null } };
    const rec = flowStubs({ contract: draft });
    // Claims return the contract as it is after the paper update.
    stub(AlarmContract, 'findOneAndUpdate', (filter, update) => {
      rec.updates.push({ filter, update, op: 'findOneAndUpdate' });
      return q({ ...draft, signingMode: 'paper', package: 'basic', envelope: { status: 'completed' } });
    });
    let reads = 0;
    stub(AlarmContract, 'findById', () => {
      reads += 1;
      // 1st read: the guard (draft); later reads: after the update (which
      // stored the upload as documents.signed).
      if (reads === 1) return q(draft);
      return q({
        ...draft,
        signingMode: 'paper',
        status: 'awaiting_payment',
        package: 'basic',
        envelope: { status: 'completed' },
        documents: { signed: 'doc-agreement_signed' },
      });
    });
    const out = await envelopeSync.completeManualSigned(draft, {
      pdfBuffer: Buffer.from('%PDF-1.4 paper'),
      package: 'basic',
      signedAt: '2026-10-20',
      note: 'Signed at closing',
      actor: 'staff.example',
    });
    assert.strictEqual(out.status, 'awaiting_payment');
    assert.strictEqual(rec.docs[0].filter.kind, 'agreement_signed');
    assert.strictEqual(rec.docs[0].update.$set.source, 'upload');
    assert.strictEqual(rec.docs[0].update.$set.uploadedBy, 'staff.example');
    const upd = rec.updates.find((u) => u.update.$set && u.update.$set.signingMode === 'paper');
    assert.strictEqual(upd.update.$set['envelope.status'], 'completed');
    assert.strictEqual(upd.update.$set.packageSource, 'paper');
    assert.strictEqual(upd.update.$set.pricing.totalCents, 2824);
    assert.ok(rec.events.some((e) => e.type === 'paper_signed' && e.actorName === 'staff.example'));
    assert.strictEqual(upd.update.$set['documents.signed'], 'doc-agreement_signed');
    // Paper: no DocuSign downloads and no second "completed" milestone.
    assert.ok(!rec.events.some((e) => e.type === 'completed'));
    assert.strictEqual(rec.docs.length, 1);
    // The welcome (with the uploaded copy) goes from the completion tail.
    assert.strictEqual(rec.invites.length, 1);
  });
});

t('paper upload accepts a custom plan row the agreement offered and snapshots its printed price', async () => {
  // The draft's offer has a custom row; the agreement preview staff printed
  // froze the table with its price.
  const offer = [
    { key: 'basic', source: 'catalog' },
    { key: 'c_gold01', source: 'custom', label: 'Gold', unitCents: 4000 },
  ];
  const table = [PRICE_ROWS[0], { ...PRICE_ROWS[1], package: 'c_gold01', label: 'Gold', unitCents: 4000, taxCents: 520, totalCents: 4520 }];
  await withStubs(async () => {
    const draft = { ...sentContract(), ...PAPER_RECORDED(), status: 'draft', signingMode: 'remote', envelope: { status: null }, offer, priceTable: table };
    const rec = flowStubs({ contract: draft });
    stub(AlarmContract, 'findOneAndUpdate', (filter, update) => {
      rec.updates.push({ filter, update, op: 'findOneAndUpdate' });
      return q({ ...draft, signingMode: 'paper', package: 'c_gold01', envelope: { status: 'completed' } });
    });
    let reads = 0;
    stub(AlarmContract, 'findById', () => {
      reads += 1;
      return q(
        reads === 1
          ? draft
          : { ...draft, signingMode: 'paper', status: 'awaiting_payment', package: 'c_gold01', envelope: { status: 'completed' }, documents: { signed: 'doc-agreement_signed' } }
      );
    });
    await envelopeSync.completeManualSigned(draft, { pdfBuffer: Buffer.from('%PDF-1.4 paper'), package: 'c_gold01', actor: 'staff.example' });
    const upd = rec.updates.find((u) => u.update.$set && u.update.$set.signingMode === 'paper');
    assert.strictEqual(upd.update.$set.package, 'c_gold01');
    assert.strictEqual(upd.update.$set.pricing.totalCents, 4520);
    assert.strictEqual(upd.update.$set.pricing.label, 'Gold');
    assert.strictEqual(upd.update.$set.priceTable, undefined); // the frozen table stands
  });
});

t('completion snapshots the price PRINTED on the agreement (frozen priceTable), not today\'s catalog; a legacy contract without a table gets today\'s price', async () => {
  const pricing = require('../contracts/pricing');
  const printed = [
    { package: 'basic', label: 'Basic Monitoring', desc: '', unitCents: 2499, taxBps: 1300, taxCents: 325, totalCents: 2824, taxLabel: 'HST', currency: 'cad' },
    { package: 'smart', label: 'Smart Monitoring', desc: '', unitCents: 3299, taxBps: 1300, taxCents: 429, totalCents: 3728, taxLabel: 'HST', currency: 'cad' },
  ];
  try {
    // Prices went up in Settings between send and signature.
    pricing.configure({ packages: [{ key: 'basic', label: 'Basic Monitoring', unitCents: 2999 }, { key: 'smart', label: 'Smart Monitoring', unitCents: 3499 }] });
    await withStubs(async () => {
      const rec = flowStubs({ contract: { ...sentContract(), priceTable: printed } });
      await envelopeSync.applyEnvelopeStatus('env-0001', { actor: 'docusign' });
      const pkg = rec.updates.find((u) => u.update.$set && u.update.$set.package);
      assert.strictEqual(pkg.update.$set.package, 'smart');
      assert.deepStrictEqual(pkg.update.$set.pricing, { unitCents: 3299, taxBps: 1300, taxCents: 429, totalCents: 3728, currency: 'cad', label: 'Smart Monitoring', taxLabel: 'HST' });
    });
    await withStubs(async () => {
      const rec = flowStubs({ contract: sentContract() }); // no table: legacy contract
      await envelopeSync.applyEnvelopeStatus('env-0001', { actor: 'docusign' });
      const pkg = rec.updates.find((u) => u.update.$set && u.update.$set.package);
      assert.deepStrictEqual(pkg.update.$set.pricing, { unitCents: 3499, taxBps: 1300, taxCents: 455, totalCents: 3954, currency: 'cad', label: 'Smart Monitoring', taxLabel: 'HST' });
    });
  } finally {
    pricing.resetToDefaults();
  }
});

t('paper upload snapshots the price from the table frozen by the agreement preview staff printed', async () => {
  const printed = [{ package: 'basic', label: 'Basic Monitoring', desc: '', unitCents: 2199, taxBps: 1300, taxCents: 286, totalCents: 2485, taxLabel: 'HST', currency: 'cad' }];
  await withStubs(async () => {
    const draft = { ...sentContract(), ...PAPER_RECORDED(), status: 'draft', signingMode: 'remote', envelope: { status: null }, priceTable: printed };
    const rec = flowStubs({ contract: draft });
    stub(AlarmContract, 'findOneAndUpdate', (filter, update) => {
      rec.updates.push({ filter, update, op: 'findOneAndUpdate' });
      return q({ ...draft, signingMode: 'paper', package: 'basic', envelope: { status: 'completed' } });
    });
    let reads = 0;
    stub(AlarmContract, 'findById', () => {
      reads += 1;
      return q(
        reads === 1
          ? draft
          : { ...draft, signingMode: 'paper', status: 'awaiting_payment', package: 'basic', envelope: { status: 'completed' }, documents: { signed: 'doc-agreement_signed' } }
      );
    });
    await envelopeSync.completeManualSigned(draft, { pdfBuffer: Buffer.from('%PDF-1.4 paper'), package: 'basic', signedAt: '2026-10-20', actor: 'staff.example' });
    const upd = rec.updates.find((u) => u.update.$set && u.update.$set.signingMode === 'paper');
    assert.deepStrictEqual(upd.update.$set.pricing, { unitCents: 2199, taxBps: 1300, taxCents: 286, totalCents: 2485, currency: 'cad', label: 'Basic Monitoring', taxLabel: 'HST' });
  });
});

t('paper upload freezes the send snapshot (published agreement → legal rules 2, refund policy, codes mode); a custom client without the published agreement is refused before any claim', async () => {
  const published = { termsVersion: '2026-12', publishedAt: new Date('2026-12-01T15:00:00Z'), publishedBy: 'staff.example' };
  await withStubs(async () => {
    const draft = { ...sentContract(), ...PAPER_RECORDED(), status: 'draft', signingMode: 'remote', envelope: { status: null } };
    const rec = flowStubs({ contract: draft });
    stub(Setting, 'getSingleton', async () => ({ alarm: { agreementApproval: published, cancelRefundPolicy: 'unused_days', codesSource: 'generated' } }));
    stub(AlarmContract, 'findOneAndUpdate', (filter, update) => {
      rec.updates.push({ filter, update, op: 'findOneAndUpdate' });
      return q({ ...draft, signingMode: 'paper', package: 'basic', envelope: { status: 'completed' } });
    });
    let reads = 0;
    stub(AlarmContract, 'findById', () => {
      reads += 1;
      return q(
        reads === 1
          ? draft
          : { ...draft, signingMode: 'paper', status: 'awaiting_payment', package: 'basic', envelope: { status: 'completed' }, documents: { signed: 'doc-agreement_signed' } }
      );
    });
    await envelopeSync.completeManualSigned(draft, { pdfBuffer: Buffer.from('%PDF-1.4 paper'), package: 'basic', signedAt: '2026-12-10', actor: 'staff.example' });
    const upd = rec.updates.find((u) => u.update.$set && u.update.$set.signingMode === 'paper');
    assert.strictEqual(upd.update.$set.termsVersion, '2026-12');
    assert.strictEqual(upd.update.$set.legalRules, 2);
    assert.strictEqual(upd.update.$set.cancelPolicy, 'unused_days');
    assert.strictEqual(upd.update.$set['alarm.codesMode'], 'generated');
  });
  await withStubs(async () => {
    const draft = { ...sentContract(), lot: null, project: null, clientType: 'custom', clientKey: 'client:c1', status: 'draft', signingMode: 'paper', envelope: { status: null } };
    stub(AlarmContract, 'findById', () => q(draft));
    stub(AlarmContract, 'findOneAndUpdate', () => {
      throw new Error('must not claim');
    });
    stub(Setting, 'getSingleton', async () => ({ alarm: {} }));
    await assert.rejects(
      envelopeSync.completePaperSigning('c1', { pdf: Buffer.from('%PDF-1.4 paper'), package: 'basic' }),
      (e) => e.code === 'agreement_not_published' && e.status === 409
    );
  });
});

t('send freezes the printed price table on the draft (compare-and-set on status draft) before the envelope is recorded', async () => {
  const agreementPdf = require('../contracts/agreementPdf');
  const draft = {
    ...sentContract(),
    status: 'draft',
    signingMode: 'remote',
    envelope: { status: null },
    property: { projectName: 'Example Heights', lotNumber: '0006' },
    purchasers: [P('Jane Example', 'home@example.com')],
  };
  await withStubs(async () => {
    const rec = flowStubs({ contract: draft });
    stub(AlarmContract, 'findById', () => q(draft));
    stub(env.docusign, 'dispatchable', true);
    stub(Setting, 'getSingleton', async () => ({ alarm: { termsVersion: '2026-11' } }));
    stub(agreementPdf._deps, 'dbReady', () => true);
    stub(docusign, 'createEnvelope', async () => ({ envelopeId: 'env-new', status: 'sent', statusDateTime: '2026-11-01T14:00:00Z' }));
    await envelopeSync.sendContract('c1', { user: 'staff.example' });
    const freeze = rec.updates.find((u) => u.update.$set && u.update.$set.priceTable);
    assert.ok(freeze, 'price table frozen');
    assert.deepStrictEqual(freeze.filter, { _id: 'c1', status: 'draft' });
    assert.deepStrictEqual(freeze.update.$set.priceTable.map((r) => [r.package, r.unitCents, r.taxCents, r.totalCents, r.taxLabel]), [
      ['basic', 2499, 325, 2824, 'HST'],
      ['smart', 3299, 429, 3728, 'HST'],
    ]);
    assert.ok(freeze.update.$set.priceTableAt instanceof Date);
    const mirror = rec.updates.find((u) => u.update.$set && u.update.$set['envelope.id'] === 'env-new');
    assert.ok(rec.updates.indexOf(freeze) < rec.updates.indexOf(mirror), 'frozen before the envelope is recorded');
  });
});

t('send stores each signer name exactly as the envelope has it, so every recipient view matches (R3-02)', async () => {
  const agreementPdf = require('../contracts/agreementPdf');
  const draftWith = (purchasers) => ({
    ...sentContract(),
    status: 'draft',
    signingMode: 'remote',
    envelope: { status: null },
    property: { projectName: 'Example Heights', lotNumber: '0006' },
    purchasers,
  });
  for (const [purchasers, stored] of [
    [[P('Jane\u00A0 Example', 'Home@Example.com'), P('John\tExample', 'john@example.com')], ['Jane Example', 'John Example']],
    [[P('Jane Example', 'home@example.com')], [undefined]],
  ]) {
    const draft = draftWith(purchasers);
    await withStubs(async () => {
      const rec = flowStubs({ contract: draft });
      stub(AlarmContract, 'findById', () => q(draft));
      stub(env.docusign, 'dispatchable', true);
      stub(agreementPdf._deps, 'dbReady', () => true);
      stub(Setting, 'getSingleton', async () => ({ alarm: { termsVersion: '2026-11' } }));
      let sent;
      stub(docusign, 'createEnvelope', async (a) => {
        sent = a;
        return { envelopeId: 'env-new', status: 'sent', statusDateTime: '2026-11-01T14:00:00Z' };
      });
      await envelopeSync.sendContract('c1', { user: 'staff.example' });
      const mirror = rec.updates.find((u) => u.update.$set && u.update.$set['envelope.id'] === 'env-new');
      stored.forEach((name, i) => {
        assert.strictEqual(mirror.update.$set[`purchasers.${i}.name`], name);
        if (name) assert.strictEqual(sent.signers[i].name, name);
      });
      assert.strictEqual(sent.signers[0].email, 'home@example.com');
    });
  }
});

t('send refuses non-drafts and an unconfigured DocuSign', async () => {
  await withStubs(async () => {
    stub(AlarmContract, 'findById', () => q({ ...sentContract(), signingMode: 'remote' }));
    await assert.rejects(envelopeSync.sendContract('c1'), (e) => e.code === 'invalid_state');
  });
  await withStubs(async () => {
    stub(AlarmContract, 'findById', () => q({ ...sentContract(), status: 'draft', signingMode: 'remote', envelope: {} }));
    stub(env.docusign, 'dispatchable', false);
    await assert.rejects(envelopeSync.sendContract('c1'), (e) => e.code === 'not_configured');
  });
});

t('send: claim → envelope → mirror + unsigned PDF; DocuSign failure rolls the claim back', async () => {
  const agreementPdf = require('../contracts/agreementPdf');
  const draft = {
    ...sentContract(),
    status: 'draft',
    signingMode: 'remote',
    envelope: { status: null },
    property: { projectName: 'Example Heights', lotNumber: '0006' },
    purchasers: [P('Jane Example', 'home@example.com'), P('Nobody', '')],
  };
  await withStubs(async () => {
    const rec = flowStubs({ contract: draft });
    stub(AlarmContract, 'findById', () => q(draft));
    stub(env.docusign, 'dispatchable', true);
    stub(agreementPdf._deps, 'dbReady', () => true);
    stub(Setting, 'getSingleton', async () => ({ alarm: { termsVersion: '2026-11', contractsCcEmail: 'cc@x.com' } }));
    let sent;
    stub(docusign, 'createEnvelope', async (a) => {
      sent = a;
      return { envelopeId: 'env-new', status: 'sent', statusDateTime: '2026-11-01T14:00:00Z' };
    });
    await envelopeSync.sendContract('c1', { user: 'staff.example' });
    assert.strictEqual(sent.ccEmail, 'cc@x.com');
    assert.strictEqual(sent.pdf.subarray(0, 4).toString(), '%PDF');
    assert.strictEqual(sent.signers.length, 1);
    const claim = rec.updates.find((u) => u.op === 'findOneAndUpdate');
    assert.strictEqual(claim.filter.status, 'draft');
    const mirror = rec.updates.find((u) => u.update.$set && u.update.$set['envelope.id'] === 'env-new');
    assert.strictEqual(mirror.update.$set['envelope.status'], 'sent');
    assert.strictEqual(mirror.update.$set['purchasers.0.recipientId'], '1');
    assert.strictEqual(mirror.update.$set['purchasers.1.recipientId'], '');
    assert.strictEqual(mirror.update.$set.termsVersion, '2026-11');
    // Settings say app delivery but Resend is not configured: DocuSign
    // emails the links, and the send event says why.
    assert.strictEqual(mirror.update.$set['envelope.delivery'], 'docusign');
    assert.strictEqual(mirror.update.$set['purchasers.0.clientUserId'], '');
    assert.strictEqual(sent.signers[0].clientUserId, null);
    assert.strictEqual(sent.setting.alarm.contractsCcEmail, 'cc@x.com');
    assert.deepStrictEqual(sent.priceTable.map((r) => r.package), ['basic', 'smart']);
    assert.strictEqual(rec.docs[0].filter.kind, 'agreement_unsigned');
    const ev = rec.events.find((e) => e.type === 'sent' && e.actorName === 'staff.example');
    assert.ok(ev);
    assert.strictEqual(ev.meta.delivery, 'docusign');
    assert.ok(ev.meta.deliveryReason);
    assert.strictEqual(ev.meta.plans, 2);
    // Start again (§3.6): portal users whose email matches a signer are linked.
    assert.strictEqual(rec.linked.length, 1);
  });
  await withStubs(async () => {
    const rec = flowStubs({ contract: draft });
    stub(AlarmContract, 'findById', () => q(draft));
    stub(env.docusign, 'dispatchable', true);
    stub(agreementPdf._deps, 'dbReady', () => true);
    stub(Setting, 'getSingleton', async () => ({ alarm: { termsVersion: '2026-11' } }));
    stub(docusign, 'createEnvelope', async () => {
      throw Object.assign(new Error('consent'), { code: 'docusign_consent_required', consentUrl: 'u' });
    });
    await assert.rejects(envelopeSync.sendContract('c1'), (e) => e.code === 'docusign_consent_required');
    const last = rec.updates.at(-1);
    assert.strictEqual(last.update.$set['envelope.sendClaimedAt'], null);
    assert.ok(!rec.updates.some((u) => u.update.$set && u.update.$set['envelope.id']));
  });
  // A create that timed out but went through is adopted, not orphaned.
  await withStubs(async () => {
    const rec = flowStubs({ contract: draft });
    stub(AlarmContract, 'findById', () => q(draft));
    stub(env.docusign, 'dispatchable', true);
    stub(agreementPdf._deps, 'dbReady', () => true);
    stub(Setting, 'getSingleton', async () => ({ alarm: { termsVersion: '2026-11' } }));
    stub(docusign, 'createEnvelope', async () => {
      throw Object.assign(new Error('timeout'), { code: 'envelope_failed', ambiguous: true });
    });
    let lookedUp;
    stub(docusign, 'findSentEnvelopesForContract', async (a) => {
      lookedUp = a;
      return [{ envelopeId: 'env-late', status: 'sent', statusDateTime: '2026-11-01T14:00:00Z' }];
    });
    await envelopeSync.sendContract('c1', { user: 'staff.example' });
    assert.strictEqual(lookedUp.contractId, String(draft._id));
    const mirror = rec.updates.find((u) => u.update.$set && u.update.$set['envelope.id'] === 'env-late');
    assert.ok(mirror, 'the late envelope is recorded');
    assert.strictEqual(mirror.update.$set['envelope.status'], 'sent');
  });
  // Timed out and really not there: the usual rollback.
  await withStubs(async () => {
    const rec = flowStubs({ contract: draft });
    stub(AlarmContract, 'findById', () => q(draft));
    stub(env.docusign, 'dispatchable', true);
    stub(agreementPdf._deps, 'dbReady', () => true);
    stub(Setting, 'getSingleton', async () => ({ alarm: { termsVersion: '2026-11' } }));
    stub(docusign, 'createEnvelope', async () => {
      throw Object.assign(new Error('timeout'), { code: 'envelope_failed', ambiguous: true });
    });
    stub(docusign, 'findSentEnvelopesForContract', async () => []);
    await assert.rejects(envelopeSync.sendContract('c1'), (e) => e.code === 'envelope_failed');
    assert.strictEqual(rec.updates.at(-1).update.$set['envelope.sendClaimedAt'], null);
    assert.ok(!rec.updates.some((u) => u.update.$set && u.update.$set['envelope.id']));
  });
});

t('direct agreement: the company countersigns last (embedded, its own anchors, never the plan radios), recorded as companySigner', async () => {
  const agreementPdf = require('../contracts/agreementPdf');
  const draft = {
    ...sentContract(),
    status: 'draft',
    signingMode: 'remote',
    signingDetails: { negotiatedInPerson: true, representativeTitle: 'Sales', place: 'Example Heights sales centre', solicitedBy: 'Pat Builder', negotiatedBy: 'Sam Staff' },
    envelope: { status: null },
    property: { projectName: 'Example Heights', lotNumber: '0006' },
    purchasers: [P('Jane Example', 'home@example.com')],
  };
  await withStubs(async () => {
    const rec = flowStubs({ contract: draft });
    stub(AlarmContract, 'findById', () => q(draft));
    stub(env.docusign, 'dispatchable', true);
    stub(agreementPdf._deps, 'dbReady', () => true);
    stub(Setting, 'getSingleton', async () => ({ alarm: { termsVersion: '2026-11' } }));
    let sent;
    stub(docusign, 'createEnvelope', async (a) => {
      sent = a;
      return { envelopeId: 'env-direct', status: 'sent', statusDateTime: '2026-11-01T14:00:00Z' };
    });
    await envelopeSync.sendContract('c1', { user: 'sam', staff: { name: 'Sam Staff', email: 'Sam@Example.com', userId: 'u-1' } });
    const company = sent.signers.at(-1);
    assert.deepStrictEqual(
      [company.isCompany, company.recipientId, company.routingOrder, company.email, company.clientUserId],
      [true, '2', 2, 'sam@example.com', 'r2-c1']
    );
    const def = docusign.buildEnvelopeDefinition({ contract: { ...draft, priceTable: PRICE_ROWS }, pdf: Buffer.from('%PDF'), signers: sent.signers, priceTable: PRICE_ROWS });
    const tabs = def.recipients.signers[1].tabs;
    assert.strictEqual(def.recipients.signers[1].clientUserId, 'r2-c1');
    assert.strictEqual(tabs.signHereTabs[0].anchorString, signers.ANCHORS.companySignHere);
    assert.strictEqual(tabs.fullNameTabs[0].anchorString, signers.ANCHORS.companyName);
    assert.strictEqual(tabs.dateSignedTabs[0].anchorString, signers.ANCHORS.companyDate);
    assert.strictEqual(tabs.radioGroupTabs, undefined);
    assert.ok(def.recipients.signers[0].tabs.radioGroupTabs);
    const mirror = rec.updates.find((u) => u.update.$set && u.update.$set['envelope.id'] === 'env-direct');
    assert.deepStrictEqual(mirror.update.$set.companySigner, {
      name: 'Sam Staff',
      title: 'Sales',
      email: 'sam@example.com',
      userId: 'u-1',
      recipientId: '2',
      clientUserId: 'r2-c1',
      signStatus: 'created',
      signedAt: null,
    });
    const ev = rec.events.find((e) => e.type === 'sent');
    assert.ok(ev.message.includes('Sam Staff countersigns for the company'));
    assert.strictEqual(ev.meta.countersign, true);
  });
  // No email for the countersignature (no user email, no brand email): refused before any envelope.
  assert.throws(() => signers.companySignerSpec({ name: 'Sam Staff', email: '' }, { after: 1, contractId: 'c1' }), (e) => e.code === 'validation_failed');
});

t('R6-02: a direct agreement goes out only with the details it prints (400 naming the first missing one, before any claim); the send PDF names the countersigner with their title, never "Not recorded"', async () => {
  const agreementPdf = require('../contracts/agreementPdf');
  const staff = { name: 'Sam Staff', email: 'sam@example.com', userId: 'u-1' };
  const base = {
    ...sentContract(),
    status: 'draft',
    signingMode: 'in_person',
    envelope: { status: null },
    property: { projectName: 'Example Heights', lotNumber: '0006' },
    purchasers: [P('Jane Example', 'home@example.com')],
  };
  const empty = { place: '', solicitedBy: '', negotiatedBy: '', concludedBy: '', representativeTitle: '', negotiatedInPerson: false };
  for (const draft of [
    { ...base, signingDetails: empty },
    // Remote but explained in person: a direct agreement too.
    { ...base, signingMode: 'remote', signingDetails: { ...empty, negotiatedInPerson: true } },
  ]) {
    await withStubs(async () => {
      stub(AlarmContract, 'findById', () => q(draft));
      stub(AlarmContract, 'findOneAndUpdate', () => {
        throw new Error('must not claim');
      });
      stub(env.docusign, 'dispatchable', true);
      stub(Setting, 'getSingleton', async () => ({ alarm: {} }));
      stub(envelopeSync._deps, 'monitoringEmailConfigured', () => false);
      stub(docusign, 'createEnvelope', async () => {
        throw new Error('must not create an envelope');
      });
      await assert.rejects(envelopeSync.sendContract('c1', { user: 'sam', staff }), (e) => {
        assert.strictEqual(e.code, 'validation_failed');
        assert.strictEqual(e.field, 'signingDetails.place');
        assert.ok(/^Enter where the agreement is signed/.test(e.message), e.message);
        // "Completed by" is the countersigner (the staff user sending); the rest must be entered.
        assert.deepStrictEqual(
          e.problems.map((x) => x.field),
          ['signingDetails.place', 'signingDetails.solicitedBy', 'signingDetails.negotiatedBy', 'signingDetails.representativeTitle']
        );
        return true;
      });
    });
  }
  // An internet agreement needs none of them.
  assert.deepStrictEqual(envelopeSync.directDetailsProblems({ ...base, signingMode: 'remote', signingDetails: empty }), []);

  // Complete: the PDF sent to DocuSign prints who completes it for us (the
  // countersigner, with the title entered), not "Not recorded".
  await withStubs(async () => {
    const draft = {
      ...base,
      signingDetails: { ...empty, place: 'Client home, Anytown', solicitedBy: 'No one (you contacted us first)', negotiatedBy: 'Sam Staff', representativeTitle: 'Sales representative' },
    };
    flowStubs({ contract: draft });
    stub(AlarmContract, 'findById', () => q(draft));
    stub(env.docusign, 'dispatchable', true);
    stub(agreementPdf._deps, 'dbReady', () => true);
    stub(Setting, 'getSingleton', async () => ({ alarm: { termsVersion: '2026-11' } }));
    const real = agreementPdf.renderAgreementForContract;
    let rendered = null;
    stub(agreementPdf, 'renderAgreementForContract', async (c, opts) => {
      rendered = c;
      return real(c, opts);
    });
    stub(docusign, 'createEnvelope', async () => ({ envelopeId: 'env-ip', status: 'sent', statusDateTime: '2026-11-01T14:00:00Z' }));
    await envelopeSync.sendContract('c1', { user: 'sam', staff });
    assert.deepStrictEqual([rendered.companySigner.name, rendered.companySigner.title], ['Sam Staff', 'Sales representative']);
    const data = agreementPdf.agreementData(rendered, { setting: {}, priceTable: PRICE_ROWS });
    const rows = {};
    for (const b of data.blocks) for (const r of b.rows || []) rows[r.term] = r.text;
    assert.strictEqual(rows['Place signed'], 'Client home, Anytown');
    assert.strictEqual(rows['First contacted you about this service'], 'No one (you contacted us first)');
    assert.strictEqual(rows['Explained this agreement to you'], 'Sam Staff, Sales representative');
    assert.strictEqual(rows['Completed this agreement with you for us'], 'Sam Staff, Sales representative');
    assert.ok(!/Not recorded/.test(JSON.stringify(data.blocks)));
  });
});

t('R6-02: a paper agreement is recorded only with the details it states, before any claim', async () => {
  await withStubs(async () => {
    const draft = { ...sentContract(), status: 'draft', signingMode: 'paper', envelope: { status: null }, signingDetails: {}, companySigner: {} };
    stub(AlarmContract, 'findById', () => q(draft));
    stub(AlarmContract, 'findOneAndUpdate', () => {
      throw new Error('must not claim');
    });
    stub(Setting, 'getSingleton', async () => ({ alarm: {} }));
    await assert.rejects(envelopeSync.completePaperSigning('c1', { pdf: Buffer.from('%PDF-1.4 paper'), package: 'basic' }), (e) => {
      assert.strictEqual(e.code, 'validation_failed');
      assert.strictEqual(e.field, 'signingDetails.place');
      // Nobody is known to have signed it for us: "completed by" is needed too.
      assert.deepStrictEqual(
        e.problems.map((x) => x.field),
        ['signingDetails.place', 'signingDetails.solicitedBy', 'signingDetails.negotiatedBy', 'signingDetails.concludedBy', 'signingDetails.representativeTitle']
      );
      return true;
    });
  });
});

t('setPackageManually needs a plan the agreement offered and a note', async () => {
  await withStubs(async () => {
    stub(AlarmContract, 'findById', () => {
      throw new Error('must not query');
    });
    await assert.rejects(envelopeSync.setPackageManually('c1', { package: '', note: 'n' }), (e) => e.code === 'invalid_package');
    await assert.rejects(envelopeSync.setPackageManually('c1', { package: 'smart', note: '  ' }), (e) => e.code === 'validation_failed');
  });
  await withStubs(async () => {
    stub(AlarmContract, 'findById', () => q({ ...sentContract(), status: 'awaiting_payment', needsAttention: '' }));
    await assert.rejects(envelopeSync.setPackageManually('c1', { package: 'smart', note: 'Called the buyer' }), (e) => e.code === 'invalid_state');
  });
  // Which plans count comes from the signed agreement's frozen table.
  await withStubs(async () => {
    stub(AlarmContract, 'findById', () => q({ ...sentContract(), status: 'awaiting_payment', needsAttention: 'package_missing', priceTable: PRICE_ROWS }));
    stub(AlarmContract, 'findOneAndUpdate', () => {
      throw new Error('must not write');
    });
    await assert.rejects(envelopeSync.setPackageManually('c1', { package: 'gold', note: 'Called the buyer' }), (e) => e.code === 'invalid_package');
  });
});

module.exports = done();
