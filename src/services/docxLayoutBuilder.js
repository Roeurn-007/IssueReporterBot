const fs = require('fs');
const path = require('path');
const {
  Paragraph,
  TextRun,
  Table,
  TableRow,
  TableCell,
  WidthType,
  BorderStyle,
  AlignmentType,
  ShadingType,
  ImageRun,
  Footer,
  PageNumber,
  HeadingLevel,
  VerticalAlign,
} = require('docx');
const { config } = require('../config/env');
const { COLUMNS } = require('./reportQueryService');

function makeCellBorders() {
  const border = { style: BorderStyle.SINGLE, size: 6, color: 'CBD5E1' };
  return { top: border, bottom: border, left: border, right: border };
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
            size: options.size || 20,
            bold: Boolean(options.bold),
            color: options.color || '1E293B',
          }),
        ],
      })
  );
}

function buildTableHeaderRow() {
  return new TableRow({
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
}

function buildIssueDataRows(issues) {
  if (issues.length === 0) {
    return [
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
  }

  return issues.map((issue, index) => {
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
          const validAtts = (issue.attachments || []).filter(
            (a) => a.file_path && fs.existsSync(a.file_path)
          );
          if (validAtts.length > 0) {
            const imgHeight = validAtts.length > 1 ? 120 : 158;
            const imgParagraphs = [];
            for (let attIdx = 0; attIdx < validAtts.length; attIdx += 1) {
              try {
                const imgBuf = fs.readFileSync(validAtts[attIdx].file_path);
                imgParagraphs.push(
                  new Paragraph({
                    alignment: AlignmentType.CENTER,
                    spacing: { before: attIdx === 0 ? 0 : 40, after: 0 },
                    children: [
                      new ImageRun({
                        data: imgBuf,
                        transformation: { width: 250, height: imgHeight },
                      }),
                    ],
                  })
                );
              } catch {
                // skip unreadable image file
              }
            }
            if (imgParagraphs.length > 0) {
              return new TableCell({
                width: { size: col.widthPct, type: WidthType.PERCENTAGE },
                verticalAlign: VerticalAlign.CENTER,
                shading: { fill, type: ShadingType.CLEAR, color: 'auto' },
                borders: makeCellBorders(),
                margins: { top: 20, bottom: 20, left: 20, right: 20 },
                children: imgParagraphs,
              });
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
  });
}

function buildFirstPageHeaderTable({ reportTitle, formattedDate, issues }) {
  const fixedCount = issues.filter((i) => i.status === 'Fixed' || i.status === 'Closed').length;
  const pendingCount = issues.length - fixedCount;
  const noBorder = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };
  const noBorders = { top: noBorder, bottom: noBorder, left: noBorder, right: noBorder };

  const titleParagraph = new Paragraph({
    spacing: { after: 80 },
    children: [new TextRun({ text: reportTitle, font: 'Calibri', size: 44, bold: true, color: '1E3A8A' })],
  });

  const sep = () => new TextRun({ text: '   |   ', font: 'Calibri', size: 26, color: '94A3B8' });
  const summaryParagraph = new Paragraph({
    spacing: { after: 60 },
    children: [
      new TextRun({ text: `Reporting Date: ${formattedDate}`, font: 'Calibri', size: 26, bold: true, color: '1E293B' }),
      sep(),
      new TextRun({ text: `Total Receives: ${issues.length}`, font: 'Calibri', size: 26, bold: true, color: '1D4ED8' }),
      sep(),
      new TextRun({ text: `Total Fixed: ${fixedCount}`, font: 'Calibri', size: 26, bold: true, color: '15803D' }),
      sep(),
      new TextRun({ text: `Total Pending: ${pendingCount}`, font: 'Calibri', size: 26, bold: true, color: 'B45309' }),
    ],
  });

  const logoPath = path.join(config.paths.root, 'assets', 'rma_logo.png');
  const logoChildren = fs.existsSync(logoPath)
    ? [
        new Paragraph({
          alignment: AlignmentType.RIGHT,
          children: [new ImageRun({ data: fs.readFileSync(logoPath), transformation: { width: 170, height: 68 } })],
        }),
      ]
    : [new Paragraph({ children: [] })];

  return new Table({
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
}

function buildScreenshotsAppendix(issues) {
  const issuesWithImages = issues.filter((i) => i.attachments && i.attachments.length > 0);
  if (issuesWithImages.length === 0) return [];

  const nodes = [
    new Paragraph({
      heading: HeadingLevel.HEADING_2,
      spacing: { before: 320, after: 120 },
      children: [new TextRun({ text: 'Attached Screenshots', font: 'Calibri', size: 26, bold: true, color: '0F172A' })],
    }),
  ];

  for (const issue of issuesWithImages) {
    nodes.push(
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
          nodes.push(
            new Paragraph({
              spacing: { before: 60, after: 120 },
              children: [new ImageRun({ data: fs.readFileSync(att.file_path), transformation: { width: 440, height: 280 } })],
            })
          );
        } catch {
          nodes.push(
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
  return nodes;
}

function buildReportFooter(reportTitle, reportingDate) {
  return new Footer({
    children: [
      new Paragraph({
        alignment: AlignmentType.RIGHT,
        children: [
          new TextRun({ text: `${reportTitle} (${reportingDate})   |   Page `, font: 'Calibri', size: 18, color: '64748B' }),
          new TextRun({ children: [PageNumber.CURRENT], font: 'Calibri', size: 18, color: '64748B' }),
          new TextRun({ text: ' of ', font: 'Calibri', size: 18, color: '64748B' }),
          new TextRun({ children: [PageNumber.TOTAL_PAGES], font: 'Calibri', size: 18, color: '64748B' }),
        ],
      }),
    ],
  });
}

module.exports = {
  buildTableHeaderRow,
  buildIssueDataRows,
  buildFirstPageHeaderTable,
  buildScreenshotsAppendix,
  buildReportFooter,
};
