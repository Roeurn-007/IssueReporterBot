const { emitDashboardEvent } = require('./eventBus');
const { getActiveBotToken, recordBotEvent, getBotState, getBotStatus } = require('./telegramState');

let pollingRetryTimer = null;
let pollingRetryCount = 0;

function isRecoverablePollingError(errMessage = '') {
  return /\b409\b|Conflict|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|socket hang up|FetchError|network/i.test(
    String(errMessage)
  );
}

function clearPollingRetry() {
  if (pollingRetryTimer) {
    clearTimeout(pollingRetryTimer);
    pollingRetryTimer = null;
  }
}

function resetPollingRetryCount() {
  pollingRetryCount = 0;
}

function schedulePollingRetry({ isManualStopped, reconnectFn }) {
  if (isManualStopped() || pollingRetryTimer || !getActiveBotToken()) {
    return;
  }
  const delays = [6000, 12000, 20000, 30000];
  const delayMs = delays[Math.min(pollingRetryCount, delays.length - 1)];
  pollingRetryCount += 1;

  console.warn(`[TelegramBot] Scheduling polling reconnect in ${Math.round(delayMs / 1000)}s (attempt #${pollingRetryCount})`);
  pollingRetryTimer = setTimeout(() => {
    pollingRetryTimer = null;
    if (!isManualStopped() && getActiveBotToken()) {
      reconnectFn().catch((err) => {
        console.error('[TelegramBot] Scheduled reconnect failed:', err.message);
      });
    }
  }, delayMs);
  pollingRetryTimer.unref?.();
}

function attachPollingErrorRecovery(bot, { isCurrentBot, isManualStopped, reconnectFn }) {
  bot.launch({
    dropPendingUpdates: false,
    allowedUpdates: ['message', 'edited_message', 'channel_post', 'edited_channel_post'],
  }).catch((err) => {
    if (isManualStopped() || !isCurrentBot()) return;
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
      schedulePollingRetry({ isManualStopped, reconnectFn });
    }
  });
}

module.exports = {
  isRecoverablePollingError,
  clearPollingRetry,
  resetPollingRetryCount,
  schedulePollingRetry,
  attachPollingErrorRecovery,
};
