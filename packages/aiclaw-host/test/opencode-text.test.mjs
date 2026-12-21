import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { cancel } from '../examples/run-cancel.mjs';
import { waitFor, world } from './host-fixture.mjs';

const linux = process.platform === 'linux' ? test : test.skip;
async function setup(t) {
  const w = await world(t, undefined, { questions: true });
  const source = readFileSync(new URL('./native-protocol.mjs', import.meta.url), 'utf8');
  writeFileSync(join(w.root, 'opencode'), '#!' + process.execPath + '\n' + source, { mode: 0o700 });
  writeFileSync(join(w.root, 'text-only'), '');
  mkdirSync(join(w.root, '.config/opencode'), { recursive: true });
  const key = join(w.root, '.config/opencode/fixture.key');
  writeFileSync(key, crypto.randomUUID(), { mode: 0o600 });
  writeFileSync(join(w.root, '.config/opencode/opencode.json'), JSON.stringify({
    provider: { fixture: { npm: '@ai-sdk/openai-compatible', options: {
      baseURL: 'http://127.0.0.1:1/v1', apiKey: '{file:' + key + '}' }, models: { model: {} } } },
    agent: { build: { permission: { '*': 'allow' } } },
  }));
  const settings = { aiclawV2: w.base({ adapterId: 'aiclaw.oar', frameworkId: 'opencode', model: 'fixture/model' }) };
  delete settings.aiclawV2.agent.permission;
  settings.aiclawV2.mockQuestions = true;
  settings.aiclawV2.mockRunCancel = true;
  w.config(w.configPath, settings);
  return { w, settings };
}

linux('OpenCode requires both explicit local IDs and an absent grant', async t => {
  const { w, settings } = await setup(t);
  const doctor = async () => (await w.launch(['doctor']).done)[0];
  assert.equal(await doctor(), 0);
  for (const delta of [{ permission: null }, { permission: 'full' }, { permission: 'text' },
    { adapterId: undefined }, { frameworkId: 'codex' }, { model: 'model' }]) {
    w.config(w.configPath, { agentDefaults: { opencode: settings.aiclawV2.agent },
      aiclawV2: { ...settings.aiclawV2, agent: { ...settings.aiclawV2.agent, ...delta } } });
    assert.equal(await doctor(), 1);
  }
  w.config(w.configPath, { aiclawV2: { ...settings.aiclawV2, oarRuntimes: ['never-load'] } });
  assert.equal(await doctor(), 1);
  assert.equal(w.events('native', 'start').length, 0);
});

linux('OpenCode isolated text only publishes end_turn, never truncated or refused partial text', async t => {
  const { w } = await setup(t);
  await w.start().ready();
  for (const text of ['max_tokens', 'refusal', 'end_turn']) {
    const run = w.mock.trigger({ deliveryId: text, text, roomId: text });
    await w.waitDelivery(text, d => d.outbox?.status === 'confirmed');
    if (text === 'end_turn') assert.equal(run.final.text, 'final answer');
    else assert.equal(run.final.failureCode, 'ADAPTER_FAILED');
  }
  assert.equal(w.mock.counters.replies, 1);
  assert.equal(w.events('native', 'prompt').length, 3);
  assert.ok(w.events('native', 'start').every(e => e.clean && e.textOnly));
});

linux('OpenCode native login selects only its own provider, ignores endpoint overrides and keeps keys out of env', async t => {
  const { w, settings } = await setup(t);
  const dir = join(w.root, '.local/share/opencode');
  mkdirSync(dir, { recursive: true });
  const auth = join(dir, 'auth.json');
  const provider = 'opencode-go';
  const credential = { type: 'api', key: crypto.randomUUID() };
  writeFileSync(auth, JSON.stringify({ [provider]: credential }), { mode: 0o600 });
  const doctor = async () => (await w.launch(['doctor']).done)[0];
  assert.equal(await doctor(), 1); // a custom endpoint must never borrow native login
  settings.aiclawV2.agent.model = provider + '/deepseek-v4.1-flash';
  w.config(w.configPath, settings);
  assert.equal(await doctor(), 0);
  await w.start().ready();
  const run = w.mock.trigger({ deliveryId: 'auth', text: 'end_turn' });
  await w.waitDelivery('auth', d => d.outbox?.status === 'confirmed');
  assert.equal(run.final.text, 'final answer');
  assert.equal(w.events('native', 'start')[0].nativeLogin, true);
  assert.ok(!JSON.stringify(w.ledger()).includes(credential.key));
  writeFileSync(auth, JSON.stringify({ [provider]: credential, extra: credential }));
  assert.equal(await doctor(), 1);
});

linux('OpenCode holds uncertain runs without publishing partial text or replaying a prompt', async t => {
  const { w } = await setup(t);
  await w.start().ready();
  for (const text of ['lost', 'max_turn_requests', 'unrecognized']) {
    const run = w.mock.trigger({ deliveryId: text, roomId: text, text });
    await w.waitDelivery(text, d => d.phase === 'recovering');
    w.mock.trigger({ deliveryId: text });
    await w.waitDelivery(text, d => d.phase === 'recovering' && d.copies === 2);
    assert.equal(run.final, undefined);
  }
  assert.equal(w.events('native', 'prompt').length, 3);
  assert.equal(w.mock.counters.resultPosts, 0);
});

linux('OpenCode skips commands and requires native cancellation after start', async t => {
  const { w } = await setup(t);
  await w.start().ready();
  const command = w.mock.trigger({ deliveryId: 'command', text: '  /compact' });
  await w.waitDelivery('command', d => d.outbox?.status === 'confirmed');
  assert.equal(command.final.failureCode, 'ADAPTER_FAILED');
  assert.equal(w.events('native', 'prompt').length, 0);
  const held = w.mock.trigger({ deliveryId: 'held', roomId: 'second', text: 'hold' });
  await waitFor(() => w.events('native', 'prompt').length, 'OpenCode prompt');
  assert.equal((await cancel(w.mock.origin, held.runId, w.mock.interactions.reader(held))).status, 202);
  await w.waitDelivery('held', d => d.outbox?.status === 'confirmed');
  assert.equal(held.final.pointer.state, 'CANCELLED');
  assert.equal(w.events('native', 'interrupt')[0].matched, true);
  assert.equal(w.mock.counters.replies, 0);
});
