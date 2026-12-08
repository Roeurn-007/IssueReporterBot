const express = require('express');
const fs = require('fs');
const path = require('path');
const { config } = require('../config/env');
const { getDb, closeDb, initDatabase, isPostgres } = require('../db/database');
const { requireAuth } = require('../middleware/auth');
const { getSetting, setSetting, getTimezone, loadSettingsCache, ensureDailyReport } = require('../services/dailyReportService');
const { checkAndRunAutoExport } = require('../services/autoExportScheduler');
const { getTodayReportingDate } = require('../utils/timezone');
const { emitDashboardEvent } = require('../services/eventBus');
const { safeResolveWithin } = require('../utils/security');

const router = express.Router();
router.use(requireAuth);

router.get('/', async (req, res, next) => {
  try {
    const db = getDb();
    const rows = await db.all(`SELECT key, value FROM settings WHERE key != 'telegram_bot_token'`);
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
  } catch (err) {
    next(err);
  }
});

router.put('/', async (req, res, next) => {
  try {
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
      'post_export_collection_mode',
      'report_title',
      'erp_keywords',
    ];

    const body = req.body || {};
    const prev = {
      preferred_export_time: await getSetting('preferred_export_time', ''),
      auto_export_enabled: await getSetting('auto_export_enabled', 'false'),
      auto_send_to_group: await getSetting('auto_send_to_group', 'true'),
      collection_days: await getSetting('collection_days', 'everyday'),
      timezone: await getSetting('timezone', 'Asia/Phnom_Penh'),
    };

    for (const key of allowedKeys) {
      if (Object.prototype.hasOwnProperty.call(body, key)) {
        const val =
          key === 'erp_keywords' && Array.isArray(body[key])
            ? JSON.stringify(body[key])
            : String(body[key]);
        await setSetting(key, val);
      }
    }

    if (body.preferred_export_time && String(body.preferred_export_time) !== prev.preferred_export_time) {
      const tz = await getTimezone();
      const today = getTodayReportingDate(tz);
      await ensureDailyReport(today);
      await getDb().run(
        `UPDATE daily_reports SET preferred_export_time = ?, updated_at = datetime('now') WHERE reporting_date = ?`,
        String(body.preferred_export_time),
        today
      );
    }

    const scheduleChanged =
      (body.preferred_export_time !== undefined && String(body.preferred_export_time) !== prev.preferred_export_time) ||
      (body.auto_export_enabled !== undefined && String(body.auto_export_enabled) !== prev.auto_export_enabled) ||
      (body.auto_send_to_group !== undefined && String(body.auto_send_to_group) !== prev.auto_send_to_group) ||
      (body.collection_days !== undefined && String(body.collection_days) !== prev.collection_days) ||
      (body.timezone !== undefined && String(body.timezone) !== prev.timezone);

    if (scheduleChanged) {
      await setSetting('last_auto_exported_date', '');
      if ((await getSetting('auto_export_enabled', 'false')) === 'true') {
        checkAndRunAutoExport().catch((err) => {
          console.error('[Settings] Immediate auto-export check error:', err.message);
        });
      }
    }

    const rows = await getDb().all(`SELECT key, value FROM settings WHERE key != 'telegram_bot_token'`);
    const updatedMap = {};
    for (const r of rows) {
      updatedMap[r.key] = r.value;
    }
    if (updatedMap.erp_keywords) {
      try {
        updatedMap.erp_keywords = JSON.parse(updatedMap.erp_keywords);
      } catch {
        updatedMap.erp_keywords = [];
      }
    }

    emitDashboardEvent('settings_updated', { scheduleChanged, settings: updatedMap });
    res.json({ saved: true, settings: updatedMap });
  } catch (err) {
    next(err);
  }
});

router.get('/backups', (req, res) => {
  if (isPostgres()) {
    return res.json({ backups: [], managedBySupabase: true });
  }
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

router.post('/backups', async (req, res, next) => {
  try {
    if (isPostgres()) {
      return res.status(400).json({
        error: 'Database backups are managed by Supabase Postgres while DATABASE_URL is configured.',
      });
    }
    const db = getDb();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `backup_${stamp}.sqlite`;
    const dest = path.join(config.paths.backups, filename);
    await db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
    const stat = fs.statSync(dest);
    res.status(201).json({
      backup: {
        filename,
        size: stat.size,
        createdAt: stat.mtime.toISOString(),
      },
    });
  } catch (err) {
    next(err);
  }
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

router.post('/backups/:filename/restore', async (req, res) => {
  if (isPostgres()) {
    return res.status(400).json({
      error: 'SQLite file restore is disabled while connected to Supabase Postgres.',
    });
  }
  try {
    const resolved = safeResolveWithin(config.paths.backups, req.params.filename);
    if (!fs.existsSync(resolved)) {
      return res.status(404).json({ error: 'Backup not found' });
    }

    const db = getDb();
    const safetyStamp = new Date().toISOString().replace(/[:.]/g, '-');
    const safetyPath = path.join(config.paths.backups, `pre_restore_${safetyStamp}.sqlite`);
    await db.exec(`VACUUM INTO '${safetyPath.replace(/'/g, "''")}'`);

    await closeDb();
    for (const suffix of ['-wal', '-shm']) {
      const walPath = `${config.paths.db}${suffix}`;
      if (fs.existsSync(walPath)) fs.unlinkSync(walPath);
    }
    fs.copyFileSync(resolved, config.paths.db);
    await initDatabase();
    await loadSettingsCache();

    res.json({ restored: true, filename: path.basename(resolved) });
  } catch (err) {
    try {
      await initDatabase();
      await loadSettingsCache();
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
