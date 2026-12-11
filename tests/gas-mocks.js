'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

function createGasTestRuntime(options = {}) {
  const state = {
    nowMs: options.nowMs || Date.UTC(2026, 11, 9, 12, 0, 0),
    activeEmail: options.activeEmail !== undefined ? options.activeEmail : 'owner@gmail.com',
    effectiveEmail: options.effectiveEmail !== undefined ? options.effectiveEmail : 'owner@gmail.com',
    remainingQuota: options.remainingQuota !== undefined ? options.remainingQuota : 100,
    lockShouldFail: false,
    failNextMailSend: null,
    failNextSheetWrite: null,
    failNextSpreadsheetOpen: null,
    failNextTriggerCreate: null,
    failNextTriggerDelete: null,
    failNextSealKeyDelete: null,
    failNextPropertiesWrite: null,
    mailSendCount: 0,
    sentEmails: [],
    scriptProperties: Object.assign({}, options.initialProps || {}),
    driveFolders: new Map(),
    driveFiles: new Map(),
    spreadsheets: new Map(),
    triggers: [],
    idCounter: 1
  };

  function nextId(prefix) {
    state.idCounter += 1;
    return `${prefix}_${state.idCounter}`;
  }

    function makeDriveFile(id, name, content, mimeType, folderId, ownerEmail) {
      const fileObj = {
        _id: id,
        _name: name,
        _content: String(content),
        _mimeType: mimeType || 'application/json',
        _trashed: false,
        _access: 'PRIVATE',
        _permission: 'NONE',
        _folderId: folderId || 'root',
        _ownerEmail: ownerEmail !== undefined ? ownerEmail : state.effectiveEmail,
        _setSharingCalls: 0,
        getId() { return this._id; },
        getName() { return this._name; },
        isTrashed() { return this._trashed; },
        setTrashed(v) { this._trashed = Boolean(v); },
        getOwner() {
          const self = this;
          return self._ownerEmail ? { getEmail: () => self._ownerEmail } : null;
        },
        setSharing(access, perm) {
          this._setSharingCalls += 1;
          this._access = access;
          this._permission = perm;
        },
        getSharingAccess() { return this._access; },
        moveTo(folder) { this._folderId = folder.getId(); },
        getBlob() {
          const self = this;
          return {
            getDataAsString() { return self._content; },
            getBytes() { return Buffer.from(self._content, 'utf8'); },
            getName() { return self._name; },
            getContentType() { return self._mimeType; }
          };
        }
      };
      state.driveFiles.set(id, fileObj);
      return fileObj;
    }

      function makeDriveFolder(id, name, opts = {}) {
        const folderObj = {
          _id: id,
          _name: name,
          _trashed: false,
          _access: opts.access || 'PRIVATE',
          _permission: opts.permission || 'NONE',
          _ownerEmail: opts.ownerEmail !== undefined ? opts.ownerEmail : state.effectiveEmail,
          _viewers: Array.isArray(opts.viewers) ? opts.viewers.slice() : [],
          _editors: Array.isArray(opts.editors) ? opts.editors.slice() : [],
          _setSharingCalls: 0,
          getId() { return this._id; },
          getName() { return this._name; },
          isTrashed() { return this._trashed; },
          setTrashed(v) { this._trashed = Boolean(v); },
          getOwner() {
            const self = this;
            return self._ownerEmail ? { getEmail: () => self._ownerEmail } : null;
          },
          getViewers() {
            return this._viewers.map((em) => ({ getEmail: () => em }));
          },
          getEditors() {
            return this._editors.map((em) => ({ getEmail: () => em }));
          },
          setSharing(access, perm) {
            this._setSharingCalls += 1;
            this._access = access;
            this._permission = perm;
          },
          getSharingAccess() { return this._access; },
          createFile(filename, content, mimeType) {
            return makeDriveFile(nextId('file'), filename, content, mimeType, this._id, this._ownerEmail);
          },
          getFilesByName(filename) {
            const list = Array.from(state.driveFiles.values()).filter(
              (f) => f._folderId === this._id && f.getName() === filename
            );
            let idx = 0;
            return {
              hasNext() { return idx < list.length; },
              next() { return list[idx++]; }
            };
          }
        };
        state.driveFolders.set(id, folderObj);
        return folderObj;
      }

      function makeSheet(name) {
        const rows = [];
        let frozenRows = 0;
        return {
          _name: name,
          _rows: rows,
          getName() { return this._name; },
          setName(newName) { this._name = newName; },
          getLastRow() { return rows.length; },
          getLastColumn() { return rows.length ? rows[0].length : 0; },
          setFrozenRows(n) { frozenRows = n; },
          getFrozenRows() { return frozenRows; },
          getRange(startRow, startCol, numRows, numCols) {
            return {
              setNumberFormat() { return this; },
              getValues() {
                const out = [];
                for (let r = 0; r < numRows; r++) {
                  const rowIdx = startRow - 1 + r;
                  const src = rows[rowIdx] || [];
                  const slice = [];
                  for (let c = 0; c < numCols; c++) {
                    const colIdx = startCol - 1 + c;
                    slice.push(src[colIdx] !== undefined ? src[colIdx] : '');
                  }
                  out.push(slice);
                }
                return out;
              },
              setValues(values) {
                if (state.failNextSheetWrite) {
                  const err = state.failNextSheetWrite;
                  state.failNextSheetWrite = null;
                  throw (err instanceof Error ? err : new Error(String(err)));
                }
                for (let r = 0; r < values.length; r++) {
                  const rowIdx = startRow - 1 + r;
                  if (!rows[rowIdx]) rows[rowIdx] = [];
                  for (let c = 0; c < values[r].length; c++) {
                    rows[rowIdx][startCol - 1 + c] = values[r][c];
                  }
                }
              }
            };
          }
        };
      }

      function makeSpreadsheet(id, name) {
        const sheets = [makeSheet('Sheet1')];
        const ss = {
          _id: id,
          _name: name,
          _sheets: sheets,
          getId() { return this._id; },
          getSheets() { return this._sheets; },
          getSheetByName(n) {
            return this._sheets.find((s) => s.getName() === n) || null;
          },
          insertSheet(n) {
            const s = makeSheet(n);
            this._sheets.push(s);
            return s;
          }
        };
        state.spreadsheets.set(id, ss);
        makeDriveFile(id, name, '{}', 'application/vnd.google-apps.spreadsheet');
        return ss;
      }

      const CustomDate = class extends Date {
        constructor(...args) {
          if (args.length === 0) {
            super(state.nowMs);
          } else {
            super(...args);
          }
        }
        static now() {
          return state.nowMs;
        }
      };

      const sandbox = {
        Date: CustomDate,
        Intl,
        Math,
        JSON,
        Object,
        Array,
        String,
        Number,
        Boolean,
        Error,
        RegExp,
        parseInt,
        parseFloat,
        isNaN,
        isFinite,
        Uint8Array,
        Uint32Array,
        PropertiesService: {
          getScriptProperties() {
            return {
              getProperty(k) {
                return Object.prototype.hasOwnProperty.call(state.scriptProperties, k)
                  ? state.scriptProperties[k]
                  : null;
              },
              getProperties() {
                return Object.assign({}, state.scriptProperties);
              },
              setProperty(k, v) {
                state.scriptProperties[k] = String(v);
              },
              setProperties(props, deleteAllOthers) {
                if (state.failNextPropertiesWrite) {
                  const err = state.failNextPropertiesWrite;
                  state.failNextPropertiesWrite = null;
                  throw (err instanceof Error ? err : new Error(String(err)));
                }
                if (deleteAllOthers === true) {
                  Object.keys(state.scriptProperties).forEach((k) => {
                    delete state.scriptProperties[k];
                  });
                }
                if (props && typeof props === 'object') {
                  Object.keys(props).forEach((k) => {
                    state.scriptProperties[k] = String(props[k]);
                  });
                }
              },
              deleteProperty(k) {
                if (state.failNextSealKeyDelete && String(k).startsWith('AFTERWORD_SEAL_KEY_')) {
                  const err = state.failNextSealKeyDelete;
                  state.failNextSealKeyDelete = null;
                  throw (err instanceof Error ? err : new Error(String(err)));
                }
                delete state.scriptProperties[k];
              }
            };
          }
        },
        Session: {
          getActiveUser() {
            return { getEmail: () => state.activeEmail };
          },
          getEffectiveUser() {
            return { getEmail: () => state.effectiveEmail };
          }
        },
        LockService: {
          getScriptLock() {
            return {
              tryLock() { return !state.lockShouldFail; },
              releaseLock() { }
            };
          }
        },
        DriveApp: {
          Access: { PRIVATE: 'PRIVATE', ANYONE: 'ANYONE' },
          Permission: { NONE: 'NONE', VIEW: 'VIEW' },
          getFolderById(id) {
            const f = state.driveFolders.get(id);
            if (!f) throw new Error('FOLDER_NOT_FOUND');
            return f;
          },
          getFoldersByName(name) {
            const list = Array.from(state.driveFolders.values()).filter((f) => f.getName() === name);
            let idx = 0;
            return {
              hasNext() { return idx < list.length; },
              next() { return list[idx++]; }
            };
          },
          createFolder(name) {
            return makeDriveFolder(nextId('fld'), name);
          },
          getFileById(id) {
            const f = state.driveFiles.get(id);
            if (!f) throw new Error('FILE_NOT_FOUND');
            return f;
          }
        },
        SpreadsheetApp: {
          create(name) {
            return makeSpreadsheet(nextId('ss'), name);
          },
          openById(id) {
            if (state.failNextSpreadsheetOpen) {
              const err = state.failNextSpreadsheetOpen;
              state.failNextSpreadsheetOpen = null;
              throw (err instanceof Error ? err : new Error(String(err)));
            }
            const s = state.spreadsheets.get(id);
            if (!s) throw new Error('SPREADSHEET_NOT_FOUND');
            return s;
          },
          flush() { }
        },
        MailApp: {
          getRemainingDailyQuota() {
            return state.remainingQuota;
          },
          sendEmail(msg) {
            if (state.failNextMailSend) {
              const err = state.failNextMailSend;
              state.failNextMailSend = null;
              throw (err instanceof Error ? err : new Error(String(err)));
            }
            if (state.remainingQuota < 1) {
              throw new Error('Service invoked too many times for one day: email.');
            }
            state.remainingQuota -= 1;
            state.mailSendCount += 1;
            state.sentEmails.push(msg);
          }
        },
        ScriptApp: {
          getProjectTriggers() {
            return state.triggers.slice();
          },
          deleteTrigger(tr) {
            if (state.failNextTriggerDelete) {
              const err = state.failNextTriggerDelete;
              state.failNextTriggerDelete = null;
              throw (err instanceof Error ? err : new Error(String(err)));
            }
            state.triggers = state.triggers.filter((t) => t !== tr);
          },
          newTrigger(handler) {
            let mins = 15;
            return {
              timeBased() { return this; },
              everyMinutes(m) { mins = m; return this; },
              create() {
                if (state.failNextTriggerCreate) {
                  const err = state.failNextTriggerCreate;
                  state.failNextTriggerCreate = null;
                  throw (err instanceof Error ? err : new Error(String(err)));
                }
                const tr = {
                  _id: nextId('trg'),
                  _handler: handler,
                  _minutes: mins,
                  getUniqueId() { return this._id; },
                  getHandlerFunction() { return this._handler; },
                  getMinutes() { return this._minutes; }
                };
                state.triggers.push(tr);
                return tr;
              }
            };
          }
        },
        Utilities: {
          getUuid() {
            return crypto.randomUUID();
          },
          newBlob(data, contentType, name) {
            const buf = Array.isArray(data)
              ? Buffer.from(data.map((b) => b & 0xff))
              : Buffer.from(String(data), 'utf8');
            const text = buf.toString('utf8');
            return {
              _data: text,
              _contentType: contentType,
              _name: name,
              getBytes() { return buf; },
              getDataAsString() { return this._data; },
              getName() { return this._name; },
              getContentType() { return this._contentType; }
            };
          },
          base64Decode(b64) {
            return Array.from(Buffer.from(b64, 'base64'));
          },
          formatDate(dateObj, tz, formatStr) {
            const formatted = new Intl.DateTimeFormat('en-CA', {
              timeZone: tz,
              year: 'numeric',
              month: '2-digit',
              day: '2-digit',
              hour: '2-digit',
              minute: '2-digit',
              second: '2-digit',
              hour12: false
            }).format(dateObj);
            if (formatStr && formatStr.indexOf('(zzz)') !== -1) {
              return `${formatted} (${tz})`;
            }
            return formatted;
          }
        },
        HtmlService: {
          XFrameOptionsMode: { DEFAULT: 'DEFAULT', ALLOWALL: 'ALLOWALL' },
          createTemplateFromFile(name) {
            return {
              evaluate() {
                const out = {
                  _name: name,
                  _title: '',
                  _xframe: '',
                  _meta: [],
                  setTitle(t) { this._title = t; return this; },
                  addMetaTag(n, c) { this._meta.push({ n, c }); return this; },
                  setXFrameOptionsMode(m) { this._xframe = m; return this; }
                };
                return out;
              }
            };
          },
          createHtmlOutputFromFile(name) {
            return {
              getContent() { return `<!-- ${name} -->`; }
            };
          }
        },
        Logger: {
          log() { }
        }
      };

      vm.createContext(sandbox);

      const srcDir = path.resolve(__dirname, '..', 'src');
      const loadOrder = [
        'Config.gs',
        'Auth.gs',
        'Validation.gs',
        'ServerCrypto.gs',
        'Storage.gs',
        'Database.gs',
        'Mailer.gs',
        'Scheduler.gs',
        'Backup.gs',
        'Health.gs',
        'Code.gs'
      ];

      for (const file of loadOrder) {
        const code = fs.readFileSync(path.join(srcDir, file), 'utf8');
        vm.runInContext(code, sandbox, { filename: file });
      }

      return { sandbox, state };
    }

    module.exports = { createGasTestRuntime };
