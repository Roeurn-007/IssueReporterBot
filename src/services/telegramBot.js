const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { Telegraf } = require('telegraf');
const { config } = require('../config/env');
const { getDb, withTransaction } = require('../db/database');
const { toZonedParts } = require('../utils/timezone');
const {
  getTimezone,
  getSetting,
  setSetting,
  ensureDailyReport,
  markReportUpdated,
} = require('./dailyReportService');
const { extractIssueFields, resolveRequestDateAndTime } = require('./issueExtractor');
const { emitDashboardEvent } = require('./eventBus');

const ipv4Agent = new https.Agent({ family: 4, keepAlive: true });

let botInstance = null;
let botInitPromise = null;
let pollingRetryTimer = null;
let pollingRetryCount = 0;
let manualStopRequested = false;
const recentBotEvents = [];

let botState = {
  status: 'standby', // 'standby' | 'running' | 'error'
  mode: null, // 'webhook' | 'polling' | null
  webhookUrl: null,
  displayName: null,
  username: null,
  hasAvatar: false,
  avatarPath: null,
  lastError: null,
  startedAt: null,
};

function getActiveBotToken() {
  const dbToken = getSetting('telegram_bot_token', '');
  return (dbToken || config.telegramBotToken || '').trim();
}

function getWebhookBaseUrl() {
  if (process.env.TELEGRAM_USE_POLLING === 'true' || config.telegramUsePolling) {
    return '';
  }
  const explicit = (process.env.TELEGRAM_WEBHOOK_URL || config.telegramWebhookUrl || '').trim().replace(/\/+$/, '');
  if (/^https:\/\//i.test(explicit)) {
    return explicit;
  }
  const isProd = (process.env.NODE_ENV || config.nodeEnv) === 'production';
  const renderUrl = (process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
  if (isProd && /^https:\/\//i.test(renderUrl)) {
    return renderUrl;
  }
  return '';
}

function getWebhookSecret(token = getActiveBotToken()) {
  if (!token) return '';
  return crypto
    .createHmac('sha256', config.appSecret || 'telegram-webhook-secret')
    .update(String(token))
    .digest('base64url')
    .slice(0, 48);
}

function verifyWebhookSecret(providedSecret) {
  const expected = getWebhookSecret();
  if (!expected || typeof providedSecret !== 'string' || !providedSecret) {
    return false;
  }
  const a = Buffer.from(providedSecret, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function recordBotEvent(entry) {
  const item = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: new Date().toISOString(),
    ...entry,
  };
  recentBotEvents.unshift(item);
  if (recentBotEvents.length > 25) {
    recentBotEvents.length = 25;
  }
  emitDashboardEvent('bot_activity', item);
  return item;
}

function getBotStatus() {
  return {
    ...botState,
    tokenConfigured: Boolean(getActiveBotToken()),
    recentEvents: recentBotEvents.slice(0, 15),
  };
}

function generateIssueCode(db, reportingDate) {
  const compactDate = reportingDate.replace(/-/g, '');
  const prefix = `ISS-${compactDate}-`;
  const row = db
    .prepare(`SELECT issue_code FROM issues WHERE issue_code LIKE ? ORDER BY id DESC LIMIT 1`)
    .get(`${prefix}%`);
  let nextNum = 1;
  if (row && row.issue_code) {
    const lastPart = Number(row.issue_code.replace(prefix, ''));
    if (!Number.isNaN(lastPart)) nextNum = lastPart + 1;
  }
  return `${prefix}${String(nextNum).padStart(3, '0')}`;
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
  const att = db.prepare('SELECT * FROM issue_attachments WHERE id = ?').get(attachmentId);
  if (!att) throw new Error('Attachment not found');

  if (!att.telegram_file_id) {
    return att;
  }

  if (!getActiveBotToken()) {
    db.prepare(
      `UPDATE issue_attachments
       SET download_status = 'failed',
           retry_count = retry_count + 1,
           error_message = 'Telegram bot is in standby mode (no token configured)',
           updated_at = datetime('now')
       WHERE id = ?`
    ).run(attachmentId);
    return db.prepare('SELECT * FROM issue_attachments WHERE id = ?').get(attachmentId);
  }

  try {
    const fileUrl = await getTelegramFileUrlIPv4(att.telegram_file_id);
    const buffer = await downloadUrlToBuffer(fileUrl);

    // Basic image signature validation
    if (buffer.length < 16) {
      throw new Error('Downloaded file is empty or too small');
    }

    const ext = path.extname(new URL(fileUrl).pathname) || '.jpg';
    const fileName = `issue_${att.issue_id}_${att.id}_${crypto.randomBytes(4).toString('hex')}${ext}`;
    const fullPath = path.join(config.paths.screenshots, fileName);
    fs.writeFileSync(fullPath, buffer);

    db.prepare(
      `UPDATE issue_attachments
       SET file_name = ?,
           file_path = ?,
           file_size = ?,
           mime_type = ?,
           download_status = 'downloaded',
           error_message = NULL,
           updated_at = datetime('now')
       WHERE id = ?`
    ).run(fileName, fullPath, buffer.length, ext === '.png' ? 'image/png' : 'image/jpeg', attachmentId);

    emitDashboardEvent('attachment_updated', { issueId: att.issue_id, attachmentId });
  } catch (err) {
    db.prepare(
      `UPDATE issue_attachments
       SET download_status = 'failed',
           retry_count = retry_count + 1,
           error_message = ?,
           updated_at = datetime('now')
       WHERE id = ?`
    ).run(err.message, attachmentId);
  }

  return db.prepare('SELECT * FROM issue_attachments WHERE id = ?').get(attachmentId);
}

/**
 * Core ingestion pipeline for any normalized Telegram message (live, forwarded, or simulated in tests).
 */
async function ingestTelegramMessage(msg, options = {}) {
  const { skipAuthGroupCheck = false, skipDownload = false } = options;
  const db = getDb();
  const tz = getTimezone();

  const collectionEnabled = getSetting('collection_enabled', 'true') === 'true';
  if (!collectionEnabled && !skipAuthGroupCheck) {
    recordBotEvent({
      chatId: String(msg.chatId),
      groupTitle: msg.groupTitle || String(msg.chatId),
      senderName: msg.senderName || msg.senderUsername || 'Unknown',
      hasPhoto: Array.isArray(msg.photos) && msg.photos.length > 0,
      textPreview: (msg.text || msg.caption || '').slice(0, 80),
      outcome: 'ignored',
      reason: 'collection_disabled',
    });
    return { ignored: true, reason: 'collection_disabled' };
  }

  const chatId = String(msg.chatId);
  const messageId = Number(msg.messageId);
  const textRaw = (msg.text || msg.caption || '').trim();
  const hasPhotosFlag = Array.isArray(msg.photos) && msg.photos.length > 0;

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
  let groupRow = db.prepare('SELECT * FROM telegram_groups WHERE chat_id = ?').get(chatId);
  if (!skipAuthGroupCheck) {
    if (!groupRow || !groupRow.is_enabled) {
      recordBotEvent({
        chatId,
        groupTitle: msg.groupTitle || groupRow?.title || `Chat ${chatId}`,
        senderName: msg.senderName || msg.senderUsername || 'Unknown',
        hasPhoto: hasPhotosFlag,
        textPreview: textRaw.slice(0, 80),
        outcome: 'ignored',
        reason: 'unauthorized_or_disabled_group',
      });
      return { ignored: true, reason: 'unauthorized_or_disabled_group' };
    }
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
    const dayOfWeek = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun, 6=Sat
    const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
    if (collectionDays === 'mon_fri' && isWeekend) {
      recordBotEvent({
        chatId,
        groupTitle: msg.groupTitle || groupRow?.title || `Chat ${chatId}`,
        senderName: msg.senderName || msg.senderUsername || 'Unknown',
        hasPhoto: hasPhotosFlag,
        textPreview: textRaw.slice(0, 80),
        outcome: 'ignored',
        reason: 'outside_working_days',
      });
      return { ignored: true, reason: 'outside_working_days', collectionDays };
    }
    if (collectionDays === 'sat_sun' && !isWeekend) {
      recordBotEvent({
        chatId,
        groupTitle: msg.groupTitle || groupRow?.title || `Chat ${chatId}`,
        senderName: msg.senderName || msg.senderUsername || 'Unknown',
        hasPhoto: hasPhotosFlag,
        textPreview: textRaw.slice(0, 80),
        outcome: 'ignored',
        reason: 'outside_working_days',
      });
      return { ignored: true, reason: 'outside_working_days', collectionDays };
    }
  }

  // Enforce customizable collection end time (e.g. 14:40 or 23:59 for whole day)
  const collectionEndTime = (getSetting('collection_end_time', '23:59') || '23:59').trim();
  if (!skipAuthGroupCheck && collectionEndTime && collectionEndTime !== '23:59' && collectionEndTime !== '24:00') {
    const msgHHMM = zoned.time24.slice(0, 5);
    if (msgHHMM > collectionEndTime) {
      recordBotEvent({
        chatId,
        groupTitle: msg.groupTitle || groupRow?.title || `Chat ${chatId}`,
        senderName: msg.senderName || msg.senderUsername || 'Unknown',
        hasPhoto: hasPhotosFlag,
        textPreview: textRaw.slice(0, 80),
        outcome: 'ignored',
        reason: 'after_collection_end_time',
      });
      return { ignored: true, reason: 'after_collection_end_time', collectionEndTime };
    }
  }

  // If require_image_for_issue is enabled, ignore standalone text-only chat messages (allow replies to existing issues)
  const requireImage = getSetting('require_image_for_issue', 'true') === 'true';
  const hasPhotos = hasPhotosFlag;
  if (!skipAuthGroupCheck && requireImage && !hasPhotos) {
    let isReplyToExistingIssue = false;
    if (msg.replyToMessageId) {
      const parentMsg = db
        .prepare('SELECT issue_id FROM telegram_messages WHERE chat_id = ? AND message_id = ? AND issue_id IS NOT NULL')
        .get(chatId, Number(msg.replyToMessageId));
      isReplyToExistingIssue = Boolean(parentMsg);
    }
    if (!isReplyToExistingIssue) {
      recordBotEvent({
        chatId,
        groupTitle: msg.groupTitle || groupRow?.title || `Chat ${chatId}`,
        senderName: msg.senderName || msg.senderUsername || 'Unknown',
        hasPhoto: false,
        textPreview: textRaw.slice(0, 80),
        outcome: 'ignored',
        reason: 'image_required',
      });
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

    // Update group status & last_message_at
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

    // 1. Check media_group_id (album grouping)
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

    // 2. Check reply_to_message_id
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

    // 3. Check SO reference match on same date/group for resolution or follow-up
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

    // 4. If it's a standalone resolution message without reply/SO, check open issues in same group & date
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
        // Uncertain relationship: create record flagged for manual review rather than blindly merging
        needsLinkReview = 1;
      }
    }

    let action = 'created';

    if (targetIssueId) {
      action = messageRole === 'media' ? 'attached_media' : 'updated';

      if (messageRole === 'media' && text) {
        // Album follow-up photo carrying the caption text when photo #1 had none
        const parentIssue = tx.prepare('SELECT * FROM issues WHERE id = ?').get(targetIssueId);
        if (parentIssue && (!parentIssue.reason || parentIssue.title === 'Screenshot Issue Report')) {
          const st = extracted.structured;
          const finalGroupName = st ? st.groupName : (isForwarded && msg.forwardedFromChat ? msg.forwardedFromChat : groupName);
          const finalReporter = st ? st.reportedBy : (isForwarded && msg.forwardedFromName ? msg.forwardedFromName : senderName);
          const resolvedReq = st && st.requestTime ? resolveRequestDateAndTime(st.requestTime, zoned.date) : { requestDate: zoned.date, requestTime: zoned.time12 };
          const finalStatus = st ? st.status : (extracted.isResolution ? 'Fixed' : parentIssue.status);
          const finalFixDesc = st ? st.fixDescription : parentIssue.fix_description;
          const finalFixedTime = st ? st.fixedTime : (finalStatus === 'Fixed' ? (extracted.extractedFixTime || zoned.time12) : parentIssue.fixed_time);
          const finalFixedDate = finalStatus === 'Fixed' || finalFixedTime ? (parentIssue.fixed_date || zoned.date) : null;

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
            finalGroupName,
            finalReporter,
            extracted.reason,
            resolvedReq.requestDate || zoned.date,
            resolvedReq.requestTime || zoned.time12,
            extracted.soReference,
            finalStatus,
            finalFixDesc,
            finalFixedDate,
            finalFixedTime,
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
      // Create a new issue
      const issueCode = generateIssueCode(tx, reportingDate);
      const tgLink = buildTelegramLink(chatId, messageId, msg.groupUsername);
      const st = extracted.structured;
      const finalGroupName = st ? st.groupName : (isForwarded && msg.forwardedFromChat ? msg.forwardedFromChat : groupName);
      const finalReporter = st ? st.reportedBy : (isForwarded && msg.forwardedFromName ? msg.forwardedFromName : senderName);
      const resolvedReq = st && st.requestTime ? resolveRequestDateAndTime(st.requestTime, zoned.date) : { requestDate: zoned.date, requestTime: zoned.time12 };
      const finalRequestDate = resolvedReq.requestDate || zoned.date;
      const finalRequestTime = resolvedReq.requestTime || zoned.time12;
      const finalStatus = st ? st.status : (extracted.isResolution ? 'Fixed' : 'New');
      const finalFixDesc = st ? st.fixDescription : null;
      const finalFixedTime = st ? st.fixedTime : (finalStatus === 'Fixed' ? (extracted.extractedFixTime || zoned.time12) : null);
      const finalFixedDate = finalStatus === 'Fixed' || finalFixedTime ? zoned.date : null;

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
          finalGroupName,
          finalReporter,
          msg.senderUsername || null,
          msg.senderId ? String(msg.senderId) : null,
          extracted.reason,
          finalRequestDate,
          finalRequestTime,
          extracted.soReference,
          finalStatus,
          finalFixDesc,
          finalFixedDate,
          finalFixedTime,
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

    // Insert telegram_messages row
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

    // Handle photo / image attachments
    const photos = Array.isArray(msg.photos) ? msg.photos : [];
    for (const photo of photos) {
      if (photo.localPath) {
        // Direct local file (e.g. test or manual upload)
        const attRes = tx
          .prepare(
            `INSERT INTO issue_attachments (
              issue_id, telegram_message_id, telegram_file_id, telegram_file_unique_id,
              file_name, file_path, mime_type, file_size, download_status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'downloaded')`
          )
          .run(
            targetIssueId,
            telegramMsgDbId,
            photo.fileId || null,
            photo.fileUniqueId || null,
            photo.fileName || path.basename(photo.localPath),
            photo.localPath,
            photo.mimeType || 'image/jpeg',
            photo.fileSize || null
          );
        void attRes;
      } else if (photo.fileId) {
        const attRes = tx
          .prepare(
            `INSERT INTO issue_attachments (
              issue_id, telegram_message_id, telegram_file_id, telegram_file_unique_id, download_status
            ) VALUES (?, ?, ?, ?, 'pending')`
          )
          .run(targetIssueId, telegramMsgDbId, photo.fileId, photo.fileUniqueId || null);
        attachmentIdsToDownload.push(Number(attRes.lastInsertRowid));
      }
    }

    markReportUpdated(reportingDate, zoned.isoUtc);

    return {
      action,
      issueId: targetIssueId,
      reportingDate,
      telegramMsgDbId,
      needsLinkReview: Boolean(needsLinkReview),
    };
  });

  if (!skipDownload && attachmentIdsToDownload.length > 0) {
    for (const attId of attachmentIdsToDownload) {
      await downloadAttachment(attId);
    }
  }

  // React immediately on collection if mode is 'on_collect'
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

/**
 * Handle edited Telegram messages/captions so edits like "Not yet fix" -> "Fixed 2:10 PM"
 * or edited replies update the existing issue in the database and dashboard.
 */
async function handleEditedTelegramMessage(msg, options = {}) {
  const { skipDownload = false } = options;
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
  const baseDate = issueRow?.request_date || toZonedParts(msg.date || Math.floor(Date.now() / 1000), getTimezone()).date;

  const text = (msg.text || '').trim();
  const extracted = extractIssueFields(text);
  const st = extracted.structured;
  const tz = getTimezone();
  const zoned = toZonedParts(msg.date || Math.floor(Date.now() / 1000), tz);

  const attachmentIdsToDownload = [];
  const oldFilesToCleanup = [];

  withTransaction((tx) => {
    tx.prepare(`UPDATE telegram_messages SET message_text = ? WHERE id = ?`).run(text, existing.id);

    if (existing.message_role === 'update') {
      // An edited reply message: update resolution/follow-up without overwriting the parent issue's title/reason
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

    // Handle replaced/updated photo on edited message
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
        for (const photo of photos) {
          if (photo.localPath) {
            tx.prepare(
              `INSERT INTO issue_attachments (
                issue_id, telegram_message_id, telegram_file_id, telegram_file_unique_id,
                file_name, file_path, mime_type, file_size, download_status
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'downloaded')`
            ).run(
              existing.issue_id,
              existing.id,
              photo.fileId || null,
              photo.fileUniqueId || null,
              photo.fileName || path.basename(photo.localPath),
              photo.localPath,
              photo.mimeType || 'image/jpeg',
              photo.fileSize || null
            );
          } else if (photo.fileId) {
            const attRes = tx
              .prepare(
                `INSERT INTO issue_attachments (
                  issue_id, telegram_message_id, telegram_file_id, telegram_file_unique_id, download_status
                ) VALUES (?, ?, ?, ?, 'pending')`
              )
              .run(existing.issue_id, existing.id, photo.fileId, photo.fileUniqueId || null);
            attachmentIdsToDownload.push(Number(attRes.lastInsertRowid));
          }
        }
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
    for (const attId of attachmentIdsToDownload) {
      await downloadAttachment(attId);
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

function isRecoverablePollingError(errMessage = '') {
  return /\b409\b|Conflict|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|socket hang up|FetchError|network/i.test(
    String(errMessage)
  );
}

function schedulePollingRetry() {
  if (manualStopRequested || pollingRetryTimer || !getActiveBotToken()) {
    return;
  }
  const delays = [6000, 12000, 20000, 30000];
  const delayMs = delays[Math.min(pollingRetryCount, delays.length - 1)];
  pollingRetryCount += 1;

  console.warn(`[TelegramBot] Scheduling polling reconnect in ${Math.round(delayMs / 1000)}s (attempt #${pollingRetryCount})`);
  pollingRetryTimer = setTimeout(() => {
    pollingRetryTimer = null;
    if (!manualStopRequested && getActiveBotToken()) {
      startTelegramBot().catch((err) => {
        console.error('[TelegramBot] Scheduled reconnect failed:', err.message);
      });
    }
  }, delayMs);
  pollingRetryTimer.unref?.();
}

function createTelegrafBot(token) {
  const bot = new Telegraf(token, {
    telegram: { agent: ipv4Agent },
  });

  bot.catch((err) => {
    console.error('[TelegramBot] Unhandled middleware error:', err.message);
    recordBotEvent({
      chatId: '-',
      groupTitle: 'Telegram Bot',
      senderName: 'System',
      hasPhoto: false,
      textPreview: err.message.slice(0, 80),
      outcome: 'error',
      reason: err.message,
    });
  });

  bot.on(['text', 'photo', 'document'], async (ctx) => {
    try {
      pollingRetryCount = 0;
      const chatType = ctx.chat?.type;
      const normalized = normalizeTelegrafMessage(ctx);
      if (!normalized) return;

      // Allow private chats only for forwarded messages; groups must be authorized
      const isPrivateForward = chatType === 'private' && normalized.isForwarded;
      if (chatType === 'private' && !normalized.isForwarded) {
        await ctx.reply(
          'Forward an older issue message here to add it to the Daily Issue Report, or add me to an authorized support group.'
        );
        return;
      }

      const res = await ingestTelegramMessage(normalized, {
        skipAuthGroupCheck: isPrivateForward,
      });

      if (isPrivateForward && !res.ignored && !res.duplicate) {
        await ctx.reply(
          `Saved forwarded issue #${res.issueId} to reporting date ${res.reportingDate}.`
        );
      }
    } catch (err) {
      console.error('[TelegramBot] Error handling message:', err.message);
    }
  });

  bot.on('channel_post', async (ctx) => {
    try {
      pollingRetryCount = 0;
      const normalized = normalizeTelegrafMessage(ctx, ctx.channelPost);
      if (!normalized) return;
      await ingestTelegramMessage(normalized);
    } catch (err) {
      console.error('[TelegramBot] Error handling channel_post:', err.message);
    }
  });

  bot.on('migrate_to_chat_id', (ctx) => {
    try {
      const oldId = String(ctx.chat?.id || '');
      const newId = ctx.message?.migrate_to_chat_id ? String(ctx.message.migrate_to_chat_id) : '';
      if (oldId && newId) {
        const db = getDb();
        const existingOld = db.prepare('SELECT id FROM telegram_groups WHERE chat_id = ?').get(oldId);
        const existingNew = db.prepare('SELECT id FROM telegram_groups WHERE chat_id = ?').get(newId);
        if (existingOld && !existingNew) {
          db.prepare(
            `UPDATE telegram_groups SET chat_id = ?, group_type = 'supergroup', updated_at = datetime('now') WHERE id = ?`
          ).run(newId, existingOld.id);
        }
      }
    } catch (err) {
      console.error('[TelegramBot] Error handling group migration:', err.message);
    }
  });

  bot.on('edited_message', async (ctx) => {
    try {
      if (ctx.chat?.type === 'private') return;
      const normalized = normalizeTelegrafMessage(ctx, ctx.editedMessage);
      if (!normalized) return;
      await handleEditedTelegramMessage(normalized);
    } catch (err) {
      console.error('[TelegramBot] Error handling edited_message:', err.message);
    }
  });

  bot.on('edited_channel_post', async (ctx) => {
    try {
      const normalized = normalizeTelegrafMessage(ctx, ctx.editedChannelPost);
      if (!normalized) return;
      await handleEditedTelegramMessage(normalized);
    } catch (err) {
      console.error('[TelegramBot] Error handling edited_channel_post:', err.message);
    }
  });

  return bot;
}

/**
 * Start or reload the Telegraf bot. Uses Webhook mode on Render/HTTPS or Polling with 409/network auto-retry.
 */
async function startTelegramBot(overrideToken = null) {
  const work = (async () => {
    manualStopRequested = false;
    if (pollingRetryTimer) {
      clearTimeout(pollingRetryTimer);
      pollingRetryTimer = null;
    }

    if (overrideToken !== null) {
      setSetting('telegram_bot_token', overrideToken.trim());
    }

    if (botInstance) {
      const prevBot = botInstance;
      botInstance = null;
      try {
        prevBot.stop('Reloading bot');
      } catch {
        // ignore stop errors when not polling
      }
    }

    const token = getActiveBotToken();
    if (!token) {
      botState = {
        status: 'standby',
        mode: null,
        webhookUrl: null,
        displayName: null,
        username: null,
        hasAvatar: false,
        avatarPath: null,
        lastError: null,
        startedAt: null,
      };
      emitDashboardEvent('bot_status', getBotStatus());
      return getBotStatus();
    }

    try {
      const bot = createTelegrafBot(token);
      const me = await bot.telegram.getMe();
      bot.botInfo = me;

      let hasAvatar = false;
      let avatarPath = null;
      try {
        const photos = await bot.telegram.getUserProfilePhotos(me.id, 0, 1);
        if (photos && photos.total_count > 0 && photos.photos[0] && photos.photos[0].length > 0) {
          const biggest = photos.photos[0][photos.photos[0].length - 1];
          const link = await getTelegramFileUrlIPv4(biggest.file_id);
          const buf = await downloadUrlToBuffer(link);
          if (buf && buf.length > 16) {
            avatarPath = path.join(config.paths.screenshots, 'bot_avatar.jpg');
            fs.writeFileSync(avatarPath, buf);
            hasAvatar = true;
          }
        }
      } catch {
        // ignore if bot has no profile photo or network issue
      }

      const webhookBase = getWebhookBaseUrl();
      if (webhookBase) {
        const webhookEndpoint = `${webhookBase}/api/telegram/webhook`;
        try {
          await callTelegramApiIPv4('setWebhook', {
            json: {
              url: webhookEndpoint,
              secret_token: getWebhookSecret(token),
              allowed_updates: ['message', 'edited_message', 'channel_post', 'edited_channel_post'],
              drop_pending_updates: false,
            },
          });

          botInstance = bot;
          pollingRetryCount = 0;
          botState = {
            status: 'running',
            mode: 'webhook',
            webhookUrl: webhookEndpoint,
            displayName: me.first_name || me.username,
            username: me.username,
            hasAvatar,
            avatarPath,
            lastError: null,
            startedAt: new Date().toISOString(),
          };
          console.log(`[TelegramBot] Webhook active at ${webhookEndpoint} (@${me.username})`);
          emitDashboardEvent('bot_status', getBotStatus());
          return getBotStatus();
        } catch (whErr) {
          console.warn(`[TelegramBot] setWebhook failed (${whErr.message}), falling back to polling`);
        }
      }

      await callTelegramApiIPv4('deleteWebhook', { json: { drop_pending_updates: false } }).catch(() => {});

      botInstance = bot;
      botState = {
        status: 'running',
        mode: 'polling',
        webhookUrl: null,
        displayName: me.first_name || me.username,
        username: me.username,
        hasAvatar,
        avatarPath,
        lastError: null,
        startedAt: new Date().toISOString(),
      };

      bot.launch({ dropPendingUpdates: false }).catch((err) => {
        if (manualStopRequested || botInstance !== bot) return;
        botState.status = 'error';
        botState.lastError = err.message;
        emitDashboardEvent('bot_status', getBotStatus());
        recordBotEvent({
          chatId: '-',
          groupTitle: 'Telegram Polling',
          senderName: 'System',
          hasPhoto: false,
          textPreview: err.message.slice(0, 80),
          outcome: 'error',
          reason: err.message,
        });
        if (isRecoverablePollingError(err.message)) {
          schedulePollingRetry();
        }
      });
    } catch (err) {
      botState = {
        status: 'error',
        mode: null,
        webhookUrl: null,
        displayName: null,
        username: null,
        hasAvatar: false,
        avatarPath: null,
        lastError: err.message,
        startedAt: null,
      };
      if (isRecoverablePollingError(err.message)) {
        schedulePollingRetry();
      }
    }

    emitDashboardEvent('bot_status', getBotStatus());
    return getBotStatus();
  })();

  botInitPromise = work;
  try {
    return await work;
  } finally {
    if (botInitPromise === work) {
      botInitPromise = null;
    }
  }
}

async function handleTelegramWebhookUpdate(update) {
  if (!update || typeof update !== 'object') {
    throw new Error('Invalid Telegram update payload');
  }
  if (!botInstance && botInitPromise) {
    await botInitPromise;
  }
  if (!botInstance) {
    const token = getActiveBotToken();
    if (!token) {
      throw new Error('Telegram bot token is not configured');
    }
    const bot = createTelegrafBot(token);
    try {
      bot.botInfo = await bot.telegram.getMe();
    } catch {
      const botId = Number(token.split(':')[0]) || 0;
      bot.botInfo = {
        id: botId,
        is_bot: true,
        first_name: botState.displayName || 'Bot',
        username: botState.username || 'bot',
      };
    }
    botInstance = bot;
    botState = {
      ...botState,
      status: 'running',
      mode: 'webhook',
      displayName: bot.botInfo?.first_name || bot.botInfo?.username || botState.displayName,
      username: bot.botInfo?.username || botState.username,
      lastError: null,
      startedAt: botState.startedAt || new Date().toISOString(),
    };
  }
  await botInstance.handleUpdate(update);
}

function stopTelegramBot() {
  manualStopRequested = true;
  if (pollingRetryTimer) {
    clearTimeout(pollingRetryTimer);
    pollingRetryTimer = null;
  }
  pollingRetryCount = 0;
  if (botInstance) {
    const prev = botInstance;
    botInstance = null;
    try {
      prev.stop('Server shutdown');
    } catch {
      // ignore
    }
  }
  botState.status = 'standby';
}

/**
 * React with ❤️ on the original Telegram messages for exported issues so the team sees they were collected.
 */
async function reactHeartToIssues(issueIds = []) {
  const reactMode = getSetting('react_on_collect', 'on_approve');
  if (reactMode === 'disabled' || reactMode === 'false' || !getActiveBotToken() || !Array.isArray(issueIds) || issueIds.length === 0) {
    return;
  }
  const db = getDb();
  const placeholders = issueIds.map(() => '?').join(',');
  const msgs = db
    .prepare(
      `SELECT DISTINCT chat_id, message_id FROM telegram_messages
       WHERE issue_id IN (${placeholders}) AND message_role = 'issue'`
    )
    .all(...issueIds);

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
  if (localImagePath && fs.existsSync(localImagePath)) {
    const fileBuffer = fs.readFileSync(localImagePath);
    const caption = (text || '').slice(0, 1024);
    const ext = path.extname(localImagePath).toLowerCase();
    const contentType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    return callTelegramApiIPv4('sendPhoto', {
      fields: {
        chat_id: String(chatId),
        caption,
      },
      file: {
        fieldName: 'photo',
        filename: path.basename(localImagePath),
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
  if (!filePath || !fs.existsSync(filePath)) {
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
      buffer: fs.readFileSync(filePath),
    },
  });
}

module.exports = {
  getBotStatus,
  getWebhookSecret,
  verifyWebhookSecret,
  handleTelegramWebhookUpdate,
  normalizeTelegrafMessage,
  startTelegramBot,
  stopTelegramBot,
  ingestTelegramMessage,
  handleEditedTelegramMessage,
  downloadAttachment,
  reactHeartToIssues,
  sendToTelegramGroup,
  sendDocumentToTelegramGroup,
};
