const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const { config } = require('../config/env');
const { getDb, withTransaction } = require('../db/database');
const { safeResolveWithin } = require('../utils/security');
const { downloadAttachment } = require('../services/telegramBot');
const { emitDashboardEvent } = require('../services/eventBus');

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, config.paths.screenshots),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname || '.png').toLowerCase();
      cb(null, `manual_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${ext}`);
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

router.get('/attachments/:attachmentId/file', (req, res) => {
  const db = getDb();
  const att = db.prepare('SELECT * FROM issue_attachments WHERE id = ?').get(Number(req.params.attachmentId));
  if (!att || !att.file_path) {
    return res.status(404).json({ error: 'Attachment file not found' });
  }
  try {
    const resolved = safeResolveWithin(config.paths.screenshots, path.basename(att.file_path));
    if (!fs.existsSync(resolved)) {
      return res.status(404).json({ error: 'File missing on disk' });
    }
    res.sendFile(resolved);
  } catch {
    res.status(403).json({ error: 'Access denied' });
  }
});

router.post('/attachments/:attachmentId/retry', async (req, res) => {
  try {
    const updated = await downloadAttachment(Number(req.params.attachmentId));
    res.json({ attachment: updated });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/:id/attachments', upload.single('image'), (req, res) => {
  const id = Number(req.params.id);
  const db = getDb();
  const existing = db.prepare('SELECT * FROM issues WHERE id = ?').get(id);
  if (!existing) {
    return res.status(404).json({ error: 'Issue not found' });
  }
  if (!req.file) {
    return res.status(400).json({ error: 'Image file is required' });
  }

  const replaceAttachmentId = req.body?.replaceAttachmentId ? Number(req.body.replaceAttachmentId) : null;
  let oldFilePath = null;

  const att = withTransaction((tx) => {
    if (replaceAttachmentId) {
      const oldAtt = tx
        .prepare('SELECT * FROM issue_attachments WHERE id = ? AND issue_id = ?')
        .get(replaceAttachmentId, id);
      if (oldAtt) {
        oldFilePath = oldAtt.file_path;
        tx.prepare(
          `UPDATE issue_attachments
           SET file_name = ?,
               file_path = ?,
               mime_type = ?,
               file_size = ?,
               telegram_file_id = NULL,
               telegram_file_unique_id = NULL,
               download_status = 'downloaded',
               error_message = NULL,
               updated_at = datetime('now')
           WHERE id = ?`
        ).run(req.file.filename, req.file.path, req.file.mimetype, req.file.size, replaceAttachmentId);

        tx.prepare(
          `INSERT INTO issue_updates (issue_id, update_type, summary, updated_by)
           VALUES (?, 'attachment', 'Replaced screenshot image from web', ?)`
        ).run(id, req.admin.display_name || req.admin.username);

        return tx.prepare('SELECT * FROM issue_attachments WHERE id = ?').get(replaceAttachmentId);
      }
    }

    const ins = tx
      .prepare(
        `INSERT INTO issue_attachments (
          issue_id, file_name, file_path, mime_type, file_size, download_status
        ) VALUES (?, ?, ?, ?, ?, 'downloaded')`
      )
      .run(id, req.file.filename, req.file.path, req.file.mimetype, req.file.size);

    tx.prepare(
      `INSERT INTO issue_updates (issue_id, update_type, summary, updated_by)
       VALUES (?, 'attachment', 'Uploaded new screenshot image from web', ?)`
    ).run(id, req.admin.display_name || req.admin.username);

    return tx.prepare('SELECT * FROM issue_attachments WHERE id = ?').get(Number(ins.lastInsertRowid));
  });

  if (oldFilePath && oldFilePath !== req.file.path && fs.existsSync(oldFilePath)) {
    try {
      fs.unlinkSync(oldFilePath);
    } catch {
      // ignore cleanup error
    }
  }

  emitDashboardEvent('issue_updated', { issueId: id, reportingDate: existing.reporting_date });
  res.status(201).json({ attachment: att });
});

router.delete('/:id/attachments/:attachmentId', (req, res) => {
  const id = Number(req.params.id);
  const attId = Number(req.params.attachmentId);
  const db = getDb();
  const att = db
    .prepare('SELECT * FROM issue_attachments WHERE id = ? AND issue_id = ?')
    .get(attId, id);
  if (!att) {
    return res.status(404).json({ error: 'Attachment not found' });
  }

  withTransaction((tx) => {
    tx.prepare('DELETE FROM issue_attachments WHERE id = ?').run(attId);
    tx.prepare(
      `INSERT INTO issue_updates (issue_id, update_type, summary, updated_by)
       VALUES (?, 'attachment', 'Deleted screenshot image from web', ?)`
    ).run(id, req.admin.display_name || req.admin.username);
  });

  if (att.file_path && fs.existsSync(att.file_path)) {
    try {
      fs.unlinkSync(att.file_path);
    } catch {
      // ignore cleanup error
    }
  }

  emitDashboardEvent('issue_updated', { issueId: id });
  res.json({ deleted: true });
});

module.exports = {
  upload,
  issueAttachmentsRoutes: router,
};
