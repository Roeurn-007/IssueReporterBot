const { getDb } = require('../db/database');
const { getTodayReportingDate, isAtOrPastTime, formatReportingDate } = require('../utils/timezone');

/**
 * Retrieve a setting value from the database with a fallback default.
 */
function getSetting(key, fallback = null) {
  const db = getDb();
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

function setSetting(key, value) {
  const db = getDb();
  db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
  ).run(key, String(value));
}

function getTimezone() {
  return getSetting('timezone', 'Asia/Phnom_Penh');
}

function getPreferredExportTime() {
  return getSetting('preferred_export_time', '14:30');
}

/**
 * Ensure a daily_reports row exists for the given YYYY-MM-DD reporting date.
 */
function ensureDailyReport(reportingDate) {
  const db = getDb();
  const preferredTime = getPreferredExportTime();
  db.prepare(
    `INSERT OR IGNORE INTO daily_reports (reporting_date, preferred_export_time)
     VALUES (?, ?)`
  ).run(reportingDate, preferredTime);
  return db.prepare('SELECT * FROM daily_reports WHERE reporting_date = ?').get(reportingDate);
}

/**
 * Compute the collection/export status for a daily report:
 * - Collecting
 * - Ready for Review
 * - Ready to Export
 * - Exported
 * - Updated After Export
 */
function computeDailyStatus(reportRow, stats, now = new Date()) {
  const tz = getTimezone();
  const today = getTodayReportingDate(tz, now);
  const preferredTime = reportRow?.preferred_export_time || getPreferredExportTime();

  if (reportRow?.last_exported_at) {
    if (reportRow.has_updates_after_export) {
      return 'Updated After Export';
    }
    return 'Exported';
  }

  if (stats.total > 0 && stats.pendingReview > 0) {
    return 'Ready for Review';
  }

  const isPastPreferredTime =
    reportRow.reporting_date < today ||
    (reportRow.reporting_date === today && isAtOrPastTime(preferredTime, tz, now));

  if (stats.total > 0 && stats.pendingReview === 0 && isPastPreferredTime) {
    return 'Ready to Export';
  }

  return 'Collecting';
}

/**
 * Get aggregated stats for a given reporting_date.
 */
function getStatsForDate(reportingDate) {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'New' THEN 1 ELSE 0 END) AS new_count,
        SUM(CASE WHEN status = 'Pending' THEN 1 ELSE 0 END) AS pending_count,
        SUM(CASE WHEN status = 'In Progress' THEN 1 ELSE 0 END) AS in_progress_count,
        SUM(CASE WHEN status = 'Fixed' THEN 1 ELSE 0 END) AS fixed_count,
        SUM(CASE WHEN status = 'Closed' THEN 1 ELSE 0 END) AS closed_count,
        SUM(CASE WHEN review_status = 'Pending Review' THEN 1 ELSE 0 END) AS pending_review_count,
        SUM(CASE WHEN review_status = 'Approved' THEN 1 ELSE 0 END) AS approved_count,
        SUM(CASE WHEN review_status = 'Rejected' THEN 1 ELSE 0 END) AS rejected_count,
        SUM(CASE WHEN review_status = 'Duplicate' THEN 1 ELSE 0 END) AS duplicate_count
      FROM issues
      WHERE reporting_date = ?`
    )
    .get(reportingDate);

  return {
    total: Number(row?.total || 0),
    newCount: Number(row?.new_count || 0),
    pendingCount: Number(row?.pending_count || 0),
    inProgressCount: Number(row?.in_progress_count || 0),
    fixedCount: Number(row?.fixed_count || 0),
    closedCount: Number(row?.closed_count || 0),
    pendingReview: Number(row?.pending_review_count || 0),
    approved: Number(row?.approved_count || 0),
    rejected: Number(row?.rejected_count || 0),
    duplicate: Number(row?.duplicate_count || 0),
  };
}

/**
 * Get full summary for a specific reporting date (auto-creating today's row if it is today).
 */
function getDailySummary(reportingDate, now = new Date()) {
  const db = getDb();
  const tz = getTimezone();
  const today = getTodayReportingDate(tz, now);

  let report = db
    .prepare('SELECT * FROM daily_reports WHERE reporting_date = ?')
    .get(reportingDate);

  if (!report && reportingDate === today) {
    report = ensureDailyReport(reportingDate);
  }

  if (!report) {
    return null;
  }

  const stats = getStatsForDate(reportingDate);
  const exports = db
    .prepare(
      `SELECT * FROM export_history WHERE reporting_date = ? ORDER BY version DESC, created_at DESC`
    )
    .all(reportingDate);

  const collectionStatus = computeDailyStatus(report, stats, now);

  return {
    reportingDate,
    formattedDate: formatReportingDate(reportingDate, 'long'),
    shortDate: formatReportingDate(reportingDate, 'short'),
    isToday: reportingDate === today,
    preferredExportTime: report.preferred_export_time,
    lastMessageAt: report.last_message_at,
    lastExportedAt: report.last_exported_at,
    hasUpdatesAfterExport: Boolean(report.has_updates_after_export),
    collectionStatus,
    stats,
    exports: exports.map((e) => ({
      ...e,
      include_screenshots: Boolean(e.include_screenshots),
      is_outdated: Boolean(e.is_outdated),
      included_issue_ids: JSON.parse(e.included_issue_ids || '[]'),
    })),
  };
}

/**
 * List all daily reports in descending order.
 */
function listDailyReports(now = new Date()) {
  const db = getDb();
  const tz = getTimezone();
  const today = getTodayReportingDate(tz, now);
  ensureDailyReport(today);

  const rows = db
    .prepare('SELECT * FROM daily_reports ORDER BY reporting_date DESC')
    .all();

  return rows.map((row) => {
    const stats = getStatsForDate(row.reporting_date);
    const exportCount = db
      .prepare('SELECT COUNT(*) as cnt FROM export_history WHERE reporting_date = ?')
      .get(row.reporting_date).cnt;
    const collectionStatus = computeDailyStatus(row, stats, now);
    const reviewStatusSummary =
      stats.total === 0
        ? 'No Issues'
        : stats.pendingReview > 0
        ? `${stats.pendingReview} Pending Review`
        : 'All Reviewed';

    return {
      reportingDate: row.reporting_date,
      formattedDate: formatReportingDate(row.reporting_date, 'short'),
      longDate: formatReportingDate(row.reporting_date, 'long'),
      isToday: row.reporting_date === today,
      collectionStatus,
      reviewStatusSummary,
      exportCount: Number(exportCount || 0),
      lastMessageAt: row.last_message_at,
      lastExportedAt: row.last_exported_at,
      hasUpdatesAfterExport: Boolean(row.has_updates_after_export),
      stats,
    };
  });
}

/**
 * Mark a daily report as having new/updated information after an export.
 */
function markReportUpdated(reportingDate, messageTimestampIso = null) {
  const db = getDb();
  const report = ensureDailyReport(reportingDate);
  const hasExport = Boolean(report.last_exported_at);

  db.prepare(
    `UPDATE daily_reports
     SET last_message_at = COALESCE(?, last_message_at),
         has_updates_after_export = CASE WHEN ? THEN 1 ELSE has_updates_after_export END,
         updated_at = datetime('now')
     WHERE reporting_date = ?`
  ).run(messageTimestampIso, hasExport ? 1 : 0, reportingDate);
}

/**
 * Mark existing exports for a date as outdated when historical issues are edited.
 */
function markExportsOutdated(reportingDate) {
  const db = getDb();
  db.prepare(
    `UPDATE export_history SET is_outdated = 1 WHERE reporting_date = ?`
  ).run(reportingDate);
  db.prepare(
    `UPDATE daily_reports SET has_updates_after_export = 1, updated_at = datetime('now') WHERE reporting_date = ? AND last_exported_at IS NOT NULL`
  ).run(reportingDate);
}

module.exports = {
  getSetting,
  setSetting,
  getTimezone,
  getPreferredExportTime,
  ensureDailyReport,
  computeDailyStatus,
  getStatsForDate,
  getDailySummary,
  listDailyReports,
  markReportUpdated,
  markExportsOutdated,
};
