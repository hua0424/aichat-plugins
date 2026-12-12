import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineRuntime } from '@botiverse/oar';
import { createSessionKernel, sealSession } from '@botiverse/oar/kernel';
import { streamingScript } from './streaming-script.mjs';

export const runtime = defineRuntime({
  id: 'streaming-fixture',
  async installation() { return { kind: 'available', via: 'bundled' }; },
  async session(_installation, options, context) {
    const kernel = createSessionKernel(options.resume);
    kernel.opened(context);
    const log = event => appendFileSync(join(options.cwd, 'oar.jsonl'), JSON.stringify({ event }) + '\n');
    log('open');
    return sealSession({
      id: kernel.sessionId,
      capabilities: { queue: { durable: false }, attribution: 'attributed' },
      prompt(input, opts) {
        const at = { spanId: opts.inputId };
        const frame = (type, native, events = [], scope = at) => kernel.frame({ type, native, events }, scope);
        return kernel.control({ kind: 'prompt', input, ...opts }, () => {
          log('prompt');
          setImmediate(async () => {
            let outcome = { kind: 'completed' };
            try {
              await streamingScript(input, options.cwd, {
                text: text => frame('fixture/text', { text }, [{ kind: 'text_delta', text }]),
                summary: summary => frame('aiclaw/public-thinking-summary.v1', { visibility: 'public', summary }),
                tool(callId, phase) {
                  if (phase === 'start') frame('fixture/tool-start', {}, [{ kind: 'tool_call_started',
                    callId, tool: 'PRIVATE-TOOL-LABEL', input: 'PRIVATE-TOOL-INPUT' }]);
                  else frame('fixture/tool-end', {}, [{ kind: 'tool_call_ended', callId,
                    result: phase === 'failed' ? 'failed' : 'ok', content: [{ type: 'text', text: 'PRIVATE-TOOL-OUTPUT' }] }]);
                },
                privateFields() {
                  frame('fixture/reasoning', { credential: 'PRIVATE-RAW-CREDENTIAL' }, [{ kind: 'reasoning',
                    content: { kind: 'text', text: 'PRIVATE-RAW-REASONING' } }]);
                  frame('aiclaw/public-thinking-summary.v1', { visibility: 'internal', summary: 'PRIVATE-INTERNAL-SUMMARY' });
                  frame('aiclaw/public-thinking-summary.v1', { visibility: 'public', summary: 'PRIVATE-UNATTRIBUTED' }, [], {});
                  frame('aiclaw/public-thinking-summary.v1', { visibility: 'public', summary: 'PRIVATE-OTHER-TURN' }, [], { spanId: 'different-turn' });
                  frame('aiclaw/public-thinking-summary.v1', { visibility: 'public', summary: 'PRIVATE-CHILD' }, [], { ...at, agentPath: ['child'] });
                },
              });
            } catch { outcome = { kind: 'failed', failure: 'unknown' }; }
            frame('fixture/end', {}, [{ kind: 'turn_ended', inputId: opts.inputId, outcome }]);
            frame('aiclaw/public-thinking-summary.v1', { visibility: 'public', summary: 'PRIVATE-LATE-EVENT' });
          });
          return { kind: 'accepted' };
        }, at);
      },
      queue(input) { return kernel.control({ kind: 'queue', input }, () => ({ kind: 'rejected', code: 'unsupported', reason: 'fixture' })); },
      abort() { return kernel.control({ kind: 'abort' }, () => ({ kind: 'rejected', code: 'unsupported', reason: 'fixture' })); },
      rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
      records: () => kernel.records(),
      graph: () => kernel.graph(),
      dispose: () => kernel.dispose(async () => { kernel.processExited(0); log('close'); }),
    });
  },
}, { execution: 'in_process' });
