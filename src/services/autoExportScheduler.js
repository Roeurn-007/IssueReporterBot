const { getDb } = require('../db/database');
const { getTodayReportingDate, isAtOrPastTime } = require('../utils/timezone');
const { getSetting, setSetting, getTimezone, getPreferredExportTime } = require('./dailyReportService');
const { generateWordReport, getIssuesForExport } = require('./docxExporter');
const { sendDocumentToTelegramGroup } = require('./telegramBot');
const { emitDashboardEvent } = require('./eventBus');

let schedulerTimer = null;
let isAutoExportRunning = false;

/**
 * Check if today's auto-export should run at or after preferred_export_time.
 */
async function checkAndRunAutoExport(now = new Date()) {
  if (isAutoExportRunning) {
    return { ran: false, reason: 'already_running' };
  }
  if ((await getSetting('auto_export_enabled', 'false')) !== 'true') {
    return { ran: false, reason: 'disabled' };
  }

  const tz = await getTimezone();
  const today = getTodayReportingDate(tz, now);

  // Respect working days setting
  const collectionDays = await getSetting('collection_days', 'everyday');
  if (collectionDays !== 'everyday') {
    const [y, m, d] = today.split('-').map(Number);
    const dayOfWeek = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
    if ((collectionDays === 'mon_fri' && isWeekend) || (collectionDays === 'sat_sun' && !isWeekend)) {
      return { ran: false, reason: 'outside_working_days' };
    }
  }

  // Already auto-exported today?
  if ((await getSetting('last_auto_exported_date', '')) === today) {
    return { ran: false, reason: 'already_exported_today' };
  }

  const exportTime = ((await getPreferredExportTime()) || '14:30').trim();
  if (!isAtOrPastTime(exportTime, tz, now)) {
    return { ran: false, reason: 'before_export_time' };
  }

  const exportable = await getIssuesForExport(today, { includePendingReview: true });
  if (exportable.length === 0) {
    return { ran: false, reason: 'no_issues_today' };
  }

  isAutoExportRunning = true;
  try {
    const result = await generateWordReport(today, {
      includeScreenshots: false,
      includePendingReview: true,
      exportedBy: 'Auto Export Scheduler',
    });

    await setSetting('last_auto_exported_date', today);

    let sentCount = 0;
    const errors = [];
    if ((await getSetting('auto_send_to_group', 'true')) === 'true') {
      const db = getDb();
      const groups = await db.all('SELECT chat_id FROM telegram_groups WHERE is_enabled = 1');
      const cleanTelegramFilename = `Daily_Issue_Report_${today}.docx`;
      const caption = [
        'Dear Bong,',
        '',
        'I would like to submit the document that collects all reports from Microsoft Teams in this file.',
        '',
        'Thank you, Bongs.',
      ].join('\n');
      for (const grp of groups) {
        try {
          const sent = await sendDocumentToTelegramGroup(
            grp.chat_id,
            result.filePath,
            cleanTelegramFilename,
            caption
          );
          if (sent) sentCount += 1;
        } catch (err) {
          console.error(`[AutoExport] Failed sending to group ${grp.chat_id}:`, err.message);
          errors.push(err.message);
          emitDashboardEvent('auto_export_error', { chatId: grp.chat_id, error: err.message });
        }
      }
    }

    emitDashboardEvent('report_exported', {
      reportingDate: today,
      format: 'docx',
      version: result.exportRecord.version,
      auto: true,
    });

    return {
      ran: true,
      reportingDate: today,
      filename: result.filename,
      sentToGroups: sentCount,
      errors,
    };
  } finally {
    isAutoExportRunning = false;
  }
}

function startAutoExportScheduler(intervalMs = 10000) {
  stopAutoExportScheduler();
  schedulerTimer = setInterval(() => {
    checkAndRunAutoExport().catch((err) => {
      console.error('[AutoExport] Scheduler error:', err.message);
    });
  }, intervalMs);
  schedulerTimer.unref?.();
}

function stopAutoExportScheduler() {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}

module.exports = {
  checkAndRunAutoExport,
  startAutoExportScheduler,
  stopAutoExportScheduler,
};
