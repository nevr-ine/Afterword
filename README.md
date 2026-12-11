<div align="right">

**English** | [Tiếng Việt](README.vi.md)

</div>

# Afterword

> *"Some words are meant for another time."*
> *"A little piece of today, waiting for tomorrow."*

**Afterword** is a private, zero-cost, self-hosted digital time capsule for writing encrypted letters to your future self—running entirely on your personal Google account (**Google Apps Script**, **Google Sheets**, **Google Drive**, **MailApp**, and **Web Crypto API**) with zero external servers, zero tracking, and offline decryption tools.

---

## Two Sealing Modes

Choose the privacy model that fits each letter:

| Feature | Passphrase Mode (`PASSPHRASE`) | Sealed Until Due (`UNTIL_DUE`) |
| :--- | :--- | :--- |
| **Encryption** | Browser Web Crypto `AES-256-GCM` + `PBKDF2-HMAC-SHA256` (600,000 iterations) | Browser `AES-256-GCM` with per-letter 256-bit key + v2 AAD binding |
| **Key / Passphrase Storage** | Never stored or sent anywhere (only in your memory) | Key stored separately in Apps Script `ScriptProperties` |
| **At Delivery Time** | Sends encrypted `.json` attachment to your email | Decrypts in memory after due UTC and sends readable text in Gmail body |
| **Reading the Letter** | Offline via `offline/decrypt.html` (zero network) | Directly in Gmail body, or owner-only **Read Again** in Vault after completion |
| **Backup & Migration** | Normal backup `.json` + your passphrase | Normal backup `.json` + **Key Recovery Bundle** `.json` + recovery passphrase |

---

## Highlights

- **Zero Infrastructure & Zero Cost:** Runs inside a standard `@gmail.com` or Google Workspace account with no VPS, Docker, or paid email service—continuing to work even when all of your devices are powered off.
- **Distraction-Free Composer:** Minimalist dark-mode paper editor with title, body, optional mood & tags, live character/byte counter, English/Vietnamese UI, and zero persistent plaintext drafts (`localStorage`, `sessionStorage`, and `IndexedDB` are never used).
- **Flexible Scheduling & DST Safety:** Presets (`1m`, `3m`, `6m`, `1y`, `3y`, `5y`, `10y`, `20y`) or custom wall-time in your IANA timezone (default `Asia/Ho_Chi_Minh`, stored in UTC), with explicit nonexistent/ambiguous DST time handling.
- **Resilient 15-Minute Cloud Delivery:** `LockService` concurrency guard, pinned per-letter recipient addresses, deterministic UTF-16 multi-part splitting for long `UNTIL_DUE` letters, `DELIVERY_UNCERTAIN` safeguards, stale-tab optimistic locking (`STALE_LETTER_STATE`), bounded exponential backoff, and quota deferral.
- **Safe Backup & Cross-Account Restore:** Exports encrypted payloads, metadata, and deduplicated `DeliveryLogs`, with zero-decryption GCM tag verification, per-letter salvage recovery, and anti-resend conflict reconciliation.
- **Standalone Offline Tools:** `offline/encrypt.html` and `offline/decrypt.html` work completely offline with zero external libraries or CDNs.

---

## Project Structure

```text
Afterwords/
├── src/
│   ├── Code.gs            # Web App doGet(), trigger entrypoint & public API facade
│   ├── Config.gs          # Constants, schema definitions & Script Properties
│   ├── Auth.gs            # Owner-only auth & strict per-letter recipient lockdown
│   ├── Validation.gs      # Envelope checks, AAD builder, DST checks & formula sanitization
│   ├── ServerCrypto.gs    # Pure V8 AES-256-GCM decryptor & tag verifier (UNTIL_DUE)
│   ├── Storage.gs         # Replaceable private Google Drive encrypted blob store
│   ├── Database.gs        # Replaceable Google Sheets metadata & audit log store
│   ├── Mailer.gs          # Replaceable MailApp email delivery & HTML template
│   ├── Scheduler.gs       # 15-min trigger, lock, backoff & duplicate-send safeguards
│   ├── Backup.gs          # Export, Key Recovery Bundle & safe anti-resend restore
│   ├── Health.gs          # Separated scheduler vs. delivery health diagnostics
│   ├── Index.html         # Web App HTML shell
│   ├── Styles.html        # Dark minimalist paper CSS design system
│   ├── Locales.html       # English & Vietnamese translations
│   ├── Crypto.html        # Web Crypto API AES-256-GCM / PBKDF2 implementation
│   ├── Components.html    # Safe DOM helpers, timezone math & countdowns
│   ├── App.html           # Client state & views (Sanctuary, Write, Vault, Settings)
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
├── README.md
├── README.vi.md
├── CONTRIBUTING.md
├── SECURITY.md
├── AGENTS.md
├── LICENSE
└── .gitignore
```

---

## Quick Start

1. **Deploy in 12 browser steps** (no CLI or Node.js required) by following [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).
2. **Run the local test suite** (requires Node.js 18+; verified on Node 18, 20, and 22):

```bash
node tests/run-all.js
```

3. **Review privacy & recovery:** Read [docs/SECURITY.md](docs/SECURITY.md) and [docs/BACKUP_AND_RECOVERY.md](docs/BACKUP_AND_RECOVERY.md). Afterword is designed for personal scale (dozens to hundreds of letters over many years).

---

## Documentation & Community

- [Architecture Overview](docs/ARCHITECTURE.md)
- [Deployment Guide](docs/DEPLOYMENT.md)
- [Security Model & Threat Model](docs/SECURITY.md)
- [Backup & Recovery Guide](docs/BACKUP_AND_RECOVERY.md)
- [Contributing Guidelines](CONTRIBUTING.md) · [Security Policy](SECURITY.md) · [MIT License](LICENSE)
