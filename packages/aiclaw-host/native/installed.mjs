import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Host, npmNodeBin } from '@aiclaw/host';
import { createMock } from './mock-server.mjs';
import { questions } from './question-client.mjs';

const win = process.platform === 'win32';
const modules = resolve('node_modules');
const version = process.argv[2];
const read = path => JSON.parse(readFileSync(path));
const bin = () => npmNodeBin(modules, '@aiclaw/host', version, 'aiclaw-host');
const cli = bin();
const alias = resolve('别名 modules');
symlinkSync(modules, alias, win ? 'junction' : 'dir');
try { assert.deepEqual(npmNodeBin(alias, '@aiclaw/host', version, 'aiclaw-host'), cli); }
finally { unlinkSync(alias); }
assert.equal(typeof Host, 'function');
await import('@aiclaw/host-adapter-sdk');
await import('zod');
await import('@botiverse/oar');
npmNodeBin(modules, 'fixture-questions', '1.0.0', 'fixture-cli');
console.log('PASS zod OAR SDK Host imports and bins');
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
// Hold this test ledger open for reads and writes, but deny deletion
// (including replacement) until the test closes its private stdin.
async function denyReplacement(file, env, command) {
  const before = readFileSync(file);
  const holder = spawn(join(env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command',
      '$f=[IO.File]::Open($env:TEST_LEDGER,"Open","Read","ReadWrite"); ' +
      'try { [Console]::WriteLine("held"); [Console]::ReadLine() | Out-Null } finally { $f.Dispose() }'],
    { env: { ...env, TEST_LEDGER: file }, windowsHide: true, stdio: 'pipe' });
  const exit = once(holder, 'exit');
  let ready = '';
  holder.stdout.on('data', data => { ready += data; });
  holder.stderr.resume();
  try {
    await until(() => ready.includes('held'));
    assert.match(command(1, 'start').stderr, /Ledger write failed/);
    assert.deepEqual(readFileSync(file), before);
    assert(!readdirSync(join(file, '..')).some(name => name.endsWith('.tmp')));
    console.log('PASS replacement denied visible error unchanged ledger no temporary files');
  } finally {
    holder.stdin.end();
    const timer = setTimeout(() => holder.kill(), 5000);
    try { assert.equal((await exit)[0], 0); } finally { clearTimeout(timer); }
  }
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
  const ledgerPath = () => join(home, 'v2', readdirSync(join(home, 'v2'))[0], 'ledger.json');
  const ledger = () => read(ledgerPath());
  const snapshots = new Set();
  let monitor, readFailed = false;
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
    monitor = setInterval(() => {
      try { snapshots.add(JSON.stringify(ledger())); }
      catch { readFailed = true; }
    }, 5);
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
    console.log('PASS', path, 'normal three exited preview 2 answer 1');
    await stop(false);
    await start();
    if (win) for (const name of ['finish', 'child', 'grandchild']) rmSync(join(home, name));
    const activeId = randomUUID();
    const active = mock.trigger({ deliveryId: activeId, roomId: 'active', text: win ? 'native-tree' : 'running' });
    await until(() => audit().filter(row => row.event === 'prompt').length === 2);
    const pid = audit().at(-1).pid;
    const activePids = [pid];
    if (win) {
      const [worker, leaf] = await until(snapshot);
      assert.equal(worker.parent, pid);
      assert.equal(leaf.parent, worker.pid);
      activePids.push(worker.pid, leaf.pid);
      await until(() => ledger().deliveries['#' + activeId].executor.jobPeak >= 3);
      await until(() => snapshot()?.every(item => item.pulse > Math.max(worker.pulse, leaf.pulse)));
    }
    assert(activePids.every(id => !gone(id)));
    await stop(true);
    await start();
    await until(() => activePids.every(gone));
    console.log('PASS Host crash verified exits', activePids.length);
    const args = ['reconcile', '--run', active.runId];
    const state = JSON.parse(command(0, ...args).stdout);
    assert.deepEqual(state, { phase: 'recovering', held: true, evidence: 'unknown' });
    command(1, ...args, '--stop');
    const busy = mock.trigger({ deliveryId: randomUUID(), roomId: 'active', text: 'plain' });
    assert.equal((await until(() => busy.final)).failureCode, 'RUN_BUSY');
    await stop(false);
    clearInterval(monitor);
    assert(!readFailed && snapshots.size >= 4);
    console.log('PASS concurrent reads distinct ledger versions', snapshots.size);
    if (win) await denyReplacement(ledgerPath(), env, command);
    command(1, ...args, '--stop');
    assert.deepEqual(JSON.parse(command(0, ...args).stdout), state);
    assert.equal(audit().filter(row => row.event === 'prompt').length, 2);
    assert(!logs.includes(secret) && !logs.includes(home));
    console.log('PASS', path, 'active executor exited after Host crash held busy no replay');
  } finally {
    clearInterval(monitor);
    try { await stop(true); }
    finally { await mock.close(); }
  }
}
for (const path of ['direct', 'oar']) await scenario(path);
