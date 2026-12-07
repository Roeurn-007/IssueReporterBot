const { getDb, withTransaction } = require('../db/database');
const { toZonedParts } = require('../utils/timezone');
const {
  getTimezone,
  getSetting,
  ensureDailyReport,
  markReportUpdated,
} = require('./dailyReportService');
const { extractIssueFields, resolveRequestDateAndTime } = require('./issueExtractor');
const { emitDashboardEvent } = require('./eventBus');
const { getActiveBotToken, recordBotEvent } = require('./telegramState');
const { callTelegramApiIPv4, downloadAttachment } = require('./telegramApi');
const {
  generateIssueCode,
  buildTelegramLink,
  insertMessageAttachments,
} = require('./telegramNormalizer');

function buildResolvedIssueFields({
  extracted,
  msg,
  groupName,
  senderName,
  isForwarded,
  zoned,
  fallbackStatus = 'New',
  fallbackFixDesc = null,
  fallbackFixedTime = null,
  fallbackFixedDate = null,
}) {
  const st = extracted.structured;
  const finalGroupName = st ? st.groupName : (isForwarded && msg.forwardedFromChat ? msg.forwardedFromChat : groupName);
  const finalReporter = st ? st.reportedBy : (isForwarded && msg.forwardedFromName ? msg.forwardedFromName : senderName);
  const resolvedReq = st && st.requestTime
    ? resolveRequestDateAndTime(st.requestTime, zoned.date)
    : { requestDate: zoned.date, requestTime: zoned.time12 };
  const finalRequestDate = resolvedReq.requestDate || zoned.date;
  const finalRequestTime = resolvedReq.requestTime || zoned.time12;
  const finalStatus = st ? st.status : (extracted.isResolution ? 'Fixed' : fallbackStatus);
  const finalFixDesc = st ? st.fixDescription : fallbackFixDesc;
  const finalFixedTime = st
    ? st.fixedTime
    : (finalStatus === 'Fixed' ? (extracted.extractedFixTime || zoned.time12) : fallbackFixedTime);
  const finalFixedDate = finalStatus === 'Fixed' || finalFixedTime ? (fallbackFixedDate || zoned.date) : null;

  return {
    finalGroupName,
    finalReporter,
    finalRequestDate,
    finalRequestTime,
    finalStatus,
    finalFixDesc,
    finalFixedTime,
    finalFixedDate,
  };
}

function logIgnoredMessage(msg, chatId, groupRow, reason) {
  recordBotEvent({
    chatId,
    groupTitle: msg.groupTitle || groupRow?.title || `Chat ${chatId}`,
    senderName: msg.senderName || msg.senderUsername || 'Unknown',
    hasPhoto: Array.isArray(msg.photos) && msg.photos.length > 0,
    textPreview: (msg.text || msg.caption || '').trim().slice(0, 80),
    outcome: 'ignored',
    reason,
  });
}

/**
 * Core ingestion pipeline for any normalized Telegram message (live, forwarded, or simulated in tests).
 */
async function ingestTelegramMessage(msg, options = {}) {
  const { skipAuthGroupCheck = false, skipDownload = false, deferNetwork = false } = options;
  const db = getDb();
  const tz = getTimezone();

  const chatId = String(msg.chatId);
  const messageId = Number(msg.messageId);
  const hasPhotos = Array.isArray(msg.photos) && msg.photos.length > 0;

  const collectionEnabled = getSetting('collection_enabled', 'true') === 'true';
  if (!collectionEnabled && !skipAuthGroupCheck) {
    logIgnoredMessage(msg, chatId, null, 'collection_disabled');
    return { ignored: true, reason: 'collection_disabled' };
  }

  // Check duplicate message
  const existingMsg = db
    .prepare('SELECT id, issue_id FROM telegram_messages WHERE chat_id = ? AND message_id = ?')
    .get(chatId, messageId);
  if (existingMsg) {
    return { duplicate: true, messageDbId: existingMsg.id, issueId: existingMsg.issue_id };
  }

  // Handle supergroup migration transparently if Telegram migrated this chat ID
  if (msg.migrateFromChatId) {
    const oldChatId = String(msg.migrateFromChatId);
    const oldGroup = db.prepare('SELECT * FROM telegram_groups WHERE chat_id = ?').get(oldChatId);
    const newGroup = db.prepare('SELECT * FROM telegram_groups WHERE chat_id = ?').get(chatId);
    if (oldGroup && !newGroup) {
      db.prepare(
        `UPDATE telegram_groups SET chat_id = ?, group_type = 'supergroup', updated_at = datetime('now') WHERE id = ?`
      ).run(chatId, oldGroup.id);
    }
  }

  // Check authorized group (unless manual forward / test bypass)
  const groupRow = db.prepare('SELECT * FROM telegram_groups WHERE chat_id = ?').get(chatId);
  if (!skipAuthGroupCheck && (!groupRow || !groupRow.is_enabled)) {
    logIgnoredMessage(msg, chatId, groupRow, 'unauthorized_or_disabled_group');
    return { ignored: true, reason: 'unauthorized_or_disabled_group' };
  }

  // Determine timestamps in Asia/Phnom_Penh
  const msgDateInput = msg.date ? msg.date : Math.floor(Date.now() / 1000);
  const forwardOrigDateInput = msg.forwardDate || null;
  const effectiveTimestamp = forwardOrigDateInput || msgDateInput;
  const zoned = toZonedParts(effectiveTimestamp, tz);
  const reportingDate = zoned.date;

  // Enforce customizable working days (everyday | mon_fri | sat_sun)
  const collectionDays = getSetting('collection_days', 'everyday');
  if (!skipAuthGroupCheck && collectionDays !== 'everyday') {
    const [y, m, d] = reportingDate.split('-').map(Number);
    const dayOfWeek = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
    if ((collectionDays === 'mon_fri' && isWeekend) || (collectionDays === 'sat_sun' && !isWeekend)) {
      logIgnoredMessage(msg, chatId, groupRow, 'outside_working_days');
      return { ignored: true, reason: 'outside_working_days', collectionDays };
    }
  }

  // Enforce customizable collection end time (e.g. 14:40 or 23:59 for whole day)
  const collectionEndTime = (getSetting('collection_end_time', '23:59') || '23:59').trim();
  if (!skipAuthGroupCheck && collectionEndTime && collectionEndTime !== '23:59' && collectionEndTime !== '24:00') {
    const msgHHMM = zoned.time24.slice(0, 5);
    if (msgHHMM > collectionEndTime) {
      logIgnoredMessage(msg, chatId, groupRow, 'after_collection_end_time');
      return { ignored: true, reason: 'after_collection_end_time', collectionEndTime };
    }
  }

  // If require_image_for_issue is enabled, ignore standalone text-only chat messages (allow replies to existing issues)
  const requireImage = getSetting('require_image_for_issue', 'true') === 'true';
  if (!skipAuthGroupCheck && requireImage && !hasPhotos) {
    let isReplyToExistingIssue = false;
    if (msg.replyToMessageId) {
      const parentMsg = db
        .prepare('SELECT issue_id FROM telegram_messages WHERE chat_id = ? AND message_id = ? AND issue_id IS NOT NULL')
        .get(chatId, Number(msg.replyToMessageId));
      isReplyToExistingIssue = Boolean(parentMsg);
    }
    if (!isReplyToExistingIssue) {
      logIgnoredMessage(msg, chatId, groupRow, 'image_required');
      return { ignored: true, reason: 'image_required' };
    }
  }

  const text = (msg.text || msg.caption || '').trim();
  const senderName = msg.senderName || msg.senderUsername || 'Unknown';
  const groupName = msg.groupTitle || groupRow?.title || `Group ${chatId}`;
  const isForwarded = Boolean(msg.isForwarded || forwardOrigDateInput);

  const unverifiedFields = [];
  if (isForwarded) {
    if (!forwardOrigDateInput) unverifiedFields.push('original_date');
    if (!msg.forwardedFromName && !msg.forwardedFromChat) unverifiedFields.push('original_sender');
  }

  const extracted = extractIssueFields(text);
  const attachmentIdsToDownload = [];

  const result = withTransaction((tx) => {
    ensureDailyReport(reportingDate);

    if (groupRow) {
      tx.prepare(
        `UPDATE telegram_groups
         SET title = COALESCE(NULLIF(?, ''), title),
             connection_status = 'connected',
             last_message_at = ?,
             updated_at = datetime('now')
         WHERE chat_id = ?`
      ).run(msg.groupTitle || '', zoned.isoUtc, chatId);
    }

    let targetIssueId = null;
    let messageRole = 'issue';
    let needsLinkReview = 0;

    if (msg.mediaGroupId) {
      const albumMsg = tx
        .prepare(
          `SELECT issue_id FROM telegram_messages
           WHERE chat_id = ? AND media_group_id = ? AND issue_id IS NOT NULL
           ORDER BY id ASC LIMIT 1`
        )
        .get(chatId, String(msg.mediaGroupId));
      if (albumMsg) {
        targetIssueId = albumMsg.issue_id;
        messageRole = 'media';
      }
    }

    if (!targetIssueId && msg.replyToMessageId) {
      const parentMsg = tx
        .prepare(
          `SELECT issue_id FROM telegram_messages
           WHERE chat_id = ? AND message_id = ? AND issue_id IS NOT NULL`
        )
        .get(chatId, Number(msg.replyToMessageId));
      if (parentMsg) {
        targetIssueId = parentMsg.issue_id;
        messageRole = 'update';
      }
    }

    if (!targetIssueId && extracted.isResolution && extracted.soReference) {
      const soMatch = tx
        .prepare(
          `SELECT id FROM issues
           WHERE reporting_date = ? AND so_reference = ? AND status NOT IN ('Closed')
           ORDER BY id DESC LIMIT 1`
        )
        .get(reportingDate, extracted.soReference);
      if (soMatch) {
        targetIssueId = soMatch.id;
        messageRole = 'update';
      }
    }

    if (!targetIssueId && extracted.isResolution) {
      const openIssues = tx
        .prepare(
          `SELECT id FROM issues
           WHERE reporting_date = ? AND group_id = ? AND status IN ('New', 'Pending', 'In Progress')
           ORDER BY id DESC`
        )
        .all(reportingDate, chatId);

      if (openIssues.length === 1) {
        targetIssueId = openIssues[0].id;
        messageRole = 'update';
      } else if (openIssues.length > 1) {
        needsLinkReview = 1;
      }
    }

    let action = 'created';

    if (targetIssueId) {
      action = messageRole === 'media' ? 'attached_media' : 'updated';

      if (messageRole === 'media' && text) {
        const parentIssue = tx.prepare('SELECT * FROM issues WHERE id = ?').get(targetIssueId);
        if (parentIssue && (!parentIssue.reason || parentIssue.title === 'Screenshot Issue Report')) {
          const fields = buildResolvedIssueFields({
            extracted,
            msg,
            groupName,
            senderName,
            isForwarded,
            zoned,
            fallbackStatus: parentIssue.status,
            fallbackFixDesc: parentIssue.fix_description,
            fallbackFixedTime: parentIssue.fixed_time,
            fallbackFixedDate: parentIssue.fixed_date,
          });
          tx.prepare(
            `UPDATE issues
             SET title = ?,
                 group_name = ?,
                 reported_by = ?,
                 reason = ?,
                 request_date = ?,
                 request_time = ?,
                 so_reference = COALESCE(?, so_reference),
                 status = ?,
                 fix_description = ?,
                 fixed_date = ?,
                 fixed_time = ?,
                 original_message = ?,
                 updated_at = datetime('now')
             WHERE id = ?`
          ).run(
            extracted.title,
            fields.finalGroupName,
            fields.finalReporter,
            extracted.reason,
            fields.finalRequestDate,
            fields.finalRequestTime,
            extracted.soReference,
            fields.finalStatus,
            fields.finalFixDesc,
            fields.finalFixedDate,
            fields.finalFixedTime,
            text,
            targetIssueId
          );
        }
      }

      if (messageRole === 'update') {
        const existingIssue = tx.prepare('SELECT * FROM issues WHERE id = ?').get(targetIssueId);
        if (extracted.isResolution) {
          const fixTime = extracted.extractedFixTime || zoned.time12;
          tx.prepare(
            `UPDATE issues
             SET status = 'Fixed',
                 fix_description = CASE
                   WHEN fix_description IS NULL OR fix_description = '' THEN ?
                   ELSE fix_description || char(10) || ?
                 END,
                 fixed_date = ?,
                 fixed_time = ?,
                 updated_at = datetime('now')
             WHERE id = ?`
          ).run(text, text, zoned.date, fixTime, targetIssueId);

          tx.prepare(
            `INSERT INTO issue_updates (issue_id, update_type, summary, previous_value, new_value, updated_by)
             VALUES (?, 'resolution', ?, ?, 'Fixed', ?)`
          ).run(targetIssueId, text, existingIssue.status, senderName);
        } else if (text) {
          tx.prepare(
            `INSERT INTO issue_updates (issue_id, update_type, summary, previous_value, new_value, updated_by)
             VALUES (?, 'follow_up', ?, NULL, ?, ?)`
          ).run(targetIssueId, text, text, senderName);
          tx.prepare(`UPDATE issues SET updated_at = datetime('now') WHERE id = ?`).run(targetIssueId);
        }
      }
    } else {
      const issueCode = generateIssueCode(tx, reportingDate);
      const tgLink = buildTelegramLink(chatId, messageId, msg.groupUsername);
      const fields = buildResolvedIssueFields({ extracted, msg, groupName, senderName, isForwarded, zoned });

      const insertRes = tx
        .prepare(
          `INSERT INTO issues (
            issue_code, reporting_date, title, group_id, group_name,
            reported_by, reported_by_username, reported_by_telegram_id,
            reason, request_date, request_time, so_reference,
            status, fix_description, fixed_date, fixed_time,
            original_message, telegram_message_link,
            review_status, needs_link_review, is_forwarded, unverified_fields
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending Review', ?, ?, ?)`
        )
        .run(
          issueCode,
          reportingDate,
          extracted.title,
          chatId,
          fields.finalGroupName,
          fields.finalReporter,
          msg.senderUsername || null,
          msg.senderId ? String(msg.senderId) : null,
          extracted.reason,
          fields.finalRequestDate,
          fields.finalRequestTime,
          extracted.soReference,
          fields.finalStatus,
          fields.finalFixDesc,
          fields.finalFixedDate,
          fields.finalFixedTime,
          text,
          tgLink,
          needsLinkReview,
          isForwarded ? 1 : 0,
          unverifiedFields.length > 0 ? JSON.stringify(unverifiedFields) : null
        );

      targetIssueId = Number(insertRes.lastInsertRowid);

      tx.prepare(
        `INSERT INTO issue_updates (issue_id, update_type, summary, new_value, updated_by)
         VALUES (?, 'created', 'Issue collected from Telegram', 'New', ?)`
      ).run(targetIssueId, senderName);
    }

    const msgInsert = tx
      .prepare(
        `INSERT INTO telegram_messages (
          chat_id, message_id, reply_to_message_id, media_group_id,
          sender_id, sender_name, sender_username, message_text,
          original_date_utc, reporting_date, is_forwarded,
          forwarded_from_name, forwarded_from_chat,
          forwarded_original_date_utc, forwarded_at_utc,
          issue_id, message_role, raw_payload
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        chatId,
        messageId,
        msg.replyToMessageId ? Number(msg.replyToMessageId) : null,
        msg.mediaGroupId ? String(msg.mediaGroupId) : null,
        msg.senderId ? String(msg.senderId) : null,
        senderName,
        msg.senderUsername || null,
        text,
        zoned.isoUtc,
        reportingDate,
        isForwarded ? 1 : 0,
        msg.forwardedFromName || null,
        msg.forwardedFromChat || null,
        forwardOrigDateInput ? toZonedParts(forwardOrigDateInput, tz).isoUtc : null,
        isForwarded ? toZonedParts(msgDateInput, tz).isoUtc : null,
        targetIssueId,
        messageRole,
        msg.rawPayload ? JSON.stringify(msg.rawPayload) : null
      );

    const telegramMsgDbId = Number(msgInsert.lastInsertRowid);
    const pendingAttIds = insertMessageAttachments(tx, targetIssueId, telegramMsgDbId, msg.photos || []);
    attachmentIdsToDownload.push(...pendingAttIds);

    markReportUpdated(reportingDate, zoned.isoUtc);

    return {
      action,
      issueId: targetIssueId,
      reportingDate,
      telegramMsgDbId,
      needsLinkReview: Boolean(needsLinkReview),
    };
  });

  const runPostSaveNetwork = async () => {
    if (!skipDownload && attachmentIdsToDownload.length > 0) {
      for (const attId of attachmentIdsToDownload) {
        await downloadAttachment(attId);
      }
    }

    const reactMode = getSetting('react_on_collect', 'on_approve');
    if (reactMode === 'on_collect' && getActiveBotToken() && result.issueId && result.action !== 'attached_media') {
      try {
        await callTelegramApiIPv4('setMessageReaction', {
          json: {
            chat_id: String(chatId),
            message_id: Number(messageId),
            reaction: [{ type: 'emoji', emoji: '❤️' }],
          },
        });
      } catch {
        // Ignore if group disables reactions
      }
    }
  };

  if (deferNetwork) {
    setImmediate(() => {
      runPostSaveNetwork().catch((err) => {
        console.error('[TelegramIngestor] Deferred post-save work failed:', err.message);
      });
    });
  } else {
    await runPostSaveNetwork();
  }

  emitDashboardEvent('issue_ingested', {
    action: result.action,
    issueId: result.issueId,
    reportingDate: result.reportingDate,
  });

  recordBotEvent({
    chatId,
    groupTitle: groupName,
    senderName,
    hasPhoto: hasPhotos,
    textPreview: text.slice(0, 80),
    outcome: result.action,
    issueId: result.issueId,
    reportingDate: result.reportingDate,
  });

  return result;
}

module.exports = {
  ingestTelegramMessage,
};
