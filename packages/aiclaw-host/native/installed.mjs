import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Host, npmNodeBin } from '@aiclaw/host';
import { createMock } from './mock-server.mjs';
import { questions } from './question-client.mjs';

const win = process.platform === 'win32';
const modules = realpathSync('node_modules');
const version = process.argv[2];
const read = path => JSON.parse(readFileSync(path));
const bin = () => npmNodeBin(modules, '@aiclaw/host', version, 'aiclaw-host');
const cli = bin();
assert.equal(typeof Host, 'function');
await import('@aiclaw/host-adapter-sdk');
await assert.rejects(import('@aiclaw/host/dist/executor.js'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
assert.throws(() => npmNodeBin(modules, '@aiclaw/host', '2.0.0', 'aiclaw-host'));
if (win) {
  const shim = join(modules, '.bin/aiclaw-host.cmd');
  const original = readFileSync(shim);
  writeFileSync(shim, Buffer.concat([original, Buffer.from('exit 0')]));
  try { assert.throws(bin, /Unsupported npm shim/); }
  finally { writeFileSync(shim, original); }
}
async function until(check) {
  const deadline = Date.now() + 25000;
  do {
    const value = await check();
    if (value) return value;
    await delay(40);
  } while (Date.now() < deadline);
  assert.fail('timeout');
}
function gone(pid) {
  assert(Number.isSafeInteger(pid) && pid > 1);
  try { process.kill(pid, 0); return false; }
  catch (e) { return e.code === 'ESRCH'; }
}
async function scenario(path) {
  const home = resolve(path);
  const direct = path === 'direct';
  const file = join(home, 'config.jsonc');
  const env = { ...process.env, HOME: home, USERPROFILE: home, AICHAT_HOME: home };
  const command = (status, ...args) => {
    const result = spawnSync(cli.executable, [cli.file, ...args], { env, timeout: 20000, encoding: 'utf8' });
    assert.equal(result.status, status);
    assert(!result.stdout.includes(home) && !result.stderr.includes(home));
    return result;
  };
  if (existsSync(file)) {
    // A changed package must still understand the old configuration.
    assert.equal(JSON.parse(command(0, 'doctor').stdout).adapters.length, 1);
    const prior = read(file);
    const mock = await createMock({ streaming: true, questions: true, port: Number(new URL(prior.aiclawV2.origin).port) });
    mock.addInstance('a', prior.aiclawV2.instanceSecret);
    const child = spawn(cli.executable, [cli.file, 'start', '--stop-on-eof'], { env, stdio: 'pipe' });
    const done = once(child, 'exit');
    try {
      await until(() => mock.sockets.get('a'));
      const state = JSON.parse(command(0, 'reconcile', '--run', 'run-2').stdout);
      assert(state.held && state.phase === 'recovering');
      child.stdin.end();
      await until(() => child.exitCode !== null);
      assert.equal((await done)[0], 0);
    } finally {
      child.kill('SIGKILL');
      await done;
      await mock.close();
    }
    return;
  }
  mkdirSync(home);
  const mock = await createMock({ streaming: true, questions: true });
  const secret = 'synthetic-native-test';
  mock.addInstance('a', secret);
  const pin = { id: 'example.questions', package: 'fixture-questions', version: '1.0.0', export: 'adapter' };
  const adapterId = direct ? pin.id : 'aiclaw.oar';
  const config = { enabledAdapters: direct ? [pin] : [], aiclawV2: {
    origin: mock.origin, aiclawId: 'a', instanceSecret: secret, mockQuestions: true, mockRunPreview: true,
    agent: { frameworkId: direct ? 'same_run' : 'question-fixture', model: 'fixture', cwd: home, adapterId, permission: 'full' },
    ...(!direct && { oarRuntimes: [new URL('./question-runtime.mjs', import.meta.url).href] }),
  } };
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  const ledger = () => read(join(home, 'v2', readdirSync(join(home, 'v2'))[0], 'ledger.json'));
  let host, exit;
  let logs = '';
  async function start() {
    const before = mock.sockets.get('a');
    host = spawn(cli.executable, [cli.file, 'start', '--stop-on-eof'], { env, stdio: 'pipe' });
    exit = once(host, 'exit');
    host.stdin.on('error', () => {});
    for (const stream of [host.stdout, host.stderr]) stream.on('data', data => { logs += data; });
    await until(() => mock.sockets.get('a') && mock.sockets.get('a') !== before);
  }
  async function stop(force) {
    if (!host) return;
    if (force) host.kill('SIGKILL');
    else host.stdin.end();
    const timer = setTimeout(() => host.kill('SIGKILL'), 7000);
    try {
      const [code, signal] = await exit;
      if (force) assert(signal || code !== 0);
      else assert.equal(code, 0);
    } finally { clearTimeout(timer); host = undefined; }
  }
  try {
    const report = JSON.parse(command(0, 'doctor').stdout);
    assert.deepEqual(report.adapters, [{ id: adapterId, version: direct ? '1.0.0' : '0.147.0' }]);
    command(0, 'configure', '--non-interactive');
    if (win) {
      const check = spawnSync(process.env.ComSpec, ['/d', '/s', '/c', 'node_modules\\.bin\\aiclaw-host.cmd doctor'],
        { env, encoding: 'utf8', timeout: 20000 });
      assert.equal(check.status, 0);
      assert.deepEqual(JSON.parse(check.stdout), report);
    }
    if (direct) {
      config.aiclawV2.agent.model = 'native-timeout';
      writeFileSync(file, JSON.stringify(config));
      command(1, 'doctor');
      const child = read(join(home, 'child'));
      const grand = read(join(home, 'grandchild'));
      assert.equal(grand.parent, child.pid);
      await until(() => [child.parent, child.pid, grand.pid].every(gone));
      assert(!existsSync(join(home, 'direct.jsonl')));
      for (const role of ['child', 'grandchild']) rmSync(join(home, role));
      config.aiclawV2.agent.model = 'fixture';
      writeFileSync(file, JSON.stringify(config));
      console.log('PASS timeout probe tree exited zero opens');
    }
    await start();
    assert.match(command(1, 'start').stderr, /ALREADY_RUNNING/);
    await stop(true);
    await start();
    console.log('PASS', path, 'doctor exclusive lock kill restart');
    const deliveryId = randomUUID();
    const record = mock.trigger({ deliveryId, text: 'native-tree', roomId: 'tree' });
    const audit = () => readFileSync(join(home, path + '.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    const snapshot = () => {
      try { return ['child', 'grandchild'].map(name => read(join(home, name))); }
      catch { return undefined; }
    };
    const [child, grand] = await until(snapshot);
    const leader = audit().find(row => row.event === 'prompt').pid;
    assert.equal(child.parent, leader);
    assert.equal(grand.parent, child.pid);
    const ids = [leader, child.pid, grand.pid];
    assert(ids.every(pid => !gone(pid)));
    await until(() => snapshot()?.every(item => item.pulse > grand.pulse && item.pulse > child.pulse));
    const unit = () => ledger().deliveries['#' + deliveryId].executor;
    assert.equal(unit().pid, leader);
    if (win) {
      await until(() => unit().jobPeak >= 3);
      console.log('PASS native Job membership 3 npm cmd positive negative');
    } else {
      const groups = ids.map(id => Number(execFileSync('/bin/ps', ['-p', String(id), '-o', 'pgid='], { encoding: 'utf8' })));
      assert.deepEqual(groups, [leader, leader, leader]);
      console.log('PASS POSIX same group 3');
    }
    writeFileSync(join(home, 'finish'), '');
    const request = submission => questions(mock.origin, record.runId, mock.interactions.reader(record), submission);
    const card = await until(async () => (await (await request()).json()).cards?.[0]);
    await until(() => mock.previews.read(record).events?.length === 2);
    assert.equal((await request({ action: 'answer', interactionId: card.interactionId,
      answer: { kind: 'answered', values: { route: { selected: ['1'] } } } })).status, 202);
    assert.equal((await until(() => record.final)).text, '园林行程');
    await until(() => ids.every(gone));
    assert.equal(audit().filter(row => row.event === 'consumed').length, 1);
    await stop(false);
    await start();
    const active = mock.trigger({ deliveryId: randomUUID(), roomId: 'active', text: 'running' });
    await until(() => audit().filter(row => row.event === 'prompt').length === 2);
    const pid = audit().at(-1).pid;
    await stop(true);
    await start();
    await until(() => gone(pid));
    const args = ['reconcile', '--run', active.runId];
    const state = JSON.parse(command(0, ...args).stdout);
    assert.deepEqual(state, { phase: 'recovering', held: true, evidence: 'unknown' });
    command(1, ...args, '--stop');
    const busy = mock.trigger({ deliveryId: randomUUID(), roomId: 'active', text: 'plain' });
    assert.equal((await until(() => busy.final)).failureCode, 'RUN_BUSY');
    await stop(false);
    command(1, ...args, '--stop');
    assert.deepEqual(JSON.parse(command(0, ...args).stdout), state);
    assert.equal(audit().filter(row => row.event === 'prompt').length, 2);
    assert(!logs.includes(secret) && !logs.includes(home));
    console.log('PASS', path, '3 exited preview 2 answer 1 crash held busy no replay');
  } finally {
    try { await stop(true); }
    finally { await mock.close(); }
  }
}
for (const path of ['direct', 'oar']) await scenario(path);
