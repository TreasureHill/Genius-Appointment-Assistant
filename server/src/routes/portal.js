const express = require('express');
const mongoose = require('mongoose');
const rateLimit = require('express-rate-limit');
const env = require('../config/env');
const AlarmContract = require('../models/AlarmContract');
const ContractPayment = require('../models/ContractPayment');
const ContractDocument = require('../models/ContractDocument');
const ContractEvent = require('../models/ContractEvent');
const PortalUser = require('../models/PortalUser');
const Setting = require('../models/Setting');
const portalAuth = require('../middleware/portalAuth');
const { resolveScheduleTimezone } = require('../services/sendWindow');
const { contractError } = require('../services/contracts/errors');
const offer = require('../services/contracts/offer');
const { canPerform, CONTRACT_STATUS_META, LIVE_BILLING_STATUSES } = require('../services/contracts/status');
const { clientTypeOf, propertyLabel, pinsRequiredFor } = require('../services/contracts/clientLabel');
const statutory = require('../services/contracts/statutory');
const setupRules = require('../services/contracts/setupRules');
const portalTokens = require('../services/contracts/portalTokens');
const paylink = require('../services/contracts/paylink');
const contractSetup = require('./contractSetup');

const { requirePortalAuth, requireFullPortalScope, startPortalSession, clearPortalCookie, PASSWORD_REQUIRED } = portalAuth;
const setup = contractSetup.setup;

// Homeowner portal API, mounted at /api/portal BEFORE the admin requireAuth
// wall (docs/clients-portal-design.md §4.3, §5). Public auth routes (rate
// limited per IP and per email) and protected routes behind
// middleware/portalAuth.requirePortalAuth (req.portalUser, req.portalClaims).
// Every :id is scoped to req.portalUser.contracts AND to what a homeowner may
// see (isVisibleContract: signed agreements, cancelled ones, and a current
// agreement waiting for their signature) — anything else is a 404.
//
// Session scope (req.portalScope): a password login / set-password / reset
// starts a FULL session; the emailed pay link (POST /auth/paylink, accepted
// only while the agreement awaits its first payment) starts a PAY session that
// may only see what the pay page needs and run checkout (GET /me, GET
// /contracts/:id — trimmed, no account number, card, invoices, documents or
// setup —, POST checkout, GET checkout-status). Everything else sits behind
// requireFullPortalScope → 403 password_required.
//
// Endpoints. Public: GET /brand; POST /auth/login, /auth/token-info,
// /auth/paylink, /auth/set-password, /auth/reset, /auth/forgot, /auth/logout.
// Session: GET /me, PATCH /me, POST /me/password, POST /auth/logout-all;
// per contract: GET /contracts/:id, POST checkout, POST billing-portal, GET
// checkout-status, GET documents/:kind (stored), GET
// documents/proof_of_monitoring, POST documents/code_sheet (on demand, with
// the password), PATCH reminders, GET activity, POST requests, POST cancel,
// POST sign-link, and the monitoring setup (GET setup, POST
// setup/contacts/reveal, PUT setup/contacts, PUT setup/codes, POST
// setup/reveal, PUT setup/notes, POST setup/submit — the rules are shared
// with the staff side in routes/contractSetup.js).
//
// Password-checking endpoints (reveal, code sheet, codes change, cancel,
// password change) share the login lockout (PortalUser.failedLogins →
// lockedUntil), an IP limiter (10 failures / 15 min) and a per-user limiter
// (5 failures / 15 min); a wrong password is 400 wrong_password, never a 401
// (the page treats 401 as "signed out").
//
// What a homeowner never sees: Stripe / DocuSign ids, staff notes or names,
// other purchasers' email addresses or phone numbers, event messages, unsigned
// drafts, code values (except through the audited reveal and code sheet).
// Responses are built field by field rather than by stripping a document, so
// a new model field can't leak by accident.
const router = express.Router();

// Collaborators (models, services, clock), swappable in tests through
// router._deps. The models are the same objects tests may stub statics on.
const deps = {
  AlarmContract: () => AlarmContract,
  ContractPayment: () => ContractPayment,
  ContractDocument: () => ContractDocument,
  ContractEvent: () => ContractEvent,
  PortalUser: () => PortalUser,
  getSetting: () => Setting.getSingleton(),
  emails: () => require('../services/contracts/emails'),
  billing: () => require('../services/contracts/billing'),
  codes: () => require('../services/contracts/codes'),
  contractDocuments: () => require('../services/contracts/contractDocuments'),
  signers: () => require('../services/contracts/signers'),
  stripeClient: () => require('../services/contracts/stripeClient'),
  logContractEvent: (ev) => require('../services/contracts/eventLogger').logContractEvent(ev),
  now: () => new Date(),
};

// Homeowners get our wording, never an upstream one: an error without a known
// code (a Stripe "No such customer: 'cus_…'", a raw Mongo error) becomes a
// generic message here. The full text still reaches the server log.
function sendError(res, err) {
  const { status, body } = contractSetup.errorResponse(err);
  if (status >= 500) console.error('[portal]', body.error, err && err.message);
  if (body.error === 'upstream_error') {
    body.message = 'Something went wrong on our side. Please try again in a few minutes.';
  }
  return res.status(status).json(body);
}

// Async route body → JSON error on any throw.
const route = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (res.headersSent) return res.destroy();
    return sendError(res, err);
  }
};

// Login CSRF guard. The app's global urlencoded parser would happily read a
// cross-site <form method=POST> to /auth/login and set the psid cookie for an
// attacker's account (SameSite=Lax limits sending cookies, not setting them).
// Our client only ever sends JSON or no body at all, and a cross-site page
// can't send JSON without a CORS preflight we refuse, so any other body type
// on a state-changing request is rejected outright.
router.use((req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.headers['content-type'] && !req.is('application/json')) {
    return res.status(415).json({ error: 'unsupported_media_type', message: 'Send the request as JSON.' });
  }
  return next();
});

// ---------------------------------------------------------------------------
// Rate limits + lockout
// ---------------------------------------------------------------------------

const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILED_LOGINS = 10;
const LOCKOUT_MS = 15 * 60 * 1000;

const S = (v) => (v == null ? '' : String(v));
const normEmail = (e) => S(e).trim().toLowerCase();
const looksLikeEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 254;
const idStr = (v) => String((v && v._id) || v || '');

const tooMany = (req, res) => res.status(429).json({ error: 'rate_limited', message: 'Too many attempts. Please wait a few minutes and try again.' });

// Each limiter keeps its own store (express-rate-limit refuses a shared one);
// the list lets tests start from a clean slate (router.helpers.resetRateLimits).
const limiterStores = [];
function limiter(options) {
  const store = new rateLimit.MemoryStore();
  limiterStores.push(store);
  return rateLimit({ windowMs: WINDOW_MS, standardHeaders: true, legacyHeaders: false, handler: tooMany, store, ...options });
}

// Per client IP (trust proxy 1 → the real client behind Caddy). onlyFailures:
// a successful request gives its slot back (login: a household behind one
// address signing in all day never hits the wall, a guesser does).
const ipLimiter = (max, { onlyFailures = false } = {}) => limiter({ max, skipSuccessfulRequests: Boolean(onlyFailures) });

// Per email address, so credential stuffing spread over many IPs still hits a
// wall. Requests without an email fall through to the IP limiter only.
const emailLimiter = (max, { onlyFailures = false } = {}) =>
  limiter({
    max,
    standardHeaders: false,
    keyGenerator: (req) => `email:${normEmail(req.body && req.body.email)}`,
    skip: (req) => !normEmail(req.body && req.body.email),
    // Login counts failures only: otherwise anyone who knows a homeowner's
    // email could spend the budget and keep the real owner out.
    skipSuccessfulRequests: Boolean(onlyFailures),
  });

const loginLimits = [ipLimiter(20, { onlyFailures: true }), emailLimiter(10, { onlyFailures: true })];
const forgotLimits = [ipLimiter(5), emailLimiter(3)];
const tokenLimits = [ipLimiter(30)];

// Password-checking endpoints inside a session (§4.3): only a wrong password
// counts (checkPassword sets res.locals.passwordFailed), so a homeowner
// saving codes or downloading a sheet all afternoon is never refused.
const onlyWrongPasswords = { skipSuccessfulRequests: true, requestWasSuccessful: (req, res) => !res.locals.passwordFailed };
const passwordLimits = [
  limiter({ max: 10, ...onlyWrongPasswords }),
  limiter({ max: 5, standardHeaders: false, keyGenerator: (req) => `user:${idStr(req.portalUser)}`, ...onlyWrongPasswords }),
];
const requestLimits = [ipLimiter(20)];
const signLinkLimits = [ipLimiter(20)];

// bcrypt.compare against this when the email is unknown, so a missing account
// takes as long to reject as a wrong password (no timing oracle).
let dummyHashPromise = null;
const dummyHash = () => {
  if (!dummyHashPromise) dummyHashPromise = portalTokens.hashPassword('not-a-real-password-xx');
  return dummyHashPromise;
};

/**
 * Check the signed-in homeowner's password again (reveal, code sheet, codes
 * change, cancel, password change). Shares the login lockout: a wrong
 * password counts in PortalUser.failedLogins and the 10th locks the account
 * for 15 minutes (the login page then refuses too). Wrong = 400
 * wrong_password with `field`, never a 401.
 * @param {object} req with req.portalUser
 * @param {object} res res.locals.passwordFailed is set for the limiters
 * @param {string} password
 * @param {{field?: string}} [o] the form field to point at
 * @returns {Promise<true>}
 * @throws validation_failed | password_required | account_locked {retryAfter} | wrong_password {field}
 */
async function checkPassword(req, res, password, { field = 'password' } = {}) {
  const user = req.portalUser;
  if (!user || !user.passwordHash) throw contractError('password_required', PASSWORD_REQUIRED.message);
  if (typeof password !== 'string' || !password) throw contractError('validation_failed', 'Enter your password', { field });
  const now = deps.now();
  const lockedUntil = user.lockedUntil ? new Date(user.lockedUntil).getTime() : 0;
  if (lockedUntil > now.getTime()) {
    throw contractError('account_locked', 'Too many wrong passwords. Please try again in a few minutes.', {
      retryAfter: Math.ceil((lockedUntil - now.getTime()) / 1000),
    });
  }
  if (await portalTokens.verifyPassword(user, password)) {
    if (Number(user.failedLogins) > 0) {
      await deps.PortalUser().updateOne({ _id: user._id }, { $set: { failedLogins: 0 } }).catch(() => {});
    }
    return true;
  }
  res.locals.passwordFailed = true;
  // Atomic $inc so parallel guesses all count; lock on reaching the limit.
  const after = await deps.PortalUser().findOneAndUpdate({ _id: user._id }, { $inc: { failedLogins: 1 } }, { new: true });
  if (after && Number(after.failedLogins) >= MAX_FAILED_LOGINS) {
    await deps.PortalUser().updateOne({ _id: user._id }, { $set: { lockedUntil: new Date(now.getTime() + LOCKOUT_MS), failedLogins: 0 } });
    throw contractError('account_locked', 'Too many wrong passwords. Please try again in 15 minutes.', { retryAfter: LOCKOUT_MS / 1000 });
  }
  throw contractError('wrong_password', 'That password is not right', { field });
}

// ---------------------------------------------------------------------------
// Pure helpers (exported as router.helpers for tests)
// ---------------------------------------------------------------------------

const SIGNED_LIVE = setup.SIGNED_LIVE;
// What a homeowner sees in the portal: signed agreements (running or
// cancelled) and a current agreement waiting for their signature (a new
// agreement after "start again"). Drafts, declined and voided ones never.
const VISIBLE_STATUSES = Object.freeze([...SIGNED_LIVE, 'canceled']);

/** May the homeowner see this contract at all? (pure) */
function isVisibleContract(c) {
  if (!c) return false;
  if (VISIBLE_STATUSES.includes(c.status)) return true;
  return c.status === 'sent' && c.isCurrent !== false;
}

/** Is `id` one of this portal user's contracts? Invalid ids are simply "no". */
function ownsContract(user, id) {
  const s = String(id || '');
  if (!user || !mongoose.Types.ObjectId.isValid(s) || !/^[a-f0-9]{24}$/i.test(s)) return false;
  return (user.contracts || []).some((c) => idStr(c) === s.toLowerCase());
}

// The stored documents a homeowner may download, and where the contract keeps
// each one's ContractDocument id (newest row of the kind is the fallback).
// The code sheet is not stored any more: it is generated on demand behind the
// password (POST …/documents/code_sheet, §4.6), as is the proof of
// monitoring letter (GET …/documents/proof_of_monitoring).
const PORTAL_DOCUMENT_KINDS = Object.freeze({
  agreement_signed: { ref: ['documents', 'signed'], suffix: 'signed', label: 'Signed agreement' },
  certificate: { ref: ['documents', 'certificate'], suffix: 'certificate', label: 'Certificate of completion' },
  welcome_packet: { ref: ['alarm', 'documents', 'welcomePacket'], suffix: 'welcome-packet', label: 'Welcome packet' },
});

/** May this stored kind be served? (pure; `setting` kept for callers, no kind is gated now) */
function isPortalDocumentKind(kind, setting = null) { // eslint-disable-line no-unused-vars
  return Object.prototype.hasOwnProperty.call(PORTAL_DOCUMENT_KINDS, kind);
}

/** The stored kinds the portal lists (pure). */
function portalDocumentKinds(setting = null) {
  return Object.keys(PORTAL_DOCUMENT_KINDS).filter((k) => isPortalDocumentKind(k, setting));
}

// The ContractDocument id the contract points at for a kind, or null.
function documentRef(c, kind) {
  let v = c;
  for (const p of PORTAL_DOCUMENT_KINDS[kind].ref) v = v ? v[p] : null;
  return v || null;
}

// Where to send someone right after they set a password or log in: the pay
// page of the first contract still waiting for its first payment.
function nextPathFor(contracts) {
  const c = (contracts || []).find((x) => x && canPerform('checkout', x));
  return c ? `/portal/pay?contract=${idStr(c)}` : '/portal';
}

/**
 * A portal path from the client's `next` (the ?next= of an emailed
 * set-password link: "/setup?contract=…"), or '' when it is not a plain
 * portal path (pure). Same rule as emails.setPasswordUrl, plus no "..".
 * @returns {string} '/portal/…' or ''
 */
function safeNext(next) {
  let n = S(next).trim();
  if (n === '/portal' || n.startsWith('/portal/') || n.startsWith('/portal?')) n = n.slice('/portal'.length) || '/';
  // "/portal?x" leaves "?x": the overview with a query.
  if (n.startsWith('?')) n = `/${n}`;
  // No dot segments, encoded ones included: a browser resolves "%2e%2e" like
  // "..", which would lead out of the portal.
  if (!/^\/(?!\/)[A-Za-z0-9/_\-.~?=&%]*$/.test(n) || n.includes('..') || /%2e/i.test(n)) return '';
  if (n === '/') return '/portal';
  return n.startsWith('/?') ? `/portal${n.slice(1)}` : `/portal${n}`;
}

// Branding shown to homeowners (login page, header, emergency card). The
// schema defaults (Apex Surveillance) fill anything Settings leaves out, so
// the portal is never unbranded; only these fields are public (§5.3).
const PUBLIC_BRAND_FIELDS = [
  'companyName',
  'legalName',
  'tagline',
  'phone',
  'phoneDigits',
  'email',
  'website',
  'address',
  'primaryColor',
  'darkColor',
  'portalTitle',
  'monitoringCentreName',
  'monitoringCentrePhone',
  'monitoringCentrePhoneDigits',
  'officeHours',
  'emergencyNumber',
];
const DIGIT_FIELDS = ['phoneDigits', 'monitoringCentrePhoneDigits'];
const BRAND_FALLBACK = Object.freeze({
  companyName: 'Apex Surveillance',
  legalName: 'Apex Surveillance',
  tagline: 'Professional alarm monitoring',
  phone: '1-844-420-APEX (2739)',
  phoneDigits: '18444202739',
  email: 'Info@apexsurveillance.com',
  website: 'apexsurveillance.com',
  address: '',
  primaryColor: '#F5A800',
  darkColor: '#0B0B0B',
  portalTitle: 'Homeowner portal',
  monitoringCentreName: 'Apex Monitoring',
  monitoringCentrePhone: '',
  monitoringCentrePhoneDigits: '',
  officeHours: '',
  emergencyNumber: '911',
});
let brandDefaultsCache = null;
function brandDefaults() {
  if (brandDefaultsCache) return brandDefaultsCache;
  try {
    const b = new Setting().toObject().alarm.brand;
    brandDefaultsCache = { ...BRAND_FALLBACK, ...Object.fromEntries(PUBLIC_BRAND_FIELDS.filter((k) => b && b[k] != null).map((k) => [k, b[k]])) };
  } catch {
    brandDefaultsCache = { ...BRAND_FALLBACK };
  }
  return brandDefaultsCache;
}

/** The public brand block for /brand and /me (pure given the setting). */
function publicBrand(setting) {
  const d = brandDefaults();
  const b = (setting && setting.alarm && setting.alarm.brand) || {};
  const out = {};
  for (const k of PUBLIC_BRAND_FIELDS) {
    const v = b[k];
    out[k] = v == null ? S(d[k]) : String(v);
  }
  // Never an unnamed company, an unreadable accent or a dial string with letters.
  if (!out.companyName.trim()) out.companyName = d.companyName;
  if (!out.legalName.trim()) out.legalName = out.companyName;
  if (!out.emergencyNumber.trim()) out.emergencyNumber = d.emergencyNumber;
  if (!/^#[0-9a-f]{6}$/i.test(out.primaryColor)) out.primaryColor = d.primaryColor;
  if (!/^#[0-9a-f]{6}$/i.test(out.darkColor)) out.darkColor = d.darkColor;
  for (const k of DIGIT_FIELDS) out[k] = out[k].replace(/\D/g, '').slice(0, 15);
  out.logoUrl = '/api/brand/logo';
  return out;
}

/** The emergency card of the Overview (pure, from the public brand). */
function emergencyFor(setting) {
  const b = publicBrand(setting);
  return {
    emergencyNumber: b.emergencyNumber,
    monitoringCentreName: b.monitoringCentreName,
    monitoringCentrePhone: b.monitoringCentrePhone,
    monitoringCentrePhoneDigits: b.monitoringCentrePhoneDigits,
    officeHours: b.officeHours,
    phone: b.phone,
    phoneDigits: b.phoneDigits,
  };
}

/**
 * One contract in a list (/me) and the head of every contract view (pure).
 * A pay session and an agreement waiting for signature get no account number.
 * @param {object} c lean contract
 * @param {{scope?: 'full'|'pay'}} [o]
 */
function contractSummary(c, { scope = 'full' } = {}) {
  const b = c.billing || {};
  const alarm = c.alarm || {};
  const pr = c.property || {};
  // Words from the pricing snapshot (what they signed), the frozen table or
  // offer row (custom plans), else the configured labels: the page never
  // hard-codes package names or "HST".
  const labels = offer.labelsFor(c);
  const signing = c.status === 'sent';
  return {
    id: idStr(c),
    number: c.number,
    status: c.status,
    statusLabel: (CONTRACT_STATUS_META[c.status] || {}).label || c.status,
    package: c.package || null,
    packageLabel: c.package ? labels.packageLabel : '',
    planIsCustom: Boolean(labels.isCustom),
    taxLabel: labels.taxLabel,
    pricing: c.pricing && c.pricing.totalCents != null
      ? {
          unitCents: c.pricing.unitCents,
          taxBps: c.pricing.taxBps,
          taxCents: c.pricing.taxCents,
          totalCents: c.pricing.totalCents,
          currency: c.pricing.currency,
          label: labels.packageLabel,
          taxLabel: labels.taxLabel,
        }
      : null,
    property: {
      projectName: S(pr.projectName),
      model: S(pr.model),
      lotNumber: S(pr.lotNumber),
      address: S(pr.address),
      city: S(pr.city),
      province: S(pr.province),
      postalCode: S(pr.postalCode),
    },
    propertyLabel: propertyLabel(c),
    clientType: clientTypeOf(c),
    isCurrent: c.isCurrent !== false,
    needsSigning: signing,
    needsAttention: c.needsAttention || '',
    signedAt: c.signedAt || null,
    nextChargeAt: ['active', 'past_due'].includes(c.status) && !b.cancelAtPeriodEnd ? b.currentPeriodEnd || null : null,
    // The monitoring account (codes stay behind the password).
    accountNumber: scope === 'pay' || signing ? '' : alarm.accountNumber || '',
    installationStatus: alarm.installationStatus || 'pending',
    installedOn: alarm.installedOn || null,
    monitoringStartedAt: c.monitoringStartedAt || null,
  };
}

function publicPayment(p) {
  return {
    id: idStr(p),
    number: p.number || '',
    status: p.status,
    missed: Boolean(p.missed),
    periodStart: p.periodStart || null,
    periodEnd: p.periodEnd || null,
    createdAt: p.invoiceCreatedAt || null,
    paidAt: p.paidAt || null,
    subtotalCents: p.subtotalCents,
    taxCents: p.taxCents,
    totalCents: p.totalCents,
    amountPaidCents: p.amountPaidCents,
    amountRemainingCents: p.amountRemainingCents,
    amountRefundedCents: p.amountRefundedCents || 0,
    nextPaymentAttempt: p.nextPaymentAttempt || null,
    hostedInvoiceUrl: p.hostedInvoiceUrl || '',
    invoicePdfUrl: p.invoicePdfUrl || '',
  };
}

/**
 * The Overview's steps (pure): Signed → Payment → Contacts and codes →
 * Installation (Connect & test for a custom client) → Monitoring live. The
 * first step not done is 'current'. Empty for an agreement that is not
 * signed and running (cancelled, waiting for signature).
 * @returns {Array<{key: string, label: string, state: 'done'|'current'|'upcoming', at: Date|null}>}
 */
function nextStepsFor(c, setting) {
  if (!c || !SIGNED_LIVE.includes(c.status)) return [];
  const b = c.billing || {};
  const alarm = c.alarm || {};
  const setupStatus = setup.effectiveSetupStatus(c, setting);
  const custom = clientTypeOf(c) === 'custom';
  const steps = [
    { key: 'signed', label: 'Agreement signed', done: true, at: c.signedAt || null },
    { key: 'payment', label: 'Monthly payment', done: c.status !== 'awaiting_payment', at: b.firstPaidAt || b.startedAt || null },
    {
      key: 'setup',
      label: 'Contacts and codes',
      done: ['submitted', 'legacy'].includes(setupStatus),
      at: (alarm.setup && alarm.setup.submittedAt) || null,
    },
    custom
      ? { key: 'connect', label: 'Connect & test', done: alarm.installationStatus === 'installed', at: alarm.installedOn || null }
      : { key: 'installation', label: 'Installation', done: alarm.installationStatus === 'installed', at: alarm.installedOn || null },
    { key: 'monitoring_live', label: 'Monitoring live', done: Boolean(c.monitoringStartedAt), at: c.monitoringStartedAt || null },
  ];
  let seenCurrent = false;
  return steps.map((s) => {
    let state = 'done';
    if (!s.done) {
      state = seenCurrent ? 'upcoming' : 'current';
      seenCurrent = true;
    }
    return { key: s.key, label: s.label, state, at: s.done ? s.at : null };
  });
}

/** The setup card of the Overview (pure; flags only, never a value). */
function setupSummary(c, setting) {
  const alarm = c.alarm || {};
  const st = alarm.setup || {};
  const status = setup.effectiveSetupStatus(c, setting);
  const purged = Boolean(st.purgedAt);
  const open = setup.isSetupOpen(c);
  return {
    status,
    statusLabel: setup.SETUP_STATUS_LABEL[status] || '',
    open,
    canEdit: open,
    contactsCount: purged ? 0 : Array.isArray(alarm.callList) ? alarm.callList.length : 0,
    codesSet: !purged && Number(alarm.codesVersion) > 0,
    hasNotes: !purged && Boolean(S(st.notes).trim()),
    submittedAt: st.submittedAt || null,
    pendingSync: Boolean(st.pendingSync),
    needsConfirmation: status === 'needs_confirmation',
    purged,
  };
}

/** Proof of monitoring letter on offer? (pure, §5.1: active, monitoring started) */
function proofAvailable(c) {
  const alarm = c.alarm || {};
  return c.status === 'active' && c.isCurrent !== false && Boolean(S(alarm.accountNumber).trim()) && Boolean(c.monitoringStartedAt);
}

// The cancel terms and their wording, shared with the cancel_requested email
// (lazy: billing loads Stripe; both functions used here are pure).
const cancelTermsOf = (...a) => require('../services/contracts/billing').customerCancelTerms(...a);
const cancelWords = () => require('../services/contracts/templates');

/**
 * "Cancel my service" (§3.5, pure): available on a current, running
 * agreement with no open request and no cancellation already scheduled.
 * The dates offered and what each does with the money come from
 * billing.customerCancelTerms, the terms the request is recorded with and
 * the cancel_requested email states (R1-04, R5-01, R5-02, R5-04): a refund
 * of every payment while an enforced statutory window is open (then only
 * 'today'); only 'today' while a monitoring invoice for service before
 * today is unpaid (it stays due) or no subscription runs; otherwise the end
 * of the paid period or today, with the agreement's refund rule. Per date:
 * refundRule (a code), refundCents, refundText and chargeText (sentences).
 * @param {object} c lean contract
 * @param {{payments?: object[], setting?: object|null, now?: Date}} [o]
 *   payments: its ContractPayment rows; setting: for setupFeatureStartedAt
 *   (agreements signed before it have no copy date on record)
 */
function cancelServiceFor(c, { payments = [], setting = null, now = new Date() } = {}) {
  const b = c.billing || {};
  const running = SIGNED_LIVE.includes(c.status) && c.isCurrent !== false;
  const r = c.cancelRequest || {};
  const open = r.requestedAt && !r.handledAt ? r : null;
  const scheduled = Boolean(b.cancelAtPeriodEnd);
  const available = running && !open && !scheduled;
  const since = (setting && setting.alarm && setting.alarm.setupFeatureStartedAt) || null;
  const t = cancelTermsOf(c, payments, { now, noticeAt: open ? open.requestedAt : now, copyTrackedSince: since });
  const words = cancelWords();
  const termOf = (eff) => {
    const x = t.terms[eff];
    return {
      refundRule: x.refundRule,
      refundCents: x.refundCents,
      refundText: words.refundRuleText(x.refundRule, t.policy, { cents: x.refundCents }),
      chargeText: words.chargeTextFor({ openCents: t.openCents, paid: t.paid }),
    };
  };
  const statutoryRefund = t.terms.today.refundRule === 'statutory';
  return {
    available,
    policy: t.policy,
    options: available ? t.options : [],
    terms: { today: termOf('today'), period_end: termOf('period_end') },
    paid: t.paid,
    monitored: t.monitored,
    openCents: t.openCents,
    paidThrough: t.paidThrough,
    // Only a window the app enforces, with something paid to give back.
    statutory: statutoryRefund ? { rule: t.statutory.rule, endsAt: t.statutory.endsAt } : null,
    periodEndAt: t.periodEndAt,
    scheduledEndAt: scheduled ? b.currentPeriodEnd || null : null,
    request: open ? { requestedAt: open.requestedAt, effectiveAt: open.effectiveAt || null, effective: S(open.effective) } : null,
  };
}

/**
 * "Pay now" for an overdue account (pure): the newest open or uncollectible
 * invoice with Stripe's hosted page. null when nothing is overdue.
 * @param {object} c
 * @param {Array<object>} payments newest first
 */
function payNowFor(c, payments = []) {
  if (!['past_due', 'unpaid'].includes(c.status)) return null;
  const p = (payments || []).find((x) => x && ['open', 'uncollectible'].includes(x.status) && x.hostedInvoiceUrl);
  if (!p) return null;
  return {
    url: p.hostedInvoiceUrl,
    amountCents: Number(p.amountRemainingCents) || Number(p.amountDueCents) || Number(p.totalCents) || 0,
    invoiceNumber: p.number || '',
    invoiceDate: p.invoiceCreatedAt || p.periodStart || null,
    nextAttemptAt: p.nextPaymentAttempt || null,
  };
}

/**
 * The homeowner-safe view of one signed contract (pure).
 * @param {object} c lean contract
 * @param {{payments?: object[], documents?: object[], setting?: object, ownedIds?: Set<string>, cardShared?: boolean}} [o]
 *   ownedIds: the user's contract ids (replacedBy / regeneratedFrom are only
 *   linked when they are this user's too)
 *   cardShared: the Stripe customer is another household's too (no "Update card")
 */
function publicContract(c, { payments = [], documents = [], setting = null, ownedIds = null, now = new Date(), cardShared = false } = {}) {
  const b = c.billing || {};
  const alarm = (setting && setting.alarm) || {};
  const system = (c.alarm && c.alarm.system) || {};
  const packetDocs = (c.alarm && c.alarm.documents) || {};
  const docs = c.documents || {};
  const visiblePayments = payments.filter((p) => p.status !== 'draft');
  const owned = (id) => (id && ownedIds && ownedIds.has(idStr(id)) ? idStr(id) : null);
  const sheet = setup.codeSheetOffer(c, setting);
  return {
    ...contractSummary(c),
    scope: 'full',
    signingMode: c.signingMode,
    // So the page can word "your welcome packet follows once payment is set
    // up" only when Settings actually send one, and name the company.
    companyName: publicBrand(setting).companyName,
    welcomePacketOnActivation: alarm.sendWelcomePacketOnActivation !== false,
    welcomePacketSentAt: packetDocs.welcomePacketSentAt || null,
    // Names and roles only: a co-buyer's contact details aren't this user's to see.
    purchasers: (c.purchasers || []).map((p) => ({ role: p.role, name: p.name })),
    billing: {
      status: b.status || 'none',
      startedAt: b.startedAt || null,
      currentPeriodStart: b.currentPeriodStart || null,
      currentPeriodEnd: b.currentPeriodEnd || null,
      cancelAtPeriodEnd: Boolean(b.cancelAtPeriodEnd),
      canceledAt: b.canceledAt || null,
      endedAt: b.endedAt || null,
      card: b.pmLast4 ? { brand: b.pmBrand || '', last4: b.pmLast4, expMonth: b.pmExpMonth, expYear: b.pmExpYear } : null,
      paidCount: b.paidCount || 0,
      totalPaidCents: b.totalPaidCents || 0,
      missedCount: b.missedCount || 0,
      missedOpenCents: b.missedOpenCents || 0,
      lastFailureMessage: ['past_due', 'unpaid'].includes(c.status) ? b.lastFailureMessage || '' : '',
    },
    // The installed system, as printed in the welcome packet (no codes here).
    system: {
      panelModel: system.panelModel || '',
      keypads: system.keypads || '',
      connection: system.connection || '',
      appName: system.appName || '',
    },
    reminders: {
      enabled: !c.reminders || c.reminders.enabled !== false,
      daysBefore: Number(alarm.reminderDaysBefore) || 3,
      // When staff switched reminders off globally, the homeowner's own
      // switch does nothing; the page says so.
      globalEnabled: alarm.paymentRemindersEnabled !== false,
    },
    actions: {
      checkout: canPerform('checkout', c) && Boolean(env.stripe.billable),
      // Not when the Stripe customer is another household's too: the billing
      // portal refuses then (cardSharedWithOtherHousehold), and the page says
      // how to reach us instead.
      manageCard: Boolean(b.customerId) && Boolean(env.stripe.configured) && !cardShared,
    },
    paymentsConfigured: Boolean(env.stripe.billable),
    payments: visiblePayments.map(publicPayment),
    payNow: payNowFor(c, visiblePayments),
    documents: documents
      .filter((d) => isPortalDocumentKind(d.kind, setting))
      .map((d) => ({ kind: d.kind, label: PORTAL_DOCUMENT_KINDS[d.kind].label, filename: d.filename, size: d.size, createdAt: d.createdAt })),
    // Generated when asked, never stored (§4.6, §8.5). Leaving out the
    // spoken words is offered only when the sheet has keypad PINs: for a
    // client whose keypad we do not program, the sheet would hold no codes.
    onDemand: {
      codeSheet: { available: sheet.available, reason: sheet.reason, needsPassword: true, verbalOption: pinsRequiredFor(c, setting) },
      proofOfMonitoring: { available: proofAvailable(c) },
    },
    nextSteps: nextStepsFor(c, setting),
    setup: setupSummary(c, setting),
    emergency: emergencyFor(setting),
    copy: { sentAt: docs.copySentAt || null, receivedAt: docs.copyReceivedAt || null },
    cancelService: cancelServiceFor(c, { payments, setting, now }),
    replacedBy: owned(c.replacedBy),
    regeneratedFrom: owned(c.regeneratedFrom),
  };
}

/** A pay session's view of a contract: what the pay page needs, nothing more (pure, §5.4). */
function payView(c, setting) {
  const s = contractSummary(c, { scope: 'pay' });
  const alarm = (setting && setting.alarm) || {};
  return {
    id: s.id,
    number: s.number,
    status: s.status,
    statusLabel: s.statusLabel,
    needsAttention: s.needsAttention,
    package: s.package,
    packageLabel: s.packageLabel,
    planIsCustom: s.planIsCustom,
    taxLabel: s.taxLabel,
    pricing: s.pricing,
    property: s.property,
    propertyLabel: s.propertyLabel,
    clientType: s.clientType,
    companyName: publicBrand(setting).companyName,
    signingMode: c.signingMode,
    welcomePacketOnActivation: alarm.sendWelcomePacketOnActivation !== false,
    actions: { checkout: canPerform('checkout', c) && Boolean(env.stripe.billable) },
    paymentsConfigured: Boolean(env.stripe.billable),
    scope: 'pay',
  };
}

// The signer row of this user on a contract (their email, a signer).
function signerOf(c, email) {
  return (c.purchasers || []).find((p) => p && normEmail(p.email) === normEmail(email) && p.signs !== false) || null;
}
const hasSigned = (p) => Boolean(p && (p.signedAt || p.signStatus === 'signed' || p.signStatus === 'completed'));

/** A new agreement waiting for signatures (pure): who signed so far, and this user's turn. */
function signingView(c, user, setting) {
  const me = signerOf(c, user && user.email);
  const delivery = (c.envelope && c.envelope.delivery) === 'app' ? 'app' : 'docusign';
  return {
    ...contractSummary(c),
    scope: 'full',
    companyName: publicBrand(setting).companyName,
    signingMode: c.signingMode,
    purchasers: (c.purchasers || []).map((p) => ({ role: p.role, name: p.name, signs: p.signs !== false, signed: hasSigned(p) })),
    signing: {
      delivery,
      mySignStatus: me ? (hasSigned(me) ? 'signed' : S(me.signStatus) || 'pending') : '',
      canRequestLink: delivery === 'app' && Boolean(me && me.recipientId) && !hasSigned(me),
    },
  };
}

// Activity (§5.2): the event types a homeowner may see, and the text the
// server writes for each from the type and safe meta only. Event messages,
// staff names and email addresses are never returned.
const ACTIVITY_TEXT = Object.freeze({
  sent: 'Agreement sent to you for signing',
  completed: 'Agreement signed',
  paper_signed: 'Agreement signed',
  countersigned: 'Agreement countersigned',
  copy_sent: 'A copy of the signed agreement was emailed to you',
  activated: 'Monthly payment set up',
  payment_succeeded: 'Payment received',
  payment_failed: 'A payment did not go through',
  payment_refunded: 'Payment refunded',
  refund_issued: 'Refund issued',
  cancel_requested: 'Cancellation requested',
  canceled: 'Service cancelled',
  installed: 'System installed',
  welcome_packet_sent: 'Welcome packet emailed',
  monitoring_started: 'Monitoring started',
  setup_contacts_saved: 'Emergency contacts saved',
  setup_codes_saved: 'Codes saved',
  setup_notes_saved: 'Notes for responders saved',
  setup_submitted: 'Contacts and codes submitted',
  setup_confirmed: 'Contacts and codes confirmed',
  setup_synced: 'Contacts and codes passed to the monitoring centre',
  portal_request: 'Message sent',
  portal_request_handled: 'Your message was answered',
});
const PORTAL_ACTIVITY_TYPES = Object.freeze(Object.keys(ACTIVITY_TEXT));

const fmtCents = (cents) => `$${(Math.round(Number(cents) || 0) / 100).toFixed(2)}`;

/**
 * One activity row (pure), or null for a type the portal does not show.
 * custom: the agreement is a custom client's, whose own system is connected
 * and tested, not installed (older events carry no meta.connected).
 */
function activityItem(ev, { custom = false } = {}) {
  if (!ev || !Object.prototype.hasOwnProperty.call(ACTIVITY_TEXT, ev.type)) return null;
  const meta = ev.meta || {};
  let text = ACTIVITY_TEXT[ev.type];
  if (ev.type === 'installed' && (custom || meta.connected === true)) text = 'System connected';
  const label = setup.REQUEST_LABELS[S(meta.requestType)] || '';
  if (ev.type === 'refund_issued' && Number(meta.cents) > 0) text = `Refund issued: ${fmtCents(meta.cents)}`;
  else if (ev.type === 'portal_request' && label) text = `Message sent: ${label}`;
  else if (ev.type === 'portal_request_handled' && label) text = `Your message was answered (${label})`;
  else if (ev.type === 'setup_submitted' && meta.by === 'staff') text = 'Contacts and codes entered by our team';
  return { at: ev.createdAt || null, type: ev.type, text };
}

// ---------------------------------------------------------------------------
// Shared steps
// ---------------------------------------------------------------------------

const plainOf = (v) => (v && typeof v.toObject === 'function' ? v.toObject() : v);
const clientMeta = (req) => ({ ip: S(req.ip).slice(0, 64), userAgent: S(req.get && req.get('user-agent')).slice(0, 200) });

async function loadSetting() {
  try {
    return plainOf(await deps.getSetting());
  } catch {
    return null;
  }
}

// Load a contract the logged-in user is linked to and may see, else throw
// not_found. The query repeats the scope ($in user.contracts) so even a bug
// in ownsContract can't hand out someone else's contract.
async function loadOwnedContract(req, { lean = true } = {}) {
  const id = req.params.id;
  if (!ownsContract(req.portalUser, id)) throw contractError('not_found', 'Not found');
  const q = deps.AlarmContract().findOne({ $and: [{ _id: id }, { _id: { $in: req.portalUser.contracts || [] } }] });
  const c = lean ? await q.lean() : await q;
  if (!c || !isVisibleContract(c)) throw contractError('not_found', 'Not found');
  return c;
}

// First successful login per contract → portal.firstLoginAt + one
// 'portal_login' event (not one per login: that would flood the timeline).
// Returns the ids of the contracts whose first login was just recorded.
async function recordLogin(user, { via = 'password' } = {}) {
  const now = deps.now();
  const AC = deps.AlarmContract();
  await deps.PortalUser().updateOne({ _id: user._id }, { $set: { lastLoginAt: now, failedLogins: 0, lockedUntil: null } });
  const ids = user.contracts || [];
  if (!ids.length) return [];
  const recorded = [];
  const firsts = await AC.find({ _id: { $in: ids }, 'portal.firstLoginAt': null }).select('_id lot project number').lean();
  for (const c of firsts) {
    const r = await AC.updateOne({ _id: c._id, 'portal.firstLoginAt': null }, { $set: { 'portal.firstLoginAt': now } });
    if (r.modifiedCount > 0) {
      recorded.push(String(c._id));
      await deps.logContractEvent({
        contract: c,
        type: 'portal_login',
        actor: 'homeowner',
        actorName: user.email,
        message: `${user.email} logged in to the homeowner portal for the first time${via === 'paylink' ? ' (payment link)' : ''}`,
        meta: { via },
      });
    }
  }
  return recorded;
}

// The user's contracts they may see, newest first.
async function contractsFor(user) {
  const ids = user.contracts || [];
  if (!ids.length) return [];
  const list = await deps.AlarmContract().find({ _id: { $in: ids } }).sort({ createdAt: -1 }).lean();
  return (list || []).filter(isVisibleContract);
}

// The portal accounts linked to a contract (disabled ones left out).
async function portalUsersOfContract(c) {
  const list = await deps.PortalUser().find({ contracts: c._id, disabled: { $ne: true } }).lean();
  return Array.isArray(list) ? list : [];
}

const invalidCredentials = (res) =>
  res.status(401).json({ error: 'invalid_credentials', message: 'The email or password is incorrect.' });

async function adminAlert(c, { alertKind, title, lines = [] }) {
  try {
    await deps.emails().sendAdminAlert({ contract: c, alertKind, title, lines, minimal: true });
  } catch (err) {
    console.warn('[portal] admin alert not sent', alertKind, err.message);
  }
}

/**
 * security_notice to the account owner only (password, sign out of all
 * devices, profile): the email says "your homeowner account", which is
 * theirs alone. Never throws.
 */
async function securityNoticeToUser(user, what, contract) {
  try {
    await deps.emails().sendContractEmail({
      contract: contract || null,
      kind: 'security_notice',
      to: user.email,
      data: { what, at: deps.now(), recipientName: S(user.name) },
      actor: 'homeowner',
      actorName: user.email,
    });
  } catch (err) {
    console.warn('[portal] security notice not sent', what, err.message);
  }
}

function sendPdf(res, pdf, filename, disposition = 'attachment') {
  const name = filename.replace(/[^A-Za-z0-9._-]/g, '_');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Length', pdf.length);
  res.setHeader('Content-Disposition', `${disposition}; filename="${name}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.end(pdf);
}

// Bounded "key → time" maps for the in-memory windows and throttles below.
function remember(map, key, value, max = 5000) {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value);
}

// The session a window belongs to: the token id (a new sign-in, or the
// cookie re-issued by a password change, starts without one).
function sessionKey(req) {
  const cl = req.portalClaims || {};
  return cl.jti ? `j:${cl.jti}` : `u:${S(cl.sub)}:${S(cl.iat)}`;
}

// The 10-minute "show and edit" window a password opens on masked contacts
// and notes (§4.3), per session and contract. In memory: a restart (or a
// second server process) just asks for the password again.
const REVEAL_WINDOW_MS = 10 * 60 * 1000;
const revealWindows = new Map();
function revealedUntil(req, c) {
  const key = `${sessionKey(req)}:${idStr(c)}`;
  const at = revealWindows.get(key);
  if (!at || at <= deps.now().getTime()) {
    revealWindows.delete(key);
    return null;
  }
  return new Date(at);
}
function openRevealWindow(req, c) {
  const until = deps.now().getTime() + REVEAL_WINDOW_MS;
  remember(revealWindows, `${sessionKey(req)}:${idStr(c)}`, until);
  return new Date(until);
}

// Reading the setup page with full contacts is logged (contacts_viewed: who,
// IP, browser) at most every 15 minutes per session and contract, so the
// staff history is not one line per page view.
const READ_AUDIT_MS = 15 * 60 * 1000;
const readAuditAt = new Map();
async function auditSetupRead(req, c, contacts) {
  const key = `${sessionKey(req)}:${idStr(c)}`;
  const now = deps.now().getTime();
  const last = readAuditAt.get(key);
  if (last && now - last < READ_AUDIT_MS) return;
  remember(readAuditAt, key, now);
  await deps.logContractEvent({
    contract: c,
    type: 'contacts_viewed',
    actor: 'homeowner',
    actorName: req.portalUser.email,
    message: `Emergency contacts viewed in the portal (${contacts})`,
    meta: { via: 'portal', contacts, ...clientMeta(req) },
  });
}

// "3 reveals in 24 h → admin alert" (§4.3): codes shown (reveal or code
// sheet) and contacts revealed with the password, by the homeowner(s) of
// this contract. Alerts on the 3rd, 6th, … so a burst is one email each time.
const REVEAL_ALERT_EVERY = 3;
async function revealAlertCheck(c) {
  try {
    const since = new Date(deps.now().getTime() - 24 * 60 * 60 * 1000);
    const n = await deps.ContractEvent().countDocuments({
      contract: c._id,
      actor: 'homeowner',
      createdAt: { $gte: since },
      $or: [{ type: 'codes_viewed' }, { type: 'contacts_viewed', 'meta.reveal': true }],
    });
    if (n >= REVEAL_ALERT_EVERY && n % REVEAL_ALERT_EVERY === 0) {
      await adminAlert(c, {
        alertKind: 'setup_reveals',
        title: `${S(c.number)}: codes or contacts were revealed ${n} times in the portal in 24 hours`,
        lines: ['Check the contract history; call the client if this was not them.'],
      });
    }
  } catch (err) {
    console.warn('[portal] reveal count failed', idStr(c), err.message);
  }
}

// ---------------------------------------------------------------------------
// Public routes
// ---------------------------------------------------------------------------

// Branding for the login page and the portal header (no session needed).
router.get('/brand', route(async (req, res) => {
  const setting = await loadSetting();
  res.set('Cache-Control', 'public, max-age=300');
  return res.json(publicBrand(setting));
}));

router.post('/auth/login', ...loginLimits, route(async (req, res) => {
  const email = normEmail(req.body && req.body.email);
  const password = req.body && typeof req.body.password === 'string' ? req.body.password : '';
  if (!email || !password) return res.status(400).json({ error: 'validation_failed', message: 'Enter your email and password.' });
  const user = looksLikeEmail(email) ? await deps.PortalUser().findOne({ email }) : null;
  if (!user || user.disabled || !user.passwordHash) {
    await portalTokens.verifyPassword({ passwordHash: await dummyHash() }, password);
    return invalidCredentials(res);
  }
  // A locked account answers exactly like a wrong password (same body, same
  // bcrypt delay): a distinct 423 would confirm the email has an account.
  // The lock still holds — even the right password is refused until it ends,
  // and "Forgot password" stays open as the way back in.
  if (user.lockedUntil && new Date(user.lockedUntil).getTime() > Date.now()) {
    await portalTokens.verifyPassword({ passwordHash: await dummyHash() }, password);
    return invalidCredentials(res);
  }
  const ok = await portalTokens.verifyPassword(user, password);
  if (!ok) {
    // Atomic $inc so parallel guesses all count; lock on reaching the limit.
    const after = await deps.PortalUser().findOneAndUpdate({ _id: user._id }, { $inc: { failedLogins: 1 } }, { new: true });
    if (after && after.failedLogins >= MAX_FAILED_LOGINS) {
      await deps.PortalUser().updateOne({ _id: user._id }, { $set: { lockedUntil: new Date(Date.now() + LOCKOUT_MS), failedLogins: 0 } });
    }
    return invalidCredentials(res);
  }
  await recordLogin(user);
  startPortalSession(res, user);
  const contracts = await contractsFor(user);
  return res.json({ ok: true, email: user.email, name: user.name, next: safeNext(req.body && req.body.next) || nextPathFor(contracts) });
}));

// The set-password page posts the token from the URL fragment here (never a
// query string, so it stays out of access logs).
router.post('/auth/token-info', ...tokenLimits, route(async (req, res) => {
  const r = await portalTokens.peekToken(req.body && req.body.token);
  if (!r.valid) return res.json({ valid: false });
  return res.json({ valid: true, purpose: r.purpose, emailMasked: r.emailMasked });
}));

// The magic "set up your payment" link (paylink.js): the pay page posts the
// token from its URL fragment here, gets a PAY-scoped portal session back
// (checkout + its status only, see the header) and carries on to checkout.
// Expired / tampered / revoked links are a 401 with a homeowner-readable
// message; a link whose agreement no longer awaits payment is a 409
// link_not_needed (§5.4). Either way the page offers the login form.
router.post('/auth/paylink', ...tokenLimits, async (req, res) => {
  const token = req.body && req.body.token;
  if (typeof token !== 'string' || !token.trim()) {
    return res.status(400).json({ error: 'validation_failed', message: 'This payment link is incomplete. Please open it from your email again.', field: 'token' });
  }
  try {
    const { user, contractId } = await paylink.verifyPayLink(token.trim());
    const firsts = await recordLogin(user, { via: 'paylink' });
    if (!firsts.includes(contractId)) {
      await deps.logContractEvent({
        contract: contractId,
        type: 'portal_login',
        actor: 'homeowner',
        actorName: user.email,
        message: `${user.email} opened the payment link`,
        meta: { via: 'paylink' },
        mirror: false,
      });
    }
    startPortalSession(res, user, { scope: 'pay' });
    return res.json({ ok: true, email: user.email, name: user.name || '', scope: 'pay', next: `/portal/pay?contract=${encodeURIComponent(contractId)}` });
  } catch (err) {
    if (err && err.code === 'invalid_token') {
      return res.status(401).json({
        error: 'invalid_token',
        message: err.message || 'This payment link is invalid or has expired.',
        hint: 'Log in with your email and password to continue, or use "Forgot password" to get a new link.',
        next: '/portal/login',
      });
    }
    if (err && err.code === 'link_not_needed') {
      return res.status(409).json({ error: 'link_not_needed', message: err.message, next: '/portal/login' });
    }
    return sendError(res, err);
  }
});

// Set-password (invite) and reset share everything but the default purpose;
// either accepts either kind of link, so an old invite still works from the
// reset page and vice versa. `next` (from the link's ?next=) continues to
// that portal page, e.g. the setup page of a setup reminder.
function passwordRoute(purposes) {
  return route(async (req, res) => {
    const user = await portalTokens.consumeToken(req.body && req.body.token, purposes, req.body && req.body.password);
    await recordLogin(user);
    startPortalSession(res, user);
    const contracts = await contractsFor(user);
    for (const c of contracts) {
      await deps.logContractEvent({
        contract: c,
        type: 'password_set',
        actor: 'homeowner',
        actorName: user.email,
        message: `${user.email} set a portal password`,
      });
    }
    return res.json({ ok: true, email: user.email, name: user.name, next: safeNext(req.body && req.body.next) || nextPathFor(contracts) });
  });
}

router.post('/auth/set-password', ...tokenLimits, passwordRoute(['invite', 'reset']));
router.post('/auth/reset', ...tokenLimits, passwordRoute(['reset', 'invite']));

// Always 200 with the same body, and the work happens after the response, so
// neither the answer nor its timing says whether the email has an account.
router.post('/auth/forgot', ...forgotLimits, route(async (req, res) => {
  const email = normEmail(req.body && req.body.email);
  const company = publicBrand(await loadSetting()).companyName;
  // No article before the name: "a Apex …" reads wrong for half the alphabet.
  res.json({ ok: true, message: `If ${company} has an account for that email, a reset link is on its way.` });
  if (!looksLikeEmail(email)) return;
  setImmediate(() => {
    sendResetEmail(email).catch((err) => console.warn('[portal] reset email failed', err.message));
  });
}));

async function sendResetEmail(email) {
  const user = await deps.PortalUser().findOne({ email });
  if (!user || user.disabled) return;
  // There is one token slot per user. Anyone who knows a purchaser's email can
  // post here, so a reset must not quietly swap a live 7-day welcome link for
  // a 1-hour one. Someone who never set a password gets a fresh INVITE link
  // instead (same 7 days, same page as the welcome email). The welcome
  // email's own link is replaced either way, but the newest email always works.
  const pendingInvite = !user.passwordHash
    && user.tokenPurpose === 'invite'
    && user.tokenExpiresAt
    && new Date(user.tokenExpiresAt).getTime() > Date.now();
  const purpose = pendingInvite ? 'invite' : 'reset';
  const raw = await portalTokens.issueToken(user, purpose);
  // Logged against their newest contract (MessageLog / history); a user with
  // none still gets the email.
  const contract = user.contracts && user.contracts.length
    ? await deps.AlarmContract().findOne({ _id: { $in: user.contracts } }).sort({ createdAt: -1 }).lean()
    : null;
  const emails = deps.emails();
  await emails.sendContractEmail({
    contract,
    kind: 'password_reset',
    to: user.email,
    data: { actionUrl: emails.setPasswordUrl(raw, purpose), recipientName: user.name || '', purpose },
    actor: 'homeowner',
    actorName: user.email,
  });
}

// Logout revokes this session's token (PortalRevokedToken, until it would
// have expired) and clears the cookie. Works without a valid session, so the
// page can always sign out.
router.post('/auth/logout', async (req, res) => {
  const token = portalAuth.readPortalToken(req);
  if (token) {
    let claims = null;
    try {
      claims = portalAuth.verifyPortalToken(token);
    } catch {
      claims = null;
    }
    if (claims) {
      try {
        await portalAuth.revokePortalToken(claims);
      } catch (err) {
        console.warn('[portal] logout: token not revoked', err.message);
      }
    }
  }
  clearPortalCookie(res);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Protected routes
// ---------------------------------------------------------------------------

router.use(requirePortalAuth);

// Portal responses are personal; never let a shared cache keep them.
router.use((req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

// "Sign out of all devices": every session (and every pay link) of this
// account ends — PortalUser.tokenVersion is in each of them.
router.post('/auth/logout-all', requireFullPortalScope, route(async (req, res) => {
  const user = req.portalUser;
  await deps.PortalUser().updateOne({ _id: user._id }, { $inc: { tokenVersion: 1 } });
  clearPortalCookie(res);
  const contracts = await contractsFor(user).catch(() => []);
  await securityNoticeToUser(user, 'sign_out_all', contracts[0]);
  res.json({ ok: true });
}));

router.get('/me', route(async (req, res) => {
  const user = req.portalUser;
  const scope = req.portalScope || 'full';
  const [setting, contracts] = await Promise.all([loadSetting(), contractsFor(user)]);
  const owner = (setting && setting.owner) || {};
  const brand = publicBrand(setting);
  return res.json({
    email: user.email,
    name: user.name,
    phone: scope === 'pay' ? '' : S(user.phone),
    // 'pay' = this session came from the emailed pay link: the UI shows a
    // "create a password to unlock documents and card settings" note and
    // expects 403 password_required from those routes.
    scope,
    hasPassword: Boolean(user.passwordHash),
    timezone: resolveScheduleTimezone(setting),
    // Support contact = the monitoring brand, falling back to the owner.
    support: { name: brand.companyName, email: brand.email || owner.email || '', phone: brand.phone || owner.phone || '' },
    brand,
    contracts: contracts.map((c) => contractSummary(c, { scope })),
  });
}));

// Profile (§5.2): the display name (the agreement keeps the signed name) and
// the phone, which is also copied to purchasers[i].phone on the user's
// current, running contracts (matched by email) for the monitoring centre.
router.patch('/me', requireFullPortalScope, route(async (req, res) => {
  const user = req.portalUser;
  const body = req.body || {};
  if (body.name === undefined && body.phone === undefined) {
    throw contractError('validation_failed', 'Send a name or a phone number', { field: 'name' });
  }
  const set = {};
  const changed = [];
  if (body.name !== undefined) {
    const name = typeof body.name === 'string' ? body.name.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim() : '';
    if (!name) throw contractError('validation_failed', 'Enter your name', { field: 'name' });
    if (name.length > setupRules.LIMITS.nameMax) throw contractError('validation_failed', setupRules.MESSAGES.nameLong, { field: 'name' });
    if (name !== S(user.name)) {
      set.name = name;
      changed.push('name');
    }
  }
  let phone = S(user.phone);
  if (body.phone !== undefined) {
    if (typeof body.phone !== 'string') throw contractError('validation_failed', setupRules.MESSAGES.phone, { field: 'phone' });
    // The contacts' phone rule (10–15 digits, +1 ok).
    const r = setupRules.validateContacts([{ name: 'me', phone: body.phone }]);
    const problem = r.errors['contacts.0.phone'];
    if (problem) throw contractError('validation_failed', problem, { field: 'phone' });
    if (r.value[0].phone !== S(user.phone)) {
      phone = r.value[0].phone;
      set.phone = phone;
      changed.push('phone');
    }
  }
  if (!changed.length) return res.json({ ok: true, changed, email: user.email, name: user.name, phone: S(user.phone) });

  await deps.PortalUser().updateOne({ _id: user._id }, { $set: set });
  const contracts = await contractsFor(user);
  const current = contracts.filter((c) => SIGNED_LIVE.includes(c.status) && c.isCurrent !== false);
  let updated = [];
  if (set.phone !== undefined) {
    updated = current.filter((c) => (c.purchasers || []).some((p) => p && normEmail(p.email) === user.email));
    if (updated.length) {
      await deps.AlarmContract().updateMany(
        { _id: { $in: updated.map((c) => c._id) }, 'purchasers.email': user.email },
        { $set: { 'purchasers.$[p].phone': phone, 'alarm.setup.pendingSync': true } },
        { arrayFilters: [{ 'p.email': user.email }] }
      );
    }
  }
  for (const c of current) {
    await deps.logContractEvent({
      contract: c,
      type: 'profile_updated',
      actor: 'homeowner',
      actorName: user.email,
      message: `Profile updated in the portal (${changed.join(' and ')})`,
      meta: { fields: changed, purchaserPhoneUpdated: updated.some((u) => idStr(u) === idStr(c)) },
    });
  }
  for (const c of updated) {
    await adminAlert(c, {
      alertKind: 'profile_updated',
      title: `${S(c.number)}: the client changed their phone number in the portal — update the monitoring centre`,
    });
  }
  await securityNoticeToUser({ ...plainOf(user), name: set.name || user.name }, 'profile', contracts[0]);
  return res.json({ ok: true, changed, email: user.email, name: set.name || user.name, phone });
}));

// Change password (§5.2): the current one first, then every session of the
// account ends (tokenVersion + 1) and this browser gets a fresh cookie.
router.post('/me/password', requireFullPortalScope, ...passwordLimits, route(async (req, res) => {
  const user = req.portalUser;
  const body = req.body || {};
  await checkPassword(req, res, body.currentPassword, { field: 'currentPassword' });
  let pw;
  try {
    // Same rules as the set-password link, the email check included.
    pw = portalTokens.assertPasswordOk(body.newPassword, { email: user.email });
  } catch (err) {
    err.field = 'newPassword';
    throw err;
  }
  if (pw === body.currentPassword) {
    throw contractError('validation_failed', 'Choose a new password that is different from the current one', { field: 'newPassword' });
  }
  const passwordHash = await portalTokens.hashPassword(pw);
  const version = Number(user.tokenVersion) || 0;
  const updatedUser = await deps.PortalUser().findOneAndUpdate(
    // Compare-and-set on the version this session carries: a sign-out of all
    // devices in between makes this session stale, not the new password.
    { _id: user._id, tokenVersion: version ? version : { $in: [0, null] } },
    {
      $set: {
        passwordHash,
        passwordSetAt: deps.now(),
        failedLogins: 0,
        lockedUntil: null,
        // A pending set-password / reset link must not undo this change.
        tokenHash: null,
        tokenPurpose: null,
        tokenExpiresAt: null,
      },
      $inc: { tokenVersion: 1 },
    },
    { new: true }
  );
  if (!updatedUser) throw contractError('invalid_state', 'Your account changed meanwhile. Sign in again and retry.');
  startPortalSession(res, updatedUser);
  const contracts = await contractsFor(user).catch(() => []);
  for (const c of contracts.filter((x) => x.isCurrent !== false)) {
    await deps.logContractEvent({
      contract: c,
      type: 'password_changed',
      actor: 'homeowner',
      actorName: user.email,
      message: 'Portal password changed; other sessions signed out',
    });
  }
  await securityNoticeToUser(user, 'password', contracts[0]);
  res.json({ ok: true });
}));

router.get('/contracts/:id', route(async (req, res) => {
  const c = await loadOwnedContract(req);
  const setting = await loadSetting();
  if (req.portalScope === 'pay') return res.json(payView(c, setting));
  if (c.status === 'sent') return res.json(signingView(c, req.portalUser, setting));
  const [payments, documents] = await Promise.all([
    deps.ContractPayment().find({ contract: c._id }).sort({ periodStart: -1, invoiceCreatedAt: -1 }).limit(120).lean(),
    deps.ContractDocument().find({ contract: c._id, kind: { $in: portalDocumentKinds(setting) } })
      .select('-data')
      .sort({ createdAt: -1 })
      .lean(),
  ]);
  // Newest of each kind only (an older envelope's copy stays admin-side).
  const seen = new Set();
  const latestDocs = documents.filter((d) => (seen.has(d.kind) ? false : seen.add(d.kind)));
  const ownedIds = new Set((req.portalUser.contracts || []).map(idStr));
  const cardShared = await cardSharedWithOtherHousehold(c);
  return res.json(publicContract(c, { payments, documents: latestDocs, setting, ownedIds, now: deps.now(), cardShared }));
}));

// Stripe's billing portal shows the customer's saved card and every invoice
// on it, so billing.createBillingPortalSession refuses a customer another
// household owns or is billed on (§3.6). The page hides "Update card" then
// and says how to reach us. A failed lookup hides it too.
async function cardSharedWithOtherHousehold(c) {
  const b = c.billing || {};
  if (!b.customerId || !env.stripe.configured) return false;
  try {
    const share = await deps.billing().customerShare(c);
    return Boolean(share && (share.inherited || share.otherBilling));
  } catch (err) {
    console.warn('[portal] card check failed; Update card hidden', err.message);
    return true;
  }
}

router.post('/contracts/:id/checkout', route(async (req, res) => {
  const c = await loadOwnedContract(req, { lean: false });
  const r = await deps.billing().createCheckoutForContract(c, req.portalUser);
  return res.json({ url: r.url, reused: Boolean(r.reused) });
}));

// Card changes and invoice history: a password session only (a pay link was
// never a mandate to change the card on file).
router.post('/contracts/:id/billing-portal', requireFullPortalScope, route(async (req, res) => {
  const c = await loadOwnedContract(req, { lean: false });
  const r = await deps.billing().createBillingPortalSession(c, { returnUrl: `${env.appUrl}/portal` });
  return res.json({ url: r.url });
}));

// Display only: the pay page polls this after Stripe redirects back. The
// webhook is what activates the contract; if it is slow, one throttled
// reconcile per contract nudges things along — but only for a session that
// really belongs to this contract (client_reference_id).
const RECONCILE_THROTTLE_MS = 15 * 1000;
const lastReconcile = new Map();

router.get('/contracts/:id/checkout-status', route(async (req, res) => {
  let c = await loadOwnedContract(req);
  const sessionId = String(req.query.session_id || '');
  const settled = ['active', 'past_due', 'unpaid', 'canceled'].includes(c.status);
  if (!settled && /^cs_[A-Za-z0-9_]+$/.test(sessionId) && env.stripe.configured) {
    const key = idStr(c);
    const last = lastReconcile.get(key) || 0;
    if (Date.now() - last > RECONCILE_THROTTLE_MS) {
      remember(lastReconcile, key, Date.now(), 1000);
      try {
        const s = deps.stripeClient().requireStripe();
        const session = await s.checkout.sessions.retrieve(sessionId);
        if (session && session.client_reference_id === key && session.status === 'complete') {
          await deps.billing().reconcileContract(key, { actor: 'homeowner' });
          c = await deps.AlarmContract().findById(key).lean();
        }
      } catch (err) {
        // Display only: a Stripe hiccup just means "still confirming".
        console.warn('[portal] checkout-status reconcile skipped', err.message);
      }
    }
  }
  const b = c.billing || {};
  return res.json({
    status: c.status,
    billingStatus: b.status || 'none',
    active: c.status === 'active',
    nextChargeAt: b.currentPeriodEnd || null,
    card: b.pmLast4 ? { brand: b.pmBrand || '', last4: b.pmLast4 } : null,
  });
}));

// Proof of monitoring letter (§8.5): generated on demand for an active
// agreement whose monitoring has started; never stored.
router.get('/contracts/:id/documents/proof_of_monitoring', requireFullPortalScope, route(async (req, res) => {
  const c = await loadOwnedContract(req);
  if (!proofAvailable(c)) throw contractError('invalid_state', 'Your proof of monitoring letter is available once monitoring is live');
  const pdf = await deps.contractDocuments().renderProofOfMonitoring(c, { actor: 'homeowner', actorName: req.portalUser.email, meta: clientMeta(req) });
  return sendPdf(res, pdf, `${S(c.number) || 'agreement'}-proof-of-monitoring.pdf`);
}));

const CODE_SHEET_UNAVAILABLE = Object.freeze({
  no_codes: 'Choose your codes first',
  no_account_number: 'Your code sheet is available once your monitoring account is ready',
  not_running: 'The code sheet is only available while the agreement is running',
  not_submitted: 'Submit your contacts and codes first',
  staff_only: 'Ask us for your code sheet',
});

// The code sheet on demand (§4.6): the password every time, generated and
// sent, never stored. `verbal: false` (or ?verbal=0) leaves out the spoken
// words, so the sheet can be kept by the panel. The render audits the reveal
// (codes_viewed, with IP and browser); this logs the generation the same way.
router.post('/contracts/:id/documents/code_sheet', requireFullPortalScope, ...passwordLimits, route(async (req, res) => {
  const user = req.portalUser;
  const body = req.body || {};
  const c = await loadOwnedContract(req);
  const offerState = setup.codeSheetOffer(c, await loadSetting());
  if (!offerState.available) throw contractError('invalid_state', CODE_SHEET_UNAVAILABLE[offerState.reason] || 'The code sheet is not available');
  await checkPassword(req, res, body.password);
  const flag = body.verbal !== undefined ? body.verbal : req.query.verbal;
  const verbal = !(flag === false || ['0', 'false', 'no'].includes(S(flag).toLowerCase()));
  const pdf = await deps.contractDocuments().renderCodeSheet(c, { actor: 'homeowner', actorName: user.email, verbal, log: false, meta: clientMeta(req) });
  await deps.logContractEvent({
    contract: c,
    type: 'document_generated',
    actor: 'homeowner',
    actorName: user.email,
    message: `Code sheet generated in the portal (not stored${verbal ? '' : ', without the spoken words'})`,
    meta: { kind: 'code_sheet', stored: false, via: 'portal', ...(verbal ? {} : { verbal: false }), ...clientMeta(req) },
  });
  await revealAlertCheck(c);
  return sendPdf(res, pdf, `${S(c.number) || 'agreement'}-code-sheet.pdf`);
}));

router.get('/contracts/:id/documents/:kind', requireFullPortalScope, route(async (req, res) => {
  const kind = String(req.params.kind || '');
  // Unknown kinds are refused before any query.
  if (!Object.prototype.hasOwnProperty.call(PORTAL_DOCUMENT_KINDS, kind)) throw contractError('not_found', 'Not found');
  const c = await loadOwnedContract(req);
  const ref = documentRef(c, kind);
  const CD = deps.ContractDocument();
  const doc = ref
    ? await CD.findOne({ _id: ref, contract: c._id, kind }).lean()
    : await CD.findOne({ contract: c._id, kind }).sort({ createdAt: -1 }).lean();
  if (!doc || !doc.data) throw contractError('not_found', 'This document is not available yet');
  const buf = deps.contractDocuments().openDocumentData(doc);
  return sendPdf(res, buf, `${c.number}-${PORTAL_DOCUMENT_KINDS[kind].suffix}.pdf`);
}));

// The homeowner's own switch for the upcoming-payment / card-expiry emails.
// Receipts and failed-payment notices are not affected. Password session only.
router.patch('/contracts/:id/reminders', requireFullPortalScope, route(async (req, res) => {
  const enabled = req.body && req.body.enabled;
  if (typeof enabled !== 'boolean') throw contractError('validation_failed', 'enabled must be true or false', { field: 'enabled' });
  const c = await loadOwnedContract(req);
  const was = !c.reminders || c.reminders.enabled !== false;
  if (was !== enabled) {
    await deps.AlarmContract().updateOne({ _id: c._id }, { $set: { 'reminders.enabled': enabled } });
    await deps.logContractEvent({
      contract: c,
      type: 'updated',
      actor: 'homeowner',
      actorName: req.portalUser.email,
      message: `Payment reminders turned ${enabled ? 'on' : 'off'} by the homeowner`,
      meta: { field: 'reminders.enabled', value: enabled },
    });
  }
  return res.json({ ok: true, enabled });
}));

// Recent activity (§5.2): the last 20 events a homeowner may see, as text the
// server writes (activityItem).
router.get('/contracts/:id/activity', requireFullPortalScope, route(async (req, res) => {
  const c = await loadOwnedContract(req);
  const rows = await deps.ContractEvent()
    .find({ contract: c._id, type: { $in: PORTAL_ACTIVITY_TYPES } })
    .sort({ createdAt: -1 })
    .limit(20)
    .select('type createdAt meta')
    .lean();
  const custom = clientTypeOf(c) === 'custom';
  res.json({ events: (rows || []).map((ev) => activityItem(ev, { custom })).filter(Boolean) });
}));

// "Send us a message" (§5.2): written to the history directly — a message
// that could not be saved is a 500, never a silent loss — then counted on
// the contract, announced to staff (type only, never the text) and
// confirmed to the sender. 5 per contract per day.
const REQUESTS_PER_DAY = 5;
const REQUEST_MAX = 2000;
router.post('/contracts/:id/requests', requireFullPortalScope, ...requestLimits, route(async (req, res) => {
  const user = req.portalUser;
  const body = req.body || {};
  const type = S(body.type);
  if (!Object.prototype.hasOwnProperty.call(setup.REQUEST_TYPES, type)) {
    throw contractError('validation_failed', 'Choose what your message is about', { field: 'type' });
  }
  const text = typeof body.message === 'string' ? body.message.replace(/\r\n?/g, '\n').trim() : '';
  if (!text) throw contractError('validation_failed', 'Write your message', { field: 'message' });
  if (text.length > REQUEST_MAX) throw contractError('validation_failed', `Messages can be at most ${REQUEST_MAX} characters`, { field: 'message' });
  const c = await loadOwnedContract(req);
  const now = deps.now();
  const CE = deps.ContractEvent();
  const today = await CE.countDocuments({
    contract: c._id,
    type: 'portal_request',
    actor: 'homeowner',
    createdAt: { $gte: new Date(now.getTime() - 24 * 60 * 60 * 1000) },
  });
  if (today >= REQUESTS_PER_DAY) {
    throw contractError('rate_limited', 'You have sent the most messages we accept in a day. Please call us if it is urgent.');
  }
  const label = setup.REQUEST_TYPES[type];
  let ev;
  try {
    ev = await CE.create({
      contract: c._id,
      lot: c.lot || undefined,
      project: c.project || undefined,
      type: 'portal_request',
      actor: 'homeowner',
      actorName: user.email,
      message: text,
      meta: { requestType: type, requestLabel: label, handledAt: null, handledBy: '', via: 'portal', ...clientMeta(req) },
    });
  } catch (err) {
    console.error('[portal] request not saved', idStr(c), err.message);
    throw contractError('request_failed', 'Your message could not be saved. Please try again, or call us.');
  }
  await deps.AlarmContract()
    .updateOne({ _id: c._id }, { $inc: { 'portal.openRequests': 1 }, $set: { 'portal.lastRequestAt': now } })
    .catch((err) => console.warn('[portal] open request count not updated', idStr(c), err.message));
  await adminAlert(c, {
    alertKind: 'portal_request',
    title: `${S(c.number)}: a message from the client in the portal (${label})`,
    lines: ['Open the contract to read the message.'],
  });
  try {
    await deps.emails().sendContractEmail({
      contract: c,
      kind: 'request_received',
      to: user.email,
      data: { requestType: type, requestLabel: label, requestedAt: now },
      actor: 'homeowner',
      actorName: user.email,
    });
  } catch (err) {
    console.warn('[portal] request confirmation not sent', idStr(c), err.message);
  }
  res.status(201).json({ ok: true, request: { id: idStr(ev), type, label, at: (ev && ev.createdAt) || now } });
}));

/**
 * The staff alert for a portal cancellation (pure): where to finish it, and
 * what the terms recorded mean for the refund. With 'review', why staff must
 * decide: a window the app does not enforce (a legacy agreement), or a late
 * start nobody can confirm (no monitoring start date recorded).
 * @param {{refundRule?: string, openCents?: number, statutory?: {open?: boolean}}} r scheduleCustomerCancel's answer
 * @returns {string[]}
 */
function cancelAlertLines(r = {}) {
  const lines = ["Finish it in the Cancel dialog (pre-filled with the client's request)."];
  if (r.refundRule === 'statutory') lines.push('A statutory cancellation window was open when the client gave notice: the law requires a refund of every payment.');
  if (r.refundRule === 'review') {
    lines.push(
      r.statutory && r.statutory.open === false
        ? 'No monitoring start date is recorded: if monitoring did not start within 30 days of signing, the client may cancel with a full refund (CPA s. 23). Record the start date, or refund every payment.'
        : 'A statutory window may apply that the app does not enforce for this agreement: check the dates before choosing the refund.'
    );
  }
  if (Number(r.openCents) > 0) lines.push(`An overdue payment of $${(Number(r.openCents) / 100).toFixed(2)} for service before the notice stays due; it was not voided.`);
  return lines;
}

// "Cancel my service" (§3.5): the password, then billing schedules Stripe at
// once (end of the paid period, or today) with the terms the page showed
// (billing.customerCancelTerms: a statutory refund, an overdue payment that
// stays due, nothing paid); every portal user of the contract gets
// cancel_requested worded from the same terms, and staff get one alert.
// Asking again while a request is open (a double submit, two tabs, two
// household members) returns that request and sends nothing again (R1-09).
router.post('/contracts/:id/cancel', requireFullPortalScope, ...passwordLimits, route(async (req, res) => {
  const user = req.portalUser;
  const body = req.body || {};
  const effective = S(body.effective);
  if (!['today', 'period_end'].includes(effective)) {
    throw contractError('validation_failed', 'Choose when the service should end', { field: 'effective' });
  }
  const c = await loadOwnedContract(req);
  await checkPassword(req, res, body.password);
  const now = deps.now();
  const r = await deps.billing().scheduleCustomerCancel(c._id, { effective, requestedAt: now, by: user.email });
  const fresh = r.contract || c;
  const eff = r.effective || effective;
  const requestedAt = (fresh.cancelRequest && fresh.cancelRequest.requestedAt) || now;
  if (!r.alreadyRequested) {
    const users = await portalUsersOfContract(c).catch(() => []);
    const to = [user.email, ...users.map((u) => normEmail(u.email))].filter((e, i, all) => e && all.indexOf(e) === i);
    try {
      await deps.emails().sendContractEmail({
        contract: fresh,
        kind: 'cancel_requested',
        to: to.join(','),
        data: {
          requestedAt: now,
          effectiveAt: r.effectiveAt,
          effective: eff,
          refundRule: r.refundRule,
          refundCents: Number(r.refundCents) || 0,
          openCents: Number(r.openCents) || 0,
          ...(r.monitored != null ? { monitored: Boolean(r.monitored) } : {}),
        },
        actor: 'homeowner',
        actorName: user.email,
      });
    } catch (err) {
      console.warn('[portal] cancel_requested not sent', idStr(c), err.message);
    }
    const when = eff === 'today'
      ? 'effective today'
      : `effective at the end of the paid period${r.effectiveAt ? ` (${new Date(r.effectiveAt).toISOString().slice(0, 10)})` : ''}`;
    await adminAlert(fresh, {
      alertKind: 'cancel_requested',
      title: `${S(c.number)}: the client cancelled from the portal, ${when}`,
      lines: cancelAlertLines(r),
    });
  }
  const words = cancelWords();
  res.json({
    ok: true,
    alreadyRequested: Boolean(r.alreadyRequested),
    cancelRequest: { requestedAt, effectiveAt: r.effectiveAt || null, effective: eff },
    refundRule: r.refundRule,
    refundCents: Number(r.refundCents) || 0,
    refundText: words.refundRuleText(r.refundRule, r.policy || '', { cents: r.refundCents }),
    openCents: Number(r.openCents) || 0,
    chargeText: words.chargeTextFor({ openCents: r.openCents, paid: r.refundRule !== 'nothing_paid' }),
    monitored: r.monitored == null ? Boolean(c.monitoringStartedAt) : Boolean(r.monitored),
    status: fresh.status || c.status,
  });
}));

// A fresh personal signing link for a new agreement delivered by the app
// (§7.2), for a signer whose email went missing. DocuSign delivery: DocuSign
// emails the link itself.
router.post('/contracts/:id/sign-link', requireFullPortalScope, ...signLinkLimits, route(async (req, res) => {
  const user = req.portalUser;
  const c = await loadOwnedContract(req);
  if (c.status !== 'sent' || c.isCurrent === false) throw contractError('invalid_state', 'This agreement is not waiting for a signature');
  if (!c.envelope || c.envelope.delivery !== 'app') {
    return res.json({ delivery: 'docusign', signed: false, url: null, message: 'DocuSign emailed your signing link. Check your inbox and spam folder.' });
  }
  const me = signerOf(c, user.email);
  if (!me || !me.recipientId) throw contractError('invalid_state', 'You are not a signer of this agreement');
  if (hasSigned(me)) return res.json({ delivery: 'app', signed: true, url: null });
  if (!c.envelope.id) throw contractError('invalid_state', 'This agreement is not ready to sign yet');
  const { token, expiresAt } = deps.signers().issueSignToken({
    contractId: idStr(c),
    recipientId: me.recipientId,
    envelopeId: c.envelope.id,
    version: Number(me.signLinkVersion) || 0,
  });
  res.json({ delivery: 'app', signed: false, url: deps.emails().signUrl(token), expiresAt });
}));

// ---------------------------------------------------------------------------
// Monitoring setup (§4.3; the rules live in routes/contractSetup.js)
// ---------------------------------------------------------------------------

const homeownerMeta = (req) => ({ via: 'portal', ...clientMeta(req) });

async function setupResponse(req, id, setting, extra = {}) {
  const fresh = await deps.AlarmContract().findById(id).lean();
  const view = await setup.setupView(fresh, { setting, audience: 'homeowner', revealedUntil: revealedUntil(req, fresh) });
  return { ok: true, ...extra, ...view };
}

// Masked after submission: changing contacts or notes then needs the
// password window (reveal), so a borrowed unlocked phone cannot rewrite who
// the monitoring centre calls.
function assertEditWindow(req, c, setting) {
  // A closed setup answers the save's own invalid_state, not "enter your password".
  if (!setup.isSetupOpen(c)) return;
  const status = setup.effectiveSetupStatus(c, setting);
  if (setup.isMaskedStatus(status) && !revealedUntil(req, c)) {
    throw contractError('reauth_required', 'Enter your password to change your contacts', { field: 'password' });
  }
}

router.get('/contracts/:id/setup', requireFullPortalScope, route(async (req, res) => {
  const c = await loadOwnedContract(req);
  const setting = await loadSetting();
  const view = await setup.setupView(c, { setting, audience: 'homeowner', revealedUntil: revealedUntil(req, c) });
  if (!view.masked && view.contactsCount) await auditSetupRead(req, c, view.contactsCount);
  res.json(view);
}));

// The password opens the 10-minute window: full contacts and notes, editable.
router.post('/contracts/:id/setup/contacts/reveal', requireFullPortalScope, ...passwordLimits, route(async (req, res) => {
  const c = await loadOwnedContract(req);
  await checkPassword(req, res, (req.body || {}).password);
  const until = openRevealWindow(req, c);
  const purged = Boolean(c.alarm && c.alarm.setup && c.alarm.setup.purgedAt);
  const contacts = purged ? [] : setup.contactsFor(c);
  await deps.logContractEvent({
    contract: c,
    type: 'contacts_viewed',
    actor: 'homeowner',
    actorName: req.portalUser.email,
    message: `Emergency contacts revealed in the portal with the password (${contacts.length})`,
    meta: { via: 'portal_reveal', reveal: true, contacts: contacts.length, ...clientMeta(req) },
  });
  await revealAlertCheck(c);
  res.json({ contacts, notes: purged ? '' : S(c.alarm && c.alarm.setup && c.alarm.setup.notes), editableUntil: until });
}));

router.put('/contracts/:id/setup/contacts', requireFullPortalScope, route(async (req, res) => {
  const body = req.body || {};
  const c = await loadOwnedContract(req);
  const setting = await loadSetting();
  assertEditWindow(req, c, setting);
  const r = await setup.saveContacts(c, body.contacts, {
    by: 'homeowner',
    actorName: req.portalUser.email,
    consent: body.consent === true ? true : undefined,
    setting,
    meta: homeownerMeta(req),
  });
  res.json(await setupResponse(req, c._id, setting, { saved: 'contacts', replaced: r.replaced }));
}));

// New codes; changing codes that exist asks for the current password.
router.put('/contracts/:id/setup/codes', requireFullPortalScope, ...passwordLimits, route(async (req, res) => {
  const body = req.body || {};
  const c = await loadOwnedContract(req);
  const setting = await loadSetting();
  if (!setup.isSetupOpen(c)) throw contractError('invalid_state', 'Contacts and codes can only be changed while the agreement is signed and running');
  if (Number(c.alarm && c.alarm.codesVersion) > 0) await checkPassword(req, res, body.currentPassword, { field: 'currentPassword' });
  const r = await setup.saveCodes(c, body.codes, { by: 'homeowner', actorName: req.portalUser.email, setting, meta: homeownerMeta(req) });
  res.json(await setupResponse(req, c._id, setting, { saved: 'codes', version: r.version, replaced: r.replaced }));
}));

// The code values, once, behind the password (the page hides them again
// after 60 seconds). Audited as codes_viewed with IP and browser.
router.post('/contracts/:id/setup/reveal', requireFullPortalScope, ...passwordLimits, route(async (req, res) => {
  const c = await loadOwnedContract(req);
  const alarm = c.alarm || {};
  if ((alarm.setup && alarm.setup.purgedAt) || !(Number(alarm.codesVersion) > 0)) {
    throw contractError('invalid_state', 'No codes are saved for this agreement');
  }
  await checkPassword(req, res, (req.body || {}).password);
  const codesMod = deps.codes();
  const codes = await codesMod.revealCodes(c, { actor: 'homeowner', actorName: req.portalUser.email, audit: false });
  await codesMod.auditCodesViewed(c, {
    actor: 'homeowner',
    actorName: req.portalUser.email,
    via: 'portal',
    version: codes.version,
    meta: { reveal: true, ...clientMeta(req) },
  });
  await revealAlertCheck(c);
  res.json({
    codes: {
      passcode: S(codes.passcode),
      duressPhrase: S(codes.duressPhrase),
      duressPin: S(codes.duressPin),
      pins: (codes.pins || []).map((p) => ({ name: S(p && p.name), type: p && p.type === 'main' ? 'main' : 'user', pin: S(p && p.pin) })),
    },
    version: codes.version,
    hideAfterSeconds: 60,
  });
}));

router.put('/contracts/:id/setup/notes', requireFullPortalScope, route(async (req, res) => {
  const body = req.body || {};
  const c = await loadOwnedContract(req);
  const setting = await loadSetting();
  assertEditWindow(req, c, setting);
  await setup.saveNotes(c, body.notes == null ? '' : body.notes, { by: 'homeowner', actorName: req.portalUser.email, setting, meta: homeownerMeta(req) });
  res.json(await setupResponse(req, c._id, setting, { saved: 'notes' }));
}));

router.post('/contracts/:id/setup/submit', requireFullPortalScope, route(async (req, res) => {
  const body = req.body || {};
  const c = await loadOwnedContract(req);
  const setting = await loadSetting();
  const r = await setup.submitSetup(c, {
    actorName: req.portalUser.email,
    consent: body.consent === true ? true : undefined,
    setting,
    meta: homeownerMeta(req),
  });
  res.json(await setupResponse(req, c._id, setting, { submitted: true, confirmed: r.confirmed, alreadySubmitted: r.alreadySubmitted }));
}));

router.helpers = {
  sendError,
  ownsContract,
  isVisibleContract,
  isPortalDocumentKind,
  portalDocumentKinds,
  PORTAL_DOCUMENT_KINDS,
  PORTAL_ACTIVITY_TYPES,
  PUBLIC_BRAND_FIELDS,
  nextPathFor,
  safeNext,
  contractSummary,
  publicContract,
  publicPayment,
  payView,
  signingView,
  nextStepsFor,
  setupSummary,
  cancelServiceFor,
  cancelAlertLines,
  payNowFor,
  proofAvailable,
  activityItem,
  publicBrand,
  emergencyFor,
  looksLikeEmail,
  checkPassword,
  REVEAL_WINDOW_MS,
  MAX_FAILED_LOGINS,
  // Test seams: forget the rate-limit counters and the in-memory windows.
  resetRateLimits: () => limiterStores.forEach((s) => s.resetAll()),
  resetWindows: () => {
    revealWindows.clear();
    readAuditAt.clear();
    lastReconcile.clear();
  },
};
router._deps = deps;

module.exports = router;
