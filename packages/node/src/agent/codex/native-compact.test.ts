import { describe, expect, it, vi } from 'vitest';
import { observeCompact } from './native-compact.js';

function fixture(reply: () => Promise<unknown> = async () => ({})) {
	let notify!: (method: string, params: unknown) => void, closed!: () => void, proof!: (turnId: string) => void;
	const request = vi.fn(reply);
	const off = vi.fn();
	const channel = { request, onNotification(cb: typeof notify) { notify = cb; return off; }, onClose(cb: typeof closed) { closed = cb; return off; } };
	const trace = { watch(id: string, cb: typeof proof) { expect(id).toBe('request'); proof = cb; return off; } };
	const abort = new AbortController();
	const result = observeCompact(channel, trace, 'thread', 'request', abort.signal);
	const item = (phase: string, id = 'item', turnId = 'turn', threadId = 'thread') => notify(`item/${phase}`, { threadId, turnId, item: { id, type: 'contextCompaction' } });
	const terminal = (status = 'completed', id = 'turn', threadId = 'thread') => notify('turn/completed', { threadId, turn: { id, status, items: [] } });
	return { request, result, abort, item, terminal, proof, closed, off };
}

describe('Codex manual compact receipt', () => {
	it('joins early item and terminal events to the exact traced RPC, not an auto-compact or a child thread', async () => {
		const f = fixture();
		f.item('started', 'unrelated', 'ordinary'); f.item('completed', 'unrelated', 'ordinary'); f.terminal('completed', 'ordinary');
		f.item('started', 'child', 'turn', 'other'); f.terminal('failed', 'turn', 'other');
		f.item('started'); f.item('completed'); f.terminal(); f.proof('turn');
		expect(await f.result).toMatchObject({ status: 'completed', nativeRef: { sessionId: 'thread', turnId: 'turn' }, effect: { kind: 'compact', controlId: 'item', summary: false } });
		expect(f.request.mock.calls).toEqual([['thread/compact/start', { threadId: 'thread' }, 'request']]);
		expect(f.off).toHaveBeenCalledTimes(3);
	});
	it.each(['failed', 'interrupted'])('preserves %s terminal despite a completed item, without claiming rollback', async (status) => {
		const f = fixture(); f.proof('turn'); f.item('started'); f.item('completed'); f.terminal(status);
		expect(await f.result).toMatchObject({ status: 'failed', error: `native_compact_${status}`, text: expect.stringContaining('history may already have changed') });
	});
	it.each(['missing item', 'missing start', 'conflicting item', 'malformed ACK'])('returns unknown, not noop or success, on %s', async (mode) => {
		const f = fixture(async () => mode === 'malformed ACK' ? { accepted: true } : {}); f.proof('turn');
		if (mode !== 'missing item') {
			if (mode !== 'missing start') f.item('started');
			f.item('completed', mode === 'conflicting item' ? 'other' : 'item');
		}
		f.terminal(); expect(await f.result).toMatchObject({ status: 'unknown' });
		expect(f.request).toHaveBeenCalledTimes(1);
	});
	it.each(['channel lost', 'abort', 'deadline'])('never retries or guesses a turn on %s', async (reason) => {
		vi.useFakeTimers();
		try {
			const f = fixture(); f.item('started'); f.item('completed'); f.terminal();
			if (reason === 'channel lost') f.closed(); else if (reason === 'abort') f.abort.abort(); else await vi.advanceTimersByTimeAsync(120_000);
			expect(await f.result).toMatchObject({ status: 'unknown', nativeRef: { sessionId: 'thread' } });
			expect(f.request).toHaveBeenCalledTimes(1); expect(f.off).toHaveBeenCalledTimes(3);
		} finally { vi.useRealTimers(); }
	});
	it('keeps a rejection contradicted by native dispatch proof unknown', async () => {
		const f = fixture(async () => { throw new Error('CODEX_NATIVE_REQUEST_FAILED'); });
		f.proof('turn'); expect(await f.result).toMatchObject({ status: 'unknown' });
	});
	it('distinguishes native RPC rejection from loss after submission', async () => {
		for (const [message, status] of [['CODEX_NATIVE_REQUEST_FAILED', 'failed'], ['CODEX_CHANNEL_CLOSED', 'unknown']]) {
			const f = fixture(async () => { throw new Error(message); });
			expect(await f.result).toMatchObject({ status }); expect(f.request).toHaveBeenCalledTimes(1);
		}
	});
});
