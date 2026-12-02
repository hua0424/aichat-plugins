import { createServer, type Server } from 'node:http';
import { createConnection } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { readJsonBody } from '../util/http-body.js';
import { unlinkSync, existsSync, mkdirSync, chmodSync, openSync, writeFileSync, closeSync, readFileSync, lstatSync, fstatSync, fsyncSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { AICHAT_HOME } from '../config.js';
import { CapabilityPersistenceError, CapabilityRejectedError, ReceiptProbeError, type CapabilityRegistry, type CapabilityContext } from './registry.js';
import { HulaApiRejectedError, type HulaApiClient } from '../api/hula-api.js';
import { parseSessionKey } from './session-key.js';

/** The resolve() result: the bound identity+room + the per-identity api client (REQ-029: opaque strings). */
type Resolved = { aiclawUid: string; roomId: string; apiClient: HulaApiClient; replyBindingRequired?: boolean;
	adapterInstanceId?: string; conversationId?: string; generation?: number };
export type ContextCandidate = { key: string } | { provider: string; nativeId: string; runtimeScope?: string };
export type ResolvedCandidate = Resolved & { conversationId: string; generation: number };
/** #404: core-verified single-round reply target; endpoint compares it against the resolved binding. */
export type ResolvedReplyBinding = { token: string; runId: string; conversationId: string; serverNamespace: string; generation: number; thinkingId: string; authorizationEpoch?: string };

export interface CapabilityEndpointDeps {
	registry: CapabilityRegistry;
	/** Map an agent session key → bound identity/room/api, or undefined if unknown. */
	resolve: (sessionKey: string) => Resolved | undefined;
	/** Core-owned exact candidate lookup; all V2 candidates must resolve to the same binding. */
	resolveCandidate?: (candidate: ContextCandidate) => ResolvedCandidate | undefined;
	/** #404: core-owned reply-binding verification for V3 run-bound sends; absent verifier fails closed. */
	resolveReplyBinding?: (token: string) => ResolvedReplyBinding | undefined;
	/** Exact-token-only retired-generation settlement; never general alias resolution. */
	resolveReplyContext?: (token: string, candidates: readonly ContextCandidate[]) => ResolvedCandidate | undefined;
	/** All endpoints using the same AICHAT_HOME share one writer lock, even with different socket overrides. */
	lockHome?: string;
	/** Namespaces request IDs to this configured server, not another backend. */
	serverNamespace?: string;
	/** Maximum admitted local write IDs; reject NEW IDs when full rather than evict safely recorded ones. */
	maxWriteIds?: number;
	/** Durable reset-only receipt lookup before revoked bearer resolution. */
	getResetReceipt?: (bearer: string, requestId: string) => { reset: true; generation: number; executionPaused: boolean } | undefined;
	/** Core conversation state, never inferred from a caller-supplied room. */
	isPaused?: (uid: string, roomId: string) => boolean;
	/** Stop the old run only after the reset HTTP response has left this process. */
	onResetDelivered?: (uid: string, roomId: string, previousRunId?: string) => void;
	/** Test seam: force win32 behavior (named pipe, skip POSIX chmod/cleanup) on any host. */
	platform?: NodeJS.Platform;
}

/** A parsed capability request body. */
interface CapabilityRequest {
	sessionKey?: string;
	contexts?: ContextCandidate[];
	/** #404: V3-only opaque per-run reply-binding token (AICHAT_RUN_BIND value). */
	runBinding?: string;
	command: string;
	args: Record<string, unknown>;
	requestId?: string;
}

/** The handle() result: an HTTP status + JSON payload. */
export interface CapabilityResponse {
	status: number;
	json: unknown;
}

/** Loopback addresses node:http reports for local connections. */
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const CC_WRITER_MARKER = 'cc-writer-armed.lock';
type OwnedWriterFile = { path: string; token: string; dev: bigint; ino: bigint };

/**
 * REQ-010 S1 — node-local capability endpoint (Flow2).
 *
 * `handle()` is the unit-testable core: it registers write promises before dispatch, retains
 * local receipts, and applies the loopback guard / resolve / dedup / dispatch rules. `listen()`/`close()` are a thin node:http
 * wrapper over a UNIX domain socket that feeds bodies into `handle()`.
 *
 * Anti-spoofing: the room/identity are taken ONLY from `resolve(sessionKey)` — never from the
 * request args. The agent's CLI carries only its session id, never room/identity.
 */
class InactiveReplyError extends CapabilityRejectedError {}

export class CapabilityEndpoint {
	private readonly registry: CapabilityRegistry;
	private readonly resolve: (sessionKey: string) => Resolved | undefined;
	private readonly resolveCandidate?: (candidate: ContextCandidate) => ResolvedCandidate | undefined;
	private readonly resolveReplyBinding?: (token: string) => ResolvedReplyBinding | undefined;
	private readonly resolveReplyContext?: CapabilityEndpointDeps['resolveReplyContext'];
	/** In-flight writes remain registered until resolution, even when completed receipts reach the cap. */
	private readonly inFlight = new Map<string, { fingerprint: string; result: Promise<CapabilityResponse> }>();
	private readonly completed = new Map<string, { fingerprint: string; result: CapabilityResponse }>();
	/** An unknown result must never be evicted as if the write had not happened. */
	private readonly unknown = new Map<string, { fingerprint: string; result: CapabilityResponse; since: number; durable: boolean }>();
	/** Minimal reset receipt survives its own removal of the bound native session. */
	private readonly resetReceipts = new Map<string, Promise<CapabilityResponse>>();
	private readonly roomGeneration = new Map<string, number>();
	private readonly serverNamespace: string;
	private readonly lockHome?: string;
	private readonly maxWriteIds: number;
	private readonly getResetReceipt?: CapabilityEndpointDeps['getResetReceipt'];
	private readonly isPaused?: (uid: string, roomId: string) => boolean;
	private readonly onResetDelivered?: CapabilityEndpointDeps['onResetDelivered'];
	private readonly delivery = new WeakMap<CapabilityResponse, () => void>();
	/** POSIX fs guards (dir/socket chmod, stale unlink) apply only on non-win32. */
	private readonly platform: NodeJS.Platform;
	private server: Server | null = null;
	private socketPath: string | null = null;
	private socketIdentity: { dev: number; ino: number } | null = null;
	private writerLock: OwnedWriterFile | null = null;
	private ccWriterMarker: OwnedWriterFile | null = null;

	constructor(deps: CapabilityEndpointDeps) {
		this.registry = deps.registry;
		this.resolve = deps.resolve;
		this.resolveCandidate = deps.resolveCandidate;
		this.resolveReplyBinding = deps.resolveReplyBinding;
		this.resolveReplyContext = deps.resolveReplyContext;
		this.serverNamespace = deps.serverNamespace ?? '';
		this.lockHome = deps.lockHome;
		this.maxWriteIds = deps.maxWriteIds ?? 100_000;
		this.getResetReceipt = deps.getResetReceipt;
		this.isPaused = deps.isPaused;
		this.onResetDelivered = deps.onResetDelivered;
		if (!Number.isSafeInteger(this.maxWriteIds) || this.maxWriteIds < 1) throw new Error('maxWriteIds must be a positive integer');
		this.platform = deps.platform ?? process.platform;
	}

	async handle(req: { body: unknown; remoteAddress?: string }, isHostReplyActive?: () => boolean): Promise<CapabilityResponse> {
		// Non-local guard (defense-in-depth; a unix socket reports remoteAddress undefined → allowed).
		if (req.remoteAddress !== undefined && !LOOPBACK.has(req.remoteAddress)) {
			return { status: 403, json: { ok: false, code: 'FORBIDDEN', error: 'forbidden: non-local connection', retryable: false } };
		}

		const parsed = parseBody(req.body);
		if (!parsed) {
			return { status: 400, json: { ok: false, code: 'INVALID_ARGUMENT', error: 'bad request: invalid body', retryable: false } };
		}

		const logKey = parsed.sessionKey ? maskSessionKey(parsed.sessionKey) : parsed.runBinding !== undefined ? '<v3>' : '<v2>';
		// Legacy callers keep their exact original prefix and resolution contract.
		if (parsed.sessionKey && !parseSessionKey(parsed.sessionKey)) {
			console.log(`[capability] ${sanitizeLogField(parsed.command, 64)} ${logKey} → (unresolved) err=unknown session key prefix`);
			return { status: 400, json: { ok: false, code: 'INVALID_ARGUMENT', error: 'unknown or missing session key prefix', retryable: false } };
		}

		// A reset may retrieve ONLY its minimal receipt under the same bearer and request ID.
		const resetReceiptKey = parsed.command === 'reset-session' && parsed.requestId
			? JSON.stringify([parsed.sessionKey ?? parsed.contexts, parsed.requestId]) : undefined;
		if (resetReceiptKey) {
			const receipt = this.resetReceipts.get(resetReceiptKey);
			let durable: ReturnType<NonNullable<CapabilityEndpointDeps['getResetReceipt']>>;
			try { durable = this.getResetReceipt?.(JSON.stringify(parsed.sessionKey ?? parsed.contexts), parsed.requestId!); }
			catch { return { status: 503, json: { ok: false, code: 'PERSISTENCE_FAILED', error: 'reset receipt lookup unavailable', retryable: true } }; }
			if (receipt || durable) return Object.keys(parsed.args).length
				? { status: 409, json: { ok: false, code: 'IDEMPOTENCY_CONFLICT', error: 'requestId used with different write', retryable: false } }
				: receipt ?? { status: 200, json: { ok: true, result: durable } };
		}
		let resolved: Resolved | undefined;
		let generation: number | undefined;
		let exactReply: ResolvedCandidate | undefined;
		if (parsed.command === 'send-message' && parsed.runBinding && parsed.contexts) {
			try { exactReply = this.resolveReplyContext?.(parsed.runBinding, parsed.contexts); } catch { /* fail closed below */ }
		}
		if (isHostReplyActive && (!exactReply || !isHostReplyActive()))
			return { status: 403, json: { ok: false, code: 'FORBIDDEN', error: 'inactive host reply', retryable: false } };
		if (exactReply) {
			resolved = exactReply; generation = exactReply.generation;
		} else if (parsed.contexts) {
			let first: ResolvedCandidate | undefined;
			for (const candidate of parsed.contexts) {
				let current: ResolvedCandidate | undefined;
				try { current = this.resolveCandidate?.(candidate); } catch { /* broken index must fail closed */ }
				if (!current || !Number.isSafeInteger(current.generation) || current.generation < 1 ||
					!current.conversationId || !current.aiclawUid || !current.roomId ||
					(first && (first.conversationId !== current.conversationId || first.generation !== current.generation ||
						first.aiclawUid !== current.aiclawUid || first.roomId !== current.roomId))) {
					const single = parsed.contexts.length === 1;
					return { status: single ? 404 : 409, json: { ok: false, code: single ? 'UNKNOWN_CONTEXT' : 'AMBIGUOUS_CONTEXT',
						error: single ? 'unknown context candidate' : 'unresolved or conflicting context candidates', retryable: false } };
				}
				first = current;
			}
			resolved = first;
			generation = first?.generation;
		} else {
			resolved = this.resolve(parsed.sessionKey!);
		}
		if (!resolved) {
			console.log(`[capability] ${sanitizeLogField(parsed.command, 64)} ${logKey} → (unresolved) err=unknown session`);
			return { status: 404, json: { ok: false, code: parsed.sessionKey ? 'CONTEXT_REVOKED' : 'UNKNOWN_CONTEXT', error: 'unknown session', retryable: false } };
		}
		// Persistent Codex shells and OpenClaw after a native reset cannot downgrade
		// to an unassociated V1/V2 send. The provider and sticky flag are core-owned.
		// Fence an exact V3 reply even before the first reset: it may become detached during the receipt probe.
		const openclawSend = parsed.command === 'send-message' && resolved.adapterInstanceId === 'openclaw';
		const openclawReply = openclawSend && (exactReply !== undefined || resolved.replyBindingRequired === true);
		const openclawUnbound = openclawSend && parsed.runBinding === undefined;
		if (parsed.command === 'send-message' && resolved.replyBindingRequired && parsed.runBinding === undefined)
			return { status: 403, json: { ok: false, code: 'RUN_BINDING_REQUIRED', error: 'exact native turn reply binding required', retryable: false } };
		// #404: a run-bound (V3) send must present a live core-verified binding for the SAME
		// conversation+generation the contexts resolved to. Anything else — unknown, forged,
		// expired, stale-generation, unfixed, cross-namespace, or inconsistent with the resolved
		// binding — is refused here with zero dispatch (no registry invoke, no business HTTP),
		// and never silently downgraded to an unassociated legacy send.
		let replyThinkingId: string | undefined;
		let replyRunId: string | undefined;
		let replyEpoch: string | undefined;
		if (parsed.runBinding !== undefined) {
			if (!parsed.contexts) {
				return { status: 400, json: { ok: false, code: 'INVALID_ARGUMENT', error: 'run binding requires version 3 contexts', retryable: false } };
			}
			if (!this.resolveReplyBinding) {
				return { status: 400, json: { ok: false, code: 'INVALID_ARGUMENT', error: 'run binding verification unavailable', retryable: false } };
			}
			let verified: ResolvedReplyBinding | undefined;
			try { verified = this.resolveReplyBinding(parsed.runBinding); } catch { /* broken index must fail closed */ }
			const boundConversation = resolved as ResolvedCandidate;
			if (!verified || !verified.thinkingId || !boundConversation.conversationId ||
				(openclawReply && (!exactReply || verified.token !== parsed.runBinding)) ||
				verified.conversationId !== boundConversation.conversationId ||
				verified.generation !== generation || verified.serverNamespace !== this.serverNamespace) {
				console.log(`[capability] ${sanitizeLogField(parsed.command, 64)} ${logKey} → (uid=${resolved.aiclawUid}, room=${resolved.roomId}) err=run binding rejected`);
				return { status: 403, json: { ok: false, code: 'FORBIDDEN', error: 'run binding rejected', retryable: false } };
			}
			replyThinkingId = verified.thinkingId;
			replyRunId = verified.runId;
			// Detached OpenClaw lookup already requires a frozen epoch. A current DM may
			// legitimately have none; never substitute a caller-supplied or fresh epoch.
			if (isHostReplyActive || openclawReply) replyEpoch = verified.authorizationEpoch;
		}
		if (parsed.command === 'send-message' && this.isPaused?.(resolved.aiclawUid, resolved.roomId)) {
			return { status: 409, json: { ok: false, code: 'RUN_STOP_UNCONFIRMED', error: 'conversation execution paused pending stop confirmation', retryable: true } };
		}

		if (!this.registry.has(parsed.command)) {
			// Failure path — AC "成功/失败都有" covers it. command failed the registry whitelist → untrusted,
			// sanitize. uid/room are known here (session resolved), so log the full locator.
			console.log(
				`[capability] ${sanitizeLogField(parsed.command, 64)} ${logKey} → (uid=${resolved.aiclawUid}, room=${resolved.roomId}) err=unknown command`,
			);
			return { status: 400, json: { ok: false, code: 'UNSUPPORTED', error: 'unknown command', retryable: false } };
		}

		const roomKey = JSON.stringify([this.serverNamespace, resolved.aiclawUid, resolved.roomId]);
		const sameTarget = (target: Resolved | undefined): target is Resolved => target !== undefined &&
			target.conversationId === resolved.conversationId && target.generation === resolved.generation &&
			target.apiClient === resolved.apiClient && target.roomId === resolved.roomId && target.aiclawUid === resolved.aiclawUid;
		const ctx: CapabilityContext = {
			aiclawUid: resolved.aiclawUid,
			roomId: resolved.roomId,
			apiClient: resolved.apiClient,
			...(parsed.command === 'send-message' || parsed.command === 'reset-session' ? { requestId: parsed.requestId } : {}),
			...(parsed.command === 'send-message' ? { generation: generation ?? this.roomGeneration.get(roomKey) ?? 0 } : {}),
			// #404: core-verified single-round target only; never populated from capability args.
			...(parsed.command === 'send-message' && replyThinkingId !== undefined ? { replyThinkingId } : {}),
			...(isHostReplyActive || openclawReply || openclawUnbound ? { replyAuthorizationEpoch: replyEpoch, assertReplyActive: (retry) => {
				try {
					if (openclawUnbound) {
						// Native reset reuses the alias; a pre-reset V1/V2 send has no lease to settle on the old generation.
						const unchanged = (target: Resolved | undefined) => sameTarget(target) && target.adapterInstanceId === 'openclaw' && !target.replyBindingRequired;
						if (resolved.conversationId && resolved.generation && Number.isSafeInteger(resolved.generation) && resolved.generation > 0 &&
							!this.isPaused?.(resolved.aiclawUid, resolved.roomId) && (parsed.contexts
								? parsed.contexts.every((candidate) => unchanged(this.resolveCandidate?.(candidate)))
								: unchanged(this.resolve(parsed.sessionKey!)))) return;
					} else {
						const current = this.resolveReplyBinding?.(parsed.runBinding!);
						const target = this.resolveReplyContext?.(parsed.runBinding!, parsed.contexts!);
						if ((!isHostReplyActive || isHostReplyActive()) && current?.runId === replyRunId && current?.thinkingId === replyThinkingId &&
							current?.conversationId === exactReply?.conversationId && current?.generation === generation &&
							current?.serverNamespace === this.serverNamespace && current?.authorizationEpoch === replyEpoch && sameTarget(target) &&
							!this.isPaused?.(resolved.aiclawUid, resolved.roomId) &&
							(!openclawReply || (current?.token === parsed.runBinding && target.adapterInstanceId === 'openclaw' &&
								(!resolved.replyBindingRequired || target.replyBindingRequired)))) return;
					}
				} catch { /* failed lookups cannot permit a write */ }
				if (openclawSend && (retry || oldUnknown)) throw new Error('reply became inactive after a possible write');
				throw new InactiveReplyError('inactive reply target');
			} } : {}),
			...(parsed.command === 'reset-session' ? { resetBearer: JSON.stringify(parsed.sessionKey ?? parsed.contexts) } : {}),
		};
		const write = parsed.command === 'send-message' || parsed.command === 'reset-session';
		if (write && !parsed.requestId) {
			return { status: 400, json: { ok: false, code: 'INVALID_ARGUMENT', error: 'requestId required for write', retryable: false } };
		}
		// Key is the configured server + resolved identity, never a caller-supplied identity/room.
		if (parsed.command === 'send-message' && typeof parsed.args.content === 'string') parsed.args.content = parsed.args.content.trim();
		const key = write ? JSON.stringify([this.serverNamespace, resolved.aiclawUid, parsed.requestId]) : '';
		// Only effective business args: never hash bearer/session tokens or ignored caller padding.
		// #404: the fingerprint pins the fixed run target, so the same requestId + same payload keeps
		// the same msgId/thinkingId across retry/restart, while another run reusing the ID conflicts.
		const fingerprint = write ? createHash('sha256').update(JSON.stringify([
			parsed.command, resolved.roomId, generation ?? this.roomGeneration.get(roomKey) ?? 0,
			typeof parsed.args.content === 'string' ? parsed.args.content : null,
			...(parsed.command === 'send-message' && replyRunId !== undefined && replyThinkingId !== undefined
				? [replyRunId, replyThinkingId] : []),
			...(openclawReply && replyEpoch !== undefined ? [replyEpoch] : []),
		])).digest('hex') : '';
		const oldUnknown = this.unknown.get(key);
		if (write) {
			const prior = this.inFlight.get(key) ?? this.completed.get(key) ?? oldUnknown;
			if (prior) {
				if (prior.fingerprint !== fingerprint) {
					return { status: 409, json: { ok: false, code: 'IDEMPOTENCY_CONFLICT', error: 'requestId used with different write', retryable: false } };
				}
				// Only explicit T15 support allows confirmation replay; never auto-replay outside 7 days.
				if (prior !== oldUnknown || parsed.command !== 'send-message' || !oldUnknown?.durable ||
					Date.now() - oldUnknown.since >= 7 * 24 * 60 * 60 * 1000) return prior.result;
				this.unknown.delete(key);
			}
		}
		if (parsed.command === 'send-message' &&
			(typeof parsed.args.content !== 'string' || !parsed.args.content)) {
			return { status: 400, json: { ok: false, code: 'INVALID_ARGUMENT', error: 'send-message: `content` is required and must be a non-empty string', retryable: false } };
		}
		if (parsed.command === 'reset-session' && Object.keys(parsed.args).length) {
			return { status: 400, json: { ok: false, code: 'INVALID_ARGUMENT', error: 'reset-session takes no args', retryable: false } };
		}
		if (write && this.inFlight.size + this.completed.size + this.unknown.size >= this.maxWriteIds) {
			// ponytail: fail closed at receipt capacity; T15/T16 durable receipts permit safe eviction.
			return { status: 507, json: { ok: false, code: 'PERSISTENCE_FAILED', error: 'local write receipt capacity exhausted; no write started', retryable: true } };
		}

		// No args (may contain message content), requestId or unmasked sessionKey in logs.
		// #404: run-bound sends log the marker (never the token or thinkingId).
		const loc = `[capability] ${sanitizeLogField(parsed.command, 64)} ${logKey} → (uid=${resolved.aiclawUid}, room=${resolved.roomId}${replyThinkingId !== undefined ? ', run=bound' : ''})`;
		const execute = async (): Promise<CapabilityResponse> => {
			try {
				const result = await this.registry.invoke(parsed.command, ctx, parsed.args);
				if (parsed.command === 'reset-session' && (result as { reset?: boolean })?.reset) {
					// Local generation changes only on a confirmed reset of this room.
					this.roomGeneration.set(roomKey, (this.roomGeneration.get(roomKey) ?? 0) + 1);
				}
				console.log(`${loc} ok`);
				// The revoked bearer can replay only this operation's minimal receipt, never another cached result.
				const receipt = parsed.command === 'reset-session' ? {
					reset: (result as { reset?: boolean })?.reset === true,
					...((result as { generation?: number })?.generation === undefined ? {} : {
						generation: (result as { generation: number }).generation,
						executionPaused: (result as { executionPaused?: boolean }).executionPaused === true,
					}),
				} : result;
				const response: CapabilityResponse = { status: 200, json: { ok: true, result: receipt } };
				if (parsed.command === 'reset-session' && (result as { reset?: boolean })?.reset) {
					this.delivery.set(response, () => this.onResetDelivered?.(resolved.aiclawUid, resolved.roomId,
						(result as { cancelRunId?: string }).cancelRunId));
				}
				return response;
			} catch (err) {
				// An upstream error may contain a bearer. Log only the stable class, never its raw message.
				const code = err instanceof HulaApiRejectedError ? err.code
					: err instanceof ReceiptProbeError ? 'UPSTREAM_FAILED'
					: err instanceof InactiveReplyError ? 'FORBIDDEN'
					: err instanceof CapabilityRejectedError ? 'IDENTITY_UNAVAILABLE'
					: err instanceof CapabilityPersistenceError ? 'PERSISTENCE_FAILED'
					: write ? 'DELIVERY_UNKNOWN' : 'UPSTREAM_FAILED';
				console.log(`${loc} err=${code}`);
				if (err instanceof HulaApiRejectedError || err instanceof CapabilityRejectedError) {
					return { status: code === 'FORBIDDEN' ? 403 : code === 'IDEMPOTENCY_CONFLICT' ? 409 : 400,
						json: { ok: false, code, error: code === 'FORBIDDEN' ? 'forbidden by API' : 'capability rejected', retryable: false } };
				}
				if (err instanceof CapabilityPersistenceError) return { status: 503,
					json: { ok: false, code, error: 'reset persistence unavailable; retain requestId', retryable: false } };
				if (err instanceof ReceiptProbeError) return { status: 503,
					json: { ok: false, code, error: 'receipt probe unavailable; no write started', retryable: true } };
				// Once a write starts, transport failures cannot establish whether the server committed it.
				return write
					? { status: 503, json: { ok: false, code, error: ctx.receiptSupported === false
						? 'server does not support durable receipts; result unknown; retain requestId; do not retry automatically'
						: 'write result unknown; retain requestId and payload for same-ID confirmation', requestId: parsed.requestId, retryable: false } }
					: { status: 503, json: { ok: false, code, error: 'upstream query unavailable', retryable: true } };
			}
		};
		if (!write) return execute(); // Queries never consult or populate the write cache.

		// Promise is registered synchronously BEFORE the first external side effect.
		const result = Promise.resolve().then(execute);
		this.inFlight.set(key, { fingerprint, result });
		if (resetReceiptKey) this.resetReceipts.set(resetReceiptKey, result);
		void result.then((response) => {
			this.inFlight.delete(key);
			if (response.status === 503 && (response.json as { code?: string }).code === 'DELIVERY_UNKNOWN') {
				this.unknown.set(key, { fingerprint, result: response,
					since: oldUnknown?.since ?? Date.now(), durable: parsed.command === 'send-message' && ctx.receiptSupported === true });
			} else if (response.status === 200) {
				this.completed.set(key, { fingerprint, result: response });
			} else if (resetReceiptKey) {
				this.resetReceipts.delete(resetReceiptKey); // definitive rejection: same ID may be retried after correction
			}
			// Receipts remain until daemon restart; admission cap above prevents unsafe eviction/OOM.
		});
		return result;
	}

	/** Wire node:http over a UNIX domain socket (or named pipe on win32) → handle(). */
	async listen(socketPath: string, options?: { armCcWriter: true }): Promise<void> {
		if (this.server || this.writerLock) throw new Error('capability endpoint already listening');
		const home = this.lockHome;
		if (options?.armCcWriter && !home) throw new Error('CC writer interlock requires a state home');
		prepareSocketPath(socketPath, this.platform);
		// Exclusive creation serializes startup across node processes, including the stale-socket probe.
		// An unambiguous dead owner can be reclaimed; unknown liveness fails closed.
		if (home) {
			assertNoCcWriterHold(home);
			mkdirSync(home, { recursive: true, mode: 0o700 });
			if (this.platform !== 'win32') chmodSync(home, 0o700);
		}
		const lockPath = home ? join(home, 'conversation-writer.lock') : this.platform === 'win32'
			? join(tmpdir(), `aichat-capability-${createHash('sha256').update(socketPath).digest('hex')}.lock`)
			: `${socketPath}.lock`;
		const token = `${process.pid}:${randomUUID()}`;
		let fd: number;
		try {
			fd = openSync(lockPath, 'wx', 0o600);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
			await reclaimDeadLock(lockPath, socketPath, home);
			fd = openSync(lockPath, 'wx', 0o600);
		}
		this.writerLock = finishWriterFile(fd, lockPath, token, false);
		try {
			// A second check under the primary lease covers acquisition/reclaim races, regardless of socket or registry.
			if (home) assertNoCcWriterHold(home);
			if (this.platform !== 'win32' && existsSync(socketPath)) {
				const old = lstatSync(socketPath);
				if (!old.isSocket()) throw new Error('capability socket path is not a socket');
				if (await socketAcceptsConnections(socketPath)) throw new Error('capability socket already has a live listener');
				const current = lstatSync(socketPath);
				if (old.dev !== current.dev || old.ino !== current.ino) throw new Error('capability socket changed during startup');
				unlinkSync(socketPath);
			}
			const server = createServer((req, res) => {
				void (async () => {
					const body = await readJsonBody(req);
					const out = await this.handle({ body, remoteAddress: req.socket.remoteAddress });
					res.writeHead(out.status, { 'Content-Type': 'application/json' });
					res.once('finish', () => {
						const afterDelivery = this.delivery.get(out);
						if (afterDelivery) { this.delivery.delete(out); afterDelivery(); }
					});
					res.end(JSON.stringify(out.json));
				})();
			});
			this.server = server;
			await new Promise<void>((resolve, reject) => {
				const onError = (err: Error) => { server.off('error', onError); reject(err); };
				server.once('error', onError);
				server.listen(socketPath, () => {
					server.off('error', onError);
					try {
						if (this.platform !== 'win32') chmodSync(socketPath, 0o600);
						resolve();
					} catch (err) { reject(err); }
				});
			});
			this.socketPath = socketPath;
			if (this.platform !== 'win32') {
				const stat = lstatSync(socketPath);
				this.socketIdentity = { dev: stat.dev, ino: stat.ino };
			}
			// Socket setup awaited I/O; do not admit writers if either home guard changed in the meantime.
			if (!ownsWriterFile(this.writerLock)) throw new Error('writer lease changed during startup');
			if (home) assertNoCcWriterHold(home);
			if (options?.armCcWriter && home) {
				// Pre-arm before returning to the daemon. A PID lock alone cannot survive an unclean CC exit.
				const markerPath = join(home, CC_WRITER_MARKER);
				const marker = finishWriterFile(openSync(markerPath, 'wx', 0o600), markerPath, token, true);
				if (this.platform !== 'win32') {
					const dir = openSync(home, 'r');
					try { fsyncSync(dir); } finally { closeSync(dir); }
				}
				if (!ownsWriterFile(marker) || !ownsWriterFile(this.writerLock)) throw new Error('writer lease changed during CC arming');
				this.ccWriterMarker = marker;
			}
		} catch (err) {
			await this.close();
			throw err;
		}
	}

	async close(options?: { ccWritersStopped: true }): Promise<void> {
		const server = this.server;
		this.server = null;
		if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
		if (this.platform !== 'win32' && this.socketPath && this.socketIdentity) {
			try {
				const stat = lstatSync(this.socketPath);
				if (stat.dev === this.socketIdentity.dev && stat.ino === this.socketIdentity.ino) unlinkSync(this.socketPath);
			} catch { /* removed/replaced by another process: never delete its socket */ }
		}
		this.socketPath = null;
		this.socketIdentity = null;
		const marker = this.ccWriterMarker;
		const lock = this.writerLock;
		this.ccWriterMarker = null;
		this.writerLock = null;
		if (marker) {
			if (!options?.ccWritersStopped) return; // No late write, PID inference or auto cleanup on uncertainty.
			if (!ownsWriterFile(marker)) throw new Error('CC writer marker changed; refusing cleanup');
			unlinkSync(marker.path);
		}
		try { if (lock && ownsWriterFile(lock)) unlinkSync(lock.path); }
		catch { /* ownership changed or already removed */ }
	}
}

/** Both daemon and offline writers fail closed on any marker in the state home, even stale or malformed. */
export function assertNoCcWriterHold(home: string): void {
	if (lstatSync(join(home, CC_WRITER_MARKER), { throwIfNoEntry: false })) {
		throw new Error('CC cleanup unconfirmed; writer locked until operator verifies native process exit');
	}
}

function finishWriterFile(fd: number, path: string, token: string, durable: boolean): OwnedWriterFile {
	try {
		const { dev, ino } = fstatSync(fd, { bigint: true });
		writeFileSync(fd, token);
		if (durable) fsyncSync(fd);
		return { path, token, dev, ino };
	} finally { closeSync(fd); }
}

function ownsWriterFile(file: OwnedWriterFile): boolean {
	const stat = lstatSync(file.path, { bigint: true, throwIfNoEntry: false });
	return !!stat?.isFile() && stat.dev === file.dev && stat.ino === file.ino && readFileSync(file.path, 'utf8') === file.token;
}

/** Never reclaim a live/unknown writer's lock. A dead PID plus a non-listening endpoint is required. */
async function reclaimDeadLock(lockPath: string, socketPath: string, home?: string): Promise<void> {
	const old = lstatSync(lockPath);
	const value = readFileSync(lockPath, 'utf8');
	const match = /^(\d+):[0-9a-f-]+$/.exec(value);
	if (!match) throw new Error('capability lock owner unknown');
	try {
		process.kill(Number(match[1]), 0);
		throw new Error('capability endpoint writer already running');
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
	}
	try {
		if (await socketAcceptsConnections(socketPath)) throw new Error('capability socket already has a live listener');
	} catch (err) {
		// Missing pipe/socket and an explicitly refused stale socket both indicate no listener.
		if (!['ENOENT', 'ECONNREFUSED'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
	}
	const current = lstatSync(lockPath);
	if (old.dev !== current.dev || old.ino !== current.ino || readFileSync(lockPath, 'utf8') !== value)
		throw new Error('capability lock changed during recovery');
	if (home) assertNoCcWriterHold(home);
	unlinkSync(lockPath);
}

/** Only ECONNREFUSED proves a leftover socket; all other probe errors fail closed. */
function socketAcceptsConnections(path: string): Promise<boolean> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(path);
		socket.setTimeout(1000, () => { socket.destroy(); reject(new Error('capability socket probe timed out')); });
		socket.once('connect', () => { socket.destroy(); resolve(true); });
		socket.once('error', (err: NodeJS.ErrnoException) => {
			if (err.code === 'ECONNREFUSED') resolve(false);
			else reject(err);
		});
	});
}

/** Validate + coerce a raw request body into a CapabilityRequest, or undefined if malformed. */
function parseBody(body: unknown): CapabilityRequest | undefined {
	if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
	const b = body as Record<string, unknown>;
	if (typeof b.command !== 'string' || !b.command || b.command.length > 128) return undefined;
	if (b.requestId !== undefined && (typeof b.requestId !== 'string' || !b.requestId.trim() || b.requestId.length > 128)) return undefined;
	if (b.idempotencyKey !== undefined && (typeof b.idempotencyKey !== 'string' || !b.idempotencyKey.trim() || b.idempotencyKey.length > 128)) return undefined;
	if (b.requestId && b.idempotencyKey && b.requestId !== b.idempotencyKey) return undefined;
	if (b.args !== undefined && (b.args === null || typeof b.args !== 'object' || Array.isArray(b.args))) return undefined;
	const args = (b.args ?? {}) as Record<string, unknown>;
	const requestId = (b.requestId ?? b.idempotencyKey) as string | undefined;
	if (b.version === 2 || b.version === 3) {
		if (b.sessionKey !== undefined || !Array.isArray(b.contexts) || b.contexts.length < 1 || b.contexts.length > 8 ||
			['uid', 'room', 'roomId', 'aiclawUid', 'identityId'].some((field) => field in b)) return undefined;
		const contexts = parseContexts(b.contexts);
		if (!contexts) return undefined;
		// #404: V3 carries the opaque per-run reply binding alongside the existing contexts.
		// An old node parses only version 2 / legacy sessionKey, so a V3 body there is rejected
		// before any resolution or dispatch (explicit refusal, zero business HTTP). A new node
		// parses V3 strictly but keeps V2 compatible — without claiming an association for it.
		let runBinding: string | undefined;
		if (b.version === 3) {
			if (typeof b.runBinding !== 'string' || !b.runBinding || b.runBinding.length > 256) return undefined;
			runBinding = b.runBinding;
		} else if (b.runBinding !== undefined) return undefined;
		if (b.command === 'send-message' && ['uid', 'room', 'roomId', 'aiclawUid', 'identityId', 'fromUid'].some((field) => field in args)) return undefined;
		return { contexts, command: b.command, args, requestId, ...(runBinding === undefined ? {} : { runBinding }) };
	}
	if (b.version !== undefined || b.contexts !== undefined || typeof b.sessionKey !== 'string' || !b.sessionKey || b.sessionKey.length > 512) return undefined;
	return { sessionKey: b.sessionKey, command: b.command, args, requestId };
}

/** Shared V2/V3 context-candidate shape validation. */
function parseContexts(raw: unknown[]): ContextCandidate[] | undefined {
	const contexts: ContextCandidate[] = [];
	for (const item of raw) {
		if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
		const c = item as Record<string, unknown>;
		if ('key' in c) {
			if (Object.keys(c).length !== 1 || typeof c.key !== 'string' || !c.key || c.key.length > 256) return undefined;
			contexts.push({ key: c.key });
		} else {
			if (Object.keys(c).some((field) => !['provider', 'nativeId', 'runtimeScope'].includes(field)) ||
				typeof c.provider !== 'string' || !c.provider || c.provider.length > 32 ||
				typeof c.nativeId !== 'string' || !c.nativeId || c.nativeId.length > 512 ||
				(c.runtimeScope !== undefined && (typeof c.runtimeScope !== 'string' || !c.runtimeScope || c.runtimeScope.length > 256))) return undefined;
			contexts.push({ provider: c.provider, nativeId: c.nativeId, ...(c.runtimeScope === undefined ? {} : { runtimeScope: c.runtimeScope as string }) });
		}
	}
	return contexts;
}

/**
 * Sanitize an untrusted string for a ONE-LINE log field: strip CR/LF + other ASCII control chars
 * (prevents CRLF log-forgery from request-controlled `command` / session-key / capability-error
 * text — an attacker could otherwise embed `\n[capability] …` to inject a fake log line), then
 * truncate with an ellipsis. Everything logged that originates from the request body or a capability
 * error goes through here. Exported for direct unit tests.
 */
export function sanitizeLogField(s: string, max = 200): string {
	// eslint-disable-next-line no-control-regex
	const clean = s.replace(/[\x00-\x1f\x7f]/g, ' ');
	return clean.length <= max ? clean : `${clean.slice(0, max)}…`;
}

/**
 * Mask a sessionKey for logs: keep the driver prefix (`cc:`/`codex:`/`openclaw:`/`opencode:`) and FULLY
 * mask the id after the first `:` — show only its length, never any character of it. BL-014 (#141): the
 * post-`cc:`/`openclaw:` id is now an OPAQUE capability token (a credential); leaking even a head of it
 * to logs would weaken the anti-forgery guarantee, so nothing of the id is emitted. No `:` →
 * `<no-prefix>`. The result runs through sanitizeLogField so an injected CR/LF in the prefix can't forge
 * a line. Exported for direct unit tests.
 */
export function maskSessionKey(sessionKey: string): string {
	const idx = sessionKey.indexOf(':');
	if (idx === -1) return '<no-prefix>';
	const prefix = sessionKey.slice(0, idx + 1); // includes the colon
	const id = sessionKey.slice(idx + 1);
	return sanitizeLogField(`${prefix}…(${id.length})`, 64);
}

/**
 * Default socket path: AICHAT_CAPABILITY_SOCK override, else a per-platform default.
 *
 * On win32 the loopback transport is a NAMED PIPE, not a unix socket: libuv passes the path verbatim
 * to CreateNamedPipeW, so a path like `C:\…\capability.sock` (colon/backslashes) is an invalid pipe
 * name and `listen` fails EACCES. The pipe NAME is a deterministic hash of the per-user AICHAT_HOME
 * so two users on one machine land on different pipes (collision-avoidance) and the `aichat start`
 * server agrees with every `aichat send-message` CLI process. The hash is NOT a secret and provides
 * no anti-spoofing by itself — ownership comes from the named pipe's DEFAULT SECURITY DESCRIPTOR
 * (CreateNamedPipeW defaults to creator + SYSTEM + Administrators only, writable/controllable by no
 * one else). Residual risk: the name is predictable, so another local user could pre-bind it and make
 * `aichat start` fail to bind (startup DoS). Hardening — a random per-run suffix shared with the CLI
 * via a file inside AICHAT_HOME — is recorded as a future direction, not scheduled.
 */
export function capabilitySocketPath(opts?: {
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	home?: string;
}): string {
	const platform = opts?.platform ?? process.platform;
	const env = opts?.env ?? process.env;
	const home = opts?.home ?? AICHAT_HOME;
	if (env.AICHAT_CAPABILITY_SOCK) return env.AICHAT_CAPABILITY_SOCK;
	if (platform === 'win32') {
		const hex = createHash('sha256').update(home).digest('hex').slice(0, 16);
		return `\\\\.\\pipe\\aichat-capability-${hex}`;
	}
	// posix.join (not join): the non-win32 branch must be host-independent — on a win32 HOST the
	// platform `join` would emit backslashes, which is only reachable here via the DI `platform` seam.
	return posix.join(home, 'capability.sock');
}

/** Prepare private POSIX parent, never delete an unprobed socket (including an active listener). */
export function prepareSocketPath(socketPath: string, platform: NodeJS.Platform): void {
	if (platform === 'win32') return;
	const dir = dirname(socketPath);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
}
