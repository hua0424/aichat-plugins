import type { Config, HostAdapter, Input, Ready, RunKey } from '@aiclaw/host-adapter-sdk';

// Only the built-in OpenCode text session can omit the SDK's full grant.
export type LocalConfig = Omit<Config, 'permission'> & { permission?: 'full' };
export interface LocalAdapter extends HostAdapter {
  probe(config: LocalConfig): ReturnType<HostAdapter['probe']>;
  open(config: LocalConfig, probe: Ready, target: Parameters<HostAdapter['open']>[2]): ReturnType<HostAdapter['open']>;
}

export interface PackagePin { id: string; package: string; version: string; export?: 'adapter' }
export interface AdapterSource { pin: PackagePin; from: string; runtimes?: string[] }
interface SessionScope { origin: string; aiclawId: string; roomId: string; channelId?: string; ref: string; generation: string }
export type Go = { type: 'go'; source: AdapterSource; config: LocalConfig; ready: Ready; key: RunKey;
  input: Input; nativeRef?: string; social?: boolean; systemActor?: boolean; images?: boolean; preview?: boolean; questions?: boolean; scope: SessionScope };
export type Command = { type: 'probe'; source: AdapterSource; config: LocalConfig } | Go;
export const runKey = (key: RunKey) => JSON.stringify([key.runId, key.generation, key.attempt, key.executionId]);
export const endRef = (key: RunKey) => JSON.stringify([key.executionId, key.attempt]);

// Only this pinned, in-process implementation proves that run() leaves no work behind.
export function reusableEcho({ source, config, ready, nativeRef }: Go) {
  return source.pin.package === '@example/aiclaw-echo' && source.pin.version === '1.0.0' &&
    config.address.adapterId === 'example.echo' && config.address.frameworkId === 'echo' &&
    !nativeRef && ready.capabilities.length === 1 && ready.capabilities[0] === 'textDelta';
}

export const sessionIdentity = ({ scope, config, source, ready }: Go) => JSON.stringify([
  scope.origin, scope.aiclawId, scope.roomId, scope.channelId, scope.ref, scope.generation,
  config.address.adapterId, config.address.frameworkId, config.cwd, config.model, config.permission, config.persona,
  source.pin.package, source.pin.version, source.from, ready.installationId, ready.nativeVersion, ready.capabilities, ready.questionMode,
]);
