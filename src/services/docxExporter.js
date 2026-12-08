const fs = require('fs');
const path = require('path');
const { Document, Packer, Paragraph, Table, WidthType, PageOrientation } = require('docx');
const { config } = require('../config/env');
const { withTransaction } = require('../db/database');
const { formatReportingDate, toZonedParts } = require('../utils/timezone');
const { getSetting, getTimezone } = require('./dailyReportService');
const { COLUMNS, getIssuesForExport, getNextExportVersion } = require('./reportQueryService');
const { uploadFileToStorage } = require('./storageService');
const {
  buildTableHeaderRow,
  buildIssueDataRows,
  buildFirstPageHeaderTable,
  buildScreenshotsAppendix,
  buildReportFooter,
} = require('./docxLayoutBuilder');

/**
 * Generate a Word (.docx) Daily Issue Report matching the 8-column ISSUE REPORT TRACKER.
 */
async function generateWordReport(reportingDate, options = {}) {
  const {
    includeScreenshots = false,
    includePendingReview = false,
    selectedIssueIds = null,
    exportType = includeScreenshots ? 'with_screenshots' : 'table_only',
    exportedBy = 'Admin',
  } = options;

  const tz = await getTimezone();
  const reportTitle = await getSetting('report_title', 'ISSUE REPORT TRACKER');
  const issues = await getIssuesForExport(reportingDate, { includePendingReview, selectedIssueIds });
  const version = await getNextExportVersion(reportingDate, 'docx');
  const filename = `Daily_Issue_Report_${reportingDate}_v${version}.docx`;
  const filePath = path.join(config.paths.exports, filename);
  const generatedZoned = toZonedParts(new Date(), tz);
  const formattedDate = formatReportingDate(reportingDate, 'long');

  const docChildren = [
    buildFirstPageHeaderTable({ reportTitle, formattedDate, issues }),
    new Paragraph({ spacing: { after: 140 }, children: [] }),
    new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      rows: [buildTableHeaderRow(), ...buildIssueDataRows(issues)],
    }),
    ...(includeScreenshots ? buildScreenshotsAppendix(issues) : []),
  ];

  const doc = new Document({
    sections: [
      {
        properties: {
          page: {
            size: { orientation: PageOrientation.LANDSCAPE },
            margin: { top: 540, bottom: 540, left: 540, right: 540 },
          },
        },
        footers: { default: buildReportFooter(reportTitle, reportingDate) },
        children: docChildren,
      },
    ],
  });

  const buffer = await Packer.toBuffer(doc);
  fs.writeFileSync(filePath, buffer);
  await uploadFileToStorage(
    `exports/${filename}`,
    buffer,
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ).catch((err) => {
    console.warn('[DocxExporter] Supabase upload skipped/failed:', err.message);
  });

  const issueIds = issues.map((i) => i.id);
  const exportRecord = await withTransaction(async (tx) => {
    const insertRes = await tx.run(
      `INSERT INTO export_history (
        reporting_date, version, format, export_type, filename, file_path,
        include_screenshots, issue_count, included_issue_ids, exported_by, is_outdated
      ) VALUES (?, ?, 'docx', ?, ?, ?, ?, ?, ?, ?, 0)`,
      reportingDate,
      version,
      exportType,
      filename,
      filePath,
      includeScreenshots ? 1 : 0,
      issues.length,
      JSON.stringify(issueIds),
      exportedBy
    );

    await tx.run(
      `UPDATE daily_reports
       SET last_exported_at = ?,
           has_updates_after_export = 0,
           updated_at = datetime('now')
       WHERE reporting_date = ?`,
      generatedZoned.isoUtc,
      reportingDate
    );

    return tx.get('SELECT * FROM export_history WHERE id = ?', Number(insertRes.lastInsertRowid));
  });

  return {
    exportRecord: {
      ...exportRecord,
      include_screenshots: Boolean(exportRecord.include_screenshots),
      is_outdated: Boolean(exportRecord.is_outdated),
      included_issue_ids: issueIds,
    },
    filePath,
    filename,
  };
}

module.exports = {
  COLUMNS,
  getIssuesForExport,
  generateWordReport,
};
