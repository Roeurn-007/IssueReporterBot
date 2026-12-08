const express = require('express');
const rateLimit = require('express-rate-limit');
const { config } = require('../config/env');
const { getDb } = require('../db/database');
const { hashPassword, verifyPassword, signToken } = require('../utils/security');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts, please try again later.' },
});

router.post('/login', loginLimiter, async (req, res, next) => {
  try {
    const { username, password } = req.body || {};
    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password are required' });
    }

    const db = getDb();
    const admin = await db.get('SELECT * FROM admins WHERE username = ?', String(username).trim());

    if (!admin || !admin.is_active || !verifyPassword(String(password), admin.password_hash)) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const token = signToken(
      { id: admin.id, username: admin.username, role: admin.role },
      config.appSecret
    );

    res.json({
      token,
      user: {
        id: admin.id,
        username: admin.username,
        displayName: admin.display_name,
        role: admin.role,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.get('/me', requireAuth, (req, res) => {
  res.json({
    user: {
      id: req.admin.id,
      username: req.admin.username,
      displayName: req.admin.display_name,
      role: req.admin.role,
    },
  });
});

router.patch('/me', requireAuth, async (req, res, next) => {
  try {
    const { displayName, username, newPassword } = req.body || {};
    const db = getDb();

    if (username && String(username).trim() !== req.admin.username) {
      const cleanUser = String(username).trim();
      const conflict = await db.get('SELECT id FROM admins WHERE username = ? AND id != ?', cleanUser, req.admin.id);
      if (conflict) {
        return res.status(409).json({ error: 'Username is already taken' });
      }
      await db.run(`UPDATE admins SET username = ?, updated_at = datetime('now') WHERE id = ?`, cleanUser, req.admin.id);
    }

    if (displayName && String(displayName).trim()) {
      await db.run(
        `UPDATE admins SET display_name = ?, updated_at = datetime('now') WHERE id = ?`,
        String(displayName).trim(),
        req.admin.id
      );
    }

    if (newPassword) {
      if (String(newPassword).length < 6) {
        return res.status(400).json({ error: 'New password must be at least 6 characters' });
      }
      await db.run(
        `UPDATE admins SET password_hash = ?, updated_at = datetime('now') WHERE id = ?`,
        hashPassword(String(newPassword)),
        req.admin.id
      );
    }

    const updated = await db.get('SELECT id, username, display_name, role FROM admins WHERE id = ?', req.admin.id);

    res.json({
      user: {
        id: updated.id,
        username: updated.username,
        displayName: updated.display_name,
        role: updated.role,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.get('/admins', requireAuth, async (req, res, next) => {
  try {
    const db = getDb();
    const rows = await db.all('SELECT id, username, display_name, role, is_active, created_at FROM admins ORDER BY id ASC');
    res.json({ admins: rows });
  } catch (err) {
    next(err);
  }
});

router.post('/admins', requireAuth, async (req, res, next) => {
  try {
    const { username, password, displayName } = req.body || {};
    if (!username || !password || String(password).length < 6) {
      return res.status(400).json({ error: 'Username and password (min 6 chars) are required' });
    }

    const db = getDb();
    const existing = await db.get('SELECT id FROM admins WHERE username = ?', String(username).trim());
    if (existing) {
      return res.status(409).json({ error: 'Username already exists' });
    }

    const resInsert = await db.run(
      'INSERT INTO admins (username, password_hash, display_name, role) VALUES (?, ?, ?, ?)',
      String(username).trim(),
      hashPassword(String(password)),
      String(displayName || username).trim(),
      'admin'
    );

    const created = await db.get(
      'SELECT id, username, display_name, role, is_active, created_at FROM admins WHERE id = ?',
      Number(resInsert.lastInsertRowid)
    );
    res.status(201).json({ admin: created });
  } catch (err) {
    next(err);
  }
});

router.patch('/admins/:id', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const { isActive, password, displayName } = req.body || {};
    const db = getDb();
    const existing = await db.get('SELECT * FROM admins WHERE id = ?', id);
    if (!existing) {
      return res.status(404).json({ error: 'Admin not found' });
    }

    if (typeof isActive === 'boolean') {
      await db.run(`UPDATE admins SET is_active = ?, updated_at = datetime('now') WHERE id = ?`, isActive ? 1 : 0, id);
    }
    if (password && String(password).length >= 6) {
      await db.run(`UPDATE admins SET password_hash = ?, updated_at = datetime('now') WHERE id = ?`, hashPassword(String(password)), id);
    }
    if (displayName) {
      await db.run(`UPDATE admins SET display_name = ?, updated_at = datetime('now') WHERE id = ?`, String(displayName).trim(), id);
    }

    const updated = await db.get('SELECT id, username, display_name, role, is_active, created_at FROM admins WHERE id = ?', id);
    res.json({ admin: updated });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
