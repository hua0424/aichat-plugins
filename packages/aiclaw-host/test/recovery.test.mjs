import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fixtureRuntime, waitFor, world } from './host-fixture.mjs';
import { questions } from '../examples/question-client.mjs';
import { cancel, scenario } from '../examples/run-cancel.mjs';
import { channelExample, selection } from '../examples/channels.mjs';

const preload = fileURLToPath(new URL('./execution-barrier.mjs', import.meta.url));
const confirmed = entry => entry.outbox?.status === 'confirmed';
const paths = [['direct', 'standalone'], ['oar', 'questions']];

for (const [success, slow] of [[true, false], [false, false], [true, true]]) {
  test('late profile notification interrupts backoff within the original deadline, success=' + success + ', slow=' + slow, async t => {
    const w = await world(t);
    const pin = w.installCodex('late');
    w.config(w.configPath, { enabledAdapters: [pin],
      aiclawV2: w.base({ adapterId: pin.id, frameworkId: 'codex', model: 'fixture' }) });
    await w.start().ready();
    const { mock } = w;
    const polls = [];
    const gate = Promise.withResolvers();
    mock.faults.beforeProfile = () => {
      polls.push(performance.now());
      if (slow && polls.length === 1) return gate.promise;
    };
    const record = mock.trigger({ deliveryId: 'late', configVersion: '2' });
    await w.waitDelivery('late', entry => entry.phase === 'queued');
    const start = performance.now();
    await delay(4580);
    assert.equal(w.events(pin.id, 'open').length, 0);
    const before = polls.length;
    const notice = performance.now();
    if (success) Object.assign(mock.instances.get('a'), { configVersion: '3', persona: 'fresh' });
    for (const configVersion of ['3', '3', '2'])
      mock.send('a', 'aiclaw.config.updated', { aiclawId: 'a', configVersion });
    const entry = await w.waitDelivery('late', item => !!item.outbox);
    gate.resolve();
    const elapsed = performance.now() - start;
    t.diagnostic(JSON.stringify({ success, polls: polls.map(x => Math.round(x - start)), elapsed }));
    assert.equal(polls.length, before + 1);
    if (slow) assert.equal(before, 1);
    assert.ok(polls[before] - notice < 350);
    if (success) {
      assert.equal(entry.profileVersion, '3');
      assert.equal(w.events(pin.id, 'open')[0].persona, 'fresh');
    } else {
      assert.ok(elapsed > 4800 && elapsed < 5600);
      assert.equal(entry.outbox.payload.failureCode, 'PROFILE_VERSION_UNAVAILABLE');
      assert.equal(entry.key, undefined);
      mock.instances.get('a').configVersion = '4';
      mock.send('a', 'aiclaw.config.updated', { aiclawId: 'a', configVersion: '4' });
    }
    mock.trigger({ deliveryId: 'late' });
    await w.waitDelivery('late', item => confirmed(item) && item.copies === 2);
    assert.equal(w.events(pin.id, 'prompt').length, Number(success));
    assert.equal(record.final.pointer.state, success ? 'COMPLETED' : 'FAILED');
  });
}

for (const [path, runtime] of paths) {
  test(path + ' mixed negotiation closes a revoked private card even without social', async t => {
    const { w, client, create, card, group, checked } = await channelExample(t, { social: true, images: true,
      prepare(w, settings) { settings.mockHost.images = true; } });
    const connection = await create('first', selection());
    assert.ok(connection.token.groups && !connection.token.social);
    const dm = client();
    await dm.configure(runtime);
    const { record, deliveryId } = await dm.message('route');
    const { answer, send } = await card(record);
    for (const blocked of [true, false]) await checked(group('server', 'blockUser', { id: 'first', user: 'alice', blocked }));
    assert.equal((await send(answer)).status, 404);
    const entry = await waitFor(() => {
      const value = w.ledger('first').deliveries['#' + deliveryId];
      return record.stopped && value.phase === 'settled' && value;
    }, 'private stop evidence');
    assert.equal(entry.interactions[answer.interactionId], 'closed');
    assert.equal(entry.phase, 'settled');
    assert.equal(w.events(path, 'cancel').length, 1);
    assert.equal(w.events(path, 'write').length, 0);
    assert.equal(w.mock.resultAttempts.length, 0);
  });
}

for (const [path, runtime] of paths) {
  test(path + ' only the initiator cancels running and waiting turns, acceptance retains the slot', async t => {
    const { w, dm, finish, card } = await scenario(t, runtime);
    const { mock } = w;
    const read = mock.interactions.reader;
    for (const text of ['running', 'slow-cancel']) {
      const run = await dm.message(text);
      const { record, deliveryId } = run;
      const { runId } = record;
      const question = text === 'slow-cancel' && await card(record);
      await waitFor(() => w.events(path, 'prompt').length === (question ? 2 : 1), 'prompt');
      const send = (token = read(record), ...args) => cancel(mock.origin, runId, token, ...args);
      for (const reader of [read(record, 'owner'), read(record, 'bob'), read(record, 'alice', 2),
        read(record, 'alice', 1, 'AICLAW')]) assert.equal((await send(reader)).status, 404);
      assert.equal((await send('invalid')).status, 401);
      assert.equal((await send(undefined, { stop: true })).status, 400);
      assert.equal((await send(undefined, {}, 'wrong')).status, 400);
      assert.equal(w.events(path, 'cancel').length, question ? 1 : 0);
      mock.faults.dropResult = 1;
      assert.equal((await send()).status, 202);
      if (question) {
        assert.equal((await send()).status, 202);
        assert.equal((await question.send(question.answer)).status, 409);
        assert.equal((await dm.call('reset', await dm.stamp())).value.error.code, 'RUN_BUSY');
        for (let i = 0; i < 3; i++) assert.equal((await mock.refresh('first', runId))[1].terminal, false);
        await waitFor(() => w.events(path, 'cancel').length === 2, 'requested, not stopped');
        assert.equal(record.final, undefined);
        writeFileSync(join(w.root, 'interrupt'), '');
      }
      assert.equal((await finish(run)).pointer.state, 'CANCELLED');
      await waitFor(() => confirmed(w.ledger('first').deliveries['#' + deliveryId]), 'retried result');
      assert.equal((await send()).status, 409);
    }
    const quiet = await dm.message('silent');
    assert.equal((await finish(quiet)).pointer.state, 'NO_REPLY');
    assert.equal(mock.counters.replies, 0);
    assert.equal(mock.counters.resultPosts, 5);
    assert.equal(w.events(path, 'prompt').length, 3);
    assert.equal(w.events(path, 'cancel').length, 2);
    assert.equal(w.events(path, 'write').length, 0);
    await dm.reset();
  });
}

test('without separate negotiation no run cancellation is possible', async t => {
  const { w, dm, card, finish } = await scenario(t, 'standalone', false);
  const run = await dm.message('route');
  const { send, answer } = await card(run.record);
  assert.equal((await cancel(w.mock.origin, run.record.runId, w.mock.interactions.reader(run.record))).status, 409);
  assert.equal((await send(answer)).status, 202);
  assert.equal((await finish(run)).pointer.state, 'COMPLETED');
  assert.equal(w.events('direct', 'cancel').length, 0);
});

for (const [path, runtime] of paths) {
  test(path + ' executor exits, proven child survives refresh and restart, local pidfd stop keeps unknown slot', async t => {
    const { w, host, dm, ready } = await scenario(t, runtime);
    if (path === 'direct') copyFileSync(new URL('./orphan.mjs', import.meta.url),
      join(w.root, 'node_modules/fixture-questions/orphan.mjs'));
    const { deliveryId, record } = await dm.message('orphan');
    const entry = () => w.ledger('first').deliveries['#' + deliveryId];
    const pulse = join(w.root, 'child-pulse');
    const progress = async () => {
      const previous = readFileSync(pulse, 'utf8');
      await waitFor(() => readFileSync(pulse, 'utf8') !== previous, 'survivor still writing');
    };
    await waitFor(() => entry().children?.length === 1 && existsSync(pulse), 'observed child');
    const { runId, key } = entry();
    const check = async (success, ...options) => {
      const cmd = w.launch(['reconcile', '--instance', 'first', '--run', runId, ...options]);
      assert.equal((await cmd.done)[0], success ? 0 : 1, cmd.error());
      if (success) return JSON.parse(cmd.output());
    };
    writeFileSync(join(w.root, 'exit-executor'), '');
    await waitFor(() => entry().phase === 'recovering', 'recovering');
    const prior = w.mock.sockets.get('first');
    host.child.kill('SIGKILL');
    await host.done;
    const restarted = w.launch(['serve']);
    await ready('first', prior);
    for (let i = 0; i < 3; i++) {
      const [status, snapshot] = await w.mock.refresh('first', runId);
      assert.equal(status, 200);
      assert.deepEqual(snapshot, { runId, state: 'UNKNOWN_AFTER_RESTART', terminal: false });
    }
    assert.equal((await dm.call('reset', await dm.stamp())).value.error.code, 'RUN_BUSY');
    assert.deepEqual(await check(true), { phase: 'recovering', held: true, evidence: 'live', members: 1 });
    await check(false, '--stop'); // active writer
    await progress();
    restarted.child.kill('SIGTERM');
    await restarted.done;
    await check(false, '--force');
    const ledger = w.ledger('first');
    const stored = ledger.deliveries['#' + deliveryId];
    const original = JSON.stringify(ledger);
    stored.children[0].start = '0';
    writeFileSync(w.ledgerPath('first'), JSON.stringify(ledger));
    await check(false, '--stop');
    await progress();
    writeFileSync(w.ledgerPath('first'), original);
    assert.equal((await check(true, '--stop')).evidence, 'stop_requested');
    const deadline = performance.now() + 12_000;
    for (;;) {
      const snapshot = await check(true);
      assert.ok(performance.now() < deadline, 'stop evidence timeout');
      if (snapshot.evidence === 'unknown') {
        assert.deepEqual(snapshot, { phase: 'recovering', held: true, evidence: 'unknown' });
        break;
      }
      assert.deepEqual(snapshot, { phase: 'recovering', held: true, evidence: 'live', members: 1 });
      await delay(50);
    }
    assert.deepEqual(entry().key, key);
    assert.equal(entry().outbox, undefined);
    assert.equal(w.events(path, 'prompt').length, 1);
    assert.equal(w.mock.counters.grants, 1);
    assert.equal(w.mock.counters.resultPosts, 0);
    assert.equal(record.final, undefined);
  });
}

test('real TTY picks the second candidate, retains JSONC and resumes only the restored original', async t => {
  const w = await world(t);
  const a = w.installCodex('fake.codex-a');
  const b = w.installCodex('fake.codex-b');
  const settings = { enabledAdapters: [a, b], aiclawV2: w.base({ frameworkId: 'codex', model: 'fixture' }),
    note: 'https://invalid.test/a/*b*/', nested: { agentDefaults: {} } };
  const original = '// local\n' + JSON.stringify(settings, null, 2).replace('"note":', '/* keep */ "note":') + ' // tail\n';
  writeFileSync(w.configPath, original);
  const interactive = w.launch(['configure'], { tty: true });
  await waitFor(() => interactive.output().includes('Adapter number?'), 'tty prompt');
  assert.match(interactive.output(), /fake.codex-a.*resume[\s\S]*fake.codex-b.*resume/);
  interactive.child.stdin.write('2\n');
  assert.equal((await interactive.done)[0], 0);
  const saved = readFileSync(w.configPath, 'utf8');
  assert.ok(saved.includes('"adapterId":"fake.codex-b"'));
  assert.ok(saved.includes('// local') && saved.includes('/* keep */') && saved.includes('// tail'));
  assert.ok(saved.includes(settings.note));
  const host = w.start();
  await host.ready();
  const send = async (deliveryId, roomId = 'locked') => {
    w.mock.trigger({ deliveryId, roomId });
    return w.waitDelivery(deliveryId, confirmed);
  };
  const first = await send('original');
  const select = w.launch(['configure', '--adapter', a.id]);
  assert.equal((await select.done)[0], 0);
  const dir = join(w.root, 'node_modules', b.package);
  renameSync(dir, dir + '.offline');
  assert.equal((await send('unavailable')).outbox.payload.failureCode, 'LOCAL_EXECUTION_UNAVAILABLE');
  assert.equal(w.events(a.id, 'prompt').length, 0);
  host.child.kill('SIGTERM');
  await host.done;
  renameSync(dir + '.offline', dir);
  await w.start().ready();
  await send('restored');
  await send('new', 'other');
  assert.deepEqual(w.events(b.id, 'open').map(e => e.target), ['create', 'resume']);
  assert.equal(w.events(a.id, 'prompt').length, 1);
  assert.equal(w.events(b.id, 'prompt').length, 2);
  assert.deepEqual(w.ledger().deliveries['#original'].key, first.key);
  assert.equal(w.ledger().deliveries['#unavailable'].key, undefined);
});

async function basic(t, path) {
  const w = await world(t, undefined, { questions: true });
  const direct = path === 'direct';
  const settings = { aiclawV2: { ...w.base({ adapterId: direct ? 'fixture.direct' : 'aiclaw.oar',
    frameworkId: 'fixture', model: 'fixture' }), mockRunCancel: true, mockQuestions: true } };
  if (direct) settings.enabledAdapters = [w.installCodex('fixture.direct', 'fixture')];
  else settings.aiclawV2.oarRuntimes = [fixtureRuntime(w.root)];
  w.config(w.configPath, settings);
  w.audit = event => w.events(direct ? 'fixture.direct' : 'oar', event);
  return w;
}

for (const [path] of paths) {
  test(path + ' crash immediately before and after the GO ledger replacement never replays', async t => {
    const w = await basic(t, path);
    const { mock } = w;
    for (const after of [false, true]) {
      const preload = join(w.root, 'barrier.mjs');
      const id = after ? 'after' : 'before';
      writeFileSync(preload, `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        const rename = fs.renameSync;
        fs.renameSync = (from, to) => {
          if (to.endsWith('/ledger.json') && JSON.parse(fs.readFileSync(from)).deliveries['#${id}']?.phase === 'go_committed') {
            if (${after}) rename(from, to);
            process.kill(process.pid, 'SIGKILL');
          }
          rename(from, to);
        };
        syncBuiltinESMExports();
      `);
      const host = w.start({ preload });
      await host.ready();
      const run = mock.trigger({ deliveryId: id });
      await waitFor(() => host.child.signalCode || host.child.exitCode !== null, 'GO crash barrier');
      assert.equal((await host.done)[1], 'SIGKILL');
      const entry = w.ledger().deliveries['#' + id];
      assert.equal(entry.phase, after ? 'go_committed' : 'queued');
      assert.equal(!!entry.key, after);
      const restart = w.start();
      await restart.ready();
      if (!after) assert.equal((await w.waitDelivery(id, confirmed)).outbox.payload.failureCode, 'LOCAL_EXECUTION_UNAVAILABLE');
      for (let i = 0; i < 3; i++) {
        const snapshot = await mock.query('a', 'run.query', { runId: run.runId });
        assert.equal(snapshot.state, after ? 'UNKNOWN_AFTER_RESTART' : 'FAILED');
        assert.equal(snapshot.terminal, !after);
      }
      if (after) {
        assert.equal(w.ledger().sessions['#room'].slot, run.runId);
        mock.trigger({ deliveryId: 'blocked' });
        assert.equal((await w.waitDelivery('blocked', confirmed)).outbox.payload.failureCode, 'RUN_BUSY');
      }
      restart.child.kill('SIGTERM');
      await restart.done;
    }
    assert.equal(w.audit('open').length, 0);
    assert.equal(w.audit('prompt').length, 0);
    assert.equal(mock.counters.replies, 0);
  });
}

for (const [path] of paths) {
  test(path + ' initiator cancels before GO and between open and prompt', async t => {
    const w = await basic(t, path);
    const { mock } = w;
    writeFileSync(join(w.root, 'hold-opened'), '');
    await w.start({ preload }).ready();
    for (const queued of [true, false]) {
      const deliveryId = queued ? 'queued' : 'opening';
      const record = mock.trigger({ deliveryId, configVersion: queued ? '99' : '1' });
      await w.waitDelivery(deliveryId, entry => queued ? entry.phase === 'queued' : existsSync(join(w.root, 'opened')));
      assert.equal((await cancel(mock.origin, record.runId, mock.interactions.reader(record))).status, 202);
      if (!queued) unlinkSync(join(w.root, 'hold-opened'));
      const done = await w.waitDelivery(deliveryId, confirmed);
      assert.equal(done.outbox.payload.state, 'CANCELLED');
      assert.equal(!!done.key, !queued);
      if (!queued) {
        assertAborted(w, done, true);
        assert.equal(w.ledger().sessions['#room'].opened, undefined);
      }
      assert.equal(w.audit('prompt').length, 0);
    }
    assert.equal(w.audit('open').length, 1);
    assert.equal(mock.counters.replies, 0);
  });

  test(path + ' stalled publication leaves capacity, competing INLINE terminal is fenced by 409', async t => {
    const w = await basic(t, path);
    const { mock } = w;
    const { epoch } = await w.start().ready();
    const gate = Promise.withResolvers();
    mock.faults.beforeResult = attempt => attempt.payload.result?.body.text === 'blocked' && gate.promise;
    const prior = mock.trigger({ deliveryId: 'previous', text: 'blocked' });
    try {
      await waitFor(() => mock.resultAttempts.length === 1, 'held POST');
      const fresh = mock.trigger({ deliveryId: 'new', roomId: 'another' });
      await w.waitDelivery('new', confirmed);
      assert.equal(fresh.final.pointer.state, 'COMPLETED');
      assert.equal(prior.final, undefined);
      const response = await fetch(mock.origin + '/api/v2/plugin/runs/' + prior.runId + '/result', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + mock.tokenFor('a') },
        body: JSON.stringify({ connectionEpoch: epoch, state: 'NO_REPLY' }),
      });
      assert.equal(response.status, 200);
    } finally { gate.resolve(); }
    await w.waitDelivery('previous', d => d.outbox?.status === 'rejected');
    assert.equal(mock.resultAttempts[0].status, 409);
    assert.equal(prior.final.pointer.state, 'NO_REPLY');
    mock.disconnect('a');
    await waitFor(() => mock.sockets.get('a').epoch !== epoch, 'new epoch');
    for (let i = 0; i < 3; i++) {
      const snapshot = await mock.query('a', 'run.query', { runId: prior.runId });
      assert.equal(snapshot.terminal, false);
      assert.equal(snapshot.result, undefined);
    }
    await delay(500);
    assert.equal(mock.counters.replies, 1);
    assert.equal(mock.resultAttempts.length, 3);
    assert.equal(w.audit('prompt').length, 2);
  });
}

function assertAborted(w, { key, executor }, skip) {
  const ref = JSON.stringify([key.executionId, key.attempt]);
  const events = w.events('ipc').filter(item => {
    if (item.event === 'checked' && !Object.hasOwn(item, 'key')) return false;
    assert.ok(item.key?.runId, 'missing RunKey on ' + item.event);
    return item.key.runId === key.runId;
  });
  assert.deepEqual(events, [
    { event: 'go', key },
    { event: 'start', skip, key },
    ...(skip ? [] : [{ event: 'interrupt', key }]),
    { event: 'ended', key, kind: 'aborted', ref, idle: false },
    { event: 'exit', code: 0, signal: null, key, pid: executor.pid },
  ]);
  assert.throws(() => process.kill(-executor.group, 0), { code: 'ESRCH' });
}

for (const [path, runtime] of paths) {
  test(path + ' same-tick double abort and natural completion consume exactly one turn each', async t => {
    const w = await world(t);
    const cwd = w.root;
    const ends = [];
    let prompt, abort, close;
    if (path === 'oar') {
      const { runtime } = await import('./question-runtime.mjs');
      const session = await runtime.session(await runtime.installation(), { cwd, userQuestions: 'host' });
      session.events(event => {
        if (event.kind === 'turn_ended') ends.push([event.inputId, event.outcome.kind]);
      });
      prompt = inputId => session.prompt('finish-next-tick', { inputId });
      abort = () => session.abort();
      close = () => session.dispose();
    } else {
      const { adapter } = await import('./question-direct.mjs');
      const session = await adapter.open({ cwd }, adapter.frameworks[0], { kind: 'create' });
      let key;
      prompt = inputId => {
        key = { executionId: inputId, attempt: inputId };
        return session.run(key, { text: 'finish-next-tick' }).then(end => ends.push([inputId, end.kind]));
      };
      abort = () => session.cancel(key);
      close = () => session.close();
    }
    try {
      const early = crypto.randomUUID(), natural = crypto.randomUUID();
      const first = prompt(early);
      assert.equal(w.events(path, 'prompt').length, 1);
      await Promise.all([abort(), abort(), first]);
      await waitFor(() => ends.length === 1, 'early abort');
      await prompt(natural);
      await waitFor(() => ends.length === 2, 'natural end');
      await abort();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(ends, [[early, 'aborted'], [natural, 'completed']]);
      assert.deepEqual(w.events(path, 'turn_ended').map(e => e.kind), ['aborted', 'completed']);
      assert.equal(w.events(path, 'cancel').length, 1);
    } finally { await close(); }
  });

  test(path + ' accepted twice while the aborted turn is still live posts exactly one CANCELLED', async t => {
    const { w, dm, finish } = await scenario(t, runtime);
    const gate = join(w.root, 'hold-end');
    writeFileSync(gate, '');
    const run = await dm.message('running');
    const { mock } = w;
    await waitFor(() => w.events(path, 'prompt').length, 'live prompt');
    try {
      for (let i = 0; i < 2; i++)
        assert.equal((await cancel(mock.origin, run.record.runId, mock.interactions.reader(run.record))).status, 202);
      await waitFor(() => w.events(path, 'cancel').length, 'accepted');
      assert.equal(w.events(path, 'turn_ended').length, 0);
      assert.equal(mock.resultAttempts.length, 0);
      assert.equal(Object.values(w.ledger('first').sessions)[0].slot, run.record.runId);
    } finally { unlinkSync(gate); }
    assert.equal((await finish(run)).pointer.state, 'CANCELLED');
    await waitFor(() => confirmed(w.ledger('first').deliveries['#' + run.deliveryId]), 'confirmed');
    assert.deepEqual(w.events(path, 'turn_ended').map(e => e.kind), ['aborted']);
    assert.equal(w.events(path, 'prompt').length, 1);
    assert.equal(w.events(path, 'cancel').length, 1);
    assert.equal(mock.counters.resultPosts, 1);
    assert.equal(mock.counters.replies, 0);
  });
}

for (const [path] of paths) {
  test(path + ' mixed groups-only revocation interrupts a next_message DM, never a later turn', async t => {
    const { w, client, create, group, checked, finish } = await channelExample(t, {
      social: true, images: true, preload,
      prepare(w, settings, catalog) {
        settings.mockHost.images = true;
        settings.mockHost.oarRuntimes[1] += '?mode=next_message';
        catalog.runtime.direct = { adapterId: 'example.questions', frameworkId: 'next_message' };
      },
    });
    const { token, epoch } = await create('first', selection());
    assert.ok(token.groups && !token.social && !token.runCancel);
    const { mock } = w;
    const dm = client();
    await dm.configure(path === 'direct' ? 'direct' : 'questions');
    const permits = [];
    mock.faults.beforePermit = stage => { permits.push(stage); };
    const gate = join(w.root, 'hold-end');
    writeFileSync(gate, '');
    const { record, deliveryId } = await dm.message('running');
    const entry = () => w.ledger('first').deliveries['#' + deliveryId];
    const session = () => Object.values(w.ledger('first').sessions)[0];
    const repeat = () => mock.send('first', 'mock.groups.revoked', { protocol: token.groups, aiclawId: 'first',
      connectionEpoch: epoch, deliveries: [deliveryId, deliveryId] });
    try {
      await waitFor(() => w.events(path, 'prompt').length, 'private prompt');
      assert.equal(session().ready.questionMode, 'next_message');
      const reader = mock.interactions.reader(record);
      assert.equal((await cancel(mock.origin, record.runId, reader)).status, 409);
      assert.equal((await questions(mock.origin, record.runId, reader)).status, 409);
      for (const blocked of [true, false])
        await checked(group('server', 'blockUser', { id: 'first', user: 'alice', blocked }));
      repeat();
      await waitFor(() => entry().revoked && w.events(path, 'cancel').length, 'interrupt');
      assert.equal((await dm.call('reset', await dm.stamp())).value.error.code, 'RUN_BUSY');
      assert.equal(entry().phase, 'running');
      assert.equal(session().slot, record.runId);
      assert.equal(record.stopped, undefined);
      assert.equal(w.events('ipc', 'ended').length, 0);
    } finally { unlinkSync(gate); }
    await waitFor(() => record.stopped && entry().phase === 'settled', 'confirmed stopped');
    assertAborted(w, entry(), false);
    assert.equal(session().slot, undefined);
    assert.equal(w.events(path, 'prompt').length, 1);
    assert.equal(w.events(path, 'cancel').length, 1);
    assert.deepEqual(w.events(path, 'turn_ended').map(e => e.kind), ['aborted']);
    assert.equal(mock.counters.replies, 0);
    assert.equal(mock.resultAttempts.length, 0);
    assert.deepEqual(permits, []);
    writeFileSync(gate, '');
    const next = await dm.message('finish-next-tick');
    try {
      await waitFor(() => w.events(path, 'prompt').length === 2, 'later prompt');
      repeat();
      await dm.read();
      assert.equal(session().slot, next.record.runId);
    } finally { unlinkSync(gate); }
    assert.equal((await finish(next)).pointer.state, 'COMPLETED');
    assert.equal(w.events('ipc', 'exit').length, 2);
    assert.deepEqual(w.events('ipc', 'interrupt').map(e => e.key), [entry().key]);
    assert.equal(w.events(path, 'cancel').length, 1);
    assert.equal(mock.resultAttempts.length, 1);
    assert.equal(mock.resultAttempts[0].runId, next.record.runId);
  });
}

for (const [path, runtime] of paths) {
  test(path + ' revocation between durable GO and opened skips the first start and allows fresh work', async t => {
    const { w, create, client, group, checked, finish } = await channelExample(t, { preload });
    await create('first', selection());
    const c = client('team');
    await c.configure(runtime);
    const gate = join(w.root, 'hold-go');
    writeFileSync(gate, '');
    const { record, deliveryId } = await c.message('plain');
    const entry = () => w.ledger('first').deliveries['#' + deliveryId];
    const session = () => Object.values(w.ledger('first').sessions)[0];
    try {
      await waitFor(() => existsSync(join(w.root, 'go')), 'durable GO');
      assert.equal(entry().phase, 'go_committed');
      assert.equal(w.events(path, 'open').length, 0);
      for (const rooms of [[], ['team']]) await checked(group('owner', 'preset', { id: 'first', rooms }));
      await waitFor(() => entry().revoked, 'revoked before open');
      assert.equal(session().slot, record.runId);
      assert.equal(record.stopped, undefined);
    } finally { unlinkSync(gate); }
    await waitFor(() => record.stopped && entry().phase === 'settled', 'stopped after skip');
    assertAborted(w, entry(), true);
    assert.equal(session().slot, undefined);
    assert.equal(session().opened, undefined);
    assert.equal(session().nativeRef, undefined);
    assert.equal(w.events(path, 'prompt').length, 0);
    assert.equal(w.mock.resultAttempts.length, 0);
    assert.equal((await finish(await c.message('coast'))).pointer.state, 'COMPLETED');
    assert.deepEqual(w.events(path, 'open').map(e => e.target), ['create', 'create']);
    assert.equal(w.events(path, 'prompt').length, 1);
  });

  test(path + ' start permit in flight skips accepted cancellation on success or error, ordinary error holds', async t => {
    const { w, create, client, finish } = await channelExample(t, { preload,
      prepare(w, settings) { settings.mockHost.runCancel = true; } });
    await create('first', selection());
    const c = client('team');
    await c.configure(runtime);
    const { mock } = w;
    for (const result of ['permit', 'error', 'ordinary']) {
      const gate = Promise.withResolvers();
      let waiting = false;
      mock.faults.beforePermit = async stage => {
        if (stage !== 'start') return;
        waiting = true;
        await gate.promise;
        if (result !== 'permit') throw Error('permit failed');
      };
      const run = await c.message('plain');
      const entry = () => w.ledger('first').deliveries['#' + run.deliveryId];
      const session = () => Object.values(w.ledger('first').sessions)[0];
      try {
        await waitFor(() => waiting, 'start permit requested');
        if (result !== 'ordinary') {
          const response = await cancel(mock.origin, run.record.runId, mock.interactions.reader(run.record));
          assert.equal(response.status, 202);
          assert.equal(entry().cancelRequested, true);
        }
        assert.equal(entry().phase, 'go_committed');
        assert.equal(session().slot, run.record.runId);
        assert.equal(run.record.final, undefined);
      } finally { gate.resolve(); }
      if (result === 'ordinary') {
        await waitFor(() => entry().phase === 'recovering', 'no independent stop evidence');
        assert.equal(session().slot, run.record.runId);
        assert.equal(run.record.stopped, undefined);
        assert.equal(entry().outbox, undefined);
      } else {
        assert.equal((await finish(run)).pointer.state, 'CANCELLED');
        assertAborted(w, entry(), true);
        assert.equal(session().slot, undefined);
        assert.equal(session().opened, undefined);
      }
    }
    assert.equal(w.events(path, 'prompt').length, 0);
    assert.equal(mock.counters.resultPosts, 2);
    assert.equal(mock.counters.replies, 0);
  });
}

test('first skipped open on a non-resumable adapter does not poison the next delivery', async t => {
  const w = await basic(t, 'direct');
  const file = join(w.root, 'node_modules/fixture.direct/index.js');
  writeFileSync(file, readFileSync(file, 'utf8').replaceAll("['resume']", '[]').replace('return { nativeRef,', 'return {'));
  writeFileSync(join(w.root, 'hold-opened'), '');
  await w.start({ preload }).ready();
  const run = w.mock.trigger({ deliveryId: 'skipped' });
  await waitFor(() => existsSync(join(w.root, 'opened')), 'first open');
  assert.equal((await cancel(w.mock.origin, run.runId, w.mock.interactions.reader(run))).status, 202);
  unlinkSync(join(w.root, 'hold-opened'));
  const entry = await w.waitDelivery('skipped', confirmed);
  assertAborted(w, entry, true);
  assert.equal(entry.outbox.payload.state, 'CANCELLED');
  assert.equal(w.audit('prompt').length, 0);
  assert.equal(w.ledger().sessions['#room'].opened, undefined);
  assert.deepEqual(w.ledger().sessions['#room'].ready.capabilities, []);
  w.mock.trigger({ deliveryId: 'fresh' });
  assert.equal((await w.waitDelivery('fresh', confirmed)).outbox.payload.state, 'COMPLETED');
  w.mock.trigger({ deliveryId: 'lost' });
  assert.equal((await w.waitDelivery('lost', confirmed)).outbox.payload.failureCode, 'LOCAL_EXECUTION_UNAVAILABLE');
  assert.deepEqual(w.audit('open').map(e => e.target), ['create', 'create']);
  assert.equal(w.audit('prompt').length, 1);
});

test('clean exit with a foreign end after revoked open cannot prove stopped', async t => {
  const { w, create, client, checked, group } = await channelExample(t, { preload });
  await create('first', selection());
  const c = client('team');
  await c.configure('standalone');
  const gate = join(w.root, 'hold-opened');
  writeFileSync(gate, '');
  writeFileSync(join(w.root, 'foreign-end'), '');
  const { record, deliveryId } = await c.message('plain');
  const entry = () => w.ledger('first').deliveries['#' + deliveryId];
  try {
    await waitFor(() => existsSync(join(w.root, 'opened')), 'opened');
    for (const rooms of [[], ['team']]) await checked(group('owner', 'preset', { id: 'first', rooms }));
    await waitFor(() => entry().revoked, 'explicit revoke');
  } finally { unlinkSync(gate); }
  await waitFor(() => entry().phase === 'recovering', 'foreign end discarded');
  assert.equal(Object.values(w.ledger('first').sessions)[0].slot, record.runId);
  assert.equal((await c.call('reset', await c.stamp())).value.error.code, 'RUN_BUSY');
  assert.equal(record.stopped, undefined);
  assert.equal(w.mock.resultAttempts.length, 0);
  assert.equal(w.events('direct', 'prompt').length, 0);
  assert.equal(w.events('ipc', 'exit')[0].code, 0);
  assert.equal(w.events('ipc', 'start')[0].skip, true);
});
