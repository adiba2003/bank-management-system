'use strict';

/**
 * In-memory Server-Sent Events (SSE) hub for real-time banking updates.
 * Scopes events strictly to authenticated users (and admin-only broadcasts).
 */

const clients = new Set();

function formatSse(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function addClient({ res, userId, role }) {
  const client = {
    res,
    userId: Number(userId),
    role,
    closed: false,
  };

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
  res.write(formatSse('connected', {
    ok: true,
    server_time: new Date().toISOString(),
  }));

  clients.add(client);

  const heartbeat = setInterval(() => {
    if (client.closed) {
      clearInterval(heartbeat);
      return;
    }
    try {
      res.write(`: ping ${Date.now()}\n\n`);
    } catch (_) {
      cleanup();
    }
  }, 25000);

  if (typeof heartbeat.unref === 'function') {
    heartbeat.unref();
  }

  function cleanup() {
    if (client.closed) return;
    client.closed = true;
    clearInterval(heartbeat);
    clients.delete(client);
    try {
      res.end();
    } catch (_) {
      // ignore close errors
    }
  }

  res.on('close', cleanup);
  res.on('error', cleanup);

  return cleanup;
}

function emitToUser(userId, event, payload = {}) {
  const targetId = Number(userId);
  const frame = formatSse(event, { ...payload, timestamp: new Date().toISOString() });
  for (const client of clients) {
    if (client.closed || client.userId !== targetId) continue;
    try {
      client.res.write(frame);
    } catch (_) {
      client.closed = true;
      clients.delete(client);
    }
  }
}

function emitToAdmins(event, payload = {}) {
  const frame = formatSse(event, { ...payload, timestamp: new Date().toISOString() });
  for (const client of clients) {
    if (client.closed || client.role !== 'admin') continue;
    try {
      client.res.write(frame);
    } catch (_) {
      client.closed = true;
      clients.delete(client);
    }
  }
}

function disconnectUser(userId, reason = 'Your session was terminated.') {
  const targetId = Number(userId);
  const frame = formatSse('force_logout', { reason, timestamp: new Date().toISOString() });
  for (const client of clients) {
    if (client.closed || client.userId !== targetId) continue;
    try {
      client.res.write(frame);
      client.res.end();
    } catch (_) {
      // ignore
    }
    client.closed = true;
    clients.delete(client);
  }
}

function closeAllClients() {
  for (const client of clients) {
    if (client.closed) continue;
    client.closed = true;
    try {
      client.res.end();
    } catch (_) {
      // ignore
    }
  }
  clients.clear();
}

function getConnectedCount() {
  return clients.size;
}

module.exports = {
  addClient,
  emitToUser,
  emitToAdmins,
  disconnectUser,
  closeAllClients,
  getConnectedCount,
};
