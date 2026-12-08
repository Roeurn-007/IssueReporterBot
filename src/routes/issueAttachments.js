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
const {
  uploadFileToStorage,
  deleteFileFromStorage,
  extractStorageKey,
  ensureLocalAttachmentFile,
} = require('../services/storageService');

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

router.get('/attachments/:attachmentId/file', async (req, res, next) => {
  try {
    const db = getDb();
    const att = await db.get('SELECT * FROM issue_attachments WHERE id = ?', Number(req.params.attachmentId));
    if (!att || (!att.file_path && !att.file_name)) {
      return res.status(404).json({ error: 'Attachment file not found' });
    }
    const localPath = await ensureLocalAttachmentFile(att);
    if (!localPath || !fs.existsSync(localPath)) {
      return res.status(404).json({ error: 'File missing on disk' });
    }
    const resolved = safeResolveWithin(config.paths.screenshots, path.basename(localPath));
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

const attachmentUpload = upload.fields([
  { name: 'image', maxCount: 10 },
  { name: 'images', maxCount: 10 },
]);

router.post('/:id/attachments', attachmentUpload, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const db = getDb();
    const existing = await db.get('SELECT * FROM issues WHERE id = ?', id);
    if (!existing) {
      return res.status(404).json({ error: 'Issue not found' });
    }
    const files = [
      ...(Array.isArray(req.files?.images) ? req.files.images : []),
      ...(Array.isArray(req.files?.image) ? req.files.image : []),
      ...(req.file ? [req.file] : []),
    ];
    if (files.length === 0) {
      return res.status(400).json({ error: 'At least one image file is required' });
    }

    const remotePaths = new Map();
    for (const f of files) {
      const remote = await uploadFileToStorage(`screenshots/${f.filename}`, fs.readFileSync(f.path), f.mimetype).catch(
        () => null
      );
      if (remote) remotePaths.set(f.filename, remote);
    }

    const replaceAttachmentId = req.body?.replaceAttachmentId ? Number(req.body.replaceAttachmentId) : null;
    let oldAttToCleanup = null;
    const adminName = req.admin.display_name || req.admin.username;

    const attachments = await withTransaction(async (tx) => {
      const saved = [];
      let startIndex = 0;

      if (replaceAttachmentId) {
        const oldAtt = await tx.get('SELECT * FROM issue_attachments WHERE id = ? AND issue_id = ?', replaceAttachmentId, id);
        if (oldAtt) {
          const replacement = files[0];
          oldAttToCleanup = oldAtt;
          const storedPath = remotePaths.get(replacement.filename) || replacement.path;
          await tx.run(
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
             WHERE id = ?`,
            replacement.filename,
            storedPath,
            replacement.mimetype,
            replacement.size,
            replaceAttachmentId
          );

          await tx.run(
            `INSERT INTO issue_updates (issue_id, update_type, summary, updated_by)
             VALUES (?, 'attachment', 'Replaced screenshot image from web', ?)`,
            id,
            adminName
          );

          saved.push(await tx.get('SELECT * FROM issue_attachments WHERE id = ?', replaceAttachmentId));
          startIndex = 1;
        }
      }

      const extraFiles = files.slice(startIndex);
      for (const file of extraFiles) {
        const storedPath = remotePaths.get(file.filename) || file.path;
        const ins = await tx.run(
          `INSERT INTO issue_attachments (
            issue_id, file_name, file_path, mime_type, file_size, download_status
          ) VALUES (?, ?, ?, ?, ?, 'downloaded')`,
          id,
          file.filename,
          storedPath,
          file.mimetype,
          file.size
        );
        saved.push(await tx.get('SELECT * FROM issue_attachments WHERE id = ?', Number(ins.lastInsertRowid)));
      }

      if (extraFiles.length > 0) {
        await tx.run(
          `INSERT INTO issue_updates (issue_id, update_type, summary, updated_by)
           VALUES (?, 'attachment', ?, ?)`,
          id,
          `Uploaded ${extraFiles.length} screenshot image(s) from web`,
          adminName
        );
      }

      return saved;
    });

    if (oldAttToCleanup) {
      if (
        oldAttToCleanup.file_path &&
        !oldAttToCleanup.file_path.startsWith('supabase://') &&
        files[0] &&
        oldAttToCleanup.file_path !== files[0].path &&
        fs.existsSync(oldAttToCleanup.file_path)
      ) {
        try {
          fs.unlinkSync(oldAttToCleanup.file_path);
        } catch {
          // ignore cleanup error
        }
      }
      const oldKey = extractStorageKey(oldAttToCleanup.file_path, 'screenshots', oldAttToCleanup.file_name);
      if (oldKey && files[0] && oldAttToCleanup.file_name !== files[0].filename) {
        await deleteFileFromStorage(oldKey).catch(() => {});
      }
    }

    emitDashboardEvent('issue_updated', { issueId: id, reportingDate: existing.reporting_date });
    res.status(201).json({ attachment: attachments[0], attachments });
  } catch (err) {
    next(err);
  }
});

router.delete('/:id/attachments/:attachmentId', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const attId = Number(req.params.attachmentId);
    const db = getDb();
    const att = await db.get('SELECT * FROM issue_attachments WHERE id = ? AND issue_id = ?', attId, id);
    if (!att) {
      return res.status(404).json({ error: 'Attachment not found' });
    }

    await withTransaction(async (tx) => {
      await tx.run('DELETE FROM issue_attachments WHERE id = ?', attId);
      await tx.run(
        `INSERT INTO issue_updates (issue_id, update_type, summary, updated_by)
         VALUES (?, 'attachment', 'Deleted screenshot image from web', ?)`,
        id,
        req.admin.display_name || req.admin.username
      );
    });

    if (att.file_path && !att.file_path.startsWith('supabase://') && fs.existsSync(att.file_path)) {
      try {
        fs.unlinkSync(att.file_path);
      } catch {
        // ignore cleanup error
      }
    }
    const key = extractStorageKey(att.file_path, 'screenshots', att.file_name);
    if (key) {
      await deleteFileFromStorage(key).catch(() => {});
    }

    emitDashboardEvent('issue_updated', { issueId: id });
    res.json({ deleted: true });
  } catch (err) {
    next(err);
  }
});

module.exports = {
  upload,
  issueAttachmentsRoutes: router,
};
