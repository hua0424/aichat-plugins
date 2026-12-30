import { accessSync, constants, lstatSync, mkdirSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type { TriggerScope } from '../ports/host-server-port.js';

export const WORKSPACE_SEGMENT_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface ResolvedWorkspace {
  roomKey: string;
  cwd: string;
}

export function assertWorkspaceSegment(value: string, label: string): string {
  if (!WORKSPACE_SEGMENT_RE.test(value)) {
    throw new Error(`Invalid workspace segment for ${label}`);
  }
  return value;
}

/**
 * Core Module 1: WorkspaceResolver.
 * Pure deterministic mapping from (aichatHome, botId, ownerAccountId, scope) to (roomKey, cwd).
 */
export function resolveWorkspace(
  aichatHome: string,
  botId: string,
  ownerAccountId: string,
  scope: TriggerScope,
): ResolvedWorkspace {
  const safeBotId = assertWorkspaceSegment(botId, 'botId');
  const botRoot = join(aichatHome, 'workspaces', safeBotId);

  let roomKey: string;
  let cwd: string;
  if (scope.kind === 'direct') {
    const peer = assertWorkspaceSegment(scope.peerAccountId, 'peerAccountId');
    const master = peer === ownerAccountId;
    roomKey = master ? 'direct:master' : `direct:friend:${peer}`;
    cwd = master ? join(botRoot, 'master') : join(botRoot, 'friend', peer);
  } else {
    const group = assertWorkspaceSegment(scope.groupId, 'groupId');
    roomKey = `group:${group}`;
    cwd = join(botRoot, 'group', group);
    if (scope.topicId == null) {
      return { roomKey: `${roomKey}:main`, cwd: join(cwd, 'main') };
    }
  }

  if (scope.topicId == null) return { roomKey, cwd };
  const topic = assertWorkspaceSegment(scope.topicId, 'topicId');
  return { roomKey: `${roomKey}:topic:${topic}`, cwd: join(cwd, 'topic', topic) };
}

/** Wire syntax only. Host-specific path and access checks belong to the queued run. */
export function isCustomWorkspacePath(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 &&
    !/\p{Cc}/u.test(value) && [...value].length <= 1024;
}

export function validateCustomWorkspaceDirectory(customCwd: string): boolean {
  if (!isCustomWorkspacePath(customCwd) || !isAbsolute(customCwd)) return false;
  try {
    if (!statSync(customCwd).isDirectory()) return false;
    accessSync(customCwd, constants.R_OK | constants.W_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function ensureWorkspaceDirectory(cwd: string): void {
  mkdirSync(cwd, { recursive: true });
}

/** Direct overwrites must not follow directory/file symlinks or modify a hard-linked file. */
export function assertSafeDownloadPath(path: string): void {
  if (!lstatSync(dirname(path)).isDirectory()) throw new Error('Unsafe attachment path');
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.nlink !== 1)) {
    throw new Error('Unsafe attachment path');
  }
}
