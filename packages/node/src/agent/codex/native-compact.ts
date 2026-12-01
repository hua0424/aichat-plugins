import { COMPACT_SUBMITTED_UNCONFIRMED, type AgentCapabilityResult } from '../events.js';
import type { CodexAppServer } from './app-server.js';

export interface CompactProof {
	watch(requestId: string, onTurn: (turnId: string) => void, onUnknown: () => void): () => void;
}
type Evidence = { item?: string; started?: boolean; finished?: boolean; terminal?: string; ambiguous?: boolean };
const record = (v: unknown) => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const id = (v: unknown): v is string => typeof v === 'string' && !!v.length && v.length <= 256;

// Private stdio alone does not stop goal resume or a subagent mailbox from waking the root thread.
const backgroundFeatures = ['goals', 'multi_agent', 'multi_agent_v2', 'enable_fanout', 'realtime_conversation'];
export function compactIsolationConfig(config: unknown) {
	const features = record(record(config)?.features);
	if (!backgroundFeatures.every((name) => features?.[name] === false)) return;
	return Object.fromEntries(backgroundFeatures.map((name) => [`features.${name}`, false]));
}

export async function remoteControlDisabled(channel: CodexAppServer): Promise<boolean> {
	return record(await channel.request('remoteControl/status/read', undefined).catch(() => undefined))?.status === 'disabled';
}

export async function compactEnvironmentVerified(channel: CodexAppServer, threadId: string): Promise<boolean> {
	const page = record(await channel.request('experimentalFeature/list', { threadId }).catch(() => undefined));
	if (!Array.isArray(page?.data) || page.nextCursor !== null) return false;
	return backgroundFeatures.every((name) => {
		const matches = (page.data as unknown[]).map(record).filter((entry) => entry?.name === name);
		return matches.length === 1 && matches[0]?.enabled === false;
	}) && await remoteControlDisabled(channel);
}

/** The 0.142.3 ACK contains no locator. Never infer ownership from notification order. */
export async function observeCompact(channel: Pick<CodexAppServer, 'request' | 'onClose' | 'onNotification'>,
	trace: CompactProof | undefined, threadId: string, requestId: string, signal: AbortSignal,
	hooks: { beforeSubmit?: () => Promise<AgentCapabilityResult | undefined>; onAcknowledged?: () => Promise<void>;
		onObservedIdleCandidate?: () => void; onSend?: () => void } = {}): Promise<AgentCapabilityResult> {
	const turns = new Map<string, Evidence>();
	let turnId: string | undefined, observedTurn: string | undefined, acknowledged = false, sent = false, unexpectedActivity = false;
	let nativeAck = false;
	let finish!: (result: AgentCapabilityResult) => void;
	const outcome = new Promise<AgentCapabilityResult>((resolve) => { finish = resolve; });
	const ref = () => ({ sessionId: threadId, ...(turnId ? { turnId } : {}) });
	let lost = false;
	const unknown = () => { lost = true; finish({ status: 'unknown', nativeRef: ref(), error: 'native_compact_outcome_unconfirmed',
		text: 'Native compaction outcome unconfirmed. Do not automatically retry.' }); };
	function check() {
		if (lost || !acknowledged) return;
		if (!trace) {
			if (unexpectedActivity) return unknown();
			const observed = observedTurn && turns.get(observedTurn);
			if (observed && observed.terminal && !observed.ambiguous && observed.started && observed.finished &&
				['completed', 'failed', 'interrupted'].includes(observed.terminal)) {
				// A matched lifecycle is useful for an idle recheck, not a receipt for this RPC.
				hooks.onObservedIdleCandidate?.();
				unknown();
			}
			return;
		}
		const e = turnId && turns.get(turnId);
		if (!e) return;
		if (e.ambiguous) return unknown();
		if (!e.terminal) return;
		if (e.terminal === 'failed' || e.terminal === 'interrupted') {
			finish({ status: 'failed', nativeRef: ref(), error: `native_compact_${e.terminal}`,
				text: e.finished ? 'Compaction item completed before the turn failed or was interrupted; history may already have changed.' : 'Native compact turn did not finish successfully.' });
		} else if (e.terminal === 'completed' && e.started && e.finished && e.item) {
			finish({ status: 'completed', nativeRef: ref(), effect: { kind: 'compact', controlId: e.item, summary: false },
				text: 'Codex confirmed context compaction. No summary text was provided.' });
		} else unknown(); // No item is not a native no-op signal in 0.142.3.
	}
	const cleanups: Array<() => void> = [];
	try {
		signal.throwIfAborted();
		cleanups.push(channel.onNotification((method, params) => {
			const p = record(params);
			if (lost) return;
			if (!trace && method === 'remoteControl/status/changed' && p?.status !== 'disabled') {
				unexpectedActivity = true; check(); return;
			}
			if (p?.threadId !== threadId) return;
			const terminal = method === 'turn/completed', item = record(p.item), turn = record(p.turn);
			if (!trace && method === 'turn/started') {
				if (!sent || !id(turn?.id) || (observedTurn && observedTurn !== turn.id)) { unexpectedActivity = true; check(); return; }
				observedTurn = turn.id; return;
			}
			if (!trace && item?.type === 'userMessage') { unexpectedActivity = true; check(); return; }
			if (!trace && (!sent || (terminal && turn?.id !== observedTurn))) return;
			if (!terminal && (!['item/started', 'item/completed'].includes(method) || item?.type !== 'contextCompaction')) return;
			const key = terminal ? turn?.id : p.turnId;
			if (!id(key) || (turnId && key !== turnId)) return;
			const e = turns.get(key) ?? {};
			if (!turns.has(key) && turns.size >= 128) return unknown();
			turns.set(key, e);
			if (terminal) {
				if (typeof turn?.status !== 'string' || (e.terminal && e.terminal !== turn.status)) e.ambiguous = true;
				else e.terminal = turn.status;
			} else if (!id(item?.id) || (e.item && e.item !== item.id) || e.terminal) e.ambiguous = true;
			else {
				e.item = item.id;
				if (method === 'item/started') e.started = true;
				else { if (!e.started) e.ambiguous = true; e.finished = true; }
			}
			check();
		}), channel.onClose(unknown));
		if (trace) cleanups.push(trace.watch(requestId, (value) => {
			if (!id(value) || (turnId && turnId !== value)) return unknown();
			turnId = value; check();
		}, unknown));
		signal.addEventListener('abort', unknown, { once: true });
		const deadline = setTimeout(unknown, 120_000);
		cleanups.push(() => { clearTimeout(deadline); signal.removeEventListener('abort', unknown); });
		if (hooks.beforeSubmit) {
			const rejected = await hooks.beforeSubmit();
			if (rejected) return rejected;
		}
		if (lost || signal.aborted || unexpectedActivity) return { status: 'failed', error: 'native_compact_not_submitted' };
		hooks.onSend?.(); sent = true;
		void channel.request('thread/compact/start', { threadId }, requestId).then(async (raw) => {
			const ack = record(raw);
			if (!ack || Object.keys(ack).length) return unknown();
			// A later frame can close observation in the same stdout batch, after this exact RPC resolved.
			nativeAck = true;
			await hooks.onAcknowledged?.();
			acknowledged = true; check();
		}, (error: unknown) => {
			if (!turnId && !observedTurn && error instanceof Error && error.message === 'CODEX_NATIVE_REQUEST_FAILED')
				finish({ status: 'failed', nativeRef: ref(), error: 'native_compact_rejected' });
			else unknown();
		}).catch(unknown);
		const result = await outcome;
		return result.status === 'unknown' && nativeAck ? { ...result, error: COMPACT_SUBMITTED_UNCONFIRMED } : result;
	} finally { for (const cleanup of cleanups) cleanup(); }
}
