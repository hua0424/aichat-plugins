import type { AgentCapabilityCatalog, AgentCapabilityContext, AgentCapabilityInvocation, AgentCapabilityResult, AgentDriver, AgentEvent, AgentRun, CapabilityExecution, NativeRef, PreparedRun } from '../events.js';
import { COMPACT_SUBMITTED_UNCONFIRMED } from '../events.js';
import { capabilityParameters } from '../capability-parameters.js';
import { CodexAppServer } from './app-server.js';
import { prepareCodexScope } from './codex-driver.js';
import { CodexGrantPublicationError, CodexTurnGrants, codexHookConfig } from './turn-grants.js';
import { codexTurnBindingProof } from './turn-binding-proof.js';
import { codexCatalog } from './native-catalog.js';
import { compactEnvironmentVerified, compactIsolationConfig, observeCompact, remoteControlDisabled, type CompactProof } from './native-compact.js';
import { nativeReplyInstructions, nativeReplyResult, nativeReplyText, nativeReplyTool, sendNativeReply, type DispatchNativeReply } from './native-reply.js';

// A native transport can supply request→turn evidence only when it controls the writer.
// The shipped stdio transport cannot authenticate a loopback exporter against same-UID tools.
interface NativeChannel extends CodexAppServer { compactProof?: CompactProof }

const COMPACT_BUSY = 'CODEX_COMPACT_BUSY_OR_UNCONFIRMED';
const AMBIGUOUS_INPUT = 'NATIVE_OUTCOME_UNKNOWN: registered native input association ambiguous; do not resubmit';
const MAX_TOOL_AUDIT_RECORDS = 1024;
const toolKinds = new Set(['commandExecution', 'mcpToolCall', 'collabAgentToolCall', 'dynamicToolCall', 'fileChange']);
const auditOnlyToolKinds = new Set(['webSearch', 'imageView', 'imageGeneration', 'sleep']);
const toolStatuses = new Set(['inProgress', 'completed', 'failed', 'declined', 'interrupted']);
const logNativeId = (value: unknown): value is string => typeof value === 'string' && /^[\w.:-]{1,128}$/.test(value);

// `total` is a thread counter reported on this turn, not per-turn billing. `last`
// can be only a single provider sample (or an estimate) and is not additive.
function threadUsage(value: unknown) {
	const total = object(object(value)?.total);
	const fields = ['totalTokens', 'inputTokens', 'cachedInputTokens', 'outputTokens', 'reasoningOutputTokens'] as const;
	return total && fields.every((key) => typeof total[key] === 'number' && Number.isSafeInteger(total[key]) && total[key] >= 0)
		? { threadTotal: Object.fromEntries(fields.map((key) => [key, total[key]])) } : undefined;
}
type Scope = Awaited<ReturnType<typeof prepareCodexScope>>;
interface Session {
	channel: NativeChannel; grants: CodexTurnGrants; threadId: string; workspace: string; scope: Scope; modelProvider?: string;
	references: number; retired: boolean; cacheKey?: string; cleanup?: Promise<void>; activeTurnId?: string; dead?: boolean;
	// Proven native turns outlive consumers that leave with an unknown outcome.
	observedTurns: Set<string>;
	compactIsolated?: boolean;
	compacting?: boolean;
	hostReply?: DispatchNativeReply;
	reply?: { turnId: string; handle(params: unknown): Promise<unknown> };
}
type SessionInput = Pick<PreparedRun, 'conversation' | 'systemPrompt' | 'workspace' | 'saveRecovery' | 'runId' | 'selectedModel'>;
function frozenModel(input: Pick<PreparedRun, 'selectedModel' | 'getSelectedModel'>) {
	const model = input.getSelectedModel?.() ?? input.selectedModel;
	return model ? { ...model } : undefined;
}
function sessionState(session: Session, workspace: string) {
	return { version: 1, value: {
		...(session.scope.frozenPrompt !== undefined ? { originalPrompt: session.scope.systemPrompt, legacyConfirmationRequired: false } : {}),
		threadId: session.threadId, promptHash: session.scope.digest, workspace, nativeControls: true,
		...(session.hostReply ? { hostReply: 'v1' } : {}),
	} };
}

/** Clear sibling/previous run aliases before spawning a persistent native process. */
export function codexNativeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const denied = new Set(['AICHAT_CONTEXT_KEY', 'AICHAT_RUN_BIND', 'AICHAT_BIND', 'AICHAT_CC_RUN', 'OPENCODE_SESSION_ID',
		'CODEX_THREAD_ID', 'OPENCLAW_BIND', 'DSH_SESSION_ID', 'AICHAT_OPENCODE_RUNBIND_DIR', 'AICHAT_OPENCLAW_RUNBIND_DIR']);
	return { ...Object.fromEntries(Object.entries(env).filter(([name]) => !denied.has(name.toUpperCase()))), AICHAT_CODEX_NATIVE: '1' };
}

// Only the own hook config is converted. JSON strings are valid TOML basic strings too.
export function codexHookFlags(config: Record<string, unknown>): string[] {
	const inline = (value: unknown): string => Array.isArray(value) ? `[${value.map(inline).join(',')}]`
		: value && typeof value === 'object' ? `{${Object.entries(value).map(([key, child]) => `${JSON.stringify(key)}=${inline(child)}`).join(',')}}`
		: JSON.stringify(value);
	return Object.entries(config).flatMap(([name, value]) => ['-c', `${name}=${inline(value)}`]);
}

/** POSIX native-host path. Windows hosts continue using the existing SDK adapter. */
export class CodexNativeDriver implements AgentDriver {
	readonly type = 'codex';
	readonly turnBindingProof = codexTurnBindingProof;
	readonly features = { cancel: 'best-effort', reset: 'supported', promptUpdate: 'new-session' } as const;
	private readonly sessions = new Map<string, Promise<Session>>();
	// undefined: no live discovery channel; null: driver disconnected.
	private discovery?: NativeChannel | null;
	constructor(private readonly deps: { command: string; env: NodeJS.ProcessEnv; model?: string; reply?: DispatchNativeReply;
		createChannel?: (args: string[], env: NodeJS.ProcessEnv) => NativeChannel;
		createGrants?: () => Promise<CodexTurnGrants> }) {}
	async connect(): Promise<void> {}
	private async snapshot(input: AgentCapabilityContext) {
		if (!input.workspace) throw new Error('workspace_required');
		input.signal.throwIfAborted();
		if (this.discovery === null) throw new Error('CODEX_CHANNEL_CLOSED');
		let channel = this.discovery;
		if (!channel) {
			const env = codexNativeEnv(this.deps.env);
			channel = this.deps.createChannel?.([], env) ?? new CodexAppServer({ command: this.deps.command, env });
			this.discovery = channel;
			channel.onClose(() => { if (this.discovery === channel) this.discovery = undefined; });
		}
		await channel.start();
		return codexCatalog(channel, input.workspace, input.signal, !!channel.compactProof);
	}
	async discoverCapabilities(input: AgentCapabilityContext): Promise<AgentCapabilityCatalog> {
		const params = capabilityParameters('discover', input.capabilityId, input.parameters);
		const { catalog, models } = await this.snapshot(input);
		if (input.capabilityId === 'model.set') {
			const query = String(params.query).toLowerCase(), offset = params.offset as number;
			const all = models.filter((m) => `${m.providerId} ${m.modelId} ${m.label}`.toLowerCase().includes(query));
			catalog.models = { items: all.slice(offset, offset + 100), total: all.length, offset,
				...(offset + 100 < all.length ? { nextOffset: offset + 100 } : {}) };
		}
		return catalog;
	}
	async executeCapability(input: AgentCapabilityInvocation): Promise<AgentCapabilityResult> {
		if (input.recovery) {
			const receipt = input.recovery.receipt;
			return input.capabilityId === 'session.compact' && receipt.status === 'accepted' && receipt.phase === 'accepted' &&
				receipt.generation === String(input.recovery.generation) && receipt.nativeRef?.sessionId
				? { ...receipt, status: 'unknown', phase: 'outcome', error: COMPACT_SUBMITTED_UNCONFIRMED }
				: receipt; // Read-only replay: no new native action.
		}
		let params: Record<string, string | number>;
		try { params = capabilityParameters('invoke', input.capabilityId, input.parameters); }
		catch { return { status: 'failed', error: 'invalid_parameters' }; }
		if (!input.capabilityId.startsWith('skill:') && !['session.reset', 'session.compact', 'model.list', 'model.set'].includes(input.capabilityId)) return { status: 'unsupported', error: 'execution_not_connected' };
		const snapshot = await this.snapshot(input).catch((error: unknown) => {
			if (input.capabilityId === 'session.compact') return undefined;
			throw error;
		});
		if (!snapshot) return { status: 'failed', error: 'native_compact_not_submitted' };
		const { catalog, models, skills } = snapshot;
		if (catalog.version !== input.catalogVersion) return { status: 'failed', error: 'catalog_stale' };
		const capability = catalog.capabilities.find((c) => c.id === input.capabilityId);
		if (!capability?.executable) return { status: 'unsupported', error: input.capabilityId === 'session.compact' ? capability?.reason : 'native_provider_unverified' };
		if (input.capabilityId.startsWith('skill:')) {
			const skill = skills.find((s) => `skill:${s.name}` === input.capabilityId)!;
			return this.skill(input, [{ type: 'skill', name: skill.name, path: skill.path },
				...(params.arguments ? [{ type: 'text', text: params.arguments, text_elements: [] }] : [])]);
		}
		if (input.capabilityId === 'model.list') return { status: 'completed', text: `${models.length} native models available in the model picker.`, nativeResult: { models } };
		if (input.capabilityId === 'model.set') {
			const model = models.find((m) => m.providerId === params.providerId && m.modelId === params.modelId);
			if (!model) return { status: 'failed', error: 'invalid_parameters' };
			return this.setModel(input, model);
		}
		const execution = input.execution;
		if (!execution || !input.workspace) return { status: 'unsupported', error: 'execution_not_connected' };
		const generation = String(execution.conversation.generation);
		const previous = object(execution.conversation.nativeState?.value)?.threadId;
		const nativeRef = typeof previous === 'string' ? { sessionId: previous } : undefined;
		if (input.capabilityId === 'session.compact') {
			try { execution.conversation.assertCurrent(); input.signal.throwIfAborted(); }
			catch { return { status: 'failed', generation, error: 'native_compact_not_submitted' }; }
			if (!execution.conversation.nativeState) return { status: 'noop', generation,
				text: 'No Codex thread bound to this request. No compaction was submitted.' };
			if (!nativeRef) return { status: 'failed', generation, error: 'native_thread_unverified' };
			return this.compact(input, execution, nativeRef.sessionId, generation);
		}
		// Explicit reset uses the currently prepared persona, never silently resumes an unverified old thread.
		const fresh: SessionInput = { runId: execution.requestId, workspace: input.workspace, systemPrompt: execution.systemPrompt,
			conversation: { ...execution.conversation, nativeState: undefined }, saveRecovery: execution.saveRecovery, selectedModel: frozenModel(execution) };
		const scope = await prepareCodexScope(fresh);
		execution.conversation.assertCurrent(); input.signal.throwIfAborted();
		await execution.submitted(nativeRef);
		let created: Session | undefined;
		try {
			created = await this.open(fresh, scope);
			if (created.threadId === previous) throw new Error('CODEX_NATIVE_RESET_REUSED_THREAD');
			await execution.saveRecovery({ version: 1, value: { provider: 'codex', createdThreadId: created.threadId,
				workspace: input.workspace, previousThreadId: previous ?? null } });
			execution.conversation.assertCurrent();
			const next = await execution.replaceSession(created.threadId, sessionState(created, input.workspace), fresh.selectedModel ?? null);
			created.cacheKey = JSON.stringify([execution.conversation.id, next]);
			this.sessions.set(created.cacheKey, Promise.resolve(created));
			// CAS has selected the new thread; cleanup failure must never close that new generation.
			try { await this.retire(JSON.stringify([execution.conversation.id, execution.conversation.generation])); }
			catch { return { status: 'unknown', generation, nativeRef, error: 'CODEX_RETIRED_CLEANUP_UNCONFIRMED',
				text: 'New thread selected; previous native channel cleanup unconfirmed. Do not automatically retry reset.' }; }
			return { status: 'completed', generation, nativeRef, effect: { kind: 'reset', sessionId: created.threadId, generation: String(next) },
				text: 'New native Codex thread selected. Previous work and history are retained; no stop is claimed.' };
		} catch {
			let revokeFailed = false;
			if (created) { try { await this.closeSession(created); } catch { revokeFailed = true; } }
			return { status: 'unknown', generation, nativeRef, error: revokeFailed ? 'CODEX_GRANT_REVOKE_FAILED' : 'native_request_failed',
				text: 'Native reset outcome unconfirmed. Retain the recorded thread evidence; do not automatically retry.' };
		}
	}
	private async compact(input: AgentCapabilityInvocation, execution: CapabilityExecution, threadId: string, generation: string): Promise<AgentCapabilityResult> {
		const nativeRef = { sessionId: threadId };
		const key = JSON.stringify([execution.conversation.id, execution.conversation.generation]);
		// Bare stdio cannot prove that a cold/recovered thread has no other live writer.
		const session = await this.sessions.get(key)?.catch(() => undefined);
		const notSubmitted = { status: 'failed', generation, error: 'native_compact_not_submitted' } as const;
		try { execution.conversation.assertCurrent(); input.signal.throwIfAborted(); }
		catch { return notSubmitted; }
		const state = execution.conversation.nativeState!;
		const persisted = object(state.value)!;
		if (!session || session.dead || session.retired || session.threadId !== threadId || session.workspace !== input.workspace ||
			(!session.compactIsolated && !session.channel.compactProof))
			return { status: 'unsupported', generation, error: 'native_compact_isolation_unverified' };
		const busy = { status: 'failed', generation, error: 'command_busy' } as const;
		if (session.references || session.observedTurns.size || session.activeTurnId || session.compacting || 'compactPending' in persisted) return busy;
		session.compacting = true;
		let releasable = true, observedIdleCandidate = false, fenceWritten = false;
		const idle = async () => {
			const thread = object(object(await session.channel.request('thread/read', { threadId, includeTurns: false }))?.thread);
			return thread?.id === threadId && object(thread.status)?.type === 'idle';
		};
		try {
			const result = await observeCompact(session.channel, session.channel.compactProof, threadId, execution.requestId, input.signal, {
				beforeSubmit: async () => {
					if (!session.channel.compactProof && !await compactEnvironmentVerified(session.channel, threadId)) return { status: 'unsupported', generation, error: 'native_compact_isolation_unverified' };
					if (!await idle()) return busy;
					await execution.saveRecovery({ version: 1, value: { provider: 'codex', kind: 'compact', nativeRef, requestId: execution.requestId } });
					execution.conversation.assertCurrent(); input.signal.throwIfAborted();
					// Persist ownership before the write; losing this app-server is not proof of a stop.
					fenceWritten = true;
					await execution.conversation.saveNativeState({ ...state, value: { ...persisted, compactPending: execution.requestId } });
					await execution.submitted(nativeRef);
					execution.conversation.assertCurrent(); input.signal.throwIfAborted();
				},
				onAcknowledged: () => execution.emit({ type: 'receipt', receipt: { status: 'accepted', phase: 'accepted', generation, nativeRef } }),
				onObservedIdleCandidate: () => { observedIdleCandidate = true; },
				onSend: () => { releasable = false; },
			});
			releasable = result.status !== 'unknown' || (observedIdleCandidate && await idle().catch(() => false) && session.compactIsolated);
			return { ...result, generation, phase: 'outcome' };
		} catch (error) {
			if (!releasable) throw error;
			return notSubmitted;
		} finally {
			if (releasable) {
				try { if (fenceWritten && !session.retired) await execution.conversation.saveNativeState(state); }
				finally { session.compacting = false; await this.closeIfRetired(session); }
			}
		}
	}
	createNativeInput(input: { message: string; workspace: string; signal: AbortSignal; execution: CapabilityExecution }): AgentRun {
		const e = input.execution;
		const prepared = { runId: e.requestId, message: input.message, workspace: input.workspace, systemPrompt: e.systemPrompt,
			conversation: e.conversation, saveRecovery: e.saveRecovery, signal: input.signal };
		return new CodexNativeRun(prepared, () => this.session({ ...prepared, selectedModel: frozenModel(e) }),
			(session, settled) => this.release(session, settled), { execution: e, items: [{ type: 'text', text: input.message, text_elements: [] }], receiptOutcomes: true });
	}
	private async skill(input: AgentCapabilityInvocation, items: Record<string, unknown>[]): Promise<AgentCapabilityResult> {
		const execution = input.execution;
		if (!execution || !input.workspace) return { status: 'unsupported', error: 'execution_not_connected' };
		execution.conversation.assertCurrent(); input.signal.throwIfAborted();
		const prepared = { runId: execution.requestId, message: '', workspace: input.workspace, systemPrompt: execution.systemPrompt,
			conversation: execution.conversation, saveRecovery: execution.saveRecovery, signal: input.signal };
		const run = new CodexNativeRun(prepared, () => this.session({ ...prepared, selectedModel: frozenModel(execution) }),
			(session, settled) => this.release(session, settled), { execution, items });
		let result: AgentCapabilityResult = { status: 'unknown', error: 'native_skill_outcome_unconfirmed' };
		for await (const event of run.events) {
			const nativeRef = run.nativeRef;
			if (event.type === 'done') result = { status: 'completed', nativeRef };
			if (event.type === 'error') result = { status: event.message.startsWith('NATIVE_OUTCOME_UNKNOWN:') ? 'unknown' : 'failed', nativeRef, error: event.message };
			if (event.type === 'cancelled') result = { status: 'unknown', nativeRef, error: 'native_skill_stop_unconfirmed' };
		}
		return { ...result, generation: String(execution.conversation.generation) };
	}
	private async setModel(input: AgentCapabilityInvocation, model: { providerId: string; modelId: string }): Promise<AgentCapabilityResult> {
		const execution = input.execution;
		if (!execution || !input.workspace) return { status: 'unsupported', error: 'execution_not_connected' };
		execution.conversation.assertCurrent(); input.signal.throwIfAborted();
		const generation = String(execution.conversation.generation);
		const previous = object(execution.conversation.nativeState?.value)?.threadId;
		let submitted = false;
		const markSubmitted = async () => {
			if (submitted) return;
			await execution.submitted(typeof previous === 'string' ? { sessionId: previous } : undefined);
			submitted = true;
		};
		let session: Session | undefined;
		try {
			session = await this.session({ runId: `${execution.requestId}:session`, workspace: input.workspace,
				systemPrompt: execution.systemPrompt, conversation: execution.conversation, selectedModel: frozenModel(execution),
				saveRecovery: async (value) => { await markSubmitted(); await execution.saveRecovery(value); } });
			if (session.modelProvider !== model.providerId) return { status: 'failed', generation, error: 'native_provider_mismatch' };
			await markSubmitted();
			const nativeRef = { sessionId: session.threadId };
			await execution.saveRecovery({ version: 1, value: { provider: 'codex', kind: 'model', nativeRef,
				requestId: execution.requestId, modelId: model.modelId, modelProvider: model.providerId } });
			execution.conversation.assertCurrent(); input.signal.throwIfAborted();
			const ack = object(await session.channel.request('thread/settings/update', { threadId: session.threadId, model: model.modelId }, execution.requestId));
			if (!ack || Object.keys(ack).length !== 0) throw new Error('CODEX_MODEL_ACK_UNVERIFIED');
			execution.conversation.assertCurrent(); input.signal.throwIfAborted();
			await execution.selectModel({ providerID: model.providerId, modelID: model.modelId });
			return { status: 'completed', phase: 'outcome', generation, nativeRef,
				effect: { kind: 'model', providerId: model.providerId, modelId: model.modelId, effective: 'next_request' },
				text: 'Native model setting accepted for subsequent turns. Response effectiveness has not been observed.' };
		} catch (error) {
			if (error instanceof Error && error.message === COMPACT_BUSY) return { status: 'failed', generation, error: 'command_busy' };
			return { status: 'unknown', generation, ...(session ? { nativeRef: { sessionId: session.threadId } } : {}),
				error: 'native_model_outcome_unconfirmed', text: 'Native model outcome unconfirmed. Do not automatically retry.' };
		} finally {
			if (session) {
				try { await this.release(session, true); }
				catch { return { status: 'unknown', generation, nativeRef: { sessionId: session.threadId },
					error: 'CODEX_MODEL_CLEANUP_UNCONFIRMED', text: 'Native model request submitted; retired channel cleanup unconfirmed. Do not automatically retry.' }; }
			}
		}
	}
	async disconnect(): Promise<void> {
		const discovery = this.discovery;
		this.discovery = null;
		discovery?.close();
		await Promise.all([...this.sessions.values()].map(async (pending) => {
			const session = await pending.catch(() => undefined);
			if (session) await this.closeSession(session);
		}));
	}
	private async closeSession(session: Session, forget = true): Promise<void> {
		session.dead = true;
		session.observedTurns.clear();
		const cleanup = session.cleanup ??= session.grants.dispose().finally(() => session.channel.close());
		try { await cleanup; } catch (error) { session.cleanup = undefined; throw error; }
		if (forget && session.cacheKey) this.sessions.delete(session.cacheKey);
	}
	private async closeIfRetired(session: Session): Promise<void> {
		if (session.retired && (session.dead || (!session.references && !session.observedTurns.size && !session.compacting))) await this.closeSession(session);
	}
	private async retire(key: string): Promise<void> {
		const session = await this.sessions.get(key)?.catch(() => undefined);
		if (!session) { this.sessions.delete(key); return; }
		session.retired = true;
		await this.closeIfRetired(session);
	}
	private async release(session: Session, settled: boolean): Promise<void> {
		// Unknown submitted work still owns its native lifetime; reset is not stop evidence.
		if (!settled) return;
		session.references--;
		await this.closeIfRetired(session);
	}
	createRun(input: PreparedRun): AgentRun {
		if (!input.runId || !input.workspace || !input.replyToken || !input.conversation || !input.signal)
			throw new TypeError('Codex native run requires prepared core input');
		return new CodexNativeRun(input, () => this.session({ ...input, selectedModel: frozenModel(input) }), (session, settled) => this.release(session, settled));
	}
	private async session(input: SessionInput): Promise<Session> {
		const scope = await prepareCodexScope(input);
		input.conversation.assertCurrent();
		if (object(input.conversation.nativeState?.value)?.compactPending !== undefined) throw new Error(COMPACT_BUSY);
		const key = JSON.stringify([input.conversation.id, input.conversation.generation]);
		const existing = this.sessions.get(key);
		if (existing) {
			const session = await existing;
			input.conversation.assertCurrent();
			if (session.dead) throw new Error('CODEX_CHANNEL_CLOSED');
			if (session.compacting) throw new Error(COMPACT_BUSY);
			// A sibling may capture no thread before this exact initialization registers it in core.
			const registered = object(input.conversation.nativeState?.value);
			const joinedInitialization = scope.threadId === undefined && session.scope.threadId === undefined &&
				this.sessions.get(key) === existing && session.cacheKey === key && registered?.threadId === session.threadId &&
				registered.promptHash === scope.digest && registered.workspace === input.workspace;
			if (session.retired || session.workspace !== input.workspace || session.scope.digest !== scope.digest ||
				(session.threadId !== scope.threadId && !joinedInitialization))
				throw new Error('CODEX_NATIVE_SCOPE_CHANGED: explicit reset required');
			session.references++;
			return session;
		}
		const pending = this.open(input, scope).then(async (session) => {
			try {
				if (!input.conversation.registerNative) throw new Error('Codex atomic native registration unavailable');
				await input.conversation.registerNative(session.threadId, sessionState(session, input.workspace!));
				session.cacheKey = key;
				return session;
			} catch (error) { await this.closeSession(session); throw error; }
		});
		// Keep failed admission too: an unknown native start/resume must not be blindly retried.
		this.sessions.set(key, pending);
		const session = await pending;
		input.conversation.assertCurrent();
		session.references++;
		return session;
	}
	private async open(input: SessionInput, scope: Scope): Promise<Session> {
		const grants = await (this.deps.createGrants?.() ?? CodexTurnGrants.create());
		let channel: NativeChannel | undefined;
		try {
			const args = codexHookFlags(codexHookConfig(grants.command()));
			const env = codexNativeEnv(this.deps.env);
			channel = this.deps.createChannel?.(args, env) ?? new CodexAppServer({ command: this.deps.command, args, env });
			await channel.start();
			input.conversation.assertCurrent();
			const config = (!scope.threadId || input.selectedModel) ? object(object(await channel.request('config/read', {
				cwd: input.workspace, includeLayers: false,
			}).catch(() => undefined))?.config) : undefined;
			const compactConfig = !scope.threadId && compactIsolationConfig(config);
			const compactIsolated = !!compactConfig && await remoteControlDisabled(channel);
			if (input.selectedModel) {
				if (config?.model_provider !== input.selectedModel.providerID) throw new Error('CODEX_NATIVE_SELECTED_MODEL_PROVIDER_UNVERIFIED');
				if (scope.threadId) {
					const existing = object(object(await channel.request('thread/read', { threadId: scope.threadId, includeTurns: false }))?.thread);
					if (existing?.id !== scope.threadId || existing.modelProvider !== input.selectedModel.providerID || existing.cwd !== input.workspace)
						throw new Error('CODEX_NATIVE_SELECTED_MODEL_PROVIDER_UNVERIFIED');
				}
			}
			input.conversation.assertCurrent();
			await input.saveRecovery({ version: 1, value: { provider: 'codex', runId: input.runId, threadId: scope.threadId ?? null,
				workspace: input.workspace, stopProbe: 'unknown-after-restart' } });
			input.conversation.assertCurrent();
			// The pinned protocol stores tools at thread/start; thread/resume cannot retrofit them.
			const hostReply = (!scope.threadId || object(input.conversation.nativeState?.value)?.hostReply === 'v1') ? this.deps.reply : undefined;
			const raw = await channel.request(scope.threadId ? 'thread/resume' : 'thread/start', {
				...(scope.threadId ? { threadId: scope.threadId } : hostReply ? { dynamicTools: [nativeReplyTool] } : {}), cwd: input.workspace,
				developerInstructions: hostReply ? `${scope.systemPrompt}\n${nativeReplyInstructions}` : scope.systemPrompt, approvalPolicy: 'never',
				...(compactIsolated ? { config: compactConfig } : {}),
				...((input.selectedModel?.modelID ?? this.deps.model) ? { model: input.selectedModel?.modelID ?? this.deps.model } : {}),
			}, input.runId);
			const response = object(raw), thread = object(response?.thread);
			if (typeof thread?.id !== 'string' || !thread.id || thread.cliVersion !== '0.142.3' ||
				thread.cwd !== input.workspace || (scope.threadId && thread.id !== scope.threadId) ||
				(input.selectedModel && response?.modelProvider !== input.selectedModel.providerID))
				throw new Error('CODEX_NATIVE_THREAD_UNVERIFIED');
			const session: Session = { channel, grants, threadId: thread.id, workspace: input.workspace!, scope, references: 0, retired: false,
				observedTurns: new Set(), compactIsolated, hostReply, modelProvider: typeof response?.modelProvider === 'string' ? response.modelProvider : undefined };
			if (hostReply) channel.setToolCallHandler(async params => session.reply?.handle(params) ?? nativeReplyResult(false, 'Reply is not authorized for this turn.'));
			const offTerminal = channel.onNotification((method, params) => {
				const frame = object(params), turn = object(frame?.turn);
				if (method === 'remoteControl/status/changed' && frame?.status !== 'disabled') session.compactIsolated = false;
				if (method !== 'turn/completed' || frame?.threadId !== session.threadId || typeof turn?.id !== 'string' ||
					!['completed', 'failed', 'interrupted'].includes(String(turn.status))) return;
				if (turn.id === session.activeTurnId) session.activeTurnId = undefined;
				if (session.observedTurns.delete(turn.id)) void this.closeIfRetired(session).catch(() => {}); // disconnect retries cleanup
			});
			channel.onClose(() => {
				offTerminal();
				// Channel loss revokes local grants; only explicit retirement may forget this generation.
				if (!session.dead) void this.closeSession(session, session.retired).catch(() => {});
			});
			return session;
		} catch (error) { try { await grants.dispose(); } finally { channel?.close(); } throw error; }
	}
}

function object(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

class CodexNativeRun implements AgentRun {
	private consumed = false;
	private submitted = false;
	private submissionRejected = false;
	private cancelled = false;
	private terminal = false;
	private interruptRequested = false;
	private ownsGrant = false;
	private settlementUnconfirmed = false;
	private channelFailure?: string;
	private session?: Session;
	private ref?: NativeRef;
	private nativeInput?: { itemId: string; turnId: string };
	private wake?: () => void;
	private readonly inbox: Array<{ method: string; params: unknown; afterInputProof: boolean }> = [];
	attached = false;
	get nativeRef(): NativeRef | undefined { return this.ref; }
	constructor(private readonly input: Pick<PreparedRun, 'runId' | 'message' | 'workspace' | 'systemPrompt' | 'conversation' | 'saveRecovery' | 'signal' | 'replyToken' | 'replyThinkingId' | 'onNativeBound' | 'assertReplySettlement'>,
		private readonly getSession: () => Promise<Session>, private readonly releaseSession: (session: Session, settled: boolean) => Promise<void>,
		private readonly command?: { execution: CapabilityExecution; items: Record<string, unknown>[]; receiptOutcomes?: boolean }) {}
	get events(): AsyncIterable<AgentEvent> {
		return { [Symbol.asyncIterator]: () => {
			if (this.consumed) throw new Error('Codex native run can be consumed only once');
			this.consumed = true;
			return this.observe();
		} };
	}
	private async *observe(): AsyncGenerator<AgentEvent> {
		for await (const event of this.execute()) {
			if (this.command) {
				const e = this.command.execution, nativeRef = this.ref;
				if (nativeRef && (this.terminal || (event.type !== 'error' && event.type !== 'cancelled'))) await e.emit({ type: 'turn', turn: {
					eventId: `${e.requestId}:${event.type}`, conversationId: e.conversation.id, generation: e.conversation.generation,
					nativeRef, requestIds: [e.requestId], relation: this.attached ? 'attached' : 'new',
					phase: event.type === 'done' ? 'completed' : event.type === 'error' ? 'failed' : event.type === 'cancelled' ? 'cancelled' : 'bound',
					...(!this.attached ? { event } : {}) } });
				if (this.command.receiptOutcomes && ['done', 'error', 'cancelled'].includes(event.type)) await e.emit({ type: 'receipt', receipt: {
					status: event.type === 'done' ? 'completed' : event.type === 'error' && !event.message.startsWith('NATIVE_OUTCOME_UNKNOWN:') ? 'failed' : 'unknown',
					generation: String(e.conversation.generation), nativeRef,
					...(event.type === 'error' ? { error: event.message } : {}) } });
			}
			yield event;
		}
	}
	private async *execute(): AsyncGenerator<AgentEvent> {
		const input = this.input, started = Date.now();
		const onAbort = () => {
			admitReply?.();
			void this.cancel('aborted').catch(() => { this.channelFailure = 'CODEX_GRANT_REVOKE_FAILED'; this.wake?.(); });
		};
		let unsubscribe: (() => void) | undefined, offClose: (() => void) | undefined;
		let hostReply: Session['reply'];
		let admitReply: ((handler?: NonNullable<Session['reply']>['handle']) => void) | undefined;
		let admit!: () => void, rejectAdmission!: (reason: Error) => void;
		const ready = new Promise<void>((resolve, reject) => { admit = resolve; rejectAdmission = reject; });
		void ready.catch(() => {});
		let binding: ReturnType<CapabilityExecution['bindTurn']> | undefined;
		try {
			if (this.cancelled || input.signal.aborted) { yield { type: 'cancelled', reason: 'Cancelled before submission' }; return; }
			if (!this.command && !input.replyThinkingId) throw new Error('Codex native run requires the exact START-ready reply grant');
			input.signal.addEventListener('abort', onAbort, { once: true });
			const session = this.session = await this.getSession();
			// An observed turn is only an RPC locator; core still proves the original START lease.
			const expectedTurnId = this.command ? session.activeTurnId : undefined;
			if (this.cancelled || input.signal.aborted) { yield { type: 'cancelled', reason: 'Cancelled before submission' }; return; }
			unsubscribe = session.channel.onNotification((method, params) => {
				const frame = object(params);
				if (frame?.threadId !== session.threadId || this.channelFailure) return;
				const item = object(frame.item);
				if (this.submitted && ['item/started', 'item/completed'].includes(method) && item?.type === 'userMessage' && item.clientId === input.runId) {
					if (typeof item.id !== 'string' || !item.id || typeof frame.turnId !== 'string' || !frame.turnId ||
						(expectedTurnId && frame.turnId !== expectedTurnId) ||
						(this.nativeInput && (this.nativeInput.itemId !== item.id || this.nativeInput.turnId !== frame.turnId))) {
						this.nativeInput = undefined; // no single locator can carry this reference
						this.channelFailure = AMBIGUOUS_INPUT;
					} else if (!this.nativeInput) {
						this.nativeInput = { itemId: item.id, turnId: frame.turnId };
						session.activeTurnId = frame.turnId;
						session.observedTurns.add(frame.turnId);
						if (session.hostReply && !expectedTurnId && session.reply?.turnId !== frame.turnId) {
							// An overlapping turn/start can attach; it cannot replace the original reservation.
							const ready = new Promise<NonNullable<Session['reply']>['handle'] | undefined>(resolve => { admitReply = resolve; });
							const nativeTurnId = frame.turnId;
							let waiting = false, admitted = false;
							void ready.then(handler => { admitted = !!handler; });
							session.reply = hostReply = { turnId: nativeTurnId, async handle(raw) {
								if (!nativeReplyText(raw, session.threadId, nativeTurnId) || (waiting && !admitted))
									return nativeReplyResult(false, 'Reply is not authorized for this turn.');
								waiting = true;
								return (await ready)?.(raw) ?? nativeReplyResult(false, 'Reply is not authorized for this turn.');
							} };
						}
						// Register the known ordinary owner synchronously, before either RPC ACK or recovery IO.
						// This is not a grant: START, durable recovery and the original lease still gate grant below.
						if (!this.command) {
							try { input.onNativeBound?.({ sessionId: session.threadId, turnId: frame.turnId }); }
							catch { this.channelFailure = 'NATIVE_OUTCOME_UNKNOWN: original native owner could not be registered; no new grant'; }
						} else {
							this.ref = { sessionId: session.threadId, turnId: frame.turnId, inputId: item.id };
							binding = this.command.execution.bindTurn({ eventId: `${input.runId}:bound`, conversationId: input.conversation.id,
								generation: input.conversation.generation, nativeRef: this.ref, requestIds: [input.runId], relation: 'new', phase: 'bound' }, ready);
							void binding.catch(() => {});
						}
					}
				}
				// ponytail: bound per-run buffering; overflow is unknown, never a silently dropped terminal.
				if (this.inbox.length >= 4096) this.channelFailure = 'CODEX_RESULT_UNKNOWN: native event buffer exceeded';
				else this.inbox.push({ method, params, afterInputProof: !!this.nativeInput });
				this.wake?.();
			});
			offClose = session.channel.onClose(() => { this.channelFailure = 'CODEX_RESULT_UNKNOWN: native channel lost; do not resubmit'; this.wake?.(); });
			input.conversation.assertCurrent();
			const submission = { method: expectedTurnId ? 'turn/steer' : 'turn/start', requestId: `${input.runId}:turn`, threadId: session.threadId,
				...(expectedTurnId ? { expectedTurnId } : {}) };
			await input.saveRecovery({ version: 1, value: { provider: 'codex', runId: input.runId, threadId: session.threadId,
				workspace: input.workspace, submission, stopProbe: 'unknown-after-restart' } });
			input.conversation.assertCurrent();
			if (this.cancelled || input.signal.aborted) { yield { type: 'cancelled', reason: 'Cancelled before submission' }; return; }
			if (this.command) {
				await this.command.execution.submitted({ sessionId: session.threadId });
				input.conversation.assertCurrent(); input.signal.throwIfAborted();
			}
			this.submitted = true;
			let raw: unknown;
			try {
				raw = await session.channel.request(submission.method, { threadId: session.threadId, clientUserMessageId: input.runId,
					...(expectedTurnId ? { expectedTurnId } : {}), input: this.command?.items ?? [{ type: 'text', text: input.message, text_elements: [] }] }, submission.requestId);
			} catch (error) {
				if (this.channelFailure) throw new Error(this.channelFailure);
				this.submissionRejected = !!expectedTurnId && error instanceof Error && error.message === 'CODEX_NATIVE_REQUEST_FAILED';
				throw error;
			}
			const turn = expectedTurnId ? { id: object(raw)?.turnId } : object(object(raw)?.turn);
			if (expectedTurnId && turn?.id !== expectedTurnId) throw new Error('CODEX_NATIVE_STEER_TURN_UNVERIFIED');
			if (typeof turn?.id !== 'string' || !turn.id) throw new Error('CODEX_NATIVE_TURN_UNVERIFIED');
			// 0.142.3 ACKs a submission ID, which may steer an existing turn. Only the user item proves its turn.
			const proofDeadline = setTimeout(() => {
				this.channelFailure = 'NATIVE_OUTCOME_UNKNOWN: registered native input notification missing; do not resubmit'; this.wake?.();
			}, 15_000);
			try {
				while (!this.nativeInput && !this.channelFailure && !this.cancelled)
					await new Promise<void>((resolve) => { this.wake = resolve; });
			} finally { clearTimeout(proofDeadline); this.wake = undefined; }
			if (this.channelFailure) throw new Error(this.channelFailure);
			if (this.cancelled) { yield { type: 'cancelled', reason: 'Codex native stop unconfirmed' }; return; }
			this.ref = { sessionId: session.threadId, turnId: this.nativeInput!.turnId,
				...(this.command ? { inputId: this.nativeInput!.itemId } : {}) };
			try {
				await input.saveRecovery({ version: 1, value: { provider: 'codex', runId: input.runId, nativeRef: this.ref,
					...(this.command ? { inputProof: this.nativeInput, ...(!expectedTurnId ? { origin: { submissionId: turn.id,
						startedTurnId: this.inbox.some(frame => frame.method === 'turn/started' && object(object(frame.params)?.turn)?.id === this.ref!.turnId) ? this.ref!.turnId : null } } : {}) } : {}), workspace: input.workspace, submission, stopProbe: 'unknown-after-restart' } });
			} catch {
				this.settlementUnconfirmed = true;
				throw new Error('NATIVE_OUTCOME_UNKNOWN: native reply locator could not be committed; no new grant');
			}
			const assertSettlement = () => {
				if (!input.assertReplySettlement) { input.conversation.assertCurrent(); return; }
				try { input.assertReplySettlement(this.ref!); }
				catch { this.settlementUnconfirmed = true; throw new Error('NATIVE_OUTCOME_UNKNOWN: original native reply lease unconfirmed; no new grant'); }
			};
			let replyToken = input.replyToken, runId = input.runId;
			if (this.command) {
				const e = this.command.execution;
				admit();
				const lease = await binding;
				if (!lease?.relation) throw new Error('native Codex core lease relation unconfirmed');
				this.attached = lease.relation === 'attached'; replyToken = lease.token; runId = lease.runId;
				await e.emit({ type: 'receipt', receipt: { status: 'accepted', phase: 'accepted', generation: String(input.conversation.generation), nativeRef: this.ref } });
				input.conversation.assertCurrent();
			} else assertSettlement();
			if (this.channelFailure) throw new Error(this.channelFailure);
			if (!this.cancelled && !this.attached) {
				try { this.ownsGrant = await session.grants.grant(this.ref, replyToken!, !!session.hostReply); }
				catch (error) {
					if (error instanceof CodexGrantPublicationError) {
						this.ownsGrant = true;
						if (this.cancelled) await this.cancel('cancelled during publication rollback');
					}
					if (error instanceof Error && error.message === 'CODEX_TURN_GRANT_CONFLICT') {
						throw new Error('NATIVE_OUTCOME_UNKNOWN: existing turn requires its original core lease; no new grant');
					}
					throw error;
				}
			}
			// Contradictory proof can arrive between publication and pending-file cleanup.
			if (this.channelFailure === AMBIGUOUS_INPUT) throw new Error(this.channelFailure);
			// Cancellation may have arrived while grant IO was pending; now clean only our acquired grant.
			if (this.cancelled && this.ownsGrant) await this.cancel('cancelled during grant');
			const seen = new Set<string>(), recordedTools = new Set<string>();
			let auditTruncated = false;
			let usage: ReturnType<typeof threadUsage>;
			// Only the original grant owner records telemetry. An attached input observes
			// the same turn for its receipt; it does not own or double-count native work.
			const { sessionId: threadId, turnId } = this.ref;
			const dispatchReply = session.hostReply;
			if (admitReply && dispatchReply && this.ownsGrant && !this.attached && replyToken && turnId) {
				const token = replyToken;
				let attempted = false;
				const isActive = () => {
					if (session.dead || session.activeTurnId !== turnId || this.channelFailure || this.cancelled || this.terminal || input.signal.aborted) return false;
					// Reset may retire this channel without revoking its exact original reply lease.
					try {
						if (this.command) {
							if (!this.command.execution.assertReplyAdmission) return false;
							this.command.execution.assertReplyAdmission();
						} else input.assertReplySettlement?.(this.ref!);
						return true;
					} catch { return false; }
				};
				admitReply(async raw => {
					const content = nativeReplyText(raw, threadId, turnId);
					if (!content || !isActive()) return nativeReplyResult(false, 'Reply is not authorized for this turn.');
					if (attempted) return nativeReplyResult(false, 'A reply was already attempted for this turn. Do not resend.');
					attempted = true;
					return sendNativeReply(dispatchReply, isActive, token, threadId, turnId, runId, content);
				});
			} else admitReply?.();
			const record = (data: Record<string, unknown>) => {
				if (!this.ownsGrant || !logNativeId(threadId) || !logNativeId(turnId) || !logNativeId(runId)) return;
				try {
					console.info(`[codex-native] ${JSON.stringify({ runId, generation: input.conversation.generation, threadId, turnId, ...data })}`);
				} catch { /* An unavailable audit sink must not change native turn settlement. */ }
			};
			while (!this.terminal) {
				if (this.cancelled) { yield { type: 'cancelled', reason: 'Codex native stop unconfirmed' }; return; }
				if (this.channelFailure) throw new Error(this.channelFailure);
				if (!this.inbox.length) await new Promise<void>((resolve) => { this.wake = resolve; });
				this.wake = undefined;
				const frame = this.inbox.shift();
				if (!frame) continue;
				const params = object(frame.params);
				if (params?.threadId !== this.ref.sessionId) continue;
				if (frame.method === 'turn/completed') {
					const complete = object(params.turn);
					if (!complete || complete.id !== this.ref.turnId) continue;
					this.terminal = true;
					if (frame.afterInputProof && (complete.status === 'completed' || complete.status === 'interrupted' || complete.status === 'failed')) {
						record({ type: 'turn', status: complete.status, durationMs: Date.now() - started, usage,
							...(auditTruncated ? { toolAuditTruncated: true } : {}) });
					}
					if (this.ownsGrant) await session.grants.revoke(this.ref);
					if (complete.status === 'completed') yield { type: 'done', durationMs: Date.now() - started, ...(usage ? { usage } : {}) };
					else if (complete.status === 'interrupted') yield { type: 'cancelled', reason: 'Native turn interrupted; background process stop unconfirmed' };
					else yield { type: 'error', message: 'CODEX_NATIVE_TURN_FAILED' };
					return;
				}
				if (params.turnId !== this.ref.turnId) continue;
				if (frame.method === 'thread/tokenUsage/updated' && this.ownsGrant && frame.afterInputProof) usage = threadUsage(params.tokenUsage) ?? usage;
				if (frame.method === 'item/agentMessage/delta' && typeof params.delta === 'string') yield { type: 'thinking', text: params.delta };
				const item = object(params.item);
				if ((frame.method === 'item/started' || frame.method === 'item/completed') && typeof item?.id === 'string' &&
					typeof item.type === 'string' && (toolKinds.has(item.type) || auditOnlyToolKinds.has(item.type))) {
					const collab = item.type === 'collabAgentToolCall';
					const id = `${frame.method}:${item.id}`;
					const phase = frame.method === 'item/started' ? 'start' : 'end';
					if (this.ownsGrant && frame.afterInputProof && (!collab || item.senderThreadId === threadId) &&
						logNativeId(item.id) && !recordedTools.has(id)) {
						// ponytail: cap per-turn audit output; sustained bulk telemetry needs a separate bounded sink.
						if (recordedTools.size >= MAX_TOOL_AUDIT_RECORDS) auditTruncated = true;
						else {
							recordedTools.add(id);
							const children = item.receiverThreadIds;
							// A successful native spawn proves parentage only; child work never acquires the root grant.
							const child = collab && phase === 'end' && item.tool === 'spawnAgent' && item.status === 'completed' &&
								Array.isArray(children) && children.length === 1 && logNativeId(children[0]) && children[0] !== threadId ? children[0] : undefined;
							record({ type: 'tool', itemId: item.id, kind: item.type, phase,
								status: typeof item.status === 'string' && toolStatuses.has(item.status) ? item.status : undefined, childThreadId: child });
						}
					}
					if (!toolKinds.has(item.type) || seen.has(id)) continue;
					seen.add(id);
					yield { type: 'tool', name: String(item.tool ?? item.type), phase };
				}
			}
		} catch (error) {
			let message = error instanceof Error ? error.message : 'CODEX_NATIVE_RUN_FAILED';
			if (this.submitted && !this.terminal && !this.submissionRejected) {
				this.settlementUnconfirmed = true;
				if (!message.startsWith('NATIVE_OUTCOME_UNKNOWN:')) message = `NATIVE_OUTCOME_UNKNOWN: ${message}`;
			}
			// A consumer may stop at the first error and never advance to finally.
			if (this.channelFailure === AMBIGUOUS_INPUT && this.ownsGrant && this.ref && this.session) {
				try { await this.session.grants.revoke(this.ref); }
				catch {
					message += '; CODEX_GRANT_REVOKE_FAILED';
					this.session.channel.close();
					// onClose starts lifetime cleanup. Channel loss is not proof of native stop.
					try { await this.session.cleanup; } catch { message += '; CODEX_GRANT_CLEANUP_UNCONFIRMED'; }
				}
				this.ownsGrant = false;
			}
			yield { type: 'error', message };
		} finally {
			rejectAdmission(new Error('native input admission unconfirmed'));
			admitReply?.();
			if (hostReply && this.session?.reply === hostReply) this.session.reply = undefined;
			unsubscribe?.(); offClose?.(); input.signal.removeEventListener('abort', onAbort);
			if (this.ownsGrant && this.ref && this.session) {
				try { await this.session.grants.revoke(this.ref); }
				catch { this.channelFailure = 'CODEX_GRANT_REVOKE_FAILED'; if (!this.cancelled) this.session.channel.close(); }
			}
			if (this.session) await this.releaseSession(this.session, this.terminal || !this.submitted || this.submissionRejected || !!this.nativeInput);
		}
	}
	async cancel(reason: string): Promise<Awaited<ReturnType<AgentRun['cancel']>>> {
		this.cancelled = true;
		let revokeFailed = false;
		try {
			if (this.ownsGrant && this.ref && this.session) {
				try { await this.session.grants.revoke(this.ref); } catch { revokeFailed = true; }
				if (!this.terminal && !this.interruptRequested) {
					this.interruptRequested = true;
					await this.session.channel.request('turn/interrupt', { threadId: this.ref.sessionId, turnId: this.ref.turnId }).catch(() => {});
				}
			}
		} finally {
			if (revokeFailed) { this.channelFailure = 'CODEX_GRANT_REVOKE_FAILED'; this.session?.channel.close(); }
			this.wake?.();
		}
		return this.submitted ? { status: 'unconfirmed', reason: `${reason}: ${revokeFailed ? 'CODEX_GRANT_REVOKE_FAILED; ' : ''}native background process tree stop not verified` } : { status: 'stopped' };
	}
	async dispose(): Promise<void> { if (!this.terminal && !this.settlementUnconfirmed) await this.cancel('dispose'); }
}
