import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { sha, waitFor, world } from './host-fixture.mjs';
import * as v from './private-contract.mjs';

const { actor, deliveryId, runId } = v;
const preload = fileURLToPath(new URL('./execution-barrier.mjs', import.meta.url));

// Observe *before* dispatch, including unknown routes and preview frames omitted
// from mock.frames. Keep synthetic exchanges in memory for this test only.
function observe(mock) {
  const http = new Map();
  const frames = [];
  const outcomes = [];
  Object.assign(mock.faults, {
    capability: undefined, // Server advertises only maxTextBytes.
    observeRequest(req) {
      const headers = Object.fromEntries(Object.entries(req.headersDistinct)
        .filter(([key]) => /^(authorization$|content-type$|cookie$|x-)/.test(key)));
      const item = { route: req.method + ' ' + req.url, headers };
      http.set(req, item);
    },
    observeBody(req, body) { http.get(req).body = body; },
    observeReply(req, status, data) {
      Object.assign(http.get(req), { status, reply: JSON.parse(JSON.stringify(data)) });
    },
    observeFrame(ws, direction, frame) { frames.push({ ws, direction, frame }); },
    afterResult(_, data) { outcomes.push(structuredClone(data)); },
  });
  return { http, frames, outcomes };
}

async function replay(t) {
  const w = await world(t);
  const { mock } = w;
  w.tick(Date.parse('2030-01-01T00:00:00.000Z') - w.now());
  mock.addInstance(actor, v.login.instanceSecret, '7');
  mock.instances.get(actor).name = 'Example';
  const wire = observe(mock);
  w.config(w.configPath, { enabledAdapters: [w.installEcho({ streaming: true })],
    aiclawV2: { ...w.base({ adapterId: 'example.echo', frameworkId: 'echo', model: 'echo' }), ...v.login } });
  const host = w.start({ id: actor, preload });
  const first = await host.ready();
  const entry = () => w.ledger(actor).deliveries['#' + deliveryId];
  const counts = () => ({ grants: mock.counters.grants, go: w.events('ipc', 'go'), prompts: w.events('echo', 'prompt'),
    posts: mock.resultAttempts.length, replies: mock.counters.replies });
  return { w, mock, first, wire, entry, counts };
}

function verifyHttp({ wire, mock }, connections, posts) {
  const calls = [...wire.http.values()];
  const token = mock.tokenFor(actor);
  assert.ok(token);
  const json = { 'content-type': ['application/json'] };
  const bearer = { authorization: ['Bearer ' + token] };
  const exchange = (route, headers, body, reply) => {
    const item = calls.shift();
    assert.deepEqual(item, { route, headers, ...(body && { body }), ...(reply && { status: 200, reply }) });
  };
  exchange('POST /api/v2/plugin/session', json, v.login, v.session(token));
  const tickets = new Set();
  for (const { ws, epoch } of connections) {
    // The loopback omits null avatarUrl and failure details.
    const profile = { ...v.profile };
    delete profile.avatarUrl;
    exchange('GET /api/v2/plugin/profile', bearer, null, profile);
    const ticket = calls[0].reply.ticket;
    assert.ok(ticket && !tickets.has(ticket));
    tickets.add(ticket);
    exchange('POST /api/v2/realtime/tickets', { ...bearer, ...json }, v.ticketRequest, v.ticketReply(ticket));
    exchange('GET /ws/plugin', {});
    const [up, down] = wire.frames.filter(item => item.ws === ws);
    assert.deepEqual([up.direction, down.direction], ['up', 'down']);
    assert.deepEqual(up.frame, v.auth(ticket));
    assert.deepEqual(down.frame, v.ready(epoch));
  }
  assert.ok(wire.frames.every(({ ws }) => connections.some(connection => connection.ws === ws)));
  assert.equal(calls.length, posts);
  for (const [i, call] of calls.entries()) {
    assert.equal(call.route, 'POST /api/v2/plugin/runs/run-1/result');
    assert.deepEqual(call.headers, { ...bearer, ...json });
    assert.equal(call.status, i === 0 ? undefined : 200);
    assert.deepEqual(call.reply, i === 0 ? undefined : wire.outcomes[i]);
  }
  return calls.map(call => call.body);
}

function verifyFrames({ frames }, connection, expected, running = false) {
  const beats = [];
  const actual = [];
  for (const { ws, direction, frame } of frames) {
    if (ws !== connection.ws) continue;
    if (direction === 'up' && frame.type === 'run.heartbeat') {
      assert.ok(actual.some(([direction, f]) => direction === 'down' && f.type === 'aiclaw.receipt' &&
        f.payload.state === 'RECEIVED'), 'heartbeat before grant');
      const { state, at } = frame.payload;
      assert.equal(new Date(at).toISOString(), at);
      assert.deepEqual(frame, { v: 2, type: 'run.heartbeat', payload: { runId, state, at, connectionEpoch: connection.epoch } });
      if (beats.at(-1) !== state) beats.push(state);
    } else actual.push([direction, frame]);
  }
  assert.deepEqual(beats, running ? ['QUEUED', 'RUNNING'] : []);
  assert.deepEqual(actual.slice(2), expected);
}

function requestId(wire, type, index = 0) {
  const id = wire.frames.filter(item => item.frame.type === type)[index].frame.requestId;
  assert.ok(typeof id === 'string' && id.length > 0);
  return id;
}

test('private TEXT: lost receipt, new ticket, read-only recovery, lost INLINE acknowledgement', async t => {
  const r = await replay(t);
  const { first, mock, wire, w, entry, counts } = r;
  mock.faults.dropReceipt = mock.faults.dropResult = 1;
  const trigger = v.trigger(first.epoch, 'preview-normal');
  const record = mock.replayTrigger(trigger.payload);
  await waitFor(() => record.runId, 'committed grant');
  assert.equal(record.runId, runId);
  assert.equal(entry().runId, undefined);
  assert.deepEqual([counts().go.length, counts().prompts.length], [0, 0]);
  mock.disconnect(actor);
  const next = await waitFor(() => mock.sockets.get(actor) !== first && mock.sockets.get(actor), 'new socket');
  assert.notEqual(next.epoch, first.epoch);
  await waitFor(() => counts().prompts.length, 'controlled prompt');
  assert.deepEqual(await mock.query(actor, 'run.query', { runId }), v.snapshot('rpc', 'RUNNING').payload);

  // Query while the result is in flight. A real refresh after commit returns
  // the stored outcome directly and would no longer send run.query.
  const gate = Promise.withResolvers();
  mock.faults.beforeResult = () => gate.promise;
  writeFileSync(join(w.root, 'release-normal'), '');
  try {
    await waitFor(() => mock.resultAttempts.length, 'pending result');
    assert.deepEqual(await mock.query(actor, 'run.query', { runId }), v.snapshot('rpc', 'COMPLETED').payload);
  } finally { gate.resolve(); }
  await waitFor(() => entry().outbox.status === 'confirmed', 'confirmation on retry');
  assert.equal(entry().profileVersion, '7');
  const ack = requestId(wire, 'aiclaw.received');
  const lookup = requestId(wire, 'aiclaw.receipt.query');
  const running = requestId(wire, 'run.query');
  const completed = requestId(wire, 'run.query', 1);
  assert.equal(new Set([ack, lookup, running, completed]).size, 4);
  verifyFrames(wire, first, [['down', trigger], ['up', v.ack(ack, first.epoch)]]);
  verifyFrames(wire, next, [['up', v.lookup(lookup)], ['down', v.receipt(lookup, true)],
    ['down', v.query(running)], ['up', v.snapshot(running, 'RUNNING')],
    ['down', v.query(completed)], ['up', v.snapshot(completed, 'COMPLETED')]], true);
  v.assertInline({ attempts: verifyHttp(r, [first, next], 2), outbox: entry().outbox, committedDigest: record.final.digest,
    outcomes: wire.outcomes.map(value => ({ failureCode: null, failureSummary: null, ...value })) }, next.epoch);
  v.assertExecution(counts(), 'preview-normal', 2);
});

test('private TEXT: wrong epoch or identity ignored, lost ACK and NOT_FOUND never authorize GO', async t => {
  const r = await replay(t);
  const { first, wire, mock, w, entry, counts } = r;
  const trigger = v.trigger(first.epoch, 'preview-normal');
  const invalid = [
    { ...trigger.payload, deliveryId: 'd_epoch', connectionEpoch: 'stale' },
    { ...trigger.payload, deliveryId: 'd_target', targetAiclawId: 'ac_other' },
    { ...trigger.payload, deliveryId: 'd_sender', triggerUserId: 'u_other' },
  ];
  for (const payload of invalid) mock.send(actor, trigger.type, payload);
  mock.faults.dropAck = 1;
  mock.replayTrigger(trigger.payload);
  await waitFor(() => entry()?.notFound, 'negative receipt');
  assert.deepEqual(Object.keys(w.ledger(actor).deliveries), ['#' + deliveryId]);
  assert.equal(entry().runId, undefined);
  const ack = requestId(wire, 'aiclaw.received');
  const lookup = requestId(wire, 'aiclaw.receipt.query');
  assert.notEqual(lookup, ack);
  verifyFrames(wire, first, [...invalid.map(payload => ['down', { ...trigger, payload }]),
    ['down', trigger], ['up', v.ack(ack, first.epoch)], ['up', v.lookup(lookup)], ['down', v.receipt(lookup, false)]]);
  verifyHttp(r, [first], 0);
  v.assertExecution(counts(), null, 0);
});

test('private TEXT: no negotiated extensions, over-limit output stays local and FAILED retries after lost ACK', async t => {
  const r = await replay(t);
  const { first, wire, mock, w, entry, counts } = r;
  const trigger = v.trigger(first.epoch, 'preview-long');
  mock.faults.dropResult = 1;
  writeFileSync(join(w.root, 'release-long'), '');
  const record = mock.replayTrigger(trigger.payload);
  await waitFor(() => entry()?.outbox?.status === 'confirmed', 'confirmed failure');
  const failed = { state: 'FAILED', failureCode: 'RESULT_TEXT_TOO_LARGE', failureSummary: '回复过长，原稿已保留在本机。请缩短请求。' };
  const digest = sha('FAILED\nRESULT_TEXT_TOO_LARGE');
  assert.deepEqual(entry().outbox, { payload: failed, digest, status: 'confirmed' });
  const full = '你好🚀\n接着 最后✅' + '猫'.repeat(87371) + '🍵\n';
  assert.equal(Buffer.byteLength(full), 262145);
  assert.deepEqual(entry().retainedMarkdownFile, { byteSize: 262145, contentSha256: sha(full) });
  const dir = dirname(w.ledgerPath(actor));
  const files = readdirSync(dir).filter(name => name.endsWith('.md'));
  assert.deepEqual(files, ['retained-' + sha(JSON.stringify([deliveryId, runId])) + '.md']);
  assert.ok(readFileSync(join(dir, files[0]), 'utf8') === full);
  assert.equal(record.final.digest, digest);
  assert.equal(mock.store.attempts.length, 0);
  const snapshot = { runId, ...failed, terminal: true };
  assert.deepEqual(await mock.query(actor, 'run.query', { runId }), snapshot);
  const ack = requestId(wire, 'aiclaw.received');
  const rpc = requestId(wire, 'run.query');
  verifyFrames(wire, first, [['down', trigger], ['up', v.ack(ack, first.epoch)], ['down', v.receipt(ack, true)],
    ['down', v.query(rpc)], ['up', { v: 2, type: 'run.snapshot', requestId: rpc, payload: snapshot }]], true);
  const body = { connectionEpoch: first.epoch, ...failed };
  assert.deepEqual(verifyHttp(r, [first], 2), [body, body]);
  v.assertExecution(counts(), 'preview-long', 2, 0);
});
