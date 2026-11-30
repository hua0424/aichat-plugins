import type { AgentCapabilityResult } from '../events.js';
import type { CodexAppServer } from './app-server.js';

export interface CompactProof {
	watch(requestId: string, onTurn: (turnId: string) => void, onUnknown: () => void): () => void;
}
type Evidence = { item?: string; started?: boolean; finished?: boolean; terminal?: string; ambiguous?: boolean };
const record = (v: unknown) => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const id = (v: unknown): v is string => typeof v === 'string' && !!v.length && v.length <= 256;

/** The 0.142.3 ACK contains no locator. Never infer ownership from notification order. */
export async function observeCompact(channel: Pick<CodexAppServer, 'request' | 'onClose' | 'onNotification'>,
	trace: CompactProof, threadId: string, requestId: string, signal: AbortSignal, beforeSubmit?: () => Promise<void>): Promise<AgentCapabilityResult> {
	const turns = new Map<string, Evidence>();
	let turnId: string | undefined, acknowledged = false;
	let finish!: (result: AgentCapabilityResult) => void;
	const outcome = new Promise<AgentCapabilityResult>((resolve) => { finish = resolve; });
	const ref = () => ({ sessionId: threadId, ...(turnId ? { turnId } : {}) });
	let lost = false;
	const unknown = () => { lost = true; finish({ status: 'unknown', nativeRef: ref(), error: 'native_compact_outcome_unconfirmed',
		text: 'Native compaction outcome unconfirmed. Do not automatically retry.' }); };
	function check() {
		if (!acknowledged || !turnId) return;
		const e = turns.get(turnId);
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
			if (p?.threadId !== threadId) return;
			const terminal = method === 'turn/completed', item = record(p.item), turn = record(p.turn);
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
		cleanups.push(trace.watch(requestId, (value) => {
			if (!id(value) || (turnId && turnId !== value)) return unknown();
			turnId = value; check();
		}, unknown));
		signal.addEventListener('abort', unknown, { once: true });
		const deadline = setTimeout(unknown, 120_000);
		cleanups.push(() => { clearTimeout(deadline); signal.removeEventListener('abort', unknown); });
		if (beforeSubmit) await beforeSubmit();
		if (lost || signal.aborted) return { status: 'failed', error: 'native_compact_not_submitted' };
		void channel.request('thread/compact/start', { threadId }, requestId).then((raw) => {
			const ack = record(raw);
			if (!ack || Object.keys(ack).length) return unknown();
			acknowledged = true; check();
		}, (error: unknown) => {
			if (!turnId && error instanceof Error && error.message === 'CODEX_NATIVE_REQUEST_FAILED')
				finish({ status: 'failed', nativeRef: ref(), error: 'native_compact_rejected' });
			else unknown();
		});
		return await outcome;
	} finally { for (const cleanup of cleanups) cleanup(); }
}
