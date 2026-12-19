require('express-async-errors');
const path = require('path');
const fs = require('fs');
const express = require('express');
const cookieParser = require('cookie-parser');
const cors = require('cors');

const env = require('./config/env');
const { connect: connectDb } = require('./config/db');
const { requireAuth, requireAdmin, requireModule, requireAnyModule, readsOrModule } = require('./middleware/auth');
const access = require('./services/access');
const {
  migrateUsers,
  seedAdmin,
  seedStarterTemplates,
  migrateBookedToScheduled,
  migrateCalendlyWarnings,
  migrateScheduleTimezone,
  migrateGeniusEmailTemplate,
  seedReviewReps,
  migrateAlarmDefaults,
  migrateAlarmSendWindows,
  seedDocumentTemplates,
  migrateContractClients,
  ensureSetupFeatureStart,
  migrateLegacySetup,
  migrateCustomConnected,
  upgradeTemplateDefaults,
} = require('./scripts/seedBoot');
const pricing = require('./services/contracts/pricing');
const { startWorkers } = require('./workers');

// Routes
const authRoutes = require('./routes/auth');
const usersRoutes = require('./routes/users');
const projectsRoutes = require('./routes/projects');
const lotsRoutes = require('./routes/lots');
const templatesRoutes = require('./routes/templates');
const sheetsRoutes = require('./routes/sheets');
const messagesRoutes = require('./routes/messages');
const callsRoutes = require('./routes/calls');
const queueRoutes = require('./routes/queue');
const activityRoutes = require('./routes/activity');
const dashboardRoutes = require('./routes/dashboard');
const settingsRoutes = require('./routes/settings');
const webhooksRoutes = require('./routes/webhooks');
const ariaRoutes = require('./routes/aria');
const calendlyRoutes = require('./routes/calendly');
const reportsRoutes = require('./routes/reports');
const reviewsRoutes = require('./routes/reviews');
const adminRoutes = require('./routes/admin');
const portalRoutes = require('./routes/portal');
const portalSignRoutes = require('./routes/portalSign');
const brandRoutes = require('./routes/brand');
const contractTemplatesRoutes = require('./routes/contractTemplates');
const contractsExtraRoutes = require('./routes/contractsExtra');
const contractSetupRoutes = require('./routes/contractSetup');
const contractsRoutes = require('./routes/contracts');

const app = express();

// Security headers on every answer (API, portal pages, the SPA): no MIME
// sniffing, never framed by another page (clickjacking; the app's own
// previews use srcdoc and blob: URLs, which these headers do not touch), and
// HSTS once the public URL is https (never on a plain-http dev or test box,
// where it would pin the browser to https). No x-powered-by banner.
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'DENY');
  if (/^https:\/\//i.test(String(env.appUrl || ''))) res.set('Strict-Transport-Security', 'max-age=31536000');
  next();
});

// Production runs behind Caddy on the same box (docs/vps-deploy-runbook.md
// §0: reverse_proxy to localhost / 127.0.0.1:4000). X-Forwarded-For is only
// believed from a proxy on this machine or a private network (loopback,
// link-local and unique-local addresses), so req.ip (rate limits, portal
// lockouts) is the client behind Caddy, while a client reaching :4000
// directly from the internet cannot choose its own address. (`trust proxy 1`
// believed one hop from anyone, so rotating X-Forwarded-For dodged the
// per-IP login limits whenever :4000 was reachable.)
app.set('trust proxy', 'loopback, linklocal, uniquelocal');

// Guards and routers must see one spelling of every path, so repeated
// slashes in the path (never in the query) are collapsed before anything else
// runs: /api/contracts//analytics is /api/contracts/analytics. Express's
// prefix mounts swallow one extra slash while exact-path layers do not, which
// once let monitoring staff step around the manager guards (those are now
// also mounted path-for-path with their routers, below). Absolute-form
// request targets (http://host//path, which Express routes too) keep their
// scheme and host.
function collapseSlashes(req, res, next) {
  const url = typeof req.url === 'string' ? req.url : '';
  const queryAt = url.indexOf('?');
  const end = queryAt === -1 ? url.length : queryAt;
  let start = 0;
  if (url[0] !== '/') {
    const scheme = url.slice(0, end).indexOf('://');
    start = scheme === -1 ? -1 : url.indexOf('/', scheme + 3);
  }
  if (start !== -1 && start < end && url.slice(start, end).includes('//')) {
    req.url = url.slice(0, start) + url.slice(start, end).replace(/\/{2,}/g, '/') + url.slice(end);
  }
  next();
}
app.use(collapseSlashes);

// Credentialed CORS only for our own front end (and the Vite dev server). The
// old `origin: true` reflected any site with cookies attached, which the
// money-adjacent portal endpoints can't afford. Requests with no Origin header
// (same-origin GETs, curl, webhooks, server-to-server) are unaffected.
const corsOrigins = new Set([env.appUrl, 'http://localhost:5173', 'http://127.0.0.1:5173']);
app.use(
  cors({
    credentials: true,
    origin(origin, cb) {
      // Not allowed → no CORS headers; the browser blocks the read.
      cb(null, !origin || corsOrigins.has(origin));
    },
  })
);
app.use(cookieParser());

// Webhooks need raw / url-encoded body handlers; mount before JSON parser
app.use('/api/webhooks', webhooksRoutes);

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

app.get('/api/health', (req, res) => res.json({ ok: true, time: new Date().toISOString() }));

app.use('/api/auth', authRoutes);

// Aria's live server tools (Calendly availability + booking) are called by
// ElevenLabs' servers mid-call, so they sit OUTSIDE the auth wall — guarded by
// the shared ARIA_TOOL_SECRET instead. Must be mounted before requireAuth.
app.use('/api/aria', ariaRoutes);

// Signing pages of the app-delivered agreement (docs/clients-portal-design.md
// §7.2): a signer opens them from the signing email with the token in the
// URL fragment, no portal login. Mounted before /api/portal so the portal
// router (and its session checks) never sees these paths.
app.use('/api/portal/sign', portalSignRoutes);

// Homeowner portal API. Has its own login (psid cookie, see
// middleware/portalAuth) and its own requirePortalAuth on the protected
// routes, so it must sit OUTSIDE the admin wall below.
app.use('/api/portal', portalRoutes);

// Public brand logo (portal login page, email images, generated PDFs). Read-only
// and cached; the upload/remove endpoints live under the authed /api/settings.
app.use('/api/brand', brandRoutes);

// Everything under /api below this line requires a staff session
// (middleware/auth: a deactivated user, a stale token version or a pending
// password change are refused here) and the module guard of its area —
// docs/users-modules-design.md §2. Guards answer 403 forbidden.
app.use('/api', requireAuth);
const appointmentsStaff = requireModule('appointments');
const monitoringStaff = requireModule('monitoring');
// Both modules read projects and lots (monitoring starts contracts from them
// and filters by project); only Genius Appointments changes them.
const appointmentsData = readsOrModule(['appointments', 'monitoring'], 'appointments');
// One lot write is Alarm Monitoring staff work too: POST /api/lots/:id/closing
// (mark closed, change the closing date, reopen). With alarm.requireClosedLot
// on a contract needs a closed lot, and "Mark closed" sits on the lot page's
// Alarm Monitoring card. Decided at the /api/lots mount, on the req.path the
// lots router matches (below the mount, slashes already collapsed; its
// routes ignore case and take one trailing slash), so the exception covers
// exactly what reaches POST /:id/closing and everything else meets
// appointmentsData. Never an exact-path app route (see /api/contracts below).
const LOT_CLOSING_PATH = /^\/[^/]+\/closing\/?$/;
const isLotClosing = (req) => req.method === 'POST' && LOT_CLOSING_PATH.test(String(req.path).toLowerCase());
function lotClosingStaff(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'unauthenticated' });
  if (access.can(req.user, 'appointments') || access.can(req.user, 'monitoring')) return next();
  return res.status(403).json({ error: 'forbidden', message: `This needs ${access.MODULE_LABEL.appointments} or ${access.MODULE_LABEL.monitoring} access` });
}
const lotsAccess = (req, res, next) => (isLotClosing(req) ? lotClosingStaff : appointmentsData)(req, res, next);

app.use('/api/users', requireAdmin, usersRoutes);
app.use('/api/admin', requireAdmin, adminRoutes);
app.use('/api/projects', appointmentsData, projectsRoutes);
app.use('/api/lots', lotsAccess, lotsRoutes);
app.use('/api/templates', appointmentsStaff, templatesRoutes);
app.use('/api/sheets', appointmentsStaff, sheetsRoutes);
app.use('/api/messages', appointmentsStaff, messagesRoutes);
app.use('/api/calls', appointmentsStaff, callsRoutes);
app.use('/api/queue', appointmentsStaff, queueRoutes);
app.use('/api/activity', appointmentsStaff, activityRoutes);
app.use('/api/calendly', appointmentsStaff, calendlyRoutes);
app.use('/api/reports', appointmentsStaff, reportsRoutes);
app.use('/api/reviews', appointmentsStaff, reviewsRoutes);
// Any module; the answer only carries the blocks the user's modules cover.
app.use('/api/dashboard', requireAnyModule, dashboardRoutes);
// Every signed-in user reads settings (filtered by module); routes/settings.js
// guards each write / test endpoint with its module's manager level.
app.use('/api/settings', settingsRoutes);
// Alarm Monitoring: staff for the daily work; for its managers revenue
// analytics, the payments export and the webhook log
// (contractsExtra.requireManagerPaths) and template edits
// (contractTemplates.requireTemplateEditor: everything but reads and
// previews). Each manager guard is mounted on the SAME path as the router(s)
// it protects, so it sees the path they match. Never add an exact-path guard
// such as app.get('/api/contracts/x', guard): a prefix mount swallows an
// extra slash, so /api/contracts//x would reach the router past it.
app.use('/api/contracts', monitoringStaff, contractsExtraRoutes.requireManagerPaths);
// Monitoring v2 routers are mounted BEFORE routes/contracts.js: its /:id
// routes would otherwise swallow /templates, /clients, /analytics, /webhooks…
app.use('/api/contracts/templates', contractTemplatesRoutes.requireTemplateEditor, contractTemplatesRoutes);
app.use('/api/contracts', contractsExtraRoutes);
// Monitoring setup (contacts, codes, notes) and portal requests, staff side
// (§4.4): behind the same monitoring guards as every /api/contracts path; a
// route needing a manager adds its own route-level guard.
app.use('/api/contracts', contractSetupRoutes);
app.use('/api/contracts', contractsRoutes);

// Serve built client in production
const clientDist = path.resolve(__dirname, '../../client/dist');
if (fs.existsSync(clientDist)) {
  // Portal pages carry one-time set-password tokens in the URL fragment; make
  // sure no page there ever leaks its URL to another site via Referer.
  app.use('/portal', (req, res, next) => {
    res.set('Referrer-Policy', 'no-referrer');
    next();
  });
  app.use(express.static(clientDist));
  // Everything except /api and /api/... falls through to the SPA.
  app.get(/^\/(?!api(?:\/|$)).*/, (req, res) => {
    res.sendFile(path.join(clientDist, 'index.html'));
  });
}

// Unexpected errors (no HTTP status, or a 5xx) answer a bare server_error:
// their message can carry internals (a database host and port, a library's
// wording); the full error goes to the server log. Deliberate client errors
// (express.json's 400, err.status = 409 …) keep their message.
app.use((err, req, res, next) => {
  console.error('[api error]', (err && err.stack) || err);
  if (res.headersSent) return next(err);
  const code = Number(err && (err.status || err.statusCode));
  const status = Number.isInteger(code) && code >= 400 && code < 600 ? code : 500;
  res.status(status).json({ error: status < 500 ? (err && err.message) || 'request_failed' : 'server_error' });
});

// The app itself, for tests: contractAccess.test.js mounts it on its own
// server (stub routers, a database that never connects) to check this mount
// table. Production listens in main().
module.exports = app;

async function main() {
  await connectDb();
  // First, before anything can save the Setting singleton: a Mongoose save
  // stores the schema defaults of every missing path, and the Alarm
  // Monitoring email hours must start from a copy of the appointment send
  // windows instead (seedBoot.migrateAlarmSendWindows).
  await migrateAlarmSendWindows();
  await migrateUsers();
  await seedAdmin();
  await seedStarterTemplates();
  await migrateBookedToScheduled();
  await migrateCalendlyWarnings();
  await migrateScheduleTimezone();
  await migrateGeniusEmailTemplate();
  await seedReviewReps();
  await migrateAlarmDefaults();
  // Clients and monitoring setup (docs/clients-portal-design.md §12), after
  // migrateAlarmDefaults: the feature start is a raw write into the alarm
  // group, which must exist by then. The start date comes first so that only
  // contracts signed before it are labelled legacy. Custom clients already
  // live are then marked connected (they need the type and the start date).
  await migrateContractClients();
  const setupStart = await ensureSetupFeatureStart();
  await migrateLegacySetup({ startedAt: setupStart.startedAt });
  await migrateCustomConnected();
  // Monitoring v2: editable document/email templates (inserts only the
  // missing keys), their upgrade to the current defaults when this build has
  // one, and the package list / tax rate configured in Settings.
  await seedDocumentTemplates();
  await upgradeTemplateDefaults();
  await pricing.loadConfiguredPricing();
  const onListen = () => {
    console.log(`[server] listening on ${env.host || '*'}:${env.port} (${env.nodeEnv})`);
    startWorkers();
    warnOnStripeCatalog();
    // Re-read the Settings package list once a minute so a price edit made in
    // another process (PM2 cluster, two instances) reaches this one. One cheap
    // query; the timer is unref()ed so it never keeps the process alive.
    pricing.watchConfiguredPricing({ intervalMs: 60 * 1000 });
  };
  if (env.host) app.listen(env.port, env.host, onListen);
  else app.listen(env.port, onListen);
}

// Checkout refuses to run while Stripe's prices or HST rate differ from
// pricing.js, so say so loudly at boot instead of at a homeowner's first
// click. Background and best-effort: a Stripe outage must not block startup.
function warnOnStripeCatalog() {
  if (!env.stripe.configured) return;
  const { verifyCatalog, safeStripeMessage } = require('./services/contracts/stripeClient');
  verifyCatalog({ force: true })
    .then((r) => {
      if (r.ok) console.log(`[stripe] catalog OK (${env.stripe.mode} mode)`);
      else console.warn(`[stripe] CATALOG MISMATCH, checkout is blocked until fixed: ${r.problems.join('; ')}`);
    })
    .catch((err) => console.warn('[stripe] catalog check failed at boot:', safeStripeMessage(err)));
}

main().catch((err) => {
  console.error('[server] failed to start:', err);
  process.exit(1);
});
