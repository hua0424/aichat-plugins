import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

const method = 'thread/compact/start', path = '/v1/traces', header = 'x-aichat-trace';
const bytesLimit = 2 * 1024 * 1024;
const record = (v: unknown) => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
function attr(span: Record<string, unknown>, key: string) {
	const matches = list(span.attributes).filter(a => record(a)?.key === key);
	return matches.length === 1 ? record(record(matches[0])?.value)?.stringValue : undefined;
}
const hex = (id: unknown, digits: number): id is string => typeof id === 'string' && id.length === digits && /^[0-9a-f]+$/.test(id) && /[1-9a-f]/.test(id);
interface Watch {
	onTurn(id: string): void; onUnknown(): void;
	root?: string; delivered?: string; invalid?: boolean;
	// Only compact dispatches seen during this watch. Null means conflicting submissions for this parent.
	children: Map<string, string | null>;
}

/** A receiver belongs to exactly one child process. Neither the payload nor the CLI args are loggable. */
export async function createCompactTrace() {
	const token = randomBytes(32).toString('hex'), watches = new Map<string, Watch>();
	let closed = false;
	function project(body: unknown) {
		for (const r of list(record(body)?.resourceSpans)) for (const s of list(record(r)?.scopeSpans)) for (const v of list(record(s)?.spans)) {
			const sp = record(v);
			if (!sp || !hex(sp.traceId, 32) || !hex(sp.spanId, 16)) continue;
			if (sp.name === method && attr(sp, 'rpc.method') === method) {
				const id = attr(sp, 'rpc.request_id'), watch = typeof id === 'string' ? watches.get(id) : undefined;
				if (!watch) continue;
				const root = `${sp.traceId}/${sp.spanId}`;
				if (watch.root && watch.root !== root) watch.invalid = true;
				watch.root = root;
			} else if (sp.name === 'op.dispatch.compact' && hex(sp.parentSpanId, 16) && attr(sp, 'codex.op') === 'compact') {
				const root = `${sp.traceId}/${sp.parentSpanId}`, turn = attr(sp, 'submission.id');
				if (typeof turn !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(turn)) continue;
				for (const w of watches.values()) {
					if (w.root && w.root !== root) continue;
					const old = w.children.get(root);
					if (old === undefined && w.children.size >= 128) w.invalid = true;
					else w.children.set(root, old === undefined || old === turn ? turn : null);
				}
			}
		}
		// Decide after the whole batch; ambiguous evidence must never resolve by array order.
		for (const [id, w] of watches) {
			const turn = w.root ? w.children.get(w.root) : undefined;
			if (w.invalid || turn === null) { watches.delete(id); w.onUnknown(); }
			else if (turn && !w.delivered) { w.delivered = turn; w.onTurn(turn); }
		}
	}
	const server = createServer({ maxHeaderSize: 8192, requestTimeout: 10_000, headersTimeout: 5000 }, (req, res) => {
		const reject = (status: number) => { res.writeHead(status, { Connection: 'close' }); res.end(); };
		const ok = () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); };
		if (req.method !== 'POST' || req.url !== path) return reject(404);
		if (req.headers[header] !== token) return reject(403);
		if (req.headers['content-type']?.split(';')[0] !== 'application/json' || req.headers['content-encoding']) return reject(415);
		if (Number(req.headers['content-length']) > bytesLimit) return reject(413);
		let size = 0;
		const chunks: Buffer[] = [];
		const interested = watches.size > 0;
		req.on('error', () => { chunks.length = 0; });
		req.on('data', (chunk: Buffer) => {
			if (res.writableEnded) return;
			size += chunk.length;
			if (size > bytesLimit) { chunks.length = 0; reject(413); }
			else if (interested) chunks.push(chunk);
		});
		req.on('end', () => {
			if (res.writableEnded) return;
			if (interested && watches.size) {
				let body: unknown;
				try { body = JSON.parse(Buffer.concat(chunks, size).toString('utf8')); } catch { return reject(400); }
				project(body);
			}
			ok();
		});
	});
	server.maxConnections = 8;
	server.setTimeout(10_000);
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
	});
	server.unref();
	const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;
	return {
		args: ['-c', `otel.trace_exporter={otlp-http={endpoint="${endpoint}",protocol="json",headers={${header}="${token}"}}}`],
		watch(requestId: string, onTurn: (turnId: string) => void, onUnknown: () => void): () => void {
			if (closed || !requestId || requestId.length > 256 || watches.size >= 32 || watches.has(requestId)) throw new Error('CODEX_COMPACT_TRACE_UNAVAILABLE');
			const w: Watch = { onTurn, onUnknown, children: new Map() };
			watches.set(requestId, w);
			return () => { if (watches.get(requestId) === w) watches.delete(requestId); w.children.clear(); };
		},
		close() {
			if (closed) return;
			closed = true; server.close(); server.closeAllConnections();
			for (const [id, w] of watches) { watches.delete(id); w.onUnknown(); }
		},
	};
}
