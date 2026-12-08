const crypto = require('crypto');
const { config } = require('../config/env');
const { getSettingSync } = require('./dailyReportService');
const { emitDashboardEvent } = require('./eventBus');

const recentBotEvents = [];

let botState = {
  status: 'standby', // 'standby' | 'running' | 'error'
  mode: null, // 'webhook' | 'polling' | null
  webhookUrl: null,
  displayName: null,
  username: null,
  hasAvatar: false,
  avatarPath: null,
  lastError: null,
  startedAt: null,
};

function getActiveBotToken() {
  const dbToken = getSettingSync('telegram_bot_token', '');
  return (dbToken || config.telegramBotToken || '').trim();
}

function getWebhookBaseUrl() {
  if (process.env.TELEGRAM_USE_POLLING === 'true' || config.telegramUsePolling) {
    return '';
  }
  const explicit = (process.env.TELEGRAM_WEBHOOK_URL || config.telegramWebhookUrl || '').trim().replace(/\/+$/, '');
  if (/^https:\/\//i.test(explicit)) {
    return explicit;
  }
  const isProd = (process.env.NODE_ENV || config.nodeEnv) === 'production';
  const renderUrl = (process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
  if (isProd && /^https:\/\//i.test(renderUrl)) {
    return renderUrl;
  }
  return '';
}

function getWebhookSecret(token = getActiveBotToken()) {
  if (!token) return '';
  return crypto
    .createHmac('sha256', config.appSecret || 'telegram-webhook-secret')
    .update(String(token))
    .digest('base64url')
    .slice(0, 48);
}

function verifyWebhookSecret(providedSecret) {
  const expected = getWebhookSecret();
  if (!expected || typeof providedSecret !== 'string' || !providedSecret) {
    return false;
  }
  const a = Buffer.from(providedSecret, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function recordBotEvent(entry) {
  const item = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: new Date().toISOString(),
    ...entry,
  };
  recentBotEvents.unshift(item);
  if (recentBotEvents.length > 25) {
    recentBotEvents.length = 25;
  }
  emitDashboardEvent('bot_activity', item);
  return item;
}

function getBotState() {
  return botState;
}

function setBotState(next) {
  botState = next;
  return botState;
}

const processedWebhookUpdates = new Set();

function markAndCheckWebhookUpdateProcessed(updateId) {
  if (updateId === undefined || updateId === null) return false;
  const key = String(updateId);
  if (processedWebhookUpdates.has(key)) return true;
  processedWebhookUpdates.add(key);
  if (processedWebhookUpdates.size > 300) {
    const oldest = processedWebhookUpdates.values().next().value;
    processedWebhookUpdates.delete(oldest);
  }
  return false;
}

function buildFallbackBotInfo(token) {
  const botId = Number(String(token).split(':')[0]) || 0;
  return {
    id: botId,
    is_bot: true,
    first_name: botState.displayName || 'Bot',
    username: botState.username || 'bot',
  };
}

function getBotStatus() {
  return {
    ...botState,
    tokenConfigured: Boolean(getActiveBotToken()),
    recentEvents: recentBotEvents.slice(0, 15),
  };
}

module.exports = {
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
};
