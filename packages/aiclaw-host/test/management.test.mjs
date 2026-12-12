import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { auth, base, example, history, policy, protocol } from '../examples/management.mjs';
import { waitFor } from './host-fixture.mjs';
import { questions } from '../examples/question-client.mjs';

async function stop(host) {
  host.child.kill('SIGTERM');
  await host.done;
}

test('owner binding, profile, idempotent lifecycle and independent credential revocation survive restart', async t => {
  const { w, host, create, run, ready, status, command, request, checked } = await example(t);
  const original = await create('first');
  const other = await create('second', policy('builtin'));
  const url = base + 'commands';
  const rotate = { action: 'rotate', id: 'first', commandId: 'once' };
  await checked(request(url, auth.user, rotate), 403);
  await checked(request(url, auth.owner, rotate, protocol + '.bad'), 400);
  await checked(request(url, auth.owner, { ...rotate, action: 'exec', command: 'private' }), 400);
  await checked(request(url, auth.owner, { action: 'bind', id: auth.hostId, commandId: 'again', pairCode: auth.pairCode }), 403);
  await command('rename', 'first', { name: 'Updated' });
  await command('persona', 'first', { persona: 'PRIVATE-PERSONA' });
  const result = await run('first', 'profile');
  assert.equal(result.profileVersion, '3');
  assert.equal(w.events('fixture.direct', 'open')[0].persona, 'PRIVATE-PERSONA');
  const old = w.mock.instances.get('first').secret;
  const login = () => request('/api/v2/plugin/session', auth.owner, { aiclawId: 'first', instanceSecret: old });
  const { accessToken } = await checked(login());
  await checked(login());
  const profile = () => request('/api/v2/plugin/profile', accessToken);
  assert.equal((await checked(profile())).displayName, 'Updated');
  const { ticket } = await checked(request('/api/v2/realtime/tickets', accessToken, { channel: 'plugin' }));
  const receipt = await checked(request(url, auth.owner, rotate));
  assert.deepEqual(await checked(request(url, auth.owner, rotate)), receipt);
  await checked(request(url, auth.owner, { ...rotate, action: 'stop' }), 409);
  const replacement = await ready('first', original);
  await checked(login(), 401);
  await checked(profile(), 401);
  const ws = new WebSocket(w.mock.origin.replace('http:', 'ws:') + '/ws/plugin');
  await once(ws, 'open');
  ws.send(JSON.stringify({ v: 2, type: 'ws.auth', payload: { ticket } }));
  assert.equal(JSON.parse((await once(ws, 'message'))[0]).payload.code, 'WS_AUTH_FAILED');
  assert.equal(w.mock.sockets.get('second'), other);
  assert.equal(w.mock.sockets.get('first'), replacement);
  await command('stop', 'first');
  await checked(request(history('first')), 503);
  const snapshot = await status();
  assert.equal(snapshot.instances[0].online, false);
  assert.equal(snapshot.instances[1].online, true);
  await stop(host);
  w.tick(4000);
  assert.equal((await status()).online, false);
  await w.restartMock();
  w.launch(['serve']);
  await ready('second');
  assert.deepEqual((await status()).instances, snapshot.instances);
  assert.deepEqual(await checked(request(url, auth.owner, rotate)), receipt);
  await command('start', 'first');
  await ready('first');
  assert.equal((await run('first', 'profile')).outbox.payload.state, 'COMPLETED');
  assert.equal(w.events('fixture.direct', 'open').at(-1).target, 'resume');
  assert.doesNotMatch(JSON.stringify([snapshot, host.output(), host.error(), w.mock.frames]),
    new RegExp([old, ticket, accessToken, auth.hostKey, 'PRIVATE-PERSONA', w.root].join('|')));
});

test('both ends enforce resource scope and frozen sessions, owner cannot interrupt or answer', async t => {
  const { w, create, request, checked, run, message, ready, command, host } = await example(t);
  const original = await create('first');
  const endpoint = base + 'instances/first/';
  assert.deepEqual(await checked(request(endpoint + 'resources', auth.user)), policy());
  for (const resources of [{ model: 'large' }, { directory: 'private' }, { directory: w.root },
    { runtime: 'uninstalled' }, { adapterId: 'fixture.direct' }, { package: 'not-enabled' }]) {
    await checked(request(endpoint + 'messages', auth.user, { roomId: 'bad', text: 'ignored', resources }), 400);
    w.mock.trigger({ id: 'first', deliveryId: 'forged-' + randomUUID(), resources });
  }
  await checked(request(history('first')));
  assert.equal(w.mock.counters.grants, 0);
  const bad = policy();
  bad.allowed.model.push('unknown');
  await checked(request(base + 'commands', auth.owner, { id: 'first', commandId: 'invalid', action: 'configure', policy: bad }), 400);
  const config = policy('builtin');
  config.allowed.directory.push('private');
  config.allowed.model.push('large');
  mkdirSync(join(w.root, 'private'));
  await command('configure', 'first', { policy: config });
  await ready('first', original);
  const entry = await run('first', 'chosen', 'hello', { model: 'large', directory: 'private' });
  assert.equal(entry.outbox.payload.state, 'COMPLETED');
  const lock = w.ledger('first').sessions['#chosen'];
  assert.equal(lock.config.model, 'large-model');
  assert.equal(lock.config.cwd, join(w.root, 'private'));
  assert.equal((await run('first', 'chosen', 'again', { model: 'small' })).outbox.payload.state, 'FAILED');
  const { deliveryId } = await message('first', 'card', 'route', { runtime: 'questions' });
  const record = w.mock.deliveries.get(deliveryId);
  await waitFor(() => w.ledger('first').deliveries['#' + deliveryId]?.phase === 'waiting_input', 'waiting');
  for (const action of ['stop', 'rotate', 'cancel', 'answer']) {
    await checked(request(base + 'commands', auth.owner, { action, commandId: action, id: 'first' }),
      ['stop', 'rotate'].includes(action) ? 409 : 400);
  }
  const reader = w.mock.interactions.reader(record);
  const call = (token, input) => questions(w.mock.origin, record.runId, token, input);
  const card = (await (await call(reader)).json()).cards[0];
  const answer = { action: 'answer', interactionId: card.interactionId,
    answer: { kind: 'answered', values: { route: { selected: ['1'] } } } };
  assert.equal((await call(auth.owner, answer)).status, 401);
  assert.equal((await call(reader, answer)).status, 202);
  await waitFor(() => record.final, 'answer consumed');
  const page = await checked(request(history('first', w.ledger('first').sessions['#card'].ref)));
  assert.doesNotMatch(JSON.stringify([page, host.output(), host.error(), w.mock.frames]),
    /interactionId|nativeRef|路线|园林|海岸|synthetic-|PRIVATE/);
});

test('real TTY selection, unattended ambiguity, explicit precedence and locked installation recovery', async t => {
  const { w, create, run, host, ready, settings } = await example(t);
  await create('first', policy('auto'));
  await create('second', policy('questions'));
  for (const args of [['configure'], ['configure', '--non-interactive']]) {
    const unattended = w.launch(args);
    assert.equal((await unattended.done)[0], 1);
  }
  assert.equal((await run('first', 'ambiguous')).outbox.payload.state, 'FAILED');
  assert.equal((await run('second', 'unrelated', 'plain')).outbox.payload.state, 'COMPLETED');
  const tty = w.launch(['configure'], { tty: true });
  await waitFor(() => tty.output().includes('Adapter number?'), 'two candidates');
  assert.match(tty.output(), /fixture.direct/);
  assert.match(tty.output(), /aiclaw.oar/);
  tty.child.stdin.write('2\n');
  assert.equal((await tty.done)[0], 0);
  const saved = w.settings(w.configPath);
  assert.equal(saved.agentDefaults.fixture.adapterId, 'fixture.direct');
  await stop(host);
  w.launch(['serve']);
  await ready('first');
  const original = await run('first', 'old');
  assert.equal(original.outbox.payload.state, 'COMPLETED');
  const change = w.launch(['configure', '--adapter', 'aiclaw.oar']);
  assert.equal((await change.done)[0], 0);
  await run('first', 'fresh');
  await run('first', 'explicit', 'hello', { runtime: 'direct' });
  const dir = join(w.root, 'node_modules', settings.enabledAdapters[0].package);
  const before = w.events('oar', 'prompt').length;
  renameSync(dir, dir + '.removed');
  assert.equal((await run('first', 'old')).outbox.payload.state, 'FAILED');
  assert.equal(w.events('oar', 'prompt').length, before);
  renameSync(dir + '.removed', dir);
  assert.equal((await run('first', 'old')).outbox.payload.state, 'COMPLETED');
  assert.equal(w.events('fixture.direct', 'open').at(-1).target, 'resume');
  assert.equal(w.events('fixture.direct', 'prompt').length, 3);
  assert.equal(w.ledger('first').sessions['#fresh'].config.address.adapterId, 'aiclaw.oar');
  assert.equal(w.ledger('first').sessions['#explicit'].config.address.adapterId, 'fixture.direct');
});
test('owner HTTP history uses signed pages and confirmed INLINE and Markdown states across both restarts', async t => {
  const { w, create, host, ready, request, checked, run } = await example(t);
  await create('first', policy('builtin'));
  await create('second');
  const inline = await run('first', 'chat', 'PRIVATE-INPUT');
  const markdown = await run('first', 'chat', 'inline-over');
  assert.ok(markdown.outbox.markdown);
  await run('first', 'another');
  await run('second', 'chat');
  const sessions = await checked(request(history('first') + '?limit=1'));
  const ref = sessions.items[0].sessionRef;
  const path = history('first', ref);
  const next = (path, page) => path + '?limit=1&cursor=' + page.nextCursor;
  const page = await checked(request(path + '?limit=1'));
  const last = await checked(request(next(path, page)));
  assert.deepEqual(page.items, [{ runId: inline.runId, state: 'COMPLETED' }]);
  assert.deepEqual(last, { items: [{ runId: markdown.runId, state: 'COMPLETED' }], nextCursor: null });
  await checked(request(history('second', ref)), 404);
  await checked(request(path, auth.user), 404);
  await checked(request(next(path, sessions)), 400);
  await checked(request(next(history('second'), sessions)), 400);
  await checked(request(next(path, page).replace('v1.1.', 'v1.2.')), 400);
  for (const suffix of ['?limit=0', '?limit=101', '?limit=1&limit=2', '?cursor=bogus', '?cursor=' + 'x'.repeat(1025)])
    await checked(request(path + suffix), 400);
  const prompts = w.events('oar', 'prompt').length;
  await stop(host);
  await w.restartMock();
  w.launch(['serve']);
  await ready('first');
  assert.deepEqual((await checked(request(path))).items, [...page.items, ...last.items]);
  assert.deepEqual(await checked(request(next(path, page))), last);
  assert.equal(w.events('oar', 'prompt').length, prompts);
});

test('pending, local-only and failed publications never project success', async t => {
  const { w, create, message, run, request, checked } = await example(t, { limits: { maxAttachmentBytes: 262145 } });
  await create('first', policy('builtin'));
  const gate = Promise.withResolvers();
  w.mock.faults.beforeResult = () => gate.promise;
  const { deliveryId } = await message('first', 'chat', 'inline-over');
  await waitFor(() => w.mock.resultAttempts.length, 'pending result');
  const path = history('first', w.ledger('first').sessions['#chat'].ref);
  const states = async () => (await checked(request(path))).items.map(item => item.state);
  assert.deepEqual(await states(), ['PENDING_PUBLICATION']);
  w.mock.deliveries.get(deliveryId).revoked = true;
  gate.resolve();
  await waitFor(() => w.ledger('first').deliveries['#' + deliveryId].outbox.status === 'rejected', 'rejected');
  writeFileSync(join(w.root, 'result.json'), JSON.stringify('x'.repeat(262146)));
  const retained = await run('first', 'chat', 'scripted-result');
  assert.equal(retained.outbox.reason, 'RESULT_ATTACHMENT_TOO_LARGE');
  w.mock.faults.beforeResult = ({ runId }) => {
    const record = [...w.mock.deliveries.values()].find(item => item.runId === runId);
    record.revoked = true;
  };
  await run('first', 'chat');
  assert.deepEqual(await states(), ['PUBLISH_FAILED', 'PUBLISH_FAILED', 'PUBLISH_FAILED']);
});

test('history rejects invalid envelopes, foreign runs, wrong correlation, timeout and in-flight authorization changes', async t => {
  const { w, create, request, checked, run, ready, command } = await example(t);
  const original = await create('first');
  await create('second');
  await run('first', 'room');
  const foreign = await run('second', 'room');
  const path = history('first', w.ledger('first').sessions['#room'].ref);
  const faults = w.mock.faults;
  for (const mutate of [
    data => { data.type = 'history.sessions.result'; },
    data => { data.requestId = randomUUID(); },
    data => { data.payload.connectionEpoch = 'wrong'; },
    data => { data.payload.aiclawId = 'second'; },
    data => { data.payload.page.items[0].runId = foreign.runId; },
    data => { data.payload.page.items[0].private = 'PRIVATE-VALUE'; },
    data => { data.payload.page.items[0].state = 'settled'; },
    data => { data.payload.page.nextCursor = 'x'.repeat(4097); },
    data => { data.payload.page.items = null; },
  ]) {
    faults.historyResponse = (data, finish) => { mutate(data); finish(data); };
    const error = await checked(request(path), 502);
    assert.doesNotMatch(JSON.stringify(error), /PRIVATE|settled|runId/);
  }
  faults.historyResponse = (data, finish) => finish(data, 4097);
  await checked(request(path), 502);
  faults.historyResponse = () => {};
  faults.historyTimeout = 50;
  await checked(request(path), 504);
  delete faults.historyTimeout;
  async function pending() {
    const blocked = Promise.withResolvers();
    faults.historyResponse = (data, finish) => blocked.resolve(() => finish(data));
    const response = request(path);
    return { release: await blocked.promise, response };
  }
  const denied = await pending();
  faults.ownerRevoked = true;
  denied.release();
  await checked(denied.response, 404);
  faults.ownerRevoked = false;
  const lost = await pending();
  w.mock.disconnect('first');
  await ready('first', original);
  lost.release();
  await checked(lost.response, 503);
  const revoked = await pending();
  await command('stop', 'first');
  revoked.release();
  await checked(revoked.response, 503);
});

test('managed login requires explicit matching version, with no fallback to the unextended trigger', async t => {
  const { w, command, ready, checked, request } = await example(t);
  w.mock.faults.loginManagementProtocol = 'wrong';
  await command('create', 'first', { name: 'Test', policy: policy() });
  await waitFor(() => w.mock.counters.logins, 'login');
  await delay(300);
  assert.equal(w.mock.counters.auths, 0);
  delete w.mock.faults.loginManagementProtocol;
  await command('rotate', 'first');
  await ready('first');
  const record = w.mock.trigger({ id: 'first', deliveryId: 'forged', resources: { directory: 'forbidden' } });
  const { protocol: ignored, ...payload } = record.input;
  w.mock.send('first', 'aiclaw.trigger', { ...payload, resources: {} });
  await checked(request(history('first')));
  assert.equal(w.mock.counters.acks, 0);
});
test('executor environment and actual probe/GO IPC exclude the negotiated credentials on both paths', async t => {
  const { w, create, host, ready, run } = await example(t);
  await create('first');
  await stop(host);
  const preload = join(w.root, 'audit.mjs');
  writeFileSync(preload, `
    import { ChildProcess } from 'node:child_process';
    import { appendFileSync } from 'node:fs';
    const secrets = new Set([process.env.HOST_SYNTHETIC_SECRET, process.env.OPENAI_API_KEY]);
    const fetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      const response = await fetch(url, options);
      if (response.ok && /\\/(sync|session|tickets)$/.test(url)) {
        const data = await response.clone().json();
        for (const value of [data.ticket, data.accessToken, ...(data.assignments ?? []).map(item => item.secret),
          options.headers.Authorization?.slice(7)]) if (value) secrets.add(value);
      }
      return response;
    };
    function audit(event, value) {
      const text = JSON.stringify(value);
      const leak = [...secrets].some(secret => text.includes(secret));
      appendFileSync(${JSON.stringify(join(w.root, 'audit.jsonl'))}, JSON.stringify({ event, leak, count: secrets.size }) + '\\n');
    }
    const spawn = ChildProcess.prototype.spawn;
    ChildProcess.prototype.spawn = function(options) {
      audit('env', options.envPairs);
      const result = spawn.call(this, options);
      const send = this.send;
      this.send = function(message, ...args) {
        audit(message.type, message);
        return send.call(this, message, ...args);
      };
      return result;
    };
  `);
  const process = w.launch(['serve'], { preload });
  await ready('first');
  await run('first', 'direct');
  await run('first', 'builtin', 'hi', { runtime: 'builtin' });
  await stop(process);
  assert.equal(w.events('audit', 'go').length, 2);
  assert.equal(w.events('audit', 'probe').length, 2);
  assert.equal(w.events('audit', 'env').length, 4);
  assert.ok(w.events('audit').every(item => !item.leak && item.count >= 6));
});

test('Host shrinks the WS envelope to the byte budget and resumes at the first omitted session', async t => {
  const { w, create, host, ready, request, checked, run } = await example(t);
  await create('first');
  await run('first', 'one');
  await stop(host);
  const ledger = w.ledger('first');
  const original = ledger.sessions['#one'];
  for (let i = 1; i < 100; i++) ledger.sessions['#test-' + i] = { ...original, ref: randomUUID() };
  writeFileSync(w.ledgerPath('first'), JSON.stringify(ledger));
  w.launch(['serve']);
  await ready('first');
  const seen = [];
  w.mock.faults.historyResponse = (data, finish) => {
    assert.ok(Buffer.byteLength(JSON.stringify(data)) <= 4096);
    finish(data);
  };
  let cursor = null;
  do {
    const page = await checked(request(history('first') + '?limit=100' + (cursor ? '&cursor=' + cursor : '')));
    assert.ok(page.items.length > 0 && page.items.length < 100);
    seen.push(...page.items.map(item => item.sessionRef));
    cursor = page.nextCursor;
  } while (cursor && seen.length < 101);
  assert.deepEqual(seen, Object.values(ledger.sessions).map(item => item.ref));
  assert.equal(cursor, null);
});
