import type { AgentCapabilityCatalog, AgentCapabilityResult } from '../agent/events.js';

/** Server-authorized context; UI parameters are never interpreted as host paths. */
export interface AgentCommandRequest {
	requestId: string;
	roomId: string;
	aiclawUid: string;
	operation: 'discover' | 'invoke';
	/** Server-internal evidence query; never submit when the local journal is absent. */
	reconcileOnly?: boolean;
	/** Server-internal approval fence probe; replies with the local native generation only, never executes. */
	generationProbe?: boolean;
	capabilityId?: string;
	parameters?: Record<string, unknown>;
	catalogVersion?: string;
	context: { roomType: 1 | 2; counterpartUid?: string; isOwner?: boolean; workspaceDir?: string; account?: string; authorizationEpoch?: string; expectedGeneration?: string };
}
/** Transport receipt only; not part of the native capability result or journal. */
export type AgentCommandDelivery = Pick<AgentCommandRequest, 'requestId' | 'roomId' | 'aiclawUid'> & {
	operation: 'invoke';
	status: 'accepted';
	phase: 'delivered';
};

export interface AgentCommandResponse extends AgentCapabilityResult {
	requestId: string;
	roomId: string;
	catalog?: AgentCapabilityCatalog;
}

/**
 * WS 请求类型（plugins → server）
 * 与 HuLa-Server WSReqTypeEnum 对应
 */
export enum WSReqType {
	HEARTBEAT = 2,
	ACK = 15,
	// 17/18/19 = 线上曾用的 STREAM_START/DELTA/END，现已废弃、不再发送；帧号保留不复用。
	// REQ-004: THINKING 协议
	THINKING_START = 20,
	THINKING_DELTA = 21, // 21: S4 起废弃，不再发送、不复用
	THINKING_END = 22,
}

/**
 * WS 响应类型（server → plugins）
 * 与 HuLa-Server WSRespTypeEnum 对应
 */
export type WSRespType =
	| 'receiveMessage'
	| 'agentCommand'
	| 'aiclawAuthRequest'
	| 'tokenExpired'
	// REQ-004: THINKING 协议 + 群配置更新
	| 'thinkingStart'
	| 'thinkingEnd'
	| 'thinkingRejected'
	| 'groupConfigChange'
	// #188: 人设变更失效帧（低延迟优化；正确性基础是连接/重连 prewarm 拉取）
	| 'aiclawPersonaChanged';

/**
 * WS 请求消息格式
 */
export interface WSRequest {
	type: number;
	data: string; // JSON string
}

/**
 * WS 响应消息格式
 */
export interface WSResponse<T = unknown> {
	type: WSRespType;
	data: T;
}

/**
 * 文本消息 body（message.type=1）。
 */
export interface TextMessageBody {
	content: string;
	urlContentMap?: Record<string, unknown>;
	/**
	 * REQ-004 S5: @ 的 uid 列表（Java List<Long>，序列化为 string/number 数组）。
	 * 元素 0 = @所有人/@all；显式 @ 机器人时含 selfUid。
	 */
	atUidList?: Array<string | number>;
	reply?: unknown;
}

/**
 * REQ-007 #73: 媒体消息 body（message.type=3=IMG / 4=FILE）。
 * `url` 为可直接 GET 的预签名地址；FILE 必带 `fileName`，IMG 可能缺省。
 * `content` 为可选文字附言（媒体随附文本）。
 */
export interface MediaMessageBody {
	url: string;
	size: number;
	mime?: string;
	fileName?: string;
	width?: number;
	height?: number;
	content?: string;
	atUidList?: Array<string | number>;
	reply?: unknown;
}

/**
 * receiveMessage body 联合体。**外部判别**：由 `message.type` 决定具体形状
 * （1=文本 → TextMessageBody；3=IMG / 4=FILE → MediaMessageBody），
 * 而非 body 自身的判别字段。运行期可用 {@link isMediaMessageBody} 收窄。
 */
export type ReceivedMessageBody = TextMessageBody | MediaMessageBody;

/** 运行期收窄：body 是否为媒体 body（以 `url` 字段存在为判据）。 */
export function isMediaMessageBody(b: ReceivedMessageBody): b is MediaMessageBody {
	return 'url' in b;
}

/**
 * 收到的 IM 消息结构（receiveMessage 中的 data）
 */
export interface ReceivedMessage {
	fromUser: {
		uid: string | number; // Java Long 序列化为字符串
		name?: string;
		avatar?: string;
		userType?: number;
	};
	message: {
		id: string | number;
		roomId: string | number;
		type: number;
		/** REQ-004 S5: 会话类型（server 下发）。1=GROUP，2=FRIEND（1:1 私聊）。缺省视为群聊（保守）。 */
		roomType?: number;
		sendTime: string;
		/**
		 * 消息体。判别由 `message.type` 决定（1=文本 TextMessageBody，
		 * 3=IMG / 4=FILE MediaMessageBody）。
		 */
		body: ReceivedMessageBody;
		/** Trusted server-originated feedback markers, including persisted history projections. */
		extra?: { autoReply?: boolean; commandFeedback?: string; [key: string]: unknown };
		/**
		 * REQ-008 #77: aiclaw 扩展信息，server 仅在推送给 aiclaw 用户时附加（私聊带；群聊缺省）。
		 * `isOwner` = 发送者是否为本 aiclaw 的主人（server 算 senderUid==ownerUid）。
		 */
		aiclaw?: {
			isOwner?: boolean;
		};
	};
}

// ─── REQ-004: THINKING Payload 类型 ───

/** server → client: thinkingStart 广播 */
export interface ThinkingStartDTO {
	fromUid: string | number;
	roomId: string | number;
	triggerMsgId: string;
	thinkingId: string;
	/** Exact T08 run correlation; older servers omit this and cannot receipt a run-scoped START. */
	clientRunId?: string;
}

/** server → client: thinkingEnd 广播 */
export interface ThinkingEndDTO {
	fromUid: string | number;
	roomId: string | number;
	durationMs?: number;
	status: 'complete' | 'error';
	error?: string;
	/** server 生成的 thinking 记录 ID（有 thinkingId 时为群广播，无时为直接拒绝） */
	thinkingId?: string;
	/** Echoed on direct START rejection so an old rejection cannot terminate the next run. */
	clientRunId?: string;
}

/** server → client/plugin: 群配置变更通知 */
export interface GroupConfigChangeDTO {
	// REQ-029 (#29): server serializes Long as string; handler String()-normalizes at ingress.
	aiclawUid: string | number;
	roomId: string | number;
	/** REQ-009 #85: the group's human-readable group number ("groupkey"), carried on the outer message. */
	account?: string;
	config: {
		rateLimitPerMinute: number;
		mentionRequired: boolean;
		dailyLimit: number;
		respondToAi: boolean;
		/** REQ-009 #85: owner-configured absolute host workspace path (empty/absent → derive default). */
		workspaceDir?: string;
	};
}

/**
 * #188: server → plugin: aiclaw 人设变更失效通知。收到后按 uid 匹配重拉
 * GET /api/im/aiclaw/self/persona 刷新缓存；丢失由重连 prewarm 兜底。
 */
export interface AiclawPersonaChangeDTO {
	// 与 GroupConfigChangeDTO 同约：server serializes Long as string; handler String()-normalizes.
	aiclawUid: string | number;
}

/**
 * 构建 WS 请求
 */
export function buildRequest(type: WSReqType, data: Record<string, unknown>): string {
	const req: WSRequest = {
		type,
		data: JSON.stringify(data),
	};
	return JSON.stringify(req);
}
