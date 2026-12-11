# Afterword

> *"Some words are meant for another time."*
> *"A little piece of today, waiting for tomorrow."*

**Afterword** is a private, self-hosted digital time capsule for writing encrypted letters to your future self. It runs entirely within a personal Google account using **Google Apps Script**, **Google Sheets**, **Google Drive**, **MailApp**, and **Web Crypto API**—with zero paid subscriptions, zero external servers, zero tracking, and offline decryption tools that work without an internet connection.

---

## Features

- **Distraction-Free Letter Composer:** Vintage paper editor with title, message, optional mood & tags, live character count, English/Vietnamese localization, and zero persistent plaintext drafts.
- **Client-Side AES-256-GCM Encryption:** Letters are encrypted in your browser using `PBKDF2-HMAC-SHA256` (600,000 iterations), random 16-byte salt, and random 96-bit IV before leaving your device.
- **Flexible Delivery Scheduling:** Choose presets (`1m`, `3m`, `6m`, `1y`, `3y`, `5y`, `10y`, `20y`) or a custom date/time in your configured timezone (default `Asia/Ho_Chi_Minh`, stored in UTC).
- **Autonomous Cloud Delivery:** A 15-minute Google Apps Script time-driven trigger delivers scheduled letters even when all of your devices are powered off (with pinned per-letter recipient addresses, deterministic UTF-16 multi-part plans for long `UNTIL_DUE` letters, and post-call `DELIVERY_UNCERTAIN` safeguards).
- **Resilient Delivery Safeguards:** Script lock concurrency protection, idempotent sealing & cancellation cleanup, stale-tab optimistic locking (`STALE_LETTER_STATE`), bounded exponential backoff retries, quota exhaustion deferral, overdue recovery, and separated scheduler vs. delivery health diagnostics.
- **Time Capsule Vault & Diagnostics:** Non-sensitive metadata dashboard with Cards & Timeline views, status/year filtering, cancel/retry/part-reconciliation controls, passwordless owner-only **Read Again** for verified completed `UNTIL_DUE` letters, DST nonexistent/ambiguous time checks, and system health diagnostics.
- **Standalone Offline Utilities:**
  - `offline/decrypt.html` — Offline Letter Reader for `PASSPHRASE`-encrypted letters (works with zero internet access or external libraries).
  - `offline/encrypt.html` — Offline Letter Sealer for maximum privacy when composing.
- **Portable Backups:** Export and restore encrypted payloads, metadata, and deduplicated `DeliveryLogs` with built-in anti-resend safeguards, per-letter salvage recovery, and zero-decryption GCM tag verification. Migrating `UNTIL_DUE` letters to another Google account requires all three: the normal backup `.json`, the **Key Recovery Bundle** `.json`, and the recovery passphrase; pinned recipient addresses are preserved per letter across account migrations.

---

## Project Structure

```text
Afterwords/
├── src/
│   ├── Code.gs            # Web App doGet(), trigger entrypoint & public API facade
│   ├── Config.gs          # Constants, schema definitions & Script Properties
│   ├── Auth.gs            # Owner-only auth & strict recipient lockdown
│   ├── Validation.gs      # Envelope checks, date/timezone checks & formula sanitization
│   ├── Storage.gs         # Replaceable private Google Drive encrypted blob store
│   ├── Database.gs        # Replaceable Google Sheets metadata & audit log store
│   ├── Mailer.gs          # Replaceable MailApp email delivery & HTML template
│   ├── Scheduler.gs       # 15-min trigger, lock, backoff & duplicate-send safeguards
│   ├── ServerCrypto.gs    # Pure V8 AES-256-GCM decryptor & tag verifier (UNTIL_DUE)
│   ├── Backup.gs          # Export & safe anti-resend restore
│   ├── Health.gs          # System diagnostics & quota checks
│   ├── Index.html         # Web App HTML shell
│   ├── Styles.html        # Dark academia + paper CSS design system
│   ├── Locales.html       # English & Vietnamese translations
│   ├── Crypto.html        # Web Crypto API AES-256-GCM / PBKDF2 implementation
│   ├── Components.html    # Safe DOM helpers, timezone math & countdowns
│   ├── App.html           # Client state & views (Home, Compose, Vault, Settings)
│   └── appsscript.json    # GAS manifest (MYSELF, USER_DEPLOYING, V8, OAuth scopes)
├── offline/
│   ├── encrypt.html       # Standalone offline letter sealer
│   └── decrypt.html       # Standalone offline letter reader
├── tests/
│   ├── gas-mocks.js       # In-memory Google Apps Script test harness
│   ├── crypto.test.js     # Web Crypto & cross-tool compatibility tests
│   ├── backend.test.js    # Scheduler, security, backup & timezone tests
│   ├── ui.test.js         # Real UI harness & Vietnamese UNTIL_DUE E2E tests
│   ├── static-security.test.js # Static audit (no CDNs, no storage, no Math.random)
│   └── run-all.js         # Test runner (120 tests)
├── docs/
│   ├── ARCHITECTURE.md
│   ├── DEPLOYMENT.md
│   ├── SECURITY.md
│   └── BACKUP_AND_RECOVERY.md
├── LICENSE
└── .gitignore
```

---

## Quick Start

1. Follow the step-by-step browser deployment guide in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) (no CLI or Node.js required).
2. Run the local automated test suite (requires Node.js 18+; verified on Node 22):

```bash
node tests/run-all.js
```

3. Read [docs/SECURITY.md](docs/SECURITY.md) and [docs/BACKUP_AND_RECOVERY.md](docs/BACKUP_AND_RECOVERY.md) to understand the privacy boundaries, personal-scale design (dozens to hundreds of letters), and long-term recovery guarantees.
4. Interested in contributing? See [CONTRIBUTING.md](CONTRIBUTING.md) and the root [SECURITY.md](SECURITY.md) policy.
