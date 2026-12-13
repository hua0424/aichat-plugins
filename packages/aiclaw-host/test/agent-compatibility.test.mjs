import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { channelExample, selection } from '../examples/channels.mjs';
import { questions } from '../examples/question-client.mjs';
import { cancel } from '../examples/run-cancel.mjs';
import { sha, world, waitFor } from './host-fixture.mjs';

const linux = process.platform === 'linux' ? test : test.skip;
const preload = fileURLToPath(new URL('./execution-barrier.mjs', import.meta.url));
const confirmed = entry => entry.outbox?.status === 'confirmed';

function installNative(w, frameworkId) {
  writeFileSync(join(w.root, 'check-ipc'), '');
  const source = readFileSync(new URL('./native-protocol.mjs', import.meta.url), 'utf8');
  const binary = join(w.root, frameworkId);
  writeFileSync(binary, '#!' + process.execPath + '\n' + source, { mode: 0o700 });
  return binary;
}

async function setup(t, frameworkId = 'codex') {
  const w = await world(t, undefined, { questions: true, streaming: true });
  const binary = installNative(w, frameworkId);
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

for (const text of ['ask', 'twice']) {
  linux('Codex system actor declines only the first native request: ' + text, async t => {
    const { w, create, client, finish } = await channelExample(t, {
      images: true, social: true, preload,
      prepare(w, settings, catalog) {
        installNative(w, 'codex');
        Object.assign(settings.mockHost, { images: true, social: true });
        settings.mockHost.oarRuntimes.push(new URL('./social-runtime.mjs', import.meta.url).href);
        catalog.runtime.builtin = { adapterId: 'aiclaw.oar', frameworkId: 'social-fixture' };
        catalog.runtime.auto = { adapterId: 'aiclaw.oar', frameworkId: 'codex' };
      },
    });
    for (const id of ['first', 'second']) {
      await create(id, selection());
      await client('team', 'main', 'alice', id).configure(id === 'first' ? 'builtin' : 'auto');
    }
    const dm = client();
    await dm.configure('builtin');
    await finish(await dm.message(text + '-peer'));
    const run = w.mock.deliveries.get(w.mock.social.messages().at(-1).deliveryId);
    await finish({ record: run });
    assert.equal(run.input.message.senderType, 'AICLAW');
    const entry = w.ledger('second').deliveries['#' + run.input.deliveryId];
    const native = event => w.events('native', event);
    const twice = text === 'twice';
    assert.deepEqual(native('prompt').map(e => e.inputId), [entry.key.attempt]);
    assert.ok(native('start')[0].questions);
    assert.deepEqual(native('answered').map(e => [e.id, e.empty]), [[901, true]]);
    assert.deepEqual(native('ask').map(e => e.id), [898, 899, 900, 901, twice ? 903 : 901]);
    assert.equal(native('foreign-reply').length + native('unexpected').length, 0);
    assert.deepEqual(native('interrupt').map(e => e.matched), twice ? [true] : []);
    assert.deepEqual(native('exit').map(e => e.code), [0]);
    const ended = w.events('ipc', 'ended').filter(e => e.key.attempt === entry.key.attempt);
    assert.deepEqual(ended.map(e => e.kind), [twice ? 'aborted' : 'completed']);
    const exits = w.events('ipc', 'exit').filter(e => e.key.attempt === entry.key.attempt);
    assert.deepEqual(exits.map(e => e.code), [0]);
    assert.deepEqual(entry.interactions ?? {}, {});
    assert.equal(w.events('ipc', 'checked').filter(e => e.type === 'question').length, twice ? 1 : 0);
    for (const user of ['owner', 'alice', 'first']) {
      const reader = w.mock.interactions.reader(run, user);
      assert.equal((await questions(w.mock.origin, run.runId, reader)).status, 404);
    }
    assert.equal(run.final.pointer.state, twice ? 'FAILED' : 'COMPLETED');
    if (twice) assert.equal(run.final.failureCode, 'HUMAN_ACTOR_REQUIRED');
    else assert.equal(run.final.text, '路线declined');
    assert.equal(w.mock.counters.replies, twice ? 0 : 1);
  });
}

linux('Codex ignores conflicting or incomplete terminal frames until a matching native end', async t => {
  const { w, launch, native } = await setup(t);
  await launch();
  const run = w.mock.trigger({ deliveryId: 'polluted', text: 'polluted' });
  await w.waitDelivery('polluted', confirmed);
  assert.equal(run.final.text, '路线继续');
  assert.equal(native('prompt').length, 1);
  assert.equal(w.mock.counters.replies, 1);
});

linux('Codex accepts a matching native failed end', async t => {
  const { w, launch } = await setup(t);
  await launch();
  const run = w.mock.trigger({ deliveryId: 'failed', text: 'failed' });
  await w.waitDelivery('failed', confirmed);
  assert.equal(run.final.pointer.state, 'FAILED');
  assert.deepEqual(w.events('ipc', 'ended').map(e => e.kind), ['failed']);
  assert.equal(w.mock.counters.replies, 0);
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

for (const text of ['crash', 'polluted-loss']) linux('Codex holds slot across Host restart without replay: ' + text, async t => {
  const { w, launch, native } = await setup(t);
  const host = await launch();
  const run = w.mock.trigger({ deliveryId: 'loss', text });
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

// Only the clock/order tests replace the Codex session. Deliver all records in
// one stack so no wall-clock delay can decide whether a held question survives.
async function controlledCodex(t) {
  const { defaultRuntimes } = await import('@botiverse/oar');
  const { oarAdapter } = await import('../dist/oar.js');
  const { questionControl } = await import('../dist/question-control.js');
  const runtime = defaultRuntimes.require('codex');
  const id = 'thread';
  const writes = [], updates = [], aborts = [];
  const abort = Promise.withResolvers();
  let seq = 0, observer, attempt;
  const push = record => observer({ seq: ++seq, sessionId: id, agentPath: [], ...record });
  const raw = {
    id, placement: 'isolated', capabilities: {},
    rawEvents(fn) { observer = fn; return () => {}; },
    async prompt(_, { inputId }) {
      attempt = inputId;
      push({ kind: 'request', direction: 'toRuntime', id: inputId, body: { kind: 'prompt', inputId } });
      push({ kind: 'response', requestId: inputId, body: { kind: 'accepted', native: { turn: { id: inputId } } } });
      return { kind: 'accepted', requestId: inputId };
    },
    async answerQuestion(requestId, answer) {
      writes.push([attempt, requestId, answer.kind]);
      return { kind: 'answered', requestId, response: { requestId, sessionId: id, body: { kind: 'answered' } } };
    },
    abort() { aborts.push(attempt); return abort.promise; },
    async dispose() {},
    records: () => [{ sessionId: id, agentPath: [], kind: 'response', body: { kind: 'exited' } }],
  };
  t.mock.method(runtime, 'installation', async () => ({ kind: 'available', via: 'bundled' }));
  t.mock.method(runtime, 'sessionCapabilities', () => ({}));
  t.mock.method(runtime, 'withPlacement', () => ({ session: async () => raw }));
  const adapter = oarAdapter([], new Map(), true);
  const config = { address: { frameworkId: 'codex' } };
  const ready = await adapter.probe(config);
  const session = await adapter.open(config, ready, { kind: 'create' });
  const start = attempt => {
    const key = { runId: 'run', executionId: 'execution', generation: '1', attempt };
    const control = questionControl({ key, ready, systemActor: true, questions: true }, session, u => updates.push(u));
    const result = session.run(key, { text: 'ask', images: [] }, control.emit);
    return { key, control, result };
  };
  const ask = () => push({ kind: 'request', direction: 'toApp', id: 'q', body: {
    kind: 'native', type: 'item/tool/requestUserInput', native: { threadId: id, turnId: attempt,
      questions: [{ id: 'route', question: '走哪条路？' }] },
  } });
  const end = () => push({ kind: 'frame', spanId: attempt, body: { type: 'turn/completed',
    native: { threadId: id, turn: { id: attempt, status: 'completed' } },
    events: [{ kind: 'turn_ended', outcome: { kind: 'completed' } }] } });
  return { raw, session, start, push, ask, end, writes, updates, aborts, abort };
}

for (const action of ['withdraw', 'answered', 'cancel', 'revoke', 'end', 'close', 'reuse']) {
  linux('Codex invalidates a claimed decline before the microtask: ' + action, async t => {
    const c = await controlledCodex(t);
    const old = c.start('old');
    c.ask();
    const duplicate = c.session.answer(old.key, 'q', { kind: 'declined' });
    c.ask();
    if (action === 'withdraw') c.push({ kind: 'frame', body: {
      events: [{ kind: 'app_request_cancelled', requestId: 'q' }] } });
    if (action === 'answered') c.push({ kind: 'response', requestId: 'q', body: { kind: 'answered' } });
    if (action === 'withdraw' || action === 'answered') c.ask(); // same ID, different pending object
    if (action === 'cancel') void c.session.cancel(old.key);
    if (action === 'revoke') old.control.receive({ action: 'revoke' });
    if (action === 'close') void c.session.close();
    if (action === 'end' || action === 'reuse') c.end();
    if (action === 'reuse') {
      const next = c.start('new');
      c.ask();
      c.ask();
      assert.equal(await c.session.answer(old.key, 'q', { kind: 'declined' }), 'rejected');
      await old.result;
      c.ask();
      c.end();
      await next.control.finish(await next.result);
    } else {
      await new Promise(resolve => setImmediate(resolve));
      c.abort.resolve({ kind: 'accepted' });
      if (action !== 'end') c.end();
    }
    await old.control.finish(await old.result);
    assert.equal(await duplicate, 'rejected');
    assert.deepEqual(c.writes, action === 'reuse' ? [['new', 'q', 'declined']] : []);
    assert.deepEqual(c.aborts, action === 'cancel' || action === 'revoke' ? ['old'] : []);
    assert.deepEqual(c.updates, []);
  });
}

for (const failure of ['unknown_request', 'exception']) for (const late of [false, true]) {
  linux('Codex never replays a failed decline: ' + failure + ', late=' + late, async t => {
    const c = await controlledCodex(t);
    const sent = Promise.withResolvers();
    const reply = Promise.withResolvers();
    c.raw.answerQuestion = () => { c.writes.push('sent'); sent.resolve(); return reply.promise; };
    const old = c.start('old');
    c.ask();
    await sent.promise;
    c.ask();
    if (late) c.end();
    const next = late && c.start('new');
    if (failure === 'exception') reply.reject(Error('ambiguous delivery'));
    else reply.resolve({ kind: 'rejected', code: failure, requestId: 'q' });
    // Observe all continuations from the write before delivering another frame.
    await new Promise(resolve => setImmediate(resolve));
    c.abort.resolve({ kind: 'accepted' });
    c.end();
    await old.control.finish(await old.result);
    if (next) await next.control.finish(await next.result);
    assert.deepEqual(c.writes, ['sent']);
    assert.deepEqual(c.aborts, late ? [] : ['old']);
    assert.deepEqual(c.updates, late ? [] : [{ state: 'failed', code: 'HUMAN_ACTOR_REQUIRED' }]);
  });
}
