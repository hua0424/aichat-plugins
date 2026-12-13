import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { groupExample } from '../examples/groups.mjs';
import { channelExample, selection } from '../examples/channels.mjs';
import { auth, base, policy } from '../examples/management.mjs';
import { readMarkdown, readPreview } from '../examples/preview-client.mjs';
import { waitFor } from './host-fixture.mjs';

const room = { roomId: 'team' };
const team = { id: 'first', ...room };
const closed = { id: 'first', roomId: 'closed' };
const plan = { ...team, channelId: 'plan' };
const entry = (w, run) => w.ledger('first').deliveries['#' + run.deliveryId];
const message = stamp => ({ ...stamp, text: 'plain', mentions: ['first'] });
const status = async (response, expected) => {
  const { status, value } = await response;
  assert.equal(status, expected, JSON.stringify(value));
};
async function admitted(t, runtime) {
  const api = await groupExample(t);
  await api.gate(true);
  await api.preset('team');
  const c = api.client('team', 'plan');
  await c.create(['alice', 'bob']);
  await c.configure(runtime);
  return { ...api, c, bob: api.client('team', 'plan', 'bob') };
}
function counts(w, path) {
  return [w.mock.counters.grants, Object.values(w.ledger('first').deliveries).filter(d => d.key).length,
    ...['prompt', 'write', 'consumed', 'cancel'].map(event => w.events(path, event).length), w.mock.counters.replies];
}

test('closed by default, owner presets per instance, only the group admin invites and direct messages still work', async t => {
  const { w, create, group, gate, preset, client, request, change, finish } = await groupExample(t);
  await create('second', selection());
  const dm = client(), main = client('team'), child = client('team', 'plan');
  await preset('team', 'closed');
  await status(group('owner', 'switch', { enabled: true }), 403);
  await status(group('alice', 'invite', closed), 403);
  await status(group('alice', 'preset', { id: 'second', rooms: ['team'] }), 403);
  await status(group('owner', 'stop', team), 400);
  await status(main.call('read'), 404);
  await status(main.call('message', message({ generation: '1', revision: '1' })), 404);
  await status(child.call('create', { members: ['alice'] }), 404);
  await status(group('alice', 'joinChannel', plan), 403);
  await status(request(base + 'instances/first/messages', auth.user, { ...room, text: 'legacy', resources: {} }), 409);
  await gate(true);
  await status(group('bob', 'invite', closed), 403);
  await status(group('owner', 'invite', closed), 403);
  await status(group('alice', 'invite', { ...closed, id: 'second' }), 403);
  await status(client('team', 'main', 'alice', 'second').call('read'), 404);
  await status(client('closed').call('read'), 404);
  await change('alice', 'invite', closed);
  await child.create(['alice', 'bob']);
  await main.configure('standalone');
  const stamp = await main.stamp();
  for (const extra of [{ mentions: [] }, { mentions: ['second'] }, { senderId: 'alice' },
    { triggerUserId: 'carol' }, { targetAiclawId: 'second' }, { roomId: 'team', channelId: 'main', mentions: null }])
    await status(main.call('message', { ...message(stamp), ...extra }), 400);
  await status(main.call('message', { ...stamp, text: '@first' }), 400);
  await status(client('team', 'plan', 'carol').call('message', message(stamp)), 404);
  await status(dm.call('message', message(stamp)), 400);
  await gate(false);
  await status(child.call('message', message(stamp)), 404);
  assert.deepEqual(counts(w, 'direct'), [0, 0, 0, 0, 0, 0, 0]);
  await dm.configure('standalone');
  await finish(await dm.message('plain'));
  await gate(true);
  const input = { ...message(stamp), mentions: ['first', 'first'] };
  const sent = await main.call('message', input, 'unique');
  assert.equal(sent.status, 202);
  await finish({ record: w.mock.deliveries.get(sent.value.deliveryId) });
  assert.deepEqual(await main.call('message', input, 'unique'), sent);
  await status(main.call('message', { ...input, text: 'changed' }, 'unique'), 409);
  await client('closed').configure('standalone');
  await finish(await client('closed').message('coast'));
  assert.deepEqual(counts(w, 'direct'), [3, 3, 3, 0, 0, 0, 3]);
});

test('wrong group protocol never authenticates and commands with missing headers fail closed', async t => {
  const { w, host, command, ready, group } = await channelExample(t, { preset: false });
  w.mock.faults.groupProtocol = 'v0';
  await command('create', 'first', { name: 'first', policy: selection() });
  await waitFor(() => host.error().includes('Managed instance disconnected'), 'groups negotiation');
  assert.equal(w.mock.counters.auths, 0);
  delete w.mock.faults.groupProtocol;
  await command('rotate', 'first');
  await ready('first');
  await status(group('server', 'switch', { enabled: true }, 'toggle', 'v0'), 400);
  const response = await fetch(w.mock.origin + '/api/v2/mock/channels/first', {
    method: 'POST', headers: { Authorization: 'Bearer synthetic-alice', 'Content-Type': 'application/json',
      'X-AIClaw-Channels': 'aiclaw.mock.channels.v1' },
    body: JSON.stringify({ ...room, channelId: 'main', action: 'read' }) });
  assert.equal(response.status, 400);
  assert.equal(w.mock.counters.grants, 0);
});

test('the Server binds ACK to the authoritative message and rejects cross-room and cross-instance substitution', async t => {
  const { w, client, preset, change, create, c } = await admitted(t, 'standalone');
  await preset('team', 'closed');
  await change('alice', 'invite', closed);
  await create('second', selection());
  const source = client('closed', 'plan');
  await source.create(['alice', 'bob']);
  await source.configure('standalone');
  const { mock } = w;
  // The envelope and nested trigger agree, but the Server registered another room.
  mock.faults.channelRequest = payload => {
    if (!payload.trigger) return;
    mock.send('second', 'mock.channel.request', payload, 'wrong-instance');
    payload.roomId = payload.trigger.roomId = 'team';
    return payload;
  };
  const { value } = await source.call('message', message(await source.stamp()));
  await waitFor(() => entry(w, value)?.notFound, 'forged delivery denied');
  assert.equal(mock.counters.acks, 1);
  assert.equal(mock.deliveries.get(value.deliveryId).input.roomId, 'closed');
  assert.equal(Object.keys(w.ledger('second').deliveries).length, 0);
  assert.deepEqual(counts(w, 'direct'), [0, 0, 0, 0, 0, 0, 0]);
  assert.equal((await c.read()).messages.length, 0);
});

for (const [path, runtime] of [['oar', 'questions'], ['direct', 'standalone']]) {
  test(path + ' shared BUSY/DONE and final attachment, private card and preview, isolated readers and re-entry', async t => {
    const { w, client, card, finish, change, group, c, bob } = await admitted(t, runtime);
    const { mock } = w;
    const run = await bob.message('long');
    const question = await card(run.record);
    const read = (who, channel = 'plan') => mock.channelReader('first', 'team', channel, 'synthetic-' + who);
    const alice = read('alice'), sender = read('bob'), other = read('bob', 'main');
    const preview = token => readPreview(mock.origin, run.record.runId, token);
    const busy = (await c.read()).messages[0];
    assert.equal(busy.state, 'BUSY');
    assert.equal(busy.runId, undefined);
    assert.equal(busy.final, undefined);
    assert.equal((await client('team').read()).messages.length, 0);
    assert.equal((await preview(alice)).status, 404);
    assert.equal((await preview(other)).status, 404);
    assert.ok((await (await preview(sender)).json()).events.length);
    const peer = mock.interactions.reader(run.record, 'alice');
    for (const input of [undefined, question.answer, { action: 'cancel', interactionId: question.answer.interactionId }])
      assert.equal((await question.send(input, peer)).status, 404);
    await status(group('bob', 'addMember', { ...plan, user: 'carol' }), 403);
    assert.equal((await question.send(question.answer)).status, 202);
    await finish(run);
    const done = (await c.read()).messages[0];
    assert.equal(done.state, 'DONE');
    assert.equal(done.final.runId, undefined);
    assert.equal(done.final.replyMessageId, run.record.final.pointer.replyMessageId);
    const download = token => readMarkdown(mock.origin, done.final, token);
    for (const token of [alice, sender]) assert.equal((await download(token)).length, 262153);
    await assert.rejects(download(other), /404/);
    await change('alice', 'removeMember', { ...plan, user: 'bob' });
    await assert.rejects(download(sender), /404/);
    await status(bob.call('read'), 404);
    await change('alice', 'addMember', { ...plan, user: 'bob' });
    await assert.rejects(download(read('bob')), /404/);
    assert.equal((await bob.read()).messages.length, 0);
    assert.equal((await download(alice)).length, 262153);
    const next = await c.message('coast');
    await finish(next);
    assert.equal(run.sessionRef, next.sessionRef);
    assert.equal((await bob.read()).messages[0].final.text, '海岸行程');
    assert.deepEqual(counts(w, path), [2, 2, 2, 1, 1, 0, 2]);
    t.diagnostic(JSON.stringify({ path, shared: counts(w, path) }));
  });

  test(path + ' lose permission before answer, undo each change, never revive original attempts', async t => {
    const { w, bob, card, change, gate, preset, finish } = await admitted(t, runtime);
    const seat = { ...plan, user: 'bob' };
    const transitions = [
      [() => preset(), () => preset('team')],
      [() => gate(false), () => gate(true)],
      ...['block', 'blockUser'].map(action => [true, false].map(blocked => () => action === 'block' ?
        change('bob', action, { id: 'first', blocked }) : change('server', action, { id: 'first', user: 'bob', blocked }))),
      [() => change('alice', 'removeMember', seat), () => change('alice', 'addMember', seat)],
      [() => change('alice', 'removeTarget', plan), () => change('alice', 'joinChannel', plan)],
      [() => change('alice', 'remove', team), async () => {
        await change('alice', 'invite', team);
        await status(bob.call('read'), 404);
        await change('alice', 'joinChannel', plan);
      }],
      ...['kick', 'leave'].map(action => [() => action === 'kick' ? change('alice', action, { ...room, user: 'bob' }) :
        change('bob', action, room), async () => {
        await change('alice', 'inviteUser', { ...room, user: 'bob' });
        await change('bob', 'join', room);
        await status(bob.call('read'), 404);
        await change('alice', 'addMember', seat);
      }]),
    ];
    for (const [lose, restore] of transitions) {
      const run = await bob.message('route');
      const q = await card(run.record);
      w.mock.faults.beforeAnswer = async () => { await lose(); await restore(); };
      assert.equal((await q.send(q.answer)).status, 404);
      delete w.mock.faults.beforeAnswer;
      await waitFor(() => entry(w, run)?.phase === 'settled', 'revocation stopped the run');
      await waitFor(() => run.record.stopped, 'Server stop receipt');
      assert.equal(entry(w, run).revoked, true);
      assert.equal(entry(w, run).interactions[q.answer.interactionId], 'closed');
      assert.equal((await q.send()).status, 404);
      assert.equal((await q.send(q.answer)).status, 404);
      assert.equal(run.record.final, undefined);
    }
    await finish(await bob.message('plain'));
    assert.deepEqual(counts(w, path), [10, 10, 10, 0, 0, 9, 1]);
    t.diagnostic(JSON.stringify({ path, revoked: counts(w, path) }));
  });

  test(path + ' offline leave and rejoin cancel waiting work before recovery, unproved stop keeps the slot', async t => {
    const { w, bob, c, card, change, ready, host, finish, client } = await admitted(t, runtime);
    const run = await bob.message('slow-cancel');
    const q = await card(run.record);
    const previous = w.mock.sockets.get('first');
    const reconnect = Promise.withResolvers();
    w.mock.faults.beforeProfile = () => reconnect.promise;
    try {
      w.mock.disconnect('first');
      await waitFor(() => previous.ws.readyState === 3, 'offline');
      await change('bob', 'leave', room);
      await change('alice', 'inviteUser', { ...room, user: 'bob' });
      await change('bob', 'join', room);
      await change('alice', 'addMember', { ...plan, user: 'bob' });
      assert.equal(w.events(path, 'cancel').length, 0);
    } finally { reconnect.resolve(); }
    await ready('first', previous);
    await waitFor(() => w.events(path, 'cancel').length, 'pending system cancel');
    assert.equal(entry(w, run).interactions[q.answer.interactionId], 'closed');
    assert.equal((await q.send(q.answer)).status, 404);
    await status(c.call('reset', await c.stamp()), 409);
    host.child.kill('SIGKILL');
    await host.done;
    await w.restartMock();
    w.launch(['serve']);
    await ready('first');
    assert.equal(entry(w, run).phase, 'recovering');
    assert.equal(w.mock.deliveries.get(run.deliveryId).stopped, undefined);
    await status(bob.call('message', message(await bob.stamp())), 409);
    await status(c.call('reset', await c.stamp()), 409);
    const main = client('team');
    await main.configure(runtime);
    await finish(await main.message('plain'));
    assert.deepEqual(counts(w, path), [2, 2, 2, 0, 0, 1, 1]);
  });
}

test('loss before dispatch, dropped ACK, lost receipt and stale retries cannot start group work', async t => {
  const { w, c, gate } = await admitted(t, 'standalone');
  const { mock } = w;
  const toggle = async () => { await gate(false); await gate(true); };
  const data = message(await c.stamp());
  mock.faults.beforeChannel = toggle;
  await status(c.call('message', data, 'before'), 404);
  delete mock.faults.beforeChannel;
  await status(c.call('message', data, 'before'), 409);
  assert.equal(mock.counters.acks, 0);
  for (const fault of ['dropAck', 'dropReceipt']) {
    mock.faults[fault] = 1;
    const id = fault.toLowerCase();
    const { value } = await c.call('message', data, id);
    await waitFor(() => !mock.faults[fault], fault);
    await toggle();
    await waitFor(() => entry(w, value)?.notFound, 'lost handoff invalidated');
    await status(c.call('message', data, id), 409);
    const trigger = mock.deliveries.get(value.deliveryId).input;
    const socket = mock.sockets.get('first');
    mock.send('first', 'mock.channel.request', { operationId: value.deliveryId, channel: trigger.channel,
      connectionEpoch: socket.epoch, aiclawId: 'first', protocol: socket.token.channels,
      roomId: 'team', action: 'message', trigger }, id);
  }
  await c.read();
  assert.equal(mock.counters.acks, 2);
  assert.deepEqual(counts(w, 'direct'), [1, 0, 0, 0, 0, 0, 0]);
});

for (const [path, runtime] of [['oar', 'questions'], ['direct', 'standalone']]) {
  test(path + ' rechecks before GO, publication and prompt even after instant readmission', async t => {
    const { w, c, preset } = await admitted(t, runtime);
    const { mock } = w;
    const lose = async () => { await preset(); await preset('team'); };
    mock.faults.beforePermit = lose;
    const first = await c.message('plain');
    await waitFor(() => entry(w, first)?.phase === 'settled', 'no GO');
    assert.deepEqual(counts(w, path), [1, 0, 0, 0, 0, 0, 0]);
    delete mock.faults.beforePermit;
    mock.faults.beforeResult = lose;
    const second = await c.message('plain');
    await waitFor(() => mock.resultAttempts.some(a => a.runId === second.record.runId && a.status === 404), 'final rejected');
    assert.equal(entry(w, second).outbox.status, 'rejected');
    assert.equal(second.record.final, undefined);
    delete mock.faults.beforeResult;
    const previous = Object.values(w.ledger('first').sessions)[0];
    mock.faults.beforePermit = async stage => {
      if (stage !== 'start') return;
      await lose();
      await waitFor(() => Object.values(w.ledger('first').deliveries).some(
        item => item.phase === 'go_committed' && item.revoked), 'revocation delivered before permit response');
    };
    const third = await c.message('coast');
    await waitFor(() => third.record.stopped && entry(w, third)?.phase === 'settled', 'skip before prompt');
    assert.deepEqual(counts(w, path), [3, 2, 1, 0, 0, 0, 0]);
    assert.deepEqual(Object.values(w.ledger('first').sessions)[0], previous);
    delete mock.faults.beforePermit;
    const fourth = await c.message('plain');
    await waitFor(() => fourth.record.final, 'resume after skipped open');
    assert.deepEqual(w.events(path, 'open').map(e => e.nativeRef), Array(3).fill(previous.nativeRef));
    assert.deepEqual(w.events(path, 'open').map(e => e.target), ['create', 'resume', 'resume']);
    t.diagnostic(JSON.stringify({ path, races: counts(w, path) }));
  });
}

test('#149 narrowing the resource policy rejects a locked channel without rebinding until idle reset', async t => {
  const { w, c, command, ready, finish } = await admitted(t, 'standalone');
  const initial = await c.message('plain');
  await finish(initial);
  const before = (await c.read()).state;
  const old = w.mock.sockets.get('first');
  await command('configure', 'first', { policy: policy() });
  await ready('first', old);
  await status(c.call('message', message(await c.stamp())), 409);
  assert.deepEqual((await c.read()).state, before);
  assert.deepEqual(counts(w, 'direct'), [1, 1, 1, 0, 0, 0, 1]);
  await c.reset();
  await c.configure('questions');
  const next = await c.message('coast');
  await finish(next);
  assert.notEqual(next.sessionRef, initial.sessionRef);
  assert.equal(w.events('oar', 'prompt').length, 1);
  assert.equal(w.mock.counters.replies, 2);
});

test('#149 failing adapter returning an old nativeRef on create is stopped before the second prompt', async t => {
  const { w, c, finish } = await admitted(t, 'standalone');
  const file = join(w.root, 'node_modules/fixture-questions/index.js');
  writeFileSync(file, readFileSync(file, 'utf8').replace('target.nativeRef ?? randomUUID()', "'broken-native'"));
  await finish(await c.message('plain'));
  await c.reset();
  await c.configure('standalone');
  const next = await c.message('coast');
  await waitFor(() => entry(w, next)?.phase === 'recovering', 'nativeRef mismatch');
  assert.deepEqual(w.events('direct', 'open').map(e => [e.target, e.nativeRef]),
    [['create', 'broken-native'], ['create', 'broken-native']]);
  assert.deepEqual(counts(w, 'direct'), [2, 2, 1, 0, 0, 0, 1]);
});
