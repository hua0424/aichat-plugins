import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { npmNodeBin } from '@aiclaw/host';

export async function tree(cwd) {
  const { executable, file } = npmNodeBin(join(cwd, '..', 'node_modules'), 'fixture-questions', '1.0.0', 'fixture-cli');
  const child = spawn(executable, [file, 'child', '中文 & space'], { cwd, stdio: 'ignore' });
  if ((await once(child, 'exit'))[0] !== 0) throw Error('worker failed');
}
