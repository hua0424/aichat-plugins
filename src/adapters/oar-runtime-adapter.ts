import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ModelConfirmationError,
  RuntimeFailureError,
  SessionNotFoundError,
  UnsupportedOptionError,
  classifyTool,
  createRuntimeRegistry,
  defaultRuntimes,
  installedSessionCapabilities,
  orient,
  promptAndWait,
  userShellEnvironment,
  type AvailableInstallation,
  type AuthStatus,
  type InputImage,
  type Probe,
  type Runtime,
  type RuntimeOrientation,
  type RuntimeRegistry,
  type Session,
  type SessionOptions,
  type ToolOutputPart,
} from '@botiverse/oar';
import {
  RUN_PHASE_WHITELIST,
  type FrameworkAuthStatus,
  type HostCatalogFramework,
  type HostModelsResult,
  type BotCapabilityPort,
  type RunPhase,
} from '../ports/host-server-port.js';
import type {
  ExecuteTurnCommand,
  ExecuteTurnOptions,
  HostScanCatalog,
  RuntimeEnginePort,
  TurnExecutionResult,
} from '../ports/runtime-engine-port.js';
import { BotCapabilityMcpBridge, TOOL_INSTRUCTIONS } from './bot-capability-mcp-bridge.js';

export const DEFAULT_SESSION_IDLE_TTL_MS = 900_000;
export const DEFAULT_MAX_CACHED_SESSIONS = 16;

export interface OarRuntimeAdapterOptions {
  sessionIdleTtlMs?: number;
  maxCachedSessions?: number;
  /** Omit for standalone scans and runtimes without a Host connection. */
  server?: BotCapabilityPort;
  /** Optional list of ESM package names or file paths exporting OAR Runtime instance(s). */
  extraRuntimes?: readonly string[];
  /** Optional base directory for resolving relative extraRuntime paths. */
  baseDir?: string;
  /** Optional explicit registry override (useful for embedding/testing). */
  registry?: RuntimeRegistry;
  /** Timeout budget for orient() and listModels() (must fit inside server 45s RPC timeout). */
  probeTimeoutMs?: number;
}

interface CachedSession {
  inFlight: boolean;
  lastUsedAt: number;
  contextGeneration: string;
  memberEpoch: number;
  frameworkId: string;
  nativeSessionId: string;
  cwd: string;
  modelId: string | null;
  reasoningEffort: string | null;
  persona: string | null;
  session: Session;
  bridge?: BotCapabilityMcpBridge;
}

function isOarRuntime(value: unknown): value is Runtime {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Runtime).id === 'string' &&
    typeof (value as Runtime).session === 'function'
  );
}

async function loadExtraRuntimeModules(
  specifiers: readonly string[],
  baseDir: string,
): Promise<Runtime[]> {
  const loaded: Runtime[] = [];
  for (const raw of specifiers) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const isFileRef =
      trimmed.startsWith('.') || trimmed.startsWith('/') || isAbsolute(trimmed);
    const target = isFileRef
      ? pathToFileURL(isAbsolute(trimmed) ? trimmed : resolve(baseDir, trimmed)).href
      : trimmed;
    const mod = (await import(target)) as Record<string, unknown>;
    const candidates: unknown[] = [];
    if (Array.isArray(mod.runtimes)) {
      candidates.push(...mod.runtimes);
    } else if (Array.isArray(mod.default)) {
      candidates.push(...mod.default);
    } else {
      if (mod.runtime !== undefined) candidates.push(mod.runtime);
      if (mod.default !== undefined) candidates.push(mod.default);
    }
    const valid = candidates.filter(isOarRuntime);
    if (valid.length === 0) {
      throw new Error(`extraRuntime "${raw}" did not export a valid @botiverse/oar Runtime`);
    }
    loaded.push(...valid);
  }
  return loaded;
}

function extractAuthStatus(probe: Probe<AuthStatus>): {
  authStatus: FrameworkAuthStatus;
  authDetail?: string;
} {
  if (probe.kind === 'ok') {
    const val = probe.value;
    if (val.kind === 'logged_in') {
      const detail = val.account?.email ?? val.account?.method ?? val.source;
      return { authStatus: 'logged_in', ...(detail ? { authDetail: detail } : {}) };
    }
    if (val.kind === 'logged_out') {
      const detail = val.detail ?? val.source;
      return { authStatus: 'logged_out', ...(detail ? { authDetail: detail } : {}) };
    }
    const detail = val.detail ?? val.source;
    return { authStatus: 'unknown', ...(detail ? { authDetail: detail } : {}) };
  }
  if (probe.kind === 'failed') {
    return { authStatus: 'unknown', authDetail: probe.reason };
  }
  if (probe.kind === 'timed_out') {
    return { authStatus: 'unknown', authDetail: 'auth probe timed out' };
  }
  return { authStatus: 'unknown' };
}

const DEAD_SESSION_CODES = new Set([
  'runtime_exited',
  'disposed',
  'session_released',
  'session_not_found',
]);

function isDeadSessionIndicator(value: string | undefined): boolean {
  if (!value) return false;
  const lower = value.toLowerCase();
  return (
    DEAD_SESSION_CODES.has(lower) ||
    lower.includes('runtime_exited') ||
    lower.includes('session_released') ||
    lower.includes('session_not_found') ||
    lower.includes('disposed')
  );
}

function normalizeOptionalOption(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function mapFailureClass(failure: string | undefined): string {
  switch (failure) {
    case 'invalid_request':
    case 'model_unavailable':
      return 'INVALID_RUNTIME_OPTION';
    case 'authentication':
    case 'runtime_exited':
      return 'FRAMEWORK_UNAVAILABLE';
    default:
      return 'RUNTIME_FAILED';
  }
}

/**
 * Resolve a coarse-grained, sanitized execution phase from OAR's O(1) `session.status().value`.
 * Security boundary: when classifying a tool call, MUST NEVER pass the 3rd `inputJson` argument
 * to `classifyTool()` so host file paths, command arguments, tool inputs/outputs, and reasoning
 * text are never inspected or leaked.
 */
export function resolvePhase(
  session: Pick<Session, 'status'>,
  runtimeId: string,
  classify: (runtimeId: string, tool: string) => { kind: string } = classifyTool,
): RunPhase | undefined {
  const status = session.status().value;
  if (status.kind !== 'running') {
    return undefined;
  }
  if (typeof status.phase === 'string') {
    return RUN_PHASE_WHITELIST.has(status.phase) ? (status.phase as RunPhase) : undefined;
  }
  if (status.phase && typeof status.phase === 'object' && typeof status.phase.tool === 'string') {
    const kind = classify(runtimeId, status.phase.tool).kind;
    return RUN_PHASE_WHITELIST.has(kind) ? (kind as RunPhase) : undefined;
  }
  return undefined;
}

// Some runtimes include the MCP server name in the tool name.
const SEND_MESSAGE_TOOLS = new Set([
  'aichat_send_message',
  'aichat_aichat_send_message',
  'mcp__aichat__aichat_send_message',
]);

function sentToRoom(part: ToolOutputPart, roomId: string): boolean {
  if (part.type === 'image') return false;
  try {
    const receipt: unknown = part.type === 'text' ? JSON.parse(part.text) : part.value;
    return typeof receipt === 'object' && receipt !== null && 'roomId' in receipt && receipt.roomId === roomId;
  } catch {
    // A missing or unreadable result cannot confirm delivery.
    return false;
  }
}

// promptAndWait joins text across tools. Keep separate boundaries because a query
// after a send must not erase a normal confirmation written between the two.
function completedText(session: Session, startSeq: number, roomId: string, text: string): string {
  const records = session.records();
  let i = records.length;
  while (i > 0 && records[i - 1].seq > startSeq) i--;

  const calls = new Map<string, string>();
  let toolTail: string | undefined;
  let sendTail: string | undefined;
  for (; i < records.length; i++) {
    const record = records[i];
    if (record.kind !== 'frame' || record.sessionId !== session.id || record.agentPath.length > 0) continue;
    for (const event of record.body.events) {
      if (event.kind === 'text_delta') {
        if (toolTail !== undefined) toolTail += event.text;
        if (sendTail !== undefined) sendTail += event.text;
      } else if (event.kind === 'tool_call_started') {
        toolTail = '';
        calls.set(event.callId, event.toolName ?? event.tool);
      } else if (event.kind === 'tool_call_ended') {
        const tool = calls.get(event.callId);
        if (tool === undefined) continue;
        calls.delete(event.callId);
        toolTail = '';
        if (SEND_MESSAGE_TOOLS.has(tool) && event.result === 'ok' &&
            event.content?.some(part => sentToRoom(part, roomId))) {
          sendTail = '';
        }
      }
    }
  }
  const afterSend = sendTail?.trim();
  if (toolTail?.trim() === 'NO_REPLY' || afterSend === '' || afterSend === 'NO_REPLY') return '';
  return text;
}

function hasSessionExitedOrReleased(
  session: Pick<Session, 'id' | 'records'>,
  startSeq: number,
): boolean {
  const records = session.records();
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i];
    if (rec.seq <= startSeq) {
      break;
    }
    if (
      rec.sessionId === session.id &&
      rec.kind === 'response' &&
      (rec.body.kind === 'exited' || rec.body.kind === 'released')
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Subscribe to root-agent `text_delta` events strictly after the session's current record cursor.
 * Filters out historical records (`seq <= startSeq`), foreign child sessions (`sessionId !== session.id`),
 * and sub-agent output (`agentPath.length > 0`).
 */
export function subscribeRootTextDeltas(
  session: Pick<Session, 'id' | 'records' | 'events'>,
  onTextDelta: (delta: string) => void,
): () => void {
  const startSeq = session.records().at(-1)?.seq ?? -1;
  return session.events(
    (event) => {
      if (
        event.kind === 'text_delta' &&
        event.sessionId === session.id &&
        event.agentPath.length === 0 &&
        event.seq > startSeq &&
        event.text.length > 0
      ) {
        try {
          onTextDelta(event.text);
        } catch {
          // Observer errors must never disrupt prompt execution.
        }
      }
    },
    { cursor: { sessionId: session.id, afterSeq: startSeq } },
  );
}

/**
 * Production Adapter for External Seam 2 (RuntimeEnginePort).
 * Directly integrates @botiverse/oar@0.158.0+ and optional extraRuntimes via createRuntimeRegistry.
 */
export class OarRuntimeAdapter implements RuntimeEnginePort {
  readonly #server?: BotCapabilityPort;
  readonly #extraSpecifiers: readonly string[];
  readonly #baseDir: string;
  readonly #probeTimeoutMs: number;

  #registry: RuntimeRegistry | null;
  #registryInitPromise: Promise<RuntimeRegistry> | null = null;
  #shellEnvLoaded = false;
  #shellEnv: SessionOptions['env'] | undefined = undefined;

  readonly #installations = new Map<string, AvailableInstallation>();
  readonly #sessionIdleTtlMs: number;
  readonly #maxCachedSessions: number;
  #idleTimer?: ReturnType<typeof setInterval>;
  readonly #sessions = new Map<string, CachedSession>();
  // A server starts before runtime.session() can return its cacheable handle.
  #openingBridges = new Set<BotCapabilityMcpBridge>();

  constructor(options: OarRuntimeAdapterOptions = {}) {
    this.#sessionIdleTtlMs = options.sessionIdleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS;
    this.#maxCachedSessions = options.maxCachedSessions ?? DEFAULT_MAX_CACHED_SESSIONS;
    this.#server = options.server;
    this.#extraSpecifiers = options.extraRuntimes ?? [];
    this.#baseDir = options.baseDir ?? process.cwd();
    this.#probeTimeoutMs = options.probeTimeoutMs ?? 40_000;
    this.#registry = options.registry ?? null;
  }

  async #getRegistry(): Promise<RuntimeRegistry> {
    if (this.#registry) {
      return this.#registry;
    }
    if (!this.#registryInitPromise) {
      this.#registryInitPromise = (async () => {
        const extra =
          this.#extraSpecifiers.length > 0
            ? await loadExtraRuntimeModules(this.#extraSpecifiers, this.#baseDir)
            : [];
        const reg = createRuntimeRegistry([...defaultRuntimes.list(), ...extra]);
        this.#registry = reg;
        return reg;
      })();
    }
    return this.#registryInitPromise;
  }

  async #resolveShellEnv(): Promise<SessionOptions['env'] | undefined> {
    if (this.#shellEnvLoaded) {
      return this.#shellEnv;
    }
    this.#shellEnvLoaded = true;
    try {
      const captured = await userShellEnvironment({ timeoutMs: 10_000 });
      this.#shellEnv = captured.env;
    } catch {
      // On Windows, minimal containers, or non-login shells, gracefully fall back to inherited process.env.
      this.#shellEnv = undefined;
    }
    return this.#shellEnv;
  }

  #envForRuntime(runtime: Runtime, shellEnv: SessionOptions['env'] | undefined): SessionOptions['env'] | undefined {
    if (!shellEnv || runtime.refusedSessionOptions?.env !== undefined) {
      return undefined;
    }
    return shellEnv;
  }

  async #probeInstallation(
    runtime: Runtime,
    shellEnv: SessionOptions['env'] | undefined,
  ): Promise<AvailableInstallation | null> {
    const cached = this.#installations.get(runtime.id);
    if (cached) {
      return cached;
    }
    if (!runtime.installation) {
      const bundled: AvailableInstallation = { kind: 'available', via: 'bundled' };
      this.#installations.set(runtime.id, bundled);
      return bundled;
    }
    const env = this.#envForRuntime(runtime, shellEnv);
    const snapshot = await runtime.installation({
      timeoutMs: Math.min(15_000, this.#probeTimeoutMs),
      ...(env !== undefined ? { env } : {}),
    });
    if (snapshot.kind === 'available') {
      this.#installations.set(runtime.id, snapshot);
      return snapshot;
    }
    return null;
  }

  async scanHost(): Promise<HostScanCatalog> {
    const registry = await this.#getRegistry();
    const shellEnv = await this.#resolveShellEnv();
    const orientation = await orient(registry, {
      depth: 'account',
      ...(shellEnv !== undefined ? { env: shellEnv } : {}),
      timeoutMs: this.#probeTimeoutMs,
    });

    const frameworks: HostCatalogFramework[] = orientation.runtimes.map(
      (entry: RuntimeOrientation) => {
        const installed =
          entry.installation.kind === 'ok' && entry.installation.value.kind === 'available';
        if (installed && entry.installation.kind === 'ok' && entry.installation.value.kind === 'available') {
          this.#installations.set(entry.id, entry.installation.value);
        } else {
          this.#installations.delete(entry.id);
        }
        const version =
          installed &&
          entry.installation.kind === 'ok' &&
          entry.installation.value.kind === 'available' &&
          entry.installation.value.via === 'executable'
            ? entry.installation.value.version
            : undefined;
        const { authStatus, authDetail } = installed
          ? extractAuthStatus(entry.auth)
          : { authStatus: 'unknown' as FrameworkAuthStatus };
        const runtime = registry.get(entry.id);
        // OAR 0.158+ exposes per-model effortLevels via listModels() rather than a static Runtime flag.
        const supportsEffort = runtime?.listModels !== undefined;

        return {
          id: entry.id,
          displayName: entry.brand.name,
          installed,
          ...(version ? { version } : {}),
          authStatus,
          ...(authDetail ? { authDetail } : {}),
          supportsEffort,
        };
      },
    );

    return {
      osPlatform: process.platform,
      osArch: process.arch,
      frameworks,
    };
  }

  async listModels(frameworkId: string): Promise<HostModelsResult> {
    const registry = await this.#getRegistry();
    const runtime = registry.get(frameworkId);
    if (!runtime) {
      return {
        frameworkId,
        models: [],
        error: {
          code: 'FRAMEWORK_UNAVAILABLE',
          message: `Agent 框架 "${frameworkId}" 未注册`,
        },
      };
    }

    const shellEnv = await this.#resolveShellEnv();
    const installation = await this.#probeInstallation(runtime, shellEnv);
    if (!installation) {
      return {
        frameworkId,
        models: [],
        error: {
          code: 'FRAMEWORK_UNAVAILABLE',
          message: `Agent 框架 "${frameworkId}" 未安装或当前不可用`,
        },
      };
    }

    if (!runtime.listModels) {
      return { frameworkId, models: [] };
    }

    // Always invoke listModels() in a clean empty temp cwd to prevent large-repo scanning timeouts.
    const cleanTempCwd = mkdtempSync(join(tmpdir(), 'aichat-models-'));
    try {
      const env = this.#envForRuntime(runtime, shellEnv);
      const res = await runtime.listModels(installation, {
        cwd: cleanTempCwd,
        timeoutMs: this.#probeTimeoutMs,
        ...(env !== undefined ? { env } : {}),
      });
      if (res.kind === 'ok') {
        return {
          frameworkId,
          models: res.models.map((m) => ({
            id: m.id,
            label: m.displayName ?? m.id,
            ...(m.provider ? { provider: m.provider.displayName ?? m.provider.id } : {}),
            ...(m.effortLevels && m.effortLevels.length > 0
              ? { effortLevels: [...m.effortLevels] }
              : {}),
            ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
            ...(m.disabled ? { disabledReason: m.disabled.reason } : {}),
          })),
        };
      }
      if (res.kind === 'unauthenticated') {
        return {
          frameworkId,
          models: [],
          error: {
            code: 'FRAMEWORK_UNAVAILABLE',
            message: res.detail ?? `Agent 框架 "${frameworkId}" 尚未登录`,
          },
        };
      }
      return {
        frameworkId,
        models: [],
        error: {
          code: 'FRAMEWORK_UNAVAILABLE',
          message: res.reason,
        },
      };
    } finally {
      rmSync(cleanTempCwd, { recursive: true, force: true });
    }
  }

  async executeTurn(
    cmd: ExecuteTurnCommand,
    options?: ExecuteTurnOptions,
  ): Promise<TurnExecutionResult> {
    if (options?.signal?.aborted) {
      return {
        status: 'CANCELLED',
        ...(cmd.nativeSessionId ? { nativeSessionId: cmd.nativeSessionId } : {}),
      };
    }

    const opening = this.#openingBridges;
    const cacheKey = `${cmd.botId}\0${cmd.roomKey}`;
    try {
      return await this.#runTurn(cmd, options, cacheKey, opening);
    } finally {
      const current = this.#sessions.get(cacheKey);
      if (current?.inFlight && opening === this.#openingBridges) {
        current.inFlight = false;
        current.lastUsedAt = Date.now();
        this.#sessions.delete(cacheKey);
        this.#sessions.set(cacheKey, current);
        await this.#trimSessions();
      }
    }
  }

  async #runTurn(
    cmd: ExecuteTurnCommand,
    options: ExecuteTurnOptions | undefined,
    cacheKey: string,
    opening: Set<BotCapabilityMcpBridge>,
  ): Promise<TurnExecutionResult> {
    const registry = await this.#getRegistry();
    const runtime = registry.get(cmd.frameworkId);
    if (!runtime) {
      return {
        status: 'FAILED',
        failureCode: 'FRAMEWORK_UNAVAILABLE',
        failureSummary: `Agent 框架 "${cmd.frameworkId}" 未注册或不可用`,
      };
    }

    const shellEnv = await this.#resolveShellEnv();
    const installation = await this.#probeInstallation(runtime, shellEnv);
    if (!installation) {
      return {
        status: 'FAILED',
        failureCode: 'FRAMEWORK_UNAVAILABLE',
        failureSummary: `Agent 框架 "${cmd.frameworkId}" 未安装或不可用`,
      };
    }

    if (opening !== this.#openingBridges) return { status: 'CANCELLED' };

    // HostRuntime serializes each key. Pin before configure, even if it rejects.
    let cached = this.#sessions.get(cacheKey);
    if (cached && this.#expired(cached, Date.now())) {
      await this.#evictCachedSession(cacheKey, cached.session);
      cached = undefined;
    }
    if (cached) cached.inFlight = true;
    const targetMemberEpoch = cmd.memberEpoch ?? 0;

    // Dispose old session handle if contextGeneration, memberEpoch, frameworkId, or cwd changed.
    if (
      cached &&
      (cached.contextGeneration !== cmd.contextGeneration ||
        cached.memberEpoch !== targetMemberEpoch ||
        cached.frameworkId !== cmd.frameworkId ||
        cached.cwd !== cmd.cwd ||
        (cmd.nativeSessionId && cmd.nativeSessionId !== cached.nativeSessionId))
    ) {
      await this.#evictCachedSession(cacheKey, cached.session);
      cached = undefined;
    }

    const targetModel = normalizeOptionalOption(cmd.modelId);
    const targetEffort = normalizeOptionalOption(cmd.reasoningEffort);
    const targetPersona = normalizeOptionalOption(cmd.persona);
    const resumeTarget = cmd.nativeSessionId ?? cached?.nativeSessionId ?? null;

    let session: Session | null = null;
    if (cached) {
      const personaChanged = cached.persona !== targetPersona;
      const modelClearedToDefault = targetModel === null && cached.modelId !== null;
      const optionsChanged =
        cached.modelId !== targetModel || cached.reasoningEffort !== targetEffort;

      if (personaChanged || modelClearedToDefault) {
        // Persona update or clearing modelId back to default cannot be done via session.configure():
        // dispose cached handle and resume with the updated options.
        await this.#evictCachedSession(cacheKey, cached.session);
        cached = undefined;
      } else if (!optionsChanged) {
        session = cached.session;
      } else if (typeof cached.session.configure === 'function') {
        // Runtimes with native between-turn configure() (e.g. Claude, Codex, Pi).
        let outcome: Awaited<ReturnType<NonNullable<Session['configure']>>> | null = null;
        try {
          outcome = await cached.session.configure({
            ...(targetModel ? { model: targetModel } : {}),
            effort: targetEffort,
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          if (isDeadSessionIndicator((error as { code?: string })?.code) || isDeadSessionIndicator(msg)) {
            await this.#evictCachedSession(cacheKey, cached.session);
            cached = undefined;
          } else {
            throw error;
          }
        }
        if (outcome && cached) {
          if (outcome.kind === 'accepted') {
            cached.modelId = targetModel;
            cached.reasoningEffort = targetEffort;
            session = cached.session;
          } else if (
            outcome.code === 'unsupported' ||
            outcome.code === 'runtime_refused'
          ) {
            return {
              status: 'FAILED',
              nativeSessionId: cached.nativeSessionId,
              failureCode: 'INVALID_RUNTIME_OPTION',
              failureSummary: outcome.reason,
            };
          } else {
            // Session exited or unavailable — dispose and fall through to resume.
            await this.#evictCachedSession(cacheKey, cached.session);
            cached = undefined;
          }
        }
      } else {
        // Runtimes without configure() (e.g. OpenCode, Cursor): dispose handle and resume with new options.
        await this.#evictCachedSession(cacheKey, cached.session);
        cached = undefined;
      }
    }

    if (!session) {
      const caps = installedSessionCapabilities(runtime, installation);
      const refused = caps.refusedSessionOptions;
      let bridge: BotCapabilityMcpBridge | undefined;
      try {
        if (
          this.#server &&
          refused?.mcpServers === undefined &&
          refused?.mcpServerCredentials === undefined &&
          caps.mcpTransports?.includes('http') === true
        ) {
          bridge = await BotCapabilityMcpBridge.start(this.#server);
          opening.add(bridge);
        }
        if (opening !== this.#openingBridges) {
          await bridge?.close();
          return { status: 'CANCELLED' };
        }
        const openOptions = this.#buildSessionOptions(
          { ...cmd, nativeSessionId: resumeTarget }, shellEnv, refused, bridge,
        );
        session = await runtime.session(installation, openOptions);
      } catch (error) {
        if (opening === this.#openingBridges) await bridge?.close();
        return this.#classifyOpenError(error);
      } finally {
        if (bridge) opening.delete(bridge);
      }
      if (opening !== this.#openingBridges) {
        await session.dispose().catch(() => {});
        return { status: 'CANCELLED', nativeSessionId: session.id };
      }
      cached = {
        inFlight: true,
        lastUsedAt: Date.now(),
        bridge,
        contextGeneration: cmd.contextGeneration,
        memberEpoch: targetMemberEpoch,
        frameworkId: cmd.frameworkId,
        nativeSessionId: session.id,
        cwd: cmd.cwd,
        modelId: targetModel,
        reasoningEffort: targetEffort,
        persona: targetPersona,
        session,
      };
      this.#sessions.set(cacheKey, cached);
      if (!this.#idleTimer && this.#sessionIdleTtlMs > 0) {
        this.#idleTimer = setInterval(() => void this.#trimSessions(), Math.min(this.#sessionIdleTtlMs, 60_000));
        this.#idleTimer.unref?.();
      }
      await this.#trimSessions();
    }

    if (options?.signal?.aborted) {
      return {
        status: 'CANCELLED',
        nativeSessionId: session.id,
      };
    }

    const startSeq = session.records().at(-1)?.seq ?? -1;
    options?.onPhaseSampler?.(() => resolvePhase(session, cmd.frameworkId));

    // HostRuntime serializes turns for each (botId, roomKey).
    const bridge = cached?.bridge;
    if (bridge) bridge.slot.current = cmd;
    let unsubscribeEvents: (() => void) | null = null;
    try {
      if (cmd.onTextDelta) {
        try {
          unsubscribeEvents = subscribeRootTextDeltas(session, cmd.onTextDelta);
        } catch {
          unsubscribeEvents = null;
        }
      }

      const images: InputImage[] = [];
      if (cmd.attachments && cmd.attachments.length > 0 && session.capabilities.images) {
        for (const att of cmd.attachments) {
          if (att.contentType.toLowerCase().startsWith('image/')) {
            images.push({ path: att.path, mediaType: att.contentType });
          }
        }
      }

      const run = await promptAndWait(session, cmd.prompt, {
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(images.length > 0 ? { images } : {}),
      });

      if (run.kind === 'ended') {
        if (run.outcome.kind === 'completed') {
          return {
            status: 'COMPLETED',
            nativeSessionId: session.id,
            text: completedText(session, startSeq, cmd.roomId, run.text),
          };
        }
        if (run.outcome.kind === 'aborted') {
          if (hasSessionExitedOrReleased(session, startSeq)) {
            await this.#evictCachedSession(cacheKey, session);
          }
          return {
            status: 'CANCELLED',
            nativeSessionId: session.id,
          };
        }
        if (
          hasSessionExitedOrReleased(session, startSeq) ||
          isDeadSessionIndicator(run.outcome.failure) ||
          isDeadSessionIndicator(run.outcome.reason)
        ) {
          await this.#evictCachedSession(cacheKey, session);
        }
        return {
          status: 'FAILED',
          nativeSessionId: session.id,
          failureCode: mapFailureClass(run.outcome.failure),
          failureSummary: run.outcome.reason,
        };
      }

      if (run.kind === 'interrupted') {
        if (hasSessionExitedOrReleased(session, startSeq)) {
          await this.#evictCachedSession(cacheKey, session);
        }
        return {
          status: 'CANCELLED',
          nativeSessionId: session.id,
        };
      }

      if (run.kind === 'rejected') {
        if (
          hasSessionExitedOrReleased(session, startSeq) ||
          isDeadSessionIndicator(run.code) ||
          isDeadSessionIndicator(run.reason)
        ) {
          await this.#evictCachedSession(cacheKey, session);
        }
        return {
          status: 'FAILED',
          nativeSessionId: session.id,
          failureCode: run.code === 'unsupported' ? 'INVALID_RUNTIME_OPTION' : 'RUNTIME_FAILED',
          failureSummary: run.reason,
        };
      }

      return {
        status: 'COMPLETED',
        nativeSessionId: session.id,
        text: '',
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        hasSessionExitedOrReleased(session, startSeq) ||
        error instanceof SessionNotFoundError ||
        (error instanceof RuntimeFailureError && isDeadSessionIndicator(error.failure)) ||
        isDeadSessionIndicator((error as { code?: string })?.code) ||
        isDeadSessionIndicator(message)
      ) {
        await this.#evictCachedSession(cacheKey, session);
      }
      if (options?.signal?.aborted) {
        return {
          status: 'CANCELLED',
          nativeSessionId: session.id,
        };
      }
      if (error instanceof UnsupportedOptionError || error instanceof ModelConfirmationError) {
        return {
          status: 'FAILED',
          nativeSessionId: session.id,
          failureCode: 'INVALID_RUNTIME_OPTION',
          failureSummary: error.message,
        };
      }
      return {
        status: 'FAILED',
        nativeSessionId: session.id,
        failureCode: 'RUNTIME_FAILED',
        failureSummary: message,
      };
    } finally {
      if (bridge) bridge.slot.current = null;
      if (unsubscribeEvents) {
        try {
          unsubscribeEvents();
        } catch {
          // Ignore observer unsubscribe errors.
        }
      }
    }
  }

  #expired(entry: CachedSession, now: number): boolean {
    return !entry.inFlight && this.#sessionIdleTtlMs > 0 && now - entry.lastUsedAt >= this.#sessionIdleTtlMs;
  }

  async #trimSessions(): Promise<void> {
    const now = Date.now();
    const evictions: Promise<void>[] = [];
    // Map iteration follows last completion. Remove entries synchronously
    // before awaiting cleanup so a concurrent turn cannot reclaim a victim.
    for (const [key, entry] of this.#sessions) {
      if (entry.inFlight) continue;
      if (this.#sessions.size <= this.#maxCachedSessions && !this.#expired(entry, now)) break;
      evictions.push(this.#evictCachedSession(key, entry.session));
    }
    await Promise.all(evictions);
  }

  #stopIdleTimer(): void {
    clearInterval(this.#idleTimer);
    this.#idleTimer = undefined;
  }

  async #evictCachedSession(cacheKey: string, session: Session): Promise<void> {
    const current = this.#sessions.get(cacheKey);
    if (current?.session !== session) return;
    this.#sessions.delete(cacheKey);
    if (!this.#sessions.size) this.#stopIdleTimer();
    await this.#disposeSession(current);
  }

  async #disposeSession({ session, bridge }: CachedSession): Promise<void> {
    await Promise.allSettled([bridge?.close(), session.dispose()]);
  }

  #buildSessionOptions(
    cmd: ExecuteTurnCommand,
    shellEnv: SessionOptions['env'] | undefined,
    refused: Runtime['refusedSessionOptions'],
    bridge?: BotCapabilityMcpBridge,
  ): SessionOptions {
    const env =
      shellEnv && refused?.env === undefined ? shellEnv : undefined;
    const persona = normalizeOptionalOption(cmd.persona);
    const model = normalizeOptionalOption(cmd.modelId);
    const effort = normalizeOptionalOption(cmd.reasoningEffort);

    const appendSystemPrompt = [persona, bridge && TOOL_INSTRUCTIONS].filter(Boolean).join('\n\n');

    // Default YOLO / no-approval mode: omit approvals and nativePermissions.
    return {
      cwd: cmd.cwd,
      ...(cmd.nativeSessionId ? { resume: cmd.nativeSessionId } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(env !== undefined ? { env } : {}),
      ...(bridge ? { mcpServers: [bridge.served.server] } : {}),
      ...(appendSystemPrompt && refused?.appendSystemPrompt === undefined ? { appendSystemPrompt } : {}),
    };
  }

  #classifyOpenError(error: unknown): TurnExecutionResult {
    if (error instanceof UnsupportedOptionError || error instanceof ModelConfirmationError) {
      return {
        status: 'FAILED',
        failureCode: 'INVALID_RUNTIME_OPTION',
        failureSummary: error.message,
      };
    }
    if (error instanceof RuntimeFailureError) {
      const code =
        error.code === 'runtime_outdated' || error.code === 'runtime_config_invalid'
          ? 'FRAMEWORK_UNAVAILABLE'
          : mapFailureClass(error.failure);
      return {
        status: 'FAILED',
        failureCode: code,
        failureSummary: error.reason,
      };
    }
    return {
      status: 'FAILED',
      failureCode: 'FRAMEWORK_UNAVAILABLE',
      failureSummary: error instanceof Error ? error.message : String(error),
    };
  }

  async dispose(): Promise<void> {
    const sessions = [...this.#sessions.values()];
    this.#sessions.clear();
    this.#stopIdleTimer();
    const opening = this.#openingBridges;
    this.#openingBridges = new Set();
    await Promise.allSettled([
      ...Array.from(opening, bridge => bridge.close()),
      ...sessions.map(entry => this.#disposeSession(entry)),
    ]);
  }
}
