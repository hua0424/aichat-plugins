import { realpath, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import {
  DEFAULT_ATTACHMENT_MAX_BYTES,
  HostHttpError,
  MAX_MESSAGE_ATTACHMENTS,
  MAX_MESSAGE_TEXT_BYTES,
  type BotMessage,
  type BotMessageAttachment,
  type BotCapabilityPort,
} from '../ports/host-server-port.js';
import type { ExecuteTurnCommand } from '../ports/runtime-engine-port.js';
import { uploadFullText } from './full-text.js';

type SendInput = Pick<BotMessage, 'text' | 'mentions' | 'inReplyTo'> & {
  roomId?: string;
  peerUserId?: string;
  files: string[];
};

const imageTypes = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'], ['.webp', 'image/webp'],
]);

async function validateFiles(cwd: string, files: string[]) {
  if (!files.length) return [];
  const root = await realpath(cwd);
  const checked = [];
  for (const path of files) {
    const file = await realpath(resolve(root, path));
    const rel = relative(root, file);
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
      throw new Error('INVALID_ARGUMENT: 文件必须位于当前工作区内');
    }
    const info = await stat(file);
    if (!info.isFile() || info.size < 1 || info.size > DEFAULT_ATTACHMENT_MAX_BYTES) {
      throw new Error('INVALID_ARGUMENT: 仅可发送 1 B 至 50 MiB 的普通文件');
    }
    const fileName = basename(path);
    // Only declared images are sniffed by the server, which decides IMAGE vs FILE.
    const contentType = imageTypes.get(extname(fileName).toLowerCase()) ?? 'application/octet-stream';
    checked.push({ filePath: file, byteSize: info.size, fileName, contentType });
  }
  return checked;
}

const sendErrors = new Map([
  ['403 ROOM_MUTED', '群内已开启全员禁言，无法发送消息'],
  ['403 MEMBER_MUTED', '当前 Bot 已被禁言，无法发送消息'],
  ['403 USER_BLOCKED', '双方存在拉黑关系，无法私聊'],
  ['403 BOT_PRIVATE', '私有 Bot 仅允许主人私聊或同一主人的 Bot 在群内协作'],
  ['403 BOT_MUTED', '目标 Bot 已被禁言，请移除该 Bot 的 @ 后再发送'],
  ['403 BOT_DUPLICATE_MENTION_IN_TURN', '本轮已 @ 过该 Bot，请勿重复 @，可直接普通回复'],
  ['403 BOT_CHAIN_LIMIT_EXCEEDED', 'Bot 协作已达上限，请停止调用其他 Bot，直接普通回复'],
  ['403 BOT_NOT_FRIEND', '对方不是当前 Bot 的好友，无法私聊'],
  ['403 BOT_POLICY_DENIED', '当前 Bot 的使用策略禁止发送此消息'],
  ['404 ROOM_FORBIDDEN', '房间或对方不可用，或当前 Bot 无访问权限'],
]);

export async function sendMessage(
  server: BotCapabilityPort,
  turn: Pick<ExecuteTurnCommand, 'runId' | 'botId' | 'cwd' | 'roomId' | 'roomType' | 'parentRoomType' | 'inlineMaxBytes'>,
  input: SendInput,
  signal: AbortSignal,
) {
  const { botId, cwd, inlineMaxBytes } = turn;
  const { peerUserId, files, text, mentions, inReplyTo } = input;
  if (peerUserId && input.roomId) throw new Error('INVALID_ARGUMENT: roomId 与 peerUserId 互斥');
  if (peerUserId === botId) throw new Error('INVALID_ARGUMENT: 不能与自己私聊');
  if (mentions?.includes(botId)) throw new Error('INVALID_ARGUMENT: 不可 @ 自己');
  const target = input.roomId ?? turn.roomId;
  const currentIsDirect = turn.roomType === 'DIRECT' || turn.parentRoomType === 'DIRECT';
  if (mentions?.length && (peerUserId || (target === turn.roomId && currentIsDirect))) {
    throw new Error('INVALID_ARGUMENT: mentions 仅适用于群聊');
  }
  if (!text && !files.length) throw new Error('INVALID_ARGUMENT: 请提供 text 或 files');
  if (files.length > MAX_MESSAGE_ATTACHMENTS) throw new Error('INVALID_ARGUMENT: 最多发送 5 个附件');
  const bytes = Buffer.byteLength(text ?? '', 'utf8');
  if (files.length === MAX_MESSAGE_ATTACHMENTS && bytes > MAX_MESSAGE_TEXT_BYTES) {
    throw new Error('INVALID_ARGUMENT: 已有 5 个附件时正文不能超过 262144 字节，请减少附件或缩短正文');
  }
  const checked = await validateFiles(cwd, files);
  try {
    const roomId = peerUserId ? await server.openDirectRoom(botId, peerUserId, signal) : target;
    const attachments: BotMessageAttachment[] = [];
    for (const file of checked) {
      const attachmentId = await server.uploadRoomAttachment({ botId, roomId, ...file, signal });
      attachments.push({ attachmentId });
    }
    let inline = text;
    if (text && bytes > inlineMaxBytes && files.length < MAX_MESSAGE_ATTACHMENTS) {
      const full = await uploadFullText({
        server, botId, roomId, fileName: 'message.md', text, inlineMaxBytes, signal,
      });
      inline = full.text;
      attachments.push(...full.attachments);
    }
    return await server.sendBotMessage(botId, roomId, {
      sourceRunId: turn.runId,
      ...(inline && { text: inline }),
      ...(attachments.length && { attachments }),
      ...(mentions?.length && { mentions }),
      ...(inReplyTo && { inReplyTo }),
    }, signal);
  } catch (error) {
    if (error instanceof HostHttpError) {
      const key = `${error.status} ${error.code}`;
      const reason = sendErrors.get(key);
      if (reason) throw new Error(`${key}: ${reason}`);
    }
    throw error;
  }
}
