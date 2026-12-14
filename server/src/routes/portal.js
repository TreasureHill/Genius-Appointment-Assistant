const express = require('express');
const mongoose = require('mongoose');
const rateLimit = require('express-rate-limit');
const env = require('../config/env');
const AlarmContract = require('../models/AlarmContract');
const ContractPayment = require('../models/ContractPayment');
const ContractDocument = require('../models/ContractDocument');
const PortalUser = require('../models/PortalUser');
const Setting = require('../models/Setting');
const { requirePortalAuth, requireFullPortalScope, startPortalSession, clearPortalCookie } = require('../middleware/portalAuth');
const { resolveScheduleTimezone } = require('../services/sendWindow');
const { httpErrorFor, contractError } = require('../services/contracts/errors');
const { labelsFor } = require('../services/contracts/pricing');
const { canPerform, CONTRACT_STATUS_META } = require('../services/contracts/status');
const portalTokens = require('../services/contracts/portalTokens');
const paylink = require('../services/contracts/paylink');
const emails = require('../services/contracts/emails');
const billing = require('../services/contracts/billing');
const contractDocuments = require('../services/contracts/contractDocuments');
const { logContractEvent } = require('../services/contracts/eventLogger');

// Homeowner portal API, mounted at /api/portal BEFORE the admin requireAuth
// wall. Public auth routes (rate limited per IP and per email) and protected
// routes behind middleware/portalAuth.requirePortalAuth (req.portalUser).
// Every :id is scoped to req.portalUser.contracts — anything else is a 404.
//
// Session scope (req.portalScope): a password login / set-password / reset
// starts a FULL session; the emailed pay link (POST /auth/paylink) starts a
// PAY session that may only see the account and run checkout (GET /me, GET
// /contracts/:id, POST checkout, GET checkout-status). The Billing Portal,
// document downloads and the reminder switch sit behind
// requireFullPortalScope → 403 password_required, so a forwarded or replayed
// pay link cannot change the card on file or download the signed agreement.
//
// Owner: portal track. Endpoints (plan "Routes"): POST /auth/login,
// /auth/set-password, /auth/forgot, /auth/reset, /auth/logout,
// /auth/token-info (POST, token in the body), /auth/paylink (the magic
// "set up your payment" link, v2); GET /brand (public branding for the login
// page); GET /me, GET /contracts/:id, POST /contracts/:id/checkout,
// POST /contracts/:id/billing-portal, GET /contracts/:id/checkout-status,
// GET /contracts/:id/documents/:kind, PATCH /contracts/:id/reminders.
//
// What a homeowner never sees: Stripe / DocuSign ids, staff notes, other
// purchasers' email addresses or phone numbers, event history, unsigned
// drafts, panel codes. Responses are built field by field (publicContract)
// rather than by stripping a full document, so a new model field can't leak
// by accident.
const router = express.Router();

// Homeowners get our wording, never an upstream one: an error without a known
// code (a Stripe "No such customer: 'cus_…'", a raw Mongo error) becomes a
// generic message here. The full text still reaches the server log.
function sendError(res, err) {
  const { status, body } = httpErrorFor(err);
  if (status >= 500) console.error('[portal]', body.error, err && err.message);
  if (body.error === 'upstream_error') {
    body.message = 'Something went wrong on our side. Please try again in a few minutes.';
  }
  return res.status(status).json(body);
}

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

const normEmail = (e) => String(e || '').trim().toLowerCase();
const looksLikeEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 254;

const tooMany = (req, res) => res.status(429).json({ error: 'rate_limited', message: 'Too many attempts. Please wait a few minutes and try again.' });

// Per client IP (trust proxy 1 → the real client behind Caddy).
const ipLimiter = (max) =>
  rateLimit({ windowMs: WINDOW_MS, max, standardHeaders: true, legacyHeaders: false, handler: tooMany });

// Per email address, so credential stuffing spread over many IPs still hits a
// wall. Requests without an email fall through to the IP limiter only.
const emailLimiter = (max, { onlyFailures = false } = {}) =>
  rateLimit({
    windowMs: WINDOW_MS,
    max,
    standardHeaders: false,
    legacyHeaders: false,
    keyGenerator: (req) => `email:${normEmail(req.body && req.body.email)}`,
    skip: (req) => !normEmail(req.body && req.body.email),
    // Login counts failures only: otherwise anyone who knows a homeowner's
    // email could spend the budget and keep the real owner out.
    skipSuccessfulRequests: Boolean(onlyFailures),
    handler: tooMany,
  });

const loginLimits = [ipLimiter(20), emailLimiter(10, { onlyFailures: true })];
const forgotLimits = [ipLimiter(5), emailLimiter(3)];
const tokenLimits = [ipLimiter(30)];

// bcrypt.compare against this when the email is unknown, so a missing account
// takes as long to reject as a wrong password (no timing oracle).
let dummyHashPromise = null;
const dummyHash = () => {
  if (!dummyHashPromise) dummyHashPromise = portalTokens.hashPassword('not-a-real-password-xx');
  return dummyHashPromise;
};

// ---------------------------------------------------------------------------
// Pure helpers (exported as router.helpers for tests)
// ---------------------------------------------------------------------------

const idStr = (v) => String((v && v._id) || v || '');

/** Is `id` one of this portal user's contracts? Invalid ids are simply "no". */
function ownsContract(user, id) {
  const s = String(id || '');
  if (!user || !mongoose.Types.ObjectId.isValid(s) || !/^[a-f0-9]{24}$/i.test(s)) return false;
  return (user.contracts || []).some((c) => idStr(c) === s.toLowerCase());
}

// The documents a homeowner may download. `ref` = where the contract keeps
// the ContractDocument id (newest row of the kind is the fallback); `gate` =
// the Setting.alarm switch that must be on (the code sheet holds the panel
// codes, so it is off by default: Setting.alarm.codeSheetInPortal).
const PORTAL_DOCUMENT_KINDS = Object.freeze({
  agreement_signed: { ref: ['documents', 'signed'], suffix: 'signed', label: 'Signed agreement' },
  certificate: { ref: ['documents', 'certificate'], suffix: 'certificate', label: 'Certificate of completion' },
  welcome_packet: { ref: ['alarm', 'documents', 'welcomePacket'], suffix: 'welcome-packet', label: 'Welcome packet' },
  code_sheet: { ref: ['alarm', 'documents', 'codeSheet'], suffix: 'code-sheet', label: 'Code sheet', gate: 'codeSheetInPortal' },
});

/** May this kind be served, given the Settings? (pure; no setting = gated kinds off) */
function isPortalDocumentKind(kind, setting = null) {
  if (!Object.prototype.hasOwnProperty.call(PORTAL_DOCUMENT_KINDS, kind)) return false;
  const gate = PORTAL_DOCUMENT_KINDS[kind].gate;
  if (!gate) return true;
  return Boolean(setting && setting.alarm && setting.alarm[gate] === true);
}

/** The kinds the portal lists right now (pure). */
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

// Branding shown to homeowners (login page, header, support line). The
// schema defaults (Apex Surveillance) fill anything Settings leaves out, so
// the portal is never unbranded; only these fields are public.
const PUBLIC_BRAND_FIELDS = ['companyName', 'tagline', 'phone', 'email', 'website', 'primaryColor', 'darkColor', 'portalTitle'];
const BRAND_FALLBACK = Object.freeze({
  companyName: 'Apex Surveillance',
  tagline: 'Professional alarm monitoring',
  phone: '1-844-420-APEX (2739)',
  email: 'Info@apexsurveillance.com',
  website: 'apexsurveillance.com',
  primaryColor: '#F5A800',
  darkColor: '#0B0B0B',
  portalTitle: 'Homeowner portal',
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
    out[k] = v == null ? d[k] : String(v);
  }
  // Never an unnamed company or an unreadable accent.
  if (!out.companyName.trim()) out.companyName = d.companyName;
  if (!/^#[0-9a-f]{6}$/i.test(out.primaryColor)) out.primaryColor = d.primaryColor;
  if (!/^#[0-9a-f]{6}$/i.test(out.darkColor)) out.darkColor = d.darkColor;
  out.logoUrl = '/api/brand/logo';
  return out;
}

function contractSummary(c) {
  const b = c.billing || {};
  const alarm = c.alarm || {};
  // Words from the pricing snapshot (what they signed), configured labels for
  // legacy snapshots: the page never hard-codes package names or "HST".
  const labels = labelsFor(c);
  return {
    id: idStr(c),
    number: c.number,
    status: c.status,
    statusLabel: (CONTRACT_STATUS_META[c.status] || {}).label || c.status,
    package: c.package || null,
    packageLabel: c.package ? labels.packageLabel : '',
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
      projectName: (c.property && c.property.projectName) || '',
      model: (c.property && c.property.model) || '',
      lotNumber: (c.property && c.property.lotNumber) || '',
      address: (c.property && c.property.address) || '',
    },
    needsAttention: c.needsAttention || '',
    signedAt: c.signedAt || null,
    nextChargeAt: ['active', 'past_due'].includes(c.status) && !b.cancelAtPeriodEnd ? b.currentPeriodEnd || null : null,
    // v2: the monitoring account (codes stay admin-side; see the documents gate).
    accountNumber: alarm.accountNumber || '',
    installationStatus: alarm.installationStatus || 'pending',
    installedOn: alarm.installedOn || null,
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

/** The homeowner-safe view of one contract (pure). */
function publicContract(c, { payments = [], documents = [], setting = null } = {}) {
  const b = c.billing || {};
  const alarm = (setting && setting.alarm) || {};
  const system = (c.alarm && c.alarm.system) || {};
  const packetDocs = (c.alarm && c.alarm.documents) || {};
  return {
    ...contractSummary(c),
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
      manageCard: Boolean(b.customerId) && Boolean(env.stripe.configured),
    },
    paymentsConfigured: Boolean(env.stripe.billable),
    payments: payments.filter((p) => p.status !== 'draft').map(publicPayment),
    documents: documents
      .filter((d) => isPortalDocumentKind(d.kind, setting))
      .map((d) => ({ kind: d.kind, label: PORTAL_DOCUMENT_KINDS[d.kind].label, filename: d.filename, size: d.size, createdAt: d.createdAt })),
  };
}

// ---------------------------------------------------------------------------
// Shared steps
// ---------------------------------------------------------------------------

async function loadSetting() {
  try {
    return await Setting.getSingleton();
  } catch {
    return null;
  }
}

// Load a contract the logged-in user is linked to, else throw not_found. The
// query repeats the scope ($in user.contracts) so even a bug in ownsContract
// can't hand out someone else's contract.
async function loadOwnedContract(req, { lean = true } = {}) {
  const id = req.params.id;
  if (!ownsContract(req.portalUser, id)) throw contractError('not_found', 'Not found');
  const q = AlarmContract.findOne({ $and: [{ _id: id }, { _id: { $in: req.portalUser.contracts || [] } }] });
  const c = lean ? await q.lean() : await q;
  if (!c) throw contractError('not_found', 'Not found');
  return c;
}

// First successful login per contract → portal.firstLoginAt + one
// 'portal_login' event (not one per login: that would flood the timeline).
// Returns the ids of the contracts whose first login was just recorded.
async function recordLogin(user, { via = 'password' } = {}) {
  const now = new Date();
  await PortalUser.updateOne({ _id: user._id }, { $set: { lastLoginAt: now, failedLogins: 0, lockedUntil: null } });
  const ids = user.contracts || [];
  if (!ids.length) return [];
  const recorded = [];
  const firsts = await AlarmContract.find({ _id: { $in: ids }, 'portal.firstLoginAt': null }).select('_id lot project number').lean();
  for (const c of firsts) {
    const r = await AlarmContract.updateOne({ _id: c._id, 'portal.firstLoginAt': null }, { $set: { 'portal.firstLoginAt': now } });
    if (r.modifiedCount > 0) {
      recorded.push(String(c._id));
      await logContractEvent({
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

async function contractsFor(user) {
  const ids = user.contracts || [];
  if (!ids.length) return [];
  return AlarmContract.find({ _id: { $in: ids } }).sort({ createdAt: -1 }).lean();
}

const invalidCredentials = (res) =>
  res.status(401).json({ error: 'invalid_credentials', message: 'The email or password is incorrect.' });

// ---------------------------------------------------------------------------
// Public routes
// ---------------------------------------------------------------------------

// Branding for the login page and the portal header (no session needed).
router.get('/brand', async (req, res) => {
  try {
    const setting = await loadSetting();
    res.set('Cache-Control', 'public, max-age=300');
    return res.json(publicBrand(setting));
  } catch (err) {
    return sendError(res, err);
  }
});

router.post('/auth/login', ...loginLimits, async (req, res) => {
  const email = normEmail(req.body && req.body.email);
  const password = req.body && typeof req.body.password === 'string' ? req.body.password : '';
  if (!email || !password) return res.status(400).json({ error: 'validation_failed', message: 'Enter your email and password.' });
  try {
    const user = looksLikeEmail(email) ? await PortalUser.findOne({ email }) : null;
    if (!user || user.disabled || !user.passwordHash) {
      await portalTokens.verifyPassword({ passwordHash: await dummyHash() }, password);
      return invalidCredentials(res);
    }
    // A locked account answers exactly like a wrong password (same body, same
    // bcrypt delay): a distinct 423 would confirm the email has an account.
    // The lock still holds — even the right password is refused until it ends,
    // and "Forgot password" stays open as the way back in.
    if (user.lockedUntil && user.lockedUntil.getTime() > Date.now()) {
      await portalTokens.verifyPassword({ passwordHash: await dummyHash() }, password);
      return invalidCredentials(res);
    }
    const ok = await portalTokens.verifyPassword(user, password);
    if (!ok) {
      // Atomic $inc so parallel guesses all count; lock on reaching the limit.
      const after = await PortalUser.findOneAndUpdate({ _id: user._id }, { $inc: { failedLogins: 1 } }, { new: true });
      if (after && after.failedLogins >= MAX_FAILED_LOGINS) {
        await PortalUser.updateOne({ _id: user._id }, { $set: { lockedUntil: new Date(Date.now() + LOCKOUT_MS), failedLogins: 0 } });
      }
      return invalidCredentials(res);
    }
    await recordLogin(user);
    startPortalSession(res, user);
    const contracts = await contractsFor(user);
    return res.json({ ok: true, email: user.email, name: user.name, next: nextPathFor(contracts) });
  } catch (err) {
    return sendError(res, err);
  }
});

// The set-password page posts the token from the URL fragment here (never a
// query string, so it stays out of access logs).
router.post('/auth/token-info', ...tokenLimits, async (req, res) => {
  try {
    const r = await portalTokens.peekToken(req.body && req.body.token);
    if (!r.valid) return res.json({ valid: false });
    return res.json({ valid: true, purpose: r.purpose, emailMasked: r.emailMasked });
  } catch (err) {
    return sendError(res, err);
  }
});

// The magic "set up your payment" link (paylink.js): the pay page posts the
// token from its URL fragment here, gets a PAY-scoped portal session back
// (checkout + its status only, see the header) and carries on to checkout.
// Expired / tampered / revoked links are a 401 with a homeowner-readable
// message; the page then offers the login form.
router.post('/auth/paylink', ...tokenLimits, async (req, res) => {
  const token = req.body && req.body.token;
  if (typeof token !== 'string' || !token.trim()) {
    return res.status(400).json({ error: 'validation_failed', message: 'This payment link is incomplete. Please open it from your email again.', field: 'token' });
  }
  try {
    const { user, contractId } = await paylink.verifyPayLink(token.trim());
    const firsts = await recordLogin(user, { via: 'paylink' });
    if (!firsts.includes(contractId)) {
      await logContractEvent({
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
    return sendError(res, err);
  }
});

// Set-password (invite) and reset share everything but the default purpose;
// either accepts either kind of link, so an old invite still works from the
// reset page and vice versa.
function passwordRoute(purposes) {
  return async (req, res) => {
    try {
      const user = await portalTokens.consumeToken(req.body && req.body.token, purposes, req.body && req.body.password);
      await recordLogin(user);
      startPortalSession(res, user);
      const contracts = await contractsFor(user);
      for (const c of contracts) {
        await logContractEvent({
          contract: c,
          type: 'password_set',
          actor: 'homeowner',
          actorName: user.email,
          message: `${user.email} set a portal password`,
        });
      }
      return res.json({ ok: true, email: user.email, name: user.name, next: nextPathFor(contracts) });
    } catch (err) {
      return sendError(res, err);
    }
  };
}

router.post('/auth/set-password', ...tokenLimits, passwordRoute(['invite', 'reset']));
router.post('/auth/reset', ...tokenLimits, passwordRoute(['reset', 'invite']));

// Always 200 with the same body, and the work happens after the response, so
// neither the answer nor its timing says whether the email has an account.
router.post('/auth/forgot', ...forgotLimits, (req, res) => {
  const email = normEmail(req.body && req.body.email);
  res.json({ ok: true, message: 'If that email has a Genius account, a reset link is on its way.' });
  if (!looksLikeEmail(email)) return;
  setImmediate(() => {
    sendResetEmail(email).catch((err) => console.warn('[portal] reset email failed', err.message));
  });
});

async function sendResetEmail(email) {
  const user = await PortalUser.findOne({ email });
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
    ? await AlarmContract.findOne({ _id: { $in: user.contracts } }).sort({ createdAt: -1 }).lean()
    : null;
  await emails.sendContractEmail({
    contract,
    kind: 'password_reset',
    to: user.email,
    data: { actionUrl: emails.setPasswordUrl(raw, purpose), recipientName: user.name || '', purpose },
    actor: 'homeowner',
    actorName: user.email,
  });
}

router.post('/auth/logout', (req, res) => {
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

router.get('/me', async (req, res) => {
  try {
    const user = req.portalUser;
    const [setting, contracts] = await Promise.all([loadSetting(), contractsFor(user)]);
    const owner = (setting && setting.owner) || {};
    const brand = publicBrand(setting);
    return res.json({
      email: user.email,
      name: user.name,
      // 'pay' = this session came from the emailed pay link: the UI shows a
      // "create a password to unlock documents and card settings" note and
      // expects 403 password_required from those routes.
      scope: req.portalScope || 'full',
      hasPassword: Boolean(user.passwordHash),
      timezone: resolveScheduleTimezone(setting),
      // Support contact = the monitoring brand, falling back to the owner.
      support: { name: brand.companyName, email: brand.email || owner.email || '', phone: brand.phone || owner.phone || '' },
      brand,
      contracts: contracts.map(contractSummary),
    });
  } catch (err) {
    return sendError(res, err);
  }
});

router.get('/contracts/:id', async (req, res) => {
  try {
    const c = await loadOwnedContract(req);
    const setting = await loadSetting();
    const [payments, documents] = await Promise.all([
      ContractPayment.find({ contract: c._id }).sort({ periodStart: -1, invoiceCreatedAt: -1 }).limit(120).lean(),
      ContractDocument.find({ contract: c._id, kind: { $in: portalDocumentKinds(setting) } })
        .select('-data')
        .sort({ createdAt: -1 })
        .lean(),
    ]);
    // Newest of each kind only (an older envelope's copy stays admin-side).
    const seen = new Set();
    const latestDocs = documents.filter((d) => (seen.has(d.kind) ? false : seen.add(d.kind)));
    return res.json(publicContract(c, { payments, documents: latestDocs, setting }));
  } catch (err) {
    return sendError(res, err);
  }
});

router.post('/contracts/:id/checkout', async (req, res) => {
  try {
    const c = await loadOwnedContract(req, { lean: false });
    const r = await billing.createCheckoutForContract(c, req.portalUser);
    return res.json({ url: r.url, reused: Boolean(r.reused) });
  } catch (err) {
    return sendError(res, err);
  }
});

// Card changes and invoice history: a password session only (a pay link was
// never a mandate to change the card on file).
router.post('/contracts/:id/billing-portal', requireFullPortalScope, async (req, res) => {
  try {
    const c = await loadOwnedContract(req, { lean: false });
    const r = await billing.createBillingPortalSession(c, { returnUrl: `${env.appUrl}/portal` });
    return res.json({ url: r.url });
  } catch (err) {
    return sendError(res, err);
  }
});

// Display only: the pay page polls this after Stripe redirects back. The
// webhook is what activates the contract; if it is slow, one throttled
// reconcile per contract nudges things along — but only for a session that
// really belongs to this contract (client_reference_id).
const RECONCILE_THROTTLE_MS = 15 * 1000;
const lastReconcile = new Map();

router.get('/contracts/:id/checkout-status', async (req, res) => {
  try {
    let c = await loadOwnedContract(req);
    const sessionId = String(req.query.session_id || '');
    const settled = ['active', 'past_due', 'unpaid', 'canceled'].includes(c.status);
    if (!settled && /^cs_[A-Za-z0-9_]+$/.test(sessionId) && env.stripe.configured) {
      const key = idStr(c);
      const last = lastReconcile.get(key) || 0;
      if (Date.now() - last > RECONCILE_THROTTLE_MS) {
        lastReconcile.set(key, Date.now());
        if (lastReconcile.size > 1000) lastReconcile.delete(lastReconcile.keys().next().value);
        try {
          const s = require('../services/contracts/stripeClient').requireStripe();
          const session = await s.checkout.sessions.retrieve(sessionId);
          if (session && session.client_reference_id === key && session.status === 'complete') {
            await billing.reconcileContract(key, { actor: 'homeowner' });
            c = await AlarmContract.findById(key).lean();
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
  } catch (err) {
    return sendError(res, err);
  }
});

router.get('/contracts/:id/documents/:kind', requireFullPortalScope, async (req, res) => {
  try {
    const kind = String(req.params.kind || '');
    // Unknown kinds are refused before any query; gated kinds check Settings
    // only once the contract is known to be this homeowner's.
    if (!Object.prototype.hasOwnProperty.call(PORTAL_DOCUMENT_KINDS, kind)) throw contractError('not_found', 'Not found');
    const c = await loadOwnedContract(req);
    const setting = PORTAL_DOCUMENT_KINDS[kind].gate ? await loadSetting() : null;
    if (!isPortalDocumentKind(kind, setting)) throw contractError('not_found', 'Not found');
    const ref = documentRef(c, kind);
    const doc = ref
      ? await ContractDocument.findOne({ _id: ref, contract: c._id, kind }).lean()
      : await ContractDocument.findOne({ contract: c._id, kind }).sort({ createdAt: -1 }).lean();
    if (!doc || !doc.data) throw contractError('not_found', 'This document is not available yet');
    if (kind === 'code_sheet') {
      // A sheet printed before the codes were regenerated is withdrawn (the
      // admin side deletes it; this is the belt to that suspender), and every
      // time a person sees the codes it is audited — the homeowner included.
      const alarm = c.alarm || {};
      const madeAt = (alarm.documents && alarm.documents.codeSheetGeneratedAt) || doc.updatedAt || doc.createdAt;
      if (alarm.codesGeneratedAt && madeAt && new Date(madeAt) < new Date(alarm.codesGeneratedAt)) {
        throw contractError('not_found', 'This document is not available yet');
      }
      try {
        const codes = require('../services/contracts/codes');
        if (typeof codes.auditCodesViewed === 'function') {
          await codes.auditCodesViewed(c, {
            actor: 'homeowner',
            actorName: req.portalUser.email,
            via: 'portal',
            version: alarm.codesVersion || 1,
            meta: { documentId: String(doc._id) },
          });
        }
      } catch (err) {
        console.warn('[portal] code sheet view audit failed:', err.message);
      }
    }
    // The stored code sheet is encrypted at rest; openDocumentData decrypts
    // it (and passes every other kind through).
    const buf = contractDocuments.openDocumentData(doc);
    const filename = `${c.number}-${PORTAL_DOCUMENT_KINDS[kind].suffix}.pdf`.replace(/[^A-Za-z0-9._-]/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', buf.length);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.end(buf);
  } catch (err) {
    return sendError(res, err);
  }
});

// The homeowner's own switch for the upcoming-payment / card-expiry emails.
// Receipts and failed-payment notices are not affected. Password session only.
router.patch('/contracts/:id/reminders', requireFullPortalScope, async (req, res) => {
  try {
    const enabled = req.body && req.body.enabled;
    if (typeof enabled !== 'boolean') throw contractError('validation_failed', 'enabled must be true or false', { field: 'enabled' });
    const c = await loadOwnedContract(req);
    const was = !c.reminders || c.reminders.enabled !== false;
    if (was !== enabled) {
      await AlarmContract.updateOne({ _id: c._id }, { $set: { 'reminders.enabled': enabled } });
      await logContractEvent({
        contract: c,
        type: 'updated',
        actor: 'homeowner',
        actorName: req.portalUser.email,
        message: `Payment reminders turned ${enabled ? 'on' : 'off'} by the homeowner`,
        meta: { field: 'reminders.enabled', value: enabled },
      });
    }
    return res.json({ ok: true, enabled });
  } catch (err) {
    return sendError(res, err);
  }
});

router.helpers = {
  sendError,
  ownsContract,
  isPortalDocumentKind,
  portalDocumentKinds,
  PORTAL_DOCUMENT_KINDS,
  nextPathFor,
  contractSummary,
  publicContract,
  publicPayment,
  publicBrand,
  looksLikeEmail,
};

module.exports = router;
