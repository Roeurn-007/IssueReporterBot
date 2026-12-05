const { getSetting } = require('./dailyReportService');
const { DEFAULT_ERP_KEYWORDS } = require('../db/migrations');

/**
 * Load configurable ERP keywords from settings.
 */
function getErpKeywords() {
  try {
    const raw = getSetting('erp_keywords', null);
    if (!raw) return DEFAULT_ERP_KEYWORDS;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : DEFAULT_ERP_KEYWORDS;
  } catch {
    return DEFAULT_ERP_KEYWORDS;
  }
}

/**
 * Extract an SO Reference such as "SO-2026-0012", "SO12345", "BILL/RM/2026/00042492", etc.
 * Returns null if not present (never invents data).
 */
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

/**
 * Normalize group name casing (e.g. "Ford after sale" -> "Ford After Sale") while preserving acronyms.
 */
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

/**
 * Parse the user's structured Telegram caption format:
 *   "Inventory Costing Team, Sophalmonineath Mai, 1:15PM,"
 *   ""
 *   "Ask for support on credit note on this bill but it show validate Operation."
 *   ""
 *   "Not yet fix"   (or "Fixed 1:45 PM" / "Fixed")
 */
function parseStructuredGroupCaption(text) {
  if (!text) return null;
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length < 2) return null;

  // Header line: "Group Name, Reported By, [Day ]Time[,]" OR "Group Name, Reported By (Time)"
  const headerParts = lines[0]
    .replace(/,+$/, '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

  if (headerParts.length < 2) return null;

  const containsTimePattern = /(\d{1,2}:\d{2}\s*(?:AM|PM)?)/i;
  const trailingTimePattern = /^(.*?)\s*\(\s*(\d{1,2}:\d{2}\s*(?:AM|PM)?)\s*\)\s*$/i;

  let parsedGroup = normalizeGroupName(headerParts[0]);
  let parsedReporter = headerParts[1];
  let parsedTime = null;

  const lastHeaderPart = headerParts[headerParts.length - 1];
  const trailingMatch = parsedReporter.match(trailingTimePattern);

  if (headerParts.length >= 3 && containsTimePattern.test(lastHeaderPart)) {
    parsedTime = lastHeaderPart.replace(/^\(|\)$/g, '').replace(/\s+/g, ' ').trim();
  } else if (trailingMatch) {
    parsedReporter = trailingMatch[1].trim();
    parsedTime = trailingMatch[2].replace(/\s+/g, ' ').toUpperCase();
  } else if (headerParts.length === 2) {
    const lastLine = lines[lines.length - 1];
    if (!/^(not yet fix|not fixed|pending|fixed|solved|done)\b/i.test(lastLine)) {
      return null;
    }
  } else {
    return null;
  }

  let bodyLines = lines.slice(1);
  let status = 'New';
  let fixedTime = null;
  let fixDescription = null;

  if (bodyLines.length > 0) {
    const lastLine = bodyLines[bodyLines.length - 1];
    const tm = lastLine.match(/(\d{1,2}:\d{2}\s*(?:AM|PM)?)/i);
    if (/^(not yet fix|not yet fixed|not fixed|pending)\b/i.test(lastLine)) {
      status = 'Pending';
      fixedTime = tm ? tm[1].trim().toUpperCase() : null;
      fixDescription = 'Not yet fix';
      bodyLines = bodyLines.slice(0, -1);
    } else if (/^(fixed|solved|resolved|done)\b/i.test(lastLine)) {
      status = 'Fixed';
      fixedTime = tm ? tm[1].trim().toUpperCase() : null;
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
    fixDescription,
  };
}

/**
 * Detect whether a message is a resolution/status update (e.g., "Fixed 10:17 AM.", "Fixed", "Solved", "Done").
 */
function isResolutionMessage(text) {
  if (!text) return { isResolution: false, extractedTime: null };
  const trimmed = text.trim();
  const resolutionRe = /^(fixed|solved|resolved|done|completed|closed|issue fixed|already fixed|ok fixed)\b/i;
  const containsFixTime = /\b(fixed|solved|resolved|done)\s*(?:at\s*)?\(?\s*(\d{1,2}:\d{2}\s*(?:AM|PM)?)\s*\)?/i;

  const timeMatch = trimmed.match(containsFixTime);
  if (resolutionRe.test(trimmed) || (trimmed.length <= 120 && /\b(fixed|solved|resolved)\b/i.test(trimmed))) {
    return {
      isResolution: true,
      extractedTime: timeMatch && timeMatch[2] ? timeMatch[2].trim().toUpperCase() : null,
    };
  }
  return { isResolution: false, extractedTime: null };
}

/**
 * Derive a concise Issue Title from the message text and matched ERP keywords without inventing details.
 */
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

/**
 * Extract structured issue fields from a Telegram message text.
 * Never invents fields that aren't in the message.
 */
function extractIssueFields(text) {
  const keywords = getErpKeywords();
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
      extractedFixTime: structured.fixedTime,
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
    extractedFixTime: resolution.extractedTime,
    structured: null,
  };
}

module.exports = {
  getErpKeywords,
  extractSoReference,
  parseStructuredGroupCaption,
  isResolutionMessage,
  deriveIssueTitle,
  extractIssueFields,
};
