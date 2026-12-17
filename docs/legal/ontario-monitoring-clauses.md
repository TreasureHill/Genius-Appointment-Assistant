# Ontario residential alarm monitoring agreement — research notes

> Research for drafting, December 2026. **Not legal advice.** An Ontario lawyer must review the agreement, notices, emails and the cancel/refund flow before use.


**Scope:** a monitoring-only service for homeowners in new-build GTA homes. Billing is monthly by card through Stripe. Customers sign through DocuSign (remotely or in person) or on paper. There is no fixed term.
**Research dates:** sources checked 16–17 December 2026.
**Status:** research for drafting the agreement and designing the app. **This is not legal advice. An Ontario lawyer must review the agreement, every notice and email, and the sign-up, change and cancellation flows before any customer signs.**

---

## 1. Key conclusions

1. **CPA 2002 governs and CPA 2023 is not in force.**
   - Comply now with the *Consumer Protection Act, 2002* (CPA) and O. Reg. 17/05.
   - Leave out anything the 2023 Act will prohibit, so the template still works after it is proclaimed.
2. **How the customer signs decides which rules apply.**
   - Remote DocuSign signing creates an *internet agreement*.
   - In-person signing (at the home or a builder's sales centre, on paper or tablet) creates a *direct agreement*. It requires a 10-day cooling-off period and a statutory statement copied word for word.
   - A phone sale creates a *remote agreement*.
   - Every one of these is also a *future performance agreement*, because the service is ongoing.
3. **Before signing, the customer must get three things:**
   - full disclosure: itemized prices with HST, every charge that may apply (including false-alarm fee pass-through), the monthly amount and how often it is charged, technical requirements, the start date, and cancellation and refund terms;
   - an express chance to accept, decline or correct errors;
   - a copy they can keep.
4. **Changing the price or terms of an ongoing agreement is tightly controlled.**
   - One route is explicit consent (O. Reg. 17/05 s. 41).
   - The other is a notice mechanism written into the agreement, with 30–90 days' notice and an unconditional right to cancel (s. 42).
   - A change that does not comply is "not effective".
5. **A statutory cancellation means a full refund within 15 days.**
   - Staff discretion over "what happens to the last payment" applies only to cancellations that are not statutory.
   - It can never give the customer less than the contract promises.
6. **Several common US-style alarm-contract terms are void in Ontario consumer contracts:**
   - arbitration that blocks a court action;
   - class-action waivers;
   - terms that negate the deemed warranty that services will be of reasonably acceptable quality;
   - shortened limitation periods.
   Under CPA 2023, caps on warranty claims and bans on reviews are added to the list. Including any prohibited term gives the consumer a 1-year cancellation right.
7. **Under PIPEDA, contacts, passcodes, duress words and PINs are highly sensitive.**
   - In 2024 the federal Privacy Commissioner found an alarm company's customer-portal safeguards inadequate.
   - Encrypt this data, collect as little as possible, log every access and never email codes.
8. **Under CASL:**
   - contract, payment-link, receipt, reminder and service emails do not need marketing consent, but they must identify the sender;
   - marketing emails need consent and an unsubscribe.
9. **GTA police services require or recommend verification before dispatch and charge false-alarm fees to the monitoring station.** The fees run from $130 to $240 + HST. The agreement must disclose any pass-through of these fees and explain verification and possible suspension of response.

## 2. Which consumer statute is in force (checked 2026-12-16)

| Law | Status | Official source |
|---|---|---|
| Consumer Protection Act, 2002, S.O. 2002, c. 30, Sch. A | **In force.** The current consolidation runs from 2025-12-11. The latest amendment (2025, c. 24, Sch. 5) covers rewards points only. | https://www.ontario.ca/laws/statute/02c30 |
| O. Reg. 17/05 (General) under CPA 2002 | In force | https://www.ontario.ca/laws/regulation/050017 |
| Consumer Protection Act, 2023, S.O. 2023, c. 23, Sch. 1 (Bill 142) | **Not in force.** Royal Assent was 2023-12-06. Section 120 says it comes into force on a day to be named by proclamation. No proclamation was found as of 2026-12-16, and its regulations are not final. | https://www.ola.org/en/legislative-business/bills/parliament-43/session-1/bill-142 |

**Evidence that CPA 2023 is not yet in force:**
- Bill 142 s. 120.
- An Ontario legal-information site still marked the 2023 Act "not yet in force" on 2026-12-16.
- CLEO publications dated September 2025 and September 2026 describe the 2002 rules as current.
- A March 2025 law-firm bulletin said the 2023 regulations were "likely a long way off". The proposals it described:
  - express consent as the default for amendments and continuations;
  - amendment by notice for indefinite-term contracts, with a right to terminate on 30 days' notice;
  - an effective end to automatic renewals;
  - cancellation "in the same manner" the contract was entered into;
  - disclosure of whether the term is fixed or indefinite, and of how escalation clauses work.

Re-check e-Laws before launch.

## 3. Which rules apply to each way of signing

| Channel | CPA 2002 category | Main rules |
|---|---|---|
| DocuSign link by email; the customer signs alone online | Internet agreement and future performance agreement. Internet rules govern (O. Reg. 17/05 s. 18). | <ul><li>Disclose before signing (CPA s. 38(1); Reg. s. 32).</li><li>The disclosure must be accessible: the customer must actually access it and be able to print and keep it (s. 38(3)).</li><li>Express opportunity to accept, decline or correct errors (s. 38(2)).</li><li>Copy within 15 days (s. 39; Reg. s. 33).</li><li>Cancellation rights: 7 days after receiving the copy if disclosure was missing; 30 days if no copy was given (s. 40).</li></ul> |
| In person at the home, a model home or a builder's sales centre, on paper or tablet (including DocuSign in-person signing) | Direct agreement: negotiated or concluded in person away from the supplier's place of business (s. 20(1)). Direct rules govern (Reg. s. 17). | <ul><li>Must be in writing and signed by **both** the customer and the supplier (s. 42; Reg. s. 35(1)).</li><li>Must name the people who solicited, negotiated and concluded the sale, and give the date and place.</li><li>Must include the verbatim statement "Your Rights under the Consumer Protection Act, 2002": at least 10-pt type with a 12-pt bold heading, on page 1 or referenced on page 1 (Reg. s. 35(1) para 11, s. 35(2)).</li><li>Cancellation: 10-day cooling-off from receipt of the written copy, or 1 year if the requirements are not met (s. 43).</li></ul> |
| Agreed by phone | Remote agreement and future performance agreement. Remote rules govern (Reg. s. 19). | <ul><li>Disclosure (s. 45; Reg. s. 37).</li><li>Express opportunity to accept or decline (Reg. s. 38).</li><li>Copy by the earlier of 30 days after the first bill and 60 days after the agreement (Reg. s. 39).</li><li>Cancellation rights (s. 47).</li></ul> |
| Signed at the company's own office | Future performance agreement | <ul><li>Must be in writing and delivered, with the prescribed content (s. 22; Reg. s. 24).</li><li>Express opportunity to accept, decline or correct (Reg. s. 25).</li><li>Cancellation if performance starts late (s. 23).</li></ul> |

**Notes:**
- An ongoing monthly service exceeds the $50 threshold in every category (Reg. ss. 23, 31, 34, 36).
- A builder's site is not the alarm company's place of business, so **treat every in-person signing as a direct agreement**. If builder staff introduce the service, they are the person who "solicited" the customer and must be named.
- The door-to-door ban (CPA s. 43.1 and O. Reg. 8/18, since 2018-03-01) does **not** cover alarm systems or monitoring. It covers furnaces, air conditioners, air cleaners, water heaters, water treatment equipment, duct cleaning and similar products. In-home sales are still subject to the unfair-practice rules.
- For each agreement, store:
  - the signing channel;
  - the place;
  - the names of the people involved;
  - when the copy was delivered.
  These fields drive the cancellation deadlines.

## 4. What every agreement must contain

The lists in O. Reg. 17/05 s. 24 (future performance), s. 32 (internet), s. 35(1) (direct) and s. 37(1) (remote) together require:
- the customer's name, plus the address for direct agreements;
- the supplier's legal name and business name;
- the supplier's phone number, the address of its business premises, and other contact methods such as email;
- a fair and accurate description of the services, **including technical requirements** (compatible panel, communicator, power, internet or cellular service);
- where and how the services are performed and, **if you hold out that someone else will perform them (for example a third-party monitoring centre), that person's name**;
- itemized prices including taxes;
- a description of each additional charge that applies or may apply, with the amount if it can reasonably be determined (for example false-alarm fees or optional service visits);
- for an indefinite term, **the amount and frequency of the periodic payments**;
- the terms and methods of payment;
- the start date and the ongoing performance dates;
- any extra cancellation or refund rights you choose to give;
- any other restrictions, limitations and conditions;
- the currency, if it is not Canadian dollars;
- the date of the agreement.

**General rules:**
- Disclosure must be **clear, comprehensible and prominent**, and in a form the customer can keep (CPA s. 5).
- Any ambiguity is read in the customer's favour (s. 11).

**The copy:**
- Emailing the signed PDF to the address the customer gave meets O. Reg. 17/05 s. 33(3) para 1. Either set DocuSign to attach the completed PDF to its completion email, or send the PDF yourself.
- A portal link alone, especially one that expires, is not enough.
- Keep the signed PDF, the DocuSign certificate of completion and the exact version of the disclosure the customer saw.

## 5. Changing the price or terms of a month-to-month agreement

**Explicit-consent route (Reg. s. 41; covers future performance, internet, direct and remote agreements):**
- Someone makes a proposal.
- The supplier gives an update of all the information that was required at signing.
- The customer agrees "explicitly and not merely by implication". Acknowledging receipt is not agreement.
- The change takes effect on the proposed date only if an updated written copy is given within 45 days.
- It is never retroactive.
- For a **direct agreement**, the updated agreement starts a **new cooling-off period** (s. 41(6)).

**Notice route (Reg. s. 42; covers future performance, internet and remote agreements, but direct agreements are not listed).** The original agreement must:
1. say which elements may change and at what intervals;
2. give the customer the alternative of terminating, or of keeping the existing agreement unchanged;
3. require advance notice.

The notice must:
- update all the required information;
- show the new text of every changed provision;
- give the effective date;
- give a free and easy way to respond;
- say what happens if the customer does not respond;
- be likely to come to the customer's attention;
- be given 30 to 90 days before the change.

The change takes effect on the later of the stated date and 30 days after the customer receives the notice. A change that does not comply "is not effective" (s. 42(7)).

**Related rules:**
- *Weller v. Reliance Home Comfort LP*, 2012 ONCA 360: the option to terminate must be unconditional.
- Adding a service or charge without consent makes it unsolicited, and the customer has no obligation to pay for it (CPA s. 13; Reg. s. 20 defines "material change").
- Under CPA 2023 (s. 19 and the proposed regulations), express consent is the direction of travel. **Getting an explicit "Accept" in the portal for every change is the approach most likely to survive the change in law.**
- A 2026 Ontario proposed class action about subscription enrollment, renewal and cancellation practices (Ont. S.C.J. file CV-26-00103995-00CP) pleads these sections, which shows the litigation risk.

## 6. Cancellation, refunds, and the staff "cancel immediately" action

| Situation | Deadline | Money | Source |
|---|---|---|---|
| Direct agreement, cooling-off | Until 10 days after the customer receives the written copy | Refund all payments within 15 days. Keeping "reasonable compensation" is allowed **only** if the customer solicited the service and asked for it to start within the 10 days. | CPA ss. 43(1), 96; Reg. ss. 35(2), 79, 83 |
| Direct agreement missing required content, or no copy given | 1 year after the agreement | Full refund within 15 days | CPA s. 43(2) |
| Internet agreement: disclosure, or the accept/decline/correct step, was missing | 7 days after receiving the copy | Full refund within 15 days | CPA s. 40(1) |
| Internet agreement: no copy within 15 days | 30 days after the agreement | Full refund | CPA s. 40(2) |
| Remote agreement: disclosure missing, or copy not given on time | 7 days after the copy, or 1 year | Full refund | CPA s. 47 (verify) |
| Service not started within 30 days of the start date | Any time before the service starts | Full refund | CPA s. 23; the direct-agreement statement |
| Unfair practice (misleading or unconscionable) | Rescission notice within 1 year | Refund and damages, possibly punitive damages | CPA ss. 14, 15, 17, 18 |
| Customer ends month-to-month service | As the contract says | As the contract says: either refund unused days, or service continues to the end of the paid month | Contract |
| Company ends service when the customer is not at fault | The contract's notice period | Recommended: refund the unused prepaid days within 15 days | Contract; CPA s. 15 |
| Company ends service for non-payment or breach | The contract's notice period | Refund any unused prepaid days | Contract |

**Other rules:**
- A notice may be given in any form that shows the customer's intent, by any means that proves the date. It counts as given when sent (CPA s. 92).
- If the refund is not paid in time, a customer who paid by credit card may ask the card issuer to reverse the charge (CPA s. 99; Reg. s. 85).
- Amounts charged without authority must be refunded on demand (s. 98; Reg. s. 84).

**Building the staff choice over "what happens to the last payment":**
1. **Statutory window open** (cooling-off, non-compliance or late start): force a full refund within 15 days. The only exception is the s. 83 compensation for direct agreements, and it needs a recorded customer request to start within 10 days.
2. **Customer's own month-to-month cancellation:** apply what the contract promises. Staff may give more (a goodwill full refund) but never less.
3. **Company cancels and the customer is not at fault:** refund the unused days.
4. **In every case:**
   - stop future Stripe charges immediately;
   - send written confirmation of the effective date, the refund amount and the date monitoring ends;
   - log who cancelled, why and when.

**Restarting after cancellation is a new agreement.** It needs:
- new disclosure;
- a new accept step;
- a new copy;
- a new payment authorization;
- for in-person signings, a new 10-day cooling-off period.

Do not reactivate the old contract or the old Stripe authorization. Either ask the customer to confirm the stored contacts and codes, or delete them and collect them again.

## 7. Unfair practices and void terms

**False, misleading or deceptive representations (CPA s. 14).** Avoid claims such as:
- "police-approved" or "registered with police";
- "guaranteed police response";
- "ULC-certified", when the monitoring centre is not listed;
- "guaranteed insurance discount";
- anything that misstates the customer's cancellation rights.

**Unconscionable representations (s. 15):** this includes terms so one-sided that they are inequitable, and undue pressure to sign.

**Consequences:** unfair practices are prohibited (s. 17). The customer may rescind and claim damages, including punitive damages (s. 18).

**Void or invalid terms under CPA 2002 and related law:**
- any waiver of CPA rights (s. 7(1));
- arbitration that prevents a Superior Court action (s. 7(2));
- class-action waivers (s. 8);
- terms that negate or vary deemed warranties, including the warranty that services are of reasonably acceptable quality (ss. 9(1), 9(3));
- **shortened or excluded limitation periods.** Only business agreements may vary them, and consumers are excluded (Limitations Act, 2002, s. 22: https://www.ontario.ca/laws/statute/02l24).

**Added by CPA 2023 s. 14(1) (not yet in force):**
- caps on warranty claims (para (d));
- terms that give the supplier rights in the consumer's goods (para (e));
- bans on reviews (para (f));
- bans on complaints to the Ministry (para (g)).

These terms are void (s. 14(2)). Their presence lets the consumer **cancel within one year** (s. 54), with a refund within 15 days (s. 59). Remedies in the Superior Court include up to three times the refund (s. 69).

## 8. "Not an insurer" clauses and limits on liability

***Deswal v. ADT LLC*, 2021 ONCA 475** (https://www.ontariocourts.ca/decisions/2021/2021ONCA0475.htm):
- The Court of Appeal upheld three clauses in a **residential** alarm contract:
  - "not an insurer";
  - "look exclusively to your insurer";
  - a cap at the greater of 10% of the annual service charge or $250.
- It applied *Tercon* (2010 SCC 4) and *Fraser Jewellers* (1997), 34 O.R. (3d) 1 (C.A.).
- The clause was not unconscionable: the limits were clearly set out in several provisions and there was no pressure to sign.
- The contract also disclosed that signals can be interrupted.
- **The CPA was not argued.**

**Risk under the CPA:**
- Under CPA 2002 ss. 7(1) and 9(3), a cap may be void when applied to claims for breach of the deemed quality warranty.
- Under CPA 2023 it would be expressly prohibited and would trigger the one-year cancellation right.

**Recommendation:**
- Keep the "not an insurer" statement.
- Keep a modest, prominent cap.
- Expressly carve out CPA rights (including the deemed warranty), death or personal injury, gross negligence and wilful misconduct.
- Do not shorten the time for making claims.
- Leave out broad customer indemnities and waivers of the insurer's subrogation rights unless the lawyer approves them.

*Uber v. Heller*, 2020 SCC 16 gives the two-part test for unconscionability: inequality of bargaining power plus an improvident bargain.

## 9. Payments through Stripe, HST and fees

- **Prices and taxes:**
  - Show HST (13%) as its own line and give the monthly total (Reg. ss. 24, 32, 35).
  - Do not advertise a monthly price that cannot be obtained because of mandatory fees. Sales tax is the only exception (Competition Act s. 74.01(1.1): https://laws-lois.justice.gc.ca/eng/acts/C-34/).
- **Card-on-file authorization** (following Stripe's documentation on saving cards for future payments, docs.stripe.com):
  - get the customer's authorization to save the card and charge it monthly;
  - state the amount, the timing and frequency, how to cancel and how to update the card;
  - email a receipt for every charge;
  - keep the authorization on record.
- **Do not change the Stripe amount until a valid s. 41 or s. 42 change has taken effect.**
- **Interest:** if a rate is stated per month, the yearly equivalent must also be stated, or interest is capped at 5% a year (Interest Act s. 4: https://laws-lois.justice.gc.ca/eng/acts/I-15/).
- **Failed-payment fees:** any fee must be disclosed in advance. The simplest course is to charge none.
- **False-alarm fee pass-through:**
  - disclose it before signing;
  - invoice the customer before charging the saved card;
  - have an accountant confirm whether HST applies when the fee is re-billed.
- **Collection agencies:** if you use one, it must be registered under the Collection and Debt Settlement Services Act.

## 10. Electronic signing and delivery

**Electronic Commerce Act, 2000, S.O. 2000, c. 17** (https://www.ontario.ca/laws/statute/00e17):
- an electronic signature satisfies a signature requirement (s. 11);
- a contract can be formed by clicking (s. 19);
- consent to electronic documents can be inferred from conduct (s. 3), but it is better to obtain it expressly.

**What the app must do:**
- A direct agreement must be signed **by both** parties, so in-person envelopes need a company countersignature step.
- Render the statutory statement on page 1 in at least 10-pt type with a 12-pt bold heading, or put a 12-pt bold notice on page 1 saying where it appears.
- For paper signings, hand over a signed copy on the spot and record the date it was received. The cooling-off period starts only once the customer has the copy.
- Turn on DocuSign's electronic record and signature disclosure, with wording tailored to Canada.

## 11. Privacy (PIPEDA)

**Which law applies:**
- PIPEDA (S.C. 2000, c. 5: https://laws-lois.justice.gc.ca/eng/acts/P-8.6/) governs commercial personal information in Ontario. Ontario has no general private-sector privacy statute.
- Bill C-36 (45-1), a federal privacy reform bill introduced on 2026-06-15, was at second reading as of 2026-11-30 (https://www.parl.ca/legisinfo/en/bill/45-1/c-36). It is not law.

**Duties under Schedule 1:**
- accountability, including a named privacy officer and contracts with processors such as Stripe, DocuSign, the email provider, the host and the monitoring centre (4.1, 4.1.3);
- identifying purposes at or before collection (4.2);
- meaningful consent (4.3);
- limiting collection to what is necessary (4.4);
- limiting use, disclosure and retention (4.5);
- safeguards proportionate to sensitivity (4.7);
- openness (4.8);
- giving people access to their information within 30 days (4.9; s. 8(3)).

**Emergencies:** information may be disclosed without consent in an emergency that threatens life, health or security. The person must then be told in writing without delay (s. 7(3)(e)).

**OPC PIPEDA Findings #2024-002 (2024-03-28), about an alarm company's customer portal:**
- The portal exposed emergency contacts (including who holds a key), device lists and device locations.
- The OPC called this sensitive because it "could potentially be leveraged by a malicious actor to assist in gaining unauthorized access to a customer's home".
- The safeguards complaint was well-founded.
- The OPC recommended activity logging, escalation protocols and staff training.

**Emergency contacts** are third parties' personal information:
- have the customer confirm that each contact agreed to be listed;
- consider telling each contact that they were added;
- use their details only to verify alarms and respond to emergencies.

**Call recording (OPC guidance):**
- tell callers at the start of the call that it is recorded and why;
- a caller who continues after being told has given implied consent;
- say in the agreement too that calls are recorded.

**Processing outside Canada (OPC 2009 cross-border guidelines):** tell customers if Stripe, DocuSign, the email provider or the host processes data outside Canada, and that foreign authorities may be able to access it.

**Breaches (PIPEDA ss. 10.1–10.3; Breach of Security Safeguards Regulations, SOR/2018-64):**
- report to the OPC any breach that creates a real risk of significant harm;
- notify the affected people, and any organizations that can reduce the harm;
- keep a record of **every** breach for 24 months.

Exposure of passcodes, duress words or entry codes would almost certainly meet the reporting threshold.

## 12. Security design for the contact list, PINs, duress code, passcode and codes sheet

This section applies PIPEDA principles 4.4 and 4.7, the OPC's 2024-002 findings and industry practice. These are recommendations, not prescribed rules.

1. **Where to collect.**
   - Only after signing, inside the authenticated customer portal.
   - Never by email reply or an open web form.
   - Make portal links expire quickly, and consider a one-time code before the codes page opens.
2. **Separate fields.**
   - A spoken **passcode** (the "disarm phrase").
   - A spoken **duress word**, which must be different from the passcode.
   - An optional keypad **duress code**.
   - Optional keypad **user PINs**. Collect these only if you actually program panels. Otherwise store only user names and user numbers.
3. **Validation.**
   - The duress word must differ from the passcode.
   - Reject the customer's name, address or phone number as a code.
   - PINs must be 4–6 digits, with no trivial sequences.
4. **Storage.**
   - Encrypt the fields in the application, with keys kept outside the database.
   - Keep codes out of logs, analytics, error trackers, CSV exports and emails.
   - Make backups expire.
5. **Display.**
   - Mask codes in the admin UI.
   - "Reveal" requires a role permission and records who, when and why.
   - Rate-limit reveals and alert on unusual access.
6. **Codes sheet PDF.**
   - Generate it on demand inside the portal. Do not attach it to emails.
   - Mark it "Confidential – keep in a safe place".
   - Let the customer choose whether the passcode and duress word are printed.
   - Do not keep generated copies.
7. **Sending to the monitoring centre:** use a secure channel and record each sync.
8. **Changes:** customers can change codes at any time. Keep a history of who changed what and when, but not the old values.
9. **Phone procedure:** operators verify the caller with the passcode before discussing the account, and never read codes out.
10. **Deletion:** delete codes and contacts within a fixed time after the agreement ends, and have the monitoring centre do the same.
11. **Preparedness:** have a breach-response plan and train staff.

## 13. CASL and the app's emails

The rules come from CASL (S.C. 2010, c. 23: https://laws-lois.justice.gc.ca/eng/acts/E-1.6/), SOR/2013-221 (https://laws-lois.justice.gc.ca/eng/regulations/SOR-2013-221/) and the CRTC regulations, SOR/2012-36.

| Email | CASL position | What it must include |
|---|---|---|
| Contract for signature (DocuSign) | No consent needed: the quote was requested or the email facilitates a transaction (s. 6(6)(a)–(b)). It is fully exempt if sent in response to the customer's request (SOR/2013-221 s. 3(b)). | Sender identification and contact details. No promotions. |
| Payment link, receipts | Facilitates, completes or confirms the transaction (s. 6(6)(b)) | Same as above |
| Payment reminders, failed-payment notices, suspension notices | Notice or enforcement of a contractual obligation (SOR/2013-221 s. 3(c)), or not commercial at all | Factual tone; sender identification |
| Price-change notices, welcome packet, how-to guides | Factual information about the subscription or service (s. 6(6)(c)–(e)). Price-change notices are also legal notices. | Sender identification, plus an unsubscribe if the email counts as a commercial electronic message |
| Messages to emergency contacts | Not commercial if purely informational | Sender identification and why they are being contacted. No marketing. |
| Promotions, upsells, referrals, newsletters | Consent needed. Implied consent lasts 2 years after a purchase or contract, or 6 months after an inquiry; otherwise get express consent. | Sender identification and an unsubscribe that takes effect within 10 business days and works for 60 days (s. 11) |

- Section 6(6) exempts these emails only from the consent requirement. **The identification and unsubscribe requirements still apply** to commercial electronic messages.
- The sender must prove consent (s. 13).
- Penalties reach $10M per violation.
- Keep promotions out of transactional templates.
- Lock the sender-identification footer in editable templates.

## 14. Police and fire false-alarm rules in the GTA (checked 2026-12-16/17)

| Service | Verification before police dispatch | False-alarm fee | Billed to | Suspension and other rules |
|---|---|---|---|---|
| [Toronto Police](https://www.tps.ca/services/understanding-alarm-response/) | Required since 2018-09-10: audio, video, multiple zones or an eyewitness. **Panic, hold-up and duress alarms are exempt.** | $130. The TPS pages do not say whether HST is added. | Monitoring station | <ul><li>A special caution notice after 2 false alarms.</li><li>After 4 in 365 days, response is suspended for 365 days, starting 14 days after the 4th.</li><li>Only the station may appeal.</li><li>Fee disputes must be made within 90 days of the invoice.</li></ul> |
| [York Regional Police](https://www.yrp.ca/node/485) | Required since 2020-06-01 ([CANASA notice](https://www.canasa.org/CANASA/CANASA/News_and_Events_Pages/CANASA_News/CANASA_News_2020/04_April_2020/York_Region_Verified_Alarm_Response_Program.aspx)): audio, video or multiple activations. A YRP page surfaced by search says hold-up, panic and duress alarms are exempt; the current page is silent on this. | $240 + HST, or $140 + HST if cancelled after dispatch | "billed to the subscriber through the monitoring company" | Not stated |
| [Peel Regional Police](https://www.peelpolice.ca/media/ia0pxkfq/alarm-response-policy-nov2022-remediated.pdf) (Brampton, Mississauga; policy dated 2022-10-01) | Recommended: call the premises and keyholders, review the signals, use audio or video | $173 + HST (since 2018-11-01), including alarms cancelled after dispatch | Central monitoring station, monthly | <ul><li>Response may be suspended at any time.</li><li>**Alarm companies must tell subscribers** about the policy, how to prevent false alarms, the need for visible address numbers, and the need for current keyholders who are available to attend.</li></ul> |
| [Durham Regional Police](https://drps.ca/online-services/alarm-management) | Required (amended 2008 policy) | $175, or $100 if cancelled en route. No fee if criminal activity is confirmed. | Central monitoring station | The station needs a service agreement with DRPS, which requires CANASA membership and ULC certification. |
| Halton Regional Police | Not stated | $175 + HST ($197.75), from 2023-06-15 | Monitoring company | <ul><li>No registration and no suspension.</li><li>Owners should train users, keep keyholder and pet information current, and test monthly.</li></ul> |
| Fire services, e.g. [Toronto](https://www.toronto.ca/services-payments/tickets-fines-penalties/false-fire-alarm-charges/) | Fire signals are sent to the fire department | Charges for nuisance or malicious false fire alarms (Toronto Municipal Code Ch. 441, App. B). A 2025 news report described a Toronto bill of about $1,600. | Property owner, directly | — |

**What this means for the agreement and welcome materials:**
- describe the verification procedure (CANASA endorses enhanced call verification, meaning two calls before dispatch);
- explain how panic and duress alarms are handled;
- say that police may refuse or suspend response;
- disclose the fee pass-through with the current amounts;
- include the advice Peel requires in every welcome packet.

## 15. Standards, fire versus burglary monitoring, and licensing

**ULC certificate programs:**
- Intrusion monitoring "for commercial, financial and residential properties" is covered by:
  - CAN/ULC-S301 (signal receiving centre configuration and operation);
  - S302 (installation, inspection and testing of intrusion alarm systems);
  - S304 (intrusion alarm control units and receiving equipment).
- Fire is covered by S561 (fire signal receiving centres and fire alarm system services) and S559 (fire signal receiving equipment).

**Editions:**
- S301:2018 is the 3rd edition. Existing listed companies had until 2021-01-01 to comply, and a redundant site has been required since 2025-01-01. A listing reference to a "2025" edition was seen.
- S561:2020 is the 3rd edition, published 2020-06-01.

**Certificates and listing:**
- Only ULC-listed companies can issue certificates. Insurers and some police services rely on them.
- Ontario law does not require ULC listing for residential monitoring. However, any claim about it must be true, and Durham's service agreement requires it.

**Fire monitoring in houses is supplementary.** The Ontario Fire Code (O. Reg. 213/07: https://www.ontario.ca/laws/regulation/070213) requires:
- smoke alarms on every storey and outside sleeping areas (Div. B s. 2.13);
- CO alarms in homes with fuel-burning appliances or an attached garage (s. 2.16). A municipal notice says the CO rule was expanded from 2026-01-01; verify this.

**Licensing:** the Private Security and Investigative Services Act, 2005 (https://www.ontario.ca/laws/statute/05p34) licenses security guards and private investigators.
- No licence for alarm monitoring itself was found.
- An add-on where guards respond to alarms would need licensed guards.

## 16. Other requirements

- **Accessibility.** The AODA Integrated Accessibility Standards (O. Reg. 191/11: https://www.ontario.ca/laws/regulation/110191) require:
  - accessible formats and communication supports on request (s. 12);
  - the customer service standard (Part IV.2).
  They apply to any organization with at least one employee in Ontario; verify the obligations for a business of this size.
- **Language.** Ontario does not require consumer contracts to be in French.
- **Telemarketing.** If you cold-call, the CRTC Unsolicited Telecommunications Rules and the National Do Not Call List apply.
- **Records to keep:**
  - each agreement version and the exact disclosure shown;
  - the signing channel, place and people;
  - the DocuSign certificate;
  - evidence that the copy was delivered;
  - every change notice and the customer's response;
  - cancellations;
  - receipts;
  - marketing consents.

  Tax records must be kept for 6 years from the end of the tax year (Income Tax Act s. 230(4)). The basic limitation period is 2 years and the ultimate period 15 years (Limitations Act ss. 4, 15). Keeping records for 7 years after an account ends is a common choice.

## 17. App design checklist drawn from the law

1. **Signing channel.** Choose it when the agreement is created: online, in person or by phone. It drives the template, the statutory statement, the cooling-off timer and the copy deadline.
2. **Template locks.** Lock the legally required blocks:
   - the statutory statement;
   - prices with HST;
   - the pass-through disclosure;
   - the cancellation rights;
   - the change mechanism.
   Editors may change styling, not the substance.
3. **"Plan at a glance" box** on page 1, built from the selected plan. Custom plans list every service and charge.
4. **Before DocuSign:** a review screen where the customer can accept, decline or edit. Keep DocuSign's "Decline" option available.
5. **Copy delivery:** email the signed PDF immediately, keep it in the portal permanently, and log when it was delivered.
6. **Cancellation:** follow the rules in section 6. In statutory cases the refund choice is locked.
7. **Price-change workflow:**
   - a notice 30–90 days ahead, with the new text and an updated summary;
   - a free accept or cancel response in the portal;
   - the effective date set to the later of the stated date and 30 days after receipt;
   - explicit acceptance required for in-person agreements;
   - the Stripe amount left unchanged until the change takes effect.
8. **Restart** creates a new agreement. It never reactivates the old one.
9. **Contacts and codes** follow section 12.
10. **Emails** follow section 13.
11. **Welcome PDF** should cover:
    - how verification works;
    - how panic and duress alarms are handled;
    - the false-alarm fees in the customer's region;
    - how to test and how to cancel an alarm;
    - what the customer must keep current;
    - the Fire Code reminder about smoke and CO alarms;
    - the privacy contact;
    - how to cancel the service.

## 18. Sources and access notes

**Statutes, regulations and cases:**
- O. Reg. 17/05 (the 2005 as-filed text) and Bill 142 (the Royal Assent text) were read from official PDFs.
- [CPA 2002](https://www.ontario.ca/laws/statute/02c30)
- [O. Reg. 17/05](https://www.ontario.ca/laws/regulation/050017)
- [Bill 142](https://www.ola.org/en/legislative-business/bills/parliament-43/session-1/bill-142)
- [Deswal v. ADT, 2021 ONCA 475](https://www.ontariocourts.ca/decisions/2021/2021ONCA0475.htm)
- [Weller v. Reliance, 2012 ONCA 360](https://www.ontariocourts.ca/decisions/2012/2012ONCA0360.htm)
- [PIPEDA](https://laws-lois.justice.gc.ca/eng/acts/P-8.6/)
- [CASL](https://laws-lois.justice.gc.ca/eng/acts/E-1.6/)

**Ontario consumer guidance:**
- [Your rights when signing or cancelling a contract](https://www.ontario.ca/page/your-rights-when-signing-or-cancelling-contract)
- [Door-to-door sales and home service contracts](https://ontario.ca/page/door-door-sales-and-home-service-contracts)
- [Consumer Protection Ontario information sheet, 2025](https://www.publications.gov.on.ca/store/20170501121/Free_Download_Files/301871.pdf). Read in full; it gives the complaint contacts.
- CLEO, [Online, telephone and mail-order shopping](https://www.cleo.on.ca/en/publications/otmshop/all) and [Door-to-door sales](https://www.cleo.on.ca/en/publications/doorsales/all)

**Police and fire:**
- [TPS alarm response](https://www.tps.ca/services/understanding-alarm-response/), [TPS FAQ](https://www.tps.ca/services/understanding-alarm-response/understanding-alarm-response-frequently-asked-questions/) and [TPS suspension and appeal](https://www.tps.ca/services/understanding-alarm-response/alarm-unit-suspension-and-appeal-process/). Read through search extracts.
- [YRP](https://www.yrp.ca/node/485). Fetched 2026-12-17.
- [Peel policy](https://www.peelpolice.ca/media/ia0pxkfq/alarm-response-policy-nov2022-remediated.pdf). Read in full.
- [DRPS](https://drps.ca/online-services/alarm-management). Search extract, 2026-12-17.
- [Toronto false fire alarm charges](https://www.toronto.ca/services-payments/tickets-fines-penalties/false-fire-alarm-charges/)

**Access problems:** e-Laws, CanLII, Justice Laws, CRTC, tps.ca and the Court of Appeal site returned HTTP 403 to the research tool. That content was confirmed through search extracts, CLEO, a 2026 court filing that quotes the regulation, and law-firm bulletins. **Verify the current text and numbering of every section on e-Laws and Justice Laws before use, especially the present wording of the O. Reg. 17/05 s. 35(2) statement.**

## 19. Lawyer review

This is not legal advice. Before use, an Ontario lawyer with consumer-protection and privacy experience must review:
- the final agreement text and the statutory statement;
- the decisions on the liability cap, indemnities and subrogation;
- the change and cancellation mechanisms;
- the privacy notice;
- the email templates.

The lawyer should also confirm whether CPA 2023 has been proclaimed and what its regulations require.
---


## 0. Plan at a glance (first-page summary)  (mandatory: False)

**Requirement:** Recommended. The CPA requires disclosure to be clear, comprehensible and prominent (s. 5). Any ambiguity is read in the consumer’s favour (s. 11). A one-box summary of the key terms on page 1 makes the disclosure prominent. On direct agreements, the same box is a natural place for the 12-point bold notice that points to the statutory statement.

**Source:** CPA 2002 ss. 5, 11 (https://www.ontario.ca/laws/statute/02c30); O. Reg. 17/05 s. 35(1) para 11(ii) (https://www.ontario.ca/laws/regulation/050017)

**Suggested wording:**

YOUR PLAN AT A GLANCE
Plan: [plan name] — monitoring only (you own your equipment)
Monthly total: $[Z.ZZ] ($[X.XX] + $[Y.YY] HST), charged to your card each month
One-time fees: [none / $__ including HST]
Monitoring starts: [date]
Length: month to month — no minimum term, no cancellation fee
To cancel: any time in your customer portal, by email to [email] or by phone at [phone]
Possible extra charges: police false-alarm fees, passed on at cost (see ‘Alarms, verification and false alarms’)
Monitoring centre: [name]
[In-person agreements only, in 12-point bold:] IMPORTANT: Your right to cancel this agreement is explained in ‘Your Rights under the Consumer Protection Act, 2002’ on page [__].

## 1. Parties and contact details  (mandatory: True)

**Requirement:** The agreement, and the disclosure given before signing, must include:
• the names of the customer and the supplier, plus any business name the supplier uses;
• the supplier’s phone number;
• the address of the premises the supplier does business from;
• any other contact methods, such as email.
Direct (in-person) agreements must also give the customer’s address.

**Source:** CPA 2002 ss. 22, 38(1), 42, 45; O. Reg. 17/05 s. 24 paras 1-3, s. 32 paras 1-2, s. 35(1) paras 1-3, s. 37(1) paras 1-2

**Suggested wording:**

Who this agreement is between
This agreement is between you, [customer full name(s)], of [service address] (‘you’), and [company legal name], operating as [business name] (‘we’ or ‘us’).
How to reach us: phone [number], email [address], or by mail or in person at [street address of our business premises]. Website: [URL].
How we will reach you: we will use the email address, phone number and mailing address you give us for anything to do with this agreement. Please keep them up to date in your customer portal.

## 2. In-person signing details (direct agreements)  (mandatory: True)

**Requirement:** A direct agreement is one negotiated or concluded in person anywhere other than the supplier’s place of business, such as the customer’s home or a builder’s sales centre. It must:
• be in writing;
• be signed by BOTH the customer and the supplier;
• name the person who solicited the customer (if any), who negotiated it (if any) and who concluded it;
• give the date and place it was entered into.
Record when the customer received their copy, because the 10-day cooling-off period runs from that date. If builder staff introduced the service, name them as the person who solicited the customer.

**Source:** CPA 2002 ss. 20(1) (definition), 42, 43; O. Reg. 17/05 s. 35(1) opening words and paras 4-5

**Suggested wording:**

Agreement details
Date signed: [date]    Place signed: [address where signed, or ‘online’]
Person who first contacted you about this service: [name, or ‘none — you contacted us’]
Person who explained this agreement to you: [name]
Person who completed this agreement with you on our behalf: [name]
Signed for [company legal name] by: [name, title] [signature]    Your signature: [signature]

## 3. What we provide (monitoring-only service and technical requirements)  (mandatory: True)

**Requirement:** Give a fair and accurate description of the services, including any technical requirements for using them, and say where and how they are performed. For monitoring-only clients:
• state that no equipment is sold, leased, installed or maintained;
• list exactly which signal types the chosen or custom plan covers.
Do not overstate what monitoring does.

**Source:** O. Reg. 17/05 s. 24 paras 4 and 11, s. 32 paras 3 and 10, s. 35(1) para 6, s. 37(1) paras 3 and 10; CPA 2002 s. 14

**Suggested wording:**

What we provide
We will monitor the alarm system at [service address] 24 hours a day, 7 days a week, and respond to alarm signals as described in this agreement and in the monitoring instructions you set in your customer portal.
Your plan: [plan name]. It includes monitoring of: [burglary/intrusion] [panic and duress] [smoke and heat] [carbon monoxide] [water/flood and low temperature] [low battery, power failure and communication trouble] [mobile app alerts]. Anything not listed is not included.
Monitoring only: you own your alarm equipment. Under this agreement we do not sell, lease, install, repair or maintain equipment. Any equipment warranty comes from your builder, installer or the manufacturer.
What your system needs for monitoring to work: a working control panel that is compatible with our monitoring centre and programmed to report to it; a working [cellular / internet] communicator; household power and a charged backup battery[; and an active internet connection]. If your system cannot send signals, we cannot monitor it.

## 4. Who answers your alarms (monitoring centre and certifications)  (mandatory: True)

**Requirement:** Required when you hold out that someone other than you, such as a third-party central monitoring station, will do the monitoring: the prescribed information must then include that person’s name.
Every statement about ULC listing, certificates, insurance discounts or police registration must be true. Misrepresenting an approval, certification or status is an unfair practice. Only ULC-listed companies may issue ULC alarm certificates.

**Source:** O. Reg. 17/05 s. 24 para 11, s. 32 para 10, s. 37(1) para 10; CPA 2002 ss. 14, 17; CPA 2023 s. 8(2) para 3 (not in force); ULC certificate program bulletins (CAN/ULC-S301, S561)

**Suggested wording:**

Who answers your alarms
Your alarm signals are received and handled for us by [monitoring centre legal name] of [city, province]. [Include only if true:] The monitoring centre is listed by ULC for residential intrusion [and fire] alarm monitoring under CAN/ULC-S301 [and CAN/ULC-S561]. [Include only if true:] If your system qualifies, we can give you an alarm certificate for your insurer on request.
A ULC listing is a private certification. It is not a government or police approval, and it does not guarantee that police or fire services will respond.

## 5. When monitoring starts  (mandatory: True)

**Requirement:** State the date performance begins and continues. If the supplier does not begin within 30 days after the stated start date (or within 30 days after the agreement date, if no date is stated), the customer may cancel at any time before performance begins and get a full refund.
Recommended: start monitoring even before the customer finishes entering contacts and codes, so the portal step never delays the start.

**Source:** CPA 2002 s. 23; O. Reg. 17/05 s. 24 para 9, s. 32 para 8, s. 35(1) para 12, s. 35(2) statement

**Suggested wording:**

When monitoring starts
Monitoring starts on [start date] or, if no date is shown, on the day we confirm by email that your system is communicating with the monitoring centre. We will start monitoring even if you have not yet finished entering your emergency contacts and codes; until you do, we will call the phone numbers on your account.
If we do not start monitoring within 30 days after the start date shown (or within 30 days after you sign, if no start date is shown), you may cancel this agreement at any time before monitoring starts, and we will refund everything you paid within 15 days.

## 6. Price, HST and every charge that may apply  (mandatory: True)

**Requirement:** Itemize prices, including taxes. Describe each additional charge that applies or may apply, with the amount if it can reasonably be determined. Examples are false-alarm fee pass-through and optional service visits. For an indefinite (month-to-month) agreement, give the amount and frequency of the periodic payments.
Do not advertise a price that cannot be obtained because of mandatory fees. Sales tax is the only exception.

**Source:** O. Reg. 17/05 s. 24 paras 5-7, s. 32 paras 4-6, s. 35(1) paras 7 and 9, s. 37(1) paras 4-6; CPA 2002 s. 14; Competition Act s. 74.01(1.1) (https://laws-lois.justice.gc.ca/eng/acts/C-34/)

**Suggested wording:**

What you pay
Monthly monitoring fee: $[X.XX]
HST (13%): $[Y.YY]
Total each month: $[Z.ZZ], charged monthly in advance
One-time activation fee: [none / $__ + HST $__ = $__]
Charges that may apply later, only if they happen:
• police false-alarm fees, passed on at the exact amount charged to us (see ‘Alarms, verification and false alarms’);
• [an optional service visit you book: $__ + HST].
There is no cancellation fee, no early-termination fee and no other charge. All amounts are in Canadian dollars.

## 7. How you pay (card on file through Stripe)  (mandatory: True)

**Requirement:** Disclose the terms and methods of payment. For recurring card-on-file billing, Stripe’s guidance and card-network practice expect:
• the customer’s permission to save the card and charge it on a stated schedule;
• the amount and how often it is charged;
• how to cancel and how to update the card;
• a receipt for each charge;
• the authorization kept on record.

**Source:** O. Reg. 17/05 s. 24 para 8, s. 32 para 7, s. 35(1) para 8, s. 37(1) para 7; Stripe documentation on saving cards for future payments (docs.stripe.com)

**Suggested wording:**

How you pay
You pay by credit or debit card. By signing, you authorize us to save your card with our payment processor, Stripe, and to charge it $[Z.ZZ] (including HST) once a month on the [same day of the month as your first payment] until this agreement ends. We will email you a receipt every time we charge your card.
We will not charge your saved card any other amount unless this agreement allows it and we have first sent you an invoice at least [10] days before the charge (for example, a police false-alarm fee).
You can update your card and see your receipts in your customer portal at any time. Stripe, not us, stores your full card number.

## 8. If a payment does not go through  (mandatory: False)

**Requirement:** Recommended. Any late fee or interest must be disclosed in advance as an additional charge. Interest stated as a monthly rate must also give the equivalent yearly rate, or it is capped at 5% a year. Harsh penalty terms risk being unconscionable.

**Source:** Interest Act, R.S.C. 1985, c. I-15, s. 4 (https://laws-lois.justice.gc.ca/eng/acts/I-15/); O. Reg. 17/05 s. 32 para 5; CPA 2002 s. 15

**Suggested wording:**

If a payment doesn’t go through
If a monthly payment fails, we will email you and try your card again up to [3] times over [14] days. You can pay or update your card in your customer portal at any time.
If the amount is still unpaid after that, we may pause monitoring, but only after giving you at least [7] days’ written notice, and we may end this agreement as described in ‘If we end this agreement’.
We do not charge late fees or interest. [If you do: A failed-payment fee of $__ applies. Interest on overdue amounts is __% per year (__% per month).]

## 9. Term: month to month, no minimum, no automatic renewal  (mandatory: True)

**Requirement:** For an indefinite term, the disclosure must say so and give the amount and frequency of the periodic payments. Recommended: state clearly that there is no minimum term, no automatic renewal and no early-termination fee. This also anticipates the CPA 2023 rules on continuations and contract-end charges.

**Source:** O. Reg. 17/05 s. 24 para 7, s. 32 para 6, s. 35(1) para 7; CPA 2023 s. 19 and ‘permitted contract-end charges’ (not in force)

**Suggested wording:**

How long this agreement lasts
This agreement has no fixed end date. It continues from month to month until you or we end it as described below. There is no minimum term, no automatic renewal for a new fixed term, and no early-termination fee.

## 10. You can cancel at any time  (mandatory: False)

**Requirement:** Recommended contractual right. CPA 2002 does not yet prescribe how a month-to-month service must be cancelled.
• Do not obstruct cancellation. Hard-to-cancel subscription designs are the subject of current Ontario class-action litigation.
• Statutory cancellation notices may be given in any form that shows intent, by any means that proves the date, and count as given when sent.
• CPA 2023 consultations proposed allowing cancellation at least in the same way the contract was made.
• State clearly what happens to the current month’s payment.

**Source:** CPA 2002 ss. 15, 17, 92; Ont. S.C.J. file CV-26-00103995-00CP (2026 proposed class action on subscription cancellation practices); CPA 2023 s. 68 and proposed regulations (not in force)

**Suggested wording:**

You can cancel at any time
You can cancel this agreement at any time, for any reason, by clicking ‘Cancel service’ in your customer portal, emailing [email], calling [phone] or writing to [address]. We will confirm your cancellation in writing.
Your cancellation takes effect on the date you choose, which can be the same day. We will not charge you after that date. If you cancel part-way through a month you have paid for, [we will refund the unused days within 15 days / monitoring continues until the end of that month and you will not be charged again]. There is no cancellation fee.
Before monitoring stops, we will remind you that your home will no longer be monitored and that we will not call police or fire services after that date.

## 11. Your Rights under the Consumer Protection Act, 2002 (statutory statement for in-person agreements)  (mandatory: True)

**Requirement:** Every direct agreement of $50 or more must include the prescribed statement, word for word from the CURRENT O. Reg. 17/05 s. 35(2). The s. 35(3) goods text is only needed if goods are supplied, so a monitoring-only agreement does not need it.
Format: at least 10-point type, with the heading in at least 12-point bold. Place it on the first page, or put a 12-point bold notice on the first page saying where it is.
The customer may cancel without giving a reason until 10 days after receiving the written copy, or within 1 year if the agreement or copy does not meet the requirements. The refund is due within 15 days.

**Source:** CPA 2002 ss. 41-43, 96; O. Reg. 17/05 s. 35(1) para 11, s. 35(2)-(3), ss. 79, 83 (https://www.ontario.ca/laws/regulation/050017)

**Suggested wording:**

[Copy the CURRENT text of O. Reg. 17/05 s. 35(2) from e-Laws word for word. The 2005 text is below. Confirm the ministry name and any later amendments before use.]

Your Rights under the Consumer Protection Act, 2002
You may cancel this agreement at any time during the period that ends ten (10) days after the day you receive a written copy of the agreement. You do not need to give the supplier a reason for cancelling during this 10-day period.
If the supplier does not make delivery within 30 days after the delivery date specified in this agreement or if the supplier does not begin performance of his, her or its obligations within 30 days after the commencement date specified in this agreement, you may cancel this agreement at any time before delivery or commencement of performance. You lose the right to cancel if, after the 30-day period has expired, you agree to accept delivery or authorize commencement of performance.
If the delivery date or commencement date is not specified in this agreement and the supplier does not deliver or commence performance within 30 days after the date this agreement is entered into, you may cancel this agreement at any time before delivery or commencement of performance. You lose the right to cancel if, after the 30-day period has expired, you agree to accept delivery or authorize commencement of performance.
In addition, there are other grounds that allow you to cancel this agreement. You may also have other rights, duties and remedies at law. For more information, you may contact the [ministry name exactly as in the current regulation; the 2005 text reads: Ministry of Consumer and Business Services].
To cancel this agreement, you must give notice of cancellation to the supplier, at the address set out in the agreement, by any means that allows you to prove the date on which you gave notice. If no address is set out in the agreement, use any address of the supplier that is on record with the Government of Ontario or the Government of Canada or is known by you.
If you cancel this agreement, the supplier has fifteen (15) days to refund any payment you have made and return to you all goods delivered under a trade-in arrangement (or refund an amount equal to the trade-in allowance).
However, if you cancel this agreement after having solicited the goods or services from the supplier and having requested that delivery be made or performance be commenced within ten (10) days after the date this agreement is entered into, the supplier is entitled to reasonable compensation for the goods and services that you received before the earlier of the 11th day after the date this agreement was entered into and the date on which you gave notice of cancellation to the supplier, except goods that can be repossessed by or returned to the supplier.

## 12. Signing online (internet agreements): review, accept or decline, correct errors, and your copy  (mandatory: True)

**Requirement:** Before an internet agreement is made:
• disclose the prescribed information clearly and prominently;
• make sure the customer has actually accessed it and can save and print it;
• give an express opportunity to accept or decline and to correct errors immediately before entering into it.
Within 15 days, deliver a copy containing that information, the customer’s name and the date. Emailing the signed PDF to the address the customer gave meets this requirement.
Cancellation rights: if the disclosure or the accept/decline/correct step was missing, the customer may cancel until 7 days after receiving the copy. If no compliant copy is delivered, they may cancel within 30 days after the agreement.

**Source:** CPA 2002 ss. 5, 37-40; O. Reg. 17/05 ss. 31-33 (s. 33(3) para 1: email to the address the consumer gave)

**Suggested wording:**

Signing online
Before you sign, you will see a summary of your plan, the full price including HST, and every term of this agreement. You can go back to correct any mistake, sign to accept, or decline by not signing or clicking ‘Decline’.
Your copy: as soon as you and we have signed, we will email you the complete signed agreement as a PDF you can save and print. It will also stay in your customer portal. If you don’t receive it within one business day, tell us and we will resend it.
Your cancellation rights for online agreements under the Consumer Protection Act, 2002: if we did not give you the required information, or the chance to accept, decline or correct errors before you signed, you may cancel within 7 days after you receive your copy. If we do not send you your copy within 15 days after you sign, you may cancel within 30 days after you signed. We will refund everything you paid within 15 days after you cancel.

## 13. 10-day change-of-mind guarantee (all signing channels)  (mandatory: False)

**Requirement:** Recommended, not required. Online and phone agreements have no general cooling-off period. Giving every channel one 10-day right:
• simplifies the cancellation logic;
• matches what customers expect;
• mirrors the direct-agreement rule and the direction of CPA 2023.

**Source:** Recommended practice; compare CPA 2002 s. 43 and CPA 2023 s. 50 (not in force)

**Suggested wording:**

10-day change-of-mind guarantee
However you signed, you may cancel this agreement for any reason within 10 days after you receive your copy of it. We will refund everything you paid within 15 days. This is in addition to any right you have under the Consumer Protection Act, 2002.

## 14. Refunds when you cancel under the law  (mandatory: True)

**Requirement:** When a consumer cancels under the CPA, the supplier must refund all payments within 15 days after the notice.
The only exception is for direct agreements: if the customer solicited the service and asked for it to start within the 10 days, the supplier may keep reasonable compensation for the service received before the earlier of day 11 and the notice.
If the supplier does not refund, a customer who paid by credit card may ask the card issuer to reverse the charge. Charges made without authority must be refunded on demand.
Staff discretion over the last payment can never reduce these amounts.

**Source:** CPA 2002 ss. 96, 98, 99; O. Reg. 17/05 ss. 79, 83, 84, 85; CPA 2023 ss. 47-48, 59 (not in force)

**Suggested wording:**

Refunds when you cancel under the law
If you cancel under a right given by the Consumer Protection Act, 2002, including the 10-day cooling-off period, we will refund all payments you made under this agreement within 15 days after you give notice. [Optional, in-person agreements only, where you asked us to start right away:] If you asked us to start monitoring within the 10-day period, we may keep a reasonable amount for the days you were monitored, never more than $[daily rate] per day.

## 15. Changes to your price or this agreement  (mandatory: True)

**Requirement:** Required if you want to change the price or terms by notice. Without such a clause, every change needs the customer’s explicit agreement.
Route 1, explicit agreement (s. 41): a proposal, plus an update of all the required information, plus explicit (not implied) agreement, plus an updated written copy within 45 days. For direct agreements this starts a new cooling-off period.
Route 2, notice (s. 42; internet, remote and future performance agreements only). The agreement must:
• list what may change and how often;
• require advance notice;
• give an unconditional option to terminate or keep the existing terms.
The notice must update all the information, quote the new text of each change, state the effective date and the effect of not responding, offer a free and easy way to respond, and arrive 30 to 90 days ahead. The change takes effect on the later of the stated date and 30 days after receipt.
A change that does not comply is not effective. A service or charge added without consent is unsolicited.

**Source:** O. Reg. 17/05 ss. 20, 41-43; CPA 2002 s. 13; Weller v. Reliance Home Comfort LP, 2012 ONCA 360 (https://www.ontariocourts.ca/decisions/2012/2012ONCA0360.htm); CPA 2023 s. 19 (not in force)

**Suggested wording:**

Changes to your price or this agreement
We may propose changes to (a) the monthly fee, (b) the signals and services included in your plan, or (c) other terms of this agreement. We will not propose a price increase more than once in any 12-month period.
We will give you written notice by email and in your customer portal at least 30 days, and no more than 90 days, before a change would take effect. The notice will include an updated summary of this agreement, the new wording of every term that changes, the date the change takes effect, and a free and easy way to respond.
You may then accept the change, or cancel this agreement at no cost and for any reason, effective on or before the change date. We will refund any amount you paid for days after your cancellation.
[Online and phone agreements:] If you do not respond, the change takes effect on the date in the notice, or 30 days after you receive the notice if that is later.
[In-person agreements:] The change applies only if you accept it. If you don’t, your current terms stay in place unless this agreement is ended under ‘If we end this agreement’.
We will never add a new service or charge to your account unless you agree to it.

## 16. Adding or removing services (custom plans and add-ons)  (mandatory: True)

**Requirement:** If a supplier makes a material change to an ongoing service without the consumer’s consent, the changed service is unsolicited and the consumer has no obligation to pay for it.
• Get consent expressly, in writing or by an affirmative act such as clicking ‘Accept’.
• Keep proof, because the supplier must prove consent.
• Treat custom plans and add-ons selected by staff as proposals until the customer accepts them.

**Source:** CPA 2002 s. 13; O. Reg. 17/05 s. 20 (material change); CPA 2023 s. 11 (not in force)

**Suggested wording:**

Adding or removing services
We will only add a service, upgrade your plan or add a charge if you agree to it, by signing an updated plan summary or clicking ‘Accept’ in your customer portal. We keep a record of your agreement. If you ask us to remove a service, we will lower your monthly fee from your next billing date.

## 17. Alarms, verification and false alarms (police response and fee pass-through)  (mandatory: True)

**Requirement:** GTA police rules:
• Toronto, York and Durham require verification before police are sent to a burglar alarm; Peel recommends it.
• Toronto exempts panic, hold-up and duress alarms from verification.
• False-alarm fees: Toronto $130; York $240 + HST ($140 + HST if cancelled after dispatch, billed to the subscriber through the monitoring company); Peel $173 + HST; Durham $175 ($100 if cancelled en route); Halton $175 + HST.
• Police may suspend response: Toronto after 4 false alarms in 365 days, Peel at its discretion.
• Peel requires alarm companies to tell subscribers about its policy, false-alarm prevention, visible address numbers, and current, available keyholders.
Passing fees on to the customer is an additional charge that may apply, so it must be disclosed with the amounts.

**Source:** Toronto Police, Understanding Alarm Response (https://www.tps.ca/services/understanding-alarm-response/); York Regional Police (https://www.yrp.ca/node/485); Peel Regional Police Alarm Response Policy, 2022-10-01 (https://www.peelpolice.ca/media/ia0pxkfq/alarm-response-policy-nov2022-remediated.pdf); Durham Regional Police (https://drps.ca/online-services/alarm-management); Halton Regional Police false-alarm fee (from 2023-06-15); O. Reg. 17/05 s. 32 para 5

**Suggested wording:**

Alarms, verification and false alarms
How we respond to a burglary alarm: we try to confirm it before asking police to attend. We call your home or main phone first, then the people on your contact list, in order. Police in Toronto, York Region and Durham Region will not attend a burglar alarm unless it is confirmed, for example by audio, video, more than one sensor, or a person who sees signs of a break-in. We report panic, hold-up and duress alarms to police right away where the local police service allows it. We report fire and carbon monoxide alarms to the fire department [right away / after one attempt to call your home].
Police and fire decisions are theirs: police may decline to attend, attend late, or stop responding to alarms at your address after repeated false alarms. For example, Toronto Police may suspend response for one year after four false alarms in 12 months.
False-alarm fees: police services charge for attending false alarms. As of [date] they charge: Toronto Police $130; York Regional Police $240 + HST ($140 + HST if cancelled after police are sent); Peel Regional Police $173 + HST; Durham Regional Police $175 ($100 if cancelled while police are on the way); Halton Regional Police $175 + HST. These amounts may change. If a police service charges us for a false alarm at your home, we will send you a copy of its invoice, and you agree to pay us the same amount, plus HST if it applies, with no markup. Some fire departments bill property owners directly for false fire alarms.
To avoid false alarms: make sure everyone who uses your system knows how to arm, disarm and cancel an alarm; keep your contacts up to date; tell us about renovations, cleaners, new pets or guests; and call us right away if you set off an alarm by mistake. [Peel Region homes:] Peel Regional Police’s Alarm Response Policy applies to your home. We include a summary in your welcome package.

## 18. Fire, smoke and carbon monoxide  (mandatory: False)

**Requirement:** Recommended. Fire monitoring in houses is supplementary; houses are not required to have monitored fire alarm systems.
• The Ontario Fire Code requires smoke alarms on every storey and outside sleeping areas.
• It requires CO alarms in homes with fuel-burning appliances or an attached garage. A municipal source says this rule was expanded from 2026-01-01.
• Do not suggest that monitored detectors replace the required alarms.
• Do not claim CAN/ULC-S561 compliance for residential service unless it is true.
• Municipalities may bill owners directly for false fire alarms.

**Source:** Ontario Fire Code, O. Reg. 213/07, Div. B ss. 2.13, 2.16 (https://www.ontario.ca/laws/regulation/070213); CAN/ULC-S561:2020; CPA 2002 s. 14; Toronto false fire alarm charges (https://www.toronto.ca/services-payments/tickets-fines-penalties/false-fire-alarm-charges/)

**Suggested wording:**

Fire, smoke and carbon monoxide
If your plan includes fire or carbon monoxide (CO) monitoring, the monitored detectors connected to your alarm system are in addition to, not instead of, the smoke alarms and CO alarms the Ontario Fire Code requires in your home. Keep those alarms installed, test them every month and replace them when the manufacturer recommends.
If a smoke, heat or CO alarm sounds, get everyone out first and call 911 from a safe place. Do not wait for our call.
Some municipalities, including Toronto, charge property owners directly for false or nuisance fire alarms. Those charges are between you and the municipality.

## 19. What we need from you (customer responsibilities)  (mandatory: False)

**Requirement:** Recommended. For Peel homes, the company must also advise the customer of these responsibilities.
• Peel’s policy says subscribers must tell the station about changes, know the causes of false alarms, keep the system and batteries working, make sure keyholders can operate and cancel the system, and keep keyholder lists current.
• Halton recommends training users, keeping keyholder and pet information current, and testing monthly.
Customer duties must be reasonable and must not be used to escape the company’s own obligations.

**Source:** Peel Regional Police Alarm Response Policy (2022-10-01), Part D.1 and D.3; Halton Regional Police false-alarm guidance; CPA 2002 s. 15

**Suggested wording:**

What we need from you
• Test your system with us at least once a month (put it in test mode in your portal, or call us first).
• Keep your emergency contacts, phone numbers, passcode and pet information up to date in your portal.
• Make sure everyone who has a code or a key knows how to use the system and how to cancel an alarm, and that keyholders can come to your home within about [30] minutes if needed.
• Keep your house number clearly visible from the street.
• Tell us before you renovate, go away for a long time, change your internet or phone service, or sell or rent out your home.
• Keep your equipment, including batteries, in good working order.

## 20. Emergency contacts  (mandatory: False)

**Requirement:** Recommended clause; the PIPEDA principles behind it are binding.
• Contacts are third-party personal information. Collect only what is needed: name, phone, relationship, whether they hold a key, and call order.
• Use the details only to verify alarms and respond to emergencies, and protect them. The OPC found that exposing emergency contacts and device data through an alarm portal was a real security risk.
• Best practice: the customer confirms each contact agreed to be listed, and the company may tell contacts they were added.

**Source:** PIPEDA, S.C. 2000, c. 5, Sch. 1 cl. 4.2-4.5, 4.7 (https://laws-lois.justice.gc.ca/eng/acts/P-8.6/); OPC PIPEDA Findings #2024-002 (2024-03-28)

**Suggested wording:**

Your emergency contacts
After you sign, you will enter your emergency contacts in your secure customer portal: up to [5] people, in the order we should call them, with each person’s name, best phone number, relationship to you, and whether they have a key.
By adding someone, you confirm that they have agreed to be listed and to be called about alarms at your home. We may send each contact a short message telling them you added them and how to ask to be removed.
We use your contacts’ information only to verify alarms and respond to emergencies at your home. We delete it when you remove the contact or when this agreement ends.
If none of your contacts can be reached, we follow the rest of your monitoring instructions, which may include asking police to attend where they allow it.

## 21. Passcode (disarm phrase), duress word and keypad codes  (mandatory: False)

**Requirement:** Recommended clause; the PIPEDA principles behind it are binding.
• Passcodes, duress words and codes, and keypad PINs are highly sensitive: misuse could help someone enter the home or suppress a police response.
• Safeguards must match that sensitivity: encryption, access only for staff who need it, logging of every access, and training.
• Collect keypad PINs only if they are genuinely needed, for example to program the panel.
• Industry practice: the spoken passcode is separate from the duress word; a duress alarm is not cancelled; staff never read codes out.

**Source:** PIPEDA Sch. 1 cl. 4.4 (limiting collection), 4.7 (safeguards); OPC PIPEDA Findings #2024-002; monitoring-industry practice

**Suggested wording:**

Your passcode, duress word and codes
Passcode (your ‘disarm phrase’): a word or phrase that you, your household and your contacts give us to prove an alarm call is genuine and to cancel a false alarm. We will ask for it on every alarm call. We will never say it first.
Duress word: a different word you say only if someone is forcing you to cancel an alarm. If you give your duress word, the operator will act as if everything is normal but will send police right away. A duress alarm cannot be cancelled.
Keypad duress code [if your system has one]: a code that disarms your keypad but silently sends us a duress alarm.
Keypad PINs [only if we program your panel]: we keep these only so we can program or update your system. You can change them at any time.
How we protect them: we store all codes encrypted. Only authorized staff can view them, only when needed, and every view is recorded. We will never ask for your codes by email or text, and we never put them in emails. Your printable codes sheet is available only inside your customer portal. Keep your codes private, and change them right away, in your portal or by calling us, if you think someone else knows them. We delete your codes within [30] days after this agreement ends.

## 22. Remote access, video and audio verification  (mandatory: False)

**Requirement:** Recommended. Connecting remotely to a customer’s panel, cameras or microphones uses personal information and reaches into their home, so describe it and get consent. Limit viewing to verifying alarms.

**Source:** PIPEDA Sch. 1 cl. 4.2-4.3, 4.5; recommended practice

**Suggested wording:**

Remote access, video and audio
With your permission, we may connect to your alarm panel remotely to check signals, run tests or update its monitoring settings. We will not arm or disarm your system or change your codes unless you ask us to. [If your plan includes video or audio verification:] When an alarm is triggered, the monitoring centre may view your connected cameras or listen through your connected devices for up to [__] minutes to check whether there is a real emergency. They cannot do this at any other time unless you ask. Every remote session is recorded in our system log.

## 23. What can interrupt monitoring  (mandatory: False)

**Requirement:** Recommended. Disclose what monitoring depends on and what can interrupt it: power, internet, cellular networks, network shutdowns and equipment faults. In Deswal, clear disclosure that signals can be interrupted helped the court uphold the contract. Avoid claims of ‘guaranteed protection’.

**Source:** Deswal v. ADT LLC, 2021 ONCA 475 (https://www.ontariocourts.ca/decisions/2021/2021ONCA0475.htm); O. Reg. 17/05 s. 32 para 3; CPA 2002 s. 14

**Suggested wording:**

What can interrupt monitoring
Monitoring depends on things we do not control, including your equipment, household power, backup batteries, internet service, cellular networks and the receivers at the monitoring centre. Storms, outages, network changes and equipment faults can delay or stop signals.
Cellular carriers sometimes shut down older networks. If that affects your communicator, we will tell you as soon as we know, and you will need to upgrade it to keep monitoring.
If we stop receiving your system’s regular test signal, we will try to contact you. We cannot guarantee that every signal will reach us, or that police, fire or ambulance services will arrive within any particular time.

## 24. We are not an insurer  (mandatory: False)

**Requirement:** Recommended. Ontario courts generally enforce this clause when it is clear, prominent and not unconscionable. Deswal upheld ‘not an insurer’ and ‘look to your insurer’ wording in a residential contract. The clause must not be misleading and must not negate CPA rights.

**Source:** Deswal v. ADT LLC, 2021 ONCA 475; Tercon Contractors Ltd. v. British Columbia, 2010 SCC 4; Fraser Jewellers (1982) Ltd. v. Dominion Electric Protection Co. (1997), 34 O.R. (3d) 1 (C.A.)

**Suggested wording:**

We are not an insurer
We are not an insurance company. Our fee is based on the value of the monitoring service, not on the value of your home, your belongings or the people in it. Monitoring can reduce risk but cannot prevent every loss, so please keep home insurance that suits your needs. Nothing in this section reduces your rights under the Consumer Protection Act, 2002.

## 25. Limit on our responsibility (with consumer-law carve-outs)  (mandatory: False)

**Requirement:** Optional; the lawyer should decide.
• A cap can be enforced if it is clear, brought to the customer’s attention and not unconscionable. Deswal upheld the greater of 10% of the annual charge or $250, but the CPA was not argued.
• Under CPA 2002, rights cannot be waived (s. 7(1)), and terms that negate or vary the deemed warranty of reasonably acceptable quality are void (s. 9(3)).
• Under CPA 2023, a monetary limit on warranty claims is prohibited (s. 14(1)(d)), and including one lets the consumer cancel within a year (s. 54).
• Carve out CPA rights, death and personal injury, and gross negligence or wilful misconduct, and make the clause prominent.

**Source:** CPA 2002 ss. 7(1), 9(1), 9(3), 15; CPA 2023 ss. 14(1)(c)-(d), 14(2), 54 (not in force; https://www.ola.org/en/legislative-business/bills/parliament-43/session-1/bill-142); Deswal v. ADT LLC, 2021 ONCA 475; Tercon, 2010 SCC 4

**Suggested wording:**

Limit on our responsibility
If we fail to do something we promised in this agreement, you can claim your actual losses. Except as set out in the next paragraph, our total responsibility for any loss or damage connected with the monitoring service is limited to the greater of $[500] or the total fees you paid us in the 12 months before the event.
This limit does not apply to, and nothing in this agreement limits: (a) your rights under the Consumer Protection Act, 2002, including the guarantee that our services will be of reasonably acceptable quality; (b) death or personal injury caused by our negligence; (c) loss caused by our gross negligence, fraud or deliberate wrongdoing; or (d) our duty to protect your personal information.

## 26. Your rights that this agreement cannot take away (no prohibited terms)  (mandatory: True)

**Requirement:** The contract must NOT contain:
• an arbitration clause that prevents a Superior Court action under the CPA;
• a class-action waiver;
• any term that negates or varies implied or deemed warranties;
• a shortened or excluded limitation period (only business agreements may vary one).
To be ready for CPA 2023, also leave out:
• any cap on warranty claims;
• any ban on reviews;
• any ban on complaints to the Ministry.
CPA rights apply despite any waiver, and ambiguities are read in the consumer’s favour.

**Source:** CPA 2002 ss. 7, 8, 9(3), 11 (https://www.ontario.ca/laws/statute/02c30); Limitations Act, 2002, s. 22 (https://www.ontario.ca/laws/statute/02l24); CPA 2023 ss. 5, 7, 14, 54 (not in force)

**Suggested wording:**

Your rights that this agreement cannot take away
Nothing in this agreement takes away or limits any right you have under the Consumer Protection Act, 2002 or any other Ontario or Canadian law. In particular:
• you can sue us in court, including Small Claims Court, and you can start or join a class action; nothing in this agreement requires arbitration;
• the time limits for making a claim are those set by Ontario’s Limitations Act, 2002, and this agreement does not shorten them;
• you are free to post honest reviews about us and to complain to Consumer Protection Ontario;
• if any part of this agreement is unclear, it will be read in the way most favourable to you.

## 27. Your equipment and the installer code  (mandatory: False)

**Requirement:** Recommended.
• For monitoring-only clients, say who owns the equipment and that there is no lease or security interest.
• A panel lock-out that stops the owner from switching providers risks being found an unfair practice or unconscionable.
• CPA 2023 s. 14(1)(e) will prohibit terms that give the supplier rights in the consumer’s goods.
• Releasing the installer code when the agreement ends is good practice.

**Source:** CPA 2002 ss. 15, 17; CPA 2023 s. 14(1)(e) (not in force); recommended practice

**Suggested wording:**

Your equipment
You own your alarm equipment. We have no ownership, lease or security interest in it.
If we set or changed your panel’s installer (programming) code, we will give it to you, or to the new provider you name, within [5] business days after this agreement ends, at no charge, so you can switch providers easily.

## 28. Your privacy (collection, sharing, call recording, data outside Canada)  (mandatory: True)

**Requirement:** PIPEDA requires:
• identifying the purposes at or before collection;
• meaningful consent;
• openness, including a privacy policy and a named privacy officer;
• limits on use, disclosure and retention;
• safeguards;
• access within 30 days.
If calls are recorded, tell callers at the start and say why. Tell customers if service providers process data outside Canada. Disclosure to emergency services in an emergency is allowed without consent. Bill C-36 is not law.

**Source:** PIPEDA ss. 5-10.3, 7(3)(e), 8(3), Sch. 1 cl. 4.1-4.10 (https://laws-lois.justice.gc.ca/eng/acts/P-8.6/); OPC Guidelines for processing personal data across borders (2009); OPC guidance on recording customer calls

**Suggested wording:**

Your privacy
What we collect: your name, service address, phone numbers and email; your plan and billing history (not your full card number); your emergency contacts; your passcode, duress word and any codes you give us; your alarm signals and event history; and recordings of calls with us and the monitoring centre.
Why we collect it: to monitor your system, verify and respond to alarms, bill you, provide customer service and meet our legal obligations.
Who we share it with: the monitoring centre; police, fire and ambulance services when responding to an alarm or emergency; and service providers who work for us under contract, namely Stripe (payments), DocuSign (signatures), [email provider] (emails) and [hosting provider] (data hosting). Some of them store information outside Canada, including in the United States, where courts and authorities may be able to access it under local law. We do not sell your information.
Call recording: calls with us and with the monitoring centre are recorded to keep an accurate record of how alarms were handled, and for quality and training.
Your choices: you can ask to see or correct your information, or withdraw consent for optional uses, by contacting our Privacy Officer, [name or title], at [email]. You can also complain to the Office of the Privacy Commissioner of Canada.

## 29. After this agreement ends (retention and deletion)  (mandatory: False)

**Requirement:** Recommended clause, based on binding PIPEDA principles.
• Keep personal information only as long as needed for its purposes, then destroy it securely.
• Tax and billing records must be kept 6 years from the end of the tax year.
• Keep contract evidence long enough to deal with claims: the basic limitation period is 2 years and the ultimate period 15 years.
• Breach records must be kept for 24 months.
• Delete codes and contacts promptly.

**Source:** PIPEDA Sch. 1 cl. 4.5; Income Tax Act s. 230(4) (https://laws-lois.justice.gc.ca/eng/acts/I-3.3/); Limitations Act, 2002 ss. 4, 15; Breach of Security Safeguards Regulations, SOR/2018-64 s. 6

**Suggested wording:**

After this agreement ends
Within [30] days after this agreement ends, we delete your passcode, duress word, keypad codes and emergency contacts, and we ask the monitoring centre to do the same.
We keep your signed agreement, billing records, alarm event history and call recordings for [7] years after the agreement ends, or longer if the law requires it or there is a dispute, because we need them for tax purposes and to deal with any claims. After that, we destroy them securely.

## 30. Electronic signatures and messages  (mandatory: False)

**Requirement:** Recommended.
• Electronic signatures and click-to-accept are valid in Ontario. Consent to electronic documents can be inferred from conduct, but it is better to get it expressly.
• Emailing the signed copy to the address the customer gave meets the copy-delivery rules.
• Transactional and service emails do not need CASL consent, but should identify the sender. Examples: contract, payment link, receipts, payment reminders, change notices, welcome information.
• Promotional content needs consent and a working unsubscribe.

**Source:** Electronic Commerce Act, 2000, S.O. 2000, c. 17, ss. 3, 11, 19 (https://www.ontario.ca/laws/statute/00e17); O. Reg. 17/05 ss. 33(3), 39(3); CASL, S.C. 2010, c. 23, ss. 6(1)-(2), 6(6), 10, 11, 13 (https://laws-lois.justice.gc.ca/eng/acts/E-1.6/); SOR/2013-221 s. 3; SOR/2012-36

**Suggested wording:**

Electronic signatures and messages
You agree that you and we may sign this agreement, and any changes to it, electronically (for example through DocuSign), and that an electronic signature has the same effect as a handwritten one.
You agree to receive this agreement, receipts, notices, payment reminders and other information about your account by email and in your customer portal. You can ask for a paper copy of any of them at no charge.
We will send you service messages about your account and your alarm system for as long as you have this agreement. We will send you promotional messages only if you agree, and every promotional message will include a way to unsubscribe.

## 31. If we end this agreement (including immediate cancellation by staff)  (mandatory: False)

**Requirement:** Recommended. The CPA does not prescribe a supplier termination right; it comes from contract law.
• It should be reasonable: give notice and refund prepaid unused days pro rata, so the term is not unconscionable or one-sided.
• Limit immediate termination to defined cases: the customer asks, payment is still missing after notice, the law or police stop response, fraud, or abuse of staff.
• If staff cancel immediately when the customer is not at fault, refund the unused prepaid period.

**Source:** CPA 2002 s. 15 (unconscionable or one-sided terms); contract law; recommended practice

**Suggested wording:**

If we end this agreement
We may end this agreement for any reason by giving you at least 30 days’ written notice.
We may end it sooner, after giving you at least [7] days’ written notice, if an amount is still unpaid after our reminders, or if your system has been unable to communicate with us for more than [30] days.
We may end it immediately, with written notice, if you ask us to; if we can no longer monitor your system because of a law or a police decision; if you gave us false information to get the service; or if you or someone at your home threatens or abuses our staff.
If we end this agreement, we will refund within 15 days any amount you paid for days after the end date.

## 32. Starting again after cancellation  (mandatory: False)

**Requirement:** Recommended. A restart is a new consumer agreement. It needs:
• new disclosure and a new accept/decline/correct step;
• a new copy;
• a new payment authorization;
• for in-person signing, a new 10-day cooling-off period.
Ask the customer to confirm or re-enter contacts and codes. Never reactivate the old agreement or the old card authorization.

**Source:** CPA 2002 ss. 38-43; O. Reg. 17/05 ss. 32-35; recommended practice

**Suggested wording:**

Starting again after cancellation
If your agreement ends and you want monitoring again, we will send you a new agreement to review and sign, with a new payment authorization. You will have all the rights that come with a new agreement. Before monitoring restarts, we will ask you to confirm or update your emergency contacts and codes.

## 33. Transferring this agreement; selling your home  (mandatory: False)

**Requirement:** Recommended.
• Assigning consumer contracts is common, but give notice and preserve the consumer’s rights. Under CPA 2023, an assignee will have no greater rights than the supplier.
• Let the customer cancel if they object to the transfer.
• Say that the agreement does not pass automatically to a buyer of the home.

**Source:** CPA 2002 s. 7; CPA 2023 s. 46 (not in force); recommended practice

**Suggested wording:**

Transferring this agreement
We may transfer this agreement to another company that takes over our monitoring business or our customer accounts, if that company agrees to honour this agreement. We will give you at least 30 days’ notice. All your rights under this agreement and the law continue against the new company, and you may cancel without charge if you do not want to continue with it.
If you sell or move out of your home, please tell us. This agreement does not pass to the new owner automatically, but we will gladly offer them their own agreement.

## 34. Notices  (mandatory: False)

**Requirement:** Recommended. Under the CPA, a consumer’s notice, including a cancellation, may be given in any way that shows their intent, by any means that proves the date, and counts as given when sent. The agreement cannot require a particular form. Give a supplier address for notices, because the statutory statement relies on it.

**Source:** CPA 2002 s. 92; O. Reg. 17/05 s. 35(2) statement; CPA 2023 s. 68 (not in force)

**Suggested wording:**

Notices
You can give us any notice, including a notice of cancellation, in any way that tells us what you want: through your portal, by email to [email], by phone at [phone], or by mail or delivery to [address]. If you are using a right under the Consumer Protection Act, 2002, use a method that lets you prove the date you sent it, such as email; your notice counts from the day you send it.
We will send notices to the email address on your account, and to your mailing address where the law requires.

## 35. The whole agreement; severability  (mandatory: False)

**Requirement:** Recommended.
• An entire-agreement clause cannot shut out the CPA’s unfair-practice remedies, which can be based on what was said to the customer. The consumer can rescind within 1 year, and CPA 2023 s. 49 makes oral evidence admissible.
• Keep the clause narrow.
• Severability preserves the rest of the agreement, but do not rely on it to cure prohibited terms: under CPA 2023 s. 54, any prohibited term gives a 1-year cancellation right.

**Source:** CPA 2002 ss. 14, 17, 18; CPA 2023 ss. 49, 54 (not in force)

**Suggested wording:**

The whole agreement
This agreement, your plan summary and our privacy notice are the whole agreement between us about the monitoring service. If they conflict, the plan summary governs prices and services. This does not limit any rights you have if we, or anyone acting for us, gave you false or misleading information.
If a court or tribunal decides that any part of this agreement is invalid, the rest of the agreement continues to apply.

## 36. Questions, complaints and the law that applies  (mandatory: False)

**Requirement:** Recommended. Provide a way to complain and give Consumer Protection Ontario’s contact details. Do not require arbitration or a court outside Ontario: the CPA preserves the right to sue in Ontario courts and to join a class action.

**Source:** CPA 2002 ss. 7(2), 8; Consumer Protection Ontario information sheet, 2025 (https://www.publications.gov.on.ca/store/20170501121/Free_Download_Files/301871.pdf)

**Suggested wording:**

Questions, complaints and the law that applies
If you have a concern, contact us at [email] or [phone]. We will reply within [5] business days and aim to resolve it within [30] days.
You can also contact Consumer Protection Ontario at 416-326-8800 or 1-800-889-9768 (TTY 416-229-6086 or 1-877-666-6545), by email at consumer@ontario.ca, or at ontario.ca/consumerprotection.
This agreement is governed by the laws of Ontario and the federal laws of Canada that apply there. You may bring a claim in the Ontario courts, including Small Claims Court.

## 37. Accessibility  (mandatory: False)

**Requirement:** Recommended clause. The underlying duty is likely binding: the AODA Integrated Accessibility Standards require organizations with at least one employee in Ontario to provide accessible formats and communication supports on request, promptly and at no more than the regular cost. They also impose the customer service standard. Verify how these apply to a business of this size.

**Source:** Accessibility for Ontarians with Disabilities Act, 2005; O. Reg. 191/11 s. 12 and Part IV.2 (https://www.ontario.ca/laws/regulation/110191)

**Suggested wording:**

Accessibility
If you need this agreement, your codes sheet or any notice in another format, such as large print, an accessible PDF, or read to you by phone, contact us and we will provide it at no charge.


# Uncertainties

- The research tool could not open the official consolidated texts: e-Laws (ontario.ca/laws), Justice Laws, CanLII, CRTC, tps.ca and the Ontario Court of Appeal site all returned HTTP 403. The O. Reg. 17/05 text used here is the 2005 as-filed version, and later amendments may have changed its wording, numbering or the ministry named. Check every section cited against the current consolidation before use.
- The current wording of the prescribed statement 'Your Rights under the Consumer Protection Act, 2002' (O. Reg. 17/05 s. 35(2)) is unconfirmed. The 2005 text names the 'Ministry of Consumer and Business Services'. The similar statement in O. Reg. 8/18 (version in force to 2024-08-01) named the 'Ministry of Government and Consumer Services'. It is unknown whether s. 35(2) has been updated, so it must be copied word for word from e-Laws.
- That CPA 2023 is not in force as of 2026-12-16 rests on secondary sources: an Ontario legal-information site, CLEO publications from September 2026, and law-firm bulletins. No official proclamation notice could be fetched. A local news item claimed a March 2026 start, but nothing supported it. The CPA 2023 regulations (amendments and continuations, cancellation methods, disclosure) are not final. Check again before launch and periodically afterwards.
- Treating signings at a builder's sales centre or model home as 'direct agreements' is a conservative assumption. The answer depends on whether the site counts as the supplier's place of business, a trade fair or an exhibition.
- O. Reg. 17/05 s. 42 (changing terms by notice) lists future performance, internet and remote agreements, but not direct agreements. Section 17 also switches off some provisions of the Act for direct agreements that are also future performance agreements. Whether s. 42 can be used for in-person agreements is unclear, so the model clause requires explicit acceptance for them.
- The cancellation periods for remote agreements in CPA 2002 s. 47 (7 days after receiving the copy if disclosure was missing; 1 year if the copy rules were broken) come from CLEO and secondary sources, not the statute text. Verify them.
- Whether a liability cap is enforceable is unsettled. Deswal v. ADT (2021 ONCA 475) upheld a cap in a residential alarm contract, but the CPA was not argued there. Whether CPA 2002 s. 9(3) voids a cap as applied to deemed-warranty claims has not been tested. CPA 2023 s. 14(1)(d) would expressly prohibit such caps, and s. 54 would give a 1-year cancellation right. The recommended carve-outs reduce the cap's practical value, so a lawyer must decide.
- Customer indemnities and waivers of the insurer's subrogation rights are common in alarm contracts. Their enforceability against Ontario consumers (CPA ss. 7, 15) was not researched, so they are left out of the model clauses until a lawyer advises.
- Police alarm policies and fees change often, and several pages are undated. Toronto's $130 fee: the TPS pages do not say whether HST is added, and the 2026 police board by-law PDF could not be opened. York's exemption for hold-up, panic and duress alarms appears in a search extract but not on the current YRP page. The Durham page describes a policy amended in 2008. Halton's details came from search extracts. Confirm each figure with the monitoring centre and the police service before quoting amounts in the agreement, and add a 'current as of' date.
- It could not be confirmed whether Toronto Police require monitoring stations to be ULC-listed or registered. Durham's requirement of CANASA membership and ULC certification comes from a search extract of the DRPS page.
- The ULC standards (CAN/ULC-S301, S302, S304, S561) are behind a paywall. Their specific requirements for passcode verification, record retention and response times were not checked. How S301:2018 relates to a listing that references a 2025 edition is also unclear.
- The expansion of the Ontario Fire Code CO alarm rules from 2026-01-01 was reported by a municipal source; the regulation text was not checked.
- CASL: whether each transactional template is a 'commercial electronic message' at all depends on its content. The s. 6(6) exemption removes only the consent requirement, so the identification and unsubscribe rules probably apply to some service emails. Messages to emergency contacts were assumed to be non-commercial. Except for (b) and (c), the paragraph letters of SOR/2013-221 s. 3 were not verified.
- No OPC guidance specifically on collecting emergency contacts from customers was found. Having the customer confirm each contact's consent, and notifying contacts, are best practice rather than stated rules. The OPC call-recording guidance was taken from search extracts.
- Whether collecting and storing keypad PINs satisfies PIPEDA's limiting-collection principle depends on whether the company actually programs panels. The business and its lawyer need to make this judgment call.
- Bill C-36, a federal privacy reform bill, was at second reading on 2026-11-30. If it is enacted, privacy obligations, penalties and terminology will change.
- Whether the AODA Integrated Accessibility Standards (O. Reg. 191/11 s. 12 and Part IV.2) apply to a small business of this size was not verified.
- Whether HST applies when police false-alarm fees are passed on to the customer (as a taxable supply or as a disbursement) needs an accountant to confirm.
- The card-network rules (Visa and Mastercard) for recurring card-on-file charges were not checked beyond Stripe's general documentation, including any requirement to give advance notice when the amount changes.
- Municipal licensing of door-to-door or in-home salespeople in GTA municipalities was not researched.
- The Electronic Commerce Act, 2000 section numbers (ss. 3, 11, 19) and the CPA 2002 section numbers for unsolicited services (s. 13) and remedies (ss. 92-99) come from memory and secondary sources. Verify them on e-Laws.
- Whether the company may cancel 'immediately', without notice, when the customer is not at fault is a question of contract law and unconscionability. The model clause instead uses 30 days' notice plus defined grounds for immediate termination, and a pro-rata refund.
- This research has not been reviewed by a lawyer. An Ontario lawyer with consumer-protection and privacy experience must review the agreement, the statutory statement, the notices, the email templates and the cancellation and refund logic before any customer signs.