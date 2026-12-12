import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { fixtureRuntime, waitFor, world } from '../test/host-fixture.mjs';

export const auth = { hostId: 'workstation', hostKey: 'synthetic-host-key', pairCode: 'synthetic-code',
  owner: 'synthetic-owner', user: 'synthetic-user' };
export const protocol = 'aiclaw.mock.management.v1';
export const base = '/api/v2/mock/management/';
export const history = (id, ref) => '/api/v2/aiclaw/' + id + '/history/sessions' + (ref ? '/' + ref + '/records' : '');
export const policy = (runtime = 'direct') => ({
  defaults: { runtime, model: 'small', directory: 'project' },
  allowed: { runtime: ['direct', 'builtin', 'auto', 'questions'], model: ['small'], directory: ['project'] },
});

export async function example(t, options = {}) {
  const w = await world(t, options.limits, { management: auth, questions: true, channels: options.channels, streaming: !!options.channels });
  const direct = w.installCodex('fixture.direct', 'fixture');
  const runtime = { direct: { adapterId: direct.id, frameworkId: 'fixture' },
    builtin: { adapterId: 'aiclaw.oar', frameworkId: 'fixture' }, auto: { frameworkId: 'fixture' },
    questions: { adapterId: 'aiclaw.oar', frameworkId: 'question-fixture' } };
  const catalog = { runtime, model: { small: 'fixture', large: 'large-model' },
    directory: { project: w.root, private: w.root + '/private' } };
  const settings = {
    enabledAdapters: [direct],
    aiclawV2: { ...w.base({ frameworkId: 'fixture', model: 'fixture' }), oarRuntimes: [fixtureRuntime(w.root)] },
    mockHost: { origin: w.mock.origin, hostId: auth.hostId, hostKey: auth.hostKey,
      catalogs: { first: catalog, second: catalog },
      oarRuntimes: [fixtureRuntime(w.root), new URL('../test/question-runtime.mjs', import.meta.url).href] },
  };
  options.prepare?.(w, settings, catalog);
  w.config(w.configPath, settings);
  const request = async (path, token = auth.owner, body, version = protocol) => {
    const response = await fetch(w.mock.origin + path, { method: body ? 'POST' : 'GET',
      headers: { 'X-AIClaw-Management': version, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body) });
    const value = await response.json();
    return { status: response.status, value };
  };
  async function checked(promise, expected = 200) {
    const { status, value } = await promise;
    if (status !== expected) throw Error('Unexpected HTTP ' + status + ' ' + value.error?.code);
    return value;
  }
  const command = (action, id, extra = {}, commandId = 'cmd-' + randomUUID()) =>
    checked(request(base + 'commands', auth.owner, { action, id, commandId, ...extra }));
  const status = () => checked(request(base + 'status'));
  const ready = (id, previous) => waitFor(() => {
    const connection = w.mock.sockets.get(id);
    return connection && connection !== previous && connection.ws.readyState === 1 && connection;
  }, 'instance ' + id);
  const create = async (id, config = policy()) => {
    await command('create', id, { name: id, policy: config });
    return ready(id);
  };
  const message = (id, roomId, text = 'hello', resources = {}) =>
    checked(request(base + 'instances/' + id + '/messages', auth.user, { roomId, text, resources }), 202);
  const run = async (id, ...args) => {
    const { deliveryId } = await message(id, ...args);
    return waitFor(() => {
      const entry = w.ledger(id).deliveries['#' + deliveryId];
      return entry?.outbox?.status && entry;
    }, 'result');
  };
  const host = w.launch(['serve'], { preload: options.preload });
  for (let i = 0; i < 80; i++) {
    const result = await request(base + 'commands', auth.owner, { action: 'bind', id: auth.hostId,
      pairCode: auth.pairCode, commandId: 'bind' });
    if (result.status === 200) return { w, request, checked, command, status, create, ready, message, run, host, settings };
    await delay(50);
  }
  throw Error('Binding failed');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let cleanup;
  try {
    const { create, command, status, run, request, checked, ready } = await example({ after: fn => { cleanup = fn; } });
    const first = await create('first');
    await create('second', policy('builtin'));
    await command('rename', 'first', { name: 'Desk' });
    await command('persona', 'first', { persona: 'Use brief replies' });
    await run('first', 'chat');
    await run('second', 'chat');
    await run('second', 'chat', 'inline-over');
    await command('rotate', 'first');
    await ready('first', first);
    console.log(await status());
    const sessions = await checked(request(history('second')));
    console.log(await checked(request(history('second', sessions.items[0].sessionRef))));
  } finally { await cleanup?.(); }
}
