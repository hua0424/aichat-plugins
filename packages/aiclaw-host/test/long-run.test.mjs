import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { waitFor, world } from './host-fixture.mjs';
import { matrix } from './long-run.mjs';

matrix(false);

test('240 periodic heartbeats and a heartbeat gap only change the mock projection', { timeout: 30_000 }, async t => {
  const w = await world(t);
  const pin = w.installEcho();
  w.config(w.configPath, { enabledAdapters: [pin],
    aiclawV2: w.base({ adapterId: pin.id, frameworkId: 'echo', model: 'echo' }) });
  const host = w.start({ preload: fileURLToPath(new URL('./heartbeat-clock.mjs', import.meta.url)) });
  const { ws, epoch } = await host.ready();
  let receivedAt = 0;
  const beats = [];
  w.mock.faults.heartbeat = (connection, frame) => {
    assert.equal(connection.ws, ws);
    assert.equal(frame.connectionEpoch, epoch);
    assert.equal(frame.runId, record.runId);
    beats.push([receivedAt, frame.state]);
  };
  const tick = async value => {
    const ack = once(host.child.stdout, 'data');
    host.child.stdin.write(value + '\n');
    assert.equal(String((await ack)[0]), 'tick ' + value + '\n');
  };
  await w.mock.query('a', 'run.query', { runId: 'before-trigger' });
  await tick(0);
  const record = w.mock.trigger({ deliveryId: 'clock', text: 'hold' });
  await waitFor(() => w.events('echo', 'prompt').length && beats.length >= 2, 'prompt and immediate frames');
  const { runId } = record;
  const check = async () => assert.deepEqual(await w.mock.query('a', 'run.query', { runId }),
    { runId, state: 'RUNNING', terminal: false });
  const step = async ms => {
    const ping = once(ws, 'message');
    await tick(ms);
    assert.equal(JSON.parse((await ping)[0]).type, 'ws.ping');
    // A same-socket round trip orders the pong before the next tick.
    await check();
  };
  assert.deepEqual(beats, [[0, 'QUEUED'], [0, 'RUNNING']]);
  for (let i = 1; i <= 480; i++) {
    receivedAt = i * 30_000;
    await step(receivedAt);
  }
  assert.deepEqual(beats.slice(2), Array.from({ length: 240 }, (_, i) => [(i + 1) * 60_000, 'RUNNING']));
  const projection = () => receivedAt - beats.at(-1)[0] > 180_000 ? 'pending' : 'active';
  receivedAt += 180_000;
  assert.equal(projection(), 'active');
  receivedAt += 1000;
  assert.equal(projection(), 'pending');
  await check();
  assert.equal(w.ledger().sessions['#room'].slot, runId);
  await step(14_430_000);
  await step(14_460_000);
  assert.equal(projection(), 'active');
  assert.equal(beats.length, 243);
  writeFileSync(join(w.root, 'release'), '');
  await w.waitDelivery('clock', entry => entry.phase === 'settled');
  await tick(14_460_000);
  await w.waitDelivery('clock', entry => entry.outbox?.status === 'confirmed');
  assert.equal(w.events('echo', 'prompt').length, 1);
  assert.equal(w.mock.counters.replies, 1);
  t.diagnostic('simulated immediate=2 periodic=240 pending=+181s resumed=1 prompt=1 replies=1');
});

for (const failure of ['disconnect', 'wrong-ref', 'late-close']) {
  test('local failure after GO: ' + failure, async t => {
    const w = await world(t);
    const pin = w.installCodex('local-fault');
    // Only the synthetic executor changes its own disconnect/exit behavior.
    writeFileSync(join(w.root, 'node_modules', pin.id, 'index.js'), `
      import { existsSync, appendFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { setTimeout as delay } from 'node:timers/promises';
      export const adapter = {
        spiVersion: 1, id: 'local-fault', frameworks: [{ id: 'codex', capabilities: [] }],
        async probe() { return { ok: true, nativeVersion: '1', installationId: 'fixture', capabilities: [] }; },
        async open({ cwd }) {
          return { capabilities: [], async close() {}, async cancel() { return 'not_active'; },
            async run(key, { text }) {
              appendFileSync(join(cwd, 'local.jsonl'), JSON.stringify({ event: 'prompt' }) + '\\n');
              if (text === 'disconnect') {
                process.removeAllListeners('disconnect');
                process.disconnect();
                while (existsSync(join(cwd, 'config.jsonc'))) await delay(50);
                process.exit(1);
              }
              if (text === 'late-close') {
                const exit = process.exit;
                process.exit = () => exit(17);
              }
              return { kind: 'completed', text: 'natural', evidence: {
                ref: text === 'wrong-ref' ? 'foreign' : JSON.stringify([key.executionId, key.attempt]) } };
            },
          };
        },
      };`);
    w.config(w.configPath, { enabledAdapters: [pin],
      aiclawV2: w.base({ adapterId: pin.id, frameworkId: 'codex', model: 'fixture' }) });
    const host = w.start({ preload: fileURLToPath(new URL('./execution-barrier.mjs', import.meta.url)) });
    await host.ready();
    const late = failure === 'late-close';
    if (late) w.mock.faults.dropResult = 1;
    const record = w.mock.trigger({ deliveryId: failure, text: failure });
    const entry = await w.waitDelivery(failure, item => item.phase === 'recovering');
    const { runId } = record;
    if (late) {
      await w.waitDelivery(failure, item => item.outbox?.status === 'confirmed');
      assert.equal(w.events('ipc', 'exit')[0].code, 17);
      assert.equal(record.final.text, 'natural');
      assert.deepEqual(await w.mock.refresh('a', runId), [200, record.final.pointer]);
      assert.equal(w.mock.counters.resultPosts, 2);
      assert.equal(w.mock.counters.replies, 1);
    } else {
      if (failure === 'disconnect') process.kill(entry.executor.pid, 0);
      assert.deepEqual(await w.mock.query('a', 'run.query', { runId }), { runId, state: 'UNKNOWN_AFTER_RESTART', terminal: false });
      assert.equal(w.mock.counters.resultPosts, 0);
    }
    assert.equal(w.ledger().sessions['#room'].slot, runId);
    host.child.kill('SIGTERM');
    await host.done;
    await w.start().ready();
    assert.equal(w.ledger().sessions['#room'].slot, runId);
    w.mock.trigger({ deliveryId: 'busy' });
    const busy = await w.waitDelivery('busy', item => item.outbox?.status === 'confirmed');
    assert.equal(busy.outbox.payload.failureCode, 'RUN_BUSY');
    assert.equal(w.events('local', 'prompt').length, 1);
  });
}
