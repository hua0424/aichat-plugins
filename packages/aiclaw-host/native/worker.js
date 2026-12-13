#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { once } from 'node:events';

const role = process.argv[2];
if (process.argv[3] !== '中文 & space') throw Error('argument corruption');
const leaf = role === 'child' && spawn(process.execPath, [fileURLToPath(import.meta.url), 'grandchild', process.argv[3]],
  { stdio: 'ignore' });
const exited = leaf && once(leaf, 'exit');
const deadline = Date.now() + 60000;
while (existsSync('config.jsonc') && !existsSync('finish') && Date.now() < deadline) {
  writeFileSync(role, JSON.stringify({ pid: process.pid, parent: process.ppid, pulse: Date.now() }));
  await wait(50);
}
if (exited && (await exited)[0] !== 0) process.exitCode = 1;
