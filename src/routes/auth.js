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

router.post('/login', loginLimiter, (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password are required' });
  }

  const db = getDb();
  const admin = db
    .prepare('SELECT * FROM admins WHERE username = ?')
    .get(String(username).trim());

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

router.patch('/me', requireAuth, (req, res) => {
  const { displayName, username, newPassword } = req.body || {};
  const db = getDb();

  if (username && String(username).trim() !== req.admin.username) {
    const cleanUser = String(username).trim();
    const conflict = db.prepare('SELECT id FROM admins WHERE username = ? AND id != ?').get(cleanUser, req.admin.id);
    if (conflict) {
      return res.status(409).json({ error: 'Username is already taken' });
    }
    db.prepare(`UPDATE admins SET username = ?, updated_at = datetime('now') WHERE id = ?`).run(cleanUser, req.admin.id);
  }

  if (displayName && String(displayName).trim()) {
    db.prepare(`UPDATE admins SET display_name = ?, updated_at = datetime('now') WHERE id = ?`).run(
      String(displayName).trim(),
      req.admin.id
    );
  }

  if (newPassword) {
    if (String(newPassword).length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters' });
    }
    db.prepare(`UPDATE admins SET password_hash = ?, updated_at = datetime('now') WHERE id = ?`).run(
      hashPassword(String(newPassword)),
      req.admin.id
    );
  }

  const updated = db
    .prepare('SELECT id, username, display_name, role FROM admins WHERE id = ?')
    .get(req.admin.id);

  res.json({
    user: {
      id: updated.id,
      username: updated.username,
      displayName: updated.display_name,
      role: updated.role,
    },
  });
});

router.get('/admins', requireAuth, (req, res) => {
  const db = getDb();
  const rows = db
    .prepare('SELECT id, username, display_name, role, is_active, created_at FROM admins ORDER BY id ASC')
    .all();
  res.json({ admins: rows });
});

router.post('/admins', requireAuth, (req, res) => {
  const { username, password, displayName } = req.body || {};
  if (!username || !password || String(password).length < 6) {
    return res.status(400).json({ error: 'Username and password (min 6 chars) are required' });
  }

  const db = getDb();
  const existing = db.prepare('SELECT id FROM admins WHERE username = ?').get(String(username).trim());
  if (existing) {
    return res.status(409).json({ error: 'Username already exists' });
  }

  const resInsert = db
    .prepare('INSERT INTO admins (username, password_hash, display_name, role) VALUES (?, ?, ?, ?)')
    .run(
      String(username).trim(),
      hashPassword(String(password)),
      String(displayName || username).trim(),
      'admin'
    );

  const created = db
    .prepare('SELECT id, username, display_name, role, is_active, created_at FROM admins WHERE id = ?')
    .get(Number(resInsert.lastInsertRowid));
  res.status(201).json({ admin: created });
});

router.patch('/admins/:id', requireAuth, (req, res) => {
  const id = Number(req.params.id);
  const { isActive, password, displayName } = req.body || {};
  const db = getDb();
  const existing = db.prepare('SELECT * FROM admins WHERE id = ?').get(id);
  if (!existing) {
    return res.status(404).json({ error: 'Admin not found' });
  }

  if (typeof isActive === 'boolean') {
    db.prepare('UPDATE admins SET is_active = ?, updated_at = datetime(\'now\') WHERE id = ?').run(
      isActive ? 1 : 0,
      id
    );
  }
  if (password && String(password).length >= 6) {
    db.prepare('UPDATE admins SET password_hash = ?, updated_at = datetime(\'now\') WHERE id = ?').run(
      hashPassword(String(password)),
      id
    );
  }
  if (displayName) {
    db.prepare('UPDATE admins SET display_name = ?, updated_at = datetime(\'now\') WHERE id = ?').run(
      String(displayName).trim(),
      id
    );
  }

  const updated = db
    .prepare('SELECT id, username, display_name, role, is_active, created_at FROM admins WHERE id = ?')
    .get(id);
  res.json({ admin: updated });
});

module.exports = router;
