import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { WebSocketServer, type WebSocket } from 'ws';
import { HttpWsServerAdapter } from '../src/adapters/http-ws-server-adapter.js';
import type { FatalDisconnectInfo } from '../src/ports/host-server-port.js';
import { gate } from './fakes/gate.js';

function frame(ws: WebSocket, type: string, payload: object, requestId?: string) {
  ws.send(JSON.stringify({ v: 2, type, payload, requestId }));
}

async function socketHost(t: TestContext, expire = false) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/ws/host' });
  await once(wss, 'listening');
  const addr = wss.address();
  assert.ok(addr && typeof addr === 'object');
  const adapter = new HttpWsServerAdapter({
    serverUrl: `http://127.0.0.1:${addr.port}`, hostId: 'host', hostSecret: 'secret', ackTimeoutMs: 100,
  });
  const stats = { logins: 0, tickets: 0, sockets: 0 };
  const expired = gate();
  let old = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/session')) return Response.json({ hostId: 'host', accessToken: String(++stats.logins) });
    const token = new Headers(init.headers).get('Authorization');
    const ticket = url.endsWith('/realtime/tickets');
    if (ticket) stats.tickets++;
    if (expire && token === 'Bearer 1') {
      if (++old === 2) expired.release();
      await expired.pending;
      return new Response('', { status: 401 });
    }
    return Response.json(ticket ? { ticket: 'ticket-' + token } : { ok: true });
  });
  const fatal = new Promise<FatalDisconnectInfo>(resolve => adapter.onFatalDisconnect(resolve));
  wss.on('connection', () => stats.sockets++);
  t.after(async () => {
    await adapter.disconnect();
    for (const ws of wss.clients) ws.terminate();
    await new Promise<void>(resolve => wss.close(() => resolve()));
  });
  async function auth() {
    const [ws] = await once(wss, 'connection') as [WebSocket];
    const [raw] = await once(ws, 'message');
    assert.deepEqual(JSON.parse(String(raw)), {
      v: 2, type: 'ws.auth', payload: { ticket: 'ticket-Bearer ' + stats.logins },
    });
    return ws;
  }
  async function ready(ws: WebSocket) {
    const connected = new Promise(resolve => adapter.onConnected(resolve));
    frame(ws, 'ws.ready', { connectionEpoch: 'e', actorId: 'host', actorType: 'HOST', heartbeatIntervalMs: 25_000 });
    await connected;
  }
  const first = auth();
  await Promise.all([
    adapter.connect(),
    ...(expire ? [adapter.connect(), adapter.readBotCapability('bot', { kind: 'profile' }, new AbortController().signal)] : []),
  ]);
  return { ws: await first, ready, auth, adapter, stats, fatal };
}

const timeout = { timeout: 8_000 };

test('#633 connect, WS ticket and capability 401s share a single login and one refresh', timeout, async t => {
  const { stats, ws, ready } = await socketHost(t, true);
  await ready(ws);
  assert.deepEqual(stats, { logins: 2, tickets: 2, sockets: 1 });
});

test('#633 SERVER_DRAINING honors retryAfterMs and reconnects using a fresh ticket', timeout, async t => {
  const { ws, ready, auth, stats } = await socketHost(t);
  await ready(ws);
  const next = auth();
  const start = performance.now();
  frame(ws, 'ws.reconnect', { reason: 'SERVER_DRAINING', retryAfterMs: 450 });
  await ready(await next);
  assert.ok(performance.now() - start >= 440);
  assert.deepEqual(stats, { logins: 1, tickets: 2, sockets: 2 });
});

for (const reason of ['CONNECTION_REPLACED', 'SESSION_REVOKED']) {
  test(`#633 ${reason} stops reconnecting`, timeout, async t => {
    const { ws, ready, stats, fatal } = await socketHost(t);
    await ready(ws);
    frame(ws, 'ws.reconnect', { reason });
    assert.deepEqual(await fatal, { reason, code: reason });
    assert.equal(stats.sockets, 1);
  });
}

test('#633 WS_AUTH_FAILED opens the circuit only after the third failure', timeout, async t => {
  const { ws, auth, stats, fatal } = await socketHost(t);
  let socket = ws;
  for (let i = 1; i <= 3; i++) {
    const next = i < 3 ? auth() : undefined;
    frame(socket, 'ws.error', { code: 'WS_AUTH_FAILED' });
    if (next) socket = await next;
  }
  assert.deepEqual(await fatal, { reason: 'WS_AUTH_FAILED', code: 'WS_AUTH_FAILED' });
  assert.equal(stats.sockets, 3);
});

test('#633 ws.error fatal true propagates server code and reason', timeout, async t => {
  const { ws, ready, fatal } = await socketHost(t);
  await ready(ws);
  frame(ws, 'ws.error', { code: 'STOP', message: 'disabled', fatal: true });
  assert.deepEqual(await fatal, { code: 'STOP', reason: 'disabled' });
});

test('#633 invalid ready actor is fatal WS_READY_INVALID', timeout, async t => {
  const { ws, fatal } = await socketHost(t);
  frame(ws, 'ws.ready', { connectionEpoch: 'e', actorId: 'another' });
  assert.equal((await fatal).code, 'WS_READY_INVALID');
});

test('#633 ws.auth closes an unready connection after exactly 5s', timeout, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { ws } = await socketHost(t);
  const closed = once(ws, 'close');
  t.mock.timers.tick(4999);
  await setImmediate();
  assert.equal(ws.readyState, ws.OPEN);
  t.mock.timers.tick(1);
  await closed;
});

test('#633 ws.pong extends the deadline, then three missing pongs close the socket', timeout, async t => {
  const { ws, ready, adapter } = await socketHost(t);
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  await ready(ws);
  const ping = async () => {
    const message = once(ws, 'message');
    t.mock.timers.tick(25_000);
    const [raw] = await message;
    assert.equal(JSON.parse(String(raw)).type, 'ws.ping');
  };
  await ping();
  const processed = new Promise(resolve => adapter.onScanRequest(resolve));
  frame(ws, 'ws.pong', {});
  frame(ws, 'host.scan.request', {}, 'sync');
  await processed;
  await ping();
  await ping();
  const closed = once(ws, 'close');
  t.mock.timers.tick(25_000);
  await closed;
});

test('#633 ackDelivery rejects on timeout and rejects pending receipts on disconnect', timeout, async t => {
  const { ws, adapter, ready } = await socketHost(t);
  await ready(ws);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const timed = assert.rejects(adapter.ackDelivery('d1', 'b'), /timed out for d1/);
  t.mock.timers.tick(100);
  await timed;
  const pending = assert.rejects(adapter.ackDelivery('d2', 'b'), /closed before delivery.receipt/);
  ws.terminate();
  await pending;
});
