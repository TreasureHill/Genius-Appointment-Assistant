# VPS deployment runbook: alarm monitoring v2

For a Linux VPS where the app is already live. Everything below is run over SSH on the VPS unless it says "on your laptop" or "in the browser". Commands assume the repo is cloned at `/srv/genius` (adjust to your path) and the app runs as a `pm2` process or a `systemd` service. Step 0 tells you which.

## 0. Find out how the box is set up (2 minutes)

```bash
cd "$(dirname "$(find / -path '*/Genius-Appointment-Assistant/deploy.ps1' -o -path '*/genius*/deploy.ps1' 2>/dev/null | head -1)")" 2>/dev/null; pwd
```

```bash
git remote -v && git branch --show-current && git log -1 --oneline
```

```bash
node -v && npm -v && (pm2 list 2>/dev/null || true) && (systemctl list-units --type=service | grep -iE 'genius|node' || true)
```

```bash
ls -la .env && grep -E '^(NODE_ENV|APP_URL|PORT|HOST|JWT_SECRET|COOKIE_SECURE|MONGO_URL)=' .env | sed 's/=.*/=<set>/'
```

```bash
(ls /etc/caddy/Caddyfile 2>/dev/null && grep -n -A3 'reverse_proxy' /etc/caddy/Caddyfile) || (ls /etc/nginx/sites-enabled/ 2>/dev/null)
```

Write down: repo path, process manager (`pm2` name or `systemd` unit), the public URL (`APP_URL`), and whether Caddy/nginx proxies to `127.0.0.1:4000`.

Node must be 20 or newer. MongoDB must be reachable at `MONGO_URL`.

## 1. Back up before anything else

```bash
mongodump --uri "$(grep '^MONGO_URL=' .env | cut -d= -f2-)" --out "/root/backup-genius-$(date +%F-%H%M)"
```

```bash
cp .env "/root/.env.backup-$(date +%F-%H%M)"
```

## 2. Get the code

Option A (recommended): merge the branch into `main` on GitHub first (open a pull request from `claude/relaxed-wright-y0ug2b` to `main`, review, merge), then on the VPS:

```bash
git fetch origin && git checkout main && git pull --ff-only origin main
```

Option B: run the branch directly (no merge yet):

```bash
git fetch origin && git checkout claude/relaxed-wright-y0ug2b && git pull --ff-only origin claude/relaxed-wright-y0ug2b
```

Then install and build (the build takes about a minute):

```bash
npm ci --include=dev && npm run build
```

## 3. Update `.env`

Open `.env` and set the following. Generate secrets with `openssl rand -hex 32`.

Required for production (the server refuses to start without a real `JWT_SECRET`):

```
NODE_ENV=production
APP_URL=https://your-domain.example          # public https URL; builds portal links, pay links, webhook URLs
JWT_SECRET=<64 random hex chars>              # NOT the default; changing it logs everyone out
COOKIE_SECURE=true
HOST=127.0.0.1                                # only if Caddy/nginx on this box proxies to :4000
APP_ENCRYPTION_KEY=<64 random hex chars>      # encrypts homeowner panel codes; BACK IT UP, never rotate casually
PORTAL_JWT_SECRET=                            # leave blank (derived) or set a different random value
```

Email (pick one provider; both can be set):

```
RESEND_API_KEY=re_...                         # from resend.com → API Keys (domain must be verified: SPF + DKIM records)
RESEND_FROM="Apex Surveillance <noreply@your-verified-domain>"
SMTP_HOST= SMTP_PORT= SMTP_USER= SMTP_PASS= SMTP_FROM=   # keep if you want SMTP as the fallback
```

Stripe (fill after step 6):

```
STRIPE_SECRET_KEY=sk_live_...                 # or sk_test_... while testing
STRIPE_WEBHOOK_SECRET=whsec_...
STRIPE_TAX_RATE_ID=txr_...
STRIPE_API_VERSION=                           # blank is fine
HST_REGISTRATION_NUMBER=123456789RT0001
```

DocuSign (fill after step 7):

```
DOCUSIGN_ENV=demo                             # prod once your production account is approved
DOCUSIGN_INTEGRATION_KEY=
DOCUSIGN_USER_ID=
DOCUSIGN_ACCOUNT_ID=
DOCUSIGN_PRIVATE_KEY_PATH=/root/docusign-private.pem   # keep the PEM outside the repo
DOCUSIGN_CONNECT_HMAC_KEYS=
DOCUSIGN_REDIRECT_URI=                        # blank = APP_URL/settings
```

## 4. Restart and verify

pm2:

```bash
pm2 restart <name> --update-env && pm2 logs <name> --lines 40
```

systemd:

```bash
sudo systemctl restart <unit> && sudo journalctl -u <unit> -n 40 --no-pager
```

Health and the new public endpoints:

```bash
curl -s http://127.0.0.1:4000/api/health && echo && curl -s -o /dev/null -w '%{http_code} %{content_type}\n' http://127.0.0.1:4000/api/brand/logo && curl -s http://127.0.0.1:4000/api/portal/brand
```

You should see `{"ok":true,...}`, `200 image/png`, and the Apex brand JSON. The boot log prints the workers that started and `[templates] seeded N document templates` on the first boot.

## 5. First-time configuration in the browser

1. Log in as admin → **Contracts** tab → **Settings** (sub-tab).
2. **Branding**: confirm company name, phone, email, website, colours; upload your logo if it differs from the bundled Apex one.
3. **Packages & pricing**: check the two packages and the tax rate; edit if needed. Save.
4. **Reminders & emails**: days before charge, failed-payment reminder days, nudges, pay link on signing, welcome packet on activation, code sheet in portal, require closed lot.
5. **Installation defaults**: installer name, panel model, keypads, connection, app name, and the account number prefix + counter. Set the counter to the last number you have already issued (e.g. `84501` makes the next account `AK84502`); it locks once the first number is assigned.
6. **Email provider**: choose Resend or SMTP, click Test connection, send yourself a test.
7. **Document templates**: open the agreement template and have the billing terms approved by your legal contact before any real homeowner signs; review the welcome packet and code sheet; use Preview.
8. **Email templates**: review wording; use Send test.

## 6. Stripe (one time per mode: test, then live)

1. Stripe Dashboard → Developers → API keys: copy the secret key into `STRIPE_SECRET_KEY`, restart.
2. In the app: Contracts → Settings → Packages & pricing → **Sync prices to Stripe**. It creates the products, the monthly prices and the HST tax rate and shows the ids. Put the tax rate id in `STRIPE_TAX_RATE_ID`, restart. (CLI alternative: `npm run stripe:bootstrap -w server`.)
3. Stripe Dashboard → Developers → Webhooks → Add endpoint `https://your-domain.example/api/webhooks/stripe` with the 13 events listed in Settings → Integrations → Stripe. Copy the signing secret into `STRIPE_WEBHOOK_SECRET`, restart.
4. Stripe Dashboard → Settings → Emails: turn **off** Stripe's own receipts and upcoming-renewal emails (the app sends branded ones). Settings → Subscriptions and emails → Smart Retries: end in "mark the subscription unpaid".
5. Settings → Integrations → Stripe → **Test connection** must say "catalog matches".

## 7. DocuSign (one time)

1. DocuSign Developer account → Apps and Keys → Add App: note the Integration Key; generate an RSA keypair, save the private key to `/root/docusign-private.pem` (`chmod 600`); add Redirect URI `https://your-domain.example/settings`.
2. Note your User ID (API Username) and Account ID. Fill `DOCUSIGN_*` in `.env`, restart.
3. Settings → Integrations → DocuSign → **Grant consent** (log in as the sending user, Accept), then **Test connection**.
4. Instant status updates: DocuSign Admin → Connect → enable HMAC, add a key, put it in `DOCUSIGN_CONNECT_HMAC_KEYS`, allow envelope-level Connect. Without it the app polls every 20 minutes.
5. Go live: once DocuSign approves your production account, set `DOCUSIGN_ENV=prod` with the production key/user/account and repeat consent + test.

## 8. End-to-end test with a test lot (Stripe test mode, DocuSign demo)

1. Board → pick a lot with an email you control → open it → Alarm monitoring card → **Prepare agreement** (or Contracts → New contract; lots with a booked appointment appear under the "Appointment booked" filter).
2. Send for signature → sign in the DocuSign email → choose a package.
3. Within a minute the welcome email arrives with **Set up your monthly payment**; click it (no password needed), pay with card `4242 4242 4242 4242`.
4. Contract page shows Active; the welcome packet email arrives (if enabled); the Alarm account card shows the account number and generated codes; Preview the code sheet and welcome packet PDFs.
5. Contracts → **Clients** shows the account with documents; **Revenue** shows MRR and the payment.

### Pay-link and code-sheet rules (worth knowing before the first real customer)

- The welcome email carries a personal magic link per purchaser (`/portal/pay?contract=…#t=…`); it logs them straight in to the payment page, no password needed. Links are valid for **Reminders & emails → Link valid for** days (default 14). Expired, tampered or revoked links show a friendly "link expired" page with the login form.
- The link survives the homeowner creating a password once, but any later password reset revokes it; "Send pay link" on the contract issues fresh ones.
- "Send pay link" shows staff the password-protected page URL only. "Send & show magic links…" returns the magic links for phone support and records that in the contract history.
- Panel codes are stored encrypted with `APP_ENCRYPTION_KEY`. Every reveal, preview or download of a code sheet (staff or homeowner) is recorded in the history. Regenerating the codes withdraws the stored code sheet until a new one is generated.
- Without an email provider the pay link and welcome packet are still created; the contract page says the email could not be sent and offers the link to copy.

## 9. Rollback

```bash
git checkout main && git pull --ff-only origin main && npm ci --include=dev && npm run build
```

Then restart (step 4). New collections (`documenttemplates`, `alarmsecrets`, `brandassets`) and the new fields are ignored by the older code; nothing needs to be dropped.

## 10. Branch clean-up (run on your laptop, not the VPS)

The cloud session could not delete remote branches (its GitHub token only pushes to its own branch). From a clone with push rights:

```bash
git push origin --delete claude/compassionate-brown-3ot2wx claude/email-template-sending-0pwhpe claude/elegant-hawking-zqCdE claude/appointment-booking-system-MSKDW claude/add-email-importance-flag-VrpH0 claude/calendly-event-mapping-fix-hb6jqp claude/email-queue-timing-ui-5opsri claude/email-templates-appointments-7PNkT claude/excel-export-reminders-toggle-0cw9x claude/fix-undefined-buyer-id-L0MYk claude/improve-ui-fix-polling-b2fFN claude/mern-appointment-booking-app-sxX2C claude/project-reminders-navigation-qv4dpp claude/serene-mayer-crxc27 claude/treasure-hill-email-updates-qwdy9g claude/upbeat-mayer-ey6obp
```

Keep: `main`, `claude/relaxed-wright-y0ug2b` (this work), `claude/gifted-johnson-naxc6c` (PR #52), `claude/new-session-rtu4uj` (Aria fix), `claude/bold-brown-61fza4` (Reviews fixes). All three kept branches are already merged into `claude/relaxed-wright-y0ug2b`.
