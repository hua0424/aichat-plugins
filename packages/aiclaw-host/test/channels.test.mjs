import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { channelExample, resources, selection } from '../examples/channels.mjs';
import { auth, base, history } from '../examples/management.mjs';
import { readMarkdown, readPreview } from '../examples/preview-client.mjs';
import { waitFor } from './host-fixture.mjs';

const phase = (w, run) => w.ledger('first').deliveries['#' + run.deliveryId]?.phase;
const denial = async (response, code, expected = 409) => {
  const { status, value } = await response;
  assert.equal(status, expected);
  assert.equal(value.error.code, code);
};
async function setup(t) {
  const api = await channelExample(t);
  await api.create('first', selection());
  return api;
}
async function restart({ w, host, ready }) {
  host.child.kill('SIGKILL');
  await host.done;
  await w.restartMock();
  w.launch(['serve']);
  await ready('first');
}

test('private main and two children hold three different frameworks simultaneously, reset detaches idle echo', async t => {
  const { client, card, finish, w, request, checked } = await setup(t);
  const main = client(), one = client('dm', 'work'), two = client('dm', 'travel');
  await denial(main.call('create', { members: ['alice'] }), 'INVALID_ARGUMENT', 400);
  await denial(one.call('create', { members: ['alice', 'bob'] }), 'INVALID_MEMBERS', 403);
  await one.create(['alice']);
  await two.create(['alice']);
  await main.configure('echo', 'project', 'echo');
  await one.configure('builtin');
  await two.configure('standalone', 'private', 'large');
  const first = await main.message('hold');
  const second = await one.message('hold');
  const third = await two.message('route');
  const pending = await card(third.record);
  await waitFor(() => [first, second].every(item => phase(w, item) === 'running'), 'concurrent prompts');
  assert.equal(second.warning, 'SHARED_DIRECTORY');
  assert.equal(third.warning, undefined);
  const locks = Object.values(w.ledger('first').sessions);
  assert.deepEqual(locks.map(s => s.config.address.frameworkId).sort(), ['echo', 'fixture', 'same_run']);
  assert.equal(new Set(locks.map(s => s.slot)).size, 3);
  assert.equal(locks.find(s => s.ref === third.sessionRef).config.model, 'large-model');
  for (const c of [main, one, two]) await denial(c.call('reset', await c.stamp()), 'RUN_BUSY');
  const busy = { ...await main.stamp(), text: 'skip' };
  await denial(main.call('message', busy, 'skip'), 'RUN_BUSY');
  assert.deepEqual((await main.read()).messages.map(m => [m.text, m.unread, m.executed]),
    [['hold', undefined, undefined], ['skip', true, false]]);
  assert.equal((await pending.send(pending.answer)).status, 202);
  writeFileSync(join(w.root, 'release'), '');
  for (const run of [first, second, third]) {
    assert.equal((await finish(run)).pointer.state, 'COMPLETED');
    const page = await checked(request(history('first', run.sessionRef)));
    assert.deepEqual(page.items.map(item => item.runId), [run.record.runId]);
  }
  await denial(main.call('message', busy, 'skip'), 'RUN_BUSY');
  assert.equal(w.mock.counters.grants, 3);
  await main.reset();
  await waitFor(() => w.events('echo', 'close').length, 'idle echo closed');
  await main.configure('questions');
  const next = await main.message('plain');
  await finish(next);
  assert.notEqual(first.sessionRef, next.sessionRef);
  assert.equal((await main.read()).messages.length, 3);
  assert.equal((await one.read()).messages.length, 1);
  assert.equal((await checked(request(history('first', first.sessionRef)))).items.length, 1);
  assert.equal(w.events('echo', 'prompt').length, 1);
});

test('only admitted groups, selected members and the winning version can configure a shared context', async t => {
  const api = await setup(t);
  const { w, client, finish, create, request, checked } = api;
  const main = client('team'), a = client('team', 'design'), b = client('team', 'design', 'bob');
  const outsider = client('team', 'design', 'carol');
  await denial(main.call('create', { members: ['alice'] }), 'INVALID_ARGUMENT', 400);
  await denial(client('closed').call('read'), 'CHANNEL_NOT_FOUND', 404);
  await denial(a.call('create', { members: ['bob'] }), 'INVALID_MEMBERS', 403);
  await denial(a.call('create', { members: ['alice', 'stranger'] }), 'INVALID_MEMBERS', 403);
  await a.create(['alice', 'bob']);
  await denial(a.call('create', { members: ['alice'] }), 'CHANNEL_EXISTS');
  const at = await a.stamp();
  for (const [action, extra] of [['read', {}], ['reset', at], ['message', { ...at, text: 'x' }],
    ['configure', { ...at, resources: resources('questions') }]])
    await denial(outsider.call(action, extra), 'CHANNEL_NOT_FOUND', 404);
  await denial(a.call('configure', { ...at, resources: resources('uninstalled') }), 'INVALID_SELECTION', 400);
  const race = await Promise.all([a.call('configure', { ...at, resources: resources('questions') }),
    b.call('configure', { ...at, resources: resources('standalone') })]);
  assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
  const winner = race.find(r => r.status === 200).value.state;
  assert.deepEqual((await b.read()).state, winner);
  const first = await a.message('plain');
  await finish(first);
  const adapter = winner.resources.runtime === 'questions' ? 'oar' : 'direct';
  const native = w.events(adapter, 'open')[0].nativeRef;
  for (const change of [resources('direct'), resources('builtin'), resources('questions', 'private', 'large')])
    await denial(b.call('configure', { ...await b.stamp(), resources: change }), 'SESSION_LOCKED');
  await restart(api);
  const next = await b.message('coast');
  await finish(next);
  assert.equal(first.sessionRef, next.sessionRef);
  assert.deepEqual(w.events(adapter, 'open').map(x => [x.nativeRef, x.target]), [[native, 'create'], [native, 'resume']]);
  assert.deepEqual((await a.read()).messages.map(m => m.senderId), ['alice', 'bob']);
  await main.configure('standalone');
  const other = await client('team', 'main', 'carol').message('plain');
  await finish(other);
  assert.notEqual(other.sessionRef, next.sessionRef);
  await create('second', selection());
  const separate = client('team', 'main', 'bob', 'second');
  assert.equal((await separate.read()).messages.length, 0);
  await separate.configure('questions');
  await finish(await separate.message('coast'));
  await checked(request(history('second', next.sessionRef)), 404);
  assert.deepEqual((await checked(request(history('first', first.sessionRef)))).items.map(x => x.runId),
    [first.record.runId, next.record.runId]);
  w.mock.faults.historyResponse = (frame, finish) => {
    frame.payload.page.items[0].runId = other.record.runId;
    finish(frame);
  };
  await checked(request(history('first', next.sessionRef)), 502);
});

test('admission versus reset, startup before receipt and probe, lost decisions and durable old retries', async t => {
  const api = await setup(t);
  const { client, w, checked, finish } = api;
  const c = client();
  const initial = await c.stamp();
  await denial(c.call('message', { ...initial, text: 'x' }), 'CONFIGURATION_REQUIRED');
  const choice = { ...initial, resources: resources('direct') };
  const original = await checked(c.call('configure', choice, 'config'));
  const stamp = await c.stamp();
  writeFileSync(join(w.root, 'probe-gate'), '');
  w.mock.faults.dropReceipt = 1;
  const data = { ...stamp, text: 'once' };
  const response = await checked(c.call('message', data, 'once'), 202);
  await denial(c.call('reset', stamp, 'busy'), 'RUN_BUSY');
  await waitFor(() => w.events('fixture.direct', 'probe-gated').length, 'probe started');
  assert.equal(phase(w, response), 'queued');
  await denial(c.call('reset', stamp), 'RUN_BUSY');
  assert.equal(w.events('fixture.direct', 'prompt').length, 0);
  rmSync(join(w.root, 'probe-gate'));
  await finish({ record: w.mock.deliveries.get(response.deliveryId) });
  await denial(c.call('reset', stamp, 'busy'), 'RUN_BUSY');
  const resets = await Promise.all(['one', 'two'].map(key => c.call('reset', stamp, key)));
  assert.deepEqual(resets.map(x => x.status).sort(), [200, 409]);
  assert.deepEqual(await c.stamp(), { generation: '2', revision: '3' });
  await denial(c.call('configure', choice), 'STALE_CHANNEL');
  await denial(c.call('message', data), 'STALE_CHANNEL');
  const second = await c.stamp();
  w.mock.faults.dropChannelResponse = 1;
  await denial(c.call('reset', second, 'lost'), 'CHANNEL_RESPONSE_MISSING', 502);
  await restart(api);
  assert.equal((await checked(c.call('reset', second, 'lost'))).state.generation, '3');
  await c.configure('builtin');
  const current = await c.stamp();
  const [sent, reset] = await Promise.all([c.call('message', { ...current, text: 'hold' }), c.call('reset', current)]);
  if (sent.status === 202) {
    await denial(reset, 'RUN_BUSY');
    writeFileSync(join(w.root, 'release'), '');
    await finish({ record: w.mock.deliveries.get(sent.value.deliveryId) });
  } else {
    await denial(sent, 'STALE_CHANNEL');
    assert.equal(reset.status, 200);
  }
  const snapshot = await c.read();
  assert.deepEqual(await checked(c.call('message', data, 'once'), 202), response);
  assert.deepEqual(await checked(c.call('configure', choice, 'config')), original);
  await denial(c.call('message', { ...data, text: 'changed' }, 'once'), 'REQUEST_CONFLICT');
  assert.deepEqual(await c.read(), snapshot);
  assert.equal(w.events('fixture.direct', 'prompt').length, 1);
});

for (const [adapter, runtime] of [['oar', 'questions'], ['direct', 'standalone']]) {
  test(adapter + ' questions, previews, Markdown retries and history stay in the original generation', async t => {
    const api = await setup(t);
    const { w, client, card, finish, checked, request } = api;
    const c = client('team', 'plan');
    await c.create(['alice', 'bob']);
    await c.configure(runtime);
    let late;
    w.mock.faults.previewUpdate = (value, receive) => { late ??= receive; receive(value); };
    const first = await c.message('long');
    const q = await card(first.record);
    const reader = name => w.mock.channelReader('first', 'team', name, 'synthetic-alice');
    assert.throws(() => w.mock.channelReader('first', 'team', 'plan', 'synthetic-carol'), /Not a channel member/);
    const preview = token => readPreview(w.mock.origin, first.record.runId, token);
    assert.equal((await preview(reader('main'))).status, 404);
    assert.equal((await preview(w.mock.store.reader('team'))).status, 404);
    assert.ok((await (await preview(reader('plan'))).json()).events.length > 0);
    await denial(c.call('reset', await c.stamp()), 'RUN_BUSY');
    const cancel = { action: 'cancel', interactionId: q.answer.interactionId };
    for (const input of [q.answer, cancel]) {
      assert.equal((await q.send(input, auth.owner)).status, 401);
      assert.equal((await q.send(input, w.mock.interactions.reader(first.record, 'bob'))).status, 404);
    }
    await checked(request(base + 'commands', auth.owner, { action: 'stop', id: 'first', commandId: 'stop' }), 409);
    w.mock.faults.dropUpload = 1;
    w.mock.faults.dropResult = 1;
    assert.equal((await q.send(q.answer)).status, 202);
    const final = await finish(first);
    assert.equal(final.pointer.state, 'COMPLETED');
    await waitFor(() => w.ledger('first').deliveries['#' + first.deliveryId].outbox?.status === 'confirmed', 'outbox');
    const view = (await (await preview(reader('plan'))).json()).final;
    assert.equal((await readMarkdown(w.mock.origin, view, reader('plan'))).length, 262153);
    await assert.rejects(readMarkdown(w.mock.origin, view, reader('main')), /404/);
    assert.equal(w.mock.store.attempts.length, 2);
    assert.equal(w.mock.counters.resultPosts, 2);
    await c.reset();
    await c.configure(runtime);
    const next = await client('team', 'plan', 'bob').message('route');
    const other = await card(next.record);
    const accepted = w.mock.previews.stats.accepted;
    late();
    assert.equal(w.mock.previews.stats.accepted, accepted);
    assert.equal((await q.send(q.answer)).status, 409);
    assert.equal((await other.send(q.answer)).status, 409);
    assert.equal((await other.send(other.answer)).status, 202);
    await finish(next);
    assert.notEqual(first.sessionRef, next.sessionRef);
    assert.equal(new Set(w.events(adapter, 'open').map(x => x.nativeRef)).size, 2);
    assert.deepEqual(w.events(adapter, 'open').map(x => x.target), ['create', 'create']);
    for (const item of [first, next]) {
      assert.deepEqual((await checked(request(history('first', item.sessionRef)))).items.map(x => x.runId), [item.record.runId]);
    }
    const counts = { grants: w.mock.counters.grants, go: Object.values(w.ledger('first').deliveries).filter(d => d.key).length,
      prompts: w.events(adapter, 'prompt').length, writes: w.events(adapter, 'write').length,
      consumed: w.events(adapter, 'consumed').length, replies: w.mock.counters.replies };
    assert.deepEqual(Object.values(counts), [2, 2, 2, 2, 2, 2]);
    t.diagnostic(JSON.stringify({ adapter, ...counts }));
  });

  test(adapter + ' requested cancel without stop evidence and crash recovery both retain the slot', async t => {
    const api = await setup(t);
    const { w, client, card, finish } = api;
    const c = client();
    await c.configure(runtime);
    const first = await c.message('slow-cancel');
    const q = await card(first.record);
    assert.equal((await q.send({ action: 'cancel', interactionId: q.answer.interactionId })).status, 202);
    await waitFor(() => w.events(adapter, 'cancel').length === 1, 'cancel requested');
    await denial(c.call('reset', await c.stamp()), 'RUN_BUSY');
    assert.equal(first.record.final, undefined);
    await restart(api);
    assert.equal(phase(w, first), 'recovering');
    await denial(c.call('reset', await c.stamp()), 'RUN_BUSY');
    await denial(c.call('message', { ...await c.stamp(), text: 'again' }), 'RUN_BUSY');
    const other = client('dm', 'free');
    await other.create(['alice']);
    await other.configure(runtime);
    await finish(await other.message('plain'));
    assert.equal(w.events(adapter, 'prompt').length, 2);
    assert.equal(w.mock.counters.grants, 2);
    assert.equal(w.mock.counters.replies, 1);
    assert.equal(w.events(adapter, 'cancel').length, 1);
  });
}

test('version mismatch blocks login, legacy messages and forged choices cannot bypass negotiated admission', async t => {
  const { w, command, client, ready, checked, request, host } = await channelExample(t);
  w.mock.faults.channelProtocol = 'unknown';
  await command('create', 'first', { name: 'first', policy: selection() });
  await waitFor(() => host.error().includes('Managed instance disconnected'), 'login mismatch');
  assert.equal(w.mock.counters.auths, 0);
  delete w.mock.faults.channelProtocol;
  await command('rotate', 'first');
  const connection = await ready('first');
  const c = client();
  await denial(c.call('read', {}, undefined, 'wrong'), 'INVALID_PROTOCOL', 400);
  await checked(request(base + 'instances/first/messages', auth.user, { roomId: 'team', text: 'bypass', resources: {} }), 409);
  const channel = { channelId: 'main', generation: '1', revision: '1' };
  const payload = { operationId: 'bad', channel, connectionEpoch: connection.epoch, aiclawId: 'first',
    protocol: connection.token.channels, roomId: 'dm', action: 'configure', resources: resources('forged') };
  w.mock.send('first', 'mock.channel.request', payload, 'one');
  w.mock.send('first', 'mock.channel.request', { ...payload, protocol: 'wrong', resources: resources('direct') }, 'two');
  w.mock.trigger({ id: 'first', deliveryId: 'legacy' });
  assert.equal((await c.read()).state.revision, '1');
  assert.equal(w.mock.counters.grants, 0);
  assert.equal(w.mock.counters.acks, 0);
});

test('a settled outbox may finish after reset without taking the new slot or replacing its reply', async t => {
  const { w, client, finish } = await setup(t);
  const c = client();
  await c.configure('standalone');
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  w.mock.faults.beforeResult = () => { started.resolve(); return gate.promise; };
  const first = await c.message('plain');
  await started.promise;
  try {
    await c.reset();
    await c.configure('questions');
    const next = await c.message('coast');
    await waitFor(() => phase(w, next) === 'settled', 'new result durable');
    assert.notEqual(next.sessionRef, first.sessionRef);
    gate.resolve();
    assert.equal((await finish(first)).text, '去哪里？');
    assert.equal((await finish(next)).text, '海岸行程');
    assert.deepEqual((await c.read()).messages.map(m => [m.generation, m.final.runId]),
      [['1', first.record.runId], ['2', next.record.runId]]);
    assert.equal(w.mock.counters.replies, 2);
  } finally { gate.resolve(); }
});
