import assert from 'node:assert/strict';
import fs, { linkSync, lstatSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { JobCounts } from '../dist/windows.js';
import { verifiedFile } from '../dist/markdown-result.js';
import { npmNodeBin } from '../dist/index.js';
import { inventory, tar, verifyArchive } from '../native/archive.mjs';
import { world } from './host-fixture.mjs';

test('pack materializes deduplicated inputs and rejects incomplete, linked and duplicate archives', t => {
  const root = fs.mkdtempSync(join(process.env.TMPDIR || '/tmp', 'archive-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  const staged = join(root, 'staged');
  mkdirSync(source);
  mkdirSync(staged);
  writeFileSync(join(source, 'a'), 'data', { mode: 0o700 });
  linkSync(join(source, 'a'), join(source, 'b'));
  const inode = (dir, file) => lstatSync(join(dir, file), { bigint: true }).ino;
  assert.equal(inode(source, 'a'), inode(source, 'b'));
  const files = inventory(source, staged);
  assert.deepEqual(inventory(staged), files);
  assert.notEqual(inode(staged, 'a'), inode(staged, 'b'));
  assert(lstatSync(join(staged, 'b')).mode & 0o100);
  const file = join(root, 'test.tgz');
  function pack(cwd, names, prefix = 'package') {
    tar.c({ cwd, file, prefix, sync: true, gzip: true }, names);
    verifyArchive(file, files);
  }
  pack(staged, ['a', 'b']);
  assert.throws(() => pack(source, ['a', 'b']), /archive type/);
  assert.throws(() => pack(staged, ['a']));
  assert.throws(() => pack(staged, ['a', 'a']), /Duplicate/);
  assert.throws(() => pack(staged, ['a', 'b'], '../package'));
  writeFileSync(join(staged, 'a'), 'DATA');
  assert.throws(() => pack(staged, ['a', 'b']));
  symlinkSync('a', join(source, 'c'));
  assert.throws(() => pack(source, ['c']), /archive type/);
  assert.throws(() => inventory(source), /Unexpected link/);
});

test('npm bin accepts an absolute root alias but rejects linked package paths and bins', async t => {
  const w = await world(t);
  const root = join(w.root, '中文 space');
  const alias = join(w.root, '别名 node_modules');
  mkdirSync(join(root, 'fake'), { recursive: true });
  mkdirSync(join(root, '.bin'));
  symlinkSync(root, alias, 'dir');
  const pkg = { name: 'fake', version: '1.0.0', bin: { fake: 'cli.js' } };
  writeFileSync(join(root, 'fake/package.json'), JSON.stringify(pkg));
  writeFileSync(join(root, 'fake/cli.js'), '#!/usr/bin/env node\n');
  symlinkSync('../fake/cli.js', join(root, '.bin/fake'));
  const bin = (path = alias, version = pkg.version) => npmNodeBin(path, 'fake', version, 'fake');
  assert.equal(bin().file, fs.realpathSync(join(root, 'fake/cli.js')));
  assert.throws(() => bin('node_modules'));
  assert.throws(() => bin(alias, '1.0.1'));
  for (const path of ['fake/package.json', 'fake/cli.js', '.bin', 'fake']) {
    const original = join(root, path);
    const outside = join(w.root, 'outside');
    renameSync(original, outside);
    symlinkSync(outside, original);
    assert.throws(() => bin(), /Escaped/);
    fs.unlinkSync(original);
    renameSync(outside, original);
  }
});

test('doctor rejects a default for a different framework but respects an explicit adapter', async t => {
  const w = await world(t);
  const pin = w.installEcho();
  for (const explicit of [false, true]) {
    const agent = { frameworkId: 'echo', model: 'echo', ...(explicit && { adapterId: pin.id }) };
    w.config(w.configPath, { enabledAdapters: [pin], aiclawV2: w.base(agent),
      agentDefaults: { echo: { frameworkId: 'other', adapterId: pin.id } } });
    assert.equal((await w.launch(['doctor']).done)[0], explicit ? 0 : 1);
  }
});

test('descriptor identity preserves adjacent values above Number.MAX_SAFE_INTEGER', async t => {
  const w = await world(t);
  const path = join(w.root, 'result');
  writeFileSync(path, 'result', { mode: 0o400 });
  const metadata = { byteSize: 6, contentSha256: createHash('sha256').update('result').digest('hex') };
  const { lstatSync: before, fstatSync: after } = fs;
  const high = 2n ** 54n;
  assert.equal(Number(high), Number(high + 1n));
  try {
    for (const key of ['ino', 'dev']) {
      fs.lstatSync = (...args) => Object.assign(before(...args), { [key]: high });
      fs.fstatSync = (...args) => Object.assign(after(...args), { [key]: high + 1n });
      syncBuiltinESMExports();
      assert.equal(verifiedFile(path, metadata), undefined);
      fs.fstatSync = (...args) => Object.assign(after(...args), { [key]: high });
      syncBuiltinESMExports();
      fs.closeSync(verifiedFile(path, metadata));
    }
  } finally {
    Object.assign(fs, { lstatSync: before, fstatSync: after });
    syncBuiltinESMExports();
  }
});

test('Job count sample expires without termination, late replies cannot certify independent idle', async () => {
  const counts = new JobCounts();
  const requests = [];
  const write = line => requests.push(line);
  const delayed = counts.request(write);
  const idle = counts.request(write);
  assert.equal(await delayed, -1);
  counts.receive('1 1');
  assert.equal(await idle, -1);
  const current = counts.request(write);
  counts.receive('2 1');
  counts.receive('3 4');
  assert.equal(await current, 4);
  const final = counts.request(write);
  counts.receive('4 1');
  assert.equal(await final, 1);
  const closing = counts.request(write);
  counts.close();
  assert.equal(await closing, -1);
  assert.deepEqual(requests, [1, 2, 3, 4, 5].map(id => 'count ' + id + '\n'));
});

test('unavailable idle membership evidence retains the real Host slot', async t => {
  const w = await world(t);
  const pin = w.installEcho();
  const preload = join(w.root, 'unknown.mjs');
  writeFileSync(preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const read = fs.readdirSync;
    fs.readdirSync = (path, ...args) => {
      if (path === '/proc') throw Error('unavailable');
      return read(path, ...args);
    };
    syncBuiltinESMExports();
  `);
  w.config(w.configPath, { enabledAdapters: [pin], aiclawV2: w.base({ adapterId: pin.id, frameworkId: 'echo', model: 'echo' }) });
  await w.start({ preload }).ready();
  const record = w.mock.trigger({ deliveryId: 'idle', text: 'hello' });
  await w.waitDelivery('idle', item => item.phase === 'recovering');
  assert.equal(w.ledger().sessions['#room'].slot, record.runId);
  assert.equal(record.final, undefined);
});
