'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

let dbInstance = null;

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  full_name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  phone TEXT NOT NULL DEFAULT '',
  nid TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'customer' CHECK (role IN ('customer', 'admin')),
  password_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  account_number TEXT NOT NULL UNIQUE,
  account_type TEXT NOT NULL CHECK (account_type IN ('SAVINGS', 'CURRENT', 'SALARY')),
  title TEXT NOT NULL,
  branch TEXT NOT NULL DEFAULT 'Motijheel Principal Branch',
  currency TEXT NOT NULL DEFAULT 'BDT',
  balance REAL NOT NULL DEFAULT 0 CHECK (balance >= 0),
  interest_rate REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'frozen', 'closed')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reference_no TEXT NOT NULL,
  account_id INTEGER NOT NULL,
  counterparty_account_id INTEGER,
  counterparty_number TEXT NOT NULL DEFAULT '',
  counterparty_name TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL CHECK (type IN (
    'DEPOSIT',
    'WITHDRAW',
    'TRANSFER_OUT',
    'TRANSFER_IN',
    'LOAN_DISBURSE',
    'LOAN_REPAY',
    'FDR_OPEN',
    'FDR_MATURE',
    'DPS_INSTALLMENT',
    'DPS_MATURE'
  )),
  direction TEXT NOT NULL CHECK (direction IN ('CREDIT', 'DEBIT')),
  amount REAL NOT NULL CHECK (amount > 0),
  balance_after REAL NOT NULL CHECK (balance_after >= 0),
  description TEXT NOT NULL DEFAULT '',
  performed_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE,
  FOREIGN KEY (counterparty_account_id) REFERENCES accounts(id) ON DELETE SET NULL,
  FOREIGN KEY (performed_by) REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_transactions_account_date
  ON transactions(account_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_transactions_ref
  ON transactions(reference_no);

CREATE TABLE IF NOT EXISTS beneficiaries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  nickname TEXT NOT NULL,
  account_number TEXT NOT NULL,
  account_holder TEXT NOT NULL,
  bank_name TEXT NOT NULL DEFAULT 'PadmaTrust Bank PLC',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, account_number),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS loans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  loan_number TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  loan_type TEXT NOT NULL CHECK (loan_type IN ('PERSONAL', 'HOME', 'EDUCATION', 'BUSINESS', 'CAR')),
  principal REAL NOT NULL CHECK (principal > 0),
  interest_rate REAL NOT NULL CHECK (interest_rate >= 0),
  term_months INTEGER NOT NULL CHECK (term_months >= 3),
  monthly_emi REAL NOT NULL CHECK (monthly_emi > 0),
  total_payable REAL NOT NULL CHECK (total_payable >= principal),
  amount_paid REAL NOT NULL DEFAULT 0 CHECK (amount_paid >= 0),
  remaining_balance REAL NOT NULL CHECK (remaining_balance >= 0),
  purpose TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'paid_off')),
  admin_note TEXT NOT NULL DEFAULT '',
  approved_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  decided_at TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE,
  FOREIGN KEY (approved_by) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS loan_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  loan_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  amount REAL NOT NULL CHECK (amount > 0),
  remaining_after REAL NOT NULL CHECK (remaining_after >= 0),
  reference_no TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (loan_id) REFERENCES loans(id) ON DELETE CASCADE,
  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS term_deposits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  deposit_number TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL,
  linked_account_id INTEGER NOT NULL,
  scheme_type TEXT NOT NULL CHECK (scheme_type IN ('FDR', 'DPS')),
  principal_or_monthly REAL NOT NULL CHECK (principal_or_monthly > 0),
  total_deposited REAL NOT NULL CHECK (total_deposited >= 0),
  interest_rate REAL NOT NULL CHECK (interest_rate >= 0),
  tenure_months INTEGER NOT NULL CHECK (tenure_months >= 3),
  installments_paid INTEGER NOT NULL DEFAULT 1,
  maturity_amount REAL NOT NULL CHECK (maturity_amount > 0),
  start_date TEXT NOT NULL,
  maturity_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'matured', 'encashed')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  closed_at TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (linked_account_id) REFERENCES accounts(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'info' CHECK (kind IN ('info', 'success', 'warning', 'danger')),
  is_read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id INTEGER,
  actor_email TEXT NOT NULL DEFAULT 'system',
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL DEFAULT '',
  details TEXT NOT NULL DEFAULT '',
  ip_address TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE SET NULL
);
`;

function getDb(dbPath = config.DB_PATH) {
  if (dbInstance) return dbInstance;
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA_SQL);
  dbInstance = db;
  return db;
}

function closeDb() {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}

function runInTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch (_) {
      // ignore rollback errors when already closed/aborted
    }
    throw err;
  }
}

module.exports = {
  getDb,
  closeDb,
  runInTransaction,
  SCHEMA_SQL,
};
