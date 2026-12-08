const { getDb } = require('../db/database');
const { ensureLocalAttachmentFile } = require('./storageService');

const COLUMNS = [
  { key: 'row_no', label: 'No', widthPct: 5 },
  { key: 'issue_cell', label: 'Issue/Request', widthPct: 26 },
  { key: 'group_name', label: 'Group', widthPct: 11 },
  { key: 'reported_by', label: 'Reported By', widthPct: 11 },
  { key: 'reason', label: 'Reason', widthPct: 18 },
  { key: 'request_date_display', label: 'Request Date', widthPct: 11 },
  { key: 'solve_time_display', label: 'Solve Date', widthPct: 10 },
  { key: 'fix_status_display', label: 'Status', widthPct: 8 },
];

async function getIssuesForExport(reportingDate, options = {}) {
  const db = getDb();
  const { includePendingReview = false, selectedIssueIds = null } = options;

  let rows = await db.all(
    `SELECT * FROM issues
     WHERE reporting_date = ?
     ORDER BY id ASC`,
    reportingDate
  );

  if (Array.isArray(selectedIssueIds) && selectedIssueIds.length > 0) {
    const idSet = new Set(selectedIssueIds.map(Number));
    rows = rows.filter((r) => idSet.has(r.id));
  } else if (includePendingReview) {
    rows = rows.filter((r) => r.review_status === 'Approved' || r.review_status === 'Pending Review');
  } else {
    rows = rows.filter((r) => r.review_status === 'Approved');
  }

  const hasDayOrDate = (str) =>
    /^(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun|yesterday|\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2})/i.test(
      (str || '').trim()
    );

  const attByIssue = new Map();
  if (rows.length > 0) {
    const ids = rows.map((r) => r.id);
    const placeholders = ids.map(() => '?').join(',');
    const rawAttachments = await db.all(
      `SELECT * FROM issue_attachments
       WHERE issue_id IN (${placeholders}) AND download_status = 'downloaded'
       ORDER BY id ASC`,
      ...ids
    );
    const resolvedPaths = await Promise.all(rawAttachments.map((att) => ensureLocalAttachmentFile(att)));
    rawAttachments.forEach((att, idx) => {
      if (!attByIssue.has(att.issue_id)) attByIssue.set(att.issue_id, []);
      attByIssue.get(att.issue_id).push({
        ...att,
        file_path: resolvedPaths[idx] || att.file_path,
      });
    });
  }

  return rows.map((issue) => {
    const attachments = attByIssue.get(issue.id) || [];

    const requestDisplay = hasDayOrDate(issue.request_time)
      ? issue.request_time.trim()
      : `${issue.request_date} ${issue.request_time}`.trim();

    let solveDisplay = '-';
    if (issue.fixed_time && hasDayOrDate(issue.fixed_time)) {
      solveDisplay = issue.fixed_time.trim();
    } else if (issue.fixed_date || issue.fixed_time) {
      const datePart = issue.fixed_date || issue.request_date || issue.reporting_date || '';
      solveDisplay = `${datePart} ${issue.fixed_time || ''}`.trim();
    } else if (issue.status === 'Fixed') {
      solveDisplay = 'Fixed';
    }

    return {
      ...issue,
      request_date_display: requestDisplay,
      solve_time_display: solveDisplay,
      fix_status_display: issue.status === 'Fixed' ? 'Fixed' : (issue.fix_description || 'Not yet fix'),
      attachments,
    };
  });
}

async function getNextExportVersion(reportingDate, format = 'docx') {
  const db = getDb();
  const row = await db.get(
    `SELECT COALESCE(MAX(version), 0) AS max_ver
     FROM export_history
     WHERE reporting_date = ? AND format = ?`,
    reportingDate,
    format
  );
  return Number(row?.max_ver || 0) + 1;
}

module.exports = {
  COLUMNS,
  getIssuesForExport,
  getNextExportVersion,
};
