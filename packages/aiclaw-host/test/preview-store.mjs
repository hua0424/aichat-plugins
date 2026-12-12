// Independent wire validation for the loopback mock. See docs/aiclaw-mock-run-preview-v1.md.
export const previewProtocol = 'aiclaw.mock.run-preview.v1';
export const previewLimits = Object.freeze({ events: 48, eventBytes: 2048, runs: 32, ttlMs: 125_000 });
const exact = (value, ...fields) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
const sequence = seq => Number.isSafeInteger(seq) && seq >= 1 && seq <= previewLimits.events;

function validEvent(event) {
  if (!event || typeof event !== 'object' || Buffer.byteLength(JSON.stringify(event)) > previewLimits.eventBytes) return false;
  if (event.kind === 'tool') return exact(event, 'kind', 'call', 'phase') && sequence(event.call) &&
    ['start', 'end', 'failed'].includes(event.phase);
  return exact(event, 'kind', 'text') && ['text_delta', 'thinking_summary'].includes(event.kind) &&
    typeof event.text === 'string' && event.text.length > 0 && event.text.isWellFormed() &&
    !event.text.includes('\r') && !event.text.startsWith('\uFEFF');
}

export function previewStore(now) {
  const active = new Map();
  const fallenBack = new WeakSet();
  const stats = { received: 0, accepted: 0, fences: 0, peakEvents: 0, peakRunEvents: 0, peakBytes: 0, peakRunBytes: 0 };
  let events = 0;
  let bytes = 0;

  function release(record, fallback = false) {
    const stream = active.get(record);
    if (stream) {
      events -= stream.items.size;
      bytes -= stream.bytes;
      active.delete(record);
    }
    if (fallback) fallenBack.add(record);
  }

  function collect() {
    for (const [record, stream] of active) if (stream.expires <= now()) release(record, true);
  }

  return {
    stats, release,
    update(record, payload) {
      stats.received++;
      const scope = ['protocol', 'runId', 'connectionEpoch'];
      if (exact(payload, ...scope, 'fallback') && payload.fallback === true) return release(record, true);
      if (!exact(payload, ...scope, 'seq', 'event') || !sequence(payload.seq) || !validEvent(payload.event)) return;
      collect();
      if (record.final || fallenBack.has(record)) return;
      let stream = active.get(record);
      if (!stream) {
        if (active.size >= previewLimits.runs) return release(record, true);
        stream = { items: new Map(), through: 0, bytes: 0, expires: now() + previewLimits.ttlMs };
        active.set(record, stream);
      }
      const { seq, event } = payload;
      if (stream.items.has(seq)) return;
      stream.items.set(seq, event);
      const size = Buffer.byteLength(JSON.stringify(event));
      stream.bytes += size;
      bytes += size;
      events++;
      stats.accepted++;
      stats.peakEvents = Math.max(stats.peakEvents, events);
      stats.peakRunEvents = Math.max(stats.peakRunEvents, stream.items.size);
      stats.peakBytes = Math.max(stats.peakBytes, bytes);
      stats.peakRunBytes = Math.max(stats.peakRunBytes, stream.bytes);
      while (stream.items.has(stream.through + 1)) stream.through++;
    },
    fence(record, payload) {
      if (!exact(payload, 'protocol', 'runId', 'connectionEpoch', 'through') || !sequence(payload.through)) return false;
      collect();
      stats.fences++;
      if ((active.get(record)?.through ?? 0) !== payload.through) release(record, true);
      return true;
    },
    read(record) {
      collect();
      const { runId, final } = record;
      if (final) {
        release(record);
        return { runId, state: 'terminal', final: { ...final.pointer,
          ...(record.event ? { attachment: record.event.attachment } : final.pointer.replyMessageId ? { text: final.text } : {}) } };
      }
      if (fallenBack.has(record)) return { runId, state: 'fallback' };
      const stream = active.get(record);
      const through = stream?.through ?? 0;
      return { runId, state: 'preview', events: Array.from({ length: through }, (_, index) =>
        ({ seq: index + 1, ...stream.items.get(index + 1) })) };
    },
  };
}
