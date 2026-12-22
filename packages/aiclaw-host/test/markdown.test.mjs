import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fixtureRuntime, read, secret, sha, waitFor, world } from './host-fixture.mjs';

const examples = read(new URL('../../../tests/fixtures/aiclaw-mock-markdown-result-v1-examples.json', import.meta.url));
const { protocol, resultVectors, scenarios } = examples;
const vector = resultVectors.find(item => item.case === 'first-attachment');
const textOf = item => 'a'.repeat(item.prefixAsciiA ?? 0) + item.text;
const bytes = Buffer.from(textOf(vector));
const contentType = 'text/markdown; charset=utf-8';
const headers = token => ({ Authorization: 'Bearer ' + token, 'X-AIClaw-Protocol': protocol });
const confirmed = entry => entry.outbox?.status === 'confirmed';
const rejected = entry => entry.outbox?.status === 'rejected';

async function setup(t, adapter, limits) {
  const w = await world(t, limits);
  const echo = adapter === 'echo';
  const settings = { aiclawV2: w.base(echo
    ? { adapterId: 'example.echo', frameworkId: 'echo', model: 'echo' }
    : { adapterId: 'aiclaw.oar', frameworkId: 'fixture', model: 'fixture' }) };
  settings.aiclawV2.mockMarkdownResult = true;
  if (echo) settings.enabledAdapters = [w.installEcho()];
  else settings.aiclawV2.oarRuntimes = [fixtureRuntime(w.root)];
  w.config(w.configPath, settings);
  w.result = (deliveryId = 'long', text = bytes.toString()) => {
    writeFileSync(join(w.root, 'result.json'), JSON.stringify(text));
    return w.mock.trigger({ deliveryId, roomId: deliveryId, text: 'scripted-result' });
  };
  w.counts = () => [w.events(adapter, 'prompt').length, w.mock.store.attempts.length,
    w.mock.resultAttempts.length, w.mock.counters.replies];
  return w;
}

function localFile(w, record, prefix = 'result') {
  return join(dirname(w.ledgerPath()), prefix + '-' + sha(JSON.stringify([record.input.deliveryId, record.runId])) + '.md');
}

function get(mock, event, token = mock.store.reader(event.roomId), options = {}) {
  return fetch(mock.origin + '/api/v2/mock/messages/' + event.messageId + '/attachments/' +
    event.attachment.attachmentId + '/content', { headers: { ...headers(token), Range: 'bytes=0-2' }, ...options });
}

// Deliver only after comparing the authorized FILE projection with both headers and bytes.
async function download(mock, event) {
  assert.equal(event.type, 'FILE');
  const response = await get(mock, event);
  assert.equal(response.status, 200);
  const meta = event.attachment;
  assert.equal(meta.contentType, contentType);
  assert.equal(meta.fileName, 'result.md');
  for (const [key, value] of Object.entries({ 'Content-Type': meta.contentType, 'Content-Length': String(meta.byteSize),
    'X-Content-SHA256': meta.contentSha256, 'Content-Disposition': 'attachment; filename="result.md"',
    'Cache-Control': 'private, no-store' })) assert.equal(response.headers.get(key), value);
  const data = Buffer.from(await response.arrayBuffer());
  assert.equal(data.length, meta.byteSize);
  assert.equal(sha(data), meta.contentSha256);
  return data;
}

async function verify(w, record, expected = bytes) {
  const entry = await w.waitDelivery(record.input.deliveryId, confirmed);
  const { event, final, file } = record;
  assert.equal(event.messageId, final.pointer.replyMessageId);
  assert.equal(event.inReplyTo, record.input.message.messageId);
  assert.equal(event.seq, '1');
  assert.equal(event.roomId, record.input.roomId);
  assert.equal(event.attachment.attachmentId, file.attachmentId);
  assert.equal(entry.outbox.markdown.reference.attachmentId, file.attachmentId);
  assert.equal(file.contentSha256, sha(expected));
  assert.equal(entry.outbox.digest, final.digest);
  assert.equal(final.digest, sha(['COMPLETED', 'MARKDOWN_ATTACHMENT', expected.length, sha(expected)].join('\n')));
  assert.deepEqual(readFileSync(localFile(w, record)), expected);
  const data = await download(w.mock, event);
  assert.deepEqual(data, expected);
  return entry;
}

async function login(mock, id = 'a') {
  const response = await fetch(mock.origin + '/api/v2/plugin/session', {
    method: 'POST', body: JSON.stringify({ aiclawId: id, instanceSecret: id === 'a' ? secret : 'fixture-b' }) });
  return (await response.json()).accessToken;
}

function put(mock, record, token, body = bytes, extra = {}) {
  const requestHeaders = { ...headers(token), 'X-Connection-Epoch': mock.sockets.get('a').epoch,
    'Content-Type': contentType, 'X-Content-SHA256': sha(body), ...extra };
  if (!requestHeaders['X-AIClaw-Protocol']) delete requestHeaders['X-AIClaw-Protocol'];
  return fetch(mock.origin + '/api/v2/mock/plugin/runs/' + record.runId + '/markdown-result', {
    method: 'PUT', headers: requestHeaders, body });
}

function post(mock, record, token, attachmentId, extra = {}) {
  return fetch(mock.origin + '/api/v2/plugin/runs/' + record.runId + '/result', {
    method: 'POST', headers: { ...headers(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ connectionEpoch: mock.sockets.get('a').epoch, state: 'COMPLETED',
      result: { kind: 'MARKDOWN_ATTACHMENT', body: { attachmentId } }, ...extra }) });
}

async function failure(response, status, code) {
  assert.equal(response.status, status);
  const body = await response.json();
  assert.ok(body.requestId);
  assert.equal(response.headers.get('x-request-id'), body.requestId);
  assert.deepEqual(body, { requestId: body.requestId, error: { code, message: code } });
  if (status === 429) assert.equal(response.headers.get('retry-after'), '1');
}

async function negative(name, response) {
  const { status, code } = scenarios.find(item => item.case === name);
  await failure(await response, status, code);
}

function gate() {
  const { promise, resolve } = Promise.withResolvers();
  return { hold: () => promise, release: resolve };
}

for (const adapter of ['echo', 'oar']) {
  test(adapter + ' canonical vectors, invalid text, size limit and download', async t => {
    const w = await setup(t, adapter, { maxAttachmentBytes: bytes.length });
    await w.start().ready();
    for (const item of resultVectors) {
      const record = w.result(item.case, textOf(item));
      const entry = await w.waitDelivery(item.case, confirmed);
      assert.equal(entry.outbox.digest, item.resultDigest);
      if (item.kind === 'TEXT') assert.equal(record.final.text, textOf(item).replaceAll('\r\n', '\n'));
      else await verify(w, record);
    }
    const multi = '猫🚀'.repeat(37449) + ' \r\n';
    await verify(w, w.result('multi', multi), Buffer.from(multi.replace('\r\n', '\n')));
    const over = w.result('over', multi + 'x');
    assert.equal((await w.waitDelivery('over', rejected)).outbox.reason, 'RESULT_ATTACHMENT_TOO_LARGE');
    assert.deepEqual(readFileSync(localFile(w, over)), Buffer.from(multi.replace('\r\n', '\n') + 'x'));
    assert.deepEqual(w.counts(), [6, 2, 5, 5]);
    for (const [i, text] of ['\uFEFFtest', 'a\rb', 'bad\ud800'].entries()) {
      const record = w.result('invalid-' + i, text);
      await w.waitDelivery(record.input.deliveryId, confirmed);
      assert.equal(record.final.pointer.state, 'FAILED');
    }
    assert.deepEqual(w.counts(), [9, 2, 8, 5]);
  });

  test(adapter + ' missing, unknown or invalid capability retains the complete file', async t => {
    const w = await setup(t, adapter);
    for (const [i, capability] of [undefined, { protocol: 'other', maxAttachmentBytes: 52428800 },
      { protocol, maxAttachmentBytes: 262144 }, { protocol, maxAttachmentBytes: 52428801 }].entries()) {
      w.mock.faults.capability = capability;
      const host = w.start();
      await host.ready();
      const record = w.result('disabled-' + i);
      const entry = await w.waitDelivery(record.input.deliveryId, confirmed);
      assert.equal(entry.outbox.payload.failureCode, 'RESULT_TEXT_TOO_LARGE');
      assert.deepEqual(readFileSync(localFile(w, record, 'retained')), bytes);
      assert.equal(existsSync(localFile(w, record)), false);
      assert.deepEqual(await w.mock.query('a', 'run.query', { runId: record.runId }),
        { runId: record.runId, ...entry.outbox.payload, terminal: true });
      host.child.kill('SIGTERM');
      await host.done;
    }
    assert.deepEqual(w.counts(), [4, 0, 4, 0]);
  });

  test(adapter + ' interrupted PUT, lost upload and parallel-snapshot with lost POST', async t => {
    const w = await setup(t, adapter);
    const { mock } = w;
    await w.start().ready();
    const pending = gate();
    mock.faults.interruptUpload = 1;
    mock.faults.dropUpload = 1;
    mock.faults.dropResult = 1;
    mock.faults.beforeResult = pending.hold;
    const record = w.result();
    try {
      await waitFor(() => mock.resultAttempts.length, 'pending result POST');
      assert.equal(record.final, undefined);
      assert.equal(w.ledger().deliveries['#long'].outbox.status, undefined);
      await failure(await get(mock, { roomId: 'long', messageId: 'reply-1', attachment: record.file }), 404, 'ATTACHMENT_NOT_FOUND');
      const [status, pointer] = await mock.refresh('a', record.runId);
      assert.equal(status, 200);
      assert.deepEqual(pointer, record.final.pointer);
    } finally { pending.release(); }
    await verify(w, record);
    assert.deepEqual(w.counts(), [1, 3, 2, 1]);
    assert.equal(w.events(adapter, 'open').length, 1);
    const [partial, lost, retry] = mock.store.attempts;
    assert.ok(partial.bytes > 0 && partial.bytes < bytes.length);
    assert.deepEqual(lost.reference, retry.reference);
    assert.equal(lost.bytes, bytes.length);
    assert.equal(retry.bytes, bytes.length);
    assert.equal(mock.store.used(), bytes.length);
    for (const attempt of mock.resultAttempts)
      assert.deepEqual(attempt.payload, { state: 'COMPLETED',
        result: { kind: 'MARKDOWN_ATTACHMENT', body: { attachmentId: record.file.attachmentId } } });
    console.log(adapter, 'loss', w.counts(), bytes.length, sha(bytes));
  });

  test(adapter + ' epoch replacement during PUT and POST', async t => {
    const w = await setup(t, adapter);
    const { mock } = w;
    await w.start().ready();
    async function replace() {
      const epoch = mock.sockets.get('a').epoch;
      mock.disconnect('a');
      await waitFor(() => mock.sockets.get('a').epoch !== epoch, 'new epoch');
    }
    mock.faults.beforeRegister = async () => {
      delete mock.faults.beforeRegister;
      await replace();
    };
    mock.faults.beforeResult = async () => {
      delete mock.faults.beforeResult;
      await replace();
    };
    const record = w.result();
    await verify(w, record);
    assert.deepEqual(mock.store.attempts.map(a => a.status), [404, 200]);
    assert.deepEqual(mock.resultAttempts.map(a => a.status), [404, 200]);
    assert.deepEqual(w.counts(), [1, 2, 2, 1]);
  });
}

// Kill the actual CLI at an atomic rename boundary, with no production fault switch.
function crashAt(w, boundary) {
  const preload = join(w.root, 'kill.mjs');
  writeFileSync(preload, [
    "import fs from 'node:fs';",
    "import { syncBuiltinESMExports } from 'node:module';",
    "const rename = fs.renameSync;",
    "fs.renameSync = (from, to) => {",
    "  rename(from, to);",
    "  if (to.endsWith('.md') && process.argv.includes('start') && " + JSON.stringify(boundary === 'file') + ") process.kill(process.pid, 'SIGKILL');",
    "  if (!to.endsWith('ledger.json')) return;",
    "  const box = JSON.parse(fs.readFileSync(to, 'utf8')).deliveries['#long']?.outbox;",
    "  if (!box?.markdown) return;",
    "  const phase = box.status ?? (box.markdown.reference ? 'reference' : 'outbox');",
    "  if (phase === " + JSON.stringify(boundary) + ") process.kill(process.pid, 'SIGKILL');",
    "};",
    "syncBuiltinESMExports();",
  ].join('\n'));
  return preload;
}

for (const adapter of ['echo', 'oar']) {
  for (const boundary of ['file', 'outbox', 'registration', 'reference', 'publication', 'confirmed']) {
    test(adapter + ' SIGKILL after ' + boundary, { timeout: 30000 }, async t => {
      const w = await setup(t, adapter);
      const host = w.start({ preload: crashAt(w, boundary) });
      await host.ready();
      const { mock } = w;
      if (boundary === 'registration') {
        mock.faults.dropUpload = 1;
        mock.faults.afterRegister = () => host.child.kill('SIGKILL');
      }
      if (boundary === 'publication') {
        mock.faults.dropResult = 1;
        mock.faults.afterResult = () => host.child.kill('SIGKILL');
      }
      const original = w.result();
      assert.equal((await host.done)[1], 'SIGKILL');
      const before = w.ledger().deliveries['#long'];
      assert.equal(before.outbox?.status, boundary === 'confirmed' ? 'confirmed' : undefined);
      if (boundary === 'registration' || boundary === 'publication') await w.restartMock();
      await w.start().ready();
      const record = w.mock.trigger({ deliveryId: 'long' });
      const snapshot = () => w.mock.query('a', 'run.query', { runId: original.runId });
      if (boundary === 'file') {
        assert.equal(existsSync(localFile(w, record)), false);
        assert.deepEqual(await snapshot(), { runId: record.runId, state: 'UNKNOWN_AFTER_RESTART', terminal: false });
        assert.deepEqual(w.counts(), [1, 0, 0, 0]);
        return;
      }
      const entry = await verify(w, record);
      assert.deepEqual(entry.key, before.key);
      assert.equal(w.events(adapter, 'open').length, 1);
      assert.equal((await snapshot()).result.body.attachmentId, record.file.attachmentId);
      assert.equal(w.mock.store.used(), bytes.length);
      if (original.file) assert.deepEqual(original.file, record.file);
      if (original.final) assert.deepEqual(original.final, record.final);
      const counts = w.counts();
      if (mock !== w.mock) {
        counts[1] += mock.store.attempts.length;
        counts[2] += mock.resultAttempts.length;
        if (boundary === 'registration') assert.notEqual(mock.store.attempts[0].epoch, w.mock.store.attempts[0].epoch);
      }
      assert.deepEqual(counts, [1, boundary === 'registration' ? 2 : 1, boundary === 'publication' ? 2 : 1, 1]);
      console.log(adapter, boundary, counts, bytes.length, sha(bytes));
    });
  }

  test(adapter + ' missing and corrupt retained bytes, mismatched upload metadata', async t => {
    const w = await setup(t, adapter);
    const host = w.start({ preload: crashAt(w, 'reference') });
    await host.ready();
    const record = w.result();
    assert.equal((await host.done)[1], 'SIGKILL');
    const file = localFile(w, record);
    if (adapter === 'echo') rmSync(file);
    else {
      chmodSync(file, 0o600);
      writeFileSync(file, Buffer.alloc(bytes.length));
    }
    await w.start().ready();
    assert.equal((await w.waitDelivery('long', rejected)).outbox.reason, 'RESULT_ATTACHMENT_LOCAL_INTEGRITY');
    assert.equal((await w.mock.query('a', 'run.query', { runId: record.runId })).terminal, false);
    w.mock.faults.uploadAck = data => ({ ...data, byteSize: 1 });
    w.result('bad-ack');
    assert.equal((await w.waitDelivery('bad-ack', rejected)).outbox.reason, 'RESULT_ATTACHMENT_ACK_MISMATCH');
    assert.deepEqual(w.counts(), [2, 2, 0, 0]);
  });
}

function partialPut(mock, record, token, length) {
  return new Promise((resolve, reject) => {
    const req = request(mock.origin + '/api/v2/mock/plugin/runs/' + record.runId + '/markdown-result', {
      method: 'PUT', headers: { ...headers(token), 'X-Connection-Epoch': mock.sockets.get('a').epoch,
        'Content-Length': length, 'Content-Type': contentType, 'X-Content-SHA256': sha(bytes) },
    }, async response => {
      const chunks = [];
      for await (const chunk of response) chunks.push(chunk);
      resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers: response.headers }));
    });
    req.on('error', reject);
    req.write('prefix');
  });
}

for (const adapter of ['echo', 'oar']) {
  test(adapter + ' wire authorization, integrity, concurrency and expired-stage', async t => {
    const w = await setup(t, adapter, { maxConcurrentUploads: 2, uploadTimeoutSeconds: 1 });
    const { mock } = w;
    await w.start().ready();
    const record = mock.trigger({ deliveryId: 'held', text: 'hold' });
    await waitFor(() => w.events(adapter, 'prompt').length, 'prompt held before final');
    const token = await login(mock);
    const human = mock.store.reader('room');
    await negative('wrong-role', put(mock, record, human));
    await negative('wrong-owner', put(mock, record, await login(mock, 'b')));
    await negative('old-epoch', put(mock, record, token, bytes, { 'X-Connection-Epoch': 'old' }));
    await negative('no-protocol', put(mock, record, token, bytes, { 'X-AIClaw-Protocol': '' }));
    await negative('oversize', partialPut(mock, record, token, 52428801));
    await negative('bad-digest', put(mock, record, token, bytes, { 'X-Content-SHA256': '0'.repeat(64) }));
    await failure(await put(mock, { runId: 'unknown' }, token), 404, 'RUN_NOT_FOUND');
    await failure(await put(mock, record, token, bytes.subarray(1)), 400, 'INVALID_ARGUMENT');
    for (const header of ['Content-Range', 'Range', 'Content-Encoding'])
      await failure(await put(mock, record, token, bytes, { [header]: 'invalid' }), 400, 'INVALID_ARGUMENT');
    for (const hex of Object.values(examples.invalidBytesHex)) {
      const data = Buffer.from(bytes);
      Buffer.from(hex, 'hex').copy(data);
      await failure(await put(mock, record, token, data), 422, 'ATTACHMENT_INTEGRITY_MISMATCH');
    }
    await failure(await partialPut(mock, record, token, bytes.length), 408, 'UPLOAD_TIMEOUT');
    assert.equal(record.file, undefined);
    assert.equal(mock.store.used(), 0);
    const changed = Buffer.from(bytes);
    changed[0] = 98;
    const pending = gate();
    let waiting = 0;
    mock.faults.beforeRegister = () => { waiting++; return pending.hold(); };
    const first = put(mock, record, token);
    const second = put(mock, record, token);
    try {
      await waitFor(() => waiting === 2, 'two uploads at commit');
      await negative('capacity', put(mock, record, token));
    } finally { pending.release(); }
    const replies = await Promise.all([first, second]);
    for (const response of replies) {
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), record.file);
    }
    assert.equal(mock.store.used(), bytes.length);
    await negative('content-conflict', put(mock, record, token, changed));
    await failure(await put(mock, record, token, changed, { 'X-Content-SHA256': sha(bytes) }),
      422, 'ATTACHMENT_INTEGRITY_MISMATCH');
    const id = record.file.attachmentId;
    await failure(await post(mock, record, token, id, { resultDigest: vector.resultDigest }), 400, 'INVALID_ARGUMENT');
    await failure(await post(mock, record, token, 'unknown'), 404, 'ATTACHMENT_NOT_FOUND');
    w.tick(Date.parse(record.file.stagedExpiresAt) - w.now());
    await negative('expired-stage', post(mock, record, token, id));
    await failure(await put(mock, record, token, changed), 410, 'ATTACHMENT_EXPIRED');
    assert.equal(mock.store.used(), 0);
    assert.equal(mock.counters.replies, 0);
    assert.equal(mock.store.attempts.filter(a => a.reference).length, 2);
    assert.deepEqual(readdirSync(mock.store.dir).filter(name => /\.(tmp|md)$/.test(name)), []);
  });

  test(adapter + ' capacity retry, foreign-ref, download integrity, expiration and tombstones', async t => {
    const w = await setup(t, adapter, { maxAttachmentBytes: bytes.length, maxInstanceBytes: bytes.length,
      maxTotalBytes: bytes.length, publishedTtlSeconds: 10 });
    const { mock } = w;
    await w.start().ready();
    const first = w.result();
    await verify(w, first);
    const { event, file } = first;
    const token = await login(mock);
    const second = w.result('next');
    await waitFor(() => mock.store.attempts.some(a => a.status === 429), 'quota full');
    assert.equal(second.file, undefined);
    await negative('capacity', put(mock, second, token));
    await negative('foreign-ref', post(mock, second, token, file.attachmentId));
    assert.deepEqual(await (await put(mock, first, token)).json(), file);
    await failure(await post(mock, first, token, file.attachmentId, { state: 'NO_REPLY', result: undefined }),
      409, 'RUN_RESULT_CONFLICT');
    await negative('wrong-message', get(mock, { ...event, messageId: 'wrong' }));
    await failure(await get(mock, event, mock.store.reader('other')), 404, 'ATTACHMENT_NOT_FOUND');
    await failure(await get(mock, event, mock.store.reader('long', 2)), 404, 'ATTACHMENT_NOT_FOUND');
    await failure(await get(mock, event, token), 401, 'UNAUTHORIZED');
    const method = await get(mock, event, undefined, { method: 'POST' });
    assert.equal(method.headers.get('allow'), 'GET');
    await failure(method, 405, 'METHOD_NOT_ALLOWED');
    mock.faults.truncateDownload = true;
    await assert.rejects(download(mock, event));
    mock.faults.truncateDownload = false;
    const path = join(mock.store.dir, file.attachmentId + '.md');
    writeFileSync(path, Buffer.alloc(bytes.length));
    await assert.rejects(download(mock, event), assert.AssertionError);
    writeFileSync(path, bytes);
    const admitted = gate();
    let reading = false;
    mock.faults.readAdmitted = () => { reading = true; return admitted.hold(); };
    const stream = download(mock, event);
    try {
      await waitFor(() => reading, 'admitted reader');
      delete mock.faults.readAdmitted;
      w.tick(Date.parse(event.attachment.expiresAt) - w.now());
      await negative('expired-download', get(mock, event));
      assert.equal(mock.store.used(), bytes.length);
      assert.deepEqual(await (await post(mock, first, token, file.attachmentId)).json(), first.final.pointer);
      await failure(await put(mock, first, token), 410, 'ATTACHMENT_EXPIRED');
      mock.store.commit(first, { revoked: true });
      await negative('revoked-after-publish', get(mock, event));
      await failure(await post(mock, first, token, file.attachmentId), 404, 'RUN_NOT_FOUND');
    } finally { admitted.release(); }
    assert.deepEqual(await stream, bytes);
    await verify(w, second);
    assert.equal(existsSync(path), false);
    assert.equal(mock.store.used(), bytes.length);
    assert.equal(mock.counters.replies, 2);
    assert.equal(w.events(adapter, 'prompt').length, 2);
    const attempts = mock.store.attempts.filter(a => a.runId === second.runId);
    assert.ok(attempts.at(-1).at - attempts[0].at >= 1000);
  });

  test(adapter + ' revoke at registration and publication, member epoch and both block directions', async t => {
    const w = await setup(t, adapter);
    const { mock } = w;
    await w.start().ready();
    mock.faults.beforeRegister = () => { mock.store.commit(mock.deliveries.get('blocked'), { blockedByPlugin: true }); };
    w.result('blocked');
    assert.equal((await w.waitDelivery('blocked', rejected)).outbox.reason, 'UPLOAD_HTTP_404');
    assert.equal(mock.store.used(), 0);
    delete mock.faults.beforeRegister;
    mock.faults.beforeResult = () => { mock.store.commit(mock.deliveries.get('rejoin'), { memberEpoch: 2 }); };
    const rejoin = w.result('rejoin');
    assert.equal((await w.waitDelivery('rejoin', rejected)).outbox.reason, 'RESULT_HTTP_404');
    assert.equal(rejoin.event, undefined);
    assert.equal(mock.counters.replies, 0);
    delete mock.faults.beforeResult;
    const published = w.result('published');
    await verify(w, published);
    mock.store.commit(published, { blockedByHuman: true });
    await negative('revoked-after-publish', get(mock, published.event));
    assert.deepEqual(w.counts(), [3, 3, 2, 1]);
  });
}

for (const adapter of ['echo', 'oar']) {
  test(adapter + ' registration races, rejected conflicts and nonterminal snapshots', async t => {
    const w = await setup(t, adapter);
    const { mock } = w;
    await w.start().ready();
    const token = await login(mock);
    const pending = gate();
    let waiting = false;
    mock.faults.beforeRegister = () => { waiting = true; return pending.hold(); };
    const record = w.result();
    const other = Buffer.alloc(bytes.length, 98);
    try {
      await waitFor(() => waiting, 'original upload paused');
      const snapshot = await mock.query('a', 'run.query', { runId: record.runId });
      assert.deepEqual(snapshot, { runId: record.runId, state: 'UNKNOWN_AFTER_RESTART', terminal: false });
      delete mock.faults.beforeRegister;
      assert.equal((await put(mock, record, token, other)).status, 200);
    } finally { pending.release(); }
    assert.equal((await w.waitDelivery('long', rejected)).outbox.reason, 'UPLOAD_HTTP_409');
    assert.equal(record.file.contentSha256, sha(other));
    assert.equal(mock.store.used(), bytes.length);
    const postGate = gate();
    mock.faults.beforeResult = postGate.hold;
    const next = w.result('post-race');
    try {
      await waitFor(() => mock.resultAttempts.length, 'original POST paused');
      delete mock.faults.beforeResult;
      const competing = await post(mock, next, token, undefined, { state: 'NO_REPLY', result: undefined });
      assert.equal(competing.status, 200);
    } finally { postGate.release(); }
    assert.equal((await w.waitDelivery('post-race', rejected)).outbox.reason, 'RESULT_HTTP_409');
    assert.equal(next.final.pointer.state, 'NO_REPLY');
    assert.deepEqual(w.counts(), [2, 3, 2, 0]);
    assert.equal((await mock.refresh('a', next.runId))[1].terminal, false);
  });

  test(adapter + ' auth expiry, temporary storage failure and capability recheck', async t => {
    const w = await setup(t, adapter);
    const { mock } = w;
    await w.start().ready();
    let retries = 0;
    mock.faults.beforeRegister = () => {
      retries++;
      if (retries === 1) w.tick(86400000);
      if (retries === 2) throw Error('storage unavailable');
    };
    await verify(w, w.result());
    assert.deepEqual(mock.store.attempts.map(a => a.status), [401, 503, 200]);
    assert.equal(mock.counters.logins, 2);
    assert.deepEqual(w.counts(), [1, 3, 1, 1]);
    mock.faults.beforeRegister = () => { mock.faults.capability = undefined; w.tick(86400000); };
    const next = w.result('renegotiate');
    assert.equal((await w.waitDelivery('renegotiate', rejected)).outbox.reason, 'RESULT_ATTACHMENT_UNSUPPORTED');
    assert.deepEqual(readFileSync(localFile(w, next)), bytes);
    assert.deepEqual(w.counts(), [2, 4, 1, 1]);
  });
}

for (const adapter of ['echo', 'oar']) {
  test(adapter + ' service quota across two ready instances', async t => {
    const w = await setup(t, adapter, { maxAttachmentBytes: bytes.length, maxInstanceBytes: bytes.length,
      maxTotalBytes: bytes.length, publishedTtlSeconds: 10 });
    const { mock } = w;
    const settings = w.settings(w.configPath);
    const b = join(w.root, 'b.json');
    w.config(b, { ...settings, aiclawV2: { ...settings.aiclawV2, aiclawId: 'b', instanceSecret: 'fixture-b' } });
    await Promise.all([w.start().ready(), w.start({ id: 'b', path: b }).ready()]);
    await verify(w, w.result());
    const next = mock.trigger({ id: 'b', deliveryId: 'other', roomId: 'other', text: 'scripted-result' });
    await waitFor(() => mock.store.attempts.some(a => a.status === 429), 'service full');
    assert.equal(mock.store.used('b'), 0);
    assert.equal(next.file, undefined);
    w.tick(10000);
    await waitFor(() => w.ledger('b').deliveries['#other']?.outbox?.status === 'confirmed', 'service quota released');
    assert.equal(mock.store.used('a'), 0);
    assert.equal(mock.store.used('b'), bytes.length);
    assert.deepEqual(await download(mock, next.event), bytes);
    assert.deepEqual(w.counts(), [2, 3, 2, 2]);
  });
}
