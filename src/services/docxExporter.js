const fs = require('fs');
const path = require('path');
const {
  Document,
  Packer,
  Paragraph,
  TextRun,
  Table,
  TableRow,
  TableCell,
  WidthType,
  BorderStyle,
  AlignmentType,
  PageOrientation,
  ShadingType,
  ImageRun,
  Footer,
  PageNumber,
  HeadingLevel,
  VerticalAlign,
} = require('docx');
const { config } = require('../config/env');
const { getDb, withTransaction } = require('../db/database');
const { formatReportingDate, toZonedParts } = require('../utils/timezone');
const { getSetting, getTimezone } = require('./dailyReportService');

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

function getIssuesForExport(reportingDate, options = {}) {
  const db = getDb();
  const { includePendingReview = false, selectedIssueIds = null } = options;

  let rows = db
    .prepare(
      `SELECT * FROM issues
       WHERE reporting_date = ?
       ORDER BY id ASC`
    )
    .all(reportingDate);

  if (Array.isArray(selectedIssueIds) && selectedIssueIds.length > 0) {
    const idSet = new Set(selectedIssueIds.map(Number));
    rows = rows.filter((r) => idSet.has(r.id));
  } else if (includePendingReview) {
    rows = rows.filter((r) => r.review_status === 'Approved' || r.review_status === 'Pending Review');
  } else {
    rows = rows.filter((r) => r.review_status === 'Approved');
  }

  return rows.map((issue) => {
    const attachments = db
      .prepare(
        `SELECT * FROM issue_attachments
         WHERE issue_id = ? AND download_status = 'downloaded'
         ORDER BY id ASC`
      )
      .all(issue.id);

    const hasDayOrDate = (str) =>
      /^(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun|yesterday|\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2})/i.test(
        (str || '').trim()
      );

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

function getNextExportVersion(reportingDate, format = 'docx') {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT COALESCE(MAX(version), 0) AS max_ver
       FROM export_history
       WHERE reporting_date = ? AND format = ?`
    )
    .get(reportingDate, format);
  return Number(row?.max_ver || 0) + 1;
}

function makeCellBorders() {
  const border = { style: BorderStyle.SINGLE, size: 6, color: 'CBD5E1' };
  return {
    top: border,
    bottom: border,
    left: border,
    right: border,
  };
}

function createTextParagraph(text, options = {}) {
  const lines = String(text || '').split(/\r?\n/);
  return lines.map(
    (line, idx) =>
      new Paragraph({
        spacing: { before: idx === 0 ? 10 : 5, after: idx === lines.length - 1 ? 10 : 5 },
        children: [
          new TextRun({
            text: line,
            font: 'Calibri',
            size: options.size || 20, // 10pt
            bold: Boolean(options.bold),
            color: options.color || '1E293B',
          }),
        ],
      })
  );
}

/**
 * Generate a Word (.docx) Daily Issue Report matching the 7-column ISSUE REPORT TRACKER.
 */
async function generateWordReport(reportingDate, options = {}) {
  const {
    includeScreenshots = false,
    includePendingReview = false,
    selectedIssueIds = null,
    exportType = includeScreenshots ? 'with_screenshots' : 'table_only',
    exportedBy = 'Admin',
  } = options;

  const tz = getTimezone();
  const reportTitle = getSetting('report_title', 'ISSUE REPORT TRACKER');
  const issues = getIssuesForExport(reportingDate, { includePendingReview, selectedIssueIds });
  const version = getNextExportVersion(reportingDate, 'docx');
  const filename = `Daily_Issue_Report_${reportingDate}_v${version}.docx`;
  const filePath = path.join(config.paths.exports, filename);
  const generatedZoned = toZonedParts(new Date(), tz);
  const formattedDate = formatReportingDate(reportingDate, 'long');

  const headerRow = new TableRow({
    tableHeader: true,
    cantSplit: true,
    children: COLUMNS.map(
      (col) =>
        new TableCell({
          width: { size: col.widthPct, type: WidthType.PERCENTAGE },
          shading: { fill: '1E3A8A', type: ShadingType.CLEAR, color: 'auto' },
          borders: makeCellBorders(),
          margins: { top: 60, bottom: 60, left: 60, right: 60 },
          children: [
            new Paragraph({
              alignment: AlignmentType.LEFT,
              children: [
                new TextRun({
                  text: col.label,
                  font: 'Calibri',
                  size: 21,
                  bold: true,
                  color: 'FFFFFF',
                }),
              ],
            }),
          ],
        })
    ),
  });

  const dataRows =
    issues.length > 0
      ? issues.map((issue, index) => {
          const fill = index % 2 === 1 ? 'F8FAFC' : 'FFFFFF';
          return new TableRow({
            cantSplit: true,
            children: COLUMNS.map((col) => {
              if (col.key === 'row_no') {
                return new TableCell({
                  width: { size: col.widthPct, type: WidthType.PERCENTAGE },
                  verticalAlign: VerticalAlign.CENTER,
                  shading: { fill, type: ShadingType.CLEAR, color: 'auto' },
                  borders: makeCellBorders(),
                  margins: { top: 40, bottom: 40, left: 40, right: 40 },
                  children: [
                    new Paragraph({
                      alignment: AlignmentType.CENTER,
                      spacing: { before: 0, after: 0 },
                      children: [
                        new TextRun({
                          text: String(index + 1),
                          font: 'Calibri',
                          size: 20,
                          bold: true,
                          color: '1E293B',
                        }),
                      ],
                    }),
                  ],
                });
              }

              if (col.key === 'issue_cell') {
                const firstAtt = (issue.attachments || []).find(
                  (a) => a.file_path && fs.existsSync(a.file_path)
                );
                if (firstAtt) {
                  try {
                    const imgBuf = fs.readFileSync(firstAtt.file_path);
                    return new TableCell({
                      width: { size: col.widthPct, type: WidthType.PERCENTAGE },
                      verticalAlign: VerticalAlign.CENTER,
                      shading: { fill, type: ShadingType.CLEAR, color: 'auto' },
                      borders: makeCellBorders(),
                      margins: { top: 20, bottom: 20, left: 20, right: 20 },
                      children: [
                        new Paragraph({
                          alignment: AlignmentType.CENTER,
                          spacing: { before: 0, after: 0 },
                          children: [
                            new ImageRun({
                              data: imgBuf,
                              transformation: { width: 250, height: 158 },
                            }),
                          ],
                        }),
                      ],
                    });
                  } catch {
                    // fallback to title below
                  }
                }
                return new TableCell({
                  width: { size: col.widthPct, type: WidthType.PERCENTAGE },
                  shading: { fill, type: ShadingType.CLEAR, color: 'auto' },
                  borders: makeCellBorders(),
                  margins: { top: 40, bottom: 40, left: 60, right: 60 },
                  children: createTextParagraph(issue.title || '', { bold: true }),
                });
              }

              const val = issue[col.key] || '';
              const cellColor =
                col.key === 'fix_status_display'
                  ? issue.status === 'Fixed'
                    ? '15803D'
                    : 'B45309'
                  : '1E293B';
              return new TableCell({
                width: { size: col.widthPct, type: WidthType.PERCENTAGE },
                verticalAlign: VerticalAlign.CENTER,
                shading: { fill, type: ShadingType.CLEAR, color: 'auto' },
                borders: makeCellBorders(),
                margins: { top: 40, bottom: 40, left: 60, right: 60 },
                children: createTextParagraph(val, {
                  bold: col.key === 'group_name' || col.key === 'fix_status_display',
                  color: cellColor,
                }),
              });
            }),
          });
        })
      : [
          new TableRow({
            children: [
              new TableCell({
                columnSpan: COLUMNS.length,
                borders: makeCellBorders(),
                margins: { top: 120, bottom: 120, left: 120, right: 120 },
                children: createTextParagraph('No approved issues recorded for this reporting date.', {
                  color: '64748B',
                }),
              }),
            ],
          }),
        ];

  const fixedCount = issues.filter((i) => i.status === 'Fixed' || i.status === 'Closed').length;
  const pendingCount = issues.length - fixedCount;

  const noBorder = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };
  const noBorders = { top: noBorder, bottom: noBorder, left: noBorder, right: noBorder };

  const titleParagraph = new Paragraph({
    spacing: { after: 80 },
    children: [
      new TextRun({
        text: reportTitle,
        font: 'Calibri',
        size: 44, // 22pt
        bold: true,
        color: '1E3A8A',
      }),
    ],
  });

  const summaryParagraph = new Paragraph({
    spacing: { after: 60 },
    children: [
      new TextRun({
        text: `Reporting Date: ${formattedDate}`,
        font: 'Calibri',
        size: 26, // 13pt
        bold: true,
        color: '1E293B',
      }),
      new TextRun({
        text: '   |   ',
        font: 'Calibri',
        size: 26,
        color: '94A3B8',
      }),
      new TextRun({
        text: `Total Receives: ${issues.length}`,
        font: 'Calibri',
        size: 26,
        bold: true,
        color: '1D4ED8',
      }),
      new TextRun({
        text: '   |   ',
        font: 'Calibri',
        size: 26,
        color: '94A3B8',
      }),
      new TextRun({
        text: `Total Fixed: ${fixedCount}`,
        font: 'Calibri',
        size: 26,
        bold: true,
        color: '15803D',
      }),
      new TextRun({
        text: '   |   ',
        font: 'Calibri',
        size: 26,
        color: '94A3B8',
      }),
      new TextRun({
        text: `Total Pending: ${pendingCount}`,
        font: 'Calibri',
        size: 26,
        bold: true,
        color: 'B45309',
      }),
    ],
  });

  const logoPath = path.join(config.paths.root, 'assets', 'rma_logo.png');
  const logoChildren = [];
  if (fs.existsSync(logoPath)) {
    logoChildren.push(
      new Paragraph({
        alignment: AlignmentType.RIGHT,
        children: [
          new ImageRun({
            data: fs.readFileSync(logoPath),
            transformation: { width: 170, height: 68 },
          }),
        ],
      })
    );
  } else {
    logoChildren.push(new Paragraph({ children: [] }));
  }

  const firstPageHeaderTable = new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: {
      top: noBorder,
      bottom: noBorder,
      left: noBorder,
      right: noBorder,
      insideHorizontal: noBorder,
      insideVertical: noBorder,
    },
    rows: [
      new TableRow({
        cantSplit: true,
        children: [
          new TableCell({
            width: { size: 75, type: WidthType.PERCENTAGE },
            verticalAlign: VerticalAlign.CENTER,
            borders: noBorders,
            children: [titleParagraph, summaryParagraph],
          }),
          new TableCell({
            width: { size: 25, type: WidthType.PERCENTAGE },
            verticalAlign: VerticalAlign.CENTER,
            borders: noBorders,
            children: logoChildren,
          }),
        ],
      }),
    ],
  });

  const docChildren = [
    firstPageHeaderTable,
    new Paragraph({ spacing: { after: 140 }, children: [] }),
    new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      rows: [headerRow, ...dataRows],
    }),
  ];

  // Optional Screenshots Appendix
  if (includeScreenshots) {
    const issuesWithImages = issues.filter((i) => i.attachments && i.attachments.length > 0);
    if (issuesWithImages.length > 0) {
      docChildren.push(
        new Paragraph({
          heading: HeadingLevel.HEADING_2,
          spacing: { before: 320, after: 120 },
          children: [
            new TextRun({
              text: 'Attached Screenshots',
              font: 'Calibri',
              size: 26,
              bold: true,
              color: '0F172A',
            }),
          ],
        })
      );

      for (const issue of issuesWithImages) {
        docChildren.push(
          new Paragraph({
            spacing: { before: 200, after: 80 },
            children: [
              new TextRun({
                text: `${issue.issue_code} — ${issue.title} (${issue.group_name || 'Unknown Group'} | ${issue.reported_by || 'Unknown'})`,
                font: 'Calibri',
                size: 22,
                bold: true,
                color: '1E3A8A',
              }),
            ],
          })
        );

        for (const att of issue.attachments) {
          if (att.file_path && fs.existsSync(att.file_path)) {
            try {
              const imgBuffer = fs.readFileSync(att.file_path);
              docChildren.push(
                new Paragraph({
                  spacing: { before: 60, after: 120 },
                  children: [
                    new ImageRun({
                      data: imgBuffer,
                      transformation: {
                        width: 440,
                        height: 280,
                      },
                    }),
                  ],
                })
              );
            } catch {
              docChildren.push(
                new Paragraph({
                  children: [
                    new TextRun({
                      text: `[Screenshot file could not be embedded: ${att.file_name || att.id}]`,
                      font: 'Calibri',
                      size: 18,
                      color: 'DC2626',
                    }),
                  ],
                })
              );
            }
          }
        }
      }
    }
  }

  const doc = new Document({
    sections: [
      {
        properties: {
          page: {
            size: {
              orientation: PageOrientation.LANDSCAPE,
            },
            margin: {
              top: 540,
              bottom: 540,
              left: 540,
              right: 540,
            },
          },
        },
        footers: {
          default: new Footer({
            children: [
              new Paragraph({
                alignment: AlignmentType.RIGHT,
                children: [
                  new TextRun({
                    text: `${reportTitle} (${reportingDate})   |   Page `,
                    font: 'Calibri',
                    size: 18,
                    color: '64748B',
                  }),
                  new TextRun({
                    children: [PageNumber.CURRENT],
                    font: 'Calibri',
                    size: 18,
                    color: '64748B',
                  }),
                  new TextRun({
                    text: ' of ',
                    font: 'Calibri',
                    size: 18,
                    color: '64748B',
                  }),
                  new TextRun({
                    children: [PageNumber.TOTAL_PAGES],
                    font: 'Calibri',
                    size: 18,
                    color: '64748B',
                  }),
                ],
              }),
            ],
          }),
        },
        children: docChildren,
      },
    ],
  });

  const buffer = await Packer.toBuffer(doc);
  fs.writeFileSync(filePath, buffer);

  const issueIds = issues.map((i) => i.id);

  const exportRecord = withTransaction((tx) => {
    const insertRes = tx
      .prepare(
        `INSERT INTO export_history (
          reporting_date, version, format, export_type, filename, file_path,
          include_screenshots, issue_count, included_issue_ids, exported_by, is_outdated
        ) VALUES (?, ?, 'docx', ?, ?, ?, ?, ?, ?, ?, 0)`
      )
      .run(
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

    tx.prepare(
      `UPDATE daily_reports
       SET last_exported_at = ?,
           has_updates_after_export = 0,
           updated_at = datetime('now')
       WHERE reporting_date = ?`
    ).run(generatedZoned.isoUtc, reportingDate);

    return tx.prepare('SELECT * FROM export_history WHERE id = ?').get(Number(insertRes.lastInsertRowid));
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
