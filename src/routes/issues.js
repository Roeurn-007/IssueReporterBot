const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const { config } = require('../config/env');
const { getDb, withTransaction } = require('../db/database');
const { requireAuth } = require('../middleware/auth');
const { getTodayReportingDate, toZonedParts } = require('../utils/timezone');
const { safeResolveWithin } = require('../utils/security');
const {
  getTimezone,
  getSetting,
  ensureDailyReport,
  markExportsOutdated,
} = require('../services/dailyReportService');
const { downloadAttachment, reactHeartToIssues } = require('../services/telegramBot');
const { emitDashboardEvent } = require('../services/eventBus');

const router = express.Router();
router.use(requireAuth);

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

const ALLOWED_STATUSES = ['New', 'Pending', 'In Progress', 'Fixed', 'Closed'];
const ALLOWED_REVIEW_STATUSES = ['Pending Review', 'Approved', 'Rejected', 'Duplicate'];

router.get('/', (req, res) => {
  const db = getDb();
  const { reportingDate, status, reviewStatus, group, reporter, search } = req.query;

  const clauses = [];
  const params = [];

  if (reportingDate) {
    clauses.push('reporting_date = ?');
    params.push(reportingDate);
  }
  if (status) {
    clauses.push('status = ?');
    params.push(status);
  }
  if (reviewStatus) {
    clauses.push('review_status = ?');
    params.push(reviewStatus);
  }
  if (group) {
    clauses.push('group_name = ?');
    params.push(group);
  }
  if (reporter) {
    clauses.push('reported_by = ?');
    params.push(reporter);
  }
  if (search) {
    clauses.push('(title LIKE ? OR reason LIKE ? OR issue_code LIKE ? OR so_reference LIKE ? OR reported_by LIKE ?)');
    const like = `%${search}%`;
    params.push(like, like, like, like, like);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db.prepare(`SELECT * FROM issues ${where} ORDER BY id DESC`).all(...params);

  const enriched = rows.map((issue) => ({
    ...issue,
    is_forwarded: Boolean(issue.is_forwarded),
    needs_link_review: Boolean(issue.needs_link_review),
    unverified_fields: issue.unverified_fields ? JSON.parse(issue.unverified_fields) : [],
    attachments: db.prepare('SELECT * FROM issue_attachments WHERE issue_id = ? ORDER BY id ASC').all(issue.id),
  }));

  res.json({ issues: enriched });
});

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

router.get('/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const issue = db.prepare('SELECT * FROM issues WHERE id = ?').get(id);
  if (!issue) {
    return res.status(404).json({ error: 'Issue not found' });
  }

  const attachments = db.prepare('SELECT * FROM issue_attachments WHERE issue_id = ? ORDER BY id ASC').all(id);
  const updates = db.prepare('SELECT * FROM issue_updates WHERE issue_id = ? ORDER BY id ASC').all(id);
  const messages = db.prepare('SELECT * FROM telegram_messages WHERE issue_id = ? ORDER BY id ASC').all(id);

  res.json({
    issue: {
      ...issue,
      is_forwarded: Boolean(issue.is_forwarded),
      needs_link_review: Boolean(issue.needs_link_review),
      unverified_fields: issue.unverified_fields ? JSON.parse(issue.unverified_fields) : [],
      attachments,
      updates,
      messages,
    },
  });
});

router.post('/', upload.array('screenshots', 10), (req, res) => {
  try {
    const tz = getTimezone();
    const zonedNow = toZonedParts(new Date(), tz);
    const body = req.body || {};
    const reportingDate = body.reporting_date || getTodayReportingDate(tz);
    const title = (body.title || '').trim();
    if (!title) {
      return res.status(400).json({ error: 'Issue title is required' });
    }

    const created = withTransaction((tx) => {
      ensureDailyReport(reportingDate);
      const compactDate = reportingDate.replace(/-/g, '');
      const prefix = `ISS-${compactDate}-`;
      const last = tx.prepare(`SELECT issue_code FROM issues WHERE issue_code LIKE ? ORDER BY id DESC LIMIT 1`).get(`${prefix}%`);
      const nextNum = last ? Number(last.issue_code.replace(prefix, '')) + 1 : 1;
      const issueCode = `${prefix}${String(nextNum).padStart(3, '0')}`;

      const ins = tx
        .prepare(
          `INSERT INTO issues (
            issue_code, reporting_date, title, group_name, reported_by, affected_user,
            reason, request_date, request_time, so_reference, assigned_person,
            status, fix_description, fixed_date, fixed_time, original_message, review_status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          issueCode,
          reportingDate,
          title,
          body.group_name || 'Manual Entry',
          body.reported_by || req.admin.display_name || req.admin.username,
          body.affected_user || null,
          body.reason || title,
          body.request_date || reportingDate,
          body.request_time || zonedNow.time12,
          body.so_reference || null,
          body.assigned_person || null,
          ALLOWED_STATUSES.includes(body.status) ? body.status : 'New',
          body.fix_description || null,
          body.fixed_date || null,
          body.fixed_time || null,
          body.original_message || body.reason || title,
          ALLOWED_REVIEW_STATUSES.includes(body.review_status) ? body.review_status : 'Pending Review'
        );

      const issueId = Number(ins.lastInsertRowid);

      if (Array.isArray(req.files)) {
        for (const f of req.files) {
          tx.prepare(
            `INSERT INTO issue_attachments (
              issue_id, file_name, file_path, mime_type, file_size, download_status
            ) VALUES (?, ?, ?, ?, ?, 'downloaded')`
          ).run(issueId, f.filename, f.path, f.mimetype, f.size);
        }
      }

      tx.prepare(
        `INSERT INTO issue_updates (issue_id, update_type, summary, updated_by)
         VALUES (?, 'created', 'Created manually from dashboard', ?)`
      ).run(issueId, req.admin.display_name || req.admin.username);

      return tx.prepare('SELECT * FROM issues WHERE id = ?').get(issueId);
    });

    emitDashboardEvent('issue_created', { issueId: created.id, reportingDate });
    res.status(201).json({ issue: created });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.patch('/:id', (req, res) => {
  const id = Number(req.params.id);
  const db = getDb();
  const existing = db.prepare('SELECT * FROM issues WHERE id = ?').get(id);
  if (!existing) {
    return res.status(404).json({ error: 'Issue not found' });
  }

  const editableFields = [
    'title',
    'group_name',
    'reported_by',
    'affected_user',
    'reason',
    'request_date',
    'request_time',
    'so_reference',
    'assigned_person',
    'status',
    'fix_description',
    'fixed_date',
    'fixed_time',
    'review_status',
    'needs_link_review',
  ];

  const body = req.body || {};
  if (body.status && !ALLOWED_STATUSES.includes(body.status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }
  if (body.review_status && !ALLOWED_REVIEW_STATUSES.includes(body.review_status)) {
    return res.status(400).json({ error: 'Invalid review_status' });
  }

  const tz = getTimezone();
  const zonedNow = toZonedParts(new Date(), tz);
  if (body.status === 'Fixed' && !body.fixed_date && !existing.fixed_date) {
    body.fixed_date = zonedNow.date;
    body.fixed_time = zonedNow.time12;
  }

  const updated = withTransaction((tx) => {
    const sets = [];
    const params = [];
    const changes = [];

    for (const field of editableFields) {
      if (Object.prototype.hasOwnProperty.call(body, field)) {
        const nextVal = body[field] === '' ? null : body[field];
        if (String(nextVal ?? '') !== String(existing[field] ?? '')) {
          sets.push(`${field} = ?`);
          params.push(field === 'needs_link_review' ? (nextVal ? 1 : 0) : nextVal);
          changes.push({ field, prev: existing[field], next: nextVal });
        }
      }
    }

    if (sets.length > 0) {
      sets.push(`updated_at = datetime('now')`);
      params.push(id);
      tx.prepare(`UPDATE issues SET ${sets.join(', ')} WHERE id = ?`).run(...params);

      for (const ch of changes) {
        tx.prepare(
          `INSERT INTO issue_updates (issue_id, update_type, summary, previous_value, new_value, updated_by)
           VALUES (?, 'edit', ?, ?, ?, ?)`
        ).run(
          id,
          `Updated ${ch.field}`,
          ch.prev != null ? String(ch.prev) : null,
          ch.next != null ? String(ch.next) : null,
          req.admin.display_name || req.admin.username
        );
      }

      // If this reporting date already had exports, mark them outdated
      const report = tx.prepare('SELECT last_exported_at FROM daily_reports WHERE reporting_date = ?').get(existing.reporting_date);
      if (report && report.last_exported_at) {
        markExportsOutdated(existing.reporting_date);
      }
    }

    return tx.prepare('SELECT * FROM issues WHERE id = ?').get(id);
  });

  emitDashboardEvent('issue_updated', { issueId: id, reportingDate: existing.reporting_date });
  res.json({ issue: updated });
});

router.post('/:id/review', async (req, res) => {
  const id = Number(req.params.id);
  const { reviewStatus, duplicateOfIssueId = null } = req.body || {};
  if (!ALLOWED_REVIEW_STATUSES.includes(reviewStatus)) {
    return res.status(400).json({ error: 'Invalid reviewStatus' });
  }

  const db = getDb();
  const existing = db.prepare('SELECT * FROM issues WHERE id = ?').get(id);
  if (!existing) {
    return res.status(404).json({ error: 'Issue not found' });
  }

  withTransaction((tx) => {
    tx.prepare(
      `UPDATE issues
       SET review_status = ?,
           duplicate_of_issue_id = ?,
           needs_link_review = 0,
           updated_at = datetime('now')
       WHERE id = ?`
    ).run(reviewStatus, duplicateOfIssueId, id);

    tx.prepare(
      `INSERT INTO issue_updates (issue_id, update_type, summary, previous_value, new_value, updated_by)
       VALUES (?, 'review', ?, ?, ?, ?)`
    ).run(
      id,
      `Review status set to ${reviewStatus}`,
      existing.review_status,
      reviewStatus,
      req.admin.display_name || req.admin.username
    );
  });

  if (reviewStatus === 'Approved') {
    const reactMode = getSetting('react_on_collect', 'on_approve');
    if (reactMode === 'on_approve' || reactMode === 'true') {
      await reactHeartToIssues([id]);
    }
  }

  emitDashboardEvent('issue_reviewed', { issueId: id, reportingDate: existing.reporting_date, reviewStatus });
  const updated = db.prepare('SELECT * FROM issues WHERE id = ?').get(id);
  res.json({ issue: updated });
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

router.delete('/:id', (req, res) => {
  const id = Number(req.params.id);
  const db = getDb();
  const existing = db.prepare('SELECT * FROM issues WHERE id = ?').get(id);
  if (!existing) {
    return res.status(404).json({ error: 'Issue not found' });
  }

  const attachments = db.prepare('SELECT file_path FROM issue_attachments WHERE issue_id = ?').all(id);
  withTransaction((tx) => {
    tx.prepare('DELETE FROM telegram_messages WHERE issue_id = ?').run(id);
    tx.prepare('DELETE FROM issues WHERE id = ?').run(id);
  });

  for (const att of attachments) {
    if (att.file_path && fs.existsSync(att.file_path)) {
      try {
        fs.unlinkSync(att.file_path);
      } catch {
        // ignore file cleanup error
      }
    }
  }

  emitDashboardEvent('issue_deleted', { issueId: id, reportingDate: existing.reporting_date });
  res.json({ deleted: true });
});

module.exports = router;
