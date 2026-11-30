import { afterEach, expect, it, vi } from 'vitest';
import { createCompactTrace } from './native-compact-trace.js';

const sessions: Array<Awaited<ReturnType<typeof createCompactTrace>>> = [];
afterEach(() => { for (const session of sessions.splice(0)) session.close(); });
async function open() {
	const session = await createCompactTrace(); sessions.push(session);
	const args = session.args.join(' ');
	const url = args.match(/http:\/\/127\.0\.0\.1:\d+\/v1\/traces/)![0];
	const token = args.match(/x-aichat-trace="([a-f0-9]+)"/)![1];
	const post = (spans: unknown[], auth = token) => fetch(url, { method: 'POST',
		headers: { 'content-type': 'application/json', 'x-aichat-trace': auth },
		body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] }) });
	return { ...session, url, post, token };
}
const traceId = '8023695d80348b1f352b032350156d98', spanId = '36b852c11508e89e';
const turn = '01a22cf7-378f-7d23-a77b-926e99a17bd2';
const attr = (key: string, stringValue: string) => ({ key, value: { stringValue } });
const rpc = { name: 'thread/compact/start', traceId, spanId,
	attributes: [attr('rpc.method', 'thread/compact/start'), attr('rpc.request_id', 'request')] };
const dispatch = { name: 'op.dispatch.compact', traceId, spanId: '5f1fe62162728011', parentSpanId: spanId,
	attributes: [attr('codex.op', 'compact'), attr('submission.id', turn)] };

it('joins the exact pinned compact request and dispatch across authenticated batches, even child first', async () => {
	const s = await open(), other = await open(), found = vi.fn(), unknown = vi.fn();
	s.watch('request', found, unknown);
	expect((await s.post([rpc], other.token)).status).toBe(403);
	await s.post([dispatch]);
	await s.post([{ ...rpc, attributes: [attr('rpc.method', 'turn/start'), attr('rpc.request_id', 'request')] },
		{ ...rpc, traceId: '1'.repeat(32), attributes: [attr('rpc.method', 'thread/compact/start'), attr('rpc.request_id', 'other')] }]);
	expect(found).not.toHaveBeenCalled();
	await s.post([rpc]); await s.post([rpc, dispatch]);
	expect(found.mock.calls).toEqual([[turn]]); expect(unknown).not.toHaveBeenCalled();
});

it('ignores pre-watch evidence and never joins solely by trace, span id, temporal order, or turn id', async () => {
	const s = await open(), found = vi.fn(), unknown = vi.fn();
	await s.post([dispatch]);
	const stop = s.watch('request', found, unknown);
	await s.post([rpc, { ...dispatch, traceId: '1'.repeat(32) }, { ...dispatch, parentSpanId: '2'.repeat(16) },
		{ ...dispatch, name: 'session_task.compact' }, { ...dispatch, attributes: [attr('codex.op', 'user_turn'), attr('submission.id', turn)] }]);
	expect(found).not.toHaveBeenCalled();
	stop(); await s.post([dispatch]);
	expect(found).not.toHaveBeenCalled(); expect(unknown).not.toHaveBeenCalled();
});

it('demultiplexes simultaneous compact requests sharing a trace, without reusing stopped watches', async () => {
	const s = await open(), first = vi.fn(), second = vi.fn();
	const stop = s.watch('request', first, vi.fn()); s.watch('other', second, vi.fn());
	const otherSpan = '3'.repeat(16), otherTurn = turn.replace(/.$/, '4');
	await s.post([{ ...dispatch, parentSpanId: otherSpan, attributes: [attr('codex.op', 'compact'), attr('submission.id', otherTurn)] }, rpc]);
	expect(first).not.toHaveBeenCalled(); expect(second).not.toHaveBeenCalled();
	await s.post([{ ...rpc, spanId: otherSpan, attributes: [attr('rpc.method', 'thread/compact/start'), attr('rpc.request_id', 'other')] }]);
	expect(second.mock.calls).toEqual([[otherTurn]]);
	stop(); await s.post([dispatch]); expect(first).not.toHaveBeenCalled();
});

it('fails closed for contradictory child proofs, bounded orphan overflow, or receiver shutdown', async () => {
	const s = await open(), found = vi.fn(), unknown = vi.fn();
	s.watch('request', found, unknown);
	await s.post([rpc, dispatch, { ...dispatch, attributes: [attr('codex.op', 'compact'), attr('submission.id', turn.replace(/.$/, '3'))] }]);
	expect(unknown).toHaveBeenCalledTimes(1);
	s.watch('second', found, unknown);
	await s.post(Array.from({ length: 129 }, (_, i) => ({ ...dispatch, parentSpanId: (i + 1).toString(16).padStart(16, '0') })));
	expect(unknown).toHaveBeenCalledTimes(2);
	s.watch('third', found, unknown); s.close(); s.close();
	expect(unknown).toHaveBeenCalledTimes(3); expect(found).not.toHaveBeenCalled();
	await expect(s.post([rpc])).rejects.toThrow();
});

it('rejects oversized and malformed exports without echoing payloads or losing subsequent valid evidence', async () => {
	const s = await open(), found = vi.fn(); s.watch('request', found, vi.fn());
	const headers = { 'x-aichat-trace': s.token, 'content-type': 'application/json' };
	for (const [body, status] of [['sensitive invalid json', 400], ['x'.repeat(2 * 1024 * 1024 + 1), 413]] as const) {
		const res = await fetch(s.url, { method: 'POST', headers, body });
		expect(res.status).toBe(status); expect(await res.text()).toBe('');
	}
	await s.post([rpc, dispatch]); expect(found.mock.calls).toEqual([[turn]]);
});
