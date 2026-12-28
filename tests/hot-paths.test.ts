import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { HostRuntime, truncatePrefixUtf8, truncateProgressTextUtf8 } from '../src/core/host-runtime.js';
import { HostStateStore } from '../src/core/host-state-store.js';
import { ProgressWindow } from '../src/core/progress-window.js';
import { gate } from './fakes/gate.js';
import { InMemoryServerAdapter } from './fakes/in-memory-server-adapter.js';
import { scriptedOar } from './fakes/scripted-oar.js';

function enqueue(store: HostStateStore, id: string, text = 'ok') {
  store.recordDeliveryPending({
    botId: 'bot', roomKey: 'room', roomId: 'room', contextGeneration: '1', deliveryId: id, messageId: id,
    triggerUserId: 'u', frameworkId: 'claude', modelId: null, reasoningEffort: null, promptText: 'test',
  });
  store.bindRunId(id, id);
  store.recordTerminalResult(id, { state: 'COMPLETED', result: { kind: 'TEXT', body: { text } } });
}

test('#633 SQLite busy timeout, indexes, cached statements, sentinel projection and original replies', t => {
  const dir = mkdtempSync(join(tmpdir(), 'aichat-db-'));
  const path = join(dir, 'host.sqlite');
  const prepare = t.mock.method(DatabaseSync.prototype, 'prepare');
  const store = new HostStateStore(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const db = prepare.mock.calls[0].this as DatabaseSync;
  assert.equal(db.prepare('PRAGMA busy_timeout').get()?.timeout, 5000);
  const indexes = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index'").all();
  const index = (name: string) => String(indexes.find(row => row.name === name)?.sql);
  assert.match(index('idx_deliveries_bot_created'), /bot_id, created_at DESC, delivery_id DESC/);
  assert.match(index('idx_deliveries_outbox_pending'), /next_retry_at, created_at\)\s+WHERE outbox_pending = 1 AND run_id IS NOT NULL/);
  assert.equal(index('idx_deliveries_outbox'), 'undefined');
  assert.ok(prepare.mock.calls.filter(c => /substr\(result_text, 1, 8193\)/.test(c.arguments[0])).length === 2);
  const count = prepare.mock.callCount();
  const texts = ['a'.repeat(8192), 'b'.repeat(8193), '中'.repeat(2731), 'x' + '🌸'.repeat(2048), '文🙂'.repeat(200_000)];
  assert.equal(store.getNextOutboxRetryAt(), null);
  texts.forEach((text, i) => enqueue(store, String(i), text));
  for (const room of [undefined, 'room']) {
    const page = store.listHistoryTurns('bot', room);
    assert.equal(page.items.length, texts.length);
    for (const item of page.items) {
      const raw = texts[Number(item.deliveryId)];
      assert.equal(item.resultText, truncatePrefixUtf8(raw, 8192, '… [已截断]'));
      assert.equal(store.getDelivery(item.deliveryId)?.resultText, raw);
      if (item.deliveryId === '1') assert.ok(item.resultText?.endsWith('… [已截断]'));
    }
    assert.equal(store.listHistoryTurns('bot', room, '1', 2).nextCursor, '3');
  }
  assert.equal(store.getNextOutboxRetryAt(), 0);
  texts.forEach((_, i) => store.scheduleOutboxRetry(String(i), 1, 900 - i));
  assert.equal(store.getNextOutboxRetryAt(), 896);
  assert.equal(prepare.mock.callCount(), count);
});

test('#633 O(1) snapshots equal the full UTF-8 scan across overflow, code points and split surrogate pairs', () => {
  for (const initial of ['a'.repeat(16384), '中'.repeat(5461), '😀'.repeat(4096), 'a'.repeat(16381)]) {
    const window = new ProgressWindow();
    let all = '';
    for (const delta of [initial, '\ud83d', '\ude00', 'a', '🙂', '文', 'x'.repeat(16379), '🦊'.repeat(32_768), '']) {
      window.append(delta);
      all += delta;
      const expected = truncateProgressTextUtf8(all);
      assert.equal(window.truncated, Buffer.byteLength(all) > 16384);
      assert.equal(window.snapshot(), expected);
      assert.ok(Buffer.byteLength(window.snapshot()) <= 16384);
      if (window.truncated) assert.ok(window.snapshot().startsWith('…\n'));
    }
  }
});

test('#633 Outbox coalesces wakeups, drains new rows on reconnect and sleeps until the next exact retry', async t => {
  const store = new HostStateStore(':memory:');
  const server = new InMemoryServerAdapter();
  const runtime = scriptedOar();
  const host = new HostRuntime({ server, store, runtime, hostId: server.hostId, aichatHome: tmpdir(), outboxPollIntervalMs: 1 });
  t.after(async () => { await host.stop(); store.close(); });
  await host.start();
  await host.waitForIdle();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const scans = t.mock.method(store, 'iteratePendingOutbox');
  const entered = gate();
  const hold = gate();
  const attempts: string[] = [];
  let active = 0;
  server.submitRunResult = async cmd => {
    attempts.push(cmd.runId);
    assert.equal(++active, 1);
    if (attempts.length === 1) {
      entered.release();
      await hold.pending;
      active--;
      return { kind: 'RETRYABLE', status: 503, retryAfterMs: 50_000 };
    }
    active--;
    return attempts.length === 2 ? { kind: 'RETRYABLE', status: 503, retryAfterMs: 1234 }
      : { kind: 'TERMINAL', status: 200 };
  };
  enqueue(store, 'one');
  const pump = host.flushOutbox();
  await entered.pending;
  enqueue(store, 'two');
  await server.reconnectNewEpoch();
  assert.equal(host.flushOutbox(), pump);
  assert.deepEqual(attempts, ['one']);
  hold.release();
  await pump;
  await host.waitForIdle();
  assert.deepEqual(attempts, ['one', 'one', 'two']);
  assert.equal(store.getNextOutboxRetryAt(), 101_234);
  t.mock.timers.tick(1233);
  await host.waitForIdle();
  assert.equal(attempts.length, 3);
  t.mock.timers.tick(1);
  await host.waitForIdle();
  assert.equal(attempts.length, 4);
  assert.equal(store.getNextOutboxRetryAt(), null);
  const before = scans.mock.callCount();
  t.mock.timers.tick(60_000);
  assert.equal(scans.mock.callCount(), before);
});
