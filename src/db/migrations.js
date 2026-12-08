const { hashPassword } = require('../utils/security');

const DEFAULT_ERP_KEYWORDS = [];

const SQLITE_MIGRATIONS = [
  {
    version: 1,
    name: 'initial_schema',
    up: `
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS admins (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'admin',
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS telegram_groups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        group_type TEXT NOT NULL DEFAULT 'group',
        is_enabled INTEGER NOT NULL DEFAULT 1,
        connection_status TEXT NOT NULL DEFAULT 'pending',
        last_message_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS daily_reports (
        reporting_date TEXT PRIMARY KEY,
        preferred_export_time TEXT NOT NULL DEFAULT '14:30',
        last_message_at TEXT,
        last_exported_at TEXT,
        has_updates_after_export INTEGER NOT NULL DEFAULT 0,
        notes TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS issues (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        issue_code TEXT NOT NULL UNIQUE,
        reporting_date TEXT NOT NULL,
        title TEXT NOT NULL,
        group_id TEXT,
        group_name TEXT NOT NULL DEFAULT '',
        reported_by TEXT NOT NULL DEFAULT '',
        reported_by_username TEXT,
        reported_by_telegram_id TEXT,
        affected_user TEXT,
        reason TEXT NOT NULL DEFAULT '',
        request_date TEXT NOT NULL,
        request_time TEXT NOT NULL,
        so_reference TEXT,
        assigned_person TEXT,
        status TEXT NOT NULL DEFAULT 'New' CHECK (status IN ('New', 'Pending', 'In Progress', 'Fixed', 'Closed')),
        fix_description TEXT,
        fixed_date TEXT,
        fixed_time TEXT,
        original_message TEXT NOT NULL DEFAULT '',
        telegram_message_link TEXT,
        review_status TEXT NOT NULL DEFAULT 'Pending Review' CHECK (review_status IN ('Pending Review', 'Approved', 'Rejected', 'Duplicate')),
        duplicate_of_issue_id INTEGER REFERENCES issues(id),
        needs_link_review INTEGER NOT NULL DEFAULT 0,
        is_forwarded INTEGER NOT NULL DEFAULT 0,
        unverified_fields TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (reporting_date) REFERENCES daily_reports(reporting_date)
      );

      CREATE INDEX IF NOT EXISTS idx_issues_reporting_date ON issues(reporting_date);
      CREATE INDEX IF NOT EXISTS idx_issues_status ON issues(status);
      CREATE INDEX IF NOT EXISTS idx_issues_review_status ON issues(review_status);
      CREATE INDEX IF NOT EXISTS idx_issues_so_reference ON issues(so_reference);

      CREATE TABLE IF NOT EXISTS telegram_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        message_id INTEGER NOT NULL,
        reply_to_message_id INTEGER,
        media_group_id TEXT,
        sender_id TEXT,
        sender_name TEXT,
        sender_username TEXT,
        message_text TEXT,
        original_date_utc TEXT NOT NULL,
        reporting_date TEXT NOT NULL,
        is_forwarded INTEGER NOT NULL DEFAULT 0,
        forwarded_from_name TEXT,
        forwarded_from_chat TEXT,
        forwarded_original_date_utc TEXT,
        forwarded_at_utc TEXT,
        issue_id INTEGER REFERENCES issues(id),
        message_role TEXT NOT NULL DEFAULT 'issue' CHECK (message_role IN ('issue', 'update', 'media', 'unlinked')),
        raw_payload TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(chat_id, message_id)
      );

      CREATE INDEX IF NOT EXISTS idx_tg_msg_reporting_date ON telegram_messages(reporting_date);
      CREATE INDEX IF NOT EXISTS idx_tg_msg_media_group ON telegram_messages(chat_id, media_group_id);
      CREATE INDEX IF NOT EXISTS idx_tg_msg_issue_id ON telegram_messages(issue_id);

      CREATE TABLE IF NOT EXISTS issue_attachments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        issue_id INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        telegram_message_id INTEGER REFERENCES telegram_messages(id) ON DELETE SET NULL,
        telegram_file_id TEXT,
        telegram_file_unique_id TEXT,
        file_name TEXT,
        file_path TEXT,
        mime_type TEXT,
        file_size INTEGER,
        download_status TEXT NOT NULL DEFAULT 'pending' CHECK (download_status IN ('pending', 'downloaded', 'failed')),
        retry_count INTEGER NOT NULL DEFAULT 0,
        error_message TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_attachments_issue_id ON issue_attachments(issue_id);

      CREATE TABLE IF NOT EXISTS issue_updates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        issue_id INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        telegram_message_id INTEGER REFERENCES telegram_messages(id) ON DELETE SET NULL,
        update_type TEXT NOT NULL,
        summary TEXT NOT NULL,
        previous_value TEXT,
        new_value TEXT,
        updated_by TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_updates_issue_id ON issue_updates(issue_id);

      CREATE TABLE IF NOT EXISTS export_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        reporting_date TEXT NOT NULL REFERENCES daily_reports(reporting_date),
        version INTEGER NOT NULL,
        format TEXT NOT NULL DEFAULT 'docx' CHECK (format IN ('docx', 'xlsx')),
        export_type TEXT NOT NULL DEFAULT 'table_only',
        filename TEXT NOT NULL,
        file_path TEXT NOT NULL,
        include_screenshots INTEGER NOT NULL DEFAULT 0,
        issue_count INTEGER NOT NULL DEFAULT 0,
        included_issue_ids TEXT NOT NULL DEFAULT '[]',
        exported_by TEXT NOT NULL,
        is_outdated INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_export_history_date ON export_history(reporting_date);
    `,
  },
  {
    version: 2,
    name: 'allow_pdf_export_format',
    up: `
      CREATE TABLE export_history_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        reporting_date TEXT NOT NULL REFERENCES daily_reports(reporting_date),
        version INTEGER NOT NULL,
        format TEXT NOT NULL DEFAULT 'docx' CHECK (format IN ('docx', 'xlsx', 'pdf')),
        export_type TEXT NOT NULL DEFAULT 'table_only',
        filename TEXT NOT NULL,
        file_path TEXT NOT NULL,
        include_screenshots INTEGER NOT NULL DEFAULT 0,
        issue_count INTEGER NOT NULL DEFAULT 0,
        included_issue_ids TEXT NOT NULL DEFAULT '[]',
        exported_by TEXT NOT NULL,
        is_outdated INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO export_history_new SELECT * FROM export_history;
      DROP TABLE export_history;
      ALTER TABLE export_history_new RENAME TO export_history;
      CREATE INDEX IF NOT EXISTS idx_export_history_date ON export_history(reporting_date);
    `,
  },
];

const PG_MIGRATIONS = [
  {
    version: 1,
    name: 'initial_schema_pg',
    up: `
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL DEFAULT TO_CHAR(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
      );

      CREATE TABLE IF NOT EXISTS admins (
        id SERIAL PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'admin',
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT TO_CHAR(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
        updated_at TEXT NOT NULL DEFAULT TO_CHAR(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT TO_CHAR(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
      );

      CREATE TABLE IF NOT EXISTS telegram_groups (
        id SERIAL PRIMARY KEY,
        chat_id TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        group_type TEXT NOT NULL DEFAULT 'group',
        is_enabled INTEGER NOT NULL DEFAULT 1,
        connection_status TEXT NOT NULL DEFAULT 'pending',
        last_message_at TEXT,
        created_at TEXT NOT NULL DEFAULT TO_CHAR(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
        updated_at TEXT NOT NULL DEFAULT TO_CHAR(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
      );

      CREATE TABLE IF NOT EXISTS daily_reports (
        reporting_date TEXT PRIMARY KEY,
        preferred_export_time TEXT NOT NULL DEFAULT '14:30',
        last_message_at TEXT,
        last_exported_at TEXT,
        has_updates_after_export INTEGER NOT NULL DEFAULT 0,
        notes TEXT,
        created_at TEXT NOT NULL DEFAULT TO_CHAR(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
        updated_at TEXT NOT NULL DEFAULT TO_CHAR(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
      );

      CREATE TABLE IF NOT EXISTS issues (
        id SERIAL PRIMARY KEY,
        issue_code TEXT NOT NULL UNIQUE,
        reporting_date TEXT NOT NULL REFERENCES daily_reports(reporting_date),
        title TEXT NOT NULL,
        group_id TEXT,
        group_name TEXT NOT NULL DEFAULT '',
        reported_by TEXT NOT NULL DEFAULT '',
        reported_by_username TEXT,
        reported_by_telegram_id TEXT,
        affected_user TEXT,
        reason TEXT NOT NULL DEFAULT '',
        request_date TEXT NOT NULL,
        request_time TEXT NOT NULL,
        so_reference TEXT,
        assigned_person TEXT,
        status TEXT NOT NULL DEFAULT 'New' CHECK (status IN ('New', 'Pending', 'In Progress', 'Fixed', 'Closed')),
        fix_description TEXT,
        fixed_date TEXT,
        fixed_time TEXT,
        original_message TEXT NOT NULL DEFAULT '',
        telegram_message_link TEXT,
        review_status TEXT NOT NULL DEFAULT 'Pending Review' CHECK (review_status IN ('Pending Review', 'Approved', 'Rejected', 'Duplicate')),
        duplicate_of_issue_id INTEGER REFERENCES issues(id),
        needs_link_review INTEGER NOT NULL DEFAULT 0,
        is_forwarded INTEGER NOT NULL DEFAULT 0,
        unverified_fields TEXT,
        created_at TEXT NOT NULL DEFAULT TO_CHAR(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
        updated_at TEXT NOT NULL DEFAULT TO_CHAR(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
      );

      CREATE INDEX IF NOT EXISTS idx_issues_reporting_date ON issues(reporting_date);
      CREATE INDEX IF NOT EXISTS idx_issues_status ON issues(status);
      CREATE INDEX IF NOT EXISTS idx_issues_review_status ON issues(review_status);
      CREATE INDEX IF NOT EXISTS idx_issues_so_reference ON issues(so_reference);

      CREATE TABLE IF NOT EXISTS telegram_messages (
        id SERIAL PRIMARY KEY,
        chat_id TEXT NOT NULL,
        message_id BIGINT NOT NULL,
        reply_to_message_id BIGINT,
        media_group_id TEXT,
        sender_id TEXT,
        sender_name TEXT,
        sender_username TEXT,
        message_text TEXT,
        original_date_utc TEXT NOT NULL,
        reporting_date TEXT NOT NULL,
        is_forwarded INTEGER NOT NULL DEFAULT 0,
        forwarded_from_name TEXT,
        forwarded_from_chat TEXT,
        forwarded_original_date_utc TEXT,
        forwarded_at_utc TEXT,
        issue_id INTEGER REFERENCES issues(id),
        message_role TEXT NOT NULL DEFAULT 'issue' CHECK (message_role IN ('issue', 'update', 'media', 'unlinked')),
        raw_payload TEXT,
        created_at TEXT NOT NULL DEFAULT TO_CHAR(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
        UNIQUE(chat_id, message_id)
      );

      CREATE INDEX IF NOT EXISTS idx_tg_msg_reporting_date ON telegram_messages(reporting_date);
      CREATE INDEX IF NOT EXISTS idx_tg_msg_media_group ON telegram_messages(chat_id, media_group_id);
      CREATE INDEX IF NOT EXISTS idx_tg_msg_issue_id ON telegram_messages(issue_id);

      CREATE TABLE IF NOT EXISTS issue_attachments (
        id SERIAL PRIMARY KEY,
        issue_id INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        telegram_message_id INTEGER REFERENCES telegram_messages(id) ON DELETE SET NULL,
        telegram_file_id TEXT,
        telegram_file_unique_id TEXT,
        file_name TEXT,
        file_path TEXT,
        mime_type TEXT,
        file_size BIGINT,
        download_status TEXT NOT NULL DEFAULT 'pending' CHECK (download_status IN ('pending', 'downloaded', 'failed')),
        retry_count INTEGER NOT NULL DEFAULT 0,
        error_message TEXT,
        created_at TEXT NOT NULL DEFAULT TO_CHAR(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
        updated_at TEXT NOT NULL DEFAULT TO_CHAR(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
      );

      CREATE INDEX IF NOT EXISTS idx_attachments_issue_id ON issue_attachments(issue_id);

      CREATE TABLE IF NOT EXISTS issue_updates (
        id SERIAL PRIMARY KEY,
        issue_id INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        telegram_message_id INTEGER REFERENCES telegram_messages(id) ON DELETE SET NULL,
        update_type TEXT NOT NULL,
        summary TEXT NOT NULL,
        previous_value TEXT,
        new_value TEXT,
        updated_by TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT TO_CHAR(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
      );

      CREATE INDEX IF NOT EXISTS idx_updates_issue_id ON issue_updates(issue_id);

      CREATE TABLE IF NOT EXISTS export_history (
        id SERIAL PRIMARY KEY,
        reporting_date TEXT NOT NULL REFERENCES daily_reports(reporting_date),
        version INTEGER NOT NULL,
        format TEXT NOT NULL DEFAULT 'docx' CHECK (format IN ('docx', 'xlsx', 'pdf')),
        export_type TEXT NOT NULL DEFAULT 'table_only',
        filename TEXT NOT NULL,
        file_path TEXT NOT NULL,
        include_screenshots INTEGER NOT NULL DEFAULT 0,
        issue_count INTEGER NOT NULL DEFAULT 0,
        included_issue_ids TEXT NOT NULL DEFAULT '[]',
        exported_by TEXT NOT NULL,
        is_outdated INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT TO_CHAR(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
      );

      CREATE INDEX IF NOT EXISTS idx_export_history_date ON export_history(reporting_date);
    `,
  },
];

async function runMigrations(db) {
  const isPg = db.dialect === 'postgres';
  const defaultTime = isPg
    ? "TO_CHAR(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')"
    : "(datetime('now'))";

  await db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT ${defaultTime}
    );
  `);

  const appliedRows = await db.all('SELECT version FROM schema_migrations');
  const applied = new Set(appliedRows.map((r) => Number(r.version)));
  const migrations = isPg ? PG_MIGRATIONS : SQLITE_MIGRATIONS;

  for (const m of migrations) {
    if (!applied.has(m.version)) {
      if (isPg) {
        const client = await db.raw.connect();
        try {
          await client.query('BEGIN');
          await client.query(m.up);
          await client.query('INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', [m.version, m.name]);
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        } finally {
          client.release();
        }
      } else {
        db.raw.exec('BEGIN IMMEDIATE');
        try {
          db.raw.exec(m.up);
          db.raw.prepare('INSERT INTO schema_migrations (version, name) VALUES (?, ?)').run(m.version, m.name);
          db.raw.exec('COMMIT');
        } catch (err) {
          db.raw.exec('ROLLBACK');
          throw err;
        }
      }
    }
  }
}

async function seedDefaults(db, config) {
  const adminRow = await db.get('SELECT COUNT(*) as cnt FROM admins');
  if (Number(adminRow?.cnt || 0) === 0) {
    await db.run(
      'INSERT INTO admins (username, password_hash, display_name, role) VALUES (?, ?, ?, ?)',
      config.defaultAdmin.username,
      hashPassword(config.defaultAdmin.password),
      config.defaultAdmin.displayName,
      'admin'
    );
  }

  const defaultSettings = {
    timezone: config.defaultTimezone || 'Asia/Phnom_Penh',
    preferred_export_time: config.defaultExportTime || '14:30',
    collection_end_time: '23:59',
    collection_days: 'mon_fri',
    collection_enabled: 'true',
    auto_approve_collected: 'false',
    react_on_collect: 'on_approve',
    require_image_for_issue: 'true',
    auto_export_enabled: 'true',
    auto_send_to_group: 'true',
    auto_reminder_enabled: 'false',
    post_export_collection_mode: 'today',
    report_title: 'ISSUE REPORT TRACKER',
    erp_keywords: JSON.stringify(DEFAULT_ERP_KEYWORDS),
  };

  for (const [k, v] of Object.entries(defaultSettings)) {
    await db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING', k, v);
  }

  if (
    config.telegramAuthorizedGroupId &&
    config.telegramAuthorizedGroupId !== 'xxx' &&
    config.telegramAuthorizedGroupId !== '-100xxxxxxxxxx'
  ) {
    const groupIds = String(config.telegramAuthorizedGroupId)
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s && s !== 'xxx' && s !== '-100xxxxxxxxxx');
    const groupNames = String(config.telegramAuthorizedGroupName || 'ERP Support')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    for (let idx = 0; idx < groupIds.length; idx += 1) {
      const gid = groupIds[idx];
      const title = groupNames[idx] || groupNames[0] || `Group ${gid}`;
      await db.run(
        `INSERT INTO telegram_groups (chat_id, title, group_type, is_enabled, connection_status)
         VALUES (?, ?, 'supergroup', 1, 'authorized')
         ON CONFLICT (chat_id) DO NOTHING`,
        gid,
        title
      );
    }
  }
}

module.exports = {
  runMigrations,
  seedDefaults,
  DEFAULT_ERP_KEYWORDS,
};
