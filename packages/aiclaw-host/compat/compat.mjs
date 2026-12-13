// Runs from the unpacked lab with an installed CLI. No repository imports.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createMock } from './mock-server.mjs';
import { questions } from './question-client.mjs';
import { cancelProtocol } from './question-rpc.mjs';

const cli = resolve('node_modules/.bin/aiclaw-host');
const echo = { id: 'example.echo', package: '@example/aiclaw-echo', version: '1.0.0', export: 'adapter' };
const fixture = existsSync('subject.json') ? read('subject.json') : { id: 'example.questions', package: 'fixture-questions', version: '1.0.0', export: 'adapter' };
function read(file) { return JSON.parse(readFileSync(file, 'utf8')); }
async function until(check) {
  const end = Date.now() + 15000;
  do {
    const value = await check();
    if (value) return value;
    await delay(25);
  } while (Date.now() < end);
  assert.fail('Host or mock did not reach expected state');
}

async function lab(t, frameworkId, model, enabledAdapters, runtime) {
  const home = mkdtempSync(resolve('sandbox-'));
  const file = join(home, 'config.jsonc');
  const env = { PATH: process.env.PATH, HOME: home, AICHAT_HOME: home };
  const mock = await createMock({ streaming: true, questions: true });
  const instanceSecret = 'synthetic-compat-only';
  mock.addInstance('a', instanceSecret);
  const config = { enabledAdapters, aiclawV2: {
    origin: mock.origin, aiclawId: 'a', instanceSecret, agent: { cwd: home, model, frameworkId, permission: 'full' },
    ...(runtime && { oarRuntimes: [runtime] }),
  } };
  function save() { writeFileSync(file, JSON.stringify(config), { mode: 0o600 }); }
  save();
  let child;
  let done;
  let logs = '';
  async function stop() {
    if (!child) return;
    child.kill();
    const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
    try { assert.equal((await done)[0], 0); }
    finally { clearTimeout(timeout); child = undefined; }
  }
  t.after(async () => {
    try { await stop(); }
    finally { await mock.close(); rmSync(home, { recursive: true, force: true }); }
    assert(!logs.includes(home) && !logs.includes(instanceSecret));
  });
  function command(status, ...args) {
    const result = spawnSync(cli, args, { env, encoding: 'utf8', timeout: 15000 });
    logs += result.stdout + result.stderr;
    assert.equal(result.status, status, args[0]);
    return result.stdout;
  }
  const discover = () => JSON.parse(command(0, 'discover')).filter(item => item.ready);
  async function start() {
    const previous = mock.sockets.get('a');
    child = spawn(cli, ['start'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    done = once(child, 'exit');
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { logs += chunk; });
    await until(() => mock.sockets.get('a') && mock.sockets.get('a') !== previous);
  }
  async function send(text, roomId = text, media) {
    const record = mock.trigger({ deliveryId: randomUUID(), roomId, text, media });
    await until(() => record.runId);
    const token = mock.interactions.reader(record);
    const request = submission => questions(mock.origin, record.runId, token, submission);
    const cancel = (version = cancelProtocol) => fetch(mock.origin + '/api/v2/mock/runs/' + record.runId + '/cancel', {
      method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json', 'X-AIClaw-Run-Cancel': version }, body: '{}',
    });
    return { record, request, cancel, final: () => until(() => record.final) };
  }
  return { home, file, mock, config, save, discover, command, start, stop, send };
}

test('installed author package: opt-in, lock, real delivery and no implicit context reset', async t => {
  const { adapter } = await import(echo.package);
  assert.equal(adapter.spiVersion, 1);
  assert.equal(typeof (await import('@aiclaw/host')).Host, 'function');
  await assert.rejects(import('@aiclaw/host/dist/oar.js'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
  const w = await lab(t, 'echo', 'echo', []);
  assert.deepEqual(w.discover(), []);
  w.config.enabledAdapters = [{ ...echo, version: '2.0.0' }];
  w.save();
  assert.deepEqual(w.discover(), []);
  w.config.enabledAdapters = [echo];
  w.save();
  const [found] = w.discover();
  assert.equal(found.pin.id, echo.id);
  assert.deepEqual(found.ready.capabilities, ['textDelta']);
  w.command(1, 'configure', '--non-interactive');
  w.command(0, 'configure', '--adapter', echo.id);
  assert.deepEqual(read(w.file).agentDefaults.echo, found.address);
  await w.start();
  const run = await w.send('hello', 'same');
  assert.equal((await run.final()).text, 'hello');
  assert.equal((await (await w.send('again', 'same')).final()).text, 'again');
  assert.equal(w.mock.counters.replies, 2);
  await w.stop();
  await w.start();
  assert.equal((await (await w.send('lost', 'same')).final()).failureCode, 'LOCAL_EXECUTION_UNAVAILABLE');
  assert.equal((await (await w.send('new')).final()).text, 'new');
});

// A real author can supply a deterministic text vector independently of
// the stateful fixture's fault-injection and audit conventions.
if (existsSync('smoke.json')) test('external author text vector', async t => {
  const { pin, frameworkId, model, text, expected, capabilities } = read('smoke.json');
  const w = await lab(t, frameworkId, model, [pin]);
  const found = w.discover().find(item => item.pin.id === pin.id);
  assert.deepEqual(found.ready.capabilities.toSorted(), capabilities.toSorted());
  w.command(0, 'configure', '--adapter', pin.id);
  await w.start();
  const { record, final } = await w.send(text, 'external');
  w.mock.trigger({ deliveryId: record.input.deliveryId });
  const result = await final();
  assert.equal(result.pointer.state, 'COMPLETED');
  assert.equal(result.text, expected);
  assert.equal(w.mock.counters.replies, 1);
});

for (const path of ['direct', 'oar']) {
  for (const mode of ['same_run', 'next_message', 'unverified']) {
    test(path + ' shared SPI contract / ' + mode, async t => {
      const direct = path === 'direct';
      const id = direct ? fixture.id : 'aiclaw.oar';
      const w = await lab(t, direct ? mode : 'question-fixture', 'fixture', direct ? [fixture] : [],
        direct ? undefined : new URL('./question-runtime.mjs?mode=' + mode, import.meta.url).href);
      const audit = () => readFileSync(join(w.home, path + '.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
      const events = name => audit().filter(row => row.event === name);
      const enabled = mode !== 'unverified';
      Object.assign(w.config.aiclawV2, { mockRunPreview: enabled, mockQuestions: enabled, mockRunCancel: enabled });
      w.config.aiclawV2.agent.adapterId = id;
      w.save();
      if (direct) assert.equal((await import(fixture.package)).adapter.spiVersion, 1);
      const [found] = w.discover();
      assert.equal(found.pin.id, id);
      assert.equal(found.pin.version, direct ? fixture.version : '0.147.0');
      assert.equal(found.ready.questionMode, mode);
      const has = cap => found.ready.capabilities.includes(cap);
      assert(has('resume') && has('tools') && !has('images') && !has('social'));
      assert.equal(has('questions'), mode === 'same_run');
      assert(!existsSync(join(w.home, path + '.jsonl')));
      w.command(0, 'configure', '--non-interactive');
      await w.start();
      const picture = await w.send('image', 'image', { bytes: Buffer.from('synthetic') });
      assert.equal((await picture.final()).failureCode, 'LOCAL_EXECUTION_UNAVAILABLE');
      assert.equal(w.mock.counters.downloads, 0);
      assert(!existsSync(join(w.home, path + '.jsonl')));
      if (!enabled) {
        const run = await w.send('plain');
        assert.equal((await run.final()).text, '去哪里？');
        assert.equal((await run.cancel()).status, 409);
        assert.equal(w.mock.previews.stats.received, 0);
        assert(!w.mock.frames.some(frame => frame.type.startsWith('mock.questions.')));
        return;
      }
      if (mode === 'next_message') {
        const first = await w.send('next', 'shared');
        assert.match((await first.final()).text, /请发送一条新消息/);
        const second = await w.send('coast', 'shared');
        assert.notEqual(first.record.runId, second.record.runId);
        assert.equal((await second.final()).text, '海岸行程');
        assert.equal(events('write').length, 0);
      } else {
        const run = await w.send('route', 'shared');
        const card = await until(async () => (await (await run.request()).json()).cards?.[0]);
        const preview = await until(() => {
          const { events } = w.mock.previews.read(run.record);
          return events?.length === 2 && events;
        });
        assert.deepEqual(preview.map(e => [e.seq, e.kind, e.phase]), [[1, 'tool', 'start'], [2, 'tool', 'end']]);
        const reply = { action: 'answer', interactionId: card.interactionId,
          answer: { kind: 'answered', values: { route: { selected: ['1'] } } } };
        assert.equal((await run.request(reply)).status, 202);
        assert.equal((await run.final()).text, '园林行程');
        assert.equal((await run.request(reply)).status, 409);
        assert.deepEqual(audit().map(row => row.event), ['open', 'prompt', 'tool', 'ask', 'write', 'consumed', 'turn_ended', 'close']);
        await w.stop();
        await w.start();
        const hold = join(w.home, 'hold-end');
        writeFileSync(hold, '');
        const active = await w.send('running', 'shared');
        await until(() => events('prompt').length === 2);
        assert.equal((await active.cancel('wrong')).status, 400);
        for (let i = 0; i < 2; i++) assert.equal((await active.cancel()).status, 202);
        await until(() => events('cancel').length === 1);
        assert(!active.record.final);
        assert.deepEqual(events('turn_ended').map(row => row.kind), ['completed']);
        rmSync(hold);
        assert.equal((await active.final()).pointer.state, 'CANCELLED');
        assert.equal(events('turn_ended').at(-1).kind, 'aborted');
        assert.equal(events('cancel').length, 1);
      }
      assert.deepEqual(events('open').map(row => row.target), ['create', 'resume']);
      assert.equal(new Set(audit().map(row => row.nativeRef)).size, 1);
      assert.equal(events('prompt').length, 2);
      assert.equal(events('close').length, 2);
      if (mode === 'same_run') {
        const failed = await w.send('approval');
        assert.equal((await failed.final()).failureCode, 'FULL_ACCESS_REQUIRED');
        assert.equal(w.mock.counters.replies, 1);
      }
    });
  }
}

test('incompatible SPI major and missing named export stay unavailable', async t => {
  const w = await lab(t, 'same_run', 'fixture', [{ ...fixture, id: 'negative', package: 'negative' }]);
  const root = join(w.home, 'node_modules/negative');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'negative', version: fixture.version,
    type: 'module', exports: './index.js' }));
  for (const code of ['export default base', 'export const adapter = { ...base, id: "negative", spiVersion: 2 }']) {
    writeFileSync(join(root, 'index.js'), 'import { adapter as base } from "fixture-questions";\n' +
      code);
    assert.deepEqual(w.discover(), []);
    w.command(1, 'configure', '--adapter', 'negative');
  }
});

test('uninstall leaves a stale default unavailable until explicitly repaired', {
  skip: process.env.CHECK_UNINSTALL !== '1',
}, async t => {
  const w = await lab(t, 'echo', 'echo', [echo]);
  w.command(0, 'configure', '--adapter', echo.id);
  const before = read(w.file);
  assert.equal(read('package.json').dependencies[echo.package], 'file:../author/example-aiclaw-echo-1.0.0.tgz');
  const remove = spawnSync('pnpm', ['remove', echo.package], {
    env: { ...process.env, NODE_OPTIONS: '--require=' + resolve('../offline.cjs') }, timeout: 60000,
  });
  assert.equal(remove.status, 0);
  assert(!existsSync('node_modules/' + echo.package));
  assert.deepEqual(w.discover(), []);
  w.command(1, 'configure', '--non-interactive');
  assert.deepEqual(read(w.file), before);
  await w.start();
  const missing = await w.send('uninstalled');
  assert.equal((await missing.final()).failureCode, 'LOCAL_EXECUTION_UNAVAILABLE');
  assert.equal(w.mock.counters.replies, 0);
});
