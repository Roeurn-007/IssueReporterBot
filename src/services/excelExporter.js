const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
const { config } = require('../config/env');
const { withTransaction } = require('../db/database');
const { getIssuesForExport, getNextExportVersion } = require('./reportQueryService');
const { uploadFileToStorage } = require('./storageService');

/**
 * Generate an Excel (.xlsx) report for a given reporting date.
 */
async function generateExcelReport(reportingDate, options = {}) {
  const {
    includePendingReview = false,
    selectedIssueIds = null,
    exportedBy = 'Admin',
  } = options;

  const issues = await getIssuesForExport(reportingDate, { includePendingReview, selectedIssueIds });
  const version = await getNextExportVersion(reportingDate, 'xlsx');
  const filename = `Daily_Issue_Report_${reportingDate}_v${version}.xlsx`;
  const filePath = path.join(config.paths.exports, filename);

  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Telegram Daily Issue Report System';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet(`Issues ${reportingDate}`);

  sheet.columns = [
    { header: 'Issue', key: 'title', width: 32 },
    { header: 'Group', key: 'group_name', width: 20 },
    { header: 'Reported By', key: 'reported_by', width: 20 },
    { header: 'Reason', key: 'reason', width: 42 },
    { header: 'Request Date', key: 'request_date_display', width: 22 },
    { header: 'SO Reference', key: 'so_reference', width: 18 },
    { header: 'Status', key: 'status', width: 15 },
    { header: 'Fix', key: 'fix_description', width: 32 },
    { header: 'Fixed Date', key: 'fixed_date_display', width: 20 },
  ];

  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  headerRow.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF1E3A8A' },
  };
  headerRow.alignment = { vertical: 'middle', horizontal: 'left' };

  for (const issue of issues) {
    const row = sheet.addRow({
      title: issue.title,
      group_name: issue.group_name,
      reported_by: issue.reported_by,
      reason: issue.reason,
      request_date_display: issue.request_date_display,
      so_reference: issue.so_reference || '',
      status: issue.status,
      fix_description: issue.fix_description || '',
      fixed_date_display: issue.fixed_date
        ? `${issue.fixed_date} ${issue.fixed_time || ''}`.trim()
        : '',
    });
    row.alignment = { wrapText: true, vertical: 'top' };
  }

  await workbook.xlsx.writeFile(filePath);
  await uploadFileToStorage(
    `exports/${filename}`,
    fs.readFileSync(filePath),
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  ).catch((err) => {
    console.warn('[ExcelExporter] Supabase upload skipped/failed:', err.message);
  });

  const issueIds = issues.map((i) => i.id);
  const exportRecord = await withTransaction(async (tx) => {
    const res = await tx.run(
      `INSERT INTO export_history (
        reporting_date, version, format, export_type, filename, file_path,
        include_screenshots, issue_count, included_issue_ids, exported_by, is_outdated
      ) VALUES (?, ?, 'xlsx', 'excel', ?, ?, 0, ?, ?, ?, 0)`,
      reportingDate,
      version,
      filename,
      filePath,
      issues.length,
      JSON.stringify(issueIds),
      exportedBy
    );

    return tx.get('SELECT * FROM export_history WHERE id = ?', Number(res.lastInsertRowid));
  });

  return {
    exportRecord: {
      ...exportRecord,
      include_screenshots: false,
      is_outdated: false,
      included_issue_ids: issueIds,
    },
    filePath,
    filename,
  };
}

module.exports = {
  generateExcelReport,
};
