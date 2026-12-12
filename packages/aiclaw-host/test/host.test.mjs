import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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
  function launch(args, { path = configPath, tty = false } = {}) {
    const command = tty ? '/usr/bin/script' : process.execPath;
    const childArgs = [...args, '--config', path];
    const nodeArgs = [cli, ...childArgs];
    const child = spawn(command, tty ? ['-qec', [process.execPath, ...nodeArgs].map(arg => JSON.stringify(arg)).join(' '), '/dev/null'] : nodeArgs, {
      env: { PATH: root, HOME: root, LANG: 'C.UTF-8', AICHAT_HOME: root, HOST_SYNTHETIC_SECRET: secret, OPENAI_API_KEY: 'fixture-key' },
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
  function start({ path = configPath, id = 'a', selector } = {}) {
    const previous = mock.sockets.get(id);
    const proc = launch(selector ? ['start', '--instance', selector] : ['start'], { path });
    return { ...proc, ready: () => waitFor(() => mock.sockets.get(id) !== previous && mock.sockets.get(id),
      `ready ${id}: ${proc.error()}`) };
  }
  function settings(path) {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^\/\/.*\n/, ''));
  }
  function ledger(id = 'a') {
    const path = join(root, 'v2', sha(JSON.stringify([mock.origin, id])), 'ledger.json');
    return existsSync(path) ? read(path) : { deliveries: {}, sessions: {} };
  }
  function installEcho() {
    const dir = join(root, 'node_modules', 'echo-fixture');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'echo-fixture', version: '1.0.0', type: 'module', exports: { import: './index.js' } }));
    writeFileSync(join(dir, 'index.js'), `
      import { adapter as echo } from ${JSON.stringify(import.meta.resolve('@example/aiclaw-echo'))};
      import { appendFileSync } from 'node:fs';
      import { join } from 'node:path';
      appendFileSync(${JSON.stringify(join(root, 'echo.jsonl'))},
        JSON.stringify({ event: 'import', env: Object.keys(process.env) }) + '\\n');
      function log(cwd, event, data = {}) {
        appendFileSync(join(cwd, 'echo.jsonl'), JSON.stringify({ event, ...data }) + '\\n');
      }
      export const adapter = { ...echo,
        async probe(config) { log(config.cwd, 'probe', { env: Object.keys(process.env), config }); return echo.probe(config); },
        async open(config, ready, target) {
          log(config.cwd, 'open', { env: Object.keys(process.env), config, ready, target });
          const session = await echo.open(config, ready, target);
          return { ...session,
            async run(key, input, emit) { log(config.cwd, 'prompt', { key, input }); return session.run(key, input, emit); },
            async close() { await session.close(); log(config.cwd, 'close'); },
          };
        },
      };
    `);
    return pin('example.echo', 'echo-fixture');
  }
  function installCodex(id) {
    const dir = join(root, 'node_modules', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({name: id, version: '1.0.0', type: 'module', exports: { import: './index.js' }}));
    writeFileSync(join(dir, 'index.js'), `
      import { appendFileSync } from 'node:fs';
      import { join } from 'node:path';
      export const adapter = {
        spiVersion: 1, id: ${JSON.stringify(id)}, frameworks: [{ id: 'codex', capabilities: ['resume'] }],
        async probe(config) {
          if (config.model !== 'fixture') return { ok: false };
          return { ok: true, nativeVersion: 'test-1', installationId: 'test-pin', capabilities: ['resume'] };
        },
        async open(config, ready, target) {
          const nativeRef = target.nativeRef ?? 'fake-context';
          const log = (event, extra) => appendFileSync(join(config.cwd, ${JSON.stringify(id + '.jsonl')}),
            JSON.stringify({ event, ...extra }) + '\\n');
          log('open', { target: target.kind });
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
    root, configPath, config, mock, launch, start, settings, ledger, installEcho, installCodex, events,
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
    assert.equal(w.events(path, 'close').length, 1);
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
  await host.done;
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
  await wrong.done;
  assert.equal(w.mock.counters.connections, 0);
  w.mock.faults.wrongProfile = false;
  w.mock.faults.wrongReady = true;
  await w.start().done;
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
