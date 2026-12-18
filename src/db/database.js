const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');
const { config, ensureStorageDirs } = require('../config/env');
const { runMigrations, seedDefaults } = require('./migrations');

let sqliteInstance = null;
let dbAdapter = null;
let sqliteTxChain = Promise.resolve();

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

/**
 * Initialize and return the local SQLite database adapter.
 */
async function initDatabase(customDbPath = null) {
  ensureStorageDirs();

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
  if (sqliteInstance) {
    sqliteInstance.close();
    sqliteInstance = null;
    dbAdapter = null;
  }
}

/**
 * Execute an async callback inside a serialized SQLite transaction.
 */
async function withTransaction(fn) {
  const db = getDb();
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
};
