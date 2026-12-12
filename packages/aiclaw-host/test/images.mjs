import { createHash, randomUUID } from 'node:crypto';
import { closeSync, createReadStream, openSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';

export const imageProtocol = 'aiclaw.mock.images.v1';
export const maxImage = 50 * 1024 * 1024;
export const imageType = mime => mime === 'image/png' || mime === 'image/jpeg';
export const imageHeader = req => req.headersDistinct['x-aiclaw-images']?.length === 1 &&
  req.headers['x-aiclaw-images'] === imageProtocol;
export const validIds = ids => Array.isArray(ids) && ids.length > 0 && ids.length <= 4 &&
  ids.every(id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id)) && new Set(ids).size === ids.length;

export function framed(fd, mime, size) {
  const header = Buffer.alloc(24), trailer = Buffer.alloc(12);
  if (size < 32 || readSync(fd, header, 0, 24, 0) !== 24 || readSync(fd, trailer, 0, 12, size - 12) !== 12) return false;
  return mime === 'image/png' ? size >= 57 && header.toString('hex', 0, 16) === '89504e470d0a1a0a0000000d49484452' &&
    header.readUInt32BE(16) && header.readUInt32BE(20) && trailer.toString('hex') === '0000000049454e44ae426082' :
    mime === 'image/jpeg' && header.toString('hex', 0, 3) === 'ffd8ff' && trailer.toString('hex', 10) === 'ffd9';
}

// Independent human ingress. Only opaque IDs and immutable metadata enter the
// channel ledger. Never serialize attachment bytes into a JSON or SQLite row.
export function imageStore({ db, root, now, faults, counters, attachmentReads }) {
  db.exec('CREATE TABLE IF NOT EXISTS images (id TEXT PRIMARY KEY, scope TEXT, meta TEXT, delivery TEXT)');
  const find = db.prepare('SELECT * FROM images WHERE id=?');
  const path = id => join(root, 'input-' + id);
  function collect() {
    for (const row of db.prepare('SELECT id,meta FROM images').all()) {
      if (now() >= Date.parse(JSON.parse(row.meta).expiresAt)) rmSync(path(row.id), { force: true });
    }
  }
  for (const name of readdirSync(root)) {
    if (/^input-[a-f0-9-]{36}\.part$/.test(name)) rmSync(join(root, name));
  }
  collect();
  async function stage(req, res, reply, access) {
    const scope = access();
    if (!scope) return reply(404, 'CHANNEL_NOT_FOUND');
    const mime = req.headers['content-type'];
    if (!imageHeader(req) || req.method !== 'PUT' || !imageType(mime) ||
        req.headersDistinct['content-type']?.length !== 1 || req.headers['content-encoding'] || req.headers.range)
      return reply(400, 'INVALID_IMAGE');
    collect();
    const attachmentId = randomUUID();
    const temp = path(attachmentId) + '.part';
    const fd = openSync(temp, 'wx+', 0o600);
    const hash = createHash('sha256');
    let byteSize = 0;
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        byteSize += chunk.length;
        if (byteSize > maxImage) return reply(413, 'IMAGE_TOO_LARGE');
        hash.update(chunk);
        writeFileSync(fd, chunk);
      }
      if (!framed(fd, mime, byteSize)) return reply(422, 'INVALID_IMAGE');
      if (access() !== scope) return reply(404, 'CHANNEL_NOT_FOUND');
      const meta = { attachmentId, contentType: mime, byteSize, state: 'READY', sha256: hash.digest('hex'),
        expiresAt: new Date(now() + 72 * 3600_000).toISOString() };
      renameSync(temp, path(attachmentId));
      db.prepare('INSERT INTO images VALUES (?,?,?,NULL)').run(attachmentId, scope, JSON.stringify(meta));
      return reply(201, meta);
    } finally {
      closeSync(fd);
      rmSync(temp, { force: true });
    }
  }
  function bind(ids, scope, delivery) {
    collect();
    const rows = ids.map(id => find.get(id));
    if (rows.some(row => !row || row.scope !== scope || row.delivery)) return;
    const images = rows.map(row => JSON.parse(row.meta));
    if (images.some(image => image.state !== 'READY' || now() >= Date.parse(image.expiresAt))) return;
    for (const id of ids) db.prepare('UPDATE images SET delivery=? WHERE id=?').run(delivery, id);
    return images;
  }
  async function read(req, res, reply, record, id, authorize) {
    res.setHeader('Cache-Control', 'private, no-store');
    const row = find.get(id);
    const meta = record.input.message.body.images.find(m => m.attachmentId === id);
    await faults.beforeImageRead?.(req.method, meta);
    if (!row || !meta || row.delivery !== record.input.deliveryId || row.meta !== JSON.stringify(meta) ||
        record.final || !authorize()) return reply(404, 'ATTACHMENT_NOT_FOUND');
    if (now() >= Date.parse(meta.expiresAt)) { collect(); return reply(410, 'ATTACHMENT_EXPIRED'); }
    const { byteSize, contentType } = meta;
    if (statSync(path(id), { throwIfNoEntry: false })?.size !== byteSize) return reply(503, 'ATTACHMENT_UNAVAILABLE');
    const headers = { 'Content-Type': contentType, 'Accept-Ranges': 'bytes',
      'X-Image-State': meta.state, 'X-Content-SHA256': meta.sha256 };
    let start = 0, end = byteSize - 1;
    const range = req.method === 'GET' && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    const partial = range && (range[1] || range[2]);
    if (partial) {
      start = range[1] ? Number(range[1]) : Math.max(0, byteSize - Number(range[2]));
      if (range[1] && range[2]) end = Math.min(end, Number(range[2]));
      if (start > end) {
        res.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + byteSize });
        return res.end();
      }
      headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + byteSize;
    }
    headers['Content-Length'] = end - start + 1;
    faults.imageHeaders?.(headers, meta, req.method);
    res.writeHead(partial ? 206 : 200, headers);
    if (req.method === 'HEAD') return res.end();
    counters.downloads++;
    attachmentReads.push({ deliveryId: record.input.deliveryId, range: req.headers.range });
    const fail = faults.dropAttachment > 0;
    if (fail) faults.dropAttachment--;
    await pipeline(createReadStream(path(id), { start, end: fail ? Math.min(end, start + 1) : end }),
      async function* (source) {
        for await (const chunk of source) {
          if (faults.slowImage) await delay(faults.slowImage);
          yield chunk;
        }
        if (fail) { await delay(75); throw Error('Interrupted'); }
      }, res);
  }
  return { stage, bind, read, collect };
}
