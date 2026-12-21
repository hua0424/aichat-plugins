import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { waitFor, world } from './host-fixture.mjs';

for (const scenario of ['late', 'oldest', 'query-first', 'invalid', 'not-found', 'conflict', 'reconnect', 'expired']) {
  test('receipt chain ' + scenario, async t => {
    const w = await world(t);
    const { mock } = w;
    w.config(w.configPath, { aiclawV2: w.base({ adapterId: 'example.echo', frameworkId: 'echo', model: 'echo' }),
      enabledAdapters: [w.installEcho()] });
    const host = w.start();
    const first = await host.ready();
    const seeded = Number(scenario === 'invalid');
    if (seeded) {
      mock.trigger({ deliveryId: 'seed', roomId: 'other' });
      await w.waitDelivery('seed', d => d.outbox?.status === 'confirmed');
    }
    const deliveryId = 'target';
    const entry = () => w.ledger().deliveries['#target'];
    const requests = [], events = [];
    const start = performance.now();
    const mark = event => events.push([Math.round(performance.now() - start), event]);
    mock.faults.dropReceipt = 1;
    mock.faults.dropQuery = () => true;
    mock.faults.observeFrame = (ws, direction, { type, payload, requestId }) => {
      if (direction !== 'up') return;
      if (type === 'run.heartbeat') mark(payload.state);
      if (type !== 'aiclaw.received' && type !== 'aiclaw.receipt.query') return;
      assert.equal(payload.deliveryId, deliveryId);
      assert.ok(requestId && !requests.includes(requestId));
      assert.equal(type, requests.length ? 'aiclaw.receipt.query' : 'aiclaw.received');
      mark((ws === first.ws ? 'initial-' : 'new-') + requests.length);
      requests.push(requestId);
    };
    const record = mock.trigger({ deliveryId });
    const sent = i => waitFor(() => requests[i], 'request');
    const reply = (i, fields = {}) => {
      mark('reply-' + i);
      mock.send('a', 'aiclaw.receipt', { deliveryId, state: 'RECEIVED', runId: record.runId, ...fields },
        requests[i] ?? 'unknown');
    };
    const barrier = async () => {
      await mock.query('a', 'run.query', { runId: record.runId });
      mark('processed');
    };
    const counts = () => [w.events('echo', 'prompt').length, mock.resultAttempts.length, mock.counters.replies];
    const unbound = async () => {
      await barrier();
      assert.ok(!entry().runId && !entry().phase);
      assert.deepEqual(counts(), [seeded, seeded, seeded]);
      mark('unbound');
    };
    try {
      await sent(1);
      assert.ok(record.runId);
      let expected = 2;
      if (scenario === 'late' || scenario === 'oldest') {
        if (scenario === 'oldest') {
          await sent(3);
          expected = 4;
        }
        reply(0);
      } else if (scenario === 'query-first') {
        reply(1);
        reply(0, { runId: 'other' });
      } else if (scenario === 'invalid') {
        reply(-1);
        reply(0, { deliveryId: 'seed' });
        reply(0, { connectionEpoch: 'wrong' });
        reply(0, { state: 'UNKNOWN' });
        reply(0, { state: 'NOT_FOUND', runId: undefined });
        reply(0, { runId: '' });
        reply(0, { runId: 'x'.repeat(513) });
        reply(0, { runId: mock.deliveries.get('seed').runId });
        await unbound();
        reply(1);
      } else if (scenario === 'reconnect') {
        mock.disconnect('a');
        await sent(2);
        assert.notEqual(mock.sockets.get('a').epoch, first.epoch);
        reply(0);
        reply(1);
        await unbound();
        await sent(3);
        reply(2);
        expected = 4;
      } else if (scenario === 'expired') {
        await sent(3);
        await delay(3800); // 3200 ms final deadline plus two 250 ms ticks.
        for (let i = 0; i < 4; i++) reply(i);
        await unbound();
        mock.trigger({ deliveryId });
        await sent(4);
        for (let i = 0; i < 4; i++) reply(i);
        await unbound();
        assert.equal(requests.length, 5);
        return;
      } else {
        if (scenario === 'not-found') {
          reply(1, { state: 'NOT_FOUND', runId: undefined });
          await w.waitDelivery(deliveryId, d => d.notFound);
        } else {
          mock.send('a', 'aiclaw.trigger', { ...record.input, roomId: 'different' });
          await w.waitDelivery(deliveryId, d => d.conflict);
        }
        reply(0);
        reply(1);
        await unbound();
        assert.equal(requests.length, 2);
        return;
      }
      await w.waitDelivery(deliveryId, d => d.outbox?.status === 'confirmed');
      reply(0);
      reply(expected - 1, { runId: 'other' });
      await barrier();
      assert.equal(entry().runId, record.runId);
      assert.equal(entry().phase, 'settled');
      assert.ok(events.some(([, event]) => event === 'QUEUED'));
      assert.equal(requests.length, expected);
      assert.deepEqual(counts(), Array(3).fill(1 + seeded));
    } finally {
      host.child.kill('SIGTERM');
      const exit = await host.done;
      const d = entry();
      t.diagnostic(JSON.stringify({ scenario, events, seeded, counts: counts(), exit,
        settled: d?.phase === 'settled', bound: !!d?.runId, matching: !!d?.runId && d.runId === record.runId,
        confirmed: d?.outbox?.status === 'confirmed', notFound: !!d?.notFound, conflict: !!d?.conflict }));
      assert.deepEqual(exit, [0, null]);
    }
  });
}
