import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexNativeDriver } from './native-driver.js';
import { CodexAppServer } from './app-server.js';
import { CodexTurnGrants } from './turn-grants.js';
import { ConversationStore } from '../../capability/conversations.js';
import type { AgentCapabilityInvocation, AgentCapabilityResult, AgentEvent, BoundConversation, CapabilityExecution, NativeRef, PreparedRun } from '../events.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const release of cleanup.splice(0).reverse()) await release(); });

async function fixture(delayAck = false, compactMode: 'isolated' | 'default' | 'remote' | 'native-busy' | 'timeout' | 'feature-error' | 'idle-error' = 'isolated') {
	const home = await mkdtemp(join(tmpdir(), 'aichat-codex-reset-'));
	const wire = join(home, 'wire');
	const script = join(home, 'native.cjs');
	// Only pinned app-server methods/notifications are on the wire. Test release files control native completion timing.
	await writeFile(script, `const fs=require('node:fs');if(process.argv.includes('--version')){console.log('codex-cli 0.142.3');process.exit(0)}
fs.writeFileSync(process.env.HOME_DIR+'/channel-'+process.env.CHANNEL+'.pid',String(process.pid));
const rl=require('node:readline').createInterface({input:process.stdin});
const send=x=>process.stdout.write(JSON.stringify(x)+'\\n'); let seq=0, compacting=false;
rl.on('line',line=>{const x=JSON.parse(line);fs.appendFileSync(process.env.WIRE,line+'\\n');
let result={}; const p=x.params||{}, mode=process.env.COMPACT_MODE;
const features={goals:false,multi_agent:false,multi_agent_v2:false,enable_fanout:false,realtime_conversation:false};
if(x.method==='initialize')result={userAgent:'aichat/0.142.3',codexHome:process.cwd(),platformFamily:process.platform==='win32'?'windows':'unix',platformOs:process.platform};
if(x.method==='config/read')result={config:{model_provider:'openai',features:mode==='default'?{}:features},origins:{},layers:null};
if((mode==='feature-error'&&x.method==='experimentalFeature/list')||(mode==='idle-error'&&x.method==='thread/read'))return send({id:x.id,error:{code:-32603,message:'fixture read failed'}});
 if(x.method==='experimentalFeature/list')result={data:Object.keys(features).map(name=>({name,enabled:false})),nextCursor:null};
if(x.method==='remoteControl/status/read')result={status:mode==='remote'?'connected':'disabled'};
if(x.method==='skills/list')result={data:[{cwd:p.cwds[0],skills:[],errors:[]}]};
if(x.method==='model/list')result={data:[{id:'model',model:'model',displayName:'Model',hidden:false}],nextCursor:null};
if(x.method==='thread/start'||x.method==='thread/resume')result={thread:{id:process.env.REUSE||p.threadId||'thread-'+process.env.CHANNEL,cliVersion:'0.142.3',cwd:p.cwd},modelProvider:'openai'};
if(x.method==='thread/read'&&p.includeTurns===false)result={thread:{id:p.threadId,status:{type:compacting||mode==='native-busy'?'active':'idle'}}};
if(x.method==='thread/compact/start'&&mode==='timeout')return;
 if(x.method==='thread/compact/start'&&mode==='ack-then-corrupt')return process.stdout.write(JSON.stringify({id:x.id,result:{}})+'\\n{bad frame\\n');
if(x.method==='thread/compact/start'){const id='compact-1', threadId=p.threadId;compacting=true;
const item={id:'compact-item',type:'contextCompaction'};send({method:'turn/started',params:{threadId,turn:{id,status:'inProgress'}}});
send({method:'item/started',params:{threadId,turnId:id,item}});
const timer=setInterval(()=>{if(!fs.existsSync(process.env.HOME_DIR+'/'+threadId+'-'+id+'.done'))return;clearInterval(timer);
send({method:'item/completed',params:{threadId,turnId:id,item}});compacting=false;
send({method:'turn/completed',params:{threadId,turn:{id,status:'completed'}}});},5);}
if(x.method==='turn/start'){const id='turn-'+(++seq);result={turn:{id,status:'inProgress',items:[]}};const proof=()=>send({method:'item/started',params:{threadId:p.threadId,turnId:id,item:{id:'input-'+seq,type:'userMessage',clientId:p.clientUserMessageId,content:p.input}}});
if(process.env.DELAY_ACK!=='1')proof();
const timer=setInterval(()=>{if(!fs.existsSync(process.env.HOME_DIR+'/'+p.threadId+'-'+id+'.done'))return;clearInterval(timer);
send({method:'item/agentMessage/delta',params:{threadId:p.threadId,turnId:id,itemId:'answer',delta:p.threadId}});
send({method:'turn/completed',params:{threadId:p.threadId,turn:{id,status:'completed',items:[]}}});},5);
if(process.env.DELAY_ACK==='1'){const timer=setInterval(()=>{if(!fs.existsSync(process.env.HOME_DIR+'/'+p.threadId+'-'+id+'.ack'))return;clearInterval(timer);send({id:x.id,result});proof();},5);return;}}
if(x.id)send({id:x.id,result});});`);
	const options = { home, serverNamespace: 'server', activeUids: new Set(['owner']), activeProviders: new Map([['owner', 'codex']]) };
	const store = new ConversationStore(options);
	let channels = 0, reuse: string | undefined;
	const grants: CodexTurnGrants[] = [], nativeChannels: CodexAppServer[] = [];
	const driver = new CodexNativeDriver({ command: 'unused', env: process.env,
		createGrants: async () => { const grant = await CodexTurnGrants.create(); grants.push(grant); return grant; },
		createChannel: (args) => { const channel = new CodexAppServer({ command: process.execPath, prefix: [script], args,
			env: { ...process.env, WIRE: wire, HOME_DIR: home, CHANNEL: String(++channels), COMPACT_MODE: compactMode, DELAY_ACK: delayAck ? '1' : '0', ...(reuse ? { REUSE: reuse } : {}) } });
			nativeChannels.push(channel); return channel; } });
	cleanup.push(async () => { await driver.disconnect(); for (const g of grants) await rm(g.directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
		store.close(); await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }); });
	const get = () => store.getOrCreate('owner', 'room', 'codex');
	const conversation = (): BoundConversation => {
		const record = get();
		return { id: record.conversationId, generation: record.generation,
			nativeState: record.nativeState.codex ? { version: 1, value: record.nativeState.codex } : undefined,
			assertCurrent: () => { store.assertGeneration('owner', 'room', record.generation); },
			async saveNativeState(state) { store.saveControlNativeState('owner', 'room', record.generation, 'codex', state.value as Record<string, unknown>); },
			async registerNativeAlias(alias) { store.registerNative('codex', alias.id, 'owner', 'room'); },
			async registerNative(id, state) { store.assertGeneration('owner', 'room', record.generation); store.registerNative('codex', id, 'owner', 'room', state.value as Record<string, unknown>); } };
	};
	const start = (runId: string, systemPrompt = 'persona-old', adapter = driver) => {
		const bound = store.beginRun('owner', 'room', runId, { authorizationEpoch: 'epoch' });
		store.confirmReplyBindingThinking(runId, `thinking-${runId}`);
		let resolve!: (ref: NativeRef) => void;
		const native = new Promise<NativeRef>((ready) => { resolve = ready; });
		const input: PreparedRun = { runId, message: 'park', workspace: home, systemPrompt, conversation: conversation(),
			replyToken: bound.replyToken, replyThinkingId: `thinking-${runId}`, saveRecovery: async (value) => { bound.saveRecovery(value); },
			onNativeBound: resolve, assertReplySettlement: (ref) => bound.assertReplySettlement(ref),
			signal: new AbortController().signal, capabilities: { invoke: async () => undefined } };
		const run = adapter.createRun(input);
		const result = (async () => {
			const events: AgentEvent[] = [];
			for await (const event of run.events) {
				events.push(event);
				// MessageHandler:1300-1304: an ordinary error cancels native work, unknown does not.
				if (event.type === 'error' && !event.message.startsWith('NATIVE_OUTCOME_UNKNOWN:')) await run.cancel(event.message);
			}
			if (events.at(-1)?.type === 'done') store.finishRun(runId);
			await run.dispose(); // MessageHandler:1334 finally runs even for an unknown outcome.
			return events;
		})();
		return { native, result, bound };
	};
	const receipts: AgentCapabilityResult[] = [];
	const command = async (requestId: string, systemPrompt = 'persona-new', capabilityId = 'session.reset'): Promise<AgentCapabilityInvocation> => {
		const signal = new AbortController().signal;
		const catalog = await driver.discoverCapabilities({ workspace: home, signal });
		store.prepareControl('owner', 'room', requestId, `fingerprint-${requestId}`, 'epoch');
		const current = conversation();
		const execution: CapabilityExecution = { requestId, conversation: current, systemPrompt, contextKey: get().contextKey, promptOwner: 'owner', authorizationEpoch: 'epoch',
			async saveRecovery(value) { store.saveControlRecovery('owner', 'room', requestId, value); },
			async submitted(ref) { store.submitControl('owner', 'room', requestId, ref); },
			async selectModel() { throw new Error('reset must not set model'); },
			async replaceSession(id, state, expectedModel) { return store.replaceNativeSession('owner', 'room', current.generation, 'codex', id, state.value as Record<string, unknown>, expectedModel).generation; },
			async emit(event) {
				if (capabilityId !== 'session.compact' || event.type !== 'receipt') throw new Error('control must not create a thinking turn');
				receipts.push(store.recordControl('owner', 'room', requestId, event.receipt));
			}, async bindTurn() { throw new Error('control must not mint a run grant'); } };
		return { capabilityId, catalogVersion: catalog.version, workspace: home, signal, execution };
	};
	const lines = async () => (await readFile(wire, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
	const release = async (ref: NativeRef) => { await writeFile(join(home, `${ref.sessionId}-${ref.turnId}.done`), 'done'); };
	const acknowledge = async (ref: NativeRef) => { await writeFile(join(home, `${ref.sessionId}-${ref.turnId}.ack`), 'ack'); };
	const pid = async (index: number) => Number(await readFile(join(home, `channel-${index + 1}.pid`), 'utf8'));
	return { store, driver, home, start, command, lines, release, acknowledge, pid, grants, nativeChannels, receipts, reuse: (id: string) => { reuse = id; } };
}

describe('native Codex reset uses a fresh thread and generation CAS', () => {
	it('keeps active old work on its exact old thread/turn and runs the next turn only on the new generation', async () => {
		const f = await fixture();
		const old = f.start('old'); const oldRef = await old.native;
		const oldGeneration = old.bound.generation;
		const invocation = await f.command('reset-1');
		const reset = await f.driver.executeCapability(invocation);
		expect(reset).toMatchObject({ status: 'completed', generation: String(oldGeneration), nativeRef: { sessionId: oldRef.sessionId }, effect: { kind: 'reset', generation: String(oldGeneration + 1) } });
		const current = f.store.get('owner', 'room')!;
		const newThread = current.nativeState.codex.threadId;
		expect(newThread).not.toBe(oldRef.sessionId);
		expect(current.replyBindingRequired).toBe(true);
		expect(current.nativeState.codex.promptHash).not.toBeUndefined();
		expect(f.store.pendingRuns('owner', 'room')).toHaveLength(1);
		expect(() => old.bound.assertCurrent()).toThrow('STALE_GENERATION');
		const next = f.start('next', 'persona-new'); const nextRef = await next.native;
		expect(nextRef.sessionId).toBe(newThread);
		await expect(f.nativeChannels[0].request('thread/read', { threadId: oldRef.sessionId })).resolves.toEqual({});
		await expect(readFile(f.grants[0].helper, 'utf8')).resolves.toContain('PreToolUse');
		await f.release(oldRef); expect(await old.result).toContainEqual({ type: 'thinking', text: oldRef.sessionId });
		await expect(f.nativeChannels[0].request('thread/read', {})).rejects.toThrow('CODEX_CHANNEL_CLOSED');
		await expect(readFile(f.grants[0].helper, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
		const oldPid = await f.pid(0);
		await vi.waitFor(() => expect(() => process.kill(oldPid, 0)).toThrow());
		await f.release(nextRef); expect(await next.result).toContainEqual({ type: 'thinking', text: newThread });
		await expect(f.nativeChannels.at(-1)!.request('thread/read', { threadId: newThread })).resolves.toEqual({});
		const wire = await f.lines();
		expect(wire.filter((x) => x.method === 'thread/start').map((x) => x.id)).toEqual(['old', 'reset-1']);
		expect(wire.filter((x) => ['turn/interrupt', 'thread/fork', 'thread/rollback'].includes(x.method))).toEqual([]);
		expect(wire.filter((x) => x.method === 'thread/start').map((x) => x.params.developerInstructions)).toEqual(['persona-old', 'persona-new']);
		const count = wire.length;
		const replay = await f.driver.executeCapability({ ...invocation, execution: undefined, recovery: { generation: oldGeneration, receipt: reset } });
		expect(replay).toEqual(reset); expect(await f.lines()).toHaveLength(count);
	});
	it('bounds idle-reset resources without waiting for driver disconnect or interrupting history', async () => {
		const f = await fixture();
		for (let n = 0; n < 5; n++) {
			expect((await f.driver.executeCapability(await f.command(`idle-${n}`))).status).toBe('completed');
			if (n) {
				await expect(f.nativeChannels[n].request('thread/read', {})).rejects.toThrow('CODEX_CHANNEL_CLOSED');
				await expect(readFile(f.grants[n - 1].helper, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
				const retiredPid = await f.pid(n);
				await vi.waitFor(() => expect(() => process.kill(retiredPid, 0)).toThrow());
			}
			await expect(f.nativeChannels.at(-1)!.request('thread/read', {})).resolves.toEqual({});
		}
		expect((await f.lines()).filter((x) => ['turn/interrupt', 'thread/fork', 'thread/rollback'].includes(x.method))).toEqual([]);
	});
	it('settles an already-submitted old turn when its RPC response arrives only after reset CAS, without the handler error-cancel path', async () => {
		const f = await fixture(true); const old = f.start('old');
		await vi.waitFor(async () => expect((await f.lines()).filter((x) => x.method === 'turn/start')).toHaveLength(1), { timeout: 10_000 });
		const oldThread = String(f.store.get('owner', 'room')!.nativeState.codex.threadId);
		expect((await f.driver.executeCapability(await f.command('inflight-reset'))).status).toBe('completed');
		const fresh = f.store.get('owner', 'room')!;
		await f.acknowledge({ sessionId: oldThread, turnId: 'turn-1' });
		const ref = await old.native;
		expect(ref).toEqual({ sessionId: oldThread, turnId: 'turn-1' });
		expect(() => old.bound.assertCurrent()).toThrow('STALE_GENERATION');
		// onNativeBound now announces real proof before ACK/recovery IO; grant settlement remains gated on durable recovery.
		await vi.waitFor(() => expect(() => old.bound.assertReplySettlement(ref)).not.toThrow());
		expect(() => old.bound.assertReplySettlement({ ...ref, turnId: 'not-this-turn' })).toThrow('NATIVE_REPLY_SETTLEMENT_UNCONFIRMED');
		expect(() => old.bound.assertReplySettlement({ ...ref, sessionId: String(fresh.nativeState.codex.threadId) })).toThrow();
		expect(f.store.resolveReplyBinding(old.bound.replyToken)).toMatchObject({ runId: 'old', generation: old.bound.generation, thinkingId: 'thinking-old', authorizationEpoch: 'epoch' });
		const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 9 * 24 * 60 * 60 * 1000);
		expect(() => old.bound.assertReplySettlement(ref)).toThrow('NATIVE_REPLY_SETTLEMENT_UNCONFIRMED');
		clock.mockRestore();
		await expect(f.nativeChannels[0].request('thread/read', {})).resolves.toEqual({});
		await f.release(ref);
		const events = await old.result;
		expect(events.map((event) => event.type)).toEqual(['thinking', 'done']);
		expect(f.store.get('owner', 'room')!.generation).toBe(fresh.generation);
		expect((await f.lines()).filter((x) => x.method === 'turn/interrupt')).toEqual([]);
		await expect(f.nativeChannels[0].request('thread/read', {})).rejects.toThrow('CODEX_CHANNEL_CLOSED');
		await expect(readFile(f.grants[0].helper, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
		await expect(f.nativeChannels.at(-1)!.request('thread/read', {})).resolves.toEqual({});
	});
	it('does not authorize a released old lease, issue a new grant, or convert missing proof into implicit reset interruption', async () => {
		const f = await fixture(true); const old = f.start('released');
		await vi.waitFor(async () => expect((await f.lines()).filter((x) => x.method === 'turn/start')).toHaveLength(1), { timeout: 10_000 });
		const threadId = String(f.store.get('owner', 'room')!.nativeState.codex.threadId);
		await f.driver.executeCapability(await f.command('proof-reset'));
		f.store.finishRun('released');
		await f.acknowledge({ sessionId: threadId, turnId: 'turn-1' });
		expect(await old.result).toEqual([{ type: 'error', message: expect.stringContaining('NATIVE_OUTCOME_UNKNOWN:') }]);
		expect((await readdir(f.grants[0].directory)).filter((name) => name.endsWith('.env'))).toEqual([]);
		expect((await f.lines()).filter((x) => x.method === 'turn/interrupt')).toEqual([]);
		await expect(f.nativeChannels[0].request('thread/read', {})).resolves.toEqual({}); // unknown work is not an idle session
		await f.release({ sessionId: threadId, turnId: 'turn-1' });
		await vi.waitFor(async () => expect(readdir(f.grants[0].directory)).rejects.toMatchObject({ code: 'ENOENT' }));
		await expect(f.nativeChannels.at(-1)!.request('thread/read', {})).resolves.toEqual({});
	});
	it('cleans a dead channel grant directory before disconnect without recreating the same generation', async () => {
		const f = await fixture(); const old = f.start('lost'); await old.native;
		await vi.waitFor(async () => expect((await readdir(f.grants[0].directory)).some(name => name.endsWith('.env'))).toBe(true));
		process.kill(await f.pid(0)); // owned child exits independently of driver.close()
		expect(await old.result).toEqual([{ type: 'error', message: expect.stringContaining('NATIVE_OUTCOME_UNKNOWN:') }]);
		await vi.waitFor(async () => expect(readdir(f.grants[0].directory)).rejects.toMatchObject({ code: 'ENOENT' }));
		expect(f.store.pendingRuns('owner', 'room')).toHaveLength(1); // channel loss did not settle core work
		f.store.finishRun('lost'); // release the fixture's core admission to probe the driver cache directly
		expect((await f.start('after-loss').result).at(-1)).toEqual({ type: 'error', message: 'CODEX_CHANNEL_CLOSED' });
		expect(f.nativeChannels).toHaveLength(1);
		expect((await f.lines()).filter(x => ['thread/start','thread/resume','turn/start','turn/interrupt'].includes(x.method)).map(x => x.method)).toEqual(['thread/start','turn/start']);
	});
	it('keeps an expired original lease unknown through both handler error handling and dispose', async () => {
		const f = await fixture(true); const old = f.start('expired');
		await vi.waitFor(async () => expect((await f.lines()).filter((x) => x.method === 'turn/start')).toHaveLength(1), { timeout: 10_000 });
		const sessionId = String(f.store.get('owner', 'room')!.nativeState.codex.threadId);
		await f.driver.executeCapability(await f.command('expire-reset'));
		const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 9 * 24 * 60 * 60 * 1000);
		try {
			await f.acknowledge({ sessionId, turnId: 'turn-1' });
			expect(await old.result).toEqual([{ type: 'error', message: expect.stringContaining('NATIVE_OUTCOME_UNKNOWN: original native reply lease') }]);
		} finally { clock.mockRestore(); }
		expect((await readdir(f.grants[0].directory)).filter((name) => name.endsWith('.env'))).toEqual([]);
		expect((await f.lines()).filter((x) => x.method === 'turn/interrupt')).toEqual([]);
		await expect(f.nativeChannels[0].request('thread/read', {})).resolves.toEqual({});
	});
	it('reports retired cleanup failure without closing the already-selected new generation', async () => {
		const f = await fixture();
		await f.driver.executeCapability(await f.command('initial'));
		vi.spyOn(f.grants[0], 'revokeAll').mockRejectedValue(new Error('injected old grant IO failure'));
		expect(await f.driver.executeCapability(await f.command('cleanup-failed'))).toMatchObject({ status: 'unknown', error: 'CODEX_RETIRED_CLEANUP_UNCONFIRMED' });
		await expect(f.nativeChannels[1].request('thread/read', {})).rejects.toThrow('CODEX_CHANNEL_CLOSED');
		await expect(f.nativeChannels.at(-1)!.request('thread/read', {})).resolves.toEqual({});
		expect(f.store.get('owner', 'room')!.generation).toBe(3);
	});
	it('keeps a created-thread locator when CAS loses and never replays the native mutation', async () => {
		const f = await fixture(); const invocation = await f.command('cas-lost');
		invocation.execution!.replaceSession = async () => { f.store.reset('owner', 'room'); throw new Error('STALE_GENERATION'); };
		const result = await f.driver.executeCapability(invocation);
		expect(result.status).toBe('unknown');
		const recovery = f.store.getControl('owner', 'room', 'cas-lost')?.recovery;
		expect(recovery?.value).toMatchObject({ provider: 'codex', createdThreadId: expect.any(String) });
		expect(f.store.get('owner', 'room')?.nativeState).toEqual({});
		const before = await f.lines();
		await f.driver.executeCapability({ ...invocation, execution: undefined, recovery: { generation: 0, receipt: result, value: recovery } });
		expect(await f.lines()).toEqual(before); expect(before.filter((x) => x.method === 'thread/start')).toHaveLength(1);
	});
	it('returns unknown and closes the failed new channel even if its grant revocation also fails', async () => {
		const f = await fixture(); const invocation = await f.command('cas-revoke-failed');
		invocation.execution!.replaceSession = async () => {
			vi.spyOn(f.grants.at(-1)!, 'revokeAll').mockRejectedValue(new Error('injected grant IO failure'));
			throw new Error('injected CAS failure');
		};
		expect(await f.driver.executeCapability(invocation)).toMatchObject({ status: 'unknown', error: 'CODEX_GRANT_REVOKE_FAILED' });
		await expect(f.nativeChannels.at(-1)!.request('thread/read', {})).rejects.toThrow('CODEX_CHANNEL_CLOSED');
		expect(f.store.get('owner', 'room')?.nativeState).toEqual({});
	});
	it('refuses a native reset response that reuses the old thread without advancing core generation', async () => {
		const f = await fixture(); const old = f.start('old'); const ref = await old.native;
		const invocation = await f.command('reuse'); f.reuse(ref.sessionId);
		expect((await f.driver.executeCapability(invocation)).status).toBe('unknown');
		expect(f.store.get('owner', 'room')?.generation).toBe(old.bound.generation);
		await f.release(ref); expect(await old.result).toContainEqual({ type: 'thinking', text: ref.sessionId });
	});
	it('rejects UI paths and stale catalogs before mutation and does not compact an unbound conversation', async () => {
		const f = await fixture(); const invocation = await f.command('invalid');
		expect(await f.driver.executeCapability({ ...invocation, parameters: { cwd: '/untrusted' } })).toMatchObject({ status: 'failed', error: 'invalid_parameters' });
		expect(await f.driver.executeCapability({ ...invocation, catalogVersion: 'stale' })).toMatchObject({ status: 'failed', error: 'catalog_stale' });
		expect(await f.driver.executeCapability({ ...invocation, capabilityId: 'session.compact' })).toMatchObject({ status: 'noop' });
		expect((await f.lines()).filter((x) => ['thread/compact/start', 'thread/start'].includes(x.method))).toEqual([]);
		expect(f.store.getControl('owner', 'room', 'invalid')?.state).toBe('prepared');
	});
	it.each([['default', 'unsupported', 'native_compact_isolation_unverified'], ['remote', 'unsupported', 'native_compact_isolation_unverified'],
		['native-busy', 'failed', 'command_busy'], ['feature-error', 'unsupported', 'native_compact_isolation_unverified'],
		['idle-error', 'failed', 'native_compact_not_submitted']] as const)('does not write compact in %s mode', async (mode, status, error) => {
		const f = await fixture(false, mode); const first = f.start('seed'); const ref = await first.native;
		await f.release(ref); await first.result;
		if (mode === 'remote') {
			const catalog = await f.driver.discoverCapabilities({ workspace: f.home, signal: AbortSignal.timeout(5_000) });
			expect(catalog.capabilities.find((c) => c.id === 'session.compact')?.executable).toBe(false);
		}
		expect(await f.driver.executeCapability(await f.command('compact', 'persona-old', 'session.compact'))).toMatchObject({ status, error });
		expect(f.store.getControl('owner', 'room', 'compact')?.state).toBe('prepared');
		expect((await f.lines()).some(x => x.method === 'thread/compact/start')).toBe(false);
	});
	it('does not resume or resend when a submitted compact has no native ACK', async () => {
		const f = await fixture(false, 'timeout'); const first = f.start('seed'); const ref = await first.native;
		await f.release(ref); await first.result;
		const abort = new AbortController(), request = { ...await f.command('compact', 'persona-old', 'session.compact'), signal: abort.signal };
		const pending = f.driver.executeCapability(request);
		await vi.waitFor(async () => expect((await f.lines()).some(x => x.method === 'thread/compact/start')).toBe(true));
		abort.abort();
		const receipt = await pending;
		expect(receipt).toMatchObject({ status: 'unknown', nativeRef: { sessionId: ref.sessionId }, error: 'native_compact_outcome_unconfirmed' }); expect(f.receipts).toEqual([]);
		expect(await f.driver.executeCapability({ ...request, recovery: { receipt, generation: first.bound.generation } })).toEqual(receipt);
		expect(await f.driver.executeCapability(await f.command('new-request', 'persona-old', 'session.compact'))).toMatchObject({ status: 'failed', error: 'command_busy' });
		expect(f.store.get('owner', 'room')?.nativeState.codex).toMatchObject({ threadId: ref.sessionId, compactPending: 'compact' });
		const cold = new CodexNativeDriver({ command: 'must-not-start', env: {}, createChannel: () => { throw new Error('must not reopen fenced thread'); } });
		cleanup.push(() => cold.disconnect());
		await f.driver.disconnect();
		expect(await f.start('after-restart', 'persona-old', cold).result).toContainEqual({ type: 'error', message: 'CODEX_COMPACT_BUSY_OR_UNCONFIRMED' });
		expect((await f.lines()).filter(x => x.method === 'thread/compact/start')).toHaveLength(1);
	});
	it('retains the exact ACK when a later corrupt frame closes the same stdout batch', async () => {
		const f = await fixture(false, 'ack-then-corrupt'), first = f.start('seed'), ref = await first.native;
		await f.release(ref); await first.result;
		const request = await f.command('ack-before-close', 'persona-old', 'session.compact');
		expect(await f.driver.executeCapability(request)).toMatchObject({ status: 'unknown', phase: 'outcome', error: 'native_compact_submitted_outcome_unconfirmed', nativeRef: { sessionId: ref.sessionId } });
		expect((await f.lines()).filter(x => x.method === 'thread/compact/start')).toHaveLength(1);
	});
	it('retains an exact compact ACK across a generic timeout and read-only recovery', async () => {
		const f = await fixture(), first = f.start('seed'), ref = await first.native;
		await f.release(ref); await first.result;
		const generation = first.bound.generation, request = await f.command('late-ack', 'persona-old', 'session.compact');
		const emit = request.execution!.emit;
		request.execution!.emit = async (event) => {
			f.store.recordControl('owner', 'room', 'late-ack', { status: 'unknown', error: 'native_timeout', phase: 'outcome' });
			await emit(event);
		};
		const pending = f.driver.executeCapability(request);
		await vi.waitFor(() => expect(f.receipts).toHaveLength(1));
		await f.release({ sessionId: ref.sessionId, turnId: 'compact-1' }); await pending;
		const receipt = f.store.getControl('owner', 'room', 'late-ack')!.receipt!;
		const recovered = await f.driver.executeCapability({ ...request, recovery: { generation, receipt } });
		expect(recovered).toMatchObject({ status: 'unknown', phase: 'outcome', error: 'native_compact_submitted_outcome_unconfirmed', nativeRef: { sessionId: ref.sessionId } });
		expect((await f.lines()).filter(x => x.method === 'thread/compact/start')).toHaveLength(1);
	});
	it('submits compact once on the idle owned lane, treats ACK as accepted only, and continues the same thread', async () => {
		const f = await fixture(); const first = f.start('seed'); const ref = await first.native;
		const compact = (id: string) => f.command(id, 'persona-old', 'session.compact');
		expect(await f.driver.executeCapability(await compact('while-busy'))).toMatchObject({ status: 'failed', error: 'command_busy' });
		await f.release(ref); await first.result;
		const generation = first.bound.generation, request = await compact('compact');
		const pending = f.driver.executeCapability(request);
		const accepted = { status: 'accepted', phase: 'accepted', generation: String(generation), nativeRef: { sessionId: ref.sessionId } } as const;
		await vi.waitFor(() => expect(f.receipts).toEqual([accepted]));
		expect(await f.driver.executeCapability(await compact('overlapping'))).toMatchObject({ status: 'failed', error: 'command_busy' });
		const model = await f.command('model-while-compact', 'persona-old', 'model.set');
		expect(await f.driver.executeCapability({ ...model, parameters: { providerId: 'openai', modelId: 'model' } })).toMatchObject({ status: 'failed', error: 'command_busy' });
		expect(f.store.getControl('owner', 'room', 'model-while-compact')?.state).toBe('prepared');
		expect(await f.start('overlap-input').result).toContainEqual({ type: 'error', message: 'CODEX_COMPACT_BUSY_OR_UNCONFIRMED' });
		f.store.finishRun('overlap-input');
		await f.release({ sessionId: ref.sessionId, turnId: 'compact-1' });
		const result = await pending;
		expect(result).toMatchObject({ status: 'unknown', phase: 'outcome', nativeRef: { sessionId: ref.sessionId }, generation: String(generation), error: 'native_compact_submitted_outcome_unconfirmed' });
		expect(result.nativeRef?.turnId).toBeUndefined(); expect(result.effect).toBeUndefined();
		expect(f.store.get('owner', 'room')?.nativeState.codex).not.toHaveProperty('compactPending');
		expect(await f.driver.executeCapability({ ...request, recovery: { generation, receipt: result } })).toEqual(result);
		expect(await f.driver.executeCapability({ ...request, recovery: { generation, receipt: { ...result, ...accepted } } }))
			.toMatchObject({ status: 'unknown', phase: 'outcome', nativeRef: accepted.nativeRef });
		const next = f.start('continue'); const nextRef = await next.native;
		expect(nextRef.sessionId).toBe(ref.sessionId); expect(next.bound.generation).toBe(generation);
		await f.release(nextRef); await next.result;
		expect((await f.lines()).filter((x) => ['thread/compact/start', 'turn/interrupt', 'thread/start', 'thread/resume'].includes(x.method))
			.map((x) => [x.method, x.id])).toEqual([['thread/start', 'seed'], ['thread/compact/start', 'compact']]);
	});
});
