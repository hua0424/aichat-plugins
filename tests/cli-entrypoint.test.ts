import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('aichat-host --help prints usage through a symlink', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aichat-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'aichat-host');
  try {
    symlinkSync(new URL('../src/cli/main.js', import.meta.url), bin, 'file');
  } catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') {
      return t.skip('Creating file symlinks requires Windows symlink privileges');
    }
    throw error;
  }

  const output = execFileSync(process.execPath, [bin, '--help'], { encoding: 'utf8' });
  assert.match(output, /^Usage: aichat-host <command>$/m);
});
