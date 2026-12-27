export const DEFAULT_MAX_CONCURRENT_RUNS = 4;
export const DEFAULT_MAX_ROOM_QUEUE_DEPTH = 10;

export interface RunSchedulerOptions {
  maxConcurrentRuns?: number;
  maxRoomQueueDepth?: number;
}

/** Only each room's FIFO head competes for a global slot. Depth includes the running turn. */
export class RunScheduler {
  readonly #depths = new Map<string, number>();
  readonly #tails = new Map<string, Promise<void>>();
  readonly #slotWaiters: Array<() => void> = [];
  readonly #maxDepth: number;
  #available: number;

  constructor(options: RunSchedulerOptions = {}) {
    this.#available = options.maxConcurrentRuns ?? DEFAULT_MAX_CONCURRENT_RUNS;
    this.#maxDepth = options.maxRoomQueueDepth ?? DEFAULT_MAX_ROOM_QUEUE_DEPTH;
    if (![this.#available, this.#maxDepth].every(n => Number.isSafeInteger(n) && n >= 1)) {
      throw new RangeError('Run concurrency and room queue depth must be positive integers');
    }
  }

  tryEnqueue(queueKey: string, run: () => Promise<void>): boolean {
    const depth = this.#depths.get(queueKey) ?? 0;
    if (depth >= this.#maxDepth) return false;
    this.#depths.set(queueKey, depth + 1);

    const previous = this.#tails.get(queueKey) ?? Promise.resolve();
    const next = previous.then(async () => {
      await this.#acquireSlot();
      try {
        await run();
      } finally {
        this.#releaseSlot();
        const remaining = this.#depths.get(queueKey)! - 1;
        if (remaining) this.#depths.set(queueKey, remaining);
        else {
          this.#depths.delete(queueKey);
          this.#tails.delete(queueKey);
        }
      }
    });
    // The caller owns run errors. Keep the chain usable even if a callback rejects.
    this.#tails.set(queueKey, next.catch(() => {}));
    return true;
  }

  async #acquireSlot(): Promise<void> {
    if (this.#available > 0) this.#available--;
    else await new Promise<void>(resolve => this.#slotWaiters.push(resolve));
  }

  #releaseSlot(): void {
    const next = this.#slotWaiters.shift();
    if (next) next();
    else this.#available++;
  }
}
