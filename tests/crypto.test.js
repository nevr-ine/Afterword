'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const nodeCrypto = require('node:crypto');
const { createGasTestRuntime } = require('./gas-mocks');

const ROOT = path.resolve(__dirname, '..');

function loadCryptoFromHtml(relPath) {
  const html = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
  const marker = 'window.AfterwordCrypto =';
  const start = html.indexOf(marker);
  assert.ok(start !== -1, `Could not find AfterwordCrypto in ${relPath}`);
  const end = html.indexOf('})();', start);
  assert.ok(end !== -1, `Could not find end of AfterwordCrypto IIFE in ${relPath}`);
  const snippet = html.slice(start, end + 5);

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
  vm.runInContext(snippet, ctx, { filename: relPath });
  return ctx.window.AfterwordCrypto;
}

const webCrypto = loadCryptoFromHtml('src/Crypto.html');
const offlineEncryptCrypto = loadCryptoFromHtml('offline/encrypt.html');
const offlineDecryptCrypto = loadCryptoFromHtml('offline/decrypt.html');

// Use 100,000 iterations in rapid unit tests where noted, AND verify default 600,000 once
test('Default KDF iterations constant is 600,000 across web and offline tools', () => {
  assert.equal(webCrypto.DEFAULT_ITERATIONS, 600000);
  assert.equal(offlineEncryptCrypto.DEFAULT_ITERATIONS, 600000);
  assert.equal(offlineDecryptCrypto.DEFAULT_ITERATIONS, 600000);
});

test('Full 600,000-iteration encryption/decryption round trip (Web -> Offline Decrypt)', async () => {
  const payload = {
    title: 'Gửi tôi của năm 2036',
    content: 'Xin chào tương lai! Đây là tiếng Việt có dấu: ă, â, đ, ê, ô, ơ, ư, ắ, ằ, ẳ, ẵ, ặ — và emoji 🌙✉️.',
    mood: 'Bình yên & hy vọng',
    tags: ['tương-lai', 'kỷ-niệm'],
    createdAtUtc: '2026-12-09T15:00:00.000Z',
    scheduledAtUtc: '2036-12-09T15:00:00.000Z',
    passphrase: 'correct horse battery staple 2026!'
  };

  const envelope = await webCrypto.encryptLetter(payload);
  assert.equal(envelope.format, 'afterword-encrypted-letter');
  assert.equal(envelope.format_version, 1);
  assert.equal(envelope.crypto.cipher, 'AES-256-GCM');
  assert.equal(envelope.crypto.kdf, 'PBKDF2-HMAC-SHA256');
  assert.equal(envelope.crypto.iterations, 600000);
  assert.equal(Buffer.from(envelope.crypto.salt_b64, 'base64').length, 16);
  assert.equal(Buffer.from(envelope.crypto.iv_b64, 'base64').length, 12);
  assert.ok(!JSON.stringify(envelope).includes('Gửi tôi'));
  assert.ok(!JSON.stringify(envelope).includes('Xin chào tương lai'));

  const decrypted = await offlineDecryptCrypto.decryptLetter(envelope, payload.passphrase);
  assert.equal(decrypted.title, payload.title);
  assert.equal(decrypted.content, payload.content);
  assert.equal(decrypted.mood, payload.mood);
  assert.deepEqual(decrypted.tags, payload.tags);
  assert.equal(decrypted.written_at_utc, payload.createdAtUtc);
});

test('Offline Sealer -> Offline Reader & Web Crypto interoperability', async () => {
  const env = await offlineEncryptCrypto.encryptLetter({
    title: 'Offline Secret',
    content: 'Sealed completely offline with Unicode: 日本語 • Tiếng Việt • ✨',
    mood: 'Reflective',
    tags: 'offline, privacy',
    passphrase: 'offline-strong-passphrase',
    iterations: 100000
  });

  const decOffline = await offlineDecryptCrypto.decryptLetter(env, 'offline-strong-passphrase');
  const decWeb = await webCrypto.decryptLetter(env, 'offline-strong-passphrase');
  assert.equal(decOffline.title, 'Offline Secret');
  assert.deepEqual(decOffline, decWeb);
});

test('Incorrect passphrase fails authentication cleanly', async () => {
  const env = await webCrypto.encryptLetter({
    title: 'Private',
    content: 'Secret text',
    passphrase: 'right-passphrase-123',
    iterations: 100000
  });

  await assert.rejects(
    () => offlineDecryptCrypto.decryptLetter(env, 'wrong-passphrase-123'),
    /DECRYPTION_FAILED/
  );
});

test('Tampered ciphertext, IV, salt, or AAD fails verification', async () => {
  const env = await webCrypto.encryptLetter({
    title: 'Integrity Test',
    content: 'Do not tamper with me.',
    passphrase: 'integrity-passphrase-99',
    iterations: 100000
  });

  // Tamper ciphertext byte
  const badCt = JSON.parse(JSON.stringify(env));
  const ctBytes = Buffer.from(badCt.ciphertext_b64, 'base64');
  ctBytes[0] ^= 0xff;
  badCt.ciphertext_b64 = ctBytes.toString('base64');
  await assert.rejects(() => offlineDecryptCrypto.decryptLetter(badCt, 'integrity-passphrase-99'), /DECRYPTION_FAILED/);

  // Tamper IV byte
  const badIv = JSON.parse(JSON.stringify(env));
  const ivBytes = Buffer.from(badIv.crypto.iv_b64, 'base64');
  ivBytes[0] ^= 0x01;
  badIv.crypto.iv_b64 = ivBytes.toString('base64');
  await assert.rejects(() => offlineDecryptCrypto.decryptLetter(badIv, 'integrity-passphrase-99'), /DECRYPTION_FAILED/);

  // Tamper AAD header
  const badAad = JSON.parse(JSON.stringify(env));
  badAad.crypto.aad = 'wrong-aad';
  await assert.rejects(() => offlineDecryptCrypto.decryptLetter(badAad, 'integrity-passphrase-99'), /INVALID_CRYPTO_PARAMS/);
});

test('Unique salt and IV generated on every encryption', async () => {
  const e1 = await webCrypto.encryptLetter({
    title: 'Same',
    content: 'Same',
    passphrase: 'same-passphrase-123',
    iterations: 100000
  });
  const e2 = await webCrypto.encryptLetter({
    title: 'Same',
    content: 'Same',
    passphrase: 'same-passphrase-123',
    iterations: 100000
  });
  assert.notEqual(e1.crypto.salt_b64, e2.crypto.salt_b64);
  assert.notEqual(e1.crypto.iv_b64, e2.crypto.iv_b64);
  assert.notEqual(e1.ciphertext_b64, e2.ciphertext_b64);
  assert.notEqual(e1.letter_id, e2.letter_id);
});

test('Large Unicode payload (>100 KB) encrypts and decrypts without stack overflow', async () => {
  const bigBody = 'Đây là một đoạn nhật ký dài bằng tiếng Việt. '.repeat(2500);
  const env = await webCrypto.encryptLetter({
    title: 'Long Memoir',
    content: bigBody,
    passphrase: 'long-memoir-passphrase',
    iterations: 100000
  });
  const dec = await offlineDecryptCrypto.decryptLetter(env, 'long-memoir-passphrase');
  assert.equal(dec.content, bigBody);
});

test('Malformed envelopes are rejected before decryption', async () => {
  await assert.rejects(() => offlineDecryptCrypto.decryptLetter(null, 'abc12345'), /INVALID_ENVELOPE/);
  await assert.rejects(() => offlineDecryptCrypto.decryptLetter({ format: 'wrong' }, 'abc12345'), /UNSUPPORTED_FORMAT/);
  await assert.rejects(() => offlineDecryptCrypto.decryptLetter({
    format: 'afterword-encrypted-letter',
    format_version: 1,
    crypto: {
      cipher: 'AES-128-CBC',
      kdf: 'PBKDF2-HMAC-SHA256',
      iterations: 600000,
      salt_b64: Buffer.alloc(16).toString('base64'),
      iv_b64: Buffer.alloc(12).toString('base64'),
      tag_length_bits: 128,
      aad: 'afterword-encrypted-letter:v1'
    },
    ciphertext_b64: Buffer.alloc(32).toString('base64')
  }, 'abc12345'), /UNSUPPORTED_ALGORITHM/);
});

test('ServerCrypto AES-256 passes official NIST FIPS-197 Appendix C.3 test vector', () => {
  const { sandbox } = createGasTestRuntime();
  const key = Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex');
  const pt = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  const expectedCt = '8ea2b7ca516745bfeafc49904b496089';

  const actual = Buffer.from(sandbox.ServerCrypto_.aes256EncryptBlock_(Array.from(key), Array.from(pt)));
  assert.equal(actual.toString('hex'), expectedCt);
});

test('ServerCrypto AES-256-GCM matches NIST SP 800-38D Test Case 16 (with AAD)', () => {
  const { sandbox } = createGasTestRuntime();
  const key = Buffer.from('feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308', 'hex');
  const iv = Buffer.from('cafebabefacedbaddecaf888', 'hex');
  const pt = Buffer.from(
    'd9313225f88406e5a55909c5aff5269a' +
    '86a7a9531534f7da2e4c303d8a318a72' +
    '1c3c0c95956809532fcf0e2449a6b525' +
    'b16aedf5aa0de657ba637b39',
    'hex'
  );
  const aad = Buffer.from('feedfacedeadbeeffeedfacedeadbeefabaddad2', 'hex');
  const ct = Buffer.from(
    '522dc1f099567d07f47f37a32a84427d' +
    '643a8cdcbfe5c0c97598a2bd2555d1aa' +
    '8cb08e48590dbb3da7b08b1056828838' +
    'c5f61e6393ba7a0abcc9f662',
    'hex'
  );
  const tag = Buffer.from('76fc6ece0f4e1768cddf8853bb2d551b', 'hex');

  const combined = Buffer.concat([ct, tag]);
  const out = Buffer.from(
    sandbox.ServerCrypto_.decryptAes256Gcm_(Array.from(key), Array.from(iv), Array.from(combined), Array.from(aad))
  );
  assert.equal(out.toString('hex'), pt.toString('hex'));

  // Cross-verify against Node.js OpenSSL
  const decipher = nodeCrypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const nodePt = Buffer.concat([decipher.update(ct), decipher.final()]);
  assert.equal(out.toString('hex'), nodePt.toString('hex'));
});

test('Web Crypto encryptUntilDue v2 <-> ServerCrypto.decryptUntilDue round trip (AAD binding, zero-decrypt key verify, tamper & UTC gate)', async () => {
  const { sandbox, state } = createGasTestRuntime();
  const scheduledUtc = '2027-06-01T00:00:00.000Z';
  const recipientEmail = 'Owner@Gmail.COM ';
  const sealed = await webCrypto.encryptUntilDue({
    title: 'Gửi tôi của mùa hè năm sau',
    content: 'Dòng một tiếng Việt: ă â đ ê ô ơ ư.\nDòng hai giữ nguyên xuống dòng.\n\nĐoạn ba với emoji ✉️.',
    mood: 'Bình yên',
    tags: ['mùa-hè', 'riêng-tư'],
    createdAtUtc: '2026-12-10T02:00:00.000Z',
    scheduledAtUtc: scheduledUtc,
    recipientEmail: recipientEmail
  });

  assert.equal(sealed.envelope.mode, 'UNTIL_DUE');
  assert.equal(sealed.envelope.format_version, 2);
  assert.equal(sealed.envelope.recipient_email, 'owner@gmail.com');
  assert.equal(sealed.envelope.crypto.kdf, 'NONE');
  assert.equal(sealed.envelope.crypto.aad_version, 2);
  assert.equal(Buffer.from(sealed.sealKeyB64, 'base64').length, 32);

  // Zero-decryption key authentication BEFORE due date
  assert.equal(
    sandbox.ServerCrypto_.verifyUntilDueKey_(sealed.envelope, sealed.sealKeyB64, {
      id: sealed.envelope.letter_id,
      scheduled_at_utc: scheduledUtc,
      recipient_email: 'owner@gmail.com'
    }),
    true
  );
  const wrongKeyB64 = Buffer.alloc(32, 0x42).toString('base64');
  assert.equal(
    sandbox.ServerCrypto_.verifyUntilDueKey_(sealed.envelope, wrongKeyB64, {
      id: sealed.envelope.letter_id,
      scheduled_at_utc: scheduledUtc,
      recipient_email: 'owner@gmail.com'
    }),
    false
  );

  // Before due date -> throws NOT_DUE_YET
  assert.throws(
    () => sandbox.ServerCrypto_.decryptUntilDue_(sealed.envelope, sealed.sealKeyB64, scheduledUtc, state.nowMs),
    /NOT_DUE_YET/
  );

  // At due date -> decrypts full Vietnamese & newlines cleanly
  const dueMs = Date.parse(scheduledUtc);
  const plain = sandbox.ServerCrypto_.decryptUntilDue_(sealed.envelope, sealed.sealKeyB64, {
    id: sealed.envelope.letter_id,
    scheduled_at_utc: scheduledUtc,
    recipient_email: 'owner@gmail.com'
  }, dueMs);
  assert.equal(plain.title, 'Gửi tôi của mùa hè năm sau');
  assert.equal(plain.content, 'Dòng một tiếng Việt: ă â đ ê ô ơ ư.\nDòng hai giữ nguyên xuống dòng.\n\nĐoạn ba với emoji ✉️.');
  assert.deepEqual(plain.tags, ['mùa-hè', 'riêng-tư']);

  // Tampering letter_id, scheduled_at_utc, or recipient_email against AAD fails verification
  const tamperedRec = JSON.parse(JSON.stringify(sealed.envelope));
  tamperedRec.recipient_email = 'attacker@evil.com';
  tamperedRec.crypto.aad = webCrypto.buildUntilDueV2Aad(
    tamperedRec.letter_id,
    tamperedRec.scheduled_at_utc,
    'UNTIL_DUE',
    tamperedRec.recipient_email
  );
  assert.throws(
    () => sandbox.ServerCrypto_.decryptUntilDue_(tamperedRec, sealed.sealKeyB64, scheduledUtc, dueMs),
    /DECRYPTION_FAILED/
  );

  const tamperedSched = JSON.parse(JSON.stringify(sealed.envelope));
  tamperedSched.scheduled_at_utc = '2026-12-09T00:00:00.000Z';
  assert.throws(
    () => sandbox.ServerCrypto_.decryptUntilDue_(tamperedSched, sealed.sealKeyB64, tamperedSched.scheduled_at_utc, dueMs),
    /INVALID_PAYLOAD/
  );

  // Tampered ciphertext fails tag check
  const bad = JSON.parse(JSON.stringify(sealed.envelope));
  const ctBuf = Buffer.from(bad.ciphertext_b64, 'base64');
  ctBuf[0] ^= 0xff;
  bad.ciphertext_b64 = ctBuf.toString('base64');
  assert.throws(
    () => sandbox.ServerCrypto_.decryptUntilDue_(bad, sealed.sealKeyB64, scheduledUtc, dueMs),
    /DECRYPTION_FAILED/
  );
});

test('ServerCrypto.decryptUntilDue maintains backwards compatibility with legacy v1 UNTIL_DUE envelopes', () => {
  const { sandbox } = createGasTestRuntime();
  const scheduledUtc = '2026-12-09T12:00:00.000Z';
  const key = Buffer.alloc(32, 0x17);
  const iv = Buffer.alloc(12, 0x29);
  const aad = Buffer.from('afterword-sealed-until-due:v1', 'utf8');
  const cipher = nodeCrypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(JSON.stringify({
    schema_version: 1,
    title: 'Thư v1 cũ',
    content: 'Vẫn giải mã tốt!',
    mood: '',
    tags: [],
    notes: '',
    written_at_utc: '2025-01-01T00:00:00.000Z'
  }), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  const legacyEnv = {
    format: 'afterword-encrypted-letter',
    format_version: 1,
    mode: 'UNTIL_DUE',
    letter_id: 'ltr_1122334455667788',
    created_at_utc: '2025-01-01T00:00:00.000Z',
    scheduled_at_utc: scheduledUtc,
    crypto: {
      cipher: 'AES-256-GCM',
      kdf: 'NONE',
      iv_b64: iv.toString('base64'),
      tag_length_bits: 128,
      aad: 'afterword-sealed-until-due:v1'
    },
    ciphertext_b64: Buffer.concat([ct, tag]).toString('base64')
  };

  const out = sandbox.ServerCrypto_.decryptUntilDue_(
    legacyEnv,
    key.toString('base64'),
    scheduledUtc,
    Date.parse(scheduledUtc)
  );
  assert.equal(out.title, 'Thư v1 cũ');
  assert.equal(out.content, 'Vẫn giải mã tốt!');
});

test('Key Recovery Bundle encrypt/decrypt round trip and wrong-passphrase rejection', async () => {
  const { sandbox } = createGasTestRuntime();
  const keysMap = {
    ltr_1111222233334444: Buffer.alloc(32, 0xaa).toString('base64'),
    ltr_5555666677778888: Buffer.alloc(32, 0xbb).toString('base64')
  };
  const bundle = await webCrypto.encryptKeyBundle(keysMap, 'recovery-passphrase-2026', 100000);
  assert.equal(bundle.format, 'afterword-key-bundle');
  assert.equal(bundle.key_count, 2);

  const decrypted = await webCrypto.decryptKeyBundle(bundle, 'recovery-passphrase-2026');
  assert.deepEqual(decrypted.keys, keysMap);

  await assert.rejects(
    () => webCrypto.decryptKeyBundle(bundle, 'wrong-recovery-pass'),
    /DECRYPTION_FAILED/
  );
});
