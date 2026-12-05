import { it, expect } from 'vitest';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { CodexAppServer } from './app-server.js';
import type { AgentCapabilityInvocation, AgentCapabilityResult, BoundConversation } from '../events.js';
import { createCompactTrace } from './native-compact-trace.js';
import { CodexNativeDriver } from './native-driver.js';

// Opt in with the absolute pinned executable, never the user's current CLI/home/credentials.
const command = process.env.AICHAT_TEST_CODEX_01423;
it.skipIf(!command).each([false, true])('submits real 0.142.3 compact over finite history (request→turn trace: %s)', async (withTrace) => {
	const home = await mkdtemp(join(tmpdir(), 'codex-compact-real-')), cwd = join(home, 'workspace');
	const model = createServer((req, res) => {
		if (req.url !== '/v1/responses') { res.writeHead(404).end(); return; }
		const n = ++requests, item = { id: `m${n}`, type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] };
		const events = [{ type: 'response.created', response: { id: `r${n}` } }, { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
			{ type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response: { id: `r${n}`, status: 'completed', output: [item], usage: { input_tokens: 18, output_tokens: 1, total_tokens: 19 } } }];
		req.resume(); res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
	});
	let requests = 0;
	const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, HOME: home, USERPROFILE: home, CODEX_HOME: home,
		LOCALAPPDATA: home, APPDATA: home, TMP: home, TEMP: home, PATH: process.env.SystemRoot ? join(process.env.SystemRoot, 'System32') : '/usr/bin:/bin',
		HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1', OTEL_BSP_SCHEDULE_DELAY: '100' };
	// The fixture owns both the sole model and the child; this is not a same-UID authentication scheme.
	const trace = withTrace ? await createCompactTrace() : undefined;
	let sessionChannel: CodexAppServer | undefined;
	const driver = new CodexNativeDriver({ command: command!, env, createChannel: (args, env) => {
		const channel = new CodexAppServer({ command: command!, args: args.length && trace ? [...args, ...trace.args] : args, env });
		if (args.length) sessionChannel = channel;
		return Object.assign(channel, { compactProof: trace });
	} });
	try {
		await mkdir(cwd); await new Promise<void>(r => model.listen(0, '127.0.0.1', r));
		const port = (model.address() as AddressInfo).port;
		await writeFile(join(home, 'config.toml'), `model="gpt-5.4"\nmodel_provider="mock"\napproval_policy="never"\nsandbox_mode="read-only"\ncheck_for_update_on_startup=false\n[analytics]\nenabled=false\n[features]\ngoals=false\nmulti_agent=false\nmulti_agent_v2=false\nenable_fanout=false\nrealtime_conversation=false\n[model_providers.mock]\nname="Mock"\nbase_url="http://127.0.0.1:${port}/v1"\nwire_api="responses"\nrequest_max_retries=0\nstream_max_retries=0\n`);
		const signal = AbortSignal.timeout(20_000), catalog = await driver.discoverCapabilities({ workspace: cwd, signal });
		const unexpected = async () => { throw new Error('compact must not replace the session, grant a turn or change the model'); };
		let threadId: string | undefined, nativeState: BoundConversation['nativeState'], generation = 1;
		const submissions: Array<string | undefined> = [], receipts: AgentCapabilityResult[] = [];
		const invocation = (capabilityId: string, requestId: string): AgentCapabilityInvocation => ({ workspace: cwd, signal, catalogVersion: catalog.version, capabilityId, execution: {
			requestId, systemPrompt: 'test', contextKey: 'context', promptOwner: 'owner', authorizationEpoch: 'epoch',
			conversation: { id: 'conversation', generation, nativeState, assertCurrent() {}, registerNativeAlias: unexpected,
				async saveNativeState(state) {
					expect(capabilityId).toBe('session.compact');
					expect(state.value).toMatchObject({ threadId });
					nativeState = state;
				} },
			async saveRecovery() {}, async submitted(ref) { submissions.push(ref?.sessionId); }, selectModel: unexpected,
			async replaceSession(id, state) { expect(capabilityId).toBe('session.reset'); threadId = id; nativeState = state; return ++generation; },
			async emit(e) { if (e.type === 'receipt') receipts.push(e.receipt); else throw new Error('unexpected compact event'); }, bindTurn: unexpected,
		} });
		expect(await driver.executeCapability(invocation('session.compact', 'empty'))).toMatchObject({ status: 'noop' });
		expect(await driver.executeCapability(invocation('session.reset', 'reset'))).toMatchObject({ status: 'completed' });
		const channel = sessionChannel!;
		const first = new Promise<string>((resolve, reject) => {
			const off = channel.onNotification((method, params) => {
				const p = params as { threadId: string; turn: { id: string; status: string } };
				if (method !== 'turn/completed' || p.threadId !== threadId) return;
				off(); p.turn.status === 'completed' ? resolve(p.turn.id) : reject(new Error('seed failed'));
			});
		});
		const { turn } = await channel.request('turn/start', { threadId, input: [{ type: 'text', text: 'Say ok.' }] }) as { turn: { id: string } };
		expect(await first).toBe(turn.id);
		const compact = invocation('session.compact', 'manual-compact');
		const result = await driver.executeCapability(compact);
		expect(receipts).toEqual([{ status: 'accepted', phase: 'accepted', generation: '2', nativeRef: { sessionId: threadId } }]);
		expect(await driver.executeCapability({ ...compact, recovery: { receipt: result, generation } })).toEqual(result);
		expect(submissions).toEqual([undefined, threadId]);
		if (withTrace) {
			expect(result).toMatchObject({ status: 'completed', nativeRef: { sessionId: threadId }, effect: { kind: 'compact', summary: false } });
			expect(result.nativeRef?.turnId).not.toBe(turn.id);
		} else {
			expect(result).toMatchObject({ status: 'unknown', nativeRef: { sessionId: threadId } });
			expect(result.nativeRef?.turnId).toBeUndefined(); expect(result.effect).toBeUndefined();
		}
		expect(requests).toBe(2);
	} finally { await driver.disconnect(); trace?.close(); model.closeAllConnections(); model.close(); await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
}, 30_000);
