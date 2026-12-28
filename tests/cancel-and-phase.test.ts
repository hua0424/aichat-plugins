import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  classifyTool,
  createRuntimeRegistry,
  defineRuntime,
  type AgentStatus,
  type Session,
  type SessionOptions,
} from '@botiverse/oar';
import { createSessionKernel, sealSession } from '@botiverse/oar/kernel';
import { scriptedRuntime } from '@botiverse/oar/testing';
import { WebSocketServer } from 'ws';
import { HttpWsServerAdapter } from '../src/adapters/http-ws-server-adapter.js';
import { OarRuntimeAdapter, resolvePhase } from '../src/adapters/oar-runtime-adapter.js';
import { HostRuntime } from '../src/core/host-runtime.js';
import { HostStateStore } from '../src/core/host-state-store.js';
import {
  RUN_PHASES,
  AttachmentDownloadError,
  type BotTrigger,
  type HostServerPort,
  type RunCancel,
  type RunPhase,
  type TriggerScope,
} from '../src/ports/host-server-port.js';
import { InMemoryServerAdapter } from './fakes/in-memory-server-adapter.js';

function makeTempHome(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `aichat-617-${prefix}-`));
}

function makeTrigger(
  overrides: Partial<BotTrigger> & {
    deliveryId: string;
    botId: string;
    scope?: TriggerScope;
    seq?: string;
    text?: string;
  },
): BotTrigger {
  const {
    text = 'hello',
    seq = '1',
    scope = { kind: 'group', groupId: 'rm_grp_617', topicId: null },
    ...rest
  } = overrides;
  return {
    ownerAccountId: 'u_owner_01',
    roomId: scope.kind === 'group' ? scope.groupId : 'rm_direct_617',
    scope,
    frameworkId: 'claude',
    modelId: null,
    reasoningEffort: null,
    persona: null,
    contextGeneration: '1',
    targetMemberEpoch: 1,
    connectionEpoch: 'ep_1',
    handoverDeadline: new Date(Date.now() + 60_000).toISOString(),
    triggerUserId: 'u_owner_01',
    message: {
      messageId: `msg_${overrides.deliveryId}`,
      seq,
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
// #617 Test 1: QUEUED short-circuit cancellation — does not fetch /context,
// does not download attachments, does not call OAR, records local CANCELLED
// with outbox_pending = 0, preserves last_absorbed_seq, and cleans active map.
// ============================================================================
test('#617 Test 1: QUEUED run cancelled before FIFO head short-circuits without /context, OAR, outbox, or watermark advance', async () => {
  const home = makeTempHome('queued-cancel');
  try {
    const store = new HostStateStore(join(home, 'host.sqlite'));
    const server = new InMemoryServerAdapter('h_617_q');

    const roomKey = 'group:rm_grp_617:main';
    store.upsertSession({
      botId: 'bot_q',
      roomKey,
      contextGeneration: '1',
      memberEpoch: 1,
      frameworkId: 'claude',
      nativeSessionId: 'sess_q_existing',
      cwd: join(home, 'workspaces', 'bot_q', 'group', 'rm_grp_617', 'main'),
      lastModelId: null,
      lastReasoningEffort: null,
      lastAbsorbedSeq: 10,
    });

    let turn1StartedResolve!: () => void;
    const turn1Started = new Promise<void>((r) => {
      turn1StartedResolve = r;
    });
    let releaseTurn1!: () => void;
    const turn1Gate = new Promise<void>((r) => {
      releaseTurn1 = r;
    });

    const executedPrompts: string[] = [];
    const rt = scriptedRuntime({
      id: 'claude',
      turn: async (t) => {
        executedPrompts.push(t.input);
        turn1StartedResolve();
        await turn1Gate;
        t.say('turn-1-ok');
      },
    });
    const adapter = new OarRuntimeAdapter({
      registry: createRuntimeRegistry([rt]),
    });

    const host = new HostRuntime({
      hostId: 'h_617_q',
      aichatHome: home,
      server,
      runtime: adapter,
      store,
      ackRetryDelayMs: 10,
      outboxPollIntervalMs: 50,
    });
    await host.start();
    await host.waitForIdle();

    // Run 1 occupies the per-(botId, roomKey) FIFO slot
    server.emitTrigger(
      makeTrigger({
        deliveryId: 'del_q_1',
        botId: 'bot_q',
        seq: '15',
        text: 'first-turn',
      }),
    );
    await turn1Started;

    // Run 2 arrives with an IMAGE attachment and waits in QUEUED behind Run 1
    server.setAttachment('del_q_2', 'att_q_2', Buffer.from('png-bytes'));
    server.emitTrigger(
      makeTrigger({
        deliveryId: 'del_q_2',
        botId: 'bot_q',
        seq: '20',
        message: {
          messageId: 'msg_del_q_2',
          seq: '20',
          senderId: 'u_owner_01',
          senderType: 'HUMAN',
          kind: 'IMAGE',
          body: {
            attachmentId: 'att_q_2',
            fileName: 'shot.png',
            contentType: 'image/png',
            byteSize: 9,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
          mentions: [],
          committedAt: new Date().toISOString(),
        },
      }),
    );
    await waitForCondition(() => store.getDelivery('del_q_2')?.state === 'QUEUED');
    assert.equal(host.activeEntryCount, 2);

    // Cancel QUEUED Run 2 (and verify unknown deliveryId is silently ignored)
    server.emitRunCancel({ deliveryId: 'del_q_2', runId: store.getDelivery('del_q_2')!.runId! });
    server.emitRunCancel({ deliveryId: 'del_never_seen' });

    releaseTurn1();
    await host.waitForIdle();

    // Run 1 completed normally and advanced watermark to 15
    assert.equal(store.getDelivery('del_q_1')?.state, 'COMPLETED');
    assert.equal(store.getSession('bot_q', roomKey, '1', 1)?.lastAbsorbedSeq, 15);

    // Run 2 short-circuited cleanly
    const rec2 = store.getDelivery('del_q_2')!;
    assert.equal(rec2.state, 'CANCELLED');
    assert.equal(rec2.resultState, 'CANCELLED');
    assert.equal(rec2.outboxPending, false);
    assert.ok(rec2.finishedAt !== null);

    // No /context fetch, no attachment download, no OAR execution, no HTTP result submission
    assert.equal(
      server.contextRequests.some((r) => r.deliveryId === 'del_q_2'),
      false,
      'QUEUED cancelled run must never call fetchDeliveryContext',
    );
    assert.equal(
      server.attachmentDownloads.some((d) => d.deliveryId === 'del_q_2'),
      false,
      'QUEUED cancelled run must never download attachments',
    );
    assert.equal(executedPrompts.length, 1, 'OAR executeTurn must run only for Run 1');
    assert.equal(
      server.httpResultSubmissions.some((s) => s.runId === rec2.runId),
      false,
      'Cancelled run must not send redundant HTTP terminal result',
    );
    assert.equal(store.listPendingOutbox(Date.now() + 60_000).length, 0);
    assert.equal(host.activeEntryCount, 0);

    await host.stop();
    store.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ============================================================================
// #617 Test 2: Cancellation during context-fetch window (both normal & error)
// and during active RUNNING execution records local CANCELLED (outbox_pending=0,
// preserves last_absorbed_seq, never FAILED, single abort call, finally cleans map).
// ============================================================================
test('#617 Test 2: Context-window short-circuit and in-flight cancel record local CANCELLED without outbox, FAILED, or double-abort', async () => {
  const home = makeTempHome('inflight-cancel');
  try {
    const store = new HostStateStore(join(home, 'host.sqlite'));
    const server = new InMemoryServerAdapter('h_617_run');

    const roomKey = 'group:rm_grp_617:main';
    store.upsertSession({
      botId: 'bot_r',
      roomKey,
      contextGeneration: '1',
      memberEpoch: 1,
      frameworkId: 'claude',
      nativeSessionId: 'sess_r_existing',
      cwd: join(home, 'workspaces', 'bot_r', 'group', 'rm_grp_617', 'main'),
      lastModelId: null,
      lastReasoningEffort: null,
      lastAbsorbedSeq: 10,
    });

    let abortCalls = 0;
    let oarTurnCalls = 0;
    let runningTurnStartedResolve!: () => void;
    const runningTurnStarted = new Promise<void>((r) => {
      runningTurnStartedResolve = r;
    });

    const baseScripted = scriptedRuntime({
      id: 'claude',
      turn: async (t) => {
        oarTurnCalls += 1;
        runningTurnStartedResolve();
        await new Promise<void>((resolve) => {
          if (t.signal.aborted) {
            resolve();
            return;
          }
          t.signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    });
    const spyRuntime = defineRuntime({
      id: 'claude',
      brand: { name: 'Claude Spy', icon: null },
      session: async (installation, options) => {
        const real = await baseScripted.session(installation, options);
        const wrapped: Session = {
          ...real,
          abort: async () => {
            abortCalls += 1;
            return real.abort();
          },
        };
        return wrapped;
      },
    });

    const host = new HostRuntime({
      hostId: 'h_617_run',
      aichatHome: home,
      server,
      runtime: new OarRuntimeAdapter({ registry: createRuntimeRegistry([spyRuntime]) }),
      store,
      ackRetryDelayMs: 10,
      outboxPollIntervalMs: 50,
    });
    await host.start();
    await host.waitForIdle();

    // Case A: Cancelled while awaiting fetchDeliveryContext (normal resolution) -> short-circuit before executeTurn
    server.scriptContextHandler(async (deliveryId, afterSeq) => {
      if (deliveryId === 'del_ctx_ok') {
        server.emitRunCancel({ deliveryId });
      }
      if (deliveryId === 'del_ctx_throw') {
        server.emitRunCancel({ deliveryId });
        throw new Error('simulated HTTP 500 during context fetch');
      }
      return {
        deliveryId,
        roomId: 'rm_grp_617',
        roomType: 'GROUP',
        roomName: 'Dev Group',
        botId: 'bot_r',
        botDisplayName: 'Bot R',
        triggerSenderId: 'u_owner_01',
        triggerSenderDisplayName: 'Owner',
        triggerMessageSeq: '25',
        effectiveAfterSeq: String(afterSeq),
        targetMemberEpoch: '1',
        promptTemplate: '{{currentMessage}}',
        contextMessages: [],
        quotedMessage: null,
      };
    });

    server.emitTrigger(
      makeTrigger({ deliveryId: 'del_ctx_ok', botId: 'bot_r', seq: '25', text: 'ctx-ok' }),
    );
    await host.waitForIdle();

    const recCtxOk = store.getDelivery('del_ctx_ok')!;
    assert.equal(recCtxOk.state, 'CANCELLED');
    assert.equal(recCtxOk.resultState, 'CANCELLED');
    assert.equal(recCtxOk.outboxPending, false);
    assert.equal(oarTurnCalls, 0, 'Cancelled during /context must never invoke executeTurn');
    assert.equal(server.httpResultSubmissions.length, 0);
    assert.equal(store.getSession('bot_r', roomKey, '1', 1)?.lastAbsorbedSeq, 10);
    assert.equal(host.activeEntryCount, 0);

    // Case B: Cancelled while fetchDeliveryContext throws -> catch branch MUST record CANCELLED, never FAILED
    server.emitTrigger(
      makeTrigger({ deliveryId: 'del_ctx_throw', botId: 'bot_r', seq: '26', text: 'ctx-throw' }),
    );
    await host.waitForIdle();

    const recCtxThrow = store.getDelivery('del_ctx_throw')!;
    assert.equal(recCtxThrow.state, 'CANCELLED');
    assert.equal(recCtxThrow.resultState, 'CANCELLED');
    assert.equal(recCtxThrow.failureCode, null);
    assert.equal(recCtxThrow.outboxPending, false);
    assert.equal(oarTurnCalls, 0);
    assert.equal(server.httpResultSubmissions.length, 0);
    assert.equal(store.getSession('bot_r', roomKey, '1', 1)?.lastAbsorbedSeq, 10);
    assert.equal(host.activeEntryCount, 0);

    // Case C: Cancelled mid-execution inside OAR executeTurn -> single session.abort(), local CANCELLED
    server.emitTrigger(
      makeTrigger({ deliveryId: 'del_running', botId: 'bot_r', seq: '30', text: 'long-task' }),
    );
    await runningTurnStarted;
    assert.equal(host.activeEntryCount, 1);

    const runningRunId = store.getDelivery('del_running')!.runId!;
    server.emitRunCancel({ deliveryId: 'del_running', runId: runningRunId });
    // Duplicate run.cancel is idempotent
    server.emitRunCancel({ deliveryId: 'del_running', runId: runningRunId });
    await host.waitForIdle();

    assert.equal(oarTurnCalls, 1);
    assert.equal(abortCalls, 1, 'AbortSignal must trigger session.abort() strictly once (no double-abort)');
    const recRunning = store.getDelivery('del_running')!;
    assert.equal(recRunning.state, 'CANCELLED');
    assert.equal(recRunning.resultState, 'CANCELLED');
    assert.equal(recRunning.outboxPending, false);
    assert.equal(server.httpResultSubmissions.length, 0);
    assert.equal(store.listPendingOutbox(Date.now() + 60_000).length, 0);
    assert.equal(
      store.getSession('bot_r', roomKey, '1', 1)?.lastAbsorbedSeq,
      10,
      'Cancelled run must never advance last_absorbed_seq',
    );
    assert.equal(host.activeEntryCount, 0, 'finally must delete deliveryId from active map');

    await host.stop();
    store.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ============================================================================
// #617 Test 3: Normal abort retains in-memory session for follow-up turns;
// 10s abortFallback producing `exited` or `released` immediately evicts memory
// `#sessions` cache while preserving SQLite `native_session_id` for resume.
// ============================================================================
test('#617 Test 3: Normal abort keeps memory session; exited/released evicts cache while retaining SQLite native_session_id for resume', async () => {
  // Subcase A: Normal abort (no exited/released) retains in-memory session handle
  {
    const home = makeTempHome('keep-session');
    try {
      const store = new HostStateStore(join(home, 'host.sqlite'));
      const server = new InMemoryServerAdapter('h_617_keep');
      const openedResumes: Array<string | undefined> = [];
      let disposeCalls = 0;

      let turn2StartedResolve!: () => void;
      const turn2Started = new Promise<void>((r) => {
        turn2StartedResolve = r;
      });

      const baseScripted = scriptedRuntime({
        id: 'claude',
        turn: async (t) => {
          if (t.input.includes('turn-2-abort')) {
            turn2StartedResolve();
            await new Promise<void>((resolve) => {
              if (t.signal.aborted) {
                resolve();
                return;
              }
              t.signal.addEventListener('abort', () => resolve(), { once: true });
            });
            return;
          }
          t.say(`ok:${t.input}`);
        },
      });
      const rt = defineRuntime({
        id: 'claude',
        brand: { name: 'Claude Keep', icon: null },
        session: async (installation, options: SessionOptions) => {
          openedResumes.push(options.resume);
          const real = await baseScripted.session(installation, options);
          return {
            ...real,
            dispose: async () => {
              disposeCalls += 1;
              return real.dispose();
            },
          };
        },
      });

      const host = new HostRuntime({
        hostId: 'h_617_keep',
        aichatHome: home,
        server,
        runtime: new OarRuntimeAdapter({ registry: createRuntimeRegistry([rt]) }),
        store,
        ackRetryDelayMs: 10,
        outboxPollIntervalMs: 50,
      });
      await host.start();
      await host.waitForIdle();

      const roomKey = 'group:rm_grp_617:main';

      // Turn 1: creates warm session
      server.emitTrigger(makeTrigger({ deliveryId: 'del_k1', botId: 'bot_k', seq: '1', text: 'turn-1' }));
      await host.waitForIdle();
      const sess1 = store.getSession('bot_k', roomKey, '1', 1)!;
      assert.equal(openedResumes.length, 1);

      // Turn 2: normal abort -> no exited/released -> memory session MUST remain cached
      server.emitTrigger(makeTrigger({ deliveryId: 'del_k2', botId: 'bot_k', seq: '2', text: 'turn-2-abort' }));
      await turn2Started;
      server.emitRunCancel({ deliveryId: 'del_k2' });
      await host.waitForIdle();

      assert.equal(disposeCalls, 0, 'Normal abort must NOT evict or dispose memory session');
      assert.equal(store.getDelivery('del_k2')?.state, 'CANCELLED');
      assert.equal(store.getSession('bot_k', roomKey, '1', 1)?.nativeSessionId, sess1.nativeSessionId);
      assert.equal(store.getSession('bot_k', roomKey, '1', 1)?.lastAbsorbedSeq, 1);

      // Turn 3: reuses the exact in-memory session without re-opening
      server.emitTrigger(makeTrigger({ deliveryId: 'del_k3', botId: 'bot_k', seq: '3', text: 'turn-3' }));
      await host.waitForIdle();
      assert.equal(openedResumes.length, 1, 'Follow-up turn after normal abort must reuse cached session');
      assert.equal(store.getDelivery('del_k3')?.state, 'COMPLETED');
      assert.equal(store.getSession('bot_k', roomKey, '1', 1)?.lastAbsorbedSeq, 3);

      await host.stop();
      store.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  // Subcase B: 10s abortFallback produces `exited` -> evicts memory cache, preserves SQLite native_session_id, next turn resumes
  {
    const home = makeTempHome('fallback-exited');
    try {
      const store = new HostStateStore(join(home, 'host.sqlite'));
      const server = new InMemoryServerAdapter('h_617_exit');
      const openedResumes: Array<string | undefined> = [];
      let disposeCalls = 0;

      let turn2StartedResolve!: () => void;
      const turn2Started = new Promise<void>((r) => {
        turn2StartedResolve = r;
      });

      const baseScripted = scriptedRuntime({
        id: 'claude',
        turn: async (t) => {
          if (t.input.includes('turn-2-hang')) {
            turn2StartedResolve();
            await new Promise<void>((resolve) => {
              t.signal.addEventListener(
                'abort',
                () => {
                  // Simulate OAR's 10s abortFallback killing the hung child process -> `exited` record
                  t.exit(137);
                  resolve();
                },
                { once: true },
              );
            });
            return;
          }
          t.say(`ok:${t.input}`);
        },
      });
      const rt = defineRuntime({
        id: 'claude',
        brand: { name: 'Claude ExitFallback', icon: null },
        session: async (installation, options: SessionOptions) => {
          openedResumes.push(options.resume);
          const real = await baseScripted.session(installation, options);
          return {
            ...real,
            dispose: async () => {
              disposeCalls += 1;
              return real.dispose();
            },
          };
        },
      });

      const host = new HostRuntime({
        hostId: 'h_617_exit',
        aichatHome: home,
        server,
        runtime: new OarRuntimeAdapter({ registry: createRuntimeRegistry([rt]) }),
        store,
        ackRetryDelayMs: 10,
        outboxPollIntervalMs: 50,
      });
      await host.start();
      await host.waitForIdle();

      const roomKey = 'group:rm_grp_617:main';

      // Turn 1
      server.emitTrigger(makeTrigger({ deliveryId: 'del_e1', botId: 'bot_e', seq: '1', text: 'turn-1' }));
      await host.waitForIdle();
      const sessId = store.getSession('bot_e', roomKey, '1', 1)!.nativeSessionId;
      assert.equal(openedResumes.length, 1);

      // Turn 2: cancelled -> abortFallback produces `exited` record -> evicts memory cache
      server.emitTrigger(makeTrigger({ deliveryId: 'del_e2', botId: 'bot_e', seq: '2', text: 'turn-2-hang' }));
      await turn2Started;
      server.emitRunCancel({ deliveryId: 'del_e2' });
      await host.waitForIdle();

      assert.equal(disposeCalls, 1, 'exited record on abort must immediately evict cached session');
      assert.equal(store.getDelivery('del_e2')?.state, 'CANCELLED');
      assert.equal(store.getDelivery('del_e2')?.outboxPending, false);
      assert.equal(
        store.getSession('bot_e', roomKey, '1', 1)?.nativeSessionId,
        sessId,
        'SQLite native_session_id must be preserved after eviction',
      );
      assert.equal(store.getSession('bot_e', roomKey, '1', 1)?.lastAbsorbedSeq, 1);

      // Turn 3: opens new Session with resume === sessId
      server.emitTrigger(makeTrigger({ deliveryId: 'del_e3', botId: 'bot_e', seq: '3', text: 'turn-3-resume' }));
      await host.waitForIdle();
      assert.equal(openedResumes.length, 2);
      assert.equal(openedResumes[1], sessId);
      assert.equal(store.getDelivery('del_e3')?.state, 'COMPLETED');
      assert.equal(store.getSession('bot_e', roomKey, '1', 1)?.lastAbsorbedSeq, 3);

      await host.stop();
      store.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  // Subcase C: 10s abortFallback produces `released` (shared process, e.g. OpenCode) ->
  // evicts memory cache while preserving SQLite native_session_id for next turn's resume.
  {
    const home = makeTempHome('fallback-released');
    try {
      const store = new HostStateStore(join(home, 'host.sqlite'));
      const server = new InMemoryServerAdapter('h_617_rel');
      const openedResumes: Array<string | undefined> = [];
      let disposeCalls = 0;

      let turn2StartedResolve!: () => void;
      const turn2Started = new Promise<void>((r) => {
        turn2StartedResolve = r;
      });

      const releaseRuntime = defineRuntime({
        id: 'opencode',
        brand: { name: 'OpenCode Shared Release', icon: null },
        session: async (_installation, options: SessionOptions) => {
          openedResumes.push(options.resume);
          const kernel = createSessionKernel(options.resume ?? 'oc_shared_sess_1');
          kernel.opened({ requested: 'shared', placement: 'shared' });
          let active = false;
          return sealSession({
            id: kernel.sessionId,
            capabilities: { queue: { durable: false }, attribution: 'none', images: false },
            prompt: async (input, inputOptions) =>
              kernel.control({ kind: 'prompt', input, ...inputOptions }, () => {
                active = true;
                if (input.includes('turn-2-release')) {
                  turn2StartedResolve();
                } else {
                  setImmediate(() => {
                    active = false;
                    kernel.frame({
                      type: 'mock/text',
                      native: {},
                      events: [{ kind: 'text_delta', text: `resumed:${input}` }],
                    });
                    kernel.frame({
                      type: 'mock/end',
                      native: {},
                      events: [{ kind: 'turn_ended', outcome: { kind: 'completed' } }],
                    });
                  });
                }
                return { kind: 'accepted' };
              }),
            abort: async () =>
              kernel.control({ kind: 'abort' }, (req) => {
                if (!active) {
                  return { kind: 'rejected', code: 'no_active_turn', reason: 'idle' };
                }
                active = false;
                setImmediate(() => {
                  // Simulate OAR's 10s abortFallback releasing a shared session (`released` record)
                  kernel.respond(req.id, {
                    kind: 'released',
                    reason: 'abort_fallback',
                    nativeTurnMayContinue: true,
                    workStartedAfterCleanupMayContinue: true,
                  });
                });
                return { kind: 'accepted' };
              }),
            queue: async (input, inputOptions) =>
              kernel.control({ kind: 'queue', input, ...inputOptions }, () => ({
                kind: 'rejected',
                code: 'unsupported',
                reason: 'queue not used in test',
              })),
            rawEvents: (obs, cur) => kernel.rawEvents(obs, cur),
            records: () => kernel.records(),
            graph: () => kernel.graph(),
            dispose: async () => {
              disposeCalls += 1;
              await kernel.dispose(async () => {
                kernel.processExited(0);
              });
            },
          });
        },
        installation: async () => ({ kind: 'available', via: 'bundled' }),
      });

      const host = new HostRuntime({
        hostId: 'h_617_rel',
        aichatHome: home,
        server,
        runtime: new OarRuntimeAdapter({ registry: createRuntimeRegistry([releaseRuntime]) }),
        store,
        ackRetryDelayMs: 10,
        outboxPollIntervalMs: 50,
      });
      await host.start();
      await host.waitForIdle();

      const roomKey = 'group:rm_grp_617:main';

      // Turn 1
      server.emitTrigger(
        makeTrigger({
          deliveryId: 'del_rel_1',
          botId: 'bot_rel',
          frameworkId: 'opencode',
          seq: '1',
          text: 'turn-1',
        }),
      );
      await host.waitForIdle();
      assert.equal(openedResumes.length, 1);
      assert.equal(store.getSession('bot_rel', roomKey, '1', 1)?.nativeSessionId, 'oc_shared_sess_1');

      // Turn 2: cancelled -> emits `released` -> evicts memory cache, keeps SQLite native_session_id
      server.emitTrigger(
        makeTrigger({
          deliveryId: 'del_rel_2',
          botId: 'bot_rel',
          frameworkId: 'opencode',
          seq: '2',
          text: 'turn-2-release',
        }),
      );
      await turn2Started;
      server.emitRunCancel({ deliveryId: 'del_rel_2' });
      await host.waitForIdle();

      assert.equal(disposeCalls, 1, 'released record on abort must immediately evict cached session');
      assert.equal(store.getDelivery('del_rel_2')?.state, 'CANCELLED');
      assert.equal(store.getDelivery('del_rel_2')?.outboxPending, false);
      assert.equal(store.getSession('bot_rel', roomKey, '1', 1)?.nativeSessionId, 'oc_shared_sess_1');
      assert.equal(store.getSession('bot_rel', roomKey, '1', 1)?.lastAbsorbedSeq, 1);

      // Turn 3: re-opens with resume === 'oc_shared_sess_1'
      server.emitTrigger(
        makeTrigger({
          deliveryId: 'del_rel_3',
          botId: 'bot_rel',
          frameworkId: 'opencode',
          seq: '3',
          text: 'turn-3-after-release',
        }),
      );
      await host.waitForIdle();
      assert.equal(openedResumes.length, 2);
      assert.equal(openedResumes[1], 'oc_shared_sess_1');
      assert.equal(store.getDelivery('del_rel_3')?.state, 'COMPLETED');
      assert.equal(store.getSession('bot_rel', roomKey, '1', 1)?.lastAbsorbedSeq, 3);

      await host.stop();
      store.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

// ============================================================================
// #617 Test 4: 14-enum resolvePhase mapping (incl. wait & non-running -> undefined)
// with zero inputJson passed to classifyTool; 2.5s throttled phase-only & mixed
// reporting (no 0s initial frame); HttpWsServerAdapter run.cancel & run.progress(phase) wire checks.
// ============================================================================
test('#617 Test 4: 14-enum resolvePhase without inputJson, 2.5s phase reporting without 0s frame, and WS wire frames', async () => {
  // Part A: Pure resolvePhase 14-enum mapping + strict 2-arg classifyTool security invariant
  assert.equal(RUN_PHASES.length, 14);

  const fakeSessionWithStatus = (value: AgentStatus): Pick<Session, 'status'> => ({
    status: () => ({ value, seq: 1 }),
  });

  // Non-running statuses -> undefined
  assert.equal(resolvePhase(fakeSessionWithStatus({ kind: 'idle' }), 'claude'), undefined);
  assert.equal(
    resolvePhase(fakeSessionWithStatus({ kind: 'idle', released: true }), 'claude'),
    undefined,
  );

  // 4 string RunningPhase values
  const seenPhases = new Set<RunPhase>();
  for (const strPhase of ['waiting_model', 'thinking', 'responding', 'compacting'] as const) {
    const resolved = resolvePhase(
      fakeSessionWithStatus({ kind: 'running', sinceSeq: 0, phase: strPhase, lastEventAt: 1 }),
      'claude',
    );
    assert.equal(resolved, strPhase);
    seenPhases.add(resolved!);
  }

  // Non-whitelisted string phase -> undefined
  assert.equal(
    resolvePhase(
      fakeSessionWithStatus({
        kind: 'running',
        sinceSeq: 0,
        phase: 'unknown_future_phase' as unknown as 'thinking',
        lastEventAt: 1,
      }),
      'claude',
    ),
    undefined,
  );

  // 10 ToolActionKind values via classifyTool spy asserting strictly 2 args (NEVER inputJson)
  const toolCases: Array<{ runtimeId: string; tool: string; expected: RunPhase }> = [
    { runtimeId: 'claude', tool: 'Bash', expected: 'run_command' },
    { runtimeId: 'claude', tool: 'Read', expected: 'read_file' },
    { runtimeId: 'claude', tool: 'Edit', expected: 'edit_file' },
    { runtimeId: 'claude', tool: 'Grep', expected: 'search' },
    { runtimeId: 'claude', tool: 'WebSearch', expected: 'web' },
    { runtimeId: 'claude', tool: 'WebFetch', expected: 'fetch' },
    { runtimeId: 'claude', tool: 'Agent', expected: 'subagent' },
    { runtimeId: 'claude', tool: 'mcp__github__search_code', expected: 'mcp' },
    { runtimeId: 'codex', tool: 'sleep', expected: 'wait' },
    { runtimeId: 'claude', tool: 'CustomMysteryTool', expected: 'other' },
  ];

  const classifyArgCounts: number[] = [];
  const spyClassify = (...args: unknown[]) => {
    classifyArgCounts.push(args.length);
    assert.equal(args.length, 2, 'classifyTool MUST be called with strictly 2 args (never inputJson)');
    return classifyTool(args[0] as string, args[1] as string);
  };

  for (const tc of toolCases) {
    const sess = fakeSessionWithStatus({
      kind: 'running',
      sinceSeq: 0,
      phase: { tool: tc.tool, callId: 'call_1' },
      lastEventAt: 1,
    });
    // Verify both with spy and with default real classifyTool
    const viaSpy = resolvePhase(sess, tc.runtimeId, spyClassify);
    const viaDefault = resolvePhase(sess, tc.runtimeId);
    assert.equal(viaSpy, tc.expected);
    assert.equal(viaDefault, tc.expected);
    seenPhases.add(viaDefault!);
  }
  assert.equal(classifyArgCounts.length, toolCases.length);
  assert.equal(seenPhases.size, 14, 'All 14 whitelisted phases must be covered');

  // Part B: End-to-end throttled reporting — no 0s initial frame, empty-text + phase emitted,
  // phase changes emitted, previous text preserved when switching back to a tool phase, zero secret leaks.
  const home = makeTempHome('phase-throttle');
  try {
    const store = new HostStateStore(join(home, 'host.sqlite'));
    const server = new InMemoryServerAdapter('h_617_phase');

    let turnEnteredResolve!: () => void;
    const turnEntered = new Promise<void>((r) => {
      turnEnteredResolve = r;
    });
    let releaseRead!: () => void;
    const readGate = new Promise<void>((r) => {
      releaseRead = r;
    });
    let releaseSay!: () => void;
    const sayGate = new Promise<void>((r) => {
      releaseSay = r;
    });
    let releaseBash!: () => void;
    const bashGate = new Promise<void>((r) => {
      releaseBash = r;
    });

    const rt = scriptedRuntime({
      id: 'claude',
      turn: async (t) => {
        t.think('SECRET_THOUGHT_DO_NOT_LEAK');
        turnEnteredResolve();
        await waitForCondition(() => server.progressFrames.length >= 1);

        await t.tool('Read', JSON.stringify({ file_path: '/etc/shadow' }), async () => {
          await readGate;
          return 'secret-file-contents';
        });

        t.say('已读取配置，开始验证。');
        await sayGate;

        await t.tool('Bash', JSON.stringify({ command: 'cat /root/.ssh/id_rsa' }), async () => {
          await bashGate;
          return 'ok';
        });
      },
    });

    const host = new HostRuntime({
      hostId: 'h_617_phase',
      aichatHome: home,
      server,
      runtime: new OarRuntimeAdapter({ registry: createRuntimeRegistry([rt]) }),
      store,
      progressIntervalMs: 45,
      ackRetryDelayMs: 10,
      outboxPollIntervalMs: 50,
    });
    await host.start();
    await host.waitForIdle();

    server.emitTrigger(makeTrigger({ deliveryId: 'del_p1', botId: 'bot_p', seq: '1', text: 'analyze' }));
    await turnEntered;

    // Immediately after turn entry (before first interval tick): MUST NOT emit 0s initial frame
    assert.equal(server.progressFrames.length, 0, 'Must never emit 0s initial progress frame');

    // Tick 1: empty text + thinking phase
    await waitForCondition(() => server.progressFrames.length >= 1);
    assert.equal(server.progressFrames[0].chunkSeq, 1);
    assert.equal(server.progressFrames[0].text, '');
    assert.equal(server.progressFrames[0].phase, 'thinking');

    // Tick 2: empty text + read_file phase
    await waitForCondition(() => server.progressFrames.some((f) => f.phase === 'read_file'));
    const readFrame = server.progressFrames.find((f) => f.phase === 'read_file')!;
    assert.equal(readFrame.text, '');
    releaseRead();

    // Tick 3: accumulated text + responding phase
    await waitForCondition(() => server.progressFrames.some((f) => f.text === '已读取配置，开始验证。'));
    const respFrame = server.progressFrames.find((f) => f.text === '已读取配置，开始验证。')!;
    assert.equal(respFrame.phase, 'responding');
    releaseSay();

    // Tick 4: switches back to run_command while preserving previously accumulated text
    await waitForCondition(() => server.progressFrames.some((f) => f.phase === 'run_command'));
    const bashFrame = server.progressFrames.find((f) => f.phase === 'run_command')!;
    assert.equal(bashFrame.text, '已读取配置，开始验证。');
    releaseBash();

    await host.waitForIdle();

    // Security check: no reasoning, file paths, or shell commands anywhere in emitted progress frames
    const serialized = JSON.stringify(server.progressFrames);
    assert.equal(serialized.includes('SECRET_THOUGHT'), false);
    assert.equal(serialized.includes('/etc/shadow'), false);
    assert.equal(serialized.includes('id_rsa'), false);

    await host.stop();
    store.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }

  // Part C: Real /ws/host wire protocol verification for `run.cancel` & `run.progress` (with `phase`)
  const receivedFrames: Array<Record<string, unknown>> = [];
  const receivedCancels: RunCancel[] = [];
  let serverSocket: import('ws').WebSocket | null = null;

  const httpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.url === '/api/v2/host/session') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          hostId: 'h_ws_617',
          accessToken: 'tok_ws_617',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          capabilities: { replyInlineMaxBytes: 65_536 },
        }),
      );
      return;
    }
    if (req.url === '/api/v2/realtime/tickets') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ticket: 'tkt_ws_617' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({ server: httpServer, path: '/ws/host' });
  wss.on('connection', (ws) => {
    serverSocket = ws;
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      receivedFrames.push(frame);
      if (frame.type === 'ws.auth') {
        ws.send(
          JSON.stringify({
            v: 2,
            type: 'ws.ready',
            payload: {
              actorId: 'h_ws_617',
              actorType: 'HOST',
              connectionEpoch: 'ep_wire_617',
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

  const wsAdapter = new HttpWsServerAdapter({
    serverUrl: `http://127.0.0.1:${port}`,
    hostId: 'h_ws_617',
    hostSecret: 'hs_ws_617',
  });

  try {
    let connectedResolve!: () => void;
    const connected = new Promise<void>((r) => {
      connectedResolve = r;
    });
    wsAdapter.onConnected(() => connectedResolve());
    wsAdapter.onRunCancel((cancel) => receivedCancels.push(cancel));

    await wsAdapter.connect();
    await connected;

    // Server -> Host: `run.cancel` (both with runId + extra fields, and minimal deliveryId-only)
    serverSocket!.send(
      JSON.stringify({
        v: 2,
        type: 'run.cancel',
        payload: { deliveryId: 'del_wire_1', runId: 'run_wire_1', extraField: true },
      }),
    );
    serverSocket!.send(
      JSON.stringify({
        v: 2,
        type: 'run.cancel',
        payload: { deliveryId: 'del_wire_2' },
      }),
    );
    // Malformed run.cancel without deliveryId must be ignored
    serverSocket!.send(
      JSON.stringify({
        v: 2,
        type: 'run.cancel',
        payload: { runId: 'run_only_no_delivery' },
      }),
    );

    await waitForCondition(() => receivedCancels.length >= 2);
    assert.deepEqual(receivedCancels, [
      { deliveryId: 'del_wire_1', runId: 'run_wire_1' },
      { deliveryId: 'del_wire_2' },
    ]);

    // Host -> Server: `run.progress` with optional `phase` (empty text + phase, and non-empty text + phase)
    await wsAdapter.sendProgress({
      runId: 'run_wire_p1',
      chunkSeq: 1,
      text: '',
      phase: 'wait',
    });
    await wsAdapter.sendProgress({
      runId: 'run_wire_p1',
      chunkSeq: 2,
      text: '正在汇总结果',
      phase: 'responding',
    });

    await waitForCondition(
      () => receivedFrames.filter((f) => f.type === 'run.progress').length >= 2,
    );
    const progressWireFrames = receivedFrames.filter((f) => f.type === 'run.progress');
    assert.deepEqual(progressWireFrames[0], {
      v: 2,
      type: 'run.progress',
      payload: {
        runId: 'run_wire_p1',
        chunkSeq: 1,
        text: '',
        phase: 'wait',
      },
    });
    assert.deepEqual(progressWireFrames[1], {
      v: 2,
      type: 'run.progress',
      payload: {
        runId: 'run_wire_p1',
        chunkSeq: 2,
        text: '正在汇总结果',
        phase: 'responding',
      },
    });
  } finally {
    await wsAdapter.disconnect();
    await new Promise<void>((r) => wss.close(() => r()));
    await new Promise<void>((r) => httpServer.close(() => r()));
  }
});

// ============================================================================
// #617 MF-1 Regression: HostRuntime.stop() with [A(RUNNING), B(QUEUED)] in the
// same room must NOT mis-mark A as CANCELLED or execute B; restarting recovers
// both A and B as UNKNOWN_AFTER_RESTART (outbox_pending = 1) with watermark intact.
// ============================================================================
test('#617 MF-1: HostRuntime.stop() preserves RUNNING/QUEUED for UNKNOWN_AFTER_RESTART recovery without executing QUEUED runs', async () => {
  const home = makeTempHome('stop-recovery');
  try {
    const dbPath = join(home, 'host.sqlite');
    const store = new HostStateStore(dbPath);
    const server = new InMemoryServerAdapter('h_617_stop');

    const roomKey = 'group:rm_grp_617:main';
    store.upsertSession({
      botId: 'bot_stop',
      roomKey,
      contextGeneration: '1',
      memberEpoch: 1,
      frameworkId: 'claude',
      nativeSessionId: 'sess_stop_existing',
      cwd: join(home, 'workspaces', 'bot_stop', 'group', 'rm_grp_617', 'main'),
      lastModelId: null,
      lastReasoningEffort: null,
      lastAbsorbedSeq: 10,
    });

    let turnAStartedResolve!: () => void;
    const turnAStarted = new Promise<void>((r) => {
      turnAStartedResolve = r;
    });

    const executedInputs: string[] = [];
    // Real @botiverse/oar scriptedRuntime: session.dispose() ends the active turn with outcome='aborted',
    // causing OarRuntimeAdapter.executeTurn() to resolve { status: 'CANCELLED' } just like real OAR 0.158.0.
    const rt = scriptedRuntime({
      id: 'claude',
      turn: async (t) => {
        executedInputs.push(t.input);
        turnAStartedResolve();
        await new Promise<void>((resolve) => {
          if (t.signal.aborted) {
            resolve();
            return;
          }
          t.signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    });

    const host = new HostRuntime({
      hostId: 'h_617_stop',
      aichatHome: home,
      server,
      runtime: new OarRuntimeAdapter({ registry: createRuntimeRegistry([rt]) }),
      store,
      ackRetryDelayMs: 10,
      outboxPollIntervalMs: 50,
    });
    await host.start();
    await host.waitForIdle();

    // A enters RUNNING
    server.emitTrigger(
      makeTrigger({ deliveryId: 'del_stop_a', botId: 'bot_stop', seq: '15', text: 'run-a' }),
    );
    await turnAStarted;
    await waitForCondition(() => store.getDelivery('del_stop_a')?.state === 'RUNNING');

    // B queues behind A in the same (botId, roomKey)
    server.emitTrigger(
      makeTrigger({ deliveryId: 'del_stop_b', botId: 'bot_stop', seq: '20', text: 'run-b' }),
    );
    await waitForCondition(() => store.getDelivery('del_stop_b')?.state === 'QUEUED');

    // Graceful shutdown while [A(RUNNING), B(QUEUED)] are in flight
    await host.stop();

    assert.equal(executedInputs.length, 1, 'Queued run B must NEVER invoke executeTurn during stop()');
    assert.equal(executedInputs[0].includes('run-a'), true);
    assert.equal(
      server.contextRequests.some((r) => r.deliveryId === 'del_stop_b'),
      false,
      'Queued run B must not penetrate into fetchDeliveryContext during stop()',
    );
    assert.equal(store.getDelivery('del_stop_a')?.state, 'RUNNING');
    assert.equal(store.getDelivery('del_stop_b')?.state, 'QUEUED');
    assert.equal(store.getSession('bot_stop', roomKey, '1', 1)?.lastAbsorbedSeq, 10);
    store.close();

    // Simulated restart: reopen SQLite and recover interrupted runs
    const reopened = new HostStateStore(dbPath);
    try {
      const recovered = reopened.recoverInterruptedRuns();
      assert.equal(recovered, 2, 'Both A(RUNNING) and B(QUEUED) must be recovered on restart');

      const recA = reopened.getDelivery('del_stop_a')!;
      const recB = reopened.getDelivery('del_stop_b')!;
      assert.equal(recA.state, 'UNKNOWN_AFTER_RESTART');
      assert.equal(recA.resultState, 'UNKNOWN_AFTER_RESTART');
      assert.equal(recA.outboxPending, true);
      assert.equal(recB.state, 'UNKNOWN_AFTER_RESTART');
      assert.equal(recB.resultState, 'UNKNOWN_AFTER_RESTART');
      assert.equal(recB.outboxPending, true);
      assert.equal(reopened.listPendingOutbox(Date.now()).length, 2);
      assert.equal(
        reopened.getSession('bot_stop', roomKey, '1', 1)?.lastAbsorbedSeq,
        10,
        'Interrupted shutdown must never advance last_absorbed_seq',
      );
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ============================================================================
// #617 MF-2 Regression: HttpWsServerAdapter.sendProgress() must NOT emit an
// empty /ws/host run.progress frame when text is empty and phase is non-whitelisted.
// ============================================================================
test('#617 MF-2: HttpWsServerAdapter.sendProgress() drops empty text with invalid phase without sending any WS frame', async () => {
  const receivedFrames: Array<Record<string, unknown>> = [];

  const httpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.url === '/api/v2/host/session') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          hostId: 'h_ws_mf2',
          accessToken: 'tok_ws_mf2',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          capabilities: { replyInlineMaxBytes: 65_536 },
        }),
      );
      return;
    }
    if (req.url === '/api/v2/realtime/tickets') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ticket: 'tkt_ws_mf2' }));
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
              actorId: 'h_ws_mf2',
              actorType: 'HOST',
              connectionEpoch: 'ep_wire_mf2',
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

  const wsAdapter = new HttpWsServerAdapter({
    serverUrl: `http://127.0.0.1:${port}`,
    hostId: 'h_ws_mf2',
    hostSecret: 'hs_ws_mf2',
  });

  try {
    let connectedResolve!: () => void;
    const connected = new Promise<void>((r) => {
      connectedResolve = r;
    });
    wsAdapter.onConnected(() => connectedResolve());

    await wsAdapter.connect();
    await connected;

    // Empty text + non-whitelisted phase MUST NOT send any WS frame
    await wsAdapter.sendProgress({
      runId: 'run_mf2',
      chunkSeq: 1,
      text: '',
      phase: 'not_a_valid_phase' as unknown as RunPhase,
    });
    // Empty text + undefined phase MUST NOT send any WS frame
    await wsAdapter.sendProgress({
      runId: 'run_mf2',
      chunkSeq: 2,
      text: '',
    });
    // Sentinel valid frame to flush the WS connection and prove earlier invalid frames were dropped
    await wsAdapter.sendProgress({
      runId: 'run_mf2',
      chunkSeq: 3,
      text: '',
      phase: 'thinking',
    });

    await waitForCondition(() => receivedFrames.some((f) => f.type === 'run.progress'));
    const progressFrames = receivedFrames.filter((f) => f.type === 'run.progress');
    assert.deepEqual(progressFrames, [
      {
        v: 2,
        type: 'run.progress',
        payload: {
          runId: 'run_mf2',
          chunkSeq: 3,
          text: '',
          phase: 'thinking',
        },
      },
    ]);
  } finally {
    await wsAdapter.disconnect();
    await new Promise<void>((r) => wss.close(() => r()));
    await new Promise<void>((r) => httpServer.close(() => r()));
  }
});

for (const stage of ['context', 'quoted', 'current']) {
  test(`#633 abort during ${stage} interrupts preparation and wins over attachment degradation`, { timeout: 5000 }, async t => {
    const dir = makeTempHome('prepare');
    const server = new InMemoryServerAdapter();
    const runtime = new OarRuntimeAdapter({ registry: createRuntimeRegistry([]) });
    const execute = t.mock.method(runtime, 'executeTurn');
    const store = new HostStateStore(':memory:');
    const host = new HostRuntime({ aichatHome: dir, hostId: server.hostId, runtime, store, server });
    t.after(async () => {
      await host.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const trigger = makeTrigger({ deliveryId: stage, botId: 'bot' });
    const file = {
      ...trigger.message, kind: 'FILE' as const,
      body: { attachmentId: 'a', fileName: 'file.txt', contentType: 'text/plain', byteSize: 3 },
    };
    trigger.message = file;
    const port: HostServerPort = server;
    const original = port.fetchDeliveryContext.bind(port);
    let waiting: AbortSignal | undefined;
    const block = (signal?: AbortSignal) => new Promise<never>((_, reject) => {
      waiting = signal;
      signal?.addEventListener('abort', () => reject(stage === 'quoted'
        ? new AttachmentDownloadError(410, 'ATTACHMENT_EXPIRED') : signal.reason), { once: true });
    });
    port.fetchDeliveryContext = async (id, seq, signal) => {
      if (stage === 'context') return block(signal);
      const context = await original(id, seq);
      if (stage === 'quoted') context.quotedMessage = {
        ...file, senderType: 'HUMAN', senderDisplayName: 'User', inReplyTo: null,
      };
      return context;
    };
    const download = t.mock.method(server, 'downloadAttachment', async (_: string, __: string, ___: string, signal?: AbortSignal) => block(signal));
    await host.start();
    server.emitTrigger(trigger);
    await waitForCondition(() => !!waiting);
    server.emitRunCancel({ deliveryId: stage });
    assert.equal(waiting?.aborted, true);
    await host.waitForIdle();
    assert.equal(store.getDelivery(stage)?.state, 'CANCELLED');
    assert.equal(store.getDelivery(stage)?.outboxPending, false);
    assert.equal(execute.mock.callCount(), 0);
    assert.equal(download.mock.callCount(), stage === 'context' ? 0 : 1);
    assert.equal(host.activeEntryCount, 0);
    assert.equal(server.httpResultSubmissions.length, 0);
  });
}
