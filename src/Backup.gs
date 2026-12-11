/**
 * Afterword — Backup Export & Safe Restoration
 *
 * Normal backups export ONLY encrypted Drive payloads, metadata (including seal_mode),
 * delivery logs, and non-credential config — NEVER per-letter UNTIL_DUE seal keys.
 * Seal keys are exported separately via an explicit passphrase-protected Key Recovery Bundle.
 */
var Backup_ = (function () {
  'use strict';

  var BACKUP_FORMAT = 'afterword-backup';

  function buildValidStatusesMap_() {
    var validStatuses = {};
    var statusKeys = Object.keys(Config_.STATUSES);
    for (var s = 0; s < statusKeys.length; s++) {
      validStatuses[Config_.STATUSES[statusKeys[s]]] = true;
    }
    return validStatuses;
  }

  function safeAppendBackupLog_(entry) {
    try {
      Database_.appendDeliveryLog_(entry);
      return true;
    } catch (e) {
      return false;
    }
  }

  function validateNonNegativeIntOptional_(val) {
    if (val === undefined || val === null || val === '') return;
    var n = typeof val === 'number' ? val : Number(String(val).trim());
    if (!isFinite(n) || Math.floor(n) !== n || n < 0) {
      throw new Error('INVALID_METADATA');
    }
  }

  function isValidLetterMetadata_(m, validStatuses) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) {
      throw new Error('INVALID_METADATA');
    }
    Validation_.validateLetterId_(String(m.id || ''));
    Validation_.validateIsoUtc_(String(m.created_at_utc || ''));
    Validation_.validateIsoUtc_(String(m.scheduled_at_utc || ''));
    if (!validStatuses[m.status]) {
      throw new Error('INVALID_METADATA');
    }
    if (m.seal_mode !== undefined && m.seal_mode !== null && m.seal_mode !== '') {
      Validation_.validateSealMode_(m.seal_mode);
    }
    var optionalDates = ['last_attempt_at_utc', 'sent_at_utc', 'cancelled_at_utc', 'next_retry_at_utc', 'updated_at_utc'];
    for (var i = 0; i < optionalDates.length; i++) {
      var dVal = m[optionalDates[i]];
      if (dVal !== undefined && dVal !== null && dVal !== '') {
        try {
          Validation_.validateIsoUtc_(String(dVal));
        } catch (dateErr) {
          throw new Error('INVALID_METADATA');
        }
      }
    }
    validateNonNegativeIntOptional_(m.attempt_count);
    validateNonNegativeIntOptional_(m.sent_parts_count);
    validateNonNegativeIntOptional_(m.total_parts_count);
    validateNonNegativeIntOptional_(m.in_flight_part);
    if (m.delivery_plan_json !== undefined && m.delivery_plan_json !== null && m.delivery_plan_json !== '') {
      Validation_.validateDeliveryPlanJson_(m.delivery_plan_json);
    }
  }

  function crossCheckEnvelopeAndMeta_(meta, envObj) {
    if (!envObj || typeof envObj !== 'object') {
      throw new Error('INVALID_PAYLOAD');
    }
    var metaMode = Validation_.validateSealMode_(meta.seal_mode);
    var envMode = Validation_.validateSealMode_(envObj.mode);
    if (metaMode !== envMode) {
      throw new Error('ENVELOPE_MISMATCH');
    }
    if (envObj.letter_id && String(envObj.letter_id) !== String(meta.id)) {
      throw new Error('ENVELOPE_MISMATCH');
    }
    if (envObj.scheduled_at_utc) {
      var metaSched = Validation_.validateIsoUtc_(String(meta.scheduled_at_utc));
      var envSched = Validation_.validateIsoUtc_(String(envObj.scheduled_at_utc));
      if (metaSched !== envSched) {
        throw new Error('SCHEDULE_MISMATCH');
      }
    }
    if (envMode === Config_.SEAL_MODES.UNTIL_DUE && envObj.format_version === Config_.ENVELOPE_FORMAT_VERSION_V2) {
      if (meta.recipient_email) {
        var metaRec = Auth_.normalizeEmail_(meta.recipient_email);
        var envRec = Auth_.normalizeEmail_(envObj.recipient_email || '');
        if (!metaRec || !envRec || metaRec !== envRec) {
          throw new Error('RECIPIENT_MISMATCH');
        }
      }
    }
  }

  function exportBackup_() {
    var dbHealth = Database_.checkHealth_();
    if (!dbHealth.ok) {
      throw new Error(dbHealth.errorCode || 'DATABASE_ERROR');
    }
    var validStatuses = buildValidStatusesMap_();
    var letters = Database_.listLetters_();
    var exportedLetters = [];
    var warnings = [];
    var verifiedCount = 0;
    var structuralOnlyCount = 0;
    var corruptedCount = 0;
    var missingSealKeyIds = [];

    for (var i = 0; i < letters.length; i++) {
      var meta = exportLetterMetadata_(letters[i]);
      var payloadObj = null;
      var payloadError = '';
      var verificationStatus = 'STRUCTURAL_ONLY';
      try {
        isValidLetterMetadata_(meta, validStatuses);
        var raw = Storage_.readEncryptedPayload_(meta.encrypted_file_id);
        var validated = Validation_.validateEncryptedEnvelope_(raw);
        payloadObj = validated.envelope;
        crossCheckEnvelopeAndMeta_(meta, payloadObj);

        var mode = Validation_.validateSealMode_(meta.seal_mode);
        if (mode === Config_.SEAL_MODES.UNTIL_DUE) {
          var keyB64 = Config_.getSealKey_(meta.id);
          if (keyB64) {
            var tagValid = ServerCrypto_.verifyUntilDueKey_(payloadObj, keyB64, {
              id: meta.id,
              scheduled_at_utc: meta.scheduled_at_utc,
              recipient_email: meta.recipient_email
            });
            if (!tagValid) {
              throw new Error('CIPHERTEXT_AUTH_FAILED');
            }
            verificationStatus = 'VERIFIED';
            verifiedCount++;
          } else {
            verificationStatus = 'STRUCTURAL_ONLY';
            structuralOnlyCount++;
            if (meta.status !== Config_.STATUSES.CANCELLED) {
              missingSealKeyIds.push(meta.id);
            }
          }
        } else {
          verificationStatus = 'STRUCTURAL_ONLY';
          structuralOnlyCount++;
        }
      } catch (e) {
        if (e && (e.message === 'INVALID_METADATA' || e.message === 'PLAINTEXT_FORBIDDEN')) {
          payloadError = e.message;
        } else {
          payloadError = Validation_.sanitizeErrorCode_(e);
          if (payloadError === 'INTERNAL_ERROR') {
            payloadError = 'PAYLOAD_READ_ERROR';
          }
        }
        verificationStatus = 'CORRUPTED';
        corruptedCount++;
        warnings.push({ letter_id: String((meta && meta.id) || ''), error_code: payloadError });
      }
      exportedLetters.push({
        metadata: meta,
        encrypted_payload: payloadObj,
        payload_error: payloadError,
        verification_status: verificationStatus
      });
    }

    var logs = Database_.listDeliveryLogs_(2000);
    return {
      format: BACKUP_FORMAT,
      backup_version: Config_.BACKUP_VERSION,
      schema_version: Config_.SCHEMA_VERSION,
      exported_at_utc: new Date().toISOString(),
      config: Config_.getPublicConfig_(),
      integrity: {
        complete: warnings.length === 0,
        total_letters: letters.length,
        valid_payloads: letters.length - warnings.length,
        missing_payloads: warnings.length,
        verified_count: verifiedCount,
        structural_only_count: structuralOnlyCount,
        corrupted_count: corruptedCount,
        missing_seal_key_ids: missingSealKeyIds
      },
      letters: exportedLetters,
      delivery_logs: logs,
      warnings: warnings
    };
  }

  function validateBackupPayload_(backupInput, options) {
    var opts = options || {};
    var allowPartial = opts.allowPartialRestore !== false;
    var obj = backupInput;
    if (typeof backupInput === 'string') {
      if (Validation_.utf8ByteLength_(backupInput) > Config_.MAX_BACKUP_BYTES) {
        throw new Error('BACKUP_TOO_LARGE');
      }
      try {
        obj = JSON.parse(backupInput);
      } catch (e) {
        throw new Error('INVALID_BACKUP');
      }
    }

    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error('INVALID_BACKUP');
    }
    if (obj.format !== BACKUP_FORMAT || obj.backup_version !== Config_.BACKUP_VERSION) {
      throw new Error('INVALID_BACKUP');
    }
    if (!Array.isArray(obj.letters) || obj.letters.length > 5000) {
      throw new Error('INVALID_BACKUP');
    }

    var validStatuses = buildValidStatusesMap_();

    var validMetadataCount = 0;
    for (var i = 0; i < obj.letters.length; i++) {
      var entry = obj.letters[i];
      try {
        if (!entry || typeof entry !== 'object' || !entry.metadata) {
          throw new Error('INVALID_METADATA');
        }
        isValidLetterMetadata_(entry.metadata, validStatuses);
        validMetadataCount++;
        if (!allowPartial) {
          if (isBackupEntryMarkedCorrupted_(entry)) {
            throw new Error('CORRUPTED_PAYLOAD');
          }
          if (entry.encrypted_payload === null || entry.encrypted_payload === undefined) {
            throw new Error('PAYLOAD_MISSING');
          }
          var envValid = Validation_.validateEncryptedEnvelope_(entry.encrypted_payload).envelope;
          if (envValid.letter_id && envValid.letter_id !== entry.metadata.id) {
            throw new Error('ENVELOPE_MISMATCH');
          }
        }
      } catch (entryErr) {
        if (!allowPartial) {
          throw new Error('INVALID_BACKUP');
        }
      }
    }

    if (obj.letters.length > 0 && validMetadataCount === 0) {
      throw new Error('INVALID_BACKUP');
    }

    return obj;
  }

  function isBackupEntryMarkedCorrupted_(entry) {
    if (!entry || typeof entry !== 'object') return false;
    if (entry.verification_status === 'CORRUPTED') return true;
    return Boolean(String(entry.payload_error || '').trim());
  }

  function inspectTargetDrivePayload_(targetLetter) {
    var raw = '';
    try {
      raw = Storage_.readEncryptedPayload_(targetLetter.encrypted_file_id);
    } catch (readErr) {
      var msg = (readErr && readErr.message ? String(readErr.message) : String(readErr || '')).toUpperCase();
      if (
        msg.indexOf('ACCESS DENIED') !== -1 ||
        msg.indexOf('PERMISSION') !== -1 ||
        msg.indexOf('UNAUTHORIZED') !== -1 ||
        msg.indexOf('FORBIDDEN') !== -1
      ) {
        return { state: 'PERMISSION_ERROR', repairable: false, envelope: null, errorCode: 'STORAGE_PRIVACY_ERROR' };
      }
      if (msg.indexOf('FILE_MISSING') !== -1 || msg.indexOf('TRASHED') !== -1) {
        return { state: 'MISSING_TRASHED', repairable: true, envelope: null, errorCode: 'FILE_TRASHED' };
      }
      if (
        msg.indexOf('FILE_NOT_FOUND') !== -1 ||
        msg.indexOf('FILE NOT FOUND') !== -1 ||
        msg.indexOf('NO ITEM WITH THE GIVEN ID') !== -1 ||
        msg.indexOf('EMPTY_FILE_ID') !== -1 ||
        msg.indexOf('EMPTY_CONTENT') !== -1
      ) {
        return { state: 'MISSING_DELETED', repairable: true, envelope: null, errorCode: 'FILE_NOT_FOUND' };
      }
      return { state: 'TRANSIENT_READ_ERROR', repairable: false, envelope: null, errorCode: 'STORAGE_RETRYABLE' };
    }
    try {
      var env = Validation_.validateEncryptedEnvelope_(raw).envelope;
      if (env.letter_id && env.letter_id !== targetLetter.id) {
        return { state: 'CORRUPTED', repairable: true, envelope: null, errorCode: 'ENVELOPE_MISMATCH' };
      }
      if (Validation_.validateSealMode_(env.mode) !== Validation_.validateSealMode_(targetLetter.seal_mode)) {
        return { state: 'CORRUPTED', repairable: true, envelope: null, errorCode: 'ENVELOPE_MISMATCH' };
      }
      if (targetLetter.seal_mode === Config_.SEAL_MODES.UNTIL_DUE && Config_.hasSealKey_(targetLetter.id)) {
        var keyB64 = Config_.getSealKey_(targetLetter.id);
        if (!ServerCrypto_.verifyUntilDueKey_(env, keyB64, { id: targetLetter.id })) {
          return { state: 'CORRUPTED', repairable: true, envelope: null, errorCode: 'CIPHERTEXT_AUTH_FAILED' };
        }
        return { state: 'VERIFIED', repairable: false, envelope: env, errorCode: '' };
      }
      return { state: 'STRUCTURAL_ONLY', repairable: false, envelope: env, errorCode: '' };
    } catch (e) {
      return { state: 'CORRUPTED', repairable: true, envelope: null, errorCode: Validation_.sanitizeErrorCode_(e) };
    }
  }

  function findOrCreateDrivePayload_(letterId, envObj, serialized) {
    var orphanFiles = [];
    try {
      orphanFiles = Storage_.findFilesByLetterId_(letterId);
    } catch (findErr) {
      throw new Error('STORAGE_RETRYABLE');
    }
    for (var o = 0; o < orphanFiles.length; o++) {
      try {
        var oEnv = Validation_.validateEncryptedEnvelope_(orphanFiles[o].content).envelope;
        if (Validation_.areEnvelopesEquivalent_(oEnv, envObj)) {
          return { fileId: orphanFiles[o].fileId, reused: true };
        }
      } catch (ignoredOrphanParse) {
        // Ignore malformed candidate
      }
    }
    var saved = Storage_.saveEncryptedPayload_(letterId, serialized);
    return { fileId: saved.fileId, reused: false };
  }

  function normPartStateForConflict_(s, sentCnt, inFl) {
    var str = String(s || '');
    if (!str && sentCnt === 0 && inFl === 0) return 'NOT_SENT';
    return str;
  }

  function exportLetterMetadata_(letter) {
    var meta = Object.assign({}, letter);
    delete meta.restore_conflict_json;
    var conflict = Config_.getLetterRestoreConflict_(letter);
    if (!conflict) return meta;
    // A terminal observation travels as an ordinary v1 backup row, even across installations.
    if (conflict.observed_cancelled) {
      meta.status = Config_.STATUSES.CANCELLED;
      meta.cancelled_at_utc = conflict.observed_cancelled_at_utc || letter.updated_at_utc;
      meta.next_retry_at_utc = '';
      meta.in_flight_part = 0;
      meta.in_flight_attempt_id = '';
      meta.part_delivery_state = 'NOT_SENT';
      meta.review_required = false;
      meta.review_reason = '';
      meta.last_error_code = '';
    } else if (conflict.observed_complete_sent) {
      try {
        Object.assign(meta, confirmedBackupDelivery_(conflict));
      } catch (incompleteLegacyEvidence) {
        meta.restore_action = 'HOLD';
      }
    } else {
      meta.restore_action = conflict.hold_only ? 'HOLD' :
        (conflict.can_resume_remaining ? 'RESUME_REMAINING' : 'REVIEW_PART');
    }
    return meta;
  }

  function hasPendingAttempt_(m) {
    return Boolean(Number(m.in_flight_part) || m.in_flight_attempt_id ||
      m.part_delivery_state === 'IN_FLIGHT' || m.part_delivery_state === 'UNCERTAIN');
  }

  function hasConfirmedPrefix_(m) {
    return Number(m.sent_parts_count) > 0 && Number(m.sent_parts_count) < Number(m.total_parts_count) &&
      m.part_delivery_state === 'SENT' && !hasPendingAttempt_(m);
  }

  function hasReviewableAttempt_(m) {
    return Number(m.in_flight_part) === (Number(m.sent_parts_count) || 0) + 1 &&
      Number(m.in_flight_part) <= Number(m.total_parts_count) &&
      (m.part_delivery_state === 'UNCERTAIN' || m.part_delivery_state === 'IN_FLIGHT');
  }

  function importedConflict_(m) {
    if (m.status !== Config_.STATUSES.DELIVERY_UNCERTAIN) return null;
    if (m.review_reason !== 'RESTORE_STATUS_CONFLICT' && m.last_error_code !== 'RESTORE_STATUS_CONFLICT') return null;
    var resume = m.restore_action === 'RESUME_REMAINING' && hasConfirmedPrefix_(m);
    var review = m.restore_action === 'REVIEW_PART' && hasReviewableAttempt_(m);
    return {
      letter_id: m.id,
      hold_only: !resume && !review,
      can_resume_remaining: resume,
      next_part_to_send: resume ? Number(m.sent_parts_count) + 1 : 0,
      total_parts: Number(m.total_parts_count) || 0,
      backup_status: m.status,
      backup_progress: (Number(m.sent_parts_count) || 0) + '/' + (Number(m.total_parts_count) || 0)
    };
  }

  function areCompatibleDuplicate_(target, m, normPlanJson) {
    var tSent = parseInt(target.sent_parts_count, 10) || 0;
    var mSent = parseInt(m.sent_parts_count, 10) || 0;
    var tTot = parseInt(target.total_parts_count, 10) || 0;
    var mTot = parseInt(m.total_parts_count, 10) || 0;
    var tInFlight = parseInt(target.in_flight_part, 10) || 0;
    var mInFlight = parseInt(m.in_flight_part, 10) || 0;
    var tPartState = normPartStateForConflict_(target.part_delivery_state, tSent, tInFlight);
    var mPartState = normPartStateForConflict_(m.part_delivery_state, mSent, mInFlight);
    var tAttempt = String(target.in_flight_attempt_id || '');
    var mAttempt = String(m.in_flight_attempt_id || '');
    var planCompatible = (!normPlanJson || !target.delivery_plan_json || normPlanJson === target.delivery_plan_json);
    var progressSame = (
      tSent === mSent &&
      tTot === mTot &&
      tInFlight === mInFlight &&
      tPartState === mPartState &&
      tAttempt === mAttempt &&
      planCompatible
    );

    if (target.status === Config_.STATUSES.CANCELLED && m.status === Config_.STATUSES.CANCELLED) {
      return true;
    }
    if (target.status === Config_.STATUSES.SENT && m.status === Config_.STATUSES.SENT) {
      return progressSame;
    }
    var targetIsWaitOrHold = (
      target.status === Config_.STATUSES.SEALED ||
      target.status === Config_.STATUSES.RETRY_PENDING ||
      (target.status === Config_.STATUSES.DELIVERY_UNCERTAIN &&
        (!target.review_reason ||
          target.review_reason === 'RESTORED_REVIEW_REQUIRED' ||
          target.review_reason === 'RESTORED_OVERDUE_REVIEW' ||
          target.last_error_code === 'MISSING_SEAL_KEY'))
    );
    var backupIsPending = (
      m.status === Config_.STATUSES.SEALED ||
      m.status === Config_.STATUSES.RETRY_PENDING
    );
    if (targetIsWaitOrHold && backupIsPending) {
      return progressSame && mInFlight === 0 && mAttempt === '';
    }
    if (target.status === Config_.STATUSES.DELIVERY_UNCERTAIN && m.status === Config_.STATUSES.DELIVERY_UNCERTAIN) {
      return progressSame && String(target.review_reason || '') === String(m.review_reason || '');
    }
    return false;
  }

  function importBackup_(backupInput, options) {
    var opts = options || {};
    var backup = validateBackupPayload_(backupInput, opts);

    var lock = LockService.getScriptLock();
    if (!lock.tryLock(15000)) {
      throw new Error('LOCK_BUSY');
    }

    try {
      var existing = Database_.listLetters_();
      var existingMap = {};
      for (var e = 0; e < existing.length; e++) {
        existingMap[existing[e].id] = existing[e];
      }

      var validStatuses = buildValidStatusesMap_();
      var nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
      var nowIso = new Date(nowMs).toISOString();
      var restoredCount = 0;
      var skippedDuplicates = 0;
      var repairedPayloadsCount = 0;
      var repairedLetterIds = [];
      var statusConflictsCount = 0;
      var statusConflicts = [];
      var preservedNonSendable = 0;
      var heldForReviewCount = 0;
      var restoredLogsCount = 0;
      var logWarningsCount = 0;
      var skippedMissingPayloads = [];
      var skippedCorruptedPayloads = [];
      var transientReadErrors = [];
      var missingKeyLetterIds = [];

      for (var i = 0; i < backup.letters.length; i++) {
        var entry = backup.letters[i];
        if (!entry || typeof entry !== 'object' || !entry.metadata) {
          var invalidEntryErr = { letter_id: '', error_code: 'INVALID_METADATA' };
          skippedMissingPayloads.push(invalidEntryErr);
          skippedCorruptedPayloads.push(invalidEntryErr);
          continue;
        }
        var m = entry.metadata;
        var normCreatedUtc = '';
        var normMetaSched = '';
        var normLastAttemptUtc = '';
        var normSentAtUtc = '';
        var normCancelledAtUtc = '';
        var normNextRetryInput = '';
        var normPlanJson = '';

        try {
          isValidLetterMetadata_(m, validStatuses);
          normCreatedUtc = Validation_.validateIsoUtc_(String(m.created_at_utc));
          normMetaSched = Validation_.validateIsoUtc_(String(m.scheduled_at_utc));
          normLastAttemptUtc = m.last_attempt_at_utc ? Validation_.validateIsoUtc_(String(m.last_attempt_at_utc)) : '';
          normSentAtUtc = m.sent_at_utc ? Validation_.validateIsoUtc_(String(m.sent_at_utc)) : '';
          normCancelledAtUtc = m.cancelled_at_utc ? Validation_.validateIsoUtc_(String(m.cancelled_at_utc)) : '';
          normNextRetryInput = m.next_retry_at_utc ? Validation_.validateIsoUtc_(String(m.next_retry_at_utc)) : '';
          if (m.delivery_plan_json) {
            normPlanJson = JSON.stringify(Validation_.validateDeliveryPlanJson_(m.delivery_plan_json));
          }
        } catch (metaErr) {
          var metaCode = (metaErr && metaErr.message === 'INVALID_METADATA')
            ? 'INVALID_METADATA'
            : Validation_.sanitizeErrorCode_(metaErr);
          var invalidMetaErr = { letter_id: String((m && m.id) || ''), error_code: metaCode };
          skippedMissingPayloads.push(invalidMetaErr);
          skippedCorruptedPayloads.push(invalidMetaErr);
          continue;
        }

        var entryHasPayload = (entry.encrypted_payload !== null && entry.encrypted_payload !== undefined);
        var entryMarkedCorrupted = isBackupEntryMarkedCorrupted_(entry);
        var validatedEnv = null;
        var envObj = null;
        var payloadErrCode = '';
        var payloadWasCorrupted = false;

        if (!entryHasPayload) {
          payloadErrCode = String(entry.payload_error || 'PAYLOAD_MISSING');
        } else if (entryMarkedCorrupted) {
          payloadErrCode = String(entry.payload_error || 'CIPHERTEXT_AUTH_FAILED');
          payloadWasCorrupted = true;
        } else {
          try {
            validatedEnv = Validation_.validateEncryptedEnvelope_(entry.encrypted_payload);
            if (validatedEnv.envelope.letter_id && validatedEnv.envelope.letter_id !== m.id) {
              throw new Error('ENVELOPE_MISMATCH');
            }
            if (Validation_.validateSealMode_(validatedEnv.envelope.mode) !== Validation_.validateSealMode_(m.seal_mode)) {
              throw new Error('ENVELOPE_MISMATCH');
            }
            envObj = validatedEnv.envelope;
          } catch (envErr) {
            payloadErrCode = Validation_.sanitizeErrorCode_(envErr);
            payloadWasCorrupted = true;
          }
        }

        var sealMode = envObj
          ? (envObj.mode === Config_.SEAL_MODES.UNTIL_DUE ? Config_.SEAL_MODES.UNTIL_DUE : Validation_.validateSealMode_(m.seal_mode))
          : Validation_.validateSealMode_(m.seal_mode);
        var incomingConflict = importedConflict_(m);

        // Handle same-ID collision on target BEFORE skipping missing/corrupted payloads so status conflicts still protect pending letters
        if (existingMap[m.id]) {
          var target = existingMap[m.id];
          var handledSpecial = false;

          if (envObj && validatedEnv) {
            var targetInspect = inspectTargetDrivePayload_(target);
            if (targetInspect.state === 'TRANSIENT_READ_ERROR' || targetInspect.state === 'PERMISSION_ERROR') {
              transientReadErrors.push({ letter_id: m.id, state: targetInspect.state, error_code: targetInspect.errorCode });
              handledSpecial = true;
            } else if (
              targetInspect.repairable ||
              (targetInspect.state === 'STRUCTURAL_ONLY' && entry.verification_status === 'VERIFIED' &&
                !Validation_.areEnvelopesEquivalent_(targetInspect.envelope, envObj))
            ) {
              var keyMatchesRepair = true;
              if (target.seal_mode === Config_.SEAL_MODES.UNTIL_DUE && Config_.hasSealKey_(target.id)) {
                try {
                  keyMatchesRepair = ServerCrypto_.verifyUntilDueKey_(envObj, Config_.getSealKey_(target.id), { id: target.id });
                } catch (kErr) {
                  keyMatchesRepair = false;
                }
              }
              if (keyMatchesRepair && Validation_.validateSealMode_(target.seal_mode) === sealMode) {
                try {
                  var repairedFile = findOrCreateDrivePayload_(m.id, envObj, validatedEnv.serialized);
                  target = Database_.updateLetter_(target.id, {
                    encrypted_file_id: repairedFile.fileId,
                    updated_at_utc: nowIso
                  });
                  existingMap[m.id] = target;
                  repairedPayloadsCount++;
                  repairedLetterIds.push(m.id);
                  handledSpecial = true;
                  if (!safeAppendBackupLog_({
                    letter_id: m.id,
                    event_type: 'BACKUP_REPAIRED_PAYLOAD',
                    timestamp_utc: nowIso,
                    attempt_number: target.attempt_count || 0,
                    sanitized_error_code: targetInspect.errorCode || ''
                  })) {
                    logWarningsCount++;
                  }
                } catch (repairFindErr) {
                  transientReadErrors.push({
                    letter_id: m.id,
                    state: 'TRANSIENT_READ_ERROR',
                    error_code: Validation_.sanitizeErrorCode_(repairFindErr)
                  });
                  handledSpecial = true;
                }
              }
            }
          }

          var prevConflict = Config_.getLetterRestoreConflict_(target);
          var incomingComplete = hasCompleteDeliveryEvidence_(m);
          var targetComplete = hasCompleteDeliveryEvidence_(target);
          var protectCompleteSentTarget = (
            targetComplete &&
            m.status !== Config_.STATUSES.CANCELLED &&
            (!normPlanJson || !target.delivery_plan_json || normPlanJson === target.delivery_plan_json) &&
            (parseInt(m.sent_parts_count, 10) || 0) <= (parseInt(target.sent_parts_count, 10) || 0)
          );

          if (target.status === Config_.STATUSES.CANCELLED && target.seal_mode === Config_.SEAL_MODES.UNTIL_DUE) {
            Config_.deleteSealKey_(target.id);
          }

          var targetAllowsConflictCheck = (
            target.status !== Config_.STATUSES.CANCELLED &&
            !protectCompleteSentTarget
          );
          var knownTerminal = prevConflict && (prevConflict.observed_cancelled ||
            (prevConflict.observed_complete_sent && m.status !== Config_.STATUSES.CANCELLED));
          if (knownTerminal && incomingComplete && !prevConflict.observed_cancelled) {
            // A legacy conflict may have retained partial counters from an older snapshot.
            try { confirmedBackupDelivery_(prevConflict); } catch (incompleteStoredEvidence) { knownTerminal = false; }
          }
          var duplicate = areCompatibleDuplicate_(target, m, normPlanJson);
          if (incomingComplete && !targetComplete) duplicate = false;
          if (incomingConflict && (!prevConflict || incomingConflict.hold_only !== Boolean(prevConflict.hold_only))) duplicate = false;
          if (targetAllowsConflictCheck && !knownTerminal && !duplicate) {
            var mSentParts = parseInt(m.sent_parts_count, 10) || 0;
            var tSentParts = parseInt(target.sent_parts_count, 10) || 0;
            var mTotParts = parseInt(m.total_parts_count, 10) || 0;
            var tTotParts = parseInt(target.total_parts_count, 10) || 0;
            var mInFlight = parseInt(m.in_flight_part, 10) || 0;
            var observedCancelled = m.status === Config_.STATUSES.CANCELLED;
            var completed = incomingComplete ? m : (targetComplete ? target : null);

            var conflictPatch = {
              status: Config_.STATUSES.DELIVERY_UNCERTAIN,
              next_retry_at_utc: '',
              review_required: true,
              review_reason: 'RESTORE_STATUS_CONFLICT',
              last_error_code: 'RESTORE_STATUS_CONFLICT',
              updated_at_utc: nowIso
            };
            var plansAgree = (!mTotParts || !tTotParts || mTotParts === tTotParts) &&
              (!normPlanJson || !target.delivery_plan_json || normPlanJson === target.delivery_plan_json);
            var holdOnly = !plansAgree || Boolean(prevConflict && prevConflict.hold_only) ||
              Boolean(incomingConflict && incomingConflict.hold_only) ||
              m.status === Config_.STATUSES.SENT || target.status === Config_.STATUSES.SENT;
            var targetAttempt = hasPendingAttempt_(target);
            var incomingAttempt = hasPendingAttempt_(m);
            if ((incomingAttempt && !hasReviewableAttempt_(m)) || (targetAttempt && !hasReviewableAttempt_(target))) holdOnly = true;
            if (targetAttempt && incomingAttempt && mInFlight === Number(target.in_flight_part) &&
                m.in_flight_attempt_id !== target.in_flight_attempt_id) holdOnly = true;
            if (!observedCancelled && !completed && !holdOnly && mSentParts >= tSentParts &&
                (hasReviewableAttempt_(m) || (mSentParts > tSentParts && hasConfirmedPrefix_(m)))) {
              conflictPatch.sent_parts_count = mSentParts;
              conflictPatch.total_parts_count = mTotParts;
              conflictPatch.in_flight_part = mInFlight;
              conflictPatch.part_delivery_state = mInFlight ? 'UNCERTAIN' : 'SENT';
              conflictPatch.in_flight_attempt_id = mInFlight ? (m.in_flight_attempt_id || Validation_.generateId_('att_')) : '';
              if (normPlanJson) {
                conflictPatch.delivery_plan_json = normPlanJson;
              }
            } else if (!observedCancelled && !completed && target.part_delivery_state === 'IN_FLIGHT' &&
                       Number(target.in_flight_part) > 0) {
              conflictPatch.in_flight_part = Number(target.in_flight_part);
              conflictPatch.total_parts_count = Math.max(tTotParts, Number(target.in_flight_part));
              conflictPatch.part_delivery_state = 'UNCERTAIN';
              conflictPatch.in_flight_attempt_id = String(target.in_flight_attempt_id || '') || Validation_.generateId_('att_');
              if (!target.delivery_plan_json && normPlanJson) {
                conflictPatch.delivery_plan_json = normPlanJson;
              }
            }
            var effective = Object.assign({}, target, conflictPatch);
            if (!completed && !observedCancelled && mSentParts > Number(effective.sent_parts_count)) holdOnly = true;
            var canResumeRemaining = !observedCancelled && !completed && !holdOnly && hasConfirmedPrefix_(effective);
            var prevTargetStatus = target.status;
            conflictPatch.restore_conflict_json = JSON.stringify({
              letter_id: m.id,
              observed_cancelled: observedCancelled,
              observed_cancelled_at_utc: normCancelledAtUtc,
              observed_complete_sent: Boolean(completed),
              observed_sent_at_utc: completed ? completed.sent_at_utc : '',
              observed_sent_parts: completed ? Number(completed.sent_parts_count) : 0,
              observed_total_parts: completed ? Number(completed.total_parts_count) : 0,
              observed_plan_json: completed ? (completed.delivery_plan_json || '') : '',
              hold_only: !observedCancelled && !completed && holdOnly,
              target_status: prevTargetStatus,
              backup_status: m.status,
              target_progress: tSentParts + '/' + tTotParts,
              backup_progress: mSentParts + '/' + mTotParts,
              can_resume_remaining: canResumeRemaining,
              next_part_to_send: canResumeRemaining ? (Number(effective.sent_parts_count) + 1) : 0,
              total_parts: Number(effective.total_parts_count) || 0,
              updated_at_utc: nowIso
            });
            target = Database_.updateLetter_(target.id, conflictPatch);
            existingMap[m.id] = target;
            statusConflictsCount++;
            statusConflicts.push({
              letter_id: m.id,
              target_status: prevTargetStatus,
              backup_status: m.status,
              target_progress: tSentParts + '/' + tTotParts,
              backup_progress: mSentParts + '/' + mTotParts,
              reason: 'RESTORE_STATUS_CONFLICT'
            });
            heldForReviewCount++;
            handledSpecial = true;
            if (!safeAppendBackupLog_({
              letter_id: m.id,
              event_type: 'BACKUP_STATUS_CONFLICT',
              timestamp_utc: nowIso,
              attempt_number: target.attempt_count || 0,
              sanitized_error_code: 'RESTORE_STATUS_CONFLICT'
            })) {
              logWarningsCount++;
            }
          }

          if (!envObj) {
            var colSkipErr = { letter_id: m.id, error_code: payloadErrCode || 'PAYLOAD_MISSING' };
            skippedMissingPayloads.push(colSkipErr);
            if (payloadWasCorrupted) {
              skippedCorruptedPayloads.push(colSkipErr);
            }
          } else if (!handledSpecial) {
            skippedDuplicates++;
          }
          continue;
        }

        if (!envObj || !validatedEnv) {
          // Empty Vault tombstone: preserve CANCELLED or SENT history even when Drive payload is missing
          if (m.status === Config_.STATUSES.CANCELLED || m.status === Config_.STATUSES.SENT ||
              Number(m.sent_parts_count) > 0 || hasPendingAttempt_(m) || incomingConflict) {
            var terminalRow = m.status === Config_.STATUSES.CANCELLED || m.status === Config_.STATUSES.SENT;
            var tombRec = '';
            if (m.recipient_email) {
              try {
                tombRec = Validation_.validateEmail_(String(m.recipient_email));
              } catch (ignoredTombRec) {
                tombRec = '';
              }
            }
            var tombSent = parseInt(m.sent_parts_count, 10) || 0;
            var tombTot = parseInt(m.total_parts_count, 10) || 0;
            var tombPartState = String(m.part_delivery_state || '');
            var tombAttemptId = String(m.in_flight_attempt_id || '');
            var tombConflict = incomingConflict;
            if (!terminalRow && !tombConflict) {
              var reviewPart = hasReviewableAttempt_(m);
              var resumePrefix = hasConfirmedPrefix_(m) && !m.review_required &&
                (m.status === Config_.STATUSES.RETRY_PENDING || m.status === Config_.STATUSES.SEALED);
              tombConflict = {
                letter_id: m.id,
                hold_only: !resumePrefix && !reviewPart,
                can_resume_remaining: resumePrefix,
                next_part_to_send: resumePrefix ? tombSent + 1 : 0,
                total_parts: tombTot
              };
              if (reviewPart) {
                tombPartState = 'UNCERTAIN';
                tombAttemptId = tombAttemptId || Validation_.generateId_('att_');
              }
            }
            var tombRow = Database_.createLetter_({
              id: m.id,
              schema_version: Config_.SCHEMA_VERSION,
              created_at_utc: normCreatedUtc,
              scheduled_at_utc: normMetaSched,
              encrypted_file_id: '',
              status: terminalRow ? m.status : Config_.STATUSES.DELIVERY_UNCERTAIN,
              attempt_count: parseInt(m.attempt_count, 10) || 0,
              next_retry_at_utc: '',
              last_attempt_at_utc: normLastAttemptUtc,
              sent_at_utc: normSentAtUtc,
              last_error_code: m.last_error_code || '',
              cancelled_at_utc: normCancelledAtUtc,
              updated_at_utc: nowIso,
              seal_mode: sealMode,
              recipient_email: tombRec,
              review_required: terminalRow ? Boolean(m.review_required) : true,
              review_reason: terminalRow ? String(m.review_reason || '') : 'RESTORE_STATUS_CONFLICT',
              sent_parts_count: tombSent,
              total_parts_count: tombTot,
              in_flight_part: Number(m.in_flight_part) || 0,
              part_delivery_state: tombPartState,
              in_flight_attempt_id: tombAttemptId,
              delivery_plan_json: normPlanJson,
              restore_conflict_json: tombConflict ? JSON.stringify(tombConflict) : ''
            });
            existingMap[m.id] = tombRow;
          }
          var skipErr = { letter_id: m.id, error_code: payloadErrCode || 'PAYLOAD_MISSING' };
          skippedMissingPayloads.push(skipErr);
          if (payloadWasCorrupted) {
            skippedCorruptedPayloads.push(skipErr);
          }
          continue;
        }

        // Determine pinned recipient & detect any metadata/envelope drift
        var metaRec = '';
        var recipientMismatch = false;
        if (m.recipient_email) {
          try {
            metaRec = Validation_.validateEmail_(String(m.recipient_email));
          } catch (recValidErr) {
            recipientMismatch = true;
          }
        }
        var pinnedRecipient = metaRec;
        var scheduleMismatch = false;
        if (sealMode === Config_.SEAL_MODES.UNTIL_DUE && envObj.format_version === Config_.ENVELOPE_FORMAT_VERSION_V2) {
          var envRec = Auth_.normalizeEmail_(envObj.recipient_email || '');
          if (metaRec && metaRec !== envRec) {
            recipientMismatch = true;
          }
          pinnedRecipient = envRec;
          if (envObj.scheduled_at_utc) {
            var normEnvSched = Validation_.validateIsoUtc_(envObj.scheduled_at_utc);
            if (normEnvSched !== normMetaSched) {
              scheduleMismatch = true;
            }
          }
        }

        var saved = null;
        try {
          saved = findOrCreateDrivePayload_(m.id, envObj, validatedEnv.serialized);
        } catch (findCreateErr) {
          var driveErrCode = Validation_.sanitizeErrorCode_(findCreateErr);
          if (m.status === Config_.STATUSES.CANCELLED || m.status === Config_.STATUSES.SENT ||
              Number(m.sent_parts_count) > 0 || hasPendingAttempt_(m) || incomingConflict) {
            var errTerminalRow = m.status === Config_.STATUSES.CANCELLED || m.status === Config_.STATUSES.SENT;
            var errSent = parseInt(m.sent_parts_count, 10) || 0;
            var errTot = parseInt(m.total_parts_count, 10) || 0;
            var errPartState = String(m.part_delivery_state || '');
            var errAttemptId = String(m.in_flight_attempt_id || '');
            var errConflict = incomingConflict;
            if (!errTerminalRow && !errConflict) {
              var errReviewPart = hasReviewableAttempt_(m);
              var errResumePrefix = hasConfirmedPrefix_(m) && !m.review_required &&
                (m.status === Config_.STATUSES.RETRY_PENDING || m.status === Config_.STATUSES.SEALED);
              errConflict = {
                letter_id: m.id,
                hold_only: !errResumePrefix && !errReviewPart,
                can_resume_remaining: errResumePrefix,
                next_part_to_send: errResumePrefix ? errSent + 1 : 0,
                total_parts: errTot
              };
              if (errReviewPart) {
                errPartState = 'UNCERTAIN';
                errAttemptId = errAttemptId || Validation_.generateId_('att_');
              }
            }
            var errTombRow = Database_.createLetter_({
              id: m.id,
              schema_version: Config_.SCHEMA_VERSION,
              created_at_utc: normCreatedUtc,
              scheduled_at_utc: normMetaSched,
              encrypted_file_id: '',
              status: errTerminalRow ? m.status : Config_.STATUSES.DELIVERY_UNCERTAIN,
              attempt_count: parseInt(m.attempt_count, 10) || 0,
              next_retry_at_utc: '',
              last_attempt_at_utc: normLastAttemptUtc,
              sent_at_utc: normSentAtUtc,
              last_error_code: driveErrCode,
              cancelled_at_utc: normCancelledAtUtc,
              updated_at_utc: nowIso,
              seal_mode: sealMode,
              recipient_email: pinnedRecipient,
              review_required: errTerminalRow ? Boolean(m.review_required) : true,
              review_reason: errTerminalRow ? String(m.review_reason || '') : 'RESTORE_STATUS_CONFLICT',
              sent_parts_count: errSent,
              total_parts_count: errTot,
              in_flight_part: Number(m.in_flight_part) || 0,
              part_delivery_state: errPartState,
              in_flight_attempt_id: errAttemptId,
              delivery_plan_json: normPlanJson,
              restore_conflict_json: errConflict ? JSON.stringify(errConflict) : ''
            });
            existingMap[m.id] = errTombRow;
            if (m.status === Config_.STATUSES.CANCELLED && sealMode === Config_.SEAL_MODES.UNTIL_DUE) {
              Config_.deleteSealKey_(m.id);
            }
            preservedNonSendable++;
            transientReadErrors.push({
              letter_id: m.id,
              state: 'TRANSIENT_WRITE_ERROR',
              error_code: driveErrCode,
              history_preserved: true
            });
          } else {
            transientReadErrors.push({
              letter_id: m.id,
              state: 'TRANSIENT_READ_ERROR',
              error_code: driveErrCode
            });
          }
          continue;
        }

        var restoredStatus = m.status;
        var nextRetry = '';
        var lastError = m.last_error_code || '';
        var reviewRequired = Boolean(m.review_required);
        var reviewReason = String(m.review_reason || '');
        var inFlightPart = parseInt(m.in_flight_part, 10) || 0;
        var partDeliveryState = String(m.part_delivery_state || '');
        var inFlightAttemptId = String(m.in_flight_attempt_id || '');
        var logEventType = 'BACKUP_RESTORED';

        if (m.status === Config_.STATUSES.SENT) {
          restoredStatus = Config_.STATUSES.SENT;
          nextRetry = '';
          preservedNonSendable++;
        } else if (m.status === Config_.STATUSES.CANCELLED) {
          restoredStatus = Config_.STATUSES.CANCELLED;
          nextRetry = '';
          reviewRequired = false;
          reviewReason = '';
          inFlightPart = 0;
          inFlightAttemptId = '';
          preservedNonSendable++;
        } else if (m.status === Config_.STATUSES.DELIVERY_UNCERTAIN) {
          restoredStatus = Config_.STATUSES.DELIVERY_UNCERTAIN;
          nextRetry = '';
          reviewRequired = true;
          if (!reviewReason) {
            reviewReason = (lastError && lastError !== 'MISSING_SEAL_KEY') ? lastError : 'RESTORED_REVIEW_REQUIRED';
          }
          if (partDeliveryState === 'UNCERTAIN' && inFlightPart > 0 && !inFlightAttemptId) {
            inFlightAttemptId = Validation_.generateId_('att_');
          }
          if (sealMode === Config_.SEAL_MODES.UNTIL_DUE && !Config_.hasSealKey_(m.id)) {
            lastError = 'MISSING_SEAL_KEY';
            missingKeyLetterIds.push(m.id);
          }
          preservedNonSendable++;
        } else if (m.status === Config_.STATUSES.SENDING) {
          restoredStatus = Config_.STATUSES.DELIVERY_UNCERTAIN;
          nextRetry = '';
          reviewRequired = true;
          reviewReason = 'RESTORED_FROM_SENDING';
          lastError = 'RESTORED_FROM_SENDING';
          if (partDeliveryState === 'IN_FLIGHT' && inFlightPart > 0) {
            partDeliveryState = 'UNCERTAIN';
            inFlightAttemptId = inFlightAttemptId || Validation_.generateId_('att_');
          } else {
            inFlightPart = 0;
            partDeliveryState = (parseInt(m.sent_parts_count, 10) || 0) > 0 ? 'SENT' : 'NOT_SENT';
            inFlightAttemptId = '';
          }
          preservedNonSendable++;
        } else if (m.status === Config_.STATUSES.FAILED) {
          restoredStatus = Config_.STATUSES.FAILED;
          nextRetry = '';
          if (sealMode === Config_.SEAL_MODES.UNTIL_DUE && !Config_.hasSealKey_(m.id)) {
            missingKeyLetterIds.push(m.id);
          }
          preservedNonSendable++;
        } else {
          var scheduledMs = Date.parse(normMetaSched);
          var isOverdue = !isNaN(scheduledMs) && scheduledMs <= nowMs;
          var holdAllPending = opts.holdAllPendingForReview !== false;
          var needsReview = reviewRequired || isOverdue || holdAllPending || recipientMismatch || scheduleMismatch;
          var computedReason = scheduleMismatch
            ? 'SCHEDULE_MISMATCH'
            : (recipientMismatch
                ? 'RECIPIENT_MISMATCH'
                : (reviewReason || (isOverdue ? 'RESTORED_OVERDUE_REVIEW' : (holdAllPending ? 'RESTORED_REVIEW_REQUIRED' : ''))));

          if (sealMode === Config_.SEAL_MODES.UNTIL_DUE && !Config_.hasSealKey_(m.id)) {
            restoredStatus = Config_.STATUSES.DELIVERY_UNCERTAIN;
            nextRetry = '';
            lastError = 'MISSING_SEAL_KEY';
            reviewRequired = needsReview;
            reviewReason = needsReview ? computedReason : '';
            logEventType = 'BACKUP_RESTORED_MISSING_KEY';
            missingKeyLetterIds.push(m.id);
            if (needsReview) {
              heldForReviewCount++;
            } else {
              preservedNonSendable++;
            }
          } else if (needsReview) {
            restoredStatus = Config_.STATUSES.DELIVERY_UNCERTAIN;
            nextRetry = '';
            reviewRequired = true;
            reviewReason = computedReason;
            lastError = computedReason;
            logEventType = 'BACKUP_RESTORED_HOLD_REVIEW';
            heldForReviewCount++;
          } else if (m.status === Config_.STATUSES.RETRY_PENDING) {
            restoredStatus = Config_.STATUSES.RETRY_PENDING;
            reviewRequired = false;
            reviewReason = '';
            nextRetry = normNextRetryInput || nowIso;
          } else {
            restoredStatus = Config_.STATUSES.SEALED;
            reviewRequired = false;
            reviewReason = '';
            nextRetry = '';
          }
        }

        var createdRow = null;
        var rowRecordPayload = {
          id: m.id,
          schema_version: Config_.SCHEMA_VERSION,
          created_at_utc: normCreatedUtc,
          scheduled_at_utc: normMetaSched,
          encrypted_file_id: saved.fileId,
          status: restoredStatus,
          attempt_count: parseInt(m.attempt_count, 10) || 0,
          next_retry_at_utc: nextRetry,
          last_attempt_at_utc: normLastAttemptUtc,
          sent_at_utc: normSentAtUtc,
          last_error_code: lastError,
          cancelled_at_utc: normCancelledAtUtc,
          updated_at_utc: nowIso,
          seal_mode: sealMode,
          recipient_email: pinnedRecipient,
          review_required: reviewRequired,
          review_reason: reviewReason,
          sent_parts_count: parseInt(m.sent_parts_count, 10) || 0,
          total_parts_count: parseInt(m.total_parts_count, 10) || 0,
          in_flight_part: inFlightPart,
          part_delivery_state: partDeliveryState,
          in_flight_attempt_id: inFlightAttemptId,
          delivery_plan_json: normPlanJson,
          restore_conflict_json: incomingConflict ? JSON.stringify(incomingConflict) : ''
        };
        try {
          createdRow = Database_.createLetter_(rowRecordPayload);
        } catch (createRowErr) {
          var checkCommittedRow = null;
          try {
            checkCommittedRow = Database_.getLetterById_(m.id);
          } catch (ignoredGetErr) {
            checkCommittedRow = null;
          }
          if (checkCommittedRow && checkCommittedRow.encrypted_file_id === saved.fileId) {
            createdRow = checkCommittedRow;
          } else {
            throw createRowErr;
          }
        }

        if (!safeAppendBackupLog_({
          letter_id: m.id,
          event_type: logEventType,
          timestamp_utc: nowIso,
          attempt_number: parseInt(m.attempt_count, 10) || 0,
          sanitized_error_code: restoredStatus === Config_.STATUSES.DELIVERY_UNCERTAIN ? lastError : ''
        })) {
          logWarningsCount++;
        }

        existingMap[m.id] = createdRow;
        restoredCount++;
      }

      // Restore delivery logs deduplicated by event_id across full history
      if (Array.isArray(backup.delivery_logs)) {
        var seenEventIds = Database_.getAllDeliveryLogEventIds_();
        for (var l = 0; l < backup.delivery_logs.length; l++) {
          var logItem = backup.delivery_logs[l];
          if (!logItem || typeof logItem !== 'object') continue;
          var evtId = String(logItem.event_id || '').trim();
          var evtType = String(logItem.event_type || '').trim();
          var evtTs = '';
          try {
            evtTs = Validation_.validateIsoUtc_(String(logItem.timestamp_utc || ''));
          } catch (tsErr) {
            continue;
          }
          if (!evtId || !evtType || seenEventIds[evtId]) continue;
          seenEventIds[evtId] = true;
          if (safeAppendBackupLog_({
            event_id: evtId,
            letter_id: String(logItem.letter_id || ''),
            event_type: evtType,
            timestamp_utc: evtTs,
            attempt_number: parseInt(logItem.attempt_number, 10) || 0,
            sanitized_error_code: String(logItem.sanitized_error_code || '')
          })) {
            restoredLogsCount++;
          } else {
            logWarningsCount++;
          }
        }
      }

      var configRestored = false;
      var configRestoreError = '';
      if (opts.restoreConfig && backup.config && typeof backup.config === 'object') {
        var configToWrite = {};
        var attemptedConfigWrite = false;
        try {
          if (backup.config.timezone) {
            configToWrite[Config_.PROP_KEYS.TIMEZONE] = Validation_.validateTimezone_(backup.config.timezone);
          }
          if (backup.config.language) {
            configToWrite[Config_.PROP_KEYS.LANGUAGE] = Validation_.validateLanguage_(backup.config.language);
          }
          if (backup.config.recipient_email) {
            configToWrite[Config_.PROP_KEYS.RECIPIENT_EMAIL] = Validation_.validateEmail_(backup.config.recipient_email);
          }
          if (Object.keys(configToWrite).length > 0) {
            attemptedConfigWrite = true;
            Config_.setPropsBatch_(configToWrite);
          }
          configRestored = true;
        } catch (cfgErr) {
          // Verify whether a batch write succeeded before a lost response
          var allMatched = false;
          if (attemptedConfigWrite) {
            try {
              var curCfg = Config_.getSettings_();
              allMatched = true;
              if (configToWrite[Config_.PROP_KEYS.TIMEZONE] && curCfg.timezone !== configToWrite[Config_.PROP_KEYS.TIMEZONE]) {
                allMatched = false;
              }
              if (configToWrite[Config_.PROP_KEYS.LANGUAGE] && curCfg.language !== configToWrite[Config_.PROP_KEYS.LANGUAGE]) {
                allMatched = false;
              }
              if (
                configToWrite[Config_.PROP_KEYS.RECIPIENT_EMAIL] &&
                String(curCfg.recipientEmail || '').trim().toLowerCase() !== String(configToWrite[Config_.PROP_KEYS.RECIPIENT_EMAIL] || '').trim().toLowerCase()
              ) {
                allMatched = false;
              }
            } catch (ignoredCheckCfg) {
              allMatched = false;
            }
          }
          if (allMatched) {
            configRestored = true;
          } else {
            configRestored = false;
            configRestoreError = Validation_.sanitizeErrorCode_(cfgErr);
          }
        }
      }

      return {
        ok: true,
        configRestored: configRestored,
        configRestoreError: configRestoreError,
        logWarning: logWarningsCount > 0,
        logWarningsCount: logWarningsCount,
        restoredCount: restoredCount,
        skippedDuplicates: skippedDuplicates,
        repairedPayloadsCount: repairedPayloadsCount,
        repairedLetterIds: repairedLetterIds,
        statusConflictsCount: statusConflictsCount,
        statusConflicts: statusConflicts,
        preservedNonSendable: preservedNonSendable,
        heldForReviewCount: heldForReviewCount,
        restoredLogsCount: restoredLogsCount,
        skippedMissingPayloads: skippedMissingPayloads,
        skippedCorruptedPayloads: skippedCorruptedPayloads,
        transientReadErrors: transientReadErrors,
        missingKeyLetterIds: missingKeyLetterIds
      };
    } finally {
      try {
        lock.releaseLock();
      } catch (e) {
        // Ignore
      }
    }
  }

  return {
    BACKUP_FORMAT: BACKUP_FORMAT,
    exportBackup_: exportBackup_,
    validateBackupPayload_: validateBackupPayload_,
    importBackup_: importBackup_
  };
})();
