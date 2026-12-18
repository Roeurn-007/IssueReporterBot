const fs = require('fs');
const { getDb, withTransaction } = require('../db/database');
const { toZonedParts } = require('../utils/timezone');
const { getTimezone } = require('./dailyReportService');
const { extractIssueFields, resolveRequestDateAndTime } = require('./issueExtractor');
const { emitDashboardEvent } = require('./eventBus');
const { recordBotEvent } = require('./telegramState');
const { downloadAttachment } = require('./telegramApi');
const { insertMessageAttachments } = require('./telegramNormalizer');
const { ingestTelegramMessage, enqueueByChat } = require('./telegramIngestor');

/**
 * Handle edited Telegram messages/captions/photos so edits like "Not yet fix" -> "Fixed 2:10 PM"
 * or replaced screenshots update the existing issue in the database and dashboard.
 */
async function handleEditedTelegramMessage(msg, options = {}) {
  return enqueueByChat(msg?.chatId, () => handleEditedTelegramMessageInternal(msg, options));
}

async function handleEditedTelegramMessageInternal(msg, options = {}) {
  const { skipDownload = false, deferNetwork = false } = options;
  const db = getDb();
  const chatId = String(msg.chatId);
  const messageId = Number(msg.messageId);
  const existing = await db.get(
    'SELECT id, issue_id, message_role FROM telegram_messages WHERE chat_id = ? AND message_id = ?',
    chatId,
    messageId
  );

  if (!existing || !existing.issue_id) {
    return ingestTelegramMessage(msg, options);
  }

  const issueRow = await db.get('SELECT request_date, reporting_date, status FROM issues WHERE id = ?', existing.issue_id);
  const tz = await getTimezone();
  const zoned = toZonedParts(msg.date || Math.floor(Date.now() / 1000), tz);
  const baseDate = issueRow?.request_date || zoned.date;

  const text = (msg.text || msg.caption || '').trim();
  const extracted = await extractIssueFields(text);
  const st = extracted.structured;

  const attachmentIdsToDownload = [];
  const oldAttachmentsToCleanup = [];

  await withTransaction(async (tx) => {
    await tx.run(`UPDATE telegram_messages SET message_text = ? WHERE id = ?`, text, existing.id);

    if (existing.message_role === 'update') {
      if (extracted.isResolution) {
        const resolvedFix = extracted.extractedFixTimeRaw
          ? resolveRequestDateAndTime(extracted.extractedFixTimeRaw, zoned.date)
          : null;
        const fixTime = resolvedFix?.requestTime || extracted.extractedFixTime || zoned.time12;
        await tx.run(
          `UPDATE issues
           SET status = 'Fixed',
               fix_description = ?,
               fixed_date = CASE WHEN ? = 1 THEN ? ELSE COALESCE(fixed_date, ?) END,
               fixed_time = ?,
               updated_at = datetime('now')
           WHERE id = ?`,
          text,
          resolvedFix?.hasExplicitDate ? 1 : 0,
          resolvedFix?.requestDate || zoned.date,
          zoned.date,
          fixTime,
          existing.issue_id
        );
      } else if (text && issueRow?.status !== 'Fixed') {
        await tx.run(
          `UPDATE issues
           SET fix_description = ?,
               updated_at = datetime('now')
           WHERE id = ?`,
          text,
          existing.issue_id
        );
      }
    } else if (st) {
      const resolvedReq = st.requestTime
        ? resolveRequestDateAndTime(st.requestTime, zoned.date)
        : { requestDate: baseDate, requestTime: null };
      const resolvedFix = st.fixedTimeRaw
        ? resolveRequestDateAndTime(st.fixedTimeRaw, zoned.date)
        : null;
      const fixDateFallback = resolvedFix?.hasExplicitDate ? resolvedFix.requestDate : zoned.date;

      await tx.run(
        `UPDATE issues
         SET title = ?,
             group_name = ?,
             reported_by = ?,
             request_date = COALESCE(?, request_date),
             request_time = COALESCE(?, request_time),
             reason = ?,
             status = ?,
             fix_description = ?,
             fixed_date = CASE WHEN ? = 'Fixed' OR CAST(? AS TEXT) IS NOT NULL THEN (CASE WHEN ? = 1 THEN ? ELSE COALESCE(fixed_date, ?) END) ELSE NULL END,
             fixed_time = CASE WHEN ? = 'Fixed' OR CAST(? AS TEXT) IS NOT NULL THEN COALESCE(?, fixed_time) ELSE NULL END,
             original_message = ?,
             so_reference = COALESCE(?, so_reference),
             updated_at = datetime('now')
         WHERE id = ?`,
        extracted.title,
        st.groupName,
        st.reportedBy,
        resolvedReq.requestDate,
        resolvedReq.requestTime,
        extracted.reason,
        st.status,
        st.fixDescription,
        st.status,
        st.fixedTime,
        resolvedFix?.hasExplicitDate ? 1 : 0,
        fixDateFallback,
        zoned.date,
        st.status,
        st.fixedTime,
        resolvedFix?.requestTime || st.fixedTime,
        text,
        extracted.soReference,
        existing.issue_id
      );
    } else if (extracted.isResolution) {
      const resolvedFix = extracted.extractedFixTimeRaw
        ? resolveRequestDateAndTime(extracted.extractedFixTimeRaw, zoned.date)
        : null;
      const fixTime = resolvedFix?.requestTime || extracted.extractedFixTime || zoned.time12;
      await tx.run(
        `UPDATE issues
         SET status = 'Fixed',
             fix_description = ?,
             fixed_date = CASE WHEN ? = 1 THEN ? ELSE COALESCE(fixed_date, ?) END,
             fixed_time = ?,
             original_message = ?,
             updated_at = datetime('now')
         WHERE id = ?`,
        text,
        resolvedFix?.hasExplicitDate ? 1 : 0,
        resolvedFix?.requestDate || zoned.date,
        zoned.date,
        fixTime,
        text,
        existing.issue_id
      );
    } else if (text) {
      await tx.run(
        `UPDATE issues
         SET title = ?,
             reason = ?,
             original_message = ?,
             so_reference = COALESCE(?, so_reference),
             updated_at = datetime('now')
         WHERE id = ?`,
        extracted.title,
        extracted.reason,
        text,
        extracted.soReference,
        existing.issue_id
      );
    }

    const photos = Array.isArray(msg.photos) ? msg.photos : [];
    if (photos.length > 0) {
      const existingAtts = await tx.all(
        'SELECT id, telegram_file_unique_id, file_path, file_name FROM issue_attachments WHERE telegram_message_id = ?',
        existing.id
      );

      const newPhoto = photos[0];
      const alreadyMatches = existingAtts.some(
        (a) => newPhoto.fileUniqueId && a.telegram_file_unique_id === newPhoto.fileUniqueId
      );

      if (!alreadyMatches) {
        for (const oldAtt of existingAtts) {
          oldAttachmentsToCleanup.push(oldAtt);
          await tx.run('DELETE FROM issue_attachments WHERE id = ?', oldAtt.id);
        }
        const pendingAttIds = await insertMessageAttachments(tx, existing.issue_id, existing.id, photos);
        attachmentIdsToDownload.push(...pendingAttIds);
      }
    }

    await tx.run(
      `INSERT INTO issue_updates (issue_id, telegram_message_id, update_type, summary, updated_by)
       VALUES (?, ?, 'edited', ?, ?)`,
      existing.issue_id,
      existing.id,
      `Telegram message edited: ${text.slice(0, 120)}`,
      msg.senderName || 'Telegram User'
    );
  });

  const cleanupOldAttachments = async () => {
    for (const oldAtt of oldAttachmentsToCleanup) {
      if (oldAtt.file_path && fs.existsSync(oldAtt.file_path)) {
        try {
          fs.unlinkSync(oldAtt.file_path);
        } catch {
          // ignore local cleanup errors
        }
      }
    }
  };

  if (deferNetwork) {
    setImmediate(() => {
      cleanupOldAttachments().catch((err) => {
        console.error('[TelegramEdit] Attachment cleanup failed:', err.message);
      });
    });
  } else {
    await cleanupOldAttachments();
  }

  if (!skipDownload && attachmentIdsToDownload.length > 0) {
    const runDeferredDownloads = async () => {
      for (const attId of attachmentIdsToDownload) {
        await downloadAttachment(attId);
      }
    };
    if (deferNetwork) {
      setImmediate(() => {
        runDeferredDownloads().catch((err) => {
          console.error('[TelegramEdit] Deferred attachment download error:', err.message);
        });
      });
    } else {
      await runDeferredDownloads();
    }
  }

  emitDashboardEvent('issue_updated', {
    issueId: existing.issue_id,
    reportingDate: issueRow?.reporting_date || null,
  });
  recordBotEvent({
    chatId,
    groupTitle: msg.groupTitle || `Chat ${chatId}`,
    senderName: msg.senderName || 'Telegram User',
    hasPhoto: Array.isArray(msg.photos) && msg.photos.length > 0,
    textPreview: text.slice(0, 80),
    outcome: 'edited',
    issueId: existing.issue_id,
  });
  return { action: 'edited', issueId: existing.issue_id };
}

module.exports = {
  handleEditedTelegramMessage,
};
