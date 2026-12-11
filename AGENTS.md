# AGENTS.md — Operations & Maintenance Guide for Afterword

> **"Some words are meant for another time."**

This document tells AI coding and operations agents how **Afterword** works, which security and reliability invariants must never be broken, and how to test, deploy, and operate it safely without losing letters or causing duplicate/early deliveries.

---

## 1. Architecture & Stack Constraints

Afterword is a self-hosted personal time capsule running within free Google account quotas:

- **Frontend (`src/*.html`, `offline/*.html`):** Vanilla HTML5, CSS3, ES5-compatible browser JavaScript, and the native **Web Crypto API**. Zero frameworks, zero external CDNs, zero network/analytics scripts.
  - Web UI & offline tools (`src/Styles.html`, `offline/encrypt.html`, `offline/decrypt.html`): Dark Mode Minimalism (`#0A0A0A` canvas, `#F5F5F5` ink, `0px` radii, no decorative cards, gradients, or pills).
  - Outgoing emails (`src/Mailer.gs`): Pure white `#FFFFFF` Minimalist layout for reliable Gmail rendering.
- **Backend (`src/*.gs`):** **Google Apps Script (V8 runtime)** deployed as an owner-only Web App (`executeAs: "USER_DEPLOYING"`, `access: "MYSELF"`).
  - **Namespace rule:** Internal modules end with an underscore (`Config_`, `Auth_`, `Validation_`, `ServerCrypto_`, `Storage_`, `Database_`, `Mailer_`, `Scheduler_`, `Backup_`, `Health_`) so Google Apps Script does not expose them directly to `google.script.run`. Only top-level functions in `src/Code.gs` (`doGet`, `include`, `runScheduledDelivery`, `initializeAfterword`, `api*`) are public entrypoints.
- **Storage & Mail:**
  - Google Drive private folder (`Afterword Private Vault`, `Access.PRIVATE`, `Permission.NONE`) stores encrypted letter JSON blobs (`afterword-letter-<id>.json`).
  - Google Sheets (`Afterword Metadata DB` — tabs `Letters` & `DeliveryLogs`) stores only operational metadata and audit logs.
  - `MailApp` sends scheduled emails using the `script.send_mail` scope (never full `mail.google.com`).

Do **not** introduce Node.js runtime servers, React/Next.js, Firebase, Supabase, Docker, paid APIs, or external JS/CSS dependencies.

---

## 2. Repository Map

| Path | Purpose |
| :--- | :--- |
| `src/appsscript.json` | GAS V8 manifest, `USER_DEPLOYING` + `MYSELF` access, least-privilege OAuth scopes |
| `src/Code.gs` | Web App entrypoints (`doGet`, `include`, `runScheduledDelivery`, `initializeAfterword`, `api*`) |
| `src/Config.gs` | Schema version, column definitions (`LETTERS_COLUMNS`), limits, retry backoff, `ScriptProperties` helpers |
| `src/Auth.gs` | Owner guards (`requireOwner_`, `requireTriggerOrOwner_`) and per-letter recipient enforcement (`assertAllowedLetterRecipient_`) |
| `src/Validation.gs` | Envelope/date/email validation, canonical `UNTIL_DUE` v2 AAD builder, formula-injection sanitization, error classification |
| `src/ServerCrypto.gs` | Pure V8 NIST AES-256-GCM decryptor (`decryptUntilDue_`) and zero-decryption GCM tag verifier (`verifyUntilDueKey_`) |
| `src/Storage.gs` | `DriveStorageProvider_` private Drive vault abstraction |
| `src/Database.gs` | `SheetsDatabaseProvider_` metadata DB abstraction (`Letters`, `DeliveryLogs`) |
| `src/Mailer.gs` | `MailAppProvider_`, email body UTF-8 sizing (`180,000` bytes), plain-text fallback, and surrogate-safe multi-part splitting |
| `src/Scheduler.gs` | Trigger lifecycle, `ScriptLock` guard, stale-lease recovery, per-part `IN_FLIGHT` tracking, bounded retries |
| `src/Backup.gs` | Complete-integrity export (`afterword-backup` v1) and safe per-entry salvage restore |
| `src/Health.gs` | Separate automatic trigger health vs manual runs, quota checks, DB/Drive health |
| `src/Index.html`, `src/Styles.html`, `src/Locales.html`, `src/Crypto.html`, `src/Components.html`, `src/App.html` | Online UI, EN/VI i18n, Web Crypto sealing (`PASSPHRASE` v1 & `UNTIL_DUE` v2), key bundle wrapping |
| `offline/encrypt.html`, `offline/decrypt.html` | 100% local offline encryption and decryption HTML tools (zero network requests) |
| `tests/` | Node.js test suite (`run-all.js`, `gas-mocks.js`, `backend.test.js`, `crypto.test.js`, `static-security.test.js`) |
| `docs/` | `ARCHITECTURE.md`, `DEPLOYMENT.md`, `SECURITY.md`, `BACKUP_AND_RECOVERY.md` |

---

## 3. Non-Negotiable Invariants

### Security & Privacy
1. **Zero plaintext persistence:** Never store plaintext letter fields (`title`, `content`, `mood`, `tags`, `notes`), passphrases, or `UNTIL_DUE` seal keys in `localStorage`, `sessionStorage`, `IndexedDB`, Google Sheets, Drive blobs, `DeliveryLogs`, or Vault DTOs (`apiListLetters`, `apiGetBootstrap`).
2. **Client-side retry stays in RAM only:** Retry state (`state.compose.pendingSeal` in `src/App.html`) must remain strictly in memory and be cleared on `resetComposeForm()`, `RECIPIENT_CHANGED`, or `SEAL_CONFLICT`.
3. **No `.innerHTML =` or `Math.random()`:** Use DOM helpers (`window.AfterwordUI.el` with `textContent`) and `crypto.getRandomValues()`. Enforced by `tests/static-security.test.js`.
4. **Canonical AAD parity (`UNTIL_DUE` v2):** `buildUntilDueV2Aad` in `src/Crypto.html` and `Validation_.buildUntilDueV2Aad_` in `src/Validation.gs` must stay identical:
   `["afterword-sealed-until-due:v2", letter_id, scheduled_at_utc, "UNTIL_DUE", recipient_email]` (UTF-8 JSON array). Preserve backwards compatibility with legacy `UNTIL_DUE` (`format_version: 1`) and `PASSPHRASE` (`format_version: 1`).
5. **Recipient pinning:** Newly sealed letters pin `recipient_email` via `confirmed_recipient_email` checked against current Settings (`RECIPIENT_CHANGED` if another tab modified Settings mid-confirmation). `Scheduler_` delivers strictly to the letter's pinned `recipient_email` (`Auth_.assertAllowedLetterRecipient_`) and holds unpinned legacy v1 `UNTIL_DUE` letters with `LEGACY_RECIPIENT_CONFIRM_REQUIRED` rather than silently inheriting current Settings.

### Reliability, Recovery & State Machine
6. **Idempotent sealing:** `apiSealLetter` uses `LockService.getScriptLock()` and checks `Database_.getLetterById_(letterId)` **before** current Settings/future-date checks. Identical retries (`sameMode`, `sameSched`, `confirmedRecipient`, byte-identical ciphertext, matching key) return `{ ok: true, idempotent: true, letter }` even if the due date passed or Settings changed meanwhile; Drive read failures during verification return retryable `SEAL_VERIFY_RETRYABLE` (UI keeps `pendingSeal` in RAM without creating a new ID); same `letter_id` with different content throws `SEAL_CONFLICT`. Failure of `LETTER_SEALED` logging after DB commit returns `{ ok: true, logWarning: true }`.
7. **Zero-decryption key import & `SENT` preservation:** `apiImportSealKeys` validates every key using `ServerCrypto_.verifyUntilDueKey_` (16-byte GCM tag check only; zero plaintext decryption). It rejects invalid 32-byte keys with exact `letter_id` (`KEY_MISMATCH`) without overwriting existing valid keys, accepts valid keys for already-`SENT` letters without re-sending or mutating `sent_at_utc`/part counts (so keys can be re-exported after migration), skips `CANCELLED`, and **never** clears persisted `review_required`.
8. **Independent hold flags:** `missing_seal_key`, `needs_recipient_confirmation`, and `review_required` / `review_reason` are tracked independently. Confirming a legacy recipient preserves any remaining `review_required` hold (such as `RESTORED_REVIEW_REQUIRED`) until separately approved.
9. **Backup safety defaults:** `exportBackup_()` fails if `Letters` or `DeliveryLogs` sheets are missing and validates every Drive envelope (`integrity.complete: false` if any file is `{}` or unreadable). `importBackup_()` salvages intact letters while skipping broken entries, and defaults `holdAllPendingForReview` to `true` so stale backups cannot resurrect letters cancelled on an older deployment.
10. **Gmail size limits, per-attempt part state & Vault "Read Again":** Keep `UNTIL_DUE` email bodies within `Config_.UNTIL_DUE_EMAIL_LIMIT_BYTES` (`180,000` UTF-8 bytes) — auto-falling back to `PLAIN_TEXT_ONLY` if HTML escaping exceeds budget and blocking new seals over limit. For oversized legacy letters, track per-part progress (`sent_parts_count`, `total_parts_count`, `in_flight_part`, `part_delivery_state`, `in_flight_attempt_id`):
    - Timeout / connection reset errors map to `PART_SEND_TIMEOUT` → `DELIVERY_UNCERTAIN` (`part_delivery_state: 'UNCERTAIN'`), never auto-resent.
    - `CONFIRM_PART_RECEIVED` & `RESEND_UNCERTAIN_PART` require matching `expected_part` + `expected_attempt_id` (`STALE_PART_STATE` on outdated tabs); `CONFIRM_PART_RECEIVED` marks `SENT` only after the final part.
    - `"Limit Exceeded: Email Body Size."` maps to permanent `EMAIL_BODY_TOO_LARGE` (`FAILED`), distinct from transient `QUOTA_EXHAUSTED`.
    - `apiReadSentLetter(letterId)` allows passwordless Vault reading of `UNTIL_DUE` letters from Drive **only** when due UTC arrived, status is `SENT`, and complete delivery evidence exists (`sent_parts_count >= total_parts_count >= 1`, `part_delivery_state === 'SENT'`, `in_flight_part === 0`, `!in_flight_attempt_id`, `!review_required`, valid `sent_at_utc`, not `MANUAL_MARKED_SENT`).
    - All mutating Vault actions enforce optimistic stale-tab checks (`expected_state_token`, `expected_status`, `expected_updated_at_utc` -> `STALE_LETTER_STATE`).
    - Language toggling (`EN`/`VI`) calls `apiUpdateLanguage` so unsaved Settings drafts never overwrite another tab's saved `recipient_email` or `timezone`.
    - `verifyPrivateFolderOwnershipAndAccess_` verifies Drive Vault ownership and private ACLs before reading/writing and never alters permissions on unverified folders.
    - `init_()` preserves an existing `SPREADSHEET_ID` and `ensureFolder_()` preserves `DRIVE_FOLDER_ID` on transient open failures (`DATABASE_RETRYABLE` / `STORAGE_RETRYABLE`).
11. **Trigger health isolation & log safety:** Inside `Scheduler_.processDueLetters_()`, log writes use `safeAppendLog_()` so `DeliveryLogs` failures never strand rows in `SENDING` or revoke `SENT`. Automatic trigger health (`SCHEDULER_LAST_TRIGGER_*`) is updated only when `source === 'TRIGGER'` (`runScheduledDelivery()`) and resets to `NEVER_RUN` on `installTrigger_()`.
12. **Backwards-compatible schema changes:** Only append new columns to the end of `Config_.LETTERS_COLUMNS` (`Database.gs` reads/writes tolerantly for older rows).

---

## 4. Testing & Verification Commands

Run the full automated suite (requires Node.js 20+):

```powershell
node tests/run-all.js
```

This runs four test suites (73 tests total as of schema v2):
- `tests/backend.test.js` — End-to-end API, scheduler, retry/backoff, timeout, backup/restore, key recovery, and regression flows via `tests/gas-mocks.js` (`node:vm`).
- `tests/crypto.test.js` — Web Crypto PBKDF2/AES-GCM round trips, NIST FIPS-197 & SP 800-38D vectors for `ServerCrypto.gs`, v1 & v2 `UNTIL_DUE` AAD verification, Key Recovery Bundles.
- `tests/ui.test.js` — Real browser UI controller (`Components.html`, `App.html`, `Crypto.html`, `Locales.html`) tests against simulated GAS backend + Vietnamese `UNTIL_DUE` end-to-end journey.
- `tests/static-security.test.js` — Manifest lockdown, zero `.innerHTML =`, zero `Math.random`, zero browser storage, zero external HTTP(S) URLs or `fetch`/`XHR`, responsive & `prefers-reduced-motion` CSS checks.

**Verification reporting rule:** Always distinguish locally verified mock tests (`node tests/run-all.js`) from live Google Apps Script & real Gmail checks (trigger execution while devices are off, actual `MailApp.sendEmail` delivery, and live Gmail HTML/plain-text rendering). Never claim live integration tests passed unless actually executed on a real deployment.

---

## 5. Deployment & Live Operations (`clasp` Runbook)

### Safe Code Updates (Existing Deployment)
Never commit `src/.clasp.json`, `.clasprc.json`, exported backups (`afterword-backup-*.json`), or key bundles to version control.

To push local `src/` edits and update the existing Web App deployment in-place (preserving the `/exec` URL and installed triggers):

```powershell
Set-Location '.\src'
clasp push --force
clasp deployments
clasp deploy -i <EXISTING_DEPLOYMENT_ID> -d "Afterword - <short change summary>"
```

*(Note: Never deploy to an owner's live account, create test letters, or trigger real emails without the owner's explicit authorization.)*

### Routine Owner Operations & Monitoring
1. **Backups & Key Recovery:** After sealing `UNTIL_DUE` letters, export **both** an encrypted backup (`afterword-backup-*.json`) and a passphrase-protected **Key Recovery Bundle** (`afterword-key-bundle-*.json`), stored in two separate offline locations alongside `offline/decrypt.html`.
2. **Health Diagnostics (`Settings & Health`):**
   - Confirm `Scheduler Trigger` reports `Healthy` (not `Not Installed`, `Installed (Never Run)`, `Stale`, or `Error`). Remember clicking *Run Scheduler Now* tests immediate processing but **does not** mark the background trigger `Healthy`.
   - Check `Overdue Letters`, `Failed Letters`, `Missing Seal Keys`, and remaining daily email quota (`MailApp.getRemainingDailyQuota()`).
3. **Vault Recovery Actions (`DELIVERY_UNCERTAIN`):**
   - Check Gmail inbox **first** before acting on `PART_SEND_TIMEOUT`, `POST_SEND_DB_UPDATE_FAILED`, `STALE_SENDING_LEASE`, or `RESTORED_OVERDUE_REVIEW`.
   - Follow explicit resolution actions in priority order shown by Vault: confirm missing legacy v1 recipient (`CONFIRM_LEGACY_RECIPIENT`) → resolve uncertain multi-part (`CONFIRM_PART_RECEIVED` / `RESEND_UNCERTAIN_PART`) or metadata mismatch (`SYNC_ENVELOPE_METADATA`) → approve review (`RETRY_SEND` / `MARK_SENT`).
4. **Google Account Longevity:** Apps Script triggers run under the deploying Google account, and Google's inactive account policy allows deletion of personal accounts unused for 2+ years. Keep the deploying Google account active or migrate backups + Key Recovery Bundles before retiring the account.
