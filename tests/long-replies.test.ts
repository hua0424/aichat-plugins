import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseDeliveryContextResponse } from '../src/adapters/wire.js';
import { HttpWsServerAdapter } from '../src/adapters/http-ws-server-adapter.js';
import { HostRuntime, truncatePrefixUtf8 } from '../src/core/host-runtime.js';
import { HostStateStore } from '../src/core/host-state-store.js';
import type {
  HistoryTurnItem,
  UploadRoomAttachmentCommand,
} from '../src/ports/host-server-port.js';
import { scriptedOar } from './fakes/scripted-oar.js';
import { InMemoryServerAdapter } from './fakes/in-memory-server-adapter.js';

function makeHome(t: TestContext): string {
  const home = mkdtempSync(join(tmpdir(), 'aichat-reply-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

async function startHost(t: TestContext, sessionLimit = 65_536, home = makeHome(t)) {
  const server = new InMemoryServerAdapter('h_reply', sessionLimit);
  const store = new HostStateStore(join(home, 'host.sqlite'));
  const logs: unknown[][] = [];
  const replies = new Map<string, string>();
  const runtime = scriptedOar({
    server,
    onTurn: (cmd, turn) => turn.say(replies.get(cmd.runId)!),
  });
  const host = new HostRuntime({
    hostId: server.hostId,
    aichatHome: home,
    store,
    server,
    runtime,
    outboxPollIntervalMs: 60_000,
    onLog: (...args) => logs.push(args),
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    await host.stop();
    store.close();
    closed = true;
  };
  t.after(close);
  await host.start();
  await host.waitForIdle();

  async function execute(runId: string, text: string, contextLimit?: number, seq = '1') {
    const deliveryId = `del_${runId}`;
    server.scriptDeliveryAck(deliveryId, [{ runId }]);
    if (contextLimit !== undefined) {
      server.setDeliveryContext(deliveryId, parseDeliveryContextResponse({
        deliveryId,
        botId: 'bot_test',
        roomId: 'room_test',
        roomType: 'DIRECT',
        botDisplayName: 'Bot',
        triggerSenderId: 'owner',
        triggerSenderDisplayName: 'Owner',
        triggerMessageSeq: '1',
        effectiveAfterSeq: '0',
        targetMemberEpoch: '1',
        promptTemplate: '{{currentMessage}}',
        contextMessages: [],
        replyInlineMaxBytes: contextLimit,
      }));
    }
    replies.set(runId, text);
    server.emitTrigger({
      deliveryId,
      roomId: 'room_test',
      botId: 'bot_test',
      ownerAccountId: 'owner',
      scope: { kind: 'direct', peerAccountId: 'owner' },
      frameworkId: 'claude',
      modelId: null,
      reasoningEffort: null,
      persona: null,
      contextGeneration: '1',
      connectionEpoch: server.connectionEpoch,
      handoverDeadline: new Date(Date.now() + 60_000).toISOString(),
      triggerUserId: 'owner',
      message: {
        messageId: `msg_${runId}`,
        seq,
        senderId: 'owner',
        committedAt: new Date().toISOString(),
        kind: 'TEXT',
        body: { text: 'question' },
      },
    });
    await host.waitForIdle();
    return store.getDeliveryByRunId(runId)!;
  }

  async function reply(runId: string, text: string, contextLimit?: number) {
    const row = await execute(runId, text, contextLimit);
    assert.equal(row.state, 'COMPLETED');
    assert.equal(row.resultText, text.replaceAll('\r\n', '\n'));
    assert.equal(row.failureCode, null);
    return row;
  }

  return { host, server, store, runtime, execute, reply, close, logs };
}

test('#625 context overrides session per turn, including the UTF-8 boundary and whitespace preview', async (t) => {
  const { server, runtime, reply } = await startHost(t, 512);
  const exact = '🙂'.repeat(64);
  await reply('run_exact', exact, 256);
  await reply('run_oversize', exact + 'x', 256);
  await reply('run_larger', '字'.repeat(300), 1024);
  await reply('run_blank', ' \n'.repeat(1024) + '正文');
  assert.deepEqual(runtime.calls.map(({ cmd }) => cmd.inlineMaxBytes), [256, 256, 1024, 512]);
  const { roomId, roomType, triggerUserId, triggerMessageId } = runtime.calls[0].cmd;
  assert.deepEqual([roomId, roomType, triggerUserId, triggerMessageId],
    ['room_test', 'DIRECT', 'owner', 'msg_run_exact']);
  assert.equal(server.attachmentUploads.length, 2);
  assert.deepEqual(server.httpResultSubmissions.map(cmd => cmd.state === 'COMPLETED' && cmd.result), [
    { kind: 'TEXT', body: { text: exact } },
    {
      kind: 'MIXED',
      body: {
        text: '🙂'.repeat(63) + '…',
        attachments: [{ attachmentId: 'att_1', role: 'FULL_TEXT' }],
      },
    },
    { kind: 'TEXT', body: { text: '字'.repeat(300) } },
    { kind: 'MIXED', body: { attachments: [{ attachmentId: 'att_2', role: 'FULL_TEXT' }] } },
  ]);
});

test('#625 FILE and MIXED projections with FULL_TEXT metadata work in history and quotes', async t => {
  const { server, runtime, reply } = await startHost(t);
  const file = {
    messageId: 'msg_file',
    seq: '1',
    senderId: 'bot_previous',
    senderType: 'BOT',
    committedAt: new Date().toISOString(),
    kind: 'FILE',
    body: {
      attachmentId: 'att_file',
      fileName: 'reply-12345678.md',
      contentType: 'text/markdown; charset=utf-8',
      byteSize: 3,
      role: 'FULL_TEXT',
    },
  };
  const context = await server.fetchDeliveryContext('del_run_quote', 0);
  server.setDeliveryContext(context.deliveryId, parseDeliveryContextResponse({
    ...context,
    promptTemplate: '{{contextMessages}}\n{{quotedMessage}}\n{{currentMessage}}',
    contextMessages: [file, {
      ...file,
      messageId: 'msg_mixed',
      kind: 'MIXED',
      body: { text: 'preview…', attachments: [{ ...file.body, kind: 'FILE' }] },
    }],
    quotedMessage: file,
  }));
  server.setAttachment(context.deliveryId, file.body.attachmentId, Buffer.from('abc'));
  await reply('run_quote', 'ok');
  assert.deepEqual(server.attachmentDownloads, [
    { deliveryId: context.deliveryId, attachmentId: 'att_file' },
  ]);
  const { prompt } = runtime.calls[0].cmd;
  assert.match(prompt, /文件: reply-12345678.md, attachmentId=att_file/);
  assert.match(prompt, /preview…\n\[文件: reply-12345678.md/);
  assert.match(prompt, /引用文件: reply-12345678.md, 本地路径:/);
});

test('#625 >256 KiB persists before upload and retries from the full normalized reply with a fresh ID', async (t) => {
  const { server, host, store, reply } = await startHost(t);
  const runId = 'run_01J000008f3a1c2d';
  const raw = ' '.repeat(2) + '# 标题\r\n' + '你好🙂'.repeat(30_000) + '\r\n ';
  const normalized = raw.replaceAll('\r\n', '\n');
  const upload = server.uploadRoomAttachment.bind(server);
  const pendingAtUpload: boolean[] = [];
  server.uploadRoomAttachment = async cmd => {
    const row = store.getDeliveryByRunId(runId)!;
    pendingAtUpload.push(row.state === 'COMPLETED' && row.outboxPending && row.resultText === normalized);
    return upload(cmd);
  };
  server.scriptHttpResultOutcomes([{ kind: 'RETRYABLE', status: 503 }]);
  assert.equal((await reply(runId, raw)).outboxPending, true);
  server.emitRunQuery('status', runId, 'bot_test');
  server.emitHistoryQuery({ requestId: 'history', botId: 'bot_test', view: 'TURNS', limit: 100 });
  await host.waitForIdle();
  assert.deepEqual(server.runSnapshots[0].snapshot, { runId, botId: 'bot_test', state: 'COMPLETED' });
  const [turn] = server.historyResponses[0].response.items as HistoryTurnItem[];
  const historyText = turn.resultText!;
  assert.ok(historyText.endsWith('… [已截断]'));
  assert.ok(Buffer.byteLength(historyText) <= 8192 && Buffer.byteLength(historyText) > 8188);
  assert.ok(normalized.startsWith(historyText.slice(0, -'… [已截断]'.length)));
  assert.equal(store.getDeliveryByRunId(runId)!.outboxPending, true);

  store.resetOutboxRetrySchedule();
  await host.flushOutbox();
  assert.deepEqual(pendingAtUpload, [true, true]);
  assert.equal(server.attachmentUploads.length, 2);
  for (const [i, cmd] of server.attachmentUploads.entries()) {
    assert.deepEqual(cmd, {
      botId: 'bot_test',
      roomId: 'room_test',
      fileName: 'reply-8f3a1c2d.md',
      contentType: 'text/markdown; charset=utf-8',
      data: Buffer.from(normalized),
    });
    const sent = server.httpResultSubmissions[i];
    assert.equal(sent.state, 'COMPLETED');
    assert.equal(sent.result.kind, 'MIXED');
    assert.deepEqual(sent.result.body.attachments, [{ attachmentId: `att_${i + 1}`, role: 'FULL_TEXT' }]);
    const preview = sent.result.body.text!;
    assert.ok(preview.endsWith('…') && normalized.startsWith(preview.slice(0, -1)));
    assert.ok(Buffer.byteLength(preview) <= 2048 && Buffer.byteLength(preview) > 2044);
  }
  assert.equal(store.getDeliveryByRunId(runId)!.outboxPending, false);
  assert.equal(store.getDeliveryByRunId(runId)!.resultText, normalized);
});

test('#625 retry retains context, restart re-evaluates persisted text against the new session', async (t) => {
  const home = makeHome(t);
  const first = await startHost(t, 1024, home);
  const text = '你'.repeat(200);
  first.server.scriptHttpResultOutcomes([
    { kind: 'RETRYABLE', status: 401, retryAfterMs: 60_000 },
    { kind: 'RETRYABLE', status: 503, retryAfterMs: 60_000 },
    { kind: 'RETRYABLE', status: 503, retryAfterMs: 60_000 },
  ]);
  await first.reply('run_old', text, 512);
  await first.reply('run_other', text, 1024);
  first.store.scheduleOutboxRetry('run_old', 1, 0);
  await first.host.flushOutbox();
  assert.equal(first.server.attachmentUploads.length, 2);
  await first.close();

  const second = await startHost(t, 256, home);
  assert.equal(second.runtime.calls.length, 0);
  assert.equal(second.server.contextRequests.length, 0);
  assert.equal(second.server.attachmentUploads.length, 2);
  for (const upload of second.server.attachmentUploads) {
    assert.deepEqual(upload.data, Buffer.from(text));
  }
  assert.equal(second.server.httpResultSubmissions.length, 2);
  assert.equal(second.store.listPendingOutbox(Date.now()).length, 0);
});

test('#625 out-of-range session threshold falls back to 65536', async (t) => {
  const { server, reply } = await startHost(t, 262_145);
  await reply('run_default', 'x'.repeat(65_536));
  await reply('run_over_default', 'x'.repeat(65_537));
  assert.equal(server.attachmentUploads.length, 1);
  assert.equal(server.attachmentUploads[0].data?.byteLength, 65_537);
});

test('#625 UTF-8 prefix preserves code points and counts the entire suffix', () => {
  const text = 'a你🙂abcde';
  assert.equal(truncatePrefixUtf8(text, 13, '…'), text);
  assert.equal(truncatePrefixUtf8(text, 11, '…'), 'a你🙂…');
  assert.equal(truncatePrefixUtf8(text, 10, '…'), 'a你…');
  assert.equal(truncatePrefixUtf8(text, 6, '…'), 'a…');
  assert.equal(truncatePrefixUtf8(text, 3, '…'), '…');
  assert.equal(truncatePrefixUtf8(text, 2, '…'), '');
  const suffix = '… [已截断]';
  const prefix = 'x'.repeat(8192 - Buffer.byteLength(suffix));
  assert.equal(truncatePrefixUtf8(prefix + '🙂'.repeat(10), 8192, suffix), prefix + suffix);
});

async function localUploadServer(t: TestContext) {
  const requests: Array<{
    path: string;
    method?: string;
    authorization?: string;
    contentType?: string;
    length?: string;
    transfer?: string;
    cookie?: string;
    signedHeader?: string | string[];
    data: Buffer;
  }> = [];
  const presignStatuses: number[] = [];
  const storageStatuses: number[] = [];
  let session = 0;
  let sequence = 0;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({
      path: req.url!,
      method: req.method,
      authorization: req.headers.authorization,
      contentType: req.headers['content-type'],
      length: req.headers['content-length'],
      transfer: req.headers['transfer-encoding'],
      cookie: req.headers.cookie,
      signedHeader: req.headers['x-signed'],
      data: Buffer.concat(chunks),
    });
    if (req.url === '/api/v2/host/session') {
      res.end(JSON.stringify({ hostId: 'h_reply', accessToken: `token_${++session}` }));
    } else if (req.url?.endsWith('/attachments/presign')) {
      res.statusCode = presignStatuses.shift() ?? 201;
      res.end(JSON.stringify({
        attachmentId: `att_${++sequence}`,
        uploadUrl: `${base}/staging/${sequence}?signature=secret`,
        uploadHeaders: {
          'Content-Type': JSON.parse(Buffer.concat(chunks).toString()).contentType,
          'X-Signed': 'required',
          aUtHoRiZaTiOn: 'Bearer forbidden',
          Cookie: 'forbidden',
        },
        uploadBy: '2099-01-01T00:00:00Z',
      }));
    } else if (req.url?.startsWith('/staging/')) {
      res.statusCode = storageStatuses.shift() ?? 200;
      if (res.statusCode === 307) res.setHeader('Location', '/unexpected');
      res.end('storage-secret');
    } else if (req.url?.endsWith('/result')) {
      res.end('{}');
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const base = `http://127.0.0.1:${addr.port}`;
  const adapter = new HttpWsServerAdapter({
    hostId: 'h_reply', serverUrl: base, hostSecret: 'host-secret',
  });
  t.after(async () => {
    await adapter.disconnect();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  return { adapter, requests, presignStatuses, storageStatuses };
}

test('#625 four-field presign returns no method, mock OSS receives PUT without credentials after one 401 refresh', async (t) => {
  const { adapter, requests, presignStatuses, storageStatuses } = await localUploadServer(t);
  const cmd: UploadRoomAttachmentCommand = {
    botId: 'bot/a',
    roomId: 'room b',
    fileName: '图.png',
    contentType: 'image/png',
    data: Buffer.from([0, 1, 128, 255]),
  };
  presignStatuses.push(401, 201);
  assert.equal(await adapter.uploadRoomAttachment(cmd), 'att_2');
  const path = '/api/v2/host/bots/bot%2Fa/rooms/room%20b/attachments/presign';
  assert.deepEqual(requests.map(r => [r.path, r.method, r.authorization]), [
    ['/api/v2/host/session', 'POST', undefined],
    [path, 'POST', 'Bearer token_1'],
    ['/api/v2/host/session', 'POST', undefined],
    [path, 'POST', 'Bearer token_2'],
    ['/staging/2?signature=secret', 'PUT', undefined],
  ]);
  assert.deepEqual(JSON.parse(requests[3].data.toString()), {
    fileName: cmd.fileName,
    contentType: cmd.contentType,
    byteSize: 4,
  });
  assert.deepEqual(requests[4].data, cmd.data);
  assert.equal(requests[4].contentType, cmd.contentType);
  assert.equal(requests[4].signedHeader, 'required');
  for (const status of [401, 403, 307]) {
    storageStatuses.push(status);
    await assert.rejects(adapter.uploadRoomAttachment(cmd), {
      name: 'AttachmentUploadError', stage: 'PUT', status,
    });
  }
  assert.equal(requests.length, 11);
  assert.equal(requests[9].authorization, 'Bearer token_2');
  presignStatuses.push(401, 401);
  await assert.rejects(adapter.uploadRoomAttachment(cmd), {
    name: 'AttachmentUploadError', stage: 'presign', status: 401,
  });
  assert.equal(requests.length, 14);
  assert.equal(requests[13].authorization, 'Bearer token_3');
});

test('#625 permanent upload rejections clear only the pending flag and log no credentials or content', async t => {
  const { server, reply, host, logs } = await startHost(t, 256);
  const { adapter, presignStatuses, storageStatuses, requests } = await localUploadServer(t);
  server.uploadRoomAttachment = adapter.uploadRoomAttachment.bind(adapter);
  for (const status of [400, 403, 404, 413, 422]) {
    (status === 403 ? storageStatuses : presignStatuses).push(status);
    const row = await reply(`run_${status}`, 'sensitive text'.repeat(30));
    assert.equal(row.outboxPending, false);
    assert.equal(row.retryCount, 0);
    assert.equal(row.resultState, 'COMPLETED');
    assert.ok(logs.some(([level, msg]) => level === 'error' && String(msg).includes(`HTTP ${status}`)));
  }
  const count = requests.length;
  await host.flushOutbox();
  assert.equal(requests.length, count);
  assert.equal(server.httpResultSubmissions.length, 0);
  assert.doesNotMatch(JSON.stringify(logs), /secret|signature|token_|sensitive text|staging/);
});

test('#625 transient uploads stay queued and retry the entire presign, PUT and HTTP result chain', async t => {
  const { host, server, store, reply, logs } = await startHost(t, 256);
  const { adapter, requests, presignStatuses, storageStatuses } = await localUploadServer(t);
  server.uploadRoomAttachment = adapter.uploadRoomAttachment.bind(adapter);
  server.submitRunResult = adapter.submitRunResult.bind(adapter);
  presignStatuses.push(401, 401, 429, 503);
  storageStatuses.push(401, 408, 500, 200);
  const text = '好'.repeat(100);
  assert.equal((await reply('run_retry', text)).outboxPending, true);
  for (let i = 1; i <= 6; i++) {
    const row = store.getDeliveryByRunId('run_retry')!;
    assert.equal(row.retryCount, i);
    assert.equal(row.outboxPending, true);
    assert.equal(row.resultText, text);
    assert.equal(row.state, 'COMPLETED');
    assert.ok(row.nextRetryAt);
    assert.equal(requests.some(r => r.path.endsWith('/result')), false);
    store.scheduleOutboxRetry('run_retry', i, 0);
    await host.flushOutbox();
  }
  const puts = requests.filter(r => r.method === 'PUT');
  assert.equal(puts.length, 4);
  assert.equal(new Set(puts.map(r => r.path)).size, 4);
  assert.ok(puts.every(r => r.data.toString() === text && !r.authorization));
  const result = requests.at(-1)!;
  assert.equal(result.path, '/api/v2/host/runs/run_retry/result');
  assert.equal(result.authorization, 'Bearer token_3');
  assert.deepEqual(JSON.parse(result.data.toString()), {
    connectionEpoch: 'ep_1',
    state: 'COMPLETED',
    result: {
      kind: 'MIXED',
      body: { text: '好'.repeat(84) + '…', attachments: [{ attachmentId: 'att_8', role: 'FULL_TEXT' }] },
    },
  });
  assert.equal(store.getDeliveryByRunId('run_retry')!.outboxPending, false);
  assert.doesNotMatch(JSON.stringify(logs), /secret|signature|token_|staging/);
});

test('#628 NO_REPLY and empty completed turns advance the watermark without a reply body', async t => {
  const { host, server, store, execute, reply } = await startHost(t);
  for (const [index, text] of ['', ' \r\n ', 'NO_REPLY', '\n NO_REPLY  '].entries()) {
    const runId = `silent_${index}`;
    const row = await execute(runId, text, undefined, String(index + 1));
    assert.equal(row.state, 'NO_REPLY');
    assert.equal(row.resultText, null);
    assert.equal(row.outboxPending, false);
    assert.equal(store.getSession('bot_test', 'direct:master', '1')?.lastAbsorbedSeq, index + 1);
    assert.deepEqual(server.httpResultSubmissions[index], {
      runId, botId: 'bot_test', connectionEpoch: server.connectionEpoch, state: 'NO_REPLY',
    });
  }
  await host.flushOutbox();
  assert.equal(server.httpResultSubmissions.length, 4);
  assert.equal(server.attachmentUploads.length, 0);
  assert.deepEqual(server.contextRequests.map(r => r.afterSeq), [0, 1, 2, 3]);
  await reply('ordinary', ' NO_REPLY is a marker. ');
  assert.equal(server.httpResultSubmissions[4].state, 'COMPLETED');
});

test('#633 presign opens no files on failure, then streams a fixed-length credential-free PUT', async t => {
  const { adapter, requests, presignStatuses } = await localUploadServer(t);
  const filePath = join(makeHome(t), 'stream.bin');
  const bytes = Buffer.alloc(512 * 1024 + 1, 0xab);
  fs.writeFileSync(filePath, bytes);
  const cmd = {
    botId: 'bot', roomId: 'room', filePath, byteSize: bytes.length,
    fileName: 'stream.bin', contentType: 'application/octet-stream',
  };
  const open = t.mock.method(fs, 'createReadStream');
  syncBuiltinESMExports();
  t.after(() => { open.mock.restore(); syncBuiltinESMExports(); });
  const sent = t.mock.method(globalThis, 'fetch');
  presignStatuses.push(401, 401, 403, 401, 201);
  for (const status of [401, 403]) {
    await assert.rejects(adapter.uploadRoomAttachment(cmd), { stage: 'presign', status });
    assert.equal(open.mock.callCount(), 0);
  }
  await adapter.uploadRoomAttachment(cmd);
  assert.equal(open.mock.callCount(), 1);
  assert.equal(open.mock.calls[0].arguments[0], filePath);
  const put = sent.mock.calls.at(-1)!.arguments[1] as RequestInit & { duplex?: string };
  assert.ok(put.body instanceof ReadableStream);
  assert.equal(put.duplex, 'half');
  assert.equal(put.credentials, 'omit');
  assert.equal(new Headers(put.headers).get('Content-Length'), String(bytes.length));
  const wire = requests.at(-1)!;
  assert.equal(wire.method, 'PUT');
  assert.equal(wire.length, String(bytes.length));
  assert.deepEqual([wire.transfer, wire.cookie, wire.authorization], [undefined, undefined, undefined]);
  assert.deepEqual(wire.data, bytes);
  assert.equal(JSON.parse(requests.at(-2)!.data.toString()).byteSize, bytes.length);
});
