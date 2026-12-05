import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CcHeadlessDriver } from '../agent/cc/headless-driver.js';
import * as inventory from '../agent/cc/model-inventory.js';
import * as preflight from '../agent/cc/native-compact-preflight.js';
import type { AgentCapabilityCatalog, AgentCapabilityInvocation, AgentDriver, NativeTurnEvent } from '../agent/events.js';
import type { HulaApiClient } from '../api/hula-api.js';
import { ConversationStore } from '../capability/conversations.js';
import type { HulaWSClient } from '../server/hula-ws.js';
import { MessageHandler } from './message.js';

// #505: a cached terminal receipt is durable local evidence. Replaying it must
// carry reconciled:true so the server can repair a record that raced to unknown.
const dirs: string[] = [];
const handlers: MessageHandler[] = [];
afterEach(() => {
	for (const handler of handlers.splice(0)) handler.destroy();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Posted = Record<string, unknown>;
type ServerRecord = { status: string; reconciled?: boolean };

/** Source-derived model of AgentCommandService.complete() (46e82ee7:628-647). */
function applyServer(record: ServerRecord, callback: Posted): void {
	const status = String(callback.status);
	if ((callback.phase ?? 'outcome') === 'accepted') {
		if (record.status !== 'unknown') record.status = 'accepted';
		return;
	}
	const uncertain = record.status === 'unknown';
	const reconcile = uncertain && callback.reconciled === true && ['completed', 'failed', 'noop'].includes(status);
	if (!reconcile) return;
	record.status = status;
	record.reconciled = true;
}

const request = (requestId: string, extra: Record<string, unknown> = {}) => ({
	requestId, roomId: '20', aiclawUid: 'u', operation: 'invoke', capabilityId: 'skill:probe', catalogVersion: 'v',
	parameters: {}, context: { roomType: 2, counterpartUid: 'owner', isOwner: true, authorizationEpoch: 'epoch' }, ...extra,
});

function setup(store: ConversationStore, executeCapability: AgentDriver['executeCapability'], home: string, provider: string | AgentDriver = 'opencode', groupRows = true) {
	const posted: Posted[] = [];
	const notices: string[] = [];
	const api = { sendMessage: async (_room: string, body: string) => { notices.push(body); return { msgId: 'notice' }; },
		// This fixture observes command results, not plugin delivery.
		reportAgentCommandResult: vi.fn(async (value: Posted) => { if (value.phase !== 'delivered') posted.push({ ...value }); }),
		listSelfGroupConfigs: async () => groupRows ? [{ roomId: '20', authorizationEpoch: 'epoch', approved: 1, mentionRequired: 1 }] : [],
	} as unknown as HulaApiClient;
	const driver = typeof provider === 'string' ? { type: provider, executeCapability } as unknown as AgentDriver : provider;
	let handler!: MessageHandler;
	const send = vi.fn((type: number, data: Record<string, unknown>) => {
		if (type === 20) queueMicrotask(() => handler.handle({ type: 'thinkingStart', data: { ...data, fromUid: 'u', thinkingId: `thinking-${data.clientRunId}` } }));
	});
	const socket: { send: typeof send; isConnected: boolean; openConnectionAttempt?: number } = { send, isConnected: true, openConnectionAttempt: 1 };
	handler = new MessageHandler(socket as unknown as HulaWSClient, driver, 'u', api, undefined, () => {}, () => store, home);
	handlers.push(handler);
	return { handler, posted, notices, send, socket };
}

const complete = vi.fn(async ({ execution: e }: AgentCapabilityInvocation) => {
	await e!.submitted({ sessionId: 'native', inputId: 'input' });
	await e!.emit({ type: 'receipt', receipt: { status: 'accepted', phase: 'accepted', generation: '1', nativeRef: { sessionId: 'native', inputId: 'input' } } });
	const turn: NativeTurnEvent = { eventId: 'bound', conversationId: e!.conversation.id, generation: 1,
		nativeRef: { sessionId: 'native', inputId: 'input', messageId: 'assistant', parentId: 'input' }, requestIds: ['A'], relation: 'new', phase: 'bound' };
	await e!.bindTurn(turn);
	await e!.emit({ type: 'turn', turn: { ...turn, eventId: 'done', phase: 'completed' } });
	return { status: 'completed' as const, generation: '1', nativeRef: turn.nativeRef };
});

const waitForReports = async (posted: Posted[], count: number) => {
	await vi.waitFor(() => { if (posted.length < count) throw new Error('waiting for reports'); });
};

describe('command reconcile evidence', () => {
	it.each(['ACK after watchdog', 'ACK before driver error'])('keeps exact Codex compact submission proof: %s', async (ordering) => {
		const home = mkdtempSync(join(tmpdir(), 'codex-compact-watchdog-')); dirs.push(home);
		const store = new ConversationStore({ home, serverNamespace: 'test', activeUids: new Set(['u']), activeProviders: new Map([['u', 'codex' as const]]) });
		store.getOrCreate('u', '20', 'codex');
		const entered = Promise.withResolvers<void>(), ack = Promise.withResolvers<void>(), emitted = Promise.withResolvers<void>();
		const nativeRef = { sessionId: 'native-thread' }, marker = 'native_compact_submitted_outcome_unconfirmed';
		const execute = vi.fn(async ({ execution, recovery }: AgentCapabilityInvocation) => {
			if (recovery) return recovery.receipt!;
			await execution!.saveRecovery({ version: 1, value: { provider: 'codex', kind: 'compact', requestId: 'compact-proof', nativeRef } });
			await execution!.submitted(nativeRef); entered.resolve();
			await ack.promise;
			await execution!.emit({ type: 'receipt', receipt: { status: 'accepted', phase: 'accepted', generation: '1', nativeRef } });
			emitted.resolve();
			throw new Error('fixture lost observation during cleanup');
		});
		const { handler, posted } = setup(store, execute, home, 'codex');
		const data = request('compact-proof', { capabilityId: 'session.compact', context: { roomType: 2, counterpartUid: 'owner', isOwner: true, authorizationEpoch: 'f287c6e86faa447e0e0e51c09a54638a' } });
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			handler.handle({ type: 'agentCommand', data });
			await entered.promise;
			if (ordering === 'ACK after watchdog') {
				await vi.advanceTimersByTimeAsync(15_000);
				expect(posted).toContainEqual(expect.objectContaining({ status: 'unknown', error: 'native_timeout' }));
			}
			ack.resolve(); await emitted.promise;
			await vi.advanceTimersByTimeAsync(0);
			const proof = { status: 'unknown', phase: 'outcome', error: marker, generation: '1', nativeRef, framework: 'codex' };
			expect(store.getControl('u', '20', 'compact-proof')?.receipt).toMatchObject(proof);
			const count = posted.length;
			handler.handle({ type: 'agentCommand', data: { ...data, reconcileOnly: true } });
			await vi.advanceTimersByTimeAsync(0);
			expect(posted.slice(count)).toContainEqual(expect.objectContaining({ requestId: 'compact-proof', ...proof }));
			expect(execute.mock.calls.filter(([input]) => input.execution)).toHaveLength(1);
		} finally { ack.resolve(); vi.useRealTimers(); }
	});
	it.each([false, true])('does not replace the result of an in-flight control (ACK=%s)', async (ack) => {
		const home = mkdtempSync(join(tmpdir(), 'live-control-')); dirs.push(home);
		const store = new ConversationStore({ home, serverNamespace: 'test', activeUids: new Set(['u']), activeProviders: new Map([['u', 'opencode' as const]]) });
		let markSubmitted!: () => void;
		const submitted = new Promise<void>(resolve => { markSubmitted = resolve; });
		let finish!: () => void;
		const nativeResult = new Promise<void>(resolve => { finish = resolve; });
		const nativeRef = { sessionId: 'native', messageId: 'compact-message' };
		const effect = { kind: 'compact' as const, controlId: 'boundary', summaryId: 'summary', summary: true };
		const execute = vi.fn(async ({ execution }: AgentCapabilityInvocation) => {
			if (!execution) return { status: 'unknown' as const, nativeRef };
			await execution.submitted(nativeRef);
			if (ack) await execution.emit({ type: 'receipt', receipt: { status: 'accepted', phase: 'accepted', generation: '1', nativeRef } });
			markSubmitted();
			await nativeResult;
			return { status: 'completed' as const, generation: '1', nativeRef, effect };
		});
		const { handler, posted } = setup(store, execute, home);
		const data = request('compact', { capabilityId: 'session.compact' });
		handler.handle({ type: 'agentCommand', data });
		try {
			await submitted;
			handler.handle({ type: 'agentCommand', data: { ...data, reconcileOnly: true } });
			await new Promise<void>(resolve => setImmediate(resolve));
			expect(posted.map(value => value.status)).toEqual(ack ? ['accepted'] : []);
			expect(store.getControl('u', '20', 'compact')?.receipt?.status).toBe(ack ? 'accepted' : undefined);
			expect(execute).toHaveBeenCalledOnce();
		} finally { finish(); }
		await vi.waitFor(() => expect(posted).toContainEqual(expect.objectContaining({ status: 'completed' })));
		expect(store.getControl('u', '20', 'compact')?.receipt?.status).toBe('completed');
		handler.handle({ type: 'agentCommand', data: { ...data, reconcileOnly: true } });
		await vi.waitFor(() => expect(posted).toContainEqual(expect.objectContaining({ requestId: 'compact', status: 'completed', generation: '1', nativeRef, effect, reconciled: true })));
		expect(execute).toHaveBeenCalledOnce();
	});
	it('lists and acknowledges an observed Claude skill in the original nonowner DM but blocks compact', async () => {
		const home = mkdtempSync(join(tmpdir(), 'cc-skill-dm-')); dirs.push(home);
		const store = new ConversationStore({ home, serverNamespace: 'test', activeUids: new Set(['u']), activeProviders: new Map([['u', 'cc' as const]]) });
		const sessionId = '350134b9-5bf9-49ab-b755-1868c400019b';
		const workspace = join(home, 'u', 'dm', 'friend');
		const bound = store.registerNative('cc', sessionId, 'u', '20', { sessionId, workspace });
		store.saveControlNativeState('u', '20', bound.generation, 'cc', { sessionId, workspace, skillObservation: { runtimeVersion: '2.1.195', names: ['project:example'] } });
		const readInventory = vi.spyOn(inventory, 'readCcModelInventory').mockResolvedValue([{ value: 'example', displayName: 'Example' }]);
		const prepareCompact = vi.spyOn(preflight, 'prepareCcNativeCompact').mockResolvedValue(undefined);
		const spawn = vi.fn(() => { throw new Error('unexpected Claude spawn'); });
		const driver = new CcHeadlessDriver({ workspaceBase: home, brokerPort: 0, registerHook: () => () => {}, spawn });
		const { handler, posted, send, socket } = setup(store, undefined, home, driver, false);
		const context = { roomType: 2, counterpartUid: 'friend', isOwner: false, authorizationEpoch: 'f287c6e86faa447e0e0e51c09a54638a' };
		try {
			handler.handle({ type: 'agentCommand', data: request('discover-skills', { operation: 'discover', capabilityId: undefined, context }) });
			await waitForReports(posted, 1);
			const catalog = posted[0].catalog as AgentCapabilityCatalog;
			expect(catalog.capabilities).toContainEqual(expect.objectContaining({ id: 'skill:project:example', executable: false, reason: 'submission_only' }));
			expect(catalog.capabilities).not.toContainEqual(expect.objectContaining({ id: 'session.compact' }));

			const invoke = { context, capabilityId: 'skill:project:example', catalogVersion: catalog.version, parameters: { arguments: '  original\narguments  ' } };
			handler.handle({ type: 'agentCommand', data: request('invoke-skill', invoke) });
			await vi.waitFor(() => expect(posted).toContainEqual(expect.objectContaining({ requestId: 'invoke-skill', status: 'noop', text: '插件已收到技能指令，未执行。' })));
			handler.handle({ type: 'agentCommand', data: request('other-peer-skill', { ...invoke, context: { ...context, counterpartUid: 'other' } }) });
			await vi.waitFor(() => expect(posted).toContainEqual(expect.objectContaining({ requestId: 'other-peer-skill', status: 'failed', error: 'catalog_stale' })));
			handler.handle({ type: 'agentCommand', data: request('invoke-compact', { context, capabilityId: 'session.compact', catalogVersion: catalog.version }) });
			await vi.waitFor(() => expect(posted).toContainEqual(expect.objectContaining({ requestId: 'invoke-compact', status: 'failed', error: 'authorization_changed' })));
			socket.openConnectionAttempt = undefined;
			handler.handle({ type: 'agentCommand', data: request('late-discovery', { operation: 'discover', capabilityId: undefined, context }) });
			await new Promise<void>(resolve => setImmediate(resolve));
			expect(posted.some(value => value.requestId === 'late-discovery')).toBe(false);
			expect(readInventory).toHaveBeenCalledOnce();
			expect(prepareCompact).not.toHaveBeenCalled();
			expect(spawn).not.toHaveBeenCalled();
			expect(send).not.toHaveBeenCalled();
		} finally {
			prepareCompact.mockRestore();
			readInventory.mockRestore();
		}
	});
	it('does not submit Claude compact under an envelope from a replaced IM connection', async () => {
		const home = mkdtempSync(join(tmpdir(), 'cc-compact-reconnect-')); dirs.push(home);
		const sessionId = '350134b9-5bf9-49ab-b755-1868c400019b';
		const store = new ConversationStore({ home, serverNamespace: 'test', activeUids: new Set(['u']), activeProviders: new Map([['u', 'cc' as const]]) });
		store.registerNative('cc', sessionId, 'u', '20', { sessionId, workspace: home });
		const execute = vi.fn(async ({ execution }: AgentCapabilityInvocation) => {
			socket.openConnectionAttempt = 2;
			// A replaced connection has not made the cached group epoch authoritative again.
			execution!.reserveCcCompact!(sessionId, '94f1a809-4687-4f8f-8a80-0dc54fd7276c');
			return { status: 'accepted' as const };
		});
		const { handler, posted, socket } = setup(store, execute, home, 'cc');
		await handler.prewarmGroupConfigs();
		handler.handle({ type: 'agentCommand', data: request('disconnected-compact', { capabilityId: 'session.compact',
			context: { roomType: 1, account: 'test-group', expectedGeneration: '1', authorizationEpoch: 'epoch' } }) });
		await waitForReports(posted, 1);
		expect(execute).toHaveBeenCalledOnce();
		expect(posted[0]).not.toMatchObject({ status: 'accepted' });
		expect(store.getControl('u', '20', 'disconnected-compact')?.ccCompactInputId).toBeUndefined();
	});
	it('reserves only the authorized original Claude session and fences competing input until closure', async () => {
		const home = mkdtempSync(join(tmpdir(), 'cc-compact-command-')); dirs.push(home);
		const sessionId = '350134b9-5bf9-49ab-b755-1868c400019b';
		const inputId = '94f1a809-4687-4f8f-8a80-0dc54fd7276c';
		const store = new ConversationStore({ home, serverNamespace: 'test', activeUids: new Set(['u']), activeProviders: new Map([['u', 'cc' as const]]) });
		store.getOrCreate('u', '20');
		store.registerNative('cc', sessionId, 'u', '20', { sessionId, workspace: home });
		let submitCompetingInput!: () => void;
		const execute = vi.fn(async ({ execution }: AgentCapabilityInvocation) => {
			const release = execution!.reserveCcCompact!(sessionId, inputId);
			expect(() => store.beginRun('u', '20', 'competing-input')).toThrow('CC_COMPACT_FENCED');
			expect(store.getControl('u', '20', execution!.requestId)).toMatchObject({
				state: 'submitted', ccCompactInputId: inputId, nativeRef: { sessionId },
			});
			submitCompetingInput();
			release();
			return { status: 'completed' as const, nativeRef: { sessionId }, effect: { kind: 'compact' as const, controlId: 'boundary', summaryId: 'summary', summary: true } };
		});
		const { handler, posted, notices, send } = setup(store, execute, home, 'cc');
		submitCompetingInput = () => {
			handler.handle({ type: 'receiveMessage', data: {
				fromUser: { uid: 'other-agent', userType: 4 },
				message: { id: 'ignored-during-compact', roomId: '20', roomType: 1, type: 1, body: { content: 'ignore AI', atUidList: ['u'] } },
			} });
			handler.handle({ type: 'receiveMessage', data: {
				fromUser: { uid: 'member', userType: 1 },
				message: { id: 'unmentioned-during-compact', roomId: '20', roomType: 1, type: 1, body: { content: 'ordinary group context' } },
			} });
			expect(notices).toEqual([]);
			handler.handle({ type: 'receiveMessage', data: {
				fromUser: { uid: 'owner', name: 'Owner', userType: 1 },
				message: { id: 'during-compact', roomId: '20', roomType: 1, type: 1, body: { content: 'do not queue', atUidList: ['u'] } },
			} });
		};
		await handler.prewarmGroupConfigs();
		const context = { roomType: 1, account: 'test-group', expectedGeneration: '1' };
		handler.handle({ type: 'agentCommand', data: request('stale-compact', { capabilityId: 'session.compact', context: { ...context, authorizationEpoch: 'stale' } }) });
		await waitForReports(posted, 1);
		expect(posted[0]).toMatchObject({ status: 'failed', error: 'authorization_changed' });
		expect(execute).not.toHaveBeenCalled();
		handler.handle({ type: 'agentCommand', data: request('valid-compact', { capabilityId: 'session.compact', context: { ...context, authorizationEpoch: 'epoch' } }) });
		await vi.waitFor(() => expect(posted.find(value => value.requestId === 'valid-compact')).toMatchObject({ status: 'completed' }));
		expect(execute).toHaveBeenCalledOnce();
		expect(store.getControl('u', '20', 'valid-compact')).toMatchObject({ state: 'settled', ccCompactInputId: inputId });
		expect(store.getControl('u', '20', 'valid-compact')?.ccCompactFence).toBeUndefined();
		expect(notices).toEqual([expect.stringContaining('不会自动重试')]);
		expect(send.mock.calls.some(([type]) => type === 20)).toBe(false);
	});
	it('reconciles a confirmed Claude Clear on its original request after the generation advances', async () => {
		const home = mkdtempSync(join(tmpdir(), 'cc-clear-command-')); dirs.push(home);
		const sessionId = '350134b9-5bf9-49ab-b755-1868c400019b', inputId = '94f1a809-4687-4f8f-8a80-0dc54fd7276c';
		const next = 'c940a8cd-66dc-4538-9158-585dd681c274', workspace = join(home, 'u', 'owner');
		const store = new ConversationStore({ home, serverNamespace: 'test', activeUids: new Set(['u']), activeProviders: new Map([['u', 'cc' as const]]) });
		store.registerNative('cc', sessionId, 'u', '20', { sessionId, workspace });
		const execute = vi.fn(async ({ execution }: AgentCapabilityInvocation) => {
			execution!.reserveCcCompact!(sessionId, inputId);
			return execution!.completeCcClear!(inputId, next);
		});
		const { handler, posted, send } = setup(store, execute, home, 'cc', false);
		const context = { roomType: 2, counterpartUid: 'owner', isOwner: true, expectedGeneration: '1', authorizationEpoch: 'f287c6e86faa447e0e0e51c09a54638a' };
		const data = request('clear', { capabilityId: 'session.reset', context });
		handler.handle({ type: 'agentCommand', data: { ...data, requestId: 'nonowner-clear', context: { ...context, isOwner: false } } });
		await waitForReports(posted, 1);
		expect(posted[0]).toMatchObject({ status: 'failed', error: 'authorization_changed' });
		expect(execute).not.toHaveBeenCalled();
		handler.handle({ type: 'agentCommand', data });
		await vi.waitFor(() => expect(posted).toContainEqual(expect.objectContaining({ requestId: 'clear', status: 'completed',
			generation: '1', nativeRef: { sessionId }, effect: { kind: 'reset', sessionId: next, generation: '2' } })));
		handler.handle({ type: 'agentCommand', data: { ...data, reconcileOnly: true } });
		await vi.waitFor(() => expect(posted).toContainEqual(expect.objectContaining({ requestId: 'clear', status: 'completed', reconciled: true })));
		expect(execute).toHaveBeenCalledOnce();
		expect(store.getNative('cc', 'u', '20')).toEqual({ sessionId: next, workspace });
		expect(send.mock.calls.some(([type]) => type === 20)).toBe(false);
	});
	it('does not rediscover native session controls across an unresolved Clear fence', async () => {
		const home = mkdtempSync(join(tmpdir(), 'cc-clear-discover-')); dirs.push(home);
		const sessionId = '350134b9-5bf9-49ab-b755-1868c400019b';
		const workspace = join(home, 'u', 'owner');
		const store = new ConversationStore({ home, serverNamespace: 'test', activeUids: new Set(['u']), activeProviders: new Map([['u', 'cc' as const]]) });
		const context = { roomType: 2, counterpartUid: 'owner', isOwner: true, authorizationEpoch: 'f287c6e86faa447e0e0e51c09a54638a' };
		store.registerNative('cc', sessionId, 'u', '20', { sessionId, workspace });
		store.prepareControl('u', '20', 'original-clear', 'original-fingerprint', context.authorizationEpoch);
		store.submitCcCompact('u', '20', 'original-clear', sessionId, '94f1a809-4687-4f8f-8a80-0dc54fd7276c');
		const readInventory = vi.spyOn(inventory, 'readCcModelInventory').mockResolvedValue([{ value: 'example', displayName: 'Example' }]);
		const prepareNative = vi.spyOn(preflight, 'prepareCcNativeCompact').mockResolvedValue(undefined);
		const driver = new CcHeadlessDriver({ workspaceBase: home, brokerPort: 0, registerHook: () => () => {} });
		const { handler, posted } = setup(store, undefined, home, driver, false);
		try {
			handler.handle({ type: 'agentCommand', data: request('after-clear', { operation: 'discover', capabilityId: undefined, context }) });
			await waitForReports(posted, 1);
			const catalog = posted[0].catalog as AgentCapabilityCatalog;
			expect(catalog.capabilities.map(item => item.id)).toEqual(['model.list']);
			expect(prepareNative).not.toHaveBeenCalled();
			expect(store.getControl('u', '20', 'original-clear')?.ccCompactFence).toBeDefined();
		} finally { prepareNative.mockRestore(); readInventory.mockRestore(); }
	});
	it('recovers the original Claude compact input privately without resubmitting it', async () => {
		const home = mkdtempSync(join(tmpdir(), 'cc-compact-recovery-')); dirs.push(home);
		const sessionId = '350134b9-5bf9-49ab-b755-1868c400019b', inputId = '94f1a809-4687-4f8f-8a80-0dc54fd7276c';
		const store = new ConversationStore({ home, serverNamespace: 'test', activeUids: new Set(['u']), activeProviders: new Map([['u', 'cc' as const]]) });
		store.registerNative('cc', sessionId, 'u', '20', { sessionId, workspace: home });
		const nativeSubmit = vi.fn();
		let releaseOriginal!: () => void;
		const execute = vi.fn(async ({ execution }: AgentCapabilityInvocation) => {
			if (execution) {
				releaseOriginal = execution.reserveCcCompact!(sessionId, inputId);
				nativeSubmit();
			}
			return { status: 'unknown' as const };
		});
		const { handler, posted } = setup(store, execute, home, 'cc', false);
		await handler.prewarmGroupConfigs();
		const data = request('uncertain-compact', { capabilityId: 'session.compact', context: {
			roomType: 2, counterpartUid: 'owner', isOwner: true, authorizationEpoch: 'f287c6e86faa447e0e0e51c09a54638a',
		} });
		handler.handle({ type: 'agentCommand', data: { ...data, requestId: 'nonowner-compact', context: { ...data.context, isOwner: false } } });
		await waitForReports(posted, 1);
		expect(posted[0]).toMatchObject({ requestId: 'nonowner-compact', status: 'failed', error: 'authorization_changed' });
		handler.handle({ type: 'agentCommand', data: { ...data, requestId: 'wrong-epoch-format', context: { ...data.context, authorizationEpoch: 'a'.repeat(64) } } });
		await waitForReports(posted, 2);
		expect(posted[1]).toMatchObject({ requestId: 'wrong-epoch-format', status: 'failed', error: 'authorization_changed' });
		expect(execute).not.toHaveBeenCalled();
		handler.handle({ type: 'agentCommand', data });
		await waitForReports(posted, 3);
		expect(execute).toHaveBeenCalledOnce();
		handler.handle({ type: 'agentCommand', data: { ...data, reconcileOnly: true } });
		await waitForReports(posted, 4);
		expect(execute).toHaveBeenCalledTimes(2);
		expect(execute.mock.calls[1][0]).toMatchObject({ recovery: { generation: 1, nativeRef: { sessionId }, ccCompactInputId: inputId } });
		expect(execute.mock.calls[1][0].execution).toBeUndefined();
		expect(nativeSubmit).toHaveBeenCalledOnce();
		expect(posted.every(value => !JSON.stringify(value).includes(inputId))).toBe(true);
		expect(() => store.beginRun('u', '20', 'still-unconfirmed')).toThrow('CC_COMPACT_FENCED');

		// Simulate independent containment proof (closure is not completion), then a later generation.
		releaseOriginal();
		const newSessionId = 'c940a8cd-66dc-4538-9158-585dd681c274';
		store.replaceNativeSession('u', '20', 1, 'cc', newSessionId, { sessionId: newSessionId, workspace: home });
		handler.handle({ type: 'agentCommand', data: { ...data, reconcileOnly: true } });
		await vi.waitFor(() => expect(posted).toContainEqual(expect.objectContaining({
			requestId: data.requestId, status: 'unknown', phase: 'outcome', error: 'authorization_changed', generation: '1', nativeRef: { sessionId },
		})));
		expect(execute).toHaveBeenCalledTimes(2);
	});
	it('replays a cached completed receipt with reconciled:true so unknown can be repaired', async () => {
		const home = mkdtempSync(join(tmpdir(), 'c1diag-replay-')); dirs.push(home);
		const store = new ConversationStore({ home, serverNamespace: 'test', activeUids: new Set(['u']), activeProviders: new Map([['u', 'opencode' as const]]) });
		const execute = vi.fn(complete);
		const { handler, posted } = setup(store, execute, home);
		handler.handle({ type: 'agentCommand', data: request('A') });
		await waitForReports(posted, 2);
		const outcome = posted.find((value) => value.status === 'completed');
		expect(outcome).toMatchObject({ generation: '1' });
		expect(outcome).not.toHaveProperty('reconciled');
		expect(store.getControl('u', '20', 'A')?.receipt?.status).toBe('completed');

		const server: ServerRecord = { status: 'unknown' };
		applyServer(server, posted[0]);
		applyServer(server, outcome!);
		expect(server.status).toBe('unknown');

		handler.handle({ type: 'agentCommand', data: request('A', { reconcileOnly: true }) });
		await vi.waitFor(() => { if (!posted.some((value) => value.reconciled === true)) throw new Error('waiting for replayed evidence'); });
		const replay = posted.find((value) => value.reconciled === true)!;
		expect(replay).toMatchObject({ status: 'completed', generation: '1', reconciled: true });
		applyServer(server, replay);
		expect(server).toEqual({ status: 'completed', reconciled: true });
		expect(execute).toHaveBeenCalledOnce();
	});

	it('keeps the durable-unknown recovery path and its explicit evidence working', async () => {
		const home = mkdtempSync(join(tmpdir(), 'c1diag-recover-')); dirs.push(home);
		const store = new ConversationStore({ home, serverNamespace: 'test', activeUids: new Set(['u']), activeProviders: new Map([['u', 'opencode' as const]]) });
		const first = vi.fn(async ({ execution: e }: AgentCapabilityInvocation) => {
			await e!.submitted({ sessionId: 'native', inputId: 'input' });
			return { status: 'unknown' as const, generation: '1', nativeRef: { sessionId: 'native', inputId: 'input' } };
		});
		const recovery = vi.fn(async () => ({ status: 'completed' as const, generation: '1', reconciled: true,
			nativeRef: { sessionId: 'native', inputId: 'input', messageId: 'assistant', parentId: 'input' } }));
		const executeCapability = vi.fn(async (input: AgentCapabilityInvocation) => input.recovery ? recovery() : first(input));
		const { handler, posted } = setup(store, executeCapability, home);
		handler.handle({ type: 'agentCommand', data: request('B') });
		await waitForReports(posted, 1);
		expect(posted[0]).toMatchObject({ status: 'unknown' });

		handler.handle({ type: 'agentCommand', data: request('B', { reconcileOnly: true }) });
		await vi.waitFor(() => { if (!posted.some((value) => value.reconciled === true)) throw new Error('waiting for recovered evidence'); });
		const replay = posted.find((value) => value.reconciled === true);
		expect(replay).toMatchObject({ status: 'completed', reconciled: true });
		expect(recovery).toHaveBeenCalledOnce();
		expect(first).toHaveBeenCalledOnce();
	});

	it('does not replay terminal evidence for a mismatched request epoch', async () => {
		const home = mkdtempSync(join(tmpdir(), 'c1diag-epoch-')); dirs.push(home);
		const store = new ConversationStore({ home, serverNamespace: 'test', activeUids: new Set(['u']), activeProviders: new Map([['u', 'opencode' as const]]) });
		const execute = vi.fn(complete);
		const { handler, posted } = setup(store, execute, home);
		handler.handle({ type: 'agentCommand', data: request('E') });
		await vi.waitFor(() => { if (!posted.some((value) => value.status === 'completed')) throw new Error('waiting for live completion'); });
		handler.handle({ type: 'agentCommand', data: { ...request('E', { reconcileOnly: true }),
			context: { roomType: 2, counterpartUid: 'owner', isOwner: true, authorizationEpoch: 'other' } } });
		await vi.waitFor(() => { if (!posted.some((value) => value.error === 'native_request_failed')) throw new Error('waiting for mismatch rejection'); });
		const rejected = posted.find((value) => value.error === 'native_request_failed');
		expect(rejected).toMatchObject({ status: 'unknown', error: 'native_request_failed' });
		expect(posted.some((value) => value.reconciled === true)).toBe(false);
		expect(execute).toHaveBeenCalledOnce();
	});

	it('does not create or execute when the journal is missing', async () => {
		const home = mkdtempSync(join(tmpdir(), 'c1diag-missing-')); dirs.push(home);
		const store = new ConversationStore({ home, serverNamespace: 'test', activeUids: new Set(['u']), activeProviders: new Map([['u', 'opencode' as const]]) });
		const executeCapability = vi.fn(async () => ({ status: 'completed' as const }));
		const { handler, posted } = setup(store, executeCapability, home);
		handler.handle({ type: 'agentCommand', data: request('C', { reconcileOnly: true }) });
		await waitForReports(posted, 1);
		expect(posted[0]).toMatchObject({ status: 'unknown', error: 'native_request_failed' });
		expect(executeCapability).not.toHaveBeenCalled();
		expect(store.get('u', '20')).toBeUndefined();
	});

	it('replays a trusted terminal journal after a pure reset without touching the new generation', async () => {
		const home = mkdtempSync(join(tmpdir(), 'c1diag-reset-')); dirs.push(home);
		const store = new ConversationStore({ home, serverNamespace: 'test', activeUids: new Set(['u']), activeProviders: new Map([['u', 'opencode' as const]]) });
		store.getOrCreate('u', '20');
		const execute = vi.fn(complete);
		const { handler, posted } = setup(store, execute, home);
		const data = request('R', { context: { roomType: 2, counterpartUid: 'owner', isOwner: true, authorizationEpoch: 'epoch', expectedGeneration: '1' } });
		handler.handle({ type: 'agentCommand', data });
		await waitForReports(posted, 2);
		const server: ServerRecord = { status: 'unknown' };
		applyServer(server, posted[0]);
		applyServer(server, posted.find((value) => value.status === 'completed')!);
		expect(server.status).toBe('unknown');

		store.reset('u', '20');
		const reset = store.get('u', '20')!;
		expect(reset.generation).toBe(2);
		const nativeState = JSON.stringify(reset.nativeState);

		handler.handle({ type: 'agentCommand', data: { ...data, reconcileOnly: true } });
		await vi.waitFor(() => { if (!posted.some((value) => value.reconciled === true)) throw new Error('waiting for replayed terminal evidence'); });
		const replay = posted.find((value) => value.reconciled === true)!;
		expect(replay).toMatchObject({ status: 'completed', generation: '1', reconciled: true });
		applyServer(server, replay);
		expect(server).toEqual({ status: 'completed', reconciled: true });
		expect(execute).toHaveBeenCalledOnce();
		const after = store.get('u', '20')!;
		expect(after.generation).toBe(2);
		expect(JSON.stringify(after.nativeState)).toBe(nativeState);
	});

	it('keeps the execution fence for a pending old-generation journal', async () => {
		const home = mkdtempSync(join(tmpdir(), 'c1diag-pending-')); dirs.push(home);
		const store = new ConversationStore({ home, serverNamespace: 'test', activeUids: new Set(['u']), activeProviders: new Map([['u', 'opencode' as const]]) });
		store.getOrCreate('u', '20');
		const execute = vi.fn(() => new Promise<never>(() => {}));
		const { handler, posted } = setup(store, execute, home);
		const data = request('P', { context: { roomType: 2, counterpartUid: 'owner', isOwner: true, authorizationEpoch: 'epoch', expectedGeneration: '1' } });
		void handler.handle({ type: 'agentCommand', data });
		await vi.waitFor(() => { if (!store.getControl('u', '20', 'P')) throw new Error('waiting for journal'); });

		store.reset('u', '20');
		void handler.handle({ type: 'agentCommand', data: { ...data, reconcileOnly: true } });
		await vi.waitFor(() => { if (!posted.some((value) => value.status === 'failed' && value.error === 'authorization_changed')) throw new Error('waiting for execution-fence rejection'); });
		expect(posted.some((value) => value.reconciled === true)).toBe(false);
		expect(execute).toHaveBeenCalledOnce();
		expect(store.get('u', '20')!.generation).toBe(2);
	});
});
