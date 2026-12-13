import { randomUUID } from 'node:crypto';
import type { AdapterSession, End, PublicEvent } from '@aiclaw/host-adapter-sdk';
import type { Go } from './execution.js';
import { opaque } from './protocol.js';
import { validAnswer, validQuestions, type Card, type QuestionCommand, type QuestionUpdate } from './questions.js';

// The native request ID never leaves the executor. Only this live run can claim it.
export function questionControl(command: Go, session: AdapterSession, update: (value: QuestionUpdate) => void) {
  const { key, ready } = command;
  const mode = command.questions && session.questionMode === ready.questionMode ? ready.questionMode : 'unverified';
  const enabled = mode === 'same_run' && ready.capabilities.includes('questions') &&
    session.capabilities.includes('questions') && typeof session.answer === 'function';
  const seen = new Set<string>();
  const pending = new Map<string, { card: Card; timer: NodeJS.Timeout }>();
  const writes: Promise<void>[] = [];
  let stopped = false;
  let declining: string | undefined;
  let lastSeq = 0;
  function close(requestId: string) {
    const entry = pending.get(requestId);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(requestId);
    update({ state: 'closed', interactionId: entry.card.interactionId });
  }
  function stop(code?: Extract<QuestionUpdate, { state: 'failed' }>['code']) {
    if (stopped) return;
    stopped = true;
    for (const id of pending.keys()) close(id);
    if (code) update({ state: 'failed', code });
    void session.cancel(key).catch(() => {});
  }
  function emit(event: PublicEvent) {
    if (stopped || !event || !Number.isSafeInteger(event.seq) || event.seq <= lastSeq) return;
    lastSeq = event.seq;
    if (event.kind === 'approval') return stop('FULL_ACCESS_REQUIRED');
    if (event.kind === 'question_closed') {
      if (declining === event.requestId) declining = undefined;
      return close(event.requestId);
    }
    if (event.kind !== 'question' || seen.has(event.requestId)) return;
    if (command.systemActor) {
      if (seen.size || !enabled) return stop('HUMAN_ACTOR_REQUIRED');
      seen.add(event.requestId);
      declining = event.requestId;
      const failed = () => {
        if (declining === event.requestId) stop('HUMAN_ACTOR_REQUIRED');
      };
      writes.push(session.answer!(key, event.requestId, { kind: 'declined', reason: 'HUMAN_ACTOR_REQUIRED' })
        .then(result => {
          if (result !== 'written' && result !== 'confirmed') failed();
        }, failed));
      return;
    }
    if (ready.questionMode !== 'same_run') return;
    if (!enabled) return stop('QUESTIONS_UNAVAILABLE');
    const timeout = event.timeoutMs ?? 60_000;
    if (!opaque(event.requestId) || !validQuestions(event.questions) || seen.size >= 16 ||
        !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 90_000) return stop('INVALID_QUESTION');
    seen.add(event.requestId);
    const card = { interactionId: randomUUID(), questions: structuredClone(event.questions), expiresAt: Date.now() + timeout };
    pending.set(event.requestId, { card, timer: setTimeout(() => stop(), timeout) });
    update({ state: 'open', card });
  }
  function receive(message: QuestionCommand) {
    if (stopped) return;
    if (message.action === 'revoke') return stop();
    for (const [id, { card, timer }] of pending) {
      if (card.interactionId !== message.interactionId) continue;
      if (message.action === 'cancel' || Date.now() >= card.expiresAt) return stop();
      if (!validAnswer(card.questions, message.answer)) return;
      pending.delete(id);
      clearTimeout(timer);
      // Claim before calling the adapter. An uncertain write must never be replayed.
      writes.push((async () => {
        let state: 'unknown' | 'written' | 'confirmed' | 'rejected' = 'unknown';
        try { state = await session.answer!(key, id, message.answer); }
        catch { /* ambiguous delivery */ }
        if (state !== 'written' && state !== 'confirmed' && state !== 'rejected') state = 'unknown';
        update({ state, interactionId: card.interactionId });
        if (state === 'unknown' || state === 'rejected') stop();
      })());
      return;
    }
  }
  async function finish(result: End): Promise<End> {
    stopped = true;
    for (const id of pending.keys()) close(id);
    await Promise.all(writes);
    if (mode === 'next_message' && result.kind === 'completed' && result.requiresNewMessage)
      return { ...result, text: result.text + '\n\n请发送一条新消息继续。本轮已结束。' };
    return result;
  }
  return { emit, receive, finish };
}
