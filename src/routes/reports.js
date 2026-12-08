const express = require('express');
const fs = require('fs');
const { requireAuth } = require('../middleware/auth');
const { getDb, withTransaction } = require('../db/database');
const { getTodayReportingDate, formatReportingDate } = require('../utils/timezone');
const {
  getTimezone,
  getSetting,
  getPreferredExportTime,
  listDailyReports,
  getDailySummary,
} = require('../services/dailyReportService');
const { getIssuesForExport, generateWordReport } = require('../services/docxExporter');
const { generateExcelReport } = require('../services/excelExporter');
const { generatePdfReport } = require('../services/pdfExporter');
const { sendDocumentToTelegramGroup, reactHeartToIssues } = require('../services/telegramBot');
const { emitDashboardEvent } = require('../services/eventBus');
const {
  ensureLocalExportFile,
  deleteFileFromStorage,
  extractStorageKey,
} = require('../services/storageService');

const router = express.Router();
router.use(requireAuth);

router.get('/', async (req, res, next) => {
  try {
    const reports = await listDailyReports();
    res.json({ reports, timezone: await getTimezone() });
  } catch (err) {
    next(err);
  }
});

router.get('/today', async (req, res, next) => {
  try {
    const tz = await getTimezone();
    const today = getTodayReportingDate(tz);
    const summary = await getDailySummary(today);
    res.json({ summary, timezone: tz });
  } catch (err) {
    next(err);
  }
});

router.get('/exports/:exportId/download', async (req, res, next) => {
  try {
    const exportId = Number(req.params.exportId);
    const db = getDb();
    const record = await db.get('SELECT * FROM export_history WHERE id = ?', exportId);
    if (!record) {
      return res.status(404).json({ error: 'Export record not found' });
    }
    const localPath = await ensureLocalExportFile(record);
    if (!localPath || !fs.existsSync(localPath)) {
      return res.status(404).json({ error: 'Export file not found on disk' });
    }
    res.download(localPath, record.filename);
  } catch (err) {
    next(err);
  }
});

router.delete('/exports/:exportId', async (req, res, next) => {
  try {
    const exportId = Number(req.params.exportId);
    const db = getDb();
    const record = await db.get('SELECT * FROM export_history WHERE id = ?', exportId);
    if (!record) {
      return res.status(404).json({ error: 'Export record not found' });
    }
    if (record.file_path && !record.file_path.startsWith('supabase://') && fs.existsSync(record.file_path)) {
      try {
        fs.unlinkSync(record.file_path);
      } catch {
        // ignore
      }
    }
    const key = extractStorageKey(record.file_path, 'exports', record.filename);
    if (key) {
      await deleteFileFromStorage(key).catch(() => {});
    }
    await db.run('DELETE FROM export_history WHERE id = ?', exportId);
    res.json({ deleted: true });
  } catch (err) {
    next(err);
  }
});

router.post('/exports/:exportId/send-telegram', async (req, res) => {
  try {
    const exportId = Number(req.params.exportId);
    const db = getDb();
    const record = await db.get('SELECT * FROM export_history WHERE id = ?', exportId);
    if (!record) {
      return res.status(404).json({ error: 'Export record not found' });
    }
    const groups = await db.all('SELECT chat_id, title FROM telegram_groups WHERE is_enabled = 1');
    if (groups.length === 0) {
      return res.status(400).json({ error: 'No enabled Telegram groups found' });
    }
    const cleanFilename = `Daily_Issue_Report_${record.reporting_date}.${record.format || 'docx'}`;
    const caption = [
      'Dear Bong,',
      '',
      'I would like to submit the document that collects all reports from Microsoft Teams in this file.',
      '',
      'Thank you, Bongs.',
    ].join('\n');

    let sentCount = 0;
    const errors = [];
    for (const grp of groups) {
      try {
        await sendDocumentToTelegramGroup(grp.chat_id, record.file_path, cleanFilename, caption);
        sentCount += 1;
      } catch (err) {
        errors.push(`${grp.title}: ${err.message}`);
      }
    }

    if (sentCount === 0 && errors.length > 0) {
      return res.status(502).json({ error: errors.join('; ') });
    }
    res.json({ sentCount, errors });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/:date', async (req, res, next) => {
  try {
    const dateStr = req.params.date;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      return res.status(400).json({ error: 'Invalid date format (expected YYYY-MM-DD)' });
    }

    const tz = await getTimezone();
    const summary = await getDailySummary(dateStr);
    if (!summary) {
      return res.json({
        summary: {
          reportingDate: dateStr,
          formattedDate: formatReportingDate(dateStr, 'long'),
          shortDate: formatReportingDate(dateStr, 'short'),
          isToday: dateStr === getTodayReportingDate(tz),
          preferredExportTime: await getPreferredExportTime(),
          lastMessageAt: null,
          lastExportedAt: null,
          hasUpdatesAfterExport: false,
          collectionStatus: 'Collecting',
          stats: {
            total: 0,
            newCount: 0,
            pendingCount: 0,
            inProgressCount: 0,
            fixedCount: 0,
            closedCount: 0,
            pendingReview: 0,
            approved: 0,
            rejected: 0,
            duplicate: 0,
          },
          exports: [],
        },
        issues: [],
        timezone: tz,
      });
    }

    const db = getDb();
    const rawIssues = await db.all('SELECT * FROM issues WHERE reporting_date = ? ORDER BY id ASC', dateStr);
    const attByIssue = new Map();
    const updByIssue = new Map();

    if (rawIssues.length > 0) {
      const ids = rawIssues.map((i) => i.id);
      const placeholders = ids.map(() => '?').join(',');
      const [allAtts, allUpds] = await Promise.all([
        db.all(`SELECT * FROM issue_attachments WHERE issue_id IN (${placeholders}) ORDER BY id ASC`, ...ids),
        db.all(`SELECT * FROM issue_updates WHERE issue_id IN (${placeholders}) ORDER BY id ASC`, ...ids),
      ]);
      for (const a of allAtts) {
        if (!attByIssue.has(a.issue_id)) attByIssue.set(a.issue_id, []);
        attByIssue.get(a.issue_id).push(a);
      }
      for (const u of allUpds) {
        if (!updByIssue.has(u.issue_id)) updByIssue.set(u.issue_id, []);
        updByIssue.get(u.issue_id).push(u);
      }
    }

    const issues = rawIssues.map((issue) => ({
      ...issue,
      is_forwarded: Boolean(issue.is_forwarded),
      needs_link_review: Boolean(issue.needs_link_review),
      unverified_fields: issue.unverified_fields ? JSON.parse(issue.unverified_fields) : [],
      attachments: attByIssue.get(issue.id) || [],
      updates: updByIssue.get(issue.id) || [],
    }));

    res.json({ summary, issues, timezone: await getTimezone() });
  } catch (err) {
    next(err);
  }
});

router.get('/:date/export/preview', async (req, res, next) => {
  try {
    const dateStr = req.params.date;
    const includePending = req.query.includePending === 'true';
    const includeScreenshots = req.query.includeScreenshots === 'true';

    const tz = await getTimezone();
    const summary = await getDailySummary(dateStr);
    if (!summary) {
      return res.json({
        summary: {
          reportingDate: dateStr,
          formattedDate: formatReportingDate(dateStr, 'long'),
          shortDate: formatReportingDate(dateStr, 'short'),
          isToday: dateStr === getTodayReportingDate(tz),
          preferredExportTime: await getPreferredExportTime(),
          lastMessageAt: null,
          lastExportedAt: null,
          hasUpdatesAfterExport: false,
          collectionStatus: 'Collecting',
          stats: {
            total: 0,
            newCount: 0,
            pendingCount: 0,
            inProgressCount: 0,
            fixedCount: 0,
            closedCount: 0,
            pendingReview: 0,
            approved: 0,
            rejected: 0,
            duplicate: 0,
          },
          exports: [],
        },
        issues: [],
        timezone: tz,
      });
    }

    const selectedIssues = await getIssuesForExport(dateStr, { includePendingReview: includePending });
    const db = getDb();
    const maxVerRow = await db.get(
      `SELECT COALESCE(MAX(version), 0) AS max_ver FROM export_history WHERE reporting_date = ? AND format = 'docx'`,
      dateStr
    );
    const nextVersion = Number(maxVerRow?.max_ver || 0) + 1;

    res.json({
      reportingDate: dateStr,
      formattedDate: summary.formattedDate,
      totalCollected: summary.stats.total,
      approvedCount: summary.stats.approved,
      pendingReviewCount: summary.stats.pendingReview,
      selectedCount: selectedIssues.length,
      includeScreenshots,
      includePending,
      nextVersion,
      suggestedFilename: `Daily_Issue_Report_${dateStr}_v${nextVersion}.docx`,
      issues: selectedIssues,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/:date/export/word', async (req, res) => {
  try {
    const dateStr = req.params.date;
    const {
      includeScreenshots = false,
      includePendingReview = false,
      selectedIssueIds = null,
      exportType = null,
    } = req.body || {};

    const result = await generateWordReport(dateStr, {
      includeScreenshots: Boolean(includeScreenshots),
      includePendingReview: Boolean(includePendingReview),
      selectedIssueIds: Array.isArray(selectedIssueIds) && selectedIssueIds.length > 0 ? selectedIssueIds : null,
      exportType: exportType || (includeScreenshots ? 'with_screenshots' : 'table_only'),
      exportedBy: req.admin.display_name || req.admin.username,
    });

    emitDashboardEvent('report_exported', {
      reportingDate: dateStr,
      format: 'docx',
      version: result.exportRecord.version,
    });

    res.status(201).json({
      exportRecord: result.exportRecord,
      filename: result.filename,
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to generate Word report' });
  }
});

router.post('/:date/export/excel', async (req, res) => {
  try {
    const dateStr = req.params.date;
    const { includePendingReview = false, selectedIssueIds = null } = req.body || {};

    const result = await generateExcelReport(dateStr, {
      includePendingReview: Boolean(includePendingReview),
      selectedIssueIds: Array.isArray(selectedIssueIds) && selectedIssueIds.length > 0 ? selectedIssueIds : null,
      exportedBy: req.admin.display_name || req.admin.username,
    });

    emitDashboardEvent('report_exported', {
      reportingDate: dateStr,
      format: 'xlsx',
      version: result.exportRecord.version,
    });

    res.status(201).json({
      exportRecord: result.exportRecord,
      filename: result.filename,
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to generate Excel report' });
  }
});

router.post('/:date/export/pdf', async (req, res) => {
  try {
    const dateStr = req.params.date;
    const { includePendingReview = true, selectedIssueIds = null } = req.body || {};

    const result = await generatePdfReport(dateStr, {
      includePendingReview: Boolean(includePendingReview),
      selectedIssueIds: Array.isArray(selectedIssueIds) && selectedIssueIds.length > 0 ? selectedIssueIds : null,
      exportedBy: req.admin.display_name || req.admin.username,
    });

    emitDashboardEvent('report_exported', {
      reportingDate: dateStr,
      format: 'pdf',
      version: result.exportRecord.version,
    });

    res.status(201).json({
      exportRecord: result.exportRecord,
      filename: result.filename,
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to generate PDF report' });
  }
});

router.post('/:date/approve-all', async (req, res, next) => {
  try {
    const dateStr = req.params.date;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      return res.status(400).json({ error: 'Invalid date format (expected YYYY-MM-DD)' });
    }

    const rawIds = Array.isArray(req.body?.issueIds) ? req.body.issueIds.map(Number).filter(Boolean) : null;
    const adminName = req.admin.display_name || req.admin.username;

    const approvedIds = await withTransaction(async (tx) => {
      const pendingRows = rawIds && rawIds.length > 0
        ? await tx.all(
            `SELECT id, review_status FROM issues
             WHERE reporting_date = ? AND review_status = 'Pending Review'
               AND id IN (${rawIds.map(() => '?').join(',')})`,
            dateStr,
            ...rawIds
          )
        : await tx.all(
            `SELECT id, review_status FROM issues
             WHERE reporting_date = ? AND review_status = 'Pending Review'`,
            dateStr
          );

      if (pendingRows.length === 0) return [];

      const ids = [];
      for (const row of pendingRows) {
        await tx.run(
          `UPDATE issues
           SET review_status = 'Approved',
               needs_link_review = 0,
               updated_at = datetime('now')
           WHERE id = ?`,
          row.id
        );
        await tx.run(
          `INSERT INTO issue_updates (issue_id, update_type, summary, previous_value, new_value, updated_by)
           VALUES (?, 'review', 'Batch approved all pending issues', ?, 'Approved', ?)`,
          row.id,
          row.review_status,
          adminName
        );
        ids.push(row.id);
      }
      return ids;
    });

    if (approvedIds.length > 0) {
      const reactMode = await getSetting('react_on_collect', 'on_approve');
      if (reactMode === 'on_approve' || reactMode === 'true') {
        await reactHeartToIssues(approvedIds);
      }
      emitDashboardEvent('issue_reviewed', { reportingDate: dateStr, reviewStatus: 'Approved', issueIds: approvedIds });
    }

    res.json({ approvedCount: approvedIds.length, issueIds: approvedIds });
  } catch (err) {
    next(err);
  }
});

router.delete('/:date', async (req, res, next) => {
  try {
    const dateStr = req.params.date;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      return res.status(400).json({ error: 'Invalid date format (expected YYYY-MM-DD)' });
    }

    const db = getDb();
    const existing = await db.get('SELECT reporting_date FROM daily_reports WHERE reporting_date = ?', dateStr);
    if (!existing) {
      return res.status(404).json({ error: 'Daily report not found' });
    }

    const attachments = await db.all(
      `SELECT ia.file_path, ia.file_name
       FROM issue_attachments ia
       JOIN issues i ON i.id = ia.issue_id
       WHERE i.reporting_date = ?`,
      dateStr
    );
    const exportsList = await db.all(
      'SELECT file_path, filename FROM export_history WHERE reporting_date = ?',
      dateStr
    );

    await withTransaction(async (tx) => {
      await tx.run(
        `DELETE FROM telegram_messages
         WHERE reporting_date = ?
            OR issue_id IN (SELECT id FROM issues WHERE reporting_date = ?)`,
        dateStr,
        dateStr
      );
      await tx.run('DELETE FROM issues WHERE reporting_date = ?', dateStr);
      await tx.run('DELETE FROM export_history WHERE reporting_date = ?', dateStr);
      await tx.run('DELETE FROM daily_reports WHERE reporting_date = ?', dateStr);
    });

    for (const att of attachments) {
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
    }

    for (const exp of exportsList) {
      if (exp.file_path && !exp.file_path.startsWith('supabase://') && fs.existsSync(exp.file_path)) {
        try {
          fs.unlinkSync(exp.file_path);
        } catch {
          // ignore cleanup error
        }
      }
      const key = extractStorageKey(exp.file_path, 'exports', exp.filename);
      if (key) {
        await deleteFileFromStorage(key).catch(() => {});
      }
    }

    emitDashboardEvent('report_deleted', { reportingDate: dateStr });
    res.json({ deleted: true, reportingDate: dateStr });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
