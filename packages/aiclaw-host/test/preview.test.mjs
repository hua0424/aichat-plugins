import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { RunReply, readMarkdown, readPreview } from '../examples/preview-client.mjs';
import { secret, sha, waitFor, world } from './host-fixture.mjs';
import { previewLimits, previewProtocol } from './preview-store.mjs';
import { initial, longBody, summary, tail } from './streaming-script.mjs';

async function setup(t, adapter, options = {}) {
  const w = await world(t, undefined, { streaming: true });
  const echo = adapter === 'echo';
  const settings = { aiclawV2: w.base(echo
    ? { adapterId: 'example.echo', frameworkId: 'echo', model: 'echo' }
    : { adapterId: 'aiclaw.oar', frameworkId: 'streaming-fixture', model: 'fixture' }) };
  settings.aiclawV2.mockMarkdownResult = true;
  settings.aiclawV2.mockRunPreview = options.offer ?? true;
  if (Object.hasOwn(options, 'answer')) w.mock.faults.previewCapability = options.answer;
  if (echo) settings.enabledAdapters = [w.installEcho({ streaming: true })];
  else settings.aiclawV2.oarRuntimes = [new URL('./streaming-runtime.mjs', import.meta.url).href];
  w.config(w.configPath, settings);
  await w.start().ready();
  w.release = scenario => writeFileSync(join(w.root, 'release-' + scenario), '');
  w.prompts = () => w.events(adapter, 'prompt').length;
  return w;
}

async function startRun(w, scenario) {
  const roomId = 'room-' + scenario;
  const since = performance.now();
  const record = w.mock.trigger({ deliveryId: scenario, roomId, text: 'preview-' + scenario });
  await waitFor(() => record.runId, 'run granted');
  const token = w.mock.store.reader(roomId);
  const request = (reader = token) => readPreview(w.mock.origin, record.runId, reader);
  const model = new RunReply(record.runId);
  async function snapshot(condition) {
    const deadline = performance.now() + 8000;
    while (performance.now() < deadline) {
      const response = await request();
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      const value = await response.json();
      model.apply(value);
      if (condition(value)) return value;
      await delay(12);
    }
    assert.fail('preview read timed out for ' + scenario);
  }
  const terminal = () => snapshot(value => value.state === 'terminal');
  return { record, request, snapshot, terminal, model, token, since };
}

const events = [
  { seq: 1, kind: 'text_delta', text: '你好' },
  { seq: 2, kind: 'text_delta', text: '🚀' },
  { seq: 3, kind: 'text_delta', text: '\n接着' },
  { seq: 4, kind: 'thinking_summary', text: summary },
  { seq: 5, kind: 'tool', call: 1, phase: 'start' },
  { seq: 6, kind: 'tool', call: 1, phase: 'end' },
  { seq: 7, kind: 'tool', call: 2, phase: 'start' },
  { seq: 8, kind: 'tool', call: 2, phase: 'failed' },
];
const completePrefix = value => value.events?.length >= events.length;

for (const adapter of ['echo', 'oar']) {
  test(adapter + ' HTTP reader sees visible content before final, tail, and unique INLINE reply', async t => {
    const w = await setup(t, adapter);
    let lastFrame;
    w.mock.faults.previewUpdate = (payload, apply) => {
      lastFrame = () => apply({ ...payload, seq: payload.seq + 1 });
      apply();
    };
    const result = Promise.withResolvers();
    w.mock.faults.beforeResult = () => Promise.race([result.promise, delay(3000, undefined, { ref: false })]);
    const run = await startRun(w, 'normal');
    const early = await run.snapshot(value => value.events?.some(event => event.kind === 'text_delta'));
    const firstMs = Math.round(performance.now() - run.since);
    assert.equal(w.mock.resultAttempts.length, 0);
    assert.equal(run.model.final, undefined);
    assert.deepEqual(early.events[0], events[0]);
    const prefix = await run.snapshot(completePrefix);
    assert.deepEqual(prefix.events, events);
    assert.equal(run.model.text, initial);
    w.release('normal');
    const trailing = await run.snapshot(value => value.events?.length === events.length + 1);
    assert.deepEqual(trailing.events.at(-1), { seq: 9, kind: 'text_delta', text: tail });
    assert.equal(run.model.text, initial + tail);
    result.resolve();
    const { final } = await run.terminal();
    lastFrame();
    assert.equal(run.model.apply(prefix), false);
    assert.equal(run.model.apply(trailing), false);
    assert.deepEqual(await run.terminal(), { runId: run.record.runId, state: 'terminal', final });
    assert.equal(run.model.text, initial + tail);
    assert.equal(final.replyMessageId, run.record.final.pointer.replyMessageId);
    assert.equal(final.inReplyTo, run.record.input.message.messageId);
    assert.equal(w.prompts(), 1);
    assert.equal(w.mock.counters.replies, 1);
    const { accepted, received, peakRunEvents, peakRunBytes, fences } = w.mock.previews.stats;
    assert.deepEqual([accepted, received, peakRunEvents, fences], [9, 9, 9, 1]);
    t.diagnostic(JSON.stringify({ adapter, scenario: 'INLINE', firstMs, accepted, received, fences, prompts: w.prompts(),
      peakRunEvents, peakRunBytes, limits: previewLimits, finalBytes: Buffer.byteLength(final.text), finalSha256: sha(final.text) }));
  });

  test(adapter + ' reordered duplicates, lost epoch, gap fallback and terminal retry', async t => {
    const w = await setup(t, adapter);
    let held;
    let stale;
    w.mock.faults.previewUpdate = (payload, apply) => {
      if (payload.seq === 1) { held = apply; return; }
      if (payload.seq === 2) {
        apply({ ...payload, connectionEpoch: 'wrong-epoch' });
        apply({ ...payload, runId: 'unknown-run' });
        apply({ ...payload, event: { ...payload.event, rawInput: 'PRIVATE-TOOL-INPUT' } });
        apply();
        apply();
        return;
      }
      if (payload.seq === 8) { stale = apply; return; }
      apply();
    };
    const run = await startRun(w, 'normal');
    await waitFor(() => stale, 'out-of-order updates');
    assert.deepEqual((await run.snapshot(() => true)).events, []);
    held(); held();
    const prefix = await run.snapshot(value => value.events?.length === 7);
    assert.deepEqual(prefix.events, events.slice(0, 7));
    const before = w.mock.sockets.get('a');
    w.mock.disconnect('a');
    await waitFor(() => w.mock.sockets.get('a') !== before, 'replacement epoch');
    stale();
    assert.deepEqual((await run.snapshot(() => true)).events, prefix.events);
    w.mock.faults.dropResult = 1;
    const result = Promise.withResolvers();
    w.mock.faults.beforeResult = () => Promise.race([result.promise, delay(3000, undefined, { ref: false })]);
    w.release('normal');
    await run.snapshot(value => value.state === 'fallback');
    assert.equal(run.model.apply(prefix), false);
    result.resolve();
    await run.terminal();
    assert.equal(run.model.text, initial + tail);
    await w.waitDelivery('normal', entry => entry.outbox?.status === 'confirmed');
    assert.deepEqual([w.prompts(), w.mock.resultAttempts.length, w.mock.counters.replies], [1, 2, 1]);
  });

  test(adapter + ' reader resumes on a new connection with a contiguous prefix', async t => {
    const w = await setup(t, adapter);
    const run = await startRun(w, 'normal');
    const prefix = await run.snapshot(completePrefix);
    const before = w.mock.sockets.get('a');
    w.mock.disconnect('a');
    await waitFor(() => w.mock.sockets.get('a') !== before, 'replacement epoch');
    const replacement = new RunReply(run.record.runId);
    assert.equal(replacement.apply(await run.snapshot(completePrefix)), true);
    assert.equal(replacement.apply(prefix), false);
    assert.equal(replacement.text, initial);
    w.mock.faults.dropFence = true;
    w.release('normal');
    await waitFor(() => w.mock.previews.stats.fences === 1, 'processed fence without ACK');
    assert.equal(w.ledger().deliveries['#normal'].outbox.payload.result.body.text, initial + tail);
    assert.equal(replacement.apply(await run.terminal()), true);
    assert.equal(replacement.text, initial + tail);
    assert.equal(replacement.apply(prefix), false);
    assert.deepEqual([w.mock.previews.stats.accepted, w.mock.previews.stats.fences, w.prompts(), w.mock.counters.replies], [9, 1, 1, 1]);
  });

  test(adapter + ' slow reader, bounded burst, and verified Markdown download', async t => {
    const w = await setup(t, adapter);
    const long = await startRun(w, 'long');
    await long.snapshot(value => value.events?.some(event => event.kind === 'text_delta'));
    const firstMs = Math.round(performance.now() - long.since);
    assert.equal(w.mock.resultAttempts.length, 0);
    await long.snapshot(completePrefix);
    assert.equal(long.model.text, initial);
    w.release('long');
    const { final } = await long.terminal();
    assert.ok(!Object.hasOwn(final, 'text'));
    const bytes = await readMarkdown(w.mock.origin, final, long.token);
    assert.equal(bytes.length, 262145);
    assert.deepEqual(bytes, Buffer.from(longBody));
    assert.equal(final.attachment.contentSha256, sha(bytes));
    const { accepted, received, peakRunEvents, peakRunBytes } = w.mock.previews.stats;
    t.diagnostic(JSON.stringify({ adapter, scenario: 'MARKDOWN', firstMs, accepted, received, prompts: w.prompts(),
      peakRunEvents, peakRunBytes, limits: previewLimits, finalBytes: bytes.length, finalSha256: sha(bytes) }));
    const slow = await startRun(w, 'burst');
    await waitFor(() => w.mock.previews.stats.peakRunEvents >= 40, 'bounded burst reaches cap');
    assert.equal(w.mock.counters.replies, 1);
    await slow.snapshot(value => value.state === 'fallback');
    assert.equal(slow.model.events.length, 0);
    const peaks = w.mock.previews.stats;
    assert.ok(peaks.peakRunEvents <= previewLimits.events);
    assert.ok(peaks.peakRunBytes <= previewLimits.events * previewLimits.eventBytes);
    assert.ok(peaks.peakEvents <= previewLimits.events * previewLimits.runs);
    w.release('burst');
    await slow.terminal();
    assert.equal(slow.model.text, initial + '速'.repeat(14000) + tail);
    assert.deepEqual([w.prompts(), w.mock.store.attempts.length, w.mock.counters.replies], [2, 1, 2]);
    t.diagnostic(JSON.stringify({ adapter, scenario: 'BURST', ...peaks }));
  });

  test(adapter + ' concurrent rooms isolate roles, membership and revoked updates', async t => {
    const w = await setup(t, adapter);
    const [one, two] = await Promise.all([startRun(w, 'normal'), startRun(w, 'other')]);
    const [first] = await Promise.all([one.snapshot(completePrefix), two.snapshot(completePrefix)]);
    assert.equal(two.model.apply(first), false);
    async function denied(response, status, code) {
      const value = await response;
      assert.equal(value.status, status);
      assert.equal((await value.json()).error.code, code);
    }
    const plugin = await fetch(w.mock.origin + '/api/v2/plugin/session', { method: 'POST',
      body: JSON.stringify({ aiclawId: 'a', instanceSecret: secret }) }).then(response => response.json());
    await denied(one.request(plugin.accessToken), 401, 'UNAUTHORIZED');
    await denied(one.request(two.token), 404, 'RUN_NOT_FOUND');
    await denied(one.request(w.mock.store.reader(one.record.input.roomId, 2)), 404, 'RUN_NOT_FOUND');
    const url = `${w.mock.origin}/api/v2/mock/runs/${one.record.runId}/preview`;
    await denied(fetch(url, { headers: { Authorization: 'Bearer ' + one.token } }), 400, 'INVALID_ARGUMENT');
    await denied(fetch(url, { headers: { Authorization: 'Bearer ' + one.token,
      'X-AIClaw-Run-Preview': 'future' } }), 400, 'INVALID_ARGUMENT');
    await denied(readPreview(w.mock.origin, 'unknown-run', one.token), 404, 'RUN_NOT_FOUND');
    await denied(fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + one.token,
      'X-AIClaw-Run-Preview': previewProtocol } }), 405, 'METHOD_NOT_ALLOWED');
    w.mock.store.commit(one.record, { memberEpoch: 2 });
    await denied(one.request(), 404, 'RUN_NOT_FOUND');
    one.model.revoke();
    assert.equal(one.model.apply(first), false);
    const before = w.mock.previews.stats.accepted;
    w.release('normal');
    await w.waitDelivery('normal', entry => entry.outbox?.status === 'rejected');
    assert.equal(w.mock.previews.stats.accepted, before);
    w.release('other');
    await two.terminal();
    assert.equal(two.model.text, initial + tail);
    assert.equal(one.model.text, '');
    assert.deepEqual([w.prompts(), w.mock.counters.replies], [2, 1]);
    w.mock.revoke('a');
    await denied(two.request(), 404, 'RUN_NOT_FOUND');
  });

  for (const options of [{ offer: false }, { answer: undefined }, { answer: { protocol: 'future' } }]) {
    test(adapter + ' final-only when preview negotiation is absent or mismatched ' + JSON.stringify(options), async t => {
      const w = await setup(t, adapter, options);
      const run = await startRun(w, 'normal');
      await waitFor(() => w.prompts() === 1, 'prompt');
      assert.deepEqual((await run.snapshot(() => true)).events, []);
      w.release('normal');
      await run.terminal();
      assert.equal(run.model.text, initial + tail);
      assert.deepEqual([w.mock.previews.stats.received, w.mock.previews.stats.fences, w.prompts(), w.mock.counters.replies], [0, 0, 1, 1]);
    });
  }

  test(adapter + ' credential-shaped text in public fields drops the preview', async t => {
    const w = await setup(t, adapter);
    const run = await startRun(w, 'secret');
    const fallback = await run.snapshot(value => value.state === 'fallback');
    assert.deepEqual(fallback, { runId: run.record.runId, state: 'fallback' });
    assert.equal(w.mock.previews.stats.accepted, 8);
    w.release('secret');
    await run.terminal();
    assert.equal(run.model.text, initial + tail);
    assert.deepEqual([w.prompts(), w.mock.counters.replies], [1, 1]);
  });
}

test('negotiation with a final-only adapter sends no preview frames', async t => {
  const w = await world(t, undefined, { streaming: true });
  w.config(w.configPath, { enabledAdapters: [w.installCodex('fixture-final')], aiclawV2: {
    ...w.base({ adapterId: 'fixture-final', frameworkId: 'codex', model: 'fixture' }), mockRunPreview: true,
  } });
  await w.start().ready();
  const run = await startRun(w, 'normal');
  await run.terminal();
  assert.equal(run.model.text, 'preview-normal');
  assert.deepEqual([w.mock.previews.stats.received, w.mock.previews.stats.fences,
    w.events('fixture-final', 'prompt').length, w.mock.counters.replies], [0, 0, 1, 1]);
});
