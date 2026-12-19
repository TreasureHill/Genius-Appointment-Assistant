# Alarm Monitoring v3 — custom clients, plan offers, cancel & restart, monitoring setup, portal, emails, documents, DocuSign checks

Status: as built, December 2026 (design v2 after an adversarial review against
the code and the legal research, then updated where the code review changed the
behaviour: see *Changes after review* at the end). Scope: the **Alarm Monitoring** module. Genius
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
* Setup for custom clients collects contacts, the disarm phrase and the duress
  word only; keypad PINs and duress PIN are hidden and rejected unless
  `Setting.alarm.programCustomPanels` is on (default off).
* One rule says whether keypad PINs are used for a client:
  `clientLabel.pinsRequiredFor(contract, setting)` (lot clients always, custom
  clients only with `programCustomPanels`). The setup pages, the staff codes
  routes, *Generate random codes*, the code sheet, the welcome packet and the
  emails (`client.pinsRequired`) all use it.
* For a client without PINs, *Generate random codes*
  (`POST /:id/alarm/codes/generate`, `codes.generateAndSave`) makes the disarm
  phrase and the duress word only: no PINs, no duress PIN, no PIN holders
  (`alarm.users`), and the *New codes* dialog shows no PIN table (the answer
  carries `pinsRequired`). The code sheet then has no Keypad codes section.
  PINs and PIN holders stored under an earlier setting are kept and still shown
  where they were.
* *Mark monitoring live* marks a custom client's system connected when it is
  not yet (§8.6).
* Welcome packet / portal: “Connect & test” replaces “Installation” for custom clients.
* Agreement: the builder equipment clause only for lot clients (§8.3).

---

## 2. Plans: custom plans and choosing what to offer

### 2.1 Catalog

`signers.ANCHORS.packageFor(n)` (n = 1-based row) returns `\\gpk<n>\\`, so
`settings.signableKeys()` returns `null` and Settings lets the owner add plans
(1–12). **Catalog keys may not start with `c_`.** The old constants
`packageBasic/packageSmart` stay until S2 switches the radios (§14).

The Plans and pricing save (`PATCH /api/settings/alarm/packages`) refuses two
changes. Deleting a catalog plan that a contract still uses answers 409 naming
the plan by its label (switch it off instead: it is no longer offered and those
contracts keep it). A new tax rate while sent agreements, or signed agreements
waiting for payment, show the current one answers 409 `invalid_state`, field
`taxBps`, naming at most 5 contract numbers (“and N more”). Drafts are priced
again at send, custom plans never block, switching a plan off is always
allowed, and live subscriptions keep the Stripe tax rate they started with.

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
* `requireTaxRate()` wants `STRIPE_TAX_RATE_ID` to be an active, exclusive
  Stripe tax rate with exactly the Settings percentage, in the current mode
  (`taxRateProblems`). Otherwise checkout is refused with
  `stripe_catalog_mismatch` (“Online payment is temporarily unavailable (Stripe
  tax rate check failed)”). A tax change therefore needs a new tax rate id:
  *Sync prices to Stripe* (`stripeBootstrap.ensureTaxRate`) finds or creates
  one with the new percentage and shows its id.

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
  adjusts totals. `refund.updated`, `refund.failed` and
  `invoice.payment_action_required` are in `HANDLED_EVENTS` (16 events) and
  the Settings list; *Test connection* checks that the Stripe endpoint sends
  every one of them (§10).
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
  * `late_start` — opens only when a recorded `monitoringStartedAt` is later
    than signedAt + 30 days (open from day 30 until that start). With no start
    date recorded it never opens; past day 30 it is `unconfirmed`: a staff
    warning on the contract and in the Cancel dialog, and `review` terms in the
    portal (§3.5).
  * Windows are judged on the **notice day** (the portal request, the staff
    `noticeOn`, or the recorded cancel), not the day staff press the button.
  * The copy-based windows (`direct_cooling_off`, `direct_no_copy`,
    `internet_no_copy`) apply only to contracts signed on or after
    `Setting.alarm.setupFeatureStartedAt`, unless a copy date is known
    (`documents.copyReceivedAt` / `copySentAt`): older contracts never
    recorded their copy.
  * Windows of agreements not sent with the published agreement are warnings
    only.
  * Charges made after the notice are refunded in full whatever staff choose
    (`afterNoticeSplit`). One-off invoices are kept apart (`otherPayments`) and
    refunded only when staff include them (`includeOtherPayments`).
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

A cancel email that failed is retried by the Stripe reconciler (hourly, up to 3
tries, for 7 days). `POST /:id/cancel-email` sends it again by hand
(`actions.cancel_email`, More → *Send the cancellation email again*); the
contract shows “The cancellation email did not go out” only for cancellations
on or after `setupFeatureStartedAt` (older ones never recorded it).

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

`billing.customerCancelTerms` decides what the page offers: `statutory` (an
enforced window is open at the notice: today only, every payment refunded),
`review` (a window that is not enforced, or a late start nobody confirmed:
staff decide, the page promises neither a refund nor none), `nothing_paid`, or
the frozen policy. A past-due or unpaid account can only end **today**
(`period_end` is refused: nobody paid for that period); the arrears stay due
unless staff void them in the Cancel dialog (`voidArrears`). A portal *Cancel
today* voids only invoices whose period starts on or after the notice. Two
submits at once act once (compare-and-set on the request).

### 3.6 Start again (`POST /api/contracts/:id/regenerate`, extended)

From `declined | voided | canceled`. Body `{keepAccountNumber = true,
keepSetup = true, sameHousehold = true, offer?, signingMode?, signingDetails?,
send?}`. The new contract copies `project, lot, clientType, clientKey,
property, purchasers` (signing fields reset), `notes, signingMode, offer`,
`alarm.system, alarm.users, installation*`, and `billing.customerId` only for
the same household with the same signers (new Checkout and card authorization
still required). A draft PATCH with new signers clears the copied customer and
the copied setup. `monitoringStartedAt` is never copied: the new agreement
records its own start.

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

* Staff code reveals and the staff code sheets (the setup and documents
  code-sheet PDFs, and a code sheet an older version stored, opened from
  `GET /:id/documents/code_sheet` or its id) share one budget: 30 an hour
  per staff user, then 429 `rate_limited` with `retryAfter` and a
  `Retry-After` header, before anything is decrypted. One admin alert (at most
  hourly per user) when a user reaches the codes of more than 5 agreements in
  the hour.
* The audited reads (`GET /:id/setup`, the setup and documents code-sheet
  PDFs, `GET /:id`, and every stored document from `GET /:id/documents/:kind`)
  refuse `Sec-Fetch-Site: cross-site` with 403.
* `GET /:id` masks the contacts once the agreement is past `sent` and never
  carries the notes (`setup.hasNotes`, `notesMark`).
* `contacts_viewed` is written at most every 15 minutes per staff user and
  contract; `codes_viewed` for a code sheet carries the IP and browser.
* The budget, the alert spacing and the view spacing live in memory: they
  reset on restart and assume one server process.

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
`POST /:id/documents/generate` never makes one: `kind: 'code_sheet'` answers
400 `validation_failed` (field `kind`) pointing to the on-demand code sheet
(`GET /:id/setup/code-sheet.pdf`), and `kind: 'both'` makes the welcome packet
only. Saving codes deletes any stored legacy code sheet. The portal offers it when
setup is submitted with homeowner codes, whatever `codeSheetInPortal` says
(that flag still governs generated/staff codes). `?verbal=0` leaves out the
spoken words.

### 4.7 Retention

Daily `retentionWorker`: contracts with `isCurrent: false` or status
`canceled | voided | declined` ended more than `SECRET_RETENTION_DAYS = 30`
ago (the number the agreement prints) → delete AlarmSecret and any code sheet,
empty `callList`, set `setup.purgedAt`, event `secrets_purged` (counts only).
Setups copied into a restart draft that was never sent are purged when the
replaced agreement passes retention; the draft stays usable (it is not marked
purged).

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
| **Setup** | Contacts (add, remove, reorder, consent), codes (disarm phrase, duress word, PINs + duress PIN unless custom monitoring-only, *Suggest*, live rules, show/hide, `autocomplete="off"`), notes for responders, review & submit; afterwards masked view, *Change* and *Show* behind the password; *Review and confirm* when a restart copied the setup (`needsConfirmation`) |
| **Billing** | Plan (price + HST = total), card + *Update card* (Stripe billing portal; `actions.manageCard` is false when `billing.customerShare` reports `inherited` or `otherBilling`, or when that check fails, and the page then says “To update your card, call us at … We take the new card by phone. Never email your card number.”), next charge, payment history with receipts; *Pay now* when awaiting payment; past_due/unpaid → “Payment overdue” + *Pay now* (open invoice's hosted page) + *Update card*; reminder toggle |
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
  the message), confirmation `request_received`. The form tells the homeowner
  never to type their codes or disarm phrase there.
* `POST /api/portal/contracts/:id/cancel` (§3.5, password).
* `PATCH /api/portal/me` `{name, phone}` — phone also updates
  `purchasers[i].phone` on the user's current contracts (matched by email), sets
  `pendingSync`, event `profile_updated`, admin alert.
* `POST /api/portal/me/password` `{currentPassword, newPassword}` — the same
  password rule as the emailed reset (400 `weak_password`, field
  `newPassword`); bumps `tokenVersion` and re-issues the caller's cookie.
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
`links.setup`, `links.invoice`, `links.portal`, `links.portalBilling` =
`/portal/billing?contract=<id>`). A test renders every default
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
| `agreement_withdrawn` | staff void or withdraw a sent agreement (app delivery only) | no (To/CC/BCC the household) | always (no toggle) | no prices or codes; the void and withdraw answers carry `{withdrawn: {delivery, email}}` |

Homeowner copy calls the spoken code the **disarm phrase**; the welcome packet
says once that the operator may call it the passcode (the agreement keeps its
wording until a new agreement is published). The setup reminder lists the
keypad PINs and the duress PIN only when `client.pinsRequired` (§1.4).

`welcome` and `agreement_copy` attach the signed PDF. Each kind needs
`EMAIL_KINDS`, `BUILDERS`, `KIND_LABEL`, `EVENT_TYPE_FOR_KIND`,
`isKindEnabled`, `PERSONAL_LINK_KINDS` where marked, an `email_<kind>`
default template and an editor sample context. `redactTokens` must scrub every
link token. Fix the welcome packet email's two “Questions?” paragraphs; copy
that says codes come on a sheet at installation now points to the portal.

The upcoming-payment, failed-payment and card-expiring emails send the client
to the portal Billing page (`links.portalBilling`), with a line to call when
*Update card* is not offered there. Every send answers a reason code when it
does not go out: `resend_not_configured`, `no_recipient`, `disabled`,
`in_progress`, `already_sent`, `not_available`, `template_error`,
`provider_error`. `GET /:id` adds `config.monitoringEmail` (configured or not)
for the contract page. `monitoring_started` and the documents speak of
monitoring as running only once it has started.

### 6.4 Upgrading stored templates

`templates.upgradeDefaults()` at boot: for each **email** template whose stored
body/subject equals a known previous default (sha256 fingerprints in
`templateDefaults.LEGACY_FINGERPRINTS`), save the new default as a new version
(author `system-upgrade`). Otherwise mark `upgradeAvailable`. Document
templates (welcome packet, code sheet) follow the same rule. The **agreement is
never replaced automatically** (§8.1). Boot logs: `[templates] seeded N
document template(s): …`, `[templates] upgraded N template(s) to the new
defaults: …`, `[templates] new defaults available (edited templates kept): …`.

### 6.5 Editor

Raw Handlebars HTML stays (ReactQuill breaks tables) plus snippet buttons
(button, callout, facts, divider, placeholder), desktop/phone preview widths,
*Send test* of the unsaved draft, *Reset to default*, *Compare with default*,
the upgrade banner (“A newer default wording is available”, *Compare with the
new default*, *Use the new default*), and locked chips for required agreement
blocks (§8.2). A placeholder the context does not know
(`templates.unknownPaths`) is a warning, not an error: `PUT` and the previews
return `warnings`, PDF previews send them in `X-Template-Warnings`, and the
editor asks “Save anyway?”. The same goes for an email body's `{{{x}}}` or
`{{& x}}` on a data path, or on a helper that prints plain text
(`templates.unescapedPaths`): it prints the value without HTML protection, so
the warning (`type: 'raw'`, `text`, `message`) says “`{{{x}}}` prints the text
without HTML protection: use `{{x}}`.” The email helpers that escape what they
print (`button`, `fact`, `divider`, the ones the defaults use) are left alone,
and subjects and PDF texts never escape, so they are not checked. Before the
new agreement is published, the agreement editor offers neither *Reset to
default* nor *Use the new default* (`GET /agreement` carries
`agreementPublished`); it says the new text comes with *Publish new agreement*
(Settings, Agreement & legal) and links there. The 409
`agreement_not_published` stays as the backstop. The `sentence` helper ends a value with a full stop
when it has none. The preview of a draft agreement prints the version it will
be sent with (`sendSnapshot`).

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
  answers `signed_pending` (“Signed — confirming with DocuSign”); the page
  re-reads at +0, +10 and +30 s, and those re-reads only read our copy. The
  server asks DocuSign only through `claimStatusCheck`: at most once per
  envelope per 15 minutes, shared with Connect, the poller and the other
  signer. Then `{state: 'signed' | 'waiting_for_others' | 'declined' |
  'declined_pending' | 'not_finished'}`; `declined_pending` shows “You chose
  not to sign” without *Return to signing*.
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
* The direct details are required before send or record (400
  `validation_failed` naming the field, with `problems[]`). “Who explained”
  and “who completes” default to the signed-in user; their job title is
  remembered. A paper draft prints fill-in lines for anything not recorded yet
  (`TITLE_FILL_IN`), never “Not recorded”.
* Admins can change the countersigner while the company's signature is still
  open: `POST /api/contracts/:id/countersigner {userId}`
  (`actions.change_countersigner`).

### 7.5 Copy of the signed agreement

`documents.copies[{email, sentAt, messageId, kind}]` is written only when a
send with the signed PDF attached succeeds; `copySentAt` = the earliest. A
missing PDF never sends the welcome without the copy (tail worker retries).
`needsAttention` never blocks the copy: `agreement_copy` now, the full welcome
later. No copy 24 h after signing → daily admin alert `copy_not_delivered`;
after 10 days a red banner on the contract.

### 7.6 Refresh exceptions (see §9)

`refreshDecision`: one early check (5-second throttle) per DocuSign return
from an embedded signing session this server opened (kept in memory, so it
ends with a restart); `POST /refresh {returnFor, event}`. The return page keeps
POSTing `/refresh` up to 12 times in 60 s, but only that first check can ask
DocuSign early. Remote app returns: §7.2. Everything else follows the shared
15-minute rule. `refreshPlan` itself is unchanged.

---

## 8. Agreement and documents

### 8.1 Publishing the new agreement

`upgradeDefaults` never replaces the agreement; it marks `upgradeAvailable`.
Until it is published, the editor's *Reset to default* and *Use the new
default* on the agreement answer 409 `agreement_not_published`: Publish is the
only way to the new agreement.
Settings → **Agreement & legal** offers *Preview new agreement* and *Publish*.
Publish requires the brand details below and stores
`Setting.alarm.agreementApproval {termsVersion: '2026-12', publishedAt,
publishedBy, lawyerReviewed, reviewedOn, note}`; contracts sent after it get
`termsVersion = '2026-12'` and `legalRules = 2`. Until then lot clients keep
the existing agreement and terms version (`sendSnapshot`). **Custom clients
need the published agreement**: send and the paper record answer 409
`agreement_not_published` (“Publish the new agreement first (Settings →
Agreement & legal): agreements for custom clients use it”). The lawyer review
record is optional at publish and can be saved afterwards (*Save review
record*); publishing cannot be undone.

Required before Publish (409 `brand_incomplete` listing fields):
`legalName, address, phone, email, monitoringCentreName,
monitoringCentrePhone, privacyContact` and the checkbox “These details are
correct” (`legalDetailsConfirmedAt/By`), cleared whenever one of those
fields changes. New brand fields: `monitoringCentrePhone`,
`monitoringCentrePhoneDigits`, `officeHours`, and the optional
`monitoringCentreCertification` (≤ 200 characters, Branding → *Certification
(only if true)*).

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
No “PLACEHOLDER” text and no hard-coded company names. The monitoring centre
paragraph adds “The monitoring centre is <listing>. This listing is a private
certification: it is not a government or police approval…” only when
`brand.monitoringCentreCertification` is set; the disclaimer that was always
printed is gone. The plan box line is “Plan :: {{plan.label}}”.
`signing.placeText` and `signing.negotiatedByText` are empty when nothing was
recorded.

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
  The PIN rows follow `codes.pinsRequired`: lot clients always, custom
  clients with `programCustomPanels`, and anyone who already has PINs on file
  (`client.pinsRequired` is the rule alone, without the PINs on file).
* **Logo plate**: a see-through logo goes on a white plate in PDFs and emails
  when at least 25% of its ink has less than 2:1 contrast with the dark band
  and less of it would be faint on white (`templateDefaults.logoNeedsPlate`).
  JPEG, opaque and unreadable logos stay as they are. The Branding preview
  uses the same rule.
* **Proof of monitoring** (template `proof_of_monitoring`, on demand): letterhead,
  date, property monitored under account N since `monitoringStartedAt`, status
  today (“Active until <date> (cancellation scheduled)” when an end is set:
  `monitoring.ending`, `monitoring.endsAt`), contact for verification, “This
  letter is not a ULC certificate.”

### 8.6 Monitoring live

`monitoringStartedAt/By` on the contract; staff *Mark monitoring live*
(`POST /:id/monitoring-live`) emails `monitoring_started`. The plan box, the
statutory `late_start` rule and the proof letter use it. Migration: active
legacy contracts get `installedOn || billing.firstPaidAt`.

Monitoring starts only once a custom client's system is connected and tested,
so for a custom client not marked connected the same once-only write sets
`alarm.installationStatus = 'installed'` (and `installedOn` = the start day when
it is blank) and logs one `installed` event (“System connected on … (recorded
with the monitoring start)”) before `monitoring_started`; the Clients and
contract pages then say *Connected*. A lot client is left as it is: its
install is a separate job whose date and installer print on its documents, so
staff record it. A custom client marked live before this rule existed is
connected once at boot (§12, migration 5), with the same day and no event.

It can also be recorded on a cancelled contract that is still to finish (More →
*Record when monitoring started…*): the date must be in the past and at most
one day after the end of service, and no email goes out. From day 21 without a
start date the contract shows “No monitoring start date recorded” (a warning;
an error after day 30), and the Contracts list's next step is “Record when
monitoring started (30-day start rule)”.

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
  (`checked | too_soon | final | no_envelope | not_configured`), `lastCheckedAt`,
  `nextCheckAt`. Never asks DocuSign about final envelopes. Throttle on
  `max(lastSyncedAt, lastConnectAt)`: 15 min, except one early check (5 s
  spacing) per return from an embedded signing session this server opened
  (`refreshDecision`, §7.6); the stuck-completion bypass at most every 2 min.
* List rows add `envelopeStatus, sentAt, lastCheckedAt, nextCheckAt,
  signersSigned, signersTotal, setupStatus`.
* UI: ↻ on awaiting-signature rows and in the contract header; tooltip
  “Checked 4 min ago · next DocuSign check in about 11 min”; when not due a
  neutral note “DocuSign allows one check every 15 minutes — next at 3:45 p.m.”;
  pages re-read (GET) every 60 s while visible and on focus.
* Settings → DocuSign: “Checks every 5 minutes (each agreement at most every 15
  minutes — DocuSign's limit). Instant updates: On/Off (Connect)”, last run and
  error, Connect steps. No screen or document says “20 minutes” for the
  checks any more (the completion retry above is a different, internal delay).

---

## 10. Staff UI

* CSS: `.main .ct-head h2 {margin: 0}`; card titles 14 px semibold dark; badges
  `nowrap`; 8-px spacing scale.
* **Contracts**: 8 columns (Client, Property, Plan, Status, Signing/Setup, Next
  step, Updated, ↻); status chips; client-type filter; mobile cards < 760 px;
  **New contract** menu (*Builder lot* / *Custom client*). *Updated* is the last
  change: reads kept for the audit (`codes_viewed`, `contacts_viewed`,
  `portal_login`, a `document_generated` that stored nothing) do not count.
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
  progress” chip (draft/sent). The installed / connected tile and the awaiting
  install / connection tile count running agreements only (awaiting payment,
  active, past due, unpaid: `summary.installedRunning` and
  `summary.pendingInstall`, with `scheduledInstall` in the second one's hint),
  and their lists filter the same statuses. Together they add up to the
  Accounts tile; cancelled clients are not counted.
* **Revenue**: the By project *Accounts* column counts billing accounts
  (active, past due, unpaid: `byProject[].accounts`), the same accounts as the
  *Billing accounts* tile and the MRR.
* **Offer builder** (send dialog and wizard): catalog checkboxes, per-client
  price, *Add custom plan*, sentence “The client chooses between … / signs for …”.
* **Settings**: Plans and pricing (add plans), **Agreement & legal** (brand legal
  details + confirmation, fee text, refund policy, privacy contact, number
  prefix, publish new agreement + lawyer review record), **Monitoring setup**
  (codes source, reminders, program custom panels), signing email mode +
  DocuSign subject/blurb, DocuSign check status, Stripe instructions (16 events,
  Snapshot payload, a note for endpoints set up before this release). *Test
  connection* also reads the webhook endpoints from Stripe
  (`stripeClient.checkWebhookEndpoint`) and reports, as problems, no endpoint
  for `APP_URL/api/webhooks/stripe`, an endpoint that is turned off, or the
  events it does not send (with a copy button); a key that may not list
  endpoints, or a listing that fails, is only a warning. “Prices match” comes
  from the catalog check alone (`settings.lastCatalogOk`: the stored
  `stripeHealth.catalogOk` once the Setting schema has that field, else
  “catalog matches” in the stored message), so a test that fails for the
  webhook alone leaves it on.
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
5. Custom clients whose monitoring started but whose system is not marked
   connected (§8.6): `alarm.installationStatus = 'installed'` and, when blank,
   `installedOn` = the monitoring start day in the business time zone. Runs
   after 1 and 2; lot clients are never touched; no event is written. Data
   from before v3 never matches (every older contract has a lot), so a first
   boot after the update prints nothing for it.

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

#### Changes after review

The code review changed the behaviour described in these sections, which now
read as built: status line; §2.1 (plan deletion and tax change guards); §2.3
(tax rate check); §3.1 (16 Stripe events); §3.3 (notice day, copy-based windows
for older contracts, late start, warnings only, refunds after the notice,
one-off invoices); §3.4 (cancel email retries and resend); §3.5 (portal cancel
terms, arrears, concurrent submits); §3.6 (Stripe customer and setup copied
only for the same household); §4.4 (reveal budget, cross-site guard, masked
contacts, view records); §4.7 (restart drafts); §5.1 (card updates by phone,
review and confirm); §5.2 (password rule); §6.1 (`links.portalBilling`); §6.3
(`agreement_withdrawn`, Billing page links, reason codes); §6.4 and §6.5 (boot
logs, upgrade banner, unknown placeholders, `sentence`, draft agreement
preview); §7.2 (return checks through `claimStatusCheck`,
`declined_pending`); §7.4 (required direct details, fill-in lines,
countersigner change); §7.6 (`refreshDecision`); §8.1 (before publishing,
certification field); §8.3 (certification wording, plan line); §8.5 (PIN rows,
logo plate, scheduled end); §8.6 (start date on cancelled contracts, banners);
§9 (no “20 minutes”, the refresh throttle); §10 (Plans and pricing, 16
events, webhook check, “Prices match”).

#### Owner decisions still open

* The start-again cancellation email says alarms are “not monitored under an
  agreement with us” until the client signs and pays: confirm with the
  monitoring centre (§3.4).
* The certification wording and the codes clause (the same for custom clients
  whose keypad PINs we do not hold) need the lawyer's review before
  publishing (§8.1, §8.3).
* Contracts signed before `setupFeatureStartedAt` get no copy-based windows
  unless the copy date is recorded (§3.3): record it where it is known, or
  decide on a one-off backfill of `documents.copySentAt` from the welcome
  emails already sent (they attached the signed PDF).
* Stripe customers shared by more than one household (older restarts):
  `npm run stripe:shared-customers -w server` lists them (read only). Their
  card updates go by phone (§5.1); a newer agreement not paid yet gets its own
  customer at Checkout (`ensureCustomer`). Moving a paying household to its
  own customer is a data change the app does not offer: decide whether it is
  worth doing.
* One run in Stripe test mode before going live: invoice payments, refund
  idempotency, voiding open invoices, `cancel_at_period_end`.
* A paper draft printed before a tax change and recorded after it shows the
  old rate: print it again (§2.1).
