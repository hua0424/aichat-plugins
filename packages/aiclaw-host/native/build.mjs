import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (process.platform === 'win32') {
  if (process.arch !== 'x64') throw Error('Windows x64 build required');
  const scratch = mkdtempSync(join(tmpdir(), 'aiclaw-build-'));
  try {
    execFileSync(join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
      ['/nologo', '/platform:x64', '/optimize+', '/debug-', '/out:dist/job.exe', 'native/Job.cs'],
      { stdio: 'inherit', env: { ...process.env, TEMP: scratch, TMP: scratch, TMPDIR: scratch } });
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
