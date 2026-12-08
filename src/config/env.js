const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.resolve(process.cwd(), '.env') });

const rootDir = process.cwd();

function resolveStoragePath(envValue, defaultRelative) {
  const target = envValue && envValue.trim() ? envValue.trim() : defaultRelative;
  return path.isAbsolute(target) ? target : path.resolve(rootDir, target);
}

function cleanEnv(val) {
  if (!val) return '';
  return String(val).trim().replace(/^(['"])(.*)\1$/, '$2').trim();
}

function resolveWebhookUrl() {
  if (cleanEnv(process.env.TELEGRAM_USE_POLLING) === 'true') {
    return '';
  }
  const explicit = cleanEnv(process.env.TELEGRAM_WEBHOOK_URL);
  if (explicit) return explicit.replace(/\/+$/, '');
  const renderUrl = cleanEnv(process.env.RENDER_EXTERNAL_URL);
  if ((process.env.NODE_ENV || 'development') === 'production' && /^https:\/\//i.test(renderUrl)) {
    return renderUrl.replace(/\/+$/, '');
  }
  return '';
}

const config = {
  port: Number(process.env.PORT || 3000),
  nodeEnv: process.env.NODE_ENV || 'development',
  appSecret: cleanEnv(process.env.APP_SECRET) || 'dev-secret-change-in-production',
  defaultAdmin: {
    username: cleanEnv(process.env.ADMIN_USERNAME) || 'admin',
    password: cleanEnv(process.env.ADMIN_PASSWORD) || 'ChangeMe123!',
    displayName: cleanEnv(process.env.ADMIN_DISPLAY_NAME) || 'Roeurn Rors',
  },
  telegramBotToken: cleanEnv(process.env.TELEGRAM_BOT_TOKEN),
  telegramWebhookUrl: resolveWebhookUrl(),
  telegramUsePolling: cleanEnv(process.env.TELEGRAM_USE_POLLING) === 'true',
  telegramAuthorizedGroupId: cleanEnv(process.env.TELEGRAM_AUTHORIZED_GROUP_ID),
  telegramAuthorizedGroupName: cleanEnv(process.env.TELEGRAM_AUTHORIZED_GROUP_NAME) || 'ERP Support',
  databaseUrl: cleanEnv(process.env.DATABASE_URL),
  supabaseUrl: cleanEnv(process.env.SUPABASE_URL).replace(/\/+$/, ''),
  supabaseSecretKey: cleanEnv(process.env.SUPABASE_SECRET_KEY) || cleanEnv(process.env.SUPABASE_SERVICE_ROLE_KEY),
  supabaseStorageBucket: cleanEnv(process.env.SUPABASE_STORAGE_BUCKET) || 'issue-attachments',
  defaultTimezone: cleanEnv(process.env.DEFAULT_TIMEZONE) || 'Asia/Phnom_Penh',
  defaultExportTime: cleanEnv(process.env.DEFAULT_EXPORT_TIME) || '14:30',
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
