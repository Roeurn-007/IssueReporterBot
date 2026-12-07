const express = require('express');
const fs = require('fs');
const { requireAuth } = require('../middleware/auth');
const { getDb, withTransaction } = require('../db/database');
const { getTodayReportingDate } = require('../utils/timezone');
const {
  getTimezone,
  getSetting,
  listDailyReports,
  getDailySummary,
} = require('../services/dailyReportService');
const { getIssuesForExport, generateWordReport } = require('../services/docxExporter');
const { generateExcelReport } = require('../services/excelExporter');
const { generatePdfReport } = require('../services/pdfExporter');
const { sendDocumentToTelegramGroup, reactHeartToIssues } = require('../services/telegramBot');
const { emitDashboardEvent } = require('../services/eventBus');

const router = express.Router();
router.use(requireAuth);

router.get('/', (req, res) => {
  const reports = listDailyReports();
  res.json({ reports, timezone: getTimezone() });
});

router.get('/today', (req, res) => {
  const tz = getTimezone();
  const today = getTodayReportingDate(tz);
  const summary = getDailySummary(today);
  res.json({ summary, timezone: tz });
});

router.get('/exports/:exportId/download', (req, res) => {
  const exportId = Number(req.params.exportId);
  const db = getDb();
  const record = db.prepare('SELECT * FROM export_history WHERE id = ?').get(exportId);
  if (!record) {
    return res.status(404).json({ error: 'Export record not found' });
  }
  if (!fs.existsSync(record.file_path)) {
    return res.status(404).json({ error: 'Export file not found on disk' });
  }
  res.download(record.file_path, record.filename);
});

router.delete('/exports/:exportId', (req, res) => {
  const exportId = Number(req.params.exportId);
  const db = getDb();
  const record = db.prepare('SELECT * FROM export_history WHERE id = ?').get(exportId);
  if (!record) {
    return res.status(404).json({ error: 'Export record not found' });
  }
  if (record.file_path && fs.existsSync(record.file_path)) {
    try {
      fs.unlinkSync(record.file_path);
    } catch {
      // ignore
    }
  }
  db.prepare('DELETE FROM export_history WHERE id = ?').run(exportId);
  res.json({ deleted: true });
});

router.post('/exports/:exportId/send-telegram', async (req, res) => {
  try {
    const exportId = Number(req.params.exportId);
    const db = getDb();
    const record = db.prepare('SELECT * FROM export_history WHERE id = ?').get(exportId);
    if (!record) {
      return res.status(404).json({ error: 'Export record not found' });
    }
    const groups = db.prepare('SELECT chat_id, title FROM telegram_groups WHERE is_enabled = 1').all();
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

router.get('/:date', (req, res) => {
  const dateStr = req.params.date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return res.status(400).json({ error: 'Invalid date format (expected YYYY-MM-DD)' });
  }

  const summary = getDailySummary(dateStr);
  if (!summary) {
    return res.status(404).json({ error: 'No daily report found for this date' });
  }

  const db = getDb();
  const issues = db
    .prepare('SELECT * FROM issues WHERE reporting_date = ? ORDER BY id ASC')
    .all(dateStr)
    .map((issue) => {
      const attachments = db
        .prepare('SELECT * FROM issue_attachments WHERE issue_id = ? ORDER BY id ASC')
        .all(issue.id);
      const updates = db
        .prepare('SELECT * FROM issue_updates WHERE issue_id = ? ORDER BY id ASC')
        .all(issue.id);
      return {
        ...issue,
        is_forwarded: Boolean(issue.is_forwarded),
        needs_link_review: Boolean(issue.needs_link_review),
        unverified_fields: issue.unverified_fields ? JSON.parse(issue.unverified_fields) : [],
        attachments,
        updates,
      };
    });

  res.json({ summary, issues, timezone: getTimezone() });
});

router.get('/:date/export/preview', (req, res) => {
  const dateStr = req.params.date;
  const includePending = req.query.includePending === 'true';
  const includeScreenshots = req.query.includeScreenshots === 'true';

  const summary = getDailySummary(dateStr);
  if (!summary) {
    return res.status(404).json({ error: 'No daily report found for this date' });
  }

  const selectedIssues = getIssuesForExport(dateStr, { includePendingReview: includePending });
  const db = getDb();
  const maxVerRow = db
    .prepare(`SELECT COALESCE(MAX(version), 0) AS max_ver FROM export_history WHERE reporting_date = ? AND format = 'docx'`)
    .get(dateStr);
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

router.post('/:date/approve-all', async (req, res) => {
  const dateStr = req.params.date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return res.status(400).json({ error: 'Invalid date format (expected YYYY-MM-DD)' });
  }

  const rawIds = Array.isArray(req.body?.issueIds) ? req.body.issueIds.map(Number).filter(Boolean) : null;
  const adminName = req.admin.display_name || req.admin.username;

  const approvedIds = withTransaction((tx) => {
    const pendingRows = rawIds && rawIds.length > 0
      ? tx
          .prepare(
            `SELECT id, review_status FROM issues
             WHERE reporting_date = ? AND review_status = 'Pending Review'
               AND id IN (${rawIds.map(() => '?').join(',')})`
          )
          .all(dateStr, ...rawIds)
      : tx
          .prepare(
            `SELECT id, review_status FROM issues
             WHERE reporting_date = ? AND review_status = 'Pending Review'`
          )
          .all(dateStr);

    if (pendingRows.length === 0) return [];

    const updateIssue = tx.prepare(
      `UPDATE issues
       SET review_status = 'Approved',
           needs_link_review = 0,
           updated_at = datetime('now')
       WHERE id = ?`
    );
    const insertUpdate = tx.prepare(
      `INSERT INTO issue_updates (issue_id, update_type, summary, previous_value, new_value, updated_by)
       VALUES (?, 'review', 'Batch approved all pending issues', ?, 'Approved', ?)`
    );

    const ids = [];
    for (const row of pendingRows) {
      updateIssue.run(row.id);
      insertUpdate.run(row.id, row.review_status, adminName);
      ids.push(row.id);
    }
    return ids;
  });

  if (approvedIds.length > 0) {
    const reactMode = getSetting('react_on_collect', 'on_approve');
    if (reactMode === 'on_approve' || reactMode === 'true') {
      await reactHeartToIssues(approvedIds);
    }
    emitDashboardEvent('issue_reviewed', { reportingDate: dateStr, reviewStatus: 'Approved', issueIds: approvedIds });
  }

  res.json({ approvedCount: approvedIds.length, issueIds: approvedIds });
});

module.exports = router;
