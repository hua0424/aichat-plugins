import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import {
  createRuntimeRegistry,
  defineRuntime,
  type Session,
  type SessionConfiguration,
  type SessionOptions,
} from '@botiverse/oar';
import { scriptedRuntime } from '@botiverse/oar/testing';
import { HttpWsServerAdapter } from '../src/adapters/http-ws-server-adapter.js';
import { OarRuntimeAdapter } from '../src/adapters/oar-runtime-adapter.js';
import { loadHostConfig } from '../src/cli/config.js';
import { HostRuntime } from '../src/core/host-runtime.js';
import { HostStateStore } from '../src/core/host-state-store.js';
import { resolveWorkspace } from '../src/core/workspace-resolver.js';
import type { BotTrigger, TriggerScope } from '../src/ports/host-server-port.js';
import { scriptedOar } from './fakes/scripted-oar.js';
import { InMemoryServerAdapter } from './fakes/in-memory-server-adapter.js';

const directContext = {
  roomId: 'rm_direct',
  roomType: 'DIRECT',
  triggerUserId: 'u_owner',
  triggerMessageId: 'msg_direct',
  inlineMaxBytes: 65_536,
} as const;

function makeTrigger(overrides: Partial<BotTrigger> & {
  deliveryId: string;
  botId: string;
  scope: TriggerScope;
  text?: string;
}): BotTrigger {
  const { text = 'hello', ...rest } = overrides;
  return {
    ownerAccountId: 'u_owner_01',
    roomId: 'rm_default',
    frameworkId: 'claude',
    modelId: 'claude-sonnet-4-5',
    reasoningEffort: 'medium',
    persona: 'Be concise',
    contextGeneration: '1',
    connectionEpoch: 'ep_1',
    handoverDeadline: new Date(Date.now() + 60_000).toISOString(),
    triggerUserId: 'u_owner_01',
    message: {
      messageId: `msg_${overrides.deliveryId}`,
      seq: '1',
      senderId: overrides.triggerUserId ?? 'u_owner_01',
      senderType: 'HUMAN',
      kind: 'TEXT',
      body: { text },
      mentions: [],
      committedAt: new Date().toISOString(),
    },
    ...rest,
  };
}

function makeTempHome(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `aichat-host-e2e-${prefix}-`));
}

// ============================================================================
// Core Path 1: 0-Bot Host online, async tri-state catalog report, on-demand
// model/effort listing, 3-table SQLite verification, config env override & OAR adapter.
// ============================================================================
test('Core Path 1: 0-Bot Host online, async tri-state catalog report and on-demand models/effort', async t => {
  const home = makeTempHome('path1');
  try {
    // Verify host.json + env override precedence
    writeFileSync(
      join(home, 'host.json'),
      JSON.stringify({
        serverUrl: 'http://file-server:8080/',
        hostId: 'h_from_file',
        hostSecret: 'hs_from_file',
        extraRuntimes: ['@example/custom-runtime'],
      }),
    );
    const cfg = loadHostConfig({
      AICHAT_HOME: home,
      AICHAT_SERVER_URL: 'https://env-server.example.com/',
      AICHAT_HOST_ID: 'h_zero_bot',
      AICHAT_HOST_SECRET: 'hs_env_secret',
    });
    assert.equal(cfg.serverUrl, 'https://env-server.example.com');
    assert.equal(cfg.hostId, 'h_zero_bot');
    assert.equal(cfg.hostSecret, 'hs_env_secret');
    assert.deepEqual(cfg.extraRuntimes, ['@example/custom-runtime']);

    const store = new HostStateStore(join(home, 'host.sqlite'));
    // Strictly 3 SQLite tables: bot_sessions, deliveries_and_runs, host_meta
    assert.deepEqual(store.listTableNames(), [
      'bot_sessions',
      'deliveries_and_runs',
      'host_meta',
    ]);

    const server = new InMemoryServerAdapter('h_zero_bot');
    const runtime = scriptedOar({ server });
    t.after(() => runtime.dispose());
    const host = new HostRuntime({
      hostId: 'h_zero_bot',
      aichatHome: home,
      server,
      runtime,
      store,
      ackRetryDelayMs: 10,
      outboxPollIntervalMs: 50,
    });

    await host.start();
    await host.waitForIdle();

    // Alignment #1: initial async host.catalog.report MUST omit requestId
    assert.equal(server.catalogReports.length, 1);
    assert.equal(server.catalogReports[0].requestId, undefined);
    assert.equal(server.catalogReports[0].catalog.hostId, 'h_zero_bot');
    const authById = Object.fromEntries(
      server.catalogReports[0].catalog.frameworks.map((f) => [f.id, f.authStatus]),
    );
    assert.equal(authById.claude, 'logged_in');
    assert.equal(authById.codex, 'logged_out');
    assert.equal(authById.opencode, 'unknown');

    // Alignment #1: manual host.scan.request MUST echo requestId
    server.emitScanRequest('req_scan_42', 'MANUAL_REFRESH');
    await host.waitForIdle();
    assert.equal(server.catalogReports.length, 2);
    assert.equal(server.catalogReports[1].requestId, 'req_scan_42');

    // On-demand host.models.request returns models with effortLevels, defaultEffort & disabledReason
    server.emitModelsRequest('req_models_codex', 'codex');
    await host.waitForIdle();
    assert.equal(server.modelsResults.length, 1);
    assert.equal(server.modelsResults[0].requestId, 'req_models_codex');
    assert.equal(server.modelsResults[0].result.frameworkId, 'codex');
    assert.deepEqual(server.modelsResults[0].result.models[0].effortLevels, [
      'low',
      'medium',
      'high',
      'xhigh',
    ]);
    assert.equal(server.modelsResults[0].result.models[0].defaultEffort, 'medium');
    assert.equal(
      server.modelsResults[0].result.models[1].disabledReason,
      'Requires Pro plan',
    );

    // Exercise production OarRuntimeAdapter directly with a real @botiverse/oar/testing scriptedRuntime
    const scripted = scriptedRuntime({
      id: 'scripted-check',
      turn: (t) => {
        t.say(`echo:${t.input}`);
      },
    });
    const oarAdapter = new OarRuntimeAdapter({
      registry: createRuntimeRegistry([scripted]),
    });
    const turnRes = await oarAdapter.executeTurn({
      ...directContext,
      runId: 'run_oar_direct',
      botId: 'bot_oar',
      roomKey: 'direct:master',
      contextGeneration: '1',
      frameworkId: 'scripted-check',
      cwd: home,
      prompt: 'ping',
    });
    assert.equal(turnRes.status, 'COMPLETED');
    assert.equal(turnRes.text, 'echo:ping');
    await oarAdapter.dispose();

    await host.stop();
    store.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ============================================================================
// Core Path 2: Single Host multi-Bot concurrency, per-(botId, roomKey)
// serialization, and 4 Scope deterministic workspace directory mapping.
// ============================================================================
test('Core Path 2: Multi-Bot concurrency, same-(botId, roomKey) serialization and 4 Scope directories', async t => {
  const home = makeTempHome('path2');
  try {
    const store = new HostStateStore(join(home, 'host.sqlite'));
    const server = new InMemoryServerAdapter('h_multi');

    const events: string[] = [];
    let bothConcurrentStartedResolve!: () => void;
    const bothConcurrentStarted = new Promise<void>((r) => {
      bothConcurrentStartedResolve = r;
    });
    let releaseConcurrentResolve!: () => void;
    const releaseConcurrent = new Promise<void>((r) => {
      releaseConcurrentResolve = r;
    });

    const inFlightDifferentBots = new Set<string>();

    const runtime = scriptedOar({
      server,
      onTurn: async (cmd, turn) => {
        events.push(`start:${cmd.botId}:${cmd.roomKey}:${cmd.prompt}`);
        if (cmd.prompt === 'concurrent-a' || cmd.prompt === 'concurrent-b') {
          inFlightDifferentBots.add(cmd.botId);
          if (inFlightDifferentBots.size === 2) {
            bothConcurrentStartedResolve();
          }
          await releaseConcurrent;
        }
        if (cmd.prompt === 'serial-1') {
          await new Promise((r) => setTimeout(r, 30));
        }
        events.push(`end:${cmd.botId}:${cmd.roomKey}:${cmd.prompt}`);
        turn.say(`ok:${cmd.prompt}`);
      },
    });

    t.after(() => runtime.dispose());
    const host = new HostRuntime({
      hostId: 'h_multi',
      aichatHome: home,
      server,
      runtime,
      store,
      ackRetryDelayMs: 10,
      outboxPollIntervalMs: 50,
    });
    await host.start();
    await host.waitForIdle();

    // 1. Two different Bots run concurrently on the same Host
    server.emitTrigger(
      makeTrigger({
        deliveryId: 'del_conc_a',
        botId: 'bot_alpha',
        scope: { kind: 'direct', peerAccountId: 'u_owner_01' },
        text: 'concurrent-a',
      }),
    );
    server.emitTrigger(
      makeTrigger({
        deliveryId: 'del_conc_b',
        botId: 'bot_beta',
        scope: { kind: 'direct', peerAccountId: 'u_owner_01' },
        text: 'concurrent-b',
      }),
    );

    // Wait until BOTH Bots are simultaneously inside executeTurn (proves true concurrency)
    await bothConcurrentStarted;
    assert.equal(inFlightDifferentBots.size, 2);
    releaseConcurrentResolve();
    await host.waitForIdle();

    // 2. Same (botId, roomKey) executes strictly serially in FIFO order
    server.emitTrigger(
      makeTrigger({
        deliveryId: 'del_ser_1',
        botId: 'bot_alpha',
        scope: { kind: 'direct', peerAccountId: 'u_owner_01' },
        text: 'serial-1',
      }),
    );
    server.emitTrigger(
      makeTrigger({
        deliveryId: 'del_ser_2',
        botId: 'bot_alpha',
        scope: { kind: 'direct', peerAccountId: 'u_owner_01' },
        text: 'serial-2',
      }),
    );
    await host.waitForIdle();

    const end1 = events.indexOf('end:bot_alpha:direct:master:serial-1');
    const start2 = events.indexOf('start:bot_alpha:direct:master:serial-2');
    assert.ok(end1 >= 0 && start2 > end1, 'serial-2 must start strictly after serial-1 ends');

    // 3. All 4 Scope workspace mappings (master, friend, group/main, group/topic)
    const scopes: Array<{ id: string; scope: TriggerScope; expectedRoomKey: string; expectedCwd: string }> = [
      {
        id: 'del_scope_master',
        scope: { kind: 'direct', peerAccountId: 'u_owner_01' },
        expectedRoomKey: 'direct:master',
        expectedCwd: join(home, 'workspaces', 'bot_scope', 'master'),
      },
      {
        id: 'del_scope_friend',
        scope: { kind: 'direct', peerAccountId: 'u_friend_02' },
        expectedRoomKey: 'direct:friend:u_friend_02',
        expectedCwd: join(home, 'workspaces', 'bot_scope', 'friend', 'u_friend_02'),
      },
      {
        id: 'del_scope_group_main',
        scope: { kind: 'group', groupId: 'rm_grp_01', topicId: null },
        expectedRoomKey: 'group:rm_grp_01:main',
        expectedCwd: join(home, 'workspaces', 'bot_scope', 'group', 'rm_grp_01', 'main'),
      },
      {
        id: 'del_scope_group_topic',
        scope: { kind: 'group', groupId: 'rm_grp_01', topicId: 'top_09' },
        expectedRoomKey: 'group:rm_grp_01:topic:top_09',
        expectedCwd: join(home, 'workspaces', 'bot_scope', 'group', 'rm_grp_01', 'topic', 'top_09'),
      },
    ];

    for (const s of scopes) {
      server.emitTrigger(
        makeTrigger({
          deliveryId: s.id,
          botId: 'bot_scope',
          scope: s.scope,
          text: `hello-${s.id}`,
        }),
      );
    }
    await host.waitForIdle();

    for (const s of scopes) {
      const rec = store.getDelivery(s.id);
      assert.ok(rec);
      assert.equal(rec.roomKey, s.expectedRoomKey);
      assert.equal(rec.state, 'COMPLETED');
      assert.equal(existsSync(s.expectedCwd), true);
      const sess = store.getSession('bot_scope', s.expectedRoomKey, '1');
      assert.equal(sess?.cwd, s.expectedCwd);
    }

    // Single-line regex whitelist blocks path traversal
    assert.throws(() =>
      resolveWorkspace(home, '../escape', 'u_owner_01', {
        kind: 'direct',
        peerAccountId: 'u_owner_01',
      }),
    );

    await host.stop();
    store.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ============================================================================
// Core Path 3: Framework switch increments contextGeneration (string) to open
// a new session while preserving workspace files & history; model/effort changes
// reuse existing session (both configure() and dispose+resume paths).
// ============================================================================
test('Core Path 3: Framework switch opens new session preserving workspace files; model/effort change reuses session', async t => {
  const home = makeTempHome('path3');
  try {
    const store = new HostStateStore(join(home, 'host.sqlite'));
    const server = new InMemoryServerAdapter('h_cfg');
    const runtime = scriptedOar({
      server,
      onTurn: (cmd, turn) => {
        if (cmd.prompt === 'create-artifact') {
          writeFileSync(join(cmd.cwd, 'workspace-notes.md'), 'keep-me-forever');
        }
        turn.say(`handled:${cmd.frameworkId}:${cmd.modelId}:${cmd.reasoningEffort}`);
      },
    });
    t.after(() => runtime.dispose());
    const host = new HostRuntime({
      hostId: 'h_cfg',
      aichatHome: home,
      server,
      runtime,
      store,
      ackRetryDelayMs: 10,
      outboxPollIntervalMs: 50,
    });
    await host.start();
    await host.waitForIdle();

    const masterScope: TriggerScope = { kind: 'direct', peerAccountId: 'u_owner_01' };

    // Turn 1: claude + sonnet + medium, contextGeneration = "1" (string per Alignment #3)
    server.emitTrigger(
      makeTrigger({
        deliveryId: 'del_t1',
        botId: 'bot_switch',
        scope: masterScope,
        frameworkId: 'claude',
        modelId: 'claude-sonnet-4-5',
        reasoningEffort: 'medium',
        contextGeneration: '1',
        text: 'create-artifact',
      }),
    );
    await host.waitForIdle();

    const workspaceCwd = join(home, 'workspaces', 'bot_switch', 'master');
    assert.equal(readFileSync(join(workspaceCwd, 'workspace-notes.md'), 'utf8'), 'keep-me-forever');

    // Turn 2: same framework + contextGeneration = "1", changed model + effort -> reuse same nativeSessionId (configure path)
    server.emitTrigger(
      makeTrigger({
        deliveryId: 'del_t2',
        botId: 'bot_switch',
        scope: masterScope,
        frameworkId: 'claude',
        modelId: 'claude-opus-4-5',
        reasoningEffort: 'high',
        contextGeneration: '1',
        text: 'upgrade-model',
      }),
    );
    await host.waitForIdle();

    assert.equal(runtime.calls.length, 2);
    assert.equal(runtime.opens.length, 1);
    assert.deepEqual(runtime.configurations, [{ model: 'claude-opus-4-5', effort: 'high' }]);
    const originalSession = store.getSession('bot_switch', 'direct:master', '1')!.nativeSessionId;
    assert.equal(runtime.calls[1].cmd.nativeSessionId, originalSession);

    // Turn 3: switch framework -> opencode with incremented contextGeneration = "2" (string) -> new nativeSessionId, files preserved!
    server.emitTrigger(
      makeTrigger({
        deliveryId: 'del_t3',
        botId: 'bot_switch',
        scope: masterScope,
        frameworkId: 'opencode',
        modelId: 'opencode/default',
        reasoningEffort: 'low',
        contextGeneration: '2',
        text: 'after-switch',
      }),
    );
    await host.waitForIdle();

    assert.equal(runtime.calls.length, 3);
    const switched = store.getSession('bot_switch', 'direct:master', '2')!.nativeSessionId;
    assert.notEqual(switched, originalSession);
    assert.equal(runtime.opens[1].resume, undefined);
    assert.deepEqual(runtime.disposed, [originalSession]);
    // Workspace file MUST NOT be deleted on framework switch
    assert.equal(readFileSync(join(workspaceCwd, 'workspace-notes.md'), 'utf8'), 'keep-me-forever');

    // Turn 4: opencode (no configure()) changes effort low -> high with same contextGeneration = "2" -> dispose + resume same nativeSessionId
    server.emitTrigger(
      makeTrigger({
        deliveryId: 'del_t4',
        botId: 'bot_switch',
        scope: masterScope,
        frameworkId: 'opencode',
        modelId: 'opencode/default',
        reasoningEffort: 'high',
        contextGeneration: '2',
        text: 'opencode-effort-change',
      }),
    );
    await host.waitForIdle();

    assert.equal(runtime.calls.length, 4);
    assert.equal(runtime.opens[2].resume, switched);
    assert.equal(runtime.opens[2].effort, 'high');
    assert.equal(store.getSession('bot_switch', 'direct:master', '2')!.nativeSessionId, switched);
    assert.deepEqual(runtime.disposed, [originalSession, switched]);

    // History query reads directly from deliveries_and_runs (both generations preserved!)
    server.emitHistoryQuery({
      requestId: 'req_hist_turns',
      botId: 'bot_switch',
      view: 'TURNS',
      roomKey: 'direct:master',
      limit: 30,
    });
    await host.waitForIdle();
    assert.equal(server.historyResponses.length, 1);
    assert.equal(server.historyResponses[0].requestId, 'req_hist_turns');
    assert.equal(server.historyResponses[0].response.items.length, 4);

    await host.stop();
    store.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ============================================================================
// Core Path 4: Handover anti-duplication (lost receipt retry + EXPIRED),
// fast-fail FAILED for unconfigured/unavailable framework/invalid option,
// HTTP-only terminal outbox surviving Host disabled 401/403 until re-enabled,
// and Bot deletion preserving workspace files on disk.
// ============================================================================
test('Core Path 4: Handover dedup, fast-fail FAILED, HTTP outbox 401/403 retention and workspace preservation', async t => {
  const home = makeTempHome('path4');
  try {
    const store = new HostStateStore(join(home, 'host.sqlite'));
    const server = new InMemoryServerAdapter('h_safe');
    const runtime = scriptedOar({
      server,
      onTurn: (cmd, turn) => {
        writeFileSync(join(cmd.cwd, 'precious-output.txt'), 'do-not-delete');
        turn.say(`done:${cmd.prompt}`);
      },
    });
    t.after(() => runtime.dispose());
    const host = new HostRuntime({
      hostId: 'h_safe',
      aichatHome: home,
      server,
      runtime,
      store,
      ackRetryDelayMs: 10,
      outboxPollIntervalMs: 10_000, // Flush explicitly / on connect so outbox assertions are deterministic
    });
    await host.start();
    await host.waitForIdle();

    const scope: TriggerScope = { kind: 'direct', peerAccountId: 'u_owner_01' };

    // 1. Handover dedup: first delivery.ack times out (lost receipt), second succeeds with run_dedup_1;
    //    duplicate bot.trigger with same deliveryId MUST NOT re-run.
    server.scriptDeliveryAck('del_retry', ['TIMEOUT', { runId: 'run_dedup_1' }]);
    const trigRetry = makeTrigger({
      deliveryId: 'del_retry',
      botId: 'bot_safe',
      scope,
      text: 'run-once',
    });
    server.emitTrigger(trigRetry);
    await host.waitForIdle();
    // Duplicate trigger replay
    server.emitTrigger(trigRetry);
    await host.waitForIdle();

    const acksForRetry = server.deliveryAcks.filter((a) => a.deliveryId === 'del_retry');
    assert.equal(acksForRetry.length, 2, 'Should retry idempotent delivery.ack once after timeout');
    assert.equal(
      runtime.calls.filter((c) => c.cmd.runId === 'run_dedup_1').length,
      1,
      'Same deliveryId must execute strictly once',
    );

    // 2. EXPIRED delivery receipt MUST NEVER start execution
    server.scriptDeliveryAck('del_expired', ['EXPIRED']);
    server.emitTrigger(
      makeTrigger({
        deliveryId: 'del_expired',
        botId: 'bot_safe',
        scope,
        text: 'must-not-run',
      }),
    );
    await host.waitForIdle();
    assert.equal(store.getDelivery('del_expired')?.state, 'EXPIRED');
    assert.equal(
      runtime.calls.some((c) => c.cmd.prompt === 'must-not-run'),
      false,
    );

    // 3. Fast-fail FAILED: frameworkId = null, unavailable framework, and unsupported effort
    server.emitTrigger(
      makeTrigger({
        deliveryId: 'del_no_fw',
        botId: 'bot_safe',
        scope,
        frameworkId: null,
        text: 'hello',
      }),
    );
    server.emitTrigger(
      makeTrigger({
        deliveryId: 'del_uninstalled_fw',
        botId: 'bot_safe',
        scope,
        frameworkId: 'pi', // installed: false
        text: 'hello',
      }),
    );
    server.emitTrigger(
      makeTrigger({
        deliveryId: 'del_bad_effort',
        botId: 'bot_safe',
        scope,
        frameworkId: 'claude',
        modelId: 'claude-sonnet-4-5',
        reasoningEffort: 'ultra-mega-unsupported',
        text: 'hello',
      }),
    );
    await host.waitForIdle();

    const byRun = new Map(
      server.httpResultSubmissions.map((s) => [s.runId, s]),
    );
    const noFwRunId = store.getDelivery('del_no_fw')!.runId!;
    const uninstalledRunId = store.getDelivery('del_uninstalled_fw')!.runId!;
    const badEffortRunId = store.getDelivery('del_bad_effort')!.runId!;

    assert.equal(byRun.get(noFwRunId)?.state, 'FAILED');
    assert.equal(
      (byRun.get(noFwRunId) as { failureCode?: string }).failureCode,
      'FRAMEWORK_NOT_CONFIGURED',
    );
    assert.equal(byRun.get(uninstalledRunId)?.state, 'FAILED');
    assert.equal(
      (byRun.get(uninstalledRunId) as { failureCode?: string }).failureCode,
      'FRAMEWORK_UNAVAILABLE',
    );
    assert.equal(byRun.get(badEffortRunId)?.state, 'FAILED');
    assert.equal(
      (byRun.get(badEffortRunId) as { failureCode?: string }).failureCode,
      'INVALID_RUNTIME_OPTION',
    );

    // 4. Alignment #2 & #4: Host disabled causes HTTP 403 then 401 -> MUST keep outbox_pending = 1,
    //    run.query returns read-only run.snapshot, and after Host re-enabled + reconnects with new epoch,
    //    outbox delivers terminal result via HTTP and clears outbox_pending = 0.
    server.scriptHttpResultOutcomes([
      { kind: 'RETRYABLE', status: 403, retryAfterMs: 60_000, reason: 'Host disabled' },
      { kind: 'RETRYABLE', status: 401, retryAfterMs: 60_000, reason: 'Session revoked' },
      { kind: 'TERMINAL', status: 200 },
    ]);
    server.emitTrigger(
      makeTrigger({
        deliveryId: 'del_outbox_403',
        botId: 'bot_safe',
        scope,
        text: 'survive-host-disable',
      }),
    );
    await host.waitForIdle();

    const outboxRec1 = store.getDelivery('del_outbox_403')!;
    assert.equal(outboxRec1.state, 'COMPLETED');
    assert.equal(outboxRec1.outboxPending, true, '403 MUST NOT discard local outbox');

    // Second attempt hits 401 -> STILL retained in SQLite outbox!
    store.resetOutboxRetrySchedule();
    await host.flushOutbox();
    assert.equal(
      store.getDelivery('del_outbox_403')?.outboxPending,
      true,
      '401 MUST NOT discard local outbox',
    );

    // run.query returns read-only run.snapshot without clearing outbox (terminal is HTTP-only)
    server.emitRunQuery('req_rq_1', outboxRec1.runId!, 'bot_safe');
    await host.waitForIdle();
    assert.equal(server.runSnapshots.length, 1);
    assert.equal(server.runSnapshots[0].requestId, 'req_rq_1');
    assert.equal(server.runSnapshots[0].snapshot.state, 'COMPLETED');
    assert.equal(store.getDelivery('del_outbox_403')?.outboxPending, true);

    // Host is re-enabled and reconnects with fresh token & new connectionEpoch -> outbox flushes and succeeds!
    const newEpoch = await server.reconnectNewEpoch();
    await host.waitForIdle();
    assert.equal(store.getDelivery('del_outbox_403')?.outboxPending, false);
    const lastSub = server.httpResultSubmissions.at(-1)!;
    assert.equal(lastSub.runId, outboxRec1.runId);
    assert.equal(lastSub.connectionEpoch, newEpoch);
    assert.equal(lastSub.state, 'COMPLETED');

    // 5. Deleting Bot/Host on server stops future triggers; Host NEVER rm -rf's disk workspace files
    await host.stop();
    const preciousFile = join(home, 'workspaces', 'bot_safe', 'master', 'precious-output.txt');
    assert.equal(existsSync(preciousFile), true);
    assert.equal(readFileSync(preciousFile, 'utf8'), 'do-not-delete');

    store.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ============================================================================
// Targeted Fix #1: FAILED failureCode (<= 64 Unicode code points) &
// failureSummary (<= 256 Unicode code points, blank -> null) across runtime,
// SQLite persistence, and HttpWsServerAdapter outbound HTTP body.
// ============================================================================
test('Fix #1: FAILED fields truncate by Unicode code points and normalize blank failureSummary to null', async t => {
  const home = makeTempHome('fix1');
  try {
    const store = new HostStateStore(join(home, 'host.sqlite'));
    const server = new InMemoryServerAdapter('h_fix1');

    const longCode = 'E_' + '🚀'.repeat(80); // 82 code points, 162 UTF-16 code units
    const longSummary = '错误:' + '🔥'.repeat(300); // 303 code points, 603 UTF-16 code units

    const runtime = scriptedOar({ server });
    let mode: 'long' | 'blank' = 'long';
    const customRuntime = {
      scanHost: () => runtime.scanHost(),
      listModels: (fw: string) => runtime.listModels(fw),
      dispose: () => runtime.dispose(),
      executeTurn: async () =>
        mode === 'long'
          ? { status: 'FAILED' as const, failureCode: longCode, failureSummary: longSummary }
          : { status: 'FAILED' as const, failureCode: '   ', failureSummary: '  \t\n  ' },
    };

    t.after(() => runtime.dispose());
    const host = new HostRuntime({
      hostId: 'h_fix1',
      aichatHome: home,
      server,
      runtime: customRuntime,
      store,
      ackRetryDelayMs: 10,
      outboxPollIntervalMs: 50,
    });
    await host.start();
    await host.waitForIdle();

    const scope: TriggerScope = { kind: 'direct', peerAccountId: 'u_owner_01' };

    // Case A: overlong emoji failureCode (>64 cp) and failureSummary (>256 cp)
    mode = 'long';
    server.emitTrigger(makeTrigger({ deliveryId: 'del_long_fail', botId: 'bot_f1', scope }));
    await host.waitForIdle();

    const longRec = store.getDelivery('del_long_fail')!;
    assert.equal(Array.from(longRec.failureCode!).length, 64);
    assert.equal(longRec.failureCode, 'E_' + '🚀'.repeat(62));
    assert.equal(Array.from(longRec.failureSummary!).length, 256);
    assert.equal(longRec.failureSummary, '错误:' + '🔥'.repeat(253));

    const longSub = server.httpResultSubmissions.find((s) => s.runId === longRec.runId)!;
    assert.equal(longSub.state, 'FAILED');
    if (longSub.state === 'FAILED') {
      assert.equal(Array.from(longSub.failureCode).length, 64);
      assert.equal(Array.from(longSub.failureSummary!).length, 256);
    }

    // Case B: blank failureSummary -> null (never "") and blank failureCode -> RUNTIME_FAILED
    mode = 'blank';
    server.emitTrigger(makeTrigger({ deliveryId: 'del_blank_fail', botId: 'bot_f1', scope }));
    await host.waitForIdle();

    const blankRec = store.getDelivery('del_blank_fail')!;
    assert.equal(blankRec.failureCode, 'RUNTIME_FAILED');
    assert.equal(blankRec.failureSummary, null);

    const blankSub = server.httpResultSubmissions.find((s) => s.runId === blankRec.runId)!;
    assert.equal(blankSub.state, 'FAILED');
    if (blankSub.state === 'FAILED') {
      assert.equal(blankSub.failureCode, 'RUNTIME_FAILED');
      assert.equal(blankSub.failureSummary, null);
    }

    // Verify HttpWsServerAdapter outbound HTTP POST body also enforces the same boundary
    const capturedBodies: Array<Record<string, unknown>> = [];
    const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      if (req.url === '/api/v2/host/session') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            hostId: 'h_http_fix1',
            accessToken: 'tok_fix1',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            capabilities: { replyInlineMaxBytes: 65_536 },
          }),
        );
        return;
      }
      capturedBodies.push(parsed);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ terminal: true }));
    });
    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
    const addr = httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const adapter = new HttpWsServerAdapter({
        serverUrl: `http://127.0.0.1:${port}`,
        hostId: 'h_http_fix1',
        hostSecret: 'hs_fix1',
      });
      await adapter.submitRunResult({
        runId: 'run_http_1',
        botId: 'bot_f1',
        connectionEpoch: 'ep_1',
        state: 'FAILED',
        failureCode: longCode,
        failureSummary: longSummary,
      });
      await adapter.submitRunResult({
        runId: 'run_http_2',
        botId: 'bot_f1',
        connectionEpoch: 'ep_1',
        state: 'FAILED',
        failureCode: 'ERR',
        failureSummary: '   ',
      });

      assert.equal(capturedBodies.length, 2);
      assert.equal(Array.from(String(capturedBodies[0].failureCode)).length, 64);
      assert.equal(Array.from(String(capturedBodies[0].failureSummary)).length, 256);
      assert.equal(capturedBodies[1].failureCode, 'ERR');
      assert.equal(capturedBodies[1].failureSummary, null);
    } finally {
      await new Promise<void>((r) => httpServer.close(() => r()));
    }

    await host.stop();
    store.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ============================================================================
// Targeted Fixes #2, #3, #4 in OarRuntimeAdapter:
// - #2: dead session handle eviction (runtime_exited & rejected disposed w/ throwing dispose)
// - #3: hot session persona change disposes & resumes with updated persona
// - #4: clearing modelId back to null disposes & resumes with omitted model (not configure())
// ============================================================================
test('Fixes #2/#3/#4: OarRuntimeAdapter evicts dead sessions, reloads on persona change, and resets cleared modelId via resume', async () => {
  const home = makeTempHome('fix234');
  try {
    // --- Fix #2a: real OAR scriptedRuntime turn.exit(1) -> runtime_exited evicts dead handle ---
    let exitCallCount = 0;
    const exitingRt = scriptedRuntime({
      id: 'exiting-rt',
      turn: (t) => {
        exitCallCount += 1;
        if (exitCallCount === 1) {
          t.exit(1);
          return;
        }
        t.say(`recovered:${t.input}`);
      },
    });
    const exitAdapter = new OarRuntimeAdapter({
      registry: createRuntimeRegistry([exitingRt]),
    });

    const firstTurn = await exitAdapter.executeTurn({
      ...directContext,
      runId: 'r_exit_1',
      botId: 'bot_e',
      roomKey: 'direct:master',
      contextGeneration: '1',
      frameworkId: 'exiting-rt',
      cwd: home,
      prompt: 'crash-me',
    });
    assert.equal(firstTurn.status, 'FAILED');
    assert.equal(firstTurn.failureCode, 'FRAMEWORK_UNAVAILABLE');

    // Next turn MUST open a fresh session and succeed (dead handle was evicted)
    const secondTurn = await exitAdapter.executeTurn({
      ...directContext,
      runId: 'r_exit_2',
      botId: 'bot_e',
      roomKey: 'direct:master',
      contextGeneration: '1',
      frameworkId: 'exiting-rt',
      cwd: home,
      prompt: 'after-crash',
    });
    assert.equal(secondTurn.status, 'COMPLETED');
    assert.equal(secondTurn.text, 'recovered:after-crash');
    await exitAdapter.dispose();

    // --- Fix #2b + #3 + #4: spy Runtime with configure() to assert exact open/resume/configure/dispose calls ---
    const openCalls: SessionOptions[] = [];
    const configureCalls: SessionConfiguration[] = [];
    let disposeCalls = 0;
    let openSeq = 0;
    let rejectNextPromptAsDisposed = false;

    const baseScripted = scriptedRuntime({
      id: 'spy-rt',
      turn: (t) => {
        t.say(`ok:${t.input}`);
      },
    });

    const spyRuntime = defineRuntime({
      id: 'spy-rt',
      brand: { name: 'Spy Runtime', icon: null },
      session: async (installation, options) => {
        openCalls.push({ ...options });
        const assignedId = options.resume ?? `spy_sess_${++openSeq}`;
        const real = await baseScripted.session(installation, {
          cwd: options.cwd,
          resume: assignedId,
        });
        const wrapped: Session = {
          ...real,
          configure: async (cfg: SessionConfiguration) => {
            configureCalls.push({ ...cfg });
            return {
              kind: 'accepted',
              seq: 0,
              requestId: `cfg_${configureCalls.length}`,
              request: {} as never,
              response: {} as never,
            };
          },
          prompt: async (input, opts) => {
            if (rejectNextPromptAsDisposed) {
              rejectNextPromptAsDisposed = false;
              return {
                kind: 'rejected',
                code: 'disposed',
                reason: 'Session was disposed externally',
                seq: 0,
                requestId: 'req_dead',
                request: {} as never,
                response: {} as never,
              };
            }
            return real.prompt(input, opts);
          },
          dispose: async () => {
            disposeCalls += 1;
            await real.dispose().catch(() => {});
            if (disposeCalls === 4) {
              // Simulate secondary dispose failure on dead-handle eviction; must be swallowed!
              throw new Error('secondary dispose failure');
            }
          },
        };
        return wrapped;
      },
    });

    const spyAdapter = new OarRuntimeAdapter({
      registry: createRuntimeRegistry([spyRuntime]),
    });

    // Turn 1: initial open with model + effort + persona A
    const t1 = await spyAdapter.executeTurn({
      ...directContext,
      runId: 'r_spy_1',
      botId: 'bot_s',
      roomKey: 'direct:master',
      contextGeneration: '1',
      frameworkId: 'spy-rt',
      modelId: 'model-a',
      reasoningEffort: 'high',
      persona: 'Persona A',
      cwd: home,
      prompt: 'p1',
    });
    assert.equal(t1.status, 'COMPLETED');
    assert.equal(openCalls.length, 1);
    assert.equal(openCalls[0].model, 'model-a');
    assert.equal(openCalls[0].appendSystemPrompt, 'Persona A');

    // Turn 2: same persona (with surrounding whitespace) + changed model -> in-place configure()
    const t2 = await spyAdapter.executeTurn({
      ...directContext,
      runId: 'r_spy_2',
      botId: 'bot_s',
      roomKey: 'direct:master',
      contextGeneration: '1',
      frameworkId: 'spy-rt',
      nativeSessionId: t1.nativeSessionId,
      modelId: 'model-b',
      reasoningEffort: 'medium',
      persona: '  Persona A  ',
      cwd: home,
      prompt: 'p2',
    });
    assert.equal(t2.status, 'COMPLETED');
    assert.equal(openCalls.length, 1, 'Same persona + non-null model change should use configure()');
    assert.equal(configureCalls.length, 1);
    assert.deepEqual(configureCalls[0], { model: 'model-b', effort: 'medium' });

    // Fix #3: persona changed -> dispose old handle & resume with new persona (NOT configure)
    const t3 = await spyAdapter.executeTurn({
      ...directContext,
      runId: 'r_spy_3',
      botId: 'bot_s',
      roomKey: 'direct:master',
      contextGeneration: '1',
      frameworkId: 'spy-rt',
      nativeSessionId: t1.nativeSessionId,
      modelId: 'model-b',
      reasoningEffort: 'medium',
      persona: 'Persona B',
      cwd: home,
      prompt: 'p3',
    });
    assert.equal(t3.status, 'COMPLETED');
    assert.equal(openCalls.length, 2, 'Persona change must dispose and resume');
    assert.equal(openCalls[1].resume, t1.nativeSessionId);
    assert.equal(openCalls[1].appendSystemPrompt, 'Persona B');
    assert.equal(configureCalls.length, 1);

    // Fix #4: modelId cleared back to null -> dispose & resume with omitted model (NOT configure)
    const t4 = await spyAdapter.executeTurn({
      ...directContext,
      runId: 'r_spy_4',
      botId: 'bot_s',
      roomKey: 'direct:master',
      contextGeneration: '1',
      frameworkId: 'spy-rt',
      nativeSessionId: t1.nativeSessionId,
      modelId: null,
      reasoningEffort: 'medium',
      persona: 'Persona B',
      cwd: home,
      prompt: 'p4',
    });
    assert.equal(t4.status, 'COMPLETED');
    assert.equal(openCalls.length, 3, 'Clearing modelId to null must dispose and resume');
    assert.equal(openCalls[2].resume, t1.nativeSessionId);
    assert.equal('model' in openCalls[2], false, 'Cleared modelId must omit model option on resume');
    assert.equal(configureCalls.length, 1, 'Clearing modelId to null must NOT call configure()');

    // Fix #3b: persona cleared to "" (normalized to null) -> dispose & resume with no persona
    const t5 = await spyAdapter.executeTurn({
      ...directContext,
      runId: 'r_spy_5',
      botId: 'bot_s',
      roomKey: 'direct:master',
      contextGeneration: '1',
      frameworkId: 'spy-rt',
      nativeSessionId: t1.nativeSessionId,
      modelId: null,
      reasoningEffort: 'medium',
      persona: '   ',
      cwd: home,
      prompt: 'p5',
    });
    assert.equal(t5.status, 'COMPLETED');
    assert.equal(openCalls.length, 4);
    assert.equal('appendSystemPrompt' in openCalls[3], false);

    // Fix #2b: rejected(disposed) evicts dead handle and swallows secondary dispose error -> next turn recovers
    rejectNextPromptAsDisposed = true;
    const t6 = await spyAdapter.executeTurn({
      ...directContext,
      runId: 'r_spy_6',
      botId: 'bot_s',
      roomKey: 'direct:master',
      contextGeneration: '1',
      frameworkId: 'spy-rt',
      nativeSessionId: t1.nativeSessionId,
      modelId: null,
      reasoningEffort: 'medium',
      persona: null,
      cwd: home,
      prompt: 'p6-dead',
    });
    assert.equal(t6.status, 'FAILED');
    assert.equal(disposeCalls, 4);

    const t7 = await spyAdapter.executeTurn({
      ...directContext,
      runId: 'r_spy_7',
      botId: 'bot_s',
      roomKey: 'direct:master',
      contextGeneration: '1',
      frameworkId: 'spy-rt',
      nativeSessionId: t1.nativeSessionId,
      modelId: null,
      reasoningEffort: 'medium',
      persona: null,
      cwd: home,
      prompt: 'p7-recovered',
    });
    assert.equal(t7.status, 'COMPLETED');
    assert.equal(t7.text, 'ok:p7-recovered');
    assert.equal(openCalls.length, 5, 'Next turn after disposed eviction must open fresh session');

    await spyAdapter.dispose();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('#629 run limits prefer environment over host.json, apply defaults and reject invalid values', t => {
  const home = makeTempHome('limits');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = {
    AICHAT_HOME: home, AICHAT_SERVER_URL: 'http://localhost', AICHAT_HOST_ID: 'h', AICHAT_HOST_SECRET: 'secret',
  };
  const limits = (overrides: NodeJS.ProcessEnv = {}) => {
    const config = loadHostConfig({ ...env, ...overrides });
    return [config.maxConcurrentRuns, config.maxRoomQueueDepth, config.turnTimeoutMs];
  };
  assert.deepEqual(limits(), [4, 10, 900_000]);
  const path = join(home, 'host.json');
  writeFileSync(path, JSON.stringify({ maxConcurrentRuns: 2, maxRoomQueueDepth: 3, turnTimeoutMs: 8_000 }));
  assert.deepEqual(limits(), [2, 3, 8_000]);
  assert.deepEqual(limits({
    AICHAT_MAX_CONCURRENT_RUNS: '1', AICHAT_MAX_ROOM_QUEUE_DEPTH: '1', AICHAT_TURN_TIMEOUT_MS: '5000',
  }), [1, 1, 5_000]);
  for (const [name, value] of Object.entries({
    AICHAT_MAX_CONCURRENT_RUNS: '0', AICHAT_MAX_ROOM_QUEUE_DEPTH: '1.5', AICHAT_TURN_TIMEOUT_MS: '4999',
  })) {
    assert.throws(() => limits({ [name]: value }), new RegExp(name));
  }
  writeFileSync(path, JSON.stringify({ turnTimeoutMs: 2 ** 31 }));
  assert.throws(() => limits(), /turnTimeoutMs/);
  assert.deepEqual(limits({ AICHAT_TURN_TIMEOUT_MS: '6000' }), [4, 10, 6_000]);
});

async function guardedHost(t: TestContext) {
  const home = makeTempHome('guards');
  const store = new HostStateStore(join(home, 'host.sqlite'));
  const server = new InMemoryServerAdapter();
  const runtime = scriptedOar({ server });
  const host = new HostRuntime({
    hostId: server.hostId, aichatHome: home, server, runtime, store,
    maxConcurrentRuns: 1, maxRoomQueueDepth: 1, turnTimeoutMs: 5_000,
  });
  t.after(async () => {
    await host.stop();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const emit = (deliveryId: string, seq: string, botId = 'bot') => {
    const trigger = makeTrigger({ deliveryId, botId, scope: { kind: 'group', groupId: 'room' } });
    trigger.message.seq = seq;
    server.emitTrigger(trigger);
  };
  const watermark = () => store.getSession('bot', 'group:room:main', '1', 0)?.lastAbsorbedSeq;
  await host.start();
  emit('warm', '7');
  await host.waitForIdle();
  assert.equal(watermark(), 7);
  server.httpResultSubmissions.length = 0;
  server.contextRequests.length = 0;
  return { store, server, host, runtime, emit, watermark };
}

test('#629 queue full fails after ack, queued run.cancel yields the slot without fetching context', async t => {
  const { store, server, host, runtime, emit, watermark } = await guardedHost(t);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  runtime.executeTurn = async () => {
    await pending;
    return { status: 'NO_REPLY', nativeSessionId: 'session' };
  };
  try {
    emit('running', '8');
    await setImmediate();
    server.scriptHttpResultOutcomes([{ kind: 'TERMINAL', conflict: true, status: 409 }]);
    emit('full', '9');
    emit('cancelled', '10', 'second');
    emit('next', '11', 'third');
    await setImmediate();
    const full = store.getDelivery('full')!;
    assert.ok(full.runId);
    assert.equal(full.state, 'FAILED');
    assert.equal(full.outboxPending, false);
    assert.deepEqual(server.httpResultSubmissions, [{
      runId: full.runId, botId: 'bot', connectionEpoch: server.connectionEpoch,
      state: 'FAILED', failureCode: 'HOST_QUEUE_FULL', failureSummary: '宿主当前房间排队已满，请稍后重试',
    }]);
    assert.equal(watermark(), 7);
    assert.equal(host.activeEntryCount, 3);
    assert.equal(store.getDelivery('cancelled')?.state, 'QUEUED');
    assert.deepEqual(server.contextRequests.map(r => r.deliveryId), ['running']);
    server.emitRunCancel({ deliveryId: 'cancelled' });
  } finally {
    release();
  }
  await setImmediate();
  assert.equal(store.getDelivery('cancelled')?.state, 'CANCELLED');
  assert.equal(store.getDelivery('cancelled')?.outboxPending, false);
  assert.equal(store.getDelivery('next')?.state, 'NO_REPLY');
  assert.deepEqual(server.contextRequests.map(r => r.deliveryId), ['running', 'next']);
  assert.equal(host.activeEntryCount, 0);
  assert.equal(watermark(), 8);
});

for (const outcome of ['aborted', 'throws', 'late completion', 'run.cancel']) {
  test(`#629 timeout only during executeTurn preserves watermark and lets cancellation win (${outcome})`, async t => {
    const { store, server, host, runtime, emit, watermark } = await guardedHost(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const fetchContext = server.fetchDeliveryContext.bind(server);
    server.fetchDeliveryContext = async (...args) => {
      t.mock.timers.tick(6_000);
      return fetchContext(...args);
    };
    let signal: AbortSignal | undefined;
    runtime.executeTurn = async (_, options) => {
      signal = options!.signal!;
      await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }));
      if (outcome === 'throws') throw new Error('aborted');
      if (outcome === 'late completion') return { status: 'COMPLETED', text: 'late', nativeSessionId: 'session' };
      return { status: 'CANCELLED', nativeSessionId: 'session' };
    };
    server.scriptHttpResultOutcomes([{ kind: 'RETRYABLE', status: 503 }]);
    emit('slow', '8');
    await setImmediate();
    t.mock.timers.tick(4_999);
    assert.equal(signal?.aborted, false);
    t.mock.timers.tick(1);
    assert.equal(signal?.aborted, true);
    if (outcome === 'run.cancel') server.emitRunCancel({ deliveryId: 'slow' });
    await host.waitForIdle();
    const row = store.getDelivery('slow')!;
    assert.equal(watermark(), 7);
    assert.equal(host.activeEntryCount, 0);
    if (outcome === 'run.cancel') {
      assert.equal(row.state, 'CANCELLED');
      assert.equal(row.outboxPending, false);
      assert.deepEqual(server.httpResultSubmissions, []);
    } else {
      assert.equal(row.state, 'FAILED');
      assert.equal(row.outboxPending, true);
      assert.deepEqual(server.httpResultSubmissions, [{
        runId: row.runId, botId: 'bot', connectionEpoch: server.connectionEpoch,
        state: 'FAILED', failureCode: 'RUN_TIMEOUT', failureSummary: '单轮执行超过最大时长限制，已自动中止',
      }]);
    }
    runtime.executeTurn = async (_, options) => {
      signal = options!.signal!;
      return { status: 'NO_REPLY' };
    };
    emit('reused', '9');
    await host.waitForIdle();
    t.mock.timers.tick(5_000);
    assert.equal(signal?.aborted, false);
    assert.equal(watermark(), 9);
  });
}

test('#633 trigger → HTTP context → OAR MCP send → silent completion → NO_REPLY advances watermark', async t => {
  const home = makeTempHome('silent');
  const store = new HostStateStore(join(home, 'host.sqlite'));
  const server = new InMemoryServerAdapter('host');
  const requests: string[] = [];
  const api = createServer((req, res) => {
    requests.push(req.url!);
    if (req.url === '/api/v2/host/session') {
      res.end(JSON.stringify({ hostId: 'host', accessToken: 'token' }));
      return;
    }
    assert.equal(req.headers.authorization, 'Bearer token');
    res.end(JSON.stringify({
      deliveryId: 'silent', roomId: 'rm_default', roomType: 'GROUP', botId: 'bot', botDisplayName: 'Bot',
      triggerSenderId: 'u_owner_01', triggerSenderDisplayName: 'Owner', triggerMessageSeq: '7',
      effectiveAfterSeq: '0', targetMemberEpoch: '0', promptTemplate: '{{currentMessage}}', contextMessages: [],
    }));
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const addr = api.address();
  assert.ok(addr && typeof addr === 'object');
  const http = new HttpWsServerAdapter({
    serverUrl: `http://127.0.0.1:${addr.port}`, hostId: 'host', hostSecret: 'secret',
  });
  server.fetchDeliveryContext = http.fetchDeliveryContext.bind(http);
  const runtime = scriptedOar({
    server,
    async onTurn(_, turn) {
      const endpoint = turn.options.mcpServers![0];
      assert.ok('url' in endpoint && 'headers' in endpoint);
      turn.say('准备发送');
      const args = { text: '已完成' };
      const name = 'aichat_send_message';
      await turn.tool(name, JSON.stringify(args), async () => {
        const response = await fetch(endpoint.url, {
          method: 'POST', headers: { ...endpoint.headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        });
        const { result } = await response.json() as { result: { content: { text: string }[]; isError?: boolean } };
        assert.ok(!result.isError);
        return result.content[0].text;
      });
      turn.say('NO_REPLY');
    },
  });
  const host = new HostRuntime({ aichatHome: home, server, runtime, store, hostId: 'host' });
  t.after(async () => {
    await host.stop();
    await http.disconnect();
    api.closeAllConnections();
    api.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  await host.start();
  const trigger = makeTrigger({ botId: 'bot', deliveryId: 'silent', scope: { kind: 'group', groupId: 'group' } });
  trigger.message.seq = '7';
  server.emitTrigger(trigger);
  await host.waitForIdle();
  assert.deepEqual(requests, ['/api/v2/host/session', '/api/v2/host/deliveries/silent/context?afterSeq=0']);
  assert.deepEqual(server.botMessages.map(msg => msg.body.text), ['已完成']);
  assert.deepEqual(server.httpResultSubmissions.map(row => row.state), ['NO_REPLY']);
  assert.equal(store.getDelivery('silent')?.resultText, null);
  assert.equal(store.getSession('bot', 'group:group:main', '1')?.lastAbsorbedSeq, 7);
});
