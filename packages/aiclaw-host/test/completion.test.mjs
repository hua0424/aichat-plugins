import assert from 'node:assert/strict';
import { readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { channelExample, selection } from '../examples/channels.mjs';
import { cancel } from '../examples/run-cancel.mjs';
import { waitFor, world } from './host-fixture.mjs';

const preload = fileURLToPath(new URL('./execution-barrier.mjs', import.meta.url));
function install(w, clean = false) {
  writeFileSync(join(w.root, 'node_modules/fixture.direct/index.js'),
    'export { adapter } from ' + JSON.stringify(new URL('./completion-direct.mjs', import.meta.url).href));
  if (!clean) writeFileSync(join(w.root, 'exit-17'), '');
}

const cases = [
  { scenario: 'bom', interrupt: 'cancel', label: 'A4' },
  { scenario: 'bom', label: 'A4b' },
  { scenario: 'cr' },
  { scenario: 'surrogate' },
  { scenario: 'mixed', interrupt: 'cancel' },
  { scenario: 'natural', interrupt: 'revoke' },
  { scenario: 'approval' },
  { scenario: 'natural', interrupt: 'cancel', state: 'COMPLETED' },
  { scenario: 'image', state: 'COMPLETED' },
  { scenario: 'bom', clean: true, interrupt: 'cancel', failureCode: 'LOCAL_EXECUTION_UNAVAILABLE' },
  { scenario: 'mixed', clean: true, interrupt: 'cancel', failureCode: 'INVALID_IMAGE_RESULT' },
  { scenario: 'bad', clean: true, failureCode: 'ADAPTER_FAILED' },
  { scenario: 'abort', clean: true, interrupt: 'cancel', state: 'CANCELLED' },
];

for (const { scenario, clean, interrupt, failureCode, state = failureCode && 'FAILED', label } of cases) {
  const code = clean ? 0 : 17;
  test([label, 'exit', code, scenario, interrupt].filter(x => x !== undefined).join(' '), async t => {
    const { w, host, create, client, checked, group, ready } = await channelExample(t, {
      preload, images: true,
      prepare(w, settings) {
        install(w, clean);
        settings.mockHost.images = settings.mockHost.runCancel = true;
      },
    });
    const { mock } = w;
    const first = await create('first', selection());
    const revoked = interrupt === 'revoke';
    const channel = revoked ? client('team') : client();
    await channel.configure('direct');
    const gate = join(w.root, 'hold-end');
    writeFileSync(gate, '');
    const completed = state === 'COMPLETED';
    const receipts = [];
    if (completed) {
      mock.faults.dropResult = 1;
      mock.faults.afterResult = () => receipts.push(structuredClone(record.final));
    }
    let request;
    mock.faults.channelRequest = payload => { if (payload.action === 'message') request ??= payload; };
    const { record, deliveryId } = await channel.message(scenario);
    const { runId } = record;
    const entry = () => w.ledger('first').deliveries['#' + deliveryId];
    await waitFor(() => w.events('completion', 'prompt').length, 'prompt');
    const { key, executor } = entry();
    assert.equal(key.runId, runId);
    assert.equal(executor.attempt, key.attempt);
    assert.equal(executor.executionId, key.executionId);
    if (revoked) {
      for (const blocked of [true, false])
        await checked(group('server', 'blockUser', { id: 'first', user: 'alice', blocked }));
      await waitFor(() => entry().revoked, 'revoked');
    } else if (interrupt) {
      assert.equal((await cancel(mock.origin, runId, mock.interactions.reader(record))).status, 202);
      assert.ok(entry().cancelRequested);
    }
    if (interrupt || scenario === 'approval') await waitFor(() => w.events('completion', 'cancel').length, 'interrupt');
    rmSync(gate);
    await waitFor(() => w.events('ipc', 'exit').length && entry().phase === (clean ? 'settled' : 'recovering'), 'end');
    if (state || entry().outbox) await waitFor(() => entry().outbox?.status === 'confirmed', 'confirmed');
    const kind = scenario === 'bad' ? 'failed' : scenario === 'abort' ? 'aborted' : 'completed';
    assert.deepEqual(w.events('ipc', 'ended'), [{
      event: 'ended', key, kind, ref: JSON.stringify([key.executionId, key.attempt]), idle: false,
    }]);
    assert.deepEqual(w.events('ipc', 'exit'), [{ event: 'exit', code, signal: null, key, pid: executor.pid }]);

    const check = async stage => {
      const snapshot = await mock.query('first', 'run.query', { runId });
      const { outbox } = entry();
      const attempts = mock.resultAttempts.filter(a => a.runId === runId);
      const stopped = mock.frames.filter(f => f.type === 'mock.groups.stopped' && f.deliveryId === deliveryId).length;
      const slot = Object.values(w.ledger('first').sessions)[0].slot;
      t.diagnostic(JSON.stringify({ stage, code, kind, phase: entry().phase, held: slot === runId,
        state: snapshot.state, failure: snapshot.failureCode, terminal: snapshot.terminal, outbox: !!outbox,
        posts: attempts.length, replies: mock.counters.replies, stopped }));
      assert.equal(slot, clean ? undefined : runId);
      assert.equal(entry().phase, clean ? 'settled' : 'recovering');
      assert.deepEqual(entry().executor, executor);
      assert.deepEqual(entry().key, key);
      if (scenario === 'approval') assert.equal(entry().questionFailure, 'FULL_ACCESS_REQUIRED');
      assert.equal(!!entry().cancelRequested, interrupt === 'cancel');
      assert.equal(!!entry().revoked, revoked);
      assert.equal(stopped, 0);
      assert.equal(record.stopped, undefined);
      if (!state) {
        assert.deepEqual(snapshot, { runId, state: 'UNKNOWN_AFTER_RESTART', terminal: false });
        assert.equal(outbox, undefined);
        assert.equal(record.final, undefined);
        assert.equal(mock.store.attempts.length, 0);
      } else {
        assert.equal(snapshot.terminal, true);
        assert.equal(snapshot.state, state);
        assert.equal(snapshot.failureCode, failureCode);
        assert.equal(record.final.pointer.state, state);
        assert.equal(outbox.digest, record.final.digest);
        assert.deepEqual(await mock.refresh('first', runId), [200, record.final.pointer]);
        if (completed) {
          assert.deepEqual(receipts, [record.final, record.final]);
          assert.deepEqual(attempts[0].payload, attempts[1].payload);
          if (scenario === 'image') assert.equal(snapshot.result.body.attachmentId, outbox.image.reference.attachmentId);
          else assert.equal(record.final.text, 'natural');
        }
      }
      assert.equal(attempts.length, completed ? 2 : Number(!!state));
      assert.equal(mock.counters.resultPosts, attempts.length);
      assert.equal(mock.counters.replies, Number(completed));
      assert.equal(mock.counters.grants, 1);
      assert.deepEqual(w.events('ipc', 'go'), [{ event: 'go', key }]);
      assert.deepEqual(w.events('ipc', 'start'), [{ event: 'start', key, skip: false }]);
      assert.deepEqual(w.events('ipc', 'interrupt'), interrupt ? [{ event: 'interrupt', key }] : []);
      assert.equal(w.events('completion', 'prompt').length, 1);
    };
    await check('initial');
    if (clean) return;
    mock.disconnect('first');
    const next = await ready('first', first);
    await check('reconnected');
    host.child.kill('SIGTERM');
    await host.done;
    w.launch(['serve'], { preload });
    const current = await ready('first', next);
    let replay;
    const observe = raw => {
      const frame = JSON.parse(raw);
      if (frame.type === 'mock.channel.response' && frame.requestId === 'replay') replay = frame.payload.result;
    };
    current.ws.on('message', observe);
    mock.send('first', 'mock.channel.request', { ...request, connectionEpoch: current.epoch }, 'replay');
    await waitFor(() => replay, 'duplicate');
    current.ws.off('message', observe);
    assert.equal(replay.deliveryId, deliveryId);
    assert.equal(replay.sessionRef, entry().sessionRef);
    const stamp = await channel.stamp();
    for (const action of ['message', 'reset']) {
      const data = action === 'reset' ? stamp : { ...stamp, text: 'next', ...(revoked && { mentions: ['first'] }) };
      const response = await channel.call(action, data);
      assert.equal(response.status, 409);
      assert.equal(response.value.error.code, 'RUN_BUSY');
    }
    t.diagnostic('RUN_BUSY message=1 reset=1');
    await check('restarted');
  });
}

// Fail the actual file or ledger replacement in the Host only. An exception
// after rename leaves a readable ledger, so recovery must inspect its file.
for (const boundary of ['file', 'ledger', 'after-rename', 'after-rename-corrupt']) {
  test('exit 17 file result write failure: ' + boundary, async t => {
    const w = await world(t);
    const { mock } = w;
    const pin = w.installCodex('fixture.direct', 'fixture');
    install(w);
    w.config(w.configPath, { enabledAdapters: [pin], aiclawV2: { mockMarkdownResult: true,
      ...w.base({ adapterId: pin.id, frameworkId: 'fixture', model: 'fixture' }) } });
    const fault = join(w.root, 'fault.mjs');
    const after = boundary.startsWith('after-rename');
    writeFileSync(fault, `
      import ${JSON.stringify(new URL('./execution-barrier.mjs', import.meta.url).href)};
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        const fail = ${boundary === 'file'} ? to.endsWith('.md') :
          to.endsWith('/ledger.json') && JSON.parse(fs.readFileSync(from)).deliveries['#long']?.outbox;
        if (!fail || ${after}) rename(from, to);
        if (fail) throw Error('synthetic write fault');
      };
      syncBuiltinESMExports();
    `);
    const host = w.start({ preload: fault });
    await host.ready();
    const record = mock.trigger({ deliveryId: 'long', text: 'file' });
    await waitFor(() => host.child.exitCode !== null, 'fatal write failure');
    assert.deepEqual(await host.done, [1, null]);
    assert.equal(w.events('ipc', 'exit')[0].code, 17);
    assert.match(host.error(), /AIClaw Host ledger - (Result file|Ledger) write failed/);
    assert.equal(mock.resultAttempts.length, 0);
    assert.equal(mock.store.attempts.length, 0);
    assert.equal(record.final, undefined);
    const dir = dirname(w.ledgerPath());
    const files = () => readdirSync(dir).filter(file => file.endsWith('.md'));
    assert.equal(files().length, Number(boundary !== 'file'));
    const entry = () => w.ledger().deliveries['#long'];
    assert.equal(!!entry().outbox?.markdown, after);
    const { key, executor } = entry();
    const { runId } = record;
    if (boundary === 'after-rename-corrupt') {
      const path = join(dir, files()[0]);
      rmSync(path);
      writeFileSync(path, 'y'.repeat(262145), { mode: 0o400 });
    }
    await w.start().ready();
    const publish = boundary === 'after-rename';
    if (after) await w.waitDelivery('long', item => item.outbox.status === (publish ? 'confirmed' : 'rejected'));
    else assert.equal(files().length, 0);
    assert.equal(entry().phase, 'recovering');
    assert.deepEqual(entry().key, key);
    assert.deepEqual(entry().executor, executor);
    assert.equal(w.ledger().sessions['#room'].slot, runId);
    mock.trigger({ deliveryId: 'blocked' });
    const busy = await w.waitDelivery('blocked', item => item.outbox?.status === 'confirmed');
    assert.equal(busy.outbox.payload.failureCode, 'RUN_BUSY');
    assert.equal(mock.resultAttempts.filter(a => a.runId === busy.runId).length, 1);
    assert.equal(mock.resultAttempts.filter(a => a.runId === runId).length, Number(publish));
    assert.equal(mock.store.attempts.length, Number(publish));
    assert.equal(mock.counters.replies, Number(publish));
    assert.equal(w.events('completion', 'prompt').length, 1);
    if (publish) {
      assert.equal(record.final.digest, entry().outbox.digest);
      assert.equal(record.final.pointer.state, 'COMPLETED');
      assert.deepEqual(await mock.refresh('a', runId), [200, record.final.pointer]);
    } else {
      assert.deepEqual(await mock.query('a', 'run.query', { runId }),
        { runId, state: 'UNKNOWN_AFTER_RESTART', terminal: false });
      assert.equal(record.final, undefined);
    }
    t.diagnostic('fatal=1 initialPosts=0 restartPosts=' + Number(publish) + ' busyPosts=1 held=true');
  });
}
