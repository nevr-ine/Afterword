# Contributing to Afterword

Thank you for your interest in contributing to **Afterword**. Because this project handles private personal letters and runs entirely inside a user's Google Apps Script account, contributions must preserve its simplicity, privacy guarantees, and zero-dependency architecture.

## Running the Test Suite

Afterword uses Node.js's built-in test runner (`node:test`) with zero external `npm` dependencies.

- **Requirement:** Node.js 18+ (verified on Node 18, 20, and 22)

```bash
node tests/run-all.js
```

All tests (including `tests/static-security.test.js`, `tests/crypto.test.js`, `tests/backend.test.js`, and `tests/ui.test.js`) must pass before opening a pull request.

## Architectural & Security Rules

1. **Zero Runtime Dependencies & Zero Network Calls:** Do not introduce `npm` runtime dependencies, external CDNs, fonts, analytics, `fetch()`, `XMLHttpRequest`, or `sendBeacon` in `src/*.html` or `offline/*.html`.
2. **No Persistent Browser Storage:** Never write plaintext letters, passphrases, or `UNTIL_DUE` keys to `localStorage`, `sessionStorage`, or `IndexedDB`.
3. **XSS & Formula Injection Safety:** Render dynamic UI text using `textContent` (never `.innerHTML =`). All Google Sheets writes must go through `Validation_.sanitizeCellValue_()`.
4. **Cryptographic Hygiene:** Never use `Math.random()` for cryptographic material. Client-side encryption must use Web Crypto API (`crypto.subtle` and `crypto.getRandomValues()`).
5. **GAS Namespace Isolation:** Internal `.gs` modules must end with `_` (e.g., `Scheduler_`) so Google Apps Script does not expose them to `google.script.run`. Only intentionally public entrypoints belong in `src/Code.gs`.
6. **Least-Privilege Scopes:** Do not expand `src/appsscript.json` OAuth scopes (e.g., never add full Gmail read access `https://mail.google.com/`).

## Pull Request Checklist

- [ ] `node tests/run-all.js` passes completely with 0 failures and 0 skipped tests.
- [ ] Regression tests are added for any bug fix or new state-machine transition.
- [ ] Relevant documentation (`docs/ARCHITECTURE.md`, `docs/SECURITY.md`, `docs/BACKUP_AND_RECOVERY.md`, `README.md`) is updated if behavior or schemas changed.
- [ ] No personal files (`src/.clasp.json`, `.clasprc.json`, exported `.json` backups/letters/key bundles) are included in the diff.
