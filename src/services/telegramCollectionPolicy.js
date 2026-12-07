const { toZonedParts } = require('../utils/timezone');
const { getTimezone, getSetting } = require('./dailyReportService');
const { recordBotEvent } = require('./telegramState');

function logIgnoredMessage(msg, chatId, groupRow, reason) {
  recordBotEvent({
    chatId,
    groupTitle: msg.groupTitle || groupRow?.title || `Chat ${chatId}`,
    senderName: msg.senderName || msg.senderUsername || 'Unknown',
    hasPhoto: Array.isArray(msg.photos) && msg.photos.length > 0,
    textPreview: (msg.text || msg.caption || '').trim().slice(0, 80),
    outcome: 'ignored',
    reason,
  });
}

/**
 * Evaluate collection rules, duplicates, group authorization, working schedule, cutoff, and image requirements.
 */
function evaluateIngestionPolicy(db, msg, skipAuthGroupCheck) {
  const tz = getTimezone();
  const chatId = String(msg.chatId);
  const messageId = Number(msg.messageId);
  const hasPhotos = Array.isArray(msg.photos) && msg.photos.length > 0;

  if (getSetting('collection_enabled', 'true') !== 'true' && !skipAuthGroupCheck) {
    logIgnoredMessage(msg, chatId, null, 'collection_disabled');
    return { proceed: false, response: { ignored: true, reason: 'collection_disabled' } };
  }

  const existingMsg = db
    .prepare('SELECT id, issue_id FROM telegram_messages WHERE chat_id = ? AND message_id = ?')
    .get(chatId, messageId);
  if (existingMsg) {
    return {
      proceed: false,
      response: { duplicate: true, messageDbId: existingMsg.id, issueId: existingMsg.issue_id },
    };
  }

  if (msg.migrateFromChatId) {
    const oldChatId = String(msg.migrateFromChatId);
    const oldGroup = db.prepare('SELECT * FROM telegram_groups WHERE chat_id = ?').get(oldChatId);
    const newGroup = db.prepare('SELECT * FROM telegram_groups WHERE chat_id = ?').get(chatId);
    if (oldGroup && !newGroup) {
      db.prepare(
        `UPDATE telegram_groups SET chat_id = ?, group_type = 'supergroup', updated_at = datetime('now') WHERE id = ?`
      ).run(chatId, oldGroup.id);
    }
  }

  const groupRow = db.prepare('SELECT * FROM telegram_groups WHERE chat_id = ?').get(chatId);
  if (!skipAuthGroupCheck && (!groupRow || !groupRow.is_enabled)) {
    logIgnoredMessage(msg, chatId, groupRow, 'unauthorized_or_disabled_group');
    return { proceed: false, response: { ignored: true, reason: 'unauthorized_or_disabled_group' } };
  }

  const msgDateInput = msg.date ? msg.date : Math.floor(Date.now() / 1000);
  const forwardOrigDateInput = msg.forwardDate || null;
  const effectiveTimestamp = forwardOrigDateInput || msgDateInput;
  const zoned = toZonedParts(effectiveTimestamp, tz);
  const reportingDate = zoned.date;

  const collectionDays = getSetting('collection_days', 'everyday');
  if (!skipAuthGroupCheck && collectionDays !== 'everyday') {
    const [y, m, d] = reportingDate.split('-').map(Number);
    const dayOfWeek = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
    if ((collectionDays === 'mon_fri' && isWeekend) || (collectionDays === 'sat_sun' && !isWeekend)) {
      logIgnoredMessage(msg, chatId, groupRow, 'outside_working_days');
      return {
        proceed: false,
        response: { ignored: true, reason: 'outside_working_days', collectionDays },
      };
    }
  }

  const collectionEndTime = (getSetting('collection_end_time', '23:59') || '23:59').trim();
  if (!skipAuthGroupCheck && collectionEndTime && collectionEndTime !== '23:59' && collectionEndTime !== '24:00') {
    if (zoned.time24.slice(0, 5) > collectionEndTime) {
      logIgnoredMessage(msg, chatId, groupRow, 'after_collection_end_time');
      return {
        proceed: false,
        response: { ignored: true, reason: 'after_collection_end_time', collectionEndTime },
      };
    }
  }

  const requireImage = getSetting('require_image_for_issue', 'true') === 'true';
  if (!skipAuthGroupCheck && requireImage && !hasPhotos) {
    let isReplyToExistingIssue = false;
    if (msg.replyToMessageId) {
      const parentMsg = db
        .prepare('SELECT issue_id FROM telegram_messages WHERE chat_id = ? AND message_id = ? AND issue_id IS NOT NULL')
        .get(chatId, Number(msg.replyToMessageId));
      isReplyToExistingIssue = Boolean(parentMsg);
    }
    if (!isReplyToExistingIssue) {
      logIgnoredMessage(msg, chatId, groupRow, 'image_required');
      return { proceed: false, response: { ignored: true, reason: 'image_required' } };
    }
  }

  return {
    proceed: true,
    context: {
      tz,
      chatId,
      messageId,
      hasPhotos,
      groupRow,
      msgDateInput,
      forwardOrigDateInput,
      zoned,
      reportingDate,
    },
  };
}

/**
 * Determine if an incoming message attaches to an existing issue (album, reply, SO ref, or single open issue).
 */
function resolveTargetIssue(tx, { msg, chatId, reportingDate, extracted, zoned }) {
  let targetIssueId = null;
  let messageRole = 'issue';
  let needsLinkReview = 0;

  if (msg.mediaGroupId) {
    const albumMsg = tx
      .prepare(
        `SELECT issue_id FROM telegram_messages
         WHERE chat_id = ? AND media_group_id = ? AND issue_id IS NOT NULL
         ORDER BY id ASC LIMIT 1`
      )
      .get(chatId, String(msg.mediaGroupId));
    if (albumMsg) {
      return { targetIssueId: albumMsg.issue_id, messageRole: 'media', needsLinkReview: 0 };
    }
  }

  if (msg.replyToMessageId) {
    const parentMsg = tx
      .prepare(
        `SELECT issue_id FROM telegram_messages
         WHERE chat_id = ? AND message_id = ? AND issue_id IS NOT NULL`
      )
      .get(chatId, Number(msg.replyToMessageId));
    if (parentMsg) {
      return { targetIssueId: parentMsg.issue_id, messageRole: 'update', needsLinkReview: 0 };
    }
  }

  // Attach immediate captionless screenshot dropped within 90s by the same sender to their just-created issue
  const hasText = Boolean((msg.text || msg.caption || '').trim());
  const hasPhotos = Array.isArray(msg.photos) && msg.photos.length > 0;
  if (!hasText && hasPhotos && !msg.mediaGroupId && !msg.replyToMessageId && msg.senderId && zoned?.isoUtc) {
    const recentMsg = tx
      .prepare(
        `SELECT issue_id, sender_id, original_date_utc FROM telegram_messages
         WHERE chat_id = ? AND reporting_date = ? AND issue_id IS NOT NULL AND message_role IN ('issue', 'media')
         ORDER BY id DESC LIMIT 1`
      )
      .get(chatId, reportingDate);
    if (recentMsg && recentMsg.sender_id && String(recentMsg.sender_id) === String(msg.senderId)) {
      const gapMs = Math.abs(new Date(zoned.isoUtc).getTime() - new Date(recentMsg.original_date_utc).getTime());
      if (Number.isFinite(gapMs) && gapMs <= 90 * 1000) {
        return { targetIssueId: recentMsg.issue_id, messageRole: 'media', needsLinkReview: 0 };
      }
    }
  }

  if (extracted.isResolution && extracted.soReference) {
    const soMatch = tx
      .prepare(
        `SELECT id FROM issues
         WHERE reporting_date = ? AND so_reference = ? AND status NOT IN ('Closed')
         ORDER BY id DESC LIMIT 1`
      )
      .get(reportingDate, extracted.soReference);
    if (soMatch) {
      return { targetIssueId: soMatch.id, messageRole: 'update', needsLinkReview: 0 };
    }
  }

  if (extracted.isResolution) {
    const openIssues = tx
      .prepare(
        `SELECT id FROM issues
         WHERE reporting_date = ? AND group_id = ? AND status IN ('New', 'Pending', 'In Progress')
         ORDER BY id DESC`
      )
      .all(reportingDate, chatId);

    if (openIssues.length === 1) {
      targetIssueId = openIssues[0].id;
      messageRole = 'update';
    } else if (openIssues.length > 1) {
      needsLinkReview = 1;
    }
  }

  return { targetIssueId, messageRole, needsLinkReview };
}

module.exports = {
  evaluateIngestionPolicy,
  resolveTargetIssue,
};
