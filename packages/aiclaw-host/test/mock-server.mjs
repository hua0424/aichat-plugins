import { createServer } from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';

const MAX_TEXT = 262144;
const sha = data => createHash('sha256').update(data).digest('hex');
const encode = (type, payload, requestId) => JSON.stringify({ v: 2, type, requestId, payload });

async function json(req) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 2 * 1024 * 1024) throw Error('request too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

export async function createMock({ now = Date.now } = {}) {
  const instances = new Map();
  const tokens = new Map();
  const tickets = new Map();
  const deliveries = new Map();
  const runs = new Map();
  const sockets = new Map();
  const counters = { acks: 0, receiptQueries: 0, grants: 0, resultPosts: 0, replies: 0,
    downloads: 0, connections: 0, logins: 0, profiles: 0, tickets: 0, auths: 0 };
  const resultAttempts = [];
  const rooms = new Map();
  const attachmentReads = [];
  const frames = [];
  const faults = { dropAck: 0, dropReceipt: 0, dropResult: 0, dropAttachment: 0, wrongReady: false, wrongProfile: false };
  const rpc = new Map();

  function addInstance(id, secret, configVersion = '1') {
    instances.set(id, { id, secret, configVersion, active: true, revision: 1 });
  }
  function revoke(id) {
    const instance = instances.get(id);
    instance.active = false;
    instance.revision++;
    const socket = sockets.get(id)?.ws;
    if (socket) {
      socket.send(encode('ws.reconnect', { reason: 'SESSION_REVOKED', retryAfterMs: 0 }));
      socket.close();
    }
  }
  const send = (connection, type, payload, requestId) => connection.ws.send(encode(type, payload, requestId));
  const authorized = (record, id) => record?.input.targetAiclawId === id && !record.revoked && instances.get(id)?.active;
  function trigger({ id = 'a', deliveryId, roomId = 'room', text = 'hello', configVersion = '1',
    deadline = now() + 60_000, media, kind = 'IMAGE' }) {
    const connection = sockets.get(id);
    if (!connection || connection.ws.readyState !== WebSocket.OPEN) throw Error('missing connection');
    const existing = deliveries.get(deliveryId);
    if (existing) {
      send(connection, 'aiclaw.trigger', existing.input);
      return existing;
    }
    const time = new Date(now()).toISOString();
    const attachment = media && { attachmentId: `attachment-${deliveryId}`, fileName: '../untrusted.png',
      contentType: media.mime ?? 'image/png', byteSize: media.bytes.length, sha256: media.hash ?? sha(media.bytes),
      expiresAt: new Date(now() + 72 * 3600_000).toISOString() };
    const input = {
      deliveryId, roomId, targetAiclawId: id, connectionEpoch: connection.epoch, triggerUserId: 'human',
      configVersion, handoverDeadline: new Date(deadline).toISOString(),
      message: { messageId: `message-${deliveryId}`, seq: '9007199254740993', senderType: 'HUMAN', senderId: 'human',
        kind: media ? kind : 'TEXT', body: attachment ?? { text }, mentions: [], committedAt: time },
    };
    const record = { input, deadline, media, attachment, revoked: false };
    deliveries.set(deliveryId, record);
    send(connection, 'aiclaw.trigger', input);
    return record;
  }

  function settle(record, payload) {
    const { state, result, failureCode } = payload;
    let body = '';
    if (state === 'COMPLETED') {
      if (result?.kind !== 'TEXT' || typeof result.body?.text !== 'string') return [400, 'INVALID_ARGUMENT'];
      body = result.body.text;
      if (Buffer.byteLength(body) > MAX_TEXT || body.includes('\r') || body.startsWith('\uFEFF') ||
          Buffer.from(body).toString() !== body) return [400, 'INVALID_ARGUMENT'];
    } else if (state === 'FAILED') {
      if (typeof failureCode !== 'string' || !failureCode || [...failureCode].length > 64) return [400, 'INVALID_ARGUMENT'];
      body = failureCode;
    } else if (state !== 'CANCELLED' && state !== 'NO_REPLY') return [400, 'INVALID_ARGUMENT'];
    const digest = sha(state + '\n' + body);
    if (record.final) return record.final.digest === digest ? [200, record.final.pointer] : [409, 'RUN_RESULT_CONFLICT'];
    const { roomId, message } = record.input;
    const pointer = { runId: record.runId, state, roomId, inReplyTo: message.messageId, terminal: true };
    if (state === 'COMPLETED') {
      const seq = (rooms.get(roomId) ?? 0n) + 1n;
      rooms.set(roomId, seq);
      pointer.replySeq = String(seq);
      pointer.replyMessageId = 'reply-' + ++counters.replies;
    }
    record.final = { digest, pointer, text: body };
    return [200, pointer];
  }

  const server = createServer(async (req, res) => {
    const requestId = randomUUID();
    const reply = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'X-Request-Id': requestId });
      res.end(JSON.stringify(status >= 400 ? { requestId, error: { code: data, message: data } } : data));
    };
    try {
      const url = new URL(req.url, 'http://mock');
      if (req.method === 'POST' && url.pathname === '/api/v2/plugin/session') {
        counters.logins++;
        const { aiclawId, instanceSecret } = await json(req);
        const instance = instances.get(aiclawId);
        if (!instance?.active || instance.secret !== instanceSecret) return reply(401, 'UNAUTHORIZED');
        const accessToken = randomUUID();
        const expiry = now() + 24 * 3600_000;
        tokens.set(accessToken, { id: aiclawId, revision: instance.revision, expiry });
        return reply(200, { aiclawId, accessToken, expiresAt: new Date(expiry).toISOString(), capabilities: { maxTextBytes: MAX_TEXT } });
      }
      const token = tokens.get(req.headers.authorization?.slice(7));
      const instance = instances.get(token?.id);
      if (!req.headers.authorization?.startsWith('Bearer ') || !instance?.active || token.revision !== instance.revision ||
          token.expiry <= now()) return reply(401, 'UNAUTHORIZED');
      if (req.method === 'GET' && url.pathname === '/api/v2/plugin/profile') {
        counters.profiles++;
        if (faults.profile401 > 0) { faults.profile401--; return reply(401, 'UNAUTHORIZED'); }
        await faults.beforeProfile?.();
        if (res.destroyed) return;
        return reply(200, { aiclawId: faults.wrongProfile ? 'bad-profile-private-value' : instance.id,
          configVersion: instance.configVersion, displayName: instance.id, persona: instance.persona ?? null });
      }
      if (req.method === 'POST' && url.pathname === '/api/v2/realtime/tickets') {
        counters.tickets++;
        if (faults.ticket401 > 0) { faults.ticket401--; return reply(401, 'UNAUTHORIZED'); }
        if ((await json(req)).channel !== 'plugin') return reply(400, 'INVALID_ARGUMENT');
        const ticket = randomUUID();
        const expiry = now() + (faults.ticketLifetimeMs ?? 30_000);
        if (faults.rejectTickets > 0) { faults.rejectTickets--; tickets.set(ticket, { token, expiry: now() }); }
        else tickets.set(ticket, { token, expiry });
        return reply(200, { ticket, expiresAt: new Date(expiry).toISOString() });
      }
      const runMatch = /^\/api\/v2\/plugin\/runs\/([^/]+)\/result$/.exec(url.pathname);
      if (runMatch && req.method === 'POST') {
        const record = runs.get(decodeURIComponent(runMatch[1]));
        const body = await json(req);
        const { connectionEpoch, ...payload } = body;
        const attempt = { runId: record?.runId, connectionEpoch, payload };
        resultAttempts.push(attempt);
        await faults.beforeResult?.(attempt);
        if (!authorized(record, instance.id) || body.connectionEpoch !== sockets.get(instance.id)?.epoch) {
          attempt.status = 404;
          return reply(404, 'RUN_NOT_FOUND');
        }
        counters.resultPosts++;
        const [status, data] = settle(record, body);
        attempt.status = status;
        if (status === 200 && faults.dropResult > 0) { faults.dropResult--; return res.destroy(); }
        return reply(status, data);
      }
      const mediaMatch = /^\/api\/v2\/plugin\/deliveries\/([^/]+)\/attachments\/([^/]+)\/content$/.exec(url.pathname);
      if (mediaMatch && (req.method === 'GET' || req.method === 'HEAD')) {
        const record = deliveries.get(decodeURIComponent(mediaMatch[1]));
        if (!authorized(record, instance.id) || !record.attachment ||
            record.attachment.attachmentId !== decodeURIComponent(mediaMatch[2])) return reply(404, 'ATTACHMENT_NOT_FOUND');
        if (now() >= Date.parse(record.attachment.expiresAt)) return reply(410, 'ATTACHMENT_EXPIRED');
        const { bytes } = record.media;
        const range = req.method === 'GET' && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
        let start = 0;
        let end = bytes.length - 1;
        let status = 200;
        const headers = { 'Content-Type': record.attachment.contentType, 'Cache-Control': 'private, no-store',
          'Accept-Ranges': 'bytes' };
        if (range && (range[1] || range[2])) {
          start = range[1] ? Number(range[1]) : Math.max(0, bytes.length - Number(range[2]));
          end = range[1] && range[2] ? Math.min(end, Number(range[2])) : end;
          if (start > end) {
            res.writeHead(416, { ...headers, 'Content-Range': `bytes */${bytes.length}` });
            return res.end();
          }
          status = 206;
          headers['Content-Range'] = `bytes ${start}-${end}/${bytes.length}`;
        }
        res.writeHead(status, { ...headers, 'Content-Length': end - start + 1 + (faults.attachmentLengthDelta ?? 0) });
        if (req.method === 'HEAD') return res.end();
        counters.downloads++;
        attachmentReads.push({ deliveryId: record.input.deliveryId, range: req.headers.range });
        if (faults.dropAttachment > 0 && end > start) {
          faults.dropAttachment--;
          res.write(bytes.subarray(start, start + 2));
          setTimeout(() => res.destroy(), 100);
          return;
        }
        return res.end(bytes.subarray(start, end + 1));
      }
      reply(404, 'NOT_FOUND');
    } catch {
      if (!res.headersSent) reply(400, 'INVALID_ARGUMENT');
      else res.destroy();
    }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/ws/plugin') return socket.destroy();
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws));
  });
  wss.on('connection', ws => {
    let connection;
    const timer = setTimeout(() => ws.terminate(), 5000);
    ws.on('error', () => {});
    ws.on('close', () => clearTimeout(timer));
    ws.on('message', (raw, binary) => {
      if (binary) return ws.terminate();
      let data;
      try { data = JSON.parse(raw.toString()); } catch { return ws.terminate(); }
      if (data.v !== 2 || !data.payload) return ws.terminate();
      const { type, payload, requestId } = data;
      frames.push({ type, requestId, deliveryId: payload.deliveryId, runId: payload.runId });
      if (!connection) {
        if (type !== 'ws.auth') return ws.terminate();
        counters.auths++;
        const ticket = tickets.get(payload.ticket);
        tickets.delete(payload.ticket);
        const instance = instances.get(ticket?.token.id);
        if (!instance?.active || ticket.expiry <= now() || ticket.token.expiry <= now() ||
            ticket.token.revision !== instance.revision) {
          ws.send(encode('ws.error', { code: 'WS_AUTH_FAILED', message: 'Invalid ticket', fatal: true }));
          return ws.close();
        }
        clearTimeout(timer);
        const { id } = instance;
        const old = sockets.get(id);
        if (old?.ws.readyState === WebSocket.OPEN) {
          send(old, 'ws.reconnect', { reason: 'CONNECTION_REPLACED', retryAfterMs: 0 });
          old.ws.close();
        }
        connection = { id, ws, epoch: 'epoch-' + ++counters.connections };
        sockets.set(id, connection);
        return send(connection, 'ws.ready', { actorId: faults.wrongReady ? 'bad-ready-private-value' : id,
          actorType: 'AICLAW', connectionEpoch: connection.epoch, serverTime: new Date(now()).toISOString(), heartbeatIntervalMs: 25000 });
      }
      if (sockets.get(connection.id) !== connection || !instances.get(connection.id)?.active) return;
      if (type === 'ws.ping') return send(connection, 'ws.pong', {});
      if (type === 'aiclaw.received' || type === 'aiclaw.receipt.query') {
        const record = deliveries.get(payload.deliveryId);
        if (type === 'aiclaw.received') {
          counters.acks++;
          if (faults.dropAck > 0) { faults.dropAck--; return; }
          if (authorized(record, connection.id) && !record.runId && connection.epoch === record.input.connectionEpoch &&
              payload.connectionEpoch === connection.epoch && now() <= record.deadline) {
            record.runId = `run-${++counters.grants}`;
            runs.set(record.runId, record);
          }
          if (faults.dropReceipt > 0) { faults.dropReceipt--; return; }
        } else {
          counters.receiptQueries++;
          if (faults.dropQuery?.(payload.deliveryId)) return;
        }
        const runId = authorized(record, connection.id) && record.runId;
        return send(connection, 'aiclaw.receipt', { deliveryId: payload.deliveryId,
          ...(runId ? { state: 'RECEIVED', runId } : { state: 'NOT_FOUND' }) }, requestId);
      }
      const pending = rpc.get(requestId);
      if (pending?.connection === connection && pending.type === type &&
          (type !== 'run.snapshot' || pending.runId === payload.runId)) {
        rpc.delete(requestId);
        pending.resolve(payload);
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: `http://127.0.0.1:${server.address().port}`, instances, sockets, deliveries, counters, frames, faults, attachmentReads, resultAttempts,
    addInstance, revoke, trigger,
    disconnect(id) { sockets.get(id)?.ws.terminate(); },
    send(id, type, payload, requestId) { send(sockets.get(id), type, payload, requestId); },
    query(id, type, payload) {
      const expected = { 'run.query': 'run.snapshot', 'history.sessions.query': 'history.sessions.result',
        'history.records.query': 'history.records.result' }[type];
      const connection = sockets.get(id);
      const requestId = randomUUID();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { rpc.delete(requestId); reject(Error('RPC timed out')); }, 8000);
        rpc.set(requestId, { connection, type: expected, runId: payload.runId,
          resolve: data => { clearTimeout(timer); resolve(data); } });
        send(connection, type, payload, requestId);
      });
    },
    async close() {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const mock = await createMock();
  mock.addInstance('a', 'fixture-secret');
  console.log(JSON.stringify({ origin: mock.origin, aiclawId: 'a', instanceSecret: 'fixture-secret' }));
  const input = createInterface({ input: process.stdin });
  for await (const line of input) {
    try { console.log(JSON.stringify(mock.trigger(JSON.parse(line)).input)); }
    catch { console.error('Invalid test trigger or Host not ready'); }
  }
  await mock.close();
}
