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
  const rawFixSpec = st ? st.fixedTimeRaw : extracted.extractedFixTimeRaw;
  const resolvedFix = rawFixSpec ? resolveRequestDateAndTime(rawFixSpec, zoned.date) : null;
  const finalFixedTime = st
    ? (resolvedFix?.requestTime || st.fixedTime)
    : (finalStatus === 'Fixed' ? (resolvedFix?.requestTime || extracted.extractedFixTime || zoned.time12) : fallbackFixedTime);
  const finalFixedDate =
    finalStatus === 'Fixed' || finalFixedTime
      ? (resolvedFix?.hasExplicitDate ? resolvedFix.requestDate : (fallbackFixedDate || zoned.date))
      : null;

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
  const tracked = next.catch(() => {}).finally(() => {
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

  const check = await evaluateIngestionPolicy(db, msg, skipAuthGroupCheck);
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

  const extracted = await extractIssueFields(text);
  const attachmentIdsToDownload = [];
  const autoApprove = (await getSetting('auto_approve_collected', 'false')) === 'true';

  const result = await withTransaction(async (tx) => {
    await ensureDailyReport(reportingDate, tx);

    if (groupRow) {
      await tx.run(
        `UPDATE telegram_groups
         SET title = COALESCE(NULLIF(?, ''), title),
             connection_status = 'connected',
             last_message_at = ?,
             updated_at = datetime('now')
         WHERE chat_id = ?`,
        msg.groupTitle || '',
        zoned.isoUtc,
        chatId
      );
    }

    const { targetIssueId: resolvedId, messageRole, needsLinkReview } = await resolveTargetIssue(tx, {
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
        const parentIssue = await tx.get('SELECT * FROM issues WHERE id = ?', targetIssueId);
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
          await tx.run(
            `UPDATE issues
             SET title = ?, group_name = ?, reported_by = ?, reason = ?,
                 request_date = ?, request_time = ?, so_reference = COALESCE(?, so_reference),
                 status = ?, fix_description = ?, fixed_date = ?, fixed_time = ?,
                 original_message = ?, updated_at = datetime('now')
             WHERE id = ?`,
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
        const existingIssue = await tx.get('SELECT * FROM issues WHERE id = ?', targetIssueId);
        if (extracted.isResolution) {
          const resolvedFix = extracted.extractedFixTimeRaw
            ? resolveRequestDateAndTime(extracted.extractedFixTimeRaw, zoned.date)
            : null;
          const fixTime = resolvedFix?.requestTime || extracted.extractedFixTime || zoned.time12;
          const fixDate = resolvedFix?.hasExplicitDate ? resolvedFix.requestDate : zoned.date;
          const nextFixDesc = existingIssue?.fix_description
            ? `${existingIssue.fix_description}\n${text}`
            : text;
          await tx.run(
            `UPDATE issues
             SET status = 'Fixed',
                 fix_description = ?,
                 fixed_date = ?, fixed_time = ?, updated_at = datetime('now')
             WHERE id = ?`,
            nextFixDesc,
            fixDate,
            fixTime,
            targetIssueId
          );

          await tx.run(
            `INSERT INTO issue_updates (issue_id, update_type, summary, previous_value, new_value, updated_by)
             VALUES (?, 'resolution', ?, ?, 'Fixed', ?)`,
            targetIssueId,
            text,
            existingIssue?.status || null,
            senderName
          );
        } else if (text) {
          await tx.run(
            `INSERT INTO issue_updates (issue_id, update_type, summary, previous_value, new_value, updated_by)
             VALUES (?, 'follow_up', ?, NULL, ?, ?)`,
            targetIssueId,
            text,
            text,
            senderName
          );
          await tx.run(`UPDATE issues SET updated_at = datetime('now') WHERE id = ?`, targetIssueId);
        }
      }
    } else {
      const issueCode = await generateIssueCode(tx, reportingDate);
      const tgLink = buildTelegramLink(chatId, messageId, msg.groupUsername);
      const fields = buildResolvedIssueFields({ extracted, msg, groupName, senderName, isForwarded, zoned });
      const initialReviewStatus = autoApprove ? 'Approved' : 'Pending Review';

      const insertRes = await tx.run(
        `INSERT INTO issues (
          issue_code, reporting_date, title, group_id, group_name,
          reported_by, reported_by_username, reported_by_telegram_id,
          reason, request_date, request_time, so_reference,
          status, fix_description, fixed_date, fixed_time,
          original_message, telegram_message_link,
          review_status, needs_link_review, is_forwarded, unverified_fields
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        initialReviewStatus,
        needsLinkReview,
        isForwarded ? 1 : 0,
        unverifiedFields.length > 0 ? JSON.stringify(unverifiedFields) : null
      );

      targetIssueId = Number(insertRes.lastInsertRowid);
      await tx.run(
        `INSERT INTO issue_updates (issue_id, update_type, summary, new_value, updated_by)
         VALUES (?, 'created', ?, ?, ?)`,
        targetIssueId,
        autoApprove ? 'Issue collected from Telegram (Auto-Approved)' : 'Issue collected from Telegram',
        'New',
        senderName
      );
    }

    const msgInsert = await tx.run(
      `INSERT INTO telegram_messages (
        chat_id, message_id, reply_to_message_id, media_group_id,
        sender_id, sender_name, sender_username, message_text,
        original_date_utc, reporting_date, is_forwarded,
        forwarded_from_name, forwarded_from_chat,
        forwarded_original_date_utc, forwarded_at_utc,
        issue_id, message_role, raw_payload
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
    attachmentIdsToDownload.push(...(await insertMessageAttachments(tx, targetIssueId, telegramMsgDbId, msg.photos || [])));
    await markReportUpdated(reportingDate, zoned.isoUtc, tx);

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
    const reactMode = await getSetting('react_on_collect', 'on_approve');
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
  enqueueByChat,
};
