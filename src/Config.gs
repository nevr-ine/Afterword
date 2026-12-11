/**
 * Afterword — Application Configuration & Script Properties
 *
 * Internal namespace (trailing underscore prevents client exposure via google.script.run).
 */
var Config_ = (function () {
  'use strict';

  var APP_NAME = 'Afterword';
  var SCHEMA_VERSION = 2;
  var BACKUP_VERSION = 1;
  var ENVELOPE_FORMAT = 'afterword-encrypted-letter';
  var ENVELOPE_FORMAT_VERSION = 1;
  var ENVELOPE_FORMAT_VERSION_V2 = 2;

  var DEFAULT_TIMEZONE = 'Asia/Ho_Chi_Minh';
  var DEFAULT_LANGUAGE = 'en';
  var DEFAULT_SCHEDULER_INTERVAL_MINUTES = 15;

  var MAX_PAYLOAD_BYTES = 2 * 1024 * 1024; // 2 MB
  var MAX_BACKUP_BYTES = 15 * 1024 * 1024; // 15 MB
  var MIN_FUTURE_LEAD_MS = 60 * 1000; // 1 minute minimum lead time
  var UNTIL_DUE_EMAIL_LIMIT_BYTES = 180000; // Safe margin below personal Gmail MailApp 200 KB body limit
  var UNTIL_DUE_EMAIL_WARN_BYTES = 140000;
  var UNTIL_DUE_MAX_CIPHERTEXT_BYTES = 400000;

  var MAX_DELIVERY_ATTEMPTS = 5;
  var BACKOFF_MINUTES = [15, 30, 60, 180];
  var QUOTA_RETRY_MINUTES = 60;
  var SENDING_STALE_MINUTES = 10; // Exceeds GAS 6-minute execution limit
  var SCHEDULER_TIME_BUDGET_MS = 240000; // 4 minutes safe margin under 6-min limit

  var DRIVE_FOLDER_NAME = 'Afterword Private Vault';
  var SPREADSHEET_NAME = 'Afterword Metadata DB';
  var SHEET_LETTERS = 'Letters';
  var SHEET_LOGS = 'DeliveryLogs';

  var STATUSES = {
    SEALED: 'SEALED',
    SENDING: 'SENDING',
    SENT: 'SENT',
    RETRY_PENDING: 'RETRY_PENDING',
    DELIVERY_UNCERTAIN: 'DELIVERY_UNCERTAIN',
    FAILED: 'FAILED',
    CANCELLED: 'CANCELLED'
  };

  var SEAL_MODES = {
    PASSPHRASE: 'PASSPHRASE',
    UNTIL_DUE: 'UNTIL_DUE'
  };

  var SEAL_KEY_PREFIX = 'AFTERWORD_SEAL_KEY_';
  var RESTORE_CONFLICT_PREFIX = 'AFTERWORD_CONFLICT_';

  var LETTERS_COLUMNS = [
    'id',
    'schema_version',
    'created_at_utc',
    'scheduled_at_utc',
    'encrypted_file_id',
    'status',
    'attempt_count',
    'next_retry_at_utc',
    'last_attempt_at_utc',
    'sent_at_utc',
    'last_error_code',
    'cancelled_at_utc',
    'updated_at_utc',
    'seal_mode',
    'recipient_email',
    'review_required',
    'review_reason',
    'sent_parts_count',
    'total_parts_count',
    'in_flight_part',
    'part_delivery_state',
    'in_flight_attempt_id',
    'delivery_plan_json',
    'restore_conflict_json',
    'last_alerted_incident'
  ];

  var DELIVERY_LOGS_COLUMNS = [
    'event_id',
    'letter_id',
    'event_type',
    'timestamp_utc',
    'attempt_number',
    'sanitized_error_code'
  ];

  var PROP_KEYS = {
    OWNER_EMAIL: 'AFTERWORD_OWNER_EMAIL',
    RECIPIENT_EMAIL: 'AFTERWORD_RECIPIENT_EMAIL',
    TIMEZONE: 'AFTERWORD_TIMEZONE',
    LANGUAGE: 'AFTERWORD_LANGUAGE',
    SCHEDULER_INTERVAL: 'AFTERWORD_SCHEDULER_INTERVAL_MINUTES',
    SCHEDULER_INSTALLED_AT_UTC: 'AFTERWORD_SCHEDULER_INSTALLED_AT_UTC',
    SPREADSHEET_ID: 'AFTERWORD_SPREADSHEET_ID',
    DRIVE_FOLDER_ID: 'AFTERWORD_DRIVE_FOLDER_ID',
    DB_SCHEMA_VERSION: 'AFTERWORD_DB_SCHEMA_VERSION',
    SCHEDULER_LAST_RUN_UTC: 'AFTERWORD_SCHEDULER_LAST_RUN_UTC',
    SCHEDULER_LAST_SUCCESS_UTC: 'AFTERWORD_SCHEDULER_LAST_SUCCESS_UTC',
    SCHEDULER_LAST_STATUS: 'AFTERWORD_SCHEDULER_LAST_STATUS',
    SCHEDULER_LAST_ERROR_CODE: 'AFTERWORD_SCHEDULER_LAST_ERROR_CODE',
    SCHEDULER_LAST_TRIGGER_RUN_UTC: 'AFTERWORD_SCHEDULER_LAST_TRIGGER_RUN_UTC',
    SCHEDULER_LAST_TRIGGER_SUCCESS_UTC: 'AFTERWORD_SCHEDULER_LAST_TRIGGER_SUCCESS_UTC',
    SCHEDULER_LAST_TRIGGER_STATUS: 'AFTERWORD_SCHEDULER_LAST_TRIGGER_STATUS',
    SCHEDULER_LAST_TRIGGER_ERROR_CODE: 'AFTERWORD_SCHEDULER_LAST_TRIGGER_ERROR_CODE',
    UNCERTAIN_LETTER_IDS: 'AFTERWORD_UNCERTAIN_LETTER_IDS',
    FAILURE_ALERTED_IDS: 'AFTERWORD_FAILURE_ALERTED_IDS'
  };

  function props_() {
    return PropertiesService.getScriptProperties();
  }

  function getProp_(key, fallback) {
    var val = props_().getProperty(key);
    return (val === null || val === undefined || val === '') ? fallback : val;
  }

  function setProp_(key, value) {
    if (value === null || value === undefined || value === '') {
      props_().deleteProperty(key);
    } else {
      props_().setProperty(key, String(value));
    }
  }

  function setPropsBatch_(propsMap) {
    if (!propsMap || typeof propsMap !== 'object') return;
    var cleanMap = {};
    var keys = Object.keys(propsMap);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      var v = propsMap[k];
      if (v !== null && v !== undefined && v !== '') {
        cleanMap[k] = String(v);
      }
    }
    if (Object.keys(cleanMap).length > 0) {
      props_().setProperties(cleanMap, false);
    }
  }

  function getJsonListProp_(key) {
    var raw = getProp_(key, '');
    if (!raw) return [];
    try {
      var parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      return [];
    }
  }

  function setJsonListProp_(key, arr) {
    var clean = Array.isArray(arr) ? arr.slice(-200) : [];
    setProp_(key, clean.length ? JSON.stringify(clean) : '');
  }

  function addToJsonListProp_(key, id) {
    var list = getJsonListProp_(key);
    if (list.indexOf(id) === -1) {
      list.push(id);
      setJsonListProp_(key, list);
    }
  }

  function removeFromJsonListProp_(key, id) {
    var list = getJsonListProp_(key);
    var next = list.filter(function (item) { return item !== id; });
    setJsonListProp_(key, next);
  }

  function getUncertainMarkers_() {
    return getJsonListProp_(PROP_KEYS.UNCERTAIN_LETTER_IDS);
  }

  function addUncertainMarker_(marker) {
    var isObj = Boolean(marker && typeof marker === 'object' && marker.letter_id);
    var id = isObj ? String(marker.letter_id) : String(marker || '');
    if (!id) return;
    var list = getJsonListProp_(PROP_KEYS.UNCERTAIN_LETTER_IDS);
    var next = list.filter(function (item) {
      if (item === id) return false;
      if (item && typeof item === 'object' && item.letter_id === id) return false;
      return true;
    });
    next.push(isObj ? marker : id);
    setJsonListProp_(PROP_KEYS.UNCERTAIN_LETTER_IDS, next);
  }

  function removeUncertainMarker_(letterId) {
    var id = String(letterId || '');
    if (!id) return;
    var list = getJsonListProp_(PROP_KEYS.UNCERTAIN_LETTER_IDS);
    var next = list.filter(function (item) {
      if (item === id) return false;
      if (item && typeof item === 'object' && item.letter_id === id) return false;
      return true;
    });
    setJsonListProp_(PROP_KEYS.UNCERTAIN_LETTER_IDS, next);
  }

  function getSettings_() {
    var ownerEmail = getProp_(PROP_KEYS.OWNER_EMAIL, '');
    var recipientEmail = getProp_(PROP_KEYS.RECIPIENT_EMAIL, ownerEmail);
    var timezone = getProp_(PROP_KEYS.TIMEZONE, DEFAULT_TIMEZONE);
    var language = getProp_(PROP_KEYS.LANGUAGE, DEFAULT_LANGUAGE);
    var interval = parseInt(getProp_(PROP_KEYS.SCHEDULER_INTERVAL, String(DEFAULT_SCHEDULER_INTERVAL_MINUTES)), 10);
    if (isNaN(interval) || interval <= 0) {
      interval = DEFAULT_SCHEDULER_INTERVAL_MINUTES;
    }
    return {
      ownerEmail: ownerEmail,
      recipientEmail: recipientEmail,
      timezone: timezone,
      language: language,
      schedulerIntervalMinutes: interval,
      spreadsheetId: getProp_(PROP_KEYS.SPREADSHEET_ID, ''),
      driveFolderId: getProp_(PROP_KEYS.DRIVE_FOLDER_ID, ''),
      dbSchemaVersion: parseInt(getProp_(PROP_KEYS.DB_SCHEMA_VERSION, String(SCHEMA_VERSION)), 10) || SCHEMA_VERSION
    };
  }

  function getPublicConfig_() {
    var s = getSettings_();
    return {
      recipient_email: s.recipientEmail,
      timezone: s.timezone,
      language: s.language,
      scheduler_interval_minutes: s.schedulerIntervalMinutes
    };
  }

  function isInitialized_() {
    var s = getSettings_();
    return Boolean(s.spreadsheetId && s.driveFolderId && s.ownerEmail);
  }

  function sealKeyPropName_(letterId) {
    return SEAL_KEY_PREFIX + String(letterId || '');
  }

  function restoreConflictPropName_(letterId) {
    return RESTORE_CONFLICT_PREFIX + String(letterId || '');
  }

  function getLetterRestoreConflict_(letter) {
    if (letter.status !== STATUSES.DELIVERY_UNCERTAIN) return null;
    if (letter.review_reason !== 'RESTORE_STATUS_CONFLICT' && letter.last_error_code !== 'RESTORE_STATUS_CONFLICT') return null;
    // Older installations kept the evidence in Script Properties. New writes commit it with the row.
    var raw = letter.restore_conflict_json || getProp_(restoreConflictPropName_(letter.id), '');
    try {
      var parsed = JSON.parse(raw);
      if (parsed && parsed.letter_id === letter.id) {
        if (!letter.restore_conflict_json && !parsed.observed_cancelled && !parsed.observed_complete_sent) {
          // Those versions could have silently skipped a later terminal or in-flight snapshot.
          parsed.hold_only = true;
          parsed.can_resume_remaining = false;
          parsed.next_part_to_send = 0;
        }
        return parsed;
      }
    } catch (ignored) {
      // Old backups without conflict details must remain on hold.
    }
    return { hold_only: true };
  }

  function deleteRestoreConflict_(letterId) {
    setProp_(restoreConflictPropName_(letterId), '');
  }

  function setSealKey_(letterId, keyB64) {
    setProp_(sealKeyPropName_(letterId), keyB64);
  }

  function getSealKey_(letterId) {
    return getProp_(sealKeyPropName_(letterId), '');
  }

  function hasSealKey_(letterId) {
    return Boolean(getSealKey_(letterId));
  }

  function deleteSealKey_(letterId) {
    setProp_(sealKeyPropName_(letterId), '');
  }

  function exportSealKeysMap_(letterIds) {
    var out = {};
    for (var i = 0; i < letterIds.length; i++) {
      var id = letterIds[i];
      var key = getSealKey_(id);
      if (key) {
        out[id] = key;
      }
    }
    return out;
  }

  return {
    APP_NAME: APP_NAME,
    SCHEMA_VERSION: SCHEMA_VERSION,
    BACKUP_VERSION: BACKUP_VERSION,
    ENVELOPE_FORMAT: ENVELOPE_FORMAT,
    ENVELOPE_FORMAT_VERSION: ENVELOPE_FORMAT_VERSION,
    ENVELOPE_FORMAT_VERSION_V2: ENVELOPE_FORMAT_VERSION_V2,
    DEFAULT_TIMEZONE: DEFAULT_TIMEZONE,
    DEFAULT_LANGUAGE: DEFAULT_LANGUAGE,
    DEFAULT_SCHEDULER_INTERVAL_MINUTES: DEFAULT_SCHEDULER_INTERVAL_MINUTES,
    MAX_PAYLOAD_BYTES: MAX_PAYLOAD_BYTES,
    MAX_BACKUP_BYTES: MAX_BACKUP_BYTES,
    MIN_FUTURE_LEAD_MS: MIN_FUTURE_LEAD_MS,
    UNTIL_DUE_EMAIL_LIMIT_BYTES: UNTIL_DUE_EMAIL_LIMIT_BYTES,
    UNTIL_DUE_EMAIL_WARN_BYTES: UNTIL_DUE_EMAIL_WARN_BYTES,
    UNTIL_DUE_MAX_CIPHERTEXT_BYTES: UNTIL_DUE_MAX_CIPHERTEXT_BYTES,
    MAX_DELIVERY_ATTEMPTS: MAX_DELIVERY_ATTEMPTS,
    BACKOFF_MINUTES: BACKOFF_MINUTES,
    QUOTA_RETRY_MINUTES: QUOTA_RETRY_MINUTES,
    SENDING_STALE_MINUTES: SENDING_STALE_MINUTES,
    SCHEDULER_TIME_BUDGET_MS: SCHEDULER_TIME_BUDGET_MS,
    DRIVE_FOLDER_NAME: DRIVE_FOLDER_NAME,
    SPREADSHEET_NAME: SPREADSHEET_NAME,
    SHEET_LETTERS: SHEET_LETTERS,
    SHEET_LOGS: SHEET_LOGS,
    STATUSES: STATUSES,
    SEAL_MODES: SEAL_MODES,
    SEAL_KEY_PREFIX: SEAL_KEY_PREFIX,
    LETTERS_COLUMNS: LETTERS_COLUMNS,
    DELIVERY_LOGS_COLUMNS: DELIVERY_LOGS_COLUMNS,
    PROP_KEYS: PROP_KEYS,
    getProp_: getProp_,
    setProp_: setProp_,
    setPropsBatch_: setPropsBatch_,
    getJsonListProp_: getJsonListProp_,
    setJsonListProp_: setJsonListProp_,
    addToJsonListProp_: addToJsonListProp_,
    removeFromJsonListProp_: removeFromJsonListProp_,
    getUncertainMarkers_: getUncertainMarkers_,
    addUncertainMarker_: addUncertainMarker_,
    removeUncertainMarker_: removeUncertainMarker_,
    getSettings_: getSettings_,
    getPublicConfig_: getPublicConfig_,
    isInitialized_: isInitialized_,
    setSealKey_: setSealKey_,
    getSealKey_: getSealKey_,
    hasSealKey_: hasSealKey_,
    deleteSealKey_: deleteSealKey_,
    exportSealKeysMap_: exportSealKeysMap_,
    getLetterRestoreConflict_: getLetterRestoreConflict_,
    deleteRestoreConflict_: deleteRestoreConflict_
  };
})();
