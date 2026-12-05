import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexNativeDriver } from './native-driver.js';
import { CodexAppServer } from './app-server.js';
import { CodexTurnGrants } from './turn-grants.js';
import { ConversationStore } from '../../capability/conversations.js';
import type { AgentCapabilityInvocation, BoundConversation, CapabilityExecution } from '../events.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const dispose of cleanup.splice(0).reverse()) await dispose(); });

async function fixture(mode = '') {
	const home = await mkdtemp(join(tmpdir(), 'aichat-codex-model-'));
	const workspace = mode === 'missing-workspace' ? join(home, 'workspaces', 'owner', 'room') : home;
	const wire = join(home, 'wire'), inventory = join(home, 'inventory.json'), script = join(home, 'native.cjs'), nativeState = join(home, 'native-state.json');
	const skillPath = join(home, 'private-native-skill.md');
	await writeFile(skillPath, 'native test skill');
	await writeFile(inventory, JSON.stringify([{ name: 'local-skill', scope: 'user', path: skillPath, description: 'Native skill', enabled: true }]));
	await writeFile(script, `const fs=require('node:fs');if(process.argv.includes('--version')){console.log('codex-cli 0.142.3');process.exit(0)}
const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');let model='model-000',seq=0;const threads=fs.existsSync(process.env.NATIVE_STATE)?JSON.parse(fs.readFileSync(process.env.NATIVE_STATE,'utf8')):{};
const save=id=>{const current=fs.existsSync(process.env.NATIVE_STATE)?JSON.parse(fs.readFileSync(process.env.NATIVE_STATE,'utf8')):{};current[id]=threads[id];fs.writeFileSync(process.env.NATIVE_STATE,JSON.stringify(current));},thread=id=>({id,cliVersion:'0.142.3',cwd:threads[id].cwd,modelProvider:threads[id].modelProvider});
const all=Array.from({length:205},(_,i)=>({id:'entry-'+i,model:'model-'+String(i).padStart(3,'0'),displayName:'Model '+i,description:'Native model',hidden:i===204,
upgrade:null,upgradeInfo:null,availabilityNux:null,supportedReasoningEfforts:[],defaultReasoningEffort:'medium',inputModalities:['text'],supportsPersonality:false,additionalSpeedTiers:[],serviceTiers:[],defaultServiceTier:null,isDefault:i===0}));
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const x=JSON.parse(line),p=x.params||{};fs.appendFileSync(process.env.WIRE,line+'\\n');let result={};
if(x.method==='initialize')result={userAgent:'aichat/0.142.3',codexHome:process.cwd(),platformFamily:process.platform==='win32'?'windows':'unix',platformOs:process.platform};
if(x.method==='config/read'){if(process.env.MODE==='close-first-discovery'&&process.env.CHANNEL==='1')process.exit(0);result={config:{model_provider:process.env.MODE==='provider-null'?null:'openai'},origins:{},layers:null};}
if(x.method==='skills/list')result={data:[{cwd:process.env.MODE==='wrong-cwd'?'/untrusted':p.cwds[0],skills:JSON.parse(fs.readFileSync(process.env.INVENTORY,'utf8')),errors:process.env.MODE==='scan-error'?[{path:'/private',message:'scan failed'}]:[]}]};
if(x.method==='model/list'){const opaque='opaque:'+ 'x'.repeat(300),at=p.cursor===opaque?100:p.cursor?Number(p.cursor):0;result={data:all.slice(at,at+100),nextCursor:at+100<all.length?String(at+100):null};if(process.env.MODE==='cursor-loop')result.nextCursor='100';if(process.env.MODE==='long-cursor'&&at===0)result.nextCursor=opaque;}
if(x.method==='thread/start'||x.method==='thread/resume'){const id=p.threadId||'thread-'+process.env.CHANNEL;model=p.model||(threads[id]&&threads[id].model)||'model-000';threads[id]={model,cwd:p.cwd,modelProvider:(threads[id]&&threads[id].modelProvider)||(process.env.MODE==='provider-mismatch'?'other':'openai')};save(id);result={thread:thread(id),model,modelProvider:threads[id].modelProvider};}
if(x.method==='thread/read')result={thread:thread(p.threadId)};
if(x.method==='thread/settings/update'){if(process.env.MODE==='malformed-settings'){send({id:x.id,result:{unexpected:true}});return;}if(process.env.MODE==='drop-settings')return;if(process.env.MODE==='error-settings'){send({id:x.id,error:{code:-32000,message:'native rejected'}});return;}model=p.model;threads[p.threadId].model=model;save(p.threadId);send({method:'thread/settings/updated',params:{threadId:p.threadId,threadSettings:{cwd:process.env.HOME_DIR,approvalPolicy:'never',sandboxPolicy:{type:'dangerFullAccess'},model,modelProvider:'openai'}}});}
if(x.method==='turn/start'){const id='turn-'+(++seq),runModel=model;result={turn:{id,status:'inProgress',items:[]}};send({method:'item/started',params:{threadId:p.threadId,turnId:id,item:{id:'input-'+seq,type:'userMessage',clientId:p.clientUserMessageId,content:p.input}}});const complete=()=>{send({method:'item/agentMessage/delta',params:{threadId:p.threadId,turnId:id,itemId:'answer',delta:runModel}});send({method:'turn/completed',params:{threadId:p.threadId,turn:{id,status:'completed',items:[]}}});};if(process.env.MODE==='race'&&p.clientUserMessageId==='ordinary-turn-1'){const timer=setInterval(()=>{if(fs.existsSync(process.env.HOME_DIR+'/old.done')){clearInterval(timer);complete();}},5);}else setTimeout(complete,10);}
if(x.id){const gate=process.env.MODE==='race'&&x.id==='race-reset'&&x.method==='thread/start'?'reset.release':process.env.MODE==='race'&&x.id==='race-model'&&x.method==='thread/settings/update'?'model.release':undefined;if(gate){const timer=setInterval(()=>{if(fs.existsSync(process.env.HOME_DIR+'/'+gate)){clearInterval(timer);send({id:x.id,result});}},5);}else send({id:x.id,result});}});`);
	const store = new ConversationStore({ home, serverNamespace: 'server', activeUids: new Set(['owner']), activeProviders: new Map([['owner', 'codex']]) });
	const grants: CodexTurnGrants[] = [], channels: CodexAppServer[] = [];
	const createDriver = () => new CodexNativeDriver({ command: 'unused', env: process.env, model: 'model-000',
		createGrants: async () => { const grant = await CodexTurnGrants.create(); grants.push(grant); return grant; },
		createChannel: (args) => { const channel = new CodexAppServer({ command: process.execPath, prefix: [script], args, timeoutMs: mode === 'race' ? 10_000 : 3000,
			env: { ...process.env, WIRE: wire, INVENTORY: inventory, NATIVE_STATE: nativeState, HOME_DIR: workspace, MODE: mode, CHANNEL: String(channels.length + 1) } });
			channels.push(channel); return channel; } });
	let driver = createDriver();
	const restart = async () => { await driver.disconnect(); driver = createDriver(); };
	cleanup.push(async () => { await driver.disconnect(); store.close(); for (const grant of grants) await rm(grant.directory, { recursive: true, force: true }); await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }); });
	const record = () => store.getOrCreate('owner', 'room', 'codex');
	const conversation = (): BoundConversation => {
		const r = record();
		return { id: r.conversationId, generation: r.generation, nativeState: r.nativeState.codex ? { version: 1, value: r.nativeState.codex } : undefined,
			assertCurrent() { store.assertGeneration('owner', 'room', r.generation); },
			async saveNativeState(value) { store.saveControlNativeState('owner', 'room', r.generation, 'codex', value.value as Record<string, unknown>); },
			async registerNativeAlias(alias) { store.registerNative('codex', alias.id, 'owner', 'room'); },
			async registerNative(id, state) { store.assertGeneration('owner', 'room', r.generation); store.registerNative('codex', id, 'owner', 'room', state.value as Record<string, unknown>); } };
	};
	const signal = new AbortController().signal;
	const discover = (parameters = {}) => driver.discoverCapabilities({ workspace, signal, capabilityId: 'model.set', parameters });
	const invoke = async (requestId: string, parameters: Record<string, unknown> = { providerId: 'openai', modelId: 'model-204' }): Promise<AgentCapabilityInvocation> => {
		const catalog = await discover(), current = conversation();
		store.prepareControl('owner', 'room', requestId, requestId, 'epoch');
		const execution: CapabilityExecution = { requestId, conversation: current, contextKey: record().contextKey, authorizationEpoch: 'epoch', systemPrompt: 'frozen persona', promptOwner: 'owner',
			selectedModel: record().selectedModel, getSelectedModel: () => record().selectedModel,
			async saveRecovery(value) { store.saveControlRecovery('owner', 'room', requestId, value); },
			async submitted(ref) { store.submitControl('owner', 'room', requestId, ref); },
			async selectModel(model) { store.selectModel('owner', 'room', current.generation, model); },
			async replaceSession() { throw new Error('model control must not reset'); }, async emit() { throw new Error('model control must not create turn'); }, async bindTurn() { throw new Error('model control must not create grant'); } };
		return { capabilityId: 'model.set', parameters, catalogVersion: catalog.version, workspace, signal, execution };
	};
	const reset = async (requestId: string) => {
		const request = { ...await invoke(requestId, {}), capabilityId: 'session.reset' }, generation = request.execution!.conversation.generation;
		request.execution!.replaceSession = async (id, state, expectedModel?: { providerID: string; modelID: string } | null) =>
			store.replaceNativeSession('owner', 'room', generation, 'codex', id, state.value as Record<string, unknown>, expectedModel).generation;
		return request;
	};
	const lines = async () => (await readFile(wire, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
	let chatSequence = 0;
	const chat = async () => {
		const runId = `ordinary-turn-${++chatSequence}`, thinkingId = `thinking-${runId}`, bound = store.beginRun('owner', 'room', runId, { authorizationEpoch: 'epoch' });
		store.confirmReplyBindingThinking(runId, thinkingId);
		const run = driver.createRun({ runId, message: 'next response', workspace, systemPrompt: 'frozen persona', conversation: conversation(),
			replyToken: bound.replyToken, replyThinkingId: thinkingId, selectedModel: record().selectedModel, getSelectedModel: () => record().selectedModel,
			saveRecovery: async (value) => bound.saveRecovery(value),
			assertReplySettlement: (ref) => bound.assertReplySettlement(ref), signal, capabilities: { invoke: async () => undefined } });
		const events = []; for await (const event of run.events) events.push(event);
		await run.dispose(); store.finishRun(runId); return events;
	};
	return { home, workspace, skillPath, inventory, nativeState, get driver() { return driver; }, restart, store, signal, discover, invoke, reset, lines, chat, grants, channels };
}

describe('Codex native catalog and model control', () => {
	it('prepares a missing trusted workspace before discovery, model and reset snapshots', async () => {
		const f = await fixture('missing-workspace');
		await expect(stat(f.workspace)).rejects.toMatchObject({ code: 'ENOENT' });
		const catalog = await f.discover();
		expect(catalog.models!.total).toBe(205); expect((await stat(f.workspace)).isDirectory()).toBe(true);
		expect((await f.lines()).find((x) => x.method === 'config/read').params.cwd).toBe(await realpath(f.workspace));
		const model = await f.invoke('first-room-model');
		await rm(f.workspace, { recursive: true });
		expect(await f.driver.executeCapability(model)).toMatchObject({ status: 'completed', effect: { kind: 'model' } });
		expect((await stat(f.workspace)).isDirectory()).toBe(true);
		const reset = { ...await f.invoke('first-room-reset', {}), capabilityId: 'session.reset' };
		const generation = reset.execution!.conversation.generation;
		reset.execution!.replaceSession = async (id, state, expectedModel) => f.store.replaceNativeSession('owner', 'room', generation, 'codex', id, state.value as Record<string, unknown>, expectedModel).generation;
		await rm(f.workspace, { recursive: true });
		expect(await f.driver.executeCapability(reset)).toMatchObject({ status: 'completed', effect: { kind: 'reset' } });
		expect((await stat(f.workspace)).isDirectory()).toBe(true);
		expect((await f.lines()).filter((x) => x.method === 'thread/start').every((x) => x.params.cwd === f.workspace)).toBe(true);
	});
	it('reads every native cursor then applies public pagination without changing catalog version', async () => {
		const f = await fixture();
		const first = await f.discover(), second = await f.discover({ offset: 100 }), last = await f.discover({ offset: 200 });
		expect(first.models).toMatchObject({ total: 205, offset: 0, nextOffset: 100 }); expect(first.models!.items).toHaveLength(100);
		expect(first.models!.items.every((m) => m.connected === false)).toBe(true); // No native connection-status signal.
		expect(second.models).toMatchObject({ total: 205, offset: 100, nextOffset: 200 }); expect(last.models!.items).toHaveLength(5);
		expect(second.version).toBe(first.version); expect(last.version).toBe(first.version);
		const query = await f.discover({ query: 'model-204' }); expect(query.models!.items.map((m) => m.modelId)).toEqual(['model-204']); expect(query.version).toBe(first.version);
		const pages = (await f.lines()).filter((x) => x.method === 'model/list');
		expect(pages.slice(0, 3).map((x) => x.params)).toEqual([{ limit: 100, includeHidden: true }, { limit: 100, includeHidden: true, cursor: '100' }, { limit: 100, includeHidden: true, cursor: '200' }]);
		expect(JSON.stringify(first)).not.toContain(f.skillPath); expect(first.capabilities.find((c) => c.id === 'skill:local-skill')).toMatchObject({ supported: true, executable: true });
	});
	it('uses a fresh channel only for new requests after the native discovery child exits', async () => {
		const f = await fixture('close-first-discovery');
		await expect(f.discover()).rejects.toThrow('CODEX_CHANNEL_CLOSED');
		const afterExit = await f.lines();
		expect(afterExit.map((x) => x.method)).toEqual(['initialize', 'initialized', 'config/read']);
		const [first, next] = await Promise.all([f.discover(), f.discover({ offset: 100 })]);
		expect(first.models).toMatchObject({ total: 205, offset: 0 });
		expect(next.models).toMatchObject({ total: 205, offset: 100 });
		expect(next.version).toBe(first.version);
		await f.driver.disconnect();
		await expect(f.discover()).rejects.toThrow('CODEX_CHANNEL_CLOSED');
		const wire = await f.lines();
		expect(wire.filter((x) => x.method === 'initialize')).toHaveLength(2);
		expect(wire.some((x) => /^(thread|turn)\//.test(x.method))).toBe(false);
	});
	it('round-trips an opaque native cursor longer than public model identifiers without truncating inventory', async () => {
		const f = await fixture('long-cursor'), catalog = await f.discover();
		expect(catalog.models!.total).toBe(205);
		expect((await f.lines()).filter((x) => x.method === 'model/list').map((x) => x.params.cursor)).toEqual([undefined, `opaque:${'x'.repeat(300)}`, '200']);
	});
	it('binds catalog version to native skill path and namespace without exposing them', async () => {
		const f = await fixture(), first = await f.discover();
		const data = JSON.parse(await readFile(f.inventory, 'utf8')); data[0].path = join(f.home, 'other-private-path'); data[0].scope = 'repo';
		await writeFile(f.inventory, JSON.stringify(data)); const next = await f.discover(); expect(next.version).not.toBe(first.version); expect(JSON.stringify(next)).not.toContain(data[0].path);
		data.push({ ...data[0], path: f.skillPath, scope: 'user' }); await writeFile(f.inventory, JSON.stringify(data));
		expect((await f.discover()).capabilities.find((c) => c.id === 'skill:local-skill')).toMatchObject({ supported: false, executable: false, reason: 'native_skill_namespace_ambiguous' });
		data.pop(); data[0].enabled = false; await writeFile(f.inventory, JSON.stringify(data));
		expect((await f.discover()).capabilities.find((c) => c.id === 'skill:local-skill')).toMatchObject({ supported: false, executable: false, reason: 'native_skill_disabled' });
	});
	it('rejects untrusted UI cwd/path before native discovery or model mutation', async () => {
		const f = await fixture(); await expect(f.discover({ path: f.skillPath })).rejects.toThrow('invalid_parameters'); expect(await f.lines()).toEqual([]);
		const request = await f.invoke('bad-path', { providerId: 'openai', modelId: 'model-204', cwd: f.home });
		expect(await f.driver.executeCapability(request)).toMatchObject({ status: 'failed', error: 'invalid_parameters' }); expect((await f.lines()).some((x) => x.method === 'thread/start')).toBe(false);
	});
	for (const [mode, error] of [['scan-error', 'CODEX_NATIVE_SKILLS_ERRORS'], ['wrong-cwd', 'CODEX_NATIVE_DISCOVERY_UNVERIFIED'], ['cursor-loop', 'CODEX_NATIVE_DISCOVERY_CURSOR_REPEATED']]) {
		it(`fails closed for ${mode}`, async () => { const f = await fixture(mode); await expect(f.discover()).rejects.toThrow(error); });
	}
	it('does not invent a provider when native config leaves it unresolved', async () => {
		const f = await fixture('provider-null'), catalog = await f.discover(); expect(catalog.models!.items).toEqual([]);
		expect(catalog.capabilities.find((c) => c.id === 'model.set')).toMatchObject({ supported: false, executable: false, reason: 'native_provider_unverified' });
		expect(await f.driver.executeCapability(await f.invoke('unresolved'))).toMatchObject({ status: 'unsupported', error: 'native_provider_unverified' });
		expect((await f.lines()).some((x) => x.method === 'thread/start' || x.method === 'thread/settings/update')).toBe(false);
	});
	it('uses real settings control and the next native turn, reporting same-value ACK as accepted too', async () => {
		const f = await fixture(), request = await f.invoke('set-1');
		expect(await f.driver.executeCapability(request)).toMatchObject({ status: 'completed', phase: 'outcome', effect: { kind: 'model', modelId: 'model-204', effective: 'next_request' } });
		expect(await f.chat()).toContainEqual({ type: 'thinking', text: 'model-204' });
		const same = await f.invoke('same-value'); const accepted = await f.driver.executeCapability(same); expect(accepted.status).toBe('completed'); expect(JSON.stringify(accepted)).not.toContain('changed');
		const controls = (await f.lines()).filter((x) => x.method === 'thread/settings/update');
		const threadId = controls[0].params.threadId; expect(typeof threadId).toBe('string');
		expect(controls.map((x) => [x.id, x.params])).toEqual([['set-1', { threadId, model: 'model-204' }], ['same-value', { threadId, model: 'model-204' }]]);
		expect((await f.lines()).filter((x) => ['thread/fork', 'thread/rollback', 'turn/interrupt'].includes(x.method))).toEqual([]);
	});
	it('preserves the selected model through reset and the next native request instead of the configured default', async () => {
		const f = await fixture(); expect((await f.driver.executeCapability(await f.invoke('select-before-reset'))).status).toBe('completed');
		const reset = { ...await f.invoke('reset-with-model', {}), capabilityId: 'session.reset' }, generation = reset.execution!.conversation.generation;
		reset.execution!.replaceSession = async (id, state, expectedModel) => f.store.replaceNativeSession('owner', 'room', generation, 'codex', id, state.value as Record<string, unknown>, expectedModel).generation;
		expect((await f.driver.executeCapability(reset)).status).toBe('completed');
		expect(await f.chat()).toContainEqual({ type: 'thinking', text: 'model-204' });
		expect(f.store.getOrCreate('owner', 'room', 'codex').selectedModel).toEqual({ providerID: 'openai', modelID: 'model-204' });
		expect((await f.lines()).filter((x) => x.method === 'thread/start').at(-1).params.model).toBe('model-204');
	});
	it('preserves the selected model on a fresh-driver resume instead of explicitly restoring the configured default', async () => {
		const f = await fixture(); expect((await f.driver.executeCapability(await f.invoke('select-before-restart'))).status).toBe('completed');
		const threadId = f.store.getOrCreate('owner', 'room', 'codex').nativeState.codex.threadId;
		await f.restart(); expect(await f.chat()).toContainEqual({ type: 'thinking', text: 'model-204' });
		expect((await f.lines()).find((x) => x.method === 'thread/resume').params).toMatchObject({ threadId, model: 'model-204' });
		expect(f.store.getOrCreate('owner', 'room', 'codex').selectedModel).toEqual({ providerID: 'openai', modelID: 'model-204' });
	});
	it('leaves native sandbox permissions to app-server on model thread start and resume', async () => {
		const f = await fixture();
		expect((await f.driver.executeCapability(await f.invoke('select-with-native-sandbox'))).status).toBe('completed');
		await f.restart();
		expect(await f.chat()).toContainEqual({ type: 'thinking', text: 'model-204' });
		const opens = (await f.lines()).filter((x) => x.method === 'thread/start' || x.method === 'thread/resume');
		expect(opens.map((x) => x.method)).toEqual(['thread/start', 'thread/resume']);
		for (const { params } of opens) {
			expect(params).toMatchObject({ cwd: f.workspace, approvalPolicy: 'never' });
			expect(params).not.toHaveProperty('sandbox');
			expect(params).not.toHaveProperty('permissions');
			expect(params).not.toHaveProperty('config');
		}
	});
	it('refuses a persisted selected provider absent from the actual config before start or resume', async () => {
		const f = await fixture(); f.store.getOrCreate('owner', 'room', 'codex');
		f.store.selectModel('owner', 'room', 1, { providerID: 'other', modelID: 'model-204' });
		expect(await f.chat()).toContainEqual({ type: 'error', message: expect.stringContaining('CODEX_NATIVE_SELECTED_MODEL_PROVIDER_UNVERIFIED') });
		expect((await f.lines()).filter((x) => ['thread/start', 'thread/resume', 'turn/start'].includes(x.method))).toEqual([]);
	});
	it('checks the bound thread native provider before a selected-model resume without changing it', async () => {
		const f = await fixture(); expect((await f.driver.executeCapability(await f.invoke('select-bound-provider'))).status).toBe('completed');
		await f.restart(); const states = JSON.parse(await readFile(f.nativeState, 'utf8'));
		for (const state of Object.values(states) as Array<{ modelProvider: string }>) state.modelProvider = 'other';
		await writeFile(f.nativeState, JSON.stringify(states));
		expect(await f.chat()).toContainEqual({ type: 'error', message: expect.stringContaining('CODEX_NATIVE_SELECTED_MODEL_PROVIDER_UNVERIFIED') });
		expect((await f.lines()).filter((x) => x.method === 'thread/resume' || x.method === 'turn/start')).toEqual([]);
	});
	it('fences reset CAS when another model selection commits first, preserving created evidence and the old native lifetime', async () => {
		const f = await fixture('race'); await f.driver.executeCapability(await f.invoke('seed-A', { providerId: 'openai', modelId: 'model-000' }));
		const oldThread = f.store.getOrCreate('owner', 'room', 'codex').nativeState.codex.threadId;
		const old = f.chat(); cleanup.push(async () => { await writeFile(join(f.home, 'old.done'), ''); await old; });
		await vi.waitFor(async () => expect((await f.lines()).some((x) => x.method === 'turn/start')).toBe(true), { timeout: 10_000 });
		const request = await f.reset('race-reset'), pending = f.driver.executeCapability(request);
		cleanup.push(async () => { await writeFile(join(f.home, 'reset.release'), ''); await pending; });
		await vi.waitFor(async () => expect((await f.lines()).some((x) => x.id === 'race-reset')).toBe(true), { timeout: 10_000 });
		expect((await f.driver.executeCapability(await f.invoke('select-B-first'))).status).toBe('completed');
		await writeFile(join(f.home, 'reset.release'), ''); const result = await pending;
		expect(result.status).toBe('unknown');
		const record = f.store.getOrCreate('owner', 'room', 'codex');
		expect(record.generation).toBe(1); expect(record.selectedModel?.modelID).toBe('model-204'); expect(record.nativeState.codex.threadId).toBe(oldThread);
		const recovery = record.controls!.find((c) => c.requestId === 'race-reset')!.recovery!.value as { createdThreadId: string };
		expect(recovery.createdThreadId).not.toBe(oldThread);
		expect(JSON.parse(await readFile(f.nativeState, 'utf8'))[recovery.createdThreadId].model).toBe('model-000');
		await expect(f.channels[1].request('thread/read', { threadId: oldThread, includeTurns: false })).resolves.toMatchObject({ thread: { id: oldThread } });
		const count = (await f.lines()).length;
		expect(await f.driver.executeCapability({ ...request, execution: undefined, recovery: { generation: 1, receipt: result } })).toEqual(result);
		expect(await f.lines()).toHaveLength(count);
		await writeFile(join(f.home, 'old.done'), ''); await old;
		expect(await f.chat()).toContainEqual({ type: 'thinking', text: 'model-204' });
		expect((await f.lines()).filter((x) => x.method === 'turn/interrupt')).toEqual([]);
	});
	it('keeps the CAS-selected new channel when reset wins before the old model commit, retaining active old work until its terminal', async () => {
		const f = await fixture('race'); await f.driver.executeCapability(await f.invoke('seed-A', { providerId: 'openai', modelId: 'model-000' }));
		const oldThread = f.store.getOrCreate('owner', 'room', 'codex').nativeState.codex.threadId;
		const old = f.chat(); cleanup.push(async () => { await writeFile(join(f.home, 'old.done'), ''); await old; });
		await vi.waitFor(async () => expect((await f.lines()).some((x) => x.method === 'turn/start')).toBe(true), { timeout: 10_000 });
		const resetPending = f.driver.executeCapability(await f.reset('race-reset'));
		cleanup.push(async () => { await writeFile(join(f.home, 'reset.release'), ''); await resetPending; });
		await vi.waitFor(async () => expect((await f.lines()).some((x) => x.id === 'race-reset')).toBe(true), { timeout: 10_000 });
		const modelRequest = await f.invoke('race-model'), modelPending = f.driver.executeCapability(modelRequest);
		cleanup.push(async () => { await writeFile(join(f.home, 'model.release'), ''); await modelPending; });
		await vi.waitFor(async () => expect((await f.lines()).some((x) => x.id === 'race-model')).toBe(true), { timeout: 10_000 });
		await writeFile(join(f.home, 'reset.release'), ''); expect((await resetPending).status).toBe('completed');
		await writeFile(join(f.home, 'model.release'), ''); const modelResult = await modelPending; expect(modelResult.status).toBe('unknown');
		const count = (await f.lines()).length;
		expect(await f.driver.executeCapability({ ...modelRequest, execution: undefined, recovery: { generation: 1, receipt: modelResult } })).toEqual(modelResult);
		expect(await f.lines()).toHaveLength(count);
		const record = f.store.getOrCreate('owner', 'room', 'codex'), newThread = record.nativeState.codex.threadId;
		expect(record.generation).toBe(2); expect(record.selectedModel?.modelID).toBe('model-000'); expect(newThread).not.toBe(oldThread);
		await expect(f.channels[1].request('thread/read', { threadId: oldThread, includeTurns: false })).resolves.toMatchObject({ thread: { id: oldThread } });
		await expect(f.channels[2].request('thread/read', { threadId: newThread, includeTurns: false })).resolves.toMatchObject({ thread: { id: newThread } });
		await writeFile(join(f.home, 'old.done'), ''); await old;
		await expect(f.channels[1].request('thread/read', { threadId: oldThread, includeTurns: false })).rejects.toThrow('CODEX_CHANNEL_CLOSED');
		await expect(f.channels[2].request('thread/read', { threadId: newThread, includeTurns: false })).resolves.toMatchObject({ thread: { id: newThread } });
		expect(await f.chat()).toContainEqual({ type: 'thinking', text: 'model-000' });
		expect((await f.lines()).filter((x) => x.method === 'turn/interrupt')).toEqual([]);
	});
	it('rejects a changed native catalog before creating a model-control thread', async () => {
		const f = await fixture(), request = await f.invoke('stale');
		const data = JSON.parse(await readFile(f.inventory, 'utf8')); data[0].path = join(f.home, 'changed-path'); await writeFile(f.inventory, JSON.stringify(data));
		expect(await f.driver.executeCapability(request)).toMatchObject({ status: 'failed', error: 'catalog_stale' });
		expect((await f.lines()).some((x) => x.method === 'thread/start' || x.method === 'thread/settings/update')).toBe(false);
	});
	it('keeps a native ACK followed by a core commit failure unknown, without repeating the setting', async () => {
		const f = await fixture(), request = await f.invoke('commit-failed');
		request.execution!.selectModel = async () => { throw new Error('test disk commit rejected'); };
		const result = await f.driver.executeCapability(request); expect(result.status).toBe('unknown');
		const count = (await f.lines()).length;
		expect(await f.driver.executeCapability({ ...request, execution: undefined, recovery: { generation: 1, receipt: result } })).toEqual(result);
		expect(await f.lines()).toHaveLength(count); expect((await f.lines()).filter((x) => x.method === 'thread/settings/update')).toHaveLength(1);
	});
	it('reports retired model-channel cleanup unknown without closing the CAS-selected new thread', async () => {
		const f = await fixture(), request = await f.invoke('retired-cleanup');
		let resetResult: Awaited<ReturnType<CodexNativeDriver['executeCapability']>> | undefined;
		request.execution!.selectModel = async () => {
			const reset = { ...await f.invoke('reset-during-control', {}), capabilityId: 'session.reset' };
			const generation = reset.execution!.conversation.generation;
			reset.execution!.replaceSession = async (id, state, expectedModel) => f.store.replaceNativeSession('owner', 'room', generation, 'codex', id, state.value as Record<string, unknown>, expectedModel).generation;
			resetResult = await f.driver.executeCapability(reset);
			vi.spyOn(f.grants[0], 'dispose').mockRejectedValueOnce(new Error('test retired cleanup IO failure'));
		};
		const result = await f.driver.executeCapability(request);
		expect(resetResult).toMatchObject({ status: 'completed', effect: { kind: 'reset' } });
		expect(result).toMatchObject({ status: 'unknown', error: 'CODEX_MODEL_CLEANUP_UNCONFIRMED' });
		await expect(f.channels[1].request('thread/read', {})).rejects.toThrow('CODEX_CHANNEL_CLOSED');
		const selectedThread = f.store.getOrCreate('owner', 'room', 'codex').nativeState.codex.threadId;
		await expect(f.channels[2].request('thread/read', { threadId: selectedThread, includeTurns: false })).resolves.toMatchObject({ thread: { id: selectedThread } });
		expect((await f.lines()).filter((x) => x.method === 'turn/interrupt')).toEqual([]);
	});
	it('refuses a native thread provider mismatch without settings mutation', async () => {
		const f = await fixture('provider-mismatch'); expect(await f.driver.executeCapability(await f.invoke('mismatch'))).toMatchObject({ status: 'failed', error: 'native_provider_mismatch' });
		expect((await f.lines()).some((x) => x.method === 'thread/settings/update')).toBe(false);
	});
	for (const mode of ['drop-settings', 'error-settings', 'malformed-settings']) {
		it(`keeps ${mode} unknown and read-only on recovery without resending`, async () => {
			const f = await fixture(mode), request = await f.invoke('unknown'); const result = await f.driver.executeCapability(request);
			expect(result).toMatchObject({ status: 'unknown', error: 'native_model_outcome_unconfirmed' }); const count = (await f.lines()).length;
			expect(await f.driver.executeCapability({ ...request, execution: undefined, recovery: { generation: 1, receipt: result } })).toEqual(result);
			expect(await f.lines()).toHaveLength(count); expect((await f.lines()).filter((x) => x.method === 'thread/settings/update')).toHaveLength(1);
		});
	}
});
