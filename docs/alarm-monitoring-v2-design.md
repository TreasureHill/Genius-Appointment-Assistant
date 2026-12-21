# Alarm monitoring v2: design and integration contract

Status: implementation guide for the work on branch `claude/relaxed-wright-y0ug2b` (December 2026). Builds on PR #52 (alarm monitoring contracts: DocuSign + Stripe + homeowner portal), which is merged into this branch together with the Aria Calendly fix and the Reviews full-read fixes.

The monitoring product is branded **Apex Surveillance** (the code sheet and welcome packet the business already hands out). The appointment side of the app stays Genius / Treasure Hill.

## 1. What v2 adds

| # | Capability | Summary |
| --- | --- | --- |
| A | Branding | Company name, logo, phone, email, website, colours, monitoring-centre name, emergency number. Used by every PDF, every contract email and the homeowner portal. Defaults = Apex Surveillance. |
| B | Document templates with placeholders | Editable templates for the agreement text, the welcome packet, the code sheet and all contract emails. Handlebars placeholders (`{{homeowner.name}}`), block tags (`[[usercodes]]`) that position generated content, live preview, test send, reset to default, version history. |
| C | Alarm account, codes and documents | Per contract: monitoring account number (`AK84501`), randomly generated passcode phrase, duress phrase, per-user panel PINs and a duress PIN (encrypted at rest, reveal is audited), system details, installation status, emergency call list. Generates the **code sheet** and **welcome packet** PDFs. |
| D | Pay link on signature | The moment the agreement is signed, the homeowner gets a one-click "Set up your payment" link (signed magic link, no password needed) that opens Stripe Checkout for the chosen package. Resendable by staff. |
| E | Resend email provider | Contract (and all app) email can go through Resend's API instead of SMTP; selectable in Settings with a test button. |
| F | Configurable pricing | Package labels, descriptions, prices, tax rate and label editable in Settings; Stripe catalog gate and bootstrap read the configured values; one-click "Sync prices to Stripe". |
| G | Configurable reminders | Days before charge, failed-payment reminder cadence and cap, payment-setup nudges (first after N days, repeat every M days, max K), welcome packet on activation, pay link on signing, code sheet in portal. |
| H | Clients dashboard | Every homeowner account in one place: status, package, next charge, installation, documents (download / generate), codes (masked, reveal), quick actions. |
| I | Revenue and analytics | MRR / ARR, collected by month, outstanding, churn, activations, package mix, HST collected, failed-payment rate, upcoming charges, CSV export. |
| J | Lot / appointment prefill | New contracts can start from any lot with buyers (closed, appointment booked, or all), not only closed lots; buyers, address, project and model prefill. `requireClosedLot` setting (default off). |
| K | Polish | Monitoring sub-navigation (Contracts · Clients · Revenue · Settings), audit events for every new action, webhook log with retry, branded portal, tests for every new pure helper. |

Everything stays dormant-safe: with no Stripe / DocuSign / Resend keys the server boots, the new pages render with "setup needed" hints, and the appointment features are untouched.

## 2. Ownership map (who edits what)

Shared files were edited ONCE by the orchestrator in the foundation commit (schemas, env, new empty models, bundled logo). Implementers must NOT edit files outside their list; if something is missing in a shared file, write it in your track's own file and note it in your report.

| Track | Owns (create or edit) | Must not touch |
| --- | --- | --- |
| **S1 settings / pricing / branding / email provider** | `server/src/services/contracts/pricing.js`, `server/src/services/contracts/branding.js` (new), `server/src/services/contracts/stripeClient.js` (catalog uses configured packages), `server/src/scripts/stripeBootstrap.js` (reads configured packages; exports `syncCatalog`), `server/src/routes/settings.js` (alarm section + brand + packages + email provider + logo upload), `server/src/routes/brand.js` (new: public `GET /api/brand/logo`), `server/src/services/__tests__/contractPricing.test.js`, `server/src/services/__tests__/contractBranding.test.js` (new) | emails.js, routes/contracts.js, mailer.js, workers |
| **S2a templates / PDF renderer / emails** | `server/src/services/contracts/templates.js` (new), `server/src/services/contracts/templateDefaults.js` (new), `server/src/services/contracts/documentPdf.js` (new), `server/src/services/contracts/emails.js`, `server/src/services/contracts/agreementPdf.js`, `server/src/routes/contractTemplates.js` (new), `server/src/services/__tests__/contractTemplates.test.js` (new), `contractEmails.test.js`, `contractPdf.test.js` | routes/contracts.js, AlarmContract.js, mailer.js |
| **S2b account / codes / documents / contract routes** | `server/src/services/contracts/codes.js` (new), `server/src/services/contracts/wordlist.js` (new), `server/src/services/contracts/alarmAccount.js` (new), `server/src/services/contracts/contractDocuments.js` (new: build block data + render code sheet / welcome packet via documentPdf), `server/src/routes/contracts.js` (additions only), `server/src/services/contracts/envelopeSync.js` (completion tail: assign account + codes + pay link hook), `server/src/services/__tests__/contractCodes.test.js` (new), `contractDocuments.test.js` (new) | emails.js (call it, don't edit), templates.js, documentPdf.js (call them) |
| **S3 pay link / Resend / reminders / analytics / clients API** | `server/src/services/contracts/paylink.js` (new), `server/src/routes/portal.js` (add `POST /auth/paylink`, brand in `/me`, portal documents for code sheet / welcome packet), `server/src/services/contracts/portalTokens.js` (invite passes `payLinkUrl`), `server/src/services/resend.js` (new), `server/src/services/mailer.js` (provider switch), `server/src/workers/paymentReminderWorker.js`, `server/src/services/contracts/schedule.js`, `server/src/services/contracts/analytics.js` (new), `server/src/routes/contractsExtra.js` (new: analytics, clients, payments CSV, webhook log), `server/src/services/contracts/billing.js` (activation hook: welcome packet), `contractSchedule.test.js`, `contractAnalytics.test.js` (new), `contractPaylink.test.js` (new), `contractResend.test.js` (new) | routes/contracts.js, emails.js (call it), templates.js |
| **C1 monitoring nav / clients / revenue** | `client/src/components/contracts/MonitoringNav.jsx` (new), `client/src/pages/Clients.jsx` (new), `client/src/pages/Revenue.jsx` (new), `client/src/components/contracts/AnalyticsCharts.jsx` (new), `client/src/components/contracts/ct-monitoring.css` (new) | App.jsx, Layout.jsx (orchestrator wires routes/nav) |
| **C2 monitoring settings / template editors** | `client/src/pages/MonitoringSettings.jsx` (new), `client/src/components/contracts/settings/*.jsx` (new: BrandingForm, PackagesForm, RemindersForm, EmailProviderCard, InstallDefaultsForm, TemplateEditor, TemplateList, WebhookLog), `client/src/components/contracts/SettingsCards.jsx` (add a link card) | App.jsx, Layout.jsx |
| **C3 contract detail / lot card / new contract / portal** | `client/src/pages/ContractDetail.jsx`, `client/src/components/contracts/AlarmAccountCard.jsx` (new), `client/src/components/contracts/LotContractCard.jsx`, `client/src/components/contracts/NewContractModal.jsx`, `client/src/components/contracts/ContractSendModal.jsx` (lot filter copy only), `client/src/portal/*` | App.jsx, Layout.jsx |
| **Orchestrator** | `server/src/index.js` (mounts), `server/src/workers/index.js`, `server/src/scripts/seedBoot.js` (seed templates, migrate), `server/package.json` (test scripts), `client/src/App.jsx`, `client/src/components/Layout.jsx`, `.env.example`, README | |

Rules for every track: CommonJS on the server, plain JSX on the client, no new dependencies without noting it (axios, handlebars, pdfkit, stripe, nodemailer already exist), never log or return secrets, follow the existing patterns (`contractError`, `sendError`, `logContractEvent`, `handle()` wrapper, `claimFilter`, the `.card` / `.tiles` / `.badge` CSS). Tests are plain Node scripts run by `npm run test:contracts` (auto-discovers `contract*.test.js` in `server/src/services/__tests__`, uses `contractHarness.js`), no DB, no network.

## 3. Data model (foundation commit, already applied)

### Setting.alarm (additions)

```
requireClosedLot        Boolean   default false
brand { companyName 'Apex Surveillance', legalName, tagline, monitoringCentreName 'Apex Monitoring',
        phone '1-844-420-APEX (2739)', phoneDigits '18444202739', email 'Info@apexsurveillance.com',
        website 'apexsurveillance.com', address '', emergencyNumber '911',
        primaryColor '#F5A800', darkColor '#0B0B0B', emailFromName '', logoAsset '' (BrandAsset key, '' = bundled default),
        portalTitle 'Homeowner portal' }
accountPrefix 'AK'   accountDigits 5   accountSeq 84500   (next number = prefix + zero-padded ++seq → AK84501)
packages [ { key, label, desc, unitCents, lookupKey, stripePriceId, enabled, features[] } ]   default = the two code packages
taxBps 1300   taxLabel 'HST'   currency 'cad'   pricingUpdatedAt   pricingUpdatedBy   lastStripeCatalogSyncAt
failedPaymentReminderDays [1,3,7]   maxFailedPaymentReminders 3
paymentSetupNudgeDays 3   paymentSetupNudgeRepeatDays 4   maxPaymentSetupNudges 3
payLinkOnSign true   payLinkTtlDays 14   sendWelcomePacketOnActivation true   codeSheetInPortal false
install { installerName '', panelModel 'Qolsys IQ Panel 4', keypads '1 IQ Remote', sensors '', connection 'Wi-Fi and cellular', appName 'Alarm.com app' }
```
Also top-level: `email.provider` enum `auto|smtp|resend` (default auto = Resend when its key is set, else SMTP) and `resendHealth {ok, checkedAt, message}`.

### AlarmContract (additions)

```
package                 String (no longer an enum; validate with pricing.isValidPackage)
alarm {
  accountNumber ''  (unique sparse index, non-empty)   accountAssignedAt
  codesVersion 0   codesGeneratedAt   codesViewedAt   codesViewedBy
  users [ { name, type 'main'|'user', purchaserIndex } ]      // PIN holders; PINs live in AlarmSecret
  system { panelModel, keypads, sensors, connection, appName, notes }
  installationStatus 'pending'|'scheduled'|'installed'   installedOn (date-only 12:00 UTC)   installedBy   installNotes
  callList [ { name, relationship, phone } ]
  documents { codeSheet, welcomePacket (ContractDocument ids), codeSheetGeneratedAt, welcomePacketGeneratedAt, welcomePacketSentAt }
}
reminders { …, failedNoticeCount 0, lastFailedNoticeAt, failedNoticeForFailureAt }
paymentSetupNudgeCount 0
payLink { lastSentAt, sentCount 0 }
```

### New models

- `AlarmSecret { contract (unique), version, box, createdBy }` — `box` = `secretBox.encrypt(JSON.stringify({ passcode, duressPhrase, duressPin, pins: [{ name, type, pin }] }))`.
- `DocumentTemplate { key (unique), kind 'pdf'|'email', name, description, subject, title, subtitle, headerNote, cover, body, enabled, version, updatedBy, history[] }`.
- `BrandAsset { key (unique, 'logo'), contentType, data, size (≤ 2 MB), sha256, uploadedBy }`.
- `ContractDocument.kind` gains `code_sheet`, `welcome_packet` (singleton kinds, envelopeId '').
- `ContractEvent.type` gains `account_assigned, codes_generated, codes_regenerated, codes_viewed, document_generated, paylink_sent, system_updated, installed, welcome_packet_sent, settings_changed`.
- `env.resend { apiKey, from, configured }`, `env.encryptionKey` (APP_ENCRYPTION_KEY, derived from JWT_SECRET when blank; `env.encryptionKeyDerived`).

## 4. Shared contracts between tracks

### 4.1 Secret box (S2b implements in `codes.js`, exports `secretBox`)
`encrypt(plaintext) → 'v1:<iv b64>:<tag b64>:<ct b64>'`, `decrypt(box) → plaintext` (throws on tamper), AES-256-GCM, key = sha256(`alarm-codes:` + env.encryptionKey).

### 4.2 Placeholder context (S2a `templates.js` exports `buildContext({ contract, setting, data, codes, payment })`)
Every template (PDF and email) sees the same object. All values are strings or arrays; money is pre-formatted; nothing undefined (empty string instead).

```
brand.{companyName, legalName, tagline, monitoringCentreName, phone, phoneDigits, email, website, address, emergencyNumber, primaryColor, darkColor}
homeowner.{name ('Jordan Example' or 'Jordan and Casey Example'), firstName, primary.{name, email, phone}, names[]}
purchasers[] {name, email, phone, roleLabel}
packages[] {key, label, desc, unit, tax, total, unitCents, taxCents, totalCents, line}   // enabled packages at the configured prices; pricing.packagesLine = "$24.99/month for Basic Monitoring or $32.99/month for Smart Monitoring"
property.{address, lotNumber, projectName, model, closingDate}
account.{number, installedOn, installedBy, installationStatus, installationStatusLabel, monitoredBy}
system.{panelModel, keypads, sensors, connection, appName, notes}
package.{key, label, desc}   pricing.{unit, tax, total, taxLabel, taxRate ('13%'), unitCents, taxCents, totalCents}
contract.{number, status, statusLabel, signedAt, termsVersion, signingMode}
billing.{nextChargeDate, cardBrand, cardLast4, cardExpiry, status}
payment.{number, paidOn, periodStart, periodEnd, subtotal, tax, total, amountPaid, invoiceUrl, pdfUrl, failureReason, nextAttempt}
links.{portal, pay, payNow, setPassword, reset, contractAdmin}     // payNow / setPassword / reset only when `data` supplies them
codes.{passcode, duressPhrase, duressPin, pins[] {name, pin, type, typeLabel}}   // PDF context only, never in email context
callList[] {n, name, relationship, phone}
dates.{today, year}
owner.{name, email, phone}
```
Handlebars helpers registered by `templates.js`: `{{money cents}}`, `{{date d}}`, `{{upper s}}`, `{{{button url label}}}` (email only), `{{#if}}` / `{{#each}}` as usual. HTML escaping is on; email bodies are HTML, PDF bodies are plain text markup.

### 4.3 PDF markup (S2a `documentPdf.js` renders; S2b supplies block data)
Template body is plain text, rendered after Handlebars substitution. Line grammar:

```
# Heading                 section heading with a short brand-colour rule under it
## Subheading
text                      paragraph (adjacent lines join; blank line = new paragraph)
- item                    bullet (brand-colour square)
1. item                   numbered step (brand-colour circle with the number)
> text                    callout box (tinted with the brand colour)
Term :: description       definition row (bold term in a left column, text right) — consecutive rows form one table
---                       page break
[[block]]                 a generated block, see below
```
Blocks, rendered from `blocks` passed to the renderer (`renderDocumentPdf({ template, context, blocks, brand, logo })`):

| Tag | Data shape (S2b builds it) | Rendering |
| --- | --- | --- |
| `[[cover]]` | `{ title, subtitle }` | full-width dark cover band with the logo, title and subtitle (first page) |
| `[[account]]` | `{ rows: [[label, value]…] }` | two-column label/value grid |
| `[[system]]` | `{ rows }` | same grid |
| `[[codewords]]` | `{ items: [{ label, value, note }] }` | side-by-side callout boxes (Passcode / Duress phrase) |
| `[[usercodes]]` | `{ columns: ['User','PIN','Type'], rows: [[…]] }` | table, PIN column bold |
| `[[calllist]]` | `{ columns: ['#','Name','Relationship','Phone'], rows }` | table |
| `[[whotocall]]` | `{ cards: [{ label, value, note }] }` | two bordered cards |
| `[[emergencybar]]` | `{ text }` | tinted full-width bar, centred bold text |
| `[[signoff]]` | `{ lines: [] }` | "Welcome aboard, / The Apex Surveillance team" |
| `[[kv]]` | `{ rows }` | generic label/value grid |

Unknown block tags render as a muted "[block not available]" line, never throw. Page header (small logo left, `headerNote` right) and footer (`brand line · page x of y`) are drawn on every page except a cover page. Letter size, Helvetica, margins 54pt.

### 4.4 Emails (S2a `emails.js`)
`sendContractEmail({ contract, kind, data, to, attachments, force, actor, actorName })` keeps its signature. New kinds: `pay_link` (the magic-link email; `data.payLinkUrl` required), `welcome_packet` (`attachments` = the packet PDF). Rendering order: if `DocumentTemplate email_<kind>` exists and is enabled → render its `subject` and `body` with the context, wrapped in the brand layout; else the built-in builder. Context for emails never contains `codes`. The welcome email shows a primary "Set up your monthly payment" button when `data.payLinkUrl` is present, and the "create your password" link second.

### 4.5 Pay link (S3 `paylink.js`)
`signPayLink({ userId, contractId, tokenVersion, ttlDays }) → token` (HS256 JWT, `env.portal.jwtSecret`, `aud: 'paylink'`, `iss: 'genius'`, `sub: userId`, `cid`, `tv`, `jti`). `verifyPayLink(token) → { userId, contractId }` (throws on bad aud/exp/tokenVersion mismatch). URL: `${appUrl}/portal/pay?contract=<id>#t=<token>`. `POST /api/portal/auth/paylink { token }` sets the psid cookie (same as login), logs `portal_login` with `meta.via = 'paylink'`, answers `{ next: '/portal/pay?contract=<id>' }`. Portal page `/portal/pay` reads `#t=`, exchanges it, strips the hash, then continues to checkout.

`emails.payUrl(contractId)` stays the password-protected page; `paylink.payNowUrl(contract, user)` is the magic one. `portalTokens.inviteContractUsers` adds `data.payLinkUrl` when `setting.alarm.payLinkOnSign` and the contract is `awaiting_payment`; it records `payLink.lastSentAt` / `sentCount` and logs `paylink_sent`.

### 4.6 Account + codes (S2b `alarmAccount.js`, `codes.js`)
- `assignAccountNumber(contractId)` — `$inc alarm.accountSeq`, format `prefix + pad(seq, digits)`, CAS on empty `alarm.accountNumber`, logs `account_assigned`. Called in the completion tail (after package) and by `POST /:id/alarm/assign-account`.
- `generateCodes({ purchasers, users? })` (pure): passcode phrase and duress phrase from `wordlist.js` (two distinct capitalised words each, phrases distinct), main-user PIN + one PIN per additional user + duress PIN: 4 digits, no repeated digit runs (1111), no sequences (1234/4321), all PINs distinct and ≠ duress; uses `crypto.randomInt`.
- `saveCodes(contract, codes, { actor })` encrypts into `AlarmSecret` (version +1), sets `alarm.codesVersion/codesGeneratedAt`, logs `codes_generated` / `codes_regenerated` (never the values).
- `revealCodes(contract, { actor })` decrypts, logs `codes_viewed`, sets `codesViewedAt/By`, returns the plain object.
- Documents: `renderCodeSheet(contract)` and `renderWelcomePacket(contract)` → Buffer (templates `code_sheet`, `welcome_packet` via `templates.renderDocument`), `storeGeneratedDocument(contract, kind, buffer)` upserts `ContractDocument` (singleton kind) and sets `alarm.documents.*`, logs `document_generated`.
- Completion tail hook (`envelopeSync.completeEnvelope`, after step 1): assign account number, generate codes if none, seed `alarm.users` from purchasers (first = main), `callList` from purchasers with a phone, `system` from `setting.alarm.install`. Activation hook (`billing.afterBillingWrite` first `activated`): when `sendWelcomePacketOnActivation`, generate + store the welcome packet and email it (`welcome_packet`), claim on `alarm.documents.welcomePacketSentAt`.

### 4.7 API surface added

Admin (`/api/contracts`, S2b unless noted):
```
PATCH  /:id/alarm                      { system, callList, users, installationStatus, installedOn, installedBy, installNotes } → detail
POST   /:id/alarm/assign-account       → detail
POST   /:id/alarm/codes/generate       { regenerate: true } → detail (+ codes revealed once in the answer)
POST   /:id/alarm/codes/reveal         → { codes } (audited)
POST   /:id/documents/generate         { kind: 'welcome_packet'|'both', store: true } → detail ('both' = the welcome packet;
                                       'code_sheet' → 400 validation_failed: the code sheet is made on demand, never stored)
GET    /:id/documents/code-sheet.pdf   (inline, never stored unless ?store=1)
GET    /:id/documents/welcome-packet.pdf
POST   /:id/send-welcome-packet        → detail (generates if missing, emails with attachment)
POST   /:id/send-pay-link              { reveal?: true } → { urls: [{ email, url }], sent, revealed } + detail
                                       (S3 paylink, S2b route). `url` is the password-protected pay page unless
                                       reveal=true, which returns the magic #t= links and logs admin_action {revealed}.
                                       Skips map to errors: no_signer_email 400, invalid_state 409, package_missing 409.
GET    /clients?status&project&q&installation=pending|scheduled|installed&account=with|without&docs=missing&sort&page&limit
                                       (S3 contractsExtra) → { items, total, page, pages, summary: { total, withAccount, installed,
                                       installedRunning, scheduled, awaitingInstall, pendingInstall, scheduledInstall, awaitingPayment,
                                       active, pastDue, documentsMissing } } (installedRunning, awaitingInstall and its split count
                                       running agreements only: awaiting payment, active, past due, unpaid; installed and scheduled
                                       count every status)
                                       rows: contract row + alarm {accountNumber, installationStatus, installedOn, usersCount} +
                                       documents {signed, certificate, codeSheet, welcomePacket: {id, createdAt}|null} + payLink + codesVersion
GET    /analytics?months=12&project=   (S3) see §4.8
GET    /payments.csv?from=&to=&project= (S3)
GET    /clients.csv?status&project&q&installation&account&docs&sort   (S3 contractsExtra) the Clients list as CSV: account, installation,
                                       documents, codes version, pay link columns; never a code value (see §4.10)
GET    /webhooks?status=&limit=        (S3) WebhookEvent rows (no payloads)
POST   /webhooks/:id/retry             (S3)
```
Templates (`/api/contracts/templates`, S2a `contractTemplates.js`, mounted before `/:id` routes):
```
GET    /                               list (key, kind, name, enabled, version, updatedAt)
GET    /placeholders                   the context keys with a sample value, grouped, + block tags
GET    /:key                           full template (+ `default` text)
PUT    /:key                           { subject, title, subtitle, headerNote, cover, body, enabled, version? } → template (history +1; 409 invalid_state when `version` is stale)
POST   /:key/reset                     { version? } → default restored (same stale-version guard)
POST   /:key/preview                   { body?, subject?, contractId? } → { subject, html } (email) or { html: text preview } … for PDFs returns application/pdf when Accept: application/pdf or ?pdf=1
POST   /:key/test                      { to, contractId? } → marked test send ([Test] subject, no internal BCC; welcome_packet attaches the sample packet) → { ok, to, messageId, test: true, attachments }
```
Settings (`/api/settings`, S1):
```
PATCH  /alarm                          existing fields + requireClosedLot, failedPaymentReminderDays, maxFailedPaymentReminders, paymentSetupNudgeDays, paymentSetupNudgeRepeatDays, maxPaymentSetupNudges, payLinkOnSign, payLinkTtlDays, sendWelcomePacketOnActivation, codeSheetInPortal, accountPrefix, accountDigits, install{…}
PATCH  /alarm/brand                    brand fields
POST   /alarm/brand/logo               multipart 'file' (png/jpeg/svg ≤ 2 MB) → { logoUrl }
DELETE /alarm/brand/logo               back to the bundled default
PATCH  /alarm/packages                 { packages: [...], taxBps, taxLabel } (validates keys basic|smart|custom slugs, unitCents > 0) → alarm view; pricing.configure() afterwards
POST   /alarm/packages/sync-stripe     → stripeBootstrap.syncCatalog() result (ids), stores lastStripeCatalogSyncAt
PATCH  /email-provider                 { provider }
POST   /test/resend                    { to? } → verify (+ test email)
GET    /                               alarm view gains: brand, packages (configured), requireClosedLot, reminder knobs, install, logoUrl, email.provider, resend {configured, from, health}
```
Public: `GET /api/brand/logo` (S1 `routes/brand.js`, no auth, cache 1 h) streams the BrandAsset or the bundled `server/src/assets/apex-logo.png`; `GET /api/portal/brand` (S3) → `{ companyName, tagline, phone, email, website, primaryColor, darkColor, logoUrl, portalTitle }` (unauthenticated, for the login page too).

### 4.8 Analytics payload (S3 `analytics.js`)
```
{ months: [{ month 'YYYY-MM', mrrCents, activeCount, newActivations, churned, collectedCents, collectedTaxCents, failedCents, refundedCents }],
  kpis: { mrrCents, arrCents, activeCount, newThisMonth, churnedThisMonth, netNewMrrCents, collectedThisMonthCents, collectedLastMonthCents, collectedYtdCents,
          outstandingCents, pastDueCount, refundedYtdCents, failedRate30d, arpaCents, taxCollectedYtdCents, avgMonthsActive },
  packageMix: [{ key, label, count, mrrCents }], byProject: [{ projectId, name, accounts, active, mrrCents, collectedCents }],
  upcoming30d: [{ contractId, number, homeowner, chargeDate, totalCents }], aging: { d0_30, d31_60, d61_90, d90p } (cents + counts),
  generatedAt, testMode }
```
MRR history = for each month, Σ pricing.unitCents of contracts whose billing.startedAt ≤ month end and (endedAt null or ≥ month start). Pure helper `buildMonthlySeries(contracts, payments, now, n)` with tests.

## 5. Client

Design language: the existing admin look (Inter, indigo primary, `.card`, `.tiles`, `.badge`, `.chip`, `.compact-table`, `.toolbar`) plus `ct-admin.css`. New screens share `MonitoringNav` (tabs: Contracts · Clients · Revenue · Settings) rendered at the top of every monitoring page. Prefer real components over `prompt()`; keyboard-accessible; loading, empty and error states on every list; URL-persisted filters; numbers in tables right-aligned; money via `fmtMoney`.

- **Clients** (`/contracts/clients`): toolbar (search, status chips, project, installation filter), table or cards: homeowner names, address, account #, package, status badge, next charge, installed, documents (icons: signed agreement, certificate, code sheet, welcome packet with download or "Generate"), codes (version, Reveal), actions (Send pay link, Send welcome packet, Open). Summary tiles: accounts, installed, awaiting install, awaiting payment, documents missing.
- **Revenue** (`/contracts/revenue`): KPI tiles, 12/24-month charts (MRR line, collected vs failed bars, activations vs churn), package mix, by project, upcoming charges table, past-due aging, Export payments CSV, month range selector.
- **Monitoring settings** (`/contracts/settings`): tabs Branding (logo upload + preview, colours, contact, portal title), Packages & pricing (editable table, tax, Sync to Stripe button with result), Reminders & emails (every knob with help text; requireClosedLot), Installation defaults, Email provider (SMTP / Resend radio, test), Email templates (list → editor), Document templates (list → editor with PDF preview), Webhook log. Template editor: subject/body fields, placeholder palette grouped (click inserts at cursor), block tag palette for PDFs, live preview (debounced POST preview, iframe for email HTML, embedded PDF object for documents), "Send test to", "Reset to default", version history.
- **Contract detail**: new "Alarm account" card: account number (assign), installation status/date/installer, system fields, users (PIN holders) and call list editors, codes (masked dots, Reveal with confirm → shows values 60 s, Regenerate with confirm), documents row (Code sheet / Welcome packet: preview, generate & store, send packet), pay link (Send now, last sent), timeline shows the new events.
- **Lot card**: shows account number + installation badge when a contract exists.
- **New contract**: lot picker filters All / Closed / Appointment booked, hint text adapts to `requireClosedLot`.
- **Portal**: brand bar uses `GET /api/portal/brand` (logo, name, colour accent), login page branded, Documents section lists welcome packet (and code sheet when enabled), `/portal/pay#t=` magic-link exchange, support contact from brand.

## 6. Acceptance checklist (reviewers)

1. `npm test` green, `npm run build` green, `node -e "require('./server/src/index.js')"` not required (needs Mongo) but every new module `require`s cleanly.
2. With a blank `.env` (no Stripe/DocuSign/Resend): server boots, all monitoring pages render, templates seed, logo endpoint serves the bundled PNG.
3. Secrets: codes never appear in logs, events, MessageLog, CSV or list endpoints; reveal is audited; AlarmSecret box is unreadable without the key.
4. Pay link: expired or tampered token → 401; token survives a password set; bumping tokenVersion revokes it.
5. Pricing change: new contracts use the new price; existing contracts keep their snapshot; catalog gate compares against configured values; sync-stripe is idempotent.
6. Templates: a broken Handlebars body never crashes a send (falls back to built-in, logs a warning); reset restores defaults; preview for every template key works with a sample context.
7. PDFs: code sheet and welcome packet render with the bundled logo, placeholders filled, blocks positioned per template, page numbers correct; agreement still carries DocuSign anchors (contractPdf tests).
8. Reminders: worker honours the new cadence/caps; counters reset when a payment succeeds.
9. UI: no console errors, every action has busy/disabled state and shows server messages, responsive at 1100/900 px.

## 4.9 Exact module signatures (code to these; tracks run in parallel)

```js
// S2a  server/src/services/contracts/templates.js
buildContext({ contract, setting, data = {}, codes = null, payment = null, extra = {} }) → ctx   // §4.2, pure
renderText(body, ctx)  → string        // Handlebars, noEscape (PDF bodies)
renderHtml(body, ctx)  → string        // Handlebars, HTML-escaped, helpers money/date/upper/button
getTemplate(key)       → Promise<{ key, kind, name, subject, title, subtitle, headerNote, cover, body, enabled, version, isDefault }>   // DB row or templateDefaults
listTemplates()        → Promise<Array<…>>
saveTemplate(key, patch, { user }) / resetTemplate(key, { user })
renderDocument(key, { contract, setting, codes, blocks, logo, data }) → Promise<Buffer>   // loads template, builds ctx, renders body, calls documentPdf
renderEmail(kind, { contract, setting, data, payment }) → Promise<{ subject, html } | null>  // null = no enabled DB template → caller uses the built-in builder
placeholderCatalog()   → { groups: [{ name, items: [{ path, sample, description }] }], blocks: [{ tag, description, documents: ['code_sheet', …] }] }
seedDocumentTemplates() → Promise<void>   // insert missing defaults (called from seedBoot)

// S2a  server/src/services/contracts/documentPdf.js
renderDocumentPdf({ template: { title, subtitle, headerNote, cover }, bodyText, brand, logo /* Buffer|null */, blocks /* { [tag]: data } */, meta: { number, generatedAt } }) → Promise<Buffer>
parseMarkup(bodyText) → Array<{ type: 'heading'|'subheading'|'paragraph'|'bullets'|'steps'|'callout'|'definitions'|'pagebreak'|'block', … }>   // pure, tested

// S2a  server/src/services/contracts/templateDefaults.js
DEFAULTS: { [key]: { kind, name, description, subject?, title?, subtitle?, headerNote?, cover?, body } }  for keys:
  agreement  (title + intro + equipment paragraphs + numbered terms; blocks [[property]] [[purchasers]] [[packages]] [[signatures]] are drawn by agreementPdf, not documentPdf)
  welcome_packet, code_sheet,
  email_welcome, email_pay_link, email_welcome_packet, email_payment_nudge, email_upcoming_payment, email_receipt,
  email_payment_failed, email_card_expiring, email_password_reset, email_canceled, email_admin_alert

// S2a  emails.js additions
EMAIL_KINDS += 'pay_link', 'welcome_packet';  KIND_LABEL, EVENT_TYPE_FOR_KIND ('pay_link' → 'paylink_sent', 'welcome_packet' → 'welcome_packet_sent')
brandLayout(bodyHtml, { brand, contract }) → html   // header line with company name, footer "{companyName} · {phone} · {email} · {website}"
sendContractEmail(...) unchanged signature; uses templates.renderEmail first, builder fallback; sender name = brand.emailFromName || Setting.emailFromName

// S2b  server/src/services/contracts/codes.js
secretBox.encrypt(text) / secretBox.decrypt(box)
generateCodes({ purchasers = [], users = [] , rng = crypto.randomInt }) → { passcode, duressPhrase, duressPin, pins: [{ name, type: 'main'|'user', pin }] }   // pure given rng
isWeakPin(pin) → boolean      // repeats, sequences, '0000'
saveCodes(contractId, codes, { actor, actorName, regenerate }) → Promise<{ version }>
revealCodes(contractId, { actor, actorName, audit = true }) → Promise<codes>
// S2b  server/src/services/contracts/alarmAccount.js
formatAccountNumber(prefix, seq, digits) → 'AK84501'   // pure
assignAccountNumber(contractId, { actor, actorName }) → Promise<{ accountNumber, assigned: boolean }>
ensureAlarmDefaults(contractId, setting) → Promise<void>   // users from purchasers, callList from purchasers with phones, system from setting.alarm.install (only fills blanks)
// S2b  server/src/services/contracts/contractDocuments.js
buildCodeSheetBlocks({ contract, setting, codes }) → blocks   // pure
buildWelcomePacketBlocks({ contract, setting }) → blocks      // pure
renderCodeSheet(contractId, { actor }) → Promise<Buffer>
renderWelcomePacket(contractId) → Promise<Buffer>
storeGeneratedDocument(contractId, kind, buffer, { actor }) → Promise<ContractDocument (no data)>
sendWelcomePacket(contractId, { actor, actorName, force = false }) → Promise<{ ok, skipped?, error? }>   // claim on alarm.documents.welcomePacketSentAt unless force
onContractCompleted(contractId, { actor }) → Promise<void>   // called by envelopeSync.completeEnvelope after the package step: assign account, ensureAlarmDefaults, generate codes if codesVersion 0

// S3  server/src/services/contracts/paylink.js
signPayLink({ userId, contractId, tokenVersion, ttlDays }) → token
verifyPayLink(token) → { userId, contractId, tokenVersion }
payNowUrl(contract, portalUser, { ttlDays }) → url
issuePayLinksForContract(contractId, { actor, actorName, send = true }) → Promise<{ urls: [{ email, url }], sent }>   // emails kind 'pay_link' (or returns urls only when send:false)
// S3  server/src/services/resend.js
sendViaResend({ from, to, cc, bcc, subject, html, text, attachments, headers }) → Promise<{ messageId }>
verifyResend() → Promise<{ ok, message }>
// S3  mailer.js
providerInfo(setting?) → { provider: 'smtp'|'resend', configured: boolean, from }
verifyEmailProvider() → Promise<{ ok, message, provider }>
sendEmail({...}) unchanged signature (routes by provider; `fromName` option added for the brand sender name)
// S3  analytics.js
buildMonthlySeries({ contracts, payments, now, months }) → months[]   // pure
computeKpis({ contracts, payments, now }) → kpis                       // pure
analytics({ projectIds, months, now }) → Promise<payload §4.8>
clientsRows(filter) → Promise<{ items, total, page, pages }>           // reuses metrics.buildListFilter/pageParams, adds alarm + documents + payLink
paymentsCsv(filter) → Promise<string>
// S3  billing.js hook
afterBillingWrite(...) → when the 'activated' milestone is logged: require('./contractDocuments').sendWelcomePacket(id, { actor }) if Setting.alarm.sendWelcomePacketOnActivation (never throws; lazy require, catch + console.warn)
```

### 4.10 Changes from the final review pass (what the shipped code does beyond §3–§4.9)

- **Price table frozen at render time** — `AlarmContract.priceTable[]` ({ package, label, desc, unitCents, taxBps, taxCents, totalCents, taxLabel, currency }) + `priceTableAt` are written whenever the agreement PDF is rendered for a *draft* contract (DocuSign send, in-person send, `GET /:id/agreement-preview.pdf` for paper); the latest draft render wins (CAS on status `draft`). Completion (`envelopeSync.completeEnvelope`, paper `manual-signed`, `setPackageManually`) snapshots `pricing` from the stored table row via `pricing.snapshotFor(pkg, { priceTable })`; contracts without a table fall back to the configured price. The snapshot carries `label` and `taxLabel`; rows, detail and the portal expose `packageLabel` / `taxLabel` (`pricing.labelsFor`).
- **Checkout charges the snapshot** — `billing.createCheckoutForContract` compares `c.pricing` with the configured package/tax (`checkoutPriceMode`): equal → catalog price id; unit price differs → Checkout `price_data` on the catalog product at the snapshot amount (one `note` event, `metadata.pricedFrom = 'snapshot'`); tax rate differs → 409 `invalid_state` + one `alert` event + admin email, nothing created at Stripe.
- **Code sheet encrypted at rest** — `ContractDocument` rows of kind `code_sheet` store `data` as a `codes.secretBox` box (`encrypted: true`; `size` / `sha256` describe the plaintext PDF); the admin and portal downloads decrypt (`contractDocuments.openDocumentData`).
- **Pay-scoped portal sessions** — `POST /api/portal/auth/paylink` starts a session with `scope: 'pay'` (`middleware/portalAuth.js`); such a session may read `/me`, `GET /contracts/:id`, start checkout and poll `checkout-status`; billing-portal, reminders and document downloads answer 403 `password_required`. Setting a password (invite or reset) issues a full session. `/me` carries `scope` and `hasPassword`.
- **Pay-link tolerance only for the invite path** — `PortalUser.passwordSetVia` ('invite' | 'reset', written by `portalTokens.consumeToken`); `paylink.verifyPayLink` tolerates the single tokenVersion bump only when it came from the invite; a "forgot password" reset revokes outstanding pay links.
- **Welcome packet send is claim-then-confirm** — `alarm.documents.welcomePacketClaimedAt` (stale after 10 min), `welcomePacketAttempts`, `welcomePacketLastError`; `welcomePacketSentAt` is set only after a successful send; `contractTailWorker` retries activated contracts (billing started within 7 days, `sendWelcomePacketOnActivation` on, attempts < 5) and logs one alert at the cap.
- **Portal payload** — `publicContract` adds `companyName`, `welcomePacketOnActivation`, `welcomePacketSentAt`, `taxLabel`, `pricing.label/taxLabel`.
- **Account counter self-healing** — `seedBoot.migrateAlarmDefaults` arms `alarm.accountSeq 84500 / accountPrefix 'AK' / accountDigits 5` on every boot where no counter exists (never overwrites a stored one), so the first completion on an existing database numbers from AK84501.
- **Clients CSV** — `GET /api/contracts/clients.csv` (same filters as `GET /clients`: status, project, q, installation, account, docs, sort) → text/csv (BOM, nosniff, dated attachment): Homeowner(s), Emails, Contract, Status, Project, Lot, Address, Account, Installation, Installed on, Package, Monthly (pre-tax), Monthly incl. <tax label>, Next charge, Signed, Code sheet, Welcome packet, Codes version, Pay link sent, Last pay link; never any code value (`analytics.clientsCsv`).
- **Client** — package names, prices and the tax label come from the contract snapshot, then the configured packages (`GET /api/settings`), then the built-in defaults (`fmt.js` helpers, `bits.jsx usePricingConfig`); the Packages form honours `alarm.signing` (custom packages hidden until the signing form supports them); dialogs share `components/contracts/dialog.jsx` (`useDialogFocus`, `ActionDialog`); the Clients list renders stacked cards below 700 px.
