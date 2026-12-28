import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { loadHostConfig } from '../src/cli/config.js';
import { HostRuntime } from '../src/core/host-runtime.js';
import { HostStateStore } from '../src/core/host-state-store.js';
import { gate } from './fakes/gate.js';
import { InMemoryServerAdapter } from './fakes/in-memory-server-adapter.js';
import { scriptedOar } from './fakes/scripted-oar.js';

function home(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'aichat-idle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('#633 idle config defaults, file, environment overrides and timer bounds', t => {
  const dir = home(t);
  const config = (env = {}) => {
    const result = loadHostConfig({
      AICHAT_HOME: dir, AICHAT_HOST_ID: 'h', AICHAT_HOST_SECRET: 's', AICHAT_SERVER_URL: 'http://localhost', ...env,
    });
    return [result.sessionIdleTtlMs, result.maxCachedSessions];
  };
  const write = (sessionIdleTtlMs: unknown, maxCachedSessions: unknown) =>
    writeFileSync(join(dir, 'host.json'), JSON.stringify({ sessionIdleTtlMs, maxCachedSessions }));
  assert.deepEqual(config(), [900_000, 16]);
  write(500, 3);
  assert.deepEqual(config(), [500, 3]);
  assert.deepEqual(config({ AICHAT_SESSION_IDLE_TTL_MS: '0', AICHAT_MAX_CACHED_SESSIONS: '1' }), [0, 1]);
  for (const invalid of [-1, 1.5, '600', null, 2 ** 31]) {
    write(invalid, 1);
    assert.throws(() => config(), /sessionIdleTtlMs/);
  }
  write(0, 0);
  assert.throws(() => config(), /maxCachedSessions/);
  assert.throws(() => config({ AICHAT_MAX_CACHED_SESSIONS: '-1' }), /AICHAT_MAX_CACHED_SESSIONS/);
  write(0, 1);
  assert.throws(() => config({ AICHAT_SESSION_IDLE_TTL_MS: '2147483648' }), /AICHAT_SESSION_IDLE_TTL_MS/);
});

function command(cwd: string, roomKey: string) {
  return {
    cwd, roomKey, runId: 'run', roomId: roomKey, roomType: 'GROUP' as const, triggerUserId: 'u',
    triggerMessageId: 'm', inlineMaxBytes: 1024, contextGeneration: '1', botId: 'bot',
    frameworkId: 'claude', prompt: 'hello',
  };
}

test('#633 idle TTL unrefs and clears the sweep, releases MCP and the session, and pins configure', async t => {
  const dir = home(t);
  const ttl = 84_321;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const timers = t.mock.method(globalThis, 'setInterval');
  const cleared = t.mock.method(globalThis, 'clearInterval');
  const entered = gate();
  const hold = gate();
  const adapter = scriptedOar({
    server: new InMemoryServerAdapter(), sessionIdleTtlMs: ttl,
    onConfigure: () => { entered.release(); return hold.pending; },
  });
  t.after(() => adapter.dispose());
  const timer = () => timers.mock.calls.find(c => c.arguments[1] === 60_000);
  assert.equal(timer(), undefined);
  const cmd = command(dir, 'one');
  const first = await adapter.executeTurn(cmd);
  const handle = timer()!.result!;
  assert.equal(handle.hasRef(), false);
  const sweep = timer()!.arguments[0];
  const bridge = adapter.opens[0].mcpServers![0];
  assert.ok('url' in bridge);
  const next = adapter.executeTurn({ ...cmd, modelId: 'new' });
  await entered.pending;
  now += ttl * 3;
  sweep();
  assert.deepEqual(adapter.disposed, []);
  hold.release();
  assert.equal((await next).status, 'COMPLETED');
  now += ttl - 1;
  sweep();
  assert.deepEqual(adapter.disposed, []);
  now++;
  sweep();
  assert.deepEqual(adapter.disposed, [first.nativeSessionId]);
  assert.ok(cleared.mock.calls.some(c => c.arguments[0] === handle));
  await assert.rejects(fetch(bridge.url), /fetch failed/);
  await adapter.executeTurn(cmd);
  const latest = timers.mock.calls.slice().reverse().find(c => c.arguments[1] === 60_000)!.result;
  assert.notEqual(latest, handle);
  await adapter.dispose();
  assert.ok(cleared.mock.calls.some(c => c.arguments[0] === latest));
});

test('#633 LRU skips active turns, including newly opened sessions, even with TTL disabled', async t => {
  const dir = home(t);
  const entered = gate();
  const hold = gate();
  const adapter = scriptedOar({
    maxCachedSessions: 2, sessionIdleTtlMs: 0,
    onTurn: async (cmd, turn) => {
      if (cmd.roomKey === 'busy') { entered.release(); await hold.pending; }
      turn.say('ok');
    },
  });
  t.after(() => adapter.dispose());
  const run = (key: string) => adapter.executeTurn(command(dir, key));
  const a = await run('a');
  const b = await run('b');
  await run('a');
  const busy = run('busy');
  await entered.pending;
  assert.deepEqual(adapter.disposed, [b.nativeSessionId]);
  const c = await run('c');
  await run('d');
  assert.deepEqual(adapter.disposed, [b.nativeSessionId, a.nativeSessionId, c.nativeSessionId]);
  hold.release();
  assert.equal((await busy).status, 'COMPLETED');
});

test('#633 LRU leaves SQLite native session and watermark intact for transparent resume', async t => {
  const dir = home(t);
  const server = new InMemoryServerAdapter();
  const runtime = scriptedOar({ server, maxCachedSessions: 1, sessionIdleTtlMs: 0 });
  const store = new HostStateStore(join(dir, 'host.sqlite'));
  const host = new HostRuntime({ aichatHome: dir, server, runtime, store, hostId: server.hostId });
  t.after(async () => { await host.stop(); store.close(); });
  await host.start();
  async function run(groupId: string, seq: string) {
    server.emitTrigger({
      roomId: groupId, botId: 'bot', triggerUserId: 'u', contextGeneration: '1',
      frameworkId: 'claude', modelId: null, reasoningEffort: null, persona: null,
      deliveryId: 'd' + seq, ownerAccountId: 'u', scope: { kind: 'group', groupId },
      connectionEpoch: server.connectionEpoch, handoverDeadline: new Date(Date.now() + 60_000).toISOString(),
      message: { kind: 'TEXT', body: { text: 'hello' }, messageId: 'm' + seq, seq, senderId: 'u', committedAt: 'now' },
    });
    await host.waitForIdle();
  }
  await run('a', '4');
  const session = () => store.getSession('bot', 'group:a:main', '1')!;
  const saved = session();
  assert.equal(saved.lastAbsorbedSeq, 4);
  await run('b', '5');
  assert.deepEqual(runtime.disposed, [saved.nativeSessionId]);
  assert.deepEqual(session(), saved);
  await run('a', '9');
  assert.equal(runtime.opens[2].resume, saved.nativeSessionId);
  assert.equal(server.contextRequests.at(-1)?.afterSeq, 4);
  assert.equal(session().lastAbsorbedSeq, 9);
});
