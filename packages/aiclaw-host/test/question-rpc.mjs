import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';

export const cancelProtocol = 'aiclaw.mock.run-cancel.v1';
export const questionProtocol = 'aiclaw.mock.questions.v1';
const exact = (value, ...keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

export const validCancelBody = input => exact(input);
export const validCancelResponse = input => exact(input, 'protocol', 'connectionEpoch', 'runId', 'status') &&
  input.protocol === cancelProtocol && [202, 409].includes(input.status);

export function validSubmission(input) {
  if (typeof input?.interactionId !== 'string' || !/^[a-f0-9-]{36}$/.test(input.interactionId)) return false;
  if (input.action === 'cancel') return exact(input, 'action', 'interactionId');
  return input.action === 'answer' && exact(input, 'action', 'interactionId', 'answer') &&
    exact(input.answer, 'kind', 'values') && input.answer.kind === 'answered' &&
    input.answer.values !== null && typeof input.answer.values === 'object' && !Array.isArray(input.answer.values);
}

// No card or answer is cached in the mock. Authorize at dispatch and again before
// exposing a reply. Only the live, authenticated Host can service this RPC.
export function questionRpc({ runs, sockets, authorized, instances, now, send, json, faults }) {
  const readers = new Map();
  const pending = new Map();
  const watched = new Set();
  function reader(record, userId = record.input.triggerUserId, memberEpoch = record.memberEpoch, actor = 'HUMAN') {
    const token = randomUUID();
    readers.set(token, { userId, memberEpoch, actor, record });
    return token;
  }
  function current(connection) {
    if (!connection || connection.ws.readyState !== WebSocket.OPEN || sockets.get(connection.id) !== connection) return false;
    const { token } = connection;
    const instance = instances.get(connection.id);
    return instance?.active && instance.revision === token.revision && token.expiry > now() &&
      token.questions?.protocol === questionProtocol;
  }
  function request(connection, record, input, cancel = false) {
    const requestId = randomUUID();
    return new Promise(resolve => {
      function finish(value) {
        clearTimeout(timer);
        pending.delete(requestId);
        resolve(value);
      }
      const timer = setTimeout(() => finish({ status: 503 }), 3000);
      pending.set(requestId, { connection, record, finish, cancel });
      send(connection, cancel ? 'mock.run.cancel' : 'mock.questions.request', { protocol: cancel ? cancelProtocol : questionProtocol, connectionEpoch: connection.epoch,
        runId: record.runId, deliveryId: record.input.deliveryId, triggerUserId: record.input.triggerUserId, input }, requestId);
    });
  }
  const monitor = setInterval(() => {
    for (const record of watched) {
      if (record.final) { watched.delete(record); continue; }
      const id = record.input.targetAiclawId;
      const connection = sockets.get(id);
      if (authorized(record, id) || !current(connection)) continue;
      watched.delete(record);
      void request(connection, record, { action: 'revoke' }).then(reply => {
        if (reply.status !== 202 && !record.final) watched.add(record);
      });
    }
  }, 100);
  monitor.unref();
  return {
    reader,
    watch(record) { watched.add(record); },
    receive(connection, requestId, payload, cancel = false) {
      const call = pending.get(requestId);
      if (!call || call.connection !== connection || !current(connection) || call.cancel !== cancel ||
          payload.protocol !== (cancel ? cancelProtocol : questionProtocol) ||
          (cancel && !validCancelResponse(payload)) ||
          payload.connectionEpoch !== connection.epoch || call.record.runId !== payload.runId) return;
      call.finish(payload);
    },
    async handle(req, res, runId, reply, cancel = false) {
      res.setHeader('Cache-Control', 'private, no-store');
      const header = cancel ? 'x-aiclaw-run-cancel' : 'x-aiclaw-questions';
      if (req.headersDistinct[header]?.length !== 1 ||
          req.headers[header] !== (cancel ? cancelProtocol : questionProtocol)) return reply(400, 'INVALID_ARGUMENT');
      const token = req.headers.authorization;
      const reader = req.headersDistinct.authorization?.length === 1 && token?.startsWith('Bearer ') &&
        readers.get(token.slice(7));
      if (!reader) return reply(401, 'UNAUTHORIZED');
      const record = runs.get(runId);
      const allowed = () => record && record.input.message.senderType === 'HUMAN' && record === reader.record && reader.actor === 'HUMAN' &&
        reader.userId === record.input.triggerUserId && reader.memberEpoch === record.originalMemberEpoch &&
        authorized(record, record.input.targetAiclawId);
      if (!allowed()) return reply(404, 'RUN_NOT_FOUND');
      let input = { action: 'read' };
      if (req.method === 'POST') {
        if (req.headers['content-type'] !== 'application/json') return reply(400, 'INVALID_ARGUMENT');
        input = await json(req, 32768);
        if (cancel ? !validCancelBody(input) : !validSubmission(input)) return reply(400, 'INVALID_ARGUMENT');
        await faults.beforeAnswer?.();
      } else if (cancel || req.method !== 'GET') return reply(405, 'METHOD_NOT_ALLOWED');
      if (!allowed()) return reply(404, 'RUN_NOT_FOUND');
      const connection = sockets.get(record.input.targetAiclawId);
      if (!current(connection) || (cancel && connection.token.runCancel?.protocol !== cancelProtocol)) return reply(409, 'UNAVAILABLE');
      if (record.final) return input.action === 'read' ? reply(200, { state: 'terminal', cards: [] }) : reply(409, 'CLOSED');
      if (pending.size >= 64) return reply(429, 'BUSY');
      const response = await request(connection, record, cancel ? undefined : input, cancel);
      await faults.afterQuestion?.();
      if (!allowed()) return reply(404, 'RUN_NOT_FOUND');
      if (!current(connection) || (cancel && connection.token.runCancel?.protocol !== cancelProtocol)) return reply(409, 'UNAVAILABLE');
      if (response.status === 202 && input.action !== 'read') return reply(202, { state: 'accepted' });
      if (response.status === 200 && input.action === 'read' && Array.isArray(response.cards)) {
        if (record.final) return reply(200, { state: 'terminal', cards: [] });
        return reply(200, { state: 'active', cards: response.cards.filter(card => card.expiresAt > Date.now()) });
      }
      return reply([400, 409, 503].includes(response.status) ? response.status : 503, cancel ? 'CANCEL_UNAVAILABLE' : 'QUESTION_UNAVAILABLE');
    },
    close() {
      clearInterval(monitor);
      for (const call of pending.values()) call.finish({ status: 503 });
    },
  };
}
