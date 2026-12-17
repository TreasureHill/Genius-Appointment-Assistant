# Alarm Monitoring v3 — custom clients, plan offers, cancel & restart, monitoring setup, portal, emails, documents, DocuSign checks

Status: design v2 (after an adversarial review against the code and the legal
research), December 2026. Scope: the **Alarm Monitoring** module. Genius
Appointments (SMTP emails, Calendly, projects/lots screens) must not change
behaviour, except that shared screens must tolerate a contract with no lot.

> **Legal note.** The agreement text, the cancellation/refund rules and the
> privacy wording follow research into Ontario's *Consumer Protection Act,
> 2002* (CPA), O. Reg. 17/05, PIPEDA and CASL done on 16–17 December 2026
> (`docs/legal/ontario-monitoring-clauses.md`). It is **not legal advice**. An
> Ontario lawyer must review the agreement, the statutory statement, the emails
> and the cancel/refund flow. The app never switches to the new agreement by
> itself: the owner publishes it (§8.1).

## 0. Owner decisions

| Question | Answer |
|---|---|
| Where do homeowners enter contacts and codes? | A portal page that opens **after signing**. Codes never go into DocuSign, emails or emailed PDFs. Staff can also enter them (paper / in-person). |
| Refund on an immediate cancel | **Staff choose each time** (no refund / last payment / unused days, plus *all payments* for legal cancellations). The server only stops a choice that gives the client less than the agreement or the law requires, unless staff record that the client agreed (§3.3). |
| Term | **Month-to-month**, no minimum, no cancellation fee. |
| Custom clients' equipment | **Monitoring only**: no equipment terms or fees; no builder install defaults (§1.4). |

---

## 1. Custom clients (contracts with no builder lot)

### 1.1 Data (`models/AlarmContract.js`)

* `project`, `lot`: optional (`default: null`).
* `clientType: 'lot' | 'custom'` (default `'lot'`).
* `clientKey: String` — household identity across restarts: `'lot:<lotId>'`
  or `'client:<24-hex>'`. A `pre('validate')` hook fills it **only when
  `this.isNew && !this.clientKey`** (lot → `lot:<id>`, otherwise a new
  `client:<id>`). Regenerate copies it explicitly.
* `createKey: String` (unique sparse index) — idempotency key from the
  custom-client wizard (§1.3).
* `property` gains `city`, `province`, `postalCode`. Custom clients require
  `address` (street) and `city`.
* Index swap (migration §12): drop `one_current_per_lot`; add
  `one_current_per_client` = `{clientKey: 1}` unique, partial
  `{isCurrent: true, clientKey: {$type: 'string'}}`; add `{clientKey: 1, createdAt: -1}`.
* Reads are mostly `lean()`: code must treat a missing `clientType` as `'lot'`
  (filters use `{clientType: {$ne: 'custom'}}` for lot clients).

### 1.2 Helpers (`services/contracts/clientLabel.js`, new, pure)

`isCustomClient(c)` (`c.clientType === 'custom' || !c.lot`), `propertyLabel(c)`
(lot: “Lot 12, Maple Grove”; custom: “14 King St W, Toronto”),
`propertyAddressLines(c)`, `householdName(c)`, `historyFilter(c)` (`{clientKey}`
when set, else `{lot}`). Everything that prints *where* the service is (DocuSign
subject, agreement, Stripe customer description, admin alerts, emails, portal,
lists) uses these.

### 1.3 API

`POST /api/contracts` — lot form (existing) or custom client:

```jsonc
{
  "lotId": "…",                         // lot client — or —
  "client": {
    "purchasers": [{ "name": "Jane Example", "email": "jane@example.com", "phone": "4165550100", "signs": true }],
    "property":   { "address": "14 King St W", "city": "Toronto", "province": "ON", "postalCode": "M5H 1A1" }
  },
  "createKey": "uuid-made-when-the-wizard-opened",   // custom only, required
  "confirmDuplicate": false,
  "offer": [ … ],                       // §2.2 (default = Settings offerDefaults)
  "signingMode": "remote",              // remote | in_person | paper
  "signingDetails": { … },              // §7.4
  "notes": "",
  "send": false                         // true = create and send
}
```

* Custom validation: 1–3 purchasers with names; for `remote`, at least one
  signer with a valid email; street and city.
* **Idempotency**: a replay with the same `createKey` returns the existing
  contract (200) and never sends twice.
* **Duplicates**: 409 `possible_duplicate {contracts:[{id, number, status}]}`
  when a *current* contract has the same primary signer email, or the same
  normalized street + postal code — unless `confirmDuplicate: true`.
* Lot-only rules (closing gate, buyers from `lot.buyers`, `saveToLot`) apply to
  lot clients only.

`PATCH /api/contracts/:id` (draft only): `purchasers`, `property` (custom),
`offer` (also **unsets `priceTable`/`priceTableAt`**), `signingMode`,
`signingDetails`, `notes`.

`GET /api/contracts`: rows gain `clientType`, `propertyLabel`; filter
`clientType=custom|lot`. `detail()` history uses `historyFilter(c)`. Lists,
metrics, analytics, Clients, LotDetail, eventLogger and every `populate` must
tolerate `lot/project: null`; project filters gain a “Custom clients” bucket.

### 1.4 Monitoring only

* `alarmDefaultsFor` does not fill `alarm.system` / `installedBy` for custom clients.
* Setup for custom clients collects contacts, passcode and duress word only;
  keypad PINs and duress PIN are hidden and rejected unless
  `Setting.alarm.programCustomPanels` is on (default off).
* Welcome packet / portal: “Connect & test” replaces “Installation” for custom clients.
* Agreement: the builder equipment clause only for lot clients (§8.3).

---

## 2. Plans: custom plans and choosing what to offer

### 2.1 Catalog

`signers.ANCHORS.packageFor(n)` (n = 1-based row) returns `\\gpk<n>\\`, so
`settings.signableKeys()` returns `null` and Settings lets the owner add plans
(1–12). **Catalog keys may not start with `c_`.** The old constants
`packageBasic/packageSmart` stay until S2 switches the radios (§14).

### 2.2 The offer

`offer: [{ key, source: 'catalog'|'custom', label, desc, unitCents }]` (max 6):

* `catalog`: a Settings plan; empty label/desc = catalog text; `unitCents: null`
  = catalog price, a number = custom price for this client (key stays the catalog key).
* `custom`: one-off plan; `label` 1–60, `desc` ≤200; server key `c_<6 base36>`.
* `unitCents`: integer **100–100000** (`pricing.LIMITS`); 0 is rejected
  (“The monthly price must be at least $1.00”).
* Empty offer = legacy (all enabled catalog plans). `Setting.alarm.offerDefaults`
  pre-ticks the send dialog (empty = all enabled).

`services/contracts/offer.js` (new — the only place that interprets offers):

| Function | Rule |
|---|---|
| `normalizeOffer(input, {catalog})` | clean rows or `validation_failed` (unknown/disabled catalog key, duplicates, bad price, 0 or >6 rows) |
| `offerQuotes(c)` | quote-shaped rows in offer order (tax from `pricing.getTax()`); `pricing.allQuotes()` for an empty offer |
| `offeredKeys(c)` | **draft → keys of `offerQuotes(c)`** (any stored table ignored); otherwise the frozen `priceTable`; else the offer |
| `isOfferedKey(c, key)` | membership in `offeredKeys(c)`; legacy (no table, no offer) → `pricing.isValidPackage` |
| `hasSignedPackage(c)` | `Boolean(c.package) && (isValidPackage(c.package) \|\| priceTableRow(c.priceTable, c.package) \|\| offer has key)` |
| `labelsFor(c)` | `{packageLabel, …}` from `c.pricing.label` (signed snapshot) → table row → catalog → key; custom keys group as “Custom plan” in analytics |

**Price table and the envelope** (one source of truth):
`sendContract` renders the agreement with `opts.onPriceTable(rows)`, builds the
plan radios (n = index + 1, `value = rows[n-1].package`) or the fixed plan from
**exactly those rows**, and aborts the send (claim released, no envelope) if
`freezePriceTable` did not write them (it must report failure). One row =
fixed plan (“Your plan: …”, no radios; completion sets `package` to that row,
`packageSource: 'docusign'`). Several rows = one required radio per row owned
by signer 1.

**Catalog-only checks to replace** (owner in brackets):
`billing.js:314` → `hasSignedPackage` + integer `c.pricing.unitCents` [S1];
`billing.js:332` → only call the catalog check in catalog mode (tax rate always
required) [S1]; `billing.js:335/:1273` → a key with no catalog entry, or
`c.pricing.unitCents` ≠ catalog, uses snapshot (`price_data`) mode [S1];
`billing.js:346` → custom keys use the custom product [S1]; `billing.js:368` →
`labelsFor` [S1]; `envelopeSync.js:321` → keep `c.package` when `isOfferedKey`
(one-row offers use that row's key) [S2]; `envelopeSync.js:452/:803/:863` →
`labelsFor` [S2]; `envelopeSync.js:719/:838` → `isOfferedKey`, message “Choose
one of the offered plans” [S2]; `docusign.js:694/:707` → accept only the
allowed keys passed in [S2]; `portalTokens.js:291` → `hasSignedPackage` [S4];
`contractTailWorker.js:119` → `package: {$nin: [null, '']}` [S2]; label sites in
`emails.js` (~281) and `templates.js` (~231) → `labelsFor` [S3]. The `package`
schema validator accepts `null`, a catalog key, or a key in this document's
`priceTable`/`offer` [F0].

### 2.3 Stripe

* Custom keys and non-catalog amounts use `price_data` at the signed amount
  with a shared product “Alarm monitoring — custom plan”:
  `Setting.alarm.stripe.customProduct = {test, live}` keyed by
  `env.stripe.mode`, verified with `products.retrieve` (active, livemode) before
  use, recreated on `resource_missing`.
* Split `assertCatalog` (`stripeClient.js` ~278–295) into `requireTaxRate()`
  (always) and `requirePrice(key)` (catalog mode only). Unsynced/disabled plans
  never block other checkouts.

---

## 3. Cancel, refunds, start again

### 3.1 Request (`POST /api/contracts/:id/cancel`)

```jsonc
{
  "confirm": "CANCEL",                    // still required
  "when": "now" | "period_end",           // legacy atPeriodEnd:false → "now"
  "refund": "none" | "last_payment" | "unused_days" | "all_payments",
  "initiatedBy": "customer" | "company",
  "reason": "…",                          // required, ≤ 500, staff-only (never sent to DocuSign)
  "customerAgreedToLess": { "note": "…" },   // §3.3 override
  "statutoryOverride": { "note": "…" },      // §3.3 override
  "s83": { "customerAskedToStartAt": "…", "keepCents": 0, "note": "…" }  // direct agreements only
}
```

* `sent` → void the envelope; DocuSign void reason is fixed “{{company}}
  withdrew this agreement” (“Replaced by a new agreement” on restart).
  Drafts keep **Delete**.
* `awaiting_payment` → `canceled`; expire the Checkout Session; pay links stop.
* `active | past_due | unpaid`:
  * `period_end` → `cancel_at_period_end` (refund must be `none`).
  * `now` → `subscriptions.cancel(sub, {prorate: false, invoice_now: false})`,
    **void the subscription's open invoices**, then the refund.
* Refund kinds (amounts net of each invoice's `amount_refunded`):
  * `last_payment` — latest paid invoice in full;
  * `unused_days` — `round(amountPaid × max(0, end − now) / (end − start))` of
    the latest paid invoice, period from its **subscription line** (the
    ContractPayment period), not `invoice.period_*`;
  * `all_payments` — every paid invoice, one refund each;
  * `none`.
* Basil API: an Invoice has no `payment_intent`/`charge`; use `invoice.payments`
  (expand) or `stripe.invoicePayments.list({invoice})`; refund by
  `payment_intent`, or by `charge` when the payment type is `charge`;
  `metadata.contractId`; idempotency key `cancel-refund-<contractId>-<invoiceId>`.
  The existing refund webhook keeps `totalPaidCents` net — the route never
  adjusts totals. Add `refund.updated`, `refund.failed`,
  `invoice.payment_action_required` to `HANDLED_EVENTS` and the Settings list.
* Refund failure: contract stays canceled, `cancel.refundStatus = 'failed'`,
  event `refund_failed`, `200 {ok: true, refund: {ok: false, message}}`.
* Every refund: event `refund_issued` + admin alert (amount, kind, staff name).

Contract field `cancel: {when, initiatedBy, refundKind, refundCents, refundIds,
refundStatus ('', 'succeeded', 'pending', 'failed'), refundError, emailPending,
notified, statutoryRule, override: {kind, note, by, at}, at, by}`.

### 3.2 Preview (`GET /api/contracts/:id/cancel-preview`)

`{canCancelNow, policy, lastPayment, unusedDays, allPayments, statutory: {open,
rule, endsAt}, minimum: {when, refund, reason}, recommended: {when, refund}}`.

### 3.3 Legal minimums (server-enforced; staff still choose)

* **Frozen policy**: `contract.cancelPolicy` = `Setting.alarm.cancelRefundPolicy`
  at send (`'end_of_month'` default | `'unused_days'`); legacy `''` = `unused_days`.
* **Statutory windows** (`services/contracts/statutory.js`, pure; only for
  contracts sent with `legalRules >= 2`, i.e. the published new agreement —
  legacy contracts get warnings only):
  * `direct_cooling_off` — direct agreement and now < copy received + 10 days;
  * `direct_no_copy` — direct, no copy recorded, now < signedAt + 1 year;
  * `internet_no_copy` — remote, copy not delivered within 15 days, now < signedAt + 30 days;
  * `late_start` — `monitoringStartedAt` empty and now > signedAt + 30 days (until it starts).
  When open, anything other than `when: now` + `all_payments` → 409
  `statutory_refund_required`, unless `statutoryOverride.note` (stored), or a
  valid `s83` (direct only; `keepCents ≤ days monitored × daily rate`).
* **Agreement minimums**: company-initiated → at least `unused_days`;
  customer + `unused_days` policy + now → at least `unused_days`; customer +
  `end_of_month` + now + `none` → allowed (the customer chose to stop early)
  but recorded. Below the minimum → 409 `refund_below_agreement` unless
  `customerAgreedToLess.note`. Ranking: all_payments > last_payment ≥
  unused_days > none.

### 3.4 One cancel email

Before calling Stripe the route stores `cancel` with `emailPending: when ===
'now'`. `afterBillingWrite` (and the `customer.subscription.deleted` webhook)
skip the `canceled` email while `emailPending` is true or `notified` is set.
For `now` the route sends the single email after the refund attempt, then sets
`emailPending: false, notified: true`. For `period_end` the route sends the
confirmation at request time (`data.cancel.scheduled = true`). Whenever
billing sends it (portal billing portal, dunning), it builds `data.cancel` from
`contract.cancel` + billing so the template always gets the same shape:
`{when, scheduled, effectiveAt, refundKind, refundCents, refundStatus,
cardBrand, cardLast4, initiatedBy, variant}`. The email is **always** sent once
the agreement was signed or anything paid (no `notify` flag); a restart with
`send: true` uses `variant: 'restart'` (“Your agreement ended today; a new
agreement is on its way to sign”).

### 3.5 Customer cancellation from the portal

Full sign-in + password: *Cancel my service* with the effective date (end of
the paid month, or today; for `unused_days` contracts today refunds unused
days). The server stores `cancelRequest {requestedAt, effectiveAt, by}`,
**immediately** schedules Stripe (`cancel_at` / `cancel_at_period_end`, or
cancels now) through `billing.scheduleCustomerCancel()` [S1 exports, S4 calls],
emails `cancel_requested` to every portal user of the contract, and alerts
staff. Staff finish in the Cancel dialog, pre-filled. `requestedAt` is the
notice date; a charge after it is flagged for refund. Unhandled after 1
business day → the alert repeats daily.

### 3.6 Start again (`POST /api/contracts/:id/regenerate`, extended)

From `declined | voided | canceled`. Body `{keepAccountNumber = true,
keepSetup = true, sameHousehold = true, offer?, signingMode?, signingDetails?,
send?}`. The new contract copies `project, lot, clientType, clientKey,
property, purchasers` (signing fields reset), `notes, signingMode, offer`,
`alarm.system, alarm.users, installation*`, `billing.customerId` (new Checkout
and card authorization still required).

* `keepAccountNumber`: old `accountNumber → ''`, `previousAccountNumber = n`;
  new gets `n` (unset first; roll back on failure). Event `account_number_moved`.
* `keepSetup` (honoured only when `sameHousehold` and the signer emails match
  the old ones, case-insensitive; otherwise forced off): copy `alarm.callList`
  and `codes.copySecret(fromId, toId)` — byte copy (no AAD) into AlarmSecret
  `{contract: toId, version: 1}`, new contract `alarm.codesVersion = 1`,
  `codesGeneratedAt`, `codesSource` copied, never the code sheet; `setup.status
  = 'needs_confirmation'`. Nothing is copied once the old contract's secrets
  were purged (§4.7). A later draft PATCH that changes the purchasers deletes
  the copied contacts and secret (event `setup_dropped_new_household`).
* Old: `isCurrent = false`, `replacedBy = new`; new: `regeneratedFrom = old`;
  event `restarted` on both.
* **DELETE of a restart draft**: delete the draft; give the number back
  (old `accountNumber = previousAccountNumber` when it is empty and matches);
  clear `replacedBy`, `isCurrent = true`; `AlarmSecret.deleteOne({contract: draftId})`.
* At send, existing portal users whose email matches a signer are linked to the
  new contract, so the portal shows “New agreement to sign”.

---

## 4. Monitoring setup — contacts and codes

### 4.1 Data

* `alarm.callList[]`: `name, relationship, phone, email, hasKeys` (order = call order).
* AlarmSecret codes (unchanged shape): `passcode` (spoken **disarm phrase**),
  `duressPhrase` (spoken duress word), `duressPin`, `pins[{name, type, pin}]`.
* `alarm.codesSource: '' | 'generated' | 'homeowner' | 'staff'` (who set the current codes).
* `alarm.codesMode: '' | 'homeowner' | 'generated'` — snapshot of
  `Setting.alarm.codesSource` at send (`''` legacy = generated). `'homeowner'`:
  the completion tail does not generate codes.
* `alarm.setup: {status: 'legacy'|'not_started'|'in_progress'|'submitted'|'needs_confirmation',
  contactsUpdatedAt, codesUpdatedAt, submittedAt, submittedBy, pendingSync,
  syncedAt, syncedBy, contactsConsentAt, contactsConsentBy, notes (≤500: pets,
  gate code…), reminderCount, lastReminderAt, purgedAt}`.
* `Setting.alarm`: `codesSource` (default `'homeowner'`),
  `setupRemindersEnabled` (true), `programCustomPanels` (false),
  `setupFeatureStartedAt` (set by the migration).

### 4.2 One validator, two copies

`server/src/services/contracts/setupRules.js` (authoritative) and
`client/src/lib/setupRules.js` (same rules, instant feedback):

* `MAX_CONTACTS = 8`, `MIN_CONTACTS = 1`, `MAX_PIN_USERS = 6`.
* Contact: name 1–80; phone 10–15 digits (`+1` ok); email optional/valid;
  relationship ≤40; `hasKeys` bool.
* Codes: passcode and duress word 3–40 chars (letters, digits, spaces, `'-`),
  different from each other (case/space-insensitive), not a purchaser's name;
  PINs 4 digits, not weak (`codes.isWeakPin`), all distinct incl. duress PIN,
  not the last 4 digits of any purchaser/contact phone, not the street number.
* `{value, errors: {'contacts.0.phone': 'Enter a 10-digit phone number', …}}`.
* `codes.generateCodes` and the *Suggest* buttons take an `exclude` set (those
  phone digits and the street number) and redraw on a hit.
* Staff `PATCH /:id/alarm` and the codes routes use the same rules.

### 4.3 Portal endpoints (full sign-in; pay-link sessions get the existing 403 `password_required`)

| Endpoint | Rule |
|---|---|
| `GET …/contracts/:id/setup` | status, limits, `canEdit`, codes flags (`set, updatedAt, hasPasscode, hasDuressPhrase, hasDuressPin, pins:[{name,type}]`), contacts — **masked after submit** (name, relationship, hasKeys, `••• ••• 1234`, `j•••@…`) |
| `POST …/setup/contacts/reveal` | `{password}` → full contacts; 10-minute edit window; event `contacts_viewed` |
| `PUT …/setup/contacts` | `{contacts, consent: true}` (else `consent_required`); after submit requires the reveal window; stores consent at/by |
| `PUT …/setup/codes` | when codes exist requires `currentPassword`; deletes any stored code sheet; `codesSource = 'homeowner'` |
| `POST …/setup/reveal` | `{password}` → code values (hidden again after 60 s in the UI); event `codes_viewed` |
| `PUT …/setup/notes` | pets, gate code, notes for responders (≤500) |
| `POST …/setup/submit` | ≥1 contact + codes (+ consent) → `submitted`, `pendingSync = true`, email `setup_received`, minimal admin alert; from `needs_confirmation` it confirms |

Open when the contract is current and signed (`awaiting_payment | active |
past_due | unpaid`). Changes after submit set `pendingSync` and send a minimal
admin alert. Every read/edit/reveal is logged (actor, IP, user agent); 3
reveals in 24 h → admin alert. Every password-checking endpoint uses the login
lockout (`failedLogins`), the IP limiter (10/15 min) and a per-user limit (5/15 min).

### 4.4 Staff endpoints (`routes/contractSetup.js`, mounted under `/api/contracts`)

`GET /:id/setup` (full values; audited), `PUT /:id/setup/contacts`,
`PUT /:id/setup/codes` (`codesSource = 'staff'`), `PUT /:id/setup/notes`,
`POST /:id/setup/mark-synced` (`pendingSync = false`, `syncedAt/By`, event
`setup_synced`), `POST /:id/setup/remind`. A staff save with complete codes and
≥1 contact sets `submitted` (submittedBy staff) and emails `setup_received`
(variant `entered_by_staff`, inviting a review). Code reveal stays the existing
audited action. `POST /:id/requests/:eventId/handled` (portal requests).

### 4.5 Reminders

Hourly (`paymentReminderWorker`): `setup_reminder` 2 and 5 days after
**activation** (or after signing when payment is already done) while status is
`not_started | in_progress | needs_confirmation`, max 2, only for contracts
with an explicit status and `signedAt ≥ setupFeatureStartedAt`, monitoring
send window. While `awaiting_payment`, no setup reminder — the payment nudge
carries a line “Next: set up your contacts and codes”. `setup_reminder` is a
personal kind; for a portal user without a password it carries a fresh invite
(set password → `/portal/setup?contract=…`).

### 4.6 Code sheet

Generated on demand (portal and staff), never stored, each generation audited.
Saving codes deletes any stored legacy code sheet. The portal offers it when
setup is submitted with homeowner codes, whatever `codeSheetInPortal` says
(that flag still governs generated/staff codes). `?verbal=0` leaves out the
spoken words.

### 4.7 Retention

Daily `retentionWorker`: contracts with `isCurrent: false` or status
`canceled | voided | declined` ended more than `SECRET_RETENTION_DAYS = 30`
ago (the number the agreement prints) → delete AlarmSecret and any code sheet,
empty `callList`, set `setup.purgedAt`, event `secrets_purged` (counts only).

---

## 5. Homeowner portal

### 5.1 Structure

Own lazily loaded chunk (`React.lazy` in `App.jsx`); `auth.jsx` and `api.js`
already exempt `/portal` and `/api/portal` — the signing pages live under
`/portal/sign` for that reason. Header with logo/company name and an agreement
switcher (“GA-2026-00042 · Active”, “GA-2025-00031 · Cancelled”), side
navigation on desktop, bottom tabs on phones (≤640 px), usable at 360 px.

| Page | Contents |
|---|---|
| **Overview** | Status hero; “New agreement to sign” card (restarts); next steps (Signed → Payment → Monitoring setup → Installation / Connect & test → Monitoring live); plan + monthly total; next charge; account number; emergency card (emergency number, monitoring centre 24/7 phone, office hours); recent activity |
| **Setup** | Contacts (add, remove, reorder, consent), codes (disarm phrase, duress word, PINs + duress PIN unless custom monitoring-only, *Suggest*, live rules, show/hide, `autocomplete="off"`), notes for responders, review & submit; afterwards masked view, *Change* and *Show* behind the password |
| **Billing** | Plan (price + HST = total), card + *Update card* (Stripe billing portal), next charge, payment history with receipts; *Pay now* when awaiting payment; past_due/unpaid → “Payment overdue” + *Pay now* (open invoice's hosted page) + *Update card*; reminder toggle |
| **Documents** | Signed agreement, DocuSign certificate, welcome packet, code sheet (§4.6), proof-of-monitoring letter (active and `monitoringStartedAt` set) |
| **Help** | When the alarm goes off, false alarms and fees, panic/duress, monthly test (call to put the system on test), fire/CO, contact details, **Send us a message** (question, update my details, service visit, put my system on test), **Cancel my service** (§3.5) |
| **Profile** | Name (display only), phone, email (read only), change password, sign out, sign out of all devices |

### 5.2 Endpoints (all full scope unless noted)

* `GET /api/portal/contracts/:id/activity` → last 20 events whose type is in
  `PORTAL_ACTIVITY_TYPES` as `{at, type, text}`; text is written by the server
  from the type and safe meta only (never messages, staff names or emails).
* `POST /api/portal/contracts/:id/requests` `{type, message}` — 5 per contract
  per day; writes the ContractEvent **directly** (500 if that fails), then
  `portal.openRequests += 1`, minimal admin alert (type + contract + link, never
  the message), confirmation `request_received`. The form says “Never type your
  codes or passcode here”.
* `POST /api/portal/contracts/:id/cancel` (§3.5, password).
* `PATCH /api/portal/me` `{name, phone}` — phone also updates
  `purchasers[i].phone` on the user's current contracts (matched by email), sets
  `pendingSync`, event `profile_updated`, admin alert.
* `POST /api/portal/me/password` `{currentPassword, newPassword}` — bumps
  `tokenVersion` and re-issues the caller's cookie.
* `POST /api/portal/auth/logout-all` — bumps `tokenVersion` (also ends pay links; the UI says so).
* `GET /api/portal/contracts/:id/documents/proof_of_monitoring`, code sheet on demand.
* `security_notice` email (personal, no values) to every portal user of the
  contract when codes, contacts or the password change, and on sign-out-all.

### 5.3 Public brand fields

Add `legalName, address, monitoringCentreName, monitoringCentrePhone,
monitoringCentrePhoneDigits, officeHours, emergencyNumber, phoneDigits` to the
portal's public brand fields.

### 5.4 Session and link security

* Pay-link sessions: `GET /api/portal/contracts/:id` returns only what the pay
  page needs (no account number, card, invoices, documents, setup).
* Pay links are issued and accepted only for `awaiting_payment`; otherwise the
  exchange answers `link_not_needed` and the page offers sign-in. Overdue emails
  carry the hosted invoice link.
* Logout revokes the token: JWTs get a `jti`; logout stores it in
  `PortalRevokedToken` (TTL at expiry).
* IP login limiter gets `skipSuccessfulRequests: true` (the per-email one has it).
* Portal cookie `secure` defaults to true when `APP_URL` is https
  (`COOKIE_SECURE=false` still wins).
* Every response: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
  `Strict-Transport-Security` when https, `app.disable('x-powered-by')`;
  `/portal` and `/portal/sign` keep `Referrer-Policy: no-referrer`. No CSP yet.

---

## 6. Emails

### 6.1 Shell (monitoring emails only)

`emails.brandLayout`: table-based 600 px, hidden preheader, header (logo
`<img>` when the logo is PNG/JPEG and `APP_URL` is https, `alt` = company
name; otherwise the name in brand colours), white card, footer with legal name,
**address**, phone, email, website and the locked line “You are receiving this
email about your alarm monitoring agreement with {{legalName}}.” Links: inline
`brand.darkColor` (or the primary darkened to ≥ 4.5:1 contrast), underlined.
`emailFormat.js` does not change (appointment emails stay as they are). Text
part = `htmlToText(body)` + plain footer. Under 100 KB.

Helpers: `{{{button links.payNow "Pay now"}}}` — **`button(url, label)` keeps
its argument order**; `{{#callout}}…{{/callout}}`; `{{#facts}}{{{fact "Plan"
plan.label}}}{{/facts}}`; `{{{divider}}}`. Helpers escape their arguments and
return SafeString. New URLs live under `links.*` (`links.sign`,
`links.setup`, `links.invoice`, `links.portal`). A test renders every default
and asserts each `href` starts with `https://`, `mailto:` or `tel:`.

### 6.2 What emails may contain

`buildContext(c, {forEmail: true})` omits `callList`, `alarm.users`, codes and
`setup.*`. `validateTemplate` rejects `email_*` templates that reference them
(`not_allowed_in_email`); the editor hides those groups for emails.
`adminAlertEmail` accepts `data.minimal = true` (title + account number + link;
no property, names or phones) — used for setup, request and security alerts.

### 6.3 Kinds

Rewrite every monitoring template with the helpers (`welcome`, `pay_link`,
`welcome_packet`, `payment_nudge`, `upcoming_payment`, `receipt`,
`payment_failed`, `card_expiring`, `password_reset`, `canceled`,
`admin_alert`) and add:

| Kind | Sent | Personal (no CC/BCC, one recipient) | Toggle | Data |
|---|---|---|---|---|
| `sign_request` | app-delivered signing, to the signer whose turn it is | yes | always | `{signerName, expiresAt}`, `links.sign` |
| `sign_reminder` | 2 and 5 days after it became their turn | yes | `signRemindersEnabled` | + `reminderNumber` |
| `agreement_copy` | signed copy when the welcome cannot go yet | yes | always | attachment |
| `setup_reminder` | §4.5 | yes | `setupRemindersEnabled` | `{reminderNumber}`, `links.setup` |
| `setup_received` | setup submitted / entered by staff | no | always | `{submittedAt, confirmed, variant}` |
| `request_received` | portal message | no | always | `{requestType, requestLabel}` |
| `cancel_requested` | portal cancel | no | always | `{requestedAt, effectiveAt, refundRule}` |
| `monitoring_started` | staff mark *Monitoring live* | no | always | `{startedAt}` |
| `payment_action` | `invoice.payment_action_required` | no | `sendFailedPaymentEmails` | `{amountCents, dueAt}`, `links.invoice` |
| `security_notice` | codes/contacts/password changed, sign-out-all | yes | always | `{what, at}` |

`welcome` and `agreement_copy` attach the signed PDF. Each kind needs
`EMAIL_KINDS`, `BUILDERS`, `KIND_LABEL`, `EVENT_TYPE_FOR_KIND`,
`isKindEnabled`, `PERSONAL_LINK_KINDS` where marked, an `email_<kind>`
default template and an editor sample context. `redactTokens` must scrub every
link token. Fix the welcome packet email's two “Questions?” paragraphs; copy
that says codes come on a sheet at installation now points to the portal.

### 6.4 Upgrading stored templates

`templates.upgradeDefaults()` at boot: for each **email** template whose stored
body/subject equals a known previous default (sha256 fingerprints in
`templateDefaults.LEGACY_FINGERPRINTS`), save the new default as a new version
(author `system-upgrade`). Otherwise mark `upgradeAvailable`. Document
templates (welcome packet, code sheet) follow the same rule. The **agreement is
never replaced automatically** (§8.1).

### 6.5 Editor

Raw Handlebars HTML stays (ReactQuill breaks tables) plus snippet buttons
(button, callout, facts, divider, placeholder), desktop/phone preview widths,
*Send test* of the unsaved draft, *Reset to default*, *Compare with default*,
the upgrade banner, and locked chips for required agreement blocks (§8.2).

---

## 7. Signing

### 7.1 Delivery modes

`Setting.alarm.signingEmail: 'app' | 'docusign'` (default `'app'`). At send the
effective mode is stored in `envelope.delivery` (enum `''|'app'|'docusign'`,
default `''` = docusign — envelopes already out keep today's behaviour). The
effective mode is `app` only when `mailer.isConfiguredFor('monitoring')`;
otherwise `docusign`, and the send event says why. Settings and the send dialog
show the effective mode.

### 7.2 App delivery

* Remote signers become embedded recipients (`clientUserId =
  'r<recipientId>-<contractId>'`); DocuSign sends them no email. *In-person is
  decided by `signingMode`, never by `clientUserId`* (metrics, signing-view
  filter, client buttons, model comment).
* Routing stays sequential. `sign_request` goes only to the signer(s) whose
  turn it is (lowest unsigned routing order), each once
  (`purchasers[i].signRequestSentAt`). When a recipient completes (Connect,
  `/sign/return`, poller), the next one gets theirs. For app envelopes the
  poller lists with `include=recipients` and compares recipient statuses.
* Link: `${APP_URL}/portal/sign#t=<token>` (fragment — never in server or proxy
  logs, scrubbed by `redactTokens`). Token = JWT `aud: 'sign'`, secret derived
  from `JWT_SECRET` (`config/env.js`), claims `cid, rid, eid, v`
  (`purchasers[i].signLinkVersion`; staff Resend bumps it so older links answer
  `link_replaced`), 45-day expiry.
* The page keeps the token in `sessionStorage` and shows a **review step** first:
  plan(s), price + HST = total, start, how to cancel, *Download PDF* (the exact
  unsigned PDF). Buttons: **Review and sign**, **Something is wrong** (text →
  portal request `agreement_correction` + admin alert), **Decline** (voids:
  “Declined by the client”). Stores `envelope.reviews[{recipientId,
  reviewedAt, pdfSha256}]`.
* `POST /api/portal/sign/view {token}` → `{url}` or `already_signed`,
  `link_expired`, `link_replaced`, `agreement_changed`, `not_available`,
  `waiting {waitingFor: 'Jane'}` (“Jane signs first — we'll email you when it's
  your turn”). 20/15 min per IP. Event `sign_link_opened`. `returnUrl =
  ${APP_URL}/portal/sign/done?c=<contractId>&r=<recipientId>` (no token).
* `POST /api/portal/sign/return {token, event}` → after `signing_complete`
  answers `signed_pending` (“Signed — confirming with DocuSign”) and allows at
  most 3 DocuSign checks (+0, +10, +30 s); then `{state: 'signed' |
  'waiting_for_others' | 'declined' | 'not_finished'}`.
* A skipped/failed `sign_request` logs `email_failed`, shows “Signing email not
  delivered” on the contract, retries, and alerts staff after 1 h. Staff Resend
  re-sends (DocuSign resend only for `docusign` delivery).
* `signReminderWorker` (hourly): reminders to the signer whose turn it is.
* The router is mounted at `/api/portal/sign` (outside the staff wall).

### 7.3 DocuSign delivery

Today's flow; subject and blurb from Settings (`docusignSubject`,
`docusignBlurb`, placeholders `{{company}}`, `{{property}}`), blurb adds “If
anything is wrong, do not sign — reply to this email.” The CC recipient name and
void reasons use `brand.companyName` (no “Genius”).

### 7.4 Direct agreements (in person, paper, or negotiated in person)

* `signingDetails = {place, solicitedBy, negotiatedBy, concludedBy,
  representativeTitle, negotiatedInPerson}`; `signing.isDirect = in_person ||
  paper || negotiatedInPerson`. It drives the statutory statement, the
  countersignature and the cooling-off rule.
* DocuSign direct envelopes add the company as the **last signer**
  (`companySigner {name, title, email, userId, recipientId, clientUserId,
  signStatus, signedAt}`, embedded, anchors `ANCHORS.companySignHere/
  companyName/companyDate`). In person: the staff user signs on the same device
  after the homeowners. Remote direct: the contract shows *Countersign* (embedded
  view for the staff user) once it is the company's turn.
* Paper: required checkboxes “Our representative signed” and “Copy handed to
  the client on [date]” (sets `documents.copyReceivedAt`).
* In-person completion asks “Copy given to the client?” (`POST
  /:id/copy-received`).

### 7.5 Copy of the signed agreement

`documents.copies[{email, sentAt, messageId, kind}]` is written only when a
send with the signed PDF attached succeeds; `copySentAt` = the earliest. A
missing PDF never sends the welcome without the copy (tail worker retries).
`needsAttention` never blocks the copy: `agreement_copy` now, the full welcome
later. No copy 24 h after signing → daily admin alert `copy_not_delivered`;
after 10 days a red banner on the contract.

### 7.6 Refresh exceptions (see §9)

In-person keeps today's 5-second refresh throttle and the return page keeps
POSTing `/refresh` up to 12 times in 60 s. Remote app returns: at most 3
checks per return (§7.2). Everything else follows the 15-minute rule.

---

## 8. Agreement and documents

### 8.1 Publishing the new agreement

`upgradeDefaults` never replaces the agreement; it marks `upgradeAvailable`.
Settings → **Agreement & legal** offers *Preview new agreement* and *Publish*.
Publish requires the brand details below and stores
`Setting.alarm.agreementApproval {termsVersion: '2026-12', publishedAt,
publishedBy, lawyerReviewed, reviewedOn, note}`; contracts sent after it get
`termsVersion = '2026-12'` and `legalRules = 2`. **Custom clients need the
published agreement** (send answers 409 `agreement_not_published`).

Required before Publish (409 `brand_incomplete` listing fields):
`legalName, address, phone, email, monitoringCentreName,
monitoringCentrePhone, privacyContact` and the checkbox “These details are
correct” (`legalDetailsConfirmedAt/By`). New brand fields:
`monitoringCentrePhone`, `monitoringCentrePhoneDigits`, `officeHours`.

### 8.2 Required blocks

The agreement template is editable prose plus fixed partials rendered from code
and shown as locked chips in the editor: `{{> planAtAGlance}}`,
`{{> statutoryStatement}}`, `{{> internetRights}}`, `{{> cancellationRights}}`,
`{{> refundsUnderLaw}}`, `{{> priceChanges}}`, `{{> feesDisclosure}}`,
`{{> agreementDetails}}`. `validateTemplate` rejects an agreement that lacks or
repeats one (`missing_required_block`). Numbers come from constants through
the context (`limits.maxContacts`, `limits.retentionDays`, notice days).

### 8.3 Outline (plain language)

Plan at a glance (box, page 1; for direct agreements it ends with the 12 pt bold
line “Your rights under the Consumer Protection Act, 2002 are on page 2 of this
agreement.”) → *statutory statement* (direct only; always **page 2**, boxed,
never split; 409 `statement_overflow` if it cannot fit) → *signing online:
your review, your copy and your rights* (internet agreements) → parties →
what we provide (monitoring only; technical requirements) → who answers your
alarms (monitoring centre named) → when monitoring starts → price, HST and every
charge (fee pass-through text) → how you pay → failed payments (no fees) → term
→ you can cancel at any time (portal *Cancel my service*, email, phone,
writing; frozen refund rule) → refunds under the law → changes to price or
terms (30–90 days' notice by email, right to cancel; direct agreements need
explicit consent) → adding/removing services → alarms, verification, false
alarms (police may refuse or suspend; panic/duress) → fire, smoke and CO → what
we need from you (call us to put the system on test; tell us about pets) →
emergency contacts (up to {{limits.maxContacts}}, each contact's consent) →
passcode, duress word and keypad codes (set in the portal; never emailed) →
what can interrupt monitoring → not an insurer → limit on responsibility (with
CPA, deemed warranty, death/injury, gross negligence and wilful misconduct
carve-outs; no shortened limitation period) → rights this agreement cannot take
away → equipment (**lot clients**: the builder addendum text and the one-time
price note; **custom clients**: “You own your equipment; this agreement covers
monitoring only”) → privacy (purposes, sharing, outside Canada, call recording,
contact) → after it ends (deletion after {{limits.retentionDays}} days) →
electronic signatures → if we end it → starting again → moving or selling →
notices → whole agreement → complaints and Ontario law → accessibility →
agreement details (date, place, solicited/negotiated/concluded by — direct) →
plan choice table → signatures (+ company signature for direct agreements).
No “PLACEHOLDER” text and no hard-coded company names.

New settings: `falseAlarmFeeText` (default: “If police or fire services charge
a false-alarm fee for your alarm, we pass it on at cost after sending you an
invoice. GTA police services currently charge about $130 to $240 plus HST per
false alarm.”), `cancelRefundPolicy`, `privacyContact`, `numberPrefix`
(default `GA`, new numbers only).

Context additions: `client.isLot/isCustom/propertyLabel/addressLines`,
`signing.mode/isInPerson/isDirect/place/solicitedBy/negotiatedBy/concludedBy`,
`fees.falseAlarmText`, `cancel.policy/policyText`, `privacy.contact`,
`plan.isFixed/rows`, `limits.*`, `monitoring.startedAt`.

### 8.4 Agreement PDF

Branded first page (logo/name, title, number, date, property), plan box,
numbered headings, bullets, boxed statutory statement (12 pt bold heading,
≥10 pt text), footer “Agreement GA-… · page x of y”. Markup keeps `#`, `##`,
paragraphs, `>` and numbered lines and adds `- ` bullets and `[[box]]…[[/box]]`
(`### Heading` inside = 12 pt bold). Plan anchors go through one helper,
`agreementPdf.planAnchor(row, i)` (S3 keeps the old basic/smart mapping; S2
switches it to `ANCHORS.packageFor(i + 1)` together with the radios). A
signature block is never split; anchors stay white 6 pt text.

### 8.5 Welcome packet, code sheet, proof of monitoring

`documentPdf` engine, redesigned (brand colours, cards, vector icons,
Helvetica; no new dependency):

* **Welcome packet**: cover (logo, household, address, account, plan, start);
  next steps; when your alarm goes off; false alarms (cancel, fees, police
  verification); panic and duress; monthly test; fire/smoke/CO; keep your house
  number visible from the street; keep keyholders current and able to attend
  within about 30 minutes; keep your details current (portal); how to cancel
  the service; privacy; contact card with the emergency number and monitoring
  centre phone. Custom clients: “Connect & test” wording.
* **Code sheet** (on demand): “CONFIDENTIAL — keep in a safe place”, account
  number, monitoring centre phone, disarm phrase and duress word (optional),
  PIN table, duress PIN, contacts in call order, instructions. Never emailed.
* **Proof of monitoring** (template `proof_of_monitoring`, on demand): letterhead,
  date, property monitored under account N since `monitoringStartedAt`, status
  today, contact for verification, “This letter is not a ULC certificate.”

### 8.6 Monitoring live

`monitoringStartedAt/By` on the contract; staff *Mark monitoring live*
(`POST /:id/monitoring-live`) emails `monitoring_started`. The plan box, the
statutory `late_start` rule and the proof letter use it. Migration: active
legacy contracts get `installedOn || billing.firstPaidAt`.

---

## 9. DocuSign checks every 5 minutes and the quick refresh

DocuSign allows one status check per envelope per 15 minutes (none after a final state).

* `docusignPoller` every **5 minutes**; asks only about envelopes not checked in
  15 minutes (`QUIET_MS` 15 min), batched; `include=recipients` for app envelopes.
* Completion retries back off ≥ 20 min per envelope (`envelope.completionRetryAt`).
* Each run stores `Setting.alarm.docusignPoll {lastRunAt, lastOkAt, lastError,
  lastErrorAt, checked, changed}`.
* `POST /api/contracts/:id/refresh` keeps `{refresh: {envelope, stripe,
  warnings}, ...detail}` and adds inside `refresh`: `checked`, `reason`
  (`checked | too_soon | final | no_envelope`), `lastCheckedAt`, `nextCheckAt`.
  Never asks DocuSign about final envelopes. Throttle on `max(lastSyncedAt,
  lastConnectAt)`: 15 min remote; in-person 5 s (unchanged); the stuck-completion
  bypass at most every 2 min.
* List rows add `envelopeStatus, sentAt, lastCheckedAt, nextCheckAt,
  signersSigned, signersTotal, setupStatus`.
* UI: ↻ on awaiting-signature rows and in the contract header; tooltip
  “Checked 4 min ago · next DocuSign check in about 11 min”; when not due a
  neutral note “DocuSign allows one check every 15 minutes — next at 3:45 p.m.”;
  pages re-read (GET) every 60 s while visible and on focus.
* Settings → DocuSign: “Checks every 5 minutes (each agreement at most every 15
  minutes — DocuSign's limit). Instant updates: On/Off (Connect)”, last run and
  error, Connect steps. Replace every “20 minutes” text.

---

## 10. Staff UI

* CSS: `.main .ct-head h2 {margin: 0}`; card titles 14 px semibold dark; badges
  `nowrap`; 8-px spacing scale.
* **Contracts**: 8 columns (Client, Property, Plan, Status, Signing/Setup, Next
  step, Updated, ↻); status chips; client-type filter; mobile cards < 760 px;
  **New contract** menu (*Builder lot* / *Custom client*).
* **Contract detail**: header (household, property, status pill, one primary
  next action), sections Overview · Billing · Monitoring setup · Documents ·
  Activity; banners (open portal requests, cancel request, copy not delivered,
  signing email not delivered, countersign needed, setup pending sync); Cancel
  dialog (§3, preview, legal minimums, overrides) and Start again dialog (§3.6).
  Fix: no “Send pay link” on active/past-due; “a.m..”/“declined..”; in-person
  signers not “Email sent”.
* **Clients**: *New client* wizard (Client → Plans → Signing → Review with
  agreement preview → *Save draft* / *Create and send*; `createKey`; duplicate
  warning) that opens the contract page after saving; “Custom” tag; “In
  progress” chip (draft/sent).
* **Offer builder** (send dialog and wizard): catalog checkboxes, per-client
  price, *Add custom plan*, sentence “The client chooses between … / signs for …”.
* **Settings**: Packages (add plans), **Agreement & legal** (brand legal
  details + confirmation, fee text, refund policy, privacy contact, number
  prefix, publish new agreement + lawyer review record), **Monitoring setup**
  (codes source, reminders, program custom panels), signing email mode +
  DocuSign subject/blurb, DocuSign check status, Stripe instructions (14 events,
  Snapshot payload).
* Phones: sidebar → top bar + drawer under 900 px; monitoring tabs scroll.

## 11. Other fixes

* **Test Resend** with a *Sending access* key: `verifyResend` returns `{ok:
  true, restricted: true, message}` on `401 restricted_api_key`, so the test
  email is sent and the card says the domain check was skipped.
* PackagesForm “not saved yet” hint (`'default'` vs `'defaults'`).
* Customer-visible “Genius” strings come from brand settings (portal reset
  message, CC name, void reasons).

## 12. Migrations (boot, idempotent, `[migration]` logs)

1. Contracts: fill `clientKey` (`lot:<lot>`) and `clientType: 'lot'` where
   missing; drop `one_current_per_lot`; `createIndexes()`.
2. Contracts signed before the release: `alarm.setup.status = 'submitted'` when
   they have codes or contacts, else `'legacy'`; active ones get
   `monitoringStartedAt = installedOn || billing.firstPaidAt`.
3. `Setting.alarm.setupFeatureStartedAt = now` if unset.
4. `templates.upgradeDefaults()` (emails and documents only).

## 13. Tests

Update tests that pin old shapes (contractPdf, contractDocusign,
contractWebhooks, contractBranding, contractPricing, contractStripe,
contractEmails, contractTemplates, contractResend, contractPortalRoutes,
contractCodes, contractDocuments) and add: `contractClients`, `contractOffer`
(incl. a `c_` plan through completion → invite → Checkout `price_data`),
`contractCancel` (preview, legal minimums, four refund kinds with a fake Stripe,
failure, single email), `contractStatutory`, `contractSetup`, `contractSign`
(token in fragment, no BCC, MessageLog without token, sequential turns,
fallback to docusign), `contractPortalSecurity`, `contractTemplateUpgrade`,
`contractRetention`. Tests stay database-free (`runContracts.js` convention).
`npm test` must stay green.

## 14. Build plan and file ownership

| Track | Owns |
|---|---|
| **F0 Foundation** | `models/{AlarmContract,Setting,ContractEvent,PortalUser}.js`; new `services/contracts/{offer,clientLabel,setupRules}.js`, `client/src/lib/setupRules.js`; `signers.ANCHORS` additions (`packageFor`, `companySignHere/companyName/companyDate`); **`index.js`** (migration calls, `/api/portal/sign` and `contractSetup` mounts, security headers) and **`workers/index.js`** registration — with stub files `routes/portalSign.js`, `routes/contractSetup.js`, `workers/signReminderWorker.js`, `workers/retentionWorker.js`, `models/PortalRevokedToken.js` for later tracks to fill; migrations 1–3 in `scripts/seedBoot.js` (+ an optional call to `templates.upgradeDefaults` when it exists) |
| **S1 Contracts & billing** | `routes/contracts.js` (create/patch/list/detail/delete/cancel/preview/regenerate/monitoring-live/copy-received/paper fields), `routes/contractsExtra.js`, `routes/settings.js`, `services/contracts/{billing,stripeClient,pricing,status,metrics,analytics,alarmAccount}.js`, new `statutory.js`, `codes.copySecret` + `generateCodes(exclude)`, Stripe part of `routes/webhooks.js` |
| **S3 Templates, emails, PDFs** | `services/contracts/{templates,templateDefaults,emails,agreementPdf,documentPdf,branding}.js`, render functions in `contractDocuments.js`, `routes/contractTemplates.js`, `models/DocumentTemplate.js`, `services/resend.js` |
| **S2 DocuSign & signing** | `services/contracts/{docusign,envelopeSync,signers}.js`, completion tail in `contractDocuments.js`, `workers/{docusignPoller,signReminderWorker,contractTailWorker}.js`, `routes/portalSign.js`, DocuSign part of `routes/webhooks.js`, `config/env.js` (sign secret), refresh/send/resend/signing-view/countersign handlers in `routes/contracts.js`, `agreementPdf.planAnchor` switch |
| **S4 Portal & setup** | `routes/portal.js`, `routes/contractSetup.js`, `middleware/portalAuth.js`, `services/contracts/{portalTokens,paylink,codes}.js` (except S1's two functions), `models/PortalRevokedToken.js`, `workers/{paymentReminderWorker,retentionWorker}.js`, `routes/brand.js` public fields |
| **C1 Staff client** | `client/src/pages/*` (monitoring pages), `client/src/components/contracts/*`, `Layout.jsx`, staff CSS |
| **C2 Portal client** | `client/src/portal/*` (incl. `/portal/sign` pages), `App.jsx` lazy route, portal CSS |

Order: F0 → (S1 ∥ S3) → (S2 ∥ S4) → server integration check → (C1 ∥ C2) →
review, browser walk as staff and homeowner, fixes → docs → PR.

### Review log

Design v2 adopts the review's fixes for: catalog-only checks that broke custom
plans; one price table for PDF and radios; price floor; sequential app
signing; delivery fallback without Resend; sign-link secrecy; copy delivery;
single cancel email; refresh exceptions; restart deletes and codes
bookkeeping; idempotent custom-client create; event and file ownership; Stripe
details; lean defaults; legal minimums and statutory windows; direct-agreement
countersignature; internet review step; statutory statement on page 2;
publishing the agreement; required blocks; frozen refund policy; portal
cancellation; brand completeness; retention; contacts out of emails; masked
contacts; password-check limits and notices; safe portal activity; legacy
setup status; helper argument order; monitoring-only custom clients;
features the agreement promises; code sheet on demand; consent record;
reminder pacing; link contrast; overdue payment; profile phone; request limits;
“Genius” strings; setup invites; duplicate clients; packet contents; portal
after restart; refund alerts.
