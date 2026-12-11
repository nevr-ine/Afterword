/**
 * Afterword — Encrypted Payload Storage Abstraction (Google Drive Provider)
 *
 * Replaceable storage boundary: all Drive-specific calls are isolated inside
 * DriveStorageProvider_ so another object store can replace it cleanly.
 */
var DriveStorageProvider_ = (function () {
  'use strict';

  function enforcePrivateSharing_(item) {
    try {
      item.setSharing(DriveApp.Access.PRIVATE, DriveApp.Permission.NONE);
    } catch (e) {
      // Some Drive accounts restrict setSharing on already-private items; verify access is not public
      var access = item.getSharingAccess ? item.getSharingAccess() : DriveApp.Access.PRIVATE;
      if (access !== DriveApp.Access.PRIVATE) {
        throw new Error('STORAGE_ERROR:SHARING_LOCKDOWN_FAILED');
      }
    }
  }

  function expectedOwnerEmail_() {
    var propOwner = Config_.getProp_(Config_.PROP_KEYS.OWNER_EMAIL, '');
    if (propOwner) return Auth_.normalizeEmail_(propOwner);
    try {
      return Auth_.normalizeEmail_(Session.getEffectiveUser().getEmail());
    } catch (e) {
      return '';
    }
  }

  function verifyPrivateFolderOwnershipAndAccess_(folder, expectedOwner) {
    if (!folder || folder.isTrashed()) {
      return { ok: false, reason: 'FOLDER_TRASHED' };
    }
    if (!expectedOwner) {
      return { ok: false, reason: 'OWNER_UNKNOWN' };
    }
    var owner = null;
    try {
      owner = folder.getOwner ? folder.getOwner() : null;
    } catch (ownerErr) {
      return { ok: false, reason: 'FOLDER_OWNER_UNREADABLE' };
    }
    var ownerEmail = (owner && owner.getEmail) ? Auth_.normalizeEmail_(owner.getEmail()) : '';
    if (!ownerEmail || ownerEmail !== expectedOwner) {
      return { ok: false, reason: 'FOLDER_OWNER_MISMATCH' };
    }

    var access = '';
    try {
      access = folder.getSharingAccess ? folder.getSharingAccess() : '';
    } catch (accErr) {
      return { ok: false, reason: 'FOLDER_ACCESS_UNREADABLE' };
    }
    if (access !== DriveApp.Access.PRIVATE) {
      return { ok: false, reason: 'FOLDER_NOT_PRIVATE' };
    }

    var viewers = null;
    var editors = null;
    try {
      viewers = folder.getViewers ? folder.getViewers() : null;
      editors = folder.getEditors ? folder.getEditors() : null;
    } catch (aclErr) {
      return { ok: false, reason: 'FOLDER_ACL_UNREADABLE' };
    }
    if (!Array.isArray(viewers) || !Array.isArray(editors)) {
      return { ok: false, reason: 'FOLDER_ACL_UNREADABLE' };
    }
    for (var v = 0; v < viewers.length; v++) {
      var vEmail = (viewers[v] && viewers[v].getEmail) ? Auth_.normalizeEmail_(viewers[v].getEmail()) : '';
      if (vEmail !== expectedOwner) {
        return { ok: false, reason: 'FOLDER_HAS_SHARED_VIEWERS' };
      }
      // Owner should never appear as an explicit shared viewer if private; flag any viewer
      return { ok: false, reason: 'FOLDER_HAS_SHARED_VIEWERS' };
    }
    for (var ed = 0; ed < editors.length; ed++) {
      var edEmail = (editors[ed] && editors[ed].getEmail) ? Auth_.normalizeEmail_(editors[ed].getEmail()) : '';
      if (!edEmail || edEmail !== expectedOwner) {
        return { ok: false, reason: 'FOLDER_HAS_SHARED_EDITORS' };
      }
    }
    return { ok: true, reason: '' };
  }

  function ensureFolder_() {
    var expectedOwner = expectedOwnerEmail_();
    var folderId = Config_.getProp_(Config_.PROP_KEYS.DRIVE_FOLDER_ID, '');
    if (folderId) {
      var existing = null;
      try {
        existing = DriveApp.getFolderById(folderId);
      } catch (e) {
        throw new Error('STORAGE_RETRYABLE:FOLDER_OPEN_FAILED');
      }
      var existingCheck = verifyPrivateFolderOwnershipAndAccess_(existing, expectedOwner);
      if (!existingCheck.ok) {
        throw new Error('STORAGE_PRIVACY_ERROR:' + existingCheck.reason);
      }
      return existing;
    }

    var matches = DriveApp.getFoldersByName(Config_.DRIVE_FOLDER_NAME);
    var folder = null;
    while (matches.hasNext()) {
      var candidate = matches.next();
      var candidateCheck = verifyPrivateFolderOwnershipAndAccess_(candidate, expectedOwner);
      if (candidateCheck.ok) {
        folder = candidate;
        break;
      }
    }
    if (!folder) {
      folder = DriveApp.createFolder(Config_.DRIVE_FOLDER_NAME);
      var newOwnerCheck = verifyPrivateFolderOwnershipAndAccess_(folder, expectedOwner);
      if (!newOwnerCheck.ok && (newOwnerCheck.reason === 'FOLDER_OWNER_MISMATCH' || newOwnerCheck.reason === 'FOLDER_OWNER_UNREADABLE')) {
        throw new Error('STORAGE_PRIVACY_ERROR:' + newOwnerCheck.reason);
      }
      enforcePrivateSharing_(folder);
      var finalCheck = verifyPrivateFolderOwnershipAndAccess_(folder, expectedOwner);
      if (!finalCheck.ok) {
        throw new Error('STORAGE_PRIVACY_ERROR:' + finalCheck.reason);
      }
    }
    Config_.setProp_(Config_.PROP_KEYS.DRIVE_FOLDER_ID, folder.getId());
    return folder;
  }

  function saveFile_(filename, content) {
    var folder = ensureFolder_();
    var file = folder.createFile(filename, content, 'application/json');
    enforcePrivateSharing_(file);
    return {
      fileId: file.getId(),
      sizeBytes: Validation_.utf8ByteLength_(content)
    };
  }

  function findFilesByName_(filename) {
    var folder = ensureFolder_();
    if (!folder.getFilesByName) {
      return [];
    }
    var out = [];
    var it = folder.getFilesByName(filename);
    while (it.hasNext()) {
      var f = it.next();
      if (f && !f.isTrashed()) {
        out.push({
          fileId: f.getId(),
          content: f.getBlob().getDataAsString('UTF-8')
        });
      }
    }
    return out;
  }

  function readFile_(fileId) {
    if (!fileId) {
      throw new Error('PAYLOAD_READ_ERROR:EMPTY_FILE_ID');
    }
    var file = DriveApp.getFileById(fileId);
    if (!file || file.isTrashed()) {
      throw new Error('PAYLOAD_READ_ERROR:FILE_MISSING');
    }
    var text = file.getBlob().getDataAsString('UTF-8');
    if (!text) {
      throw new Error('PAYLOAD_READ_ERROR:EMPTY_CONTENT');
    }
    return text;
  }

  function checkHealth_() {
    var folderId = Config_.getProp_(Config_.PROP_KEYS.DRIVE_FOLDER_ID, '');
    if (!folderId) {
      return { ok: false, folderIdPresent: false, errorCode: 'NOT_INITIALIZED' };
    }
    try {
      var folder = DriveApp.getFolderById(folderId);
      var check = verifyPrivateFolderOwnershipAndAccess_(folder, expectedOwnerEmail_());
      if (!check.ok) {
        return { ok: false, folderIdPresent: true, errorCode: 'STORAGE_PRIVACY_ERROR' };
      }
      return { ok: true, folderIdPresent: true, errorCode: '' };
    } catch (e) {
      return { ok: false, folderIdPresent: true, errorCode: 'STORAGE_ERROR' };
    }
  }

  return {
    ensureFolder_: ensureFolder_,
    saveFile_: saveFile_,
    findFilesByName_: findFilesByName_,
    readFile_: readFile_,
    checkHealth_: checkHealth_,
    enforcePrivateSharing_: enforcePrivateSharing_,
    verifyPrivateFolderOwnershipAndAccess_: verifyPrivateFolderOwnershipAndAccess_
  };
})();

var Storage_ = (function () {
  'use strict';

  function provider_() {
    return DriveStorageProvider_;
  }

  function init_() {
    var folder = provider_().ensureFolder_();
    return folder.getId();
  }

  function saveEncryptedPayload_(letterId, jsonString) {
    var cleanId = Validation_.validateLetterId_(letterId);
    var filename = 'afterword-letter-' + cleanId + '.json';
    return provider_().saveFile_(filename, jsonString);
  }

  function findFilesByLetterId_(letterId) {
    var cleanId = Validation_.validateLetterId_(letterId);
    var filename = 'afterword-letter-' + cleanId + '.json';
    return provider_().findFilesByName_(filename);
  }

  function readEncryptedPayload_(fileId) {
    return provider_().readFile_(fileId);
  }

  function checkHealth_() {
    return provider_().checkHealth_();
  }

  return {
    init_: init_,
    saveEncryptedPayload_: saveEncryptedPayload_,
    findFilesByLetterId_: findFilesByLetterId_,
    readEncryptedPayload_: readEncryptedPayload_,
    checkHealth_: checkHealth_
  };
})();
