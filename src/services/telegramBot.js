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
  getBotStatus,
} = require('./telegramState');
const {
  ipv4Agent,
  callTelegramApiIPv4,
  downloadUrlToBuffer,
  getTelegramFileUrlIPv4,
  downloadAttachment,
  reactHeartToIssues,
  sendToTelegramGroup,
  sendDocumentToTelegramGroup,
} = require('./telegramApi');
const { normalizeTelegrafMessage } = require('./telegramNormalizer');
const { ingestTelegramMessage } = require('./telegramIngestor');
const { handleEditedTelegramMessage } = require('./telegramEditHandler');

let botInstance = null;
let botInitPromise = null;
let pollingRetryTimer = null;
let pollingRetryCount = 0;
let manualStopRequested = false;

function isRecoverablePollingError(errMessage = '') {
  return /\b409\b|Conflict|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|socket hang up|FetchError|network/i.test(
    String(errMessage)
  );
}

function schedulePollingRetry() {
  if (manualStopRequested || pollingRetryTimer || !getActiveBotToken()) {
    return;
  }
  const delays = [6000, 12000, 20000, 30000];
  const delayMs = delays[Math.min(pollingRetryCount, delays.length - 1)];
  pollingRetryCount += 1;

  console.warn(`[TelegramBot] Scheduling polling reconnect in ${Math.round(delayMs / 1000)}s (attempt #${pollingRetryCount})`);
  pollingRetryTimer = setTimeout(() => {
    pollingRetryTimer = null;
    if (!manualStopRequested && getActiveBotToken()) {
      startTelegramBot().catch((err) => {
        console.error('[TelegramBot] Scheduled reconnect failed:', err.message);
      });
    }
  }, delayMs);
  pollingRetryTimer.unref?.();
}

function createTelegrafBot(token) {
  const bot = new Telegraf(token, {
    telegram: { agent: ipv4Agent },
  });

  bot.catch((err) => {
    console.error('[TelegramBot] Unhandled middleware error:', err.message);
    recordBotEvent({
      chatId: '-',
      groupTitle: 'Telegram Bot',
      senderName: 'System',
      hasPhoto: false,
      textPreview: err.message.slice(0, 80),
      outcome: 'error',
      reason: err.message,
    });
  });

  bot.on(['text', 'photo', 'document'], async (ctx) => {
    try {
      pollingRetryCount = 0;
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
      pollingRetryCount = 0;
      const normalized = normalizeTelegrafMessage(ctx, ctx.channelPost);
      if (!normalized) return;
      await ingestTelegramMessage(normalized);
    } catch (err) {
      console.error('[TelegramBot] Error handling channel_post:', err.message);
    }
  });

  bot.on('migrate_to_chat_id', (ctx) => {
    try {
      const oldId = String(ctx.chat?.id || '');
      const newId = ctx.message?.migrate_to_chat_id ? String(ctx.message.migrate_to_chat_id) : '';
      if (oldId && newId) {
        const db = getDb();
        const existingOld = db.prepare('SELECT id FROM telegram_groups WHERE chat_id = ?').get(oldId);
        const existingNew = db.prepare('SELECT id FROM telegram_groups WHERE chat_id = ?').get(newId);
        if (existingOld && !existingNew) {
          db.prepare(
            `UPDATE telegram_groups SET chat_id = ?, group_type = 'supergroup', updated_at = datetime('now') WHERE id = ?`
          ).run(newId, existingOld.id);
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
      await handleEditedTelegramMessage(normalized);
    } catch (err) {
      console.error('[TelegramBot] Error handling edited_message:', err.message);
    }
  });

  bot.on('edited_channel_post', async (ctx) => {
    try {
      const normalized = normalizeTelegrafMessage(ctx, ctx.editedChannelPost);
      if (!normalized) return;
      await handleEditedTelegramMessage(normalized);
    } catch (err) {
      console.error('[TelegramBot] Error handling edited_channel_post:', err.message);
    }
  });

  return bot;
}

/**
 * Start or reload the Telegraf bot. Uses Webhook mode on Render/HTTPS or Polling with 409/network auto-retry.
 */
async function startTelegramBot(overrideToken = null) {
  const work = (async () => {
    manualStopRequested = false;
    if (pollingRetryTimer) {
      clearTimeout(pollingRetryTimer);
      pollingRetryTimer = null;
    }

    if (overrideToken !== null) {
      setSetting('telegram_bot_token', overrideToken.trim());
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

      let hasAvatar = false;
      let avatarPath = null;
      try {
        const photos = await bot.telegram.getUserProfilePhotos(me.id, 0, 1);
        if (photos && photos.total_count > 0 && photos.photos[0] && photos.photos[0].length > 0) {
          const biggest = photos.photos[0][photos.photos[0].length - 1];
          const link = await getTelegramFileUrlIPv4(biggest.file_id);
          const buf = await downloadUrlToBuffer(link);
          if (buf && buf.length > 16) {
            avatarPath = path.join(config.paths.screenshots, 'bot_avatar.jpg');
            fs.writeFileSync(avatarPath, buf);
            hasAvatar = true;
          }
        }
      } catch {
        // ignore if bot has no profile photo or network issue
      }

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
          pollingRetryCount = 0;
          setBotState({
            status: 'running',
            mode: 'webhook',
            webhookUrl: webhookEndpoint,
            displayName: me.first_name || me.username,
            username: me.username,
            hasAvatar,
            avatarPath,
            lastError: null,
            startedAt: new Date().toISOString(),
          });
          console.log(`[TelegramBot] Webhook active at ${webhookEndpoint} (@${me.username})`);
          emitDashboardEvent('bot_status', getBotStatus());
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
        hasAvatar,
        avatarPath,
        lastError: null,
        startedAt: new Date().toISOString(),
      });

      bot.launch({ dropPendingUpdates: false }).catch((err) => {
        if (manualStopRequested || botInstance !== bot) return;
        const st = getBotState();
        st.status = 'error';
        st.lastError = err.message;
        emitDashboardEvent('bot_status', getBotStatus());
        recordBotEvent({
          chatId: '-',
          groupTitle: 'Telegram Polling',
          senderName: 'System',
          hasPhoto: false,
          textPreview: err.message.slice(0, 80),
          outcome: 'error',
          reason: err.message,
        });
        if (isRecoverablePollingError(err.message)) {
          schedulePollingRetry();
        }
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
        schedulePollingRetry();
      }
    }

    emitDashboardEvent('bot_status', getBotStatus());
    return getBotStatus();
  })();

  botInitPromise = work;
  try {
    return await work;
  } finally {
    if (botInitPromise === work) {
      botInitPromise = null;
    }
  }
}

async function handleTelegramWebhookUpdate(update) {
  if (!update || typeof update !== 'object') {
    throw new Error('Invalid Telegram update payload');
  }
  if (!botInstance && botInitPromise) {
    await botInitPromise;
  }
  if (!botInstance) {
    const token = getActiveBotToken();
    if (!token) {
      throw new Error('Telegram bot token is not configured');
    }
    const bot = createTelegrafBot(token);
    try {
      bot.botInfo = await bot.telegram.getMe();
    } catch {
      const botId = Number(token.split(':')[0]) || 0;
      const st = getBotState();
      bot.botInfo = {
        id: botId,
        is_bot: true,
        first_name: st.displayName || 'Bot',
        username: st.username || 'bot',
      };
    }
    botInstance = bot;
    const prev = getBotState();
    setBotState({
      ...prev,
      status: 'running',
      mode: 'webhook',
      displayName: bot.botInfo?.first_name || bot.botInfo?.username || prev.displayName,
      username: bot.botInfo?.username || prev.username,
      lastError: null,
      startedAt: prev.startedAt || new Date().toISOString(),
    });
  }
  await botInstance.handleUpdate(update);
}

function stopTelegramBot() {
  manualStopRequested = true;
  if (pollingRetryTimer) {
    clearTimeout(pollingRetryTimer);
    pollingRetryTimer = null;
  }
  pollingRetryCount = 0;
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
  reactHeartToIssues,
  sendToTelegramGroup,
  sendDocumentToTelegramGroup,
};
