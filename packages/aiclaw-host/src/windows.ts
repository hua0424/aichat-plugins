import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createConnection, createServer, type Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { deserialize, serialize } from 'node:v8';
import type { ExecutorIdentity } from './managed.js';

export const launcher = fileURLToPath(new URL('./job.exe', import.meta.url));
const frame = (data: object) => serialize(data).toString('base64') + '\n';

// The launcher never inherits an executor IPC handle. Authenticate the pipe
// before sending a command, including a probe. Adapter stdout is unrelated.
export function windowsIPC(receive: (message: any) => void, disconnect: () => void) {
  const pipe = createConnection(process.env.AICLAW_PIPE!);
  pipe.write(process.env.AICLAW_NONCE + ' ' + process.pid + '\n');
  delete process.env.AICLAW_PIPE;
  delete process.env.AICLAW_NONCE;
  pipe.on('close', disconnect);
  pipe.on('error', () => pipe.destroy());
  createInterface({ input: pipe }).on('line', line => receive(deserialize(Buffer.from(line, 'base64'))));
  return (data: object) => new Promise<void>((resolve, reject) =>
    pipe.write(frame(data), error => error ? reject(error) : resolve()));
}

export class WindowsJob extends EventEmitter {
  readonly #launcher: ChildProcessWithoutNullStreams;
  readonly #server = createServer();
  #pipe?: Socket;
  #pending?: Promise<number>;
  #count?: (value: number) => void;
  readonly ready: Promise<ExecutorIdentity | undefined>;
  get connected() { return Boolean(this.#pipe?.writable && this.#launcher.exitCode === null && !this.#launcher.killed); }

  constructor(script: string, env: NodeJS.ProcessEnv) {
    super();
    const name = '\\\\.\\pipe\\aiclaw-' + randomUUID();
    const nonce = randomUUID();
    const server = this.#server;
    const hello = Promise.withResolvers<number>();
    const leader = Promise.withResolvers<ExecutorIdentity | undefined>();
    server.on('error', () => this.kill());
    server.listen(name);
    const child = this.#launcher = spawn(launcher, [process.execPath, script], {
      windowsHide: true, env: { ...env, AICLAW_PIPE: name, AICLAW_NONCE: nonce },
    });
    child.stderr.resume();
    child.stdin.on('error', () => this.kill());
    child.on('error', () => this.kill());
    const timer = setTimeout(() => this.kill(), 5000);
    let closed = false;
    const drained = Promise.withResolvers<void>();
    server.on('connection', socket => {
      if (closed || this.#pipe) return socket.destroy();
      socket.on('error', () => socket.destroy());
      socket.setTimeout(5000, () => socket.destroy());
      createInterface({ input: socket }).on('line', line => {
        if (this.#pipe !== socket) {
          if (closed || this.#pipe || !line.startsWith(nonce + ' ')) return socket.destroy();
          this.#pipe = socket;
          socket.setTimeout(0);
          server.close();
          hello.resolve(Number(line.split(' ')[1]));
          return;
        }
        try { this.emit('message', deserialize(Buffer.from(line, 'base64'))); }
        catch { this.kill(); }
      });
      socket.once('close', () => { if (this.#pipe === socket) drained.resolve(); });
    });
    let identified = false;
    createInterface({ input: child.stdout }).on('line', line => {
      if (!identified) {
        if (!/^\d+ \d+$/.test(line)) return this.kill();
        const [pid, start] = line.split(' ');
        identified = true;
        leader.resolve({ pid: Number(pid), parent: child.pid!, start, group: 0, session: 0, bootId: 'job:' + randomUUID() });
      } else this.#count?.(Number(line));
    });
    this.ready = Promise.all([hello.promise, leader.promise]).then(([pid, unit]) => {
      clearTimeout(timer);
      if (unit && unit.pid === pid && this.connected) return unit;
      this.kill();
    });
    child.once('close', async code => {
      closed = true;
      if (server.listening) server.close();
      hello.resolve(0);
      leader.resolve(undefined);
      this.#count?.(-1);
      if (this.#pipe) await drained.promise;
      this.emit('close', code);
    });
  }

  async members() {
    if (!this.connected) return -1;
    if (this.#count) return this.#pending!;
    const count = Promise.withResolvers<number>();
    this.#pending = count.promise;
    this.#count = count.resolve;
    const timeout = setTimeout(() => { count.resolve(-1); this.kill(); }, 1000);
    this.#launcher.stdin.write('count\n');
    try { return await count.promise; }
    finally { clearTimeout(timeout); this.#count = undefined; }
  }

  send(message: object, callback: (error?: Error | null) => void) {
    if (!this.connected) return callback(Error('Job disconnected'));
    this.#pipe!.write(frame(message), callback);
  }
  kill() { this.#launcher.kill(); }
  unref() {
    this.#pipe?.unref();
    this.#launcher.unref();
    for (const stream of this.#launcher.stdio) (stream as Socket).unref?.();
  }
}
