// Test-only preload for one CLI process. Drive its existing tick, including
// ping/pong and flush, without changing RPC, probe or executor timers.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createInterface } from 'node:readline';
let instant = 0;
performance.now = () => instant;
let missed = false;
const read = fs.readFileSync;
fs.readFileSync = (path, ...args) => {
  if (!missed && instant === 60_000 && String(path).endsWith('/children')) {
    missed = true;
    throw Error('one diagnostic sample unavailable');
  }
  return read(path, ...args);
};
syncBuiltinESMExports();
const interval = globalThis.setInterval;
globalThis.setInterval = (fn, ms, ...args) => {
  if (ms !== 250) return interval(fn, ms, ...args);
  const commands = createInterface({ input: process.stdin });
  commands.on('line', line => {
    instant = Number(line);
    fn();
    if (instant === 60_000 && !missed) throw Error('sample not exercised');
    process.stdout.write('tick ' + line + '\n');
  });
  process.stdin.unref();
  return interval(() => {}, 2 ** 30);
};
