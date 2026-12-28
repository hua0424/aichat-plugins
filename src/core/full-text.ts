import type { BotCapabilityPort } from '../ports/host-server-port.js';

/** Keep a complete UTF-8 prefix, counting the suffix only when truncation is needed. */
export function truncatePrefixUtf8(text: string, maxBytes: number, suffix: string): string {
  if (text.length <= maxBytes && Buffer.byteLength(text) <= maxBytes) {
    return text;
  }
  let remaining = maxBytes - Buffer.byteLength(suffix);
  if (remaining < 0) {
    return '';
  }
  let end = 0;
  for (const point of text) {
    remaining -= Buffer.byteLength(point);
    if (remaining < 0) break;
    end += point.length;
  }
  return text.slice(0, end) + suffix;
}

export async function uploadFullText({
  server, botId, roomId, fileName, text, inlineMaxBytes, signal,
}: {
  server: Pick<BotCapabilityPort, 'uploadRoomAttachment'>;
  botId: string;
  roomId: string;
  fileName: string;
  text: string;
  inlineMaxBytes: number;
  signal?: AbortSignal;
}) {
  const attachmentId = await server.uploadRoomAttachment({
    botId, roomId, fileName,
    contentType: 'text/markdown; charset=utf-8',
    data: Buffer.from(text, 'utf8'),
    ...(signal && { signal }),
  });
  const preview = truncatePrefixUtf8(text, Math.min(2048, inlineMaxBytes), '…');
  // The ellipsis by itself must not make a whitespace-only prefix visible.
  return {
    ...(preview.slice(0, -1).trim() ? { text: preview } : {}),
    attachments: [{ attachmentId, role: 'FULL_TEXT' as const }],
  };
}
