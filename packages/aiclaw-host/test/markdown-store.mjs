import { createHash, randomUUID } from 'node:crypto';
import { closeSync, createReadStream, fsyncSync, mkdirSync, mkdtempSync, openSync, readdirSync,
  renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { imageProtocol, imageType, framed } from './images.mjs';
import { pipeline } from 'node:stream/promises';

export const protocol = 'aiclaw.mock.markdown-result.v1';
const contentType = 'text/markdown; charset=utf-8';
const required = ['authorization', 'x-aiclaw-protocol', 'x-connection-epoch', 'content-type', 'content-length', 'x-content-sha256'];
const forbidden = ['transfer-encoding', 'content-encoding', 'range', 'content-range'];
const unavailable = [503, 'ATTACHMENT_UNAVAILABLE'];
const mismatch = [422, 'ATTACHMENT_INTEGRITY_MISMATCH'];
const capacity = [429, 'ATTACHMENT_CAPACITY_EXCEEDED'];

export function markdownStore({ root, now, limits, runs, faults }) {
  const config = { maxAttachmentBytes: 52428800, maxInstanceBytes: 104857600, maxTotalBytes: 536870912,
    maxConcurrentUploads: 4, uploadTimeoutSeconds: 60, stagedTtlSeconds: 3600, publishedTtlSeconds: 259200, ...limits };
  if (Object.values(config).some(n => !Number.isSafeInteger(n) || n < 1) ||
      config.maxAttachmentBytes < 262145 || config.maxAttachmentBytes > 52428800 ||
      config.maxAttachmentBytes > config.maxInstanceBytes || config.maxInstanceBytes > config.maxTotalBytes)
    throw Error('Invalid Markdown limits');
  const dir = root ?? mkdtempSync(join(tmpdir(), 'mock-results-'));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, 'ledger.db'));
  db.exec('CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, record TEXT NOT NULL)');
  const put = db.prepare('INSERT OR REPLACE INTO runs VALUES (?, ?)');
  const attempts = [];
  let active = 0;
  const readers = new Map();
  const humanTokens = new Map();
  const path = file => join(dir, file.attachmentId + (file.mime ? '.image' : '.md'));
  const expires = record => Date.parse(record.event?.attachment.expiresAt ?? record.file.stagedExpiresAt);
  const expired = record => now() >= expires(record);

  // The single mock writer commits the binding, quota ownership, final pointer and event in one row.
  function commit(record, changes = {}) {
    const next = { ...record, ...changes };
    put.run(next.runId, JSON.stringify(next));
    Object.assign(record, changes);
  }
  for (const { record } of db.prepare('SELECT record FROM runs').all()) {
    const saved = JSON.parse(record);
    if (saved.media) saved.media.bytes = Buffer.from(saved.media.bytes.data);
    runs.set(saved.runId, saved);
  }

  function collect() {
    for (const record of runs.values()) {
      if (!record.file || record.cleaned || !expired(record) || readers.has(record)) continue;
      rmSync(path(record.file), { force: true });
      commit(record, { cleaned: true });
    }
  }
  const live = new Set(Array.from(runs.values()).filter(r => r.file && !r.cleaned).map(r => path(r.file)));
  for (const name of readdirSync(dir)) {
    if (/^[a-f0-9-]{36}\.(tmp|md|image)$/.test(name) && !live.has(join(dir, name))) rmSync(join(dir, name));
  }
  collect();

  function used(id) {
    let bytes = 0;
    for (const record of runs.values()) {
      if (record.file && !record.cleaned && (!id || record.input.targetAiclawId === id)) bytes += record.file.byteSize;
    }
    return bytes;
  }

  function available(file) {
    try { return statSync(path(file)).size === file.byteSize; }
    catch { return false; }
  }

  function check(record, byteSize, hash, mime) {
    collect();
    if (record.final && !record.event) return [409, 'RUN_RESULT_CONFLICT'];
    if (record.file) {
      if (expired(record) || record.cleaned) return [410, 'ATTACHMENT_EXPIRED'];
      if (record.file.mime !== mime || record.file.byteSize !== byteSize || record.file.contentSha256 !== hash) return [409, 'ATTACHMENT_CONFLICT'];
      if (!available(record.file)) return unavailable;
    } else if (used(record.input.targetAiclawId) + byteSize > config.maxInstanceBytes ||
        used() + byteSize > config.maxTotalBytes) return capacity;
  }

  async function upload(req, res, record, authorize, reply, image = false) {
    const mime = image ? req.headers['content-type'] : undefined;
    const headers = req.headers;
    const attempt = { runId: record?.runId, epoch: headers['x-connection-epoch'], bytes: 0, at: performance.now() };
    attempts.push(attempt);
    function finish(status, data) {
      attempt.status = status;
      if (!res.destroyed && !res.headersSent) reply(status, data);
    }
    if (req.method !== 'PUT') {
      res.setHeader('Allow', 'PUT');
      return finish(405, 'METHOD_NOT_ALLOWED');
    }
    if (required.some(key => req.headersDistinct[key]?.length !== 1) || forbidden.some(key => key in headers) ||
        headers['x-aiclaw-protocol'] !== (image ? imageProtocol : protocol) ||
        (image ? !imageType(mime) : headers['content-type'] !== contentType) ||
        !/^[1-9]\d*$/.test(headers['content-length']) || !/^[a-f0-9]{64}$/.test(headers['x-content-sha256']))
      return finish(400, 'INVALID_ARGUMENT');
    const denied = authorize();
    if (denied) return finish(...denied);
    const byteSize = Number(headers['content-length']);
    const contentSha256 = headers['x-content-sha256'];
    if (!image && byteSize < 262145) return finish(400, 'INVALID_ARGUMENT');
    if (byteSize > config.maxAttachmentBytes) return finish(413, 'RESULT_ATTACHMENT_TOO_LARGE');
    const rejection = check(record, byteSize, contentSha256, mime);
    if (rejection) return finish(...rejection);
    if (active >= config.maxConcurrentUploads) return finish(...capacity);
    active++;
    const attachmentId = randomUUID();
    const temp = join(dir, attachmentId + '.tmp');
    let fd;
    const deadline = performance.now() + config.uploadTimeoutSeconds * 1000;
    let released = false;
    function release() {
      if (released) return;
      released = true;
      clearTimeout(timer);
      active--;
      if (fd !== undefined) closeSync(fd);
      rmSync(temp, { force: true });
    }
    const timer = setTimeout(() => {
      release();
      finish(408, 'UPLOAD_TIMEOUT');
    }, config.uploadTimeoutSeconds * 1000);
    res.once('close', release);
    try {
      fd = openSync(temp, 'wx+', 0o600);
      const hash = createHash('sha256');
      const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      let first = true;
      let invalid = false;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        attempt.bytes += chunk.length;
        if (attempt.bytes > byteSize) return finish(...mismatch);
        if (faults.interruptUpload > 0) { faults.interruptUpload--; return res.destroy(); }
        if (attempt.status || res.destroyed) return;
        if (!image) try {
          const text = decoder.decode(chunk, { stream: true });
          if (text.includes('\r') || (first && text.startsWith('\uFEFF'))) invalid = true;
          if (text.length) first = false;
        } catch { invalid = true; }
        hash.update(chunk);
        writeFileSync(fd, chunk);
      }
      if (image) invalid = !framed(fd, mime, attempt.bytes);
      else try { decoder.decode(); } catch { invalid = true; }
      if (invalid || attempt.bytes !== byteSize || hash.digest('hex') !== contentSha256) return finish(...mismatch);
      fsyncSync(fd);
      await faults.beforeRegister?.(attempt);
      if (attempt.status) return;
      if (performance.now() >= deadline) return finish(408, 'UPLOAD_TIMEOUT');
      const error = authorize() ?? check(record, byteSize, contentSha256, mime);
      if (error) return finish(...error);
      if (res.destroyed) return;
      if (!record.file) {
        const file = { attachmentId, byteSize, contentSha256, ...(image && { mime, runId: record.runId }),
          stagedExpiresAt: new Date(now() + config.stagedTtlSeconds * 1000).toISOString() };
        renameSync(temp, path(file));
        try {
          const directory = openSync(dir, 'r');
          try { fsyncSync(directory); } finally { closeSync(directory); }
          commit(record, { file });
        } catch (error) { rmSync(path(file), { force: true }); throw error; }
      }
      release();
      attempt.reference = record.file;
      await faults.afterRegister?.(attempt);
      if (faults.dropUpload > 0) { faults.dropUpload--; return res.destroy(); }
      finish(200, faults.uploadAck?.(record.file) ?? record.file);
    } catch {
      if (!attempt.status && !res.destroyed) finish(...unavailable);
    } finally {
      release();
    }
  }

  function inScope(human, record) {
    const { channel, targetAiclawId } = record.input;
    return channel ? human.scope?.id === targetAiclawId && human.scope.channelId === channel.channelId &&
      human.scope.allowed?.(record) : !human.scope;
  }
  function reader(roomId, memberEpoch = 1, scope) {
    const token = randomUUID();
    humanTokens.set(token, { roomId, memberEpoch, scope });
    return token;
  }

  function readerIdentity(req) {
    const value = req.headers.authorization;
    if (req.headersDistinct.authorization?.length === 1 && value?.startsWith('Bearer '))
      return humanTokens.get(value.slice(7));
  }

  async function download(req, res, messageId, attachmentId, reply) {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return reply(405, 'METHOD_NOT_ALLOWED');
    }
    const human = humanTokens.get(req.headers.authorization?.replace(/^Bearer /, ''));
    if (!human || !req.headers.authorization.startsWith('Bearer ')) return reply(401, 'UNAUTHORIZED');
    if (![protocol, imageProtocol].includes(req.headers['x-aiclaw-protocol']) ||
        req.headersDistinct['x-aiclaw-protocol']?.length !== 1 || req.headersDistinct.authorization.length !== 1)
      return reply(400, 'INVALID_ARGUMENT');
    collect();
    const record = Array.from(runs.values()).find(r => r.event?.messageId === messageId);
    if (!record || (record.file.mime ? imageProtocol : protocol) !== req.headers['x-aiclaw-protocol'] ||
        !inScope(human, record) || record.file.attachmentId !== attachmentId || human.roomId !== record.input.roomId ||
        human.memberEpoch !== record.memberEpoch || !visible(record)) return reply(404, 'ATTACHMENT_NOT_FOUND');
    if (expired(record) || record.cleaned) return reply(410, 'ATTACHMENT_EXPIRED');
    readers.set(record, (readers.get(record) ?? 0) + 1);
    try {
      const { file } = record;
      if (!available(file)) return reply(...unavailable);
      await faults.readAdmitted?.();
      res.writeHead(200, { 'Content-Length': file.byteSize, 'X-Content-SHA256': file.contentSha256,
        'Content-Type': file.mime ?? contentType, 'Content-Disposition': 'attachment; filename="' + record.event.attachment.fileName + '"',
        'Cache-Control': 'private, no-store' });
      if (faults.truncateDownload) { res.write('x'); return setImmediate(() => res.destroy()); }
      await pipeline(createReadStream(path(file)), res);
    } catch {
      if (!res.headersSent) reply(...unavailable);
      else res.destroy();
    } finally {
      if (readers.get(record) === 1) readers.delete(record);
      else readers.set(record, readers.get(record) - 1);
      collect();
    }
  }

  function event(record, pointer) {
    const { attachmentId, byteSize, contentSha256 } = record.file;
    const { roomId, inReplyTo, replyMessageId: messageId, replySeq: seq } = pointer;
    const { mime } = record.file;
    const fileName = mime === 'image/png' ? 'result.png' : mime === 'image/jpeg' ? 'result.jpg' : 'result.md';
    return { messageId, roomId, inReplyTo, seq, type: mime ? 'IMAGE' : 'FILE',
      attachment: { attachmentId, fileName, contentType: mime ?? contentType, byteSize, contentSha256,
        expiresAt: new Date(now() + config.publishedTtlSeconds * 1000).toISOString() } };
  }
  return { config, dir, inScope, attempts, used, commit, upload, reader, readerIdentity, download, collect, expired, available, event,
    close() { db.close(); if (!root) rmSync(dir, { recursive: true, force: true }); } };
}

export function visible(record) {
  return !record.revoked && !record.blockedByHuman && !record.blockedByPlugin &&
    record.memberEpoch === record.originalMemberEpoch;
}
