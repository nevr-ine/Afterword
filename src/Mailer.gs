/**
 * Afterword — Email Delivery Abstraction (Google Apps Script MailApp Provider)
 *
 * Strictly sends only to the configured owner recipient email.
 * Never transmits plaintext letter content or passphrases.
 */
var MailAppProvider_ = (function () {
  'use strict';

  function getRemainingQuota_() {
    try {
      return MailApp.getRemainingDailyQuota();
    } catch (e) {
      return 0;
    }
  }

  function send_(message) {
    MailApp.sendEmail(message);
  }

  return {
    getRemainingQuota_: getRemainingQuota_,
    send_: send_
  };
})();

var Mailer_ = (function () {
  'use strict';

  var LETTER_SUBJECT = 'A letter from your past has arrived.';

  function formatDisplayDate_(isoUtc, timezone) {
    if (!isoUtc) return '';
    try {
      var d = new Date(isoUtc);
      if (isNaN(d.getTime())) return isoUtc;
      var tz = timezone || Config_.DEFAULT_TIMEZONE;
      return Utilities.formatDate(d, tz, "yyyy-MM-dd HH:mm (zzz)");
    } catch (e) {
      return isoUtc;
    }
  }

  function wrapEmailHtml_(headline, innerHtml, footerNote) {
    var esc = Validation_.escapeHtml_;
    return [
      '<!DOCTYPE html>',
      '<html>',
      '<body style="margin:0;padding:0;background-color:#FFFFFF;color:#111111;font-family:\'Helvetica Neue\',Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;">',
      '  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#FFFFFF;">',
      '    <tr>',
      '      <td align="left" style="padding:36px 24px 48px 24px;">',
      '        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;">',
      '          <tr>',
      '            <td style="padding:0 0 28px 0;font-size:11px;font-weight:600;letter-spacing:2.4px;text-transform:uppercase;color:#888888;">AFTERWORD</td>',
      '          </tr>',
      '          <tr>',
      '            <td style="padding:0 0 28px 0;font-size:26px;font-weight:300;letter-spacing:-0.4px;line-height:1.25;color:#111111;">' + esc(headline) + '</td>',
      '          </tr>',
      '          <tr>',
      '            <td style="font-size:15px;line-height:1.75;color:#333333;">',
      innerHtml,
      '            </td>',
      '          </tr>',
      '          <tr>',
      '            <td style="padding:32px 0 0 0;border-top:1px solid #E5E5E5;font-size:12px;line-height:1.6;color:#888888;">' + esc(footerNote) + '</td>',
      '          </tr>',
      '        </table>',
      '      </td>',
      '    </tr>',
      '  </table>',
      '</body>',
      '</html>'
    ].join('\n');
  }

  function buildMetaTableHtml_(rows) {
    var esc = Validation_.escapeHtml_;
    var trs = [];
    for (var i = 0; i < rows.length; i++) {
      trs.push(
        '<tr>' +
        '<td style="padding:5px 16px 5px 0;font-size:12px;text-transform:uppercase;letter-spacing:1px;color:#888888;vertical-align:top;white-space:nowrap;">' + esc(rows[i][0]) + '</td>' +
        '<td style="padding:5px 0;font-size:13px;color:#111111;vertical-align:top;">' + rows[i][1] + '</td>' +
        '</tr>'
      );
    }
    return '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:28px 0;padding:20px 0;border-top:1px solid #E5E5E5;border-bottom:1px solid #E5E5E5;">' + trs.join('') + '</table>';
  }

  function buildLetterEmailText_(meta, timezone) {
    var created = formatDisplayDate_(meta.created_at_utc, timezone) + ' [' + meta.created_at_utc + ']';
    var scheduled = formatDisplayDate_(meta.scheduled_at_utc, timezone) + ' [' + meta.scheduled_at_utc + ']';
    return [
      'Dear future you,',
      '',
      'Some time ago, you wrote something for the person you would eventually become.',
      '',
      'Today, those words have found their way back to you.',
      '',
      'Perhaps everything has changed. Perhaps some things have remained exactly the same.',
      '',
      'Whenever you are ready, open the attached letter.',
      '',
      'With love,',
      'Your past self.',
      '',
      '------------------------------------------------------------',
      'Letter ID: ' + meta.id,
      'Written on: ' + created,
      'Scheduled for: ' + scheduled,
      '',
      'HOW TO READ YOUR LETTER OFFLINE:',
      '1. Save the attached JSON file (afterword-letter-' + meta.id + '.json) to your device.',
      '2. Open your local copy of Afterword Offline Letter Reader (offline/decrypt.html) in any browser.',
      '3. Select the file and enter your encryption passphrase.',
      '',
      'Neither your passphrase nor your plaintext letter is stored on servers or included in this email.',
      '------------------------------------------------------------',
      'Afterword — "Some words are meant for another time."'
    ].join('\n');
  }

  function buildLetterEmailHtml_(meta, timezone) {
    var esc = Validation_.escapeHtml_;
    var created = esc(formatDisplayDate_(meta.created_at_utc, timezone));
    var scheduled = esc(formatDisplayDate_(meta.scheduled_at_utc, timezone));
    var letterId = esc(meta.id);
    var filename = esc('afterword-letter-' + meta.id + '.json');

    var inner = [
      '<p style="margin:0 0 18px 0;">Dear future you,</p>',
      '<p style="margin:0 0 18px 0;">Some time ago, you wrote something for the person you would eventually become.</p>',
      '<p style="margin:0 0 18px 0;">Today, those words have found their way back to you.</p>',
      '<p style="margin:0 0 18px 0;">Perhaps everything has changed. Perhaps some things have remained exactly the same.</p>',
      '<p style="margin:0 0 28px 0;">Whenever you are ready, open the attached letter.</p>',
      '<p style="margin:0 0 32px 0;color:#111111;">With love,<br>Your past self.</p>',
      buildMetaTableHtml_([
        ['Letter ID', '<span style="font-family:monospace;">' + letterId + '</span>'],
        ['Written', created],
        ['Scheduled', scheduled],
        ['Attachment', '<span style="font-family:monospace;">' + filename + '</span>']
      ]),
      '<div style="font-size:11px;font-weight:600;letter-spacing:1.5px;text-transform:uppercase;color:#111111;margin:0 0 12px 0;">Offline Decryption</div>',
      '<ol style="margin:0 0 28px 0;padding-left:18px;font-size:14px;line-height:1.7;color:#555555;">',
      '  <li style="margin-bottom:6px;">Download the attached <span style="font-family:monospace;color:#111111;">' + filename + '</span> file.</li>',
      '  <li style="margin-bottom:6px;">Open your local <span style="font-family:monospace;color:#111111;">offline/decrypt.html</span> in any browser (no internet required).</li>',
      '  <li>Load the file and enter your private passphrase.</li>',
      '</ol>'
    ].join('\n');

    return wrapEmailHtml_(
      LETTER_SUBJECT,
      inner,
      'Afterword — "Some words are meant for another time." Passphrases and plaintext letters are never stored on servers.'
    );
  }

  function getRemainingQuota_() {
    return MailAppProvider_.getRemainingQuota_();
  }

  function sendLetterEmail_(letterMeta, encryptedJsonString, settings) {
    var recipient = Auth_.assertAllowedLetterRecipient_(letterMeta, null, settings);
    var timezone = settings.timezone || Config_.DEFAULT_TIMEZONE;
    var filename = 'afterword-letter-' + letterMeta.id + '.json';
    var attachment = Utilities.newBlob(encryptedJsonString, 'application/json', filename);

    MailAppProvider_.send_({
      to: recipient,
      subject: LETTER_SUBJECT,
      body: buildLetterEmailText_(letterMeta, timezone),
      htmlBody: buildLetterEmailHtml_(letterMeta, timezone),
      attachments: [attachment]
    });
  }

  /**
   * Splits UTF-8 text into chunks <= maxChunkBytes without breaking UTF-16 surrogate pairs
   * (e.g., 4-byte emoji characters) and preferring newline/space boundaries.
   */
  function computeContentRangesUtf8Safe_(text, firstChunkBytes, nextChunkBytes) {
    var str = String(text || '');
    if (!str.length) {
      return [[0, 0]];
    }
    var ranges = [];
    var start = 0;
    var len = str.length;

    while (start < len) {
      var budget = Math.max(1024, (ranges.length === 0 ? firstChunkBytes : nextChunkBytes) || 100000);
      if (Validation_.utf8ByteLength_(str.slice(start)) <= budget) {
        ranges.push([start, len]);
        break;
      }

      var lo = start + 1;
      var hi = Math.min(len, start + budget);
      var best = start + 1;

      while (lo <= hi) {
        var mid = Math.floor((lo + hi) / 2);
        var bytes = Validation_.utf8ByteLength_(str.slice(start, mid));
        if (bytes <= budget) {
          best = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }

      var end = best;
      if (end > start && end < len) {
        var prevCode = str.charCodeAt(end - 1);
        if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
          end -= 1;
        }
      }
      if (end <= start) {
        var firstCode = str.charCodeAt(start);
        end = (firstCode >= 0xd800 && firstCode <= 0xdbff && start + 1 < len) ? start + 2 : start + 1;
      }

      if (end < len) {
        var searchFloor = start + Math.floor((end - start) * 0.75);
        var nlIdx = str.lastIndexOf('\n', end - 1);
        if (nlIdx >= searchFloor && nlIdx > start) {
          end = nlIdx + 1;
        } else {
          var spIdx = str.lastIndexOf(' ', end - 1);
          if (spIdx >= searchFloor && spIdx > start) {
            end = spIdx + 1;
          }
        }
      }

      ranges.push([start, end]);
      start = end;
    }

    return ranges;
  }

  function splitTextUtf8Safe_(text, maxChunkBytes) {
    var str = String(text || '');
    var ranges = computeContentRangesUtf8Safe_(str, maxChunkBytes, maxChunkBytes);
    var out = [];
    for (var i = 0; i < ranges.length; i++) {
      out.push(str.slice(ranges[i][0], ranges[i][1]));
    }
    return out;
  }

  function buildPlaintextHeaderMeta_(letterMeta, plaintextObj, timezone) {
    var title = String((plaintextObj && plaintextObj.title) || 'Untitled Letter');
    var content = String((plaintextObj && plaintextObj.content) || '');
    var mood = String((plaintextObj && plaintextObj.mood) || '');
    var tags = Array.isArray(plaintextObj && plaintextObj.tags) ? plaintextObj.tags : [];
    var writtenAt = String((plaintextObj && plaintextObj.written_at_utc) || letterMeta.created_at_utc || '');
    var createdDisplay = formatDisplayDate_(writtenAt, timezone);
    var scheduledDisplay = formatDisplayDate_(letterMeta.scheduled_at_utc, timezone);

    return {
      title: title,
      content: content,
      mood: mood,
      tags: tags,
      writtenAtUtc: writtenAt,
      scheduledAtUtc: String(letterMeta.scheduled_at_utc || ''),
      createdDisplay: createdDisplay,
      scheduledDisplay: scheduledDisplay
    };
  }

  function buildPlaintextSingleBody_(letterMeta, plaintextObj, timezone) {
    var d = buildPlaintextHeaderMeta_(letterMeta, plaintextObj, timezone);
    var textLines = [
      d.title,
      '========================================',
      'Written: ' + d.createdDisplay,
      'Scheduled: ' + d.scheduledDisplay
    ];
    if (d.mood) textLines.push('Mood: ' + d.mood);
    if (d.tags.length) textLines.push('Tags: ' + d.tags.join(', '));
    textLines.push('', d.content, '', '------------------------------------------------------------', 'Afterword — "Some words are meant for another time."');
    return textLines.join('\n');
  }

  function buildPlaintextSingleHtml_(letterMeta, plaintextObj, timezone) {
    var esc = Validation_.escapeHtml_;
    var d = buildPlaintextHeaderMeta_(letterMeta, plaintextObj, timezone);
    var metaRows = [
      ['Letter ID', '<span style="font-family:monospace;">' + esc(letterMeta.id) + '</span>'],
      ['Written', esc(d.createdDisplay)],
      ['Scheduled', esc(d.scheduledDisplay)]
    ];
    if (d.mood) metaRows.push(['Mood', esc(d.mood)]);
    if (d.tags.length) metaRows.push(['Tags', esc(d.tags.join(', '))]);

    var inner = [
      '<h2 style="margin:0 0 24px 0;font-size:20px;font-weight:500;color:#111111;">' + esc(d.title) + '</h2>',
      '<div style="margin:0 0 32px 0;font-size:15px;line-height:1.85;color:#111111;white-space:pre-wrap;word-break:break-word;">' + esc(d.content) + '</div>',
      buildMetaTableHtml_(metaRows)
    ].join('\n');

    return wrapEmailHtml_(
      LETTER_SUBJECT,
      inner,
      'Afterword — Delivered automatically on its scheduled date.'
    );
  }

  function buildMultipartPart1HeaderUtc_(letterMeta, d) {
    var lines = [
      d.title,
      '========================================',
      'Letter ID: ' + letterMeta.id,
      'Written (UTC): ' + d.writtenAtUtc,
      'Scheduled (UTC): ' + d.scheduledAtUtc
    ];
    if (d.mood) lines.push('Mood: ' + d.mood);
    if (d.tags.length) lines.push('Tags: ' + d.tags.join(', '));
    return lines.join('\n');
  }

  function buildMultipartEmailBody_(letterId, partNo, totalParts, headerIntroUtc, contentSlice) {
    var partPrefix = '[Afterword — Part ' + partNo + '/' + totalParts + (partNo > 1 ? ' (Continued)' : '') + ' | Letter ID: ' + letterId + ']\n\n';
    if (partNo === 1 && headerIntroUtc) {
      partPrefix += headerIntroUtc + '\n\n';
    }
    var startMarker = '--- CONTENT START (' + partNo + '/' + totalParts + ') ---\n';
    var endMarker = '\n--- CONTENT END (' + partNo + '/' + totalParts + ') ---';
    var partSuffix = '\n\n------------------------------------------------------------\n' +
      (partNo < totalParts
        ? 'End of Part ' + partNo + '/' + totalParts + ' — Continued in the next email.'
        : 'End of Part ' + partNo + '/' + totalParts + ' — Afterword — "Some words are meant for another time."');
    return partPrefix + startMarker + contentSlice + endMarker + partSuffix;
  }

  function extractMultipartContentSlice_(bodyText, partNo, totalParts) {
    var str = String(bodyText || '');
    var startMarker = '--- CONTENT START (' + partNo + '/' + totalParts + ') ---\n';
    var endMarker = '\n--- CONTENT END (' + partNo + '/' + totalParts + ') ---';
    var startIdx = str.indexOf(startMarker);
    if (startIdx === -1) return null;
    var contentStart = startIdx + startMarker.length;
    var endIdx = str.lastIndexOf(endMarker);
    if (endIdx < contentStart) return null;
    return str.slice(contentStart, endIdx);
  }

  function buildPartsFromRanges_(letterMeta, d, ranges) {
    var totalParts = ranges.length;
    var headerIntroUtc = buildMultipartPart1HeaderUtc_(letterMeta, d);
    var parts = [];
    for (var i = 0; i < totalParts; i++) {
      var partNo = i + 1;
      var slice = d.content.slice(ranges[i][0], ranges[i][1]);
      var body = buildMultipartEmailBody_(
        letterMeta.id,
        partNo,
        totalParts,
        partNo === 1 ? headerIntroUtc : '',
        slice
      );
      parts.push({
        partNumber: partNo,
        totalParts: totalParts,
        subject: LETTER_SUBJECT + ' (Part ' + partNo + '/' + totalParts + ')',
        body: body
      });
    }
    return parts;
  }

  function isValidContiguousContentRanges_(ranges, content) {
    if (!Array.isArray(ranges) || ranges.length === 0) return false;
    var len = String(content || '').length;
    var cursor = 0;
    for (var i = 0; i < ranges.length; i++) {
      var r = ranges[i];
      if (!Array.isArray(r) || r.length !== 2) return false;
      if (r[0] !== cursor || r[1] < r[0] || r[1] > len) return false;
      if (r[1] < len) {
        var ch = content.charCodeAt(r[1] - 1);
        if (ch >= 0xd800 && ch <= 0xdbff) return false;
      }
      cursor = r[1];
    }
    return cursor === len;
  }

  function planPlaintextEmailParts_(letterMeta, plaintextObj, settings) {
    var timezone = (settings && settings.timezone) || Config_.DEFAULT_TIMEZONE;
    var limitBytes = Config_.UNTIL_DUE_EMAIL_LIMIT_BYTES;
    var d = buildPlaintextHeaderMeta_(letterMeta, plaintextObj, timezone);
    var existingPlan = Validation_.validateDeliveryPlanJson_(letterMeta && letterMeta.delivery_plan_json);

    if (existingPlan) {
      if (existingPlan.format === 'HTML_AND_TEXT') {
        var singlePlain = buildPlaintextSingleBody_(letterMeta, plaintextObj, timezone);
        var singleHtml = buildPlaintextSingleHtml_(letterMeta, plaintextObj, timezone);
        return {
          deliveryFormat: 'HTML_AND_TEXT',
          deliveryPlan: existingPlan,
          plainBytes: Validation_.utf8ByteLength_(singlePlain),
          htmlBytes: Validation_.utf8ByteLength_(singleHtml),
          parts: [{
            partNumber: 1,
            totalParts: 1,
            subject: LETTER_SUBJECT,
            body: singlePlain,
            htmlBody: singleHtml
          }]
        };
      }
      if (existingPlan.format === 'PLAIN_TEXT_ONLY') {
        var plainOnly = buildPlaintextSingleBody_(letterMeta, plaintextObj, timezone);
        return {
          deliveryFormat: 'PLAIN_TEXT_ONLY',
          deliveryPlan: existingPlan,
          plainBytes: Validation_.utf8ByteLength_(plainOnly),
          htmlBytes: 0,
          parts: [{
            partNumber: 1,
            totalParts: 1,
            subject: LETTER_SUBJECT,
            body: plainOnly
          }]
        };
      }
      if (existingPlan.format === 'MULTIPART_TEXT') {
        if (!isValidContiguousContentRanges_(existingPlan.ranges, d.content)) {
          throw new Error('LEGACY_MULTIPART_PLAN_MISSING');
        }
        if ((letterMeta.total_parts_count || 0) > 0 && existingPlan.ranges.length !== letterMeta.total_parts_count) {
          throw new Error('LEGACY_MULTIPART_PLAN_MISSING');
        }
        var frozenParts = buildPartsFromRanges_(letterMeta, d, existingPlan.ranges);
        return {
          deliveryFormat: 'MULTIPART_TEXT',
          deliveryPlan: existingPlan,
          plainBytes: Validation_.utf8ByteLength_(d.content),
          htmlBytes: 0,
          parts: frozenParts
        };
      }
    }

    // Legacy mid-delivery letter lacking deterministic part boundaries must be reviewed manually
    if ((letterMeta && (letterMeta.sent_parts_count || 0) > 0)) {
      throw new Error('LEGACY_MULTIPART_PLAN_MISSING');
    }

    var plainBody = buildPlaintextSingleBody_(letterMeta, plaintextObj, timezone);
    var htmlBody = buildPlaintextSingleHtml_(letterMeta, plaintextObj, timezone);
    var plainBytes = Validation_.utf8ByteLength_(plainBody);
    var htmlBytes = Validation_.utf8ByteLength_(htmlBody);

    if (plainBytes + htmlBytes <= limitBytes) {
      return {
        deliveryFormat: 'HTML_AND_TEXT',
        deliveryPlan: { v: 1, format: 'HTML_AND_TEXT', ranges: [[0, d.content.length]] },
        plainBytes: plainBytes,
        htmlBytes: htmlBytes,
        parts: [{
          partNumber: 1,
          totalParts: 1,
          subject: LETTER_SUBJECT,
          body: plainBody,
          htmlBody: htmlBody
        }]
      };
    }

    if (plainBytes <= limitBytes) {
      return {
        deliveryFormat: 'PLAIN_TEXT_ONLY',
        deliveryPlan: { v: 1, format: 'PLAIN_TEXT_ONLY', ranges: [[0, d.content.length]] },
        plainBytes: plainBytes,
        htmlBytes: htmlBytes,
        parts: [{
          partNumber: 1,
          totalParts: 1,
          subject: LETTER_SUBJECT,
          body: plainBody
        }]
      };
    }

    // Oversized letter: split ONLY d.content using deterministic UTF-16 offset ranges and UTC-invariant headers
    var headerIntroUtc = buildMultipartPart1HeaderUtc_(letterMeta, d);
    var samplePart1Wrapper = buildMultipartEmailBody_(letterMeta.id, 1, 999, headerIntroUtc, '');
    var samplePartNWrapper = buildMultipartEmailBody_(letterMeta.id, 999, 999, '', '');
    var firstBudget = Math.max(4096, limitBytes - Validation_.utf8ByteLength_(samplePart1Wrapper) - 256);
    var nextBudget = Math.max(4096, limitBytes - Validation_.utf8ByteLength_(samplePartNWrapper) - 256);
    var ranges = computeContentRangesUtf8Safe_(d.content, firstBudget, nextBudget);
    var parts = buildPartsFromRanges_(letterMeta, d, ranges);

    return {
      deliveryFormat: 'MULTIPART_TEXT',
      deliveryPlan: { v: 1, format: 'MULTIPART_TEXT', ranges: ranges },
      plainBytes: plainBytes,
      htmlBytes: htmlBytes,
      parts: parts
    };
  }

  function sendPreparedPlaintextPart_(recipientEmail, partObj) {
    var msg = {
      to: recipientEmail,
      subject: partObj.subject,
      body: partObj.body
    };
    if (partObj.htmlBody) {
      msg.htmlBody = partObj.htmlBody;
    }
    MailAppProvider_.send_(msg);
  }

  function sendPlaintextLetterEmail_(letterMeta, plaintextObj, settings, envelopeObj) {
    var recipient = Auth_.assertAllowedLetterRecipient_(letterMeta, envelopeObj || null, settings);
    var plan = planPlaintextEmailParts_(letterMeta, plaintextObj, settings);
    for (var i = 0; i < plan.parts.length; i++) {
      sendPreparedPlaintextPart_(recipient, plan.parts[i]);
    }
    return plan;
  }

  function sendTestEmail_(settings) {
    var recipient = Auth_.assertAllowedRecipient_(settings.recipientEmail);
    var tz = settings.timezone || Config_.DEFAULT_TIMEZONE;
    var nowIso = new Date().toISOString();
    var displayTime = formatDisplayDate_(nowIso, tz);
    var esc = Validation_.escapeHtml_;

    var recipientLink = '<a href="mailto:' + esc(recipient) + '" style="color:#111111;text-decoration:none;font-weight:500;">' + esc(recipient) + '</a>';

    var inner = [
      '<p style="margin:0 0 24px 0;">Your Afterword capsule is connected and ready to deliver scheduled encrypted letters to this inbox.</p>',
      buildMetaTableHtml_([
        ['Recipient', recipientLink],
        ['Timezone', '<span style="font-family:monospace;">' + esc(tz) + '</span>'],
        ['Sent', esc(displayTime)],
        ['UTC', '<span style="font-family:monospace;">' + esc(nowIso) + '</span>']
      ])
    ].join('\n');

    MailAppProvider_.send_({
      to: recipient,
      subject: 'Afterword — Delivery Configuration Test',
      body: [
        'This is a verification email from your Afterword time capsule.',
        '',
        'Recipient: ' + recipient,
        'Timezone: ' + tz,
        'Sent: ' + displayTime + ' [' + nowIso + ']',
        '',
        'No letter content or passphrases are stored or transmitted in plaintext.'
      ].join('\n'),
      htmlBody: wrapEmailHtml_(
        'Delivery configuration verified.',
        inner,
        'Afterword — No letter content or passphrases are ever stored or transmitted in plaintext.'
      )
    });
  }

  function sendFailureAlertEmail_(letterMeta, errorCode, settings) {
    var recipient = Auth_.assertAllowedRecipient_(settings.recipientEmail);
    var safeCode = Validation_.sanitizeErrorCode_(errorCode);
    var tz = settings.timezone || Config_.DEFAULT_TIMEZONE;
    var scheduledDisplay = formatDisplayDate_(letterMeta.scheduled_at_utc, tz);
    var esc = Validation_.escapeHtml_;

    var inner = [
      '<p style="margin:0 0 24px 0;">Afterword encountered an issue while processing a scheduled letter. Open your Vault to inspect its status, export the encrypted file, or resolve delivery manually.</p>',
      buildMetaTableHtml_([
        ['Letter ID', '<span style="font-family:monospace;">' + esc(letterMeta.id) + '</span>'],
        ['Scheduled', esc(scheduledDisplay)],
        ['Status', esc(letterMeta.status)],
        ['Error Code', '<span style="font-family:monospace;color:#9B1C1C;">' + esc(safeCode) + '</span>']
      ])
    ].join('\n');

    MailAppProvider_.send_({
      to: recipient,
      subject: 'Afterword — Action Needed for Scheduled Letter ' + letterMeta.id,
      body: [
        'Afterword encountered an issue while processing a scheduled letter.',
        '',
        'Letter ID: ' + letterMeta.id,
        'Scheduled delivery: ' + scheduledDisplay,
        'Status: ' + letterMeta.status,
        'Error code: ' + safeCode,
        '',
        'Open your Afterword Time Capsule Vault to inspect delivery status, export the encrypted file, or resolve the state safely.'
      ].join('\n'),
      htmlBody: wrapEmailHtml_(
        'Action needed for a scheduled letter.',
        inner,
        'Afterword — This alert contains operational metadata only.'
      )
    });
  }

  return {
    LETTER_SUBJECT: LETTER_SUBJECT,
    formatDisplayDate_: formatDisplayDate_,
    buildLetterEmailText_: buildLetterEmailText_,
    buildLetterEmailHtml_: buildLetterEmailHtml_,
    splitTextUtf8Safe_: splitTextUtf8Safe_,
    extractMultipartContentSlice_: extractMultipartContentSlice_,
    planPlaintextEmailParts_: planPlaintextEmailParts_,
    sendPreparedPlaintextPart_: sendPreparedPlaintextPart_,
    getRemainingQuota_: getRemainingQuota_,
    sendLetterEmail_: sendLetterEmail_,
    sendPlaintextLetterEmail_: sendPlaintextLetterEmail_,
    sendTestEmail_: sendTestEmail_,
    sendFailureAlertEmail_: sendFailureAlertEmail_
  };
})();
