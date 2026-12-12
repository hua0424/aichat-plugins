import type { Capability, PublicEvent } from '@aiclaw/host-adapter-sdk';

export const previewProtocol = 'aiclaw.mock.run-preview.v1';
export const previewLimits = { events: 48, eventBytes: 2048, hostRuns: 16, socketBytes: 65536 } as const;

type PreviewBody = { kind: 'text_delta' | 'thinking_summary'; text: string } |
  { kind: 'tool'; call: number; phase: 'start' | 'end' | 'failed' };
export type PreviewUpdate = { seq: number; event: PreviewBody } | { fallback: true };

export function previewOffered(origin: string, enabled: boolean | undefined) {
  return enabled === true && ['127.0.0.1', '[::1]'].includes(new URL(origin).hostname);
}

type SourceEvent = { kind: 'text_delta'; messageId: string; text: string } |
  { kind: 'thinking_summary'; text: string } |
  { kind: 'tool'; callId: string; phase: 'start' | 'end' | 'failed' };

// This observer is synchronous. Bound the entire run before putting anything on IPC.
export function observePreview(capabilities: readonly Capability[], send: (update: PreviewUpdate) => void) {
  if (!capabilities.some(cap => cap === 'textDelta' || cap === 'thinkingSummary' || cap === 'tools'))
    return { emit: (_event: PublicEvent) => {}, close: () => {} };

  let active = true;
  let expected = 1;
  let seq = 0;
  let tail: { messageId: string; text: string } | undefined;
  const pending = new Map<number, SourceEvent | undefined>();
  const tools = new Map<string, { call: number; ended: boolean }>();
  function fallback() {
    active = false;
    pending.clear();
    send({ fallback: true });
  }
  function publish(event: PreviewBody) {
    if (Buffer.byteLength(JSON.stringify(event)) > previewLimits.eventBytes) return fallback();
    send({ seq: ++seq, event });
  }
  function project(event?: SourceEvent) {
    if (!event) return;
    if (tail && (event.kind !== 'text_delta' || event.messageId !== tail.messageId)) return fallback();
    if (event.kind === 'tool') {
      const known = tools.get(event.callId);
      if (event.phase === 'start' && !known) {
        const call = tools.size + 1;
        tools.set(event.callId, { call, ended: false });
        publish({ kind: 'tool', call, phase: 'start' });
      } else if (event.phase !== 'start' && known && !known.ended) {
        known.ended = true;
        publish({ kind: 'tool', call: known.call, phase: event.phase });
      }
      return;
    }
    let text = (tail?.text ?? '') + event.text;
    tail = undefined;
    if (event.kind === 'text_delta' && /[\uD800-\uDBFF\r]$/.test(text)) {
      tail = { messageId: event.messageId, text: text.slice(-1) };
      text = text.slice(0, -1);
    }
    text = text.replace(/\r\n/g, '\n');
    if (Buffer.from(text).toString('utf8') !== text || text.includes('\r') || text.startsWith('\uFEFF')) return fallback();
    if (text) publish({ kind: event.kind, text });
  }

  return {
    emit(event: PublicEvent) {
      if (!active || !event || !Number.isSafeInteger(event.seq) || event.seq < expected || pending.has(event.seq)) return;
      if (event.seq > previewLimits.events) return fallback();
      let value: SourceEvent | undefined;
      if ((event.kind === 'text_delta' && capabilities.includes('textDelta')) ||
          (event.kind === 'thinking_summary' && event.visibility === 'public' && capabilities.includes('thinkingSummary'))) {
        if (typeof event.text !== 'string' || event.text.length > previewLimits.eventBytes) return fallback();
        if (event.kind === 'thinking_summary') value = { kind: event.kind, text: event.text };
        else if (typeof event.messageId === 'string' && event.messageId.length <= 512)
          value = { kind: event.kind, text: event.text, messageId: event.messageId };
      } else if (event.kind === 'tool' && capabilities.includes('tools') &&
          typeof event.callId === 'string' && event.callId.length <= 512 &&
          ['start', 'end', 'failed'].includes(event.phase)) {
        value = { kind: event.kind, callId: event.callId, phase: event.phase };
      }
      pending.set(event.seq, value);
      while (active && pending.has(expected)) {
        const next = pending.get(expected);
        pending.delete(expected++);
        project(next);
      }
    },
    close() {
      if (active && (pending.size || tail)) fallback();
      active = false;
    },
  };
}
