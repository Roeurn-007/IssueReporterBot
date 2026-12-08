const { DatabaseSync } = require('node:sqlite');
const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');
const { config, ensureStorageDirs } = require('../config/env');
const { runMigrations, seedDefaults } = require('./migrations');

let sqliteInstance = null;
let pgPool = null;
let dbAdapter = null;
let sqliteTxChain = Promise.resolve();

const TABLES_WITH_ID = new Set([
  'admins',
  'telegram_groups',
  'issues',
  'telegram_messages',
  'issue_attachments',
  'issue_updates',
  'export_history',
]);

function convertSqlForPg(sql, { returningId = false } = {}) {
  let out = '';
  let paramIdx = 0;
  let inSingleQuote = false;

  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === "'") {
      out += ch;
      if (inSingleQuote && sql[i + 1] === "'") {
        out += "'";
        i += 1;
      } else {
        inSingleQuote = !inSingleQuote;
      }
    } else if (ch === '?' && !inSingleQuote) {
      paramIdx += 1;
      out += `$${paramIdx}`;
    } else {
      out += ch;
    }
  }

  out = out.replace(/datetime\s*\(\s*'now'\s*\)/gi, "TO_CHAR(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')");

  if (returningId && !/\bRETURNING\b/i.test(out)) {
    const insertMatch = out.match(/^\s*INSERT\s+INTO\s+([a-zA-Z_][a-zA-Z0-9_]*)\b/i);
    if (insertMatch && TABLES_WITH_ID.has(insertMatch[1].toLowerCase())) {
      out = `${out.replace(/;\s*$/, '')} RETURNING id`;
    }
  }

  return out;
}

function createSqliteAdapter(sqliteDb) {
  return {
    dialect: 'sqlite',
    raw: sqliteDb,
    async get(sql, ...params) {
      return sqliteDb.prepare(sql).get(...params);
    },
    async all(sql, ...params) {
      return sqliteDb.prepare(sql).all(...params);
    },
    async run(sql, ...params) {
      const res = sqliteDb.prepare(sql).run(...params);
      return {
        lastInsertRowid: res?.lastInsertRowid != null ? Number(res.lastInsertRowid) : null,
        changes: Number(res?.changes || 0),
      };
    },
    async exec(sql) {
      sqliteDb.exec(sql);
    },
  };
}

function createPgAdapter(queryable) {
  return {
    dialect: 'postgres',
    raw: queryable,
    async get(sql, ...params) {
      const pgSql = convertSqlForPg(sql);
      const res = await queryable.query(pgSql, params);
      return res.rows[0];
    },
    async all(sql, ...params) {
      const pgSql = convertSqlForPg(sql);
      const res = await queryable.query(pgSql, params);
      return res.rows;
    },
    async run(sql, ...params) {
      const pgSql = convertSqlForPg(sql, { returningId: true });
      const res = await queryable.query(pgSql, params);
      return {
        lastInsertRowid: res.rows?.[0]?.id != null ? Number(res.rows[0].id) : null,
        changes: Number(res.rowCount || 0),
      };
    },
    async exec(sql) {
      await queryable.query(sql);
    },
  };
}

function isPostgres() {
  return Boolean(pgPool);
}

/**
 * Initialize and return the database adapter (PostgreSQL if DATABASE_URL is set, otherwise SQLite).
 */
async function initDatabase(customDbPath = null) {
  ensureStorageDirs();
  const databaseUrl = process.env.DATABASE_URL !== undefined
    ? String(process.env.DATABASE_URL).trim()
    : config.databaseUrl;

  if (databaseUrl && !customDbPath) {
    const pool = new Pool({
      connectionString: databaseUrl,
      ssl: { rejectUnauthorized: false },
      max: 10,
      idleTimeoutMillis: 20000,
      connectionTimeoutMillis: 15000,
      keepAlive: true,
    });
    pool.on('error', (err) => {
      console.error('[PG Pool] Idle client error (recovered automatically):', err.message);
    });
    const adapter = createPgAdapter(pool);
    await runMigrations(adapter);
    await seedDefaults(adapter, config);

    pgPool = pool;
    dbAdapter = adapter;
    return adapter;
  }

  const dbPath = customDbPath || config.paths.db;
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');

  const adapter = createSqliteAdapter(db);
  await runMigrations(adapter);
  await seedDefaults(adapter, config);

  sqliteInstance = db;
  dbAdapter = adapter;
  return adapter;
}

function getDb() {
  if (!dbAdapter) {
    throw new Error('Database not initialized. Call await initDatabase() first.');
  }
  return dbAdapter;
}

async function closeDb() {
  if (pgPool) {
    const p = pgPool;
    pgPool = null;
    dbAdapter = null;
    await p.end();
  }
  if (sqliteInstance) {
    sqliteInstance.close();
    sqliteInstance = null;
    dbAdapter = null;
  }
}

/**
 * Execute an async callback inside a database transaction (serialized on SQLite, client-scoped on Postgres).
 */
async function withTransaction(fn) {
  const db = getDb();
  if (db.dialect === 'postgres') {
    const client = await pgPool.connect();
    try {
      await client.query('BEGIN');
      const tx = createPgAdapter(client);
      const result = await fn(tx);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  const runTx = sqliteTxChain.catch(() => {}).then(async () => {
    db.raw.exec('BEGIN IMMEDIATE');
    try {
      const result = await fn(db);
      db.raw.exec('COMMIT');
      return result;
    } catch (err) {
      db.raw.exec('ROLLBACK');
      throw err;
    }
  });
  sqliteTxChain = runTx.catch(() => {});
  return runTx;
}

module.exports = {
  initDatabase,
  getDb,
  closeDb,
  withTransaction,
  isPostgres,
};
