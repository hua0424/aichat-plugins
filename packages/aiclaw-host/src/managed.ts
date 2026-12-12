import { fork } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Command } from './executor.js';
import type { End, Ready } from '@aiclaw/host-adapter-sdk';

type Reply = { type: 'probe'; ready: Ready } |
  { type: 'opened'; key: object; nativeRef?: string } |
  { type: 'ended'; key: object; end: End };
type ProcessIdentity = { pid: number; parent: number; group: number; start: string };
export type ExecutorIdentity = ProcessIdentity & { bootId: string };
type Hooks = { prepared?: (identity: ExecutorIdentity) => void; opened?: (nativeRef?: string) => void };

function identity(pid: number): ProcessIdentity | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { pid, parent: Number(fields[1]), group: Number(fields[2]), start: fields[19] };
  } catch { return undefined; }
}

function terminate(original: ProcessIdentity | undefined, pid: number) {
  if (original && identity(pid)?.start === original.start) {
    // Cover observable descendants that start a separate process group.
    const table = readdirSync('/proc').filter(path => /^\d+$/.test(path))
      .flatMap(path => identity(Number(path)) ?? []);
    const children = new Map<number, ProcessIdentity[]>([[pid, []]]);
    for (const item of table) {
      const peers = children.get(item.parent) ?? [];
      peers.push(item);
      children.set(item.parent, peers);
    }
    const kill = (parent: number) => {
      for (const descendant of children.get(parent) ?? []) {
        kill(descendant.pid);
        if (identity(descendant.pid)?.start === descendant.start) {
          try { process.kill(descendant.pid, 'SIGKILL'); } catch { /* already stopped */ }
        }
      }
    };
    kill(pid);
    if (identity(pid)?.start === original.start) {
      try { process.kill(-original.group, 'SIGKILL'); } catch { /* already stopped */ }
    }
  }
}

export function managed(command: Command, timeoutMs: number, hooks: Hooks = {}): Promise<Reply | undefined> {
  if (process.platform !== 'linux') throw Error('Managed execution requires Linux process groups');
  const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const keys = ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TMPDIR'];
  const env = Object.fromEntries(keys.flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
  const child = fork(fileURLToPath(new URL('./executor.js', import.meta.url)), [], {
    detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env, execArgv: ['--experimental-import-meta-resolve'],
    serialization: 'advanced',
  });
  return new Promise(resolve => {
    let original: ProcessIdentity | undefined;
    let reply: Reply | undefined;
    let opened = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) terminate(original, child.pid);
    }, timeoutMs);
    child.once('spawn', () => {
      try {
        original = child.pid && identity(child.pid) || undefined;
        if (!original || original.group !== original.pid) throw Error('Executor group unavailable');
        hooks.prepared?.({ ...original, bootId });
        child.send(command, error => { if (error && child.connected) child.disconnect(); });
      } catch { if (child.connected) child.disconnect(); }
    });
    child.on('message', (message: Reply) => {
      if (!message || timedOut || reply) return;
      if (command.type === 'probe' && message.type === 'probe') reply = message;
      if (command.type !== 'go' || !('key' in message) ||
          JSON.stringify(message.key) !== JSON.stringify(command.key)) return;
      if (message.type === 'opened' && !opened) {
        opened = true;
        try {
          hooks.opened?.(message.nativeRef);
          child.send('start', () => {});
        } catch { if (child.connected) child.disconnect(); }
      }
      if (message.type === 'ended' && opened) reply = message;
    });
    child.once('error', () => { clearTimeout(timer); resolve(undefined); });
    child.once('close', code => {
      clearTimeout(timer);
      if (!original || code !== 0 || timedOut) return resolve(undefined);
      try { process.kill(-original.group, 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return resolve(reply);
      }
      resolve(undefined);
    });
  });
}
