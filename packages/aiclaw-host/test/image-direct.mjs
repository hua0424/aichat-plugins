import { randomUUID } from 'node:crypto';
import { script } from './image-script.mjs';

const capabilities = ['images', 'resume'];
export const adapter = {
  spiVersion: 1, id: 'example.images', frameworks: [{ id: 'images', capabilities }],
  async probe() { return { ok: true, nativeVersion: '1', installationId: 'synthetic', capabilities }; },
  async open(config, _ready, target) {
    return {
      nativeRef: target.nativeRef ?? randomUUID(), capabilities: config.model === 'large-model' ? ['resume'] : capabilities,
      async run(key, input) {
        const image = await script('direct', config.cwd, input.text, input.images, key.attempt);
        return { kind: 'completed', text: image ? '' : 'verified', image,
          evidence: { ref: JSON.stringify([key.executionId, key.attempt]) } };
      },
      async close() {},
      async cancel() { return 'not_active'; },
    };
  },
};
