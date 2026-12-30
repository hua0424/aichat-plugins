export type Unsubscribe = () => void;

export type FrameworkAuthStatus = 'logged_in' | 'logged_out' | 'unknown';

export interface HostCatalogFramework {
  id: string;
  displayName: string;
  installed: boolean;
  version?: string;
  authStatus: FrameworkAuthStatus;
  authDetail?: string;
  supportsEffort: boolean;
}

export interface HostCatalogReport {
  hostId: string;
  osPlatform: string;
  osArch: string;
  frameworks: HostCatalogFramework[];
}

export interface ModelCatalogEntry {
  id: string;
  label: string;
  provider?: string;
  effortLevels?: string[];
  defaultEffort?: string;
  disabledReason?: string;
}

export interface HostModelsResult {
  frameworkId: string;
  models: ModelCatalogEntry[];
  error?: {
    code: string;
    message: string;
  };
}

export type TriggerScope =
  | {
      kind: 'direct';
      peerAccountId: string;
      topicId?: string | null;
    }
  | {
      kind: 'group';
      groupId: string;
      topicId?: string | null;
    };

export type SenderType = 'HUMAN' | 'BOT';

export const MAX_MESSAGE_ATTACHMENTS = 5;
export const MAX_MESSAGE_TEXT_BYTES = 262_144;
export const DEFAULT_ATTACHMENT_MAX_BYTES = 50 * 1024 * 1024;

export type AttachmentKind = 'IMAGE' | 'FILE';

export interface TriggerAttachment {
  attachmentId: string;
  fileName?: string | null;
  contentType: string;
  byteSize: number;
  expiresAt?: string;
}

export interface MixedAttachment {
  kind: AttachmentKind;
  attachmentId: string;
  fileName?: string | null;
  contentType: string;
  byteSize: number;
  expiresAt?: string;
}

export interface MixedMessageBody {
  text?: string;
  attachments: MixedAttachment[];
}

export type TriggerMessage = {
  messageId: string;
  seq: string;
  senderId: string;
  senderType?: SenderType;
  mentions?: string[];
  inReplyTo?: string | null;
  committedAt: string;
} & (
  | { kind: 'TEXT'; body: { text: string } }
  | { kind: 'IMAGE' | 'FILE'; body: TriggerAttachment }
  | { kind: 'MIXED'; body: MixedMessageBody }
);

export type RoomType = 'GROUP' | 'DIRECT' | 'TOPIC';

export interface RoomContext {
  roomId: string;
  roomType: RoomType;
  parentRoomId?: string | null;
  parentRoomType?: 'GROUP' | 'DIRECT' | null;
}

export interface ContextAttachment {
  attachmentId: string;
  fileName?: string | null;
  contentType: string;
  byteSize: number;
  expiresAt?: string;
}

export type ContextMessage = {
  messageId: string;
  seq: string;
  senderId: string;
  senderType: SenderType;
  senderDisplayName: string;
  committedAt: string;
  inReplyTo: string | null;
} & (
  | { kind: 'TEXT'; body: { text: string } }
  | { kind: 'IMAGE' | 'FILE'; body: ContextAttachment }
  | { kind: 'MIXED'; body: MixedMessageBody }
);

export interface NormalizedMessageContent {
  text: string | null;
  attachments: MixedAttachment[];
}

export type MessageBodyUnion =
  | { kind: 'TEXT'; body: { text: string } }
  | { kind: 'IMAGE'; body: TriggerAttachment | ContextAttachment }
  | { kind: 'FILE'; body: TriggerAttachment | ContextAttachment }
  | { kind: 'MIXED'; body: MixedMessageBody };

export function normalizeMessageContent(msg: MessageBodyUnion): NormalizedMessageContent {
  if (msg.kind === 'TEXT') {
    return { text: msg.body.text, attachments: [] };
  }
  if (msg.kind === 'IMAGE' || msg.kind === 'FILE') {
    return {
      text: null,
      attachments: [{ kind: msg.kind, ...msg.body }],
    };
  }
  const text =
    typeof msg.body.text === 'string' && msg.body.text.trim().length > 0
      ? msg.body.text
      : null;
  return {
    text,
    attachments: msg.body.attachments.slice(0, MAX_MESSAGE_ATTACHMENTS),
  };
}

export const DEFAULT_REPLY_INLINE_MAX_BYTES = 65_536;

export function parseReplyInlineMaxBytes(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 256 && value <= MAX_MESSAGE_TEXT_BYTES
    ? value
    : undefined;
}

export interface DeliveryContextResponse extends RoomContext {
  replyInlineMaxBytes?: number;
  deliveryId: string;
  roomName: string | null;
  botId: string;
  botDisplayName: string;
  triggerSenderId: string;
  triggerSenderType?: SenderType;
  triggerSenderDisplayName: string;
  triggerMessageSeq: string;
  effectiveAfterSeq: string;
  targetMemberEpoch: string;
  promptTemplate: string;
  contextMessages: ContextMessage[];
  quotedMessage: ContextMessage | null;
}

interface BotPage {
  cursor?: string;
  limit?: number;
}

/** Closed set of reads. The model cannot supply a Host URL, bot identity or HTTP method. */
export type BotCapabilityQuery =
  | { kind: 'profile' }
  | ({ kind: 'search'; q: string } & BotPage)
  | { kind: 'batch'; userIds: string[] }
  | ({ kind: 'contacts' | 'rooms' } & BotPage)
  | ({ kind: 'members'; roomId: string } & BotPage)
  | { kind: 'messages'; roomId: string; beforeSeq?: string; afterSeq?: string; limit?: number }
  | { kind: 'message'; roomId: string; messageId: string };

export interface BotMessageAttachment {
  attachmentId: string;
  role?: 'FULL_TEXT';
}

export const TRIGGERED_BOT_STATES = ['PENDING_HANDOVER', 'OFFLINE', 'ROUTE_UNCERTAIN', 'FAILED'] as const;

export interface TriggeredBot {
  botId: string;
  state: typeof TRIGGERED_BOT_STATES[number];
  failureCode?: string;
}

export interface BotMessage {
  sourceRunId?: string;
  text?: string;
  attachments?: BotMessageAttachment[];
  mentions?: string[];
  inReplyTo?: string;
}

export type UploadRoomAttachmentCommand = {
  botId: string;
  roomId: string;
  fileName: string;
  contentType: string;
  signal?: AbortSignal;
} & (
  | { data: Uint8Array<ArrayBuffer>; filePath?: never; byteSize?: never }
  | { filePath: string; byteSize: number; data?: never }
);

export class HostHttpError extends Error {
  constructor(readonly status: number, readonly code?: string) {
    super(`Host request failed (HTTP ${status}${code ? ', ' + code : ''})`);
    this.name = 'HostHttpError';
  }
}

export class AttachmentUploadError extends HostHttpError {
  constructor(readonly stage: 'presign' | 'PUT', status: number, code?: string) {
    super(status, code);
    this.message = `Attachment ${stage} failed (HTTP ${status}${code ? ', ' + code : ''})`;
    this.name = 'AttachmentUploadError';
  }

  get permanent(): boolean {
    return this.status >= 400 && this.status < 500 && ![401, 408, 425, 429].includes(this.status);
  }
}

export type AttachmentDownloadErrorCode =
  | 'ATTACHMENT_EXPIRED'
  | 'ATTACHMENT_NOT_FOUND'
  | 'ATTACHMENT_DOWNLOAD_FAILED';

export class AttachmentDownloadError extends Error {
  readonly status: number;
  readonly code: AttachmentDownloadErrorCode;

  constructor(status: number, code: AttachmentDownloadErrorCode, message?: string) {
    super(message ?? `Attachment download failed (HTTP ${status}, ${code})`);
    this.name = 'AttachmentDownloadError';
    this.status = status;
    this.code = code;
  }
}

export function isAttachmentUnavailableError(error: unknown): error is AttachmentDownloadError {
  return (
    error instanceof AttachmentDownloadError &&
    (error.code === 'ATTACHMENT_EXPIRED' || error.code === 'ATTACHMENT_NOT_FOUND') &&
    (error.status === 410 || error.status === 404)
  );
}

export interface BotTrigger {
  deliveryId: string;
  botId: string;
  ownerAccountId: string;
  roomId: string;
  scope: TriggerScope;
  customCwd?: string | null;
  frameworkId: string | null;
  modelId: string | null;
  reasoningEffort: string | null;
  persona: string | null;
  contextGeneration: string;
  targetMemberEpoch?: number;
  connectionEpoch: string;
  handoverDeadline: string;
  triggerUserId: string;
  message: TriggerMessage;
}

export interface DeliveryReceipt {
  deliveryId: string;
  botId: string;
  status: 'RECEIVED' | 'EXPIRED' | 'NOT_FOUND';
  runId?: string;
}

export interface RunHeartbeat {
  runId: string;
  botId: string;
  progressSeq: number;
  state: 'QUEUED' | 'RUNNING';
  summary?: string;
}

export const RUN_PHASES = [
  'waiting_model',
  'thinking',
  'responding',
  'compacting',
  'run_command',
  'read_file',
  'edit_file',
  'search',
  'web',
  'fetch',
  'subagent',
  'mcp',
  'wait',
  'other',
] as const;

export type RunPhase = (typeof RUN_PHASES)[number];

export const RUN_PHASE_WHITELIST: ReadonlySet<string> = new Set<string>(RUN_PHASES);

export interface RunProgress {
  runId: string;
  chunkSeq: number;
  text: string;
  phase?: RunPhase;
}

export interface RunCancel {
  deliveryId: string;
  runId?: string;
}

/** The durable result always contains the complete text. Only the HTTP command can carry a reference. */
export type StoredRunResult =
  | {
      state: 'COMPLETED';
      result: {
        kind: 'TEXT';
        body: { text: string };
      };
    }
  | {
      state: 'FAILED';
      failureCode: string;
      failureSummary?: string | null;
    }
  | { state: 'NO_REPLY' }
  | { state: 'CANCELLED' }
  | { state: 'UNKNOWN_AFTER_RESTART' };

export type RunResultPayload = StoredRunResult | {
  state: 'COMPLETED';
  result: {
    kind: 'MIXED';
    body: { text?: string; attachments: BotMessageAttachment[] };
  };
};

export type SubmitRunResultCommand = RunResultPayload & {
  runId: string;
  botId: string;
  connectionEpoch: string;
};

export type SubmitRunResultOutcome =
  | {
      kind: 'TERMINAL';
      conflict?: boolean;
      status?: number;
      code?: string;
    }
  | {
      kind: 'RETRYABLE';
      status?: number;
      retryAfterMs?: number;
      reason?: string;
    };

export interface RunQueryRequest {
  requestId: string;
  runId: string;
  botId: string;
}

export interface RunSnapshot {
  runId: string;
  botId: string;
  state:
    | 'QUEUED'
    | 'RUNNING'
    | 'COMPLETED'
    | 'FAILED'
    | 'NO_REPLY'
    | 'CANCELLED'
    | 'UNKNOWN_AFTER_RESTART';
  failureCode?: string;
  failureSummary?: string | null;
}

export interface HistoryQueryRequest {
  requestId: string;
  botId: string;
  view: 'SESSIONS' | 'TURNS';
  roomKey?: string;
  cursor?: string;
  limit: number;
}

export interface HistorySessionItem {
  botId: string;
  roomKey: string;
  contextGeneration: string;
  frameworkId: string;
  nativeSessionId: string;
  cwd: string;
  lastModelId: string | null;
  lastReasoningEffort: string | null;
  updatedAt: string;
}

export interface HistoryTurnItem {
  deliveryId: string;
  runId: string | null;
  botId: string;
  roomId: string;
  roomKey: string;
  contextGeneration: string;
  messageId: string;
  triggerUserId: string;
  frameworkId: string | null;
  modelId: string | null;
  reasoningEffort: string | null;
  promptText: string;
  state: string;
  resultState: string | null;
  resultText: string | null;
  failureCode: string | null;
  failureSummary: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface HistoryResponse {
  botId: string;
  items: HistorySessionItem[] | HistoryTurnItem[];
  nextCursor: string | null;
}

export interface ConnectedInfo {
  hostId: string;
  connectionEpoch: string;
  replyInlineMaxBytes: number;
}

export interface ScanRequest {
  requestId: string;
  reason: string;
}

export interface ModelsRequest {
  requestId: string;
  frameworkId: string;
}

export interface FatalDisconnectInfo {
  reason: string;
  code?: string;
}

export interface BotCapabilityPort {
  /** Preserve the server projection, including string IDs, opaque cursors and nullable fields. */
  readBotCapability(
    botId: string,
    query: BotCapabilityQuery,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>>;
  openDirectRoom(botId: string, peerUserId: string, signal: AbortSignal): Promise<string>;
  sendBotMessage(
    botId: string, roomId: string, body: BotMessage, signal: AbortSignal,
  ): Promise<{ messageId: string; seq: string; roomId: string; triggeredBots: TriggeredBot[] }>;
  downloadRoomAttachment(
    botId: string,
    roomId: string,
    attachmentId: string,
    destPath: string,
    signal: AbortSignal,
  ): Promise<void>;
  /** Presign for this bot and room, then PUT to storage and return the staged attachment ID. */
  uploadRoomAttachment(cmd: UploadRoomAttachmentCommand): Promise<string>;
}

/**
 * External Seam 1: HostServerPort.
 * Abstracts the /api/v2/host/* HTTP endpoints and /ws/host multiplexed WebSocket channel.
 */
export interface HostServerPort extends BotCapabilityPort {
  connect(): Promise<void>;
  disconnect(): Promise<void>;

  /**
   * Report host framework catalog.
   * - Initial report after ws.ready MUST omit requestId.
   * - Reply to host.scan.request MUST include the matching requestId.
   */
  reportCatalog(catalog: HostCatalogReport, requestId?: string): Promise<void>;
  reportModels(result: HostModelsResult, requestId: string): Promise<void>;

  /**
   * Idempotent delivery acknowledgement. If the receipt is lost/times out,
   * callers re-send ackDelivery(deliveryId, botId) to recover the same runId.
   */
  ackDelivery(deliveryId: string, botId: string): Promise<DeliveryReceipt>;
  sendHeartbeat(heartbeat: RunHeartbeat): Promise<void>;

  /**
   * Best-effort low-frequency streaming progress frame over /ws/host (`run.progress`).
   * Failures MUST be tolerated silently by callers and NEVER persisted to SQLite outbox.
   */
  sendProgress(progress: RunProgress): Promise<void>;

  /**
   * Sole terminal submission channel: HTTP POST /api/v2/host/runs/{runId}/result.
   * Auth/disabled rejections (401/403) and transient failures MUST return RETRYABLE
   * so pending outbox entries are preserved until the host is re-enabled and re-authed.
   */
  submitRunResult(cmd: SubmitRunResultCommand): Promise<SubmitRunResultOutcome>;
  respondRunQuery(snapshot: RunSnapshot, requestId: string): Promise<void>;
  respondHistory(response: HistoryResponse, requestId: string): Promise<void>;
  fetchDeliveryContext(deliveryId: string, afterSeq: number, signal?: AbortSignal): Promise<DeliveryContextResponse>;
  downloadAttachment(deliveryId: string, attachmentId: string, destPath: string, signal?: AbortSignal): Promise<void>;

  onConnected(handler: (info: ConnectedInfo) => void): Unsubscribe;
  onTrigger(handler: (trigger: BotTrigger) => void): Unsubscribe;
  onScanRequest(handler: (req: ScanRequest) => void): Unsubscribe;
  onModelsRequest(handler: (req: ModelsRequest) => void): Unsubscribe;
  onRunQuery(handler: (req: RunQueryRequest) => void): Unsubscribe;
  onRunCancel(handler: (cancel: RunCancel) => void): Unsubscribe;
  onHistoryQuery(handler: (req: HistoryQueryRequest) => void): Unsubscribe;
  onFatalDisconnect?(handler: (info: FatalDisconnectInfo) => void): Unsubscribe;
}
