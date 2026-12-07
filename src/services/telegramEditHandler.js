const fs = require('fs');
const { getDb, withTransaction } = require('../db/database');
const { toZonedParts } = require('../utils/timezone');
const { getTimezone } = require('./dailyReportService');
const { extractIssueFields, resolveRequestDateAndTime } = require('./issueExtractor');
const { emitDashboardEvent } = require('./eventBus');
const { recordBotEvent } = require('./telegramState');
const { downloadAttachment } = require('./telegramApi');
const { insertMessageAttachments } = require('./telegramNormalizer');
const { ingestTelegramMessage } = require('./telegramIngestor');

/**
 * Handle edited Telegram messages/captions/photos so edits like "Not yet fix" -> "Fixed 2:10 PM"
 * or replaced screenshots update the existing issue in the database and dashboard.
 */
async function handleEditedTelegramMessage(msg, options = {}) {
  const { skipDownload = false, deferNetwork = false } = options;
  const db = getDb();
  const chatId = String(msg.chatId);
  const messageId = Number(msg.messageId);
  const existing = db
    .prepare('SELECT id, issue_id, message_role FROM telegram_messages WHERE chat_id = ? AND message_id = ?')
    .get(chatId, messageId);

  if (!existing || !existing.issue_id) {
    return ingestTelegramMessage(msg, options);
  }

  const issueRow = db.prepare('SELECT request_date FROM issues WHERE id = ?').get(existing.issue_id);
  const tz = getTimezone();
  const zoned = toZonedParts(msg.date || Math.floor(Date.now() / 1000), tz);
  const baseDate = issueRow?.request_date || zoned.date;

  const text = (msg.text || '').trim();
  const extracted = extractIssueFields(text);
  const st = extracted.structured;

  const attachmentIdsToDownload = [];
  const oldFilesToCleanup = [];

  withTransaction((tx) => {
    tx.prepare(`UPDATE telegram_messages SET message_text = ? WHERE id = ?`).run(text, existing.id);

    if (existing.message_role === 'update') {
      if (extracted.isResolution) {
        const fixTime = extracted.extractedFixTime || zoned.time12;
        tx.prepare(
          `UPDATE issues
           SET status = 'Fixed',
               fix_description = ?,
               fixed_date = COALESCE(fixed_date, ?),
               fixed_time = ?,
               updated_at = datetime('now')
           WHERE id = ?`
        ).run(text, zoned.date, fixTime, existing.issue_id);
      }
    } else if (st) {
      const resolvedReq = st.requestTime
        ? resolveRequestDateAndTime(st.requestTime, zoned.date)
        : { requestDate: baseDate, requestTime: null };

      tx.prepare(
        `UPDATE issues
         SET title = ?,
             group_name = ?,
             reported_by = ?,
             request_date = COALESCE(?, request_date),
             request_time = COALESCE(?, request_time),
             reason = ?,
             status = ?,
             fix_description = ?,
             fixed_date = CASE WHEN ? = 'Fixed' OR ? IS NOT NULL THEN COALESCE(fixed_date, ?) ELSE NULL END,
             fixed_time = CASE WHEN ? = 'Fixed' OR ? IS NOT NULL THEN COALESCE(?, fixed_time) ELSE NULL END,
             original_message = ?,
             so_reference = COALESCE(?, so_reference),
             updated_at = datetime('now')
         WHERE id = ?`
      ).run(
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
        zoned.date,
        st.status,
        st.fixedTime,
        st.fixedTime,
        text,
        extracted.soReference,
        existing.issue_id
      );
    } else if (extracted.isResolution) {
      const fixTime = extracted.extractedFixTime || zoned.time12;
      tx.prepare(
        `UPDATE issues
         SET status = 'Fixed',
             fix_description = ?,
             fixed_date = COALESCE(fixed_date, ?),
             fixed_time = ?,
             updated_at = datetime('now')
         WHERE id = ?`
      ).run(text, zoned.date, fixTime, existing.issue_id);
    } else if (text) {
      tx.prepare(
        `UPDATE issues
         SET title = ?,
             reason = ?,
             original_message = ?,
             so_reference = COALESCE(?, so_reference),
             updated_at = datetime('now')
         WHERE id = ?`
      ).run(extracted.title, extracted.reason, text, extracted.soReference, existing.issue_id);
    }

    const photos = Array.isArray(msg.photos) ? msg.photos : [];
    if (photos.length > 0) {
      const existingAtts = tx
        .prepare('SELECT id, telegram_file_unique_id, file_path FROM issue_attachments WHERE telegram_message_id = ?')
        .all(existing.id);

      const newPhoto = photos[0];
      const alreadyMatches = existingAtts.some(
        (a) => newPhoto.fileUniqueId && a.telegram_file_unique_id === newPhoto.fileUniqueId
      );

      if (!alreadyMatches) {
        for (const oldAtt of existingAtts) {
          if (oldAtt.file_path) oldFilesToCleanup.push(oldAtt.file_path);
          tx.prepare('DELETE FROM issue_attachments WHERE id = ?').run(oldAtt.id);
        }
        const pendingAttIds = insertMessageAttachments(tx, existing.issue_id, existing.id, photos);
        attachmentIdsToDownload.push(...pendingAttIds);
      }
    }

    tx.prepare(
      `INSERT INTO issue_updates (issue_id, telegram_message_id, update_type, summary, updated_by)
       VALUES (?, ?, 'edited', ?, ?)`
    ).run(existing.issue_id, existing.id, `Telegram message edited: ${text.slice(0, 120)}`, msg.senderName || 'Telegram User');
  });

  for (const oldPath of oldFilesToCleanup) {
    if (oldPath && fs.existsSync(oldPath)) {
      try {
        fs.unlinkSync(oldPath);
      } catch {
        // ignore cleanup errors
      }
    }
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

  emitDashboardEvent('issue_updated', { issueId: existing.issue_id });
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
