import { fields } from './questions.js';
import { createHash } from 'node:crypto';

export const inlineLimit = 262144;
export const attachmentLimit = 52428800;
export const markdownProtocol = 'aiclaw.mock.markdown-result.v1';
export const markdownContentType = 'text/markdown; charset=utf-8';
export const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
export const opaque = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 512;
export const version = (value: unknown): value is string => typeof value === 'string' && /^\d+$/.test(value);
export const utc = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value));
export const frame = (type: string, payload: object, requestId?: string) => JSON.stringify({ v: 2, type, requestId, payload });

export const imageProtocol = 'aiclaw.mock.images.v1';
export type ImageMime = 'image/png' | 'image/jpeg';
export interface Attachment {
  attachmentId: string;
  contentType: string;
  byteSize: number;
  sha256: string;
  expiresAt: string;
}
export interface ReadyImage extends Attachment { contentType: ImageMime; state: 'READY' }
export function validImage(value: unknown): value is ReadyImage {
  return fields(value, 'attachmentId', 'contentType', 'byteSize', 'sha256', 'expiresAt', 'state') &&
    value.state === 'READY' && typeof value.attachmentId === 'string' && /^[a-f0-9-]{36}$/.test(value.attachmentId) &&
    (value.contentType === 'image/png' || value.contentType === 'image/jpeg') &&
    typeof value.byteSize === 'number' && Number.isSafeInteger(value.byteSize) &&
    value.byteSize > 0 && value.byteSize <= attachmentLimit &&
    typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/.test(value.sha256) &&
    utc(value.expiresAt) && new Date(value.expiresAt).toISOString() === value.expiresAt;
}

type Message = {
  messageId: string;
  senderId: string;
  senderType: 'HUMAN' | 'AICLAW';
  seq: string;
  mentions: string[];
  committedAt: string;
  inReplyTo?: string | null;
} & ({ kind: 'TEXT'; body: { text: string } } | { kind: 'IMAGE' | 'FILE'; body: Attachment } |
  { kind: 'IMAGES'; body: { protocol: string; text: string; images: ReadyImage[] } });
export interface Trigger {
  deliveryId: string;
  roomId: string;
  targetAiclawId: string;
  connectionEpoch: string;
  handoverDeadline: string;
  triggerUserId: string;
  configVersion: string;
  message: Message;
}

export function trigger(value: unknown, imagesEnabled = false, socialEnabled = false): Trigger | undefined {
  if (!value || typeof value !== 'object') return;
  const input = value as Trigger;
  const { message } = input;
  if (!opaque(input.deliveryId) || !opaque(input.roomId) || !opaque(input.targetAiclawId) ||
      !opaque(input.connectionEpoch) || !opaque(input.triggerUserId) || !version(input.configVersion) ||
      !utc(input.handoverDeadline) || !message || !opaque(message.messageId) || !version(message.seq) ||
      (message.senderType !== 'HUMAN' && !(socialEnabled && message.senderType === 'AICLAW' &&
        message.senderId !== input.targetAiclawId && message.mentions?.length === 1 &&
        message.mentions[0] === input.targetAiclawId)) || message.senderId !== input.triggerUserId || !utc(message.committedAt) ||
      !Array.isArray(message.mentions) || !message.mentions.every(opaque) ||
      (message.inReplyTo != null && !opaque(message.inReplyTo)) || !message.body) return;
  let body: Message['body'];
  if (message.kind === 'IMAGES') {
    const { protocol, text, images } = message.body;
    if (!imagesEnabled || !fields(message.body, 'protocol', 'text', 'images') || protocol !== imageProtocol ||
        typeof text !== 'string' || Buffer.byteLength(text) > inlineLimit || !Array.isArray(images) ||
        !images.length || images.length > 4 || !images.every(validImage) ||
        new Set(images.map(image => image.attachmentId)).size !== images.length) return;
    body = { protocol, text, images };
  } else if (message.kind === 'TEXT') {
    if (imagesEnabled && !fields(message.body, 'text')) return;
    if (typeof message.body.text !== 'string' || Buffer.byteLength(message.body.text) > inlineLimit) return;
    body = { text: message.body.text };
  } else if (message.kind === 'IMAGE' || message.kind === 'FILE') {
    const { attachmentId, contentType, byteSize, sha256, expiresAt } = message.body;
    if (!opaque(attachmentId) || !opaque(contentType) || !Number.isSafeInteger(byteSize) || byteSize < 1 ||
        byteSize > attachmentLimit || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) || !utc(expiresAt)) return;
    body = { attachmentId, contentType, byteSize, sha256, expiresAt };
  } else return;
  return {
    deliveryId: input.deliveryId, roomId: input.roomId, targetAiclawId: input.targetAiclawId,
    connectionEpoch: input.connectionEpoch, handoverDeadline: input.handoverDeadline,
    triggerUserId: input.triggerUserId, configVersion: input.configVersion,
    message: {
      messageId: message.messageId, senderId: message.senderId, senderType: message.senderType, seq: message.seq,
      mentions: message.mentions, committedAt: message.committedAt, inReplyTo: message.inReplyTo ?? null,
      kind: message.kind, body,
    } as Message,
  };
}

export type Result =
  | { state: 'COMPLETED'; result: { kind: 'TEXT'; body: { text: string } } }
  | { state: 'FAILED'; failureCode: string; failureSummary?: string }
  | { state: 'NO_REPLY' | 'CANCELLED' };

export type ImageResult = { state: 'COMPLETED'; result: {
  kind: 'IMAGE'; body: { attachmentId: string };
} };
export const imageResultDigest = (mime: ImageMime, size: number, hash: string) =>
  sha(['COMPLETED', 'IMAGE', mime, size, hash].join('\n'));

export type MarkdownResult = { state: 'COMPLETED'; result: {
  kind: 'MARKDOWN_ATTACHMENT'; body: { attachmentId: string };
} };

export const markdownResultDigest = (byteSize: number, contentSha256: string) =>
  sha(`COMPLETED\nMARKDOWN_ATTACHMENT\n${byteSize}\n${contentSha256}`);

export function resultDigest(payload: Result): string {
  return sha(payload.state + '\n' + (payload.state === 'COMPLETED' ? payload.result.body.text :
    payload.state === 'FAILED' ? payload.failureCode : ''));
}

export function markdown(text: string): string {
  const normalized = text.replace(/\r\n/g, '\n');
  if (Buffer.from(normalized).toString('utf8') !== normalized || normalized.includes('\r') || normalized.startsWith('\uFEFF'))
    throw Error('Invalid Markdown encoding');
  return normalized;
}
