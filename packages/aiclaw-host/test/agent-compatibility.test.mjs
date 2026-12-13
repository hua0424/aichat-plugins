import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { questions } from '../examples/question-client.mjs';
import { cancel } from '../examples/run-cancel.mjs';
import { sha, world, waitFor } from './host-fixture.mjs';

const linux = process.platform === 'linux' ? test : test.skip;
const preload = fileURLToPath(new URL('./execution-barrier.mjs', import.meta.url));
const confirmed = entry => entry.outbox?.status === 'confirmed';

async function setup(t, frameworkId = 'codex') {
  const w = await world(t, undefined, { questions: true, streaming: true });
  writeFileSync(join(w.root, 'check-ipc'), '');
  const source = readFileSync(new URL('./native-protocol.mjs', import.meta.url), 'utf8');
  const binary = join(w.root, frameworkId);
  writeFileSync(binary, '#!' + process.execPath + '\n' + source, { mode: 0o700 });
  const settings = { aiclawV2: { ...w.base({ frameworkId, model: 'fixture/model' }),
    mockQuestions: true, mockRunPreview: true, mockRunCancel: true } };
  w.config(w.configPath, settings);
  const native = event => w.events('native', event);
  const cli = async (args, status = 0) => {
    const proc = w.launch(args);
    assert.equal((await proc.done)[0], status);
    return proc.output();
  };
  const launch = async () => {
    await cli(['configure', '--adapter', 'aiclaw.oar']);
    assert.deepEqual(w.settings(w.configPath).agentDefaults[frameworkId], { frameworkId, adapterId: 'aiclaw.oar' });
    const host = w.start({ preload });
    await host.ready();
    return host;
  };
  return { w, binary, native, launch, cli };
}

linux('Codex app-server binds native turn, shields preview and answers once across resume', async t => {
  const { w, binary, native, launch, cli } = await setup(t);
  const [item] = JSON.parse(await cli(['discover']));
  assert.equal(item.pin.version, '0.147.0');
  assert.equal(item.ready.questionMode, 'same_run');
  assert.ok(item.ready.capabilities.includes('questions'));
  assert.equal(item.ready.nativeVersion, 'codex-cli 0.172.0');
  const pin = sha(binary + readFileSync(binary, 'utf8'));
  assert.equal(item.ready.installationId, 'sha256:' + sha(JSON.stringify(['builtin', pin])));
  await launch();
  for (const [index, expected] of ['园林', '海岸'].entries()) {
    const deliveryId = 'ask-' + index;
    const configVersion = String(index + 2);
    Object.assign(w.mock.instances.get('a'), { persona: 'guide-' + index, configVersion });
    w.mock.send('a', 'aiclaw.config.updated', { aiclawId: 'a', configVersion });
    const run = w.mock.trigger({ deliveryId, text: 'ask', configVersion });
    await waitFor(() => run.runId, 'grant');
    const reader = w.mock.interactions.reader(run);
    const request = body => questions(w.mock.origin, run.runId, reader, body);
    let card;
    for (let i = 0; i < 300 && !run.final; i++) {
      const snapshot = await (await request()).json();
      if (snapshot.cards?.length) {
        assert.equal(snapshot.cards.length, 1);
        card = snapshot.cards[0];
        break;
      }
      await delay(30);
    }
    assert.ok(card, 'missing native question');
    assert.equal(w.ledger().deliveries['#' + deliveryId].phase, 'waiting_input');
    assert.equal(card.questions[0].text, '走哪条路？');
    assert.doesNotMatch(JSON.stringify(card), /PRIVATE/);
    assert.deepEqual(await waitFor(() => {
      const events = w.mock.previews.read(run).events;
      return events?.length >= 3 && events;
    }, 'live preview'), [
      { seq: 1, kind: 'tool', call: 1, phase: 'start' },
      { seq: 2, kind: 'tool', call: 1, phase: 'end' },
      { seq: 3, kind: 'text_delta', text: '路线' },
    ]);
    const body = { action: 'answer', interactionId: card.interactionId, answer: { kind: 'answered',
      values: { [card.questions[0].id]: { selected: [String(index + 1)] } } } };
    assert.equal((await request(body)).status, 202);
    assert.equal((await request(body)).status, 409);
    const entry = await w.waitDelivery(deliveryId, confirmed);
    assert.equal(entry.interactions[card.interactionId], 'written');
    assert.equal(native('prompt')[index].inputId, entry.key.attempt);
    assert.equal(run.final.text, '路线' + expected + '行程');
    assert.equal(w.mock.counters.replies, index + 1);
  }
  assert.equal(native('prompt').length, 2);
  assert.equal(native('foreign-reply').length, 0);
  assert.deepEqual(native('prompt').map(e => e.pid), native('answered').map(e => e.pid));
  assert.deepEqual(native('answered').map(e => e.valid), [true, true]);
  assert.ok(native('start').every(e => e.cwd && e.full && e.questions));
  assert.ok(native().every(e => e.clean !== false && e.event !== 'unexpected'));
  const opens = native().filter(e => e.event.startsWith('thread/'));
  assert.deepEqual(opens.map(e => e.event), ['thread/start', 'thread/resume']);
  assert.equal(opens[1].threadId, 'synthetic-thread');
  assert.equal(opens[1].sandbox, 'danger-full-access');
  assert.deepEqual(opens.map(e => e.baseInstructions), ['guide-0', 'guide-1']);
  assert.ok(opens.every(e => e.cwd && e.model === 'fixture/model' && e.approvalPolicy === 'never'));
  const ipc = w.events('ipc', 'checked');
  assert.ok(ipc.every(e => e.clean));
  for (const type of ['probe', 'go', 'question', 'preview', 'ended']) assert.ok(ipc.some(e => e.type === type));
  assert.doesNotMatch(JSON.stringify(w.ledger()), /PRIVATE-|走哪条路/);
  appendFileSync(binary, '\n// changed installation\n');
  w.mock.trigger({ deliveryId: 'drift' });
  const drift = await w.waitDelivery('drift', confirmed);
  assert.equal(drift.outbox.payload.state, 'FAILED');
  assert.equal(native('prompt').length, 2);
});

linux('Codex app-server rejects unrelated terminal and text, retries delivery only', async t => {
  const { w, launch, native } = await setup(t);
  await launch();
  w.mock.faults.dropResult = 1;
  const run = w.mock.trigger({ deliveryId: 'retry', text: 'foreign-end' });
  w.mock.trigger({ deliveryId: 'retry' });
  await w.waitDelivery('retry', e => confirmed(e) && e.copies === 2);
  assert.equal(run.final.text, '路线继续');
  assert.equal(native('prompt').length, 1);
  assert.equal(w.mock.counters.replies, 1);
  assert.equal(w.mock.counters.resultPosts, 2);
});

linux('Codex app-server cancellation needs interrupted turn and clean executor exit', async t => {
  const { w, launch, native } = await setup(t);
  await launch();
  const run = w.mock.trigger({ deliveryId: 'stop', text: 'hold' });
  await waitFor(() => native('prompt').length, 'prompt');
  assert.equal((await cancel(w.mock.origin, run.runId, w.mock.interactions.reader(run))).status, 202);
  await w.waitDelivery('stop', confirmed);
  assert.equal(run.final.pointer.state, 'CANCELLED');
  assert.deepEqual(native('interrupt').map(e => e.matched), [true]);
  assert.deepEqual(native('exit').map(e => e.code), [0]);
  assert.deepEqual(w.events('ipc', 'ended').map(e => e.kind), ['aborted']);
  assert.deepEqual(w.events('ipc', 'exit').map(e => e.code), [0]);
  assert.equal(w.mock.counters.replies, 0);
});

linux('Codex app-server loss holds slot across Host restart without replay', async t => {
  const { w, launch, native } = await setup(t);
  const host = await launch();
  const run = w.mock.trigger({ deliveryId: 'loss', text: 'crash' });
  await w.waitDelivery('loss', e => e.phase === 'recovering');
  w.mock.trigger({ deliveryId: 'loss' });
  await w.waitDelivery('loss', e => e.copies === 2 && e.phase === 'recovering');
  host.child.kill('SIGTERM');
  await host.done;
  await w.start().ready();
  const snapshot = await w.mock.query('a', 'run.query', { runId: run.runId });
  assert.equal(snapshot.state, 'UNKNOWN_AFTER_RESTART');
  assert.deepEqual(native('exit').map(e => e.code), [7]);
  const busy = w.mock.trigger({ deliveryId: 'busy' });
  await w.waitDelivery('busy', confirmed);
  assert.equal(busy.final.text, 'RUN_BUSY');
  assert.equal(native('prompt').length, 1);
  assert.equal(run.final, undefined);
});

linux('Codex unexpected approval is declined and fails the run', async t => {
  const { w, launch, native } = await setup(t);
  await launch();
  const run = w.mock.trigger({ deliveryId: 'approval', text: 'approval' });
  await w.waitDelivery('approval', confirmed);
  assert.equal(run.final.failureCode, 'FULL_ACCESS_REQUIRED');
  assert.deepEqual(native('approval').map(e => e.declined), [true]);
  assert.equal(w.mock.counters.replies, 0);
});

linux('Codex unverified version does not negotiate questions', async t => {
  const { w, cli, launch, native } = await setup(t);
  writeFileSync(join(w.root, 'old'), '');
  const [{ ready }] = JSON.parse(await cli(['discover']));
  assert.equal(ready.questionMode, 'unverified');
  assert.ok(!ready.capabilities.includes('questions'));
  await launch();
  const run = w.mock.trigger({ deliveryId: 'old', text: 'ask' });
  await w.waitDelivery('old', confirmed);
  assert.equal(native('start')[0].questions, false);
  assert.equal(run.final.text, '路线declined');
  assert.equal(w.events('ipc', 'checked').some(e => e.type === 'question'), false);
});

linux('OpenCode full access fails closed in Host, isolated OAR ACP can load and continue', async t => {
  const { w, cli, native } = await setup(t, 'opencode');
  await cli(['configure', '--adapter', 'aiclaw.oar'], 1);
  assert.equal(w.settings(w.configPath).agentDefaults, undefined);
  assert.equal(native('version').length, 1);
  assert.equal(native('start').length, 0);
  const script = fileURLToPath(new URL('./opencode-session.mjs', import.meta.url));
  const proc = spawnSync(process.execPath, [script], { env: { PATH: w.root, HOME: w.root }, cwd: w.root,
    encoding: 'utf8', timeout: 15000 });
  assert.equal(proc.status, 0, proc.stderr);
  assert.equal(native('session/new')[0].cwd, true);
  assert.equal(native('session/load')[0].sessionId, 'synthetic-thread');
  assert.equal(native('session/load')[0].cwd, true);
  assert.deepEqual(native('model').map(e => [e.id, e.value]), Array(2).fill(['model', 'fixture/model']));
  assert.deepEqual(native('permission').map(e => e.optionId), ['always', 'always']);
  assert.deepEqual(native('prompt').map(e => e.thread), [true, true]);
  assert.ok(native().every(e => e.clean !== false && e.event !== 'unexpected'));
});
