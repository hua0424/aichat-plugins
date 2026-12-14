import { randomUUID } from 'node:crypto';
import { log, script } from './social-script.mjs';

const capabilities = ['images', 'resume', 'questions', 'social'];
const questionMode = 'same_run';
export const adapter = {
  spiVersion: 1, id: 'example.social', frameworks: [{ id: 'social', capabilities, questionMode }],
  async probe() { return { ok: true, nativeVersion: '1', installationId: 'local', capabilities, questionMode }; },
  async open(config, _probe, target) {
    let pending, aborted = false;
    return {
      nativeRef: target.nativeRef ?? randomUUID(), questionMode,
      capabilities: config.model === 'large-model' ? ['resume'] : capabilities,
      async run(key, input, emit, social) {
        let seq = 0;
        const ask = () => new Promise(resolve => {
          pending = { resolve, id: randomUUID() };
          emit({ kind: 'question', seq: ++seq, requestId: pending.id, questions: [
            { id: 'choice', text: '继续吗', secret: false, multiple: false, freeText: true }] });
        });
        const reply = await script('direct', input.text, input.images, key.attempt, social, ask);
        const evidence = { ref: JSON.stringify([key.executionId, key.attempt]) };
        if (reply && !aborted) return { kind: 'completed', ...reply, evidence };
        return { kind: aborted ? 'aborted' : 'no_reply', evidence };
      },
      async answer(_key, id, answer) {
        if (pending.id !== id) throw Error('wrong question');
        pending.resolve(answer);
        return 'written';
      },
      async cancel() {
        log('direct', 'cancel');
        aborted = true;
        pending?.resolve();
        return 'requested';
      },
      async close() {},
    };
  },
};
