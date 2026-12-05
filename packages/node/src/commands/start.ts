import { join } from 'node:path';
import { platform } from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadConfig, getServerUrl, detectClawConfig, AICHAT_HOME, type AichatConfig } from '../config.js';
import { HulaWSClient } from '../server/hula-ws.js';
import { MessageHandler } from '../handler/message.js';
import { createDriver, nativeContext, DRIVER_CONTRACT_VERSION, type DriverDescriptor } from '../agent/descriptor.js';
import { OpenclawDriver } from '../agent/openclaw/openclaw-driver.js';
import { OpencodeDriver } from '../agent/opencode/opencode-driver.js';
import { OpencodeServerManager, defaultServerManagerDeps } from '../agent/opencode/server-manager.js';
import { CodexDriver } from '../agent/codex/codex-driver.js';
import { CodexNativeDriver } from '../agent/codex/native-driver.js';
import { Codex } from '@openai/codex-sdk';
import { CcHeadlessDriver } from '../agent/cc/headless-driver.js';
import { DshHeadlessDriver } from '../agent/dsh/dsh-driver.js';
import { CcBroker, ccBrokerPort } from '../agent/cc/broker.js';
import { CcSessionRegistry, buildCcBridgeSink } from '../agent/cc/sink.js';
import { FileCcTranscriptWriter } from '../agent/cc/transcript.js';
import { HulaApiClient, restBaseUrlFromWsUrl } from '../api/hula-api.js';
import { loadAgentRegistry, resolveAgentCredential, type AgentEntry } from '../registry.js';
import { Supervisor } from '../supervisor.js';
import { getMachineCode } from '../auth/machine.js';
import {
	CapabilityRegistry,
	sendMessageCapability,
	memberInfoCapability,
	listFriendsCapability,
	findFriendCapability,
	listGroupsCapability,
	listGroupMembersCapability,
	resetSessionCapability,
} from '../capability/registry.js';
import { CapabilityEndpoint, capabilitySocketPath } from '../capability/endpoint.js';
import { ConversationStore } from '../capability/conversations.js';
import type { ContextCandidate } from '../capability/endpoint.js';
import { installSkill } from '../capability/skill.js';
import { ensureAichatOnPath } from '../util/path-inject.js';
import { errMsg } from '../util/err.js';

export function createCodexDriver(entry: AgentEntry, env: Record<string, string>, reply?: ConstructorParameters<typeof CodexNativeDriver>[0]['reply']): CodexDriver | CodexNativeDriver {
	if (entry.codexNative === true) {
		if (platform() === 'win32') throw new Error('codexNative: true is not supported on Windows; use the SDK adapter (omit codexNative or set it to false)');
		return new CodexNativeDriver({ command: 'codex', env, reply, ...(entry.model !== undefined ? { model: entry.model } : {}) });
	}
	return new CodexDriver({
		createCodex: (systemPrompt: string, runEnv?: Record<string, string>) => new Codex({ env: { ...env, ...runEnv },
			config: { developer_instructions: systemPrompt } }),
		...(entry.model !== undefined ? { model: entry.model } : {}),
	});
}

// Keep runtime availability out of the shared registry (also used by management commands).
export function selectStartAgents(registry: AgentEntry[]): AgentEntry[] {
	return registry.filter((entry, i) => {
		if (entry.codexNative !== true || platform() !== 'win32') return true;
		console.warn(`[start] skipping agent entry #${i}: codexNative: true is not supported on Windows; use the SDK adapter (omit codexNative or set it to false)`);
		return false;
	});
}

/**
 * aichat start — 读取本地配置自动连接。
 * 单一构建路径：加载 registry；为空则打印带迁移示例的错误并非零退出，否则走多身份监督器路径。
 * （单身份只是长度为 1 的 registry —— 旧的单身份回退分支已在 aichatoverview#163 删除。）
 */
export async function start(): Promise<void> {
	// aichatoverview#257 — 手册方案 A（`node packages/node/dist/cli.js start`，不 npm link）启动时
	// `aichat` 不在 agent 的 PATH 上，skill 的裸命令 `aichat send-message` 无法解析、回复链路断。
	// 把自身 CLI 的 launcher 目录注入 PATH（start 一次，spawn 的 serve/codex/cc 子进程全部继承）。
	const pathBin = ensureAichatOnPath();
	if (pathBin) console.log(`[start] PATH += ${pathBin} (aichat launcher)`);

	const config = loadConfig();
	const registry = selectStartAgents(loadAgentRegistry(config));

	if (registry.length === 0) {
		console.error(
			'[start] No agents configured. Add an "agents" array to ~/.aichat/config.jsonc, e.g. { "agents": [{ "tool": "openclaw", "token": "<激活 token>" }] } — single-identity is just a one-element registry.',
		);
		process.exit(1);
	}

	await startMultiIdentity(config, registry);
}

/**
 * REQ-008 #76 多身份路径：用真实 deps 构建 Supervisor 并拉起 N 条身份链路（per-agent 隔离）。
 */
async function startMultiIdentity(config: AichatConfig, registry: AgentEntry[]): Promise<void> {
	const serverUrl = getServerUrl(config);
	const clawConfig = detectClawConfig(config);
	// 与 activate.ts 同源：ws://host:port/api/ws/ws → http://host:port/api
	const httpBase = serverUrl
		.replace('ws://', 'http://')
		.replace('wss://', 'https://')
		.replace(/\/ws\/ws$/, '');
	const restBaseUrl = restBaseUrlFromWsUrl(serverUrl);

	console.log(`[start] Multi-identity mode: ${registry.length} agent(s)`);
	console.log(`[start] Server: ${serverUrl}`);
	console.log(`[start] Claw Gateway: ${clawConfig.gatewayUrl}`);

	// REQ-008 #77: 单例 opencode server manager——「1 个 server 服务 N 个身份」。
	// 在此构建一次并被所有 opencode 身份的 buildDriver 闭包共享；仅当注册表里真有
	// opencode 身份、且该身份 connect() 时才惰性 ensureStarted（lazy）。
	// REQ-010 S1: opencode does NOT inject OPENCODE_SESSION_ID into the bash tool subprocess, so the
	// agent's `aichat send-message` had no session to resolve its bound (aiclaw, room). Load the
	// session-env plugin into the spawned server: its `shell.env` hook injects OPENCODE_SESSION_ID
	// into every shell exec. Point at the BUILT plugin (dist/.../session-env-plugin.js), exactly like
	// the retired hula-plugin shim was wired. This is binding plumbing, NOT a tool/capability.
	const sessionEnvPluginPath = fileURLToPath(new URL('../agent/opencode/session-env-plugin.js', import.meta.url));
	const opencodeServer = new OpencodeServerManager(defaultServerManagerDeps(), { pluginPaths: [sessionEnvPluginPath] });
	const opencodeWorkspaceBase = join(AICHAT_HOME, 'opencode', 'workspace');
	// #405: per-session run-bind files bridge the node driver and the serve-side shell.env
	// hook (sessionID → frozen reply token). The spawned server inherits this env, so its
	// hook reads the same dir; the built-in default covers servers started by other means.
	// Set AFTER the codexEnv snapshot above: Codex builds its own frozen run env per run and
	// must never inherit an opencode-scoped pointer.
	const opencodeRunBindDir = join(AICHAT_HOME, 'opencode', 'run-bind');
	process.env.AICHAT_OPENCODE_RUNBIND_DIR = opencodeRunBindDir;

	// REQ-010 S5: codex needs NO shared server (the SDK spawns `codex exec` per turn) and NO
	// env-injection plugin (codex natively injects CODEX_THREAD_ID into its exec shell). Its
	// per-conversation workspaces live under ~/.aichat/codex/workspace, mirroring opencode's layout.
	const codexWorkspaceBase = join(AICHAT_HOME, 'codex', 'workspace');
	// SDK v0.142.3 accepts a per-client env (without inheriting process.env); never mutate global env.
	// #404: AICHAT_RUN_BIND is stripped from the base env (no inherited run value survives) and
	// re-injected frozen per run by the driver via createCodex's runEnv.
	const codexEnv = Object.fromEntries(Object.entries(process.env).filter(([name, value]) =>
		value !== undefined && !['OPENCODE_SESSION_ID', 'CODEX_THREAD_ID', 'OPENCLAW_BIND', 'AICHAT_BIND', 'DSH_SESSION_ID', 'AICHAT_RUN_BIND', 'AICHAT_CONTEXT_KEY', 'AICHAT_CC_RUN'].includes(name))) as Record<string, string>;
	// #406: per-native-run binding files bridge the node driver and the gateway-side
	// `before_tool_call` hook (native runId → frozen reply token). The gateway is an
	// external process, so deploy-time gateway env must point `AICHAT_OPENCLAW_RUNBIND_DIR`
	// at this same shared dir (node and gateway run as the same uid on the host mount).
	// Set AFTER the codexEnv snapshot: Codex builds its own frozen run env per run and
	// must never inherit a run-scoped pointer.
	const openclawRunBindDir = join(AICHAT_HOME, 'openclaw', 'run-bind');
	process.env.AICHAT_OPENCLAW_RUNBIND_DIR = openclawRunBindDir;

	// REQ-011 S2 / #293: one shared identity+room+spawn bridge routes CC tool hooks into only
	// their matching headless turn. Every CC identity's driver and the broker share this registry.
	// The session store persists (uid,room)→session_id for cross-turn/restart --resume.
	const ccRegistry = new CcSessionRegistry();
	const ccWorkspaceBase = join(AICHAT_HOME, 'cc', 'workspace');
	// #418: DSH headless shares one home layout (~/.aichat/dsh/home by deploy) with per-identity
	// conversation workspaces below; cwd == workspace per run. Deploy owns DSH_HOME — inherit
	// here, never invent a second home. The driver itself strips sibling providers' env.
	if (!process.env.DSH_HOME) process.env.DSH_HOME = join(AICHAT_HOME, 'dsh', 'home');
	const dshWorkspaceBase = join(AICHAT_HOME, 'dsh', 'workspace');
	// REQ-011 S3 (AC5/AC9): one shared per-room transcript writer (inbound + teed CC output), so the owner
	// can read a headless CC turn's full session offline (~/.aichat/cc/transcripts/<binding>.jsonl).
	const ccTranscript = new FileCcTranscriptWriter();

	// The core owns bindings; native drivers receive only prepared, generation-bound handles.
	let conversations: ConversationStore | undefined;

	// Static registration: adding an adapter changes this assembly list, not the handler or CLI.
	const descriptors = new Map<string, DriverDescriptor>([
		['openclaw', { contractVersion: DRIVER_CONTRACT_VERSION, type: 'openclaw',
			context: nativeContext('openclaw'),
			features: { cancel: 'unsupported', reset: 'supported', promptUpdate: 'per-run' },
			create: () => new OpenclawDriver(clawConfig.gatewayUrl, clawConfig.token,
				undefined, undefined, (id, _workspace, identityId) => {
					if (!conversations) throw new Error('conversation bindings not ready');
					conversations.assertOpenclawPromptOwner(id, identityId);
				}, openclawRunBindDir) }],
		['opencode', { contractVersion: DRIVER_CONTRACT_VERSION, type: 'opencode', workspaceBase: opencodeWorkspaceBase,
			context: nativeContext('opencode'),
			features: { cancel: 'best-effort', reset: 'supported', promptUpdate: 'per-run' },
			create: (entry) => new OpencodeDriver({
				server: opencodeServer,
				runBindDir: opencodeRunBindDir,
				assertDirectoryOwner: (id, directory) => {
					if (!conversations) throw new Error('conversation bindings not ready');
					conversations.assertOpencodeDirectoryOwner(id, directory);
				},
				...(entry.model !== undefined ? { model: entry.model } : {}),
			}) }],
		['codex', { contractVersion: DRIVER_CONTRACT_VERSION, type: 'codex', workspaceBase: codexWorkspaceBase,
			context: nativeContext('codex'),
			features: { cancel: 'best-effort', reset: 'supported', promptUpdate: 'new-session' },
			create: (entry) => createCodexDriver(entry, codexEnv, (body, isActive) => endpoint.handle({ body }, isActive)) }],
		['cc', { contractVersion: DRIVER_CONTRACT_VERSION, type: 'cc', workspaceBase: ccWorkspaceBase,
			context: nativeContext('cc'),
			features: { cancel: 'best-effort', reset: 'supported', promptUpdate: 'per-run' },
			create: () => new CcHeadlessDriver({
				workspaceBase: ccWorkspaceBase, brokerPort: ccBrokerPort(),
				registerHook: (key, attempt, push) => ccRegistry.registerContext(key, attempt, push),
				transcript: ccTranscript,
			}) }],
		['dsh', { contractVersion: DRIVER_CONTRACT_VERSION, type: 'dsh', workspaceBase: dshWorkspaceBase,
			context: nativeContext('dsh'),
			features: { cancel: 'best-effort', reset: 'supported', promptUpdate: 'new-session' },
			create: () => new DshHeadlessDriver() }],
	]);

	const supervisor = new Supervisor({
		resolveCredential: (entry) =>
			resolveAgentCredential(entry, { machineCode: getMachineCode(), httpBase }),
		buildDriver: (entry) => createDriver(entry, descriptors),
		buildApiClient: (cred) => new HulaApiClient(restBaseUrl, cred.connectionToken),
		// #193: 上报主机信息时的 workspace 根按 tool 取舍——opencode/codex/cc 各有 workspace base，
		// openclaw 无 workspace 概念 → undefined（payload 省略 workspaceBase 字段）。
		workspaceBaseFor: (entry) => descriptors.get(entry.tool)?.workspaceBase,
		buildWs: (cred, hooks) =>
			new HulaWSClient({
				url: serverUrl,
				token: cred.connectionToken,
				clientId: cred.machineCode,
				uid: cred.uid,
				onMessage: hooks.onMessage,
				onConnected: hooks.onConnected,
				onDisconnected: hooks.onDisconnected,
				onAuthError: hooks.onAuthError,
			}),
		buildHandler: (ws, driver, uid, api, onTokenExpired) =>
			new MessageHandler(ws, driver, uid, api, undefined, onTokenExpired, () => {
				if (!conversations) throw new Error('conversation bindings not ready');
				return conversations;
			}, descriptors.get(driver.type)?.workspaceBase, registry$),
	});

	// Hold the endpoint's exclusive home lease before any driver can mutate a binding or accept inbound WS.
	// Core lookup, not the first matching driver, is the only capability routing authority.
	const registry$ = new CapabilityRegistry();
	registry$.register('send-message', sendMessageCapability());
	// REQ-010 S3: read-only query capabilities (token-scoped via the resolved per-identity apiClient)
	registry$.register('member-info', memberInfoCapability());
	registry$.register('list-friends', listFriendsCapability());
	registry$.register('find-friend', findFriendCapability());
	// REQ-010 S4: group query capabilities (list-groups token-scoped; list-group-members server-validated)
	registry$.register('list-groups', listGroupsCapability());
	registry$.register('list-group-members', listGroupMembersCapability());
	// Reset the authoritative record in one commit; legacy driver stores are views of that record.
	// Never clear a native file before the generation/key rotation has persisted successfully.
	registry$.register(
		'reset-session',
		resetSessionCapability((aiclawUid, roomId, requestId, bearer) => {
			const owner = supervisor.agents.find((a) => a.uid === aiclawUid && a.status !== 'offline');
			if (!owner || !conversations) return undefined;
			if (owner.driver.features.reset !== 'supported') return { driverType: owner.driver.type, reset: false };
			const cancelRunId = conversations.get(aiclawUid, roomId)?.pendingRuns?.[0]?.runId;
			const record = conversations.reset(aiclawUid, roomId, requestId, bearer);
			return { driverType: owner.driver.type, reset: true, generation: record.generation,
				executionPaused: record.state === 'stop_unconfirmed', cancelRunId };
		}),
	);
	const bound = (record: ReturnType<ConversationStore['resolveCandidate']>) => {
		if (!record) return undefined;
		const agent = supervisor.agents.find((a) => a.uid === record.identityId && a.status !== 'offline');
		return agent ? { aiclawUid: agent.uid, roomId: record.roomId, apiClient: agent.api,
			conversationId: record.conversationId, generation: record.generation,
			adapterInstanceId: record.adapterInstanceId, replyBindingRequired: record.replyBindingRequired } : undefined;
	};
	const endpoint: CapabilityEndpoint = new CapabilityEndpoint({
		registry: registry$,
		resolve: (sessionKey) => bound(conversations?.resolveLegacy(sessionKey)),
		resolveCandidate: (candidate: ContextCandidate) => bound(conversations?.resolveCandidate(candidate as
			Parameters<ConversationStore['resolveCandidate']>[0])),
		resolveReplyContext: (token, candidates) => bound(conversations?.resolveReplyContext(token, candidates)),
		// #404: V3 run-binding verification against the same core store (fail closed when unwired).
		resolveReplyBinding: (token) => {
			const binding = conversations?.resolveReplyBinding(token);
			// resolveReplyBinding only returns fixed (thinkingId-bearing) live bindings.
			return binding?.thinkingId === undefined ? undefined : {
				token: binding.token, runId: binding.runId, conversationId: binding.conversationId,
				serverNamespace: binding.serverNamespace, generation: binding.generation,
				thinkingId: binding.thinkingId, authorizationEpoch: binding.authorizationEpoch,
			};
		},
		serverNamespace: restBaseUrl,
		getResetReceipt: (bearer, id) => conversations?.getResetReceipt(bearer, id),
		isPaused: (uid, room) => {
			const state = conversations?.get(uid, room)?.state;
			return state === 'suspended' || state === 'stop_unconfirmed' || state === 'disabled';
		},
		onResetDelivered: (uid, room, oldRunId) => {
			if (!oldRunId) return; // Do not cancel a newer run that began after reset.
			const owner = supervisor.agents.find((agent) => agent.uid === uid);
			void owner?.handler.cancelRun(room, oldRunId).catch((err) => console.error('[reset] cancel failed:', errMsg(err)));
		},
		lockHome: AICHAT_HOME,
	});
	let ccBroker: CcBroker | null = null;
	try {
		await endpoint.listen(capabilitySocketPath(), registry.some((entry) => entry.tool === 'cc') ? { armCcWriter: true } : undefined);
		console.log(`[start] Capability endpoint listening: ${capabilitySocketPath()}`);
		await supervisor.start(registry, false);
		const activeProviders = new Map(supervisor.agents.map((a) => [a.uid, a.driver.type]));
		if (activeProviders.size !== supervisor.agents.length) throw new Error('duplicate activated identity');
		conversations = new ConversationStore({
			home: AICHAT_HOME, serverNamespace: restBaseUrl,
			activeUids: new Set(activeProviders.keys()), activeProviders,
		});

		// CC hook broker must also be ready before a CC message can reach the driver.
		if (supervisor.agents.some((a) => a.driver.type === 'cc')) {
			ccBroker = new CcBroker({
				resolve: (token) => {
					const record = conversations?.resolveCandidate({ key: token }) ?? conversations?.resolveToken('cc', token);
					return record?.adapterInstanceId === 'cc' ? {
						aiclawUid: record.identityId, roomId: record.roomId, contextKey: record.contextKey,
					} : undefined;
				},
				sink: buildCcBridgeSink(ccRegistry),
			});
			await ccBroker.listen(ccBrokerPort());
			console.log(`[start] CC broker listening on 127.0.0.1:${ccBrokerPort()}`);
		}
		// Refreshing the skill is best-effort; transport and bindings must never be best-effort.
		try {
			const written = installSkill();
			if (written.length > 0) console.log(`[start] Installed aichat-reply skill: ${written.join(', ')}`);
		} catch {
			/* best-effort */
		}
		supervisor.connectInbound();
	} catch (err) {
		await closeRuntime();
		throw err;
	}

	async function closeRuntime(): Promise<void> {
		// Stop every identity before closing shared servers or releasing the home writer lease.
		const writersQuiesced = await supervisor.stop();
		await ccBroker?.close().catch(() => {});
		await opencodeServer.stop().catch(() => {});
		conversations?.close();
		await endpoint.close(writersQuiesced ? { ccWritersStopped: true } : undefined);
		if (!writersQuiesced) {
			console.error('[start] CC cleanup unconfirmed; restart is locked until operator verifies native process exit');
			process.exit(1);
		}
	}

	let shuttingDown = false;
	const shutdown = async () => {
		if (shuttingDown) return;
		shuttingDown = true;
		console.log('\n[start] Shutting down...');
		try { await closeRuntime(); }
		catch (error) {
			console.error('[start] shutdown failed:', errMsg(error));
			process.exit(1);
		}
		// ConversationStore commits each binding synchronously before exposing it; no queued binding writes.
		process.exit(0);
	};
	process.on('SIGINT', shutdown);
	process.on('SIGTERM', shutdown);
}
