const { getDb } = require('../db/database');
const { getTodayReportingDate, isAtOrPastTime, formatReportingDate } = require('../utils/timezone');

const settingsCache = new Map();

async function loadSettingsCache() {
  const db = getDb();
  const rows = await db.all('SELECT key, value FROM settings');
  settingsCache.clear();
  for (const r of rows) {
    settingsCache.set(r.key, r.value);
  }
}

function getSettingSync(key, fallback = null) {
  return settingsCache.has(key) ? settingsCache.get(key) : fallback;
}

/**
 * Retrieve a setting value from the database with a fallback default.
 */
async function getSetting(key, fallback = null) {
  const db = getDb();
  const row = await db.get('SELECT value FROM settings WHERE key = ?', key);
  if (row) {
    settingsCache.set(key, row.value);
    return row.value;
  }
  return fallback;
}

async function setSetting(key, value) {
  const db = getDb();
  const strVal = String(value);
  settingsCache.set(key, strVal);
  await db.run(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    key,
    strVal
  );
}

async function getTimezone() {
  return getSetting('timezone', 'Asia/Phnom_Penh');
}

async function getPreferredExportTime() {
  return getSetting('preferred_export_time', '14:30');
}

/**
 * Ensure a daily_reports row exists for the given YYYY-MM-DD reporting date.
 */
async function ensureDailyReport(reportingDate, tx = null) {
  const db = tx || getDb();
  const preferredTime = await getPreferredExportTime();
  await db.run(
    `INSERT INTO daily_reports (reporting_date, preferred_export_time)
     VALUES (?, ?)
     ON CONFLICT (reporting_date) DO NOTHING`,
    reportingDate,
    preferredTime
  );
  return db.get('SELECT * FROM daily_reports WHERE reporting_date = ?', reportingDate);
}

/**
 * Compute the collection/export status for a daily report.
 */
function computeDailyStatus(reportRow, stats, { tz, preferredTime, now = new Date() }) {
  const today = getTodayReportingDate(tz, now);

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
async function getStatsForDate(reportingDate) {
  const db = getDb();
  const row = await db.get(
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
    WHERE reporting_date = ?`,
    reportingDate
  );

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
async function getDailySummary(reportingDate, now = new Date()) {
  const db = getDb();
  const tz = await getTimezone();
  const defaultPrefTime = await getPreferredExportTime();
  const today = getTodayReportingDate(tz, now);

  let report = await db.get('SELECT * FROM daily_reports WHERE reporting_date = ?', reportingDate);

  if (!report && reportingDate === today) {
    report = await ensureDailyReport(reportingDate);
  }

  if (!report) {
    return null;
  }

  const stats = await getStatsForDate(reportingDate);
  const exports = await db.all(
    `SELECT * FROM export_history WHERE reporting_date = ? ORDER BY version DESC, created_at DESC`,
    reportingDate
  );

  const preferredTime = report.preferred_export_time || defaultPrefTime;
  const collectionStatus = computeDailyStatus(report, stats, { tz, preferredTime, now });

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
async function listDailyReports(now = new Date()) {
  const db = getDb();
  const tz = await getTimezone();
  const defaultPrefTime = await getPreferredExportTime();
  const today = getTodayReportingDate(tz, now);
  await ensureDailyReport(today);

  const [rows, statsRows, exportCountRows] = await Promise.all([
    db.all('SELECT * FROM daily_reports ORDER BY reporting_date DESC'),
    db.all(
      `SELECT
        reporting_date,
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
      GROUP BY reporting_date`
    ),
    db.all('SELECT reporting_date, COUNT(*) as cnt FROM export_history GROUP BY reporting_date'),
  ]);

  const statsMap = new Map();
  for (const s of statsRows) {
    statsMap.set(s.reporting_date, {
      total: Number(s.total || 0),
      newCount: Number(s.new_count || 0),
      pendingCount: Number(s.pending_count || 0),
      inProgressCount: Number(s.in_progress_count || 0),
      fixedCount: Number(s.fixed_count || 0),
      closedCount: Number(s.closed_count || 0),
      pendingReview: Number(s.pending_review_count || 0),
      approved: Number(s.approved_count || 0),
      rejected: Number(s.rejected_count || 0),
      duplicate: Number(s.duplicate_count || 0),
    });
  }
  const emptyStats = {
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
  };

  const exportMap = new Map();
  for (const e of exportCountRows) {
    exportMap.set(e.reporting_date, Number(e.cnt || 0));
  }

  return rows.map((row) => {
    const stats = statsMap.get(row.reporting_date) || emptyStats;
    const exportCount = exportMap.get(row.reporting_date) || 0;
    const preferredTime = row.preferred_export_time || defaultPrefTime;
    const collectionStatus = computeDailyStatus(row, stats, { tz, preferredTime, now });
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
      exportCount,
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
async function markReportUpdated(reportingDate, messageTimestampIso = null, tx = null) {
  const db = tx || getDb();
  const report = await ensureDailyReport(reportingDate, db);
  const hasExport = Boolean(report.last_exported_at);

  await db.run(
    `UPDATE daily_reports
     SET last_message_at = COALESCE(?, last_message_at),
         has_updates_after_export = CASE WHEN ? = 1 THEN 1 ELSE has_updates_after_export END,
         updated_at = datetime('now')
     WHERE reporting_date = ?`,
    messageTimestampIso,
    hasExport ? 1 : 0,
    reportingDate
  );
}

/**
 * Mark existing exports for a date as outdated when historical issues are edited.
 */
async function markExportsOutdated(reportingDate, tx = null) {
  const db = tx || getDb();
  await db.run(`UPDATE export_history SET is_outdated = 1 WHERE reporting_date = ?`, reportingDate);
  await db.run(
    `UPDATE daily_reports SET has_updates_after_export = 1, updated_at = datetime('now') WHERE reporting_date = ? AND last_exported_at IS NOT NULL`,
    reportingDate
  );
}

module.exports = {
  loadSettingsCache,
  getSettingSync,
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
