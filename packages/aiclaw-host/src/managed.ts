import { fork, type ChildProcess } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { endRef, reusableEcho, runKey, sessionIdentity, type Command, type Go } from './execution.js';
import type { Social, SocialRequest, End, Ready, RunKey } from '@aiclaw/host-adapter-sdk';
import type { QuestionCommand, QuestionUpdate } from './questions.js';
import type { PreviewUpdate } from './run-preview.js';

type Reply = { type: 'social'; key: RunKey; seq: number; request: SocialRequest } |
  { type: 'probe'; ready: Ready } |
  { type: 'unsupported'; key: RunKey } |
  { type: 'opened'; key: RunKey; nativeRef?: string } |
  { type: 'question'; key: RunKey; update: QuestionUpdate } |
  { type: 'preview'; key: RunKey; update: PreviewUpdate } |
  { type: 'ended'; key: RunKey; end: End; idle: boolean };
export type ProcessIdentity = { pid: number; parent: number; group: number; session: number; start: string };
export type ExecutorIdentity = ProcessIdentity & { bootId: string; attempt?: string; executionId?: string };
type Hooks = {
  social?: Social;
  skipStart?: () => boolean;
  permit?: (stage: 'go' | 'start') => Promise<void>;
  prepared?: (identity: ExecutorIdentity) => void; opened?: (nativeRef?: string) => boolean;
  question?: (update: QuestionUpdate) => void;
  preview?: (update: PreviewUpdate) => void };

export function identity(pid: number): ProcessIdentity | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (fields[0] === 'Z' || !fields[19]) return;
    return { pid, session: Number(fields[3]), parent: Number(fields[1]), group: Number(fields[2]), start: fields[19] };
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

export class ManagedExecutor {
  readonly #child: ChildProcess;
  readonly #spawned: Promise<ExecutorIdentity | undefined>;
  readonly #stopped: Promise<boolean>;
  #original?: ExecutorIdentity;
  #idle?: string;
  #closing = false;
  #unverified = false;

  constructor() {
    if (process.platform !== 'linux') throw Error('Managed execution requires Linux process groups');
    const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const keys = ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TMPDIR'];
    const env = Object.fromEntries(keys.flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
    const child = this.#child = fork(fileURLToPath(new URL('./executor.js', import.meta.url)), [], {
      detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env, execArgv: ['--experimental-import-meta-resolve'],
      serialization: 'advanced',
    });
    this.#spawned = new Promise(resolve => {
      child.once('spawn', () => {
        const original = child.pid ? identity(child.pid) : undefined;
        if (original && original.group === original.pid) this.#original = { ...original, bootId };
        resolve(this.#original);
      });
      child.once('error', () => resolve(undefined));
    });
    this.#stopped = new Promise(resolve => {
      child.once('close', code => {
        this.#closing = true;
        const original = this.#original;
        if (original) {
          try { process.kill(-original.group, 0); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') return resolve(code === 0);
          }
        }
        resolve(false);
      });
    });
  }

  get available() {
    const original = this.#original;
    if (this.#closing || !this.#child.connected || !original) return false;
    const current = identity(original.pid);
    return current?.start === original.start && current.parent === process.pid && current.group === original.group;
  }

  matches(command: Go) {
    return this.available && this.#idle === sessionIdentity(command) && reusableEcho(command);
  }

  #alone() {
    const original = this.#original!;
    return !readdirSync('/proc').filter(path => /^\d+$/.test(path)).some(path => {
      const member = identity(Number(path));
      return member && member.pid !== original.pid &&
        (member.parent === original.pid || member.group === original.group);
    });
  }

  #send(message: object) {
    this.#child.send(message, error => { if (error) this.#kill(); });
  }

  question(key: RunKey, command: QuestionCommand) {
    if (this.available) this.#send({ type: 'question', key, command });
  }

  #kill() {
    if (!this.#original || !this.#child.pid) this.#child.kill('SIGKILL');
    else terminate(this.#original, this.#child.pid);
  }

  async close() {
    if (this.#unverified) return false;
    if (this.#closing) return this.#stopped;
    this.#closing = true;
    if (this.#child.connected) this.#send({ type: 'close' });
    const timer = setTimeout(() => this.#kill(), 2_000);
    try { return await this.#stopped; }
    finally { clearTimeout(timer); }
  }

  async run(command: Command, timeoutMs: number, hooks: Hooks = {}): Promise<Reply | undefined> {
    const original = await this.#spawned;
    if (!original || !this.available) return;
    if (this.#idle && (command.type !== 'go' || !this.matches(command))) throw Error('Session mismatch');
    if (hooks.permit) {
      await hooks.permit('go');
      if (!this.available) return;
    }
    hooks.prepared?.(original);
    this.#idle = undefined;
    const child = this.#child;
    let reply: Reply | undefined;
    let opened = false;
    let started: boolean | undefined;
    let timedOut = false;
    let finish: (value: Reply | undefined) => void;
    const finished = new Promise<Reply | undefined>(resolve => { finish = resolve; });
    const uncertain = () => {
      // Observation timed out or a supposedly idle unit still has workers.
      // Retain the slot and leave disposition to local reconcile.
      this.#unverified = this.#closing = true;
      child.unref();
      child.channel?.unref();
      finish(undefined);
    };
    const onClose = () => {
      void this.#stopped.then(clean => finish(clean && !timedOut && (reply?.type !== 'ended' || !reply.idle) ? reply : undefined));
    };
    const onMessage = async (message: Reply) => {
      if (!message || timedOut || reply || this.#closing) return;
      if (command.type === 'probe' && message.type === 'probe') reply = message;
      if (command.type !== 'go' || !('key' in message) || runKey(message.key) !== runKey(command.key)) return;
      if (message.type === 'unsupported' && !opened && command.input.images.length) reply = message;
      if (message.type === 'opened' && !opened) {
        opened = true;
        try {
          if (hooks.permit && !hooks.skipStart?.()) {
            try { await hooks.permit('start'); }
            catch (error) {
              // Only an independently confirmed pre-start interruption allows a skip.
              if (!hooks.skipStart?.()) throw error;
            }
          }
          if (!this.available) return;
          started = hooks.opened?.(message.nativeRef) !== false;
          this.#send({ type: 'start', key: command.key, skip: !started });
        } catch { void this.close(); }
      }
      if (message.type === 'social' && started && hooks.social) {
        const result = await hooks.social(message.request).catch(() => ({ error: 'UNAVAILABLE' }));
        if (!reply && this.available) this.#send({ type: 'social', key: command.key, seq: message.seq, result });
      }
      if (message.type === 'question' && started) {
        try { hooks.question?.(message.update); }
        catch { void this.close(); }
      }
      if (message.type === 'preview' && started && command.preview) hooks.preview?.(message.update);
      if (message.type === 'ended' && started !== undefined) {
        if (!started && (message.idle || message.end.kind !== 'aborted')) return;
        reply = message;
        if (message.idle && reusableEcho(command) && message.end.kind !== 'unknown' &&
            message.end.evidence.ref === endRef(command.key)) {
          try {
            if (this.#alone()) {
              this.#idle = sessionIdentity(command);
              finish(message);
              return;
            }
          } catch { /* unverified process tree */ }
          uncertain();
        }
      }
    };
    child.on('message', onMessage);
    child.once('close', onClose);
    const timer = setTimeout(() => {
      timedOut = true;
      if (command.type === 'probe') this.#kill();
      else uncertain();
    }, timeoutMs);
    try {
      this.#send(command);
      return await finished;
    } finally {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('close', onClose);
    }
  }
}

export async function managed(command: Extract<Command, { type: 'probe' }>, timeoutMs: number) {
  const executor = new ManagedExecutor();
  try { return await executor.run(command, timeoutMs); }
  finally { await executor.close(); }
}
