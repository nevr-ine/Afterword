/**
 * Afterword — Pure V8 Server-Side AES-256-GCM Decryptor (NIST FIPS-197 & SP 800-38D)
 *
 * Used exclusively for "Niêm phong đến ngày hẹn" (UNTIL_DUE) letters once their
 * scheduled UTC delivery timestamp has arrived. Trailing underscore prevents client exposure.
 */
var ServerCrypto_ = (function () {
  'use strict';

  var UNTIL_DUE_AAD = 'afterword-sealed-until-due:v1';

  var SBOX = [
    0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
    0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
    0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
    0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
    0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
    0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
    0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
    0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
    0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
    0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
    0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
    0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
    0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
    0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
    0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
    0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16
  ];

  var RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40];

  function toUnsignedBytes_(signedArr) {
    var out = new Uint8Array(signedArr.length);
    for (var i = 0; i < signedArr.length; i++) {
      out[i] = signedArr[i] & 0xff;
    }
    return out;
  }

  function toSignedByteArray_(u8) {
    var out = new Array(u8.length);
    for (var i = 0; i < u8.length; i++) {
      var b = u8[i] & 0xff;
      out[i] = b > 127 ? b - 256 : b;
    }
    return out;
  }

  function stringToUtf8Bytes_(str) {
    return toUnsignedBytes_(Utilities.newBlob(String(str || ''), 'text/plain; charset=utf-8').getBytes());
  }

  function utf8BytesToString_(u8) {
    return Utilities.newBlob(toSignedByteArray_(u8), 'text/plain; charset=utf-8').getDataAsString('UTF-8');
  }

  function xtime_(a) {
    return ((a << 1) ^ ((a & 0x80) ? 0x1b : 0)) & 0xff;
  }

  function expandKey256_(keyBytes) {
    if (!keyBytes || keyBytes.length !== 32) {
      throw new Error('INVALID_SEAL_KEY');
    }
    var w = new Uint32Array(60); // 4 * (14 + 1)
    for (var i = 0; i < 8; i++) {
      w[i] = (
        ((keyBytes[4 * i] & 0xff) << 24) |
        ((keyBytes[4 * i + 1] & 0xff) << 16) |
        ((keyBytes[4 * i + 2] & 0xff) << 8) |
        (keyBytes[4 * i + 3] & 0xff)
      ) >>> 0;
    }
    for (i = 8; i < 60; i++) {
      var temp = w[i - 1];
      if (i % 8 === 0) {
        temp = ((temp << 8) | (temp >>> 24)) >>> 0; // RotWord
        temp = (
          (SBOX[(temp >>> 24) & 0xff] << 24) |
          (SBOX[(temp >>> 16) & 0xff] << 16) |
          (SBOX[(temp >>> 8) & 0xff] << 8) |
          SBOX[temp & 0xff]
        ) >>> 0;
        temp = (temp ^ ((RCON[(i / 8) - 1] << 24) >>> 0)) >>> 0;
      } else if (i % 8 === 4) {
        temp = (
          (SBOX[(temp >>> 24) & 0xff] << 24) |
          (SBOX[(temp >>> 16) & 0xff] << 16) |
          (SBOX[(temp >>> 8) & 0xff] << 8) |
          SBOX[temp & 0xff]
        ) >>> 0;
      }
      w[i] = (w[i - 8] ^ temp) >>> 0;
    }
    return w;
  }

  function addRoundKey_(state, w, round) {
    var base = round * 4;
    for (var c = 0; c < 4; c++) {
      var word = w[base + c];
      var col = c * 4;
      state[col] ^= (word >>> 24) & 0xff;
      state[col + 1] ^= (word >>> 16) & 0xff;
      state[col + 2] ^= (word >>> 8) & 0xff;
      state[col + 3] ^= word & 0xff;
    }
  }

  function subBytes_(state) {
    for (var i = 0; i < 16; i++) {
      state[i] = SBOX[state[i]];
    }
  }

  function shiftRows_(s) {
    var t = s[1]; s[1] = s[5]; s[5] = s[9]; s[9] = s[13]; s[13] = t;
    t = s[2]; s[2] = s[10]; s[10] = t;
    t = s[6]; s[6] = s[14]; s[14] = t;
    t = s[15]; s[15] = s[11]; s[11] = s[7]; s[7] = s[3]; s[3] = t;
  }

  function mixColumns_(s) {
    for (var c = 0; c < 4; c++) {
      var i = c * 4;
      var a0 = s[i], a1 = s[i + 1], a2 = s[i + 2], a3 = s[i + 3];
      var xorAll = a0 ^ a1 ^ a2 ^ a3;
      s[i] = a0 ^ xorAll ^ xtime_(a0 ^ a1);
      s[i + 1] = a1 ^ xorAll ^ xtime_(a1 ^ a2);
      s[i + 2] = a2 ^ xorAll ^ xtime_(a2 ^ a3);
      s[i + 3] = a3 ^ xorAll ^ xtime_(a3 ^ a0);
    }
  }

  function aes256EncryptBlockWithSchedule_(w, input16) {
    var state = new Uint8Array(16);
    for (var i = 0; i < 16; i++) {
      state[i] = input16[i] & 0xff;
    }
    addRoundKey_(state, w, 0);
    for (var r = 1; r <= 13; r++) {
      subBytes_(state);
      shiftRows_(state);
      mixColumns_(state);
      addRoundKey_(state, w, r);
    }
    subBytes_(state);
    shiftRows_(state);
    addRoundKey_(state, w, 14);
    return state;
  }

  function aes256EncryptBlock_(keyBytes, input16) {
    var w = expandKey256_(toUnsignedBytes_(keyBytes));
    return aes256EncryptBlockWithSchedule_(w, toUnsignedBytes_(input16));
  }

  function ghashMul_(x, y) {
    var z = new Uint8Array(16);
    var v = new Uint8Array(16);
    for (var k = 0; k < 16; k++) {
      v[k] = y[k];
    }
    for (var i = 0; i < 128; i++) {
      if ((x[i >>> 3] >>> (7 - (i & 7))) & 1) {
        for (var j = 0; j < 16; j++) {
          z[j] ^= v[j];
        }
      }
      var lsb = v[15] & 1;
      for (var b = 15; b > 0; b--) {
        v[b] = ((v[b] >>> 1) | ((v[b - 1] & 1) << 7)) & 0xff;
      }
      v[0] = (v[0] >>> 1) & 0xff;
      if (lsb) {
        v[0] ^= 0xe1;
      }
    }
    return z;
  }

  function ghashUpdateBlocks_(state, h, data) {
    var len = data ? data.length : 0;
    for (var offset = 0; offset < len; offset += 16) {
      var end = Math.min(offset + 16, len);
      for (var i = 0; i < (end - offset); i++) {
        state[i] ^= data[offset + i];
      }
      state = ghashMul_(state, h);
    }
    return state;
  }

  function writeUint64BitLen_(buf, byteOffset, byteLen) {
    // JS safe integers up to 2^53-1 easily hold bit lengths up to 2^50 bytes
    var bitLen = byteLen * 8;
    var hi = Math.floor(bitLen / 4294967296);
    var lo = bitLen >>> 0;
    buf[byteOffset] = (hi >>> 24) & 0xff;
    buf[byteOffset + 1] = (hi >>> 16) & 0xff;
    buf[byteOffset + 2] = (hi >>> 8) & 0xff;
    buf[byteOffset + 3] = hi & 0xff;
    buf[byteOffset + 4] = (lo >>> 24) & 0xff;
    buf[byteOffset + 5] = (lo >>> 16) & 0xff;
    buf[byteOffset + 6] = (lo >>> 8) & 0xff;
    buf[byteOffset + 7] = lo & 0xff;
  }

  function ghash_(h, aad, ciphertext) {
    var state = new Uint8Array(16);
    state = ghashUpdateBlocks_(state, h, aad);
    state = ghashUpdateBlocks_(state, h, ciphertext);
    var lenBlock = new Uint8Array(16);
    writeUint64BitLen_(lenBlock, 0, aad ? aad.length : 0);
    writeUint64BitLen_(lenBlock, 8, ciphertext ? ciphertext.length : 0);
    for (var i = 0; i < 16; i++) {
      state[i] ^= lenBlock[i];
    }
    return ghashMul_(state, h);
  }

  function inc32_(block) {
    var out = new Uint8Array(16);
    for (var i = 0; i < 16; i++) out[i] = block[i];
    var carry = 1;
    for (var j = 15; j >= 12 && carry; j--) {
      var sum = out[j] + carry;
      out[j] = sum & 0xff;
      carry = sum >>> 8;
    }
    return out;
  }

  function gctr_(w, icb, input) {
    var out = new Uint8Array(input.length);
    var cb = new Uint8Array(16);
    for (var k = 0; k < 16; k++) cb[k] = icb[k];

    for (var offset = 0; offset < input.length; offset += 16) {
      var keystream = aes256EncryptBlockWithSchedule_(w, cb);
      var blockLen = Math.min(16, input.length - offset);
      for (var i = 0; i < blockLen; i++) {
        out[offset + i] = input[offset + i] ^ keystream[i];
      }
      cb = inc32_(cb);
    }
    return out;
  }

  function computeGcmAuthTag_(w, iv, ciphertext, aad) {
    var h = aes256EncryptBlockWithSchedule_(w, new Uint8Array(16));
    var j0 = new Uint8Array(16);
    for (var i = 0; i < 12; i++) j0[i] = iv[i];
    j0[15] = 0x01;
    var s = ghash_(h, aad, ciphertext);
    var expectedTag = gctr_(w, j0, s);
    return { j0: j0, expectedTag: expectedTag };
  }

  /**
   * Verifies the 16-byte AES-256-GCM authentication tag WITHOUT decrypting any ciphertext.
   */
  function verifyAes256GcmTag_(keyBytesInput, ivBytesInput, ctWithTagInput, aadBytesInput) {
    var key = toUnsignedBytes_(keyBytesInput);
    var iv = toUnsignedBytes_(ivBytesInput);
    var ctWithTag = toUnsignedBytes_(ctWithTagInput);
    var aad = aadBytesInput ? toUnsignedBytes_(aadBytesInput) : new Uint8Array(0);

    if (key.length !== 32) throw new Error('INVALID_SEAL_KEY');
    if (iv.length !== 12) throw new Error('INVALID_PAYLOAD');
    if (ctWithTag.length < 16) throw new Error('INVALID_PAYLOAD');

    var ctLen = ctWithTag.length - 16;
    var ciphertext = ctWithTag.subarray(0, ctLen);
    var tag = ctWithTag.subarray(ctLen);

    var w = expandKey256_(key);
    var auth = computeGcmAuthTag_(w, iv, ciphertext, aad);

    var diff = 0;
    for (var t = 0; t < 16; t++) {
      diff |= (auth.expectedTag[t] ^ tag[t]);
    }
    return diff === 0;
  }

  function decryptAes256Gcm_(keyBytesInput, ivBytesInput, ctWithTagInput, aadBytesInput) {
    var key = toUnsignedBytes_(keyBytesInput);
    var iv = toUnsignedBytes_(ivBytesInput);
    var ctWithTag = toUnsignedBytes_(ctWithTagInput);
    var aad = aadBytesInput ? toUnsignedBytes_(aadBytesInput) : new Uint8Array(0);

    if (key.length !== 32) throw new Error('INVALID_SEAL_KEY');
    if (iv.length !== 12) throw new Error('INVALID_PAYLOAD');
    if (ctWithTag.length < 16) throw new Error('INVALID_PAYLOAD');

    var ctLen = ctWithTag.length - 16;
    var ciphertext = ctWithTag.subarray(0, ctLen);
    var tag = ctWithTag.subarray(ctLen);

    var w = expandKey256_(key);
    var auth = computeGcmAuthTag_(w, iv, ciphertext, aad);

    var diff = 0;
    for (var t = 0; t < 16; t++) {
      diff |= (auth.expectedTag[t] ^ tag[t]);
    }
    if (diff !== 0) {
      throw new Error('DECRYPTION_FAILED');
    }

    return gctr_(w, inc32_(auth.j0), ciphertext);
  }

  function resolveUntilDueAad_(env, expectedMeta) {
    var c = env && env.crypto ? env.crypto : {};
    var meta = expectedMeta || null;

    if (env.format_version === Config_.ENVELOPE_FORMAT_VERSION_V2) {
      if (c.aad_version !== 2) {
        throw new Error('INVALID_PAYLOAD');
      }
      var canonicalAad = Validation_.buildUntilDueV2Aad_(
        env.letter_id,
        env.scheduled_at_utc,
        Config_.SEAL_MODES.UNTIL_DUE,
        env.recipient_email
      );
      if (c.aad !== canonicalAad) {
        throw new Error('INVALID_PAYLOAD');
      }
      if (meta) {
        if (meta.id && env.letter_id !== meta.id) {
          throw new Error('ENVELOPE_MISMATCH');
        }
        if (meta.scheduled_at_utc) {
          var metaSched = Validation_.validateIsoUtc_(String(meta.scheduled_at_utc));
          var envSched = Validation_.validateIsoUtc_(String(env.scheduled_at_utc));
          if (metaSched !== envSched) {
            throw new Error('SCHEDULE_MISMATCH');
          }
        }
        if (meta.recipient_email) {
          var metaRec = Auth_.normalizeEmail_(meta.recipient_email);
          var envRec = Auth_.normalizeEmail_(env.recipient_email);
          if (!metaRec || !envRec || metaRec !== envRec) {
            throw new Error('RECIPIENT_MISMATCH');
          }
        }
      }
      return canonicalAad;
    }

    if (env.format_version === Config_.ENVELOPE_FORMAT_VERSION) {
      if (c.aad !== UNTIL_DUE_AAD) {
        throw new Error('INVALID_PAYLOAD');
      }
      if (meta) {
        if (meta.id && env.letter_id && env.letter_id !== meta.id) {
          throw new Error('ENVELOPE_MISMATCH');
        }
        if (meta.scheduled_at_utc && env.scheduled_at_utc) {
          var mSched = Validation_.validateIsoUtc_(String(meta.scheduled_at_utc));
          var eSched = Validation_.validateIsoUtc_(String(env.scheduled_at_utc));
          if (mSched !== eSched) {
            throw new Error('SCHEDULE_MISMATCH');
          }
        }
      }
      return UNTIL_DUE_AAD;
    }

    throw new Error('INVALID_PAYLOAD');
  }

  /**
   * Verifies a 32-byte UNTIL_DUE seal key against an encrypted envelope WITHOUT checking
   * the delivery timestamp and WITHOUT decrypting plaintext.
   */
  function verifyUntilDueKey_(envelopeInput, keyB64, expectedMeta) {
    var env = typeof envelopeInput === 'string' ? JSON.parse(envelopeInput) : envelopeInput;
    if (!env || typeof env !== 'object' || env.mode !== Config_.SEAL_MODES.UNTIL_DUE) {
      throw new Error('INVALID_PAYLOAD');
    }
    var c = env.crypto || {};
    if (c.cipher !== 'AES-256-GCM' || c.kdf !== 'NONE' || c.tag_length_bits !== 128) {
      throw new Error('INVALID_PAYLOAD');
    }

    var aad = resolveUntilDueAad_(env, expectedMeta || null);
    var keyBytes = Utilities.base64Decode(String(keyB64 || ''));
    if (keyBytes.length !== 32) {
      throw new Error('INVALID_SEAL_KEY');
    }
    var ivBytes = Utilities.base64Decode(String(c.iv_b64 || ''));
    var ctBytes = Utilities.base64Decode(String(env.ciphertext_b64 || ''));
    if (ivBytes.length !== 12 || ctBytes.length < 17) {
      throw new Error('INVALID_PAYLOAD');
    }

    return verifyAes256GcmTag_(keyBytes, ivBytes, ctBytes, stringToUtf8Bytes_(aad));
  }

  function decryptUntilDue_(envelopeInput, keyB64, scheduledAtOrMeta, nowMsOverride) {
    var nowMs = typeof nowMsOverride === 'number' ? nowMsOverride : Date.now();
    var metaObj = (scheduledAtOrMeta && typeof scheduledAtOrMeta === 'object')
      ? scheduledAtOrMeta
      : { scheduled_at_utc: String(scheduledAtOrMeta || '') };

    var schedMs = Date.parse(String(metaObj.scheduled_at_utc || ''));
    if (isNaN(schedMs) || schedMs > nowMs) {
      throw new Error('NOT_DUE_YET');
    }

    var env = typeof envelopeInput === 'string' ? JSON.parse(envelopeInput) : envelopeInput;
    if (!env || typeof env !== 'object' || env.mode !== Config_.SEAL_MODES.UNTIL_DUE) {
      throw new Error('INVALID_PAYLOAD');
    }
    if (env.scheduled_at_utc) {
      var envSchedMs = Date.parse(String(env.scheduled_at_utc));
      if (isNaN(envSchedMs) || envSchedMs > nowMs) {
        throw new Error('NOT_DUE_YET');
      }
    }

    var c = env.crypto || {};
    if (c.cipher !== 'AES-256-GCM' || c.kdf !== 'NONE' || c.tag_length_bits !== 128) {
      throw new Error('INVALID_PAYLOAD');
    }

    var aad = resolveUntilDueAad_(env, metaObj);
    var keyBytes = Utilities.base64Decode(String(keyB64 || ''));
    var ivBytes = Utilities.base64Decode(String(c.iv_b64 || ''));
    var ctBytes = Utilities.base64Decode(String(env.ciphertext_b64 || ''));
    var aadBytes = stringToUtf8Bytes_(aad);

    var plainBytes = decryptAes256Gcm_(keyBytes, ivBytes, ctBytes, aadBytes);
    var jsonStr = utf8BytesToString_(plainBytes);
    var parsed = JSON.parse(jsonStr);
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('INVALID_PAYLOAD');
    }
    return parsed;
  }

  return {
    UNTIL_DUE_AAD: UNTIL_DUE_AAD,
    aes256EncryptBlock_: aes256EncryptBlock_,
    verifyAes256GcmTag_: verifyAes256GcmTag_,
    decryptAes256Gcm_: decryptAes256Gcm_,
    resolveUntilDueAad_: resolveUntilDueAad_,
    verifyUntilDueKey_: verifyUntilDueKey_,
    decryptUntilDue_: decryptUntilDue_
  };
})();
