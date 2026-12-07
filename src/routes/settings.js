const express = require('express');
const fs = require('fs');
const path = require('path');
const { config } = require('../config/env');
const { getDb, closeDb, initDatabase } = require('../db/database');
const { requireAuth } = require('../middleware/auth');
const { getSetting, setSetting, getTimezone } = require('../services/dailyReportService');
const { checkAndRunAutoExport } = require('../services/autoExportScheduler');
const { getTodayReportingDate } = require('../utils/timezone');
const { emitDashboardEvent } = require('../services/eventBus');
const { safeResolveWithin } = require('../utils/security');

const router = express.Router();
router.use(requireAuth);

router.get('/', (req, res) => {
  const db = getDb();
  const rows = db.prepare(`SELECT key, value FROM settings WHERE key != 'telegram_bot_token'`).all();
  const map = {};
  for (const r of rows) {
    map[r.key] = r.value;
  }
  if (map.erp_keywords) {
    try {
      map.erp_keywords = JSON.parse(map.erp_keywords);
    } catch {
      map.erp_keywords = [];
    }
  }
  res.json({ settings: map });
});

router.put('/', (req, res) => {
  const allowedKeys = [
    'timezone',
    'preferred_export_time',
    'collection_end_time',
    'collection_days',
    'collection_enabled',
    'auto_approve_collected',
    'react_on_collect',
    'require_image_for_issue',
    'auto_export_enabled',
    'auto_send_to_group',
    'auto_reminder_enabled',
    'report_title',
    'erp_keywords',
  ];

  const body = req.body || {};
  const prev = {
    preferred_export_time: getSetting('preferred_export_time', ''),
    auto_export_enabled: getSetting('auto_export_enabled', 'false'),
    auto_send_to_group: getSetting('auto_send_to_group', 'true'),
    collection_days: getSetting('collection_days', 'everyday'),
    timezone: getSetting('timezone', 'Asia/Phnom_Penh'),
  };

  for (const key of allowedKeys) {
    if (Object.prototype.hasOwnProperty.call(body, key)) {
      const val =
        key === 'erp_keywords' && Array.isArray(body[key])
          ? JSON.stringify(body[key])
          : String(body[key]);
      setSetting(key, val);
    }
  }

  // Keep today's daily_reports row in sync if preferred_export_time changed
  if (body.preferred_export_time && String(body.preferred_export_time) !== prev.preferred_export_time) {
    const tz = getTimezone();
    const today = getTodayReportingDate(tz);
    getDb()
      .prepare(`UPDATE daily_reports SET preferred_export_time = ?, updated_at = datetime('now') WHERE reporting_date = ?`)
      .run(String(body.preferred_export_time), today);
  }

  // Reset daily auto-export lock if any schedule/delivery setting changed
  const scheduleChanged =
    (body.preferred_export_time !== undefined && String(body.preferred_export_time) !== prev.preferred_export_time) ||
    (body.auto_export_enabled !== undefined && String(body.auto_export_enabled) !== prev.auto_export_enabled) ||
    (body.auto_send_to_group !== undefined && String(body.auto_send_to_group) !== prev.auto_send_to_group) ||
    (body.collection_days !== undefined && String(body.collection_days) !== prev.collection_days) ||
    (body.timezone !== undefined && String(body.timezone) !== prev.timezone);

  if (scheduleChanged) {
    setSetting('last_auto_exported_date', '');
    if (getSetting('auto_export_enabled', 'false') === 'true') {
      checkAndRunAutoExport().catch((err) => {
        console.error('[Settings] Immediate auto-export check error:', err.message);
      });
    }
  }

  emitDashboardEvent('settings_updated', { scheduleChanged });
  res.json({ saved: true });
});

router.get('/backups', (req, res) => {
  const files = fs.existsSync(config.paths.backups)
    ? fs
        .readdirSync(config.paths.backups)
        .filter((f) => f.endsWith('.sqlite'))
        .map((f) => {
          const stat = fs.statSync(path.join(config.paths.backups, f));
          return {
            filename: f,
            size: stat.size,
            createdAt: stat.mtime.toISOString(),
          };
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    : [];
  res.json({ backups: files });
});

router.post('/backups', (req, res) => {
  const db = getDb();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `backup_${stamp}.sqlite`;
  const dest = path.join(config.paths.backups, filename);
  // Flush WAL into main DB file safely using VACUUM INTO
  db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
  const stat = fs.statSync(dest);
  res.status(201).json({
    backup: {
      filename,
      size: stat.size,
      createdAt: stat.mtime.toISOString(),
    },
  });
});

router.get('/backups/:filename/download', (req, res) => {
  try {
    const resolved = safeResolveWithin(config.paths.backups, req.params.filename);
    if (!fs.existsSync(resolved)) {
      return res.status(404).json({ error: 'Backup not found' });
    }
    res.download(resolved, path.basename(resolved));
  } catch {
    res.status(403).json({ error: 'Invalid backup filename' });
  }
});

router.post('/backups/:filename/restore', (req, res) => {
  try {
    const resolved = safeResolveWithin(config.paths.backups, req.params.filename);
    if (!fs.existsSync(resolved)) {
      return res.status(404).json({ error: 'Backup not found' });
    }

    // Create a safety backup before overwriting
    const db = getDb();
    const safetyStamp = new Date().toISOString().replace(/[:.]/g, '-');
    const safetyPath = path.join(config.paths.backups, `pre_restore_${safetyStamp}.sqlite`);
    db.exec(`VACUUM INTO '${safetyPath.replace(/'/g, "''")}'`);

    closeDb();
    for (const suffix of ['-wal', '-shm']) {
      const walPath = `${config.paths.db}${suffix}`;
      if (fs.existsSync(walPath)) fs.unlinkSync(walPath);
    }
    fs.copyFileSync(resolved, config.paths.db);
    initDatabase();

    res.json({ restored: true, filename: path.basename(resolved) });
  } catch (err) {
    try {
      initDatabase();
    } catch {
      // ignore
    }
    res.status(500).json({ error: err.message || 'Restore failed' });
  }
});

router.delete('/backups/:filename', (req, res) => {
  try {
    const resolved = safeResolveWithin(config.paths.backups, req.params.filename);
    if (!fs.existsSync(resolved)) {
      return res.status(404).json({ error: 'Backup not found' });
    }
    fs.unlinkSync(resolved);
    res.json({ deleted: true });
  } catch {
    res.status(403).json({ error: 'Invalid backup filename' });
  }
});

module.exports = router;
