const { toZonedParts, getNextReportingDate } = require('../utils/timezone');
const { getTimezone, getSetting, getPreferredExportTime } = require('./dailyReportService');
const { recordBotEvent } = require('./telegramState');
const { isResolutionMessage } = require('./issueExtractor');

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

async function isUpdateForExistingIssue(db, msg, chatId, baseDate) {
  if (msg.mediaGroupId) {
    const albumMsg = await db.get(
      'SELECT issue_id FROM telegram_messages WHERE chat_id = ? AND media_group_id = ? AND issue_id IS NOT NULL LIMIT 1',
      chatId,
      String(msg.mediaGroupId)
    );
    if (albumMsg) return true;
  }
  if (msg.replyToMessageId) {
    const parentMsg = await db.get(
      'SELECT issue_id FROM telegram_messages WHERE chat_id = ? AND message_id = ? AND issue_id IS NOT NULL',
      chatId,
      Number(msg.replyToMessageId)
    );
    if (parentMsg) return true;
  }
  const text = (msg.text || msg.caption || '').trim();
  const hasPhotos = Array.isArray(msg.photos) && msg.photos.length > 0;
  if (!text && hasPhotos && msg.senderId) {
    const recentMsg = await db.get(
      `SELECT issue_id, sender_id, original_date_utc FROM telegram_messages
       WHERE chat_id = ? AND reporting_date = ? AND issue_id IS NOT NULL AND message_role IN ('issue', 'media')
       ORDER BY id DESC LIMIT 1`,
      chatId,
      baseDate
    );
    if (recentMsg && recentMsg.sender_id && String(recentMsg.sender_id) === String(msg.senderId)) {
      const msgTimeMs = (msg.date ? Number(msg.date) * 1000 : Date.now());
      const gapMs = Math.abs(msgTimeMs - new Date(recentMsg.original_date_utc).getTime());
      if (Number.isFinite(gapMs) && gapMs <= 90 * 1000) return true;
    }
  }
  if (!hasPhotos && isResolutionMessage(text).isResolution) {
    return true;
  }
  return false;
}

/**
 * Evaluate collection rules, duplicates, group authorization, working schedule, cutoff, and image requirements.
 */
async function evaluateIngestionPolicy(db, msg, skipAuthGroupCheck) {
  const tz = await getTimezone();
  const chatId = String(msg.chatId);
  const messageId = Number(msg.messageId);
  const hasPhotos = Array.isArray(msg.photos) && msg.photos.length > 0;

  if ((await getSetting('collection_enabled', 'true')) !== 'true' && !skipAuthGroupCheck) {
    logIgnoredMessage(msg, chatId, null, 'collection_disabled');
    return { proceed: false, response: { ignored: true, reason: 'collection_disabled' } };
  }

  const existingMsg = await db.get(
    'SELECT id, issue_id FROM telegram_messages WHERE chat_id = ? AND message_id = ?',
    chatId,
    messageId
  );
  if (existingMsg) {
    return {
      proceed: false,
      response: { duplicate: true, messageDbId: existingMsg.id, issueId: existingMsg.issue_id },
    };
  }

  if (msg.migrateFromChatId) {
    const oldChatId = String(msg.migrateFromChatId);
    const oldGroup = await db.get('SELECT * FROM telegram_groups WHERE chat_id = ?', oldChatId);
    const newGroup = await db.get('SELECT * FROM telegram_groups WHERE chat_id = ?', chatId);
    if (oldGroup && !newGroup) {
      await db.run(
        `UPDATE telegram_groups SET chat_id = ?, group_type = 'supergroup', updated_at = datetime('now') WHERE id = ?`,
        chatId,
        oldGroup.id
      );
    }
  }

  const groupRow = await db.get('SELECT * FROM telegram_groups WHERE chat_id = ?', chatId);
  if (!skipAuthGroupCheck && (!groupRow || !groupRow.is_enabled)) {
    logIgnoredMessage(msg, chatId, groupRow, 'unauthorized_or_disabled_group');
    return { proceed: false, response: { ignored: true, reason: 'unauthorized_or_disabled_group' } };
  }

  const msgDateInput = msg.date ? msg.date : Math.floor(Date.now() / 1000);
  const forwardOrigDateInput = msg.forwardDate || null;
  const effectiveTimestamp = forwardOrigDateInput || msgDateInput;
  const zoned = toZonedParts(effectiveTimestamp, tz);
  let reportingDate = zoned.date;

  const collectionDays = await getSetting('collection_days', 'everyday');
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

  const collectionEndTime = ((await getSetting('collection_end_time', '23:59')) || '23:59').trim();
  const postExportMode = ((await getSetting('post_export_collection_mode', 'today')) || 'today').trim();
  const preferredExportTime = ((await getPreferredExportTime()) || '14:30').trim();
  const msgHhmm = zoned.time24.slice(0, 5);
  const isAfterCutoff = Boolean(
    collectionEndTime && collectionEndTime !== '23:59' && collectionEndTime !== '24:00' && msgHhmm > collectionEndTime
  );

  if (!skipAuthGroupCheck && postExportMode === 'tomorrow' && !forwardOrigDateInput) {
    const dayReport = await db.get('SELECT last_exported_at FROM daily_reports WHERE reporting_date = ?', reportingDate);
    const isAlreadyExported = Boolean(dayReport?.last_exported_at);
    const isPastExportTime = Boolean(preferredExportTime && msgHhmm >= preferredExportTime);

    if (isAlreadyExported || isAfterCutoff || isPastExportTime) {
      const updatesExisting = await isUpdateForExistingIssue(db, msg, chatId, reportingDate);
      if (!updatesExisting) {
        reportingDate = getNextReportingDate(reportingDate, collectionDays);
      }
    }
  } else if (!skipAuthGroupCheck && isAfterCutoff) {
    logIgnoredMessage(msg, chatId, groupRow, 'after_collection_end_time');
    return {
      proceed: false,
      response: { ignored: true, reason: 'after_collection_end_time', collectionEndTime },
    };
  }

  const requireImage = (await getSetting('require_image_for_issue', 'true')) === 'true';
  if (!skipAuthGroupCheck && requireImage && !hasPhotos) {
    let isReplyToExistingIssue = false;
    if (msg.replyToMessageId) {
      const parentMsg = await db.get(
        'SELECT issue_id FROM telegram_messages WHERE chat_id = ? AND message_id = ? AND issue_id IS NOT NULL',
        chatId,
        Number(msg.replyToMessageId)
      );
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
async function resolveTargetIssue(tx, { msg, chatId, reportingDate, extracted, zoned }) {
  let targetIssueId = null;
  let messageRole = 'issue';
  let needsLinkReview = 0;

  if (msg.mediaGroupId) {
    const albumMsg = await tx.get(
      `SELECT tm.issue_id, i.reason, i.title
       FROM telegram_messages tm
       JOIN issues i ON i.id = tm.issue_id
       WHERE tm.chat_id = ? AND tm.media_group_id = ? AND tm.issue_id IS NOT NULL
       ORDER BY tm.id ASC LIMIT 1`,
      chatId,
      String(msg.mediaGroupId)
    );
    if (albumMsg) {
      const existingHasOwnIssue = Boolean(albumMsg.reason && albumMsg.title !== 'Screenshot Issue Report');
      if (!(existingHasOwnIssue && extracted.structured)) {
        return { targetIssueId: albumMsg.issue_id, messageRole: 'media', needsLinkReview: 0 };
      }
    }
  }

  if (msg.replyToMessageId && !extracted.structured) {
    const parentMsg = await tx.get(
      `SELECT issue_id FROM telegram_messages
       WHERE chat_id = ? AND message_id = ? AND issue_id IS NOT NULL`,
      chatId,
      Number(msg.replyToMessageId)
    );
    if (parentMsg) {
      return { targetIssueId: parentMsg.issue_id, messageRole: 'update', needsLinkReview: 0 };
    }
  }

  // Attach immediate captionless screenshot dropped within 90s by the same sender to their just-created issue
  const hasText = Boolean((msg.text || msg.caption || '').trim());
  const hasPhotos = Array.isArray(msg.photos) && msg.photos.length > 0;
  if (!hasText && hasPhotos && !msg.mediaGroupId && !msg.replyToMessageId && msg.senderId && zoned?.isoUtc) {
    const recentMsg = await tx.get(
      `SELECT issue_id, sender_id, original_date_utc FROM telegram_messages
       WHERE chat_id = ? AND reporting_date = ? AND issue_id IS NOT NULL AND message_role IN ('issue', 'media')
       ORDER BY id DESC LIMIT 1`,
      chatId,
      reportingDate
    );
    if (recentMsg && recentMsg.sender_id && String(recentMsg.sender_id) === String(msg.senderId)) {
      const gapMs = Math.abs(new Date(zoned.isoUtc).getTime() - new Date(recentMsg.original_date_utc).getTime());
      if (Number.isFinite(gapMs) && gapMs <= 90 * 1000) {
        return { targetIssueId: recentMsg.issue_id, messageRole: 'media', needsLinkReview: 0 };
      }
    }
  }

  if (extracted.isResolution && extracted.soReference) {
    const soMatch = await tx.get(
      `SELECT id FROM issues
       WHERE reporting_date = ? AND so_reference = ? AND status NOT IN ('Closed')
       ORDER BY id DESC LIMIT 1`,
      reportingDate,
      extracted.soReference
    );
    if (soMatch) {
      return { targetIssueId: soMatch.id, messageRole: 'update', needsLinkReview: 0 };
    }
  }

  // Only auto-attach to the sole open issue when the message isn't a separate screenshot-backed issue report
  if (extracted.isResolution && !(hasPhotos && hasText && !extracted.isPureResolution)) {
    const openIssues = await tx.all(
      `SELECT id FROM issues
       WHERE reporting_date = ? AND group_id = ? AND status IN ('New', 'Pending', 'In Progress')
       ORDER BY id DESC`,
      reportingDate,
      chatId
    );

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
