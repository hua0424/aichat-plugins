import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { protocol, socialExample } from '../examples/social.mjs';
import { questions } from '../examples/question-client.mjs';
import { png } from './image-script.mjs';
import { sha, waitFor } from './host-fixture.mjs';

const local = (w, r) => w.ledger(r.input.targetAiclawId).deliveries['#' + r.input.deliveryId];
const events = (w, path, name) => w.events(path, name).map(e => e.result);
async function friend(w, user, body) {
  const response = await fetch(w.mock.origin + '/api/v2/mock/friends', { method: 'POST', headers: {
    Authorization: 'Bearer synthetic-' + user, 'X-AIClaw-Social': protocol, 'Content-Type': 'application/json',
  }, body: JSON.stringify(body) });
  assert.equal(response.status, 200);
  return response.json();
}
function plugin(w, record, extra = {}, call = { action: 'listRooms' }, id = 'first') {
  const { input } = record;
  return fetch(w.mock.origin + '/api/v2/mock/plugin/social', { method: 'POST', headers: {
    Authorization: 'Bearer ' + w.mock.tokenFor(id), 'X-AIClaw-Social': protocol,
    'X-Connection-Epoch': w.mock.sockets.get(id).epoch, 'X-Run-Id': record.runId, 'X-Trigger-Digest': sha(JSON.stringify(input)),
    'X-Generation': input.channel.generation, 'X-Source-Message': input.message.messageId, 'Content-Type': 'application/json',
    ...extra,
  }, body: JSON.stringify(call) });
}
function image(w, row, actor = 'alice', id = 'first', attachmentId = row.image.attachmentId) {
  const q = new URLSearchParams({ id, messageId: row.messageId, attachmentId });
  return fetch(w.mock.origin + '/api/v2/mock/social/image?' + q, { headers: {
    Authorization: 'Bearer synthetic-' + actor, 'X-AIClaw-Images': 'aiclaw.mock.images.v1',
  } });
}

for (const [path, runtime] of [['direct', 'direct'], ['oar', 'builtin']]) {
  test(path + ' directed wake publishes one target-channel text or image final and one history reply', async t => {
    const { w, host, client, dm, finish, ready, group, checked } = await socialExample(t, runtime);
    const source = client('team');
    const target = (actor = 'bob') => client('team', 'main', actor, 'second');
    const inspect = client('dm', 'main', 'alice', 'second');
    await inspect.configure(runtime);
    const plan = client('team', 'plan', 'alice', 'second');
    await plan.create(['alice']);
    const read = async from => {
      await finish(await from.message('inspect'));
      return events(w, path, 'read-team-main').at(-1).messages;
    };
    const history = [], published = [];
    await checked(group('carol', 'block', { id: 'first', blocked: true }));
    for (const kind of ['text', 'image']) {
      const gate = Promise.withResolvers();
      const count = published.length;
      w.mock.faults.dropSocial = 1;
      w.mock.faults.beforeSocial = call => {
        if (call.action === 'listRooms' && w.mock.social.messages().length > count) return gate.promise;
      };
      let row, record;
      try {
        await finish(await source.message('wake-' + kind));
        assert.equal(w.mock.social.messages().length, count + 1);
        row = w.mock.social.messages().at(-1);
        record = w.mock.deliveries.get(row.deliveryId);
        await waitFor(() => record.socialStarted, 'target start');
        const original = { messageId: row.messageId, senderId: 'first', text: 'reply-' + kind };
        history.push(original);
        assert.deepEqual((await target().read()).messages, [...published, { ...original, state: 'BUSY' }]);
      } finally {
        gate.resolve();
        delete w.mock.faults.beforeSocial;
      }
      await finish({ record });
      const { pointer } = record.final;
      assert.equal(pointer.state, 'COMPLETED');
      assert.ok(pointer.replyMessageId);
      const image = kind === 'image';
      if (image) assert.equal(record.event.attachment.contentSha256, sha(png));
      else assert.equal(record.final.text, 'public reply');
      published.push({ ...history.at(-1), state: 'DONE', final: {
        state: 'COMPLETED', roomId: 'team', terminal: true, inReplyTo: row.messageId,
        replyMessageId: pointer.replyMessageId, replySeq: pointer.replySeq,
        ...(image ? { attachment: record.event.attachment } : { text: 'public reply' }),
      } });
      history.push({ messageId: pointer.replyMessageId, senderId: 'second', text: image ? '' : 'public reply',
        ...(image && { images: [record.event.attachment.attachmentId] }) });
      assert.deepEqual((await target().read()).messages, published);
      assert.deepEqual(await read(inspect), history);
      assert.deepEqual(events(w, path, 'read-team-plan').at(-1), { messages: [] });
      assert.deepEqual(events(w, path, 'read-dm-main').at(-1).messages.map(m => m.text), Array(count + 1).fill('inspect'));
    }
    assert.deepEqual(events(w, path, 'duplicate'), events(w, path, 'sent'));
    assert.deepEqual(events(w, path, 'conflict'), Array(2).fill({ error: 'REQUEST_CONFLICT' }));
    assert.equal(new Set(history.map(m => m.messageId)).size, 4);
    assert.deepEqual((await plan.read()).messages, []);
    const sourcePosts = history.filter(m => m.senderId === 'first');
    assert.deepEqual((await source.read()).messages.slice(-2), sourcePosts);
    assert.deepEqual((await read(dm)).filter(m => m.senderId !== 'alice'), sourcePosts);
    const previous = w.mock.sockets.get('second');
    w.mock.disconnect('second');
    await ready('second', previous);
    assert.deepEqual((await target().read()).messages, published);
    host.child.kill('SIGKILL');
    await host.done;
    await w.restartMock();
    w.launch(['serve']);
    await ready('first');
    await ready('second');
    assert.equal(w.mock.counters.replies, 2);
    assert.deepEqual((await target().read()).messages, published);
    assert.deepEqual(await read(inspect), history);
    assert.equal(w.events(path, 'prompt').filter(e => e.text.startsWith('reply-')).length, 2);

    await checked(group('carol', 'block', { id: 'first', blocked: false }));
    assert.deepEqual((await target('carol').read()).messages, []);
    await checked(group('bob', 'leave', { roomId: 'team' }));
    assert.equal((await target().call('read')).status, 404);
    await checked(group('alice', 'inviteUser', { roomId: 'team', user: 'bob' }));
    await checked(group('bob', 'join', { roomId: 'team' }));
    assert.deepEqual((await target().read()).messages, []);
    assert.deepEqual((await target('alice').read()).messages, published);
    for (const blocked of [true, false]) {
      await checked(group('server', 'blockUser', { id: 'second', user: 'first', blocked }));
      assert.deepEqual((await target('alice').read()).messages, []);
      assert.deepEqual(await read(inspect), []);
    }
  });

  test(path + ' durable text and image chains: only four wakes, no duplicate across response loss and restart', async t => {
    const { w, host, chain, client, ready } = await socialExample(t, runtime);
    for (const text of ['chain', 'image-chain']) {
      w.mock.faults.dropSocial = 1;
      const stats = await chain(text);
      assert.deepEqual(stats.map(s => s.wakes), [1, 1, 1, 1, 0]);
      assert.deepEqual(stats.map(s => s.hop), [1, 2, 3, 4, 5]);
      const rows = w.mock.social.messages().slice(-5);
      assert.equal(new Set(rows.map(r => r.messageId)).size, 5);
      for (const [i, row] of rows.entries()) {
        assert.equal(row.source, i === 0 ? row.origin : rows[i - 1].messageId);
        assert.equal(row.from, i % 2 ? 'second' : 'first');
        assert.equal(row.targetId, i % 2 ? 'first' : 'second');
        assert.equal(!!row.image, text === 'image-chain');
        if (i < 4) assert.equal(w.mock.deliveries.get(row.deliveryId).final.pointer.state, 'NO_REPLY');
        else assert.ok(!w.mock.deliveries.has(row.deliveryId));
      }
      const timeline = await client('team', 'main', 'bob', 'second').read();
      assert.equal(timeline.messages.at(-1).executionState, 'not_started');
      assert.equal(timeline.messages.at(-1).state, undefined);
      assert.ok(timeline.messages.every(m => !m.final && !m.runId));
      assert.deepEqual(timeline.messages.slice(-5).map(m => m.messageId), rows.map(r => r.messageId));
      assert.equal(w.mock.social.attempts.filter(a => a.action === (text === 'chain' ? 'sendMessage' : 'sendImage')).length, 11);
      console.log(path, text, stats.map(r => r.wakes), 'attempts 11 sends', rows.length);
    }
    assert.equal(w.events(path, 'prompt').filter(e => e.image).length, 4);
    assert.equal(w.mock.counters.grants, 10);
    assert.equal(w.mock.counters.replies, 0);
    const rows = w.mock.social.messages();
    assert.equal(events(w, path, 'sent').length, 10);
    assert.deepEqual(events(w, path, 'duplicate'), events(w, path, 'sent'));
    host.child.kill('SIGKILL');
    await host.done;
    await w.restartMock();
    w.launch(['serve']);
    await ready('first');
    await ready('second');
    assert.deepEqual(w.mock.social.messages(), JSON.parse(JSON.stringify(rows)));
    assert.deepEqual(Buffer.from(await (await image(w, rows.at(-1), 'alice', 'second')).bytes()), png);
    assert.equal((await client('team').read()).messages.length, 10);
    assert.equal(w.events(path, 'prompt').length, 10);
    assert.equal(w.mock.counters.grants, 10);
  });

  test(path + ' questions without a human decline once, permit work, then cancel and fail on a second request', async t => {
    const { w, dm, finish, client } = await socialExample(t, runtime);
    const second = client('team', 'main', 'bob', 'second');
    for (const text of ['ask', 'twice']) {
      await finish(await dm.message(text + '-peer'));
      const row = w.mock.social.messages().at(-1);
      const record = w.mock.deliveries.get(row.deliveryId);
      await finish({ record });
      const failure = text === 'twice';
      assert.equal(record.final.pointer.state, failure ? 'FAILED' : 'NO_REPLY');
      assert.equal(record.final.failureCode, failure ? 'HUMAN_ACTOR_REQUIRED' : undefined);
      assert.deepEqual((await second.read()).messages.at(-1),
        { messageId: row.messageId, senderId: 'first', text, state: 'DONE' });
      assert.deepEqual(local(w, record).interactions ?? {}, {});
      assert.deepEqual(w.events(path, 'refusal').at(-1).response, { kind: 'declined', reason: 'HUMAN_ACTOR_REQUIRED' });
      assert.deepEqual(events(w, path, 'continued').at(-1), { requests: [] });
      for (const user of ['owner', 'alice', 'first']) {
        const reader = w.mock.interactions.reader(record, user);
        assert.equal((await questions(w.mock.origin, record.runId, reader)).status, 404);
      }
    }
    await finish(await second.message('inspect'));
    assert.deepEqual(events(w, path, 'read-team-main').at(-1).messages.map(m => m.text), ['ask', 'twice', 'inspect']);
    assert.equal(w.events(path, 'cancel').length, 1);
    assert.equal(w.mock.counters.replies, 0);
  });

  test(path + ' discover, invite, accept or decline as recipient, list private and selected group channels, read safely', async t => {
    const { w, dm, finish, client } = await socialExample(t, runtime);
    const invite = to => ({ action: 'requestFriend', requestId: 'offer-' + randomUUID(), to });
    const { invitation } = await friend(w, 'bob', invite('first'));
    await friend(w, 'carol', invite('second'));
    await client('team', 'plan').create(['alice']);
    await client('team', 'secret', 'alice', 'second').create(['alice']);
    await finish(await dm.message('friends'));
    assert.deepEqual(events(w, path, 'find'), [{ people: ['bob'] }]);
    assert.deepEqual(events(w, path, 'requests'), [{ requests: [{ from: 'bob', invitation }] }]);
    assert.deepEqual(events(w, path, 'respond'), [{ accepted: true }]);
    assert.deepEqual(events(w, path, 'change'), [{ error: 'REQUEST_CONFLICT' }]);
    assert.deepEqual(events(w, path, 'invite'), events(w, path, 'repeat'));
    const answer = { action: 'respondFriend', ...events(w, path, 'invite')[0], accept: false, requestId: 'answer' };
    assert.equal((await friend(w, 'bob', answer)).error, 'FORBIDDEN');
    assert.deepEqual(await friend(w, 'carol', answer), { accepted: false });
    assert.equal((await client('friend-' + invitation, 'main', 'alice').call('read')).status, 404);
    assert.equal((await client('friend-' + invitation, 'main', 'bob').call('read')).status, 200);
    await finish(await dm.message('inspect'));
    const list = w.events(path, 'rooms').at(-1).rooms;
    assert.deepEqual(list.map(r => r.roomId + '/' + r.channelId), [
      'team/main', 'team/plan', 'team/main', 'dm/main', 'friend-' + invitation + '/main']);
    assert.deepEqual(events(w, path, 'read-dm-main')[0].messages.map(m => m.text), ['friends', 'inspect']);
    assert.deepEqual(events(w, path, 'read-team-plan'), [{ messages: [] }]);
    assert.deepEqual(w.events(path, 'prompt')[0].env.sort(), ['HOME', 'LANG', 'PATH']);
  });

  test(path + ' post once, reject ordinary replies and stale grants, recheck blocked readers and image scope', async t => {
    const { w, dm, finish, client, group, checked } = await socialExample(t, runtime);
    await finish(await dm.message('send'));
    for (const label of ['self', 'self-image']) assert.equal(events(w, path, label)[0].error, 'REPLY_IN_CURRENT_RUN');
    assert.deepEqual(events(w, path, 'duplicate'), [...events(w, path, 'text'), ...events(w, path, 'image')]);
    assert.deepEqual(events(w, path, 'conflict').map(r => r.error), ['REQUEST_CONFLICT', 'REQUEST_CONFLICT']);
    const [text, photo] = w.mock.social.messages();
    assert.equal(text.text, 'hello');
    assert.equal(photo.image.sha256, sha(png));
    assert.deepEqual(events(w, path, 'read')[0].messages, (await client('team').read()).messages);
    assert.deepEqual(Buffer.from(await (await image(w, photo, 'bob')).bytes()), png);
    assert.equal((await image(w, photo, 'alice', 'second')).status, 404);
    assert.equal((await image(w, photo, 'alice', 'first', randomUUID())).status, 404);
    await checked(group('carol', 'leave', { roomId: 'team' }));
    await checked(group('alice', 'inviteUser', { roomId: 'team', user: 'carol' }));
    await checked(group('carol', 'join', { roomId: 'team' }));
    assert.equal((await image(w, photo, 'carol')).status, 404);
    assert.deepEqual((await client('team', 'main', 'carol').read()).messages, []);
    await checked(group('bob', 'block', { id: 'first', blocked: true }));
    assert.equal((await image(w, photo, 'bob')).status, 404);
    await finish(await dm.message('reject'));
    assert.equal(events(w, path, 'spoof').length, 8);
    assert.ok(events(w, path, 'spoof').every(r => r.error === 'INVALID_ARGUMENT'));
    assert.deepEqual(events(w, path, 'denied').map(r => r.error), Array(8).fill('FORBIDDEN'));
    assert.equal(events(w, path, 'bad-image')[0].error, 'INVALID_ARGUMENT');
    assert.equal(events(w, path, 'blocked')[0].error, 'FORBIDDEN');
    assert.deepEqual(events(w, path, 'find')[0].people, []);
    await checked(group('bob', 'block', { id: 'first', blocked: false }));
    assert.equal((await image(w, photo, 'bob')).status, 404);
    const run = await dm.message('pause');
    await waitFor(() => w.events(path, 'rooms').length === 3, 'issued room grant');
    const room = { id: 'first', roomId: 'team' };
    await checked(group('alice', 'remove', room));
    await checked(group('alice', 'invite', room));
    await finish(run);
    for (const label of ['stale-read', 'stale-text', 'stale-image']) assert.equal(events(w, path, label)[0].error, 'FORBIDDEN');
    assert.equal((await image(w, photo)).status, 404);
    assert.equal(w.mock.social.messages().length, 2);
    assert.deepEqual((await client('team').read()).messages, []);
  });

  test(path + ' grant cannot cross target reset or a block and regrant of the source', async t => {
    const { w, dm, finish, client, checked, group } = await socialExample(t, runtime);
    const run = await dm.message('pause');
    await waitFor(() => w.events(path, 'rooms').length, 'target grant');
    await client('team').reset();
    await finish(run);
    for (const label of ['stale-read', 'stale-text', 'stale-image'])
      assert.equal(events(w, path, label)[0].error, 'FORBIDDEN');
    const next = await dm.message('pause');
    await waitFor(() => w.events(path, 'rooms').length === 2, 'source active');
    await checked(group('server', 'blockUser', { id: 'first', user: 'alice', blocked: true }));
    await checked(group('server', 'blockUser', { id: 'first', user: 'alice', blocked: false }));
    assert.equal((await plugin(w, next.record)).status, 404);
    await waitFor(() => next.record.stopped, 'revoked and stopped');
    assert.equal(local(w, next.record).revoked, true);
    assert.equal(w.mock.social.messages().length, 0);
  });

  test(path + ' bind origin, bearer, generation and live execution across WS reconnect and terminal replay', async t => {
    const { w, dm, finish, ready } = await socialExample(t, runtime);
    const run = await dm.message('pause');
    const { record } = run;
    await waitFor(() => w.events(path, 'rooms').length, 'active run');
    const current = w.mock.sockets.get('first');
    assert.equal((await plugin(w, record)).status, 200);
    const { rooms } = w.events(path, 'rooms')[0];
    const target = rooms.find(t => t.roomId === 'dm');
    const ordinary = { action: 'sendMessage', target, requestId: 'ordinary', text: 'same' };
    assert.deepEqual(await (await plugin(w, record, {}, ordinary)).json(), { error: 'REPLY_IN_CURRENT_RUN' });
    for (const header of ['X-Generation', 'X-Source-Message', 'X-Connection-Epoch', 'X-Trigger-Digest', 'X-Run-Id', 'X-AIClaw-Social'])
      assert.equal((await plugin(w, record, { [header]: 'wrong' })).status, 404);
    assert.equal((await plugin(w, record, {}, undefined, 'second')).status, 404);
    for (const extra of ['senderId', 'aiclawId', 'originMessageId', 'hop'])
      assert.equal((await plugin(w, record, {}, { action: 'listRooms', [extra]: 'bad' })).status, 400);
    w.mock.disconnect('first');
    await ready('first', current);
    assert.equal((await plugin(w, record, { 'X-Connection-Epoch': current.epoch })).status, 404);
    await finish(run);
    assert.equal((await plugin(w, record)).status, 404);
    assert.equal(w.events(path, 'prompt').length, 1);
    assert.equal(w.mock.social.messages().length, 2);
    assert.equal(w.mock.counters.grants, 1);
  });
}

test('no social agreement leaves both the callback and endpoint disabled', async t => {
  const { w, dm, finish } = await socialExample(t, 'direct', false);
  const run = await dm.message('send');
  await finish(run);
  assert.equal(w.events('direct', 'prompt')[0].available, false);
  assert.equal((await plugin(w, run.record)).status, 404);
  assert.deepEqual(w.mock.social.attempts, []);
});

test('fresh processes cannot use an unfinished social run or inherit its start permit', async t => {
  const { w, dm, host, ready } = await socialExample(t, 'direct');
  const run = await dm.message('pause');
  await waitFor(() => w.events('direct', 'rooms').length, 'social grant');
  assert.equal((await plugin(w, run.record)).status, 200);
  host.child.kill('SIGKILL');
  await host.done;
  await w.restartMock();
  w.launch(['serve']);
  const connection = await ready('first');
  const record = w.mock.deliveries.get(run.deliveryId);
  assert.ok(record.socialStarted && !record.final);
  assert.equal((await plugin(w, record)).status, 404);
  const permit = await fetch(w.mock.origin + '/api/v2/mock/plugin/groups/permit', { method: 'POST',
    headers: { Authorization: 'Bearer ' + w.mock.tokenFor('first'), 'Content-Type': 'application/json',
      'X-AIClaw-Groups': 'aiclaw.mock.groups.v1' },
    body: JSON.stringify({ runId: record.runId, deliveryId: run.deliveryId, connectionEpoch: connection.epoch, stage: 'start' }) });
  assert.equal(permit.status, 404);
  assert.equal(w.events('direct', 'prompt').length, 1);
  assert.equal(local(w, record).phase, 'recovering');
  assert.equal(w.mock.social.messages().length, 0);
});
