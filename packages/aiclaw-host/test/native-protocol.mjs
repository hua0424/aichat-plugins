// Copied to a private PATH as "codex" or "opencode". Only stdin/stdout, no tools or providers.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';

const textMode = existsSync(join(process.env.PATH, 'text-only'));
const root = textMode ? process.env.PATH : process.env.HOME;
if (process.env.PATH !== root) throw Error('Expected private fixture PATH');
const codex = basename(process.argv[1]) === 'codex';
const args = process.argv.slice(2);
const audit = (event, fields) => appendFileSync(join(root, 'native.jsonl'),
  JSON.stringify({ event, pid: process.pid, ...fields }) + '\n');
const clean = !process.send && !['HOST_SYNTHETIC_SECRET', 'OPENAI_API_KEY', 'AICHAT_HOME', 'NODE_OPTIONS']
  .some(name => name in process.env);
const version = existsSync(join(root, 'old')) ? '0.106.0' : '0.172.0';
if (args.includes('--help')) {
  audit('help', { clean });
  console.log(codex ? 'Usage: codex app-server' : 'opencode acp');
  process.exit(0);
}
if (args.includes('--version')) {
  audit('version', { clean });
  console.log(codex ? 'codex-cli ' + version : textMode ? '1.19.6' : '1.18.30');
  process.exit(0);
}
if (args[0] !== (codex ? 'app-server' : 'acp')) process.exit(2);
const policy = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? '{}');
const login = join(process.env.HOME, '.local/share/opencode/auth.json');
const nativeLogin = textMode && existsSync(login) && !policy.provider &&
  !JSON.stringify(process.env).includes(JSON.parse(readFileSync(login))['opencode-go'].key);
audit('start', { clean, nativeLogin, textOnly: textMode && process.env.HOME !== root &&
  process.env.OPENCODE_DISABLE_PROJECT_CONFIG === '1' && policy.permission['*'] === 'deny' &&
  policy.agent.build.permission['*'] === 'deny' && policy.agent.title.disable && policy.agent.summary.disable,
  cwd: process.cwd() === root, full: args.includes('sandbox_mode="danger-full-access"'),
  questions: args.includes('features.default_mode_request_user_input=true') });

const send = data => console.log(JSON.stringify({ jsonrpc: '2.0', ...data }));
const sessionId = 'synthetic-thread';
const turnId = 'synthetic-turn-' + process.pid;
process.on('exit', code => audit('exit', { code }));
const frame = (method, params) => send({ method, params: { threadId: sessionId, turnId, ...params } });
const delta = (delta, fields) => frame('item/agentMessage/delta', { itemId: 'message', delta, ...fields });
const finish = status => frame('turn/completed', { turn: { id: turnId, status } });
const tool = { type: 'commandExecution', id: 'PRIVATE-tool', command: 'PRIVATE-argument', status: 'completed' };
const question = { id: 'PRIVATE:route', header: '路线', question: '走哪条路？',
  options: [{ label: '园林' }, { label: '海岸' }] };
let twice = false;
function ask(id, fields) {
  audit('ask', { id });
  send({ id, method: 'item/tool/requestUserInput',
    params: { threadId: sessionId, turnId, itemId: 'item-' + id, questions: [question], ...fields } });
}
function appServer({ id, method, params, result }) {
  const reply = result => send({ id, result });
  if (method === 'initialize') return reply({ userAgent: 'codex-cli/' + version });
  if (method === 'initialized') return;
  if (method === 'thread/start' || method === 'thread/resume') {
    const { cwd, threadId, model, baseInstructions, approvalPolicy, sandbox } = params;
    audit(method, { cwd: cwd === root, threadId, model, baseInstructions, approvalPolicy, sandbox });
    return reply({ thread: { id: sessionId }, model });
  }
  if (method === 'turn/interrupt') {
    audit('interrupt', { matched: params.threadId === sessionId && params.turnId === turnId });
    reply({});
    return finish('interrupted');
  }
  if ([898, 899, 900].includes(id)) return audit('foreign-reply');
  if (id === 902) return audit('approval', { declined: result.decision === 'decline' });
  if (id === 901) {
    const answer = result.answers[question.id]?.answers[0];
    audit('answered', { id, valid: ['园林', '海岸'].includes(answer), empty: JSON.stringify(result) === '{"answers":{}}' });
    if (twice) return ask(903);
    if (!answer && version === '0.172.0') ask(901); // replay after the successful decline
    delta(answer ? answer + '行程' : 'declined');
    return finish('completed');
  }
  if (method !== 'turn/start') return audit('unexpected');
  const text = params.input[0].text;
  audit('prompt', { inputId: params.clientUserMessageId, thread: params.threadId === sessionId });
  reply({ turn: { id: turnId, status: 'inProgress' } });
  frame('turn/started', { turn: { id: turnId, status: 'inProgress' } });
  if (text === 'crash') process.exit(7);
  if (text === 'hold') return;
  if (text === 'approval') return send({ id: 902, method: 'item/commandExecution/requestApproval',
    params: { threadId: sessionId, turnId, itemId: 'tool' } });
  frame('rawResponseItem/completed', { item: { type: 'reasoning', content: [{ text: 'PRIVATE-reasoning' }] } });
  frame('item/started', { item: { id: 'note', type: 'agentMessage', phase: 'commentary' } });
  delta('PRIVATE-commentary', { itemId: 'note' });
  delta('PRIVATE-foreign', { turnId: 'other' });
  delta('PRIVATE-child', { threadId: 'child' });
  frame('item/started', { item: tool });
  frame('item/completed', { item: { ...tool, aggregatedOutput: 'PRIVATE-output' } });
  delta('路线');
  if (text === 'ask' || text === 'twice') {
    twice = text === 'twice';
    ask(898, { turnId: undefined });
    ask(899, { threadId: 'other' });
    ask(900, { turnId: 'other' });
    ask(901);
    return;
  }
  if (text === 'failed') return finish('failed');
  if (text === 'polluted' || text === 'polluted-loss') {
    const turn = { id: turnId, status: 'failed' };
    for (const fields of [
      { turn: { ...turn, id: 'other' } }, { turnId: 'other' }, { turnId: null }, { turnId: '' },
      { turn: { status: 'failed' } }, { turn: { id: turnId } }, { turn: { id: turnId, status: 'inProgress' } },
      { threadId: 'other' }, { threadId: undefined },
    ]) frame('turn/completed', { turn, ...fields });
    if (text === 'polluted-loss') return process.stdout.write('', () => process.exit(7));
    delta('继续');
    return frame('turn/completed', { turnId: undefined, turn: { id: turnId, status: 'completed' } });
  }
  if (text === 'foreign-end') {
    frame('turn/completed', { turnId: 'other', turn: { id: 'other', status: 'failed' } });
    delta('继续');
  }
  finish('completed');
}

let prompt;
function acp({ id, method, params, result }) {
  const reply = result => send({ id, result });
  if (method === 'initialize') return reply({ protocolVersion: params.protocolVersion,
    agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } });
  if (method === 'session/list') return reply({ sessions: [{ sessionId, cwd: root }] });
  if (method === 'session/new' || method === 'session/load') {
    audit(method, { cwd: params.cwd === root, sessionId: params.sessionId });
    return reply(method === 'session/new' ? { sessionId } : {});
  }
  if (method === 'session/set_config_option') {
    audit('model', { id: params.configId, value: params.value });
    return reply({ configOptions: [{ id: 'model', name: 'Model', type: 'select',
      currentValue: params.value, options: [{ value: params.value, name: 'Fixture' }] }] });
  }
  if (textMode && method === 'session/cancel') {
    audit('interrupt', { matched: params.sessionId === sessionId });
    return send({ id: prompt.id, result: { stopReason: 'cancelled' } });
  }
  if (method === 'session/prompt') {
    prompt = { id, text: params.prompt[0].text };
    audit('prompt', { thread: params.sessionId === sessionId });
    if (textMode) {
      send({ method: 'session/update', params: { sessionId, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'final answer' } } } });
      if (prompt.text === 'hold') return;
      if (prompt.text === 'lost') return process.stdout.write('', () => process.exit(7));
      if (prompt.text === 'unrecognized') return send({ id, error: { code: -32999, message: 'unexpected' } });
      return reply({ stopReason: prompt.text });
    }
    return send({ id: 800, method: 'session/request_permission', params: { sessionId,
      toolCall: { toolCallId: 'fixture' }, options: [
        { kind: 'allow_once', name: 'Once', optionId: 'once' },
        { kind: 'allow_always', name: 'Always', optionId: 'always' }] } });
  }
  if (id === 800) {
    audit('permission', result.outcome);
    const memory = join(root, sessionId);
    const text = prompt.text === 'ask' ? '走哪条路？' : existsSync(memory) ? prompt.text + '行程' : 'lost';
    writeFileSync(memory, '');
    send({ method: 'session/update', params: { sessionId, update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    return send({ id: prompt.id, result: { stopReason: 'end_turn' } });
  }
  audit('unexpected');
}
for await (const line of createInterface({ input: process.stdin })) (codex ? appServer : acp)(JSON.parse(line));
