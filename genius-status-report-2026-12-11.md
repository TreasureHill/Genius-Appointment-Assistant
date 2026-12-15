# Genius Appointment Assistant: what is merged, what is not, and what is deployed

Audit date: 11 December 2026. Repository: TreasureHill/Genius-Appointment-Assistant, default branch `main` at commit 40de298 (merge of PR #51, 19 Oct 2026). This report is committed on the audit branch `claude/relaxed-wright-y0ug2b` only; it is not part of the application.

Method: every file on `main` and on each unmerged branch was read by 19 independent reviewer agents, then a critic cross-checked the inventory against every route, worker, client route and Settings field in the code (101 endpoints, 18 client routes, 9 background jobs, 44 Settings controls: nothing missing). Branch claims were adversarially re-verified against the code and the GitHub API. I ran the unit tests myself on `main` and on every unmerged branch that has tests.

---

## 1. Bottom line

- **Merged = `main`.** All 51 closed pull requests are merged. Twelve of the twenty remote branches are fully contained in `main` and can be deleted.
- **Deployed = whatever `main` was the last time someone ran `deploy.ps1` on the Windows server.** There is no CI/CD, no GitHub deployment, release or tag. The production box cannot be observed from here, so `main` is treated as the deployed baseline. `main` has not changed since 19 Oct 2026, and its full test suite passes.
- **Not merged: seven branches.** One is an open pull request (PR #52, alarm monitoring contracts with DocuSign and Stripe, 21k lines, no reviewer). Four carry real work that was never opened as a PR (unified inbox with Claude drafting, Reviews full-read fixes, a Calendly booking bug fix for Aria, a "Send anyway" override). Two are superseded and can be closed.
- **Two unmerged items fix live problems on `main`:** Aria's phone bookings onto an in-person Calendly event type fail because `main` reads the wrong Calendly field, and the Reviews worker on `main` can re-run a 40-search full read every 15 minutes while the review store is incomplete.

---

## 2. How this app is deployed

There is exactly one deployment path, the PowerShell script `deploy.ps1`, run as Administrator on the Windows production machine. It does, in order:

1. `git fetch`, `git checkout main`, `git reset --hard origin/main` (local edits on the box are discarded).
2. `npm install --include=dev` at the workspace root.
3. `npm run build` (Vite builds the React client into `client/dist`).
4. Kills whatever process listens on port 4000, rolls `logs/server.log` to `.prev`.
5. Starts `npm start` detached with `NODE_ENV=production` and `PORT=4000`.
6. Polls `GET /api/health` for up to 15 seconds. A failure is only a warning: "Deploy complete" prints even if the server never came up.
7. Makes sure Caddy (ports 80/443, reverse proxy) is running and reloads `C:\caddy\Caddyfile`.

Consequences:

- Nothing on a feature branch can reach production until it is merged to `main`.
- There is no database backup, migration or rollback step. Boot-time migrations in `seedBoot.js` run on every start.
- `deploy.ps1` does not run tests. The seven `npm test` suites are plain Node scripts, not a CI gate.
- Whether the box is currently on 40de298 or an older `main` depends on when the script was last run. Someone with access to the server can check with `git -C <repo> rev-parse HEAD` or by looking at `logs/server.log`.

---

## 3. Everything that is merged (what `main` has)

Stack: Express 4 + Mongoose 8 (CommonJS) server, React 18 + Vite 5 client, npm workspaces. Node 20+. MongoDB. Integrations: SMTP (nodemailer), Twilio SMS, Calendly API v2, ElevenLabs conversational AI ("Aria"), SerpApi (Google reviews), SheetJS (xlsx), pptxgenjs, Handlebars.

### 3.1 Access and security

- Single admin login (username + password, bcrypt). Seeded once at first boot from `ADMIN_USER` / `ADMIN_PASS` (defaults `admin` / `changeme`). Only role is `admin`; no role checks anywhere.
- 7-day JWT in an httpOnly `sid` cookie (SameSite=Lax, Secure only when `COOKIE_SECURE=true`). Bearer header also accepted for scripts. Logout clears the cookie.
- Login rate limit: 20 attempts per 15 minutes per IP. No `trust proxy`, so behind Caddy all users share one bucket.
- Every `/api/*` route needs a login except `/api/health`, `/api/auth/*`, `/api/webhooks/*` and `/api/aria/*` (the last two use shared secrets / HMAC instead).
- CORS reflects any origin with credentials. JWT secret falls back to an insecure default when unset.
- Danger zone: `POST /api/admin/wipe` with the exact phrase `WIPE EVERYTHING` deletes all projects, lots, outbox rows, message logs, import batches and Calendly ledger rows. Keeps templates, settings, users, lot events, call-queue items and reviews. Any logged-in user can call it.

### 3.2 Dashboard (`/`)

- Provider health strip: Email (SMTP), SMS (Twilio), Aria calls, Calendly, each connected / disconnected with a reason, plus Sending running/paused, send-window open/closed/next opening, reminders paused flag, last Calendly sync.
- Lot counts by status (pending, contacted, scheduled, completed, opted out).
- "Waiting to go out" tiles: emails & texts queued (next send time), calls queued, failed sends. Each links to the Queue or Activity.
- Sent volume tiles for 24h and 7d: emails, texts, Aria calls, replies received, Calendly matches. Counted per lot-send, not per recipient.
- Recent failed sends table (last 15), bounced-recipient lots table, unmatched Calendly bookings panel (count + 10 most recent), live Calendly double-booking warnings (upcoming only).
- Per-project breakdown with a stacked status-mix bar.
- Recent activity list, 10 per page, sharing the Activity page's expandable rows.

### 3.3 Board (`/board`)

- Multi-project filter (searchable multi-select, select all / clear), remembered in the URL and in localStorage; deep links from project pages.
- Status tiles as filters, free-text search over lot number, address and all buyer fields, client-side pagination (25/50/100/200 per page, default 50).
- Table: Project (when several selected), Lot # (link), Address, Buyer, Co-buyer, Third buyer (name, email · phone, opted-out badge), Status with inline dropdown and an "N queued" badge linking to the Queue, Reminders "sent / max", Comms icons (email, SMS, call, Calendly), Last contact, actions.
- Tri-state select-all. Bulk actions: **Send to all pending (N)**, **Send to N selected**, **Call N selected** (Aria queue), **Delete N selected**.
- Send result banner: which templates fired, how many messages across how many lots, every skip reason in plain words, exact first/last send time in the schedule timezone, send-window-closed note, "Open the queue" link.
- Optimistic update after sending plus a 60-second refresh burst.
- Aria call-queue banner ("calling Lot X…", N waiting, up next, Clear queue) with 5-second polling while active.
- Per-row **Call** button (Aria calls one lot now), **Delete**, and an **Add lot** modal (project, lot #, status, address, up to three buyers, notes).
- Empty states, load-error banner, and a "How sending works" explainer.

### 3.4 Lot page (`/lots/:id`)

- Header with project back-link, lot number, status badge, address.
- Bounce alert ("Recipient address rejected N times", last error, Clear button).
- Calendly appointment card: event name, matched buyer badge, when, invitee, location, status, Reschedule / Cancel links, event URI, last synced.
- "Call with Aria" card: status badge (calling / completed / voicemail / no answer / failed), "booked on call" badge, buyer picker when several buyers are callable, Call now button, the exact opening line and prompt override that was sent. After the call: outcome, duration, summary, in-page recording player (streamed through the server so the API key never reaches the browser), collapsible transcript. Polls for the result every 5 s for 3 minutes.
- Lot editor: lot #, address, status, three buyer rows (name, email, phone, opted-out), notes. Quick buttons: Mark scheduled, Mark opted out, Reset to pending. Delete lot.
- "Send a message": pick any email or SMS template and queue a one-off send to this lot (jumps to "now" inside the send window instead of behind the global queue). Shows reminders used of max and the send-window status.
- "Waiting to go out": this lot's queued sends, one row per send (recipients, To/CC, message preview, template, reminder #), with per-row Send now and Cancel.
- Activity timeline merging every email, SMS, Calendly event, Aria call and status change, with actor labels (You, Sender, Auto-complete, Calendly sync, Calendly mapping, Aria, System).

### 3.5 Projects (`/projects`, `/projects/:id`)

- Projects list with lot counts by status and a per-project reminders Pause / Resume toggle. Create project (unique name) inline.
- Project page: edit name, **marketing name** (the customer-facing name Aria speaks as `{project_name}`), description; download this project's lots as .xlsx; delete (refused while lots remain); pick the project's **default email and SMS templates** (override the system defaults); pause / resume this project's reminders.
- Note: reminder interval, max reminders, pacing, send windows and timezone are **global** (Settings). Projects cannot override them. The README and `.env.example` wrongly say they can.

### 3.6 Templates and email rendering (`/templates`)

- Templates list (name, type, subject, "default reminder" star, updated). Editor: name, type (locked after creation), "Use as default reminder" (at most one per channel), subject, HTML body, plain-text fallback; SMS body with character / segment counter.
- Email editor: Rich text (Quill: headings, bold/italic/underline/strike, colours, lists, link, image, alignment, clean) and raw HTML tabs; table-based bodies open in HTML mode with a warning. Buttons: **Insert Genius appointment email** (the Treasure Hill Genius letter preset from the server) and **Insert sample HTML**.
- Live client-side preview with sample data (sandboxed iframe for email, phone bubble for SMS). **Server preview** renders with the real engine against a real lot or a synthetic couple. **Send test** email/SMS from the editor (subject prefixed `[TEST]`, not logged, does not count as a reminder).
- Variable cheat-sheet: `buyer.*`, `coBuyer.*`, `thirdBuyer.*`, `primaryBuyer.*`, `buyersDisplay`, `buyersFirstDisplay`, `lot.number/address/status`, `project.name/description`, `owner.name/email/phone/calendlyUrl` (`rep.*` is a legacy alias of owner). `project.marketingName` is not exposed to templates.
- Rendering: Handlebars with caching, HTML-escaped output, `[template error: …]` inline instead of failing a send, rich-text clean-up inside `{{ }}`. Shared per-lot emails join buyer names ("Hi Jane and John,"), first buyer on To, others CC.
- Inbox appearance: links forced blue (#0000EE) unless they set their own colour, `rgb()` colours rewritten to hex for Outlook, a hidden per-send token so Gmail never hides the signature behind "•••", a plain-text part generated from the HTML, optional High-importance headers, and a configurable sender display name (default "Mariyam Amir - Treasure Hill").
- Deleting a template clears any project or system default that pointed at it.

### 3.7 Sending engine: outbox, pacing, send windows, reminders

- **The lot is the unit of sending.** One send = one lot × one channel × one round. One email per lot addressed to every buyer (toggle: one per buyer instead); texts always one per phone, sent together. All rows of a send share a send-group id so Queue, Board and Dashboard count sends, not recipients.
- **Outbox** rows carry the fully rendered message, planned send time, status (pending / sending / sent / failed / cancelled), attempts, reminder flag/index, recipients, send-now flag.
- **Pacing**: a random 30–120 s gap (configurable) between consecutive sends, drawn per send. One global pacing line: new batches start after the current queue tail so two clicks or a batch plus the hourly reminders never blast together.
- **Send windows**: per weekday enabled + start/end, written in one explicit IANA timezone (Settings → Sending schedule; inherits Aria's zone, then America/New_York). Planned at queue time and re-checked at send time; outside the window a row moves to the next opening (14-day scan). Windows may wrap past midnight. DST-safe.
- **Reminders**: hourly scheduler picks lots in status `contacted` (never `pending`), under the cap, last contacted ≥ `reminderIntervalDays` (default 14) ago, not in a paused project, with no reminder already queued. Uses each project's default templates (project → Settings → flagged default). Max reminders per lot default 3; email + SMS in one round count as one. The cap is enforced on every send, manual or automatic.
- **Stop statuses**: moving a lot to scheduled, completed or opted out cancels its pending rows; the sender re-checks at send time and drops opted-out or removed recipients.
- **Sender worker**: every 10 s, up to 20 due rows, atomic claim. Success: outbox → sent, MessageLog row, lot `lastContactedAt`/`nextReminderAt`, pending lot → contacted with an audit event. Failure: row → failed, no automatic retry; bad-address errors (SMTP 550/553/554, Twilio 21211/21614, phrases) bump the lot's bounce counter.
- Pauses: global **Pause sending** (stops everything, even Send now), global **Pause reminders**, and per-project reminder pause (hold reminder rows while manual sends continue).
- Re-plan: saving the schedule or clicking Re-plan recomputes every pending row's time from now in its existing order.
- Audit: every lot status change is a LotEvent with actor and message.

### 3.8 Queue tab (`/queue`)

- One row per lot send grouped by day, in send order, in the schedule timezone: time + timing badge (sending…, held · reason, send now, due now, relative), type, project, lot, buyers (To / cc), message preview + template, kind (first send / reminder #n, retry error), actions.
- Hold reasons shown: sending paused, all reminders paused, project reminders paused.
- Row expand: full rendered body, recipients with roles, template link, queued time, last error.
- Actions: **Send now** (skips window, pacing and reminder holds; only Pause sending stops it; kicks the worker immediately), **Cancel** (single, selected, all shown), **Re-plan queue**, **Pause / Resume sending**, Refresh, 10-second auto-refresh while anything is queued.
- Status strip (sending, window, reminders, pacing), tiles (emails queued, texts queued, calls queued, next send, sent today with failures in red), filters (All / Emails / Texts, project, client-side search, `?lot=` chip), URL-mirrored filters, "showing the first 1000" when truncated.
- Aria call queue section: call in progress, waiting calls table with Remove, Clear call queue.

### 3.9 Activity (`/activity`; `/history` redirects here)

- Unified newest-first log of every email, text, Aria call, Calendly match and lot status change. Filters: All, Emails, Texts, Aria calls, Calendly, Replies received, Failed sends, Status changes; project; text search (Enter). Deep links `?status=failed`, `?kind=events`, `?direction=in`, `?type=…`.
- Row expansion with recipients, status, error, timing, subject, readable body, provider id. Pagination 25/50/100/200.

### 3.10 Import / Export (`/import`)

- Download blank 13-column template (Project, Lot #, Address, three buyers' name/email/phone, Status).
- Upload .xlsx/.xls/.csv (10 MB), **Preview** (dry run: new vs existing per project, warnings, first 50 rows), required **marketing name** for every new project, **Commit** (add-only, or "Update existing lots" mode that snapshots and overwrites address/buyers/status).
- Import history with **Revert** (deletes created lots and their outbox rows, restores overwritten lots, removes projects left empty).
- Export all lots or one project's lots in the same 13-column layout so it can be edited and re-imported.

### 3.11 Reports (`/reports`)

- Lot status by project: tiles, per-project table with status-mix bar and % scheduled, project filter.
- Excel export `genius-status-report-YYYY-MM-DD.xlsx`: Summary, All Lots, Appointments, Upcoming, Past, and one sheet per status.

### 3.12 Calendly integration (`/calendly` plus sync)

- Poller every 30 minutes (only when `CALENDLY_TOKEN` is set), manual **Sync now**, webhook `POST /api/webhooks/calendly` (shared secret) for `invitee.created` / `invitee.canceled`.
- Sync window: active events from 30 days back to 365 days ahead, all invitees paginated.
- Matching, in order: invitee email on any buyer slot; typed booking answer containing project name + lot number ("B2 - END Unit 6"); invitee first + last name inside a buyer name (pending/contacted lots only, unambiguous single hit only).
- A match flips the lot to **scheduled**, stores the appointment card, logs a MessageLog and activity row. Opted-out lots are never touched. Completed lots stay completed unless a new upcoming booking was made after the last appointment ended. A buyer with several bookings follows the soonest upcoming one. Duplicate upcoming bookings raise a warning on the lot and Dashboard.
- Cancellation reverts only the lot tied to that exact event, and only while still scheduled, back to **contacted** so reminders resume.
- Appointment completion tracker every 15 minutes flips scheduled lots whose appointment has passed to **completed**.
- Calendly events page: **Unmatched / Matched / Ignored** tabs, search, per-row Map to lot (searchable project and lot pickers, "add this email as a buyer" default on), Ignore, Move back to unmatched, Delete, bulk actions, Sync now with a detailed summary. Matched rows show the match method and a note when the lot did not take that booking.
- Queue self-heal on every sync re-matches the whole unmatched queue against the current database.
- Maintenance CLIs: `npm run reconcile:calendly` (±12 months backfill, `--dry-run`), `npm run fix:calendly` (re-match stuck rows), `npm run check:calendly` (read-only diagnostics).

### 3.13 Aria voice calls (ElevenLabs)

- Configuration states: configured (API key) vs dispatchable (plus agent id and agent phone-number id). Readiness dots in Settings.
- Dispatch from the Board or lot page, or via the sequential **call queue** (one call at a time, FIFO, 20-second worker, instant hand-off nudges, Clear queue). Refuses opted-out lots and lots with no callable phone.
- Dynamic variables handed to the agent: lot id/number, project name and marketing name, address, homeowner names, first name, email, phone, owner name, Calendly URL, pre-fetched **available_slots**.
- Settings → Aria: Calendly event type (picker that loads your event types), timezone for spoken times, location kind/detail overrides, **first message** and **system prompt** overrides with server-side placeholders, "Use recommended" bundled script, override-permission check against the agent's Security tab with an **Enable on the agent** button, **Preview what Aria will say**, **Preview availability**, and the exact webhook / tool URLs to paste into ElevenLabs.
- In-call tools (public, guarded by `x-aria-secret`): `get_availability` (real Calendly slots over a 60-day horizon, 7-day windows five at a time, 6 s budget, 9 s hard deadline, cached stale-while-revalidate, last-known-slots fallback) and `book_appointment` (creates a **real Calendly event** via Create Event Invitee, attributes the buyer by phone/email/name, requires an email, flips the lot to scheduled, cancels pending outbox rows, speaks a confirmation; slot-taken vs other failure wording).
- Auto-outreach: when a call is dispatched the project's default email + SMS are sent **immediately**, bypassing the send window and paced queue, and count as a reminder.
- Post-call webhook `POST /api/webhooks/elevenlabs` (HMAC-SHA256, 30-minute tolerance, idempotent per conversation): status, duration, summary, transcript, recording URL, outcome classification (completed / voicemail / no_answer / failed). Poll fallback every 20 s for lots still "calling". Stuck-call janitor force-fails calls older than 30 minutes.
- Call recording streamed through `GET /api/lots/:id/recording`.
- Twilio inbound SMS webhook records homeowner replies against the lot (no signature validation).

### 3.14 Google Reviews tab (`/reviews`)

- Pulls every review of the Treasure Hill Google listing through SerpApi (key pasted in Setup or `SERPAPI_KEY`; place id from Setup, `GOOGLE_PLACE_ID`, or the built-in "Treasure Hill - Corporate" listing).
- Sync strategy: first sync is a full read in Google's "most relevant" order (about one search per 20 reviews); incremental syncs walk newest-first and stop two days before the newest stored review, escalating to a full read if the feed runs out. Background worker checks every 15 minutes: incremental every `autoSyncHours` (default 12), full re-read every `fullSyncDays` (default 30) or when the store holds under 90% of the listing's count. One sync at a time (409).
- Classification: whole-word, case-insensitive, accent-aware match of rep names and aliases; "Genius-related" = names a rep or uses a Genius term (default genius, genious, genuis, genus). Manual mapping per review (reps, forced Genius yes/no, note) always wins and survives re-syncs. "Counts for" date = last edit.
- Page: week navigation and custom range (URL-persisted), stat tiles (Genius this week, 5-star Genius, Other, Needs mapping, Rated ≤3, Genius all time, On Google), 12-week stacked trend chart with table toggle, Reps card (mentions, five-star share, average), review log with filters (All / Genius / Other / Needs mapping, 5-star, ≤3, no owner reply, mapped by hand, rep, window vs all time, sort, search, pagination), review cards with avatar, badges, "why is this tagged" footer, collapsible owner reply, inline Map to a rep editor.
- Configuration: Reps & matching (add/edit/delete reps with colour, role, aliases, active; Genius terms; Re-run matching; "Try a phrase" tester) and Setup (SerpApi key with Test connection and Clear, place id, cadences with a monthly search-budget estimate, deck branding, Save, Full resync now, Import reviews JSON, last-sync line).
- Exports: weekly PowerPoint deck (cover, key metrics, technician highlights, all-time technician review, customer review log) and Excel workbook (Summary, Reps, Review log, All reviews).
- Three reps seeded on first boot: Jason, Salman, Alvee, with nickname aliases.

### 3.15 Settings page (`/settings`)

Cards in order: Sending schedule (timezone with live clock and inherited-zone note, reminder interval, max reminders, pacing min/max, default email/SMS templates, one-email-per-lot toggle, seven weekday windows, next-7-days preview, Save re-plans the queue); Sending controls (Pause sending, Pause all reminders); Owner (name, email, phone, Calendly user URI, Calendly scheduling URL); Email/SMTP (status, health, sender name, high importance toggle, verify / send test); SMS/Twilio (status, health, verify / send test); Calendly (status, last sync, verify, Sync now); Aria voice calling (everything in 3.13); Defaults from .env (read-only); Danger zone (Wipe database with three confirms and a typed phrase).

### 3.16 Background jobs and boot tasks

| Job | Cadence | What it does |
| --- | --- | --- |
| senderWorker | every 10 s | drains up to 20 due outbox rows; kicked immediately by Send now |
| reminderScheduler | hourly | queues reminders for due contacted lots |
| calendlyPoller | every 30 min | full Calendly sync (only with a token) |
| appointmentCompletionTracker | every 15 min | scheduled → completed after the appointment |
| stuckCallJanitor | every 10 min | force-fails calls "calling" for 30+ min |
| callQueueWorker | every 20 s | reconciles finished calls, advances the Aria queue |
| reviewSyncWorker | check every 15 min | incremental / full review syncs per Setup cadence |

Boot one-shots on every start: seed admin, seed starter templates, migrate `booked` → `scheduled`, retire stale Calendly warnings, pin the schedule timezone and re-plan once, reformat the legacy Genius email template, seed review reps.

### 3.17 API surface, scripts, tests, tooling

- 101 HTTP endpoints across `/api/auth`, `/api/aria`, `/api/webhooks`, `/api/projects`, `/api/lots`, `/api/templates`, `/api/sheets`, `/api/messages`, `/api/calls`, `/api/queue`, `/api/activity`, `/api/dashboard`, `/api/settings`, `/api/calendly`, `/api/reports`, `/api/reviews`, `/api/admin`, `/api/health`. Seven are API-only with no UI control (`POST /api/messages/send`, `POST /api/queue/cancel-all`, single-row queue send-now/cancel, `POST /api/messages/outbox/:id/cancel`, `GET /api/messages/history`, `GET /api/messages/outbox`, `GET /api/reviews/sync/status`).
- 18 client routes including a real 404 page; responsive breakpoints at 1100/900/700/600 px; reduced-motion support; Inter font loaded from Google Fonts at runtime.
- Scripts: `npm run dev` (server 4000 + Vite 5173 with `/api` proxy), `build`, `start`, `seed` (demo project), `reconcile:calendly`, `fix:calendly`, `check:calendly`.
- Tests (`npm test`, plain Node scripts, server only, no runner): calendly helpers (43), send windows (25), template rendering (9), ElevenLabs helpers (10), availability (14), reviews (37), email formatting (27). All pass on `main` as of this audit. No client tests. `lint` is a placeholder.

### 3.18 Things worth knowing about `main` (found during the audit)

- Insecure defaults when `.env` is incomplete: JWT secret, admin password, `COOKIE_SECURE=false`, blank `ARIA_TOOL_SECRET` / `ELEVENLABS_WEBHOOK_SECRET` / `CALENDLY_WEBHOOK_SECRET` accept unsigned calls. The Twilio inbound webhook validates nothing.
- Manual Calendly mapping sets the lot to scheduled but does not fill the appointment time card, so the completion tracker never auto-completes a hand-mapped lot.
- The Calendly webhook path flips every lot with that email to scheduled, including completed lots, without the "booked after the last appointment" rule the poller applies.
- Editing a template does not re-render messages already in the queue (only the boot migration calls that code).
- Deleting a lot removes its outbox rows of every status; message logs and events stay behind orphaned.
- Export dates use the server's locale, not the schedule timezone. Board "Last contact", Calendly event times, Templates "Updated" and Settings health times use the browser's zone.
- Dead code: `createSchedulingLink`, `callQueue.reconcileActive`, legacy quiet hours, `sms.segmentCount`, `sendWindow.previewWindows`, `MessageLog` status `delivered` never set, `ImportBatch` status `partially_reverted` never set.
- The Aria code header, README and `.env.example` still describe the old "text the homeowner a Calendly link" booking model; the code books directly on Calendly.

---

## 4. Everything that is NOT merged

| # | Branch | Work | Ahead / behind `main` | PR | Merge test | Tests |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `claude/gifted-johnson-naxc6c` | Alarm monitoring contracts: DocuSign, Stripe, homeowner portal | 1 / 0 (28 Oct 2026) | **#52 open**, 0 reviews, 0 comments, no CI | clean | 288 contract assertions pass |
| 2 | `claude/compassionate-brown-3ot2wx` | Unified inbox, Claude drafting, knowledge base, Integrations, Calendly from email | 3 / 5 (6 Oct 2026) | none ever opened | 2 trivial conflicts | 26 inbox assertions pass |
| 3 | `claude/bold-brown-61fza4` | Reviews: complete full reads, no re-read loop, standing notice, "Possibly Genius", avatar fallback | 2 / 7 (25 Sep 2026) | none (pushed after PRs #48/#49 merged) | clean | reviews 41 pass (4 new) |
| 4 | `claude/new-session-rtu4uj` | Fix Aria Calendly booking: read event-type `locations` | 1 / 27 (13 Aug 2026) | none | 1 test-file conflict | calendly 39 pass (8 new) |
| 5 | `claude/email-template-sending-0pwhpe` | "Send anyway" override on the Board | 1 / 22 (9 Sep 2026) | none | 3 conflicts | none; has a functional gap |
| 6 | `claude/elegant-hawking-zqCdE` | Board + Calendly pagination, shared Pagination component | 1 / 67 (30 May 2026) | none | 4 conflicts | none; superseded |
| 7 | `claude/appointment-booking-system-MSKDW` | April 2026 TypeScript/Prisma prototype | unrelated history | #1–#3 merged, then `main` restarted | unmergeable | superseded |

### 4.1 PR #52: alarm monitoring contracts (`claude/gifted-johnson-naxc6c`)

**What it is.** A complete second product line: sell month-to-month alarm monitoring to homeowners whose lot has closed. Generate a PDF agreement, e-sign through DocuSign (email, in-person tablet, or paper upload), let the homeowner pick Basic ($24.99) or Smart ($32.99) + 13% HST, bill monthly in CAD through Stripe hosted Checkout, and give homeowners a password-protected portal for payment, receipts and documents. 111 files, +21,340 / −95, one commit, opened 2 Nov 2026 by SyedZaidi01. Merges cleanly because `main` has not moved since the fork.

**What it adds (all new to `main`):**

- Data: `AlarmContract` (GA-YYYY-NNNNN numbering, purchasers with sign flags, derived status), `ContractEvent` audit log (37 event types, milestones mirrored to the lot timeline), `ContractPayment` (one row per Stripe invoice), `ContractDocument` (PDFs stored in Mongo, 15 MB cap), `PortalUser` (homeowner accounts, lockout), `WebhookEvent` (idempotency ledger, 90-day TTL). Lot gains `model`, a `closing` block and a contract shortcut. Settings gain an Alarm monitoring group plus Stripe/DocuSign health.
- Lifecycle: Draft → Sent → Signed → Awaiting payment → Active, with Declined / Voided / Past due / Canceled; status recomputed on every save; envelope status only moves forward; action guards per state; a closed lot can be reopened only before a live contract; lots with a contract cannot be deleted.
- DocuSign: JWT grant client with token cache, consent link, anchored tabs, required package radio group, CC copy, Connect webhook with HMAC key rotation, 20-minute fallback poller, envelope sync that never moves backwards, send with double-click and timeout protection, void, resend, paper upload, manual package set, in-person signing view and a kiosk return page.
- Stripe: hosted Checkout in subscription mode (price always from the stored package), Billing Portal pinned to a locked configuration, cancel now or at period end, cancel-without-subscription, invoice mirroring with receipts and failure emails, refund tracking, double-subscription guard with automatic refund, catalog gate (checkout refused if Stripe's prices or tax rate disagree with the code), nightly 03:17 + hourly reconciler, aggregates recomputed from payment rows, 13 webhook events verified by signature and livemode.
- Emails: nine kinds (welcome, payment nudge, upcoming payment, receipt, payment failed, card expiring, password reset, canceled, admin alert) with global and per-contract gates, To primary / CC co-buyers / BCC internal inbox, every send logged with tokens redacted. Mailer gains BCC and attachments.
- Homeowner portal at `/portal/*`: separate `psid` cookie and secret, login with rate limits and lockout, single-use invite (7 days) and reset (1 hour) links, My account page, Set up payment page with checkout confirmation polling, document download, reminder switch.
- Admin UI: **Contracts** sidebar tab with tiles, 12-month chart, package mix, alerts, filters, paged table, CSV export; New contract dialog; Prepare / edit agreement dialog; contract detail page with every action; Alarm monitoring card on the lot page; Board closed-lots filter and badges; Dashboard Monitoring tiles (active, MRR, past due) and Stripe/DocuSign health; Settings cards for Alarm monitoring billing, Payments (Stripe), Agreements (DocuSign); Activity shows closing and contract events.
- 47 new endpoints (25 `/api/contracts`, 13 `/api/portal`, 6 `/api/settings`, 2 webhooks, 1 lot closing), 4 new workers (docusignPoller, stripeReconciler, paymentReminderWorker, contractTailWorker), 18 new env vars (`STRIPE_*` ×7, `DOCUSIGN_*` ×8, `HOST`, `PORTAL_JWT_SECRET`, `HST_REGISTRATION_NUMBER`), 2 new dependencies (pdfkit, stripe), `npm run stripe:bootstrap`, 12 contract test files run by `npm run test:contracts`, README runbooks.
- Behaviour changes to the existing app: production **refuses to boot** when `JWT_SECRET` is unset or the built-in default; admin JWTs must be HS256 with role `admin`; CORS narrows from "any origin" to `APP_URL` + Vite dev origins; `trust proxy` enabled; optional `HOST` bind and `deploy.ps1 -ListenHost`.

**Readiness concerns.**

- The agreement PDF's billing terms literally begin "PLACEHOLDER — pending legal review." Any envelope sent today prints that as term #1.
- Zero reviewers on 21k lines that move real money and produce legal documents. Tests do pass (I ran them: 288 assertions, 12 files, 0 failures).
- The boot refusal means a production `.env` without a real `JWT_SECRET` stops starting after this deploy. Check the box's `.env` before deploying.
- Go-live needs out-of-band setup that `deploy.ps1` does not do: Stripe account, `stripe:bootstrap` per mode, `STRIPE_TAX_RATE_ID`, webhook endpoint with 13 events and `STRIPE_WEBHOOK_SECRET` (503 in production without it), Stripe's own customer emails switched off; DocuSign integration key, API user, RSA key, one-time consent, `DOCUSIGN_CONNECT_HMAC_KEYS` and a public https `APP_URL` (otherwise status arrives only via the 20-minute poller).
- Signed agreements are stored as binary in Mongo; backup policy matters.
- With all Stripe/DocuSign vars blank the feature stays dormant (503 / no-op workers) and appointments are untouched, so merging is low risk to today's deployment.

**Recommendation (agents and verifier agree): needs code review before merge.** Have one engineer review the Stripe/DocuSign money paths and the env.js boot refusal, run `npm run test:contracts -w server`, get legal to replace the placeholder terms, then merge and keep it dormant until the Stripe and DocuSign accounts are provisioned.

### 4.2 Unified inbox + Claude drafting + knowledge base (`claude/compassionate-brown-3ot2wx`)

**What it is.** A second product inside the app: read and answer homeowner email from a unified inbox (Microsoft 365 via Graph/OAuth or IMAP), have Claude Opus 5.5 draft replies in the owner's voice from a curated knowledge base, book Calendly from an email thread, and move API keys out of `.env` into encrypted Settings on an Integrations page. 3 commits (6 Oct 2026), 67 files, +13,418 / −29. No PR was ever opened. 5 commits behind `main` (predates PRs #50/#51). Conflicts only in `README.md` and `server/package.json` (both sides appended to the `npm test` chain); everything else auto-merges.

**What it adds (all new to `main`):**

- Models: `MailAccount` (Microsoft or IMAP, encrypted credentials, outgoing via Graph / mailbox SMTP / env SMTP / Resend), `EmailThread`, `EmailMessage`, `EmailAttachment`, `KnowledgeEntry`; Settings gain `integrations.{calendly, anthropic, resend, microsoft}` and `inbox.{initialSyncDays, initialSyncMax, writerName, writerRole, signOff}`.
- Secrets: AES-256-GCM `secretBox` keyed from `APP_ENCRYPTION_KEY` (falls back to `JWT_SECRET`), in-memory cache where Settings win over `.env`; the whole Calendly code path and the maintenance scripts honour a token connected in the UI.
- Mail sync: Microsoft Graph delta queries (delegated "Sign in with Microsoft" OAuth, app-only client credentials, shared mailboxes, token refresh with `needs_auth` state) and IMAP (7 provider presets, flag reconciliation, UIDVALIDITY restart); threading by Outlook conversation id, References chain, then subject fallback; Message-ID de-duplication; threads auto-linked to lots by buyer email and mirrored into the lot's message history; worker every 60 s with 5-minute back-off; default mailbox seeded from `IMAP_*` at boot.
- Inbox page (`/inbox`, `/inbox/:threadId`): three panes, nine views (inbox, unread, starred, sent, all, archived, homeowners, knowledge, trash), mailbox rail, search, URL-synced state, load-more paging, star/archive with Undo toasts, keyboard shortcuts, sync now, 15 s background refresh, onboarding when nothing is connected, sandboxed message rendering with remote images blocked and quoted history collapsed, attachments, participants strip with Schedule buttons, thread notes timeline for Calendly bookings.
- Composer: new / reply / reply all / forward with recipient rules, From selector, recipient chips with autocomplete from mail history and lot buyers, Quill editor, file attachments (10 × 20 MB), per-mailbox signature, Ctrl/Cmd+Enter; **Claude bar** with quick goals, tone and length, instructions, streamed draft with Stop, refine chips (Shorter, Warmer, More formal, More direct, Fix grammar), cost/progress indicator, "Offer my open Calendly times", auto subject.
- Claude drafting (server): streaming over SSE, adaptive thinking with a low/medium/high effort setting, knowledge base sent as a prompt-cached system block, writer profile, thread transcript with ME/THEM tags, lot context, prompt-injection guard, refusal fallback.
- Knowledge base page (`/knowledge`): four entry types (style, fact, example, thread), pin / enable / tags / search, stats and context meter, "Claude writes as" profile, **Learn my voice** (profiles the owner's sent mail), **Try it** playground, save any conversation to the knowledge base.
- Calendly from email: scheduler with event type and timezone, week grid of real open times, next-available jump, meetings already booked with this person, **Book on Calendly** with custom questions, send a link to the exact time or the booking page, add a confirmation to the reply. New endpoints for slots, next-available, invitee events, book, scheduling link.
- Integrations page (`/integrations`): Mailboxes card (connect Microsoft 365 or IMAP, test, sync, edit, reconnect, disconnect), Microsoft 365 app registration card, Calendly card (connect token in the UI, default event type, register the webhook from the app), Claude card (API key, thinking depth), Resend card.
- 52 new endpoints, 1 new worker (mailSyncWorker; calendlyPoller now idles instead of refusing to start without a token), 4 new server dependencies (`@anthropic-ai/sdk`, `html-to-text`, `imapflow`, `mailparser`), 16 new optional env vars (`APP_ENCRYPTION_KEY`, `ANTHROPIC_*`, `MS_*`, `IMAP_*`, `RESEND_*`, `CALENDLY_API_URL`), `npm run test:inbox` (26 assertions), login-token hardening in `requireAuth`, README section.

**Readiness concerns.**

- No PR, no reviewer beyond the author's own "Fix review findings" commit; 13.4k lines including an OAuth callback outside the auth wall and four sending transports.
- Commits the owner to: Anthropic API spend per draft (no server-side rate limit), an Entra app registration by IT (Exchange Online cannot be connected over IMAP; the branch refuses Microsoft hosts), mailbox credentials and refresh tokens stored encrypted in Mongo (set and back up `APP_ENCRYPTION_KEY` before first use; rotating it blanks every stored secret), inbox mail flowing into lot history and Activity.
- Data growth: full HTML of every synced message and attachments up to 8 MB cached in Mongo; every page polls `/api/inbox/status` every 30 s.
- SSE streaming needs Caddy not to buffer long POST responses; no Caddyfile is in the repo.
- Needs a rebase onto `main` and a smoke test: `calendly.js`, `routes/calendly.js`, `routes/settings.js`, `Settings.jsx`, `index.js`, `Setting.js` and `seedBoot.js` changed on both sides (textually auto-merge, never run together).
- With nothing configured everything switches off cleanly and existing pages are unaffected.

**Recommendation: needs a product decision.** If wanted: rebase, resolve the two conflicts, full code review including the client pages, set `APP_ENCRYPTION_KEY` and a public https `APP_URL`, trial with one Microsoft 365 mailbox and a Claude key. If not wanted: it can sit unmerged with no effect.

### 4.3 Reviews: complete full reads + "Possibly Genius" (`claude/bold-brown-61fza4`)

**What it is.** Two follow-up commits (25 Sep 2026) pushed after PRs #48/#49 from the same branch were merged, so no PR covers them. 14 files, +318 / −53, Reviews feature only. Merges cleanly. The commit message says the real listing was verified complete at 771 reviews in 40 searches, after the production store had stalled at 315 of 770.

**What it adds (none of it on `main`):**

- SerpApi page retries: a page that ends the feed while the store holds under 90% of the listing's count is re-fetched with `no_cache` (up to 2 retries, 1 s then 2 s back-off); HTTP and SerpApi `error` pages are retried before the sync fails; listing title/total picked up from any page; a `retries` count in the result.
- Worker no longer loops: full-read cadence is counted from the last **attempt** (`reviews.lastFullAttemptAt`), partial-store backfill at most once per 24 h. On `main` the worker re-runs a ~40-search full read every 15 minutes while the store is short.
- Standing notice: "Incomplete: 315 of the listing's 770 reviews are stored…" stays on the page until a complete read lands (`/stats` gains `partial`, `listingTotal`).
- "Possibly Genius" hint words (20 defaults such as google home, cameras, thermostat, wifi, smart lock): never tag a review, only flag it. New tile, "Possibly Genius (not tagged)" filter, orange badge with the words found, hint-words field with Save under Reps & matching, summary count, "Try a phrase" reports hints, `show=hint` API filter, stats counts.
- Avatar falls back to the reviewer's initial when the Google photo fails to load.
- README updates. 4 new unit tests (reviews suite 41, all pass).

**Readiness concerns.** Existing reviews have no hint flag until "Re-run matching" is clicked (or the next full read). Retries and the daily backfill add SerpApi searches (ruinous only on the free 100/month tier if Google permanently serves under 90%). A full read that fails outright is not retried for `fullSyncDays` unless the store looks partial. No new env vars, dependencies or migrations.

**Recommendation (agreed): merge as-is via a new PR.** After deploying, click Re-run matching once and watch the SerpApi monthly count for a few weeks.

### 4.4 Fix Aria's Calendly booking location (`claude/new-session-rtu4uj`)

**What it is.** One commit (13 Aug 2026), 2 files, +102 / −8, no PR, 27 commits behind. Fixes Aria phone bookings onto an in-person (physical) Calendly event type failing with "invalid location choice".

**Why it matters: `main` still has the bug.** `server/src/services/calendly.js` lines 394 and 525 read `location_configurations`, a field Calendly's Event Type resource does not expose; the real field is `locations` (kind, location, additional_info, phone_number), per the [Calendly API reference](https://calendly.stoplight.io/api/v1/projects/calendly/api-docs/nodes/reference%2Fcalendly-api%2Fopenapi.yaml) and [this event-types schema summary](https://apis.io/apis/calendly/calendly-event-types-api/). So on `main` the configured address is never found, the operator-typed Settings address (or nothing) is sent, Calendly rejects it, and Aria tells the caller she could not lock the time in. A [Calendly community thread](https://community.calendly.com/api-webhook-help-61/post-invitees-returning-invalid-location-choice-even-when-event-type-locations-matches-location-configuration-kind-5384) reports the same error. The Settings → Aria "Load my event types" auto-fill of location kind/detail is a silent no-op on `main` for the same reason.

**What it adds:** `eventTypeLocations()` reads `locations` first with the two legacy names as fallbacks; bookings carry Calendly's exact configured address; one automatic retry without a location for host-set kinds when Calendly complains about location (never for outbound_call / ask_invitee); failure text lists every configured choice as `kind: address`; helpers exported; 8 new tests (calendly suite 39, all pass).

**Readiness concerns.** The only conflict is a keep-both resolution in `scripts/__tests__/calendly.helpers.test.js` (both sides added imports and appended test blocks; a careless resolution would drop `main`'s October regression tests). `calendly.js` auto-merges and the touched region is byte-identical to `main`, but the merged booking path has never run against current `main`. Test fixtures contain a real-looking address and a 647 phone number; consider replacing the number.

**Recommendation (agreed): resolve the test-file conflict, merge, run `npm run test:calendly`, then do one live Aria test booking on the physical event type.**

### 4.5 "Send anyway" override (`claude/email-template-sending-0pwhpe`)

**What it is.** One commit (9 Sep 2026), 4 files, +48 / −12, no PR, 22 commits behind. When "Send to selected / all pending" queues nothing because every lot was completed, scheduled or at the reminder cap, the Board warning grows a **Send anyway** button that re-sends the same request with `force: true`. `force` is accepted by `POST /api/messages/send-defaults`, `POST /api/messages/send` and `POST /api/lots/:id/send`, lifts the stop-status and reminder-cap guards in `enqueueBroadcast`, never overrides opt-outs, leaves lot statuses untouched, still counts as a reminder. Not on `main` (main's only "force" is the Queue tab's Send now for already-queued rows).

**Readiness concerns.**

- **Functional gap:** the sender worker, untouched by this branch, cancels any row whose lot is completed or scheduled when it claims it ("lot status=completed"). Forced rows for such lots die within about 10 seconds while the Board has already reported "sent anyway" and bumped the reminder count. Only the reminder-cap case delivers.
- Conflicts in `ProjectBoard.jsx`, `routes/lots.js`, `routes/messages.js`: `main` rewrote exactly those hunks (queue-tail chaining, send timing in the banner).
- No tests; reminder count goes past the cap ("4 / 3") with no audit trail that it was forced; no confirmation step.

**Recommendation (agreed): needs a product decision.** Decide whether an override is wanted and what it should mean (reopen the lot? count as a reminder? show on the Queue?). If yes, re-implement on top of `main` with a per-row forced flag the worker honours (as Send now already does). If no, delete the branch; raising the cap in Settings or "Reset to pending" on the lot already cover the need.

### 4.6 Pagination (`claude/elegant-hawking-zqCdE`)

**What it is.** One commit (30 May 2026), 5 files, +239 / −82, no PR, 67 commits behind. Adds a shared `Pagination` component, server-side paging and per-tab sorting for the Calendly events list, client-side paging on the Board with page-only select-all and a "select all N" link.

**Status: superseded.** Board paging shipped on `main` in PR #31 with the same defaults. The "Mapped tab looks random" complaint was addressed differently in PR #51 (ordered by created date). Conflicts in `CalendlyEvents.jsx`, `ProjectBoard.jsx`, `routes/calendly.js` and `History.jsx` (deleted on `main`); the branch's copies lack everything from PRs #24 through #51 (bulk Calendly actions, Matched tab, Aria queue, Add lot, timezone context). What is still unique (Calendly list beyond 200 entries, shared pager, page-only select-all) is small polish that would have to be redone by hand.

**Recommendation (agreed): close the branch.** Re-implement the Calendly paging as a fresh small PR if more than 200 entries ever need to be reachable.

### 4.7 April 2026 prototype (`claude/appointment-booking-system-MSKDW`)

**What it is.** Five commits, 21–23 April 2026: the original TypeScript / Express / Prisma-SQLite / TipTap / Tailwind prototype, converted from Next.js. PRs #1–#3 from it were merged, but `main` was restarted from scratch on 23 April 2026 as the MERN app, so the branch shares no history with `main` and nothing in it is reachable from `main`.

**Status: superseded, unmergeable.** Different database (SQLite), language and env var names; no `/api/health` so `deploy.ps1` would report the server down; weaker security (unsigned Calendly webhook, no login rate limit). A 159 KB SQLite file was committed and later removed and remains in the branch history (appears to contain no buyer data).

Ideas it has that `main` lacks, worth re-implementing natively if wanted: a sales-rep field on lots with a rep filter, a Twilio delivery-status callback (DELIVERED / FAILED), retry-with-backoff and stale-lock recovery in the sender, a daily email send cap, unchanged-row skip plus booked-lot protection on re-import, Unicode-aware SMS segment counting, refusing to start on a weak JWT secret, schema-based request validation, a typecheck / unit-test gate, per-project reminder interval and cap, a login `?next=` return URL.

**Recommendation (agreed): archive or delete the branch** after recording those ideas.

---

## 5. Remote branches fully contained in `main` (safe to delete)

`claude/add-email-importance-flag-VrpH0`, `claude/calendly-event-mapping-fix-hb6jqp`, `claude/email-queue-timing-ui-5opsri`, `claude/email-templates-appointments-7PNkT`, `claude/excel-export-reminders-toggle-0cw9x`, `claude/fix-undefined-buyer-id-L0MYk`, `claude/improve-ui-fix-polling-b2fFN`, `claude/mern-appointment-booking-app-sxX2C`, `claude/project-reminders-navigation-qv4dpp`, `claude/serene-mayer-crxc27`, `claude/treasure-hill-email-updates-qwdy9g`, `claude/upbeat-mayer-ey6obp`.

---

## 6. Stale documentation on `main`

- `README.md` footer says work lives on `claude/mern-appointment-booking-app-sxX2C`; `deploy.ps1` deploys `main`.
- README feature map lists `client/src/pages/Reps.jsx` (no such file; reps live in the Reviews tab) and "Projects + pacing + reminder config" on the project page (pacing and reminder settings are global).
- README "Sheet import (diff: add new only)" omits update mode and the required marketing name.
- README Aria section, `.env.example` and the `ariaCall.js` header still describe texting the homeowner a Calendly link; the code creates the Calendly event directly.
- `.env.example` says projects can override `DEFAULT_PACING_*` / `DEFAULT_REMINDER_DAYS` / `DEFAULT_MAX_REMINDERS`; they cannot.
- `fix:calendly` and `check:calendly` scripts are undocumented.

---

## 7. Suggested order of operations

1. Confirm what the Windows box is actually running (`git rev-parse HEAD` in the deploy checkout) and whether its `.env` has a real `JWT_SECRET` (PR #52 will refuse to boot without one).
2. Merge `claude/new-session-rtu4uj` (Calendly location fix) after the one-file conflict; run `npm run test:calendly`; test one Aria booking on the in-person event type.
3. Open a PR for `claude/bold-brown-61fza4` and merge it; click Re-run matching under Reviews after deploying.
4. Get PR #52 reviewed by an engineer and legal; merge it dormant; provision Stripe and DocuSign when ready.
5. Decide on the inbox branch and on "Send anyway"; close `elegant-hawking` and `appointment-booking-system-MSKDW`; delete the twelve merged branches.
6. Run `deploy.ps1` on the box after each merge; it is the only thing that moves code to production.

---

## Appendix: verification notes

- Branch facts (ahead/behind, dates, PR existence, conflicts) come from `git rev-list`, `git merge-tree`, and the GitHub REST API; agents re-confirmed PR heads for every branch.
- Tests run here on Node 20 with no database: `main` all suites pass; PR #52 `npm test` passes including contracts (12 files, 288 assertions); inbox branch passes including `test:inbox` (26); bold-brown reviews 41; new-session calendly 39.
- The 19-agent inventory found 551 items on `main`; the critic found 0 endpoints, routes, workers or Settings fields missing and corrected 7 README-derived inaccuracies, which are reflected above. Branch verifiers issued 426 verdicts; all confirmed or minor adjustments; no refutations.
- Not verifiable from here: the production box's current commit, `.env`, Caddyfile and database state; Calendly's live API response shape (the field name is supported by Calendly's published schema and the legacy names are kept as fallbacks).
