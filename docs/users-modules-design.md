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
    sent **only through Resend** (`RESEND_API_KEY`, `RESEND_FROM`). No fallback
    to SMTP: when Resend is not configured the email is skipped with
    `resend_not_configured` and the UI says so.
  - `Setting.email.provider` (auto/smtp/resend) is deprecated and ignored;
    `PATCH /api/settings/email-provider` is removed (404).
- **Two modules**: `appointments` (Genius Appointments) and `monitoring`
  (Alarm Monitoring). Navigation, pages, API guards and settings are split by
  module.
- **Users and roles**: role `admin` (everything, both modules as manager, Users
  page, system actions) or `member` with per-module access
  `none | staff | manager`. Staff do the daily work of a module; managers also
  change that module's settings (and, in Alarm Monitoring, see Revenue).
- **No staff emails.** Admins create users with a temporary password and the
  user must change it at first login. Admins reset passwords the same way. This
  keeps staff-account email out of both mail routes.
- Nobody is logged out by the deploy: existing users are admins and existing
  tokens (no `tv` claim) stay valid.

## 2. Permission matrix

| Area | Endpoint(s) | Needs |
|---|---|---|
| Users | `/api/users/*` | admin |
| System | `/api/admin/*` (wipe) | admin |
| Appointments pages | `/api/templates`, `/api/sheets`, `/api/messages`, `/api/calls`, `/api/queue`, `/api/activity`, `/api/calendly`, `/api/reports`, `/api/reviews` | appointments ≥ staff |
| Projects, lots (read) | `GET /api/projects*`, `GET /api/lots*` | appointments ≥ staff **or** monitoring ≥ staff (monitoring reads them to start contracts and to filter by project) |
| Projects, lots (write) | non-GET `/api/projects*`, `/api/lots*` | appointments ≥ staff |
| Dashboard | `GET /api/dashboard` | any module; response filtered (no `alarm` block without monitoring; no appointment numbers without appointments) |
| Settings (read) | `GET /api/settings` | any authenticated user; response filtered by module (see §4.4) |
| Appointments settings (write/test) | `/api/settings/email-importance`, `/email-from`, `/owner`, `/schedule`, `/pause`, `/reminders/pause`, `/test/smtp`, `/test/twilio`, `/test/calendly`, `/calendly/sync`, `/aria*` | appointments manager |
| Monitoring settings (write/test) | `/api/settings/alarm*`, `/test/resend`, `/test/stripe`, `/test/docusign` | monitoring manager |
| Monitoring daily work | `/api/contracts/*` (contracts, clients, clients.csv, documents, codes, pay links…) | monitoring ≥ staff |
| Monitoring manager | `GET /api/contracts/analytics`, `GET /api/contracts/payments.csv`, `/api/contracts/webhooks*`, non-GET `/api/contracts/templates*` except `POST /:key/preview` | monitoring manager |
| Template reads | `GET /api/contracts/templates*`, `POST /api/contracts/templates/:key/preview` | monitoring ≥ staff |
| Lot detail alarm card | `GET /api/lots/:id` → `contract` | included only with monitoring ≥ staff |
| Activity feed | `GET /api/activity` | appointments ≥ staff; monitoring-related lot events are omitted without monitoring access |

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
validatePassword(pw) → string|null                      // ≥ 10 chars, not all one character, not equal to username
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

### 4.3 Routes

`/api/auth` (before the wall):

```
POST /login           { username (or email), password } → profile; 401 invalid_credentials (also for inactive users); updates lastLoginAt
POST /logout          → { ok: true }
GET  /me              (authenticate) → profile
POST /change-password (authenticate) { currentPassword, newPassword } → profile; 400 weak_password / invalid_credentials; bumps tokenVersion, clears mustChangePassword, re-issues the cookie
```

`/api/users` (requireAdmin):

```
GET    /                     → { items: [profile + createdAt, updatedBy] }
POST   /                     { username, name, email, role, modules, password } → profile (mustChangePassword: true)
PATCH  /:id                  { name, email, role, modules, active } → profile
POST   /:id/reset-password   { password } → profile (mustChangePassword: true, tokenVersion + 1)
```

Rules: 409 `invalid_state` when the change would leave no active admin, when an
admin deactivates or demotes themself, or on a duplicate username/email.
Every change bumps `tokenVersion` when role, modules or active change, and calls `invalidateUser`.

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
- Write/test endpoints guarded per §2 with `requireModule` from `middleware/auth.js`.
- `PATCH /email-provider` removed.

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
  edit role/modules/active, reset password), `/account` (name, change password).
- **Settings split**: `/settings` becomes "Genius Appointments settings" (no
  Stripe, DocuSign or monitoring cards; the SMTP card says it sends every
  appointment email); `/contracts/settings` becomes "Alarm Monitoring settings",
  its Email tab shows the Resend status, sender and a test, with no provider
  choice. MonitoringNav hides Revenue and Settings for monitoring staff.
- Dashboard hides alarm tiles without monitoring access; Lot detail hides the
  alarm card; Board hides contract badges.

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
