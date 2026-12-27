import { randomUUID } from 'node:crypto';
import { constants, createWriteStream, openSync, rmSync } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import {
  sanitizeFailureCode,
  sanitizeFailureSummary,
  truncateProgressTextUtf8,
} from '../core/host-runtime.js';
import {
  AttachmentDownloadError,
  AttachmentUploadError,
  DEFAULT_ATTACHMENT_MAX_BYTES,
  DEFAULT_REPLY_INLINE_MAX_BYTES,
  HostHttpError,
  MAX_MESSAGE_ATTACHMENTS,
  RUN_PHASE_WHITELIST,
  TRIGGERED_BOT_STATES,
  parseReplyInlineMaxBytes,
  type BotCapabilityQuery,
  type BotMessage,
  type BotTrigger,
  type ConnectedInfo,
  type DeliveryContextResponse,
  type DeliveryReceipt,
  type FatalDisconnectInfo,
  type HistoryQueryRequest,
  type HistoryResponse,
  type HostCatalogReport,
  type HostModelsResult,
  type HostServerPort,
  type MixedAttachment,
  type ModelsRequest,
  type RunCancel,
  type RunHeartbeat,
  type RunProgress,
  type RunQueryRequest,
  type RunSnapshot,
  type ScanRequest,
  type SenderType,
  type SubmitRunResultCommand,
  type SubmitRunResultOutcome,
  type TriggerAttachment,
  type TriggerScope,
  type TriggeredBot,
  type Unsubscribe,
  type UploadRoomAttachmentCommand,
} from '../ports/host-server-port.js';
import { assertSafeDownloadPath } from '../core/workspace-resolver.js';
import { ContextClient } from './context-client.js';

export const DEFAULT_ATTACHMENT_DOWNLOAD_TIMEOUT_MS = 60_000;
export { DEFAULT_ATTACHMENT_MAX_BYTES };

export interface HttpWsServerAdapterOptions {
  serverUrl: string;
  hostId: string;
  hostSecret: string;
  ackTimeoutMs?: number;
  httpTimeoutMs?: number;
  wsHandshakeTimeoutMs?: number;
  attachmentDownloadTimeoutMs?: number;
  attachmentMaxBytes?: number;
  onLog?: (level: 'info' | 'warn' | 'error', message: string, detail?: unknown) => void;
}

interface WsEnvelope {
  v: number;
  type: string;
  requestId?: string;
  payload: Record<string, unknown>;
}

interface PendingAck {
  deliveryId: string;
  botId: string;
  resolve: (receipt: DeliveryReceipt) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

async function hostErrorCode(response: Response): Promise<string | undefined> {
  const body = await response.json().catch(() => null) as { error?: { code?: unknown } } | null;
  return asNonEmptyString(body?.error?.code) ?? undefined;
}

function encodeFrame(type: string, payload: object, requestId?: string): string {
  const envelope: Record<string, unknown> = { v: 2, type, payload };
  if (requestId !== undefined) {
    envelope.requestId = requestId;
  }
  return JSON.stringify(envelope);
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function asStringIdOrVersion(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return null;
}

function parseScope(raw: unknown): TriggerScope | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.kind === 'direct') {
    const peerAccountId = asNonEmptyString(obj.peerAccountId);
    return peerAccountId ? { kind: 'direct', peerAccountId } : null;
  }
  if (obj.kind === 'group') {
    const groupId = asNonEmptyString(obj.groupId);
    if (!groupId) return null;
    const topicId =
      obj.topicId === null || obj.topicId === undefined
        ? null
        : asNonEmptyString(obj.topicId);
    if (obj.topicId !== null && obj.topicId !== undefined && topicId === null) return null;
    return { kind: 'group', groupId, topicId };
  }
  return null;
}

function parseNonNegativeInt(value: unknown, defaultValue: number): number | null {
  if (value === undefined || value === null) return defaultValue;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = Number.parseInt(value, 10);
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
  }
  return null;
}

function parseSenderType(value: unknown): SenderType | undefined {
  return value === 'HUMAN' || value === 'BOT' ? value : undefined;
}

function parseTriggerAttachment(raw: unknown): TriggerAttachment | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const attachmentId = asNonEmptyString(obj.attachmentId);
  const contentType = asNonEmptyString(obj.contentType);
  const byteSize =
    typeof obj.byteSize === 'number' && Number.isFinite(obj.byteSize) && obj.byteSize >= 1
      ? obj.byteSize
      : -1;
  if (!attachmentId || !contentType || byteSize < 1) {
    return null;
  }
  if (obj.fileName !== undefined && obj.fileName !== null && typeof obj.fileName !== 'string') {
    return null;
  }
  if (obj.expiresAt !== undefined && obj.expiresAt !== null && typeof obj.expiresAt !== 'string') {
    return null;
  }
  // Legacy sha256 fields (if present) are silently ignored per #624.
  return {
    attachmentId,
    ...(typeof obj.fileName === 'string' ? { fileName: obj.fileName } : {}),
    contentType,
    byteSize,
    ...(typeof obj.expiresAt === 'string' && obj.expiresAt.length > 0
      ? { expiresAt: obj.expiresAt }
      : {}),
  };
}

function parseTriggerMixedAttachment(raw: unknown): MixedAttachment | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.kind !== 'IMAGE' && obj.kind !== 'FILE') {
    return null;
  }
  const att = parseTriggerAttachment(obj);
  if (!att) return null;
  return {
    kind: obj.kind,
    ...att,
  };
}

export function parseTrigger(payload: Record<string, unknown>): BotTrigger | null {
  const deliveryId = asNonEmptyString(payload.deliveryId);
  const botId = asNonEmptyString(payload.botId);
  const ownerAccountId = asNonEmptyString(payload.ownerAccountId);
  const roomId = asNonEmptyString(payload.roomId);
  const scope = parseScope(payload.scope);
  const contextGeneration = asStringIdOrVersion(payload.contextGeneration);
  const targetMemberEpoch = parseNonNegativeInt(payload.targetMemberEpoch, 0);
  const connectionEpoch = asNonEmptyString(payload.connectionEpoch);
  const handoverDeadline = asNonEmptyString(payload.handoverDeadline);
  const triggerUserId = asNonEmptyString(payload.triggerUserId);

  if (
    !deliveryId ||
    !botId ||
    !ownerAccountId ||
    !roomId ||
    !scope ||
    !contextGeneration ||
    targetMemberEpoch === null ||
    !connectionEpoch ||
    !handoverDeadline ||
    !triggerUserId
  ) {
    return null;
  }

  const rawMsg = payload.message as Record<string, unknown> | undefined;
  if (!rawMsg || typeof rawMsg !== 'object') return null;
  const messageId = asNonEmptyString(rawMsg.messageId);
  const seq = asStringIdOrVersion(rawMsg.seq);
  const senderId = asNonEmptyString(rawMsg.senderId);
  const committedAt = asNonEmptyString(rawMsg.committedAt);
  const kind = rawMsg.kind;
  const body = rawMsg.body as Record<string, unknown> | undefined;
  if (!messageId || !seq || !senderId || !committedAt || !body || typeof body !== 'object') {
    return null;
  }

  if (
    rawMsg.inReplyTo !== undefined &&
    rawMsg.inReplyTo !== null &&
    typeof rawMsg.inReplyTo !== 'string'
  ) {
    return null;
  }
  const inReplyTo =
    typeof rawMsg.inReplyTo === 'string' && rawMsg.inReplyTo.length > 0
      ? rawMsg.inReplyTo
      : null;
  const senderType = parseSenderType(rawMsg.senderType);

  const baseMsg = {
    messageId,
    seq,
    senderId,
    ...(senderType !== undefined ? { senderType } : {}),
    ...(Array.isArray(rawMsg.mentions)
      ? { mentions: rawMsg.mentions.filter((m): m is string => typeof m === 'string') }
      : {}),
    inReplyTo,
    committedAt,
  };

  let message: BotTrigger['message'];
  if (kind === 'TEXT') {
    if (typeof body.text !== 'string') return null;
    message = { ...baseMsg, kind: 'TEXT', body: { text: body.text } };
  } else if (kind === 'IMAGE' || kind === 'FILE') {
    const att = parseTriggerAttachment(body);
    if (!att) return null;
    message = {
      ...baseMsg,
      kind,
      body: att,
    };
  } else if (kind === 'MIXED') {
    let text: string | undefined;
    if (body.text !== undefined && body.text !== null) {
      if (typeof body.text !== 'string') return null;
      if (body.text.trim().length > 0) {
        text = body.text;
      }
    }
    if (
      !Array.isArray(body.attachments) ||
      body.attachments.length < 1 ||
      body.attachments.length > MAX_MESSAGE_ATTACHMENTS
    ) {
      return null;
    }
    const attachments: MixedAttachment[] = [];
    for (const rawAtt of body.attachments) {
      const parsedAtt = parseTriggerMixedAttachment(rawAtt);
      if (!parsedAtt) return null;
      attachments.push(parsedAtt);
    }
    message = {
      ...baseMsg,
      kind: 'MIXED',
      body: {
        ...(text !== undefined ? { text } : {}),
        attachments,
      },
    };
  } else {
    return null;
  }

  return {
    deliveryId,
    botId,
    ownerAccountId,
    roomId,
    scope,
    frameworkId:
      typeof payload.frameworkId === 'string' && payload.frameworkId.length > 0
        ? payload.frameworkId
        : null,
    modelId:
      typeof payload.modelId === 'string' && payload.modelId.length > 0
        ? payload.modelId
        : null,
    reasoningEffort:
      typeof payload.reasoningEffort === 'string' && payload.reasoningEffort.length > 0
        ? payload.reasoningEffort
        : null,
    persona: typeof payload.persona === 'string' ? payload.persona : null,
    contextGeneration,
    targetMemberEpoch,
    connectionEpoch,
    handoverDeadline,
    triggerUserId,
    message,
  };
}

/**
 * Production Adapter for External Seam 1 (HostServerPort).
 * Speaks /api/v2/host/* HTTP endpoints and multiplexed /ws/host (v:2) frames.
 */
export class HttpWsServerAdapter implements HostServerPort {
  readonly #serverUrl: string;
  readonly #hostId: string;
  readonly #hostSecret: string;
  readonly #ackTimeoutMs: number;
  readonly #httpTimeoutMs: number;
  readonly #wsHandshakeTimeoutMs: number;
  readonly #attachmentDownloadTimeoutMs: number;
  readonly #attachmentMaxBytes: number;
  readonly #log: (level: 'info' | 'warn' | 'error', message: string, detail?: unknown) => void;
  readonly #contextClient: ContextClient;

  #accessToken: string | null = null;
  #loginInFlight: Promise<string> | null = null;
  #replyInlineMaxBytes = DEFAULT_REPLY_INLINE_MAX_BYTES;
  #ws: WebSocket | null = null;
  #connectionEpoch: string | null = null;
  #pingTimer: ReturnType<typeof setInterval> | null = null;
  #lastPongAt = 0;

  #disconnected = false;
  #fatalStopped = false;
  #shutdownController = new AbortController();
  #loopPromise: Promise<void> | null = null;

  readonly #pendingAcksByRequestId = new Map<string, PendingAck>();
  readonly #connectedListeners = new Set<(info: ConnectedInfo) => void>();
  readonly #triggerListeners = new Set<(trigger: BotTrigger) => void>();
  readonly #scanListeners = new Set<(req: ScanRequest) => void>();
  readonly #modelsListeners = new Set<(req: ModelsRequest) => void>();
  readonly #runQueryListeners = new Set<(req: RunQueryRequest) => void>();
  readonly #runCancelListeners = new Set<(cancel: RunCancel) => void>();
  readonly #historyQueryListeners = new Set<(req: HistoryQueryRequest) => void>();
  readonly #fatalListeners = new Set<(info: FatalDisconnectInfo) => void>();

  constructor(options: HttpWsServerAdapterOptions) {
    this.#serverUrl = options.serverUrl.replace(/\/+$/, '');
    this.#hostId = options.hostId;
    this.#hostSecret = options.hostSecret;
    this.#ackTimeoutMs = options.ackTimeoutMs ?? 4_000;
    this.#httpTimeoutMs = options.httpTimeoutMs ?? 15_000;
    this.#wsHandshakeTimeoutMs = options.wsHandshakeTimeoutMs ?? 5_000;
    this.#attachmentDownloadTimeoutMs =
      options.attachmentDownloadTimeoutMs ?? DEFAULT_ATTACHMENT_DOWNLOAD_TIMEOUT_MS;
    this.#attachmentMaxBytes =
      options.attachmentMaxBytes ?? DEFAULT_ATTACHMENT_MAX_BYTES;
    this.#log = options.onLog ?? (() => {});
    this.#contextClient = new ContextClient({
      serverUrl: this.#serverUrl,
      getAccessToken: () => this.#ensureAccessToken(),
      getSignal: () => this.#shutdownController.signal,
      httpTimeoutMs: this.#httpTimeoutMs,
      onUnauthorized: () => {
        this.#accessToken = null;
      },
    });
  }

  async #ensureAccessToken(): Promise<string> {
    if (!this.#accessToken) {
      await this.#loginHostSession();
    }
    if (!this.#accessToken) {
      throw new Error('Host session access token unavailable');
    }
    return this.#accessToken;
  }

  async connect(): Promise<void> {
    if (this.#loopPromise) {
      return;
    }
    this.#disconnected = false;
    this.#fatalStopped = false;
    this.#shutdownController = new AbortController();

    // Perform initial login synchronously so misconfigured credentials fail fast at startup.
    await this.#loginHostSession();

    this.#loopPromise = this.#connectionLoop();
  }

  async disconnect(): Promise<void> {
    this.#disconnected = true;
    this.#shutdownController.abort();
    this.#stopPing();
    this.#rejectAllPendingAcks(new Error('Host server adapter disconnected'));
    if (this.#ws) {
      try {
        this.#ws.terminate();
      } catch {
        // ignore
      }
      this.#ws = null;
    }
    this.#connectionEpoch = null;
    if (this.#loopPromise) {
      await this.#loopPromise.catch(() => {});
      this.#loopPromise = null;
    }
  }

  async #loginHostSession(): Promise<void> {
    const response = await fetch(`${this.#serverUrl}/api/v2/host/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        hostId: this.#hostId,
        hostSecret: this.#hostSecret,
      }),
      signal: AbortSignal.any([
        this.#shutdownController.signal,
        AbortSignal.timeout(this.#httpTimeoutMs),
      ]),
    });

    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      throw new Error(`Host session login failed (HTTP ${response.status}): ${bodyText}`);
    }

    const data = (await response.json()) as {
      hostId?: string;
      accessToken?: string;
      expiresAt?: string;
      capabilities?: { replyInlineMaxBytes?: number };
    };

    const accessToken = asNonEmptyString(data.accessToken);
    if (data.hostId !== this.#hostId || !accessToken) {
      throw new Error('Invalid /api/v2/host/session response payload');
    }

    this.#accessToken = accessToken;
    this.#replyInlineMaxBytes =
      parseReplyInlineMaxBytes(data.capabilities?.replyInlineMaxBytes) ?? DEFAULT_REPLY_INLINE_MAX_BYTES;
  }

  async #fetchWsTicket(): Promise<string> {
    if (!this.#accessToken) {
      await this.#loginHostSession();
    }
    const doFetch = () =>
      fetch(`${this.#serverUrl}/api/v2/realtime/tickets`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.#accessToken}`,
        },
        body: JSON.stringify({ channel: 'host' }),
        signal: AbortSignal.any([
          this.#shutdownController.signal,
          AbortSignal.timeout(this.#httpTimeoutMs),
        ]),
      });

    let response = await doFetch();
    if (response.status === 401) {
      this.#accessToken = null;
      await this.#loginHostSession();
      response = await doFetch();
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Failed to obtain WS ticket (HTTP ${response.status}): ${text}`);
    }
    const data = (await response.json()) as { ticket?: string };
    const ticket = asNonEmptyString(data.ticket);
    if (!ticket) {
      throw new Error('Invalid WS ticket response');
    }
    return ticket;
  }

  async #connectionLoop(): Promise<void> {
    let reconnectAttempt = 0;
    let authFailures = 0;

    while (!this.#disconnected && !this.#fatalStopped) {
      let retryAfterMs: number | undefined;
      try {
        const ticket = await this.#fetchWsTicket();
        if (this.#disconnected || this.#fatalStopped) break;

        const outcome = await this.#runSingleSocket(ticket);
        if (outcome.wasReady) {
          reconnectAttempt = 0;
          authFailures = 0;
        }
        if (outcome.authFailed) {
          authFailures += 1;
          if (authFailures > 2) {
            this.#emitFatal({
              reason: 'WS_AUTH_FAILED',
              code: 'WS_AUTH_FAILED',
            });
            break;
          }
        }
        if (outcome.fatal) {
          this.#emitFatal(outcome.fatal);
          break;
        }
        retryAfterMs = outcome.retryAfterMs;
      } catch (error) {
        if (this.#disconnected || this.#fatalStopped) break;
        this.#log('warn', 'Host WS connection cycle failed, will retry', error);
      }

      if (this.#disconnected || this.#fatalStopped) break;
      const backoffMs =
        retryAfterMs ?? Math.min(10_000, 250 * 2 ** Math.min(reconnectAttempt++, 6)) + Math.random() * 100;
      await delay(backoffMs, undefined, { signal: this.#shutdownController.signal }).catch(() => {});
    }
  }

  #runSingleSocket(ticket: string): Promise<{
    wasReady: boolean;
    authFailed: boolean;
    retryAfterMs?: number;
    fatal?: FatalDisconnectInfo;
  }> {
    return new Promise((resolve) => {
      const wsUrl = new URL('/ws/host', this.#serverUrl);
      wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';

      const ws = new WebSocket(wsUrl, {
        maxPayload: 2 * 1024 * 1024,
        handshakeTimeout: this.#wsHandshakeTimeoutMs,
      });
      this.#ws = ws;

      let wasReady = false;
      let authFailed = false;
      let retryAfterMs: number | undefined;
      let fatal: FatalDisconnectInfo | undefined;

      const authTimer = setTimeout(() => {
        if (!wasReady) {
          ws.terminate();
        }
      }, 5_000);

      const finish = () => {
        clearTimeout(authTimer);
        this.#stopPing();
        if (this.#ws === ws) {
          this.#ws = null;
          this.#connectionEpoch = null;
        }
        this.#rejectAllPendingAcks(new Error('WebSocket closed before delivery.receipt arrived'));
        resolve({ wasReady, authFailed, retryAfterMs, fatal });
      };

      ws.on('open', () => {
        ws.send(encodeFrame('ws.auth', { ticket }));
      });

      ws.on('message', (raw, isBinary) => {
        if (isBinary) return;
        let envelope: WsEnvelope;
        try {
          envelope = JSON.parse(raw.toString('utf8')) as WsEnvelope;
        } catch {
          return;
        }
        if (
          !envelope ||
          envelope.v !== 2 ||
          typeof envelope.type !== 'string' ||
          !envelope.payload ||
          typeof envelope.payload !== 'object'
        ) {
          return;
        }

        const { type, payload, requestId } = envelope;

        if (type === 'ws.reconnect') {
          const reason = String(payload.reason ?? 'UNKNOWN');
          if (reason === 'SERVER_DRAINING') {
            retryAfterMs =
              typeof payload.retryAfterMs === 'number' && payload.retryAfterMs >= 0
                ? payload.retryAfterMs
                : 500;
          } else {
            // CONNECTION_REPLACED or SESSION_REVOKED: stop auto-reconnect immediately.
            fatal = { reason, code: reason };
          }
          ws.close();
          return;
        }

        if (type === 'ws.error') {
          const code = String(payload.code ?? 'WS_ERROR');
          if (!wasReady && code === 'WS_AUTH_FAILED') {
            authFailed = true;
            ws.terminate();
            return;
          }
          if (payload.fatal === true) {
            fatal = {
              reason: String(payload.message ?? code),
              code,
            };
            ws.terminate();
          }
          return;
        }

        if (!wasReady) {
          if (type !== 'ws.ready') return;
          const epoch = asNonEmptyString(payload.connectionEpoch);
          const actorId = asNonEmptyString(payload.actorId);
          const actorType = payload.actorType;
          if (
            !epoch ||
            (actorId && actorId !== this.#hostId) ||
            (actorType !== undefined && actorType !== 'HOST')
          ) {
            fatal = { reason: 'Invalid ws.ready frame', code: 'WS_READY_INVALID' };
            ws.terminate();
            return;
          }
          wasReady = true;
          clearTimeout(authTimer);
          this.#connectionEpoch = epoch;
          const hbMs =
            typeof payload.heartbeatIntervalMs === 'number' && payload.heartbeatIntervalMs >= 1_000
              ? payload.heartbeatIntervalMs
              : 25_000;
          this.#startPing(ws, hbMs);

          const info: ConnectedInfo = {
            hostId: this.#hostId,
            connectionEpoch: epoch,
            replyInlineMaxBytes: this.#replyInlineMaxBytes,
          };
          for (const listener of this.#connectedListeners) {
            listener(info);
          }
          return;
        }

        if (type === 'ws.pong') {
          this.#lastPongAt = Date.now();
          return;
        }

        this.#dispatchDomainFrame(type, payload, requestId);
      });

      ws.on('error', () => {
        // Error is followed by close.
      });
      ws.once('close', finish);
    });
  }

  #startPing(ws: WebSocket, intervalMs: number): void {
    this.#stopPing();
    this.#lastPongAt = Date.now();
    this.#pingTimer = setInterval(() => {
      if (this.#ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - this.#lastPongAt > Math.max(55_000, intervalMs * 2 + 5_000)) {
        ws.terminate();
        return;
      }
      ws.send(encodeFrame('ws.ping', {}));
    }, intervalMs);
    this.#pingTimer.unref?.();
  }

  #stopPing(): void {
    if (this.#pingTimer) {
      clearInterval(this.#pingTimer);
      this.#pingTimer = null;
    }
  }

  #emitFatal(info: FatalDisconnectInfo): void {
    this.#fatalStopped = true;
    for (const listener of this.#fatalListeners) {
      listener(info);
    }
  }

  #dispatchDomainFrame(
    type: string,
    payload: Record<string, unknown>,
    requestId?: string,
  ): void {
    if (type === 'delivery.receipt') {
      const deliveryId = asNonEmptyString(payload.deliveryId);
      const botId = asNonEmptyString(payload.botId);
      const rawStatus = payload.status ?? payload.state;
      if (
        !deliveryId ||
        !botId ||
        (rawStatus !== 'RECEIVED' && rawStatus !== 'EXPIRED' && rawStatus !== 'NOT_FOUND')
      ) {
        return;
      }
      const receipt: DeliveryReceipt = {
        deliveryId,
        botId,
        status: rawStatus,
        ...(typeof payload.runId === 'string' && payload.runId.length > 0
          ? { runId: payload.runId }
          : {}),
      };
      this.#resolvePendingAck(receipt, requestId);
      return;
    }

    if (type === 'bot.trigger') {
      const parsed = parseTrigger(payload);
      if (!parsed) {
        this.#log('warn', 'Ignored malformed bot.trigger frame', payload);
        return;
      }
      for (const listener of this.#triggerListeners) {
        listener(parsed);
      }
      return;
    }

    if (type === 'host.scan.request' && requestId) {
      const req: ScanRequest = {
        requestId,
        reason: typeof payload.reason === 'string' ? payload.reason : 'MANUAL_REFRESH',
      };
      for (const listener of this.#scanListeners) {
        listener(req);
      }
      return;
    }

    if (type === 'host.models.request' && requestId) {
      const frameworkId = asNonEmptyString(payload.frameworkId);
      if (!frameworkId) return;
      const req: ModelsRequest = { requestId, frameworkId };
      for (const listener of this.#modelsListeners) {
        listener(req);
      }
      return;
    }

    if (type === 'run.cancel') {
      const deliveryId = asNonEmptyString(payload.deliveryId);
      if (!deliveryId) return;
      const runId = asNonEmptyString(payload.runId);
      const cancel: RunCancel = runId ? { deliveryId, runId } : { deliveryId };
      for (const listener of this.#runCancelListeners) {
        listener(cancel);
      }
      return;
    }

    if (type === 'run.query' && requestId) {
      const runId = asNonEmptyString(payload.runId);
      const botId = asNonEmptyString(payload.botId);
      if (!runId || !botId) return;
      for (const listener of this.#runQueryListeners) {
        listener({ requestId, runId, botId });
      }
      return;
    }

    if (type === 'history.query' && requestId) {
      const botId = asNonEmptyString(payload.botId);
      const view = payload.view === 'SESSIONS' || payload.view === 'TURNS' ? payload.view : null;
      if (!botId || !view) return;
      const limit =
        typeof payload.limit === 'number' && Number.isInteger(payload.limit) ? payload.limit : 30;
      const req: HistoryQueryRequest = {
        requestId,
        botId,
        view,
        ...(typeof payload.roomKey === 'string' && payload.roomKey.length > 0
          ? { roomKey: payload.roomKey }
          : {}),
        ...(typeof payload.cursor === 'string' && payload.cursor.length > 0
          ? { cursor: payload.cursor }
          : {}),
        limit,
      };
      for (const listener of this.#historyQueryListeners) {
        listener(req);
      }
    }
  }

  #resolvePendingAck(receipt: DeliveryReceipt, requestId?: string): void {
    if (requestId) {
      const exact = this.#pendingAcksByRequestId.get(requestId);
      if (exact && exact.deliveryId === receipt.deliveryId) {
        clearTimeout(exact.timer);
        this.#pendingAcksByRequestId.delete(requestId);
        exact.resolve(receipt);
        return;
      }
    }
    // Also match any pending ack for the same deliveryId (handles late/uncorrelated receipts).
    for (const [reqId, pending] of this.#pendingAcksByRequestId.entries()) {
      if (pending.deliveryId === receipt.deliveryId) {
        clearTimeout(pending.timer);
        this.#pendingAcksByRequestId.delete(reqId);
        pending.resolve(receipt);
      }
    }
  }

  #rejectAllPendingAcks(error: Error): void {
    for (const pending of this.#pendingAcksByRequestId.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pendingAcksByRequestId.clear();
  }

  #sendWs(type: string, payload: object, requestId?: string): void {
    if (!this.#ws || this.#ws.readyState !== WebSocket.OPEN || !this.#connectionEpoch) {
      throw new Error(`Cannot send WS frame "${type}": socket not ready`);
    }
    this.#ws.send(encodeFrame(type, payload, requestId));
  }

  async reportCatalog(catalog: HostCatalogReport, requestId?: string): Promise<void> {
    // Initial async catalog report omits requestId; manual scan reply includes requestId.
    this.#sendWs('host.catalog.report', catalog, requestId);
  }

  async reportModels(result: HostModelsResult, requestId: string): Promise<void> {
    this.#sendWs('host.models.result', result, requestId);
  }

  async ackDelivery(deliveryId: string, botId: string): Promise<DeliveryReceipt> {
    const requestId = randomUUID();
    return new Promise<DeliveryReceipt>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingAcksByRequestId.delete(requestId);
        reject(new Error(`delivery.ack timed out for ${deliveryId}`));
      }, this.#ackTimeoutMs);

      this.#pendingAcksByRequestId.set(requestId, {
        deliveryId,
        botId,
        resolve,
        reject,
        timer,
      });

      try {
        this.#sendWs('delivery.ack', { deliveryId, botId }, requestId);
      } catch (error) {
        clearTimeout(timer);
        this.#pendingAcksByRequestId.delete(requestId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async sendHeartbeat(heartbeat: RunHeartbeat): Promise<void> {
    this.#sendWs('run.heartbeat', heartbeat);
  }

  async sendProgress(progress: RunProgress): Promise<void> {
    const text = truncateProgressTextUtf8(progress.text);
    const phase =
      progress.phase !== undefined && RUN_PHASE_WHITELIST.has(progress.phase)
        ? progress.phase
        : undefined;
    if (text.length === 0 && phase === undefined) {
      return;
    }
    this.#sendWs('run.progress', {
      runId: progress.runId,
      chunkSeq: progress.chunkSeq,
      text,
      ...(phase !== undefined ? { phase } : {}),
    });
  }

  async submitRunResult(cmd: SubmitRunResultCommand): Promise<SubmitRunResultOutcome> {
    const { runId, botId: _botId, ...rawBody } = cmd;
    const body =
      rawBody.state === 'FAILED'
        ? {
            ...rawBody,
            failureCode: sanitizeFailureCode(rawBody.failureCode),
            failureSummary: sanitizeFailureSummary(rawBody.failureSummary),
          }
        : rawBody;
    if (!this.#accessToken) {
      try {
        await this.#loginHostSession();
      } catch (error) {
        return {
          kind: 'RETRYABLE',
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    }

    try {
      const response = await fetch(
        `${this.#serverUrl}/api/v2/host/runs/${encodeURIComponent(runId)}/result`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.#accessToken}`,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.any([
            this.#shutdownController.signal,
            AbortSignal.timeout(this.#httpTimeoutMs),
          ]),
        },
      );

      if (response.status === 200) {
        await response.body?.cancel();
        return { kind: 'TERMINAL', status: 200 };
      }

      if (response.status === 409) {
        await response.body?.cancel();
        return { kind: 'TERMINAL', conflict: true, status: 409, code: 'RUN_RESULT_CONFLICT' };
      }

      // 401 / 403 (e.g. Host disabled / session revoked) MUST stay RETRYABLE so local outbox
      // preserves the terminal result until Host is re-enabled and re-authenticated.
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel();
        this.#accessToken = null;
        return {
          kind: 'RETRYABLE',
          status: response.status,
          reason: `HTTP ${response.status}`,
        };
      }

      if (response.status === 429 || response.status >= 500) {
        const retryAfterHeader = response.headers.get('Retry-After');
        const retryAfterMs =
          retryAfterHeader && /^\d+$/.test(retryAfterHeader)
            ? Number.parseInt(retryAfterHeader, 10) * 1000
            : undefined;
        await response.body?.cancel();
        return {
          kind: 'RETRYABLE',
          status: response.status,
          retryAfterMs,
          reason: `HTTP ${response.status}`,
        };
      }

      // Other permanent 4xx (e.g. 400 / 404 RUN_NOT_FOUND): terminal, stop retrying.
      await response.body?.cancel();
      return { kind: 'TERMINAL', status: response.status };
    } catch (error) {
      return {
        kind: 'RETRYABLE',
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async respondRunQuery(snapshot: RunSnapshot, requestId: string): Promise<void> {
    this.#sendWs('run.snapshot', snapshot, requestId);
  }

  async respondHistory(response: HistoryResponse, requestId: string): Promise<void> {
    this.#sendWs('history.response', response, requestId);
  }

  async fetchDeliveryContext(
    deliveryId: string,
    afterSeq: number,
  ): Promise<DeliveryContextResponse> {
    return this.#contextClient.fetchDeliveryContext(deliveryId, afterSeq);
  }

  // Only capability JSON and attachment downloads share this login. A late 401
  // for an older token must not invalidate a refresh that already completed.
  async #refreshAccessToken(failedToken: string | null): Promise<string> {
    if (this.#accessToken && this.#accessToken !== failedToken) return this.#accessToken;
    if (!this.#loginInFlight) {
      this.#accessToken = null;
      this.#loginInFlight = this.#ensureAccessToken().finally(() => {
        this.#loginInFlight = null;
      });
    }
    return this.#loginInFlight;
  }

  async #hostRequest(url: string, signal: AbortSignal, body?: object): Promise<Response> {
    const send = (token: string) => fetch(url, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body && JSON.stringify(body),
      redirect: 'manual',
      signal,
    });
    signal.throwIfAborted();
    const token = this.#accessToken ?? await this.#refreshAccessToken(null);
    const response = await send(token);
    if (response.status !== 401) return response;
    await response.body?.cancel().catch(() => {});
    signal.throwIfAborted();
    const refreshed = await this.#refreshAccessToken(token);
    const retry = await send(refreshed);
    if (retry.status === 401 && this.#accessToken === refreshed) this.#accessToken = null;
    return retry;
  }

  async #hostFetchJson(
    url: string,
    options: { signal?: AbortSignal; body?: object; presign?: boolean },
  ): Promise<Record<string, unknown>> {
    const response = await this.#hostRequest(url, AbortSignal.any([
      this.#shutdownController.signal,
      AbortSignal.timeout(this.#httpTimeoutMs),
      ...(options.signal ? [options.signal] : []),
    ]), options.body);
    if (!response.ok) {
      const code = await hostErrorCode(response);
      if (options.presign) throw new AttachmentUploadError('presign', response.status, code);
      throw new HostHttpError(response.status, code);
    }
    return await response.json() as Record<string, unknown>;
  }

  readBotCapability(
    botId: string,
    query: BotCapabilityQuery,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const base = `${this.#serverUrl}/api/v2/host/bots/${encodeURIComponent(botId)}`;
    const get = (path: string, params: Record<string, string | number | undefined> = {}) => {
      const url = new URL(`${base}/${path}`);
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined) url.searchParams.set(key, String(value));
      }
      return this.#hostFetchJson(url.href, { signal });
    };
    switch (query.kind) {
      case 'profile':
        return get('profile');
      case 'batch':
        return this.#hostFetchJson(`${base}/users/batch`, { signal, body: { userIds: query.userIds } });
      case 'search':
        return get('users/search', { q: query.q, cursor: query.cursor, limit: query.limit });
      case 'contacts':
      case 'rooms':
        return get(query.kind, { cursor: query.cursor, limit: query.limit });
      case 'members':
        return get(`rooms/${encodeURIComponent(query.roomId)}/members`, {
          cursor: query.cursor, limit: query.limit,
        });
      case 'messages':
        return get(`rooms/${encodeURIComponent(query.roomId)}/messages`, {
          beforeSeq: query.beforeSeq, afterSeq: query.afterSeq, limit: query.limit,
        });
      case 'message':
        return get(`rooms/${encodeURIComponent(query.roomId)}/messages/${encodeURIComponent(query.messageId)}`);
    }
  }

  async openDirectRoom(botId: string, peerUserId: string, signal: AbortSignal): Promise<string> {
    const url = `${this.#serverUrl}/api/v2/host/bots/${encodeURIComponent(botId)}/rooms/direct`;
    const response = await this.#hostFetchJson(url, { body: { peerUserId }, signal });
    const roomId = asNonEmptyString(response.roomId);
    if (!roomId) throw new Error('Invalid direct room response');
    return roomId;
  }

  async sendBotMessage(botId: string, roomId: string, body: BotMessage, signal: AbortSignal) {
    const url =
      `${this.#serverUrl}/api/v2/host/bots/${encodeURIComponent(botId)}` +
      `/rooms/${encodeURIComponent(roomId)}/messages`;
    const response = await this.#hostFetchJson(url, { body, signal });
    const messageId = asNonEmptyString(response.messageId);
    const seq = asNonEmptyString(response.seq);
    if (response.roomId !== roomId || !messageId || !seq || !/^\d+$/.test(seq)) {
      throw new Error('Invalid sent message response');
    }
    // A #628 server omits the snapshot during a rolling upgrade.
    const bots = response.triggeredBots === undefined ? [] : response.triggeredBots;
    if (!Array.isArray(bots)) throw new Error('Invalid triggeredBots response');
    const triggeredBots = bots.map((item): TriggeredBot => {
      const { botId, state, failureCode } = item ?? {};
      if (!asNonEmptyString(botId) ||
          !TRIGGERED_BOT_STATES.includes(state) ||
          (failureCode !== undefined && typeof failureCode !== 'string')) {
        throw new Error('Invalid triggered Bot response');
      }
      return { botId, state, ...(failureCode !== undefined && { failureCode }) };
    });
    return { messageId, seq, roomId, triggeredBots };
  }

  async uploadRoomAttachment(cmd: UploadRoomAttachmentCommand): Promise<string> {
    const { botId, roomId, fileName, contentType, data } = cmd;
    const url =
      `${this.#serverUrl}/api/v2/host/bots/${encodeURIComponent(botId)}` +
      `/rooms/${encodeURIComponent(roomId)}/attachments/presign`;
    // The shared room presign DTO has no method field. Storage always uses PUT.
    const ticket = await this.#hostFetchJson(url, {
      body: { fileName, contentType, byteSize: data.byteLength },
      presign: true,
      signal: cmd.signal,
    }) as { attachmentId?: string; uploadUrl?: string; uploadHeaders?: Record<string, string> };
    const attachmentId = asNonEmptyString(ticket.attachmentId);
    const uploadUrl = asNonEmptyString(ticket.uploadUrl);
    if (!attachmentId || !uploadUrl) {
      throw new Error('Invalid attachment presign response');
    }

    // The storage request has an independent credential boundary. Never follow
    // redirects or feed storage failures back into the Host token lifecycle.
    const headers = new Headers(ticket.uploadHeaders);
    headers.delete('Authorization');
    headers.delete('Cookie');
    if (!headers.has('Content-Type')) headers.set('Content-Type', contentType);
    const put = await fetch(uploadUrl, {
      method: 'PUT',
      headers,
      body: data,
      credentials: 'omit',
      redirect: 'manual',
      signal: AbortSignal.any([
        this.#shutdownController.signal,
        AbortSignal.timeout(60_000),
        ...(cmd.signal ? [cmd.signal] : []),
      ]),
    });
    await put.body?.cancel().catch(() => {});
    if (!put.ok) {
      throw new AttachmentUploadError('PUT', put.status);
    }
    return attachmentId;
  }

  downloadAttachment(
    deliveryId: string,
    attachmentId: string,
    destPath: string,
  ): Promise<void> {
    const url =
      `${this.#serverUrl}/api/v2/host/deliveries/${encodeURIComponent(deliveryId)}` +
      `/attachments/${encodeURIComponent(attachmentId)}/content`;
    return this.#downloadFromHostUrl(url, destPath);
  }

  downloadRoomAttachment(
    botId: string,
    roomId: string,
    attachmentId: string,
    destPath: string,
    signal: AbortSignal,
  ): Promise<void> {
    const url =
      `${this.#serverUrl}/api/v2/host/bots/${encodeURIComponent(botId)}/rooms/${encodeURIComponent(roomId)}` +
      `/attachments/${encodeURIComponent(attachmentId)}/content?disposition=attachment`;
    return this.#downloadFromHostUrl(url, destPath, signal);
  }

  async #downloadFromHostUrl(url: string, destPath: string, signal?: AbortSignal): Promise<void> {
    const downloadSignal = AbortSignal.any([
      this.#shutdownController.signal,
      AbortSignal.timeout(this.#attachmentDownloadTimeoutMs),
      ...(signal ? [signal] : []),
    ]);
    const firstResponse = await this.#hostRequest(url, downloadSignal);

    if (firstResponse.status === 302) {
      await firstResponse.body?.cancel().catch(() => {});
      const rawLocation = firstResponse.headers.get('location')?.trim();
      if (!rawLocation) {
        throw new AttachmentDownloadError(
          502,
          'ATTACHMENT_DOWNLOAD_FAILED',
          'Attachment redirect missing Location header',
        );
      }
      let targetUrl: URL;
      try {
        targetUrl = new URL(rawLocation, url);
      } catch {
        throw new AttachmentDownloadError(
          502,
          'ATTACHMENT_DOWNLOAD_FAILED',
          'Attachment redirect has invalid Location URL',
        );
      }
      if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
        throw new AttachmentDownloadError(
          502,
          'ATTACHMENT_DOWNLOAD_FAILED',
          `Attachment redirect has unsupported protocol: ${targetUrl.protocol}`,
        );
      }

      // Second hop (OSS/MinIO Presigned GET): strictly single-hop with empty headers
      // (no Authorization/Cookie/custom headers). NEVER clear #accessToken on OSS 401/403!
      const secondResponse = await fetch(targetUrl.toString(), {
        method: 'GET',
        headers: {},
        credentials: 'omit',
        redirect: 'manual',
        signal: downloadSignal,
      });

      if (secondResponse.status >= 300 && secondResponse.status < 400) {
        await secondResponse.body?.cancel().catch(() => {});
        throw new AttachmentDownloadError(
          secondResponse.status,
          'ATTACHMENT_DOWNLOAD_FAILED',
          `Attachment redirect exceeded single-hop limit (HTTP ${secondResponse.status})`,
        );
      }
      if (secondResponse.status !== 200 || !secondResponse.body) {
        await secondResponse.body?.cancel().catch(() => {});
        throw new AttachmentDownloadError(
          secondResponse.status,
          'ATTACHMENT_DOWNLOAD_FAILED',
          `Attachment storage download failed (HTTP ${secondResponse.status})`,
        );
      }

      await this.#writeResponseWithLimit(secondResponse, destPath, downloadSignal);
      return;
    }

    if (firstResponse.status === 200 && firstResponse.body) {
      await this.#writeResponseWithLimit(firstResponse, destPath, downloadSignal);
      return;
    }

    const code = await hostErrorCode(firstResponse);
    const status = firstResponse.status;
    if (status === 410 || code === 'ATTACHMENT_EXPIRED') {
      throw new AttachmentDownloadError(410, 'ATTACHMENT_EXPIRED');
    }
    // Preserve delivery-level 404 degradation, but surface a disabled/inaccessible bot distinctly.
    if (code === 'ATTACHMENT_NOT_FOUND' || (status === 404 && code !== 'BOT_NOT_FOUND')) {
      throw new AttachmentDownloadError(404, 'ATTACHMENT_NOT_FOUND');
    }
    throw new AttachmentDownloadError(
      status,
      'ATTACHMENT_DOWNLOAD_FAILED',
      `Attachment download failed (HTTP ${status}${code ? ', ' + code : ''})`,
    );
  }

  async #writeResponseWithLimit(
    response: Response,
    destPath: string,
    signal: AbortSignal,
  ): Promise<void> {
    const maxBytes = this.#attachmentMaxBytes;
    const contentLengthHeader = response.headers.get('content-length')?.trim();
    if (contentLengthHeader && /^\d+$/.test(contentLengthHeader)) {
      const declaredBytes = Number.parseInt(contentLengthHeader, 10);
      if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
        await response.body?.cancel().catch(() => {});
        throw new AttachmentDownloadError(
          413,
          'ATTACHMENT_DOWNLOAD_FAILED',
          `Attachment exceeds maximum allowed size of ${maxBytes} bytes (Content-Length: ${declaredBytes})`,
        );
      }
    }

    if (!response.body) {
      throw new AttachmentDownloadError(
        502,
        'ATTACHMENT_DOWNLOAD_FAILED',
        'Attachment download response missing body',
      );
    }

    let totalBytes = 0;
    const byteGuard = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          callback(
            new AttachmentDownloadError(
              413,
              'ATTACHMENT_DOWNLOAD_FAILED',
              `Attachment exceeds maximum allowed size of ${maxBytes} bytes`,
            ),
          );
          return;
        }
        callback(null, chunk);
      },
    });

    // Recheck after network I/O: the workspace can change while authorization is pending.
    let fd: number;
    try {
      signal.throwIfAborted();
      assertSafeDownloadPath(destPath);
      const flags = constants.O_CREAT | constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW;
      fd = openSync(destPath, flags, 0o600);
    } catch (error) {
      await response.body.cancel().catch(() => {});
      throw error;
    }
    const source = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
    try {
      await pipeline(source, byteGuard, createWriteStream(destPath, { fd }), { signal });
    } catch (error) {
      rmSync(destPath, { force: true });
      throw error;
    }
  }

  onConnected(handler: (info: ConnectedInfo) => void): Unsubscribe {
    this.#connectedListeners.add(handler);
    return () => this.#connectedListeners.delete(handler);
  }

  onTrigger(handler: (trigger: BotTrigger) => void): Unsubscribe {
    this.#triggerListeners.add(handler);
    return () => this.#triggerListeners.delete(handler);
  }

  onScanRequest(handler: (req: ScanRequest) => void): Unsubscribe {
    this.#scanListeners.add(handler);
    return () => this.#scanListeners.delete(handler);
  }

  onModelsRequest(handler: (req: ModelsRequest) => void): Unsubscribe {
    this.#modelsListeners.add(handler);
    return () => this.#modelsListeners.delete(handler);
  }

  onRunQuery(handler: (req: RunQueryRequest) => void): Unsubscribe {
    this.#runQueryListeners.add(handler);
    return () => this.#runQueryListeners.delete(handler);
  }

  onRunCancel(handler: (cancel: RunCancel) => void): Unsubscribe {
    this.#runCancelListeners.add(handler);
    return () => this.#runCancelListeners.delete(handler);
  }

  onHistoryQuery(handler: (req: HistoryQueryRequest) => void): Unsubscribe {
    this.#historyQueryListeners.add(handler);
    return () => this.#historyQueryListeners.delete(handler);
  }

  onFatalDisconnect(handler: (info: FatalDisconnectInfo) => void): Unsubscribe {
    this.#fatalListeners.add(handler);
    return () => this.#fatalListeners.delete(handler);
  }
}
