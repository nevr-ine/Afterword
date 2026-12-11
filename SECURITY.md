# Security Policy

## Architecture & Threat Model

For a detailed specification of Afterword's cryptography, privacy boundaries, OAuth scopes, and honest limitations, please read [docs/SECURITY.md](docs/SECURITY.md).

## Reporting a Vulnerability

If you discover a security vulnerability in Afterword (such as an authentication bypass, early `UNTIL_DUE` plaintext exposure, XSS, formula injection, or backup/key-bundle leak):

1. **Do not open a public GitHub issue.**
2. Use **GitHub Security Advisories** (*Security* → *Advisories* → *Report a vulnerability*) to report the issue privately with reproduction steps and affected files.
3. Avoid including real personal letters, `.clasp.json` script IDs, backup JSON files, or key recovery bundles in any report.

## Self-Hosting Hygiene

When forking or deploying Afterword:

- Never commit `src/.clasp.json`, `.clasprc.json`, `afterword-letter-*.json`, `afterword-backup-*.json`, `afterword-key-bundle-*.json`, or `*.plaintext.txt`.
- Keep your Google Apps Script Web App set to `Execute as: Me` and `Who has access: Only myself`.
- Keep your `Afterword Private Vault` Google Drive folder and `Afterword Metadata DB` spreadsheet private (`Only you`).
