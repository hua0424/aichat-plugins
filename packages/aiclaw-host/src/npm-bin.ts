import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

// Only local npm installs with a pinned Node shebang. No PATH search, shell
// evaluation or execution of batch text. Unknown shim revisions fail closed.
export function npmNodeBin(modules: string, name: string, version: string, bin: string) {
  if (!isAbsolute(modules) || !/^(?:@[a-z0-9_-]+\/)?[a-z0-9_-]+$/.test(name) ||
      !/^[a-z0-9_-]+$/.test(bin)) throw Error('Invalid bin');
  modules = realpathSync(modules);
  function checked(path: string, directory = false) {
    const stat = lstatSync(path);
    if (!(directory ? stat.isDirectory() : stat.isFile()) || realpathSync(path) !== path)
      throw Error('Escaped npm path');
    return path;
  }
  const dir = checked(join(modules, name), true);
  const bins = checked(join(modules, '.bin'), true);
  const pkg = JSON.parse(readFileSync(checked(join(dir, 'package.json')), 'utf8'));
  const target = pkg.bin?.[bin];
  if (pkg.name !== name || pkg.version !== version || typeof target !== 'string' ||
      !/^(?:[\w-]+\/)*[\w-]+\.(?:mjs|cjs|js)$/.test(target)) throw Error('Invalid package or version');
  const file = checked(join(dir, target));
  const link = join(bins, bin);
  if (!/^#!\/usr\/bin\/env node\r?\n/.test(readFileSync(file, 'utf8')))
    throw Error('Unsupported entry');
  if (process.platform === 'win32') {
    const shim = readFileSync(checked(link + '.cmd'), 'utf8');
    const path = join('..', name, target);
    // npm 11.9.0 cmd-shim template, including CRLF and final argument forwarding.
    const digest = createHash('sha256').update(shim.replace(path, 'TARGET')).digest('hex');
    if (!shim.includes(path) || existsSync(join(modules, '.bin/node.exe')) ||
        digest !== 'f7e381b680dca0deb29f624ac4c4fba72fdd6a5208df9733287f931411ae93bd')
      throw Error('Unsupported npm shim');
  } else if (realpathSync(link) !== file) throw Error('Wrong npm link');
  return { executable: process.execPath, file };
}
