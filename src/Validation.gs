/**
 * Afterword — Input Validation, Sanitization & Envelope Verification
 */
var Validation_ = (function () {
  'use strict';

  var FORBIDDEN_PLAINTEXT_KEYS = [
    'title',
    'content',
    'body',
    'message',
    'text',
    'passphrase',
    'password',
    'secret',
    'mood',
    'tags',
    'notes',
    'plaintext',
    'seal_key',
    'key_b64'
  ];

  var SAFE_ERROR_CODES = [
    'UNAUTHORIZED',
    'NOT_INITIALIZED',
    'INVALID_EMAIL',
    'INVALID_TIMEZONE',
    'INVALID_LANGUAGE',
    'INVALID_DATE',
    'DATE_NOT_IN_FUTURE',
    'INVALID_PAYLOAD',
    'PAYLOAD_TOO_LARGE',
    'PLAINTEXT_FORBIDDEN',
    'INVALID_LETTER_ID',
    'LETTER_NOT_FOUND',
    'INVALID_STATUS_TRANSITION',
    'LOCK_BUSY',
    'QUOTA_EXHAUSTED',
    'MAIL_SEND_FAILED',
    'INVALID_RECIPIENT',
    'FORBIDDEN_RECIPIENT',
    'PAYLOAD_READ_ERROR',
    'DB_UPDATE_FAILED',
    'POST_SEND_DB_UPDATE_FAILED',
    'STALE_SENDING_LEASE',
    'INVALID_BACKUP',
    'BACKUP_TOO_LARGE',
    'STORAGE_ERROR',
    'DATABASE_ERROR',
    'MISSING_SEAL_KEY',
    'NOT_DUE_YET',
    'EXPORT_FORBIDDEN_FOR_SEALED_MODE',
    'INVALID_SEAL_KEY',
    'INVALID_KEY_BUNDLE',
    'DECRYPTION_FAILED',
    'RECIPIENT_CHANGED',
    'RECIPIENT_MISMATCH',
    'SCHEDULE_MISMATCH',
    'ENVELOPE_MISMATCH',
    'LEGACY_RECIPIENT_CONFIRM_REQUIRED',
    'KEY_MISMATCH',
    'EMAIL_BODY_TOO_LARGE',
    'UNTIL_DUE_BODY_TOO_LARGE',
    'SEAL_CONFLICT',
    'SEAL_VERIFY_RETRYABLE',
    'STALE_PART_STATE',
    'PART_SEND_TIMEOUT',
    'READ_ONLY_FOR_UNTIL_DUE',
    'LETTER_NOT_SENT',
    'INCOMPLETE_DELIVERY_EVIDENCE',
    'INVALID_METADATA',
    'DATABASE_RETRYABLE',
    'STORAGE_RETRYABLE',
    'STORAGE_PRIVACY_ERROR',
    'TRIGGER_INSTALL_FAILED',
    'STALE_LETTER_STATE',
    'MAIL_SEND_UNCERTAIN',
    'LEGACY_MULTIPART_PLAN_MISSING',
    'CIPHERTEXT_AUTH_FAILED',
    'RESTORE_STATUS_CONFLICT',
    'DST_NONEXISTENT_TIME',
    'DST_AMBIGUOUS_TIME',
    'INTERNAL_ERROR'
  ];

  function utf8ByteLength_(str) {
    if (typeof str !== 'string') return 0;
    try {
      return Utilities.newBlob(str, 'text/plain; charset=utf-8').getBytes().length;
    } catch (e) {
      return str.length * 3;
    }
  }

  function decodeBase64Length_(b64) {
    if (typeof b64 !== 'string' || b64.length === 0 || b64.length % 4 !== 0) {
      return -1;
    }
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
      return -1;
    }
    try {
      var bytes = Utilities.base64Decode(b64);
      return bytes.length;
    } catch (e) {
      return -1;
    }
  }

  function validateEmail_(email) {
    if (typeof email !== 'string') {
      throw new Error('INVALID_EMAIL');
    }
    var trimmed = email.trim();
    if (trimmed.length < 5 || trimmed.length > 254) {
      throw new Error('INVALID_EMAIL');
    }
    if (/[\s,;<>()\[\]\\\/"'\r\n]/.test(trimmed)) {
      throw new Error('INVALID_EMAIL');
    }
    var re = /^[A-Za-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
    if (!re.test(trimmed)) {
      throw new Error('INVALID_EMAIL');
    }
    return trimmed.toLowerCase();
  }

  function validateTimezone_(tz) {
    if (typeof tz !== 'string') {
      throw new Error('INVALID_TIMEZONE');
    }
    var trimmed = tz.trim();
    if (!trimmed || trimmed.length > 64 || !/^[A-Za-z0-9_+\-\/]+$/.test(trimmed)) {
      throw new Error('INVALID_TIMEZONE');
    }
    try {
      if (typeof Intl !== 'undefined' && Intl.DateTimeFormat) {
        new Intl.DateTimeFormat('en-US', { timeZone: trimmed }).format(new Date());
      } else {
        Utilities.formatDate(new Date(), trimmed, 'yyyy-MM-dd');
      }
    } catch (e) {
      throw new Error('INVALID_TIMEZONE');
    }
    return trimmed;
  }

  function validateLanguage_(lang) {
    if (lang !== 'en' && lang !== 'vi') {
      throw new Error('INVALID_LANGUAGE');
    }
    return lang;
  }

  function parseIsoUtcMs_(isoStr) {
    if (typeof isoStr !== 'string') return NaN;
    var trimmed = isoStr.trim();
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(trimmed)) {
      return NaN;
    }
    var ms = Date.parse(trimmed);
    return isNaN(ms) ? NaN : ms;
  }

  function validateIsoUtc_(isoStr) {
    var ms = parseIsoUtcMs_(isoStr);
    if (isNaN(ms)) {
      throw new Error('INVALID_DATE');
    }
    return new Date(ms).toISOString();
  }

  function validateFutureDeliveryUtc_(isoStr, nowMs) {
    var normalized = validateIsoUtc_(isoStr);
    var scheduledMs = Date.parse(normalized);
    var refMs = typeof nowMs === 'number' ? nowMs : Date.now();
    if (scheduledMs <= refMs + Config_.MIN_FUTURE_LEAD_MS) {
      throw new Error('DATE_NOT_IN_FUTURE');
    }
    return normalized;
  }

  function validateLetterId_(letterId) {
    if (typeof letterId !== 'string' || !/^ltr_[a-f0-9]{12,32}$/.test(letterId.trim())) {
      throw new Error('INVALID_LETTER_ID');
    }
    return letterId.trim();
  }

  function generateId_(prefix) {
    var hex = Utilities.getUuid().replace(/-/g, '').toLowerCase().slice(0, 16);
    return (prefix || 'id_') + hex;
  }

  function validateSealMode_(mode) {
    if (!mode || mode === Config_.SEAL_MODES.PASSPHRASE) {
      return Config_.SEAL_MODES.PASSPHRASE;
    }
    if (mode === Config_.SEAL_MODES.UNTIL_DUE) {
      return Config_.SEAL_MODES.UNTIL_DUE;
    }
    throw new Error('INVALID_PAYLOAD');
  }

  function validateSealKeyB64_(keyB64) {
    if (decodeBase64Length_(keyB64) !== 32) {
      throw new Error('INVALID_SEAL_KEY');
    }
    return String(keyB64);
  }

  function buildUntilDueV2Aad_(letterId, scheduledAtUtc, mode, recipientEmail) {
    var lid = validateLetterId_(String(letterId || ''));
    var normSched = validateIsoUtc_(String(scheduledAtUtc || ''));
    var normMode = validateSealMode_(mode);
    var normRecipient = validateEmail_(String(recipientEmail || ''));
    return JSON.stringify(['afterword-sealed-until-due:v2', lid, normSched, normMode, normRecipient]);
  }

  /**
   * Validates that an encrypted envelope conforms to afterword-encrypted-letter
   * (v1 PASSPHRASE / legacy UNTIL_DUE, or v2 UNTIL_DUE with bound AAD) and contains zero plaintext.
   */
  function validateEncryptedEnvelope_(envelopeInput, rawJsonOptional) {
    var obj = envelopeInput;
    var rawJson = rawJsonOptional;

    if (typeof envelopeInput === 'string') {
      rawJson = envelopeInput;
      if (utf8ByteLength_(rawJson) > Config_.MAX_PAYLOAD_BYTES) {
        throw new Error('PAYLOAD_TOO_LARGE');
      }
      try {
        obj = JSON.parse(rawJson);
      } catch (e) {
        throw new Error('INVALID_PAYLOAD');
      }
    }

    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error('INVALID_PAYLOAD');
    }

    for (var i = 0; i < FORBIDDEN_PLAINTEXT_KEYS.length; i++) {
      if (Object.prototype.hasOwnProperty.call(obj, FORBIDDEN_PLAINTEXT_KEYS[i])) {
        throw new Error('PLAINTEXT_FORBIDDEN');
      }
    }

    if (obj.format !== Config_.ENVELOPE_FORMAT) {
      throw new Error('INVALID_PAYLOAD');
    }
    var envMode = validateSealMode_(obj.mode);
    var v2Allowed = envMode === Config_.SEAL_MODES.UNTIL_DUE && obj.format_version === Config_.ENVELOPE_FORMAT_VERSION_V2;
    var v1Allowed = obj.format_version === Config_.ENVELOPE_FORMAT_VERSION;
    if (!v1Allowed && !v2Allowed) {
      throw new Error('INVALID_PAYLOAD');
    }

    if (obj.letter_id !== undefined && obj.letter_id !== null && obj.letter_id !== '') {
      validateLetterId_(String(obj.letter_id));
    }

    if (obj.created_at_utc !== undefined && obj.created_at_utc !== null && obj.created_at_utc !== '') {
      validateIsoUtc_(String(obj.created_at_utc));
    }

    if (obj.scheduled_at_utc !== undefined && obj.scheduled_at_utc !== null && obj.scheduled_at_utc !== '') {
      validateIsoUtc_(String(obj.scheduled_at_utc));
    }

    var c = obj.crypto;
    if (!c || typeof c !== 'object' || Array.isArray(c)) {
      throw new Error('INVALID_PAYLOAD');
    }
    if (c.cipher !== 'AES-256-GCM' || c.tag_length_bits !== 128) {
      throw new Error('INVALID_PAYLOAD');
    }

    if (envMode === Config_.SEAL_MODES.UNTIL_DUE) {
      if (c.kdf !== 'NONE') {
        throw new Error('INVALID_PAYLOAD');
      }
      if (obj.format_version === Config_.ENVELOPE_FORMAT_VERSION_V2) {
        if (c.aad_version !== 2) {
          throw new Error('INVALID_PAYLOAD');
        }
        var canonicalAad;
        try {
          canonicalAad = buildUntilDueV2Aad_(
            obj.letter_id,
            obj.scheduled_at_utc,
            Config_.SEAL_MODES.UNTIL_DUE,
            obj.recipient_email
          );
        } catch (aadErr) {
          throw new Error('INVALID_PAYLOAD');
        }
        if (c.aad !== canonicalAad) {
          throw new Error('INVALID_PAYLOAD');
        }
      } else if (c.aad !== 'afterword-sealed-until-due:v1') {
        throw new Error('INVALID_PAYLOAD');
      }
    } else {
      if (c.kdf !== 'PBKDF2-HMAC-SHA256') {
        throw new Error('INVALID_PAYLOAD');
      }
      if (typeof c.iterations !== 'number' || Math.floor(c.iterations) !== c.iterations) {
        throw new Error('INVALID_PAYLOAD');
      }
      if (c.iterations < 100000 || c.iterations > 5000000) {
        throw new Error('INVALID_PAYLOAD');
      }
      if (c.aad !== 'afterword-encrypted-letter:v1') {
        throw new Error('INVALID_PAYLOAD');
      }
      var saltLen = decodeBase64Length_(c.salt_b64);
      if (saltLen < 16 || saltLen > 64) {
        throw new Error('INVALID_PAYLOAD');
      }
    }

    var ivLen = decodeBase64Length_(c.iv_b64);
    var ctLen = decodeBase64Length_(obj.ciphertext_b64);
    if (ivLen !== 12 || ctLen < 17) {
      throw new Error('INVALID_PAYLOAD');
    }

    var serialized = typeof rawJson === 'string' ? rawJson : JSON.stringify(obj);
    if (utf8ByteLength_(serialized) > Config_.MAX_PAYLOAD_BYTES) {
      throw new Error('PAYLOAD_TOO_LARGE');
    }

    return {
      envelope: obj,
      serialized: serialized
    };
  }

  /**
   * Prevents spreadsheet formula injection and strips ASCII control characters.
   */
  function sanitizeCellValue_(val) {
    if (val === null || val === undefined) {
      return '';
    }
    if (typeof val === 'number') {
      return isFinite(val) ? val : '';
    }
    var str = String(val).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
    if (/^[=+\-@\t\r]/.test(str)) {
      return "'" + str;
    }
    return str;
  }

  function unsanitizeCellString_(val) {
    if (val === null || val === undefined) return '';
    var str = String(val);
    if (str.length > 1 && str.charAt(0) === "'" && /^[=+\-@\t\r]/.test(str.charAt(1))) {
      return str.slice(1);
    }
    return str;
  }

  function sanitizeErrorCode_(err) {
    var msg = '';
    if (err && typeof err === 'object' && err.message) {
      msg = String(err.message);
    } else if (typeof err === 'string') {
      msg = err;
    }
    var head = msg.split(':')[0].trim().toUpperCase().replace(/[^A-Z0-9_]/g, '');
    if (SAFE_ERROR_CODES.indexOf(head) !== -1) {
      return head;
    }
    var upper = msg.toUpperCase();
    if (
      upper.indexOf('EMAIL BODY SIZE') !== -1 ||
      upper.indexOf('BODY SIZE') !== -1 ||
      upper.indexOf('MESSAGE SIZE') !== -1 ||
      upper.indexOf('ATTACHMENT SIZE') !== -1 ||
      upper.indexOf('TOO LARGE') !== -1 ||
      upper.indexOf('EMAIL_BODY_TOO_LARGE') !== -1
    ) {
      return 'EMAIL_BODY_TOO_LARGE';
    }
    if (
      upper.indexOf('PART_SEND_TIMEOUT') !== -1 ||
      upper.indexOf('TIMEOUT') !== -1 ||
      upper.indexOf('TIMED OUT') !== -1 ||
      upper.indexOf('DEADLINE') !== -1 ||
      upper.indexOf('MAXIMUM EXECUTION TIME') !== -1 ||
      upper.indexOf('ECONNRESET') !== -1 ||
      upper.indexOf('ETIMEDOUT') !== -1 ||
      upper.indexOf('SOCKET') !== -1 ||
      upper.indexOf('CONNECTION RESET') !== -1
    ) {
      return 'PART_SEND_TIMEOUT';
    }
    if (upper.indexOf('QUOTA') !== -1 || upper.indexOf('LIMIT EXCEEDED') !== -1 || upper.indexOf('SERVICE INVOKED TOO MANY TIMES') !== -1) {
      return 'QUOTA_EXHAUSTED';
    }
    if (upper.indexOf('UNAUTHORIZED') !== -1 || upper.indexOf('PERMISSION') !== -1) {
      return 'UNAUTHORIZED';
    }
    if (upper.indexOf('MAIL') !== -1 || upper.indexOf('EMAIL') !== -1) {
      return 'MAIL_SEND_FAILED';
    }
    return 'INTERNAL_ERROR';
  }

  function escapeHtml_(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function areEnvelopesEquivalent_(envA, envB) {
    if (!envA || !envB || typeof envA !== 'object' || typeof envB !== 'object') {
      return false;
    }
    var modeA = validateSealMode_(envA.mode);
    var modeB = validateSealMode_(envB.mode);
    if (
      String(envA.format || '') !== String(envB.format || '') ||
      Number(envA.format_version) !== Number(envB.format_version) ||
      modeA !== modeB ||
      String(envA.letter_id || '') !== String(envB.letter_id || '') ||
      String(envA.ciphertext_b64 || '') !== String(envB.ciphertext_b64 || '')
    ) {
      return false;
    }
    var crA = envA.created_at_utc ? validateIsoUtc_(String(envA.created_at_utc)) : '';
    var crB = envB.created_at_utc ? validateIsoUtc_(String(envB.created_at_utc)) : '';
    if (crA !== crB) return false;

    var scA = envA.scheduled_at_utc ? validateIsoUtc_(String(envA.scheduled_at_utc)) : '';
    var scB = envB.scheduled_at_utc ? validateIsoUtc_(String(envB.scheduled_at_utc)) : '';
    if (scA !== scB) return false;

    if (modeA === Config_.SEAL_MODES.UNTIL_DUE && Number(envA.format_version) === Config_.ENVELOPE_FORMAT_VERSION_V2) {
      var rA = String(envA.recipient_email || '').trim().toLowerCase();
      var rB = String(envB.recipient_email || '').trim().toLowerCase();
      if (rA !== rB) return false;
    }

    var cA = envA.crypto || {};
    var cB = envB.crypto || {};
    var cryptoFields = ['cipher', 'kdf', 'iterations', 'salt_b64', 'iv_b64', 'tag_length_bits', 'aad', 'aad_version'];
    for (var i = 0; i < cryptoFields.length; i++) {
      var f = cryptoFields[i];
      var vA = cA[f] === undefined ? '' : cA[f];
      var vB = cB[f] === undefined ? '' : cB[f];
      if (vA !== vB) return false;
    }
    return true;
  }

  function validateDeliveryPlanJson_(raw) {
    if (raw === null || raw === undefined || raw === '') {
      return null;
    }
    var obj = raw;
    if (typeof raw === 'string') {
      try {
        obj = JSON.parse(raw);
      } catch (e) {
        throw new Error('INVALID_METADATA');
      }
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error('INVALID_METADATA');
    }
    for (var i = 0; i < FORBIDDEN_PLAINTEXT_KEYS.length; i++) {
      if (Object.prototype.hasOwnProperty.call(obj, FORBIDDEN_PLAINTEXT_KEYS[i])) {
        throw new Error('PLAINTEXT_FORBIDDEN');
      }
    }
    if (obj.v !== 1) {
      throw new Error('INVALID_METADATA');
    }
    if (
      obj.format !== 'HTML_AND_TEXT' &&
      obj.format !== 'PLAIN_TEXT_ONLY' &&
      obj.format !== 'MULTIPART_TEXT'
    ) {
      throw new Error('INVALID_METADATA');
    }
    if (!Array.isArray(obj.ranges) || obj.ranges.length === 0) {
      throw new Error('INVALID_METADATA');
    }
    for (var r = 0; r < obj.ranges.length; r++) {
      var pair = obj.ranges[r];
      if (!Array.isArray(pair) || pair.length !== 2) {
        throw new Error('INVALID_METADATA');
      }
      var s = pair[0];
      var e = pair[1];
      if (
        typeof s !== 'number' || typeof e !== 'number' ||
        Math.floor(s) !== s || Math.floor(e) !== e ||
        s < 0 || e < s
      ) {
        throw new Error('INVALID_METADATA');
      }
      if (r === 0 && s !== 0) {
        throw new Error('INVALID_METADATA');
      }
      if (r > 0 && s !== obj.ranges[r - 1][1]) {
        throw new Error('INVALID_METADATA');
      }
    }
    return obj;
  }

  return {
    FORBIDDEN_PLAINTEXT_KEYS: FORBIDDEN_PLAINTEXT_KEYS,
    utf8ByteLength_: utf8ByteLength_,
    validateEmail_: validateEmail_,
    validateTimezone_: validateTimezone_,
    validateLanguage_: validateLanguage_,
    parseIsoUtcMs_: parseIsoUtcMs_,
    validateIsoUtc_: validateIsoUtc_,
    validateFutureDeliveryUtc_: validateFutureDeliveryUtc_,
    validateLetterId_: validateLetterId_,
    validateSealMode_: validateSealMode_,
    validateSealKeyB64_: validateSealKeyB64_,
    buildUntilDueV2Aad_: buildUntilDueV2Aad_,
    decodeBase64Length_: decodeBase64Length_,
    generateId_: generateId_,
    validateEncryptedEnvelope_: validateEncryptedEnvelope_,
    areEnvelopesEquivalent_: areEnvelopesEquivalent_,
    validateDeliveryPlanJson_: validateDeliveryPlanJson_,
    sanitizeCellValue_: sanitizeCellValue_,
    unsanitizeCellString_: unsanitizeCellString_,
    sanitizeErrorCode_: sanitizeErrorCode_,
    escapeHtml_: escapeHtml_
  };
})();
