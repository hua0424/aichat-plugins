import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { world, waitFor } from './host-fixture.mjs';
import { questions } from '../examples/question-client.mjs';

async function setup(t, adapter, { mode = 'same_run', enabled = true, streaming = true, mismatch = false } = {}) {
  const w = await world(t, undefined, { questions: true, streaming });
  const direct = adapter === 'direct';
  const settings = { aiclawV2: w.base({ adapterId: direct ? 'example.questions' : 'aiclaw.oar',
    frameworkId: direct ? mode : 'question-fixture', model: 'fixture' }) };
  Object.assign(settings.aiclawV2, { mockQuestions: enabled, mockRunPreview: streaming, mockMarkdownResult: true });
  if (mismatch) w.mock.faults.questionProtocol = 'unsupported';
  if (direct) {
    const root = join(w.root, 'node_modules', 'fixture-questions');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', name: 'fixture-questions',
      version: '1.0.0', exports: './index.js' }));
    writeFileSync(join(root, 'index.js'), readFileSync(new URL('./question-direct.mjs', import.meta.url)));
    settings.enabledAdapters = [{ id: 'example.questions', package: 'fixture-questions', version: '1.0.0' }];
  } else settings.aiclawV2.oarRuntimes = [new URL('./question-runtime.mjs?mode=' + mode, import.meta.url).href];
  w.config(w.configPath, settings);
  const host = w.start();
  await host.ready();
  const events = name => w.events(adapter, name);
  async function start(text, roomId = text, deliveryId = text) {
    const since = Date.now();
    const record = w.mock.trigger({ deliveryId, roomId, text });
    await waitFor(() => record.runId, 'grant');
    const reader = w.mock.interactions.reader(record);
    const request = (submission, token = reader) => questions(w.mock.origin, record.runId, token, submission);
    async function card() {
      while (Date.now() - since < 10000) {
        const snapshot = await (await request()).json();
        if (snapshot.cards?.length) {
          assert.equal(snapshot.cards.length, 1);
          return snapshot.cards[0];
        }
        if (record.final) break;
        await delay(35);
      }
      assert.fail('missing card ' + JSON.stringify(w.ledger().deliveries['#' + deliveryId]?.phase));
    }
    const terminal = () => waitFor(() => record.final, 'terminal ' + text);
    return { record, reader, request, card, terminal, since };
  }
  return { w, host, events, start };
}

const answer = (card, selected = '1', values = { route: { selected: [selected] } }) =>
  ({ action: 'answer', interactionId: card.interactionId, answer: { kind: 'answered', values } });

for (const adapter of ['direct', 'oar']) {
  test(adapter + ' live request survives preview fallback and reconnect, only one concurrent answer wins', async t => {
    const { w, events, start } = await setup(t, adapter);
    const run = await start('burst');
    const card = await run.card();
    const at = Date.now() - run.since;
    assert.equal(w.mock.previews.read(run.record).state, 'fallback');
    const entry = w.ledger().deliveries['#burst'];
    assert.equal(entry.phase, 'waiting_input');
    assert.equal(events('prompt').length, 1);
    assert.equal(events('tool').length, 30);
    assert.equal(readFileSync(join(w.root, 'plan.txt'), 'utf8'), '路线查询\n'.repeat(30));
    assert.equal(events('write').length, 0);
    assert.equal(w.mock.counters.resultPosts, 0);
    assert.equal((await w.mock.refresh('a', run.record.runId))[1].state, 'RUNNING');
    const busy = await start('busy', 'burst');
    assert.equal((await busy.terminal()).text, 'RUN_BUSY');
    assert.equal(events('prompt').length, 1);
    w.mock.disconnect('a');
    await waitFor(() => w.mock.counters.connections === 2, 'reconnected');
    assert.deepEqual(await run.card(), card);
    w.mock.trigger({ deliveryId: 'burst' });
    const submissions = [answer(card), answer(card, '2'), answer(card)];
    const statuses = await Promise.all(submissions.map(async item => (await run.request(item)).status));
    const winner = statuses.indexOf(202);
    assert.deepEqual([...statuses].sort(), [202, 409, 409]);
    const result = await run.terminal();
    assert.equal(result.text, winner === 1 ? '海岸行程' : '园林行程');
    assert.equal((await run.request(answer(card))).status, 409);
    const sequence = ['prompt', 'ask', 'write', 'consumed', 'close'];
    const audit = events().filter(item => sequence.includes(item.event));
    assert.deepEqual(audit.map(item => item.event), sequence);
    assert.equal(new Set(audit.map(item => item.pid)).size, 1);
    assert.equal(new Set(audit.map(item => item.nativeRef)).size, 1);
    assert.equal(new Set(audit.slice(1, 4).map(item => item.requestId)).size, 1);
    for (const item of audit.slice(0, 4)) assert.equal(item.key?.attempt ?? item.spanId, entry.key.attempt);
    assert.equal(w.ledger().deliveries['#burst'].interactions[card.interactionId], 'written');
    assert.equal(w.mock.counters.replies, 1);
    t.diagnostic(JSON.stringify({ adapter, runId: entry.runId, cardMs: at, writeMs: audit[2].at - run.since,
      consumedMs: audit[3].at - run.since, finalMs: Date.now() - run.since, prompts: 1, writes: 1, replies: 1 }));
  });

  test(adapter + ' distinct answers on independent runs, old card fenced, no preview and long result', async t => {
    const { w, start, events } = await setup(t, adapter, { streaming: false });
    let prior;
    for (const [scenario, option] of [['first', '1'], ['second', '2'], ['long', '1']]) {
      const run = await start(scenario, 'shared');
      const card = await run.card();
      if (prior) assert.equal((await run.request(answer(prior))).status, 409);
      prior = card;
      assert.equal((await run.request(answer(card, option))).status, 202);
      const result = await run.terminal();
      if (scenario === 'long') assert.equal(run.record.file.byteSize, 262153);
      else assert.equal(result.text, option === '1' ? '园林行程' : '海岸行程');
    }
    assert.equal(events('prompt').length, 3);
    assert.equal(events('write').length, 3);
    assert.equal(w.mock.counters.replies, 3);
  });

  test(adapter + ' next_message explicitly ends before new delivery and new GO', async t => {
    const { w, start, events } = await setup(t, adapter, { mode: 'next_message' });
    const run = await start('next');
    assert.match((await run.terminal()).text, /请发送一条新消息/);
    assert.equal(events('prompt').length, 1);
    assert.equal(w.mock.counters.replies, 1);
    const next = await start('coast', 'next');
    assert.equal((await next.terminal()).text, '海岸行程');
    assert.notEqual(next.record.runId, run.record.runId);
    assert.equal(events('prompt').length, 2);
    assert.equal(events('write').length, 0);
    assert.equal(events('open')[1].target, 'resume');
    assert.equal(w.mock.counters.replies, 2);
  });
}

for (const adapter of ['direct', 'oar']) {
  test(adapter + ' deny owner, peer, bot, stale membership and revocation, including in-flight reads', async t => {
    const { w, host, start, events } = await setup(t, adapter);
    const run = await start('private');
    const card = await run.card();
    const { reader } = w.mock.interactions;
    const cancel = { action: 'cancel', interactionId: card.interactionId };
    for (const identity of [reader(run.record, 'owner'), reader(run.record, 'peer'),
      reader(run.record, 'human', 1, 'AICLAW'), reader(run.record, 'human', 2)]) {
      for (const input of [undefined, answer(card), cancel]) {
        const response = await run.request(input, identity);
        assert.equal(response.status, 404);
        assert.doesNotMatch(await response.text(), /路线|interactionId|园林/);
      }
    }
    assert.equal((await run.request(undefined, 'invalid')).status, 401);
    assert.equal((await run.request({ action: 'revoke' })).status, 400);
    assert.equal(events('cancel').length, 0);
    const session = w.ledger().sessions['#private'];
    const history = await w.mock.query('a', 'history.records.query', { sessionRef: session.ref });
    assert.doesNotMatch(JSON.stringify(history), /interactionId|路线|园林/);
    w.mock.faults.afterQuestion = () => { run.record.memberEpoch++; };
    assert.equal((await run.request()).status, 404);
    assert.equal((await run.request(answer(card))).status, 404);
    await w.waitDelivery('private', entry => entry.phase === 'settled');
    assert.equal(events('write').length, 0);
    assert.equal(events('cancel').length, 1);
    assert.doesNotMatch(host.output() + host.error() + JSON.stringify(w.ledger()), /路线|园林/);
  });

  test(adapter + ' recheck revocation just before answer dispatch', async t => {
    const { w, start, events } = await setup(t, adapter);
    const run = await start('race');
    const card = await run.card();
    w.mock.faults.beforeAnswer = () => { run.record.revoked = true; };
    assert.equal((await run.request(answer(card))).status, 404);
    await w.waitDelivery('race', entry => entry.phase === 'settled');
    assert.equal(events('write').length, 0);
    assert.equal(events('cancel').length, 1);
    assert.equal(w.mock.counters.replies, 0);
  });

  test(adapter + ' cancel, withdrawn request and ambiguous write do not replay', async t => {
    const { w, start, events } = await setup(t, adapter);
    for (const scenario of ['cancel', 'uncertain', 'withdraw']) {
      const run = await start(scenario);
      const card = await run.card();
      if (scenario === 'withdraw') writeFileSync(join(w.root, 'interrupt'), '');
      else {
        const input = scenario === 'cancel' ? { action: 'cancel', interactionId: card.interactionId } : answer(card);
        assert.equal((await run.request(input)).status, 202);
      }
      assert.equal((await run.terminal()).pointer.state, 'CANCELLED');
      assert.equal((await run.request(answer(card))).status, 409);
      const receipt = w.ledger().deliveries['#' + scenario].interactions[card.interactionId];
      assert.equal(receipt, scenario === 'uncertain' ? 'unknown' : 'closed');
    }
    assert.equal(events('prompt').length, 3);
    assert.equal(events('write').length, 1);
    assert.equal(events('consumed').length, 0);
    assert.equal(w.mock.counters.replies, 0);
  });

  for (const scenario of ['restart', 'lost']) {
    test(adapter + ' ' + scenario + ' invalidates old card and holds unknown GO', async t => {
      const { w, start, host, events } = await setup(t, adapter);
      const run = await start(scenario);
      const card = await run.card();
      if (scenario === 'restart') {
        host.child.kill('SIGKILL');
        await host.done;
        await w.start().ready();
      } else writeFileSync(join(w.root, 'interrupt'), '');
      const entry = await w.waitDelivery(scenario, item => item.phase === 'recovering');
      assert.equal(entry.interactions[card.interactionId], 'closed');
      assert.equal((await run.request(answer(card))).status, 409);
      assert.equal((await run.request()).status, 409);
      assert.equal(w.ledger().sessions['#' + scenario].slot, run.record.runId);
      const busy = await start('busy', scenario);
      assert.equal((await busy.terminal()).text, 'RUN_BUSY');
      assert.equal(events('prompt').length, 1);
      assert.equal(events('write').length, 0);
      assert.equal(w.mock.counters.replies, 0);
    });
  }

  test(adapter + ' executor dies at write, acceptance survives restart without replay', async t => {
    const { w, start, host, events } = await setup(t, adapter);
    const run = await start('write-lost');
    const card = await run.card();
    const input = answer(card);
    assert.equal((await run.request(input)).status, 202);
    const entry = await w.waitDelivery('write-lost', item => item.phase === 'recovering');
    assert.equal(entry.interactions[card.interactionId], 'unknown');
    host.child.kill('SIGTERM');
    await host.done;
    await w.start().ready();
    assert.equal((await run.request(input)).status, 409);
    assert.equal(events('write').length, 1);
    assert.equal(events('prompt').length, 1);
    assert.equal(w.mock.counters.replies, 0);
  });

  test(adapter + ' unexpected approval and sensitive question fail explicitly without cards', async t => {
    const { w, start, events } = await setup(t, adapter);
    for (const [scenario, reason] of [['approval', 'FULL_ACCESS_REQUIRED'], ['secret', 'INVALID_QUESTION']]) {
      const run = await start(scenario);
      assert.equal((await run.terminal()).text, reason);
      assert.deepEqual(w.ledger().deliveries['#' + scenario].interactions, {});
    }
    assert.equal(events('write').length, 0);
    assert.equal(events('cancel').length, 2);
    assert.equal(w.mock.counters.replies, 0);
  });

  test(adapter + ' unverified ordinary question is just the final text', async t => {
    const { w, start } = await setup(t, adapter, { mode: 'unverified' });
    const run = await start('plain');
    assert.equal((await run.terminal()).text, '去哪里？');
    assert.equal(w.ledger().sessions['#plain'].ready.questionMode, 'unverified');
    assert.equal(w.ledger().deliveries['#plain'].interactions, undefined);
  });
}

test('direct form validates all questions before accepting, optional blank, no private log or history', async t => {
  const { w, start, events, host } = await setup(t, 'direct');
  const run = await start('form');
  const card = await run.card();
  const values = { route: { selected: ['1'] }, multi: { selected: ['1', '2'] },
    notes: { text: 'PRIVATE-NOTE' }, other: { text: 'PRIVATE-OTHER' }, optional: {} };
  for (const bad of [{ route: {} }, { route: { selected: ['1', '2'] } }, { route: { text: 'x' } },
    { route: { selected: ['3'] } }, { multi: { selected: ['2', '2'] } }, { multi: { selected: [] } },
    { optional: { selected: [], text: 'x' } }, { other: { selected: ['1'], text: 'x' } },
    { notes: undefined }, { notes: { text: ' ' } }, { notes: { text: 'x'.repeat(2049) } },
    { notes: { text: 'x', secret: true } }, { unknown: {} }]) {
    assert.equal((await run.request(answer(card, '', { ...values, ...bad }))).status, 400);
  }
  assert.equal(events('write').length, 0);
  assert.equal((await run.request(answer(card, '', values))).status, 202);
  assert.equal((await run.terminal()).text, '园林行程');
  assert.equal(events('write').length, 1);
  const history = await w.mock.query('a', 'history.records.query', { sessionRef: w.ledger().sessions['#form'].ref });
  assert.doesNotMatch(JSON.stringify([events(), history, w.ledger(), w.mock.frames, w.mock.resultAttempts,
    host.output(), host.error()]), /PRIVATE-|路线/);
});

test('direct expiration closes the original call and refuses late answers', async t => {
  const { start, events } = await setup(t, 'direct');
  const run = await start('expire');
  const card = await run.card();
  assert.equal((await run.terminal()).pointer.state, 'CANCELLED');
  assert.equal((await run.request(answer(card))).status, 409);
  assert.equal(events('write').length, 0);
});

test('OAR public reader maps multi-select labels and other text to original answerQuestion', async t => {
  const { start, events } = await setup(t, 'oar');
  for (const [scenario, value] of [['multi', { selected: ['1', '2'] }], ['other', { text: '海边' }]]) {
    const run = await start(scenario);
    const card = await run.card();
    assert.equal((await run.request(answer(card, '', { [card.questions[0].id]: value }))).status, 202);
    assert.equal((await run.terminal()).text, scenario === 'multi' ? '园林行程' : '海岸行程');
  }
  assert.equal(events('consumed').length, 2);
});

test('no opt-in or mismatched protocol sends no question frames', async t => {
  for (const options of [{ enabled: false }, { mismatch: true }]) {
    const { w, start } = await setup(t, 'direct', options);
    const run = await start('plain');
    assert.equal((await run.terminal()).text, '去哪里？');
    assert.equal((await run.request()).status, 409);
    assert.equal(w.mock.frames.some(frame => frame.type.startsWith('mock.questions.')), false);
  }
});

test('interactive CLI consumes a card through HTTP', async t => {
  const { w, start } = await setup(t, 'direct');
  const run = await start('cli');
  const child = spawn(process.execPath, [new URL('../examples/question-client.mjs', import.meta.url).pathname,
    w.mock.origin, run.record.runId], { env: { AICLAW_MOCK_READER: run.reader }, timeout: 15000 });
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stdin.end('{"route":{"selected":["2"]}}\n');
  assert.equal((await once(child, 'exit'))[0], 0);
  assert.match(output, /已受理/);
  assert.equal((await run.terminal()).text, '海岸行程');
});
