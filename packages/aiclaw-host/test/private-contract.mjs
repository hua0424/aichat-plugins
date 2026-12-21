// Handwritten from v7 §§1, 2.4, 4 and the pinned Java projections.
// See docs/aiclaw-private-contract.md for source lines and substitutions.
// No Host/mock imports. IDs are opaque, timestamps are on the fixture clock.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const actor = 'ac_example';
export const deliveryId = 'd_example';
export const runId = 'run-1';
export const login = { aiclawId: actor, instanceSecret: 'synthetic-only' };
export const session = accessToken => ({ aiclawId: actor, accessToken, expiresAt: '2030-01-02T00:00:00.000Z',
  capabilities: { maxTextBytes: 262144 } });
export const profile = { aiclawId: actor, displayName: 'Example', avatarUrl: null, persona: null, configVersion: '7' };
export const ticketRequest = { channel: 'plugin' };
export const ticketReply = ticket => ({ ticket, expiresAt: '2030-01-01T00:00:30.000Z' });
export const auth = ticket => ({ v: 2, type: 'ws.auth', payload: { ticket } });
export const ready = connectionEpoch => ({ v: 2, type: 'ws.ready', payload: {
  actorId: actor, actorType: 'AICLAW', connectionEpoch, serverTime: '2030-01-01T00:00:00.000Z', heartbeatIntervalMs: 25000,
} });

export const trigger = (connectionEpoch, text) => ({ v: 2, type: 'aiclaw.trigger', payload: {
  deliveryId, roomId: 'r_direct', targetAiclawId: actor, connectionEpoch,
  handoverDeadline: '2030-01-01T00:01:00.000Z', triggerUserId: 'u_example', configVersion: '7',
  message: { messageId: 'm_question', seq: '9007199254740993', senderId: 'u_example', senderType: 'HUMAN',
    kind: 'TEXT', body: { text }, mentions: [], inReplyTo: null, committedAt: '2030-01-01T00:00:00.000Z' },
} });
export const ack = (requestId, connectionEpoch) => ({ v: 2, type: 'aiclaw.received', requestId,
  payload: { deliveryId, connectionEpoch } });
export const lookup = requestId => ({ v: 2, type: 'aiclaw.receipt.query', requestId, payload: { deliveryId } });
export const receipt = (requestId, granted) => ({ v: 2, type: 'aiclaw.receipt', requestId, payload: granted
  ? { deliveryId, state: 'RECEIVED', runId } : { deliveryId, state: 'NOT_FOUND' } });
export const query = requestId => ({ v: 2, type: 'run.query', requestId, payload: { runId } });

const completed = { state: 'COMPLETED', result: { kind: 'TEXT', body: { text: '你好🚀\n接着 最后✅' } } };
export const snapshot = (requestId, state) => ({ v: 2, type: 'run.snapshot', requestId,
  payload: state === 'COMPLETED' ? { runId, ...completed, terminal: true } : { runId, state, terminal: false } });
export const result = connectionEpoch => ({ connectionEpoch, ...completed });
const pointer = { runId, state: 'COMPLETED', roomId: 'r_direct', inReplyTo: 'm_question', terminal: true,
  replyMessageId: 'reply-1', replySeq: '9007199254740994', failureCode: null, failureSummary: null };
const digest = '135bc2a38e3ca0926c4ece69adc811886fd975383f6369cc2c13a24f096302b1';

// Business observations independent of sockets and fixture implementation.
export function assertExecution({ grants, go, prompts, posts, replies }, input, expectedPosts, expectedReplies = expectedPosts ? 1 : 0) {
  const count = input ? 1 : 0;
  assert.deepEqual([grants, go.length, prompts.length, posts, replies],
    [count, count, count, expectedPosts, expectedReplies]);
  if (count) {
    assert.equal(go[0].key.runId, runId);
    assert.deepEqual(prompts[0].key, go[0].key);
    assert.equal(prompts[0].input.text, input);
  }
}

export function assertInline({ attempts, outcomes, outbox, committedDigest }, epoch) {
  assert.equal(attempts.length, 2);
  assert.equal(outcomes.length, 2);
  for (const body of attempts) {
    assert.deepEqual(body, result(epoch));
    assert.equal(createHash('sha256').update(body.state + '\n' + body.result.body.text).digest('hex'), digest);
  }
  for (const outcome of outcomes) assert.deepEqual(outcome, pointer);
  assert.equal(committedDigest, digest);
  assert.equal(outbox.digest, digest);
  assert.equal(outbox.status, 'confirmed');
}
