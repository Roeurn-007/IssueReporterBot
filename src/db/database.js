const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');
const { config, ensureStorageDirs } = require('../config/env');
const { runMigrations, seedDefaults } = require('./migrations');

let dbInstance = null;

/**
 * Initialize and return the singleton SQLite DatabaseSync instance.
 */
function initDatabase(customDbPath = null) {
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

  runMigrations(db);
  seedDefaults(db, config);

  dbInstance = db;
  return db;
}

function getDb() {
  if (!dbInstance) {
    return initDatabase();
  }
  return dbInstance;
}

function closeDb() {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}

/**
 * Execute a callback inside a SQLite transaction.
 */
function withTransaction(fn) {
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn(db);
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

module.exports = {
  initDatabase,
  getDb,
  closeDb,
  withTransaction,
};
