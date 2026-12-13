import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { npmNodeBin } from '../dist/index.js';
import { world, secret } from './host-fixture.mjs';

test('doctor reports a missing default and does not disclose paths or credentials', async t => {
  const w = await world(t);
  const pin = w.installEcho();
  w.config(w.configPath, { enabledAdapters: [pin], aiclawV2: w.base({ frameworkId: 'echo', model: 'echo' }),
    agentDefaults: { echo: { frameworkId: 'echo', adapterId: 'missing' } } });
  const proc = w.launch(['doctor']);
  assert.equal((await proc.done)[0], 1);
  assert.deepEqual(JSON.parse(proc.output()).adapters, [{ id: pin.id, version: pin.version }]);
  for (const needle of [secret, w.root]) assert(!proc.output().includes(needle));
});

test('local npm bin resolution rejects swapped links and unrelated package entries', async t => {
  const w = await world(t);
  const modules = join(w.root, 'node_modules');
  mkdirSync(join(modules, '.bin'), { recursive: true });
  mkdirSync(join(modules, 'fake'));
  const pkg = { name: 'fake', version: '1.0.0', bin: { fake: 'cli.js' } };
  const save = () => writeFileSync(join(modules, 'fake/package.json'), JSON.stringify(pkg));
  save();
  writeFileSync(join(modules, 'fake/cli.js'), '#!/usr/bin/env node\n');
  symlinkSync('../fake/package.json', join(modules, '.bin/fake'));
  const resolve = () => npmNodeBin(modules, 'fake', '1.0.0', 'fake');
  assert.throws(resolve);
  pkg.bin.fake = '../cli.js';
  save();
  assert.throws(resolve, /Invalid package/);
});

test('an observed child outside the POSIX group invalidates probe success', async t => {
  const w = await world(t);
  const pin = w.installEcho();
  w.config(w.configPath, { enabledAdapters: [pin], aiclawV2: w.base({ frameworkId: 'echo', model: 'echo' }) });
  writeFileSync(join(w.root, 'node_modules', pin.package, 'index.js'), `
    import { spawn } from 'node:child_process';
    export const adapter = { spiVersion: 1, id: 'example.echo',
      frameworks: [{ id: 'echo', capabilities: [] }], async open() {},
      async probe() {
        spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 500)'], { detached: true, stdio: 'ignore' });
        return { ok: true, installationId: 'local', nativeVersion: '1', capabilities: [] };
      } };
  `);
  const proc = w.launch(['doctor']);
  assert.equal((await proc.done)[0], 1);
  assert.deepEqual(JSON.parse(proc.output()).adapters, []);
});
