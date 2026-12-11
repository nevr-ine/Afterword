/**
 * Afterword — Public Web App Entrypoints & google.script.run API Facade
 *
 * Every public function exposed to the client enforces strict owner-only authentication,
 * validates all inputs server-side, and returns plain JSON-safe objects.
 */

var ALLOWED_INCLUDES_ = {
  Styles: true,
  Locales: true,
  Crypto: true,
  Components: true,
  App: true
};

/**
 * Serves the Afterword Web App HTML UI exclusively to the authenticated owner.
 */
function doGet() {
  Auth_.requireOwner_();
  var template = HtmlService.createTemplateFromFile('Index');
  return template.evaluate()
    .setTitle('Afterword — A Private Letter to Your Future Self')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.DEFAULT);
}

/**
 * Safely includes allowlisted HTML partials into Index.html.
 */
function include(filename) {
  if (!ALLOWED_INCLUDES_[filename]) {
    throw new Error('FORBIDDEN_INCLUDE');
  }
  return HtmlService.createHtmlOutputFromFile(filename).getContent();
}

/**
 * Time-driven trigger entrypoint executed on Google infrastructure.
 */
function runScheduledDelivery() {
  Auth_.requireTriggerOrOwner_();
  return Scheduler_.processDueLetters_({ rethrowOnFatal: true, source: 'TRIGGER' });
}

/**
 * Manual or automated one-time setup entrypoint.
 */
function initializeAfterword() {
  var ownerEmail = Auth_.requireOwner_();
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) {
    throw new Error('LOCK_BUSY');
  }
  try {
    Config_.setProp_(Config_.PROP_KEYS.OWNER_EMAIL, ownerEmail);
    var folderId = Storage_.init_();
    var spreadsheetId = Database_.init_(folderId);

    if (!Config_.getProp_(Config_.PROP_KEYS.RECIPIENT_EMAIL, '')) {
      Config_.setProp_(Config_.PROP_KEYS.RECIPIENT_EMAIL, ownerEmail);
    }
    if (!Config_.getProp_(Config_.PROP_KEYS.TIMEZONE, '')) {
      Config_.setProp_(Config_.PROP_KEYS.TIMEZONE, Config_.DEFAULT_TIMEZONE);
    }
    if (!Config_.getProp_(Config_.PROP_KEYS.LANGUAGE, '')) {
      Config_.setProp_(Config_.PROP_KEYS.LANGUAGE, Config_.DEFAULT_LANGUAGE);
    }
    if (!Config_.getProp_(Config_.PROP_KEYS.SCHEDULER_INTERVAL, '')) {
      Config_.setProp_(Config_.PROP_KEYS.SCHEDULER_INTERVAL, String(Config_.DEFAULT_SCHEDULER_INTERVAL_MINUTES));
    }

    return {
      ok: true,
      ownerEmail: ownerEmail,
      driveFolderId: folderId,
      spreadsheetId: spreadsheetId
    };
  } finally {
    try {
      lock.releaseLock();
    } catch (e) {
      // Ignore
    }
  }
}

function wrapApi_(fn) {
  try {
    return fn();
  } catch (err) {
    var code = Validation_.sanitizeErrorCode_(err);
    throw new Error(code);
  }
}

function ensureInitializedForOwner_() {
  if (!Config_.isInitialized_()) {
    initializeAfterword();
  }
}

function tryAppendLog_(entry) {
  try {
    Database_.appendDeliveryLog_(entry);
    return { logWarning: false, logErrorCode: '' };
  } catch (err) {
    return { logWarning: true, logErrorCode: Validation_.sanitizeErrorCode_(err) };
  }
}

function computeLetterStateToken_(letter) {
  if (!letter || typeof letter !== 'object') return '';
  var rc = letter.restore_conflict !== undefined
    ? letter.restore_conflict
    : Config_.getLetterRestoreConflict_(letter);
  var rcFp = rc
    ? [
        rc.observed_cancelled ? '1' : '0',
        rc.observed_complete_sent ? '1' : '0',
        rc.can_resume_remaining ? '1' : '0',
        rc.hold_only ? '1' : '0',
        String(rc.observed_sent_at_utc || ''),
        String(rc.observed_total_parts || 0),
        String(rc.backup_status || ''),
        String(rc.backup_progress || '')
      ].join(':')
    : '';
  return [
    String(letter.status || ''),
    String(letter.updated_at_utc || ''),
    String(parseInt(letter.sent_parts_count, 10) || 0),
    String(parseInt(letter.total_parts_count, 10) || 0),
    String(parseInt(letter.in_flight_part, 10) || 0),
    String(letter.part_delivery_state || ''),
    String(letter.in_flight_attempt_id || ''),
    letter.review_required ? '1' : '0',
    String(letter.review_reason || ''),
    String(letter.recipient_email || ''),
    rcFp
  ].join('|');
}

function assertOptimisticLetterMatch_(letter, opts) {
  if (!opts || typeof opts !== 'object') return;
  if (opts.expected_state_token !== undefined && opts.expected_state_token !== null && opts.expected_state_token !== '') {
    if (String(opts.expected_state_token) !== computeLetterStateToken_(letter)) {
      throw new Error('STALE_LETTER_STATE');
    }
  }
  if (opts.expected_status !== undefined && opts.expected_status !== null && opts.expected_status !== '') {
    if (String(opts.expected_status) !== String(letter.status || '')) {
      throw new Error('STALE_LETTER_STATE');
    }
  }
  if (opts.expected_updated_at_utc !== undefined && opts.expected_updated_at_utc !== null && opts.expected_updated_at_utc !== '') {
    if (String(opts.expected_updated_at_utc) !== String(letter.updated_at_utc || '')) {
      throw new Error('STALE_LETTER_STATE');
    }
  }
}

function hasCompleteDeliveryEvidence_(letter) {
  if (!letter || letter.status !== Config_.STATUSES.SENT) {
    return false;
  }
  var total = parseInt(letter.total_parts_count, 10) || 0;
  var sent = parseInt(letter.sent_parts_count, 10) || 0;
  var inFlight = parseInt(letter.in_flight_part, 10) || 0;
  var pState = String(letter.part_delivery_state || '');
  var attemptId = String(letter.in_flight_attempt_id || '');
  var sentAtMs = Validation_.parseIsoUtcMs_(String(letter.sent_at_utc || ''));
  if (
    total < 1 ||
    sent !== total ||
    inFlight !== 0 ||
    Boolean(attemptId) ||
    Boolean(letter.review_required) ||
    isNaN(sentAtMs) ||
    pState !== 'SENT'
  ) {
    return false;
  }
  var planRaw = String(letter.delivery_plan_json || '').trim();
  if (planRaw) {
    try {
      var planObj = Validation_.validateDeliveryPlanJson_(planRaw);
      if (!planObj || !Array.isArray(planObj.ranges) || planObj.ranges.length !== total || sent !== planObj.ranges.length) {
        return false;
      }
    } catch (planErr) {
      return false;
    }
  }
  return true;
}

function confirmedBackupDelivery_(conflict) {
  var patch = {
    status: Config_.STATUSES.SENT,
    sent_at_utc: conflict.observed_sent_at_utc,
    sent_parts_count: conflict.observed_sent_parts,
    total_parts_count: conflict.observed_total_parts,
    delivery_plan_json: conflict.observed_plan_json || '',
    part_delivery_state: 'SENT',
    in_flight_part: 0,
    in_flight_attempt_id: '',
    next_retry_at_utc: '',
    review_required: false,
    review_reason: '',
    last_error_code: ''
  };
  if (!hasCompleteDeliveryEvidence_(patch)) throw new Error('INCOMPLETE_DELIVERY_EVIDENCE');
  return patch;
}

function backfillLegacyUncertainAttemptIds_(letters) {
  var list = Array.isArray(letters) ? letters : [];
  var needsBackfill = false;
  for (var i = 0; i < list.length; i++) {
    var l = list[i];
    if (
      l &&
      l.status === Config_.STATUSES.DELIVERY_UNCERTAIN &&
      l.part_delivery_state === 'UNCERTAIN' &&
      (parseInt(l.in_flight_part, 10) || 0) > 0 &&
      !String(l.in_flight_attempt_id || '')
    ) {
      needsBackfill = true;
      break;
    }
  }
  if (!needsBackfill) return list;

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) {
    return list;
  }
  try {
    var out = [];
    for (var j = 0; j < list.length; j++) {
      var item = list[j];
      if (
        item &&
        item.status === Config_.STATUSES.DELIVERY_UNCERTAIN &&
        item.part_delivery_state === 'UNCERTAIN' &&
        (parseInt(item.in_flight_part, 10) || 0) > 0 &&
        !String(item.in_flight_attempt_id || '')
      ) {
        var fresh = Database_.getLetterById_(item.id);
        if (
          fresh &&
          fresh.status === Config_.STATUSES.DELIVERY_UNCERTAIN &&
          fresh.part_delivery_state === 'UNCERTAIN' &&
          (parseInt(fresh.in_flight_part, 10) || 0) > 0 &&
          !String(fresh.in_flight_attempt_id || '')
        ) {
          var newToken = Validation_.generateId_('att_');
          fresh = Database_.updateLetter_(fresh.id, {
            in_flight_attempt_id: newToken,
            updated_at_utc: fresh.updated_at_utc || new Date().toISOString()
          });
        }
        out.push(fresh || item);
      } else {
        out.push(item);
      }
    }
    return out;
  } finally {
    try {
      lock.releaseLock();
    } catch (e) {
      // Ignore
    }
  }
}

function checkSentUntilDueReadGate_(letter, envObj, settings, nowMs) {
  if (!envObj || envObj.mode !== Config_.SEAL_MODES.UNTIL_DUE || (envObj.letter_id && envObj.letter_id !== letter.id)) {
    return { ok: false, reason: 'ENVELOPE_MISMATCH', effectiveDueMs: NaN };
  }
  var sheetSchedIso = '';
  var envSchedIso = '';
  try {
    sheetSchedIso = Validation_.validateIsoUtc_(letter.scheduled_at_utc);
    envSchedIso = envObj.scheduled_at_utc ? Validation_.validateIsoUtc_(envObj.scheduled_at_utc) : '';
  } catch (schedErr) {
    return { ok: false, reason: 'SCHEDULE_MISMATCH', effectiveDueMs: NaN };
  }
  if (envSchedIso && sheetSchedIso !== envSchedIso) {
    return { ok: false, reason: 'SCHEDULE_MISMATCH', effectiveDueMs: NaN };
  }
  try {
    Auth_.assertAllowedLetterRecipient_(letter, envObj, settings);
  } catch (recErr) {
    var recCode = Validation_.sanitizeErrorCode_(recErr);
    return { ok: false, reason: recCode || 'RECIPIENT_MISMATCH', effectiveDueMs: NaN };
  }
  var effectiveDueMs = Math.max(
    Date.parse(sheetSchedIso),
    envSchedIso ? Date.parse(envSchedIso) : 0
  );
  if (isNaN(effectiveDueMs) || effectiveDueMs > nowMs) {
    return { ok: false, reason: 'NOT_DUE_YET', effectiveDueMs: effectiveDueMs };
  }
  return { ok: true, reason: '', effectiveDueMs: effectiveDueMs };
}

function enrichLetterDto_(letter, settingsOpt) {
  if (!letter || typeof letter !== 'object') return letter;
  var out = {};
  var keys = Object.keys(letter);
  for (var i = 0; i < keys.length; i++) {
    out[keys[i]] = letter[keys[i]];
  }
  out.seal_mode = letter.seal_mode === Config_.SEAL_MODES.UNTIL_DUE
    ? Config_.SEAL_MODES.UNTIL_DUE
    : Config_.SEAL_MODES.PASSPHRASE;
  out.has_seal_key = out.seal_mode === Config_.SEAL_MODES.UNTIL_DUE
    ? Config_.hasSealKey_(letter.id)
    : true;
  out.missing_seal_key = out.seal_mode === Config_.SEAL_MODES.UNTIL_DUE &&
    !out.has_seal_key &&
    out.status !== Config_.STATUSES.SENT &&
    out.status !== Config_.STATUSES.CANCELLED;
  out.cancel_cleanup_pending = (
    out.status === Config_.STATUSES.CANCELLED &&
    out.seal_mode === Config_.SEAL_MODES.UNTIL_DUE &&
    Config_.hasSealKey_(letter.id)
  );
  out.review_required = Boolean(letter.review_required);
  out.review_reason = String(letter.review_reason || '');
  out.recipient_email = String(letter.recipient_email || '');
  out.sent_parts_count = parseInt(letter.sent_parts_count, 10) || 0;
  out.total_parts_count = parseInt(letter.total_parts_count, 10) || 0;
  out.in_flight_part = parseInt(letter.in_flight_part, 10) || 0;
  out.part_delivery_state = String(letter.part_delivery_state || '');
  out.in_flight_attempt_id = String(letter.in_flight_attempt_id || '');
  out.delivery_plan_json = String(letter.delivery_plan_json || '');
  out.needs_recipient_confirmation = (
    out.seal_mode === Config_.SEAL_MODES.UNTIL_DUE &&
    !out.recipient_email &&
    out.status !== Config_.STATUSES.SENT &&
    out.status !== Config_.STATUSES.CANCELLED
  );
  delete out.restore_conflict_json;
  out.restore_conflict = Config_.getLetterRestoreConflict_(letter);
  out.state_token = computeLetterStateToken_(out);

  out.has_complete_delivery_evidence = hasCompleteDeliveryEvidence_(out);
  out.can_read_in_vault = false;
  out.read_unavailable_reason = '';
  if (out.seal_mode === Config_.SEAL_MODES.UNTIL_DUE && out.status === Config_.STATUSES.SENT) {
    if (!out.has_seal_key) {
      out.read_unavailable_reason = 'MISSING_SEAL_KEY';
    } else if (!out.has_complete_delivery_evidence) {
      out.read_unavailable_reason = 'INCOMPLETE_DELIVERY_EVIDENCE';
    } else {
      try {
        var rawEnv = Storage_.readEncryptedPayload_(out.encrypted_file_id);
        var envObj = Validation_.validateEncryptedEnvelope_(rawEnv).envelope;
        var gate = checkSentUntilDueReadGate_(out, envObj, settingsOpt || Config_.getSettings_(), Date.now());
        if (gate.ok) {
          out.can_read_in_vault = true;
        } else {
          out.read_unavailable_reason = gate.reason;
        }
      } catch (readCheckErr) {
        out.read_unavailable_reason = 'PAYLOAD_READ_ERROR';
      }
    }
  }
  return out;
}

function enrichLettersList_(letters) {
  var list = Array.isArray(letters) ? letters : [];
  var out = [];
  for (var i = 0; i < list.length; i++) {
    out.push(enrichLetterDto_(list[i]));
  }
  return out;
}

/**
 * Loads initial Web App state for the owner (bootstraps storage/DB on first visit).
 */
function apiGetBootstrap() {
  return wrapApi_(function () {
    var ownerEmail = Auth_.requireOwner_();
    ensureInitializedForOwner_();
    var settings = Config_.getSettings_();
    var rawLetters = backfillLegacyUncertainAttemptIds_(Database_.listLetters_());
    var letters = enrichLettersList_(rawLetters);
    var health = Health_.getDiagnostics_();
    return {
      ok: true,
      ownerEmail: ownerEmail,
      settings: {
        ownerEmail: settings.ownerEmail,
        recipientEmail: settings.recipientEmail,
        timezone: settings.timezone,
        language: settings.language,
        schedulerIntervalMinutes: settings.schedulerIntervalMinutes
      },
      letters: letters,
      health: health
    };
  });
}

function apiInitializeApp() {
  return wrapApi_(function () {
    return initializeAfterword();
  });
}

/**
 * Stores a client-encrypted letter envelope and schedules it for future delivery.
 * Rejects any request containing plaintext fields or non-future timestamps.
 */
function apiSealLetter(request) {
  return wrapApi_(function () {
    Auth_.requireOwner_();
    ensureInitializedForOwner_();

    if (!request || typeof request !== 'object') {
      throw new Error('INVALID_PAYLOAD');
    }

    // Reject plaintext fields at top-level request too
    for (var i = 0; i < Validation_.FORBIDDEN_PLAINTEXT_KEYS.length; i++) {
      if (Object.prototype.hasOwnProperty.call(request, Validation_.FORBIDDEN_PLAINTEXT_KEYS[i])) {
        throw new Error('PLAINTEXT_FORBIDDEN');
      }
    }

    var confirmedRecipient = Validation_.validateEmail_(String(request.confirmed_recipient_email || ''));
    var sealMode = Validation_.validateSealMode_(request.seal_mode);
    var scheduledUtc = Validation_.validateIsoUtc_(String(request.scheduled_at_utc || ''));
    var validated = Validation_.validateEncryptedEnvelope_(request.encrypted_payload);
    var env = validated.envelope;

    var envMode = Validation_.validateSealMode_(env.mode);
    if (envMode !== sealMode) {
      throw new Error('INVALID_PAYLOAD');
    }

    var letterId = env.letter_id
      ? Validation_.validateLetterId_(String(env.letter_id))
      : Validation_.generateId_('ltr_');

    var nowIso = new Date().toISOString();
    var createdUtc = env.created_at_utc
      ? Validation_.validateIsoUtc_(String(env.created_at_utc))
      : nowIso;

    var sealKeyB64 = '';
    var canonicalJson = '';
    if (sealMode === Config_.SEAL_MODES.UNTIL_DUE) {
      if (env.format_version !== Config_.ENVELOPE_FORMAT_VERSION_V2) {
        throw new Error('INVALID_PAYLOAD');
      }
      var envSched = Validation_.validateIsoUtc_(String(env.scheduled_at_utc || ''));
      if (envSched !== scheduledUtc) {
        throw new Error('SCHEDULE_MISMATCH');
      }
      var envRec = Auth_.normalizeEmail_(env.recipient_email || '');
      if (envRec !== confirmedRecipient) {
        throw new Error('RECIPIENT_MISMATCH');
      }
      var ctBytesLen = Validation_.decodeBase64Length_(env.ciphertext_b64);
      if (ctBytesLen < 17 || ctBytesLen > Config_.UNTIL_DUE_MAX_CIPHERTEXT_BYTES) {
        throw new Error('UNTIL_DUE_BODY_TOO_LARGE');
      }
      sealKeyB64 = Validation_.validateSealKeyB64_(request.seal_key_b64);
      var keyMatches = ServerCrypto_.verifyUntilDueKey_(env, sealKeyB64, {
        id: letterId,
        scheduled_at_utc: scheduledUtc,
        recipient_email: confirmedRecipient,
        seal_mode: sealMode
      });
      if (!keyMatches) {
        throw new Error('KEY_MISMATCH');
      }
      canonicalJson = JSON.stringify(env);
    } else {
      // Ensure v1 PASSPHRASE envelope metadata matches stored scheduling metadata without re-encrypting
      env.letter_id = letterId;
      env.created_at_utc = createdUtc;
      env.scheduled_at_utc = scheduledUtc;
      canonicalJson = JSON.stringify(env);
    }

    var lock = LockService.getScriptLock();
    if (!lock.tryLock(15000)) {
      throw new Error('LOCK_BUSY');
    }

    try {
      // Idempotency check runs BEFORE Settings/future-date checks so retries always recognize an already-saved letter
      var existing = Database_.getLetterById_(letterId);
      if (existing) {
        var existingRaw = '';
        var existingEnv = null;
        try {
          existingRaw = Storage_.readEncryptedPayload_(existing.encrypted_file_id);
          existingEnv = Validation_.validateEncryptedEnvelope_(existingRaw).envelope;
        } catch (readExErr) {
          throw new Error('SEAL_VERIFY_RETRYABLE');
        }
        var sameMode = existing.seal_mode === sealMode;
        var sameSched = existing.scheduled_at_utc === scheduledUtc;
        var sameRec = Auth_.normalizeEmail_(existing.recipient_email) === confirmedRecipient;
        var samePayload = Validation_.areEnvelopesEquivalent_(existingEnv, env);
        var sameKey = sealMode !== Config_.SEAL_MODES.UNTIL_DUE || Config_.getSealKey_(letterId) === sealKeyB64;
        if (sameMode && sameSched && sameRec && samePayload && sameKey) {
          return {
            ok: true,
            idempotent: true,
            logWarning: false,
            logErrorCode: '',
            letter: enrichLetterDto_(existing)
          };
        }
        throw new Error('SEAL_CONFLICT');
      }

      // Check Drive for an existing blob created by a prior attempt whose Sheets write failed
      var orphanFiles = [];
      try {
        orphanFiles = Storage_.findFilesByLetterId_(letterId);
      } catch (findErr) {
        throw new Error('SEAL_VERIFY_RETRYABLE');
      }

      var savedFile = null;
      if (orphanFiles.length > 0) {
        for (var o = 0; o < orphanFiles.length; o++) {
          var oEnv = null;
          try {
            oEnv = Validation_.validateEncryptedEnvelope_(orphanFiles[o].content).envelope;
          } catch (parseOrphanErr) {
            throw new Error('SEAL_CONFLICT');
          }
          if (!Validation_.areEnvelopesEquivalent_(oEnv, env)) {
            throw new Error('SEAL_CONFLICT');
          }
          if (!savedFile) {
            savedFile = { fileId: orphanFiles[o].fileId };
          }
        }
        if (sealMode === Config_.SEAL_MODES.UNTIL_DUE) {
          var storedOrphanKey = Config_.getSealKey_(letterId);
          if (storedOrphanKey && storedOrphanKey !== sealKeyB64) {
            throw new Error('SEAL_CONFLICT');
          }
          if (!storedOrphanKey) {
            Config_.setSealKey_(letterId, sealKeyB64);
          }
        }
      } else {
        // Genuinely new seal: enforce current Settings recipient & future delivery timestamp
        var configuredRecipient = Auth_.normalizeEmail_(Config_.getSettings_().recipientEmail);
        if (!configuredRecipient) {
          throw new Error('INVALID_RECIPIENT');
        }
        if (confirmedRecipient !== configuredRecipient) {
          throw new Error('RECIPIENT_CHANGED');
        }
        Validation_.validateFutureDeliveryUtc_(scheduledUtc);

        if (sealMode === Config_.SEAL_MODES.UNTIL_DUE) {
          Config_.setSealKey_(letterId, sealKeyB64);
        }
        savedFile = Storage_.saveEncryptedPayload_(letterId, canonicalJson);
      }

      var record = null;
      try {
        record = Database_.createLetter_({
          id: letterId,
          schema_version: Config_.SCHEMA_VERSION,
          created_at_utc: createdUtc,
          scheduled_at_utc: scheduledUtc,
          encrypted_file_id: savedFile.fileId,
          status: Config_.STATUSES.SEALED,
          attempt_count: 0,
          next_retry_at_utc: '',
          last_attempt_at_utc: '',
          sent_at_utc: '',
          last_error_code: '',
          cancelled_at_utc: '',
          updated_at_utc: nowIso,
          seal_mode: sealMode,
          recipient_email: confirmedRecipient,
          review_required: false,
          review_reason: '',
          sent_parts_count: 0,
          total_parts_count: 0,
          in_flight_part: 0,
          part_delivery_state: 'NOT_SENT',
          in_flight_attempt_id: '',
          delivery_plan_json: ''
        });
      } catch (createErr) {
        // Verify whether the row actually committed before throwing
        var checkCommitted = null;
        try {
          checkCommitted = Database_.getLetterById_(letterId);
        } catch (checkErr) {
          checkCommitted = null;
        }
        if (checkCommitted && checkCommitted.encrypted_file_id === savedFile.fileId) {
          return {
            ok: true,
            idempotent: true,
            logWarning: false,
            logErrorCode: '',
            letter: enrichLetterDto_(checkCommitted)
          };
        }
        throw createErr;
      }

      var logRes = tryAppendLog_({
        letter_id: letterId,
        event_type: 'LETTER_SEALED',
        timestamp_utc: nowIso,
        attempt_number: 0,
        sanitized_error_code: ''
      });

      return {
        ok: true,
        idempotent: false,
        logWarning: logRes.logWarning,
        logErrorCode: logRes.logErrorCode,
        letter: enrichLetterDto_(record)
      };
    } finally {
      try {
        lock.releaseLock();
      } catch (e) {
        // Ignore
      }
    }
  });
}

function apiListLetters() {
  return wrapApi_(function () {
    Auth_.requireOwner_();
    ensureInitializedForOwner_();
    var rawLetters = backfillLegacyUncertainAttemptIds_(Database_.listLetters_());
    return {
      ok: true,
      letters: enrichLettersList_(rawLetters)
    };
  });
}

function apiExportLetterPayload(letterId) {
  return wrapApi_(function () {
    Auth_.requireOwner_();
    ensureInitializedForOwner_();
    var id = Validation_.validateLetterId_(letterId);
    var letter = Database_.getLetterById_(id);
    if (!letter) {
      throw new Error('LETTER_NOT_FOUND');
    }
    if (letter.seal_mode === Config_.SEAL_MODES.UNTIL_DUE) {
      throw new Error('EXPORT_FORBIDDEN_FOR_SEALED_MODE');
    }
    var payloadText = Storage_.readEncryptedPayload_(letter.encrypted_file_id);
    return {
      ok: true,
      letterId: id,
      filename: 'afterword-letter-' + id + '.json',
      payloadJson: payloadText
    };
  });
}

/**
 * Decrypts and returns an UNTIL_DUE letter for Vault reading ONLY when:
 * 1) owner is authenticated,
 * 2) status is SENT with complete verified delivery evidence, and
 * 3) original sealed delivery date (verified against envelope & Sheets) has arrived.
 */
function apiReadSentLetter(letterId) {
  return wrapApi_(function () {
    Auth_.requireOwner_();
    ensureInitializedForOwner_();
    var id = Validation_.validateLetterId_(letterId);
    var letter = Database_.getLetterById_(id);
    if (!letter) {
      throw new Error('LETTER_NOT_FOUND');
    }
    if (letter.seal_mode !== Config_.SEAL_MODES.UNTIL_DUE) {
      throw new Error('READ_ONLY_FOR_UNTIL_DUE');
    }
    if (letter.status !== Config_.STATUSES.SENT) {
      throw new Error('LETTER_NOT_SENT');
    }
    if (!hasCompleteDeliveryEvidence_(letter)) {
      throw new Error('INCOMPLETE_DELIVERY_EVIDENCE');
    }

    var payloadText = Storage_.readEncryptedPayload_(letter.encrypted_file_id);
    var env = Validation_.validateEncryptedEnvelope_(payloadText).envelope;

    var nowMs = Date.now();
    var readGate = checkSentUntilDueReadGate_(letter, env, Config_.getSettings_(), nowMs);
    if (!readGate.ok) {
      throw new Error(readGate.reason);
    }

    var sealKeyB64 = Config_.getSealKey_(letter.id);
    if (!sealKeyB64) {
      throw new Error('MISSING_SEAL_KEY');
    }

    var plain = ServerCrypto_.decryptUntilDue_(env, sealKeyB64, letter, nowMs);
    return {
      ok: true,
      letter: {
        id: letter.id,
        created_at_utc: String(plain.written_at_utc || letter.created_at_utc || ''),
        scheduled_at_utc: letter.scheduled_at_utc,
        sent_at_utc: letter.sent_at_utc,
        recipient_email: String(letter.recipient_email || ''),
        title: String(plain.title || ''),
        content: String(plain.content || ''),
        mood: String(plain.mood || ''),
        tags: Array.isArray(plain.tags) ? plain.tags.map(String) : []
      }
    };
  });
}

function apiCancelLetter(letterId, options) {
  return wrapApi_(function () {
    Auth_.requireOwner_();
    ensureInitializedForOwner_();
    var id = Validation_.validateLetterId_(letterId);
    var opts = options || {};

    var lock = LockService.getScriptLock();
    if (!lock.tryLock(15000)) {
      throw new Error('LOCK_BUSY');
    }

    try {
      var letter = Database_.getLetterById_(id);
      if (!letter) {
        throw new Error('LETTER_NOT_FOUND');
      }

      // Idempotent completion when already CANCELLED (e.g. previous key delete or transient cleanup failed)
      if (letter.status === Config_.STATUSES.CANCELLED) {
        Config_.removeUncertainMarker_(id);
        Config_.removeFromJsonListProp_(Config_.PROP_KEYS.FAILURE_ALERTED_IDS, id);
        Config_.deleteRestoreConflict_(id);
        var updatedCancel = letter;
        var hasLeftoverFields = (
          Boolean(letter.next_retry_at_utc) ||
          (parseInt(letter.in_flight_part, 10) || 0) !== 0 ||
          Boolean(letter.in_flight_attempt_id) ||
          Boolean(letter.review_required) ||
          Boolean(letter.review_reason)
        );
        if (hasLeftoverFields) {
          var cleanIso = new Date().toISOString();
          updatedCancel = Database_.updateLetter_(id, {
            next_retry_at_utc: '',
            in_flight_part: 0,
            part_delivery_state: 'NOT_SENT',
            in_flight_attempt_id: '',
            review_required: false,
            review_reason: '',
            updated_at_utc: cleanIso
          });
        }
        if (letter.seal_mode === Config_.SEAL_MODES.UNTIL_DUE) {
          Config_.deleteSealKey_(id);
        }
        return {
          ok: true,
          idempotent: true,
          logWarning: false,
          logErrorCode: '',
          letter: enrichLetterDto_(updatedCancel)
        };
      }

      var hasVersionGuard = Boolean(
        opts &&
        typeof opts === 'object' &&
        (String(opts.expected_state_token || '').trim() !== '' ||
          (String(opts.expected_status || '').trim() !== '' && String(opts.expected_updated_at_utc || '').trim() !== ''))
      );
      if (!hasVersionGuard) {
        throw new Error('STALE_LETTER_STATE');
      }
      assertOptimisticLetterMatch_(letter, opts);

      var cancellable = (
        letter.status === Config_.STATUSES.SEALED ||
        letter.status === Config_.STATUSES.RETRY_PENDING ||
        letter.status === Config_.STATUSES.FAILED ||
        letter.status === Config_.STATUSES.DELIVERY_UNCERTAIN
      );
      if (!cancellable) {
        throw new Error('INVALID_STATUS_TRANSITION');
      }

      var nowIso = new Date().toISOString();
      var updated = Database_.updateLetter_(id, {
        status: Config_.STATUSES.CANCELLED,
        next_retry_at_utc: '',
        in_flight_part: 0,
        part_delivery_state: 'NOT_SENT',
        in_flight_attempt_id: '',
        review_required: false,
        review_reason: '',
        cancelled_at_utc: nowIso,
        last_error_code: '',
        last_alerted_incident: '',
        updated_at_utc: nowIso
      });

      Config_.removeUncertainMarker_(id);
      Config_.removeFromJsonListProp_(Config_.PROP_KEYS.FAILURE_ALERTED_IDS, id);
      Config_.deleteRestoreConflict_(id);

      if (letter.seal_mode === Config_.SEAL_MODES.UNTIL_DUE) {
        Config_.deleteSealKey_(id);
      }

      var logRes = tryAppendLog_({
        letter_id: id,
        event_type: 'LETTER_CANCELLED',
        timestamp_utc: nowIso,
        attempt_number: letter.attempt_count || 0,
        sanitized_error_code: ''
      });

      return {
        ok: true,
        idempotent: false,
        logWarning: logRes.logWarning,
        logErrorCode: logRes.logErrorCode,
        letter: enrichLetterDto_(updated)
      };
    } finally {
      try {
        lock.releaseLock();
      } catch (e) {
        // Ignore
      }
    }
  });
}

function apiRetryLetter(letterId, options) {
  return wrapApi_(function () {
    Auth_.requireOwner_();
    ensureInitializedForOwner_();
    var id = Validation_.validateLetterId_(letterId);
    var opts = options || {};

    var lock = LockService.getScriptLock();
    if (!lock.tryLock(15000)) {
      throw new Error('LOCK_BUSY');
    }

    try {
      var letter = Database_.getLetterById_(id);
      if (!letter) {
        throw new Error('LETTER_NOT_FOUND');
      }
      assertOptimisticLetterMatch_(letter, opts);
      if (
        letter.status !== Config_.STATUSES.FAILED &&
        letter.status !== Config_.STATUSES.RETRY_PENDING
      ) {
        throw new Error('INVALID_STATUS_TRANSITION');
      }
      if (letter.seal_mode === Config_.SEAL_MODES.UNTIL_DUE && !Config_.hasSealKey_(id)) {
        throw new Error('MISSING_SEAL_KEY');
      }

      var nowIso = new Date().toISOString();
      var schedMs = Date.parse(letter.scheduled_at_utc || '');
      var stillFuture = !isNaN(schedMs) && schedMs > Date.now();
      var updated = Database_.updateLetter_(id, {
        status: stillFuture ? Config_.STATUSES.SEALED : Config_.STATUSES.RETRY_PENDING,
        attempt_count: 0,
        next_retry_at_utc: stillFuture ? '' : nowIso,
        last_error_code: '',
        last_alerted_incident: '',
        updated_at_utc: nowIso
      });

      Config_.removeFromJsonListProp_(Config_.PROP_KEYS.FAILURE_ALERTED_IDS, id);

      var logRes = tryAppendLog_({
        letter_id: id,
        event_type: 'MANUAL_RETRY_REQUESTED',
        timestamp_utc: nowIso,
        attempt_number: 0,
        sanitized_error_code: ''
      });

      return {
        ok: true,
        logWarning: logRes.logWarning,
        logErrorCode: logRes.logErrorCode,
        letter: enrichLetterDto_(updated)
      };
    } finally {
      try {
        lock.releaseLock();
      } catch (e) {
        // Ignore
      }
    }
  });
}

function apiResolveUncertainLetter(letterId, resolution, options) {
  return wrapApi_(function () {
    Auth_.requireOwner_();
    ensureInitializedForOwner_();
    var id = Validation_.validateLetterId_(letterId);
    var opts = options || {};
    if (
      resolution !== 'MARK_SENT' &&
      resolution !== 'RETRY_SEND' &&
      resolution !== 'CONFIRM_LEGACY_RECIPIENT' &&
      resolution !== 'SYNC_ENVELOPE_METADATA' &&
      resolution !== 'CONFIRM_PART_RECEIVED' &&
      resolution !== 'RESEND_UNCERTAIN_PART' &&
      resolution !== 'RESOLVE_CONFLICT_RESUME'
    ) {
      throw new Error('INVALID_STATUS_TRANSITION');
    }

    var lock = LockService.getScriptLock();
    if (!lock.tryLock(15000)) {
      throw new Error('LOCK_BUSY');
    }

    try {
      var letter = Database_.getLetterById_(id);
      if (!letter) {
        throw new Error('LETTER_NOT_FOUND');
      }
      assertOptimisticLetterMatch_(letter, opts);
      if (letter.status !== Config_.STATUSES.DELIVERY_UNCERTAIN) {
        throw new Error('INVALID_STATUS_TRANSITION');
      }

      var nowIso = new Date().toISOString();
      var conflict = Config_.getLetterRestoreConflict_(letter);
      if (conflict && conflict.hold_only && (resolution === 'CONFIRM_PART_RECEIVED' || resolution === 'RESEND_UNCERTAIN_PART')) {
        throw new Error('RESTORE_STATUS_CONFLICT');
      }
      var updated;
      var logEntry = null;
      if (resolution === 'MARK_SENT') {
        if (conflict && conflict.observed_cancelled) throw new Error('RESTORE_STATUS_CONFLICT');
        if (
          letter.part_delivery_state === 'UNCERTAIN' &&
          (letter.total_parts_count || 0) > 1 &&
          (letter.in_flight_part || 0) > 0 &&
          (letter.in_flight_part || 0) < (letter.total_parts_count || 0)
        ) {
          throw new Error('INVALID_STATUS_TRANSITION');
        }
        var sentPatch = {
          status: Config_.STATUSES.SENT,
          sent_at_utc: letter.sent_at_utc || nowIso,
          sent_parts_count: parseInt(letter.sent_parts_count, 10) || 0,
          total_parts_count: parseInt(letter.total_parts_count, 10) || 0,
          in_flight_part: 0,
          part_delivery_state: 'MANUAL_MARKED_SENT',
          in_flight_attempt_id: '',
          next_retry_at_utc: '',
          review_required: false,
          review_reason: '',
          last_error_code: '',
          restore_conflict_json: '',
          last_alerted_incident: '',
          updated_at_utc: nowIso
        };
        if (conflict && conflict.observed_complete_sent) {
          Object.assign(sentPatch, confirmedBackupDelivery_(conflict));
        }
        updated = Database_.updateLetter_(id, sentPatch);
        Config_.deleteRestoreConflict_(id);
        logEntry = {
          letter_id: id,
          event_type: 'UNCERTAIN_RESOLVED_SENT',
          timestamp_utc: nowIso,
          attempt_number: letter.attempt_count || 0,
          sanitized_error_code: ''
        };
      } else if (resolution === 'CONFIRM_PART_RECEIVED') {
        if (letter.part_delivery_state !== 'UNCERTAIN' || (letter.in_flight_part || 0) <= 0) {
          throw new Error('STALE_PART_STATE');
        }
        var expPartConfirm = parseInt(opts.expected_part, 10);
        var expAttemptConfirm = String(opts.expected_attempt_id || '').trim();
        if (
          expPartConfirm !== letter.in_flight_part ||
          !expAttemptConfirm ||
          expAttemptConfirm !== String(letter.in_flight_attempt_id || '')
        ) {
          throw new Error('STALE_PART_STATE');
        }

        var partNo = letter.in_flight_part;
        var currentSent = parseInt(letter.sent_parts_count, 10) || 0;
        var totalParts = parseInt(letter.total_parts_count, 10) || 0;
        if (currentSent !== partNo - 1 || totalParts < partNo || currentSent > totalParts) {
          throw new Error('INCOMPLETE_DELIVERY_EVIDENCE');
        }
        var planRawConfirm = String(letter.delivery_plan_json || '').trim();
        if (planRawConfirm) {
          var planConfirm = Validation_.validateDeliveryPlanJson_(planRawConfirm);
          if (!planConfirm || !Array.isArray(planConfirm.ranges) || planConfirm.ranges.length !== totalParts) {
            throw new Error('INCOMPLETE_DELIVERY_EVIDENCE');
          }
        }
        var nextSentParts = currentSent + 1;

        if (conflict && conflict.observed_cancelled) {
          updated = Database_.updateLetter_(id, {
            status: Config_.STATUSES.CANCELLED,
            cancelled_at_utc: conflict.observed_cancelled_at_utc || nowIso,
            sent_parts_count: nextSentParts,
            total_parts_count: totalParts,
            in_flight_part: 0,
            part_delivery_state: 'SENT',
            in_flight_attempt_id: '',
            next_retry_at_utc: '',
            review_required: false,
            review_reason: '',
            last_error_code: '',
            restore_conflict_json: '',
            last_alerted_incident: '',
            updated_at_utc: nowIso
          });
          if (letter.seal_mode === Config_.SEAL_MODES.UNTIL_DUE) {
            Config_.deleteSealKey_(id);
          }
          Config_.deleteRestoreConflict_(id);
          Config_.removeFromJsonListProp_(Config_.PROP_KEYS.FAILURE_ALERTED_IDS, id);
          logEntry = {
            letter_id: id,
            event_type: 'PART_CONFIRMED_CANCELLED',
            timestamp_utc: nowIso,
            attempt_number: partNo,
            sanitized_error_code: ''
          };
        } else if (conflict && conflict.observed_complete_sent) {
          var compPatch = Object.assign({}, confirmedBackupDelivery_(conflict), {
            restore_conflict_json: '',
            last_alerted_incident: ''
          });
          updated = Database_.updateLetter_(id, compPatch);
          Config_.deleteRestoreConflict_(id);
          Config_.removeFromJsonListProp_(Config_.PROP_KEYS.FAILURE_ALERTED_IDS, id);
          logEntry = {
            letter_id: id,
            event_type: 'PART_CONFIRMED_ALL_SENT',
            timestamp_utc: nowIso,
            attempt_number: partNo,
            sanitized_error_code: ''
          };
        } else if (nextSentParts === totalParts) {
          updated = Database_.updateLetter_(id, {
            status: Config_.STATUSES.SENT,
            sent_at_utc: letter.sent_at_utc || nowIso,
            sent_parts_count: totalParts,
            total_parts_count: totalParts,
            in_flight_part: 0,
            part_delivery_state: 'SENT',
            in_flight_attempt_id: '',
            next_retry_at_utc: '',
            review_required: false,
            review_reason: '',
            last_error_code: '',
            restore_conflict_json: '',
            last_alerted_incident: '',
            updated_at_utc: nowIso
          });
          Config_.deleteRestoreConflict_(id);
          logEntry = {
            letter_id: id,
            event_type: 'PART_CONFIRMED_ALL_SENT',
            timestamp_utc: nowIso,
            attempt_number: partNo,
            sanitized_error_code: ''
          };
        } else {
          if (letter.seal_mode === Config_.SEAL_MODES.UNTIL_DUE && !Config_.hasSealKey_(id)) {
            throw new Error('MISSING_SEAL_KEY');
          }
          if (letter.seal_mode === Config_.SEAL_MODES.UNTIL_DUE && !letter.recipient_email) {
            throw new Error('LEGACY_RECIPIENT_CONFIRM_REQUIRED');
          }
          var partSchedMs = Date.parse(letter.scheduled_at_utc || '');
          var partFuture = !isNaN(partSchedMs) && partSchedMs > Date.now();
          updated = Database_.updateLetter_(id, {
            status: partFuture ? Config_.STATUSES.SEALED : Config_.STATUSES.RETRY_PENDING,
            sent_parts_count: nextSentParts,
            total_parts_count: totalParts,
            in_flight_part: 0,
            part_delivery_state: 'SENT',
            in_flight_attempt_id: '',
            attempt_count: 0,
            next_retry_at_utc: partFuture ? '' : nowIso,
            review_required: false,
            review_reason: '',
            last_error_code: '',
            last_alerted_incident: '',
            updated_at_utc: nowIso
          });
          Config_.removeFromJsonListProp_(Config_.PROP_KEYS.FAILURE_ALERTED_IDS, id);
          logEntry = {
            letter_id: id,
            event_type: 'PART_CONFIRMED_CONTINUE',
            timestamp_utc: nowIso,
            attempt_number: partNo,
            sanitized_error_code: ''
          };
        }
      } else if (resolution === 'RESEND_UNCERTAIN_PART') {
        if (conflict && (conflict.observed_cancelled || conflict.observed_complete_sent)) {
          throw new Error('RESTORE_STATUS_CONFLICT');
        }
        if (letter.part_delivery_state !== 'UNCERTAIN' || (letter.in_flight_part || 0) <= 0) {
          throw new Error('STALE_PART_STATE');
        }
        var expPartResend = parseInt(opts.expected_part, 10);
        var expAttemptResend = String(opts.expected_attempt_id || '').trim();
        if (
          expPartResend !== letter.in_flight_part ||
          !expAttemptResend ||
          expAttemptResend !== String(letter.in_flight_attempt_id || '')
        ) {
          throw new Error('STALE_PART_STATE');
        }
        if (letter.seal_mode === Config_.SEAL_MODES.UNTIL_DUE && !Config_.hasSealKey_(id)) {
          throw new Error('MISSING_SEAL_KEY');
        }
        if (letter.seal_mode === Config_.SEAL_MODES.UNTIL_DUE && !letter.recipient_email) {
          throw new Error('LEGACY_RECIPIENT_CONFIRM_REQUIRED');
        }
        var resendSchedMs = Date.parse(letter.scheduled_at_utc || '');
        var resendFuture = !isNaN(resendSchedMs) && resendSchedMs > Date.now();
        if (letter.sent_parts_count !== letter.in_flight_part - 1 || letter.in_flight_part > letter.total_parts_count) {
          throw new Error('INCOMPLETE_DELIVERY_EVIDENCE');
        }
        updated = Database_.updateLetter_(id, {
          status: resendFuture ? Config_.STATUSES.SEALED : Config_.STATUSES.RETRY_PENDING,
          in_flight_part: 0,
          part_delivery_state: letter.sent_parts_count > 0 ? 'SENT' : 'NOT_SENT',
          in_flight_attempt_id: '',
          attempt_count: 0,
          next_retry_at_utc: resendFuture ? '' : nowIso,
          review_required: false,
          review_reason: '',
          last_error_code: '',
          last_alerted_incident: '',
          updated_at_utc: nowIso
        });
        Config_.removeFromJsonListProp_(Config_.PROP_KEYS.FAILURE_ALERTED_IDS, id);
        logEntry = {
          letter_id: id,
          event_type: 'PART_RESEND_QUEUED',
          timestamp_utc: nowIso,
          attempt_number: letter.in_flight_part,
          sanitized_error_code: ''
        };
      } else if (resolution === 'CONFIRM_LEGACY_RECIPIENT') {
        var currentSettingsRec = Auth_.normalizeEmail_(Config_.getSettings_().recipientEmail);
        if (!currentSettingsRec) {
          throw new Error('INVALID_RECIPIENT');
        }
        var confirmedRec = Validation_.validateEmail_(String(opts.confirmed_recipient_email || ''));
        if (confirmedRec !== currentSettingsRec) {
          throw new Error('RECIPIENT_CHANGED');
        }
        var hasKeyLegacy = letter.seal_mode !== Config_.SEAL_MODES.UNTIL_DUE || Config_.hasSealKey_(id);
        var otherReviewReason = (
          letter.review_required &&
          letter.review_reason &&
          letter.review_reason !== 'LEGACY_RECIPIENT_CONFIRM_REQUIRED'
        ) ? letter.review_reason : '';
        var legSchedMs = Date.parse(letter.scheduled_at_utc || '');
        var legFuture = !isNaN(legSchedMs) && legSchedMs > Date.now();

        if (otherReviewReason) {
          updated = Database_.updateLetter_(id, {
            recipient_email: currentSettingsRec,
            status: Config_.STATUSES.DELIVERY_UNCERTAIN,
            next_retry_at_utc: '',
            review_required: true,
            review_reason: otherReviewReason,
            last_error_code: hasKeyLegacy ? otherReviewReason : 'MISSING_SEAL_KEY',
            updated_at_utc: nowIso
          });
        } else {
          updated = Database_.updateLetter_(id, {
            recipient_email: currentSettingsRec,
            status: hasKeyLegacy ? (legFuture ? Config_.STATUSES.SEALED : Config_.STATUSES.RETRY_PENDING) : Config_.STATUSES.DELIVERY_UNCERTAIN,
            attempt_count: 0,
            next_retry_at_utc: (hasKeyLegacy && !legFuture) ? nowIso : '',
            review_required: false,
            review_reason: '',
            last_error_code: hasKeyLegacy ? '' : 'MISSING_SEAL_KEY',
            last_alerted_incident: '',
            updated_at_utc: nowIso
          });
          Config_.removeFromJsonListProp_(Config_.PROP_KEYS.FAILURE_ALERTED_IDS, id);
        }
        logEntry = {
          letter_id: id,
          event_type: 'LEGACY_RECIPIENT_CONFIRMED',
          timestamp_utc: nowIso,
          attempt_number: 0,
          sanitized_error_code: otherReviewReason || ''
        };
      } else if (resolution === 'SYNC_ENVELOPE_METADATA') {
        var rawPayload = Storage_.readEncryptedPayload_(letter.encrypted_file_id);
        var syncedEnv = Validation_.validateEncryptedEnvelope_(rawPayload).envelope;
        var syncedSched = syncedEnv.scheduled_at_utc
          ? Validation_.validateIsoUtc_(syncedEnv.scheduled_at_utc)
          : letter.scheduled_at_utc;
        var syncedRec = (syncedEnv.format_version === Config_.ENVELOPE_FORMAT_VERSION_V2 && syncedEnv.recipient_email)
          ? Validation_.validateEmail_(syncedEnv.recipient_email)
          : letter.recipient_email;
        if (letter.seal_mode === Config_.SEAL_MODES.UNTIL_DUE && !syncedRec) {
          throw new Error('LEGACY_RECIPIENT_CONFIRM_REQUIRED');
        }
        var hasKeySync = letter.seal_mode !== Config_.SEAL_MODES.UNTIL_DUE || Config_.hasSealKey_(id);
        var syncSchedMs = Date.parse(syncedSched || '');
        var syncFuture = !isNaN(syncSchedMs) && syncSchedMs > Date.now();
        if (conflict) {
          updated = Database_.updateLetter_(id, {
            scheduled_at_utc: syncedSched,
            recipient_email: syncedRec,
            status: Config_.STATUSES.DELIVERY_UNCERTAIN,
            next_retry_at_utc: '',
            review_required: true,
            review_reason: 'RESTORE_STATUS_CONFLICT',
            last_error_code: 'RESTORE_STATUS_CONFLICT',
            updated_at_utc: nowIso
          });
        } else {
          updated = Database_.updateLetter_(id, {
            scheduled_at_utc: syncedSched,
            recipient_email: syncedRec,
            status: hasKeySync ? (syncFuture ? Config_.STATUSES.SEALED : Config_.STATUSES.RETRY_PENDING) : Config_.STATUSES.DELIVERY_UNCERTAIN,
            attempt_count: 0,
            next_retry_at_utc: (hasKeySync && !syncFuture) ? nowIso : '',
            review_required: false,
            review_reason: '',
            last_error_code: hasKeySync ? '' : 'MISSING_SEAL_KEY',
            last_alerted_incident: '',
            updated_at_utc: nowIso
          });
          Config_.removeFromJsonListProp_(Config_.PROP_KEYS.FAILURE_ALERTED_IDS, id);
        }
        logEntry = {
          letter_id: id,
          event_type: 'ENVELOPE_METADATA_SYNCED',
          timestamp_utc: nowIso,
          attempt_number: 0,
          sanitized_error_code: ''
        };
      } else if (resolution === 'RESOLVE_CONFLICT_RESUME') {
        if (letter.review_reason !== 'RESTORE_STATUS_CONFLICT' && letter.last_error_code !== 'RESTORE_STATUS_CONFLICT') {
          throw new Error('INVALID_STATUS_TRANSITION');
        }
        if (letter.part_delivery_state === 'UNCERTAIN' && (letter.in_flight_part || 0) > 0) {
          throw new Error('STALE_PART_STATE');
        }
        if (!conflict || !conflict.can_resume_remaining || conflict.observed_cancelled || conflict.observed_complete_sent) {
          throw new Error('RESTORE_STATUS_CONFLICT');
        }
        var curSentRes = parseInt(letter.sent_parts_count, 10) || 0;
        var curTotRes = parseInt(letter.total_parts_count, 10) || 0;
        if (curSentRes < 1 || curSentRes >= curTotRes || letter.part_delivery_state !== 'SENT' ||
            letter.in_flight_part || letter.in_flight_attempt_id || conflict.next_part_to_send !== curSentRes + 1 ||
            conflict.total_parts !== curTotRes) {
          throw new Error('RESTORE_STATUS_CONFLICT');
        }
        if (letter.seal_mode === Config_.SEAL_MODES.UNTIL_DUE && !Config_.hasSealKey_(id)) {
          throw new Error('MISSING_SEAL_KEY');
        }
        if (letter.seal_mode === Config_.SEAL_MODES.UNTIL_DUE && !letter.recipient_email) {
          throw new Error('LEGACY_RECIPIENT_CONFIRM_REQUIRED');
        }
        var resSchedMs = Date.parse(letter.scheduled_at_utc || '');
        var resFuture = !isNaN(resSchedMs) && resSchedMs > Date.now();
        updated = Database_.updateLetter_(id, {
          status: resFuture ? Config_.STATUSES.SEALED : Config_.STATUSES.RETRY_PENDING,
          attempt_count: 0,
          next_retry_at_utc: resFuture ? '' : nowIso,
          review_required: false,
          review_reason: '',
          last_error_code: '',
          restore_conflict_json: '',
          last_alerted_incident: '',
          updated_at_utc: nowIso
        });
        Config_.deleteRestoreConflict_(id);
        Config_.removeFromJsonListProp_(Config_.PROP_KEYS.FAILURE_ALERTED_IDS, id);
        logEntry = {
          letter_id: id,
          event_type: 'RESTORE_CONFLICT_RESUMED',
          timestamp_utc: nowIso,
          attempt_number: 0,
          sanitized_error_code: ''
        };
      } else {
        // Generic RETRY_SEND cannot bypass an active per-part uncertain state or RESTORE_STATUS_CONFLICT
        if (conflict || letter.review_reason === 'RESTORE_STATUS_CONFLICT' || letter.last_error_code === 'RESTORE_STATUS_CONFLICT') {
          throw new Error('RESTORE_STATUS_CONFLICT');
        }
        if (letter.part_delivery_state === 'UNCERTAIN' && (letter.in_flight_part || 0) > 0) {
          throw new Error('STALE_PART_STATE');
        }
        if (letter.seal_mode === Config_.SEAL_MODES.UNTIL_DUE && !Config_.hasSealKey_(id)) {
          throw new Error('MISSING_SEAL_KEY');
        }
        if (letter.seal_mode === Config_.SEAL_MODES.UNTIL_DUE && !letter.recipient_email) {
          throw new Error('LEGACY_RECIPIENT_CONFIRM_REQUIRED');
        }
        var schedMs = Date.parse(letter.scheduled_at_utc || '');
        var stillFuture = !isNaN(schedMs) && schedMs > Date.now();
        updated = Database_.updateLetter_(id, {
          status: stillFuture ? Config_.STATUSES.SEALED : Config_.STATUSES.RETRY_PENDING,
          attempt_count: 0,
          next_retry_at_utc: stillFuture ? '' : nowIso,
          review_required: false,
          review_reason: '',
          last_error_code: '',
          last_alerted_incident: '',
          updated_at_utc: nowIso
        });
        Config_.removeFromJsonListProp_(Config_.PROP_KEYS.FAILURE_ALERTED_IDS, id);
        logEntry = {
          letter_id: id,
          event_type: 'UNCERTAIN_RESOLVED_RETRY',
          timestamp_utc: nowIso,
          attempt_number: 0,
          sanitized_error_code: ''
        };
      }

      Config_.removeUncertainMarker_(id);
      var logRes = logEntry ? tryAppendLog_(logEntry) : { logWarning: false, logErrorCode: '' };
      return {
        ok: true,
        logWarning: logRes.logWarning,
        logErrorCode: logRes.logErrorCode,
        letter: enrichLetterDto_(updated)
      };
    } finally {
      try {
        lock.releaseLock();
      } catch (e) {
        // Ignore
      }
    }
  });
}

function apiGetSettings() {
  return wrapApi_(function () {
    Auth_.requireOwner_();
    ensureInitializedForOwner_();
    var s = Config_.getSettings_();
    return {
      ok: true,
      settings: {
        ownerEmail: s.ownerEmail,
        recipientEmail: s.recipientEmail,
        timezone: s.timezone,
        language: s.language,
        schedulerIntervalMinutes: s.schedulerIntervalMinutes
      }
    };
  });
}

function apiUpdateLanguage(language) {
  return wrapApi_(function () {
    Auth_.requireOwner_();
    ensureInitializedForOwner_();
    var validLang = Validation_.validateLanguage_(String(language || ''));
    Config_.setProp_(Config_.PROP_KEYS.LANGUAGE, validLang);
    var s = Config_.getSettings_();
    return {
      ok: true,
      language: s.language,
      settings: {
        ownerEmail: s.ownerEmail,
        recipientEmail: s.recipientEmail,
        timezone: s.timezone,
        language: s.language,
        schedulerIntervalMinutes: s.schedulerIntervalMinutes
      }
    };
  });
}

function apiUpdateSettings(input) {
  return wrapApi_(function () {
    Auth_.requireOwner_();
    ensureInitializedForOwner_();
    if (!input || typeof input !== 'object') {
      throw new Error('INVALID_PAYLOAD');
    }

    var toWrite = {};
    var updatedFields = 0;
    if (Object.prototype.hasOwnProperty.call(input, 'recipientEmail') && input.recipientEmail !== undefined) {
      toWrite[Config_.PROP_KEYS.RECIPIENT_EMAIL] = Validation_.validateEmail_(String(input.recipientEmail || ''));
      updatedFields++;
    }
    if (Object.prototype.hasOwnProperty.call(input, 'timezone') && input.timezone !== undefined) {
      toWrite[Config_.PROP_KEYS.TIMEZONE] = Validation_.validateTimezone_(String(input.timezone || ''));
      updatedFields++;
    }
    if (Object.prototype.hasOwnProperty.call(input, 'language') && input.language !== undefined) {
      toWrite[Config_.PROP_KEYS.LANGUAGE] = Validation_.validateLanguage_(String(input.language || ''));
      updatedFields++;
    }
    if (updatedFields === 0) {
      throw new Error('INVALID_PAYLOAD');
    }

    Config_.setPropsBatch_(toWrite);

    var s = Config_.getSettings_();
    return {
      ok: true,
      settings: {
        ownerEmail: s.ownerEmail,
        recipientEmail: s.recipientEmail,
        timezone: s.timezone,
        language: s.language,
        schedulerIntervalMinutes: s.schedulerIntervalMinutes
      }
    };
  });
}

function apiInstallScheduler(intervalMinutes) {
  return wrapApi_(function () {
    Auth_.requireOwner_();
    ensureInitializedForOwner_();
    var status = Scheduler_.installTrigger_(intervalMinutes || Config_.DEFAULT_SCHEDULER_INTERVAL_MINUTES);
    return {
      ok: true,
      scheduler: status
    };
  });
}

function apiRunSchedulerNow() {
  return wrapApi_(function () {
    Auth_.requireOwner_();
    ensureInitializedForOwner_();
    return Scheduler_.processDueLetters_({ source: 'MANUAL' });
  });
}

function apiSendTestEmail() {
  return wrapApi_(function () {
    Auth_.requireOwner_();
    ensureInitializedForOwner_();
    var settings = Config_.getSettings_();
    if (Mailer_.getRemainingQuota_() < 1) {
      throw new Error('QUOTA_EXHAUSTED');
    }
    Mailer_.sendTestEmail_(settings);
    return {
      ok: true,
      recipientEmail: settings.recipientEmail,
      sentAtUtc: new Date().toISOString()
    };
  });
}

function apiGetHealth() {
  return wrapApi_(function () {
    Auth_.requireOwner_();
    ensureInitializedForOwner_();
    return {
      ok: true,
      health: Health_.getDiagnostics_()
    };
  });
}

function apiExportBackup() {
  return wrapApi_(function () {
    Auth_.requireOwner_();
    ensureInitializedForOwner_();
    return {
      ok: true,
      backup: Backup_.exportBackup_()
    };
  });
}

function apiImportBackup(backupPayload, options) {
  return wrapApi_(function () {
    Auth_.requireOwner_();
    ensureInitializedForOwner_();
    return Backup_.importBackup_(backupPayload, options || {});
  });
}

/**
 * Exports per-letter UNTIL_DUE seal keys ONLY when explicitly requested by the owner
 * for wrapping inside a passphrase-protected Key Recovery Bundle on the client.
 */
function apiExportSealKeys() {
  return wrapApi_(function () {
    Auth_.requireOwner_();
    ensureInitializedForOwner_();
    var letters = Database_.listLetters_();
    var targetIds = [];
    for (var i = 0; i < letters.length; i++) {
      var l = letters[i];
      if (l.seal_mode === Config_.SEAL_MODES.UNTIL_DUE && l.status !== Config_.STATUSES.CANCELLED) {
        targetIds.push(l.id);
      }
    }
    var keysMap = Config_.exportSealKeysMap_(targetIds);
    var missingKeyLetterIds = [];
    var missingPendingKeyIds = [];
    var missingSentKeyIds = [];
    for (var j = 0; j < letters.length; j++) {
      var item = letters[j];
      if (item.seal_mode === Config_.SEAL_MODES.UNTIL_DUE && item.status !== Config_.STATUSES.CANCELLED && !keysMap[item.id]) {
        missingKeyLetterIds.push(item.id);
        if (item.status === Config_.STATUSES.SENT) {
          missingSentKeyIds.push(item.id);
        } else {
          missingPendingKeyIds.push(item.id);
        }
      }
    }
    return {
      ok: true,
      keyCount: Object.keys(keysMap).length,
      keys: keysMap,
      complete: missingKeyLetterIds.length === 0,
      missingKeyLetterIds: missingKeyLetterIds,
      missingPendingKeyIds: missingPendingKeyIds,
      missingSentKeyIds: missingSentKeyIds
    };
  });
}

/**
 * Imports decrypted UNTIL_DUE seal keys into Script Properties after verifying each key's
 * AES-GCM authentication tag against its encrypted envelope WITHOUT decrypting plaintext
 * or overriding persisted user review decisions.
 */
function apiImportSealKeys(keysMap, options) {
  return wrapApi_(function () {
    Auth_.requireOwner_();
    ensureInitializedForOwner_();
    var opts = options || {};

    if (!keysMap || typeof keysMap !== 'object' || Array.isArray(keysMap)) {
      throw new Error('INVALID_KEY_BUNDLE');
    }
    var rawIds = Object.keys(keysMap);
    if (rawIds.length > 5000) {
      throw new Error('INVALID_KEY_BUNDLE');
    }

    var lock = LockService.getScriptLock();
    if (!lock.tryLock(15000)) {
      throw new Error('LOCK_BUSY');
    }

    try {
      var nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
      var nowIso = new Date(nowMs).toISOString();
      var letters = Database_.listLetters_();
      var letterMap = {};
      for (var l = 0; l < letters.length; l++) {
        letterMap[letters[l].id] = letters[l];
      }

      var importedCount = 0;
      var skippedAlreadyValidCount = 0;
      var rejectedKeys = [];
      var skippedUnknownIds = [];
      var skippedPreservedIds = [];

      for (var i = 0; i < rawIds.length; i++) {
        var rawId = rawIds[i];
        var lid;
        var keyB64;
        try {
          lid = Validation_.validateLetterId_(rawId);
          keyB64 = Validation_.validateSealKeyB64_(keysMap[rawId]);
        } catch (fmtErr) {
          rejectedKeys.push({
            letter_id: String(rawId),
            reason: Validation_.sanitizeErrorCode_(fmtErr)
          });
          continue;
        }

        var existingLetter = letterMap[lid];
        if (!existingLetter) {
          skippedUnknownIds.push(lid);
          continue;
        }
        if (existingLetter.status === Config_.STATUSES.CANCELLED) {
          skippedPreservedIds.push(lid);
          continue;
        }
        if (existingLetter.seal_mode !== Config_.SEAL_MODES.UNTIL_DUE) {
          rejectedKeys.push({ letter_id: lid, reason: 'INVALID_PAYLOAD' });
          continue;
        }

        var payloadText = '';
        try {
          payloadText = Storage_.readEncryptedPayload_(existingLetter.encrypted_file_id);
        } catch (readErr) {
          rejectedKeys.push({
            letter_id: lid,
            reason: Validation_.sanitizeErrorCode_(readErr)
          });
          continue;
        }

        // If the exact valid key is already stored, skip safely
        var currentStored = Config_.getSealKey_(lid);
        if (currentStored && currentStored === keyB64) {
          try {
            if (ServerCrypto_.verifyUntilDueKey_(payloadText, currentStored, { id: existingLetter.id })) {
              skippedAlreadyValidCount++;
              continue;
            }
          } catch (ignoredExistingErr) {
            // Fall through to verify candidate key
          }
        }

        // Authenticate candidate key using zero-decryption AES-GCM tag check
        var candidateMatches = false;
        try {
          candidateMatches = ServerCrypto_.verifyUntilDueKey_(payloadText, keyB64, { id: existingLetter.id });
        } catch (verifyErr) {
          rejectedKeys.push({
            letter_id: lid,
            reason: Validation_.sanitizeErrorCode_(verifyErr)
          });
          continue;
        }

        if (!candidateMatches) {
          // Reject bad 32-byte key and NEVER overwrite any existing valid key
          rejectedKeys.push({ letter_id: lid, reason: 'KEY_MISMATCH' });
          continue;
        }

        Config_.setSealKey_(lid, keyB64);
        importedCount++;
      }

      var unlockedFutureCount = 0;
      var heldForReviewCount = 0;
      var remainingMissingKeyIds = [];
      var remainingMissingSentKeyIds = [];
      var importLogWarning = false;
      var importLogErrorCode = '';

      for (var j = 0; j < letters.length; j++) {
        var cur = letters[j];
        if (
          cur.seal_mode !== Config_.SEAL_MODES.UNTIL_DUE ||
          cur.status === Config_.STATUSES.CANCELLED
        ) {
          continue;
        }
        if (cur.status === Config_.STATUSES.SENT) {
          if (!Config_.hasSealKey_(cur.id)) {
            remainingMissingSentKeyIds.push(cur.id);
          }
          continue;
        }

        if (!Config_.hasSealKey_(cur.id)) {
          remainingMissingKeyIds.push(cur.id);
          continue;
        }

        if (cur.last_error_code === 'MISSING_SEAL_KEY') {
          var schedMs = Date.parse(cur.scheduled_at_utc || '');
          var isOverdue = !isNaN(schedMs) && schedMs <= nowMs;
          var mustReview = Boolean(cur.review_required) || isOverdue || opts.holdAllPendingForReview === true;
          if (mustReview) {
            var reasonCode = cur.review_reason || (isOverdue ? 'RESTORED_OVERDUE_REVIEW' : 'RESTORED_REVIEW_REQUIRED');
            Database_.updateLetter_(cur.id, {
              status: Config_.STATUSES.DELIVERY_UNCERTAIN,
              next_retry_at_utc: '',
              review_required: true,
              review_reason: reasonCode,
              last_error_code: reasonCode,
              updated_at_utc: nowIso
            });
            var holdLogRes = tryAppendLog_({
              letter_id: cur.id,
              event_type: 'SEAL_KEY_RESTORED_HOLD_REVIEW',
              timestamp_utc: nowIso,
              attempt_number: cur.attempt_count || 0,
              sanitized_error_code: reasonCode
            });
            if (holdLogRes.logWarning) {
              importLogWarning = true;
              importLogErrorCode = holdLogRes.logErrorCode;
            }
            heldForReviewCount++;
          } else {
            Database_.updateLetter_(cur.id, {
              status: Config_.STATUSES.SEALED,
              next_retry_at_utc: '',
              review_required: false,
              review_reason: '',
              last_error_code: '',
              updated_at_utc: nowIso
            });
            var unlockLogRes = tryAppendLog_({
              letter_id: cur.id,
              event_type: 'SEAL_KEY_RESTORED_UNLOCKED',
              timestamp_utc: nowIso,
              attempt_number: cur.attempt_count || 0,
              sanitized_error_code: ''
            });
            if (unlockLogRes.logWarning) {
              importLogWarning = true;
              importLogErrorCode = unlockLogRes.logErrorCode;
            }
            unlockedFutureCount++;
          }
        } else if (cur.review_required) {
          heldForReviewCount++;
        }
      }

      return {
        ok: true,
        allKeysComplete: (
          remainingMissingKeyIds.length === 0 &&
          remainingMissingSentKeyIds.length === 0 &&
          rejectedKeys.length === 0 &&
          skippedUnknownIds.length === 0 &&
          (importedCount > 0 || skippedAlreadyValidCount > 0)
        ),
        logWarning: importLogWarning,
        logErrorCode: importLogErrorCode,
        importedCount: importedCount,
        skippedAlreadyValidCount: skippedAlreadyValidCount,
        unlockedFutureCount: unlockedFutureCount,
        heldForReviewCount: heldForReviewCount,
        heldOverdueCount: heldForReviewCount,
        remainingMissingKeyIds: remainingMissingKeyIds,
        remainingMissingSentKeyIds: remainingMissingSentKeyIds,
        rejectedKeys: rejectedKeys,
        skippedUnknownIds: skippedUnknownIds,
        skippedPreservedIds: skippedPreservedIds
      };
    } finally {
      try {
        lock.releaseLock();
      } catch (e) {
        // Ignore
      }
    }
  });
}
