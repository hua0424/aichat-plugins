#!/usr/bin/env node
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpWsServerAdapter } from '../adapters/http-ws-server-adapter.js';
import { OarRuntimeAdapter } from '../adapters/oar-runtime-adapter.js';
import { HostRuntime } from '../core/host-runtime.js';
import { HostStateStore } from '../core/host-state-store.js';
import { DEFAULT_SERVER_URL, loadHostConfig, resolveAichatHome } from './config.js';

function printUsage(): void {
  console.log(
    [
      'Usage: aichat-host <command>',
      '',
      'Commands:',
      '  start    Start the Host process and connect to /ws/host',
      '  doctor   Check environment, config, OAR runtimes, and server connectivity',
      '',
      'Configuration ($AICHAT_HOME/host.json, overridden by env vars):',
      '  AICHAT_HOME           Host data root (default: ~/.aichat; 1 dir = 1 Host)',
      `  AICHAT_SERVER_URL     HuLa-Server base URL (default: ${DEFAULT_SERVER_URL})`,
      '  AICHAT_HOST_ID        Host ID (h_...)',
      '  AICHAT_HOST_SECRET    Host secret',
      '  AICHAT_MAX_CONCURRENT_RUNS   Global run limit (default: 4)',
      '  AICHAT_MAX_ROOM_QUEUE_DEPTH  Per-Bot room depth including running turn (default: 10)',
      '  AICHAT_TURN_TIMEOUT_MS       Turn timeout in ms (default: 900000)',
    ].join('\n'),
  );
}

async function runStart(): Promise<number> {
  const config = loadHostConfig();
  mkdirSync(config.aichatHome, { recursive: true });

  const dbPath = join(config.aichatHome, 'host.sqlite');
  const store = new HostStateStore(dbPath);
  const serverAdapter = new HttpWsServerAdapter({
    serverUrl: config.serverUrl,
    hostId: config.hostId,
    hostSecret: config.hostSecret,
    onLog: (level, message, detail) => {
      const line = `[aichat-host] [${level}] ${message}`;
      if (level === 'error') console.error(line, detail ?? '');
      else if (level === 'warn') console.warn(line, detail ?? '');
      else console.log(line);
    },
  });

  const runtimeAdapter = new OarRuntimeAdapter({
    server: serverAdapter,
    extraRuntimes: config.extraRuntimes,
    sessionIdleTtlMs: config.sessionIdleTtlMs,
    maxCachedSessions: config.maxCachedSessions,
    baseDir: config.aichatHome,
  });
  const hostRuntime = new HostRuntime({
    hostId: config.hostId,
    aichatHome: config.aichatHome,
    server: serverAdapter,
    runtime: runtimeAdapter,
    maxConcurrentRuns: config.maxConcurrentRuns,
    maxRoomQueueDepth: config.maxRoomQueueDepth,
    turnTimeoutMs: config.turnTimeoutMs,
    store,
    onLog: (level, message, detail) => {
      const line = `[aichat-host] [${level}] ${message}`;
      if (level === 'error') console.error(line, detail ?? '');
      else if (level === 'warn') console.warn(line, detail ?? '');
      else console.log(line);
    },
  });

  return new Promise<number>((resolveExit) => {
    let exiting = false;
    const shutdown = async (code: number, reason: string) => {
      if (exiting) return;
      exiting = true;
      console.log(`[aichat-host] Shutting down (${reason})...`);
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
      await hostRuntime.stop();
      store.close();
      resolveExit(code);
    };

    const onSigInt = () => {
      void shutdown(0, 'SIGINT');
    };
    const onSigTerm = () => {
      void shutdown(0, 'SIGTERM');
    };
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);

    serverAdapter.onFatalDisconnect((info) => {
      console.error(`[aichat-host] Fatal disconnect from server: ${info.reason}`);
      void shutdown(1, info.reason);
    });

    hostRuntime.start().catch((error) => {
      console.error(
        `[aichat-host] Startup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      void shutdown(1, 'startup_failed');
    });
  });
}

async function runDoctor(): Promise<number> {
  const aichatHome = resolveAichatHome();
  console.log(`Node.js: ${process.version} (${process.platform} ${process.arch})`);
  console.log(`AICHAT_HOME: ${aichatHome}`);

  let ok = true;
  let config: ReturnType<typeof loadHostConfig> | null = null;
  try {
    config = loadHostConfig();
    console.log(`Config: OK (hostId=${config.hostId}, serverUrl=${config.serverUrl})`);
    if (config.extraRuntimes.length > 0) {
      console.log(`Extra runtimes: ${config.extraRuntimes.join(', ')}`);
    }
  } catch (error) {
    ok = false;
    console.error(`Config: FAIL (${error instanceof Error ? error.message : String(error)})`);
  }

  const runtimeAdapter = new OarRuntimeAdapter({
    extraRuntimes: config?.extraRuntimes ?? [],
    baseDir: aichatHome,
  });
  try {
    const scan = await runtimeAdapter.scanHost();
    const installed = scan.frameworks.filter((f) => f.installed);
    console.log(
      `OAR scan: ${installed.length}/${scan.frameworks.length} framework(s) installed`,
    );
    for (const fw of installed) {
      const ver = fw.version ? ` v${fw.version}` : '';
      const detail = fw.authDetail ? ` (${fw.authDetail})` : '';
      console.log(`  - ${fw.id} (${fw.displayName})${ver}: auth=${fw.authStatus}${detail}`);
    }
  } catch (error) {
    ok = false;
    console.error(`OAR scan: FAIL (${error instanceof Error ? error.message : String(error)})`);
  } finally {
    await runtimeAdapter.dispose().catch(() => {});
  }

  if (config) {
    try {
      const res = await fetch(`${config.serverUrl}/health/live`, {
        method: 'GET',
        signal: AbortSignal.timeout(8_000),
      });
      await res.body?.cancel();
      if (res.ok) {
        console.log(`Server connectivity (/health/live): OK (HTTP ${res.status})`);
      } else {
        ok = false;
        console.error(`Server connectivity (/health/live): FAIL (HTTP ${res.status})`);
      }
    } catch (error) {
      ok = false;
      console.error(
        `Server connectivity (/health/live): FAIL (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  }

  return ok ? 0 : 1;
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const command = argv[0];
  if (!command || command === '-h' || command === '--help') {
    printUsage();
    return 0;
  }
  if (command === 'start') {
    return runStart();
  }
  if (command === 'doctor') {
    return runDoctor();
  }
  console.error(`Unknown command: "${command}"`);
  printUsage();
  return 1;
}

function isEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  main().then((code) => {
    process.exitCode = code;
  });
}
