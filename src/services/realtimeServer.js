const { WebSocketServer, WebSocket } = require('ws');
const { config } = require('../config/env');
const { getDb } = require('../db/database');
const { verifyToken } = require('../utils/security');
const { eventBus } = require('./eventBus');
const { getBotStatus } = require('./telegramState');

async function authenticateWsRequest(req) {
  try {
    const parsed = new URL(req.url || '/', 'http://localhost');
    let token = parsed.searchParams.get('token') || '';
    const authHeader = req.headers.authorization || '';
    if (!token && authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7).trim();
    }
    if (!token) return null;

    const payload = verifyToken(token, config.appSecret);
    if (!payload || !payload.id) return null;

    const admin = await getDb().get(
      'SELECT id, username, display_name, role, is_active FROM admins WHERE id = ?',
      payload.id
    );
    if (!admin || !admin.is_active) return null;
    return admin;
  } catch {
    return null;
  }
}

/**
 * Attach an authenticated WebSocket server at /api/ws onto an existing HTTP server.
 */
function attachWebSocketServer(httpServer) {
  const wss = new WebSocketServer({ noServer: true });

  const handleUpgrade = async (req, socket, head) => {
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== '/api/ws') {
      return;
    }

    const admin = await authenticateWsRequest(req);
    if (!admin) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, admin);
    });
  };

  httpServer.on('upgrade', handleUpgrade);

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    try {
      ws.send(
        JSON.stringify({
          type: 'connected',
          payload: { bot: getBotStatus() },
          timestamp: new Date().toISOString(),
        })
      );
    } catch {
      // ignore send errors on closing socket
    }
  });

  const dashboardListener = (evt) => {
    const serialized = JSON.stringify(evt);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.send(serialized);
        } catch {
          // ignore per-client transient errors
        }
      }
    }
  };

  eventBus.on('dashboard', dashboardListener);

  const heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      if (client.isAlive === false) {
        client.terminate();
        continue;
      }
      client.isAlive = false;
      try {
        client.ping();
      } catch {
        client.terminate();
      }
    }
  }, 25000);
  heartbeat.unref?.();

  httpServer.once('close', () => {
    clearInterval(heartbeat);
    eventBus.off('dashboard', dashboardListener);
    httpServer.off('upgrade', handleUpgrade);
    for (const client of wss.clients) {
      client.terminate();
    }
    wss.close();
  });

  return wss;
}

module.exports = {
  attachWebSocketServer,
};
