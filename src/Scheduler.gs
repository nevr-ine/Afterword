/**
 * Afterword — Time-Driven Scheduler, Concurrency Lock, Retries & Duplicate-Delivery Safeguards
 */
var Scheduler_ = (function () {
  'use strict';

  var TRIGGER_HANDLER = 'runScheduledDelivery';
  var VALID_INTERVALS = [1, 5, 10, 15, 30];

  function getTriggerStatus_() {
    var triggers = ScriptApp.getProjectTriggers();
    var matching = [];
    for (var i = 0; i < triggers.length; i++) {
      if (triggers[i].getHandlerFunction() === TRIGGER_HANDLER) {
        matching.push(triggers[i]);
      }
    }
    var interval = Config_.getSettings_().schedulerIntervalMinutes;
    return {
      installed: matching.length > 0,
      count: matching.length,
      intervalMinutes: interval
    };
  }

  function removeTriggers_() {
    var triggers = ScriptApp.getProjectTriggers();
    var removed = 0;
    for (var i = 0; i < triggers.length; i++) {
      if (triggers[i].getHandlerFunction() === TRIGGER_HANDLER) {
        ScriptApp.deleteTrigger(triggers[i]);
        removed++;
      }
    }
    return removed;
  }

  /**
   * Idempotently ensures a single time-driven trigger exists for runScheduledDelivery.
   * Creates the replacement trigger BEFORE deleting old triggers so a failed creation
   * never destroys an existing working schedule.
   */
  function installTrigger_(intervalMinutes) {
    var interval = parseInt(intervalMinutes, 10) || Config_.DEFAULT_SCHEDULER_INTERVAL_MINUTES;
    if (VALID_INTERVALS.indexOf(interval) === -1) {
      interval = Config_.DEFAULT_SCHEDULER_INTERVAL_MINUTES;
    }

    var lock = LockService.getScriptLock();
    if (!lock.tryLock(15000)) {
      throw new Error('LOCK_BUSY');
    }

    try {
      var existingTriggers = ScriptApp.getProjectTriggers();
      var oldMatching = [];
      for (var i = 0; i < existingTriggers.length; i++) {
        if (existingTriggers[i].getHandlerFunction() === TRIGGER_HANDLER) {
          oldMatching.push(existingTriggers[i]);
        }
      }

      var createdTrigger = null;
      try {
        createdTrigger = ScriptApp.newTrigger(TRIGGER_HANDLER)
          .timeBased()
          .everyMinutes(interval)
          .create();
      } catch (createErr) {
        throw new Error('TRIGGER_INSTALL_FAILED');
      }

      var failedRemovals = 0;
      for (var j = 0; j < oldMatching.length; j++) {
        var oldTr = oldMatching[j];
        if (createdTrigger && oldTr === createdTrigger) {
          continue;
        }
        try {
          ScriptApp.deleteTrigger(oldTr);
        } catch (delErr) {
          failedRemovals++;
        }
      }

      var nowIso = new Date().toISOString();
      Config_.setProp_(Config_.PROP_KEYS.SCHEDULER_INTERVAL, String(interval));
      Config_.setProp_(Config_.PROP_KEYS.SCHEDULER_INSTALLED_AT_UTC, nowIso);
      // Reset trigger-only telemetry on install/reinstall so prior runs cannot spoof health
      Config_.setProp_(Config_.PROP_KEYS.SCHEDULER_LAST_TRIGGER_RUN_UTC, '');
      Config_.setProp_(Config_.PROP_KEYS.SCHEDULER_LAST_TRIGGER_SUCCESS_UTC, '');
      Config_.setProp_(Config_.PROP_KEYS.SCHEDULER_LAST_TRIGGER_STATUS, 'NEVER_RUN');
      Config_.setProp_(Config_.PROP_KEYS.SCHEDULER_LAST_TRIGGER_ERROR_CODE, '');

      var status = getTriggerStatus_();
      status.cleanupWarning = failedRemovals > 0;
      status.failedRemovals = failedRemovals;
      return status;
    } finally {
      try {
        lock.releaseLock();
      } catch (e) {
        // Ignore
      }
    }
  }

  function safeAppendLog_(entry, summary) {
    try {
      Database_.appendDeliveryLog_(entry);
      return true;
    } catch (logErr) {
      if (summary) {
        summary.logErrors = (summary.logErrors || 0) + 1;
      }
      return false;
    }
  }

  function buildAlertIncidentKey_(letter, errorCode) {
    var conflictUpdatedAt = '';
    if (letter && letter.restore_conflict_json) {
      try {
        var parsedConflict = JSON.parse(String(letter.restore_conflict_json));
        if (parsedConflict && parsedConflict.updated_at_utc) {
          conflictUpdatedAt = String(parsedConflict.updated_at_utc);
        }
      } catch (ignoredConflict) {
        // Ignore unparseable conflict JSON
      }
    }
    return [
      String((letter && letter.status) || ''),
      String(errorCode || ''),
      String((letter && letter.attempt_count) || 0),
      String((letter && letter.in_flight_attempt_id) || ''),
      conflictUpdatedAt
    ].join('|');
  }

  function sendAlertOnce_(letter, errorCode, settings) {
    if (!letter || !letter.id) {
      return false;
    }
    var incidentKey = buildAlertIncidentKey_(letter, errorCode);
    if (String(letter.last_alerted_incident || '') === incidentKey) {
      return false;
    }
    if (Mailer_.getRemainingQuota_() < 1) {
      return false;
    }
    try {
      Mailer_.sendFailureAlertEmail_(letter, errorCode, settings);
      Database_.updateLetter_(letter.id, { last_alerted_incident: incidentKey });
      letter.last_alerted_incident = incidentKey;
      return true;
    } catch (e) {
      // Do not fail scheduler loop if alert email cannot be sent
      return false;
    }
  }

  /**
   * Reconciles letters whose MailApp send succeeded in a prior run but whose
   * subsequent spreadsheet status write failed. Prevents duplicate resend.
   */
  function reconcileUncertainMarkers_(nowIso) {
    var markers = Config_.getUncertainMarkers_();
    if (!markers.length) return 0;

    var reconciled = 0;
    for (var i = 0; i < markers.length; i++) {
      var entry = markers[i];
      var isStructured = Boolean(entry && typeof entry === 'object' && entry.letter_id);
      var id = isStructured ? String(entry.letter_id) : String(entry || '');
      if (!id) continue;
      try {
        var letter = Database_.getLetterById_(id);
        if (!letter || letter.status === Config_.STATUSES.CANCELLED) {
          Config_.removeUncertainMarker_(id);
          continue;
        }

        if (isStructured) {
          var mPart = parseInt(entry.part, 10) || 0;
          var mTotal = parseInt(entry.total_parts, 10) || (letter.total_parts_count || 1);
          var mSentBefore = parseInt(entry.sent_before_part, 10) || 0;
          var mAttemptId = String(entry.attempt_id || '');
          var mReason = String(entry.reason || 'POST_SEND_DB_UPDATE_FAILED');
          var mPlanJson = String(entry.plan_json || '');

          if (
            letter.status === Config_.STATUSES.SENT &&
            (letter.sent_parts_count || 0) >= mPart &&
            (letter.in_flight_part || 0) === 0 &&
            letter.part_delivery_state === 'SENT'
          ) {
            Config_.removeUncertainMarker_(id);
            reconciled++;
            continue;
          }

          if (
            (letter.status === Config_.STATUSES.RETRY_PENDING || letter.status === Config_.STATUSES.SEALED) &&
            (letter.sent_parts_count || 0) >= mPart &&
            (letter.in_flight_part || 0) === 0 &&
            letter.part_delivery_state === 'SENT'
          ) {
            Config_.removeUncertainMarker_(id);
            reconciled++;
            continue;
          }

          if (
            letter.status === Config_.STATUSES.SENDING &&
            (letter.sent_parts_count || 0) >= mPart &&
            (letter.in_flight_part || 0) === 0 &&
            letter.part_delivery_state === 'SENT'
          ) {
            var recPatch = {
              status: Config_.STATUSES.RETRY_PENDING,
              next_retry_at_utc: computeNextRetryIso_(Date.parse(nowIso) || Date.now(), 1),
              in_flight_part: 0,
              part_delivery_state: 'SENT',
              in_flight_attempt_id: '',
              last_error_code: '',
              updated_at_utc: nowIso
            };
            if (mPlanJson && !letter.delivery_plan_json) {
              recPatch.delivery_plan_json = mPlanJson;
            }
            Database_.updateLetter_(id, recPatch);
            safeAppendLog_({
              letter_id: id,
              event_type: 'RETRY_SCHEDULED',
              timestamp_utc: nowIso,
              attempt_number: letter.attempt_count || 0,
              sanitized_error_code: 'POST_SEND_DB_RECONCILED'
            }, null);
            Config_.removeUncertainMarker_(id);
            reconciled++;
            continue;
          }

          if (
            letter.status !== Config_.STATUSES.SENT &&
            letter.status !== Config_.STATUSES.CANCELLED
          ) {
            if (letter.status !== Config_.STATUSES.DELIVERY_UNCERTAIN) {
              var uncPatch = {
                status: Config_.STATUSES.DELIVERY_UNCERTAIN,
                next_retry_at_utc: '',
                sent_parts_count: Math.max(letter.sent_parts_count || 0, mSentBefore),
                total_parts_count: Math.max(letter.total_parts_count || 0, mTotal),
                in_flight_part: mPart,
                part_delivery_state: 'UNCERTAIN',
                in_flight_attempt_id: mAttemptId || letter.in_flight_attempt_id || Validation_.generateId_('att_'),
                review_required: true,
                review_reason: mReason,
                last_error_code: mReason,
                updated_at_utc: nowIso
              };
              if (mPlanJson && !letter.delivery_plan_json) {
                uncPatch.delivery_plan_json = mPlanJson;
              }
              Database_.updateLetter_(id, uncPatch);
              safeAppendLog_({
                letter_id: id,
                event_type: 'AMBIGUOUS_DELIVERY',
                timestamp_utc: nowIso,
                attempt_number: mPart || (letter.attempt_count || 0),
                sanitized_error_code: mReason
              }, null);
            } else if (
              (letter.sent_parts_count || 0) < mPart &&
              (letter.part_delivery_state === 'IN_FLIGHT' || letter.part_delivery_state !== 'UNCERTAIN' || !letter.in_flight_part)
            ) {
              var repairUncPatch = {
                sent_parts_count: Math.max(letter.sent_parts_count || 0, mSentBefore),
                total_parts_count: Math.max(letter.total_parts_count || 0, mTotal),
                in_flight_part: mPart,
                part_delivery_state: 'UNCERTAIN',
                in_flight_attempt_id: letter.in_flight_attempt_id || mAttemptId || Validation_.generateId_('att_'),
                updated_at_utc: nowIso
              };
              if (mPlanJson && !letter.delivery_plan_json) {
                repairUncPatch.delivery_plan_json = mPlanJson;
              }
              Database_.updateLetter_(id, repairUncPatch);
            }
          }
          Config_.removeUncertainMarker_(id);
          reconciled++;
        } else {
          if (
            letter.status !== Config_.STATUSES.SENT &&
            letter.status !== Config_.STATUSES.CANCELLED &&
            letter.status !== Config_.STATUSES.DELIVERY_UNCERTAIN
          ) {
            if (letter.part_delivery_state === 'IN_FLIGHT' && (letter.in_flight_part || 0) > 0) {
              Database_.updateLetter_(id, {
                status: Config_.STATUSES.DELIVERY_UNCERTAIN,
                next_retry_at_utc: '',
                in_flight_part: letter.in_flight_part,
                total_parts_count: letter.total_parts_count || 1,
                part_delivery_state: 'UNCERTAIN',
                in_flight_attempt_id: letter.in_flight_attempt_id || Validation_.generateId_('att_'),
                review_required: true,
                review_reason: 'POST_SEND_DB_UPDATE_FAILED',
                last_error_code: 'POST_SEND_DB_UPDATE_FAILED',
                updated_at_utc: nowIso
              });
            } else {
              Database_.updateLetter_(id, {
                status: Config_.STATUSES.DELIVERY_UNCERTAIN,
                next_retry_at_utc: '',
                in_flight_part: 0,
                part_delivery_state: (letter.sent_parts_count || 0) > 0 ? 'SENT' : 'NOT_SENT',
                in_flight_attempt_id: '',
                review_required: true,
                review_reason: 'POST_SEND_DB_UPDATE_FAILED',
                last_error_code: 'POST_SEND_DB_UPDATE_FAILED',
                updated_at_utc: nowIso
              });
            }
            safeAppendLog_({
              letter_id: id,
              event_type: 'AMBIGUOUS_DELIVERY',
              timestamp_utc: nowIso,
              attempt_number: letter.attempt_count || 0,
              sanitized_error_code: 'POST_SEND_DB_UPDATE_FAILED'
            }, null);
          }
          Config_.removeUncertainMarker_(id);
          reconciled++;
        }
      } catch (e) {
        // Keep marker in Script Properties until DB becomes writable again
      }
    }
    return reconciled;
  }

  function isPermanentReadError_(err) {
    var msg = (err && err.message ? String(err.message) : String(err || '')).toUpperCase();
    return (
      msg.indexOf('INVALID_PAYLOAD') !== -1 ||
      msg.indexOf('PLAINTEXT_FORBIDDEN') !== -1 ||
      msg.indexOf('PAYLOAD_TOO_LARGE') !== -1 ||
      msg.indexOf('EMPTY_FILE_ID') !== -1 ||
      msg.indexOf('EMPTY_CONTENT') !== -1
    );
  }

  function isAmbiguousSendError_(err) {
    var msg = (err && err.message ? String(err.message) : String(err || '')).toUpperCase();
    return (
      msg.indexOf('PART_SEND_TIMEOUT') !== -1 ||
      msg.indexOf('TIMEOUT') !== -1 ||
      msg.indexOf('TIMED OUT') !== -1 ||
      msg.indexOf('DEADLINE') !== -1 ||
      msg.indexOf('MAXIMUM EXECUTION TIME') !== -1 ||
      msg.indexOf('ECONNRESET') !== -1 ||
      msg.indexOf('ETIMEDOUT') !== -1 ||
      msg.indexOf('SOCKET') !== -1 ||
      msg.indexOf('CONNECTION RESET') !== -1 ||
      msg.indexOf('AMBIGUOUS') !== -1
    );
  }

  function isPermanentSendError_(err) {
    var msg = (err && err.message ? String(err.message) : String(err || '')).toUpperCase();
    return (
      msg.indexOf('INVALID_RECIPIENT') !== -1 ||
      msg.indexOf('FORBIDDEN_RECIPIENT') !== -1 ||
      msg.indexOf('RECIPIENT_MISMATCH') !== -1 ||
      msg.indexOf('LEGACY_RECIPIENT_CONFIRM_REQUIRED') !== -1 ||
      msg.indexOf('EMAIL_BODY_TOO_LARGE') !== -1 ||
      msg.indexOf('BODY SIZE') !== -1 ||
      msg.indexOf('MESSAGE SIZE') !== -1 ||
      msg.indexOf('INVALID EMAIL') !== -1 ||
      msg.indexOf('TOO LARGE') !== -1 ||
      (msg.indexOf('ATTACHMENT') !== -1 && msg.indexOf('LARGE') !== -1)
    );
  }

  function isDefinitePreSendRejection_(err) {
    var code = Validation_.sanitizeErrorCode_(err);
    if (code === 'QUOTA_EXHAUSTED') {
      return true;
    }
    return isPermanentSendError_(err);
  }

  function computeNextRetryIso_(nowMs, attemptCount) {
    var idx = Math.max(0, Math.min(attemptCount - 1, Config_.BACKOFF_MINUTES.length - 1));
    var delayMs = Config_.BACKOFF_MINUTES[idx] * 60 * 1000;
    return new Date(nowMs + delayMs).toISOString();
  }

  function hasLegacyPartRetry_(id, part) {
    var logs;
    try {
      logs = Database_.listDeliveryLogs_();
    } catch (unavailableLog) {
      return false;
    }
    for (var i = logs.length - 1; i >= 0; i--) {
      var event = logs[i];
      if (event.letter_id !== id) continue;
      if (event.event_type === 'PART_RESEND_QUEUED') return event.attempt_number === part;
      if (/^(ATTEMPT_STARTED|DELIVERY_|PART_CONFIRMED|LETTER_CANCELLED)/.test(event.event_type)) return false;
    }
    return false;
  }

  function processDueLetters_(options) {
    var opts = options || {};
    var isTrigger = opts.source === 'TRIGGER';
    var startMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
    var startIso = new Date(startMs).toISOString();

    if (!Config_.isInitialized_()) {
      return {
        ok: false,
        skipped: true,
        reason: 'NOT_INITIALIZED',
        source: isTrigger ? 'TRIGGER' : 'MANUAL',
        processed: 0,
        sent: 0,
        deferredQuota: 0,
        retried: 0,
        failed: 0,
        uncertain: 0
      };
    }

    var lock = LockService.getScriptLock();
    var locked = lock.tryLock(15000);
    if (!locked) {
      Config_.setProp_(Config_.PROP_KEYS.SCHEDULER_LAST_RUN_UTC, startIso);
      Config_.setProp_(Config_.PROP_KEYS.SCHEDULER_LAST_STATUS, 'LOCK_BUSY');
      Config_.setProp_(Config_.PROP_KEYS.SCHEDULER_LAST_ERROR_CODE, 'LOCK_BUSY');
      if (isTrigger) {
        Config_.setProp_(Config_.PROP_KEYS.SCHEDULER_LAST_TRIGGER_RUN_UTC, startIso);
        Config_.setProp_(Config_.PROP_KEYS.SCHEDULER_LAST_TRIGGER_STATUS, 'LOCK_BUSY');
        Config_.setProp_(Config_.PROP_KEYS.SCHEDULER_LAST_TRIGGER_ERROR_CODE, 'LOCK_BUSY');
      }
      return {
        ok: false,
        skipped: true,
        reason: 'LOCK_BUSY',
        source: isTrigger ? 'TRIGGER' : 'MANUAL',
        processed: 0,
        sent: 0,
        deferredQuota: 0,
        retried: 0,
        failed: 0,
        uncertain: 0
      };
    }

    var summary = {
      ok: true,
      skipped: false,
      reason: '',
      source: isTrigger ? 'TRIGGER' : 'MANUAL',
      processed: 0,
      sent: 0,
      deferredQuota: 0,
      retried: 0,
      failed: 0,
      uncertain: 0,
      logErrors: 0,
      staleDetected: 0,
      reconciledMarkers: 0,
      runAtUtc: startIso
    };

    try {
      Config_.setProp_(Config_.PROP_KEYS.SCHEDULER_LAST_RUN_UTC, startIso);
      if (isTrigger) {
        Config_.setProp_(Config_.PROP_KEYS.SCHEDULER_LAST_TRIGGER_RUN_UTC, startIso);
      }
      summary.reconciledMarkers = reconcileUncertainMarkers_(startIso);

      var settings = Config_.getSettings_();
      var letters = Database_.listLetters_();
      var deferredAlerts = [];
      var justMailUncertainIds = {};

      // 1. Detect stale SENDING leases from previous crashed/timed-out runs
      var staleCutoffMs = Config_.SENDING_STALE_MINUTES * 60 * 1000;
      for (var s = 0; s < letters.length; s++) {
        var l = letters[s];
        if (l.status === Config_.STATUSES.SENDING) {
          var attemptMs = Date.parse(l.last_attempt_at_utc || l.updated_at_utc || '');
          if (isNaN(attemptMs) || (startMs - attemptMs) >= staleCutoffMs) {
            // Only treat as uncertain if MailApp invocation had actually begun (IN_FLIGHT >= 1)
            if (l.part_delivery_state === 'IN_FLIGHT' && (l.in_flight_part || 0) >= 1) {
              var stalePart = l.in_flight_part;
              var staleTotal = Math.max(l.total_parts_count || 1, stalePart);
              var staleAttemptId = l.in_flight_attempt_id || Validation_.generateId_('att_');
              var staleUpdated = Database_.updateLetter_(l.id, {
                status: Config_.STATUSES.DELIVERY_UNCERTAIN,
                next_retry_at_utc: '',
                in_flight_part: stalePart,
                total_parts_count: staleTotal,
                part_delivery_state: 'UNCERTAIN',
                in_flight_attempt_id: staleAttemptId,
                review_required: true,
                review_reason: 'STALE_SENDING_LEASE',
                last_error_code: 'STALE_SENDING_LEASE',
                updated_at_utc: startIso
              });
              safeAppendLog_({
                letter_id: l.id,
                event_type: 'AMBIGUOUS_DELIVERY',
                timestamp_utc: startIso,
                attempt_number: l.attempt_count || 0,
                sanitized_error_code: 'STALE_SENDING_LEASE'
              }, summary);
              deferredAlerts.push({ letterId: staleUpdated.id, errorCode: 'STALE_SENDING_LEASE' });
              summary.staleDetected++;
              summary.uncertain++;
              letters[s] = staleUpdated;
            } else {
              // Interrupted during preparation before MailApp was ever called -> safe auto-retry without faking 1/1
              var prepRecovered = Database_.updateLetter_(l.id, {
                status: Config_.STATUSES.RETRY_PENDING,
                next_retry_at_utc: startIso,
                in_flight_part: 0,
                part_delivery_state: l.sent_parts_count > 0 ? 'SENT' : 'NOT_SENT',
                in_flight_attempt_id: '',
                last_error_code: 'PREP_INTERRUPTED',
                updated_at_utc: startIso
              });
              safeAppendLog_({
                letter_id: l.id,
                event_type: 'RETRY_SCHEDULED',
                timestamp_utc: startIso,
                attempt_number: l.attempt_count || 0,
                sanitized_error_code: 'PREP_INTERRUPTED'
              }, summary);
              summary.staleDetected++;
              letters[s] = prepRecovered;
            }
          }
        }
      }

      // 2. Collect due SEALED and RETRY_PENDING letters (oldest scheduled first)
      var due = [];
      for (var i = 0; i < letters.length; i++) {
        var item = letters[i];
        var scheduledMs = Date.parse(item.scheduled_at_utc || '');
        if (isNaN(scheduledMs) || scheduledMs > startMs) {
          continue;
        }
        if (item.status === Config_.STATUSES.SEALED) {
          due.push(item);
        } else if (item.status === Config_.STATUSES.RETRY_PENDING) {
          var nextRetryMs = item.next_retry_at_utc ? Date.parse(item.next_retry_at_utc) : 0;
          if (!item.next_retry_at_utc || isNaN(nextRetryMs) || nextRetryMs <= startMs) {
            due.push(item);
          }
        }
      }

      due.sort(function (a, b) {
        return Date.parse(a.scheduled_at_utc) - Date.parse(b.scheduled_at_utc);
      });

      // 3. Process due letters within execution time budget
      for (var d = 0; d < due.length; d++) {
        var nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
        if ((nowMs - startMs) >= Config_.SCHEDULER_TIME_BUDGET_MS) {
          break;
        }

        var current = Database_.getLetterById_(due[d].id);
        if (!current) continue;
        if (
          current.status !== Config_.STATUSES.SEALED &&
          current.status !== Config_.STATUSES.RETRY_PENDING
        ) {
          continue;
        }

        var nowIso = new Date(nowMs).toISOString();
        if (current.review_required) {
          Database_.updateLetter_(current.id, {
            status: Config_.STATUSES.DELIVERY_UNCERTAIN,
            next_retry_at_utc: '',
            review_required: true,
            review_reason: current.review_reason || 'RESTORED_REVIEW_REQUIRED',
            last_error_code: current.review_reason || 'RESTORED_REVIEW_REQUIRED',
            updated_at_utc: nowIso
          });
          summary.uncertain++;
          continue;
        }
        if (current.seal_mode === Config_.SEAL_MODES.UNTIL_DUE && !Config_.hasSealKey_(current.id)) {
          Database_.updateLetter_(current.id, {
            status: Config_.STATUSES.DELIVERY_UNCERTAIN,
            next_retry_at_utc: '',
            last_error_code: 'MISSING_SEAL_KEY',
            updated_at_utc: nowIso
          });
          safeAppendLog_({
            letter_id: current.id,
            event_type: 'MISSING_SEAL_KEY',
            timestamp_utc: nowIso,
            attempt_number: current.attempt_count || 0,
            sanitized_error_code: 'MISSING_SEAL_KEY'
          }, summary);
          summary.uncertain++;
          continue;
        }

        var quota = Mailer_.getRemainingQuota_();
        if (quota < 1) {
          var quotaRetryIso = new Date(nowMs + Config_.QUOTA_RETRY_MINUTES * 60 * 1000).toISOString();
          Database_.updateLetter_(current.id, {
            status: Config_.STATUSES.RETRY_PENDING,
            next_retry_at_utc: quotaRetryIso,
            last_error_code: 'QUOTA_EXHAUSTED',
            updated_at_utc: nowIso
          });
          safeAppendLog_({
            letter_id: current.id,
            event_type: 'QUOTA_DEFERRED',
            timestamp_utc: nowIso,
            attempt_number: current.attempt_count || 0,
            sanitized_error_code: 'QUOTA_EXHAUSTED'
          }, summary);
          summary.deferredQuota++;
          summary.processed++;
          continue;
        }

        var nextAttempt = (current.attempt_count || 0) + 1;
        summary.processed++;

        // Preparation phase: read Drive payload, validate metadata, decrypt & plan BEFORE entering SENDING/IN_FLIGHT
        var payloadText = '';
        var parsedEnvelope = null;
        try {
          payloadText = Storage_.readEncryptedPayload_(current.encrypted_file_id);
          parsedEnvelope = Validation_.validateEncryptedEnvelope_(payloadText).envelope;
        } catch (readErr) {
          var readCode = Validation_.sanitizeErrorCode_(readErr);
          if (readCode === 'INTERNAL_ERROR' || readCode === 'INVALID_PAYLOAD') {
            readCode = 'PAYLOAD_READ_ERROR';
          }
          var permanentRead = isPermanentReadError_(readErr) || nextAttempt >= Config_.MAX_DELIVERY_ATTEMPTS;
          if (!permanentRead) {
            var readRetryIso = computeNextRetryIso_(nowMs, nextAttempt);
            Database_.updateLetter_(current.id, {
              status: Config_.STATUSES.RETRY_PENDING,
              attempt_count: nextAttempt,
              last_attempt_at_utc: nowIso,
              next_retry_at_utc: readRetryIso,
              last_error_code: readCode,
              updated_at_utc: nowIso
            });
            safeAppendLog_({
              letter_id: current.id,
              event_type: 'RETRY_SCHEDULED',
              timestamp_utc: nowIso,
              attempt_number: nextAttempt,
              sanitized_error_code: readCode
            }, summary);
            summary.retried++;
          } else {
            var failedRead = Database_.updateLetter_(current.id, {
              status: Config_.STATUSES.FAILED,
              attempt_count: nextAttempt,
              last_attempt_at_utc: nowIso,
              next_retry_at_utc: '',
              last_error_code: readCode,
              updated_at_utc: nowIso
            });
            safeAppendLog_({
              letter_id: current.id,
              event_type: 'DELIVERY_FAILED',
              timestamp_utc: nowIso,
              attempt_number: nextAttempt,
              sanitized_error_code: readCode
            }, summary);
            deferredAlerts.push({ letterId: failedRead.id, errorCode: readCode });
            summary.failed++;
          }
          continue;
        }

        // For UNTIL_DUE mode, cross-check envelope vs DB metadata & UTC clock BEFORE decrypting
        var decryptedPlaintext = null;
        var pinnedRecipient = '';
        if (current.seal_mode === Config_.SEAL_MODES.UNTIL_DUE) {
          var holdMismatch = function (reasonCode) {
            Database_.updateLetter_(current.id, {
              status: Config_.STATUSES.DELIVERY_UNCERTAIN,
              attempt_count: current.attempt_count || 0,
              next_retry_at_utc: '',
              review_required: true,
              review_reason: reasonCode,
              last_error_code: reasonCode,
              updated_at_utc: nowIso
            });
            safeAppendLog_({
              letter_id: current.id,
              event_type: 'METADATA_MISMATCH',
              timestamp_utc: nowIso,
              attempt_number: current.attempt_count || 0,
              sanitized_error_code: reasonCode
            }, summary);
            summary.uncertain++;
          };

          if (
            parsedEnvelope.mode !== Config_.SEAL_MODES.UNTIL_DUE ||
            (parsedEnvelope.letter_id && parsedEnvelope.letter_id !== current.id)
          ) {
            holdMismatch('ENVELOPE_MISMATCH');
            continue;
          }

          var sheetSchedIso = '';
          var envSchedIso = '';
          try {
            sheetSchedIso = Validation_.validateIsoUtc_(current.scheduled_at_utc);
            envSchedIso = parsedEnvelope.scheduled_at_utc
              ? Validation_.validateIsoUtc_(parsedEnvelope.scheduled_at_utc)
              : '';
          } catch (dateErr) {
            holdMismatch('SCHEDULE_MISMATCH');
            continue;
          }
          if (envSchedIso && sheetSchedIso !== envSchedIso) {
            holdMismatch('SCHEDULE_MISMATCH');
            continue;
          }

          // Server UTC gate (checks both sheet schedule and sealed envelope schedule)
          var effectiveDueMs = Math.max(
            Date.parse(sheetSchedIso),
            envSchedIso ? Date.parse(envSchedIso) : 0
          );
          if (isNaN(effectiveDueMs) || effectiveDueMs > nowMs) {
            Database_.updateLetter_(current.id, {
              status: Config_.STATUSES.SEALED,
              attempt_count: current.attempt_count || 0,
              next_retry_at_utc: '',
              last_error_code: '',
              updated_at_utc: nowIso
            });
            continue;
          }

          try {
            pinnedRecipient = Auth_.assertAllowedLetterRecipient_(current, parsedEnvelope, settings);
          } catch (recErr) {
            var recCode = Validation_.sanitizeErrorCode_(recErr);
            if (recCode !== 'RECIPIENT_MISMATCH' && recCode !== 'LEGACY_RECIPIENT_CONFIRM_REQUIRED') {
              recCode = 'RECIPIENT_MISMATCH';
            }
            holdMismatch(recCode);
            continue;
          }

          var sealKeyB64 = Config_.getSealKey_(current.id);
          if (!sealKeyB64) {
            Database_.updateLetter_(current.id, {
              status: Config_.STATUSES.DELIVERY_UNCERTAIN,
              attempt_count: current.attempt_count || 0,
              next_retry_at_utc: '',
              last_error_code: 'MISSING_SEAL_KEY',
              updated_at_utc: nowIso
            });
            safeAppendLog_({
              letter_id: current.id,
              event_type: 'MISSING_SEAL_KEY',
              timestamp_utc: nowIso,
              attempt_number: current.attempt_count || 0,
              sanitized_error_code: 'MISSING_SEAL_KEY'
            }, summary);
            summary.uncertain++;
            continue;
          }

          try {
            decryptedPlaintext = ServerCrypto_.decryptUntilDue_(
              parsedEnvelope,
              sealKeyB64,
              current,
              nowMs
            );
          } catch (decErr) {
            var decCode = Validation_.sanitizeErrorCode_(decErr);
            if (decCode === 'NOT_DUE_YET') {
              Database_.updateLetter_(current.id, {
                status: Config_.STATUSES.SEALED,
                attempt_count: current.attempt_count || 0,
                next_retry_at_utc: '',
                last_error_code: '',
                updated_at_utc: nowIso
              });
              continue;
            }
            if (decCode === 'SCHEDULE_MISMATCH' || decCode === 'RECIPIENT_MISMATCH' || decCode === 'ENVELOPE_MISMATCH') {
              holdMismatch(decCode);
              continue;
            }
            var failedDec = Database_.updateLetter_(current.id, {
              status: Config_.STATUSES.FAILED,
              attempt_count: nextAttempt,
              last_attempt_at_utc: nowIso,
              next_retry_at_utc: '',
              last_error_code: decCode,
              updated_at_utc: nowIso
            });
            safeAppendLog_({
              letter_id: current.id,
              event_type: 'DELIVERY_FAILED',
              timestamp_utc: nowIso,
              attempt_number: nextAttempt,
              sanitized_error_code: decCode
            }, summary);
            deferredAlerts.push({ letterId: failedDec.id, errorCode: decCode });
            summary.failed++;
            continue;
          }
        }

        // Helper for post-send / ambiguous MailApp call outcome protection
        var markAmbiguousPostSend = function (confirmedPartsCount, totalPartsCount, uncertainPartNo, reasonCode, attemptToken, persistedPlanJson) {
          var partsOk = typeof confirmedPartsCount === 'number' ? confirmedPartsCount : (current.sent_parts_count || 0);
          var partsTot = typeof totalPartsCount === 'number' ? totalPartsCount : (current.total_parts_count || 1);
          var uPart = typeof uncertainPartNo === 'number' ? uncertainPartNo : (partsOk + 1);
          var rCode = reasonCode || 'POST_SEND_DB_UPDATE_FAILED';
          if (rCode === 'PART_SEND_TIMEOUT' || rCode === 'MAIL_SEND_UNCERTAIN') {
            justMailUncertainIds[current.id] = true;
          }
          var aToken = attemptToken || Validation_.generateId_('att_');

          Config_.addUncertainMarker_({
            letter_id: current.id,
            part: uPart,
            total_parts: partsTot,
            sent_before_part: partsOk,
            attempt_id: aToken,
            reason: rCode,
            plan_json: persistedPlanJson || ''
          });
          var uncertainMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
          var uncertainIso = new Date(uncertainMs).toISOString();
          try {
            var latest = Database_.getLetterById_(current.id);
            if (
              latest &&
              latest.status === Config_.STATUSES.SENT &&
              (latest.sent_parts_count || 0) >= uPart &&
              (latest.in_flight_part || 0) === 0 &&
              latest.part_delivery_state === 'SENT'
            ) {
              Config_.removeUncertainMarker_(current.id);
              summary.sent++;
              return;
            }
            if (
              latest &&
              latest.status === Config_.STATUSES.SENDING &&
              (latest.sent_parts_count || 0) >= uPart &&
              (latest.in_flight_part || 0) === 0 &&
              latest.part_delivery_state === 'SENT'
            ) {
              var recPatch = {
                status: Config_.STATUSES.RETRY_PENDING,
                next_retry_at_utc: computeNextRetryIso_(uncertainMs, 1),
                in_flight_part: 0,
                part_delivery_state: 'SENT',
                in_flight_attempt_id: '',
                last_error_code: '',
                updated_at_utc: uncertainIso
              };
              if (persistedPlanJson && !latest.delivery_plan_json) {
                recPatch.delivery_plan_json = persistedPlanJson;
              }
              Database_.updateLetter_(current.id, recPatch);
              safeAppendLog_({
                letter_id: current.id,
                event_type: 'RETRY_SCHEDULED',
                timestamp_utc: uncertainIso,
                attempt_number: latest.attempt_count || 0,
                sanitized_error_code: 'POST_SEND_DB_RECONCILED'
              }, summary);
              Config_.removeUncertainMarker_(current.id);
              summary.retried++;
              return;
            }

            var uncPatch = {
              status: Config_.STATUSES.DELIVERY_UNCERTAIN,
              sent_parts_count: partsOk,
              total_parts_count: partsTot,
              in_flight_part: uPart,
              part_delivery_state: 'UNCERTAIN',
              in_flight_attempt_id: aToken,
              next_retry_at_utc: '',
              review_required: true,
              review_reason: rCode,
              last_error_code: rCode,
              updated_at_utc: uncertainIso
            };
            if (persistedPlanJson) {
              uncPatch.delivery_plan_json = persistedPlanJson;
            }
            Database_.updateLetter_(current.id, uncPatch);
            safeAppendLog_({
              letter_id: current.id,
              event_type: 'AMBIGUOUS_DELIVERY',
              timestamp_utc: uncertainIso,
              attempt_number: uPart,
              sanitized_error_code: rCode
            }, summary);
            Config_.removeUncertainMarker_(current.id);
          } catch (ignoredFallbackErr) {
            // Marker remains in UNCERTAIN_LETTER_IDS for next run reconciliation
          }
          summary.uncertain++;
        };

        var handlePreSendException = function (preErr, partsSentCount, totalPartsCount, persistedPlanJson) {
          var sendCode = Validation_.sanitizeErrorCode_(preErr);
          if (sendCode === 'INTERNAL_ERROR') sendCode = 'MAIL_SEND_FAILED';
          var permanent = isPermanentSendError_(preErr) || nextAttempt >= Config_.MAX_DELIVERY_ATTEMPTS;
          var patchBase = {
            attempt_count: nextAttempt,
            last_attempt_at_utc: nowIso,
            sent_parts_count: partsSentCount,
            total_parts_count: totalPartsCount,
            in_flight_part: 0,
            part_delivery_state: partsSentCount > 0 ? 'SENT' : 'NOT_SENT',
            in_flight_attempt_id: ''
          };
          if (persistedPlanJson) {
            patchBase.delivery_plan_json = persistedPlanJson;
          }

          if (sendCode === 'QUOTA_EXHAUSTED') {
            var qNextIso = new Date(nowMs + Config_.QUOTA_RETRY_MINUTES * 60 * 1000).toISOString();
            patchBase.status = Config_.STATUSES.RETRY_PENDING;
            patchBase.attempt_count = current.attempt_count || 0;
            patchBase.next_retry_at_utc = qNextIso;
            patchBase.last_error_code = 'QUOTA_EXHAUSTED';
            patchBase.updated_at_utc = nowIso;
            Database_.updateLetter_(current.id, patchBase);
            safeAppendLog_({
              letter_id: current.id,
              event_type: 'QUOTA_DEFERRED',
              timestamp_utc: nowIso,
              attempt_number: current.attempt_count || 0,
              sanitized_error_code: 'QUOTA_EXHAUSTED'
            }, summary);
            summary.deferredQuota++;
          } else if (!permanent) {
            var retryIso = computeNextRetryIso_(nowMs, nextAttempt);
            patchBase.status = Config_.STATUSES.RETRY_PENDING;
            patchBase.next_retry_at_utc = retryIso;
            patchBase.last_error_code = sendCode;
            patchBase.updated_at_utc = nowIso;
            Database_.updateLetter_(current.id, patchBase);
            safeAppendLog_({
              letter_id: current.id,
              event_type: 'RETRY_SCHEDULED',
              timestamp_utc: nowIso,
              attempt_number: nextAttempt,
              sanitized_error_code: sendCode
            }, summary);
            summary.retried++;
          } else {
            patchBase.status = Config_.STATUSES.FAILED;
            patchBase.next_retry_at_utc = '';
            patchBase.last_error_code = sendCode;
            patchBase.updated_at_utc = nowIso;
            var failedRecord = Database_.updateLetter_(current.id, patchBase);
            safeAppendLog_({
              letter_id: current.id,
              event_type: 'DELIVERY_FAILED',
              timestamp_utc: nowIso,
              attempt_number: nextAttempt,
              sanitized_error_code: sendCode
            }, summary);
            deferredAlerts.push({ letterId: failedRecord.id, errorCode: sendCode });
            summary.failed++;
          }
        };

        var handlePostMailCallException = function (sendErr, partsSentCount, totalPartsCount, partNo, attemptToken, persistedPlanJson) {
          // Any non-definite-pre-send error thrown by/after MailApp.sendEmail cannot be assumed unsent
          if (!isDefinitePreSendRejection_(sendErr)) {
            var reason = isAmbiguousSendError_(sendErr) ? 'PART_SEND_TIMEOUT' : 'MAIL_SEND_UNCERTAIN';
            markAmbiguousPostSend(partsSentCount, totalPartsCount, partNo, reason, attemptToken, persistedPlanJson);
            return;
          }
          handlePreSendException(sendErr, partsSentCount, totalPartsCount, persistedPlanJson);
        };

        // Attempt email delivery
        if (current.seal_mode === Config_.SEAL_MODES.UNTIL_DUE) {
          var plan;
          try {
            plan = Mailer_.planPlaintextEmailParts_(current, decryptedPlaintext, settings);
          } catch (planErr) {
            var planCode = Validation_.sanitizeErrorCode_(planErr);
            if (planCode !== 'LEGACY_MULTIPART_PLAN_MISSING' && planCode !== 'INVALID_METADATA') {
              planCode = 'LEGACY_MULTIPART_PLAN_MISSING';
            }
            var planHeld = Database_.updateLetter_(current.id, {
              status: Config_.STATUSES.DELIVERY_UNCERTAIN,
              next_retry_at_utc: '',
              in_flight_part: 0,
              part_delivery_state: (current.sent_parts_count || 0) > 0 ? 'SENT' : 'NOT_SENT',
              in_flight_attempt_id: '',
              review_required: true,
              review_reason: planCode,
              last_error_code: planCode,
              updated_at_utc: nowIso
            });
            safeAppendLog_({
              letter_id: current.id,
              event_type: 'METADATA_MISMATCH',
              timestamp_utc: nowIso,
              attempt_number: current.attempt_count || 0,
              sanitized_error_code: planCode
            }, summary);
            deferredAlerts.push({ letterId: planHeld.id, errorCode: planCode });
            summary.uncertain++;
            continue;
          }

          var parts = plan.parts;
          var totalParts = parts.length;
          var planJson = JSON.stringify(plan.deliveryPlan);
          var rawSentParts = parseInt(current.sent_parts_count, 10) || 0;
          var rawTotalParts = parseInt(current.total_parts_count, 10) || 0;
          var curInFlight = parseInt(current.in_flight_part, 10) || 0;
          var curAttemptId = String(current.in_flight_attempt_id || '').trim();
          var hasContradictoryState = (
            rawSentParts < 0 ||
            rawSentParts > totalParts ||
            (rawTotalParts > 0 && rawTotalParts !== totalParts) ||
            curInFlight > 0 ||
            Boolean(curAttemptId) ||
            (rawSentParts > 0 && current.part_delivery_state !== 'SENT') ||
            (rawSentParts === totalParts && (Boolean(current.review_required) || current.part_delivery_state !== 'SENT'))
          );
          if (hasContradictoryState) {
            var evidenceHold = {
              status: Config_.STATUSES.DELIVERY_UNCERTAIN,
              next_retry_at_utc: '',
              review_required: true,
              review_reason: 'INCOMPLETE_DELIVERY_EVIDENCE',
              last_error_code: 'INCOMPLETE_DELIVERY_EVIDENCE',
              updated_at_utc: nowIso
            };
            // Older versions cleared the part number after an explicit retry. Recover the
            // inbox confirmation step only when the original retry is still in the journal.
            if (current.part_delivery_state === 'NOT_SENT' && rawSentParts > 0 && rawSentParts < totalParts &&
                rawTotalParts === totalParts && !curInFlight && !curAttemptId && current.delivery_plan_json &&
                hasLegacyPartRetry_(current.id, rawSentParts + 1)) {
              evidenceHold.part_delivery_state = 'UNCERTAIN';
              evidenceHold.in_flight_part = rawSentParts + 1;
              evidenceHold.in_flight_attempt_id = Validation_.generateId_('att_');
            }
            var badCounterHeld = Database_.updateLetter_(current.id, evidenceHold);
            safeAppendLog_({
              letter_id: current.id,
              event_type: 'METADATA_MISMATCH',
              timestamp_utc: nowIso,
              attempt_number: current.attempt_count || 0,
              sanitized_error_code: 'INCOMPLETE_DELIVERY_EVIDENCE'
            }, summary);
            deferredAlerts.push({ letterId: badCounterHeld.id, errorCode: 'INCOMPLETE_DELIVERY_EVIDENCE' });
            summary.uncertain++;
            continue;
          }
          var startPartIdx = rawSentParts;
          var allPartsSent = (startPartIdx >= totalParts);
          var abortedWithOutcome = false;

          for (var p = startPartIdx; p < totalParts; p++) {
            var currentPartNo = p + 1;
            if (p > startPartIdx && Mailer_.getRemainingQuota_() < 1) {
              handlePreSendException(new Error('QUOTA_EXHAUSTED'), p, totalParts, planJson);
              abortedWithOutcome = true;
              break;
            }

            // Persist per-part IN_FLIGHT lease, attempt token, and frozen plan BEFORE calling MailApp
            var partAttemptToken = Validation_.generateId_('att_');
            var partStartIso = new Date(typeof opts.nowMs === 'number' ? opts.nowMs : Date.now()).toISOString();
            try {
              Database_.updateLetter_(current.id, {
                status: Config_.STATUSES.SENDING,
                attempt_count: nextAttempt,
                sent_parts_count: p,
                total_parts_count: totalParts,
                in_flight_part: currentPartNo,
                part_delivery_state: 'IN_FLIGHT',
                in_flight_attempt_id: partAttemptToken,
                delivery_plan_json: planJson,
                next_retry_at_utc: '',
                last_error_code: '',
                last_attempt_at_utc: partStartIso,
                updated_at_utc: partStartIso
              });
            } catch (preDbErr) {
              handlePreSendException(new Error('DB_UPDATE_FAILED'), p, totalParts, '');
              abortedWithOutcome = true;
              break;
            }

            if (p === startPartIdx) {
              safeAppendLog_({
                letter_id: current.id,
                event_type: 'ATTEMPT_STARTED',
                timestamp_utc: partStartIso,
                attempt_number: nextAttempt,
                sanitized_error_code: ''
              }, summary);
            }

            try {
              Mailer_.sendPreparedPlaintextPart_(pinnedRecipient, parts[p]);
            } catch (partSendErr) {
              handlePostMailCallException(partSendErr, p, totalParts, currentPartNo, partAttemptToken, planJson);
              abortedWithOutcome = true;
              break;
            }

            if (p < totalParts - 1) {
              var partIso = new Date(typeof opts.nowMs === 'number' ? opts.nowMs : Date.now()).toISOString();
              try {
                Database_.updateLetter_(current.id, {
                  sent_parts_count: p + 1,
                  total_parts_count: totalParts,
                  in_flight_part: 0,
                  part_delivery_state: 'SENT',
                  in_flight_attempt_id: '',
                  delivery_plan_json: planJson,
                  updated_at_utc: partIso
                });
              } catch (partDbErr) {
                markAmbiguousPostSend(p, totalParts, currentPartNo, 'POST_SEND_DB_UPDATE_FAILED', partAttemptToken, planJson);
                abortedWithOutcome = true;
                break;
              }
              safeAppendLog_({
                letter_id: current.id,
                event_type: 'DELIVERY_PART_SENT',
                timestamp_utc: partIso,
                attempt_number: currentPartNo,
                sanitized_error_code: ''
              }, summary);
            } else {
              allPartsSent = true;
            }
          }

          if (abortedWithOutcome || !allPartsSent) {
            continue;
          }

          var sentAtIsoMulti = new Date(typeof opts.nowMs === 'number' ? opts.nowMs : Date.now()).toISOString();
          var markedSentMulti = false;
          try {
            Database_.updateLetter_(current.id, {
              status: Config_.STATUSES.SENT,
              sent_at_utc: sentAtIsoMulti,
              sent_parts_count: totalParts,
              total_parts_count: totalParts,
              in_flight_part: 0,
              part_delivery_state: 'SENT',
              in_flight_attempt_id: '',
              delivery_plan_json: planJson,
              next_retry_at_utc: '',
              review_required: false,
              review_reason: '',
              last_error_code: '',
              last_alerted_incident: '',
              updated_at_utc: sentAtIsoMulti
            });
            markedSentMulti = true;
            summary.sent++;
          } catch (postDbErrMulti) {
            markAmbiguousPostSend(totalParts - 1, totalParts, totalParts, 'POST_SEND_DB_UPDATE_FAILED', partAttemptToken, planJson);
          }
          if (markedSentMulti) {
            safeAppendLog_({
              letter_id: current.id,
              event_type: 'DELIVERY_SENT',
              timestamp_utc: sentAtIsoMulti,
              attempt_number: nextAttempt,
              sanitized_error_code: ''
            }, summary);
          }
        } else {
          var singleAttemptToken = Validation_.generateId_('att_');
          try {
            Database_.updateLetter_(current.id, {
              status: Config_.STATUSES.SENDING,
              attempt_count: nextAttempt,
              sent_parts_count: 0,
              total_parts_count: 1,
              in_flight_part: 1,
              part_delivery_state: 'IN_FLIGHT',
              in_flight_attempt_id: singleAttemptToken,
              next_retry_at_utc: '',
              last_error_code: '',
              last_attempt_at_utc: nowIso,
              updated_at_utc: nowIso
            });
          } catch (preSingleErr) {
            handlePreSendException(new Error('DB_UPDATE_FAILED'), 0, 1, '');
            continue;
          }

          safeAppendLog_({
            letter_id: current.id,
            event_type: 'ATTEMPT_STARTED',
            timestamp_utc: nowIso,
            attempt_number: nextAttempt,
            sanitized_error_code: ''
          }, summary);

          try {
            Mailer_.sendLetterEmail_(current, payloadText, settings);
          } catch (sendErr) {
            handlePostMailCallException(sendErr, 0, 1, 1, singleAttemptToken, '');
            continue;
          }

          var sentAtIso = new Date(typeof opts.nowMs === 'number' ? opts.nowMs : Date.now()).toISOString();
          var markedSent = false;
          try {
            Database_.updateLetter_(current.id, {
              status: Config_.STATUSES.SENT,
              sent_at_utc: sentAtIso,
              sent_parts_count: 1,
              total_parts_count: 1,
              in_flight_part: 0,
              part_delivery_state: 'SENT',
              in_flight_attempt_id: '',
              next_retry_at_utc: '',
              review_required: false,
              review_reason: '',
              last_error_code: '',
              last_alerted_incident: '',
              updated_at_utc: sentAtIso
            });
            markedSent = true;
            summary.sent++;
          } catch (postDbErr) {
            markAmbiguousPostSend(0, 1, 1, 'POST_SEND_DB_UPDATE_FAILED', singleAttemptToken, '');
          }
          if (markedSent) {
            safeAppendLog_({
              letter_id: current.id,
              event_type: 'DELIVERY_SENT',
              timestamp_utc: sentAtIso,
              attempt_number: nextAttempt,
              sanitized_error_code: ''
            }, summary);
          }
        }
      }

      // 4. Send deferred failure & unresolved DELIVERY_UNCERTAIN alerts AFTER due letters
      // so alerts never starve due letters when daily quota is low.
      for (var al = 0; al < deferredAlerts.length; al++) {
        if (Mailer_.getRemainingQuota_() < 1) {
          break;
        }
        var alInfo = deferredAlerts[al];
        var alLetter = Database_.getLetterById_(alInfo.letterId);
        if (alLetter) {
          sendAlertOnce_(alLetter, alInfo.errorCode, settings);
        }
      }

      var UNCERTAIN_ALERT_CODES = {
        PART_SEND_TIMEOUT: true,
        MAIL_SEND_UNCERTAIN: true,
        POST_SEND_DB_UPDATE_FAILED: true,
        STALE_SENDING_LEASE: true,
        LEGACY_MULTIPART_PLAN_MISSING: true,
        RESTORE_STATUS_CONFLICT: true
      };
      if (Mailer_.getRemainingQuota_() >= 1) {
        var latestLettersForAlerts = Database_.listLetters_();
        for (var u = 0; u < latestLettersForAlerts.length; u++) {
          if (Mailer_.getRemainingQuota_() < 1) {
            break;
          }
          var uItem = latestLettersForAlerts[u];
          if (justMailUncertainIds[uItem.id]) {
            continue;
          }
          if (uItem.status === Config_.STATUSES.DELIVERY_UNCERTAIN) {
            var uReason = String(uItem.review_reason || uItem.last_error_code || '');
            if (UNCERTAIN_ALERT_CODES[uReason]) {
              sendAlertOnce_(uItem, uReason, settings);
            }
          }
        }
      }

      var finishedIso = new Date(typeof opts.nowMs === 'number' ? opts.nowMs : Date.now()).toISOString();
      var runStatus = (summary.failed > 0 || summary.uncertain > 0 || summary.logErrors > 0) ? 'PARTIAL_ERROR' : 'OK';
      var runErrorCode = runStatus === 'PARTIAL_ERROR' ? 'ITEM_ERRORS' : '';
      Config_.setProp_(Config_.PROP_KEYS.SCHEDULER_LAST_SUCCESS_UTC, finishedIso);
      Config_.setProp_(Config_.PROP_KEYS.SCHEDULER_LAST_STATUS, runStatus);
      Config_.setProp_(Config_.PROP_KEYS.SCHEDULER_LAST_ERROR_CODE, runErrorCode);
      if (isTrigger) {
        Config_.setProp_(Config_.PROP_KEYS.SCHEDULER_LAST_TRIGGER_SUCCESS_UTC, finishedIso);
        Config_.setProp_(Config_.PROP_KEYS.SCHEDULER_LAST_TRIGGER_STATUS, runStatus);
        Config_.setProp_(Config_.PROP_KEYS.SCHEDULER_LAST_TRIGGER_ERROR_CODE, runErrorCode);
      }
      return summary;
    } catch (err) {
      var errCode = Validation_.sanitizeErrorCode_(err);
      Config_.setProp_(Config_.PROP_KEYS.SCHEDULER_LAST_STATUS, 'ERROR');
      Config_.setProp_(Config_.PROP_KEYS.SCHEDULER_LAST_ERROR_CODE, errCode);
      if (isTrigger) {
        Config_.setProp_(Config_.PROP_KEYS.SCHEDULER_LAST_TRIGGER_STATUS, 'ERROR');
        Config_.setProp_(Config_.PROP_KEYS.SCHEDULER_LAST_TRIGGER_ERROR_CODE, errCode);
      }
      if (opts.rethrowOnFatal) {
        throw new Error('SCHEDULER_FATAL:' + errCode);
      }
      summary.ok = false;
      summary.reason = errCode;
      return summary;
    } finally {
      try {
        lock.releaseLock();
      } catch (e) {
        // Ignore if already released
      }
    }
  }

  return {
    TRIGGER_HANDLER: TRIGGER_HANDLER,
    getTriggerStatus_: getTriggerStatus_,
    removeTriggers_: removeTriggers_,
    installTrigger_: installTrigger_,
    reconcileUncertainMarkers_: reconcileUncertainMarkers_,
    processDueLetters_: processDueLetters_
  };
})();
