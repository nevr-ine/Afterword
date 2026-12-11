# Afterword — Deployment Guide

This guide allows anyone with a personal Google account (`@gmail.com` or Google Workspace) to deploy Afterword manually using only a web browser—**no Node.js, Docker, or CLI tools required**.

---

## Part A: Manual Browser Deployment (12 Steps)

### Step 1: Create a Google Apps Script Project
1. Visit [https://script.google.com/](https://script.google.com/) signed into your **personal owner Google account**.
2. Click **New project**.
3. Click the project title (`Untitled project`) at the top and rename it to **Afterword**.

### Step 2: Enable the Manifest File (`appsscript.json`)
1. In the left sidebar, click **Project Settings** (gear icon).
2. Check **Show "appsscript.json" manifest file in editor**.
3. Return to the **Editor** (`<>`) tab.

### Step 3: Import the Source Files
In the Apps Script editor, replace or create each file so the project matches `src/`:

**Script files (`.gs`) — click `+` → `Script` (omit the `.gs` suffix when naming):**
1. `Code` ← paste contents of `src/Code.gs` (replace the default `Code.gs`)
2. `Config` ← paste `src/Config.gs`
3. `Auth` ← paste `src/Auth.gs`
4. `Validation` ← paste `src/Validation.gs`
5. `ServerCrypto` ← paste `src/ServerCrypto.gs`
6. `Storage` ← paste `src/Storage.gs`
7. `Database` ← paste `src/Database.gs`
8. `Mailer` ← paste `src/Mailer.gs`
9. `Scheduler` ← paste `src/Scheduler.gs`
10. `Backup` ← paste `src/Backup.gs`
11. `Health` ← paste `src/Health.gs`

**HTML files (`.html`) — click `+` → `HTML` (omit the `.html` suffix when naming):**
12. `Index` ← paste `src/Index.html`
13. `Styles` ← paste `src/Styles.html`
14. `Locales` ← paste `src/Locales.html`
15. `Crypto` ← paste `src/Crypto.html`
16. `Components` ← paste `src/Components.html`
17. `App` ← paste `src/App.html`

**Manifest file:**
18. Open `appsscript.json` and replace its contents completely with `src/appsscript.json`.

Click **Save project** (`Ctrl+S` / `Cmd+S`).

### Step 4: Authorize Required Google Services
1. In the editor toolbar, select `initializeAfterword` from the function dropdown.
2. Click **Run**.
3. When prompted with **Authorization required**, click **Review permissions** and select your Google account.
4. Because this is your personal self-hosted script (not a public Marketplace app), Google may show *"Google hasn't verified this app"*. Click **Advanced** → **Go to Afterword (unsafe)** → **Allow**.
5. Confirm the execution log completes without errors.

### Step 5: Verify Private Storage & Metadata Database
1. Open your Google Drive. You will see a private folder named **Afterword Private Vault** containing a spreadsheet named **Afterword Metadata DB** with two tabs: `Letters` and `DeliveryLogs`.
2. Confirm sharing is private (`Only you`) with no extra individual viewers or editors. Afterword verifies folder ownership and private ACLs (`verifyPrivateFolderOwnershipAndAccess_`) before reading or writing, and refuses unowned or shared folders without modifying their permissions. Never share this folder or spreadsheet publicly.

### Step 6: Deploy the Owner-Only Web App
1. In the top-right of Apps Script, click **Deploy** → **New deployment**.
2. Click the gear icon next to *Select type* and choose **Web app**.
3. Configure:
   - **Description**: `Afterword v1`
   - **Execute as**: `Me (your-email@gmail.com)`
   - **Who has access**: `Only myself`
4. Click **Deploy** and copy the generated **Web app URL**. Bookmark it privately.

### Step 7: Configure Recipient Email, Timezone & Language
1. Open your Web App URL while signed into your Google account.
2. Navigate to **Settings & Health**.
3. Verify your **Recipient Email Address**, choose your **Display Timezone** (defaults to `Asia/Ho_Chi_Minh`), and choose **English** or **Vietnamese**.
4. Click **Save Settings**.

### Step 8: Install the 15-Minute Cloud Scheduler
1. In **Settings & Health**, click **Install / Repair 15-Min Trigger**. (Afterword creates the new trigger before removing prior ones so a failed installation never leaves your deployment without an active schedule.)
2. Refresh **System Health Diagnostics** and verify **Scheduler Trigger** shows `Healthy (15m)` separately from **Delivery Attention**.

### Step 9: Send a Test Email
1. In **Settings & Health**, click **Send Test Email**.
2. Check your inbox (and Spam folder on the first run; mark *"Not spam"* if needed) to confirm delivery.

### Step 10: Save the Offline Letter Reader & Sealer Locally
1. Copy `offline/decrypt.html` and `offline/encrypt.html` to a safe local folder (and optionally a USB drive or cloud vault). Note that `offline/decrypt.html` is used for `PASSPHRASE`-encrypted letters (`UNTIL_DUE` letters are emailed in plaintext at arrival and require the Key Recovery Bundle + recovery passphrase if restored elsewhere).
2. Open `offline/decrypt.html` in any modern browser with Wi-Fi turned off to verify it loads cleanly.

### Step 11: Create Your Initial Backup
1. In **Settings & Health**, click **Export Full Backup (.json)** after sealing your first letter, and if you use `UNTIL_DUE`, also export a **Key Recovery Bundle (.json)** and securely store its recovery passphrase.
2. Store the backup JSON (and Key Recovery Bundle if applicable) alongside your local copy of `offline/decrypt.html`.

### Step 12: Troubleshooting Common Errors
- **Blank page or `UNAUTHORIZED`**: Ensure you are signed into Chrome with the exact Google account that deployed the Web App, and that `Who has access` is `Only myself`.
- **`QUOTA_EXHAUSTED`**: Consumer Gmail accounts allow 100 `MailApp` recipients per rolling 24 hours. Afterword automatically retries after 60 minutes.
- **Emails go to Spam**: Add your own address to your contacts and mark the test email as *Not spam*.
- **Updated code not showing in Web App**: In Apps Script, click **Deploy** → **Manage deployments** → edit the deployment → select **New version** → **Deploy**.
- **Long-term Google Account Activity Warning**: Installable triggers run under the Google account that created them, and Google may delete personal Google accounts that remain completely inactive for 2 years or more. If you use a dedicated Gmail account solely for Afterword, sign in periodically (e.g., once a year) or run Afterword on your primary active Google account.

---

## Part B: Optional `clasp` CLI Deployment (For Developers)

If you prefer CLI deployment:

```bash
npm install -g @google/clasp
clasp login
cd Afterwords/src
clasp create --type webapp --title "Afterword" --rootDir .
clasp push
clasp deploy --description "Afterword v1"
```

After pushing, still open the Apps Script editor once to run `initializeAfterword` and confirm `Execute as: Me` and `Who has access: Only myself` in the deployment dialog.

---

## Part C: Full Live Rehearsal Checklist (Offline-Device Delivery & Restore Verification)

*This integration rehearsal requires a live Google account and cannot be executed automatically in local Node.js:*

1. Open your deployed Afterword Web App and go to **Write**.
2. Write a short test letter (include Vietnamese characters such as `"Gửi tôi của 20 phút sau — Chào buổi tối!"`) with a test passphrase.
3. Choose **Custom Date & Time** set to **20 minutes in the future**.
4. Confirm and seal the letter. Verify the card appears in **Vault** with status `SEALED`.
5. In **Settings & Health**, confirm **Scheduler Trigger** transitions from `Installed (Never Run)` to `Healthy (15m)` after the first trigger cycle.
6. **Completely close your browser and turn off your computer/phone** (or disconnect all personal devices from the internet) for at least **35 minutes** (allowing up to 15 minutes for the next trigger cycle plus delivery buffer).
7. Turn your device back on and check your email inbox for `"A letter from your past has arrived."` with the `.json` attachment.
8. Download the attached `.json` file, disconnect from the internet, open `offline/decrypt.html`, and decrypt using your test passphrase.
9. Re-open the Afterword Web App **Vault** and confirm the letter's status is now `SENT`.
10. Export a full backup (`Settings & Health` → **Export Full Backup (.json)**), verify `integrity.complete` has no warnings, and optionally rehearse restoring it into a clean Apps Script project while storing an offline copy of the backup, `offline/decrypt.html`, and your passphrase recovery plan outside the deployment account.
