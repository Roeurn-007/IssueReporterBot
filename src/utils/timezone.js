/**
 * Timezone utilities enforcing Asia/Phnom_Penh (UTC+7) for all reporting dates and display times.
 */

const DEFAULT_TZ = 'Asia/Phnom_Penh';

/**
 * Convert a Date, Unix epoch seconds, or ISO string into parts in the target timezone.
 * @param {Date|number|string} input - Date object, Unix seconds (if < 1e12) or ms, or ISO string
 * @param {string} timeZone
 */
function toZonedParts(input = new Date(), timeZone = DEFAULT_TZ) {
  let date;
  if (input instanceof Date) {
    date = input;
  } else if (typeof input === 'number') {
    date = new Date(input < 1e12 ? input * 1000 : input);
  } else {
    date = new Date(input);
  }

  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid date input: ${input}`);
  }

  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  const parts = {};
  for (const p of formatter.formatToParts(date)) {
    if (p.type !== 'literal') {
      parts[p.type] = p.value;
    }
  }

  // Handle Intl edge case where midnight hour can be formatted as "24"
  const hour = parts.hour === '24' ? '00' : parts.hour;

  const dateStr = `${parts.year}-${parts.month}-${parts.day}`;
  const time24 = `${hour}:${parts.minute}:${parts.second}`;

  const hourNum = Number(hour);
  const ampm = hourNum >= 12 ? 'PM' : 'AM';
  const hour12 = hourNum % 12 === 0 ? 12 : hourNum % 12;
  const time12 = `${hour12}:${parts.minute} ${ampm}`;

  return {
    date: dateStr,
    time24,
    time12,
    dateTimeDisplay: `${dateStr} ${time12}`,
    isoUtc: date.toISOString(),
  };
}

/**
 * Get today's reporting date (YYYY-MM-DD) in Asia/Phnom_Penh.
 */
function getTodayReportingDate(timeZone = DEFAULT_TZ, now = new Date()) {
  return toZonedParts(now, timeZone).date;
}

/**
 * Format a YYYY-MM-DD string as a readable date like "Dec 4, 2026" or "December 4, 2026".
 */
function formatReportingDate(dateStr, style = 'long') {
  const [y, m, d] = dateStr.split('-').map(Number);
  const utcDate = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    year: 'numeric',
    month: style === 'short' ? 'short' : 'long',
    day: 'numeric',
  }).format(utcDate);
}

/**
 * Check if current local time in timeZone is at or past HH:MM (e.g., "14:30").
 */
function isAtOrPastTime(hhmm, timeZone = DEFAULT_TZ, now = new Date()) {
  const [targetH, targetM] = (hhmm || '14:30').split(':').map(Number);
  const { time24 } = toZonedParts(now, timeZone);
  const [curH, curM] = time24.split(':').map(Number);
  return curH > targetH || (curH === targetH && curM >= targetM);
}

/**
 * Add calendar days to a YYYY-MM-DD date string cleanly in UTC.
 */
function addDaysToDateStr(dateStr, days = 1) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

/**
 * Compute the next valid reporting date (skipping weekends when collection_days === 'mon_fri').
 */
function getNextReportingDate(dateStr, collectionDays = 'everyday') {
  let candidate = addDaysToDateStr(dateStr, 1);
  if (collectionDays === 'mon_fri') {
    for (let i = 0; i < 3; i += 1) {
      const [y, m, d] = candidate.split('-').map(Number);
      const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
      if (dow !== 0 && dow !== 6) break;
      candidate = addDaysToDateStr(candidate, 1);
    }
  } else if (collectionDays === 'sat_sun') {
    for (let i = 0; i < 6; i += 1) {
      const [y, m, d] = candidate.split('-').map(Number);
      const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
      if (dow === 0 || dow === 6) break;
      candidate = addDaysToDateStr(candidate, 1);
    }
  }
  return candidate;
}

module.exports = {
  DEFAULT_TZ,
  toZonedParts,
  getTodayReportingDate,
  formatReportingDate,
  isAtOrPastTime,
  addDaysToDateStr,
  getNextReportingDate,
};
