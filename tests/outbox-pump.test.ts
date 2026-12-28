import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { HostRuntime } from '../src/core/host-runtime.js';
import { HostStateStore } from '../src/core/host-state-store.js';
import { OutboxPump } from '../src/core/outbox-pump.js';
import { AttachmentUploadError } from '../src/ports/host-server-port.js';
import { gate } from './fakes/gate.js';
import { InMemoryServerAdapter } from './fakes/in-memory-server-adapter.js';
import { scriptedOar } from './fakes/scripted-oar.js';

function enqueue(store: HostStateStore, runId: string, text = 'ok') {
  store.recordDeliveryPending({
    botId: 'bot', roomId: 'room', roomKey: 'room', contextGeneration: '1',
    deliveryId: runId, messageId: runId, triggerUserId: 'user', frameworkId: 'claude',
    modelId: null, reasoningEffort: null, promptText: 'test',
  });
  store.bindRunId(runId, runId);
  store.recordTerminalResult(runId, { state: 'COMPLETED', result: { kind: 'TEXT', body: { text } } });
}

function fixture(t: TestContext) {
  const store = new HostStateStore(':memory:');
  const server = new InMemoryServerAdapter();
  const logs: string[] = [];
  const pump = new OutboxPump(store, server, (_, message) => logs.push(message));
  t.after(() => { pump.stop(); store.close(); });
  return { store, server, pump, logs };
}

test('#637 concurrent and reentrant wakeups share a promise and drain a newly committed row', async t => {
  const { store, server, pump } = fixture(t);
  await pump.onConnected('first', 1024);
  enqueue(store, 'a');
  const calls: string[] = [];
  let reentrant: Promise<void> | undefined;
  server.submitRunResult = async cmd => {
    calls.push(cmd.runId);
    if (cmd.runId === 'a') {
      enqueue(store, 'b');
      reentrant = pump.flush();
    }
    return { kind: 'TERMINAL' };
  };
  const flight = pump.flush();
  assert.equal(pump.flush(), flight);
  await flight;
  assert.equal(reentrant, flight);
  assert.deepEqual(calls, ['a', 'b']);
  assert.equal(store.getNextOutboxRetryAt(), null);
});

test('#637 Host joins a timer-driven upload and work arriving during it', async t => {
  const store = new HostStateStore(':memory:');
  const server = new InMemoryServerAdapter('host', 256);
  const host = new HostRuntime({ server, store, runtime: scriptedOar(), hostId: 'host', aichatHome: tmpdir() });
  const upload = gate();
  const query = gate();
  t.after(async () => {
    upload.release();
    query.release();
    await host.stop();
    store.close();
  });
  await host.start();
  await host.waitForIdle();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  enqueue(store, 'retry', '长'.repeat(100));
  server.scriptHttpResultOutcomes([{ kind: 'RETRYABLE', retryAfterMs: 123 }]);
  const first = host.flushOutbox();
  assert.equal(host.flushOutbox(), first);
  await first;
  assert.equal(store.getNextOutboxRetryAt(), 1123);
  const retry = t.mock.method(server, 'uploadRoomAttachment', async () => {
    await upload.pending;
    return 'file';
  });
  t.mock.timers.tick(122);
  await host.waitForIdle();
  assert.equal(retry.mock.callCount(), 0);
  t.mock.timers.tick(1);
  let idle = false;
  const waiting = host.waitForIdle().then(() => { idle = true; });
  await setImmediate();
  assert.equal(retry.mock.callCount(), 1);
  assert.equal(idle, false);

  server.respondRunQuery = () => query.pending;
  server.emitRunQuery('query', 'retry', 'bot');
  upload.release();
  await setImmediate();
  assert.equal(store.getNextOutboxRetryAt(), null);
  assert.equal(idle, false);
  query.release();
  await waiting;
  assert.equal(idle, true);
});

for (const outcome of ['retryable', 'throw'] as const) {
  test(`#637 reconnect fences stale ${outcome} backoff and keeps the run's inline limit`, async t => {
    const { store, server, pump } = fixture(t);
    const hold = gate();
    const entered = gate();
    const epochs: string[] = [];
    const schedules = t.mock.method(store, 'scheduleOutboxRetry');
    server.submitRunResult = async cmd => {
      epochs.push(cmd.connectionEpoch);
      if (cmd.connectionEpoch === 'old') {
        entered.release();
        await hold.pending;
        if (outcome === 'throw') throw new Error('disconnect');
        return { kind: 'RETRYABLE', retryAfterMs: 60_000 };
      }
      server.httpResultSubmissions.push(cmd);
      return { kind: 'TERMINAL' };
    };
    const text = '文'.repeat(100);
    enqueue(store, 'live', text);
    pump.rememberInlineMaxBytes('live', 256);
    const flight = pump.onConnected('old', 1024);
    await entered.pending;
    assert.equal(pump.onConnected('new', 2048), flight);
    hold.release();
    await flight;
    assert.deepEqual(epochs, ['old', 'new']);
    assert.equal(schedules.mock.callCount(), 0);
    assert.equal(server.attachmentUploads.length, 2);
    const file = server.attachmentUploads[1];
    assert.equal(file.fileName, 'reply-live.md');
    assert.deepEqual(file.data, Buffer.from(text));
    const result = server.httpResultSubmissions[0];
    assert.ok(result.state === 'COMPLETED' && result.result.kind === 'MIXED');
    assert.deepEqual(result.result.body.attachments, [{ attachmentId: 'att_2', role: 'FULL_TEXT' }]);
    assert.equal(store.getNextOutboxRetryAt(), null);
  });
}

test('#637 permanent upload rejection stops retries, preserves the full reply and drains peers', async t => {
  const { store, server, pump, logs } = fixture(t);
  const text = 'private-reply'.repeat(100);
  enqueue(store, 'long', text);
  enqueue(store, 'short');
  const uploads = t.mock.method(server, 'uploadRoomAttachment', async () => {
    throw new AttachmentUploadError('PUT', 403, 'private-code');
  });
  await pump.onConnected('first', 256);
  await pump.onConnected('second', 256);
  assert.equal(uploads.mock.callCount(), 1);
  assert.deepEqual(server.httpResultSubmissions.map(row => row.runId), ['short']);
  assert.equal(store.getDelivery('long')?.resultText, text);
  assert.equal(store.getDelivery('long')?.outboxPending, false);
  assert.equal(store.getNextOutboxRetryAt(), null);
  assert.match(logs.join(' '), /PUT HTTP 403/);
  assert.doesNotMatch(logs.join(' '), /private/);
});

test('#637 only the earliest retry owns a timer, and stop clears it', async t => {
  const { store, server, pump } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const timers = t.mock.method(globalThis, 'setTimeout');
  const clear = t.mock.method(globalThis, 'clearTimeout');
  enqueue(store, 'a');
  enqueue(store, 'b');
  server.scriptHttpResultOutcomes([
    { kind: 'RETRYABLE', retryAfterMs: 50_000 },
    { kind: 'RETRYABLE', retryAfterMs: 30_000 },
  ]);
  await pump.onConnected('first', 1024);
  assert.equal(timers.mock.callCount(), 1);
  assert.equal(timers.mock.calls[0].arguments[1], 30_000);
  const timer = timers.mock.calls[0].result;
  assert.equal(timer?.hasRef(), false);
  pump.stop();
  assert.equal(clear.mock.calls[0].arguments[0], timer);
});
