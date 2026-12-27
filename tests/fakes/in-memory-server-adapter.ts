import { writeFileSync } from 'node:fs';
import {
  AttachmentDownloadError,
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
  type ModelsRequest,
  type RunCancel,
  type RunHeartbeat,
  type RunProgress,
  type RunQueryRequest,
  type RunSnapshot,
  type ScanRequest,
  type SubmitRunResultCommand,
  type SubmitRunResultOutcome,
  type TriggeredBot,
  type Unsubscribe,
  type UploadRoomAttachmentCommand,
} from '../../src/ports/host-server-port.js';

export interface RecordedCatalogReport {
  catalog: HostCatalogReport;
  requestId?: string;
}

export interface RecordedModelsResult {
  result: HostModelsResult;
  requestId: string;
}

export interface RecordedRunSnapshot {
  snapshot: RunSnapshot;
  requestId: string;
}

export interface RecordedHistoryResponse {
  response: HistoryResponse;
  requestId: string;
}

/**
 * Test double for External Seam 1 (HostServerPort).
 * Simulates HuLa-Server V2 /ws/host + HTTP result submission strictly in-memory.
 */
export class InMemoryServerAdapter implements HostServerPort {
  readonly hostId: string;
  readonly replyInlineMaxBytes: number;

  connected = false;
  connectionEpoch = 'ep_1';
  #epochCounter = 0;
  #runSeq = 0;

  readonly catalogReports: RecordedCatalogReport[] = [];
  readonly modelsResults: RecordedModelsResult[] = [];
  readonly deliveryAcks: Array<{ deliveryId: string; botId: string }> = [];
  readonly heartbeats: RunHeartbeat[] = [];
  readonly progressFrames: RunProgress[] = [];
  readonly httpResultSubmissions: SubmitRunResultCommand[] = [];
  readonly runSnapshots: RecordedRunSnapshot[] = [];
  readonly historyResponses: RecordedHistoryResponse[] = [];
  readonly contextRequests: Array<{ deliveryId: string; afterSeq: number }> = [];
  readonly directRooms: Array<{ botId: string; peerUserId: string; signal: AbortSignal }> = [];
  triggeredBots: TriggeredBot[] = [];
  readonly botMessages: Array<{ botId: string; roomId: string; body: BotMessage; signal: AbortSignal }> = [];
  readonly attachmentUploads: UploadRoomAttachmentCommand[] = [];
  readonly attachmentDownloads: Array<{ deliveryId: string; attachmentId: string }> = [];

  /** Per-deliveryId scripted ack behaviors (shifted one by one per attempt). */
  readonly #ackBehaviors = new Map<
    string,
    Array<'TIMEOUT' | 'EXPIRED' | 'NOT_FOUND' | { runId: string }>
  >();
  /** Idempotent server-side deliveryId -> runId mapping. */
  readonly #assignedRunIds = new Map<string, string>();
  /** Scripted HTTP result outcomes (shifted on each submitRunResult call). */
  readonly #httpResultScript: SubmitRunResultOutcome[] = [];
  /** Fake attachment bytes keyed by `${deliveryId}:${attachmentId}`. */
  readonly #attachments = new Map<string, Buffer>();
  /** Scripted attachment download failures (HTTP status or custom Error) keyed by `${deliveryId}:${attachmentId}`. */
  readonly #attachmentErrors = new Map<string, number | Error>();
  /** Per-deliveryId scripted delivery context responses or errors. */
  readonly #contextResponses = new Map<string, DeliveryContextResponse | Error>();
  /** Optional custom context fetch handler. */
  #contextHandler:
    | ((deliveryId: string, afterSeq: number) => DeliveryContextResponse | Promise<DeliveryContextResponse>)
    | null = null;
  /** Optional custom progress handler (can throw/reject to test silent fault tolerance). */
  #progressHandler: ((progress: RunProgress) => void | Promise<void>) | null = null;

  readonly #connectedListeners = new Set<(info: ConnectedInfo) => void>();
  readonly #triggerListeners = new Set<(trigger: BotTrigger) => void>();
  readonly #scanListeners = new Set<(req: ScanRequest) => void>();
  readonly #modelsListeners = new Set<(req: ModelsRequest) => void>();
  readonly #runQueryListeners = new Set<(req: RunQueryRequest) => void>();
  readonly #runCancelListeners = new Set<(cancel: RunCancel) => void>();
  readonly #historyQueryListeners = new Set<(req: HistoryQueryRequest) => void>();
  readonly #fatalListeners = new Set<(info: FatalDisconnectInfo) => void>();

  constructor(hostId = 'h_test_01', replyInlineMaxBytes = 65_536) {
    this.hostId = hostId;
    this.replyInlineMaxBytes = replyInlineMaxBytes;
  }

  scriptDeliveryAck(
    deliveryId: string,
    steps: Array<'TIMEOUT' | 'EXPIRED' | 'NOT_FOUND' | { runId: string }>,
  ): void {
    this.#ackBehaviors.set(deliveryId, [...steps]);
  }

  scriptHttpResultOutcomes(outcomes: SubmitRunResultOutcome[]): void {
    this.#httpResultScript.push(...outcomes);
  }

  setAttachment(deliveryId: string, attachmentId: string, bytes: Buffer): void {
    this.#attachmentErrors.delete(`${deliveryId}:${attachmentId}`);
    this.#attachments.set(`${deliveryId}:${attachmentId}`, bytes);
  }

  setAttachmentError(deliveryId: string, attachmentId: string, errorOrStatus: number | Error): void {
    this.#attachments.delete(`${deliveryId}:${attachmentId}`);
    this.#attachmentErrors.set(`${deliveryId}:${attachmentId}`, errorOrStatus);
  }

  setDeliveryContext(deliveryId: string, response: DeliveryContextResponse | Error): void {
    this.#contextResponses.set(deliveryId, response);
  }

  scriptContextHandler(
    handler:
      | ((deliveryId: string, afterSeq: number) => DeliveryContextResponse | Promise<DeliveryContextResponse>)
      | null,
  ): void {
    this.#contextHandler = handler;
  }

  scriptProgressHandler(
    handler: ((progress: RunProgress) => void | Promise<void>) | null,
  ): void {
    this.#progressHandler = handler;
  }

  async connect(): Promise<void> {
    this.connected = true;
    this.#epochCounter += 1;
    this.connectionEpoch = `ep_${this.#epochCounter}`;
    const info: ConnectedInfo = {
      hostId: this.hostId,
      connectionEpoch: this.connectionEpoch,
      replyInlineMaxBytes: this.replyInlineMaxBytes,
    };
    for (const listener of this.#connectedListeners) {
      listener(info);
    }
  }

  /** Simulate Host re-enabled & re-connected with a brand-new connectionEpoch and fresh token. */
  async reconnectNewEpoch(): Promise<string> {
    await this.connect();
    return this.connectionEpoch;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
  }

  emitTrigger(trigger: BotTrigger): void {
    for (const listener of this.#triggerListeners) {
      listener(trigger);
    }
  }

  emitScanRequest(requestId: string, reason = 'MANUAL_REFRESH'): void {
    for (const listener of this.#scanListeners) {
      listener({ requestId, reason });
    }
  }

  emitModelsRequest(requestId: string, frameworkId: string): void {
    for (const listener of this.#modelsListeners) {
      listener({ requestId, frameworkId });
    }
  }

  emitRunQuery(requestId: string, runId: string, botId: string): void {
    for (const listener of this.#runQueryListeners) {
      listener({ requestId, runId, botId });
    }
  }

  emitRunCancel(cancel: RunCancel): void {
    for (const listener of this.#runCancelListeners) {
      listener(cancel);
    }
  }

  emitHistoryQuery(req: HistoryQueryRequest): void {
    for (const listener of this.#historyQueryListeners) {
      listener(req);
    }
  }

  async reportCatalog(catalog: HostCatalogReport, requestId?: string): Promise<void> {
    this.catalogReports.push(
      requestId !== undefined ? { catalog, requestId } : { catalog },
    );
  }

  async reportModels(result: HostModelsResult, requestId: string): Promise<void> {
    this.modelsResults.push({ result, requestId });
  }

  async ackDelivery(deliveryId: string, botId: string): Promise<DeliveryReceipt> {
    this.deliveryAcks.push({ deliveryId, botId });

    const scripted = this.#ackBehaviors.get(deliveryId);
    if (scripted && scripted.length > 0) {
      const next = scripted.shift()!;
      if (next === 'TIMEOUT') {
        throw new Error(`Simulated lost delivery.receipt for ${deliveryId}`);
      }
      if (next === 'EXPIRED' || next === 'NOT_FOUND') {
        return { deliveryId, botId, status: next };
      }
      this.#assignedRunIds.set(deliveryId, next.runId);
      return { deliveryId, botId, status: 'RECEIVED', runId: next.runId };
    }

    let runId = this.#assignedRunIds.get(deliveryId);
    if (!runId) {
      this.#runSeq += 1;
      runId = `run_${this.#runSeq}`;
      this.#assignedRunIds.set(deliveryId, runId);
    }
    return { deliveryId, botId, status: 'RECEIVED', runId };
  }

  async sendHeartbeat(heartbeat: RunHeartbeat): Promise<void> {
    this.heartbeats.push(heartbeat);
  }

  async sendProgress(progress: RunProgress): Promise<void> {
    if (this.#progressHandler) {
      await this.#progressHandler(progress);
    }
    this.progressFrames.push({ ...progress });
  }

  async submitRunResult(cmd: SubmitRunResultCommand): Promise<SubmitRunResultOutcome> {
    this.httpResultSubmissions.push(cmd);
    if (this.#httpResultScript.length > 0) {
      return this.#httpResultScript.shift()!;
    }
    return { kind: 'TERMINAL', status: 200 };
  }

  async respondRunQuery(snapshot: RunSnapshot, requestId: string): Promise<void> {
    this.runSnapshots.push({ snapshot, requestId });
  }

  async respondHistory(response: HistoryResponse, requestId: string): Promise<void> {
    this.historyResponses.push({ response, requestId });
  }

  async fetchDeliveryContext(
    deliveryId: string,
    afterSeq: number,
  ): Promise<DeliveryContextResponse> {
    this.contextRequests.push({ deliveryId, afterSeq });
    if (this.#contextHandler) {
      return await this.#contextHandler(deliveryId, afterSeq);
    }
    const scripted = this.#contextResponses.get(deliveryId);
    if (scripted instanceof Error) {
      throw scripted;
    }
    if (scripted) {
      return scripted;
    }
    return {
      deliveryId,
      roomId: 'rm_default',
      roomType: 'DIRECT',
      roomName: null,
      botId: 'bot_default',
      botDisplayName: 'Bot',
      triggerSenderId: 'u_default',
      triggerSenderDisplayName: 'User',
      triggerMessageSeq: '1',
      effectiveAfterSeq: String(afterSeq),
      targetMemberEpoch: '1',
      promptTemplate: '{{currentMessage}}',
      contextMessages: [],
      quotedMessage: null,
    };
  }

  async readBotCapability(botId: string, query: BotCapabilityQuery, signal: AbortSignal) {
    signal.throwIfAborted();
    return { botId, ...query };
  }

  async downloadRoomAttachment(
    botId: string, roomId: string, attachmentId: string, destPath: string, signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    await this.downloadAttachment(`${botId}:${roomId}`, attachmentId, destPath);
  }

  async openDirectRoom(botId: string, peerUserId: string, signal: AbortSignal) {
    signal.throwIfAborted();
    this.directRooms.push({ botId, peerUserId, signal });
    return `direct_${peerUserId}`;
  }

  async sendBotMessage(botId: string, roomId: string, body: BotMessage, signal: AbortSignal) {
    signal.throwIfAborted();
    this.botMessages.push({ botId, roomId, body, signal });
    const seq = String(this.botMessages.length);
    return { messageId: `msg_${seq}`, seq, roomId, triggeredBots: this.triggeredBots };
  }

  async uploadRoomAttachment(cmd: UploadRoomAttachmentCommand): Promise<string> {
    cmd.signal?.throwIfAborted();
    this.attachmentUploads.push(cmd);
    return `att_${this.attachmentUploads.length}`;
  }

  async downloadAttachment(
    deliveryId: string,
    attachmentId: string,
    destPath: string,
  ): Promise<void> {
    this.attachmentDownloads.push({ deliveryId, attachmentId });
    const key = `${deliveryId}:${attachmentId}`;
    const scriptedError = this.#attachmentErrors.get(key);
    if (scriptedError !== undefined) {
      if (scriptedError instanceof Error) {
        throw scriptedError;
      }
      if (scriptedError === 410) {
        throw new AttachmentDownloadError(410, 'ATTACHMENT_EXPIRED');
      }
      if (scriptedError === 404) {
        throw new AttachmentDownloadError(404, 'ATTACHMENT_NOT_FOUND');
      }
      throw new AttachmentDownloadError(
        scriptedError,
        'ATTACHMENT_DOWNLOAD_FAILED',
        `Attachment download failed (HTTP ${scriptedError})`,
      );
    }
    const bytes = this.#attachments.get(key);
    if (!bytes) {
      throw new AttachmentDownloadError(
        404,
        'ATTACHMENT_NOT_FOUND',
        `Attachment not found: ${deliveryId}/${attachmentId}`,
      );
    }
    writeFileSync(destPath, bytes);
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
