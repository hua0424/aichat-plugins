import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { RunScheduler } from '../src/core/run-scheduler.js';

function gate() {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  return { pending, release };
}

test('#629 default global concurrency is four, including distinct Bots in the same room', async () => {
  assert.throws(() => new RunScheduler({ maxConcurrentRuns: 0 }), RangeError);
  const scheduler = new RunScheduler();
  const hold = gate();
  const started: number[] = [];
  let active = 0;
  let peak = 0;
  for (let i = 0; i < 12; i++) {
    assert.ok(scheduler.tryEnqueue(`bot${i}\0room`, async () => {
      started.push(i);
      peak = Math.max(peak, ++active);
      await hold.pending;
      active--;
    }));
  }
  await setImmediate();
  assert.deepEqual(started, [0, 1, 2, 3]);
  hold.release();
  await setImmediate();
  assert.equal(peak, 4);
  assert.deepEqual(started, Array.from({ length: 12 }, (_, i) => i));
});

test('#629 room depth counts the running turn, rejects without running and recovers after drain', async () => {
  const scheduler = new RunScheduler();
  const hold = gate();
  const started: number[] = [];
  const enqueue = (i: number) => scheduler.tryEnqueue('a\0room', async () => {
    started.push(i);
    await hold.pending;
  });
  assert.ok(enqueue(0));
  await setImmediate();
  for (let i = 1; i < 10; i++) assert.ok(enqueue(i));
  assert.equal(enqueue(10), false);
  assert.ok(scheduler.tryEnqueue('b\0room', async () => { started.push(-1); }));
  await setImmediate();
  assert.deepEqual(started, [0, -1]);
  hold.release();
  await setImmediate();
  assert.ok(enqueue(11));
  await setImmediate();
  assert.deepEqual(started, [0, -1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 11]);
});

test('#629 only room heads wait for a slot, and cancelled work yields to the next room immediately', async () => {
  const scheduler = new RunScheduler({ maxConcurrentRuns: 1, maxRoomQueueDepth: 3 });
  const hold = gate();
  const controller = new AbortController();
  const order: string[] = [];
  for (const id of ['a1', 'a2', 'a3', 'b1', 'b2', 'c1']) {
    assert.ok(scheduler.tryEnqueue(id[0], async () => {
      if (id === 'b1' && controller.signal.aborted) {
        order.push('cancel');
        return;
      }
      order.push(id);
      if (id === 'a1') await hold.pending;
    }));
  }
  await setImmediate();
  assert.deepEqual(order, ['a1']);
  controller.abort();
  hold.release();
  await setImmediate();
  assert.deepEqual(order, ['a1', 'cancel', 'c1', 'a2', 'b2', 'a3']);
});

test('#629 a rejected or throwing callback releases both depth and global capacity', async () => {
  const scheduler = new RunScheduler({ maxConcurrentRuns: 1, maxRoomQueueDepth: 2 });
  const order: string[] = [];
  assert.ok(scheduler.tryEnqueue('a', () => { throw new Error('sync'); }));
  assert.ok(scheduler.tryEnqueue('a', async () => { order.push('a'); throw new Error('async'); }));
  assert.ok(scheduler.tryEnqueue('b', async () => { order.push('b'); }));
  await setImmediate();
  assert.deepEqual(order, ['b', 'a']);
  for (let i = 0; i < 2; i++) {
    assert.ok(scheduler.tryEnqueue('a', async () => { order.push('reused'); }));
  }
  await setImmediate();
  assert.deepEqual(order, ['b', 'a', 'reused', 'reused']);
});
