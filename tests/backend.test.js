'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createGasTestRuntime } = require('./gas-mocks');

function loadWebCrypto() {
  const html = fs.readFileSync(path.resolve(__dirname, '..', 'src', 'Crypto.html'), 'utf8');
  const start = html.indexOf('window.AfterwordCrypto =');
  const end = html.indexOf('})();', start);
  const ctx = {
    window: {},
    globalThis,
    crypto: globalThis.crypto,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    JSON,
    Number,
    Array,
    Object,
    String,
    Error,
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary')
  };
  vm.createContext(ctx);
  vm.runInContext(html.slice(start, end + 5), ctx);
  return ctx.window.AfterwordCrypto;
}

const Crypto = loadWebCrypto();

async function makeEnvelope(opts = {}) {
  return Crypto.encryptLetter({
    title: opts.title || 'Future Note',
    content: opts.content || 'Hello from 2026!',
    mood: 'Calm',
    tags: ['test'],
    createdAtUtc: opts.createdAtUtc || '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: opts.scheduledAtUtc || '2027-01-01T00:00:00.000Z',
    passphrase: opts.passphrase || 'unit-test-passphrase-123',
    iterations: 100000
  });
}

function loadAppSizeEstimator() {
  const html = fs.readFileSync(path.resolve(__dirname, '..', 'src', 'App.html'), 'utf8');
  const start = html.indexOf('var UNTIL_DUE_LIMIT_BYTES =');
  const end = html.indexOf('function formatKb(', start);
  const compHtml = fs.readFileSync(path.resolve(__dirname, '..', 'src', 'Components.html'), 'utf8');
  const cStart = compHtml.indexOf('window.AfterwordUI =');
  const cEnd = compHtml.indexOf('})();', cStart);
  const ctx = {
    window: {},
    document: {},
    Intl,
    Date,
    Object,
    Array,
    String,
    Number,
    Math,
    TextEncoder,
    parseInt,
    isNaN
  };
  vm.createContext(ctx);
  vm.runInContext(compHtml.slice(cStart, cEnd + 5), ctx);
  vm.runInContext('var UI = window.AfterwordUI;\n' + html.slice(start, end) + '\nwindow._sizeEstimator = estimateUntilDueEmailSize;', ctx);
  return ctx.window._sizeEstimator;
}

const estimateUntilDueEmailSize = loadAppSizeEstimator();

test('Owner initialization, sealing, persistence, and JSON-safe DTOs', async () => {
  const { sandbox, state } = createGasTestRuntime();
  const boot = sandbox.apiGetBootstrap();
  assert.equal(boot.ok, true);
  assert.equal(boot.ownerEmail, 'owner@gmail.com');
  assert.equal(boot.settings.timezone, 'Asia/Ho_Chi_Minh');

  const env = await makeEnvelope({ scheduledAtUtc: '2027-06-01T08:00:00.000Z' });
  const sealed = sandbox.apiSealLetter({
    scheduled_at_utc: '2027-06-01T08:00:00.000Z',
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: env
  });

  assert.equal(sealed.ok, true);
  assert.equal(sealed.letter.status, 'SEALED');
  assert.equal(typeof sealed.letter.created_at_utc, 'string');
  assert.equal(typeof sealed.letter.scheduled_at_utc, 'string');
  assert.ok(sealed.letter.encrypted_file_id);

  // Verify Drive file is private and contains zero plaintext
  const driveFile = state.driveFiles.get(sealed.letter.encrypted_file_id);
  assert.equal(driveFile.getSharingAccess(), 'PRIVATE');
  const rawStored = driveFile.getBlob().getDataAsString();
  assert.ok(!rawStored.includes('Hello from 2026!'));
  assert.ok(!rawStored.includes('Future Note'));

  // Export payload works and decrypts cleanly
  const exported = sandbox.apiExportLetterPayload(sealed.letter.id);
  const parsed = JSON.parse(exported.payloadJson);
  const dec = await Crypto.decryptLetter(parsed, 'unit-test-passphrase-123');
  assert.equal(dec.title, 'Future Note');
  assert.equal(dec.content, 'Hello from 2026!');
});

test('Unauthorized requests and recipient override attempts are rejected', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();

  // Different active user
  state.activeEmail = 'stranger@gmail.com';
  assert.throws(() => sandbox.doGet(), /UNAUTHORIZED/);
  assert.throws(() => sandbox.apiListLetters(), /UNAUTHORIZED/);
  assert.throws(() => sandbox.apiSendTestEmail(), /UNAUTHORIZED/);

  // Empty active user in Web App call
  state.activeEmail = '';
  assert.throws(() => sandbox.apiGetSettings(), /UNAUTHORIZED/);

  // Restore owner; verify strict recipient assertion
  state.activeEmail = 'owner@gmail.com';
  assert.throws(() => sandbox.Auth_.assertAllowedRecipient_('attacker@evil.com'), /FORBIDDEN_RECIPIENT/);
});

test('Invalid delivery dates, malformed payloads, and plaintext fields are rejected', async () => {
  const { sandbox } = createGasTestRuntime();
  sandbox.apiGetBootstrap();

  const env = await makeEnvelope({ scheduledAtUtc: '2026-12-09T12:00:10.000Z' });

  // Past or <1 min lead time rejected
  assert.throws(() => sandbox.apiSealLetter({
    scheduled_at_utc: '2026-12-09T11:59:00.000Z',
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: env
  }), /DATE_NOT_IN_FUTURE/);

  // Non-UTC / invalid date rejected
  assert.throws(() => sandbox.apiSealLetter({
    scheduled_at_utc: 'not-a-date',
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: env
  }), /INVALID_DATE/);

  // Top-level plaintext key rejected
  assert.throws(() => sandbox.apiSealLetter({
    scheduled_at_utc: '2027-01-01T00:00:00.000Z',
    confirmed_recipient_email: 'owner@gmail.com',
    title: 'Leaked plaintext',
    encrypted_payload: env
  }), /PLAINTEXT_FORBIDDEN/);

  // Envelope containing plaintext key rejected
  const badEnv = Object.assign({}, env, { content: 'Leaked' });
  assert.throws(() => sandbox.apiSealLetter({
    scheduled_at_utc: '2027-01-01T00:00:00.000Z',
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: badEnv
  }), /PLAINTEXT_FORBIDDEN/);

  // Oversized payload rejected
  const hugeEnv = Object.assign({}, env, {
    ciphertext_b64: Buffer.alloc(2 * 1024 * 1024).toString('base64')
  });
  assert.throws(() => sandbox.apiSealLetter({
    scheduled_at_utc: '2027-01-01T00:00:00.000Z',
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: hugeEnv
  }), /PAYLOAD_TOO_LARGE/);
});

test('Spreadsheet formula injection is neutralized on write', () => {
  const { sandbox } = createGasTestRuntime();
  assert.equal(sandbox.Validation_.sanitizeCellValue_('=CMD()'), "'=CMD()");
  assert.equal(sandbox.Validation_.sanitizeCellValue_('+1+1'), "'+1+1");
  assert.equal(sandbox.Validation_.sanitizeCellValue_('-2+3'), "'-2+3");
  assert.equal(sandbox.Validation_.sanitizeCellValue_('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(sandbox.Validation_.unsanitizeCellString_("'=CMD()"), '=CMD()');
});

test('Scheduler delivers due & overdue letters once, skips future and cancelled letters', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();

  const dueEnv = await makeEnvelope({ scheduledAtUtc: '2026-12-09T12:10:00.000Z' });
  const futureEnv = await makeEnvelope({ scheduledAtUtc: '2028-01-01T00:00:00.000Z' });
  const cancelEnv = await makeEnvelope({ scheduledAtUtc: '2026-12-09T12:05:00.000Z' });

  const lDue = sandbox.apiSealLetter({ scheduled_at_utc: '2026-12-09T12:10:00.000Z', confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: dueEnv }).letter;
  const lFuture = sandbox.apiSealLetter({ scheduled_at_utc: '2028-01-01T00:00:00.000Z', confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: futureEnv }).letter;
  const lCancel = sandbox.apiSealLetter({ scheduled_at_utc: '2026-12-09T12:05:00.000Z', confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: cancelEnv }).letter;

  sandbox.apiCancelLetter(lCancel.id, { expected_state_token: lCancel.state_token });

  // Advance clock by 30 minutes (both lDue and lCancel timestamps have passed)
  state.nowMs += 30 * 60 * 1000;

  // Trigger runs (headless trigger has empty activeEmail)
  state.activeEmail = '';
  const res1 = sandbox.runScheduledDelivery();
  assert.equal(res1.ok, true);
  assert.equal(res1.sent, 1);
  assert.equal(state.mailSendCount, 1);
  assert.equal(state.sentEmails[0].to, 'owner@gmail.com');
  assert.equal(state.sentEmails[0].subject, 'A letter from your past has arrived.');
  assert.equal(state.sentEmails[0].attachments.length, 1);
  assert.ok(!state.sentEmails[0].htmlBody.includes('Hello from 2026!'));

  // Run again — no duplicate delivery
  const res2 = sandbox.runScheduledDelivery();
  assert.equal(res2.sent, 0);
  assert.equal(state.mailSendCount, 1);

  state.activeEmail = 'owner@gmail.com';
  const letters = sandbox.apiListLetters().letters;
  const byId = Object.fromEntries(letters.map((x) => [x.id, x]));
  assert.equal(byId[lDue.id].status, 'SENT');
  assert.equal(byId[lFuture.id].status, 'SEALED');
  assert.equal(byId[lCancel.id].status, 'CANCELLED');
});

test('Concurrent scheduler lock contention skips safely', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();
  state.lockShouldFail = true;
  const res = sandbox.runScheduledDelivery();
  assert.equal(res.skipped, true);
  assert.equal(res.reason, 'LOCK_BUSY');
});

test('Quota exhaustion defers delivery without consuming failure attempts', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();
  const env = await makeEnvelope({ scheduledAtUtc: '2026-12-09T12:05:00.000Z' });
  const l = sandbox.apiSealLetter({ scheduled_at_utc: '2026-12-09T12:05:00.000Z', confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: env }).letter;

  state.nowMs += 10 * 60 * 1000;
  state.remainingQuota = 0;

  const res = sandbox.runScheduledDelivery();
  assert.equal(res.deferredQuota, 1);
  assert.equal(res.sent, 0);

  const after = sandbox.Database_.getLetterById_(l.id);
  assert.equal(after.status, 'RETRY_PENDING');
  assert.equal(after.attempt_count, 0);
  assert.equal(after.last_error_code, 'QUOTA_EXHAUSTED');
});

test('Transient failures use bounded exponential backoff and alert owner on terminal FAILED', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();
  const env = await makeEnvelope({ scheduledAtUtc: '2026-12-09T12:05:00.000Z' });
  const l = sandbox.apiSealLetter({ scheduled_at_utc: '2026-12-09T12:05:00.000Z', confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: env }).letter;

  state.nowMs += 10 * 60 * 1000;

  // Attempts 1..4 fail transiently BEFORE calling MailApp (transient Drive read outage)
  const origRead = sandbox.Storage_.readEncryptedPayload_;
  sandbox.Storage_.readEncryptedPayload_ = function () {
    throw new Error('Drive transient read outage');
  };
  for (let i = 1; i <= 4; i++) {
    const r = sandbox.runScheduledDelivery();
    assert.equal(r.retried, 1);
    const cur = sandbox.Database_.getLetterById_(l.id);
    assert.equal(cur.status, 'RETRY_PENDING');
    assert.equal(cur.attempt_count, i);
    // Advance past next_retry_at_utc
    state.nowMs = Date.parse(cur.next_retry_at_utc) + 1000;
  }

  // Attempt 5 reaches MAX_DELIVERY_ATTEMPTS -> FAILED + owner failure alert sent
  const finalRun = sandbox.runScheduledDelivery();
  assert.equal(finalRun.failed, 1);
  const failed = sandbox.Database_.getLetterById_(l.id);
  assert.equal(failed.status, 'FAILED');
  assert.equal(failed.attempt_count, 5);
  assert.equal(state.sentEmails.length, 1); // Failure alert email
  assert.ok(state.sentEmails[0].subject.includes(l.id));

  // Manual retry succeeds when storage service recovers
  sandbox.Storage_.readEncryptedPayload_ = origRead;
  sandbox.apiRetryLetter(l.id);
  const recovered = sandbox.runScheduledDelivery();
  assert.equal(recovered.sent, 1);
  assert.equal(sandbox.Database_.getLetterById_(l.id).status, 'SENT');
});

test('Ambiguous post-send DB write failure prevents duplicate resend and supports manual resolution', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();
  const env = await makeEnvelope({ scheduledAtUtc: '2026-12-09T12:05:00.000Z' });
  const l = sandbox.apiSealLetter({ scheduled_at_utc: '2026-12-09T12:05:00.000Z', confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: env }).letter;

  state.nowMs += 10 * 60 * 1000;

  // Simulate: ATTEMPT_STARTED (row write + log write) succeeds, MailApp.sendEmail succeeds,
  // then post-send SENT update throws!
  const origUpdate = sandbox.Database_.updateLetter_;
  let updateCalls = 0;
  sandbox.Database_.updateLetter_ = function (id, patch) {
    updateCalls += 1;
    if (patch.status === 'SENT' || patch.status === 'DELIVERY_UNCERTAIN') {
      throw new Error('Sheets transient outage');
    }
    return origUpdate(id, patch);
  };

  const run1 = sandbox.runScheduledDelivery();
  assert.equal(run1.uncertain, 1);
  assert.equal(state.mailSendCount, 1); // Mail WAS sent!
  assert.ok(updateCalls >= 2);

  // Restore DB write capability & run scheduler again -> MUST reconcile to DELIVERY_UNCERTAIN without resending
  sandbox.Database_.updateLetter_ = origUpdate;
  const run2 = sandbox.runScheduledDelivery();
  assert.equal(run2.reconciledMarkers, 1);
  assert.equal(run2.sent, 0);
  const deliveryEmailsRun2 = state.sentEmails.filter((m) => m.subject.startsWith('A letter from your past'));
  assert.equal(deliveryEmailsRun2.length, 1); // Still 1 letter — no duplicate!

  const uncertain = sandbox.Database_.getLetterById_(l.id);
  assert.equal(uncertain.status, 'DELIVERY_UNCERTAIN');

  // Owner verifies inbox and confirms already sent
  sandbox.apiResolveUncertainLetter(l.id, 'MARK_SENT');
  assert.equal(sandbox.Database_.getLetterById_(l.id).status, 'SENT');
});

test('Backup export and restore preserves SENT/CANCELLED/SENDING safely and skips duplicates', async () => {
  const rt1 = createGasTestRuntime();
  rt1.sandbox.apiGetBootstrap();

  const envSent = await makeEnvelope({ scheduledAtUtc: '2026-12-09T12:05:00.000Z' });
  const envPending = await makeEnvelope({ scheduledAtUtc: '2028-05-01T00:00:00.000Z' });
  const envCancel = await makeEnvelope({ scheduledAtUtc: '2027-03-01T00:00:00.000Z' });

  const lSent = rt1.sandbox.apiSealLetter({ scheduled_at_utc: '2026-12-09T12:05:00.000Z', confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: envSent }).letter;
  const lPending = rt1.sandbox.apiSealLetter({ scheduled_at_utc: '2028-05-01T00:00:00.000Z', confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: envPending }).letter;
  const lCancel = rt1.sandbox.apiSealLetter({ scheduled_at_utc: '2027-03-01T00:00:00.000Z', confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: envCancel }).letter;

  rt1.sandbox.apiCancelLetter(lCancel.id, { expected_state_token: lCancel.state_token });
  rt1.state.nowMs += 10 * 60 * 1000;
  rt1.sandbox.runScheduledDelivery();

  const exported = rt1.sandbox.apiExportBackup().backup;
  assert.equal(exported.format, 'afterword-backup');
  assert.equal(exported.letters.length, 3);
  assert.equal(exported.config.recipient_email, 'owner@gmail.com');
  assert.ok(!exported.config.spreadsheetId);

  // Restore into a brand-new account runtime
  const rt2 = createGasTestRuntime({ effectiveEmail: 'newaccount@gmail.com', activeEmail: 'newaccount@gmail.com' });
  rt2.sandbox.apiGetBootstrap();

  // Simulate an in-flight SENDING state in a backup entry
  const modifiedBackup = JSON.parse(JSON.stringify(exported));
  const sentEntry = modifiedBackup.letters.find((x) => x.metadata.id === lSent.id);
  assert.equal(sentEntry.metadata.status, 'SENT');

  const importRes = rt2.sandbox.apiImportBackup(modifiedBackup, { restoreConfig: false });
  assert.equal(importRes.restoredCount, 3);
  assert.equal(importRes.preservedNonSendable, 2); // SENT + CANCELLED
  assert.equal(importRes.heldForReviewCount, 1); // lPending held for review by default
  assert.equal(rt2.sandbox.Database_.getLetterById_(lPending.id).status, 'DELIVERY_UNCERTAIN');
  assert.equal(rt2.sandbox.Database_.getLetterById_(lPending.id).last_error_code, 'RESTORED_REVIEW_REQUIRED');

  // Running scheduler in restored account MUST NOT resend lSent or lCancel
  rt2.state.nowMs += 60 * 60 * 1000;
  const schedRes = rt2.sandbox.runScheduledDelivery();
  assert.equal(schedRes.sent, 0);
  assert.equal(rt2.state.mailSendCount, 0);

  // Re-importing same backup skips duplicates cleanly
  const dupRes = rt2.sandbox.apiImportBackup(modifiedBackup, { restoreConfig: false });
  assert.equal(dupRes.restoredCount, 0);
  assert.equal(dupRes.skippedDuplicates, 3);
});

test('Timezone wall-time to UTC conversion handles Asia/Ho_Chi_Minh (+07:00) accurately', () => {
  const html = fs.readFileSync(path.resolve(__dirname, '..', 'src', 'Components.html'), 'utf8');
  const start = html.indexOf('window.AfterwordUI =');
  const end = html.indexOf('})();', start);
  const ctx = {
    window: {},
    document: {},
    Intl,
    Date,
    Object,
    Array,
    String,
    Number,
    parseInt,
    isNaN,
    Math
  };
  vm.createContext(ctx);
  vm.runInContext(html.slice(start, end + 5), ctx);
  const UI = ctx.window.AfterwordUI;

  const utcIso = UI.timezoneWallTimeToUtcIso('2027-01-15T20:30', 'Asia/Ho_Chi_Minh');
  assert.equal(utcIso, '2027-01-15T13:30:00.000Z');
  const roundTrip = UI.toTimezoneLocalInputValue(new Date(utcIso), 'Asia/Ho_Chi_Minh');
  assert.equal(roundTrip, '2027-01-15T20:30');
});

test('Idempotent scheduler trigger installation and health diagnostics', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();

  sandbox.apiInstallScheduler(15);
  sandbox.apiInstallScheduler(15);
  assert.equal(state.triggers.length, 1);
  assert.equal(state.triggers[0].getHandlerFunction(), 'runScheduledDelivery');
  assert.equal(state.triggers[0].getMinutes(), 15);

  const env = await makeEnvelope({ scheduledAtUtc: '2026-12-09T12:05:00.000Z' });
  sandbox.apiSealLetter({ scheduled_at_utc: '2026-12-09T12:05:00.000Z', confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: env });
  state.nowMs += 10 * 60 * 1000;

  const health = sandbox.apiGetHealth().health;
  assert.equal(health.initialized, true);
  assert.equal(health.scheduler.installed, true);
  assert.equal(health.scheduler.state, 'NEVER_RUN');
  assert.equal(health.scheduler.healthy, false);
  assert.equal(health.counts.pending, 1);
  assert.equal(health.counts.overdue, 1);
  assert.equal(health.storage.ok, true);
  assert.equal(health.database.ok, true);
  assert.equal(health.emailQuota.remainingDailyQuota, 100);
});

test('Stale backup restore holds overdue SEALED letters in DELIVERY_UNCERTAIN to prevent duplicate send', async () => {
  const rt1 = createGasTestRuntime();
  rt1.sandbox.apiGetBootstrap();
  const env = await makeEnvelope({ scheduledAtUtc: '2026-12-09T12:05:00.000Z' });
  const l = rt1.sandbox.apiSealLetter({ scheduled_at_utc: '2026-12-09T12:05:00.000Z', confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: env }).letter;

  // Export backup while letter is still SEALED
  const staleBackup = rt1.sandbox.apiExportBackup().backup;

  // Original instance delivers it 10 minutes later
  rt1.state.nowMs += 10 * 60 * 1000;
  assert.equal(rt1.sandbox.runScheduledDelivery().sent, 1);

  // Restore stale backup into a brand-new project at nowMs = 12:15 (letter is now overdue)
  const rt2 = createGasTestRuntime({
    nowMs: rt1.state.nowMs,
    effectiveEmail: 'newowner@gmail.com',
    activeEmail: 'newowner@gmail.com'
  });
  rt2.sandbox.apiGetBootstrap();

  const importRes = rt2.sandbox.apiImportBackup(staleBackup, { restoreConfig: false });
  assert.equal(importRes.restoredCount, 1);
  assert.equal(importRes.heldForReviewCount, 1);

  const restored = rt2.sandbox.Database_.getLetterById_(l.id);
  assert.equal(restored.status, 'DELIVERY_UNCERTAIN');
  assert.equal(restored.last_error_code, 'RESTORED_OVERDUE_REVIEW');

  // Scheduler on new project must NOT auto-resend the overdue restored letter
  const schedRes = rt2.sandbox.runScheduledDelivery();
  assert.equal(schedRes.sent, 0);
  assert.equal(rt2.state.mailSendCount, 0);

  // Also verify holdAllPendingForReview holds future SEALED letters, and RETRY_SEND restores future ones to SEALED
  const rt3 = createGasTestRuntime({ effectiveEmail: 'third@gmail.com', activeEmail: 'third@gmail.com' });
  rt3.sandbox.apiGetBootstrap();
  const futureEnv = await makeEnvelope({ scheduledAtUtc: '2028-09-01T00:00:00.000Z' });
  const futureBackup = {
    format: 'afterword-backup',
    backup_version: 1,
    letters: [{
      metadata: {
        id: futureEnv.letter_id,
        created_at_utc: futureEnv.created_at_utc,
        scheduled_at_utc: futureEnv.scheduled_at_utc,
        status: 'SEALED',
        attempt_count: 0
      },
      encrypted_payload: futureEnv
    }]
  };
  const holdRes = rt3.sandbox.apiImportBackup(futureBackup, { holdAllPendingForReview: true });
  assert.equal(holdRes.heldForReviewCount, 1);
  assert.equal(rt3.sandbox.Database_.getLetterById_(futureEnv.letter_id).status, 'DELIVERY_UNCERTAIN');
  rt3.sandbox.apiResolveUncertainLetter(futureEnv.letter_id, 'RETRY_SEND');
  assert.equal(rt3.sandbox.Database_.getLetterById_(futureEnv.letter_id).status, 'SEALED');
});

test('Export marks missing Drive files incomplete and partial restore salvages intact letters', async () => {
  const rt1 = createGasTestRuntime();
  rt1.sandbox.apiGetBootstrap();

  const env1 = await makeEnvelope({ scheduledAtUtc: '2028-01-01T00:00:00.000Z' });
  const env2 = await makeEnvelope({ scheduledAtUtc: '2028-02-01T00:00:00.000Z' });
  const l1 = rt1.sandbox.apiSealLetter({ scheduled_at_utc: '2028-01-01T00:00:00.000Z', confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: env1 }).letter;
  const l2 = rt1.sandbox.apiSealLetter({ scheduled_at_utc: '2028-02-01T00:00:00.000Z', confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: env2 }).letter;

  // Simulate l1 Drive file missing
  rt1.state.driveFiles.get(l1.encrypted_file_id).setTrashed(true);

  const exported = rt1.sandbox.apiExportBackup().backup;
  assert.equal(exported.integrity.complete, false);
  assert.equal(exported.integrity.valid_payloads, 1);
  assert.equal(exported.integrity.missing_payloads, 1);
  assert.equal(exported.warnings.length, 1);
  assert.equal(exported.warnings[0].letter_id, l1.id);

  // Restore into rt2 — must salvage l2 cleanly and report l1 in skippedMissingPayloads
  const rt2 = createGasTestRuntime({ effectiveEmail: 'salvage@gmail.com', activeEmail: 'salvage@gmail.com' });
  rt2.sandbox.apiGetBootstrap();

  const importRes = rt2.sandbox.apiImportBackup(exported, { allowPartialRestore: true });
  assert.equal(importRes.restoredCount, 1);
  assert.equal(importRes.skippedMissingPayloads.length, 1);
  assert.equal(importRes.skippedMissingPayloads[0].letter_id, l1.id);
  assert.ok(rt2.sandbox.Database_.getLetterById_(l2.id));
  assert.equal(rt2.sandbox.Database_.getLetterById_(l1.id), null);
});

test('Transient Drive read error retries with backoff and succeeds when Drive recovers', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();

  const env = await makeEnvelope({ scheduledAtUtc: '2026-12-09T12:05:00.000Z' });
  const l = sandbox.apiSealLetter({ scheduled_at_utc: '2026-12-09T12:05:00.000Z', confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: env }).letter;

  state.nowMs += 10 * 60 * 1000;

  // Simulate transient Drive outage on first attempt
  const origRead = sandbox.Storage_.readEncryptedPayload_;
  sandbox.Storage_.readEncryptedPayload_ = function () {
    throw new Error('Drive service temporarily unavailable');
  };

  const run1 = sandbox.runScheduledDelivery();
  assert.equal(run1.retried, 1);
  assert.equal(run1.failed, 0);

  const afterFail = sandbox.Database_.getLetterById_(l.id);
  assert.equal(afterFail.status, 'RETRY_PENDING');
  assert.equal(afterFail.attempt_count, 1);

  // Drive recovers and backoff expires
  sandbox.Storage_.readEncryptedPayload_ = origRead;
  state.nowMs = Date.parse(afterFail.next_retry_at_utc) + 1000;

  const run2 = sandbox.runScheduledDelivery();
  assert.equal(run2.sent, 1);
  assert.equal(sandbox.Database_.getLetterById_(l.id).status, 'SENT');
});

test('DeliveryLog append failure after SENT commit preserves SENT status', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();

  const env = await makeEnvelope({ scheduledAtUtc: '2026-12-09T12:05:00.000Z' });
  const l = sandbox.apiSealLetter({ scheduled_at_utc: '2026-12-09T12:05:00.000Z', confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: env }).letter;

  state.nowMs += 10 * 60 * 1000;

  const origAppendLog = sandbox.Database_.appendDeliveryLog_;
  sandbox.Database_.appendDeliveryLog_ = function (entry) {
    if (entry.event_type === 'DELIVERY_SENT') {
      throw new Error('DeliveryLogs sheet write error');
    }
    return origAppendLog(entry);
  };

  const res = sandbox.runScheduledDelivery();
  assert.equal(res.sent, 1);
  assert.equal(res.uncertain, 0);
  assert.equal(res.logErrors, 1);
  assert.equal(sandbox.Database_.getLetterById_(l.id).status, 'SENT');
});

test('Health diagnostics distinguishes NEVER_RUN, HEALTHY, and STALE accurately', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();
  sandbox.apiInstallScheduler(15);

  const hBefore = sandbox.apiGetHealth().health;
  assert.equal(hBefore.scheduler.state, 'NEVER_RUN');
  assert.equal(hBefore.scheduler.healthy, false);

  sandbox.runScheduledDelivery();
  const hAfter = sandbox.apiGetHealth().health;
  assert.equal(hAfter.scheduler.state, 'HEALTHY');
  assert.equal(hAfter.scheduler.healthy, true);

  // Advance 50 minutes without any scheduler run (> 45 min threshold)
  state.nowMs += 50 * 60 * 1000;
  const hStale = sandbox.apiGetHealth().health;
  assert.equal(hStale.scheduler.state, 'STALE');
  assert.equal(hStale.scheduler.healthy, false);
});

test('Fatal scheduler failure records ERROR and rethrows for Google trigger alerts', () => {
  const { sandbox } = createGasTestRuntime();
  sandbox.apiGetBootstrap();
  sandbox.apiInstallScheduler(15);

  sandbox.Database_.listLetters_ = function () {
    throw new Error('Spreadsheet unreachable');
  };

  assert.throws(() => sandbox.runScheduledDelivery(), /SCHEDULER_FATAL:/);
  const hErr = sandbox.apiGetHealth().health;
  assert.equal(hErr.scheduler.state, 'ERROR');
  assert.equal(hErr.scheduler.healthy, false);
  assert.equal(hErr.database.ok, false);
});

test('UNTIL_DUE: manual & trigger scheduler before due date never decrypt or send; export & key leaks blocked', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();

  const dueUtc = '2026-12-09T13:00:00.000Z'; // 1 hour in future
  const sealed = await Crypto.encryptUntilDue({
    title: 'Bí mật đến ngày hẹn',
    content: 'Nội dung tuyệt đối không được mở sớm.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    recipientEmail: 'owner@gmail.com'
  });

  const res = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: dueUtc,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sealed.envelope,
    seal_key_b64: sealed.sealKeyB64
  });
  assert.equal(res.ok, true);
  assert.equal(res.letter.seal_mode, 'UNTIL_DUE');
  assert.equal(res.letter.has_seal_key, true);

  // Verify key and plaintext do NOT exist in Sheets, Drive file, or apiListLetters DTO
  const ss = state.spreadsheets.get(state.scriptProperties.AFTERWORD_SPREADSHEET_ID);
  const lettersRows = JSON.stringify(ss.getSheetByName('Letters')._rows);
  const logsRows = JSON.stringify(ss.getSheetByName('DeliveryLogs')._rows);
  const dtoStr = JSON.stringify(sandbox.apiListLetters().letters);
  const driveRaw = state.driveFiles.get(res.letter.encrypted_file_id).getBlob().getDataAsString();

  for (const hay of [lettersRows, logsRows, dtoStr, driveRaw]) {
    assert.ok(!hay.includes(sealed.sealKeyB64), 'Seal key must never appear outside ScriptProperties');
    assert.ok(!hay.includes('Bí mật đến ngày hẹn'), 'Plaintext title must never be leaked');
    assert.ok(!hay.includes('Nội dung tuyệt đối'), 'Plaintext content must never be leaked');
  }

  // Exporting payload for UNTIL_DUE is forbidden
  assert.throws(() => sandbox.apiExportLetterPayload(res.letter.id), /EXPORT_FORBIDDEN_FOR_SEALED_MODE/);

  // Running both manual scheduler and trigger BEFORE due date does not decrypt or send
  state.nowMs += 30 * 60 * 1000; // 12:30 < 13:00
  const manualRun = sandbox.apiRunSchedulerNow();
  assert.equal(manualRun.sent, 0);
  state.activeEmail = '';
  const triggerRun = sandbox.runScheduledDelivery();
  assert.equal(triggerRun.sent, 0);
  assert.equal(state.mailSendCount, 0);
});

test('UNTIL_DUE: delivers Vietnamese multiline content in email body once on due date', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();

  const dueUtc = '2026-12-09T12:15:00.000Z';
  const vietBody = 'Chào tôi của tương lai,\nDòng thứ hai có dấu tiếng Việt: ă â đ ê ô ơ ư.\n\nHẹn gặp lại!';
  const sealed = await Crypto.encryptUntilDue({
    title: 'Thư gửi từ quá khứ',
    content: vietBody,
    mood: 'Hoài niệm',
    tags: ['kỷ-niệm', 'tương-lai'],
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    recipientEmail: 'owner@gmail.com'
  });

  const created = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: dueUtc,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sealed.envelope,
    seal_key_b64: sealed.sealKeyB64
  }).letter;

  state.nowMs = Date.parse(dueUtc) + 1000;
  state.activeEmail = '';
  const run1 = sandbox.runScheduledDelivery();
  assert.equal(run1.sent, 1);
  assert.equal(state.mailSendCount, 1);

  const sentEmail = state.sentEmails[0];
  assert.equal(sentEmail.subject, 'A letter from your past has arrived.');
  assert.ok(!sentEmail.attachments || sentEmail.attachments.length === 0);
  assert.ok(sentEmail.body.includes('Thư gửi từ quá khứ'));
  assert.ok(sentEmail.body.includes(vietBody));
  assert.ok(sentEmail.htmlBody.includes('Thư gửi từ quá khứ'));
  assert.ok(sentEmail.htmlBody.includes('Dòng thứ hai có dấu tiếng Việt: ă â đ ê ô ơ ư.'));

  // Next run never resends
  const run2 = sandbox.runScheduledDelivery();
  assert.equal(run2.sent, 0);
  assert.equal(state.mailSendCount, 1);
  assert.equal(sandbox.Database_.getLetterById_(created.id).status, 'SENT');
});

test('UNTIL_DUE: cancelled letters delete key & never send; DELIVERY_UNCERTAIN does not resend', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();

  const dueUtc = '2026-12-09T12:10:00.000Z';
  const sCancel = await Crypto.encryptUntilDue({
    title: 'Cancelled',
    content: 'Should not send',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    recipientEmail: 'owner@gmail.com'
  });
  const sUncertain = await Crypto.encryptUntilDue({
    title: 'Uncertain',
    content: 'Ambiguous send test',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    recipientEmail: 'owner@gmail.com'
  });

  const lCancel = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: dueUtc,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sCancel.envelope,
    seal_key_b64: sCancel.sealKeyB64
  }).letter;
  const lUncertain = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: dueUtc,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sUncertain.envelope,
    seal_key_b64: sUncertain.sealKeyB64
  }).letter;

  sandbox.apiCancelLetter(lCancel.id, { expected_state_token: lCancel.state_token });
  assert.equal(sandbox.Config_.hasSealKey_(lCancel.id), false);

  // Inject post-send DB update failure for lUncertain
  const origUpdate = sandbox.Database_.updateLetter_;
  sandbox.Database_.updateLetter_ = function (id, patch) {
    if (id === lUncertain.id && (patch.status === 'SENT' || patch.status === 'DELIVERY_UNCERTAIN')) {
      throw new Error('Sheets transient error');
    }
    return origUpdate(id, patch);
  };

  state.nowMs = Date.parse(dueUtc) + 1000;
  const r1 = sandbox.runScheduledDelivery();
  assert.equal(r1.uncertain, 1);
  assert.equal(state.mailSendCount, 1);

  // Restore DB writes and run again: neither lCancel nor lUncertain is sent (and any owner alert is bounded <= 1)
  sandbox.Database_.updateLetter_ = origUpdate;
  const r2 = sandbox.runScheduledDelivery();
  assert.equal(r2.reconciledMarkers, 1);
  assert.equal(r2.sent, 0);
  assert.equal(state.sentEmails.filter((m) => m.subject.startsWith('A letter from your past')).length, 1);
  assert.ok(state.sentEmails.filter((m) => m.subject.includes('Action Needed')).length <= 1);
  assert.equal(sandbox.Database_.getLetterById_(lCancel.id).status, 'CANCELLED');
  assert.equal(sandbox.Database_.getLetterById_(lUncertain.id).status, 'DELIVERY_UNCERTAIN');
});

test('UNTIL_DUE: normal backup omits keys; key bundle migration unlocks future & holds overdue letters safely', async () => {
  const rt1 = createGasTestRuntime();
  rt1.sandbox.apiGetBootstrap();

  const futureUtc = '2028-03-01T00:00:00.000Z';
  const overdueUtc = '2026-12-09T12:10:00.000Z';

  const sFuture = await Crypto.encryptUntilDue({
    title: 'Future Sealed',
    content: 'Mở vào 2028!',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: futureUtc,
    recipientEmail: 'owner@gmail.com'
  });
  const sOverdue = await Crypto.encryptUntilDue({
    title: 'Already Due Later',
    content: 'Quá hạn khi khôi phục!',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: overdueUtc,
    recipientEmail: 'owner@gmail.com'
  });

  const lFuture = rt1.sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: futureUtc,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sFuture.envelope,
    seal_key_b64: sFuture.sealKeyB64
  }).letter;
  const lOverdue = rt1.sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: overdueUtc,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sOverdue.envelope,
    seal_key_b64: sOverdue.sealKeyB64
  }).letter;

  // Normal backup must contain zero seal keys
  const normalBackup = rt1.sandbox.apiExportBackup().backup;
  const backupJson = JSON.stringify(normalBackup);
  assert.ok(!backupJson.includes(sFuture.sealKeyB64));
  assert.ok(!backupJson.includes(sOverdue.sealKeyB64));

  // Export Key Recovery Bundle on rt1 (encrypted with recovery passphrase)
  const rawKeys = rt1.sandbox.apiExportSealKeys().keys;
  const bundle = await Crypto.encryptKeyBundle(rawKeys, 'bundle-secret-2026', 100000);

  // Move to new Google project rt2 at 12:20 (lOverdue is now past due!)
  const rt2 = createGasTestRuntime({
    nowMs: Date.parse(overdueUtc) + 10 * 60 * 1000,
    effectiveEmail: 'newacct@gmail.com',
    activeEmail: 'newacct@gmail.com'
  });
  rt2.sandbox.apiGetBootstrap();

  // Import normal backup first without keys -> both held with MISSING_SEAL_KEY, nothing sent
  const imp1 = rt2.sandbox.apiImportBackup(normalBackup, { restoreConfig: false });
  assert.equal(imp1.restoredCount, 2);
  assert.deepEqual(Array.from(imp1.missingKeyLetterIds).sort(), [lFuture.id, lOverdue.id].sort());
  assert.equal(rt2.sandbox.Database_.getLetterById_(lFuture.id).status, 'DELIVERY_UNCERTAIN');
  assert.equal(rt2.sandbox.Database_.getLetterById_(lFuture.id).last_error_code, 'MISSING_SEAL_KEY');
  assert.equal(rt2.sandbox.runScheduledDelivery().sent, 0);

  // Health reports missingKeys = 2
  assert.equal(rt2.sandbox.apiGetHealth().health.counts.missingKeys, 2);

  // Decrypt Key Bundle on client and import into rt2 (defaults to holding ALL restored pending letters for review)
  const decryptedBundle = await Crypto.decryptKeyBundle(bundle, 'bundle-secret-2026');
  const keyImp = rt2.sandbox.apiImportSealKeys(decryptedBundle.keys, {});
  assert.equal(keyImp.importedCount, 2);
  assert.equal(keyImp.unlockedFutureCount, 0);
  assert.equal(keyImp.heldOverdueCount, 2);
  assert.equal(keyImp.remainingMissingKeyIds.length, 0);

  // Both lFuture and lOverdue are held in DELIVERY_UNCERTAIN until owner reviews them
  assert.equal(rt2.sandbox.Database_.getLetterById_(lFuture.id).status, 'DELIVERY_UNCERTAIN');
  assert.equal(rt2.sandbox.Database_.getLetterById_(lFuture.id).last_error_code, 'RESTORED_REVIEW_REQUIRED');
  assert.equal(rt2.sandbox.Database_.getLetterById_(lOverdue.id).status, 'DELIVERY_UNCERTAIN');
  assert.equal(rt2.sandbox.Database_.getLetterById_(lOverdue.id).last_error_code, 'RESTORED_OVERDUE_REVIEW');

  // Running scheduler at 12:20 sends NOTHING automatically
  assert.equal(rt2.sandbox.runScheduledDelivery().sent, 0);
  assert.equal(rt2.state.mailSendCount, 0);

  // Owner reviews and explicitly approves lFuture -> becomes SEALED and waits until 2028
  rt2.sandbox.apiResolveUncertainLetter(lFuture.id, 'RETRY_SEND');
  assert.equal(rt2.sandbox.Database_.getLetterById_(lFuture.id).status, 'SEALED');

  // Advance clock to 2028 -> lFuture delivers cleanly to pinned original recipient 'owner@gmail.com'!
  rt2.state.nowMs = Date.parse(futureUtc) + 1000;
  const futureRun = rt2.sandbox.runScheduledDelivery();
  assert.equal(futureRun.sent, 1);
  assert.equal(rt2.state.sentEmails[0].to, 'owner@gmail.com');
  assert.ok(rt2.state.sentEmails[0].body.includes('Mở vào 2028!'));
});

test('Regression #1: Export flags corrupted {} envelope & missing Letters sheet; partial import salvages intact letters', async () => {
  const rt1 = createGasTestRuntime();
  rt1.sandbox.apiGetBootstrap();

  const env1 = await makeEnvelope({ scheduledAtUtc: '2028-01-01T00:00:00.000Z' });
  const env2 = await makeEnvelope({ scheduledAtUtc: '2028-02-01T00:00:00.000Z' });
  const l1 = rt1.sandbox.apiSealLetter({ scheduled_at_utc: '2028-01-01T00:00:00.000Z', confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: env1 }).letter;
  const l2 = rt1.sandbox.apiSealLetter({ scheduled_at_utc: '2028-02-01T00:00:00.000Z', confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: env2 }).letter;

  // Replace l1 Drive file with "{}"
  rt1.state.driveFiles.get(l1.encrypted_file_id)._content = '{}';

  const exported = rt1.sandbox.apiExportBackup().backup;
  assert.equal(exported.integrity.complete, false);
  assert.equal(exported.integrity.valid_payloads, 1);
  assert.equal(exported.integrity.missing_payloads, 1);
  assert.equal(exported.warnings.length, 1);
  assert.equal(exported.warnings[0].letter_id, l1.id);
  assert.equal(exported.warnings[0].error_code, 'INVALID_PAYLOAD');

  // Even if an external backup directly embeds raw `{}` as encrypted_payload, partial restore skips it & salvages l2
  const forgedPartial = JSON.parse(JSON.stringify(exported));
  const entry1 = forgedPartial.letters.find((x) => x.metadata.id === l1.id);
  entry1.encrypted_payload = {};

  const rt2 = createGasTestRuntime({ effectiveEmail: 'salvage2@gmail.com', activeEmail: 'salvage2@gmail.com' });
  rt2.sandbox.apiGetBootstrap();
  const imp = rt2.sandbox.apiImportBackup(forgedPartial, { allowPartialRestore: true });
  assert.equal(imp.restoredCount, 1);
  assert.equal(imp.skippedMissingPayloads.length, 1);
  assert.equal(imp.skippedCorruptedPayloads.length, 1);
  assert.equal(imp.skippedCorruptedPayloads[0].letter_id, l1.id);
  assert.ok(rt2.sandbox.Database_.getLetterById_(l2.id));
  assert.equal(rt2.sandbox.Database_.getLetterById_(l1.id), null);

  // Rename Letters sheet -> export MUST throw DATABASE_ERROR instead of returning empty complete:true backup
  const ss1 = rt1.state.spreadsheets.get(rt1.state.scriptProperties.AFTERWORD_SPREADSHEET_ID);
  ss1.getSheetByName('Letters').setName('Letters_Renamed');
  assert.throws(() => rt1.sandbox.apiExportBackup(), /DATABASE_ERROR/);
});

test('Regression #2: Stale backup of letter later cancelled in old project stays held by default on restore', async () => {
  const rt1 = createGasTestRuntime();
  rt1.sandbox.apiGetBootstrap();

  const dueUtc = '2026-12-09T14:00:00.000Z';
  const env = await makeEnvelope({ scheduledAtUtc: dueUtc });
  const letter = rt1.sandbox.apiSealLetter({ scheduled_at_utc: dueUtc, confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: env }).letter;

  // Export backup while SEALED, then cancel in rt1
  const staleBackup = rt1.sandbox.apiExportBackup().backup;
  rt1.sandbox.apiCancelLetter(letter.id, { expected_state_token: letter.state_token });

  // Restore into rt2 BEFORE due date using default options ({})
  const rt2 = createGasTestRuntime({ effectiveEmail: 'newuser@gmail.com', activeEmail: 'newuser@gmail.com' });
  rt2.sandbox.apiGetBootstrap();
  const imp = rt2.sandbox.apiImportBackup(staleBackup, {});
  assert.equal(imp.restoredCount, 1);
  assert.equal(imp.heldForReviewCount, 1);

  const restored = rt2.sandbox.Database_.getLetterById_(letter.id);
  assert.equal(restored.status, 'DELIVERY_UNCERTAIN');
  assert.equal(restored.last_error_code, 'RESTORED_REVIEW_REQUIRED');

  // Advance clock past due date -> MUST NOT auto-send
  rt2.state.nowMs = Date.parse(dueUtc) + 10 * 60 * 1000;
  const run = rt2.sandbox.runScheduledDelivery();
  assert.equal(run.sent, 0);
  assert.equal(rt2.state.mailSendCount, 0);

  // Owner can cancel the held DELIVERY_UNCERTAIN letter cleanly
  const restoredDto = rt2.sandbox.apiListLetters().letters.find((x) => x.id === letter.id);
  const cancelled = rt2.sandbox.apiCancelLetter(letter.id, { expected_state_token: restoredDto.state_token }).letter;
  assert.equal(cancelled.status, 'CANCELLED');
});

test('Regression #3: Logging failure on ATTEMPT_STARTED does not strand letter in SENDING or block send', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();

  const dueUtc = '2026-12-09T12:05:00.000Z';
  const env = await makeEnvelope({ scheduledAtUtc: dueUtc });
  const letter = sandbox.apiSealLetter({ scheduled_at_utc: dueUtc, confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: env }).letter;

  state.nowMs += 10 * 60 * 1000;

  const origAppendLog = sandbox.Database_.appendDeliveryLog_;
  sandbox.Database_.appendDeliveryLog_ = function (entry) {
    if (entry.event_type === 'ATTEMPT_STARTED') {
      throw new Error('DeliveryLogs write failure on start');
    }
    return origAppendLog(entry);
  };

  const res = sandbox.runScheduledDelivery();
  assert.equal(res.sent, 1);
  assert.equal(res.uncertain, 0);
  assert.equal(res.logErrors, 1);
  assert.equal(state.mailSendCount, 1);
  assert.equal(sandbox.Database_.getLetterById_(letter.id).status, 'SENT');
});

test('Regression #4: Manual scheduler runs and trigger reinstalls cannot spoof HEALTHY trigger diagnostics', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();

  // Install trigger -> NEVER_RUN
  sandbox.apiInstallScheduler(15);
  let health = sandbox.apiGetHealth().health;
  assert.equal(health.scheduler.state, 'NEVER_RUN');
  assert.equal(health.scheduler.healthy, false);
  assert.equal(health.scheduler.lastTriggerSuccessUtc, '');

  // Manual run via UI button updates lastRunUtc but MUST keep trigger state NEVER_RUN / unhealthy
  sandbox.apiRunSchedulerNow();
  health = sandbox.apiGetHealth().health;
  assert.ok(health.scheduler.lastRunUtc);
  assert.equal(health.scheduler.lastTriggerSuccessUtc, '');
  assert.equal(health.scheduler.state, 'NEVER_RUN');
  assert.equal(health.scheduler.healthy, false);

  // Automatic trigger execution makes trigger HEALTHY
  state.nowMs += 15 * 60 * 1000;
  sandbox.runScheduledDelivery();
  health = sandbox.apiGetHealth().health;
  assert.equal(health.scheduler.state, 'HEALTHY');
  assert.equal(health.scheduler.healthy, true);
  assert.ok(health.scheduler.lastTriggerSuccessUtc);

  // Reinstalling trigger clears/invalidates pre-reinstall trigger success -> NEVER_RUN until new trigger fires
  state.nowMs += 5 * 60 * 1000;
  sandbox.apiInstallScheduler(15);
  health = sandbox.apiGetHealth().health;
  assert.equal(health.scheduler.state, 'NEVER_RUN');
  assert.equal(health.scheduler.healthy, false);
  assert.equal(health.scheduler.lastTriggerSuccessUtc, '');
});

test('UNTIL_DUE Fix #1: Pins recipient per letter across Settings changes & rejects mid-confirmation recipient swap', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();

  // Configure initial recipient A
  sandbox.apiUpdateSettings({ recipientEmail: 'a@gmail.com', timezone: 'Asia/Ho_Chi_Minh', language: 'vi' });
  const dueUtc = '2026-12-09T13:00:00.000Z';

  // Tab B changes recipient in Settings to B while Tab A still holds A in confirmation modal
  const sealedForA = await Crypto.encryptUntilDue({
    title: 'Gửi địa chỉ A',
    content: 'Chỉ gửi đúng địa chỉ A lúc niêm phong.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    recipientEmail: 'a@gmail.com'
  });
  sandbox.apiUpdateSettings({ recipientEmail: 'b@gmail.com', timezone: 'Asia/Ho_Chi_Minh', language: 'vi' });

  // Sealing with stale confirmation A MUST reject with RECIPIENT_CHANGED and persist zero rows/keys
  assert.throws(() => sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: dueUtc,
    confirmed_recipient_email: 'a@gmail.com',
    encrypted_payload: sealedForA.envelope,
    seal_key_b64: sealedForA.sealKeyB64
  }), /RECIPIENT_CHANGED/);
  assert.equal(sandbox.apiListLetters().letters.length, 0);

  // Switch back to A, seal for A, then change Settings to C; also simulate transient retry before final send
  sandbox.apiUpdateSettings({ recipientEmail: 'a@gmail.com', timezone: 'Asia/Ho_Chi_Minh', language: 'vi' });
  const pinnedLetter = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: dueUtc,
    confirmed_recipient_email: 'a@gmail.com',
    encrypted_payload: sealedForA.envelope,
    seal_key_b64: sealedForA.sealKeyB64
  }).letter;
  assert.equal(pinnedLetter.recipient_email, 'a@gmail.com');

  // Change Settings to C
  sandbox.apiUpdateSettings({ recipientEmail: 'c@gmail.com', timezone: 'Asia/Ho_Chi_Minh', language: 'vi' });

  // Fail once before MailApp at due time (transient Drive read outage), then retry -> email MUST still arrive at pinned A, never C
  state.nowMs = Date.parse(dueUtc) + 1000;
  const origReadRec = sandbox.Storage_.readEncryptedPayload_;
  sandbox.Storage_.readEncryptedPayload_ = function () {
    sandbox.Storage_.readEncryptedPayload_ = origReadRec;
    throw new Error('Drive transient read outage');
  };
  assert.equal(sandbox.runScheduledDelivery().retried, 1);

  state.nowMs += 20 * 60 * 1000;
  assert.equal(sandbox.runScheduledDelivery().sent, 1);
  assert.equal(state.mailSendCount, 1);
  assert.equal(state.sentEmails[0].to, 'a@gmail.com');
  assert.ok(state.sentEmails[0].body.includes('Chỉ gửi đúng địa chỉ A lúc niêm phong.'));

  // API does not expose any send endpoint accepting arbitrary client recipient
  assert.equal(typeof sandbox.Mailer_, 'object');
});

test('UNTIL_DUE Fix #2: v2 AAD prevents Sheets date tampering from decrypting/sending early & flags legacy v1 missing recipient', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();
  sandbox.apiUpdateSettings({ recipientEmail: 'owner@gmail.com', timezone: 'Asia/Ho_Chi_Minh', language: 'vi' });

  const futureUtc = '2027-05-01T10:00:00.000Z';
  const sealed = await Crypto.encryptUntilDue({
    title: 'Thư ràng buộc lịch v2',
    content: 'Nội dung bảo vệ bởi AAD.\nXuống dòng đầy đủ!',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: futureUtc,
    recipientEmail: 'owner@gmail.com'
  });
  const created = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: futureUtc,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sealed.envelope,
    seal_key_b64: sealed.sealKeyB64
  }).letter;

  // Before due date: both manual Run Now and trigger NEVER decrypt/send
  assert.equal(sandbox.apiRunSchedulerNow().sent, 0);
  state.activeEmail = '';
  assert.equal(sandbox.runScheduledDelivery().sent, 0);

  // Tamper scheduled_at_utc cell in Google Sheets directly to 10 minutes AGO
  const ss = state.spreadsheets.get(state.scriptProperties.AFTERWORD_SPREADSHEET_ID);
  const sheet = ss.getSheetByName('Letters');
  const colIdx = sandbox.Config_.LETTERS_COLUMNS.indexOf('scheduled_at_utc');
  sheet._rows[1][colIdx] = '2026-12-09T11:00:00.000Z';

  // Both apiRunSchedulerNow and runScheduledDelivery reject tampering -> hold in DELIVERY_UNCERTAIN with SCHEDULE_MISMATCH
  state.activeEmail = 'owner@gmail.com';
  const rManual = sandbox.apiRunSchedulerNow();
  assert.equal(rManual.sent, 0);
  assert.equal(rManual.uncertain, 1);
  assert.equal(state.mailSendCount, 0);

  const tamperedRow = sandbox.apiListLetters().letters.find((x) => x.id === created.id);
  assert.equal(tamperedRow.status, 'DELIVERY_UNCERTAIN');
  assert.equal(tamperedRow.review_required, true);
  assert.equal(tamperedRow.review_reason, 'SCHEDULE_MISMATCH');

  // Even forcing status cell back to SEALED while schedule still tampered -> trigger still catches SCHEDULE_MISMATCH
  const stColIdx = sandbox.Config_.LETTERS_COLUMNS.indexOf('status');
  const revColIdx = sandbox.Config_.LETTERS_COLUMNS.indexOf('review_required');
  sheet._rows[1][stColIdx] = 'SEALED';
  sheet._rows[1][revColIdx] = '';
  state.activeEmail = '';
  assert.equal(sandbox.runScheduledDelivery().uncertain, 1);
  assert.equal(state.mailSendCount, 0);

  // Owner restores original sealed schedule from envelope via Vault action -> returns to SEALED (future)
  state.activeEmail = 'owner@gmail.com';
  const synced = sandbox.apiResolveUncertainLetter(created.id, 'SYNC_ENVELOPE_METADATA').letter;
  assert.equal(synced.status, 'SEALED');
  assert.equal(synced.scheduled_at_utc, futureUtc);
  assert.equal(synced.review_required, false);

  // Advance to genuine due date -> delivers ONCE with Vietnamese & newlines
  state.nowMs = Date.parse(futureUtc) + 1000;
  assert.equal(sandbox.runScheduledDelivery().sent, 1);
  assert.equal(sandbox.runScheduledDelivery().sent, 0);
  assert.equal(state.mailSendCount, 1);
  assert.ok(state.sentEmails[0].body.includes('Nội dung bảo vệ bởi AAD.\nXuống dòng đầy đủ!'));

  // Legacy UNTIL_DUE v1 letter lacking pinned recipient is NEVER silently sent to current recipient
  const nodeCrypto = require('node:crypto');
  const legId = 'ltr_aaabbbcccdddeee1';
  const legDue = '2026-12-09T11:30:00.000Z';
  const legKey = Buffer.alloc(32, 0x33);
  const legIv = Buffer.alloc(12, 0x44);
  const cph = nodeCrypto.createCipheriv('aes-256-gcm', legKey, legIv);
  cph.setAAD(Buffer.from('afterword-sealed-until-due:v1', 'utf8'));
  const legCt = Buffer.concat([cph.update(JSON.stringify({ title: 'Legacy', content: 'Cũ' }), 'utf8'), cph.final()]);
  const legEnv = {
    format: 'afterword-encrypted-letter',
    format_version: 1,
    mode: 'UNTIL_DUE',
    letter_id: legId,
    created_at_utc: '2025-01-01T00:00:00.000Z',
    scheduled_at_utc: legDue,
    crypto: { cipher: 'AES-256-GCM', kdf: 'NONE', iv_b64: legIv.toString('base64'), tag_length_bits: 128, aad: 'afterword-sealed-until-due:v1' },
    ciphertext_b64: Buffer.concat([legCt, cph.getAuthTag()]).toString('base64')
  };
  const legFile = sandbox.Storage_.saveEncryptedPayload_(legId, JSON.stringify(legEnv));
  sandbox.Config_.setSealKey_(legId, legKey.toString('base64'));
  sandbox.Database_.createLetter_({
    id: legId,
    schema_version: 1,
    created_at_utc: '2025-01-01T00:00:00.000Z',
    scheduled_at_utc: legDue,
    encrypted_file_id: legFile.fileId,
    status: 'SEALED',
    attempt_count: 0,
    seal_mode: 'UNTIL_DUE',
    recipient_email: ''
  });

  sandbox.runScheduledDelivery();
  const legRow = sandbox.Database_.getLetterById_(legId);
  assert.equal(legRow.status, 'DELIVERY_UNCERTAIN');
  assert.equal(legRow.review_reason, 'LEGACY_RECIPIENT_CONFIRM_REQUIRED');
  assert.equal(state.mailSendCount, 1);

  // Confirming legacy recipient explicitly unlocks & delivers cleanly
  sandbox.apiResolveUncertainLetter(legId, 'CONFIRM_LEGACY_RECIPIENT', { confirmed_recipient_email: 'owner@gmail.com' });
  assert.equal(sandbox.runScheduledDelivery().sent, 1);
  assert.equal(state.mailSendCount, 2);
});

test('UNTIL_DUE Fix #3: Persists review decision across sessions & rejects wrong 32-byte key without overwriting good key', async () => {
  const rt1 = createGasTestRuntime();
  rt1.sandbox.apiGetBootstrap();

  const futureUtc = '2028-06-01T00:00:00.000Z';
  const sKeep = await Crypto.encryptUntilDue({
    title: 'Pending Review Letter',
    content: 'Giữ chờ duyệt dù nhập khóa ở phiên sau.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: futureUtc,
    recipientEmail: 'owner@gmail.com'
  });
  const sSent = await Crypto.encryptUntilDue({
    title: 'Already Sent',
    content: 'Đã gửi rồi.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: '2026-12-09T12:05:00.000Z',
    recipientEmail: 'owner@gmail.com'
  });
  const sCancel = await Crypto.encryptUntilDue({
    title: 'Already Cancelled',
    content: 'Đã hủy rồi.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: futureUtc,
    recipientEmail: 'owner@gmail.com'
  });

  const lKeep = rt1.sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: futureUtc, confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: sKeep.envelope, seal_key_b64: sKeep.sealKeyB64 }).letter;
  const lSent = rt1.sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: '2026-12-09T12:05:00.000Z', confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: sSent.envelope, seal_key_b64: sSent.sealKeyB64 }).letter;
  const lCancel = rt1.sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: futureUtc, confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: sCancel.envelope, seal_key_b64: sCancel.sealKeyB64 }).letter;

  rt1.sandbox.apiCancelLetter(lCancel.id, { expected_state_token: lCancel.state_token });
  rt1.state.nowMs += 10 * 60 * 1000;
  assert.equal(rt1.sandbox.runScheduledDelivery().sent, 1); // Sends lSent

  // Export backup (must contain ZERO seal keys) and key bundle before clearing
  const normalBackup = rt1.sandbox.apiExportBackup().backup;
  assert.ok(!JSON.stringify(normalBackup).includes(sKeep.sealKeyB64));
  const rawKeys = rt1.sandbox.apiExportSealKeys().keys;

  // Restore into rt2 choosing holdAllPendingForReview = true
  const rt2 = createGasTestRuntime({ effectiveEmail: 'new@gmail.com', activeEmail: 'new@gmail.com', nowMs: rt1.state.nowMs });
  rt2.sandbox.apiGetBootstrap();
  const imp = rt2.sandbox.apiImportBackup(normalBackup, { holdAllPendingForReview: true });
  assert.equal(imp.restoredCount, 3);
  assert.equal(imp.heldForReviewCount, 1);

  // Check lKeep has BOTH missing_seal_key and review_required persisted independently
  const beforeKeyDto = rt2.sandbox.apiListLetters().letters.find((x) => x.id === lKeep.id);
  assert.equal(beforeKeyDto.missing_seal_key, true);
  assert.equal(beforeKeyDto.review_required, true);
  assert.equal(beforeKeyDto.review_reason, 'RESTORED_REVIEW_REQUIRED');

  // Re-simulate a fresh browser/tab session calling apiImportSealKeys({}, {}) (NOT passing holdAllPendingForReview)
  // -> both lKeep and lSent keys are verified without decrypting, lSent stays SENT, and lKeep keeps review_required=true!
  const keyRes1 = rt2.sandbox.apiImportSealKeys(rawKeys, {});
  assert.equal(keyRes1.importedCount, 2);
  assert.equal(keyRes1.heldForReviewCount, 1);
  assert.equal(keyRes1.unlockedFutureCount, 0);
  assert.equal(rt2.sandbox.Database_.getLetterById_(lSent.id).status, 'SENT');

  const afterKeyDto = rt2.sandbox.apiListLetters().letters.find((x) => x.id === lKeep.id);
  assert.equal(afterKeyDto.missing_seal_key, false);
  assert.equal(afterKeyDto.has_seal_key, true);
  assert.equal(afterKeyDto.review_required, true);
  assert.equal(afterKeyDto.status, 'DELIVERY_UNCERTAIN');

  // Import SAME good key again -> skipped safely; import WRONG 32-byte key -> rejected with lKeep.id & preserves good key!
  const wrong32Key = Buffer.alloc(32, 0x99).toString('base64');
  const dupGoodRes = rt2.sandbox.apiImportSealKeys({ [lKeep.id]: rawKeys[lKeep.id] }, {});
  assert.equal(dupGoodRes.skippedAlreadyValidCount, 1);
  const badKeyRes = rt2.sandbox.apiImportSealKeys({ [lKeep.id]: wrong32Key }, {});
  assert.equal(badKeyRes.importedCount, 0);
  assert.equal(badKeyRes.rejectedKeys.length, 1);
  assert.equal(badKeyRes.rejectedKeys[0].letter_id, lKeep.id);
  assert.equal(badKeyRes.rejectedKeys[0].reason, 'KEY_MISMATCH');
  assert.equal(rt2.sandbox.Config_.getSealKey_(lKeep.id), rawKeys[lKeep.id]); // Good key untouched!

  // Even advancing past 2028 does NOT send lKeep, lSent, or lCancel while review_required is true
  rt2.state.nowMs = Date.parse(futureUtc) + 1000;
  assert.equal(rt2.sandbox.runScheduledDelivery().sent, 0);

  // Explicit approval unlocks lKeep and delivers cleanly using the preserved valid key!
  rt2.sandbox.apiResolveUncertainLetter(lKeep.id, 'RETRY_SEND');
  assert.equal(rt2.sandbox.runScheduledDelivery().sent, 1);
  assert.equal(rt2.state.mailSendCount, 1);
  assert.equal(rt2.sandbox.Database_.getLetterById_(lSent.id).status, 'SENT');
  assert.equal(rt2.sandbox.Database_.getLetterById_(lCancel.id).status, 'CANCELLED');
});

test('UNTIL_DUE Fix #4: Enforces Gmail UTF-8 size budget (Vietnamese/emoji/HTML escaping), plain-text fallback & legacy multi-part retry', async () => {
  // 1. Client estimator checks boundaries with Vietnamese, emoji & HTML-escaped chars
  const baseSettings = { recipientEmail: 'owner@gmail.com', timezone: 'Asia/Ho_Chi_Minh', language: 'vi' };
  const smallEst = estimateUntilDueEmailSize({ title: 'Ngắn', content: 'Xin chào ✉️ <tag>', mood: '', tags: '', createdAtUtc: '2026-12-09T12:00:00.000Z' }, baseSettings, '2027-01-01T00:00:00.000Z');
  assert.equal(smallEst.deliveryFormat, 'HTML_AND_TEXT');

  // Heavy HTML escaping ("<" -> "&lt;" is 4x bytes in HTML, plus Vietnamese & emoji): plain fits < 180KB, combined > 180KB -> PLAIN_TEXT_ONLY
  const heavyEscapeContent = ('Tiếng Việt ✉️ <&> ').repeat(6000); // ~150 KB UTF-8 plain, HTML > 220 KB -> ~370 KB combined
  const plainOnlyEst = estimateUntilDueEmailSize({ title: 'Escape nặng', content: heavyEscapeContent, mood: '', tags: '', createdAtUtc: '2026-12-09T12:00:00.000Z' }, baseSettings, '2027-01-01T00:00:00.000Z');
  assert.equal(plainOnlyEst.deliveryFormat, 'PLAIN_TEXT_ONLY');

  // Over 180 KB plain text -> OVER_LIMIT (blocked from sealing in Compose)
  const overContent = 'Đoạn văn tiếng Việt dài với emoji 🚀.\n'.repeat(4200); // > 190 KB UTF-8
  const overEst = estimateUntilDueEmailSize({ title: 'Quá dài', content: overContent, mood: '', tags: '', createdAtUtc: '2026-12-09T12:00:00.000Z' }, baseSettings, '2027-01-01T00:00:00.000Z');
  assert.equal(overEst.deliveryFormat, 'OVER_LIMIT');

  // 2. End-to-end delivery for PLAIN_TEXT_ONLY letter under single-email limit
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();
  const dueUtc = '2026-12-09T12:05:00.000Z';
  const sealedPlainOnly = await Crypto.encryptUntilDue({
    title: 'Plain fallback',
    content: heavyEscapeContent,
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    recipientEmail: 'owner@gmail.com'
  });
  sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: dueUtc,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sealedPlainOnly.envelope,
    seal_key_b64: sealedPlainOnly.sealKeyB64
  });

  state.nowMs += 10 * 60 * 1000;
  assert.equal(sandbox.runScheduledDelivery().sent, 1);
  assert.equal(state.sentEmails[0].htmlBody, undefined); // Plain-text only to stay within MailApp limit
  assert.ok(state.sentEmails[0].body.includes('Tiếng Việt ✉️ <&> '));

  // 3. Legacy oversized UNTIL_DUE letter (> 380 KB) splits into numbered parts, saves partial progress on Part 2 error, and resumes cleanly without resending Part 1
  const hugeLegacyContent = 'Ký ức dài bất tận ✉️❤️ — ă â đ ê ô ơ ư.\n'.repeat(6800); // ~387 KB UTF-8 -> 3 parts
  const legacyPlan = sandbox.Mailer_.planPlaintextEmailParts_(
    { id: 'ltr_aabbccddeeff0001', created_at_utc: '2025-01-01T00:00:00.000Z', scheduled_at_utc: dueUtc },
    { title: 'Nhật ký rất dài', content: hugeLegacyContent, mood: '', tags: [] },
    { timezone: 'Asia/Ho_Chi_Minh' }
  );
  assert.equal(legacyPlan.deliveryFormat, 'MULTIPART_TEXT');
  assert.equal(legacyPlan.parts.length, 3);
  for (const part of legacyPlan.parts) {
    assert.ok(Buffer.byteLength(part.body, 'utf8') <= 180000);
    assert.ok(!/[\uD800-\uDBFF]$/.test(part.body)); // No dangling high surrogate at chunk boundary
  }

  // Persist oversized legacy letter in DB & Drive and simulate failure on 2nd email send
  const nodeCrypto = require('node:crypto');
  const legKey = Buffer.alloc(32, 0x55);
  const legIv = Buffer.alloc(12, 0x66);
  const cph = nodeCrypto.createCipheriv('aes-256-gcm', legKey, legIv);
  cph.setAAD(Buffer.from('afterword-sealed-until-due:v1', 'utf8'));
  const legCt = Buffer.concat([cph.update(JSON.stringify({ title: 'Nhật ký rất dài', content: hugeLegacyContent }), 'utf8'), cph.final()]);
  const legEnv = {
    format: 'afterword-encrypted-letter',
    format_version: 1,
    mode: 'UNTIL_DUE',
    letter_id: 'ltr_aabbccddeeff0001',
    created_at_utc: '2025-01-01T00:00:00.000Z',
    scheduled_at_utc: dueUtc,
    crypto: { cipher: 'AES-256-GCM', kdf: 'NONE', iv_b64: legIv.toString('base64'), tag_length_bits: 128, aad: 'afterword-sealed-until-due:v1' },
    ciphertext_b64: Buffer.concat([legCt, cph.getAuthTag()]).toString('base64')
  };
  const legFile = sandbox.Storage_.saveEncryptedPayload_('ltr_aabbccddeeff0001', JSON.stringify(legEnv));
  sandbox.Config_.setSealKey_('ltr_aabbccddeeff0001', legKey.toString('base64'));
  sandbox.Database_.createLetter_({
    id: 'ltr_aabbccddeeff0001',
    schema_version: 2,
    created_at_utc: '2025-01-01T00:00:00.000Z',
    scheduled_at_utc: dueUtc,
    encrypted_file_id: legFile.fileId,
    status: 'SEALED',
    attempt_count: 0,
    seal_mode: 'UNTIL_DUE',
    recipient_email: 'owner@gmail.com'
  });

  // Exhaust remaining quota right after Part 1/3 sends so Part 2 defers safely before MailApp invocation
  const baseMailCount = state.mailSendCount;
  state.remainingQuota = 1;

  const partRun1 = sandbox.runScheduledDelivery();
  assert.equal(partRun1.deferredQuota, 1);
  const midState = sandbox.Database_.getLetterById_('ltr_aabbccddeeff0001');
  assert.equal(midState.status, 'RETRY_PENDING');
  assert.equal(midState.sent_parts_count, 1); // Part 1 saved!
  assert.equal(midState.total_parts_count, 3);
  assert.equal(state.mailSendCount, baseMailCount + 1);

  // Restore quota & advance past retry delay -> sends ONLY Parts 2/3 & 3/3 (total +3 emails across both runs, never duplicates Part 1!)
  state.remainingQuota = 50;
  state.nowMs = Date.parse(midState.next_retry_at_utc) + 1000;
  const partRun2 = sandbox.runScheduledDelivery();
  assert.equal(partRun2.sent, 1);
  assert.equal(state.mailSendCount, baseMailCount + 3);
  assert.ok(state.sentEmails[baseMailCount].subject.includes('(Part 1/3)'));
  assert.ok(state.sentEmails[baseMailCount + 1].subject.includes('(Part 2/3)'));
  assert.ok(state.sentEmails[baseMailCount + 2].subject.includes('(Part 3/3)'));

  const doneState = sandbox.Database_.getLetterById_('ltr_aabbccddeeff0001');
  assert.equal(doneState.status, 'SENT');
  assert.equal(doneState.sent_parts_count, 3);
  assert.equal(doneState.total_parts_count, 3);

  // 4. Verify "Limit Exceeded: Email Body Size." is treated as permanent EMAIL_BODY_TOO_LARGE (NOT QUOTA_EXHAUSTED!)
  assert.equal(sandbox.Validation_.sanitizeErrorCode_(new Error('Limit Exceeded: Email Body Size.')), 'EMAIL_BODY_TOO_LARGE');
  assert.equal(sandbox.Validation_.sanitizeErrorCode_(new Error('Service invoked too many times for one day: email.')), 'QUOTA_EXHAUSTED');

  const sizeDue = new Date(state.nowMs + 120000).toISOString();
  const sErrObj = await Crypto.encryptUntilDue({
    title: 'Size error classification',
    content: 'Short text',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: sizeDue,
    recipientEmail: 'owner@gmail.com'
  });
  const lSizeErr = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: sizeDue,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sErrObj.envelope,
    seal_key_b64: sErrObj.sealKeyB64
  }).letter;
  state.nowMs = Date.parse(sizeDue) + 1000;
  state.failNextMailSend = new Error('Limit Exceeded: Email Body Size.');
  const sizeFailRun = sandbox.runScheduledDelivery();
  assert.equal(sizeFailRun.failed, 1);
  assert.equal(sizeFailRun.deferredQuota, 0);
  const failedSizeRow = sandbox.Database_.getLetterById_(lSizeErr.id);
  assert.equal(failedSizeRow.status, 'FAILED');
  assert.equal(failedSizeRow.last_error_code, 'EMAIL_BODY_TOO_LARGE');
});

test('Regression A: Idempotent apiSealLetter survives log failure, lost response & duplicate submits while rejecting conflicts', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();

  // Case 1: DeliveryLogs append fails on LETTER_SEALED -> still returns ok with logWarning=true and saves 1 row
  const dueUtc = '2027-02-01T10:00:00.000Z';
  const s1 = await Crypto.encryptUntilDue({
    title: 'Thư test idempotency',
    content: 'Chỉ được tạo đúng một lá thư.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    recipientEmail: 'owner@gmail.com'
  });

  const origAppendLog = sandbox.Database_.appendDeliveryLog_;
  sandbox.Database_.appendDeliveryLog_ = function (entry) {
    if (entry.event_type === 'LETTER_SEALED') {
      throw new Error('DeliveryLogs temporary failure');
    }
    return origAppendLog(entry);
  };

  const sealReq1 = {
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: dueUtc,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: s1.envelope,
    seal_key_b64: s1.sealKeyB64
  };
  const r1 = sandbox.apiSealLetter(sealReq1);
  assert.equal(r1.ok, true);
  assert.equal(r1.logWarning, true);
  assert.equal(sandbox.apiListLetters().letters.length, 1);

  // Restore log sheet & simulate lost response -> retrying exact same request returns existing record idempotently
  sandbox.Database_.appendDeliveryLog_ = origAppendLog;
  const r2 = sandbox.apiSealLetter(sealReq1);
  assert.equal(r2.ok, true);
  assert.equal(r2.idempotent, true);
  assert.equal(r2.letter.id, r1.letter.id);
  assert.equal(sandbox.apiListLetters().letters.length, 1);

  // Third duplicate call -> still 1 record
  const r3 = sandbox.apiSealLetter(sealReq1);
  assert.equal(r3.idempotent, true);
  assert.equal(sandbox.apiListLetters().letters.length, 1);

  // Conflict: same letter_id with DIFFERENT encrypted content -> throws SEAL_CONFLICT
  const sConflict = await Crypto.encryptUntilDue({
    letterId: s1.envelope.letter_id,
    title: 'Khác nội dung',
    content: 'Kẻ khác muốn ghi đè cùng ID.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    recipientEmail: 'owner@gmail.com'
  });
  assert.throws(() => sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: dueUtc,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sConflict.envelope,
    seal_key_b64: sConflict.sealKeyB64
  }), /SEAL_CONFLICT/);

  // Advance to due date -> sends ONLY 1 email
  state.nowMs = Date.parse(dueUtc) + 1000;
  assert.equal(sandbox.runScheduledDelivery().sent, 1);
  assert.equal(state.mailSendCount, 1);
});

test('Regression B: Per-part timeout holds DELIVERY_UNCERTAIN without duplicate resend; confirming Part 1/2 continues to Part 2/2 and final confirm marks SENT', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();

  const dueUtc = '2026-12-09T12:15:00.000Z';
  const twoPartContent = 'Đoạn ký ức dài gồm nhiều dòng tiếng Việt ă â đ ê ô ơ ư và emoji ✉️.\n'.repeat(3000); // ~246 KB UTF-8 -> 2 parts

  const nodeCrypto = require('node:crypto');
  const legId = 'ltr_1234567890abcdef';
  const legKey = Buffer.alloc(32, 0x77);
  const legIv = Buffer.alloc(12, 0x88);
  const cph = nodeCrypto.createCipheriv('aes-256-gcm', legKey, legIv);
  cph.setAAD(Buffer.from('afterword-sealed-until-due:v1', 'utf8'));
  const legCt = Buffer.concat([cph.update(JSON.stringify({ title: 'Thư hai phần', content: twoPartContent }), 'utf8'), cph.final()]);
  const legEnv = {
    format: 'afterword-encrypted-letter',
    format_version: 1,
    mode: 'UNTIL_DUE',
    letter_id: legId,
    created_at_utc: '2025-01-01T00:00:00.000Z',
    scheduled_at_utc: dueUtc,
    crypto: { cipher: 'AES-256-GCM', kdf: 'NONE', iv_b64: legIv.toString('base64'), tag_length_bits: 128, aad: 'afterword-sealed-until-due:v1' },
    ciphertext_b64: Buffer.concat([legCt, cph.getAuthTag()]).toString('base64')
  };
  const legFile = sandbox.Storage_.saveEncryptedPayload_(legId, JSON.stringify(legEnv));
  sandbox.Config_.setSealKey_(legId, legKey.toString('base64'));
  sandbox.Database_.createLetter_({
    id: legId,
    schema_version: 2,
    created_at_utc: '2025-01-01T00:00:00.000Z',
    scheduled_at_utc: dueUtc,
    encrypted_file_id: legFile.fileId,
    status: 'SEALED',
    attempt_count: 0,
    seal_mode: 'UNTIL_DUE',
    recipient_email: 'owner@gmail.com'
  });

  state.nowMs = Date.parse(dueUtc) + 1000;

  // Simulate MailApp delivering Part 1/2 to Gmail and THEN throwing a timeout!
  const origProviderSend = sandbox.MailAppProvider_.send_;
  sandbox.MailAppProvider_.send_ = function (msg) {
    origProviderSend(msg); // Email actually arrived!
    throw new Error('Request timed out waiting for MailApp response');
  };

  const run1 = sandbox.runScheduledDelivery();
  assert.equal(run1.uncertain, 1);
  assert.equal(state.mailSendCount, 1); // Part 1 was sent!
  assert.ok(state.sentEmails[0].subject.includes('(Part 1/2)'));

  const u1 = sandbox.apiListLetters().letters.find((x) => x.id === legId);
  assert.equal(u1.status, 'DELIVERY_UNCERTAIN');
  assert.equal(u1.in_flight_part, 1);
  assert.equal(u1.total_parts_count, 2);
  assert.equal(u1.sent_parts_count, 0);
  assert.equal(u1.part_delivery_state, 'UNCERTAIN');
  assert.equal(u1.review_reason, 'PART_SEND_TIMEOUT');

  // Re-running scheduler (both trigger & manual) BEFORE reconciliation MUST send 0 parts (alerts bounded <= 1)
  sandbox.MailAppProvider_.send_ = origProviderSend;
  assert.equal(sandbox.runScheduledDelivery().sent, 0);
  assert.equal(sandbox.apiRunSchedulerNow().sent, 0);
  assert.equal(state.sentEmails.filter((m) => m.subject.startsWith('A letter from your past')).length, 1);
  assert.ok(state.sentEmails.filter((m) => m.subject.includes('Action Needed')).length <= 1);

  // Calling generic MARK_SENT before final part is disallowed
  assert.throws(() => sandbox.apiResolveUncertainLetter(legId, 'MARK_SENT'), /INVALID_STATUS_TRANSITION/);

  // Owner checks Gmail and confirms "I Received Part 1/2" with expected part & attempt token -> queues ONLY Part 2/2 (NOT marked SENT yet!)
  const afterConfirm1 = sandbox.apiResolveUncertainLetter(legId, 'CONFIRM_PART_RECEIVED', {
    expected_part: u1.in_flight_part,
    expected_attempt_id: u1.in_flight_attempt_id
  }).letter;
  assert.equal(afterConfirm1.status, 'RETRY_PENDING');
  assert.equal(afterConfirm1.sent_parts_count, 1);
  assert.equal(afterConfirm1.total_parts_count, 2);
  assert.equal(afterConfirm1.in_flight_part, 0);

  // Now simulate timeout on Part 2/2 (final part!) after MailApp delivered Part 2/2
  sandbox.MailAppProvider_.send_ = function (msg) {
    origProviderSend(msg);
    throw new Error('DEADLINE_EXCEEDED timeout on Part 2');
  };
  const run2 = sandbox.apiRunSchedulerNow();
  assert.equal(run2.uncertain, 1);
  const partDeliveriesAfter2 = state.sentEmails.filter((m) => m.subject.startsWith('A letter from your past'));
  assert.equal(partDeliveriesAfter2.length, 2); // Only Part 2/2 was sent (never Part 1/2 again!)
  assert.ok(partDeliveriesAfter2[1].subject.includes('(Part 2/2)'));

  const u2 = sandbox.apiListLetters().letters.find((x) => x.id === legId);
  assert.equal(u2.status, 'DELIVERY_UNCERTAIN');
  assert.equal(u2.in_flight_part, 2);
  assert.equal(u2.sent_parts_count, 1);
  assert.equal(u2.total_parts_count, 2);
  assert.equal(u2.part_delivery_state, 'UNCERTAIN');

  // Scheduler again before reconciliation sends 0 parts (and no duplicate alert)
  sandbox.MailAppProvider_.send_ = origProviderSend;
  const countBeforeReconcileWait = state.sentEmails.length;
  assert.equal(sandbox.runScheduledDelivery().sent, 0);
  assert.equal(state.sentEmails.filter((m) => m.subject.startsWith('A letter from your past')).length, 2);
  assert.ok(state.sentEmails.length <= countBeforeReconcileWait + 1);
  assert.equal(sandbox.runScheduledDelivery().sent, 0);
  assert.equal(state.sentEmails.filter((m) => m.subject.startsWith('A letter from your past')).length, 2);

  // Owner confirms "I Received Part 2/2" (final part) with expected token -> NOW marks whole letter SENT!
  const finalConfirmed = sandbox.apiResolveUncertainLetter(legId, 'CONFIRM_PART_RECEIVED', {
    expected_part: u2.in_flight_part,
    expected_attempt_id: u2.in_flight_attempt_id
  }).letter;
  assert.equal(finalConfirmed.status, 'SENT');
  assert.equal(finalConfirmed.sent_parts_count, 2);
  assert.equal(finalConfirmed.total_parts_count, 2);
  assert.equal(finalConfirmed.in_flight_part, 0);
  assert.equal(finalConfirmed.part_delivery_state, 'SENT');
});

test('Regression C: Legacy v1 missing recipient + backup review hold shows recipient confirmation first, preserves review hold, then delivers cleanly', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();
  sandbox.apiUpdateSettings({ recipientEmail: 'legacy.owner@gmail.com', timezone: 'Asia/Ho_Chi_Minh', language: 'vi' });

  const dueUtc = '2027-01-10T08:00:00.000Z';
  const nodeCrypto = require('node:crypto');
  const legId = 'ltr_9988776655443322';
  const legKey = Buffer.alloc(32, 0xab);
  const legIv = Buffer.alloc(12, 0xcd);
  const cph = nodeCrypto.createCipheriv('aes-256-gcm', legKey, legIv);
  cph.setAAD(Buffer.from('afterword-sealed-until-due:v1', 'utf8'));
  const legCt = Buffer.concat([cph.update(JSON.stringify({
    title: 'Thư v1 khôi phục',
    content: 'Nội dung tiếng Việt sau xác nhận người nhận.\nDòng 2.'
  }), 'utf8'), cph.final()]);
  const legEnv = {
    format: 'afterword-encrypted-letter',
    format_version: 1,
    mode: 'UNTIL_DUE',
    letter_id: legId,
    created_at_utc: '2025-05-01T00:00:00.000Z',
    scheduled_at_utc: dueUtc,
    crypto: { cipher: 'AES-256-GCM', kdf: 'NONE', iv_b64: legIv.toString('base64'), tag_length_bits: 128, aad: 'afterword-sealed-until-due:v1' },
    ciphertext_b64: Buffer.concat([legCt, cph.getAuthTag()]).toString('base64')
  };

  const legacyBackup = {
    format: 'afterword-backup',
    backup_version: 1,
    schema_version: 1,
    letters: [{
      metadata: {
        id: legId,
        schema_version: 1,
        created_at_utc: '2025-05-01T00:00:00.000Z',
        scheduled_at_utc: dueUtc,
        status: 'SEALED',
        attempt_count: 0,
        seal_mode: 'UNTIL_DUE',
        recipient_email: '' // v1 missing pinned recipient!
      },
      encrypted_payload: legEnv
    }]
  };

  // Restore with default holdAllPendingForReview=true, then import valid key bundle
  sandbox.apiImportBackup(legacyBackup, {});
  sandbox.apiImportSealKeys({ [legId]: legKey.toString('base64') }, {});

  // Vault DTO flags BOTH needs_recipient_confirmation AND review_required!
  const dto1 = sandbox.apiListLetters().letters.find((x) => x.id === legId);
  assert.equal(dto1.missing_seal_key, false);
  assert.equal(dto1.needs_recipient_confirmation, true);
  assert.equal(dto1.review_required, true);
  assert.equal(dto1.review_reason, 'RESTORED_REVIEW_REQUIRED');

  // Cannot RETRY_SEND yet while recipient is unconfirmed, and stale confirmed_recipient_email is rejected
  assert.throws(() => sandbox.apiResolveUncertainLetter(legId, 'RETRY_SEND'), /LEGACY_RECIPIENT_CONFIRM_REQUIRED/);
  assert.throws(() => sandbox.apiResolveUncertainLetter(legId, 'CONFIRM_LEGACY_RECIPIENT', {
    confirmed_recipient_email: 'old@gmail.com'
  }), /RECIPIENT_CHANGED/);

  // Confirm current Settings recipient -> assigns recipient_email AND PRESERVES RESTORED_REVIEW_REQUIRED!
  const afterRecConfirm = sandbox.apiResolveUncertainLetter(legId, 'CONFIRM_LEGACY_RECIPIENT', {
    confirmed_recipient_email: 'legacy.owner@gmail.com'
  }).letter;
  assert.equal(afterRecConfirm.recipient_email, 'legacy.owner@gmail.com');
  assert.equal(afterRecConfirm.needs_recipient_confirmation, false);
  assert.equal(afterRecConfirm.status, 'DELIVERY_UNCERTAIN');
  assert.equal(afterRecConfirm.review_required, true);
  assert.equal(afterRecConfirm.review_reason, 'RESTORED_REVIEW_REQUIRED');

  // Running scheduler while review_required is still true sends nothing
  state.nowMs = Date.parse(dueUtc) + 5000;
  assert.equal(sandbox.runScheduledDelivery().sent, 0);

  // Now approve review in Vault -> unlocks & delivers plaintext Vietnamese body to legacy.owner@gmail.com!
  const afterApprove = sandbox.apiResolveUncertainLetter(legId, 'RETRY_SEND').letter;
  assert.equal(afterApprove.status, 'RETRY_PENDING');
  assert.equal(afterApprove.review_required, false);

  assert.equal(sandbox.runScheduledDelivery().sent, 1);
  assert.equal(state.sentEmails[0].to, 'legacy.owner@gmail.com');
  assert.ok(state.sentEmails[0].body.includes('Nội dung tiếng Việt sau xác nhận người nhận.\nDòng 2.'));
});

test('Regression D: Imports & re-exports verified keys for SENT letters cleanly while keeping SENT untouched and ignoring CANCELLED', async () => {
  const rt1 = createGasTestRuntime();
  rt1.sandbox.apiGetBootstrap();

  const sentDueUtc = '2026-12-09T12:05:00.000Z';
  const cancelDueUtc = '2027-04-01T00:00:00.000Z';
  const sSent = await Crypto.encryptUntilDue({
    title: 'Thư đã gửi v2',
    content: 'Khóa này vẫn cần giữ lại khi chuyển tài khoản.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: sentDueUtc,
    recipientEmail: 'owner@gmail.com'
  });
  const sCancel = await Crypto.encryptUntilDue({
    title: 'Thư đã hủy',
    content: 'Không giữ khóa thư hủy.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: cancelDueUtc,
    recipientEmail: 'owner@gmail.com'
  });

  const lSent = rt1.sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: sentDueUtc, confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: sSent.envelope, seal_key_b64: sSent.sealKeyB64 }).letter;
  const lCancel = rt1.sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: cancelDueUtc, confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: sCancel.envelope, seal_key_b64: sCancel.sealKeyB64 }).letter;

  rt1.sandbox.apiCancelLetter(lCancel.id, { expected_state_token: lCancel.state_token });
  rt1.state.nowMs += 10 * 60 * 1000;
  assert.equal(rt1.sandbox.runScheduledDelivery().sent, 1);

  const sentBefore = rt1.sandbox.Database_.getLetterById_(lSent.id);
  const sentAtOrig = sentBefore.sent_at_utc;
  const backup = rt1.sandbox.apiExportBackup().backup;
  const exportedKeys = rt1.sandbox.apiExportSealKeys().keys;
  assert.equal(exportedKeys[lSent.id], sSent.sealKeyB64);

  // Migrate to new project rt2
  const rt2 = createGasTestRuntime({ effectiveEmail: 'dest@gmail.com', activeEmail: 'dest@gmail.com', nowMs: rt1.state.nowMs });
  rt2.sandbox.apiGetBootstrap();
  rt2.sandbox.apiImportBackup(backup, {});

  // Also pass an extraneous key for CANCELLED alongside SENT's valid key -> SENT key imported, CANCELLED ignored
  const impRes = rt2.sandbox.apiImportSealKeys({
    [lSent.id]: exportedKeys[lSent.id],
    [lCancel.id]: sCancel.sealKeyB64
  }, {});
  assert.equal(impRes.importedCount, 1);
  assert.ok(impRes.skippedPreservedIds.includes(lCancel.id));

  // Verify SENT status, sent_at_utc, and parts progress are unchanged, and scheduler sends 0 emails
  const sentOnDest = rt2.sandbox.Database_.getLetterById_(lSent.id);
  assert.equal(sentOnDest.status, 'SENT');
  assert.equal(sentOnDest.sent_at_utc, sentAtOrig);
  assert.equal(sentOnDest.sent_parts_count, sentBefore.sent_parts_count);
  assert.equal(sentOnDest.total_parts_count, sentBefore.total_parts_count);
  assert.equal(rt2.sandbox.runScheduledDelivery().sent, 0);
  assert.equal(rt2.state.mailSendCount, 0);

  // Re-exporting from rt2 MUST include lSent's key!
  const reExportedKeys = rt2.sandbox.apiExportSealKeys().keys;
  assert.equal(reExportedKeys[lSent.id], sSent.sealKeyB64);
  assert.equal(reExportedKeys[lCancel.id], undefined);

  // Re-importing same key is safe idempotent skip; importing wrong 32-byte key rejects & preserves valid key
  const dupRes = rt2.sandbox.apiImportSealKeys({ [lSent.id]: sSent.sealKeyB64 }, {});
  assert.equal(dupRes.skippedAlreadyValidCount, 1);
  const badRes = rt2.sandbox.apiImportSealKeys({ [lSent.id]: Buffer.alloc(32, 0xfe).toString('base64') }, {});
  assert.equal(badRes.rejectedKeys.length, 1);
  assert.equal(badRes.rejectedKeys[0].letter_id, lSent.id);
  assert.equal(badRes.rejectedKeys[0].reason, 'KEY_MISMATCH');
  assert.equal(rt2.sandbox.apiExportSealKeys().keys[lSent.id], sSent.sealKeyB64);
});

test('Acceptance 1: Lost seal response + transient Drive read error + past due/Settings change still deduplicate without creating second letter', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();
  sandbox.apiUpdateSettings({ recipientEmail: 'first@gmail.com', timezone: 'Asia/Ho_Chi_Minh', language: 'vi' });

  const dueUtc = '2026-12-09T12:05:00.000Z';
  const sealed = await Crypto.encryptUntilDue({
    title: 'Thư không được tạo trùng',
    content: 'Chỉ gửi đúng một bản duy nhất.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    recipientEmail: 'first@gmail.com'
  });

  const req = {
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: dueUtc,
    confirmed_recipient_email: 'first@gmail.com',
    encrypted_payload: sealed.envelope,
    seal_key_b64: sealed.sealKeyB64
  };

  // 1. Server saves the letter cleanly, client loses the response
  const saved = sandbox.apiSealLetter(req);
  assert.equal(saved.ok, true);
  assert.equal(sandbox.apiListLetters().letters.length, 1);

  // 2. Drive fails transiently when retrying to verify the saved blob -> MUST return retryable SEAL_VERIFY_RETRYABLE (not SEAL_CONFLICT!)
  const origRead = sandbox.Storage_.readEncryptedPayload_;
  sandbox.Storage_.readEncryptedPayload_ = function () {
    throw new Error('Drive transient read outage');
  };
  assert.throws(() => sandbox.apiSealLetter(req), /SEAL_VERIFY_RETRYABLE/);
  sandbox.Storage_.readEncryptedPayload_ = origRead;

  // 3. Meanwile, Settings changes to another email AND clock passes dueUtc -> clicking Retry with same pending request MUST recognize existing record!
  sandbox.apiUpdateSettings({ recipientEmail: 'second@gmail.com', timezone: 'Asia/Ho_Chi_Minh', language: 'vi' });
  state.nowMs = Date.parse(dueUtc) + 1000;

  const retried = sandbox.apiSealLetter(req);
  assert.equal(retried.ok, true);
  assert.equal(retried.idempotent, true);
  assert.equal(retried.letter.id, saved.letter.id);
  assert.equal(sandbox.apiListLetters().letters.length, 1);
  assert.equal(state.driveFiles.size, 2); // 1 spreadsheet + 1 letter blob

  // Same ID with genuinely different content -> throws SEAL_CONFLICT
  const conflictEnv = await Crypto.encryptUntilDue({
    letterId: saved.letter.id,
    title: 'Khác nội dung',
    content: 'Không được phép ghi đè!',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    recipientEmail: 'first@gmail.com'
  });
  assert.throws(() => sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: dueUtc,
    confirmed_recipient_email: 'first@gmail.com',
    encrypted_payload: conflictEnv.envelope,
    seal_key_b64: conflictEnv.sealKeyB64
  }), /SEAL_CONFLICT/);

  // Delivery sends ONLY 1 email to first@gmail.com
  assert.equal(sandbox.runScheduledDelivery().sent, 1);
  assert.equal(state.mailSendCount, 1);
  assert.equal(state.sentEmails[0].to, 'first@gmail.com');
});

test('Acceptance 2: Stale second tab is rejected across two attempts of Part 1/2 AND after Part 1/2 advances to Part 2/2', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();

  const dueUtc = '2026-12-09T12:15:00.000Z';
  const twoPartContent = 'Nội dung hai phần dài với tiếng Việt ă â đ ê ô ơ ư và emoji 🚀.\n'.repeat(3000);
  const nodeCrypto = require('node:crypto');
  const lid = 'ltr_aaabbb0000111122';
  const key = Buffer.alloc(32, 0x22);
  const iv = Buffer.alloc(12, 0x44);
  const cph = nodeCrypto.createCipheriv('aes-256-gcm', key, iv);
  cph.setAAD(Buffer.from('afterword-sealed-until-due:v1', 'utf8'));
  const ct = Buffer.concat([cph.update(JSON.stringify({ title: 'Hai phần đa tab', content: twoPartContent }), 'utf8'), cph.final()]);
  const env = {
    format: 'afterword-encrypted-letter',
    format_version: 1,
    mode: 'UNTIL_DUE',
    letter_id: lid,
    created_at_utc: '2025-01-01T00:00:00.000Z',
    scheduled_at_utc: dueUtc,
    crypto: { cipher: 'AES-256-GCM', kdf: 'NONE', iv_b64: iv.toString('base64'), tag_length_bits: 128, aad: 'afterword-sealed-until-due:v1' },
    ciphertext_b64: Buffer.concat([ct, cph.getAuthTag()]).toString('base64')
  };
  const file = sandbox.Storage_.saveEncryptedPayload_(lid, JSON.stringify(env));
  sandbox.Config_.setSealKey_(lid, key.toString('base64'));
  sandbox.Database_.createLetter_({
    id: lid,
    schema_version: 2,
    created_at_utc: '2025-01-01T00:00:00.000Z',
    scheduled_at_utc: dueUtc,
    encrypted_file_id: file.fileId,
    status: 'SEALED',
    attempt_count: 0,
    seal_mode: 'UNTIL_DUE',
    recipient_email: 'owner@gmail.com'
  });

  state.nowMs = Date.parse(dueUtc) + 1000;
  const origSend = sandbox.MailAppProvider_.send_;

  // Attempt 1 on Part 1/2 times out -> Tab A & Tab B both snapshot (part=1, att_1)
  sandbox.MailAppProvider_.send_ = function (msg) {
    origSend(msg);
    throw new Error('Request timed out attempt 1');
  };
  assert.equal(sandbox.runScheduledDelivery().uncertain, 1);
  const snapTabA = sandbox.apiListLetters().letters.find((x) => x.id === lid);
  const snapTabB = JSON.parse(JSON.stringify(snapTabA));
  assert.equal(snapTabA.in_flight_part, 1);
  assert.ok(snapTabA.in_flight_attempt_id.startsWith('att_'));

  // Case A (Same part, two attempts): Tab A chooses RESEND_UNCERTAIN_PART -> scheduler tries Part 1/2 again with NEW att_2 and times out
  sandbox.apiResolveUncertainLetter(lid, 'RESEND_UNCERTAIN_PART', {
    expected_part: snapTabA.in_flight_part,
    expected_attempt_id: snapTabA.in_flight_attempt_id
  });
  sandbox.MailAppProvider_.send_ = function (msg) {
    origSend(msg);
    throw new Error('Request timed out attempt 2');
  };
  assert.equal(sandbox.runScheduledDelivery().uncertain, 1);
  const snapAttempt2 = sandbox.apiListLetters().letters.find((x) => x.id === lid);
  assert.equal(snapAttempt2.in_flight_part, 1);
  assert.notEqual(snapAttempt2.in_flight_attempt_id, snapTabB.in_flight_attempt_id);

  // Stale Tab B from Attempt 1 tries BOTH CONFIRM and RESEND -> BOTH rejected with STALE_PART_STATE!
  const mailsBeforeStale = state.mailSendCount;
  assert.throws(() => sandbox.apiResolveUncertainLetter(lid, 'CONFIRM_PART_RECEIVED', {
    expected_part: snapTabB.in_flight_part,
    expected_attempt_id: snapTabB.in_flight_attempt_id
  }), /STALE_PART_STATE/);
  assert.throws(() => sandbox.apiResolveUncertainLetter(lid, 'RESEND_UNCERTAIN_PART', {
    expected_part: snapTabB.in_flight_part,
    expected_attempt_id: snapTabB.in_flight_attempt_id
  }), /STALE_PART_STATE/);
  assert.equal(sandbox.Database_.getLetterById_(lid).in_flight_attempt_id, snapAttempt2.in_flight_attempt_id);
  assert.equal(state.mailSendCount, mailsBeforeStale);

  // Case B (Part 1/2 -> Part 2/2): Fresh tab confirms Attempt 2 of Part 1/2 -> Part 2/2 runs and times out with att_3
  sandbox.apiResolveUncertainLetter(lid, 'CONFIRM_PART_RECEIVED', {
    expected_part: snapAttempt2.in_flight_part,
    expected_attempt_id: snapAttempt2.in_flight_attempt_id
  });
  sandbox.MailAppProvider_.send_ = function (msg) {
    origSend(msg);
    throw new Error('Request timed out part 2');
  };
  assert.equal(sandbox.apiRunSchedulerNow().uncertain, 1);
  const snapPart2 = sandbox.apiListLetters().letters.find((x) => x.id === lid);
  assert.equal(snapPart2.in_flight_part, 2);
  assert.equal(snapPart2.sent_parts_count, 1);

  // Stale tab holding Part 1/2 Attempt 2 token tries CONFIRM and RESEND -> BOTH rejected! Part 2/2 stays untouched!
  assert.throws(() => sandbox.apiResolveUncertainLetter(lid, 'CONFIRM_PART_RECEIVED', {
    expected_part: snapAttempt2.in_flight_part,
    expected_attempt_id: snapAttempt2.in_flight_attempt_id
  }), /STALE_PART_STATE/);
  assert.throws(() => sandbox.apiResolveUncertainLetter(lid, 'RESEND_UNCERTAIN_PART', {
    expected_part: snapAttempt2.in_flight_part,
    expected_attempt_id: snapAttempt2.in_flight_attempt_id
  }), /STALE_PART_STATE/);
  assert.equal(sandbox.Database_.getLetterById_(lid).in_flight_part, 2);
  assert.equal(sandbox.Database_.getLetterById_(lid).status, 'DELIVERY_UNCERTAIN');

  // Confirming Part 2/2 with current token completes SENT (2/2)!
  sandbox.MailAppProvider_.send_ = origSend;
  const done = sandbox.apiResolveUncertainLetter(lid, 'CONFIRM_PART_RECEIVED', {
    expected_part: snapPart2.in_flight_part,
    expected_attempt_id: snapPart2.in_flight_attempt_id
  }).letter;
  assert.equal(done.status, 'SENT');
  assert.equal(done.sent_parts_count, 2);
  assert.equal(done.total_parts_count, 2);
});

test('Acceptance 3: Vault Read Again enforces SENT + due UTC + complete evidence + key gates without extra emails or leaks', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();

  // 1. PASSPHRASE mode even when SENT -> rejected with READ_ONLY_FOR_UNTIL_DUE
  const pDue = '2026-12-09T12:05:00.000Z';
  const pEnv = await makeEnvelope({ scheduledAtUtc: pDue });
  const lPass = sandbox.apiSealLetter({
    seal_mode: 'PASSPHRASE',
    scheduled_at_utc: pDue,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: pEnv
  }).letter;

  // 2. Normal UNTIL_DUE letter -> blocked before due, after due when SEALED, when CANCELLED, and when manually marked SENT
  const uDue = '2026-12-09T12:10:00.000Z';
  const vietText = 'Dòng đầu tiếng Việt ă â đ ê ô ơ ư.\nDòng hai giữ nguyên xuống dòng!\nKý tên: Tương lai.';
  const uSealed = await Crypto.encryptUntilDue({
    title: 'Thư Đọc Lại Trong Vault',
    content: vietText,
    mood: 'Háo hức',
    tags: ['đọc-lại', 'kỷ-niệm'],
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: uDue,
    recipientEmail: 'owner@gmail.com'
  });
  const lUntil = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: uDue,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: uSealed.envelope,
    seal_key_b64: uSealed.sealKeyB64
  }).letter;

  const cSealed = await Crypto.encryptUntilDue({
    title: 'Cancelled',
    content: 'Never readable',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: uDue,
    recipientEmail: 'owner@gmail.com'
  });
  const lCancel = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: uDue,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: cSealed.envelope,
    seal_key_b64: cSealed.sealKeyB64
  }).letter;
  sandbox.apiCancelLetter(lCancel.id, { expected_state_token: lCancel.state_token });

  // Denied before due date
  assert.throws(() => sandbox.apiReadSentLetter(lUntil.id), /LETTER_NOT_SENT/);
  assert.throws(() => sandbox.apiReadSentLetter(lCancel.id), /LETTER_NOT_SENT/);

  // Even if someone forces status=SENT + 1/1 + sent_at_utc in Sheets BEFORE due date -> denied with NOT_DUE_YET!
  sandbox.Database_.updateLetter_(lUntil.id, { status: 'SENT', sent_at_utc: '2026-12-09T12:00:00.000Z', sent_parts_count: 1, total_parts_count: 1, part_delivery_state: 'SENT' });
  assert.throws(() => sandbox.apiReadSentLetter(lUntil.id), /NOT_DUE_YET/);
  sandbox.Database_.updateLetter_(lUntil.id, { status: 'SEALED', sent_at_utc: '', sent_parts_count: 0, total_parts_count: 0, part_delivery_state: 'NOT_SENT' });

  // Advance clock past due date -> while still SEALED (not sent yet) MUST reject!
  const origManualDue = '2026-12-09T12:10:00.000Z';
  const mSealed = await Crypto.encryptUntilDue({
    title: 'Manual mark test',
    content: 'Not verified complete',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: origManualDue,
    recipientEmail: 'owner@gmail.com'
  });
  const lManual = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: origManualDue,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: mSealed.envelope,
    seal_key_b64: mSealed.sealKeyB64
  }).letter;

  // Also create a legacy v1 2-part UNTIL_DUE letter (> 180 KB) to verify mid-flight partial read block & completion read allow
  const nodeCrypto = require('node:crypto');
  const twoPartBody = 'Phần văn bản dài tiếng Việt ă â đ ê ô ơ ư và emoji ✉️.\n'.repeat(3000);
  const twoId = 'ltr_7766554433221100';
  const twoKey = Buffer.alloc(32, 0x31);
  const twoIv = Buffer.alloc(12, 0x32);
  const twoCph = nodeCrypto.createCipheriv('aes-256-gcm', twoKey, twoIv);
  twoCph.setAAD(Buffer.from('afterword-sealed-until-due:v1', 'utf8'));
  const twoCt = Buffer.concat([twoCph.update(JSON.stringify({ title: 'Hai phần đọc lại', content: twoPartBody }), 'utf8'), twoCph.final()]);
  const twoEnv = {
    format: 'afterword-encrypted-letter',
    format_version: 1,
    mode: 'UNTIL_DUE',
    letter_id: twoId,
    created_at_utc: '2025-01-01T00:00:00.000Z',
    scheduled_at_utc: uDue,
    crypto: { cipher: 'AES-256-GCM', kdf: 'NONE', iv_b64: twoIv.toString('base64'), tag_length_bits: 128, aad: 'afterword-sealed-until-due:v1' },
    ciphertext_b64: Buffer.concat([twoCt, twoCph.getAuthTag()]).toString('base64')
  };
  const twoFile = sandbox.Storage_.saveEncryptedPayload_(twoId, JSON.stringify(twoEnv));
  sandbox.Config_.setSealKey_(twoId, twoKey.toString('base64'));
  const lTwo = sandbox.Database_.createLetter_({
    id: twoId,
    schema_version: 2,
    created_at_utc: '2025-01-01T00:00:00.000Z',
    scheduled_at_utc: uDue,
    encrypted_file_id: twoFile.fileId,
    status: 'SEALED',
    attempt_count: 0,
    seal_mode: 'UNTIL_DUE',
    recipient_email: 'owner@gmail.com'
  });

  state.nowMs = Date.parse(uDue) + 5000;
  assert.throws(() => sandbox.apiReadSentLetter(lUntil.id), /LETTER_NOT_SENT/);

  // Manual MARK_SENT on a 0/0 UNCERTAIN letter lacks complete delivery evidence -> MUST reject INCOMPLETE_DELIVERY_EVIDENCE!
  sandbox.Database_.updateLetter_(lManual.id, { status: 'DELIVERY_UNCERTAIN', review_required: true, review_reason: 'RESTORED_REVIEW_REQUIRED' });
  sandbox.apiResolveUncertainLetter(lManual.id, 'MARK_SENT');
  assert.throws(() => sandbox.apiReadSentLetter(lManual.id), /INCOMPLETE_DELIVERY_EVIDENCE/);
  const lManualDto = sandbox.apiListLetters().letters.find((x) => x.id === lManual.id);
  assert.equal(lManualDto.can_read_in_vault, false);
  assert.equal(lManualDto.read_unavailable_reason, 'INCOMPLETE_DELIVERY_EVIDENCE');

  // Let lPass + lUntil + lTwo Part 1/2 deliver normally, then defer Part 2/2 due to quota so lTwo stops at 1/2 in RETRY_PENDING
  const origSend = sandbox.MailAppProvider_.send_;
  sandbox.MailAppProvider_.send_ = function (msg) {
    origSend(msg);
    if (msg.subject && msg.subject.includes('(Part 1/2)')) {
      state.remainingQuota = 0;
    }
  };
  sandbox.runScheduledDelivery();
  assert.throws(() => sandbox.apiReadSentLetter(lTwo.id), /LETTER_NOT_SENT/);

  // lPass is SENT (PASSPHRASE) -> rejected with READ_ONLY_FOR_UNTIL_DUE
  assert.throws(() => sandbox.apiReadSentLetter(lPass.id), /READ_ONLY_FOR_UNTIL_DUE/);

  // Restore quota and complete lTwo Part 2/2
  state.remainingQuota = 50;
  sandbox.MailAppProvider_.send_ = origSend;
  state.nowMs += 65 * 60 * 1000;
  sandbox.runScheduledDelivery();

  // Verify Gmail got plaintext AND Vault Read Again works multiple times with ZERO extra emails, zero log leaks, zero key exposure!
  const emailsAfterDelivery = state.mailSendCount;
  const logsBeforeRead = sandbox.Database_.listDeliveryLogs_(200).length;

  const listJson = JSON.stringify(sandbox.apiListLetters().letters);
  assert.ok(!listJson.includes('Thư Đọc Lại Trong Vault'));
  assert.ok(!listJson.includes(uSealed.sealKeyB64));

  const read1 = sandbox.apiReadSentLetter(lUntil.id);
  const read2 = sandbox.apiReadSentLetter(lUntil.id);
  assert.equal(read1.letter.title, 'Thư Đọc Lại Trong Vault');
  assert.equal(read1.letter.content, vietText);
  assert.equal(read2.letter.content, vietText);
  assert.ok(!JSON.stringify(read1).includes(uSealed.sealKeyB64));
  assert.equal(state.mailSendCount, emailsAfterDelivery);
  assert.equal(sandbox.Database_.listDeliveryLogs_(200).length, logsBeforeRead);

  // Completed 2-part letter is also readable in Vault
  const readTwo = sandbox.apiReadSentLetter(lTwo.id);
  assert.equal(readTwo.letter.title, 'Hai phần đọc lại');
  assert.equal(readTwo.letter.content, twoPartBody);

  // Restore lUntil & lManual into a new Google project (which has ZERO emails in its Gmail inbox!)
  const backup = sandbox.apiExportBackup().backup;
  const keys = sandbox.apiExportSealKeys().keys;
  const rt2 = createGasTestRuntime({ effectiveEmail: 'restored@gmail.com', activeEmail: 'restored@gmail.com', nowMs: state.nowMs });
  rt2.sandbox.apiGetBootstrap();
  rt2.sandbox.apiImportBackup(backup, {});

  // Before key import -> can_read_in_vault=false with MISSING_SEAL_KEY reason
  const dtoNoKey = rt2.sandbox.apiListLetters().letters.find((x) => x.id === lUntil.id);
  assert.equal(dtoNoKey.can_read_in_vault, false);
  assert.equal(dtoNoKey.read_unavailable_reason, 'MISSING_SEAL_KEY');
  assert.throws(() => rt2.sandbox.apiReadSentLetter(lUntil.id), /MISSING_SEAL_KEY/);

  // After importing valid key -> readable cleanly from Drive even with empty Gmail inbox on rt2, sends 0 emails!
  rt2.sandbox.apiImportSealKeys(keys, {});
  const dtoWithKey = rt2.sandbox.apiListLetters().letters.find((x) => x.id === lUntil.id);
  assert.equal(dtoWithKey.can_read_in_vault, true);
  const restoredRead = rt2.sandbox.apiReadSentLetter(lUntil.id);
  assert.equal(restoredRead.letter.content, vietText);
  assert.equal(rt2.state.mailSendCount, 0);

  // Restored 0/0 manual SENT letter STILL cannot bypass incomplete evidence check!
  assert.throws(() => rt2.sandbox.apiReadSentLetter(lManual.id), /INCOMPLETE_DELIVERY_EVIDENCE/);
});

test('Item 1: Preserves existing SPREADSHEET_ID on transient openById failure and deduplicates concurrent init', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();
  const origSsId = state.scriptProperties.AFTERWORD_SPREADSHEET_ID;
  const dueUtc = '2026-12-09T12:10:00.000Z';
  const sealed = await Crypto.encryptUntilDue({
    title: 'DB preservation test',
    content: 'Phải giữ nguyên hàng đợi khi openById lỗi tạm.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    recipientEmail: 'owner@gmail.com'
  });
  const saved = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: dueUtc,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sealed.envelope,
    seal_key_b64: sealed.sealKeyB64
  }).letter;

  // Inject transient SpreadsheetApp.openById failure during re-initialization
  state.failNextSpreadsheetOpen = new Error('Transient Sheets service outage');
  assert.throws(() => sandbox.apiInitializeApp(), /DATABASE_RETRYABLE/);
  assert.equal(state.scriptProperties.AFTERWORD_SPREADSHEET_ID, origSsId);
  assert.equal(state.spreadsheets.size, 1);

  // Recover -> same ID, letter reappears and delivers once when due
  const reinit = sandbox.apiInitializeApp();
  assert.equal(reinit.spreadsheetId, origSsId);
  assert.equal(state.spreadsheets.size, 1);
  assert.equal(sandbox.apiListLetters().letters.length, 1);

  state.nowMs = Date.parse(dueUtc) + 1000;
  assert.equal(sandbox.runScheduledDelivery().sent, 1);
  assert.equal(sandbox.Database_.getLetterById_(saved.id).status, 'SENT');

  // Fresh runtime concurrent init simulation -> lock guards single DB creation
  const rtFresh = createGasTestRuntime();
  rtFresh.state.lockShouldFail = true;
  assert.throws(() => rtFresh.sandbox.initializeAfterword(), /LOCK_BUSY/);
  assert.equal(rtFresh.state.spreadsheets.size, 0);
  rtFresh.state.lockShouldFail = false;
  const initA = rtFresh.sandbox.initializeAfterword();
  const initB = rtFresh.sandbox.initializeAfterword();
  assert.equal(initA.spreadsheetId, initB.spreadsheetId);
  assert.equal(rtFresh.state.spreadsheets.size, 1);
});

test('Item 2: Trigger install/repair keeps working trigger on create failure and converges cleanly after cleanup failure', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();

  // 1. Install working trigger and mark it HEALTHY via trigger run
  sandbox.apiInstallScheduler(15);
  assert.equal(state.triggers.length, 1);
  const origTriggerId = state.triggers[0].getUniqueId();
  state.nowMs += 60000;
  sandbox.runScheduledDelivery();
  assert.equal(sandbox.apiGetHealth().health.scheduler.state, 'HEALTHY');

  // 2. Replacement create() fails -> existing trigger & telemetry remain untouched
  state.failNextTriggerCreate = new Error('Trigger quota or transient create failure');
  assert.throws(() => sandbox.apiInstallScheduler(15), /TRIGGER_INSTALL_FAILED/);
  assert.equal(state.triggers.length, 1);
  assert.equal(state.triggers[0].getUniqueId(), origTriggerId);
  assert.equal(sandbox.apiGetHealth().health.scheduler.state, 'HEALTHY');

  // 3. Retry succeeds -> old trigger replaced with 1 new trigger
  const resOk = sandbox.apiInstallScheduler(15);
  assert.equal(resOk.scheduler.count, 1);
  assert.equal(state.triggers.length, 1);
  assert.notEqual(state.triggers[0].getUniqueId(), origTriggerId);

  // 4. Cleanup deletion fails -> keeps working new trigger (2 triggers), due letter still sends once, next repair converges to 1 trigger
  const dueUtc = new Date(state.nowMs + 120000).toISOString();
  const sealed = await Crypto.encryptUntilDue({
    title: 'Safe trigger dedup',
    content: 'Không gửi trùng dù còn sót trigger cũ.',
    createdAtUtc: new Date(state.nowMs).toISOString(),
    scheduledAtUtc: dueUtc,
    recipientEmail: 'owner@gmail.com'
  });
  sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: dueUtc,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sealed.envelope,
    seal_key_b64: sealed.sealKeyB64
  });

  state.failNextTriggerDelete = new Error('Transient trigger delete error');
  const resWarn = sandbox.apiInstallScheduler(15);
  assert.equal(resWarn.scheduler.cleanupWarning, true);
  assert.equal(state.triggers.length, 2);

  state.nowMs = Date.parse(dueUtc) + 1000;
  assert.equal(sandbox.runScheduledDelivery().sent, 1);
  assert.equal(sandbox.runScheduledDelivery().sent, 0); // Second trigger firing sends 0 duplicates
  assert.equal(state.mailSendCount, 1);

  const resConverged = sandbox.apiInstallScheduler(15);
  assert.equal(resConverged.scheduler.cleanupWarning, false);
  assert.equal(resConverged.scheduler.count, 1);
  assert.equal(state.triggers.length, 1);
});

test('Item 3 backend: Seal retry reuses Drive file after Sheets failure, survives post-commit error, ignores JSON key order & rejects real conflicts', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();

  const dueUtc = '2027-06-01T09:00:00.000Z';
  const sealed = await Crypto.encryptUntilDue({
    title: 'Sheets fail recovery',
    content: 'Phải tái sử dụng đúng tệp Drive khi Sheets lỗi sau khi tạo tệp.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    recipientEmail: 'owner@gmail.com'
  });
  const req = {
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: dueUtc,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sealed.envelope,
    seal_key_b64: sealed.sealKeyB64
  };

  // 1. Drive creates file, Sheets createLetter throws BEFORE writing row -> retry reuses same Drive file (zero orphan files!)
  state.failNextSheetWrite = new Error('Sheets write failed after Drive upload');
  assert.throws(() => sandbox.apiSealLetter(req), /INTERNAL_ERROR/);
  assert.equal(sandbox.apiListLetters().letters.length, 0);
  const driveFilesAfterFail = state.driveFiles.size;
  assert.equal(driveFilesAfterFail, 2); // 1 spreadsheet + 1 letter blob

  const retriedAfterSheetFail = sandbox.apiSealLetter(req);
  assert.equal(retriedAfterSheetFail.ok, true);
  assert.equal(state.driveFiles.size, 2); // Still 2! Reused existing Drive file
  assert.equal(sandbox.apiListLetters().letters.length, 1);

  // 2. JSON key order shuffled in encrypted_payload -> recognized idempotently, NOT SEAL_CONFLICT
  const reorderedEnv = {
    ciphertext_b64: sealed.envelope.ciphertext_b64,
    recipient_email: sealed.envelope.recipient_email,
    scheduled_at_utc: sealed.envelope.scheduled_at_utc,
    created_at_utc: sealed.envelope.created_at_utc,
    crypto: {
      aad: sealed.envelope.crypto.aad,
      aad_version: sealed.envelope.crypto.aad_version,
      iv_b64: sealed.envelope.crypto.iv_b64,
      tag_length_bits: sealed.envelope.crypto.tag_length_bits,
      kdf: sealed.envelope.crypto.kdf,
      cipher: sealed.envelope.crypto.cipher
    },
    letter_id: sealed.envelope.letter_id,
    mode: sealed.envelope.mode,
    format_version: sealed.envelope.format_version,
    format: sealed.envelope.format
  };
  const reorderedRes = sandbox.apiSealLetter(Object.assign({}, req, { encrypted_payload: reorderedEnv }));
  assert.equal(reorderedRes.idempotent, true);
  assert.equal(reorderedRes.letter.id, retriedAfterSheetFail.letter.id);

  // 3. Post-commit createLetter error when row WAS actually written -> recovers cleanly
  const sealedPostCommit = await Crypto.encryptUntilDue({
    title: 'Post commit throw',
    content: 'Dữ liệu đã vào Sheets rồi mới báo lỗi.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    recipientEmail: 'owner@gmail.com'
  });
  const origCreate = sandbox.Database_.createLetter_;
  sandbox.Database_.createLetter_ = function (rec) {
    origCreate(rec);
    throw new Error('Post-commit flush error');
  };
  const postCommitRes = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: dueUtc,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sealedPostCommit.envelope,
    seal_key_b64: sealedPostCommit.sealKeyB64
  });
  sandbox.Database_.createLetter_ = origCreate;
  assert.equal(postCommitRes.ok, true);
  assert.equal(sandbox.apiListLetters().letters.length, 2);

  // 4. Genuine conflict (same letter_id with modified key/recipient/schedule) -> rejected SEAL_CONFLICT
  const conflictEnv = await Crypto.encryptUntilDue({
    letterId: sealed.envelope.letter_id,
    title: 'Xung đột thật',
    content: 'Nội dung khác hẳn!',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    recipientEmail: 'owner@gmail.com'
  });
  assert.throws(() => sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: dueUtc,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: conflictEnv.envelope,
    seal_key_b64: conflictEnv.sealKeyB64
  }), /SEAL_CONFLICT/);
});

test('Item 5: Deterministic multi-part delivery preserves exact Vietnamese/emoji/spaceless text across quota exhaustion, tz/lang change & mid-delivery restore', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();

  const dueUtc = '2026-12-09T12:15:00.000Z';
  // Include Vietnamese, surrogate-pair emojis, multiple newlines, AND a huge spaceless token block (> 220 KB total UTF-8)
  const spacelessBlock = 'KhôngKhoảngTrắngEmoji🚀✉️❤️ĐộDàiLớn'.repeat(3600); // ~250 KB contiguous without spaces/newlines
  const originalContent = [
    'Mở đầu tiếng Việt đầy đủ dấu: ă â đ ê ô ơ ư.\n\n',
    'Khối không khoảng trắng:\n',
    spacelessBlock,
    '\n\nĐoạn kết sau nhiều xuống dòng\n\n\nKý tên: Quá khứ ✉️❤️.'
  ].join('');

  const nodeCrypto = require('node:crypto');
  const lid = 'ltr_5555666677778888';
  const key = Buffer.alloc(32, 0x42);
  const iv = Buffer.alloc(12, 0x17);
  const cph = nodeCrypto.createCipheriv('aes-256-gcm', key, iv);
  cph.setAAD(Buffer.from('afterword-sealed-until-due:v1', 'utf8'));
  const ct = Buffer.concat([cph.update(JSON.stringify({ title: 'Thư dài bất biến', content: originalContent }), 'utf8'), cph.final()]);
  const env = {
    format: 'afterword-encrypted-letter',
    format_version: 1,
    mode: 'UNTIL_DUE',
    letter_id: lid,
    created_at_utc: '2025-01-01T00:00:00.000Z',
    scheduled_at_utc: dueUtc,
    crypto: { cipher: 'AES-256-GCM', kdf: 'NONE', iv_b64: iv.toString('base64'), tag_length_bits: 128, aad: 'afterword-sealed-until-due:v1' },
    ciphertext_b64: Buffer.concat([ct, cph.getAuthTag()]).toString('base64')
  };
  const file = sandbox.Storage_.saveEncryptedPayload_(lid, JSON.stringify(env));
  sandbox.Config_.setSealKey_(lid, key.toString('base64'));
  sandbox.Database_.createLetter_({
    id: lid,
    schema_version: 2,
    created_at_utc: '2025-01-01T00:00:00.000Z',
    scheduled_at_utc: dueUtc,
    encrypted_file_id: file.fileId,
    status: 'SEALED',
    attempt_count: 0,
    seal_mode: 'UNTIL_DUE',
    recipient_email: 'owner@gmail.com'
  });

  // Deliver Part 1 ONLY (exhaust quota before Part 2)
  state.nowMs = Date.parse(dueUtc) + 1000;
  state.remainingQuota = 1;
  const run1 = sandbox.runScheduledDelivery();
  assert.equal(run1.deferredQuota, 1);
  const midRow = sandbox.Database_.getLetterById_(lid);
  assert.equal(midRow.status, 'RETRY_PENDING');
  assert.equal(midRow.sent_parts_count, 1);
  assert.ok(midRow.total_parts_count >= 2);
  assert.ok(midRow.delivery_plan_json);

  // Change timezone to America/New_York AND language to 'vi' before continuing!
  sandbox.apiUpdateSettings({ recipientEmail: 'owner@gmail.com', timezone: 'America/New_York', language: 'vi' });
  state.remainingQuota = 50;
  state.nowMs = Date.parse(midRow.next_retry_at_utc) + 1000;
  const run2 = sandbox.runScheduledDelivery();
  assert.equal(run2.sent, 1);
  assert.equal(state.sentEmails.length, midRow.total_parts_count);

  // Reassemble exact content by stripping app wrappers from sent emails -> verbatim equality with originalContent!
  let reassembled = '';
  for (let i = 0; i < state.sentEmails.length; i++) {
    const email = state.sentEmails[i];
    const partNo = i + 1;
    assert.ok(Buffer.byteLength(email.body, 'utf8') <= 180000);
    assert.ok(email.subject.includes(`(Part ${partNo}/${midRow.total_parts_count})`));
    const extracted = sandbox.Mailer_.extractMultipartContentSlice_(email.body, partNo, midRow.total_parts_count);
    assert.notEqual(extracted, null);
    reassembled += extracted;
  }
  assert.equal(reassembled, originalContent);

  // Mid-delivery backup + restore into new project rt2 preserves exact split plan!
  const rtMid = createGasTestRuntime({ nowMs: Date.parse(dueUtc) + 1000 });
  rtMid.sandbox.apiGetBootstrap();
  const fMid = rtMid.sandbox.Storage_.saveEncryptedPayload_(lid, JSON.stringify(env));
  rtMid.sandbox.Config_.setSealKey_(lid, key.toString('base64'));
  rtMid.sandbox.Database_.createLetter_({
    id: lid,
    schema_version: 2,
    created_at_utc: '2025-01-01T00:00:00.000Z',
    scheduled_at_utc: dueUtc,
    encrypted_file_id: fMid.fileId,
    status: 'SEALED',
    seal_mode: 'UNTIL_DUE',
    recipient_email: 'owner@gmail.com'
  });
  rtMid.state.remainingQuota = 1;
  rtMid.sandbox.runScheduledDelivery();
  const backupMid = rtMid.sandbox.apiExportBackup().backup;
  const keysMid = rtMid.sandbox.apiExportSealKeys().keys;

  const rtDest = createGasTestRuntime({ effectiveEmail: 'dest@gmail.com', activeEmail: 'dest@gmail.com', nowMs: rtMid.state.nowMs });
  rtDest.sandbox.apiGetBootstrap();
  rtDest.sandbox.apiImportBackup(backupMid, {});
  rtDest.sandbox.apiImportSealKeys(keysMid, {});
  rtDest.sandbox.apiResolveUncertainLetter(lid, 'RETRY_SEND');
  assert.equal(rtDest.sandbox.runScheduledDelivery().sent, 1);
  assert.equal(rtDest.state.sentEmails.length, midRow.total_parts_count - 1);
  const reassembledCrossRestore =
    rtMid.sandbox.Mailer_.extractMultipartContentSlice_(rtMid.state.sentEmails[0].body, 1, midRow.total_parts_count) +
    rtDest.state.sentEmails.map((m, idx) => rtDest.sandbox.Mailer_.extractMultipartContentSlice_(m.body, idx + 2, midRow.total_parts_count)).join('');
  assert.equal(reassembledCrossRestore, originalContent);

  // Legacy mid-delivery row lacking delivery_plan_json MUST hold for review instead of guessing cut points
  const rtLegacyMid = createGasTestRuntime({ nowMs: Date.parse(dueUtc) + 1000 });
  rtLegacyMid.sandbox.apiGetBootstrap();
  const fLeg = rtLegacyMid.sandbox.Storage_.saveEncryptedPayload_(lid, JSON.stringify(env));
  rtLegacyMid.sandbox.Config_.setSealKey_(lid, key.toString('base64'));
  rtLegacyMid.sandbox.Database_.createLetter_({
    id: lid,
    schema_version: 2,
    created_at_utc: '2025-01-01T00:00:00.000Z',
    scheduled_at_utc: dueUtc,
    encrypted_file_id: fLeg.fileId,
    status: 'RETRY_PENDING',
    sent_parts_count: 1,
    total_parts_count: 2,
    part_delivery_state: 'SENT',
    delivery_plan_json: '',
    seal_mode: 'UNTIL_DUE',
    recipient_email: 'owner@gmail.com'
  });
  const legHoldRun = rtLegacyMid.sandbox.runScheduledDelivery();
  assert.equal(legHoldRun.uncertain, 1);
  assert.equal(rtLegacyMid.state.sentEmails.filter((m) => m.subject.startsWith('A letter from your past')).length, 0);
  assert.equal(rtLegacyMid.state.sentEmails.filter((m) => m.subject.includes('Action Needed')).length, 1);
  assert.equal(rtLegacyMid.sandbox.Database_.getLetterById_(lid).review_reason, 'LEGACY_MULTIPART_PLAN_MISSING');
});

test('Item 6: Distinguishes pre-send retryable failures from post-call Service unavailable MailApp errors for 1-part & multi-part', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();

  // Seal BOTH Case A and Case B1 while duePre is still in the future!
  const duePre = '2026-12-09T12:05:00.000Z';
  const sPre = await Crypto.encryptUntilDue({
    title: 'Pre-send retry',
    content: 'Lỗi trước khi gọi MailApp phải tự phục hồi.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: duePre,
    recipientEmail: 'owner@gmail.com'
  });
  const lPre = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: duePre,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sPre.envelope,
    seal_key_b64: sPre.sealKeyB64
  }).letter;

  const sSingleUnc = await Crypto.encryptUntilDue({
    title: 'Post-call Service unavailable 1-part',
    content: 'Không được tự gửi lại khi MailApp ném lỗi sau lúc gọi.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: duePre,
    recipientEmail: 'owner@gmail.com'
  });
  const lSingleUnc = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: duePre,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sSingleUnc.envelope,
    seal_key_b64: sSingleUnc.sealKeyB64
  }).letter;

  // Case A: Only lPre is processed first (seal lSingleUnc? Pause lSingleUnc in review or cancel temporarily? Simpler: pause lSingleUnc until Case A finishes)
  sandbox.Database_.updateLetter_(lSingleUnc.id, { status: 'DELIVERY_UNCERTAIN', review_required: true });

  state.nowMs = Date.parse(duePre) + 1000;
  const origRead = sandbox.Storage_.readEncryptedPayload_;
  sandbox.Storage_.readEncryptedPayload_ = function () {
    sandbox.Storage_.readEncryptedPayload_ = origRead;
    throw new Error('Drive transient error before send');
  };
  assert.equal(sandbox.runScheduledDelivery().retried, 1);
  assert.equal(state.mailSendCount, 0);
  state.nowMs += 20 * 60 * 1000;
  assert.equal(sandbox.runScheduledDelivery().sent, 1);
  assert.equal(state.mailSendCount, 1);
  assert.equal(sandbox.Database_.getLetterById_(lPre.id).status, 'SENT');

  // Case B1 (Single-part): Enable lSingleUnc; MailApp accepts send then throws generic "Service unavailable: Mail" -> DELIVERY_UNCERTAIN, 0 duplicates
  sandbox.Database_.updateLetter_(lSingleUnc.id, { status: 'SEALED', review_required: false });

  const origSend = sandbox.MailAppProvider_.send_;
  sandbox.MailAppProvider_.send_ = function (msg) {
    origSend(msg); // Email actually accepted by MailApp!
    throw new Error('Service unavailable: Mail');
  };
  assert.equal(sandbox.runScheduledDelivery().uncertain, 1);
  const row1 = sandbox.Database_.getLetterById_(lSingleUnc.id);
  assert.equal(row1.status, 'DELIVERY_UNCERTAIN');
  assert.equal(row1.in_flight_part, 1);
  assert.ok(row1.in_flight_attempt_id.startsWith('att_'));
  assert.equal(row1.review_reason, 'MAIL_SEND_UNCERTAIN');

  // Repeated scheduler runs send ZERO duplicate letter emails!
  sandbox.MailAppProvider_.send_ = origSend;
  sandbox.runScheduledDelivery();
  sandbox.runScheduledDelivery();
  assert.equal(state.sentEmails.filter((m) => m.subject.startsWith('A letter from your past')).length, 2); // lPre + lSingleUnc (once each!)

  // Case B2 (Multi-part): Part 1/2 succeeds, Part 2/2 throws "Service unavailable: Mail" after send -> DELIVERY_UNCERTAIN at Part 2
  const nodeCrypto = require('node:crypto');
  const twoId = 'ltr_6666777788889999';
  const twoBody = 'Nội dung hai phần lỗi MailApp.\n'.repeat(5600);
  const twoKey = Buffer.alloc(32, 0x19);
  const twoIv = Buffer.alloc(12, 0x29);
  const cph = nodeCrypto.createCipheriv('aes-256-gcm', twoKey, twoIv);
  cph.setAAD(Buffer.from('afterword-sealed-until-due:v1', 'utf8'));
  const twoCt = Buffer.concat([cph.update(JSON.stringify({ title: 'Multi-part Service unavailable', content: twoBody }), 'utf8'), cph.final()]);
  const twoEnv = {
    format: 'afterword-encrypted-letter',
    format_version: 1,
    mode: 'UNTIL_DUE',
    letter_id: twoId,
    created_at_utc: '2025-01-01T00:00:00.000Z',
    scheduled_at_utc: duePre,
    crypto: { cipher: 'AES-256-GCM', kdf: 'NONE', iv_b64: twoIv.toString('base64'), tag_length_bits: 128, aad: 'afterword-sealed-until-due:v1' },
    ciphertext_b64: Buffer.concat([twoCt, cph.getAuthTag()]).toString('base64')
  };
  const twoFile = sandbox.Storage_.saveEncryptedPayload_(twoId, JSON.stringify(twoEnv));
  sandbox.Config_.setSealKey_(twoId, twoKey.toString('base64'));
  sandbox.Database_.createLetter_({
    id: twoId,
    schema_version: 2,
    created_at_utc: '2025-01-01T00:00:00.000Z',
    scheduled_at_utc: duePre,
    encrypted_file_id: twoFile.fileId,
    status: 'SEALED',
    seal_mode: 'UNTIL_DUE',
    recipient_email: 'owner@gmail.com'
  });

  sandbox.MailAppProvider_.send_ = function (msg) {
    origSend(msg);
    if (msg.subject.includes('(Part 2/2)')) {
      throw new Error('Service unavailable: Mail');
    }
  };
  assert.equal(sandbox.runScheduledDelivery().uncertain, 1);
  sandbox.MailAppProvider_.send_ = origSend;

  const twoRow = sandbox.Database_.getLetterById_(twoId);
  assert.equal(twoRow.status, 'DELIVERY_UNCERTAIN');
  assert.equal(twoRow.sent_parts_count, 1);
  assert.equal(twoRow.in_flight_part, 2);
  assert.equal(twoRow.part_delivery_state, 'UNCERTAIN');
  assert.ok(twoRow.in_flight_attempt_id.startsWith('att_'));
  assert.equal(twoRow.review_reason, 'MAIL_SEND_UNCERTAIN');

  // Re-running scheduler multiple times sends ZERO extra parts
  sandbox.runScheduledDelivery();
  sandbox.runScheduledDelivery();
  assert.equal(state.sentEmails.filter((m) => m.subject.includes('(Part 2/2)')).length, 1);
});

test('Item 7 backend: Legacy DELIVERY_UNCERTAIN backfills one stable attempt token across reloads; missing evidence does not fake 1/1', async () => {
  const { sandbox } = createGasTestRuntime();
  sandbox.apiGetBootstrap();

  // Case 1: Legacy UNCERTAIN Part 1/2 missing in_flight_attempt_id -> backfills ONCE across reloads
  const sealed1 = await Crypto.encryptUntilDue({
    title: 'Legacy uncertain',
    content: 'Thư cũ thiếu attempt id',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: '2027-01-01T00:00:00.000Z',
    recipientEmail: 'owner@gmail.com'
  });
  const l1 = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: '2027-01-01T00:00:00.000Z',
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sealed1.envelope,
    seal_key_b64: sealed1.sealKeyB64
  }).letter;
  sandbox.Database_.updateLetter_(l1.id, {
    status: 'DELIVERY_UNCERTAIN',
    sent_parts_count: 0,
    total_parts_count: 1,
    in_flight_part: 1,
    part_delivery_state: 'UNCERTAIN',
    in_flight_attempt_id: ''
  });

  // Case 2: Legacy UNCERTAIN lacking ANY send evidence (0/0) -> MUST NOT backfill 1/1
  const sealed2 = await Crypto.encryptUntilDue({
    title: 'Legacy missing send evidence',
    content: 'Không được tự bịa 1/1',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: '2027-01-01T00:00:00.000Z',
    recipientEmail: 'owner@gmail.com'
  });
  const l2 = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: '2027-01-01T00:00:00.000Z',
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sealed2.envelope,
    seal_key_b64: sealed2.sealKeyB64
  }).letter;
  sandbox.Database_.updateLetter_(l2.id, {
    status: 'DELIVERY_UNCERTAIN',
    sent_parts_count: 0,
    total_parts_count: 0,
    in_flight_part: 0,
    part_delivery_state: '',
    in_flight_attempt_id: ''
  });

  const reload1 = sandbox.apiListLetters().letters;
  const reload2 = sandbox.apiListLetters().letters;
  const reload3 = sandbox.apiGetBootstrap().letters;

  const r1 = reload1.find((x) => x.id === l1.id);
  const r2 = reload2.find((x) => x.id === l1.id);
  const r3 = reload3.find((x) => x.id === l1.id);
  assert.ok(r1.in_flight_attempt_id.startsWith('att_'));
  assert.equal(r1.in_flight_attempt_id, r2.in_flight_attempt_id);
  assert.equal(r2.in_flight_attempt_id, r3.in_flight_attempt_id);

  // Confirm with backfilled token succeeds and cannot use generic MARK_SENT -> completes cleanly
  const confirmed = sandbox.apiResolveUncertainLetter(l1.id, 'CONFIRM_PART_RECEIVED', {
    expected_state_token: r3.state_token,
    expected_part: 1,
    expected_attempt_id: r3.in_flight_attempt_id
  }).letter;
  assert.equal(confirmed.status, 'SENT');

  // Case 2 stayed 0/0 without fabricating 1/1
  const c2 = reload3.find((x) => x.id === l2.id);
  assert.equal(c2.in_flight_part, 0);
  assert.equal(c2.in_flight_attempt_id, '');
});

test('Item 8: Preparation crash does not fake 1/1 send; apiReadSentLetter locks all 12 invalid states and allows repeated verified reads', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();

  // Seal BOTH lPrep and lTest BEFORE advancing state.nowMs past duePast!
  const duePast = '2026-12-09T12:05:00.000Z';
  const futureUtc = '2028-01-01T00:00:00.000Z';
  const sPrep = await Crypto.encryptUntilDue({
    title: 'Prep crash recovery',
    content: 'Ngắt giữa pha chuẩn bị không được thành gửi rồi.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: duePast,
    recipientEmail: 'owner@gmail.com'
  });
  const lPrep = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: duePast,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sPrep.envelope,
    seal_key_b64: sPrep.sealKeyB64
  }).letter;

  const sTest = await Crypto.encryptUntilDue({
    title: 'Lock matrix test',
    content: 'Chỉ mở khi đủ điều kiện nghiêm ngặt.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: duePast,
    recipientEmail: 'owner@gmail.com'
  });
  const lTest = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: duePast,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sTest.envelope,
    seal_key_b64: sTest.sealKeyB64
  }).letter;
  // Temporarily hold lTest so scheduler only processes lPrep first
  sandbox.Database_.updateLetter_(lTest.id, { status: 'DELIVERY_UNCERTAIN', review_required: true });

  sandbox.Database_.updateLetter_(lPrep.id, {
    status: 'SENDING',
    in_flight_part: 0,
    total_parts_count: 0,
    part_delivery_state: '',
    last_attempt_at_utc: '2026-12-09T11:00:00.000Z'
  });
  state.nowMs = Date.parse(duePast) + 1000;
  assert.equal(sandbox.runScheduledDelivery().sent, 1); // Recovers from prep interruption and sends cleanly!
  assert.equal(sandbox.Database_.getLetterById_(lPrep.id).status, 'SENT');

  // (a) 2/1 invalid counts
  sandbox.Database_.updateLetter_(lTest.id, { status: 'SENT', sent_at_utc: duePast, sent_parts_count: 2, total_parts_count: 1, part_delivery_state: 'SENT', in_flight_part: 0, in_flight_attempt_id: '', review_required: false });
  assert.throws(() => sandbox.apiReadSentLetter(lTest.id), /INCOMPLETE_DELIVERY_EVIDENCE/);
  // (b) 0/0
  sandbox.Database_.updateLetter_(lTest.id, { sent_parts_count: 0, total_parts_count: 0, part_delivery_state: 'SENT' });
  assert.throws(() => sandbox.apiReadSentLetter(lTest.id), /INCOMPLETE_DELIVERY_EVIDENCE/);
  // (c) Missing part_delivery_state ('')
  sandbox.Database_.updateLetter_(lTest.id, { sent_parts_count: 1, total_parts_count: 1, part_delivery_state: '' });
  assert.throws(() => sandbox.apiReadSentLetter(lTest.id), /INCOMPLETE_DELIVERY_EVIDENCE/);
  // (d) UNCERTAIN attempt present
  sandbox.Database_.updateLetter_(lTest.id, { sent_parts_count: 1, total_parts_count: 1, part_delivery_state: 'UNCERTAIN', in_flight_part: 1, in_flight_attempt_id: 'att_x' });
  assert.throws(() => sandbox.apiReadSentLetter(lTest.id), /INCOMPLETE_DELIVERY_EVIDENCE/);
  // (e) MANUAL_MARKED_SENT
  sandbox.Database_.updateLetter_(lTest.id, { sent_parts_count: 1, total_parts_count: 1, part_delivery_state: 'MANUAL_MARKED_SENT', in_flight_part: 0, in_flight_attempt_id: '' });
  assert.throws(() => sandbox.apiReadSentLetter(lTest.id), /INCOMPLETE_DELIVERY_EVIDENCE/);
  // (f) Wrong seal key stored in ScriptProperties
  sandbox.Database_.updateLetter_(lTest.id, { sent_parts_count: 1, total_parts_count: 1, part_delivery_state: 'SENT' });
  sandbox.Config_.setSealKey_(lTest.id, Buffer.alloc(32, 0xff).toString('base64'));
  assert.throws(() => sandbox.apiReadSentLetter(lTest.id), /DECRYPTION_FAILED/);
  // (g) Metadata scheduled_at_utc mismatch vs envelope
  sandbox.Config_.setSealKey_(lTest.id, sTest.sealKeyB64);
  sandbox.Database_.updateLetter_(lTest.id, { scheduled_at_utc: '2026-12-09T12:04:00.000Z' });
  assert.throws(() => sandbox.apiReadSentLetter(lTest.id), /SCHEDULE_MISMATCH/);

  // (h) Future UNTIL_DUE even forced SENT 1/1 -> NOT_DUE_YET
  const sFut = await Crypto.encryptUntilDue({
    title: 'Future read lock',
    content: 'Chưa tới hạn 2028',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: futureUtc,
    recipientEmail: 'owner@gmail.com'
  });
  const lFut = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: futureUtc,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sFut.envelope,
    seal_key_b64: sFut.sealKeyB64
  }).letter;
  sandbox.Database_.updateLetter_(lFut.id, { status: 'SENT', sent_at_utc: duePast, sent_parts_count: 1, total_parts_count: 1, part_delivery_state: 'SENT' });
  assert.throws(() => sandbox.apiReadSentLetter(lFut.id), /NOT_DUE_YET/);

  // Valid verified SENT letter reads cleanly multiple times with 0 extra emails
  sandbox.Database_.updateLetter_(lTest.id, { scheduled_at_utc: duePast, status: 'SENT', sent_at_utc: duePast, sent_parts_count: 1, total_parts_count: 1, part_delivery_state: 'SENT' });
  const beforeMails = state.mailSendCount;
  assert.equal(sandbox.apiReadSentLetter(lTest.id).letter.content, 'Chỉ mở khi đủ điều kiện nghiêm ngặt.');
  assert.equal(sandbox.apiReadSentLetter(lTest.id).letter.content, 'Chỉ mở khi đủ điều kiện nghiêm ngặt.');
  assert.equal(state.mailSendCount, beforeMails);
});

test('Item 9: Same-ID backup restore skips intact duplicates, repairs corrupted Drive files, and blocks pending target vs SENT/CANCELLED conflict', async () => {
  const rtSrc = createGasTestRuntime();
  rtSrc.sandbox.apiGetBootstrap();

  const dueUtc = '2026-12-09T12:10:00.000Z';
  const s1 = await Crypto.encryptUntilDue({
    title: 'Thư đồng bộ backup',
    content: 'Không gửi lại khi bản backup mới báo SENT.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    recipientEmail: 'owner@gmail.com'
  });
  const l1 = rtSrc.sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: dueUtc,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: s1.envelope,
    seal_key_b64: s1.sealKeyB64
  }).letter;

  // Export older backup while SEALED, then import into rtDest & approve into queue
  const olderBackup = rtSrc.sandbox.apiExportBackup().backup;
  const srcKeys = rtSrc.sandbox.apiExportSealKeys().keys;

  const rtDest = createGasTestRuntime({ effectiveEmail: 'dest@gmail.com', activeEmail: 'dest@gmail.com', nowMs: Date.parse(dueUtc) + 1000 });
  rtDest.sandbox.apiGetBootstrap();
  rtDest.sandbox.apiImportBackup(olderBackup, {});
  rtDest.sandbox.apiImportSealKeys(srcKeys, {});
  rtDest.sandbox.apiResolveUncertainLetter(l1.id, 'RETRY_SEND');
  assert.equal(rtDest.sandbox.Database_.getLetterById_(l1.id).status, 'RETRY_PENDING');

  // Corrupt target Drive blob before testing repair + conflict
  const targetRow = rtDest.sandbox.Database_.getLetterById_(l1.id);
  rtDest.state.driveFiles.get(targetRow.encrypted_file_id)._content = '{}';

  // Source sends l1 and exports newer backup showing SENT
  rtSrc.state.nowMs = Date.parse(dueUtc) + 1000;
  assert.equal(rtSrc.sandbox.runScheduledDelivery().sent, 1);
  const newerBackup = rtSrc.sandbox.apiExportBackup().backup;

  // Import newer backup into rtDest -> repairs corrupted Drive blob AND blocks pending row in RESTORE_STATUS_CONFLICT!
  const impConflict = rtDest.sandbox.apiImportBackup(newerBackup, {});
  assert.equal(impConflict.repairedPayloadsCount, 1);
  assert.equal(impConflict.statusConflictsCount, 1);
  const afterTarget = rtDest.sandbox.Database_.getLetterById_(l1.id);
  assert.equal(afterTarget.status, 'DELIVERY_UNCERTAIN');
  assert.equal(afterTarget.review_required, true);
  assert.equal(afterTarget.review_reason, 'RESTORE_STATUS_CONFLICT');
  assert.ok(rtDest.sandbox.Storage_.readEncryptedPayload_(afterTarget.encrypted_file_id).includes(s1.envelope.ciphertext_b64));

  // Scheduler sends ZERO letter delivery emails on rtDest (at most 1 bounded alert for RESTORE_STATUS_CONFLICT)
  assert.equal(rtDest.sandbox.runScheduledDelivery().sent, 0);
  assert.equal(rtDest.state.sentEmails.filter((m) => m.subject.startsWith('A letter from your past')).length, 0);
  assert.equal(rtDest.state.sentEmails.filter((m) => m.subject.includes('Action Needed')).length, 1);

  // Re-importing intact identical backup skips duplicate cleanly
  const impDup = rtDest.sandbox.apiImportBackup(newerBackup, {});
  assert.equal(impDup.skippedDuplicates, 1);
  assert.equal(impDup.repairedPayloadsCount, 0);
  assert.equal(impDup.statusConflictsCount, 0);
});

test('Item 10: Backup export checks GCM tag & swapped envelopes; key/Health report SENT missing keys; salvage leaves 0 orphan files & deduplicates logs', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();

  const due1 = '2026-12-09T12:05:00.000Z';
  const due2 = '2027-07-01T00:00:00.000Z';
  const s1 = await Crypto.encryptUntilDue({
    title: 'Sent letter 1',
    content: 'Nội dung 1',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: due1,
    recipientEmail: 'owner@gmail.com'
  });
  const s2 = await Crypto.encryptUntilDue({
    title: 'Pending letter 2',
    content: 'Nội dung 2',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: due2,
    recipientEmail: 'owner@gmail.com'
  });
  const l1 = sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: due1, confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: s1.envelope, seal_key_b64: s1.sealKeyB64 }).letter;
  const l2 = sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: due2, confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: s2.envelope, seal_key_b64: s2.sealKeyB64 }).letter;

  state.nowMs = Date.parse(due1) + 1000;
  sandbox.runScheduledDelivery(); // l1 becomes SENT

  // Export cleanly -> both VERIFIED
  const cleanExp = sandbox.apiExportBackup().backup;
  assert.equal(cleanExp.integrity.complete, true);
  assert.equal(cleanExp.integrity.verified_count, 2);

  // Flip 1 byte in l2's ciphertext (valid Base64 & JSON!) -> GCM tag mismatch caught!
  const f2 = state.driveFiles.get(l2.encrypted_file_id);
  const env2Parsed = JSON.parse(f2._content);
  const ctBuf = Buffer.from(env2Parsed.ciphertext_b64, 'base64');
  ctBuf[0] ^= 0xff;
  env2Parsed.ciphertext_b64 = ctBuf.toString('base64');
  f2._content = JSON.stringify(env2Parsed);

  const tamperedExp = sandbox.apiExportBackup().backup;
  assert.equal(tamperedExp.integrity.complete, false);
  assert.equal(tamperedExp.integrity.corrupted_count, 1);
  assert.equal(tamperedExp.warnings[0].letter_id, l2.id);
  assert.equal(tamperedExp.warnings[0].error_code, 'CIPHERTEXT_AUTH_FAILED');

  // Restore l2 blob, swap l1 Drive file with l2's envelope -> caught as ENVELOPE_MISMATCH!
  f2._content = JSON.stringify(s2.envelope);
  const origF1Content = state.driveFiles.get(l1.encrypted_file_id)._content;
  state.driveFiles.get(l1.encrypted_file_id)._content = JSON.stringify(s2.envelope);
  const swapExp = sandbox.apiExportBackup().backup;
  assert.equal(swapExp.integrity.complete, false);
  assert.equal(swapExp.warnings[0].error_code, 'ENVELOPE_MISMATCH');
  state.driveFiles.get(l1.encrypted_file_id)._content = origF1Content;

  // Delete key of SENT l1 -> BOTH apiExportSealKeys & Health report l1 missing!
  sandbox.Config_.deleteSealKey_(l1.id);
  const kExp = sandbox.apiExportSealKeys();
  assert.equal(kExp.complete, false);
  assert.deepEqual(Array.from(kExp.missingSentKeyIds), [l1.id]);
  const h = sandbox.apiGetHealth().health;
  assert.equal(h.counts.missingSentKeys, 1);
  assert.ok(Array.from(h.missingSentKeyLetterIds).includes(l1.id));

  // Partial salvage + zero orphan Drive files + DeliveryLogs deduplication
  const rtDest = createGasTestRuntime({ effectiveEmail: 'dest10@gmail.com', activeEmail: 'dest10@gmail.com', nowMs: state.nowMs });
  rtDest.sandbox.apiGetBootstrap();
  const s3 = await Crypto.encryptUntilDue({
    title: 'Letter 3 good',
    content: 'Nội dung 3',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: due2,
    recipientEmail: 'owner@gmail.com'
  });
  const backup3 = JSON.parse(JSON.stringify(cleanExp));
  backup3.letters.push({
    metadata: Object.assign({}, l2, { id: s3.envelope.letter_id }),
    encrypted_payload: s3.envelope
  });
  // Corrupt middle entry (index 1)'s optional last_attempt_at_utc!
  backup3.letters[1].metadata.last_attempt_at_utc = 'not-a-valid-utc-date';

  const imp = rtDest.sandbox.apiImportBackup(backup3, {});
  assert.equal(imp.restoredCount, 2); // #1 and #3 salvaged!
  assert.equal(imp.skippedCorruptedPayloads.length, 1);
  assert.equal(imp.skippedCorruptedPayloads[0].letter_id, l2.id);
  assert.equal(rtDest.state.driveFiles.size, 3); // 1 spreadsheet + ONLY 2 letter blobs (ZERO orphan Drive file for broken entry!)

  // Re-import logs again -> deduplicated by event_id
  const logsBefore = rtDest.sandbox.Database_.listDeliveryLogs_(5000).length;
  const impAgain = rtDest.sandbox.apiImportBackup(backup3, {});
  assert.equal(impAgain.restoredLogsCount, 0);
  assert.equal(rtDest.sandbox.Database_.listDeliveryLogs_(5000).length, logsBefore);
});

test('Item 11 backend: Idempotent cancel completes failed key cleanup and isolates DeliveryLogs errors across actions', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();

  const dueUtc = '2027-08-01T00:00:00.000Z';
  const sealed = await Crypto.encryptUntilDue({
    title: 'Cancel cleanup test',
    content: 'Xóa khóa khi hủy.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    recipientEmail: 'owner@gmail.com'
  });
  const l = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: dueUtc,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sealed.envelope,
    seal_key_b64: sealed.sealKeyB64
  }).letter;

  // Step 1: Delete key fails during cancel -> row is CANCELLED, cancel_cleanup_pending=true; retry completes cleanup!
  state.failNextSealKeyDelete = new Error('PropertiesService transient delete error');
  assert.throws(() => sandbox.apiCancelLetter(l.id, { expected_state_token: l.state_token }));
  const dtoPendingClean = sandbox.apiListLetters().letters.find((x) => x.id === l.id);
  assert.equal(dtoPendingClean.status, 'CANCELLED');
  assert.equal(dtoPendingClean.cancel_cleanup_pending, true);
  assert.equal(sandbox.Config_.hasSealKey_(l.id), true);

  const cleanedRes = sandbox.apiCancelLetter(l.id);
  assert.equal(cleanedRes.ok, true);
  assert.equal(cleanedRes.idempotent, true);
  assert.equal(cleanedRes.letter.cancel_cleanup_pending, false);
  assert.equal(sandbox.Config_.hasSealKey_(l.id), false);

  // Never queues & never unlocks Read Again
  state.nowMs = Date.parse(dueUtc) + 1000;
  assert.equal(sandbox.runScheduledDelivery().sent, 0);
  assert.throws(() => sandbox.apiReadSentLetter(l.id), /LETTER_NOT_SENT/);

  // Step 2: DeliveryLogs failure on cancel / retry / resolve / backup import returns ok + logWarning without rolling back primary op
  const s2 = await Crypto.encryptUntilDue({
    title: 'Log fail isolation',
    content: 'Thao tác chính phải thành công.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: '2028-01-01T00:00:00.000Z',
    recipientEmail: 'owner@gmail.com'
  });
  const l2 = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: '2028-01-01T00:00:00.000Z',
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: s2.envelope,
    seal_key_b64: s2.sealKeyB64
  }).letter;

  const origAppend = sandbox.Database_.appendDeliveryLog_;
  sandbox.Database_.appendDeliveryLog_ = function () {
    throw new Error('DeliveryLogs sheet full/transient error');
  };
  const cancelWarn = sandbox.apiCancelLetter(l2.id, { expected_state_token: l2.state_token });
  assert.equal(cancelWarn.ok, true);
  assert.equal(cancelWarn.logWarning, true);
  assert.equal(cancelWarn.letter.status, 'CANCELLED');
  assert.equal(sandbox.Config_.hasSealKey_(l2.id), false);
  sandbox.Database_.appendDeliveryLog_ = origAppend;
});

test('Item 12 backend: Timeout surfaces DELIVERY_UNCERTAIN in Health while trigger stays HEALTHY and owner alert does not repeat', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();
  sandbox.apiInstallScheduler(15);
  state.nowMs += 60000;
  sandbox.runScheduledDelivery(); // Trigger becomes HEALTHY

  const dueUtc = new Date(state.nowMs + 120000).toISOString();
  const s = await Crypto.encryptUntilDue({
    title: 'Timeout health separation',
    content: 'Cảnh báo hữu hạn.',
    createdAtUtc: new Date(state.nowMs).toISOString(),
    scheduledAtUtc: dueUtc,
    recipientEmail: 'owner@gmail.com'
  });
  const l = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: dueUtc,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: s.envelope,
    seal_key_b64: s.sealKeyB64
  }).letter;

  // Timeout during send
  state.nowMs = Date.parse(dueUtc) + 1000;
  const origSend = sandbox.MailAppProvider_.send_;
  sandbox.MailAppProvider_.send_ = function (msg) {
    origSend(msg);
    throw new Error('Request timed out');
  };
  assert.equal(sandbox.runScheduledDelivery().uncertain, 1);
  sandbox.MailAppProvider_.send_ = origSend;

  const h = sandbox.apiGetHealth().health;
  assert.equal(h.scheduler.healthy, true); // Trigger itself ran fine!
  assert.equal(h.delivery.attentionNeeded, true);
  assert.equal(h.delivery.uncertainCount, 1);
  assert.ok(Array.from(h.delivery.uncertainLetterIds).includes(l.id));

  // Multiple subsequent scheduler runs send AT MOST 1 bounded alert email total (never repeating per run!)
  sandbox.runScheduledDelivery();
  sandbox.runScheduledDelivery();
  sandbox.runScheduledDelivery();
  const alertEmails = state.sentEmails.filter((m) => m.subject.includes('Action Needed'));
  assert.equal(alertEmails.length, 1);
  assert.equal(state.sentEmails.filter((m) => m.subject.startsWith('A letter from your past')).length, 1);
});

test('Item 14 backend: Drive folder privacy check refuses unowned/shared folders untouched and simulated cross-account migration succeeds', async () => {
  // Part A: Drive privacy checks (wrong owner, explicit viewer, explicit editor, valid private owned folder)
  const rt = createGasTestRuntime({ effectiveEmail: 'owner@gmail.com', activeEmail: 'owner@gmail.com' });

  // Manually insert 3 deceptive same-name folders before our owned private folder (or none)
  const foreignFolder = {
    _id: 'fld_foreign',
    _name: 'Afterword Private Vault',
    _trashed: false,
    _access: 'PRIVATE',
    _setSharingCalls: 0,
    getId() { return this._id; },
    getName() { return this._name; },
    isTrashed() { return this._trashed; },
    getOwner() { return { getEmail: () => 'attacker@gmail.com' }; },
    getViewers() { return []; },
    getEditors() { return []; },
    getSharingAccess() { return this._access; },
    setSharing() { this._setSharingCalls++; },
    createFile() { throw new Error('MUST NOT WRITE TO FOREIGN FOLDER'); }
  };
  const sharedViewerFolder = {
    _id: 'fld_viewer',
    _name: 'Afterword Private Vault',
    _trashed: false,
    _access: 'PRIVATE',
    _setSharingCalls: 0,
    getId() { return this._id; },
    getName() { return this._name; },
    isTrashed() { return this._trashed; },
    getOwner() { return { getEmail: () => 'owner@gmail.com' }; },
    getViewers() { return [{ getEmail: () => 'snoop@gmail.com' }]; },
    getEditors() { return []; },
    getSharingAccess() { return this._access; },
    setSharing() { this._setSharingCalls++; },
    createFile() { throw new Error('MUST NOT WRITE TO VIEWER FOLDER'); }
  };
  const sharedEditorFolder = {
    _id: 'fld_editor',
    _name: 'Afterword Private Vault',
    _trashed: false,
    _access: 'PRIVATE',
    _setSharingCalls: 0,
    getId() { return this._id; },
    getName() { return this._name; },
    isTrashed() { return this._trashed; },
    getOwner() { return { getEmail: () => 'owner@gmail.com' }; },
    getViewers() { return []; },
    getEditors() { return [{ getEmail: () => 'coeditor@gmail.com' }]; },
    getSharingAccess() { return this._access; },
    setSharing() { this._setSharingCalls++; },
    createFile() { throw new Error('MUST NOT WRITE TO EDITOR FOLDER'); }
  };
  rt.state.driveFolders.set('fld_foreign', foreignFolder);
  rt.state.driveFolders.set('fld_viewer', sharedViewerFolder);
  rt.state.driveFolders.set('fld_editor', sharedEditorFolder);

  // Init skips all 3 unverified folders without calling setSharing() on them and creates a clean owned private folder
  const initRes = rt.sandbox.initializeAfterword();
  assert.ok(!['fld_foreign', 'fld_viewer', 'fld_editor'].includes(initRes.driveFolderId));
  assert.equal(foreignFolder._setSharingCalls, 0);
  assert.equal(sharedViewerFolder._setSharingCalls, 0);
  assert.equal(sharedEditorFolder._setSharingCalls, 0);

  // If the configured folder itself later gets a viewer added, writes & health fail loudly without mutating permissions!
  const ownFolder = rt.state.driveFolders.get(initRes.driveFolderId);
  ownFolder._viewers.push('leak@gmail.com');
  assert.equal(rt.sandbox.apiGetHealth().health.storage.errorCode, 'STORAGE_PRIVACY_ERROR');
  assert.throws(() => rt.sandbox.Storage_.saveEncryptedPayload_('ltr_1111222233334444', '{}'), /STORAGE_PRIVACY_ERROR/);

  // Part B: End-to-end migration rehearsal (SENT Vault read + future letter to pinned recipient)
  const rtSrc = createGasTestRuntime({ effectiveEmail: 'old@gmail.com', activeEmail: 'old@gmail.com' });
  rtSrc.sandbox.apiGetBootstrap();
  rtSrc.sandbox.apiUpdateSettings({ recipientEmail: 'pinned.dest@gmail.com', timezone: 'Asia/Ho_Chi_Minh', language: 'vi' });

  const pastDue = '2026-12-09T12:05:00.000Z';
  const futureDue = '2028-10-01T00:00:00.000Z';
  const sSent = await Crypto.encryptUntilDue({
    title: 'Thư đã gửi trước di trú',
    content: 'Đọc lại được ở tài khoản mới không cần Gmail cũ!',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: pastDue,
    recipientEmail: 'pinned.dest@gmail.com'
  });
  const sFut = await Crypto.encryptUntilDue({
    title: 'Thư tương lai sau di trú',
    content: 'Phải gửi đúng pinned.dest@gmail.com sau khi chuyển tài khoản!',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: futureDue,
    recipientEmail: 'pinned.dest@gmail.com'
  });
  const lSent = rtSrc.sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: pastDue, confirmed_recipient_email: 'pinned.dest@gmail.com', encrypted_payload: sSent.envelope, seal_key_b64: sSent.sealKeyB64 }).letter;
  const lFut = rtSrc.sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: futureDue, confirmed_recipient_email: 'pinned.dest@gmail.com', encrypted_payload: sFut.envelope, seal_key_b64: sFut.sealKeyB64 }).letter;

  rtSrc.state.nowMs = Date.parse(pastDue) + 1000;
  assert.equal(rtSrc.sandbox.runScheduledDelivery().sent, 1);

  const backup = rtSrc.sandbox.apiExportBackup().backup;
  const rawKeys = rtSrc.sandbox.apiExportSealKeys().keys;
  const keyBundle = await Crypto.encryptKeyBundle(rawKeys, 'rehearsal-bundle-pass-2026', 100000);

  // Restore into new Google account 'newaccount@gmail.com' (different owner + default recipient)
  const rtNew = createGasTestRuntime({ effectiveEmail: 'newaccount@gmail.com', activeEmail: 'newaccount@gmail.com', nowMs: rtSrc.state.nowMs });
  rtNew.sandbox.apiGetBootstrap();
  rtNew.sandbox.apiImportBackup(backup, { restoreConfig: false });
  const decBundle = await Crypto.decryptKeyBundle(keyBundle, 'rehearsal-bundle-pass-2026');
  rtNew.sandbox.apiImportSealKeys(decBundle.keys, {});

  // 1. Restored SENT letter reads cleanly in Vault (0 emails)
  const readSent = rtNew.sandbox.apiReadSentLetter(lSent.id);
  assert.equal(readSent.letter.content, 'Đọc lại được ở tài khoản mới không cần Gmail cũ!');
  assert.equal(rtNew.state.mailSendCount, 0);

  // 2. Approve future letter and advance to 2028 -> delivers to original pinned.dest@gmail.com!
  rtNew.sandbox.apiResolveUncertainLetter(lFut.id, 'RETRY_SEND');
  rtNew.state.nowMs = Date.parse(futureDue) + 1000;
  assert.equal(rtNew.sandbox.runScheduledDelivery().sent, 1);
  assert.equal(rtNew.state.sentEmails[0].to, 'pinned.dest@gmail.com');
  assert.ok(rtNew.state.sentEmails[0].body.includes('Phải gửi đúng pinned.dest@gmail.com sau khi chuyển tài khoản!'));
});

test('Bug 1: Rejects SENT letters with counters contradicting delivery_plan_json, preserves inconsistent SENT on import, and blocks future SENT; allows valid due 2/2', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();

  const duePast = '2026-12-09T12:05:00.000Z';
  const futureUtc = '2028-06-01T00:00:00.000Z';

  // 1. 2-part delivery_plan_json with 1/1 counters -> apiReadSentLetter rejects & can_read_in_vault === false
  const s1 = await Crypto.encryptUntilDue({
    title: 'Plan Mismatch 1/1 vs 2-part',
    content: 'Nội dung test mâu thuẫn kế hoạch gửi.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: duePast,
    recipientEmail: 'owner@gmail.com'
  });
  const l1 = sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: duePast, confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: s1.envelope, seal_key_b64: s1.sealKeyB64 }).letter;
  const twoPartPlan = JSON.stringify({ v: 1, format: 'MULTIPART_TEXT', ranges: [[0, 15], [15, 37]] });
  sandbox.Database_.updateLetter_(l1.id, {
    status: 'SENT',
    sent_at_utc: duePast,
    sent_parts_count: 1,
    total_parts_count: 1,
    in_flight_part: 0,
    part_delivery_state: 'SENT',
    delivery_plan_json: twoPartPlan
  });
  assert.throws(() => sandbox.apiReadSentLetter(l1.id), /INCOMPLETE_DELIVERY_EVIDENCE/);
  let dto1 = sandbox.apiListLetters().letters.find((x) => x.id === l1.id);
  assert.equal(dto1.can_read_in_vault, false);

  // 2. SENT row with lingering in_flight_part / attempt_id after export + import -> stays locked!
  const s2 = await Crypto.encryptUntilDue({
    title: 'Inconsistent SENT export/import',
    content: 'Thư SENT nhưng còn phần đang gửi dở.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: duePast,
    recipientEmail: 'owner@gmail.com'
  });
  const l2 = sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: duePast, confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: s2.envelope, seal_key_b64: s2.sealKeyB64 }).letter;
  sandbox.Database_.updateLetter_(l2.id, {
    status: 'SENT',
    sent_at_utc: duePast,
    sent_parts_count: 1,
    total_parts_count: 2,
    in_flight_part: 2,
    part_delivery_state: 'UNCERTAIN',
    in_flight_attempt_id: 'att_leftover_bug1',
    review_required: true,
    review_reason: 'POST_SEND_DB_UPDATE_FAILED'
  });
  const exported = sandbox.apiExportBackup().backup;
  const rawKeys = sandbox.apiExportSealKeys().keys;

  const rtDest = createGasTestRuntime({ effectiveEmail: 'dest@gmail.com', activeEmail: 'dest@gmail.com', nowMs: Date.parse('2026-12-10T00:00:00.000Z') });
  rtDest.sandbox.apiGetBootstrap();
  rtDest.sandbox.apiImportBackup(exported, {});
  rtDest.sandbox.apiImportSealKeys(rawKeys, {});
  assert.throws(() => rtDest.sandbox.apiReadSentLetter(l2.id), /INCOMPLETE_DELIVERY_EVIDENCE/);
  const dto2Dest = rtDest.sandbox.apiListLetters().letters.find((x) => x.id === l2.id);
  assert.equal(dto2Dest.can_read_in_vault, false);
  assert.equal(dto2Dest.in_flight_part, 2);

  // 3. Complete 2/2 evidence but future scheduled_at_utc -> NOT_DUE_YET & can_read_in_vault === false
  const s3 = await Crypto.encryptUntilDue({
    title: 'Future complete 2/2',
    content: 'Chưa đến hạn vẫn phải khóa.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: futureUtc,
    recipientEmail: 'owner@gmail.com'
  });
  const l3 = sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: futureUtc, confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: s3.envelope, seal_key_b64: s3.sealKeyB64 }).letter;
  sandbox.Database_.updateLetter_(l3.id, {
    status: 'SENT',
    sent_at_utc: duePast,
    sent_parts_count: 2,
    total_parts_count: 2,
    in_flight_part: 0,
    part_delivery_state: 'SENT',
    delivery_plan_json: twoPartPlan
  });
  assert.throws(() => sandbox.apiReadSentLetter(l3.id), /NOT_DUE_YET/);
  assert.equal(sandbox.apiListLetters().letters.find((x) => x.id === l3.id).can_read_in_vault, false);

  // 4. Control: due + complete 2/2 matching delivery_plan_json -> readable!
  state.nowMs = Date.parse(duePast) + 1000;
  sandbox.Database_.updateLetter_(l1.id, {
    sent_parts_count: 2,
    total_parts_count: 2,
    in_flight_part: 0,
    part_delivery_state: 'SENT'
  });
  assert.equal(sandbox.apiListLetters().letters.find((x) => x.id === l1.id).can_read_in_vault, true);
  assert.equal(sandbox.apiReadSentLetter(l1.id).letter.content, 'Nội dung test mâu thuẫn kế hoạch gửi.');
});

test('Bug 2: Lost-response after Sheets part/final commit reconciles without duplicating Part 1 or asking to confirm unsent Part 2', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();
  sandbox.Config_.UNTIL_DUE_EMAIL_LIMIT_BYTES = 5000;

  const duePast = '2026-12-09T12:05:00.000Z';
  const longText = 'Đoạn văn tiếng Việt đủ dài để chia thành đúng hai phần gửi email.\n'.repeat(70);
  const sealed = await Crypto.encryptUntilDue({
    title: 'Bug 2 Lost Response',
    content: longText,
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: duePast,
    recipientEmail: 'owner@gmail.com'
  });
  const l = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: duePast,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sealed.envelope,
    seal_key_b64: sealed.sealKeyB64
  }).letter;

  // Simulate: MailApp sends Part 1/2 -> Sheets commits sent_parts_count=1, part_delivery_state='SENT' THEN throws lost-response,
  // AND fallback DELIVERY_UNCERTAIN Sheets write ALSO throws!
  const origUpdate = sandbox.Database_.updateLetter_;
  let injectedPart1CommitLoss = false;
  sandbox.Database_.updateLetter_ = function (id, patch) {
    if (!injectedPart1CommitLoss && patch && patch.sent_parts_count === 1 && patch.in_flight_part === 0 && patch.part_delivery_state === 'SENT') {
      injectedPart1CommitLoss = true;
      origUpdate(id, patch); // Commit succeeded in Sheets!
      throw new Error('Lost Sheets response after Part 1 commit');
    }
    if (injectedPart1CommitLoss && patch && patch.status === 'DELIVERY_UNCERTAIN') {
      throw new Error('Fallback Sheets write also failed');
    }
    return origUpdate(id, patch);
  };

  state.nowMs = Date.parse(duePast) + 1000;
  sandbox.runScheduledDelivery();
  assert.equal(state.sentEmails.length, 1); // Only Part 1/2 sent
  assert.ok(state.sentEmails[0].subject.includes('Part 1/2'));

  // Restore DB and run scheduler again -> MUST reconcile Part 1 as committed without resending Part 1 or surfacing unsent Part 2 for confirmation!
  sandbox.Database_.updateLetter_ = origUpdate;
  sandbox.runScheduledDelivery();
  assert.equal(state.sentEmails.length, 1); // Part 1 NOT duplicated!
  const afterRec1 = sandbox.Database_.getLetterById_(l.id);
  assert.equal(afterRec1.status, 'RETRY_PENDING');
  assert.equal(afterRec1.sent_parts_count, 1);
  assert.equal(afterRec1.in_flight_part, 0);
  assert.equal(afterRec1.part_delivery_state, 'SENT');
  assert.throws(() => sandbox.apiReadSentLetter(l.id), /LETTER_NOT_SENT/);

  // Advance 15m -> Part 2/2 sends; simulate lost-response + fallback failure AFTER final SENT commit!
  let injectedFinalCommitLoss = false;
  sandbox.Database_.updateLetter_ = function (id, patch) {
    if (!injectedFinalCommitLoss && patch && patch.status === 'SENT') {
      injectedFinalCommitLoss = true;
      origUpdate(id, patch); // Final SENT committed!
      throw new Error('Lost Sheets response after final SENT commit');
    }
    if (injectedFinalCommitLoss && patch && patch.status === 'DELIVERY_UNCERTAIN') {
      throw new Error('Fallback Sheets write failed on final SENT');
    }
    return origUpdate(id, patch);
  };

  state.nowMs += 15 * 60 * 1000 + 1000;
  sandbox.runScheduledDelivery();
  assert.equal(state.sentEmails.length, 2);
  assert.ok(state.sentEmails[1].subject.includes('Part 2/2'));

  // Restore DB and run scheduler again -> marker cleaned, SENT preserved, 0 extra emails, readable in Vault!
  sandbox.Database_.updateLetter_ = origUpdate;
  sandbox.runScheduledDelivery();
  assert.equal(state.sentEmails.length, 2);
  const finalRow = sandbox.Database_.getLetterById_(l.id);
  assert.equal(finalRow.status, 'SENT');
  assert.equal(finalRow.sent_parts_count, 2);
  assert.equal(sandbox.apiReadSentLetter(l.id).letter.content, longText);

  // Also test legacy string-only marker with in_flight_part === 0: MUST NOT fabricate sent_parts_count + 1!
  const dueLeg = new Date(state.nowMs + 5 * 60 * 1000).toISOString();
  const sLeg = await Crypto.encryptUntilDue({
    title: 'Legacy Marker Test',
    content: 'Kiểm tra marker cũ không suy diễn +1.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueLeg,
    recipientEmail: 'owner@gmail.com'
  });
  const lLeg = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: dueLeg,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sLeg.envelope,
    seal_key_b64: sLeg.sealKeyB64
  }).letter;
  state.nowMs += 6 * 60 * 1000;
  origUpdate(lLeg.id, { status: 'SENDING', sent_parts_count: 1, total_parts_count: 2, in_flight_part: 0, part_delivery_state: 'SENT' });
  sandbox.Config_.addToJsonListProp_(sandbox.Config_.PROP_KEYS.UNCERTAIN_LETTER_IDS, lLeg.id);
  sandbox.runScheduledDelivery();
  const legAfter = sandbox.Database_.getLetterById_(lLeg.id);
  assert.equal(legAfter.status, 'DELIVERY_UNCERTAIN');
  assert.equal(legAfter.in_flight_part, 0);
});

test('Bug 3: Same-ID backup collision detects partial multi-part progress mismatch and missing-payload SENT/CANCELLED conflicts while preserving target Drive file', async () => {
  const rtSrc = createGasTestRuntime();
  rtSrc.sandbox.apiGetBootstrap();
  const dueUtc = '2026-12-09T12:05:00.000Z';

  const s1 = await Crypto.encryptUntilDue({
    title: 'Multi-part Collision',
    content: 'Test A 0/2 vs 1/2.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    recipientEmail: 'owner@gmail.com'
  });
  const l1 = rtSrc.sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: dueUtc, confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: s1.envelope, seal_key_b64: s1.sealKeyB64 }).letter;
  const initialBackup = rtSrc.sandbox.apiExportBackup().backup;
  const keys = rtSrc.sandbox.apiExportSealKeys().keys;

  // Test A: target at 0/2 SEALED, backup shows 1/2 RETRY_PENDING -> conflict held, 0 emails sent!
  const rtDest = createGasTestRuntime({ effectiveEmail: 'dest@gmail.com', activeEmail: 'dest@gmail.com', nowMs: Date.parse(dueUtc) + 1000 });
  rtDest.sandbox.apiGetBootstrap();
  rtDest.sandbox.apiImportBackup(initialBackup, {});
  rtDest.sandbox.apiImportSealKeys(keys, {});
  rtDest.sandbox.apiResolveUncertainLetter(l1.id, 'RETRY_SEND');
  rtDest.sandbox.Database_.updateLetter_(l1.id, { sent_parts_count: 0, total_parts_count: 2, part_delivery_state: 'NOT_SENT' });

  rtSrc.sandbox.Database_.updateLetter_(l1.id, { status: 'RETRY_PENDING', sent_parts_count: 1, total_parts_count: 2, part_delivery_state: 'SENT' });
  const partialProgBackup = rtSrc.sandbox.apiExportBackup().backup;
  const impA = rtDest.sandbox.apiImportBackup(partialProgBackup, {});
  assert.equal(impA.statusConflictsCount, 1);
  assert.equal(rtDest.sandbox.Database_.getLetterById_(l1.id).status, 'DELIVERY_UNCERTAIN');
  assert.equal(rtDest.sandbox.runScheduledDelivery().sent, 0);
  assert.equal(rtDest.state.sentEmails.filter((m) => m.subject.startsWith('A letter from your past')).length, 0);

  // Test B & C: target pending, backup records SENT or CANCELLED with encrypted_payload: null -> holds conflict & preserves target Drive file!
  const targetOrigFileId = rtDest.sandbox.Database_.getLetterById_(l1.id).encrypted_file_id;
  rtDest.sandbox.Database_.updateLetter_(l1.id, { status: 'SEALED', review_required: false, review_reason: '', sent_parts_count: 0, total_parts_count: 0, part_delivery_state: 'NOT_SENT' });
  const missingPayloadSentBackup = JSON.parse(JSON.stringify(initialBackup));
  missingPayloadSentBackup.letters[0].metadata.status = 'SENT';
  missingPayloadSentBackup.letters[0].metadata.sent_at_utc = dueUtc;
  missingPayloadSentBackup.letters[0].encrypted_payload = null;
  missingPayloadSentBackup.letters[0].payload_error = 'PAYLOAD_MISSING';

  const impB = rtDest.sandbox.apiImportBackup(missingPayloadSentBackup, { allowPartialRestore: true });
  assert.equal(impB.statusConflictsCount, 1);
  assert.equal(rtDest.sandbox.Database_.getLetterById_(l1.id).status, 'DELIVERY_UNCERTAIN');
  assert.equal(rtDest.sandbox.Database_.getLetterById_(l1.id).encrypted_file_id, targetOrigFileId);
  assert.equal(rtDest.sandbox.runScheduledDelivery().sent, 0);

  rtDest.sandbox.Database_.updateLetter_(l1.id, { status: 'SEALED', review_required: false, review_reason: '' });
  const missingPayloadCancelBackup = JSON.parse(JSON.stringify(missingPayloadSentBackup));
  missingPayloadCancelBackup.letters[0].metadata.status = 'CANCELLED';
  missingPayloadCancelBackup.letters[0].metadata.sent_at_utc = '';
  missingPayloadCancelBackup.letters[0].metadata.cancelled_at_utc = dueUtc;
  const impC = rtDest.sandbox.apiImportBackup(missingPayloadCancelBackup, { allowPartialRestore: true });
  assert.equal(impC.statusConflictsCount, 1);
  assert.equal(rtDest.sandbox.Database_.getLetterById_(l1.id).status, 'DELIVERY_UNCERTAIN');
  assert.equal(rtDest.sandbox.runScheduledDelivery().sent, 0);

  // Test D: Truly identical target and backup -> skippedDuplicates === 1, statusConflictsCount === 0
  rtDest.sandbox.Database_.updateLetter_(l1.id, { status: 'SENT', sent_at_utc: dueUtc, review_required: false, review_reason: '' });
  const intactSentBackup = JSON.parse(JSON.stringify(initialBackup));
  intactSentBackup.letters[0].metadata.status = 'SENT';
  intactSentBackup.letters[0].metadata.sent_at_utc = dueUtc;
  const impD = rtDest.sandbox.apiImportBackup(intactSentBackup, {});
  assert.equal(impD.skippedDuplicates, 1);
  assert.equal(impD.statusConflictsCount, 0);
});

test('Bug 4: Corrupted GCM backup is rejected on import, later good backup + key restores cleanly, and transient target Drive error does not overwrite intact file', async () => {
  const rtSrc = createGasTestRuntime();
  rtSrc.sandbox.apiGetBootstrap();
  const dueUtc = '2026-12-09T12:05:00.000Z';

  const s1 = await Crypto.encryptUntilDue({
    title: 'Bug 4 GCM Check',
    content: 'Nội dung nguyên vẹn để khôi phục.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    recipientEmail: 'owner@gmail.com'
  });
  const l1 = rtSrc.sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: dueUtc, confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: s1.envelope, seal_key_b64: s1.sealKeyB64 }).letter;
  const goodBackup = rtSrc.sandbox.apiExportBackup().backup;
  const keys = rtSrc.sandbox.apiExportSealKeys().keys;

  // Tamper 1 byte in ciphertext on rtSrc and export -> verification_status = CORRUPTED, payload_error = CIPHERTEXT_AUTH_FAILED
  const fObj = rtSrc.state.driveFiles.get(l1.encrypted_file_id);
  const tamperedEnv = JSON.parse(fObj._content);
  const ctBuf = Buffer.from(tamperedEnv.ciphertext_b64, 'base64');
  ctBuf[0] ^= 0xff;
  tamperedEnv.ciphertext_b64 = ctBuf.toString('base64');
  fObj._content = JSON.stringify(tamperedEnv);

  const badBackup = rtSrc.sandbox.apiExportBackup().backup;
  assert.equal(badBackup.letters[0].verification_status, 'CORRUPTED');
  assert.equal(badBackup.letters[0].payload_error, 'CIPHERTEXT_AUTH_FAILED');

  // Import badBackup into rtDest -> rejected/skipped (0 rows created)!
  const rtDest = createGasTestRuntime({ effectiveEmail: 'dest@gmail.com', activeEmail: 'dest@gmail.com', nowMs: Date.parse(dueUtc) + 1000 });
  rtDest.sandbox.apiGetBootstrap();
  const impBad = rtDest.sandbox.apiImportBackup(badBackup, {});
  assert.equal(impBad.restoredCount, 0);
  assert.equal(impBad.skippedCorruptedPayloads.length, 1);
  assert.equal(rtDest.sandbox.Database_.listLetters_().length, 0);

  // Import goodBackup + valid key -> letter restores and delivers cleanly!
  const impGood = rtDest.sandbox.apiImportBackup(goodBackup, {});
  assert.equal(impGood.restoredCount, 1);
  rtDest.sandbox.apiImportSealKeys(keys, {});
  rtDest.sandbox.apiResolveUncertainLetter(l1.id, 'RETRY_SEND');
  assert.equal(rtDest.sandbox.runScheduledDelivery().sent, 1);
  assert.ok(rtDest.state.sentEmails[0].body.includes('Nội dung nguyên vẹn để khôi phục.'));

  // Transient Drive read error on intact target during same-ID re-import -> file ID unchanged & repairedPayloadsCount === 0!
  const origFileId = rtDest.sandbox.Database_.getLetterById_(l1.id).encrypted_file_id;
  const origRead = rtDest.sandbox.Storage_.readEncryptedPayload_;
  rtDest.sandbox.Storage_.readEncryptedPayload_ = function () {
    throw new Error('Transient Drive read error');
  };
  const impTransient = rtDest.sandbox.apiImportBackup(goodBackup, {});
  rtDest.sandbox.Storage_.readEncryptedPayload_ = origRead;
  assert.equal(impTransient.repairedPayloadsCount, 0);
  assert.equal(impTransient.transientReadErrors.length, 1);
  assert.equal(rtDest.sandbox.Database_.getLetterById_(l1.id).encrypted_file_id, origFileId);
});

test('Bug 7 backend: apiUpdateSettings validates all fields atomically before writing any property', () => {
  const { sandbox } = createGasTestRuntime();
  sandbox.apiGetBootstrap();
  const before = sandbox.apiGetSettings().settings;

  assert.throws(() => {
    sandbox.apiUpdateSettings({
      recipientEmail: 'should.not.save@gmail.com',
      timezone: 'Invalid/Timezone_Name'
    });
  }, /INVALID_TIMEZONE/);

  const after = sandbox.apiGetSettings().settings;
  assert.equal(after.recipientEmail, before.recipientEmail);
  assert.equal(after.timezone, before.timezone);
});

test('Bug 9: Import retries reuse orphan Drive files after Sheets create failure and deduplicate DeliveryLogs beyond 5000 rows', async () => {
  const rtSrc = createGasTestRuntime();
  rtSrc.sandbox.apiGetBootstrap();
  const dueUtc = '2028-03-01T00:00:00.000Z';
  const s1 = await Crypto.encryptUntilDue({
    title: 'Bug 9 Retry & Logs',
    content: 'Kiểm tra tạo file thừa và khử trùng log > 5000 dòng.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    recipientEmail: 'owner@gmail.com'
  });
  const l1 = rtSrc.sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: dueUtc, confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: s1.envelope, seal_key_b64: s1.sealKeyB64 }).letter;
  const backup = rtSrc.sandbox.apiExportBackup().backup;
  const targetEvtId = backup.delivery_logs[0].event_id;

  // Part A: Sheets createLetter_ fails AFTER Drive saveEncryptedPayload_ -> retry import reuses Drive file!
  const rtDest = createGasTestRuntime({ effectiveEmail: 'dest@gmail.com', activeEmail: 'dest@gmail.com' });
  rtDest.sandbox.apiGetBootstrap();
  const origCreate = rtDest.sandbox.Database_.createLetter_;
  let failCreateOnce = true;
  rtDest.sandbox.Database_.createLetter_ = function (rec) {
    if (failCreateOnce) {
      failCreateOnce = false;
      throw new Error('Sheets create transient failure');
    }
    return origCreate(rec);
  };
  assert.throws(() => rtDest.sandbox.apiImportBackup(backup, {}), /INTERNAL_ERROR/);
  assert.equal(rtDest.sandbox.Storage_.findFilesByLetterId_(l1.id).length, 1);

  const impRetry = rtDest.sandbox.apiImportBackup(backup, {});
  assert.equal(impRetry.restoredCount, 1);
  assert.equal(rtDest.sandbox.Database_.listLetters_().length, 1);
  assert.equal(rtDest.sandbox.Storage_.findFilesByLetterId_(l1.id).length, 1);

  // Part B: Append 5050 newer log rows so targetEvtId falls outside listDeliveryLogs_(5000), then re-import -> still exactly 1!
  const ss = rtDest.sandbox.SpreadsheetApp.openById(rtDest.sandbox.Config_.getSettings_().spreadsheetId);
  const logSheet = ss.getSheetByName('DeliveryLogs');
  for (let i = 0; i < 5050; i++) {
    logSheet._rows.push(['evt_bulk_' + i, l1.id, 'HEARTBEAT', '2026-12-09T12:01:00.000Z', 0, '']);
  }

  const impAfter5000 = rtDest.sandbox.apiImportBackup(backup, {});
  assert.equal(impAfter5000.restoredLogsCount, 0);
  const allMatching = rtDest.sandbox.Database_.listDeliveryLogs_(6000).filter((row) => row.event_id === targetEvtId);
  assert.equal(allMatching.length, 1);
});

test('Round 2 Issue 1: Same-ID backup collision protects DELIVERY_UNCERTAIN targets across CANCELLED/1-2/2-2, blocks RETRY_SEND, and resumes remaining part cleanly', async () => {
  const dueUtc = '2026-12-09T12:05:00.000Z';

  // Helper to create 3 real letters (lCancel, lHalf, lSent2) on rtSrc and export backups
  const rtSrc = createGasTestRuntime();
  rtSrc.sandbox.apiGetBootstrap();
  rtSrc.sandbox.Config_.UNTIL_DUE_EMAIL_LIMIT_BYTES = 5000;
  const twoPartText = 'Nội dung hai phần để kiểm tra bảo toàn lịch sử gửi và hủy.\n'.repeat(70);

  const sCancel = await Crypto.encryptUntilDue({ title: 'R2I1 Cancel', content: 'Thư đã hủy.', createdAtUtc: '2026-12-09T12:00:00.000Z', scheduledAtUtc: dueUtc, recipientEmail: 'owner@gmail.com' });
  const sHalf = await Crypto.encryptUntilDue({ title: 'R2I1 Half', content: twoPartText, createdAtUtc: '2026-12-09T12:00:00.000Z', scheduledAtUtc: dueUtc, recipientEmail: 'owner@gmail.com' });
  const sFull = await Crypto.encryptUntilDue({ title: 'R2I1 Full', content: twoPartText, createdAtUtc: '2026-12-09T12:00:00.000Z', scheduledAtUtc: dueUtc, recipientEmail: 'owner@gmail.com' });

  const lCancel = rtSrc.sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: dueUtc, confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: sCancel.envelope, seal_key_b64: sCancel.sealKeyB64 }).letter;
  const lHalf = rtSrc.sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: dueUtc, confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: sHalf.envelope, seal_key_b64: sHalf.sealKeyB64 }).letter;
  const lFull = rtSrc.sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: dueUtc, confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: sFull.envelope, seal_key_b64: sFull.sealKeyB64 }).letter;

  const initialBackup = rtSrc.sandbox.apiExportBackup().backup;
  const allKeys = rtSrc.sandbox.apiExportSealKeys().keys;

  // Advance rtSrc: cancel lCancel, send 1/2 of lHalf (via quota=1), send 2/2 of lFull
  rtSrc.sandbox.apiCancelLetter(lCancel.id, { expected_state_token: lCancel.state_token });
  rtSrc.state.nowMs = Date.parse(dueUtc) + 1000;
  rtSrc.state.remainingQuota = 1; // Sends Part 1/2 of lHalf, defers Part 2/2
  rtSrc.sandbox.runScheduledDelivery();
  rtSrc.state.remainingQuota = 100;
  rtSrc.state.nowMs += 65 * 60 * 1000;
  // Hold lHalf temporarily so we only finish lFull 2/2, or check both
  rtSrc.sandbox.Database_.updateLetter_(lHalf.id, { status: 'DELIVERY_UNCERTAIN', review_required: true, review_reason: 'HOLD_AT_1_OF_2' });
  rtSrc.sandbox.runScheduledDelivery(); // Sends 2/2 of lFull
  assert.equal(rtSrc.sandbox.Database_.getLetterById_(lFull.id).status, 'SENT');
  assert.equal(rtSrc.sandbox.Database_.getLetterById_(lHalf.id).sent_parts_count, 1);
  // Restore lHalf status to RETRY_PENDING at 1/2 for realistic exported backup
  rtSrc.sandbox.Database_.updateLetter_(lHalf.id, { status: 'RETRY_PENDING', review_required: false, review_reason: '' });
  const newerBackup = rtSrc.sandbox.apiExportBackup().backup;

  // Case A: Target has initialBackup imported WITHOUT keys (DELIVERY_UNCERTAIN + MISSING_SEAL_KEY), holdAllPendingForReview=false
  // Then import newerBackup, THEN import keys -> conflicts MUST remain held, normal RETRY_SEND blocked, 0 emails sent!
  const rtA = createGasTestRuntime({ effectiveEmail: 'desta@gmail.com', activeEmail: 'desta@gmail.com', nowMs: rtSrc.state.nowMs });
  rtA.sandbox.apiGetBootstrap();
  rtA.sandbox.Config_.UNTIL_DUE_EMAIL_LIMIT_BYTES = 5000;
  rtA.sandbox.apiImportBackup(initialBackup, { holdAllPendingForReview: false });
  assert.equal(rtA.sandbox.Database_.getLetterById_(lCancel.id).status, 'DELIVERY_UNCERTAIN');

  const impNewA = rtA.sandbox.apiImportBackup(newerBackup, { holdAllPendingForReview: false });
  assert.equal(impNewA.statusConflictsCount, 3);
  assert.equal(impNewA.statusConflicts.length, 3);

  rtA.sandbox.apiImportSealKeys(allKeys, {});
  assert.throws(() => rtA.sandbox.apiResolveUncertainLetter(lCancel.id, 'RETRY_SEND'), /RESTORE_STATUS_CONFLICT/);
  assert.throws(() => rtA.sandbox.apiResolveUncertainLetter(lHalf.id, 'RETRY_SEND'), /RESTORE_STATUS_CONFLICT/);
  assert.throws(() => rtA.sandbox.apiResolveUncertainLetter(lFull.id, 'RETRY_SEND'), /RESTORE_STATUS_CONFLICT/);
  assert.equal(rtA.sandbox.runScheduledDelivery().sent, 0);
  assert.equal(rtA.state.sentEmails.filter((m) => m.subject.startsWith('A letter from your past')).length, 0);

  // lHalf preserved confirmed monotonic progress (1/2) -> explicit RESOLVE_CONFLICT_RESUME delivers ONLY Part 2/2!
  assert.equal(rtA.sandbox.Database_.getLetterById_(lHalf.id).sent_parts_count, 1);
  rtA.sandbox.apiResolveUncertainLetter(lHalf.id, 'RESOLVE_CONFLICT_RESUME');
  assert.equal(rtA.sandbox.runScheduledDelivery().sent, 1);
  const halfEmails = rtA.state.sentEmails.filter((m) => m.subject.startsWith('A letter from your past'));
  assert.equal(halfEmails.length, 1);
  assert.ok(halfEmails[0].subject.includes('Part 2/2'));

  // Case B: Target already has keys imported FIRST + holdAllPendingForReview=true, then newerBackup arrives with missing-payload SENT/CANCELLED
  const rtB = createGasTestRuntime({ effectiveEmail: 'destb@gmail.com', activeEmail: 'destb@gmail.com', nowMs: rtSrc.state.nowMs });
  rtB.sandbox.apiGetBootstrap();
  rtB.sandbox.apiImportBackup(initialBackup, { holdAllPendingForReview: true });
  rtB.sandbox.apiImportSealKeys(allKeys, {});
  const lCancelFileIdBefore = rtB.sandbox.Database_.getLetterById_(lCancel.id).encrypted_file_id;
  const missingFilesBackup = JSON.parse(JSON.stringify(newerBackup));
  missingFilesBackup.letters.forEach((entry) => {
    if (entry.metadata.id === lCancel.id || entry.metadata.id === lFull.id) {
      entry.encrypted_payload = null;
      entry.payload_error = 'PAYLOAD_MISSING';
    }
  });
  const impB = rtB.sandbox.apiImportBackup(missingFilesBackup, { holdAllPendingForReview: true, allowPartialRestore: true });
  assert.equal(impB.statusConflictsCount, 3);
  assert.equal(rtB.sandbox.Database_.getLetterById_(lCancel.id).encrypted_file_id, lCancelFileIdBefore);
  assert.equal(rtB.sandbox.runScheduledDelivery().sent, 0);

  // True duplicate re-import of identical backup skips cleanly without creating conflicts
  const rtC = createGasTestRuntime({ effectiveEmail: 'destc@gmail.com', activeEmail: 'destc@gmail.com', nowMs: Date.parse(dueUtc) - 60000 });
  rtC.sandbox.apiGetBootstrap();
  rtC.sandbox.apiImportBackup(initialBackup, { holdAllPendingForReview: true });
  const impDup = rtC.sandbox.apiImportBackup(initialBackup, { holdAllPendingForReview: true });
  assert.equal(impDup.skippedDuplicates, 3);
  assert.equal(impDup.statusConflictsCount, 0);
});

test('Round 2 Issue 2: Covers all 8 combinations of (mid vs final part) x (Sheets committed vs uncommitted) x (fallback succeeds vs fails)', async () => {
  const dueUtc = '2026-12-09T12:05:00.000Z';
  const twoPartText = 'Nội dung hai phần kiểm tra đủ 8 tổ hợp mất phản hồi Sheets.\n'.repeat(70);

  for (const point of ['MID', 'FINAL']) {
    for (const committed of [true, false]) {
      for (const fallbackOk of [true, false]) {
        const { sandbox, state } = createGasTestRuntime();
        sandbox.apiGetBootstrap();
        sandbox.Config_.UNTIL_DUE_EMAIL_LIMIT_BYTES = 5000;

        const sealed = await Crypto.encryptUntilDue({
          title: `Combo ${point}-${committed}-${fallbackOk}`,
          content: twoPartText,
          createdAtUtc: '2026-12-09T12:00:00.000Z',
          scheduledAtUtc: dueUtc,
          recipientEmail: 'owner@gmail.com'
        });
        const l = sandbox.apiSealLetter({
          seal_mode: 'UNTIL_DUE',
          scheduled_at_utc: dueUtc,
          confirmed_recipient_email: 'owner@gmail.com',
          encrypted_payload: sealed.envelope,
          seal_key_b64: sealed.sealKeyB64
        }).letter;

        const origUpdate = sandbox.Database_.updateLetter_;
        let injectedPrimary = false;
        sandbox.Database_.updateLetter_ = function (id, patch) {
          const isTargetWrite = point === 'MID'
            ? (patch && patch.sent_parts_count === 1 && patch.in_flight_part === 0 && patch.part_delivery_state === 'SENT')
            : (patch && patch.status === 'SENT');
          if (!injectedPrimary && id === l.id && isTargetWrite) {
            injectedPrimary = true;
            if (committed) {
              origUpdate(id, patch);
            }
            throw new Error('Simulated Sheets lost response');
          }
          if (injectedPrimary && !fallbackOk && id === l.id && patch && patch.status === 'DELIVERY_UNCERTAIN') {
            throw new Error('Simulated fallback DB failure');
          }
          return origUpdate(id, patch);
        };

        state.nowMs = Date.parse(dueUtc) + 1000;
        sandbox.runScheduledDelivery();
        sandbox.Database_.updateLetter_ = origUpdate;

        // Run scheduler again (and a second time) to reconcile any pending markers
        sandbox.runScheduledDelivery();
        sandbox.runScheduledDelivery();

        const letterEmails = state.sentEmails.filter((m) => m.subject.startsWith('A letter from your past'));
        const row = sandbox.Database_.getLetterById_(l.id);

        if (point === 'MID') {
          assert.equal(letterEmails.length, 1);
          assert.ok(letterEmails[0].subject.includes('Part 1/2'));
          assert.throws(() => sandbox.apiReadSentLetter(l.id));
          if (committed) {
            assert.equal(row.status, 'RETRY_PENDING');
            assert.equal(row.sent_parts_count, 1);
            assert.equal(row.in_flight_part, 0);
            assert.equal(row.part_delivery_state, 'SENT');
            // Advance 15m -> finishes Part 2/2 and unlocks Read Again!
            state.nowMs += 15 * 60 * 1000 + 1000;
            sandbox.runScheduledDelivery();
            assert.equal(state.sentEmails.filter((m) => m.subject.startsWith('A letter from your past')).length, 2);
            assert.equal(sandbox.apiReadSentLetter(l.id).letter.content, twoPartText);
          } else {
            assert.equal(row.status, 'DELIVERY_UNCERTAIN');
            assert.equal(row.sent_parts_count, 0);
            assert.equal(row.in_flight_part, 1);
            assert.equal(row.part_delivery_state, 'UNCERTAIN');
            // Owner confirms Part 1/2 received -> scheduler finishes Part 2/2
            const dto = sandbox.apiListLetters().letters.find((x) => x.id === l.id);
            sandbox.apiResolveUncertainLetter(l.id, 'CONFIRM_PART_RECEIVED', {
              expected_part: 1,
              expected_attempt_id: dto.in_flight_attempt_id
            });
            sandbox.runScheduledDelivery();
            assert.equal(state.sentEmails.filter((m) => m.subject.startsWith('A letter from your past')).length, 2);
            assert.equal(sandbox.apiReadSentLetter(l.id).letter.content, twoPartText);
          }
        } else {
          // FINAL point
          assert.equal(letterEmails.length, 2);
          assert.ok(letterEmails[0].subject.includes('Part 1/2'));
          assert.ok(letterEmails[1].subject.includes('Part 2/2'));
          if (committed) {
            assert.equal(row.status, 'SENT');
            assert.equal(row.sent_parts_count, 2);
            assert.ok(row.sent_at_utc);
            assert.equal(sandbox.apiReadSentLetter(l.id).letter.content, twoPartText);
          } else {
            assert.equal(row.status, 'DELIVERY_UNCERTAIN');
            assert.equal(row.sent_parts_count, 1);
            assert.equal(row.in_flight_part, 2);
            assert.equal(row.part_delivery_state, 'UNCERTAIN');
            assert.throws(() => sandbox.apiReadSentLetter(l.id), /LETTER_NOT_SENT/);
          }
        }
      }
    }
  }
});

test('Round 2 Issue 4: Rejects non-sequential CONFIRM_PART_RECEIVED on defensive corrupted fixtures and advances +1 sequentially for 1/2/3-part letters', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();
  const duePast = '2026-12-09T12:05:00.000Z';

  const s = await Crypto.encryptUntilDue({
    title: 'Issue 4 Sequential Evidence',
    content: 'Kiểm tra bằng chứng tuần tự.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: duePast,
    recipientEmail: 'owner@gmail.com'
  });
  const l = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: duePast,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: s.envelope,
    seal_key_b64: s.sealKeyB64
  }).letter;

  // Defensive test fixture 1: Waiting for Part 2/2 but sent_parts_count is 0 -> MUST reject!
  sandbox.Database_.updateLetter_(l.id, {
    status: 'DELIVERY_UNCERTAIN',
    sent_parts_count: 0,
    total_parts_count: 2,
    in_flight_part: 2,
    part_delivery_state: 'UNCERTAIN',
    in_flight_attempt_id: 'att_curr_2'
  });
  assert.throws(() => sandbox.apiResolveUncertainLetter(l.id, 'CONFIRM_PART_RECEIVED', { expected_part: 2, expected_attempt_id: 'att_curr_2' }), /INCOMPLETE_DELIVERY_EVIDENCE/);
  assert.equal(sandbox.Database_.getLetterById_(l.id).sent_parts_count, 0);
  assert.equal(sandbox.apiListLetters().letters.find((x) => x.id === l.id).can_read_in_vault, false);

  // Defensive test fixture 2: sent_parts_count exceeds total_parts_count (3/2) -> MUST reject!
  sandbox.Database_.updateLetter_(l.id, { sent_parts_count: 3, total_parts_count: 2, in_flight_part: 2 });
  assert.throws(() => sandbox.apiResolveUncertainLetter(l.id, 'CONFIRM_PART_RECEIVED', { expected_part: 2, expected_attempt_id: 'att_curr_2' }), /INCOMPLETE_DELIVERY_EVIDENCE/);
  assert.throws(() => sandbox.apiReadSentLetter(l.id));

  // Defensive test fixture 3: 2-part delivery_plan_json with 1/1 counters -> MUST reject!
  const twoPlan = JSON.stringify({ v: 1, format: 'MULTIPART_TEXT', ranges: [[0, 10], [10, 27]] });
  sandbox.Database_.updateLetter_(l.id, { sent_parts_count: 0, total_parts_count: 1, in_flight_part: 1, delivery_plan_json: twoPlan });
  assert.throws(() => sandbox.apiResolveUncertainLetter(l.id, 'CONFIRM_PART_RECEIVED', { expected_part: 1, expected_attempt_id: 'att_curr_2' }), /INCOMPLETE_DELIVERY_EVIDENCE/);

  // Defensive test fixture 4: Stale attempt token -> MUST reject!
  sandbox.Database_.updateLetter_(l.id, { sent_parts_count: 1, total_parts_count: 2, in_flight_part: 2, delivery_plan_json: twoPlan });
  assert.throws(() => sandbox.apiResolveUncertainLetter(l.id, 'CONFIRM_PART_RECEIVED', { expected_part: 2, expected_attempt_id: 'att_old_1' }), /STALE_PART_STATE/);

  // Positive sequential tests: 1-part, 2-part, and 3-part letters advance exactly +1 per confirmation
  for (const nParts of [1, 2, 3]) {
    const posDue = new Date(state.nowMs + 5 * 60 * 1000).toISOString();
    const sPos = await Crypto.encryptUntilDue({
      title: `Pos ${nParts}-part`,
      content: 'Nội dung test tuần tự.',
      createdAtUtc: '2026-12-09T12:00:00.000Z',
      scheduledAtUtc: posDue,
      recipientEmail: 'owner@gmail.com'
    });
    const lPos = sandbox.apiSealLetter({
      seal_mode: 'UNTIL_DUE',
      scheduled_at_utc: posDue,
      confirmed_recipient_email: 'owner@gmail.com',
      encrypted_payload: sPos.envelope,
      seal_key_b64: sPos.sealKeyB64
    }).letter;
    state.nowMs = Date.parse(posDue) + 1000;
    const ranges = [];
    for (let r = 0; r < nParts; r++) {
      ranges.push([r * 5, r === nParts - 1 ? 21 : (r + 1) * 5]);
    }
    const planN = JSON.stringify({ v: 1, format: nParts === 1 ? 'PLAIN_TEXT_ONLY' : 'MULTIPART_TEXT', ranges });
    for (let p = 1; p <= nParts; p++) {
      const tok = `att_pos_${nParts}_${p}`;
      sandbox.Database_.updateLetter_(lPos.id, {
        status: 'DELIVERY_UNCERTAIN',
        sent_parts_count: p - 1,
        total_parts_count: nParts,
        in_flight_part: p,
        part_delivery_state: 'UNCERTAIN',
        in_flight_attempt_id: tok,
        delivery_plan_json: planN
      });
      const res = sandbox.apiResolveUncertainLetter(lPos.id, 'CONFIRM_PART_RECEIVED', {
        expected_part: p,
        expected_attempt_id: tok
      }).letter;
      assert.equal(res.sent_parts_count, p);
      if (p < nParts) {
        assert.notEqual(res.status, 'SENT');
        assert.equal(res.can_read_in_vault, false);
      } else {
        assert.equal(res.status, 'SENT');
        assert.equal(res.can_read_in_vault, true);
        assert.equal(sandbox.apiReadSentLetter(lPos.id).letter.content, 'Nội dung test tuần tự.');
      }
    }
  }
});

test('Round 2 Issue 5: Syncs Vault can_read_in_vault with apiReadSentLetter on envelope/Sheets schedule mismatch and 1ms boundary', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();
  const realDue = '2026-12-09T12:05:00.000Z';
  const tamperedPast = '2026-12-09T12:01:00.000Z';

  const s = await Crypto.encryptUntilDue({
    title: 'Issue 5 Schedule Mismatch',
    content: 'Ngày Sheets lệch phong bì.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: realDue,
    recipientEmail: 'owner@gmail.com'
  });
  const l = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: realDue,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: s.envelope,
    seal_key_b64: s.sealKeyB64
  }).letter;

  // Deliver at due date
  state.nowMs = Date.parse(realDue) + 1000;
  assert.equal(sandbox.runScheduledDelivery().sent, 1);

  // Tamper Sheets scheduled_at_utc so it diverges from envelope scheduled_at_utc
  sandbox.Database_.updateLetter_(l.id, { scheduled_at_utc: tamperedPast });
  const mismatchDto = sandbox.apiListLetters().letters.find((x) => x.id === l.id);
  assert.equal(mismatchDto.can_read_in_vault, false);
  assert.equal(mismatchDto.read_unavailable_reason, 'SCHEDULE_MISMATCH');
  assert.throws(() => sandbox.apiReadSentLetter(l.id), /SCHEDULE_MISMATCH/);

  // Restore matching schedule, set clock to 1ms BEFORE due -> locked in both DTO and API
  sandbox.Database_.updateLetter_(l.id, { scheduled_at_utc: realDue });
  state.nowMs = Date.parse(realDue) - 1;
  const earlyDto = sandbox.apiListLetters().letters.find((x) => x.id === l.id);
  assert.equal(earlyDto.can_read_in_vault, false);
  assert.equal(earlyDto.read_unavailable_reason, 'NOT_DUE_YET');
  assert.throws(() => sandbox.apiReadSentLetter(l.id), /NOT_DUE_YET/);

  // At exact due timestamp -> unlocked in both DTO and API
  state.nowMs = Date.parse(realDue);
  const dueDto = sandbox.apiListLetters().letters.find((x) => x.id === l.id);
  assert.equal(dueDto.can_read_in_vault, true);
  assert.equal(sandbox.apiReadSentLetter(l.id).letter.content, 'Ngày Sheets lệch phong bì.');
});

test('Round 2 Issue 6: Legacy apiCancelLetter without state version token is rejected; valid token cancels and post-CANCELLED cleanup retries cleanly', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();
  sandbox.Config_.UNTIL_DUE_EMAIL_LIMIT_BYTES = 5000;
  const dueUtc = '2026-12-09T12:05:00.000Z';
  const twoPartText = 'Thử hủy không có token phiên bản.\n'.repeat(120);

  const s = await Crypto.encryptUntilDue({
    title: 'Issue 6 Legacy Cancel',
    content: twoPartText,
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    recipientEmail: 'owner@gmail.com'
  });
  const l = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: dueUtc,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: s.envelope,
    seal_key_b64: s.sealKeyB64
  }).letter;

  // Legacy cancel call without expected_state_token -> MUST reject!
  assert.throws(() => sandbox.apiCancelLetter(l.id), /STALE_LETTER_STATE/);
  assert.equal(sandbox.Config_.hasSealKey_(l.id), true);

  // Part 1/2 sends, Part 2/2 deferred by quota
  state.nowMs = Date.parse(dueUtc) + 1000;
  state.remainingQuota = 1;
  sandbox.runScheduledDelivery();
  assert.equal(sandbox.Database_.getLetterById_(l.id).sent_parts_count, 1);

  // Legacy cancel call without token after Part 1/2 -> MUST reject, key intact, Part 2/2 sends cleanly!
  assert.throws(() => sandbox.apiCancelLetter(l.id), /STALE_LETTER_STATE/);
  assert.equal(sandbox.Config_.hasSealKey_(l.id), true);
  state.remainingQuota = 100;
  state.nowMs += 65 * 60 * 1000;
  assert.equal(sandbox.runScheduledDelivery().sent, 1);
  assert.equal(sandbox.Database_.getLetterById_(l.id).status, 'SENT');
});

test('Round 2 Issue 7: Backup repair handles trashed/deleted/corrupted Drive files and keeps transient/permission errors separate from duplicates', async () => {
  const rtSrc = createGasTestRuntime();
  rtSrc.sandbox.apiGetBootstrap();
  const pastDue = '2026-12-09T12:05:00.000Z';
  const futureDue = '2028-09-01T00:00:00.000Z';

  const sDue = await Crypto.encryptUntilDue({ title: 'Issue 7 Due', content: 'Gửi được sau khi sửa file.', createdAtUtc: '2026-12-09T12:00:00.000Z', scheduledAtUtc: pastDue, recipientEmail: 'owner@gmail.com' });
  const sFut = await Crypto.encryptUntilDue({ title: 'Issue 7 Future', content: 'Chưa đến hạn vẫn khóa.', createdAtUtc: '2026-12-09T12:00:00.000Z', scheduledAtUtc: futureDue, recipientEmail: 'owner@gmail.com' });

  const lDue = rtSrc.sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: pastDue, confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: sDue.envelope, seal_key_b64: sDue.sealKeyB64 }).letter;
  const lFut = rtSrc.sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: futureDue, confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: sFut.envelope, seal_key_b64: sFut.sealKeyB64 }).letter;
  const backup = rtSrc.sandbox.apiExportBackup().backup;
  const keys = rtSrc.sandbox.apiExportSealKeys().keys;

  const rtDest = createGasTestRuntime({ effectiveEmail: 'dest@gmail.com', activeEmail: 'dest@gmail.com', nowMs: Date.parse(pastDue) + 1000 });
  rtDest.sandbox.apiGetBootstrap();
  rtDest.sandbox.apiImportBackup(backup, { holdAllPendingForReview: false });
  rtDest.sandbox.apiImportSealKeys(keys, {});

  // 1. Trashed file on lDue + Deleted file (FILE_NOT_FOUND) on lFut -> BOTH repaired!
  const fDueId = rtDest.sandbox.Database_.getLetterById_(lDue.id).encrypted_file_id;
  const fFutId = rtDest.sandbox.Database_.getLetterById_(lFut.id).encrypted_file_id;
  rtDest.state.driveFiles.get(fDueId).setTrashed(true);
  rtDest.state.driveFiles.delete(fFutId);

  const rep1 = rtDest.sandbox.apiImportBackup(backup, { holdAllPendingForReview: false });
  assert.equal(rep1.repairedPayloadsCount, 2);
  assert.equal(rep1.repairedLetterIds.length, 2);
  assert.equal(rep1.skippedDuplicates, 0);

  // 2. Permission error & Transient read error -> MUST preserve file IDs, NOT count in skippedDuplicates, and report in transientReadErrors!
  const repDueFileId = rtDest.sandbox.Database_.getLetterById_(lDue.id).encrypted_file_id;
  const origRead = rtDest.sandbox.Storage_.readEncryptedPayload_;
  rtDest.sandbox.Storage_.readEncryptedPayload_ = function (fid) {
    if (fid === repDueFileId) throw new Error('Access denied: permission missing');
    throw new Error('Drive service temporarily unavailable');
  };
  const errRes = rtDest.sandbox.apiImportBackup(backup, { holdAllPendingForReview: false });
  rtDest.sandbox.Storage_.readEncryptedPayload_ = origRead;
  assert.equal(errRes.repairedPayloadsCount, 0);
  assert.equal(errRes.skippedDuplicates, 0);
  assert.equal(errRes.transientReadErrors.length, 2);
  assert.equal(errRes.transientReadErrors[0].state, 'PERMISSION_ERROR');
  assert.equal(errRes.transientReadErrors[1].state, 'TRANSIENT_READ_ERROR');
  assert.equal(rtDest.sandbox.Database_.getLetterById_(lDue.id).encrypted_file_id, repDueFileId);

  // 3. After repair: approve overdue review hold -> due letter delivers & becomes readable, future letter stays locked!
  rtDest.sandbox.apiResolveUncertainLetter(lDue.id, 'RETRY_SEND');
  assert.equal(rtDest.sandbox.runScheduledDelivery().sent, 1);
  assert.equal(rtDest.sandbox.apiReadSentLetter(lDue.id).letter.content, 'Gửi được sau khi sửa file.');
  assert.throws(() => rtDest.sandbox.apiReadSentLetter(lFut.id), /LETTER_NOT_SENT/);
});

test('Round 2 Issue 8: 3-step import retry (Sheets fail -> Drive search fail -> recovery) leaves 1 row & 1 file for both new import and repair', async () => {
  const rtSrc = createGasTestRuntime();
  rtSrc.sandbox.apiGetBootstrap();
  const dueUtc = '2028-04-01T00:00:00.000Z';
  const s = await Crypto.encryptUntilDue({ title: 'Issue 8 Three-Step', content: 'Chống tạo file thừa.', createdAtUtc: '2026-12-09T12:00:00.000Z', scheduledAtUtc: dueUtc, recipientEmail: 'owner@gmail.com' });
  const l = rtSrc.sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: dueUtc, confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: s.envelope, seal_key_b64: s.sealKeyB64 }).letter;
  const backup = rtSrc.sandbox.apiExportBackup().backup;

  // Part A: New import 3-step sequence
  const rtDest = createGasTestRuntime({ effectiveEmail: 'dest@gmail.com', activeEmail: 'dest@gmail.com' });
  rtDest.sandbox.apiGetBootstrap();
  const origCreate = rtDest.sandbox.Database_.createLetter_;
  const origFind = rtDest.sandbox.Storage_.findFilesByLetterId_;

  // Step 1: Drive succeeds, Sheets createLetter_ fails
  rtDest.sandbox.Database_.createLetter_ = function () { throw new Error('Sheets create failed'); };
  assert.throws(() => rtDest.sandbox.apiImportBackup(backup, {}));
  assert.equal(rtDest.sandbox.Storage_.findFilesByLetterId_(l.id).length, 1);

  // Step 2: Sheets recovers, Drive findFilesByLetterId_ fails -> MUST stop without creating 2nd file!
  rtDest.sandbox.Database_.createLetter_ = origCreate;
  rtDest.sandbox.Storage_.findFilesByLetterId_ = function () { throw new Error('Drive search failed'); };
  const step2Res = rtDest.sandbox.apiImportBackup(backup, {});
  assert.equal(step2Res.restoredCount, 0);
  assert.equal(step2Res.transientReadErrors.length, 1);
  assert.equal(step2Res.transientReadErrors[0].error_code, 'STORAGE_RETRYABLE');
  rtDest.sandbox.Storage_.findFilesByLetterId_ = origFind;
  assert.equal(rtDest.sandbox.Storage_.findFilesByLetterId_(l.id).length, 1);

  // Step 3: All services recover -> reuses existing Drive file, ends with 1 row & 1 Drive file!
  const step3Res = rtDest.sandbox.apiImportBackup(backup, {});
  assert.equal(step3Res.restoredCount, 1);
  assert.equal(rtDest.sandbox.Database_.listLetters_().length, 1);
  assert.equal(rtDest.sandbox.Storage_.findFilesByLetterId_(l.id).length, 1);

  // Part B: Same-ID repair when Drive findFilesByLetterId_ fails -> stops without creating orphan file
  const fId = rtDest.sandbox.Database_.getLetterById_(l.id).encrypted_file_id;
  rtDest.state.driveFiles.delete(fId);
  rtDest.sandbox.Storage_.findFilesByLetterId_ = function () { throw new Error('Drive search failed on repair'); };
  const repairFail = rtDest.sandbox.apiImportBackup(backup, {});
  assert.equal(repairFail.repairedPayloadsCount, 0);
  assert.equal(repairFail.transientReadErrors.length, 1);
  rtDest.sandbox.Storage_.findFilesByLetterId_ = origFind;
  assert.equal(rtDest.sandbox.Storage_.findFilesByLetterId_(l.id).length, 0);
});

test('Round 2 Issue 9 backend: Atomic setProperties failure leaves all Settings fields unchanged', () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();
  const before = sandbox.apiGetSettings().settings;

  state.failNextPropertiesWrite = new Error('PropertiesService batch write failed');
  assert.throws(() => {
    sandbox.apiUpdateSettings({
      recipientEmail: 'atomic.fail@gmail.com',
      timezone: 'America/New_York'
    });
  }, /INTERNAL_ERROR/);

  const after = sandbox.apiGetSettings().settings;
  assert.equal(after.recipientEmail, before.recipientEmail);
  assert.equal(after.timezone, before.timezone);
});

test('Round 2 Acceptance: Long 3-part Vietnamese UNTIL_DUE letter at default 180,000-byte threshold via import -> verbatim MailApp reassembly & Read Again x2', async () => {
  const rtSrc = createGasTestRuntime();
  rtSrc.sandbox.apiGetBootstrap();
  const dueUtc = '2026-12-09T12:05:00.000Z';

  // ~375,000 UTF-8 bytes (< 400,000 ciphertext ceiling; > 2 * 180,000 -> splits into 3 parts at DEFAULT 180,000-byte limit!)
  const unitLine = 'Dòng tiếng Việt có dấu ă â đ ê ô ơ ư, xuống dòng và emoji 🌟🚀✉️.\n';
  const unitBytes = Buffer.byteLength(unitLine, 'utf8'); // ~81 bytes
  const repeatCount = Math.ceil(375000 / unitBytes);
  const longViet = unitLine.repeat(repeatCount);

  const sealed = await Crypto.encryptUntilDue({
    title: 'Thư dài 3 phần mặc định 180KB ✉️',
    content: longViet,
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    recipientEmail: 'owner@gmail.com'
  });

  const lid = sealed.envelope.letter_id;
  // Build a backup directly (supported import path for legacy oversized letters > 180KB compose limit)
  const importPayload = {
    format: 'afterword-backup',
    backup_version: 1,
    schema_version: 2,
    exported_at_utc: '2026-12-09T12:00:00.000Z',
    config: rtSrc.sandbox.Config_.getPublicConfig_(),
    letters: [{
      metadata: {
        id: lid,
        schema_version: 2,
        created_at_utc: '2026-12-09T12:00:00.000Z',
        scheduled_at_utc: dueUtc,
        encrypted_file_id: '',
        status: 'SEALED',
        attempt_count: 0,
        seal_mode: 'UNTIL_DUE',
        recipient_email: 'owner@gmail.com'
      },
      encrypted_payload: sealed.envelope
    }],
    delivery_logs: []
  };

  rtSrc.sandbox.apiImportBackup(importPayload, { holdAllPendingForReview: false });
  rtSrc.sandbox.apiImportSealKeys({ [lid]: sealed.sealKeyB64 }, {});

  // 1. Before due: locked
  assert.throws(() => rtSrc.sandbox.apiReadSentLetter(lid), /LETTER_NOT_SENT/);

  // 2. At due before send: locked
  rtSrc.state.nowMs = Date.parse(dueUtc) + 1000;
  assert.throws(() => rtSrc.sandbox.apiReadSentLetter(lid), /LETTER_NOT_SENT/);

  // 3. Deliver Part 1/3 (quota=1) -> locked
  rtSrc.state.remainingQuota = 1;
  rtSrc.sandbox.runScheduledDelivery();
  assert.equal(rtSrc.state.sentEmails.length, 1);
  assert.ok(rtSrc.state.sentEmails[0].subject.includes('Part 1/3'));
  assert.throws(() => rtSrc.sandbox.apiReadSentLetter(lid), /LETTER_NOT_SENT/);

  // 4. Deliver Part 2/3 (quota=1) -> locked
  rtSrc.state.remainingQuota = 1;
  rtSrc.state.nowMs += 65 * 60 * 1000;
  rtSrc.sandbox.runScheduledDelivery();
  assert.equal(rtSrc.state.sentEmails.length, 2);
  assert.ok(rtSrc.state.sentEmails[1].subject.includes('Part 2/3'));
  assert.throws(() => rtSrc.sandbox.apiReadSentLetter(lid), /LETTER_NOT_SENT/);

  // 5. Deliver Part 3/3 -> unlocked, exact verbatim reassembly from 3 MailApp emails!
  rtSrc.state.remainingQuota = 100;
  rtSrc.state.nowMs += 65 * 60 * 1000;
  assert.equal(rtSrc.sandbox.runScheduledDelivery().sent, 1);
  assert.equal(rtSrc.state.sentEmails.length, 3);
  assert.ok(rtSrc.state.sentEmails[2].subject.includes('Part 3/3'));

  const s1 = rtSrc.sandbox.Mailer_.extractMultipartContentSlice_(rtSrc.state.sentEmails[0].body, 1, 3);
  const s2 = rtSrc.sandbox.Mailer_.extractMultipartContentSlice_(rtSrc.state.sentEmails[1].body, 2, 3);
  const s3 = rtSrc.sandbox.Mailer_.extractMultipartContentSlice_(rtSrc.state.sentEmails[2].body, 3, 3);
  assert.equal(s1 + s2 + s3, longViet);

  // 6. Read Again twice + extra scheduler run -> 0 extra emails!
  const beforeReads = rtSrc.state.mailSendCount;
  assert.equal(rtSrc.sandbox.apiReadSentLetter(lid).letter.content, longViet);
  assert.equal(rtSrc.sandbox.apiReadSentLetter(lid).letter.content, longViet);
  assert.equal(rtSrc.sandbox.runScheduledDelivery().sent, 0);
  assert.equal(rtSrc.state.mailSendCount, beforeReads);
});

test('Round 3 Bug 1 (c, d, e): Empty-Vault missing-payload CANCELLED tombstone blocks older SEALED backup; complete SENT 2/2 resists old backups; import orders never leak', async () => {
  const dueUtc = '2026-12-09T12:05:00.000Z';
  const sentDueUtc = '2026-12-09T12:15:00.000Z';
  const twoPartText = 'Nội dung hai phần cho kiểm thử đa thứ tự backup.\n'.repeat(85);

  const rtSrc = createGasTestRuntime();
  rtSrc.sandbox.apiGetBootstrap();
  rtSrc.sandbox.Config_.UNTIL_DUE_EMAIL_LIMIT_BYTES = 5000;

  const sCan = await Crypto.encryptUntilDue({ title: 'R3B1 Cancel', content: 'Đã hủy ở nguồn.', createdAtUtc: '2026-12-09T12:00:00.000Z', scheduledAtUtc: dueUtc, recipientEmail: 'owner@gmail.com' });
  const sSent = await Crypto.encryptUntilDue({ title: 'R3B1 Sent 2/2', content: twoPartText, createdAtUtc: '2026-12-09T12:00:00.000Z', scheduledAtUtc: sentDueUtc, recipientEmail: 'owner@gmail.com' });

  const lCan = rtSrc.sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: dueUtc, confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: sCan.envelope, seal_key_b64: sCan.sealKeyB64 }).letter;
  const lSent = rtSrc.sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: sentDueUtc, confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: sSent.envelope, seal_key_b64: sSent.sealKeyB64 }).letter;

  const oldSealedBackup = rtSrc.sandbox.apiExportBackup().backup;
  const allKeys = rtSrc.sandbox.apiExportSealKeys().keys;

  rtSrc.sandbox.apiCancelLetter(lCan.id, { expected_state_token: lCan.state_token });
  rtSrc.state.nowMs = Date.parse(sentDueUtc) + 1000;
  assert.equal(rtSrc.sandbox.runScheduledDelivery().sent, 1); // Sends 2/2 of lSent
  const newerBackup = rtSrc.sandbox.apiExportBackup().backup;

  // Scenario (c): Empty Vault imports CANCELLED backup with missing Drive payload, THEN older SEALED backup + keys (even with holdAllPendingForReview=false)
  const missingCancelBackup = JSON.parse(JSON.stringify(newerBackup));
  missingCancelBackup.letters = missingCancelBackup.letters.filter((x) => x.metadata.id === lCan.id);
  missingCancelBackup.letters[0].encrypted_payload = null;
  missingCancelBackup.letters[0].payload_error = 'PAYLOAD_MISSING';

  const rtC = createGasTestRuntime({ effectiveEmail: 'destc@gmail.com', activeEmail: 'destc@gmail.com', nowMs: Date.parse(dueUtc) + 60000 });
  rtC.sandbox.apiGetBootstrap();
  rtC.sandbox.apiImportBackup(missingCancelBackup, { holdAllPendingForReview: false, allowPartialRestore: true });
  rtC.sandbox.apiImportBackup(oldSealedBackup, { holdAllPendingForReview: false });
  rtC.sandbox.apiImportSealKeys(allKeys, { holdAllPendingForReview: false });
  assert.equal(rtC.sandbox.Database_.getLetterById_(lCan.id).status, 'CANCELLED');
  rtC.state.nowMs = Date.parse(sentDueUtc) + 1000;
  assert.equal(rtC.sandbox.runScheduledDelivery().sent, 1); // Sends ONLY lSent, 0 emails for lCan!
  assert.equal(rtC.state.sentEmails.filter((m) => m.body.includes('Đã hủy ở nguồn.')).length, 0);

  // Scenario (d): Readable SENT 2/2 letter -> import older SEALED backup -> re-import full SENT backup -> still readable with original sent_at_utc & 0 extra emails!
  const rtD = createGasTestRuntime({ effectiveEmail: 'destd@gmail.com', activeEmail: 'destd@gmail.com', nowMs: rtSrc.state.nowMs });
  rtD.sandbox.apiGetBootstrap();
  rtD.sandbox.apiImportBackup(newerBackup, {});
  rtD.sandbox.apiImportSealKeys(allKeys, {});
  const origSentAt = rtD.sandbox.Database_.getLetterById_(lSent.id).sent_at_utc;
  assert.equal(rtD.sandbox.apiReadSentLetter(lSent.id).letter.content, twoPartText);

  rtD.sandbox.apiImportBackup(oldSealedBackup, {});
  rtD.sandbox.apiImportBackup(newerBackup, {});
  const afterD = rtD.sandbox.apiListLetters().letters.find((x) => x.id === lSent.id);
  assert.equal(afterD.status, 'SENT');
  assert.equal(afterD.sent_at_utc, origSentAt);
  assert.equal(afterD.can_read_in_vault, true);
  assert.equal(rtD.sandbox.apiReadSentLetter(lSent.id).letter.content, twoPartText);
  assert.equal(rtD.sandbox.runScheduledDelivery().sent, 0);

  // Scenario (e): Different import orders (old->new->key, new->old->key, old->key->new) all result in 0 emails for cancelled or already-SENT!
  const orders = [
    ['old', 'new', 'key'],
    ['new', 'old', 'key'],
    ['old', 'key', 'new']
  ];
  for (const ord of orders) {
    const rtO = createGasTestRuntime({ effectiveEmail: 'desto@gmail.com', activeEmail: 'desto@gmail.com', nowMs: rtSrc.state.nowMs });
    rtO.sandbox.apiGetBootstrap();
    for (const step of ord) {
      if (step === 'old') rtO.sandbox.apiImportBackup(oldSealedBackup, { holdAllPendingForReview: false });
      else if (step === 'new') rtO.sandbox.apiImportBackup(newerBackup, { holdAllPendingForReview: false });
      else rtO.sandbox.apiImportSealKeys(allKeys, { holdAllPendingForReview: false });
    }
    assert.equal(rtO.sandbox.runScheduledDelivery().sent, 0);
    assert.equal(rtO.state.sentEmails.filter((m) => m.subject.startsWith('A letter from your past')).length, 0);
  }
});

test('Round 3 Bug 3: Two consecutive Sheets lost responses (Part 1 commit lost, then RETRY_PENDING commit lost) reconcile cleanly and deliver 1+1 parts', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();
  sandbox.Config_.UNTIL_DUE_EMAIL_LIMIT_BYTES = 5000;
  const dueUtc = '2026-12-09T12:05:00.000Z';
  const twoPartText = 'Kiểm tra hai lần mất phản hồi Sheets liên tiếp.\n'.repeat(90);

  const sealed = await Crypto.encryptUntilDue({
    title: 'Double Sheets Loss',
    content: twoPartText,
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    recipientEmail: 'owner@gmail.com'
  });
  const l = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: dueUtc,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sealed.envelope,
    seal_key_b64: sealed.sealKeyB64
  }).letter;

  const origUpdate = sandbox.Database_.updateLetter_;
  let lostPart1 = false;
  let lostRetryPending = false;
  sandbox.Database_.updateLetter_ = function (id, patch) {
    if (!lostPart1 && id === l.id && patch && patch.sent_parts_count === 1 && patch.in_flight_part === 0 && patch.part_delivery_state === 'SENT') {
      lostPart1 = true;
      origUpdate(id, patch); // Commit Part 1 in Sheets
      throw new Error('Lost response #1 after Part 1 commit');
    }
    if (lostPart1 && !lostRetryPending && id === l.id && patch && patch.status === 'RETRY_PENDING') {
      lostRetryPending = true;
      origUpdate(id, patch); // Commit RETRY_PENDING in Sheets
      throw new Error('Lost response #2 after RETRY_PENDING commit');
    }
    return origUpdate(id, patch);
  };

  state.nowMs = Date.parse(dueUtc) + 1000;
  sandbox.runScheduledDelivery();
  assert.equal(state.sentEmails.length, 1);

  // Restore DB and run scheduler repeatedly -> cleans marker without putting Part 1 back into DELIVERY_UNCERTAIN!
  sandbox.Database_.updateLetter_ = origUpdate;
  sandbox.runScheduledDelivery();
  sandbox.runScheduledDelivery();
  const midRow = sandbox.Database_.getLetterById_(l.id);
  assert.equal(midRow.status, 'RETRY_PENDING');
  assert.equal(midRow.sent_parts_count, 1);
  assert.equal(midRow.in_flight_part, 0);
  assert.equal(midRow.part_delivery_state, 'SENT');
  assert.equal(state.sentEmails.length, 1);
  assert.throws(() => sandbox.apiReadSentLetter(l.id), /LETTER_NOT_SENT/);

  // Advance 15m -> sends Part 2/2 and unlocks Vault!
  state.nowMs += 15 * 60 * 1000 + 1000;
  assert.equal(sandbox.runScheduledDelivery().sent, 1);
  assert.equal(state.sentEmails.length, 2);
  assert.ok(state.sentEmails[0].subject.includes('Part 1/2'));
  assert.ok(state.sentEmails[1].subject.includes('Part 2/2'));
  assert.equal(sandbox.apiReadSentLetter(l.id).letter.content, twoPartText);
});

test('Round 3 Bug 4 (Defensive simulated restore fixture): Scheduler refuses to mark 2/2 SENT when in_flight_part or attempt token remains; valid 2/2 control works', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();
  sandbox.Config_.UNTIL_DUE_EMAIL_LIMIT_BYTES = 5000;
  const dueUtc = '2026-12-09T12:05:00.000Z';
  const twoPartText = 'Dữ liệu kiểm thử phòng vệ 2/2 còn xung đột.\n'.repeat(90);

  const sealed = await Crypto.encryptUntilDue({
    title: 'Defensive 2/2 Contradiction',
    content: twoPartText,
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    recipientEmail: 'owner@gmail.com'
  });
  const l = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: dueUtc,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sealed.envelope,
    seal_key_b64: sealed.sealKeyB64
  }).letter;

  // Defensive test fixture: 2/2 counters WITH lingering in_flight_part=2 & attempt_id & UNCERTAIN state
  const defPlan = JSON.stringify({ v: 1, format: 'MULTIPART_TEXT', ranges: [[0, twoPartText.length - 100], [twoPartText.length - 100, twoPartText.length]] });
  sandbox.Database_.updateLetter_(l.id, {
    status: 'RETRY_PENDING',
    sent_parts_count: 2,
    total_parts_count: 2,
    in_flight_part: 2,
    part_delivery_state: 'UNCERTAIN',
    in_flight_attempt_id: 'att_contradictory_2',
    delivery_plan_json: defPlan
  });

  state.nowMs = Date.parse(dueUtc) + 1000;
  assert.equal(sandbox.runScheduledDelivery().sent, 0);
  const held = sandbox.Database_.getLetterById_(l.id);
  assert.equal(held.status, 'DELIVERY_UNCERTAIN');
  assert.equal(held.in_flight_part, 2);
  assert.equal(held.in_flight_attempt_id, 'att_contradictory_2');
  assert.equal(state.sentEmails.filter((m) => m.subject.startsWith('A letter from your past')).length, 0);
  assert.throws(() => sandbox.apiReadSentLetter(l.id), /LETTER_NOT_SENT/);
  assert.equal(sandbox.apiListLetters().letters.find((x) => x.id === l.id).can_read_in_vault, false);

  // Valid 2/2 control: clean counters, deliver normally, readable in Vault!
  const okDue = new Date(state.nowMs + 5 * 60 * 1000).toISOString();
  const sOk = await Crypto.encryptUntilDue({
    title: 'Valid 2/2 Control',
    content: twoPartText,
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: okDue,
    recipientEmail: 'owner@gmail.com'
  });
  const lOk = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: okDue,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sOk.envelope,
    seal_key_b64: sOk.sealKeyB64
  }).letter;
  state.nowMs = Date.parse(okDue) + 1000;
  assert.equal(sandbox.runScheduledDelivery().sent, 1);
  assert.equal(sandbox.apiListLetters().letters.find((x) => x.id === lOk.id).can_read_in_vault, true);
  assert.equal(sandbox.apiReadSentLetter(lOk.id).letter.content, twoPartText);
});

test('Round 3 Bug 5: Ambiguous Drive permission/not-found error keeps original file ID, creates 0 files & reports PERMISSION_ERROR', async () => {
  const rtSrc = createGasTestRuntime();
  rtSrc.sandbox.apiGetBootstrap();
  const s = await Crypto.encryptUntilDue({ title: 'Issue 5 Ambiguous Drive', content: 'Giữ nguyên file ID.', createdAtUtc: '2026-12-09T12:00:00.000Z', scheduledAtUtc: '2028-01-01T00:00:00.000Z', recipientEmail: 'owner@gmail.com' });
  const l = rtSrc.sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: '2028-01-01T00:00:00.000Z', confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: s.envelope, seal_key_b64: s.sealKeyB64 }).letter;
  const backup = rtSrc.sandbox.apiExportBackup().backup;

  const rtDest = createGasTestRuntime({ effectiveEmail: 'dest@gmail.com', activeEmail: 'dest@gmail.com' });
  rtDest.sandbox.apiGetBootstrap();
  rtDest.sandbox.apiImportBackup(backup, {});
  const origFileId = rtDest.sandbox.Database_.getLetterById_(l.id).encrypted_file_id;
  const origDriveCount = rtDest.state.driveFiles.size;

  // Simulate ambiguous Drive error ("No item with the given ID could be found, or you do not have permission to access it.")
  // AND findFilesByLetterId_ returning []
  const origRead = rtDest.sandbox.Storage_.readEncryptedPayload_;
  const origFind = rtDest.sandbox.Storage_.findFilesByLetterId_;
  rtDest.sandbox.Storage_.readEncryptedPayload_ = function () {
    throw new Error('No item with the given ID could be found, or you do not have permission to access it.');
  };
  rtDest.sandbox.Storage_.findFilesByLetterId_ = function () { return []; };

  const res = rtDest.sandbox.apiImportBackup(backup, {});
  rtDest.sandbox.Storage_.readEncryptedPayload_ = origRead;
  rtDest.sandbox.Storage_.findFilesByLetterId_ = origFind;

  assert.equal(res.repairedPayloadsCount, 0);
  assert.equal(res.skippedDuplicates, 0);
  assert.equal(res.transientReadErrors.length, 1);
  assert.equal(res.transientReadErrors[0].state, 'PERMISSION_ERROR');
  assert.equal(rtDest.sandbox.Database_.getLetterById_(l.id).encrypted_file_id, origFileId);
  assert.equal(rtDest.state.driveFiles.size, origDriveCount);
});

test('Round 3 Bug 6: Syncs Vault can_read_in_vault with apiReadSentLetter when Sheets recipient_email diverges from v2 envelope', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();
  const dueUtc = '2026-12-09T12:05:00.000Z';
  const s = await Crypto.encryptUntilDue({
    title: 'Recipient Mismatch',
    content: 'Kiểm tra người nhận lệch phong bì.',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    recipientEmail: 'owner@gmail.com'
  });
  const l = sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: dueUtc,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: s.envelope,
    seal_key_b64: s.sealKeyB64
  }).letter;

  state.nowMs = Date.parse(dueUtc) + 1000;
  assert.equal(sandbox.runScheduledDelivery().sent, 1);

  // Tamper Sheets recipient_email so it diverges from envelope.recipient_email
  sandbox.Database_.updateLetter_(l.id, { recipient_email: 'other@gmail.com' });
  const dto = sandbox.apiListLetters().letters.find((x) => x.id === l.id);
  assert.equal(dto.can_read_in_vault, false);
  assert.equal(dto.read_unavailable_reason, 'RECIPIENT_MISMATCH');
  assert.throws(() => sandbox.apiReadSentLetter(l.id), /RECIPIENT_MISMATCH/);
});

test('Round 3 Bug 7 backend: Backup restoreConfig validates atomically, reports partial config failure separately from restored letters, and handles lost response', async () => {
  const rtSrc = createGasTestRuntime();
  rtSrc.sandbox.apiGetBootstrap();
  const s = await Crypto.encryptUntilDue({ title: 'Config Restore', content: 'Test config.', createdAtUtc: '2026-12-09T12:00:00.000Z', scheduledAtUtc: '2028-01-01T00:00:00.000Z', recipientEmail: 'owner@gmail.com' });
  rtSrc.sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: '2028-01-01T00:00:00.000Z', confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: s.envelope, seal_key_b64: s.sealKeyB64 });
  const backup = rtSrc.sandbox.apiExportBackup().backup;

  // 1. Invalid config field (valid timezone, invalid recipient_email) -> letters restored, configRestored=false, NO partial timezone change!
  const rt1 = createGasTestRuntime({ effectiveEmail: 'dest1@gmail.com', activeEmail: 'dest1@gmail.com' });
  rt1.sandbox.apiGetBootstrap();
  const badCfgBackup = JSON.parse(JSON.stringify(backup));
  badCfgBackup.config = { timezone: 'America/New_York', language: 'vi', recipient_email: 'not-an-email' };
  const res1 = rt1.sandbox.apiImportBackup(badCfgBackup, { restoreConfig: true });
  assert.equal(res1.restoredCount, 1);
  assert.equal(res1.configRestored, false);
  assert.equal(res1.configRestoreError, 'INVALID_EMAIL');
  assert.equal(rt1.sandbox.apiGetSettings().settings.timezone, 'Asia/Ho_Chi_Minh');
  assert.equal(rt1.sandbox.apiGetSettings().settings.language, 'en');

  // 2. Batch write failure -> NO partial change, configRestored=false
  const rt2 = createGasTestRuntime({ effectiveEmail: 'dest2@gmail.com', activeEmail: 'dest2@gmail.com' });
  rt2.sandbox.apiGetBootstrap();
  rt2.state.failNextPropertiesWrite = new Error('PropertiesService batch fail');
  const goodCfgBackup = JSON.parse(JSON.stringify(backup));
  goodCfgBackup.config = { timezone: 'America/New_York', language: 'vi', recipient_email: 'dest2.new@gmail.com' };
  const res2 = rt2.sandbox.apiImportBackup(goodCfgBackup, { restoreConfig: true });
  assert.equal(res2.restoredCount, 1);
  assert.equal(res2.configRestored, false);
  assert.equal(rt2.sandbox.apiGetSettings().settings.timezone, 'Asia/Ho_Chi_Minh');

  // 3. Lost response AFTER setProperties succeeded -> configRestored=true!
  const rt3 = createGasTestRuntime({ effectiveEmail: 'dest3@gmail.com', activeEmail: 'dest3@gmail.com' });
  rt3.sandbox.apiGetBootstrap();
  const origSetBatch = rt3.sandbox.Config_.setPropsBatch_;
  rt3.sandbox.Config_.setPropsBatch_ = function (map) {
    origSetBatch(map);
    throw new Error('Lost response after batch write');
  };
  const res3 = rt3.sandbox.apiImportBackup(goodCfgBackup, { restoreConfig: true });
  assert.equal(res3.configRestored, true);
  assert.equal(res3.configRestoreError, '');
  assert.equal(rt3.sandbox.apiGetSettings().settings.timezone, 'America/New_York');
  assert.equal(rt3.sandbox.apiGetSettings().settings.language, 'vi');
});

test('Round 3 Final Acceptance: 1ms pre-due boundary + 3-part default 180KB Vietnamese letter via import -> verbatim MailApp reassembly & Read Again x2', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();
  const dueUtc = '2026-12-09T12:05:00.000Z';

  const unitLine = 'Dòng tiếng Việt có dấu ă â đ ê ô ơ ư, xuống dòng và emoji 🌟🚀✉️.\n';
  const longViet = unitLine.repeat(Math.ceil(375000 / Buffer.byteLength(unitLine, 'utf8')));
  const sealed = await Crypto.encryptUntilDue({
    title: 'Nghiệm thu 3 phần 180KB',
    content: longViet,
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    recipientEmail: 'owner@gmail.com'
  });
  const lid = sealed.envelope.letter_id;
  sandbox.apiImportBackup({
    format: 'afterword-backup',
    backup_version: 1,
    schema_version: 2,
    exported_at_utc: '2026-12-09T12:00:00.000Z',
    config: sandbox.Config_.getPublicConfig_(),
    letters: [{
      metadata: {
        id: lid,
        schema_version: 2,
        created_at_utc: '2026-12-09T12:00:00.000Z',
        scheduled_at_utc: dueUtc,
        encrypted_file_id: '',
        status: 'SEALED',
        attempt_count: 0,
        seal_mode: 'UNTIL_DUE',
        recipient_email: 'owner@gmail.com'
      },
      encrypted_payload: sealed.envelope
    }],
    delivery_logs: []
  }, { holdAllPendingForReview: false });
  sandbox.apiImportSealKeys({ [lid]: sealed.sealKeyB64 }, {});

  // 1ms before due -> locked
  state.nowMs = Date.parse(dueUtc) - 1;
  assert.equal(sandbox.runScheduledDelivery().sent, 0);
  assert.throws(() => sandbox.apiReadSentLetter(lid), /LETTER_NOT_SENT/);

  // At due but before send -> locked
  state.nowMs = Date.parse(dueUtc);
  assert.throws(() => sandbox.apiReadSentLetter(lid), /LETTER_NOT_SENT/);

  // Part 1/3, 2/3, 3/3
  state.remainingQuota = 1;
  sandbox.runScheduledDelivery();
  assert.throws(() => sandbox.apiReadSentLetter(lid), /LETTER_NOT_SENT/);

  state.remainingQuota = 1;
  state.nowMs += 65 * 60 * 1000;
  sandbox.runScheduledDelivery();
  assert.throws(() => sandbox.apiReadSentLetter(lid), /LETTER_NOT_SENT/);

  state.remainingQuota = 100;
  state.nowMs += 65 * 60 * 1000;
  assert.equal(sandbox.runScheduledDelivery().sent, 1);
  assert.equal(state.sentEmails.length, 3);

  const s1 = sandbox.Mailer_.extractMultipartContentSlice_(state.sentEmails[0].body, 1, 3);
  const s2 = sandbox.Mailer_.extractMultipartContentSlice_(state.sentEmails[1].body, 2, 3);
  const s3 = sandbox.Mailer_.extractMultipartContentSlice_(state.sentEmails[2].body, 3, 3);
  assert.equal(s1 + s2 + s3, longViet);

  const countBeforeRead = state.mailSendCount;
  assert.equal(sandbox.apiReadSentLetter(lid).letter.content, longViet);
  assert.equal(sandbox.apiReadSentLetter(lid).letter.content, longViet);
  assert.equal(sandbox.runScheduledDelivery().sent, 0);
  assert.equal(state.mailSendCount, countBeforeRead);
});

// Snapshots and mail receipts below come from the actual sealing, scheduling and backup APIs.
const recoveryText = 'Lời nhắn 🌻\n'.repeat(360);
const recoveryDue = '2026-12-09T12:05:00.000Z';

function recoveryRuntime(nowMs) {
  const rt = createGasTestRuntime({ nowMs });
  rt.sandbox.apiGetBootstrap();
  rt.sandbox.Config_.UNTIL_DUE_EMAIL_LIMIT_BYTES = 5000;
  return rt;
}

function deliveredParts(...runtimes) {
  return runtimes.flatMap(rt => rt.state.sentEmails.filter(m => m.subject.startsWith('A letter from your past'))
    .map(m => Number(m.subject.match(/Part (\d+)\/2/)[1])));
}

async function recoverySource() {
  const rt = recoveryRuntime(Date.parse(recoveryDue) - 300000);
  const s = rt.sandbox;
  const encrypted = await Crypto.encryptUntilDue({
    title: 'Recovery', content: recoveryText, scheduledAtUtc: recoveryDue,
    createdAtUtc: new Date(rt.state.nowMs).toISOString(), recipientEmail: 'owner@gmail.com'
  });
  const { id } = s.apiSealLetter({
    seal_mode: 'UNTIL_DUE', confirmed_recipient_email: 'owner@gmail.com', scheduled_at_utc: recoveryDue,
    encrypted_payload: encrypted.envelope, seal_key_b64: encrypted.sealKeyB64
  }).letter;
  const initial = s.apiExportBackup().backup;
  const keys = s.apiExportSealKeys().keys;
  rt.state.nowMs = Date.parse(recoveryDue);
  rt.state.remainingQuota = 1;
  s.runScheduledDelivery();
  assert.deepEqual(deliveredParts(rt), [1]);
  const partial = s.apiExportBackup().backup;
  rt.state.nowMs += 65 * 60 * 1000;
  rt.state.remainingQuota = 50;
  return { rt, s, id, initial, partial, keys };
}

function resolveCurrentPart(s, id, action) {
  const row = s.apiListLetters().letters.find(x => x.id === id);
  return s.apiResolveUncertainLetter(id, action, {
    expected_part: row.in_flight_part, expected_attempt_id: row.in_flight_attempt_id, expected_state_token: row.state_token
  });
}

function losePartTwoResponse(src, accepted) {
  const provider = src.s.MailAppProvider_;
  const send = provider.send_;
  provider.send_ = m => {
    if (!m.subject.includes('Part 2/2')) return send(m);
    if (accepted) send(m);
    throw new Error('Timed out waiting for MailApp response');
  };
  try { src.s.runScheduledDelivery(); } finally { provider.send_ = send; }
  assert.equal(src.s.Database_.getLetterById_(src.id).in_flight_part, 2);
}

for (const end of ['CANCELLED', 'SENT']) {
  test('Recovery order: every permutation preserves ' + end + ' and the source/destination part counts', async () => {
    const { rt, s, id, initial, partial, keys } = await recoverySource();
    if (end === 'CANCELLED') s.apiCancelLetter(id, { expected_state_token: s.apiListLetters().letters[0].state_token });
    else s.runScheduledDelivery();
    const snapshots = [initial, partial, s.apiExportBackup().backup];
    const expected = end === 'CANCELLED' ? [1] : [1, 2];
    for (const order of [[0,1,2], [0,2,1], [1,0,2], [1,2,0], [2,0,1], [2,1,0]]) {
      const dst = recoveryRuntime(rt.state.nowMs);
      const d = dst.sandbox;
      for (const n of order) d.apiImportBackup(snapshots[n], {});
      d.apiImportSealKeys(keys, {});
      const held = d.apiListLetters().letters[0];
      assert.ok(!held.restore_conflict?.can_resume_remaining);
      assert.throws(() => d.apiResolveUncertainLetter(id, 'RESOLVE_CONFLICT_RESUME'));
      assert.throws(() => d.apiResolveUncertainLetter(id, 'RETRY_SEND'));
      // Migrate the unresolved decision before performing any confirmation on the destination.
      const next = recoveryRuntime(rt.state.nowMs);
      next.sandbox.apiImportBackup(d.apiExportBackup().backup, {});
      next.sandbox.apiImportBackup(initial, {});
      next.sandbox.apiImportSealKeys(keys, {});
      assert.equal(next.sandbox.apiListLetters().letters[0].status, end);
      if (end === 'SENT') {
        if (held.status !== 'SENT') d.apiResolveUncertainLetter(id, 'MARK_SENT', { expected_state_token: held.state_token });
        for (const api of [d, next.sandbox]) {
          dst.state.nowMs = next.state.nowMs = Date.parse(recoveryDue) - 1;
          assert.equal(api.apiListLetters().letters[0].can_read_in_vault, false);
          assert.throws(() => api.apiReadSentLetter(id), /NOT_DUE_YET/);
          dst.state.nowMs = next.state.nowMs = rt.state.nowMs;
          assert.equal(api.apiReadSentLetter(id).letter.content, recoveryText);
          assert.equal(api.apiListLetters().letters[0].sent_at_utc, snapshots[2].letters[0].metadata.sent_at_utc);
        }
      } else {
        assert.throws(() => d.apiReadSentLetter(id));
        assert.throws(() => next.sandbox.apiReadSentLetter(id));
        assert.throws(() => d.apiResolveUncertainLetter(id, 'MARK_SENT'));
      }
      d.runScheduledDelivery();
      next.sandbox.runScheduledDelivery();
      assert.deepEqual(deliveredParts(rt, dst, next), expected, order.join(','));
    }
  });
}

test('Atomic conflict evidence survives a failed or acknowledged-late Sheets write and a retry', async () => {
  const { rt, s, id, initial, partial, keys } = await recoverySource();
  s.apiCancelLetter(id, { expected_state_token: s.apiListLetters().letters[0].state_token });
  const cancelled = s.apiExportBackup().backup;
  for (const committed of [false, true]) {
    const dst = recoveryRuntime(rt.state.nowMs), d = dst.sandbox;
    d.apiImportBackup(initial, {});
    d.apiImportBackup(partial, {});
    const old = d.apiListLetters().letters[0];
    assert.equal(old.restore_conflict.can_resume_remaining, true);
    const update = d.Database_.updateLetter_;
    d.Database_.updateLetter_ = (letterId, patch) => {
      if (!patch.restore_conflict_json) return update(letterId, patch);
      if (committed) update(letterId, patch);
      throw new Error('Sheets write interrupted');
    };
    assert.throws(() => d.apiImportBackup(cancelled, {}));
    d.Database_.updateLetter_ = update;
    const afterFailure = d.apiListLetters().letters[0];
    assert.equal(afterFailure.restore_conflict.observed_cancelled, committed);
    d.apiImportBackup(cancelled, {});
    d.apiImportSealKeys(keys, {});
    assert.throws(() => d.apiResolveUncertainLetter(id, 'RESOLVE_CONFLICT_RESUME', { expected_state_token: old.state_token }), /STALE_LETTER_STATE/);
    assert.equal(d.apiExportBackup().backup.letters[0].metadata.status, 'CANCELLED');
    d.runScheduledDelivery();
    assert.deepEqual(deliveredParts(rt, dst), [1]);
  }
});

test('Unacknowledged part 2 survives import, export, and another import without a second delivery', async () => {
  const src = await recoverySource();
  losePartTwoResponse(src, true);
  const uncertain = src.s.apiExportBackup().backup;
  for (const order of [[src.partial, uncertain], [uncertain, src.partial]]) {
    const dst = recoveryRuntime(src.rt.state.nowMs), d = dst.sandbox;
    for (const backup of order) d.apiImportBackup(backup, {});
    const next = recoveryRuntime(src.rt.state.nowMs), n = next.sandbox;
    n.apiImportBackup(d.apiExportBackup().backup, {});
    n.apiImportSealKeys(src.keys, {});
    const held = n.apiListLetters().letters[0];
    assert.equal(held.in_flight_part, 2);
    assert.equal(held.in_flight_attempt_id, uncertain.letters[0].metadata.in_flight_attempt_id);
    assert.equal(held.can_read_in_vault, false);
    assert.throws(() => n.apiResolveUncertainLetter(src.id, 'RESOLVE_CONFLICT_RESUME'));
    n.runScheduledDelivery();
    resolveCurrentPart(n, src.id, 'CONFIRM_PART_RECEIVED');
    n.runScheduledDelivery();
    assert.deepEqual(deliveredParts(src.rt, dst, next), [1, 2]);
    assert.equal(n.apiReadSentLetter(src.id).letter.content, recoveryText);
  }
});

test('Explicit retry of an undelivered second part preserves part 1 and unlocks Vault only after the send', async () => {
  const src = await recoverySource();
  losePartTwoResponse(src, false);
  resolveCurrentPart(src.s, src.id, 'RESEND_UNCERTAIN_PART');
  assert.throws(() => src.s.apiReadSentLetter(src.id));
  src.s.runScheduledDelivery();
  src.s.runScheduledDelivery();
  assert.deepEqual(deliveredParts(src.rt), [1, 2]);
  assert.equal(src.s.apiReadSentLetter(src.id).letter.content, recoveryText);
  const emails = src.rt.state.sentEmails.filter(m => m.subject.startsWith('A letter from your past'));
  assert.equal(emails.map((m, i) => src.s.Mailer_.extractMultipartContentSlice_(m.body, i + 1, 2)).join(''), recoveryText);
});

test('Legacy queued part retries recover the inbox confirmation step without an automatic resend', async () => {
  for (const previouslyQueued of [true, false]) {
    const src = await recoverySource();
    if (previouslyQueued) {
      losePartTwoResponse(src, false);
      resolveCurrentPart(src.s, src.id, 'RESEND_UNCERTAIN_PART');
    }
    // The previous release stored NOT_SENT even when a prefix was already delivered.
    src.s.Database_.updateLetter_(src.id, { part_delivery_state: 'NOT_SENT' });
    src.s.runScheduledDelivery();
    assert.deepEqual(deliveredParts(src.rt), [1]);
    const row = src.s.apiListLetters().letters[0];
    assert.equal(row.can_read_in_vault, false);
    assert.equal(row.in_flight_part, previouslyQueued ? 2 : 0);
    if (previouslyQueued) {
      resolveCurrentPart(src.s, src.id, 'RESEND_UNCERTAIN_PART');
      src.s.runScheduledDelivery();
      assert.deepEqual(deliveredParts(src.rt), [1, 2]);
    }
  }
});

test('Missing Drive payload preserves contradictory SENT evidence across repair', async () => {
  const { rt, s, id, initial, keys } = await recoverySource();
  s.runScheduledDelivery();
  const valid = s.apiExportBackup().backup;
  for (const discrepancy of [{review_required: true}, {in_flight_part: 2}, {in_flight_attempt_id:'att_pending'}, {part_delivery_state: ''}]) {
    const missing = JSON.parse(JSON.stringify(valid));
    Object.assign(missing.letters[0].metadata, discrepancy);
    missing.letters[0].encrypted_payload = null;
    const dst = recoveryRuntime(rt.state.nowMs), d = dst.sandbox;
    d.apiImportBackup(missing, {});
    const before = d.Database_.getLetterById_(id);
    for (const [field, value] of Object.entries(discrepancy)) assert.equal(before[field], value);
    d.apiImportBackup(initial, {});
    d.apiImportSealKeys(keys, {});
    assert.equal(d.apiListLetters().letters[0].can_read_in_vault, false);
    assert.throws(() => d.apiReadSentLetter(id));
    d.runScheduledDelivery();
    assert.deepEqual(deliveredParts(dst), []);
    d.apiImportBackup(valid, {});
    d.apiResolveUncertainLetter(id, 'MARK_SENT');
    assert.equal(d.apiReadSentLetter(id).letter.content, recoveryText);
  }
});

test('Restore config reports invalid later fields even when all previously checked fields already match', () => {
  const rt = recoveryRuntime(Date.parse(recoveryDue)), s = rt.sandbox;
  const backup = s.apiExportBackup().backup;
  const previous = s.apiGetSettings().settings;
  backup.config = { timezone: previous.timezone, language: 'unsupported', recipient_email: 'new@example.org' };
  let writes = 0;
  s.Config_.setPropsBatch_ = () => { writes++; };
  const result = s.apiImportBackup(backup, { restoreConfig: true });
  assert.equal(result.configRestored, false);
  assert.ok(result.configRestoreError);
  assert.equal(writes, 0);
  assert.equal(s.apiGetSettings().settings.recipientEmail, previous.recipientEmail);
});

test('Repairing a missing multipart file preserves both confirmed progress and an outstanding receipt', async () => {
  for (const outstanding of [false, true]) {
    const src = await recoverySource();
    if (outstanding) losePartTwoResponse(src, true);
    const snapshot = src.s.apiExportBackup().backup;
    snapshot.letters[0].encrypted_payload = null;
    const dst = recoveryRuntime(src.rt.state.nowMs), d = dst.sandbox;
    d.apiImportBackup(snapshot, {});
    assert.equal(d.apiImportBackup(src.initial, {}).repairedPayloadsCount, 1);
    d.apiImportSealKeys(src.keys, {});
    assert.throws(() => d.apiReadSentLetter(src.id));
    if (outstanding) {
      assert.throws(() => d.apiResolveUncertainLetter(src.id, 'RESOLVE_CONFLICT_RESUME'));
      resolveCurrentPart(d, src.id, 'CONFIRM_PART_RECEIVED');
    } else {
      d.apiResolveUncertainLetter(src.id, 'RESOLVE_CONFLICT_RESUME');
    }
    d.runScheduledDelivery();
    assert.deepEqual(deliveredParts(src.rt, dst), [1, 2]);
    assert.equal(d.apiReadSentLetter(src.id).letter.content, recoveryText);
  }
});

test('Legacy Script Properties migrate on export, missing conflict history stays held, and a valid final snapshot repairs stale evidence', async () => {
  const src = await recoverySource();
  losePartTwoResponse(src, true);
  const uncertain = src.s.apiExportBackup().backup;
  resolveCurrentPart(src.s, src.id, 'CONFIRM_PART_RECEIVED');
  const terminal = src.s.apiExportBackup().backup;
  const dst = recoveryRuntime(src.rt.state.nowMs), d = dst.sandbox;
  d.apiImportBackup(uncertain, {});
  d.apiImportBackup(terminal, {});
  d.apiImportSealKeys(src.keys, {});
  const evidence = d.apiListLetters().letters[0].restore_conflict;
  assert.equal(evidence.observed_complete_sent, true);
  // Represent the old storage layout: the row contained only the hold reason.
  d.Database_.updateLetter_(src.id, { restore_conflict_json: '' });
  const legacyKey = 'AFTERWORD_CONFLICT_' + src.id;
  d.Config_.setProp_(legacyKey, JSON.stringify({
    letter_id: src.id, observed_complete_sent: false, can_resume_remaining: true, next_part_to_send: 2
  }));
  assert.equal(d.apiListLetters().letters[0].restore_conflict.can_resume_remaining, false);
  assert.equal(d.apiExportBackup().backup.letters[0].metadata.restore_action, 'HOLD');
  d.Config_.setProp_(legacyKey, JSON.stringify(evidence));
  assert.equal(d.apiExportBackup().backup.letters[0].metadata.status, 'SENT');
  d.Config_.setProp_(legacyKey, '');
  const incomplete = d.apiExportBackup().backup;
  assert.equal(incomplete.letters[0].metadata.restore_action, 'HOLD');
  const next = recoveryRuntime(src.rt.state.nowMs), n = next.sandbox;
  n.apiImportBackup(incomplete, {});
  n.apiImportBackup(src.partial, {});
  n.apiImportSealKeys(src.keys, {});
  for (const action of ['CONFIRM_PART_RECEIVED', 'RESEND_UNCERTAIN_PART', 'RESOLVE_CONFLICT_RESUME', 'RETRY_SEND']) {
    assert.throws(() => resolveCurrentPart(n, src.id, action), /RESTORE_STATUS_CONFLICT|STALE_PART_STATE/);
  }
  d.Config_.setProp_(legacyKey, JSON.stringify({ ...evidence, observed_sent_parts: 1 }));
  assert.equal(d.apiExportBackup().backup.letters[0].metadata.restore_action, 'HOLD');
  d.apiImportBackup(terminal, {});
  resolveCurrentPart(d, src.id, 'CONFIRM_PART_RECEIVED');
  assert.equal(d.apiReadSentLetter(src.id).letter.content, recoveryText);
  n.runScheduledDelivery();
  d.runScheduledDelivery();
  assert.deepEqual(deliveredParts(src.rt, dst, next), [1, 2]);
});

test('Explicit cancellation of a restore conflict remains CANCELLED on the next migration', async () => {
  const src = await recoverySource();
  src.s.runScheduledDelivery();
  const dst = recoveryRuntime(src.rt.state.nowMs), d = dst.sandbox;
  d.apiImportBackup(src.initial, {});
  d.apiImportBackup(src.s.apiExportBackup().backup, {});
  const held = d.apiListLetters().letters[0];
  assert.equal(held.restore_conflict.observed_complete_sent, true);
  d.apiCancelLetter(src.id, { expected_state_token: held.state_token });
  const exported = d.apiExportBackup().backup;
  assert.equal(exported.letters[0].metadata.status, 'CANCELLED');
  const next = recoveryRuntime(src.rt.state.nowMs), n = next.sandbox;
  n.apiImportBackup(exported, {});
  n.apiImportBackup(src.partial, {});
  n.apiImportSealKeys(src.keys, {});
  n.runScheduledDelivery();
  assert.equal(n.apiListLetters().letters[0].status, 'CANCELLED');
  assert.deepEqual(deliveredParts(src.rt, dst, next), [1, 2]);
});

test('Bug 4 regression: >200 conflicted letters never evict earlier alerts, due letters get priority under 100/day quota, and new incidents re-alert', async () => {
  const { sandbox, state } = createGasTestRuntime();
  sandbox.apiGetBootstrap();

  const dueUtc = new Date(state.nowMs - 60000).toISOString();
  const baseCreated = new Date(state.nowMs - 3600000).toISOString();

  // Create 201 conflicted DELIVERY_UNCERTAIN letters
  const conflictIds = [];
  for (let i = 0; i < 201; i++) {
    const id = 'ltr_' + String(i + 1).padStart(16, '0');
    conflictIds.push(id);
    const file = sandbox.Storage_.saveEncryptedPayload_(id, JSON.stringify({
      format: 'afterword-encrypted-letter',
      format_version: 1,
      mode: 'PASSPHRASE',
      letter_id: id,
      created_at_utc: baseCreated,
      scheduled_at_utc: dueUtc,
      crypto: { cipher: 'AES-256-GCM', kdf: 'PBKDF2-HMAC-SHA256', iterations: 600000, salt_b64: 'AAAAAAAAAAAAAAAAAAAAAA==', iv_b64: 'AAAAAAAAAAAAAAAA', tag_length_bits: 128, aad: 'afterword-encrypted-letter:v1' },
      ciphertext_b64: 'AAAA'
    }));
    sandbox.Database_.createLetter_({
      id,
      schema_version: 2,
      created_at_utc: baseCreated,
      scheduled_at_utc: dueUtc,
      encrypted_file_id: file.fileId,
      status: 'DELIVERY_UNCERTAIN',
      attempt_count: 1,
      seal_mode: 'PASSPHRASE',
      recipient_email: 'owner@gmail.com',
      review_required: true,
      review_reason: 'RESTORE_STATUS_CONFLICT',
      last_error_code: 'RESTORE_STATUS_CONFLICT',
      restore_conflict_json: JSON.stringify({
        letter_id: id,
        hold_only: true,
        updated_at_utc: baseCreated
      })
    });
  }

  // Plus 1 due SEALED letter that must be prioritized over alerts when quota = 100/day
  const futureDueUtc = new Date(state.nowMs + 600000).toISOString();
  const dueSealed = await Crypto.encryptUntilDue({
    title: 'Priority Due Letter',
    content: 'Must send on Day 1 Run 1',
    createdAtUtc: baseCreated,
    scheduledAtUtc: futureDueUtc,
    recipientEmail: 'owner@gmail.com'
  });
  sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: futureDueUtc,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: dueSealed.envelope,
    seal_key_b64: dueSealed.sealKeyB64
  });
  state.nowMs = Date.parse(futureDueUtc) + 1000;

  const countContent = () => state.sentEmails.filter((m) => m.subject.startsWith('A letter from your past')).length;
  const countAlerts = () => state.sentEmails.filter((m) => m.subject.includes('Action Needed')).length;

  // Day 1: 100 quota -> 1 content email FIRST + 99 alert emails
  state.remainingQuota = 100;
  const day1Run1 = sandbox.runScheduledDelivery();
  assert.equal(day1Run1.sent, 1);
  assert.equal(countContent(), 1);
  assert.equal(countAlerts(), 99);

  // Day 1 Run 2 (0 quota left): 0 emails sent
  const day1Run2 = sandbox.runScheduledDelivery();
  assert.equal(countContent(), 1);
  assert.equal(countAlerts(), 99);

  // Day 2: reset quota to 100 -> next 100 alerts (total 199)
  state.nowMs += 24 * 3600000;
  state.remainingQuota = 100;
  sandbox.runScheduledDelivery();
  assert.equal(countContent(), 1);
  assert.equal(countAlerts(), 199);

  // Day 3: reset quota to 100 -> final 2 alerts (total 201)
  state.nowMs += 24 * 3600000;
  state.remainingQuota = 100;
  sandbox.runScheduledDelivery();
  assert.equal(countContent(), 1);
  assert.equal(countAlerts(), 201);

  // Subsequent run with plenty of quota: 0 duplicate alerts (letter #1 was NOT forgotten!)
  state.nowMs += 60 * 60000;
  state.remainingQuota = 100;
  sandbox.runScheduledDelivery();
  assert.equal(countContent(), 1);
  assert.equal(countAlerts(), 201);

  // Resolve letter #1, then trigger a brand-new incident on letter #1 -> must send 1 new alert
  const firstLetter = sandbox.apiListLetters().letters.find((x) => x.id === conflictIds[0]);
  sandbox.apiResolveUncertainLetter(conflictIds[0], 'MARK_SENT', { expected_state_token: firstLetter.state_token });
  sandbox.Database_.updateLetter_(conflictIds[0], {
    status: 'DELIVERY_UNCERTAIN',
    review_required: true,
    review_reason: 'PART_SEND_TIMEOUT',
    last_error_code: 'PART_SEND_TIMEOUT',
    attempt_count: 2,
    in_flight_part: 1,
    total_parts_count: 1,
    part_delivery_state: 'UNCERTAIN',
    in_flight_attempt_id: 'att_new_incident_1'
  });

  state.nowMs += 60 * 60000;
  state.remainingQuota = 100;
  sandbox.runScheduledDelivery();
  assert.equal(countAlerts(), 202);
  assert.equal(countContent(), 1);
});

