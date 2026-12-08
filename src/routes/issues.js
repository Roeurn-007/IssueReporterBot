const express = require('express');
const fs = require('fs');
const { getDb, withTransaction } = require('../db/database');
const { requireAuth } = require('../middleware/auth');
const { getTodayReportingDate, toZonedParts, getNextReportingDate } = require('../utils/timezone');
const {
  getTimezone,
  getSetting,
  ensureDailyReport,
  markExportsOutdated,
} = require('../services/dailyReportService');
const { reactHeartToIssues } = require('../services/telegramBot');
const { emitDashboardEvent } = require('../services/eventBus');
const { upload, issueAttachmentsRoutes } = require('./issueAttachments');
const { uploadFileToStorage, deleteFileFromStorage, extractStorageKey } = require('../services/storageService');
const { generateIssueCode } = require('../services/telegramNormalizer');

const router = express.Router();
router.use(requireAuth);

const ALLOWED_STATUSES = ['New', 'Pending', 'In Progress', 'Fixed', 'Closed'];
const ALLOWED_REVIEW_STATUSES = ['Pending Review', 'Approved', 'Rejected', 'Duplicate'];

router.use('/', issueAttachmentsRoutes);

router.get('/', async (req, res, next) => {
  try {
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
      clauses.push(
        '(LOWER(title) LIKE LOWER(?) OR LOWER(reason) LIKE LOWER(?) OR LOWER(issue_code) LIKE LOWER(?) OR LOWER(COALESCE(so_reference, \'\')) LIKE LOWER(?) OR LOWER(reported_by) LIKE LOWER(?))'
      );
      const like = `%${search}%`;
      params.push(like, like, like, like, like);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = await db.all(`SELECT * FROM issues ${where} ORDER BY id DESC`, ...params);

    const attByIssue = new Map();
    if (rows.length > 0) {
      const ids = rows.map((r) => r.id);
      const placeholders = ids.map(() => '?').join(',');
      const allAtts = await db.all(
        `SELECT * FROM issue_attachments WHERE issue_id IN (${placeholders}) ORDER BY id ASC`,
        ...ids
      );
      for (const a of allAtts) {
        if (!attByIssue.has(a.issue_id)) attByIssue.set(a.issue_id, []);
        attByIssue.get(a.issue_id).push(a);
      }
    }

    const enriched = rows.map((issue) => ({
      ...issue,
      is_forwarded: Boolean(issue.is_forwarded),
      needs_link_review: Boolean(issue.needs_link_review),
      unverified_fields: issue.unverified_fields ? JSON.parse(issue.unverified_fields) : [],
      attachments: attByIssue.get(issue.id) || [],
    }));

    res.json({ issues: enriched });
  } catch (err) {
    next(err);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const db = getDb();
    const id = Number(req.params.id);
    const issue = await db.get('SELECT * FROM issues WHERE id = ?', id);
    if (!issue) {
      return res.status(404).json({ error: 'Issue not found' });
    }

    const attachments = await db.all('SELECT * FROM issue_attachments WHERE issue_id = ? ORDER BY id ASC', id);
    const updates = await db.all('SELECT * FROM issue_updates WHERE issue_id = ? ORDER BY id ASC', id);
    const messages = await db.all('SELECT * FROM telegram_messages WHERE issue_id = ? ORDER BY id ASC', id);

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
  } catch (err) {
    next(err);
  }
});

router.post('/', upload.array('screenshots', 10), async (req, res) => {
  try {
    const tz = await getTimezone();
    const zonedNow = toZonedParts(new Date(), tz);
    const body = req.body || {};
    const reportingDate = body.reporting_date || getTodayReportingDate(tz);
    const title = (body.title || '').trim();
    if (!title) {
      return res.status(400).json({ error: 'Issue title is required' });
    }

    const uploadedRemotePaths = new Map();
    if (Array.isArray(req.files)) {
      for (const f of req.files) {
        const remote = await uploadFileToStorage(`screenshots/${f.filename}`, fs.readFileSync(f.path), f.mimetype).catch(
          () => null
        );
        if (remote) uploadedRemotePaths.set(f.filename, remote);
      }
    }

    const autoApproveDefault = (await getSetting('auto_approve_collected', 'false')) === 'true';

    const created = await withTransaction(async (tx) => {
      await ensureDailyReport(reportingDate, tx);
      const issueCode = await generateIssueCode(tx, reportingDate);

      const ins = await tx.run(
        `INSERT INTO issues (
          issue_code, reporting_date, title, group_name, reported_by, affected_user,
          reason, request_date, request_time, so_reference, assigned_person,
          status, fix_description, fixed_date, fixed_time, original_message, review_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        ALLOWED_REVIEW_STATUSES.includes(body.review_status)
          ? body.review_status
          : (autoApproveDefault ? 'Approved' : 'Pending Review')
      );

      const issueId = Number(ins.lastInsertRowid);

      if (Array.isArray(req.files)) {
        for (const f of req.files) {
          const storedPath = uploadedRemotePaths.get(f.filename) || f.path;
          await tx.run(
            `INSERT INTO issue_attachments (
              issue_id, file_name, file_path, mime_type, file_size, download_status
            ) VALUES (?, ?, ?, ?, ?, 'downloaded')`,
            issueId,
            f.filename,
            storedPath,
            f.mimetype,
            f.size
          );
        }
      }

      await tx.run(
        `INSERT INTO issue_updates (issue_id, update_type, summary, updated_by)
         VALUES (?, 'created', 'Created manually from dashboard', ?)`,
        issueId,
        req.admin.display_name || req.admin.username
      );

      return tx.get('SELECT * FROM issues WHERE id = ?', issueId);
    });

    emitDashboardEvent('issue_created', { issueId: created.id, reportingDate });
    res.status(201).json({ issue: created });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.patch('/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const db = getDb();
    const existing = await db.get('SELECT * FROM issues WHERE id = ?', id);
    if (!existing) {
      return res.status(404).json({ error: 'Issue not found' });
    }

    const editableFields = [
      'title', 'group_name', 'reported_by', 'affected_user', 'reason',
      'request_date', 'request_time', 'so_reference', 'assigned_person',
      'status', 'fix_description', 'fixed_date', 'fixed_time',
      'review_status', 'needs_link_review',
    ];

    const body = req.body || {};
    if (body.status && !ALLOWED_STATUSES.includes(body.status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }
    if (body.review_status && !ALLOWED_REVIEW_STATUSES.includes(body.review_status)) {
      return res.status(400).json({ error: 'Invalid review_status' });
    }

    const tz = await getTimezone();
    const zonedNow = toZonedParts(new Date(), tz);
    if (body.status === 'Fixed' && !body.fixed_date && !existing.fixed_date) {
      body.fixed_date = zonedNow.date;
      body.fixed_time = zonedNow.time12;
    }

    const updated = await withTransaction(async (tx) => {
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
        await tx.run(`UPDATE issues SET ${sets.join(', ')} WHERE id = ?`, ...params);

        for (const ch of changes) {
          await tx.run(
            `INSERT INTO issue_updates (issue_id, update_type, summary, previous_value, new_value, updated_by)
             VALUES (?, 'edit', ?, ?, ?, ?)`,
            id,
            `Updated ${ch.field}`,
            ch.prev != null ? String(ch.prev) : null,
            ch.next != null ? String(ch.next) : null,
            req.admin.display_name || req.admin.username
          );
        }

        const report = await tx.get(
          'SELECT last_exported_at FROM daily_reports WHERE reporting_date = ?',
          existing.reporting_date
        );
        if (report && report.last_exported_at) {
          await markExportsOutdated(existing.reporting_date, tx);
        }
      }

      return tx.get('SELECT * FROM issues WHERE id = ?', id);
    });

    emitDashboardEvent('issue_updated', { issueId: id, reportingDate: existing.reporting_date });
    res.json({ issue: updated });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/move-date', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const db = getDb();
    const existing = await db.get('SELECT * FROM issues WHERE id = ?', id);
    if (!existing) {
      return res.status(404).json({ error: 'Issue not found' });
    }

    const tz = await getTimezone();
    const collectionDays = await getSetting('collection_days', 'everyday');
    const { targetDate: rawTargetDate, target } = req.body || {};

    let targetDate = rawTargetDate ? String(rawTargetDate).trim() : '';
    if (!targetDate && target === 'tomorrow') {
      targetDate = getNextReportingDate(existing.reporting_date, collectionDays);
    } else if (!targetDate && target === 'today') {
      targetDate = getTodayReportingDate(tz);
    }

    if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) {
      return res.status(400).json({ error: 'Valid targetDate (YYYY-MM-DD) or target (today|tomorrow) is required' });
    }
    if (targetDate === existing.reporting_date) {
      return res.json({ issue: existing, moved: false });
    }

    const adminName = req.admin.display_name || req.admin.username;
    const updated = await withTransaction(async (tx) => {
      await ensureDailyReport(targetDate, tx);
      await tx.run(
        `UPDATE issues SET reporting_date = ?, updated_at = datetime('now') WHERE id = ?`,
        targetDate,
        id
      );
      await tx.run(`UPDATE telegram_messages SET reporting_date = ? WHERE issue_id = ?`, targetDate, id);

      await tx.run(
        `INSERT INTO issue_updates (issue_id, update_type, summary, previous_value, new_value, updated_by)
         VALUES (?, 'edit', ?, ?, ?, ?)`,
        id,
        `Moved reporting date from ${existing.reporting_date} to ${targetDate}`,
        existing.reporting_date,
        targetDate,
        adminName
      );

      const oldReport = await tx.get(
        'SELECT last_exported_at FROM daily_reports WHERE reporting_date = ?',
        existing.reporting_date
      );
      if (oldReport && oldReport.last_exported_at) {
        await markExportsOutdated(existing.reporting_date, tx);
      }
      const newReport = await tx.get(
        'SELECT last_exported_at FROM daily_reports WHERE reporting_date = ?',
        targetDate
      );
      if (newReport && newReport.last_exported_at) {
        await markExportsOutdated(targetDate, tx);
      }

      return tx.get('SELECT * FROM issues WHERE id = ?', id);
    });

    emitDashboardEvent('issue_updated', {
      issueId: id,
      reportingDate: targetDate,
      previousReportingDate: existing.reporting_date,
    });
    res.json({ issue: updated, moved: true, previousReportingDate: existing.reporting_date });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/review', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const { reviewStatus, duplicateOfIssueId = null } = req.body || {};
    if (!ALLOWED_REVIEW_STATUSES.includes(reviewStatus)) {
      return res.status(400).json({ error: 'Invalid reviewStatus' });
    }

    const db = getDb();
    const existing = await db.get('SELECT * FROM issues WHERE id = ?', id);
    if (!existing) {
      return res.status(404).json({ error: 'Issue not found' });
    }

    await withTransaction(async (tx) => {
      await tx.run(
        `UPDATE issues
         SET review_status = ?,
             duplicate_of_issue_id = ?,
             needs_link_review = 0,
             updated_at = datetime('now')
         WHERE id = ?`,
        reviewStatus,
        duplicateOfIssueId,
        id
      );

      await tx.run(
        `INSERT INTO issue_updates (issue_id, update_type, summary, previous_value, new_value, updated_by)
         VALUES (?, 'review', ?, ?, ?, ?)`,
        id,
        `Review status set to ${reviewStatus}`,
        existing.review_status,
        reviewStatus,
        req.admin.display_name || req.admin.username
      );
    });

    if (reviewStatus === 'Approved') {
      const reactMode = await getSetting('react_on_collect', 'on_approve');
      if (reactMode === 'on_approve' || reactMode === 'true') {
        await reactHeartToIssues([id]);
      }
    }

    emitDashboardEvent('issue_reviewed', { issueId: id, reportingDate: existing.reporting_date, reviewStatus });
    const updated = await db.get('SELECT * FROM issues WHERE id = ?', id);
    res.json({ issue: updated });
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const db = getDb();
    const existing = await db.get('SELECT * FROM issues WHERE id = ?', id);
    if (!existing) {
      return res.status(404).json({ error: 'Issue not found' });
    }

    const attachments = await db.all('SELECT file_path, file_name FROM issue_attachments WHERE issue_id = ?', id);
    await withTransaction(async (tx) => {
      await tx.run('DELETE FROM telegram_messages WHERE issue_id = ?', id);
      await tx.run('DELETE FROM issues WHERE id = ?', id);
    });

    for (const att of attachments) {
      if (att.file_path && !att.file_path.startsWith('supabase://') && fs.existsSync(att.file_path)) {
        try {
          fs.unlinkSync(att.file_path);
        } catch {
          // ignore file cleanup error
        }
      }
      const key = extractStorageKey(att.file_path, 'screenshots', att.file_name);
      if (key) {
        await deleteFileFromStorage(key).catch(() => {});
      }
    }

    emitDashboardEvent('issue_deleted', { issueId: id, reportingDate: existing.reporting_date });
    res.json({ deleted: true });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
