// The synthetic child exits on fixture teardown even if the assertion path fails.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export function leaveWorker(cwd) {
  spawn(process.execPath, ['-e', `
    const { existsSync, writeFileSync } = require('node:fs');
    const until = Date.now() + 900000;
    setInterval(() => {
      if (!existsSync('config.jsonc') || Date.now() > until) process.exit(0);
      writeFileSync('child-pulse', String(Date.now()));
    }, 100);
  `], { cwd, stdio: 'ignore' });
  setInterval(() => {
    if (existsSync(join(cwd, 'exit-executor'))) process.exit(1);
  }, 40);
}
