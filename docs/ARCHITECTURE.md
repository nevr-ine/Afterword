# Afterword — System Architecture

> *"Some words are meant for another time."*

## 1. High-Level Architecture

Afterword separates **client-side cryptography** (in the browser) from **stateless scheduling and encrypted storage** (on Google Apps Script, Google Drive, and Google Sheets). In `PASSPHRASE` mode, neither Google Sheets nor the Apps Script backend ever receives your passphrase or plaintext letter. In `UNTIL_DUE` mode, per-letter 256-bit keys are stored separately in `ScriptProperties` so the scheduled trigger can decrypt in memory only after the due timestamp arrives and deliver the letter directly in the email body (with owner-only **Read Again** in Vault once all parts are confirmed sent).

```text
+-------------------------------------------------------------------------+
| User Browser (Online Web App or Offline Sealer)                         |
|  Write Letter -> Select Mode & Date -> Web Crypto API (AES-256-GCM)     |
+------------------------------------+------------------------------------+
                                     | google.script.run (encrypted JSON;
                                     | + 256-bit seal key if UNTIL_DUE)
                                     v
+-------------------------------------------------------------------------+
| Google Apps Script Backend (Execute as Owner / Access: MYSELF)          |
|  Code.gs -> Auth_ -> Validation_ -> Storage_ (Drive) & Database_ (Sheet)|
|  (If UNTIL_DUE, seal key is isolated in ScriptProperties)               |
+--------------------+---------------------------------+------------------+
                     |                                 |
                     v                                 v
      +-----------------------------+   +--------------------------------+
      | Google Drive (Private)      |   | Google Sheets (Metadata DB)    |
      | afterword-letter-<id>.json  |   | Letters & DeliveryLogs sheets  |
      +-----------------------------+   +--------------------------------+
                     ^                                 ^
                     |                                 |
+--------------------+---------------------------------+------------------+
| Time-Driven Cloud Trigger (Every 15 minutes — runs even if PC is off)   |
|  runScheduledDelivery() -> LockService -> Mailer_ (MailApp.sendEmail)   |
+--------------------+---------------------------------+------------------+
                     |                                 |
    PASSPHRASE       |                                 | UNTIL_DUE (due UTC arrived)
    (JSON attached)  v                                 v (ServerCrypto_ in-memory decrypt)
        Future Owner Email Inbox          Future Owner Email Inbox (Readable body)
                     |                                 |
                     v                                 v
  Local Browser: offline/decrypt.html     Gmail body OR Vault "Read Again" (owner)
```

## 2. Module Responsibilities

### Backend (`src/*.gs`)
Internal namespaces end with `_` so Google Apps Script does not expose them directly as client-callable `google.script.run` methods:

- `Config.gs` (`Config_`): Schema constants, retry backoff windows, payload limits, and Script Properties accessors.
- `Auth.gs` (`Auth_`): Enforces owner-only access (`Session.getEffectiveUser()` and `Session.getActiveUser()`) and locks `MailApp` deliveries strictly to the configured owner recipient (for alerts/test emails) or each letter's pinned `recipient_email` (`assertAllowedLetterRecipient_`).
- `Validation.gs` (`Validation_`): Server-side email, IANA timezone, ISO-8601 UTC future-date checks, canonical `UNTIL_DUE` v2 AAD builder, strict `afterword-encrypted-letter` v1/v2 envelope validation, forbidden plaintext key rejection, formula-injection neutralization, and sanitized error codes (distinguishing permanent `EMAIL_BODY_TOO_LARGE` and ambiguous `PART_SEND_TIMEOUT` from daily `QUOTA_EXHAUSTED`).
- `ServerCrypto.gs` (`ServerCrypto_`): Pure Apps Script V8 AES-256-GCM decryptor and zero-decryption tag verifier (`verifyUntilDueKey_`) used during Key Recovery Bundle verification and in-memory `UNTIL_DUE` decryption only after verifying schedule, recipient, and server UTC time.
- `Storage.gs` (`DriveStorageProvider_`, `Storage_`): Replaceable object storage provider storing encrypted `.json` blobs inside a private Google Drive folder, enforcing owner and private ACL checks (`verifyPrivateFolderOwnershipAndAccess_` — verifying `Owner === effectiveUser`, `Access.PRIVATE`, zero viewers, owner-only editors, never mutating permissions on unverified folders) and preserving existing folder IDs on transient failures (`STORAGE_RETRYABLE`).
- `Database.gs` (`SheetsDatabaseProvider_`, `Database_`): Replaceable metadata DB provider managing the `Letters` and `DeliveryLogs` sheets with plain-text cell formatting (`@`), formula neutralization, and existing `SPREADSHEET_ID` preservation on transient `openById` errors (`DATABASE_RETRYABLE:OPEN_FAILED`).
- `Mailer.gs` (`MailAppProvider_`, `Mailer_`): Replaceable mail provider using `MailApp.sendEmail` (send-only scope), UTF-8 email body sizing (`180,000` byte budget under Gmail's 200 KB limit) with plain-text fallback for HTML-heavy letters and deterministic UTF-16 offset `delivery_plan_json` chunking (`buildMultipartPart1HeaderUtc_`) for oversized `UNTIL_DUE` letters so timezone/language changes or restores mid-delivery never shift splits.
- `Scheduler.gs` (`Scheduler_`): Locked 15-minute trigger management (creates replacement trigger before cleaning prior triggers), `LockService.getScriptLock()` concurrency guard, prep-vs-in-flight separation (read/decrypt/plan failures do not fabricate `1/1`), pre-send vs post-call error classification (`isDefinitePreSendRejection_` routes `"Service unavailable: Mail"` and timeouts to `DELIVERY_UNCERTAIN`), bounded exponential backoff (`15m`, `30m`, `60m`, `180m`, max 5 attempts), quota deferral (`60m`), bounded single-alert notifications for `DELIVERY_UNCERTAIN`, and ambiguous-delivery reconciliation (`UNCERTAIN_LETTER_IDS`).
- `Backup.gs` (`Backup_`): Full encrypted export (`afterword-backup` v1) with GCM tag verification (`VERIFIED`/`STRUCTURAL_ONLY`/`CORRUPTED`), missing-key reporting across `SEALED`/`SENT`, pre-write validation & per-letter salvage recovery, same-ID collision repair vs `RESTORE_STATUS_CONFLICT`, deduplicated `DeliveryLogs` restoration, and safe anti-resend holds.
- `Health.gs` (`Health_`): Separates `scheduler` health from `delivery` attention diagnostics (trigger status, last run/success timestamps, letter state counts, overdue/uncertain/missing-key counts, Drive/Sheets health, and `MailApp.getRemainingDailyQuota()`).
- `Code.gs`: `doGet()`, allowlisted `include()`, locked `initializeAfterword()`, `runScheduledDelivery()`, and the public `api*` facade (including idempotent `apiSealLetter`, optimistic stale-tab guarded `apiResolveUncertainLetter`/`apiRetryLetter`/`apiCancelLetter` via `STALE_LETTER_STATE`, idempotent cancel cleanup, patch-safe `apiUpdateSettings`/`apiUpdateLanguage`, and verified-evidence-gated `apiReadSentLetter`).

### Frontend (`src/*.html`) & Offline Utilities (`offline/*.html`)
- `Index.html`, `Styles.html`, `Locales.html`, `Crypto.html`, `Components.html`, `App.html`: Zero-dependency HTML5/CSS3/ES5-compatible UI with English and Vietnamese localization, dark-academia + vintage paper aesthetics, and strictly in-memory draft handling.
- `offline/encrypt.html` & `offline/decrypt.html`: Self-contained single-file HTML utilities with zero network calls and zero external libraries.

## 3. Delivery State Machine

- `SEALED` → `SENDING` → `SENT` (happy path)
- `SEALED` / `RETRY_PENDING` → `RETRY_PENDING` (transient failure or `QUOTA_EXHAUSTED`)
- `SENDING` → `FAILED` (terminal error or max 5 attempts reached)
- `SENDING` → `DELIVERY_UNCERTAIN` (email accepted by `MailApp` but post-send Sheets write failed, or `SENDING` lease went stale > 10 minutes)
- `SEALED` / `RETRY_PENDING` / `FAILED` → `CANCELLED` (user-cancelled)
- `DELIVERY_UNCERTAIN` → `SENT` (`MARK_SENT`) or `RETRY_PENDING` (`RETRY_SEND`) via explicit owner confirmation

## 4. Database Schema

### `Letters` Sheet (Schema Version 2)
`id`, `schema_version`, `created_at_utc`, `scheduled_at_utc`, `encrypted_file_id`, `status`, `attempt_count`, `next_retry_at_utc`, `last_attempt_at_utc`, `sent_at_utc`, `last_error_code`, `cancelled_at_utc`, `updated_at_utc`, `seal_mode` (`PASSPHRASE` or `UNTIL_DUE`), `recipient_email`, `review_required`, `review_reason`, `sent_parts_count`, `total_parts_count`, `in_flight_part`, `part_delivery_state`, `in_flight_attempt_id`, `delivery_plan_json`, `restore_conflict_json` (legacy 13/14/22/23-column rows remain compatible)

### `DeliveryLogs` Sheet
`event_id`, `letter_id`, `event_type`, `timestamp_utc`, `attempt_number`, `sanitized_error_code`

## 5. Verified Google Apps Script Quotas (Reference)

Under normal personal usage (a few to dozens of letters per year), Afterword operates comfortably within free Google consumer (`@gmail.com`) quotas:

| Quota | Consumer (`@gmail.com`) | Google Workspace |
| :--- | :--- | :--- |
| Email recipients (`MailApp`) | 100 / day | 1,500 / day (2,000 internal) |
| Attachment size per email | 25 MB / message | 25 MB / message |
| Script runtime per execution | 6 minutes | 6 minutes |
| Total trigger runtime per day | 90 minutes / day | 6 hours / day |
| Time-driven triggers per script | 20 | 20 |
| Script Properties limits | 9 KB / value, 500 KB / store | 9 KB / value, 500 KB / store |

*Note: Quotas are defined by Google and subject to change. No free cloud service is guaranteed to remain available indefinitely—keep local encrypted backups.*

*Personal-Scale Design:* Afterword is designed for personal use (dozens to hundreds of letters over many years), not high-volume mailing. `UNTIL_DUE` seal keys (`AFTERWORD_SEAL_KEY_*`) and restore conflict payloads (`AFTERWORD_CONFLICT_*`) share Apps Script's 500 KB `ScriptProperties` store limit, and `DeliveryLogs` is append-only.
