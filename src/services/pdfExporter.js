const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const { config } = require('../config/env');
const { withTransaction } = require('../db/database');
const { formatReportingDate, toZonedParts } = require('../utils/timezone');
const { getSetting, getTimezone } = require('./dailyReportService');
const { getIssuesForExport, getNextExportVersion } = require('./reportQueryService');
const { uploadFileToStorage } = require('./storageService');

const PDF_COLUMNS = [
  { key: 'row_no', label: 'No', width: 28 },
  { key: 'issue_cell', label: 'Issue/Request', width: 175 },
  { key: 'group_name', label: 'Group', width: 85 },
  { key: 'reported_by', label: 'Reported By', width: 85 },
  { key: 'reason', label: 'Reason', width: 170 },
  { key: 'request_date_display', label: 'Request Date', width: 85 },
  { key: 'solve_time_display', label: 'Solve Date', width: 75 },
  { key: 'fix_status_display', label: 'Status', width: 67 },
]; // Total = 770pt (fits Landscape A4 841.89pt - 2*36pt margins = 769.89pt)

/**
 * Generate a Landscape PDF Daily Issue Report matching the ISSUE REPORT TRACKER layout.
 */
async function generatePdfReport(reportingDate, options = {}) {
  const {
    includePendingReview = true,
    selectedIssueIds = null,
    exportedBy = 'Roeurn Rors',
  } = options;

  const tz = await getTimezone();
  const reportTitle = await getSetting('report_title', 'ISSUE REPORT TRACKER');
  const issues = await getIssuesForExport(reportingDate, { includePendingReview, selectedIssueIds });
  const version = await getNextExportVersion(reportingDate, 'pdf');
  const filename = `Daily_Issue_Report_${reportingDate}_v${version}.pdf`;
  const filePath = path.join(config.paths.exports, filename);
  const formattedDate = formatReportingDate(reportingDate, 'long');
  const fixedCount = issues.filter((i) => i.status === 'Fixed' || i.status === 'Closed').length;
  const pendingCount = issues.length - fixedCount;

  await new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      layout: 'landscape',
      margin: 36,
      bufferPages: true,
    });

    const stream = fs.createWriteStream(filePath);
    doc.pipe(stream);

    const startX = 36;
    let y = 32;

    // First-page header: Title + Colored Summary on left, RMA Logo on right
    doc.font('Helvetica-Bold').fontSize(20).fillColor('#1E3A8A').text(reportTitle, startX, y);

    const logoPath = path.join(config.paths.root, 'assets', 'rma_logo.png');
    if (fs.existsSync(logoPath)) {
      try {
        doc.image(logoPath, startX + 630, y - 4, { fit: [135, 52], align: 'right' });
      } catch {
        // ignore logo errors
      }
    }

    y += 26;
    doc.font('Helvetica-Bold').fontSize(11);
    doc.fillColor('#1E293B').text(`Reporting Date: ${formattedDate}`, startX, y, { continued: true });
    doc.fillColor('#94A3B8').text('   |   ', { continued: true });
    doc.fillColor('#1D4ED8').text(`Total Receives: ${issues.length}`, { continued: true });
    doc.fillColor('#94A3B8').text('   |   ', { continued: true });
    doc.fillColor('#15803D').text(`Total Fixed: ${fixedCount}`, { continued: true });
    doc.fillColor('#94A3B8').text('   |   ', { continued: true });
    doc.fillColor('#B45309').text(`Total Pending: ${pendingCount}`);

    y += 26;

    const drawTableHeader = (topY) => {
      let x = startX;
      const headerH = 24;
      for (const col of PDF_COLUMNS) {
        doc.rect(x, topY, col.width, headerH).fillAndStroke('#1E3A8A', '#CBD5E1');
        doc
          .font('Helvetica-Bold')
          .fontSize(9)
          .fillColor('#FFFFFF')
          .text(col.label, x + 4, topY + 7, { width: col.width - 8, align: col.key === 'row_no' ? 'center' : 'left' });
        x += col.width;
      }
      return topY + headerH;
    };

    y = drawTableHeader(y);

    if (issues.length === 0) {
      const totalW = PDF_COLUMNS.reduce((acc, c) => acc + c.width, 0);
      doc.rect(startX, y, totalW, 30).stroke('#CBD5E1');
      doc
        .font('Helvetica')
        .fontSize(10)
        .fillColor('#64748B')
        .text('No issues recorded for this reporting date.', startX + 8, y + 9);
    } else {
      issues.forEach((issue, idx) => {
        const validAtts = (issue.attachments || []).filter(
          (a) => a.file_path && fs.existsSync(a.file_path)
        );

        doc.font('Helvetica').fontSize(8.5);
        const reasonHeight = doc.heightOfString(issue.reason || '', { width: 162 });
        const perImgH = validAtts.length > 1 ? 78 : 105;
        const imgHeight = validAtts.length > 0 ? validAtts.length * (perImgH + 4) - 4 : 24;
        const rowH = Math.max(imgHeight + 6, reasonHeight + 12, 34);

        // Page break if row doesn't fit
        if (y + rowH > doc.page.height - 42) {
          doc.addPage({ size: 'A4', layout: 'landscape', margin: 36 });
          y = drawTableHeader(36);
        }

        const bg = idx % 2 === 1 ? '#F8FAFC' : '#FFFFFF';
        let x = startX;

        for (const col of PDF_COLUMNS) {
          doc.rect(x, y, col.width, rowH).fillAndStroke(bg, '#CBD5E1');

          if (col.key === 'row_no') {
            doc
              .font('Helvetica-Bold')
              .fontSize(9)
              .fillColor('#1E293B')
              .text(String(idx + 1), x + 2, y + rowH / 2 - 5, { width: col.width - 4, align: 'center' });
          } else if (col.key === 'issue_cell') {
            if (validAtts.length > 0) {
              let drawnAny = false;
              validAtts.forEach((att, attIdx) => {
                try {
                  doc.image(att.file_path, x + 3, y + 3 + attIdx * (perImgH + 4), {
                    fit: [col.width - 6, perImgH],
                    align: 'center',
                    valign: 'center',
                  });
                  drawnAny = true;
                } catch {
                  // skip unreadable image file
                }
              });
              if (!drawnAny) {
                doc
                  .font('Helvetica-Bold')
                  .fontSize(8.5)
                  .fillColor('#1E293B')
                  .text(issue.title || '', x + 5, y + 6, { width: col.width - 10 });
              }
            } else {
              doc
                .font('Helvetica-Bold')
                .fontSize(8.5)
                .fillColor('#1E293B')
                .text(issue.title || '', x + 5, y + 6, { width: col.width - 10 });
            }
          } else {
            const val = String(issue[col.key] || '');
            const color =
              col.key === 'fix_status_display'
                ? issue.status === 'Fixed'
                  ? '#15803D'
                  : '#B45309'
                : '#1E293B';
            const fontName = col.key === 'group_name' || col.key === 'fix_status_display' ? 'Helvetica-Bold' : 'Helvetica';
            doc
              .font(fontName)
              .fontSize(8.5)
              .fillColor(color)
              .text(val, x + 5, y + 6, { width: col.width - 10 });
          }

          x += col.width;
        }

        y += rowH;
      });
    }

    // Add page numbers in footer
    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(i);
      doc
        .font('Helvetica')
        .fontSize(8)
        .fillColor('#64748B')
        .text(
          `${reportTitle} (${reportingDate})   |   Page ${i + 1} of ${range.count}`,
          startX,
          doc.page.height - 26,
          { width: 770, align: 'right' }
        );
    }

    doc.end();
    stream.on('finish', resolve);
    stream.on('error', reject);
  });

  await uploadFileToStorage(`exports/${filename}`, fs.readFileSync(filePath), 'application/pdf').catch((err) => {
    console.warn('[PdfExporter] Supabase upload skipped/failed:', err.message);
  });

  const generatedZoned = toZonedParts(new Date(), tz);
  const issueIds = issues.map((i) => i.id);
  const exportRecord = await withTransaction(async (tx) => {
    const res = await tx.run(
      `INSERT INTO export_history (
        reporting_date, version, format, export_type, filename, file_path,
        include_screenshots, issue_count, included_issue_ids, exported_by, is_outdated
      ) VALUES (?, ?, 'pdf', 'pdf', ?, ?, 1, ?, ?, ?, 0)`,
      reportingDate,
      version,
      filename,
      filePath,
      issues.length,
      JSON.stringify(issueIds),
      exportedBy
    );

    await tx.run(
      `UPDATE daily_reports
       SET last_exported_at = COALESCE(last_exported_at, ?),
           updated_at = datetime('now')
       WHERE reporting_date = ?`,
      generatedZoned.isoUtc,
      reportingDate
    );

    return tx.get('SELECT * FROM export_history WHERE id = ?', Number(res.lastInsertRowid));
  });

  return {
    exportRecord: {
      ...exportRecord,
      include_screenshots: true,
      is_outdated: false,
      included_issue_ids: issueIds,
    },
    filePath,
    filename,
  };
}

module.exports = {
  generatePdfReport,
};
