/**
 * Afterword — System Health & Diagnostics
 */
var Health_ = (function () {
  'use strict';

  function getDiagnostics_(nowMsOverride) {
    var nowMs = typeof nowMsOverride === 'number' ? nowMsOverride : Date.now();
    var nowIso = new Date(nowMs).toISOString();
    var initialized = Config_.isInitialized_();
    var settings = Config_.getSettings_();
    var triggerStatus = Scheduler_.getTriggerStatus_();

    var installedAtUtc = Config_.getProp_(Config_.PROP_KEYS.SCHEDULER_INSTALLED_AT_UTC, '');
    var lastRunUtc = Config_.getProp_(Config_.PROP_KEYS.SCHEDULER_LAST_RUN_UTC, '');
    var lastSuccessUtc = Config_.getProp_(Config_.PROP_KEYS.SCHEDULER_LAST_SUCCESS_UTC, '');
    var lastStatus = Config_.getProp_(Config_.PROP_KEYS.SCHEDULER_LAST_STATUS, 'NEVER_RUN');
    var lastErrorCode = Config_.getProp_(Config_.PROP_KEYS.SCHEDULER_LAST_ERROR_CODE, '');
    var lastTriggerRunUtc = Config_.getProp_(Config_.PROP_KEYS.SCHEDULER_LAST_TRIGGER_RUN_UTC, '');
    var lastTriggerSuccessUtc = Config_.getProp_(Config_.PROP_KEYS.SCHEDULER_LAST_TRIGGER_SUCCESS_UTC, '');
    var lastTriggerStatus = Config_.getProp_(Config_.PROP_KEYS.SCHEDULER_LAST_TRIGGER_STATUS, 'NEVER_RUN');
    var lastTriggerErrorCode = Config_.getProp_(Config_.PROP_KEYS.SCHEDULER_LAST_TRIGGER_ERROR_CODE, '');

    var storageHealth = Storage_.checkHealth_();
    var dbHealth = Database_.checkHealth_();
    var remainingQuota = Mailer_.getRemainingQuota_();

    var counts = {
      total: 0,
      sealed: 0,
      sending: 0,
      sent: 0,
      retryPending: 0,
      deliveryUncertain: 0,
      failed: 0,
      cancelled: 0,
      pending: 0,
      overdue: 0,
      missingKeys: 0,
      missingPendingKeys: 0,
      missingSentKeys: 0,
      reviewRequired: 0
    };
    var missingKeyLetterIds = [];
    var missingPendingKeyLetterIds = [];
    var missingSentKeyLetterIds = [];
    var uncertainLetterIds = [];

    if (initialized && dbHealth.ok) {
      try {
        var letters = Database_.listLetters_();
        counts.total = letters.length;
        for (var i = 0; i < letters.length; i++) {
          var item = letters[i];
          var st = item.status;
          if (st === Config_.STATUSES.SEALED) {
            counts.sealed++;
            counts.pending++;
          } else if (st === Config_.STATUSES.SENDING) {
            counts.sending++;
          } else if (st === Config_.STATUSES.SENT) {
            counts.sent++;
          } else if (st === Config_.STATUSES.RETRY_PENDING) {
            counts.retryPending++;
            counts.pending++;
          } else if (st === Config_.STATUSES.DELIVERY_UNCERTAIN) {
            counts.deliveryUncertain++;
            uncertainLetterIds.push(item.id);
          } else if (st === Config_.STATUSES.FAILED) {
            counts.failed++;
          } else if (st === Config_.STATUSES.CANCELLED) {
            counts.cancelled++;
          }

          if (
            item.seal_mode === Config_.SEAL_MODES.UNTIL_DUE &&
            st !== Config_.STATUSES.CANCELLED &&
            !Config_.hasSealKey_(item.id)
          ) {
            counts.missingKeys++;
            missingKeyLetterIds.push(item.id);
            if (st === Config_.STATUSES.SENT) {
              counts.missingSentKeys++;
              missingSentKeyLetterIds.push(item.id);
            } else {
              counts.missingPendingKeys++;
              missingPendingKeyLetterIds.push(item.id);
            }
          }

          if (
            item.review_required &&
            st !== Config_.STATUSES.SENT &&
            st !== Config_.STATUSES.CANCELLED
          ) {
            counts.reviewRequired++;
          }

          if (st === Config_.STATUSES.SEALED || st === Config_.STATUSES.RETRY_PENDING) {
            var schedMs = Date.parse(item.scheduled_at_utc || '');
            if (!isNaN(schedMs) && schedMs <= nowMs) {
              counts.overdue++;
            }
          }
        }
      } catch (dbErr) {
        dbHealth = {
          ok: false,
          spreadsheetIdPresent: dbHealth.spreadsheetIdPresent,
          errorCode: Validation_.sanitizeErrorCode_(dbErr)
        };
      }
    }

    var maxStaleMs = Math.max(45, (triggerStatus.intervalMinutes || 15) * 3) * 60 * 1000;
    var schedulerState = 'HEALTHY';
    var schedulerHealthy = true;

    var installedAtMs = installedAtUtc ? Date.parse(installedAtUtc) : NaN;
    var lastTriggerSuccessMs = lastTriggerSuccessUtc ? Date.parse(lastTriggerSuccessUtc) : NaN;
    var hasPostInstallTriggerSuccess = !isNaN(lastTriggerSuccessMs) &&
      (isNaN(installedAtMs) || lastTriggerSuccessMs >= installedAtMs);

    if (!triggerStatus.installed) {
      schedulerState = 'NOT_INSTALLED';
      schedulerHealthy = false;
    } else if (lastTriggerStatus === 'ERROR') {
      schedulerState = 'ERROR';
      schedulerHealthy = false;
    } else if (!hasPostInstallTriggerSuccess) {
      schedulerState = 'NEVER_RUN';
      schedulerHealthy = false;
    } else if ((nowMs - lastTriggerSuccessMs) > maxStaleMs) {
      schedulerState = 'STALE';
      schedulerHealthy = false;
    }

    var deliveryAttentionNeeded = (
      counts.deliveryUncertain > 0 ||
      counts.failed > 0 ||
      counts.overdue > 0 ||
      counts.missingKeys > 0
    );

    return {
      initialized: initialized,
      schemaVersion: settings.dbSchemaVersion,
      checkedAtUtc: nowIso,
      scheduler: {
        installed: triggerStatus.installed,
        triggerCount: triggerStatus.count,
        intervalMinutes: triggerStatus.intervalMinutes,
        installedAtUtc: installedAtUtc,
        lastRunUtc: lastRunUtc,
        lastSuccessUtc: lastSuccessUtc,
        lastStatus: lastStatus,
        lastErrorCode: lastErrorCode,
        lastTriggerRunUtc: lastTriggerRunUtc,
        lastTriggerSuccessUtc: lastTriggerSuccessUtc,
        lastTriggerStatus: lastTriggerStatus,
        lastTriggerErrorCode: lastTriggerErrorCode,
        state: schedulerState,
        healthy: schedulerHealthy
      },
      delivery: {
        attentionNeeded: deliveryAttentionNeeded,
        uncertainCount: counts.deliveryUncertain,
        failedCount: counts.failed,
        overdueCount: counts.overdue,
        missingKeysCount: counts.missingKeys,
        missingPendingKeysCount: counts.missingPendingKeys,
        missingSentKeysCount: counts.missingSentKeys,
        uncertainLetterIds: uncertainLetterIds
      },
      counts: counts,
      missingKeyLetterIds: missingKeyLetterIds,
      missingPendingKeyLetterIds: missingPendingKeyLetterIds,
      missingSentKeyLetterIds: missingSentKeyLetterIds,
      uncertainLetterIds: uncertainLetterIds,
      emailQuota: {
        remainingDailyQuota: remainingQuota,
        ok: remainingQuota > 0
      },
      storage: storageHealth,
      database: dbHealth
    };
  }

  return {
    getDiagnostics_: getDiagnostics_
  };
})();
