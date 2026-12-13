// A synthetic SPI session can finish naturally even after accepting an interrupt.
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { png } from './image-script.mjs';

const capabilities = ['images'];
export const adapter = {
  spiVersion: 1, id: 'fixture.direct', frameworks: [{ id: 'fixture', capabilities }],
  async probe() { return { ok: true, nativeVersion: '1', installationId: 'fixture', capabilities }; },
  async open({ cwd }) {
    const log = event => appendFileSync(join(cwd, 'completion.jsonl'), JSON.stringify({ event }) + '\n');
    return {
      capabilities,
      async run(key, { text: scenario }, emit) {
        log('prompt');
        if (scenario === 'approval') emit({ seq: 1, kind: 'approval' });
        while (existsSync(join(cwd, 'hold-end'))) await delay(10);
        if (existsSync(join(cwd, 'exit-17'))) {
          const exit = process.exit;
          process.exit = () => exit(17);
        }
        const evidence = { ref: JSON.stringify([key.executionId, key.attempt]) };
        if (scenario === 'abort') return { kind: 'aborted', evidence };
        if (['mixed', 'bad', 'image'].includes(scenario)) {
          const image = { mime: 'image/png', attempt: key.attempt, bytes: scenario === 'bad' ? Buffer.of(0) : png };
          return { kind: 'completed', text: scenario === 'mixed' ? 'caption' : '', image, evidence };
        }
        const text = { bom: '\uFEFFinvalid', cr: 'bare\rcr', surrogate: '\ud800', file: 'x'.repeat(262145) }[scenario];
        return { kind: 'completed', text: text ?? 'natural', evidence };
      },
      async cancel() { log('cancel'); return 'requested'; },
      async close() {},
    };
  },
};
