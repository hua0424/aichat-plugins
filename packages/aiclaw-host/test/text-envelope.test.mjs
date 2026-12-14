import assert from 'node:assert/strict';
import { once } from 'node:events';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import { channelExample, groupProtocol, protocol, selection } from '../examples/channels.mjs';
import { example } from '../examples/management.mjs';
import { protocol as socialProtocol, socialExample } from '../examples/social.mjs';
import { validCommand as validChannel } from './channels.mjs';
import { mentionsTarget } from './groups.mjs';
import { png } from './image-script.mjs';
import { validCommand as validSocial } from './social.mjs';
import { sha, waitFor, world } from './host-fixture.mjs';

const limit = 262144;
const mib = 1024 * 1024;
const envelope = w => join(w.root, 'envelope.json');
function checkText(actual, expected) {
  assert.equal(sha(actual), sha(expected));
  assert.equal(actual, expected);
}

for (const [path, runtime] of [['direct', 'direct'], ['oar', 'builtin']]) {
  test(path + ' escaped channel handover, ordinary post and one directed wake', async t => {
    const { w, dm, finish } = await socialExample(t, runtime);
    const { mock } = w;
    const initial = [...mock.sockets.values()];
    const stamp = await dm.stamp();
    for (const [kind, unit] of [['ascii', 'a'], ['quote', 'a"'], ['control', '\x01']]) {
      const text = unit.repeat(limit / unit.length);
      writeFileSync(envelope(w), JSON.stringify(text));
      const result = await dm.call('message', { ...stamp, text });
      assert.equal(result.status, 202);
      const record = mock.deliveries.get(result.value.deliveryId);
      await finish({ record });
      assert.ok(record.runId);
      checkText(record.input.message.body.text, text);
      const prompts = () => w.events(path, 'prompt').filter(e => e.text === text);
      assert.equal(prompts().length, 1);
      const before = mock.social.messages().length;
      await finish(await dm.message('send-envelope'));
      const rows = mock.social.messages().slice(before);
      assert.deepEqual(rows.map(row => row.targetId), [undefined, 'second']);
      for (const row of rows) checkText(row.text, text);
      assert.ok(!mock.deliveries.has(rows[0].deliveryId));
      const wake = mock.deliveries.get(rows[1].deliveryId);
      await finish({ record: wake });
      assert.ok(wake.runId);
      checkText(wake.input.message.body.text, text);
      for (const [index, event] of ['post', 'wake'].entries())
        assert.equal(w.events(path, event).at(-1).result.messageId, rows[index].messageId);
      const received = prompts();
      assert.equal(received.length, 2);
      for (const event of received) checkText(event.text, text);
      for (const c of initial) assert.ok(mock.sockets.get(c.id) === c);
      console.log(path, kind, 'bytes', Buffer.byteLength(text), 'saved', rows.length, 'prompts', received.length, sha(text));
    }
    const before = mock.social.messages().length;
    for (const text of ['a'.repeat(limit + 1), '\ud800', '\udc00', ' \n\t']) {
      writeFileSync(envelope(w), JSON.stringify(text));
      await finish(await dm.message('send-envelope'));
      for (const label of ['post', 'wake'])
        assert.deepEqual(w.events(path, label).at(-1).result, { error: 'INVALID_ARGUMENT' });
    }
    assert.equal(mock.social.messages().length, before);
  });
}

async function socketLimit(connection, size) {
  const { ws } = connection;
  const frame = JSON.stringify({ v: 2, type: 'ws.pong', payload: {} }).padEnd(size);
  const pong = once(ws, 'pong', { signal: AbortSignal.timeout(3000) });
  ws.send(frame);
  ws.ping();
  await pong;
  const closed = once(ws, 'close', { signal: AbortSignal.timeout(3000) });
  ws.send(frame, { fin: false });
  ws.send(' ');
  assert.equal((await closed)[0], 1009);
}

test('ordinary and management-only sockets retain 1 MiB', async t => {
  const w = await world(t);
  w.config(w.configPath, { aiclawV2: w.base({ frameworkId: 'fixture', model: 'fixture' }) });
  // An unsolicited capability is insufficient without an explicit loopback offer.
  w.mock.faults.observeReply = (req, status, body) => {
    if (req.url === '/api/v2/plugin/session' && status === 200) body.capabilities.channels = { protocol };
  };
  const first = await w.start().ready();
  await socketLimit(first, mib);
  await socketLimit(await waitFor(() => {
    const next = w.mock.sockets.get('a');
    return next && next !== first && next;
  }, 'ordinary reconnect'), mib);
  const { create } = await example(t);
  await socketLimit(await create('first'), mib);
});

test('negotiated 2 MiB is bounded and each new socket must first authenticate', async t => {
  const { w, create, ready, client, command, host } = await channelExample(t);
  const original = await create('first', selection());
  await socketLimit(original, 2 * mib);
  const second = await ready('first', original);
  let rejected;
  w.mock.faults.observeFrame = (ws, direction, frame) => {
    if (direction !== 'down' || frame.type !== 'ws.ready') return;
    delete w.mock.faults.observeFrame;
    const connection = w.mock.sockets.get('first');
    ws.once('close', code => { rejected = { code, connection }; });
    ws.send(JSON.stringify(frame).padEnd(mib + 1));
  };
  w.mock.disconnect('first');
  const { code, connection } = await waitFor(() => rejected, 'oversized ready rejected');
  assert.equal(code, 1009);
  assert.ok(second !== connection);
  await ready('first', connection);
  assert.equal((await client().read()).state.revision, '1');
  const { logins, tickets } = w.mock.counters;
  w.mock.faults.channelProtocol = 'downgraded';
  await command('rotate', 'first');
  await waitFor(() => w.mock.counters.logins > logins && host.error().includes('Managed instance disconnected'),
    'downgrade refused');
  assert.equal(w.mock.counters.tickets, tickets);
});

async function* split(bytes) {
  const utf8 = bytes.indexOf('😀');
  const escape = bytes.indexOf('\\u', utf8 + 1);
  let start = 0;
  for (const end of [utf8 < 0 ? 1 : utf8 + 2, escape < 0 ? 0 : escape + 3, bytes.length - 1]) {
    if (end <= start) continue;
    yield bytes.subarray(start, end);
    start = end;
    await tick();
  }
  yield bytes.subarray(start);
}

function endpoint(mock, path, headers) {
  return async (input, status, code, chunked = false, extra = {}) => {
    const bytes = Buffer.isBuffer(input) ? input : Buffer.from(JSON.stringify(input));
    const response = await fetch(mock.origin + '/api/v2/mock/' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers, ...extra },
      body: chunked ? split(bytes) : bytes, duplex: 'half',
    });
    const value = await response.json();
    assert.equal(response.status, status, path + ' ' + value.error?.code);
    if (code) {
      assert.match(value.requestId, /^[a-f0-9-]{36}$/);
      assert.equal(value.requestId, response.headers.get('x-request-id'));
      assert.deepEqual(value.error, { code, message: code });
    }
    return value;
  };
}

function padded(command, size) {
  const bytes = Buffer.from(JSON.stringify(command));
  return Buffer.concat([bytes, Buffer.alloc(size - bytes.length, 32)]);
}

function boundary(unit, size) {
  const n = Math.floor(size / Buffer.byteLength(unit));
  return unit.repeat(n) + 'a'.repeat(size - n * Buffer.byteLength(unit));
}

test('raw HTTP byte limits, strict decoding, durable receipts and parsed-value retries', async t => {
  const { w, client, dm, finish } = await socialExample(t, 'direct');
  const { mock } = w;
  const db = new DatabaseSync(join(w.root, 'server', 'channels.sqlite'), { readOnly: true });
  t.after(() => db.close());
  const counts = () => ({
    ...db.prepare('SELECT (SELECT count(*) FROM commands) commands, (SELECT count(*) FROM social) receipts, ' +
      '(SELECT count(*) FROM images WHERE delivery IS NOT NULL) bound').get(),
    deliveries: mock.deliveries.size, grants: mock.counters.grants, messages: mock.social.messages().length,
    prompts: w.events('direct', 'prompt').length,
  });
  writeFileSync(envelope(w), 'null');
  const source = await dm.message('hold-envelope');
  const { input } = source.record;
  const { rooms } = await waitFor(() => w.events('direct', 'rooms')[0], 'live social grants');
  const target = rooms.find(r => r.roomId === 'team' && !r.targetId);
  const directed = rooms.find(r => r.targetId === 'second');
  const headers = { Authorization: 'Bearer synthetic-alice', 'X-AIClaw-Channels': protocol,
    'X-AIClaw-Groups': groupProtocol, 'X-AIClaw-Images': 'aiclaw.mock.images.v1' };
  const channel = endpoint(mock, 'channels/first', headers);
  const social = endpoint(mock, 'plugin/social', {
    Authorization: 'Bearer ' + mock.tokenFor('first'), 'X-AIClaw-Social': socialProtocol,
    'X-Connection-Epoch': mock.sockets.get('first').epoch, 'X-Run-Id': source.record.runId,
    'X-Trigger-Digest': sha(JSON.stringify(input)), 'X-Generation': input.channel.generation,
    'X-Source-Message': input.message.messageId,
  });
  const stamp = await client('team').stamp();
  const message = { roomId: 'team', channelId: 'main', action: 'message', commandId: 'retry',
    ...stamp, mentions: Array(64).fill('first'), text: '😀\ufffd"\n\\\t' };
  const send = { action: 'sendMessage', requestId: 'retry', target: directed, text: message.text };
  const images = [];
  for (let i = 0; i < 4; i++) {
    const response = await fetch(mock.origin + '/api/v2/mock/channels/first/team/main/images', {
      method: 'PUT', headers: { ...headers, 'Content-Type': 'image/png' }, body: png,
    });
    assert.equal(response.status, 201);
    images.push((await response.json()).attachmentId);
  }
  const before = counts();
  for (const [post, base] of [[channel, message], [social, send]]) {
    const invalid = body => post(body, 400, 'INVALID_ARGUMENT');
    const raw = Buffer.from(JSON.stringify(base));
    const bad = Buffer.from(raw);
    bad[bad.indexOf('😀')] = 0xff;
    await post(bad, 401, 'UNAUTHORIZED', false, { Authorization: 'Bearer invalid' });
    if (post === channel) await post(bad, 400, 'INVALID_PROTOCOL', false, { 'X-AIClaw-Channels': 'bad' });
    else await post(bad, 404, 'RUN_NOT_FOUND', false, { 'X-AIClaw-Social': 'bad' });
    await invalid(bad);
    await post(bad, 400, 'INVALID_ARGUMENT', true);
    await invalid(raw.subarray(0, -1));
    await invalid({ ...base, extra: true });
    for (const text of ['\ud800', '\udc00', null, ' ' + 'a'.repeat(limit)])
      await invalid({ ...base, text });
    if (post === social) {
      for (const text of ['', ' \t\r\n']) await invalid({ ...base, text });
      await invalid({ ...base, target: { ...directed, extra: 1 } });
    } else {
      await invalid({ ...base, generation: '0' });
      await invalid({ ...base, images: ['bad'] });
      await invalid({ ...base, images, text: 'a'.repeat(limit + 1) });
      await invalid({ ...base, images, text: '\ud800' });
    }
    for (const chunked of [false, true]) {
      await post(padded(base, 2 * mib + 1), 400, 'INVALID_ARGUMENT', chunked);
      await post(padded(base, 3 * mib), 400, 'INVALID_ARGUMENT', chunked);
    }
  }
  assert.deepEqual(counts(), before);
  for (const [post, base, status] of [[channel, message, 202], [social, send, 200]]) {
    const first = await post(padded(base, 2 * mib), status);
    assert.deepEqual(await post(padded(base, 2 * mib - 1), status), first);
    const alternate = Buffer.from(JSON.stringify(base).replace('\ufffd', '\\ufffd').replace('\\"', '\\u0022'));
    assert.deepEqual(await post(alternate, status, undefined, true), first);
    assert.deepEqual(await post(padded(base, 2 * mib), status, undefined, true), first);
    for (const changed of [{ ...base, text: 'different' }, { text: base.text, ...base }]) {
      if (post === channel) await post(changed, 409, 'REQUEST_CONFLICT');
      else assert.deepEqual(await post(changed, 200), { error: 'REQUEST_CONFLICT' });
    }
    const record = mock.deliveries.get(first.deliveryId ?? first.messageId.slice('message-'.length));
    await finish({ record });
    checkText(record.input.message.body.text, base.text);
  }
  assert.deepEqual(counts(), { ...before, commands: before.commands + 1, receipts: before.receipts + 1,
    deliveries: before.deliveries + 2, grants: before.grants + 2, messages: before.messages + 1, prompts: before.prompts + 2 });
  const blank = await channel({ ...message, commandId: 'empty', text: '' }, 202);
  await finish({ record: mock.deliveries.get(blank.deliveryId) });
  let index = 0;
  for (const unit of ['a', '"', '\\', '\n\ta', '中😀', ' \r\n中😀\t\\“"\ufffd']) {
    const key = 'edge-' + index++;
    for (const size of [limit + 1, limit - 1, limit]) {
      const text = boundary(unit, size);
      assert.equal(Buffer.byteLength(text), size);
      const id = key + (size === limit ? '-exact' : '');
      const command = { ...message, commandId: id, text };
      const call = { ...send, requestId: id, target, text };
      if (size > limit) {
        const snapshot = counts();
        await channel(command, 400, 'INVALID_ARGUMENT');
        await social(call, 400, 'INVALID_ARGUMENT');
        assert.deepEqual(counts(), snapshot);
        continue;
      }
      const { deliveryId } = await channel(command, 202, undefined, size === limit);
      const record = mock.deliveries.get(deliveryId);
      await finish({ record });
      checkText(record.input.message.body.text, text);
      checkText(w.events('direct', 'prompt').at(-1).text, text);
      const { messageId } = await social(call, 200, undefined, size === limit);
      const row = mock.social.messages().at(-1);
      assert.equal(row.messageId, messageId);
      checkText(row.text, text);
    }
  }
  const control = '\x01'.repeat(limit);
  assert.equal(Buffer.byteLength(JSON.stringify(control)), 6 * limit + 2);
  const alias = 'z'.repeat(64);
  const rich = { ...message, commandId: alias, text: control, images };
  const longVersion = '9'.repeat(64);
  const { mentions, ...command } = rich;
  assert.equal(mentions.length, 64);
  assert.ok(validChannel({ ...command, roomId: alias, channelId: alias, generation: longVersion, revision: longVersion }, true));
  assert.ok(mentionsTarget(Array(64).fill(alias), alias));
  const longest = { ...send, target: { ...directed, roomId: alias, channelId: alias, targetId: alias },
    requestId: alias, text: control };
  assert.ok(validSocial(longest));
  assert.deepEqual(await social(longest, 200), { error: 'FORBIDDEN' });
  const { deliveryId } = await channel(rich, 202);
  const record = mock.deliveries.get(deliveryId);
  await finish({ record });
  assert.equal(counts().bound, 4);
  checkText(w.events('direct', 'prompt').at(-1).text, control);
  const { messageId } = await social({ ...longest, target: directed }, 200);
  const wake = mock.deliveries.get(messageId.slice('message-'.length));
  await finish({ record: wake });
  checkText(w.events('direct', 'prompt').at(-1).text, control);
  const saved = db.prepare('SELECT data FROM social WHERE id=?').get(JSON.stringify(['first', alias]));
  checkText(JSON.parse(saved.data).text, control);
  const history = await social({ action: 'readMessages', target }, 200);
  assert.ok(!history.messages.some(m => m.messageId === messageId));
  rmSync(envelope(w));
  await finish(source);
});
