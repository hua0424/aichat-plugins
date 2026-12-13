import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { attachmentLimit, inlineLimit, markdownProtocol, sha } from './protocol.js';

export interface ResultFile {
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

// Hold the checked inode through upload, including when a pathname is replaced.
export function verifiedFile(path: string, metadata: ResultFile) {
  try {
    const before = lstatSync(path);
    if (!before.isFile()) return;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let keep = false;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || before.dev !== stat.dev || before.ino !== stat.ino ||
          (process.platform === 'win32' ? (stat.mode & 0o222) !== 0 : (stat.mode & 0o777) !== 0o400) ||
          stat.size !== metadata.byteSize || stat.size > attachmentLimit) return;
      const hash = createHash('sha256');
      const buffer = Buffer.allocUnsafe(64 * 1024);
      let remaining = stat.size;
      while (remaining > 0) {
        const n = readSync(fd, buffer, 0, Math.min(remaining, buffer.length), null);
        if (!n) return;
        hash.update(buffer.subarray(0, n));
        remaining -= n;
      }
      if (fstatSync(fd).size === stat.size && hash.digest('hex') === metadata.contentSha256) {
        keep = true;
        return fd;
      }
    } finally { if (!keep) closeSync(fd); }
  } catch { return; }
}
