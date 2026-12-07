const { getDb, withTransaction } = require('../db/database');
const { toZonedParts } = require('../utils/timezone');
const {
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
const { evaluateIngestionPolicy, resolveTargetIssue } = require('./telegramCollectionPolicy');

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

const chatIngestionQueues = new Map();

function enqueueByChat(chatId, taskFn) {
  const key = String(chatId || 'default');
  const prev = chatIngestionQueues.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(taskFn);
  const tracked = next.finally(() => {
    if (chatIngestionQueues.get(key) === tracked) {
      chatIngestionQueues.delete(key);
    }
  });
  chatIngestionQueues.set(key, tracked);
  return next;
}

/**
 * Core ingestion pipeline for any normalized Telegram message (live, forwarded, or simulated in tests).
 */
async function ingestTelegramMessage(msg, options = {}) {
  return enqueueByChat(msg?.chatId, () => ingestTelegramMessageInternal(msg, options));
}

async function ingestTelegramMessageInternal(msg, options = {}) {
  const { skipAuthGroupCheck = false, skipDownload = false, deferNetwork = false } = options;
  const db = getDb();

  const check = evaluateIngestionPolicy(db, msg, skipAuthGroupCheck);
  if (!check.proceed) {
    return check.response;
  }

  const {
    tz,
    chatId,
    messageId,
    hasPhotos,
    groupRow,
    msgDateInput,
    forwardOrigDateInput,
    zoned,
    reportingDate,
  } = check.context;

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

    const { targetIssueId: resolvedId, messageRole, needsLinkReview } = resolveTargetIssue(tx, {
      msg,
      chatId,
      reportingDate,
      extracted,
      zoned,
    });

    let targetIssueId = resolvedId;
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
             SET title = ?, group_name = ?, reported_by = ?, reason = ?,
                 request_date = ?, request_time = ?, so_reference = COALESCE(?, so_reference),
                 status = ?, fix_description = ?, fixed_date = ?, fixed_time = ?,
                 original_message = ?, updated_at = datetime('now')
             WHERE id = ?`
          ).run(
            extracted.title, fields.finalGroupName, fields.finalReporter, extracted.reason,
            fields.finalRequestDate, fields.finalRequestTime, extracted.soReference,
            fields.finalStatus, fields.finalFixDesc, fields.finalFixedDate, fields.finalFixedTime,
            text, targetIssueId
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
                 fixed_date = ?, fixed_time = ?, updated_at = datetime('now')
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
      const autoApprove = getSetting('auto_approve_collected', 'false') === 'true';
      const initialReviewStatus = autoApprove ? 'Approved' : 'Pending Review';

      const insertRes = tx
        .prepare(
          `INSERT INTO issues (
            issue_code, reporting_date, title, group_id, group_name,
            reported_by, reported_by_username, reported_by_telegram_id,
            reason, request_date, request_time, so_reference,
            status, fix_description, fixed_date, fixed_time,
            original_message, telegram_message_link,
            review_status, needs_link_review, is_forwarded, unverified_fields
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          issueCode, reportingDate, extracted.title, chatId, fields.finalGroupName,
          fields.finalReporter, msg.senderUsername || null, msg.senderId ? String(msg.senderId) : null,
          extracted.reason, fields.finalRequestDate, fields.finalRequestTime, extracted.soReference,
          fields.finalStatus, fields.finalFixDesc, fields.finalFixedDate, fields.finalFixedTime,
          text, tgLink, initialReviewStatus, needsLinkReview, isForwarded ? 1 : 0,
          unverifiedFields.length > 0 ? JSON.stringify(unverifiedFields) : null
        );

      targetIssueId = Number(insertRes.lastInsertRowid);
      tx.prepare(
        `INSERT INTO issue_updates (issue_id, update_type, summary, new_value, updated_by)
         VALUES (?, 'created', ?, ?, ?)`
      ).run(
        targetIssueId,
        autoApprove ? 'Issue collected from Telegram (Auto-Approved)' : 'Issue collected from Telegram',
        'New',
        senderName
      );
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
        chatId, messageId, msg.replyToMessageId ? Number(msg.replyToMessageId) : null,
        msg.mediaGroupId ? String(msg.mediaGroupId) : null, msg.senderId ? String(msg.senderId) : null,
        senderName, msg.senderUsername || null, text, zoned.isoUtc, reportingDate,
        isForwarded ? 1 : 0, msg.forwardedFromName || null, msg.forwardedFromChat || null,
        forwardOrigDateInput ? toZonedParts(forwardOrigDateInput, tz).isoUtc : null,
        isForwarded ? toZonedParts(msgDateInput, tz).isoUtc : null,
        targetIssueId, messageRole, msg.rawPayload ? JSON.stringify(msg.rawPayload) : null
      );

    const telegramMsgDbId = Number(msgInsert.lastInsertRowid);
    attachmentIdsToDownload.push(...insertMessageAttachments(tx, targetIssueId, telegramMsgDbId, msg.photos || []));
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
    const autoApprove = getSetting('auto_approve_collected', 'false') === 'true';
    const shouldReact =
      reactMode === 'on_collect' ||
      (result.action === 'created' && autoApprove && (reactMode === 'on_approve' || reactMode === 'true'));
    if (shouldReact && getActiveBotToken() && result.issueId && result.action !== 'attached_media') {
      try {
        await callTelegramApiIPv4('setMessageReaction', {
          json: { chat_id: String(chatId), message_id: Number(messageId), reaction: [{ type: 'emoji', emoji: '❤️' }] },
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

  emitDashboardEvent('issue_ingested', { action: result.action, issueId: result.issueId, reportingDate: result.reportingDate });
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
