import { it, expect } from 'vitest';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { CodexAppServer } from './app-server.js';
import type { AgentCapabilityInvocation } from '../events.js';
import { createHash } from 'node:crypto';
import { createCompactTrace } from './native-compact-trace.js';
import { CodexNativeDriver } from './native-driver.js';

// Opt in with the absolute pinned executable, never the user's current CLI/home/credentials.
const command = process.env.AICHAT_TEST_CODEX_01423;
it.skipIf(!command)('correlates one real 0.142.3 compact over finite history with a loopback Responses model', async () => {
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
	const channel = new CodexAppServer({ command: command!, env });
	// The fixture owns both the sole model and the child; this is not a same-UID authentication scheme.
	const trace = await createCompactTrace();
	const driver = new CodexNativeDriver({ command: command!, env, createChannel: (args, env) =>
		Object.assign(new CodexAppServer({ command: command!, args: args.length ? [...args, ...trace.args] : [], env }), { compactProof: trace }) });
	try {
		await mkdir(cwd); await new Promise<void>(r => model.listen(0, '127.0.0.1', r));
		const port = (model.address() as AddressInfo).port;
		await writeFile(join(home, 'config.toml'), `model="gpt-5.4"\nmodel_provider="mock"\napproval_policy="never"\nsandbox_mode="read-only"\ncheck_for_update_on_startup=false\n[analytics]\nenabled=false\n[model_providers.mock]\nname="Mock"\nbase_url="http://127.0.0.1:${port}/v1"\nwire_api="responses"\nrequest_max_retries=0\nstream_max_retries=0\n`);
		await channel.start();
		const { thread } = await channel.request('thread/start', { cwd, modelProvider: 'mock', model: 'gpt-5.4', sandbox: 'read-only', approvalPolicy: 'never', developerInstructions: 'test' }) as { thread: { id: string } };
		const first = new Promise<string>((resolve, reject) => channel.onNotification((method, params) => {
			const p = params as { threadId: string; turn: { id: string; status: string } };
			if (method === 'turn/completed' && p.threadId === thread.id) p.turn.status === 'completed' ? resolve(p.turn.id) : reject(new Error('seed failed'));
		}));
		const { turn } = await channel.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Say ok.' }] }) as { turn: { id: string } };
		expect(await first).toBe(turn.id);
		channel.close();
		const signal = AbortSignal.timeout(15_000), catalog = await driver.discoverCapabilities({ workspace: cwd, signal });
		const unexpected = async () => { throw new Error('compact must not replace the session, grant a turn or change the model'); };
		let submissions = 0;
		const invocation: AgentCapabilityInvocation = { workspace: cwd, signal, catalogVersion: catalog.version, capabilityId: 'session.compact', execution: {
			requestId: 'manual-compact', systemPrompt: 'test', contextKey: 'context', promptOwner: 'owner', authorizationEpoch: 'epoch',
			conversation: { id: 'conversation', generation: 1, nativeState: { version: 1, value: { threadId: thread.id, promptHash: createHash('sha256').update('test').digest('hex'), workspace: cwd } },
				assertCurrent() {}, saveNativeState: unexpected, registerNativeAlias: unexpected, async registerNative(id) { expect(id).toBe(thread.id); } },
			async saveRecovery() {}, async submitted(ref) { expect(ref?.sessionId).toBe(thread.id); submissions++; }, selectModel: unexpected, replaceSession: unexpected, emit: unexpected, bindTurn: unexpected,
		} };
		const execution = invocation.execution!;
		expect(await driver.executeCapability({ ...invocation, execution: { ...execution, requestId: 'empty', conversation: { ...execution.conversation, nativeState: undefined } } })).toMatchObject({ status: 'noop' });
		expect(submissions).toBe(0);
		const result = await driver.executeCapability(invocation);
		const receipt = { status: 'unknown' as const, nativeRef: { sessionId: thread.id } };
		expect(await driver.executeCapability({ ...invocation, recovery: { receipt, generation: 1 } })).toEqual(receipt);
		expect(submissions).toBe(1);
		expect(result).toMatchObject({ status: 'completed', nativeRef: { sessionId: thread.id }, effect: { kind: 'compact', summary: false } });
		expect(result.nativeRef?.turnId).not.toBe(turn.id); expect(requests).toBe(2);
	} finally { channel.close(); await driver.disconnect(); trace.close(); model.closeAllConnections(); model.close(); await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
}, 30_000);
