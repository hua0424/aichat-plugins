import {
  MAX_MESSAGE_ATTACHMENTS,
  parseReplyInlineMaxBytes,
  type ContextAttachment,
  type ContextMessage,
  type DeliveryContextResponse,
  type MixedAttachment,
  type RoomType,
  type SenderType,
} from '../ports/host-server-port.js';

export function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function asUnsignedDecimalString(value: unknown): string | null {
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    return value;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return String(value);
  }
  return null;
}

function parseRoomType(value: unknown): RoomType | null {
  return value === 'GROUP' || value === 'DIRECT' || value === 'TOPIC' ? value : null;
}

export function parseSenderType(value: unknown): SenderType | null {
  return value === 'HUMAN' || value === 'BOT' ? value : null;
}

export function parseContextAttachment(raw: unknown): ContextAttachment {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid delivery context attachment payload');
  }
  const obj = raw as Record<string, unknown>;
  const attachmentId = asNonEmptyString(obj.attachmentId);
  const contentType = asNonEmptyString(obj.contentType);
  const { byteSize } = obj;
  if (!attachmentId || !contentType || typeof byteSize !== 'number' || !Number.isSafeInteger(byteSize) || byteSize < 1) {
    throw new Error('Invalid delivery context attachment fields');
  }

  let fileName: string | null = null;
  if (obj.fileName === undefined || obj.fileName === null) {
    fileName = null;
  } else if (typeof obj.fileName === 'string') {
    fileName = obj.fileName;
  } else {
    throw new Error('Invalid delivery context attachment fileName');
  }

  let expiresAt: string | undefined;
  if (obj.expiresAt !== undefined && obj.expiresAt !== null) {
    if (typeof obj.expiresAt !== 'string') {
      throw new Error('Invalid delivery context attachment expiresAt');
    }
    if (obj.expiresAt.length > 0) {
      expiresAt = obj.expiresAt;
    }
  }

  // Legacy sha256 fields (if any) are intentionally ignored per #624.
  return {
    attachmentId,
    ...(fileName !== null ? { fileName } : {}),
    contentType,
    byteSize,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

function parseContextMixedAttachment(raw: unknown): MixedAttachment {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid delivery context mixed attachment entry');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.kind !== 'IMAGE' && obj.kind !== 'FILE') {
    throw new Error(`Invalid delivery context mixed attachment kind: ${String(obj.kind)}`);
  }
  return {
    kind: obj.kind,
    ...parseContextAttachment(obj),
  };
}

export function parseMixedBody(body: Record<string, unknown>) {
  let text: string | undefined;
  if (body.text !== undefined && body.text !== null) {
    if (typeof body.text !== 'string') {
      throw new Error('Invalid MIXED text in delivery context message');
    }
    if (body.text.trim().length > 0) {
      text = body.text;
    }
  }
  if (
    !Array.isArray(body.attachments) ||
    body.attachments.length < 1 ||
    body.attachments.length > MAX_MESSAGE_ATTACHMENTS
  ) {
    throw new Error(
      `Invalid MIXED attachments in delivery context message (expected 1..${MAX_MESSAGE_ATTACHMENTS})`,
    );
  }
  const attachments = body.attachments.map(parseContextMixedAttachment);
  return { ...(text !== undefined ? { text } : {}), attachments };
}

function parseContextMessage(raw: unknown): ContextMessage {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid delivery context message entry');
  }
  const obj = raw as Record<string, unknown>;
  const messageId = asNonEmptyString(obj.messageId);
  const seq = asUnsignedDecimalString(obj.seq);
  const senderId = asNonEmptyString(obj.senderId);
  const senderType = parseSenderType(obj.senderType);
  const committedAt = asNonEmptyString(obj.committedAt);
  const kind = obj.kind;
  const body = obj.body as Record<string, unknown> | undefined;

  if (
    !messageId ||
    !seq ||
    !senderId ||
    !senderType ||
    !committedAt ||
    !body ||
    typeof body !== 'object'
  ) {
    throw new Error('Missing required fields in delivery context message');
  }

  const senderDisplayName =
    typeof obj.senderDisplayName === 'string' && obj.senderDisplayName.length > 0
      ? obj.senderDisplayName
      : senderId;

  let inReplyTo: string | null = null;
  if (obj.inReplyTo !== undefined && obj.inReplyTo !== null) {
    if (typeof obj.inReplyTo !== 'string') {
      throw new Error('Invalid inReplyTo field in delivery context message');
    }
    inReplyTo = obj.inReplyTo.length > 0 ? obj.inReplyTo : null;
  }

  const base = {
    messageId,
    seq,
    senderId,
    senderType,
    senderDisplayName,
    committedAt,
    inReplyTo,
  };

  if (kind === 'TEXT') {
    if (typeof body.text !== 'string') {
      throw new Error('Invalid TEXT body in delivery context message');
    }
    return {
      ...base,
      kind: 'TEXT',
      body: { text: body.text },
    };
  }

  if (kind === 'IMAGE' || kind === 'FILE') {
    return {
      ...base,
      kind,
      body: parseContextAttachment(body),
    };
  }

  if (kind === 'MIXED') {
    return { ...base, kind, body: parseMixedBody(body) };
  }

  throw new Error(`Unsupported delivery context message kind: ${String(kind)}`);
}

/**
 * Strictly validate and normalize the JSON payload returned by
 * GET /api/v2/host/deliveries/{delivery}/context?afterSeq=<n> per #615 contract.
 */
export function parseDeliveryContextResponse(raw: unknown): DeliveryContextResponse {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid delivery context response payload');
  }
  const obj = raw as Record<string, unknown>;

  const deliveryId = asNonEmptyString(obj.deliveryId);
  const roomId = asNonEmptyString(obj.roomId);
  const roomType = parseRoomType(obj.roomType);
  const { parentRoomId, parentRoomType } = obj;
  if (parentRoomId != null && (typeof parentRoomId !== 'string' || !parentRoomId.trim())) {
    throw new Error('Invalid parentRoomId in delivery context response');
  }
  if (parentRoomType != null && parentRoomType !== 'GROUP' && parentRoomType !== 'DIRECT') {
    throw new Error('Invalid parentRoomType in delivery context response');
  }
  const botId = asNonEmptyString(obj.botId);
  const triggerSenderId = asNonEmptyString(obj.triggerSenderId);
  const triggerMessageSeq = asUnsignedDecimalString(obj.triggerMessageSeq);
  const effectiveAfterSeq = asUnsignedDecimalString(obj.effectiveAfterSeq);
  const targetMemberEpoch = asUnsignedDecimalString(obj.targetMemberEpoch);
  const promptTemplate = asNonEmptyString(obj.promptTemplate);

  if (
    !deliveryId ||
    !roomId ||
    !roomType ||
    !botId ||
    !triggerSenderId ||
    !triggerMessageSeq ||
    !effectiveAfterSeq ||
    !targetMemberEpoch ||
    !promptTemplate
  ) {
    throw new Error('Missing required fields in delivery context response');
  }

  let roomName: string | null;
  if (obj.roomName === undefined || obj.roomName === null) {
    roomName = null;
  } else if (typeof obj.roomName === 'string') {
    roomName = obj.roomName;
  } else {
    throw new Error('Invalid roomName in delivery context response');
  }

  if (typeof obj.botDisplayName !== 'string') {
    throw new Error('Missing botDisplayName in delivery context response');
  }
  if (typeof obj.triggerSenderDisplayName !== 'string') {
    throw new Error('Missing triggerSenderDisplayName in delivery context response');
  }

  if (!Array.isArray(obj.contextMessages)) {
    throw new Error('Invalid contextMessages in delivery context response');
  }
  const contextMessages = obj.contextMessages.map(parseContextMessage);

  const quotedMessage =
    obj.quotedMessage === undefined || obj.quotedMessage === null
      ? null
      : parseContextMessage(obj.quotedMessage);

  const replyInlineMaxBytes = parseReplyInlineMaxBytes(obj.replyInlineMaxBytes);
  return {
    ...(replyInlineMaxBytes !== undefined ? { replyInlineMaxBytes } : {}),
    deliveryId,
    roomId,
    roomType,
    ...(parentRoomId !== undefined && { parentRoomId }),
    ...(parentRoomType !== undefined && { parentRoomType }),
    roomName,
    botId,
    botDisplayName: obj.botDisplayName,
    triggerSenderId,
    triggerSenderType: parseSenderType(obj.triggerSenderType) ?? undefined,
    triggerSenderDisplayName: obj.triggerSenderDisplayName,
    triggerMessageSeq,
    effectiveAfterSeq,
    targetMemberEpoch,
    promptTemplate,
    contextMessages,
    quotedMessage,
  };
}
