import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';

export const tar = createRequire(resolve(process.env.NPM_CLI || join(process.execPath, process.platform === 'win32'
  ? '../node_modules/npm/bin/npm-cli.js' : '../../lib/node_modules/npm/bin/npm-cli.js')))('tar');
const excluded = /(^|\/)(node_modules|test|tests|examples)(\/|$)|\.map$/;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function valid(path) {
  assert(!/[\\:\0]/.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..'),
    'Unsafe entry');
}

// Hash the original paths, including every name for the same inode. A new
// file per name keeps tar from emitting Link entries for pnpm store aliases.
export function inventory(root, destination) {
  const files = [];
  function walk(dir) {
    for (const name of readdirSync(join(root, dir)).sort()) {
      const path = dir ? dir + '/' + name : name;
      if (destination && excluded.test(path)) continue;
      valid(path);
      const source = join(root, path);
      const stat = lstatSync(source);
      if (stat.isDirectory()) {
        if (destination) mkdirSync(join(destination, path));
        walk(path);
      } else {
        assert(stat.isFile(), 'Unexpected link or special file');
        files.push([path, stat.size, sha(readFileSync(source))]);
        if (destination) {
          const target = join(destination, path);
          copyFileSync(source, target);
          chmodSync(target, stat.mode & 0o777);
        }
      }
    }
  }
  assert(lstatSync(root).isDirectory());
  walk('');
  return files.sort(compare);
}
const compare = ([a], [b]) => a < b ? -1 : a > b ? 1 : 0;

export function verifyArchive(file, expected) {
  const seen = new Set();
  const files = [];
  tar.t({ file, sync: true, strict: true, onReadEntry(entry) {
    assert(entry.type === 'File' || entry.type === 'Directory', 'Unexpected archive type');
    const name = entry.type === 'Directory' ? entry.path.replace(/\/$/, '') : entry.path;
    valid(name);
    assert(name.startsWith('package/') || (name === 'package' && entry.type === 'Directory'));
    assert(!seen.has(name), 'Duplicate archive entry');
    seen.add(name);
    if (entry.type === 'Directory') return;
    const hash = createHash('sha256');
    let length = 0;
    entry.on('data', chunk => { hash.update(chunk); length += chunk.length; });
    entry.on('end', () => files.push([name.slice(8), length, hash.digest('hex')]));
  } });
  assert.deepEqual(files.sort(compare), expected);
}
