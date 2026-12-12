import { randomUUID } from 'node:crypto';

const states = new Set(['QUEUED', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED', 'NO_REPLY',
  'UNKNOWN_AFTER_RESTART', 'PENDING_PUBLICATION', 'PUBLISH_FAILED']);
export const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const cursor = value => typeof value === 'string' && /^v1\.[1-9]\d{0,9}\.[\w-]{43}$/.test(value);
const session = value => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value);

export function validPage(page, records, limit, ownsRun) {
  if (!exact(page, ['items', 'nextCursor']) || !Array.isArray(page.items) || page.items.length > limit ||
      !(page.nextCursor === null || (page.items.length && cursor(page.nextCursor)))) return false;
  const seen = new Set();
  for (const item of page.items) {
    if (records) {
      if (!exact(item, ['runId', 'state']) || !states.has(item.state) || !ownsRun(item.runId)) return false;
    } else if (!exact(item, ['sessionRef', 'frameworkId']) || !session(item.sessionRef) ||
        typeof item.frameworkId !== 'string' || !/^[a-z][a-z0-9._-]{0,127}$/.test(item.frameworkId)) return false;
    const id = records ? item.runId : item.sessionRef;
    if (seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

export function historyRpc({ protocol, sockets, runs, current, faults, send }) {
  const pending = new Map();
  function receive(connection, data, bytes) {
    const call = pending.get(data.requestId);
    if (!call || connection !== call.connection) return false;
    if (faults.historyResponse) faults.historyResponse(data, call.finish);
    else call.finish(data, bytes);
    return true;
  }
  async function handle(id, sessionRef, params, allowed, reply) {
    const records = sessionRef !== undefined;
    const limit = params.get('limit') ?? '20';
    if ((records && !session(sessionRef)) || !/^(?:[1-9]\d?|100)$/.test(limit) ||
        [...params.keys()].some(key => !['cursor', 'limit'].includes(key) || params.getAll(key).length !== 1) ||
        (params.has('cursor') && !cursor(params.get('cursor')))) return reply(400, 'INVALID_ARGUMENT');
    const connection = sockets.get(id);
    if (!current(connection)) return reply(503, 'AICLAW_OFFLINE');
    const scope = { protocol, connectionEpoch: connection.epoch, aiclawId: id, ...(records ? { sessionRef } : {}) };
    const payload = { ...scope, limit: Number(limit), ...(params.has('cursor') ? { cursor: params.get('cursor') } : {}) };
    const type = records ? 'history.records' : 'history.sessions';
    const requestId = randomUUID();
    const result = await new Promise(resolve => {
      function finish(data, bytes) {
        pending.delete(requestId);
        clearTimeout(timer);
        connection.ws.off('close', close);
        resolve({ data, bytes });
      }
      const close = () => finish();
      const timer = setTimeout(close, faults.historyTimeout ?? 8000);
      connection.ws.once('close', close);
      pending.set(requestId, { connection, finish });
      send(connection, type + '.query', payload, requestId);
    });
    if (!allowed()) return reply(404, 'USER_NOT_FOUND');
    if (!current(connection)) return reply(503, 'AICLAW_OFFLINE');
    const { data, bytes } = result;
    if (!data) return reply(504, 'HISTORY_TIMEOUT');
    const body = data.payload;
    const bad = () => reply(502, 'INVALID_HISTORY_RESPONSE');
    if (bytes > 4096 || Buffer.byteLength(JSON.stringify(data)) > 4096 ||
        !exact(data, ['v', 'type', 'requestId', 'payload']) || data.v !== 2 || data.requestId !== requestId ||
        data.type !== type + '.result' || !Object.keys(scope).every(key => body?.[key] === scope[key])) return bad();
    if (exact(body, [...Object.keys(scope), 'error'])) {
      if (body.error === 'SESSION_NOT_FOUND') return reply(404, body.error);
      if (body.error === 'INVALID_ARGUMENT') return reply(400, body.error);
      return bad();
    }
    if (!exact(body, [...Object.keys(scope), 'page']) ||
        !validPage(body.page, records, Number(limit), runId => {
          const record = runs.get(runId);
          return record?.input.targetAiclawId === id && (!record.input.channel || record.sessionRef === sessionRef);
        })) return bad();
    return reply(200, body.page);
  }
  return { handle, receive };
}
