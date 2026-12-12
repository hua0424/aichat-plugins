import { createHmac } from 'node:crypto';
import { frame } from './protocol.js';
import { managementProtocol } from './resources.js';

interface HistoryEntry {
  phase?: string;
  outbox?: { status?: string; payload?: { state: string }; image?: object; markdown?: object };
}

export function historyState({ phase, outbox }: HistoryEntry) {
  if (outbox?.status === 'confirmed')
    return outbox.image || outbox.markdown ? 'COMPLETED' : outbox.payload?.state ?? 'UNKNOWN_AFTER_RESTART';
  if (outbox?.status === 'rejected') return 'PUBLISH_FAILED';
  if (outbox) return 'PENDING_PUBLICATION';
  if (phase === 'queued' || phase === 'go_committed') return 'QUEUED';
  if (phase === 'running' || phase === 'waiting_input') return 'RUNNING';
  return 'UNKNOWN_AFTER_RESTART';
}

export function historyPage(identity: { aiclawId: string; instanceSecret: string }, epoch: string,
  type: string, requestId: string, payload: Record<string, unknown>, items: object[], found: boolean) {
  const protocol = managementProtocol;
  const records = type === 'history.records.query';
  const { limit, cursor, sessionRef } = payload;
  const fields = ['protocol', 'aiclawId', 'connectionEpoch', 'limit', 'cursor', ...(records ? ['sessionRef'] : [])];
  const result = type.replace('.query', '.result');
  const scope = { protocol, aiclawId: identity.aiclawId, connectionEpoch: epoch, ...(records ? { sessionRef } : {}) };
  const invalid = { ...scope, error: 'INVALID_ARGUMENT' };
  if (payload.protocol !== protocol || payload.connectionEpoch !== epoch || payload.aiclawId !== identity.aiclawId ||
      Object.keys(payload).some(key => !fields.includes(key)) || (records && (typeof sessionRef !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(sessionRef))) || typeof limit !== 'number' || !Number.isInteger(limit) ||
      limit < 1 || limit > 100) return { protocol, aiclawId: identity.aiclawId, connectionEpoch: epoch, error: 'INVALID_ARGUMENT' };
  if (!found) return { ...scope, error: 'SESSION_NOT_FOUND' };
  // Ledger insertion order is append-only. Authenticate the position and query scope.
  const sign = (index: number) => 'v1.' + index + '.' + createHmac('sha256', identity.instanceSecret)
    .update(JSON.stringify([protocol, identity.aiclawId, type, sessionRef, limit, index])).digest('base64url');
  let start = 0;
  if (cursor !== undefined) {
    if (typeof cursor !== 'string' || !/^v1\.[1-9]\d{0,9}\.[\w-]{43}$/.test(cursor)) return invalid;
    start = Number(cursor.split('.')[1]);
    if (cursor !== sign(start) || start >= items.length) return invalid;
  }
  let end = Math.min(items.length, start + limit);
  do {
    const page = { items: items.slice(start, end), nextCursor: end < items.length ? sign(end) : null };
    const response = { ...scope, page };
    if (Buffer.byteLength(frame(result, response, requestId)) <= 4096) return response;
  } while (--end > start);
  return { ...scope, error: 'ITEM_TOO_LARGE' };
}
