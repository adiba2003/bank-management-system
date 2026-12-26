'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

// Isolate test database in a temporary directory
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'padmatrust-rt-test-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_PATH = path.join(tmpDir, 'test.db');

const { createServer } = require('../server');
const { closeDb } = require('../src/db');
const { closeAllClients } = require('../src/realtime');

function makeClient(baseUrl) {
  let cookie = '';
  const req = async function (pathname, { method = 'GET', body } = {}) {
    const res = await fetch(`${baseUrl}${pathname}`, {
      method,
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      cookie = setCookie.split(';')[0];
    }
    const contentType = res.headers.get('content-type') || '';
    const payload = contentType.includes('application/json')
      ? await res.json()
      : Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, data: payload };
  };
  req.getCookie = () => cookie;
  return req;
}

function listenSse(port, cookie) {
  return new Promise((resolve, reject) => {
    const events = [];
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/api/events',
      headers: { Cookie: cookie },
    }, (res) => {
      if (res.statusCode !== 200) {
        return reject(new Error(`SSE failed with status ${res.statusCode}`));
      }
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        const blocks = buf.split('\n\n');
        buf = blocks.pop() || '';
        for (const block of blocks) {
          const lines = block.split('\n');
          const evLine = lines.find((l) => l.startsWith('event:'));
          const dataLine = lines.find((l) => l.startsWith('data:'));
          if (evLine && dataLine) {
            events.push({
              event: evLine.slice(6).trim(),
              data: JSON.parse(dataLine.slice(5).trim()),
            });
          }
        }
      });
      resolve({
        events,
        close: () => {
          req.destroy();
          res.destroy();
        },
      });
    });
    req.on('error', () => {});
    req.end();
  });
}

async function waitFor(predicate, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

async function run() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  let sseReceiver = null;
  let sseAdmin = null;

  try {
    const guest = makeClient(baseUrl);
    const admin = makeClient(baseUrl);
    const alice = makeClient(baseUrl);
    const bob = makeClient(baseUrl);

    // 1. Fresh DB must have zero demo accounts and require setup
    let res = await guest('/api/health');
    assert.equal(res.status, 200);
    assert.equal(res.data.needs_setup, true, 'Fresh DB must require first-time admin setup');

    res = await guest('/api/config');
    assert.equal(res.data.needsSetup, true);

    res = await guest('/api/events');
    assert.equal(res.status, 401, 'SSE stream must require auth');

    // 2. First-time Admin setup works once, then locks
    res = await admin('/api/auth/setup', {
      method: 'POST',
      body: {
        full_name: 'Primary Admin',
        email: 'boss@mybank.local',
        phone: '+8801700000001',
        password: 'MasterPassword123',
      },
    });
    assert.equal(res.status, 201);
    assert.equal(res.data.user.role, 'admin');

    res = await guest('/api/auth/setup', {
      method: 'POST',
      body: {
        full_name: 'Intruder',
        email: 'hack@mybank.local',
        password: 'Password123',
      },
    });
    assert.equal(res.status, 403, 'Setup must be permanently locked once initialized');

    res = await guest('/api/health');
    assert.equal(res.data.needs_setup, false);

    // 3. Open live Admin SSE stream
    sseAdmin = await listenSse(port, admin.getCookie());
    assert.ok(await waitFor(() => sseAdmin.events.some((e) => e.event === 'connected')));

    // 4. Register two real customers (no demo accounts)
    res = await alice('/api/auth/register', {
      method: 'POST',
      body: {
        full_name: 'Alice Rahman',
        email: 'alice@realbank.test',
        password: 'AlicePassword1',
        account_type: 'SAVINGS',
        initial_deposit: 50000,
      },
    });
    assert.equal(res.status, 201);
    const aliceAccNo = res.data.account_number;
    assert.ok(await waitFor(() => sseAdmin.events.some((e) => e.event === 'admin_updated' && e.data.scope === 'users')));

    res = await bob('/api/auth/register', {
      method: 'POST',
      body: {
        full_name: 'Bob Karim',
        email: 'bob@realbank.test',
        password: 'BobPassword1',
        account_type: 'CURRENT',
        initial_deposit: 10000,
      },
    });
    assert.equal(res.status, 201);
    const bobAccNo = res.data.account_number;

    // Customer cannot access admin overview
    res = await alice('/api/admin/overview');
    assert.equal(res.status, 403);

    // Open live SSE stream for Bob (receiver)
    sseReceiver = await listenSse(port, bob.getCookie());
    assert.ok(await waitFor(() => sseReceiver.events.some((e) => e.event === 'connected')));

    // 5. Alice deposits, withdraws, checks overdraft & transfers live to Bob
    const aliceAcc = (await alice('/api/accounts')).data.accounts[0];
    res = await alice('/api/transactions/deposit', {
      method: 'POST',
      body: { account_id: aliceAcc.id, amount: 10000, description: 'Real cash deposit' },
    });
    assert.equal(res.status, 201);
    assert.equal(res.data.balance, 60000);

    res = await alice('/api/transactions/withdraw', {
      method: 'POST',
      body: { account_id: aliceAcc.id, amount: 5000, description: 'Real ATM withdraw' },
    });
    assert.equal(res.status, 201);
    assert.equal(res.data.balance, 55000);

    res = await alice('/api/transactions/withdraw', {
      method: 'POST',
      body: { account_id: aliceAcc.id, amount: 9999999, description: 'Overdraft test' },
    });
    assert.equal(res.status, 400);

    // Verify recipient name before transfer
    res = await alice(`/api/accounts/lookup?account_number=${bobAccNo}`);
    assert.equal(res.status, 200);
    assert.equal(res.data.account.owner_name, 'Bob Karim');

    // Transfer Alice -> Bob and confirm Bob gets real-time SSE events!
    res = await alice('/api/transactions/transfer', {
      method: 'POST',
      body: {
        from_account_id: aliceAcc.id,
        to_account_number: bobAccNo,
        amount: 7500,
        description: 'Live payment',
      },
    });
    assert.equal(res.status, 201);
    assert.equal(res.data.from_balance, 47500);

    const gotLiveCredit = await waitFor(() =>
      sseReceiver.events.some((e) => e.event === 'transaction_created' && e.data.type === 'TRANSFER_IN' && e.data.amount === 7500)
    );
    assert.ok(gotLiveCredit, 'Receiver must receive TRANSFER_IN event in real time over SSE');

    const bobAcc = (await bob('/api/accounts')).data.accounts[0];
    assert.equal(bobAcc.balance, 17500);

    // 6. Statements: JSON, CSV, PDF
    res = await alice(`/api/statements/${aliceAcc.id}/csv`);
    assert.equal(res.status, 200);
    assert.ok(res.data.toString('utf8').includes('Live payment'));

    res = await alice(`/api/statements/${aliceAcc.id}/pdf`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/pdf');
    assert.ok(res.data.toString('utf8').startsWith('%PDF-1.4'));

    // 7. Loan Apply -> Live Admin Event -> Approve -> Repay
    res = await alice('/api/loans/apply', {
      method: 'POST',
      body: {
        loan_type: 'PERSONAL',
        account_id: aliceAcc.id,
        principal: 25000,
        term_months: 12,
        purpose: 'Equipment',
      },
    });
    assert.equal(res.status, 201);
    const loanId = res.data.loan.id;
    assert.ok(await waitFor(() => sseAdmin.events.some((e) => e.event === 'admin_updated' && e.data.scope === 'loans')));

    res = await admin(`/api/loans/${loanId}/decision`, {
      method: 'PATCH',
      body: { decision: 'approve', admin_note: 'Approved live' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.loan.status, 'approved');

    res = await alice(`/api/loans/${loanId}/repay`, {
      method: 'POST',
      body: { account_id: aliceAcc.id, amount: 3000 },
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.loan.amount_paid, 3000);

    // 8. Admin suspend pushes real-time force_logout to Bob
    const bobId = (await admin('/api/admin/users')).data.users.find((u) => u.email === 'bob@realbank.test').id;
    res = await admin(`/api/admin/users/${bobId}/status`, {
      method: 'PATCH',
      body: { status: 'suspended' },
    });
    assert.equal(res.status, 200);
    assert.ok(await waitFor(() => sseReceiver.events.some((e) => e.event === 'force_logout')));

    res = await bob('/api/accounts');
    assert.equal(res.status, 401, 'Suspended user session must be revoked');

    // 9. Static SPA page contains no demo login buttons
    res = await guest('/');
    assert.equal(res.status, 200);
    const html = res.data.toString('utf8');
    assert.ok(html.includes('PadmaTrust Bank PLC'));
    const appJs = (await guest('/app.js')).data.toString('utf8');
    assert.ok(!appJs.includes('adiba@example.com'), 'No hardcoded demo email allowed in app.js');
    assert.ok(!appJs.includes('Quick Demo Login'), 'No demo login box allowed in app.js');

    console.log('ALL REAL-TIME SMOKE TESTS PASSED (9/9 groups).');
  } finally {
    if (sseReceiver) sseReceiver.close();
    if (sseAdmin) sseAdmin.close();
    closeAllClients();
    server.close();
    closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('SMOKE TEST FAILED:', err);
  process.exit(1);
});
