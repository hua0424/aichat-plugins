import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import test from 'node:test';
import { createMock } from './mock-server.mjs';

const cli = new URL('../dist/cli.js', import.meta.url).pathname;
const pin = (id, pkg = id) => ({ id, package: pkg, version: '1.0.0', export: 'adapter' });
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const sha = value => createHash('sha256').update(value).digest('hex');
const secret = 'fixture-instance-secret-not-for-executors';
const fixtureRuntime = root => {
  const url = new URL('./fake-runtime.mjs', import.meta.url);
  url.searchParams.set('audit', root);
  return url.href;
};
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRxoAAAAASUVORK5CYII=', 'base64');
async function waitFor(check, label) {
  const until = Date.now() + 12_000;
  do {
    const result = check();
    if (result) return result;
    await delay(20);
  } while (Date.now() < until);
  assert.fail(`timed out: ${label}`);
}

async function world(t) {
  const root = mkdtempSync(join(tmpdir(), 'aiclaw-host-'));
  const configPath = join(root, 'config.jsonc');
  let clock = Date.now();
  const mock = await createMock({ now: () => clock });
  mock.addInstance('a', secret);
  mock.addInstance('b', 'fixture-b');
  const children = new Set();
  t.after(async () => {
    await Promise.all([...children].map(child => { const exit = once(child, 'exit'); child.kill('SIGKILL'); return exit; }));
    await mock.close();
    rmSync(root, { recursive: true, force: true });
  });
  function config(path, settings) { writeFileSync(path, '// local config\n' + JSON.stringify(settings)); }
  function launch(args, { path = configPath, tty = false, preload } = {}) {
    const command = tty ? '/usr/bin/script' : process.execPath;
    const childArgs = [...args, '--config', path];
    const nodeArgs = [cli, ...childArgs];
    const child = spawn(command, tty ? ['-qec', [process.execPath, ...nodeArgs].map(arg => JSON.stringify(arg)).join(' '), '/dev/null'] : nodeArgs, {
      env: { PATH: root, HOME: root, LANG: 'C.UTF-8', AICHAT_HOME: root, HOST_SYNTHETIC_SECRET: secret, OPENAI_API_KEY: 'fixture-key',
        ...(preload ? { NODE_OPTIONS: '--import=' + pathToFileURL(preload).href } : {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const done = once(child, 'exit');
    children.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.once('exit', () => children.delete(child));
    return { child, done, output: () => stdout, error: () => stderr };
  }
  function start({ path = configPath, id = 'a', selector, preload } = {}) {
    const previous = mock.sockets.get(id);
    const proc = launch(selector ? ['start', '--instance', selector] : ['start'], { path, preload });
    return { ...proc, ready: () => waitFor(() => mock.sockets.get(id) !== previous && mock.sockets.get(id),
      `ready ${id}: ${proc.error()}`) };
  }
  function settings(path) {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^\/\/.*\n/, ''));
  }
  const ledgerPath = (id = 'a') => join(root, 'v2', sha(JSON.stringify([mock.origin, id])), 'ledger.json');
  function ledger(id = 'a') {
    const path = ledgerPath(id);
    return existsSync(path) ? read(path) : { deliveries: {}, sessions: {} };
  }
  function installEcho() {
    const dir = join(root, 'node_modules', '@example', 'aiclaw-echo');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@example/aiclaw-echo', version: '1.0.0', type: 'module', exports: { import: './index.js' } }));
    writeFileSync(join(dir, 'index.js'), `
      import { adapter as echo } from ${JSON.stringify(import.meta.resolve('@example/aiclaw-echo'))};
      import { appendFileSync, existsSync } from 'node:fs';
      import { setTimeout as delay } from 'node:timers/promises';
      import { join } from 'node:path';
      appendFileSync(${JSON.stringify(join(root, 'echo.jsonl'))},
        JSON.stringify({ event: 'import', env: Object.keys(process.env) }) + '\\n');
      function log(cwd, event, data = {}) {
        appendFileSync(join(cwd, 'echo.jsonl'), JSON.stringify({ event, ...data }) + '\\n');
      }
      export const adapter = { ...echo,
        async probe(config) { log(config.cwd, 'probe', { env: Object.keys(process.env), config }); return echo.probe(config); },
        async open(config, ready, target) {
          log(config.cwd, 'open', { env: Object.keys(process.env), config, ready, target, pid: process.pid });
          const session = await echo.open(config, ready, target);
          return { ...session,
            async run(key, input, emit) {
              log(config.cwd, 'prompt', { key, input, pid: process.pid });
              while (input.text === 'hold' && !existsSync(join(config.cwd, 'release'))) await delay(20);
              return session.run(key, input, emit);
            },
            async close() { await session.close(); log(config.cwd, 'close'); },
          };
        },
      };
    `);
    return pin('example.echo', '@example/aiclaw-echo');
  }
  function installCodex(id) {
    const dir = join(root, 'node_modules', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({name: id, version: '1.0.0', type: 'module', exports: { import: './index.js' }}));
    writeFileSync(join(dir, 'index.js'), `
      import { appendFileSync, existsSync } from 'node:fs';
      import { setTimeout as delay } from 'node:timers/promises';
      import { join } from 'node:path';
      export const adapter = {
        spiVersion: 1, id: ${JSON.stringify(id)}, frameworks: [{ id: 'codex', capabilities: ['resume'] }],
        async probe(config) {
          const gate = join(config.cwd, 'probe-gate');
          if (existsSync(gate)) {
            appendFileSync(join(config.cwd, ${JSON.stringify(id + '.jsonl')}),
              JSON.stringify({ event: 'probe-gated', persona: config.persona }) + '\\n');
            while (existsSync(gate)) await delay(20);
          }
          if (config.model !== 'fixture') return { ok: false };
          return { ok: true, nativeVersion: 'test-1', installationId: 'test-pin', capabilities: ['resume'] };
        },
        async open(config, ready, target) {
          const nativeRef = target.nativeRef ?? 'fake-context';
          const log = (event, extra) => appendFileSync(join(config.cwd, ${JSON.stringify(id + '.jsonl')}),
            JSON.stringify({ event, ...extra }) + '\\n');
          log('open', { target: target.kind, persona: config.persona });
          return { nativeRef, capabilities: ['resume'],
            async run(key, input) {
              log('prompt', { key, input });
              return { kind: 'completed', text: input.text, evidence: { ref: JSON.stringify([key.executionId, key.attempt]) } };
            },
            async close() { log('close'); },
            async cancel() { return 'not_active'; },
          };
        },
      };
    `);
    return pin(id);
  }
  function events(type, event) {
    const file = join(root, type + '.jsonl');
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse).filter(line => !event || line.event === event);
  }
  return {
    root, configPath, config, mock, launch, start, settings, ledger, ledgerPath, installEcho, installCodex, events,
    now: () => clock,
    tick: ms => { clock += ms; },
    base: agent => ({ origin: mock.origin, aiclawId: 'a', instanceSecret: secret,
      agent: { cwd: root, permission: 'full', ...agent } }),
    waitDelivery: (id, predicate) => waitFor(() => {
      const entry = ledger().deliveries['#' + id];
      return entry && predicate(entry) && entry;
    }, id),
  };
}

for (const path of ['echo', 'oar']) {
  test(`${path} normal CLI: receipt, reconnect, idempotent outbox, restart and IPC`, async t => {
    const w = await world(t);
    const isEcho = path === 'echo';
    const settings = { aiclawV2: w.base(isEcho
      ? { adapterId: 'example.echo', frameworkId: 'echo', model: 'echo' }
      : { adapterId: 'aiclaw.oar', frameworkId: 'fixture', model: 'fixture' }) };
    if (isEcho) settings.enabledAdapters = [w.installEcho()];
    else settings.aiclawV2.oarRuntimes = [fixtureRuntime(w.root)];
    w.config(w.configPath, settings);
    const host = w.start();
    const epoch = (await host.ready()).epoch;
    const duplicateHost = w.start();
    assert.equal((await duplicateHost.done)[0], 1);
    const { mock } = w;
    mock.faults.dropAck = 1;
    mock.trigger({ deliveryId: 'no-grant', roomId: 'unused' });
    await waitFor(() => mock.counters.receiptQueries >= 1, 'lost ACK query');
    assert.equal(w.events(path, 'prompt').length, 0);
    assert.equal(mock.counters.grants, 0);
    await w.waitDelivery('no-grant', entry => entry.notFound);
    const queries = mock.counters.receiptQueries;
    mock.trigger({ deliveryId: 'no-grant' });
    await w.waitDelivery('no-grant', entry => entry.copies === 2);
    assert.equal(mock.counters.acks, 1);
    assert.equal(mock.counters.receiptQueries, queries);

    mock.trigger({ deliveryId: 'late' });
    w.tick(60_001);
    await waitFor(() => mock.counters.acks >= 2, 'late ACK');
    assert.equal(mock.deliveries.get('late').runId, undefined);
    mock.faults.dropReceipt = 1;
    mock.faults.dropResult = 1;
    const record = mock.trigger({ deliveryId: 'exact' });
    w.tick(60_000);
    mock.trigger({ deliveryId: 'exact' });
    await waitFor(() => record.runId, 'exact boundary grant').catch(error => {
      console.log({ frames: mock.frames, counters: mock.counters, deadline: record.deadline, now: w.now() });
      throw error;
    });
    assert.equal(w.events(path, 'prompt').length, 0);
    mock.disconnect('a');
    await waitFor(() => mock.sockets.get('a').epoch !== epoch, 'new ready socket');
    await waitFor(() => record.final, 'first result accepted');
    assert.equal(record.final.text, 'hello');
    assert.equal(mock.counters.replies, 1);
    assert.equal(w.events(path, 'prompt').length, 1);
    assert.equal(w.events(path, 'close').length, isEcho ? 0 : 1);
    const bound = w.ledger().deliveries['#exact'];
    assert.equal(bound.runId, record.runId);
    assert.equal(bound.profileVersion, '1');
    assert.equal(bound.copies, 2);
    assert.equal(bound.outbox.status, undefined);
    assert.equal(w.events(path, 'open').length, 1);
    assert.ok(w.events(path, 'import').length >= 2);
    assert.ok(w.events(path, 'probe').length >= 2);
    for (const row of w.events(path)) {
      assert.ok(!JSON.stringify(row).includes(secret));
      assert.ok(!row.env?.includes('OPENAI_API_KEY'));
      assert.ok(!row.env?.includes('HOST_SYNTHETIC_SECRET'));
      assert.ok(!row.env?.includes('AICHAT_HOME'));
    }
    host.child.kill('SIGKILL');
    await host.done;
    if (isEcho) await waitFor(() => w.events(path, 'close').length === 1, 'private IPC closed with Host');
    const restarted = w.start();
    await restarted.ready();
    await w.waitDelivery('exact', entry => entry.outbox?.status === 'confirmed');
    assert.ok(mock.counters.resultPosts >= 2);
    assert.equal(mock.counters.replies, 1);
    assert.equal(w.events(path, 'prompt').length, 1);
    const snapshot = await mock.query('a', 'run.query', { runId: record.runId });
    assert.equal(snapshot.result.body.text, 'hello');
    const history = await mock.query('a', 'history.sessions.query', { limit: 1 });
    assert.equal(history.items.length, 1);
    assert.ok(!JSON.stringify(history).includes(w.root));
    console.log(`evidence ${path}: ${record.input.deliveryId}/${record.runId} prompts=1 closes=1 replies=1 resultPosts=${mock.counters.resultPosts}`);
  });
}

test('OAR: crash after prompt and unknown termination keep their execution slots', async t => {
  const w = await world(t);
  const settings = { aiclawV2: w.base({ adapterId: 'aiclaw.oar', frameworkId: 'fixture', model: 'fixture' }) };
  settings.aiclawV2.oarRuntimes = [fixtureRuntime(w.root)];
  w.config(w.configPath, settings);
  const host = w.start();
  await host.ready();
  const first = w.mock.trigger({ deliveryId: 'crash', text: 'hold' });
  await waitFor(() => w.events('oar', 'prompt').length === 1, 'first prompt');
  assert.equal(w.ledger().deliveries['#crash'].runId, first.runId);
  assert.ok(w.ledger().deliveries['#crash'].key.executionId);
  assert.ok(w.ledger().deliveries['#crash'].executor.start);
  host.child.kill('SIGKILL');
  await host.done;
  await w.start().ready();
  const snapshot = await w.mock.query('a', 'run.query', { runId: first.runId });
  assert.equal(snapshot.state, 'UNKNOWN_AFTER_RESTART');
  w.mock.trigger({ deliveryId: 'busy' });
  const busy = await w.waitDelivery('busy', entry => entry.outbox?.status === 'confirmed');
  assert.equal(busy.outbox.payload.failureCode, 'RUN_BUSY');
  w.mock.trigger({ deliveryId: 'unknown', roomId: 'two', text: 'unknown' });
  await w.waitDelivery('unknown', entry => entry.phase === 'recovering');
  assert.equal(w.events('oar', 'prompt').length, 2);
  assert.equal(w.events('oar', 'close').length, 1);
  assert.equal(w.mock.counters.replies, 0);
  console.log('evidence crash/unknown: prompts=2 closes=1 replies=0, both slots retained');
});

test('OAR: profile floor, authorized input bytes, integrity, and revoke', async t => {
  const w = await world(t);
  const settings = { aiclawV2: w.base({ adapterId: 'aiclaw.oar', frameworkId: 'fixture', model: 'fixture' }) };
  settings.aiclawV2.oarRuntimes = [fixtureRuntime(w.root)];
  w.config(w.configPath, settings);
  const host = w.start();
  await host.ready();
  const { mock } = w;
  const high = '9007199254740994';
  mock.trigger({ deliveryId: 'profile', configVersion: high });
  await w.waitDelivery('profile', entry => !!entry.runId);
  assert.equal(w.events('oar', 'prompt').length, 0);
  mock.instances.get('a').configVersion = high;
  mock.send('a', 'aiclaw.config.updated', { aiclawId: 'a', configVersion: high });
  await w.waitDelivery('profile', entry => entry.outbox?.status === 'confirmed');
  assert.equal(w.ledger().deliveries['#profile'].profileVersion, high);

  mock.faults.dropAttachment = 1;
  mock.trigger({ deliveryId: 'picture', roomId: 'picture', configVersion: high, media: { bytes: png } });
  await w.waitDelivery('picture', entry => entry.outbox?.status === 'confirmed');
  const [image] = w.events('oar', 'prompt').at(-1).images;
  assert.equal(image.bytes, png.toString('hex'));
  assert.deepEqual(mock.attachmentReads.filter(item => item.deliveryId === 'picture').map(item => item.range),
    [undefined, 'bytes=2-']);
  assert.equal(existsSync(image.path), false);
  mock.trigger({ deliveryId: 'corrupt', roomId: 'bad', configVersion: high, media: { bytes: png, hash: '0'.repeat(64) } });
  const corrupt = await w.waitDelivery('corrupt', entry => entry.outbox?.status === 'confirmed');
  assert.equal(corrupt.outbox.payload.state, 'FAILED');
  mock.faults.attachmentLengthDelta = 1;
  mock.trigger({ deliveryId: 'wrong-length', roomId: 'length', configVersion: high, media: { bytes: png } });
  const length = await w.waitDelivery('wrong-length', entry => entry.outbox?.status === 'confirmed');
  assert.equal(length.outbox.payload.state, 'FAILED');
  delete mock.faults.attachmentLengthDelta;
  const oversized = mock.deliveries.get('picture').input;
  mock.send('a', 'aiclaw.trigger', { ...oversized, deliveryId: 'oversized-input',
    message: { ...oversized.message, body: { ...oversized.message.body, byteSize: 52_428_801 } } });
  await mock.query('a', 'history.sessions.query', { limit: 1 });
  assert.equal(w.ledger().deliveries['#oversized-input'], undefined);
  assert.ok(!mock.frames.some(frame => frame.deliveryId === 'oversized-input'));
  assert.equal(w.events('oar', 'prompt').length, 2);

  const login = async (aiclawId, instanceSecret) => (await (await fetch(mock.origin + '/api/v2/plugin/session', {
    method: 'POST', body: JSON.stringify({ aiclawId, instanceSecret }),
  })).json()).accessToken;
  const aToken = await login('a', secret);
  const bToken = await login('b', 'fixture-b');
  const headers = token => ({ Authorization: 'Bearer ' + token });
  const asset = mock.origin + '/api/v2/plugin/deliveries/picture/attachments/attachment-picture/content';
  assert.equal((await fetch(asset, { headers: headers(bToken) })).status, 404);
  const partial = await fetch(asset, { headers: { ...headers(aToken), Range: 'bytes=-2' } });
  assert.equal(partial.status, 206);
  assert.equal(Buffer.from(await partial.arrayBuffer()).toString('hex'), png.subarray(-2).toString('hex'));
  mock.deliveries.get('picture').revoked = true;
  assert.equal((await fetch(asset, { headers: headers(aToken), method: 'HEAD' })).status, 404);
  mock.revoke('a');
  assert.equal((await fetch(asset, { headers: headers(aToken) })).status, 401);
  assert.equal((await host.done)[0], 1);
  assert.match(host.error(), /AIClaw Host ws - SESSION_REVOKED/);
});

test('dual Codex: discovery, no stdin in unattended mode, saved choice and original version lock', async t => {
  const w = await world(t);
  const a = w.installCodex('fake.codex-a');
  const b = w.installCodex('fake.codex-b');
  const settings = { enabledAdapters: [a, b], aiclawV2: w.base({ frameworkId: 'codex', model: 'fixture' }), unrelated: true };
  w.config(w.configPath, settings);
  const discovering = w.launch(['discover']);
  assert.equal((await discovering.done)[0], 0);
  const discovered = JSON.parse(discovering.output()).filter(row => row.ready);
  assert.deepEqual(discovered.map(row => row.address.adapterId), [a.id, b.id]);
  const unattended = w.launch(['configure', '--non-interactive']);
  assert.equal((await unattended.done)[0], 1);
  assert.equal(w.settings(w.configPath).agentDefaults, undefined);
  w.config(w.configPath, { ...settings, enabledAdapters: [a] });
  const only = w.launch(['configure'], { tty: true });
  assert.equal((await only.done)[0], 0, only.error());
  assert.equal(w.settings(w.configPath).agentDefaults.codex.adapterId, a.id);
  w.config(w.configPath, { ...w.settings(w.configPath), enabledAdapters: [a, b] });

  await w.start().ready();
  w.mock.trigger({ deliveryId: 'default-a' });
  await w.waitDelivery('default-a', entry => entry.outbox?.status === 'confirmed');
  const change = w.launch(['configure', '--adapter', b.id]);
  assert.equal((await change.done)[0], 0, change.error());
  assert.equal(w.settings(w.configPath).unrelated, true);
  w.mock.trigger({ deliveryId: 'default-b', roomId: 'new' });
  await w.waitDelivery('default-b', entry => entry.outbox?.status === 'confirmed');
  w.mock.trigger({ deliveryId: 'locked-a' });
  await w.waitDelivery('locked-a', entry => entry.outbox?.status === 'confirmed');
  assert.deepEqual(w.events(a.id, 'open').map(row => row.target), ['create', 'resume']);
  assert.equal(w.events(b.id, 'prompt').length, 1);
  const saved = w.settings(w.configPath);
  w.config(w.configPath, { ...saved, aiclawV2: { ...saved.aiclawV2, agent: { ...saved.aiclawV2.agent, adapterId: a.id } } });
  w.mock.trigger({ deliveryId: 'explicit-a', roomId: 'explicit' });
  await w.waitDelivery('explicit-a', entry => entry.outbox?.status === 'confirmed');
  const packageDir = join(w.root, 'node_modules', b.package);
  renameSync(packageDir, packageDir + '.offline');
  w.config(w.configPath, saved);
  w.mock.trigger({ deliveryId: 'missing-default', roomId: 'missing' });
  const missing = await w.waitDelivery('missing-default', entry => entry.outbox?.status === 'confirmed');
  assert.equal(missing.outbox.payload.state, 'FAILED');
  assert.equal(w.events(a.id, 'prompt').length, 3);
  assert.equal(w.events(b.id, 'prompt').length, 1);
  const packageA = join(w.root, 'node_modules', a.package, 'package.json');
  const metadata = read(packageA);
  writeFileSync(packageA, JSON.stringify({ ...metadata, version: '2.0.0' }));
  w.config(w.configPath, { ...saved, enabledAdapters: [{ ...a, version: '2.0.0' }, b] });
  w.mock.trigger({ deliveryId: 'locked-unavailable' });
  const unavailable = await w.waitDelivery('locked-unavailable', entry => entry.outbox?.status === 'confirmed');
  assert.equal(unavailable.outbox.payload.state, 'FAILED');
  assert.equal(w.events(a.id, 'prompt').length, 3);
});

test('identity mismatch and unsolicited receipt cannot launch echo', async t => {
  const w = await world(t);
  w.config(w.configPath, { enabledAdapters: [w.installEcho()],
    aiclawV2: w.base({ adapterId: 'example.echo', frameworkId: 'echo', model: 'echo' }) });
  w.mock.faults.wrongProfile = true;
  const wrong = w.start();
  assert.equal((await wrong.done)[0], 1);
  assert.match(wrong.error(), /AIClaw Host profile - Profile identity mismatch/);
  assert.doesNotMatch(wrong.error(), /bad-profile-private-value|fixture-instance-secret|fixture-key/);
  assert.equal(w.mock.counters.connections, 0);
  w.mock.faults.wrongProfile = false;
  w.mock.faults.wrongReady = true;
  const wrongReady = w.start();
  assert.equal((await wrongReady.done)[0], 1);
  assert.match(wrongReady.error(), /AIClaw Host ws.ready - Ready identity mismatch/);
  assert.doesNotMatch(wrongReady.error(), /bad-ready-private-value|fixture-instance-secret|fixture-key/);
  assert.deepEqual(w.mock.frames.map(frame => frame.type), ['ws.auth']);
  assert.equal(w.mock.counters.acks, 0);
  w.mock.faults.wrongReady = false;
  await w.start().ready();
  w.mock.faults.dropAck = 1;
  w.mock.trigger({ deliveryId: 'unsolicited' });
  await waitFor(() => w.mock.counters.acks === 1, 'ACK seen');
  w.mock.send('a', 'aiclaw.receipt', { deliveryId: 'unsolicited', state: 'RECEIVED', runId: 'forged' }, 'wrong-request');
  await waitFor(() => w.mock.counters.receiptQueries === 1, 'receipt query');
  assert.equal(w.ledger().deliveries['#unsolicited'].runId, undefined);
  w.mock.trigger({ deliveryId: 'unsupported', media: { bytes: png } });
  const rejected = await w.waitDelivery('unsupported', entry => entry.outbox?.status === 'confirmed');
  assert.equal(rejected.outbox.payload.state, 'FAILED');
  assert.equal(w.mock.counters.downloads, 0);
  assert.equal(w.events('echo', 'prompt').length, 0);
});

test('running OAR attempt survives WS replacement without new open or prompt', async t => {
  const w = await world(t);
  const settings = { aiclawV2: w.base({ adapterId: 'aiclaw.oar', frameworkId: 'fixture', model: 'fixture' }) };
  settings.aiclawV2.oarRuntimes = [fixtureRuntime(w.root)];
  w.config(w.configPath, settings);
  const connection = await w.start().ready();
  const trigger = w.mock.trigger({ deliveryId: 'migrate', text: 'hold' });
  await waitFor(() => w.events('oar', 'prompt').length === 1, 'running prompt');
  const original = w.ledger().deliveries['#migrate'].key;
  w.mock.disconnect('a');
  await waitFor(() => w.mock.sockets.get('a').epoch !== connection.epoch, 'reconnect during attempt');
  const snapshot = await w.mock.query('a', 'run.query', { runId: trigger.runId });
  assert.equal(snapshot.state, 'RUNNING');
  writeFileSync(join(w.root, 'release'), '');
  const settled = await w.waitDelivery('migrate', entry => entry.outbox?.status === 'confirmed');
  assert.deepEqual(settled.key, original);
  assert.equal(w.events('oar', 'prompt').length, 1);
  assert.equal(w.events('oar', 'open').length, 1);
  assert.equal(w.events('oar', 'close').length, 1);
  assert.equal(w.mock.counters.replies, 1);
});

test('INLINE enforces canonical UTF-8 byte size and retains a longer Markdown result', async t => {
  const w = await world(t);
  const settings = { aiclawV2: w.base({ adapterId: 'aiclaw.oar', frameworkId: 'fixture', model: 'fixture' }) };
  settings.aiclawV2.oarRuntimes = [fixtureRuntime(w.root)];
  w.config(w.configPath, settings);
  await w.start().ready();
  // Keep the input itself below the wire limit. The fixture expands one specific input.
  w.mock.trigger({ deliveryId: 'inline-max', roomId: 'limit', text: 'inline-max' });
  const exact = await w.waitDelivery('inline-max', entry => entry.outbox?.status === 'confirmed');
  assert.equal(Buffer.byteLength(exact.outbox.payload.result.body.text), 262144);
  assert.ok(exact.outbox.payload.result.body.text.endsWith('\n'));
  w.mock.trigger({ deliveryId: 'inline-over', roomId: 'limit', text: 'inline-over' });
  const over = await w.waitDelivery('inline-over', entry => entry.retainedMarkdown);
  assert.equal(Buffer.byteLength(over.retainedMarkdown), 262145);
  assert.equal(over.outbox, undefined);
  assert.equal(w.mock.counters.replies, 1);
  assert.deepEqual(w.events('oar', 'open').map(item => item.target), ['create', 'resume']);
});

test('one config supports two instances with distinct explicit Codex selections', async t => {
  const w = await world(t);
  const a = w.installCodex('fake.codex-a');
  const b = w.installCodex('fake.codex-b');
  w.config(w.configPath, {
    enabledAdapters: [a, b],
    agentDefaults: { codex: { adapterId: b.id, frameworkId: 'codex' } },
    aiclawV2Instances: {
      a: w.base({ frameworkId: 'codex', model: 'fixture', adapterId: a.id }),
      b: { ...w.base({ frameworkId: 'codex', model: 'fixture', adapterId: b.id }), aiclawId: 'b', instanceSecret: 'fixture-b' },
    },
  });
  await Promise.all([w.start({ selector: 'a' }).ready(), w.start({ id: 'b', selector: 'b' }).ready()]);
  const first = w.mock.trigger({ deliveryId: 'multi-a' });
  const second = w.mock.trigger({ id: 'b', deliveryId: 'multi-b' });
  await waitFor(() => first.final && second.final, 'both instances publish');
  assert.equal(w.events(a.id, 'prompt').length, 1);
  assert.equal(w.events(b.id, 'prompt').length, 1);
  assert.equal(w.ledger('a').deliveries['#multi-b'], undefined);
  assert.equal(w.ledger('b').deliveries['#multi-a'], undefined);
});

function interceptFork(w, source) {
  const preload = join(w.root, 'intercept-fork.mjs');
  writeFileSync(preload, `
    import childProcess from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const fork = childProcess.fork;
    childProcess.fork = (...args) => {
      const child = fork(...args);
      const send = child.send.bind(child);
      ${source}
      return child;
    };
    syncBuiltinESMExports();
  `);
  return preload;
}

function configureEcho(w) {
  w.config(w.configPath, { enabledAdapters: [w.installEcho()],
    aiclawV2: w.base({ adapterId: 'example.echo', frameworkId: 'echo', model: 'echo' }) });
}

test('echo reuses one idle executor across two runs and closes it on normal stop', async t => {
  const w = await world(t);
  configureEcho(w);
  const preload = interceptFork(w, `
    let previousGo, previousOpened, previousEnd;
    child.send = (message, ...rest) => {
      if (message.type === 'go') {
        if (previousGo) send(previousGo);
        previousGo = message;
        send(message);
      }
      const sent = send(message, ...rest);
      if (message.type === 'start') send(message);
      return sent;
    };
    const emit = child.emit.bind(child);
    child.emit = (event, message, ...rest) => {
      if (event === 'message' && message.type === 'opened') {
        if (previousOpened) emit(event, previousOpened);
        if (previousEnd) emit(event, previousEnd);
        previousOpened = message;
      }
      if (event === 'message' && message.type === 'ended') previousEnd = message;
      return emit(event, message, ...rest);
    };
  `);
  const host = w.start({ preload });
  await host.ready();
  const { mock } = w;
  const first = mock.trigger({ deliveryId: 'first', text: 'hold' });
  await waitFor(() => w.events('echo', 'prompt').length === 1, 'first echo starts');
  mock.trigger({ deliveryId: 'first' });
  mock.trigger({ deliveryId: 'busy', text: 'must not queue' });
  const busy = await w.waitDelivery('busy', entry => entry.outbox?.status === 'confirmed');
  assert.deepEqual(busy.outbox.payload, { state: 'FAILED', failureCode: 'RUN_BUSY' });
  assert.equal(w.events('echo', 'prompt').length, 1);
  writeFileSync(join(w.root, 'release'), '');
  const one = await w.waitDelivery('first', entry => entry.outbox?.status === 'confirmed');
  const second = mock.trigger({ deliveryId: 'second', text: 'next' });
  const two = await w.waitDelivery('second', entry => entry.outbox?.status === 'confirmed');
  assert.notEqual(one.runId, two.runId);
  assert.notEqual(one.key.attempt, two.key.attempt);
  assert.notEqual(one.key.executionId, two.key.executionId);
  assert.deepEqual(one.executor, two.executor);
  assert.deepEqual(w.events('echo', 'prompt').map(row => row.key), [one.key, two.key]);
  assert.equal(w.events('echo', 'open').length, 1);
  assert.equal(w.events('echo', 'close').length, 0);
  assert.deepEqual([first.final.text, second.final.text], ['hold', 'next']);
  mock.trigger({ deliveryId: 'second' });
  await w.waitDelivery('second', entry => entry.copies === 2);
  assert.equal(w.events('echo', 'prompt').length, 2);
  assert.equal(mock.counters.replies, 2);
  host.child.kill('SIGTERM');
  assert.deepEqual(await host.done, [0, null]);
  assert.equal(w.events('echo', 'close').length, 1);
  assert.throws(() => process.kill(-one.executor.group, 0), { code: 'ESRCH' });

  await w.start().ready();
  assert.equal((await mock.query('a', 'run.query', { runId: two.runId })).state, 'COMPLETED');
  mock.trigger({ deliveryId: 'no-resume' });
  const lost = await w.waitDelivery('no-resume', entry => entry.outbox?.status === 'confirmed');
  assert.deepEqual(lost.outbox.payload, { state: 'FAILED', failureCode: 'LOCAL_EXECUTION_UNAVAILABLE' });
  assert.equal(w.events('echo', 'open').length, 1);
  assert.equal(w.events('echo', 'prompt').length, 2);
  assert.equal(mock.counters.replies, 2);
  console.log('evidence echo live reuse: open=1 prompt=2 unique attempts=2 replies=2 close=1 executor group exited');
});

test('echo rejects installation drift and a lost idle executor without opening a new context', async t => {
  const w = await world(t);
  configureEcho(w);
  await w.start().ready();
  w.mock.trigger({ deliveryId: 'original' });
  const original = await w.waitDelivery('original', entry => entry.outbox?.status === 'confirmed');
  const entryPath = join(w.root, 'node_modules', '@example', 'aiclaw-echo', 'index.js');
  const originalEntry = readFileSync(entryPath);
  writeFileSync(entryPath, Buffer.concat([originalEntry, Buffer.from('\n// changed installation\n')]));
  w.mock.trigger({ deliveryId: 'changed' });
  const drift = await w.waitDelivery('changed', entry => entry.outbox?.status === 'confirmed');
  assert.equal(drift.outbox.payload.failureCode, 'LOCAL_EXECUTION_UNAVAILABLE');

  writeFileSync(entryPath, originalEntry);
  process.kill(original.executor.pid, 'SIGKILL');
  await waitFor(() => !existsSync('/proc/' + original.executor.pid), 'idle executor reaped');
  w.mock.trigger({ deliveryId: 'gone' });
  const gone = await w.waitDelivery('gone', entry => entry.outbox?.status === 'confirmed');
  assert.equal(gone.outbox.payload.failureCode, 'LOCAL_EXECUTION_UNAVAILABLE');
  assert.equal(w.events('echo', 'open').length, 1);
  assert.equal(w.events('echo', 'prompt').length, 1);
  assert.equal(w.mock.counters.replies, 1);
});

test('ticket expiry and single use are decided by the mock at both 120-second offsets', async t => {
  for (const offset of [-120_000, 120_000]) {
    const w = await world(t);
    configureEcho(w);
    w.tick(offset);
    await w.start().ready();
    const active = w.mock.sockets.get('a');
    w.mock.trigger({ deliveryId: 'skew' });
    await w.waitDelivery('skew', entry => entry.outbox?.status === 'confirmed');
    assert.equal(w.events('echo', 'prompt').length, 1);
    assert.equal(w.mock.frames[0].type, 'ws.auth');

    const login = await (await fetch(w.mock.origin + '/api/v2/plugin/session', {
      method: 'POST', body: JSON.stringify({ aiclawId: 'b', instanceSecret: 'fixture-b' }),
    })).json();
    const ticket = await (await fetch(w.mock.origin + '/api/v2/realtime/tickets', {
      method: 'POST', headers: { Authorization: 'Bearer ' + login.accessToken }, body: JSON.stringify({ channel: 'plugin' }),
    })).json();
    async function useTicket() {
      const ws = new WebSocket(w.mock.origin.replace(/^http/, 'ws') + '/ws/plugin');
      await once(ws, 'open');
      const reply = once(ws, 'message');
      ws.send(JSON.stringify({ v: 2, type: 'ws.auth', payload: { ticket: ticket.ticket } }));
      const [raw] = await reply;
      ws.terminate();
      return JSON.parse(raw);
    }
    assert.equal((await useTicket()).type, 'ws.ready');
    assert.equal((await useTicket()).payload.code, 'WS_AUTH_FAILED');
    assert.equal(w.mock.sockets.get('a'), active);
  }
});

test('expired WS tickets exhaust two replacements and valid ready resets the budgets', async t => {
  const w = await world(t);
  configureEcho(w);
  w.mock.faults.ticketLifetimeMs = -1;
  const expired = w.start();
  assert.equal((await expired.done)[0], 1);
  assert.match(expired.error(), /AIClaw Host ws.auth - WS authentication retry budget exhausted/);
  assert.equal(w.mock.counters.tickets, 3);
  assert.equal(w.mock.counters.auths, 3);
  assert.equal(w.mock.counters.connections, 0);
  assert.deepEqual(w.mock.frames.map(frame => frame.type), Array(3).fill('ws.auth'));
  assert.equal(w.events('echo', 'prompt').length, 0);

  delete w.mock.faults.ticketLifetimeMs;
  w.mock.faults.rejectTickets = 2;
  w.mock.faults.profile401 = 1;
  const host = w.start();
  // Profile 401 uses the one relogin and leaves both ticket replacements available.
  const epoch = (await host.ready()).epoch;
  assert.equal(w.mock.counters.logins, 3);
  assert.equal(w.mock.counters.tickets, 6);
  w.mock.faults.rejectTickets = 2;
  w.mock.faults.profile401 = 1;
  w.mock.disconnect('a');
  await waitFor(() => w.mock.sockets.get('a').epoch !== epoch, 'budgets reset after ready');
  assert.equal(w.mock.counters.logins, 4);
  assert.equal(w.mock.counters.tickets, 9);
  w.mock.trigger({ deliveryId: 'after-auth' });
  await w.waitDelivery('after-auth', entry => entry.outbox?.status === 'confirmed');
  assert.equal(w.events('echo', 'prompt').length, 1);
});

test('profile and ticket 401 share one relogin before ready', async t => {
  const w = await world(t);
  configureEcho(w);
  w.mock.faults.profile401 = 1;
  w.mock.faults.ticket401 = 1;
  const host = w.start();
  assert.equal((await host.done)[0], 1);
  assert.match(host.error(), /AIClaw Host ticket - Authentication rejected/);
  assert.equal(w.mock.counters.logins, 2);
  assert.equal(w.mock.counters.tickets, 1);
  assert.equal(w.mock.counters.auths, 0);
  assert.equal(w.events('echo', 'prompt').length, 0);
});

test('profile reaches the floor after 600 ms with and without update notification', async t => {
  const w = await world(t);
  configureEcho(w);
  await w.start().ready();
  const { mock } = w;
  for (const [index, notify] of [true, false].entries()) {
    const high = String(9007199254740993n + BigInt(index));
    const record = mock.trigger({ deliveryId: 'update-' + notify, configVersion: high });
    const queued = await w.waitDelivery(record.input.deliveryId, entry => entry.phase === 'queued');
    await delay(600);
    const snapshot = await mock.query('a', 'run.query', { runId: queued.runId });
    assert.deepEqual(snapshot, { runId: queued.runId, state: 'QUEUED', terminal: false });
    assert.equal(w.events('echo', 'prompt').length, index);
    assert.equal(w.events('echo', 'open').length, index);
    mock.instances.get('a').configVersion = high;
    if (notify) mock.send('a', 'aiclaw.config.updated', { aiclawId: 'a', configVersion: high });
    const done = await w.waitDelivery(record.input.deliveryId, entry => entry.outbox?.status === 'confirmed');
    assert.equal(done.profileVersion, high);
  }
  assert.equal(w.events('echo', 'open').length, 1);
  assert.equal(w.events('echo', 'prompt').length, 2);
  assert.equal(mock.counters.replies, 2);
});

for (const slow of [false, true]) {
  test(`profile budget admits no execution when ${slow ? 'GET is slow' : 'the version stays below the floor'}`, async t => {
    const w = await world(t);
    configureEcho(w);
    const host = w.start();
    await host.ready();
    const { mock } = w;
    const high = '9007199254740994';
    const profilesBefore = mock.counters.profiles;
    let releaseGet;
    if (slow) {
      const blocked = new Promise(resolve => { releaseGet = resolve; });
      mock.faults.beforeProfile = () => blocked;
    }
    try {
      const start = performance.now();
      const record = mock.trigger({ deliveryId: 'waiting', configVersion: high, deadline: w.now() + 1000 });
      await w.waitDelivery('waiting', entry => entry.phase === 'queued');
      await waitFor(() => mock.counters.profiles > profilesBefore, 'a profile GET started');
      for (let i = 0; i < 3; i++) {
        mock.send('a', 'aiclaw.config.updated', { aiclawId: 'a', configVersion: '1' });
        assert.equal((await mock.query('a', 'run.query', { runId: record.runId })).state, 'QUEUED');
        await delay(200);
      }
      const failed = await w.waitDelivery('waiting', entry => entry.phase === 'settled');
      const elapsed = performance.now() - start;
      assert.ok(elapsed >= 4900 && elapsed < 5850, `profile budget elapsed ${elapsed} ms`);
      assert.equal(failed.key, undefined);
      assert.equal(failed.outbox.digest, sha('FAILED\nPROFILE_VERSION_UNAVAILABLE'));
      assert.deepEqual(failed.outbox.payload, { state: 'FAILED', failureCode: 'PROFILE_VERSION_UNAVAILABLE' });
      assert.deepEqual(await mock.query('a', 'run.query', { runId: record.runId }),
        { runId: record.runId, state: 'FAILED', failureCode: 'PROFILE_VERSION_UNAVAILABLE', terminal: true });
      assert.equal(w.events('echo', 'open').length, 0);
      assert.equal(w.events('echo', 'prompt').length, 0);
      assert.equal(mock.counters.replies, 0);
      assert.equal(w.ledger().sessions['#room'], undefined);
      assert.ok(mock.counters.profiles - profilesBefore <= (slow ? 1 : 9));

      mock.instances.get('a').configVersion = high;
      mock.send('a', 'aiclaw.config.updated', { aiclawId: 'a', configVersion: high });
      releaseGet?.();
      await w.waitDelivery('waiting', entry => entry.outbox?.status === 'confirmed');
      assert.deepEqual(failed.outbox.payload, w.ledger().deliveries['#waiting'].outbox.payload);
      host.child.kill('SIGTERM');
      assert.equal((await host.done)[0], 0);
      await w.start().ready();
      mock.trigger({ deliveryId: 'fresh', configVersion: high });
      await w.waitDelivery('fresh', entry => entry.outbox?.status === 'confirmed');
      assert.equal(w.events('echo', 'open').length, 1);
      assert.equal(w.events('echo', 'prompt').length, 1);
      assert.equal(mock.counters.replies, 1);
      console.log(`evidence profile ${slow ? 'slow GET' : 'version lag'}: ${Math.round(elapsed)} ms, 0 timed-out prompts, 1 fresh prompt`);
    } finally { releaseGet?.(); }
  });
}

test('restart settles a queued binding but reserves a GO committed before IPC', async t => {
  const w = await world(t);
  configureEcho(w);
  const host = w.start();
  await host.ready();
  const queued = w.mock.trigger({ deliveryId: 'queued', configVersion: '2' });
  await w.waitDelivery('queued', entry => entry.phase === 'queued');
  host.child.kill('SIGKILL');
  await host.done;

  const preload = interceptFork(w, `
    child.send = (message, ...rest) => {
      if (message.type === 'go') {
        writeFileSync(${JSON.stringify(join(w.root, 'before-go'))}, '');
        process.kill(process.pid, 'SIGSTOP');
      }
      return send(message, ...rest);
    };
  `);
  const committing = w.start({ preload });
  await committing.ready();
  const failed = await w.waitDelivery('queued', entry => entry.outbox?.status === 'confirmed');
  assert.equal(failed.outbox.payload.failureCode, 'LOCAL_EXECUTION_UNAVAILABLE');
  assert.equal((await w.mock.query('a', 'run.query', { runId: queued.runId })).terminal, true);

  const attempted = w.mock.trigger({ deliveryId: 'committed' });
  await waitFor(() => existsSync(join(w.root, 'before-go')), 'GO committed but IPC paused')
    .catch(error => { console.log({ ghost: w.ledger().deliveries['#committed'], stderr: committing.error() }); throw error; });
  assert.equal(w.ledger().deliveries['#committed'].phase, 'go_committed');
  assert.equal(w.ledger().sessions['#room'].slot, attempted.runId);
  assert.equal(w.events('echo', 'open').length, 0);
  committing.child.kill('SIGKILL');
  await committing.done;
  await w.start().ready();
  assert.deepEqual(await w.mock.query('a', 'run.query', { runId: attempted.runId }),
    { runId: attempted.runId, state: 'UNKNOWN_AFTER_RESTART', terminal: false });
  w.mock.trigger({ deliveryId: 'still-busy' });
  const busy = await w.waitDelivery('still-busy', entry => entry.outbox?.status === 'confirmed');
  assert.equal(busy.outbox.payload.failureCode, 'RUN_BUSY');
  assert.equal(w.events('echo', 'prompt').length, 0);
  assert.equal(w.mock.counters.replies, 0);
});

test('old-epoch result 404 retains the digest while a current-epoch revocation stops sends', async t => {
  const w = await world(t);
  configureEcho(w);
  const epoch = (await w.start().ready()).epoch;
  const { mock } = w;
  let release;
  const held = new Promise(resolve => { release = resolve; });
  mock.faults.beforeResult = () => held;
  try {
    const migrated = mock.trigger({ deliveryId: 'migrated' });
    await waitFor(() => mock.resultAttempts.length === 1, 'old epoch POST');
    const first = w.ledger().deliveries['#migrated'].outbox;
    mock.disconnect('a');
    const next = await waitFor(() => {
      const connection = mock.sockets.get('a');
      return connection.epoch !== epoch && connection;
    }, 'new epoch ready');
    release();
    const done = await w.waitDelivery('migrated', entry => entry.outbox?.status === 'confirmed');
    assert.equal(done.outbox.digest, first.digest);
    assert.deepEqual(mock.resultAttempts.map(item => item.connectionEpoch), [epoch, next.epoch]);
    assert.deepEqual(mock.resultAttempts.map(item => item.status), [404, 200]);
    assert.deepEqual(mock.resultAttempts.map(item => item.payload), [first.payload, first.payload]);

    const revoked = mock.trigger({ deliveryId: 'revoked' });
    mock.faults.beforeResult = attempt => {
      if (attempt.runId === revoked.runId) revoked.revoked = true;
    };
    const rejected = await w.waitDelivery('revoked', entry => entry.outbox?.status === 'rejected');
    assert.equal(rejected.outbox.digest, sha('COMPLETED\nhello'));
    mock.disconnect('a');
    const last = await waitFor(() => mock.sockets.get('a').epoch !== next.epoch, 'ready after run revocation');
    assert.ok(last && migrated.final && !revoked.final);
    await delay(600);
    assert.deepEqual(mock.resultAttempts.filter(row => row.runId === revoked.runId).map(row => row.status), [404]);
    assert.equal(mock.counters.replies, 1);
  } finally { release(); }
});

test('bulk receipt rechecks leave capacity for a new ACK and its lost binding response', async t => {
  const w = await world(t);
  configureEcho(w);
  const { mock } = w;
  const seed = w.start();
  await seed.ready();
  mock.faults.dropReceipt = 1;
  const granted = mock.trigger({ deliveryId: 'previously-bound' });
  await waitFor(() => granted.runId, 'bound before disconnect');
  seed.child.kill('SIGKILL');
  await seed.done;
  const ledger = w.ledger();
  assert.equal(ledger.deliveries['#previously-bound'].runId, undefined);
  const stale = Object.fromEntries(Array.from({ length: 1120 }, (_, n) => {
    const input = { ...granted.input, deliveryId: 'stale-' + n };
    return ['#' + input.deliveryId, { input, copies: 1 }];
  }));
  writeFileSync(w.ledgerPath(), JSON.stringify({ ...ledger, deliveries: { ...stale, ...ledger.deliveries } }));

  mock.faults.dropQuery = id => id.startsWith('stale-');
  await w.start().ready();
  await waitFor(() => mock.counters.receiptQueries >= 32, 'recovery occupies its batch');
  mock.faults.dropReceipt = 1;
  const fresh = mock.trigger({ deliveryId: 'fresh-ack', roomId: 'new' });
  await waitFor(() => fresh.final, 'new ACK and receipt retry alongside backlog');
  assert.ok(mock.counters.receiptQueries < 1024);
  delete mock.faults.dropQuery;
  await waitFor(() => granted.final, 'previously bound delivery at end of backlog')
    .catch(error => { console.log({ counters: mock.counters, bound: w.ledger().deliveries['#previously-bound'],
      checked: Object.values(w.ledger().deliveries).filter(row => row.notFound).length }); throw error; });
  const notFound = await w.waitDelivery('stale-0', entry => entry.notFound);
  assert.equal(notFound.runId, undefined);
  const original = w.ledger().deliveries['#stale-0'].input;
  const count = () => mock.frames.filter(frame => frame.deliveryId === original.deliveryId).length;
  const queryingBeforeDuplicate = count();
  mock.send('a', 'aiclaw.trigger', { ...original, connectionEpoch: mock.sockets.get('a').epoch });
  await w.waitDelivery('stale-0', entry => entry.copies === 2);
  assert.equal(count(), queryingBeforeDuplicate);
  assert.equal(w.events('echo', 'prompt').length, 2);
  assert.equal(mock.counters.grants, 2);
  assert.equal(mock.counters.replies, 2);
});


test('a new instance floor during the probe selects a fresh locked persona before GO', async t => {
  const w = await world(t);
  const adapter = w.installCodex('fake.codex-floor');
  w.config(w.configPath, { enabledAdapters: [adapter],
    aiclawV2: w.base({ adapterId: adapter.id, frameworkId: 'codex', model: 'fixture' }) });
  const instance = w.mock.instances.get('a');
  instance.persona = 'old persona';
  await w.start().ready();
  const gate = join(w.root, 'probe-gate');
  writeFileSync(gate, '');
  const record = w.mock.trigger({ deliveryId: 'floor-race' });
  const [probe] = await waitFor(() => {
    const events = w.events(adapter.id, 'probe-gated');
    return events.length && events;
  }, 'probe saw the original persona');
  assert.equal(probe.persona, 'old persona');
  instance.configVersion = '9007199254740999';
  instance.persona = 'new persona';
  w.mock.send('a', 'aiclaw.config.updated', { aiclawId: 'a', configVersion: instance.configVersion });
  await waitFor(() => w.ledger().profileFloor === instance.configVersion, 'floor notice persisted');
  assert.equal((await w.mock.query('a', 'run.query', { runId: record.runId })).state, 'QUEUED');
  assert.equal(w.events(adapter.id, 'open').length, 0);
  rmSync(gate);
  const done = await w.waitDelivery('floor-race', entry => entry.outbox?.status === 'confirmed');
  assert.equal(done.profileVersion, instance.configVersion);
  assert.equal(done.persona, 'new persona');
  assert.deepEqual(w.events(adapter.id, 'open'), [{ event: 'open', target: 'create', persona: 'new persona' }]);
  assert.deepEqual(w.events(adapter.id, 'prompt').map(event => event.key), [done.key]);
});
