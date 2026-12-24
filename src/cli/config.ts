import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export interface HostConfigFile {
  serverUrl?: string;
  hostId?: string;
  hostSecret?: string;
  extraRuntimes?: string[];
}

export interface HostConfig {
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

  return {
    aichatHome,
    configPath,
    serverUrl,
    hostId,
    hostSecret,
    extraRuntimes,
  };
}
