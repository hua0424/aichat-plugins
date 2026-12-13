import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { world } from './host-fixture.mjs';

test('SPI discovery rejects incompatible exports and invalid probe success without opening sessions', async t => {
  const w = await world(t);
  const pin = w.installCodex('fixture');
  w.config(w.configPath, { enabledAdapters: [pin], aiclawV2: w.base({ frameworkId: 'codex', model: 'fixture' }) });
  const dir = join(w.root, 'node_modules', 'fixture');
  for (const change of ['spiVersion: 2', 'open: null', 'frameworks: [f, f]', 'frameworks: [{ id: "codex" }]',
    'probe: async () => ({ ...ready, ok: "false" })']) {
    writeFileSync(join(dir, 'index.js'), `
      const f = { id: 'codex', capabilities: [] };
      const ready = { ok: true, nativeVersion: '1', installationId: 'local', capabilities: [] };
      export const adapter = { spiVersion: 1, id: 'fixture', frameworks: [f],
        async probe() { return ready; }, async open() {}, ${change} };
    `);
    const proc = w.launch(['configure', '--adapter', pin.id]);
    assert.equal((await proc.done)[0], 1, change);
    assert.equal(w.settings(w.configPath).agentDefaults, undefined);
  }
});

test('CLI discovery fingerprints local installation paths and intersects advertised capabilities', async t => {
  const w = await world(t);
  const pin = w.installEcho();
  w.config(w.configPath, { enabledAdapters: [pin], aiclawV2: w.base({ frameworkId: 'echo', model: 'echo' }) });
  const dir = join(w.root, 'node_modules', pin.package);
  writeFileSync(join(dir, 'index.js'), `
    export const adapter = { spiVersion: 1, id: 'example.echo',
      frameworks: [{ id: 'echo', capabilities: ['textDelta', 'questions'] }],
      async probe() { return { ok: true, nativeVersion: '1', installationId: 'synthetic-private-id',
        capabilities: ['textDelta', 'questions', 'social', 'unknown'] }; }, async open() {} };
  `);
  const proc = w.launch(['discover']);
  assert.equal((await proc.done)[0], 0);
  assert.ok(!proc.output().includes(w.root));
  assert.ok(!proc.output().includes('synthetic-private-id'));
  const { ready } = JSON.parse(proc.output()).find(item => item.pin.id === pin.id);
  assert.match(ready.installationId, /^sha256:[a-f0-9]{64}$/);
  assert.deepEqual(ready.capabilities, ['textDelta']);
  assert.equal(ready.questionMode, 'unverified');
});
