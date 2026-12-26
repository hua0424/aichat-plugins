import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createRuntimeRegistry,
  defineRuntime,
  type Event,
  type EventObserver,
  type EventsOptions,
  type Session,
} from '@botiverse/oar';
import { scriptedRuntime } from '@botiverse/oar/testing';
import { WebSocketServer } from 'ws';
import { HttpWsServerAdapter } from '../src/adapters/http-ws-server-adapter.js';
import { OarRuntimeAdapter } from '../src/adapters/oar-runtime-adapter.js';
import {
  DEFAULT_PROGRESS_INTERVAL_MS,
  HostRuntime,
  MAX_PROGRESS_TEXT_BYTES,
  PROGRESS_TRUNCATION_PREFIX,
  truncateProgressTextUtf8,
} from '../src/core/host-runtime.js';
import { HostStateStore } from '../src/core/host-state-store.js';
import type { BotTrigger, TriggerScope } from '../src/ports/host-server-port.js';
import { InMemoryServerAdapter } from './fakes/in-memory-server-adapter.js';

const directContext = {
  roomId: 'rm_direct',
  roomType: 'DIRECT',
  triggerUserId: 'u_owner',
  triggerMessageId: 'msg_direct',
  inlineMaxBytes: 65_536,
} as const;

function makeTempHome(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `aichat-progress-${prefix}-`));
}

function makeTrigger(
  overrides: Partial<BotTrigger> & {
    deliveryId: string;
    botId: string;
    scope?: TriggerScope;
    text?: string;
  },
): BotTrigger {
  const { text = 'run task', scope = { kind: 'direct', peerAccountId: 'u_owner_01' }, ...rest } =
    overrides;
  return {
    ownerAccountId: 'u_owner_01',
    roomId: 'rm_progress_01',
    scope,
    frameworkId: 'progress-rt',
    modelId: null,
    reasoningEffort: null,
    persona: null,
    contextGeneration: '1',
    connectionEpoch: 'ep_1',
    handoverDeadline: new Date(Date.now() + 60_000).toISOString(),
    triggerUserId: 'u_owner_01',
    message: {
      messageId: `msg_${overrides.deliveryId}`,
      seq: '1',
      senderId: 'u_owner_01',
      senderType: 'HUMAN',
      kind: 'TEXT',
      body: { text },
      mentions: [],
      committedAt: new Date().toISOString(),
    },
    ...rest,
  };
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hasNoLoneSurrogates(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return false;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
  stepMs = 10,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await waitMs(stepMs);
  }
  assert.ok(predicate(), `Timed out waiting for condition after ${timeoutMs}ms`);
}

// ============================================================================
// #607 Test 1: OAR root-agent text_delta subscription filters historical cursor
// (seq <= startSeq), foreign child sessions (sessionId !== session.id), and
// sub-agents (agentPath.length > 0), and unsubscribes deterministically.
// ============================================================================
test('#607 Test 1: OAR observer filters historical cursor, foreign sessionId, and sub-agent text_delta', async () => {
  const home = makeTempHome('oar-filter');
  try {
    const capturedOptions: Array<EventsOptions | undefined> = [];
    const observedStartSeqs: number[] = [];
    let unsubscribeCalls = 0;
    let activeObserver: EventObserver | null = null;
    let activeSessionId = '';
    let activeStartSeq = -1;

    let turnIndex = 0;
    const baseScripted = scriptedRuntime({
      id: 'filter-rt',
      turn: async (t) => {
        turnIndex += 1;
        if (turnIndex === 1) {
          t.say('历史第一轮内容');
          return;
        }
        // Inject noise events through the active observer during turn 2:
        assert.ok(activeObserver, 'observer should be registered before turn runs');
        // 1. Historical replay event at seq <= startSeq
        activeObserver({
          kind: 'text_delta',
          text: 'STALE_HISTORY_LEAK',
          sessionId: activeSessionId,
          agentPath: [],
          seq: activeStartSeq,
          receivedAt: Date.now(),
        } as Event);
        // 2. Derived child session event (different sessionId)
        activeObserver({
          kind: 'text_delta',
          text: 'FOREIGN_SESSION_LEAK',
          sessionId: `${activeSessionId}_child`,
          agentPath: [],
          seq: activeStartSeq + 100,
          receivedAt: Date.now(),
        } as Event);
        // 3. Sub-agent event (agentPath.length > 0)
        activeObserver({
          kind: 'text_delta',
          text: 'SUBAGENT_LEAK',
          sessionId: activeSessionId,
          agentPath: ['subagent-search'],
          seq: activeStartSeq + 101,
          receivedAt: Date.now(),
        } as Event);
        // 4. Nested sub-agent event
        activeObserver({
          kind: 'text_delta',
          text: 'NESTED_SUBAGENT_LEAK',
          sessionId: activeSessionId,
          agentPath: ['subagent-search', 'worker-2'],
          seq: activeStartSeq + 102,
          receivedAt: Date.now(),
        } as Event);
        // 5. Non-text_delta root event (reasoning)
        t.think('内部思考不应透出');
        // 6. Valid root-agent text_delta chunks
        t.say('本轮根代理第一段；');
        t.say('本轮根代理第二段。');
      },
    });

    const spyRuntime = defineRuntime({
      id: 'filter-rt',
      brand: { name: 'Filter Spy', icon: null },
      session: async (installation, options) => {
        const real = await baseScripted.session(installation, options);
        activeSessionId = real.id;
        const wrapped: Session = {
          ...real,
          events: (observer, opts) => {
            capturedOptions.push(opts);
            activeStartSeq = real.records().at(-1)?.seq ?? -1;
            observedStartSeqs.push(activeStartSeq);
            activeObserver = observer;
            const realUnsub = real.events(observer, opts);
            return () => {
              unsubscribeCalls += 1;
              activeObserver = null;
              realUnsub();
            };
          },
        };
        return wrapped;
      },
    });

    const adapter = new OarRuntimeAdapter({
      registry: createRuntimeRegistry([spyRuntime]),
    });

    // Turn 1: seeds historical records in the session stream
    const turn1Deltas: string[] = [];
    const r1 = await adapter.executeTurn({
      ...directContext,
      runId: 'run_filter_1',
      botId: 'bot_filter',
      roomKey: 'direct:master',
      contextGeneration: '1',
      frameworkId: 'filter-rt',
      cwd: home,
      prompt: 'turn-1',
      onTextDelta: (d) => turn1Deltas.push(d),
    });
    assert.equal(r1.status, 'COMPLETED');
    assert.deepEqual(turn1Deltas, ['历史第一轮内容']);
    assert.equal(unsubscribeCalls, 1);

    // Turn 2: reuses the exact same Session; must advance cursor past Turn 1 and filter all noise
    const turn2Deltas: string[] = [];
    const r2 = await adapter.executeTurn({
      ...directContext,
      runId: 'run_filter_2',
      botId: 'bot_filter',
      roomKey: 'direct:master',
      contextGeneration: '1',
      frameworkId: 'filter-rt',
      nativeSessionId: r1.nativeSessionId,
      cwd: home,
      prompt: 'turn-2',
      onTextDelta: (d) => turn2Deltas.push(d),
    });
    assert.equal(r2.status, 'COMPLETED');
    assert.equal(unsubscribeCalls, 2);

    // Verify cursor passed to session.events matched startSeq recorded before promptAndWait
    assert.equal(capturedOptions.length, 2);
    assert.deepEqual(capturedOptions[0]?.cursor, {
      sessionId: activeSessionId,
      afterSeq: observedStartSeqs[0],
    });
    assert.deepEqual(capturedOptions[1]?.cursor, {
      sessionId: activeSessionId,
      afterSeq: observedStartSeqs[1],
    });
    assert.ok(
      observedStartSeqs[1] > observedStartSeqs[0],
      'Turn 2 startSeq must advance past Turn 1 records',
    );

    // Only Turn 2 root-agent text_delta chunks were collected
    assert.deepEqual(turn2Deltas, ['本轮根代理第一段；', '本轮根代理第二段。']);
    assert.equal(turn2Deltas.join('').includes('历史第一轮内容'), false);
    assert.equal(turn2Deltas.join('').includes('LEAK'), false);

    await adapter.dispose();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ============================================================================
// #607 Test 2: Low-frequency throttling (2500ms default, injectable in tests),
// monotonic chunkSeq (1, 2, ...), cumulative snapshots, and no empty/duplicate frames.
// ============================================================================
test('#607 Test 2: Throttling merges high-frequency text_delta, increments chunkSeq, skips empty/unchanged ticks', async () => {
  assert.equal(DEFAULT_PROGRESS_INTERVAL_MS, 2_500);
  const home = makeTempHome('throttle');
  try {
    const store = new HostStateStore(join(home, 'host.sqlite'));
    const server = new InMemoryServerAdapter('h_throttle');

    let releasePhase2!: () => void;
    const phase2Gate = new Promise<void>((r) => {
      releasePhase2 = r;
    });
    let releaseFinish!: () => void;
    const finishGate = new Promise<void>((r) => {
      releaseFinish = r;
    });

    const rt = scriptedRuntime({
      id: 'progress-rt',
      turn: async (t) => {
        if (t.input === 'silent-run') {
          t.think('只思考不输出文本');
          await waitMs(110);
          return;
        }
        // Burst 3 deltas before first tick -> must be coalesced into chunkSeq=1
        t.say('已完成日志检索，');
        t.say('共定位 2 处异常：\n');
        t.say('1. 连接池等待超时');

        await phase2Gate;

        // Emit 2 more deltas -> coalesced into chunkSeq=2 with cumulative text
        t.say('\n2. 慢查询未命中索引');
        t.say('（正在汇总）');

        await finishGate;
      },
    });

    const adapter = new OarRuntimeAdapter({
      registry: createRuntimeRegistry([rt]),
    });
    const host = new HostRuntime({
      hostId: 'h_throttle',
      aichatHome: home,
      server,
      runtime: adapter,
      store,
      progressIntervalMs: 35,
      ackRetryDelayMs: 10,
      outboxPollIntervalMs: 50,
    });
    await host.start();
    await host.waitForIdle();

    // 1. Streaming run
    server.emitTrigger(
      makeTrigger({
        deliveryId: 'del_stream_1',
        botId: 'bot_prog',
        text: 'stream-run',
      }),
    );

    // Wait for first progress frame
    await waitForCondition(() => server.progressFrames.length >= 1);
    const first = server.progressFrames[0];
    assert.equal(first.chunkSeq, 1);
    assert.equal(first.text, '已完成日志检索，共定位 2 处异常：\n1. 连接池等待超时');

    // Wait across multiple ticks with no new text -> MUST NOT emit duplicate frames
    await waitMs(110);
    assert.equal(
      server.progressFrames.length,
      1,
      'Unchanged cumulative text must not emit duplicate run.progress frames',
    );

    // Release phase 2 deltas and wait for second progress frame
    releasePhase2();
    await waitForCondition(() => server.progressFrames.length >= 2);
    const second = server.progressFrames[1];
    assert.equal(second.runId, first.runId);
    assert.equal(second.chunkSeq, 2);
    assert.equal(
      second.text,
      '已完成日志检索，共定位 2 处异常：\n1. 连接池等待超时\n2. 慢查询未命中索引（正在汇总）',
    );

    // Finish turn and verify terminal HTTP result
    releaseFinish();
    await host.waitForIdle();
    assert.equal(server.progressFrames.length, 2);
    const terminal = server.httpResultSubmissions.find((s) => s.runId === first.runId);
    assert.ok(terminal);
    assert.equal(terminal.state, 'COMPLETED');
    if (terminal.state === 'COMPLETED') {
      assert.equal(terminal.result.body.text, second.text);
    }

    // 2. Thinking-only run (no text_delta) -> emits exactly 1 phase-only run.progress frame
    //    (text: '', phase: 'thinking') with zero reasoning leak and zero duplicate ticks.
    server.emitTrigger(
      makeTrigger({
        deliveryId: 'del_silent_1',
        botId: 'bot_prog',
        text: 'silent-run',
      }),
    );
    await host.waitForIdle();
    const silentRunId = store.getDelivery('del_silent_1')!.runId!;
    const silentFrames = server.progressFrames.filter((p) => p.runId === silentRunId);
    assert.equal(silentFrames.length, 1);
    assert.equal(silentFrames[0].chunkSeq, 1);
    assert.equal(silentFrames[0].text, '');
    assert.equal(silentFrames[0].phase, 'thinking');

    await host.stop();
    store.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ============================================================================
// #607 Test 3: 16 KiB (16384 UTF-8 bytes) cumulative tail truncation preserves
// tail, prefixes ellipsis, and never splits multi-byte Chinese or 4-byte emoji.
// ============================================================================
test('#607 Test 3: 16 KiB UTF-8 tail truncation preserves Chinese & 4-byte emoji boundaries without U+FFFD', async () => {
  assert.equal(MAX_PROGRESS_TEXT_BYTES, 16_384);
  const prefixBytes = Buffer.byteLength(PROGRESS_TRUNCATION_PREFIX, 'utf8');

  // 1. Exact boundary (16384 bytes) -> unchanged, no prefix
  const exactAscii = 'a'.repeat(MAX_PROGRESS_TEXT_BYTES);
  assert.equal(truncateProgressTextUtf8(exactAscii), exactAscii);

  const exactChinese = '中'.repeat(5_461) + 'X'; // 5461*3 + 1 = 16384 bytes
  assert.equal(Buffer.byteLength(exactChinese, 'utf8'), MAX_PROGRESS_TEXT_BYTES);
  assert.equal(truncateProgressTextUtf8(exactChinese), exactChinese);

  const exactEmoji = '🚀'.repeat(4_096); // 4096*4 = 16384 bytes
  assert.equal(Buffer.byteLength(exactEmoji, 'utf8'), MAX_PROGRESS_TEXT_BYTES);
  assert.equal(truncateProgressTextUtf8(exactEmoji), exactEmoji);

  // 2. 1 byte over boundary -> truncated with prefix, <= 16384 bytes
  const oneOver = 'HEAD_' + 'b'.repeat(MAX_PROGRESS_TEXT_BYTES);
  const truncOneOver = truncateProgressTextUtf8(oneOver);
  assert.ok(truncOneOver.startsWith(PROGRESS_TRUNCATION_PREFIX));
  assert.equal(Buffer.byteLength(truncOneOver, 'utf8'), MAX_PROGRESS_TEXT_BYTES);
  assert.ok(oneOver.endsWith(truncOneOver.slice(PROGRESS_TRUNCATION_PREFIX.length)));

  // 3. Multi-byte Chinese (3 bytes/char) across all 3 remainder alignments
  for (const suffix of ['', '1', '12']) {
    const input = '头部前缀' + '汉'.repeat(6_000) + suffix;
    const truncated = truncateProgressTextUtf8(input);
    const bytes = Buffer.byteLength(truncated, 'utf8');
    assert.ok(bytes <= MAX_PROGRESS_TEXT_BYTES, `bytes ${bytes} must be <= 16384`);
    assert.ok(bytes >= MAX_PROGRESS_TEXT_BYTES - 2, `should maximize tail fit (got ${bytes})`);
    assert.ok(truncated.startsWith(PROGRESS_TRUNCATION_PREFIX));
    assert.ok(truncated.endsWith(suffix));
    assert.ok(input.endsWith(truncated.slice(PROGRESS_TRUNCATION_PREFIX.length)));
    assert.equal(hasNoLoneSurrogates(truncated), true);
    assert.equal(truncated.includes('\uFFFD'), false);
    assert.equal(Buffer.from(truncated, 'utf8').toString('utf8'), truncated);
  }

  // 4. 4-byte emoji surrogate pairs across all 4 remainder alignments + mixed Chinese/emoji tail
  for (const suffix of ['', 'A', 'AB', 'ABC', '中文🚀结尾🧪']) {
    const input = 'START_' + '🚀'.repeat(5_000) + suffix;
    const truncated = truncateProgressTextUtf8(input);
    const bytes = Buffer.byteLength(truncated, 'utf8');
    assert.ok(bytes <= MAX_PROGRESS_TEXT_BYTES, `bytes ${bytes} must be <= 16384`);
    assert.ok(
      bytes >= MAX_PROGRESS_TEXT_BYTES - 3,
      `should retain maximum full emoji code points (got ${bytes}, prefixBytes=${prefixBytes})`,
    );
    assert.ok(truncated.startsWith(PROGRESS_TRUNCATION_PREFIX));
    assert.ok(truncated.endsWith(suffix));
    assert.ok(input.endsWith(truncated.slice(PROGRESS_TRUNCATION_PREFIX.length)));
    assert.equal(hasNoLoneSurrogates(truncated), true);
    assert.equal(truncated.includes('\uFFFD'), false);
    assert.equal(Buffer.from(truncated, 'utf8').toString('utf8'), truncated);
  }

  // 5. End-to-end through HostRuntime: progress snapshot is <= 16 KiB while final HTTP result keeps full text
  const home = makeTempHome('trunc-e2e');
  try {
    const store = new HostStateStore(join(home, 'host.sqlite'));
    const server = new InMemoryServerAdapter('h_trunc');
    const hugeChunkA = '中文日志行。'.repeat(1_200); // 1800 * 6? 6 Chinese chars = 18 bytes * 1200 = 21600 bytes
    const hugeChunkB = '🚀'.repeat(100) + 'TAIL_MARKER_测试完成🎉';

    let releaseTurn!: () => void;
    const gate = new Promise<void>((r) => {
      releaseTurn = r;
    });

    const rt = scriptedRuntime({
      id: 'progress-rt',
      turn: async (t) => {
        t.say(hugeChunkA);
        t.say(hugeChunkB);
        await gate;
      },
    });
    const host = new HostRuntime({
      hostId: 'h_trunc',
      aichatHome: home,
      server,
      runtime: new OarRuntimeAdapter({ registry: createRuntimeRegistry([rt]) }),
      store,
      progressIntervalMs: 30,
      ackRetryDelayMs: 10,
      outboxPollIntervalMs: 50,
    });
    await host.start();
    await host.waitForIdle();

    server.emitTrigger(makeTrigger({ deliveryId: 'del_trunc_e2e', botId: 'bot_t' }));
    await waitForCondition(() => server.progressFrames.length >= 1);

    const prog = server.progressFrames[0];
    assert.ok(Buffer.byteLength(prog.text, 'utf8') <= MAX_PROGRESS_TEXT_BYTES);
    assert.ok(prog.text.startsWith(PROGRESS_TRUNCATION_PREFIX));
    assert.ok(prog.text.endsWith('TAIL_MARKER_测试完成🎉'));
    assert.equal(hasNoLoneSurrogates(prog.text), true);
    assert.equal(prog.text.includes('\uFFFD'), false);

    releaseTurn();
    await host.waitForIdle();

    const finalSub = server.httpResultSubmissions.find((s) => s.runId === prog.runId);
    assert.ok(finalSub);
    assert.equal(finalSub.state, 'COMPLETED');
    if (finalSub.state === 'COMPLETED') {
      assert.equal(finalSub.result.body.text, hugeChunkA + hugeChunkB);
    }

    await host.stop();
    store.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ============================================================================
// #607 Test 4: Progress send failures are silently swallowed without blocking
// terminal HTTP commit or entering SQLite outbox; finally deterministically
// unsubscribes observer and clears timer on normal, failed, and aborted runs.
// ============================================================================
test('#607 Test 4: Send error never blocks terminal HTTP or touches outbox; finally cleans up on complete, fail, and abort', async () => {
  const home = makeTempHome('cleanup');
  try {
    const store = new HostStateStore(join(home, 'host.sqlite'));
    const server = new InMemoryServerAdapter('h_cleanup');

    let progressAttempts = 0;
    server.scriptProgressHandler((progress) => {
      progressAttempts += 1;
      if (progressAttempts === 1) {
        // Synchronous throw on first attempt
        throw new Error('Simulated synchronous WS send failure');
      }
      if (progressAttempts === 2) {
        // Asynchronous rejection on second attempt
        return Promise.reject(new Error('Simulated async WS socket closed'));
      }
      // Subsequent attempts succeed
      void progress;
    });

    let unsubscribeCount = 0;
    const leakedObservers: EventObserver[] = [];
    let releaseCompleteTurn!: () => void;
    const completeGate = new Promise<void>((r) => {
      releaseCompleteTurn = r;
    });
    let releaseAbortTurn!: () => void;
    const abortTurnStarted = new Promise<void>((r) => {
      releaseAbortTurn = r;
    });

    const baseScripted = scriptedRuntime({
      id: 'progress-rt',
      turn: async (t) => {
        if (t.input === 'run-with-send-errors') {
          t.say('段1');
          await waitMs(50);
          t.say('段2');
          await completeGate;
          return;
        }
        if (t.input === 'run-that-fails') {
          t.say('出错前的文本');
          await waitMs(45);
          throw new Error('boom inside runtime');
        }
        if (t.input === 'run-that-aborts') {
          t.say('取消前的文本');
          releaseAbortTurn();
          await new Promise<void>((resolve) => {
            if (t.signal.aborted) {
              resolve();
              return;
            }
            t.signal.addEventListener('abort', () => resolve(), { once: true });
          });
        }
      },
    });

    const spyRuntime = defineRuntime({
      id: 'progress-rt',
      brand: { name: 'Cleanup Spy', icon: null },
      session: async (installation, options) => {
        const real = await baseScripted.session(installation, options);
        const wrapped: Session = {
          ...real,
          events: (observer, opts) => {
            leakedObservers.push(observer);
            const realUnsub = real.events(observer, opts);
            return () => {
              unsubscribeCount += 1;
              realUnsub();
            };
          },
        };
        return wrapped;
      },
    });

    const adapter = new OarRuntimeAdapter({
      registry: createRuntimeRegistry([spyRuntime]),
    });
    const host = new HostRuntime({
      hostId: 'h_cleanup',
      aichatHome: home,
      server,
      runtime: adapter,
      store,
      progressIntervalMs: 25,
      ackRetryDelayMs: 10,
      outboxPollIntervalMs: 50,
    });
    await host.start();
    await host.waitForIdle();

    // Case A: sendProgress throws sync + rejects async -> must NOT block completion or write outbox
    server.emitTrigger(
      makeTrigger({
        deliveryId: 'del_err_tol',
        botId: 'bot_c',
        text: 'run-with-send-errors',
      }),
    );
    await waitForCondition(() => progressAttempts >= 2);
    releaseCompleteTurn();
    await host.waitForIdle();

    assert.equal(unsubscribeCount, 1, 'Observer must be unsubscribed after normal completion');
    const recA = store.getDelivery('del_err_tol')!;
    assert.equal(recA.state, 'COMPLETED');
    assert.equal(recA.resultText, '段1段2');
    assert.equal(recA.outboxPending, false, 'Normal terminal HTTP commit succeeded');
    assert.equal(store.listPendingOutbox(Date.now() + 60_000).length, 0);
    assert.deepEqual(store.listTableNames(), [
      'bot_sessions',
      'deliveries_and_runs',
      'host_meta',
    ]);

    // Case B: Runtime throws error -> observer unsubscribed & timer cleared in finally
    const framesBeforeB = server.progressFrames.length;
    server.emitTrigger(
      makeTrigger({
        deliveryId: 'del_fail_clean',
        botId: 'bot_c',
        text: 'run-that-fails',
      }),
    );
    await host.waitForIdle();
    assert.equal(unsubscribeCount, 2, 'Observer must be unsubscribed after failed turn');
    const framesRightAfterB = server.progressFrames.length;
    assert.ok(framesRightAfterB >= framesBeforeB);
    await waitMs(80);
    assert.equal(
      server.progressFrames.length,
      framesRightAfterB,
      'No late progress frames may fire after failed turn finally',
    );

    // Case C: Active run cancelled via run.cancel -> observer unsubscribed & timer cleared in finally
    server.emitTrigger(
      makeTrigger({
        deliveryId: 'del_abort_clean',
        botId: 'bot_c',
        text: 'run-that-aborts',
      }),
    );
    await abortTurnStarted;
    await waitForCondition(() => server.progressFrames.length > framesRightAfterB);
    const abortRunId = store.getDelivery('del_abort_clean')!.runId!;
    server.emitRunCancel({ deliveryId: 'del_abort_clean', runId: abortRunId });
    await host.waitForIdle();

    assert.equal(unsubscribeCount, 3, 'Observer must be unsubscribed after aborted turn');
    const framesAfterAbort = server.progressFrames.length;

    // Even if a buggy runtime invokes a stale observer after finally, HostRuntime ignores it
    for (const staleObs of leakedObservers) {
      staleObs({
        kind: 'text_delta',
        text: 'LATE_AFTER_FINALLY',
        sessionId: 'any',
        agentPath: [],
        seq: 999_999,
        receivedAt: Date.now(),
      } as Event);
    }
    await waitMs(80);
    assert.equal(
      server.progressFrames.length,
      framesAfterAbort,
      'No late progress frames may fire after abort finally',
    );

    await host.stop();
    store.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ============================================================================
// #607 Test 5: Real /ws/host wire frame verification via HttpWsServerAdapter
// ensures exact v:2 envelope { v: 2, type: 'run.progress', payload: { runId, chunkSeq, text } }.
// ============================================================================
test('#607 Test 5: HttpWsServerAdapter emits exact /ws/host v:2 run.progress JSON wire envelope', async () => {
  const receivedFrames: Array<Record<string, unknown>> = [];

  const httpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.url === '/api/v2/host/session') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          hostId: 'h_ws_prog',
          accessToken: 'tok_ws_prog',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          capabilities: { replyInlineMaxBytes: 4096 },
        }),
      );
      return;
    }
    if (req.url === '/api/v2/realtime/tickets') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ticket: 'tkt_ws_prog' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({ server: httpServer, path: '/ws/host' });
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      receivedFrames.push(frame);
      if (frame.type === 'ws.auth') {
        ws.send(
          JSON.stringify({
            v: 2,
            type: 'ws.ready',
            payload: {
              actorId: 'h_ws_prog',
              actorType: 'HOST',
              connectionEpoch: 'ep_wire_1',
              heartbeatIntervalMs: 25_000,
            },
          }),
        );
      }
    });
  });

  await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
  const addr = httpServer.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  const adapter = new HttpWsServerAdapter({
    serverUrl: `http://127.0.0.1:${port}`,
    hostId: 'h_ws_prog',
    hostSecret: 'hs_ws_prog',
  });

  try {
    const connected = new Promise<number>((resolve) => {
      adapter.onConnected(info => resolve(info.replyInlineMaxBytes));
    });

    await adapter.connect();
    assert.equal(await connected, 4096);

    await adapter.sendProgress({
      runId: 'run_01JPROG000000000000000001',
      chunkSeq: 2,
      text: '已完成日志检索，共定位 2 处异常：\n1. 连接池等待超时',
    });

    await waitForCondition(() => receivedFrames.some((f) => f.type === 'run.progress'));
    const progressFrame = receivedFrames.find((f) => f.type === 'run.progress')!;
    assert.deepEqual(progressFrame, {
      v: 2,
      type: 'run.progress',
      payload: {
        runId: 'run_01JPROG000000000000000001',
        chunkSeq: 2,
        text: '已完成日志检索，共定位 2 处异常：\n1. 连接池等待超时',
      },
    });
    assert.equal('requestId' in progressFrame, false);

    // Also verify HttpWsServerAdapter enforces <= 16 KiB UTF-8 truncation on outbound wire frames
    await adapter.sendProgress({
      runId: 'run_01JPROG000000000000000001',
      chunkSeq: 3,
      text: '前文'.repeat(3_000) + '🚀结尾',
    });
    await waitForCondition(
      () => receivedFrames.filter((f) => f.type === 'run.progress').length >= 2,
    );
    const truncWireFrame = receivedFrames.filter((f) => f.type === 'run.progress')[1] as {
      v: number;
      type: string;
      payload: { runId: string; chunkSeq: number; text: string };
    };
    assert.equal(truncWireFrame.v, 2);
    assert.equal(truncWireFrame.payload.chunkSeq, 3);
    assert.ok(Buffer.byteLength(truncWireFrame.payload.text, 'utf8') <= MAX_PROGRESS_TEXT_BYTES);
    assert.ok(truncWireFrame.payload.text.startsWith(PROGRESS_TRUNCATION_PREFIX));
    assert.ok(truncWireFrame.payload.text.endsWith('🚀结尾'));
    assert.equal(hasNoLoneSurrogates(truncWireFrame.payload.text), true);

    // After disconnect, sendProgress rejects cleanly (caller swallows silently)
    await adapter.disconnect();
    await assert.rejects(
      () =>
        adapter.sendProgress({
          runId: 'run_01JPROG000000000000000001',
          chunkSeq: 3,
          text: 'disconnected',
        }),
      /socket not ready/,
    );
  } finally {
    await adapter.disconnect().catch(() => {});
    for (const client of wss.clients) {
      client.terminate();
    }
    await new Promise<void>((r) => wss.close(() => r()));
    await new Promise<void>((r) => httpServer.close(() => r()));
  }
});
