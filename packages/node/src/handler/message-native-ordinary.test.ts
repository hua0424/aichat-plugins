import { expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentDriver, NativeTurnEvent } from '../agent/events.js';
import type { HulaApiClient } from '../api/hula-api.js';
import { codexTurnBindingProof } from '../agent/codex/turn-binding-proof.js';
import { ConversationStore } from '../capability/conversations.js';
import type { HulaWSClient } from '../server/hula-ws.js';
import { WSReqType } from '../stream/protocol.js';
import { MessageHandler } from './message.js';

it.each(['group', 'owner DM', 'friend DM'])('binds %s ordinary input to the original IM message; only its matching scope can steer', async kind => {
	const dm = kind !== 'group';
	const home = mkdtempSync(join(tmpdir(), 'ordinary-start-'));
	const store = new ConversationStore({ home, serverNamespace: 'test', activeUids: new Set(['bot']), activeProviders: new Map([['bot', 'codex']]) });
	const starts: Record<string, unknown>[] = [], leases: { runId: string; thinkingId: string; relation?: string }[] = [];
	const submissions: string[] = [], disposed = vi.fn();
	let epoch = 'epoch', terminal!: () => Promise<void>;
	const send = (type: number, data: Record<string, unknown>) => { if (type === WSReqType.THINKING_START) starts.push(data); };
	const createNativeInput: NonNullable<AgentDriver['createNativeInput']> = ({ execution: e, message }) => ({
		events: { async *[Symbol.asyncIterator]() {
			expect(message).not.toContain('missing-role');
			const first = !submissions.length;
			const nativeRef = { sessionId: 'thread', turnId: 'turn', inputId: e.requestId };
			if (first) await e.conversation.registerNative('thread', { version: 1, value: { threadId: 'thread', nativeControls: true } });
			const submission = { requestId: `${e.requestId}:turn`, threadId: 'thread', ...(first ? { method: 'turn/start' } : { method: 'turn/steer', expectedTurnId: 'turn' }) };
			const recovery = { provider: 'codex', runId: e.requestId, submission };
			await e.saveRecovery({ version: 1, value: recovery });
			await e.submitted({ sessionId: 'thread' });
			submissions.push(submission.method);
			await e.saveRecovery({ version: 1, value: { ...recovery, nativeRef, inputProof: { itemId: e.requestId, turnId: 'turn' }, origin: { submissionId: 'turn', startedTurnId: 'turn' } } });
			const turn: NativeTurnEvent = { conversationId: e.conversation.id, generation: e.conversation.generation, eventId: e.requestId, requestIds: [e.requestId], nativeRef, relation: first ? 'new' : 'attached', phase: 'bound' };
			leases.push(await e.bindTurn(turn));
			if (first) terminal = () => e.emit({ type: 'turn', turn: { ...turn, phase: 'completed' } });
		} }, cancel: async () => ({ status: 'unsupported' }), dispose: async () => { disposed(); },
	});
	const handler = new MessageHandler({ isConnected: true, openConnectionAttempt: 1, send } as unknown as HulaWSClient, { type: 'codex', createNativeInput, turnBindingProof: codexTurnBindingProof } as AgentDriver, 'bot', {
		listSelfGroupConfigs: async () => dm ? [] : [{ roomId: 'room', approved: 1, authorizationEpoch: epoch }],
	} as unknown as HulaApiClient, { waitMs: 1, maxWaitMs: 1 }, () => {}, () => store, home);
	const receive = (id: string, uid = 'user', authenticated = true) => handler.handle({ type: 'receiveMessage', data: { fromUser: { uid }, message: { id, roomId: 'room', type: 1, roomType: dm ? 2 : 1, ...(dm && authenticated ? { aiclaw: { isOwner: kind === 'owner DM' } } : {}), body: { content: id } } } });
	try {
		await handler.prewarmGroupConfigs();
		if (dm) receive('missing-role', 'user', false);
		receive('90071992547409931');
		await vi.waitFor(() => expect(starts).toHaveLength(1));
		expect(submissions).toEqual(['turn/start']);
		expect(starts[0]).toMatchObject({ triggerMsgId: '90071992547409931' });
		if (dm) expect(starts[0]).not.toHaveProperty('authorizationEpoch');
		else expect(starts[0].authorizationEpoch).toBe('epoch');
		receive('90071992547409932');
		await vi.waitFor(() => expect(submissions).toEqual(['turn/start', 'turn/steer']));
		expect(leases).toEqual([]);
		handler.handle({ type: 'thinkingStart', data: { ...starts[0], thinkingId: 'original' } });
		await vi.waitFor(() => expect(leases).toHaveLength(2));
		expect(leases.map(x => [x.runId, x.thinkingId, x.relation])).toEqual([[starts[0].clientRunId, 'original', 'new'], [starts[0].clientRunId, 'original', 'attached']]);
		epoch = 'reapproved';
		await handler.prewarmGroupConfigs();
		receive('90071992547409933', dm ? 'other' : 'user');
		await vi.waitFor(() => expect(disposed).toHaveBeenCalledTimes(3));
		expect(submissions).toEqual(['turn/start', 'turn/steer']); // No steer into a turn admitted under the old epoch.
		expect(starts).toHaveLength(1);
		await terminal();
	} finally { handler.destroy(); store.close(); rmSync(home, { recursive: true, force: true }); }
});
