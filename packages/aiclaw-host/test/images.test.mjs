import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, symlinkSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { imageExample, images } from '../examples/images.mjs';
import { selection } from '../examples/channels.mjs';
import { sha, waitFor } from './host-fixture.mjs';
import { jpeg, largePng, png } from './image-script.mjs';

const max = 50 * 1024 * 1024;
const root = w => dirname(w.ledgerPath('first'));
const inputs = w => readdirSync(root(w)).filter(file => file.startsWith('input-'));
const local = (w, run) => w.ledger('first').deliveries['#' + run.deliveryId];
const settled = (w, run) => waitFor(() => local(w, run).outbox?.status, 'outbox');
const clean = w => {
  assert.deepEqual(inputs(w), []);
  assert.deepEqual(readdirSync(join(w.root, 'private')), []);
  assert.ok(!readdirSync(w.mock.store.dir).some(file => /\.(tmp|part)$/.test(file)));
};
const counts = (w, path) => [w.mock.counters.grants,
  Object.values(w.ledger('first').deliveries).filter(d => d.key).length, w.events(path, 'prompt').length,
  w.mock.store.attempts.length, w.mock.resultAttempts.length, w.mock.counters.replies];
const status = async (request, code) => assert.equal((await request).status, code);
async function setup(t, runtime = 'direct', group = false, model) {
  const api = await imageExample(t);
  await api.create('first', selection());
  const c = group ? api.user('team', 'plan') : api.user();
  if (group) await c.create(['alice', 'bob']);
  await c.configure(runtime, 'private', model);
  return { ...api, c, bob: api.user('team', 'plan', 'bob') };
}
function inspect(w, path, run, metas, text) {
  const prompt = w.events(path, 'prompt').find(item => item.attempt === local(w, run).key.attempt);
  assert.equal(prompt.text, text);
  assert.equal(prompt.files.length, metas.length);
  assert.ok(!prompt.env.includes('OPENAI_API_KEY') && !prompt.env.includes('HOST_SYNTHETIC_SECRET'));
  for (const [i, file] of prompt.files.entries()) {
    assert.equal(dirname(dirname(file.path)), root(w));
    assert.equal(file.mime, metas[i].contentType);
    assert.equal(file.hash, metas[i].sha256);
    assert.equal(file.size, metas[i].byteSize);
    assert.equal(file.mode, 0o400);
    if (process.getuid() !== 0) assert.equal(file.writeAccess, 'EACCES');
    assert.equal(file.dir, 0o700);
    assert.ok(file.regular);
    assert.ok(!existsSync(file.path));
  }
  clean(w);
}

for (const [path, runtime] of [['direct', 'direct'], ['oar', 'builtin']]) {
  test(path + ' slow 50 MiB stream, partial GET, private material and actual 50 MiB + 1 rejection', async t => {
    const { host, w, c, finish } = await setup(t, runtime);
    const rss = () => Number(/^VmHWM:\s+(\d+)/m.exec(readFileSync('/proc/' + host.child.pid + '/status', 'utf8'))[1]);
    await status(c.upload(largePng(max + 1)), 413);
    clean(w);
    const meta = await c.stage(largePng(max));
    assert.equal(meta.byteSize, max);
    const before = rss();
    w.mock.faults.slowImage = 2;
    w.mock.faults.dropAttachment = 1;
    const run = await c.submit('inspect', [meta]);
    await waitFor(() => {
      const [dir] = inputs(w);
      const file = dir && join(root(w), dir, '0.png.part');
      return file && existsSync(file) && statSync(file).size > 65536 && statSync(file).size < max;
    }, 'partial bytes on disk');
    assert.equal(w.events(path, 'prompt').length, 0);
    await finish(run);
    assert.equal(await settled(w, run), 'confirmed');
    assert.equal(run.record.final.text, 'verified');
    inspect(w, path, run, [meta], 'inspect');
    assert.deepEqual(w.mock.attachmentReads.map(item => item.range), [undefined, 'bytes=2-']);
    assert.deepEqual(counts(w, path), [1, 1, 1, 0, 1, 1]);
    console.log(path, '50 MiB Host VmHWM KiB', before, rss(), 'counts', counts(w, path), meta.sha256);
  });

  test(path + ' mixed group input, output retries, one visible image, member removal and re-entry', async t => {
    const { w, c, bob, user, group, finish } = await setup(t, runtime, true);
    const { mock } = w;
    const media = [await bob.stage(), await bob.stage(jpeg, 'image/jpeg')];
    const stamp = await c.stamp();
    const cross = { ...stamp, text: 'bad', mentions: ['first'], images: [media[0].attachmentId] };
    await status(c.call('message', cross), 404);
    await status(user('team', 'main', 'bob').call('message', cross), 404);
    mock.faults.dropUpload = 1;
    mock.faults.dropResult = 1;
    mock.faults.interruptUpload = 1;
    const run = await bob.submit('draw', media);
    await finish(run);
    assert.equal(await settled(w, run), 'confirmed');
    inspect(w, path, run, media, 'draw');
    await status(run.repeat(), 202);
    await status(bob.call('message', cross), 404);
    const { event, file, final, runId } = run.record;
    assert.equal(event.type, 'IMAGE');
    assert.equal(event.seq, '1');
    assert.equal(event.attachment.contentType, 'image/png');
    assert.equal(event.attachment.contentSha256, sha(png));
    assert.equal(local(w, run).outbox.digest, final.digest);
    assert.equal(local(w, run).outbox.image.reference.attachmentId, file.attachmentId);
    assert.equal(mock.store.used(), png.length);
    assert.deepEqual(await mock.refresh('first', runId), [200, final.pointer]);
    const visible = (await c.read()).messages;
    assert.equal(visible.length, 1);
    assert.equal(visible[0].final.runId, undefined);
    assert.deepEqual(visible[0].final.attachment, event.attachment);
    assert.deepEqual(counts(w, path), [1, 1, 1, 3, 2, 1]);
    console.log(path, 'loss counts', counts(w, path));
    const peer = mock.channelReader('first', 'team', 'plan', 'synthetic-alice');
    const sender = mock.channelReader('first', 'team', 'plan', 'synthetic-bob');
    const other = mock.channelReader('first', 'team', 'main', 'synthetic-bob');
    await status(c.readImage(event, other), 404);
    await status(c.readImage({ ...event, messageId: run.record.input.message.messageId }, peer), 404);
    await status(c.readImage(event, peer, 'aiclaw.mock.markdown-result.v1'), 404);
    const response = await c.readImage(event, peer);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await response.bytes()), png);
    const target = { id: 'first', roomId: 'team', channelId: 'plan', user: 'bob' };
    await status(group('alice', 'removeMember', target), 200);
    await status(c.readImage(event, sender), 404);
    await status(group('alice', 'addMember', target), 200);
    await status(bob.readImage(event), 404);
    await status(run.repeat(), 409);
    await status(c.readImage(event, peer), 200);
    w.tick(72 * 3600_000);
    await status(c.readImage(event, peer), 410);
    await status(c.readImage(event, sender), 404);
    assert.equal(mock.store.used(), 0);
  });

  test(path + ' second image corruption, wrong type/length/state, interrupted stream and expiry never send text alone', async t => {
    const { w, c, finish } = await setup(t, runtime);
    const { faults } = w.mock;
    for (const fault of ['hash', 'type', 'length', 'state', 'interrupt', 'expiry']) {
      const first = await c.stage(), second = await c.stage();
      if (fault === 'hash') writeFileSync(join(w.mock.store.dir, 'input-' + second.attachmentId), Buffer.alloc(png.length));
      faults.imageHeaders = (headers, meta) => {
        if (meta.attachmentId !== second.attachmentId) return;
        if (fault === 'type') headers['Content-Type'] = 'image/jpeg';
        if (fault === 'length') headers['Content-Length']++;
        if (fault === 'state') headers['X-Image-State'] = 'PENDING';
      };
      faults.beforeImageRead = (method, meta) => {
        if (meta?.attachmentId !== second.attachmentId) return;
        if (fault === 'interrupt') faults.dropAttachment = 1;
        if (fault === 'expiry' && method === 'HEAD') w.tick(72 * 3600_000);
      };
      const run = await c.submit('never send partial', [first, second]);
      await finish(run);
      assert.equal(run.record.final.pointer.state, 'FAILED', fault);
      assert.equal(local(w, run).key, undefined);
      clean(w);
    }
    assert.deepEqual(counts(w, path), [6, 0, 0, 0, 6, 0]);
    console.log(path, 'input failure counts', counts(w, path));
  });

  test(path + ' open handshake without images explicitly rejects before prompt', async t => {
    const { w, c, finish } = await setup(t, runtime, false, 'large');
    const run = await c.submit('unavailable', [await c.stage()]);
    await finish(run);
    assert.equal(run.record.final.failureCode, 'IMAGES_UNSUPPORTED');
    assert.match((await c.read()).messages[0].hint, /不支持图片/);
    assert.deepEqual(counts(w, path), [1, 1, 0, 0, 1, 0]);
    clean(w);
  });

  test(path + ' path, stale attempt, audio and invalid output never upload', async t => {
    const { w, c, finish } = await setup(t, runtime);
    for (const scenario of ['path', 'stale', 'voice', 'bad']) {
      const run = await c.message(scenario);
      await finish(run);
      assert.equal(run.record.final.pointer.state, 'FAILED');
      clean(w);
    }
    assert.deepEqual(counts(w, path), [4, 4, 4, 0, 4, 0]);
  });
}

test('voice including directed transcripts stays off the Host and unsupported echo gets a user hint', async t => {
  const { w, c, finish } = await setup(t, 'echo', true, 'echo');
  const stamp = await c.stamp();
  const requests = w.mock.frames.length;
  const message = { ...stamp, mentions: ['first'], text: 'transcribed' };
  for (const extra of [{ kind: 'VOICE' }, { kind: 'VOICE', transcript: 'directed' }, { voice: true },
    { transcript: 'directed' }, { kind: 'AUDIO', text: '' }]) {
    assert.throws(() => w.mock.trigger({ id: 'first', deliveryId: 'voice', ...message, ...extra }), /VOICE_UNSUPPORTED/);
    const { status, value } = await c.call('message', { ...message, ...extra });
    assert.equal(status, 400);
    assert.equal(value.error.code, 'VOICE_UNSUPPORTED');
  }
  assert.throws(() => w.mock.trigger({ id: 'first', deliveryId: 'audio', media: { mime: 'audio/ogg', bytes: png } }),
    /VOICE_UNSUPPORTED/);
  await status(c.upload(png, 'audio/ogg'), 400);
  await status(c.upload(Buffer.from([0])), 422);
  await status(c.upload(png, 'image/jpeg'), 422);
  assert.equal(w.mock.frames.slice(requests).filter(item => item.type === 'mock.channel.response').length, 0);
  assert.equal(w.mock.deliveries.size, 0);
  const run = await c.submit('', [await c.stage()]);
  await finish(run);
  assert.equal(w.mock.counters.downloads, 0);
  assert.match((await c.read()).messages[0].hint, /不支持图片/);
  assert.deepEqual(counts(w, 'echo'), [1, 0, 0, 0, 1, 0]);
});

test('wrong negotiation and invalid images do not become a plain-text trigger', async t => {
  const { w, host, command, ready, user } = await imageExample(t);
  w.mock.faults.imageProtocol = 'v0';
  await command('create', 'first', { name: 'first', policy: selection() });
  await waitFor(() => host.error().includes('Managed instance disconnected'), 'negotiation rejected');
  assert.equal(w.mock.counters.auths, 0);
  delete w.mock.faults.imageProtocol;
  await command('rotate', 'first');
  await ready('first');
  const c = user();
  await c.configure('direct', 'private');
  const stamp = await c.stamp();
  for (const change of [{ state: 'PENDING' }, { byteSize: max + 1 }, { contentType: 'audio/ogg' }, { sha256: 'x' }]) {
    w.mock.faults.channelRequest = payload => {
      Object.assign(payload.trigger.message.body.images[0], change);
      return payload;
    };
    await status(c.call('message', { ...stamp, text: 'never', images: [(await c.stage()).attachmentId] }), 409);
  }
  delete w.mock.faults.channelRequest;
  assert.deepEqual(counts(w, 'direct'), [0, 0, 0, 0, 0, 0]);
});

test('input GET/HEAD and Range require original grant and membership through block and unblock', async t => {
  const { w, bob, group, create } = await setup(t, 'direct', true);
  await create('second', selection());
  const { mock } = w;
  const meta = await bob.stage();
  const pause = Promise.withResolvers();
  let held = false;
  mock.faults.beforeImageRead = () => {
    if (!held) { held = true; return pause.promise; }
  };
  try {
    const run = await bob.submit('never', [meta]);
    await waitFor(() => held, 'in-flight download');
    const headers = { Authorization: 'Bearer ' + mock.tokenFor('first'), 'X-AIClaw-Images': images,
      'X-Run-Id': run.record.runId, 'X-Trigger-Digest': sha(JSON.stringify(run.record.input)),
      'X-Connection-Epoch': mock.sockets.get('first').epoch };
    const read = (extra, method = 'GET', id = meta.attachmentId) =>
      fetch(mock.origin + '/api/v2/plugin/deliveries/' + run.deliveryId + '/attachments/' + id + '/content',
        { method, headers: { ...headers, ...extra } });
    const head = await read({ Range: 'bytes=3-' }, 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(png.length));
    assert.equal(head.headers.get('content-range'), null);
    assert.equal((await head.bytes()).length, 0);
    const part = await read({ Range: 'bytes=-5' });
    assert.equal(part.status, 206);
    assert.deepEqual(Buffer.from(await part.bytes()), png.subarray(-5));
    const end = await read({ Range: 'bytes=999-' });
    assert.equal(end.status, 416);
    assert.equal(end.headers.get('content-range'), 'bytes */' + png.length);
    await status(read({ Range: 'bytes=1-2,4-5' }), 200);
    await status(read({}, 'GET', 'wrong'), 404);
    for (const bad of [{ Authorization: 'Bearer ' + mock.tokenFor('second') }, { 'X-Run-Id': 'wrong' },
      { 'X-Connection-Epoch': 'stale' }, { 'X-Trigger-Digest': sha('other message') }, { 'X-AIClaw-Images': 'v0' }])
      await status(read(bad), 404);
    await status(group('bob', 'block', { id: 'first', blocked: true }), 200);
    await status(read({}), 404);
    await status(group('bob', 'block', { id: 'first', blocked: false }), 200);
    await status(read({}, 'HEAD'), 404);
    pause.resolve();
    await waitFor(() => run.record.stopped, 'revocation persisted');
    assert.deepEqual(counts(w, 'direct'), [1, 0, 0, 0, 0, 0]);
    clean(w);
  } finally { pause.resolve(); }
});

test('output registration rechecks sender before commit and cleans up on revocation', async t => {
  const { w, bob, group } = await setup(t, 'builtin', true);
  const pause = Promise.withResolvers();
  let held = false;
  w.mock.faults.beforeRegister = () => { held = true; return pause.promise; };
  try {
    const run = await bob.submit('', [await bob.stage()]);
    await waitFor(() => held, 'PUT received');
    await status(group('bob', 'leave', { roomId: 'team' }), 200);
    await waitFor(() => local(w, run).revoked, 'revoked');
    pause.resolve();
    await waitFor(() => w.mock.store.attempts[0].status === 404, 'PUT denied');
    assert.equal(w.mock.store.used(), 0);
    assert.deepEqual(counts(w, 'oar'), [1, 1, 1, 1, 0, 0]);
    clean(w);
  } finally { pause.resolve(); }
});

test('input, Markdown and foreign image references cannot publish as this run', async t => {
  const { w, c, finish } = await setup(t);
  const { mock } = w;
  const original = await c.message('draw');
  await finish(original);
  const pause = Promise.withResolvers();
  mock.faults.afterRegister = () => pause.promise;
  try {
    const input = await c.stage();
    const run = await c.submit('draw', [input]);
    await waitFor(() => run.record.file, 'image staged');
    const request = (kind, attachmentId, version = images) =>
      fetch(mock.origin + '/api/v2/plugin/runs/' + run.record.runId + '/result', {
        method: 'POST', headers: { Authorization: 'Bearer ' + mock.tokenFor('first'),
          'Content-Type': 'application/json', 'X-AIClaw-Protocol': version,
          'X-Trigger-Digest': sha(JSON.stringify(run.record.input)) },
        body: JSON.stringify({ connectionEpoch: mock.sockets.get('first').epoch, state: 'COMPLETED',
          result: { kind, body: { attachmentId } } }),
      });
    await status(request('IMAGE', input.attachmentId), 404);
    await status(request('IMAGE', original.record.file.attachmentId), 404);
    await status(request('MARKDOWN_ATTACHMENT', run.record.file.attachmentId, 'aiclaw.mock.markdown-result.v1'), 404);
    await status(request('IMAGE', run.record.file.attachmentId, 'v0'), 400);
    assert.equal(run.record.final, undefined);
    w.tick(3600_000);
    pause.resolve();
    assert.equal(await settled(w, run), 'rejected');
    assert.equal(local(w, run).outbox.reason, 'RESULT_HTTP_410');
    assert.equal(mock.counters.replies, 1);
    clean(w);
  } finally { pause.resolve(); }
});

test('SIGKILL with partial download sweeps the private directory without another prompt', async t => {
  const { host, w, c, ready } = await setup(t);
  const meta = await c.stage(largePng(2 * 1024 * 1024));
  w.mock.faults.slowImage = 50;
  const run = await c.submit('never', [meta]);
  await waitFor(() => w.mock.counters.downloads && inputs(w).length, 'streaming');
  host.child.kill('SIGKILL');
  await host.done;
  assert.equal(inputs(w).length, 1);
  await w.restartMock();
  w.launch(['serve']);
  await ready('first');
  assert.equal(await settled(w, run), 'confirmed');
  assert.equal(local(w, run).outbox.payload.state, 'FAILED');
  assert.equal(w.events('direct', 'prompt').length, 0);
  clean(w);
});

test('SIGKILL after image publication and both sides restarted preserves a single pointer', async t => {
  const { host, w, c, ready, finish } = await setup(t);
  const pause = Promise.withResolvers();
  w.mock.faults.afterResult = () => pause.promise;
  const run = await c.submit('draw', [await c.stage()]);
  await finish(run);
  const { pointer } = run.record.final;
  host.child.kill('SIGKILL');
  await host.done;
  pause.resolve();
  await w.restartMock();
  w.launch(['serve']);
  await ready('first');
  assert.equal(await settled(w, run), 'confirmed');
  const restored = w.mock.deliveries.get(run.deliveryId);
  assert.deepEqual(restored.final.pointer, pointer);
  await status(c.readImage(restored.event), 200);
  assert.deepEqual(counts(w, 'direct'), [1, 1, 1, 0, 1, 1]);
  clean(w);
});

test('JPEG-only turn and independently rejected PNG checksum preserve output type and byte identity', async t => {
  const { w, c, finish } = await setup(t);
  const corrupt = Buffer.from(png);
  corrupt[42] ^= 1;
  const bad = await c.submit('never', [await c.stage(corrupt)]);
  await finish(bad);
  assert.equal(bad.record.final.pointer.state, 'FAILED');
  assert.equal(w.events('direct', 'prompt').length, 0);
  const meta = await c.stage(jpeg, 'image/jpeg');
  const run = await c.submit('jpeg', [meta]);
  await finish(run);
  const response = await c.readImage(run.record.event);
  assert.equal(response.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await response.bytes()), jpeg);
  inspect(w, 'direct', run, [meta], 'jpeg');
});

test('a local symlink substitution cannot be retried even when its target has the right digest', async t => {
  const { w, c, host, ready } = await setup(t);
  const pause = Promise.withResolvers();
  w.mock.faults.afterRegister = () => pause.promise;
  const run = await c.message('draw');
  await waitFor(() => run.record.file, 'registration');
  host.child.kill('SIGKILL');
  await host.done;
  pause.resolve();
  const path = join(root(w), readdirSync(root(w)).find(file => file.endsWith('.image')));
  const target = join(w.root, 'unrelated.png');
  renameSync(path, target);
  symlinkSync(target, path);
  await w.restartMock();
  w.launch(['serve']);
  await ready('first');
  assert.equal(await settled(w, run), 'rejected');
  assert.equal(local(w, run).outbox.reason, 'RESULT_ATTACHMENT_LOCAL_INTEGRITY');
  assert.deepEqual(counts(w, 'direct'), [1, 1, 1, 0, 0, 0]);
});
