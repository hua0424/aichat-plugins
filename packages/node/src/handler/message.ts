import type { WSResponse, ReceivedMessage, ThinkingStartDTO, ThinkingEndDTO, GroupConfigChangeDTO, AiclawPersonaChangeDTO } from '../stream/protocol.js';
import type { HulaWSClient } from '../server/hula-ws.js';
import { WSReqType } from '../stream/protocol.js';
import type { RunDriver, AgentEvent } from '../agent/events.js';
import { NATIVE_SESSION_LOST } from '../agent/events.js';
import { isDshDriftGateError } from '../agent/dsh/dsh-driver.js';
import { deriveWorkspaceDir } from '../agent/workspace.js';
import { reduceThinking } from '../agent/thinking-map.js';
import { bindingKey } from '../agent/bind-token-store.js';
import { MessageDebouncer } from '../util/debounce.js';
import { AgentCommandHandler } from './agent-command.js';
import { AntiLoopGuard } from './anti-loop.js';
import { GroupConfigCache } from './group-config-cache.js';
import type { HulaApiClient } from '../api/hula-api.js';
import { buildAgentInjection, isFeedbackMessage } from './media-inject.js';
import { buildAgentEnvelope } from './envelope.js';
import { buildSystemPrompt, type AgentPromptTemplates } from '../agent/prompt-templates.js';
import { errMsg } from '../util/err.js';
import { createHash, randomUUID } from 'node:crypto';
import type { AgentCommandRequest } from '../stream/protocol.js';
import type { CapabilityExecution, AgentCapabilityResult, NativeTurnEvent, NativeRef } from '../agent/events.js';
import type { CapabilityRegistry } from '../capability/registry.js';
import type { AgentRun, PreparedRun } from '../agent/events.js';
import { hasUnconfirmedCcCompact, hasUnconfirmedNativeReset, suspensionReason, type ConversationRecord, type ConversationStore, type SuspensionReason } from '../capability/conversations.js';

/**
 * REQ-004 S4: THINKING_END content 帧安全上限（字节）。
 * 256 KiB，**严格高于** server 的 200 KB 截断阈值——这是有意的：
 * server 是唯一的截断权威，仅当收到 content > 200KB 时才截断并置 status=4。
 * 若插件在此处也卡在 200KB，server 永远收不到 >200KB，status=4 会被短路。
 * 本上限只保证 WS 帧不溢出传输层；200KB~256KB 之间的内容仍原样送到 server，
 * 由 server 截断到 200KB 并标记 status=4。
 */
const THINKING_END_MAX_BYTES = 256 * 1024;

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: false });

/**
 * 将字符串截断到至多 maxBytes 个 UTF-8 字节，且不切断多字节字符。
 * 仅用于 THINKING_END 的帧安全；server 仍是唯一截断权威。
 *
 * 注意：不能直接 decode(slice(0, maxBytes))——TextDecoder(fatal:false) 会把尾部
 * 残缺的多字节序列替换成 U+FFFD（3 字节），反而可能让结果 re-encode 后超出 maxBytes。
 * 因此先把切点回退到合法的 UTF-8 字符边界（continuation byte 0b10xxxxxx 之前），
 * 再 decode，保证输出字节数 <= maxBytes 且无乱码。
 */
function capUtf8Bytes(text: string, maxBytes: number = THINKING_END_MAX_BYTES): string {
	const encoded = TEXT_ENCODER.encode(text);
	if (encoded.length <= maxBytes) return text;
	// 从 maxBytes 处向前回退，跳过 UTF-8 续字节（高位 0b10xxxxxx）到字符起始边界
	let end = maxBytes;
	while (end > 0 && (encoded[end] & 0b1100_0000) === 0b1000_0000) {
		end--;
	}
	return TEXT_DECODER.decode(encoded.subarray(0, end));
}

/**
 * REQ-146 (#146): mask `url:` lines so short-lived signed download URLs never reach node logs.
 * Matches a line-leading `url: <value>` (the file-attachment block's url line) and replaces the value.
 * Used only at log sites; the un-redacted text still flows to the agent driver.
 */
function redactUrls(text: string): string {
	// #146 review P1：用 `.+`（而非 `\S+`）吃到行尾——防御 url 内含空格/被截断也整行遮蔽。
	return text.replace(/^(\s*url:\s*).+$/gm, '$1<redacted>');
}

/**
 * REQ-004: Thinking 会话状态
 */
interface ThinkingSession {
	/** sessionKey: aiclaw-{uid}-room-{roomId} */
	sessionKey: string;
	/** server 生成的 thinking 记录 ID（START 广播后回填） */
	thinkingId: string;
	/**
	 * #295: 本轮房间 ID。服务端 THINKING_END 持久化要求显式 thinkingId + roomId（防跨房伪造），
	 * 三条 finalize 路径与 destroy 共用，创建时从会话绑定写入。
	 */
	roomId: string;
	/** 触发消息的 msgId */
	triggerMsgId: string;
	/** 思考开始时间戳 */
	startTime: number;
	/** REQ-004 S4: 思考内容累计，THINKING_END 一次性整发 */
	accumulatedContent: string;
	/** 超时清理定时器 ID */
	timeoutId?: ReturnType<typeof setTimeout>;
	/** 是否已 finalized（防止 onThinkingEnd / handleThinkingEndBroadcast 双重清理） */
	finalized: boolean;
	/**
	 * REQ-008 #75: 本轮 agent 事件全序列，done 时交给 reduceThinking 结算。
	 * accumulatedContent 仍同步维护（超时/广播 partial 帧用），events 仅在 clean done 时归约。
	 */
	events: AgentEvent[];
	/** #299: persisted run owns the room until upstream termination is proven. */
	run?: { id: string; generation: number; agent: AgentRun; abort: AbortController };
	/** A confirmed OpenClaw reset proves this retired run stopped even if its terminal event is late. */
	nativeResetConfirmed?: true;
	/**
	 * aichatoverview#485 (T4): the server authorization generation read when this input was
	 * enqueued. Frozen here so a queued/retried turn can never be re-stamped with a newer
	 * generation at START time — the server re-derives it from current facts and rejects a stale one.
	 */
	authorizationEpoch?: string;
	dm?: NativeDmSender;
	isInputCurrent?: () => boolean;
}

/**
 * aichatoverview#485 (T4): START admission outcome for one exact run.
 * `admitted` — the server persisted the record under a matching authorization generation.
 * `rejected` — a definitive server-side refusal (revoked/stale/not approved/room gone): the run is
 *   terminally dead and must never be re-driven, re-queued or revived by a late receipt or reconnect.
 * `unknown` — transport ambiguity (no receipt in the window): nothing was proven either way, so the
 *   turn stays re-drivable within its bounded retry budget.
 */
type StartOutcome =
	| { status: 'admitted'; thinkingId: string }
	| { status: 'rejected'; error: string }
	| { status: 'unknown' };

type ThinkingEndFrame = { durationMs: number | undefined; status: 'complete' | 'error'; error?: string; content: string };
interface PendingThinkingStart {
	session: ThinkingSession;
	end?: ThinkingEndFrame;
	retry: ReturnType<typeof setInterval>;
	deadline: ReturnType<typeof setTimeout>;
	/**
	 * aichatoverview#485 (T4): a definitive admission refusal that arrived before the START-ready
	 * barrier registered its waiter. Kept on the pending entry so the barrier reads the refusal
	 * instead of mistaking it for transport ambiguity (which would requeue a dead input).
	 */
	rejected?: string;
}
interface PendingThinkingEnd {
	session: ThinkingSession;
	frame: ThinkingEndFrame;
	retry: ReturnType<typeof setInterval>;
	deadline: ReturnType<typeof setTimeout>;
}

/**
 * aichatoverview#485 (T4): server-side authorization refusals from the admission seam.
 * `room_not_accessible` is the room-level refusal; the rest are `authorization_*` reasons.
 * These are definitive: retrying the same input cannot succeed (the permission already changed).
 */
const ADMISSION_DENIAL_PREFIX = 'authorization_';
function isAdmissionDenial(error: string | undefined): boolean {
	if (!error) return false;
	return error.startsWith(ADMISSION_DENIAL_PREFIX) || error === 'room_not_accessible';
}

/**
 * 最近一次收到的用户消息上下文
 */
interface NativeDmSender { uid: string; isOwner: boolean; connection: number }
interface NativeInputScope { roomId: string; requestId: string; authorizationEpoch?: string; dm?: NativeDmSender; dmCommand?: boolean }
interface NativeOrdinaryOwner { agent: () => AgentRun; abort: AbortController; triggerMsgId: string }
interface LastMessageContext {
	// REQ-029 (#29): roomId/fromUid are opaque strings (>2^53-safe).
	roomId: string;
	fromUid: string;
	/**
	 * REQ-011 S3: 发言者显示名（取自 inbound 的 fromUser.name，缺省 'unknown'）。
	 * cc channel 推送时用于对「当前消息」做发言者标注——CC 的反提示注入防御拒绝裸/指令式
	 * channel 文本，必须把消息呈现为「某人发的聊天消息」（`[name(uid)]: content`）才会被正常处理。
	 */
	fromName: string;
	msgId: string;
	/**
	 * REQ-008 #77: 触发消息的会话类型（1=GROUP，2=FRIEND/私聊）。缺省视为群聊（保守）。
	 * opencode driver 据此 + fromUid（私聊的对端）派生隔离的 workspace 目录。
	 */
	roomType: number;
	/**
	 * REQ-008 #77: 私聊对端是否为本 aiclaw 的主人（owner）。
	 * 取自 inbound 消息的 `message.aiclaw.isOwner`（server 算 senderUid==ownerUid，仅私聊推送带）。
	 * 主人私聊 → workspace/owner；非主人私聊 → workspace/<对端uid>。
	 */
	isOwner: boolean;
	/**
	 * aichatoverview#485 (T4): the authorization generation read from the group config cache at
	 * the moment THIS triggering input arrived. Frozen with the input: a queued turn keeps the
	 * generation it was enqueued under, so a later approval cannot retroactively authorize it.
	 */
	authorizationEpoch?: string;
	dm?: NativeDmSender;
}

/**
 * REQ-004 S2: 单房间的处理状态。
 * debounce 队列 / 待处理消息 / 触发上下文均按房间隔离，杜绝跨房间污染。
 */
interface RoomChannel {
	debouncer: MessageDebouncer;
	pendingMessages: string[];
	lastCtx: LastMessageContext;
	openclawBufferScope?: { generation: number; connection?: number; epoch?: string; group: boolean };
	/**
	 * REQ-004 S5: 群聊惰性积累缓冲。
	 * 未触发（未点名机器人）的群消息以 `[name(uid)]: content` 形式 FIFO 入此缓冲，
	 * 上限 50，超出 shift 最旧；下次真正触发时一次性注入 session 再清空。
	 */
	accumulatedMessages: string[];
	/**
	 * REQ-004 S8-7（issue #22）: 本轮触发 BATCH 的防循环标志。
	 * 守卫已从 handleReceiveMessage 移到 triggerAgentLoop 唯一汇聚点——
	 * 思考期间排队的消息经 flushPendingMessages 直推 debouncer 时也必经守卫。
	 * 每条 trigger-eligible 消息（无论是否随即入队）都更新这两个标志：
	 *   - batchSawHuman：本批是否出现过人类消息（出现则本轮按人类轮处理，计数归零）
	 *   - batchAiFromUid：本批最近一条对端 AI 消息的 fromUid（''=本批无对端 AI 消息）
	 * 守卫在 triggerAgentLoop 评估完本批后清零这两个标志（非 skipGuard 路径）。
	 * REQ-029 (#29): fromUid 为不透明字符串，无 AI 哨兵值改用 ''（原为 0）。
	 */
	batchSawHuman: boolean;
	batchAiFromUid: string;
	/**
	 * REQ-004 S8-7: 指数退避窗口。期间新触发的消息入 pendingMessages，待退避轮结束后刷新。
	 * OpenClaw reset fence may hold an elapsed timer until a definitive scoped refusal.
	 */
	antiLoopBackoff?: { timer: ReturnType<typeof setTimeout>; resume?: () => void };
	readonly antiLoopDelaying: boolean;
	/**
	 * #343: 当前暂停回合已通告过的暂停原因（suspensionReason 键）。
	 * 同一原因只通告一次；房间重新可运行时复位，下一个暂停回合会再次通告。
	 */
	suspendNoticeKey?: string;
}

/** REQ-004 S5: 群聊惰性积累缓冲上限（FIFO） */
const ACCUMULATED_MESSAGES_CAP = 50;

/**
 * M4: server 限流拒绝（error code）→ autoReply 文案。单源，rate/daily 两条广播路径共用。
 * error code 不在此表 = 非限流错误（no autoReply）。
 */
const LIMIT_REASONS: Record<string, string> = {
	rate_limit_exceeded: '发言频率限制，已自动跳过本次响应',
	daily_limit_exceeded: '今日发言上限已达，已自动跳过本次响应',
};

/**
 * #343: 会话暂停原因 → 用户可见通告（含处理入口）。排队不执行的静默会被误认为消息没送达；
 * 文案保持中性——不承诺可恢复，也不替 owner 做重置决定。
 */
const SUSPENSION_NOTICES: Record<Exclude<SuspensionReason, 'occupied' | 'disabled'>, string> = {
	'cc-original-cwd-unconfirmed': '助理会话已暂停：原工作目录待 owner 离线核验（confirm-cc-cwd）。你的消息已排队暂不执行，恢复或重置后处理。',
	'cc-original-cwd-missing': '助理会话已暂停：缺少可核验的原工作目录证据。你的消息已排队暂不执行，owner 核验恢复或重置后处理。',
	'cc-native-history-lost': '助理会话已暂停：原生 CC 会话历史丢失，无法续接会话。你的消息已排队暂不执行，重试无法恢复，owner 重置会话（reset-session）后重建。',
	'codex-original-thread-unconfirmed': '助理会话已暂停：原线程待 owner 离线核验（confirm-codex-thread）。你的消息已排队暂不执行，恢复或重置后处理。',
	'stop-unconfirmed': '助理会话已暂停：上一轮执行停止尚未确认。你的消息已排队暂不执行，确认停止或重置后处理。',
};

/**
 * #382: ready 会话真实轮次的续跑失败通告（区别于上方的暂停排队通告）：消息去向必须明确——
 * 已收到、执行失败、原因分类（与 thinking 表 status=2 留痕共用 NATIVE_SESSION_LOST 码）、不可重试、重建入口。
 * fail-closed：不伪造续会话、不自动 reset；重置是 owner 的决定。
 */
const NATIVE_SESSION_LOST_FAILURE_NOTICE =
	`助理会话续跑失败：原生 CC 会话历史已丢失，无法续接会话（${NATIVE_SESSION_LOST}）。`
	+ '你的消息已收到，但本轮未能执行且重试无法恢复；会话已暂停，后续消息将排队暂不执行。'
	+ '请 owner 重置会话（reset-session）后重新开始。';

/**
 * #424: DSH 人设-hash 门的用户可见通告（两处共用：人设变更帧到达时的主动通知、
 * 旧会话撞门被拒时当轮的失败提示）。fail-closed：不断言暂停状态、不自动 reset；
 * 新会话以新人设生效，历史保留在 DSH 侧（driver 无删除路径）。
 */
const DSH_PERSONA_CHANGED_NOTICE =
	'人设已变更：旧会话绑定的是上一版人设，不会静默切换，旧会话续跑会被拒绝。'
	+ '请 owner 显式重置会话（reset-session），重置后新会话将以新人设生效（历史记录保留）。';

/**
 * 消息处理器（REQ-004 Agent Loop 模型）
 * 接收用户消息 → ACK → 去重 → 触发 agent loop → THINKING 流式输出
 */
export class MessageHandler {
	private ws: HulaWSClient;
	private driver: RunDriver;
	private readonly agentCommands: AgentCommandHandler;
	private readonly nativeBindings = new Map<string, Promise<{ token: string; runId: string; thinkingId: string }>>();
	private readonly nativeThinking = new Map<string, ThinkingSession>();
	private readonly nativeTerminal = new Map<string, { token: string; runId: string; thinkingId: string } | null>();
	// REQ-029 (#29): selfUid is an opaque string end-to-end.
	private selfUid: string;

	// REQ-004: 替换 streaming boolean 为 thinkingSessions Map
	private thinkingSessions = new Map<string, ThinkingSession>();
	/** Run-keyed receipts survive room teardown; at most one bounded pending END per run. */
	private pendingThinkingStarts = new Map<string, PendingThinkingStart>();
	private pendingThinkingEnds = new Map<string, PendingThinkingEnd>();
	private readonly START_RECEIPT_TIMEOUT_MS = 30_000;
	/** #404: START-ready barrier + pending END confirmation bound (production 30s; tests may shrink). */
	private startReceiptTimeout(): number { return this.receiptTimeoutMs ?? this.START_RECEIPT_TIMEOUT_MS; }
	/** #404: START-ready barrier waiters, keyed by runId; resolved once by the exact START receipt. */
	private startWaiters = new Map<string, { resolve: (outcome: StartOutcome) => void }>();
	/** Set by destroy(); barrier waiters drop (never re-drive) once torn down. */
	private destroyed = false;

	// REQ-004 S2: 按房间隔离的处理状态（debouncer / pendingMessages / lastCtx）；REQ-029: key 为字符串 roomId
	private roomChannels = new Map<string, RoomChannel>();

	/**
	 * 已处理的 msgId 集合（防重复推送）。
	 * 全局去重是有意为之：msgId 在所有房间间全局唯一，无需按房间隔离；
	 * 上限 500、FIFO 淘汰最旧，避免无界增长。
	 */
	private processedMsgIds = new Set<string>();

	/** thinking session 超时时间（5 分钟） */
	private readonly THINKING_SESSION_TIMEOUT_MS = 5 * 60 * 1000;

	// REQ-004 M3: 防循环守卫 + 群配置缓存
	private antiLoopGuard: AntiLoopGuard;
	private groupConfigCache: GroupConfigCache;
	// aichatoverview#484: 同 room 配置当前读单飞（避免提示风暴叠加请求）
	private configRefreshInFlight = new Map<string, Promise<void>>();
	// aichatoverview#484: 读期间又到提示 → 允许再补跑一轮，但不无限追
	private configRefreshTrailing = new Set<string>();

	// REQ-004 M3: 内嵌 HulaApiClient（仅用于 autoReply / CLI）
	private apiClient: HulaApiClient | null = null;

	// #132: this aiclaw's own display name, resolved once + cached, for the cc system-prompt identity anchor.
	private selfName: string | undefined;

	/**
	 * #188: 本 aiclaw 的人设缓存（owner 配置的 publicPersona）。唯一写入点：prewarmPersona（连接/重连
	 * 预热，正确性基础）与 handleAiclawPersonaChange（server 失效帧重拉，低延迟优化）。null = 无人设。
	 * REQ-018: 人设不再注入 envelope —— 经 openSession chatContext.persona 进各 driver 的 system 层。
	 */
	private persona: string | null = null;

	/**
	 * REQ-018: 本 aiclaw 的 agent prompt 模板缓存（身份锚 + 人设段 + 回复契约的原稿，server 下发）。
	 * 播种点：supervisor buildAgent fail-fast 拉取后经 setPromptTemplates 注入（上线前必有，缺失即不上线）；
	 * 刷新点：onConnected 的 prewarmPromptTemplates（首连 + 每次重连，与 prewarmPersona 同点）。
	 * null = 未拉取/拉取失败 → chatContext.templates 为 undefined → driver 不渲染 system 层（降级）。
	 */
	private templates: AgentPromptTemplates | null = null;

	/** debounce 配置（可注入，便于测试） */
	private readonly debounceOptions?: { waitMs?: number; maxCount?: number; maxWaitMs?: number };

	/**
	 * REQ-008 #76: token 过期回调。多身份监督器注入此回调以「降级单个身份」而非退整个进程。
	 * 必填（aichatoverview#163 删除单身份路径后，每个身份链路都由监督器注入降级回调）。
	 */
	private readonly onTokenExpired: () => void;

	constructor(
		ws: HulaWSClient,
		driver: RunDriver,
		selfUid: string,
		apiClient: HulaApiClient | undefined,
		debounceOptions: { waitMs?: number; maxCount?: number; maxWaitMs?: number } | undefined,
		onTokenExpired: () => void,
		private readonly getConversations: () => ConversationStore,
		private readonly workspaceBase?: string,
		private readonly capabilityRegistry?: CapabilityRegistry,
		/** Test seam: bound the START/END receipt windows below production 30s. */
		private readonly receiptTimeoutMs?: number,
	) {
		this.ws = ws;
		this.driver = driver;
		this.agentCommands = new AgentCommandHandler(driver, selfUid, workspaceBase, {
			prepare: (request, workspace, matchingInvocationPending) => this.prepareCommand(request, workspace, matchingInvocationPending),
			generation: (request) => this.snapshotGeneration(request),
			delivered: (receipt) => { void this.apiClient?.reportAgentCommandResult(receipt)
				.catch(() => console.warn('[handler] agent command delivery callback unconfirmed')); },
			...(['cc', 'openclaw'].includes(driver.type) ? { conversation: (request: AgentCommandRequest) => this.discoveryConversation(request) } : {}),
		});
		this.selfUid = selfUid;
		this.antiLoopGuard = new AntiLoopGuard();
		this.groupConfigCache = new GroupConfigCache();
		this.apiClient = apiClient || null;
		this.debounceOptions = debounceOptions;
		this.onTokenExpired = onTokenExpired;
	}

	/**
	 * REQ-018: this aiclaw's own display name, resolved once + cached, feeding the system-prompt
	 * identity anchor of ALL FOUR drivers (opencode/codex/openclaw/cc). A driver calls it (via
	 * chatContext.getSelfName) only when templates are present, so turns without templates pay nothing.
	 * The model needs to know it IS <name> to recognize @<name> in group chat as itself.
	 */
	private async resolveSelfName(): Promise<string | undefined> {
		if (this.selfName !== undefined) return this.selfName;
		if (!this.apiClient) return undefined;
		try {
			const p = await this.apiClient.getMemberInfo(this.selfUid);
			const name = (p.name ?? p.nickName ?? p.account) as string | undefined;
			if (name) this.selfName = name;
			return this.selfName;
		} catch {
			return undefined;
		}
	}

	private nativeKey(conversationId: string, generation: number, ref: NativeRef): string {
		return JSON.stringify([conversationId, generation, ref.sessionId, ref.turnId ?? ref.inputId ?? ref.messageId]);
	}

	/** Trusted native generation at probe time; an absent local record is reported as 0 (initial), never guessed from server state. */
	private snapshotGeneration(request: AgentCommandRequest): number {
		return this.getConversations().get(this.selfUid, request.roomId)?.generation ?? 0;
	}

	private discoveryConversation(request: AgentCommandRequest) {
		const epoch = request.context.authorizationEpoch;
		if (!epoch) return undefined;
		try {
			const store = this.getConversations(), record = store.get(this.selfUid, request.roomId);
			if (!record || record.adapterInstanceId !== this.driver.type) return undefined;
			const connection = this.ws.openConnectionAttempt;
			const openclaw = this.driver.type === 'openclaw';
			const scope = this.openclawCommandScope(request, connection);
			// Claude scoped model.list reuses its owner-only compact profile.
			const ownerOnly = request.operation === 'invoke';
			const readCurrent = () => {
				const current = store.assertGeneration(this.selfUid, request.roomId, record.generation);
				if (current.conversationId !== record.conversationId || current.state !== 'ready' ||
					(request.context.expectedGeneration !== undefined && request.context.expectedGeneration !== String(record.generation)))
					throw new Error('discovery context changed');
				if (openclaw) {
					if (!this.openclawCommandAdmissionMatches(scope, connection) || !record.nativeState.openclaw?.nativeRef ||
						current.nativeState.openclaw?.nativeRef !== record.nativeState.openclaw?.nativeRef) throw new Error('OpenClaw discovery context changed');
					return current.nativeState.openclaw;
				}
				if (hasUnconfirmedCcCompact(current) || !this.ccCommandAdmissionMatches(request.roomId, epoch, request.context, connection, ownerOnly) ||
					current.nativeState.cc?.sessionId !== record.nativeState.cc?.sessionId || current.nativeState.cc?.workspace !== record.nativeState.cc?.workspace)
					throw new Error('Claude discovery context changed');
				return current.nativeState.cc;
			};
			readCurrent();
			const conversation = { id: record.conversationId, generation: record.generation, assertCurrent: () => { readCurrent(); } };
			return { ...conversation, get nativeState() {
				const state = readCurrent();
				return state ? { version: 1, value: state } : undefined;
			} };
		} catch { return undefined; }
	}

	private ccCommandAdmissionMatches(room: string, epoch: string, context: AgentCommandRequest['context'], connection: number | undefined, ownerOnly: boolean): boolean {
		if (connection === undefined || this.ws.openConnectionAttempt !== connection) return false;
		if (context.roomType === 2) {
			// The authenticated IM envelope authorizes the DM participant and carries a 32-hex epoch.
			return typeof context.isOwner === 'boolean' && (!ownerOnly || context.isOwner) && /^[a-f0-9]{32}$/.test(epoch);
		}
		return !this.groupConfigCache.isStale(this.selfUid, room) && this.groupConfigCache.get(this.selfUid, room)?.authorizationEpoch === epoch;
	}

	private openclawCommandScope(request: AgentCommandRequest, connection = this.ws.openConnectionAttempt): NativeInputScope {
		const { roomType, counterpartUid, isOwner, authorizationEpoch } = request.context;
		const dmCommand = roomType === 2;
		const dm = dmCommand && connection !== undefined && this.ws.isConnected && counterpartUid && typeof isOwner === 'boolean'
			? { uid: counterpartUid, isOwner, connection } : undefined;
		return { requestId: request.requestId, roomId: request.roomId, authorizationEpoch, dmCommand, dm };
	}

	private openclawCommandAdmissionMatches(scope: NativeInputScope, connection: number | undefined): boolean {
		return this.ws.isConnected && connection !== undefined && this.ws.openConnectionAttempt === connection && this.nativeAdmissionMatches(scope);
	}

	private async prepareCommand(request: AgentCommandRequest, workspace?: string, matchingInvocationPending?: true): Promise<{ execution: CapabilityExecution } | { receipt: AgentCapabilityResult } | undefined> {
		const openclaw = this.driver.type === 'openclaw';
		// These controls authorize a core-bound Gateway session, not a node-local directory.
		const gatewaySessionControl = openclaw && ['model.set', 'session.compact', 'session.reset'].includes(request.capabilityId ?? '');
		if ((!workspace && !gatewaySessionControl) || !request.context.authorizationEpoch) {
			if (request.reconcileOnly) return { receipt: { status: 'unknown', error: 'native_request_failed' } };
			throw new Error('trusted execution context required');
		}
		const store = this.getConversations(), room = request.roomId, epoch = request.context.authorizationEpoch;
		const expectedGeneration = request.context.expectedGeneration;
		const ccClear = this.driver.type === 'cc' && request.capabilityId === 'session.reset';
		const ccSessionControl = ccClear || (this.driver.type === 'cc' && request.capabilityId === 'session.compact');
		const ccSkill = this.driver.type === 'cc' && request.capabilityId?.startsWith('skill:');
		const ccScoped = ccSessionControl || ccSkill;
		const connection = this.ws.openConnectionAttempt;
		const openclawScope = this.openclawCommandScope(request, connection);
		if (openclaw && !this.openclawCommandAdmissionMatches(openclawScope, connection))
			return { receipt: { status: request.reconcileOnly ? 'unknown' : 'failed', error: 'authorization_changed' } };
		const dmCommand = this.driver.type === 'codex' && request.context.roomType === 2;
		const dm = dmCommand && connection !== undefined && request.context.counterpartUid && typeof request.context.isOwner === 'boolean'
			? { uid: request.context.counterpartUid, isOwner: request.context.isOwner, connection } : undefined;
		if (ccScoped && (store.get(this.selfUid, room)?.state !== 'ready' || Number(expectedGeneration) === 0 ||
			!this.ccCommandAdmissionMatches(room, epoch, request.context, connection, ccSessionControl))) {
			return { receipt: { status: request.reconcileOnly ? 'unknown' : 'failed', error: 'authorization_changed' } };
		}
		const fingerprint = createHash('sha256').update(JSON.stringify([request.operation, request.capabilityId, request.catalogVersion, request.parameters, workspace, epoch, expectedGeneration])).digest('hex');
		// A reconcileOnly query that hits this request's own terminal journal is read-only evidence,
		// not a new execution: a pure session reset may advance the native generation legitimately.
		// Identity/epoch/fingerprint still have to match, a disabled record still fails closed, and
		// pending/executing journals stay behind the old-generation execution fence below.
		const existing = request.reconcileOnly ? store.getControl(this.selfUid, room, request.requestId) : undefined;
		if (request.reconcileOnly && (!existing || existing.fingerprint !== fingerprint || existing.authorizationEpoch !== epoch))
			return { receipt: { status: 'unknown', error: 'native_request_failed' } };
		const terminalReplay = Boolean(existing?.receipt && ['completed', 'failed', 'noop'].includes(existing.receipt.status)
			&& (existing.receipt.status !== 'completed' || existing.receipt.nativeRef || existing.receipt.effect))
			&& store.get(this.selfUid, room)?.state !== 'disabled';
		if (expectedGeneration !== undefined && !terminalReplay) {
			const generation = Number(expectedGeneration);
			if (!/^\d+$/.test(expectedGeneration) || !Number.isSafeInteger(generation)) {
				return { receipt: { status: 'failed', error: 'authorization_changed' } };
			}
			try {
				if (generation === 0) {
					// 服务端可信快照：0 = 批准时本机尚无会话记录。等待期内若已 reset/换代，记录会存在且代次≠1。
					const record = store.get(this.selfUid, room);
					if (record) store.assertGeneration(this.selfUid, room, 1);
				} else {
					store.assertGeneration(this.selfUid, room, generation);
				}
			} catch {
				// 审批冻结后原生会话已 reset：旧代次永远不能再执行。
				return { receipt: { status: 'failed', error: 'authorization_changed' } };
			}
		}
		if (request.reconcileOnly && matchingInvocationPending && !terminalReplay) {
			// A pending reset's own query can read its uncertainty without settling the live journal.
			return openclaw && request.capabilityId === 'session.reset' && existing?.mayHaveResetNativeSession
				? { receipt: existing.receipt ?? { status: 'unknown', phase: 'outcome', error: 'native_request_failed', generation: String(existing.generation), nativeRef: existing.nativeRef } }
				: undefined;
		}
		const prepared = store.prepareControl(this.selfUid, room, request.requestId, fingerprint, epoch);
		if (!prepared.fresh) {
			const entry = prepared.entry;
			const receipt = entry.receipt ?? store.recordControl(this.selfUid, room, request.requestId,
				{ status: 'unknown', phase: 'outcome', error: 'native_request_failed', generation: String(entry.generation), nativeRef: entry.nativeRef });
			// #505: a reconcileOnly query of this request's own terminal journal is durable native
			// evidence. Replay it as reconciled so the server can repair a record that raced to
			// unknown; never manufacture completed without evidence and never re-execute here.
			const replay = request.reconcileOnly && ['completed', 'failed', 'noop'].includes(receipt.status)
				&& (receipt.status !== 'completed' || receipt.nativeRef || receipt.effect)
				? { ...receipt, reconciled: true } : receipt;
			if (!['accepted', 'unknown'].includes(replay.status) || !this.driver.executeCapability) {
				this.settleRecoveredControl(request, replay, entry.generation); return { receipt: replay };
			}
			if (entry.ccCompactInputId) {
				const current = store.get(this.selfUid, room);
				if (!current || current.generation !== entry.generation || current.nativeState.cc?.sessionId !== entry.nativeRef?.sessionId)
					return { receipt: { status: 'unknown', phase: 'outcome', error: 'authorization_changed', generation: String(entry.generation), nativeRef: entry.nativeRef } };
			}
			// Journal identity was checked above. This branch has no execution/mutation handles.
			const recovered = await this.driver.executeCapability({ workspace, signal: AbortSignal.timeout(10_000), capabilityId: request.capabilityId!,
				catalogVersion: request.catalogVersion!, parameters: request.parameters,
				...(ccScoped ? { roomType: request.context.roomType, isOwner: request.context.isOwner } : {}),
				recovery: { generation: entry.generation, nativeRef: entry.nativeRef, value: entry.recovery, receipt,
					...(entry.ccCompactInputId ? { ccCompactInputId: entry.ccCompactInputId } : {}) } });
			const persisted = store.recordControl(this.selfUid, room, request.requestId, recovered);
			this.settleRecoveredControl(request, persisted, entry.generation);
			return { receipt: persisted };
		}
		const record = store.assertGeneration(this.selfUid, room, prepared.entry.generation), generation = record.generation;
		const openclawReset = openclaw && request.capabilityId === 'session.reset';
		const assertCurrent = () => {
			const current = store.assertGeneration(this.selfUid, room, generation);
			if (ccScoped && (current.conversationId !== record.conversationId || current.state !== 'ready' ||
				!this.ccCommandAdmissionMatches(room, epoch, request.context, connection, ccSessionControl) ||
				current.nativeState.cc?.sessionId !== record.nativeState.cc?.sessionId || current.nativeState.cc?.workspace !== record.nativeState.cc?.workspace ||
				(ccSkill && JSON.stringify(current.nativeState.cc?.skillObservation) !== JSON.stringify(record.nativeState.cc?.skillObservation))))
				throw new Error('Claude command authorization changed');
			// The original submitted reset may finish cleaning up an old run that paused meanwhile.
			if (openclaw && (current.conversationId !== record.conversationId || (current.state !== 'ready' &&
				!(openclawReset && current.controls?.some(c => c.requestId === request.requestId && c.generation === generation && c.mayHaveResetNativeSession))) ||
				hasUnconfirmedNativeReset(current, request.requestId) || !this.openclawCommandAdmissionMatches(openclawScope, connection) ||
				current.nativeState.openclaw?.nativeRef !== record.nativeState.openclaw?.nativeRef))
				throw new Error('OpenClaw command authorization changed');
		};
		const systemPrompt = this.templates ? buildSystemPrompt(this.templates, { displayName: await this.resolveSelfName(), uid: this.selfUid, persona: this.persona }) : '';
		const execution = this.controlExecution(openclaw ? openclawScope : { requestId: request.requestId, roomId: room, authorizationEpoch: epoch, dm, dmCommand },
			ccScoped || openclaw ? record : store.assertGeneration(this.selfUid, room, generation), systemPrompt,
			(receipt) => { void this.apiClient?.reportAgentCommandResult({ ...receipt, requestId: request.requestId, roomId: room })
				.catch(() => console.error('[command] control receipt publication failed; retained for explicit query')); }, undefined, ccScoped || openclaw ? assertCurrent : undefined,
			openclawReset);
		if (!ccScoped) return { execution };
		if (!workspace) throw new Error('trusted Claude workspace required');
		return { execution: { ...execution,
			submitted: async () => { throw new Error('Scoped Claude commands cannot use generic native submission'); },
			...(ccSessionControl ? { reserveCcCompact: (sessionId: string, inputId: string) => {
				assertCurrent();
				store.submitCcCompact(this.selfUid, room, request.requestId, sessionId, inputId);
				return (receipt?: AgentCapabilityResult) => store.releaseCcCompact(this.selfUid, room, request.requestId, inputId, receipt);
			} } : {}),
			...(ccClear ? { completeCcClear: (inputId: string, newSessionId: string) => {
				assertCurrent();
				return store.completeCcClear(this.selfUid, room, request.requestId, inputId, newSessionId, workspace);
			} } : {}),
		} };
	}
	private nativeAdmissionMatches({ roomId: room, authorizationEpoch: epoch, dm, dmCommand }: Omit<NativeInputScope, 'requestId'>): boolean {
		if (dm || dmCommand) return !!dm && this.ws.openConnectionAttempt === dm.connection && (dmCommand ? /^[a-f0-9]{32}$/.test(epoch ?? '') : epoch === undefined);
		if (!epoch) return false;
		const config = this.groupConfigCache.get(this.selfUid, room);
		return config?.approved === true && config.authorizationEpoch === epoch && !this.groupConfigCache.isStale(this.selfUid, room);
	}

	private controlExecution(scope: NativeInputScope, record: ConversationRecord, systemPrompt: string,
		report?: (receipt: AgentCapabilityResult) => void, owner?: NativeOrdinaryOwner, assertScopedCurrent?: () => void, openclawReset = false): CapabilityExecution {
		const store = this.getConversations(), room = scope.roomId, epoch = scope.authorizationEpoch, requestId = scope.requestId;
		const generation = record.generation, provider = this.driver.type;
		const assertCurrent = assertScopedCurrent ?? (() => {
			const current = store.assertGeneration(this.selfUid, room, generation);
			if (owner && (current.state !== 'ready' || !this.nativeAdmissionMatches(scope)))
				throw new Error('native ordinary authorization changed');
		});
		return {
			requestId, systemPrompt, contextKey: record.contextKey, promptOwner: this.selfUid, authorizationEpoch: epoch,
			selectedModel: record.selectedModel,
			getSelectedModel: () => store.assertGeneration(this.selfUid, room, generation).selectedModel,
			conversation: { id: record.conversationId, generation, assertCurrent,
				get nativeState() {
					const state = (provider === 'codex' ? store.assertGeneration(record.identityId, room, generation) : record).nativeState[provider];
					return state ? { version: 1 as const, value: state } : undefined;
				},
				saveNativeState: async (state) => { assertCurrent(); store.saveControlNativeState(this.selfUid, room, generation, this.driver.type, state.value as Record<string, unknown>); },
				registerNativeAlias: async (alias) => { assertCurrent(); store.registerNative(this.driver.type, alias.id, this.selfUid, room, undefined, alias.scope); },
				registerNative: async (id, state) => { assertCurrent(); store.registerNative(this.driver.type, id, this.selfUid, room, state.value as Record<string, unknown>); },
			},
			saveRecovery: async (value) => store.saveControlRecovery(this.selfUid, room, requestId, value),
			submitted: async (ref) => {
				assertCurrent();
				// Ordinary chat has no server-authorized command envelope. Do not steer a known old-epoch owner.
				if (this.driver.turnBindingProof) {
					const target = this.driver.turnBindingProof.attachmentTarget(store.getControl(this.selfUid, room, requestId)?.recovery?.value, ref);
					if (target) {
						const original = this.nativeThinking.get(this.nativeKey(record.conversationId, generation, target));
						const dm = scope.dm;
						if ((owner || scope.dmCommand) && original && original.authorizationEpoch !== epoch)
							throw new Error('native steer authorization changed');
						if (dm || scope.dmCommand || original?.dm) {
							const prior = original?.dm;
							if (!dm || !prior || !this.nativeAdmissionMatches(scope) || prior.uid !== dm.uid || prior.isOwner !== dm.isOwner || prior.connection !== dm.connection)
								throw new Error('native steer participant changed');
						}
					}
				}
				store.submitControl(this.selfUid, room, requestId, ref, openclawReset);
			},
			selectModel: async (model) => {
				if (provider === 'openclaw') assertCurrent();
				store.selectModel(this.selfUid, room, generation, model);
			},
			replaceSession: async (id, state, expectedModel) => {
				// Pinned OpenClaw completes native cleanup before changing S. The separate old
				// lifecycle event may arrive later; it is not another prerequisite for reset.
				if (openclawReset) assertCurrent();
				const next = store.replaceNativeSession(this.selfUid, room, generation, provider, id, state.value as Record<string, unknown>, expectedModel, openclawReset ? requestId : undefined);
				const channel = openclawReset ? this.roomChannels.get(room) : undefined;
				if (channel) this.discardOpenclawBuffer(channel);
				for (const session of this.nativeThinking.values()) if (session.roomId === room && session.run?.generation === generation && session.timeoutId) {
					clearTimeout(session.timeoutId); session.timeoutId = undefined;
				}
				const key = bindingKey(this.selfUid, room), old = this.thinkingSessions.get(key);
				if (old?.run?.generation === generation) {
					this.thinkingSessions.delete(key); old.sessionKey = `${key}:retired:${generation}`; this.thinkingSessions.set(old.sessionKey, old);
					if (openclawReset) old.nativeResetConfirmed = true;
				}
				return next.generation;
			},
			bindTurn: (turn, ready) => this.bindCommandTurn(scope, turn, ready, owner),
			assertReplyAdmission: () => {
				if (!this.nativeAdmissionMatches(scope)) throw new Error('native reply authorization changed');
			},
			emit: async (event) => {
				if (event.type === 'turn') { this.settleCommandTurn(event.turn); return; }
				const before = openclawReset && store.getControl(this.selfUid, room, requestId);
				const receipt = store.recordControl(this.selfUid, room, requestId, event.receipt);
				if (before && before.mayHaveResetNativeSession && before.receipt?.status !== 'failed' && receipt.status === 'failed') {
					const channel = this.roomChannels.get(room);
					if (channel) {
						let scoped = false;
						try { assertCurrent(); scoped = true; } catch { /* The refusal proves no change, not continuing admission. */ }
						const buffered = channel.openclawBufferScope;
						if (scoped && this.openclawBufferIsCurrent(room, channel) &&
							(!buffered?.group || this.nativeAdmissionMatches({ roomId: room, authorizationEpoch: buffered.epoch }))) {
							channel.suspendNoticeKey = undefined;
							if (channel.antiLoopBackoff) channel.antiLoopBackoff.resume?.();
							else this.flushPendingMessages(room);
						} else this.discardOpenclawBuffer(channel);
					}
				}
				if (owner && receipt.status === 'unknown' && receipt.nativeRef && store.get(this.selfUid, room)?.generation === generation) {
					const key = this.nativeKey(record.conversationId, generation, receipt.nativeRef), session = this.nativeThinking.get(key);
					if (session?.run?.agent === owner.agent() && session.run.generation === generation && !this.nativeTerminal.has(key) &&
						store.get(this.selfUid, room)?.pendingRuns?.some(run => run.runId === session.run!.id && run.generation === generation)) {
						if (session.timeoutId) { clearTimeout(session.timeoutId); session.timeoutId = undefined; }
						store.markStopUnconfirmed(session.run.id);
					}
				}
				// Ordinary inputs have no command-result transport; both use the same durable control.
				report?.(receipt);
			},
		};
	}

	private settleRecoveredControl(request: AgentCommandRequest, receipt: AgentCapabilityResult, generation: number): void {
		const ref = receipt.nativeRef;
		if (!['completed', 'failed'].includes(receipt.status) || !ref?.inputId || ref.parentId !== ref.inputId || !ref.messageId) return;
		const store = this.getConversations(), record = store.get(this.selfUid, request.roomId);
		if (!record) return;
		const key = this.nativeKey(record.conversationId, generation, ref);
		if (!this.nativeThinking.has(key)) {
			const matches = (record.pendingRuns ?? []).filter((run) => {
				const value = run.recovery?.value as Partial<NativeRef> | undefined;
				return run.generation === generation && value?.sessionId === ref.sessionId && value.inputId === ref.inputId;
			});
			if (matches.length !== 1) return;
			const pending = matches[0], binding = record.replyBindings?.find((b) => b.runId === pending.runId);
			if (!binding?.thinkingId || binding.authorizationEpoch !== request.context.authorizationEpoch || !store.resolveReplyBinding(binding.token)) return;
			const agent: AgentRun = { events: { async *[Symbol.asyncIterator]() {} }, cancel: async () => ({ status: 'unsupported' }), dispose: async () => {} };
			const session: ThinkingSession = { sessionKey: `native:${key}`, thinkingId: binding.thinkingId, roomId: request.roomId, triggerMsgId: '',
				startTime: Date.parse(pending.startedAt), accumulatedContent: '', finalized: false, events: [], authorizationEpoch: binding.authorizationEpoch,
				run: { id: pending.runId, generation, agent, abort: new AbortController() } };
			this.nativeThinking.set(key, session); this.thinkingSessions.set(session.sessionKey, session);
		}
		this.settleCommandTurn({ eventId: `${request.requestId}:recovered`, conversationId: record.conversationId, generation, nativeRef: ref,
			requestIds: [request.requestId], relation: 'attached', phase: receipt.status === 'completed' ? 'completed' : 'failed' });
	}

	private bindCommandTurn(request: NativeInputScope, turn: NativeTurnEvent, ready?: Promise<void>,
		owner?: NativeOrdinaryOwner): Promise<{ token: string; runId: string; thinkingId: string; relation?: 'new' | 'attached' }> {
		const store = this.getConversations(), proof = this.driver.turnBindingProof, provider = this.driver.type;
		const validateInput = (proofReady = true) => {
			const record = store.assertGeneration(this.selfUid, request.roomId, turn.generation);
			const control = store.getControl(this.selfUid, request.roomId, request.requestId);
			if (record.adapterInstanceId !== provider || record.conversationId !== turn.conversationId || record.identityId !== this.selfUid ||
				(owner && (record.state !== 'ready' || !this.nativeAdmissionMatches(request))) ||
				(!request.authorizationEpoch && !(owner && request.dm)) || !control || control.authorizationEpoch !== (request.authorizationEpoch ?? null) ||
				control.generation !== turn.generation || control.state !== 'submitted' || turn.phase !== 'bound' ||
				turn.requestIds.length !== 1 || turn.requestIds[0] !== request.requestId) throw new Error('native input association unconfirmed');
			const relation = proof!.assertInput(record.nativeState[provider], control.recovery?.value, turn.nativeRef, request.requestId, proofReady);
			if (relation === 'attached' && !this.nativeAdmissionMatches(request))
				throw new Error('native input authorization changed');
			return record;
		};
		if (proof) { try { validateInput(!ready); } catch (error) { return Promise.reject(error); } }
		const key = this.nativeKey(turn.conversationId, turn.generation, turn.nativeRef);
		if (this.nativeTerminal.has(key)) {
			if (proof) return Promise.reject(new Error('native turn already terminal'));
			const completed = this.nativeTerminal.get(key);
			return completed && this.getConversations().resolveReplyBinding(completed.token)
				? Promise.resolve(completed) : Promise.reject(new Error('completed native binding unavailable'));
		}
		const validateLease = (binding: { token: string; runId: string; thinkingId: string }) => {
			const record = validateInput(), lease = store.resolveReplyBinding(binding.token);
			const context = store.resolveReplyContext(binding.token, [{ provider, nativeId: turn.nativeRef.sessionId }]);
			const original = record.pendingRuns?.find((r) => r.runId === binding.runId && r.generation === turn.generation);
			if (!lease || lease.runId !== binding.runId || lease.thinkingId !== binding.thinkingId || lease.generation !== turn.generation ||
				lease.conversationId !== record.conversationId || lease.authorizationEpoch !== request.authorizationEpoch ||
				context?.identityId !== this.selfUid || context.roomId !== request.roomId || context.conversationId !== record.conversationId ||
				context.generation !== turn.generation || !original || !proof!.matchesRun(original.recovery?.value, turn.nativeRef, true))
				throw new Error('original native START lease unconfirmed');
		};
		const existing = this.nativeBindings.get(key);
		if (existing) return !proof ? existing : Promise.all([existing, ready]).then(([binding]) => {
			if (this.nativeTerminal.has(key)) throw new Error('native turn already terminal');
			validateLease(binding);
			return { ...binding, relation: 'attached' as const };
		});
		const pending = (async () => {
			if (ready) await ready;
			const record = store.assertGeneration(this.selfUid, request.roomId, turn.generation);
			if (proof) {
				validateInput();
				proof.assertOrigin(store.getControl(this.selfUid, request.roomId, request.requestId)?.recovery?.value, turn.nativeRef);
				if (record.pendingRuns?.some(run => proof.matchesRun(run.recovery?.value, turn.nativeRef, false)))
					throw new Error('original native owner exists but its START lease is unconfirmed');
			}
			else if (record.conversationId !== turn.conversationId || !turn.nativeRef.messageId || !turn.nativeRef.inputId || turn.nativeRef.parentId !== turn.nativeRef.inputId) throw new Error('native turn association unconfirmed');
			const runId = randomUUID();
			const bound = store.beginRun(this.selfUid, request.roomId, runId, { authorizationEpoch: request.authorizationEpoch, nativeTurn: turn.nativeRef });
			if (proof) {
				await bound.saveRecovery(store.getControl(this.selfUid, request.roomId, request.requestId)!.recovery!);
				validateInput();
			}
			// This lifecycle is created AFTER native proof; ordinary input retains its real resource owner.
			const agent: AgentRun = owner?.agent() ?? { events: { async *[Symbol.asyncIterator]() {} }, cancel: async () => ({ status: 'unsupported' }), dispose: async () => {} };
			const session: ThinkingSession = { sessionKey: `native:${key}`, thinkingId: '', roomId: request.roomId, triggerMsgId: owner?.triggerMsgId ?? '',
				startTime: Date.now(), accumulatedContent: '', finalized: false, events: [], authorizationEpoch: request.authorizationEpoch, dm: request.dm,
				run: { id: runId, generation: turn.generation, agent, abort: owner?.abort ?? new AbortController() } };
			this.nativeThinking.set(key, session); this.thinkingSessions.set(session.sessionKey, session);
			if (owner) session.timeoutId = setTimeout(() => {
				if (session.finalized || this.nativeThinking.get(key) !== session || store.get(this.selfUid, session.roomId)?.generation !== turn.generation) return;
				session.finalized = true;
				this.sendThinkingEnd(session, { durationMs: Date.now() - session.startTime, status: 'error', error: 'thinking_session_timeout', content: session.accumulatedContent });
				this.teardownSession(session, session.roomId, true);
			}, Math.max(1, this.THINKING_SESSION_TIMEOUT_MS - (Date.now() - session.startTime)));
			const retry = setInterval(() => { if (this.ws.isConnected) this.sendThinkingStart(session); }, 2_000); retry.unref?.();
			const deadline = setTimeout(() => { this.forgetThinkingStart(runId); }, this.startReceiptTimeout()); deadline.unref?.();
			this.pendingThinkingStarts.set(runId, { session, retry, deadline });
			const receipt = this.waitStartReceipt(runId); this.sendThinkingStart(session);
			const outcome = await receipt;
			if (outcome.status !== 'admitted') {
				this.forgetThinkingStart(runId); if (session.timeoutId) clearTimeout(session.timeoutId); store.markStopUnconfirmed(runId);
				throw new Error('native START receipt unconfirmed');
			}
			if (proof) validateLease({ token: bound.replyToken, runId, thinkingId: outcome.thinkingId });
			return { token: bound.replyToken, runId, thinkingId: outcome.thinkingId, ...(proof ? { relation: 'new' as const } : {}) };
		})();
		this.nativeBindings.set(key, pending);
		return pending;
	}
	private settleCommandTurn(turn: NativeTurnEvent): void {
		const key = this.nativeKey(turn.conversationId, turn.generation, turn.nativeRef), session = this.nativeThinking.get(key);
		if (!session || this.nativeTerminal.has(key)) return;
		if (turn.event) { session.events.push(turn.event); if (turn.event.type === 'thinking') session.accumulatedContent += turn.event.text; }
		if (turn.phase === 'bound') return;
		this.nativeTerminal.set(key, null);
		if (session.timeoutId) { clearTimeout(session.timeoutId); session.timeoutId = undefined; }
		if (!session.finalized) {
			session.finalized = true;
			this.sendThinkingEnd(session, { durationMs: Date.now() - session.startTime, status: turn.phase === 'completed' ? 'complete' : 'error',
				...(turn.phase !== 'completed' ? { error: 'native_request_failed' } : {}), content: session.accumulatedContent });
		}
		this.releaseRun(session);
	}

	private sendThinkingStart(session: ThinkingSession): void {
		if (session.isInputCurrent && !session.isInputCurrent()) return;
		this.ws.send(WSReqType.THINKING_START, {
			fromUid: this.selfUid,
			roomId: session.roomId,
			triggerMsgId: session.triggerMsgId || undefined,
			...(session.run ? { clientRunId: session.run.id } : {}),
			// aichatoverview#485 (T4): declare which authorization generation this input belongs to.
			// The server re-derives it from current facts; a mismatch is a definitive refusal.
			...(session.authorizationEpoch ? { authorizationEpoch: session.authorizationEpoch } : {}),
		});
	}

	/** Reconnect retries only exact run frames; server returns their persisted original result. */
	onConnected(): void {
		for (const { session } of this.pendingThinkingStarts.values()) this.sendThinkingStart(session);
		for (const { session, frame } of this.pendingThinkingEnds.values()) this.emitThinkingEnd(session, frame);
	}

	private forgetThinkingStart(runId: string): void {
		const pending = this.pendingThinkingStarts.get(runId);
		if (!pending) return;
		clearInterval(pending.retry);
		clearTimeout(pending.deadline);
		this.pendingThinkingStarts.delete(runId);
	}

	/**
	 * #404: wait for the exact START receipt of one run, bounded by the receipt window.
	 * aichatoverview#485 (T4): resolves with a typed admission outcome — a definitive server
	 * refusal is NOT the same as a missing receipt, and must never be retried.
	 */
	private waitStartReceipt(runId: string): Promise<StartOutcome> {
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				this.startWaiters.delete(runId);
				resolve({ status: 'unknown' });
			}, this.startReceiptTimeout());
			timer.unref?.();
			this.startWaiters.set(runId, { resolve: (outcome) => {
				clearTimeout(timer);
				this.startWaiters.delete(runId);
				resolve(outcome);
			} });
		});
	}

	private forgetThinkingEnd(runId: string): void {
		const pending = this.pendingThinkingEnds.get(runId);
		if (!pending) return;
		clearInterval(pending.retry);
		clearTimeout(pending.deadline);
		this.pendingThinkingEnds.delete(runId);
	}

	private emitThinkingEnd(session: ThinkingSession, frame: ThinkingEndFrame): void {
		this.ws.send(WSReqType.THINKING_END, {
			thinkingId: session.thinkingId || undefined,
			...(session.run ? { clientRunId: session.run.id } : {}),
			roomId: session.roomId,
			durationMs: frame.durationMs,
			status: frame.status,
			...(frame.error !== undefined ? { error: frame.error } : {}),
			content: capUtf8Bytes(frame.content),
		});
	}

	/**
	 * 单点发送 THINKING_END：run-scoped END waits for the exact START receipt, never a room's latest ID.
	 * 三条 finalize 路径（timeout/complete/error）共用，帧结构一处维护。error 缺省时不带该字段。
	 */
	private sendThinkingEnd(
		session: ThinkingSession,
		frame: { durationMs: number | undefined; status: 'complete' | 'error'; error?: string; content: string },
	): void {
		if (session.run && !session.thinkingId) {
			const pending = this.pendingThinkingStarts.get(session.run.id);
			if (!pending) {
				console.error(`[thinking] START receipt unavailable; END refused run=${session.run.id}`);
				return;
			}
			pending.end = { ...frame, content: capUtf8Bytes(frame.content) };
			return;
		}
		if (session.run && !this.pendingThinkingEnds.has(session.run.id)) {
			const runId = session.run.id;
			const retry = setInterval(() => { if (this.ws.isConnected) this.emitThinkingEnd(session, frame); }, 2_000);
			const deadline = setTimeout(() => {
				console.error(`[thinking] END confirmation timed out run=${runId} thinking=${session.thinkingId}`);
				this.forgetThinkingEnd(runId);
			}, this.startReceiptTimeout());
			retry.unref?.();
			deadline.unref?.();
			this.pendingThinkingEnds.set(runId, { session, frame, retry, deadline });
		}
		this.emitThinkingEnd(session, frame);
	}

	/**
	 * 会话收尾（所有终结路径共用）：可选 best-effort 关闭 driver session（唤醒仍 park 的 for-await）、
	 * 从 thinkingSessions 删除、flush 待发消息。clean-complete/error 路径不关（迭代器已自然结束）→ closeDriver=false。
	 */
	private teardownSession(session: ThinkingSession, _roomId: string, closeDriver: boolean): void {
		if (closeDriver) void this.stopRun(session, 'thinking interrupted');
		// Local dispose is not proof of upstream termination; releaseRun owns cleanup.
	}

	private releaseRun(session: ThinkingSession): void {
		if (!session.run || this.thinkingSessions.get(session.sessionKey) !== session) return;
		const store = this.getConversations!();
		try {
			const binding = store.get(this.selfUid, session.roomId)?.replyBindings?.find((b) => b.runId === session.run!.id);
			store.finishRun(session.run.id);
			for (const [key, value] of this.nativeThinking) if (value === session) {
				// Keep only immutable, leased attachment facts, never transcript/agent/prompt or completed promises.
				this.nativeTerminal.set(key, binding?.thinkingId ? { token: binding.token, runId: binding.runId, thinkingId: binding.thinkingId } : null);
				this.nativeThinking.delete(key); this.nativeBindings.delete(key);
			}
			this.thinkingSessions.delete(session.sessionKey);
			this.flushPendingMessages(session.roomId);
		} catch (error) {
			console.error(`[handler] run ${session.run.id} could not be released: ${errMsg(error)}`);
			try { store.markStopUnconfirmed(session.run.id); } catch { /* keep room occupied */ }
		}
	}

	private async stopRun(session: ThinkingSession, reason: string): Promise<void> {
		const run = session.run;
		if (!run || this.thinkingSessions.get(session.sessionKey) !== session) return;
		if (session.nativeResetConfirmed) {
			run.abort.abort(); // Local stream only; no additional native stop against the reused K.
			this.releaseRun(session);
			return;
		}
		try {
			this.getConversations!().markCancelling(run.id);
		} catch (error) {
			console.error(`[handler] cannot persist cancellation gate for ${run.id}: ${errMsg(error)}`);
			return; // never cancel and reopen the queue after an unrecorded state transition
		}
		run.abort.abort();
		try {
			const result = await run.agent.cancel(reason);
			if (result.status === 'stopped') this.releaseRun(session);
			else this.getConversations!().markStopUnconfirmed(run.id);
		} catch (error) {
			console.error(`[handler] cancel run ${run.id} failed: ${errMsg(error)}`);
			try { this.getConversations!().markStopUnconfirmed(run.id); } catch { /* keep occupied */ }
		}
	}

	/** Called after reset HTTP response completes; never waits for a legacy close as stop proof. */
	async cancelRun(roomId: string, expectedRunId?: string): Promise<void> {
		const session = this.thinkingSessions.get(bindingKey(this.selfUid, roomId));
		if (session?.run && (expectedRunId === undefined || session.run.id === expectedRunId)) {
			if (session.timeoutId) clearTimeout(session.timeoutId);
			if (!session.finalized) {
				session.finalized = true;
				this.sendThinkingEnd(session, { durationMs: Date.now() - session.startTime, status: 'error', error: 'conversation_reset', content: session.accumulatedContent });
			}
			await this.stopRun(session, 'conversation reset');
		}
	}

	private canSettleGeneration(roomId: string, generation: number): boolean {
		const r = this.getConversations().get(this.selfUid, roomId);
		return r?.generation === generation || r?.detachedGenerations?.includes(generation) === true;
	}
	private runReady(roomId: string): boolean {
		if (!this.getConversations) return true;
		const record = this.getConversations().get(this.selfUid, roomId);
		return !record || (record.state === 'ready' && !hasUnconfirmedNativeReset(record) && (Boolean(this.driver.createNativeInput) || !record.pendingRuns?.some((run) => !record.detachedGenerations?.includes(run.generation))));
	}

	private openclawInputRevision(roomId: string): string {
		const record = this.getConversations?.().get(this.selfUid, roomId);
		// An in-progress START/preparation cannot resume the same native attempt across a reset.
		return `${record?.generation ?? 1}:${record?.controls?.filter(c => c.generation === record.generation && c.mayHaveResetNativeSession).length ?? 0}`;
	}

	private openclawBufferIsCurrent(roomId: string, channel: RoomChannel): boolean {
		const scope = channel.openclawBufferScope;
		if (!scope) return true;
		return this.ws.isConnected && this.ws.openConnectionAttempt === scope.connection &&
			(this.getConversations?.().get(this.selfUid, roomId)?.generation ?? 1) === scope.generation &&
			this.groupConfigCache.get(this.selfUid, roomId)?.authorizationEpoch === scope.epoch &&
			(!scope.group || !scope.epoch || this.nativeAdmissionMatches({ roomId, authorizationEpoch: scope.epoch }));
	}

	private discardOpenclawBuffer(channel: RoomChannel): void {
		clearTimeout(channel.antiLoopBackoff?.timer);
		channel.antiLoopBackoff = undefined;
		channel.debouncer.cancel();
		channel.pendingMessages = [];
		channel.accumulatedMessages = [];
		channel.batchSawHuman = false;
		channel.batchAiFromUid = '';
		channel.suspendNoticeKey = undefined;
		channel.openclawBufferScope = undefined;
	}

	private rejectDuringNativeReset(roomId: string): boolean {
		if (this.driver.type !== 'openclaw') return false;
		const record = this.getConversations?.().get(this.selfUid, roomId);
		if (!record || !hasUnconfirmedNativeReset(record)) return false;
		const channel = this.getRoomChannel(roomId);
		if (channel.suspendNoticeKey !== 'native-reset-unconfirmed') {
			channel.suspendNoticeKey = 'native-reset-unconfirmed';
			this.sendNotice(roomId, '助理会话已暂停：原生会话重置的结果尚未确认。受阻消息不会执行，也不会自动重试。请勿重发重置命令。');
		}
		return true;
	}

	/**
	 * REQ-146 (#146): resolve a SHORT-lived signed download URL for a media message so the agent can
	 * access the file (server stopped emitting the old 7-day body.url). Returns the signed url on success;
	 * on no apiClient / signDownload failure returns undefined, letting buildAgentInjection fall back to
	 * body.url (old pre-deploy messages) or skip the attachment. Never crashes the message loop.
	 *
	 * IMPORTANT: never logs the URL. On failure it logs only msgId/roomId + a non-URL error string
	 * (signDownload's thrown message carries the HTTP status/server msg, not the signed url).
	 */
	private async resolveDownloadUrl(message: ReceivedMessage['message']): Promise<string | undefined> {
		if (!this.apiClient) return undefined;
		try {
			const { url } = await this.apiClient.signDownload(message.id);
			if (!url?.trim()) {
				// #146: 服务端 200 但 data.url 空——补观测（曾静默返回 undefined→媒体消息被跳）。不打 url 明文。
				console.warn(`[media] signDownload msgId=${String(message.id)} returned empty url (server ok, no data.url)`);
				return undefined;
			}
			return url;
		} catch (err) {
			console.warn(
				`[media] signDownload failed msgId=${String(message.id)} roomId=${String(message.roomId)}; falling back to embedded url if present: ${errMsg(err)}`,
			);
			return undefined;
		}
	}

	/**
	 * REQ-004 S2: 获取/创建指定房间的处理通道。
	 * 每个房间有独立的 debouncer，flush 时只触发该房间的 agent loop。
	 */
	private getRoomChannel(roomId: string): RoomChannel {
		let channel = this.roomChannels.get(roomId);
		if (!channel) {
			const debouncer = new MessageDebouncer((merged) => {
				this.triggerAgentLoop(roomId, merged).catch((err) => {
					console.error(`[handler] triggerAgentLoop unhandled error (room ${roomId}):`, err.message);
				});
			}, this.debounceOptions);
			channel = {
				debouncer,
				pendingMessages: [],
				lastCtx: { roomId, fromUid: '', fromName: 'unknown', msgId: '', roomType: 1, isOwner: false },
				accumulatedMessages: [],
				batchSawHuman: false,
				batchAiFromUid: '',
				get antiLoopDelaying(): boolean { return this.antiLoopBackoff !== undefined; },
			};
			this.roomChannels.set(roomId, channel);
		}
		return channel;
	}

	handle(msg: WSResponse): void {
		switch (msg.type) {
			case 'agentCommand':
				// A frame delivered after close must not start even an unscoped CC inventory child.
				if (this.driver.type === 'cc' && this.ws.openConnectionAttempt === undefined) break;
				if (this.apiClient) void this.agentCommands.handle(msg.data).then(async (result) => {
					if (result) await this.apiClient!.reportAgentCommandResult(result);
				}).catch(() => console.warn('[handler] agent command result callback unconfirmed'));
				break;
			case 'receiveMessage':
				// REQ-146: media messages now resolve a short-lived signed URL (async) before injection,
				// so handleReceiveMessage is async. ACK/dedup run in its synchronous prefix (before any await),
				// so they still fire promptly; we don't await here (fire-and-forget, mirroring prior behavior).
				this.handleReceiveMessage(msg.data as ReceivedMessage).catch((err) => {
					console.error('[handler] handleReceiveMessage error:', errMsg(err));
				});
				break;
			case 'thinkingStart':
				this.handleThinkingStartBroadcast(msg.data as ThinkingStartDTO);
				break;
			case 'groupConfigChange':
				this.handleGroupConfigChange(msg.data as GroupConfigChangeDTO);
				break;
			case 'aiclawPersonaChanged':
				// #188: fire-and-forget（对齐 receiveMessage 的异步调用风格）——重拉是低延迟优化，
				// 失败只 console.warn 保留旧缓存，绝不让一帧失效通知打断 WS 帧循环。
				this.handleAiclawPersonaChange(msg.data as AiclawPersonaChangeDTO).catch((err) => {
					console.error('[handler] handleAiclawPersonaChange error:', errMsg(err));
				});
				break;
			case 'thinkingEnd':
				this.handleThinkingEndBroadcast(msg.data as ThinkingEndDTO);
				break;
			case 'thinkingRejected': {
				const data = msg.data as ThinkingEndDTO;
				const pending = data.clientRunId ? this.pendingThinkingEnds.get(data.clientRunId) : undefined;
				if (pending && pending.session.thinkingId === data.thinkingId && pending.session.roomId === String(data.roomId)) {
					if (data.error !== 'thinking_end_unknown') this.forgetThinkingEnd(data.clientRunId!);
					console.error(`[thinking] END ${data.error === 'thinking_end_unknown' ? 'unconfirmed; retrying' : 'rejected'} run=${data.clientRunId} thinking=${data.thinkingId}: ${data.error ?? 'unknown'}`);
				}
				break;
			}
			case 'tokenExpired':
				// REQ-008 #76: 降级本身份（不退整个进程）。回调必填——监督器为每条身份链路注入。
				console.error('[handler] Token expired, degrading this identity...');
				this.onTokenExpired();
				break;
			case 'aiclawAuthRequest':
				console.warn('[handler] Machine code auth request received. Waiting for owner approval...');
				break;
			default:
				break;
		}
	}

	private async handleReceiveMessage(data: ReceivedMessage): Promise<void> {
		const msgId = String(data.message.id);
		const connection = this.ws.openConnectionAttempt;

		// 1. 发送 ACK（REQ-029 #29: msgId 作为不透明字符串发送，绝不 Number()——>2^53 会精度丢失）
		this.ws.send(WSReqType.ACK, {
			msgId,
			timestamp: Date.now(),
		});

		// 2. 去重
		if (this.processedMsgIds.has(msgId)) {
			return;
		}
		this.processedMsgIds.add(msgId);
		if (this.processedMsgIds.size > 500) {
			const oldest = this.processedMsgIds.values().next().value;
			if (oldest) this.processedMsgIds.delete(oldest);
		}

		// 3. 忽略自己发的消息
		if (String(data.fromUser.uid) === String(this.selfUid)) return;
		// Visible system/command feedback never enters media signing, accumulation or the agent queue.
		if (isFeedbackMessage(data.message)) return;
		// REQ-029 (#29): normalize inbound ids with String(...) (NOT Number()) — opaque strings end-to-end.
		const roomId = String(data.message.roomId);
		const mediaType = data.message.type, media = mediaType === 3 || mediaType === 4;
		if ((mediaType === 1 || media) && this.rejectDuringNativeReset(roomId)) return;
		const revision = media && this.driver.type === 'openclaw' ? this.openclawInputRevision(roomId) : undefined;
		const epoch = revision !== undefined ? this.groupConfigCache.get(this.selfUid, roomId)?.authorizationEpoch : undefined;
		// REQ-146 (#146): resolve a short-lived download URL only for media; text stays synchronous.
		const resolvedFileUrl = media ? await this.resolveDownloadUrl(data.message) : undefined;
		if (revision !== undefined && this.rejectDuringNativeReset(roomId)) return;
		if (revision !== undefined && (revision !== this.openclawInputRevision(roomId) ||
			epoch !== this.groupConfigCache.get(this.selfUid, roomId)?.authorizationEpoch)) {
			this.sendNotice(roomId, '助理会话或授权已变化，本条媒体消息未执行，也不会自动重试。');
			return;
		}
		const content = buildAgentInjection(data.message, resolvedFileUrl);
		if (!content?.trim()) {
			// #146: 空注入即跳过——补一行观测（曾是静默黑洞，导致 objectKey-only 文件消息无声丢失）。
			// 只打类型/长度/布尔，绝不打 url 明文。
			if (mediaType === 3 || mediaType === 4) {
				const bodyUrlBlank = !((data.message.body as { url?: string })?.url?.trim());
				console.log(
					`[handler] media msgId=${msgId} type=${mediaType} skipped: empty injection (signedUrlLen=${resolvedFileUrl?.length ?? 0}, bodyUrlBlank=${bodyUrlBlank})`,
				);
			}
			return;
		}

		const fromUid = String(data.fromUser.uid);
		const isFromAi = data.fromUser.userType === 4; // 4 = AICLAW

		// 5. 【M3】AI 互触发开关检查
		if (isFromAi) {
			const config = this.groupConfigCache.get(this.selfUid, roomId);
			if (!config?.respondToAi) {
				console.log(`[handler] Skipping AI message (respondToAi=false) msgId=${msgId}`);
				return;
			}
		}

		const channel = this.getRoomChannel(roomId);

		// 5.5. 【S5】@ 触发闸门 + 惰性积累
		//   私聊（roomType=2）始终触发；群聊默认需点名（mention_required），缺省/未知 roomType 视为群聊（保守）。
		//   未触发的群消息以 `[name(uid)]: content` 入积累缓冲，**不**入 pendingMessages、**不**触发；
		//   下次触发时由 triggerAgentLoop 一次性注入。
		//   注意：此判定必须在「thinking 活跃入队」(step 6) 之前——否则未点名消息会被错误地排入 pendingMessages 并在本轮思考结束后误触发。
		const roomType = data.message.roomType;
		const isPrivate = roomType === 2;
		if (this.driver.type === 'openclaw') {
			if (!this.openclawBufferIsCurrent(roomId, channel)) this.discardOpenclawBuffer(channel);
			channel.openclawBufferScope = { generation: this.getConversations?.().get(this.selfUid, roomId)?.generation ?? 1,
				connection, epoch: this.groupConfigCache.get(this.selfUid, roomId)?.authorizationEpoch, group: !isPrivate };
		}
		// 私聊始终触发；群聊：mentionRequired（缺省 true，与 server 新默认对齐）关闭时全触发，开启时仅显式
		// @ 机器人（atUidList 含 selfUid）才算点名——0=@所有人 不算点名（裁决）。短路求值：私聊不读群配置/atUid。
		const triggerEligible =
			isPrivate ||
			!(this.groupConfigCache.get(this.selfUid, roomId)?.mentionRequired ?? true) ||
			(data.message.body?.atUidList ?? []).map(String).includes(String(this.selfUid));

		if (!triggerEligible) {
			// 惰性积累：标注发言者，FIFO 上限 50。@所有人 落在此处（不触发但仍积累）。
			const name = data.fromUser.name ?? 'unknown';
			channel.accumulatedMessages.push(`[${name}(${fromUid})]: ${content}`);
			if (channel.accumulatedMessages.length > ACCUMULATED_MESSAGES_CAP) {
				channel.accumulatedMessages.shift();
			}
			console.log(`[handler] Message accumulated (not mentioned) room=${roomId}, buffer: ${channel.accumulatedMessages.length}`);
			return;
		}

		if (this.rejectDuringCcCompact(roomId, channel)) return;

		// 缓存消息上下文（按房间隔离）。REQ-008 #77: roomType 透传给 driver 的 chatContext，
		// 缺省/未知 roomType 与上方 @ 闸门一致按群聊（1）保守处理。
		// isOwner 取自 inbound 的 message.aiclaw.isOwner（仅私聊推送带 aiclaw ext；群聊缺省 false）。
		const isOwner = data.message.aiclaw?.isOwner === true;
		// REQ-011 S3: cache the sender display name so the cc channel push can attribute the current message.
		const fromName = data.fromUser.name ?? 'unknown';
		// aichatoverview#485 (T4): freeze the authorization generation this input arrived under.
		// The generation belongs to the INPUT, never to the moment a queued turn finally starts.
		const nativeDm = isPrivate && this.driver.type === 'codex' && this.driver.createNativeInput;
		const dm = nativeDm && typeof data.message.aiclaw?.isOwner === 'boolean' && data.fromUser.uid != null && fromUid.trim() && connection !== undefined
			? { uid: fromUid, isOwner, connection } : undefined;
		if (nativeDm && !dm) return; // No authenticated DM participant: do not batch, requeue or fall back.
		const authorizationEpoch = nativeDm ? undefined : this.groupConfigCache.get(this.selfUid, roomId)?.authorizationEpoch;
		channel.lastCtx = { roomId, fromUid, fromName, msgId, roomType: roomType ?? 1, isOwner, authorizationEpoch, dm };

		// REQ-146: redact any `url:` line before previewing — media injections now embed a short-lived
		// signed download URL that must NEVER reach node logs.
		console.log(`[handler] Message from ${data.fromUser.name ?? 'unknown'}(${data.fromUser.uid}) in room ${roomId}: ${redactUrls(content).substring(0, 50)}...`);

		// 5.6. 【S8-7 issue #22】更新本轮触发 BATCH 的防循环标志。
		//   必须在「思考活跃/退避入队」(step 6) 之前——无论该消息随即入队还是直接 debounce，
		//   它都属于「下一次 triggerAgentLoop 的本批」，守卫在汇聚点统一评估整批。
		//   人类消息一旦出现即标记 batchSawHuman（本轮按人类轮处理，反影子化）；
		//   对端 AI 消息记录其 fromUid（self 已在 step 3 早返回，这里 isFromAi 必是对端）。
		if (isFromAi) {
			channel.batchAiFromUid = fromUid;
		} else {
			channel.batchSawHuman = true;
		}

		const sessionKey = bindingKey(this.selfUid, roomId);

		// 6. thinking 活跃 **或** 处于退避窗口时入队——退避窗口内不另起触发、不丢消息，
		//    待 rescheduled 触发的思考结束后随 flushPendingMessages 处理。
		if ((!this.driver.createNativeInput && this.thinkingSessions.has(sessionKey)) || channel.antiLoopDelaying || !this.runReady(roomId)) {
			channel.pendingMessages.push(content);
			this.syncSuspensionNotice(roomId, channel); // #343: 暂停排队必须对用户可见
			console.log(`[handler] Message queued (thinking active or anti-loop delaying) room=${roomId}, pending: ${channel.pendingMessages.length}`);
			return;
		}

		// 7. 正常触发（防循环守卫已移至 triggerAgentLoop 唯一汇聚点，按 BATCH 评估）
		channel.suspendNoticeKey = undefined; // #343: 房间可运行 → 上一个暂停通告回合结束
		channel.debouncer.push(content);
	}

	private async nativeOrdinaryInput(requestId: string, roomId: string, triggerMsgId: string, generation: number, authorizationEpoch: string | undefined, dm: NativeDmSender | undefined,
		message: string, systemPrompt: string, workspace: string, abort: AbortController): Promise<void> {
		let agent!: AgentRun;
		const record = this.getConversations().assertGeneration(this.selfUid, roomId, generation);
		const execution = this.controlExecution({ requestId, roomId, authorizationEpoch, dm }, record, systemPrompt, undefined,
			{ agent: () => agent, abort, triggerMsgId });
		try {
			agent = this.driver.createNativeInput!({ message, workspace, signal: abort.signal, execution });
			for await (const _event of agent.events) { /* Native events settle through the shared control execution. */ }
		} catch (error) {
			console.error(`[handler] native ordinary input failed: ${errMsg(error)}`);
			const receipt = this.getConversations().getControl(this.selfUid, roomId, requestId)?.receipt;
			if (!receipt || !['completed', 'failed'].includes(receipt.status))
				await execution.emit({ type: 'receipt', receipt: { status: 'unknown', generation: String(generation), nativeRef: receipt?.nativeRef, error: 'native ordinary outcome unconfirmed; do not resubmit' } });
		} finally {
			try { await agent?.dispose(); }
			catch (error) { console.error(`[handler] native ordinary cleanup failed: ${errMsg(error)}`); }
		}
	}
	/**
	 * REQ-004 Agent Loop 触发汇聚点。
	 * 所有触发路径（直达 debounce / pendingMessages flush / 退避 reschedule）都经此进入，
	 * 因此防循环守卫在此处按本轮 BATCH 统一评估，杜绝排队消息绕过守卫（issue #22）。
	 * @param skipGuard 退避 reschedule 调用时为 true：本轮守卫已评估过，不再重复评估/退避。
	 */
	private async triggerAgentLoop(roomId: string, message: string, skipGuard = false): Promise<void> {
		if (!this.ws.isConnected) {
			console.warn('[handler] WS not connected, dropping AI request');
			return;
		}

		const channel = this.roomChannels.get(roomId);
		if (!channel || !channel.lastCtx.msgId) {
			console.warn(`[handler] No message context for room ${roomId}, dropping AI request`);
			return;
		}

		if (!this.openclawBufferIsCurrent(roomId, channel)) {
			this.discardOpenclawBuffer(channel);
			return;
		}
		const record = this.driver.type === 'openclaw' ? this.getConversations?.().get(this.selfUid, roomId) : undefined;
		if (record && hasUnconfirmedNativeReset(record)) {
			// A previously admitted debounce may mature during the fence; hold it for an exact refusal.
			channel.pendingMessages.unshift(message);
			return;
		}
		if (this.rejectDuringCcCompact(roomId, channel)) {
			channel.batchSawHuman = false;
			channel.batchAiFromUid = '';
			return;
		}
		const revision = this.driver.type === 'openclaw' ? this.openclawInputRevision(roomId) : undefined;
		const inputCurrent = () => revision === undefined || revision === this.openclawInputRevision(roomId);
		const { msgId, roomType, fromUid, isOwner, authorizationEpoch, dm } = channel.lastCtx;
		const sessionKey = bindingKey(this.selfUid, roomId);
		if (!this.runReady(roomId)) {
			channel.pendingMessages.push(message);
			this.syncSuspensionNotice(roomId, channel); // #343
			return;
		}

		// 【S8-7 issue #22】防循环守卫：在汇聚点按本轮 BATCH 评估，先于创建 thinking / 发 THINKING_START。
		//   - skipGuard=true（退避 reschedule 落地）跳过：本轮已评估过，不重复评估。
		//   - 本批仅当「无人类消息 且 出现过对端 AI 消息」才算一轮 AI-to-AI（反影子化：人类消息一票否决）。
		if (!skipGuard) {
			const isFromAi = !channel.batchSawHuman && channel.batchAiFromUid !== '';
			const fromUid = channel.batchAiFromUid;
			const guardResult = this.antiLoopGuard.check({
				roomId,
				fromUid,
				selfUid: this.selfUid,
				content: message,
				isFromAi,
			});
			// 评估完即清零本批标志（下一批重新积累）
			channel.batchSawHuman = false;
			channel.batchAiFromUid = '';

			if (guardResult.action === 'block') {
				console.log(`[anti-loop] block roomId=${roomId} reason=${guardResult.reason}`);
				this.sendAutoReply(roomId, guardResult.reason ?? 'rate limited');
				return;
			}

			if (guardResult.action === 'delay') {
				console.log(`[anti-loop] delay roomId=${roomId} delayMs=${guardResult.delayMs} aiRoundCount=${this.antiLoopGuard.getAiRoundCount(roomId)}`);
				// This batch has not entered START or native preparation. Keep its already-checked
				// backoff through a fence, unlike an in-progress attempt guarded by inputCurrent.
				const resume = () => {
					if (this.roomChannels.get(roomId) !== channel || channel.antiLoopBackoff !== backoff) return;
					if (!this.openclawBufferIsCurrent(roomId, channel)) {
						this.discardOpenclawBuffer(channel);
						return;
					}
					const current = this.driver.type === 'openclaw' ? this.getConversations?.().get(this.selfUid, roomId) : undefined;
					if (current && hasUnconfirmedNativeReset(current)) {
						backoff.resume = resume;
						return;
					}
					channel.antiLoopBackoff = undefined;
					// Do not count the same batch again in the anti-loop guard.
					this.triggerAgentLoop(roomId, message, true).catch((err) => {
						console.error(`[handler] triggerAgentLoop (anti-loop reschedule) unhandled error (room ${roomId}):`, err.message);
					});
				};
				const backoff: NonNullable<RoomChannel['antiLoopBackoff']> = { timer: setTimeout(resume, guardResult.delayMs) };
				channel.antiLoopBackoff = backoff;
				return;
			}
			// 'allow'：继续
		}

		// 并发防护：必须先于「消费/清空积累缓冲」——只有真正进入交付路径时才消费缓冲，否则早返回会丢弃
		// 已清空但从未发送的群聊上下文（P1-a）。REQ-011 S2：cc 现为 node-driven，
		// 与 openclaw/opencode/codex 共用此标准守卫与 drop 语义（其消息内容不会因此丢失）。
		if ((!this.driver.createNativeInput && this.thinkingSessions.has(sessionKey)) || !this.runReady(roomId)) {
			console.warn(`[handler] Thinking session already active or paused for ${sessionKey}`);
			channel.pendingMessages.push(message);
			this.syncSuspensionNotice(roomId, channel); // #343
			return;
		}

		// REQ-004 S5: 消费惰性积累的群聊上下文（自上次回复以来未点名的消息），随后清空缓冲。
		// 必须放在并发防护早返回之后——只有真正进入交付（thinking session）时才消费/清空缓冲，
		// 否则早返回会丢弃已清空但从未发送的群聊上下文。
		const accumulated = channel.accumulatedMessages;
		channel.accumulatedMessages = [];

		// REQ-013 S1: build the ONE unified inbound-attribution envelope for ALL FOUR drivers at this
		// common layer (see ./envelope.ts). openclaw/opencode/codex/cc all now receive the identical
		// `[HuLa 群聊]/[HuLa 私聊]\n[name(uid)]: ...` transcript instead of each inventing its own format.
		// REQ-018: buildAgentEnvelope is now PURE attributed text (room header + [name(uid)] lines).
		// The 人设 block is RETIRED from the per-turn message — persona + templates travel via
		// chatContext and each driver renders them into its SYSTEM layer at session open.
		const agentEnvelope = buildAgentEnvelope({
			roomType,
			fromName: channel.lastCtx.fromName,
			fromUid,
			accumulated,
			message,
		});

		// REQ-013 S1 / AC5: single observability point for the assembled envelope (BL-018-aligned). Log the
		// EXACT text handed to the driver — room header + `[name(uid)]` attribution — with newlines escaped
		// so it stays one grep-able line; capped at 300 chars to bound log volume. This is the only place the
		// four-driver envelope is emitted, so a log grep here is the structural evidence for AC1/AC5.
		// REQ-146: redact `url:` lines — the media file-attachment block now carries a short-lived signed
		// download URL, which must NEVER be printed. The real (un-redacted) envelope still goes to the driver.
		console.log(
			`[handler] envelope→driver(${this.driver.type}) room=${roomId} from=${channel.lastCtx.fromName}(${fromUid}) roomType=${roomType}: ${redactUrls(agentEnvelope).slice(0, 300).replace(/\n/g, '\\n')}`,
		);

		// 创建 thinking session（thinkingId 初始为空，等 server 广播回填）
		const session: ThinkingSession = {
			sessionKey,
			thinkingId: '',
			roomId,
			triggerMsgId: msgId,
			startTime: Date.now(),
			accumulatedContent: '',
			finalized: false,
			events: [],
			// aichatoverview#485 (T4): the input's generation travels with the run, never re-read at START.
			authorizationEpoch,
			...(revision !== undefined ? { isInputCurrent: inputCurrent } : {}),
		};

		// Persist the run slot before emitting THINKING_START or touching the native driver.
		// #404: beginRun also mints the opaque per-run reply binding (persisted in the same commit).
		const cfg = this.groupConfigCache.get(this.selfUid, roomId);
		const workspaceContext = {
			roomType, roomId, counterpartUid: fromUid, isOwner,
			workspaceDir: cfg?.workspaceDir, account: cfg?.account,
		};
		{
			let begunId: string | undefined;
			try {
				const store = this.getConversations();
				const id = randomUUID();
				const workspace = this.workspaceBase ? deriveWorkspaceDir(this.workspaceBase, this.selfUid, workspaceContext) : undefined;
				if (this.driver.createNativeInput && (!workspace || !this.nativeAdmissionMatches({ roomId, authorizationEpoch, dm }))) {
					console.warn('[handler] native ordinary admission unavailable; dropping input'); return;
				}
				const native = this.driver.createNativeInput ? store.prepareControl(this.selfUid, roomId, id,
					createHash('sha256').update(JSON.stringify(['ordinary', agentEnvelope, workspace, store.get(this.selfUid, roomId)?.generation ?? 1])).digest('hex'), authorizationEpoch ?? null).entry : undefined;
				if (native && store.assertGeneration(this.selfUid, roomId, native.generation).state !== 'ready') throw new Error('native ordinary admission unavailable');
				const bound = native ? undefined : store.beginRun(this.selfUid, roomId, id, { authorizationEpoch });
				begunId = bound ? id : undefined;
				// Render server templates once at the core boundary; adapters only inject the prepared prompt.
				let nameTimer: ReturnType<typeof setTimeout> | undefined;
				let selfName: string | undefined;
				try {
					if (this.templates) selfName = await Promise.race([
						this.resolveSelfName(),
						new Promise<never>((_, reject) => {
							nameTimer = setTimeout(() => reject(new Error('RUN_PREPARATION_TIMEOUT')),
								Math.max(1, this.THINKING_SESSION_TIMEOUT_MS - (Date.now() - session.startTime)));
						}),
					]);
				} finally { if (nameTimer) clearTimeout(nameTimer); }
				const systemPrompt = this.templates
					? buildSystemPrompt(this.templates, { displayName: selfName, uid: this.selfUid, persona: this.persona }) : '';
				const abort = new AbortController();
				if (native) {
					// Once in the native lane, even recovery/receipt IO failure must never re-enter legacy preparation/replay.
					await this.nativeOrdinaryInput(id, roomId, msgId, native.generation, authorizationEpoch, dm, agentEnvelope, systemPrompt, workspace!, abort)
						.catch(error => console.error(`[handler] native ordinary settlement failed; do not resubmit: ${errMsg(error)}`));
					return;
				}
				if (!bound) throw new Error('ordinary run admission unavailable');
				if (this.driver.type === 'openclaw') {
					if (!inputCurrent()) throw new Error('OpenClaw reset superseded input preparation');
					bound.assertCurrent();
				}
				const prepared: PreparedRun = {
					runId: id, message: agentEnvelope, systemPrompt,
					...(this.driver.type === 'cc' && roomType !== 2 && authorizationEpoch !== undefined ? { authorizationEpoch } : {}),
					contextKey: bound.contextKey, promptOwner: this.selfUid,
					bindToken: this.driver.type === 'cc' ? store.mintToken(this.selfUid, roomId) : undefined,
					// #404: frozen per-run binding; fixed to one thinkingId by the exact START
					// receipt (barrier below) before the native stream is consumed.
					replyToken: bound.replyToken,
					get replyThinkingId() { return session.thinkingId || undefined; },
					selectedModel: store.get(this.selfUid, roomId)?.selectedModel,
					getSelectedModel: () => store.assertGeneration(this.selfUid, roomId, bound.generation).selectedModel,
					assertReplySettlement: (ref) => bound.assertReplySettlement(ref),
					onNativeBound: (ref) => {
						const key = this.nativeKey(bound.conversationId, bound.generation, ref);
						if (!session.thinkingId) throw new Error('START not ready');
						if (this.driver.turnBindingProof) {
							const recovery = store.get(this.selfUid, roomId)?.pendingRuns?.find(run => run.runId === id)?.recovery;
							// Existing pending run + frozen START lease, not a second admission/journal. No await before map visibility.
							bound.saveRecovery(this.driver.turnBindingProof.bindSubmittedRun(recovery, ref, id));
							bound.assertReplySettlement(ref);
							if (this.nativeBindings.has(key) && this.nativeThinking.get(key)?.run?.id !== id)
								throw new Error('native Codex turn already has a different original START lease');
						}
						this.nativeBindings.set(key, Promise.resolve({ token: bound.replyToken, runId: id, thinkingId: session.thinkingId }));
						this.nativeThinking.set(key, session);
					},
					transcriptKey: sessionKey,
					workspace: this.workspaceBase
						? deriveWorkspaceDir(this.workspaceBase, this.selfUid, workspaceContext) : undefined,
					conversation: {
						id: bound.conversationId, generation: bound.generation,
						assertCurrent: () => {
							bound.assertCurrent();
							if (!inputCurrent() || (this.driver.type === 'openclaw' && this.groupConfigCache.get(this.selfUid, roomId)?.authorizationEpoch !== authorizationEpoch))
								throw new Error('OpenClaw run reset or authorization changed');
						},
						nativeState: bound.nativeState[this.driver.type]
							? { version: 1, value: bound.nativeState[this.driver.type] } : undefined,
						saveNativeState: async (v) => bound.saveNativeState(this.driver.type, v.value as Record<string, unknown>),
						registerNativeAlias: async (v) => bound.registerNativeAlias(this.driver.type, v.id, v.scope),
						registerNative: async (id, state) => bound.registerNative(this.driver.type, id,
							state.value as Record<string, unknown>),
					},
					saveRecovery: async (v) => bound.saveRecovery(v),
					capabilities: { invoke: async (command, args, requestId) => {
						bound.assertCurrent();
						if (!this.apiClient || !this.capabilityRegistry) throw new Error('capability channel unavailable');
						return this.capabilityRegistry.invoke(command, {
							aiclawUid: this.selfUid, roomId, apiClient: this.apiClient,
							generation: bound.generation, requestId,
						}, args);
					} },
					signal: abort.signal,
				};
				const agent = this.driver.createRun(prepared);
				session.run = { id, generation: bound.generation, abort, agent };
			} catch (error) {
				if (begunId) {
					try { this.getConversations().finishRun(begunId); }
					catch (releaseError) { console.error(`[handler] pre-submit run ${begunId} remains occupied: ${errMsg(releaseError)}`); }
				}
				if (inputCurrent()) {
					channel.accumulatedMessages = [...accumulated, ...channel.accumulatedMessages];
					channel.pendingMessages.unshift(message);
					this.syncSuspensionNotice(roomId, channel); // #343: 准备失败常因暂停竞态——通告真实状态
				} else if (!this.destroyed) this.flushPendingMessages(roomId);
				console.error(`[handler] run preparation failed for ${sessionKey}: ${errMsg(error)}`);
				return;
			}
		}

		// 设置 5 分钟超时定时器（P-M2-3）
		session.timeoutId = setTimeout(() => {
			if (session.finalized) return;
			session.finalized = true;
			console.error(`[thinking] timeout session=${sessionKey} after ${this.THINKING_SESSION_TIMEOUT_MS}ms`);
			this.sendThinkingEnd(session, {
				durationMs: Date.now() - session.startTime,
				status: 'error',
				error: 'thinking_session_timeout',
				content: session.accumulatedContent,
			});
			// REQ-008 #75: best-effort 收尾 driver session，让卡住的迭代器能终止。
			this.teardownSession(session, roomId, true);
		}, Math.max(1, this.THINKING_SESSION_TIMEOUT_MS - (Date.now() - session.startTime)));

		this.thinkingSessions.set(sessionKey, session);

		console.log(`[thinking] start msgId=${msgId} sessionKey=${sessionKey}`);

		// A retry keeps the T08 runId; never infer a CLI command's run from this room slot.
		if (session.run) {
			const runId = session.run.id;
			const retry = setInterval(() => { if (this.ws.isConnected) this.sendThinkingStart(session); }, 2_000);
			const deadline = setTimeout(() => {
				console.error(`[thinking] START receipt timed out; END unavailable run=${runId}`);
				this.forgetThinkingStart(runId);
				this.startWaiters.get(runId)?.resolve({ status: 'unknown' });
				this.startWaiters.delete(runId);
			}, this.startReceiptTimeout());
			retry.unref?.();
			deadline.unref?.();
			this.pendingThinkingStarts.set(runId, { session, retry, deadline });
		}
		this.sendThinkingStart(session);

		// #404 START-ready barrier: the native stream is consumed only after the exact START
		// receipt fixes this run's reply binding. Unconfirmed → 0 native submit, 0 reply POST,
		// no success claim; the run slot is released and the message requeued for a later turn.
		// The wait reuses the bounded receipt window and never stacks into the CLI budget.
		// aichatoverview#485 (T4): a definitive refusal is terminal — it is never requeued, never
		// retried on reconnect, and never revived by a late receipt. Only transport ambiguity
		// (unknown) stays re-drivable, within the same bounded receipt window.
		if (session.run) {
			const barrierRun = session.run;
			const barrierRunId = barrierRun.id;
			// A refusal can land between emitting START and registering the waiter; the pending entry
			// keeps it so this read sees the refusal instead of falling through to transport ambiguity.
			const early = this.pendingThinkingStarts.get(barrierRunId)?.rejected;
			const outcome: StartOutcome = early
				? { status: 'rejected', error: early }
				: await this.waitStartReceipt(barrierRunId);
			if (outcome.status !== 'admitted' || !inputCurrent()) {
				this.forgetThinkingStart(barrierRunId);
				if (session.timeoutId) clearTimeout(session.timeoutId);
				if (!session.finalized && session.thinkingId && !inputCurrent()) this.sendThinkingEnd(session, {
					durationMs: Date.now() - session.startTime, status: 'error', error: 'conversation_reset', content: session.accumulatedContent,
				});
				session.finalized = true;
				// A concurrent teardown may have released the slot already — only release what is
				// still pending, so a normal destroy/barrier race never logs a false "occupied".
				try {
					if (this.getConversations().pendingRuns().some((r) => r.runId === barrierRunId))
						this.getConversations().finishRun(barrierRunId);
				} catch (releaseError) { console.error(`[handler] unconfirmed run ${barrierRunId} remains occupied: ${errMsg(releaseError)}`); }
				try { await barrierRun.agent.dispose(); }
				catch (disposeError) { console.error(`[handler] unconfirmed run ${barrierRunId} dispose failed: ${errMsg(disposeError)}`); }
				if (this.thinkingSessions.get(session.sessionKey) === session) this.thinkingSessions.delete(session.sessionKey);
				if (!inputCurrent()) {
					if (!this.destroyed) this.flushPendingMessages(roomId);
					return;
				}
				if (outcome.status === 'rejected') {
					// The authorization/approval behind this input is gone: the batch is spent for good.
					// Do NOT repush the debouncer — a retried turn would just be refused again, and
					// re-adding the message would let a later approval look like it authorized THIS input.
					console.error(`[thinking] START refused (${outcome.error}); native run not submitted, input dropped run=${barrierRunId}`);
					return;
				}
				// Transport ambiguity: the room is ready again (slot released), re-drive the turn
				// through the debouncer (2s backoff, no hot loop) rather than parking it in pendingMessages.
				// After teardown the turn is dropped with everything else — never resurrected.
				channel.accumulatedMessages = [...accumulated, ...channel.accumulatedMessages];
				if (!this.destroyed) channel.debouncer.push(message);
				console.error(`[thinking] START unconfirmed; native run not submitted run=${barrierRunId}`);
				return;
			}
		}

		// Native runs consume only the prepared, generation-bound core input.
		// done 事件：clean finalize-complete，用 reduceThinking 归约整段事件序列，
		// 帧字节必须与既有 onThinkingEnd 完全一致。
		const finalizeComplete = (cancelledReason?: string) => {
			if (session.finalized) return;
			session.finalized = true;
			if (session.timeoutId) clearTimeout(session.timeoutId);
			const outcome = reduceThinking(session.events);
			// 可选 driver 钩子：openclaw 借此过滤自有的 NO_REPLY 哨兵及空/纯空白思考正文；其它 driver 无钩子 → 逐字节不变。
			const rawContent = this.driver.finalizeThinking?.(outcome.content) ?? outcome.content;
			const durationMs = cancelledReason === undefined ? outcome.durationMs : Date.now() - session.startTime;
			this.sendThinkingEnd(session, { durationMs, content: rawContent,
				...(cancelledReason === undefined ? { status: 'complete' } : { status: 'error', error: cancelledReason }) });
			console.log(`[thinking] end session=${sessionKey} durationMs=${durationMs}`);
			// clean-complete：迭代器已自然结束，不再 close（closeDriver=false）。
			this.teardownSession(session, roomId, false);
		};

		// error 事件：与既有 onError 一致的 finalize-error 路径。
		const finalizeError = (message: string) => {
			if (session.finalized) return;
			session.finalized = true;
			if (session.timeoutId) clearTimeout(session.timeoutId);
			console.error(`[thinking] error session=${sessionKey} reason=${message}`);
			this.sendThinkingEnd(session, {
				durationMs: Date.now() - session.startTime,
				status: 'error',
				error: message,
				content: session.accumulatedContent,
			});
			this.teardownSession(session, roomId, false);
		};

		let runDone = false;
		let nativeCancelledReason: string | undefined;
		try {
			const stream = session.run!.agent.events;
			for await (const ev of stream) {
				// Reset invalidates a generation even if its HTTP-response cancellation callback has not run yet.
				if (session.run && !this.canSettleGeneration(roomId, session.run.generation)) {
					session.finalized = true;
					await this.stopRun(session, 'stale generation');
					break;
				}
				if (session.finalized) break;
				session.events.push(ev);
				if (ev.type === 'thinking') {
					// REQ-004 S4: 仅本地累计（超时/广播 partial 帧用），不再逐帧发 THINKING_DELTA。
					session.accumulatedContent += ev.text;
				} else if (ev.type === 'done') {
					runDone = true;
					continue;
				} else if (ev.type === 'error') {
					finalizeError(ev.message);
					if (ev.message.startsWith(`${NATIVE_SESSION_LOST}:`)) this.nativeSessionLost(session, channel); // #382
					if (ev.message.startsWith('NATIVE_OUTCOME_UNKNOWN:')) this.getConversations().markStopUnconfirmed(session.run!.id);
					else await this.stopRun(session, ev.message);
					break;
				} else if (ev.type === 'cancelled') {
					if (ev.nativeTerminalConfirmed) {
						nativeCancelledReason = ev.reason;
						runDone = true;
						continue; // Still require natural stream return before releasing the run.
					}
					finalizeError(ev.reason);
					await this.stopRun(session, ev.reason);
					break;
				}
				// REQ-010 S1: the agent reply path via a terminal event is retired. The agent
				// replies out-of-band by running `aichat send-message` (the loopback capability),
				// so there is no per-event reply side-effect here. 'tool' events only feed
				// reduceThinking's accounting at done.
			}
			if (session.run && !session.finalized) {
				if (runDone && this.canSettleGeneration(roomId, session.run.generation)) {
					finalizeComplete(nativeCancelledReason);
					this.releaseRun(session); // Proven terminal AND stream return.
				} else {
					finalizeError('UNEXPECTED_EOF');
					this.getConversations!().markStopUnconfirmed(session.run.id);
				}
			}
		} catch (err) {
			const message = errMsg(err);
			finalizeError(message);
			// #424: the DSH prompt-hash gate rejects pre-submit (nothing ran, nothing
			// to stop) — surface the explicit-reset notice at the point of need.
			// The fail-closed pause below still parks later turns until owner reset-session rebuilds.
			if (isDshDriftGateError(message)) this.sendNotice(roomId, DSH_PERSONA_CHANGED_NOTICE);
			if (session.run) this.getConversations!().markStopUnconfirmed(session.run.id);
		} finally {
			if (session.nativeResetConfirmed) this.releaseRun(session);
			void session.run!.agent.dispose();
		}
	}

	/** P-M2-2: 接收 server 的 thinkingStart 广播，回填 thinkingId */
	private handleThinkingStartBroadcast(data: ThinkingStartDTO): void {
		const { fromUid, roomId, triggerMsgId } = data;

		// 只处理自己发起的 thinking（server 广播给全员，通过 fromUid 过滤）
		if (String(fromUid) !== this.selfUid) return;

		// REQ-029 (#29): String(roomId) (drop Number()) — inbound roomId may be a >2^53 numeric string.
		const sessionKey = bindingKey(this.selfUid, String(roomId));
		const session = this.thinkingSessions.get(sessionKey);
		const pending = data.clientRunId ? this.pendingThinkingStarts.get(data.clientRunId) : undefined;
		const target = pending?.session ?? session;
		if (!target) return;
		// A legacy room/trigger receipt cannot prove which run started it (same trigger can replay).
		if (target.run && (!pending || target.run.id !== data.clientRunId)) return;
		if (target.roomId !== String(roomId) || target.triggerMsgId !== String(triggerMsgId ?? '') || !data.thinkingId) return;
		if (target.thinkingId && target.thinkingId !== data.thinkingId) {
			console.error(`[thinking] conflicting START receipt run=${data.clientRunId}`);
			return;
		}
		// #404: fix this run's reply binding from the exact receipt before backfilling. A
		// conflicting, revoked, or late (run released) confirmation fails the START-ready barrier
		// (no native submit, no error reply, no uncommitted target) but never blocks the exact
		// START/END receipt bookkeeping below — a buffered END still flushes with its receipt ID.
		if (target.run && data.clientRunId) {
			let bindingFixed = false;
			try {
				this.getConversations!().confirmReplyBindingThinking(data.clientRunId, data.thinkingId);
				bindingFixed = true;
			} catch (error) {
				console.error(`[thinking] reply binding confirmation refused run=${data.clientRunId}: ${errMsg(error)}`);
			}
			this.startWaiters.get(data.clientRunId)?.resolve(
				bindingFixed ? { status: 'admitted', thinkingId: data.thinkingId } : { status: 'unknown' },
			);
		}
		target.thinkingId = data.thinkingId;
		if (pending) {
			this.forgetThinkingStart(data.clientRunId!);
			if (pending.end) this.sendThinkingEnd(target, pending.end);
		}
		console.log(`[thinking] thinkingId backfilled: ${target.thinkingId} for ${sessionKey}`);
	}

	/**
	 * REQ #26: 启动连上 / 每次重连后主动拉一次本 aiclaw 的全部群配置预热内存 cache。
	 * 唯一其它填充点是 server 的 groupConfigChange 广播（仅 on-change），node 重启后
	 * cache 清空、自定义群配置会静默退默认；这里在 onConnected 时补一次全量拉取。
	 *
	 * 失败语义（BL-015 / #140）：**抛出**，交给调用方 retryAsync 做有界退避重试 + 失败日志。
	 * cache 仅在下方成功循环里写入 → 抛出时旧值天然保留。apiClient 为 null（未注入）时直接 noop。
	 */
	async prewarmGroupConfigs(): Promise<void> {
		if (!this.apiClient) return;
		const list = await this.apiClient.listSelfGroupConfigs();
		for (const item of list) {
			this.groupConfigCache.set(this.selfUid, item.roomId, {
				mentionRequired: Boolean(item.mentionRequired),
				respondToAi: Boolean(item.respondToAi),
				rateLimitPerMinute: item.rateLimitPerMinute ?? 0,
				dailyLimit: item.dailyLimit ?? 0,
				// aichatoverview#484: 显式 approved；缺省按未批准（不因字段缺失放行）
				approved: Number(item.approved ?? 0) === 1,
				// REQ-009 #85: carry owner workspace override + groupkey through the cache.
				workspaceDir: item.workspaceDir,
				account: item.account,
				// aichatoverview#485 (T4): the server now stamps every read; an input captured from this
				// prewarmed row carries the generation it was read under, not the one current at START.
				authorizationEpoch: item.authorizationEpoch,
			});
		}
		console.log(`[config] prewarmed ${list.length} group config(s) for aiclaw ${this.selfUid}`);
	}

	/**
	 * #188: 启动连上 / 每次重连后主动拉一次本 aiclaw 的人设预热内存缓存。语义对齐
	 * prewarmGroupConfigs（BL-015 / #140）：apiClient 为 null 时 noop；拉取失败**抛出**，
	 * 交给调用方 retryAsync 有界退避重试；persona 仅在成功返回后写入 → 抛出时旧值天然保留。
	 * server 端人设被清空（null/空白）时同样写入 null —— 重连即回到「无人设」基线，无需重激活。
	 */
	async prewarmPersona(): Promise<void> {
		if (!this.apiClient) return;
		const persona = await this.apiClient.getSelfPersona();
		this.persona = persona;
		console.log(`[persona] prewarmed for aiclaw ${this.selfUid}: ${persona === null ? '(none)' : `${persona.length} chars`}`);
	}

	/**
	 * REQ-018: supervisor buildAgent fail-fast 拉取到模板后注入缓存（上线前必有；拉取失败该身份根本不上线）。
	 * 之后每次 openSession 的 chatContext.templates 都从这里取值。此方法与 prewarmPromptTemplates 的差异：
	 * 这里直接赋值、不抛错（buildAgent 已保证值合法）。
	 */
	setPromptTemplates(templates: AgentPromptTemplates): void {
		this.templates = templates;
	}

	/**
	 * REQ-018: 启动连上 / 每次重连后主动拉一次 agent prompt 模板刷新内存缓存。语义对齐 prewarmPersona
	 * （BL-015 / #140）：apiClient 为 null 时 noop；拉取失败**抛出**，交给调用方 retryAsync 有界退避重试；
	 * templates 仅在成功返回后写入 → 抛出时旧值天然保留（与 supervisor 的 fail-fast 种子互补：种子保证上线
	 * 必有，这里是模板被 server 更新后重连追平）。
	 */
	async prewarmPromptTemplates(): Promise<void> {
		if (!this.apiClient) return;
		const t = await this.apiClient.getAgentPromptTemplates();
		this.templates = t;
		console.log(
			`[prompts] prewarmed for aiclaw ${this.selfUid}: identityAnchor=${t.identityAnchor.length} personaSection=${t.personaSection.length} replyContract=${t.replyContract.length}`,
		);
	}

	/**
	 * #188: server 的 aiclawPersonaChanged 失效帧 —— uid 匹配本身份则重拉人设刷新缓存。
	 * 语义与 handleGroupConfigChange 对齐（String() 归一后比对 uid，不匹配直接忽略）；
	 * 与 prewarm 的差异：这里失败**不抛**（帧处理 fire-and-forget），console.warn 保留旧缓存，
	 * 正确性由下次连接/重连的 prewarmPersona 兜底。
	 */
	private async handleAiclawPersonaChange(data: AiclawPersonaChangeDTO): Promise<void> {
		if (String(data.aiclawUid) !== this.selfUid) return;
		if (!this.apiClient) return;
		try {
			const persona = await this.apiClient.getSelfPersona();
			const previous = this.persona;
			this.persona = persona;
			console.log(`[persona] refreshed after aiclawPersonaChanged for aiclaw ${this.selfUid}: ${persona === null ? '(none)' : `${persona.length} chars`}`);
			// #424: the persona behind the DSH frozen prompt actually changed (not a
			// same-value re-save) — proactively notify the related chatrooms that
			// their old sessions are now stale and need an explicit owner reset.
			if (previous !== persona) this.notifyDshPersonaChanged();
		} catch (err) {
			console.warn(`[persona] refetch failed for aiclaw ${this.selfUid}, keeping old cache:`, errMsg(err));
		}
	}

	/**
	 * #424: persona-change fan-out, DSH-bound rooms only. Other drivers take the
	 * new prompt next round (codex freezes per-thread by design, #224), so only
	 * DSH rooms hold sessions the prompt-hash gate will reject.
	 */
	private notifyDshPersonaChanged(): void {
		if (!this.getConversations || this.driver.type !== 'dsh') return;
		for (const roomId of this.getConversations().roomsWithNativeSession(this.selfUid, 'dsh'))
			this.sendNotice(roomId, DSH_PERSONA_CHANGED_NOTICE);
	}

	/**
	 * M3: 群配置变更通知处理。
	 *
	 * aichatoverview#484 (T3)：通知只作「可能过期」提示，**不再直接应用载荷**。
	 * 旧包/乱序提示会把已批准的 approved、已撤销的 workspaceDir 覆盖回旧值，而插件无法判断版本。
	 * 因此这里只 {@link GroupConfigCache.markStale} 并触发一次有界当前读（{@link refreshGroupConfig}）。
	 */
	private handleGroupConfigChange(data: GroupConfigChangeDTO): void {
		// REQ-029 (#29): compare/store ids as opaque strings (inbound may be numeric string or number).
		if (String(data.aiclawUid) !== this.selfUid) return;
		const roomId = String(data.roomId);
		this.groupConfigCache.markStale(this.selfUid, roomId);
		void this.refreshGroupConfig(roomId).catch((err) => {
			// 保留上次读到的值并保持 stale；下一轮提示/重连仍有机会重试
			console.warn(`[config] refresh failed roomId=${roomId} err=${errMsg(err)}`);
		});
	}

	/**
	 * aichatoverview#484 (T3)：读一次 (aiclaw, room) 的当前配置事实。
	 *
	 * 有界性：同一 room 单飞（{@link configRefreshInFlight}），提示风暴不会叠加并发请求；
	 * 代次不符的慢响应直接丢弃，不让旧快照盖回更新的事实；读期间又收到提示时最多再补跑一轮
	 * （{@link configRefreshTrailing}），避免「读一半的旧结果被丢 → 一直停在 stale」但不无限追。
	 * NOT_ACCESSIBLE 精准停用该 room，不波及其它 room 的合法缓存。
	 */
	private refreshGroupConfig(roomId: string): Promise<void> {
		if (!this.apiClient) return Promise.resolve();
		const existing = this.configRefreshInFlight.get(roomId);
		if (existing) return existing;
		const task = this.readGroupConfigOnce(roomId)
			.catch((err) => {
				// 保留上次读到的值并保持 stale；下一轮提示/重连仍有机会重试
				console.warn(`[config] refresh failed roomId=${roomId} err=${errMsg(err)}`);
			})
			.finally(() => {
				this.configRefreshInFlight.delete(roomId);
				if (!this.groupConfigCache.isStale(this.selfUid, roomId)) return;
				if (this.configRefreshTrailing.has(roomId)) return;
				this.configRefreshTrailing.add(roomId);
				void this.refreshGroupConfig(roomId).finally(() => this.configRefreshTrailing.delete(roomId));
			});
		this.configRefreshInFlight.set(roomId, task);
		return task;
	}

	/** 单次当前读：不发请求风暴，也不在这里重试。 */
	private async readGroupConfigOnce(roomId: string): Promise<void> {
		const generation = this.groupConfigCache.generationOf(this.selfUid, roomId);
		const result = await this.apiClient!.getGroupConfigCurrent(this.selfUid, roomId);
		if (result.outcome === 'NOT_ACCESSIBLE') {
			this.groupConfigCache.delete(this.selfUid, roomId);
			console.log(`[config] not accessible roomId=${roomId} → 精准移除该 room 配置`);
			return;
		}
		const cfg = result.config;
		const applied = this.groupConfigCache.set(
			this.selfUid,
			roomId,
			{
				rateLimitPerMinute: Number(cfg.rateLimitPerMinute ?? 0),
				mentionRequired: Boolean(cfg.mentionRequired),
				dailyLimit: Number(cfg.dailyLimit ?? 0),
				respondToAi: Boolean(cfg.respondToAi),
				approved: Number(cfg.approved ?? 0) === 1,
				workspaceDir: cfg.workspaceDir == null ? undefined : String(cfg.workspaceDir),
				account: cfg.account == null ? undefined : String(cfg.account),
				// aichatoverview#485 (T4): the generation this current-read saw. Both read paths carry it —
				// this one and startup prewarm (listSelfConfigs) — so a queued input's stamp matches the
				// cache entry the accept path would use. Absent means the server did not stamp the answer;
				// the server then re-derives from its own current facts and compares (fail-closed).
				authorizationEpoch: result.authorizationEpoch,
			},
			generation,
		);
		console.log(
			`[config] refreshed roomId=${roomId} configured=${result.configured} approved=${Number(cfg.approved ?? 0) === 1} applied=${applied}`,
		);
	}

	/** M3: 接收 server 的 thinkingEnd 广播，处理 error 状态触发 autoReply */
	private handleThinkingEndBroadcast(data: ThinkingEndDTO): void {
		const { thinkingId, roomId, status, error } = data;
		const starting = data.clientRunId ? this.pendingThinkingStarts.get(data.clientRunId) : undefined;
		if (starting && thinkingId && (status === 'complete' || status === 'error')
			&& String(data.fromUid) === this.selfUid && String(roomId) === starting.session.roomId) {
			// A persisted terminal with this exact run/id is proof START already finished on server,
			// even if its START receipt was lost. Do not replay START or END against that record.
			this.forgetThinkingStart(data.clientRunId!);
			starting.session.finalized = true;
			if (starting.session.timeoutId) clearTimeout(starting.session.timeoutId);
			console.warn(`[thinking] START already terminal run=${data.clientRunId} thinking=${thinkingId} status=${status} error=${error ?? ''}`);
			if (error && LIMIT_REASONS[error]) this.sendAutoReply(starting.session.roomId, LIMIT_REASONS[error]);
			this.teardownSession(starting.session, starting.session.roomId, true);
			return;
		}
		const ending = data.clientRunId ? this.pendingThinkingEnds.get(data.clientRunId) : undefined;
		if (ending && thinkingId === ending.session.thinkingId && String(roomId) === ending.session.roomId
			&& String(data.fromUid) === this.selfUid) {
			this.forgetThinkingEnd(data.clientRunId!);
			return; // Persisted terminal ACK for this exact run; never close a later room session.
		}

		// 无 thinkingId 的是 THINKING_START 直接拒绝
		if (!thinkingId) {
			// Run-scoped rejection must name the exact START. An old room-only rejection proves nothing.
			const pending = data.clientRunId ? this.pendingThinkingStarts.get(data.clientRunId) : undefined;
			if (pending && String(data.fromUid) === this.selfUid && String(roomId) === pending.session.roomId) {
				if (error === 'thinking_start_unknown') {
					console.warn(`[thinking] START unconfirmed; retrying run=${data.clientRunId}`);
					return; // Transport ambiguity is not a definitive rejection; keep the same bounded run retry.
				}
				// aichatoverview#485 (T4): an authorization/approval refusal is terminal for this exact
				// input. Hand it to the START-ready barrier as a typed rejection — the barrier releases the
				// slot, disposes the un-submitted run and DROPS the input (no requeue, no reopen on approval).
				// No stopRun here: nothing native was ever submitted, so there is no stop to confirm.
				const waiter = data.clientRunId ? this.startWaiters.get(data.clientRunId) : undefined;
				if (isAdmissionDenial(error)) {
					if (waiter) {
						// The START-ready barrier is waiting: it releases the slot, disposes the un-submitted
						// run and drops the input. No stopRun here — nothing native was ever submitted.
						waiter.resolve({ status: 'rejected', error: error! });
						return;
					}
					// The refusal won the race against the barrier: park it on the pending entry so the
					// barrier reads a definitive rejection instead of transport ambiguity. The entry must
					// stay put — deleting it here would drop the refusal and the barrier would requeue dead
					// input; the existing START deadline still bounds how long a parked refusal can live.
					pending.rejected = error!;
					console.error(`[thinking] START refused before barrier run=${data.clientRunId}: ${error}`);
					return;
				}
				this.forgetThinkingStart(data.clientRunId!);
				console.error(`[thinking] START rejected run=${data.clientRunId}: ${error ?? 'unknown'}`);
				pending.session.finalized = true;
				if (pending.session.timeoutId) clearTimeout(pending.session.timeoutId);
				this.teardownSession(pending.session, pending.session.roomId, true);
				if (error && LIMIT_REASONS[error]) this.sendAutoReply(pending.session.roomId, LIMIT_REASONS[error]);
				return;
			}
			// 【M4 降级】server 限流拒绝时可能无 thinkingId，用 roomId 匹配 legacy session only.
			if (status === 'error' && (error === 'rate_limit_exceeded' || error === 'daily_limit_exceeded')) {
				if (String(data.fromUid) === String(this.selfUid)) {
					const sessionKey = bindingKey(this.selfUid, String(roomId));
					const session = pending?.session ?? this.thinkingSessions.get(sessionKey);
					if (session && (!session.run || pending?.session === session)) {
						if (session.timeoutId) clearTimeout(session.timeoutId);
						if (session.run) session.finalized = true;
						const reason = LIMIT_REASONS[error];
						console.log(`[thinking] server rejected: ${error} (no thinkingId fallback), sending autoReply roomId=${roomId}`);
						this.sendAutoReply(String(roomId), reason);
						// REQ-008 #75 P1-1②: best-effort 收尾 driver session（唤醒仍 park 的 for-await）。
						this.teardownSession(session, String(roomId), true);
					}
				}
			}
			return;
		}

		// 查找 active session（可能已被 onThinkingEnd/onError 清理）
		let session: ThinkingSession | undefined;
		for (const s of this.thinkingSessions.values()) {
			if (s.thinkingId === thinkingId && s.roomId === String(roomId)
				&& String(data.fromUid) === this.selfUid
				&& (!s.run || s.run.id === data.clientRunId)) {
				session = s;
				break;
			}
		}
		if (!session) return;

		if (session?.timeoutId) {
			clearTimeout(session.timeoutId);
		}
		if (session?.finalized) {
			// REQ-008 #75 P1-1②: best-effort 收尾 driver session（唤醒仍 park 的 for-await）。
			this.teardownSession(session, String(roomId), true);
			return;
		}

		if (status === 'error' && error) {
			const reason = LIMIT_REASONS[error];
			if (reason) {
				console.log(`[thinking] server rejected: ${error}, sending autoReply roomId=${roomId}`);
				this.sendAutoReply(String(roomId), reason);
			} else {
				console.log(`[thinking] server error: ${error} (no autoReply)`);
			}
		}

		if (session) {
			session.finalized = true;
			// REQ-008 #75 P1-1②: best-effort 收尾 driver session（唤醒仍 park 的 for-await）。
			this.teardownSession(session, String(roomId), true);
		}
	}

	/**
	 * #343: 消息因会话暂停而排队时，向房间发送一次可见通告（原因 + 处理入口），
	 * 同一暂停回合按原因去重；房间回到可运行状态时在触发路径复位（见 step 7 清除点）。
	 * busy（occupied/disabled）与无记录房间不通告、只复位键。
	 */
	private syncSuspensionNotice(roomId: string, channel: RoomChannel): void {
		if (!this.getConversations) return;
		const reason = suspensionReason(this.getConversations().get(this.selfUid, roomId));
		if (!reason || reason === 'occupied' || reason === 'disabled') {
			channel.suspendNoticeKey = undefined;
			return;
		}
		if (channel.suspendNoticeKey === reason) return;
		channel.suspendNoticeKey = reason;
		console.warn(`[handler] room=${roomId} paused (${reason}); ${channel.pendingMessages.length} message(s) queued without execution`);
		this.sendNotice(roomId, SUSPENSION_NOTICES[reason]);
	}

	/** M3: 发送 autoReply（限流/退避触发时调用） */
	private sendAutoReply(roomId: string, reason: string): void {
		this.sendNotice(roomId, `发言受限：${reason}`);
	}

	/**
	 * #382: ready 会话在真实轮次证明不可续（原生 CC 历史丢失，错误码 NATIVE_SESSION_LOST 与
	 * thinking 表 status=2 留痕同源）——本轮失败对客户端可见，并把会话转入可解释暂停：
	 * 后续消息复用 #343 的排队通告框架，不再反复拉起注定失败的续会话。
	 * fail-closed：不伪造续会话、不自动 reset；重建入口 = owner reset-session。
	 * 标记落库失败则保持既有 error 语义（有留痕、不误报暂停），不额外兜底。
	 */
	private nativeSessionLost(session: ThinkingSession, channel: RoomChannel): void {
		const store = this.getConversations?.();
		const sessionId = store?.get(this.selfUid, session.roomId)?.nativeState.cc?.sessionId;
		if (!store || typeof sessionId !== 'string' || !session.run) return;
		try {
			store.markCcResumeBroken(session.run.id, sessionId);
		} catch (error) {
			console.error(`[handler] cannot record native session loss for room ${session.roomId}: ${errMsg(error)}`);
			return;
		}
		channel.suspendNoticeKey = 'cc-native-history-lost'; // 失败通告即本暂停回合的通告，下一条排队消息不重复刷屏
		this.sendNotice(session.roomId, NATIVE_SESSION_LOST_FAILURE_NOTICE);
	}

	/** #343: 发送带 autoReply 标记的系统通告（不会触发 AI 回环）。 */
	private rejectDuringCcCompact(roomId: string, channel: RoomChannel): boolean {
		if (this.driver.type !== 'cc') return false;
		const record = this.getConversations().get(this.selfUid, roomId);
		if (!record || !hasUnconfirmedCcCompact(record)) return false;
		// Rejected input is never queued or replayed after the compact closes.
		if (channel.suspendNoticeKey !== 'cc-compact-unconfirmed') {
			channel.suspendNoticeKey = 'cc-compact-unconfirmed';
			this.sendNotice(roomId, 'Claude 原生会话操作尚未确认结束，本条消息未执行，也不会自动重试。');
		}
		return true;
	}

	private sendNotice(roomId: string, text: string): void {
		if (!this.apiClient) {
			console.warn('[anti-loop] autoReply skipped: no internal API client available');
			return;
		}
		this.apiClient
			.sendMessage(roomId, text, { autoReply: true })
			.then((result) => {
				console.log(`[anti-loop] autoReply sent: msgId=${result.msgId} roomId=${roomId}`);
			})
			.catch((err) => {
				console.error('[anti-loop] autoReply failed:', errMsg(err));
			});
	}

	/** CR-S7: 清理所有 active session（进程退出时调用） */
	destroy(): void {
		this.destroyed = true;		for (const session of this.thinkingSessions.values()) {
			if (session.timeoutId) clearTimeout(session.timeoutId);
			void this.stopRun(session, 'handler destroyed');
			if (!session.finalized) {
				session.finalized = true;
				this.sendThinkingEnd(session, {
					durationMs: Date.now() - session.startTime,
					status: 'error', error: 'handler_destroyed', content: session.accumulatedContent,
				});
			}
		}
		for (const runId of this.pendingThinkingStarts.keys()) this.forgetThinkingStart(runId);
		for (const runId of this.pendingThinkingEnds.keys()) this.forgetThinkingEnd(runId);
		// #404: fail every barrier waiter so a START receipt can never submit native work after
		// teardown; the waiters' own failure path releases the run slot without re-driving.
		for (const [runId, waiter] of this.startWaiters) {
			this.startWaiters.delete(runId);
			waiter.resolve({ status: 'unknown' });
		}
		// 清理所有房间的待处理队列与定时器；用 cancel 而非 flush，
		// 避免 teardown 时 flush 重新触发 triggerAgentLoop 复活会话。
		for (const channel of this.roomChannels.values()) {
			clearTimeout(channel.antiLoopBackoff?.timer);
			channel.debouncer.cancel();
			channel.pendingMessages = [];
		}
		this.roomChannels.clear();
	}

	/** REQ-004 S2: 仅刷新指定房间的待处理消息，不影响其他房间 */
	private flushPendingMessages(roomId: string): void {
		const channel = this.roomChannels.get(roomId);
		if (!channel || !this.runReady(roomId) || channel.pendingMessages.length === 0) {
			this.maybeEvictRoom(roomId);
			return;
		}
		console.log(`[handler] Flushing ${channel.pendingMessages.length} pending messages for room ${roomId}`);
		const pending = channel.pendingMessages;
		channel.pendingMessages = [];
		for (const msg of pending) {
			channel.debouncer.push(msg);
		}
	}

	/**
	 * REQ-004 S2: 回收空闲房间通道，防止长生命周期进程下 roomChannels 无界增长。
	 * 仅当无待处理消息、无缓冲 debounce、无活跃 thinking 会话时回收；
	 * 下一条消息会按需重建通道（lastCtx 每次收信都会重设）。
	 * #382: 暂停中的房间不回收——通道持有本暂停回合的通告去重键（suspendNoticeKey），
	 * 回收会让下一条排队消息重复通告；房间恢复运行后随下一轮 flush 自然回收。
	 */
	private maybeEvictRoom(roomId: string): void {
		const channel = this.roomChannels.get(roomId);
		if (!channel) return;
		const sessionKey = bindingKey(this.selfUid, roomId);
		if (
			this.runReady(roomId) &&
			channel.pendingMessages.length === 0 &&
			channel.debouncer.pending === 0 &&
			!channel.antiLoopDelaying &&
			// REQ-004 S5: 仍持有未注入的群聊上下文时不回收，避免丢失积累上下文
			channel.accumulatedMessages.length === 0 &&
			!this.thinkingSessions.has(sessionKey)
		) {
			this.roomChannels.delete(roomId);
		}
	}
}
