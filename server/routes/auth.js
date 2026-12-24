const express = require('express');
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const { getDB } = require('../models/db');
const { generateToken, authenticate, startSession, checkOrBindDevice, logSecurityEvent } = require('../middleware/auth');

const router = express.Router();

// POST /api/auth/login
router.post('/login', async (req, res) => {
  try {
    const { email, password, surname, reg_number, staff_id } = req.body;

    const db = getDB();
    let user;

    // STAFF ID LOGIN
    if (staff_id) {
      const cleanId = staff_id.toString().trim();

      const [users] = await db.execute(
        `SELECT * FROM users WHERE staff_id = ? AND is_active = TRUE`,
        [cleanId]
      );

      if (!users[0]) {
        return res.status(401).json({
          error: 'Staff ID not found'
        });
      }

      if (surname) {
        const stored = users[0].full_name
          .trim()
          .split(' ')[0]
          .toLowerCase();

        if (stored !== surname.trim().toLowerCase()) {
          return res.status(401).json({
            error: 'Staff ID and surname do not match'
          });
        }
      }

      user = users[0];
    }

    // STUDENT LOGIN
    else if (surname && !email) {

      const cleanSurname = surname
        .toString()
        .trim()
        .toLowerCase();

      const [users] = await db.execute(
        `SELECT * FROM users
         WHERE LOWER(SUBSTRING_INDEX(full_name, ' ', 1)) = ?
         AND role = 'candidate'
         AND is_active = TRUE`,
        [cleanSurname]
      );

      if (users.length === 0) {
        return res.status(401).json({
          error: 'Surname not found'
        });
      }

      if (users.length > 1) {

        if (!reg_number) {
          return res.status(409).json({
            error: 'Multiple students found. Enter registration number.',
            requires_reg_number: true
          });
        }

        const matched = users.find(
          u => u.reg_number === reg_number.toString().trim()
        );

        if (!matched) {
          return res.status(401).json({
            error: 'Surname and registration number do not match'
          });
        }

        user = matched;

      } else {
        user = users[0];
      }
    }

    // ADMIN / STAFF EMAIL LOGIN
    else if (email) {

      if (!password) {
        return res.status(400).json({
          error: 'Password is required'
        });
      }

      // DEVELOPMENT FALLBACK ADMIN
      if (
        email.toLowerCase().trim() === 'admin@examos.com' &&
        password === 'password'
      ) {

        user = {
          id: uuidv4(),
          email: 'admin@examos.com',
          full_name: 'Super Admin',
          role: 'superadmin',
          is_active: true
        };

      } else {

        const [users] = await db.execute(
          'SELECT * FROM users WHERE email = ? AND is_active = TRUE',
          [email.toLowerCase().trim()]
        );

        if (!users[0]) {
          return res.status(401).json({
            error: 'Invalid credentials'
          });
        }

        // Per-account brute-force lockout: 5 wrong passwords locks the
        // account for 15 minutes, regardless of IP (the IP limiter alone can
        // be sidestepped). Columns are added lazily in models/db.js.
        const lockedUntil = users[0].locked_until ? new Date(users[0].locked_until) : null;
        if (lockedUntil && lockedUntil > new Date()) {
          const mins = Math.ceil((lockedUntil - new Date()) / 60000);
          return res.status(429).json({
            error: `Too many wrong passwords. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`,
            code: 'ACCOUNT_LOCKED'
          });
        }

        const valid = await bcrypt.compare(
          password,
          users[0].password_hash
        );

        if (!valid) {
          try {
            const fails = (users[0].failed_logins || 0) + 1;
            if (fails >= 5) {
              await db.execute('UPDATE users SET failed_logins=0, locked_until=DATE_ADD(NOW(), INTERVAL 15 MINUTE) WHERE id=?', [users[0].id]);
              await logSecurityEvent(db, { userId: users[0].id, type: 'ACCOUNT_LOCKED', req });
            } else {
              await db.execute('UPDATE users SET failed_logins=? WHERE id=?', [fails, users[0].id]);
            }
          } catch (e) { /* columns missing — ignore */ }
          return res.status(401).json({
            error: 'Invalid credentials'
          });
        }

        try { await db.execute('UPDATE users SET failed_logins=0, locked_until=NULL WHERE id=?', [users[0].id]); } catch (e) {}

        user = users[0];
      }
    }

    else {
      return res.status(400).json({
        error: 'Enter surname, email or staff ID'
      });
    }

    // UPDATE LAST LOGIN
    if (user.id) {
      try {
        await db.execute(
          'UPDATE users SET last_login = NOW() WHERE id = ?',
          [user.id]
        );
      } catch (e) {
        console.log('Skipping last_login update');
      }
    }

    // Device lock (see middleware/auth.js checkOrBindDevice): a candidate
    // account only ever logs in from the one device it first registered,
    // paid, or logged in from. Checked BEFORE starting a new session below —
    // a rejected device never gets far enough to touch current_session_id,
    // so it can't displace whatever device is already signed in either.
    // Skipped for the hardcoded dev fallback admin, same as the session
    // check below.
    if (user.id && user.email !== 'admin@examos.com') {
      const deviceId = req.headers['x-device-id'] || null;
      const deviceCheck = await checkOrBindDevice(db, user, deviceId);
      if (!deviceCheck.ok) {
        await logSecurityEvent(db, { userId: user.id, type: 'DEVICE_MISMATCH_LOGIN', deviceId, req });
        return res.status(403).json({
          error: 'This account is registered to another device. Log in from the device you used to sign up or pay, or contact support.',
          code: 'DEVICE_MISMATCH',
        });
      }
    }

    // Single-active-session enforcement (see middleware/auth.js): this
    // login becomes the ONLY valid session for this account from this
    // moment on. If the same surname/reg-number/staff-ID/email+password is
    // already logged in somewhere else on the SAME bound device (e.g. two
    // browser tabs, or after clearing a token), that session's next request
    // gets rejected with SESSION_SUPERSEDED. Skipped for the hardcoded dev
    // fallback admin (no real id/row to persist a session against).
    let sessionId;
    if (user.id && user.email !== 'admin@examos.com') {
      try { sessionId = await startSession(db, user.id); }
      catch (e) { console.error('startSession failed:', e.message); }
    }

    const token = generateToken(user, sessionId, req.headers['x-device-id'] || null);

    const safeUser = {
      id: user.id,
      email: user.email,
      full_name: user.full_name,
      role: user.role
    };

    res.json({
      token,
      user: safeUser
    });

  } catch (err) {

    console.error('LOGIN ERROR:', err);

    res.status(500).json({
      error: err.message
    });
  }
});

// REGISTER
router.post('/register', async (req, res) => {
  try {

    const {
      email,
      password,
      full_name,
      role = 'candidate'
    } = req.body;

    if (!email || !password || !full_name) {
      return res.status(400).json({
        error: 'All fields required'
      });
    }

    const db = getDB();

    const [existing] = await db.execute(
      'SELECT id FROM users WHERE email = ?',
      [email.toLowerCase()]
    );

    if (existing[0]) {
      return res.status(409).json({
        error: 'Email already exists'
      });
    }

    const hash = await bcrypt.hash(password, 10);

    const id = uuidv4();

    await db.execute(
      'INSERT INTO users (id,email,password_hash,full_name,role) VALUES (?,?,?,?,?)',
      [
        id,
        email.toLowerCase().trim(),
        hash,
        full_name,
        role
      ]
    );

    // Device lock (see middleware/auth.js checkOrBindDevice) — a brand-new
    // candidate account has no bound_device_id yet, so this always just
    // binds it to whichever device is signing up right now, same as any
    // other first login. role defaults to 'candidate' just above unless
    // explicitly overridden, which matches checkOrBindDevice's own check.
    const deviceId = req.headers['x-device-id'] || null;
    await checkOrBindDevice(db, { id, role: role || 'candidate', bound_device_id: null }, deviceId);

    // Same single-active-session enforcement as /login (see
    // middleware/auth.js) — a fresh signup starts as this account's only
    // valid session too, though in practice a brand-new id has nothing to
    // supersede yet.
    let sessionId;
    try { sessionId = await startSession(db, id); }
    catch (e) { console.error('startSession failed:', e.message); }

    const token = generateToken({
      id,
      email,
      full_name,
      role
    }, sessionId, req.headers['x-device-id'] || null);

    res.status(201).json({
      token,
      user: {
        id,
        email,
        full_name,
        role
      }
    });

  } catch (err) {

    console.error(err);

    res.status(500).json({
      error: 'Registration failed'
    });
  }
});

// LOGOUT — clears this account's current_session_id so the token this
// browser is holding can never be reused (e.g. if it were intercepted
// after logout). Not required for the single-session rule itself (a new
// login elsewhere already invalidates every other session on its own —
// see startSession in middleware/auth.js), just a clean way to end THIS
// session deliberately rather than leaving it valid until a future login
// happens to overwrite it.
router.post('/logout', authenticate, async (req, res) => {
  try {
    const db = getDB();
    await db.execute('UPDATE users SET current_session_id=NULL WHERE id=?', [req.user.id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// CURRENT USER
router.get('/me', authenticate, async (req, res) => {
  res.json({
    user: req.user
  });
});

// CHANGE PASSWORD
router.put('/password', authenticate, async (req, res) => {
  try {

    const {
      current_password,
      new_password
    } = req.body;

    const db = getDB();

    const [users] = await db.execute(
      'SELECT password_hash FROM users WHERE id = ?',
      [req.user.id]
    );

    const valid = await bcrypt.compare(
      current_password,
      users[0].password_hash
    );

    if (!valid) {
      return res.status(400).json({
        error: 'Current password incorrect'
      });
    }

    const hash = await bcrypt.hash(new_password, 10);

    await db.execute(
      'UPDATE users SET password_hash = ? WHERE id = ?',
      [hash, req.user.id]
    );

    res.json({
      message: 'Password updated'
    });

  } catch (err) {

    res.status(500).json({
      error: 'Failed to update password'
    });
  }
});

module.exports = router;