import {
  DEFAULT_REPLY_INLINE_MAX_BYTES,
  normalizeMessageContent,
  parseReplyInlineMaxBytes,
  type BotTrigger,
  type ConnectedInfo,
  type DeliveryReceipt,
  type HostCatalogReport,
  type HostServerPort,
  type HistoryQueryRequest,
  type ModelsRequest,
  type RunQueryRequest,
  type RunSnapshot,
  type ScanRequest,
  type StoredRunResult,
  type Unsubscribe,
} from '../ports/host-server-port.js';
import type {
  ExecuteTurnCommand,
  RuntimeEnginePort,
  TurnExecutionResult,
} from '../ports/runtime-engine-port.js';
import { OutboxPump } from './outbox-pump.js';
import { ProgressReporter } from './progress-window.js';
import { prepareTurnInput } from './turn-input-loader.js';
import { sanitizeFailureCode, sanitizeFailureSummary } from './text-limits.js';
export * from './text-limits.js';
export { truncatePrefixUtf8 } from './full-text.js';
import { HostStateStore } from './host-state-store.js';
import { RunScheduler, type RunSchedulerOptions } from './run-scheduler.js';
import { ensureWorkspaceDirectory, resolveWorkspace, validateCustomWorkspaceDirectory } from './workspace-resolver.js';

export const DEFAULT_TURN_TIMEOUT_MS = 900_000;
const TURN_TIMEOUT_RESULT: StoredRunResult = {
  state: 'FAILED',
  failureCode: 'RUN_TIMEOUT',
  failureSummary: '单轮执行超过最大时长限制，已自动中止',
};
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 60_000;
export const DEFAULT_PROGRESS_INTERVAL_MS = 2_500;
export const DEFAULT_OUTBOX_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_ACK_RETRY_DELAY_MS = 500;
export interface HostRuntimeOptions extends RunSchedulerOptions {
  turnTimeoutMs?: number;
  hostId: string;
  aichatHome: string;
  server: HostServerPort;
  runtime: RuntimeEnginePort;
  store: HostStateStore;
  heartbeatIntervalMs?: number;
  progressIntervalMs?: number;
  /** @deprecated Outbox retries now follow the persisted next_retry_at. */
  outboxPollIntervalMs?: number;
  ackRetryDelayMs?: number;
  onLog?: (level: 'info' | 'warn' | 'error', message: string, detail?: unknown) => void;
}

interface ActiveEntry {
  readonly deliveryId: string;
  readonly runId: string;
  readonly botId: string;
  state: 'QUEUED' | 'RUNNING';
  progressSeq: number;
  readonly controller: AbortController;
  cancelled: boolean;
}

function normalizeReplyText(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

function extractPromptText(trigger: BotTrigger): string {
  if (trigger.message.kind === 'TEXT') {
    return trigger.message.body.text;
  }
  const normalized = normalizeMessageContent(trigger.message);
  const attSummary = normalized.attachments
    .map((att) => `[${att.kind}] ${att.fileName?.trim() || att.attachmentId}`)
    .join(', ');
  if (normalized.text && attSummary) {
    return `${normalized.text}\n${attSummary}`;
  }
  return normalized.text ?? attSummary;
}

function parseSeqNumber(seq: string): number {
  if (/^\d+$/.test(seq)) {
    const parsed = Number.parseInt(seq, 10);
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return 0;
}

/**
 * Resolve local SQLite `bot_sessions.member_epoch` per #615 locked contract:
 * - Direct rooms normalize to `0` to seamlessly continue legacy pre-#615 sessions.
 * - Group rooms use `trigger.targetMemberEpoch` (non-negative integer, defaulting to `0`).
 */
function resolveSessionMemberEpoch(trigger: BotTrigger): number {
  if (trigger.scope.kind === 'direct') {
    return 0;
  }
  const epoch = trigger.targetMemberEpoch;
  return typeof epoch === 'number' && Number.isSafeInteger(epoch) && epoch >= 0 ? epoch : 0;
}

/**
 * Core Module 3: HostRuntime.
 * Coordinates 1 Host -> N Bots concurrency, per-(botId, roomKey) FIFO serialization,
 * 60s idempotent delivery handover, heartbeats, full-text persistence,
 * HTTP single-channel outbox retries, and restart recovery.
 */
export class HostRuntime {
  readonly #hostId: string;
  readonly #aichatHome: string;
  readonly #server: HostServerPort;
  readonly #runtime: RuntimeEnginePort;
  readonly #store: HostStateStore;
  readonly #heartbeatIntervalMs: number;
  readonly #progressIntervalMs: number;
  readonly #ackRetryDelayMs: number;
  readonly #log: (level: 'info' | 'warn' | 'error', message: string, detail?: unknown) => void;

  #unsubscribers: Unsubscribe[] = [];
  #heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  #started = false;
  #stopped = false;
  #connectionEpoch: string | null = null;
  #sessionInlineMaxBytes = DEFAULT_REPLY_INLINE_MAX_BYTES;

  readonly #ackingDeliveries = new Set<string>();
  readonly #scheduler: RunScheduler;
  readonly #outbox: OutboxPump;
  readonly #turnTimeoutMs: number;
  readonly #activeEntries = new Map<string, ActiveEntry>();
  readonly #backgroundTasks = new Set<Promise<void>>();

  constructor(options: HostRuntimeOptions) {
    this.#scheduler = new RunScheduler(options);
    this.#turnTimeoutMs = options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    this.#hostId = options.hostId;
    this.#aichatHome = options.aichatHome;
    this.#server = options.server;
    this.#runtime = options.runtime;
    this.#store = options.store;
    this.#heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.#progressIntervalMs = Math.max(
      1,
      options.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS,
    );
    this.#ackRetryDelayMs = options.ackRetryDelayMs ?? DEFAULT_ACK_RETRY_DELAY_MS;
    this.#log = options.onLog ?? (() => {});
    this.#outbox = new OutboxPump(this.#store, this.#server, this.#log);
  }

  async start(): Promise<void> {
    if (this.#started) {
      return;
    }
    this.#started = true;
    this.#stopped = false;

    this.#store.setMeta('hostId', this.#hostId);
    const recovered = this.#store.recoverInterruptedRuns();
    if (recovered > 0) {
      this.#log('warn', `Marked ${recovered} interrupted run(s) as UNKNOWN_AFTER_RESTART`);
    }

    this.#unsubscribers = [
      this.#server.onConnected((info) => this.#handleConnected(info)),
      this.#server.onTrigger((trigger) => this.#track(this.#handleTrigger(trigger))),
      this.#server.onScanRequest((req) => this.#track(this.#handleScanRequest(req))),
      this.#server.onModelsRequest((req) => this.#track(this.#handleModelsRequest(req))),
      this.#server.onRunQuery((req) => this.#track(this.#handleRunQuery(req))),
      this.#server.onRunCancel((cancel) => this.cancelRun({ deliveryId: cancel.deliveryId })),
      this.#server.onHistoryQuery((req) => this.#track(this.#handleHistoryQuery(req))),
    ];

    this.#heartbeatTimer = setInterval(() => {
      this.#track(this.#emitHeartbeats());
    }, this.#heartbeatIntervalMs);
    this.#heartbeatTimer.unref?.();

    await this.#server.connect();
  }

  async stop(): Promise<void> {
    if (this.#stopped) {
      return;
    }
    this.#stopped = true;
    this.#connectionEpoch = null;

    if (this.#heartbeatTimer) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
    }

    this.#outbox.stop();
    // Stop input downloads without turning shutdown into a user cancellation.
    for (const entry of this.#activeEntries.values()) {
      if (entry.state === 'QUEUED') entry.controller.abort();
    }

    for (const unsub of this.#unsubscribers) {
      unsub();
    }
    this.#unsubscribers = [];

    await this.#runtime.dispose().catch(() => {});
    await this.#server.disconnect().catch(() => {});
    await this.waitForIdle();
  }

  async waitForIdle(): Promise<void> {
    // Join tasks first so we also observe any pump they started. During an upload
    // new tasks may have arrived, so recheck the set after the pump has drained.
    do {
      await Promise.allSettled(this.#backgroundTasks);
      await this.#outbox.waitForIdle();
    } while (this.#backgroundTasks.size > 0);
  }

  /** Number of currently tracked QUEUED/RUNNING deliveries in the single-key in-flight map. */
  get activeEntryCount(): number {
    return this.#activeEntries.size;
  }

  /**
   * Cancel an in-flight (QUEUED or RUNNING) delivery by its immutable deliveryId.
   * Unknown or already-settled deliveryIds are ignored.
   */
  cancelRun({ deliveryId }: { deliveryId: string }): void {
    const entry = this.#activeEntries.get(deliveryId);
    if (!entry) {
      return;
    }
    entry.cancelled = true;
    entry.controller.abort();
  }

  #track(promise: Promise<void>): void {
    const tracked = promise.catch((error) => {
      this.#log('error', 'Unhandled HostRuntime background error', error);
    });
    this.#backgroundTasks.add(tracked);
    void tracked.finally(() => {
      this.#backgroundTasks.delete(tracked);
    });
  }

  #handleConnected(info: ConnectedInfo): void {
    if (this.#stopped) return;

    this.#connectionEpoch = info.connectionEpoch;
    this.#sessionInlineMaxBytes =
      parseReplyInlineMaxBytes(info.replyInlineMaxBytes) ?? DEFAULT_REPLY_INLINE_MAX_BYTES;
    this.#log('info', `Connected to server (epoch=${info.connectionEpoch})`);

    // Async non-blocking catalog report after ws.ready — MUST omit requestId.
    this.#track(this.#scanAndReportCatalog(undefined));
    // Reset backoff and flush any pending HTTP outbox entries immediately (e.g. after reconnect/re-enable).
    this.#track(this.#outbox.onConnected(info.connectionEpoch, this.#sessionInlineMaxBytes));
  }

  async #scanAndReportCatalog(requestId: string | undefined): Promise<void> {
    const scan = await this.#runtime.scanHost();
    if (this.#stopped) {
      return;
    }
    const report: HostCatalogReport = {
      hostId: this.#hostId,
      osPlatform: scan.osPlatform,
      osArch: scan.osArch,
      frameworks: scan.frameworks,
    };
    await this.#server.reportCatalog(report, requestId);
  }

  async #handleScanRequest(req: ScanRequest): Promise<void> {
    // Reply to host.scan.request MUST echo requestId.
    await this.#scanAndReportCatalog(req.requestId);
  }

  async #handleModelsRequest(req: ModelsRequest): Promise<void> {
    try {
      const result = await this.#runtime.listModels(req.frameworkId);
      if (!this.#stopped) {
        await this.#server.reportModels(result, req.requestId);
      }
    } catch (error) {
      if (!this.#stopped) {
        await this.#server.reportModels(
          {
            frameworkId: req.frameworkId,
            models: [],
            error: {
              code: 'FRAMEWORK_UNAVAILABLE',
              message: error instanceof Error ? error.message : String(error),
            },
          },
          req.requestId,
        );
      }
    }
  }

  async #handleTrigger(trigger: BotTrigger): Promise<void> {
    let workspace: { roomKey: string; cwd: string };
    try {
      workspace = resolveWorkspace(
        this.#aichatHome,
        trigger.botId,
        trigger.ownerAccountId,
        trigger.scope,
      );
    } catch (error) {
      this.#log('warn', `Rejected trigger ${trigger.deliveryId} with invalid workspace scope`, error);
      return;
    }

    const contextGeneration = String(trigger.contextGeneration);
    const promptText = extractPromptText(trigger);

    // 1. Durably persist deliveryId BEFORE sending delivery.ack.
    const { record } = this.#store.recordDeliveryPending({
      deliveryId: trigger.deliveryId,
      botId: trigger.botId,
      roomId: trigger.roomId,
      roomKey: workspace.roomKey,
      contextGeneration,
      messageId: trigger.message.messageId,
      triggerUserId: trigger.triggerUserId,
      frameworkId: trigger.frameworkId,
      modelId: trigger.modelId,
      reasoningEffort: trigger.reasoningEffort,
      promptText,
    });

    // Idempotent duplicate delivery handling:
    if (record.outboxPending) {
      this.#track(this.flushOutbox());
      return;
    }
    if (
      record.runId !== null ||
      record.state === 'EXPIRED' ||
      record.state === 'NOT_FOUND'
    ) {
      return;
    }
    if (this.#ackingDeliveries.has(trigger.deliveryId)) {
      return;
    }

    // 2. Idempotent delivery.ack handover loop (only start after obtaining runId).
    this.#ackingDeliveries.add(trigger.deliveryId);
    let receipt: DeliveryReceipt | null = null;
    try {
      receipt = await this.#ackUntilSettled(trigger);
    } finally {
      this.#ackingDeliveries.delete(trigger.deliveryId);
    }

    if (!receipt || this.#stopped) {
      return;
    }

    if (receipt.status === 'EXPIRED' || receipt.status === 'NOT_FOUND') {
      this.#store.markDeliveryDropped(trigger.deliveryId, receipt.status);
      return;
    }

    if (receipt.status !== 'RECEIVED' || !receipt.runId) {
      return;
    }

    // 3. Durably bind runId before enqueueing execution.
    const bound = this.#store.bindRunId(trigger.deliveryId, receipt.runId);
    if (!bound) {
      return;
    }

    const runId = receipt.runId;
    const entry: ActiveEntry = {
      deliveryId: trigger.deliveryId,
      runId,
      botId: trigger.botId,
      state: 'QUEUED',
      progressSeq: 1,
      controller: new AbortController(),
      cancelled: false,
    };
    // Keep the tracked trigger pending through queueing and execution for stop/waitForIdle.
    await new Promise<void>((resolve, reject) => {
      const queueKey = `${trigger.botId}\0${workspace.roomKey}`;
      const accepted = this.#scheduler.tryEnqueue(queueKey, () =>
        this.#executeRun(trigger, runId, workspace.roomKey, workspace.cwd, entry).then(resolve, reject),
      );
      if (!accepted) {
        this.#store.recordTerminalResult(runId, {
          state: 'FAILED',
          failureCode: 'HOST_QUEUE_FULL',
          failureSummary: '宿主当前房间排队已满，请稍后重试',
        });
        resolve(this.flushOutbox());
        return;
      }

      this.#activeEntries.set(trigger.deliveryId, entry);
      void this.#server
        .sendHeartbeat({
          runId,
          botId: trigger.botId,
          progressSeq: entry.progressSeq,
          state: 'QUEUED',
        })
        .catch(() => {});
    });
  }

  async #ackUntilSettled(trigger: BotTrigger): Promise<DeliveryReceipt | null> {
    const deadlineMs = Date.parse(trigger.handoverDeadline);
    const effectiveDeadline = Number.isFinite(deadlineMs) ? deadlineMs : Date.now() + 60_000;

    while (!this.#stopped) {
      if (Date.now() > effectiveDeadline) {
        return null;
      }
      try {
        return await this.#server.ackDelivery(trigger.deliveryId, trigger.botId);
      } catch (error) {
        this.#log('warn', `delivery.ack failed for ${trigger.deliveryId}, will retry before deadline`, error);
        const remaining = effectiveDeadline - Date.now();
        if (remaining <= 0 || this.#stopped) {
          return null;
        }
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(this.#ackRetryDelayMs, remaining)),
        );
      }
    }
    return null;
  }

  #failWorkspace(runId: string): Promise<void> {
    this.#store.recordTerminalResult(runId, {
      state: 'FAILED',
      failureCode: 'WORKSPACE_UNAVAILABLE',
      failureSummary: '自定义工作目录不存在或无权访问，请修正话题工作目录设置',
    });
    return this.flushOutbox();
  }

  async #executeRun(
    trigger: BotTrigger,
    runId: string,
    roomKey: string,
    defaultCwd: string,
    entry: ActiveEntry,
  ): Promise<void> {
    let cleanup: (() => void) | undefined;
    const timeout = new AbortController();
    try {
      // Short-circuit #1 (before fetchDeliveryContext): skip QUEUED run cancelled before FIFO head.
      if (this.#finishIfCancelled(entry)) return;
      if (this.#stopped) {
        return;
      }

      const { customCwd } = trigger;
      if (customCwd != null && !validateCustomWorkspaceDirectory(customCwd)) {
        return this.#failWorkspace(runId);
      }

      // Fast-fail if Bot has no configured frameworkId.
      if (!trigger.frameworkId) {
        this.#store.recordTerminalResult(runId, {
          state: 'FAILED',
          failureCode: sanitizeFailureCode('FRAMEWORK_NOT_CONFIGURED'),
          failureSummary: sanitizeFailureSummary('该 Bot 尚未配置 Agent 框架，请先在管理面板选择框架'),
        });
        await this.flushOutbox();
        return;
      }

      const cwd = customCwd ?? defaultCwd;
      if (customCwd == null) ensureWorkspaceDirectory(defaultCwd);
      const contextGeneration = String(trigger.contextGeneration);
      const memberEpoch = resolveSessionMemberEpoch(trigger);
      const storedSession = this.#store.getSession(
        trigger.botId,
        roomKey,
        contextGeneration,
        memberEpoch,
      );

      // Never resume a native session or its watermark in another directory.
      const existingSession = storedSession?.cwd === cwd ? storedSession : null;
      const input = await prepareTurnInput({
        server: this.#server,
        trigger,
        afterSeq: existingSession?.lastAbsorbedSeq ?? 0,
        signal: entry.controller.signal,
        logger: this.#log,
      });
      cleanup = input.cleanup;
      const { deliveryContext, rendered } = input;

      // Short-circuit #2 (before executeTurn): skip run cancelled during context fetch / attachment download.
      if (this.#finishIfCancelled(entry)) return;
      if (this.#stopped) {
        return;
      }

      // The directory may disappear during the context fetch or attachment downloads.
      if (customCwd != null && !validateCustomWorkspaceDirectory(customCwd)) {
        return this.#failWorkspace(runId);
      }
      this.#markRunning(entry);
      const limit = parseReplyInlineMaxBytes(deliveryContext.replyInlineMaxBytes);
      const command: ExecuteTurnCommand = {
        runId,
        botId: trigger.botId,
        roomKey,
        roomId: trigger.roomId,
        roomType: deliveryContext.roomType,
        parentRoomId: deliveryContext.parentRoomId,
        parentRoomType: deliveryContext.parentRoomType,
        triggerUserId: trigger.triggerUserId,
        triggerMessageId: trigger.message.messageId,
        inlineMaxBytes: limit ?? this.#sessionInlineMaxBytes,
        contextGeneration,
        memberEpoch,
        frameworkId: trigger.frameworkId,
        nativeSessionId: existingSession?.nativeSessionId ?? null,
        modelId: trigger.modelId,
        reasoningEffort: trigger.reasoningEffort,
        persona: trigger.persona,
        cwd,
        prompt: rendered.prompt,
        attachments: rendered.images,
      };
      const execution = await this.#executeTurn(command, entry, timeout);

      if (this.#stopped && !entry.cancelled) {
        return;
      }

      const terminalPayload: StoredRunResult = entry.cancelled
        ? { state: 'CANCELLED' }
        : timeout.signal.aborted
          ? TURN_TIMEOUT_RESULT
          : this.#buildTerminalPayload(execution);
      this.#saveSession(command, execution, terminalPayload, trigger.message.seq);

      if (this.#finishIfCancelled(entry)) return;

      this.#store.recordTerminalResult(runId, terminalPayload);
      if (terminalPayload.state === 'COMPLETED' && limit !== undefined) {
        this.#outbox.rememberInlineMaxBytes(runId, limit);
      }
    } catch (error) {
      if (this.#stopped && !entry.cancelled) {
        return;
      }
      if (this.#finishIfCancelled(entry)) return;

      const failure: StoredRunResult = timeout.signal.aborted
        ? TURN_TIMEOUT_RESULT
        : {
            state: 'FAILED',
            failureCode: sanitizeFailureCode('RUNTIME_FAILED'),
            failureSummary: sanitizeFailureSummary(
              error instanceof Error ? error.message : String(error),
            ),
          };
      this.#store.recordTerminalResult(runId, failure);
    } finally {
      this.#activeEntries.delete(trigger.deliveryId);
      cleanup?.();
    }
    // Delivery errors must never overwrite the durable execution result with RUNTIME_FAILED.
    await this.flushOutbox();
  }

  #finishIfCancelled(entry: ActiveEntry): boolean {
    if (!entry.cancelled) return false;

    // The server has already settled a user cancellation. Do not post it again.
    this.#store.recordTerminalResult(
      entry.runId,
      { state: 'CANCELLED' },
      { outboxPending: false },
    );
    return true;
  }

  #markRunning(entry: ActiveEntry): void {
    this.#store.markRunRunning(entry.runId);
    entry.state = 'RUNNING';
    entry.progressSeq += 1;
    void this.#server
      .sendHeartbeat({
        runId: entry.runId,
        botId: entry.botId,
        progressSeq: entry.progressSeq,
        state: 'RUNNING',
      })
      .catch(() => {});
  }

  async #executeTurn(
    command: ExecuteTurnCommand,
    entry: ActiveEntry,
    timeout: AbortController,
  ): Promise<TurnExecutionResult> {
    const signal = AbortSignal.any([entry.controller.signal, timeout.signal]);
    const progress = new ProgressReporter(
      (frame) => {
        if (this.#stopped || !this.#connectionEpoch || signal.aborted) return;
        return this.#server.sendProgress({ runId: command.runId, ...frame });
      },
      this.#progressIntervalMs,
    );

    const timer = setTimeout(() => timeout.abort(), this.#turnTimeoutMs);
    try {
      return await this.#runtime.executeTurn(
        {
          ...command,
          onTextDelta: (delta) => progress.pushDelta(delta),
        },
        {
          signal,
          onPhaseSampler: (sampler) => progress.updatePhase(sampler),
        },
      );
    } finally {
      clearTimeout(timer);
      progress.stop();
    }
  }

  #saveSession(
    command: ExecuteTurnCommand,
    execution: TurnExecutionResult,
    terminalPayload: StoredRunResult,
    messageSeq: string,
  ): void {
    const nativeSessionId = execution.nativeSessionId ?? command.nativeSessionId;
    if (!nativeSessionId) return;

    // Keep the session identity used for this turn. Only an absorbed prompt may
    // advance the watermark, even when a failed turn yielded a resumable session.
    const shouldAdvanceWatermark =
      terminalPayload.state === 'COMPLETED' || terminalPayload.state === 'NO_REPLY';
    this.#store.upsertSession({
      botId: command.botId,
      roomKey: command.roomKey,
      contextGeneration: command.contextGeneration,
      memberEpoch: command.memberEpoch,
      frameworkId: command.frameworkId,
      nativeSessionId,
      cwd: command.cwd,
      lastModelId: command.modelId ?? null,
      lastReasoningEffort: command.reasoningEffort ?? null,
      ...(shouldAdvanceWatermark
        ? { lastAbsorbedSeq: parseSeqNumber(messageSeq) }
        : {}),
    });
  }

  #buildTerminalPayload(
    execution: TurnExecutionResult,
  ): StoredRunResult {
    if (execution.status === 'COMPLETED') {
      const trimmed = execution.text.trim();
      if (!trimmed || trimmed === 'NO_REPLY') return { state: 'NO_REPLY' };
      return {
        state: 'COMPLETED',
        result: {
          kind: 'TEXT',
          body: { text: normalizeReplyText(execution.text) },
        },
      };
    }

    if (execution.status === 'FAILED') {
      return {
        state: 'FAILED',
        failureCode: sanitizeFailureCode(execution.failureCode),
        failureSummary: sanitizeFailureSummary(execution.failureSummary),
      };
    }

    if (execution.status === 'CANCELLED') {
      return { state: 'CANCELLED' };
    }

    return { state: 'NO_REPLY' };
  }

  async #emitHeartbeats(): Promise<void> {
    if (this.#stopped || !this.#connectionEpoch) {
      return;
    }
    for (const entry of this.#activeEntries.values()) {
      if (entry.cancelled) {
        continue;
      }
      entry.progressSeq += 1;
      await this.#server
        .sendHeartbeat({
          runId: entry.runId,
          botId: entry.botId,
          progressSeq: entry.progressSeq,
          state: entry.state,
        })
        .catch(() => {});
    }
  }

  flushOutbox(): Promise<void> {
    return this.#outbox.flush();
  }

  async #handleRunQuery(req: RunQueryRequest): Promise<void> {
    // run.snapshot is strictly read-only status refresh; terminal commit is HTTP-only.
    const row = this.#store.getDeliveryByRunId(req.runId);
    if (!row || row.botId !== req.botId) {
      await this.#server.respondRunQuery(
        {
          runId: req.runId,
          botId: req.botId,
          state: 'UNKNOWN_AFTER_RESTART',
        },
        req.requestId,
      );
      return;
    }

    const snapshot: RunSnapshot = {
      runId: req.runId,
      botId: req.botId,
      state:
        row.state === 'RECEIVED_PENDING_RUN' ||
        row.state === 'EXPIRED' ||
        row.state === 'NOT_FOUND'
          ? 'UNKNOWN_AFTER_RESTART'
          : row.state,
      ...(row.state === 'FAILED'
        ? {
            failureCode: sanitizeFailureCode(row.failureCode),
            failureSummary: sanitizeFailureSummary(row.failureSummary),
          }
        : {}),
    };
    await this.#server.respondRunQuery(snapshot, req.requestId);
  }

  async #handleHistoryQuery(req: HistoryQueryRequest): Promise<void> {
    if (req.view === 'SESSIONS') {
      const page = this.#store.listHistorySessions(req.botId, req.cursor, req.limit);
      await this.#server.respondHistory(
        {
          botId: req.botId,
          items: page.items,
          nextCursor: page.nextCursor,
        },
        req.requestId,
      );
      return;
    }

    const page = this.#store.listHistoryTurns(req.botId, req.roomKey, req.cursor, req.limit);
    await this.#server.respondHistory(
      {
        botId: req.botId,
        items: page.items,
        nextCursor: page.nextCursor,
      },
      req.requestId,
    );
  }
}
