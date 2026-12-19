const AlarmContract = require('../../models/AlarmContract');
const ContractPayment = require('../../models/ContractPayment');
const ContractDocument = require('../../models/ContractDocument');
const Project = require('../../models/Project');
const Setting = require('../../models/Setting');
const env = require('../../config/env');
const metrics = require('./metrics');
const pricing = require('./pricing');
const { labelsFor, CUSTOM_PLAN_LABEL } = require('./offer');
const clientLabel = require('./clientLabel');
const { contractError } = require('./errors');
const { monthsBetween } = require('./schedule');

// Revenue analytics (GET /api/contracts/analytics), the Clients dashboard rows
// (GET /api/contracts/clients) and their CSV (GET /api/contracts/clients.csv),
// and the payments CSV (GET /api/contracts/payments.csv).
// Design §4.8 / §4.7; owner S3 (tests: contractAnalytics.test.js).
//
// Definitions (money in cents, months in UTC 'YYYY-MM'):
//  - a contract "billed" when billing.startedAt is set and it either has a
//    live billing status or paid at least once — a Checkout that expired
//    before its first payment never counts
//  - MRR history: for each month, Σ pricing.unitCents of billed contracts with
//    startedAt ≤ month end and (endedAt null or ≥ month start); activeCount
//    counts the same set. newActivations = startedAt in the month, churned =
//    endedAt in the month (any contract, current or not)
//  - current KPIs (mrr, active, past due, package mix) use CURRENT contracts
//    in a live billing status (active / past_due / unpaid), exactly like the
//    Contracts dashboard (metrics.js), so the two pages agree
//  - collected = Σ (amountPaidCents − amountRefundedCents) over paid invoices
//    by paidAt; tax prorated on partial refunds; refunds attributed to the
//    paid month (Stripe gives no refund date on the invoice)
//  - failed = missed invoices (billing.isMissed: attempted and still owing, or
//    uncollectible) by invoice date; outstanding = Σ amountRemainingCents of
//    open / uncollectible invoices; aging by days since the invoice date
//  - failedRate30d = invoices created in the last 30 days that had at least
//    one failed attempt ÷ invoices created in the last 30 days
// Everything that computes is pure (buildMonthlySeries, computeKpis,
// buildAnalyticsPayload, toClientRow, paymentsToCsv …); the async functions
// only fetch. No codes or tokens are ever selected: `alarm` holds bookkeeping
// about the codes, never the codes themselves (they live in AlarmSecret).
//
// Custom clients (no builder lot, docs/clients-portal-design.md §1): project
// and lot are null; per-project numbers put them in one "Custom clients"
// bucket (metrics.CUSTOM_PROJECT) and the project filters accept it. Custom
// plans (c_ keys) group as one "Custom plan" row in the package mix.

const MS_DAY = 24 * 60 * 60 * 1000;
const BILLING_LIVE = ['active', 'past_due', 'unpaid'];
const CHARGING = ['active', 'past_due'];
const DELINQUENT = ['past_due', 'unpaid'];
const MIN_MONTHS = 3;
const MAX_MONTHS = 36;
const DEFAULT_MONTHS = 12;
const UPCOMING_DAYS = 30;
const CSV_LIMIT = 50000;
// Clients export cap: the same ceiling as the summary tiles (every row in the
// filter); far above any realistic number of homeowner accounts.
const CLIENTS_CSV_LIMIT = 20000;

// Statuses the Clients page shows by default (signed homeowners, incl. cancelled).
const DEFAULT_CLIENT_STATUSES = ['awaiting_payment', 'active', 'past_due', 'unpaid', 'canceled'];
// The "In progress" chip (status=in_progress): agreements not signed yet, so a
// draft saved from the New client wizard can be found on the Clients page.
const IN_PROGRESS_STATUSES = ['draft', 'sent'];
const INSTALLATION_STATUSES = ['pending', 'scheduled', 'installed'];
const CLIENT_DOCUMENT_KINDS = ['agreement_signed', 'certificate', 'code_sheet', 'welcome_packet'];
const DOCUMENT_SLOT = { agreement_signed: 'signed', certificate: 'certificate', code_sheet: 'codeSheet', welcome_packet: 'welcomePacket' };

// Lean projections. ROW_FIELDS (metrics) + what the Clients rows and the
// analytics need; never ContractDocument.data, never AlarmSecret.
//
// Every list goes through mergeFields: MongoDB 4.4+ rejects a projection that
// names a path AND one of its subpaths ("Path collision", e.g. {property: 1,
// 'property.address': 1}) and Mongoose forwards inclusion projections as-is,
// so a careless union of two lists would 502 every request. mergeFields keeps
// each top-level path once (the parent wins, it is a superset).

/**
 * Union of space-separated field lists without parent/subpath collisions
 * (pure): duplicates dropped, a subpath dropped when its parent is listed.
 * @param {...string} lists
 * @returns {string}
 */
function mergeFields(...lists) {
  const fields = [...new Set(lists.flatMap((l) => String(l || '').split(/\s+/)).filter(Boolean))];
  return fields.filter((f) => !fields.some((p) => p !== f && f.startsWith(`${p}.`))).join(' ');
}

/**
 * The subpaths of a field list that collide with a listed parent (pure);
 * [] means MongoDB will accept the projection.
 * @param {string} fields space-separated
 * @returns {string[]}
 */
function projectionCollisions(fields) {
  const list = String(fields || '').split(/\s+/).filter(Boolean);
  return list.filter((f) => list.some((p) => p !== f && f.startsWith(`${p}.`)));
}

const ANALYTICS_FIELDS = mergeFields(
  'number status isCurrent clientType project lot package pricing purchasers.name purchasers.role purchasers.signs',
  'property.lotNumber property.projectName property.address property.city billing.status billing.startedAt billing.endedAt',
  'billing.currentPeriodEnd billing.cancelAtPeriodEnd billing.paidCount billing.firstPaidAt billing.customerId signedAt createdAt'
);
const PAYMENT_FIELDS = mergeFields(
  'contract status missed attempted attemptCount amountPaidCents amountRefundedCents amountRemainingCents amountDueCents',
  'subtotalCents taxCents totalCents paidAt invoiceCreatedAt periodStart periodEnd number nextPaymentAttempt failureMessage'
);
// ROW_FIELDS already carries the whole `property` and `reminders.enabled`;
// the rows need all of `reminders`, so the parent replaces the subpath.
const CLIENT_FIELDS = mergeFields(metrics.ROW_FIELDS, 'reminders alarm payLink portal paymentSetupNudgeSentAt paymentSetupNudgeCount');
// Summary tiles over the whole filter (clientsSummary) and the CSV's contract columns.
const CLIENT_TILE_FIELDS = mergeFields('status alarm.accountNumber alarm.installationStatus alarm.documents');
const CSV_CONTRACT_FIELDS = mergeFields('number purchasers.name clientType project lot property.lotNumber property.projectName');
const FIELD_LISTS = Object.freeze({ ANALYTICS_FIELDS, PAYMENT_FIELDS, CLIENT_FIELDS, CLIENT_TILE_FIELDS, CSV_CONTRACT_FIELDS });

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

function toDate(v) {
  if (v == null || v === '') return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}
const idStr = (v) => (v == null ? '' : String((v && v._id) || v));
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** 3..36 months, default 12 (pure). */
function clampMonths(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return DEFAULT_MONTHS;
  return Math.min(MAX_MONTHS, Math.max(MIN_MONTHS, n));
}

/** [start, end) of a 'YYYY-MM' month in UTC. */
function monthRange(key) {
  const [y, m] = String(key).split('-').map(Number);
  return { start: new Date(Date.UTC(y, m - 1, 1)), end: new Date(Date.UTC(y, m, 1)) };
}
const inRange = (d, r) => Boolean(d) && d.getTime() >= r.start.getTime() && d.getTime() < r.end.getTime();

/** Did this contract ever really bill? (see header) */
function everBilled(c) {
  const b = (c && c.billing) || {};
  if (!toDate(b.startedAt)) return false;
  return BILLING_LIVE.includes(c.status) || num(b.paidCount) > 0 || Boolean(b.firstPaidAt);
}

// Live (billing) during a month: started before the month ended, not ended
// before it started.
function liveInMonth(c, range) {
  const b = c.billing || {};
  const started = toDate(b.startedAt);
  if (!started || started.getTime() >= range.end.getTime()) return false;
  const ended = toDate(b.endedAt);
  return !ended || ended.getTime() >= range.start.getTime();
}

// Mirrors billing.isMissed, with the stored flag as the first word.
function isMissedRow(p) {
  if (!p) return false;
  if (p.missed === true) return true;
  if (!(num(p.amountRemainingCents) > 0)) return false;
  if (p.status === 'uncollectible') return true;
  return p.status === 'open' && (Boolean(p.attempted) || num(p.attemptCount) > 0);
}

// Had at least one failed charge attempt (computeAggregates' rule).
function hadFailure(p) {
  const attempts = num(p.attemptCount);
  return p.status === 'paid' ? attempts > 1 : attempts > 0 || Boolean(p.attempted);
}

// Net amounts of a paid row: what stayed collected after refunds, tax prorated.
function paidNet(p) {
  const paid = num(p.amountPaidCents);
  const refunded = Math.min(num(p.amountRefundedCents), paid);
  const tax = num(p.taxCents);
  return { paid, refunded, net: paid - refunded, tax: refunded && paid ? Math.round((tax * (paid - refunded)) / paid) : tax };
}

const isLive = (p) => p && p.status !== 'draft' && p.status !== 'void';

/** "Jane Doe & John Doe" (pure). */
function homeownerName(c) {
  const names = ((c && c.purchasers) || []).map((p) => String((p && p.name) || '').trim()).filter(Boolean);
  return [...new Set(names)].join(' & ');
}

// Package label from the configured catalog (pricing is being made
// configurable by another track; try its accessors, then the static table).
function packageLabel(key) {
  if (!key) return '';
  try {
    if (typeof pricing.getPackage === 'function') {
      const p = pricing.getPackage(key);
      if (p && p.label) return p.label;
    }
    const table = pricing.PACKAGES || {};
    if (table[key] && table[key].label) return table[key].label;
  } catch {
    /* fall through to the key */
  }
  return key;
}

/**
 * Month-by-month series (pure). Oldest first, `months` entries ending with
 * now's month; months without data are zero rows.
 * @param {{contracts: object[], payments: object[], now?: Date, months?: number}} a
 * @returns {Array<{month: string, mrrCents: number, activeCount: number, newActivations: number, churned: number,
 *   collectedCents: number, collectedTaxCents: number, paidCount: number, failedCents: number, failedCount: number, refundedCents: number}>}
 */
function buildMonthlySeries({ contracts = [], payments = [], now = new Date(), months = DEFAULT_MONTHS } = {}) {
  const keys = metrics.monthKeys(now, clampMonths(months));
  const rows = keys.map((month) => ({
    month,
    mrrCents: 0,
    activeCount: 0,
    newActivations: 0,
    churned: 0,
    collectedCents: 0,
    collectedTaxCents: 0,
    paidCount: 0,
    failedCents: 0,
    failedCount: 0,
    refundedCents: 0,
  }));
  const byKey = new Map(rows.map((r) => [r.month, r]));
  const ranges = rows.map((r) => [r, monthRange(r.month)]);

  for (const c of contracts) {
    if (!everBilled(c)) continue;
    const b = c.billing || {};
    const unit = num(c.pricing && c.pricing.unitCents);
    const started = toDate(b.startedAt);
    const ended = toDate(b.endedAt);
    for (const [row, range] of ranges) {
      if (liveInMonth(c, range)) {
        row.mrrCents += unit;
        row.activeCount += 1;
      }
      if (inRange(started, range)) row.newActivations += 1;
      if (inRange(ended, range)) row.churned += 1;
    }
  }

  for (const p of payments) {
    if (!isLive(p)) continue;
    if (p.status === 'paid') {
      const paidAt = toDate(p.paidAt);
      const slot = paidAt && byKey.get(metrics.monthKey(paidAt));
      if (!slot) continue;
      const n = paidNet(p);
      slot.collectedCents += n.net;
      slot.collectedTaxCents += n.tax;
      slot.refundedCents += n.refunded;
      slot.paidCount += 1;
    } else if (isMissedRow(p)) {
      const at = toDate(p.invoiceCreatedAt) || toDate(p.periodStart);
      const slot = at && byKey.get(metrics.monthKey(at));
      if (!slot) continue;
      slot.failedCents += num(p.amountRemainingCents);
      slot.failedCount += 1;
    }
  }
  return rows;
}

/**
 * Headline numbers (pure). See the header for the definitions.
 * @param {{contracts: object[], payments: object[], now?: Date}} a
 */
function computeKpis({ contracts = [], payments = [], now = new Date() } = {}) {
  const thisMonth = monthRange(metrics.monthKey(now));
  const lastMonth = monthRange(metrics.monthKey(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))));
  const yearStart = Date.UTC(now.getUTCFullYear(), 0, 1);
  const since30 = now.getTime() - 30 * MS_DAY;

  let mrrCents = 0;
  let activeCount = 0;
  let pastDueCount = 0;
  let newThisMonth = 0;
  let churnedThisMonth = 0;
  let newMrr = 0;
  let churnedMrr = 0;
  let monthsSum = 0;
  let monthsN = 0;
  for (const c of contracts) {
    const b = c.billing || {};
    const unit = num(c.pricing && c.pricing.unitCents);
    if (c.isCurrent !== false) {
      if (BILLING_LIVE.includes(c.status)) {
        mrrCents += unit;
        activeCount += 1;
      }
      if (DELINQUENT.includes(c.status)) pastDueCount += 1;
    }
    if (!everBilled(c)) continue;
    monthsSum += monthsBetween(b.startedAt, b.endedAt || now);
    monthsN += 1;
    if (inRange(toDate(b.startedAt), thisMonth)) {
      newThisMonth += 1;
      newMrr += unit;
    }
    if (inRange(toDate(b.endedAt), thisMonth)) {
      churnedThisMonth += 1;
      churnedMrr += unit;
    }
  }

  let collectedThisMonthCents = 0;
  let collectedLastMonthCents = 0;
  let collectedYtdCents = 0;
  let taxCollectedYtdCents = 0;
  let refundedYtdCents = 0;
  let outstandingCents = 0;
  let outstandingCount = 0;
  let invoices30d = 0;
  let failed30d = 0;
  for (const p of payments) {
    if (!isLive(p)) continue;
    if (p.status === 'paid') {
      const paidAt = toDate(p.paidAt);
      if (paidAt) {
        const n = paidNet(p);
        if (inRange(paidAt, thisMonth)) collectedThisMonthCents += n.net;
        if (inRange(paidAt, lastMonth)) collectedLastMonthCents += n.net;
        if (paidAt.getTime() >= yearStart && paidAt.getTime() <= now.getTime() + MS_DAY) {
          collectedYtdCents += n.net;
          taxCollectedYtdCents += n.tax;
          refundedYtdCents += n.refunded;
        }
      }
    } else if ((p.status === 'open' || p.status === 'uncollectible') && num(p.amountRemainingCents) > 0) {
      outstandingCents += num(p.amountRemainingCents);
      outstandingCount += 1;
    }
    const created = toDate(p.invoiceCreatedAt) || toDate(p.periodStart);
    if (created && created.getTime() >= since30 && created.getTime() <= now.getTime() + MS_DAY) {
      invoices30d += 1;
      if (hadFailure(p)) failed30d += 1;
    }
  }

  return {
    mrrCents,
    arrCents: mrrCents * 12,
    activeCount,
    newThisMonth,
    churnedThisMonth,
    netNewMrrCents: newMrr - churnedMrr,
    collectedThisMonthCents,
    collectedLastMonthCents,
    collectedYtdCents,
    outstandingCents,
    outstandingCount,
    pastDueCount,
    refundedYtdCents,
    failedRate30d: invoices30d ? Math.round((failed30d / invoices30d) * 10000) / 10000 : 0,
    failed30d,
    invoices30d,
    arpaCents: activeCount ? Math.round(mrrCents / activeCount) : 0,
    taxCollectedYtdCents,
    avgMonthsActive: monthsN ? Math.round((monthsSum / monthsN) * 10) / 10 : 0,
  };
}

/**
 * Paying customers by package (pure). Catalog plans by key with the catalog
 * label (a per-client price stays under its plan); every custom plan (c_ key)
 * in one row {key: 'custom', label: 'Custom plan'}.
 */
function packageMix(contracts = []) {
  const by = new Map();
  for (const c of contracts) {
    if (c.isCurrent === false || !BILLING_LIVE.includes(c.status)) continue;
    const custom = Boolean(c.package) && labelsFor(c).isCustom;
    const key = custom ? 'custom' : c.package || 'unknown';
    const label = custom ? CUSTOM_PLAN_LABEL : packageLabel(c.package) || 'No package';
    const row = by.get(key) || { key, label, count: 0, mrrCents: 0 };
    row.count += 1;
    row.mrrCents += num(c.pricing && c.pricing.unitCents);
    by.set(key, row);
  }
  return [...by.values()].sort((a, b) => b.mrrCents - a.mrrCents || a.label.localeCompare(b.label));
}

/**
 * Per project (pure): billing accounts (`accounts`: active, past due and
 * unpaid, the statuses the MRR and the "Billing accounts" tile count; V-07),
 * `active` (status active only, kept for older pages), every current
 * agreement (`total`), MRR and all-time collected.
 */
function byProject({ contracts = [], payments = [], projectNames = new Map() } = {}) {
  const rows = new Map();
  const projectOf = new Map();
  const rowFor = (c) => {
    // Custom clients have no project: one "Custom clients" bucket.
    const custom = clientLabel.isCustomClient(c);
    const pid = custom ? metrics.CUSTOM_PROJECT : idStr(c.project);
    if (!pid) return null;
    const row = rows.get(pid) || {
      projectId: pid,
      name: custom
        ? metrics.CUSTOM_PROJECT_NAME
        : projectNames.get(pid) || (c.project && c.project.name) || (c.property && c.property.projectName) || '',
      accounts: 0,
      active: 0,
      total: 0,
      mrrCents: 0,
      collectedCents: 0,
    };
    rows.set(pid, row);
    return row;
  };
  for (const c of contracts) {
    const row = rowFor(c);
    if (!row) continue;
    projectOf.set(idStr(c), row);
    if (c.isCurrent === false) continue;
    row.total += 1;
    if (c.status === 'active') row.active += 1;
    if (BILLING_LIVE.includes(c.status)) {
      row.accounts += 1;
      row.mrrCents += num(c.pricing && c.pricing.unitCents);
    }
  }
  for (const p of payments) {
    if (!isLive(p) || p.status !== 'paid') continue;
    const row = projectOf.get(idStr(p.contract));
    if (row) row.collectedCents += paidNet(p).net;
  }
  return [...rows.values()].sort((a, b) => b.mrrCents - a.mrrCents || b.collectedCents - a.collectedCents || a.name.localeCompare(b.name));
}

/** Renewals charging in the next 30 days (pure), soonest first. */
function upcoming30d(contracts = [], now = new Date()) {
  const horizon = now.getTime() + UPCOMING_DAYS * MS_DAY;
  const out = [];
  for (const c of contracts) {
    if (c.isCurrent === false || !CHARGING.includes(c.status)) continue;
    const b = c.billing || {};
    if (b.cancelAtPeriodEnd) continue;
    const end = toDate(b.currentPeriodEnd);
    if (!end || end.getTime() < now.getTime() || end.getTime() > horizon) continue;
    out.push({
      contractId: idStr(c),
      number: c.number || '',
      homeowner: homeownerName(c),
      projectName: (c.property && c.property.projectName) || '',
      status: c.status,
      chargeDate: end,
      totalCents: num(c.pricing && c.pricing.totalCents),
    });
  }
  return out.sort((a, b) => a.chargeDate - b.chargeDate || a.number.localeCompare(b.number));
}

/** Past-due aging buckets over missed invoices (pure): cents + counts. */
function aging(payments = [], now = new Date()) {
  const out = {
    d0_30: { cents: 0, count: 0 },
    d31_60: { cents: 0, count: 0 },
    d61_90: { cents: 0, count: 0 },
    d90p: { cents: 0, count: 0 },
    totalCents: 0,
    count: 0,
  };
  for (const p of payments) {
    if (!isLive(p) || !isMissedRow(p)) continue;
    const at = toDate(p.invoiceCreatedAt) || toDate(p.periodStart);
    const days = at ? Math.max(0, Math.floor((now.getTime() - at.getTime()) / MS_DAY)) : 0;
    const bucket = days <= 30 ? out.d0_30 : days <= 60 ? out.d31_60 : days <= 90 ? out.d61_90 : out.d90p;
    const cents = num(p.amountRemainingCents);
    bucket.cents += cents;
    bucket.count += 1;
    out.totalCents += cents;
    out.count += 1;
  }
  return out;
}

/**
 * The whole analytics payload from already-fetched rows (pure, design §4.8).
 * @param {{contracts: object[], payments: object[], projectNames?: Map<string,string>, now?: Date, months?: number, projectIds?: string[]}} a
 */
function buildAnalyticsPayload({ contracts = [], payments = [], projectNames = new Map(), now = new Date(), months = DEFAULT_MONTHS, projectIds = [] } = {}) {
  const n = clampMonths(months);
  return {
    months: buildMonthlySeries({ contracts, payments, now, months: n }),
    kpis: computeKpis({ contracts, payments, now }),
    packageMix: packageMix(contracts),
    byProject: byProject({ contracts, payments, projectNames }),
    upcoming30d: upcoming30d(contracts, now),
    aging: aging(payments, now),
    generatedAt: now.toISOString(),
    monthsRequested: n,
    projectIds: projectIds || [],
    testMode: env.stripe.mode === 'test',
  };
}

// ---- Clients rows -----------------------------------------------------------

/**
 * Newest ContractDocument per contract and kind (pure). Rows are
 * { contract, kind, createdAt, _id } without data; any order.
 * @returns {Map<string, {signed, certificate, codeSheet, welcomePacket}>}
 */
function groupDocuments(rows = []) {
  const out = new Map();
  for (const d of rows) {
    const slot = DOCUMENT_SLOT[d.kind];
    if (!slot) continue;
    const cid = idStr(d.contract);
    const entry = out.get(cid) || { signed: null, certificate: null, codeSheet: null, welcomePacket: null };
    const at = toDate(d.createdAt);
    if (!entry[slot] || (at && (!entry[slot].createdAt || at > entry[slot].createdAt))) {
      entry[slot] = { id: idStr(d), createdAt: at };
    }
    out.set(cid, entry);
  }
  return out;
}

const EMPTY_DOCS = Object.freeze({ signed: null, certificate: null, codeSheet: null, welcomePacket: null });

/**
 * Whether we hold this client's keypad PINs (pure; R4-09): always for a lot
 * client, for a custom client only when Settings say we program their panel
 * (alarm.programCustomPanels). The one rule is clientLabel.pinsRequiredFor,
 * shared with the templates, the setup routes and the code generator
 * (contractAnalytics.test.js keeps them in step).
 * @param {object} c lean contract (clientType, lot)
 * @param {object|null} setting
 */
const pinsRequiredFor = clientLabel.pinsRequiredFor;

/**
 * One Clients row (pure): the dashboard row + the alarm account, documents,
 * pay link and reminder bookkeeping. Nothing secret: PINs are in AlarmSecret.
 * `pinsRequired` (pinsRequiredFor over `setting`) tells the reveal dialog
 * whether this client has keypad PINs before anything is decrypted.
 */
function toClientRow(c, { now = new Date(), documents = EMPTY_DOCS, setting = null } = {}) {
  const row = metrics.toRow(c, now);
  const a = c.alarm || {};
  const sys = a.system || {};
  const docs = a.documents || {};
  const rem = c.reminders || {};
  const portal = c.portal || {};
  const pl = c.payLink || {};
  return {
    ...row,
    homeowner: homeownerName(c),
    address: (c.property && c.property.address) || '',
    closingDate: (c.property && c.property.closingDate) || null,
    // What the homeowner signed (offer.labelsFor via the dashboard row: the
    // snapshot label of a custom plan), else the catalog label.
    packageLabel: row.packageLabel || packageLabel(c.package),
    alarm: {
      accountNumber: a.accountNumber || '',
      accountAssignedAt: a.accountAssignedAt || null,
      installationStatus: a.installationStatus || 'pending',
      installedOn: a.installedOn || null,
      installedBy: a.installedBy || '',
      codesVersion: num(a.codesVersion),
      codesGeneratedAt: a.codesGeneratedAt || null,
      codesViewedAt: a.codesViewedAt || null,
      usersCount: Array.isArray(a.users) ? a.users.length : 0,
      callListCount: Array.isArray(a.callList) ? a.callList.length : 0,
      system: { panelModel: sys.panelModel || '', keypads: sys.keypads || '', connection: sys.connection || '', appName: sys.appName || '' },
      welcomePacketSentAt: docs.welcomePacketSentAt || null,
    },
    codesVersion: num(a.codesVersion),
    pinsRequired: pinsRequiredFor(c, setting),
    documents: {
      signed: documents.signed || null,
      certificate: documents.certificate || null,
      codeSheet: documents.codeSheet || null,
      welcomePacket: documents.welcomePacket || null,
    },
    payLink: { lastSentAt: pl.lastSentAt || null, sentCount: num(pl.sentCount) },
    portal: { invitedAt: portal.invitedAt || null, inviteCount: num(portal.inviteCount), firstLoginAt: portal.firstLoginAt || null },
    nudges: { count: num(c.paymentSetupNudgeCount) || (c.paymentSetupNudgeSentAt ? 1 : 0), lastAt: c.paymentSetupNudgeSentAt || null },
    reminders: {
      enabled: rem.enabled !== false,
      lastRemindedAt: rem.lastRemindedAt || null,
      failedNoticeCount: num(rem.failedNoticeCount),
      lastFailedNoticeAt: rem.lastFailedNoticeAt || null,
    },
  };
}

// Signed agreements still running (not cancelled): the only ones that can
// be waiting for an install or a connection (V-04).
const INSTALL_WAIT_STATUSES = Object.freeze(['awaiting_payment', 'active', 'past_due', 'unpaid']);

/**
 * Summary tiles for the Clients page over every row in the filter (pure).
 * `inProgress` (draft / sent, for the "In progress" chip) is counted
 * separately by clientsRows, because the default filter excludes them.
 * awaitingInstall = running agreements (INSTALL_WAIT_STATUSES) not installed
 * or connected yet; of those, pendingInstall have nothing scheduled (the
 * "Awaiting install or connection" tile) and scheduledInstall have an install
 * or test scheduled (its hint). A cancelled client never waits for one.
 * installedRunning = running agreements installed or connected (the
 * "Installed" / "Connected" tile), so installedRunning + awaitingInstall =
 * the running agreements (the Accounts tile). `installed` and `scheduled`
 * count every status (kept for older pages).
 */
function clientsSummary(rows = [], { inProgress = 0 } = {}) {
  const s = {
    total: 0,
    withAccount: 0,
    installed: 0,
    installedRunning: 0,
    scheduled: 0,
    awaitingInstall: 0,
    pendingInstall: 0,
    scheduledInstall: 0,
    awaitingPayment: 0,
    active: 0,
    pastDue: 0,
    documentsMissing: 0,
    inProgress,
  };
  for (const c of rows) {
    const a = c.alarm || {};
    s.total += 1;
    if (a.accountNumber) s.withAccount += 1;
    const inst = a.installationStatus || 'pending';
    if (inst === 'installed') {
      s.installed += 1;
      if (INSTALL_WAIT_STATUSES.includes(c.status)) s.installedRunning += 1;
    } else {
      if (inst === 'scheduled') s.scheduled += 1;
      if (INSTALL_WAIT_STATUSES.includes(c.status)) {
        s.awaitingInstall += 1;
        if (inst === 'scheduled') s.scheduledInstall += 1;
        else s.pendingInstall += 1;
      }
    }
    if (c.status === 'awaiting_payment') s.awaitingPayment += 1;
    if (c.status === 'active') s.active += 1;
    if (DELINQUENT.includes(c.status)) s.pastDue += 1;
    // Only the welcome packet can be missing: the code sheet is made on
    // demand and never stored (clients-portal-design §4.6).
    const docs = a.documents || {};
    if (BILLING_LIVE.includes(c.status) && !docs.welcomePacket) s.documentsMissing += 1;
  }
  return s;
}

/**
 * Mongo filter for the Clients list (pure): metrics.buildListFilter plus
 * installation / account / docs. Signed statuses by default; status=all lifts
 * it; status=in_progress = draft + sent. clientType=custom|lot and the
 * project bucket 'custom' come from buildListFilter.
 * @throws validation_failed for unknown filter values
 */
function clientsFilter(f = {}, now = new Date()) {
  const q = { ...f };
  if (q.status == null || q.status === '') q.status = DEFAULT_CLIENT_STATUSES;
  else if (String(q.status) === 'all') delete q.status;
  else if (String(q.status) === 'in_progress') q.status = IN_PROGRESS_STATUSES;
  const filter = metrics.buildListFilter(q, now);
  const extra = [];
  // Single string values only: an array or an object (a smuggled operator) is refused.
  const pick = (field, allowed, message) => {
    const v = f[field];
    if (v == null || v === '') return '';
    if (typeof v !== 'string' || !allowed.includes(v)) throw contractError('validation_failed', message, { field });
    return v;
  };
  const installation = pick('installation', INSTALLATION_STATUSES, 'installation must be pending, scheduled or installed');
  if (installation) {
    extra.push(installation === 'pending' ? { 'alarm.installationStatus': { $in: ['pending', null] } } : { 'alarm.installationStatus': installation });
  }
  const account = pick('account', ['0', '1'], 'account must be 0 or 1');
  if (account) {
    extra.push(account === '1' ? { 'alarm.accountNumber': { $nin: ['', null] } } : { 'alarm.accountNumber': { $in: ['', null] } });
  }
  if (pick('docs', ['missing'], 'docs must be "missing"')) {
    // The welcome packet only, like clientsSummary (§4.6: no stored code sheet).
    extra.push({ 'alarm.documents.welcomePacket': null });
  }
  if (extra.length) filter.$and = [...(filter.$and || []), ...extra];
  return filter;
}

const CLIENT_SORTS = {
  account: { 'alarm.accountNumber': 1 },
  installed: { 'alarm.installedOn': 1 },
  installation: { 'alarm.installationStatus': 1 },
  homeowner: { 'purchasers.0.name': 1 },
};

/** Sort spec for the Clients list (pure): the extra keys, else metrics.sortSpec. */
function clientsSortSpec(sort) {
  const s = String(sort || '-createdAt');
  const desc = s.startsWith('-');
  const key = desc ? s.slice(1) : s;
  const base = CLIENT_SORTS[key];
  if (!base) return metrics.sortSpec(sort);
  const out = {};
  for (const [k, v] of Object.entries(base)) out[k] = desc ? -v : v;
  out._id = desc ? -1 : 1;
  return out;
}

// ---- Payments CSV -------------------------------------------------------------

const dollars = (cents) => (cents == null ? '' : (num(cents) / 100).toFixed(2));

const PAYMENT_CSV_COLUMNS = [
  ['Contract', (p, c) => (c && c.number) || ''],
  ['Homeowner', (p, c) => (c ? homeownerName(c) : '')],
  ['Project', (p, c) => (c && ((c.project && c.project.name) || (c.property && c.property.projectName))) || ''],
  ['Lot', (p, c) => (c && ((c.lot && c.lot.lotNumber) || (c.property && c.property.lotNumber))) || ''],
  ['Invoice', (p) => p.number || ''],
  ['Status', (p) => (p.status === 'paid' ? 'paid' : isMissedRow(p) ? `${p.status} (missed)` : p.status || '')],
  ['Period start', (p) => toDate(p.periodStart)],
  ['Period end', (p) => toDate(p.periodEnd)],
  ['Subtotal', (p) => dollars(p.subtotalCents)],
  ['Tax', (p) => dollars(p.taxCents)],
  ['Total', (p) => dollars(p.totalCents)],
  ['Paid', (p) => dollars(p.amountPaidCents)],
  ['Refunded', (p) => dollars(p.amountRefundedCents || 0)],
  ['Paid at', (p) => toDate(p.paidAt)],
  ['Failure reason', (p) => (p.status === 'paid' ? '' : p.failureMessage || '')],
];

/**
 * Payment rows → CSV text (pure). `contractsById` maps contract id → lean
 * contract (number, purchasers, project {name}, lot {lotNumber}, property).
 * Cells go through metrics.csvCell (quoting + formula defusing). CRLF.
 */
function paymentsToCsv(payments = [], contractsById = new Map()) {
  const lines = [PAYMENT_CSV_COLUMNS.map(([h]) => metrics.csvCell(h)).join(',')];
  for (const p of payments) {
    const c = contractsById.get(idStr(p.contract)) || null;
    lines.push(PAYMENT_CSV_COLUMNS.map(([, get]) => metrics.csvCell(get(p, c))).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

// ---- Clients CSV --------------------------------------------------------------

// The Clients page's rows as a spreadsheet (GET /api/contracts/clients.csv):
// the homeowner, the contract and the ALARM bookkeeping the contracts export
// (metrics.CSV_COLUMNS) knows nothing about — account number, installation,
// stored documents, codes version, pay link. Getters read the toClientRow
// shape. Never a code value: toClientRow carries none (PINs live in
// AlarmSecret, which no list ever selects); "Codes version" is a counter.
// The tax column header carries the configured tax label (Setting.alarm.taxLabel
// via pricing.getTax), not a hard-coded "HST".
const storedAt = (doc) => (doc && doc.createdAt ? toDate(doc.createdAt) : '');
function clientCsvColumns(taxLabel) {
  return [
    ['Homeowner(s)', (r) => r.homeowner || ''],
    ['Emails', (r) => (r.purchasers || []).map((p) => p.email).filter(Boolean).join('; ')],
    ['Contract', (r) => r.number || ''],
    ['Status', (r) => r.status || ''],
    ['Project', (r) => (r.project && r.project.name) || ''],
    ['Lot', (r) => (r.lot && r.lot.lotNumber) || ''],
    ['Address', (r) => r.address || ''],
    ['Account', (r) => (r.alarm && r.alarm.accountNumber) || ''],
    ['Installation', (r) => (r.alarm && r.alarm.installationStatus) || 'pending'],
    ['Installed on', (r) => toDate(r.alarm && r.alarm.installedOn)],
    ['Package', (r) => r.packageLabel || r.package || ''],
    ['Monthly (pre-tax)', (r) => dollars(r.unitCents)],
    [`Monthly incl. ${taxLabel}`, (r) => dollars(r.totalCents)],
    ['Next charge', (r) => toDate(r.nextChargeAt)],
    ['Signed', (r) => toDate(r.signedAt)],
    ['Code sheet', (r) => storedAt(r.documents && r.documents.codeSheet)],
    ['Welcome packet', (r) => storedAt(r.documents && r.documents.welcomePacket)],
    ['Codes version', (r) => num(r.codesVersion)],
    ['Pay link sent', (r) => num(r.payLink && r.payLink.sentCount)],
    ['Last pay link', (r) => toDate(r.payLink && r.payLink.lastSentAt)],
  ];
}

/**
 * Clients rows (toClientRow shape) → CSV text (pure). Header first, CRLF,
 * cells through metrics.csvCell (quoting + formula defusing), dates as
 * YYYY-MM-DD, money in dollars. `taxLabel` defaults to the configured one.
 * @param {object[]} rows
 * @param {{taxLabel?: string}} [o]
 * @returns {string}
 */
function clientsToCsv(rows = [], { taxLabel } = {}) {
  const label = String(taxLabel || pricing.getTax().taxLabel || 'tax').trim() || 'tax';
  const columns = clientCsvColumns(label);
  const lines = [columns.map(([h]) => metrics.csvCell(h)).join(',')];
  for (const r of rows) lines.push(columns.map(([, get]) => metrics.csvCell(get(r))).join(','));
  return `${lines.join('\r\n')}\r\n`;
}

/** from/to query values → { from: Date|null, toExclusive: Date|null }; throws validation_failed. */
function parseRange(f = {}) {
  const from = metrics.parseDateOnly(f.from);
  if (from === undefined) throw contractError('validation_failed', '"from" is not a valid date (YYYY-MM-DD)', { field: 'from' });
  const to = metrics.parseDateOnly(f.to);
  if (to === undefined) throw contractError('validation_failed', '"to" is not a valid date (YYYY-MM-DD)', { field: 'to' });
  // parseDateOnly gives 12:00 UTC of the day; widen to whole days.
  const start = from ? new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate())) : null;
  const end = to ? new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate() + 1)) : null;
  if (start && end && end <= start) throw contractError('validation_failed', '"to" must not be before "from"', { field: 'to' });
  return { from: start, toExclusive: end };
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

// Project filter values: project ids and 'custom' (the Custom clients bucket).
function validProjectIds(projectIds) {
  return metrics.projectFilterValues(projectIds);
}
// Mongo match for those values ({} = everything).
function projectScope(projectIds) {
  return metrics.projectClause(projectIds, { cast: true }) || {};
}
const scoped = (scope) => Object.keys(scope).length > 0;

/**
 * @param {{projectIds?: string|string[], months?: number, now?: Date}} [f]
 * @returns {Promise<object>} design §4.8 payload
 */
async function analytics({ projectIds, months = DEFAULT_MONTHS, now = new Date() } = {}) {
  const scope = projectScope(projectIds);
  const [contracts, projects] = await Promise.all([
    AlarmContract.find(scope).select(ANALYTICS_FIELDS).lean(),
    Project.find({}).select('name').lean(),
  ]);
  const payQuery = { status: { $ne: 'draft' } };
  if (scoped(scope)) payQuery.contract = { $in: contracts.map((c) => c._id) };
  const payments = await ContractPayment.find(payQuery).select(PAYMENT_FIELDS).limit(CSV_LIMIT).lean();
  const projectNames = new Map(projects.map((p) => [String(p._id), p.name || '']));
  return buildAnalyticsPayload({ contracts, payments, projectNames, now, months, projectIds: validProjectIds(projectIds) });
}

// Newest stored document per contract and kind for these contracts
// (groupDocuments shape; never ContractDocument.data).
async function documentsFor(ids = []) {
  if (!ids.length) return new Map();
  const rows = await ContractDocument.find({ contract: { $in: ids }, kind: { $in: CLIENT_DOCUMENT_KINDS } })
    .select('contract kind createdAt _id')
    .sort({ createdAt: -1 })
    .lean();
  return groupDocuments(rows);
}

/**
 * Server-paged Clients rows: metrics.listRows' filters + installation /
 * account / docs, each row extended with the alarm account, document
 * presence, pay link and reminder bookkeeping, plus summary tiles over the
 * whole filter.
 * @returns {Promise<{items: object[], total: number, page: number, pages: number, limit: number, summary: object}>}
 */
async function clientsRows(f = {}) {
  const now = new Date();
  const filter = clientsFilter(f, now);
  const { limit, page, skip } = metrics.pageParams(f);
  // The "In progress" chip counts drafts + sent agreements under the same
  // other filters (search, project, client type …).
  const inProgressFilter = clientsFilter({ ...f, status: 'in_progress' }, now);
  const [docs, total, tileRows, inProgress, setting] = await Promise.all([
    AlarmContract.find(filter)
      .select(CLIENT_FIELDS)
      .sort(clientsSortSpec(f.sort))
      .skip(skip)
      .limit(limit)
      .populate('project', 'name')
      .populate('lot', 'lotNumber')
      .lean(),
    AlarmContract.countDocuments(filter),
    AlarmContract.find(filter).select(CLIENT_TILE_FIELDS).limit(CLIENTS_CSV_LIMIT).lean(),
    AlarmContract.countDocuments(inProgressFilter),
    // alarm.programCustomPanels, for each row's pinsRequired.
    Setting.getSingleton(),
  ]);
  const grouped = await documentsFor(docs.map((c) => c._id));
  return {
    items: docs.map((c) => toClientRow(c, { now, documents: grouped.get(String(c._id)) || EMPTY_DOCS, setting })),
    total,
    page,
    pages: Math.max(1, Math.ceil(total / limit)),
    limit,
    summary: clientsSummary(tileRows, { inProgress }),
  };
}

/**
 * The Clients rows as CSV: the same filters and sort as clientsRows (status,
 * project, q, installation, account, docs, sort …), every page, header row
 * first. Column set: clientCsvColumns.
 * @param {object} [f] query values (as GET /clients takes them)
 * @returns {Promise<string>}
 */
async function clientsCsv(f = {}) {
  const now = new Date();
  const docs = await AlarmContract.find(clientsFilter(f, now))
    .select(CLIENT_FIELDS)
    .sort(clientsSortSpec(f.sort))
    .limit(CLIENTS_CSV_LIMIT)
    .populate('project', 'name')
    .populate('lot', 'lotNumber')
    .lean();
  const grouped = await documentsFor(docs.map((c) => c._id));
  return clientsToCsv(
    docs.map((c) => toClientRow(c, { now, documents: grouped.get(String(c._id)) || EMPTY_DOCS })),
    { taxLabel: pricing.getTax().taxLabel }
  );
}

/**
 * Payments CSV. `from` / `to` (YYYY-MM-DD, inclusive) select paid invoices
 * by paid date and unpaid ones by invoice date; `project` scopes to projects.
 * @param {{from?: string, to?: string, project?: string|string[]}} [f]
 * @returns {Promise<string>}
 */
async function paymentsCsv(f = {}) {
  const { from, toExclusive } = parseRange(f);
  const q = { status: { $ne: 'draft' } };
  const scope = projectScope(f.project || f.projectIds);
  if (scoped(scope)) {
    const inScope = await AlarmContract.find(scope).select('_id').lean();
    q.contract = { $in: inScope.map((c) => c._id) };
  }
  if (from || toExclusive) {
    const range = {};
    if (from) range.$gte = from;
    if (toExclusive) range.$lt = toExclusive;
    q.$or = [{ paidAt: range }, { paidAt: null, invoiceCreatedAt: range }];
  }
  const rows = await ContractPayment.find(q).select(PAYMENT_FIELDS).sort({ paidAt: 1, invoiceCreatedAt: 1 }).limit(CSV_LIMIT).lean();
  const contractIds = [...new Set(rows.map((r) => idStr(r.contract)).filter(Boolean))];
  const contracts = contractIds.length
    ? await AlarmContract.find({ _id: { $in: contractIds } })
        .select(CSV_CONTRACT_FIELDS)
        .populate('project', 'name')
        .populate('lot', 'lotNumber')
        .lean()
    : [];
  return paymentsToCsv(rows, new Map(contracts.map((c) => [String(c._id), c])));
}

module.exports = {
  analytics,
  clientsRows,
  clientsCsv,
  paymentsCsv,
  // pure helpers (routes + tests)
  clientCsvColumns,
  clientsToCsv,
  mergeFields,
  projectionCollisions,
  FIELD_LISTS,
  clampMonths,
  monthRange,
  everBilled,
  isMissedRow,
  hadFailure,
  homeownerName,
  packageLabel,
  buildMonthlySeries,
  computeKpis,
  packageMix,
  byProject,
  upcoming30d,
  aging,
  buildAnalyticsPayload,
  groupDocuments,
  toClientRow,
  pinsRequiredFor,
  clientsSummary,
  INSTALL_WAIT_STATUSES,
  clientsFilter,
  clientsSortSpec,
  paymentsToCsv,
  parseRange,
  validProjectIds,
  DEFAULT_CLIENT_STATUSES,
  IN_PROGRESS_STATUSES,
  INSTALLATION_STATUSES,
  CLIENT_DOCUMENT_KINDS,
  MIN_MONTHS,
  MAX_MONTHS,
  DEFAULT_MONTHS,
};
