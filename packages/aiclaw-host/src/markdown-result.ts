import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { attachmentLimit, inlineLimit, markdownProtocol, sha } from './protocol.js';

export interface MarkdownFile {
  byteSize: number;
  contentSha256: string;
  reference?: { attachmentId: string; stagedExpiresAt: string };
}

export const markdownFilename = (deliveryId: string, runId: string) =>
  `result-${sha(JSON.stringify([deliveryId, runId]))}.md`;

export function markdownCapability(origin: string, enabled: boolean | undefined, value: unknown) {
  if (enabled !== true || !['127.0.0.1', '[::1]'].includes(new URL(origin).hostname) ||
      !value || typeof value !== 'object') return;
  const { protocol, maxAttachmentBytes } = value as Record<string, unknown>;
  if (protocol === markdownProtocol && typeof maxAttachmentBytes === 'number' &&
      Number.isSafeInteger(maxAttachmentBytes) && maxAttachmentBytes > inlineLimit && maxAttachmentBytes <= attachmentLimit)
    return maxAttachmentBytes;
}

export function verifiedMarkdownPath(root: string, deliveryId: string, runId: string, metadata: MarkdownFile) {
  const path = join(root, markdownFilename(deliveryId, runId));
  try {
    const fd = openSync(path, 'r');
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size !== metadata.byteSize || stat.size > attachmentLimit) return;
      const hash = createHash('sha256');
      const buffer = Buffer.allocUnsafe(64 * 1024);
      let remaining = stat.size;
      while (remaining > 0) {
        const n = readSync(fd, buffer, 0, Math.min(remaining, buffer.length), null);
        if (!n) return;
        hash.update(buffer.subarray(0, n));
        remaining -= n;
      }
      if (fstatSync(fd).size === stat.size && hash.digest('hex') === metadata.contentSha256) return path;
    } finally { closeSync(fd); }
  } catch { return; }
}
