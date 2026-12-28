import { MAX_PROGRESS_TEXT_BYTES, PROGRESS_TRUNCATION_PREFIX } from './text-limits.js';

const tailBudget = MAX_PROGRESS_TEXT_BYTES - Buffer.byteLength(PROGRESS_TRUNCATION_PREFIX);

/** Keep the complete text up to the first overflow, then only the UTF-8 tail. */
export class ProgressWindow {
  #tail = '';
  #bytes = 0;
  #truncated = false;
  #snapshot = '';

  get truncated(): boolean {
    return this.#truncated;
  }

  append(delta: string): void {
    if (!delta) return;
    if (delta.length > MAX_PROGRESS_TEXT_BYTES) {
      // A huge delta alone overflows. Copy just its last 16K UTF-16 units so
      // V8 cannot keep the original string alive via a small sliced string.
      this.#tail = '';
      this.#bytes = 0;
      this.#truncated = true;
      delta = Buffer.from(delta.slice(-MAX_PROGRESS_TEXT_BYTES), 'utf16le').toString('utf16le');
    }
    // A surrogate pair spanning two deltas costs four bytes instead of 3 + 3.
    if (/[\uD800-\uDBFF]$/.test(this.#tail) && /^[\uDC00-\uDFFF]/.test(delta)) {
      this.#bytes -= 2;
    }
    this.#bytes += Buffer.byteLength(delta);
    this.#tail += delta;
    if (this.#bytes > MAX_PROGRESS_TEXT_BYTES) this.#truncated = true;
    if (this.#truncated) {
      let start = 0;
      while (this.#bytes > tailBudget) {
        const point = this.#tail.codePointAt(start)!;
        this.#bytes -= point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
        start += point < 0x10000 ? 1 : 2;
      }
      this.#tail = this.#tail.slice(start);
    }
    this.#snapshot = this.#truncated ? PROGRESS_TRUNCATION_PREFIX + this.#tail : this.#tail;
  }

  snapshot(): string {
    return this.#snapshot;
  }
}
