/**
 * The Contracts list rows (docs/clients-portal-design.md §10 Contracts):
 * GET /api/contracts adds `updatedAt` (the newest history event, not the
 * document's updatedAt, which every DocuSign poll moves) and the facts behind
 * the "Next step" column: whose turn it is to sign, a countersignature still
 * open, a signing email that bounced, a signed copy never delivered, setup
 * changes not copied to the monitoring centre, portal messages, a cancel
 * request, monitoring live.
 *
 * Pure helper (routes/contracts.js listRowExtras), the page enrichment with
 * stubbed models (withListExtras through router._deps) and the real route
 * over HTTP with metrics.listRows stubbed. No database. Fictional data.
 *
 * Run: node server/src/services/__tests__/contractListRows.test.js
 * (also part of npm run test:contracts).
 */
const assert = require('assert');
const http = require('http');
const express = require('express');
const mongoose = require('mongoose');
const { t, group, done } = require('./contractHarness')(__filename);
const router = require('../../routes/contracts');
const metrics = require('../contracts/metrics');

const D = (iso) => new Date(iso);
const oid = () => new mongoose.Types.ObjectId();
const CREATED = D('2026-12-01T14:00:00Z');
const LAST = { type: 'recipient_signed', createdAt: D('2026-12-16T18:30:00Z') };
const signer = (name, o = {}) => ({ name, email: `${name.split(' ')[0].toLowerCase()}@example.com`, signs: true, signStatus: 'sent', ...o });

group('listRowExtras (pure)');
t('updatedAt is the newest event; without one, the creation time', () => {
  const c = { status: 'draft', createdAt: CREATED };
  const x = router.listRowExtras(c, LAST);
  assert.strictEqual(x.updatedAt.toISOString(), '2026-12-16T18:30:00.000Z');
  assert.strictEqual(x.lastEventType, 'recipient_signed');
  const y = router.listRowExtras(c, null);
  assert.strictEqual(y.updatedAt.toISOString(), CREATED.toISOString());
  assert.strictEqual(y.lastEventType, '');
  assert.strictEqual(router.listRowExtras({}, null).updatedAt, null);
  assert.doesNotThrow(() => router.listRowExtras(null, null));
});

t('a draft has nothing to wait for and every flag off', () => {
  assert.deepStrictEqual(router.listRowExtras({ status: 'draft', createdAt: CREATED, purchasers: [signer('Jane Example')] }, null), {
    updatedAt: CREATED,
    lastEventType: '',
    waitingFor: '',
    countersignWaiting: false,
    signEmailProblem: false,
    copyMissing: false,
    setupPendingSync: false,
    setupPurged: false,
    openRequests: 0,
    cancelRequested: false,
    monitoringLive: false,
    offerPlans: [],
  });
});

t('offerPlans: the offered plans before signing only, in order, keys required', () => {
  const offer = [
    { key: 'basic', source: 'catalog', label: '', unitCents: null },
    { key: 'c_ab12cd', source: 'custom', label: 'Cottage monitoring', desc: 'Seasonal home', unitCents: 1999 },
    { key: '', label: 'Broken row' },
  ];
  const plans = [
    { key: 'basic', label: '' },
    { key: 'c_ab12cd', label: 'Cottage monitoring' },
  ];
  assert.deepStrictEqual(router.listRowExtras({ status: 'draft', offer }, null).offerPlans, plans);
  assert.deepStrictEqual(router.listRowExtras({ status: 'sent', offer }, null).offerPlans, plans);
  // Signed or ended: the plan is the contract's package, not the offer.
  for (const status of ['awaiting_payment', 'active', 'past_due', 'unpaid', 'canceled', 'declined', 'voided']) {
    assert.deepStrictEqual(router.listRowExtras({ status, offer }, null).offerPlans, [], status);
  }
  // A legacy contract without an offer (every catalog plan) has none listed.
  assert.deepStrictEqual(router.listRowExtras({ status: 'draft' }, null).offerPlans, []);
  // Prices and descriptions never ride along.
  assert.ok(!JSON.stringify(router.listRowExtras({ status: 'draft', offer }, null)).includes('1999'));
  assert.ok(router.LIST_EXTRA_FIELDS.split(' ').includes('offer.key') && router.LIST_EXTRA_FIELDS.split(' ').includes('offer.label'));
});

t('sent: the first signer in routing order who has not signed', () => {
  const c = {
    status: 'sent',
    envelope: { status: 'sent' },
    purchasers: [signer('Jane Example', { routingOrder: 1, signStatus: 'completed' }), signer('John Example', { routingOrder: 2 })],
  };
  assert.strictEqual(router.listRowExtras(c, null).waitingFor, 'John Example');
  // Routing order wins over the list order.
  const reversed = {
    ...c,
    purchasers: [signer('Jane Example', { routingOrder: 2 }), signer('John Example', { routingOrder: 1, signStatus: 'signed' })],
  };
  assert.strictEqual(router.listRowExtras(reversed, null).waitingFor, 'Jane Example');
  // No routing order yet: the list order.
  const unsent = { ...c, purchasers: [signer('Jane Example'), signer('John Example')] };
  assert.strictEqual(router.listRowExtras(unsent, null).waitingFor, 'Jane Example');
  // A purchaser who does not sign is never waited for.
  const listed = { ...c, purchasers: [signer('Jane Example', { signs: false }), signer('John Example')] };
  assert.strictEqual(router.listRowExtras(listed, null).waitingFor, 'John Example');
});

t('sent: every purchaser signed → the company countersignature, when there is one', () => {
  const base = {
    status: 'sent',
    envelope: { status: 'sent' },
    purchasers: [signer('Jane Example', { routingOrder: 1, signStatus: 'completed' })],
  };
  const direct = { ...base, companySigner: { recipientId: '2', signStatus: 'sent' } };
  const x = router.listRowExtras(direct, null);
  assert.strictEqual(x.waitingFor, '');
  assert.strictEqual(x.countersignWaiting, true);
  assert.strictEqual(router.listRowExtras({ ...direct, companySigner: { recipientId: '2', signStatus: 'completed' } }, null).countersignWaiting, false);
  // A remote agreement has no company signer: nobody to wait for.
  const remote = router.listRowExtras({ ...base, companySigner: { recipientId: '', signStatus: '' } }, null);
  assert.strictEqual(remote.waitingFor, '');
  assert.strictEqual(remote.countersignWaiting, false);
  // The envelope already completed: nothing is waited for either.
  const finished = router.listRowExtras({ ...direct, envelope: { status: 'completed' }, purchasers: [signer('Jane Example')] }, null);
  assert.strictEqual(finished.waitingFor, '');
  assert.strictEqual(finished.countersignWaiting, false);
  // Only a sent contract waits for anyone.
  assert.strictEqual(router.listRowExtras({ ...direct, status: 'active', purchasers: [signer('Jane Example')] }, null).waitingFor, '');
});

t('signing email problem: only while the agreement is out for signature', () => {
  const problem = { signEmailProblem: { at: D('2026-12-16T12:00:00Z'), message: 'Mailbox not found' } };
  assert.strictEqual(router.listRowExtras({ status: 'sent', envelope: { status: 'sent', ...problem } }, null).signEmailProblem, true);
  assert.strictEqual(router.listRowExtras({ status: 'sent', envelope: { status: 'sent', signEmailProblem: { at: null } } }, null).signEmailProblem, false);
  assert.strictEqual(router.listRowExtras({ status: 'voided', envelope: { status: 'voided', ...problem } }, null).signEmailProblem, false);
});

t('signed copy missing: an alert, no copy sent, none handed over, signed statuses only', () => {
  const alert = { copyAlertAt: D('2026-12-15T12:00:00Z') };
  assert.strictEqual(router.listRowExtras({ status: 'active', documents: alert }, null).copyMissing, true);
  assert.strictEqual(router.listRowExtras({ status: 'awaiting_payment', documents: alert }, null).copyMissing, true);
  assert.strictEqual(router.listRowExtras({ status: 'active', documents: { ...alert, copySentAt: D('2026-12-16T12:00:00Z') } }, null).copyMissing, false);
  assert.strictEqual(router.listRowExtras({ status: 'active', documents: { ...alert, copyReceivedAt: D('2026-12-16T12:00:00Z') } }, null).copyMissing, false);
  assert.strictEqual(router.listRowExtras({ status: 'canceled', documents: alert }, null).copyMissing, false);
  assert.strictEqual(router.listRowExtras({ status: 'active', documents: {} }, null).copyMissing, false);
});

t('setup, portal messages, cancel request and monitoring live', () => {
  const c = {
    status: 'active',
    alarm: { setup: { pendingSync: true, purgedAt: null } },
    portal: { openRequests: 2 },
    cancelRequest: { requestedAt: D('2026-12-14T12:00:00Z'), handledAt: null },
    monitoringStartedAt: D('2026-12-10T12:00:00Z'),
  };
  const x = router.listRowExtras(c, null);
  assert.strictEqual(x.setupPendingSync, true);
  assert.strictEqual(x.setupPurged, false);
  assert.strictEqual(x.openRequests, 2);
  assert.strictEqual(x.cancelRequested, true);
  assert.strictEqual(x.monitoringLive, true);
  const handled = router.listRowExtras({ ...c, cancelRequest: { ...c.cancelRequest, handledAt: D('2026-12-15T12:00:00Z') } }, null);
  assert.strictEqual(handled.cancelRequested, false);
  assert.strictEqual(router.listRowExtras({ status: 'canceled', alarm: { setup: { purgedAt: D('2026-12-15T12:00:00Z') } } }, null).setupPurged, true);
  for (const bad of [-3, 'x', null, undefined, 1.7]) {
    const n = router.listRowExtras({ status: 'active', portal: { openRequests: bad } }, null).openRequests;
    assert.ok(Number.isInteger(n) && n >= 0, `openRequests ${bad} → ${n}`);
  }
});

t('the extra projection never reads codes, tokens or links', () => {
  for (const f of router.LIST_EXTRA_FIELDS.split(/\s+/)) {
    assert.ok(!/code|token|secret|pin|passphrase|link|url/i.test(f), f);
  }
});

group('withListExtras (stubbed models)');
const savedDeps = { ...router._deps };
function stubModels({ docs = [], events = [], fail = false } = {}) {
  const seen = { find: [], select: [], aggregate: [] };
  router._deps.AlarmContract = () => ({
    find(q) {
      seen.find.push(q);
      return {
        select(f) {
          seen.select.push(f);
          return { lean: async () => (fail ? Promise.reject(new Error('read failed')) : docs) };
        },
      };
    },
  });
  router._deps.ContractEvent = () => ({
    aggregate: async (pipeline) => {
      seen.aggregate.push(pipeline);
      return events;
    },
  });
  return seen;
}
function restoreDeps() {
  for (const k of Object.keys(router._deps)) delete router._deps[k];
  Object.assign(router._deps, savedDeps);
}

t('merges each row with its own contract and newest event', async () => {
  const a = oid();
  const b = oid();
  const seen = stubModels({
    docs: [
      { _id: b, status: 'sent', createdAt: CREATED, envelope: { status: 'sent' }, purchasers: [signer('John Example', { routingOrder: 1 })] },
      { _id: a, status: 'active', createdAt: CREATED, portal: { openRequests: 1 } },
    ],
    events: [{ _id: a, type: 'payment_succeeded', createdAt: D('2026-12-16T09:00:00Z') }],
  });
  try {
    const out = await router.withListExtras({ items: [{ _id: a, number: 'GA-0001', status: 'active' }, { _id: b, number: 'GA-0002', status: 'sent' }], total: 2, page: 1, pages: 1, limit: 50 });
    assert.deepStrictEqual({ total: out.total, page: out.page, pages: out.pages, limit: out.limit }, { total: 2, page: 1, pages: 1, limit: 50 });
    assert.strictEqual(out.items[0].number, 'GA-0001', 'row order and row fields kept');
    assert.strictEqual(out.items[0].openRequests, 1);
    assert.strictEqual(out.items[0].lastEventType, 'payment_succeeded');
    assert.strictEqual(out.items[0].updatedAt.toISOString(), '2026-12-16T09:00:00.000Z');
    assert.strictEqual(out.items[1].waitingFor, 'John Example');
    assert.strictEqual(out.items[1].updatedAt.toISOString(), CREATED.toISOString(), 'no event: the creation time');
    // One read of each collection, for exactly the page's ids.
    assert.strictEqual(seen.find.length, 1);
    assert.deepStrictEqual(seen.find[0]._id.$in.map(String), [String(a), String(b)]);
    assert.strictEqual(seen.select[0], router.LIST_EXTRA_FIELDS);
    assert.strictEqual(seen.aggregate.length, 1);
    const [match, sort, groupStage] = seen.aggregate[0];
    assert.deepStrictEqual(match.$match.contract.$in.map(String), [String(a), String(b)]);
    // V-05: reads kept for the audit are not the last update.
    assert.deepStrictEqual(match.$match.$nor, [{ type: { $in: ['codes_viewed', 'contacts_viewed', 'portal_login'] } }, { type: 'document_generated', 'meta.stored': false }]);
    assert.deepStrictEqual(router.READ_ONLY_EVENT_TYPES, ['codes_viewed', 'contacts_viewed', 'portal_login']);
    assert.deepStrictEqual(sort.$sort, { contract: 1, createdAt: -1 });
    assert.deepStrictEqual(groupStage.$group, { _id: '$contract', type: { $first: '$type' }, createdAt: { $first: '$createdAt' } });
  } finally {
    restoreDeps();
  }
});

t('an empty page reads nothing; a failed read leaves the rows as they are', async () => {
  let seen = stubModels();
  try {
    const empty = { items: [], total: 0, page: 1, pages: 1, limit: 50 };
    assert.strictEqual(await router.withListExtras(empty), empty);
    assert.strictEqual(seen.find.length + seen.aggregate.length, 0);
    seen = stubModels({ fail: true });
    const page = { items: [{ _id: oid(), status: 'draft' }], total: 1, page: 1, pages: 1, limit: 50 };
    const warn = console.warn;
    const warnings = [];
    console.warn = (...a) => warnings.push(a.join(' '));
    try {
      assert.strictEqual(await router.withListExtras(page), page);
    } finally {
      console.warn = warn;
    }
    assert.strictEqual(warnings.length, 1);
    assert.ok(/list row extras failed: read failed/.test(warnings[0]));
  } finally {
    restoreDeps();
  }
});

t('a row whose contract is gone meanwhile still gets its fallbacks', async () => {
  const gone = oid();
  stubModels({ docs: [], events: [] });
  try {
    const out = await router.withListExtras({ items: [{ _id: gone, status: 'draft', createdAt: CREATED }], total: 1, page: 1, pages: 1, limit: 50 });
    assert.strictEqual(out.items[0].updatedAt.toISOString(), CREATED.toISOString());
    assert.strictEqual(out.items[0].waitingFor, '');
  } finally {
    restoreDeps();
  }
});

group('GET /api/contracts over HTTP (metrics.listRows stubbed)');
t('the list route returns the rows with their extra facts and passes the query through', async () => {
  const id = oid();
  const realListRows = metrics.listRows;
  const queries = [];
  metrics.listRows = async (q) => {
    queries.push(q);
    return { items: [{ _id: id, number: 'GA-0003', status: 'sent', createdAt: CREATED }], total: 1, page: 1, pages: 1, limit: 50 };
  };
  stubModels({
    docs: [{ _id: id, status: 'sent', createdAt: CREATED, envelope: { status: 'sent', signEmailProblem: { at: D('2026-12-16T12:00:00Z') } }, purchasers: [signer('Jane Example')] }],
    events: [{ _id: id, type: 'email_failed', createdAt: D('2026-12-16T12:00:00Z') }],
  });
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = { username: 'staff.example', role: 'admin' };
    next();
  });
  app.use('/api/contracts', router);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/contracts?status=draft,sent&clientType=custom&q=Example`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.deepStrictEqual(queries[0], { status: 'draft,sent', clientType: 'custom', q: 'Example' });
    assert.strictEqual(body.total, 1);
    const row = body.items[0];
    assert.strictEqual(row.number, 'GA-0003');
    assert.strictEqual(row.waitingFor, 'Jane Example');
    assert.strictEqual(row.signEmailProblem, true);
    assert.strictEqual(row.lastEventType, 'email_failed');
    assert.strictEqual(row.updatedAt, '2026-12-16T12:00:00.000Z');
    assert.ok(!JSON.stringify(row).includes('jane@example.com'), 'the extras carry names only');
  } finally {
    metrics.listRows = realListRows;
    restoreDeps();
    await new Promise((r) => server.close(r));
  }
});

module.exports = done();
