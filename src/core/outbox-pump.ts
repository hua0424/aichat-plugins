import {
  AttachmentUploadError,
  DEFAULT_REPLY_INLINE_MAX_BYTES,
  type HostServerPort,
  type RunResultPayload,
  type StoredRunResult,
} from '../ports/host-server-port.js';
import { uploadFullText } from './full-text.js';
import type { DeliveryRunRecord, HostStateStore } from './host-state-store.js';
import { sanitizeFailureCode, sanitizeFailureSummary } from './text-limits.js';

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

export class OutboxPump {
  #timer: ReturnType<typeof setTimeout> | null = null;
  #pump: Promise<void> | null = null;
  #dirty = false;
  #connectionEpoch: string | null = null;
  #sessionInlineMaxBytes = DEFAULT_REPLY_INLINE_MAX_BYTES;
  // Context limits survive retries. Recovered runs use the new session default.
  readonly #inlineMaxBytesByRun = new Map<string, number>();

  constructor(
    private readonly store: HostStateStore,
    private readonly server: Pick<HostServerPort, 'submitRunResult' | 'uploadRoomAttachment'>,
    private readonly log: (level: 'warn' | 'error', message: string) => void,
  ) {}

  onConnected(connectionEpoch: string, defaultInlineMaxBytes: number): Promise<void> {
    this.#connectionEpoch = connectionEpoch;
    this.#sessionInlineMaxBytes = defaultInlineMaxBytes;
    this.store.resetOutboxRetrySchedule();
    return this.flush();
  }

  rememberInlineMaxBytes(runId: string, maxBytes: number): void {
    this.#inlineMaxBytesByRun.set(runId, maxBytes);
  }

  stop(): void {
    this.#connectionEpoch = null;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }

  async waitForIdle(): Promise<void> {
    // A future retry is idle. Once its timer fires, join the entire single flight.
    while (this.#pump) await Promise.allSettled([this.#pump]);
  }

  #finishOutbox(runId: string): void {
    this.store.markOutboxDelivered(runId);
    this.#inlineMaxBytesByRun.delete(runId);
  }

  flush(): Promise<void> {
    if (!this.#connectionEpoch) return Promise.resolve();
    if (this.#pump) {
      this.#dirty = true;
      return this.#pump;
    }
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    // Publish the gate before invoking any transport code, including synchronous callbacks.
    this.#pump = Promise.resolve().then(async () => {
      try {
        do {
          this.#dirty = false;
          await this.#deliverPending();
        } while (this.#dirty && this.#connectionEpoch);
      } finally {
        this.#pump = null;
        this.#scheduleRetry();
      }
    });
    return this.#pump;
  }

  #scheduleRetry(): void {
    if (!this.#connectionEpoch) return;
    const next = this.store.getNextOutboxRetryAt();
    if (next === null) return;
    const delay = Math.min(2_147_483_647, Math.max(0, next - Date.now()));
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.flush().catch(() => this.log('error', 'Outbox retry failed'));
    }, delay);
    this.#timer.unref?.();
  }

  async #deliverPending(): Promise<void> {
    if (!this.#connectionEpoch) return;
    const pending = this.store.iteratePendingOutbox(Date.now());
    for (const row of pending) {
      if (!this.#connectionEpoch) return;
      const { runId } = row;
      if (!runId) continue;
      const stored = payloadFromRecord(row);
      if (!stored) continue;

      let epoch: string = this.#connectionEpoch;
      let retryAfterMs: number | undefined;
      try {
        let payload: RunResultPayload = stored;
        if (stored.state === 'COMPLETED') {
          const text = stored.result.body.text;
          const limit = this.#inlineMaxBytesByRun.get(runId) ?? this.#sessionInlineMaxBytes;
          if (Buffer.byteLength(text) > limit) {
            const shortRunId = runId.slice(-8).replace(/[^a-zA-Z0-9_-]/g, '_');
            const body = await uploadFullText({
              server: this.server, botId: row.botId, roomId: row.roomId,
              fileName: `reply-${shortRunId}.md`, text, inlineMaxBytes: limit,
            });
            payload = { state: 'COMPLETED', result: { kind: 'MIXED', body } };
          }
        }
        if (!this.#connectionEpoch) return;
        epoch = this.#connectionEpoch;
        const outcome = await this.server.submitRunResult({
          runId,
          botId: row.botId,
          connectionEpoch: epoch,
          ...payload,
        });
        if (outcome.kind === 'TERMINAL') {
          this.#finishOutbox(runId);
          continue;
        }
        retryAfterMs = outcome.retryAfterMs;
      } catch (error) {
        // Never log a presigned URL, error body, credentials, or the reply itself.
        const stage = error instanceof AttachmentUploadError
          ? `${error.stage} HTTP ${error.status}`
          : 'transport error';
        if (error instanceof AttachmentUploadError && error.permanent) {
          this.log('error', `Permanent upload rejection for ${runId} (${stage}), kept local reply`);
          this.#finishOutbox(runId);
          continue;
        }
        if (epoch !== this.#connectionEpoch) continue;
        this.log('warn', `Delivery failed for ${runId} (${stage}), keeping in outbox`);
      }
      // Reconnection resets the retry schedule and wakes the pump. An old request
      // must never delay that new attempt, even if the old server returned 401/403.
      if (epoch !== this.#connectionEpoch) continue;
      const delayMs = retryAfterMs ?? Math.min(30_000, 500 * 2 ** Math.min(row.retryCount, 6));
      this.store.scheduleOutboxRetry(runId, row.retryCount + 1, Date.now() + delayMs);
    }
  }
}
