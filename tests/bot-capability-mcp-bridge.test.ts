import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createRuntimeRegistry, type Runtime, type ServedMcpTools, type SessionOptions } from '@botiverse/oar';
import { scriptedRuntime, type ScriptedTurn } from '@botiverse/oar/testing';
import { BotCapabilityMcpBridge, TOOL_INSTRUCTIONS } from '../src/adapters/bot-capability-mcp-bridge.js';
import { OarRuntimeAdapter } from '../src/adapters/oar-runtime-adapter.js';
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
    result: { instructions: string; tools: { name: string }[]; content: { text: string }[]; isError?: boolean };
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

test('#627 seven tools route only scoped and validated calls, preserving string seq', async t => {
  const { entry } = await activeBridge(t);
  assert.deepEqual((await rpc(entry, 'tools/list')).tools.map(tool => tool.name), [
    'aichat_get_context', 'aichat_search_users', 'aichat_list_friends', 'aichat_list_rooms',
    'aichat_get_room_members', 'aichat_get_messages', 'aichat_download_attachment',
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
