const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const { config } = require('../config/env');
const { requireAuth } = require('../middleware/auth');
const { getDb } = require('../db/database');
const {
  getBotStatus,
  verifyWebhookSecret,
  handleTelegramWebhookUpdate,
  startTelegramBot,
  ingestTelegramMessage,
  sendToTelegramGroup,
} = require('../services/telegramBot');

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, config.paths.screenshots),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname || '.png').toLowerCase();
      cb(null, `manual_tg_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${ext}`);
    },
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype && file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Only image files are allowed'));
    }
  },
});

const router = express.Router();
let manualMessageSeq = 0;

function nextManualMessageId() {
  manualMessageSeq = (manualMessageSeq + 1) % 100;
  return Date.now() * 100 + manualMessageSeq;
}

// Public Telegram Webhook endpoint verified via X-Telegram-Bot-Api-Secret-Token
router.post('/webhook', async (req, res) => {
  const secretHeader = req.get('x-telegram-bot-api-secret-token') || '';
  if (!verifyWebhookSecret(secretHeader)) {
    return res.status(401).json({ error: 'Invalid webhook secret token' });
  }
  try {
    await handleTelegramWebhookUpdate(req.body);
    return res.json({ ok: true });
  } catch (err) {
    console.error('[TelegramWebhook] Error handling update:', err.message);
    return res.status(200).json({ ok: false, error: err.message });
  }
});

router.use(requireAuth);

router.get('/status', (req, res) => {
  res.json({ bot: getBotStatus() });
});

router.post('/reconnect', async (req, res) => {
  const status = await startTelegramBot();
  res.json({ bot: status });
});

router.get('/avatar', (req, res) => {
  const status = getBotStatus();
  if (!status.hasAvatar || !status.avatarPath || !fs.existsSync(status.avatarPath)) {
    return res.status(404).json({ error: 'Bot avatar not available' });
  }
  res.sendFile(status.avatarPath);
});

router.post('/token', async (req, res) => {
  const { token } = req.body || {};
  const status = await startTelegramBot(typeof token === 'string' ? token : '');
  res.json({ bot: status });
});

router.get('/groups', (req, res) => {
  const db = getDb();
  const groups = db.prepare('SELECT * FROM telegram_groups ORDER BY id DESC').all();
  res.json({
    groups: groups.map((g) => ({
      ...g,
      is_enabled: Boolean(g.is_enabled),
    })),
  });
});

router.post('/groups', (req, res) => {
  const { chatId, title, groupType = 'supergroup' } = req.body || {};
  if (!chatId || !title) {
    return res.status(400).json({ error: 'chatId and title are required' });
  }

  const db = getDb();
  const existing = db.prepare('SELECT id FROM telegram_groups WHERE chat_id = ?').get(String(chatId).trim());
  if (existing) {
    return res.status(409).json({ error: 'Group with this Chat ID already exists' });
  }

  const resInsert = db
    .prepare(
      `INSERT INTO telegram_groups (chat_id, title, group_type, is_enabled, connection_status)
       VALUES (?, ?, ?, 1, 'authorized')`
    )
    .run(String(chatId).trim(), String(title).trim(), groupType);

  const created = db
    .prepare('SELECT * FROM telegram_groups WHERE id = ?')
    .get(Number(resInsert.lastInsertRowid));
  res.status(201).json({ group: { ...created, is_enabled: Boolean(created.is_enabled) } });
});

router.patch('/groups/:id', (req, res) => {
  const id = Number(req.params.id);
  const { isEnabled, title } = req.body || {};
  const db = getDb();
  const existing = db.prepare('SELECT * FROM telegram_groups WHERE id = ?').get(id);
  if (!existing) {
    return res.status(404).json({ error: 'Group not found' });
  }

  if (typeof isEnabled === 'boolean') {
    db.prepare(`UPDATE telegram_groups SET is_enabled = ?, updated_at = datetime('now') WHERE id = ?`).run(
      isEnabled ? 1 : 0,
      id
    );
  }
  if (title) {
    db.prepare(`UPDATE telegram_groups SET title = ?, updated_at = datetime('now') WHERE id = ?`).run(
      String(title).trim(),
      id
    );
  }

  const updated = db.prepare('SELECT * FROM telegram_groups WHERE id = ?').get(id);
  res.json({ group: { ...updated, is_enabled: Boolean(updated.is_enabled) } });
});

router.delete('/groups/:id', (req, res) => {
  const id = Number(req.params.id);
  const db = getDb();
  const existing = db.prepare('SELECT * FROM telegram_groups WHERE id = ?').get(id);
  if (!existing) {
    return res.status(404).json({ error: 'Group not found' });
  }
  db.prepare('DELETE FROM telegram_groups WHERE id = ?').run(id);
  res.json({ deleted: true });
});

/**
 * Manual / forwarded Telegram message ingestion endpoint (supports image upload + optional send to Telegram group).
 */
const manualUpload = upload.fields([
  { name: 'image', maxCount: 10 },
  { name: 'images', maxCount: 10 },
]);

router.post('/ingest-manual', manualUpload, async (req, res) => {
  try {
    const payload = req.body || {};
    if (!payload.chatId) {
      return res.status(400).json({ error: 'chatId is required' });
    }

    const files = [
      ...(Array.isArray(req.files?.images) ? req.files.images : []),
      ...(Array.isArray(req.files?.image) ? req.files.image : []),
      ...(req.file ? [req.file] : []),
    ];

    const sendToGroup = payload.sendToTelegram === true || payload.sendToTelegram === 'true';
    let messageId = payload.messageId ? Number(payload.messageId) : nextManualMessageId();
    let sentToTelegram = false;

    if (sendToGroup) {
      if (files.length > 0) {
        for (let idx = 0; idx < files.length; idx += 1) {
          const sent = await sendToTelegramGroup(payload.chatId, idx === 0 ? payload.text || '' : '', files[idx].path);
          if (idx === 0 && sent && sent.message_id) {
            messageId = sent.message_id;
            sentToTelegram = true;
          }
        }
      } else {
        const sent = await sendToTelegramGroup(payload.chatId, payload.text || '', null);
        if (sent && sent.message_id) {
          messageId = sent.message_id;
          sentToTelegram = true;
        }
      }
    }

    const photos = files.length > 0
      ? files.map((f) => ({
          localPath: f.path,
          fileName: f.filename,
          mimeType: f.mimetype,
          fileSize: f.size,
        }))
      : payload.photos || [];

    const result = await ingestTelegramMessage(
      {
        ...payload,
        isForwarded: payload.isForwarded === true || payload.isForwarded === 'true',
        messageId,
        photos,
      },
      {
        skipAuthGroupCheck: true,
        skipDownload: true,
      }
    );
    res.status(201).json({ result, sentToTelegram });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
