import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_PROGRESS_INTERVAL_MS } from '../src/core/host-runtime.js';
import { ProgressReporter } from '../src/core/progress-window.js';
import type { RunPhase, RunProgress } from '../src/ports/host-server-port.js';

type Frame = Omit<RunProgress, 'runId'>;

test('#637 2.5s samples skip empty and unchanged pairs and number text or phase changes', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const frames: Frame[] = [];
  const reporter = new ProgressReporter(frame => { frames.push(frame); }, DEFAULT_PROGRESS_INTERVAL_MS);
  t.after(() => reporter.stop());
  t.mock.timers.tick(2500);
  reporter.updatePhase('thinking');
  t.mock.timers.tick(2499);
  assert.deepEqual(frames, []);
  t.mock.timers.tick(1);
  reporter.updatePhase('thinking');
  t.mock.timers.tick(2500);
  reporter.pushDelta('a');
  reporter.pushDelta('文');
  t.mock.timers.tick(2500);
  let phase: RunPhase | undefined = 'responding';
  reporter.updatePhase(() => phase);
  t.mock.timers.tick(2500);
  t.mock.timers.tick(2500);
  phase = undefined;
  t.mock.timers.tick(2500);
  assert.deepEqual(frames, [
    { chunkSeq: 1, text: '', phase: 'thinking' },
    { chunkSeq: 2, text: 'a文', phase: 'thinking' },
    { chunkSeq: 3, text: 'a文', phase: 'responding' },
    { chunkSeq: 4, text: 'a文' },
  ]);
});

test('#637 stop clears the timer synchronously and fences already queued callbacks and late deltas', async t => {
  const intervals = t.mock.method(globalThis, 'setInterval');
  const clear = t.mock.method(globalThis, 'clearInterval');
  const frames: Frame[] = [];
  const reporter = new ProgressReporter(frame => { frames.push(frame); }, 2500);
  const { arguments: [sample], result: timer } = intervals.mock.calls[0];
  reporter.pushDelta('pending');
  const queued = Promise.resolve().then(() => {
    reporter.pushDelta('late');
    reporter.updatePhase('responding');
    sample();
  });
  reporter.stop();
  assert.equal(clear.mock.calls[0].arguments[0], timer);
  await queued;
  assert.deepEqual(frames, []);
});

test('#637 stop during live phase sampling suppresses that tick', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const frames: Frame[] = [];
  const reporter = new ProgressReporter(frame => { frames.push(frame); }, 2500);
  reporter.updatePhase(() => {
    reporter.stop();
    return 'thinking';
  });
  t.mock.timers.tick(2500);
  assert.deepEqual(frames, []);
});

test('#637 best-effort phase and transport failures do not interrupt subsequent samples', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const frames: Frame[] = [];
  const reporter = new ProgressReporter(frame => {
    frames.push(frame);
    if (frame.chunkSeq === 1) throw new Error('send failed');
    if (frame.chunkSeq === 2) return Promise.reject(new Error('send rejected'));
  }, 2500);
  t.after(() => reporter.stop());
  reporter.updatePhase(() => { throw new Error('session gone'); });
  for (const delta of ['a', 'b', 'c']) {
    reporter.pushDelta(delta);
    t.mock.timers.tick(2500);
    await Promise.resolve();
  }
  assert.deepEqual(frames, [
    { chunkSeq: 1, text: 'a' },
    { chunkSeq: 2, text: 'ab' },
    { chunkSeq: 3, text: 'abc' },
  ]);
});
