# Afterword — Backup & Long-Term Recovery

## 1. Why Backups Matter

Even though Afterword runs on Google infrastructure, no free cloud service is guaranteed to remain available forever, and accounts can be lost or changed. Because Afterword uses a simple, documented, self-contained JSON format (`afterword-encrypted-letter` v1/v2), **you can decrypt any `PASSPHRASE`-mode exported letter 20+ years from now using `offline/decrypt.html` even if Google Apps Script, Google Drive, and Gmail cease to exist**. (For `UNTIL_DUE` letters, migrating to a new Google Apps Script project requires **all three**: the normal backup JSON, the **Key Recovery Bundle** JSON, and its recovery passphrase.)

## 2. Exporting a Full Backup

1. Open Afterword → **Settings & Health**.
2. Click **Export Full Backup (.json)**.
3. Save `afterword-backup-YYYY-MM-DD.json` together with `offline/decrypt.html` in at least two independent locations (for example, an encrypted external drive and a separate cloud backup).

### What the Backup Contains
- `format`: `"afterword-backup"`, `backup_version`: `1`
- `integrity`: `{ complete, total_letters, valid_payloads, missing_payloads, verified_payloads, structural_only_payloads, corrupted_payloads, missing_seal_key_ids, ... }` — verifies that the `Letters` database tab is present, validates every letter's metadata (including optional timestamps and `delivery_plan_json`) and Drive envelope cross-checks (`id`, `seal_mode`, `scheduled_at_utc`, `recipient_email`), and verifies `UNTIL_DUE` ciphertext authentication tags when keys are available (`VERIFIED`, `STRUCTURAL_ONLY`, or `CORRUPTED`). `missing_seal_key_ids` tracks any letter lacking a stored key, including `SENT` letters that need their key for Vault **Read Again**.
- `letters`: Every letter's metadata (`Letters` row, including `seal_mode` and pinned `recipient_email`) paired with its `encrypted_payload` JSON (or `null` + `payload_error` if unreadable)
- `delivery_logs`: Recent audit history from `DeliveryLogs` (restored deduplicated by `event_id` so repeated imports never duplicate audit rows)
- `config`: Non-credential configuration (`recipient_email`, `timezone`, `language`, `scheduler_interval_minutes`)
- **Zero passphrases, zero `UNTIL_DUE` seal keys, zero plaintext letters, zero OAuth tokens.**

## 3. Restoring Into Another Google Account

1. Deploy Afterword on the new Google account following [DEPLOYMENT.md](DEPLOYMENT.md).
2. Open the new deployment's **Settings & Health** page.
3. Under **Backup & Long-Term Recovery**, select your `afterword-backup-*.json` file. Review the preview count (intact vs missing/invalid payloads).
4. Keep *"Hold all restored pending letters in review mode before allowing delivery"* checked (enabled by default so stale backups cannot resurrect letters later cancelled or delivered on the old deployment).
5. Optionally check *"Also restore timezone, language, and recipient email from backup"*. (Leave unchecked if you want deliveries to go to the new Google account's email!)
6. Click **Validate & Restore Backup**.
7. **If you have `UNTIL_DUE` ("Niêm phong đến ngày hẹn") letters:**
   - **You need all three artifacts** to move `UNTIL_DUE` letters to another Google account: (1) the normal backup (`afterword-backup-*.json`), (2) the separate **Key Recovery Bundle** (`afterword-key-bundle-*.json`), and (3) the **recovery passphrase** you set for that bundle. (`offline/decrypt.html` only decrypts `PASSPHRASE` letters.)
   - Normal backups intentionally omit seal keys, so restored pending `UNTIL_DUE` letters are safely held in `DELIVERY_UNCERTAIN` with `MISSING_SEAL_KEY` (kept out of the delivery queue) and listed in **Settings → Missing Seal Keys**.
   - During restore, each item is validated *before* writing to Drive (per-item salvage prevents one corrupted entry from leaving orphan Drive files or blocking intact letters). If the same letter ID already exists on the destination, intact duplicates are skipped, missing/corrupted Drive payloads are repaired from valid backup entries, and pending target rows whose backup shows `SENT` or `CANCELLED` are blocked (`RESTORE_STATUS_CONFLICT`) until reviewed.
   - Restored letters keep their originally **pinned `recipient_email`** (sending to that address after migration even if the new account's Settings use another address; legacy v1 `UNTIL_DUE` letters without pinned recipients prompt for explicit confirmation).
   - On the original deployment, open **Settings & Health → Key Recovery Bundle**, click **Export Key Recovery Bundle (.json)**, confirm the prompt, and choose a strong recovery passphrase.
   - On the new deployment, load that `afterword-key-bundle-*.json` file, enter the recovery passphrase, and click **Decrypt & Import Keys**. Each candidate key is authenticated via zero-decryption AES-GCM tag verification (`verifyUntilDueKey_`): valid matching keys (including keys for already-`SENT` letters so you can re-export full bundles and use Vault **Read Again** on the destination project without triggering any resend) are imported without exposing plaintext, wrong keys are rejected with exact letter IDs without overwriting existing valid keys, `CANCELLED` keys remain skipped, and any persisted `review_required` hold (from restoring a backup) remains active across reloads/sessions until you review and approve the letter in **Vault**.

### Anti-Resend & Salvage Safety Guarantees During Restore
- **`SENT`** letters remain `SENT` and are **never** re-queued for delivery.
- **`CANCELLED`** letters remain `CANCELLED` and are **never** re-queued.
- **`DELIVERY_UNCERTAIN`** letters remain `DELIVERY_UNCERTAIN` (and can also be explicitly cancelled directly from **Vault**).
- **`SENDING`** (in-flight at backup time) letters are automatically downgraded to `DELIVERY_UNCERTAIN` so they will not be accidentally duplicated.
- **Pending `SEALED` / `RETRY_PENDING` letters** (both overdue and future) default to **`DELIVERY_UNCERTAIN`** (`RESTORED_OVERDUE_REVIEW` or `RESTORED_REVIEW_REQUIRED`) upon restore so a stale backup cannot resurrect a letter that was later cancelled or already sent on the old project.
- When snapshots disagree, Vault keeps the delivery decision and its evidence together. A later export carries forward known cancellations and completed deliveries. If an older backup records a conflict but lacks the evidence behind it, the letter stays on hold. Import a backup that records the final outcome to resolve it.
- Restore reports missing or corrupt Drive files. It retains cancellation, delivery progress and outstanding review flags so an older copy can repair the file without resetting the letter's history.
- **Legacy v1 Recipient Check:** If a legacy `UNTIL_DUE` v1 letter lacks a pinned `recipient_email`, it is held with `LEGACY_RECIPIENT_CONFIRM_REQUIRED` rather than silently inheriting a new account's recipient address. In **Vault**, you can explicitly confirm the current Settings email (`CONFIRM_LEGACY_RECIPIENT`), which preserves any remaining `review_required` hold until separately approved.
- **Per-Part Timeout Reconciliation:** If a multi-part `UNTIL_DUE` letter times out during a `MailApp` call (`PART_SEND_TIMEOUT` / `IN_FLIGHT`), it pauses in `DELIVERY_UNCERTAIN` showing the exact ambiguous part (`X/N`) tagged with its unique `in_flight_attempt_id` token so stale browser tabs (`STALE_PART_STATE`) cannot accidentally act on the wrong part or attempt. You can confirm receipt (`CONFIRM_PART_RECEIVED` — resuming at Part `X+1`, or marking `SENT` only after the final part) or explicitly resend that part (`RESEND_UNCERTAIN_PART`).
- **Read Again** opens a restored sealed letter when its original due time has arrived, its matching key is present and all parts have confirmed delivery. If a backup contains the completed delivery record, **Confirm Already Sent** preserves the recorded send time and part counts. A manual confirmation without that record leaves Vault reading locked. Each delivered part contains readable text in the email body.

## 4. Migrating Away From Google Apps Script

Because `Storage_` (`DriveStorageProvider_`), `Database_` (`SheetsDatabaseProvider_`), and `Mailer_` (`MailAppProvider_`) are isolated behind clean boundaries, you can migrate to another backend (e.g., Cloudflare Workers + R2/D1 + Email Routing, or a home server with cron + SMTP) without touching the encryption format or your existing ciphertexts:

1. Export `afterword-backup-*.json`.
2. Store each `letters[i].encrypted_payload` in your new object store and each `letters[i].metadata` row in your new database.
3. Run a periodic job (e.g., every 15 minutes) that queries `status IN ('SEALED', 'RETRY_PENDING') AND scheduled_at_utc <= NOW()`, sends the encrypted JSON as an email attachment, and marks `SENT`.
4. Continue decrypting delivered attachments with `offline/decrypt.html` or any standard PBKDF2-HMAC-SHA256 + AES-256-GCM implementation.
