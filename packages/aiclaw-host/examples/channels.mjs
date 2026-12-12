import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auth, example, policy } from './management.mjs';
import { waitFor } from '../test/host-fixture.mjs';
import { questions } from './question-client.mjs';

export const protocol = 'aiclaw.mock.channels.v1';
export const groupProtocol = 'aiclaw.mock.groups.v1';
const server = 'synthetic-server';
const users = { alice: 'synthetic-alice', bob: 'synthetic-bob', carol: 'synthetic-carol' };
const rooms = ['first', 'second'].flatMap(id => [
  { id, roomId: 'dm', kind: 'private', members: ['alice'] },
  { id, roomId: 'team', kind: 'group', admin: 'alice', admitted: true, members: Object.keys(users) },
  { id, roomId: 'closed', kind: 'group', admin: 'alice', admitted: false, members: Object.keys(users) },
]);
export const resources = (runtime, directory = 'project', model = 'small') => ({ runtime, directory, model });
export function selection() {
  const result = policy();
  result.allowed.runtime.push('echo', 'standalone');
  result.allowed.model.push('large', 'echo');
  result.allowed.directory.push('private');
  return result;
}
export async function channelExample(t, { preset = true, images = false, social = false, preload, prepare } = {}) {
  const setup = await example(t, {
    preload, channels: { users, rooms, server, images, social },
    prepare(w, settings, catalog) {
      mkdirSync(join(w.root, 'private'));
      const dir = join(w.root, 'node_modules', 'fixture-questions');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module', name: 'fixture-questions',
        version: '1.0.0', exports: './index.js' }));
      copyFileSync(new URL('../test/question-direct.mjs', import.meta.url), join(dir, 'index.js'));
      settings.enabledAdapters.push(w.installEcho(),
        { id: 'example.questions', package: 'fixture-questions', version: '1.0.0' });
      prepare?.(w, settings, catalog);
      settings.mockHost.channels = true;
      settings.mockHost.groups = true;
      catalog.model.echo = 'echo';
      catalog.runtime.echo = { adapterId: 'example.echo', frameworkId: 'echo' };
      catalog.runtime.standalone = { adapterId: 'example.questions', frameworkId: 'same_run' };
    },
  });
  const { w, checked } = setup;
  async function group(actor, action, data, commandId = 'op-' + randomUUID(), version = groupProtocol) {
    const token = actor === 'server' ? server : actor === 'owner' ? auth.owner : users[actor] ?? actor;
    const response = await fetch(w.mock.origin + '/api/v2/mock/groups', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token,
        'X-AIClaw-Groups': version }, body: JSON.stringify({ action, commandId, ...data }),
    });
    return { status: response.status, value: await response.json() };
  }
  async function create(id, policy) {
    const connection = await setup.create(id, policy);
    if (preset) {
      await checked(group('server', 'switch', { enabled: true }));
      await checked(group('owner', 'preset', { id, rooms: ['team'] }));
    }
    return connection;
  }
  function client(roomId = 'dm', channelId = 'main', actor = 'alice', id = 'first') {
    const call = async (action, data = {}, commandId = 'op-' + randomUUID(), version = protocol) => {
      const response = await fetch(w.mock.origin + '/api/v2/mock/channels/' + id, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (users[actor] ?? actor),
          'X-AIClaw-Channels': version, 'X-AIClaw-Groups': groupProtocol,
          ...(images && { 'X-AIClaw-Images': 'aiclaw.mock.images.v1' }) },
        body: JSON.stringify({ roomId, channelId, action, ...(action !== 'read' && { commandId }), ...data }),
      });
      return { status: response.status, value: await response.json() };
    };
    const read = () => checked(call('read'));
    const stamp = async () => {
      const { state: { generation, revision } } = await read();
      return { generation, revision };
    };
    const configure = async (runtime, directory, model) => checked(call('configure',
      { ...await stamp(), resources: resources(runtime, directory, model) }));
    const message = async text => {
      const result = await checked(call('message', { ...await stamp(), text, ...(roomId !== 'dm' && { mentions: [id] }) }), 202);
      const record = w.mock.deliveries.get(result.deliveryId);
      await waitFor(() => record.runId, 'run grant');
      return { ...result, record };
    };
    const create = members => checked(call('create', { members }), 201);
    const reset = async () => checked(call('reset', await stamp()));
    return { call, read, stamp, configure, create, message, reset };
  }
  async function card(record) {
    const token = w.mock.interactions.reader(record);
    const send = (submission, as = token) => questions(w.mock.origin, record.runId, as, submission);
    await waitFor(() => w.ledger(record.input.targetAiclawId).deliveries['#' + record.input.deliveryId]?.phase ===
      'waiting_input', 'question');
    const { cards: [{ interactionId }] } = await (await send()).json();
    const answer = { action: 'answer', interactionId,
      answer: { kind: 'answered', values: { route: { selected: ['1'] } } } };
    return { send, answer };
  }
  const finish = ({ record }) => waitFor(() => record.final, 'published');
  return { ...setup, group, create, client, card, finish };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let cleanup;
  try {
    const { create, client, card, finish } = await channelExample({ after: fn => { cleanup = fn; } });
    await create('first', selection());
    const main = client();
    const plan = client('team', 'plan');
    const bob = client('team', 'plan', 'bob');
    await plan.create(['alice', 'bob']);
    await bob.configure('standalone');
    await main.configure('questions');
    const runs = await Promise.all([main.message('route'), plan.message('route')]);
    for (const { record, warning } of runs) {
      const { send, answer } = await card(record);
      console.log(record.runId, warning ?? '', (await send(answer)).status);
    }
    await Promise.all(runs.map(finish));
    await finish(await bob.message('plain'));
    await plan.reset();
    await bob.configure('builtin', 'private');
    await finish(await plan.message('New context'));
    console.log(JSON.stringify(await plan.read(), null, 2));
  } finally { await cleanup?.(); }
}
