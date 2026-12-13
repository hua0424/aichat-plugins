// A standalone SPI package for the mock. Only Node built-ins are required.
import { appendFileSync, existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const modes = ['same_run', 'next_message', 'unverified'];
const frameworks = modes.map(questionMode => ({ id: questionMode, questionMode,
  capabilities: ['resume', 'tools', ...(questionMode === 'same_run' ? ['questions'] : [])] }));
const options = [{ value: '1', label: '园林' }, { value: '2', label: '海岸' }];
const choice = { id: 'route', text: '路线', multiple: false, freeText: false, secret: false, options };

export const adapter = {
  spiVersion: 1, id: 'example.questions', frameworks,
  async probe(config) {
    if (config.model === 'native-timeout') await (await import('./tree.mjs')).tree(config.cwd);
    const framework = frameworks.find(item => item.id === config.address.frameworkId);
    if (!framework || config.permission !== 'full') return { ok: false };
    return { ok: true, installationId: 'local', nativeVersion: '1', ...framework };
  },
  async open(config, ready, target) {
    const nativeRef = target.nativeRef ?? randomUUID();
    const log = (event, extra) => appendFileSync(join(config.cwd, 'direct.jsonl'),
      JSON.stringify({ event, nativeRef, pid: process.pid, at: Date.now(), ...extra }) + '\n');
    log('open', { target: target.kind });
    let waiting;
    return {
      nativeRef, capabilities: ready.capabilities, questionMode: ready.questionMode,
      async run(key, input, emit) {
        const evidence = { ref: JSON.stringify([key.executionId, key.attempt]) };
        const scenario = input.text;
        if (scenario === 'quiet') {
          log('prompt', { key });
          while (existsSync(join(config.cwd, 'hold-end'))) await delay(50);
          return { kind: 'completed', text: 'natural', evidence };
        }
        let seq = 0;
        const publish = event => emit({ seq: ++seq, ...event });
        if (scenario === 'running' || scenario === 'finish-next-tick') {
          const turn = Promise.withResolvers();
          const current = waiting = { key, scenario, resolve: turn.resolve };
          log('prompt', { key });
          if (scenario === 'finish-next-tick') setImmediate(() => {
            if (waiting === current) current.resolve('natural');
          });
          const text = await turn.promise;
          if (waiting === current) waiting = undefined;
          while (existsSync(join(config.cwd, 'hold-end'))) await delay(10);
          const kind = text ? 'completed' : 'aborted';
          log('turn_ended', { key, kind });
          return text ? { kind, text, evidence } : { kind, evidence };
        }
        log('prompt', { key });
        if (scenario === 'native-tree') await (await import('./tree.mjs')).tree(config.cwd);
        if (scenario === 'orphan') {
          (await import('./orphan.mjs')).leaveWorker(config.cwd);
          await new Promise(() => {});
        }
        if (scenario === 'silent') return { kind: 'no_reply', evidence };
        if (scenario === 'plain') return { kind: 'completed', text: '去哪里？', evidence };
        if (scenario === 'next') return { kind: 'completed', text: '请选择路线。', requiresNewMessage: true, evidence };
        if (scenario === 'coast') return { kind: 'completed', text: '海岸行程', evidence };
        for (let i = 0; i < (scenario === 'burst' ? 30 : 1); i++) {
          publish({ kind: 'tool', callId: String(i), phase: 'start', label: 'plan' });
          appendFileSync(join(config.cwd, 'plan.txt'), '路线查询\n');
          log('tool');
          publish({ kind: 'tool', callId: String(i), phase: 'end', label: 'plan' });
        }
        const questions = scenario === 'form' ? [choice,
          { ...choice, id: 'multi', multiple: true },
          { ...choice, id: 'other', freeText: true },
          { id: 'notes', text: '说明', multiple: false, freeText: true, secret: false },
          { ...choice, id: 'optional', optional: true }] : [{ ...choice, secret: scenario === 'secret' }];
        const requestId = randomUUID();
        const answer = Promise.withResolvers();
        waiting = { key, requestId, scenario, resolve: answer.resolve };
        log('ask', { requestId, key });
        if (scenario === 'approval') publish({ kind: 'approval' });
        else {
          const event = { kind: 'question', requestId, questions, timeoutMs: scenario === 'expire' ? 800 : 60000 };
          publish(event);
          publish(event);
        }
        const watch = setInterval(() => {
          if (!existsSync(join(config.cwd, 'interrupt'))) return;
          if (scenario === 'lost') process.exit(1);
          publish({ kind: 'question_closed', requestId });
          waiting = undefined;
          answer.resolve(null);
        }, 25);
        const result = await answer.promise;
        clearInterval(watch);
        if (!result) return { kind: 'aborted', evidence };
        log('consumed', { key, requestId });
        const text = result.route.selected[0] === '1' ? '园林行程' : '海岸行程';
        log('turn_ended', { key, kind: 'completed' });
        return { kind: 'completed', text: scenario === 'long' ? text.padEnd(262145, '.') : text, evidence };
      },
      async answer(key, requestId, answer) {
        if (!waiting || waiting.key !== key || waiting.requestId !== requestId) return 'rejected';
        log('write', { key, requestId });
        if (waiting.scenario === 'write-lost') process.exit(1);
        if (waiting.scenario === 'uncertain') throw Error('write status unknown');
        waiting.resolve(answer.values);
        waiting = undefined;
        return 'written';
      },
      async cancel(key) {
        if (waiting?.key !== key) return 'not_active';
        log('cancel', { key });
        if (waiting.scenario === 'slow-cancel') return 'requested';
        waiting.resolve(null);
        waiting = undefined;
        return 'requested';
      },
      async close() { log('close'); },
    };
  },
};
