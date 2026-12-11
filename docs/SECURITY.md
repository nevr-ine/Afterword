# Afterword — Security Model & Privacy Architecture

## 1. Cryptographic Specification

All letter encryption and decryption occurs exclusively in the user's browser via the standard **Web Crypto API** (`crypto.subtle` and `crypto.getRandomValues()`).

- **Cipher:** `AES-256-GCM` (authenticated encryption with 128-bit authentication tag)
- **Key Derivation:** `PBKDF2-HMAC-SHA256`
- **Default KDF Iterations:** `600,000` (validated range on decrypt: `100,000` to `5,000,000`)
- **Salt:** 16 cryptographically random bytes per encryption (`crypto.getRandomValues`)
- **IV / Nonce:** 12 cryptographically random bytes (96-bit) per encryption (`crypto.getRandomValues`)
- **Additional Authenticated Data (AAD):**
  - `PASSPHRASE` (`format_version: 1`): `"afterword-encrypted-letter:v1"` (UTF-8)
  - `UNTIL_DUE` (`format_version: 2`, current): canonical JSON tuple `["afterword-sealed-until-due:v2", letter_id, scheduled_at_utc, "UNTIL_DUE", recipient_email]` (UTF-8), binding the ciphertext to its exact ID, normalized UTC schedule, mode, and pinned recipient. Legacy `format_version: 1` envelopes (`"afterword-sealed-until-due:v1"`) remain readable.
- **Plaintext Encoding:** UTF-8 JSON supporting full Unicode and Vietnamese diacritics

### Portable Encrypted Envelope (`afterword-encrypted-letter` v1)

```json
{
  "format": "afterword-encrypted-letter",
  "format_version": 1,
  "letter_id": "ltr_0123456789abcdef",
  "created_at_utc": "2026-12-09T15:00:00.000Z",
  "scheduled_at_utc": "2036-12-09T15:00:00.000Z",
  "crypto": {
    "cipher": "AES-256-GCM",
    "kdf": "PBKDF2-HMAC-SHA256",
    "iterations": 600000,
    "salt_b64": "...",
    "iv_b64": "...",
    "tag_length_bits": 128,
    "aad": "afterword-encrypted-letter:v1"
  },
  "ciphertext_b64": "..."
}
```

## 2. Privacy Boundary

| Data Category | Encrypted? | Where Stored |
| :--- | :--- | :--- |
| Letter title, body, mood, tags, notes | **Yes (AES-256-GCM)** | Inside `ciphertext_b64` in private Drive `.json` file |
| Encryption passphrase (`PASSPHRASE` mode) | **Never stored or sent** | Exists briefly in browser RAM only during encrypt/decrypt |
| Per-letter 256-bit seal key (`UNTIL_DUE` mode) | **Stored separately from ciphertext** | Apps Script `ScriptProperties` (`AFTERWORD_SEAL_KEY_<id>`); never in Sheets, Drive, Logs, or Vault APIs |
| Letter ID (`ltr_...`), `seal_mode` | No (operational) | Google Sheets `Letters` & `DeliveryLogs`, Drive filename |
| Creation & scheduled UTC timestamps | No (operational) | Google Sheets `Letters`, envelope header, email body |
| Delivery status, attempts, sanitized error code | No (operational) | Google Sheets `Letters` & `DeliveryLogs` |
| Recipient email address | Operational metadata (also AAD-authenticated in `UNTIL_DUE` v2) | Pinned per-letter in `Letters.recipient_email` (& v2 envelope); global default in `ScriptProperties` |
| Review & multi-part state (`review_required`, `review_reason`, `sent_parts_count`, `total_parts_count`, `in_flight_part`, `part_delivery_state`, `in_flight_attempt_id`, `delivery_plan_json` UTF-16 ranges only) | Operational metadata | Google Sheets `Letters` |

## 3. Application Security Controls

- **Owner-Only Web App:** `appsscript.json` configures `"executeAs": "USER_DEPLOYING"` and `"access": "MYSELF"`. `Auth_.requireOwner_()` additionally verifies `Session.getActiveUser()` and `Session.getEffectiveUser()` match the owner.
- **No Plaintext Draft Persistence:** The Web App never writes drafts or passphrases to `localStorage`, `sessionStorage`, `IndexedDB`, Google Sheets, or Google Drive.
- **Server-Side Envelope Enforcement:** `Validation_.validateEncryptedEnvelope_()` rejects any request containing plaintext keys (`title`, `content`, `passphrase`, etc.), enforces a 2 MB payload ceiling, and checks algorithm parameters.
- **Strict Recipient Lockdown:** `Auth_.assertAllowedRecipient_()` prevents test/alert emails from reaching arbitrary addresses, while `Auth_.assertAllowedLetterRecipient_()` delivers each sealed letter strictly to its pinned `recipient_email` (verifying v2 envelope binding and holding unpinned legacy v1 `UNTIL_DUE` letters for explicit owner confirmation). Changing `RECIPIENT_EMAIL` in Settings applies only to newly sealed letters, and sealing rejects stale confirmation tabs (`RECIPIENT_CHANGED`).
- **Zero-Decryption Key Verification:** `ServerCrypto_.verifyUntilDueKey_()` validates incoming 32-byte `UNTIL_DUE` keys during Key Recovery Bundle import by verifying only the 16-byte AES-GCM authentication tag against ciphertext—never decrypting plaintext early and rejecting mismatched keys by exact Letter ID without overwriting existing valid keys.
- **Pure-JS Server AES-256-GCM (`ServerCrypto.gs`):** Google Apps Script V8 does not expose `crypto.subtle` or a native AES-GCM API, so `ServerCrypto.gs` implements NIST FIPS-197 + SP 800-38D AES-256-GCM in pure JavaScript exclusively for `UNTIL_DUE` due-time decryption and tag verification. Its AES S-box lookup table is **not constant-time**; under Afterword's single-tenant, owner-only GAS execution model (`access: MYSELF`, no untrusted multi-user co-tenancy), cache-timing side channels are out of scope, and cryptographic interoperability with browser Web Crypto API is verified in `tests/crypto.test.js`.
- **Vault "Read Again" (`apiReadSentLetter`):** Allows the authenticated owner to decrypt an `UNTIL_DUE` letter from private Drive storage inside Vault only when all strict gates hold simultaneously: original envelope & sheet schedule arrived (`effectiveDueMs <= now`), pinned metadata matches the authenticated envelope, status is `SENT`, complete per-part delivery evidence exists (`sent_parts_count >= total_parts_count >= 1`, `part_delivery_state === 'SENT'`, `in_flight_part === 0`, no `in_flight_attempt_id`, `!review_required`, valid `sent_at_utc`, and not manually marked `SENT` with `0/0` progress). Vault lists (`apiListLetters`) continue returning metadata only; keys and plaintext are never written to logs, browser storage, or Gmail read APIs.
- **Timezone & DST Wall-Time Validation:** `resolveTimezoneWallTime` validates custom delivery dates against the user's configured IANA timezone, rejecting nonexistent DST spring-forward wall times (`DST_NONEXISTENT_TIME`) and requiring explicit UTC-offset selection for ambiguous fall-back wall times (`DST_AMBIGUOUS_TIME`).
- **Multi-Tab & Settings Isolation:** Language switching (`EN`/`VI`) updates only `LANGUAGE` via `apiUpdateLanguage`, keeping unsaved form drafts separated from saved settings (`settingsDraft` vs `settings`). Vault reconciliation actions (`CONFIRM_PART_SENT`, `RESEND_PART`, `RETRY_SEND`, `CANCEL`) enforce `expected_state_token`, `expected_status`, and `expected_updated_at_utc` under `ScriptLock`, rejecting stale tabs with `STALE_LETTER_STATE`.
- **XSS & Formula Injection Protection:** UI renders all content with `textContent` (no dynamic `innerHTML`). All spreadsheet cell writes neutralize leading `=`, `+`, `-`, `@`, `\t`, `\r` characters.
- **Clickjacking Protection:** `doGet()` sets `HtmlService.XFrameOptionsMode.DEFAULT`.
- **Least-Privilege Notes on OAuth Scopes:**
  - `script.send_mail` is used instead of full `mail.google.com` so the script can send letters via `MailApp` without permission to read your Gmail inbox.
  - `drive` is declared because Apps Script's built-in `DriveApp` service (`getFolderById`, `getFileById`, `createFolder`) requires the `drive` scope rather than `drive.file`. All created folders and files are explicitly locked to `Access.PRIVATE` and `Permission.NONE`, and `Storage_.verifyPrivateFolderOwnershipAndAccess_` refuses any existing or same-named folder with mismatched ownership or extra viewers/editors without modifying its permissions.

## 4. Honest Limitations & Threat Model

1. **Trust in Remotely Served Code:** When composing directly inside the deployed Google Apps Script Web App, your browser executes HTML/JS served from Google's servers. If you want to avoid trusting remotely served JS with plaintext, write and encrypt locally using `offline/encrypt.html`, then upload only the `.json` ciphertext via the *"Schedule Offline-Encrypted File"* tab.
2. **Not a Cryptographic Time Lock:**
   - In `PASSPHRASE` mode, if you possess both the encrypted `.json` file and the passphrase, you can decrypt it early using `offline/decrypt.html`.
   - In **`UNTIL_DUE` ("Niêm phong đến ngày hẹn") mode**, the browser generates a random 256-bit key stored separately in Apps Script `ScriptProperties`, Drive holds only the AES-256-GCM ciphertext, Vault blocks early payload export, and `ServerCrypto_` enforces `scheduled_at_utc <= now` before decrypting into the email body. This prevents **accidental early reading during normal use** without requiring a per-letter password. However, because you are the Google account owner with full Apps Script administrative privileges, you can still inspect/modify `ScriptProperties` or Apps Script code directly if you deliberately choose to intervene.
3. **Passphrase Loss (`PASSPHRASE` & Key Bundle):** There is no recovery mechanism for forgotten passphrases. For `UNTIL_DUE` letters, keep a separate password-protected **Key Recovery Bundle** alongside your normal backups if migrating to another Google account.
4. **Compromised Device / Browser:** Client-side encryption cannot protect against keyloggers, malicious browser extensions, or malware running on your local OS.
5. **Delivery Semantics:** `SENT` means `MailApp.sendEmail()` accepted the message without throwing an error—it cannot guarantee downstream inbox placement (e.g., spam filtering or bounced mail). Verify actual inbox receipt separately.
6. **Platform Diagnostics Scope:** Health checks running inside Google Apps Script cannot detect a global Google outage or account suspension. Additionally, triggers run under the creating Google account, and Google may delete personal accounts inactive for 2+ years—keep the deploying account active or keep independent offline backups.
