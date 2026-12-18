const { getSetting } = require('./dailyReportService');
const { DEFAULT_ERP_KEYWORDS } = require('../db/migrations');

async function getErpKeywords() {
  try {
    const raw = await getSetting('erp_keywords', null);
    if (!raw) return DEFAULT_ERP_KEYWORDS;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : DEFAULT_ERP_KEYWORDS;
  } catch {
    return DEFAULT_ERP_KEYWORDS;
  }
}

function extractSoReference(text) {
  if (!text) return null;
  const patterns = [
    /\b(SO[-_# ]?\d{2,12}(?:[-_]\d{1,6})?)\b/i,
    /\b(BILL\/[A-Z0-9]+\/\d{4}\/\d+)\b/i,
    /\bSales\s*Order\s*[#:]?\s*([A-Z0-9-]{3,20})\b/i,
  ];
  for (const re of patterns) {
    const match = text.match(re);
    if (match && match[1]) {
      return match[1].trim().toUpperCase().replace(/\s+/g, '');
    }
  }
  return null;
}

function normalizeGroupName(name) {
  if (!name) return '';
  const acronyms = new Set(['AED', 'MH', 'SP', 'HED', 'UNIT', 'IT', 'ERP', 'SO', 'HR']);
  return name
    .trim()
    .split(/\s+/)
    .map((word) => {
      const upper = word.toUpperCase();
      if (acronyms.has(upper)) return upper;
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(' ');
}

const WEEKDAY_MAP = {
  sunday: 0, sun: 0,
  monday: 1, mon: 1,
  tuesday: 2, tue: 2, tues: 2,
  wednesday: 3, wed: 3,
  thursday: 4, thu: 4, thur: 4, thurs: 4,
  friday: 5, fri: 5,
  saturday: 6, sat: 6,
};

/**
 * Resolve a weekday prefix like "Saturday 3:42PM", "Yesterday 9:35AM", or "05/12/2026 4:18PM"
 * relative to referenceDateStr (YYYY-MM-DD). Always resolves backward to the past (or same day).
 */
function resolveRequestDateAndTime(rawTimeStr, referenceDateStr) {
  if (!rawTimeStr) {
    return { requestDate: referenceDateStr, requestTime: null, hasExplicitDate: false };
  }

  const cleaned = rawTimeStr
    .replace(/^\(|\)$/g, '')
    .replace(/(\d{1,2})\s*:\s*(\d{2})/g, '$1:$2')
    .replace(/\s+/g, ' ')
    .trim();

  const timeMatch = cleaned.match(/(\d{1,2}:\d{2}\s*(?:AM|PM)?)/i);
  const pureTime = timeMatch ? timeMatch[1].replace(/\s+/g, ' ').toUpperCase() : null;

  const lower = cleaned.toLowerCase();
  const [ry, rm, rd] = (referenceDateStr || '').split('-').map(Number);
  if (!ry || !rm || !rd) {
    return { requestDate: referenceDateStr, requestTime: pureTime, hasExplicitDate: false };
  }

  const isoMatch = cleaned.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (isoMatch) {
    return {
      requestDate: `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`,
      requestTime: pureTime,
      hasExplicitDate: true,
    };
  }

  const dmyMatch = cleaned.match(/\b(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})\b/);
  if (dmyMatch) {
    const day = String(Number(dmyMatch[1])).padStart(2, '0');
    const month = String(Number(dmyMatch[2])).padStart(2, '0');
    const year = dmyMatch[3];
    return {
      requestDate: `${year}-${month}-${day}`,
      requestTime: pureTime,
      hasExplicitDate: true,
    };
  }

  const refDate = new Date(Date.UTC(ry, rm - 1, rd));
  const refDow = refDate.getUTCDay();

  if (/\byesterday\b/i.test(lower)) {
    const target = new Date(refDate.getTime() - 86400000);
    return {
      requestDate: target.toISOString().slice(0, 10),
      requestTime: pureTime,
      hasExplicitDate: true,
    };
  }

  for (const [name, targetDow] of Object.entries(WEEKDAY_MAP)) {
    if (new RegExp(`\\b${name}\\b`, 'i').test(lower)) {
      let diff = refDow - targetDow;
      if (diff < 0) diff += 7;
      const target = new Date(refDate.getTime() - diff * 86400000);
      return {
        requestDate: target.toISOString().slice(0, 10),
        requestTime: pureTime,
        hasExplicitDate: true,
      };
    }
  }

  return {
    requestDate: referenceDateStr,
    requestTime: pureTime,
    hasExplicitDate: false,
  };
}

/**
 * Parse the user's structured Telegram caption format.
 * Supports time on the same header line OR on its own second line:
 *   "Ford After Sale, Chhenglang Chab\n08:05 AM\nReason\nNot yet fix"
 *   "Ford Cashier, RMAC Siem Reap, Saturday, 3:42PM,\nReason\nFixed"
 *   "Ford Cashier, Piseth Pov (2:33 PM)\nReason\nFixed"
 *   "Ford After Sale, Chhenglang Chab\nMonday 08:05 AM\nReason\nNot yet fix"
 */
function parseStructuredGroupCaption(text) {
  if (!text) return null;
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length < 2) return null;

  const rawHeaderLine = lines[0].replace(/^\((.*)\)$/, '$1').trim();
  const headerParts = rawHeaderLine
    .replace(/,+$/, '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

  if (headerParts.length < 2) return null;

  const containsTimePattern = /(\d{1,2}\s*:\s*\d{2}\s*(?:AM|PM)?)/i;
  const trailingTimePattern = /^(.*?)\s*\(\s*(\d{1,2}\s*:\s*\d{2}\s*(?:AM|PM)?)\s*\)\s*$/i;
  // Standalone time line: optional weekday/"yesterday" prefix + HH:MM [AM/PM]
  const standaloneTimeLineRe = /^(?:(?:yesterday|monday|mon|tuesday|tue|tues|wednesday|wed|thursday|thu|thur|thurs|friday|fri|saturday|sat|sunday|sun)[,\s]+)?\d{1,2}\s*:\s*\d{2}(?:\s*(?:AM|PM))?$/i;

  let parsedGroup = normalizeGroupName(headerParts[0]);
  let parsedReporter = headerParts[1];
  let parsedTime = null;
  let bodyStartIndex = 1;

  const tailCombined = headerParts.slice(2).join(' ').trim();
  const trailingMatch = parsedReporter.match(trailingTimePattern);

  if (headerParts.length >= 3 && containsTimePattern.test(tailCombined)) {
    parsedTime = tailCombined
      .replace(/^\(|\)$/g, '')
      .replace(/(\d{1,2})\s*:\s*(\d{2})/g, '$1:$2')
      .replace(/\s+/g, ' ')
      .trim();
  } else if (trailingMatch) {
    parsedReporter = trailingMatch[1].trim();
    parsedTime = trailingMatch[2]
      .replace(/(\d{1,2})\s*:\s*(\d{2})/g, '$1:$2')
      .replace(/\s+/g, ' ')
      .toUpperCase();
  } else if (lines.length >= 2 && standaloneTimeLineRe.test(lines[1])) {
    // Time is on its own second line, e.g. "08:05 AM" or "Monday 08:05 AM"
    parsedTime = lines[1]
      .replace(/(\d{1,2})\s*:\s*(\d{2})/g, '$1:$2')
      .replace(/\s+/g, ' ')
      .trim();
    bodyStartIndex = 2;
  } else if (headerParts.length === 2) {
    const lastLine = lines[lines.length - 1];
    if (!/^(not yet fix|not fixed|pending|fixed|solved|done)\b/i.test(lastLine)) {
      return null;
    }
  } else {
    return null;
  }

  let bodyLines = lines.slice(bodyStartIndex);
  let status = 'New';
  let fixedTime = null;
  let fixedTimeRaw = null;
  let fixDescription = null;

  if (bodyLines.length > 0) {
    const lastLine = bodyLines[bodyLines.length - 1];
    const tm = lastLine.match(/(\d{1,2}\s*:\s*\d{2}\s*(?:AM|PM)?)/i);
    const normFixTime = tm
      ? tm[1].replace(/(\d{1,2})\s*:\s*(\d{2})/g, '$1:$2').replace(/\s+/g, ' ').trim().toUpperCase()
      : null;
    const statusTail = lastLine
      .replace(/^(not yet fixed|not yet fix|not fixed|pending|fixed|solved|resolved|done)\b[:,.\s-]*/i, '')
      .replace(/[.]+$/, '')
      .trim();
    if (/^(not yet fix|not yet fixed|not fixed|pending)\b/i.test(lastLine)) {
      status = 'Pending';
      fixedTime = normFixTime;
      fixedTimeRaw = statusTail || normFixTime;
      fixDescription = 'Not yet fix';
      bodyLines = bodyLines.slice(0, -1);
    } else if (/^(fixed|solved|resolved|done)\b/i.test(lastLine)) {
      status = 'Fixed';
      fixedTime = normFixTime;
      fixedTimeRaw = statusTail || normFixTime;
      fixDescription = 'Fixed';
      bodyLines = bodyLines.slice(0, -1);
    }
  }

  const reason = bodyLines.join('\n').trim();

  return {
    groupName: parsedGroup,
    reportedBy: parsedReporter,
    requestTime: parsedTime,
    reason,
    status,
    fixedTime,
    fixedTimeRaw,
    fixDescription,
  };
}

/**
 * Detect whether a message is a resolution/status update (e.g., "Fixed 10:17 AM.", "Fixed", "Solved", "Done").
 */
function isResolutionMessage(text) {
  if (!text) return { isResolution: false, isPureResolution: false, extractedTime: null };
  const trimmed = text.trim();
  if (
    /\b(not\s+(?:yet\s+)?fix(?:ed)?|unfixed|need(?:s)?\s+(?:to\s+)?fix|can'?t\s+fix|cannot\s+fix|fixed\s+(?:asset|price|amount|rate|cost|fee|line|menu))\b/i.test(
      trimmed
    )
  ) {
    return { isResolution: false, isPureResolution: false, extractedTime: null };
  }
  const resolutionRe = /^(fixed|solved|resolved|done|completed|closed|issue fixed|already fixed|ok fixed)\b/i;
  const containsFixTime = /\b(fixed|solved|resolved|done)\s*(?:at\s*)?\(?\s*(\d{1,2}:\d{2}\s*(?:AM|PM)?)\s*\)?/i;
  const dayAndTimeRe =
    /\b(?:fixed|solved|resolved|done)\s*(?:at\s*)?\(?\s*((?:(?:yesterday|monday|mon|tuesday|tue|tues|wednesday|wed|thursday|thu|thur|thurs|friday|fri|saturday|sat|sunday|sun|\d{4}-\d{2}-\d{2}|\d{1,2}[\/\-]\d{1,2}[\/\-]\d{4})[,\s]+)?\d{1,2}\s*:\s*\d{2}\s*(?:AM|PM)?)\s*\)?/i;

  const dayTimeMatch = trimmed.match(dayAndTimeRe);
  const timeMatch = trimmed.match(containsFixTime);
  const pureTimeMatch = dayTimeMatch ? dayTimeMatch[1].match(/(\d{1,2}\s*:\s*\d{2}\s*(?:AM|PM)?)/i) : null;
  const extractedTime = pureTimeMatch
    ? pureTimeMatch[1].replace(/(\d{1,2})\s*:\s*(\d{2})/g, '$1:$2').replace(/\s+/g, ' ').trim().toUpperCase()
    : (timeMatch && timeMatch[2] ? timeMatch[2].trim().toUpperCase() : null);
  const extractedTimeRaw = dayTimeMatch ? dayTimeMatch[1].trim() : extractedTime;
  const startsWithResolution = resolutionRe.test(trimmed);
  const isPureResolution = startsWithResolution && trimmed.length <= 80 && !trimmed.includes('\n');
  if (startsWithResolution || (trimmed.length <= 120 && /\b(fixed|solved|resolved)\b/i.test(trimmed))) {
    return {
      isResolution: true,
      isPureResolution,
      extractedTime,
      extractedTimeRaw,
    };
  }
  return { isResolution: false, isPureResolution: false, extractedTime: null, extractedTimeRaw: null };
}

function deriveIssueTitle(text, keywords) {
  if (!text || !text.trim()) {
    return 'Screenshot Issue Report';
  }
  const clean = text.replace(/\s+/g, ' ').trim();
  const firstSentence = clean.split(/[.!?\n]/)[0].trim();

  const matched = keywords.filter((kw) =>
    new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(clean)
  );

  if (firstSentence.length <= 80) {
    return firstSentence;
  }
  if (matched.length > 0) {
    return `${matched[0]}: ${firstSentence.slice(0, 68)}...`;
  }
  return `${firstSentence.slice(0, 77)}...`;
}

async function extractIssueFields(text) {
  const keywords = await getErpKeywords();
  const cleanText = (text || '').trim();
  const structured = parseStructuredGroupCaption(cleanText);

  if (structured) {
    const title = deriveIssueTitle(structured.reason || cleanText, keywords);
    const soReference = extractSoReference(cleanText);
    return {
      title,
      reason: structured.reason || cleanText,
      soReference,
      matchedKeywords: [],
      isResolution: false,
      isPureResolution: false,
      extractedFixTime: structured.fixedTime,
      extractedFixTimeRaw: structured.fixedTimeRaw,
      structured,
    };
  }

  const soReference = extractSoReference(cleanText);
  const title = deriveIssueTitle(cleanText, keywords);
  const resolution = isResolutionMessage(cleanText);

  const matchedKeywords = keywords.filter((kw) =>
    new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(cleanText)
  );

  return {
    title,
    reason: cleanText,
    soReference,
    matchedKeywords,
    isResolution: resolution.isResolution,
    isPureResolution: resolution.isPureResolution,
    extractedFixTime: resolution.extractedTime,
    extractedFixTimeRaw: resolution.extractedTimeRaw,
    structured: null,
  };
}

module.exports = {
  getErpKeywords,
  extractSoReference,
  resolveRequestDateAndTime,
  parseStructuredGroupCaption,
  isResolutionMessage,
  deriveIssueTitle,
  extractIssueFields,
};
