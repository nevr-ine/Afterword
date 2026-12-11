'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const nodeCrypto = require('node:crypto');

const { createGasTestRuntime } = require('./gas-mocks');

const SRC_DIR = path.resolve(__dirname, '..', 'src');

function extractScriptBody(htmlFilename) {
  const html = fs.readFileSync(path.join(SRC_DIR, htmlFilename), 'utf8');
  return html.replace(/^[\s\S]*?<script[^>]*>/i, '').replace(/<\/script>[\s\S]*$/i, '');
}

function flushMicrotasks(turns = 12) {
  let p = Promise.resolve();
  for (let i = 0; i < turns; i++) {
    p = p.then(() => new Promise((resolve) => setImmediate(resolve)));
  }
  return p;
}

async function waitForCondition(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for UI condition');
}

class MockElement {
  constructor(tagName) {
    this.tagName = String(tagName || 'div').toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.style = {};
    this._textContent = '';
    this.value = '';
    this.checked = false;
    this.selected = false;
    this.disabled = false;
    this.files = [];
    this.href = '';
    this.download = '';
  }

  get id() {
    return this.attributes.get('id') || '';
  }

  set id(v) {
    this.attributes.set('id', String(v));
  }

  get className() {
    return this.attributes.get('class') || '';
  }

  set className(v) {
    this.attributes.set('class', String(v));
  }

  get firstChild() {
    return this.children.length ? this.children[0] : null;
  }

  get textContent() {
    if (this.children.length === 0) {
      return this._textContent;
    }
    return this.children.map((c) => c.textContent).join('');
  }

  set textContent(v) {
    this.children = [];
    this._textContent = String(v === undefined || v === null ? '' : v);
  }

  appendChild(child) {
    if (!child) return child;
    child.parentNode = this;
    this.children.push(child);
    if (this.tagName === 'SELECT' && child.tagName === 'OPTION' && child.selected) {
      this.value = child.value;
    }
    return child;
  }

  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx !== -1) {
      this.children.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  setAttribute(k, v) {
    this.attributes.set(String(k), String(v));
  }

  getAttribute(k) {
    const val = this.attributes.get(String(k));
    return val === undefined ? null : val;
  }

  addEventListener(type, fn) {
    const key = String(type).toLowerCase();
    if (!this.listeners.has(key)) {
      this.listeners.set(key, []);
    }
    this.listeners.get(key).push(fn);
  }

  dispatch(type, extra = {}) {
    const key = String(type).toLowerCase();
    const list = this.listeners.get(key) || [];
    const ev = Object.assign({ type: key, target: this, preventDefault() {} }, extra);
    for (const fn of list) {
      fn.call(this, ev);
    }
  }

  click() {
    if (this.disabled) return;
    this.dispatch('click');
  }

  setInput(val) {
    this.value = String(val);
    this.dispatch('input');
  }

  setChange(val) {
    this.value = String(val);
    this.dispatch('change');
  }

  setChecked(flag) {
    this.checked = Boolean(flag);
    this.dispatch('change');
  }

  setFiles(fileObjs) {
    this.files = fileObjs;
    this.dispatch('change');
  }
}

async function createUiSession(runtime, options = {}) {
  const downloads = [];
  const docListeners = new Map();
  const winListeners = new Map();

  const body = new MockElement('body');
  const appRoot = new MockElement('div');
  appRoot.id = 'app-root';
  const toastRegion = new MockElement('div');
  toastRegion.id = 'toast-region';
  body.appendChild(appRoot);
  body.appendChild(toastRegion);

  function walk(node, visitor) {
    visitor(node);
    for (const child of node.children) {
      walk(child, visitor);
    }
  }

  const mockDocument = {
    readyState: 'complete',
    visibilityState: 'visible',
    documentElement: { lang: 'en' },
    body,
    createElement(tag) {
      return new MockElement(tag);
    },
    createElementNS(ns, tag) {
      return new MockElement(tag);
    },
    createTextNode(text) {
      const n = new MockElement('#text');
      n.textContent = text;
      return n;
    },
    getElementById(id) {
      let found = null;
      walk(body, (n) => {
        if (!found && n.id === id) found = n;
      });
      return found;
    },
    querySelectorAll(sel) {
      const out = [];
      walk(body, (n) => {
        if (sel === '[data-countdown-id]' && n.getAttribute('data-countdown-id') !== null) {
          out.push(n);
        } else if (sel.startsWith('#') && n.id === sel.slice(1)) {
          out.push(n);
        } else if (sel.startsWith('.') && n.className.split(/\s+/).includes(sel.slice(1))) {
          out.push(n);
        } else if (n.tagName === sel.toUpperCase()) {
          out.push(n);
        }
      });
      return out;
    },
    addEventListener(type, fn) {
      const key = String(type).toLowerCase();
      if (!docListeners.has(key)) docListeners.set(key, []);
      docListeners.get(key).push(fn);
    }
  };

  let timerCounter = 1;
  const mockWindow = {
    scrollTo() {},
    addEventListener(type, fn) {
      const key = String(type).toLowerCase();
      if (!winListeners.has(key)) winListeners.set(key, []);
      winListeners.get(key).push(fn);
    }
  };

  // Override URL / Blob download capture via createElement('a') + Blob
  class MockBlob {
    constructor(parts, opts) {
      this.parts = parts;
      this.type = opts && opts.type;
    }
  }
  class MockFileReader {
    readAsText(fileObj) {
      queueMicrotask(() => {
        this.result = fileObj && fileObj.content !== undefined ? String(fileObj.content) : '';
        if (typeof this.onload === 'function') {
          this.onload({ target: this });
        }
      });
    }
  }

  let nextCallIntercept = options.rpcIntercept || null;

  function makeRunner(successCb, failureCb) {
    const runner = {
      withSuccessHandler(fn) {
        return makeRunner(fn, failureCb);
      },
      withFailureHandler(fn) {
        return makeRunner(successCb, fn);
      }
    };

    const methods = [
      'apiGetBootstrap',
      'apiInitializeApp',
      'apiSealLetter',
      'apiListLetters',
      'apiExportLetterPayload',
      'apiReadSentLetter',
      'apiCancelLetter',
      'apiRetryLetter',
      'apiResolveUncertainLetter',
      'apiGetSettings',
      'apiUpdateLanguage',
      'apiUpdateSettings',
      'apiInstallScheduler',
      'apiRunSchedulerNow',
      'apiSendTestEmail',
      'apiGetHealth',
      'apiExportBackup',
      'apiImportBackup',
      'apiExportSealKeys',
      'apiImportSealKeys'
    ];

    for (const m of methods) {
      runner[m] = function (...args) {
        queueMicrotask(() => {
          try {
            const clonedArgs = JSON.parse(JSON.stringify(args));
            if (typeof nextCallIntercept === 'function') {
              const custom = nextCallIntercept(m, clonedArgs, () => runtime.sandbox[m].apply(runtime.sandbox, clonedArgs));
              if (custom && custom.__handled) {
                if (custom.error) {
                  if (failureCb) failureCb(custom.error);
                  return;
                }
                const clonedRes = custom.value === undefined ? undefined : JSON.parse(JSON.stringify(custom.value));
                if (successCb) successCb(clonedRes);
                return;
              }
            }
            const rawResult = runtime.sandbox[m].apply(runtime.sandbox, clonedArgs);
            const clonedResult = rawResult === undefined ? undefined : JSON.parse(JSON.stringify(rawResult));
            if (successCb) successCb(clonedResult);
          } catch (err) {
            if (failureCb) {
              failureCb({ message: err && err.message ? err.message : String(err) });
            }
          }
        });
      };
    }
    return runner;
  }

  // Click tracking on generated <a download=...> elements for backup/export assertions
  const origCreateEl = mockDocument.createElement.bind(mockDocument);
  mockDocument.createElement = function (tag) {
    const node = origCreateEl(tag);
    if (String(tag).toLowerCase() === 'a') {
      node.click = function () {
        downloads.push({ filename: node.download, href: node.href });
      };
    }
    return node;
  };

  const sandbox = {
    window: mockWindow,
    document: mockDocument,
    crypto: nodeCrypto.webcrypto,
    TextEncoder,
    TextDecoder,
    Intl,
    Date: runtime.sandbox.Date,
    Math,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Error,
    Promise,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    Uint8Array,
    Uint16Array,
    Uint32Array,
    Blob: MockBlob,
    FileReader: MockFileReader,
    URL: {
      createObjectURL(blob) {
        return 'blob:mock:' + (blob && blob.parts ? blob.parts.join('').length : 0);
      },
      revokeObjectURL() {}
    },
    btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
    atob: (b64) => Buffer.from(b64, 'base64').toString('binary'),
    setTimeout: () => ++timerCounter,
    clearTimeout() {},
    setInterval: () => ++timerCounter,
    clearInterval() {},
    google: {
      script: {
        run: makeRunner(null, null)
      }
    }
  };
  mockWindow.crypto = sandbox.crypto;
  mockWindow.TextEncoder = TextEncoder;
  mockWindow.TextDecoder = TextDecoder;
  mockWindow.btoa = sandbox.btoa;
  mockWindow.atob = sandbox.atob;
  mockWindow.Blob = MockBlob;
  mockWindow.URL = sandbox.URL;
  mockWindow.Intl = Intl;
  mockWindow.Date = runtime.sandbox.Date;

  vm.createContext(sandbox);
  for (const file of ['Locales.html', 'Crypto.html', 'Components.html', 'App.html']) {
    vm.runInContext(extractScriptBody(file), sandbox, { filename: file });
  }
  // Sync window helpers exposed by Components.html/Crypto.html/Locales.html into global context
  sandbox.AfterwordLocales = mockWindow.AfterwordLocales;
  sandbox.AfterwordCrypto = mockWindow.AfterwordCrypto;
  sandbox.AfterwordUI = mockWindow.AfterwordUI;

  await flushMicrotasks();

  return {
    sandbox,
    document: mockDocument,
    window: mockWindow,
    appRoot,
    toastRegion,
    downloads,
    setRpcIntercept(fn) {
      nextCallIntercept = fn;
    },
    getAllText() {
      const chunks = [];
      walk(appRoot, (n) => {
        if (n.children.length === 0 && n._textContent) {
          chunks.push(n._textContent);
        }
      });
      return chunks.join('\n');
    },
    getToasts() {
      return toastRegion.children.map((t) => ({
        text: t.textContent,
        isError: t.className.includes('error')
      }));
    },
    findButtons(textOrSubstr, exact = false) {
      const out = [];
      walk(appRoot, (n) => {
        if (n.tagName === 'BUTTON') {
          const txt = n.textContent.trim();
          if (exact ? txt === textOrSubstr : txt.includes(textOrSubstr)) {
            out.push(n);
          }
        }
      });
      return out;
    },
    findButton(textOrSubstr, exact = false) {
      const found = this.findButtons(textOrSubstr, exact);
      if (!found.length) {
        throw new Error(`Button not found: "${textOrSubstr}". Current text:\n${this.getAllText()}`);
      }
      return found[0];
    },
    byId(id) {
      return mockDocument.getElementById(id);
    },
    emitVisibility(vis) {
      mockDocument.visibilityState = vis;
      for (const fn of (docListeners.get('visibilitychange') || [])) {
        fn({ type: 'visibilitychange' });
      }
    },
    emitFocus() {
      for (const fn of (winListeners.get('focus') || [])) {
        fn({ type: 'focus' });
      }
    }
  };
}

test('UI Item 3: Compose 1y -> lost response after save -> Drive error on retry -> close & advance clock -> reopen -> confirm -> single email delivered', async () => {
  const rt = createGasTestRuntime();
  const ui = await createUiSession(rt);

  // Navigate to Write
  ui.findButton('Write a Letter').click();
  await flushMicrotasks();

  ui.byId('letter-title').setInput('Thư UI mất phản hồi');
  ui.byId('letter-body').setInput('Nội dung giữ nguyên ID và lịch 1 năm khi mất mạng rồi đóng hộp thoại.');
  // Default preset is '1y' — click Seal This Letter
  ui.findButton('Seal This Letter').click();
  await flushMicrotasks();

  // Simulate: server executes apiSealLetter cleanly & saves letter, THEN network drops response to browser
  ui.setRpcIntercept((method, _args, invoke) => {
    if (method === 'apiSealLetter') {
      invoke(); // Server ACTUALLY saves!
      ui.setRpcIntercept(null);
      return { __handled: true, error: { message: 'Network connection dropped before response' } };
    }
    return null;
  });

  ui.findButton('Encrypt & Send Through Time').click();
  await flushMicrotasks();
  assert.equal(rt.sandbox.apiListLetters().letters.length, 1);
  const firstId = rt.sandbox.apiListLetters().letters[0].id;
  const firstScheduledUtc = rt.sandbox.apiListLetters().letters[0].scheduled_at_utc;

  // Step 2: User clicks Retry in still-open modal while Drive throws read error -> SEAL_VERIFY_RETRYABLE
  const origRead = rt.sandbox.Storage_.readEncryptedPayload_;
  rt.sandbox.Storage_.readEncryptedPayload_ = function () {
    throw new Error('Drive transient read outage');
  };
  ui.findButton('Encrypt & Send Through Time').click();
  await flushMicrotasks();
  rt.sandbox.Storage_.readEncryptedPayload_ = origRead;
  assert.equal(rt.sandbox.apiListLetters().letters.length, 1);

  // Step 3: User closes confirmation modal, advances clock by 12 seconds, reopens modal, and confirms
  ui.findButton('Keep Writing').click();
  await flushMicrotasks();
  rt.state.nowMs += 12000;

  ui.findButton('Seal This Letter').click();
  await flushMicrotasks();
  assert.ok(ui.getAllText().includes(firstScheduledUtc)); // Frozen original 1y UTC preserved!

  ui.findButton('Encrypt & Send Through Time').click();
  await flushMicrotasks();

  // Must succeed idempotently with exact same single ID, single row, single Drive blob
  const finalLetters = rt.sandbox.apiListLetters().letters;
  assert.equal(finalLetters.length, 1);
  assert.equal(finalLetters[0].id, firstId);
  assert.equal(rt.state.driveFiles.size, 2); // 1 spreadsheet + 1 letter file
  assert.ok(ui.getAllText().includes('Your words are now waiting for another time.'));

  // Advance to due time -> scheduler sends ONLY 1 email
  rt.state.nowMs = Date.parse(firstScheduledUtc) + 1000;
  assert.equal(rt.sandbox.runScheduledDelivery().sent, 1);
  assert.equal(rt.state.mailSendCount, 1);
});

test('UI Item 4: Offline mode replaces stale pendingSeal when selecting File B with same filename & schedule; File A retry reuses Request A', async () => {
  const rt = createGasTestRuntime();
  const ui = await createUiSession(rt);

  const dueUtc = '2027-09-01T00:00:00.000Z';
  const envA = await ui.sandbox.AfterwordCrypto.encryptLetter({
    title: 'File A title',
    content: 'Offline Content ALPHA',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    passphrase: 'passphrase-alpha-123'
  });
  const envB = await ui.sandbox.AfterwordCrypto.encryptLetter({
    title: 'File B title',
    content: 'Offline Content BETA',
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    passphrase: 'passphrase-beta-456'
  });

  // Switch to Compose -> Offline-Encrypted File + Custom due time matching dueUtc
  ui.findButton('Write a Letter').click();
  await flushMicrotasks();
  ui.findButton('Offline-Encrypted File').click();
  await flushMicrotasks();
  ui.findButton('Custom Date & Time').click();
  await flushMicrotasks();
  ui.byId('custom-datetime').setInput('2027-09-01T07:00'); // Asia/Ho_Chi_Minh (+07:00) == 00:00Z
  await flushMicrotasks();

  // Select File A ('same-name.json') -> fail BEFORE server saves
  ui.byId('offline-json-input').setFiles([{ name: 'same-name.json', content: JSON.stringify(envA) }]);
  await flushMicrotasks();

  ui.setRpcIntercept((method) => {
    if (method === 'apiSealLetter') {
      ui.setRpcIntercept(null);
      return { __handled: true, error: { message: 'Temporary failure before save' } };
    }
    return null;
  });

  ui.findButton('Seal This Letter').click();
  await flushMicrotasks();
  ui.findButton('Encrypt & Send Through Time').click();
  await flushMicrotasks();
  assert.equal(rt.sandbox.apiListLetters().letters.length, 0);

  // Close modal, select File B with the EXACT SAME filename 'same-name.json' and exact same due date!
  ui.findButton('Keep Writing').click();
  await flushMicrotasks();
  ui.byId('offline-json-input').setFiles([{ name: 'same-name.json', content: JSON.stringify(envB) }]);
  await flushMicrotasks();

  ui.findButton('Seal This Letter').click();
  await flushMicrotasks();
  ui.findButton('Encrypt & Send Through Time').click();
  await flushMicrotasks();

  const savedLetters = rt.sandbox.apiListLetters().letters;
  assert.equal(savedLetters.length, 1);
  const storedRawB = rt.sandbox.Storage_.readEncryptedPayload_(savedLetters[0].encrypted_file_id);
  const decryptedB = await ui.sandbox.AfterwordCrypto.decryptLetter(JSON.parse(storedRawB), 'passphrase-beta-456');
  assert.equal(decryptedB.title, 'File B title');
  assert.equal(decryptedB.content, 'Offline Content BETA');

  // Verify retrying exact File A (when File A had failed pre-save) reuses same generated letter_id & request!
  const ui2 = await createUiSession(createGasTestRuntime());
  ui2.findButton('Write a Letter').click();
  await flushMicrotasks();
  ui2.findButton('Offline-Encrypted File').click();
  await flushMicrotasks();
  ui2.findButton('Custom Date & Time').click();
  await flushMicrotasks();
  ui2.byId('custom-datetime').setInput('2027-09-01T07:00');
  await flushMicrotasks();
  const envA2 = JSON.parse(JSON.stringify(envA));
  delete envA2.letter_id; // Force client to assign new ID once and reuse it on retry!
  ui2.byId('offline-json-input').setFiles([{ name: 'fileA.json', content: JSON.stringify(envA2) }]);
  await flushMicrotasks();

  const seenIds = [];
  let failOnce = true;
  ui2.setRpcIntercept((method, args) => {
    if (method === 'apiSealLetter') {
      seenIds.push(args[0].encrypted_payload.letter_id);
      if (failOnce) {
        failOnce = false;
        return { __handled: true, error: { message: 'Transient error before save' } };
      }
    }
    return null;
  });
  ui2.findButton('Seal This Letter').click();
  await flushMicrotasks();
  ui2.findButton('Encrypt & Send Through Time').click();
  await flushMicrotasks();
  ui2.findButton('Encrypt & Send Through Time').click();
  await flushMicrotasks();
  assert.equal(seenIds.length, 2);
  assert.equal(seenIds[0], seenIds[1]);
});

test('UI Item 7: Two real Vault tabs reject stale Part 1/2 attempt, Part 1 -> Part 2 transition & stale generic RETRY_SEND before timeout', async () => {
  const rt = createGasTestRuntime();
  rt.sandbox.apiGetBootstrap();

  // Seed legacy 2-part letter
  const lid = 'ltr_1122aabbccdd3344';
  const dueUtc = '2026-12-09T12:15:00.000Z';
  const twoPartBody = 'Đoạn văn hai phần tab đồng thời ă â đ ê.\n'.repeat(5600);
  const key = Buffer.alloc(32, 0x11);
  const iv = Buffer.alloc(12, 0x22);
  const cph = nodeCrypto.createCipheriv('aes-256-gcm', key, iv);
  cph.setAAD(Buffer.from('afterword-sealed-until-due:v1', 'utf8'));
  const ct = Buffer.concat([cph.update(JSON.stringify({ title: 'Multi Tab Vault', content: twoPartBody }), 'utf8'), cph.final()]);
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
  const file = rt.sandbox.Storage_.saveEncryptedPayload_(lid, JSON.stringify(env));
  rt.sandbox.Config_.setSealKey_(lid, key.toString('base64'));
  rt.sandbox.Database_.createLetter_({
    id: lid,
    schema_version: 2,
    created_at_utc: '2025-01-01T00:00:00.000Z',
    scheduled_at_utc: dueUtc,
    encrypted_file_id: file.fileId,
    status: 'DELIVERY_UNCERTAIN',
    review_required: true,
    review_reason: 'RESTORED_REVIEW_REQUIRED',
    seal_mode: 'UNTIL_DUE',
    recipient_email: 'owner@gmail.com'
  });

  // 1. Open Tab C BEFORE timeout -> sees generic "Approve & Queue Send"
  const tabPreTimeout = await createUiSession(rt);
  tabPreTimeout.findButton('Open Time Capsule Vault').click();
  await flushMicrotasks();

  // Meanwhile, simulate delivery Attempt 1 on Part 1/2 timing out in backend
  rt.sandbox.Database_.updateLetter_(lid, { status: 'SEALED', review_required: false, review_reason: '' });
  rt.state.nowMs = Date.parse(dueUtc) + 1000;
  const origSend = rt.sandbox.MailAppProvider_.send_;
  rt.sandbox.MailAppProvider_.send_ = function (msg) {
    origSend(msg);
    throw new Error('Request timed out on Attempt 1 Part 1/2');
  };
  rt.sandbox.runScheduledDelivery();
  const mailsAfterAtt1 = rt.state.mailSendCount;

  // Stale tabPreTimeout clicks "Approve & Queue Send" -> MUST reject & refresh UI!
  tabPreTimeout.findButton('Approve & Queue Send').click();
  await flushMicrotasks();
  assert.equal(rt.sandbox.Database_.getLetterById_(lid).status, 'DELIVERY_UNCERTAIN');
  assert.equal(rt.state.mailSendCount, mailsAfterAtt1);

  // 2. Open Tab A and Tab B on Part 1/2 Attempt 1
  const tabA = await createUiSession(rt);
  const tabB = await createUiSession(rt);
  tabA.findButton('Open Time Capsule Vault').click();
  tabB.findButton('Open Time Capsule Vault').click();
  await flushMicrotasks();

  // Tab A clicks "Resend Part 1/2" -> scheduler retries Part 1/2 Attempt 2 and times out again!
  rt.sandbox.MailAppProvider_.send_ = function (msg) {
    origSend(msg);
    throw new Error('Request timed out on Attempt 2 Part 1/2');
  };
  tabA.findButton('Resend Part 1/2').click();
  await flushMicrotasks();
  rt.sandbox.runScheduledDelivery();
  const mailsAfterAtt2 = rt.state.mailSendCount;

  // Stale Tab B from Attempt 1 clicks BOTH "I Received Part 1/2" AND refreshes after rejection -> attempt 1 rejected!
  tabB.findButton('I Received Part 1/2').click();
  await flushMicrotasks();
  assert.equal(rt.sandbox.Database_.getLetterById_(lid).in_flight_part, 1);
  assert.equal(rt.sandbox.Database_.getLetterById_(lid).sent_parts_count, 0);
  assert.equal(rt.state.mailSendCount, mailsAfterAtt2);
  // After refresh, Tab B now holds Attempt 2 token; advance backend to Part 2/2 timeout from Tab A, then verify stale Tab A vs Tab B on Part 1 -> Part 2!
  tabA.findButton('Vault').click();
  await flushMicrotasks();
  rt.sandbox.MailAppProvider_.send_ = function (msg) {
    origSend(msg);
    throw new Error('Request timed out Part 2/2');
  };
  tabA.findButton('I Received Part 1/2').click();
  await flushMicrotasks();
  rt.sandbox.runScheduledDelivery();
  const mailsAfterPart2 = rt.state.mailSendCount;

  // Stale Tab B (still showing Attempt 2 of Part 1/2) clicks "Resend Part 1/2" -> REJECTED! Part 2/2 stays intact!
  tabB.findButton('Resend Part 1/2').click();
  await flushMicrotasks();
  assert.equal(rt.sandbox.Database_.getLetterById_(lid).in_flight_part, 2);
  assert.equal(rt.sandbox.Database_.getLetterById_(lid).sent_parts_count, 1);
  assert.equal(rt.state.mailSendCount, mailsAfterPart2);
  // Tab B now refreshed to Part 2/2; confirm final Part 2/2!
  rt.sandbox.MailAppProvider_.send_ = origSend;
  tabB.findButton('I Received Part 2/2').click();
  await flushMicrotasks();
  assert.equal(rt.sandbox.Database_.getLetterById_(lid).status, 'SENT');
  assert.equal(rt.sandbox.Database_.getLetterById_(lid).sent_parts_count, 2);
});

test('UI Item 8 + E2E Vietnamese Journey: Write Vietnamese UNTIL_DUE -> locked in Vault before due -> delivered in Gmail -> unlocked only after final part -> Read Again x2 with 0 emails', async () => {
  const rt = createGasTestRuntime();
  const ui = await createUiSession(rt);

  // Switch UI to Vietnamese
  ui.findButton('VI', true).click();
  await flushMicrotasks();

  const vietTitle = 'Lá thư tiếng Việt gửi tương lai ✉️';
  const vietContent = 'Chào tôi của năm sau,\nNhững ký ức với ă â đ ê ô ơ ư và emoji 🚀 luôn ở đây.\n\nTrân trọng!';

  ui.findButton('Viết một bức thư').click();
  await flushMicrotasks();
  ui.byId('letter-title').setInput(vietTitle);
  ui.byId('letter-body').setInput(vietContent);
  ui.byId('letter-mood').setInput('Bình yên');
  ui.byId('letter-tags').setInput('tương-lai, kỷ-niệm');

  // Click preset custom date/time in VI
  ui.findButton('Ngày & giờ tùy chọn').click();
  await flushMicrotasks();
  ui.byId('custom-datetime').setInput('2027-01-01T08:30'); // +07:00 => 01:30Z
  await flushMicrotasks();

  ui.findButton('Niêm phong bức thư').click();
  await flushMicrotasks();
  ui.findButton('Mã hóa & Gửi vượt thời gian').click();
  await flushMicrotasks();

  assert.ok(ui.getAllText().includes('Những lời nhắn của bạn giờ đang lặng lẽ chờ ngày gửi tới tương lai.'));

  // Enter Vault BEFORE due date: MUST NOT show "Đọc lại", and list DTO contains NO plaintext
  ui.findButton('Mở Kho Ký Ức').click();
  await flushMicrotasks();
  assert.equal(ui.findButtons('Đọc lại').length, 0);
  const rawListJson = JSON.stringify(rt.sandbox.apiListLetters());
  assert.ok(!rawListJson.includes(vietTitle));
  assert.ok(!rawListJson.includes('Chào tôi của năm sau'));

  // Advance clock to due date -> scheduler delivers directly into Gmail body!
  rt.state.nowMs = Date.parse('2027-01-01T01:30:00.000Z') + 1000;
  assert.equal(rt.sandbox.runScheduledDelivery().sent, 1);
  assert.equal(rt.state.sentEmails.length, 1);
  assert.ok(rt.state.sentEmails[0].body.includes(vietContent));
  assert.ok(rt.state.sentEmails[0].htmlBody.includes(vietTitle));
  assert.equal(rt.state.sentEmails[0].attachments, undefined);

  // Refresh Vault view -> "Đọc lại" button now appears!
  ui.findButton('Kho lưu trữ').click();
  await flushMicrotasks();
  const mailsAfterSend = rt.state.mailSendCount;

  // Read Again #1 and #2 -> exact Vietnamese & newlines displayed safely, 0 extra emails!
  ui.findButton('Đọc lại').click();
  await flushMicrotasks();
  let modalText = ui.getAllText();
  assert.ok(modalText.includes(vietTitle));
  assert.ok(modalText.includes(vietContent));
  ui.findButton('Đóng', true).click();
  await flushMicrotasks();

  ui.findButton('Đọc lại').click();
  await flushMicrotasks();
  modalText = ui.getAllText();
  assert.ok(modalText.includes(vietContent));
  ui.findButton('Đóng', true).click();
  await flushMicrotasks();
  assert.equal(rt.state.mailSendCount, mailsAfterSend);

  // Also test 2-part letter in UI: Vault MUST NOT show "Đọc lại" after Part 1/2; shows ONLY after Part 2/2 completes!
  const lid2 = 'ltr_9900aabbccdd1122';
  const twoBody = 'Nội dung hai phần trên Vault UI.\n'.repeat(5600);
  const k2 = Buffer.alloc(32, 0x71);
  const iv2 = Buffer.alloc(12, 0x72);
  const cph2 = nodeCrypto.createCipheriv('aes-256-gcm', k2, iv2);
  cph2.setAAD(Buffer.from('afterword-sealed-until-due:v1', 'utf8'));
  const ct2 = Buffer.concat([cph2.update(JSON.stringify({ title: '2-Part UI Lock Check', content: twoBody }), 'utf8'), cph2.final()]);
  const env2 = {
    format: 'afterword-encrypted-letter',
    format_version: 1,
    mode: 'UNTIL_DUE',
    letter_id: lid2,
    created_at_utc: '2025-01-01T00:00:00.000Z',
    scheduled_at_utc: '2027-01-01T01:30:00.000Z',
    crypto: { cipher: 'AES-256-GCM', kdf: 'NONE', iv_b64: iv2.toString('base64'), tag_length_bits: 128, aad: 'afterword-sealed-until-due:v1' },
    ciphertext_b64: Buffer.concat([ct2, cph2.getAuthTag()]).toString('base64')
  };
  const f2 = rt.sandbox.Storage_.saveEncryptedPayload_(lid2, JSON.stringify(env2));
  rt.sandbox.Config_.setSealKey_(lid2, k2.toString('base64'));
  rt.sandbox.Database_.createLetter_({
    id: lid2,
    schema_version: 2,
    created_at_utc: '2025-01-01T00:00:00.000Z',
    scheduled_at_utc: '2027-01-01T01:30:00.000Z',
    encrypted_file_id: f2.fileId,
    status: 'SEALED',
    seal_mode: 'UNTIL_DUE',
    recipient_email: 'owner@gmail.com'
  });

  // Send ONLY Part 1/2 (quota=1)
  rt.state.remainingQuota = 1;
  rt.sandbox.runScheduledDelivery();
  ui.findButton('Kho lưu trữ').click();
  await flushMicrotasks();
  // Only the 1st completed letter has "Đọc lại" (not the 1/2 partial one!)
  assert.equal(ui.findButtons('Đọc lại').length, 1);

  // Send Part 2/2 -> now BOTH letters have "Đọc lại"!
  rt.state.remainingQuota = 50;
  rt.state.nowMs += 65 * 60 * 1000;
  rt.sandbox.runScheduledDelivery();
  ui.findButton('Kho lưu trữ').click();
  await flushMicrotasks();
  assert.equal(ui.findButtons('Đọc lại').length, 2);
});

test('UI Item 11: Real Vault cancel completes failed key deletion via cleanup button and handles DeliveryLogs warning cleanly', async () => {
  const rt = createGasTestRuntime();
  const ui = await createUiSession(rt);

  ui.findButton('Write a Letter').click();
  await flushMicrotasks();
  ui.byId('letter-title').setInput('Cancel UI test');
  ui.byId('letter-body').setInput('Xóa khóa an toàn.');
  ui.findButton('Seal This Letter').click();
  await flushMicrotasks();
  ui.findButton('Encrypt & Send Through Time').click();
  await flushMicrotasks();
  const lid = rt.sandbox.apiListLetters().letters[0].id;

  ui.findButton('Enter Time Capsule Vault').click();
  await flushMicrotasks();

  // Fail seal-key delete on first Cancel click
  rt.state.failNextSealKeyDelete = new Error('Key property locked');
  ui.findButton('Cancel', true).click();
  await flushMicrotasks();
  ui.findButton('Confirm', true).click();
  await flushMicrotasks();

  // Refresh Vault -> card is CANCELLED and shows "Complete Cancel Cleanup"!
  ui.findButton('Vault').click();
  await flushMicrotasks();
  assert.equal(rt.sandbox.Database_.getLetterById_(lid).status, 'CANCELLED');
  assert.equal(rt.sandbox.Config_.hasSealKey_(lid), true);

  ui.findButton('Complete Cancel Cleanup').click();
  await flushMicrotasks();
  assert.equal(rt.sandbox.Config_.hasSealKey_(lid), false);
  assert.equal(ui.findButtons('Complete Cancel Cleanup').length, 0);

  // Verify DeliveryLogs warning on cancel preserves CANCELLED commit & displays warning toast
  ui.findButton('Write', true).click();
  await flushMicrotasks();
  ui.byId('letter-title').setInput('Cancel log warning test');
  ui.byId('letter-body').setInput('Lỗi ghi log nhưng vẫn hủy.');
  ui.findButton('Seal This Letter').click();
  await flushMicrotasks();
  ui.findButton('Encrypt & Send Through Time').click();
  await flushMicrotasks();
  const lidLog = rt.sandbox.apiListLetters().letters.find((x) => x.id !== lid).id;

  ui.findButton('Enter Time Capsule Vault').click();
  await flushMicrotasks();
  const origAppend = rt.sandbox.Database_.appendDeliveryLog_;
  rt.sandbox.Database_.appendDeliveryLog_ = function () {
    throw new Error('DeliveryLogs unavailable');
  };
  const cancelBtns = ui.findButtons('Cancel', true);
  cancelBtns[cancelBtns.length - 1].click();
  await flushMicrotasks();
  ui.findButton('Confirm', true).click();
  await flushMicrotasks();
  rt.sandbox.Database_.appendDeliveryLog_ = origAppend;

  assert.equal(rt.sandbox.Database_.getLetterById_(lidLog).status, 'CANCELLED');
  assert.ok(ui.getToasts().some((t) => t.text.includes('DeliveryLogs returned a warning')));
});

test('UI Item 12: Open Vault tab auto-refreshes via visibilitychange when background delivery finishes & Health separates trigger vs delivery attention', async () => {
  const rt = createGasTestRuntime();
  rt.sandbox.apiGetBootstrap();
  rt.sandbox.apiInstallScheduler(15);
  rt.state.nowMs += 60000;
  rt.sandbox.runScheduledDelivery(); // Trigger is HEALTHY

  const dueUtc = new Date(rt.state.nowMs + 120000).toISOString();
  const ui = await createUiSession(rt);
  await uiCryptoHelperSeal(ui, rt, dueUtc, 'Auto refresh test');
  ui.findButton('Open Time Capsule Vault').click();
  await flushMicrotasks();
  // Before due: zero Read Again buttons
  assert.equal(ui.findButtons('Read Again').length, 0);

  // Background scheduler runs to completion while user was away from the Vault tab
  rt.state.nowMs = Date.parse(dueUtc) + 1000;
  assert.equal(rt.sandbox.runScheduledDelivery().sent, 1);

  // Tab returns to visible WITHOUT full page reload -> Read Again appears automatically!
  ui.emitVisibility('visible');
  await flushMicrotasks();
  assert.equal(ui.findButtons('Read Again').length, 1);

  // Also trigger an uncertain timeout on a 2nd letter -> Settings & Health UI shows Trigger Healthy + Delivery Attention!
  const due2 = new Date(rt.state.nowMs + 120000).toISOString();
  await uiCryptoHelperSeal(ui, rt, due2, 'Uncertain health UI');
  rt.state.nowMs = Date.parse(due2) + 1000;
  const origSend = rt.sandbox.MailAppProvider_.send_;
  rt.sandbox.MailAppProvider_.send_ = function (msg) {
    origSend(msg);
    throw new Error('Request timed out');
  };
  rt.sandbox.runScheduledDelivery();
  rt.sandbox.MailAppProvider_.send_ = origSend;

  ui.findButton('Settings & Health').click();
  await flushMicrotasks();
  const settingsText = ui.getAllText();
  assert.ok(settingsText.includes('Healthy (15m)'));
  assert.ok(settingsText.includes('Needs Attention'));
  assert.ok(ui.byId('health-delivery-attention'));
});

test('UI Item 13: Multi-tab Settings + EN/VI toggle isolation & New York DST nonexistent/ambiguous conversions match server & envelope', async () => {
  const rt = createGasTestRuntime();
  const tabA = await createUiSession(rt);
  const tabB = await createUiSession(rt);

  // Tab A saves new recipient + America/New_York
  tabA.findButton('Settings & Health').click();
  await flushMicrotasks();
  tabA.byId('cfg-recipient').setInput('pinned.ny@gmail.com');
  tabA.byId('cfg-timezone').setChange('America/New_York');
  tabA.byId('btn-save-settings').click();
  await flushMicrotasks();

  // Stale Tab B still holds initial 'owner@gmail.com' / 'Asia/Ho_Chi_Minh' -> clicks VI toggle
  tabB.findButton('VI', true).click();
  await flushMicrotasks();

  // Server settings MUST keep Tab A's recipient & America/New_York!
  const afterLang = rt.sandbox.apiGetSettings().settings;
  assert.equal(afterLang.recipientEmail, 'pinned.ny@gmail.com');
  assert.equal(afterLang.timezone, 'America/New_York');
  assert.equal(afterLang.language, 'vi');

  // Reopen fresh Compose session with America/New_York
  const uiNy = await createUiSession(rt);
  uiNy.findButton('EN', true).click();
  await flushMicrotasks();
  uiNy.findButton('Write a Letter').click();
  await flushMicrotasks();
  uiNy.byId('letter-title').setInput('NY DST Test');
  uiNy.byId('letter-body').setInput('Testing spring-forward and fall-back DST accuracy.');
  uiNy.findButton('Custom Date & Time').click();
  await flushMicrotasks();

  // 1. Nonexistent spring-forward time in America/New_York: 2027-03-14T02:30 -> error notice shown & Seal blocked!
  uiNy.byId('custom-datetime').setInput('2027-03-14T02:30');
  await flushMicrotasks();
  assert.ok(uiNy.byId('dst-nonexistent-error'));
  uiNy.findButton('Seal This Letter').click();
  await flushMicrotasks();
  assert.equal(uiNy.findButtons('Encrypt & Send Through Time').length, 0); // Modal did not open!

  // 2. Ambiguous fall-back time in America/New_York: 2027-11-07T01:30 -> TWO occurrences shown!
  uiNy.byId('custom-datetime').setInput('2027-11-07T01:30');
  await flushMicrotasks();
  assert.ok(uiNy.byId('dst-ambiguous-box'));
  assert.ok(uiNy.byId('dst-choice-0').textContent.includes('2027-11-07T05:30:00.000Z')); // EDT UTC-04:00
  assert.ok(uiNy.byId('dst-choice-1').textContent.includes('2027-11-07T06:30:00.000Z')); // EST UTC-05:00

  // Must explicitly select an occurrence before modal opens
  uiNy.findButton('Seal This Letter').click();
  await flushMicrotasks();
  assert.equal(uiNy.findButtons('Encrypt & Send Through Time').length, 0);

  // User chooses 2nd occurrence (EST UTC-05:00 -> 2027-11-07T06:30:00.000Z)
  uiNy.byId('dst-choice-1').click();
  await flushMicrotasks();
  assert.ok(uiNy.byId('scheduled-preview-utc').textContent.includes('2027-11-07T06:30:00.000Z'));

  uiNy.findButton('Seal This Letter').click();
  await flushMicrotasks();
  assert.ok(uiNy.getAllText().includes('2027-11-07T06:30:00.000Z'));
  uiNy.findButton('Encrypt & Send Through Time').click();
  await flushMicrotasks();

  const row = rt.sandbox.apiListLetters().letters[0];
  assert.equal(row.scheduled_at_utc, '2027-11-07T06:30:00.000Z');
  assert.equal(row.recipient_email, 'pinned.ny@gmail.com');
  const savedEnv = JSON.parse(rt.sandbox.Storage_.readEncryptedPayload_(row.encrypted_file_id));
  assert.equal(savedEnv.scheduled_at_utc, '2027-11-07T06:30:00.000Z');

  // Also verify Vietnam normal time in Asia/Ho_Chi_Minh converts cleanly (+07:00)
  const uiVn = await createUiSession(createGasTestRuntime());
  assert.equal(uiVn.sandbox.AfterwordUI.resolveTimezoneWallTime('2027-01-15T20:30', 'Asia/Ho_Chi_Minh').status, 'UNIQUE');
  assert.equal(uiVn.sandbox.AfterwordUI.timezoneWallTimeToUtcIso('2027-01-15T20:30', 'Asia/Ho_Chi_Minh'), '2027-01-15T13:30:00.000Z');
});

async function uiCryptoHelperSeal(ui, rt, dueUtc, title) {
  const sealed = await ui.sandbox.AfterwordCrypto.encryptUntilDue({
    title,
    content: 'Content for ' + title,
    createdAtUtc: new Date(rt.state.nowMs).toISOString(),
    scheduledAtUtc: dueUtc,
    recipientEmail: 'owner@gmail.com'
  });
  return rt.sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: dueUtc,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sealed.envelope,
    seal_key_b64: sealed.sealKeyB64
  }).letter;
}

test('UI Bug 5: Stale Cancel modal snapshot rejects cancellation after Part 1/2 sends while preserving key and Part 2/2 delivery', async () => {
  const rt = createGasTestRuntime();
  rt.sandbox.apiGetBootstrap();
  rt.sandbox.Config_.UNTIL_DUE_EMAIL_LIMIT_BYTES = 5000;

  const dueUtc = '2026-12-09T12:05:00.000Z';
  const uiA = await createUiSession(rt);
  const longText = 'Nội dung hai phần để kiểm tra hộp thoại Hủy thư cũ.\n'.repeat(85);
  const sealed = await uiA.sandbox.AfterwordCrypto.encryptUntilDue({
    title: 'Bug 5 Cancel Stale',
    content: longText,
    createdAtUtc: '2026-12-09T12:00:00.000Z',
    scheduledAtUtc: dueUtc,
    recipientEmail: 'owner@gmail.com'
  });
  const l = rt.sandbox.apiSealLetter({
    seal_mode: 'UNTIL_DUE',
    scheduled_at_utc: dueUtc,
    confirmed_recipient_email: 'owner@gmail.com',
    encrypted_payload: sealed.envelope,
    seal_key_b64: sealed.sealKeyB64
  }).letter;

  // Tab A opens Vault and clicks Cancel while SEALED (capturing SEALED snapshot in cancel_confirm modal)
  uiA.findButton('Open Time Capsule Vault').click();
  await flushMicrotasks();
  uiA.findButton('Cancel', true).click();
  await flushMicrotasks();
  assert.ok(uiA.findButton('Confirm', true));

  // Scheduler advances to due date, sends Part 1/2, and hits quota before Part 2/2 -> RETRY_PENDING (1/2)
  rt.state.nowMs = Date.parse(dueUtc) + 1000;
  rt.state.remainingQuota = 1;
  rt.sandbox.runScheduledDelivery();
  assert.equal(rt.sandbox.Database_.getLetterById_(l.id).status, 'RETRY_PENDING');
  assert.equal(rt.sandbox.Database_.getLetterById_(l.id).sent_parts_count, 1);

  // Stale Tab A clicks "Confirm" -> MUST reject with STALE_LETTER_STATE, keep seal key, refresh UI!
  uiA.findButton('Confirm', true).click();
  await flushMicrotasks();
  assert.equal(rt.sandbox.Database_.getLetterById_(l.id).status, 'RETRY_PENDING');
  assert.equal(rt.sandbox.Config_.hasSealKey_(l.id), true);
  assert.equal(uiA.findButtons('Confirm', true).length, 0);

  // Part 2/2 delivers cleanly when quota restores and clock passes retry window
  rt.state.remainingQuota = 100;
  rt.state.nowMs += 65 * 60 * 1000;
  assert.equal(rt.sandbox.runScheduledDelivery().sent, 1);
  assert.equal(rt.sandbox.Database_.getLetterById_(l.id).status, 'SENT');
  assert.equal(rt.state.sentEmails.length, 2);
});

test('UI Bug 6: Changing timezone recalculates unsubmitted compose draft UTC while preserving submitted retry UTC', async () => {
  const rt = createGasTestRuntime();
  const ui = await createUiSession(rt);

  ui.findButton('Write a Letter').click();
  await flushMicrotasks();
  ui.byId('letter-title').setInput('Bug 6 Timezone Draft');
  ui.byId('letter-body').setInput('Kiểm tra đổi múi giờ từ +07:00 sang UTC.');
  ui.findButton('Custom Date & Time').click();
  await flushMicrotasks();
  ui.byId('custom-datetime').setInput('2027-05-01T08:30');
  await flushMicrotasks();

  // Preview & confirm modal under Asia/Ho_Chi_Minh -> 01:30Z
  assert.ok(ui.byId('scheduled-preview-utc').textContent.includes('2027-05-01T01:30:00.000Z'));
  ui.findButton('Seal This Letter').click();
  await flushMicrotasks();
  assert.ok(ui.getAllText().includes('2027-05-01T01:30:00.000Z'));

  // Cancel back, change timezone to UTC in Settings, return to Compose -> MUST recalculate to 08:30Z!
  ui.findButton('Keep Writing').click();
  await flushMicrotasks();
  ui.findButton('Settings & Health').click();
  await flushMicrotasks();
  ui.byId('cfg-timezone').setChange('UTC');
  ui.byId('btn-save-settings').click();
  await flushMicrotasks();

  ui.findButton('Write').click();
  await flushMicrotasks();
  assert.ok(ui.byId('scheduled-preview-utc').textContent.includes('2027-05-01T08:30:00.000Z'));
  ui.findButton('Seal This Letter').click();
  await flushMicrotasks();
  assert.ok(ui.getAllText().includes('2027-05-01T08:30:00.000Z'));
  ui.findButton('Encrypt & Send Through Time').click();
  await flushMicrotasks();

  const row = rt.sandbox.apiListLetters().letters[0];
  assert.equal(row.scheduled_at_utc, '2027-05-01T08:30:00.000Z');
  const savedEnv = JSON.parse(rt.sandbox.Storage_.readEncryptedPayload_(row.encrypted_file_id));
  assert.equal(savedEnv.scheduled_at_utc, '2027-05-01T08:30:00.000Z');

  // Control: submitted request with lost response keeps original submitted timestamp & ID on retry!
  const ui2 = await createUiSession(rt);
  ui2.findButton('Write a Letter').click();
  await flushMicrotasks();
  ui2.byId('letter-title').setInput('Bug 6 Retry Control');
  ui2.byId('letter-body').setInput('Giữ nguyên timestamp đã submit khi mất phản hồi.');
  ui2.findButton('Custom Date & Time').click();
  await flushMicrotasks();
  ui2.byId('custom-datetime').setInput('2027-06-01T08:30'); // UTC -> 08:30Z
  await flushMicrotasks();

  const origApiSeal = rt.sandbox.apiSealLetter;
  let lostOnce = true;
  rt.sandbox.apiSealLetter = function (req) {
    const out = origApiSeal(req);
    if (lostOnce) {
      lostOnce = false;
      throw new Error('Lost network response');
    }
    return out;
  };
  ui2.findButton('Seal This Letter').click();
  await flushMicrotasks();
  ui2.findButton('Encrypt & Send Through Time').click();
  await flushMicrotasks();

  rt.sandbox.apiSealLetter = origApiSeal;
  ui2.findButton('Encrypt & Send Through Time').click();
  await flushMicrotasks();
  const letters = rt.sandbox.apiListLetters().letters;
  assert.equal(letters.length, 2);
  assert.equal(letters[1].scheduled_at_utc, '2027-06-01T08:30:00.000Z');
});

test('UI Bug 7: Two Settings tabs editing recipient and timezone independently preserve both changes', async () => {
  const rt = createGasTestRuntime();
  const tabA = await createUiSession(rt);
  const tabB = await createUiSession(rt);

  tabA.findButton('Settings & Health').click();
  tabB.findButton('Settings & Health').click();
  await flushMicrotasks();

  // Tab A edits ONLY recipientEmail and saves
  tabA.byId('cfg-recipient').setInput('taba.recipient@gmail.com');
  tabA.byId('btn-save-settings').click();
  await flushMicrotasks();

  // Stale Tab B edits ONLY timezone and saves -> MUST NOT overwrite Tab A's recipientEmail!
  tabB.byId('cfg-timezone').setChange('Asia/Tokyo');
  tabB.byId('btn-save-settings').click();
  await flushMicrotasks();

  const finalSettings = rt.sandbox.apiGetSettings().settings;
  assert.equal(finalSettings.recipientEmail, 'taba.recipient@gmail.com');
  assert.equal(finalSettings.timezone, 'Asia/Tokyo');
});

test('UI Bug 8: Key bundle export UI distinguishes complete, partial (with SENT + pending missing), all-missing (0 keys), and none-needed', async () => {
  // Case 1: No UNTIL_DUE letters need keys
  const rt1 = createGasTestRuntime();
  const ui1 = await createUiSession(rt1);
  ui1.findButton('Settings & Health').click();
  await flushMicrotasks();
  ui1.findButton('Export Key Recovery Bundle (.json)').click();
  await flushMicrotasks();
  ui1.byId('kb-export-pass').setInput('bundle-pass-1234');
  ui1.byId('kb-export-pass-confirm').setInput('bundle-pass-1234');
  ui1.findButton('Encrypt & Download Key Bundle').click();
  await flushMicrotasks();
  assert.equal(ui1.downloads.length, 0);
  assert.ok(ui1.byId('key-bundle-export-status').textContent.includes('No "Seal Until Due Date" letters require seal keys'));

  // Case 2: Complete (2 active keys, 0 missing)
  const rt2 = createGasTestRuntime();
  const ui2 = await createUiSession(rt2);
  const lPend = await uiCryptoHelperSeal(ui2, rt2, '2028-01-01T00:00:00.000Z', 'Pending 1');
  const lSent = await uiCryptoHelperSeal(ui2, rt2, '2028-01-02T00:00:00.000Z', 'Sent 1');
  rt2.sandbox.Database_.updateLetter_(lSent.id, { status: 'SENT', sent_at_utc: '2026-12-09T12:05:00.000Z', sent_parts_count: 1, total_parts_count: 1, part_delivery_state: 'SENT' });

  ui2.findButton('Settings & Health').click();
  await flushMicrotasks();
  ui2.findButton('Export Key Recovery Bundle (.json)').click();
  await flushMicrotasks();
  ui2.byId('kb-export-pass').setInput('bundle-pass-1234');
  ui2.byId('kb-export-pass-confirm').setInput('bundle-pass-1234');
  ui2.findButton('Encrypt & Download Key Bundle').click();
  for (let w = 0; w < 30 && ui2.downloads.length < 1; w++) {
    await new Promise((r) => setTimeout(r, 30));
    await flushMicrotasks();
  }
  assert.equal(ui2.downloads.length, 1);
  assert.ok(ui2.byId('key-bundle-export-status').textContent.includes('Complete key bundle exported (2 key(s))'));

  // Case 3: Partial (delete SENT letter key -> 1 exported, 1 SENT missing key for Vault Read Again)
  rt2.sandbox.Config_.deleteSealKey_(lSent.id);
  ui2.findButton('Export Key Recovery Bundle (.json)').click();
  await flushMicrotasks();
  ui2.byId('kb-export-pass').setInput('bundle-pass-1234');
  ui2.byId('kb-export-pass-confirm').setInput('bundle-pass-1234');
  ui2.findButton('Encrypt & Download Key Bundle').click();
  for (let w = 0; w < 30 && ui2.downloads.length < 2; w++) {
    await new Promise((r) => setTimeout(r, 30));
    await flushMicrotasks();
  }
  assert.equal(ui2.downloads.length, 2);
  const partialText = ui2.byId('key-bundle-export-status').textContent;
  assert.ok(partialText.includes('Partial key bundle exported (1 key(s))'));
  assert.ok(partialText.includes(lSent.id));
  assert.ok(partialText.includes('SENT needing key for Vault Read Again'));

  // Case 4: All missing (delete pending letter key too -> 0 exported, lists both pending & SENT IDs)
  rt2.sandbox.Config_.deleteSealKey_(lPend.id);
  ui2.findButton('Export Key Recovery Bundle (.json)').click();
  await flushMicrotasks();
  ui2.byId('kb-export-pass').setInput('bundle-pass-1234');
  ui2.byId('kb-export-pass-confirm').setInput('bundle-pass-1234');
  ui2.findButton('Encrypt & Download Key Bundle').click();
  await flushMicrotasks();
  assert.equal(ui2.downloads.length, 2); // No download when 0 keys
  const allMissText = ui2.byId('key-bundle-export-status').textContent;
  assert.ok(allMissText.includes('Cannot export key bundle (0 keys exported)'));
  assert.ok(allMissText.includes(lPend.id));
  assert.ok(allMissText.includes(lSent.id));
});

test('UI E2E Acceptance: Real Compose Vietnamese multi-part + short UNTIL_DUE -> locked until 2/2 -> exact MailApp reassembly -> Read Again x2 with 0 extra emails', async () => {
  const rt = createGasTestRuntime();
  const ui = await createUiSession(rt);
  ui.findButton('VI', true).click();
  await flushMicrotasks();

  // 1. Compose long Vietnamese UNTIL_DUE letter with newlines & emoji via real Compose UI
  const longTitle = 'Thư tiếng Việt nhiều phần ✉️';
  const longContent = ('Chào bạn của tương lai,\nDòng tiếng Việt có dấu ă â đ ê ô ơ ư và emoji 🌟🚀.\n').repeat(65);
  ui.findButton('Viết một bức thư').click();
  await flushMicrotasks();
  ui.byId('letter-title').setInput(longTitle);
  ui.byId('letter-body').setInput(longContent);
  ui.findButton('Ngày & giờ tùy chọn').click();
  await flushMicrotasks();
  ui.byId('custom-datetime').setInput('2036-12-09T19:05'); // +07:00 => 12:05Z
  await flushMicrotasks();
  ui.findButton('Niêm phong bức thư').click();
  await flushMicrotasks();
  ui.findButton('Mã hóa & Gửi vượt thời gian').click();
  await flushMicrotasks();
  await waitForCondition(() => rt.sandbox.apiListLetters().letters.length >= 1);
  await flushMicrotasks();

  const longId = rt.sandbox.apiListLetters().letters[0].id;

  // Before due: locked in Vault UI & apiReadSentLetter
  ui.findButton('Mở Kho Ký Ức').click();
  await flushMicrotasks();
  assert.equal(ui.findButtons('Đọc lại').length, 0);
  assert.throws(() => rt.sandbox.apiReadSentLetter(longId), /LETTER_NOT_SENT/);

  // After due but BEFORE send: still locked
  rt.state.nowMs = Date.parse('2036-12-09T12:05:00.000Z') + 1000;
  assert.throws(() => rt.sandbox.apiReadSentLetter(longId), /LETTER_NOT_SENT/);

  // Deliver Part 1/2 only (quota = 1) -> still locked in Vault & API!
  rt.sandbox.Config_.UNTIL_DUE_EMAIL_LIMIT_BYTES = 5000;
  rt.state.remainingQuota = 1;
  rt.sandbox.runScheduledDelivery();
  assert.equal(rt.state.sentEmails.length, 1);
  assert.throws(() => rt.sandbox.apiReadSentLetter(longId), /LETTER_NOT_SENT/);
  ui.findButton('Kho lưu trữ').click();
  await flushMicrotasks();
  assert.equal(ui.findButtons('Đọc lại').length, 0);

  // Deliver Part 2/2 -> exact character-for-character reassembly from 2 MailApp email bodies!
  rt.state.remainingQuota = 100;
  rt.state.nowMs += 65 * 60 * 1000;
  assert.equal(rt.sandbox.runScheduledDelivery().sent, 1);
  assert.equal(rt.state.sentEmails.length, 2);

  const slice1 = rt.sandbox.Mailer_.extractMultipartContentSlice_(rt.state.sentEmails[0].body, 1, 2);
  const slice2 = rt.sandbox.Mailer_.extractMultipartContentSlice_(rt.state.sentEmails[1].body, 2, 2);
  assert.equal(slice1 + slice2, longContent);

  // Refresh Vault -> "Đọc lại" unlocked; click twice -> 0 extra emails!
  ui.findButton('Kho lưu trữ').click();
  await flushMicrotasks();
  assert.equal(ui.findButtons('Đọc lại').length, 1);
  const emailsBeforeRead = rt.state.mailSendCount;
  ui.findButton('Đọc lại').click();
  await flushMicrotasks();
  assert.ok(ui.getAllText().includes(longContent));
  ui.findButton('Đóng', true).click();
  await flushMicrotasks();
  ui.findButton('Đọc lại').click();
  await flushMicrotasks();
  ui.findButton('Đóng', true).click();
  await flushMicrotasks();
  assert.equal(rt.state.mailSendCount, emailsBeforeRead);

  // 2. Short Vietnamese letter via real Compose UI -> readable directly in 1 email body
  rt.sandbox.Config_.UNTIL_DUE_EMAIL_LIMIT_BYTES = 180000;
  const shortContent = 'Thư ngắn tiếng Việt:\nHẹn gặp lại nhé! 🌱';
  ui.findButton('Viết thư').click();
  await flushMicrotasks();
  ui.byId('letter-title').setInput('Thư ngắn 1 phần');
  ui.byId('letter-body').setInput(shortContent);
  ui.findButton('Ngày & giờ tùy chọn').click();
  await flushMicrotasks();
  ui.byId('custom-datetime').setInput('2036-12-09T21:00'); // +07:00 => 14:00Z
  await flushMicrotasks();
  ui.findButton('Niêm phong bức thư').click();
  await flushMicrotasks();
  ui.findButton('Mã hóa & Gửi vượt thời gian').click();
  await flushMicrotasks();
  await waitForCondition(() => rt.sandbox.apiListLetters().letters.length >= 2);
  await flushMicrotasks();

  rt.state.nowMs = Date.parse('2036-12-09T14:00:00.000Z') + 1000;
  assert.equal(rt.sandbox.runScheduledDelivery().sent, 1);
  assert.equal(rt.state.sentEmails.length, 3);
  assert.ok(rt.state.sentEmails[2].body.includes(shortContent));
});

test('UI Round 2 Issue 3: Both America/New_York 2027-11-07T01:30 DST occurrences survive lost response + timezone switch to UTC with 1 ID, 1 row, 1 file, 1 email', async () => {
  const occurrences = [
    { choiceId: 'dst-choice-0', expectedUtc: '2027-11-07T05:30:00.000Z' },
    { choiceId: 'dst-choice-1', expectedUtc: '2027-11-07T06:30:00.000Z' }
  ];

  for (const occ of occurrences) {
    const rt = createGasTestRuntime();
    rt.sandbox.apiGetBootstrap();
    rt.sandbox.apiUpdateSettings({ recipientEmail: 'owner@gmail.com', timezone: 'America/New_York', language: 'en' });

    const ui = await createUiSession(rt);
    ui.findButton('Write a Letter').click();
    await flushMicrotasks();
    ui.byId('letter-title').setInput(`DST Retry ${occ.expectedUtc}`);
    ui.byId('letter-body').setInput(`Kiểm tra DST lặp ${occ.expectedUtc}`);
    ui.findButton('Custom Date & Time').click();
    await flushMicrotasks();
    ui.byId('custom-datetime').setInput('2027-11-07T01:30');
    await flushMicrotasks();
    ui.byId(occ.choiceId).click();
    await flushMicrotasks();

    // Server saves letter, then response is lost!
    const origApiSeal = rt.sandbox.apiSealLetter;
    let lostOnce = true;
    rt.sandbox.apiSealLetter = function (req) {
      const out = origApiSeal(req);
      if (lostOnce) {
        lostOnce = false;
        throw new Error('Network lost after server commit');
      }
      return out;
    };

    ui.findButton('Seal This Letter').click();
    await flushMicrotasks();
    ui.findButton('Encrypt & Send Through Time').click();
    await flushMicrotasks();

    // Close modal, switch Settings timezone to UTC, return to Compose, and retry!
    rt.sandbox.apiSealLetter = origApiSeal;
    ui.findButton('Keep Writing').click();
    await flushMicrotasks();
    ui.findButton('Settings & Health').click();
    await flushMicrotasks();
    ui.byId('cfg-timezone').setChange('UTC');
    ui.byId('btn-save-settings').click();
    await flushMicrotasks();
    ui.findButton('Write').click();
    await flushMicrotasks();
    ui.findButton('Seal This Letter').click();
    await flushMicrotasks();
    ui.findButton('Encrypt & Send Through Time').click();
    await flushMicrotasks();

    const rows = rt.sandbox.Database_.listLetters_();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].scheduled_at_utc, occ.expectedUtc);
    assert.equal(rt.sandbox.Storage_.findFilesByLetterId_(rows[0].id).length, 1);

    rt.state.nowMs = Date.parse(occ.expectedUtc) + 1000;
    assert.equal(rt.sandbox.runScheduledDelivery().sent, 1);
    assert.equal(rt.state.sentEmails.length, 1);
  }
});

test('UI Round 2 Issue 5: Vault UI hides Read Again and displays SCHEDULE_MISMATCH when Sheets date diverges from envelope', async () => {
  const rt = createGasTestRuntime();
  rt.sandbox.apiGetBootstrap();
  const realDue = '2026-12-09T12:05:00.000Z';
  const l = await uiCryptoHelperSeal(await createUiSession(rt), rt, realDue, 'UI Issue 5 Schedule');

  rt.state.nowMs = Date.parse(realDue) + 1000;
  assert.equal(rt.sandbox.runScheduledDelivery().sent, 1);

  // Tamper Sheets scheduled_at_utc
  rt.sandbox.Database_.updateLetter_(l.id, { scheduled_at_utc: '2026-12-09T12:01:00.000Z' });
  const ui = await createUiSession(rt);
  ui.findButton('Open Time Capsule Vault').click();
  await flushMicrotasks();
  assert.equal(ui.findButtons('Read Again').length, 0);
  assert.ok(ui.getAllText().includes('scheduled timestamp in Sheets does not match the encrypted envelope'));

  // Restore matching date -> Read Again button reappears!
  rt.sandbox.Database_.updateLetter_(l.id, { scheduled_at_utc: realDue });
  ui.findButton('Vault').click();
  await flushMicrotasks();
  assert.equal(ui.findButtons('Read Again').length, 1);
});

test('UI Round 2 Issue 7: Settings Backup Restore UI displays repaired letter IDs and retryable read errors separately from duplicates', async () => {
  const rtSrc = createGasTestRuntime();
  rtSrc.sandbox.apiGetBootstrap();
  const l = await uiCryptoHelperSeal(await createUiSession(rtSrc), rtSrc, '2028-05-01T00:00:00.000Z', 'UI Issue 7 Repair');
  const backup = rtSrc.sandbox.apiExportBackup().backup;

  const rtDest = createGasTestRuntime({ effectiveEmail: 'dest@gmail.com', activeEmail: 'dest@gmail.com' });
  rtDest.sandbox.apiGetBootstrap();
  rtDest.sandbox.apiImportBackup(backup, {});

  // Delete Drive file (FILE_NOT_FOUND) -> UI restore shows repaired ID!
  const fId = rtDest.sandbox.Database_.getLetterById_(l.id).encrypted_file_id;
  rtDest.state.driveFiles.delete(fId);

  const ui = await createUiSession(rtDest);
  ui.findButton('Settings & Health').click();
  await flushMicrotasks();
  ui.byId('backup-import-file').setFiles([{ name: 'backup.json', content: JSON.stringify(backup) }]);
  await flushMicrotasks();
  ui.findButton('Validate & Restore Backup').click();
  await flushMicrotasks();

  const summary1 = ui.byId('backup-restore-summary').textContent;
  assert.ok(summary1.includes(`1 repaired (${l.id})`));
  assert.ok(summary1.includes('0 duplicates skipped'));

  // Inject transient read error -> UI shows retryable read/permission error, NOT duplicate!
  const origRead = rtDest.sandbox.Storage_.readEncryptedPayload_;
  rtDest.sandbox.Storage_.readEncryptedPayload_ = function () {
    throw new Error('Drive transient read failure');
  };
  ui.byId('backup-import-file').setFiles([{ name: 'backup.json', content: JSON.stringify(backup) }]);
  await flushMicrotasks();
  ui.findButton('Validate & Restore Backup').click();
  await flushMicrotasks();
  rtDest.sandbox.Storage_.readEncryptedPayload_ = origRead;

  const summary2 = ui.byId('backup-restore-summary').textContent;
  assert.ok(summary2.includes(`1 retryable read/permission error(s) (${l.id} [STORAGE_RETRYABLE])`));
  assert.ok(summary2.includes('0 duplicates skipped'));
});

test('UI Round 2 Issue 9: Settings UI reconciles lost-response after save and handles atomic failure without claiming save', async () => {
  const rt = createGasTestRuntime();
  const ui = await createUiSession(rt);
  ui.findButton('Settings & Health').click();
  await flushMicrotasks();

  // 1. Atomic write failure -> shows error toast, backend unchanged
  rt.state.failNextPropertiesWrite = new Error('PropertiesService atomic write error');
  ui.byId('cfg-recipient').setInput('fail.atomic@gmail.com');
  ui.byId('cfg-timezone').setChange('Europe/London');
  ui.byId('btn-save-settings').click();
  await flushMicrotasks();
  assert.equal(rt.sandbox.apiGetSettings().settings.recipientEmail, 'owner@gmail.com');
  assert.equal(rt.sandbox.apiGetSettings().settings.timezone, 'Asia/Ho_Chi_Minh');
  assert.equal(ui.getToasts().slice(-1)[0].isError, true);

  // 2. Lost response after backend committed save -> UI queries apiGetSettings and reconciles cleanly!
  const origUpdateSettings = rt.sandbox.apiUpdateSettings;
  let loseSettingsResp = true;
  rt.sandbox.apiUpdateSettings = function (patch) {
    const res = origUpdateSettings(patch);
    if (loseSettingsResp) {
      loseSettingsResp = false;
      throw new Error('Lost response after settings save');
    }
    return res;
  };
  ui.byId('cfg-recipient').setInput('recovered.settings@gmail.com');
  ui.byId('btn-save-settings').click();
  await flushMicrotasks();
  rt.sandbox.apiUpdateSettings = origUpdateSettings;

  assert.equal(rt.sandbox.apiGetSettings().settings.recipientEmail, 'recovered.settings@gmail.com');
  const recInput = ui.byId('cfg-recipient');
  assert.equal(recInput.value || recInput.attributes.get('value'), 'recovered.settings@gmail.com');
  assert.equal(ui.getToasts().slice(-1)[0].isError, false);
});

test('UI Round 3 Bug 1a, 1b & 2: Vault conflict UI resolves CANCELLED/SENT Part 1/2 confirmations safely, resumes verified 1/2 -> 2/2 once, and rejects stale tabs', async () => {
  const dueUtc = '2026-12-09T12:05:00.000Z';
  const twoPartText = 'Nội dung hai phần kiểm tra giao diện giải quyết xung đột.\n'.repeat(85);

  // Build source project with 3 letters (lCan, lFull, lHalf)
  const rtSrc = createGasTestRuntime();
  rtSrc.sandbox.apiGetBootstrap();
  rtSrc.sandbox.Config_.UNTIL_DUE_EMAIL_LIMIT_BYTES = 5000;
  const sCan = await (await createUiSession(rtSrc)).sandbox.AfterwordCrypto.encryptUntilDue({ title: 'UI1a Cancel', content: twoPartText, createdAtUtc: '2026-12-09T12:00:00.000Z', scheduledAtUtc: dueUtc, recipientEmail: 'owner@gmail.com' });
  const sFull = await (await createUiSession(rtSrc)).sandbox.AfterwordCrypto.encryptUntilDue({ title: 'UI1b Full', content: twoPartText, createdAtUtc: '2026-12-09T12:00:00.000Z', scheduledAtUtc: dueUtc, recipientEmail: 'owner@gmail.com' });
  const sHalf = await (await createUiSession(rtSrc)).sandbox.AfterwordCrypto.encryptUntilDue({ title: 'UI2 Half', content: twoPartText, createdAtUtc: '2026-12-09T12:00:00.000Z', scheduledAtUtc: dueUtc, recipientEmail: 'owner@gmail.com' });

  const lCan = rtSrc.sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: dueUtc, confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: sCan.envelope, seal_key_b64: sCan.sealKeyB64 }).letter;
  const lFull = rtSrc.sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: dueUtc, confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: sFull.envelope, seal_key_b64: sFull.sealKeyB64 }).letter;
  const lHalf = rtSrc.sandbox.apiSealLetter({ seal_mode: 'UNTIL_DUE', scheduled_at_utc: dueUtc, confirmed_recipient_email: 'owner@gmail.com', encrypted_payload: sHalf.envelope, seal_key_b64: sHalf.sealKeyB64 }).letter;
  const initialBackup = rtSrc.sandbox.apiExportBackup().backup;
  const keys = rtSrc.sandbox.apiExportSealKeys().keys;

  // Create old backup where lCan & lFull are waiting to confirm Part 1/2 (timeout) and lHalf is SEALED 0/2
  const rtOld = createGasTestRuntime({ effectiveEmail: 'old@gmail.com', activeEmail: 'old@gmail.com', nowMs: Date.parse(dueUtc) + 1000 });
  rtOld.sandbox.apiGetBootstrap();
  rtOld.sandbox.Config_.UNTIL_DUE_EMAIL_LIMIT_BYTES = 5000;
  rtOld.sandbox.apiImportBackup(initialBackup, { holdAllPendingForReview: false });
  rtOld.sandbox.apiImportSealKeys(keys, {});
  const oldPlan = JSON.stringify({ v: 1, format: 'MULTIPART_TEXT', ranges: [[0, twoPartText.length - 10], [twoPartText.length - 10, twoPartText.length]] });
  rtOld.sandbox.Database_.updateLetter_(lCan.id, { status: 'DELIVERY_UNCERTAIN', sent_parts_count: 0, total_parts_count: 2, in_flight_part: 1, part_delivery_state: 'UNCERTAIN', in_flight_attempt_id: 'att_old_can', delivery_plan_json: oldPlan });
  rtOld.sandbox.Database_.updateLetter_(lFull.id, { status: 'DELIVERY_UNCERTAIN', sent_parts_count: 0, total_parts_count: 2, in_flight_part: 1, part_delivery_state: 'UNCERTAIN', in_flight_attempt_id: 'att_old_full', delivery_plan_json: oldPlan });
  const oldBackup = rtOld.sandbox.apiExportBackup().backup;

  // On rtSrc: cancel lCan, finish lFull 2/2, send 1/2 of lHalf -> export newerBackup
  rtSrc.sandbox.apiCancelLetter(lCan.id, { expected_state_token: lCan.state_token });
  rtSrc.state.nowMs = Date.parse(dueUtc) + 1000;
  rtSrc.state.remainingQuota = 3;
  rtSrc.sandbox.runScheduledDelivery();
  assert.equal(rtSrc.sandbox.Database_.getLetterById_(lHalf.id).sent_parts_count, 1);
  const newerBackup = rtSrc.sandbox.apiExportBackup().backup;

  // Target imports oldBackup, opens staleTab BEFORE importing newerBackup, then imports newerBackup
  const rtDest = createGasTestRuntime({ effectiveEmail: 'dest@gmail.com', activeEmail: 'dest@gmail.com', nowMs: rtSrc.state.nowMs });
  rtDest.sandbox.apiGetBootstrap();
  rtDest.sandbox.Config_.UNTIL_DUE_EMAIL_LIMIT_BYTES = 5000;
  rtDest.sandbox.apiImportBackup(oldBackup, { holdAllPendingForReview: false });
  rtDest.sandbox.apiImportSealKeys(keys, {});

  const staleTab = await createUiSession(rtDest);
  staleTab.findButton('Open Time Capsule Vault').click();
  await flushMicrotasks();

  // Import newerBackup (creates persistent conflicts for all 3)
  rtDest.sandbox.apiImportBackup(newerBackup, { holdAllPendingForReview: false });

  // Stale tab (opened before newerBackup import) clicks "Approve & Queue Send" on lHalf -> REJECTED (STALE_LETTER_STATE)!
  staleTab.findButton('Approve & Queue Send').click();
  await flushMicrotasks();
  assert.equal(rtDest.sandbox.Database_.getLetterById_(lHalf.id).status, 'DELIVERY_UNCERTAIN');

  // Reload fresh Vault session -> persistent conflict actions render properly!
  const ui = await createUiSession(rtDest);
  ui.findButton('Open Time Capsule Vault').click();
  await flushMicrotasks();
  const vaultText = ui.getAllText();
  assert.ok(vaultText.includes('Conflict: Vault has'));
  assert.equal(ui.findButtons('Resend Part 1/2').length, 0); // Hidden for CANCELLED/SENT conflicts!
  assert.equal(ui.findButtons('Approve & Queue Send').length, 0); // Never shown for RESTORE_STATUS_CONFLICT!

  // (a) Click "I Received Part 1/2" for lCan -> becomes CANCELLED, 0 emails sent!
  // (b) Click "I Received Part 1/2" for lFull -> becomes SENT 2/2, Read Again works!
  const confirmBtns = ui.findButtons('I Received Part 1/2');
  assert.equal(confirmBtns.length, 2);
  confirmBtns[0].click();
  await flushMicrotasks();
  ui.findButtons('I Received Part 1/2')[0].click();
  await flushMicrotasks();

  assert.equal(rtDest.sandbox.Database_.getLetterById_(lCan.id).status, 'CANCELLED');
  assert.equal(rtDest.sandbox.Database_.getLetterById_(lFull.id).status, 'SENT');
  assert.equal(rtDest.sandbox.apiReadSentLetter(lFull.id).letter.content, twoPartText);

  // (2) Click "Resume Sending from Part 2/2" for lHalf -> sends ONLY Part 2/2 once!
  ui.findButton('Resume Sending from Part 2/2').click();
  await flushMicrotasks();
  assert.equal(rtDest.sandbox.runScheduledDelivery().sent, 1);
  const sentDest = rtDest.state.sentEmails.filter((m) => m.subject.startsWith('A letter from your past'));
  assert.equal(sentDest.length, 1);
  assert.ok(sentDest[0].subject.includes('Part 2/2'));
  const sentAcrossBoth = rtSrc.state.sentEmails.concat(sentDest).filter(m => m.subject.startsWith('A letter from your past'));
  assert.equal(sentAcrossBoth.filter(m => m.subject.includes('Part 1/2')).length, 2);
  assert.equal(sentAcrossBoth.filter(m => m.subject.includes('Part 2/2')).length, 2);
});

test('UI Round 3 Bug 5: Settings Backup Restore UI reports ambiguous Drive permission/not-found error without repairing or duplicating', async () => {
  const rtSrc = createGasTestRuntime();
  rtSrc.sandbox.apiGetBootstrap();
  const l = await uiCryptoHelperSeal(await createUiSession(rtSrc), rtSrc, '2028-05-01T00:00:00.000Z', 'UI R3B5 Ambiguous');
  const backup = rtSrc.sandbox.apiExportBackup().backup;

  const rtDest = createGasTestRuntime({ effectiveEmail: 'dest@gmail.com', activeEmail: 'dest@gmail.com' });
  rtDest.sandbox.apiGetBootstrap();
  rtDest.sandbox.apiImportBackup(backup, {});

  const origRead = rtDest.sandbox.Storage_.readEncryptedPayload_;
  const origFind = rtDest.sandbox.Storage_.findFilesByLetterId_;
  rtDest.sandbox.Storage_.readEncryptedPayload_ = function () {
    throw new Error('No item with the given ID could be found, or you do not have permission to access it.');
  };
  rtDest.sandbox.Storage_.findFilesByLetterId_ = function () { return []; };

  const ui = await createUiSession(rtDest);
  ui.findButton('Settings & Health').click();
  await flushMicrotasks();
  ui.byId('backup-import-file').setFiles([{ name: 'backup.json', content: JSON.stringify(backup) }]);
  await flushMicrotasks();
  ui.findButton('Validate & Restore Backup').click();
  await flushMicrotasks();

  rtDest.sandbox.Storage_.readEncryptedPayload_ = origRead;
  rtDest.sandbox.Storage_.findFilesByLetterId_ = origFind;

  const summary = ui.byId('backup-restore-summary').textContent;
  assert.ok(summary.includes('0 repaired'));
  assert.ok(summary.includes(`1 retryable read/permission error(s) (${l.id} [STORAGE_PRIVACY_ERROR])`));
  assert.ok(summary.includes('0 duplicates skipped'));
});

test('UI Round 3 Bug 6: Vault UI hides Read Again and shows RECIPIENT_MISMATCH when Sheets recipient diverges from envelope', async () => {
  const rt = createGasTestRuntime();
  rt.sandbox.apiGetBootstrap();
  const realDue = '2026-12-09T12:05:00.000Z';
  const l = await uiCryptoHelperSeal(await createUiSession(rt), rt, realDue, 'UI R3B6 Recipient');

  rt.state.nowMs = Date.parse(realDue) + 1000;
  assert.equal(rt.sandbox.runScheduledDelivery().sent, 1);

  rt.sandbox.Database_.updateLetter_(l.id, { recipient_email: 'other@gmail.com' });
  const ui = await createUiSession(rt);
  ui.findButton('Open Time Capsule Vault').click();
  await flushMicrotasks();
  assert.equal(ui.findButtons('Read Again').length, 0);
  assert.ok(ui.getAllText().includes('pinned recipient in Sheets does not match the encrypted envelope'));
});

test('UI Round 3 Bug 7: Entering uppercase ALICE@EXAMPLE.ORG when backend normalizes to alice@example.org reconciles lost response as saved', async () => {
  const rt = createGasTestRuntime();
  const ui = await createUiSession(rt);
  ui.findButton('Settings & Health').click();
  await flushMicrotasks();

  const origUpdateSettings = rt.sandbox.apiUpdateSettings;
  let loseOnce = true;
  rt.sandbox.apiUpdateSettings = function (patch) {
    const res = origUpdateSettings(patch);
    if (loseOnce) {
      loseOnce = false;
      throw new Error('Lost response after uppercase email save');
    }
    return res;
  };

  ui.byId('cfg-recipient').setInput('ALICE@EXAMPLE.ORG');
  ui.byId('btn-save-settings').click();
  await flushMicrotasks();
  rt.sandbox.apiUpdateSettings = origUpdateSettings;

  assert.equal(rt.sandbox.apiGetSettings().settings.recipientEmail, 'alice@example.org');
  assert.equal(ui.getToasts().slice(-1)[0].isError, false);
});

test('Vault drops a stale resume button after the terminal snapshot and opens only confirmed complete mail', async () => {
  const due = '2026-12-09T12:05:00.000Z';
  const content = 'Từng phần của lá thư 🌻\n'.repeat(200);
  for (const finalStatus of ['SENT', 'CANCELLED']) {
    const source = createGasTestRuntime();
    const s = source.sandbox;
    s.apiGetBootstrap();
    s.Config_.UNTIL_DUE_EMAIL_LIMIT_BYTES = 5000;
    const crypto = (await createUiSession(source)).sandbox.AfterwordCrypto;
    const encrypted = await crypto.encryptUntilDue({
      title: 'Lá thư', content, createdAtUtc: new Date(source.state.nowMs).toISOString(),
      scheduledAtUtc: due, recipientEmail: 'owner@gmail.com'
    });
    const { id } = s.apiSealLetter({
      seal_mode: 'UNTIL_DUE', scheduled_at_utc: due, confirmed_recipient_email: 'owner@gmail.com',
      encrypted_payload: encrypted.envelope, seal_key_b64: encrypted.sealKeyB64
    }).letter;
    const initial = s.apiExportBackup().backup, keys = s.apiExportSealKeys().keys;
    source.state.nowMs = Date.parse(due);
    source.state.remainingQuota = 1;
    s.runScheduledDelivery();
    const partial = s.apiExportBackup().backup;
    source.state.nowMs += 65 * 60000;
    source.state.remainingQuota = 10;
    if (finalStatus === 'SENT') s.runScheduledDelivery();
    else s.apiCancelLetter(id, { expected_state_token: s.apiListLetters().letters[0].state_token });

    const dst = createGasTestRuntime({ nowMs: source.state.nowMs });
    const d = dst.sandbox;
    d.apiGetBootstrap();
    d.Config_.UNTIL_DUE_EMAIL_LIMIT_BYTES = 5000;
    d.apiImportBackup(initial, {});
    d.apiImportBackup(partial, {});
    d.apiImportSealKeys(keys, {});
    const stale = await createUiSession(dst);
    stale.findButton('Vault', true).click();
    await flushMicrotasks();
    const resume = stale.findButton('Resume Sending from Part 2/2');
    d.apiImportBackup(s.apiExportBackup().backup, {});
    resume.click();
    await flushMicrotasks();
    const fresh = await createUiSession(dst);
    fresh.findButton('Vault', true).click();
    await flushMicrotasks();
    assert.equal(fresh.findButtons('Resume Sending from Part').length, 0);
    assert.equal(fresh.findButtons('Read Again', true).length, 0);
    if (finalStatus === 'SENT') {
      fresh.findButton('Confirm Already Sent', true).click();
      await flushMicrotasks();
      fresh.findButton('Read Again', true).click();
      await flushMicrotasks();
      assert.ok(fresh.getAllText().includes('Từng phần của lá thư'));
    } else {
      assert.equal(fresh.findButtons('Confirm Already Sent', true).length, 0);
      assert.throws(() => d.apiReadSentLetter(id));
    }
    d.runScheduledDelivery();
    assert.equal(dst.state.sentEmails.filter(m => m.subject.startsWith('A letter')).length, 0);
    const subjects = source.state.sentEmails.filter(m => m.subject.startsWith('A letter')).map(m => m.subject);
    assert.equal(subjects.filter(x => x.includes('Part 1/2')).length, 1);
    assert.equal(subjects.filter(x => x.includes('Part 2/2')).length, finalStatus === 'SENT' ? 1 : 0);
  }
});

test('Bug 1 regression: Empty-Vault restore preserves CANCELLED & 2/2 SENT history across Drive find/write errors and blocks old SEALED resurrection', async () => {
  for (const driveFailureMode of ['FIND_ERROR', 'WRITE_ERROR']) {
    for (const holdPending of [true, false]) {
      const srcRt = createGasTestRuntime();
      const s = srcRt.sandbox;
      s.apiGetBootstrap();
      s.Config_.UNTIL_DUE_EMAIL_LIMIT_BYTES = 5000;
      const srcUi = await createUiSession(srcRt);
      const srcCrypto = srcUi.sandbox.AfterwordCrypto;
      const dueUtc = new Date(srcRt.state.nowMs + 600000).toISOString();
      const createdUtc = new Date(srcRt.state.nowMs).toISOString();

      const encCancel = await srcCrypto.encryptUntilDue({
        title: 'Bug 1 Cancelled',
        content: 'Thư đã hủy trước khi backup.',
        createdAtUtc: createdUtc,
        scheduledAtUtc: dueUtc,
        recipientEmail: 'owner@gmail.com'
      });
      const cRow = s.apiSealLetter({
        seal_mode: 'UNTIL_DUE',
        scheduled_at_utc: dueUtc,
        confirmed_recipient_email: 'owner@gmail.com',
        encrypted_payload: encCancel.envelope,
        seal_key_b64: encCancel.sealKeyB64
      }).letter;

      const longBody = 'Nội dung hai phần giữ lịch sử khi Drive lỗi.\n'.repeat(110);
      const encSent = await srcCrypto.encryptUntilDue({
        title: 'Bug 1 Sent 2/2',
        content: longBody,
        createdAtUtc: createdUtc,
        scheduledAtUtc: dueUtc,
        recipientEmail: 'owner@gmail.com'
      });
      const sRow = s.apiSealLetter({
        seal_mode: 'UNTIL_DUE',
        scheduled_at_utc: dueUtc,
        confirmed_recipient_email: 'owner@gmail.com',
        encrypted_payload: encSent.envelope,
        seal_key_b64: encSent.sealKeyB64
      }).letter;

      // Export old SEALED backup before cancelling/sending
      const oldBackup = s.apiExportBackup().backup;
      const keyBundle = s.apiExportSealKeys([cRow.id, sRow.id]).keys;

      // Cancel cRow and deliver sRow (2/2)
      s.apiCancelLetter(cRow.id, { expected_state_token: cRow.state_token });
      srcRt.state.nowMs = Date.parse(dueUtc) + 1000;
      srcRt.state.remainingQuota = 10;
      assert.equal(s.runScheduledDelivery().sent, 1);
      const finalBackup = s.apiExportBackup().backup;

      // Verify source email counts: 0 for cancelled, 1+1 for sent
      const srcSubjects = srcRt.state.sentEmails.filter((m) => m.subject.startsWith('A letter')).map((m) => m.subject);
      assert.equal(srcSubjects.filter((x) => x.includes('Part 1/2')).length, 1);
      assert.equal(srcSubjects.filter((x) => x.includes('Part 2/2')).length, 1);

      // Empty destination Vault with Drive failure on finalBackup import via real UI
      const dstRt = createGasTestRuntime({ nowMs: srcRt.state.nowMs });
      const d = dstRt.sandbox;
      d.apiGetBootstrap();
      d.Config_.UNTIL_DUE_EMAIL_LIMIT_BYTES = 5000;

      const origSave = d.Storage_.saveEncryptedPayload_;
      const origFind = d.Storage_.findFilesByLetterId_;
      if (driveFailureMode === 'FIND_ERROR') {
        d.Storage_.findFilesByLetterId_ = function () {
          throw new Error('Drive find transient failure');
        };
      } else {
        d.Storage_.saveEncryptedPayload_ = function () {
          throw new Error('Drive write transient failure');
        };
      }

      const ui = await createUiSession(dstRt);
      ui.findButton('Settings & Health', true).click();
      await flushMicrotasks();
      ui.byId('backup-import-file').setFiles([{ name: 'final.json', content: JSON.stringify(finalBackup) }]);
      await flushMicrotasks();
      ui.findButton('Validate & Restore Backup').click();
      await flushMicrotasks();

      const summaryText = ui.byId('backup-restore-summary').textContent;
      assert.ok(summaryText.includes('history preserved'));
      assert.ok(summaryText.includes(cRow.id));
      assert.ok(summaryText.includes(sRow.id));

      // Missing Drive payload -> Read Again locked for both
      assert.throws(() => d.apiReadSentLetter(cRow.id));
      assert.throws(() => d.apiReadSentLetter(sRow.id));

      // Recover Drive, import old SEALED backup & keys, run scheduler
      d.Storage_.findFilesByLetterId_ = origFind;
      d.Storage_.saveEncryptedPayload_ = origSave;

      // Capture stale Vault tab before importing old backup
      const staleVault = await createUiSession(dstRt);
      staleVault.findButton('Vault', true).click();
      await flushMicrotasks();

      const oldRes = d.apiImportBackup(oldBackup, { holdAllPendingForReview: holdPending });
      assert.ok(oldRes.ok);
      d.apiImportSealKeys(keyBundle, { holdAllPendingForReview: holdPending });
      d.runScheduledDelivery();

      // Stale tab actions on preserved SENT/CANCELLED must be rejected
      const staleRow = d.apiListLetters().letters.find((x) => x.id === cRow.id);
      assert.throws(() => d.apiResolveUncertainLetter(cRow.id, 'RETRY_SEND', { expected_state_token: staleRow.state_token }));

      // Zero extra emails at destination!
      assert.equal(dstRt.state.sentEmails.filter((m) => m.subject.startsWith('A letter')).length, 0);
      assert.equal(d.apiListLetters().letters.find((x) => x.id === cRow.id).status, 'CANCELLED');
      assert.equal(d.apiListLetters().letters.find((x) => x.id === sRow.id).status, 'SENT');

      // Re-import final backup via UI -> SENT letter readable in Vault, CANCELLED still locked
      ui.findButton('Settings & Health', true).click();
      await flushMicrotasks();
      ui.byId('backup-import-file').setFiles([{ name: 'final-retry.json', content: JSON.stringify(finalBackup) }]);
      await flushMicrotasks();
      ui.findButton('Validate & Restore Backup').click();
      await flushMicrotasks();

      ui.findButton('Vault', true).click();
      await flushMicrotasks();
      assert.equal(ui.findButtons('Read Again', true).length, 1);
      ui.findButton('Read Again', true).click();
      await flushMicrotasks();
      assert.ok(ui.getAllText().includes(longBody));
      assert.throws(() => d.apiReadSentLetter(cRow.id));
    }
  }
});

test('Bug 2 regression: MailApp Part 2/2 received + Sheets SENT & fallback fail + 1/2 backup import before scheduler allows Confirm & Resend Part 2/2 while rejecting stale tabs', async () => {
  for (const scenario of ['GMAIL_RECEIVED', 'GMAIL_NOT_RECEIVED']) {
    const rt = createGasTestRuntime();
    const s = rt.sandbox;
    s.apiGetBootstrap();
    s.Config_.UNTIL_DUE_EMAIL_LIMIT_BYTES = 5000;
    const initUi = await createUiSession(rt);
    const dueUtc = new Date(rt.state.nowMs + 600000).toISOString();
    const createdUtc = new Date(rt.state.nowMs).toISOString();
    const bodyText = 'Phần một và phần hai tiếng Việt đầy đủ.\n'.repeat(110);

    const enc = await initUi.sandbox.AfterwordCrypto.encryptUntilDue({
      title: 'Bug 2 Part 2/2',
      content: bodyText,
      createdAtUtc: createdUtc,
      scheduledAtUtc: dueUtc,
      recipientEmail: 'owner@gmail.com'
    });
    const letter = s.apiSealLetter({
      seal_mode: 'UNTIL_DUE',
      scheduled_at_utc: dueUtc,
      confirmed_recipient_email: 'owner@gmail.com',
      encrypted_payload: enc.envelope,
      seal_key_b64: enc.sealKeyB64
    }).letter;

    // 1. Send Part 1/2 only (quota = 1), then export 1/2 backup
    rt.state.nowMs = Date.parse(dueUtc) + 1000;
    rt.state.remainingQuota = 1;
    s.runScheduledDelivery();
    assert.equal(rt.state.sentEmails.filter((m) => m.subject.includes('Part 1/2')).length, 1);
    const backupHalf = s.apiExportBackup().backup;

    // 2. Part 2/2: MailApp sends (or fails before delivery), then Sheets SENT write AND fallback write both fail
    rt.state.nowMs += 65 * 60000;
    rt.state.remainingQuota = 10;
    const origUpdate = s.Database_.updateLetter_;
    const origSend = s.MailAppProvider_.send_;
    let failWrites = false;
    s.Database_.updateLetter_ = function (id, patch) {
      if (failWrites) {
        throw new Error('Sheets write failed');
      }
      return origUpdate(id, patch);
    };
    s.MailAppProvider_.send_ = function (msg) {
      if (scenario === 'GMAIL_RECEIVED') {
        origSend(msg);
        failWrites = true;
      } else {
        failWrites = true;
        throw new Error('Request timed out before delivery');
      }
    };
    s.runScheduledDelivery();
    s.MailAppProvider_.send_ = origSend;
    s.Database_.updateLetter_ = origUpdate;

    // 3. Before next scheduler run, user imports the 1/2 backup
    s.apiImportBackup(backupHalf, {});
    // Capture stale tab with old attempt id before scheduler runs
    const staleUi = await createUiSession(rt);
    staleUi.findButton('Vault', true).click();
    await flushMicrotasks();
    const staleConfirm = staleUi.findButton('I Received Part 2/2', true);
    const staleResend = staleUi.findButton('Resend Part 2/2', true);

    // 4. Next scheduler run reconciles marker; letter must stay held & Read Again locked
    s.runScheduledDelivery();
    const curRow = s.apiListLetters().letters[0];
    assert.equal(curRow.status, 'DELIVERY_UNCERTAIN');
    assert.equal(curRow.part_delivery_state, 'UNCERTAIN');
    assert.equal(curRow.in_flight_part, 2);
    assert.throws(() => s.apiReadSentLetter(letter.id));

    // Mutate attempt_id to simulate an older attempt snapshot and verify stale rejection
    const oldAttempt = 'att_stale_old_attempt';
    assert.throws(() => s.apiResolveUncertainLetter(letter.id, 'CONFIRM_PART_RECEIVED', {
      expected_part: 2,
      expected_attempt_id: oldAttempt
    }), /STALE_PART_STATE/);
    assert.throws(() => s.apiResolveUncertainLetter(letter.id, 'RESEND_UNCERTAIN_PART', {
      expected_part: 2,
      expected_attempt_id: oldAttempt
    }), /STALE_PART_STATE/);

    const ui = await createUiSession(rt);
    ui.findButton('Vault', true).click();
    await flushMicrotasks();
    assert.equal(ui.findButtons('Read Again', true).length, 0);

    if (scenario === 'GMAIL_RECEIVED') {
      ui.findButton('I Received Part 2/2', true).click();
      await flushMicrotasks();
      assert.equal(ui.findButtons('Read Again', true).length, 1);
      assert.equal(s.apiReadSentLetter(letter.id).letter.content, bodyText);
    } else {
      ui.findButton('Resend Part 2/2', true).click();
      await flushMicrotasks();
      assert.equal(s.runScheduledDelivery().sent, 1);
      ui.findButton('Vault', true).click();
      await flushMicrotasks();
      assert.equal(ui.findButtons('Read Again', true).length, 1);
      assert.equal(s.apiReadSentLetter(letter.id).letter.content, bodyText);
    }

    // Stale UI buttons clicked now must be rejected without mutating SENT state
    staleConfirm.click();
    staleResend.click();
    await flushMicrotasks();
    assert.equal(s.apiListLetters().letters[0].status, 'SENT');

    const subjects = rt.state.sentEmails.filter((m) => m.subject.startsWith('A letter')).map((m) => m.subject);
    assert.equal(subjects.filter((x) => x.includes('Part 1/2')).length, 1);
    assert.equal(subjects.filter((x) => x.includes('Part 2/2')).length, 1);
  }
});

test('Bug 3 regression: Key bundle import UI accurately distinguishes missing SENT key, import before backup, and complete import after backup in VI & EN with 0 emails', async () => {
  for (const lang of ['VI', 'EN']) {
    const srcRt = createGasTestRuntime();
    const s = srcRt.sandbox;
    s.apiGetBootstrap();
    const srcUi = await createUiSession(srcRt);
    const srcCrypto = srcUi.sandbox.AfterwordCrypto;
    const dueUtc = new Date(srcRt.state.nowMs + 600000).toISOString();
    const createdUtc = new Date(srcRt.state.nowMs).toISOString();

    const enc1 = await srcCrypto.encryptUntilDue({
      title: 'Sent Letter 1',
      content: 'Nội dung thư 1.',
      createdAtUtc: createdUtc,
      scheduledAtUtc: dueUtc,
      recipientEmail: 'owner@gmail.com'
    });
    const l1 = s.apiSealLetter({
      seal_mode: 'UNTIL_DUE',
      scheduled_at_utc: dueUtc,
      confirmed_recipient_email: 'owner@gmail.com',
      encrypted_payload: enc1.envelope,
      seal_key_b64: enc1.sealKeyB64
    }).letter;

    const enc2 = await srcCrypto.encryptUntilDue({
      title: 'Sent Letter 2',
      content: 'Nội dung thư 2.',
      createdAtUtc: createdUtc,
      scheduledAtUtc: dueUtc,
      recipientEmail: 'owner@gmail.com'
    });
    const l2 = s.apiSealLetter({
      seal_mode: 'UNTIL_DUE',
      scheduled_at_utc: dueUtc,
      confirmed_recipient_email: 'owner@gmail.com',
      encrypted_payload: enc2.envelope,
      seal_key_b64: enc2.sealKeyB64
    }).letter;

    srcRt.state.nowMs = Date.parse(dueUtc) + 1000;
    s.runScheduledDelivery();
    const fullBackup = s.apiExportBackup().backup;
    const partialBundle = await srcCrypto.encryptKeyBundle({ [l1.id]: enc1.sealKeyB64 }, 'BundlePass123!');
    const fullBundle = await srcCrypto.encryptKeyBundle({ [l1.id]: enc1.sealKeyB64, [l2.id]: enc2.sealKeyB64 }, 'BundlePass123!');

    // Destination empty Vault
    const dstRt = createGasTestRuntime({ nowMs: srcRt.state.nowMs });
    const d = dstRt.sandbox;
    d.apiGetBootstrap();
    const ui = await createUiSession(dstRt);
    ui.findButton(lang, true).click();
    await flushMicrotasks();

    // Case 1: Import key bundle BEFORE backup -> instructs to import backup first, 0 emails
    ui.findButton(lang === 'VI' ? 'Cài đặt & Hệ thống' : 'Settings & Health', true).click();
    await flushMicrotasks();
    ui.byId('key-bundle-file').setFiles([{ name: 'full-keys.json', content: JSON.stringify(fullBundle) }]);
    await flushMicrotasks();
    ui.byId('key-bundle-import-pass').setInput('BundlePass123!');
    ui.findButton(lang === 'VI' ? 'Giải mã & Nhập khóa' : 'Decrypt & Import Keys').click();
    await flushMicrotasks();
    await waitForCondition(() => Boolean(ui.byId('key-bundle-import-summary')));
    const beforeBackupText = ui.byId('key-bundle-import-summary').textContent;
    if (lang === 'VI') {
      assert.ok(beforeBackupText.includes('nhập tệp sao lưu (.json) trước'));
    } else {
      assert.ok(beforeBackupText.includes('Import your backup (.json) first'));
    }
    assert.equal(dstRt.state.mailSendCount, 0);

    // Import backup now
    d.apiImportBackup(fullBackup, {});

    // Case 2: Import partial bundle missing l2 (SENT) -> warns about missing SENT key + Read Again locked for l2
    ui.byId('key-bundle-file').setFiles([{ name: 'partial-keys.json', content: JSON.stringify(partialBundle) }]);
    await flushMicrotasks();
    ui.byId('key-bundle-import-pass').setInput('BundlePass123!');
    ui.findButton(lang === 'VI' ? 'Giải mã & Nhập khóa' : 'Decrypt & Import Keys').click();
    await flushMicrotasks();
    await waitForCondition(() => ui.byId('key-bundle-import-summary') && ui.byId('key-bundle-import-summary').textContent.includes(l2.id));
    const partialText = ui.byId('key-bundle-import-summary').textContent;
    if (lang === 'VI') {
      assert.ok(partialText.includes('thư Đã gửi còn thiếu khóa để Đọc lại'));
    } else {
      assert.ok(partialText.includes('SENT letters still missing keys for Vault Read Again'));
    }
    assert.ok(partialText.includes(l2.id));
    assert.equal(d.apiReadSentLetter(l1.id).letter.content, 'Nội dung thư 1.');
    assert.throws(() => d.apiReadSentLetter(l2.id));
    assert.equal(dstRt.state.mailSendCount, 0);

    // Case 3: Re-import full bundle after backup -> confirms all keys restored + Read Again unlocked for both, 0 emails
    ui.byId('key-bundle-file').setFiles([{ name: 'full-keys.json', content: JSON.stringify(fullBundle) }]);
    await flushMicrotasks();
    ui.byId('key-bundle-import-pass').setInput('BundlePass123!');
    ui.findButton(lang === 'VI' ? 'Giải mã & Nhập khóa' : 'Decrypt & Import Keys').click();
    await flushMicrotasks();
    await waitForCondition(() => ui.byId('key-bundle-import-summary') && !ui.byId('key-bundle-import-summary').textContent.includes(l2.id));
    const completeText = ui.byId('key-bundle-import-summary').textContent;
    if (lang === 'VI') {
      assert.ok(completeText.includes('Đã khôi phục đầy đủ khóa'));
    } else {
      assert.ok(completeText.includes('All seal keys restored'));
    }
    assert.equal(d.apiReadSentLetter(l2.id).letter.content, 'Nội dung thư 2.');
    assert.equal(dstRt.state.mailSendCount, 0);
  }
});

