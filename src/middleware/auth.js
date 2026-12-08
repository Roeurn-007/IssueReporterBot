const { config } = require('../config/env');
const { getDb } = require('../db/database');
const { verifyToken } = require('../utils/security');

async function requireAuth(req, res, next) {
  try {
    let token = null;
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7).trim();
    } else if (req.query && typeof req.query.token === 'string') {
      token = req.query.token.trim();
    }

    if (!token) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const payload = verifyToken(token, config.appSecret);
    if (!payload || !payload.id) {
      return res.status(401).json({ error: 'Invalid or expired session token' });
    }

    const db = getDb();
    const admin = await db.get(
      'SELECT id, username, display_name, role, is_active FROM admins WHERE id = ?',
      payload.id
    );

    if (!admin || !admin.is_active) {
      return res.status(401).json({ error: 'Account is disabled or not found' });
    }

    req.admin = admin;
    next();
  } catch (err) {
    next(err);
  }
}

module.exports = {
  requireAuth,
};
