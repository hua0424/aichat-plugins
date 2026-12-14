import { randomUUID } from 'node:crypto';
import { defineRuntime } from '@botiverse/oar';
import { createSessionKernel, sealSession } from '@botiverse/oar/kernel';
import { log, script } from './social-script.mjs';

const calls = new Map();
export const questionMode = 'same_run';
export function bindSocial(id, call) {
  calls.set(id, call);
  return () => calls.delete(id);
}

export const runtime = defineRuntime({
  id: 'social-fixture',
  async installation() { return { kind: 'available', via: 'bundled' }; },
  sessionCapabilities() { return { images: true }; },
  async session(_installation, options, context) {
    const kernel = createSessionKernel(options.resume);
    kernel.opened(context);
    let pending, aborted = false;
    return sealSession({
      id: kernel.sessionId,
      capabilities: { queue: { durable: false }, attribution: 'attributed', images: true },
      prompt(input, opts) {
        const at = { spanId: opts.inputId };
        const ask = () => new Promise(resolve => {
          pending = { resolve, id: randomUUID(), at };
          kernel.request('toApp', { kind: 'native', type: 'item/tool/requestUserInput',
            native: { questions: [{ id: 'choice', question: '继续吗', isOther: true }] } }, { ...at, id: pending.id });
        });
        return kernel.control({ kind: 'prompt', input, ...opts }, () => {
          setImmediate(async () => {
            const reply = await script('oar', input, opts.images, opts.inputId, calls.get(kernel.sessionId), ask);
            if (reply?.image) kernel.frame({ type: 'aiclaw/output-image.v1', native: reply.image, events: [] }, at);
            else if (reply) kernel.frame({ type: 'text', native: {}, events: [{ kind: 'text_delta', text: reply.text }] }, at);
            kernel.frame({ type: 'end', native: {}, events: [{ kind: 'turn_ended', inputId: opts.inputId,
              outcome: { kind: aborted ? 'aborted' : 'completed' } }] }, at);
          });
          return { kind: 'accepted' };
        }, at);
      },
      async answerQuestion(id, answer) {
        if (pending.id !== id) throw Error('wrong question');
        const response = kernel.respond(id, { kind: 'answered', native: {} }, pending.at);
        pending.resolve(answer);
        return { kind: 'answered', requestId: id, response, seq: response.seq };
      },
      queue() { throw Error('unexpected queue'); },
      abort() {
        return kernel.control({ kind: 'abort' }, () => {
          log('oar', 'cancel');
          aborted = true;
          pending?.resolve();
          return { kind: 'accepted' };
        });
      },
      rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
      records: () => kernel.records(),
      graph: () => kernel.graph(),
      dispose: () => kernel.dispose(async () => kernel.processExited(0)),
    });
  },
}, { execution: 'in_process' });
