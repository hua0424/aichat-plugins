import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

if (process.platform === 'win32') {
  if (process.arch !== 'x64') throw Error('Windows x64 build required');
  execFileSync(join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
    ['/nologo', '/platform:x64', '/optimize+', '/out:dist/job.exe', 'native/Job.cs'], { stdio: 'inherit' });
}
