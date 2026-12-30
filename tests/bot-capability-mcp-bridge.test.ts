import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createRuntimeRegistry, type Runtime, type ServedMcpTools, type SessionOptions } from '@botiverse/oar';
import { scriptedRuntime, type ScriptedTurn } from '@botiverse/oar/testing';
import { BotCapabilityMcpBridge, TOOL_INSTRUCTIONS } from '../src/adapters/bot-capability-mcp-bridge.js';
import { OarRuntimeAdapter } from '../src/adapters/oar-runtime-adapter.js';
import { HostHttpError } from '../src/ports/host-server-port.js';
import type { ExecuteTurnCommand } from '../src/ports/runtime-engine-port.js';
import { InMemoryServerAdapter } from './fakes/in-memory-server-adapter.js';

type Endpoint = ServedMcpTools['server'];
type Capabilities = ReturnType<NonNullable<Runtime['sessionCapabilities']>>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function command(t: TestContext): ExecuteTurnCommand {
  const cwd = mkdtempSync(join(tmpdir(), 'aichat-bridge-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return {
    runId: 'run', botId: 'bot_1', roomKey: 'group:rm_1:main', roomId: 'rm_1',
    roomType: 'GROUP', triggerUserId: 'user_1', triggerMessageId: 'msg_1',
    inlineMaxBytes: 1024, frameworkId: 'scripted', contextGeneration: '1', cwd, prompt: 'go',
  };
}

function endpoint(options: SessionOptions): Endpoint {
  assert.equal(options.mcpServers?.length, 1);
  const entry = options.mcpServers[0];
  assert.ok('type' in entry && entry.type === 'http');
  assert.equal(entry.origin, 'serveMcpTools');
  assert.match(entry.headers?.Authorization ?? '', /^Bearer /);
  return entry;
}

async function rpc(server: Endpoint, method: string, params = {}, signal?: AbortSignal) {
  const response = await fetch(server.url, {
    method: 'POST', signal,
    headers: { ...server.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  assert.equal(response.status, 200);
  const { result } = await response.json() as {
    result: { instructions: string; tools: { name: string; description: string; inputSchema: { additionalProperties: boolean } }[]; content: { text: string }[]; isError?: boolean };
  };
  return result;
}

async function call(server: Endpoint, name: string, args = {}) {
  const result = await rpc(server, 'tools/call', { name: 'aichat_' + name, arguments: args });
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}

function fixture(
  t: TestContext,
  turn: (turn: ScriptedTurn) => Promise<void> | void,
  caps: Capabilities = { mcpTransports: ['http'] },
  failOpen = false,
) {
  const base = scriptedRuntime({ turn });
  const opens: SessionOptions[] = [];
  const runtime: Runtime = {
    ...base,
    sessionCapabilities: () => caps,
    async session(installation, options) {
      opens.push(options);
      if (failOpen) throw new Error('open failed');
      return base.session(installation, options);
    },
  };
  const server = new InMemoryServerAdapter('host');
  const adapter = new OarRuntimeAdapter({ registry: createRuntimeRegistry([runtime]), server });
  t.after(() => adapter.dispose());
  return { adapter, opens, server };
}

test('#627 cached session reuses native MCP with fresh context, resume replaces it and dispose closes it', async t => {
  const cmd = command(t);
  const { adapter, opens } = fixture(t, async turn => {
    const info = await call(endpoint(turn.options), 'get_context');
    turn.say(JSON.stringify(info));
    if (turn.input === 'fail') throw new Error('turn failed');
  });
  const first = await adapter.executeTurn(cmd);
  assert.equal(first.status, 'COMPLETED');
  assert.deepEqual(JSON.parse(first.text), {
    profile: { kind: 'profile', botId: cmd.botId }, roomId: cmd.roomId, roomType: cmd.roomType,
    triggerUserId: cmd.triggerUserId, triggerMessageId: cmd.triggerMessageId, cwd: cmd.cwd,
  });
  const original = endpoint(opens[0]);
  const init = await rpc(original, 'initialize');
  assert.equal(init.instructions, TOOL_INSTRUCTIONS);
  assert.equal(opens[0].appendSystemPrompt, init.instructions);
  assert.ok(!init.instructions.includes(cmd.roomId) && !init.instructions.includes(cmd.triggerMessageId));
  await assert.rejects(call(original, 'list_rooms'), /No active/);
  const next = await adapter.executeTurn({ ...cmd, triggerMessageId: 'msg_2', triggerUserId: 'user_2' });
  assert.equal(next.status, 'COMPLETED');
  assert.equal(JSON.parse(next.text).triggerMessageId, 'msg_2');
  assert.equal(JSON.parse(next.text).triggerUserId, 'user_2');
  assert.equal((await adapter.executeTurn({ ...cmd, prompt: 'fail' })).status, 'FAILED');
  await assert.rejects(call(original, 'get_context'), /No active/);
  assert.equal(opens.length, 1);

  const resumed = await adapter.executeTurn({ ...cmd, persona: 'Helpful' });
  assert.equal(resumed.status, 'COMPLETED');
  assert.equal(opens[1].resume, first.nativeSessionId);
  assert.equal(opens[1].appendSystemPrompt, 'Helpful\n\n' + TOOL_INSTRUCTIONS);
  const replacement = endpoint(opens[1]);
  assert.notEqual(original.headers?.Authorization, replacement.headers?.Authorization);
  await assert.rejects(rpc(original, 'ping'), /fetch failed/);
  await adapter.dispose();
  await assert.rejects(rpc(replacement, 'ping'), /fetch failed/);
});

test('#627 missing HTTP transport or refused MCP options keep passive replies', async t => {
  const cmd = command(t);
  const cases: Capabilities[] = [
    {}, { mcpTransports: ['stdio'] },
    { mcpTransports: ['http'], refusedSessionOptions: { mcpServers: 'unsupported' } },
    { mcpTransports: ['http'], refusedSessionOptions: { mcpServerCredentials: '' } },
  ];
  for (const caps of cases) {
    const { adapter, opens } = fixture(t, turn => turn.say('ok'), caps);
    assert.equal((await adapter.executeTurn({ ...cmd, persona: 'Persona' })).status, 'COMPLETED');
    assert.equal(opens.length, 1);
    assert.equal(opens[0].mcpServers, undefined);
    assert.equal(opens[0].appendSystemPrompt, 'Persona');
    assert.equal(opens[0].systemPrompt, undefined);
  }
});

test('#627 refused append never overrides systemPrompt, failed open closes MCP without retry', async t => {
  const cmd = { ...command(t), persona: 'Persona', nativeSessionId: 'resume-me' };
  for (const fail of [false, true]) {
    const { adapter, opens } = fixture(t, turn => turn.say('ok'), {
      mcpTransports: ['http'], refusedSessionOptions: { appendSystemPrompt: 'unsupported' },
    }, fail);
    assert.equal((await adapter.executeTurn(cmd)).status, fail ? 'FAILED' : 'COMPLETED');
    assert.equal(opens.length, 1);
    assert.equal(opens[0].resume, cmd.nativeSessionId);
    assert.equal(opens[0].systemPrompt, undefined);
    assert.equal(opens[0].appendSystemPrompt, undefined);
    const entry = endpoint(opens[0]);
    if (fail) await assert.rejects(rpc(entry, 'ping'), /fetch failed/);
    else assert.equal((await rpc(entry, 'initialize')).instructions, TOOL_INSTRUCTIONS);
  }
});

test('#627 dispose closes MCP even while the runtime is still opening', { timeout: 8000 }, async t => {
  const cmd = command(t);
  const base = scriptedRuntime({ turn: turn => turn.say('unexpected') });
  const pending = deferred<Endpoint>();
  const finish = deferred<void>();
  const runtime: Runtime = {
    ...base,
    sessionCapabilities: () => ({ mcpTransports: ['http'] }),
    async session(installation, options) {
      pending.resolve(endpoint(options));
      await finish.promise;
      return base.session(installation, options);
    },
  };
  const adapter = new OarRuntimeAdapter({
    registry: createRuntimeRegistry([runtime]), server: new InMemoryServerAdapter('host'),
  });
  t.after(() => adapter.dispose());
  t.after(() => finish.resolve());
  const result = adapter.executeTurn(cmd);
  const entry = await pending.promise;
  await adapter.dispose();
  await assert.rejects(rpc(entry, 'ping'), /fetch failed/);
  finish.resolve();
  assert.equal((await result).status, 'CANCELLED');
});

test('#627 simultaneous rooms and bots have independent active slots, cancellation empties one', { timeout: 8000 }, async t => {
  const cmd = command(t);
  const started = deferred<void>();
  const entries = new Map<string, Endpoint>();
  const finish = deferred<void>();
  const { adapter } = fixture(t, async turn => {
    entries.set(turn.input, endpoint(turn.options));
    if (entries.size === 3) started.resolve();
    await finish.promise;
    turn.say('ok');
  });
  t.after(() => finish.resolve());
  const controller = new AbortController();
  const first = adapter.executeTurn(cmd, { signal: controller.signal });
  const otherRoom = adapter.executeTurn({ ...cmd, roomKey: 'group:rm_2:main', roomId: 'rm_2', prompt: 'room' });
  const otherBot = adapter.executeTurn({ ...cmd, botId: 'bot_2', prompt: 'bot' });
  await started.promise;
  assert.equal((await call(entries.get('go')!, 'get_context')).roomId, 'rm_1');
  controller.abort();
  assert.equal((await first).status, 'CANCELLED');
  await assert.rejects(call(entries.get('go')!, 'get_context'), /No active/);
  assert.equal((await call(entries.get('room')!, 'get_context')).roomId, 'rm_2');
  assert.equal((await call(entries.get('bot')!, 'get_context')).profile.botId, 'bot_2');
  finish.resolve();
  assert.equal((await otherRoom).status, 'COMPLETED');
  assert.equal((await otherBot).status, 'COMPLETED');
});

async function activeBridge(t: TestContext) {
  const cmd = command(t);
  const server = new InMemoryServerAdapter('host');
  const bridge = await BotCapabilityMcpBridge.start(server);
  t.after(() => bridge.close());
  bridge.slot.current = cmd;
  return { cmd, server, entry: bridge.served.server };
}

test('#627 read tools route only scoped and validated calls, preserving string seq', async t => {
  const { entry } = await activeBridge(t);
  assert.deepEqual((await rpc(entry, 'tools/list')).tools.map(tool => tool.name), [
    'aichat_get_context', 'aichat_search_users', 'aichat_list_friends', 'aichat_list_rooms',
    'aichat_get_room_members', 'aichat_get_messages', 'aichat_download_attachment', 'aichat_send_message',
  ]);
  assert.deepEqual(await call(entry, 'search_users', { q: '李', cursor: 'p', limit: 5 }),
    { botId: 'bot_1', kind: 'search', q: '李', cursor: 'p', limit: 5 });
  assert.deepEqual(await call(entry, 'search_users', { userIds: ['01', '02'] }),
    { botId: 'bot_1', kind: 'batch', userIds: ['01', '02'] });
  assert.equal((await call(entry, 'list_friends')).kind, 'contacts');
  assert.equal((await call(entry, 'list_rooms')).kind, 'rooms');
  assert.equal((await call(entry, 'get_room_members')).roomId, 'rm_1');
  assert.deepEqual(await call(entry, 'get_messages', { roomId: 'rm_2', messageId: 'msg_9' }),
    { botId: 'bot_1', kind: 'message', roomId: 'rm_2', messageId: 'msg_9' });
  assert.deepEqual(await call(entry, 'get_messages', { afterSeq: '9007199254740993', limit: 50 }),
    { botId: 'bot_1', kind: 'messages', roomId: 'rm_1', afterSeq: '9007199254740993', limit: 50 });
  assert.equal((await call(entry, 'get_messages', { beforeSeq: '8' })).beforeSeq, '8');
  assert.deepEqual((await call(entry, 'search_users', { userIds: [] })).userIds, []);
  await assert.rejects(call(entry, 'list_rooms', { limit: 101 }), /INVALID_ARGUMENT/);
  for (const args of [{}, { q: ' ' }, { q: 'x'.repeat(101) }, { q: 'x', userIds: ['1'] }, { userIds: Array(101).fill('a') }]) {
    await assert.rejects(call(entry, 'search_users', args), /INVALID_ARGUMENT/);
  }
  for (const args of [{ beforeSeq: '2', afterSeq: '1' }, { messageId: 'm', limit: 1 }, { limit: 51 }, { afterSeq: -1 }]) {
    await assert.rejects(call(entry, 'get_messages', args), /INVALID_ARGUMENT/);
  }
});

test('#627 attachment names stay in the workspace, repeat calls reauthorize and overwrite', async t => {
  const { cmd, entry, server } = await activeBridge(t);
  const root = join(cmd.cwd, '.aichat-downloads');
  const args = { attachmentId: 'att_1', fileName: '../../图?片.png' };
  server.setAttachment('bot_1:rm_1', 'att_1', Buffer.from('one'));
  const { path } = await call(entry, 'download_attachment', args);
  assert.equal(path, join(root, 'att_1-_图_片.png'));
  assert.equal(readFileSync(path, 'utf8'), 'one');
  server.setAttachment('bot_1:rm_1', 'att_1', Buffer.from('two'));
  await call(entry, 'download_attachment', args);
  assert.equal(readFileSync(path, 'utf8'), 'two');
  server.setAttachmentError('bot_1:rm_1', 'att_1', 410);
  await assert.rejects(call(entry, 'download_attachment', args), /ATTACHMENT_EXPIRED/);
  assert.equal(server.attachmentDownloads.length, 3);
  for (const attachmentId of ['../outside', '/absolute', '..\\escape']) {
    await assert.rejects(call(entry, 'download_attachment', { attachmentId }), /Invalid workspace segment/);
  }
  const outside = join(cmd.cwd, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'file'), 'safe');
  rmSync(path);
  symlinkSync(join(outside, 'file'), path);
  await assert.rejects(call(entry, 'download_attachment', args), /Unsafe attachment path/);
  rmSync(root, { recursive: true });
  symlinkSync(outside, root, 'dir');
  await assert.rejects(call(entry, 'download_attachment', args), /Unsafe attachment path/);
  assert.equal(server.attachmentDownloads.length, 3);
});

test('#627 dropping a real MCP request aborts the signal seen by the Host port', { timeout: 8000 }, async t => {
  const { server, entry } = await activeBridge(t);
  const received = deferred<AbortSignal>();
  server.readBotCapability = async (botId, query, signal) => {
    received.resolve(signal);
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    return { botId, ...query };
  };
  const controller = new AbortController();
  const pending = rpc(entry, 'tools/call', { name: 'aichat_list_rooms' }, controller.signal);
  const signal = await received.promise;
  const aborted = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await aborted;
});

for (const tail of ['NO_REPLY', '', ' \n ']) {
  test(`#628 current-room send silences pre-tool narration with tail ${JSON.stringify(tail)}`, async t => {
    const cmd = command(t);
    const { adapter, server } = fixture(t, async turn => {
      turn.say('收到，正在准备文件。');
      await turn.tool('aichat_get_context', '{}');
      turn.say('正在发送。');
      const args = { text: '文件已生成', files: ['notes.txt'], mentions: ['user_2'] };
      await turn.tool('aichat_aichat_send_message', JSON.stringify(args), async () =>
        JSON.stringify(await call(endpoint(turn.options), 'send_message', args)));
      if (tail) turn.say(tail);
    });
    writeFileSync(join(cmd.cwd, 'notes.txt'), 'notes');
    const result = await adapter.executeTurn(cmd);
    assert.equal(result.status, 'COMPLETED');
    assert.deepEqual(server.botMessages.map(message => message.roomId), [cmd.roomId]);
    assert.equal(result.text, '');
  });
}

test('#628 private send preserves the whole confirmation and cannot silence an empty tail', async t => {
  const cmd = command(t);
  const { adapter, server } = fixture(t, async turn => {
    turn.say('正在私聊。');
    const args = { peerUserId: 'user_2', text: '你好' };
    await turn.tool('aichat_send_message', JSON.stringify(args), async () =>
      JSON.stringify(await call(endpoint(turn.options), 'send_message', args)));
    turn.say(turn.input);
  });
  for (const prompt of ['已私聊发送。', ' ']) {
    const result = await adapter.executeTurn({ ...cmd, prompt });
    assert.equal(result.status, 'COMPLETED');
    assert.equal(result.text, '正在私聊。' + prompt);
  }
  assert.deepEqual(server.botMessages.map(message => message.roomId), ['direct_user_2', 'direct_user_2']);
});

test('#628 only a standalone NO_REPLY after the last query silences the turn', async t => {
  const cmd = command(t);
  const { adapter } = fixture(t, async turn => {
    turn.say('查询中。');
    await turn.tool('aichat_get_context', '{}', () => ({ roomId: cmd.roomId }));
    turn.say(turn.input.slice(0, 4));
    turn.say(turn.input.slice(4));
  });
  for (const prompt of [' \nNO_REPLY ', '有三条记录。', '标记是 NO_REPLY', 'NO_REPLY 是保留字', ' ']) {
    const result = await adapter.executeTurn({ ...cmd, prompt });
    assert.equal(result.status, 'COMPLETED');
    assert.equal(result.text, prompt.trim() === 'NO_REPLY' ? '' : '查询中。' + prompt);
  }
});

test('#628 an unrelated result or unreadable send receipt cannot confirm delivery', async t => {
  const cmd = command(t);
  const { adapter } = fixture(t, async turn => {
    turn.say('正在尝试。');
    const pending = deferred<string>();
    const send = turn.tool('aichat_send_message', JSON.stringify({ roomId: cmd.roomId }), () => pending.promise);
    await turn.tool('aichat_get_messages', '{}', () => ({ roomId: cmd.roomId, messageId: 'm', seq: '3' }));
    pending.resolve('unreadable');
    await send;
  });
  const result = await adapter.executeTurn(cmd);
  assert.equal(result.status, 'COMPLETED');
  assert.equal(result.text, '正在尝试。');
});

test('#628 a successful send only covers its own tail in the current turn', async t => {
  const cmd = command(t);
  const { adapter, opens } = fixture(t, async turn => {
    if (turn.input === 'plain') {
      turn.say(' NO_REPLY ');
      return;
    }
    turn.say('发送中。');
    if (turn.input === 'failed') {
      await assert.rejects(turn.tool('aichat_send_message', JSON.stringify({ roomId: cmd.roomId }), () => {
        throw new Error(JSON.stringify({ roomId: cmd.roomId, code: 'ROOM_MUTED' }));
      }), /ROOM_MUTED/);
      return;
    }
    await turn.tool('aichat_send_message', '{}', () => ({ roomId: cmd.roomId, messageId: 'm', seq: '3' }));
    turn.say(turn.input);
    await turn.tool('aichat_list_rooms', '{}');
  });
  for (const [prompt, expected] of [
    ['另有说明。', '发送中。另有说明。'], ['NO_REPLY', ''], ['plain', ' NO_REPLY '], ['failed', '发送中。'],
  ]) {
    const result = await adapter.executeTurn({ ...cmd, prompt });
    assert.equal(result.status, 'COMPLETED');
    assert.equal(result.text, expected, prompt);
  }
  assert.equal(opens.length, 1);
});

test('#628 send_message sends ordered workspace files, mentions and a quote in the active room', async t => {
  const { cmd, server, entry } = await activeBridge(t);
  const file = join(cmd.cwd, 'notes.txt');
  writeFileSync(file, 'notes');
  writeFileSync(join(cmd.cwd, 'photo.PNG'), 'image');
  symlinkSync('photo.PNG', join(cmd.cwd, 'alias.png'));
  const result = await call(entry, 'send_message', {
    text: '作品', files: ['alias.png', file], mentions: ['u_1', 'bot_2'], inReplyTo: 'msg_q',
  });
  assert.deepEqual(result, { messageId: 'msg_1', seq: '1', roomId: 'rm_1', triggeredBots: [] });
  assert.deepEqual(server.directRooms, []);
  const [{ botId, roomId, body, signal }] = server.botMessages;
  assert.deepEqual([botId, roomId], ['bot_1', 'rm_1']);
  assert.deepEqual(body, {
    sourceRunId: cmd.runId, text: '作品', attachments: [{ attachmentId: 'att_1' }, { attachmentId: 'att_2' }],
    mentions: ['u_1', 'bot_2'], inReplyTo: 'msg_q',
  });
  assert.ok(signal instanceof AbortSignal);
  assert.deepEqual(server.attachmentUploads.map(upload => {
    assert.equal(upload.signal, signal);
    assert.equal(upload.data, undefined);
    return [upload.fileName, upload.contentType, upload.byteSize, readFileSync(upload.filePath, 'utf8')];
  }), [['alias.png', 'image/png', 5, 'image'], ['notes.txt', 'application/octet-stream', 5, 'notes']]);
  assert.match(TOOL_INSTRUCTIONS, /aichat_send_message.*NO_REPLY/);
});

test('#629 send_message binds the active run, blocks self mentions before upload and returns the Bot snapshot', async t => {
  const { cmd, server, entry } = await activeBridge(t);
  const description = (await rpc(entry, 'tools/list')).tools.find(tool => tool.name === 'aichat_send_message')!.description;
  for (const guide of [TOOL_INSTRUCTIONS, description]) {
    assert.match(guide, /不会自动 @ 发起方.*不会触发任何 Bot.*群内显式传 mentions.*最多 @ 一次.*不可 @ 自己.*NO_REPLY/);
  }
  writeFileSync(join(cmd.cwd, 'notes.txt'), 'notes');
  await assert.rejects(call(entry, 'send_message', { files: ['notes.txt'], mentions: ['u_1', cmd.botId] }), /不可 @ 自己/);
  await assert.rejects(call(entry, 'send_message', { text: 'x', sourceRunId: 'forged' }), /INVALID_ARGUMENT/);
  assert.deepEqual([server.attachmentUploads, server.botMessages], [[], []]);

  server.triggeredBots = [
    { botId: 'bot_2', state: 'PENDING_HANDOVER' },
    { botId: 'bot_3', state: 'FAILED', failureCode: 'FRAMEWORK_NOT_CONFIGURED' },
  ];
  const args = { text: '请协作', mentions: ['bot_2', 'bot_3'] };
  const result = await call(entry, 'send_message', args);
  assert.deepEqual(server.botMessages[0].body, { ...args, sourceRunId: cmd.runId });
  assert.deepEqual(result, { messageId: 'msg_1', seq: '1', roomId: cmd.roomId, triggeredBots: server.triggeredBots });
});

test('#628 send_message checks all fields and paths before opening a room or uploading', async t => {
  const { cmd, server, entry } = await activeBridge(t);
  const outside = cmd.cwd + '-outside';
  mkdirSync(outside);
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const secret = join(outside, 'file');
  writeFileSync(secret, 'private');
  symlinkSync(secret, join(cmd.cwd, 'link'));
  mkdirSync(join(cmd.cwd, 'dir'));
  writeFileSync(join(cmd.cwd, 'ok'), 'file');
  writeFileSync(join(cmd.cwd, 'empty'), '');
  writeFileSync(join(cmd.cwd, 'huge'), '');
  truncateSync(join(cmd.cwd, 'huge'), 50 * 1024 * 1024 + 1);
  for (const path of ['link', secret, relative(cmd.cwd, secret), '/etc/passwd',
    'dir', '.', 'huge', 'empty', 'missing']) {
    await assert.rejects(call(entry, 'send_message', { peerUserId: 'u', files: ['ok', path] }),
      /INVALID_ARGUMENT|ENOENT/);
  }
  for (const args of [
    { roomId: 'r', peerUserId: 'u' }, { peerUserId: 'bot_1' }, { roomId: '..' },
    { peerUserId: 'u', mentions: ['u'] }, { mentions: ['u', '../'] }, { inReplyTo: 1 },
    { mentions: null }, { inReplyTo: null }, { text: 5 }, { files: ['ok', 1] },
    { files: 'ok' }, { files: Array(6).fill('ok') }, { botId: 'other' },
  ]) {
    await assert.rejects(call(entry, 'send_message', { files: ['ok'], ...args }),
      /INVALID_ARGUMENT|Invalid workspace segment/);
  }
  cmd.roomType = 'DIRECT';
  await assert.rejects(call(entry, 'send_message', { files: ['ok'], mentions: ['u'] }), /仅适用于群聊/);
  for (const args of [{}, { text: ' ' }, { files: [] }]) {
    await assert.rejects(call(entry, 'send_message', args), /INVALID_ARGUMENT/);
  }
  assert.deepEqual([server.directRooms, server.attachmentUploads, server.botMessages], [[], [], []]);
});

test('#628 send_message enforces the five-file UTF-8 boundary and shares Markdown previews', async t => {
  const { cmd, server, entry } = await activeBridge(t);
  writeFileSync(join(cmd.cwd, 'file'), 'ok');
  const files = Array(5).fill('file');
  const exact = '🙂'.repeat(65_536);
  const text = exact + 'x';
  await assert.rejects(call(entry, 'send_message', { files, text }), /5 .*262144/);
  assert.equal(server.attachmentUploads.length, 0);
  await call(entry, 'send_message', { roomId: 'other', files, text: exact });
  assert.equal(server.attachmentUploads.length, 5);
  const [sent] = server.botMessages;
  assert.equal(sent.roomId, 'other');
  assert.equal(sent.body.text, exact);
  assert.equal(sent.body.attachments?.length, 5);
  assert.ok(server.attachmentUploads.every(a => a.roomId === 'other'));
  const result = await call(entry, 'send_message', { peerUserId: 'u', files: files.slice(1), text });
  assert.deepEqual(result, { messageId: 'msg_2', seq: '2', roomId: 'direct_u', triggeredBots: [] });
  const { body, signal } = server.botMessages[1];
  assert.deepEqual(server.directRooms, [{ botId: 'bot_1', peerUserId: 'u', signal }]);
  assert.ok(server.attachmentUploads.slice(5).every(a => a.roomId === 'direct_u' && a.signal === signal));
  assert.equal(body.text, '🙂'.repeat(255) + '…');
  assert.equal(body.attachments?.length, 5);
  assert.deepEqual(body.attachments?.at(-1), { attachmentId: 'att_10', role: 'FULL_TEXT' });
  const full = server.attachmentUploads[9];
  assert.match(full.fileName, /\.md$/);
  assert.equal(full.contentType, 'text/markdown; charset=utf-8');
  assert.deepEqual(full.data, Buffer.from(text));
  await call(entry, 'send_message', { files: ['file'] });
  assert.deepEqual(server.botMessages[2].body, { sourceRunId: cmd.runId, attachments: [{ attachmentId: 'att_11' }] });
  await call(entry, 'send_message', { text: 'x'.repeat(cmd.inlineMaxBytes), mentions: [] });
  assert.deepEqual(server.botMessages[3].body, { sourceRunId: cmd.runId, text: 'x'.repeat(cmd.inlineMaxBytes) });
});

test('#628 send_message translates structured Host errors from room lookup and sending', async t => {
  const { server, entry } = await activeBridge(t);
  for (const [code, reason] of [
    ['BOT_MUTED', '目标 Bot 已被禁言'], ['BOT_DUPLICATE_MENTION_IN_TURN', '勿重复'],
    ['BOT_CHAIN_LIMIT_EXCEEDED', '直接普通回复'],
    ['ROOM_MUTED', '全员禁言'], ['MEMBER_MUTED', '已被禁言'], ['USER_BLOCKED', '拉黑'],
    ['BOT_PRIVATE', '主人'], ['BOT_NOT_FRIEND', '好友'], ['ROOM_FORBIDDEN', '无访问权限'],
  ]) {
    const status = code === 'ROOM_FORBIDDEN' ? 404 : 403;
    server.sendBotMessage = async () => { throw new HostHttpError(status, code); };
    await assert.rejects(call(entry, 'send_message', { text: 'test' }), new RegExp(`${status} ${code}.*${reason}`));
  }
  server.openDirectRoom = async () => { throw new HostHttpError(403, 'USER_BLOCKED'); };
  await assert.rejects(call(entry, 'send_message', { text: 'test', peerUserId: 'u' }), /拉黑/);
});

test('#628 send_message propagates MCP disconnect to the upload and stops before sending', { timeout: 8000 }, async t => {
  const { server, entry, cmd } = await activeBridge(t);
  const received = deferred<AbortSignal>();
  const cancelled = deferred<void>();
  server.uploadRoomAttachment = async ({ signal }) => {
    assert.ok(signal);
    received.resolve(signal);
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    cancelled.resolve();
    signal.throwIfAborted();
    return 'unused';
  };
  const controller = new AbortController();
  const pending = rpc(entry, 'tools/call', {
    name: 'aichat_send_message', arguments: { text: 'x'.repeat(cmd.inlineMaxBytes + 1) },
  }, controller.signal);
  const signal = await received.promise;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await cancelled.promise;
  assert.equal(signal.aborted, true);
  assert.deepEqual(server.botMessages, []);
});

test('#633 all eight advertised schemas and handlers reject unknown keys before any side effect', async t => {
  const { entry, server } = await activeBridge(t);
  const { tools } = await rpc(entry, 'tools/list');
  assert.equal(tools.length, 8);
  for (const { name, inputSchema } of tools) {
    assert.equal(inputSchema.additionalProperties, false);
    const args = name === 'aichat_search_users' ? { q: 'someone' }
      : name === 'aichat_download_attachment' ? { attachmentId: 'file' }
      : name === 'aichat_send_message' ? { text: 'hi' } : {};
    await assert.rejects(call(entry, name.slice(7), { ...args, forged: true }), new RegExp('INVALID_ARGUMENT: ' + name));
  }
  assert.deepEqual([server.attachmentDownloads, server.botMessages], [[], []]);
});

test('#645 MCP: direct topics expose their parent and reject mentions before uploads only for direct targets', async t => {
  const { cmd, server, entry } = await activeBridge(t);
  cmd.roomType = 'TOPIC';
  cmd.parentRoomId = 'direct';
  cmd.parentRoomType = 'DIRECT';
  const info = await call(entry, 'get_context');
  assert.equal(info.roomType, 'TOPIC');
  assert.equal(info.parentRoomId, 'direct');
  assert.equal(info.parentRoomType, 'DIRECT');
  writeFileSync(join(cmd.cwd, 'file'), 'ok');
  const message = { mentions: ['other'], files: ['file'] };
  for (const target of [{}, { roomId: cmd.roomId }, { peerUserId: 'peer' }]) {
    await assert.rejects(call(entry, 'send_message', { ...message, ...target }), /仅适用于群聊/);
  }
  assert.deepEqual([server.directRooms, server.attachmentUploads, server.botMessages], [[], [], []]);
  const sent = await call(entry, 'send_message', { ...message, roomId: 'group' });
  assert.equal(sent.roomId, 'group');
  assert.equal(server.attachmentUploads[0].roomId, 'group');
  assert.deepEqual(server.botMessages[0].body.mentions, message.mentions);
});

test('#645 MCP: group topics route mentions and uploads to the topic or explicit cross-room target', async t => {
  const { cmd, server, entry } = await activeBridge(t);
  cmd.roomType = 'TOPIC';
  cmd.parentRoomId = 'group';
  cmd.parentRoomType = 'GROUP';
  const info = await call(entry, 'get_context');
  assert.equal(info.parentRoomId, 'group');
  assert.equal(info.parentRoomType, 'GROUP');
  writeFileSync(join(cmd.cwd, 'file'), 'ok');
  const message = { text: 'go', mentions: ['other'], files: ['file'] };
  for (const [index, roomId] of [cmd.roomId, 'other_topic'].entries()) {
    const args = index === 0 ? message : { ...message, roomId };
    const sent = await call(entry, 'send_message', args);
    assert.equal(sent.roomId, roomId);
    assert.equal(sent.messageId, `msg_${index + 1}`);
    assert.equal(server.attachmentUploads[index].roomId, roomId);
    assert.equal(server.botMessages[index].roomId, roomId);
    assert.deepEqual(server.botMessages[index].body, {
      text: 'go', mentions: ['other'], sourceRunId: cmd.runId, attachments: [{ attachmentId: `att_${index + 1}` }],
    });
  }
});

test('#645 workspace: MCP downloads cannot recreate a removed working directory', async t => {
  const { cmd, server, entry } = await activeBridge(t);
  rmSync(cmd.cwd, { recursive: true });
  await assert.rejects(call(entry, 'download_attachment', { attachmentId: 'file' }), /ENOENT/);
  assert.equal(existsSync(cmd.cwd), false);
  assert.deepEqual(server.attachmentDownloads, []);
});

test('#645 workspace: MCP resolves attachments in the actual cwd across symlink/..', {
  skip: process.platform === 'win32',
}, async t => {
  const { cmd, server, entry } = await activeBridge(t);
  const base = cmd.cwd;
  const project = join(base, 'project');
  mkdirSync(join(project, 'sub'), { recursive: true });
  symlinkSync(join(project, 'sub'), join(base, 'link'), 'dir');
  cmd.cwd = join(base, 'link') + '/..';
  assert.equal((await call(entry, 'get_context')).cwd, cmd.cwd);
  server.setAttachment('bot_1:rm_1', 'file', Buffer.from('ok'));
  const { path } = await call(entry, 'download_attachment', { attachmentId: 'file' });
  const file = join('.aichat-downloads', 'file-attachment');
  assert.equal(readFileSync(join(project, file), 'utf8'), 'ok');
  assert.equal(existsSync(join(base, '.aichat-downloads')), false);
  await call(entry, 'send_message', { files: [file] });
  assert.equal(server.attachmentUploads[0].filePath, path);
});
