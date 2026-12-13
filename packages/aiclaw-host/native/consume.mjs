// Run from a copied kit. No pnpm, TypeScript or workspace at consumption.
import { inventory, verifyArchive } from './archive.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, release } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

console.log('consume start', new Date().toISOString());
process.on('exit', code => console.log('consume end', new Date().toISOString(), 'exit', code));

// Keep filesystem paths, npm diagnostics and arbitrary exception text local.
process.on('uncaughtException', error => {
  const code = /^[A-Z_]+$/.test(error?.code) ? error.code : 'ERROR';
  console.error('FAIL consume', code);
  process.exitCode = 1;
});

const kit = fileURLToPath(new URL('.', import.meta.url));
const meta = JSON.parse(readFileSync(join(kit, 'manifest.json')));
const win = process.platform === 'win32';
const npm = resolve(process.env.NPM_CLI || join(process.execPath, win ?
  '../node_modules/npm/bin/npm-cli.js' : '../../lib/node_modules/npm/bin/npm-cli.js'));
const home = mkdtempSync(join(tmpdir(), '安装 测试-'));
const tools = join(home, 'tools');
const cwd = join(home, 'lab');
const env = { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, PATH: tools,
  TEMP: home, TMP: home, TMPDIR: home, npm_config_userconfig: join(home, 'empty'),
  npm_config_cache: join(home, 'cache'), npm_config_update_notifier: 'false' };
if (win) Object.assign(env, { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
  PATHEXT: '.EXE;.CMD', WINDIR: process.env.SystemRoot });

let stage = 'preflight';
function run(...args) {
  const result = spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8', timeout: 180000 });
  for (const line of (result.stdout ?? '').split(/\r?\n/))
    if (/^PASS [A-Za-z0-9 =_.-]+$/.test(line)) console.log(line);
  if (result.status !== 0) throw Error(stage);
  return result.stdout.trim();
}
function install(...args) {
  return run('--require', join(kit, 'offline.cjs'), npm, '--offline', '--ignore-scripts',
    '--no-fund', '--no-audit', '--omit=optional', '--legacy-peer-deps', ...args);
}
try {
  assert.equal(process.argv[2], process.platform);
  assert.equal(process.argv[3], meta.head);
  assert.equal(process.platform, meta.platform);
  assert.equal(process.arch, meta.arch);
  assert.equal(process.version, meta.node);
  assert(!/microsoft|wsl/i.test(release()));
  console.log('consume', meta.head, process.platform, release(), process.arch, process.version);
  mkdirSync(tools);
  if (win) cpSync(process.execPath, join(tools, 'node.exe'));
  else symlinkSync(process.execPath, join(tools, 'node'));
  cpSync(join(kit, 'lab'), cwd, { recursive: true });
  writeFileSync(join(cwd, 'package.json'), '{"private":true,"type":"module"}');
  assert.equal(install('-v'), meta.npm);
  const compilers = ['cc', 'c++', 'gcc', 'g++', 'clang', 'clang++', 'cl', 'clang-cl', 'msbuild', 'csc', 'make', 'node-gyp'];
  for (const command of compilers) {
    const result = spawnSync(command, ['--version'], { cwd, env, timeout: 3000 });
    assert.equal(result.error?.code, 'ENOENT');
  }
  console.log('PASS restricted PATH compilers unavailable', compilers.length, 'npm', meta.npm);
  if (win) console.log('Framework compiler present on disk',
    existsSync(join(env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe')));
  const files = Object.keys(meta.files);
  assert.equal(files.length, 28);
  for (const name of files) {
    assert(/^[a-zA-Z0-9@._+-]+\.tgz$/.test(name));
    const path = join(kit, 'packages', name);
    verifyArchive(path, meta.contents[name]);
    assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), meta.files[name]);
  }
  cpSync(join(kit, 'packages'), join(home, 'packages'), { recursive: true });
  const host = 'aiclaw-host-1.0.0.tgz';
  const rc = 'aiclaw-host-1.0.0-rc.0.tgz';
  const tar = name => '../packages/' + name;
  function verify(version) {
    const lock = JSON.parse(readFileSync(join(cwd, 'node_modules/.package-lock.json'))).packages;
    const expected = { ...meta.dependencies, '@aiclaw/host': { version },
      '@aiclaw/host-adapter-sdk': { version: '1.0.0' }, 'fixture-questions': { version: '1.0.0' } };
    assert.equal(Object.keys(lock).length, Object.keys(expected).length);
    let count = 0;
    for (const [name, pkg] of Object.entries(expected)) {
      const data = lock['node_modules/' + name];
      assert.equal(data.version, pkg.version);
      assert(data.resolved.startsWith('file:../packages/') && data.integrity.startsWith('sha512-'));
      const filename = data.resolved.slice('file:../packages/'.length);
      const entries = inventory(join(cwd, 'node_modules', name));
      assert.deepEqual(entries, meta.contents[filename]);
      count += entries.length;
    }
    for (const path of ['zod/index.js', '@botiverse/oar/dist/forms/types.js'])
      assert(readFileSync(join(cwd, 'node_modules', path)).length > 0);
    if (win) {
      const exe = readFileSync(join(cwd, 'node_modules/@aiclaw/host/dist/job.exe'));
      assert.equal(createHash('sha256').update(exe).digest('hex'), meta.jobSha256);
    }
    console.log('PASS installed', version, 'packages 27 files', count);
    run('installed.mjs', version);
  }
  stage = 'clean-install';
  assert(!existsSync(join(cwd, 'node_modules')));
  install('install', ...files.filter(name => name !== rc).map(tar));
  verify('1.0.0');
  console.log('PASS clean install 27 packages offline');
  stage = 'rollback';
  install('install', tar(rc));
  verify('1.0.0-rc.0');
  console.log('PASS rollback 1.0.0-rc.0');
  stage = 'upgrade';
  install('install', tar(host));
  verify('1.0.0');
  console.log('PASS upgrade 1.0.0');
  function stateHashes() {
    return ['direct', 'oar'].map(route => {
      const state = inventory(join(cwd, route));
      assert(state.some(([path]) => path === 'config.jsonc'));
      assert(state.some(([path]) => path.endsWith('/ledger.json')));
      return state;
    });
  }
  stage = 'uninstall';
  const before = stateHashes();
  install('uninstall', ...Object.keys(JSON.parse(readFileSync(join(cwd, 'package.json'))).dependencies));
  for (const path of ['@aiclaw/host', '@aiclaw/host-adapter-sdk', '.bin/aiclaw-host', '.bin/aiclaw-host.cmd',
    '.bin/aiclaw-host.ps1', 'fixture-questions']) assert(!existsSync(join(cwd, 'node_modules', path)));
  assert.deepEqual(stateHashes(), before);
  console.log('PASS uninstall user data retained');
} catch {
  console.error('FAIL', stage);
  process.exitCode = 1;
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
