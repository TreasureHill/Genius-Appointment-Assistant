# Users, roles and the two modules (Genius Appointments / Alarm Monitoring)

Integration contract for the change that turns the app into a multi-user system
with two modules and separate email routing. Every track builds against this file.

## 1. Decisions

- **Email routing is fixed per module, no global switch.**
  - Genius Appointments email (outbox sender, template test sends, Aria call
    emails, SMTP test) is sent **only through SMTP**, exactly as today
    (`SMTP_*` in `.env`, the Office 365 mailbox).
  - Alarm Monitoring email (every contract email, homeowner portal invites and
    password resets, pay links, welcome packets, receipts, reminders, failed
    payment notices, contract admin alerts, template test sends, Resend test) is
    sent **only through Resend** (`RESEND_API_KEY` and `RESEND_FROM`, both
    required). No fallback to SMTP, and `RESEND_FROM` never falls back to
    `SMTP_FROM`: when Resend is not configured the email is skipped with
    `resend_not_configured` and the UI says so.
  - Held, not lost (as built): while Resend is not configured, receipts and
    failed-payment emails (the `ContractPayment` claims), welcome emails
    (portal invites) and welcome packets (contracts activated within the last
    7 days; an older one is sent with *Send to homeowner* on the contract
    page) are not counted as attempts and go out on the first reconciler /
    tail-worker run after Resend is set (both run about 45 s after the
    restart that loads the new `.env`); scheduled reminders go out when next
    due, inside the email hours below. Cancellation emails, admin alerts and
    homeowner password resets are not held. Staff actions answer 503
    `not_configured` (Send pay link still creates the links and says they
    were not emailed; the contract page then tells a manager to check Email
    (Resend) and staff to ask a manager to). The Email (Resend) tab of
    Alarm Monitoring settings lists which emails wait and which are not
    sent, and the Contracts page's *Setup needed* box says Resend is not
    configured (§5).
  - `Setting.email.provider` (auto/smtp/resend) is deprecated and ignored;
    `PATCH /api/settings/email-provider` is removed (404).
  - Contract admin alerts go to `alarm.contractsCcEmail` (the *Internal copy*
    address), else the Genius Appointments `owner.email`; the Alarm Monitoring
    settings view reports which (`alarm.alertEmail`, the owner address masked).
  - **Alarm Monitoring email hours**: the scheduled reminder emails (upcoming
    payment, card expiring, payment-setup nudges, failed-payment reminders)
    wait for `Setting.alarm.sendWindows` (per-day windows, same shape as
    `Setting.schedule.sendWindows`, in the shared timezone), edited in Alarm
    Monitoring → Settings → Reminders & emails → Email hours. The reminder
    worker runs hourly at :23: a reminder that falls due outside the hours
    waits for the first run inside them, and an upcoming-payment reminder
    whose charge comes first is skipped. Emails triggered by an action or
    event are not held by these hours. On upgrade the windows are
    copied once from the Genius Appointments send windows (a week with every
    day off is stored as 09:00–18:00 every day, the fallback hours the
    reminders used then); after that the two are independent and the Genius
    Appointments windows never gate Alarm Monitoring email. The copy
    (`seedBoot.migrateAlarmSendWindows`) runs first at boot, and first in
    `npm run reconcile:calendly` (the one script that saves the settings),
    since a Mongoose save would store the default hours instead.
- **Two modules**: `appointments` (Genius Appointments) and `monitoring`
  (Alarm Monitoring). Navigation, pages, API guards and settings are split by
  module.
- **Users and roles**: role `admin` (everything, both modules as manager, Users
  page, system actions) or `member` with per-module access
  `none | staff | manager`. Staff do the daily work of a module; managers also
  change that module's settings (and, in Alarm Monitoring, see Revenue, the
  payments CSV and the webhook log, and edit the contract templates).
- **No staff emails.** Admins create users with a temporary password and the
  user must change it at first login. Admins reset passwords the same way. This
  keeps staff-account email out of both mail routes. Admins also edit names,
  emails, roles and access; a user changes only their own password (Account).
- Nobody is logged out by the deploy: existing users are admins and existing
  tokens (no `tv` claim) stay valid.

## 2. Permission matrix (as built)

| Area | Endpoint(s) | Needs |
|---|---|---|
| Users | `/api/users/*` | admin |
| System | `/api/admin/*` (wipe) | admin |
| Appointments pages | `/api/templates`, `/api/sheets`, `/api/messages`, `/api/calls`, `/api/queue`, `/api/activity`, `/api/calendly`, `/api/reports`, `/api/reviews` | appointments ≥ staff |
| Projects, lots (read) | `GET /api/projects*`, `GET /api/lots*` | appointments ≥ staff **or** monitoring ≥ staff (monitoring reads them to start contracts, to filter by project and for the read-only Board and lot pages, §5); answers trimmed per module (below) |
| Projects, lots (write) | non-GET `/api/projects*`, `/api/lots*` | appointments ≥ staff, except `POST /api/lots/:id/closing` (mark closed, change the closing date, reopen): appointments ≥ staff **or** monitoring ≥ staff, since the Mark closed control sits in the lot page's Alarm monitoring card (a monitoring-only caller gets the trimmed lot back; the reopen rule and its per-module 409 message are unchanged). Decided on the `/api/lots` mount (`index.js`, `lotsAccess`) on the path the lots router sees: POST and `/<one segment>/closing`, any case, one optional trailing slash; every other lot write stays appointments only |
| Call recording | `GET /api/lots/:id/recording` | appointments ≥ staff |
| Dashboard | `GET /api/dashboard` | any module; response filtered (no `alarm` block or Stripe / DocuSign health without monitoring; no appointment numbers without appointments) |
| Settings (read) | `GET /api/settings` | any authenticated user; response filtered by module (see §4.4) |
| Appointments settings (write/test) | `/api/settings/email-importance`, `/email-from`, `/owner`, `/schedule`, `/pause`, `/reminders/pause`, `/test/smtp`, `/test/twilio`, `/test/calendly`, `/calendly/sync`, `/aria*` (reads included) | appointments manager |
| Monitoring settings (write/test) | `/api/settings/alarm*`, `/test/resend`, `/test/stripe`, `/test/docusign` | monitoring manager |
| Monitoring daily work | `/api/contracts/*` (contracts, clients, clients.csv, documents, codes reveal (audited), pay links…) | monitoring ≥ staff |
| Monitoring manager | `/api/contracts/analytics`, `/api/contracts/payments.csv`, `/api/contracts/webhooks*` | monitoring manager, gated on the `/api/contracts` layer: `contractsExtra.requireManagerPaths` is mounted together with the monitoring staff guard in front of every contracts router and checks the first path segment, percent-decoded and lowercased |
| Template editing | non-GET `/api/contracts/templates*` except `POST /:key/preview` | monitoring manager (`contractTemplates.requireTemplateEditor`) |
| Template reads | `GET /api/contracts/templates*`, `POST /api/contracts/templates/:key/preview` | monitoring ≥ staff |

Lot writes reached from the other module's routes (as built):

- *Save to the lot* (`POST /api/contracts { saveToLot: true }`: the
  agreement's purchasers and model replace the lot's buyers and model) is a
  lot write, so it needs appointments ≥ staff (`routes/contracts.js`). For a
  monitoring-only caller the flag is ignored, not refused: the contract is
  created with its own purchasers and property, the lot only gets its
  `alarmContract` link, and the `created` event does not say the purchasers
  were saved to the lot. The New contract dialog offers the checkbox only
  with appointments access (§5).
- A lot that has an Alarm Monitoring contract (any, even a draft) is kept as
  the contract's record by every delete: `DELETE /api/lots/:id` answers 409,
  bulk-delete skips it, and an import revert (`POST
  /api/sheets/imports/:id/revert`, appointments ≥ staff) keeps it with its
  queued sends and its project (`services/sheetParser.revert`). The revert
  answers `{ ok, deletedLots, keptLots, restoredLots, deletedProjects }`; the
  batch is still marked reverted and cannot be reverted twice.

Response filtering (as built; `routes/lots.js`, `dashboard.js`, `activity.js`, `messages.js`, `queue.js`):

- Without monitoring access: lots carry no `alarmContract` / `contract`; lot
  comms and history, `GET /api/messages/history`, the Queue's sent counts, the
  Dashboard's counts and lists and the Activity feed leave out contract emails
  (MessageLog `sendGroup` `contract:<id>:<kind>`) and contract milestones; a
  409 caused by a contract (delete, reopen) only says the lot has one.
- Without appointments access (monitoring-only): lots are cut to
  `SHARED_LOT_FIELDS` (`_id`, `project`, `lotNumber`, `address`, `model`,
  `buyers`, `status`, `closing`, `createdAt`, `updatedAt`) plus
  `calendlyEvent.startTime` and `alarmContract`; `queued` is absent and the
  lot lists only contract emails, contract milestones and closings.
- Paths: repeated slashes in the path (not the query string) are collapsed
  before routing (`collapseSlashes`, `index.js`), so every spelling of a path
  meets the same guards.

Unchanged and outside the wall: `/api/auth/*`, `/api/aria/*` (tool secret), `/api/portal/*`, `/api/brand/*`, `/api/webhooks/*`, `/api/health`.

## 3. Data model

`User` (server/src/models/User.js):

```
username            String, required, unique, trim, lowercase   (login name)
name                String, default ''                          (display name)
email               String, default '', trim, lowercase         (optional; login by email allowed)
passwordHash        String, required
role                'admin' | 'member', default 'member'        (existing docs keep 'admin')
modules.appointments 'none' | 'staff' | 'manager', default 'none'
modules.monitoring   'none' | 'staff' | 'manager', default 'none'
active              Boolean, default true
mustChangePassword  Boolean, default false
tokenVersion        Number, default 0                           (bump = log out everywhere)
lastLoginAt         Date, default null
createdBy, updatedBy String, default ''
timestamps
```

A partial unique index on `email` when non-empty. `seedBoot.migrateUsers()`
fills missing fields on existing documents (role admin stays admin; `active`
true; `tokenVersion` 0). `seedAdmin()` still creates the first admin from
`ADMIN_USER` / `ADMIN_PASS` when no user exists.

## 4. Server contracts

### 4.1 `services/access.js` (new, pure)

```
MODULES = ['appointments', 'monitoring']
LEVELS  = ['none', 'staff', 'manager']          // ordered
ROLES   = ['admin', 'member']
accessFor(user) → { admin: bool, modules: { appointments: level, monitoring: level } }   // admin → manager on both; inactive → none
can(user, module, level = 'staff') → bool
canAny(user) → bool                                     // admin or any module ≥ staff
profileFor(user) → { id, username, name, email, role, admin, modules, mustChangePassword, active, lastLoginAt }
validateUserInput(body, { creating }) → { value, problems: [{ field, message }] }
                                                        // username: USERNAME_RE /^[a-z0-9][a-z0-9._-]{1,39}$/ after trim + lowercase, never changed by an update
validatePassword(pw, username) → string|null            // PASSWORD_MIN 10 to PASSWORD_MAX 200 characters (code points), not one character repeated, not the username (case-insensitive)
MODULE_LABEL = { appointments: 'Genius Appointments', monitoring: 'Alarm Monitoring' }
```

### 4.2 `middleware/auth.js`

- `signToken(user)` → HS256 JWT, 7 days, claims `{ sub, username, role, tv }` (`tv` = tokenVersion).
- `authenticate` (no password-change gate) and `requireAuth` (= authenticate + gate):
  verify JWT (HS256 only; refuse `aud: 'portal'`), load the user by `sub`
  through a per-process cache (TTL 30 s), refuse when missing, inactive or
  `tv` ≠ `tokenVersion` (missing `tv` = 0) with 401 `invalid_token`.
  Sets `req.user = { id, sub, username, name, role, admin, modules, mustChangePassword }`
  (`role` stays `'admin'` for admins so existing `req.user.role` checks keep working).
  `requireAuth` answers 403 `{ error: 'password_change_required' }` while
  `mustChangePassword` is true.
- `requireAdmin`, `requireModule(module, level = 'staff')`,
  `requireAnyModule`, `readsOrModule(readModules[], writeModule)` (GET/HEAD
  pass with any listed module ≥ staff; other methods need `writeModule` ≥ staff).
  All answer 403 `{ error: 'forbidden', message }`.
- `invalidateUser(id)` clears the cache entry (users route and change-password call it).
- As built, also: a token with `aud` (a portal token) or an unknown role
  answers 403 `forbidden` ("This is not a staff session"); a database failure
  while loading the user answers 503 `auth_unavailable`; no token is 401
  `unauthenticated`. `userCacheMark()` is a cache epoch taken before login /
  change-password read the user (`signToken(user, { since })`), so a user
  invalidated meanwhile is not seeded back into the cache. Also exported:
  `USER_CACHE_TTL_MS`, `PASSWORD_CHANGE_REQUIRED`.

### 4.3 Routes

`/api/auth` (before the wall):

```
POST /login           { username (or email), password } → profile; 401 invalid_credentials (also for inactive users); updates lastLoginAt
POST /logout          → { ok: true }
GET  /me              (authenticate) → profile
POST /change-password (authenticate) { currentPassword, newPassword } → profile; 400 weak_password / invalid_credentials; bumps tokenVersion, clears mustChangePassword, re-issues the cookie
```

As built: login tries the username first, then the email when the input
contains `@`. `/login` allows 20 failed sign-ins per 15 minutes per IP
(`skipSuccessfulRequests`: a successful sign-in is not counted, so a shared
office IP is not locked out) and `/change-password` 20 requests per 15
minutes per IP (`express-rate-limit`, 429 once over; the IP is the client's
because only loopback / private proxies are trusted for `X-Forwarded-For`).
A login without both fields answers 400 `username_and_password_required`.
The new password must also differ from the current one (400
`weak_password`).

`/api/users` (requireAdmin):

```
GET    /                     → { items: [profile + createdAt, updatedBy] }
POST   /                     { username, name, email, role, modules, password } → profile (mustChangePassword: true)
PATCH  /:id                  { name, email, role, modules, active } → profile
POST   /:id/reset-password   { password } → profile (mustChangePassword: true, tokenVersion + 1)
```

Rules: 409 `invalid_state` when the change would leave no active admin, when an
admin deactivates or demotes themself, or on a duplicate username/email.
A change of role, active or (for a member) modules bumps `tokenVersion` (an
admin's stored modules have no effect, so changing them does not). Every
change calls `invalidateUser`.

As built: `POST /` answers 201; create / update validation failures are 400
`validation_failed { field, message, problems }`, a weak reset password 400
`weak_password`; an email may not equal another account's username either
(login tries usernames first); the last-admin rule is checked before the
write and again after it, so two admins demoting each other at once cannot
both win. Removing an admin (demote or deactivate) is written in two steps:
`role` / `active` alone, then the check again, then the other fields and the
`tokenVersion` bump. A change refused by that second check (409
`invalid_state`, same message and `field`) or failing after it (e.g. an email
that loses a race to the unique index, 409 with `field: 'email'`) is undone
whole: its target keeps every field (`updatedAt` and `tokenVersion`
included) and its sessions. `GET /` items also carry `createdBy` and
`updatedAt`; an update body may not carry a password (use reset-password).

`index.js` mounts the guards (see §2); `/api/users` is new.

### 4.4 Settings (`routes/settings.js`)

- `GET /` for every signed-in user. Sections by module:
  - appointments sections (schedule, owner, sending controls, smtp, twilio,
    calendly, aria, defaults, email importance/from) only with appointments
    access; monitoring sections (`alarm`, `stripe`, `docusign`, `resend`) only
    with monitoring access. `timezone`/schedule timezone stays visible to everyone
    (the client formats dates with it).
  - New `email` block replaces the provider block:
    ```
    email: {
      appointments: { provider: 'smtp',   configured, from, fromName, health },   // with appointments access
      monitoring:   { provider: 'resend', configured, from, fromName, health },   // with monitoring access
    }
    ```
- Write/test endpoints guarded per §2 with `requireModule` from `middleware/auth.js`
  (`MANAGER_PATHS`, mounted before the routes so an unauthorised logo upload
  is refused before it is read).
- `PATCH /email-provider` removed.
- As built, the monitoring sections are `resend { configured, from, fromName,
  fromDisplay, health }`, `stripe`, `docusign` and `alarm`. The `alarm` view
  gains:
  - `alertEmail: { source: 'contracts_inbox' | 'owner' | 'none', address }`:
    where contract admin alerts go; the address is masked when it is the
    Genius Appointments owner email.
  - `sendWindows`: the Alarm Monitoring email hours (§1), same shape as
    `schedule.sendWindows`; written with `PATCH /api/settings/alarm
    { sendWindows }` (monitoring manager): any days and fields, merged over
    the stored week, and the merged week is checked: every enabled day needs
    a valid 'HH:MM' start before its end (a stored time that is not 'HH:MM',
    e.g. a blank or '9:00' one copied from the appointment send windows, is
    reported on `sendWindows.<day>.start` / `.end` like one sent; a day that
    stays off may keep any times), and at least one day stays on.
- `/test/resend { to? }` checks the key and the domain (503 `not_configured`,
  400 `provider_check_failed`) and, with `to`, sends a test through Resend;
  `/test/smtp` goes through `verifyFor('appointments')` only.

### 4.5 Mail (`services/mailer.js`)

```
sendEmail({ module = 'appointments', to, cc, bcc, replyTo, subject, html, text, highImportance, attachments, fromName })
  appointments → SMTP only (unchanged behaviour); monitoring → Resend only
isConfiguredFor(module) → bool        // appointments: env.smtp.configured; monitoring: env.resend.configured
statusFor(module, setting?) → { module, provider, configured, from, fromName, health }
verifyFor(module) → Promise<{ ok, message, provider }>
```

`chooseProvider`, `providerInfo`, `isEmailConfigured` and `verifyEmailProvider`
are removed (callers updated). Contract emails (`services/contracts/emails.js`)
send with `module: 'monitoring'`; the "can send" gate is
`isConfiguredFor('monitoring')`; the skip reason is `resend_not_configured`
(routes map it to 503 `not_configured` with "Resend is not configured: Alarm
Monitoring emails are sent through Resend only (RESEND_API_KEY, RESEND_FROM)").
Appointment call sites (`workers/senderWorker.js`, `routes/templates.js`,
`services/ariaCall.js`, `/test/smtp`) pass `module: 'appointments'`;
`ariaCall`'s gate becomes `isConfiguredFor('appointments')`;
`paymentReminderWorker`'s gate becomes `isConfiguredFor('monitoring')`.

As built:

- `isConfiguredFor('monitoring')` is true only with `RESEND_API_KEY` and
  `RESEND_FROM` both set (`config/env.js` no longer fills a blank
  `RESEND_FROM` with `SMTP_FROM`); `isConfiguredFor('appointments')` needs
  `SMTP_HOST` and `SMTP_FROM`.
- `services/resend.js` exports `senderAddress()` (RESEND_FROM, never
  SMTP_FROM) and `isConfigured()`, used by the mailer and the settings view.
- Sender name: monitoring = explicit `fromName` → Branding *Email sender
  name* → the name in `RESEND_FROM` → the brand company name; appointments =
  explicit `fromName` → `Setting.emailFromName` → the name in `SMTP_FROM`.
- `paymentReminderWorker` (hourly at :23) sends only inside
  `Setting.alarm.sendWindows` in the shared timezone, never
  `Setting.schedule.sendWindows`.
- `resend_not_configured` never burns a retry budget: the `ContractPayment`
  email claims are released with the attempt count they had before (error
  `resend_not_configured`, which `billing.retryPendingEmails` picks up
  besides failed sends, so a held email still gets all 3 real tries), the
  welcome-packet attempt is given back, invite failures are not counted, and
  `retryPendingEmails` and the tail worker's email steps do not run until
  Resend is configured.

## 5. Client contracts

- `GET /api/auth/me` profile drives everything: `auth.jsx` exposes `user`,
  `can(module, level)`, `isAdmin`.
- **Forced password change**: when `user.mustChangePassword`, every route shows
  the "Set your password" screen (current + new + confirm) until done.
- **Layout**: a module switcher at the top of the sidebar, "Genius Appointments"
  and "Alarm Monitoring", showing only modules the user can access (no switcher
  with one module). The active module follows the route (`/contracts*` →
  monitoring). Items:
  - Genius Appointments: Dashboard, Board, Queue, Activity, Projects, Templates,
    Import / Export, Calendly events, Reports, Reviews, Settings (manager).
  - Alarm Monitoring: Contracts, Clients, Revenue (manager), Settings (manager).
  - Footer: Users (admin), Account, Log out.
- **Guards**: routes check the module/level and show a friendly "No access"
  page; `/` sends monitoring-only users to `/contracts`; users with no module
  see "Your account has no access yet; ask an admin".
- **Pages**: `/users` (admin: list, create with temporary password generator,
  edit role/modules/active, reset password), `/account` (as built: profile and
  access, change password; name, email and access are changed by an admin).
- **Settings split**: `/settings` becomes "Genius Appointments settings" (no
  Stripe, DocuSign or monitoring cards; the SMTP card says it sends every
  appointment email); `/contracts/settings` becomes "Alarm Monitoring settings",
  its Email tab shows the Resend status, sender and a test, with no provider
  choice. MonitoringNav hides Revenue and Settings for monitoring staff.
  Unsaved changes in an Alarm Monitoring settings tab ask before a tab
  switch and before leaving the page inside the app (links, menu, module
  switcher, Back/Forward: `main.jsx` uses a data router so the page can call
  `useBlocker`); the browser still warns on reload or close. The Reminders &
  emails save sends only what changed: fields that differ from the loaded
  settings, and the email hours by day (a changed day whole, plus every
  day's on/off when one changed). If the server refuses hours this screen
  found valid, the page reads the settings again and shows the saved hours.
  DocuSign's consent return (`/settings?code=…` or `?error=…`, the default
  redirect URI) is forwarded to the Integrations tab of Alarm Monitoring
  settings, also after signing in again when the session ended meanwhile
  (`access.js` `returnPathAfterLogin`; an account that cannot open that tab
  lands on its start page).
- Dashboard hides alarm tiles without monitoring access; Lot detail hides the
  alarm card; Board hides contract badges.
- Board and lot pages (`/board`, `/lots/:id`, as built): open with either
  module (`access.js` `LOT_PAGE_MODULES`; in the sidebar they belong to
  Genius Appointments, so a monitoring-only user keeps the Alarm Monitoring
  menu there). Without appointments access both are read-only (the Board
  says so; the lot page shows a read-only *Lot details* card instead of the
  appointment cards), apart from the Alarm monitoring card (Mark closed,
  Change date, Reopen lot, the contract). Monitoring-only users reach them
  from Contracts, Clients, a contract page or the New contract dialog. The
  contract card has a "Lot closing" section in every contract state: Mark
  closed while the lot is open (also under a draft prepared before closing),
  Change date once it is closed, and Reopen lot where the server allows it
  (no contract, a draft, or a declined or voided envelope). The read-only
  Board shows the buyers in one column. The New contract dialog offers *Save
  changes to the lot's buyers and model* only with Genius Appointments
  access (§2). The lot timeline labels a change made by a signed-in user
  "Staff" for every viewer (lot events do not record who).
- Staff-visible differences (as built): Genius Appointments staff get no
  Settings item, no Pause sending on the Queue and no Sync now on Calendly
  events; Alarm Monitoring staff get no Revenue or Settings (menu and
  MonitoringNav), no Reminders / Auto invoices switches on the Contracts page,
  and the "Setup needed" box says a manager can finish the set-up. That box
  also says when Resend is not configured (Alarm Monitoring emails are not
  being sent); a manager's link opens Email (Resend) when that is the only
  problem, else Integrations. All tabs of a browser share one sign-in: when
  another tab signs in as someone else, or the user's access changes, the
  open tab says so (`SessionNotice`).

## 6. Tracks

| Track | Owns |
|---|---|
| A server access | `models/User.js`, `services/access.js`, `middleware/auth.js`, `routes/auth.js`, `routes/users.js`, `routes/admin.js`, `index.js`, `scripts/seedBoot.js`, `routes/lots.js`, `routes/dashboard.js`, `routes/activity.js`, `routes/contractTemplates.js`, `routes/contractsExtra.js`, new tests `contractAccess.test.js`, `contractUsers.test.js` |
| B server mail + settings | `services/mailer.js`, `services/resend.js`, `services/contracts/emails.js`, `services/ariaCall.js`, `workers/senderWorker.js`, `workers/paymentReminderWorker.js`, `routes/templates.js`, `routes/settings.js`, `routes/contracts.js` (email messages only), `models/Setting.js` (comment only), tests touching those |
| C client | `client/src/**` |
| Orchestrator | this file, README, runbook, `.env.example`, integration, smoke tests, PR |

## 7. Acceptance

1. With SMTP and Resend both configured, an outbox send goes through SMTP and a contract email through Resend; with Resend unset, contract emails are skipped with `resend_not_configured` and appointment email still works.
2. An appointments-only staff user gets 403 on `/api/contracts/*` and `/api/settings/alarm*`, sees no Alarm Monitoring in the UI, and no alarm block on the dashboard or lot page.
3. A monitoring-only staff user can create and send contracts, read projects and lots, but gets 403 on appointment pages, `/api/settings/schedule`, `/api/contracts/analytics` and `/api/settings/alarm*`.
4. Deactivating a user or changing their modules takes effect within 30 seconds; a password reset logs them out everywhere.
5. Existing admin sessions keep working after the deploy; the last active admin cannot be removed or demoted.
6. `npm test` and `npm run build` pass; the end-to-end smoke covers both email routes and three roles.

## 8. Changes after review

Recorded as built; the sections above carry the details.

- The Resend sender never falls back to `SMTP_FROM`; Alarm Monitoring email
  needs `RESEND_API_KEY` and `RESEND_FROM` (§1, §4.5).
- `resend_not_configured` never burns a retry budget; automatic emails are
  held and go out once Resend is set (§1, §4.5).
- Alarm Monitoring reminder emails no longer follow the Genius Appointments
  send windows: they have their own email hours, `Setting.alarm.sendWindows`
  (§1, §4.4, §4.5).
- Contract admin alerts: `contractsCcEmail`, else the owner email, reported
  (masked) as `alarm.alertEmail` in the settings view (§1, §4.4).
- The contracts manager paths are gated on the `/api/contracts` layer
  (`contractsExtra.requireManagerPaths`), and repeated slashes are collapsed
  before routing; the real `index.js` mount table is tested (§2).
- Lots: no contract traces without monitoring access (`alarmContract`,
  comms, 409 messages), trimmed answers without appointments access, and the
  call recording needs appointments access (§2).
- Message history, Queue sent counts, Dashboard counts and lists, and
  Activity hide contract emails without monitoring access (§2).
- Lot closing (`POST /api/lots/:id/closing`: mark closed, change the date,
  reopen) is open to Alarm Monitoring staff too, decided on the `/api/lots`
  mount; every other lot write stays Genius Appointments only (§2). The
  Board and lot pages open for them too, read-only but for the Alarm
  monitoring card (§5).
- Unexpected errors answer `{ error: 'server_error' }` (details in the
  `[api error]` log lines); `X-Forwarded-For` is trusted only from loopback
  and private-network proxies (`trust proxy 'loopback, linklocal,
  uniquelocal'`).
- Login is rate-limited to 20 failed sign-ins per 15 minutes per IP and
  change-password to 20 requests per 15 minutes per IP; passwords are
  10–200 characters (§4.1, §4.3).
- The Account page does not edit the name; admins do (§5).
- *Save to the lot* on a new contract (the lot's buyers and model) needs
  Genius Appointments access; for Alarm Monitoring-only users it is ignored
  and the dialog does not offer it. An import revert keeps every created lot
  that has an Alarm Monitoring contract, like the lot deletes do (§2).
- A last-admin refusal leaves its target exactly as it was, sessions
  included: removing an admin writes role / active first and the rest only
  after the second check (§4.3).
- DocuSign's consent return reaches the Integrations tab also after signing
  in again. The Contracts page's *Setup needed* box says when Resend is not
  configured, and the Email (Resend) tab says which Alarm Monitoring emails
  then wait and which are not sent (§1, §5).
