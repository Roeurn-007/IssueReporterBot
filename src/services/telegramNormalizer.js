const path = require('path');

async function generateIssueCode(db, reportingDate) {
  if (db.dialect === 'postgres') {
    await db.get('SELECT pg_advisory_xact_lock(hashtext(?))', `issue_code:${reportingDate}`);
  }
  const compactDate = reportingDate.replace(/-/g, '');
  const prefix = `ISS-${compactDate}-`;
  const rows = await db.all(
    `SELECT issue_code FROM issues WHERE issue_code LIKE ?`,
    `${prefix}%`
  );
  let maxNum = 0;
  for (const row of rows) {
    if (row && row.issue_code) {
      const part = Number(row.issue_code.replace(prefix, ''));
      if (!Number.isNaN(part) && part > maxNum) maxNum = part;
    }
  }
  return `${prefix}${String(maxNum + 1).padStart(3, '0')}`;
}

function buildTelegramLink(chatId, messageId, username = null) {
  if (!chatId || !messageId) return null;
  if (username) {
    return `https://t.me/${username}/${messageId}`;
  }
  const strId = String(chatId);
  if (strId.startsWith('-100')) {
    return `https://t.me/c/${strId.slice(4)}/${messageId}`;
  }
  return null;
}

/**
 * Shared attachment DB insertion helper for both ingestion and edited messages.
 */
async function insertMessageAttachments(tx, issueId, telegramMsgDbId, photos = []) {
  const pendingIds = [];
  for (const photo of photos) {
    if (photo.localPath) {
      await tx.run(
        `INSERT INTO issue_attachments (
          issue_id, telegram_message_id, telegram_file_id, telegram_file_unique_id,
          file_name, file_path, mime_type, file_size, download_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'downloaded')`,
        issueId,
        telegramMsgDbId,
        photo.fileId || null,
        photo.fileUniqueId || null,
        photo.fileName || path.basename(photo.localPath),
        photo.localPath,
        photo.mimeType || 'image/jpeg',
        photo.fileSize || null
      );
    } else if (photo.fileId) {
      const attRes = await tx.run(
        `INSERT INTO issue_attachments (
          issue_id, telegram_message_id, telegram_file_id, telegram_file_unique_id, download_status
        ) VALUES (?, ?, ?, ?, 'pending')`,
        issueId,
        telegramMsgDbId,
        photo.fileId,
        photo.fileUniqueId || null
      );
      pendingIds.push(Number(attRes.lastInsertRowid));
    }
  }
  return pendingIds;
}

/**
 * Convert a Telegraf ctx.message / channelPost into our normalized message object.
 */
function normalizeTelegrafMessage(ctx, rawMessage = null) {
  const m = rawMessage || ctx.message || ctx.editedMessage || ctx.channelPost || ctx.editedChannelPost;
  if (!m) return null;
  const chat = ctx.chat || m.chat;
  const from = m.from || {};
  const senderChat = m.sender_chat || {};

  let forwardDate = null;
  let forwardedFromName = null;
  let forwardedFromChat = null;
  let isForwarded = false;

  if (m.forward_origin) {
    isForwarded = true;
    forwardDate = m.forward_origin.date;
    if (m.forward_origin.sender_user) {
      const u = m.forward_origin.sender_user;
      forwardedFromName = [u.first_name, u.last_name].filter(Boolean).join(' ') || u.username;
    } else if (m.forward_origin.sender_user_name) {
      forwardedFromName = m.forward_origin.sender_user_name;
    } else if (m.forward_origin.chat) {
      forwardedFromChat = m.forward_origin.chat.title;
    }
  } else if (m.forward_date) {
    isForwarded = true;
    forwardDate = m.forward_date;
    if (m.forward_from) {
      forwardedFromName = [m.forward_from.first_name, m.forward_from.last_name].filter(Boolean).join(' ');
    }
    if (m.forward_from_chat) {
      forwardedFromChat = m.forward_from_chat.title;
    }
  }

  const photos = [];
  if (Array.isArray(m.photo) && m.photo.length > 0) {
    const largest = m.photo[m.photo.length - 1];
    photos.push({
      fileId: largest.file_id,
      fileUniqueId: largest.file_unique_id,
      fileSize: largest.file_size,
    });
  } else if (
    m.document &&
    ((m.document.mime_type && m.document.mime_type.startsWith('image/')) ||
      /\.(png|jpe?g|webp|gif|bmp)$/i.test(m.document.file_name || ''))
  ) {
    photos.push({
      fileId: m.document.file_id,
      fileUniqueId: m.document.file_unique_id,
      fileName: m.document.file_name,
      mimeType: m.document.mime_type || 'image/jpeg',
      fileSize: m.document.file_size,
    });
  }

  return {
    chatId: String(chat.id),
    groupTitle: chat.title || chat.username || 'Private Forward',
    groupUsername: chat.username || null,
    messageId: m.message_id,
    replyToMessageId: m.reply_to_message ? m.reply_to_message.message_id : null,
    mediaGroupId: m.media_group_id || null,
    migrateFromChatId: m.migrate_from_chat_id ? String(m.migrate_from_chat_id) : null,
    senderId: from.id ? String(from.id) : (senderChat.id ? String(senderChat.id) : null),
    senderName:
      [from.first_name, from.last_name].filter(Boolean).join(' ') ||
      from.username ||
      m.author_signature ||
      senderChat.title ||
      senderChat.username ||
      'Unknown',
    senderUsername: from.username || senderChat.username || null,
    text: m.text || m.caption || '',
    date: m.date,
    isForwarded,
    forwardDate,
    forwardedFromName,
    forwardedFromChat,
    photos,
    rawPayload: m,
  };
}

module.exports = {
  generateIssueCode,
  buildTelegramLink,
  insertMessageAttachments,
  normalizeTelegrafMessage,
};
