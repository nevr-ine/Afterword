/**
 * Afterword — Metadata Database Abstraction (Google Sheets Provider)
 *
 * Stores ONLY operational metadata and audit events.
 * Never stores plaintext letter titles, contents, tags, moods, or passphrases.
 */
var SheetsDatabaseProvider_ = (function () {
  'use strict';

  function ensureHeaders_(sheet, expectedColumns) {
    var lastCol = sheet.getLastColumn();
    if (sheet.getLastRow() === 0 || lastCol === 0) {
      sheet.getRange(1, 1, 1, expectedColumns.length).setValues([expectedColumns]);
      sheet.setFrozenRows(1);
      return;
    }
    var existing = sheet.getRange(1, 1, 1, expectedColumns.length).getValues()[0];
    for (var i = 0; i < expectedColumns.length; i++) {
      if (String(existing[i] || '') !== expectedColumns[i]) {
        sheet.getRange(1, 1, 1, expectedColumns.length).setValues([expectedColumns]);
        sheet.setFrozenRows(1);
        break;
      }
    }
  }

  function formatRowAsPlainText_(sheet, rowNumber, colCount) {
    try {
      sheet.getRange(rowNumber, 1, 1, colCount).setNumberFormat('@');
    } catch (e) {
      // Optional formatting
    }
  }

  function getSpreadsheet_() {
    var ssId = Config_.getProp_(Config_.PROP_KEYS.SPREADSHEET_ID, '');
    if (!ssId) {
      throw new Error('NOT_INITIALIZED');
    }
    return SpreadsheetApp.openById(ssId);
  }

  function init_(folderId) {
    var ssId = Config_.getProp_(Config_.PROP_KEYS.SPREADSHEET_ID, '');
    var ss = null;
    if (ssId) {
      try {
        ss = SpreadsheetApp.openById(ssId);
      } catch (e) {
        // Preserve existing SPREADSHEET_ID on transient open failure; never create a replacement DB
        throw new Error('DATABASE_RETRYABLE:OPEN_FAILED');
      }
      if (!ss) {
        throw new Error('DATABASE_RETRYABLE:OPEN_FAILED');
      }
    }

    if (!ss) {
      ss = SpreadsheetApp.create(Config_.SPREADSHEET_NAME);
      ssId = ss.getId();
      var ssFile = DriveApp.getFileById(ssId);
      DriveStorageProvider_.enforcePrivateSharing_(ssFile);
      if (folderId) {
        try {
          var folder = DriveApp.getFolderById(folderId);
          ssFile.moveTo(folder);
        } catch (e) {
          // Fallback if moveTo is unavailable in older contexts
        }
      }
      Config_.setProp_(Config_.PROP_KEYS.SPREADSHEET_ID, ssId);
    }

    var lettersSheet = ss.getSheetByName(Config_.SHEET_LETTERS);
    if (!lettersSheet) {
      var firstSheet = ss.getSheets()[0];
      if (firstSheet && firstSheet.getLastRow() === 0 && firstSheet.getName() !== Config_.SHEET_LOGS) {
        firstSheet.setName(Config_.SHEET_LETTERS);
        lettersSheet = firstSheet;
      } else {
        lettersSheet = ss.insertSheet(Config_.SHEET_LETTERS);
      }
    }
    ensureHeaders_(lettersSheet, Config_.LETTERS_COLUMNS);

    var logsSheet = ss.getSheetByName(Config_.SHEET_LOGS);
    if (!logsSheet) {
      logsSheet = ss.insertSheet(Config_.SHEET_LOGS);
    }
    ensureHeaders_(logsSheet, Config_.DELIVERY_LOGS_COLUMNS);

    Config_.setProp_(Config_.PROP_KEYS.DB_SCHEMA_VERSION, String(Config_.SCHEMA_VERSION));
    SpreadsheetApp.flush();
    return ssId;
  }

  function toPlainCellString_(val) {
    if (val === null || val === undefined) return '';
    if (Object.prototype.toString.call(val) === '[object Date]') {
      return isNaN(val.getTime()) ? '' : val.toISOString();
    }
    return Validation_.unsanitizeCellString_(val);
  }

  function rowToLetter_(row) {
    var cols = Config_.LETTERS_COLUMNS;
    var obj = {};
    for (var i = 0; i < cols.length; i++) {
      var key = cols[i];
      var val = row[i];
      if (
        key === 'schema_version' ||
        key === 'attempt_count' ||
        key === 'sent_parts_count' ||
        key === 'total_parts_count' ||
        key === 'in_flight_part'
      ) {
        var n = parseInt(val, 10);
        obj[key] = (isNaN(n) || n < 0) ? 0 : n;
      } else if (key === 'review_required') {
        var boolStr = toPlainCellString_(val).trim().toLowerCase();
        obj[key] = (val === true || boolStr === 'true' || boolStr === '1');
      } else if (key === 'seal_mode') {
        var modeStr = toPlainCellString_(val);
        obj[key] = modeStr === Config_.SEAL_MODES.UNTIL_DUE
          ? Config_.SEAL_MODES.UNTIL_DUE
          : Config_.SEAL_MODES.PASSPHRASE;
      } else {
        obj[key] = toPlainCellString_(val);
      }
    }
    return obj;
  }

  function letterToRow_(record) {
    var cols = Config_.LETTERS_COLUMNS;
    var row = [];
    for (var i = 0; i < cols.length; i++) {
      var key = cols[i];
      var val = record[key];
      if (
        key === 'schema_version' ||
        key === 'attempt_count' ||
        key === 'sent_parts_count' ||
        key === 'total_parts_count' ||
        key === 'in_flight_part'
      ) {
        var num = typeof val === 'number' ? val : (parseInt(val, 10) || 0);
        row.push(num < 0 ? 0 : Math.floor(num));
      } else if (key === 'review_required') {
        row.push((val === true || String(val || '').trim().toLowerCase() === 'true') ? 'true' : '');
      } else if (key === 'seal_mode') {
        row.push(val === Config_.SEAL_MODES.UNTIL_DUE ? Config_.SEAL_MODES.UNTIL_DUE : Config_.SEAL_MODES.PASSPHRASE);
      } else {
        row.push(Validation_.sanitizeCellValue_(val === undefined ? '' : val));
      }
    }
    return row;
  }

  function createLetter_(record) {
    var ss = getSpreadsheet_();
    var sheet = ss.getSheetByName(Config_.SHEET_LETTERS);
    ensureHeaders_(sheet, Config_.LETTERS_COLUMNS);
    var row = letterToRow_(record);
    var nextRow = sheet.getLastRow() + 1;
    formatRowAsPlainText_(sheet, nextRow, Config_.LETTERS_COLUMNS.length);
    sheet.getRange(nextRow, 1, 1, row.length).setValues([row]);
    SpreadsheetApp.flush();
    return rowToLetter_(row);
  }

  function listLetters_() {
    var ss = getSpreadsheet_();
    var sheet = ss.getSheetByName(Config_.SHEET_LETTERS);
    if (!sheet) throw new Error('DATABASE_ERROR:MISSING_LETTERS_SHEET');
    var lastRow = sheet.getLastRow();
    if (lastRow <= 1) return [];
    var values = sheet.getRange(2, 1, lastRow - 1, Config_.LETTERS_COLUMNS.length).getValues();
    var out = [];
    for (var i = 0; i < values.length; i++) {
      var id = toPlainCellString_(values[i][0]);
      if (id) {
        out.push(rowToLetter_(values[i]));
      }
    }
    return out;
  }

  function findLetterRowIndex_(sheet, id) {
    var lastRow = sheet.getLastRow();
    if (lastRow <= 1) return -1;
    var ids = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (var i = 0; i < ids.length; i++) {
      if (toPlainCellString_(ids[i][0]) === id) {
        return i + 2;
      }
    }
    return -1;
  }

  function getLetterById_(id) {
    var ss = getSpreadsheet_();
    var sheet = ss.getSheetByName(Config_.SHEET_LETTERS);
    if (!sheet) return null;
    var rowIdx = findLetterRowIndex_(sheet, id);
    if (rowIdx === -1) return null;
    var row = sheet.getRange(rowIdx, 1, 1, Config_.LETTERS_COLUMNS.length).getValues()[0];
    return rowToLetter_(row);
  }

  function updateLetter_(id, patch) {
    var ss = getSpreadsheet_();
    var sheet = ss.getSheetByName(Config_.SHEET_LETTERS);
    if (!sheet) throw new Error('DATABASE_ERROR:MISSING_LETTERS_SHEET');
    var rowIdx = findLetterRowIndex_(sheet, id);
    if (rowIdx === -1) {
      throw new Error('LETTER_NOT_FOUND');
    }
    var currentRow = sheet.getRange(rowIdx, 1, 1, Config_.LETTERS_COLUMNS.length).getValues()[0];
    var current = rowToLetter_(currentRow);
    var merged = {};
    var cols = Config_.LETTERS_COLUMNS;
    for (var i = 0; i < cols.length; i++) {
      var key = cols[i];
      merged[key] = Object.prototype.hasOwnProperty.call(patch, key) ? patch[key] : current[key];
    }
    if (!Object.prototype.hasOwnProperty.call(patch, 'updated_at_utc')) {
      merged.updated_at_utc = new Date().toISOString();
    }
    if (merged.status !== Config_.STATUSES.DELIVERY_UNCERTAIN ||
        (merged.review_reason !== 'RESTORE_STATUS_CONFLICT' && merged.last_error_code !== 'RESTORE_STATUS_CONFLICT')) {
      merged.restore_conflict_json = '';
    }
    if (merged.restore_conflict_json && !current.restore_conflict_json) ensureHeaders_(sheet, cols);
    var nextRow = letterToRow_(merged);
    formatRowAsPlainText_(sheet, rowIdx, cols.length);
    sheet.getRange(rowIdx, 1, 1, cols.length).setValues([nextRow]);
    SpreadsheetApp.flush();
    return rowToLetter_(nextRow);
  }

  function appendDeliveryLog_(entry) {
    var ss = getSpreadsheet_();
    var sheet = ss.getSheetByName(Config_.SHEET_LOGS);
    ensureHeaders_(sheet, Config_.DELIVERY_LOGS_COLUMNS);
    var row = [
      Validation_.sanitizeCellValue_(entry.event_id || Validation_.generateId_('evt_')),
      Validation_.sanitizeCellValue_(entry.letter_id || ''),
      Validation_.sanitizeCellValue_(entry.event_type || ''),
      Validation_.sanitizeCellValue_(entry.timestamp_utc || new Date().toISOString()),
      typeof entry.attempt_number === 'number' ? entry.attempt_number : (parseInt(entry.attempt_number, 10) || 0),
      Validation_.sanitizeCellValue_(entry.sanitized_error_code || '')
    ];
    var nextRow = sheet.getLastRow() + 1;
    formatRowAsPlainText_(sheet, nextRow, Config_.DELIVERY_LOGS_COLUMNS.length);
    sheet.getRange(nextRow, 1, 1, row.length).setValues([row]);
    SpreadsheetApp.flush();
    return {
      event_id: toPlainCellString_(row[0]),
      letter_id: toPlainCellString_(row[1]),
      event_type: toPlainCellString_(row[2]),
      timestamp_utc: toPlainCellString_(row[3]),
      attempt_number: row[4],
      sanitized_error_code: toPlainCellString_(row[5])
    };
  }

  function listDeliveryLogs_(limit) {
    var ss = getSpreadsheet_();
    var sheet = ss.getSheetByName(Config_.SHEET_LOGS);
    if (!sheet) return [];
    var lastRow = sheet.getLastRow();
    if (lastRow <= 1) return [];
    var total = lastRow - 1;
    var count = (typeof limit === 'number' && limit > 0) ? Math.min(limit, total) : total;
    var startRow = lastRow - count + 1;
    var values = sheet.getRange(startRow, 1, count, Config_.DELIVERY_LOGS_COLUMNS.length).getValues();
    var out = [];
    for (var i = 0; i < values.length; i++) {
      out.push({
        event_id: toPlainCellString_(values[i][0]),
        letter_id: toPlainCellString_(values[i][1]),
        event_type: toPlainCellString_(values[i][2]),
        timestamp_utc: toPlainCellString_(values[i][3]),
        attempt_number: parseInt(values[i][4], 10) || 0,
        sanitized_error_code: toPlainCellString_(values[i][5])
      });
    }
    return out;
  }

  function getAllDeliveryLogEventIds_() {
    var ss = getSpreadsheet_();
    var sheet = ss.getSheetByName(Config_.SHEET_LOGS);
    if (!sheet) return {};
    var lastRow = sheet.getLastRow();
    if (lastRow <= 1) return {};
    var values = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    var seen = {};
    for (var i = 0; i < values.length; i++) {
      var eid = toPlainCellString_(values[i][0]).trim();
      if (eid) {
        seen[eid] = true;
      }
    }
    return seen;
  }

  function checkHealth_() {
    var ssId = Config_.getProp_(Config_.PROP_KEYS.SPREADSHEET_ID, '');
    if (!ssId) {
      return { ok: false, spreadsheetIdPresent: false, errorCode: 'NOT_INITIALIZED' };
    }
    try {
      var ss = SpreadsheetApp.openById(ssId);
      var lettersSheet = ss.getSheetByName(Config_.SHEET_LETTERS);
      var logsSheet = ss.getSheetByName(Config_.SHEET_LOGS);
      if (!lettersSheet || !logsSheet) {
        return { ok: false, spreadsheetIdPresent: true, errorCode: 'DATABASE_ERROR' };
      }
      return { ok: true, spreadsheetIdPresent: true, errorCode: '' };
    } catch (e) {
      return { ok: false, spreadsheetIdPresent: true, errorCode: 'DATABASE_ERROR' };
    }
  }

  return {
    init_: init_,
    createLetter_: createLetter_,
    listLetters_: listLetters_,
    getLetterById_: getLetterById_,
    updateLetter_: updateLetter_,
    appendDeliveryLog_: appendDeliveryLog_,
    listDeliveryLogs_: listDeliveryLogs_,
    getAllDeliveryLogEventIds_: getAllDeliveryLogEventIds_,
    checkHealth_: checkHealth_
  };
})();

var Database_ = (function () {
  'use strict';

  function provider_() {
    return SheetsDatabaseProvider_;
  }

  return {
    init_: function (folderId) { return provider_().init_(folderId); },
    createLetter_: function (record) { return provider_().createLetter_(record); },
    listLetters_: function () { return provider_().listLetters_(); },
    getLetterById_: function (id) { return provider_().getLetterById_(id); },
    updateLetter_: function (id, patch) { return provider_().updateLetter_(id, patch); },
    appendDeliveryLog_: function (entry) { return provider_().appendDeliveryLog_(entry); },
    listDeliveryLogs_: function (limit) { return provider_().listDeliveryLogs_(limit); },
    getAllDeliveryLogEventIds_: function () { return provider_().getAllDeliveryLogEventIds_(); },
    checkHealth_: function () { return provider_().checkHealth_(); }
  };
})();
