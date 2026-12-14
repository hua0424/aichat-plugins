import { isUtf8 } from 'node:buffer';
import { createServer } from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';

import { markdownStore, protocol, visible } from './markdown-store.mjs';
import { imageProtocol, imageHeader, maxImage, inputRange, unsatisfiedRange } from './images.mjs';
import { socialProtocol, socialHeader } from './social.mjs';
import { groupHeader, groupProtocol } from './groups.mjs';
import { channelApi, channelProtocol } from './channels.mjs';
import { managementApi, managementProtocol, validResources } from './management.mjs';
import { cancelProtocol, questionProtocol, questionRpc } from './question-rpc.mjs';
import { previewProtocol, previewStore } from './preview-store.mjs';

const MAX_TEXT = 262144;
const sha = data => createHash('sha256').update(data).digest('hex');
const encode = (type, payload, requestId) => JSON.stringify({ v: 2, type, requestId, payload });

async function readJson(req, limit = 2 * 1024 * 1024, { strictUtf8 = false } = {}) {
  let bytes = 0;
  const chunks = [];
  // Keep the socket writable for the error envelope. reply() drains unread bytes.
  const input = strictUtf8 ? req.iterator({ destroyOnReturn: false }) : req;
  for await (const chunk of input) {
    bytes += chunk.length;
    if (bytes > limit) throw Error('request too large');
    chunks.push(chunk);
  }
  const data = Buffer.concat(chunks, bytes);
  if (strictUtf8 && !isUtf8(data)) throw Error('invalid UTF-8');
  return JSON.parse(data.toString());
}

export async function createMock({ now = Date.now, root, port = 0, limits, streaming = false, questions = false, management, channels, onGrant } = {}) {
  async function json(req, limit, options) {
    const body = await readJson(req, limit, options);
    faults.observeBody?.(req, body);
    return body;
  }
  const instances = new Map();
  const tokens = new Map();
  const tickets = new Map();
  const deliveries = new Map();
  const runs = new Map();
  // Reconnecting WS can reuse the same login, but a replacement process must
  // never acquire social authority from a durable, unfinished receipt.
  const socialOwners = new WeakMap();
  const sockets = new Map();
  const counters = { acks: 0, receiptQueries: 0, grants: 0, resultPosts: 0, replies: 0,
    downloads: 0, connections: 0, logins: 0, profiles: 0, tickets: 0, auths: 0 };
  const resultAttempts = [];
  const rooms = new Map();
  const attachmentReads = [];
  const frames = [];
  const faults = { dropAck: 0, dropReceipt: 0, dropResult: 0, dropAttachment: 0, wrongReady: false, wrongProfile: false };
  const rpc = new Map();
  const store = markdownStore({ root, now, limits, runs, faults });
  const previews = previewStore(now);
  for (const record of runs.values()) {
    deliveries.set(record.input.deliveryId, record);
    counters.grants++;
    const pointer = record.final?.pointer;
    if (pointer?.replySeq) {
      counters.replies++;
      const seq = BigInt(pointer.replySeq);
      if ((rooms.get(pointer.roomId) ?? 0n) < seq) rooms.set(pointer.roomId, seq);
    }
  }

  function addInstance(id, secret, configVersion = '1') {
    instances.set(id, { id, secret, configVersion, active: true, revision: 1 });
  }
  function revoke(id) {
    const instance = instances.get(id);
    instance.active = false;
    instance.revision++;
    for (const record of runs.values()) if (record.input.targetAiclawId === id) previews.release(record, true);
    const socket = sockets.get(id)?.ws;
    if (socket) {
      socket.send(encode('ws.reconnect', { reason: 'SESSION_REVOKED', retryAfterMs: 0 }));
      socket.close();
    }
  }
  const send = (connection, type, payload, requestId) => {
    const frame = encode(type, payload, requestId);
    faults.observeFrame?.(connection.ws, 'down', JSON.parse(frame));
    connection.ws.send(frame);
  };
  const authorized = (record, id) => record && record.input.targetAiclawId === id && visible(record) && instances.get(id)?.active &&
    deliveries.get(record.input.deliveryId) === record &&
    (!record.input.channel ? !(channels && instances.get(id).managed) : (record.sessionRef && channelService?.member(record, record.input.triggerUserId)));
  const interactions = questions && questionRpc({ runs, sockets, authorized, instances, now, send, json, faults });
  const admin = management && managementApi({ auth: management, root, instances, sockets, runs, faults,
    now, send, json, trigger });
  const channelService = channels && admin && channelApi({ auth: channels, owner: management.owner, root, instances, sockets, deliveries,
    current: admin.current, json, send, trigger, faults, validResources, store, previews, now, counters, attachmentReads });
  function trigger({ channel, user = 'human', resources = {}, id = 'a', deliveryId, roomId = 'room', text = 'hello', configVersion = '1',
    deadline = now() + 60_000, media, kind = 'IMAGE', transcript, voice }) {
    // The standalone fixture CLI also accepts user messages. Never project
    // voice as text when a caller supplies only a transcript.
    if (kind === 'VOICE' || kind === 'AUDIO' || transcript !== undefined || voice !== undefined ||
        media?.mime?.startsWith('audio/')) throw Error('VOICE_UNSUPPORTED');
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
      ...(channel ? { channel } : connection.token.management && { protocol: managementProtocol, resources }),
      deliveryId, roomId, targetAiclawId: id, connectionEpoch: connection.epoch, triggerUserId: user,
      configVersion, handoverDeadline: new Date(deadline).toISOString(),
      message: { messageId: `message-${deliveryId}`, seq: '9007199254740993', senderType: 'HUMAN', senderId: user,
        kind: media ? kind : 'TEXT', body: attachment ?? { text }, mentions: [], committedAt: time },
    };
    const record = { input, deadline, media, attachment, revoked: false, memberEpoch: 1, originalMemberEpoch: 1 };
    deliveries.set(deliveryId, record);
    if (!channel) send(connection, 'aiclaw.trigger', input);
    return record;
  }

  function settle(record, payload, enabled, imagesEnabled) {
    const image = payload.result?.kind === 'IMAGE';
    const markdown = payload.result?.kind === 'MARKDOWN_ATTACHMENT';
    if (payload.result && payload.state !== 'COMPLETED') return [400, 'INVALID_ARGUMENT'];
    store.collect();
    const { state, result, failureCode } = payload;
    let body = '';
    if (markdown || image) {
      if (!(image ? imagesEnabled : enabled) || state !== 'COMPLETED' || Object.keys(payload).length !== 2 ||
          Object.keys(result).length !== 2 || typeof result.body?.attachmentId !== 'string' ||
          !result.body.attachmentId || Object.keys(result.body).length !== 1) return [400, 'INVALID_ARGUMENT'];
      if (record.file?.attachmentId !== result.body.attachmentId || image !== Boolean(record.file.mime)) return [404, 'ATTACHMENT_NOT_FOUND'];
      body = (image ? ['IMAGE', record.file.mime] : ['MARKDOWN_ATTACHMENT'])
        .concat(record.file.byteSize, record.file.contentSha256).join('\n');
    } else if (state === 'COMPLETED') {
      if (result?.kind !== 'TEXT' || typeof result.body?.text !== 'string') return [400, 'INVALID_ARGUMENT'];
      body = result.body.text;
      if (Buffer.byteLength(body) > MAX_TEXT || body.includes('\r') || body.startsWith('\uFEFF') ||
          Buffer.from(body).toString() !== body) return [400, 'INVALID_ARGUMENT'];
    } else if (state === 'FAILED') {
      if (typeof failureCode !== 'string' || !failureCode || [...failureCode].length > 64) return [400, 'INVALID_ARGUMENT'];
      body = failureCode;
    } else if (state !== 'CANCELLED' && state !== 'NO_REPLY') return [400, 'INVALID_ARGUMENT'];
    const digest = sha(state + '\n' + body);
    if (record.final) return record.final.digest === digest && (markdown || image) === Boolean(record.event)
      ? [200, record.final.pointer] : [409, 'RUN_RESULT_CONFLICT'];
    if ((markdown || image) && (record.cleaned || store.expired(record))) return [410, 'ATTACHMENT_EXPIRED'];
    if ((markdown || image) && !store.available(record.file)) return [503, 'ATTACHMENT_UNAVAILABLE'];
    const { roomId, message } = record.input;
    const pointer = { runId: record.runId, state, roomId, inReplyTo: message.messageId, terminal: true };
    if (state === 'COMPLETED') {
      const seq = (rooms.get(roomId) ?? 0n) + 1n;
      pointer.replySeq = String(seq);
      pointer.replyMessageId = 'reply-' + (counters.replies + 1);
    }
    const final = { digest, pointer, ...(markdown || image ? {} : { text: body }), ...(state === 'FAILED' && { failureCode }) };
    try { store.commit(record, { final, ...(markdown || image ? { event: store.event(record, pointer) } : {}) }); }
    catch { return [503, 'ATTACHMENT_UNAVAILABLE']; }
    previews.release(record);
    if (pointer.replySeq) {
      rooms.set(roomId, BigInt(pointer.replySeq));
      counters.replies++;
    }
    return [200, pointer];
  }

  const server = createServer(async (req, res) => {
    faults.observeRequest?.(req);
    const requestId = randomUUID();
    const reply = (status, data) => {
      if (status === 429) res.setHeader('Retry-After', '1');
      // Let the HTTP parser discard rejected uploads. Resetting a socket mid-write
      // can hide a 429 (including Retry-After) behind a client-side transport error.
      if (!req.complete) {
        req.resume();
        if (status === 408 || status === 413) {
          res.setHeader('Connection', 'close');
          res.once('finish', () => req.destroy());
        }
      }
      faults.observeReply?.(req, status, data);
      res.writeHead(status, { 'Content-Type': 'application/json', 'X-Request-Id': requestId });
      res.end(JSON.stringify(status >= 400 ? { requestId, error: { code: data, message: data } } : data));
    };
    try {
      const url = new URL(req.url, 'http://mock');
      if (channelService?.social && url.pathname === '/api/v2/mock/friends')
        return await channelService.social.human(req, res, reply);
      if (channelService?.social && url.pathname === '/api/v2/mock/social/image')
        return await channelService.social.download(req, res, url, reply);
      if (channelService?.groups && url.pathname === '/api/v2/mock/groups')
        return await channelService.groups.handle(req, res, reply);
      const stage = /^\/api\/v2\/mock\/channels\/([^/]+)\/([^/]+)\/([^/]+)\/images$/.exec(url.pathname);
      if (channelService && stage) return await channelService.stage(req, res, ...stage.slice(1), reply);
      const channelPath = /^\/api\/v2\/mock\/channels\/([^/]+)$/.exec(url.pathname);
      if (channelService && channelPath) return await channelService.handle(req, res, channelPath[1], reply);
      if (admin && (url.pathname.startsWith('/api/v2/mock/management/') || url.pathname.startsWith('/api/v2/aiclaw/')))
        return await admin.handle(req, res, url, reply);
      if (req.method === 'POST' && url.pathname === '/api/v2/plugin/session') {
        counters.logins++;
        const { aiclawId, instanceSecret } = await json(req);
        const instance = instances.get(aiclawId);
        if (!instance?.active || instance.secret !== instanceSecret) return reply(401, 'UNAUTHORIZED');
        const managed = instance.managed && req.headers['x-aiclaw-management'] === managementProtocol;
        if (instance.managed && !managed) return reply(400, 'INVALID_PROTOCOL');
        const selected = managed && channelService && req.headers['x-aiclaw-channels'] === channelProtocol;
        if (managed && Boolean(channelService) !== Boolean(selected)) return reply(400, 'INVALID_PROTOCOL');
        const groups = selected && channelService.groups && groupHeader(req) ? groupProtocol : undefined;
        if (selected && Boolean(channelService.groups) !== Boolean(groups)) return reply(400, 'INVALID_PROTOCOL');
        const accessToken = randomUUID();
        const expiry = now() + 24 * 3600_000;
        const markdownResult = Object.hasOwn(faults, 'capability') ? faults.capability :
          { protocol, maxAttachmentBytes: store.config.maxAttachmentBytes };
        const runPreview = streaming && req.headers['x-aiclaw-run-preview'] === previewProtocol
          ? (Object.hasOwn(faults, 'previewCapability') ? faults.previewCapability : { protocol: previewProtocol }) : undefined;
        const negotiated = questions && req.headers['x-aiclaw-questions'] === questionProtocol
          ? { protocol: faults.questionProtocol ?? questionProtocol } : undefined;
        const images = groups && channelService.images && imageHeader(req) ? imageProtocol : undefined;
        const social = images && channelService.social && negotiated && socialHeader(req) ? socialProtocol : undefined;
        const runCancel = negotiated?.protocol === questionProtocol && req.headersDistinct['x-aiclaw-run-cancel']?.length === 1 &&
          req.headers['x-aiclaw-run-cancel'] === cancelProtocol ? { protocol: faults.cancelProtocol ?? cancelProtocol } : undefined;
        tokens.set(accessToken, { runCancel, social, images, groups, channels: selected && channelProtocol, management: managed && managementProtocol, id: aiclawId, revision: instance.revision, expiry, markdownResult, runPreview, questions: negotiated });
        return reply(200, { aiclawId, accessToken, expiresAt: new Date(expiry).toISOString(),
          capabilities: { runCancel, social: social && { protocol: faults.socialProtocol ?? social }, images: images && { protocol: faults.imageProtocol ?? images, maxAttachmentBytes: maxImage },
            groups: groups && { protocol: faults.groupProtocol ?? groups },
            channels: selected ? { protocol: faults.channelProtocol ?? channelProtocol } : undefined,
            management: managed ? { protocol: faults.loginManagementProtocol ?? managementProtocol } : undefined,
            maxTextBytes: MAX_TEXT, markdownResult, runPreview, questions: negotiated } });
      }
      const download = /^\/api\/v2\/mock\/messages\/([^/]+)\/attachments\/([^/]+)\/content$/.exec(url.pathname);
      if (download) return await store.download(req, res, decodeURIComponent(download[1]), decodeURIComponent(download[2]), reply);
      const questionRead = /^\/api\/v2\/mock\/runs\/([^/]+)\/(questions|cancel)$/.exec(url.pathname);
      if (interactions && questionRead)
        return await interactions.handle(req, res, decodeURIComponent(questionRead[1]), reply, questionRead[2] === 'cancel');
      const previewRead = /^\/api\/v2\/mock\/runs\/([^/]+)\/preview$/.exec(url.pathname);
      if (streaming && previewRead) {
        res.setHeader('Cache-Control', 'private, no-store');
        if (req.method !== 'GET') return reply(405, 'METHOD_NOT_ALLOWED');
        const human = store.readerIdentity(req);
        if (!human) return reply(401, 'UNAUTHORIZED');
        if (req.headersDistinct['x-aiclaw-run-preview']?.length !== 1 ||
            req.headers['x-aiclaw-run-preview'] !== previewProtocol) return reply(400, 'INVALID_ARGUMENT');
        const record = runs.get(decodeURIComponent(previewRead[1]));
        if (!authorized(record, record?.input.targetAiclawId)) {
          if (record) previews.release(record, true);
          return reply(404, 'RUN_NOT_FOUND');
        }
        if (record.audience && human.scope?.actor !== record.input.triggerUserId) return reply(404, 'RUN_NOT_FOUND');
        if (!store.inScope(human, record) || human.roomId !== record.input.roomId || human.memberEpoch !== record.memberEpoch) return reply(404, 'RUN_NOT_FOUND');
        return reply(200, previews.read(record));
      }
      const mediaMatch = (req.method === 'GET' || req.method === 'HEAD') &&
        /^\/api\/v2\/plugin\/deliveries\/([^/]+)\/attachments\/([^/]+)\/content$/.exec(url.pathname);
      if (mediaMatch) {
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('X-Request-Id', requestId);
      }
      const token = tokens.get(req.headers.authorization?.slice(7));
      const instance = instances.get(token?.id);
      const validToken = () => {
        const current = instances.get(token?.id);
        return req.headers.authorization?.startsWith('Bearer ') && current?.active &&
          current.revision === token.revision && token.expiry > now();
      };
      if (!validToken()) return reply(401, mediaMatch ? 'AUTH_EXPIRED' : 'UNAUTHORIZED');
      function authorize(record, epoch) {
        if (!validToken()) return [401, 'UNAUTHORIZED'];
        const socket = sockets.get(instance.id);
        if (!authorized(record, instance.id) || socket?.ws.readyState !== WebSocket.OPEN || socket.epoch !== epoch)
          return [404, 'RUN_NOT_FOUND'];
      }
      if (channelService?.social && url.pathname === '/api/v2/mock/plugin/social') {
        const record = runs.get(req.headers['x-run-id']);
        const allowed = () => token.social === socialProtocol && req.headersDistinct.authorization?.length === 1 &&
          socialHeader(req) && socialOwners.get(record) === token &&
          !record.final && !record.stopped && imageAccess(record) && record.input.message.messageId === req.headers['x-source-message'] &&
          record.input.channel.generation === req.headers['x-generation'] &&
          !authorize(record, req.headers['x-connection-epoch']);
        if (!allowed()) return reply(404, 'RUN_NOT_FOUND');
        return await channelService.social.handle(req, res, reply, record, allowed);
      }
      if (req.method === 'POST' && url.pathname === '/api/v2/mock/plugin/groups/permit') {
        if (!token.groups || !groupHeader(req)) return reply(400, 'INVALID_PROTOCOL');
        const { deliveryId, runId, connectionEpoch, stage } = await json(req, 4096);
        const record = runs.get(runId);
        await faults.beforePermit?.(stage);
        if (!record?.audience || record.final || record.input.deliveryId !== deliveryId ||
            !['go', 'start'].includes(stage) || authorize(record, connectionEpoch)) return reply(404, 'RUN_NOT_FOUND');
        if (token.social && stage === 'start') {
          if (sockets.get(instance.id)?.token !== token || record.socialStarted) return reply(404, 'RUN_NOT_FOUND');
          store.commit(record, { socialStarted: true });
          socialOwners.set(record, token);
        }
        return reply(200, { protocol: groupProtocol, deliveryId, runId, connectionEpoch, stage });
      }
      function imageAccess(record) {
        return token.images === imageProtocol && record?.input.channel && sockets.get(instance.id)?.token === token &&
          req.headersDistinct['x-trigger-digest']?.length === 1 &&
          req.headers['x-trigger-digest'] === sha(JSON.stringify(record.input));
      }
      const output = /^\/api\/v2\/mock\/plugin\/runs\/([^/]+)\/image-result$/.exec(url.pathname);
      if (output) {
        const record = runs.get(decodeURIComponent(output[1]));
        return await store.upload(req, res, record, () => authorize(record, req.headers['x-connection-epoch']) ??
          (!imageAccess(record) ? [404, 'RUN_NOT_FOUND'] : undefined), reply, true);
      }
      const upload = /^\/api\/v2\/mock\/plugin\/runs\/([^/]+)\/markdown-result$/.exec(url.pathname);
      if (upload) {
        if (token.markdownResult?.protocol !== protocol) return reply(400, 'INVALID_ARGUMENT');
        const record = runs.get(decodeURIComponent(upload[1]));
        return await store.upload(req, res, record, () => authorize(record, req.headers['x-connection-epoch']), reply);
      }
      if (req.method === 'GET' && url.pathname === '/api/v2/plugin/profile') {
        counters.profiles++;
        if (faults.profile401 > 0) { faults.profile401--; return reply(401, 'UNAUTHORIZED'); }
        await faults.beforeProfile?.();
        if (res.destroyed) return;
        if (!validToken()) return reply(401, 'UNAUTHORIZED');
        return reply(200, { aiclawId: faults.wrongProfile ? 'bad-profile-private-value' : instance.id,
          configVersion: instance.configVersion, displayName: instance.name ?? instance.id, persona: instance.persona ?? null });
      }
      if (req.method === 'POST' && url.pathname === '/api/v2/realtime/tickets') {
        counters.tickets++;
        await faults.beforeTicket?.();
        if (faults.ticket401 > 0) { faults.ticket401--; return reply(401, 'UNAUTHORIZED'); }
        if ((await json(req)).channel !== 'plugin') return reply(400, 'INVALID_ARGUMENT');
        if (!validToken()) return reply(401, 'UNAUTHORIZED');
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
        const denial = authorize(record, connectionEpoch);
        if (denial) {
          attempt.status = denial[0];
          return reply(...denial);
        }
        counters.resultPosts++;
        const [status, data] = settle(record, payload, token.markdownResult?.protocol === protocol &&
          req.headers['x-aiclaw-protocol'] === protocol &&
          req.headersDistinct.authorization.length === 1 && req.headers['content-type'] === 'application/json',
          imageAccess(record) && req.headers['x-aiclaw-protocol'] === imageProtocol &&
          req.headersDistinct['x-aiclaw-protocol']?.length === 1 && req.headersDistinct.authorization.length === 1 &&
          req.headers['content-type'] === 'application/json');
        await faults.afterResult?.(attempt, data);
        attempt.status = status;
        if (status === 200 && faults.dropResult > 0) { faults.dropResult--; return res.destroy(); }
        return reply(status, data);
      }
      if (mediaMatch) {
        const record = deliveries.get(decodeURIComponent(mediaMatch[1]));
        const id = decodeURIComponent(mediaMatch[2]);
        const multiple = record?.input.message.kind === 'IMAGES';
        const allowed = () => multiple
          ? imageAccess(record) && imageHeader(req) && req.headersDistinct.authorization.length === 1 &&
            record.runId && runs.get(record.runId) === record && req.headers['x-run-id'] === record.runId &&
            !authorize(record, req.headers['x-connection-epoch']) && !record.final
          : authorized(record, instance.id) && record.attachment?.attachmentId === id;
        if (!allowed()) return reply(404, 'ATTACHMENT_NOT_FOUND');
        if (faults.beforeImageRead) {
          const meta = multiple ? record.input.message.body.images.find(m => m.attachmentId === id) : record.attachment;
          await faults.beforeImageRead(req.method, meta);
          if (!validToken()) return reply(401, 'AUTH_EXPIRED');
          if (!allowed()) return reply(404, 'ATTACHMENT_NOT_FOUND');
        }
        if (multiple) return await channelService.images.read(req, res, reply, record, id);
        const { byteSize, contentType, expiresAt } = record.attachment;
        if (now() >= Date.parse(expiresAt)) return reply(410, 'ATTACHMENT_EXPIRED');
        const range = inputRange(req, byteSize);
        if (!range) return unsatisfiedRange(res, reply, byteSize);
        const bytes = record.media?.bytes;
        if (!Buffer.isBuffer(bytes) || bytes.length !== byteSize) return reply(503, 'ATTACHMENT_UNAVAILABLE');
        const { status, start, end, headers } = range;
        res.writeHead(status, { ...headers, 'Content-Type': contentType, 'Accept-Ranges': 'bytes',
          'Content-Length': end - start + 1 + (faults.attachmentLengthDelta ?? 0) });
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
    faults.observeRequest?.(req);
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
      faults.observeFrame?.(ws, 'up', data);
      if (data.v !== 2 || !data.payload) return ws.terminate();
      const { type, payload, requestId } = data;
      if (type !== 'mock.preview.update' && type !== 'mock.preview.fence')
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
        counters.connections++;
        connection = { id, ws, epoch: randomUUID(), token: ticket.token };
        sockets.set(id, connection);
        return send(connection, 'ws.ready', { actorId: faults.wrongReady ? 'bad-ready-private-value' : id,
          ...(connection.token.groups && { groups: { protocol: groupProtocol, aiclawId: id,
            connectionEpoch: connection.epoch, deliveries: channelService.revoked(id) } }),
          actorType: 'AICLAW', connectionEpoch: connection.epoch, serverTime: new Date(now()).toISOString(), heartbeatIntervalMs: 25000 });
      }
      if (sockets.get(connection.id) !== connection || !instances.get(connection.id)?.active) return;
      if (connection.token.management && (connection.token.revision !== instances.get(connection.id).revision ||
          connection.token.expiry <= now())) return;
      if (type === 'mock.groups.stopped' && connection.token.groups) {
        const record = deliveries.get(payload.deliveryId);
        if (payload.protocol === groupProtocol && payload.connectionEpoch === connection.epoch &&
            payload.aiclawId === connection.id && record?.input.targetAiclawId === connection.id &&
            record.runId && record.audience && !record.final && !record.stopped &&
            !channelService.member(record, record.input.triggerUserId)) store.commit(record, { stopped: true });
        return;
      }
      if (channelService?.receive(connection, data)) return;
      if (admin?.receive(connection, data, raw.length)) return;
      if (interactions && type === 'mock.run.cancelled') return interactions.receive(connection, requestId, payload, true);
      if (interactions && type === 'mock.questions.response') return interactions.receive(connection, requestId, payload);
      if (type === 'mock.preview.update' || type === 'mock.preview.fence') {
        const receive = (value = payload) => {
          const instance = instances.get(connection.id);
          if (sockets.get(connection.id) !== connection || ws.readyState !== WebSocket.OPEN ||
              connection.token.runPreview?.protocol !== previewProtocol || connection.token.expiry <= now() ||
              connection.token.revision !== instance?.revision || value.protocol !== previewProtocol ||
              value.connectionEpoch !== connection.epoch) return;
          const record = runs.get(value.runId);
          if (!authorized(record, connection.id) || record.final) return;
          if (type === 'mock.preview.update') previews.update(record, value);
          else if (typeof requestId === 'string' && requestId.length <= 512 && previews.fence(record, value) && !faults.dropFence)
            send(connection, 'mock.preview.fenced', { protocol: previewProtocol, runId: record.runId,
              connectionEpoch: connection.epoch }, requestId);
        };
        if (type === 'mock.preview.update' && faults.previewUpdate) return faults.previewUpdate(payload, receive);
        return receive();
      }
      if (type === 'run.heartbeat') faults.heartbeat?.(connection, payload);
      if (type === 'ws.ping') return send(connection, 'ws.pong', {});
      if (type === 'aiclaw.received' || type === 'aiclaw.receipt.query') {
        const record = deliveries.get(payload.deliveryId);
        const matches = authorized(record, connection.id) && (!connection.token.groups ||
          payload.triggerDigest === sha(JSON.stringify(record.input)));
        if (type === 'aiclaw.received') {
          counters.acks++;
          if (faults.dropAck > 0) { faults.dropAck--; return; }
          if (matches && !record.runId && connection.epoch === record.input.connectionEpoch &&
              payload.connectionEpoch === connection.epoch && now() <= record.deadline) {
            record.runId = `run-${++counters.grants}`;
            store.commit(record);
            runs.set(record.runId, record);
            if (!record.audience && interactions && connection.token.questions?.protocol === questionProtocol) interactions.watch(record);
            onGrant?.(record);
          }
          if (faults.dropReceipt > 0) { faults.dropReceipt--; return; }
        } else {
          counters.receiptQueries++;
          if (faults.dropQuery?.(payload.deliveryId)) return;
        }
        const runId = matches && record.runId;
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
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: `http://127.0.0.1:${server.address().port}`, instances, sockets, deliveries, counters, frames, faults, attachmentReads, resultAttempts,
    social: channelService?.social,
    tokenFor: id => [...tokens].find(([, token]) => token === sockets.get(id)?.token)?.[0],
    addInstance, revoke, trigger, store, previews, interactions, channelReader: channelService?.reader,
    // Seed one already-committed message in a fresh room, before the usual receipt/result path.
    replayTrigger(input) {
      if (rooms.has(input.roomId) || deliveries.has(input.deliveryId)) throw Error('Expected a fresh delivery');
      rooms.set(input.roomId, BigInt(input.message.seq));
      const record = { input, deadline: Date.parse(input.handoverDeadline), memberEpoch: 1, originalMemberEpoch: 1 };
      deliveries.set(input.deliveryId, record);
      send(sockets.get(input.targetAiclawId), 'aiclaw.trigger', input);
      return record;
    },
    async refresh(id, runId) {
      const connection = sockets.get(id);
      if (!authorized(runs.get(runId), id) || connection?.ws.readyState !== WebSocket.OPEN)
        return [404, 'RUN_NOT_FOUND'];
      const { terminal, runId: returned, ...payload } = await this.query(id, 'run.query', { runId });
      const record = runs.get(runId);
      if (sockets.get(id) !== connection || connection.ws.readyState !== WebSocket.OPEN ||
          !authorized(record, id) || returned !== runId) return [404, 'RUN_NOT_FOUND'];
      if (!terminal) return [200, { runId, ...payload, terminal }];
      return settle(record, payload, connection.token.markdownResult?.protocol === protocol,
        connection.token.images === imageProtocol);
    },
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
      if (interactions) interactions.close();
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      await new Promise(resolve => server.close(resolve));
      channelService?.close();
      admin?.close();
      store.close();
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const streaming = process.argv.includes('--stream');
  const questions = process.argv.includes('--questions');
  const mock = await createMock({ streaming, questions, onGrant: streaming || questions ? record => {
    const reader = questions ? mock.interactions.reader(record) : mock.store.reader(record.input.roomId, record.memberEpoch);
    console.log(JSON.stringify({ runId: record.runId, deliveryId: record.input.deliveryId, reader }));
  } : undefined });
  mock.addInstance('a', 'fixture-secret');
  console.log(JSON.stringify({ origin: mock.origin, aiclawId: 'a', instanceSecret: 'fixture-secret' }));
  const input = createInterface({ input: process.stdin });
  for await (const line of input) {
    try { console.log(JSON.stringify(mock.trigger(JSON.parse(line)).input)); }
    catch { console.error('Invalid test trigger or Host not ready'); }
  }
  await mock.close();
}
