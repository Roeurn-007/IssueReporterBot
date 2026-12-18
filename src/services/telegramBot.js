const fs = require('fs');
const path = require('path');
const { Telegraf } = require('telegraf');
const { config } = require('../config/env');
const { getDb } = require('../db/database');
const { setSetting } = require('./dailyReportService');
const { emitDashboardEvent } = require('./eventBus');
const {
  getActiveBotToken,
  getWebhookBaseUrl,
  getWebhookSecret,
  verifyWebhookSecret,
  recordBotEvent,
  getBotState,
  setBotState,
  markAndCheckWebhookUpdateProcessed,
  buildFallbackBotInfo,
  getBotStatus,
} = require('./telegramState');
const {
  ipv4Agent,
  callTelegramApiIPv4,
  downloadUrlToBuffer,
  getTelegramFileUrlIPv4,
  downloadAttachment,
  retryPendingAttachments,
  reactHeartToIssues,
  sendToTelegramGroup,
  sendDocumentToTelegramGroup,
} = require('./telegramApi');
const { normalizeTelegrafMessage } = require('./telegramNormalizer');
const { ingestTelegramMessage } = require('./telegramIngestor');
const { handleEditedTelegramMessage } = require('./telegramEditHandler');
const {
  isRecoverablePollingError,
  clearPollingRetry,
  resetPollingRetryCount,
  schedulePollingRetry,
  attachPollingErrorRecovery,
} = require('./telegramPolling');

let botInstance = null;
let manualStopRequested = false;
let botStartPromise = null;

function syncBotAvatarInBackground(bot, userId) {
  setImmediate(async () => {
    try {
      const photos = await bot.telegram.getUserProfilePhotos(userId, 0, 1);
      if (photos && photos.total_count > 0 && photos.photos[0] && photos.photos[0].length > 0) {
        const biggest = photos.photos[0][photos.photos[0].length - 1];
        const link = await getTelegramFileUrlIPv4(biggest.file_id);
        const buf = await downloadUrlToBuffer(link);
        if (buf && buf.length > 16) {
          const avatarPath = path.join(config.paths.screenshots, 'bot_avatar.jpg');
          fs.writeFileSync(avatarPath, buf);
          setBotState({ ...getBotState(), hasAvatar: true, avatarPath });
          emitDashboardEvent('bot_status', getBotStatus());
        }
      }
    } catch {
      // ignore if bot has no profile photo or transient fetch error
    }
  });
}

function createTelegrafBot(token) {
  const bot = new Telegraf(token, {
    telegram: { agent: ipv4Agent },
  });

  bot.catch((err, ctx) => {
    console.error('[TelegramBot] Unhandled middleware error:', err.message);
    const updateType = Object.keys(ctx?.update || {}).find((key) => key !== 'update_id') || 'unknown';
    const message = ctx?.editedMessage || ctx?.message || ctx?.channelPost || ctx?.editedChannelPost;
    const updateSummary = `${updateType}${message?.message_id ? ` #${message.message_id}` : ''}`;
    recordBotEvent({
      chatId: message?.chat?.id != null ? String(message.chat.id) : '-',
      groupTitle: message?.chat?.title || updateSummary,
      senderName: message?.from?.first_name || 'System',
      hasPhoto: false,
      textPreview: `${updateSummary}: ${err.message}`.slice(0, 80),
      outcome: 'error',
      reason: err.message,
    });
  });

  bot.on(['text', 'photo', 'document'], async (ctx) => {
    try {
      resetPollingRetryCount();
      const chatType = ctx.chat?.type;
      const normalized = normalizeTelegrafMessage(ctx);
      if (!normalized) return;

      const isPrivateForward = chatType === 'private' && normalized.isForwarded;
      if (chatType === 'private' && !normalized.isForwarded) {
        await ctx.reply(
          'Forward an older issue message here to add it to the Daily Issue Report, or add me to an authorized support group.'
        );
        return;
      }

      const res = await ingestTelegramMessage(normalized, {
        skipAuthGroupCheck: isPrivateForward,
        deferNetwork: true,
      });

      if (isPrivateForward && !res.ignored && !res.duplicate) {
        await ctx.reply(
          `Saved forwarded issue #${res.issueId} to reporting date ${res.reportingDate}.`
        );
      }
    } catch (err) {
      console.error('[TelegramBot] Error handling message:', err.message);
    }
  });

  bot.on('channel_post', async (ctx) => {
    try {
      resetPollingRetryCount();
      const normalized = normalizeTelegrafMessage(ctx, ctx.channelPost);
      if (!normalized) return;
      await ingestTelegramMessage(normalized, { deferNetwork: true });
    } catch (err) {
      console.error('[TelegramBot] Error handling channel_post:', err.message);
    }
  });

  bot.on('migrate_to_chat_id', async (ctx) => {
    try {
      const oldId = String(ctx.chat?.id || '');
      const newId = ctx.message?.migrate_to_chat_id ? String(ctx.message.migrate_to_chat_id) : '';
      if (oldId && newId) {
        const db = getDb();
        const existingOld = await db.get('SELECT id FROM telegram_groups WHERE chat_id = ?', oldId);
        const existingNew = await db.get('SELECT id FROM telegram_groups WHERE chat_id = ?', newId);
        if (existingOld && !existingNew) {
          await db.run(
            `UPDATE telegram_groups SET chat_id = ?, group_type = 'supergroup', updated_at = datetime('now') WHERE id = ?`,
            newId,
            existingOld.id
          );
        }
      }
    } catch (err) {
      console.error('[TelegramBot] Error handling group migration:', err.message);
    }
  });

  bot.on('edited_message', async (ctx) => {
    try {
      if (ctx.chat?.type === 'private') return;
      const normalized = normalizeTelegrafMessage(ctx, ctx.editedMessage);
      if (!normalized) return;
      await handleEditedTelegramMessage(normalized, { deferNetwork: true });
    } catch (err) {
      console.error('[TelegramBot] Error handling edited_message:', err.message);
    }
  });

  bot.on('edited_channel_post', async (ctx) => {
    try {
      const normalized = normalizeTelegrafMessage(ctx, ctx.editedChannelPost);
      if (!normalized) return;
      await handleEditedTelegramMessage(normalized, { deferNetwork: true });
    } catch (err) {
      console.error('[TelegramBot] Error handling edited_channel_post:', err.message);
    }
  });

  return bot;
}

/**
 * Start or reload the Telegraf bot. Uses webhooks when configured, otherwise polling with 409/network auto-retry.
 */
async function startTelegramBot(overrideToken = null) {
  if (botStartPromise && overrideToken === null) {
    return botStartPromise;
  }
  const run = startTelegramBotInternal(overrideToken).finally(() => {
    if (botStartPromise === run) botStartPromise = null;
  });
  botStartPromise = run;
  return run;
}

async function startTelegramBotInternal(overrideToken = null) {
  manualStopRequested = false;
  clearPollingRetry();

  if (overrideToken !== null && typeof overrideToken === 'string') {
    await setSetting('telegram_bot_token', overrideToken.trim());
  }

  if (botInstance) {
    const prevBot = botInstance;
    botInstance = null;
    try {
      prevBot.stop('Reloading bot');
    } catch {
      // ignore stop errors when not polling
    }
  }

  const token = getActiveBotToken();
  if (!token) {
    setBotState({
      status: 'standby',
      mode: null,
      webhookUrl: null,
      displayName: null,
      username: null,
      hasAvatar: false,
      avatarPath: null,
      lastError: null,
      startedAt: null,
    });
    emitDashboardEvent('bot_status', getBotStatus());
    return getBotStatus();
  }

  try {
    const bot = createTelegrafBot(token);
    const me = await bot.telegram.getMe();
    bot.botInfo = me;

    const existingAvatar = path.join(config.paths.screenshots, 'bot_avatar.jpg');
    const hasCachedAvatar = fs.existsSync(existingAvatar);

    const webhookBase = getWebhookBaseUrl();
    if (webhookBase) {
      const webhookEndpoint = `${webhookBase}/api/telegram/webhook`;
      try {
        await callTelegramApiIPv4('setWebhook', {
          json: {
            url: webhookEndpoint,
            secret_token: getWebhookSecret(token),
            allowed_updates: ['message', 'edited_message', 'channel_post', 'edited_channel_post'],
            drop_pending_updates: false,
          },
        });

        botInstance = bot;
        resetPollingRetryCount();
        setBotState({
          status: 'running',
          mode: 'webhook',
          webhookUrl: webhookEndpoint,
          displayName: me.first_name || me.username,
          username: me.username,
          hasAvatar: hasCachedAvatar,
          avatarPath: hasCachedAvatar ? existingAvatar : null,
          lastError: null,
          startedAt: new Date().toISOString(),
        });
        console.log(`[TelegramBot] Webhook active at ${webhookEndpoint} (@${me.username})`);
        emitDashboardEvent('bot_status', getBotStatus());
        syncBotAvatarInBackground(bot, me.id);
        return getBotStatus();
      } catch (whErr) {
        console.warn(`[TelegramBot] setWebhook failed (${whErr.message}), falling back to polling`);
      }
    }

    await callTelegramApiIPv4('deleteWebhook', { json: { drop_pending_updates: false } }).catch(() => {});

    botInstance = bot;
    setBotState({
      status: 'running',
      mode: 'polling',
      webhookUrl: null,
      displayName: me.first_name || me.username,
      username: me.username,
      hasAvatar: hasCachedAvatar,
      avatarPath: hasCachedAvatar ? existingAvatar : null,
      lastError: null,
      startedAt: new Date().toISOString(),
    });
    syncBotAvatarInBackground(bot, me.id);

    attachPollingErrorRecovery(bot, {
      isCurrentBot: () => botInstance === bot,
      isManualStopped: () => manualStopRequested,
      reconnectFn: () => startTelegramBot(),
    });
  } catch (err) {
    setBotState({
      status: 'error',
      mode: null,
      webhookUrl: null,
      displayName: null,
      username: null,
      hasAvatar: false,
      avatarPath: null,
      lastError: err.message,
      startedAt: null,
    });
    if (isRecoverablePollingError(err.message)) {
      schedulePollingRetry({
        isManualStopped: () => manualStopRequested,
        reconnectFn: () => startTelegramBot(),
      });
    }
  }

  emitDashboardEvent('bot_status', getBotStatus());
  return getBotStatus();
}

async function handleTelegramWebhookUpdate(update) {
  if (!update || typeof update !== 'object') {
    throw new Error('Invalid Telegram update payload');
  }
  if (botStartPromise) {
    await botStartPromise.catch(() => {});
  }
  if (markAndCheckWebhookUpdateProcessed(update.update_id)) {
    return { duplicateUpdateId: true };
  }
  if (!botInstance) {
    const token = getActiveBotToken();
    if (!token) {
      throw new Error('Telegram bot token is not configured');
    }
    const bot = createTelegrafBot(token);
    bot.botInfo = buildFallbackBotInfo(token);
    botInstance = bot;
    const prev = getBotState();
    setBotState({
      ...prev,
      status: 'running',
      mode: 'webhook',
      displayName: bot.botInfo.first_name || prev.displayName,
      username: bot.botInfo.username || prev.username,
      lastError: null,
      startedAt: prev.startedAt || new Date().toISOString(),
    });
  } else if (getBotState().mode !== 'webhook') {
    setBotState({ ...getBotState(), mode: 'webhook', status: 'running', lastError: null });
  }
  await botInstance.handleUpdate(update);
  return { handled: true };
}

function stopTelegramBot() {
  manualStopRequested = true;
  clearPollingRetry();
  resetPollingRetryCount();
  if (botInstance) {
    const prev = botInstance;
    botInstance = null;
    try {
      prev.stop('Server shutdown');
    } catch {
      // ignore
    }
  }
  getBotState().status = 'standby';
}

module.exports = {
  getBotStatus,
  getWebhookSecret,
  verifyWebhookSecret,
  handleTelegramWebhookUpdate,
  normalizeTelegrafMessage,
  startTelegramBot,
  stopTelegramBot,
  ingestTelegramMessage,
  handleEditedTelegramMessage,
  downloadAttachment,
  retryPendingAttachments,
  reactHeartToIssues,
  sendToTelegramGroup,
  sendDocumentToTelegramGroup,
};
