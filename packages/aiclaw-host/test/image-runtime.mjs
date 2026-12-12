import { defineRuntime } from '@botiverse/oar';
import { createSessionKernel, sealSession } from '@botiverse/oar/kernel';
import { script } from './image-script.mjs';

export const runtime = defineRuntime({
  id: 'image-fixture',
  async installation() { return { kind: 'available', via: 'bundled' }; },
  sessionCapabilities() { return { images: true }; },
  async session(_installation, options, context) {
    const kernel = createSessionKernel(options.resume);
    kernel.opened(context);
    return sealSession({
      id: kernel.sessionId,
      capabilities: { queue: { durable: false }, attribution: 'attributed', images: options.model !== 'large-model' },
      prompt(input, opts) {
        const at = { spanId: opts.inputId };
        const frame = (type, native, events = [], scope = at) => kernel.frame({ type, native, events }, scope);
        return kernel.control({ kind: 'prompt', input, ...opts }, () => {
          setImmediate(async () => {
            const image = await script('oar', options.cwd, input, opts.images, opts.inputId);
            const type = 'aiclaw/output-image.v1';
            frame(type, { path: '/forbidden' }, [], { spanId: 'another' });
            if (image) frame(type, image);
            else frame('text', {}, [{ kind: 'text_delta', text: 'verified' }]);
            frame('end', {}, [{ kind: 'turn_ended', inputId: opts.inputId, outcome: { kind: 'completed' } }]);
            frame(type, { path: '/late' });
          });
          return { kind: 'accepted' };
        }, at);
      },
      queue() { throw Error('unexpected queue'); },
      abort() { return kernel.control({ kind: 'abort' }, () => ({ kind: 'rejected', code: 'unsupported' })); },
      rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
      records: () => kernel.records(),
      graph: () => kernel.graph(),
      dispose: () => kernel.dispose(async () => kernel.processExited(0)),
    });
  },
}, { execution: 'in_process' });
