import { createHash } from 'node:crypto';
import { closeSync, openSync, appendFileSync, createReadStream, lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

function chunk(type, data) {
  const bytes = Buffer.alloc(12 + data.length);
  bytes.writeUInt32BE(data.length);
  bytes.write(type, 4);
  data.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}
const first = Buffer.from('89504e470d0a1a0a', 'hex');
const ihdr = chunk('IHDR', Buffer.from('00000001000000010802000000', 'hex'));
const pixels = chunk('IDAT', deflateSync(Buffer.from([0, 32, 96, 180])));
const end = chunk('IEND', Buffer.alloc(0));
export const png = Buffer.concat([first, ihdr, pixels, end]);

// One grayscale block with zero DC difference and EOB, single-code Huffman tables.
export const jpeg = Buffer.from('ffd8ffdb004300' + '01'.repeat(64) + 'ffc0000b080001000101011100' +
  'ffc400260001' + '00'.repeat(16) + '1001' + '00'.repeat(16) + 'ffda0008010100003f003fffd9', 'hex');

// A real 1 x 1 PNG with one private ancillary chunk. Generate padding in 64 KiB slabs.
export async function* largePng(size) {
  yield first;
  yield ihdr;
  let remaining = size - png.length - 12;
  const head = Buffer.alloc(8);
  head.writeUInt32BE(remaining);
  head.write('paDd', 4);
  yield head;
  let crc = crc32(head.subarray(4));
  const block = Buffer.alloc(65536, 42);
  while (remaining) {
    const bytes = block.subarray(0, Math.min(remaining, block.length));
    remaining -= bytes.length;
    crc = crc32(bytes, crc);
    yield bytes;
  }
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc);
  yield tail;
  yield pixels;
  yield end;
}

export async function script(path, cwd, text, images, attempt) {
  const files = [];
  for (const { path, mime, mediaType } of images) {
    const file = lstatSync(path);
    let writeAccess;
    try { closeSync(openSync(path, 'r+')); writeAccess = 'allowed'; }
    catch (error) { writeAccess = error.code; }
    const hash = createHash('sha256');
    for await (const part of createReadStream(path)) hash.update(part);
    files.push({ path, writeAccess, mime: mime ?? mediaType, size: file.size, hash: hash.digest('hex'), regular: file.isFile(),
      mode: file.mode & 0o777, dir: lstatSync(dirname(path)).mode & 0o777 });
  }
  appendFileSync(join(dirname(cwd), path + '.jsonl'), JSON.stringify({ event: 'prompt', attempt, text, files,
    env: Object.keys(process.env) }) + '\n');
  if (text === 'inspect') return;
  if (text === 'jpeg') return { attempt, mime: 'image/jpeg', bytes: jpeg };
  if (text === 'path') return { attempt, mime: 'image/png', path: join(dirname(cwd), 'config.jsonc') };
  return { attempt: text === 'stale' ? 'another' : attempt, mime: text === 'voice' ? 'audio/wav' : 'image/png',
    bytes: text === 'bad' ? Buffer.from('not png') : png };
}
