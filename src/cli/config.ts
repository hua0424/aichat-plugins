import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DEFAULT_MAX_CACHED_SESSIONS, DEFAULT_SESSION_IDLE_TTL_MS } from '../adapters/oar-runtime-adapter.js';
import { DEFAULT_TURN_TIMEOUT_MS } from '../core/host-runtime.js';
import { DEFAULT_MAX_CONCURRENT_RUNS, DEFAULT_MAX_ROOM_QUEUE_DEPTH } from '../core/run-scheduler.js';

interface RunLimits {
  maxConcurrentRuns: number;
  maxRoomQueueDepth: number;
  turnTimeoutMs: number;
  sessionIdleTtlMs: number;
  maxCachedSessions: number;
}

export interface HostConfigFile extends Partial<RunLimits> {
  serverUrl?: string;
  hostId?: string;
  hostSecret?: string;
  extraRuntimes?: string[];
}

export interface HostConfig extends RunLimits {
  aichatHome: string;
  configPath: string;
  serverUrl: string;
  hostId: string;
  hostSecret: string;
  extraRuntimes: string[];
}

function expandHomePath(raw: string): string {
  if (raw === '~') return homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return join(homedir(), raw.slice(2));
  }
  return raw;
}

export function resolveAichatHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.AICHAT_HOME?.trim();
  if (configured) {
    return resolve(expandHomePath(configured));
  }
  return join(homedir(), '.aichat');
}

export function loadHostConfig(env: NodeJS.ProcessEnv = process.env): HostConfig {
  const aichatHome = resolveAichatHome(env);
  const configPath = join(aichatHome, 'host.json');

  let fileData: HostConfigFile = {};
  if (existsSync(configPath)) {
    const raw = readFileSync(configPath, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(
        `Failed to parse ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Invalid ${configPath}: expected a JSON object`);
    }
    fileData = parsed as HostConfigFile;
  }

  const serverUrlRaw = env.AICHAT_SERVER_URL?.trim() || fileData.serverUrl?.trim() || '';
  const hostId = env.AICHAT_HOST_ID?.trim() || fileData.hostId?.trim() || '';
  const hostSecret = env.AICHAT_HOST_SECRET?.trim() || fileData.hostSecret?.trim() || '';

  if (!serverUrlRaw) {
    throw new Error(
      `Missing serverUrl: set AICHAT_SERVER_URL or "serverUrl" in ${configPath}`,
    );
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(serverUrlRaw);
  } catch {
    throw new Error(`Invalid serverUrl "${serverUrlRaw}": expected an http(s) URL`);
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(`Invalid serverUrl protocol "${parsedUrl.protocol}": expected http: or https:`);
  }
  const serverUrl = serverUrlRaw.replace(/\/+$/, '');

  if (!hostId) {
    throw new Error(`Missing hostId: set AICHAT_HOST_ID or "hostId" in ${configPath}`);
  }
  if (!hostSecret) {
    throw new Error(
      `Missing hostSecret: set AICHAT_HOST_SECRET or "hostSecret" in ${configPath}`,
    );
  }

  const extraRuntimes: string[] = [];
  if (fileData.extraRuntimes !== undefined) {
    if (
      !Array.isArray(fileData.extraRuntimes) ||
      !fileData.extraRuntimes.every((item) => typeof item === 'string' && item.trim().length > 0)
    ) {
      throw new Error(`Invalid "extraRuntimes" in ${configPath}: expected string[]`);
    }
    extraRuntimes.push(...fileData.extraRuntimes.map((item) => item.trim()));
  }

  function limit(key: keyof RunLimits, envKey: string, fallback: number, min = 1, max = Number.MAX_SAFE_INTEGER) {
    const raw = env[envKey]?.trim();
    const value = raw ? Number(raw) : fileData[key] === undefined ? fallback : fileData[key];
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error(`Invalid ${raw ? envKey : key}: expected an integer between ${min} and ${max}`);
    }
    return value;
  }

  return {
    aichatHome,
    configPath,
    serverUrl,
    hostId,
    hostSecret,
    extraRuntimes,
    maxConcurrentRuns: limit('maxConcurrentRuns', 'AICHAT_MAX_CONCURRENT_RUNS', DEFAULT_MAX_CONCURRENT_RUNS),
    maxRoomQueueDepth: limit('maxRoomQueueDepth', 'AICHAT_MAX_ROOM_QUEUE_DEPTH', DEFAULT_MAX_ROOM_QUEUE_DEPTH),
    maxCachedSessions: limit('maxCachedSessions', 'AICHAT_MAX_CACHED_SESSIONS', DEFAULT_MAX_CACHED_SESSIONS),
    sessionIdleTtlMs: limit('sessionIdleTtlMs', 'AICHAT_SESSION_IDLE_TTL_MS', DEFAULT_SESSION_IDLE_TTL_MS, 0, 2_147_483_647),
    // Larger delays overflow Node timers and would abort a turn almost immediately.
    turnTimeoutMs: limit('turnTimeoutMs', 'AICHAT_TURN_TIMEOUT_MS', DEFAULT_TURN_TIMEOUT_MS, 5_000, 2_147_483_647),
  };
}
