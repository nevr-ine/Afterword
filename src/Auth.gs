/**
 * Afterword — Owner Authentication & Authorization Guards
 */
var Auth_ = (function () {
  'use strict';

  function normalizeEmail_(email) {
    return typeof email === 'string' ? email.trim().toLowerCase() : '';
  }

  function getSessionEmails_() {
    var active = '';
    var effective = '';
    try {
      active = normalizeEmail_(Session.getActiveUser().getEmail());
    } catch (e) {
      active = '';
    }
    try {
      effective = normalizeEmail_(Session.getEffectiveUser().getEmail());
    } catch (e) {
      effective = '';
    }
    return { active: active, effective: effective };
  }

  /**
   * Enforces strict owner-only access for Web App requests and interactive API calls.
   * Requires both effective and active user emails to be non-empty, identical, and
   * matching the configured OWNER_EMAIL (if initialized).
   */
  function requireOwner_() {
    var emails = getSessionEmails_();
    if (!emails.effective || !emails.active) {
      throw new Error('UNAUTHORIZED:MISSING_USER_IDENTITY');
    }
    if (emails.effective !== emails.active) {
      throw new Error('UNAUTHORIZED:OWNER_MISMATCH');
    }
    var configuredOwner = normalizeEmail_(Config_.getProp_(Config_.PROP_KEYS.OWNER_EMAIL, ''));
    if (configuredOwner && emails.effective !== configuredOwner) {
      throw new Error('UNAUTHORIZED:NOT_OWNER');
    }
    return emails.effective;
  }

  /**
   * Enforces authorization for time-driven triggers and manual owner runs.
   * In headless time-driven triggers, Session.getActiveUser().getEmail() may be empty.
   */
  function requireTriggerOrOwner_() {
    var emails = getSessionEmails_();
    if (!emails.effective) {
      throw new Error('UNAUTHORIZED:MISSING_EFFECTIVE_USER');
    }
    if (emails.active && emails.active !== emails.effective) {
      throw new Error('UNAUTHORIZED:OWNER_MISMATCH');
    }
    var configuredOwner = normalizeEmail_(Config_.getProp_(Config_.PROP_KEYS.OWNER_EMAIL, ''));
    if (configuredOwner && emails.effective !== configuredOwner) {
      throw new Error('UNAUTHORIZED:NOT_OWNER');
    }
    return emails.effective;
  }

  /**
   * Restricts outgoing mail strictly to the configured owner recipient email.
   */
  function assertAllowedRecipient_(targetEmail) {
    var target = normalizeEmail_(targetEmail);
    var configured = normalizeEmail_(
      Config_.getProp_(Config_.PROP_KEYS.RECIPIENT_EMAIL, Config_.getProp_(Config_.PROP_KEYS.OWNER_EMAIL, ''))
    );
    if (!configured) {
      throw new Error('INVALID_RECIPIENT:NOT_CONFIGURED');
    }
    if (!target || target !== configured) {
      throw new Error('FORBIDDEN_RECIPIENT:MISMATCH');
    }
    return configured;
  }

  /**
   * Resolves and strictly validates the delivery recipient pinned to a specific letter.
   * Never accepts a caller-provided recipient at send time, and never silently defaults
   * a legacy UNTIL_DUE letter lacking pinned recipient metadata.
   */
  function assertAllowedLetterRecipient_(letterMeta, envelopeObj, settings) {
    var meta = letterMeta || {};
    var metaRec = normalizeEmail_(meta.recipient_email || '');
    var isUntilDue = meta.seal_mode === Config_.SEAL_MODES.UNTIL_DUE ||
      (envelopeObj && envelopeObj.mode === Config_.SEAL_MODES.UNTIL_DUE);

    if (isUntilDue) {
      var envVersion = envelopeObj && envelopeObj.format_version ? envelopeObj.format_version : 1;
      if (envVersion === Config_.ENVELOPE_FORMAT_VERSION_V2) {
        var envRec = normalizeEmail_(envelopeObj.recipient_email || '');
        if (!metaRec || !envRec || metaRec !== envRec) {
          throw new Error('RECIPIENT_MISMATCH');
        }
        return Validation_.validateEmail_(metaRec);
      }
      // Legacy UNTIL_DUE v1: require explicit pinned recipient in row
      if (!metaRec) {
        throw new Error('LEGACY_RECIPIENT_CONFIRM_REQUIRED');
      }
      return Validation_.validateEmail_(metaRec);
    }

    if (metaRec) {
      return Validation_.validateEmail_(metaRec);
    }
    return assertAllowedRecipient_(settings && settings.recipientEmail);
  }

  return {
    normalizeEmail_: normalizeEmail_,
    requireOwner_: requireOwner_,
    requireTriggerOrOwner_: requireTriggerOrOwner_,
    assertAllowedRecipient_: assertAllowedRecipient_,
    assertAllowedLetterRecipient_: assertAllowedLetterRecipient_
  };
})();
