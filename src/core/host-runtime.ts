import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import {
  AttachmentUploadError,
  DEFAULT_REPLY_INLINE_MAX_BYTES,
  isAttachmentUnavailableError,
  normalizeMessageContent,
  parseReplyInlineMaxBytes,
  type BotTrigger,
  type ConnectedInfo,
  type DeliveryReceipt,
  type HostCatalogReport,
  type HostServerPort,
  type HistoryQueryRequest,
  type ModelsRequest,
  type RunPhase,
  type RunQueryRequest,
  type RunResultPayload,
  type RunSnapshot,
  type ScanRequest,
  type StoredRunResult,
  type Unsubscribe,
} from '../ports/host-server-port.js';
import type { RuntimeEnginePort } from '../ports/runtime-engine-port.js';
import { HostStateStore, type DeliveryRunRecord } from './host-state-store.js';
import {
  renderPromptContext,
  type DownloadedTriggerAttachment,
  type ResolvedQuotedAttachment,
} from './prompt-context-renderer.js';
import { ensureWorkspaceDirectory, resolveWorkspace } from './workspace-resolver.js';

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 60_000;
export const DEFAULT_PROGRESS_INTERVAL_MS = 2_500;
export const MAX_PROGRESS_TEXT_BYTES = 16_384;
export const PROGRESS_TRUNCATION_PREFIX = '…\n';
export const DEFAULT_OUTBOX_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_ACK_RETRY_DELAY_MS = 500;
export const MAX_FAILURE_CODE_CODEPOINTS = 64;
export const MAX_FAILURE_SUMMARY_CODEPOINTS = 256;

export function truncateCodePoints(value: string, maxCodePoints: number): string {
  const codePoints = Array.from(value);
  return codePoints.length <= maxCodePoints
    ? value
    : codePoints.slice(0, maxCodePoints).join('');
}

/**
 * Return `text` unchanged when its UTF-8 byte length is within `maxBytes`;
 * otherwise retain the longest complete-code-point tail that fits together with
 * `prefix` inside `maxBytes` UTF-8 bytes (never splitting multi-byte UTF-8
 * characters or UTF-16 surrogate pairs).
 */
export function truncateProgressTextUtf8(
  text: string,
  maxBytes: number = MAX_PROGRESS_TEXT_BYTES,
  prefix: string = PROGRESS_TRUNCATION_PREFIX,
): string {
  if (maxBytes <= 0) {
    return '';
  }
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text;
  }
  const prefixBytes = Buffer.byteLength(prefix, 'utf8');
  if (prefixBytes >= maxBytes) {
    return '';
  }
  const tailBudget = maxBytes - prefixBytes;
  let usedBytes = 0;
  let startIndex = text.length;
  let i = text.length;

  while (i > 0) {
    let codePointStart = i - 1;
    const unit = text.charCodeAt(codePointStart);
    let cpBytes: number;
    if (
      unit >= 0xdc00 &&
      unit <= 0xdfff &&
      codePointStart > 0 &&
      text.charCodeAt(codePointStart - 1) >= 0xd800 &&
      text.charCodeAt(codePointStart - 1) <= 0xdbff
    ) {
      codePointStart -= 1;
      cpBytes = 4;
    } else if (unit <= 0x7f) {
      cpBytes = 1;
    } else if (unit <= 0x7ff) {
      cpBytes = 2;
    } else {
      cpBytes = 3;
    }
    if (usedBytes + cpBytes > tailBudget) {
      break;
    }
    usedBytes += cpBytes;
    startIndex = codePointStart;
    i = codePointStart;
  }

  return prefix + text.slice(startIndex);
}

/** Keep a complete UTF-8 prefix, counting the suffix only when truncation is needed. */
export function truncatePrefixUtf8(text: string, maxBytes: number, suffix: string): string {
  if (text.length <= maxBytes && Buffer.byteLength(text) <= maxBytes) {
    return text;
  }
  let remaining = maxBytes - Buffer.byteLength(suffix);
  if (remaining < 0) {
    return '';
  }
  let end = 0;
  for (const point of text) {
    remaining -= Buffer.byteLength(point);
    if (remaining < 0) break;
    end += point.length;
  }
  return text.slice(0, end) + suffix;
}

export function sanitizeFailureCode(code: string | null | undefined): string {
  const trimmed = (code ?? '').trim();
  const base = trimmed.length > 0 ? trimmed : 'RUNTIME_FAILED';
  return truncateCodePoints(base, MAX_FAILURE_CODE_CODEPOINTS);
}

export function sanitizeFailureSummary(summary: string | null | undefined): string | null {
  if (summary == null) {
    return null;
  }
  const trimmed = summary.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const clipped = truncateCodePoints(trimmed, MAX_FAILURE_SUMMARY_CODEPOINTS).trim();
  return clipped.length > 0 ? clipped : null;
}

export interface HostRuntimeOptions {
  hostId: string;
  aichatHome: string;
  server: HostServerPort;
  runtime: RuntimeEnginePort;
  store: HostStateStore;
  heartbeatIntervalMs?: number;
  progressIntervalMs?: number;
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

function attachmentExtension(contentType: string, baseName?: string | null): string {
  if (baseName) {
    const ext = extname(baseName);
    if (ext && /^\.[A-Za-z0-9]{1,11}$/.test(ext)) {
      return ext;
    }
  }
  switch (contentType.toLowerCase()) {
    case 'image/png':
      return '.png';
    case 'image/jpeg':
      return '.jpg';
    case 'image/gif':
      return '.gif';
    case 'image/webp':
      return '.webp';
    case 'application/pdf':
      return '.pdf';
    case 'text/plain':
      return '.txt';
    case 'application/json':
      return '.json';
    default:
      return '.bin';
  }
}

function safeAttachmentFileName(
  prefix: 'quoted' | 'current',
  index: number,
  attachmentId: string,
  contentType: string,
  fileName?: string | null,
): string {
  const safeId = (attachmentId.replace(/[^A-Za-z0-9_-]/g, '_') || 'att').slice(0, 64);
  const rawBaseName = fileName ? fileName.split(/[\\/]/).pop() ?? '' : '';
  const ext = attachmentExtension(contentType, rawBaseName);
  const rawStem =
    rawBaseName && ext && rawBaseName.endsWith(ext)
      ? rawBaseName.slice(0, -ext.length)
      : rawBaseName;
  const safeStem = rawStem
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .replace(/^[_.-]+|[_.-]+$/g, '')
    .slice(0, 48);
  const seq = String(index + 1);
  return safeStem
    ? `${prefix}-${seq}-${safeId}-${safeStem}${ext}`
    : `${prefix}-${seq}-${safeId}${ext}`;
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

function payloadFromRecord(record: DeliveryRunRecord): StoredRunResult | null {
  switch (record.resultState) {
    case 'COMPLETED':
      return {
        state: 'COMPLETED',
        result: {
          kind: 'TEXT',
          body: { text: record.resultText ?? '' },
        },
      };
    case 'FAILED':
      return {
        state: 'FAILED',
        failureCode: sanitizeFailureCode(record.failureCode),
        failureSummary: sanitizeFailureSummary(record.failureSummary),
      };
    case 'NO_REPLY':
      return { state: 'NO_REPLY' };
    case 'CANCELLED':
      return { state: 'CANCELLED' };
    case 'UNKNOWN_AFTER_RESTART':
      return { state: 'UNKNOWN_AFTER_RESTART' };
    default:
      return null;
  }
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
  readonly #outboxPollIntervalMs: number;
  readonly #ackRetryDelayMs: number;
  readonly #log: (level: 'info' | 'warn' | 'error', message: string, detail?: unknown) => void;

  #unsubscribers: Unsubscribe[] = [];
  #heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  #outboxTimer: ReturnType<typeof setInterval> | null = null;
  #started = false;
  #stopped = false;
  #connectionEpoch: string | null = null;
  #sessionInlineMaxBytes = DEFAULT_REPLY_INLINE_MAX_BYTES;
  // Keep context authoritative for each live run across retries. Recovered runs use the new session.
  readonly #inlineMaxBytesByRun = new Map<string, number>();

  readonly #ackingDeliveries = new Set<string>();
  readonly #queues = new Map<string, Promise<void>>();
  readonly #activeEntries = new Map<string, ActiveEntry>();
  readonly #inFlightOutbox = new Set<string>();
  readonly #backgroundTasks = new Set<Promise<void>>();

  constructor(options: HostRuntimeOptions) {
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
    this.#outboxPollIntervalMs = options.outboxPollIntervalMs ?? DEFAULT_OUTBOX_POLL_INTERVAL_MS;
    this.#ackRetryDelayMs = options.ackRetryDelayMs ?? DEFAULT_ACK_RETRY_DELAY_MS;
    this.#log = options.onLog ?? (() => {});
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

    this.#outboxTimer = setInterval(() => {
      this.#track(this.flushOutbox());
    }, this.#outboxPollIntervalMs);
    this.#outboxTimer.unref?.();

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
    if (this.#outboxTimer) {
      clearInterval(this.#outboxTimer);
      this.#outboxTimer = null;
    }
    for (const unsub of this.#unsubscribers) {
      unsub();
    }
    this.#unsubscribers = [];

    await this.#runtime.dispose().catch(() => {});
    await this.#server.disconnect().catch(() => {});
    await Promise.allSettled([...this.#backgroundTasks]);
  }

  async waitForIdle(): Promise<void> {
    while (this.#backgroundTasks.size > 0 || this.#queues.size > 0) {
      const pending = [...this.#backgroundTasks, ...this.#queues.values()];
      await Promise.allSettled(pending);
    }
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
    this.#connectionEpoch = info.connectionEpoch;
    this.#sessionInlineMaxBytes =
      parseReplyInlineMaxBytes(info.replyInlineMaxBytes) ?? DEFAULT_REPLY_INLINE_MAX_BYTES;
    this.#log('info', `Connected to server (epoch=${info.connectionEpoch})`);

    // Async non-blocking catalog report after ws.ready — MUST omit requestId.
    this.#track(this.#scanAndReportCatalog(undefined));
    // Reset backoff and flush any pending HTTP outbox entries immediately (e.g. after reconnect/re-enable).
    this.#store.resetOutboxRetrySchedule();
    this.#track(this.flushOutbox());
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
    this.#activeEntries.set(trigger.deliveryId, entry);
    void this.#server
      .sendHeartbeat({
        runId,
        botId: trigger.botId,
        progressSeq: entry.progressSeq,
        state: 'QUEUED',
      })
      .catch(() => {});

    // 4. Enqueue into per-(botId, roomKey) FIFO queue (different keys run concurrently).
    this.#enqueueRoomTask(trigger.botId, workspace.roomKey, async () => {
      await this.#executeRun(trigger, runId, workspace.roomKey, workspace.cwd, entry);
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

  #enqueueRoomTask(botId: string, roomKey: string, task: () => Promise<void>): void {
    const queueKey = `${botId}\0${roomKey}`;
    const prev = this.#queues.get(queueKey) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(task)
      .catch((error) => {
        this.#log('error', `Queued run failed for ${botId}/${roomKey}`, error);
      })
      .finally(() => {
        if (this.#queues.get(queueKey) === next) {
          this.#queues.delete(queueKey);
        }
      });
    this.#queues.set(queueKey, next);
    this.#track(next);
  }

  async #executeRun(
    trigger: BotTrigger,
    runId: string,
    roomKey: string,
    cwd: string,
    entry: ActiveEntry,
  ): Promise<void> {
    let attachmentTempDir: string | null = null;
    try {
      // Short-circuit #1 (before fetchDeliveryContext): skip QUEUED run cancelled before FIFO head.
      if (entry.cancelled) {
        this.#store.recordTerminalResult(runId, { state: 'CANCELLED' }, { outboxPending: false });
        return;
      }
      if (this.#stopped) {
        return;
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

      ensureWorkspaceDirectory(cwd);
      const contextGeneration = String(trigger.contextGeneration);
      const memberEpoch = resolveSessionMemberEpoch(trigger);
      const existingSession = this.#store.getSession(
        trigger.botId,
        roomKey,
        contextGeneration,
        memberEpoch,
      );

      // Warm resumable session passes last_absorbed_seq; cold session passes 0.
      const afterSeq = existingSession ? existingSession.lastAbsorbedSeq : 0;

      // Single-shot context fetch at FIFO head; failures MUST fail this run (no silent degradation).
      const deliveryContext = await this.#server.fetchDeliveryContext(
        trigger.deliveryId,
        afterSeq,
      );

      const ensureTempDir = (): string => {
        if (!attachmentTempDir) {
          attachmentTempDir = mkdtempSync(join(tmpdir(), 'aichat-input-'));
        }
        return attachmentTempDir;
      };

      // Pre-download optional quoted attachments (<= 5): per-attachment 410/404 degrades ONLY
      // that attachment to an unavailable text notice; remaining healthy attachments proceed.
      const quotedAttachments: ResolvedQuotedAttachment[] = [];
      if (deliveryContext.quotedMessage) {
        const quotedParts = normalizeMessageContent(deliveryContext.quotedMessage);
        for (let i = 0; i < quotedParts.attachments.length; i += 1) {
          if (entry.cancelled || this.#stopped) {
            break;
          }
          const quotedMeta = quotedParts.attachments[i];
          const destPath = join(
            ensureTempDir(),
            safeAttachmentFileName(
              'quoted',
              i,
              quotedMeta.attachmentId,
              quotedMeta.contentType,
              quotedMeta.fileName,
            ),
          );
          try {
            await this.#server.downloadAttachment(
              trigger.deliveryId,
              quotedMeta.attachmentId,
              destPath,
            );
            quotedAttachments.push({
              status: 'downloaded',
              kind: quotedMeta.kind,
              path: destPath,
              attachment: quotedMeta,
            });
          } catch (error) {
            if (isAttachmentUnavailableError(error)) {
              quotedAttachments.push({
                status: 'unavailable',
                kind: quotedMeta.kind,
                attachment: quotedMeta,
              });
            } else {
              throw error;
            }
          }
        }
      }

      // Pre-download current trigger attachments (<= 5): ANY failure on ANY attachment fails this run.
      const currentAttachments: DownloadedTriggerAttachment[] = [];
      const triggerParts = normalizeMessageContent(trigger.message);
      for (let i = 0; i < triggerParts.attachments.length; i += 1) {
        if (entry.cancelled || this.#stopped) {
          break;
        }
        const currentMeta = triggerParts.attachments[i];
        const destPath = join(
          ensureTempDir(),
          safeAttachmentFileName(
            'current',
            i,
            currentMeta.attachmentId,
            currentMeta.contentType,
            currentMeta.fileName,
          ),
        );
        await this.#server.downloadAttachment(
          trigger.deliveryId,
          currentMeta.attachmentId,
          destPath,
        );
        currentAttachments.push({
          kind: currentMeta.kind,
          path: destPath,
          attachment: currentMeta,
        });
      }

      // Short-circuit #2 (before executeTurn): skip run cancelled during context fetch / attachment download.
      if (entry.cancelled) {
        this.#store.recordTerminalResult(runId, { state: 'CANCELLED' }, { outboxPending: false });
        return;
      }
      if (this.#stopped) {
        return;
      }

      // Render prompt purely in memory — deliveries_and_runs.prompt_text remains untouched raw input.
      const rendered = renderPromptContext({
        botId: trigger.botId,
        triggerMessage: trigger.message,
        context: deliveryContext,
        quotedAttachments,
        currentAttachments,
      });

      this.#store.markRunRunning(runId);
      entry.state = 'RUNNING';
      entry.progressSeq += 1;
      void this.#server
        .sendHeartbeat({
          runId,
          botId: trigger.botId,
          progressSeq: entry.progressSeq,
          state: 'RUNNING',
        })
        .catch(() => {});

      let accumulatedText = '';
      let lastSentText = '';
      let lastSentPhase: RunPhase | undefined = undefined;
      let chunkSeq = 0;
      let progressStopped = false;
      let getPhase: (() => RunPhase | undefined) | null = null;

      const emitProgressIfChanged = (): void => {
        if (progressStopped || this.#stopped || !this.#connectionEpoch || entry.cancelled) {
          return;
        }
        const snapshot =
          accumulatedText.length > 0 ? truncateProgressTextUtf8(accumulatedText) : '';
        let phase: RunPhase | undefined;
        if (getPhase) {
          try {
            phase = getPhase();
          } catch {
            phase = undefined;
          }
        }
        if (snapshot.length === 0 && phase === undefined) {
          return;
        }
        if (snapshot === lastSentText && phase === lastSentPhase) {
          return;
        }
        lastSentText = snapshot;
        lastSentPhase = phase;
        chunkSeq += 1;
        try {
          void Promise.resolve(
            this.#server.sendProgress({
              runId,
              chunkSeq,
              text: snapshot,
              ...(phase !== undefined ? { phase } : {}),
            }),
          ).catch(() => {
            // Best-effort only: silently ignore progress send errors; never write to SQLite outbox.
          });
        } catch {
          // Silently ignore synchronous progress send errors.
        }
      };

      const progressTimer = setInterval(emitProgressIfChanged, this.#progressIntervalMs);
      progressTimer.unref?.();

      const limit = parseReplyInlineMaxBytes(deliveryContext.replyInlineMaxBytes);
      let execution: Awaited<ReturnType<RuntimeEnginePort['executeTurn']>>;
      try {
        execution = await this.#runtime.executeTurn(
          {
            runId,
            botId: trigger.botId,
            roomKey,
            roomId: trigger.roomId,
            roomType: deliveryContext.roomType,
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
            onTextDelta: (delta) => {
              if (progressStopped || delta.length === 0) {
                return;
              }
              accumulatedText += delta;
            },
          },
          {
            signal: entry.controller.signal,
            onPhaseSampler: (sampler) => {
              getPhase = sampler;
            },
          },
        );
      } finally {
        progressStopped = true;
        getPhase = null;
        clearInterval(progressTimer);
      }

      if (this.#stopped && !entry.cancelled) {
        return;
      }

      const terminalPayload: StoredRunResult = entry.cancelled
        ? { state: 'CANCELLED' }
        : this.#buildTerminalPayload(execution);
      const shouldAdvanceWatermark =
        terminalPayload.state === 'COMPLETED' || terminalPayload.state === 'NO_REPLY';
      const sessionIdToPersist =
        execution.nativeSessionId ?? existingSession?.nativeSessionId ?? null;

      if (sessionIdToPersist) {
        this.#store.upsertSession({
          botId: trigger.botId,
          roomKey,
          contextGeneration,
          memberEpoch,
          frameworkId: trigger.frameworkId,
          nativeSessionId: sessionIdToPersist,
          cwd,
          lastModelId: trigger.modelId,
          lastReasoningEffort: trigger.reasoningEffort,
          ...(shouldAdvanceWatermark
            ? { lastAbsorbedSeq: parseSeqNumber(trigger.message.seq) }
            : {}),
        });
      }

      if (entry.cancelled) {
        this.#store.recordTerminalResult(runId, { state: 'CANCELLED' }, { outboxPending: false });
        return;
      }

      this.#store.recordTerminalResult(runId, terminalPayload);
      if (terminalPayload.state === 'COMPLETED' && limit !== undefined) {
        this.#inlineMaxBytesByRun.set(runId, limit);
      }
    } catch (error) {
      if (this.#stopped && !entry.cancelled) {
        return;
      }
      if (entry.cancelled) {
        this.#store.recordTerminalResult(runId, { state: 'CANCELLED' }, { outboxPending: false });
        return;
      }
      this.#store.recordTerminalResult(runId, {
        state: 'FAILED',
        failureCode: sanitizeFailureCode('RUNTIME_FAILED'),
        failureSummary: sanitizeFailureSummary(
          error instanceof Error ? error.message : String(error),
        ),
      });
    } finally {
      this.#activeEntries.delete(trigger.deliveryId);
      if (attachmentTempDir) {
        rmSync(attachmentTempDir, { recursive: true, force: true });
      }
    }
    // Delivery errors must never overwrite the durable execution result with RUNTIME_FAILED.
    await this.flushOutbox();
  }

  #buildTerminalPayload(
    execution: Awaited<ReturnType<RuntimeEnginePort['executeTurn']>>,
  ): StoredRunResult {
    if (execution.status === 'COMPLETED') {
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

  async #uploadFullReply(
    row: DeliveryRunRecord,
    runId: string,
    text: string,
    inlineMaxBytes: number,
  ): Promise<RunResultPayload> {
    const shortRunId = runId.slice(-8).replace(/[^a-zA-Z0-9_-]/g, '_');
    const attachmentId = await this.#server.uploadRoomAttachment({
      botId: row.botId,
      roomId: row.roomId,
      fileName: `reply-${shortRunId}.md`,
      contentType: 'text/markdown; charset=utf-8',
      data: Buffer.from(text, 'utf8'),
    });
    const preview = truncatePrefixUtf8(text, Math.min(2048, inlineMaxBytes), '…');
    // The ellipsis by itself must not make a whitespace-only prefix visible.
    return {
      state: 'COMPLETED',
      result: {
        kind: 'MIXED',
        body: {
          ...(preview.slice(0, -1).trim() ? { text: preview } : {}),
          attachments: [{ attachmentId, role: 'FULL_TEXT' }],
        },
      },
    };
  }

  #finishOutbox(runId: string): void {
    this.#store.markOutboxDelivered(runId);
    this.#inlineMaxBytesByRun.delete(runId);
  }

  async flushOutbox(): Promise<void> {
    if (this.#stopped || !this.#connectionEpoch) {
      return;
    }
    const pending = this.#store.iteratePendingOutbox(Date.now());
    for (const row of pending) {
      if (this.#stopped) return;
      if (!row.runId || this.#inFlightOutbox.has(row.runId)) {
        continue;
      }
      const stored = payloadFromRecord(row);
      if (!stored) {
        continue;
      }
      const runId = row.runId;
      this.#inFlightOutbox.add(runId);
      try {
        let payload: RunResultPayload = stored;
        if (stored.state === 'COMPLETED') {
          const text = stored.result.body.text;
          const limit = this.#inlineMaxBytesByRun.get(runId) ?? this.#sessionInlineMaxBytes;
          if (Buffer.byteLength(text) > limit) {
            payload = await this.#uploadFullReply(row, runId, text, limit);
          }
        }
        if (this.#stopped || !this.#connectionEpoch) return;
        const outcome = await this.#server.submitRunResult({
          runId,
          botId: row.botId,
          connectionEpoch: this.#connectionEpoch,
          ...payload,
        });
        if (outcome.kind === 'TERMINAL') {
          this.#finishOutbox(runId);
        } else {
          // RETRYABLE (including 401/403 when Host is disabled, 503 cache unavailable, network errors):
          // NEVER drop outbox_pending; schedule backoff retry so it succeeds once re-enabled/re-authed.
          const nextCount = row.retryCount + 1;
          const delayMs =
            outcome.retryAfterMs ?? Math.min(30_000, 500 * 2 ** Math.min(row.retryCount, 6));
          this.#store.scheduleOutboxRetry(runId, nextCount, Date.now() + delayMs);
        }
      } catch (error) {
        // Never log a presigned URL, error body, credentials, or the reply itself.
        const stage = error instanceof AttachmentUploadError
          ? `${error.stage} HTTP ${error.status}`
          : 'transport error';
        if (error instanceof AttachmentUploadError && error.permanent) {
          this.#log('error', `Permanent upload rejection for ${runId} (${stage}), kept local reply`);
          this.#finishOutbox(runId);
          continue;
        }
        this.#log('warn', `Delivery failed for ${runId} (${stage}), keeping in outbox`);
        const nextCount = row.retryCount + 1;
        const delayMs = Math.min(30_000, 500 * 2 ** Math.min(row.retryCount, 6));
        this.#store.scheduleOutboxRetry(runId, nextCount, Date.now() + delayMs);
      } finally {
        this.#inFlightOutbox.delete(runId);
      }
    }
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
        items: page.items.map((item) => ({
          ...item,
          resultText: item.resultText === null
            ? null
            : truncatePrefixUtf8(item.resultText, 8192, '… [已截断]'),
        })),
        nextCursor: page.nextCursor,
      },
      req.requestId,
    );
  }
}
