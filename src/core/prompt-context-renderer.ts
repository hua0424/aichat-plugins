import {
  normalizeMessageContent,
  type ContextAttachment,
  type ContextMessage,
  type DeliveryContextResponse,
  type SenderType,
  type TriggerAttachment,
  type TriggerMessage,
} from '../ports/host-server-port.js';
import type { TurnAttachmentInput } from '../ports/runtime-engine-port.js';

export type DownloadedAttachmentKind = 'IMAGE' | 'FILE';

export interface DownloadedTriggerAttachment {
  kind: DownloadedAttachmentKind;
  path: string;
  attachment: TriggerAttachment;
}

export type ResolvedQuotedAttachment =
  | {
      status: 'downloaded';
      kind: DownloadedAttachmentKind;
      path: string;
      attachment: ContextAttachment;
    }
  | {
      status: 'unavailable';
      kind: DownloadedAttachmentKind;
      attachment: ContextAttachment;
    };

export interface RenderPromptContextInput {
  botId: string;
  triggerMessage: TriggerMessage;
  context: DeliveryContextResponse;
  quotedAttachments?: readonly ResolvedQuotedAttachment[];
  currentAttachments?: readonly DownloadedTriggerAttachment[];
  /** @deprecated Prefer quotedAttachments */
  quotedAttachment?: ResolvedQuotedAttachment | null;
  /** @deprecated Prefer currentAttachments */
  currentAttachment?: DownloadedTriggerAttachment | null;
}

export interface RenderedPromptContext {
  prompt: string;
  images: TurnAttachmentInput[];
}

type PlaceholderKey =
  | 'roomName'
  | 'botDisplayName'
  | 'senderDisplayName'
  | 'contextMessages'
  | 'quotedMessage'
  | 'currentMessage';

const PLACEHOLDER_RE =
  /\{\{(roomName|botDisplayName|senderDisplayName|contextMessages|quotedMessage|currentMessage)\}\}/g;

const OPTIONAL_SECTION_KEYS = new Set<PlaceholderKey>(['contextMessages', 'quotedMessage']);
const BARE_HEADING_RE = /^(?:#{1,6}\s+\S|【[^】]+】\s*$|\[[^\]]+\]\s*$|\S.*[:：]\s*$)/;

export function isImageContentType(contentType: string): boolean {
  return contentType.trim().toLowerCase().startsWith('image/');
}

function attachmentLabel(attachment: { fileName?: string | null; attachmentId: string }): string {
  const trimmed = attachment.fileName?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : attachment.attachmentId;
}

function formatSenderRole(senderId: string, senderType: SenderType, botId: string): string {
  if (senderId === botId) {
    return 'BOT · 你自己';
  }
  return senderType;
}

function formatMessageHeader(msg: ContextMessage, botId: string): string {
  const role = formatSenderRole(msg.senderId, msg.senderType, botId);
  return `[${msg.committedAt}] ${msg.senderDisplayName} [${role}] (${msg.senderId})`;
}

function formatHistoryMessage(msg: ContextMessage, botId: string): string {
  const header = formatMessageHeader(msg, botId);
  const parts = normalizeMessageContent(msg);
  if (parts.attachments.length === 0) {
    return `${header}: ${parts.text ?? ''}`;
  }
  const attSummaries = parts.attachments.map((att) => {
    const label = attachmentLabel(att);
    const typeTag = att.kind === 'IMAGE' ? '图片' : '文件';
    return `[${typeTag}: ${label}, attachmentId=${att.attachmentId}]`;
  });
  if (parts.text !== null) {
    return `${header}: ${parts.text}\n${attSummaries.join('\n')}`;
  }
  return `${header}: ${attSummaries.join('\n')}`;
}

function resolveAttachmentAt<T extends { attachment: { attachmentId: string } }>(
  list: readonly T[],
  index: number,
  attachmentId: string,
): T | undefined {
  const direct = list[index];
  if (direct && direct.attachment.attachmentId === attachmentId) {
    return direct;
  }
  return list.find((item) => item.attachment.attachmentId === attachmentId);
}

function formatQuotedMessage(
  msg: ContextMessage,
  botId: string,
  quotedAttachments: readonly ResolvedQuotedAttachment[],
  images: TurnAttachmentInput[],
): string {
  const header = formatMessageHeader(msg, botId);
  const parts = normalizeMessageContent(msg);
  if (parts.attachments.length === 0) {
    return `${header}: ${parts.text ?? ''}`;
  }

  const attLines = parts.attachments.map((att, index) => {
    const label = attachmentLabel(att);
    const typeTag = att.kind === 'IMAGE' ? '引用图片' : '引用文件';
    const resolved = resolveAttachmentAt(quotedAttachments, index, att.attachmentId);

    if (!resolved || resolved.status === 'unavailable') {
      return `[${typeTag}: ${label} (附件已过期/不可用)]`;
    }

    if (resolved.kind === 'IMAGE' && isImageContentType(resolved.attachment.contentType)) {
      images.push({
        path: resolved.path,
        contentType: resolved.attachment.contentType,
        ...(resolved.attachment.fileName
          ? { fileName: resolved.attachment.fileName }
          : {}),
      });
      const imageIndex = images.length;
      return `[图${imageIndex}: 引用图片 ${label}]`;
    }

    return `[引用文件: ${label}, 本地路径: ${resolved.path}]`;
  });

  if (parts.text !== null) {
    return `${header}: ${parts.text}\n${attLines.join('\n')}`;
  }
  return `${header}: ${attLines.join('\n')}`;
}

function formatCurrentMessage(
  context: DeliveryContextResponse,
  triggerMessage: TriggerMessage,
  currentAttachments: readonly DownloadedTriggerAttachment[],
  images: TurnAttachmentInput[],
): string {
  const parts = normalizeMessageContent(triggerMessage);
  const lines: string[] = [];
  if (context.triggerSenderType === 'BOT') {
    lines.push(`[发送者为另一位 Bot: ${context.triggerSenderDisplayName} (${context.triggerSenderId})]`);
  }
  if (parts.text !== null) lines.push(parts.text);

  const attLines = parts.attachments.map((att, index) => {
    const label = attachmentLabel(att);
    const resolved = resolveAttachmentAt(currentAttachments, index, att.attachmentId);

    if (!resolved) {
      const typeTag = att.kind === 'IMAGE' ? '图片' : '文件';
      return `[${typeTag}: ${label}]`;
    }

    if (resolved.kind === 'IMAGE' && isImageContentType(resolved.attachment.contentType)) {
      images.push({
        path: resolved.path,
        contentType: resolved.attachment.contentType,
        ...(resolved.attachment.fileName
          ? { fileName: resolved.attachment.fileName }
          : {}),
      });
      const imageIndex = images.length;
      return `[图${imageIndex}: 当前消息图片 ${label}]`;
    }

    return `[文件: ${label}, 本地路径: ${resolved.path}]`;
  });

  return [...lines, ...attLines].join('\n');
}

function extractPlaceholders(text: string): PlaceholderKey[] {
  const keys: PlaceholderKey[] = [];
  for (const match of text.matchAll(PLACEHOLDER_RE)) {
    keys.push(match[1] as PlaceholderKey);
  }
  return keys;
}

function foldEmptySectionsInTemplate(
  template: string,
  emptyOptionalKeys: ReadonlySet<PlaceholderKey>,
): string {
  const normalized = template.replace(/\r\n/g, '\n');
  if (emptyOptionalKeys.size === 0) {
    return normalized.trim();
  }

  const rawBlocks = normalized.split(/\n[ \t]*\n/);
  const keptBlocks: string[] = [];

  for (const block of rawBlocks) {
    const blockKeys = extractPlaceholders(block);
    const hasEmptyOptional = blockKeys.some((k) => emptyOptionalKeys.has(k));

    if (!hasEmptyOptional) {
      keptBlocks.push(block);
      continue;
    }

    // If every placeholder in this paragraph block is an empty optional section placeholder,
    // drop the whole block so neither orphaned headings nor extra blank lines remain.
    if (blockKeys.every((k) => emptyOptionalKeys.has(k))) {
      continue;
    }

    // Otherwise the empty optional placeholder shares a paragraph with other content:
    // drop empty optional placeholder lines (and any immediately preceding bare heading line).
    const lines = block.split('\n');
    const keptLines: string[] = [];
    for (const line of lines) {
      const lineKeys = extractPlaceholders(line);
      if (lineKeys.length > 0 && lineKeys.every((k) => emptyOptionalKeys.has(k))) {
        const prev = keptLines.at(-1);
        if (
          prev !== undefined &&
          extractPlaceholders(prev).length === 0 &&
          BARE_HEADING_RE.test(prev.trim())
        ) {
          keptLines.pop();
        }
        continue;
      }
      keptLines.push(line);
    }

    const rebuilt = keptLines.join('\n').trim();
    if (rebuilt.length > 0) {
      keptBlocks.push(rebuilt);
    }
  }

  return keptBlocks
    .join('\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Pure in-memory Deep Module for #615 prompt assembly.
 * - Uses fixed named placeholder substitution only (no third-party template engine).
 * - Folds empty optional sections cleanly without orphaned headings or extra blank lines.
 * - Preserves strict 1-based numbering aligned with the returned `images[]` order.
 * - Keeps non-image FILE attachments out of `images[]` and injects their local temp paths.
 * - Keeps historical message attachments un-downloaded with light `attachmentId` summaries.
 */
export function renderPromptContext(input: RenderPromptContextInput): RenderedPromptContext {
  const { botId, triggerMessage, context } = input;
  const quotedAttachments: readonly ResolvedQuotedAttachment[] =
    input.quotedAttachments ?? (input.quotedAttachment ? [input.quotedAttachment] : []);
  const currentAttachments: readonly DownloadedTriggerAttachment[] =
    input.currentAttachments ?? (input.currentAttachment ? [input.currentAttachment] : []);
  const images: TurnAttachmentInput[] = [];

  const contextSection =
    context.contextMessages.length > 0
      ? `【近期群聊记录】\n${context.contextMessages
          .map((msg) => formatHistoryMessage(msg, botId))
          .join('\n')}`
      : '';

  const quotedSection = context.quotedMessage
    ? `【引用的消息】\n${formatQuotedMessage(
        context.quotedMessage,
        botId,
        quotedAttachments,
        images,
      )}`
    : '';

  const currentSection = formatCurrentMessage(context, triggerMessage, currentAttachments, images);

  const values: Record<PlaceholderKey, string> = {
    roomName: context.roomName ?? '',
    botDisplayName: context.botDisplayName,
    senderDisplayName: context.triggerSenderDisplayName,
    contextMessages: contextSection,
    quotedMessage: quotedSection,
    currentMessage: currentSection,
  };

  const emptyOptionalKeys = new Set<PlaceholderKey>();
  for (const key of OPTIONAL_SECTION_KEYS) {
    if (values[key].length === 0) {
      emptyOptionalKeys.add(key);
    }
  }

  const skeleton = foldEmptySectionsInTemplate(context.promptTemplate, emptyOptionalKeys);
  const prompt = skeleton
    .replace(PLACEHOLDER_RE, (_match, key: string) => values[key as PlaceholderKey])
    .trim();

  return { prompt, images };
}
