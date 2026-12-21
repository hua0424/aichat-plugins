import type { ChildProcess } from 'node:child_process';
import { subscribe } from 'node:diagnostics_channel';
import { windowsIPC } from './windows.js';
import { readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Social, SocialResult, AdapterSession, End, HostAdapter, RunKey } from '@aiclaw/host-adapter-sdk';

import { endRef, reusableEcho, runKey, sessionIdentity, type AdapterSource, type Command, type LocalAdapter } from './execution.js';
import { validOutput } from './images.js';
import { questionControl } from './question-control.js';
import type { QuestionCommand } from './questions.js';
import { observePreview } from './run-preview.js';

function resolvePackage(source: AdapterSource) {
  const entry = realpathSync(fileURLToPath(import.meta.resolve(source.pin.package, pathToFileURL(source.from))));
  let dir = dirname(entry);
  while (dir !== dirname(dir)) {
    try {
      const metadata = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      if (metadata.name === source.pin.package) {
        if (metadata.version !== source.pin.version || metadata.type !== 'module') throw Error('Invalid package pin');
        return { entry, dir };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    dir = dirname(dir);
  }
  throw Error('Missing adapter package');
}

async function load(source: AdapterSource, questions = false, images = false): Promise<{ adapter: LocalAdapter; from: string }> {
  if (source.pin.id === 'aiclaw.oar') {
    const { oarAdapter } = await import('./oar.js');
    const modules = await Promise.all((source.runtimes ?? []).map(url => import(url)));
    const modes = new Map(modules.map(module => [module.runtime, module.questionMode]));
    return { adapter: oarAdapter(modules.map(module => module.runtime), modes, questions, images,
      new Map(modules.filter(m => typeof m.bindSocial === 'function').map(m => [m.runtime, m.bindSocial]))), from: 'builtin' };
  }
  const { entry, dir } = resolvePackage(source);
  const { adapter } = await import(pathToFileURL(entry).href);
  if (adapter?.spiVersion !== 1 || adapter.id !== source.pin.id || !Array.isArray(adapter.frameworks) ||
      typeof adapter.open !== 'function' || typeof adapter.probe !== 'function' ||
      adapter.frameworks.some((item: { id: unknown; capabilities: unknown }) =>
        typeof item.id !== 'string' || !Array.isArray(item.capabilities)) ||
      new Set(adapter.frameworks.map((item: { id: string }) => item.id)).size !== adapter.frameworks.length) {
    throw Error('Invalid adapter export');
  }
  const installation = source.pin.package === '@example/aiclaw-echo'
    ? JSON.stringify([dir, entry, createHash('sha256').update(readFileSync(entry)).digest('hex')]) : dir;
  return { adapter, from: installation };
}

// A detached direct Node child can escape a POSIX group before the
// observer samples it. Its handle is positive evidence against completion.
const children = new Set<ChildProcess>();
if (process.platform !== 'win32') subscribe('child_process', data => {
  const child = (data as { process: ChildProcess }).process;
  children.add(child);
  child.once('exit', () => children.delete(child));
  child.once('close', () => children.delete(child));
});

function send(message: object): Promise<void> {
  if ('type' in message && ['probe', 'ended', 'unsupported'].includes(String(message.type)) && children.size)
    return Promise.reject(Error('Unverified child'));
  if (pipe) return pipe(message);
  return new Promise((resolve, reject) => process.send!(message, error => error ? reject(error) : resolve()));
}

const caps = new Set(['resume', 'textDelta', 'thinkingSummary', 'tools', 'questions', 'images', 'social']);
let active: { key: string; receive?: (seq: number, result: SocialResult) => void; start?: (skip: boolean) => void; control?: (message: QuestionCommand) => void } | undefined;
let idle: { session: AdapterSession; identity: string } | undefined;
let closing = false;
const attempts = new Set<string>();
let used = false;

async function close() {
  if (closing) return;
  closing = true;
  if (active) process.exit(1);
  await idle?.session.close();
  process.exit(0);
}

const disconnect = () => { void close().catch(() => process.exit(1)); };
type Control = { type: 'social'; key: RunKey; seq: number; result: SocialResult } |
  { type: 'question'; key: RunKey; command: QuestionCommand } |
  { type: 'start'; key: RunKey; skip?: boolean } | { type: 'close' };
function receive(message: Command | Control) {
  if (closing) return;
  if (message.type === 'close') {
    void close().catch(() => process.exit(1));
  } else if (message.type === 'social') {
    if (active?.key === runKey(message.key)) active.receive?.(message.seq, message.result);
  } else if (message.type === 'question') {
    if (active?.key === runKey(message.key)) active.control?.(message.command);
  } else if (message.type === 'start') {
    if (active && active.key === runKey(message.key)) {
      const start = active.start;
      delete active.start;
      start?.(message.skip === true);
    }
  } else if (!active) {
    if (message.type === 'probe' && used) return;
    if (message.type === 'go') {
      if (attempts.has(message.key.attempt) || message.scope.generation !== message.key.generation ||
          (used && idle?.identity !== sessionIdentity(message))) return;
      attempts.add(message.key.attempt);
      active = { key: runKey(message.key) };
    }
    used = true;
    void execute(message).catch(() => process.exit(1));
  }
}
const pipe = process.platform === 'win32' ? windowsIPC(receive, disconnect) : undefined;
if (!pipe) {
  process.on('disconnect', disconnect);
  process.on('message', receive);
}

async function execute(command: Command) {
  const { config, source } = command;
  if (config.permission !== 'full' && (Object.hasOwn(config, 'permission') || source.pin.id !== 'aiclaw.oar' ||
      config.address.frameworkId !== 'opencode' || source.runtimes)) throw Error('Missing grant');
  let session = idle?.session;
  if (!session) {
    const { adapter, from } = await load(source, command.type === 'go' && command.questions,
      command.type === 'go' && command.images);
    if (adapter.id !== config.address.adapterId) throw Error('Wrong adapter');
    const framework = adapter.frameworks.find(item => item.id === config.address.frameworkId);
    if (!framework) throw Error('Wrong framework');
    const probe = await adapter.probe(config);
    if (probe.ok !== true) throw Error('Probe rejected configuration');
    if (typeof probe.installationId !== 'string' || !probe.installationId ||
        typeof probe.nativeVersion !== 'string' || !probe.nativeVersion || !Array.isArray(probe.capabilities))
      throw Error('Invalid probe');
    const questionMode = probe.questionMode === framework.questionMode &&
      (probe.questionMode === 'next_message' || (probe.questionMode === 'same_run' &&
        probe.capabilities.includes('questions') && framework.capabilities.includes('questions')))
      ? probe.questionMode : 'unverified';
    const ready = { questionMode, ok: true as const, nativeVersion: probe.nativeVersion,
      installationId: JSON.stringify([from, probe.installationId]),
      capabilities: probe.capabilities.filter(cap => caps.has(cap) && framework.capabilities.includes(cap) &&
        (cap !== 'questions' || questionMode === 'same_run')) };
    if (command.type === 'probe') {
      await send({ type: 'probe', ready });
      process.exit(0);
    }
    if (JSON.stringify(ready) !== JSON.stringify(command.ready)) throw Error('Installation drift');
    const target = command.nativeRef ? { kind: 'resume' as const, nativeRef: command.nativeRef } : { kind: 'create' as const };
    session = await adapter.open(config, probe, target);
  }
  if (command.type !== 'go' || !active) throw Error('Missing GO');
  idle = undefined;
  const { key, ready, nativeRef } = command;
  let end: End = { kind: 'unknown' };
  try {
    if (nativeRef && (!ready.capabilities.includes('resume') ||
        !session.capabilities.includes('resume') || session.nativeRef !== nativeRef)) throw Error('Resume mismatch');
    if (command.input.images.length && (!ready.capabilities.includes('images') ||
        !session.capabilities.includes('images'))) {
      if (!command.images) throw Error('Images unavailable');
      await session.close();
      active = undefined;
      await send({ type: 'unsupported', key });
      process.exit(0);
    }
    const attempt = active;
    const started = new Promise<boolean>(resolve => { attempt.start = resolve; });
    await send({ type: 'opened', key,
      nativeRef: typeof session.nativeRef === 'string' && session.nativeRef.length <= 4096 ? session.nativeRef : undefined });
    if (await started) {
      await session.close();
      active = undefined;
      await send({ type: 'ended', key, idle: false, end: { kind: 'aborted', evidence: { ref: endRef(key) } } });
      process.exit(0);
    }
    const preview = observePreview(command.preview ? ready.capabilities.filter(cap => session.capabilities.includes(cap)) : [],
      update => { void send({ type: 'preview', key, update }).catch(() => {}); });
    const control = questionControl(command, session, update => {
      void send({ type: 'question', key, update }).catch(() => process.exit(1));
    });
    attempt.control = control.receive;
    let seq = 0;
    const calls = new Map<number, (value: SocialResult) => void>();
    attempt.receive = (id, value) => {
      calls.get(id)?.(value);
      calls.delete(id);
    };
    const social: Social | undefined = command.social && ready.capabilities.includes('social') &&
      session.capabilities.includes('social') ? request => new Promise(resolve => {
        if (!attempt.receive || calls.size >= 8) return resolve({ error: 'UNAVAILABLE' });
        if (request?.action === 'sendImage' && (!ready.capabilities.includes('images') ||
            !session!.capabilities.includes('images'))) return resolve({ error: 'IMAGES_UNSUPPORTED' });
        const id = ++seq;
        calls.set(id, resolve);
        void send({ type: 'social', key, seq: id, request }).catch(() => attempt.receive?.(id, { error: 'UNAVAILABLE' }));
      }) : undefined;
    try {
      const result = await session.run(key, command.input, event => {
        control.emit(event);
        preview.emit(event);
      }, social);
      delete attempt.receive;
      delete attempt.control;
      end = await control.finish(result);
      if (end.kind === 'completed' && end.image !== undefined &&
          (!command.images || !ready.capabilities.includes('images') || !session.capabilities.includes('images') ||
            !validOutput(end.image, key.attempt))) end = { kind: 'failed', evidence: end.evidence };
    } finally { preview.close(); }
    if (reusableEcho(command) && session.nativeRef === undefined &&
        session.capabilities.length === 1 && session.capabilities[0] === 'textDelta' &&
        end.kind !== 'unknown' && end.evidence.ref === endRef(key))
      idle = { session, identity: sessionIdentity(command) };
  } finally {
    if (!idle) await session.close();
  }
  active = undefined;
  await send({ type: 'ended', key, end, idle: Boolean(idle) });
  if (!idle && !active) process.exit(0);
}
