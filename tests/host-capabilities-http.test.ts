import { gate } from './fakes/gate.js';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  DEFAULT_ATTACHMENT_DOWNLOAD_TIMEOUT_MS, DEFAULT_ATTACHMENT_MAX_BYTES, HttpWsServerAdapter,
} from '../src/adapters/http-ws-server-adapter.js';
import { HostHttpError, type BotCapabilityQuery } from '../src/ports/host-server-port.js';

const prefix = '/api/v2/host/bots/bot_1';
const signal = new AbortController().signal;

async function localHost(
  t: TestContext,
  handle: (req: IncomingMessage, res: ServerResponse) => void,
  options: { attachmentMaxBytes?: number; attachmentDownloadTimeoutMs?: number } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'aichat-host-read-'));
  let logins = 0;
  const service = createServer((req, res) => {
    if (req.url === '/api/v2/host/session') {
      res.end(JSON.stringify({ hostId: 'host', accessToken: `token_${++logins}` }));
      return;
    }
    handle(req, res);
  });
  await new Promise<void>(resolve => service.listen(0, '127.0.0.1', resolve));
  const addr = service.address();
  assert.ok(addr && typeof addr === 'object');
  const adapter = new HttpWsServerAdapter({
    hostId: 'host', hostSecret: 'secret', serverUrl: `http://127.0.0.1:${addr.port}`, ...options,
  });
  t.after(async () => {
    await adapter.disconnect();
    service.closeAllConnections();
    await new Promise<void>(resolve => service.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });
  const file = join(dir, 'attachment');
  return {
    adapter, dir, file, logins: () => logins,
    read: (query: BotCapabilityQuery) => adapter.readBotCapability('bot_1', query, signal),
    download: (id: string, abort = signal) => adapter.downloadRoomAttachment('bot_1', 'room_1', id, file, abort),
  };
}

function error(res: ServerResponse, status: number, code: string) {
  res.writeHead(status).end(JSON.stringify({ requestId: 'r', error: { code, message: 'detail' } }));
}

test('#627 Host wire preserves envelopes, nullable fields, opaque cursors and string IDs/seq', async t => {
  const user = {
    id: '9007199254740993', username: 'user', displayName: 'U', avatarUrl: null,
    description: '介绍', accountType: 'BOT',
  };
  const cursor = '09007199254740993+/=';
  const stamp = '2026-12-26T12:00:00.000Z';
  const state = { roomId: 'room_1', memberEpoch: '2', membershipVersion: '3', roomLastSeq: user.id };
  const group = { roomType: 'GROUP', name: '讨论', avatarUrl: null, ownerId: 'u', allMuted: true };
  const message = {
    messageId: 'msg_1', seq: user.id, senderId: user.id, senderType: 'BOT', kind: 'TEXT',
    body: { text: 'hello' }, mentions: ['01'], inReplyTo: null, committedAt: stamp,
  };
  const page = { ...state, messages: [message], hasMore: true, nextBeforeSeq: user.id, nextAfterSeq: null };
  const cases: [BotCapabilityQuery, string, object][] = [
    [{ kind: 'profile' }, '/profile', { user, ownerId: 'owner', sharePolicy: 'PRIVATE', enabled: true }],
    [{ kind: 'search', q: '李 +&', limit: 20 }, '/users/search?q=%E6%9D%8E+%2B%26&limit=20',
      { items: [user], nextCursor: cursor }],
    [{ kind: 'batch', userIds: [user.id, user.id, 'hidden'] }, '/users/batch', { users: { [user.id]: user } }],
    [{ kind: 'batch', userIds: [] }, '/users/batch', { users: {} }],
    [{ kind: 'contacts', cursor, limit: 50 }, '/contacts?cursor=09007199254740993%2B%2F%3D&limit=50',
      { items: [{ user, remark: null, enabled: true }], nextCursor: null }],
    [{ kind: 'rooms' }, '/rooms', {
      items: [{ ...state, ...group, peerUserId: null, updatedAt: stamp, myRole: 'ADMIN',
        mySpeakMutedUntil: null, previewMessage: message }], nextCursor: null,
    }],
    [{ kind: 'members', roomId: state.roomId, limit: 100 }, '/rooms/room_1/members?limit=100', {
      roomId: state.roomId, ...group, membershipVersion: '3', nextCursor: null,
      items: [{ userId: user.id, role: 'MEMBER', memberEpoch: '1', nicknameInRoom: null,
        speakMutedUntil: null, user, enabled: false }],
    }],
    [{ kind: 'messages', roomId: state.roomId }, '/rooms/room_1/messages', page],
    [{ kind: 'messages', roomId: state.roomId, beforeSeq: user.id, limit: 50 },
      '/rooms/room_1/messages?beforeSeq=9007199254740993&limit=50',
      { ...page, messages: [], hasMore: false, nextBeforeSeq: null }],
    [{ kind: 'messages', roomId: state.roomId, afterSeq: '0' },
      '/rooms/room_1/messages?afterSeq=0', { ...page, hasMore: false, nextBeforeSeq: null }],
    [{ kind: 'message', roomId: state.roomId, messageId: 'msg_1' },
      '/rooms/room_1/messages/msg_1', { message }],
  ];
  const requests: unknown[] = [];
  const { read, logins } = await localHost(t, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const response = cases[requests.length][2];
    requests.push([req.method, req.url, req.headers.authorization, body && JSON.parse(body)]);
    res.end(JSON.stringify(response));
  });
  for (const [query, path, projection] of cases) {
    assert.deepEqual(await read(query), projection);
    assert.deepEqual(requests.at(-1), [
      query.kind === 'batch' ? 'POST' : 'GET', prefix + path, 'Bearer token_1',
      query.kind === 'batch' ? { userIds: query.userIds } : '',
    ]);
  }
  assert.equal(logins(), 1);
});

test('#627 concurrent JSON, delivery and room 401s share one refresh, including late stale responses', { timeout: 8000 }, async t => {
  const waiting: ServerResponse[] = [];
  const requests: string[] = [];
  let stale: ServerResponse | undefined;
  const { read, download, file, adapter, dir, logins } = await localHost(t, (req, res) => {
    requests.push(req.headers.authorization!);
    if (req.headers.authorization === 'Bearer token_1') {
      waiting.push(res);
      if (waiting.length === 3) {
        stale = waiting.pop();
        for (const response of waiting) error(response, 401, 'AUTH_EXPIRED');
      }
      return;
    }
    if (stale) {
      error(stale, 401, 'AUTH_EXPIRED');
      stale = undefined;
    }
    res.end(req.url?.endsWith('/profile') ? '{"enabled":true}' : 'bytes');
  });
  const delivery = join(dir, 'delivery');
  const [profile] = await Promise.all([
    read({ kind: 'profile' }), download('att_1'), adapter.downloadAttachment('del', 'att', delivery),
  ]);
  assert.deepEqual(profile, { enabled: true });
  assert.equal(readFileSync(file, 'utf8'), 'bytes');
  assert.equal(readFileSync(delivery, 'utf8'), 'bytes');
  assert.equal(logins(), 2);
  assert.deepEqual(requests, [...Array(3).fill('Bearer token_1'), ...Array(3).fill('Bearer token_2')]);
});

test('#627 Host error codes reach tools, only 401 retries and stops after one attempt', async t => {
  let attempts = 0;
  let status = 401;
  let code = 'AUTH_EXPIRED';
  const { read, logins, download } = await localHost(t, (_, res) => {
    attempts++;
    error(res, status, code);
  });
  await assert.rejects(read({ kind: 'profile' }), /401, AUTH_EXPIRED/);
  assert.equal(attempts, 2);
  assert.equal(logins(), 2);
  for ([status, code] of [
    [400, 'INVALID_ARGUMENT'], [404, 'BOT_NOT_FOUND'], [404, 'ROOM_FORBIDDEN'],
    [404, 'MESSAGE_NOT_FOUND'], [503, 'MESSAGE_CACHE_UNAVAILABLE'],
  ] as const) {
    await assert.rejects(read({ kind: 'message', roomId: 'room_1', messageId: 'msg' }),
      new RegExp(`${status}, ${code}`));
  }
  assert.equal(attempts, 7);
  status = 404;
  code = 'BOT_NOT_FOUND';
  await assert.rejects(download('att'), /404, BOT_NOT_FOUND/);
  code = 'ATTACHMENT_NOT_FOUND';
  await assert.rejects(download('att'), { status, code });
  status = 410;
  code = 'ATTACHMENT_EXPIRED';
  await assert.rejects(download('att'), { status, code, message: /410, ATTACHMENT_EXPIRED/ });
});

test('#627 room download reauthorizes, strips credentials on 302, rejects extra hops and oversized objects', async t => {
  const host: unknown[] = [];
  const storage: IncomingMessage['headers'][] = [];
  const { logins, download, file } = await localHost(t, (req, res) => {
    if (req.url?.startsWith('/storage/')) {
      storage.push(req.headers);
      switch (req.url) {
        case '/storage/denied': return res.writeHead(403).end();
        case '/storage/expired': return res.writeHead(401).end();
        case '/storage/redirect': return res.writeHead(302, { Location: '/storage/ok' }).end();
        case '/storage/large':
          return res.writeHead(200, { 'Content-Length': 50 * 1024 * 1024 + 1 }).flushHeaders();
        default: return res.end('new bytes');
      }
    }
    host.push([req.url, req.headers.authorization]);
    const id = req.url?.split('/').at(-2);
    res.writeHead(302, { Location: '/storage/' + id }).end();
  });
  assert.equal(DEFAULT_ATTACHMENT_MAX_BYTES, 50 * 1024 * 1024);
  assert.equal(DEFAULT_ATTACHMENT_DOWNLOAD_TIMEOUT_MS, 60_000);
  await assert.rejects(download('denied'), { status: 403 });
  await assert.rejects(download('expired'), { status: 401 });
  await assert.rejects(download('redirect'), /single-hop/);
  await assert.rejects(download('large'), /52428800/);
  assert.ok(!existsSync(file));
  await download('ok');
  await download('ok');
  assert.equal(readFileSync(file, 'utf8'), 'new bytes');
  assert.equal(logins(), 1);
  const ids = ['denied', 'expired', 'redirect', 'large', 'ok', 'ok'];
  assert.deepEqual(host, ids.map(id => [
    `${prefix}/rooms/room_1/attachments/${id}/content?disposition=attachment`, 'Bearer token_1',
  ]));
  assert.equal(storage.length, ids.length);
  for (const headers of storage) {
    assert.equal(headers.authorization, undefined);
    assert.equal(headers.cookie, undefined);
    assert.equal(headers['content-type'], undefined);
  }
});

test('#627 room downloads enforce streamed size, timeout, and MCP cancellation', async t => {
  const { download, file, adapter } = await localHost(t, (req, res) => {
    if (req.url?.startsWith('/storage')) {
      res.write('123');
      if (req.url === '/storage/large') res.end('456');
      return;
    }
    res.writeHead(302, { Location: '/storage/' + req.url?.split('/').at(-2) }).end();
  }, { attachmentMaxBytes: 5, attachmentDownloadTimeoutMs: 250 });
  await assert.rejects(download('large'), /maximum allowed size/);
  assert.ok(!existsSync(file));
  await assert.rejects(download('slow'), /abort|timeout/i);
  assert.ok(!existsSync(file));
  const cancelled = AbortSignal.abort();
  await assert.rejects(download('cancelled', cancelled), { name: 'AbortError' });
  await assert.rejects(adapter.readBotCapability('bot_1', { kind: 'profile' }, cancelled), { name: 'AbortError' });
});

test('#627 download rechecks the destination after Host authentication', async t => {
  const { file, dir, download } = await localHost(t, (_, res) => {
    symlinkSync(join(dir, 'other'), file);
    res.end('replacement');
  });
  const other = join(dir, 'other');
  writeFileSync(other, 'original');
  await assert.rejects(download('att'), /Unsafe attachment path/);
  assert.equal(readFileSync(other, 'utf8'), 'original');
});

test('#628 send_message Host wire opens direct rooms and posts flat messages with string seq', async t => {
  const requests: unknown[] = [];
  const roomId = 'r_1';
  const receipt = { roomId, messageId: 'm_1', seq: '9007199254740993', triggeredBots: [] };
  const { adapter } = await localHost(t, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push([req.method, req.url, req.headers.authorization, JSON.parse(body)]);
    if (req.url === prefix + '/rooms/direct') {
      res.writeHead(requests.length === 1 ? 201 : 200).end(JSON.stringify({
        roomId, roomType: 'DIRECT', memberEpoch: '1', membershipVersion: '1',
      }));
    } else {
      res.writeHead(201).end(JSON.stringify(receipt));
    }
  });
  for (let i = 0; i < 2; i++) {
    assert.equal(await adapter.openDirectRoom('bot_1', 'u_1', signal), roomId);
    assert.deepEqual(requests[i], ['POST', prefix + '/rooms/direct', 'Bearer token_1', { peerUserId: 'u_1' }]);
  }
  const bodies = [
    { text: 'hello' },
    { attachments: [{ attachmentId: 'att_1' }] },
    {
      text: 'preview…', attachments: [{ attachmentId: 'att_2' }, { attachmentId: 'att_3', role: 'FULL_TEXT' as const }],
      mentions: ['u_1'], inReplyTo: 'msg_q',
    },
  ];
  for (const body of bodies) {
    assert.deepEqual(await adapter.sendBotMessage('bot_1', roomId, body, signal), receipt);
    assert.deepEqual(requests.at(-1), ['POST', prefix + '/rooms/r_1/messages', 'Bearer token_1', body]);
  }
});

test('#629 Host wire posts sourceRunId at top level and preserves the four triggeredBots states', async t => {
  const receipt = {
    roomId: 'group', messageId: 'm_1', seq: '9007199254740993',
    triggeredBots: [
      { botId: '9007199254740995', state: 'PENDING_HANDOVER' },
      { botId: 'bot_3', state: 'OFFLINE' },
      { botId: 'bot_4', state: 'ROUTE_UNCERTAIN' },
      { botId: 'bot_5', state: 'FAILED', failureCode: 'FRAMEWORK_NOT_CONFIGURED' },
    ],
  };
  let posted: unknown;
  const { adapter } = await localHost(t, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    posted = JSON.parse(body);
    res.writeHead(201).end(JSON.stringify(receipt));
  });
  const message = { sourceRunId: 'run_1', text: 'hi', mentions: receipt.triggeredBots.map(bot => bot.botId) };
  assert.deepEqual(await adapter.sendBotMessage('bot_1', 'group', message, signal), receipt);
  assert.deepEqual(posted, message);
});

test('#629 accepts legacy receipts and rejects invalid Bot snapshots', async t => {
  const receipt = { roomId: 'room', messageId: 'msg', seq: '1' };
  let triggeredBots: unknown;
  const { adapter } = await localHost(t, (_, res) => {
    res.writeHead(201).end(JSON.stringify({ ...receipt, triggeredBots }));
  });
  const send = () => adapter.sendBotMessage('bot', 'room', { text: 'test', sourceRunId: 'run' }, signal);
  assert.deepEqual(await send(), { ...receipt, triggeredBots: [] });
  for (const failureCode of [null, '']) {
    triggeredBots = [{ botId: 'bot_2', state: 'PENDING_HANDOVER', failureCode }];
    assert.deepEqual(await send(), { ...receipt, triggeredBots: [{ botId: 'bot_2', state: 'PENDING_HANDOVER' }] });
  }
  for (triggeredBots of [null, [{ botId: 123, state: 'OFFLINE' }], [{ botId: 'bot', state: 'FAILED', failureCode: 1 }]]) {
    await assert.rejects(send(), /Invalid triggered/);
  }
});

test('#628 send_message Host HTTP errors retain only status and code, including presign', async t => {
  const { adapter } = await localHost(t, (_, res) => error(res, 403, 'ROOM_MUTED'));
  const check = (err: unknown) => {
    assert.ok(err instanceof HostHttpError);
    assert.equal(err.status, 403);
    assert.equal(err.code, 'ROOM_MUTED');
    assert.doesNotMatch(err.message, /detail/);
    return true;
  };
  await assert.rejects(adapter.sendBotMessage('bot_1', 'room', { text: 'hi' }, signal), check);
  await assert.rejects(adapter.uploadRoomAttachment({
    botId: 'bot_1', roomId: 'room', fileName: 'file', contentType: 'text/plain', data: Buffer.from('x'), signal,
  }), check);
});

test('#628 send_message can abort both Host presign and storage PUT', { timeout: 8000 }, async t => {
  for (const stage of ['presign', 'PUT']) {
    const controller = new AbortController();
    const { adapter } = await localHost(t, (req, res) => {
      if (stage === 'presign' || req.method === 'PUT') {
        controller.abort();
        return;
      }
      res.end(JSON.stringify({ attachmentId: 'att', uploadUrl: `http://${req.headers.host}/put` }));
    });
    await assert.rejects(adapter.uploadRoomAttachment({
      botId: 'bot_1', roomId: 'room', fileName: 'file', contentType: 'text/plain',
      data: Buffer.from('x'), signal: controller.signal,
    }), { name: 'AbortError' });
  }
});

const result = { runId: 'run', botId: 'bot', connectionEpoch: 'epoch', state: 'NO_REPLY' } as const;
const context = {
  deliveryId: 'd', roomId: 'r', roomType: 'GROUP', botId: 'bot', botDisplayName: 'Bot',
  triggerSenderId: 'user', triggerSenderDisplayName: 'User', triggerMessageSeq: '2',
  effectiveAfterSeq: '1', targetMemberEpoch: '0', promptTemplate: '{{currentMessage}}', contextMessages: [],
};

test('#633 context, result and capabilities share initial login and refresh even with a late stale 401', async t => {
  const first: ServerResponse[] = [];
  const { adapter, read, logins } = await localHost(t, (req, res) => {
    if (req.headers.authorization === 'Bearer token_1') {
      first.push(res);
      if (first.length === 3) {
        error(first[0], 401, 'OLD');
        error(first[1], 401, 'OLD');
      }
      return;
    }
    assert.equal(req.headers.authorization, 'Bearer token_2');
    if (!first[2].writableEnded) error(first[2], 401, 'LATE');
    res.end(JSON.stringify(req.url?.includes('/context?') ? context : { ok: true }));
  });
  const [ctx, submitted] = await Promise.all([
    adapter.fetchDeliveryContext('d', 1), adapter.submitRunResult(result), read({ kind: 'profile' }),
  ]);
  assert.equal(ctx.deliveryId, 'd');
  assert.equal(submitted.kind, 'TERMINAL');
  await read({ kind: 'profile' });
  assert.equal(first.length, 3);
  assert.equal(logins(), 2);
});

for (const status of [401, 403]) {
  test(`#633 result after a single 401 refresh keeps HTTP ${status} retryable`, async t => {
    let attempts = 0;
    const { adapter, logins } = await localHost(t, (_, res) => error(res, ++attempts === 1 ? 401 : status, 'AUTH'));
    const outcome = await adapter.submitRunResult(result);
    assert.equal(outcome.kind, 'RETRYABLE');
    assert.equal(outcome.status, status);
    assert.equal(attempts, 2);
    assert.equal(logins(), 2);
  });
}

test('#633 context cancellation interrupts only its own wait for shared login', async t => {
  const ready = gate();
  const hold = gate();
  const { adapter, read, logins } = await localHost(t, (_, res) => res.end('{}'));
  const realFetch = fetch;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/session')) {
      ready.release();
      await hold.pending;
    }
    return realFetch(url, init);
  });
  const controller = new AbortController();
  const pending = adapter.fetchDeliveryContext('d', 0, controller.signal);
  await ready.pending;
  const other = read({ kind: 'profile' });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  hold.release();
  await other;
  assert.equal(logins(), 1);
});

test('#633 context stops after the second 401, 403 does not refresh and result remains pending', async t => {
  const statuses = [401, 401, 403, 403];
  const { adapter, logins } = await localHost(t, (_, res) => error(res, statuses.shift()!, 'AUTH'));
  await assert.rejects(adapter.fetchDeliveryContext('d', 0), { status: 401 });
  assert.equal(logins(), 2);
  await assert.rejects(adapter.fetchDeliveryContext('d', 0), { status: 403 });
  assert.equal(logins(), 3);
  const outcome = await adapter.submitRunResult(result);
  assert.equal(outcome.kind, 'RETRYABLE');
  assert.equal(outcome.status, 403);
  assert.equal(logins(), 3);
  assert.deepEqual(statuses, []);
});
