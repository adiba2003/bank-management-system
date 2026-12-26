'use strict';

const fs = require('node:fs');
const config = require('./config');
const { getDb, closeDb } = require('./db');
const { hashPassword } = require('./security');

function resetDatabase() {
  closeDb();
  let unlinked = true;
  for (const suffix of ['', '-wal', '-shm']) {
    const target = `${config.DB_PATH}${suffix}`;
    if (!fs.existsSync(target)) continue;
    try {
      fs.unlinkSync(target);
    } catch (err) {
      if (err && (err.code === 'EBUSY' || err.code === 'EPERM')) {
        unlinked = false;
      } else {
        throw err;
      }
    }
  }

  const db = getDb();
  if (!unlinked) {
    db.exec(`
      PRAGMA foreign_keys = OFF;
      DELETE FROM audit_logs;
      DELETE FROM notifications;
      DELETE FROM loan_payments;
      DELETE FROM loans;
      DELETE FROM term_deposits;
      DELETE FROM beneficiaries;
      DELETE FROM transactions;
      DELETE FROM accounts;
      DELETE FROM sessions;
      DELETE FROM users;
      DELETE FROM sqlite_sequence;
      PRAGMA foreign_keys = ON;
    `);
  }
  closeDb();
  return { reset: true, dbPath: config.DB_PATH, method: unlinked ? 'recreated' : 'cleared_in_place' };
}

function createAdminCli({ fullName, email, password, phone = '' }) {
  const db = getDb();
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!fullName || !normalizedEmail || !password || password.length < 6) {
    throw new Error('Usage: node src/setup.js --create-admin "Full Name" "admin@domain.com" "Password123" [phone]');
  }
  const exists = db.prepare('SELECT id FROM users WHERE email = ?').get(normalizedEmail);
  if (exists) {
    throw new Error(`User with email ${normalizedEmail} already exists.`);
  }
  const id = Number(db.prepare(`
    INSERT INTO users (full_name, email, phone, role, password_hash, status)
    VALUES (?, ?, ?, 'admin', ?, 'active')
  `).run(fullName.trim(), normalizedEmail, phone.trim(), hashPassword(password)).lastInsertRowid);
  closeDb();
  return { id, email: normalizedEmail };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.includes('--reset')) {
    const out = resetDatabase();
    console.log(`Database reset to clean empty state: ${out.dbPath}`);
    console.log('Open the web app to complete first-time Administrator Setup (no demo accounts created).');
  } else if (args[0] === '--create-admin') {
    const [, fullName, email, password, phone] = args;
    const out = createAdminCli({ fullName, email, password, phone });
    console.log(`Admin created: ${out.email} (id=${out.id})`);
  } else {
    console.log('Usage:');
    console.log('  node src/setup.js --reset');
    console.log('  node src/setup.js --create-admin "Full Name" "email" "password" [phone]');
  }
}

module.exports = { resetDatabase, createAdminCli };
