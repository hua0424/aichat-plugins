import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { fixtureRuntime, waitFor, world } from './host-fixture.mjs';

test('40d1577c loses observation after GO despite a late clean OAR end', async t => {
  const w = await world(t);
  const settings = w.base({ adapterId: 'aiclaw.oar', frameworkId: 'fixture', model: 'fixture' });
  settings.oarRuntimes = [fixtureRuntime(w.root)];
  w.config(w.configPath, { aiclawV2: settings });
  const host = w.start({ preload: fileURLToPath(new URL('./execution-barrier.mjs', import.meta.url)) });
  const { ws, epoch } = await host.ready();
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  const beats = [];
  ws.on('message', message => {
    const { type, payload } = JSON.parse(message);
    if (type === 'run.heartbeat') {
      assert.equal(payload.connectionEpoch, epoch);
      beats.push([elapsed(), payload.state]);
    }
  });
  const record = w.mock.trigger({ deliveryId: 'old', text: 'hold' });
  await waitFor(() => w.events('oar', 'prompt').length, 'prompt');
  const runId = record.runId;
  async function sample(expected) {
    const query = await w.mock.query('a', 'run.query', { runId });
    const ledger = w.ledger();
    const delivery = ledger.deliveries['#old'];
    assert.ok(Object.values(ledger.sessions).some(s => s.slot === runId));
    console.log(JSON.stringify({ ms: elapsed(), beats, phase: delivery.phase, query, held: true,
      go: w.events('ipc', 'go').length, prompt: w.events('oar', 'prompt').length, returned: w.events('oar', 'returned').length, closes: w.events('oar', 'close').length,
      posts: w.mock.counters.resultPosts, replies: w.mock.counters.replies }));
    assert.deepEqual(query, { runId, state: expected, terminal: false });
  }
  await delay(115_000);
  await sample('RUNNING');
  await w.waitDelivery('old', entry => entry.phase === 'recovering');
  await sample('UNKNOWN_AFTER_RESTART');
  const count = beats.length;
  writeFileSync(join(w.root, 'release'), '');
  await waitFor(() => w.events('ipc', 'exit').length, 'late exit');
  assert.equal(w.events('oar', 'returned').length, 1);
  assert.equal(w.events('oar', 'close').length, 1);
  assert.equal(w.events('ipc', 'exit')[0].code, 0);
  await delay(65_000);
  await sample('UNKNOWN_AFTER_RESTART');
  assert.equal(beats.length, count);
  assert.equal(w.events('ipc', 'go').length, 1);
  assert.equal(w.events('oar', 'prompt').length, 1);
  assert.equal(w.mock.counters.resultPosts, 0);
  assert.equal(w.mock.counters.replies, 0);
});
