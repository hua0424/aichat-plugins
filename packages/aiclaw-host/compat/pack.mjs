// Run after the frozen install and build. Export only the runtime dependency
// closure of the Linux lab. Optional OAR backends are deliberately absent.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const out = resolve(process.argv[2]);
assert(!existsSync(out + '.tar'), 'Choose a fresh output path');
const host = 'packages/aiclaw-host';
const echo = 'packages/host-echo';
const sdk = '@aiclaw/host-adapter-sdk';
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const write = (file, data) => writeFileSync(join(out, file), JSON.stringify(data, null, 2) + '\n');
const run = (command, ...args) => execFileSync(command, args, { encoding: 'utf8' }).trim();
// pnpm stores identical files as hard links. Its tarball installer reads
// link entries as empty files, so materialize all regular files on export.
const tarFlags = ['--hard-dereference', '--owner=0', '--group=0', '--sort=name', '--mtime=@0'];
assert.equal(run('pnpm', '-v'), '11.9.0', 'Use the actual pnpm 11.9.0 executable (check PATH and Corepack)');
assert.equal(process.versions.node.split('.')[0], '24');
mkdirSync(out, { mode: 0o700 });
for (const dir of ['author', 'lab', 'deps', 'fixture']) mkdirSync(join(out, dir));

for (const dir of ['packages/host-adapter-sdk', host, echo]) {
  const file = run('pnpm', '--dir', dir, 'pack', '--pack-destination', out).split('\n').at(-1);
  const files = run('tar', 'tf', file).split('\n');
  assert(files.every(name => /^package\/(package\.json|linux-stop\.py|dist\/[\w-]+\.(js|d\.ts))$/.test(name)));
  assert.equal(files.includes('package/linux-stop.py'), dir === host);
  assert(!files.includes('package/dist/oar.d.ts'));
  const contents = run('tar', 'xOf', file);
  assert(!/workspace:|sourceMappingURL|\/home\/|\/Users\/|BEGIN .*PRIVATE KEY|sk-[\w-]{20}/.test(contents));
  if (dir !== host) assert(!/@botiverse|@aiclaw\/host['"]/.test(contents));
  console.log(read(dir + '/package.json').name, files.length);
}

// The frozen pnpm layout places each dependency's own links alongside it.
// Fail on conflicting versions instead of silently flattening them.
const versions = new Map();
const overrides = { [sdk]: 'file:../aiclaw-host-adapter-sdk-1.0.0.tgz' };
function packDependency(modules, name) {
  const root = realpathSync(join(modules, name));
  const pkg = read(join(root, 'package.json'));
  assert(root.endsWith('/node_modules/' + name));
  assert.equal(pkg.name, name);
  if (versions.has(name)) return assert.equal(versions.get(name), pkg.version);
  versions.set(name, pkg.version);
  const file = name.replace('/', '-') + '-' + pkg.version + '.tgz';
  run('tar', 'czf', join(out, 'deps', file), ...tarFlags, '--exclude=node_modules',
    '--exclude=*.test.*', '--exclude=test', '--exclude=tests',
    '--exclude=README*.md', '--exclude=dist/examples', '--exclude=*.map', '--transform=s,^\\.,package,', '-C', root, '.');
  assert(run('tar', 'tvf', join(out, 'deps', file)).split('\n').every(line => /^[-d]/.test(line)));
  overrides[name] = 'file:../deps/' + file;
  const siblings = root.slice(0, -name.length);
  for (const dep of [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.peerDependencies ?? {})]) {
    if (!pkg.peerDependenciesMeta?.[dep]?.optional) packDependency(siblings, dep);
  }
  for (const dep of Object.keys(pkg.optionalDependencies ?? {})) overrides[dep] = '-';
}
packDependency('node_modules', 'typescript');
for (const name of ['ws', '@botiverse/oar']) packDependency(host + '/node_modules', name);
write('dependencies.json', Object.fromEntries(versions));
console.log('offline dependencies', versions.size);

const project = { private: true, type: 'module', packageManager: 'pnpm@11.9.0' };
const author = read(echo + '/package.json');
write('author/package.json', { ...author, ...project, devDependencies: { [sdk]: '1.0.0', typescript: versions.get('typescript') } });
write('author/pnpm-workspace.yaml', { offline: true, ignoreScripts: true, overrides: { [sdk]: overrides[sdk], typescript: overrides.typescript } });
for (const name of ['tsconfig.json', 'src/index.ts']) cpSync(join(echo, name), join(out, 'author', name));

write('fixture/package.json', { ...project, name: 'fixture-questions', version: '1.0.0', exports: './question-direct.mjs' });
for (const name of ['question-direct', 'orphan']) cpSync(host + '/test/' + name + '.mjs', join(out, 'fixture', name + '.mjs'));
run('pnpm', '--dir', join(out, 'fixture'), 'pack', '--pack-destination', out);
write('lab/package.json', { ...project, dependencies: {
  '@aiclaw/host': 'file:../aiclaw-host-1.0.0.tgz', [sdk]: '1.0.0',
  '@botiverse/oar': versions.get('@botiverse/oar'), ws: versions.get('ws'), zod: versions.get('zod'),
  'fixture-questions': 'file:../fixture-questions-1.0.0.tgz',
}, devDependencies: { typescript: versions.get('typescript') } });
write('lab/smoke.json', {
  pin: { id: 'example.echo', package: author.name, version: author.version, export: 'adapter' },
  frameworkId: 'echo', model: 'echo', text: '你好', expected: '你好', capabilities: ['textDelta'],
});
write('lab/pnpm-workspace.yaml', { overrides, offline: true, ignoreScripts: true });
for (const name of ['mock-server', 'markdown-store', 'images', 'social', 'groups', 'channels', 'management',
  'question-rpc', 'preview-store', 'history-rpc', 'question-runtime', 'orphan']) {
  cpSync(host + '/test/' + name + '.mjs', join(out, 'lab', name + '.mjs'));
}
for (const name of ['compat.mjs', 'consumer.ts']) cpSync(host + '/compat/' + name, join(out, 'lab', name));
cpSync(host + '/examples/question-client.mjs', join(out, 'lab/question-client.mjs'));
cpSync(host + '/compat/offline.cjs', join(out, 'offline.cjs'));
cpSync(host + '/compat/pnpm-check.sh', join(out, 'pnpm-check.sh'));
cpSync(host + '/compat/verify.sh', join(out, 'verify.sh'));
run('tar', 'cf', out + '.tar', ...tarFlags, '-C', out, 'author', 'lab', 'deps', 'dependencies.json', 'pnpm-check.sh', 'verify.sh', 'offline.cjs',
  'aiclaw-host-adapter-sdk-1.0.0.tgz', 'aiclaw-host-1.0.0.tgz', 'example-aiclaw-echo-1.0.0.tgz', 'fixture-questions-1.0.0.tgz');
