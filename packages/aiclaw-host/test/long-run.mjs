import assert from 'node:assert/strict';
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { channelExample, selection } from '../examples/channels.mjs';
import { cancel } from '../examples/run-cancel.mjs';
import { waitFor } from './host-fixture.mjs';

const preload = fileURLToPath(new URL('./execution-barrier.mjs', import.meta.url));
const scenarios = ['complete', 'migrate', 'cancel', 'revoke', 'orphan'];

async function exercise(t, path, scenario, realtime) {
  const { w, host, client, create, group, checked, ready } = await channelExample(t, {
    preload, prepare(w, settings) { settings.mockHost.runCancel = true; },
  });
  const first = await create('first', selection());
  assert.ok(first.token.runCancel);
  const channel = scenario === 'revoke' ? client('team') : client();
  await channel.configure(path === 'direct' ? 'standalone' : 'questions');
  if (path === 'direct') copyFileSync(new URL('./orphan.mjs', import.meta.url),
    join(w.root, 'node_modules/fixture-questions/orphan.mjs'));
  const { mock } = w;
  const gate = join(w.root, 'hold-end');
  writeFileSync(gate, '');
  const interrupt = scenario === 'cancel' || scenario === 'revoke';
  const orphan = scenario === 'orphan';
  const beats = [];
  const queries = [];
  const migration = [];
  const start = performance.now();
  const ms = () => Math.round(performance.now() - start);
  mock.faults.heartbeat = (socket, payload) => {
    assert.equal(payload.connectionEpoch, socket.epoch);
    beats.push([ms(), socket === first ? 1 : 2, payload.state, payload.runId]);
  };
  let previews = 0;
  mock.faults.previewUpdate = (_, apply) => { previews++; apply(); };
  const { deliveryId, record } = await channel.message(orphan ? 'orphan' : interrupt ? 'running' : 'quiet');
  const entry = () => w.ledger('first').deliveries['#' + deliveryId];
  const slot = () => Object.values(w.ledger('first').sessions)[0].slot;
  const busy = async () => {
    assert.equal(slot(), record.runId);
    assert.equal((await channel.call('reset', await channel.stamp())).value.error.code, 'RUN_BUSY');
  };
  const calls = event => w.events(path, event).length;
  await waitFor(() => calls('prompt'), 'prompt');
  const sincePrompt = performance.now();
  const { key, executor } = entry();
  const { runId } = record;
  const sample = async state => {
    assert.deepEqual(await mock.query('first', 'run.query', { runId }), { runId, state, terminal: false });
    queries.push([ms(), state]);
    assert.deepEqual(entry().key, key);
    assert.deepEqual(entry().executor, executor);
    assert.equal(slot(), runId);
    assert.equal(record.final, undefined);
    assert.equal(record.stopped, undefined);
  };
  if (realtime) await delay(115_000);
  await sample('RUNNING');
  if (realtime) assert.ok(beats.some(([at, epoch, state]) => at > 45_000 && epoch === 1 && state === 'RUNNING'));
  let current = first;
  if (scenario === 'migrate' || interrupt) {
    const ticket = Promise.withResolvers();
    mock.faults.beforeTicket = () => ticket.promise;
    migration.push(ms());
    mock.disconnect('first');
    try { if (realtime) await delay(6500); }
    finally { ticket.resolve(); }
    current = await ready('first', first);
    migration.push(ms());
    assert.notEqual(current.epoch, first.epoch);
    await waitFor(() => beats.some(([, epoch, state]) => epoch === 2 && state === 'RUNNING'), 'new epoch heartbeat');
  } else if (realtime) {
    await delay(68_000);
  }
  if (realtime) {
    assert.ok(performance.now() - sincePrompt > 120_000);
    assert.ok(beats.some(([at, , state]) => at > sincePrompt - start + 120_000 && state === 'RUNNING'));
  }
  await sample('RUNNING');
  assert.equal(previews, 0);
  assert.ok(beats.every(([, , , id]) => id === runId));
  if (interrupt) {
    if (scenario === 'cancel') {
      const response = await cancel(mock.origin, runId, mock.interactions.reader(record));
      assert.equal(response.status, 202);
      assert.ok(entry().cancelRequested);
    } else {
      for (const blocked of [true, false])
        await checked(group('server', 'blockUser', { id: 'first', user: 'alice', blocked }));
      await waitFor(() => entry().revoked, 'revocation persisted');
    }
    await waitFor(() => calls('cancel'), 'interrupt delivered');
    await busy();
    assert.equal(entry().phase, 'running');
    assert.equal(w.events('ipc', 'ended').length, 0);
    assert.equal(record.stopped, undefined);
  }
  if (orphan) {
    const pulse = join(w.root, 'child-pulse');
    await waitFor(() => entry().children?.length === 1 && existsSync(pulse), 'observed child');
    writeFileSync(join(w.root, 'exit-executor'), '');
    await waitFor(() => entry().phase === 'recovering', 'unverified exit');
    await sample('UNKNOWN_AFTER_RESTART');
    await waitFor(() => w.events('ipc', 'exit').length, 'executor exit');
    host.child.kill('SIGTERM');
    await host.done;
    w.launch(['serve'], { preload });
    await ready('first', first);
    await sample('UNKNOWN_AFTER_RESTART');
    await busy();
    const previous = readFileSync(pulse, 'utf8');
    await waitFor(() => readFileSync(pulse, 'utf8') !== previous, 'survivor still writing');
    assert.equal(w.events('ipc', 'exit')[0].code, 1);
  } else {
    rmSync(gate);
    await waitFor(() => entry().phase === 'settled', 'verified end');
    assert.equal(slot(), undefined);
    if (scenario === 'revoke') {
      await waitFor(() => record.stopped, 'verified stopped');
      assert.equal((await mock.refresh('first', runId))[0], 404);
      assert.equal(record.final, undefined);
    } else {
      await waitFor(() => entry().outbox?.status === 'confirmed', 'result');
      assert.equal(record.final.pointer.state, interrupt ? 'CANCELLED' : 'COMPLETED');
      assert.deepEqual(await mock.refresh('first', runId), [200, record.final.pointer]);
      if (!interrupt) assert.equal(record.final.text, 'natural');
      assert.equal(mock.resultAttempts[0].connectionEpoch, current.epoch);
    }
  }
  const counts = [mock.counters.grants, w.events('ipc', 'go').length, calls('open'), calls('prompt'),
    calls('cancel'), mock.counters.resultPosts, mock.counters.replies];
  assert.deepEqual(counts, [1, 1, 1, 1, Number(interrupt), Number(!!record.final), Number(!orphan && !interrupt)]);
  assert.deepEqual(w.events('ipc', 'go')[0].key, key);
  assert.deepEqual(entry().key, key);
  t.diagnostic(JSON.stringify({ path, scenario, ms: ms(), beats, queries, counts, phase: entry().phase,
    promptMs: Math.round(sincePrompt - start), migration, result: record.final?.pointer.state,
    held: slot() === runId, stopped: !!record.stopped }));
}

export function matrix(realtime) {
  test(realtime ? 'Linux wall clock' : 'quick lifecycle', { concurrency: realtime ? 5 : 2 }, async t => {
    await Promise.all(['direct', 'oar'].flatMap(path => scenarios.map(scenario =>
      t.test(path + ' ' + scenario, t => exercise(t, path, scenario, realtime)))));
  });
}
if (process.argv[1] === fileURLToPath(import.meta.url)) matrix(true);
