'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

test('appsscript.json enforces owner-only access, USER_DEPLOYING, and least-privilege mail scope', () => {
  const manifest = JSON.parse(read('src/appsscript.json'));
  assert.equal(manifest.runtimeVersion, 'V8');
  assert.equal(manifest.webapp.executeAs, 'USER_DEPLOYING');
  assert.equal(manifest.webapp.access, 'MYSELF');
  assert.ok(manifest.oauthScopes.includes('https://www.googleapis.com/auth/script.send_mail'));
  assert.ok(!manifest.oauthScopes.includes('https://mail.google.com/'));
});

test('Crypto and UI files never use Math.random or persistent browser storage', () => {
  const files = [
    'src/Crypto.html',
    'src/App.html',
    'src/Components.html',
    'src/Locales.html',
    'src/Index.html',
    'offline/decrypt.html',
    'offline/encrypt.html'
  ];

  for (const f of files) {
    const src = read(f);
    assert.ok(!/\bMath\.random\b/.test(src), `${f} must not use Math.random`);
    assert.ok(!/\blocalStorage\b/.test(src), `${f} must not use localStorage`);
    assert.ok(!/\bsessionStorage\b/.test(src), `${f} must not use sessionStorage`);
    assert.ok(!/\bindexedDB\b/i.test(src), `${f} must not use indexedDB`);
    assert.ok(!/\.innerHTML\s*=/.test(src), `${f} must not assign innerHTML`);
  }
});

test('Offline utilities and Web App contain zero external network requests or CDNs', () => {
  const htmlFiles = [
    'src/Index.html',
    'src/Styles.html',
    'src/App.html',
    'src/Components.html',
    'src/Crypto.html',
    'offline/decrypt.html',
    'offline/encrypt.html'
  ];

  for (const f of htmlFiles) {
    const src = read(f).replace(/http:\/\/www\.w3\.org\/2000\/svg/g, '');
    assert.ok(!/https?:\/\//i.test(src), `${f} must not contain external HTTP/HTTPS URLs`);
    assert.ok(!/\bfetch\s*\(/.test(src), `${f} must not call fetch()`);
    assert.ok(!/\bXMLHttpRequest\b/.test(src), `${f} must not use XMLHttpRequest`);
    assert.ok(!/\bsendBeacon\b/.test(src), `${f} must not use sendBeacon`);
  }
});

test('Styles and offline utilities include responsive rules and prefers-reduced-motion', () => {
  const styles = read('src/Styles.html');
  const dec = read('offline/decrypt.html');
  const enc = read('offline/encrypt.html');

  assert.ok(styles.includes('prefers-reduced-motion'));
  assert.ok(styles.includes('@media (max-width:'));
  assert.ok(dec.includes('prefers-reduced-motion'));
  assert.ok(dec.includes('@media (max-width:'));
  assert.ok(enc.includes('@media (max-width:'));
});
