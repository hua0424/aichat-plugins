import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import {
  isAttachmentUnavailableError,
  normalizeMessageContent,
  type BotTrigger,
  type HostServerPort,
  type MixedAttachment,
} from '../ports/host-server-port.js';
import {
  renderPromptContext,
  type DownloadedTriggerAttachment,
  type ResolvedQuotedAttachment,
} from './prompt-context-renderer.js';

function attachmentExtension(contentType: string, baseName?: string | null): string {
  if (baseName) {
    const ext = extname(baseName);
    if (ext && /^\.[A-Za-z0-9]{1,11}$/.test(ext)) {
      return ext;
    }
  }
  switch (contentType.toLowerCase()) {
    case 'image/png':
      return '.png';
    case 'image/jpeg':
      return '.jpg';
    case 'image/gif':
      return '.gif';
    case 'image/webp':
      return '.webp';
    case 'application/pdf':
      return '.pdf';
    case 'text/plain':
      return '.txt';
    case 'application/json':
      return '.json';
    default:
      return '.bin';
  }
}

function safeAttachmentFileName(
  prefix: 'quoted' | 'current',
  index: number,
  attachmentId: string,
  contentType: string,
  fileName?: string | null,
): string {
  const safeId = (attachmentId.replace(/[^A-Za-z0-9_-]/g, '_') || 'att').slice(0, 64);
  const rawBaseName = fileName ? fileName.split(/[\\/]/).pop() ?? '' : '';
  const ext = attachmentExtension(contentType, rawBaseName);
  const rawStem =
    rawBaseName && ext && rawBaseName.endsWith(ext)
      ? rawBaseName.slice(0, -ext.length)
      : rawBaseName;
  const safeStem = rawStem
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .replace(/^[_.-]+|[_.-]+$/g, '')
    .slice(0, 48);
  const seq = String(index + 1);
  return safeStem
    ? `${prefix}-${seq}-${safeId}-${safeStem}${ext}`
    : `${prefix}-${seq}-${safeId}${ext}`;
}

export async function prepareTurnInput({
  server, trigger, afterSeq, signal, logger,
}: {
  server: Pick<HostServerPort, 'fetchDeliveryContext' | 'downloadAttachment'>;
  trigger: BotTrigger;
  afterSeq: number;
  signal: AbortSignal;
  logger: (level: 'warn', message: string) => void;
}) {
  let tempDir: string | undefined;
  const cleanup = () => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  };

  const download = async (prefix: 'quoted' | 'current', index: number, attachment: MixedAttachment) => {
    signal.throwIfAborted();
    const { attachmentId, contentType, fileName, kind } = attachment;
    tempDir ??= mkdtempSync(join(tmpdir(), 'aichat-input-'));
    const path = join(tempDir, safeAttachmentFileName(prefix, index, attachmentId, contentType, fileName));
    await server.downloadAttachment(trigger.deliveryId, attachmentId, path, signal);
    signal.throwIfAborted();
    return { kind, path, attachment };
  };

  try {
    signal.throwIfAborted();
    const deliveryContext = await server.fetchDeliveryContext(trigger.deliveryId, afterSeq, signal);
    signal.throwIfAborted();

    const quotedAttachments: ResolvedQuotedAttachment[] = [];
    if (deliveryContext.quotedMessage) {
      const quoted = normalizeMessageContent(deliveryContext.quotedMessage);
      for (const [index, attachment] of quoted.attachments.entries()) {
        try {
          const file = await download('quoted', index, attachment);
          quotedAttachments.push({ status: 'downloaded', ...file });
        } catch (error) {
          signal.throwIfAborted();
          if (!isAttachmentUnavailableError(error) || error.name === 'AbortError') throw error;
          quotedAttachments.push({ status: 'unavailable', kind: attachment.kind, attachment });
        }
      }
    }

    // Unlike quoted files, every attachment in the triggering message is required.
    const currentAttachments: DownloadedTriggerAttachment[] = [];
    const current = normalizeMessageContent(trigger.message);
    for (const [index, attachment] of current.attachments.entries()) {
      currentAttachments.push(await download('current', index, attachment));
    }

    signal.throwIfAborted();
    const rendered = renderPromptContext({
      botId: trigger.botId,
      triggerMessage: trigger.message,
      context: deliveryContext,
      quotedAttachments,
      currentAttachments,
    });
    return { deliveryContext, rendered, cleanup };
  } catch (error) {
    try {
      cleanup();
    } catch {
      logger('warn', 'Failed to remove temporary input files');
    }
    throw error;
  }
}
