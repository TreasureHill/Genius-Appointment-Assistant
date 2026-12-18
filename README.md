# Genius Appointment Assistant

MERN webapp that books homeowner appointments by sending paced email + SMS
campaigns from uploaded lot sheets. Tracks every send, honors a reminder
interval and a hard reminder cap, and auto-flips lots to "scheduled" when
Calendly confirms the invitee.

## Stack
- **MongoDB** (Mongoose 8)
- **Express 4** on Node 20
- **React 18 + Vite 5** (plain JSX), React Router 6
- `nodemailer`, `twilio`, `xlsx` (SheetJS), `node-cron`, `handlebars`, `react-quill-new`, `pptxgenjs`, `stripe`, `pdfkit`
- **ElevenLabs Conversational AI** ("Aria") for outbound voice calls that book over the phone

## Quick start
```bash
cp .env.example .env        # fill in SMTP / Twilio / Calendly if you want live sends
docker run -d -p 27017:27017 --name genius-mongo mongo:7   # or your own Mongo
npm install                 # installs both workspaces
npm run dev                 # server :4000 + Vite dev server :5173 (proxies /api)
```

Open http://localhost:5173 and log in with `admin / changeme` (values from
`.env`). That first account is an admin; create everyone else on the Users
page ([Users, roles and modules](#users-roles-and-modules)). The app boots
even when SMTP / Twilio / Calendly are blank — their cards in Genius
Appointments settings say *not configured* and show the last check,
everything else works.

### Production
```bash
npm run build     # builds client into client/dist
npm start         # Express serves the SPA + API on $PORT
```

The production server is a Windows machine: `docs/vps-deploy-runbook.md`.
After deploying Alarm Monitoring v3, follow its
[After you deploy this update](docs/vps-deploy-runbook.md#after-you-deploy-this-update)
steps.

## Feature map
| Area | Where |
| --- | --- |
| **Users, roles and the two modules** (sign-in by username or email, Users page, Account, forced password change, module guards) | `server/src/routes/{auth,users}.js`, `server/src/services/access.js`, `server/src/middleware/auth.js`, `server/src/index.js`, `client/src/pages/{Login,Users,Account,SetPassword}.jsx`, `client/src/components/Layout.jsx`, `docs/users-modules-design.md` |
| Email routing per module (Genius Appointments → SMTP, Alarm Monitoring → Resend) | `server/src/services/mailer.js`, `server/src/services/resend.js` |
| Projects (marketing name, default templates, per-project reminder pause) | `server/src/models/Project.js`, `client/src/pages/ProjectDetail.jsx` |
| Lots + up to 3 buyers + status | `server/src/models/Lot.js`, `client/src/pages/LotDetail.jsx` |
| HTML email + SMS editors | `client/src/components/EmailEditor.jsx`, `SmsEditor.jsx` |
| Sheet import (preview, add-only or update mode, revert) / export | `server/src/services/sheetParser.js`, `sheetExporter.js`, `client/src/pages/SheetImport.jsx` |
| Paced sender (random jitter) | `server/src/workers/senderWorker.js` + `Outbox` collection |
| Send windows + timezone | `server/src/services/sendWindow.js`, `server/src/services/outboxPlanner.js` |
| **Queue tab (every queued email / SMS / call)** | `server/src/routes/queue.js`, `client/src/pages/Queue.jsx` |
| Scheduled reminders | `server/src/workers/reminderScheduler.js` |
| Calendly webhook + poll (multi-event warning) | `server/src/services/calendly.js`, `server/src/workers/calendlyPoller.js`, `server/src/routes/webhooks.js` |
| **Aria voice calls (ElevenLabs) + transcript/recording/booking** | `server/src/services/elevenlabs.js`, `server/src/services/ariaCall.js`, `server/src/routes/aria.js`, `client/src/pages/LotDetail.jsx` |
| Dashboard + activity log | `server/src/routes/dashboard.js`, `server/src/routes/activity.js`, `client/src/pages/Dashboard.jsx`, `Activity.jsx` |
| **Reviews tab (Google reviews → reps, weekly deck)** | `server/src/routes/reviews.js`, `server/src/services/reviews/`, `server/src/workers/reviewSyncWorker.js`, `client/src/pages/Reviews.jsx`, `client/src/components/reviews/` |
| **Monitoring contracts (closing → DocuSign → Stripe subscription) + homeowner portal** | `server/src/routes/contracts.js`, `server/src/routes/portal.js`, `server/src/services/contracts/`, `server/src/workers/{docusignPoller,stripeReconciler,paymentReminderWorker,contractTailWorker}.js`, `client/src/pages/Contracts.jsx`, `ContractDetail.jsx`, `client/src/components/contracts/`, `client/src/portal/` |
| **Monitoring v2: Apex branding, editable templates, panel codes + code sheet / welcome packet PDFs, pay link, Resend, configurable pricing & reminders, Clients and Revenue pages** | `server/src/services/contracts/{templates,documentPdf,codes,alarmAccount,contractDocuments,paylink,analytics,branding}.js`, `server/src/routes/{contractTemplates,contractsExtra,brand}.js`, `client/src/pages/{Clients,Revenue,MonitoringSettings}.jsx`, `docs/alarm-monitoring-v2-design.md` |
| **Monitoring v3: custom clients, plan offers, cancel and start again, monitoring setup (contacts and codes), the new agreement, app signing links, the bigger portal, DocuSign checks** ([What's new](#whats-new-in-alarm-monitoring-v3)) | `server/src/services/contracts/{offer,clientLabel,setupRules,statutory}.js`, `server/src/routes/{contractSetup,portalSign}.js`, `server/src/workers/{signReminderWorker,retentionWorker}.js`, `client/src/portal/` (with `sign/`), `client/src/lib/setupRules.js`, `docs/clients-portal-design.md`, `docs/legal/ontario-monitoring-clauses.md` |

## Users, roles and modules
Design and the full permission table: `docs/users-modules-design.md`.

**Two modules**, each with its own menu and its own settings page. Someone
with access to both gets a module switcher at the top of the sidebar; with
one module only that menu shows. The sidebar footer has Users (admins only),
Account and Log out.

| Module | Menu | Settings page (managers) |
| --- | --- | --- |
| Genius Appointments | Dashboard, Board, Queue, Activity, Projects, Templates, Import / Export, Calendly events, Reports, Reviews, Settings | *Genius Appointments settings* (`/settings`): Sending schedule (timezone, send windows), Sending controls, Owner, Email (SMTP), SMS (Twilio), Calendly, Aria, Defaults; Danger zone for admins |
| Alarm Monitoring | Contracts, Clients, Revenue, Settings | *Alarm Monitoring settings* (`/contracts/settings`), tabs in four groups. Company and plans: Branding, Plans and pricing, Agreement & legal. Client journey: Signing, Monitoring setup, Reminders & email hours, Installation defaults. Content: Emails and documents. Connections: Email (Resend), Stripe and DocuSign, Webhook log |

Elsewhere in this README, "Settings → …" on its own means Genius
Appointments settings.

**Roles.** An *admin* has everything: both modules as manager, the Users
page and system actions. A *member* gets, per module, *none*, *staff* (the
daily work) or *manager* (staff plus that module's settings). The server
enforces this (`server/src/index.js`, `server/src/middleware/auth.js`); the
menus only follow it.

| Who | Can |
| --- | --- |
| Admin | Everything below, plus Users and the Danger zone |
| Genius Appointments staff | Every Genius Appointments page except Settings; change projects and lots (import, send, edit); play call recordings |
| Genius Appointments manager | Also Genius Appointments settings and their tests, Pause sending (Queue), Sync now (Calendly events) |
| Alarm Monitoring staff | Contracts, Clients, contract documents, codes (each reveal is audited), pay links; read projects and lots to start contracts (the Board and lot pages, read-only); mark a lot closed, change its closing date or reopen it (lot page → Alarm monitoring card) |
| Alarm Monitoring manager | Also Revenue, the payments CSV, the webhook log, editing contract templates, Alarm Monitoring settings and their tests (Resend, Stripe, DocuSign), the Reminders / Auto invoices switches on the Contracts page |

- Projects and lots are read by either module and changed only with
  Genius Appointments access, with one exception: the closing (mark closed,
  change the closing date, reopen; `POST /api/lots/:id/closing`), which
  Alarm Monitoring staff may change too. In the app those controls are on
  the lot page's Alarm monitoring card, which shows only with Alarm
  Monitoring access. Copying a new contract's purchasers and model to the
  lot (*Save changes to the lot's buyers and model* in the contract dialog)
  is a lot change too: only someone with Genius Appointments access gets
  the checkbox; for anyone else the lot keeps its buyers and model.
- Alarm Monitoring-only users see a trimmed lot (number, address, model,
  buyers, status, closing, project, appointment start time) and its
  contract; `/` opens Contracts for them. They open the Board and lot pages
  read-only (from Contracts, Clients, a contract page or *New contract*),
  apart from the Alarm monitoring card.
- Without Alarm Monitoring access nothing about contracts shows: no alarm
  card or contract badges, no contract emails in lot history, Activity,
  Queue or Dashboard counts, no alarm tiles; a refusal caused by a contract
  only says the lot has one.
- Staff see no Settings item and no manager buttons; pages they cannot open
  say so instead of failing.

### The Users page
Admins only (sidebar footer → Users).
- **New user**: username (2–40 letters, digits, `.`, `_` or `-`; saved in
  lowercase and never changes), full name, optional email, role, module
  access and a temporary password (*Generate*, *Copy*). Share it yourself:
  **no email is ever sent to staff**. At the first sign-in they must set
  their own password before anything else opens.
- **Edit user**: name, email, role, modules. Changing the role, modules or
  active state signs them out; they get the new access at the next sign-in.
- **Reset password**: a new temporary password; they are signed out
  everywhere and must choose a new one at the next sign-in. Not for
  yourself (use Account) or an inactive user (reactivate first).
- **Deactivate / Reactivate**: a deactivated user is signed out within 30
  seconds and cannot sign in; their name stays on everything they did. You
  cannot deactivate or demote yourself, and the last active admin cannot be
  deactivated or demoted, also when two admins demote each other at the same
  moment. A change refused this way changes nothing: that user keeps their
  name, email, access and sessions.
- Passwords: 10–200 characters, not one character repeated, not the
  username; a new password must differ from the current one.
- Sign in with the username or the email. Sign-in allows 20 failed
  attempts per 15 minutes per IP (successful sign-ins do not count);
  change-password allows 20 requests per 15 minutes per IP.
- Every access change reaches open sessions within 30 seconds.
- **Account** (everyone): your profile and access, and *Change password*
  (other devices are signed out). Name, email and access are changed by an
  admin.

### Upgrading from the single-admin version
On the first boot, existing accounts are kept as admins (the log shows
`[migration] users: filled defaults (…)`). Nobody is logged out: existing
sessions keep working, and the first admin signs in exactly as before. Then
open Users and create everyone else's account. Windows steps:
`docs/vps-deploy-runbook.md` → *Upgrading to users and modules (Windows)*.

### Email: which module sends through what
| Module | Sends through | `.env` | Test |
| --- | --- | --- | --- |
| Genius Appointments | **SMTP only** (the Office 365 mailbox) | `SMTP_*` (off while `SMTP_HOST` or `SMTP_FROM` is blank) | Genius Appointments settings → Email (SMTP) |
| Alarm Monitoring | **Resend only** | `RESEND_API_KEY` **and** `RESEND_FROM`, both required | Alarm Monitoring settings → Email (Resend) → *Test Resend* |

- Genius Appointments email: outbox sends, template test sends, Aria call
  emails, the SMTP test. Alarm Monitoring email: every contract and portal
  email (welcome email, pay links, welcome packets, nudges, reminders,
  receipts, failed-payment and card-expiring notices, homeowner password
  resets, cancellations), internal alerts and template test sends.
- No fallback either way: SMTP never carries Alarm Monitoring email, and
  `RESEND_FROM` never falls back to `SMTP_FROM`. `RESEND_FROM` must be a
  verified sender on your Resend domain.
- The provider switch is gone: `PATCH /api/settings/email-provider` no
  longer exists and a stored `Setting.email.provider` is ignored.
- While Resend is not configured, no Alarm Monitoring email is sent. Staff
  actions say "Resend is not configured" (a pay link is still created and
  can be copied from the contract page). Welcome emails, welcome packets
  (contracts activated in the last 7 days; for an older one use *Send to
  homeowner* on its contract page), receipts and failed-payment emails are
  held and go out on the first worker run after both values are set
  (restart after editing `.env`; the workers' first run is about 45 seconds
  after the start); scheduled reminders go out when next due, inside the
  [email hours](#alarm-monitoring-email-hours). Held emails never use up
  retry attempts. Cancellations, internal alerts and password resets are not
  held. Alarm Monitoring settings → *Email (Resend)* lists which emails wait
  and which are not sent, and the Contracts page's *Setup needed* box says
  Resend is not configured.
- *Email (Resend)* shows the status, the sender and the last check;
  *Test Resend* checks the key and the sending domain and, with an address
  filled in, sends a test email. A key with *Sending access* only also
  passes: Resend does not let it read domains, so the domain check is
  skipped and the test email still goes out.
- Sender name: Alarm Monitoring uses Branding → *Email sender name*, else
  the name in `RESEND_FROM`, else the company name. Genius Appointments uses
  Email (SMTP) → *Sender name*, else the name in `SMTP_FROM`.
- Internal alerts (Alarm Monitoring) go to the *Internal copy* address
  (Alarm Monitoring settings → Reminders & email hours → Agreements); when
  it is blank, to the owner email in Genius Appointments settings → Owner.

### Alarm Monitoring email hours
Alarm Monitoring → Settings → Reminders & email hours → *Email hours*: a
window per weekday (same shape as the Genius Appointments send windows), in
the shared timezone (Genius Appointments settings → Sending schedule). They
only hold the scheduled reminder emails: upcoming payment, card expiring,
payment-setup nudges, failed-payment reminders, monitoring-setup reminders
and signing reminders, plus the daily staff alert about a portal
cancellation nobody has finished. Their workers run hourly (at :23; signing
reminders at :41), so a reminder that falls due outside the hours waits for
the first run inside them; an upcoming-payment reminder whose charge happens
before then is skipped. Emails triggered by an action or event are not held
by these hours (while Resend is not configured they wait or are not sent, as
above).
On upgrade the hours are copied once from the current Genius Appointments
send windows (boot log: `[migration] alarm email hours: copied from the
appointment send windows`); a week with no day on is copied as 09:00–18:00
every day, the hours those reminders fell back to. After that the two are
independent. Alarm Monitoring managers edit them: each day that is on needs
a start before its end (stored as 24-hour `HH:MM`), and at least one day must stay on
(`Setting.alarm.sendWindows`, `PATCH /api/settings/alarm { sendWindows }`).

### Other server changes in this release
- Unexpected server errors answer `{ "error": "server_error" }`; the details
  are in the server log as `[api error]` lines (`logs\server.err.log`).
- `X-Forwarded-For` is trusted only from loopback and private-network
  proxies: keep Caddy proxying to `localhost:4000` on the same machine.
  Listening on 127.0.0.1 only is recommended (`-ListenHost 127.0.0.1` with
  `deploy.ps1` / `start-server.ps1`, `HOST=127.0.0.1` elsewhere).
- Repeated slashes in a request path are collapsed (`//api//lots` is
  `/api/lots`), so they cannot slip past a guard.

## How messages are paced (anti-junk)
When you bulk send or the scheduler enqueues reminders, each message gets a
`sendAfter` timestamp staggered by `random(pacing.minSec..maxSec)` seconds
from the previous one (Settings → Sending schedule; default 30–120 s). Pacing
is one global line: a new batch starts after whatever is already queued, and
email + SMS + the hourly reminders all chain on the same line. A worker
drains the outbox every 10 s.

## Send windows and the timezone
Send windows ("09:00–21:00", per weekday) are wall-clock times in **one
explicit IANA timezone** — Settings → Sending schedule → Timezone. The server's
own clock never matters: a 9 AM window means 9 AM in Toronto whether the box
runs in UTC, Pacific, or anywhere else. Every queued message is planned into
the window *when it is queued*, so the Queue tab shows the real send time
immediately; the worker only re-checks at send time. Saving the schedule
(windows, pacing, or timezone) re-plans everything still queued, and the first
boot after this change pins the zone (Aria's zone, else `America/New_York`) and
re-plans the existing queue once.

## The lot is the unit of sending
A send is one lot × one channel × one round. One "Send" queues, per lot, a
single email to every buyer on the lot — the first buyer on **To**, the
co-buyer (and any third buyer) **CC'd** — whose greeting renders as "Hi Jane
and John," (`{{buyer.firstName}}` and `{{buyer.name}}` list every buyer on a
per-lot email), and one text per buyer phone; the texts go out together in
the same pacing slot. Every Outbox / MessageLog row carries a
`sendGroup`, and the Queue, the Board's queued badge and comms icons, and the
Dashboard's sent counts all count sends, not recipients. Settings → Sending
schedule → "Send one email per lot" can be switched off to send a separate
personalised email per buyer; either way the lot still counts as one send and
uses one reminder. The Aria call-time outreach follows the same rule.

## How emails look in the inbox
- **Sender name.** Genius Appointments settings → Email (SMTP) → *Sender
  name* is the name shown next to the `SMTP_FROM` address (default **Mariyam
  Amir - Treasure Hill**, so inboxes no longer show the bare mailbox name).
  Blank uses the name in `SMTP_FROM`, if it has one. Alarm Monitoring email
  has its own sender (see
  [Email: which module sends through what](#email-which-module-sends-through-what)).
- **Blue links.** Every link gets an inline blue (`#0000EE`) unless it sets
  its own colour, so links stay blue after they are clicked instead of
  turning purple; editor `rgb()` colours are sent as hex for Outlook.
- **Plain-text part.** Built from the HTML when the template has no plain
  text of its own: paragraphs, bullets, links spelled out, entities decoded
  (`server/src/services/emailFormat.js`).
- **Genius appointment email.** The template editor's *Insert Genius
  appointment email* button drops in the letter as plain paragraphs and
  lists (`server/src/services/emailPresets.js`). Bodies with tables or styled
  blocks open in the HTML tab, because the rich-text editor rewrites them (a
  table becomes one row of side-by-side cells). On boot, the old table-built
  copy of that email is replaced in place (window security films out, EV
  chargers in, its Calendly link kept) and anything already queued from it is
  re-rendered.

## The Queue tab
`/queue` lists every email and text waiting in the outbox (one row per lot
send, with all of its recipients) and every Aria call waiting in the call
queue, in the order they will happen, grouped by day, with times in the
schedule timezone. Per send: **Send now** (skips the window, pacing and
reminder holds; only "Pause sending" still stops it) and **Cancel**;
bulk cancel; **Re-plan queue**; pause/resume sending (Genius Appointments
managers). Rows expand to the full
rendered message. The old History page is folded into Activity (`/history`
redirects), which now filters by channel, replies received, failed sends, and
status changes.

## Tests
```bash
npm test            # pure-function suites: Calendly matching, send-window timezone math, per-lot rendering, ElevenLabs helpers, Google reviews (matcher, windows, SerpApi, deck), email formatting (sender, To/CC, links, plain text, Genius preset), monitoring contracts (below)
npm run test:contracts -w server   # just the monitoring-contract suites
```
The monitoring-contract suites (`server/src/services/__tests__/contract*.test.js`,
run by `runContracts.js`, no database and no network) cover pricing and HST,
the status derivation and action guards, staff/portal auth isolation,
webhook signatures (Stripe `constructEvent`, DocuSign HMAC rotation), signer
routing and the package radio group, the agreement PDF and its anchors,
DocuSign envelope sync, Stripe checkout/webhook/reconcile flows against a fake
client (basil and legacy shapes), portal tokens and lockout, the portal
routes, reminder scheduling across Toronto DST, contract emails and the
metrics/CSV. Users, roles and modules have their own suites:
`contractAccess.test.js` (access rules, the guards, the 30-second user
cache, the real `index.js` mount table, the user migration, lot / dashboard /
activity filtering), `contractUsers.test.js` (the Users and sign-in routes),
`contractSettingsModules.test.js` (settings split per module, manager
guards, each test endpoint on its own provider), `contractResend.test.js`
(Resend payloads and the per-module email routing, no fallback) and
`contractModuleWrites.test.js` (writes that cross modules: an import revert
keeps lots with a contract, *save to the lot* needs Genius Appointments
access). `contractDocs.test.js` checks the docs against the code: this
README and the runbook list every Stripe webhook event the app handles,
both give the DocuSign check timing the poller really uses, and
`.env.example` lists every variable the server reads. `contractStripeWebhookCheck.test.js`
covers the webhook check in Stripe *Test connection*. A new
`contract*.test.js` file is picked up automatically.

## How the sheet diff works
- **Key** = `(project, lotNumber)`.
- On re-upload, existing lots are **skipped** by default; tick *Update existing
  lots on commit* to overwrite their address / buyers / status instead (the
  previous values are snapshotted so the import can be reverted).
- New lots are inserted with their buyers.
- Unknown project names create a new Project; the commit asks for a
  **marketing name** for each new project first (Aria speaks it on calls).
- The UI shows a preview (`created / skipped / warnings`) before you commit,
  and every import can be reverted from the history table. A revert deletes
  the lots the import created, except a lot that has an Alarm Monitoring
  contract (even a draft): like *Delete*, it keeps that lot, its queued sends
  and its project as the contract's record, and says how many it kept.

## Calendly
Three ways to stay in sync:
1. **Webhook** (`POST /api/webhooks/calendly`) — point Calendly at your URL
   with the shared secret in `.env`. Handles both `invitee.created` (→ lot
   `scheduled`) and `invitee.canceled` (→ lot reverts to `contacted` and the
   appointment card is cleared, so reminders resume).
2. **Poll** — a cron job every 30 min pulls scheduled events for the owner URI
   (Settings → Owner, or `CALENDLY_USER_URI`), matches invitee emails to lot
   buyers, and flips matched lots to `scheduled`. Past appointments are reaped
   to `completed` by a separate 15-min worker. The poll never overrides a
   `completed` or `opted_out` lot. If the same email shows up in multiple active
   events, the lot is flagged with a warning on the Dashboard.
   **Every booking shows on the Calendly page.** *Unmatched* is the manual
   queue; *Matched* lists every booking tied to a lot (by email, typed
   project/lot, name, or by hand), newest first, with a note when the lot
   didn't take that booking. When a buyer holds several bookings the lot
   follows the next one coming up (not simply the first Calendly lists), and
   a **completed** lot is reopened to `scheduled` only for a new appointment
   booked after the last one ended — past events and older duplicates never
   reopen it. Opted-out lots are never changed.
3. **Reconcile / backfill** — `npm run reconcile:calendly` (from `server/`)
   sweeps a wide window (default ±12 months) to catch appointments booked while
   the server was down or before Calendly was wired up. It sets upcoming matches
   to `scheduled` and already-passed ones to `completed`, and queues unmatched
   invitees for manual mapping. Use `-- --dry-run` to preview, `-- --months=N`
   / `-- --future-months=N` to widen the window.

## Voice calls with Aria (ElevenLabs)

Every lot with a buyer phone number gets a **📞 Call** button — on the Board
rows and on the lot page. Clicking it dials the buyer with **Aria**, an
ElevenLabs Conversational AI agent, who introduces the project, offers open
Calendly times, and can **book the appointment right on the call**.

**What you get per call** (on the lot page, filled in automatically when the
call ends):
- **Outcome** (completed / voicemail / no answer / failed) and **duration**
- **Summary** and full **transcript**
- **Recording** playback (streamed through the server so the ElevenLabs API
  key never reaches the browser)

**How it flows**
1. `POST /api/lots/:id/call` dispatches through
   `/convai/twilio/outbound-call` (ElevenLabs runs the Twilio leg). We pass the
   buyer, project, and the next few open Calendly slots as dynamic variables,
   and tag the conversation `user_id: lot_<id>`.
2. **During** the call Aria calls two server tools:
   - `POST /api/aria/tools/availability` → real open slots from Calendly's
     `event_type_available_times`.
   - `POST /api/aria/tools/book` → books the slot directly on Calendly
     (Create Event Invitee), stores the event on the lot, flips it to
     **scheduled** and cancels its queued messages. Calendly emails the
     invite; the app sends nothing extra at booking time.
   Both are public (ElevenLabs calls them directly) and guarded by the
   `x-aria-secret` header (`ARIA_TOOL_SECRET`).
3. **After** the call ElevenLabs POSTs `/api/webhooks/elevenlabs`
   (HMAC-verified with `ELEVENLABS_WEBHOOK_SECRET`, idempotent per
   `conversation_id`) with the transcript, summary, duration, and recording.

**Booking + Calendly, honestly:** Calendly's API can't create a confirmed
event server-side, so "booked on the call" means the lot is marked
`scheduled` immediately *and* the homeowner is sent the scheduling link for
that slot. When they tap it and finish on Calendly, the existing webhook/poll
reconciles the lot against the real event (`calendlyEventUri` gets filled in).
Aria-held slots keep an empty `calendlyEventUri`, so the cancellation handler
(which keys off the event URI) never disturbs them. A stuck-call janitor
force-fails any call left "calling" for 30 min (dropped webhook safety net).

**Availability, and why it used to time out:** Calendly's
`event_type_available_times` endpoint only accepts a 7-day window, so a
60-day horizon is up to nine requests. Reading them one after another is what
made the agent's first `get_availability` call hit ElevenLabs' ~20 s tool
timeout while the retry succeeded. Now:

- Windows are read **five at a time**, so 60 days is two round trips even when
  the next opening is weeks out.
- The Calendly reads run under a **time budget** (6 s for the in-call tool, 3 s
  for the pre-call fetch), and the whole tool response is capped by a **hard
  9 s deadline** covering everything else too (database, DNS, TLS). It answers
  with the soonest slots it has rather than making the agent wait.
- Results are **cached stale-while-revalidate**: served instantly for 10
  minutes, refreshed in the background once older than 90 s. Dispatching a call
  primes the cache, so the mid-call tool hit is normally a cache hit.
- If Calendly fails or is too slow, the **last times we read** are offered
  rather than an error — `book_appointment` re-validates with Calendly, and a
  slot taken in the meantime is already handled.

Each lookup logs one line (`[calendly] availability: 412 ms, 5 window(s), 3
slot(s)`) so a slow call can be diagnosed from the server log. If the tool
still times out, check the tool's own **response timeout** on the ElevenLabs
agent — it should be comfortably above 10 seconds.

**Setup** (Settings → *Aria voice calling*, plus `.env`):
- `.env`: `ELEVENLABS_API_KEY`, `ELEVENLABS_AGENT_ID`,
  `ELEVENLABS_AGENT_PHONE_NUMBER_ID`, `ELEVENLABS_WEBHOOK_SECRET`,
  `ARIA_TOOL_SECRET` (and a `CALENDLY_EVENT_TYPE_URI` fallback).
- Settings UI: the Calendly **event type URI** Aria books, the timezone used
  to speak times, and optional first-message / system-prompt overrides. The
  card also shows the exact webhook + tool URLs to paste into the ElevenLabs
  agent, and a **Preview availability** button to sanity-check the wiring.
- On the ElevenLabs agent, point the post-call webhook at
  `/api/webhooks/elevenlabs`, and add two server tools pointing at the
  `/api/aria/tools/*` URLs (sending the `x-aria-secret` header). The tool the
  agent uses to book takes `lot_id`, `start_time`, and optional
  `buyer_name` / `buyer_email`.

**If Aria doesn't say your first message / ignores your prompt:** ElevenLabs
disables overrides by default. The agent's *Security* tab must allow the
"First message" and "System prompt" overrides, otherwise the ones set in
Settings → Aria are refused or ignored and the agent opens with its
dashboard default. Settings → Aria reads those toggles from the agent and
shows them (with an *Enable on the agent* button), and *Preview what Aria
will say* renders the first message + prompt for a real lot and flags any
placeholder that would be spoken literally. Placeholders can be written as
`{{first_name}}` or `{first_name}`; they are filled in server-side before the
call. *Use recommended* next to each field inserts a prompt written for Eleven
v3 Conversational (tone rules, a limited `[slow]` / `[excited]` tag policy, no
filler sounds, times in words) that you can edit before saving. Each call records the opening line it was given (lot page → Call with
Aria), and a call ElevenLabs refuses now fails loudly instead of sitting in
"calling".

Everything degrades gracefully: with no ElevenLabs keys the Call button is
disabled and the rest of the app is unaffected.

## Google reviews (the Reviews tab)

`/reviews` replaces the hand-built weekly "Genius Google Reviews" deck. It
keeps every review on the Treasure Hill Google listing — Genius-related or
not — credits each one to the reps it mentions, and shows the same numbers
the deck reports, live: Genius reviews this week / five-star / all time, the
listing's own total and rating, a 12-week trend, per-rep mentions and
averages, and the week's review log. **Download deck (.pptx)** builds the
deck (cover → Key Metrics → Technician Performance Highlights → All-Time
Technician Review → Customer Review Log) for whatever window is shown;
**Export Excel** writes a workbook with the summary, the reps, the window's
log and every stored review.

**Where the reviews come from.** SerpApi's Google Maps Reviews engine reads
the public listing (no Google Business Profile approval needed). Paste the
key under *Reviews → Setup* (stored in Settings, never echoed back) or set
`SERPAPI_KEY` in `.env` as the headless fallback; *Test connection* checks
the key against SerpApi's free account endpoint and shows the searches
left. `GOOGLE_PLACE_ID` / the Setup place_id default to the *Treasure Hill -
Corporate* listing. Each page of 20 reviews is one SerpApi search: the
first read of the whole listing is ~40 searches, a routine sync 1–3. A
worker runs an incremental sync every *Auto-sync* hours (default 12) and a
full re-read every *Full re-read* days (default 30, catches edits to old
reviews); Setup shows the monthly search budget those settings imply, and
*Sync now* / *Full resync now* run on demand. A failed sync keeps the last
good data and says why on the page. Reviews can also be imported from JSON
(a manual export, or the Python tool's fixture shape).

Two Google quirks shape the sync. Google's *newest first* feed only exposes
a few dozen of the latest reviews, so a full read pages through the listing
in Google's default *most relevant* order instead (verified: 771 reviews in
40 searches), and newest-first is used only for the incremental check
(stopping at the last review already stored); if that feed runs out before
getting there, the sync re-reads the whole listing. SerpApi's paginated
requests also fail intermittently, so a page that ends the feed while the
store is still far below the listing's own count is re-fetched (bypassing
SerpApi's one-hour cache) up to twice before it is believed. When a full
read still comes back short, the page keeps saying so ("Incomplete: 315 of
the listing's 770 reviews are stored…") until a complete read lands, and the
worker retries the full read once a day ahead of the normal cadence — never
more often, since a full read is ~40 searches.

**Possibly Genius.** Reviews that name no rep and never say Genius but
mention smart-home work ("google home", "cameras", "wifi", "doorbell", …:
*Reps & matching → hint words*) are flagged *possibly Genius* and listed
under that filter, so the ones that were Genius jobs can be mapped to a rep
by hand. Hint words never tag a review on their own.

**Matching.** A review is credited to a rep when its text contains the
rep's name or one of their nicknames (*Reps & matching*: whole words only,
any case, multi-word aliases allowed, e.g. `syed salman`), and it is
Genius-related when it names a rep **or** uses a Genius term (`genius`,
`genious`, …). One review can credit several reps. Editing reps, aliases or
terms re-runs the matcher over every stored review; *Try a phrase* shows
what the matcher makes of a sentence. The seeded reps are Jason, Salman and
Alvee with the nicknames from the old `technicians.json`.

**Mapping by hand.** *Map to a rep* / *Edit mapping* on any review — Genius
or not — credits it to exactly the reps you pick (or nobody), optionally
forces the Genius flag on or off, and keeps a note. Manual mappings win
over the matcher and survive every sync and re-match; *Reset to automatic*
drops them. *Needs mapping* lists Genius-related reviews the matcher could
not credit; *Mapped by hand* lists the overrides. The stats, deck and
export all use the effective (manual-first) classification.

Week boundaries ("Monday of the current week through today", past weeks
Monday–Sunday) and every date use the sending-schedule timezone from
Settings. A review counts for the date it was last edited, like the manual
log did with "Edited 5 days ago" reviews.

## What's new in Alarm Monitoring v3

For staff and homeowners. The design and the rules behind each item:
`docs/clients-portal-design.md`. To deploy it, follow
[After you deploy this update](docs/vps-deploy-runbook.md#after-you-deploy-this-update)
in the runbook.

- **Custom clients.** Monitor a home that is not a builder lot: Contracts →
  *New contract* → *Custom client*, or Clients → *New client*. It is
  monitoring only: no equipment terms and no install defaults.
- **Plan offers.** Choose which plans each client sees, give one client
  their own price, or add a one-off plan. *Plans and pricing* can now hold
  up to 12 plans.
- **The new agreement.** Plain-language terms written for Ontario consumer
  law, with the statutory statement for agreements made in person. The owner
  publishes it in Settings → *Agreement & legal* after a lawyer reviews it.
  Custom clients need it.
- **Signing links from the app.** Each client gets their own signing email
  from us, in signing order. They review the agreement first, and can ask
  for a correction or decline. Agreements made in person also carry the
  company's countersignature.
- **Cancel with the right refund.** Staff choose when the service ends and
  what is refunded. The app refuses a choice below what the agreement or the
  law requires, unless staff record why. The client gets one cancellation
  email.
- **Homeowners can cancel online.** Portal → Help → *Cancel my service*.
  Staff finish it in the Cancel dialog.
- **Start again.** A cancelled, declined or withdrawn agreement becomes a new
  draft. The account number moves to it; for the same household the saved
  card, contacts and codes can come along too.
- **Monitoring setup.** After signing, homeowners enter their emergency
  contacts, disarm phrase, duress word and, where we hold them, keypad PINs
  in the portal. Staff can enter them too. Codes never go into DocuSign or
  any email.
- **A bigger portal.** Overview, Setup, Billing, Documents, Help and Profile,
  made for phones. Homeowners can send us a message, update their phone,
  download their documents and a proof-of-monitoring letter.
- **Monitoring live.** Staff record the day monitoring starts. The client
  gets an email, and the proof letter and the 30-day start rule use that day.
- **New emails.** Signing request and reminders, setup reminders, "we
  received your setup", "confirm your payment", agreement withdrawn, cancel
  request received, monitoring started and security notices, all in the
  branded layout.
- **New PDFs.** A redesigned welcome packet and code sheet, and the
  proof-of-monitoring letter. A see-through logo that would be hard to see
  on the dark header gets a white plate by itself.
- **DocuSign checks.** Every 5 minutes, each agreement at most once every 15
  minutes (DocuSign's limit). With DocuSign Connect on, a signature shows up
  at once. The ↻ button says when the next check is.
- **Stripe test.** *Test connection* also checks the Stripe webhook endpoint
  and names every event it does not send yet.
- **Privacy.** Views of contacts and codes are logged, and each staff member
  can open codes or code sheets 30 times an hour. Contacts are masked on the
  contract page once an agreement is signed, and contacts and codes are
  deleted 30 days after an agreement ends.

## Monitoring contracts (alarm monitoring + homeowner portal)

Genius sells the alarm system on the APS addendum ($980, billed there) plus
**monthly monitoring**: *Basic* $24.99 or *Smart* $32.99, with 13% HST added
on top ($28.24 / $37.28 a month) — those are the defaults; plans, prices
and the tax rate are editable in Alarm Monitoring → Settings → Plans and
pricing. This feature tracks each monitoring contract from the home closing
(or, for a custom client, from the first draft) to the monthly payments.

### How it works
1. **Close the lot.** On the lot page, *Alarm monitoring → Mark closed*
   records `Lot.closing` (a flag and date, deliberately **not** a lot status,
   so the appointment workers and outbox are unaffected). The card shows
   with Alarm Monitoring access, and Alarm Monitoring staff can mark a lot
   closed, change its closing date or reopen it without Genius Appointments
   access (the one lot change they may make). A lot can't be reopened once
   its current contract is past draft (unless it was declined or voided), and
   a lot with any contract can't be deleted (a draft can be deleted first;
   every other contract is kept as a record).
2. **Prepare and send the agreement.** *Prepare agreement* prefills the
   purchasers from the lot's buyers; a custom client starts from Contracts →
   *New contract* → *Custom client*. The send dialog sets the plans this
   client is offered. The app generates the agreement PDF itself (pdfkit,
   `services/contracts/agreementPdf.js`; the terms text comes from the
   editable `agreement` template in Alarm Monitoring → Settings → Emails and
   documents, and `termsVersion` is stamped on each contract). The new
   agreement is used once the owner publishes it in *Agreement & legal*,
   after a lawyer has reviewed it. Until then lot clients are sent the
   agreement you have today, and custom clients cannot be sent one or
   recorded on paper. DocuSign tabs are placed on the PDF with white anchor
   strings. Signing modes:
   - **Remote** (default): this app emails each signer their own signing
     link, in signing order (Settings → *Signing*; DocuSign emails them
     instead when chosen there, or while Resend is not set up). The first
     signer chooses one of the offered plans in a required radio group (with
     one plan there is no choice); co-buyers sign after.
   - **In person**: *Sign now* opens embedded signing on a tablet; DocuSign
     returns to `/contracts/:id/signing-return`, which hands off to the next
     purchaser and then to the staff member who countersigns.
   - **Paper**: upload a signed PDF with the plan, the signed date and the
     agreement details (older or offline contracts), so every contract can
     be tracked.
3. **Signing completes.** DocuSign Connect (at once, when it is set up) or
   the status checks (every 5 minutes, each agreement at most once every 15
   minutes, DocuSign's limit) call the single sync path
   `envelopeSync.applyEnvelopeStatus`. On completion the app reads the plan
   from the tabs (no plan → *needs attention*, staff set it with an audit
   note), stores the signed PDF and certificate in Mongo with their sha256,
   creates a portal account per signer email and sends the welcome email
   with the signed PDF attached and a one-time set-password link.
4. **Payment.** The homeowner logs in at `/portal` and pays through hosted
   Stripe Checkout (a subscription, with the tax rate from *Plans and
   pricing*: 13% HST by default). The first charge is that day; renewals
   follow monthly on the same date. Cards are updated through the Stripe
   billing portal (portal Billing → *Update card*); when the card cannot be
   changed online (Stripe off, or a Stripe customer another household also
   uses), the Billing page says to call us instead. Emails always link to
   our portal, never to a Checkout URL (those expire).
5. **Billing mirror.** Stripe webhooks (and a nightly/hourly reconciler)
   re-fetch each object from Stripe and mirror it: one `ContractPayment` per
   invoice, aggregates (paid, missed, consecutive missed, totals) recomputed
   from those rows, and the contract status derived from envelope + billing:
   `draft → sent → awaiting_payment → active ⇄ past_due → unpaid / canceled`
   (plus `declined` / `voided`). Staff cancel from the contract page: the
   Cancel dialog sets the end (today or the end of the paid month) and the
   refund, and refuses less than the agreement or the law requires unless
   staff record why. Homeowners can cancel in the portal (Help → *Cancel my
   service*); staff finish it in the same dialog. A cancelled, declined or
   voided agreement can be started again as a new draft (*Start again*).
6. **Emails** (our own, through **Resend only** — never SMTP, never the
   Outbox; see [Email: which module sends through what](#email-which-module-sends-through-what)):
   signing request and reminders, signed copy, welcome, payment-setup nudge
   (3 days unpaid), upcoming payment (N days before the charge), receipt,
   payment failed, confirm your payment (the bank asks for it), card
   expiring, setup reminders and setup received, request received, cancel
   request received, cancelled, agreement withdrawn, monitoring started,
   security notices, password reset, and internal alerts to the *Internal
   copy* address (blank = the Genius Appointments owner email). To =
   primary purchaser, CC = co-buyers, BCC = the *Internal copy* address;
   personal emails (welcome, pay link, password reset, signing request and
   reminders, signed copy, setup reminders, security notices) go to one
   person with no copies. Toggles: global in Alarm
   Monitoring → Settings → Reminders & email hours (signing reminders under
   *Signing*, setup reminders under *Monitoring setup*; managers also get
   Reminders / Auto invoices in the Contracts page header), per contract on
   the lot card / contract page, and the homeowner's own reminder switch in
   the portal. Scheduled reminders wait for the
   [email hours](#alarm-monitoring-email-hours).

Staff views: the lot card, `/contracts` (tiles for active, MRR, collected,
missed, past due, awaiting signature/payment, average months active, charges
in the next 7 days; paid-vs-failed chart; filters; CSV export) and
`/contracts/:id` (tabs Overview, Billing, Monitoring setup, Documents and
Activity). With Alarm Monitoring access the Dashboard also shows Stripe /
DocuSign health and a monitoring row.

The portal is isolated from the staff app: its own `psid` cookie (path
`/api/portal`, JWT `aud:'portal'` signed with `PORTAL_JWT_SECRET`), and the
staff API rejects any portal token. Logins are rate-limited per IP and per
email (failed attempts only) and lock for 15 minutes after 10 failures; a
locked account answers like a wrong password, so the lock never confirms
that an email has an account. Portal POSTs accept JSON only (login CSRF).

### Environment variables
Every variable, with comments: `.env.example`. Alarm Monitoring v3 adds no
new variable; `JWT_SECRET` and `COOKIE_SECURE` do a little more (below).

| Variable | Purpose |
| --- | --- |
| `APP_URL` | Public https base URL; portal links, signing links, Checkout return URLs, the Connect webhook (`${APP_URL}/api/webhooks/docusign`) and the Stripe webhook address that *Test connection* looks for (`${APP_URL}/api/webhooks/stripe`) are built from it |
| `JWT_SECRET` | Staff sessions; also signs the homeowners' signing links (`/portal/sign`). Changing it signs everyone out and stops the signing links already sent: *Resend the signing email* on the contract gives a new one |
| `COOKIE_SECURE` | `true` in production. When it is not set at all, the portal cookie is still secure whenever `APP_URL` is https |
| `HOST` | Interface to listen on (blank = all). `deploy.ps1 -ListenHost 127.0.0.1` keeps :4000 reachable only from Caddy on the same machine (point Caddy at `127.0.0.1:4000` first); the default stays every interface |
| `PORTAL_JWT_SECRET` | Portal session secret (blank = derived from `JWT_SECRET`; must differ from it) |
| `HST_REGISTRATION_NUMBER` | Printed on receipts and reminders |
| `STRIPE_SECRET_KEY` | `sk_test_…` / `sk_live_…`; test/live mode comes from the prefix |
| `STRIPE_WEBHOOK_SECRET` | `whsec_…` for `/api/webhooks/stripe` (required in production) |
| `STRIPE_TAX_RATE_ID` | The exclusive tax rate (13% HST by default); *Sync prices to Stripe* or `npm run stripe:bootstrap -w server` finds or creates it and shows the id. Checkout is off until it is set, and until its percentage matches the rate in *Plans and pricing*: a new tax rate needs a new id |
| `STRIPE_PRICE_BASIC`, `STRIPE_PRICE_SMART` | Optional price id overrides (default: lookup keys `genius_monitoring_basic_monthly` / `genius_monitoring_smart_monthly`) |
| `STRIPE_API_VERSION` | Pinned API version; blank = the SDK's (`2025-08-27.basil`). Create the Stripe webhook endpoint on that same version — the app re-fetches every object from Stripe, so a mismatch is tolerated but not recommended |
| `STRIPE_TEST_CLOCKS` | Dev only: attach new customers to a test clock |
| `RESEND_API_KEY` | Required for Alarm Monitoring email, which goes through Resend only (never SMTP). While it or `RESEND_FROM` is blank, no Alarm Monitoring email is sent |
| `RESEND_FROM` | Required with the key: a verified sender on your Resend domain, e.g. `"Apex Surveillance <noreply@your-verified-domain>"`. Never falls back to `SMTP_FROM` |
| `APP_ENCRYPTION_KEY` | Encrypts the homeowners' panel codes at rest (≥ 32 random chars; blank = derived from `JWT_SECRET`). Set it explicitly in production and back it up: changing it makes every stored code unreadable |
| `DOCUSIGN_ENV` | `demo` or `prod` |
| `DOCUSIGN_INTEGRATION_KEY`, `DOCUSIGN_USER_ID`, `DOCUSIGN_ACCOUNT_ID` | The app, the user it acts as, and the account |
| `DOCUSIGN_PRIVATE_KEY` / `DOCUSIGN_PRIVATE_KEY_PATH` | RSA key for the JWT grant (keep the file outside the repo folder; `deploy.ps1` resets it) |
| `DOCUSIGN_CONNECT_HMAC_KEYS` | Connect HMAC secret(s), comma-separated while rotating (required in production) |
| `DOCUSIGN_REDIRECT_URI` | Redirect URI for the one-time consent link (default `${APP_URL}/settings`) |

With the Stripe or DocuSign variables blank the server still boots; those
features report *not configured* in Alarm Monitoring → Settings → Stripe
and DocuSign, and the related buttons are disabled.

### Setup runbook
**DocuSign**
1. In the DocuSign developer (demo) account, create an app (integration
   key), generate an RSA key pair, and add the redirect URI
   (`${APP_URL}/settings`, or `DOCUSIGN_REDIRECT_URI`). Copy the API username
   (user GUID) and account id. Put the private key file outside the repo.
2. Fill in the `DOCUSIGN_*` variables and restart. In *Alarm Monitoring →
   Settings → Stripe and DocuSign → Agreements (DocuSign)*, click *Grant
   consent* once (signature + impersonation), then *Test connection*.
3. Connect (instant updates, optional but recommended): in DocuSign
   *Settings → Connect → Connect Keys*, add an HMAC key and put it in
   `DOCUSIGN_CONNECT_HMAC_KEYS`, and make sure HMAC signing and
   envelope-level Connect (`eventNotification`) are enabled on the account.
   Per-envelope HMAC only works once an account HMAC key exists. The app
   adds the per-envelope listener (`${APP_URL}/api/webhooks/docusign`) only
   when `APP_URL` is https and a key is set, and only to agreements sent
   after that. Without it the status checks are the only status path: every
   5 minutes, each agreement at most once every 15 minutes (DocuSign's
   limit).
4. **One-time tab check:** send a test agreement in the demo account and
   confirm the signature, name, date and package radio tabs sit where they
   should. Their offsets are `TAB_OFFSETS` in
   `server/src/services/contracts/docusign.js`; adjust there if needed. Also
   confirm the radio group can't be skipped.
5. Go live: promote the integration key, switch `DOCUSIGN_ENV=prod` and the
   ids/keys to the production account, and grant consent again.

**Stripe**
1. Set `STRIPE_SECRET_KEY` (test key first) and click *Sync prices to Stripe*
   in Alarm Monitoring → Settings → Plans and pricing (CLI alternative:
   `npm run stripe:bootstrap -w server`). It finds or creates one product and
   monthly CAD price per configured plan (by lookup key) and the tax rate
   (exclusive), and shows the ids. Put the tax rate id in
   `STRIPE_TAX_RATE_ID` (price overrides are optional). It is safe to re-run.
   Custom plans and per-client prices need no Stripe price.
2. Add a webhook endpoint `${APP_URL}/api/webhooks/stripe` (Stripe Dashboard
   → Developers → Webhooks → *Add destination* → *Your account*, *Snapshot*
   payload) on the API version the app uses (`STRIPE_API_VERSION`, or the
   SDK's `2025-08-27.basil` when blank), for these 16 events (the app's
   `HANDLED_EVENTS` in `server/src/services/contracts/billing.js`):
   - `checkout.session.completed`
   - `checkout.session.expired`
   - `customer.subscription.created`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
   - `customer.subscription.paused`
   - `customer.subscription.resumed`
   - `invoice.finalized`
   - `invoice.paid`
   - `invoice.payment_failed`
   - `invoice.payment_action_required`
   - `invoice.voided`
   - `invoice.marked_uncollectible`
   - `charge.refunded`
   - `refund.updated`
   - `refund.failed`

   Put its signing secret in `STRIPE_WEBHOOK_SECRET`. For local dev:
   `stripe listen --forward-to localhost:4000/api/webhooks/stripe`.

   **Upgrading from v2?** Your endpoint lacks 3 of these events. Stripe
   Dashboard → Developers → Webhooks → your existing endpoint → add events:
   `invoice.payment_action_required`, `refund.updated`, `refund.failed`.
   Keep the endpoint and its signing secret. Without them refund updates
   never arrive and no "confirm your payment" email goes out.
3. **Customer Portal**: nothing to configure. The app creates its own portal
   configuration (card updates and invoice history on; cancellation and plan
   switching off, since cancelling happens in the app) and pins every
   session to it, so a change to the dashboard default can't let homeowners
   cancel in Stripe.
4. Turn **off** Stripe's own customer emails for successful payments and
   upcoming renewals (the app sends its own, so the toggles work).
5. *Subscriptions → Manage failed payments*: Smart Retries, then mark the
   subscription **unpaid** when retries run out.
6. Set the HST number in Stripe's invoice settings and in
   `HST_REGISTRATION_NUMBER`.
7. *Alarm Monitoring → Settings → Stripe and DocuSign → Payments (Stripe) →
   Test connection* checks the key, the catalog and the webhook endpoint for
   `${APP_URL}/api/webhooks/stripe`: no endpoint for that address, a
   turned-off endpoint or a missing event fails the test, and each missing
   event is named (unless the endpoint sends every event, `*`). If Stripe
   cannot list the endpoints (for example a restricted key), the test only
   warns. Checkout is blocked (and the boot log warns) whenever Stripe's
   prices or tax rate differ from the plans and tax rate configured in
   Alarm Monitoring → Settings → Plans and pricing
   (`server/src/services/contracts/pricing.js` holds only the defaults);
   *Sync prices to Stripe* brings the catalog back in line.
8. **Changing the tax rate.** Stripe never changes a tax rate's percentage,
   so a new rate needs a new tax rate in Stripe. Save the new rate in *Plans
   and pricing* (it is refused while sent or signed-but-unpaid agreements
   show the old rate; it names them), press *Sync prices to Stripe*, put the
   new tax rate id in `STRIPE_TAX_RATE_ID` and restart. Until the id matches
   the percentage, checkout is refused. Running subscriptions keep the rate
   they started with.
9. **Shared Stripe customers.** `npm run stripe:shared-customers -w server`
   lists the Stripe customers that agreements of more than one household
   use (older data). It only reads. Those clients' portal Billing page has
   no *Update card*: staff take their card changes by phone. Never delete a
   shared customer in Stripe: that cancels its subscriptions.

**Backups.** Signed agreements, certificates and the contract history now
live in MongoDB (`contractdocuments`, `alarmcontracts`, `contractevents`).
They are legal records: include the database in backups.

### Monitoring v2 (Apex Surveillance branding, templates, codes, pay link, analytics)

Design and integration contract: `docs/alarm-monitoring-v2-design.md`.
Deployment on the Windows server (`deploy.ps1` / `start-server.ps1`; Linux appendix): `docs/vps-deploy-runbook.md`.

- **Branding** (Alarm Monitoring → Settings → Branding): company name, logo (upload
  or the bundled Apex Surveillance logo at `server/src/assets/apex-logo.png`),
  phone, email, website, colours, monitoring-centre name, emergency number,
  and the *Email sender name* shown next to `RESEND_FROM`. Since v3 also the
  details the agreement prints: legal name, business address, the
  monitoring centre's 24/7 phone, office hours and, only if it is true, the
  centre's certification. Every PDF, contract email and the homeowner
  portal use it. PDFs and emails show the logo on the dark colour; a
  see-through PNG logo that would be hard to see there gets a white plate
  (check the preview). An SVG logo shows in the portal only.
- **Templates** (Alarm Monitoring → Settings → Emails and documents; editing is for managers): the
  agreement text, the welcome packet, the code sheet, the proof-of-monitoring
  letter and every contract email are editable with Handlebars placeholders (`{{homeowner.name}}`,
  `{{account.number}}`, `{{brand.phone}}`…) and, for PDFs, block tags that
  position generated content (`[[account]]`, `[[codewords]]`, `[[usercodes]]`,
  `[[calllist]]`, `[[system]]`, `[[whotocall]]`, `[[emergencybar]]`,
  `[[signoff]]`, `[[kv]]`, `[[cover]]`). Live preview, send test (through
  Resend), reset to default, version history. A placeholder the template
  does not know prints blank, so saving asks first (*Save anyway?*).
  Defaults are seeded at boot (`services/contracts/templateDefaults.js`); a
  template nobody edited moves to a new default by itself, an edited one
  shows *Update available* (the agreement only changes when it is
  published, in *Agreement & legal*).
- **Alarm account** (contract page → Alarm account card): monitoring account
  number (`AK84501`, prefix + counter), system details, installation status
  (*Connect & test* for custom clients), PIN holders, emergency call list.
  **Codes** (disarm phrase, duress word, one PIN per user, duress PIN): by
  default the homeowner sets them in the portal after signing (Settings →
  *Monitoring setup* can let the app create them instead). They are stored
  encrypted with `APP_ENCRYPTION_KEY` (`services/contracts/codes.js`),
  revealed only through an audited staff action (Alarm Monitoring staff, at
  most 30 reveals and code sheets an hour each), and printed on the **code
  sheet** PDF, made on demand and never stored. Custom clients have keypad
  PINs only when *Ask custom clients for keypad PINs* is on. The **welcome
  packet** PDF is generated from its template and emailed on activation
  (switchable).
- **Pay link**: the welcome email carries a signed "Set up your monthly
  payment" link (`services/contracts/paylink.js`, `POST /api/portal/auth/paylink`)
  that opens Stripe Checkout without a password; staff can resend it.
- **Email (Resend)** (Alarm Monitoring → Settings → Email (Resend)): status,
  sender, last check and *Test Resend*. There is no provider choice: Alarm
  Monitoring email always goes through Resend (`RESEND_API_KEY` and
  `RESEND_FROM`, both required), never SMTP.
- **Pricing** (*Plans and pricing*): plans, prices and the tax rate are
  editable; contracts keep the price snapshot they signed with; *Sync prices
  to Stripe* updates the Stripe catalog (`scripts/stripeBootstrap.js
  syncCatalog`). A plan still in use cannot be deleted (switch it off
  instead), and the tax rate cannot change while sent or signed-but-unpaid
  agreements show the old rate; both refusals name the agreements or plan.
- **Reminders** (Alarm Monitoring → Settings → Reminders & email hours): days
  before a charge, failed-payment reminder cadence and cap, payment-setup
  nudges (first / repeat / max), [email hours](#alarm-monitoring-email-hours),
  welcome packet on activation, pay link on signing, code sheet in portal,
  require-closed-lot, the default signing mode, the *Internal copy* address.
- **Clients** (`/contracts/clients`): every homeowner account with status,
  package, next charge, installation, documents and codes; *Export CSV* is
  `GET /api/contracts/clients.csv` (same filters as the page: account number,
  installation, stored documents, codes version, pay link — never a code).
- **Revenue** (`/contracts/revenue`, Alarm Monitoring managers): MRR / ARR, collected by month,
  outstanding, churn, activations, package mix, upcoming charges, aging,
  payments CSV (`GET /api/contracts/analytics`, `/payments.csv`).

## Branch
`main` is what `deploy.ps1` deploys. Alarm Monitoring v2 (pull request #54)
and users, roles and modules (pull request #55) are on `main`. Alarm
Monitoring v3 ([What's new](#whats-new-in-alarm-monitoring-v3)) lives on
`claude/relaxed-wright-y0ug2b` until its pull request is merged; after the
deploy, follow
[After you deploy this update](docs/vps-deploy-runbook.md#after-you-deploy-this-update).
