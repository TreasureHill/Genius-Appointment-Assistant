# Deployment runbook: Alarm Monitoring v3, v2, users and modules

**Your production box is a Windows server.** The app is started by `deploy.ps1` (PowerShell, run as Administrator): it hard-resets the repo to a branch on GitHub, runs `npm install` and `npm run build`, kills whatever listens on port 4000, starts `npm start` as a detached, hidden `node` process (logs in `<repo>\logs\server.log` and `server.err.log`), and makes sure Caddy (Windows service or `caddy.exe`) is up on 80/443 proxying to `:4000`. There is no Windows service or scheduled task for the app unless you add one (§4 shows how). `.env` lives in the repo root and is git-ignored, so the hard reset never touches it. The Linux equivalent is in the appendix at the end.

Everything below is PowerShell **as Administrator** on the server. Replace `C:\apps\Genius-Appointment-Assistant` and `<repo folder>` with your repo path from §0.

## After you deploy this update

For a server that runs `main` from before Alarm Monitoring v3 (v2 with users and modules). Do these steps once, in this order. Take the §1 backup first. The browser steps are in **Alarm Monitoring → Settings**, signed in as an admin. What changed: README → *What's new in Alarm Monitoring v3*.

1. **Get the update and restart.**
   - On GitHub, merge the pull request into `main`.
   - GitHub Desktop → *Current branch* `main` → *Fetch origin* → *Pull origin* (or `git pull` in `<repo folder>`).
   - Open PowerShell **as Administrator** in `<repo folder>` and run:

     ```powershell
     npm install --include=dev
     npm run build
     powershell -ExecutionPolicy Bypass -File "<repo folder>\start-server.ps1"
     ```

     Add `-ListenHost 127.0.0.1` to the last line if you use it today (§3). `deploy.ps1` (§3) does the pull, install, build and restart in one go.
   - You do not need to change `.env`. This update adds no new setting.
   - `Get-Content "<repo folder>\logs\server.log" -Tail 60` shows `[templates] seeded 12 document template(s): …` once (the new emails and the proof-of-monitoring letter), and the `[migration] contracts: …` and `[migration] monitoring setup: …` lines. You may also see `[templates] upgraded N template(s) to the new defaults: …` (templates you never edited) and `[templates] new defaults available (edited templates kept): …`. §4 explains each line.
2. **Agreement & legal.** Lot clients keep the agreement you use today until you publish the new one. Custom clients cannot be sent an agreement or recorded on paper until then (the app says "Publish the new agreement first (Settings → Agreement & legal)").
   - **Branding**: fill in Legal name, Business address, Phone, Email, Monitoring centre name and **24/7 phone (as printed)**. Fill in **Certification (only if true)** only if your monitoring centre really holds that listing. Otherwise leave it blank. Save.
   - **Agreement & legal** → *Agreement wording*: check **False-alarm fee** and **When a client cancels**, fill in **Privacy contact**, then **Save wording**.
   - Still in **Agreement & legal**, under *Company details on the agreement*: check every detail, then tick **These details are correct**. The tick only works once nothing is missing, and changing a printed detail later removes it.
   - Click **Preview the new agreement (PDF)** and send that PDF to your lawyer.
   - Once the lawyer is happy: tick **A lawyer reviewed this agreement**, enter the **Review date** and a short **Note**, then click **Publish new agreement** → **Publish**. Publishing cannot be undone. Contracts already sent keep their agreement.
3. **Stripe.** This update listens to 3 more Stripe events. Stripe Dashboard → Developers → Webhooks → your existing endpoint → add these events: `invoice.payment_action_required`, `refund.updated`, `refund.failed` → save. Then **Stripe and DocuSign → Payments (Stripe) → Test connection**. It must say "catalog matches" and "the webhook endpoint sends every event the app needs". If it still names missing events, copy them with the button under the list and add them in Stripe.
4. **DocuSign Connect (optional, recommended).** Connect makes DocuSign tell the app the moment an agreement is signed or declined. Without it the app checks DocuSign every 5 minutes, and each agreement at most once every 15 minutes (DocuSign's limit).
   - DocuSign → *Settings → Connect → Connect Keys* → add a key and copy it.
   - Make sure HMAC signing and envelope-level Connect are allowed on the account. You do not add a Connect configuration: the app adds its own address, `<APP_URL>/api/webhooks/docusign`, to each agreement it sends.
   - `notepad "<repo folder>\.env"` → `DOCUSIGN_CONNECT_HMAC_KEYS=<the key>`. `APP_URL` must be your public `https://` address. Save, then restart with `start-server.ps1` (step 1).
   - Only agreements sent after this use Connect. Older ones keep the 5- and 15-minute checks.
5. **Email.** **Email (Resend)** → type your own address → **Test Resend**. A Resend key with "Sending access" only now passes the test ("Resend key accepted (sending access only), so the domain check was skipped"), and the test email still goes out.
6. **Branding and templates.**
   - **Branding** → **Upload logo** (PNG or JPEG; an SVG shows in the portal only). Check the preview: PDF header and footer, email, and the homeowner portal's dark band. A see-through PNG logo that would be hard to see on the dark band gets a white plate by itself. If you have a light version of your logo, it may look better there.
   - **Emails and documents**: a template marked **Update available** was edited by you and has a newer default. Open it, click **Compare with the new default**, then **Use the new default** or keep yours. The **agreement** also shows **Update available** until you publish the new one: it changes only through **Publish new agreement** (step 2), never through **Use the new default**.
7. **Shared Stripe customers.** In `<repo folder>`, in PowerShell: `npm run stripe:shared-customers -w server`. It only reads: it changes nothing in the database or in Stripe. Older versions could keep one Stripe customer (card and invoices) for the next household of a home.
   - `No shared Stripe customers found.` means there is nothing to do.
   - Otherwise it prints one block per shared customer: `Stripe customer cus_…: 2 households, 2 agreements`, one line per agreement (number, client and address, status, date created), and a "What to do" line. The last line says how many it found and "Nothing was changed."
   - For each block, tell staff to take those clients' card changes by phone. **Do not delete the shared customer in Stripe**: that cancels its subscriptions.
   - The app already handles these clients: their portal Billing page has no Update card button and says "To update your card, call us at … We take the new card by phone." If you can, check this with one of those clients. A newer agreement in the list that is not paid yet gets its own Stripe customer by itself when the client pays.
   - Making a new customer in the Stripe Dashboard does not split them: the agreement keeps the customer it has. Moving a client who already pays to their own customer is a database change for whoever maintains the app.
8. **One test contract, start to finish.** Use your own name, email and card (or Stripe test mode, §8).
   1. Contracts → **New contract** → **Custom client**.
   2. **Review and send**: pick the plans to offer, then send.
   3. Sign from the email.
   4. Pay from the welcome email (**Set up your monthly payment**). The welcome packet email follows.
   5. In the portal: **Setup** → add the emergency contacts and choose the alarm codes → **Review and submit**.
   6. On the contract page: **Monitoring setup** shows the contacts, and **Code sheet** opens the code sheet.
   7. More → **Cancel the service…** → pick a refund → confirm. Check the refund in Stripe and the cancellation email.
   8. Click **Start again**. It makes a new draft for the same client. Remove it with More → **Delete the draft…** when you are done.

### Owner decisions still open

The app works without these. They are yours to decide or do:

- **Start-again email wording.** When staff use **Cancel and start again…**, the cancellation email says: "Until you sign the new agreement and set up payment, alarms from your system are not monitored under an agreement with us." Confirm with your monitoring centre what really happens to those alarms, then keep or change that sentence (Emails and documents → Cancellation).
- **Certification wording.** If you fill in the certification, the agreement prints it with a short explanation. Have your lawyer check both.
- **Codes clause.** The agreement's clause about alarm codes is the same for clients whose keypad PINs we do not hold. Ask your lawyer whether that is right.
- **Contracts signed before this update.** The cancellation rights that count from the day the client got a copy (cooling-off, no copy given) are only worked out for contracts signed after this update, unless the copy day is recorded. If you know that day for an older contract, record it: More → **Copy given to the client…**. If you want the app to work them out for all older contracts, the copy day could be filled in from the welcome emails already sent (they carried the signed PDF): ask whoever maintains the app.
- **Shared Stripe customers** (step 7): keep card updates by phone for those clients, or have whoever maintains the app move each household to its own Stripe customer.
- **A Stripe test-mode run.** Before real clients use the new billing, run the step 8 test once with Stripe test keys. Include a payment, a refund, a voided invoice and a cancellation at the end of the paid period.
- **Paper agreements and tax changes.** If you print a paper agreement, then change the tax rate before you record it, print it again for the client to sign: the app records the new rate, and the old paper shows the old one.

## Upgrading to users and modules (Windows)

For a server already running the alarm monitoring v2 code. After this update every person signs in with their own account (admins create them on the Users page), the app is split into **Genius Appointments** and **Alarm Monitoring**, and Alarm Monitoring email goes through **Resend only** (Genius Appointments keeps SMTP). Take the §1 backup first.

1. On GitHub, merge the pull request into `main`.
2. Get the code: GitHub Desktop → *Current branch* `main` → *Fetch origin* → *Pull origin* (or `git pull` in the repo folder).
3. In an Administrator PowerShell, in the repo folder (`<repo folder>`, §0):

   ```powershell
   npm install --include=dev
   npm run build
   ```

4. `notepad .env` and make sure both Resend values are set (§2, Email):

   ```
   RESEND_API_KEY=re_...
   RESEND_FROM="Apex Surveillance <noreply@your-verified-domain>"
   ```

   Until now a missing key sent contract emails through SMTP and a blank `RESEND_FROM` borrowed `SMTP_FROM`. Not any more: while either value is blank no Alarm Monitoring email goes out (welcome emails, welcome packets, receipts and failed-payment emails wait and go out once both are set; welcome packets only for contracts activated in the last 7 days, an older one is sent with *Send to homeowner* on its contract page). Leave the `SMTP_*` lines as they are: Genius Appointments still sends through them.
5. Restart: `powershell -ExecutionPolicy Bypass -File .\start-server.ps1` in the Administrator PowerShell (add `-ListenHost 127.0.0.1` when Caddy on this machine proxies to `localhost:4000`; once the "Genius server" task from §4 exists, the restart goes through the task and the task's own `-ListenHost` applies). If you run the server in a VS Code terminal instead: Ctrl+C there, then `npm start`. (`deploy.ps1`, §3, does steps 2, 3 and 5 in one go.)
6. `Get-Content .\logs\server.log -Tail 40` (or the VS Code terminal) shows `[migration] users: filled defaults (…)` once: the existing accounts were kept as admins. Before it, `[migration] alarm email hours: copied from the appointment send windows` (step 10) when send windows had been saved.
7. Sign in as before, same username and password. Nobody was logged out.
8. Sidebar footer → **Users** → **New user** for each person: role, access per module (Staff or Manager), *Generate* a temporary password, *Copy* it and hand it over yourself (nothing is emailed). They choose their own password at the first sign-in.
9. Check both email routes: Alarm Monitoring → Settings → **Email (Resend)** shows the status and your sender; type your own address and click **Test Resend**. Genius Appointments → Settings → **Email (SMTP)** → *Send test email to* your address → **Send test**.
10. Optional: Alarm Monitoring → Settings → Reminders & email hours → **Email hours** (when the scheduled reminder emails may go out). They start as a copy of the Genius Appointments send windows (a week with no day on becomes 09:00–18:00 every day, the hours those emails used then) and are independent from then on.

What each role can do: README → *Users, roles and modules*.

## 0. Find out how the box is set up (3 minutes)

What is listening on 4000 and which `node` is it:

```powershell
Get-NetTCPConnection -LocalPort 4000 -State Listen -ErrorAction SilentlyContinue | Select-Object LocalAddress, OwningProcess
Get-CimInstance Win32_Process -Filter "name='node.exe'" | Select-Object ProcessId, CreationDate, CommandLine
```

Where the repo is (the folder that contains `deploy.ps1`), and what it runs:

```powershell
Get-ChildItem C:\, D:\ -Directory -Recurse -Depth 3 -Filter 'Genius-Appointment-Assistant' -ErrorAction SilentlyContinue | Select-Object FullName
```

```powershell
cd C:\apps\Genius-Appointment-Assistant
git remote -v; git branch --show-current; git log -1 --oneline
git rev-parse --short HEAD     # WRITE THIS DOWN: §9 (rollback) goes back to it
node -v; npm -v
Get-Content .\logs\server.log -Tail 20
```

Caddy, MongoDB and any scheduled task that touches the app:

```powershell
Get-Service caddy, MongoDB -ErrorAction SilentlyContinue | Select-Object Name, Status, StartType
Get-Process caddy -ErrorAction SilentlyContinue | Select-Object Id, Path
Get-Content C:\caddy\Caddyfile -ErrorAction SilentlyContinue
Get-ScheduledTask | Where-Object { ($_.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments)" }) -match 'deploy|start-server|node|npm|genius' } | Select-Object TaskName, State
```

`.env` keys that matter (values hidden):

```powershell
Get-Content .env | Select-String '^(NODE_ENV|APP_URL|PORT|HOST|JWT_SECRET|COOKIE_SECURE|MONGO_URL|APP_ENCRYPTION_KEY|RESEND_API_KEY|RESEND_FROM|SMTP_HOST|SMTP_FROM|STRIPE_SECRET_KEY|DOCUSIGN_INTEGRATION_KEY)=' | ForEach-Object { ($_ -split '=',2)[0] + '=<set>' }
```

Write down: the repo path, the current commit, the Caddyfile's `reverse_proxy` target (`localhost:4000` or `127.0.0.1:4000` means Caddy is on this box), the public URL, and whether Caddy is a service (`Get-Service caddy`) or a bare `caddy.exe`. Node must be 20 or newer. `MONGO_URL` blank means `mongodb://127.0.0.1:27017/genius` (the app default).

## 1. Back up before anything else

`mongodump.exe` comes with **MongoDB Database Tools** (separate download from mongodb.com → Tools; it installs to `C:\Program Files\MongoDB\Tools\100\bin`). Adjust that path if yours differs:

```powershell
cd C:\apps\Genius-Appointment-Assistant
$stamp = Get-Date -Format "yyyy-MM-dd-HHmm"
$mongo = ((Get-Content .env | Where-Object { $_ -match '^MONGO_URL=' }) -replace '^MONGO_URL=', '' -replace '["'']', '').Trim()
if (-not $mongo) { $mongo = "mongodb://127.0.0.1:27017/genius" }
$dump = "C:\backups\genius-$stamp"
New-Item -ItemType Directory -Force -Path C:\backups | Out-Null
& "C:\Program Files\MongoDB\Tools\100\bin\mongodump.exe" --uri $mongo --out $dump
Get-ChildItem -Recurse $dump | Select-Object -First 20
Copy-Item .env "C:\backups\env-backup-$stamp.txt"
```

**Stop here if `mongodump` printed an error or the folder is empty.** A good dump has one folder named after the database (`genius` by default) with `.bson` + `.metadata.json` files for `settings`, `lots`, `alarmcontracts`, … Write down `$dump`: §9 uses it.

## 2. Prepare `.env` BEFORE deploying

The new code **refuses to start in production without a real `JWT_SECRET`** (and `deploy.ps1` always starts it with `NODE_ENV=production`), so edit `.env` first. Generate secrets with Node:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Open it in Notepad (`notepad .env`, save as plain UTF-8, one variable per line; a UTF-8 BOM and Windows line endings are fine) and set the values below. Quote any value that contains `#` (e.g. `SMTP_PASS="p#ss"`): an unquoted `#` starts a comment and everything after it is dropped.

Required:

```
NODE_ENV=production
APP_URL=https://your-domain.example          # public https URL; builds portal links, pay links, signing links, webhook URLs
JWT_SECRET=<64 random hex chars>              # NOT the default; changing it logs everyone out and stops signing links already sent
COOKIE_SECURE=true
APP_ENCRYPTION_KEY=<64 random hex chars>      # encrypts homeowner panel codes; BACK IT UP, never rotate casually
PORTAL_JWT_SECRET=                            # leave blank (derived) or set a different random value
```

If you ever change `JWT_SECRET`, signing links already emailed stop working: open each agreement waiting for a signature and use More → **Resend the signing email**.

(`PORT` and `HOST` are set by `deploy.ps1` / `start-server.ps1` for the process; leave them out of `.env` or keep them matching: `PORT=4000`.)

Email: **both providers are required, one per module, with no fallback.** Alarm Monitoring sends through Resend only (off while `RESEND_API_KEY` or `RESEND_FROM` is blank; `RESEND_FROM` never falls back to `SMTP_FROM`). Genius Appointments sends through SMTP only (off whenever `SMTP_HOST` or `SMTP_FROM` is blank):

```
RESEND_API_KEY=re_...                         # from resend.com → API Keys (domain must be verified: SPF + DKIM records)
RESEND_FROM="Apex Surveillance <noreply@your-verified-domain>"   # a verified sender on that domain
SMTP_HOST=smtp.office365.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=<the appointments mailbox>
SMTP_PASS=<the mailbox password>
SMTP_FROM="<sender name> <the appointments mailbox>"
```

Stripe (fill after §6):

```
STRIPE_SECRET_KEY=sk_live_...                 # or sk_test_... while testing
STRIPE_WEBHOOK_SECRET=whsec_...
STRIPE_TAX_RATE_ID=txr_...
STRIPE_API_VERSION=                           # blank = the SDK's 2025-08-27.basil; create the webhook endpoint (§6.3) on that same version
HST_REGISTRATION_NUMBER=123456789RT0001
```

DocuSign (fill after §7; keep the key file OUTSIDE the repo folder):

```
DOCUSIGN_ENV=demo                             # prod once your production account is approved
DOCUSIGN_INTEGRATION_KEY=
DOCUSIGN_USER_ID=
DOCUSIGN_ACCOUNT_ID=
DOCUSIGN_PRIVATE_KEY_PATH=C:\genius-secrets\docusign-private.pem
DOCUSIGN_CONNECT_HMAC_KEYS=
DOCUSIGN_REDIRECT_URI=                        # blank = APP_URL/settings
```

## 3. Deploy the code (pull, install, build, restart)

Decide where the code comes from:

- **Option A (recommended)**: merge the branch into `main` on GitHub first (open a pull request from `claude/relaxed-wright-y0ug2b` to `main`, review, merge). Then the normal deploy:

  ```powershell
  powershell -ExecutionPolicy Bypass -File C:\apps\Genius-Appointment-Assistant\deploy.ps1 -ListenHost 127.0.0.1
  ```

- **Option B**: deploy the branch directly, no merge yet (`deploy.ps1` takes a branch name; later runs without `-Branch` go back to `main`):

  ```powershell
  powershell -ExecutionPolicy Bypass -File C:\apps\Genius-Appointment-Assistant\deploy.ps1 -Branch claude/relaxed-wright-y0ug2b -ListenHost 127.0.0.1
  ```

`-ListenHost 127.0.0.1` keeps `:4000` reachable only from Caddy on the same machine; use it only when the Caddyfile's `reverse_proxy` points at `127.0.0.1:4000` or `localhost:4000` (§0). Leave it out to keep today's behaviour (listen on every interface).

The script prints the commit it deployed, builds the client (about a minute), kills the old `node`, starts the new one and polls `/api/health` for 15 s. **"Deploy complete" is printed even when the health check failed** (yellow line "server didn't answer") — read §4 before moving on.

## 4. Verify, logs, and surviving a reboot

```powershell
cd C:\apps\Genius-Appointment-Assistant
Invoke-WebRequest -UseBasicParsing http://localhost:4000/api/health | Select-Object -ExpandProperty Content
(Invoke-WebRequest -UseBasicParsing http://localhost:4000/api/brand/logo).Headers['Content-Type']
Invoke-WebRequest -UseBasicParsing http://localhost:4000/api/portal/brand | Select-Object -ExpandProperty Content
Get-Content .\logs\server.log -Tail 40
Get-Content .\logs\server.err.log -Tail 20
```

Expect `{"ok":true,...}`, `image/png`, and the Apex brand JSON. In `server.log` look for:

- `[migration] alarm email hours: copied from the appointment send windows` — first boot after the users and modules update only, when send windows had been saved: the Alarm Monitoring email hours start as a copy of them.
- `[migration] users: filled defaults (…)` — first boot after the users and modules update only; the existing accounts are kept as admins.
- `[migration] armed the monitoring account counter at 84500 (next number AK84501)` — first boot only; it stores the account-number counter so the first monitoring account is `AK84501` even before you open Settings (§5, step 7, to change it).
- `[templates] seeded 26 document template(s): …` — first boot of a new install only. After the v3 update it says `seeded 12` once (the new emails and the proof-of-monitoring letter).
- `[templates] upgraded N template(s) to the new defaults: …` — once after the v3 update: templates you never edited now use the new wording. `[templates] new defaults available (edited templates kept): …` lists the ones you edited, and the agreement until you publish the new one; they show **Update available** in Settings → Emails and documents.
- `[migration] contracts: household keys filled on N contract(s)` and `[migration] contracts: dropped the one_current_per_lot index (now one current contract per household)` — first boot after the v3 update only.
- `[migration] monitoring setup: feature start recorded (…)` and `[migration] monitoring setup: N contract(s) marked submitted, N legacy; monitoring start date recorded on N` — first boot after the v3 update only. Contracts signed before the update that already have codes or contacts count as set up. The others are marked as older contracts and get no setup reminders. Running contracts get a monitoring start date from the install date or the first payment.
- `[migration] custom clients: N system(s) marked connected (monitoring had started)` — only when a monitoring-only (custom) client was marked live before its system was marked connected. Each such system is marked connected from its monitoring start day. You will normally not see this line, and a second boot never shows it.
- `[server] listening on 127.0.0.1:4000 (production)` (or `*:4000`).
- Nothing like `[env] JWT_SECRET ...` or `refusing to start` in `server.err.log`. If the server did not come up, the reason is in `server.err.log`; fix `.env` and run `start-server.ps1` (below).

Restart after an `.env` change (no pull, no build; ~20 s):

```powershell
powershell -ExecutionPolicy Bypass -File C:\apps\Genius-Appointment-Assistant\start-server.ps1 -ListenHost 127.0.0.1
```

**Reboots and sign-outs**: a server started by `deploy.ps1` or `start-server.ps1` from your RDP session runs inside that logon session, so it dies when the machine restarts **and when you sign out** (disconnecting the session is fine). If §0 found no scheduled task for the app, register one so the server runs as SYSTEM and comes back after a restart (Caddy as a service already does; check `Get-Service caddy` shows `StartType Automatic`). Both scripts need an elevated (Run as Administrator) PowerShell once the task exists: stopping, starting or reading a SYSTEM task and killing its node are refused from a normal prompt.

The task runs as SYSTEM, which only sees the **machine** PATH, and `start-server.ps1` launches `npm.cmd` by name (falling back to `C:\Program Files\nodejs\npm.cmd`). This must print the folder holding `npm.cmd` (normally `C:\Program Files\nodejs\`, added by the official Node.js installer); if it prints nothing, reinstall Node with the MSI, or put the full path to `npm.cmd` into the task's copy `C:\genius-tools\start-server.ps1` (editing the repo's file changes nothing until it is copied again):

```powershell
$machinePath = [Environment]::ExpandEnvironmentVariables([Environment]::GetEnvironmentVariable('Path', 'Machine'))
$machinePath -split ';' | Where-Object { $_ -and (Test-Path -LiteralPath "$($_.TrimEnd('\'))\npm.cmd" -ErrorAction SilentlyContinue) }
```

The task runs a **copy** of `start-server.ps1` kept outside the repo (`C:\genius-tools`, locked down to Administrators and SYSTEM like `C:\genius-secrets` in §7: a folder created directly under `C:\` inherits Modify for every authenticated user, and this file runs as SYSTEM at every boot), so a rollback to older code (§9) or a hard reset never removes the file the task points at. `$repo` must not end in a backslash:

```powershell
$repo = "C:\apps\Genius-Appointment-Assistant"
New-Item -ItemType Directory -Force -Path C:\genius-tools | Out-Null
icacls C:\genius-tools /inheritance:r /grant:r "Administrators:(OI)(CI)F" "SYSTEM:(OI)(CI)F" | Out-Null
Copy-Item "$repo\start-server.ps1" C:\genius-tools\start-server.ps1 -Force
icacls C:\genius-tools\start-server.ps1   # must list only BUILTIN\Administrators and NT AUTHORITY\SYSTEM
$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -ExecutionPolicy Bypass -File C:\genius-tools\start-server.ps1 -RepoDir `"$repo`" -ListenHost 127.0.0.1 -NoTask" -WorkingDirectory $repo
$trigger = New-ScheduledTaskTrigger -AtStartup
$trigger.Delay = 'PT30S'   # let the MongoDB service come up first
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -Priority 4
Register-ScheduledTask -TaskName "Genius server" -Action $action -Trigger $trigger -Settings $settings -User "SYSTEM" -RunLevel Highest -Force
Start-ScheduledTask -TaskName "Genius server"; Start-Sleep 25; Invoke-WebRequest -UseBasicParsing http://localhost:4000/api/health | Select-Object StatusCode
```

Notes on that block:

- Drop `-ListenHost 127.0.0.1` from the `$action` line if you did not use it in §3. Caddy does not need to change: only the Node process binds differently.
- `-NoTask` on the `$action` line makes the task's own run of `start-server.ps1` start node directly instead of "restarting through the task" (which would stop the very task it runs in). The script also recognises the SYSTEM account, but `-NoTask` keeps this safe if the task is ever changed to run as another account.
- `ExecutionTimeLimit` zero matters: with the default 3-day limit the Task Scheduler would kill node after three days. `-Priority 4` runs node at normal process priority; the Task Scheduler default (7) is Below Normal, so under CPU contention with MongoDB, Caddy or Defender the API would be starved.
- `RestartCount` / `RestartInterval` only retry a start that failed (the script exits 1 when `/api/health` does not answer, for example because MongoDB was still starting: the server gives up after 10 s and exits; the 30 s trigger delay avoids most of that). They do not restart a node that crashes later: the task then simply ends, and you restart with `start-server.ps1` by hand or at the next reboot.
- The folder is locked down before the script is copied in, so the copy inherits only Administrators and SYSTEM. If the `icacls ...\start-server.ps1` line lists anyone else (`Authenticated Users`, `Users`), delete the file and run the `Copy-Item` line again.
- The copy does not update itself: after any deploy that changes `start-server.ps1` in the repo, run the `Copy-Item` line again (the task uses the new file at its next start). `deploy.ps1` prints a NOTE when the two differ.
- A run started by the Task Scheduler has no console: anything that fails before node starts (wrong `-RepoDir`, missing `.env` or `client\dist`, `npm.cmd` not found) is written to `C:\genius-tools\start-server.log`; once node runs, its output is in `logs\server.log` / `server.err.log` as usual.

Once the task exists, **every restart goes through it**: this branch's `deploy.ps1` and `start-server.ps1` detect the task and restart through it automatically (the task's own `-ListenHost` applies then), so the `.env`-change restart above and the restarts in §6 and §7 keep the server under SYSTEM. If the server ever ends up in your own session anyway (an older `deploy.ps1` from `main`, or `start-server.ps1 -NoTask`), hand it back:

```powershell
Stop-ScheduledTask -TaskName "Genius server" -ErrorAction SilentlyContinue
Get-NetTCPConnection -LocalPort 4000 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
1..15 | ForEach-Object { if ((Get-ScheduledTask -TaskName "Genius server").State -eq 'Running') { Start-Sleep 1 } }   # Start is ignored while the task still counts as running
Start-ScheduledTask -TaskName "Genius server"; Start-Sleep 25
Invoke-WebRequest -UseBasicParsing http://localhost:4000/api/health | Select-Object StatusCode
Get-ScheduledTask -TaskName "Genius server" | Select-Object State
Get-ScheduledTaskInfo -TaskName "Genius server" | Select-Object LastRunTime, LastTaskResult
```

`Stop-ScheduledTask` comes first because the task counts as running for as long as its `node` lives, and `Start-ScheduledTask` does nothing for a running task (the default "do not start a new instance" policy). For the same reason a healthy server shows `State Running` and `LastTaskResult 267009` (0x41301, "the task is currently running"): that is the good case. `LastTaskResult` only turns into the script's exit code once nothing from the task is left: `0` = the health check passed earlier and node has since exited or been stopped; `1` = `start-server.ps1` gave up (wrong `-RepoDir`, missing `.env` or `client\dist`, or no answer on `/api/health` within 20 s), read `C:\genius-tools\start-server.log` and `logs\server.err.log`; any other value = `powershell.exe` itself failed, usually because the `-File` path in the task's action does not exist.

## 5. First-time configuration in the browser

1. Sign in as an admin → **Alarm Monitoring** (module switcher at the top of the sidebar) → **Settings**.
2. **Branding**: confirm company name, legal name, business address, phone, email, website, the monitoring centre name and 24/7 phone, and colours; upload your logo if it differs from the bundled Apex one (check the preview).
3. **Plans and pricing**: check the plans and the tax rate; edit if needed. Save.
4. **Agreement & legal**: the company details, the agreement wording, the lawyer review record and **Publish new agreement** (see *After you deploy this update*, step 2).
5. **Signing** (who emails the signing link, signing reminders, the DocuSign subject and message) and **Monitoring setup** (who sets the alarm codes, setup reminders, keypad PINs for custom clients).
6. **Reminders & email hours**: days before charge, failed-payment reminder days, nudges, email hours, pay link (*Link valid for*), welcome packet on activation, code sheet in portal, require closed lot, default signing mode, internal copy address.
7. **Installation defaults**: installer name, panel model, keypads, connection, app name, and the account number prefix + counter. **Do this BEFORE any agreement is signed or uploaded** (DocuSign completion, the poller and a paper upload all assign the next number). The first boot already armed the counter at `84500` (boot log: `[migration] armed the monitoring account counter…`), so the first account will be `AK84501`, never `AK00001`, even if you postpone this step; it is still the only moment to pick a different starting point. If your monitoring centre has already issued numbers, set the counter to the last one issued (e.g. `84501` makes the next account `AK84502`) and click Save. Prefix, number of digits and counter lock once the first number is assigned — the form then answers "Account numbers have already been assigned; the account counter can no longer be changed" and only a database edit can move them.
8. **Email (Resend)**: the status and your `RESEND_FROM` sender; type your own address and click **Test Resend**. Genius Appointments → Settings → **Email (SMTP)** has its own test (*Send test*).
9. **Emails and documents**: open the agreement template and have the billing terms approved by your legal contact before any real homeowner signs; review the welcome packet, code sheet and proof-of-monitoring letter; use Preview. Review the email wording; use Send test.
10. **Users** (sidebar footer): create an account for each person (see *Upgrading to users and modules* above).

## 6. Stripe (one time per mode: test, then live)

1. Stripe Dashboard → Developers → API keys: copy the secret key into `STRIPE_SECRET_KEY`, run `start-server.ps1` (§4).
2. In the app: Alarm Monitoring → Settings → Plans and pricing → **Sync prices to Stripe**. It creates the products, the monthly prices and the HST tax rate and shows the ids. Put the tax rate id in `STRIPE_TAX_RATE_ID`, restart. (CLI alternative from the repo folder: `npm run stripe:bootstrap -w server`.) Custom plans and per-client prices need no Stripe price.
3. Stripe Dashboard → Developers → Webhooks → **Add destination** (*Your account*, *Snapshot* payload; older dashboards say **Add endpoint**) for `https://your-domain.example/api/webhooks/stripe` with these 16 events (the same list, with a copy button, is in Alarm Monitoring → Settings → Stripe and DocuSign → Payments (Stripe)):

   ```
   checkout.session.completed
   checkout.session.expired
   customer.subscription.created
   customer.subscription.updated
   customer.subscription.deleted
   customer.subscription.paused
   customer.subscription.resumed
   invoice.finalized
   invoice.paid
   invoice.payment_failed
   invoice.payment_action_required
   invoice.voided
   invoice.marked_uncollectible
   charge.refunded
   refund.updated
   refund.failed
   ```

   Copy the signing secret into `STRIPE_WEBHOOK_SECRET`, restart. **Upgrading from v2?** Keep your endpoint: Stripe Dashboard → Developers → Webhooks → your existing endpoint → add events: `invoice.payment_action_required`, `refund.updated`, `refund.failed`. The signing secret does not change.
4. Stripe Dashboard → Settings → Emails: turn **off** Stripe's own receipts and upcoming-renewal emails (the app sends branded ones). Settings → Subscriptions and emails → Smart Retries: end in "mark the subscription unpaid".
5. Alarm Monitoring → Settings → Stripe and DocuSign → Payments (Stripe) → **Test connection** must say "catalog matches" and "the webhook endpoint sends every event the app needs". It reads your webhook endpoints from Stripe and names any event that is missing, an endpoint that is turned off, or no endpoint for `APP_URL/api/webhooks/stripe`. If Stripe does not let the key read webhook endpoints, it only warns.

**Changing the tax rate later.** Plans and pricing refuses a new tax rate while sent agreements, or signed agreements waiting for payment, show the current rate. It names them (up to 5). Get them paid or cancel them first. Once the new rate is saved, online payment stays off ("Online payment is temporarily unavailable (Stripe tax rate check failed)") until `STRIPE_TAX_RATE_ID` is a Stripe tax rate with the same percentage. Click **Sync prices to Stripe** (it finds or creates that rate and shows its id), put the new id in `STRIPE_TAX_RATE_ID`, and restart. **Test connection** then says "catalog matches" again. Running subscriptions keep their old Stripe tax rate.

## 7. DocuSign (one time)

1. DocuSign Developer account → Apps and Keys → Add App: note the Integration Key; generate an RSA keypair; add Redirect URI `https://your-domain.example/settings`. Save the private key outside the repo, e.g. `C:\genius-secrets\docusign-private.pem`, and point `DOCUSIGN_PRIVATE_KEY_PATH` at it:

   ```powershell
   New-Item -ItemType Directory -Force -Path C:\genius-secrets | Out-Null
   notepad C:\genius-secrets\docusign-private.pem      # paste the key, save
   icacls C:\genius-secrets /inheritance:r /grant:r "Administrators:(OI)(CI)F" "SYSTEM:(OI)(CI)F"
   ```

   (the §4 task runs as SYSTEM, which the grant above covers; if the server runs under another account, add it to the `icacls` grant). If `logs\server.err.log` (not `server.log`: it is a warning, and both scripts send stderr there) prints `[env] DOCUSIGN_PRIVATE_KEY_PATH could not be read (ENOENT|EACCES) — DocuSign disabled`, the path or the permissions are wrong for the account that runs node: fix them and restart.
2. Note your User ID (API Username) and Account ID. Fill `DOCUSIGN_*` in `.env`, restart.
3. Alarm Monitoring → Settings → Stripe and DocuSign → Agreements (DocuSign) → **Grant consent** (log in as the sending user, Accept), then **Test connection**.
4. Instant status updates (DocuSign Connect): DocuSign *Settings → Connect → Connect Keys* → add an HMAC key, put it in `DOCUSIGN_CONNECT_HMAC_KEYS`, and make sure HMAC signing and envelope-level Connect are allowed on the account. `APP_URL` must be https. Restart. The app adds its listener (`APP_URL/api/webhooks/docusign`) to each agreement it sends from then on. Without Connect the app checks DocuSign every 5 minutes, and each agreement at most once every 15 minutes (DocuSign's limit).
5. Go live: once DocuSign approves your production account, set `DOCUSIGN_ENV=prod` with the production key/user/account and repeat consent + test.

## 8. End-to-end test with a test lot (Stripe test mode, DocuSign demo)

1. Board → pick a lot with an email you control → open it → Alarm monitoring card → **Prepare agreement** (or Contracts → **New contract** → **Builder lot**; lots with a booked appointment appear under the "Appointment booked" filter). For a client without a builder lot: **New contract** → **Custom client**.
2. **Review and send** → pick the plans to offer → send. Sign from the signing email (the app's own signing link, or DocuSign's email when Settings → Signing says so) and choose a plan.
3. Once the agreement is signed (at once with DocuSign Connect, otherwise at the next DocuSign check) the welcome email arrives with **Set up your monthly payment**; click it (no password needed), pay with card `4242 4242 4242 4242`.
4. Contract page shows Active; the welcome packet email arrives (if enabled). In the portal, **Setup** → add the emergency contacts and choose the codes → **Review and submit** (or, when Settings → Monitoring setup says the app creates the codes, staff do it on the contract page). **Monitoring setup → Code sheet** opens the code sheet; preview the welcome packet in **Documents**.
5. Contracts → **Clients** shows the account with documents; **Revenue** shows MRR and the payment.
6. Cancel it: More → **Cancel the service…** → pick a refund → confirm. Then **Start again** makes a new draft for the same client.

### Pay-link and code-sheet rules (worth knowing before the first real customer)

- The welcome email carries a personal magic link per purchaser (`/portal/pay?contract=…#t=…`); it logs them straight in to the payment page, no password needed. Links are valid for **Reminders & email hours → Pay link → Link valid for** days (default 14). Expired, tampered or revoked links show a friendly "link expired" page with the login form.
- A magic-link session can only pay: documents, receipts and card settings need a password (the portal says so). The link survives the homeowner creating a password through the invite once; any "forgot password" reset revokes it; "Send pay link" on the contract issues fresh ones.
- "Send pay link" shows staff the password-protected page URL only. "Send & show magic links…" returns the magic links for phone support and records that in the contract history.
- Panel codes are stored encrypted with `APP_ENCRYPTION_KEY`. The code sheet is made when someone opens it and is never stored (a copy stored by an older version shows as "Code sheet (old stored copy)" in Documents). Every reveal of the codes and every code sheet (staff or homeowner) is recorded in the history. Each staff member can open codes or code sheets 30 times an hour; after that the app asks them to wait. When one person opens the codes of more than 5 agreements in an hour, the admins get one alert.
- Checkout always charges the price printed on the signed agreement; if you change a plan price afterwards, contracts signed earlier keep theirs. A tax rate change needs a matching new `STRIPE_TAX_RATE_ID` (§6, *Changing the tax rate later*).
- Sign-in limits, the 30-an-hour limit above, the 15-minute spacing of contact-view records and some DocuSign checks are kept in the server's memory. A restart resets them, and they assume one server process: never run two copies of the server for the same database. The 15-minute lock after 10 wrong portal passwords is kept in the database and survives a restart.
- Without Resend configured (`RESEND_API_KEY` and `RESEND_FROM`) the pay link and welcome packet are still created; the contract page says the email could not be sent (Resend is not configured) and offers the link to copy. The automatic emails go out once Resend is set and the server restarted (welcome packets only for contracts activated in the last 7 days; send an older one with *Send to homeowner* on its contract page).

## 9. Rollback

**Code.** `deploy.ps1` always deploys a branch from GitHub, so rolling back means deploying what was live before:

- **Option B** (you deployed the branch directly): `main` is untouched, so plain `deploy.ps1` (no `-Branch`) puts it back.
- **Option A** (the branch was merged into `main`): on GitHub open the merged pull request and click **Revert** (merge the revert PR), then run `deploy.ps1` again. Without GitHub: `git checkout <commit from §0>` in the repo folder, `npm run build`, then `powershell -ExecutionPolicy Bypass -File C:\genius-tools\start-server.ps1 -RepoDir C:\apps\Genius-Appointment-Assistant` (with the task registered this hands the restart to the task) — and remember that the next `deploy.ps1` resets to `origin/main` again.

The rolled-back code has no `start-server.ps1`, and its `deploy.ps1` has no `-ListenHost` and no task hand-off: it starts the server in your session. The §4 task keeps working because it runs the copy in `C:\genius-tools`; after an old-style `deploy.ps1` run, hand the server back to the task with the Stop/Start block at the end of §4. The rolled-back server also ignores `HOST`, so while it runs `:4000` listens on every interface again even though the task passes `-ListenHost 127.0.0.1`; the task's health check (`localhost:4000`) still passes. Anything that fails before node starts under the task is in `C:\genius-tools\start-server.log`.

**Database.** Normally leave it alone. The older code ignores the new collections (`documenttemplates`, `alarmsecrets`, `brandassets`, the `code_sheet` / `welcome_packet` rows in `contractdocuments`) and the new `Setting` / contract fields, so nothing has to be dropped and whatever was recorded while v2 ran stays. **Rolling back from v3:** v2 cannot change contracts for custom clients (they have no builder lot) and does not know the new setup, cancellation and signing records, so roll back only if you must and deploy v3 again as soon as you can. Restore the §1 dump **only if data was actually corrupted**, knowing that it discards everything written since the dump in the collections it restores (stop the server first, start it after):

```powershell
& "C:\Program Files\MongoDB\Tools\100\bin\mongorestore.exe" --uri "mongodb://127.0.0.1:27017/genius" --drop "C:\backups\genius-<stamp>\genius"
```

## 10. Branch clean-up (run on your laptop, not the server)

The cloud session could not delete remote branches (its GitHub token only pushes to its own branch). From a clone with push rights:

```bash
git push origin --delete claude/elegant-hawking-zqCdE claude/appointment-booking-system-MSKDW claude/add-email-importance-flag-VrpH0 claude/calendly-event-mapping-fix-hb6jqp claude/email-queue-timing-ui-5opsri claude/email-templates-appointments-7PNkT claude/excel-export-reminders-toggle-0cw9x claude/fix-undefined-buyer-id-L0MYk claude/improve-ui-fix-polling-b2fFN claude/mern-appointment-booking-app-sxX2C claude/project-reminders-navigation-qv4dpp claude/serene-mayer-crxc27 claude/treasure-hill-email-updates-qwdy9g claude/upbeat-mayer-ey6obp
```

That is the twelve branches already merged into `main` plus two superseded prototypes: `claude/elegant-hawking-zqCdE` (pagination, superseded) and `claude/appointment-booking-system-MSKDW` (April 2026 prototype).

**Not deleted:** `claude/compassionate-brown-3ot2wx` (unified inbox with drafted replies, 3 commits, never opened as a PR, unmerged) and `claude/email-template-sending-0pwhpe` ("Send anyway" override, 1 commit, unmerged). Neither is contained in `main` or in `claude/relaxed-wright-y0ug2b`; deleting them makes that work unreachable. Decide on them first (status report §4.2 / §4.5). If you do want everything gone, tag the two first so the commits stay reachable, then add them to the delete command:

```bash
git fetch origin && git tag archive/inbox origin/claude/compassionate-brown-3ot2wx && git tag archive/send-anyway origin/claude/email-template-sending-0pwhpe && git push origin --tags
```

Keep: `main`, `claude/relaxed-wright-y0ug2b` (this work), `claude/gifted-johnson-naxc6c` (PR #52), `claude/new-session-rtu4uj` (Aria fix), `claude/bold-brown-61fza4` (Reviews fixes). All three kept branches are already merged into `claude/relaxed-wright-y0ug2b`.

---

## Appendix: the same steps on a Linux VPS (pm2 / systemd behind Caddy or nginx)

Kept for a future move; everything above is the Windows path. The configuration (§5–§8) and the branch clean-up (§10) are identical.

### 0. Find out how the box is set up (2 minutes)

```bash
cd "$(dirname "$(find / -path '*/Genius-Appointment-Assistant/deploy.ps1' -o -path '*/genius*/deploy.ps1' 2>/dev/null | head -1)")" 2>/dev/null; pwd
```

```bash
git remote -v && git branch --show-current && git log -1 --oneline
```

```bash
git rev-parse --short HEAD   # WRITE THIS DOWN: §9 (rollback) checks this commit out again
```

```bash
node -v && npm -v && (pm2 list 2>/dev/null || true) && (systemctl list-units --type=service | grep -iE 'genius|node' || true)
```

Which Linux user runs the app (the DocuSign key file in steps 3 and 7 must be readable by that user, not just by root):

```bash
ps -o user= -p "$(pm2 pid <name>)"          # pm2
systemctl show -p User,ExecStart <unit>      # systemd (an empty User= means root)
```

```bash
ls -la .env && grep -E '^(NODE_ENV|APP_URL|PORT|HOST|JWT_SECRET|COOKIE_SECURE|MONGO_URL)=' .env | sed 's/=.*/=<set>/'
```

```bash
(ls /etc/caddy/Caddyfile 2>/dev/null && grep -n -A3 'reverse_proxy' /etc/caddy/Caddyfile) || (ls /etc/nginx/sites-enabled/ 2>/dev/null)
```

Write down: repo path, the current commit, process manager (`pm2` name or `systemd` unit) and the user it runs as, the public URL (`APP_URL`), and whether Caddy/nginx proxies to `127.0.0.1:4000`.

Node must be 20 or newer. MongoDB must be reachable at `MONGO_URL` (blank in `.env` = `mongodb://127.0.0.1:27017/genius`, the app's default).
### 1. Back up before anything else

`mongodump` comes with the `mongodb-database-tools` package. The first line reads `MONGO_URL` from `.env` (quotes stripped) and falls back to the app's default when the line is missing:

```bash
MONGO_URL=$(grep '^MONGO_URL=' .env | cut -d= -f2- | tr -d "\"'")
STAMP=$(date +%F-%H%M)
mongodump --uri "${MONGO_URL:-mongodb://127.0.0.1:27017/genius}" --out "/root/backup-genius-$STAMP" && ls -laR "/root/backup-genius-$STAMP" | head -40
```

**Stop here if `mongodump` printed an error or the directory is empty.** A good dump has one folder named after the database (`genius/` by default) with `.bson` + `.metadata.json` files for `settings`, `lots`, `alarmcontracts`, … Fix `MONGO_URL` or the tools install before going on, and write down the backup path: §9 uses it.

```bash
cp .env "/root/.env.backup-$(date +%F-%H%M)"
```
### 2. Get the code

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
### 3. Update `.env`

Open `.env` and set the following. Generate secrets with `openssl rand -hex 32`.

Required for production (the server refuses to start without a real `JWT_SECRET`):

```
NODE_ENV=production
APP_URL=https://your-domain.example          # public https URL; builds portal links, pay links, signing links, webhook URLs
JWT_SECRET=<64 random hex chars>              # NOT the default; changing it logs everyone out and stops signing links already sent
COOKIE_SECURE=true
HOST=127.0.0.1                                # only if Caddy/nginx on this box proxies to :4000
APP_ENCRYPTION_KEY=<64 random hex chars>      # encrypts homeowner panel codes; BACK IT UP, never rotate casually
PORTAL_JWT_SECRET=                            # leave blank (derived) or set a different random value
```

Email: both providers are required, one per module, with no fallback (Resend for Alarm Monitoring, SMTP for Genius Appointments). One variable per line — `.env` has no "several on one line" syntax, dotenv would read everything after `SMTP_HOST=` as the host name:

```
RESEND_API_KEY=re_...                         # from resend.com → API Keys (domain must be verified: SPF + DKIM records)
RESEND_FROM="Apex Surveillance <noreply@your-verified-domain>"   # required with the key; never falls back to SMTP_FROM
# SMTP: Genius Appointments email only (outbox, template tests, Aria); never used for Alarm Monitoring. Off whenever SMTP_HOST or SMTP_FROM is blank
SMTP_HOST=smtp.office365.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=<the appointments mailbox>
SMTP_PASS=<the mailbox password>
SMTP_FROM="<sender name> <the appointments mailbox>"
```

Stripe (fill after step 6):

```
STRIPE_SECRET_KEY=sk_live_...                 # or sk_test_... while testing
STRIPE_WEBHOOK_SECRET=whsec_...
STRIPE_TAX_RATE_ID=txr_...
STRIPE_API_VERSION=                           # blank = the SDK's 2025-08-27.basil; create the webhook endpoint (step 6.3) on that same version
HST_REGISTRATION_NUMBER=123456789RT0001
```

`STRIPE_API_VERSION` blank means the installed Stripe SDK's version (`2025-08-27.basil`). Create the Stripe webhook endpoint on that same version: the app re-fetches every object from Stripe before mirroring it, so a mismatch is tolerated, but it is not recommended.

DocuSign (fill after step 7):

```
DOCUSIGN_ENV=demo                             # prod once your production account is approved
DOCUSIGN_INTEGRATION_KEY=
DOCUSIGN_USER_ID=
DOCUSIGN_ACCOUNT_ID=
DOCUSIGN_PRIVATE_KEY_PATH=/etc/genius/docusign-private.pem   # outside the repo, READABLE BY THE USER FROM STEP 0 (see step 7.1)
DOCUSIGN_CONNECT_HMAC_KEYS=
DOCUSIGN_REDIRECT_URI=                        # blank = APP_URL/settings
```
### 4. Restart and verify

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

Also read the first 40 log lines for these:

- `[migration] alarm email hours: copied from the appointment send windows` — printed once, on the first boot after the users and modules update, when send windows had been saved: the Alarm Monitoring email hours start as a copy of them.
- `[migration] users: filled defaults (…)` — printed once, on that same boot; the existing accounts are kept as admins.
- `[migration] armed the monitoring account counter at 84500 (next number AK84501)` — printed once, on the first boot after this upgrade. It stores the account-number counter in the database, so the first monitoring account is `AK84501` even before anyone opens Settings (see step 5, Installation defaults, to change it). Not printed again on later boots.
- The `[templates] seeded 12 …`, `[templates] upgraded …` and `[migration] contracts: …` / `[migration] monitoring setup: …` lines — printed once, on the first boot after the v3 update (Windows §4 explains each).
- `[env] DOCUSIGN_PRIVATE_KEY_PATH could not be read (EACCES|ENOENT) — DocuSign disabled` — the key file is missing or not readable by the user that runs the app; the server still boots, with DocuSign off (Alarm Monitoring → Settings → Stripe and DocuSign → Agreements (DocuSign) says not configured and Grant consent / Test connection stay disabled). Fix the path or the permissions as in step 7.1 and restart.
### 9. Rollback

**Code.** Which commands depends on how you got the code in step 2:

- **Option B** (you checked the branch out directly): go back to `main`:

  ```bash
  git checkout main && git pull --ff-only origin main
  ```

- **Option A** (the branch was merged into `main`): `main` now *is* the new code, so `git pull` changes nothing. Check out the commit you wrote down in step 0:

  ```bash
  git checkout <commit from step 0>
  ```

  or, to keep `main` deployable for `deploy.ps1` and the next pull, revert the merge on GitHub ("Revert" button on the merged pull request) or from a clone with push rights. With a merge commit (`<merge commit>` = `git log --merges -1 --format=%h origin/main`):

  ```bash
  git revert -m 1 <merge commit> && git push origin main
  ```

  If you used **Squash and merge**, there is no merge commit: revert the single squash commit instead (`git log -1 --format=%h origin/main` right after the merge):

  ```bash
  git revert <squash commit> && git push origin main
  ```

  and then on the VPS `git checkout main && git pull --ff-only origin main`.

In both cases rebuild and restart (step 4):

```bash
npm ci --include=dev && npm run build
```

**Database.** Normally leave it alone. The older code ignores the new collections (`documenttemplates`, `alarmsecrets`, `brandassets`, the `code_sheet` / `welcome_packet` rows in `contractdocuments`) and the new `Setting` / contract fields (Mongoose keeps unknown fields), so nothing has to be dropped, and whatever was recorded while v2 ran (contracts, payments, events) stays. Restore the step-1 dump **only if data was actually corrupted**, knowing that it discards everything written since the dump — every contract, payment, webhook event, lot and email change — in the collections it restores:

```bash
MONGO_URL=$(grep '^MONGO_URL=' .env | cut -d= -f2- | tr -d "\"'")
mongorestore --uri "${MONGO_URL:-mongodb://127.0.0.1:27017/genius}" --drop /root/backup-genius-<stamp>/genius
```

(`genius` = the folder `mongodump` created, named after the database in `MONGO_URL`; `--drop` replaces each collection with the dumped copy. Stop the app first, restart it after.)
