import { expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { AgentEvent, BoundConversation, NativeRef } from '../events.js';
import { CodexNativeDriver } from './native-driver.js';

// Real pinned app-server/driver/child; deterministic loopback provider, isolated home, no account or network credentials.
const command = process.env.AICHAT_TEST_CODEX_01423;
it.skipIf(!command)('observes a real root spawn and token snapshot in Codex 0.142.3', async () => {
	const home = await mkdtemp(join(tmpdir(), 'codex-telemetry-real-'));
	const workspace = join(home, 'workspace');
	let requests = 0;
	const model = createServer((req, res) => {
		req.resume();
		if (req.url !== '/v1/responses' || requests >= 8) { res.writeHead(404).end(); return; }
		const n = ++requests;
		const item = n === 1
			? { id: `m${n}`, type: 'function_call', call_id: 'call_child', namespace: 'multi_agent_v1', name: 'spawn_agent', arguments: JSON.stringify({ message: 'Reply ok.' }) }
			: { id: `m${n}`, type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] };
		const events = [{ type: 'response.created', response: { id: `r${n}` } }, { type: 'response.output_item.added', output_index: 0, item },
			{ type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response: { id: `r${n}`, status: 'completed', output: [item], usage: { input_tokens: 18, output_tokens: 1, total_tokens: 19 } } }];
		res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
	});
	const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, HOME: home, USERPROFILE: home, CODEX_HOME: home,
		LOCALAPPDATA: home, APPDATA: home, TMP: home, TEMP: home, PATH: process.env.SystemRoot ? join(process.env.SystemRoot, 'System32') : '/usr/bin:/bin',
		HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1' };
	const driver = new CodexNativeDriver({ command: command!, env });
	const log = vi.spyOn(console, 'info').mockImplementation(() => {});
	try {
		await mkdir(workspace); await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve));
		const port = (model.address() as AddressInfo).port;
		await writeFile(join(home, 'config.toml'), `model="gpt-5.4"\nmodel_provider="mock"\napproval_policy="never"\nsandbox_mode="read-only"\ncheck_for_update_on_startup=false\n[analytics]\nenabled=false\n[features]\nmulti_agent=true\nmulti_agent_v2=false\n[model_providers.mock]\nname="Mock"\nbase_url="http://127.0.0.1:${port}/v1"\nwire_api="responses"\nrequest_max_retries=0\nstream_max_retries=0\n`);
		let nativeState: BoundConversation['nativeState'], nativeRef: NativeRef | undefined;
		const conversation: BoundConversation = { id: 'test-conversation', generation: 1, get nativeState() { return nativeState; },
			assertCurrent() {}, async saveNativeState(state) { nativeState = state; }, async registerNative(_id, state) { nativeState = state; }, async registerNativeAlias() {} };
		const run = driver.createRun({ runId: 'test-native-owner', message: 'Delegate one harmless text task, then say ok.', workspace: await realpath(workspace),
			systemPrompt: 'Isolated fixture', conversation, replyToken: 'fixture-only', replyThinkingId: 'fixture-thinking', signal: AbortSignal.timeout(20_000),
			async saveRecovery() {}, capabilities: { async invoke() { throw new Error('unexpected capability use'); } }, onNativeBound(ref) { nativeRef = ref; } });
		const events: AgentEvent[] = [];
		for await (const event of run.events) events.push(event);
		const records = log.mock.calls.filter(([line]) => typeof line === 'string' && line.startsWith('[codex-native] '))
			.map(([line]) => JSON.parse(line.slice('[codex-native] '.length)));
		expect(events.at(-1)).toMatchObject({ type: 'done', usage: { threadTotal: { totalTokens: expect.any(Number) } } });
		expect(nativeRef).toMatchObject({ sessionId: expect.any(String), turnId: expect.any(String) });
		const correlation = { runId: 'test-native-owner', generation: 1, threadId: nativeRef?.sessionId, turnId: nativeRef?.turnId };
		expect(records).toContainEqual(expect.objectContaining({ ...correlation, type: 'tool', kind: 'collabAgentToolCall', phase: 'start' }));
		const spawn = records.find(item => item.childThreadId);
		expect(spawn).toMatchObject({ ...correlation, type: 'tool', kind: 'collabAgentToolCall', phase: 'end', status: 'completed', childThreadId: expect.any(String) });
		expect(spawn.childThreadId).not.toBe(nativeRef?.sessionId);
		expect(records.at(-1)).toMatchObject({ ...correlation, type: 'turn', status: 'completed', usage: { threadTotal: { totalTokens: expect.any(Number) } } });
		expect(records.every(record => record.threadId === nativeRef?.sessionId)).toBe(true);
	} finally {
		log.mockRestore(); await driver.disconnect(); model.closeAllConnections(); model.close();
		await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
}, 30_000);
