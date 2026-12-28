import { AsyncLocalStorage } from 'node:async_hooks';
import { createRuntimeRegistry, type Runtime, type SessionConfiguration, type SessionOptions } from '@botiverse/oar';
import { scriptedRuntime, type ScriptedTurn } from '@botiverse/oar/testing';
import { OarRuntimeAdapter, type OarRuntimeAdapterOptions } from '../../src/adapters/oar-runtime-adapter.js';
import type { ExecuteTurnCommand } from '../../src/ports/runtime-engine-port.js';

type Script = (cmd: ExecuteTurnCommand, turn: ScriptedTurn) => void | Promise<void>;

/** Observe the real adapter, substituting only OAR's provider-facing Runtime. */
export function scriptedOar({
  onTurn = (_, turn) => turn.say('ok'), onConfigure, ...options
}: OarRuntimeAdapterOptions & { onTurn?: Script; onConfigure?: () => Promise<void> } = {}) {
  const active = new AsyncLocalStorage<ExecuteTurnCommand>();
  const calls: { cmd: ExecuteTurnCommand }[] = [];
  const opens: SessionOptions[] = [];
  const configurations: SessionConfiguration[] = [];
  const disposed: string[] = [];
  const levels = ['low', 'medium', 'high', 'xhigh'];

  function provider(id: string): Runtime {
    const base = scriptedRuntime({ id, turn: turn => onTurn(active.getStore()!, turn) });
    return {
      ...base,
      sessionCapabilities: () => ({ mcpTransports: ['http'], images: true }),
      authStatus: async () => ({
        kind: id === 'claude' ? 'logged_in' : id === 'codex' ? 'logged_out' : 'unknown',
        source: 'scripted',
      }),
      listModels: async () => ({
        kind: 'ok',
        models: [
          { id: 'model', effortLevels: levels, defaultEffort: 'medium' },
          { id: 'locked', disabled: { reason: 'Requires Pro plan' } },
        ],
      }),
      async session(installation, config) {
        opens.push(config);
        // Scripted sessions reject effort. Consume supported values here,
        // letting OAR itself reject unsupported ones.
        const session = await base.session(installation, {
          ...config, effort: levels.includes(config.effort ?? '') ? undefined : config.effort,
        });
        return {
          ...session,
          configure: id !== 'claude' ? undefined : async change => {
            configurations.push(change);
            await onConfigure?.();
            if (change.effort && !levels.includes(change.effort)) {
              return { kind: 'rejected', code: 'unsupported', reason: 'unsupported effort',
                seq: 0, requestId: 'refused', request: {} as never, response: {} as never };
            }
            return {
              kind: 'accepted', seq: 0, requestId: 'configure',
              request: {} as never, response: {} as never,
            };
          },
          dispose: async () => {
            disposed.push(session.id);
            await session.dispose();
          },
        };
      },
    };
  }

  const registry = createRuntimeRegistry(['claude', 'codex', 'opencode'].map(provider));
  const adapter = new OarRuntimeAdapter({ ...options, registry });
  const execute = adapter.executeTurn.bind(adapter);
  adapter.executeTurn = (cmd, opts) => {
    calls.push({ cmd });
    return active.run(cmd, () => execute(cmd, opts));
  };
  return Object.assign(adapter, { calls, opens, configurations, disposed });
}
