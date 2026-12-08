const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { config } = require('../config/env');
const { getDb } = require('../db/database');
const { getSetting } = require('./dailyReportService');
const { emitDashboardEvent } = require('./eventBus');
const { getActiveBotToken } = require('./telegramState');
const {
  uploadFileToStorage,
  ensureLocalAttachmentFile,
  ensureLocalExportFile,
} = require('./storageService');

const ipv4Agent = new https.Agent({ family: 4, keepAlive: true });

/**
 * Call Telegram Bot API directly over IPv4 (supports JSON body or multipart/form-data file upload).
 */
function callTelegramApiIPv4(method, { json = null, fields = null, file = null } = {}) {
  const token = getActiveBotToken();
  if (!token) {
    return Promise.reject(new Error('Telegram bot token is not configured'));
  }

  let headers = {};
  let bodyBuffer;

  if (file) {
    const boundary = `----TgIssueBoundary${crypto.randomBytes(12).toString('hex')}`;
    const parts = [];
    for (const [key, val] of Object.entries(fields || {})) {
      if (val !== undefined && val !== null && val !== '') {
        parts.push(
          Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${val}\r\n`,
            'utf8'
          )
        );
      }
    }
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${file.fieldName}"; filename="${file.filename}"\r\nContent-Type: ${file.contentType || 'application/octet-stream'}\r\n\r\n`,
        'utf8'
      )
    );
    parts.push(file.buffer);
    parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
    bodyBuffer = Buffer.concat(parts);
    headers = {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': bodyBuffer.length,
    };
  } else {
    bodyBuffer = Buffer.from(JSON.stringify(json || {}), 'utf8');
    headers = {
      'Content-Type': 'application/json',
      'Content-Length': bodyBuffer.length,
    };
  }

  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: 'api.telegram.org',
        port: 443,
        path: `/bot${token}/${method}`,
        method: 'POST',
        agent: ipv4Agent,
        family: 4,
        timeout: 30000,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          try {
            const parsed = JSON.parse(raw);
            if (!parsed.ok) {
              return reject(new Error(parsed.description || `Telegram API error (${res.statusCode})`));
            }
            resolve(parsed.result);
          } catch {
            reject(new Error(`Invalid Telegram response (${res.statusCode}): ${raw.slice(0, 120)}`));
          }
        });
      }
    );

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error(`Timeout calling Telegram ${method}`));
    });
    req.write(bodyBuffer);
    req.end();
  });
}

/**
 * Download a URL to a Buffer using Node's https with IPv4 preference (avoids Windows/Render IPv6 fetch failures).
 */
function downloadUrlToBuffer(url, redirectsLeft = 3) {
  return new Promise((resolve, reject) => {
    https
      .get(url, { family: 4, timeout: 15000 }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
          res.resume();
          return resolve(downloadUrlToBuffer(res.headers.location, redirectsLeft - 1));
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode} downloading Telegram file`));
        }
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve(Buffer.concat(chunks)));
        res.on('error', reject);
      })
      .on('error', reject)
      .on('timeout', function () {
        this.destroy(new Error('Timeout downloading Telegram file'));
      });
  });
}

async function getTelegramFileUrlIPv4(fileId) {
  const token = getActiveBotToken();
  const fileInfo = await callTelegramApiIPv4('getFile', { json: { file_id: fileId } });
  if (!fileInfo || !fileInfo.file_path) {
    throw new Error('Telegram file_path missing');
  }
  return `https://api.telegram.org/file/bot${token}/${fileInfo.file_path}`;
}

/**
 * Download a file from Telegram over IPv4 and save locally.
 */
async function downloadAttachment(attachmentId) {
  const db = getDb();
  const att = await db.get('SELECT * FROM issue_attachments WHERE id = ?', attachmentId);
  if (!att) throw new Error('Attachment not found');

  if (!att.telegram_file_id) {
    return att;
  }

  if (!getActiveBotToken()) {
    await db.run(
      `UPDATE issue_attachments
       SET download_status = 'failed',
           retry_count = retry_count + 1,
           error_message = 'Telegram bot is in standby mode (no token configured)',
           updated_at = datetime('now')
       WHERE id = ?`,
      attachmentId
    );
    return db.get('SELECT * FROM issue_attachments WHERE id = ?', attachmentId);
  }

  try {
    const fileUrl = await getTelegramFileUrlIPv4(att.telegram_file_id);
    const buffer = await downloadUrlToBuffer(fileUrl);

    if (buffer.length < 16) {
      throw new Error('Downloaded file is empty or too small');
    }

    const ext = path.extname(new URL(fileUrl).pathname) || '.jpg';
    const fileName = `issue_${att.issue_id}_${att.id}_${crypto.randomBytes(4).toString('hex')}${ext}`;
    const fullPath = path.join(config.paths.screenshots, fileName);
    fs.writeFileSync(fullPath, buffer);
    const mimeType = ext === '.png' ? 'image/png' : 'image/jpeg';

    const remotePath = await uploadFileToStorage(`screenshots/${fileName}`, buffer, mimeType).catch((err) => {
      console.warn('[TelegramApi] Supabase screenshot upload skipped/failed:', err.message);
      return null;
    });

    await db.run(
      `UPDATE issue_attachments
       SET file_name = ?,
           file_path = ?,
           file_size = ?,
           mime_type = ?,
           download_status = 'downloaded',
           error_message = NULL,
           updated_at = datetime('now')
       WHERE id = ?`,
      fileName,
      remotePath || fullPath,
      buffer.length,
      mimeType,
      attachmentId
    );

    emitDashboardEvent('attachment_updated', { issueId: att.issue_id, attachmentId });
  } catch (err) {
    await db.run(
      `UPDATE issue_attachments
       SET download_status = 'failed',
           retry_count = retry_count + 1,
           error_message = ?,
           updated_at = datetime('now')
       WHERE id = ?`,
      err.message,
      attachmentId
    );
  }

  return db.get('SELECT * FROM issue_attachments WHERE id = ?', attachmentId);
}

/**
 * React with ❤️ on the original Telegram messages for exported issues so the team sees they were collected.
 */
async function reactHeartToIssues(issueIds = []) {
  const reactMode = await getSetting('react_on_collect', 'on_approve');
  if (reactMode === 'disabled' || reactMode === 'false' || !getActiveBotToken() || !Array.isArray(issueIds) || issueIds.length === 0) {
    return;
  }
  const db = getDb();
  const placeholders = issueIds.map(() => '?').join(',');
  const msgs = await db.all(
    `SELECT DISTINCT chat_id, message_id FROM telegram_messages
     WHERE issue_id IN (${placeholders}) AND message_role = 'issue'`,
    ...issueIds
  );

  for (const m of msgs) {
    try {
      await callTelegramApiIPv4('setMessageReaction', {
        json: {
          chat_id: String(m.chat_id),
          message_id: Number(m.message_id),
          reaction: [{ type: 'emoji', emoji: '❤️' }],
        },
      });
    } catch {
      // Ignore if group disables reactions or message is too old
    }
  }
}

async function sendToTelegramGroup(chatId, text, localImagePath = null) {
  if (!getActiveBotToken()) {
    throw new Error('Telegram bot token is not configured');
  }
  const resolvedImagePath = localImagePath
    ? await ensureLocalAttachmentFile({ file_path: localImagePath, file_name: path.basename(localImagePath) })
    : null;
  if (resolvedImagePath && fs.existsSync(resolvedImagePath)) {
    const fileBuffer = fs.readFileSync(resolvedImagePath);
    const caption = (text || '').slice(0, 1024);
    const ext = path.extname(resolvedImagePath).toLowerCase();
    const contentType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    return callTelegramApiIPv4('sendPhoto', {
      fields: {
        chat_id: String(chatId),
        caption,
      },
      file: {
        fieldName: 'photo',
        filename: path.basename(resolvedImagePath),
        contentType,
        buffer: fileBuffer,
      },
    });
  }
  return callTelegramApiIPv4('sendMessage', {
    json: {
      chat_id: String(chatId),
      text: text || '(No text)',
    },
  });
}

async function sendDocumentToTelegramGroup(chatId, filePath, filename, caption = '') {
  if (!filePath) {
    throw new Error('Export file not found on disk');
  }
  const resolvedPath = await ensureLocalExportFile({ file_path: filePath, filename: filename || path.basename(filePath) });
  if (!resolvedPath || !fs.existsSync(resolvedPath)) {
    throw new Error('Export file not found on disk');
  }
  return callTelegramApiIPv4('sendDocument', {
    fields: {
      chat_id: String(chatId),
      caption,
    },
    file: {
      fieldName: 'document',
      filename,
      contentType: 'application/octet-stream',
      buffer: fs.readFileSync(resolvedPath),
    },
  });
}

/**
 * Recover any attachments left in pending/failed state (retry_count < 3) after a cold restart or timeout.
 */
async function retryPendingAttachments(limit = 10) {
  if (!getActiveBotToken()) return 0;
  const db = getDb();
  const rows = await db.all(
    `SELECT id FROM issue_attachments
     WHERE telegram_file_id IS NOT NULL
       AND download_status IN ('pending', 'failed')
       AND retry_count < 3
     ORDER BY id DESC LIMIT ?`,
    limit
  );

  let recovered = 0;
  for (const r of rows) {
    const updated = await downloadAttachment(r.id);
    if (updated?.download_status === 'downloaded') {
      recovered += 1;
    }
  }
  return recovered;
}

module.exports = {
  ipv4Agent,
  callTelegramApiIPv4,
  downloadUrlToBuffer,
  getTelegramFileUrlIPv4,
  downloadAttachment,
  retryPendingAttachments,
  reactHeartToIssues,
  sendToTelegramGroup,
  sendDocumentToTelegramGroup,
};
