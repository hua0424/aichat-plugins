import { createRuntimeRegistry, defaultRuntimes, promptAndWait } from '@botiverse/oar';
import type { Runtime, Event, AvailableInstallation } from '@botiverse/oar';
import type { Capability, Config, End, HostAdapter } from '@aiclaw/host-adapter-sdk';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath } from 'node:fs/promises';

export const oarVersion = '0.147.0';

export function oarAdapter(extra: readonly Runtime[] = []): HostAdapter {
  const registry = createRuntimeRegistry([...defaultRuntimes.list(), ...extra]);
  const capabilities: Capability[] = ['resume', 'textDelta', 'images'];
  const frameworks = ['codex', 'opencode', ...extra.map(runtime => runtime.id)]
    .map(id => ({ id, capabilities }));

  async function inspect(config: Config) {
    const runtime = registry.require(config.address.frameworkId);
    const installation = await runtime.installation?.({ timeoutMs: 4_000 });
    if (installation?.kind !== 'available') throw new Error('OAR installation unavailable');
    if (runtime.id === 'opencode') throw new Error('OpenCode full access has not been verified');
    const declaration = runtime.sessionCapabilities?.(installation);
    if (config.persona && (declaration?.refusedSessionOptions?.systemPrompt ||
        runtime.resumedSessionOptions?.systemPrompt?.provided !== 'immediate')) {
      throw new Error('Persona cannot be applied to a resumed session');
    }
    const binary = installation.via === 'executable' ? await realpath(installation.command) : null;
    const hash = createHash('sha256');
    if (binary) {
      hash.update(binary);
      for await (const chunk of createReadStream(binary)) hash.update(chunk);
    }
    const nativeVersion = installation.via === 'executable' ? installation.version : oarVersion;
    if (!nativeVersion) throw new Error('Missing native version');
    const installationId = binary ? hash.digest('hex') : `bundled:${runtime.id}`;
    const resolved: AvailableInstallation = binary && installation.via === 'executable'
      ? { ...installation, command: binary } : installation;
    return { runtime, installation: resolved, ready: {
      ok: true as const, nativeVersion, installationId,
      capabilities: capabilities.filter(cap => cap !== 'images' || declaration?.images === true),
    } };
  }

  return {
    spiVersion: 1, id: 'aiclaw.oar', frameworks,
    async probe(config) {
      try { return (await inspect(config)).ready; }
      catch { return { ok: false, reason: 'OAR configuration or installation unavailable' }; }
    },
    async open(config, probe, target) {
      const { runtime, installation, ready } = await inspect(config);
      if (ready.installationId !== probe.installationId || ready.nativeVersion !== probe.nativeVersion)
        throw new Error('OAR installation changed');
      const selected = runtime.execution === 'process' ? runtime.withPlacement('isolated') : runtime;
      const session = await selected.session(installation, {
        cwd: config.cwd, model: config.model,
        ...(config.persona ? { systemPrompt: config.persona } : {}),
        ...(target.kind === 'resume' ? { resume: target.nativeRef } : {}),
      });
      if (session.placement !== 'isolated' && !(extra.includes(runtime) && session.placement === 'in_process')) {
        await session.dispose();
        throw new Error('Unverified OAR placement');
      }
      return {
        nativeRef: session.id,
        capabilities: ready.capabilities.filter(cap => cap !== 'images' || session.capabilities.images === true),
        async run(key, input, emit): Promise<End> {
          const ended: Extract<Event, { kind: 'turn_ended' }>[] = [];
          const off = session.events(event => {
            if (event.sessionId === session.id && !event.agentPath.length && event.kind === 'turn_ended')
              ended.push(event);
          });
          try {
            const outcome = await promptAndWait(session, input.text, {
              inputId: key.attempt,
              images: input.images.map(({path, mime}) => ({path, mediaType:mime})),
            });
            if (outcome.kind !== 'ended') return { kind: 'unknown' };
            const observed = ended.find(event => event.seq > outcome.result.seq &&
              (event.inputId === key.attempt || event.inputIds?.includes(key.attempt) ||
                (event.inputId === undefined && event.inputIds === undefined)));
            if (!observed || observed.outcome.kind !== outcome.outcome.kind) return { kind: 'unknown' };
            const evidence = { ref: JSON.stringify([key.executionId, key.attempt]), nativeTurnRef: observed.spanId };
            if (outcome.outcome.kind === 'completed') {
              if (!outcome.text) return { kind: 'no_reply', evidence };
              emit({ seq: 1, kind: 'text_delta', messageId: 'root', text: outcome.text });
              return { kind: 'completed', text: outcome.text, evidence };
            }
            return { kind: outcome.outcome.kind === 'aborted' ? 'aborted' : 'failed', evidence };
          } finally { off(); }
        },
        async cancel() { return (await session.abort()).kind === 'accepted' ? 'requested' : 'unknown'; },
        async close() {
          await session.dispose();
          if (session.placement === 'isolated' && !session.records().some(record =>
              record.sessionId === session.id && !record.agentPath.length &&
              record.kind === 'response' && record.body.kind === 'exited')) throw Error('Runtime exit unverified');
        },
      };
    },
  };
}
