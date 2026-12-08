const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const path = require('path');
const fs = require('fs');

const { config, ensureStorageDirs } = require('./config/env');
const { initDatabase, closeDb } = require('./db/database');
const { requireAuth } = require('./middleware/auth');
const { eventBus } = require('./services/eventBus');
const { loadSettingsCache } = require('./services/dailyReportService');
const { ensureStorageBucket } = require('./services/storageService');
const { attachWebSocketServer } = require('./services/realtimeServer');
const { startTelegramBot, stopTelegramBot, getBotStatus, retryPendingAttachments } = require('./services/telegramBot');
const { startAutoExportScheduler, stopAutoExportScheduler, checkAndRunAutoExport } = require('./services/autoExportScheduler');

const authRoutes = require('./routes/auth');
const reportsRoutes = require('./routes/reports');
const issuesRoutes = require('./routes/issues');
const telegramRoutes = require('./routes/telegram');
const settingsRoutes = require('./routes/settings');

let initPromise = null;

async function ensureAppInitialized() {
  if (!initPromise) {
    initPromise = (async () => {
      ensureStorageDirs();
      await initDatabase();
      await loadSettingsCache();
      await ensureStorageBucket().catch((err) => {
        console.warn('[Startup] Supabase Storage bucket check skipped/failed:', err.message);
      });
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

function createApp() {
  ensureStorageDirs();

  const app = express();
  app.set('trust proxy', 1);

  app.use(
    helmet({
      contentSecurityPolicy: false,
    })
  );
  app.use(cors());
  app.use(express.json({ limit: '5mb' }));

  app.use(async (req, res, next) => {
    try {
      await ensureAppInitialized();
      next();
    } catch (err) {
      next(err);
    }
  });

  let lastHealthMaintenanceMs = 0;

  app.get('/api/health', (req, res) => {
    const bot = getBotStatus();
    res.json({
      ok: true,
      bot,
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    });

    checkAndRunAutoExport().catch((err) => {
      console.error('[Health] Auto-export catch-up error:', err.message);
    });

    const nowMs = Date.now();
    if (nowMs - lastHealthMaintenanceMs >= 30000) {
      lastHealthMaintenanceMs = nowMs;
      if (bot.status === 'error' && bot.tokenConfigured) {
        startTelegramBot().catch((err) => {
          console.error('[Health] Bot reconnect error:', err.message);
        });
      } else if (bot.status === 'running' && bot.tokenConfigured) {
        retryPendingAttachments(5).catch(() => {});
      }
    }
  });

  app.get('/api/events', requireAuth, (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const sendEvent = (evt) => {
      res.write(`data: ${JSON.stringify(evt)}\n\n`);
    };

    sendEvent({ type: 'connected', payload: { bot: getBotStatus() }, timestamp: new Date().toISOString() });

    const listener = (evt) => sendEvent(evt);
    eventBus.on('dashboard', listener);

    const heartbeat = setInterval(() => {
      res.write(': heartbeat\n\n');
    }, 25000);

    req.on('close', () => {
      clearInterval(heartbeat);
      eventBus.off('dashboard', listener);
    });
  });

  app.use('/api/auth', authRoutes);
  app.use('/api/reports', reportsRoutes);
  app.use('/api/issues', issuesRoutes);
  app.use('/api/telegram', telegramRoutes);
  app.use('/api/settings', settingsRoutes);

  // Serve built Vue frontend if present
  const clientDist = path.join(config.paths.root, 'client', 'dist');
  if (fs.existsSync(clientDist)) {
    app.use(express.static(clientDist));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      res.sendFile(path.join(clientDist, 'index.html'));
    });
  }

  app.use((err, req, res, next) => {
    console.error('[Server Error]', err.message);
    res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
  });

  const origListen = app.listen.bind(app);
  app.listen = (...args) => {
    const server = origListen(...args);
    attachWebSocketServer(server);
    return server;
  };

  return app;
}

if (require.main === module) {
  ensureAppInitialized()
    .then(() => {
      const app = createApp();
      const server = app.listen(config.port, async () => {
        console.log(`Daily Issue Report Server running at http://localhost:${config.port}`);
        const botStatus = await startTelegramBot();
        console.log(`Telegram Bot status: ${botStatus.status}${botStatus.username ? ` (@${botStatus.username})` : ''}`);
        startAutoExportScheduler();
        if (botStatus.tokenConfigured) {
          retryPendingAttachments(10).catch(() => {});
        }
        checkAndRunAutoExport().catch((err) => {
          console.error('[Startup] Auto-export catch-up error:', err.message);
        });
      });

      const shutdown = () => {
        console.log('Shutting down...');
        stopAutoExportScheduler();
        stopTelegramBot();
        server.close(() => {
          closeDb().finally(() => process.exit(0));
        });
      };

      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('[Startup] Fatal initialization error:', err);
      process.exit(1);
    });
}

module.exports = {
  createApp,
  attachWebSocketServer,
  ensureAppInitialized,
};
