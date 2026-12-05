const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.resolve(process.cwd(), '.env') });

const rootDir = process.cwd();

function resolveStoragePath(envValue, defaultRelative) {
  const target = envValue && envValue.trim() ? envValue.trim() : defaultRelative;
  return path.isAbsolute(target) ? target : path.resolve(rootDir, target);
}

const config = {
  port: Number(process.env.PORT || 3000),
  nodeEnv: process.env.NODE_ENV || 'development',
  appSecret: process.env.APP_SECRET || 'dev-secret-change-in-production',
  defaultAdmin: {
    username: process.env.ADMIN_USERNAME || 'admin',
    password: process.env.ADMIN_PASSWORD || 'ChangeMe123!',
    displayName: process.env.ADMIN_DISPLAY_NAME || 'Roeurn Rors',
  },
  telegramBotToken: (process.env.TELEGRAM_BOT_TOKEN || '').trim(),
  telegramWebhookUrl: (process.env.TELEGRAM_WEBHOOK_URL || '').trim(),
  telegramAuthorizedGroupId: (process.env.TELEGRAM_AUTHORIZED_GROUP_ID || '').trim(),
  telegramAuthorizedGroupName: (process.env.TELEGRAM_AUTHORIZED_GROUP_NAME || 'ERP Support').trim(),
  defaultTimezone: process.env.DEFAULT_TIMEZONE || 'Asia/Phnom_Penh',
  defaultExportTime: process.env.DEFAULT_EXPORT_TIME || '14:30',
  paths: {
    root: rootDir,
    db: resolveStoragePath(process.env.DB_PATH, './storage/database.sqlite'),
    screenshots: resolveStoragePath(process.env.SCREENSHOTS_DIR, './storage/screenshots'),
    exports: resolveStoragePath(process.env.EXPORTS_DIR, './storage/exports'),
    backups: resolveStoragePath(process.env.BACKUPS_DIR, './storage/backups'),
  },
};

function ensureStorageDirs() {
  const dirs = [
    path.dirname(config.paths.db),
    config.paths.screenshots,
    config.paths.exports,
    config.paths.backups,
  ];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
}

module.exports = {
  config,
  ensureStorageDirs,
};
