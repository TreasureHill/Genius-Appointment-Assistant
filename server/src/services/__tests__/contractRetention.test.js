const assert = require('assert');
const { t, group, done } = require('./contractHarness')(__filename);
const retention = require('../../workers/retentionWorker');
const setupRules = require('../contracts/setupRules');

// The daily retention pass (docs/clients-portal-design.md §4.7): codes, code
// sheets, emergency contacts and notes of agreements that ended more than
// SECRET_RETENTION_DAYS ago are deleted, the contract is marked purged and one
// secrets_purged event carries the counts. No database: the models are stubbed
// through retention._deps.

const D = (iso) => new Date(iso);
const MS_DAY = 24 * 60 * 60 * 1000;
const NOW = D('2026-08-20T08:29:00Z');

const contract = (over = {}) => ({
  _id: '64b000000000000000000041',
  number: 'GA-2026-00041',
  lot: 'l1',
  project: 'p1',
  status: 'canceled',
  isCurrent: true,
  updatedAt: D('2026-07-10T12:00:00Z'),
  billing: { endedAt: D('2026-07-01T12:00:00Z'), canceledAt: D('2026-06-15T12:00:00Z') },
  cancel: { at: D('2026-06-15T12:00:00Z') },
  envelope: {},
  ...over,
  alarm: {
    callList: [
      { name: 'Jane Example', relationship: 'Neighbour', phone: '416-555-0100', email: 'jane@example.com', hasKeys: true },
      { name: 'Sam Example', relationship: 'Friend', phone: '416-555-0101', email: '', hasKeys: false },
    ],
    setup: { notes: 'Dog in the yard', purgedAt: null },
    ...((over && over.alarm) || {}),
  },
});

// `pages` answer the first pass (ended agreements), `drafts` the second
// (restart drafts, R2-07), `sources` the look-up of the agreements those
// drafts were copied from.
function stubDeps({ pages = [[]], drafts = [[]], sources = [], secretsDeleted = 1, sheetsDeleted = 0, modified = 1, failOn = null } = {}) {
  const saved = { ...retention._deps };
  const h = { finds: [], draftFinds: [], sourceFinds: [], secretDeletes: [], sheetDeletes: [], updates: [], events: [], warnings: [] };
  let call = 0;
  let draftCall = 0;
  retention._deps.dbReady = () => true;
  retention._deps.AlarmContract = () => ({
    find: (filter) => {
      const q = { filter };
      if (filter && filter._id && Array.isArray(filter._id.$in)) {
        h.sourceFinds.push(q);
        return {
          select: (fields) => {
            q.fields = fields;
            return { lean: async () => sources.filter((row) => filter._id.$in.includes(String(row._id))) };
          },
        };
      }
      const isDraft = Boolean(filter && filter.regeneratedFrom);
      (isDraft ? h.draftFinds : h.finds).push(q);
      return {
        select: (fields) => {
          q.fields = fields;
          return {
            sort: (sort) => {
              q.sort = sort;
              return {
                limit: (n) => {
                  q.limit = n;
                  return { lean: async () => (isDraft ? drafts[draftCall++] : pages[call++]) || [] };
                },
              };
            },
          };
        },
      };
    },
    updateOne: async (filter, update) => {
      h.updates.push({ filter, update });
      return { modifiedCount: modified };
    },
  });
  retention._deps.AlarmSecret = () => ({
    deleteMany: async (q) => {
      if (failOn && String(q.contract) === failOn) throw new Error('database went away');
      h.secretDeletes.push(q);
      return { deletedCount: secretsDeleted };
    },
  });
  retention._deps.ContractDocument = () => ({
    deleteMany: async (q) => {
      h.sheetDeletes.push(q);
      return { deletedCount: sheetsDeleted };
    },
  });
  retention._deps.logContractEvent = async (ev) => {
    h.events.push(ev);
    return ev;
  };
  h.restore = () => Object.assign(retention._deps, saved);
  return h;
}

async function quietly(fn, sink = []) {
  const real = { log: console.log, warn: console.warn };
  console.log = (...a) => sink.push(a.join(' '));
  console.warn = (...a) => sink.push(a.join(' '));
  try {
    return await fn();
  } finally {
    console.log = real.log;
    console.warn = real.warn;
  }
}

group('when an agreement ended (endedAtOf)');
t('cancelled: the latest of billing.endedAt, billing.canceledAt and cancel.at', () => {
  assert.strictEqual(retention.endedAtOf(contract()).toISOString(), '2026-07-01T12:00:00.000Z', 'a cancel at period end ends with the period');
  const staffNow = contract({ billing: { endedAt: null, canceledAt: D('2026-06-15T12:00:00Z') }, cancel: { at: D('2026-06-16T09:00:00Z') } });
  assert.strictEqual(retention.endedAtOf(staffNow).toISOString(), '2026-06-16T09:00:00.000Z');
  const noSubscription = contract({ billing: {}, cancel: { at: D('2026-06-10T09:00:00Z') } });
  assert.strictEqual(retention.endedAtOf(noSubscription).toISOString(), '2026-06-10T09:00:00.000Z');
  const noDates = contract({ billing: {}, cancel: {} });
  assert.strictEqual(retention.endedAtOf(noDates).toISOString(), '2026-07-10T12:00:00.000Z', 'no date: the last update');
  assert.strictEqual(retention.endedAtOf(contract({ billing: {}, cancel: {}, updatedAt: null })), null, 'nothing at all: never due');
});
t('voided and declined: the envelope dates', () => {
  assert.strictEqual(retention.endedAtOf(contract({ status: 'voided', envelope: { voidedAt: D('2026-05-01T10:00:00Z') } })).toISOString(), '2026-05-01T10:00:00.000Z');
  assert.strictEqual(retention.endedAtOf(contract({ status: 'declined', envelope: { declinedAt: D('2026-05-02T10:00:00Z') } })).toISOString(), '2026-05-02T10:00:00.000Z');
  assert.strictEqual(retention.endedAtOf(contract({ status: 'voided', envelope: {} })).toISOString(), '2026-07-10T12:00:00.000Z');
});
t('a running, unsigned or draft agreement never ended, whatever isCurrent says', () => {
  for (const status of ['draft', 'sent', 'awaiting_payment', 'active', 'past_due', 'unpaid', '', undefined]) {
    assert.strictEqual(retention.endedAtOf(contract({ status, isCurrent: false })), null, String(status));
  }
  assert.strictEqual(retention.endedAtOf(null), null);
});

group('isPurgeDue');
t(`more than SECRET_RETENTION_DAYS (${setupRules.SECRET_RETENTION_DAYS}) days after the end, once`, () => {
  assert.strictEqual(setupRules.SECRET_RETENTION_DAYS, 30, 'the agreement prints the same number');
  const c = contract(); // ended 2026-07-01 12:00
  const at = (iso) => retention.isPurgeDue(c, D(iso));
  assert.strictEqual(at('2026-07-31T12:00:00Z'), false, 'exactly 30 days: not yet');
  assert.strictEqual(at('2026-07-31T12:00:01Z'), true);
  assert.strictEqual(retention.isPurgeDue(contract({ alarm: { setup: { purgedAt: D('2026-08-01T00:00:00Z') } } }), NOW), false, 'already purged');
  assert.strictEqual(retention.isPurgeDue(contract({ status: 'active', isCurrent: false }), NOW), false, 'a live contract is never purged');
  assert.strictEqual(retention.isPurgeDue(c, D('2026-07-20T00:00:00Z'), 10), true, 'the day count is a parameter');
  assert.strictEqual(retention.isPurgeDue(null, NOW), false);
});

group('runOnce');
t('without a database it does nothing', async () => {
  const saved = retention._deps.dbReady;
  retention._deps.dbReady = () => false;
  try {
    assert.deepStrictEqual(await retention.runOnce({ now: NOW }), { skipped: 'no_db' });
  } finally {
    retention._deps.dbReady = saved;
  }
});
t('a due contract: secret and code sheets deleted first, then contacts and notes emptied and the purge marked (compare-and-set), one event with counts only', async () => {
  const c = contract();
  const h = stubDeps({ pages: [[c]], secretsDeleted: 1, sheetsDeleted: 2 });
  const logs = [];
  let r;
  try {
    r = await quietly(() => retention.runOnce({ now: NOW }), logs);
  } finally {
    h.restore();
  }
  assert.deepStrictEqual(r, { checked: 1, purged: 1, drafts: 0, secrets: 1, codeSheets: 2, contacts: 2, notes: 1, failed: 0 });
  assert.deepStrictEqual(h.finds[0].filter, { 'alarm.setup.purgedAt': null, $or: [{ isCurrent: false }, { status: { $in: ['canceled', 'voided', 'declined'] } }] });
  assert.deepStrictEqual(h.finds[0].sort, { _id: 1 });
  assert.ok(h.finds[0].fields.includes('alarm.callList') && h.finds[0].fields.includes('billing.endedAt'), h.finds[0].fields);
  assert.deepStrictEqual(h.secretDeletes, [{ contract: c._id }]);
  assert.deepStrictEqual(h.sheetDeletes, [{ contract: c._id, kind: 'code_sheet' }]);
  assert.deepStrictEqual(h.updates, [
    {
      filter: { _id: c._id, 'alarm.setup.purgedAt': null },
      update: {
        $set: {
          'alarm.callList': [],
          'alarm.setup.notes': '',
          'alarm.setup.pendingSync': false,
          'alarm.setup.purgedAt': NOW,
          'alarm.documents.codeSheet': null,
          'alarm.documents.codeSheetGeneratedAt': null,
        },
      },
    },
  ]);
  assert.strictEqual(h.events.length, 1);
  const ev = h.events[0];
  assert.strictEqual(ev.type, 'secrets_purged');
  assert.strictEqual(ev.actor, 'system');
  assert.deepStrictEqual(ev.contract, { _id: c._id, lot: 'l1', project: 'p1', number: 'GA-2026-00041' }, 'the contacts are not handed on');
  assert.deepStrictEqual(ev.meta, { secrets: 1, codeSheets: 2, contacts: 2, notes: 1, retentionDays: 30, endedAt: D('2026-07-01T12:00:00Z') });
  // Counts and kinds only: no contact, phone, email or note reaches the event or the log.
  const text = JSON.stringify(ev) + logs.join('\n');
  for (const secret of ['Jane Example', 'Sam Example', '416-555-0100', 'jane@example.com', 'Dog in the yard', 'Neighbour']) {
    assert.ok(!text.includes(secret), `leaked ${secret}`);
  }
  assert.ok(logs.some((l) => l.startsWith('[retention] 1 agreement(s) purged, 0 unsigned restart draft(s) cleared')), logs.join('\n'));
});
t('not due yet, live, or a lost race: nothing deleted or nothing logged', async () => {
  const recent = contract({ _id: '64b000000000000000000042', billing: { endedAt: D('2026-08-10T12:00:00Z') } });
  const live = contract({ _id: '64b000000000000000000043', status: 'active', isCurrent: false });
  const h = stubDeps({ pages: [[recent, live]] });
  let r;
  try {
    r = await quietly(() => retention.runOnce({ now: NOW }));
  } finally {
    h.restore();
  }
  assert.deepStrictEqual(r, { checked: 2, purged: 0, drafts: 0, secrets: 0, codeSheets: 0, contacts: 0, notes: 0, failed: 0 });
  assert.strictEqual(h.secretDeletes.length + h.sheetDeletes.length + h.updates.length + h.events.length, 0);
  // Another run marked it first: the deletes were harmless repeats, no second event.
  const raced = stubDeps({ pages: [[contract()]], modified: 0 });
  try {
    r = await quietly(() => retention.runOnce({ now: NOW }));
  } finally {
    raced.restore();
  }
  assert.strictEqual(r.purged, 0);
  assert.strictEqual(raced.events.length, 0);
});
t('a contract that never had codes or contacts is only marked, without an event', async () => {
  const empty = contract({ alarm: { callList: [], setup: { notes: '  ', purgedAt: null } } });
  const h = stubDeps({ pages: [[empty]], secretsDeleted: 0, sheetsDeleted: 0 });
  let r;
  try {
    r = await quietly(() => retention.runOnce({ now: NOW }));
  } finally {
    h.restore();
  }
  assert.deepStrictEqual(r, { checked: 1, purged: 1, drafts: 0, secrets: 0, codeSheets: 0, contacts: 0, notes: 0, failed: 0 });
  assert.strictEqual(h.updates.length, 1, 'marked, so it is not read again tomorrow');
  assert.strictEqual(h.events.length, 0);
});
t('pages through every candidate by _id; a failure on one contract is counted and the pass goes on', async () => {
  const page1 = Array.from({ length: 200 }, (_, i) => contract({ _id: `64b0000000000000000${String(10000 + i)}`, billing: { endedAt: D('2026-08-15T00:00:00Z') } }));
  const bad = contract({ _id: '64b0000000000000000aaaaa' });
  const good = contract({ _id: '64b0000000000000000bbbbb', status: 'declined', envelope: { declinedAt: D('2026-06-01T00:00:00Z') } });
  const h = stubDeps({ pages: [page1, [bad, good]], failOn: bad._id });
  const logs = [];
  let r;
  try {
    r = await quietly(() => retention.runOnce({ now: NOW }), logs);
  } finally {
    h.restore();
  }
  assert.strictEqual(h.finds.length, 2);
  assert.deepStrictEqual(h.finds[1].filter._id, { $gt: page1[199]._id });
  assert.strictEqual(h.finds[0].limit, 200);
  assert.deepStrictEqual(r, { checked: 202, purged: 1, drafts: 0, secrets: 1, codeSheets: 0, contacts: 2, notes: 1, failed: 1 });
  assert.deepStrictEqual(h.updates.map((u) => u.filter._id), [good._id], 'the failed one is not marked: it is tried again tomorrow');
  assert.ok(logs.some((l) => l.includes('[retention] purge failed') && l.includes(bad._id)), logs.join('\n'));
});
t('one pass at a time', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const h = stubDeps();
  const realFind = retention._deps.AlarmContract;
  retention._deps.AlarmContract = () => ({
    find: () => ({ select: () => ({ sort: () => ({ limit: () => ({ lean: () => gate.then(() => []) }) }) }) }),
  });
  try {
    const first = retention.runOnce({ now: NOW });
    assert.deepStrictEqual(await retention.runOnce({ now: NOW }), { skipped: 'running' });
    release();
    assert.strictEqual((await first).checked, 0);
  } finally {
    retention._deps.AlarmContract = realFind;
    h.restore();
  }
});

group('restart drafts holding a copied setup (R2-07)');
const SOURCE = {
  _id: '64b000000000000000000002',
  number: 'GA-2026-00002',
  status: 'canceled',
  updatedAt: D('2026-05-12T12:00:00Z'),
  billing: { endedAt: D('2026-05-10T12:00:00Z') },
  cancel: { at: D('2026-05-10T12:00:00Z') },
  envelope: {},
};
// Copied on 2026-05-20 (Start again, same household), never touched since.
const restartDraft = (over = {}) =>
  contract({
    _id: '64b000000000000000000018',
    number: 'GA-2026-00018',
    status: 'draft',
    isCurrent: true,
    regeneratedFrom: SOURCE._id,
    createdAt: D('2026-05-20T15:00:00Z'),
    updatedAt: D('2026-05-20T15:00:00Z'),
    billing: {},
    cancel: {},
    ...over,
    alarm: { codesVersion: 1, documents: { codeSheet: null }, ...((over && over.alarm) || {}) },
  });
t('due once both the draft and the agreement it was copied from have been quiet for SECRET_RETENTION_DAYS + 30 days', () => {
  assert.strictEqual(retention.RESTART_GRACE_DAYS, 30);
  const d = restartDraft();
  // NOW is 2026-08-20: source ended 102 days ago, draft untouched for 92 days.
  assert.strictEqual(retention.isRestartCopyDue(d, SOURCE, NOW), true);
  const at = (iso) => retention.isRestartCopyDue(d, SOURCE, D(iso));
  assert.strictEqual(at('2026-07-19T15:00:00Z'), false, 'exactly 60 days after the last change: not yet');
  assert.strictEqual(at('2026-07-19T15:00:01Z'), true);
  assert.strictEqual(retention.isRestartCopyDue(restartDraft({ updatedAt: D('2026-08-10T09:00:00Z') }), SOURCE, NOW), false, 'staff changed it 10 days ago');
  const lateEnd = { ...SOURCE, billing: { endedAt: D('2026-07-01T12:00:00Z') } };
  assert.strictEqual(retention.isRestartCopyDue(d, lateEnd, NOW), false, 'the old agreement ran to 2026-07-01 (cancelled at period end): only 50 days');
  assert.strictEqual(retention.isRestartCopyDue(restartDraft({ status: 'sent' }), SOURCE, NOW), true, 'sent but never signed (paper, or an envelope nobody touches)');
  for (const status of ['awaiting_payment', 'active', 'canceled', 'voided']) {
    assert.strictEqual(retention.isRestartCopyDue(restartDraft({ status }), SOURCE, NOW), false, `${status}: signed or ended, the first pass decides`);
  }
  assert.strictEqual(retention.isRestartCopyDue(restartDraft({ regeneratedFrom: null }), SOURCE, NOW), false, 'not a restart');
  assert.strictEqual(retention.isRestartCopyDue(restartDraft({ alarm: { setup: { purgedAt: NOW } } }), SOURCE, NOW), false);
  assert.strictEqual(retention.isRestartCopyDue(d, null, NOW), true, 'source gone: the draft creation date stands in for its end');
  assert.strictEqual(retention.isRestartCopyDue(restartDraft({ createdAt: D('2026-08-01T00:00:00Z'), updatedAt: D('2026-05-20T15:00:00Z') }), null, NOW), false);
  assert.strictEqual(retention.isRestartCopyDue(null, SOURCE, NOW), false);
});
t('runOnce clears an abandoned restart draft: copied codes and code sheets deleted, contacts, notes and codes markers emptied (compare-and-set), not marked purged, one event with counts only', async () => {
  const d = restartDraft();
  const h = stubDeps({ pages: [[]], drafts: [[d]], sources: [SOURCE], secretsDeleted: 1, sheetsDeleted: 1 });
  const logs = [];
  let r;
  try {
    r = await quietly(() => retention.runOnce({ now: NOW }), logs);
  } finally {
    h.restore();
  }
  assert.deepStrictEqual(r, { checked: 1, purged: 0, drafts: 1, secrets: 1, codeSheets: 1, contacts: 2, notes: 1, failed: 0 });
  const quietBefore = D('2026-06-21T08:29:00Z'); // NOW - 60 days
  assert.deepStrictEqual(h.draftFinds[0].filter, {
    regeneratedFrom: { $ne: null },
    status: { $in: ['draft', 'sent'] },
    'alarm.setup.purgedAt': null,
    updatedAt: { $lt: quietBefore },
    $or: [
      { 'alarm.callList.0': { $exists: true } },
      { 'alarm.codesVersion': { $gt: 0 } },
      { 'alarm.documents.codeSheet': { $ne: null } },
      { 'alarm.setup.notes': { $nin: ['', null] } },
    ],
  });
  assert.deepStrictEqual(h.sourceFinds.map((q) => q.filter), [{ _id: { $in: [SOURCE._id] } }], 'the sources are read once per page');
  assert.ok(h.draftFinds[0].fields.includes('regeneratedFrom') && h.sourceFinds[0].fields.includes('billing.endedAt'));
  assert.deepStrictEqual(h.secretDeletes, [{ contract: d._id }]);
  assert.deepStrictEqual(h.sheetDeletes, [{ contract: d._id, kind: 'code_sheet' }]);
  assert.deepStrictEqual(h.updates, [
    {
      filter: { _id: d._id, status: { $in: ['draft', 'sent'] }, 'alarm.setup.purgedAt': null, updatedAt: { $lt: quietBefore } },
      update: {
        $set: {
          'alarm.callList': [],
          'alarm.setup.notes': '',
          'alarm.setup.pendingSync': false,
          'alarm.setup.status': '',
          'alarm.codesVersion': 0,
          'alarm.codesGeneratedAt': null,
          'alarm.codesSource': '',
          'alarm.documents.codeSheet': null,
          'alarm.documents.codeSheetGeneratedAt': null,
        },
      },
    },
  ]);
  assert.ok(!('alarm.setup.purgedAt' in h.updates[0].update.$set), 'the draft stays usable: a signature later starts the setup afresh');
  assert.strictEqual(h.events.length, 1);
  const ev = h.events[0];
  assert.strictEqual(ev.type, 'secrets_purged');
  assert.strictEqual(ev.actor, 'system');
  assert.deepStrictEqual(ev.contract, { _id: d._id, lot: 'l1', project: 'p1', number: 'GA-2026-00018' });
  assert.strictEqual(
    ev.message,
    'Codes, code sheets, emergency contacts and notes copied from GA-2026-00002 deleted: this agreement was not signed or changed for 60 days, and GA-2026-00002 ended more than 60 days ago'
  );
  assert.deepStrictEqual(ev.meta, {
    secrets: 1,
    codeSheets: 1,
    contacts: 2,
    notes: 1,
    retentionDays: 30,
    graceDays: 30,
    restartCopy: true,
    copiedFrom: SOURCE._id,
    copiedFromNumber: 'GA-2026-00002',
    endedAt: D('2026-05-10T12:00:00Z'),
  });
  const text = JSON.stringify(ev) + logs.join('\n');
  for (const secret of ['Jane Example', 'Sam Example', '416-555-0100', 'jane@example.com', 'Dog in the yard', 'Neighbour']) {
    assert.ok(!text.includes(secret), `leaked ${secret}`);
  }
  assert.ok(logs.some((l) => l.startsWith('[retention] 0 agreement(s) purged, 1 unsigned restart draft(s) cleared')), logs.join('\n'));
});
t('a restart draft changed recently, copied from an agreement that ended late, or edited during the run keeps its setup', async () => {
  const edited = restartDraft({ _id: '64b000000000000000000019', updatedAt: D('2026-08-01T09:00:00Z') });
  const lateSource = { ...SOURCE, _id: '64b000000000000000000003', billing: { endedAt: D('2026-07-15T12:00:00Z') } };
  const late = restartDraft({ _id: '64b000000000000000000020', regeneratedFrom: lateSource._id });
  const h = stubDeps({ drafts: [[edited, late]], sources: [SOURCE, lateSource] });
  let r;
  try {
    r = await quietly(() => retention.runOnce({ now: NOW }));
  } finally {
    h.restore();
  }
  assert.deepStrictEqual(r, { checked: 2, purged: 0, drafts: 0, secrets: 0, codeSheets: 0, contacts: 0, notes: 0, failed: 0 });
  assert.strictEqual(h.secretDeletes.length + h.sheetDeletes.length + h.updates.length + h.events.length, 0);
  // Staff saved the draft between the read and the write: the compare-and-set
  // misses, nothing is counted and no event is logged.
  const raced = stubDeps({ drafts: [[restartDraft()]], sources: [SOURCE], modified: 0 });
  try {
    r = await quietly(() => retention.runOnce({ now: NOW }));
  } finally {
    raced.restore();
  }
  assert.strictEqual(r.drafts, 0);
  assert.strictEqual(raced.events.length, 0);
});

group('module shape');
t('start and runOnce stay exported (workers/index.js starts it)', () => {
  assert.strictEqual(typeof retention.start, 'function');
  assert.strictEqual(typeof retention.runOnce, 'function');
  assert.deepStrictEqual([...retention.ENDED_STATUSES], ['canceled', 'voided', 'declined']);
  assert.ok(MS_DAY > 0);
});

module.exports = done();
