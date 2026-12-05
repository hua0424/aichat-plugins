import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { bindingKey, parseBindingKey } from '../agent/bind-token-store.js';
import { parseSessionKey } from './session-key.js';
import { COMPACT_SUBMITTED_UNCONFIRMED, type AgentCapabilityResult, type NativeRef } from '../agent/events.js';

export interface ControlEntry {
 requestId: string; fingerprint: string; authorizationEpoch: string | null; generation: number;
 state: 'prepared' | 'submitted' | 'settled'; nativeRef?: NativeRef; receipt?: AgentCapabilityResult; recovery?: RecoveryData;
	ccCompactInputId?: string;
	/** Process containment is independent of the public command receipt. */
	ccCompactFence?: true;
	mayHaveResetNativeSession?: true;
}
export function hasUnconfirmedNativeReset(record: ConversationRecord, ownRequestId?: string): boolean {
	return record.controls?.some((c) => c.generation === record.generation && c.requestId !== ownRequestId &&
		c.mayHaveResetNativeSession === true && c.receipt?.status !== 'failed') ?? false;
}
export function hasUnconfirmedCcCompact(record: ConversationRecord): boolean {
	return record.controls?.some((c) => c.generation === record.generation && c.ccCompactFence === true) ?? false;
}
const executionRuns = (r: ConversationRecord) => (r.pendingRuns ?? []).filter((run) =>
 !r.detachedGenerations?.includes(run.generation));

export type Provider = string;
export type ContextCandidate = { key: string } | { provider: Provider; nativeId: string; runtimeScope?: string };
export interface NativeAlias { provider: Provider; id: string; runtimeScope?: string }
export interface ConversationRecord {
	conversationId: string;
	serverNamespace: string;
	identityId: string;
	roomId: string;
	adapterInstanceId: string;
	generation: number;
	contextKey: string;
	state: 'ready' | 'suspended' | 'stop_unconfirmed' | 'disabled';
	/** A reset can leave several older runs awaiting independent stop confirmation. */
	pendingRuns?: PendingRun[];
	/** #404: per-run trusted reply bindings (small, bounded, leased); see ReplyBinding. */
	replyBindings?: ReplyBinding[];
	nativeAliases: NativeAlias[];
	/** Original provider store payloads. OpenClaw retains both the bare token and full gateway sessionKey. */
	nativeState: Record<Provider, Record<string, unknown>>;
	/** Offline operator evidence, retained across native state updates and reset for audit. Not proof of owner authentication. */
	ccCwdConfirmation?: { sessionId: string; cwd: string; generation: number; approvalRef: string; approvalSha256: string; confirmedAt: string };
	/** Offline owner attestation; never supplied by an agent capability. */
	codexThreadConfirmation?: { threadId: string; workspace: string; promptHash: string; generation: number; approvalRef: string; artifactSha256: string; confirmedAt: string };
	/**
	 * #382: a live run proved the persisted CC session non-resumable at runtime (native history lost).
	 * Recorded by the run's own failure; suspends the room once the run is released by finishRun.
	 * Retained across reset for audit, but inert unless it matches the CURRENT generation and native sessionId.
	 */
	ccResumeFailure?: { sessionId: string; generation: number };
	controls?: ControlEntry[];
	selectedModel?: { providerID: string; modelID: string };
	/** Once a Codex persistent shell is admitted, no generation may downgrade replies to V1/V2. */
	replyBindingRequired?: true;
	/** Only explicit native fresh-session reset detaches old execution, never legacy reset. */
	detachedGenerations?: number[];
}
export interface RecoveryData { version: number; value: unknown }
export interface PendingRun { runId: string; generation: number; startedAt: string; recovery?: RecoveryData }
/**
 * #404: per-run trusted reply binding — the single-flight, immutable single-round target.
 * Minted opaque at beginRun and persisted BEFORE the caller sees it; `thinkingId` starts empty
 * and is fixed exactly once by the exact START receipt (empty → one fixed ID; conflict refused).
 * finishRun releases only the execution slot, never the binding; reset/disabled/expiry invalidate it.
 */
export interface ReplyBinding {
	token: string;
	runId: string;
	conversationId: string;
	serverNamespace: string;
	generation: number;
	thinkingId?: string;
	createdAt: string;
	expiresAt: string;
	authorizationEpoch?: string;
	nativeAliases?: NativeAlias[];
}
/**
 * #404: binding lease + capacity, locked by reply-bind tests and recorded in the implement manifest.
 * 8d covers a normal run plus the existing 7d requestId confirmation window; authorization
 * expiry/reset still revoke eligibility. Live = unexpired + current generation; only live bindings
 * count toward the cap, and full capacity refuses new runs explicitly (never silent eviction,
 * never unbounded growth, never early eviction of a live binding).
 */
export const REPLY_BINDING_TTL_MS = 8 * 24 * 60 * 60 * 1000;
export const REPLY_BINDING_MAX_LIVE_PER_CONVERSATION = 1024;
export interface BoundConversationRun {
	readonly conversationId: string;
	readonly generation: number;
	readonly contextKey: string;
	/** #404: frozen opaque reply-binding token for this run (AICHAT_RUN_BIND value), persisted before return. */
	readonly replyToken: string;
	readonly nativeState: ConversationRecord['nativeState'];
	/** Synchronous, side-effect-free gate checked immediately before native submission. */
	assertCurrent(): void;
	/** Exact already-submitted Codex turn only; never authorizes new input or state writes. */
	assertReplySettlement(ref: NativeRef): void;
	saveNativeState(provider: Provider, state: Record<string, unknown>): void;
	registerNativeAlias(provider: Provider, id: string, runtimeScope?: string): void;
	registerNative(provider: Provider, id: string, state?: Record<string, unknown>, runtimeScope?: string): void;
	saveRecovery(value: RecoveryData): void;
}
export interface ResetReceipt { reset: true; generation: number; executionPaused: boolean }
interface StoredResetReceipt { digest: string; receipt: ResetReceipt }
interface Snapshot { version: 1; sources: Record<string, string>; records: ConversationRecord[]; revokedKeys?: string[]; revokedAliases?: NativeAlias[]; resetReceipts?: StoredResetReceipt[] }
export interface ConversationStoreOptions {
	home: string;
	serverNamespace: string;
	activeUids: ReadonlySet<string>;
	/** Required to assign a legacy bind-token to exactly one provider; never guess CC vs OpenClaw. */
	activeProviders?: ReadonlyMap<string, Provider>;
	/** Injectable disk failure before rename; used to prove no uncommitted binding becomes visible. */
	beforePersist?: () => void;
}
const validProvider = (value: unknown): value is Provider => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value);
const LEGACY = ['bind-tokens.json', 'opencode/sessions.json', 'codex/sessions.json', 'cc/sessions.json'] as const;
const validId = (s: unknown): s is string => typeof s === 'string' && s.length > 0 && s.length <= 4096;
const digest = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const identityKey = (ns: string, uid: string, room: string): string => JSON.stringify([ns, uid, room]);
const aliasKey = (a: NativeAlias): string => JSON.stringify([a.provider, a.runtimeScope ?? '', a.id]);
const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

const codexThreadPending = (record: ConversationRecord): boolean => {
	const state = record.nativeState.codex;
	return validId(state?.threadId) && (!validId(state.workspace) || !isAbsolute(state.workspace) ||
		!validId(state.promptHash) || !/^[0-9a-f]{64}$/.test(state.promptHash));
};

const ccCwdPending = (record: ConversationRecord): boolean => {
	const state = record.nativeState.cc;
	return validId(state?.sessionId) && (state.cwdConfirmationRequired === true || !validId(state.workspace));
};

/** #382: the room's own run proved its persisted CC session cannot be resumed (native history lost). */
const ccResumeBroken = (record: ConversationRecord): boolean =>
	record.ccResumeFailure !== undefined && record.ccResumeFailure.generation === record.generation &&
	record.ccResumeFailure.sessionId === record.nativeState.cc?.sessionId;

/** #343: 把持久化暂停态翻译成可解释原因，用户通告与运维排查据此区分「可离线核验恢复 / 证据不足 / 停止未确认」。
 * 'occupied' = 会话健康、只是被当前运行占用（正常排队，不通告）；undefined = 可正常触发。 */
export type SuspensionReason =
	| 'cc-original-cwd-unconfirmed' // 旧迁移格式：sessionId 已绑定并显式等待 owner 离线核验原 cwd（confirm-cc-cwd）
	| 'cc-original-cwd-missing' // 前门控残留：sessionId 在场但原 cwd 从未被持久化（#343 现场），需证据或 owner 重置
	| 'cc-native-history-lost' // #382：ready 会话真实轮次证明不可续（原生历史丢失，No conversation found），重试无法恢复，仅 owner 重置重建
	| 'codex-original-thread-unconfirmed'
	| 'stop-unconfirmed'
	| 'occupied'
	| 'disabled';

export function suspensionReason(record: ConversationRecord | undefined): SuspensionReason | undefined {
	if (!record || record.state === 'ready') return record && executionRuns(record).length ? 'occupied' : undefined;
	if (record.state === 'disabled') return 'disabled';
	if (record.state === 'stop_unconfirmed') return 'stop-unconfirmed';
	if (record.pendingRuns?.length) return 'occupied'; // suspended+pendingRuns = 取消进行中的瞬态
	if (ccCwdPending(record)) return record.nativeState.cc?.cwdConfirmationRequired === true
		? 'cc-original-cwd-unconfirmed' : 'cc-original-cwd-missing';
	if (codexThreadPending(record)) return 'codex-original-thread-unconfirmed';
	if (ccResumeBroken(record)) return 'cc-native-history-lost';
	return undefined;
}

/** One synchronous, atomic JSON writer; callers must hold the one-process-per-home lease before construction. */
export class ConversationStore {
	private readonly path: string;
	private snapshot: Snapshot;
	private readonly byIdentity = new Map<string, ConversationRecord>();
	private readonly byKey = new Map<string, ConversationRecord>();
	private readonly byAlias = new Map<string, ConversationRecord>();
	private closed = false;

	constructor(private readonly options: ConversationStoreOptions) {
		if (!validId(options.serverNamespace)) throw new Error('serverNamespace required');
		if ([...(options.activeProviders?.values() ?? [])].some((provider) => !validProvider(provider))) throw new Error('invalid provider');
		this.path = join(options.home, 'conversations.json');
		const existing = existsSync(this.path);
		if (existing) {
			this.snapshot = this.readSnapshot();
			this.verifySources(this.snapshot.sources);
		} else {
			this.snapshot = this.importLegacy();
			this.persist(this.snapshot);
		}
		this.index(this.snapshot);
		if (existing && Object.keys(this.snapshot.sources).length) {
			// An identity may have been disabled during the first upgrade. Import its untouched
			// backup only after activation; never make inactive legacy credentials addressable.
			const newlyActive = this.importLegacy();
			if (JSON.stringify(newlyActive.sources) !== JSON.stringify(this.snapshot.sources))
				throw new Error('legacy sources changed after migration');
			const missing = newlyActive.records.filter((r) => !this.byIdentity.has(identityKey(r.serverNamespace, r.identityId, r.roomId)));
			if (missing.length) this.commit([...this.snapshot.records, ...missing]);
		}
		// Upgrade the staged native flag before exposing any current or old-generation alias.
		if (this.snapshot.records.some((r) => r.nativeState.codex?.nativeControls === true && !r.replyBindingRequired))
			this.commit(this.snapshot.records.map((r) => r.nativeState.codex?.nativeControls === true ? { ...r, replyBindingRequired: true } : r));
		// Persist the legacy CC cwd gate even for snapshots created before this safety check.
		// A process restart is not evidence that a native run stopped.
		if (this.snapshot.records.some((r) => (executionRuns(r).length && r.state !== 'stop_unconfirmed') ||
			((ccCwdPending(r) || codexThreadPending(r)) && r.state === 'ready'))) {
			this.commit(this.snapshot.records.map((r) => executionRuns(r).length ? { ...r, state: 'stop_unconfirmed' }
				: (ccCwdPending(r) || codexThreadPending(r)) && r.state === 'ready' ? { ...r, state: 'suspended' } : r));
		}
	}

	/** Stop accepting late driver writes before releasing the single-writer lease. */
	close(): void { this.closed = true; }

	get(identityId: string, roomId: string): ConversationRecord | undefined {
		const record = this.byIdentity.get(identityKey(this.options.serverNamespace, identityId, roomId));
		return record ? copy(record) : undefined;
	}

	/**
	 * #424: roomIds of one identity whose persisted native state binds a live
	 * session of `provider` (string `sessionId` present). Used to notify the
	 * related chatrooms when the persona behind the frozen prompt changes —
	 * only bound rooms hold a stale session; unbound rooms build fresh next turn.
	 */
	roomsWithNativeSession(identityId: string, provider: Provider): string[] {
		const rooms: string[] = [];
		for (const record of this.snapshot.records) {
			if (record.identityId !== identityId) continue;
			const state = record.nativeState[provider];
			if (state && typeof state === 'object' && 'sessionId' in state && typeof state.sessionId === 'string' && state.sessionId)
				rooms.push(record.roomId);
		}
		return rooms;
	}

	/** Old OpenClaw records have no workspace locator: conservatively claim the global prompt
	 * across conversations, including pending recovery retained after reset/restart. */
	assertOpenclawPromptOwner(conversationId: string, identityId: string): void {
		if (!validId(conversationId) || !validId(identityId) ||
			!this.snapshot.records.some((r) => r.conversationId === conversationId && r.identityId === identityId && r.adapterInstanceId === 'openclaw'))
			throw new Error('invalid OpenClaw prompt owner');
		for (const record of this.snapshot.records) {
			if (record.conversationId === conversationId) continue;
			if ((record.nativeState.openclaw && record.identityId !== identityId) ||
				(record.state !== 'ready' && record.pendingRuns?.some((run) => {
					const value = run.recovery?.value;
					return value && typeof value === 'object' && 'provider' in value && value.provider === 'openclaw';
				}))) throw new Error('PROMPT_SCOPE_CONFLICT: OpenClaw global AGENTS.md belongs to another identity or an unconfirmed run');
		}
	}

	/** Check persisted OpenCode owners on every run, including after restart and legacy import. */
	assertOpencodeDirectoryOwner(conversationId: string, directory: string): void {
		if (!validId(conversationId) || !isAbsolute(directory)) throw new Error('invalid OpenCode directory claim');
		const canonical = (path: string): string => {
			const normalized = resolve(path);
			let physical: string;
			try { physical = realpathSync.native(normalized); }
			catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
				physical = normalized; // An absent legacy directory cannot be a current symlink.
			}
			return process.platform === 'win32' ? physical.toLowerCase() : physical;
		};
		const wanted = canonical(directory);
		for (const record of this.snapshot.records) {
			if (record.conversationId === conversationId) continue;
			const directories = [record.nativeState.opencode?.directory,
				...(record.pendingRuns ?? []).map((run) => {
					const recovery = run.recovery?.value;
					return recovery && typeof recovery === 'object' && 'provider' in recovery && recovery.provider === 'opencode' &&
						'directory' in recovery ? recovery.directory : undefined;
				})];
			if (directories.some((prior) => typeof prior === 'string' && canonical(prior) === wanted))
				throw new Error('PROMPT_SCOPE_CONFLICT: OpenCode directory belongs to another conversation');
		}
	}

	getOrCreate(identityId: string, roomId: string): ConversationRecord {
		if (this.closed) throw new Error('conversation store closed');
		this.assertActive(identityId);
		if (!validId(roomId)) throw new Error('invalid roomId');
		const previous = this.get(identityId, roomId);
		if (previous) {
			if (this.options.activeProviders?.has(identityId) && previous.adapterInstanceId !== this.options.activeProviders.get(identityId))
				throw new Error('activated provider changed for existing conversation');
			return previous;
		}
		const record: ConversationRecord = {
			conversationId: randomUUID(), serverNamespace: this.options.serverNamespace,
			identityId, roomId, adapterInstanceId: this.options.activeProviders?.get(identityId) ?? identityId,
			generation: 1, contextKey: randomBytes(32).toString('hex'), state: 'ready',
			nativeAliases: [], nativeState: {},
		};
		this.commit([...this.snapshot.records, record]);
		return copy(record);
	}

	/** A short synchronous transaction; no driver or network operation runs while changing the binding. */
	reset(identityId: string, roomId: string, requestId?: string, bearer?: string): ConversationRecord {
		if ((requestId === undefined) !== (bearer === undefined)) throw new Error('reset receipt requires requestId and bearer');
		let receiptDigest: string | undefined;
		if (requestId !== undefined && bearer !== undefined) {
			receiptDigest = this.receiptDigest(bearer, requestId);
			if (this.snapshot.resetReceipts?.some((r) => r.digest === receiptDigest)) throw new Error('duplicate reset requestId');
			// ponytail: fail closed after 1024 lifetime reset receipts rather than evict a still-retriable
			// revoked bearer; add durable expiry/compaction with an explicit retry window before raising this ceiling.
			if ((this.snapshot.resetReceipts?.length ?? 0) >= 1024) throw new Error('reset receipt capacity exceeded');
		}
		const old = this.get(identityId, roomId) ?? this.newRecord(identityId, roomId);
		if (hasUnconfirmedCcCompact(old)) throw new Error('CC_COMPACT_FENCED');
		if (hasUnconfirmedNativeReset(old)) throw new Error('OPENCLAW_RESET_FENCED');
		if (this.options.activeProviders?.has(identityId) && old.adapterInstanceId !== this.options.activeProviders.get(identityId))
			throw new Error('activated provider changed for existing conversation');
		if (!Number.isSafeInteger(old.generation + 1)) throw new Error('generation exhausted');
		const record: ConversationRecord = { ...old, generation: old.generation + 1,
			contextKey: randomBytes(32).toString('hex'), nativeAliases: [], nativeState: {},
			// #404: the generation bump supersedes every prior reply binding; drop them in the same commit.
			replyBindings: [],
			state: old.pendingRuns?.length || old.state === 'stop_unconfirmed' ? 'stop_unconfirmed'
				: ccCwdPending(old) || codexThreadPending(old) || ccResumeBroken(old) ? 'ready' : old.state };
		const records = this.snapshot.records.some((r) => r.conversationId === old.conversationId)
			? this.snapshot.records.map((r) => r.conversationId === old.conversationId ? record : r)
			: [...this.snapshot.records, record];
		this.commit(records, {
			revokedKeys: [...(this.snapshot.revokedKeys ?? []), old.contextKey],
			revokedAliases: [...(this.snapshot.revokedAliases ?? []), ...old.nativeAliases],
			...(receiptDigest ? { resetReceipts: [...(this.snapshot.resetReceipts ?? []), {
				digest: receiptDigest, receipt: { reset: true as const, generation: record.generation,
					executionPaused: record.state !== 'ready' },
			}] } : {}),
		});
		return copy(record);
	}

	/** Native controls share this store's atomic writer; there is deliberately no mutation retry queue. */
	prepareControl(uid: string, room: string, requestId: string, fingerprint: string, authorizationEpoch: string | null): { fresh: boolean; entry: ControlEntry } {
		if (![requestId, fingerprint].every(validId) || (authorizationEpoch !== null && !validId(authorizationEpoch))) throw new Error('invalid control');
		const r = this.getOrCreate(uid, room);
		// Only ordinary Codex DMs have no requested group epoch. Commands still require one at ingress.
		if (authorizationEpoch === null && r.adapterInstanceId !== 'codex') throw new Error('invalid control');
		const prior = r.controls?.find((c) => c.requestId === requestId);
		if (prior) {
			if (prior.fingerprint !== fingerprint || prior.authorizationEpoch !== authorizationEpoch) throw new Error('request_id_conflict');
			return { fresh: false, entry: copy(prior) };
		}
		// ponytail: JSON snapshots retain 10000 lifetime mutation tombstones per conversation; require explicit archival before raising this full-write ceiling.
		if ((r.controls?.length ?? 0) >= 10000) throw new Error('control_journal_capacity');
		const entry: ControlEntry = { requestId, fingerprint, authorizationEpoch, generation: r.generation, state: 'prepared' };
		r.controls = [...(r.controls ?? []), entry]; this.replace(r);
		return { fresh: true, entry: copy(entry) };
	}
	getControl(uid: string, room: string, requestId: string): ControlEntry | undefined {
		return this.get(uid, room)?.controls?.find((c) => c.requestId === requestId);
	}
	private controlRecord(uid: string, room: string, requestId: string): { r: ConversationRecord; c: ControlEntry } {
		const r = this.get(uid, room), c = r?.controls?.find((item) => item.requestId === requestId);
		if (!r || !c) throw new Error('control not prepared');
		return { r, c };
	}
	submitControl(uid: string, room: string, requestId: string, ref?: NativeRef, nativeReset = false): void {
		const { r, c } = this.controlRecord(uid, room, requestId);
		if (r.generation !== c.generation || c.state !== 'prepared') throw new Error('STALE_GENERATION');
		if (hasUnconfirmedCcCompact(r)) throw new Error('CC_COMPACT_FENCED');
		if (hasUnconfirmedNativeReset(r)) throw new Error('OPENCLAW_RESET_FENCED');
		if (nativeReset) {
			const recovery = c.recovery?.value as { key?: unknown; previousSessionId?: unknown } | undefined;
			const prior = r.nativeState.openclaw;
			if (r.adapterInstanceId !== 'openclaw' || !validId(prior?.nativeRef) || !validId(recovery?.key) ||
				recovery?.previousSessionId !== ref?.sessionId || (ref && (!validId(ref.sessionId) || Object.keys(ref).length !== 1 ||
					ref.sessionId.includes(prior.nativeRef) || (validId(prior.token) && ref.sessionId.includes(prior.token)))))
				throw new Error('OpenClaw reset session mismatch');
			c.mayHaveResetNativeSession = true; // Persist before the native request can reach the gateway.
		}
		if (ref) c.nativeRef = copy(ref);
		c.state = 'submitted'; this.replace(r);
	}
	submitCcCompact(uid: string, room: string, requestId: string, sessionId: string, inputId: string): void {
		this.assertProvider('cc', uid);
		if (!validId(sessionId) || !validId(inputId)) throw new Error('invalid CC compact locator');
		const { r, c } = this.controlRecord(uid, room, requestId);
		if (r.generation !== c.generation || c.state !== 'prepared') throw new Error('STALE_GENERATION');
		if (r.adapterInstanceId !== 'cc' || r.nativeState.cc?.sessionId !== sessionId) throw new Error('CC compact session mismatch');
		if (hasUnconfirmedCcCompact(r)) throw new Error('CC_COMPACT_FENCED');
		if (r.state !== 'ready' || executionRuns(r).length) throw new Error('conversation paused or occupied');
		c.state = 'submitted';
		c.nativeRef = { sessionId };
		c.ccCompactInputId = inputId;
		c.ccCompactFence = true;
		this.replace(r);
	}
	/** Only the caller that established containment (or proved no spawn) may release this fence. */
	releaseCcCompact(uid: string, room: string, requestId: string, inputId: string, receipt?: AgentCapabilityResult): void {
		this.assertProvider('cc', uid);
		const { r, c } = this.controlRecord(uid, room, requestId);
		if (r.generation !== c.generation || c.ccCompactFence !== true || c.ccCompactInputId !== inputId)
			throw new Error('CC compact fence ownership mismatch');
		delete c.ccCompactFence;
		if (receipt) {
			// A live owned closer can settle its verified outcome even after the server watchdog reported unknown.
			if (c.receipt?.status === 'unknown' && ['completed', 'noop', 'failed'].includes(receipt.status)) receipt = { ...receipt, reconciled: true };
			this.writeControlReceipt(r, c, { ...receipt, phase: 'outcome' }, true);
		} else this.replace(r);
	}
	/** A confirmed idle Clear advances the native handle and settles the original request in one write. */
	completeCcClear(uid: string, room: string, requestId: string, inputId: string, newSessionId: string, workspace: string): AgentCapabilityResult {
		this.assertProvider('cc', uid);
		const { r, c } = this.controlRecord(uid, room, requestId);
		const previous = r.nativeState.cc;
		const oldSessionId = c.nativeRef?.sessionId;
		if (r.generation !== c.generation || c.ccCompactFence !== true || c.ccCompactInputId !== inputId ||
			!oldSessionId || previous?.sessionId !== oldSessionId || previous.workspace !== workspace ||
			r.state !== 'ready' || executionRuns(r).length || (c.receipt && c.receipt.status !== 'unknown'))
			throw new Error('CC clear fence ownership mismatch');
		const generation = r.generation + 1;
		if (!Number.isSafeInteger(generation) || newSessionId.toLowerCase() === oldSessionId.toLowerCase()) throw new Error('invalid CC clear target');
		const state = { sessionId: newSessionId, workspace };
		this.assertCcNativeWrite('cc', state);
		const receipt: AgentCapabilityResult = { status: 'completed', phase: 'outcome', generation: String(r.generation),
			nativeRef: { sessionId: oldSessionId }, effect: { kind: 'reset', sessionId: newSessionId, generation: String(generation) },
			...(c.receipt?.status === 'unknown' ? { reconciled: true } : {}) };
		const { contextKey, nativeAliases } = r;
		delete c.ccCompactFence;
		c.state = 'settled'; c.receipt = receipt;
		Object.assign(r, { generation, contextKey: randomBytes(32).toString('hex'), nativeAliases: [], nativeState: { cc: state }, replyBindings: [] });
		this.commit(this.snapshot.records.map(item => item.conversationId === r.conversationId ? r : item), {
			revokedKeys: [...(this.snapshot.revokedKeys ?? []), contextKey],
			revokedAliases: [...(this.snapshot.revokedAliases ?? []), ...nativeAliases],
		});
		return copy(receipt);
	}
	saveControlRecovery(uid: string, room: string, requestId: string, recovery: RecoveryData): void {
		this.assertRecovery(recovery);
		const { r, c } = this.controlRecord(uid, room, requestId); c.recovery = copy(recovery); this.replace(r);
	}
	recordControl(uid: string, room: string, requestId: string, result: AgentCapabilityResult): AgentCapabilityResult {
		const { r, c } = this.controlRecord(uid, room, requestId);
		return this.writeControlReceipt(r, c, result);
	}
	private writeControlReceipt(r: ConversationRecord, c: ControlEntry, result: AgentCapabilityResult, fenceReleased = false): AgentCapabilityResult {
		const old = c.receipt;
		const retain = (receipt: AgentCapabilityResult) => {
			if (fenceReleased) this.replace(r);
			return copy(receipt);
		};
		if (old && !['accepted', 'unknown'].includes(old.status)) return retain(old);
		if (result.generation !== undefined && result.generation !== String(c.generation)) throw new Error('control generation conflict');
		if (c.nativeRef && result.nativeRef && Object.entries(c.nativeRef).some(([k, v]) =>
			result.nativeRef![k as keyof NativeRef] !== undefined && result.nativeRef![k as keyof NativeRef] !== v)) throw new Error('native reference conflict');
		if (c.mayHaveResetNativeSession && result.status === 'failed') {
			if (result.generation !== String(c.generation) || result.nativeRef?.sessionId !== c.nativeRef?.sessionId)
				throw new Error('OpenClaw reset denial evidence required');
			// IM may already have received a transient unknown from the reset's own read.
			result = { ...result, reconciled: true };
		}
		const source = c.recovery?.value as { provider?: string; kind?: string; requestId?: string } | undefined;
		const exactCompactAck = (receipt: AgentCapabilityResult) => source?.provider === 'codex' && source.kind === 'compact' &&
			source.requestId === c.requestId && receipt.generation === String(c.generation) && c.nativeRef?.sessionId &&
			receipt.nativeRef?.sessionId === c.nativeRef.sessionId && (receipt.status === 'accepted' && receipt.phase === 'accepted' ||
				receipt.status === 'unknown' && receipt.error === COMPACT_SUBMITTED_UNCONFIRMED);
		// Transport or cleanup loss can't erase an exact ACK already received; it still proves no effect.
		if (old?.status === 'accepted' && result.status === 'unknown' && result.error !== 'authorization_changed' && exactCompactAck(old)) {
			result = { ...result, framework: old.framework ?? result.framework, error: COMPACT_SUBMITTED_UNCONFIRMED };
		}
		if (old?.status === 'unknown') {
			if (old.error !== 'authorization_changed' && old.error !== COMPACT_SUBMITTED_UNCONFIRMED && exactCompactAck(result)) {
				c.receipt = { ...old, framework: result.framework ?? old.framework, error: COMPACT_SUBMITTED_UNCONFIRMED };
				this.replace(r); return copy(c.receipt);
			}
			if (!result.reconciled || !['completed', 'failed', 'noop'].includes(result.status)) return retain(old);
			if (!result.nativeRef && !result.effect && !(c.mayHaveResetNativeSession && result.status === 'failed'))
				throw new Error('reconciliation evidence required');
		}
		if (result.nativeRef) c.nativeRef = { ...c.nativeRef, ...result.nativeRef };
		c.receipt = { ...result, generation: String(c.generation), ...(c.nativeRef ? { nativeRef: c.nativeRef } : {}) };
		if (result.status !== 'accepted') c.state = 'settled';
		this.replace(r); return copy(c.receipt);
	}
	assertGeneration(uid: string, room: string, generation: number): ConversationRecord {
		const r = this.get(uid, room);
		if (this.closed || !r || r.generation !== generation) throw new Error('STALE_GENERATION');
		if (r.state === 'disabled') throw new Error('conversation disabled');
		return r;
	}
	saveControlNativeState(uid: string, room: string, generation: number, provider: Provider, state: Record<string, unknown>): void {
		this.assertProvider(provider, uid);
		const r = this.assertGeneration(uid, room, generation);
		if (hasUnconfirmedNativeReset(r)) throw new Error('OPENCLAW_RESET_FENCED');
		this.assertCodexNativeWrite(r, provider, state); this.assertCcNativeWrite(provider, state);
		r.nativeState[provider] = copy(state); this.replace(r);
	}
	selectModel(uid: string, room: string, generation: number, model: { providerID: string; modelID: string }): void {
		if (!validId(model.providerID) || !validId(model.modelID)) throw new Error('invalid model');
		const r = this.assertGeneration(uid, room, generation);
		if (hasUnconfirmedNativeReset(r)) throw new Error('OPENCLAW_RESET_FENCED');
		r.selectedModel = copy(model); this.replace(r);
	}
	replaceNativeSession(uid: string, room: string, generation: number, provider: Provider, id: string, state: Record<string, unknown>, expectedModel?: ConversationRecord['selectedModel'] | null, resetRequestId?: string): ConversationRecord {
		this.assertProvider(provider, uid);
		const old = this.assertGeneration(uid, room, generation);
		if (hasUnconfirmedCcCompact(old)) throw new Error('CC_COMPACT_FENCED');
		if (hasUnconfirmedNativeReset(old, resetRequestId)) throw new Error('OPENCLAW_RESET_FENCED');
		if (expectedModel !== undefined && ((expectedModel !== null && (!validId(expectedModel.providerID) || !validId(expectedModel.modelID))) ||
			(old.selectedModel?.providerID ?? null) !== (expectedModel?.providerID ?? null) ||
			(old.selectedModel?.modelID ?? null) !== (expectedModel?.modelID ?? null))) throw new Error('MODEL_SELECTION_CONFLICT');
		if (!validId(id) || !Number.isSafeInteger(generation + 1)) throw new Error('invalid native reset');
		if (provider === 'opencode') this.assertOpencodeDirectoryOwner(old.conversationId, state.directory as string);
		if (provider === 'openclaw') {
			const c = old.controls?.find(c => c.requestId === resetRequestId && c.generation === generation && c.mayHaveResetNativeSession);
			const prior = old.nativeState.openclaw;
			const recovery = c?.recovery?.value as { key?: unknown; previousSessionId?: unknown; sessionId?: unknown } | undefined;
			if (!c || (c.receipt && c.receipt.status !== 'unknown') || !validId(recovery?.key) || recovery.previousSessionId !== c.nativeRef?.sessionId ||
				prior?.nativeRef !== id || state.nativeRef !== id || state.token !== prior.token || !validId(state.sessionId) ||
				state.sessionId !== recovery.sessionId || state.sessionId === recovery.previousSessionId || state.sessionId === prior.sessionId ||
				state.sessionId.includes(id) || (validId(prior.token) && state.sessionId.includes(prior.token)))
				throw new Error('OpenClaw reset fence ownership mismatch');
			// Persist the successful receipt together with the new generation, not in a later write.
			c.receipt = { status: 'completed', phase: 'outcome', generation: String(generation), nativeRef: c.nativeRef,
				effect: { kind: 'reset', sessionId: state.sessionId, generation: String(generation + 1) }, reconciled: true };
			c.state = 'settled';
		}
		const r: ConversationRecord = { ...old, generation: generation + 1, contextKey: randomBytes(32).toString('hex'),
			state: 'ready', detachedGenerations: [...(old.detachedGenerations ?? []), generation],
			// OpenClaw reuses its CLI alias: only an exact run lease may now choose its generation.
			...(provider === 'openclaw' ? { replyBindingRequired: true } : {}),
			nativeState: { [provider]: copy(state) }, nativeAliases: provider === 'openclaw' ? old.nativeAliases : [{ provider, id }],
			replyBindings: (old.replyBindings ?? []).filter((b) => b.thinkingId && b.authorizationEpoch &&
				(old.pendingRuns ?? []).some((run) => run.runId === b.runId)).map((b) => ({ ...b,
					nativeAliases: b.generation === generation ? copy(old.nativeAliases) : b.nativeAliases })) };
		this.assertCodexNativeWrite(r, provider, state);
		this.commit(this.snapshot.records.map((item) => item.conversationId === r.conversationId ? r : item), {
			revokedKeys: [...(this.snapshot.revokedKeys ?? []), old.contextKey],
			...(provider === 'openclaw' ? {} : { revokedAliases: [...(this.snapshot.revokedAliases ?? []), ...old.nativeAliases] }),
		});
		return copy(r);
	}
	/** Old aliases never resolve generally; only an exact leased reply token may settle its own target. */
	resolveReplyContext(token: string, candidates: readonly ContextCandidate[]): ConversationRecord | undefined {
		const b = this.resolveReplyBinding(token);
		if (!b || !candidates.length) return undefined;
		const r = this.snapshot.records.find((item) => item.conversationId === b.conversationId);
		if (!r || !this.visible(r)) return undefined;
		if (b.generation === r.generation) return this.resolveCandidates(candidates);
		if (!candidates.every((c) => 'provider' in c && b.nativeAliases?.some((a) =>
			a.provider === c.provider && a.id === c.nativeId && (c.runtimeScope === undefined || a.runtimeScope === c.runtimeScope)))) return undefined;
		return { ...copy(r), generation: b.generation };
	}

	getResetReceipt(bearer: string, requestId: string): ResetReceipt | undefined {
		const digest = this.receiptDigest(bearer, requestId);
		const entry = this.snapshot.resetReceipts?.find((r) => r.digest === digest);
		return entry ? copy(entry.receipt) : undefined;
	}

	private receiptDigest(bearer: string, requestId: string): string {
		if (!validId(requestId) || requestId.length > 256 || typeof bearer !== 'string' || !bearer.length || bearer.length > 8192)
			throw new Error('invalid reset receipt binding');
		return createHash('sha256').update(JSON.stringify([bearer, requestId])).digest('hex');
	}

	beginRun(identityId: string, roomId: string, runId: string, options?: { authorizationEpoch?: string; nativeTurn?: NativeRef }): BoundConversationRun {
		if (!validId(runId)) throw new Error('invalid runId');
		const record = this.getOrCreate(identityId, roomId);
		if (hasUnconfirmedCcCompact(record)) throw new Error('CC_COMPACT_FENCED');
		if (hasUnconfirmedNativeReset(record)) throw new Error('OPENCLAW_RESET_FENCED');
		if (record.state !== 'ready' || (!options?.nativeTurn && executionRuns(record).length)) throw new Error('conversation paused or occupied');
		if (this.snapshot.records.some((r) => r.pendingRuns?.some((run) => run.runId === runId))) throw new Error('duplicate runId');
		record.pendingRuns = [...(record.pendingRuns ?? []), { runId, generation: record.generation, startedAt: new Date().toISOString(),
			...(options?.nativeTurn ? { recovery: { version: 1, value: { provider: record.adapterInstanceId, ...options.nativeTurn } } } : {}) }];
		// #404: mint the opaque reply binding and persist it in the SAME commit as the run slot —
		// the token becomes visible only after this commit succeeds (disk failure → no usable target).
		record.replyBindings = this.prunedBindings(record, record.generation);
		if (record.replyBindings.length >= REPLY_BINDING_MAX_LIVE_PER_CONVERSATION)
			throw new Error('reply binding capacity exceeded; oldest live binding still valid, refusing new run');
		const now = new Date();
		const binding: ReplyBinding = { token: randomBytes(32).toString('hex'), runId,
			conversationId: record.conversationId, serverNamespace: this.options.serverNamespace,
			generation: record.generation, createdAt: now.toISOString(),
			expiresAt: new Date(now.getTime() + REPLY_BINDING_TTL_MS).toISOString(),
			...(options?.authorizationEpoch ? { authorizationEpoch: options.authorizationEpoch } : {}),
			nativeAliases: copy(record.nativeAliases) };
		if ((record.replyBindings ?? []).some((b) => b.token === binding.token || b.runId === runId))
			throw new Error('duplicate reply binding');
		record.replyBindings.push(binding);
		this.replace(record);
		const generation = record.generation, conversationId = record.conversationId;
		const current = (): ConversationRecord => {
			const r = this.byIdentity.get(identityKey(this.options.serverNamespace, identityId, roomId));
			if (this.closed || !r || r.conversationId !== conversationId || r.generation !== generation ||
				!r.pendingRuns?.some((run) => run.runId === runId)) throw new Error('STALE_GENERATION');
			if (r.state !== 'ready') throw new Error('conversation paused');
			if (hasUnconfirmedNativeReset(r)) throw new Error('OPENCLAW_RESET_FENCED');
			return r;
		};
		return {
			conversationId, generation, contextKey: record.contextKey, nativeState: copy(record.nativeState),
			replyToken: binding.token,
			assertCurrent: () => { current(); },
			assertReplySettlement: (ref) => {
				const target = this.resolveReplyBinding(binding.token);
				const context = this.resolveReplyContext(binding.token, [{ provider: 'codex', nativeId: ref.sessionId }]);
				const pending = context?.pendingRuns?.find((run) => run.runId === runId && run.generation === generation);
				const value = pending?.recovery?.value as { provider?: string; runId?: string; nativeRef?: NativeRef;
					submission?: { method?: string; requestId?: string; threadId?: string } } | undefined;
				if (this.closed || !validId(ref.turnId) || !context || context.adapterInstanceId !== 'codex' || context.state === 'disabled' ||
					context.conversationId !== conversationId || context.generation !== generation || !target || target.runId !== runId ||
					target.authorizationEpoch !== options?.authorizationEpoch ||
					value?.provider !== 'codex' || value.runId !== runId || value.nativeRef?.sessionId !== ref.sessionId || value.nativeRef.turnId !== ref.turnId ||
					value.submission?.method !== 'turn/start' || value.submission.requestId !== `${runId}:turn` || value.submission.threadId !== ref.sessionId)
					throw new Error('NATIVE_REPLY_SETTLEMENT_UNCONFIRMED');
				if (this.byIdentity.get(identityKey(this.options.serverNamespace, identityId, roomId))?.generation === generation) current();
			},
			saveNativeState: (provider, state) => {
				current(); this.assertProvider(provider, identityId);
				if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('invalid native state');
				const updated = copy(current()); this.assertCodexNativeWrite(updated, provider, state);
				this.assertCcNativeWrite(provider, state);
				updated.nativeState[provider] = copy(state); this.replace(updated);
			},
			registerNativeAlias: (provider, id, runtimeScope) => {
				current(); this.registerNative(provider, id, identityId, roomId, undefined, runtimeScope);
			},
			registerNative: (provider, id, state, runtimeScope) => {
				current(); this.registerNative(provider, id, identityId, roomId, state, runtimeScope);
			},
			saveRecovery: (value) => this.saveRecovery(runId, value),
		};
	}

	pendingRuns(): Array<PendingRun & { conversationId: string; identityId: string; roomId: string }> {
		return this.snapshot.records.flatMap((r) => (r.pendingRuns ?? []).map((run) =>
			({ ...copy(run), conversationId: r.conversationId, identityId: r.identityId, roomId: r.roomId })));
	}

	saveRecovery(runId: string, value: RecoveryData): void {
		this.assertRecovery(value);
		const record = this.snapshot.records.find((r) => r.pendingRuns?.some((run) => run.runId === runId));
		if (!record || this.closed) throw new Error('run no longer pending');
		const updated = copy(record);
		updated.pendingRuns!.find((run) => run.runId === runId)!.recovery = copy(value);
		this.replace(updated);
	}

	markCancelling(runId: string): void { this.updateRunState(runId, 'suspended'); }
	/**
	 * #382: a live run proved the persisted CC session non-resumable at runtime (native history lost).
	 * Only stamps the marker; the room suspends when finishRun releases the run, and only reset reopens it.
	 */
	markCcResumeBroken(runId: string, sessionId: string): void {
		if (!validId(sessionId)) throw new Error('invalid CC session');
		const record = this.snapshot.records.find((r) => r.pendingRuns?.some((run) => run.runId === runId));
		if (!record || this.closed) throw new Error('run no longer pending');
		if (record.adapterInstanceId !== 'cc' || record.nativeState.cc?.sessionId !== sessionId)
			throw new Error('CC resume failure session mismatch');
		this.replace({ ...copy(record), ccResumeFailure: { sessionId, generation: record.generation } });
	}
	markStopUnconfirmed(runId: string): void { this.updateRunState(runId, 'stop_unconfirmed'); }
	confirmStopped(runId: string): void { this.finishRun(runId); }
	finishRun(runId: string): void {
		const record = this.snapshot.records.find((r) => r.pendingRuns?.some((run) => run.runId === runId));
		if (!record || this.closed) throw new Error('run no longer pending');
		const updated = copy(record);
		updated.pendingRuns = updated.pendingRuns!.filter((run) => run.runId !== runId);
		const run = record.pendingRuns!.find((run) => run.runId === runId)!;
		if (!updated.detachedGenerations?.includes(run.generation))
			updated.state = executionRuns(updated).length && updated.state !== 'ready' ? 'stop_unconfirmed'
				: ccCwdPending(updated) || codexThreadPending(updated) || ccResumeBroken(updated) ? 'suspended' : 'ready';
		this.replace(updated);
	}
	private updateRunState(runId: string, state: 'suspended' | 'stop_unconfirmed'): void {
		const record = this.snapshot.records.find((r) => r.pendingRuns?.some((run) => run.runId === runId));
		if (!record || this.closed) throw new Error('run no longer pending');
		const run = record.pendingRuns!.find((r) => r.runId === runId)!;
		if (record.detachedGenerations?.includes(run.generation)) return;
		this.replace({ ...copy(record), state });
	}

	/**
	 * #404: fix the run's reply binding target from the exact START receipt (empty → one fixed ID).
	 * Same-ID repeat is idempotent (reconnect rebroadcast); a conflicting ID is refused and the
	 * binding stays unusable — no error reply is published and no uncommitted target is created.
	 * A receipt for a released (no longer pending) run is refused: late frames cannot adopt a target.
	 */
	confirmReplyBindingThinking(runId: string, thinkingId: string): ReplyBinding {
		if (!validId(runId) || typeof thinkingId !== 'string' || !thinkingId || thinkingId.length > 128)
			throw new Error('invalid reply binding confirmation');
		const record = this.snapshot.records.find((r) => r.pendingRuns?.some((run) => run.runId === runId));
		if (!record || this.closed) throw new Error('run no longer pending');
		const binding = (record.replyBindings ?? []).find((b) => b.runId === runId);
		if (!binding || binding.generation !== record.generation) throw new Error('no live reply binding for run');
		if (binding.thinkingId !== undefined) {
			if (binding.thinkingId !== thinkingId) throw new Error('conflicting START receipt for run');
			return copy(binding);
		}
		if (hasUnconfirmedNativeReset(record)) throw new Error('OPENCLAW_RESET_FENCED');
		const updated = copy(record);
		updated.replyBindings!.find((b) => b.runId === runId)!.thinkingId = thinkingId;
		this.replace(updated);
		return copy(updated.replyBindings!.find((b) => b.runId === runId)!);
	}

	/**
	 * #404: endpoint-side verification of a CLI-presented run binding. Returns the binding only when
	 * it is live (current generation), unexpired, names this server namespace, and already carries a
	 * fixed thinkingId; anything else (unknown/forged/expired/stale/unfixed/cross-namespace) yields
	 * undefined so the endpoint refuses without dispatch. Read-only: pruning happens on write paths.
	 */
	resolveReplyBinding(token: string): ReplyBinding | undefined {
		if (typeof token !== 'string' || !token) return undefined;
		const now = Date.now();
		for (const record of this.snapshot.records) {
			const binding = (record.replyBindings ?? []).find((b) => b.token === token);
			if (!binding) continue;
			if (binding.conversationId !== record.conversationId || (binding.generation !== record.generation &&
					!(record.detachedGenerations?.includes(binding.generation) && binding.authorizationEpoch && binding.nativeAliases?.length)) ||
				binding.serverNamespace !== this.options.serverNamespace || binding.thinkingId === undefined ||
				!binding.thinkingId || Number.isNaN(Date.parse(binding.expiresAt)) ||
				Date.parse(binding.expiresAt) <= now) return undefined;
			return copy(binding);
		}
		return undefined;
	}

	/** #404: drop only expired or superseded-generation bindings; live ones are never evicted early. */
	private prunedBindings(record: ConversationRecord, generation: number): ReplyBinding[] {
		const now = Date.now();
		return (record.replyBindings ?? []).filter((b) =>
			(b.generation === generation || record.detachedGenerations?.includes(b.generation)) && !Number.isNaN(Date.parse(b.expiresAt)) && Date.parse(b.expiresAt) > now);
	}
	private assertRecovery(value: RecoveryData): void {
		if (!value || !Number.isSafeInteger(value.version) || value.version < 1) throw new Error('invalid recovery');
		let encoded: string | undefined;
		try { encoded = JSON.stringify(value); } catch { /* cyclic */ }
		if (!encoded || Buffer.byteLength(encoded) > 65536 || JSON.stringify(JSON.parse(encoded)) !== encoded)
			throw new Error('invalid recovery');
	}

	contextKey(identityId: string, roomId: string): string { return this.getOrCreate(identityId, roomId).contextKey; }

	registerNative(provider: Provider, id: string, identityId: string, roomId: string,
		nativeState?: Record<string, unknown>, runtimeScope?: string): ConversationRecord {
		this.assertProvider(provider, identityId);
		if (!validId(id) || (runtimeScope !== undefined && !validId(runtimeScope))) throw new Error('invalid native alias');
		const prior = this.get(identityId, roomId);
		if (prior && hasUnconfirmedNativeReset(prior)) throw new Error('OPENCLAW_RESET_FENCED');
		if (prior && (prior.state !== 'ready' || executionRuns(prior).some((run) => run.generation !== prior.generation)))
			throw new Error('conversation paused');
		if (prior && this.options.activeProviders?.has(identityId) && prior.adapterInstanceId !== this.options.activeProviders.get(identityId))
			throw new Error('activated provider changed for existing conversation');
		const record = prior ?? this.newRecord(identityId, roomId);
		if (provider === 'codex' && record.codexThreadConfirmation?.generation === record.generation &&
			id !== record.codexThreadConfirmation.threadId) throw new Error('Codex confirmed thread cannot change alias');
		// Claude's sessionId restores --resume but is NOT a CLI capability credential. Only its bind token is.
		// #343: a resumable session must always be persisted WITH its original absolute cwd — a sessionId
		// saved alone recreates the unrecoverable suspended-for-missing-cwd state this ticket diagnosed.
		if (provider === 'cc' && nativeState && 'sessionId' in nativeState) {
			if (nativeState.sessionId !== id || !validId(nativeState.workspace) || !isAbsolute(nativeState.workspace) ||
				Object.keys(nativeState).some((k) => k !== 'sessionId' && k !== 'workspace'))
				throw new Error('invalid CC native state; persist sessionId with its absolute original workspace');
			if (this.snapshot.records.some((r) => r.conversationId !== record.conversationId && r.nativeState.cc?.sessionId === id)) {
				throw new Error('duplicate CC native session');
			}
			record.nativeState.cc = copy(nativeState);
			this.replace(record);
			return copy(record);
		}
		const alias: NativeAlias = { provider, id, ...(runtimeScope === undefined ? {} : { runtimeScope }) };
		if (this.snapshot.revokedAliases?.some((a) => aliasKey(a) === aliasKey(alias))) throw new Error('native alias revoked');
		const other = this.byAlias.get(aliasKey(alias));
		if (other && (other.conversationId !== record.conversationId || other.generation !== record.generation)) {
			throw new Error('native alias conflict');
		}
		// A driver may replace a dead native session or change workspace; revoke the old alias
		// in this SAME atomic commit, never leave a half-deleted binding on a failed write.
		record.nativeAliases = record.nativeAliases.filter((a) =>
			a.provider !== provider || (a.runtimeScope ?? '') !== (runtimeScope ?? '') || a.id === id);
		if (!record.nativeAliases.some((a) => aliasKey(a) === aliasKey(alias))) record.nativeAliases.push(alias);
		if (nativeState !== undefined) {
			if (!nativeState || typeof nativeState !== 'object' || Array.isArray(nativeState)) throw new Error('invalid native state');
			if (provider === 'opencode') this.assertOpencodeDirectoryOwner(record.conversationId, nativeState.directory as string);
			this.assertCodexNativeWrite(record, provider, nativeState);
			record.nativeState[provider] = copy(nativeState);
		}
		this.replace(record);
		return copy(record);
	}

	/** Agent-facing native writes cannot forge or discard an offline-confirmed frozen persona. */
	private assertCodexNativeWrite(record: ConversationRecord, provider: Provider, state: Record<string, unknown>): void {
		if (provider !== 'codex') return;
		const audit = record.codexThreadConfirmation;
		if (audit?.generation === record.generation) {
			const prior = record.nativeState.codex;
			if (state.threadId !== audit.threadId || state.workspace !== audit.workspace ||
				state.promptHash !== audit.promptHash || state.originalPrompt !== prior?.originalPrompt ||
				state.legacyConfirmationRequired !== false) throw new Error('Codex confirmed thread cannot change native provenance');
		} else if ('originalPrompt' in state || 'legacyConfirmationRequired' in state)
			throw new Error('Codex original prompt requires offline owner confirmation');
		if (state.nativeControls === true) record.replyBindingRequired = true;
	}

	/** #343: agent-facing CC native writes cannot persist a resumable session without its original cwd,
	 * nor re-arm the offline confirmation gate (only legacy import produces cwdConfirmationRequired). */
	private assertCcNativeWrite(provider: Provider, state: Record<string, unknown>): void {
		if (provider !== 'cc' || !('sessionId' in state)) return;
		if (!validId(state.sessionId) || !validId(state.workspace) || !isAbsolute(state.workspace) ||
			state.cwdConfirmationRequired === true)
			throw new Error('CC native session must be persisted with its absolute original workspace');
	}

	/** Offline-only owner approval recording; the caller must independently verify the owner and artifact. */
	confirmCcOriginalCwd(identityId: string, roomId: string, sessionId: string, generation: number,
		cwd: string, approvalRef: string, approvalSha256: string): ConversationRecord {
		if (!validId(identityId) || !validId(roomId) || !validId(sessionId) || !Number.isSafeInteger(generation) ||
			!validId(cwd) || !isAbsolute(cwd) || !validId(approvalRef) || !/^[0-9a-f]{64}$/.test(approvalSha256))
			throw new Error('invalid CC cwd confirmation');
		const record = this.get(identityId, roomId);
		if (!record || record.adapterInstanceId !== 'cc' || record.generation !== generation ||
			record.nativeState.cc?.sessionId !== sessionId || record.pendingRuns?.length)
			throw new Error('CC confirmation target changed or has a pending run');
		const state = record.nativeState.cc!;
		if (!ccCwdPending(record)) {
			if (record.state === 'ready' && state.workspace === cwd &&
				record.ccCwdConfirmation?.sessionId === sessionId && record.ccCwdConfirmation.generation === generation &&
				record.ccCwdConfirmation.approvalSha256 === approvalSha256 && record.ccCwdConfirmation.approvalRef === approvalRef) return record;
			throw new Error('CC cwd already trusted or conflicting confirmation');
		}
		if (record.state !== 'suspended') throw new Error('CC confirmation requires suspended state');
		const updated = copy(record);
		updated.nativeState.cc = { ...state, workspace: cwd, cwdConfirmationRequired: false };
		updated.ccCwdConfirmation = { sessionId, cwd, generation, approvalRef, approvalSha256,
			confirmedAt: new Date().toISOString() };
		updated.state = 'ready';
		this.replace(updated);
		return copy(updated);
	}

	/** Offline-only transition. Caller holds the exclusive lease and has independently verified owner identity. */
	confirmCodexOriginalThread(identityId: string, roomId: string, threadId: string, generation: number,
		workspace: string, originalPrompt: string, approvalRef: string, artifactSha256: string): ConversationRecord {
		if (!validId(identityId) || !validId(roomId) || !validId(threadId) || !Number.isSafeInteger(generation) || generation < 1 ||
			!validId(workspace) || !isAbsolute(workspace) || typeof originalPrompt !== 'string' || Buffer.byteLength(originalPrompt, 'utf8') > 65536 ||
			!/^https:\/\/[^\s\x00-\x1f]{1,2048}$/.test(approvalRef) || !/^[0-9a-f]{64}$/.test(artifactSha256))
			throw new Error('invalid Codex original-thread confirmation');
		const record = this.get(identityId, roomId);
		if (!record || record.adapterInstanceId !== 'codex' || record.generation !== generation ||
			record.nativeState.codex?.threadId !== threadId || record.pendingRuns?.length ||
			!record.nativeAliases.some((a) => a.provider === 'codex' && a.id === threadId))
			throw new Error('Codex confirmation target changed or has a pending run');
		const hash = createHash('sha256').update(originalPrompt).digest('hex');
		const audit = record.codexThreadConfirmation;
		if (audit?.generation === generation) {
			if (record.state === 'ready' && audit.threadId === threadId && audit.workspace === workspace &&
				audit.promptHash === hash && audit.approvalRef === approvalRef && audit.artifactSha256 === artifactSha256 &&
				record.nativeState.codex?.originalPrompt === originalPrompt) return record;
			throw new Error('Codex conflicting confirmation');
		}
		if (!codexThreadPending(record) || record.state !== 'suspended' ||
			Object.keys(record.nativeState.codex!).length !== 1 || !this.snapshot.sources['codex/sessions.json'])
			throw new Error('Codex confirmation requires suspended legacy {threadId} state');
		const updated = copy(record);
		updated.nativeState.codex = { threadId, workspace, originalPrompt, promptHash: hash, legacyConfirmationRequired: false };
		updated.codexThreadConfirmation = { threadId, workspace, promptHash: hash, generation, approvalRef, artifactSha256,
			confirmedAt: new Date().toISOString() };
		updated.state = 'ready';
		this.replace(updated);
		return copy(updated);
	}

	getNative(provider: Provider, identityId: string, roomId: string): Record<string, unknown> | undefined {
		const state = this.get(identityId, roomId)?.nativeState[provider];
		return state && Object.keys(state).length ? copy(state) : undefined;
	}

	/** Stable agent-facing bind token; the core key itself works for newly created rooms. */
	mintToken(identityId: string, roomId: string): string {
		this.assertActive(identityId);
		const provider = this.options.activeProviders?.get(identityId);
		if (provider !== 'openclaw' && provider !== 'cc') throw new Error('bind token requires an activated CC/OpenClaw identity');
		const record = this.getOrCreate(identityId, roomId);
		if (record.state !== 'ready' || record.pendingRuns?.some((run) => run.generation !== record.generation))
			throw new Error('conversation paused');
		const current = record.nativeAliases.find((alias) => alias.provider === provider);
		if (current) return current.id;
		const token = record.contextKey;
		const state = provider === 'openclaw' ? { token, nativeRef: `${token}:${bindingKey(identityId, roomId)}` } : undefined;
		this.registerNative(provider, token, identityId, roomId, state);
		return token;
	}

	resolveToken(provider: Provider, token: string): ConversationRecord | undefined {
		if ((provider !== 'openclaw' && provider !== 'cc') || !validId(token)) return undefined;
		return this.resolveCandidate({ provider, nativeId: token.toLowerCase() });
	}

	findNative(provider: Provider, id: string, runtimeScope?: string): ConversationRecord | undefined {
		return this.resolveCandidate({ provider, nativeId: id, ...(runtimeScope === undefined ? {} : { runtimeScope }) });
	}

	deleteNative(provider: Provider, identityId: string, roomId: string): void {
		this.assertProvider(provider, identityId);
		const record = this.get(identityId, roomId);
		if (record && (record.state !== 'ready' || record.pendingRuns?.some((run) => run.generation !== record.generation)))
			throw new Error('conversation paused');
		if (!record || (!record.nativeState[provider] && !record.nativeAliases.some((a) => a.provider === provider))) return;
		if (provider === 'codex' && record.codexThreadConfirmation?.generation === record.generation)
			throw new Error('Codex confirmed thread requires explicit reset');
		// CC delete means forget the resumable session, not the stable agent-facing bind token.
		if (provider === 'cc' && !record.nativeState.cc) return;
		delete record.nativeState[provider];
		if (provider !== 'cc') record.nativeAliases = record.nativeAliases.filter((a) => a.provider !== provider);
		this.replace(record);
	}

	resolveCandidate(candidate: ContextCandidate): ConversationRecord | undefined {
		if ('key' in candidate) return validId(candidate.key) ? this.visible(this.byKey.get(candidate.key)) : undefined;
		if (!validProvider(candidate.provider) || !validId(candidate.nativeId)) return undefined;
		if (candidate.runtimeScope !== undefined) return this.visible(this.byAlias.get(aliasKey({
			provider: candidate.provider, id: candidate.nativeId, runtimeScope: candidate.runtimeScope,
		})));
		// Unscoped legacy requests are valid only when their native ID has exactly one matching scope.
		const matches = this.snapshot.records.flatMap((r) => r.nativeAliases
			.filter((a) => a.provider === candidate.provider && a.id === candidate.nativeId).map(() => r));
		return matches.length === 1 ? this.visible(matches[0]) : undefined;
	}

	resolveCandidates(candidates: readonly ContextCandidate[]): ConversationRecord | undefined {
		if (!candidates.length || candidates.length > 8) return undefined;
		let found: ConversationRecord | undefined;
		for (const candidate of candidates) {
			const record = this.resolveCandidate(candidate);
			if (!record || (found && (record.conversationId !== found.conversationId || record.generation !== found.generation))) return undefined;
			found = record;
		}
		return found;
	}

	resolveLegacy(sessionKey: string): ConversationRecord | undefined {
		const parsed = parseSessionKey(sessionKey);
		return parsed && validProvider(parsed.agentType as Provider)
			? this.resolveCandidate({ provider: parsed.agentType as Provider, nativeId: parsed.id }) : undefined;
	}

	private visible(record: ConversationRecord | undefined): ConversationRecord | undefined {
		return record && this.options.activeUids.has(record.identityId) &&
			(!this.options.activeProviders?.has(record.identityId) ||
				this.options.activeProviders.get(record.identityId) === record.adapterInstanceId) ? copy(record) : undefined;
	}

	private newRecord(uid: string, room: string): ConversationRecord {
		this.assertActive(uid);
		if (!validId(room)) throw new Error('invalid roomId');
		return { conversationId: randomUUID(), serverNamespace: this.options.serverNamespace,
			identityId: uid, roomId: room, adapterInstanceId: this.options.activeProviders?.get(uid) ?? uid,
			generation: 1, contextKey: randomBytes(32).toString('hex'), state: 'ready', nativeAliases: [], nativeState: {} };
	}

	private assertActive(uid: string): void {
		if (!validId(uid) || !this.options.activeUids.has(uid)) throw new Error('identity not activated');
	}
	private assertProvider(provider: Provider, uid: string): void {
		this.assertActive(uid);
		if (!validProvider(provider) || (this.options.activeProviders?.has(uid) && this.options.activeProviders.get(uid) !== provider)) {
			throw new Error('provider does not own activated identity');
		}
	}
	private replace(record: ConversationRecord): void {
		const records = this.snapshot.records.filter((r) => r.conversationId !== record.conversationId);
		this.commit([...records, record]);
	}
	private commit(records: ConversationRecord[], additions: Partial<Snapshot> = {}): void {
		if (this.closed) throw new Error('conversation store closed');
		const next: Snapshot = { ...this.snapshot, ...additions, records };
		this.validate(next);
		this.persist(next);
		this.snapshot = next;
		this.index(next);
	}

	private readSnapshot(): Snapshot {
		const raw = JSON.parse(readFileSync(this.path, 'utf8')) as Snapshot;
		this.validate(raw);
		if (process.platform !== 'win32') chmodSync(this.path, 0o600);
		return raw;
	}
	private validate(data: Snapshot): void {
		if (!data || data.version !== 1 || !Array.isArray(data.records) || !data.sources ||
			typeof data.sources !== 'object' || Array.isArray(data.sources)) throw new Error('invalid conversation snapshot');
		if (data.resetReceipts !== undefined && (!Array.isArray(data.resetReceipts) || data.resetReceipts.length > 1024 ||
			new Set(data.resetReceipts.map((r) => r?.digest)).size !== data.resetReceipts.length ||
			data.resetReceipts.some((r) => !r || typeof r.digest !== 'string' || !/^[0-9a-f]{64}$/.test(r.digest) ||
				!r.receipt || r.receipt.reset !== true || !Number.isSafeInteger(r.receipt.generation) ||
				r.receipt.generation < 2 || typeof r.receipt.executionPaused !== 'boolean')))
			throw new Error('invalid reset receipts');
		if (data.revokedKeys !== undefined && (!Array.isArray(data.revokedKeys) || data.revokedKeys.some((k) => typeof k !== 'string' || !/^[0-9a-f]{64}$/.test(k)))) throw new Error('invalid revoked keys');
		if (data.revokedAliases !== undefined && (!Array.isArray(data.revokedAliases) || data.revokedAliases.some((a) => !a || !validProvider(a.provider) || !validId(a.id) || (a.runtimeScope !== undefined && !validId(a.runtimeScope))))) throw new Error('invalid revoked aliases');
		const ids = new Set<string>(), keys = new Set(data.revokedKeys ?? []), pairs = new Set<string>(),
			aliases = new Set((data.revokedAliases ?? []).map(aliasKey)), ccSessions = new Set<string>(), runs = new Set<string>(),
			replyTokens = new Set<string>();
		if (keys.size !== (data.revokedKeys?.length ?? 0) || aliases.size !== (data.revokedAliases?.length ?? 0)) throw new Error('duplicate revoked binding');
		for (const r of data.records) {
			if (!r || r.serverNamespace !== this.options.serverNamespace || !validId(r.identityId) || !validId(r.roomId) ||
				!validId(r.conversationId) || !validId(r.adapterInstanceId) || !/^[0-9a-f]{64}$/.test(r.contextKey) ||
				!Number.isSafeInteger(r.generation) || r.generation < 1 || !['ready', 'suspended', 'stop_unconfirmed', 'disabled'].includes(r.state) ||
				!Array.isArray(r.nativeAliases) || !r.nativeState || typeof r.nativeState !== 'object' || Array.isArray(r.nativeState) ||
				(r.pendingRuns !== undefined && !Array.isArray(r.pendingRuns))) throw new Error('invalid conversation record');
			if (r.replyBindingRequired !== undefined && r.replyBindingRequired !== true) throw new Error('invalid reply binding requirement');
			if (r.codexThreadConfirmation !== undefined && (!r.codexThreadConfirmation ||
				!validId(r.codexThreadConfirmation.threadId) || !validId(r.codexThreadConfirmation.workspace) ||
				!isAbsolute(r.codexThreadConfirmation.workspace) ||
				!/^[0-9a-f]{64}$/.test(r.codexThreadConfirmation.promptHash) ||
				!Number.isSafeInteger(r.codexThreadConfirmation.generation) || r.codexThreadConfirmation.generation < 1 ||
				r.codexThreadConfirmation.generation > r.generation ||
				!/^https:\/\/[^\s\x00-\x1f]{1,2048}$/.test(r.codexThreadConfirmation.approvalRef) ||
				!/^[0-9a-f]{64}$/.test(r.codexThreadConfirmation.artifactSha256) ||
				!validId(r.codexThreadConfirmation.confirmedAt))) throw new Error('invalid Codex confirmation audit');
			if (r.ccCwdConfirmation !== undefined && (!r.ccCwdConfirmation ||
				!validId(r.ccCwdConfirmation.sessionId) || !validId(r.ccCwdConfirmation.cwd) ||
				!Number.isSafeInteger(r.ccCwdConfirmation.generation) || r.ccCwdConfirmation.generation < 1 ||
				r.ccCwdConfirmation.generation > r.generation || !validId(r.ccCwdConfirmation.approvalRef) ||
				!/^[0-9a-f]{64}$/.test(r.ccCwdConfirmation.approvalSha256) ||
				!validId(r.ccCwdConfirmation.confirmedAt))) throw new Error('invalid CC cwd confirmation');
			if (r.ccResumeFailure !== undefined && (!r.ccResumeFailure || !validId(r.ccResumeFailure.sessionId) ||
				!Number.isSafeInteger(r.ccResumeFailure.generation) || r.ccResumeFailure.generation < 1 ||
				r.ccResumeFailure.generation > r.generation)) throw new Error('invalid CC resume failure marker');
			for (const run of r.pendingRuns ?? []) {
				if (!run || !validId(run.runId) || runs.has(run.runId) || !Number.isSafeInteger(run.generation) ||
					run.generation < 1 || run.generation > r.generation || !validId(run.startedAt) || Number.isNaN(Date.parse(run.startedAt)))
					throw new Error('invalid pending run');
				if (run.recovery !== undefined) this.assertRecovery(run.recovery);
				runs.add(run.runId);
			}
			if (r.state === 'ready' && executionRuns(r).some((run) => run.generation !== r.generation)) throw new Error('old run cannot be ready');
			if (r.detachedGenerations && (!Array.isArray(r.detachedGenerations) || r.detachedGenerations.some((g) => !Number.isSafeInteger(g) || g < 1 || g >= r.generation))) throw new Error('invalid detached generation');
			if (r.selectedModel && (!validId(r.selectedModel.providerID) || !validId(r.selectedModel.modelID))) throw new Error('invalid selected model');
			if (r.controls && (!Array.isArray(r.controls) || r.controls.length > 10000 || new Set(r.controls.map((c) => c.requestId)).size !== r.controls.length ||
				r.controls.some((c) => !validId(c.requestId) || !validId(c.fingerprint) || !(validId(c.authorizationEpoch) || (r.adapterInstanceId === 'codex' && c.authorizationEpoch === null)) || !Number.isSafeInteger(c.generation) || c.generation < 1 || c.generation > r.generation || !['prepared', 'submitted', 'settled'].includes(c.state) ||
					(c.mayHaveResetNativeSession !== undefined && (c.mayHaveResetNativeSession !== true || r.adapterInstanceId !== 'openclaw' || c.state === 'prepared' ||
						(c.nativeRef !== undefined && (!validId(c.nativeRef.sessionId) || Object.keys(c.nativeRef).length !== 1)))) ||
					(c.ccCompactInputId !== undefined && (!validId(c.ccCompactInputId) || r.adapterInstanceId !== 'cc' || c.state === 'prepared' ||
						!validId(c.nativeRef?.sessionId) || Object.keys(c.nativeRef).length !== 1)) ||
					(c.ccCompactFence !== undefined && (c.ccCompactFence !== true || c.ccCompactInputId === undefined))))) throw new Error('invalid control journal');
			if (r.replyBindings !== undefined && !Array.isArray(r.replyBindings)) throw new Error('invalid reply bindings');
			for (const b of r.replyBindings ?? []) {
				if (!b || typeof b.token !== 'string' || !/^[0-9a-f]{64}$/.test(b.token) ||
					replyTokens.has(b.token) || !validId(b.runId) || b.conversationId !== r.conversationId ||
					b.serverNamespace !== this.options.serverNamespace || !Number.isSafeInteger(b.generation) ||
					b.generation < 1 || b.generation > r.generation ||
					(b.thinkingId !== undefined && (typeof b.thinkingId !== 'string' || !b.thinkingId || b.thinkingId.length > 128)) ||
					!validId(b.createdAt) || Number.isNaN(Date.parse(b.createdAt)) ||
					!validId(b.expiresAt) || Number.isNaN(Date.parse(b.expiresAt)) ||
					Date.parse(b.expiresAt) <= Date.parse(b.createdAt))
					throw new Error('invalid reply binding');
				replyTokens.add(b.token);
			}
			const pair = identityKey(r.serverNamespace, r.identityId, r.roomId);
			if (ids.has(r.conversationId) || keys.has(r.contextKey) || pairs.has(pair)) throw new Error('duplicate conversation binding');
			ids.add(r.conversationId); keys.add(r.contextKey); pairs.add(pair);
			for (const alias of r.nativeAliases) {
				if (!alias || !validProvider(alias.provider) || !validId(alias.id) ||
					(alias.runtimeScope !== undefined && !validId(alias.runtimeScope))) throw new Error('invalid native alias');
				const key = aliasKey(alias);
				if (aliases.has(key)) throw new Error('duplicate native alias');
				aliases.add(key);
			}
			for (const [provider, value] of Object.entries(r.nativeState)) {
				if (!validProvider(provider as Provider) || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid native state');
				const state = value as Record<string, unknown>;
				if (provider === 'opencode' && (!validId(state.sessionID) || !validId(state.directory))) throw new Error('invalid opencode native state');
				if (provider === 'codex' && !validId(state.threadId)) throw new Error('invalid codex native state');
				if (provider === 'cc' && (state.sessionId !== undefined && !validId(state.sessionId) ||
					state.workspace !== undefined && !validId(state.workspace) ||
					state.cwdConfirmationRequired !== undefined && typeof state.cwdConfirmationRequired !== 'boolean' ||
					state.cwdConfirmation !== undefined && (!state.cwdConfirmation || typeof state.cwdConfirmation !== 'object' ||
						!validId((state.cwdConfirmation as Record<string, unknown>).approvalRef) ||
						!/^[0-9a-f]{64}$/.test(String((state.cwdConfirmation as Record<string, unknown>).approvalSha256)) ||
						!validId((state.cwdConfirmation as Record<string, unknown>).confirmedAt)))) throw new Error('invalid CC native state');
				if (provider === 'openclaw' && (!validId(state.token) ||
					state.nativeRef !== `${state.token}:${bindingKey(r.identityId, r.roomId)}`)) throw new Error('invalid OpenClaw nativeRef');
			}
			const codex = r.nativeState.codex, codexAudit = r.codexThreadConfirmation;
			if (codex?.originalPrompt !== undefined || codex?.legacyConfirmationRequired !== undefined ||
				codexAudit?.generation === r.generation) {
				if (!codexAudit || codexAudit.generation !== r.generation ||
					codex?.threadId !== codexAudit.threadId || codex.workspace !== codexAudit.workspace ||
					codex.promptHash !== codexAudit.promptHash || codex.legacyConfirmationRequired !== false ||
					typeof codex.originalPrompt !== 'string' ||
					Buffer.byteLength(codex.originalPrompt, 'utf8') > 65536 ||
					createHash('sha256').update(codex.originalPrompt).digest('hex') !== codexAudit.promptHash)
					throw new Error('Codex confirmed original prompt conflicts with native state');
			}
			const ccId = r.nativeState.cc?.sessionId;
			// The original-cwd approval must remain attached to the exact native session it authorized.
			// Reject a modified snapshot before it can admit a run or silently bless another cwd.
			if (r.ccCwdConfirmation?.generation === r.generation && r.ccCwdConfirmation.sessionId === ccId &&
				(r.nativeState.cc?.workspace !== r.ccCwdConfirmation.cwd || r.nativeState.cc?.cwdConfirmationRequired === true))
				throw new Error('CC confirmed original cwd conflicts with native state');
			if (ccId !== undefined) {
				if (!validId(ccId) || ccSessions.has(ccId)) throw new Error('duplicate or invalid CC native session');
				ccSessions.add(ccId);
			}
		}
	}
	private index(data: Snapshot): void {
		this.byIdentity.clear(); this.byKey.clear(); this.byAlias.clear();
		for (const r of data.records) {
			this.byIdentity.set(identityKey(r.serverNamespace, r.identityId, r.roomId), r);
			this.byKey.set(r.contextKey, r);
			for (const alias of r.nativeAliases) this.byAlias.set(aliasKey(alias), r);
		}
	}
	private persist(data: Snapshot): void {
		mkdirSync(this.options.home, { recursive: true, mode: 0o700 });
		const temp = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
		try {
			this.options.beforePersist?.();
			writeFileSync(temp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
			// The 0600 temporary file keeps its mode across the atomic replacement.
			renameSync(temp, this.path);
		} catch (error) {
			try { unlinkSync(temp); } catch { /* no temp was created, or cleanup cannot supersede original failure */ }
			throw error;
		}
	}

	private verifySources(sources: Record<string, string>): void {
		for (const rel of LEGACY) {
			const expected = sources[rel];
			if (expected !== undefined) {
				const path = join(this.options.home, rel);
				if (!existsSync(path) || digest(readFileSync(path)) !== expected) throw new Error(`legacy source changed after migration: ${rel}`);
				const backup = join(this.options.home, 'conversation-backups', `${rel.replaceAll('/', '-')}.bak`);
				if (!existsSync(backup) || digest(readFileSync(backup)) !== expected) throw new Error(`migration backup missing or changed: ${rel}`);
			}
		}
	}

	private importLegacy(): Snapshot {
		const sources: Record<string, string> = {};
		const maps = new Map<string, Record<string, unknown>>();
		for (const rel of LEGACY) {
			const path = join(this.options.home, rel);
			if (!existsSync(path)) continue;
			const bytes = readFileSync(path);
			const value: unknown = JSON.parse(bytes.toString('utf8'));
			if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`invalid legacy map: ${rel}`);
			sources[rel] = digest(bytes);
			maps.set(rel, value as Record<string, unknown>);
		}
		const records: ConversationRecord[] = [];
		const get = (uid: string, room: string): ConversationRecord => {
			let record = records.find((r) => r.identityId === uid && r.roomId === room);
			if (!record) { record = this.newRecord(uid, room); records.push(record); }
			return record;
		};
		const seenNative = new Set<string>();
		const attach = (provider: Provider, uid: string, room: string, id: string, state: Record<string, unknown>): void => {
			const a: NativeAlias = { provider, id };
			const key = aliasKey(a);
			if (seenNative.has(key)) throw new Error('duplicate legacy native alias');
			seenNative.add(key);
			if (!this.options.activeUids.has(uid)) return; // inactive legacy data never grants a capability
			this.assertProvider(provider, uid);
			const record = get(uid, room);
			if (record.nativeState[provider]) throw new Error('duplicate legacy provider binding');
			record.nativeAliases.push(a);
			record.nativeState[provider] = state;
		};
		const tokens = maps.get('bind-tokens.json') ?? {};
		const seenTokens = new Set<string>();
		const seenPair = new Set<string>();
		for (const [original, raw] of Object.entries(tokens)) {
			if (!/^[0-9a-fA-F]{64}$/.test(original) || !raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid legacy bind token');
			const data = raw as Record<string, unknown>;
			if (!validId(data.aiclawUid) || !validId(data.roomId)) throw new Error('invalid legacy bind token binding');
			const token = original.toLowerCase();
			const pair = identityKey(this.options.serverNamespace, data.aiclawUid, data.roomId);
			if (seenTokens.has(token) || seenPair.has(pair)) throw new Error('duplicate legacy bind token');
			seenTokens.add(token); seenPair.add(pair);
			if (!this.options.activeUids.has(data.aiclawUid)) continue;
			const provider = this.options.activeProviders?.get(data.aiclawUid);
			if (provider !== 'openclaw' && provider !== 'cc') throw new Error('active legacy bind token has ambiguous provider');
			const nativeRef = `${token}:${bindingKey(data.aiclawUid, data.roomId)}`;
			attach(provider, data.aiclawUid, data.roomId, token,
				provider === 'openclaw' ? { token, nativeRef } : {});
		}
		for (const [rel, provider, field] of [
			['opencode/sessions.json', 'opencode', 'sessionID'],
			['codex/sessions.json', 'codex', 'threadId'],
			['cc/sessions.json', 'cc', 'sessionId'],
		] as const) {
			for (const [key, raw] of Object.entries(maps.get(rel) ?? {})) {
				const bound = parseBindingKey(key);
				if (!bound || !raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`invalid legacy session: ${rel}`);
				const state = raw as Record<string, unknown>;
				if (!validId(state[field]) || (provider === 'opencode' && !validId(state.directory))) throw new Error(`invalid legacy session payload: ${rel}`);
				// CC's bind token and native session_id coexist; only the token is a CLI alias.
				if (provider === 'cc') {
					const ccId = aliasKey({ provider, id: state.sessionId as string });
					if (seenNative.has(ccId)) throw new Error('duplicate legacy CC session');
					seenNative.add(ccId);
					if (this.options.activeUids.has(bound.aiclawUid)) {
						this.assertProvider(provider, bound.aiclawUid);
						const record = get(bound.aiclawUid, bound.roomId);
						record.nativeState.cc = { ...copy(state), cwdConfirmationRequired: true };
						record.state = 'suspended';
					} // Inactive CC history is not a capability alias.
					continue;
				}
				attach(provider, bound.aiclawUid, bound.roomId, state[field], copy(state));
				if (provider === 'codex' && this.options.activeUids.has(bound.aiclawUid))
					get(bound.aiclawUid, bound.roomId).state = 'suspended';
			}
		}
		const snapshot: Snapshot = { version: 1, sources, records };
		this.validate(snapshot);
		// Backup bytes before committing the marker+snapshot. Orphan backups after failed commit are safe.
		if (Object.keys(sources).length) {
			const dir = join(this.options.home, 'conversation-backups');
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			for (const [rel, hash] of Object.entries(sources)) {
				const backup = join(dir, `${rel.replaceAll('/', '-')}.bak`);
				if (!existsSync(backup)) writeFileSync(backup, readFileSync(join(this.options.home, rel)), { flag: 'wx', mode: 0o600 });
				if (digest(readFileSync(backup)) !== hash) throw new Error(`migration backup conflict: ${rel}`);
				if (process.platform !== 'win32') chmodSync(backup, 0o600);
			}
		}
		this.verifySources(sources);
		return snapshot;
	}
}
