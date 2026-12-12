import { createHash } from 'node:crypto';
import { closeSync, fchmodSync, openSync, readSync, renameSync, writeFileSync } from 'node:fs';
import { crc32 } from 'node:zlib';
import { join } from 'node:path';
import type { Input, OutputImage } from '@aiclaw/host-adapter-sdk';
import { attachmentLimit, sha, type Attachment, type ImageMime } from './protocol.js';
import { fields } from './questions.js';
import type { ResultFile } from './markdown-result.js';

export type ImageFile = ResultFile & { mime: ImageMime };
export const imageFilename = (deliveryId: string, runId: string) =>
  'result-' + sha(JSON.stringify([deliveryId, runId])) + '.image';

export function validOutput(image: unknown, attempt: string): image is OutputImage {
  if (!fields(image, 'attempt', 'mime', 'bytes') || image.attempt !== attempt ||
      (image.mime !== 'image/png' && image.mime !== 'image/jpeg') || !(image.bytes instanceof Uint8Array) ||
      image.bytes.byteLength > attachmentLimit) return false;
  const bytes = Buffer.from(image.bytes.buffer, image.bytes.byteOffset, image.bytes.byteLength);
  return matchesFormat(image.mime, bytes.length, (pos, length) => bytes.subarray(pos, pos + length), true);
}

// Bounded container checks only. Never decompress untrusted pixels. Frozen V2
// retains its signature-only contract for existing single-image deliveries.
function matchesFormat(mime: ImageMime, size: number, read: (pos: number, length: number) => Buffer, strict: boolean) {
  const signature = mime === 'image/png' ? '89504e470d0a1a0a' : 'ffd8ff';
  if (size < signature.length / 2 || read(0, signature.length / 2).toString('hex') !== signature) return false;
  if (!strict) return true;
  if (mime === 'image/jpeg') {
    if (size < 32 || read(size - 2, 2).readUInt16BE() !== 0xffd9) return false;
    let frame = false;
    for (let pos = 2, n = 0; pos + 9 < size && n < 4096; n++) {
      const segment = read(pos, 9);
      const marker = segment.readUInt16BE();
      const length = segment.readUInt16BE(2);
      if (segment[0] !== 0xff || length < 2 || pos + length + 2 >= size - 2) return false;
      if ([0xffc0, 0xffc1, 0xffc2].includes(marker))
        frame = length >= 11 && segment.readUInt16BE(5) > 0 && segment.readUInt16BE(7) > 0;
      if (marker === 0xffda) return frame && length >= 8;
      pos += length + 2;
    }
    return false;
  }
  let data = false;
  for (let pos = 8, n = 0; pos + 12 <= size && n < 65536; n++) {
    const header = read(pos, 8);
    const length = header.readUInt32BE();
    const type = header.toString('latin1', 4);
    const end = pos + 8 + length;
    if (end + 4 > size || (pos === 8) !== (type === 'IHDR')) return false;
    let crc = crc32(header.subarray(4));
    if (type === 'IHDR') {
      if (length !== 13) return false;
      const dimensions = read(pos + 8, 8);
      if (!dimensions.readUInt32BE() || !dimensions.readUInt32BE(4)) return false;
    }
    for (let offset = pos + 8; offset < end; offset += 65536)
      crc = crc32(read(offset, Math.min(end - offset, 65536)), crc);
    if (read(end, 4).readUInt32BE() !== crc) return false;
    if (type === 'IDAT' && length) data = true;
    if (type === 'IEND') return data && !length && end + 4 === size;
    pos = end + 4;
  }
  return false;
}

export async function downloadImage(meta: Attachment, root: string, index: number, strict: boolean,
  get: (offset: number) => Promise<Response>): Promise<Input['images'][number]> {
  const mime = meta.contentType;
  if (mime !== 'image/png' && mime !== 'image/jpeg') throw Error('Unsupported media');
  const path = join(root, index + (mime === 'image/png' ? '.png' : '.jpg'));
  const partial = path + '.part';
  const fd = openSync(partial, 'wx+', 0o600);
  try {
    const hash = createHash('sha256');
    let total = 0;
    for (let attempt = 0; attempt < 3 && total < meta.byteSize; attempt++) {
      if (strict && Date.parse(meta.expiresAt) <= Date.now()) throw Error('Expired image');
      const response = await get(total);
      const range = total ? 'bytes ' + total + '-' + (meta.byteSize - 1) + '/' + meta.byteSize : null;
      if (response.status !== (total ? 206 : 200) || response.headers.get('content-type') !== mime ||
          response.headers.get('content-range') !== range || response.headers.has('content-encoding') ||
          response.headers.get('content-length') !== String(meta.byteSize - total) || !response.body) {
        await response.body?.cancel();
        throw Error('Attachment metadata mismatch');
      }
      const reader = response.body.getReader();
      try {
        for (;;) {
          let next;
          try { next = await reader.read(); }
          catch (error) {
            if (total >= meta.byteSize || attempt === 2) throw error;
            break;
          }
          if (next.done) break;
          if (total + next.value.byteLength > meta.byteSize) throw Error('Attachment too long');
          writeFileSync(fd, next.value);
          hash.update(next.value);
          total += next.value.byteLength;
        }
      } finally { await reader.cancel().catch(() => {}); }
    }
    const scratch = Buffer.allocUnsafe(65536);
    const read = (pos: number, length: number) => {
      if (readSync(fd, scratch, 0, length, pos) !== length) throw Error('Short image read');
      return scratch.subarray(0, length);
    };
    if (total !== meta.byteSize || hash.digest('hex') !== meta.sha256 || !matchesFormat(mime, total, read, strict))
      throw Error('Attachment integrity mismatch');
    fchmodSync(fd, 0o400);
  } finally { closeSync(fd); }
  renameSync(partial, path);
  return { path, mime };
}
