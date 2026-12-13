// Produce private npm candidates and a separate offline test fixture. Only
// consume a clean, built pnpm workspace. Never ship the checkout or store.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// Keep filesystem paths, npm diagnostics and arbitrary exception text local.
process.on('uncaughtException', error => {
  const code = /^[A-Z_]+$/.test(error?.code) ? error.code : 'ERROR';
  console.error('FAIL pack', code);
  process.exitCode = 1;
});

const here = fileURLToPath(new URL('../', import.meta.url));
const sdk = '@aiclaw/host-adapter-sdk';
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const write = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const out = resolve(process.argv[3]);
assert.equal(process.argv[2], process.platform);
assert.equal(process.version, 'v24.14.0');
assert(!existsSync(out));
mkdirSync(out, { mode: 0o700 });
const scratch = join(out, 'stage');
mkdirSync(scratch);
const npm = resolve(process.env.NPM_CLI || join(process.execPath, process.platform === 'win32'
  ? '../node_modules/npm/bin/npm-cli.js' : '../../lib/node_modules/npm/bin/npm-cli.js'));
const tar = createRequire(npm)('tar');
const offline = join(here, 'compat/offline.cjs');
function run(cwd, ...args) {
  return execFileSync(process.execPath, ['--require', offline, npm, '--offline', '--ignore-scripts',
    '--no-audit', '--no-fund', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { HOME: scratch, USERPROFILE: scratch, SYSTEMROOT: process.env.SystemRoot,
      npm_config_userconfig: join(scratch, 'empty'), npm_config_cache: join(scratch, 'cache') } }).trim();
}
assert.equal(run(scratch, '-v'), '11.9.0');
const head = process.env.SOURCE_SHA ?? execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const meta = { head, platform: process.platform, arch: process.arch, node: process.version, npm: '11.9.0',
  lock: sha('pnpm-lock.yaml'), files: {}, dependencies: {} };
assert.match(head, /^[a-f0-9]{40}$/);
const packages = join(out, 'packages');
mkdirSync(packages);
const stage = name => {
  const path = join(scratch, name);
  mkdirSync(path);
  return path;
};
function pack(dir, pkg, expected) {
  write(join(dir, 'package.json'), pkg);
  const [info] = JSON.parse(run(dir, 'pack', '--json', '--pack-destination', packages));
  const paths = info.files.map(f => f.path).sort();
  assert.deepEqual(paths, ['package.json', ...expected].sort());
  const path = join(packages, info.filename);
  meta.files[info.filename] = sha(path);
  console.log('npm pack', pkg.name, pkg.version, paths.length, sha(path));
}
const closure = new Map();
function dependency(modules, name) {
  const root = realpathSync(join(modules, name));
  const pkg = read(join(root, 'package.json'));
  assert.equal(pkg.name, name);
  assert(root.endsWith(join('node_modules', name)));
  if (closure.has(name)) return assert.equal(closure.get(name), pkg.version);
  assert(['MIT', 'ISC', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause'].includes(pkg.license));
  closure.set(name, pkg.version);
  const file = name.replace('/', '-') + '-' + pkg.version + '.tgz';
  const licenseFiles = readdirSync(root).filter(f => /^(licen[sc]e|notice|copyright)/i.test(f));
  assert(licenseFiles.length > 0);
  // These tarballs are offline test inputs only. Retain bundled notices.
  tar.c({ cwd: root, file: join(packages, file), prefix: 'package', portable: true,
    gzip: true, sync: true, noMtime: true, filter: path =>
      !/(^|[\\/])(node_modules|test|tests|examples)([\\/]|$)|\.map$/.test(path) }, readdirSync(root).sort());
  meta.files[file] = sha(join(packages, file));
  meta.dependencies[name] = { version: pkg.version, license: pkg.license, licenseFiles };
  const siblings = root.slice(0, -name.length);
  for (const dep of [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.peerDependencies ?? {})])
    if (!pkg.peerDependenciesMeta?.[dep]?.optional) dependency(siblings, dep);
}
for (const dep of ['@botiverse/oar', 'ws']) dependency(join(here, 'node_modules'), dep);
assert.equal(closure.get('@botiverse/oar'), '0.147.0');
assert.equal(closure.get('ws'), '8.19.0');
assert.equal(closure.size, 24);
for (const name of ['host-adapter-sdk', 'aiclaw-host']) {
  const source = join('packages', name);
  const pkg = read(join(source, 'package.json'));
  const host = name === 'aiclaw-host';
  assert.equal(pkg.name, host ? '@aiclaw/host' : sdk);
  assert.equal(pkg.version, '1.0.0');
  assert(pkg.private && pkg.license === 'UNLICENSED');
  assert.deepEqual(Object.keys(pkg.exports), ['.']);
  delete pkg.scripts;
  delete pkg.devDependencies;
  const dir = stage(name);
  const files = readdirSync(join(source, 'src')).flatMap(file => {
    assert(/^[\w-]+\.ts$/.test(file));
    const base = 'dist/' + file.slice(0, -3);
    return file === 'oar.ts' ? [base + '.js'] : [base + '.js', base + '.d.ts'];
  });
  if (host) {
    pkg.dependencies = { [sdk]: '1.0.0', '@botiverse/oar': '0.147.0', ws: '8.19.0' };
    pkg.os = [process.platform];
    if (process.platform === 'win32') {
      files.push('dist/job.exe');
      pkg.cpu = ['x64'];
    }
    if (process.platform === 'linux') files.push('linux-stop.py');
  }
  for (const file of files) {
    const path = join(source, file);
    const text = readFileSync(path, 'utf8');
    assert(!/workspace:|sourceMappingURL|[\\/]home[\\/]|[\\/]Users[\\/]|BEGIN [A-Z ]*PRIVATE KEY-----|sk-[\w-]{20}/i.test(text));
    cpSync(path, join(dir, file));
  }
  pkg.files = files;
  if (host) pack(dir, { ...pkg, version: '1.0.0-rc.0' }, files);
  pack(dir, pkg, files);
}
const fixture = stage('fixture');
const scripts = ['question-direct.mjs', 'orphan.mjs', 'tree.mjs', 'worker.js'];
for (const file of scripts) cpSync(join(here, file.startsWith('question-') || file.startsWith('orphan') ?
  'test' : 'native', file), join(fixture, file));
pack(fixture, { name: 'fixture-questions', version: '1.0.0', type: 'module', private: true,
  bin: { 'fixture-cli': 'worker.js' }, exports: './question-direct.mjs' }, scripts);
const lab = join(out, 'lab');
mkdirSync(lab);
for (const name of ['mock-server', 'markdown-store', 'images', 'social', 'groups', 'channels', 'management',
  'question-rpc', 'preview-store', 'history-rpc', 'question-runtime', 'orphan'])
  cpSync(join(here, 'test', name + '.mjs'), join(lab, name + '.mjs'));
for (const name of ['tree.mjs', 'installed.mjs']) cpSync(join(here, 'native', name), join(lab, name));
cpSync(join(here, 'examples/question-client.mjs'), join(lab, 'question-client.mjs'));
cpSync(join(here, 'native/consume.mjs'), join(out, 'consume.mjs'));
cpSync(offline, join(out, 'offline.cjs'));
rmSync(scratch, { recursive: true, force: true });
write(join(out, 'manifest.json'), meta);
console.log('build complete', head, process.platform, process.arch, closure.size);
