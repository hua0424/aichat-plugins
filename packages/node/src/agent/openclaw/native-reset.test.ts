import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type WebSocket from 'ws';
import { OpenclawDriver } from './openclaw-driver.js';
import { ConversationStore } from '../../capability/conversations.js';
import { CapabilityEndpoint } from '../../capability/endpoint.js';
import { CapabilityRegistry, sendMessageCapability } from '../../capability/registry.js';
import { MessageHandler } from '../../handler/message.js';
import type { HulaWSClient } from '../../server/hula-ws.js';
import type { HulaApiClient } from '../../api/hula-api.js';
import { WSReqType, type AgentCommandDelivery, type AgentCommandResponse } from '../../stream/protocol.js';

const waitFor = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 3000 });
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });

async function fixture(options: { scopes?: string[]; version?: string; debounce?: { waitMs: number; maxWaitMs: number }; respondToAi?: boolean; signDownload?: () => Promise<{ url: string }> } = {}) {
 const home = await mkdtemp(join(tmpdir(), 'openclaw-reset-'));
 const openStore = () => new ConversationStore({ home, serverNamespace: 'server', activeUids: new Set(['1']), activeProviders: new Map([['1', 'openclaw']]) });
 let store = openStore();
 const token = store.contextKey('1', '2'), rawK = `${token}:aiclaw-1-room-2`, canonicalK = 'agent:native-a:' + rawK;
 store.registerNative('openclaw', token, '1', '2', { token, nativeRef: rawK });
 store.selectModel('1', '2', 1, { providerID: 'provider-b', modelID: 'model-b' });
 const native: { sessionId: string | null; resetPayload: unknown; onReset?: () => void | Promise<void>; onResolve?: () => void | Promise<void>; denied?: boolean } = {
  sessionId: 'native-session-old',
  resetPayload: { ok: true, key: canonicalK, entry: { sessionId: 'native-session-new' } },
 };
 class Socket extends EventEmitter {
  readonly sent: Array<{ id: string; method: string; params: Record<string, unknown> }> = [];
  send(data: string) {
   const frame = JSON.parse(data); this.sent.push(frame);
   queueMicrotask(async () => {
    let payload: unknown;
    if (frame.method === 'connect') payload = { type: 'hello-ok', protocol: 4, server: { version: options.version ?? '2026.6.5', connId: 'reset-connection' }, auth: { role: 'operator', scopes: options.scopes ?? ['operator.admin', 'operator.read'] } };
    if (frame.method === 'sessions.resolve') { await native.onResolve?.(); payload = { ok: true, key: canonicalK }; }
    if (frame.method === 'sessions.describe') payload = { session: native.sessionId === null ? null : { key: canonicalK, sessionId: native.sessionId } };
     if (frame.method === 'sessions.compact') payload = { ok: true, key: canonicalK, compacted: true };
    if (frame.method === 'sessions.reset') {
     await native.onReset?.();
     if (native.denied) { this.emit('message', Buffer.from(JSON.stringify({ type: 'res', id: frame.id, ok: false, error: { code: 'FORBIDDEN', message: 'native scope denied' } }))); return; }
     payload = native.resetPayload;
    }
    if (payload !== undefined) this.emit('message', Buffer.from(JSON.stringify({ type: 'res', id: frame.id, ok: true, payload })));
   });
  }
  close() { this.emit('close', 1000, Buffer.from('test')); }
 }
 const sockets: Socket[] = [];
 const factory = () => { const socket = new Socket(); sockets.push(socket); queueMicrotask(() => { socket.emit('open'); socket.emit('message', Buffer.from(JSON.stringify({ type: 'event', event: 'connect.challenge', payload: { nonce: 'challenge' } }))); }); return socket as unknown as WebSocket; };
 const driver = new OpenclawDriver('ws://fake.invalid', '', factory, home, undefined, join(home, 'run-bind'));
 const receipts: AgentCommandResponse[] = [];
 const hula: { frames: Array<{ type: number; data: Record<string, unknown> }>; onSend?: (frame: { type: number; data: Record<string, unknown> }) => void } = { frames: [] };
 let currentEpoch = 'epoch';
 const notices: string[] = [];
 const handler = new MessageHandler({ send: (type: number, data: Record<string, unknown>) => { const frame = { type, data }; hula.frames.push(frame); hula.onSend?.(frame); }, isConnected: true, openConnectionAttempt: 1 } as unknown as HulaWSClient, driver, '1', { reportAgentCommandResult: async (receipt: AgentCommandDelivery | AgentCommandResponse) => { if (receipt.phase !== 'delivered') receipts.push(receipt); }, sendMessage: async (_room: string, text: string) => { notices.push(text); return { msgId: 'notice' }; }, signDownload: options.signDownload, listSelfGroupConfigs: async () => [{ roomId: '2', approved: 1, authorizationEpoch: currentEpoch, respondToAi: options.respondToAi }] } as unknown as HulaApiClient, options.debounce ?? { waitMs: 1, maxWaitMs: 1 }, () => {}, () => store);
 cleanup.push(async () => { handler.destroy(); await driver.disconnect(); store.close(); await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }); });
 await driver.connect(); await handler.prewarmGroupConfigs();
 const command = async (requestId: string, patch: Record<string, unknown> = {}) => {
  const start = receipts.length;
  handler.handle({ type: 'agentCommand', data: { requestId, roomId: '2', aiclawUid: '1', operation: 'discover', context: { roomType: 1, counterpartUid: 'owner', isOwner: true, authorizationEpoch: currentEpoch }, ...patch } });
  await waitFor(() => expect(receipts.slice(start).find(r => r.requestId === requestId)).toBeDefined());
  return receipts.slice(start).find(r => r.requestId === requestId)!;
 };
 return { get store() { return store; }, reopenStore: () => { store.close(); store = openStore(); }, driver, sockets, native, token, rawK, canonicalK, command, handler, hula, notices, setEpoch: async (epoch: string) => { currentEpoch = epoch; await handler.prewarmGroupConfigs(); } };
}

it('resets an idle core-bound K to a new native S without borrowing a directory R or losing the selected model', async () => {
 const f = await fixture(), before = f.store.get('1', '2')!;
 const catalog = (await f.command('discover-idle')).catalog!;
 expect(catalog.capabilities.find(capability => capability.id === 'session.reset')).toMatchObject({ supported: true, executable: true });
 const request = { operation: 'invoke', capabilityId: 'session.reset', catalogVersion: catalog.version };
 const receipt = await f.command('reset-idle', request);
 expect(receipt.status, JSON.stringify({ receipt, methods: f.sockets[0].sent.map(frame => frame.method) })).toBe('completed');
 expect(receipt.effect).toMatchObject({ kind: 'reset', sessionId: 'native-session-new', generation: '2' });
 expect(receipt.nativeRef).toEqual({ sessionId: 'native-session-old' });
 expect(JSON.stringify(receipt)).not.toContain(f.token);
 expect(f.sockets[0].sent.filter(frame => frame.method === 'sessions.resolve').map(frame => frame.params)).toEqual([{ key: f.rawK }]);
 expect(f.sockets[0].sent.filter(frame => frame.method === 'sessions.reset').map(frame => frame.params)).toEqual([{ key: f.canonicalK, reason: 'reset' }]);
 const after = f.store.get('1', '2')!;
 expect(after.generation).toBe(before.generation + 1);
 expect(after.selectedModel).toEqual(before.selectedModel);
 expect(after.nativeState.openclaw).toMatchObject({ token: f.token, nativeRef: f.rawK, sessionId: 'native-session-new' });
 expect(after.pendingRuns ?? []).toHaveLength(0);
 expect(after.replyBindings ?? []).toHaveLength(0);
 expect((await f.command('reset-idle', { ...request, reconcileOnly: true })).status).toBe('completed');
 expect(f.sockets[0].sent.filter(frame => frame.method === 'sessions.reset')).toHaveLength(1);

 f.reopenStore();
 f.native.sessionId = 'native-session-new';
 f.native.resetPayload = { ok: true, key: f.canonicalK, entry: { sessionId: 'native-session-next' } };
 const nextCatalog = (await f.command('discover-idle-again')).catalog!;
 expect(await f.command('reset-idle-again', { ...request, catalogVersion: nextCatalog.version })).toMatchObject({
  status: 'completed', effect: { kind: 'reset', sessionId: 'native-session-next', generation: '3' },
 });
 expect(f.store.resolveCandidates([{ provider: 'openclaw', nativeId: f.token }])?.generation).toBe(3);
 expect(f.sockets[0].sent.filter(frame => frame.method === 'sessions.reset')).toHaveLength(2);
});

it('records a reset without inventing old S when the bound K has no native session yet', async () => {
 const f = await fixture(), catalog = (await f.command('discover-reset-no-old-s')).catalog!;
 f.native.sessionId = null;
 const request = { operation: 'invoke', capabilityId: 'session.reset', catalogVersion: catalog.version };
 const receipt = await f.command('reset-no-old-s', request);
 expect(receipt).toMatchObject({ status: 'completed', generation: '1', effect: { kind: 'reset', sessionId: 'native-session-new', generation: '2' } });
 expect(receipt.nativeRef).toBeUndefined();
 f.reopenStore();
 expect(await f.command('reset-no-old-s', { ...request, reconcileOnly: true })).toMatchObject(receipt);
 expect(f.sockets[0].sent.filter(frame => frame.method === 'sessions.reset')).toHaveLength(1);
});

it.each([
 { scopes: ['operator.read'] },
 { version: 'other-version' },
])('does not infer reset permission or compatibility from a connected gateway: %j', async options => {
 const f = await fixture(options), catalog = (await f.command('discover-denied')).catalog!;
 expect(catalog.capabilities.some(capability => capability.id === 'session.reset' && capability.executable)).toBe(false);
 expect(f.sockets[0].sent.some(frame => frame.method === 'sessions.reset')).toBe(false);
});

it('does not submit a new compact against a session rotated by an unconfirmed reset', async () => {
 const f = await fixture(), catalog = (await f.command('discover-before-unknown-reset')).catalog!;
 const reset = { operation: 'invoke', capabilityId: 'session.reset', catalogVersion: catalog.version };
 f.native.onReset = () => { f.native.sessionId = 'native-session-new'; };
 f.native.resetPayload = {}; // The Gateway changed S, but the reply cannot prove the effect.
 expect((await f.command('reset-unconfirmed', reset)).status).toBe('unknown');
 expect(f.store.get('1', '2')?.generation).toBe(1);
 expect((await f.command('reset-unconfirmed', { ...reset, reconcileOnly: true })).status).toBe('unknown');
 f.reopenStore(); // An unknown reply must not release the fence when the persisted journal is reloaded.
 expect(() => f.store.reset('1', '2')).toThrow('OPENCLAW_RESET_FENCED');
 expect((await f.command('another-reset-after-unknown', reset)).status).toBe('failed');
 f.handler.handle({ type: 'receiveMessage', data: {
  fromUser: { uid: '7', name: 'user', userType: 1 },
  message: { id: 'after-reset-ordinary', roomId: '2', type: 1, roomType: 2, body: { content: 'must not execute on the unconfirmed session' } },
 } });
 expect((await f.command('compact-after-unknown-reset', { ...reset, capabilityId: 'session.compact' })).status).toBe('failed');
 expect(f.notices).toEqual([expect.stringContaining('原生会话重置的结果尚未确认')]);
 expect(f.hula.frames.some(frame => frame.type === WSReqType.THINKING_START)).toBe(false);
 expect(f.sockets[0].sent.some(frame => frame.method === 'agent')).toBe(false);
 expect(f.sockets[0].sent.filter(frame => frame.method === 'sessions.reset')).toHaveLength(1);
 expect(f.sockets[0].sent.filter(frame => frame.method === 'sessions.compact')).toHaveLength(0);
});

it.each([
 {},
 { ok: true, key: 'wrong-key', entry: { sessionId: 'native-session-new' } },
 { ok: true, entry: { sessionId: 'native-session-new' } },
 'same-session',
 'contains-token',
 { ok: false },
])('keeps an unproven native effect unknown and never replays it: %j', async payload => {
 const f = await fixture(), catalog = (await f.command('discover-unproven')).catalog!;
 f.native.resetPayload = typeof payload === 'string' ? { ok: true, key: f.canonicalK, entry: {
  sessionId: payload === 'same-session' ? 'native-session-old' : `prefix-${f.token}-suffix`,
 } } : payload;
 const request = { operation: 'invoke', capabilityId: 'session.reset', catalogVersion: catalog.version };
 const receipt = await f.command('reset-unproven', request);
 expect(receipt.status).toBe('unknown');
 expect(JSON.stringify(receipt)).not.toContain(f.token);
 expect(f.store.get('1', '2')!.generation).toBe(1);
 expect((await f.command('reset-unproven', { ...request, reconcileOnly: true })).status).toBe('unknown');
 expect(f.sockets[0].sent.filter(frame => frame.method === 'sessions.reset')).toHaveLength(1);
});

it('lets a proved native reset detach an old journal slot without a live lifecycle owner', async () => {
 const f = await fixture(), catalog = (await f.command('discover-busy')).catalog!;
 f.store.beginRun('1', '2', 'unconfirmed-old-run', { authorizationEpoch: 'epoch' });
 f.native.onReset = () => f.store.markStopUnconfirmed('unconfirmed-old-run');
 expect((await f.command('reset-busy', { operation: 'invoke', capabilityId: 'session.reset', catalogVersion: catalog.version })).status).toBe('completed');
 const after = f.store.get('1', '2')!;
 expect(after).toMatchObject({ generation: 2, state: 'ready', detachedGenerations: [1] });
 expect(f.store.beginRun('1', '2', 'new-run').generation).toBe(2);
 f.store.markCancelling('new-run');
 f.store.finishRun('unconfirmed-old-run');
 expect(f.store.get('1', '2')).toMatchObject({ generation: 2, state: 'suspended', pendingRuns: [{ runId: 'new-run', generation: 2 }] });
 expect(f.sockets[0].sent.filter(frame => frame.method === 'sessions.reset')).toHaveLength(1);
});

it('advances on native reset before the old lifecycle event and settles old and new thinking separately', async () => {
 const f = await fixture(), catalog = (await f.command('discover-active-reset')).catalog!;
 f.hula.onSend = frame => {
  if (frame.type === WSReqType.THINKING_START) {
   queueMicrotask(() => f.handler.handle({ type: 'thinkingStart', data: { fromUid: '1', roomId: '2', triggerMsgId: frame.data.triggerMsgId as string, thinkingId: `active-grant-${frame.data.triggerMsgId}`, clientRunId: frame.data.clientRunId as string } }));
  }
 };
 f.handler.handle({ type: 'receiveMessage', data: {
  fromUser: { uid: '7', name: 'user', userType: 1 },
  message: { id: 'active-old-input', roomId: '2', type: 1, roomType: 2, body: { content: 'ordinary input before active reset' } },
 } });
 await waitFor(() => expect(f.sockets[0].sent.filter(frame => frame.method === 'agent')).toHaveLength(1));
 const oldStart = f.hula.frames.find(frame => frame.type === WSReqType.THINKING_START)!.data;
 const oldRequest = f.sockets[0].sent.find(frame => frame.method === 'agent')!;
 const oldNativeRun = oldRequest.params.idempotencyKey;
 f.sockets[0].emit('message', Buffer.from(JSON.stringify({ type: 'res', id: oldRequest.id, ok: true, payload: { status: 'accepted', runId: oldNativeRun } })));
 expect(f.store.pendingRuns()).toMatchObject([{ runId: oldStart.clientRunId, generation: 1 }]);
 expect(f.store.get('1', '2')!.replyBindings).toMatchObject([{ runId: oldStart.clientRunId, generation: 1, thinkingId: 'active-grant-active-old-input' }]);
 // The pinned native success already proves stop; deliberately withhold its old lifecycle event.
 const oldReply = f.store.get('1', '2')!.replyBindings![0].token;
 const reset = await f.command('reset-active-run', { operation: 'invoke', capabilityId: 'session.reset', catalogVersion: catalog.version });
 expect(reset.status).toBe('completed');
 expect(reset.effect).toMatchObject({ kind: 'reset', sessionId: 'native-session-new', generation: '2' });
 expect(f.store.pendingRuns()).toMatchObject([{ runId: oldStart.clientRunId, generation: 1 }]);
 expect(f.store.get('1', '2')).toMatchObject({ generation: 2, state: 'ready', replyBindingRequired: true, nativeState: { openclaw: { nativeRef: f.rawK, sessionId: 'native-session-new' } } });
 expect(f.sockets[0].sent.filter(frame => frame.method === 'sessions.reset').map(frame => frame.params)).toEqual([{ key: f.canonicalK, reason: 'reset' }]);
 // Reset alone neither starts ordinary work nor creates a reply grant for generation 2.
 expect(f.hula.frames.filter(frame => frame.type === WSReqType.THINKING_START)).toHaveLength(1);
 expect(f.sockets[0].sent.filter(frame => frame.method === 'agent')).toHaveLength(1);
 expect((f.store.get('1', '2')!.replyBindings ?? []).filter(binding => binding.generation === 2)).toHaveLength(0);
 f.handler.handle({ type: 'receiveMessage', data: {
  fromUser: { uid: '7', name: 'user', userType: 1 },
  message: { id: 'active-new-input', roomId: '2', type: 1, roomType: 2, body: { content: 'genuinely new ordinary input after active reset' } },
 } });
 await waitFor(() => expect(f.sockets[0].sent.filter(frame => frame.method === 'agent')).toHaveLength(2));
 const newStart = f.hula.frames.filter(frame => frame.type === WSReqType.THINKING_START)[1].data;
 const newRequest = f.sockets[0].sent.filter(frame => frame.method === 'agent')[1];
 const newNativeRun = newRequest.params.idempotencyKey;
 expect(newNativeRun).not.toBe(oldNativeRun);
 expect(newStart.clientRunId).not.toBe(oldStart.clientRunId);
 expect(newRequest.params.message).toBe('[HuLa 私聊]\n[user(7)]: genuinely new ordinary input after active reset');
 expect(newRequest.params.sessionKey).toBe(oldRequest.params.sessionKey);
 f.sockets[0].emit('message', Buffer.from(JSON.stringify({ type: 'res', id: newRequest.id, ok: true, payload: { status: 'accepted', runId: newNativeRun } })));
 expect(f.store.pendingRuns()).toMatchObject([{ runId: oldStart.clientRunId, generation: 1 }, { runId: newStart.clientRunId, generation: 2 }]);
 const newBinding = f.store.get('1', '2')!.replyBindings!.find(binding => binding.generation === 2)!;
 expect(newBinding).toMatchObject({ runId: newStart.clientRunId, thinkingId: 'active-grant-active-new-input' });
 const sendMessage = vi.fn(async () => ({ msgId: '123' }));
 const apiClient = { sendMessage, supportsMessageReceipts: async () => true } as unknown as HulaApiClient;
 const registry = new CapabilityRegistry();
 registry.register('send-message', sendMessageCapability());
 const bound = (r: ReturnType<ConversationStore['get']>) => r && ({ aiclawUid: r.identityId, roomId: r.roomId, apiClient,
  conversationId: r.conversationId, generation: r.generation, adapterInstanceId: r.adapterInstanceId, replyBindingRequired: r.replyBindingRequired });
 const endpoint = new CapabilityEndpoint({ registry, serverNamespace: 'server', resolve: () => undefined,
  resolveCandidate: c => bound(f.store.resolveCandidate(c)), resolveReplyContext: (token, candidates) => bound(f.store.resolveReplyContext(token, candidates)),
  resolveReplyBinding: token => { const b = f.store.resolveReplyBinding(token); return b?.thinkingId ? { ...b, thinkingId: b.thinkingId } : undefined; },
 });
 const reply = { contexts: [{ provider: 'openclaw', nativeId: f.token }], command: 'send-message', args: { content: 'agent reply' } };
 expect(await endpoint.handle({ body: { ...reply, version: 2, requestId: 'bare-reply' } })).toMatchObject({ status: 403, json: { code: 'RUN_BINDING_REQUIRED' } });
 expect(sendMessage).not.toHaveBeenCalled();
 expect((await endpoint.handle({ body: { ...reply, version: 3, requestId: 'old-reply', runBinding: oldReply } })).status).toBe(200);
 expect((await endpoint.handle({ body: { ...reply, version: 3, requestId: 'new-reply', runBinding: newBinding.token } })).status).toBe(200);
 expect(sendMessage).toHaveBeenNthCalledWith(1, '2', 'agent reply', { cliGeneration: 1, thinkingId: 'active-grant-active-old-input', authorizationEpoch: 'epoch' }, 'old-reply');
 expect(sendMessage).toHaveBeenNthCalledWith(2, '2', 'agent reply', { cliGeneration: 2, thinkingId: 'active-grant-active-new-input', authorizationEpoch: 'epoch' }, 'new-reply');
 const newEnds = () => f.hula.frames.filter(frame => frame.type === WSReqType.THINKING_END && frame.data.clientRunId === newStart.clientRunId);
 f.sockets[0].emit('message', Buffer.from(JSON.stringify({ type: 'event', event: 'agent', payload: { runId: oldNativeRun, seq: 1, stream: 'lifecycle', ts: Date.now(), data: { phase: 'error', error: 'late old lifecycle error' } } })));
 await waitFor(() => expect(f.store.pendingRuns()).toMatchObject([{ runId: newStart.clientRunId, generation: 2 }]));
 expect(f.hula.frames.filter(frame => frame.type === WSReqType.THINKING_END).map(frame => frame.data)).toMatchObject([
  { clientRunId: oldStart.clientRunId, thinkingId: 'active-grant-active-old-input', status: 'error', error: 'OpenClaw native run failed' },
 ]);
 expect(f.store.get('1', '2')).toMatchObject({ generation: 2, state: 'ready' });
 expect(newEnds()).toHaveLength(0);
 f.sockets[0].emit('message', Buffer.from(JSON.stringify({ type: 'event', event: 'agent', payload: { runId: newNativeRun, seq: 1, stream: 'assistant', ts: Date.now(), data: { delta: 'new run remains generation 2' } } })));
 f.sockets[0].emit('message', Buffer.from(JSON.stringify({ type: 'event', event: 'agent', payload: { runId: newNativeRun, seq: 2, stream: 'lifecycle', ts: Date.now(), data: { phase: 'end' } } })));
 await waitFor(() => expect(f.store.pendingRuns()).toHaveLength(0));
 expect(newEnds().map(frame => frame.data)).toMatchObject([{ clientRunId: newStart.clientRunId, thinkingId: 'active-grant-active-new-input', status: 'complete', content: 'new run remains generation 2' }]);
 expect(f.store.get('1', '2')).toMatchObject({ generation: 2, state: 'ready' });
 expect(f.hula.frames.filter(frame => frame.type === WSReqType.THINKING_START)).toHaveLength(2);
 expect(f.sockets[0].sent.filter(frame => frame.method === 'agent')).toHaveLength(2);
 // Exhaustive request allowlist excludes any extra abort/pre-stop RPC around native reset.
 expect(f.sockets[0].sent.map(frame => frame.method)).toEqual(expect.arrayContaining(['agent', 'sessions.resolve', 'sessions.describe', 'sessions.reset']));
 expect(f.sockets[0].sent.filter(frame => !['connect', 'agent', 'sessions.resolve', 'sessions.describe', 'sessions.reset'].includes(frame.method))).toHaveLength(0);
 expect(f.sockets[0].sent.filter(frame => frame.method === 'sessions.reset')).toHaveLength(1);
});

it('does not replay a START-pending input after reset when its old START receipt arrives late', async () => {
 const f = await fixture(), catalog = (await f.command('discover-start-pending')).catalog!;
 f.handler.handle({ type: 'receiveMessage', data: {
  fromUser: { uid: '7', name: 'user', userType: 1 },
  message: { id: 'old-input', roomId: '2', type: 1, roomType: 2, body: { content: 'old input must not cross reset' } },
 } });
 await waitFor(() => expect(f.hula.frames.filter(frame => frame.type === WSReqType.THINKING_START)).toHaveLength(1));
 const oldStart = f.hula.frames.find(frame => frame.type === WSReqType.THINKING_START)!.data;
 expect(f.store.pendingRuns()).toMatchObject([{ runId: oldStart.clientRunId, generation: 1 }]);
 expect(f.sockets[0].sent.filter(frame => frame.method === 'agent')).toHaveLength(0);
 expect((await f.command('reset-start-pending', { operation: 'invoke', capabilityId: 'session.reset', catalogVersion: catalog.version })).status).toBe('completed');
 expect(f.store.get('1', '2')!.generation).toBe(2);
 // A server receipt would grant any wrongly replayed START; do not mask an escaped input by withholding it.
 f.hula.onSend = frame => {
  if (frame.type === WSReqType.THINKING_START && frame.data.clientRunId !== oldStart.clientRunId) {
   queueMicrotask(() => f.handler.handle({ type: 'thinkingStart', data: { fromUid: '1', roomId: '2', triggerMsgId: 'old-input', thinkingId: 'wrong-new-grant', clientRunId: frame.data.clientRunId as string } }));
  }
 };
 f.handler.handle({ type: 'thinkingStart', data: { fromUid: '1', roomId: '2', triggerMsgId: 'old-input', thinkingId: 'late-old-grant', clientRunId: oldStart.clientRunId as string } });
 await waitFor(() => expect(f.store.pendingRuns().some(run => run.runId === oldStart.clientRunId)).toBe(false));
 // Let the fixture's 1ms debounce and any accidental native submission settle.
 await new Promise(resolve => setTimeout(resolve, 50));
 expect({
  starts: f.hula.frames.filter(frame => frame.type === WSReqType.THINKING_START).map(frame => frame.data.clientRunId),
  replyGrants: (f.store.get('1', '2')!.replyBindings ?? []).map(binding => binding.thinkingId),
  nativeSubmissions: f.sockets[0].sent.filter(frame => frame.method === 'agent').map(frame => frame.params.message),
  // No public diagnostic exposes retired entries; observe cleanup without injecting private state.
  remainingThinkingEntries: (f.handler as unknown as { thinkingSessions: Map<string, unknown> }).thinkingSessions.size,
 }).toEqual({ starts: [oldStart.clientRunId], replyGrants: [], nativeSubmissions: [], remainingThinkingEntries: 0 });
});

it('drops a transport retry queued before reset without erasing a genuinely new input', async () => {
 const f = await fixture({ debounce: { waitMs: 1000, maxWaitMs: 10000 } }), catalog = (await f.command('discover-queued-retry')).catalog!;
 vi.useFakeTimers();
 f.handler.handle({ type: 'receiveMessage', data: {
  fromUser: { uid: '7', name: 'user', userType: 1 },
  message: { id: 'queued-old-input', roomId: '2', type: 1, roomType: 2, body: { content: 'old queued input must not cross reset' } },
 } });
 await vi.advanceTimersByTimeAsync(1000);
 const oldStart = f.hula.frames.find(frame => frame.type === WSReqType.THINKING_START)!.data;
 expect(f.store.pendingRuns()).toMatchObject([{ runId: oldStart.clientRunId, generation: 1 }]);
 // Withhold the real public START receipt. Drain its normal 30s deadline and microtasks,
 // but not the newly scheduled 1s retry: the old slot is released while generation is still 1.
 await vi.advanceTimersByTimeAsync(30_000);
 expect(f.store.get('1', '2')!.generation).toBe(1);
 expect(f.store.pendingRuns()).toHaveLength(0);
 expect(new Set(f.hula.frames.filter(frame => frame.type === WSReqType.THINKING_START).map(frame => frame.data.clientRunId))).toEqual(new Set([oldStart.clientRunId]));
 expect(f.sockets[0].sent.filter(frame => frame.method === 'agent')).toHaveLength(0);
 expect((await f.command('reset-queued-retry', { operation: 'invoke', capabilityId: 'session.reset', catalogVersion: catalog.version })).status).toBe('completed');
 expect(f.store.get('1', '2')!.generation).toBe(2);
 f.hula.onSend = frame => {
  if (frame.type === WSReqType.THINKING_START && frame.data.clientRunId !== oldStart.clientRunId) {
   queueMicrotask(() => f.handler.handle({ type: 'thinkingStart', data: { fromUid: '1', roomId: '2', triggerMsgId: frame.data.triggerMsgId as string, thinkingId: 'new-input-grant', clientRunId: frame.data.clientRunId as string } }));
  }
 };
 f.handler.handle({ type: 'receiveMessage', data: {
  fromUser: { uid: '7', name: 'user', userType: 1 },
  message: { id: 'genuinely-new-input', roomId: '2', type: 1, roomType: 2, body: { content: 'new input survives reset' } },
 } });
 await vi.advanceTimersByTimeAsync(1000);
 await waitFor(() => expect(f.sockets[0].sent.filter(frame => frame.method === 'agent')).toHaveLength(1));
 expect({
  nativeSubmissions: f.sockets[0].sent.filter(frame => frame.method === 'agent').map(frame => frame.params.message),
  newStarts: f.hula.frames.filter(frame => frame.type === WSReqType.THINKING_START && frame.data.clientRunId !== oldStart.clientRunId).map(frame => frame.data.triggerMsgId),
  replyGrants: (f.store.get('1', '2')!.replyBindings ?? []).filter(binding => binding.thinkingId).map(binding => binding.thinkingId),
  pendingGenerations: f.store.pendingRuns().map(run => run.generation),
 }).toEqual({ nativeSubmissions: ['[HuLa 私聊]\n[user(7)]: new input survives reset'], newStarts: ['genuinely-new-input'], replyGrants: ['new-input-grant'], pendingGenerations: [2] });
});

it('keeps a retry generation-bound through preparation failure without replaying it after reset', async () => {
 const f = await fixture({ debounce: { waitMs: 1000, maxWaitMs: 10000 } }), catalog = (await f.command('discover-preparation-retry')).catalog!;
 vi.useFakeTimers();
 f.handler.handle({ type: 'receiveMessage', data: {
  fromUser: { uid: '7', name: 'user', userType: 1 },
  message: { id: 'preparation-old-input', roomId: '2', type: 1, roomType: 2, body: { content: 'old preparation retry must not cross reset' } },
 } });
 await vi.advanceTimersByTimeAsync(1000);
 const oldStart = f.hula.frames.find(frame => frame.type === WSReqType.THINKING_START)!.data;
 expect(f.store.pendingRuns()).toMatchObject([{ runId: oldStart.clientRunId, generation: 1 }]);
 await vi.advanceTimersByTimeAsync(30_000);
 expect(f.store.pendingRuns()).toHaveLength(0);
 // This is the public provider preparation boundary, not Handler/store private state.
 const prepare = vi.spyOn(f.driver, 'createRun').mockImplementationOnce(() => { throw new Error('temporary public provider preparation failure'); });
 await vi.advanceTimersByTimeAsync(1000);
 expect(prepare).toHaveBeenCalledTimes(1);
 expect(f.store.pendingRuns()).toHaveLength(0);
 expect(f.sockets[0].sent.filter(frame => frame.method === 'agent')).toHaveLength(0);
 expect((await f.command('reset-preparation-retry', { operation: 'invoke', capabilityId: 'session.reset', catalogVersion: catalog.version })).status).toBe('completed');
 expect(f.store.get('1', '2')!.generation).toBe(2);
 const grants: string[] = [];
 f.hula.onSend = frame => {
  if (frame.type === WSReqType.THINKING_START && frame.data.clientRunId !== oldStart.clientRunId) {
   grants.push(frame.data.clientRunId as string);
   queueMicrotask(() => f.handler.handle({ type: 'thinkingStart', data: { fromUid: '1', roomId: '2', triggerMsgId: frame.data.triggerMsgId as string, thinkingId: `preparation-grant-${grants.length}`, clientRunId: frame.data.clientRunId as string } }));
  }
 };
 f.handler.handle({ type: 'receiveMessage', data: {
  fromUser: { uid: '7', name: 'user', userType: 1 },
  message: { id: 'preparation-new-input', roomId: '2', type: 1, roomType: 2, body: { content: 'new input survives preparation failure' } },
 } });
 await vi.advanceTimersByTimeAsync(1000);
 await waitFor(() => expect(f.sockets[0].sent.filter(frame => frame.method === 'agent')).toHaveLength(1));
 const request = f.sockets[0].sent.find(frame => frame.method === 'agent')!;
 expect(request.params.message).toBe('[HuLa 私聊]\n[user(7)]: new input survives preparation failure');
 const runId = request.params.idempotencyKey;
 f.sockets[0].emit('message', Buffer.from(JSON.stringify({ type: 'res', id: request.id, ok: true, payload: { status: 'accepted', runId } })));
 f.sockets[0].emit('message', Buffer.from(JSON.stringify({ type: 'event', event: 'agent', payload: { runId, seq: 1, stream: 'lifecycle', ts: Date.now(), data: { phase: 'end' } } })));
 await waitFor(() => expect(f.store.pendingRuns()).toHaveLength(0));
 // Completing the new turn drains the old failed-preparation pending item through the normal debounce.
 await vi.advanceTimersByTimeAsync(1000);
 expect({
  nativeSubmissions: f.sockets[0].sent.filter(frame => frame.method === 'agent').map(frame => frame.params.message),
  newStarts: f.hula.frames.filter(frame => frame.type === WSReqType.THINKING_START && frame.data.clientRunId !== oldStart.clientRunId).map(frame => frame.data.triggerMsgId),
  grants: grants.length,
 }).toEqual({ nativeSubmissions: ['[HuLa 私聊]\n[user(7)]: new input survives preparation failure'], newStarts: ['preparation-new-input'], grants: 1 });
});

it('flushes a genuinely new queued input when a stale retry retires after anti-loop backoff', async () => {
 const f = await fixture({ debounce: { waitMs: 1000, maxWaitMs: 10000 }, respondToAi: true }), catalog = (await f.command('discover-backoff-retry')).catalog!;
 vi.useFakeTimers();
 f.hula.onSend = frame => {
  if (frame.type === WSReqType.THINKING_START && frame.data.triggerMsgId !== 'backoff-old-input') {
   queueMicrotask(() => f.handler.handle({ type: 'thinkingStart', data: { fromUid: '1', roomId: '2', triggerMsgId: frame.data.triggerMsgId as string, thinkingId: `backoff-grant-${frame.data.clientRunId}`, clientRunId: frame.data.clientRunId as string } }));
  }
 };
 // Reach the real AI-to-AI backoff threshold using completed public ordinary turns, not a mocked guard.
 for (let i = 0; i < 6; i++) {
  f.handler.handle({ type: 'receiveMessage', data: {
   fromUser: { uid: '8', name: 'peer', userType: 4 },
   message: { id: `prime-${i}`, roomId: '2', type: 1, roomType: 2, body: { content: `prime AI round ${i}` } },
  } });
  await vi.advanceTimersByTimeAsync(1000);
  await waitFor(() => expect(f.sockets[0].sent.filter(frame => frame.method === 'agent')).toHaveLength(i + 1));
  const request = f.sockets[0].sent.filter(frame => frame.method === 'agent')[i], runId = request.params.idempotencyKey;
  f.sockets[0].emit('message', Buffer.from(JSON.stringify({ type: 'res', id: request.id, ok: true, payload: { status: 'accepted', runId } })));
  f.sockets[0].emit('message', Buffer.from(JSON.stringify({ type: 'event', event: 'agent', payload: { runId, seq: 1, stream: 'lifecycle', ts: Date.now(), data: { phase: 'end' } } })));
  await waitFor(() => expect(f.store.pendingRuns()).toHaveLength(0));
 }
 f.handler.handle({ type: 'receiveMessage', data: {
  fromUser: { uid: '8', name: 'peer', userType: 4 },
  message: { id: 'backoff-old-input', roomId: '2', type: 1, roomType: 2, body: { content: 'old backoff retry must not cross reset' } },
 } });
 await vi.advanceTimersByTimeAsync(1000);
 await vi.advanceTimersByTimeAsync(5000);
 const oldStart = f.hula.frames.find(frame => frame.type === WSReqType.THINKING_START && frame.data.triggerMsgId === 'backoff-old-input')!.data;
 expect(f.store.pendingRuns()).toMatchObject([{ runId: oldStart.clientRunId, generation: 1 }]);
 // This real queued AI input supplies the next batch's AI flag while the old START is unresolved.
 f.handler.handle({ type: 'receiveMessage', data: {
  fromUser: { uid: '8', name: 'peer', userType: 4 },
  message: { id: 'backoff-queued-ai', roomId: '2', type: 1, roomType: 2, body: { content: 'queued AI input' } },
 } });
 await vi.advanceTimersByTimeAsync(30_000);
 expect(f.store.pendingRuns()).toHaveLength(0);
 await vi.advanceTimersByTimeAsync(1000);
 expect(f.sockets[0].sent.filter(frame => frame.method === 'agent')).toHaveLength(6);
 expect((await f.command('reset-backoff-retry', { operation: 'invoke', capabilityId: 'session.reset', catalogVersion: catalog.version })).status).toBe('completed');
 expect(f.store.get('1', '2')!.generation).toBe(2);
 f.handler.handle({ type: 'receiveMessage', data: {
  fromUser: { uid: '7', name: 'user', userType: 1 },
  message: { id: 'backoff-new-input', roomId: '2', type: 1, roomType: 2, body: { content: 'new human input survives stale backoff' } },
 } });
 await vi.advanceTimersByTimeAsync(5000);
 await vi.advanceTimersByTimeAsync(1000);
 // The obsolete retry must retire AND release the still-valid queue; no further external trigger is sent.
 expect(f.hula.frames.some(frame => frame.type === WSReqType.THINKING_START && frame.data.triggerMsgId === 'backoff-new-input')).toBe(true);
 await waitFor(() => expect(f.sockets[0].sent.filter(frame => frame.method === 'agent')).toHaveLength(7));
 const submitted = f.sockets[0].sent.filter(frame => frame.method === 'agent').map(frame => frame.params.message as string);
 expect(submitted.some(message => message.includes('old backoff retry must not cross reset'))).toBe(false);
 expect(submitted[6]).toContain('new human input survives stale backoff');
 expect(f.store.pendingRuns().map(run => run.generation)).toEqual([2]);
});

it.each(['refused-before-backoff', 'refused-after-backoff', 'completed', 'unknown', 'revoked'] as const)('resumes only unsubmitted anti-loop backoff after scoped refusal: %s', async outcome => {
 const f = await fixture({ debounce: { waitMs: 100, maxWaitMs: 100 }, respondToAi: true });
 const catalog = (await f.command('discover-reset-during-backoff')).catalog!;
 vi.useFakeTimers();
 f.hula.onSend = frame => {
  if (frame.type === WSReqType.THINKING_START) queueMicrotask(() => f.handler.handle({ type: 'thinkingStart', data: {
   fromUid: '1', roomId: '2', triggerMsgId: frame.data.triggerMsgId as string, clientRunId: frame.data.clientRunId as string, thinkingId: `backoff-${frame.data.triggerMsgId}`,
  } }));
 };
 const input = (id: string) => f.handler.handle({ type: 'receiveMessage', data: {
  fromUser: { uid: '8', name: 'peer', userType: 4 },
  message: { id, roomId: '2', type: 1, roomType: 1, body: { content: id, atUidList: ['1'] } },
 } });
 const starts = () => f.hula.frames.filter(frame => frame.type === WSReqType.THINKING_START).map(frame => frame.data.triggerMsgId);
 const calls = () => f.sockets[0].sent.filter(frame => frame.method === 'agent');
 const finish = (index: number) => {
  const request = calls()[index], runId = request.params.idempotencyKey;
  f.sockets[0].emit('message', Buffer.from(JSON.stringify({ type: 'res', id: request.id, ok: true, payload: { status: 'accepted', runId } })));
  f.sockets[0].emit('message', Buffer.from(JSON.stringify({ type: 'event', event: 'agent', payload: { runId, seq: 1, stream: 'lifecycle', ts: Date.now(), data: { phase: 'end' } } })));
 };
 for (let i = 0; i < 6; i++) {
  input(`prime-backoff-${i}`);
  await vi.advanceTimersByTimeAsync(100);
  await waitFor(() => expect(calls()).toHaveLength(i + 1));
  finish(i);
  await waitFor(() => expect(f.store.pendingRuns()).toHaveLength(0));
 }
 input('unsubmitted-before-reset');
 await vi.advanceTimersByTimeAsync(100);
 expect(starts()).toHaveLength(6);
 expect(calls()).toHaveLength(6);
 expect(f.store.pendingRuns()).toHaveLength(0);
 const gate = Promise.withResolvers<void>(), refused = outcome.startsWith('refused');
 f.native.onReset = () => gate.promise;
 f.native.denied = refused || outcome === 'revoked';
 if (outcome === 'unknown') f.native.resetPayload = { ok: true, key: f.canonicalK };
 const reset = f.command('reset-during-backoff', { operation: 'invoke', capabilityId: 'session.reset', catalogVersion: catalog.version });
 try {
  await waitFor(() => expect(f.sockets[0].sent.filter(frame => frame.method === 'sessions.reset')).toHaveLength(1));
  if (outcome === 'revoked') await f.setEpoch('changed-during-backoff');
  if (outcome !== 'refused-before-backoff') await vi.advanceTimersByTimeAsync(5_000);
  expect(starts()).toHaveLength(6);
  expect(calls()).toHaveLength(6);
 } finally { gate.resolve(); }
 expect((await reset).status).toBe(f.native.denied ? 'failed' : outcome);
 await vi.advanceTimersByTimeAsync(5_100);
 expect(starts().slice(6)).toEqual(refused ? ['unsubmitted-before-reset'] : []);
 if (refused) {
  await waitFor(() => expect(calls().slice(6).map(frame => frame.params.message)).toEqual(['[HuLa 群聊]\n[peer(8)]: unsubmitted-before-reset']));
  finish(6);
  await waitFor(() => expect(f.store.pendingRuns()).toHaveLength(0));
 }
 await vi.advanceTimersByTimeAsync(5_100);
 expect(starts()).toHaveLength(refused ? 7 : 6);
 expect(calls()).toHaveLength(refused ? 7 : 6);
});

it('does not replay an unacknowledged native write when reset is refused', async () => {
 const f = await fixture(), catalog = (await f.command('discover-before-ambiguous-write')).catalog!;
 vi.useFakeTimers();
 f.hula.onSend = frame => {
  if (frame.type === WSReqType.THINKING_START) queueMicrotask(() => f.handler.handle({ type: 'thinkingStart', data: {
   fromUid: '1', roomId: '2', triggerMsgId: 'ambiguous-agent', clientRunId: frame.data.clientRunId as string, thinkingId: 'ambiguous-agent-thinking',
  } }));
 };
 f.handler.handle({ type: 'receiveMessage', data: {
  fromUser: { uid: '7', name: 'user', userType: 1 },
  message: { id: 'ambiguous-agent', roomId: '2', type: 1, roomType: 1, body: { content: 'native acknowledgement lost', atUidList: ['1'] } },
 } });
 const calls = () => f.sockets.flatMap(socket => socket.sent.filter(frame => frame.method === 'agent'));
 await waitFor(() => expect(calls()).toHaveLength(1));
 const [oldRun] = f.store.pendingRuns();
 f.native.denied = true;
 expect(await f.command('refuse-reset-after-ambiguous-write', { operation: 'invoke', capabilityId: 'session.reset', catalogVersion: catalog.version })).toMatchObject({ status: 'failed' });
 // The transport saw the write but the bridge received neither acceptance nor terminal evidence.
 f.sockets[0].emit('close', 1006, Buffer.from('lost after write'));
 await waitFor(() => expect(f.store.get('1', '2')?.state).toBe('stop_unconfirmed'));
 await vi.advanceTimersByTimeAsync(10_000);
 expect(f.sockets.length).toBeGreaterThan(1);
 expect(f.hula.frames.filter(frame => frame.type === WSReqType.THINKING_START)).toHaveLength(1);
 expect(calls()).toHaveLength(1);
 expect(f.store.pendingRuns()).toMatchObject([{ runId: oldRun.runId, generation: 1 }]);
});

it.each(['before', 'after'])('fences real cached authorization changes %s native mutation', async when => {
 const f = await fixture(), catalog = (await f.command('discover-epoch')).catalog!;
 if (when === 'before') f.native.onResolve = () => f.setEpoch('revoked');
 else f.native.onReset = () => f.setEpoch('revoked');
 expect((await f.command('reset-epoch', { operation: 'invoke', capabilityId: 'session.reset', catalogVersion: catalog.version })).status).toBe(when === 'before' ? 'failed' : 'unknown');
 expect(f.store.get('1', '2')!.generation).toBe(1);
 expect(f.sockets[0].sent.filter(frame => frame.method === 'sessions.reset')).toHaveLength(when === 'before' ? 0 : 1);
});

it.each(['refused', 'refused-while-active', 'revoked', 'completed', 'unknown'] as const)('resumes pre-admitted ordinary work only after a scoped refusal: %s', async outcome => {
 const f = await fixture({ debounce: { waitMs: 4_000, maxWaitMs: 4_000 } }), catalog = (await f.command('discover-held-queue')).catalog!;
 const gate = Promise.withResolvers<void>();
 const active = outcome === 'refused-while-active', resumes = active || outcome === 'refused';
 const calls = () => f.sockets[0].sent.filter(frame => frame.method === 'agent');
 f.native.onReset = () => gate.promise;
 f.native.denied = resumes || outcome === 'revoked';
 if (outcome === 'unknown') f.native.resetPayload = { ok: true, key: f.canonicalK };
 vi.useFakeTimers();
 f.hula.onSend = frame => {
  if (frame.type === WSReqType.THINKING_START) queueMicrotask(() => f.handler.handle({ type: 'thinkingStart', data: {
   fromUid: '1', roomId: '2', triggerMsgId: frame.data.triggerMsgId as string, clientRunId: frame.data.clientRunId as string, thinkingId: `held-queue-${frame.data.triggerMsgId}`,
  } }));
 };
 let activeRunId: unknown;
 if (active) {
  f.handler.handle({ type: 'receiveMessage', data: {
   fromUser: { uid: '7', name: 'active', userType: 1 },
   message: { id: 'active-before-held-queue', roomId: '2', type: 1, roomType: 1, body: { content: 'active before refusal', atUidList: ['1'] } },
  } });
  await vi.advanceTimersByTimeAsync(4_000);
  await waitFor(() => expect(calls()).toHaveLength(1));
  const request = calls()[0];
  activeRunId = request.params.idempotencyKey;
  f.sockets[0].emit('message', Buffer.from(JSON.stringify({ type: 'res', id: request.id, ok: true, payload: { status: 'accepted', runId: activeRunId } })));
 }
 f.handler.handle({ type: 'receiveMessage', data: {
  fromUser: { uid: '7', name: 'queued', userType: 1 },
  message: { id: 'queued-before-reset', roomId: '2', type: 1, roomType: 1, body: { content: 'already admitted', atUidList: ['1'] } },
 } });
 // Let the group admission continuation run, but not the ordinary debounce timer.
 await vi.advanceTimersByTimeAsync(1);
 const reset = f.command('reset-held-queue', { operation: 'invoke', capabilityId: 'session.reset', catalogVersion: catalog.version });
 try {
  await waitFor(() => expect(f.sockets[0].sent.filter(frame => frame.method === 'sessions.reset')).toHaveLength(1));
  if (active) {
   f.sockets[0].emit('message', Buffer.from(JSON.stringify({ type: 'event', event: 'agent', payload: { runId: activeRunId, seq: 1, stream: 'lifecycle', ts: Date.now(), data: { phase: 'end' } } })));
   await waitFor(() => expect(f.store.pendingRuns()).toHaveLength(0));
  }
  await vi.advanceTimersByTimeAsync(4_000);
  expect(f.hula.frames.filter(frame => frame.type === WSReqType.THINKING_START)).toHaveLength(Number(active));
  expect(calls()).toHaveLength(Number(active));
  if (outcome === 'revoked') await f.setEpoch('revoked');
 } finally { gate.resolve(); }
 expect((await reset).status).toBe(f.native.denied ? 'failed' : outcome);
 await vi.advanceTimersByTimeAsync(4_000);
 const start = f.hula.frames.filter(frame => frame.type === WSReqType.THINKING_START).slice(Number(active));
 expect(start.map(frame => frame.data.triggerMsgId)).toEqual(resumes ? ['queued-before-reset'] : []);
 if (resumes) {
  await waitFor(() => expect(calls().slice(Number(active)).map(frame => frame.params.message)).toEqual(['[HuLa 群聊]\n[queued(7)]: already admitted']));
  const request = calls().at(-1)!, runId = request.params.idempotencyKey;
  f.sockets[0].emit('message', Buffer.from(JSON.stringify({ type: 'res', id: request.id, ok: true, payload: { status: 'accepted', runId } })));
  f.sockets[0].emit('message', Buffer.from(JSON.stringify({ type: 'event', event: 'agent', payload: { runId, seq: 1, stream: 'lifecycle', ts: Date.now(), data: { phase: 'end' } } })));
  await waitFor(() => expect(f.store.pendingRuns()).toHaveLength(0));
 } else expect(calls()).toHaveLength(0);
});

it.each(['refused', 'completed'])('does not queue ordinary input during a held reset that is later %s', async outcome => {
  const f = await fixture(), catalog = (await f.command('discover-held-reset')).catalog!;
  const reset = { operation: 'invoke', capabilityId: 'session.reset', catalogVersion: catalog.version };
  vi.useFakeTimers();
  const gate = Promise.withResolvers<void>();
  f.native.onReset = () => gate.promise;
  f.native.denied = outcome === 'refused';
  const original = f.command('held-reset', reset);
  try {
   await waitFor(() => expect(f.sockets[0].sent.filter(frame => frame.method === 'sessions.reset')).toHaveLength(1));
   expect((await f.command('held-reset', { ...reset, reconcileOnly: true })).status).toBe('unknown');
   expect(f.store.getControl('1', '2', 'held-reset')).toMatchObject({ state: 'submitted' });
   f.handler.handle({ type: 'receiveMessage', data: {
    fromUser: { uid: '7', name: 'user', userType: 1 },
    message: { id: 'blocked-during-reset', roomId: '2', type: 1, roomType: 2, body: { content: 'blocked input must not replay' } },
   } });
   f.handler.handle({ type: 'receiveMessage', data: {
    fromUser: { uid: '9', name: 'group-user', userType: 1 },
    message: { id: 'unmentioned-during-reset', roomId: '2', type: 1, roomType: 1, body: { content: 'unmentioned text must not become later context' } },
   } });
   await waitFor(() => expect(f.notices).toEqual([expect.stringContaining('不会自动重试')]));
  } finally { gate.resolve(); }
  const status = outcome === 'refused' ? 'failed' : 'completed';
  // The fixture's same-ID waiter may see the overlapping query; wait for the journal's actual outcome.
  await original;
  // IM may have stored the read's unknown callback; exact later evidence must be reconcilable.
  await waitFor(() => expect(f.store.getControl('1', '2', 'held-reset')?.receipt).toMatchObject({ status, reconciled: true }));
  expect((await f.command('held-reset', { ...reset, reconcileOnly: true })).status).toBe(status);
  f.hula.onSend = frame => {
   if (frame.type === WSReqType.THINKING_START) queueMicrotask(() => f.handler.handle({ type: 'thinkingStart', data: {
    fromUid: '1', roomId: '2', triggerMsgId: frame.data.triggerMsgId as string, clientRunId: frame.data.clientRunId as string, thinkingId: 'after-held-reset',
   } }));
  };
  await f.setEpoch('epoch-after-held-reset');
  f.handler.handle({ type: 'receiveMessage', data: {
   fromUser: { uid: '8', name: 'next', userType: 1 },
   message: { id: 'fresh-after-reset', roomId: '2', type: 1, roomType: 1, body: { content: 'fresh input', atUidList: ['1'] } },
  } });
  await waitFor(() => expect(f.sockets[0].sent.filter(frame => frame.method === 'agent')).toHaveLength(1));
  const call = f.sockets[0].sent.find(frame => frame.method === 'agent')!, runId = call.params.idempotencyKey;
  expect(call.params.message).toBe('[HuLa 群聊]\n[next(8)]: fresh input');
  f.sockets[0].emit('message', Buffer.from(JSON.stringify({ type: 'res', id: call.id, ok: true, payload: { status: 'accepted', runId } })));
  f.sockets[0].emit('message', Buffer.from(JSON.stringify({ type: 'event', event: 'agent', payload: { runId, seq: 1, stream: 'lifecycle', ts: Date.now(), data: { phase: 'end' } } })));
  await waitFor(() => expect(f.store.pendingRuns()).toHaveLength(0));
  await vi.advanceTimersByTimeAsync(10);
  expect(f.hula.frames.filter(frame => frame.type === WSReqType.THINKING_START).map(frame => frame.data.triggerMsgId)).toEqual(['fresh-after-reset']);
  expect(f.sockets[0].sent.filter(frame => frame.method === 'agent')).toHaveLength(1);
  expect(f.sockets[0].sent.filter(frame => frame.method === 'sessions.reset')).toHaveLength(1);
});

it('does not admit already-signing media into a replacement generation', async () => {
  const signing = Promise.withResolvers<{ url: string }>();
  const signDownload = vi.fn(() => signing.promise);
  const f = await fixture({ signDownload }), catalog = (await f.command('discover-before-media-reset')).catalog!;
  f.handler.handle({ type: 'receiveMessage', data: {
   fromUser: { uid: '7', name: 'user', userType: 1 },
   message: { id: 'media-before-reset', roomId: '2', type: 4, roomType: 2, body: { fileName: 'fixture.txt' } },
  } });
  try {
   await waitFor(() => expect(signDownload).toHaveBeenCalledTimes(1));
   expect(await f.command('reset-while-signing', { operation: 'invoke', capabilityId: 'session.reset', catalogVersion: catalog.version })).toMatchObject({ status: 'completed', effect: { generation: '2' } });
  } finally { signing.resolve({ url: 'https://fixture.invalid/signed' }); }
  await waitFor(() => expect(f.notices).toEqual([expect.stringContaining('本条媒体消息未执行')]));
  expect(f.hula.frames.some(frame => frame.type === WSReqType.THINKING_START)).toBe(false);
  expect(f.sockets[0].sent.some(frame => frame.method === 'agent')).toBe(false);
});

it.each(['native-session-old', null])('reconciles the exact late denial after the watchdog without resetting again (old S = %s)', async oldSessionId => {
  const f = await fixture(), catalog = (await f.command('discover-late-denial')).catalog!;
  const reset = { operation: 'invoke', capabilityId: 'session.reset', catalogVersion: catalog.version };
  f.native.sessionId = oldSessionId;
  vi.useFakeTimers();
  f.native.denied = true;
  f.native.onResolve = () => new Promise(resolve => setTimeout(resolve, 5000));
  f.native.onReset = () => new Promise(resolve => setTimeout(resolve, 11000));
  const original = f.command('late-reset-denial', reset);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await original).toMatchObject({ status: 'unknown', error: 'native_timeout' });
  expect(f.store.get('1', '2')?.generation).toBe(1);
  await vi.advanceTimersByTimeAsync(1500);
  const denial = await f.command('late-reset-denial', { ...reset, reconcileOnly: true });
  expect(denial).toMatchObject({ status: 'failed', reconciled: true });
  expect(denial.nativeRef).toEqual(oldSessionId ? { sessionId: oldSessionId } : undefined);
  f.native.onResolve = undefined;
  f.native.sessionId = 'native-session-old';
  expect((await f.command('compact-after-late-denial', { ...reset, capabilityId: 'session.compact' })).status).toBe('completed');
  expect(f.sockets[0].sent.filter(frame => frame.method === 'sessions.reset')).toHaveLength(1);
  expect(f.sockets[0].sent.filter(frame => frame.method === 'sessions.compact')).toHaveLength(1);
});

it('preserves native permission denial without retrying or escalating the connection', async () => {
 const f = await fixture(), catalog = (await f.command('discover-native-denial')).catalog!;
 f.native.denied = true;
 expect((await f.command('reset-native-denial', { operation: 'invoke', capabilityId: 'session.reset', catalogVersion: catalog.version })).status).toBe('failed');
 expect((await f.command('compact-after-native-denial', { operation: 'invoke', capabilityId: 'session.compact', catalogVersion: catalog.version })).status).toBe('completed');
 expect(f.sockets[0].sent.filter(frame => frame.method === 'sessions.compact')).toHaveLength(1);
 expect(f.sockets).toHaveLength(1);
 expect(f.sockets[0].sent.filter(frame => frame.method === 'sessions.reset')).toHaveLength(1);
 expect(f.store.get('1', '2')!.generation).toBe(1);
});
