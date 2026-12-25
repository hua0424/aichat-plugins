import {
  UnsupportedOptionError,
  promptAndWait,
  type AvailableInstallation,
  type Session,
} from '@botiverse/oar';
import { scriptedRuntime, type ScriptedTurn } from '@botiverse/oar/testing';
import { subscribeRootTextDeltas } from '../../src/adapters/oar-runtime-adapter.js';
import type {
  HostCatalogFramework,
  HostModelsResult,
  ModelCatalogEntry,
} from '../../src/ports/host-server-port.js';
import type {
  ExecuteTurnCommand,
  HostScanCatalog,
  RuntimeEnginePort,
  TurnExecutionResult,
} from '../../src/ports/runtime-engine-port.js';

export interface FakeTurnCall {
  cmd: ExecuteTurnCommand;
  nativeSessionId: string;
  reusedSession: boolean;
  reconfiguredInPlace: boolean;
  resumedWithNewOptions: boolean;
}

export interface FakeRuntimeAdapterOptions {
  frameworks?: HostCatalogFramework[];
  modelsByFramework?: Record<string, ModelCatalogEntry[]>;
  /** Frameworks supporting in-place session.configure() (others dispose + resume). */
  configureSupportedFrameworks?: string[];
  /** Custom per-turn handler invoked inside @botiverse/oar/testing scriptedRuntime. */
  onTurn?: (
    cmd: ExecuteTurnCommand,
    turn: ScriptedTurn,
    meta: { nativeSessionId: string; reusedSession: boolean },
  ) => void | Promise<void>;
}

interface LiveFakeSession {
  contextGeneration: string;
  memberEpoch: number;
  frameworkId: string;
  nativeSessionId: string;
  cwd: string;
  modelId: string | null;
  reasoningEffort: string | null;
  session: Session;
}

const BUNDLED: AvailableInstallation = { kind: 'available', via: 'bundled' };

/**
 * Test double for External Seam 2 (RuntimeEnginePort).
 * Backed by @botiverse/oar/testing's scriptedRuntime so every turn executes on
 * a real OAR Session record stream & promptAndWait fold.
 */
export class FakeRuntimeAdapter implements RuntimeEnginePort {
  readonly #frameworks: HostCatalogFramework[];
  readonly #modelsByFramework: Record<string, ModelCatalogEntry[]>;
  readonly #configureSupported: Set<string>;
  readonly #onTurn: FakeRuntimeAdapterOptions['onTurn'];

  readonly calls: FakeTurnCall[] = [];
  readonly #sessions = new Map<string, LiveFakeSession>();
  readonly #activeRuns = new Map<string, { session: Session; controller: AbortController }>();
  #activeCmdBySessionId = new Map<
    string,
    { cmd: ExecuteTurnCommand; reusedSession: boolean }
  >();
  #sessionSeq = 0;

  constructor(options: FakeRuntimeAdapterOptions = {}) {
    this.#frameworks = options.frameworks ?? [
      {
        id: 'claude',
        displayName: 'Claude Code',
        installed: true,
        version: '2.1.0',
        authStatus: 'logged_in',
        authDetail: 'owner@example.com',
        supportsEffort: true,
      },
      {
        id: 'codex',
        displayName: 'Codex',
        installed: true,
        version: '0.170.0',
        authStatus: 'logged_out',
        authDetail: 'Not signed in',
        supportsEffort: true,
      },
      {
        id: 'opencode',
        displayName: 'OpenCode',
        installed: true,
        version: '1.20.0',
        authStatus: 'unknown',
        authDetail: 'Provider auth checked on demand',
        supportsEffort: true,
      },
      {
        id: 'pi',
        displayName: 'Pi',
        installed: false,
        authStatus: 'unknown',
        supportsEffort: false,
      },
    ];
    this.#modelsByFramework = options.modelsByFramework ?? {
      claude: [
        {
          id: 'claude-sonnet-4-5',
          label: 'Claude Sonnet 4.5',
          provider: 'Anthropic',
          effortLevels: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
        },
        {
          id: 'claude-opus-4-5',
          label: 'Claude Opus 4.5',
          provider: 'Anthropic',
          effortLevels: ['low', 'medium', 'high', 'xhigh'],
          defaultEffort: 'high',
        },
      ],
      codex: [
        {
          id: 'gpt-5.3-codex',
          label: 'GPT-5.3 Codex',
          provider: 'OpenAI',
          effortLevels: ['low', 'medium', 'high', 'xhigh'],
          defaultEffort: 'medium',
        },
        {
          id: 'gpt-5-preview-locked',
          label: 'GPT-5 Preview',
          provider: 'OpenAI',
          disabledReason: 'Requires Pro plan',
        },
      ],
      opencode: [
        {
          id: 'opencode/default',
          label: 'OpenCode Default',
          provider: 'OpenCode',
          effortLevels: ['low', 'high'],
          defaultEffort: 'low',
        },
      ],
    };
    this.#configureSupported = new Set(
      options.configureSupportedFrameworks ?? ['claude', 'codex', 'pi'],
    );
    this.#onTurn = options.onTurn;
  }

  async scanHost(): Promise<HostScanCatalog> {
    return {
      osPlatform: process.platform,
      osArch: process.arch,
      frameworks: this.#frameworks.map((f) => ({ ...f })),
    };
  }

  async listModels(frameworkId: string): Promise<HostModelsResult> {
    const fw = this.#frameworks.find((f) => f.id === frameworkId);
    if (!fw || !fw.installed) {
      return {
        frameworkId,
        models: [],
        error: {
          code: 'FRAMEWORK_UNAVAILABLE',
          message: `Framework "${frameworkId}" is not installed`,
        },
      };
    }
    const models = this.#modelsByFramework[frameworkId] ?? [];
    return {
      frameworkId,
      models: models.map((m) => ({
        ...m,
        ...(m.effortLevels ? { effortLevels: [...m.effortLevels] } : {}),
      })),
    };
  }

  async executeTurn(cmd: ExecuteTurnCommand): Promise<TurnExecutionResult> {
    const fw = this.#frameworks.find((f) => f.id === cmd.frameworkId);
    if (!fw || !fw.installed) {
      return {
        status: 'FAILED',
        failureCode: 'FRAMEWORK_UNAVAILABLE',
        failureSummary: `Framework "${cmd.frameworkId}" is not installed or unavailable`,
      };
    }

    // Validate effort against declared model effortLevels (strict OAR option refusal semantics).
    if (cmd.reasoningEffort) {
      const models = this.#modelsByFramework[cmd.frameworkId] ?? [];
      const model = cmd.modelId
        ? models.find((m) => m.id === cmd.modelId)
        : models[0];
      if (model && model.effortLevels && !model.effortLevels.includes(cmd.reasoningEffort)) {
        const err = new UnsupportedOptionError(
          'effort',
          `Framework "${cmd.frameworkId}" model "${model.id}" does not support effort "${cmd.reasoningEffort}"`,
        );
        return {
          status: 'FAILED',
          failureCode: 'INVALID_RUNTIME_OPTION',
          failureSummary: err.message,
        };
      }
    }

    const cacheKey = `${cmd.botId}\0${cmd.roomKey}`;
    const targetMemberEpoch = cmd.memberEpoch ?? 0;
    let cached = this.#sessions.get(cacheKey);
    if (
      cached &&
      (cached.contextGeneration !== cmd.contextGeneration ||
        cached.memberEpoch !== targetMemberEpoch ||
        cached.frameworkId !== cmd.frameworkId ||
        cached.cwd !== cmd.cwd)
    ) {
      this.#sessions.delete(cacheKey);
      await cached.session.dispose().catch(() => {});
      cached = undefined;
    }

    const targetModel = cmd.modelId ?? null;
    const targetEffort = cmd.reasoningEffort ?? null;
    let reusedSession = false;
    let reconfiguredInPlace = false;
    let resumedWithNewOptions = false;
    let session: Session;
    let nativeSessionId: string;

    if (cached && (!cmd.nativeSessionId || cached.nativeSessionId === cmd.nativeSessionId)) {
      const optionsChanged =
        cached.modelId !== targetModel || cached.reasoningEffort !== targetEffort;
      if (!optionsChanged) {
        reusedSession = true;
        session = cached.session;
        nativeSessionId = cached.nativeSessionId;
      } else if (this.#configureSupported.has(cmd.frameworkId)) {
        // In-place configure path (Claude / Codex / Pi)
        cached.modelId = targetModel;
        cached.reasoningEffort = targetEffort;
        reusedSession = true;
        reconfiguredInPlace = true;
        session = cached.session;
        nativeSessionId = cached.nativeSessionId;
      } else {
        // Dispose and resume with new options path (OpenCode / Cursor)
        const preservedId = cached.nativeSessionId;
        this.#sessions.delete(cacheKey);
        await cached.session.dispose().catch(() => {});
        session = await this.#openScriptedSession(cmd.frameworkId, cmd.cwd, preservedId);
        nativeSessionId = session.id;
        reusedSession = true;
        resumedWithNewOptions = true;
        this.#sessions.set(cacheKey, {
          contextGeneration: cmd.contextGeneration,
          memberEpoch: targetMemberEpoch,
          frameworkId: cmd.frameworkId,
          nativeSessionId,
          cwd: cmd.cwd,
          modelId: targetModel,
          reasoningEffort: targetEffort,
          session,
        });
      }
    } else {
      const resumeId = cmd.nativeSessionId ?? undefined;
      session = await this.#openScriptedSession(cmd.frameworkId, cmd.cwd, resumeId);
      nativeSessionId = session.id;
      reusedSession = Boolean(resumeId);
      this.#sessions.set(cacheKey, {
        contextGeneration: cmd.contextGeneration,
        memberEpoch: targetMemberEpoch,
        frameworkId: cmd.frameworkId,
        nativeSessionId,
        cwd: cmd.cwd,
        modelId: targetModel,
        reasoningEffort: targetEffort,
        session,
      });
    }

    this.calls.push({
      cmd,
      nativeSessionId,
      reusedSession,
      reconfiguredInPlace,
      resumedWithNewOptions,
    });

    this.#activeCmdBySessionId.set(nativeSessionId, { cmd, reusedSession });
    const controller = new AbortController();
    this.#activeRuns.set(cmd.runId, { session, controller });
    let unsubscribeEvents: (() => void) | null = null;
    try {
      if (cmd.onTextDelta) {
        unsubscribeEvents = subscribeRootTextDeltas(session, cmd.onTextDelta);
      }
      const run = await promptAndWait(session, cmd.prompt, { signal: controller.signal });
      if (run.kind === 'ended' && run.outcome.kind === 'completed') {
        return {
          status: 'COMPLETED',
          nativeSessionId,
          text: run.text,
        };
      }
      if (run.kind === 'ended' && run.outcome.kind === 'aborted') {
        return { status: 'CANCELLED', nativeSessionId };
      }
      if (run.kind === 'interrupted') {
        return { status: 'CANCELLED', nativeSessionId };
      }
      if (run.kind === 'ended' && run.outcome.kind === 'failed') {
        return {
          status: 'FAILED',
          nativeSessionId,
          failureCode: 'RUNTIME_FAILED',
          failureSummary: run.outcome.reason,
        };
      }
      return {
        status: 'FAILED',
        nativeSessionId,
        failureCode: 'RUNTIME_FAILED',
        failureSummary: 'Unexpected scripted turn outcome',
      };
    } finally {
      if (unsubscribeEvents) {
        try {
          unsubscribeEvents();
        } catch {
          // ignore
        }
      }
      this.#activeRuns.delete(cmd.runId);
      this.#activeCmdBySessionId.delete(nativeSessionId);
    }
  }

  async #openScriptedSession(
    frameworkId: string,
    cwd: string,
    resumeSessionId?: string,
  ): Promise<Session> {
    const assignedId = resumeSessionId ?? `${frameworkId}_sess_${++this.#sessionSeq}`;
    const rt = scriptedRuntime({
      id: frameworkId,
      turn: async (turn) => {
        const meta = this.#activeCmdBySessionId.get(assignedId);
        if (meta && this.#onTurn) {
          await this.#onTurn(meta.cmd, turn, {
            nativeSessionId: assignedId,
            reusedSession: meta.reusedSession,
          });
          return;
        }
        turn.say(
          `[${frameworkId}:${meta?.cmd.modelId ?? 'default'}:${meta?.cmd.reasoningEffort ?? 'default'}] ${turn.input}`,
        );
      },
    });
    return rt.session(BUNDLED, { cwd, resume: assignedId });
  }

  async abortRun(runId: string): Promise<void> {
    const active = this.#activeRuns.get(runId);
    if (!active) {
      return;
    }
    active.controller.abort();
    await active.session.abort().catch(() => {});
  }

  async dispose(): Promise<void> {
    const live = [...this.#sessions.values()];
    this.#sessions.clear();
    await Promise.allSettled(live.map((entry) => entry.session.dispose()));
  }
}
