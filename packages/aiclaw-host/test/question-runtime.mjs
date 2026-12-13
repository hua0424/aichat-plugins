import { appendFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { defineRuntime } from '@botiverse/oar';
import { createSessionKernel, sealSession } from '@botiverse/oar/kernel';

export const questionMode = new URL(import.meta.url).searchParams.get('mode') ?? 'same_run';

export const runtime = defineRuntime({
  id: 'question-fixture',
  async installation() { return { kind: 'available', via: 'bundled' }; },
  async session(_installation, options, context) {
    if (options.nativePermissions)
      throw Error('bad control mode');
    const kernel = createSessionKernel(options.resume);
    kernel.opened(context);
    const log = (event, extra) => appendFileSync(join(options.cwd, 'oar.jsonl'),
      JSON.stringify({ event, nativeRef: kernel.sessionId, pid: process.pid, at: Date.now(), ...extra }) + '\n');
    log('open', { target: options.resume ? 'resume' : 'create' });
    let pending;
    return sealSession({
      id: kernel.sessionId,
      capabilities: { queue: { durable: false }, attribution: 'attributed' },
      prompt(input, opts) {
        const at = { spanId: opts.inputId };
        const frame = (type, events) => kernel.frame({ type, native: {}, events }, at);
        const turn = { at, input, resolve: () => end('aborted') };
        const end = async kind => {
          if (pending !== turn) return;
          pending = undefined;
          while (existsSync(join(options.cwd, 'hold-end'))) await delay(10);
          log('turn_ended', { ...at, kind });
          frame('end', [{ kind: 'turn_ended', inputId: opts.inputId, outcome: { kind } }]);
        };
        const complete = text => {
          frame('text', [{ kind: 'text_delta', text }]);
          end('completed');
        };
        return kernel.control({ kind: 'prompt', input, ...opts }, () => {
          pending = turn;
          log('prompt', at);
          setImmediate(async () => {
            if (pending !== turn) return;
            if (input === 'quiet') {
              while (existsSync(join(options.cwd, 'hold-end'))) await delay(50);
              return complete('natural');
            }
            if (input === 'finish-next-tick') return complete('natural');
            if (input === 'native-tree') await (await import('./tree.mjs')).tree(options.cwd);
            if (input === 'orphan') return (await import('./orphan.mjs')).leaveWorker(options.cwd);
            if (input === 'silent') return end('completed');
            if (input === 'running') return;
            if (input === 'plain') return complete('去哪里？');
            if (input === 'next') {
              frame('aiclaw/next-message.v1', []);
              return complete('请选择路线。');
            }
            if (input === 'coast') return complete('海岸行程');
            if (questionMode === 'same_run' && options.userQuestions !== 'host') return end('failed');
            for (let i = 0; i < (input === 'burst' ? 30 : 1); i++) {
              frame('start', [{ kind: 'tool_call_started', callId: String(i), tool: 'plan', input: {} }]);
              appendFileSync(join(options.cwd, 'plan.txt'), '路线查询\n');
              log('tool');
              frame('finish', [{ kind: 'tool_call_ended', callId: String(i), result: 'ok', content: [] }]);
            }
            // Synthetic record shapes consumed by OAR's public question readers.
            const choices = [{ label: '园林' }, { label: '海岸' }];
            const request = input === 'approval' ? { type: 'approval', native: {} } :
              input === 'multi' ? { type: 'can_use_tool', native: { request: { tool_name: 'AskUserQuestion',
                input: { questions: [{ question: '选择哪些路线？', options: choices, multiSelect: true }] } } } } :
                { type: 'item/tool/requestUserInput', native: { questions: [
                  { id: 'route', question: '路线', options: choices, isSecret: input === 'secret', isOther: input === 'other' },
                ] } };
            const issue = scope => kernel.request('toApp', { kind: 'native', ...request }, scope);
            issue({ spanId: 'unrelated', agentPath: ['child'] });
            if (input !== 'approval') issue({ spanId: 'unrelated' });
            const answer = Promise.withResolvers();
            const id = randomUUID();
            Object.assign(turn, { id, resolve: answer.resolve });
            log('ask', { requestId: id, ...at });
            // Observers may synchronously abort as soon as the request is issued.
            issue({ ...at, id });
            const watch = setInterval(() => {
              if (!existsSync(join(options.cwd, 'interrupt'))) return;
              if (input === 'lost') process.exit(1);
              frame('withdraw', [{ kind: 'app_request_cancelled', requestId: id }]);
              answer.resolve(null);
            }, 25);
            const result = await answer.promise;
            clearInterval(watch);
            if (pending !== turn) return;
            if (!result) return end('aborted');
            log('consumed', { requestId: id, ...at });
            const text = result[input === 'multi' ? '选择哪些路线？' : 'route'].selected?.[0] === '园林' ? '园林行程' : '海岸行程';
            complete(input === 'long' ? text.padEnd(262145, '.') : text);
          });
          return { kind: 'accepted' };
        }, at);
      },
      async answerQuestion(id, answer) {
        if (id !== pending?.id) throw Error('wrong request');
        const { at, input, resolve } = pending;
        log('write', { requestId: id, ...at });
        if (input === 'write-lost') process.exit(1);
        if (input === 'uncertain') throw Error('unknown write');
        const response = kernel.respond(id, { kind: 'answered', native: {} }, at);
        delete pending.id;
        resolve(answer.answers);
        return { kind: 'answered', requestId: id, response, seq: response.seq };
      },
      abort() {
        return kernel.control({ kind: 'abort' }, () => {
          if (pending && !pending.cancelled) {
            pending.cancelled = true;
            log('cancel', pending.at);
            if (pending.input !== 'slow-cancel') pending.resolve(null);
          }
          return { kind: 'accepted' };
        });
      },
      rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
      records: () => kernel.records(),
      graph: () => kernel.graph(),
      dispose: () => kernel.dispose(async () => { kernel.processExited(0); log('close'); }),
    });
  },
}, { execution: 'in_process' });
