'use strict';

const config = require('./config');
const { getDb, runInTransaction } = require('./db');
const {
  hashPassword,
  verifyPassword,
  generateSessionToken,
  hashToken,
  generateRef,
  generateAccountNumber,
  generateSchemeNumber,
  parseCookies,
  buildSessionCookie,
  buildClearSessionCookie,
  roundMoney,
  safeCsvCell,
  calculateEmi,
  calculateFdrMaturity,
  calculateDpsMaturity,
  sanitizeUser,
} = require('./security');
const { buildStatementPdf } = require('./pdf');
const { addClient, emitToUser, emitToAdmins, disconnectUser, getConnectedCount } = require('./realtime');

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new HttpError(413, 'Request payload too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new HttpError(400, 'Expected a JSON object body.'));
        }
        resolve(parsed);
      } catch (_) {
        reject(new HttpError(400, 'Invalid JSON body.'));
      }
    });
    req.on('error', reject);
  });
}

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || '127.0.0.1';
}

function isSecureRequest(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

function getCurrentUser(req, db) {
  const cookies = parseCookies(req.headers.cookie || '');
  const token = cookies[config.SESSION_COOKIE];
  if (!token) return null;
  const tokenHash = hashToken(token);
  const row = db.prepare(`
    SELECT u.*, s.id AS session_id, s.expires_at
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?
  `).get(tokenHash);
  if (!row) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(row.session_id);
    return null;
  }
  if (row.status !== 'active') return null;
  return row;
}

function createSession(db, userId) {
  const token = generateSessionToken();
  const tokenHash = hashToken(token);
  const ttlSeconds = config.SESSION_TTL_HOURS * 3600;
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
  db.prepare('INSERT INTO sessions (user_id, token_hash, expires_at) VALUES (?, ?, ?)').run(
    userId,
    tokenHash,
    expiresAt
  );
  return { token, ttlSeconds };
}

function logAudit(db, { actor, action, entity, entityId = '', details = '', ip = '' }) {
  db.prepare(`
    INSERT INTO audit_logs (actor_id, actor_email, action, entity, entity_id, details, ip_address)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(actor?.id ?? null, actor?.email || 'system', action, entity, String(entityId), details, ip);
}

function notify(db, userId, title, message, kind = 'info') {
  db.prepare(`
    INSERT INTO notifications (user_id, title, message, kind)
    VALUES (?, ?, ?, ?)
  `).run(userId, title, message, kind);
  emitToUser(userId, 'notification', { title, message, kind });
}

function requireAuth(user) {
  if (!user) throw new HttpError(401, 'Authentication required. Please sign in.');
}

function requireAdmin(user) {
  requireAuth(user);
  if (user.role !== 'admin') {
    throw new HttpError(403, 'Administrator access required.');
  }
}

function validateAmount(raw, { min = config.LIMITS.MIN_TRANSACTION, max = config.LIMITS.MAX_SINGLE_TRANSACTION } = {}) {
  const amt = roundMoney(raw);
  if (!Number.isFinite(amt) || amt <= 0) {
    throw new HttpError(400, 'Please enter a valid positive amount.');
  }
  if (amt < min) {
    throw new HttpError(400, `Amount must be at least ${config.CURRENCY_SYMBOL}${min.toLocaleString('en-US')}.`);
  }
  if (amt > max) {
    throw new HttpError(400, `Amount exceeds maximum single transaction limit of ${config.CURRENCY_SYMBOL}${max.toLocaleString('en-US')}.`);
  }
  return amt;
}

function ensureUniqueAccountNumber(db, accountType) {
  for (let i = 0; i < 15; i++) {
    const candidate = generateAccountNumber(accountType);
    const exists = db.prepare('SELECT 1 FROM accounts WHERE account_number = ?').get(candidate);
    if (!exists) return candidate;
  }
  throw new HttpError(500, 'Could not generate a unique account number.');
}

function ensureUniqueSchemeNumber(db, table, col, prefix) {
  for (let i = 0; i < 15; i++) {
    const candidate = generateSchemeNumber(prefix);
    const exists = db.prepare(`SELECT 1 FROM ${table} WHERE ${col} = ?`).get(candidate);
    if (!exists) return candidate;
  }
  throw new HttpError(500, `Could not generate a unique ${prefix} number.`);
}

function addMonths(dateStr, months) {
  const d = new Date(dateStr);
  d.setMonth(d.getMonth() + Number(months));
  return d.toISOString().slice(0, 10);
}

function getAccountAccessible(db, accountId, user) {
  const acc = db.prepare(`
    SELECT a.*, u.full_name AS owner_name, u.email AS owner_email, u.phone AS owner_phone, u.address AS owner_address
    FROM accounts a
    JOIN users u ON u.id = a.user_id
    WHERE a.id = ?
  `).get(Number(accountId));
  if (!acc) throw new HttpError(404, 'Account not found.');
  if (user.role !== 'admin' && acc.user_id !== user.id) {
    throw new HttpError(403, 'You do not have access to this account.');
  }
  return acc;
}

function buildStatementData(db, account, fromDate, toDate) {
  const clauses = ['account_id = ?'];
  const params = [account.id];
  if (fromDate) {
    clauses.push('date(created_at) >= date(?)');
    params.push(fromDate);
  }
  if (toDate) {
    clauses.push('date(created_at) <= date(?)');
    params.push(toDate);
  }

  const transactions = db.prepare(`
    SELECT * FROM transactions
    WHERE ${clauses.join(' AND ')}
    ORDER BY created_at ASC, id ASC
  `).all(...params);

  let totalCredits = 0;
  let totalDebits = 0;
  for (const tx of transactions) {
    if (tx.direction === 'CREDIT') totalCredits += tx.amount;
    else totalDebits += tx.amount;
  }
  totalCredits = roundMoney(totalCredits);
  totalDebits = roundMoney(totalDebits);

  let openingBalance = account.balance;
  let closingBalance = account.balance;
  if (transactions.length > 0) {
    const first = transactions[0];
    openingBalance = first.direction === 'CREDIT'
      ? roundMoney(first.balance_after - first.amount)
      : roundMoney(first.balance_after + first.amount);
    closingBalance = roundMoney(transactions[transactions.length - 1].balance_after);
  } else if (fromDate) {
    const prev = db.prepare(`
      SELECT balance_after FROM transactions
      WHERE account_id = ? AND date(created_at) < date(?)
      ORDER BY created_at DESC, id DESC LIMIT 1
    `).get(account.id, fromDate);
    if (prev) {
      openingBalance = roundMoney(prev.balance_after);
      closingBalance = roundMoney(prev.balance_after);
    }
  }

  const periodLabel = fromDate || toDate
    ? `${fromDate || 'Beginning'} to ${toDate || 'Present'}`
    : 'All Transactions';

  return {
    account: {
      id: account.id,
      account_number: account.account_number,
      account_type: account.account_type,
      title: account.title,
      branch: account.branch,
      currency: account.currency,
      balance: account.balance,
      interest_rate: account.interest_rate,
      status: account.status,
    },
    owner: {
      full_name: account.owner_name,
      email: account.owner_email,
      phone: account.owner_phone,
      address: account.owner_address,
    },
    statementPeriod: periodLabel,
    summary: {
      opening_balance: openingBalance,
      total_credits: totalCredits,
      total_debits: totalDebits,
      closing_balance: closingBalance,
      transaction_count: transactions.length,
    },
    transactions,
  };
}

function needsInitialSetup(db) {
  return db.prepare('SELECT COUNT(*) AS count FROM users').get().count === 0;
}

function getPublicConfig(db) {
  return {
    bankName: config.BANK_NAME,
    bankShort: config.BANK_SHORT,
    routing: config.BANK_ROUTING,
    swift: config.BANK_SWIFT,
    branch: config.BANK_BRANCH,
    currencySymbol: config.CURRENCY_SYMBOL,
    currencyCode: config.CURRENCY_CODE,
    rates: config.INTEREST_RATES,
    limits: config.LIMITS,
    needsSetup: db ? needsInitialSetup(db) : false,
  };
}

async function handleApi(req, res, url) {
  const db = getDb();
  const method = req.method || 'GET';
  const pathname = url.pathname;
  const ip = getClientIp(req);
  const user = getCurrentUser(req, db);

  try {
    // -------------------------------------------------------------
    // Health, Public Config & Real-Time SSE Stream
    // -------------------------------------------------------------
    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        bank: config.BANK_NAME,
        live_connections: getConnectedCount(),
        needs_setup: needsInitialSetup(db),
      });
    }

    if (method === 'GET' && pathname === '/api/config') {
      return sendJson(res, 200, getPublicConfig(db));
    }

    if (method === 'GET' && pathname === '/api/events') {
      requireAuth(user);
      addClient({ res, userId: user.id, role: user.role });
      return;
    }

    // -------------------------------------------------------------
    // First-Time Real Admin Setup (locked once any user exists)
    // -------------------------------------------------------------
    if (method === 'POST' && pathname === '/api/auth/setup') {
      if (!needsInitialSetup(db)) {
        throw new HttpError(403, 'Initial administrator setup is already complete.');
      }
      const body = await readJsonBody(req);
      const fullName = String(body.full_name || '').trim();
      const email = String(body.email || '').trim().toLowerCase();
      const phone = String(body.phone || '').trim();
      const nid = String(body.nid || '').trim();
      const address = String(body.address || '').trim();
      const password = String(body.password || '');

      if (fullName.length < 2) throw new HttpError(400, 'Full name is required (min 2 characters).');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'Please enter a valid email address.');
      if (password.length < 6) throw new HttpError(400, 'Password must be at least 6 characters.');

      const result = runInTransaction(db, () => {
        if (!needsInitialSetup(db)) {
          throw new HttpError(403, 'Initial administrator setup is already complete.');
        }
        const adminId = Number(db.prepare(`
          INSERT INTO users (full_name, email, phone, nid, address, role, password_hash, status)
          VALUES (?, ?, ?, ?, ?, 'admin', ?, 'active')
        `).run(fullName, email, phone, nid, address, hashPassword(password)).lastInsertRowid);

        const accNo = ensureUniqueAccountNumber(db, 'SAVINGS');
        db.prepare(`
          INSERT INTO accounts (user_id, account_number, account_type, title, branch, balance, interest_rate, status)
          VALUES (?, ?, 'SAVINGS', ?, ?, 0, ?, 'active')
        `).run(adminId, accNo, `${fullName} Primary Savings`, 'Motijheel Principal Branch', config.INTEREST_RATES.SAVINGS);

        const adminUser = db.prepare('SELECT * FROM users WHERE id = ?').get(adminId);
        logAudit(db, {
          actor: adminUser,
          action: 'SYSTEM_SETUP',
          entity: 'user',
          entityId: adminId,
          details: `Initialized bank administrator account (${email})`,
          ip,
        });
        const session = createSession(db, adminId);
        return { user: sanitizeUser(adminUser), session, accountNumber: accNo };
      });

      return sendJson(
        res,
        201,
        { user: result.user, account_number: result.accountNumber },
        { 'Set-Cookie': buildSessionCookie(result.session.token, result.session.ttlSeconds, { secure: isSecureRequest(req) }) }
      );
    }

    // -------------------------------------------------------------
    // Authentication & Profile
    // -------------------------------------------------------------
    if (method === 'POST' && pathname === '/api/auth/register') {
      const body = await readJsonBody(req);
      const fullName = String(body.full_name || '').trim();
      const email = String(body.email || '').trim().toLowerCase();
      const phone = String(body.phone || '').trim();
      const nid = String(body.nid || '').trim();
      const address = String(body.address || '').trim();
      const password = String(body.password || '');
      const accountType = String(body.account_type || 'SAVINGS').toUpperCase();
      const initialDeposit = body.initial_deposit === undefined || body.initial_deposit === ''
        ? 0
        : roundMoney(body.initial_deposit);

      if (fullName.length < 2) throw new HttpError(400, 'Full name is required (min 2 characters).');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'Please enter a valid email address.');
      if (password.length < 6) throw new HttpError(400, 'Password must be at least 6 characters.');
      if (!['SAVINGS', 'CURRENT', 'SALARY'].includes(accountType)) {
        throw new HttpError(400, 'Invalid account type.');
      }
      if (!Number.isFinite(initialDeposit) || initialDeposit < 0) {
        throw new HttpError(400, 'Initial deposit must be 0 or greater.');
      }

      const existing = db.prepare('SELECT 1 FROM users WHERE email = ?').get(email);
      if (existing) throw new HttpError(409, 'An account with this email already exists.');

      const result = runInTransaction(db, () => {
        const userId = Number(db.prepare(`
          INSERT INTO users (full_name, email, phone, nid, address, role, password_hash, status)
          VALUES (?, ?, ?, ?, ?, 'customer', ?, 'active')
        `).run(fullName, email, phone, nid, address, hashPassword(password)).lastInsertRowid);

        const accNo = ensureUniqueAccountNumber(db, accountType);
        const rate = config.INTEREST_RATES[accountType] || 0;
        const accTitle = `${fullName} ${accountType.charAt(0) + accountType.slice(1).toLowerCase()}`;
        const accId = Number(db.prepare(`
          INSERT INTO accounts (user_id, account_number, account_type, title, branch, balance, interest_rate, status)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'active')
        `).run(userId, accNo, accountType, accTitle, 'Motijheel Principal Branch', initialDeposit, rate).lastInsertRowid);

        if (initialDeposit > 0) {
          db.prepare(`
            INSERT INTO transactions (
              reference_no, account_id, type, direction, amount, balance_after, description, performed_by
            ) VALUES (?, ?, 'DEPOSIT', 'CREDIT', ?, ?, 'Opening account deposit', ?)
          `).run(generateRef('DEP'), accId, initialDeposit, initialDeposit, userId);
        }

        const newUser = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
        notify(
          db,
          userId,
          'Welcome to PadmaTrust Bank',
          `Your ${accountType} account (${accNo}) is ready to use.`,
          'success'
        );
        logAudit(db, {
          actor: newUser,
          action: 'USER_REGISTER',
          entity: 'user',
          entityId: userId,
          details: `Registered customer and opened ${accountType} ${accNo}`,
          ip,
        });
        const session = createSession(db, userId);
        return { user: sanitizeUser(newUser), session, accountNumber: accNo };
      });

      emitToAdmins('admin_updated', {
        scope: 'users',
        message: `New customer registered: ${result.user.full_name}`,
      });

      return sendJson(
        res,
        201,
        { user: result.user, account_number: result.accountNumber },
        { 'Set-Cookie': buildSessionCookie(result.session.token, result.session.ttlSeconds, { secure: isSecureRequest(req) }) }
      );
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      const body = await readJsonBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!email || !password) throw new HttpError(400, 'Email and password are required.');

      const found = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      if (!found || !verifyPassword(password, found.password_hash)) {
        throw new HttpError(401, 'Invalid email or password.');
      }
      if (found.status !== 'active') {
        throw new HttpError(403, 'Your account has been suspended. Please contact the bank.');
      }
      const session = createSession(db, found.id);
      logAudit(db, {
        actor: found,
        action: 'USER_LOGIN',
        entity: 'session',
        entityId: found.id,
        details: 'Signed in successfully',
        ip,
      });
      return sendJson(
        res,
        200,
        { user: sanitizeUser(found) },
        { 'Set-Cookie': buildSessionCookie(session.token, session.ttlSeconds, { secure: isSecureRequest(req) }) }
      );
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      const cookies = parseCookies(req.headers.cookie || '');
      const token = cookies[config.SESSION_COOKIE];
      if (token) {
        db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
      }
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildClearSessionCookie({ secure: isSecureRequest(req) }) });
    }

    if (method === 'GET' && pathname === '/api/auth/me') {
      if (!user) return sendJson(res, 200, { user: null, config: getPublicConfig(db) });
      const unreadCount = db.prepare(
        'SELECT COUNT(*) AS count FROM notifications WHERE user_id = ? AND is_read = 0'
      ).get(user.id).count;
      return sendJson(res, 200, {
        user: sanitizeUser(user),
        unread_notifications: unreadCount,
        config: getPublicConfig(db),
      });
    }

    if (method === 'PATCH' && pathname === '/api/auth/profile') {
      requireAuth(user);
      const body = await readJsonBody(req);
      const fullName = String(body.full_name ?? user.full_name).trim();
      const phone = String(body.phone ?? user.phone).trim();
      const nid = String(body.nid ?? user.nid).trim();
      const address = String(body.address ?? user.address).trim();
      if (fullName.length < 2) throw new HttpError(400, 'Full name must be at least 2 characters.');
      db.prepare(`
        UPDATE users SET full_name = ?, phone = ?, nid = ?, address = ? WHERE id = ?
      `).run(fullName, phone, nid, address, user.id);
      const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
      logAudit(db, {
        actor: updated,
        action: 'PROFILE_UPDATE',
        entity: 'user',
        entityId: user.id,
        details: 'Updated profile details',
        ip,
      });
      return sendJson(res, 200, { user: sanitizeUser(updated) });
    }

    if (method === 'POST' && pathname === '/api/auth/change-password') {
      requireAuth(user);
      const body = await readJsonBody(req);
      const currentPassword = String(body.current_password || '');
      const newPassword = String(body.new_password || '');
      if (!verifyPassword(currentPassword, user.password_hash)) {
        throw new HttpError(400, 'Current password is incorrect.');
      }
      if (newPassword.length < 6) {
        throw new HttpError(400, 'New password must be at least 6 characters.');
      }
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(newPassword), user.id);
      logAudit(db, {
        actor: user,
        action: 'PASSWORD_CHANGE',
        entity: 'user',
        entityId: user.id,
        details: 'Changed account password',
        ip,
      });
      return sendJson(res, 200, { ok: true, message: 'Password updated successfully.' });
    }

    // -------------------------------------------------------------
    // Customer Dashboard
    // -------------------------------------------------------------
    if (method === 'GET' && pathname === '/api/dashboard') {
      requireAuth(user);
      const accounts = db.prepare(
        'SELECT * FROM accounts WHERE user_id = ? ORDER BY created_at ASC, id ASC'
      ).all(user.id);
      const totalBalance = roundMoney(accounts.reduce((s, a) => s + a.balance, 0));

      const recentTransactions = db.prepare(`
        SELECT t.*, a.account_number, a.title AS account_title
        FROM transactions t
        JOIN accounts a ON a.id = t.account_id
        WHERE a.user_id = ?
        ORDER BY t.created_at DESC, t.id DESC
        LIMIT 8
      `).all(user.id);

      const loanSummary = db.prepare(`
        SELECT
          COUNT(*) AS total_count,
          COALESCE(SUM(CASE WHEN status = 'approved' THEN remaining_balance ELSE 0 END), 0) AS active_due,
          COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_count
        FROM loans WHERE user_id = ?
      `).get(user.id);

      const tdSummary = db.prepare(`
        SELECT
          COUNT(*) AS total_count,
          COALESCE(SUM(CASE WHEN status = 'active' THEN total_deposited ELSE 0 END), 0) AS total_invested,
          COALESCE(SUM(CASE WHEN status = 'active' THEN maturity_amount ELSE 0 END), 0) AS projected_maturity
        FROM term_deposits WHERE user_id = ?
      `).get(user.id);

      // Last 6 months cashflow
      const monthly = db.prepare(`
        SELECT
          strftime('%Y-%m', t.created_at) AS month,
          COALESCE(SUM(CASE WHEN t.direction = 'CREDIT' THEN t.amount ELSE 0 END), 0) AS credits,
          COALESCE(SUM(CASE WHEN t.direction = 'DEBIT' THEN t.amount ELSE 0 END), 0) AS debits
        FROM transactions t
        JOIN accounts a ON a.id = t.account_id
        WHERE a.user_id = ?
        GROUP BY strftime('%Y-%m', t.created_at)
        ORDER BY month DESC
        LIMIT 6
      `).all(user.id).reverse();

      const notifications = db.prepare(`
        SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 6
      `).all(user.id);

      return sendJson(res, 200, {
        total_balance: totalBalance,
        accounts,
        recent_transactions: recentTransactions,
        loan_summary: {
          ...loanSummary,
          active_due: roundMoney(loanSummary.active_due),
        },
        term_deposit_summary: {
          ...tdSummary,
          total_invested: roundMoney(tdSummary.total_invested),
          projected_maturity: roundMoney(tdSummary.projected_maturity),
        },
        monthly_cashflow: monthly.map((m) => ({
          month: m.month,
          credits: roundMoney(m.credits),
          debits: roundMoney(m.debits),
        })),
        notifications,
        unread_notifications: db.prepare(
          'SELECT COUNT(*) AS count FROM notifications WHERE user_id = ? AND is_read = 0'
        ).get(user.id).count,
      });
    }

    // -------------------------------------------------------------
    // Accounts
    // -------------------------------------------------------------
    if (method === 'GET' && pathname === '/api/accounts/lookup') {
      requireAuth(user);
      const accountNumber = String(url.searchParams.get('account_number') || '').trim();
      if (!accountNumber) throw new HttpError(400, 'Account number is required.');
      const acc = db.prepare(`
        SELECT a.id, a.account_number, a.account_type, a.title, a.branch, a.status, u.full_name AS owner_name
        FROM accounts a
        JOIN users u ON u.id = a.user_id
        WHERE a.account_number = ?
      `).get(accountNumber);
      if (!acc) throw new HttpError(404, 'No bank account found with that number.');
      return sendJson(res, 200, { account: acc });
    }

    if (method === 'GET' && pathname === '/api/accounts') {
      requireAuth(user);
      const accounts = db.prepare(
        'SELECT * FROM accounts WHERE user_id = ? ORDER BY created_at ASC, id ASC'
      ).all(user.id);
      return sendJson(res, 200, { accounts });
    }

    if (method === 'POST' && pathname === '/api/accounts') {
      requireAuth(user);
      const body = await readJsonBody(req);
      const accountType = String(body.account_type || 'SAVINGS').toUpperCase();
      const title = String(body.title || '').trim();
      const branch = String(body.branch || 'Motijheel Principal Branch').trim();
      const openingDeposit = body.opening_deposit === undefined || body.opening_deposit === ''
        ? 0
        : roundMoney(body.opening_deposit);

      if (!['SAVINGS', 'CURRENT', 'SALARY'].includes(accountType)) {
        throw new HttpError(400, 'Invalid account type.');
      }
      const minOpen = config.LIMITS.MIN_OPENING_DEPOSIT[accountType] || 0;
      if (!Number.isFinite(openingDeposit) || openingDeposit < minOpen) {
        throw new HttpError(400, `Minimum opening deposit for ${accountType} is ${config.CURRENCY_SYMBOL}${minOpen.toLocaleString('en-US')}.`);
      }

      const created = runInTransaction(db, () => {
        const accNo = ensureUniqueAccountNumber(db, accountType);
        const rate = config.INTEREST_RATES[accountType] || 0;
        const finalTitle = title || `${user.full_name} ${accountType.charAt(0) + accountType.slice(1).toLowerCase()}`;
        const accId = Number(db.prepare(`
          INSERT INTO accounts (user_id, account_number, account_type, title, branch, balance, interest_rate, status)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'active')
        `).run(user.id, accNo, accountType, finalTitle, branch, openingDeposit, rate).lastInsertRowid);

        if (openingDeposit > 0) {
          db.prepare(`
            INSERT INTO transactions (
              reference_no, account_id, type, direction, amount, balance_after, description, performed_by
            ) VALUES (?, ?, 'DEPOSIT', 'CREDIT', ?, ?, 'Opening balance deposit', ?)
          `).run(generateRef('DEP'), accId, openingDeposit, openingDeposit, user.id);
        }

        notify(db, user.id, 'New Account Opened', `Your ${accountType} account ${accNo} is now active.`, 'success');
        logAudit(db, {
          actor: user,
          action: 'ACCOUNT_OPEN',
          entity: 'account',
          entityId: accNo,
          details: `Opened ${accountType} account with opening deposit BDT ${openingDeposit}`,
          ip,
        });
        return db.prepare('SELECT * FROM accounts WHERE id = ?').get(accId);
      });

      emitToUser(user.id, 'account_updated', { account_number: created.account_number });
      emitToAdmins('admin_updated', { scope: 'accounts', message: `New account opened: ${created.account_number}` });

      return sendJson(res, 201, { account: created });
    }

    const accountStatusMatch = pathname.match(/^\/api\/accounts\/(\d+)\/status$/);
    if (method === 'PATCH' && accountStatusMatch) {
      requireAdmin(user);
      const accountId = Number(accountStatusMatch[1]);
      const body = await readJsonBody(req);
      const status = String(body.status || '').toLowerCase();
      if (!['active', 'frozen', 'closed'].includes(status)) {
        throw new HttpError(400, 'Status must be active, frozen, or closed.');
      }
      const acc = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
      if (!acc) throw new HttpError(404, 'Account not found.');
      db.prepare('UPDATE accounts SET status = ? WHERE id = ?').run(status, accountId);
      notify(db, acc.user_id, 'Account Status Updated', `Your account ${acc.account_number} is now ${status.toUpperCase()}.`, status === 'active' ? 'success' : 'warning');
      logAudit(db, {
        actor: user,
        action: 'ACCOUNT_STATUS_CHANGE',
        entity: 'account',
        entityId: acc.account_number,
        details: `Changed status from ${acc.status} to ${status}`,
        ip,
      });
      emitToUser(acc.user_id, 'account_updated', { account_number: acc.account_number, status });
      emitToAdmins('admin_updated', { scope: 'accounts', message: `Account ${acc.account_number} set to ${status}` });
      return sendJson(res, 200, { account: db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId) });
    }

    // -------------------------------------------------------------
    // Transactions: Query, Deposit, Withdraw, Transfer
    // -------------------------------------------------------------
    if (method === 'GET' && pathname === '/api/transactions') {
      requireAuth(user);
      const accountId = url.searchParams.get('account_id');
      const type = (url.searchParams.get('type') || '').toUpperCase();
      const q = (url.searchParams.get('q') || '').trim();
      const from = url.searchParams.get('from') || '';
      const to = url.searchParams.get('to') || '';
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 50), 1), 200);

      const clauses = ['a.user_id = ?'];
      const params = [user.id];

      if (accountId && accountId !== 'all') {
        clauses.push('t.account_id = ?');
        params.push(Number(accountId));
      }
      if (type && type !== 'ALL') {
        clauses.push('t.type = ?');
        params.push(type);
      }
      if (from) {
        clauses.push('date(t.created_at) >= date(?)');
        params.push(from);
      }
      if (to) {
        clauses.push('date(t.created_at) <= date(?)');
        params.push(to);
      }
      if (q) {
        clauses.push('(t.reference_no LIKE ? OR t.description LIKE ? OR t.counterparty_name LIKE ? OR t.counterparty_number LIKE ?)');
        const like = `%${q}%`;
        params.push(like, like, like, like);
      }

      const rows = db.prepare(`
        SELECT t.*, a.account_number, a.title AS account_title
        FROM transactions t
        JOIN accounts a ON a.id = t.account_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY t.created_at DESC, t.id DESC
        LIMIT ?
      `).all(...params, limit);

      return sendJson(res, 200, { transactions: rows });
    }

    if (method === 'POST' && pathname === '/api/transactions/deposit') {
      requireAuth(user);
      const body = await readJsonBody(req);
      const amount = validateAmount(body.amount);
      const description = String(body.description || 'Cash deposit').trim().slice(0, 180);

      const result = runInTransaction(db, () => {
        const acc = getAccountAccessible(db, body.account_id, user);
        if (acc.status !== 'active') {
          throw new HttpError(400, `Cannot deposit to a ${acc.status} account.`);
        }
        const newBalance = roundMoney(acc.balance + amount);
        const ref = generateRef('DEP');
        db.prepare('UPDATE accounts SET balance = ? WHERE id = ?').run(newBalance, acc.id);
        db.prepare(`
          INSERT INTO transactions (reference_no, account_id, type, direction, amount, balance_after, description, performed_by)
          VALUES (?, ?, 'DEPOSIT', 'CREDIT', ?, ?, ?, ?)
        `).run(ref, acc.id, amount, newBalance, description, user.id);

        notify(db, acc.user_id, 'Deposit Credited', `${config.CURRENCY_SYMBOL}${amount.toLocaleString('en-US', { minimumFractionDigits: 2 })} deposited to ${acc.account_number}. Ref: ${ref}`, 'success');
        logAudit(db, {
          actor: user,
          action: 'DEPOSIT',
          entity: 'account',
          entityId: acc.account_number,
          details: `Deposited BDT ${amount} (Ref: ${ref})`,
          ip,
        });
        return { owner_id: acc.user_id, reference_no: ref, balance: newBalance, account_number: acc.account_number };
      });

      emitToUser(result.owner_id, 'transaction_created', {
        type: 'DEPOSIT',
        reference_no: result.reference_no,
        account_number: result.account_number,
        balance: result.balance,
        amount,
      });
      emitToAdmins('admin_updated', { scope: 'transactions', message: `Deposit BDT ${amount} -> ${result.account_number}` });

      return sendJson(res, 201, {
        reference_no: result.reference_no,
        balance: result.balance,
        account_number: result.account_number,
      });
    }

    if (method === 'POST' && pathname === '/api/transactions/withdraw') {
      requireAuth(user);
      const body = await readJsonBody(req);
      const amount = validateAmount(body.amount);
      const description = String(body.description || 'Cash withdrawal').trim().slice(0, 180);

      const result = runInTransaction(db, () => {
        const acc = getAccountAccessible(db, body.account_id, user);
        if (acc.status !== 'active') {
          throw new HttpError(400, `Cannot withdraw from a ${acc.status} account.`);
        }
        if (acc.balance < amount) {
          throw new HttpError(400, `Insufficient balance. Available: ${config.CURRENCY_SYMBOL}${acc.balance.toLocaleString('en-US', { minimumFractionDigits: 2 })}`);
        }
        const newBalance = roundMoney(acc.balance - amount);
        const ref = generateRef('WDR');
        db.prepare('UPDATE accounts SET balance = ? WHERE id = ?').run(newBalance, acc.id);
        db.prepare(`
          INSERT INTO transactions (reference_no, account_id, type, direction, amount, balance_after, description, performed_by)
          VALUES (?, ?, 'WITHDRAW', 'DEBIT', ?, ?, ?, ?)
        `).run(ref, acc.id, amount, newBalance, description, user.id);

        notify(db, acc.user_id, 'Withdrawal Posted', `${config.CURRENCY_SYMBOL}${amount.toLocaleString('en-US', { minimumFractionDigits: 2 })} withdrawn from ${acc.account_number}. Ref: ${ref}`, 'info');
        logAudit(db, {
          actor: user,
          action: 'WITHDRAW',
          entity: 'account',
          entityId: acc.account_number,
          details: `Withdrew BDT ${amount} (Ref: ${ref})`,
          ip,
        });
        return { owner_id: acc.user_id, reference_no: ref, balance: newBalance, account_number: acc.account_number };
      });

      emitToUser(result.owner_id, 'transaction_created', {
        type: 'WITHDRAW',
        reference_no: result.reference_no,
        account_number: result.account_number,
        balance: result.balance,
        amount,
      });
      emitToAdmins('admin_updated', { scope: 'transactions', message: `Withdrawal BDT ${amount} <- ${result.account_number}` });

      return sendJson(res, 201, {
        reference_no: result.reference_no,
        balance: result.balance,
        account_number: result.account_number,
      });
    }

    if (method === 'POST' && pathname === '/api/transactions/transfer') {
      requireAuth(user);
      const body = await readJsonBody(req);
      const amount = validateAmount(body.amount);
      const toAccountNumber = String(body.to_account_number || '').trim();
      const description = String(body.description || 'Fund transfer').trim().slice(0, 180);
      if (!toAccountNumber) throw new HttpError(400, 'Recipient account number is required.');

      const result = runInTransaction(db, () => {
        const fromAcc = getAccountAccessible(db, body.from_account_id, user);
        if (fromAcc.status !== 'active') {
          throw new HttpError(400, `Cannot transfer from a ${fromAcc.status} account.`);
        }
        const toAcc = db.prepare(`
          SELECT a.*, u.full_name AS owner_name
          FROM accounts a JOIN users u ON u.id = a.user_id
          WHERE a.account_number = ?
        `).get(toAccountNumber);

        if (!toAcc) throw new HttpError(404, 'Recipient account number was not found.');
        if (toAcc.id === fromAcc.id) throw new HttpError(400, 'Cannot transfer to the same account.');
        if (toAcc.status !== 'active') throw new HttpError(400, `Recipient account is ${toAcc.status} and cannot receive funds.`);
        if (fromAcc.balance < amount) {
          throw new HttpError(400, `Insufficient balance. Available: ${config.CURRENCY_SYMBOL}${fromAcc.balance.toLocaleString('en-US', { minimumFractionDigits: 2 })}`);
        }

        const newFromBal = roundMoney(fromAcc.balance - amount);
        const newToBal = roundMoney(toAcc.balance + amount);
        const ref = generateRef('TRF');

        db.prepare('UPDATE accounts SET balance = ? WHERE id = ?').run(newFromBal, fromAcc.id);
        db.prepare('UPDATE accounts SET balance = ? WHERE id = ?').run(newToBal, toAcc.id);

        db.prepare(`
          INSERT INTO transactions (
            reference_no, account_id, counterparty_account_id, counterparty_number, counterparty_name,
            type, direction, amount, balance_after, description, performed_by
          ) VALUES (?, ?, ?, ?, ?, 'TRANSFER_OUT', 'DEBIT', ?, ?, ?, ?)
        `).run(ref, fromAcc.id, toAcc.id, toAcc.account_number, toAcc.owner_name, amount, newFromBal, description, user.id);

        db.prepare(`
          INSERT INTO transactions (
            reference_no, account_id, counterparty_account_id, counterparty_number, counterparty_name,
            type, direction, amount, balance_after, description, performed_by
          ) VALUES (?, ?, ?, ?, ?, 'TRANSFER_IN', 'CREDIT', ?, ?, ?, ?)
        `).run(ref, toAcc.id, fromAcc.id, fromAcc.account_number, fromAcc.owner_name, amount, newToBal, description, user.id);

        notify(db, fromAcc.user_id, 'Transfer Sent', `Sent ${config.CURRENCY_SYMBOL}${amount.toLocaleString('en-US', { minimumFractionDigits: 2 })} to ${toAcc.owner_name} (${toAcc.account_number}). Ref: ${ref}`, 'info');
        if (toAcc.user_id !== fromAcc.user_id) {
          notify(db, toAcc.user_id, 'Transfer Received', `Received ${config.CURRENCY_SYMBOL}${amount.toLocaleString('en-US', { minimumFractionDigits: 2 })} from ${fromAcc.owner_name} (${fromAcc.account_number}). Ref: ${ref}`, 'success');
        }

        logAudit(db, {
          actor: user,
          action: 'TRANSFER',
          entity: 'account',
          entityId: fromAcc.account_number,
          details: `Transferred BDT ${amount} to ${toAcc.account_number} (Ref: ${ref})`,
          ip,
        });

        return {
          from_user_id: fromAcc.user_id,
          to_user_id: toAcc.user_id,
          from_account_number: fromAcc.account_number,
          reference_no: ref,
          from_balance: newFromBal,
          to_balance: newToBal,
          to_account_number: toAcc.account_number,
          to_account_name: toAcc.owner_name,
        };
      });

      emitToUser(result.from_user_id, 'transaction_created', {
        type: 'TRANSFER_OUT',
        reference_no: result.reference_no,
        account_number: result.from_account_number,
        balance: result.from_balance,
        amount,
      });
      if (result.to_user_id !== result.from_user_id) {
        emitToUser(result.to_user_id, 'transaction_created', {
          type: 'TRANSFER_IN',
          reference_no: result.reference_no,
          account_number: result.to_account_number,
          balance: result.to_balance,
          amount,
        });
      }
      emitToAdmins('admin_updated', {
        scope: 'transactions',
        message: `Transfer BDT ${amount}: ${result.from_account_number} -> ${result.to_account_number}`,
      });

      return sendJson(res, 201, {
        reference_no: result.reference_no,
        from_balance: result.from_balance,
        to_account_number: result.to_account_number,
        to_account_name: result.to_account_name,
      });
    }

    // -------------------------------------------------------------
    // Beneficiaries
    // -------------------------------------------------------------
    if (method === 'GET' && pathname === '/api/beneficiaries') {
      requireAuth(user);
      const rows = db.prepare(
        'SELECT * FROM beneficiaries WHERE user_id = ? ORDER BY created_at DESC, id DESC'
      ).all(user.id);
      return sendJson(res, 200, { beneficiaries: rows });
    }

    if (method === 'POST' && pathname === '/api/beneficiaries') {
      requireAuth(user);
      const body = await readJsonBody(req);
      const nickname = String(body.nickname || '').trim();
      const accountNumber = String(body.account_number || '').trim();
      if (!nickname || !accountNumber) throw new HttpError(400, 'Nickname and account number are required.');

      const target = db.prepare(`
        SELECT a.account_number, u.full_name AS owner_name
        FROM accounts a JOIN users u ON u.id = a.user_id
        WHERE a.account_number = ?
      `).get(accountNumber);
      if (!target) throw new HttpError(404, 'Beneficiary account number not found at PadmaTrust Bank.');

      try {
        const id = Number(db.prepare(`
          INSERT INTO beneficiaries (user_id, nickname, account_number, account_holder, bank_name)
          VALUES (?, ?, ?, ?, ?)
        `).run(user.id, nickname, target.account_number, target.owner_name, config.BANK_NAME).lastInsertRowid);
        return sendJson(res, 201, { beneficiary: db.prepare('SELECT * FROM beneficiaries WHERE id = ?').get(id) });
      } catch (err) {
        if (String(err.message).includes('UNIQUE')) {
          throw new HttpError(409, 'This beneficiary is already saved.');
        }
        throw err;
      }
    }

    const benDeleteMatch = pathname.match(/^\/api\/beneficiaries\/(\d+)$/);
    if (method === 'DELETE' && benDeleteMatch) {
      requireAuth(user);
      const id = Number(benDeleteMatch[1]);
      const info = db.prepare('DELETE FROM beneficiaries WHERE id = ? AND user_id = ?').run(id, user.id);
      if (info.changes === 0) throw new HttpError(404, 'Beneficiary not found.');
      return sendJson(res, 200, { ok: true });
    }

    // -------------------------------------------------------------
    // Bank Statements (JSON / CSV / PDF)
    // -------------------------------------------------------------
    const stmtMatch = pathname.match(/^\/api\/statements\/(\d+)(?:\/(csv|pdf))?$/);
    if (method === 'GET' && stmtMatch) {
      requireAuth(user);
      const accountId = Number(stmtMatch[1]);
      const format = stmtMatch[2] || 'json';
      const from = url.searchParams.get('from') || '';
      const to = url.searchParams.get('to') || '';
      const acc = getAccountAccessible(db, accountId, user);
      const data = buildStatementData(db, acc, from, to);

      if (format === 'json') {
        return sendJson(res, 200, data);
      }

      const fileStem = `statement-${acc.account_number}-${new Date().toISOString().slice(0, 10)}`;
      if (format === 'csv') {
        const header = ['Date', 'Reference', 'Type', 'Direction', 'Counterparty', 'Description', 'Amount (BDT)', 'Balance After (BDT)'];
        const lines = [header.map(safeCsvCell).join(',')];
        for (const tx of data.transactions) {
          lines.push([
            tx.created_at,
            tx.reference_no,
            tx.type,
            tx.direction,
            tx.counterparty_name ? `${tx.counterparty_name} (${tx.counterparty_number})` : '',
            tx.description,
            Number(tx.amount).toFixed(2),
            Number(tx.balance_after).toFixed(2),
          ].map(safeCsvCell).join(','));
        }
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${fileStem}.csv"`,
          'Cache-Control': 'no-store',
        });
        return res.end('\uFEFF' + lines.join('\r\n'));
      }

      if (format === 'pdf') {
        const pdfBuffer = buildStatementPdf(data);
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="${fileStem}.pdf"`,
          'Content-Length': pdfBuffer.length,
          'Cache-Control': 'no-store',
        });
        return res.end(pdfBuffer);
      }
    }

    // -------------------------------------------------------------
    // Loans
    // -------------------------------------------------------------
    if (method === 'GET' && pathname === '/api/loans') {
      requireAuth(user);
      const loans = db.prepare(`
        SELECT l.*, a.account_number, a.title AS account_title
        FROM loans l
        JOIN accounts a ON a.id = l.account_id
        WHERE l.user_id = ?
        ORDER BY l.created_at DESC, l.id DESC
      `).all(user.id);
      const payments = db.prepare(`
        SELECT lp.* FROM loan_payments lp
        JOIN loans l ON l.id = lp.loan_id
        WHERE l.user_id = ?
        ORDER BY lp.created_at DESC, lp.id DESC
      `).all(user.id);
      return sendJson(res, 200, { loans, payments });
    }

    if (method === 'POST' && pathname === '/api/loans/apply') {
      requireAuth(user);
      const body = await readJsonBody(req);
      const loanType = String(body.loan_type || 'PERSONAL').toUpperCase();
      if (!Object.hasOwn(config.INTEREST_RATES.LOAN, loanType)) {
        throw new HttpError(400, 'Invalid loan type.');
      }
      const principal = validateAmount(body.principal, { min: 10000, max: 20000000 });
      const termMonths = Number(body.term_months);
      if (!Number.isInteger(termMonths) || termMonths < 6 || termMonths > 240) {
        throw new HttpError(400, 'Loan tenure must be between 6 and 240 months.');
      }
      const purpose = String(body.purpose || '').trim().slice(0, 240);
      const acc = getAccountAccessible(db, body.account_id, user);
      if (acc.status !== 'active') throw new HttpError(400, 'Linked account must be active.');

      const rate = config.INTEREST_RATES.LOAN[loanType];
      const { emi, totalPayable } = calculateEmi(principal, rate, termMonths);

      const created = runInTransaction(db, () => {
        const loanNumber = ensureUniqueSchemeNumber(db, 'loans', 'loan_number', 'LN');
        const id = Number(db.prepare(`
          INSERT INTO loans (
            loan_number, user_id, account_id, loan_type, principal, interest_rate, term_months,
            monthly_emi, total_payable, amount_paid, remaining_balance, purpose, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'pending')
        `).run(loanNumber, user.id, acc.id, loanType, principal, rate, termMonths, emi, totalPayable, totalPayable, purpose).lastInsertRowid);

        notify(db, user.id, 'Loan Application Submitted', `Application ${loanNumber} for ${config.CURRENCY_SYMBOL}${principal.toLocaleString('en-US')} is pending review.`, 'info');
        const admins = db.prepare("SELECT id FROM users WHERE role = 'admin'").all();
        for (const adm of admins) {
          notify(db, adm.id, 'New Loan Application', `${user.full_name} applied for ${loanType} loan (${loanNumber}) of ${config.CURRENCY_SYMBOL}${principal.toLocaleString('en-US')}.`, 'warning');
        }
        logAudit(db, {
          actor: user,
          action: 'LOAN_APPLY',
          entity: 'loan',
          entityId: loanNumber,
          details: `Applied for ${loanType} loan of BDT ${principal} for ${termMonths} months`,
          ip,
        });
        return db.prepare('SELECT * FROM loans WHERE id = ?').get(id);
      });

      emitToUser(user.id, 'loan_updated', { loan_number: created.loan_number, status: created.status });
      emitToAdmins('admin_updated', { scope: 'loans', message: `New loan application: ${created.loan_number}` });
      return sendJson(res, 201, { loan: created });
    }

    const loanRepayMatch = pathname.match(/^\/api\/loans\/(\d+)\/repay$/);
    if (method === 'POST' && loanRepayMatch) {
      requireAuth(user);
      const loanId = Number(loanRepayMatch[1]);
      const body = await readJsonBody(req);
      const amount = validateAmount(body.amount, { min: 100, max: 20000000 });

      const result = runInTransaction(db, () => {
        const loan = db.prepare('SELECT * FROM loans WHERE id = ?').get(loanId);
        if (!loan) throw new HttpError(404, 'Loan not found.');
        if (user.role !== 'admin' && loan.user_id !== user.id) throw new HttpError(403, 'Access denied.');
        if (loan.status !== 'approved') throw new HttpError(400, `Only active approved loans can be repaid (status: ${loan.status}).`);

        const payAmount = roundMoney(Math.min(amount, loan.remaining_balance));
        const acc = getAccountAccessible(db, body.account_id || loan.account_id, user);
        if (acc.status !== 'active') throw new HttpError(400, 'Selected account must be active.');
        if (acc.balance < payAmount) {
          throw new HttpError(400, `Insufficient balance in ${acc.account_number}. Needed: ${config.CURRENCY_SYMBOL}${payAmount.toLocaleString('en-US', { minimumFractionDigits: 2 })}`);
        }

        const newAccBal = roundMoney(acc.balance - payAmount);
        const newPaid = roundMoney(loan.amount_paid + payAmount);
        const newRem = roundMoney(Math.max(0, loan.remaining_balance - payAmount));
        const newStatus = newRem <= 0.01 ? 'paid_off' : 'approved';
        const ref = generateRef('LNP');

        db.prepare('UPDATE accounts SET balance = ? WHERE id = ?').run(newAccBal, acc.id);
        db.prepare('UPDATE loans SET amount_paid = ?, remaining_balance = ?, status = ? WHERE id = ?').run(
          newPaid, newStatus === 'paid_off' ? 0 : newRem, newStatus, loan.id
        );
        db.prepare(`
          INSERT INTO loan_payments (loan_id, account_id, amount, remaining_after, reference_no)
          VALUES (?, ?, ?, ?, ?)
        `).run(loan.id, acc.id, payAmount, newStatus === 'paid_off' ? 0 : newRem, ref);
        db.prepare(`
          INSERT INTO transactions (reference_no, account_id, type, direction, amount, balance_after, description, performed_by)
          VALUES (?, ?, 'LOAN_REPAY', 'DEBIT', ?, ?, ?, ?)
        `).run(ref, acc.id, payAmount, newAccBal, `Loan repayment for ${loan.loan_number}`, user.id);

        notify(
          db,
          loan.user_id,
          newStatus === 'paid_off' ? 'Loan Paid Off!' : 'Loan Payment Received',
          newStatus === 'paid_off'
            ? `Congratulations! Loan ${loan.loan_number} is now fully settled.`
            : `Repayment of ${config.CURRENCY_SYMBOL}${payAmount.toLocaleString('en-US', { minimumFractionDigits: 2 })} posted to ${loan.loan_number}.`,
          'success'
        );
        logAudit(db, {
          actor: user,
          action: 'LOAN_REPAY',
          entity: 'loan',
          entityId: loan.loan_number,
          details: `Repaid BDT ${payAmount} from ${acc.account_number} (Ref: ${ref})`,
          ip,
        });
        return {
          loan: db.prepare('SELECT * FROM loans WHERE id = ?').get(loan.id),
          reference_no: ref,
          balance: newAccBal,
        };
      });

      emitToUser(result.loan.user_id, 'loan_updated', { loan_number: result.loan.loan_number, status: result.loan.status });
      emitToUser(result.loan.user_id, 'transaction_created', { type: 'LOAN_REPAY', reference_no: result.reference_no });
      emitToAdmins('admin_updated', { scope: 'loans', message: `Loan repayment on ${result.loan.loan_number}` });
      return sendJson(res, 200, result);
    }

    const loanDecisionMatch = pathname.match(/^\/api\/loans\/(\d+)\/decision$/);
    if (method === 'PATCH' && loanDecisionMatch) {
      requireAdmin(user);
      const loanId = Number(loanDecisionMatch[1]);
      const body = await readJsonBody(req);
      const decision = String(body.decision || '').toLowerCase();
      const adminNote = String(body.admin_note || '').trim().slice(0, 240);
      if (!['approve', 'reject'].includes(decision)) {
        throw new HttpError(400, 'Decision must be approve or reject.');
      }

      const result = runInTransaction(db, () => {
        const loan = db.prepare('SELECT * FROM loans WHERE id = ?').get(loanId);
        if (!loan) throw new HttpError(404, 'Loan not found.');
        if (loan.status !== 'pending') {
          throw new HttpError(400, `Loan has already been ${loan.status}.`);
        }

        const nowSql = new Date().toISOString().slice(0, 19).replace('T', ' ');
        if (decision === 'reject') {
          db.prepare(`
            UPDATE loans SET status = 'rejected', admin_note = ?, approved_by = ?, decided_at = ?
            WHERE id = ?
          `).run(adminNote || 'Application declined by credit committee.', user.id, nowSql, loan.id);
          notify(db, loan.user_id, 'Loan Application Declined', `Loan ${loan.loan_number} was declined. ${adminNote}`, 'danger');
          logAudit(db, { actor: user, action: 'LOAN_REJECT', entity: 'loan', entityId: loan.loan_number, details: adminNote || 'Rejected', ip });
        } else {
          const acc = db.prepare('SELECT * FROM accounts WHERE id = ?').get(loan.account_id);
          if (!acc || acc.status !== 'active') {
            throw new HttpError(400, 'Target disbursement account is not active.');
          }
          const newBal = roundMoney(acc.balance + loan.principal);
          const ref = generateRef('LND');
          db.prepare('UPDATE accounts SET balance = ? WHERE id = ?').run(newBal, acc.id);
          db.prepare(`
            UPDATE loans SET status = 'approved', admin_note = ?, approved_by = ?, decided_at = ?
            WHERE id = ?
          `).run(adminNote || 'Approved and disbursed.', user.id, nowSql, loan.id);
          db.prepare(`
            INSERT INTO transactions (reference_no, account_id, type, direction, amount, balance_after, description, performed_by)
            VALUES (?, ?, 'LOAN_DISBURSE', 'CREDIT', ?, ?, ?, ?)
          `).run(ref, acc.id, loan.principal, newBal, `Disbursement for ${loan.loan_type} loan ${loan.loan_number}`, user.id);

          notify(
            db,
            loan.user_id,
            'Loan Approved & Disbursed',
            `${config.CURRENCY_SYMBOL}${loan.principal.toLocaleString('en-US', { minimumFractionDigits: 2 })} for ${loan.loan_number} has been credited to ${acc.account_number}.`,
            'success'
          );
          logAudit(db, {
            actor: user,
            action: 'LOAN_APPROVE',
            entity: 'loan',
            entityId: loan.loan_number,
            details: `Approved and disbursed BDT ${loan.principal} to ${acc.account_number} (Ref: ${ref})`,
            ip,
          });
        }
        return db.prepare('SELECT * FROM loans WHERE id = ?').get(loan.id);
      });

      emitToUser(result.user_id, 'loan_updated', { loan_number: result.loan_number, status: result.status });
      emitToUser(result.user_id, 'account_updated', { status: 'active' });
      emitToAdmins('admin_updated', { scope: 'loans', message: `Loan ${result.loan_number} ${result.status}` });
      return sendJson(res, 200, { loan: result });
    }

    // -------------------------------------------------------------
    // Term Deposits (FDR & DPS)
    // -------------------------------------------------------------
    if (method === 'GET' && pathname === '/api/term-deposits') {
      requireAuth(user);
      const rows = db.prepare(`
        SELECT td.*, a.account_number, a.title AS account_title
        FROM term_deposits td
        JOIN accounts a ON a.id = td.linked_account_id
        WHERE td.user_id = ?
        ORDER BY td.created_at DESC, td.id DESC
      `).all(user.id);
      return sendJson(res, 200, { term_deposits: rows });
    }

    if (method === 'POST' && pathname === '/api/term-deposits') {
      requireAuth(user);
      const body = await readJsonBody(req);
      const schemeType = String(body.scheme_type || '').toUpperCase();
      if (!['FDR', 'DPS'].includes(schemeType)) {
        throw new HttpError(400, 'Scheme type must be FDR or DPS.');
      }
      const tenureMonths = Number(body.tenure_months);
      const rateTable = config.INTEREST_RATES[schemeType];
      if (!Object.hasOwn(rateTable, tenureMonths)) {
        throw new HttpError(400, `Unsupported tenure for ${schemeType}. Valid: ${Object.keys(rateTable).join(', ')} months.`);
      }
      const minAmt = schemeType === 'FDR' ? config.LIMITS.MIN_FDR_AMOUNT : config.LIMITS.MIN_DPS_MONTHLY;
      const amount = validateAmount(body.amount, { min: minAmt });
      const rate = rateTable[tenureMonths];

      const created = runInTransaction(db, () => {
        const acc = getAccountAccessible(db, body.linked_account_id, user);
        if (acc.status !== 'active') throw new HttpError(400, 'Linked account must be active.');
        if (acc.balance < amount) {
          throw new HttpError(400, `Insufficient balance in ${acc.account_number}. Available: ${config.CURRENCY_SYMBOL}${acc.balance.toLocaleString('en-US', { minimumFractionDigits: 2 })}`);
        }

        const depositNo = ensureUniqueSchemeNumber(db, 'term_deposits', 'deposit_number', schemeType);
        const startDate = new Date().toISOString().slice(0, 10);
        const maturityDate = addMonths(startDate, tenureMonths);
        const maturityAmount = schemeType === 'FDR'
          ? calculateFdrMaturity(amount, rate, tenureMonths)
          : calculateDpsMaturity(amount, rate, tenureMonths);

        const newBal = roundMoney(acc.balance - amount);
        const ref = generateRef(schemeType);
        db.prepare('UPDATE accounts SET balance = ? WHERE id = ?').run(newBal, acc.id);
        db.prepare(`
          INSERT INTO transactions (reference_no, account_id, type, direction, amount, balance_after, description, performed_by)
          VALUES (?, ?, ?, 'DEBIT', ?, ?, ?, ?)
        `).run(
          ref,
          acc.id,
          schemeType === 'FDR' ? 'FDR_OPEN' : 'DPS_INSTALLMENT',
          amount,
          newBal,
          schemeType === 'FDR' ? `Opened ${tenureMonths}-month ${depositNo}` : `${depositNo} installment #1`,
          user.id
        );

        const id = Number(db.prepare(`
          INSERT INTO term_deposits (
            deposit_number, user_id, linked_account_id, scheme_type, principal_or_monthly,
            total_deposited, interest_rate, tenure_months, installments_paid, maturity_amount,
            start_date, maturity_date, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 'active')
        `).run(depositNo, user.id, acc.id, schemeType, amount, amount, rate, tenureMonths, maturityAmount, startDate, maturityDate).lastInsertRowid);

        notify(db, user.id, `${schemeType} Opened`, `${depositNo} (${tenureMonths} mo @ ${rate}%) started. Projected maturity: ${config.CURRENCY_SYMBOL}${maturityAmount.toLocaleString('en-US', { minimumFractionDigits: 2 })}.`, 'success');
        logAudit(db, { actor: user, action: `${schemeType}_OPEN`, entity: 'term_deposit', entityId: depositNo, details: `Opened ${schemeType} with initial BDT ${amount}`, ip });
        return db.prepare('SELECT * FROM term_deposits WHERE id = ?').get(id);
      });

      emitToUser(user.id, 'term_deposit_updated', { deposit_number: created.deposit_number });
      emitToAdmins('admin_updated', { scope: 'term_deposits', message: `${created.deposit_number} opened` });
      return sendJson(res, 201, { term_deposit: created });
    }

    const tdInstallmentMatch = pathname.match(/^\/api\/term-deposits\/(\d+)\/installment$/);
    if (method === 'POST' && tdInstallmentMatch) {
      requireAuth(user);
      const tdId = Number(tdInstallmentMatch[1]);

      const result = runInTransaction(db, () => {
        const td = db.prepare('SELECT * FROM term_deposits WHERE id = ?').get(tdId);
        if (!td) throw new HttpError(404, 'Term deposit not found.');
        if (user.role !== 'admin' && td.user_id !== user.id) throw new HttpError(403, 'Access denied.');
        if (td.scheme_type !== 'DPS') throw new HttpError(400, 'Installments only apply to DPS plans.');
        if (td.status !== 'active') throw new HttpError(400, 'This DPS plan is already closed.');
        if (td.installments_paid >= td.tenure_months) {
          throw new HttpError(400, 'All installments are already paid. Please encash to mature.');
        }

        const acc = getAccountAccessible(db, td.linked_account_id, user);
        if (acc.status !== 'active') throw new HttpError(400, 'Linked account is not active.');
        const instAmt = td.principal_or_monthly;
        if (acc.balance < instAmt) {
          throw new HttpError(400, `Insufficient balance for installment of ${config.CURRENCY_SYMBOL}${instAmt.toLocaleString('en-US', { minimumFractionDigits: 2 })}.`);
        }

        const newBal = roundMoney(acc.balance - instAmt);
        const newCount = td.installments_paid + 1;
        const newDeposited = roundMoney(td.total_deposited + instAmt);
        const ref = generateRef('DPS');

        db.prepare('UPDATE accounts SET balance = ? WHERE id = ?').run(newBal, acc.id);
        db.prepare('UPDATE term_deposits SET installments_paid = ?, total_deposited = ? WHERE id = ?').run(newCount, newDeposited, td.id);
        db.prepare(`
          INSERT INTO transactions (reference_no, account_id, type, direction, amount, balance_after, description, performed_by)
          VALUES (?, ?, 'DPS_INSTALLMENT', 'DEBIT', ?, ?, ?, ?)
        `).run(ref, acc.id, instAmt, newBal, `${td.deposit_number} installment #${newCount}`, user.id);

        logAudit(db, { actor: user, action: 'DPS_INSTALLMENT', entity: 'term_deposit', entityId: td.deposit_number, details: `Paid installment #${newCount} (BDT ${instAmt})`, ip });
        return { term_deposit: db.prepare('SELECT * FROM term_deposits WHERE id = ?').get(td.id), reference_no: ref };
      });

      emitToUser(result.term_deposit.user_id, 'term_deposit_updated', { deposit_number: result.term_deposit.deposit_number });
      emitToAdmins('admin_updated', { scope: 'term_deposits', message: `DPS installment paid for ${result.term_deposit.deposit_number}` });
      return sendJson(res, 200, result);
    }

    const tdMatureMatch = pathname.match(/^\/api\/term-deposits\/(\d+)\/encash$/);
    if (method === 'POST' && tdMatureMatch) {
      requireAuth(user);
      const tdId = Number(tdMatureMatch[1]);

      const result = runInTransaction(db, () => {
        const td = db.prepare('SELECT * FROM term_deposits WHERE id = ?').get(tdId);
        if (!td) throw new HttpError(404, 'Term deposit not found.');
        if (user.role !== 'admin' && td.user_id !== user.id) throw new HttpError(403, 'Access denied.');
        if (td.status !== 'active') throw new HttpError(400, 'This deposit has already been encashed.');

        const acc = getAccountAccessible(db, td.linked_account_id, user);
        if (acc.status !== 'active') throw new HttpError(400, 'Linked account is not active.');

        const today = new Date().toISOString().slice(0, 10);
        const isFullyMatured = td.scheme_type === 'FDR'
          ? today >= td.maturity_date
          : td.installments_paid >= td.tenure_months;

        // Early encashment returns total deposited minus small penalty; full maturity pays full maturity amount
        const payout = isFullyMatured
          ? td.maturity_amount
          : roundMoney(td.total_deposited * (1 - config.LIMITS.EARLY_ENCASH_PENALTY_RATE));

        const newBal = roundMoney(acc.balance + payout);
        const ref = generateRef(td.scheme_type === 'FDR' ? 'FRM' : 'DPM');
        const status = isFullyMatured ? 'matured' : 'encashed';
        const nowSql = new Date().toISOString().slice(0, 19).replace('T', ' ');

        db.prepare('UPDATE accounts SET balance = ? WHERE id = ?').run(newBal, acc.id);
        db.prepare('UPDATE term_deposits SET status = ?, closed_at = ? WHERE id = ?').run(status, nowSql, td.id);
        db.prepare(`
          INSERT INTO transactions (reference_no, account_id, type, direction, amount, balance_after, description, performed_by)
          VALUES (?, ?, ?, 'CREDIT', ?, ?, ?, ?)
        `).run(
          ref,
          acc.id,
          td.scheme_type === 'FDR' ? 'FDR_MATURE' : 'DPS_MATURE',
          payout,
          newBal,
          `${td.deposit_number} ${isFullyMatured ? 'maturity payout' : 'early encashment'}`,
          user.id
        );

        notify(db, td.user_id, `${td.deposit_number} ${isFullyMatured ? 'Matured' : 'Encashed'}`, `Credited ${config.CURRENCY_SYMBOL}${payout.toLocaleString('en-US', { minimumFractionDigits: 2 })} to ${acc.account_number}.`, 'success');
        logAudit(db, { actor: user, action: `${td.scheme_type}_ENCASH`, entity: 'term_deposit', entityId: td.deposit_number, details: `${status} payout BDT ${payout} to ${acc.account_number}`, ip });
        return { term_deposit: db.prepare('SELECT * FROM term_deposits WHERE id = ?').get(td.id), payout, early: !isFullyMatured, reference_no: ref };
      });

      emitToUser(result.term_deposit.user_id, 'term_deposit_updated', { deposit_number: result.term_deposit.deposit_number });
      emitToAdmins('admin_updated', { scope: 'term_deposits', message: `${result.term_deposit.deposit_number} encashed` });
      return sendJson(res, 200, result);
    }

    // -------------------------------------------------------------
    // Notifications
    // -------------------------------------------------------------
    if (method === 'GET' && pathname === '/api/notifications') {
      requireAuth(user);
      const rows = db.prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 30').all(user.id);
      return sendJson(res, 200, { notifications: rows });
    }

    if (method === 'POST' && pathname === '/api/notifications/read-all') {
      requireAuth(user);
      db.prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ?').run(user.id);
      emitToUser(user.id, 'notifications_read', {});
      return sendJson(res, 200, { ok: true });
    }

    // -------------------------------------------------------------
    // Admin Endpoints
    // -------------------------------------------------------------
    if (method === 'GET' && pathname === '/api/admin/overview') {
      requireAdmin(user);
      const totalDeposits = roundMoney(db.prepare("SELECT COALESCE(SUM(balance), 0) AS s FROM accounts WHERE status != 'closed'").get().s);
      const totalAccounts = db.prepare('SELECT COUNT(*) AS c FROM accounts').get().c;
      const activeAccounts = db.prepare("SELECT COUNT(*) AS c FROM accounts WHERE status = 'active'").get().c;
      const frozenAccounts = db.prepare("SELECT COUNT(*) AS c FROM accounts WHERE status = 'frozen'").get().c;
      const totalCustomers = db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'customer'").get().c;
      const pendingLoans = db.prepare("SELECT COUNT(*) AS c FROM loans WHERE status = 'pending'").get().c;
      const activeLoanPortfolio = roundMoney(db.prepare("SELECT COALESCE(SUM(remaining_balance), 0) AS s FROM loans WHERE status = 'approved'").get().s);
      const activeTermDeposits = roundMoney(db.prepare("SELECT COALESCE(SUM(total_deposited), 0) AS s FROM term_deposits WHERE status = 'active'").get().s);
      const txCount = db.prepare('SELECT COUNT(*) AS c FROM transactions').get().c;

      const byAccountType = db.prepare(`
        SELECT account_type, COUNT(*) AS count, COALESCE(SUM(balance), 0) AS total_balance
        FROM accounts
        GROUP BY account_type
      `).all().map((r) => ({ ...r, total_balance: roundMoney(r.total_balance) }));

      const monthly = db.prepare(`
        SELECT
          strftime('%Y-%m', created_at) AS month,
          COALESCE(SUM(CASE WHEN direction = 'CREDIT' THEN amount ELSE 0 END), 0) AS credits,
          COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN amount ELSE 0 END), 0) AS debits
        FROM transactions
        GROUP BY strftime('%Y-%m', created_at)
        ORDER BY month DESC
        LIMIT 6
      `).all().reverse().map((m) => ({
        month: m.month,
        credits: roundMoney(m.credits),
        debits: roundMoney(m.debits),
      }));

      return sendJson(res, 200, {
        kpis: {
          total_deposits: totalDeposits,
          total_accounts: totalAccounts,
          active_accounts: activeAccounts,
          frozen_accounts: frozenAccounts,
          total_customers: totalCustomers,
          pending_loans: pendingLoans,
          active_loan_portfolio: activeLoanPortfolio,
          active_term_deposits: activeTermDeposits,
          transaction_count: txCount,
        },
        by_account_type: byAccountType,
        monthly_cashflow: monthly,
      });
    }

    if (method === 'GET' && pathname === '/api/admin/users') {
      requireAdmin(user);
      const q = (url.searchParams.get('q') || '').trim();
      const params = [];
      let where = '';
      if (q) {
        where = 'WHERE u.full_name LIKE ? OR u.email LIKE ? OR u.phone LIKE ?';
        const like = `%${q}%`;
        params.push(like, like, like);
      }
      const rows = db.prepare(`
        SELECT u.id, u.full_name, u.email, u.phone, u.nid, u.address, u.role, u.status, u.created_at,
               COUNT(a.id) AS account_count,
               COALESCE(SUM(a.balance), 0) AS total_balance
        FROM users u
        LEFT JOIN accounts a ON a.user_id = u.id
        ${where}
        GROUP BY u.id
        ORDER BY u.created_at DESC
      `).all(...params).map((r) => ({ ...r, total_balance: roundMoney(r.total_balance) }));
      return sendJson(res, 200, { users: rows });
    }

    const adminUserStatusMatch = pathname.match(/^\/api\/admin\/users\/(\d+)\/status$/);
    if (method === 'PATCH' && adminUserStatusMatch) {
      requireAdmin(user);
      const targetId = Number(adminUserStatusMatch[1]);
      if (targetId === user.id) throw new HttpError(400, 'You cannot suspend your own administrator account.');
      const body = await readJsonBody(req);
      const status = String(body.status || '').toLowerCase();
      if (!['active', 'suspended'].includes(status)) throw new HttpError(400, 'Status must be active or suspended.');
      const target = db.prepare('SELECT * FROM users WHERE id = ?').get(targetId);
      if (!target) throw new HttpError(404, 'User not found.');
      db.prepare('UPDATE users SET status = ? WHERE id = ?').run(status, targetId);
      if (status === 'suspended') {
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(targetId);
        disconnectUser(targetId, 'Your account has been suspended by the bank administrator.');
      }
      logAudit(db, { actor: user, action: 'USER_STATUS_CHANGE', entity: 'user', entityId: target.email, details: `Set user status to ${status}`, ip });
      emitToAdmins('admin_updated', { scope: 'users', message: `User ${target.email} set to ${status}` });
      return sendJson(res, 200, { ok: true, status });
    }

    if (method === 'GET' && pathname === '/api/admin/accounts') {
      requireAdmin(user);
      const q = (url.searchParams.get('q') || '').trim();
      const params = [];
      let where = '';
      if (q) {
        where = 'WHERE a.account_number LIKE ? OR a.title LIKE ? OR u.full_name LIKE ? OR u.email LIKE ?';
        const like = `%${q}%`;
        params.push(like, like, like, like);
      }
      const rows = db.prepare(`
        SELECT a.*, u.full_name AS owner_name, u.email AS owner_email
        FROM accounts a
        JOIN users u ON u.id = a.user_id
        ${where}
        ORDER BY a.created_at DESC, a.id DESC
      `).all(...params);
      return sendJson(res, 200, { accounts: rows });
    }

    if (method === 'GET' && pathname === '/api/admin/loans') {
      requireAdmin(user);
      const status = (url.searchParams.get('status') || '').toLowerCase();
      const clauses = [];
      const params = [];
      if (status && status !== 'all') {
        clauses.push('l.status = ?');
        params.push(status);
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = db.prepare(`
        SELECT l.*, u.full_name AS owner_name, u.email AS owner_email, a.account_number
        FROM loans l
        JOIN users u ON u.id = l.user_id
        JOIN accounts a ON a.id = l.account_id
        ${where}
        ORDER BY CASE l.status WHEN 'pending' THEN 0 ELSE 1 END, l.created_at DESC
      `).all(...params);
      return sendJson(res, 200, { loans: rows });
    }

    if (method === 'GET' && pathname === '/api/admin/transactions') {
      requireAdmin(user);
      const q = (url.searchParams.get('q') || '').trim();
      const type = (url.searchParams.get('type') || '').toUpperCase();
      const clauses = [];
      const params = [];
      if (type && type !== 'ALL') {
        clauses.push('t.type = ?');
        params.push(type);
      }
      if (q) {
        clauses.push('(t.reference_no LIKE ? OR t.description LIKE ? OR a.account_number LIKE ? OR u.full_name LIKE ?)');
        const like = `%${q}%`;
        params.push(like, like, like, like);
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = db.prepare(`
        SELECT t.*, a.account_number, u.full_name AS owner_name
        FROM transactions t
        JOIN accounts a ON a.id = t.account_id
        JOIN users u ON u.id = a.user_id
        ${where}
        ORDER BY t.created_at DESC, t.id DESC
        LIMIT 150
      `).all(...params);
      return sendJson(res, 200, { transactions: rows });
    }

    if (method === 'GET' && pathname === '/api/admin/audit-logs') {
      requireAdmin(user);
      const rows = db.prepare('SELECT * FROM audit_logs ORDER BY created_at DESC, id DESC LIMIT 120').all();
      return sendJson(res, 200, { logs: rows });
    }

    throw new HttpError(404, `API endpoint not found: ${method} ${pathname}`);
  } catch (err) {
    if (err instanceof HttpError) {
      return sendJson(res, err.status, { error: err.message });
    }
    console.error('[API Error]', method, pathname, err);
    return sendJson(res, 500, { error: 'An unexpected server error occurred.' });
  }
}

module.exports = { handleApi };
