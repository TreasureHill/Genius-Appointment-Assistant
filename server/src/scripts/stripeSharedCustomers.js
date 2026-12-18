/**
 * Read-only report: Stripe customers used by the agreements of more than one
 * household.
 *
 *   npm run stripe:shared-customers -w server
 *
 * A Stripe customer holds a card and a list of invoices. This release keeps a
 * customer from one agreement to the next only within one household: the
 * same signer emails (billing.sameSigners, the rule of ensureCustomer and
 * customerShare, design §3.6). Older data can still have one customer on the
 * agreements of two households. For those, the portal shows no Update card
 * (it would open the other household's card and invoices) and staff take card
 * changes by phone.
 *
 * Loads .env like the other server scripts (config/env), connects to MongoDB,
 * reads the agreements that carry a Stripe customer id and prints one block
 * per shared id, or "No shared Stripe customers found." It never writes to the
 * database and never calls Stripe. Fictional example of a block:
 *
 *   Stripe customer cus_Example123: 2 households, 2 agreements
 *     GA-2026-00012  Jane Example · Lot 12, Maple Grove  Active, billed  created Nov 3, 2026  (id 64b0…01)
 *     GA-2026-00031  Sam Example · 14 Example St, Toronto  Cancelled  created Dec 1, 2026  (id 64b0…02)
 *     What to do: …
 */
const env = require('../config/env');
const { sameSigners } = require('../services/contracts/billing');
const { householdName, propertyLabel } = require('../services/contracts/clientLabel');

// Only what the report prints and the household test reads.
const FIELDS = '_id number status isCurrent createdAt purchasers clientType lot project property billing.customerId billing.subscriptionId';

const STATUS_WORDS = {
  draft: 'Draft',
  sent: 'Awaiting signature',
  declined: 'Declined',
  voided: 'Voided',
  awaiting_payment: 'Awaiting payment',
  active: 'Active',
  past_due: 'Past due',
  unpaid: 'Unpaid',
  canceled: 'Cancelled',
};

const WHAT_TO_DO =
  'What to do: these clients see no Update card in the portal, so take their card changes by phone. Do not delete this customer in Stripe: that cancels its subscriptions.';

const timeOf = (v) => {
  const t = v ? new Date(v).getTime() : NaN;
  return Number.isNaN(t) ? 0 : t;
};
const customerIdOf = (c) => String((c && c.billing && c.billing.customerId) || '').trim();

/**
 * The Stripe customer ids used by more than one household (pure).
 * @param {object[]} contracts lean agreements (FIELDS)
 * @returns {Array<{customerId: string, households: number, contracts: object[]}>}
 *   contracts oldest first; groups by their oldest agreement, then by id
 */
function sharedCustomers(contracts) {
  const byCustomer = new Map();
  for (const c of contracts || []) {
    const id = customerIdOf(c);
    if (!id) continue;
    if (!byCustomer.has(id)) byCustomer.set(id, []);
    byCustomer.get(id).push(c);
  }
  const out = [];
  for (const [customerId, rows] of byCustomer) {
    // Households by billing.sameSigners, the rule that keeps a customer.
    const households = [];
    for (const c of rows) {
      if (!households.some((h) => sameSigners(h.purchasers, c.purchasers))) households.push(c);
    }
    if (households.length < 2) continue;
    const list = rows.slice().sort((a, b) => timeOf(a.createdAt) - timeOf(b.createdAt) || String(a.number || '').localeCompare(String(b.number || '')));
    out.push({ customerId, households: households.length, contracts: list });
  }
  return out.sort((a, b) => timeOf(a.contracts[0].createdAt) - timeOf(b.contracts[0].createdAt) || a.customerId.localeCompare(b.customerId));
}

function dayOf(v) {
  const t = timeOf(v);
  if (!t) return 'unknown date';
  return new Date(t).toLocaleDateString('en-US', { timeZone: 'America/Toronto', month: 'short', day: 'numeric', year: 'numeric' });
}

/** One line per agreement: number, client label, status, created date, id (pure). */
function contractLine(c) {
  const who = [householdName(c), propertyLabel(c)].filter(Boolean).join(' · ') || 'No client name';
  const status = STATUS_WORDS[c.status] || String(c.status || 'unknown');
  const billed = c.billing && c.billing.subscriptionId ? ', billed' : '';
  return `  ${c.number || '(no number)'}  ${who}  ${status}${billed}  created ${dayOf(c.createdAt)}  (id ${String(c._id)})`;
}

/** The report's lines (pure). */
function reportLines(groups) {
  if (!groups || !groups.length) return ['No shared Stripe customers found.'];
  const lines = [];
  for (const g of groups) {
    if (lines.length) lines.push('');
    lines.push(`Stripe customer ${g.customerId}: ${g.households} households, ${g.contracts.length} agreements`);
    for (const c of g.contracts) lines.push(contractLine(c));
    lines.push(`  ${WHAT_TO_DO}`);
  }
  lines.push('', `${groups.length} shared Stripe ${groups.length === 1 ? 'customer' : 'customers'} found. Nothing was changed.`);
  return lines;
}

/**
 * Read the agreements with a customer id and print the report. Reads only.
 * @param {{AlarmContract?: object, log?: Function}} [deps]
 * @returns {Promise<object[]>} the shared groups
 */
async function report({ AlarmContract = require('../models/AlarmContract'), log = console.log } = {}) {
  const rows = await AlarmContract.find({ 'billing.customerId': { $nin: [null, ''] } })
    .select(FIELDS)
    .lean();
  const groups = sharedCustomers(rows);
  for (const l of reportLines(groups)) log(l);
  return groups;
}

module.exports = { sharedCustomers, reportLines, contractLine, report, WHAT_TO_DO, FIELDS };

if (require.main === module) {
  const { connect: connectDb, mongoose } = require('../config/db');
  console.log(`Stripe customers shared between households (${env.stripe.mode || 'Stripe not set up'}; read only)`);
  (async () => {
    await connectDb();
    await report();
    await mongoose.disconnect().catch(() => {});
    process.exit(0);
  })().catch((e) => {
    console.error(`Could not read the agreements: ${e.message}`);
    process.exit(1);
  });
}
