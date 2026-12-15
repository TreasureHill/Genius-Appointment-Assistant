/**
 * Writes that cross the line between the two modules
 * (docs/users-modules-design.md §2), over HTTP through the real routers with
 * stubbed models (no database):
 *   - POST /api/sheets/imports/:id/revert (Genius Appointments staff) keeps
 *     every lot it created that has an Alarm Monitoring contract, even a
 *     draft, like DELETE /api/lots/:id and bulk-delete do, and says how many
 *     it kept (sheetParser.revert);
 *   - POST /api/contracts (Alarm Monitoring staff) writes the lot's buyers
 *     and model ("save to the lot") only for a caller who also has Genius
 *     Appointments access; for everyone else the flag is ignored.
 * Fictional people and addresses only.
 */
const assert = require('assert');
const http = require('http');
const express = require('express');
const mongoose = require('mongoose');
const { t, group, done } = require('./contractHarness')(__filename);
const Lot = require('../../models/Lot');
const Project = require('../../models/Project');
const Outbox = require('../../models/Outbox');
const ImportBatch = require('../../models/ImportBatch');
const AlarmContract = require('../../models/AlarmContract');
const ContractEvent = require('../../models/ContractEvent');
const ContractPayment = require('../../models/ContractPayment');
const ContractDocument = require('../../models/ContractDocument');
const PortalUser = require('../../models/PortalUser');
const Setting = require('../../models/Setting');

const restores = [];
function patch(obj, key, value) {
  const had = Object.prototype.hasOwnProperty.call(obj, key);
  const prev = obj[key];
  obj[key] = value;
  restores.push(() => {
    if (had) obj[key] = prev;
    else delete obj[key];
  });
}
// A thenable query chain that resolves to `value`.
function chain(value) {
  const c = {};
  for (const m of ['populate', 'select', 'sort', 'limit', 'skip']) c[m] = () => c;
  c.lean = () => Promise.resolve(value);
  c.then = (ok, ko) => Promise.resolve(value).then(ok, ko);
  return c;
}
const oid = () => new mongoose.Types.ObjectId();
const ids = (list) => list.map(String).sort();

// req.user as middleware/auth builds it (§4.2).
const USERS = {
  appt: { id: 'u1', username: 'appt', role: 'member', admin: false, modules: { appointments: 'staff', monitoring: 'none' } },
  mon: { id: 'u2', username: 'mon', role: 'member', admin: false, modules: { appointments: 'none', monitoring: 'staff' } },
  monmgr: { id: 'u3', username: 'monmgr', role: 'member', admin: false, modules: { appointments: 'none', monitoring: 'manager' } },
  both: { id: 'u4', username: 'both', role: 'member', admin: false, modules: { appointments: 'staff', monitoring: 'staff' } },
  admin: { id: 'u5', username: 'boss', role: 'admin', admin: true, modules: { appointments: 'manager', monitoring: 'manager' } },
};

let server;
let base;
async function send(as, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'x-as': as, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

// ---------------------------------------------------------------------------
// The stores the stubs read and write
// ---------------------------------------------------------------------------

const db = {
  batches: new Map(), // id → batch (a plain object with save())
  lots: new Map(), // id → { _id, project }
  contractLots: [], // lot ids that have an AlarmContract (any status)
  projects: new Set(),
  calls: { distinct: [], outboxDelete: [], lotDelete: [], projectDelete: [] },
};
function addBatch({ createdLots, createdProjects = [] }) {
  const batch = {
    _id: oid(),
    status: 'committed',
    createdLots,
    createdProjects,
    updatedLotSnapshots: [],
    revertedAt: null,
    async save() {
      return this;
    },
  };
  db.batches.set(String(batch._id), batch);
  return batch;
}
function addLot(project) {
  const lot = { _id: oid(), project };
  db.lots.set(String(lot._id), lot);
  return lot._id;
}

// POST /api/contracts: one lot, the contracts saved, the lot writes and the
// contract events.
const LOT_ID = new mongoose.Types.ObjectId('64d0000000000000000000a1');
const PROJECT_ID = new mongoose.Types.ObjectId('64e0000000000000000000a1');
const created = { contracts: new Map(), lotUpdates: [], events: [] };
let numberSeq = 0;
function contractLot() {
  const buyers = [
    { role: 'buyer', name: 'Jordan Example', email: 'jordan@example.com', phone: '555-0100', optedOut: true },
    { role: 'coBuyer', name: 'Sam Example', email: 'sam@example.com', phone: '555-0101', optedOut: false },
  ].map((b) => ({ ...b, toObject: () => ({ ...b }) }));
  return {
    _id: LOT_ID,
    project: { _id: PROJECT_ID, name: 'Example Meadows', marketingName: '' },
    lotNumber: '7',
    address: '7 Example Lane, Testville',
    model: 'Model A1',
    buyers,
    closing: { closed: false, closingDate: null },
  };
}
const NEW_CONTRACT = {
  lotId: String(LOT_ID),
  signingMode: 'paper',
  saveToLot: true,
  purchasers: [{ role: 'buyer', name: 'Replaced Example', email: 'replaced@example.com', phone: '555-0199' }],
  property: { model: 'Model Changed Here' },
};

// ===========================================================================
group('setup');

t('start the sheets and contracts routers on stubbed models', async () => {
  // sheetParser.revert
  patch(ImportBatch, 'findById', async (id) => db.batches.get(String(id)) || null);
  patch(AlarmContract, 'distinct', async (field, filter) => {
    db.calls.distinct.push({ field, filter });
    const wanted = new Set(((filter.lot && filter.lot.$in) || []).map(String));
    return db.contractLots.filter((id) => wanted.has(String(id)));
  });
  patch(Outbox, 'deleteMany', async (filter) => {
    db.calls.outboxDelete.push(ids(filter.lot.$in));
    return { deletedCount: 0 };
  });
  patch(Lot, 'deleteMany', async (filter) => {
    const list = filter._id.$in.map(String);
    db.calls.lotDelete.push(list.slice().sort());
    let n = 0;
    for (const id of list) if (db.lots.delete(id)) n += 1;
    return { deletedCount: n };
  });
  patch(Lot, 'countDocuments', async (filter) => [...db.lots.values()].filter((l) => String(l.project) === String(filter.project)).length);
  patch(Project, 'deleteOne', async (filter) => {
    db.calls.projectDelete.push(String(filter._id));
    db.projects.delete(String(filter._id));
    return { deletedCount: 1 };
  });

  // POST /api/contracts and its detail() answer
  patch(Lot, 'findById', () => chain(contractLot()));
  patch(Lot, 'updateOne', async (filter, update) => {
    created.lotUpdates.push({ filter, update });
    return { matchedCount: 1, modifiedCount: 1 };
  });
  patch(Setting, 'getSingleton', async () => ({ alarm: { requireClosedLot: false, defaultSigningMode: 'remote', termsVersion: 'test-terms' } }));
  patch(AlarmContract, 'findOne', () => chain(null));
  patch(AlarmContract, 'allocateNumber', async () => `GA-2026-${String((numberSeq += 1)).padStart(5, '0')}`);
  patch(AlarmContract.prototype, 'save', async function save() {
    created.contracts.set(String(this._id), this.toObject());
    return this;
  });
  patch(AlarmContract, 'findById', (id) => chain(created.contracts.get(String(id)) || null));
  patch(AlarmContract, 'find', () => chain([]));
  patch(ContractEvent, 'create', async (doc) => {
    created.events.push(doc);
    return doc;
  });
  patch(ContractEvent, 'find', () => chain([]));
  patch(ContractPayment, 'find', () => chain([]));
  patch(ContractDocument, 'find', () => chain([]));
  patch(PortalUser, 'find', () => chain([]));

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = USERS[req.get('x-as')];
    next();
  });
  app.use('/api/sheets', require('../../routes/sheets'));
  app.use('/api/contracts', require('../../routes/contracts'));
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

// ===========================================================================
group('sheet import revert (Genius Appointments) keeps Alarm Monitoring records');

t('a created lot with a contract (a draft too) is kept with its project; the others are deleted with their queued sends', async () => {
  const project = oid();
  db.projects.add(String(project));
  const plain = addLot(project);
  const withDraft = addLot(project);
  const withActive = addLot(project);
  db.contractLots.push(withDraft, withActive);
  const batch = addBatch({ createdLots: [plain, withDraft, withActive], createdProjects: [project] });
  const r = await send('appt', 'POST', `/api/sheets/imports/${batch._id}/revert`, {});
  assert.strictEqual(r.status, 200, r.text);
  assert.deepStrictEqual(r.json, { ok: true, deletedLots: 1, keptLots: 2, restoredLots: 0, deletedProjects: 0 });
  assert.deepStrictEqual(db.calls.distinct.pop(), { field: 'lot', filter: { lot: { $in: batch.createdLots } } }, 'any contract counts, current or not');
  assert.deepStrictEqual(db.calls.lotDelete.pop(), [String(plain)]);
  assert.deepStrictEqual(db.calls.outboxDelete.pop(), [String(plain)]);
  assert.ok(db.lots.has(String(withDraft)) && db.lots.has(String(withActive)), 'the contracts keep their lots');
  assert.ok(!db.lots.has(String(plain)));
  assert.ok(db.projects.has(String(project)), 'the project keeps its remaining lots');
  assert.strictEqual(db.calls.projectDelete.length, 0);
  assert.strictEqual(batch.status, 'reverted');
});

t('every created lot has a contract: nothing is deleted and the batch is still reverted once', async () => {
  const project = oid();
  db.projects.add(String(project));
  const lot = addLot(project);
  db.contractLots.push(lot);
  const batch = addBatch({ createdLots: [lot], createdProjects: [project] });
  const deletesBefore = [db.calls.lotDelete.length, db.calls.outboxDelete.length];
  const r = await send('appt', 'POST', `/api/sheets/imports/${batch._id}/revert`, {});
  assert.deepStrictEqual(r.json, { ok: true, deletedLots: 0, keptLots: 1, restoredLots: 0, deletedProjects: 0 });
  assert.deepStrictEqual([db.calls.lotDelete.length, db.calls.outboxDelete.length], deletesBefore, 'no delete at all');
  assert.ok(db.lots.has(String(lot)) && db.projects.has(String(project)));
  const again = await send('appt', 'POST', `/api/sheets/imports/${batch._id}/revert`, {});
  assert.strictEqual(again.status, 400);
  assert.deepStrictEqual(again.json, { error: 'Already reverted' });
});

t('no contract among the created lots: everything goes as before, the emptied project too', async () => {
  const project = oid();
  db.projects.add(String(project));
  const a = addLot(project);
  const b = addLot(project);
  const batch = addBatch({ createdLots: [a, b], createdProjects: [project] });
  const r = await send('appt', 'POST', `/api/sheets/imports/${batch._id}/revert`, {});
  assert.deepStrictEqual(r.json, { ok: true, deletedLots: 2, keptLots: 0, restoredLots: 0, deletedProjects: 1 });
  assert.deepStrictEqual(db.calls.lotDelete.pop(), ids([a, b]));
  assert.deepStrictEqual(db.calls.projectDelete.pop(), String(project));
});

// ===========================================================================
group('new contract (Alarm Monitoring): "save to the lot" needs Genius Appointments access');

async function createAs(as, body = NEW_CONTRACT) {
  const before = created.lotUpdates.length;
  const r = await send(as, 'POST', '/api/contracts', body);
  assert.strictEqual(r.status, 201, `${as}: ${r.text}`);
  assert.strictEqual(created.lotUpdates.length, before + 1, 'one lot write: the contract link');
  const { filter, update } = created.lotUpdates[created.lotUpdates.length - 1];
  assert.strictEqual(String(filter._id), String(LOT_ID));
  const event = created.events[created.events.length - 1];
  assert.strictEqual(event.type, 'created');
  return { r, set: update.$set, event };
}

t('Alarm Monitoring staff and managers without Genius Appointments: the lot gets only the contract link; buyers and model stay', async () => {
  for (const as of ['mon', 'monmgr']) {
    const { r, set, event } = await createAs(as);
    assert.deepStrictEqual(Object.keys(set), ['alarmContract'], `${as}: no buyers / model write`);
    assert.strictEqual(String(set.alarmContract), String(r.json.contract._id));
    assert.ok(!/saved to the lot/.test(event.message), event.message);
    // The contract keeps the purchasers and property it was given.
    assert.deepStrictEqual(
      r.json.contract.purchasers.map((p) => [p.role, p.name, p.email]),
      [['buyer', 'Replaced Example', 'replaced@example.com']]
    );
    assert.strictEqual(r.json.contract.property.model, 'Model Changed Here');
  }
});

t('with Genius Appointments access too (both modules, admin): the lot takes the purchasers and the model, opt-outs kept', async () => {
  for (const as of ['both', 'admin']) {
    const { set, event } = await createAs(as);
    assert.deepStrictEqual(Object.keys(set).sort(), ['alarmContract', 'buyers', 'model'], as);
    assert.deepStrictEqual(set.buyers, [{ role: 'buyer', name: 'Replaced Example', email: 'replaced@example.com', phone: '555-0199', optedOut: true }]);
    assert.strictEqual(set.model, 'Model Changed Here');
    assert.ok(/; purchasers saved to the lot$/.test(event.message), event.message);
  }
});

t('saveToLot off: nobody writes the buyers or the model', async () => {
  const { set, event } = await createAs('both', { ...NEW_CONTRACT, saveToLot: false });
  assert.deepStrictEqual(Object.keys(set), ['alarmContract']);
  assert.ok(!/saved to the lot/.test(event.message));
});

t('stop the server and restore the models', async () => {
  await new Promise((r) => server.close(r));
  while (restores.length) restores.pop()();
  assert.ok(!Object.prototype.hasOwnProperty.call(Lot, 'findById'), 'inherited statics are back');
  assert.ok(!Object.prototype.hasOwnProperty.call(AlarmContract.prototype, 'save'));
});

module.exports = done();
