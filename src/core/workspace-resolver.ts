import { lstatSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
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

  if (scope.kind === 'direct') {
    const safePeerId = assertWorkspaceSegment(scope.peerAccountId, 'peerAccountId');
    if (safePeerId === ownerAccountId) {
      return {
        roomKey: 'direct:master',
        cwd: join(botRoot, 'master'),
      };
    }
    return {
      roomKey: `direct:friend:${safePeerId}`,
      cwd: join(botRoot, 'friend', safePeerId),
    };
  }

  const safeGroupId = assertWorkspaceSegment(scope.groupId, 'groupId');
  if (scope.topicId != null && scope.topicId !== '') {
    const safeTopicId = assertWorkspaceSegment(scope.topicId, 'topicId');
    return {
      roomKey: `group:${safeGroupId}:topic:${safeTopicId}`,
      cwd: join(botRoot, 'group', safeGroupId, 'topic', safeTopicId),
    };
  }

  return {
    roomKey: `group:${safeGroupId}:main`,
    cwd: join(botRoot, 'group', safeGroupId, 'main'),
  };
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
