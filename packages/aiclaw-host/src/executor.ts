import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Config, End, HostAdapter, Input, Ready, RunKey } from '@aiclaw/host-adapter-sdk';

export interface PackagePin { id: string; package: string; version: string; export?: 'adapter' }
export interface AdapterSource { pin: PackagePin; from: string; runtimes?: string[] }
export type Command =
  | { type: 'probe'; source: AdapterSource; config: Config }
  | { type: 'go'; source: AdapterSource; config: Config; ready: Ready; key: RunKey; input: Input; nativeRef?: string };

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

async function load(source: AdapterSource): Promise<{ adapter: HostAdapter; from: string }> {
  if (source.pin.id === 'aiclaw.oar') {
    const { oarAdapter } = await import('./oar.js');
    const runtimes = await Promise.all((source.runtimes ?? []).map(async url => (await import(url)).runtime));
    return { adapter: oarAdapter(runtimes), from: 'builtin' };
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
  return { adapter, from: dir };
}

function send(message: object): Promise<void> {
  return new Promise((resolve, reject) => process.send!(message, error => error ? reject(error) : resolve()));
}

const caps = new Set(['resume', 'textDelta', 'tools', 'questions', 'images']);
let used = false;
process.on('disconnect', () => process.exit(1));
process.on('message', async (command: Command) => {
  if (used) return;
  used = true;
  try {
    const { config, source } = command;
    const { adapter, from } = await load(source);
    if (adapter.id !== config.address.adapterId) throw Error('Wrong adapter');
    const framework = adapter.frameworks.find(item => item.id === config.address.frameworkId);
    if (!framework) throw Error('Wrong framework');
    const probe = await adapter.probe(config);
    if (!probe.ok) throw Error('Probe rejected configuration');
    if (typeof probe.installationId !== 'string' || !probe.installationId ||
        typeof probe.nativeVersion !== 'string' || !probe.nativeVersion || !Array.isArray(probe.capabilities))
      throw Error('Invalid probe');
    const ready = { ok: true as const, nativeVersion: probe.nativeVersion,
      installationId: JSON.stringify([from, probe.installationId]),
      capabilities: probe.capabilities.filter(cap => caps.has(cap) && framework.capabilities.includes(cap)) };
    if (command.type === 'probe') {
      await send({ type: 'probe', ready });
    } else {
      if (ready.installationId !== command.ready.installationId || ready.nativeVersion !== command.ready.nativeVersion)
        throw Error('Installation drift');
      const target = command.nativeRef
        ? { kind: 'resume' as const, nativeRef: command.nativeRef }
        : { kind: 'create' as const };
      const session = await adapter.open(config, probe, target);
      let end: End = { kind: 'unknown' };
      try {
        if (target.kind === 'resume' && (!ready.capabilities.includes('resume') ||
            !session.capabilities.includes('resume') || session.nativeRef !== target.nativeRef)) throw Error('Resume mismatch');
        if (command.input.images.length && (!ready.capabilities.includes('images') ||
            !session.capabilities.includes('images'))) throw Error('Images unavailable');
        // Install the listener before sending so a fast durable acknowledgement cannot race it.
        const started = new Promise<void>(resolve => process.once('message', message => {
          if (message === 'start') resolve();
          else process.exit(1);
        }));
        await send({ type: 'opened', key: command.key,
          nativeRef: typeof session.nativeRef === 'string' && session.nativeRef.length <= 4096 ? session.nativeRef : undefined });
        await started;
        end = await session.run(command.key, command.input, () => {});
      } finally {
        await session.close();
      }
      await send({ type: 'ended', key: command.key, end });
    }
    process.exit(0);
  } catch {
    process.exit(1);
  }
});
