import { WindowsJob } from './windows.js';
import { execFileSync, fork, type ChildProcess } from 'node:child_process';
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
export type ExecutorIdentity = ProcessIdentity & { bootId: string; jobPeak?: number; attempt?: string; executionId?: string };
type Hooks = {
  social?: Social;
  skipStart?: () => boolean;
  permit?: (stage: 'go' | 'start') => Promise<void>;
  onJobCount?: (count: number) => void;
  prepared?: (identity: ExecutorIdentity) => void; opened?: (nativeRef?: string) => boolean;
  question?: (update: QuestionUpdate) => void;
  preview?: (update: PreviewUpdate) => void };

function macProcesses(pid?: number): ProcessIdentity[] {
  // lstart is second-resolution. Use it only for a still attached child,
  // never as a handle for reconcile or for signalling an orphan.
  const rows = execFileSync('/bin/ps', [...(pid ? ['-p', String(pid)] : ['-ax']),
    '-o', 'pid=,ppid=,pgid=,state=,lstart='], { env: { LC_ALL: 'C' }, encoding: 'utf8', timeout: 1500 });
  return rows.trim().split(/\n/).flatMap(row => {
    const [id, parent, group, state, ...time] = row.trim().split(/\s+/);
    if (!state || time.length !== 5 || !Number.isInteger(Number(group))) throw Error('Unknown ps format');
    return state.startsWith('Z') ? [] : [{ pid: Number(id), parent: Number(parent), group: Number(group),
      session: 0, start: time.join(' ') }];
  });
}

export function identity(pid: number): ProcessIdentity | undefined {
  try {
    if (process.platform === 'darwin') return macProcesses(pid).find(item => item.pid === pid);
    if (process.platform !== 'linux') return;
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (fields[0] === 'Z' || !fields[19]) return;
    return { pid, session: Number(fields[3]), parent: Number(fields[1]), group: Number(fields[2]), start: fields[19] };
  } catch { return undefined; }
}

export class ManagedExecutor {
  readonly #child: ChildProcess | WindowsJob;
  readonly #spawned: Promise<ExecutorIdentity | undefined>;
  readonly #stopped: Promise<boolean>;
  #original?: ExecutorIdentity;
  #idle?: string;
  #closing = false;
  #unverified = false;

  constructor() {
    const keys = ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TMPDIR'];
    const script = fileURLToPath(new URL('./executor.js', import.meta.url));
    if (process.platform === 'win32') keys.push('SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA');
    const env = Object.fromEntries(keys.flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
    if (process.platform === 'win32') {
      const job = this.#child = new WindowsJob(script, env);
      this.#spawned = job.ready.then(unit => this.#original = unit);
      this.#stopped = new Promise(resolve => job.once('close', code => {
        this.#closing = true;
        resolve(Boolean(this.#original && code === 0));
      }));
      return;
    }
    if (!['linux', 'darwin'].includes(process.platform)) throw Error('Unsupported platform');
    const bootId = process.platform === 'linux' ? readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() :
      execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8', timeout: 1500 }).trim();
    const child = this.#child = fork(script, [], {
      detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env, execArgv: ['--experimental-import-meta-resolve'],
      serialization: 'advanced',
    });
    this.#spawned = new Promise(resolve => {
      child.once('spawn', () => {
        const original = child.pid ? identity(child.pid) : undefined;
        if (original && original.parent === process.pid && original.group === original.pid &&
            (process.platform === 'darwin' || original.session === original.pid)) this.#original = { ...original, bootId };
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
    if (this.#child instanceof WindowsJob) return true;
    const current = identity(original.pid);
    return current?.start === original.start && current.parent === process.pid && current.group === original.group;
  }

  matches(command: Go) {
    return this.available && this.#idle === sessionIdentity(command) && reusableEcho(command);
  }

  async #alone() {
    if (this.#child instanceof WindowsJob) return await this.#child.members() === 1 && this.available;
    const original = this.#original!;
    if (process.platform === 'darwin') {
      const table = macProcesses();
      return table.some(item => item.pid === original.pid && item.start === original.start) &&
        !table.some(item => item.pid !== original.pid && (item.parent === original.pid || item.group === original.group));
    }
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
    if (this.#child instanceof WindowsJob) return this.#child.kill();
    // Never enumerate arbitrary descendants and signal numeric PIDs. Only
    // target the private group while its original child leader is attached.
    const unit = this.#original;
    const current = unit && identity(unit.pid);
    if (unit && current && current.parent === process.pid && current.start === unit.start &&
        current.group === unit.pid && current.session === unit.session && this.#child.exitCode === null &&
        this.#child.signalCode === null) {
      try { process.kill(-unit.pid, 'SIGKILL'); return; } catch { /* child exited */ }
    }
    this.#child.kill('SIGKILL');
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

  async run(command: Command, hooks: Hooks, probeTimeoutMs?: number): Promise<Reply | undefined> {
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
    // A matching completed turn can supply an outbox even if close() cannot
    // attest that all work stopped. Never infer cancellation from a lost unit.
    const final = () => reply?.type === 'ended' && !reply.idle && reply.end.kind === 'completed' ? reply : undefined;
    const uncertain = () => {
      // Retain the slot and leave disposition to local reconcile.
      this.#unverified = this.#closing = true;
      child.unref();
      if (!(child instanceof WindowsJob)) child.channel?.unref();
      finish(final());
    };
    // Only bound teardown after a terminal frame or actual local transport /
    // process loss. Keep draining messages until close, including after exit.
    let drain: NodeJS.Timeout | undefined;
    const draining = () => {
      if (command.type === 'go') drain ??= setTimeout(uncertain, 2_000);
    };
    const onDisconnect = () => {
      // EOF follows the last readable message. A live leader can outlast IPC.
      if (command.type === 'go' && !reply) uncertain();
    };
    const onClose = () => {
      void this.#stopped.then(clean => {
        if (!clean) return finish(final());
        finish(timedOut || (reply?.type === 'ended' && reply.idle) ? undefined : reply);
      });
    };
    const onMessage = async (message: Reply) => {
      if (!message || timedOut || reply || this.#closing) return;
      if (command.type === 'probe' && message.type === 'probe') reply = message;
      if (command.type !== 'go') return;
      if (message.type === 'ended' || message.type === 'unsupported') draining();
      if (!('key' in message) || !message.key || runKey(message.key) !== runKey(command.key)) {
        if (message.type === 'opened') draining();
        return;
      }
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
          if (!this.available) return draining();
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
        if (typeof message.idle !== 'boolean' || !message.end || message.end.kind === 'unknown' ||
            message.end.evidence?.ref !== endRef(command.key) ||
            (!started && (message.idle || message.end.kind !== 'aborted'))) return;
        reply = message;
        if (message.idle && reusableEcho(command)) {
          try {
            if (await this.#alone() && !this.#closing) {
              this.#idle = sessionIdentity(command);
              finish(message);
              return;
            }
          } catch { /* unverified process tree */ }
          uncertain();
        }
      }
    };
    // A positive sample is diagnostic only. Slot release still requires
    // the launcher to observe zero members after a clean executor exit.
    const watch = child instanceof WindowsJob && hooks.onJobCount ? setInterval(async () => {
      const count = await child.members();
      if (count > 0 && !this.#closing) hooks.onJobCount?.(count);
    }, 250) : undefined;
    child.on('message', onMessage);
    child.once('close', onClose);
    child.once('disconnect', onDisconnect);
    child.once('exit', draining);
    const timer = command.type === 'probe' ? setTimeout(() => {
      timedOut = true;
      this.#kill();
    }, probeTimeoutMs) : undefined;
    try {
      this.#send(command);
      return await finished;
    } finally {
      clearTimeout(timer);
      clearTimeout(drain);
      clearInterval(watch);
      child.off('disconnect', onDisconnect);
      child.off('exit', draining);
      child.off('message', onMessage);
      child.off('close', onClose);
    }
  }
}

export async function managed(command: Extract<Command, { type: 'probe' }>, timeoutMs: number) {
  const executor = new ManagedExecutor();
  try { return await executor.run(command, {}, timeoutMs); }
  finally { await executor.close(); }
}
