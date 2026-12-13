import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { hook, executeShell } from '../../../test/codex-hook.js';
import type { DispatchNativeReply } from './native-reply.js';
import { CapabilityEndpoint } from '../../capability/endpoint.js';
import { CapabilityRegistry, sendMessageCapability } from '../../capability/registry.js';
import type { HulaApiClient } from '../../api/hula-api.js';
import { CodexNativeDriver, codexNativeEnv } from './native-driver.js';
import { CodexAppServer } from './app-server.js';
import { CodexTurnGrants } from './turn-grants.js';
import type { AgentEvent, CapabilityExecution, PreparedRun } from '../events.js';

const publicationFault = vi.hoisted(() => ({ unlink: undefined as undefined | (() => Promise<void>), revoke: undefined as undefined | (() => Promise<void>) }));
vi.mock('node:fs/promises', async (original) => {
	const fs = await original<typeof import('node:fs/promises')>();
	return { ...fs, writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
		if (String(args[0]).endsWith('.revoked') && publicationFault.revoke) await publicationFault.revoke();
		return fs.writeFile(...args);
	}, unlink: async (...args: Parameters<typeof fs.unlink>) => {
		if (String(args[0]).endsWith('.pending') && publicationFault.unlink) await publicationFault.unlink();
		return fs.unlink(...args);
	} };
});

const script = `
const fs=require('node:fs');
if(process.argv.includes('--version')){console.log('codex-cli 0.142.3');process.exit(0)}
const send=p=>process.stdout.write(JSON.stringify(p)+'\\n');let number=0;
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const r=JSON.parse(line);fs.appendFileSync(process.env.WIRE,JSON.stringify(r)+'\\n');
 if(r.method==='initialize')return send({id:r.id,result:{userAgent:'aichat/0.142.3 (test; 1)',codexHome:process.cwd(),platformFamily:process.platform==='win32'?'windows':'unix',platformOs:process.platform}});
 if(process.env.REPLY==='1' && r.id===40 && ('result' in r || 'error' in r)){
  const threadId='native-thread',turnId='turn-1';
  const call=(id,overrides)=>send({method:'item/tool/call',id,params:{threadId,turnId,callId:'tool-'+id,namespace:null,tool:'aichat_reply',arguments:{content:'reply through host'},...overrides}});
  call(41,{});call(42,{arguments:{content:'not a second post'}});
  return;
 }
 if(process.env.REPLY==='1' && r.id===41 && ('result' in r || 'error' in r)){
  send({method:'turn/completed',params:{threadId:'native-thread',turn:{id:'turn-1',status:'completed',items:[]}}});
  send({method:'item/tool/call',id:43,params:{threadId:'native-thread',turnId:'turn-1',callId:'late',namespace:null,tool:'aichat_reply',arguments:{content:'late'}}});
  return;
 }
 if(r.method==='initialized')return;
 if(r.method==='config/read')return send({id:r.id,result:{config:{}}});
 if(r.method==='thread/start'||r.method==='thread/resume')return send({id:r.id,result:{thread:{id:r.params.threadId||'native-thread',cwd:r.params.cwd,cliVersion:process.env.BAD_CLI||'0.142.3'}}});
 if(r.method==='turn/interrupt')return send({id:r.id,result:{}});
 if(r.method!=='turn/start')return;
 ++number;const id='turn-'+(process.env.ATTACH==='1'?1:number),threadId='native-thread';
 send({method:'turn/completed',params:{threadId,turn:{id:'unrelated',status:'completed',items:[]}}});
 if(process.env.FLOOD!=='1')send({id:r.id,result:{turn:{id:process.env.DIFFERENT_ACK==='1'?'submission-only':id,status:'inProgress',items:[]}}});
 send({method:'turn/started',params:{threadId,turn:{id,status:'inProgress',items:[]}}});
 const tokens=n=>({totalTokens:n,inputTokens:n-2,cachedInputTokens:1,outputTokens:2,reasoningOutputTokens:0});
 const usage=(threadId,turnId,n)=>send({method:'thread/tokenUsage/updated',params:{threadId,turnId,tokenUsage:{total:tokens(n),last:tokens(10),modelContextWindow:200000}}});
 if(process.env.TELEMETRY)usage(threadId,id,999);
 const proof={method:'item/started',params:{threadId:process.env.PROOF==='foreign-thread'?'other-thread':threadId,turnId:id,item:{id:'input-'+number,type:'userMessage',clientId:process.env.PROOF==='foreign-client'?'other-input':r.params.clientUserMessageId,content:r.params.input}}};
 if(process.env.PROOF!=='missing')send(proof);
 if(process.env.PROOF==='duplicate')send({...proof,method:'item/completed'});
 if(process.env.PROOF==='conflict')send({...proof,params:{...proof.params,turnId:'another-turn'}});
 if(process.env.PROOF==='conflict-gated'){
  const gate=setInterval(()=>{
   if(!fs.existsSync(process.env.PROOF_GATE))return;
   clearInterval(gate);
   send({...proof,params:{...proof.params,turnId:'another-turn'}});
   if(process.env.REPLY==='1')for(const [rpcId,turnId] of [[44,id],[45,'another-turn']])
    send({method:'item/tool/call',id:rpcId,params:{threadId,turnId,callId:'tool-'+rpcId,namespace:null,tool:'aichat_reply',arguments:{content:'must be refused'}}});
  },5);
 }
 if(process.env.FLOOD==='1'){for(let n=0;n<4100;n++)send({method:'item/agentMessage/delta',params:{threadId,turnId:id,itemId:'a',delta:'x'}});send({id:r.id,result:{turn:{id,status:'inProgress',items:[]}}});return;}
 if(process.env.PARK==='1')return;
 if(process.env.REPLY==='1'){
  if(process.env.ATTACH==='1' && number===1)return;
  const call=(rpcId,overrides)=>send({method:'item/tool/call',id:rpcId,params:{threadId,turnId:id,callId:'tool-'+rpcId,namespace:null,tool:'aichat_reply',arguments:{content:'reply through host'},...overrides}});
  call(40,{threadId:'foreign-child'});return;
 }
 setTimeout(()=>{
  send({method:'item/started',params:{threadId,turnId:id,item:{id:'exec-1',type:'commandExecution',command:'not-logged'}}});
  send({method:'item/started',params:{threadId,turnId:id,item:{id:'exec-1',type:'commandExecution'}}});
  send({method:'item/agentMessage/delta',params:{threadId:'foreign-child',turnId:id,itemId:'a',delta:'must-not-leak'}});
  send({method:'item/agentMessage/delta',params:{threadId,turnId:id,itemId:'a',delta:'visible'}});
  send({method:'item/completed',params:{threadId,turnId:id,item:{id:'exec-1',type:'commandExecution'}}});
  if(process.env.TELEMETRY==='bulk')for(let n=0;n<1024;n++)send({method:'item/completed',params:{threadId,turnId:id,item:{id:'bulk-'+n,type:'commandExecution'}}});
  if(process.env.TELEMETRY==='1'){
   send({method:'item/completed',params:{threadId,turnId:id,item:{id:'search-1',type:'webSearch',query:'do-not-log-query'}}});
   const completed=(threadId,turnId,item)=>send({method:'item/completed',params:{threadId,turnId,item}});
   const spawn={id:'spawn-1',type:'collabAgentToolCall',tool:'spawnAgent',status:'completed',senderThreadId:threadId,receiverThreadIds:['owned-child'],prompt:'do-not-record-prompt'};
   completed(threadId,id,spawn);completed(threadId,id,spawn);
   completed(threadId,id,{...spawn,id:'wrong-sender',senderThreadId:'foreign-child',receiverThreadIds:['unproven-child']});
   completed(threadId,'old-turn',{...spawn,id:'old-spawn',receiverThreadIds:['unproven-child']});
   completed('owned-child',id,{id:'child-tool',type:'commandExecution',command:'child-secret'});
   usage(threadId,id,48);usage(threadId,id,32);usage(threadId,id,32);usage('owned-child',id,200);usage(threadId,'old-turn',300);
   usage(threadId,id,-1);
  }
  send({method:'turn/completed',params:{threadId,turn:{id,status:'completed',items:[]}}});
  if(process.env.TELEMETRY)usage(threadId,id,701);
   if(process.env.DIFFERENT_ACK==='1'||process.env.PROOF)setTimeout(()=>process.exit(0),100);
 },30);
});
`;
const disposers: Array<() => Promise<void>> = [];
afterEach(async () => { publicationFault.unlink = undefined; publicationFault.revoke = undefined; vi.restoreAllMocks(); for (const dispose of disposers.splice(0).reverse()) await dispose(); });
async function fixture(extra: NodeJS.ProcessEnv = {}, reply?: DispatchNativeReply) {
	const directory = await mkdtemp(join(tmpdir(), 'aichat-native-507-'));
	const file = join(directory, 'native.cjs'), wire = join(directory, 'wire.jsonl');
	await writeFile(file, script);
	const grants = await CodexTurnGrants.create();
	const channels: CodexAppServer[] = [];
	const driver = new CodexNativeDriver({ command: 'unused', reply, env: { ...process.env, WIRE: wire, PROOF_GATE: join(directory, 'proof-gate'), ...extra }, createGrants: async () => grants,
		createChannel: (args, env) => { const channel = new CodexAppServer({ command: process.execPath, prefix: [file], args, env, timeoutMs: 2000 }); channels.push(channel); return channel; } });
	let state: unknown;
	let current = true;
	const onNativeBound = vi.fn();
	const input: PreparedRun = { runId: 'request-1', message: 'pure user input', workspace: directory, systemPrompt: 'frozen persona',
		replyToken: 'secret-token', replyThinkingId: 'thinking-1', signal: new AbortController().signal, capabilities: { async invoke() {} },
		saveRecovery: async () => {}, onNativeBound,
		conversation: { id: 'conversation-1', generation: 1, get nativeState() { return state === undefined ? undefined : { version: 1, value: state }; },
			assertCurrent() { if (!current) throw new Error('stale generation'); },
			async saveNativeState(value) { state = value.value; }, async registerNative(_id, value) { state = value.value; }, async registerNativeAlias() {} } };
	disposers.push(async () => { await driver.disconnect(); await rm(grants.directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
		await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }); });
	return { driver, grants, channels, input, onNativeBound, setCurrent(value: boolean) { current = value; }, get state() { return state; },
		wire: async () => (await readFile(wire, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)) };
}
async function collect(events: AsyncIterable<AgentEvent>) { const result: AgentEvent[] = []; for await (const event of events) result.push(event); return result; }

describe('Codex persistent native ordinary-message vertical', () => {
	it.each(['deliver', 'cancel before write', 'revoke admission before write', 'overlapping start'])('handles an admitted root reply through the actual endpoint: %s', async mode => {
		const probeEntered = Promise.withResolvers<void>(), releaseProbe = Promise.withResolvers<void>();
		const sendMessage = vi.fn(async () => ({ msgId: '50701' }));
		const apiClient = { supportsMessageReceipts: async () => { probeEntered.resolve(); await releaseProbe.promise; return true; }, sendMessage } as unknown as HulaApiClient;
		const binding = { aiclawUid: 'bot', roomId: 'real-room', conversationId: 'conversation-1', generation: 1, apiClient };
		const registry = new CapabilityRegistry(); registry.register('send-message', sendMessageCapability());
		const endpoint = new CapabilityEndpoint({ registry, serverNamespace: 'codex-test', resolve: () => undefined,
			resolveReplyContext: (token, contexts) => token === 'secret-token' && contexts[0]?.provider === 'codex' && contexts[0]?.nativeId === 'native-thread' ? binding : undefined,
			resolveReplyBinding: (token) => token === 'secret-token' ? { ...binding, serverNamespace: 'codex-test', thinkingId: 'thinking-1', runId: 'core-run', authorizationEpoch: 'a'.repeat(32) } : undefined });
		const overlap = mode === 'overlapping start', delivered = mode === 'deliver' || overlap;
		const f = await fixture({ REPLY: '1', ATTACH: overlap ? '1' : '0' }, (body, active) => endpoint.handle({ body }, active));
		const start = Promise.withResolvers<void>();
		let submissions = 0, firstProof = true, allowed = true;
		const execute = (requestId: string) => {
			const execution: CapabilityExecution = {
				requestId, conversation: f.input.conversation, systemPrompt: f.input.systemPrompt, contextKey: 'ctx', promptOwner: 'owner',
				saveRecovery: async () => {}, emit: async () => {}, selectModel: async () => {}, replaceSession: async () => 1,
				assertReplyAdmission: () => { if (!allowed) throw new Error('authorization changed'); },
				submitted: async () => { if (overlap) { if (++submissions === 2) start.resolve(); await start.promise; } },
				bindTurn: async (_turn, ready) => {
					const relation = firstProof ? 'new' : 'attached'; firstProof = false;
					await ready;
					return { token: 'secret-token', runId: 'core-run', thinkingId: 'thinking-1', relation };
				},
			};
			return f.driver.createNativeInput({ message: f.input.message, workspace: f.input.workspace!, signal: f.input.signal, execution });
		};
		const run = execute('request-1'), events = collect(run.events);
		const second = overlap ? collect(execute('request-2').events) : undefined;
		await probeEntered.promise;
		if (mode === 'cancel before write') expect(await run.cancel('fixture cancel')).toMatchObject({ status: 'unconfirmed' });
		if (mode === 'revoke admission before write') allowed = false;
		releaseProbe.resolve();
		const observed = await events;
		await second;
		if (delivered) expect(observed.at(-1)?.type).toBe('done');
		await vi.waitFor(async () => expect((await f.wire()).some((frame) => frame.id === 43)).toBe(true));
		const wire = await f.wire();
		expect(wire.find((frame) => frame.method === 'thread/start')?.params.dynamicTools).toMatchObject([{ type: 'function', name: 'aichat_reply' }]);
		for (const id of [40, 42, 43]) expect(wire.find((frame) => frame.id === id)?.result?.success).toBe(false);
		if (overlap) expect(wire.filter((frame) => frame.method === 'turn/start')).toHaveLength(2);
		if (delivered) {
			expect(wire.find((frame) => frame.id === 41)?.result).toMatchObject({ success: true, contentItems: [{ type: 'inputText', text: expect.stringContaining('50701') }] });
			expect(sendMessage).toHaveBeenCalledTimes(1);
			expect(sendMessage).toHaveBeenCalledWith('real-room', 'reply through host', { cliGeneration: 1, thinkingId: 'thinking-1', authorizationEpoch: 'a'.repeat(32) }, expect.stringMatching(/^codex-reply:[a-f0-9]{64}$/));
		} else {
			expect(wire.find((frame) => frame.id === 41)?.result).toMatchObject({ success: false, contentItems: [{ type: 'inputText', text: expect.stringContaining('refused before delivery') }] });
			expect(sendMessage).not.toHaveBeenCalled();
		}
		expect(JSON.stringify(wire)).not.toContain('secret-token');
	});
	const owner = { sessionId: 'native-thread', turnId: 'turn-1' };
	const other = { sessionId: owner.sessionId, turnId: 'other-owner' };
	const key = (turnId: string) => createHash('sha256').update(JSON.stringify([owner.sessionId, turnId])).digest('hex');

	async function startConflict(window: 'recovery' | 'publication' | 'natural', existing?: string, reply?: DispatchNativeReply) {
		const f = await fixture({ PROOF: window === 'natural' ? 'conflict' : 'conflict-gated', PARK: '1', REPLY: reply ? '1' : '0' }, reply);
		await f.grants.grant(other, 'unrelated-token');
		if (existing) await f.grants.grant(owner, existing);
		const original = join(f.grants.directory, `${key(existing ? owner.turnId : other.turnId)}.env`);
		const { ino, mtimeMs } = await stat(original);
		const unchanged = async () => expect(await stat(original)).toMatchObject({ ino, mtimeMs });
		const grant = vi.spyOn(f.grants, 'grant'), revoke = vi.spyOn(f.grants, 'revoke');
		const settlement = vi.fn(() => f.input.conversation.assertCurrent());
		f.input.assertReplySettlement = settlement;
		const conflict = Promise.withResolvers<void>(), paused = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
		const received = vi.fn(() => conflict.resolve());
		const pause = async () => { paused.resolve(); await release.promise; };
		f.input.saveRecovery = async ({ value }) => {
			if (!value || typeof value !== 'object' || !('submission' in value)) return;
			if ('nativeRef' in value) {
				if (window === 'recovery') await pause();
				return;
			}
			// This listener runs after the driver's synchronous proof processing, even for adjacent frames.
			f.channels[0].onNotification((method, params) => {
				if (method === 'item/started' && (params as { turnId: string }).turnId === 'another-turn') received();
			});
		};
		if (window === 'publication') publicationFault.unlink = pause;
		const run = f.driver.createRun(f.input), events = run.events[Symbol.asyncIterator]();
		const first = events.next();
		let delayed: string | undefined;
		if (window !== 'natural') {
			await paused.promise;
			try {
				const files = await readdir(f.grants.directory);
				expect(files.filter(name => name.endsWith('.pending'))).toHaveLength(window === 'publication' ? 1 : 0);
				expect(files.includes(`${key(owner.turnId)}.env`)).toBe(window === 'publication');
				if (window === 'publication' && !existing && !reply) {
					const before = await hook(f.grants, owner.sessionId, owner.turnId, 'printf ran > "$MARKER"');
					expect(before.code).toBe(0);
					delayed = JSON.parse(before.stdout).hookSpecificOutput.updatedInput.command;
					expect(typeof delayed === 'string' && delayed.includes(' && eval ')).toBe(true);
				}
				await writeFile(join(f.input.workspace!, 'proof-gate'), 'go');
				await conflict.promise;
			} finally { release.resolve(); }
		}
		return { f, run, events, first, received, grant, revoke, delayed, settlement, unchanged };
	}

	async function finishConflict({ f, run, events, received }: Awaited<ReturnType<typeof startConflict>>, check?: () => Promise<void>) {
		expect((await events.next()).done).toBe(true);
		await check?.();
		await run.dispose();
		await check?.();
		expect(received).toHaveBeenCalledOnce();
		expect(f.onNativeBound.mock.calls.map(([ref]) => ref)).toEqual([owner]);
		const wire = await f.wire();
		expect(wire.filter(r => r.method?.startsWith('turn/')).map(r => r.method)).toEqual(['turn/start']);
		expect(wire.some(r => r.result?.success)).toBe(false);
	}

	it.each(['recovery', 'publication', 'natural'] as const)('fences contradictory proof at %s before yielding unknown', async window => {
		const trial = await startConflict(window);
		const { f, first, grant, revoke, received, delayed } = trial;
		expect(await first).toEqual({ done: false, value: { type: 'error', message: expect.stringContaining('NATIVE_OUTCOME_UNKNOWN: registered native input association ambiguous') } });
		expect(received).toHaveBeenCalledOnce();
		// Settlement and the grant call are synchronous neighbours. Use the independent
		// settlement probe to predict which side of that boundary the real frames took.
		const conflictOrder = received.mock.invocationCallOrder[0];
		const settledFirst = (trial.settlement.mock.invocationCallOrder[0] ?? Infinity) < conflictOrder;
		const published = window === 'natural' ? settledFirst : window === 'publication';
		if (published) expect(grant.mock.invocationCallOrder[0]).toBeLessThan(conflictOrder);
		const expected = published ? [owner] : [];
		const checkGrant = async () => {
			expect.soft(grant.mock.calls.map(([ref]) => ref)).toEqual(expected);
			expect.soft(revoke.mock.calls.map(([ref]) => ref)).toEqual(expected);
			const files = await readdir(f.grants.directory);
			expect.soft(files.filter(name => name.endsWith('.pending'))).toEqual([]);
			expect.soft(files.filter(name => name.endsWith('.env')).sort()).toEqual([other, ...expected].map(ref => `${key(ref.turnId)}.env`).sort());
			expect.soft(files.filter(name => name.endsWith('.revoked'))).toEqual(expected.map(ref => `${key(ref.turnId)}.revoked`));
			expect(files).not.toContain('.closed');
		};
		await checkGrant(); // Consumer is paused on the error, before execute()'s finally.
		if (published) {
			const after = await hook(f.grants, owner.sessionId, owner.turnId);
			expect.soft(after.code).toBe(2);
			expect.soft(after.stdout.length).toBe(0);
			expect.soft(after.stderr).toBe('CODEX_TURN_GRANT_UNAVAILABLE\n');
		}
		if (window === 'publication') {
			const marker = join(f.input.workspace!, 'side-effect');
			expect.soft(await executeShell(delayed!, marker)).toBe(1);
			expect.soft(existsSync(marker)).toBe(false);
		}
		await finishConflict(trial, checkGrant);
		await trial.unchanged();
		expect((await hook(f.grants, other.sessionId, other.turnId)).code).toBe(0);
		await f.driver.disconnect();
		await expect(stat(f.grants.directory)).rejects.toMatchObject({ code: 'ENOENT' });
	});

	it.each(['different', 'same'])('never borrows a pre-existing grant with %s token on conflicting proof', async token => {
		const trial = await startConflict('publication', token === 'same' ? 'secret-token' : 'original-token');
		const { f, first, revoke } = trial;
		expect((await first).value).toEqual({ type: 'error', message: expect.stringContaining('NATIVE_OUTCOME_UNKNOWN:') });
		await finishConflict(trial);
		await trial.unchanged();
		expect(trial.grant.mock.calls.map(([ref]) => ref)).toEqual([owner]);
		expect((await readdir(f.grants.directory)).some(name => name.endsWith('.pending'))).toBe(false);
		expect.soft(revoke.mock.calls.length).toBe(0);
		expect.soft((await hook(f.grants, owner.sessionId, owner.turnId)).code).toBe(0);
	});

	it.each(['recovery', 'publication'] as const)('refuses both host replies after contradictory proof at %s', async window => {
		const dispatch = vi.fn<DispatchNativeReply>();
		const trial = await startConflict(window, undefined, dispatch);
		expect((await trial.first).value).toEqual({ type: 'error', message: expect.stringContaining('NATIVE_OUTCOME_UNKNOWN:') });
		await finishConflict(trial);
		await vi.waitFor(async () => {
			const wire = await trial.f.wire();
			expect([44, 45].map(id => wire.find(r => r.id === id)?.result?.success)).toEqual([false, false]);
		});
		expect(dispatch).not.toHaveBeenCalled();
	});

	it.each([false, true])('reports a contradictory proof revocation fault and closes before yielding (persistent=%s)', async persistent => {
		publicationFault.revoke = async () => {
			if (!persistent) publicationFault.revoke = undefined;
			throw new Error('injected revocation fault');
		};
		const trial = await startConflict('publication');
		const { f, first } = trial;
		const error = (await first).value;
		expect(error).toEqual({ type: 'error', message: expect.stringMatching(/^NATIVE_OUTCOME_UNKNOWN: .*CODEX_GRANT_REVOKE_FAILED/) });
		expect(error.message.includes('CODEX_GRANT_CLEANUP_UNCONFIRMED')).toBe(persistent);
		await expect(stat(f.grants.directory)).rejects.toMatchObject({ code: 'ENOENT' });
		await expect(f.channels[0].request('thread/read', { threadId: owner.sessionId })).rejects.toThrow('CODEX_CHANNEL_CLOSED');
		await finishConflict(trial);
		await f.driver.disconnect();
		await expect(stat(f.grants.directory)).rejects.toMatchObject({ code: 'ENOENT' });
	});
	it.each([false, true])('rolls back its actual publication on pending unlink failure with cancel-first=%s', async (cancelFirst) => {
		const f = await fixture({ PARK: '1' }), run = f.driver.createRun(f.input);
		let release!: () => void, entered!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; }), published = new Promise<void>((resolve) => { entered = resolve; });
		publicationFault.unlink = async () => { entered(); await gate; throw Object.assign(new Error('pending unlink EACCES'), { code: 'EACCES' }); };
		const result = collect(run.events);
		await published;
		const id = createHash('sha256').update(JSON.stringify(['native-thread', 'turn-1'])).digest('hex');
		expect(await readFile(join(f.grants.directory, `${id}.env`), 'utf8')).toContain("'secret-token'");
		if (cancelFirst) expect(await run.cancel('during publication cleanup')).toMatchObject({ status: 'unconfirmed' });
		release();
		expect(await result).toEqual([{ type: 'error', message: 'NATIVE_OUTCOME_UNKNOWN: pending unlink EACCES' }]);
		await run.dispose();
		expect(await readdir(f.grants.directory)).toContain(`${id}.revoked`);
		expect((await f.wire()).filter((r) => r.method === 'turn/start')).toHaveLength(1);
		expect((await f.wire()).filter((r) => r.method === 'turn/interrupt')).toHaveLength(0);
	});
	it.each([false, true])('retains actual publication ownership when rollback also fails with cancel-first=%s', async (cancelFirst) => {
		const f = await fixture({ PARK: '1' }), run = f.driver.createRun(f.input);
		let release!: () => void, entered!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; }), published = new Promise<void>((resolve) => { entered = resolve; });
		publicationFault.unlink = async () => { entered(); await gate; throw Object.assign(new Error('pending unlink EACCES'), { code: 'EACCES' }); };
		let attempts = 0;
		publicationFault.revoke = async () => { if (++attempts === 1) throw Object.assign(new Error('rollback EACCES'), { code: 'EACCES' }); };
		const result = collect(run.events);
		await published;
		if (cancelFirst) await run.cancel('during publication cleanup');
		release();
		expect(await result).toEqual([{ type: 'error', message: 'NATIVE_OUTCOME_UNKNOWN: CODEX_GRANT_ROLLBACK_UNCONFIRMED' }]);
		await run.dispose();
		const id = createHash('sha256').update(JSON.stringify(['native-thread', 'turn-1'])).digest('hex');
		expect(await readdir(f.grants.directory)).toContain(`${id}.revoked`);
		expect(attempts).toBeGreaterThanOrEqual(2);
		expect((await f.wire()).filter((r) => r.method === 'turn/interrupt')).toHaveLength(cancelFirst ? 1 : 0);
	});
	it('never rolls back an EEXIST original grant when only the conflicting temporary unlink fails', async () => {
		const f = await fixture({ PARK: '1', ATTACH: '1' }), grant = vi.spyOn(f.grants, 'grant');
		const original = f.driver.createRun(f.input); void collect(original.events);
		await vi.waitFor(() => expect(grant).toHaveBeenCalledOnce()); await grant.mock.results[0].value;
		publicationFault.unlink = async () => { throw Object.assign(new Error('pending unlink EACCES'), { code: 'EACCES' }); };
		const attached = f.driver.createRun({ ...f.input, runId: 'attached', replyToken: 'not-the-original' });
		expect(await collect(attached.events)).toEqual([{ type: 'error', message: 'NATIVE_OUTCOME_UNKNOWN: pending unlink EACCES' }]);
		await attached.dispose();
		const id = createHash('sha256').update(JSON.stringify(['native-thread', 'turn-1'])).digest('hex');
		expect(await readFile(join(f.grants.directory, `${id}.env`), 'utf8')).toContain("'secret-token'");
		expect(await readdir(f.grants.directory)).not.toContain(`${id}.revoked`);
		expect((await f.wire()).filter((r) => r.method === 'turn/interrupt')).toHaveLength(0);
	});
	it('keeps one native process/thread, exact turn IDs, immutable per-turn grants, and root event dedup', async () => {
		const f = await fixture();
		const first = await collect(f.driver.createRun(f.input).events);
		expect(first).toEqual([{ type: 'tool', name: 'commandExecution', phase: 'start' }, { type: 'thinking', text: 'visible' },
			{ type: 'tool', name: 'commandExecution', phase: 'end' }, { type: 'done', durationMs: expect.any(Number) }]);
		expect(f.state).toMatchObject({ threadId: 'native-thread', workspace: f.input.workspace, nativeControls: true });
		expect(f.onNativeBound.mock.calls[0][0]).toEqual({ sessionId: 'native-thread', turnId: 'turn-1' });
		const id = createHash('sha256').update(JSON.stringify(['native-thread', 'turn-1'])).digest('hex');
		expect(await readFile(join(f.grants.directory, `${id}.env`), 'utf8')).toContain("'secret-token'");
		expect(await readFile(join(f.grants.directory, `${id}.revoked`), 'utf8')).toBe('');
		await collect(f.driver.createRun({ ...f.input, runId: 'request-2', replyToken: 'next-token', replyThinkingId: 'thinking-2' }).events);
		const wire = await f.wire();
		expect(wire.filter((r) => r.method === 'initialize')).toHaveLength(1);
		expect(wire.filter((r) => r.method === 'thread/start')).toHaveLength(1);
		expect(wire.filter((r) => r.method === 'turn/start').map((r) => r.params)).toEqual([
			{ threadId: 'native-thread', clientUserMessageId: 'request-1', input: [{ type: 'text', text: 'pure user input', text_elements: [] }] },
			{ threadId: 'native-thread', clientUserMessageId: 'request-2', input: [{ type: 'text', text: 'pure user input', text_elements: [] }] },
		]);
		expect(JSON.stringify(wire)).not.toContain('secret-token');
		expect(await readFile(join(f.grants.directory, `${id}.env`), 'utf8')).not.toContain('next-token');
	});
	it('records only root-turn tools, proven child links and the latest native thread-counter snapshot', async () => {
		const f = await fixture({ TELEMETRY: '1' });
		const log = vi.spyOn(console, 'info').mockImplementation(() => {});
		const events = await collect(f.driver.createRun(f.input).events);
		const usage = { threadTotal: { totalTokens: 32, inputTokens: 30, cachedInputTokens: 1, outputTokens: 2, reasoningOutputTokens: 0 } };
		expect(events.at(-1)).toEqual({ type: 'done', durationMs: expect.any(Number), usage });
		const records = log.mock.calls.filter(([line]) => typeof line === 'string' && line.startsWith('[codex-native] '))
			.map(([line]) => JSON.parse(line.slice('[codex-native] '.length)));
		const owner = { runId: 'request-1', generation: 1, threadId: 'native-thread', turnId: 'turn-1' };
		expect(records).toEqual([
			{ ...owner, type: 'tool', itemId: 'exec-1', kind: 'commandExecution', phase: 'start' },
			{ ...owner, type: 'tool', itemId: 'exec-1', kind: 'commandExecution', phase: 'end' },
			{ ...owner, type: 'tool', itemId: 'search-1', kind: 'webSearch', phase: 'end' },
			{ ...owner, type: 'tool', itemId: 'spawn-1', kind: 'collabAgentToolCall', phase: 'end', status: 'completed', childThreadId: 'owned-child' },
			{ ...owner, type: 'turn', status: 'completed', durationMs: expect.any(Number), usage },
		]);
	});
	it('does not backfill usage from before input proof or after terminal', async () => {
		const f = await fixture({ TELEMETRY: 'outside-only' });
		const log = vi.spyOn(console, 'info').mockImplementation(() => {});
		const events = await collect(f.driver.createRun(f.input).events);
		expect(events.at(-1)).toEqual({ type: 'done', durationMs: expect.any(Number) });
		const records = log.mock.calls.map(([line]) => String(line));
		expect(records.some(line => line.includes('"type":"turn"'))).toBe(true);
		expect(records.some(line => line.includes('"usage"'))).toBe(false);
	});
	it('settles normally and revokes the exact grant even when telemetry throws', async () => {
		const f = await fixture({ TELEMETRY: '1' });
		const log = vi.spyOn(console, 'info').mockImplementation(() => { throw new Error('test sink unavailable'); });
		const events = await collect(f.driver.createRun(f.input).events);
		expect(events.at(-1)).toMatchObject({ type: 'done', usage: { threadTotal: { totalTokens: 32 } } });
		expect(log).toHaveBeenCalledTimes(5);
		const key = createHash('sha256').update(JSON.stringify(['native-thread', 'turn-1'])).digest('hex');
		expect(await readdir(f.grants.directory)).toContain(`${key}.revoked`);
	});
	it('keeps the observed native terminal even when the core run reports a cleanup fault', async () => {
		const f = await fixture({ TELEMETRY: '1' });
		const log = vi.spyOn(console, 'info').mockImplementation(() => {});
		publicationFault.revoke = async () => { publicationFault.revoke = undefined; throw new Error('test revocation IO fault'); };
		const events = await collect(f.driver.createRun(f.input).events);
		expect(events.at(-1)).toEqual({ type: 'error', message: 'test revocation IO fault' });
		expect(log).toHaveBeenLastCalledWith(expect.stringContaining('"type":"turn","status":"completed"'));
	});
	it('caps audit records independently of normalized tool events and keeps the terminal', async () => {
		const f = await fixture({ TELEMETRY: 'bulk' });
		const log = vi.spyOn(console, 'info').mockImplementation(() => {});
		const events = await collect(f.driver.createRun(f.input).events);
		expect(events.filter(e => e.type === 'tool')).toHaveLength(1026);
		expect(events.at(-1)).toMatchObject({ type: 'done' });
		expect(log).toHaveBeenCalledTimes(1025);
		expect(log).toHaveBeenLastCalledWith(expect.stringContaining('"toolAuditTruncated":true'));
	});
	it('binds the registered userMessage notification, never the turn/start submission ID', async () => {
		const f = await fixture({ DIFFERENT_ACK: '1' });
		const events = await collect(f.driver.createRun(f.input).events);
		expect(events.at(-1)?.type).toBe('done');
		expect(f.onNativeBound.mock.calls.map(([ref]) => ref)).toEqual([{ sessionId: 'native-thread', turnId: 'turn-1' }]);
		const submission = createHash('sha256').update(JSON.stringify(['native-thread', 'submission-only'])).digest('hex');
		await expect(readFile(join(f.grants.directory, `${submission}.env`), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
		expect((await f.wire()).filter((r) => r.method === 'turn/start')).toHaveLength(1);
		expect((await f.wire()).filter((r) => r.method === 'turn/interrupt')).toEqual([]);
	});
	it.each(['missing', 'foreign-client', 'foreign-thread'])('keeps %s input proof unknown, without a grant, resend or implicit interrupt', async (proof) => {
		const f = await fixture({ PROOF: proof });
		const grant = vi.spyOn(f.grants, 'grant'), revoke = vi.spyOn(f.grants, 'revoke');
		const run = f.driver.createRun(f.input);
		expect(await collect(run.events)).toEqual([{ type: 'error', message: expect.stringContaining('NATIVE_OUTCOME_UNKNOWN:') }]);
		await run.dispose();
		expect(f.onNativeBound).not.toHaveBeenCalled();
		expect(grant).not.toHaveBeenCalled();
		expect(revoke).not.toHaveBeenCalled();
		expect((await readdir(f.grants.directory)).filter(name => /\.(env|pending|revoked)$/.test(name))).toEqual([]);
		expect((await f.wire()).filter((r) => r.method === 'turn/start')).toHaveLength(1);
		expect((await f.wire()).filter((r) => r.method === 'turn/interrupt')).toEqual([]);
	});
	it('accepts duplicate started/completed evidence for the same native item exactly once', async () => {
		const f = await fixture({ PROOF: 'duplicate' });
		const grant = vi.spyOn(f.grants, 'grant');
		expect((await collect(f.driver.createRun(f.input).events)).at(-1)?.type).toBe('done');
		expect(f.onNativeBound).toHaveBeenCalledTimes(1);
		expect(grant.mock.calls.map(([ref]) => ref)).toEqual([owner]);
		expect((await f.wire()).filter(r => r.method === 'turn/start')).toHaveLength(1);
	});
	it('never replaces or revokes an existing turn grant when safe core attachment is not connected', async () => {
		const f = await fixture({ ATTACH: '1', PARK: '1' });
		let ready!: () => void; const bound = new Promise<void>((resolve) => { ready = resolve; });
		f.input.onNativeBound = () => { ready(); };
		const original = collect(f.driver.createRun(f.input).events);
		await bound;
		const id = createHash('sha256').update(JSON.stringify(['native-thread', 'turn-1'])).digest('hex');
		await vi.waitFor(async () => expect(await readFile(join(f.grants.directory, `${id}.env`), 'utf8')).toContain('secret-token'));
		const attached = f.driver.createRun({ ...f.input, runId: 'request-2', replyToken: 'must-not-replace' });
		expect(await collect(attached.events)).toEqual([{ type: 'error', message: expect.stringContaining('NATIVE_OUTCOME_UNKNOWN:') }]);
		await attached.dispose();
		expect(await readFile(join(f.grants.directory, `${id}.env`), 'utf8')).toContain('secret-token');
		await expect(readFile(join(f.grants.directory, `${id}.revoked`), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
		expect((await f.wire()).filter((r) => r.method === 'turn/start')).toHaveLength(2);
		expect((await f.wire()).filter((r) => r.method === 'turn/interrupt')).toEqual([]);
		f.channels[0].close(); await original;
	});
	it('does not own an existing turn while its attached grant is deferred and cancellation wins', async () => {
		const f = await fixture({ ATTACH: '1', PARK: '1' });
		const original = collect(f.driver.createRun(f.input).events);
		const id = createHash('sha256').update(JSON.stringify(['native-thread', 'turn-1'])).digest('hex');
		await vi.waitFor(async () => expect(await readFile(join(f.grants.directory, `${id}.env`), 'utf8')).toContain('secret-token'));
		let entered!: () => void, release!: () => void;
		const waiting = new Promise<void>((resolve) => { entered = resolve; });
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const grant = f.grants.grant.bind(f.grants);
		vi.spyOn(f.grants, 'grant').mockImplementation(async (...args) => { entered(); await gate; return grant(...args); });
		const revoke = vi.spyOn(f.grants, 'revoke');
		const attached = f.driver.createRun({ ...f.input, runId: 'request-2', replyToken: 'must-not-replace' });
		const result = collect(attached.events);
		await waiting;
		expect(await attached.cancel('core-timeout')).toMatchObject({ status: 'unconfirmed' });
		release();
		expect(await result).toEqual([{ type: 'error', message: expect.stringContaining('NATIVE_OUTCOME_UNKNOWN:') }]);
		await attached.dispose();
		expect(revoke).not.toHaveBeenCalled();
		expect((await f.wire()).filter((r) => r.method === 'turn/interrupt')).toEqual([]);
		expect(await readFile(join(f.grants.directory, `${id}.env`), 'utf8')).toContain('secret-token');
		await expect(readFile(join(f.grants.directory, `${id}.revoked`), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
		f.channels[0].close(); await original;
	});
	it.each(['persist', 'lease'])('has no cleanup ownership when pregrant %s validation fails on an attached turn', async (fault) => {
		const f = await fixture({ ATTACH: '1', PARK: '1' });
		const original = collect(f.driver.createRun(f.input).events);
		const id = createHash('sha256').update(JSON.stringify(['native-thread', 'turn-1'])).digest('hex');
		await vi.waitFor(async () => expect(await readFile(join(f.grants.directory, `${id}.env`), 'utf8')).toContain('secret-token'));
		const revoke = vi.spyOn(f.grants, 'revoke');
		const attached = f.driver.createRun({ ...f.input, runId: 'request-2', replyToken: 'must-not-replace',
			saveRecovery: async (recovery) => { if (fault === 'persist' && (recovery.value as { nativeRef?: unknown }).nativeRef) throw new Error('disk full'); },
			assertReplySettlement: () => { if (fault === 'lease') throw new Error('lease expired'); } });
		expect(await collect(attached.events)).toEqual([{ type: 'error', message: expect.stringContaining('NATIVE_OUTCOME_UNKNOWN:') }]);
		await attached.dispose();
		expect(revoke).not.toHaveBeenCalled();
		expect((await f.wire()).filter((r) => r.method === 'turn/interrupt')).toEqual([]);
		expect(await readFile(join(f.grants.directory, `${id}.env`), 'utf8')).toContain('secret-token');
		await expect(readFile(join(f.grants.directory, `${id}.revoked`), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
		f.channels[0].close(); await original;
	});
	it('cleans its own grant if cancellation wins while a successful grant is pending', async () => {
		const f = await fixture({ PARK: '1' });
		let entered!: () => void, release!: () => void;
		const waiting = new Promise<void>((resolve) => { entered = resolve; });
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const grant = f.grants.grant.bind(f.grants);
		vi.spyOn(f.grants, 'grant').mockImplementation(async (...args) => { entered(); await gate; return grant(...args); });
		const run = f.driver.createRun(f.input), result = collect(run.events);
		await waiting;
		expect(await run.cancel('core-timeout')).toMatchObject({ status: 'unconfirmed' });
		expect((await f.wire()).filter((r) => r.method === 'turn/interrupt')).toEqual([]);
		release();
		expect(await result).toEqual([{ type: 'cancelled', reason: 'Codex native stop unconfirmed' }]);
		expect((await f.wire()).filter((r) => r.method === 'turn/interrupt').map((r) => r.params)).toEqual([{ threadId: 'native-thread', turnId: 'turn-1' }]);
		const id = createHash('sha256').update(JSON.stringify(['native-thread', 'turn-1'])).digest('hex');
		expect(await readFile(join(f.grants.directory, `${id}.revoked`), 'utf8')).toBe('');
	});
	it('cannot admit a native run before exact START-ready reply target exists', async () => {
		const f = await fixture();
		const run = f.driver.createRun({ ...f.input, replyThinkingId: undefined });
		expect(await collect(run.events)).toEqual([{ type: 'error', message: expect.stringContaining('START-ready') }]);
		await expect(f.wire()).rejects.toMatchObject({ code: 'ENOENT' });
	});
	it('may be constructed before START, but consumes native input only after the core fixes that exact run', async () => {
		const f = await fixture();
		f.input.replyThinkingId = undefined;
		const run = f.driver.createRun(f.input);
		await expect(f.wire()).rejects.toMatchObject({ code: 'ENOENT' });
		f.input.replyThinkingId = 'exact-start-ready';
		expect((await collect(run.events)).at(-1)?.type).toBe('done');
	});
	it('preserves the old generation/persona gate before any native mutation', async () => {
		const f = await fixture();
		f.setCurrent(false);
		expect(await collect(f.driver.createRun(f.input).events)).toEqual([{ type: 'error', message: 'stale generation' }]);
		await expect(f.wire()).rejects.toMatchObject({ code: 'ENOENT' });
	});
	it('does not silently resume legacy threads with unverified original cwd/persona', async () => {
		const f = await fixture();
		await f.input.conversation.saveNativeState({ version: 1, value: { threadId: 'legacy' } });
		expect(await collect(f.driver.createRun(f.input).events)).toEqual([{ type: 'error', message: expect.stringContaining('CODEX_LEGACY_THREAD_UNVERIFIED') }]);
		await expect(f.wire()).rejects.toMatchObject({ code: 'ENOENT' });
	});
	it('refuses thread response version drift before turn submission', async () => {
		const f = await fixture({ BAD_CLI: '0.142.4' });
		expect(await collect(f.driver.createRun(f.input).events)).toEqual([{ type: 'error', message: 'CODEX_NATIVE_THREAD_UNVERIFIED' }]);
		expect((await f.wire()).some((r) => r.method === 'turn/start')).toBe(false);
	});
	it('revokes the exact native turn and interrupts without inventing process-tree stop proof', async () => {
		const f = await fixture({ PARK: '1' });
		const run = f.driver.createRun(f.input);
		let cancellation: ReturnType<typeof run.cancel> | undefined;
		const grant = f.grants.grant.bind(f.grants);
		vi.spyOn(f.grants, 'grant').mockImplementation(async (...args) => {
			const published = await grant(...args);
			setImmediate(() => { cancellation = run.cancel('user stop'); });
			return published;
		});
		expect(await collect(run.events)).toEqual([{ type: 'cancelled', reason: 'Codex native stop unconfirmed' }]);
		expect(await cancellation).toMatchObject({ status: 'unconfirmed' });
		expect(await run.cancel('repeat')).toMatchObject({ status: 'unconfirmed' });
		await run.dispose();
		expect((await f.wire()).filter((r) => r.method === 'turn/interrupt').map((r) => r.params))
			.toEqual([{ threadId: 'native-thread', turnId: 'turn-1' }]);
		const id = createHash('sha256').update(JSON.stringify(['native-thread', 'turn-1'])).digest('hex');
		expect(await readFile(join(f.grants.directory, `${id}.revoked`), 'utf8')).toBe('');
		expect(await readFile(join(f.grants.directory, `${id}.env`), 'utf8')).toContain('secret-token');
	});
	it('revocation IO failure cannot short-circuit interrupt, wake or the unconfirmed stop result', async () => {
		const f = await fixture({ PARK: '1' });
		const run = f.driver.createRun(f.input);
		vi.spyOn(f.grants, 'revoke').mockRejectedValue(new Error('injected disk full'));
		let cancellation: ReturnType<typeof run.cancel> | undefined;
		const grant = f.grants.grant.bind(f.grants);
		vi.spyOn(f.grants, 'grant').mockImplementation(async (...args) => {
			const published = await grant(...args);
			setImmediate(() => { cancellation = run.cancel('user stop'); });
			return published;
		});
		expect(await collect(run.events)).toEqual([{ type: 'cancelled', reason: 'Codex native stop unconfirmed' }]);
		expect(await cancellation).toMatchObject({ status: 'unconfirmed', reason: expect.stringContaining('CODEX_GRANT_REVOKE_FAILED') });
		expect((await f.wire()).filter((r) => r.method === 'turn/interrupt')).toHaveLength(1);
		await expect(f.channels[0].request('thread/read', { threadId: 'native-thread' })).rejects.toThrow('CODEX_CHANNEL_CLOSED');
	});
	it('disconnect closes its real channel even if lifetime revocation IO fails, while surfacing that failure', async () => {
		const f = await fixture();
		await collect(f.driver.createRun(f.input).events);
		vi.spyOn(f.grants, 'revokeAll').mockRejectedValue(new Error('injected read-only filesystem'));
		await expect(f.driver.disconnect()).rejects.toThrow('injected read-only filesystem');
		await expect(f.channels[0].request('thread/read', { threadId: 'native-thread' })).rejects.toThrow('CODEX_CHANNEL_CLOSED');
	});
	it('admission failure closes its real channel even when its revocation cleanup also fails', async () => {
		const f = await fixture({ BAD_CLI: '0.142.4' });
		vi.spyOn(f.grants, 'revokeAll').mockRejectedValue(new Error('injected read-only filesystem'));
		expect(await collect(f.driver.createRun(f.input).events)).toEqual([{ type: 'error', message: 'injected read-only filesystem' }]);
		await expect(f.channels[0].request('thread/read', { threadId: 'native-thread' })).rejects.toThrow('CODEX_CHANNEL_CLOSED');
	});
	it('abort-triggered cancellation consumes failures and still interrupts when grant IO fails', async () => {
		const f = await fixture({ PARK: '1' });
		const abort = new AbortController(); f.input.signal = abort.signal;
		vi.spyOn(f.grants, 'revoke').mockRejectedValue(new Error('injected disk full'));
		const grant = f.grants.grant.bind(f.grants);
		vi.spyOn(f.grants, 'grant').mockImplementation(async (...args) => {
			const published = await grant(...args);
			setImmediate(() => { abort.abort(); });
			return published;
		});
		expect(await collect(f.driver.createRun(f.input).events)).toEqual([{ type: 'cancelled', reason: 'Codex native stop unconfirmed' }]);
		expect((await f.wire()).filter((r) => r.method === 'turn/interrupt')).toHaveLength(1);
	});
	it('late native identity from an old generation cannot receive a new usable grant', async () => {
		const f = await fixture();
		f.input.onNativeBound = () => { f.setCurrent(false); };
		expect(await collect(f.driver.createRun(f.input).events)).toEqual([{ type: 'error', message: 'NATIVE_OUTCOME_UNKNOWN: stale generation' }]);
		const id = createHash('sha256').update(JSON.stringify(['native-thread', 'turn-1'])).digest('hex');
		await expect(readFile(join(f.grants.directory, `${id}.revoked`), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
		await expect(readFile(join(f.grants.directory, `${id}.env`), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
	});
	it('event overflow is unknown, not a dropped native terminal or invented success', async () => {
		const f = await fixture({ FLOOD: '1' });
		expect(await collect(f.driver.createRun(f.input).events)).toEqual([{ type: 'error', message: 'NATIVE_OUTCOME_UNKNOWN: CODEX_RESULT_UNKNOWN: native event buffer exceeded' }]);
	});
	it('pre-submission cancellation starts neither app-server nor a native turn', async () => {
		const f = await fixture();
		const run = f.driver.createRun(f.input);
		expect(await run.cancel('before')).toEqual({ status: 'stopped' });
		expect(await collect(run.events)).toEqual([{ type: 'cancelled', reason: 'Cancelled before submission' }]);
		await expect(f.wire()).rejects.toMatchObject({ code: 'ENOENT' });
	});
	it('clears inherited aliases and per-run secrets before persistent child launch', () => {
		const env = codexNativeEnv({ PATH: 'needed', HOME: 'home', AICHAT_RUN_BIND: 'old', AICHAT_CONTEXT_KEY: 'wrong-room',
			OPENCODE_SESSION_ID: 'op', CODEX_THREAD_ID: 'old-thread', AICHAT_BIND: 'cc', OPENCLAW_BIND: 'oc', DSH_SESSION_ID: 'dsh', AICHAT_CC_RUN: 'cc-run' });
		expect(env).toEqual({ PATH: 'needed', HOME: 'home', AICHAT_CODEX_NATIVE: '1' });
	});
});
